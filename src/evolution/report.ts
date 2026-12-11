/**
 * Stage 3a recurrence report: does an adopted memory entry reduce the friction it targets?
 *
 * For each adoption, sessions in scope (its project, or all sessions for user / invariant
 * entries) are split at `adoptedAt` into the history before it (up to 90 days) and the window
 * after it up to now. Corrections are sparse, so the baseline uses all that history and the
 * comparison is of rates: sessions with at least one matching high/medium episode, tested with
 * a one-sided Fisher exact test.
 *
 * Data are thin (tens of sessions per project), so the verdict stays "数据不足" until the after
 * window has enough sessions, and project/category totals matter more than single entries.
 */

import type { ParsedSessionV4 } from '../sessions/reader.ts'
import { buildEpisodesFromSession } from '../extractor/episode-builder.ts'
import type { AdoptionRecord } from './adoption.ts'
import type { LedgerEpisode, SessionSummary } from './session-ledger.ts'
import { summarizeSession } from './session-ledger.ts'

const DAY_MS = 24 * 60 * 60 * 1000
/** How far back the baseline reaches. */
const BEFORE_WINDOW_MS = 90 * DAY_MS
/** Fewer after-window sessions than this yields "数据不足". */
export const MIN_AFTER_SESSIONS = 5
const SIGNIFICANCE = 0.1

/** A session as recurrence sees it; the session ledger stores exactly this shape. */
export type SessionFriction = Pick<SessionSummary, 'sessionId' | 'projectKey' | 'createdAt' | 'episodes'>

export interface WindowStats {
  sessions: number
  /** Sessions with at least one matching episode. */
  affectedSessions: number
  episodes: number
}

export type RecurrenceVerdict = '有效' | '暂无差异' | '变差' | '数据不足'

export interface AdoptionRecurrence {
  adoption: AdoptionRecord
  before: WindowStats
  after: WindowStats
  /** One-sided Fisher p for "after has fewer affected sessions than before". */
  pImproved: number
  verdict: RecurrenceVerdict
}

export interface RecurrenceReport {
  generatedAt: string
  entries: AdoptionRecurrence[]
  /** Topics that appear after the earliest adoption but never before it: possible side effects. */
  newTopicsAfterAdoption: Array<{ topicKey: string; episodes: number }>
}

/** Parse-based fallback (CLI, tests); the host reads the session ledger instead. */
export function collectSessionFriction(sessions: ParsedSessionV4[]): SessionFriction[] {
  return sessions.map(s => summarizeSession(s, buildEpisodesFromSession(s, { deduplicateInherited: true, mergeSameStepParallel: true })))
}

export function episodeMatchesAdoption(ep: LedgerEpisode, adoption: AdoptionRecord, pattern?: RegExp): boolean {
  if (adoption.topicKeys.includes(ep.topicKey)) return true
  if (pattern && ep.signalType === 'user_correction') return pattern.test(ep.feedback ?? '')
  return false
}

function logFactorial(n: number): number {
  let s = 0
  for (let i = 2; i <= n; i++) s += Math.log(i)
  return s
}

/**
 * One-sided Fisher exact p-value that group B's affected share is lower than group A's:
 * P(X <= bAffected) for X ~ Hypergeometric(total, totalAffected, bSessions).
 */
export function fisherLowerTail(aAffected: number, aSessions: number, bAffected: number, bSessions: number): number {
  const total = aSessions + bSessions
  const affected = aAffected + bAffected
  const logC = (n: number, k: number) => logFactorial(n) - logFactorial(k) - logFactorial(n - k)
  const denom = logC(total, bSessions)
  let p = 0
  const lo = Math.max(0, bSessions - (total - affected))
  for (let x = lo; x <= bAffected; x++) {
    p += Math.exp(logC(affected, x) + logC(total - affected, bSessions - x) - denom)
  }
  return Math.min(1, p)
}

function windowStats(sessions: SessionFriction[], match: (ep: LedgerEpisode) => boolean): WindowStats {
  let affectedSessions = 0
  let episodes = 0
  for (const s of sessions) {
    const n = s.episodes.filter(match).length
    episodes += n
    if (n > 0) affectedSessions++
  }
  return { sessions: sessions.length, affectedSessions, episodes }
}

export function computeRecurrenceReport(
  adoptions: readonly AdoptionRecord[],
  sessions: readonly SessionFriction[],
  now: Date = new Date(),
): RecurrenceReport {
  const nowMs = now.getTime()
  const entries = adoptions.map(adoption => {
    const t = Date.parse(adoption.adoptedAt)
    const inScope = sessions.filter(s => adoption.projectKey === null || s.projectKey === adoption.projectKey)
    const pattern = adoption.feedbackPattern ? new RegExp(adoption.feedbackPattern) : undefined
    const match = (ep: LedgerEpisode) => episodeMatchesAdoption(ep, adoption, pattern)
    const before = windowStats(inScope.filter(s => s.createdAt >= t - BEFORE_WINDOW_MS && s.createdAt < t), match)
    const after = windowStats(inScope.filter(s => s.createdAt >= t && s.createdAt <= nowMs), match)
    const pImproved = fisherLowerTail(before.affectedSessions, before.sessions, after.affectedSessions, after.sessions)
    const rate = (w: WindowStats) => (w.sessions ? w.affectedSessions / w.sessions : 0)
    let verdict: RecurrenceVerdict
    if (after.sessions < MIN_AFTER_SESSIONS || before.sessions === 0) verdict = '数据不足'
    else if (pImproved < SIGNIFICANCE && rate(after) < rate(before)) verdict = '有效'
    else if (rate(after) > rate(before) && after.affectedSessions >= 2) verdict = '变差'
    else verdict = '暂无差异'
    return { adoption, before, after, pImproved, verdict }
  })

  const firstAdoption = Math.min(...adoptions.map(a => Date.parse(a.adoptedAt)))
  const beforeTopics = new Set<string>()
  const afterTopics = new Map<string, number>()
  for (const s of sessions) {
    for (const ep of s.episodes) {
      const key = ep.topicKey
      if (s.createdAt < firstAdoption) beforeTopics.add(key)
      else afterTopics.set(key, (afterTopics.get(key) ?? 0) + 1)
    }
  }
  const newTopicsAfterAdoption = [...afterTopics]
    .filter(([k]) => !beforeTopics.has(k))
    .map(([topicKey, episodes]) => ({ topicKey, episodes }))
    .sort((a, b) => b.episodes - a.episodes)

  return { generatedAt: now.toISOString(), entries, newTopicsAfterAdoption }
}

export function formatRecurrenceReport(report: RecurrenceReport): string {
  const pct = (w: WindowStats) => (w.sessions ? `${Math.round((100 * w.affectedSessions) / w.sessions)}%` : '—')
  const lines = [
    `# RSI 复发率报告（${report.generatedAt.slice(0, 10)}）`,
    '',
    '| 条目 | 范围 | 合入 | 合入前：受影响会话 | 合入后：受影响会话 | p | 结论 |',
    '|---|---|---|---|---|---|---|',
    ...report.entries.map(e => {
      const a = e.adoption
      const preview = a.contentPreview.replace(/\s+/g, ' ').replace(/\|/g, '/').slice(0, 30)
      return `| ${preview} | ${a.projectKey ?? a.scope} | ${a.adoptedAt.slice(0, 10)} | ${e.before.affectedSessions}/${e.before.sessions}（${pct(e.before)}） | ${e.after.affectedSessions}/${e.after.sessions}（${pct(e.after)}） | ${e.pImproved.toFixed(2)} | ${e.verdict} |`
    }),
    '',
    `合入后新出现的摩擦主题：${report.newTopicsAfterAdoption.length ? '' : '无'}`,
    ...report.newTopicsAfterAdoption.slice(0, 10).map(t => `- ${t.topicKey}（${t.episodes} 次）`),
  ]
  return lines.join('\n')
}
