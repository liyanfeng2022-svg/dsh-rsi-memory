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
import { dropPendingPatch, handleApproveCommand, handleRejectCommand, listPendingPatches, reviewedClusterIds } from '../commands/approve.ts'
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
import { checkBudgetAllowance, checkExtractAllowance, recordTokenConsumption } from './budget.ts'
import { evidenceFor } from './evidence.ts'
import { addCandidate, habitId } from './habit-candidates.ts'
import type { ExtractKind } from './extract-state.ts'
import { extractFromSession, extractionEnabledAt, markForExtraction, pendingExtractions } from './session-extract.ts'
import type { ExternalMemorySource } from './external-memory.ts'
import { readExternalMemory, summarizeExternalUsage } from './external-memory.ts'
import type { LlmClient } from './llm-client.ts'
import { createHostLlmClient } from './llm-client.ts'
import { resolvePatchTargetFilePath } from './probe-l0.ts'
import {
  compactMemoryFile,
  deduplicateCrossScopeMemory,
  memoryFiles,
  needsCompaction,
  offloadProceduralEntriesToSkills,
} from './compact.ts'
import { checkFileBudgetForPatch, replaceOverturnedEntry } from './gate.ts'
import { createEvolutionQueue } from './queue.ts'
import { readSessionSummaries, SESSION_SUMMARY_VERSION, summarizeSession, writeSessionSummary } from './session-ledger.ts'
import { learnLogins, nameLogins } from './machine-access.ts'
import type { ReviewOutput } from './reviewer.ts'
import { ONE_OFF, readReviewLog, reviewLessons } from './review-log.ts'
import { reviewPatch } from './reviewer.ts'
import { processOwnerId, releaseLeadership, tryAcquireLeadership } from './leader.ts'
import { refreshPortableMemoryExport } from './portable-export.ts'
import { extractPointers, notePointerUse } from './pointers.ts'
import { extractProcedures } from './procedure-extract.ts'
import { learnFromUse } from './procedures.ts'
import { pruneLowRoiSkills } from './roi.ts'
import { runSelfCheck } from './self-check.ts'
import { syncRsiRepository } from './sync.ts'
import { applyTrialDecisions, evaluateTrials } from './trial.ts'

const GUARD_TARGETS = new Set(['reflex_guards.json', '4_reflex_guards.json'])
const HOUR_MS = 60 * 60 * 1000

export interface SessionExtractConfig {
  /** Read finished sessions with the model to learn habits (default true). */
  enabled?: boolean
  /** Daily token cap for this reading, separate from `budget.dailyTokens` (default 500k). */
  dailyTokens?: number
}

export interface AutoEvolutionOptions {
  extract?: SessionExtractConfig
  /** Correct remembered habits that disagree with the user's own past words (default on). */
  selfCheck?: { enabled?: boolean }
  /** Remember on this machine how to log in to the user's servers, never a password (default on). */
  machineAccess?: { enabled?: boolean }
  /** Keep ways of doing recurring tasks that worked, as skills (default off; reads within `extract.dailyTokens`). */
  procedures?: { enabled?: boolean }
  /** Remember which existing skill or call does what the user names (default on; reads within `extract.dailyTokens`, only after a detour). */
  pointers?: { enabled?: boolean }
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

/** Asked once it is a one-off; kept, so that asking again in another session counts as the second time. */
function keepAsCandidate(rsiDir: string, { patch, projectKey }: PendingPatchRecord, now: Date): void {
  const sessionId = patch.evidenceEpisodeIds.at(-1)?.match(/^(.+)#habit$/)?.[1]
  if (!sessionId || patch.op === 'remove_entry') return
  addCandidate(rsiDir, { id: habitId('cand', projectKey, patch.content), projectKey, patch, sessionId, createdAt: now.toISOString() })
}

/**
 * Whether this only makes a habit stricter because the user mentioned it again. Such rewrites added
 * demands the user never made; what they newly say reaches the habit through its own quotes.
 */
function onlyRepeats(rsiDir: string, record: PendingPatchRecord): boolean {
  const { patch } = record
  return (
    patch.op === 'replace_entry' && !patch.quotes?.length && reviewedClusterIds(record).every(id => id.includes('-user_repeat-')) &&
    !!patch.replacesEntry && evidenceFor(rsiDir, patch.replacesEntry) !== null
  )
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
): Promise<{ action: 'human' | 'approved' | 'rejected' | 'deferred' | 'dropped'; review?: ReviewOutput }> {
  const mark = (data: Record<string, unknown>) => {
    const file = gateMarkerPath(rsiDir, record.id)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify({ patchCreatedAt: record.createdAt, ...data }, null, 2)}\n`, 'utf8')
  }
  if (onlyRepeats(rsiDir, record)) {
    // Not a rejection: as a lesson it would count against the habit itself.
    dropPendingPatch(rsiDir, record.id, now())
    return { action: 'dropped' }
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
  let budgetCheck = checkFileBudgetForPatch(rsiDir, record)
  if (budgetCheck.exceeds) {
    // Zero-intervention recovery: deduplicate cross-scope redundancies, offload oversized procedural
    // bullets to cold-tier skills, and run LLM compaction immediately, then re-check budget before giving up.
    await deduplicateCrossScopeMemory(rsiDir).catch(() => 0)
    const targetRef = budgetCheck.ref
    if (targetRef && fs.existsSync(targetRef.file)) {
      await offloadProceduralEntriesToSkills(rsiDir, targetRef, { now: now() }).catch(() => null)
      budgetCheck = checkFileBudgetForPatch(rsiDir, record)
      if (budgetCheck.exceeds) {
        await compactMemoryFile(rsiDir, targetRef, llm, { now: now(), ignoreCooldown: true }).catch(() => {})
        budgetCheck = checkFileBudgetForPatch(rsiDir, record)
      }
    }
    if (budgetCheck.exceeds) {
      mark({
        action: 'human',
        at: now().toISOString(),
        reason: '文件将超出上限',
        projectedTokens: budgetCheck.projectedTokens,
        budget: budgetCheck.budget,
      })
      return { action: 'human' }
    }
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
      op: record.patch.op,
      replacesEntry: record.patch.replacesEntry,
      rationale: record.patch.rationale,
      existingMemory,
      externalMemory,
      lessons: reviewLessons(readReviewLog(rsiDir), 12),
    },
    llm,
  )
  const accepted = review.decision === 'approve' || (review.decision === 'edit' && review.revisedContent)
  const instead = accepted ? await replaceOverturnedEntry(rsiDir, record, review, targetMemory, llm, now()) : undefined
  mark({ at: now().toISOString(), review, externalMemory: summarizeExternalUsage(externalMemory) })

  if (accepted) {
    const text = instead ?? (review.decision === 'edit' ? review.revisedContent : undefined)
    const input = text ? `${record.id} --edit ${text}` : record.id
    const res = await handleApproveCommand(input, { rsiDir, reviewedBy: 'gate', now })
    return { action: res.kind === 'success' ? 'approved' : 'deferred', review }
  }
  if (review.decision === 'reject') {
    const reason = [review.reasons.join('、'), review.comment].filter(Boolean).join('：') || '审核模型驳回'
    await handleRejectCommand(`${record.id} ${reason}`, { rsiDir, reviewedBy: 'gate', now })
    if (review.reasons.includes(ONE_OFF)) keepAsCandidate(rsiDir, record, now())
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
  const extractEnabled = options.extract?.enabled !== false
  /** Live sessions waiting to be read; after a restart they are found again by their log. */
  const liveSessions = new Map<string, ParsedSessionV4>()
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

  const loadForExtraction = (id: string): ParsedSessionV4 | null => {
    const live = liveSessions.get(id)
    if (live) return live
    const log = listSessionLogFiles(options.sessionsRoot).find(f => path.basename(path.dirname(f.filePath)) === id)
    try {
      return log ? readSessionV4File(log.filePath) : null
    } catch {
      return null
    }
  }

  const accessEnabled = options.machineAccess?.enabled !== false
  const rememberLogins = (session: ParsedSessionV4) => {
    if (!accessEnabled) return
    try {
      learnLogins(rsiDir, session)
    } catch (err) {
      warn(`reading logins of ${session.header.id} failed: ${String(err)}`)
    }
  }

  // Off unless asked for: in our tests they did not reliably save tokens, and outdated ones cost some.
  const proceduresEnabled = extractEnabled && options.procedures?.enabled === true
  // On: in our tests they saved tokens and loops, the background included.
  const pointersEnabled = extractEnabled && options.pointers?.enabled !== false
  const correct = options.selfCheck?.enabled !== false
  const learnUse = (session: ParsedSessionV4) => {
    if (pointersEnabled) {
      try {
        notePointerUse(rsiDir, session, options.homeDir)
      } catch (err) {
        warn(`checking the pointers used in ${session.header.id} failed: ${String(err)}`)
      }
    }
    if (!proceduresEnabled) return
    try {
      learnFromUse(rsiDir, session, options.homeDir)
    } catch (err) {
      warn(`checking the procedures used in ${session.header.id} failed: ${String(err)}`)
    }
  }
  const markForReading = (id: string) => {
    markForExtraction(rsiDir, id, now())
    if (proceduresEnabled) markForExtraction(rsiDir, id, now(), 'procedure')
    if (pointersEnabled) markForExtraction(rsiDir, id, now(), 'pointer')
  }

  const extractPending = async () => {
    if (!extractEnabled) return
    const allowed = () => !disposed && checkExtractAllowance(rsiDir, options.extract?.dailyTokens, now())
    const home = options.homeDir !== undefined ? { homeDir: options.homeDir } : {}
    const done = new Map<string, ParsedSessionV4>()
    /** Calls `read` for each waiting session; false once the model cannot be reached or may not be asked. */
    const each = async (kind: ExtractKind, read: (session: ParsedSessionV4, id: string) => Promise<{ status: string; error?: string }>): Promise<boolean> => {
      for (const id of pendingExtractions(rsiDir, kind)) {
        // A long backlog renews the lease as it goes.
        if (!allowed() || !(await isLeader())) return false
        const session = loadForExtraction(id)
        if (!session) continue
        const res = await read(session, id)
        if (res.status === 'failed' || res.status === 'unavailable') warn(`${kind === 'session' ? 'habit' : kind} extraction ${res.status} for ${id}: ${res.error}`)
        if (res.status === 'unavailable') return false
        done.set(id, session)
      }
      return true
    }
    // Habits first: they matter most when the allowance runs out.
    const reached = await each('session', async (session, id) => {
      if (accessEnabled) await nameLogins(rsiDir, session, llm).catch(err => warn(`naming the machines of ${id} failed: ${String(err)}`))
      return extractFromSession(rsiDir, session, llm, { now, allowed, ...home })
    })
    if (reached && proceduresEnabled) await each('procedure', session => extractProcedures(rsiDir, session, llm, { now, allowed, correct, ...home }))
    if (reached && pointersEnabled) await each('pointer', session => extractPointers(rsiDir, session, llm, { now, allowed, correct, ...home }))
    const waiting = new Set([...pendingExtractions(rsiDir), ...(proceduresEnabled ? pendingExtractions(rsiDir, 'procedure') : []), ...(pointersEnabled ? pendingExtractions(rsiDir, 'pointer') : [])])
    // One that went on meanwhile is another object, still to be read.
    for (const [id, session] of done) if (!waiting.has(id) && liveSessions.get(id) === session) liveSessions.delete(id)
  }

  const evaluate = async () => {
    try {
      const sessions = readSessionSummaries(rsiDir)
      const decisions = evaluateTrials(rsiDir, sessions, now())
      const changed = await applyTrialDecisions(rsiDir, decisions, now())
      if (changed > 0) warn(`trial evaluation rolled back ${changed} memory entr${changed === 1 ? 'y' : 'ies'}`)
      const pruned = await pruneLowRoiSkills(rsiDir, sessions, { now: now() })
      if (pruned.archivedSkills.length > 0) {
        warn(`archived ${pruned.archivedSkills.length} unused RSI skill(s): ${pruned.archivedSkills.join(', ')}`)
      }
    } catch (err) {
      warn(`trial evaluation failed: ${String(err)}`)
    }
  }

  /** Keep memory files under their caps so they never stop accepting new entries. */
  const compactFull = () => compactFullMemory(rsiDir, llm, budget, warn, now, () => disposed)

  /** After every rewrite of this cycle, so what the next session loads has been checked. */
  const correctOwnMemory = async () => {
    if (options.selfCheck?.enabled === false) return
    const res = await runSelfCheck(rsiDir, llm, { now, allowed: () => !disposed && checkBudgetAllowance(rsiDir, undefined, budget, now()).allowed })
    if (res.error) warn(`self-check stopped: ${res.error}`)
    if (res.corrected + res.moved + res.disabled > 0) warn(`self-check: ${res.corrected} corrected, ${res.moved} moved, ${res.disabled} disabled`)
  }

  const runCycle = (): Promise<void> => {
    if (!cycle) {
      cycle = (async () => {
        try {
          if (!(await isLeader())) return
          // Pull remote personal memory updates first if `~/.dsh/rsi` has a configured git origin.
          await syncRsiRepository(rsiDir).catch(err => warn(`rsi git pull failed: ${String(err)}`))
          // Proactively deduplicate and compact near-full files BEFORE proposing so L0 budget checks
          // in proposeForCluster never reject valid new episodes due to an uncompacted hot file.
          await deduplicateCrossScopeMemory(rsiDir).catch(err => warn(`cross-scope dedupe failed: ${String(err)}`))
          await compactFull()
          await extractPending()
          // Leftovers first (e.g. from a budget pause), then propose; each new patch is gated as
          // soon as it is proposed.
          await gateNew()
          await queue.drain()
          // The first full scan is done once everything it queued has been proposed.
          if (historyQueued && queue.getPendingClusterCount() === 0) {
            writeScanState(rsiDir, { completed: true, completedAt: now().toISOString() })
            historyQueued = false
          } else if (queue.getPendingClusterCount() > 0 && readScanState(rsiDir).completed) {
            // The queue lives in memory: a restart now would lose what is waiting, so rescan then.
            writeScanState(rsiDir, {})
            historyQueued = true
          }
          await compactFull()
          await deduplicateCrossScopeMemory(rsiDir).catch(err => warn(`cross-scope dedupe failed: ${String(err)}`))
          await correctOwnMemory()
          await refreshPortableMemoryExport(rsiDir, {
            ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
            now: now(),
          }).catch(err => warn(`portable memory export failed: ${String(err)}`))
          await syncRsiRepository(rsiDir).catch(err => warn(`rsi git push failed: ${String(err)}`))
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
    const readSince = extractEnabled ? extractionEnabledAt(rsiDir, now()) : Infinity
    for (const { session, file } of parsed) {
      if (disposed) return 0
      rememberLogins(session)
      learnUse(session)
      const friction = buildEpisodesFromSession(session, { deduplicateInherited: true, mergeSameStepParallel: true })
      const statements = statementEpisodesFor(rsiDir, session)
      const passive = passiveDiscoveryEpisodesFor(rsiDir, session, options.homeDir)
      const summary = summarizeSession(session, [...friction, ...statements, ...passive], file)
      writeSessionSummary(rsiDir, summary)
      const readWhole = summary.interactive && file.mtimeMs >= readSince
      if (readWhole) markForReading(session.header.id)
      remember({ ...summary, cwd: session.header.cwd })
      // A sentence picked out by its words has lost who said it and what it was about, which
      // the reading of the whole session keeps: such a session is learnt from once, that way.
      episodes.push(...friction, ...(readWhole ? [] : statements), ...passive)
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
      rememberLogins(parsed)
      learnUse(parsed)
      const statementEpisodes = statementEpisodesFor(rsiDir, parsed)
      const passiveEpisodes = passiveDiscoveryEpisodesFor(rsiDir, parsed, options.homeDir)
      const summary = summarizeSession(parsed, [...frictionEpisodes, ...statementEpisodes, ...passiveEpisodes])
      writeSessionSummary(rsiDir, summary)
      const readWhole = extractEnabled && summary.interactive
      if (readWhole) {
        liveSessions.set(parsed.header.id, parsed)
        markForReading(parsed.header.id)
      }
      remember({ ...summary, cwd: parsed.header.cwd })
      queue.enqueueEpisodes([...frictionEpisodes, ...(readWhole ? [] : statementEpisodes), ...passiveEpisodes])
    } catch (err) {
      warn(`statement extraction failed: ${String(err)}`)
      queue.enqueueEpisodes(frictionEpisodes)
    }
    // A session that arrives while a cycle is running may have missed its extraction step.
    void runCycle().then(() => {
      if (!disposed && liveSessions.has(session.header.id)) return runCycle()
    })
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
    await offloadProceduralEntriesToSkills(rsiDir, ref, { now: now() }).catch(() => null)
    if (!needsCompaction(ref)) continue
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

