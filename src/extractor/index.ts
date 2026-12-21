/**
 * Friction Extractor entry point (Section 5.1 & Section 8).
 * Supports single-session file extraction, batch extraction across historical sessions,
 * and real-time session teardown extraction (`session/disposed` -> `~/.dsh/rsi/traces/<session-id>.friction.json`).
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { cleanExpiredTraces, getDefaultRsiDir } from '../loader/rsi-repo.ts'
import type { ParsedSessionV4, SessionEventRow, SessionHeaderV4 } from '../sessions/reader.ts'
import { loadAllV4Sessions, readSessionV4File } from '../sessions/reader.ts'
import type { FrictionEpisode } from '../types.ts'
import type { ExtractOptions } from './episode-builder.ts'
import { buildEpisodesFromSession } from './episode-builder.ts'

export { buildEpisodesFromSession } from './episode-builder.ts'
export {
  extractBashCommandIntent,
  isBenignBashNonZero,
  matchAndDeriveCommandRetry,
  parseBashExitCode,
  splitTopLevelShellSegments,
} from './noise-filter.ts'
export {
  buildDiscoveryEpisodes,
  detectStaleMemoryRecoveries,
  extractEnvVarNamesOnly,
  extractMemoryAnchors,
  extractSafeEndpointFromCredentialMessage,
  extractSessionDiscoveries,
  parsePasswordlessSshTarget,
  readDiscoveryIndex,
  writeSessionDiscoveries,
  type DiscoveryRecord,
} from './passive-discovery.ts'
export {
  isStandalonePasswordMessage,
  redactSensitiveText,
  redactUnknownValue,
} from './redact.ts'
export {
  harvestSecretsFromCommandOrText,
  harvestSessionSecrets,
  replaceKnownSecretsInValue,
  scrubEpisodesWithHarvestedSecrets,
} from './secret-harvest.ts'
export {
  checkMultiMatchReconstructible,
  checkStaleReadInterveningModification,
  classifyEditWriteError,
  classifyHumanUserMessage,
  classifyStaleReadReason,
  isEpisodeProbeable,
  isQuestionMessage,
} from './signals.ts'

export interface LiveSessionLike {
  readonly id: string
  readonly header: {
    readonly version?: number
    readonly id: string
    readonly createdAt: number
    readonly cwd?: string
    readonly parentSession?: string
    readonly isSeeded?: boolean
    readonly origin?: string
    readonly delegationDepth?: number
    readonly agentPreset?: string
  }
  readonly inheritedEventCount?: number
  snapshotEvents?(): readonly SessionEventRow[]
  readonly events?: readonly SessionEventRow[]
}

export interface RealtimeExtractorOptions extends ExtractOptions {
  rsiDir?: string
  homeDir?: string
  writeEmptyTrace?: boolean
  onWarn?: (message: string) => void
  /** Warn when extractFrictionFromLiveSession takes longer than this threshold in ms (default: 500). */
  slowExtractThresholdMs?: number
  /**
   * Idle timeout after `turn/end` in ms before re-extracting and overwriting `<session-id>.friction.json`
   * (default: 10 * 60 * 1000 = 10 minutes, Stage 2.0b). Set <= 0 to disable idle timer extraction.
   */
  idleExtractMs?: number
  /** Optional hook invoked whenever a session's friction episodes are extracted and written. */
  onExtracted?: (session: LiveSessionLike, episodes: readonly FrictionEpisode[], tracePath: string | null) => void
}

export function extractFrictionFromFile(
  sessionFilePath: string,
  options?: ExtractOptions,
): FrictionEpisode[] {
  const session = readSessionV4File(sessionFilePath)
  return buildEpisodesFromSession(session, options)
}

export function extractFrictionFromAllSessions(
  sessionsOrRoot?: ParsedSessionV4[] | string,
  options?: ExtractOptions,
): {
  sessions: ParsedSessionV4[]
  episodes: FrictionEpisode[]
} {
  const sessions = Array.isArray(sessionsOrRoot)
    ? sessionsOrRoot
    : loadAllV4Sessions(sessionsOrRoot)

  const episodes: FrictionEpisode[] = []
  for (const session of sessions) {
    episodes.push(...buildEpisodesFromSession(session, options))
  }
  return { sessions, episodes }
}

/**
 * Convert an in-memory `Session` object (from `@deepseek-ai/dsh-session`) into `ParsedSessionV4`
 * and extract `FrictionEpisode[]`.
 */
export function extractFrictionFromLiveSession(
  session: LiveSessionLike,
  options?: ExtractOptions,
): FrictionEpisode[] {
  return buildEpisodesFromSession(liveSessionToParsed(session), options)
}

/** Convert an in-memory dsh `Session` into the same shape as a parsed session log. */
export function liveSessionToParsed(session: LiveSessionLike): ParsedSessionV4 {
  const rawEvents: readonly SessionEventRow[] =
    typeof session.snapshotEvents === 'function'
      ? session.snapshotEvents()
      : (session.events ?? [])

  const isSeeded = Boolean(session.header.isSeeded)
  let inheritedCutoffSeq = -1
  if (isSeeded) {
    for (const ev of rawEvents) {
      if (ev.type === 'session/end-seed' && ev.data?.inherited === true) {
        inheritedCutoffSeq = ev.seq
      }
    }
    if (
      inheritedCutoffSeq === -1 &&
      typeof session.inheritedEventCount === 'number' &&
      session.inheritedEventCount > 0
    ) {
      inheritedCutoffSeq = session.inheritedEventCount - 1
    }
  }

  // Unknown cwd stays empty so resolveProjectKey returns null; never guess with process.cwd().
  const cwd = session.header.cwd ?? ''
  const header: SessionHeaderV4 = {
    type: 'session',
    version: 4,
    id: session.header.id,
    createdAt: session.header.createdAt,
    cwd,
    ...(session.header.parentSession !== undefined
      ? { parentSession: session.header.parentSession }
      : {}),
    isSeeded,
    ...(session.header.origin !== undefined ? { origin: session.header.origin } : {}),
    delegationDepth: session.header.delegationDepth ?? 0,
    ...(session.header.agentPreset !== undefined
      ? { agentPreset: session.header.agentPreset }
      : {}),
  }

  return {
    filePath: `live://${session.id}`,
    projectDirName: path.basename(cwd),
    header,
    events: [...rawEvents],
    inheritedCutoffSeq,
  }
}

/**
 * Write extracted `FrictionEpisode[]` to `<rsiDir>/traces/<sessionId>.friction.json`.
 */
export function writeSessionFrictionTrace(
  sessionId: string,
  episodes: readonly FrictionEpisode[],
  options: RealtimeExtractorOptions = {},
): string | null {
  if (episodes.length === 0 && !options.writeEmptyTrace) {
    return null
  }
  try {
    const rsiDir = options.rsiDir ?? getDefaultRsiDir(options.homeDir)
    const tracesDir = path.join(rsiDir, 'traces')
    fs.mkdirSync(tracesDir, { recursive: true })
    cleanExpiredTraces(rsiDir, 30)

    const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
    const outPath = path.join(tracesDir, `${safeId}.friction.json`)
    fs.writeFileSync(outPath, `${JSON.stringify(episodes, null, 2)}\n`, 'utf8')
    return outPath
  } catch (err) {
    options.onWarn?.(
      `Failed to write friction trace for session "${sessionId}": ${String(err)}`,
    )
    return null
  }
}

const CORDIS_ROOT_SYMBOL = Symbol.for('cordis.root')

function resolveRootContext<T extends { on(event: string, listener: (...args: any[]) => void): () => void }>(
  ctx: T & { root?: unknown; [key: symbol]: unknown },
): { on(event: string, listener: (...args: any[]) => void): () => void } {
  const candidates: unknown[] = []
  try {
    const ctorRoot = (ctx.constructor as { root?: unknown } | undefined)?.root
    if (typeof ctorRoot === 'symbol') {
      candidates.push(ctx[ctorRoot])
    }
  } catch {
    // ignore
  }
  try {
    candidates.push(ctx[CORDIS_ROOT_SYMBOL])
  } catch {
    // ignore
  }
  try {
    candidates.push(ctx.root)
  } catch {
    // Cordis 4.0 removed `ctx.root` and throws when accessing undeclared properties on a context proxy.
  }
  for (const candidate of candidates) {
    if (candidate && typeof (candidate as { on?: unknown }).on === 'function') {
      return candidate as { on(event: string, listener: (...args: any[]) => void): () => void }
    }
  }
  return ctx
}

/**
 * Subscribe to `session/disposed`, `agent/disposed`, and `turn/end` (idle timeout) on `ctx`
 * to extract friction episodes and persist `<session-id>.friction.json` under `~/.dsh/rsi/traces/`.
 *
 * Stage 2.0b (Slice Freshness):
 * - Removes the "extract at most once per session" restriction: a session can be extracted
 *   multiple times and each extraction overwrites `<session-id>.friction.json` with the latest state.
 * - Schedules an idle timer (`idleExtractMs`, default 10 minutes) after each `turn/end`.
 *   If a new `turn/start` or `turn/end` occurs on the same session, the timer resets.
 * - Retains `session/disposed`, `agent/disposed`, and plugin teardown (`ctx.effect`) triggers.
 */
export function mountRealtimeFrictionExtractor(
  ctx: {
    on(event: string, listener: (...args: any[]) => void): () => void
    effect?(fn: () => () => void, label?: string): unknown
    root?: {
      on(event: string, listener: (...args: any[]) => void): () => void
    }
    sessions?: {
      list?(): readonly LiveSessionLike[]
    }
    get?(name: string): unknown
  },
  options: RealtimeExtractorOptions = {},
): () => void {
  const slowThresholdMs = options.slowExtractThresholdMs ?? 500
  const idleExtractMs = options.idleExtractMs ?? 10 * 60 * 1000
  const liveSessions = new Set<LiveSessionLike>()
  const idleTimers = new Map<LiveSessionLike, ReturnType<typeof setTimeout>>()

  const clearIdleTimer = (session: LiveSessionLike): void => {
    const existing = idleTimers.get(session)
    if (existing !== undefined) {
      clearTimeout(existing)
      idleTimers.delete(session)
    }
  }

  const extractOne = (session: LiveSessionLike | undefined, isFinalTeardown = false): void => {
    if (!session || typeof session !== 'object') return
    clearIdleTimer(session)
    if (isFinalTeardown) {
      liveSessions.delete(session)
    } else {
      liveSessions.add(session)
    }

    const sessionId = session?.id ?? session?.header?.id ?? 'unknown'
    try {
      const startMs = performance.now()
      const episodes = extractFrictionFromLiveSession(session, options)
      const elapsedMs = performance.now() - startMs
      if (elapsedMs > slowThresholdMs) {
        options.onWarn?.(
          `Slow friction extraction for session "${sessionId}": took ${elapsedMs.toFixed(1)}ms (> ${slowThresholdMs}ms)`,
        )
      }
      const tracePath = writeSessionFrictionTrace(sessionId, episodes, options)
      options.onExtracted?.(session, episodes, tracePath)
    } catch (err) {
      // Never let trace extraction failure disrupt session teardown, but surface a warning
      options.onWarn?.(
        `Failed to extract friction episodes for session "${sessionId}": ${String(err)}`,
      )
    }
  }

  const resolveSessionFromPayload = (payload: any): LiveSessionLike | undefined => {
    if (!payload || typeof payload !== 'object') return undefined
    if (payload.session && typeof payload.session === 'object') return payload.session as LiveSessionLike
    if (payload.agent?.session && typeof payload.agent.session === 'object') {
      return payload.agent.session as LiveSessionLike
    }
    if (typeof payload.id === 'string' && payload.header && typeof payload.header === 'object') {
      return payload as LiveSessionLike
    }
    return undefined
  }

  const scheduleIdleExtract = (session: LiveSessionLike | undefined): void => {
    if (!session || typeof session !== 'object') return
    liveSessions.add(session)
    clearIdleTimer(session)
    if (idleExtractMs <= 0) return

    const timer = setTimeout(() => {
      idleTimers.delete(session)
      extractOne(session, false)
    }, idleExtractMs)
    if (typeof (timer as any)?.unref === 'function') {
      ;(timer as any).unref()
    }
    idleTimers.set(session, timer)
  }

  const rootCtx = resolveRootContext(ctx as any)

  const offSessionCreated = ctx.on('session/created', (session: LiveSessionLike) => {
    if (session && typeof session === 'object') {
      liveSessions.add(session)
    }
  })

  const offAgentCreated = ctx.on('agent/created', (payload: { agent?: { session?: LiveSessionLike } }) => {
    const sess = payload?.agent?.session
    if (sess && typeof sess === 'object') {
      liveSessions.add(sess)
    }
  })

  const offTurnStart = ctx.on('turn/start', (payload: any) => {
    const sess = resolveSessionFromPayload(payload)
    if (sess) {
      liveSessions.add(sess)
      clearIdleTimer(sess)
    }
  })

  const offTurnEnd = ctx.on('turn/end', (payload: any) => {
    const sess = resolveSessionFromPayload(payload)
    if (sess) {
      scheduleIdleExtract(sess)
    } else if (liveSessions.size === 1) {
      // Fallback if turn/end payload omitted session reference and there is a single tracked session
      scheduleIdleExtract([...liveSessions][0])
    }
  })

  const offAgentDisposed = ctx.on('agent/disposed', (payload: { agent?: { session?: LiveSessionLike } }) => {
    const sess = payload?.agent?.session
    if (sess && typeof sess === 'object') {
      extractOne(sess, true)
    }
  })

  // Registered last so unit tests whose mock `ctx.on` captures the last listener
  // (`on(_event, listener) { disposedListener = listener }`) capture `session/disposed`.
  const offDisposed = ctx.on('session/disposed', (session: LiveSessionLike) => {
    extractOne(session, true)
  })
  const offRootDisposed =
    rootCtx !== ctx
      ? rootCtx.on('session/disposed', (session: LiveSessionLike) => {
          extractOne(session, true)
        })
      : () => {}

  const resolveSessionsStore = (): { list?(): readonly LiveSessionLike[] } | undefined => {
    if (typeof ctx.get === 'function') {
      try {
        const s = (ctx.get as (name: string, strict?: boolean) => unknown)('sessions', false)
        if (s && typeof s === 'object') return s as { list?(): readonly LiveSessionLike[] }
      } catch {
        // ignore
      }
    }
    try {
      const s = ctx.sessions
      if (s && typeof s === 'object') return s
    } catch {
      // Accessing ctx.sessions on a Cordis plugin context without inject throws
    }
    return undefined
  }

  const flushRemaining = (): void => {
    for (const timer of idleTimers.values()) {
      clearTimeout(timer)
    }
    idleTimers.clear()
    const store = resolveSessionsStore()
    if (store && typeof store.list === 'function') {
      try {
        for (const sess of store.list()) {
          liveSessions.add(sess)
        }
      } catch {
        // ignore
      }
    }
    for (const sess of [...liveSessions]) {
      extractOne(sess, true)
    }
  }

  const onProcessExit = (): void => {
    flushRemaining()
  }
  process.once('beforeExit', onProcessExit)
  process.once('exit', onProcessExit)

  let disposed = false
  const cleanup = (): void => {
    if (disposed) return
    disposed = true
    process.removeListener('beforeExit', onProcessExit)
    process.removeListener('exit', onProcessExit)
    flushRemaining()
    offDisposed()
    offRootDisposed()
    offSessionCreated()
    offAgentCreated()
    offTurnStart()
    offTurnEnd()
    offAgentDisposed()
  }

  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => cleanup, 'rsi-memory:realtime-friction-extractor')
    } catch {
      // Fallback if ctx.effect is a stub in unit tests
    }
  }

  return cleanup
}
