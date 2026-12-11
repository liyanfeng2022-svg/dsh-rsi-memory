/**
 * "越用越了解你": the understanding index, computed from the session ledger (no model calls).
 *
 * Three rates per period, normalized by activity (maintenance-plan section 5):
 * - R repeat rate: user_repeat episodes per 100 interactive turns;
 * - C correction rate: rule-class user corrections per 100 interactive turns
 *   (requirement-feedback corrections `domain_correction:project_requirement` are tracked
 *   separately and excluded from the index);
 * - E avoidable-error rate: avoidable tool errors (edit before read, stale read, unmatched or
 *   ambiguous old_string, repeated identical calls) per 100 tool calls.
 *
 * Periods with fewer than `MIN_PERIOD_TURNS` (200) interactive turns are labeled "数据不足"
 * and are not scored with an understanding index.
 *
 * Also computes a per-project before/after breakdown table.
 */

import type { AdoptionRecord } from './adoption.ts'
import { episodeMatchesAdoption } from './report.ts'
import type { LedgerEpisode, SessionSummary } from './session-ledger.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const WEIGHTS = { R: 0.5, C: 0.3, E: 0.2 } as const
/** Periods with fewer interactive turns than this are shown as "数据不足" and not scored. */
export const MIN_PERIOD_TURNS = 200

export const AVOIDABLE_TOOL_SIGNALS = new Set([
  'edit_unread',
  'edit_stale_read',
  'edit_no_match',
  'edit_multi_match',
  'repeat_tool_reminder',
])

export function isRequirementCorrection(ep: Pick<LedgerEpisode, 'signalType' | 'topicKey'>): boolean {
  return ep.signalType === 'user_correction' && ep.topicKey.includes('domain_correction:project_requirement')
}

export function isRuleCorrection(ep: Pick<LedgerEpisode, 'signalType' | 'topicKey'>): boolean {
  return ep.signalType === 'user_correction' && !isRequirementCorrection(ep)
}

export interface PeriodStats {
  label: string
  start: number
  end: number
  sessions: number
  interactiveSessions: number
  repeatSessions: number
  repeats: number
  turns: number
  /** Rule-class user corrections (counted in C and understanding index). */
  corrections: number
  /** Requirement-feedback corrections (tracked separately, excluded from index). */
  requirementCorrections: number
  toolCalls: number
  avoidableErrors: number
  /** Repeats per 100 turns, rule corrections per 100 turns, avoidable errors per 100 tool calls. */
  R: number
  C: number
  /** Requirement-feedback corrections per 100 turns. */
  C_req: number
  E: number
  /** Understanding index vs baseline; undefined for the baseline or turns < MIN_PERIOD_TURNS. */
  index?: number
}

export interface ProjectBreakdownRow {
  projectKey: string
  before: PeriodStats
  after: PeriodStats
}

export interface UnderstandingCurve {
  baseline: PeriodStats
  periods: PeriodStats[]
  byProject: ProjectBreakdownRow[]
  attribution: {
    coveredBefore: number
    coveredAfter: number
    uncoveredBefore: number
    uncoveredAfter: number
  }
}

function stats(label: string, start: number, end: number, sessions: readonly SessionSummary[]): PeriodStats {
  const interactive = sessions.filter(s => s.interactive !== false)
  const turns = interactive.reduce((n, s) => n + (s.turns ?? 0), 0)
  const toolCalls = sessions.reduce((n, s) => n + (s.toolCalls ?? 0), 0)
  const repeatSessions = interactive.filter(s => s.episodes.some(e => e.signalType === 'user_repeat')).length
  const repeats = interactive.reduce((n, s) => n + s.episodes.filter(e => e.signalType === 'user_repeat').length, 0)
  const corrections = interactive.reduce((n, s) => n + s.episodes.filter(isRuleCorrection).length, 0)
  const requirementCorrections = interactive.reduce((n, s) => n + s.episodes.filter(isRequirementCorrection).length, 0)
  const avoidableErrors = sessions.reduce((n, s) => n + s.episodes.filter(e => AVOIDABLE_TOOL_SIGNALS.has(e.signalType)).length, 0)
  return {
    label,
    start,
    end,
    sessions: sessions.length,
    interactiveSessions: interactive.length,
    repeatSessions,
    repeats,
    turns,
    corrections,
    requirementCorrections,
    toolCalls,
    avoidableErrors,
    R: turns ? (100 * repeats) / turns : 0,
    C: turns ? (100 * corrections) / turns : 0,
    C_req: turns ? (100 * requirementCorrections) / turns : 0,
    E: toolCalls ? (100 * avoidableErrors) / toolCalls : 0,
  }
}

/** Weighted improvement over baseline, using only rates with a non-zero baseline. */
export function understandingIndex(baseline: Pick<PeriodStats, 'R' | 'C' | 'E'>, period: Pick<PeriodStats, 'R' | 'C' | 'E'>): number | undefined {
  let sum = 0
  let weight = 0
  for (const k of ['R', 'C', 'E'] as const) {
    if (baseline[k] <= 0) continue
    sum += WEIGHTS[k] * (1 - period[k] / baseline[k])
    weight += WEIGHTS[k]
  }
  return weight ? Math.round((100 * sum) / weight) : undefined
}

export function computeProjectBreakdown(
  summaries: readonly SessionSummary[],
  baselineEnd: number,
  now: Date = new Date(),
): ProjectBreakdownRow[] {
  const byKey = new Map<string, SessionSummary[]>()
  for (const s of summaries) {
    const key = s.projectKey ?? '(global)'
    const list = byKey.get(key)
    if (list) list.push(s)
    else byKey.set(key, [s])
  }
  const rows: ProjectBreakdownRow[] = []
  for (const [projectKey, list] of byKey) {
    const beforeList = list.filter(s => s.createdAt < baselineEnd)
    const afterList = list.filter(s => s.createdAt >= baselineEnd)
    const first = beforeList.length ? Math.min(...beforeList.map(s => s.createdAt)) : baselineEnd
    rows.push({
      projectKey,
      before: stats(`${projectKey}:before`, first, baselineEnd, beforeList),
      after: stats(`${projectKey}:after`, baselineEnd, now.getTime(), afterList),
    })
  }
  rows.sort((a, b) => (b.before.turns + b.after.turns) - (a.before.turns + a.after.turns) || a.projectKey.localeCompare(b.projectKey))
  return rows
}

export function computeUnderstandingCurve(
  summaries: readonly SessionSummary[],
  adoptions: readonly AdoptionRecord[],
  baselineEnd: number,
  now: Date = new Date(),
  periodDays = 7,
): UnderstandingCurve {
  const before = summaries.filter(s => s.createdAt < baselineEnd)
  const first = before.length ? Math.min(...before.map(s => s.createdAt)) : baselineEnd
  const baseline = stats('基线', first, baselineEnd, before)

  const periods: PeriodStats[] = []
  for (let start = baselineEnd; start < now.getTime(); start += periodDays * DAY_MS) {
    const end = Math.min(start + periodDays * DAY_MS, now.getTime())
    const p = stats(new Date(start).toISOString().slice(5, 10), start, end, summaries.filter(s => s.createdAt >= start && s.createdAt < end))
    if (p.turns >= MIN_PERIOD_TURNS) {
      const index = understandingIndex(baseline, p)
      if (index !== undefined) p.index = index
    }
    periods.push(p)
  }

  const patterns = adoptions.map(a => ({ a, re: a.feedbackPattern ? new RegExp(a.feedbackPattern) : undefined }))
  const covered = (e: LedgerEpisode) => patterns.some(({ a, re }) => episodeMatchesAdoption(e, a, re))
  const per100Turns = (list: readonly SessionSummary[], pick: (e: LedgerEpisode) => boolean) => {
    const turns = list.reduce((n, s) => n + (s.turns ?? 0), 0)
    const count = list.reduce((n, s) => n + s.episodes.filter(pick).length, 0)
    return turns ? (100 * count) / turns : 0
  }
  const after = summaries.filter(s => s.createdAt >= baselineEnd)
  return {
    baseline,
    periods,
    byProject: computeProjectBreakdown(summaries, baselineEnd, now),
    attribution: {
      coveredBefore: per100Turns(before, covered),
      coveredAfter: per100Turns(after, covered),
      uncoveredBefore: per100Turns(before, e => !covered(e)),
      uncoveredAfter: per100Turns(after, e => !covered(e)),
    },
  }
}

export function formatProjectBreakdown(rows: readonly ProjectBreakdownRow[]): string {
  if (rows.length === 0) return ''
  const fmtPair = (b: number, a: number) => `${b.toFixed(1)} → ${a.toFixed(1)}`
  const lines = [
    '## 按项目拆分（合入前 → 合入后，每 100 回合 / 每 100 调用）',
    '',
    '| 项目 | 回合（前→后） | 重复/100回合 | 规则纠正/100回合 | 需求反馈/100回合 | 可避免错误/100调用 |',
    '|---|---|---|---|---|---|',
    ...rows.map(r =>
      `| ${r.projectKey} | ${r.before.turns} → ${r.after.turns} | ${fmtPair(r.before.R, r.after.R)} | ${fmtPair(r.before.C, r.after.C)} | ${fmtPair(r.before.C_req, r.after.C_req)} | ${fmtPair(r.before.E, r.after.E)} |`,
    ),
  ]
  return lines.join('\n')
}

export function formatUnderstandingCurve(curve: UnderstandingCurve): string {
  const row = (p: PeriodStats) =>
    `| ${p.label} | ${p.interactiveSessions} | ${p.turns} | ${p.R.toFixed(1)} | ${p.C.toFixed(1)} | ${p.C_req.toFixed(1)} | ${p.E.toFixed(1)} | ${
      p.index === undefined ? (p.label === '基线' ? '0' : '数据不足') : p.index > 0 ? `+${p.index}` : String(p.index)
    } |`
  const a = curve.attribution
  const change = (b: number, x: number) => (b > 0 ? `${x <= b ? '-' : '+'}${Math.round((Math.abs(b - x) / b) * 100)}%` : '—')
  const parts = [
    '## 了解度曲线',
    '',
    '| 周 | 会话 | 交互回合 | 重复/100回合 | 规则纠正/100回合 | 需求反馈/100回合 | 可避免错误/100调用 | 了解度指数 |',
    '|---|---|---|---|---|---|---|---|',
    row(curve.baseline),
    ...curve.periods.map(row),
    '',
    `归因（每 100 回合）：已覆盖主题 ${a.coveredBefore.toFixed(2)} → ${a.coveredAfter.toFixed(2)}（${change(a.coveredBefore, a.coveredAfter)}），` +
      `未覆盖主题 ${a.uncoveredBefore.toFixed(2)} → ${a.uncoveredAfter.toFixed(2)}（${change(a.uncoveredBefore, a.uncoveredAfter)}）`,
  ]
  const projTable = formatProjectBreakdown(curve.byProject)
  if (projTable) parts.push('', projTable)
  return parts.join('\n')
}
