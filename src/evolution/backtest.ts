/**
 * Zero-token historical backtest for pending patches (Stage 2 review aid).
 *
 * Replays the recorded tool calls of a corpus split through each patch's call pattern:
 * - a reflex guard rule (`reflex_guards.json` / `4_reflex_guards.json`): `argMatchPattern`
 * - any other patch with `errorSignature.callPattern`: `badRegex`
 *
 * For each split it reports how many calls the pattern matches, how many of those failed or
 * were friction (true hits), how many were clean (would be false positives for a guard), and
 * how many of the split's episodes in the same cluster the pattern catches.
 *
 * `dev` is in-sample (the evidence came from it): low recall there means the pattern does not
 * even describe its own evidence. `test` is held out: it estimates how often the patch applies
 * and, for guards, how often it would block a legitimate call.
 *
 * Prompt-only patches (no pattern) still get the cluster's recurrence count in each split,
 * which bounds how much they could help.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { listPendingPatches } from '../commands/approve.ts'
import { buildEpisodesFromSession } from '../extractor/episode-builder.ts'
import { parseBashExitCode } from '../extractor/noise-filter.ts'
import { redactSensitiveText } from '../extractor/redact.ts'
import { harvestSessionSecrets, replaceKnownSecretsInValue } from '../extractor/secret-harvest.ts'
import type { ParsedSessionV4, SessionEventRow } from '../sessions/reader.ts'
import { getOwnEvents, loadAllV4Sessions } from '../sessions/reader.ts'
import type { FrictionEpisode, PendingPatchRecord, ProposedPatch } from '../types.ts'
import { clusterFrictionEpisodes } from './cluster.ts'

export type CorpusSplitName = 'dev' | 'test'

export interface PatchCallPattern {
  source: 'guard' | 'callPattern'
  toolName: string
  field?: string
  regex: string
  goodRegex?: string
}

export interface RecordedToolCall {
  sessionId: string
  seq: number
  turn: number
  toolName: string
  args: unknown
  failed: boolean
}

export interface SplitBacktest {
  sessions: number
  /** Calls to the pattern's tool in this split. */
  toolCalls: number
  matched: number
  /** Matched calls that errored (non-bash `isError`, bash non-zero exit). */
  matchedFailed: number
  /** Matched calls that are the failed action of a friction episode. */
  matchedFriction: number
  /** Matched calls that neither failed nor caused friction: false positives for a guard. */
  matchedClean: number
  /** Episodes in this split that fall in the patch's cluster. */
  clusterEpisodes: number
  clusterSessions: number
  /**
   * Cluster episodes the pattern catches: the failed call itself, or for user-feedback
   * signals (correction / interrupt / revert) any matched call in the same turn, because
   * their `snapshotSeq` is only the turn's last call.
   */
  clusterEpisodesCaught: number
  /** Up to 3 redacted, truncated clean matches for the reviewer to eyeball. */
  cleanExamples: string[]
}

export interface PatchBacktest {
  patchId: string
  clusterId: string
  pattern?: PatchCallPattern
  /** Why no pattern could be evaluated (prompt-only patch, invalid regex, ...). */
  patternNote?: string
  splits: Record<CorpusSplitName, SplitBacktest>
}

export interface BacktestReport {
  generatedAt: string
  rsiDir: string
  patches: PatchBacktest[]
}

const GUARD_TARGETS = new Set(['reflex_guards.json', '4_reflex_guards.json'])
const TURN_LEVEL_SIGNALS = new Set(['user_correction', 'user_interrupt', 'user_revert'])
const EXAMPLE_MAX_CHARS = 160

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The pattern a patch can be replayed with, or a note saying why it has none. */
export function extractPatchCallPattern(patch: ProposedPatch): { pattern?: PatchCallPattern; note?: string } {
  if (GUARD_TARGETS.has(patch.target)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(patch.content)
    } catch {
      return { note: 'guard content is not valid JSON' }
    }
    const rule = Array.isArray(parsed) ? parsed[0] : parsed
    if (
      isPlainObject(rule) &&
      typeof rule.toolName === 'string' &&
      isPlainObject(rule.argMatchPattern) &&
      typeof rule.argMatchPattern.regex === 'string'
    ) {
      const field = rule.argMatchPattern.field
      return {
        pattern: {
          source: 'guard',
          toolName: rule.toolName,
          ...(typeof field === 'string' ? { field } : {}),
          regex: rule.argMatchPattern.regex,
        },
      }
    }
    return { note: 'guard rule has no toolName / argMatchPattern.regex' }
  }

  const sig = patch.errorSignature
  if (sig?.callPattern && typeof sig.callPattern.badRegex === 'string') {
    return {
      pattern: {
        source: 'callPattern',
        toolName: sig.toolName,
        ...(sig.callPattern.field !== undefined ? { field: sig.callPattern.field } : {}),
        regex: sig.callPattern.badRegex,
        ...(sig.callPattern.goodRegex !== undefined ? { goodRegex: sig.callPattern.goodRegex } : {}),
      },
    }
  }
  if (sig?.sequencePattern) return { note: 'sequencePattern is not replayed by this backtest' }
  return { note: 'prompt-only patch: no call pattern to replay' }
}

/** Same field extraction as the guard compiler: a named field, or the whole argument object. */
function targetString(args: unknown, field: string | undefined): string | undefined {
  if (field !== undefined) {
    if (!isPlainObject(args) || !Object.hasOwn(args, field)) return undefined
    const raw = args[field]
    if (raw === undefined || raw === null) return undefined
    if (typeof raw === 'string') return raw
    try {
      return JSON.stringify(raw)
    } catch {
      return undefined
    }
  }
  if (args === undefined || args === null) return undefined
  if (typeof args === 'string') return args
  try {
    return JSON.stringify(args)
  } catch {
    return undefined
  }
}

function eventText(ev: SessionEventRow): string {
  const content = ev.data?.content ?? ev.data?.message?.content
  if (!Array.isArray(content)) return ''
  return content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('')
}

/** The session's own tool calls (inherited seed events skipped) with their outcome. */
export function collectRecordedToolCalls(session: ParsedSessionV4): RecordedToolCall[] {
  const events = replaceKnownSecretsInValue(getOwnEvents(session, true), harvestSessionSecrets(session))
  const calls = new Map<string, RecordedToolCall>()
  const order: RecordedToolCall[] = []
  for (const ev of events) {
    if (ev.type === 'tool/call') {
      let args: unknown = ev.data?.arguments
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args)
        } catch {
          // keep the raw string
        }
      }
      const call: RecordedToolCall = {
        sessionId: session.header.id,
        seq: ev.seq,
        turn: Number(ev.data?.turn ?? 0),
        toolName: String(ev.data?.name ?? 'unknown'),
        args,
        failed: false,
      }
      calls.set(String(ev.data?.callId ?? ''), call)
      order.push(call)
    } else if (ev.type === 'tool/result') {
      const callId = String(ev.data?.message?.toolCallId ?? ev.data?.message?.source?.callId ?? '')
      const call = calls.get(callId)
      if (!call) continue
      if (ev.data?.message?.isError) {
        call.failed = true
      } else if (call.toolName === 'bash') {
        const code = parseBashExitCode(eventText(ev))
        if (code !== undefined && code !== 0) call.failed = true
      }
    }
  }
  return order
}

export interface SplitData {
  sessions: ParsedSessionV4[]
  calls: RecordedToolCall[]
  episodes: FrictionEpisode[]
  /** episodeId -> clusterId, from clustering this split on its own (cluster ids are deterministic). */
  clusterIdByEpisode: Map<string, string>
}

export function prepareSplitData(sessions: ParsedSessionV4[]): SplitData {
  const calls: RecordedToolCall[] = []
  const episodes: FrictionEpisode[] = []
  for (const s of sessions) {
    calls.push(...collectRecordedToolCalls(s))
    episodes.push(...buildEpisodesFromSession(s, { deduplicateInherited: true, mergeSameStepParallel: true }))
  }
  const clusterIdByEpisode = new Map<string, string>()
  for (const c of clusterFrictionEpisodes(episodes)) {
    for (const id of c.allEpisodeIds) clusterIdByEpisode.set(id, c.clusterId)
  }
  return { sessions, calls, episodes, clusterIdByEpisode }
}

function emptySplit(sessions: number): SplitBacktest {
  return {
    sessions,
    toolCalls: 0,
    matched: 0,
    matchedFailed: 0,
    matchedFriction: 0,
    matchedClean: 0,
    clusterEpisodes: 0,
    clusterSessions: 0,
    clusterEpisodesCaught: 0,
    cleanExamples: [],
  }
}

function backtestSplit(record: PendingPatchRecord, pattern: PatchCallPattern | undefined, regex: RegExp | undefined, data: SplitData): SplitBacktest {
  const out = emptySplit(data.sessions.length)
  const clusterEpisodes = data.episodes.filter(e => data.clusterIdByEpisode.get(e.episodeId) === record.clusterId)
  out.clusterEpisodes = clusterEpisodes.length
  out.clusterSessions = new Set(clusterEpisodes.map(e => e.sessionId)).size
  if (!pattern || !regex) return out

  const frictionCallKeys = new Set(data.episodes.map(e => `${e.sessionId}#${e.snapshotSeq}`))
  const turnBySeqKey = new Map(data.calls.map(c => [`${c.sessionId}#${c.seq}`, c.turn]))
  const matchedKeys = new Set<string>()
  const matchedTurnKeys = new Set<string>()
  for (const call of data.calls) {
    if (call.toolName !== pattern.toolName) continue
    out.toolCalls++
    const target = targetString(call.args, pattern.field)
    if (target === undefined || !regex.test(target)) continue
    out.matched++
    const key = `${call.sessionId}#${call.seq}`
    matchedKeys.add(key)
    matchedTurnKeys.add(`${call.sessionId}#t${call.turn}`)
    const friction = frictionCallKeys.has(key)
    if (call.failed) out.matchedFailed++
    if (friction) out.matchedFriction++
    if (!call.failed && !friction) {
      out.matchedClean++
      if (out.cleanExamples.length < 3) {
        const text = redactSensitiveText(target, { hasAuthContext: true }).replace(/\s+/g, ' ').trim()
        out.cleanExamples.push(text.length > EXAMPLE_MAX_CHARS ? `${text.slice(0, EXAMPLE_MAX_CHARS)}…` : text)
      }
    }
  }
  out.clusterEpisodesCaught = clusterEpisodes.filter(e => {
    const key = `${e.sessionId}#${e.snapshotSeq}`
    if (matchedKeys.has(key)) return true
    if (!TURN_LEVEL_SIGNALS.has(e.signalType)) return false
    const turn = turnBySeqKey.get(key)
    return turn !== undefined && matchedTurnKeys.has(`${e.sessionId}#t${turn}`)
  }).length
  return out
}

export function backtestPatch(record: PendingPatchRecord, splits: Record<CorpusSplitName, SplitData>): PatchBacktest {
  const { pattern, note } = extractPatchCallPattern(record.patch)
  let regex: RegExp | undefined
  let patternNote = note
  if (pattern) {
    try {
      regex = new RegExp(pattern.regex)
    } catch (err) {
      patternNote = `invalid regex: ${String(err)}`
    }
  }
  return {
    patchId: record.id,
    clusterId: record.clusterId,
    ...(pattern ? { pattern } : {}),
    ...(patternNote !== undefined ? { patternNote } : {}),
    splits: {
      dev: backtestSplit(record, pattern, regex, splits.dev),
      test: backtestSplit(record, pattern, regex, splits.test),
    },
  }
}

/** Session ids of a Stage 0 split (`<corpusDir>/<split>-sessions.json`). */
export function readCorpusSplitIds(corpusDir: string, split: CorpusSplitName): Set<string> {
  const file = path.join(corpusDir, `${split}-sessions.json`)
  const entries = JSON.parse(fs.readFileSync(file, 'utf8')) as Array<{ sessionId: string }>
  return new Set(entries.map(e => e.sessionId))
}

export function runBacktest(options: {
  rsiDir: string
  sessionsRoot: string
  corpusDir: string
  sessions?: ParsedSessionV4[]
  now?: Date
}): BacktestReport {
  const all = options.sessions ?? loadAllV4Sessions(options.sessionsRoot)
  const splits = {} as Record<CorpusSplitName, SplitData>
  for (const name of ['dev', 'test'] as const) {
    const ids = readCorpusSplitIds(options.corpusDir, name)
    splits[name] = prepareSplitData(all.filter(s => ids.has(s.header.id)))
  }
  const patches = listPendingPatches(options.rsiDir).map(({ record }) => backtestPatch(record, splits))
  return { generatedAt: (options.now ?? new Date()).toISOString(), rsiDir: options.rsiDir, patches }
}
