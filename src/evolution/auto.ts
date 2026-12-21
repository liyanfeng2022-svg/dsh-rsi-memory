/**
 * Automatic, silent evolution inside the dsh host (the default mode).
 *
 * Signals → propose → model gate → apply → trial → keep or roll back, with no human step except
 * reflex guards (which block tool calls and stay pending until approved).
 *
 * - Live: after a session goes idle, its friction and statement episodes are queued.
 * - History: shortly after start, past sessions are indexed and queued. The first scan covers
 *   all of them and is marked done only once the queue has proposed everything it found (the
 *   daily budget may spread that over days and restarts); later scans parse only session logs
 *   that are new or changed since their ledger summary.
 * - Measurement reads the session ledger (one small summary per session), never the logs.
 * - Every cycle (after new episodes, and every few hours to resume a budget-paused queue):
 *   drain the proposer queue, gate new pending patches with the model reviewer, evaluate trials.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { handleApproveCommand, handleRejectCommand, listPendingPatches } from '../commands/approve.ts'
import { buildEpisodesFromSession } from '../extractor/episode-builder.ts'
import type { LiveSessionLike } from '../extractor/index.ts'
import { liveSessionToParsed } from '../extractor/index.ts'
import {
  buildDiscoveryEpisodes,
  detectStaleMemoryRecoveries,
  extractSessionDiscoveries,
  readDiscoveryIndex,
  writeSessionDiscoveries,
} from '../extractor/passive-discovery.ts'
import {
  buildStatementEpisodes,
  extractUserStatements,
  readStatementIndex,
  writeSessionStatements,
} from '../extractor/statements.ts'
import { resolveProjectKey } from '../loader/project-key.ts'
import { ensureProjectDir, initRsiRepo, readProjectMeta } from '../loader/rsi-repo.ts'
import type { ParsedSessionV4 } from '../sessions/reader.ts'
import { listSessionLogFiles, loadAllV4Sessions, readSessionV4File } from '../sessions/reader.ts'
import type { FrictionEpisode, PendingPatchRecord } from '../types.ts'
import { readAdoptions } from './adoption.ts'
import type { RsiBudgetConfig } from './budget.ts'
import { checkBudgetAllowance, recordTokenConsumption } from './budget.ts'
import type { ExternalMemorySource } from './external-memory.ts'
import { readExternalMemory, summarizeExternalUsage } from './external-memory.ts'
import type { LlmClient } from './llm-client.ts'
import { createHostLlmClient } from './llm-client.ts'
import { resolvePatchTargetFilePath } from './probe-l0.ts'
import { clusterFrictionEpisodes } from './cluster.ts'
import { compactMemoryFile, deduplicateCrossScopeMemory, memoryFiles, needsCompaction } from './compact.ts'
import { checkFileBudgetForPatch } from './gate.ts'
import { runImprovementRound } from './improve.ts'
import { createEvolutionQueue } from './queue.ts'
import { readSessionSummaries, SESSION_SUMMARY_VERSION, summarizeSession, writeSessionSummary } from './session-ledger.ts'
import type { ReviewOutput } from './reviewer.ts'
import { readReviewLog, summarizeReviewLessons } from './review-log.ts'
import { reviewPatch } from './reviewer.ts'
import { processOwnerId, releaseLeadership, tryAcquireLeadership } from './leader.ts'
import { applyTrialDecisions, evaluateTrials } from './trial.ts'

const GUARD_TARGETS = new Set(['reflex_guards.json', '4_reflex_guards.json'])
const HOUR_MS = 60 * 60 * 1000
const IMPROVE_INTERVAL_MS = 7 * 24 * HOUR_MS
/** New review outcomes needed before another proposer-improvement round is worth its cost. */
const IMPROVE_MIN_NEW_REVIEWS = 10
const IMPROVE_CLUSTERS = 4

interface ImproveState {
  lastRunAt?: string
  reviewCountAtLastRun?: number
}

function improveStatePath(rsiDir: string): string {
  return path.join(rsiDir, 'state', 'improve.json')
}

/** Whether a weekly self-improvement round is due: enough time and enough new review outcomes. */
export function isImprovementDue(rsiDir: string, now: Date): boolean {
  let state: ImproveState = {}
  try {
    state = JSON.parse(fs.readFileSync(improveStatePath(rsiDir), 'utf8'))
  } catch {
    // never run
  }
  const reviews = readReviewLog(rsiDir).length
  const sinceLast = state.lastRunAt ? now.getTime() - Date.parse(state.lastRunAt) : Infinity
  return sinceLast >= IMPROVE_INTERVAL_MS && reviews - (state.reviewCountAtLastRun ?? 0) >= IMPROVE_MIN_NEW_REVIEWS
}

export interface AutoEvolutionOptions {
  rsiDir: string
  budget?: RsiBudgetConfig
  sessionsRoot?: string
  /** Delay before the startup history scan and first trial evaluation (default 60s). */
  startupDelayMs?: number
  /** Interval of the background cycle (default 6h). */
  cycleIntervalMs?: number
  maxTokens?: number
  llmClient?: LlmClient
  /** Leadership owner id (tests); defaults to host:pid. */
  leaderOwner?: string
  /** Home directory for external memory reads (tests); defaults to the real home. */
  homeDir?: string
  onWarn?: (message: string) => void
  now?: () => Date
}

export interface AutoEvolution {
  /** Queue a live session that went idle or ended. */
  onSessionExtracted(session: LiveSessionLike, frictionEpisodes: readonly FrictionEpisode[]): void
  /** One full cycle; resolves when done (tests and manual triggers). */
  runCycle(): Promise<void>
  scanHistory(): Promise<number>
  dispose(): void
}

/** Learning episodes for a session against the statement index; updates the index. */
export function statementEpisodesFor(rsiDir: string, session: ParsedSessionV4): FrictionEpisode[] {
  const statements = extractUserStatements(session)
  const index = readStatementIndex(rsiDir).filter(s => s.sessionId !== session.header.id)
  const episodes = buildStatementEpisodes(statements, index)
  writeSessionStatements(rsiDir, session.header.id, statements)
  return episodes
}

/** Zero-prompt passive discovery & stale-memory self-healing episodes for a session; updates discovery index. */
export function passiveDiscoveryEpisodesFor(
  rsiDir: string,
  session: ParsedSessionV4,
  homeDir?: string,
): FrictionEpisode[] {
  const discoveries = extractSessionDiscoveries(session, homeDir, rsiDir)
  const prior = readDiscoveryIndex(rsiDir, session.header.id)
  const discEpisodes = buildDiscoveryEpisodes(discoveries, prior)
  writeSessionDiscoveries(rsiDir, session.header.id, discoveries)
  const staleEpisodes = detectStaleMemoryRecoveries(session, rsiDir, homeDir)
  return [...discEpisodes, ...staleEpisodes]
}

interface ScanState {
  completed?: boolean
  completedAt?: string
}

function scanStatePath(rsiDir: string): string {
  return path.join(rsiDir, 'state', 'history-scan.json')
}

function readScanState(rsiDir: string): ScanState {
  try {
    return JSON.parse(fs.readFileSync(scanStatePath(rsiDir), 'utf8')) as ScanState
  } catch {
    return {}
  }
}

function writeScanState(rsiDir: string, state: ScanState): void {
  const file = scanStatePath(rsiDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

function gateMarkerPath(rsiDir: string, id: string): string {
  return path.join(rsiDir, 'gate', `${id}.json`)
}

/**
 * External memory for one gate/proposal context, cached per `(scope, projectRoot)` for the
 * duration of one cycle: files are read once, not once per cluster. Pass `homeDir` only in
 * tests; production always uses the real home.
 *
 * When a domain project has no `meta.json` (legacy projects predating the meta layout), the
 * root is recovered from a representative session's cwd via `resolveProjectKey`: when the key
 * matches, its `root` is used and `ensureProjectDir` backfills the missing `meta.json` (the
 * RSI repository is the plugin's own store, so writing it is allowed).
 */
export function createExternalMemoryCache(
  homeDir?: string,
  cwdFor?: (sessionId: string) => string | undefined,
): {
  forScope: (
    scope: 'user' | 'invariant' | 'domain',
    projectKey: string | null,
    rsiDir: string,
    sessionIds?: readonly string[],
  ) => ExternalMemorySource[]
} {
  const cache = new Map<string, ExternalMemorySource[]>()
  /** Resolve the project root, backfilling meta.json when a session cwd proves it. */
  const resolveRoot = (projectKey: string, rsiDir: string, sessionIds: readonly string[] | undefined): string | null => {
    const meta = readProjectMeta(rsiDir, projectKey)
    if (meta) return meta.root
    if (!cwdFor || !sessionIds) return null
    for (const id of sessionIds) {
      const cwd = cwdFor(id)
      if (!cwd) continue
      const resolved = resolveProjectKey(cwd, homeDir ?? os.homedir(), rsiDir)
      if (resolved?.key === projectKey) {
        try {
          ensureProjectDir(rsiDir, resolved)
        } catch {
          // Backfilling is best-effort; reading still works with the resolved root.
        }
        return resolved.root
      }
    }
    return null
  }
  return {
    forScope(scope, projectKey, rsiDir, sessionIds) {
      const projectRoot =
        scope === 'domain' && projectKey ? resolveRoot(projectKey, rsiDir, sessionIds) : null
      const key = `${scope}|${projectRoot ?? ''}`
      let sources = cache.get(key)
      if (sources === undefined) {
        sources = readExternalMemory({
          scope,
          ...(projectRoot !== null ? { projectRoot } : {}),
          ...(homeDir !== undefined ? { homeDir } : {}),
        })
        cache.set(key, sources)
      }
      return sources
    },
  }
}

/**
 * Decide one pending patch automatically: guards and patches conflicting with external memory
 * (AGENTS.md / MCP) wait for the human; otherwise the model reviewer approves (as proposed or
 * with its correction), rejects (recorded as a lesson), or is unsure (left pending until new
 * evidence re-proposes the cluster).
 */
export async function gatePendingPatch(
  rsiDir: string,
  record: PendingPatchRecord,
  llm: LlmClient,
  now: () => Date = () => new Date(),
  externalMemory: ExternalMemorySource[] = [],
): Promise<{ action: 'human' | 'approved' | 'rejected' | 'deferred'; review?: ReviewOutput }> {
  const mark = (data: Record<string, unknown>) => {
    const file = gateMarkerPath(rsiDir, record.id)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify({ patchCreatedAt: record.createdAt, ...data }, null, 2)}\n`, 'utf8')
  }
  if (GUARD_TARGETS.has(record.patch.target)) {
    mark({ action: 'human', at: now().toISOString() })
    return { action: 'human' }
  }
  if (record.patch.conflictsWith) {
    // Contradicting what the user wrote elsewhere is the user's call, never the model's.
    mark({ action: 'human', at: now().toISOString(), conflictsWith: record.patch.conflictsWith })
    return { action: 'human' }
  }
  if (record.oversize) {
    mark({ action: 'human', at: now().toISOString(), reason: '单条长度超出上限' })
    return { action: 'human' }
  }
  const budgetCheck = checkFileBudgetForPatch(rsiDir, record)
  if (budgetCheck.exceeds) {
    mark({
      action: 'human',
      at: now().toISOString(),
      reason: '文件将超出上限',
      projectedTokens: budgetCheck.projectedTokens,
      budget: budgetCheck.budget,
    })
    if (budgetCheck.ref && fs.existsSync(budgetCheck.ref.file)) {
      await compactMemoryFile(rsiDir, budgetCheck.ref, llm, { now: now() }).catch(() => {})
    }
    return { action: 'human' }
  }
  const target = resolvePatchTargetFilePath(rsiDir, record.patch, record.projectKey)
  const targetMemory = target && fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : ''
  const existingParts: string[] = [targetMemory.trim() || '（空）']
  if (record.patch.scope === 'domain') {
    const userPrefsPath = path.join(rsiDir, 'user', 'preferences.md')
    if (fs.existsSync(userPrefsPath)) {
      const text = fs.readFileSync(userPrefsPath, 'utf8').trim()
      if (text) existingParts.push(`[全局 user/preferences.md，仅作去重与防冲突参考]\n${text}`)
    }
    const invGuardsPath = path.join(rsiDir, 'invariant', 'guardrails.md')
    if (fs.existsSync(invGuardsPath)) {
      const text = fs.readFileSync(invGuardsPath, 'utf8').trim()
      if (text) existingParts.push(`[全局 invariant/guardrails.md，仅作去重与防冲突参考]\n${text}`)
    }
  }
  const existingMemory = existingParts.join('\n\n')
  const review = await reviewPatch(
    {
      id: record.id,
      scope: record.patch.scope,
      target: record.patch.target,
      projectKey: record.projectKey,
      content: record.patch.content,
      rationale: record.patch.rationale,
      existingMemory,
      externalMemory,
      lessons: summarizeReviewLessons(readReviewLog(rsiDir), 12),
    },
    llm,
  )
  mark({ at: now().toISOString(), review, externalMemory: summarizeExternalUsage(externalMemory) })

  if (review.decision === 'approve' || (review.decision === 'edit' && review.revisedContent)) {
    const input = review.decision === 'edit' ? `${record.id} --edit ${review.revisedContent}` : record.id
    const res = await handleApproveCommand(input, { rsiDir, reviewedBy: 'gate', now })
    return { action: res.kind === 'success' ? 'approved' : 'deferred', review }
  }
  if (review.decision === 'reject') {
    const reason = [review.reasons.join('、'), review.comment].filter(Boolean).join('：') || '审核模型驳回'
    await handleRejectCommand(`${record.id} ${reason}`, { rsiDir, reviewedBy: 'gate', now })
    return { action: 'rejected', review }
  }
  return { action: 'deferred', review }
}

export function mountAutoEvolution(ctx: any, options: AutoEvolutionOptions): AutoEvolution {
  const { rsiDir } = options
  const now = options.now ?? (() => new Date())
  // Keep room to gate what was proposed today; a pause must not strand paid-for proposals.
  const budget: RsiBudgetConfig = { proposeReserveTokens: 20_000, ...options.budget }
  const warn = options.onWarn ?? (() => {})
  const llm =
    options.llmClient ??
    createHostLlmClient(ctx, {
      rsiDir,
      defaultMaxTokens: options.maxTokens ?? 32768,
      onTokenUsage: (usage, entry) => recordTokenConsumption(rsiDir, usage, entry.tag, budget, now()),
    })
  // Creation time per session (from the ledger), so the queue proposes recent friction first.
  const sessionTimes = new Map(readSessionSummaries(rsiDir).map(s => [s.sessionId, s.createdAt]))
  // Working directory per session, to recover project roots for legacy projects without meta.
  const sessionCwds = new Map<string, string>()
  const remember = (summary: { sessionId: string; createdAt: number; cwd?: string }) => {
    sessionTimes.set(summary.sessionId, summary.createdAt)
    if (summary.cwd) sessionCwds.set(summary.sessionId, summary.cwd)
  }
  // External memory for proposals and gating, cached per (scope, projectRoot) for this cycle.
  const external = createExternalMemoryCache(options.homeDir, id => sessionCwds.get(id))
  // Declared before the queue so each proposed patch is gated right away (see afterEachCluster).
  let gateNew: () => Promise<void> = async () => {}
  const queue = createEvolutionQueue(ctx, {
    rsiDir,
    budget,
    onWarn: warn,
    now,
    sessionTime: id => sessionTimes.get(id),
    externalMemoryFor: (scope, projectKey, sessionIds) => external.forScope(scope, projectKey, rsiDir, sessionIds),
    afterEachCluster: async () => {
      // Long batches renew the lease as they go.
      if (await isLeader()) await gateNew()
    },
    ...(options.llmClient ? { llmClient: options.llmClient } : { defaultMaxTokens: options.maxTokens ?? 32768 }),
  })
  const owner = options.leaderOwner ?? processOwnerId()
  const isLeader = () => tryAcquireLeadership(rsiDir, owner, now()).catch(() => false)
  const timers: Array<ReturnType<typeof setTimeout>> = []
  let disposed = false
  let cycle: Promise<void> | null = null

  gateNew = async () => {
    const adopted = readAdoptions(rsiDir)
    for (const { record, filePath } of listPendingPatches(rsiDir)) {
      if (disposed) return
      // Clean up stale pending files whose exact patch was already approved and adopted.
      const alreadyAdopted = adopted.some(
        a =>
          a.patchId === record.id &&
          a.target === record.patch.target &&
          (a.content?.trim() === record.patch.content.trim() ||
            a.contentPreview.trim() === record.patch.content.trim().slice(0, 200)),
      )
      if (alreadyAdopted) {
        try {
          fs.unlinkSync(filePath)
        } catch {
          // ignore
        }
        continue
      }
      const markerFile = gateMarkerPath(rsiDir, record.id)
      if (fs.existsSync(markerFile)) {
        try {
          const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8')) as { patchCreatedAt?: string }
          if (!marker.patchCreatedAt || marker.patchCreatedAt === record.createdAt) continue
        } catch {
          continue
        }
      }
      if (!checkBudgetAllowance(rsiDir, undefined, budget, now()).allowed) return
      try {
        await gatePendingPatch(
          rsiDir,
          record,
          llm,
          now,
          external.forScope(record.patch.scope, record.projectKey, rsiDir),
        )
      } catch (err) {
        warn(`gate failed for ${record.id}: ${String(err)}`)
        return
      }
    }
  }

  const evaluate = async () => {
    try {
      const sessions = readSessionSummaries(rsiDir)
      const decisions = evaluateTrials(rsiDir, sessions, now())
      const changed = await applyTrialDecisions(rsiDir, decisions, now())
      if (changed > 0) warn(`trial evaluation rolled back ${changed} memory entr${changed === 1 ? 'y' : 'ies'}`)
    } catch (err) {
      warn(`trial evaluation failed: ${String(err)}`)
    }
  }

  /** Keep memory files under their caps so they never stop accepting new entries. */
  const compactFull = () => compactFullMemory(rsiDir, llm, budget, warn, now, () => disposed)

  const maybeImprove = async () => {
    if (!isImprovementDue(rsiDir, now()) || !checkBudgetAllowance(rsiDir, undefined, budget, now()).allowed) return
    const sessions = loadAllV4Sessions(options.sessionsRoot)
    const episodes = sessions.flatMap(s => buildEpisodesFromSession(s, { deduplicateInherited: true, mergeSameStepParallel: true }))
    const clusters = clusterFrictionEpisodes(episodes).slice(0, IMPROVE_CLUSTERS)
    if (clusters.length === 0) return
    const round = await runImprovementRound({
      rsiDir,
      clusters,
      llm,
      sessionEventsById: new Map(sessions.map(s => [s.header.id, s.events])),
      adopt: true,
    })
    const file = improveStatePath(rsiDir)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(
      file,
      `${JSON.stringify({ lastRunAt: now().toISOString(), reviewCountAtLastRun: readReviewLog(rsiDir).length, adopted: round?.adopted ?? false }, null, 2)}\n`,
      'utf8',
    )
  }

  const runCycle = (): Promise<void> => {
    if (!cycle) {
      cycle = (async () => {
        try {
          if (!(await isLeader())) return
          // Leftovers first (e.g. from a budget pause), then propose; each new patch is gated as
          // soon as it is proposed.
          await gateNew()
          await queue.drain()
          // The first full scan is done once everything it queued has been proposed.
          if (historyQueued && queue.getPendingClusterCount() === 0) {
            writeScanState(rsiDir, { completed: true, completedAt: now().toISOString() })
            historyQueued = false
          }
          await compactFull()
          await deduplicateCrossScopeMemory(rsiDir).catch(err => warn(`cross-scope dedupe failed: ${String(err)}`))
          await maybeImprove()
        } catch (err) {
          warn(`evolution cycle failed: ${String(err)}`)
        }
      })().finally(() => {
        cycle = null
      })
    }
    return cycle
  }

  let historyQueued = false
  const scanHistory = async (): Promise<number> => {
    const full = !readScanState(rsiDir).completed
    const known = new Map(readSessionSummaries(rsiDir).filter(s => s.filePath).map(s => [s.filePath!, s]))
    const changed = listSessionLogFiles(options.sessionsRoot).filter(f => {
      const prev = known.get(f.filePath)
      return full || !prev || prev.mtimeMs !== f.mtimeMs || prev.size !== f.size || (prev.version ?? 1) < SESSION_SUMMARY_VERSION
    })
    const parsed: Array<{ session: ParsedSessionV4; file: (typeof changed)[number] }> = []
    for (const file of changed) {
      try {
        parsed.push({ session: readSessionV4File(file.filePath), file })
      } catch {
        // a torn or still-being-written log; the next scan retries it
      }
    }
    // Chronological, so a statement counts as a repeat only of what was said before it.
    parsed.sort((a, b) => a.session.header.createdAt - b.session.header.createdAt)
    const episodes: FrictionEpisode[] = []
    for (const { session, file } of parsed) {
      if (disposed) return 0
      const friction = buildEpisodesFromSession(session, { deduplicateInherited: true, mergeSameStepParallel: true })
      const statements = statementEpisodesFor(rsiDir, session)
      const passive = passiveDiscoveryEpisodesFor(rsiDir, session, options.homeDir)
      const summary = summarizeSession(session, [...friction, ...statements, ...passive], file)
      writeSessionSummary(rsiDir, summary)
      remember({ ...summary, cwd: session.header.cwd })
      episodes.push(...friction, ...statements, ...passive)
    }
    queue.enqueueEpisodes(episodes)
    historyQueued = full
    return episodes.length
  }

  const schedule = (fn: () => void, ms: number, repeat: boolean) => {
    const t = repeat ? setInterval(fn, ms) : setTimeout(fn, ms)
    if (typeof (t as any)?.unref === 'function') (t as any).unref()
    timers.push(t)
  }

  schedule(
    () => {
      void (async () => {
        if (!(await isLeader())) return
        await scanHistory().catch(err => warn(`history scan failed: ${String(err)}`))
        await evaluate()
        await runCycle()
      })()
    },
    options.startupDelayMs ?? 60_000,
    false,
  )
  schedule(
    () => {
      // Followers retry here, taking over (with a catch-up scan) once the leader's lease lapses.
      void (async () => {
        if (!(await isLeader())) return
        await scanHistory().catch(err => warn(`history scan failed: ${String(err)}`))
        await evaluate()
        await runCycle()
      })()
    },
    options.cycleIntervalMs ?? 6 * HOUR_MS,
    true,
  )

  return {
    onSessionExtracted(session, frictionEpisodes) {
      if (disposed) return
      void isLeader().then(leader => {
        // A follower's sessions reach the leader through its incremental scan of the logs.
        if (leader && !disposed) handleExtracted(session, frictionEpisodes)
      })
    },
    runCycle,
    scanHistory,
    dispose() {
      disposed = true
      for (const t of timers) clearTimeout(t as any)
      queue.dispose()
      releaseLeadership(rsiDir, owner)
    },
  }

  function handleExtracted(session: LiveSessionLike, frictionEpisodes: readonly FrictionEpisode[]): void {
    try {
      const parsed = liveSessionToParsed(session)
      const statementEpisodes = statementEpisodesFor(rsiDir, parsed)
      const passiveEpisodes = passiveDiscoveryEpisodesFor(rsiDir, parsed, options.homeDir)
      const summary = summarizeSession(parsed, [...frictionEpisodes, ...statementEpisodes, ...passiveEpisodes])
      writeSessionSummary(rsiDir, summary)
      remember({ ...summary, cwd: parsed.header.cwd })
      queue.enqueueEpisodes([...frictionEpisodes, ...statementEpisodes, ...passiveEpisodes])
    } catch (err) {
      warn(`statement extraction failed: ${String(err)}`)
      queue.enqueueEpisodes(frictionEpisodes)
    }
    void runCycle()
  }
}

/** Keep memory files under their caps so they never stop accepting new entries. */
export async function compactFullMemory(
  rsiDir: string,
  llm: LlmClient,
  budget?: RsiBudgetConfig,
  warn: (msg: string) => void = () => {},
  now: () => Date = () => new Date(),
  isDisposed: () => boolean = () => false,
): Promise<void> {
  for (const ref of memoryFiles(rsiDir)) {
    if (isDisposed() || !needsCompaction(ref)) continue
    if (budget && !checkBudgetAllowance(rsiDir, undefined, budget, now()).allowed) return
    const res = await compactMemoryFile(rsiDir, ref, llm, { now: now() }).catch(err => ({ compacted: false, before: 0, reason: String(err) }))
    if (!res.compacted) warn(`compaction of ${ref.label} skipped: ${res.reason}`)
  }
}

export interface EvolveOfflineOptions {
  rsiDir: string
  sessions: ParsedSessionV4[]
  llm: LlmClient
  budget?: RsiBudgetConfig
  now?: () => Date
  onWarn?: (message: string) => void
  maxTokens?: number
  /**
   * External memory (AGENTS.md / MCP) per scope for offline proposals. The benchmark path
   * MUST pass nothing (or `[]`): today's external files may postdate the cutoff (leakage)
   * and Arm B never sees them either (fairness).
   */
  externalMemoryFor?: (
    scope: 'user' | 'invariant' | 'domain',
    projectKey: string | null,
    sessionIds?: readonly string[],
  ) => ExternalMemorySource[]
}

/**
 * Offline evolution pipeline over a fixed batch of sessions (e.g. for benchmark training split).
 * Runs: extract friction & statements -> queue -> drain (propose & model gate) -> compact.
 * Guards are left unapproved. Trials are skipped as there are no subsequent sessions.
 */
export async function evolveOffline(options: EvolveOfflineOptions): Promise<void> {
  const { rsiDir, sessions, llm } = options
  const now = options.now ?? (() => new Date())
  const warn = options.onWarn ?? (() => {})
  initRsiRepo(rsiDir)

  const sorted = [...sessions].sort((a, b) => a.header.createdAt - b.header.createdAt)
  const episodes: FrictionEpisode[] = []
  const sessionTimes = new Map<string, number>()

  for (const session of sorted) {
    const friction = buildEpisodesFromSession(session, { deduplicateInherited: true, mergeSameStepParallel: true })
    const statements = statementEpisodesFor(rsiDir, session)
    const passive = passiveDiscoveryEpisodesFor(rsiDir, session)
    const summary = summarizeSession(session, [...friction, ...statements, ...passive])
    writeSessionSummary(rsiDir, summary)
    sessionTimes.set(session.header.id, session.header.createdAt)
    episodes.push(...friction, ...statements, ...passive)
  }

  const externalFor: NonNullable<EvolveOfflineOptions['externalMemoryFor']> =
    options.externalMemoryFor ?? (() => [])
  const gateNew = async () => {
    for (const { record } of listPendingPatches(rsiDir)) {
      if (fs.existsSync(gateMarkerPath(rsiDir, record.id))) continue
      if (options.budget && !checkBudgetAllowance(rsiDir, undefined, options.budget, now()).allowed) return
      try {
        await gatePendingPatch(rsiDir, record, llm, now, externalFor(record.patch.scope, record.projectKey))
      } catch (err) {
        warn(`gate failed for ${record.id}: ${String(err)}`)
        return
      }
    }
  }

  const queue = createEvolutionQueue(null, {
    rsiDir,
    budget: options.budget,
    llmClient: llm,
    onWarn: warn,
    now,
    sessionTime: id => sessionTimes.get(id),
    externalMemoryFor: (scope, projectKey, sessionIds) => externalFor(scope, projectKey, sessionIds),
    afterEachCluster: async () => {
      await gateNew()
    },
    ...(options.maxTokens !== undefined ? { defaultMaxTokens: options.maxTokens } : {}),
  })

  try {
    queue.enqueueEpisodes(episodes)
    await queue.drain()
    await gateNew()
    await compactFullMemory(rsiDir, llm, options.budget, warn, now)
  } finally {
    queue.dispose()
  }
}

