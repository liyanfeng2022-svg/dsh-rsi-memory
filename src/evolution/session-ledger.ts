/**
 * Session ledger (`<rsiDir>/state/sessions/<sessionId>.json`, gitignored): a small summary per
 * session — when, which project, which friction topics — written whenever a session is
 * extracted. Trial evaluation and recurrence reports read these instead of re-parsing every
 * session log, and the history scan uses the stored file mtime/size to parse only what changed.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { resolveProjectKey } from '../loader/project-key.ts'
import type { ParsedSessionV4 } from '../sessions/reader.ts'
import { getOwnEvents } from '../sessions/reader.ts'
import type { FrictionEpisode, FrictionSignalType } from '../types.ts'
import { episodeTopicKey } from './cluster.ts'

/** What recurrence matching needs from an episode. */
export interface LedgerEpisode {
  topicKey: string
  signalType: FrictionSignalType
  /** Correction text, for adoptions matched by a feedback pattern (already redacted). */
  feedback?: string
}

/** Bump when the summary gains fields; older summaries are re-parsed by the next scan. */
export const SESSION_SUMMARY_VERSION = 3

export interface SessionSummary {
  version?: number
  sessionId: string
  projectKey: string | null
  createdAt: number
  /** A root session the user drove from the UI (not a subagent or a one-shot headless run). */
  interactive?: boolean
  /** Agent turns and tool calls, to normalize rates by activity. */
  turns?: number
  toolCalls?: number
  /** Distinct `rsi-*` skill names invoked or read during this session (for cold-skill ROI & longitudinal telemetry). */
  invokedRsiSkills?: string[]
  /** Source log, to skip unchanged sessions on the next scan. */
  filePath?: string
  mtimeMs?: number
  size?: number
  episodes: LedgerEpisode[]
}

/** Every time a `rsi-*` skill was loaded or its file read, in order. */
export function rsiSkillCalls(session: ParsedSessionV4): Array<{ name: string; seq: number }> {
  const found: Array<{ name: string; seq: number }> = []
  for (const ev of getOwnEvents(session, true)) {
    if (ev.type !== 'tool/call') continue
    const toolName = String(ev.data?.name ?? '')
    let args: Record<string, unknown> = {}
    const rawArgs = ev.data?.arguments
    if (typeof rawArgs === 'string') {
      try {
        const parsed = JSON.parse(rawArgs)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>
      } catch {
        // ignore
      }
    } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      args = rawArgs as Record<string, unknown>
    }

    if (toolName === 'skill') {
      const candidate = String(args.skill ?? args.name ?? args.id ?? '').trim()
      if (/^rsi-[a-z0-9-]+$/i.test(candidate)) found.push({ name: candidate.toLowerCase(), seq: ev.seq })
    } else if (toolName === 'read') {
      const fp = String(args.file_path ?? args.path ?? '')
      const m = /(?:^|[/\\])skills[/\\](rsi-[a-z0-9-]+)[/\\]SKILL\.md$/i.exec(fp)
      if (m?.[1]) found.push({ name: m[1].toLowerCase(), seq: ev.seq })
    }
  }
  return found
}

/** Distinct `rsi-*` skill names loaded or invoked in a session's event stream. */
export function extractInvokedRsiSkills(session: ParsedSessionV4): string[] {
  return [...new Set(rsiSkillCalls(session).map(c => c.name))].sort()
}

export function toLedgerEpisode(ep: FrictionEpisode): LedgerEpisode {
  return {
    topicKey: episodeTopicKey(ep),
    signalType: ep.signalType,
    ...(ep.signalType === 'user_correction' && ep.failedAction.userFeedback ? { feedback: ep.failedAction.userFeedback } : {}),
  }
}

/** Summary of a session; only high/medium episodes are evolved and measured. */
export function summarizeSession(
  session: ParsedSessionV4,
  episodes: readonly FrictionEpisode[],
  source?: { filePath: string; mtimeMs: number; size: number },
): SessionSummary {
  const own = getOwnEvents(session, true)
  const invokedRsiSkills = extractInvokedRsiSkills(session)
  return {
    version: SESSION_SUMMARY_VERSION,
    sessionId: session.header.id,
    projectKey: resolveProjectKey(session.header.cwd)?.key ?? null,
    createdAt: session.header.createdAt,
    interactive: session.header.delegationDepth === 0 && session.header.parentSession === undefined && session.header.agentPreset !== undefined,
    turns: own.filter(e => e.type === 'turn/start').length,
    toolCalls: own.filter(e => e.type === 'tool/call').length,
    ...(invokedRsiSkills.length > 0 ? { invokedRsiSkills } : {}),
    ...(source ?? {}),
    episodes: episodes.filter(e => e.severity !== 'low').map(toLedgerEpisode),
  }
}

function ledgerDir(rsiDir: string): string {
  return path.join(rsiDir, 'state', 'sessions')
}

export function writeSessionSummary(rsiDir: string, summary: SessionSummary): void {
  const dir = ledgerDir(rsiDir)
  fs.mkdirSync(dir, { recursive: true })
  const safe = summary.sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const file = path.join(dir, `${safe}.json`)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(summary), 'utf8')
  fs.renameSync(tmp, file)
}

export function readSessionSummaries(rsiDir: string): SessionSummary[] {
  const dir = ledgerDir(rsiDir)
  if (!fs.existsSync(dir)) return []
  const out: SessionSummary[] = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as SessionSummary)
    } catch {
      // skip a torn file; the next scan rewrites it
    }
  }
  return out
}
