/**
 * Token Budget & Daily Usage Tracker (Stage 2.6, Section 5.6).
 *
 * Enforces:
 * - `budget.dailyTokens` (default: 200,000)
 * - `budget.perEpisodeTokens` (default: 200,000)
 *
 * Persists daily token consumption under `<rsiDir>/usage/<YYYY-MM-DD>.json` (gitignored).
 * When daily tokens exceed `dailyTokens`:
 * - Pauses the background evolution queue until the next UTC calendar day;
 * - Sets a pause notice (`pausedUntilDate`) so the next session (`agent/created`)
 *   prints a warning informing the user that RSI background evolution is paused until tomorrow.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { getDefaultRsiDir } from '../loader/rsi-repo.ts'
import type { LlmTokenUsage } from './llm-client.ts'

export const DEFAULT_DAILY_TOKENS_BUDGET = 200_000
export const DEFAULT_PER_EPISODE_TOKENS_BUDGET = 200_000

/** Usage tags with this prefix count toward the extraction cap, not `dailyTokens`. */
export const EXTRACT_TAG_PREFIX = 'extract:'
export const DEFAULT_DAILY_EXTRACT_TOKENS = 500_000

export interface RsiBudgetConfig {
  dailyTokens?: number
  perEpisodeTokens?: number
  /**
   * Proposing stops this many tokens short of `dailyTokens`, keeping room to gate (and so apply)
   * what was already proposed the same day. Default 0; automatic mode uses 20k.
   */
  proposeReserveTokens?: number
}

export interface DailyTokenUsageRecord {
  date: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
  callCount: number
  paused: boolean
  noticeShownCount: number
  byItem: Record<string, number>
  /** Session extraction (`extract:` tags), which has its own daily cap and never pauses proposals. */
  extractTokens?: number
}

export function getDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

function dailyUsagePath(rsiDir: string, dateKey: string): string {
  return path.join(rsiDir, 'usage', `${dateKey}.json`)
}

export function readDailyTokenUsage(
  rsiDir: string = getDefaultRsiDir(),
  now: Date = new Date(),
): DailyTokenUsageRecord {
  const dateKey = getDateKey(now)
  const filePath = dailyUsagePath(rsiDir, dateKey)
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      if (parsed && typeof parsed === 'object' && parsed.date === dateKey) {
        return {
          date: dateKey,
          inputTokens: Number(parsed.inputTokens ?? 0),
          outputTokens: Number(parsed.outputTokens ?? 0),
          totalTokens: Number(parsed.totalTokens ?? 0),
          callCount: Number(parsed.callCount ?? 0),
          paused: Boolean(parsed.paused),
          noticeShownCount: Number(parsed.noticeShownCount ?? 0),
          byItem:
            parsed.byItem && typeof parsed.byItem === 'object'
              ? (parsed.byItem as Record<string, number>)
              : {},
          ...(Number(parsed.extractTokens) > 0 ? { extractTokens: Number(parsed.extractTokens) } : {}),
        }
      }
    }
  } catch {
    // ignore
  }
  return {
    date: dateKey,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    callCount: 0,
    paused: false,
    noticeShownCount: 0,
    byItem: {},
  }
}

export function writeDailyTokenUsage(
  rsiDir: string,
  record: DailyTokenUsageRecord,
): void {
  const usageDir = path.join(rsiDir, 'usage')
  fs.mkdirSync(usageDir, { recursive: true })
  fs.writeFileSync(
    dailyUsagePath(rsiDir, record.date),
    `${JSON.stringify(record, null, 2)}\n`,
    'utf8',
  )
}

/**
 * Record token usage for an evolution item (`itemKey`, e.g. `clusterId` or `episodeId`)
 * and evaluate whether daily or per-episode budgets have been exceeded.
 */
export function recordTokenConsumption(
  rsiDir: string,
  usage: LlmTokenUsage,
  itemKey: string | undefined,
  budget: RsiBudgetConfig = {},
  now: Date = new Date(),
): {
  record: DailyTokenUsageRecord
  dailyExceeded: boolean
  perEpisodeExceeded: boolean
} {
  const dailyLimit = budget.dailyTokens ?? DEFAULT_DAILY_TOKENS_BUDGET
  const perEpisodeLimit = budget.perEpisodeTokens ?? DEFAULT_PER_EPISODE_TOKENS_BUDGET

  const record = readDailyTokenUsage(rsiDir, now)
  if (itemKey?.startsWith(EXTRACT_TAG_PREFIX)) {
    record.extractTokens = (record.extractTokens ?? 0) + usage.totalTokens
    writeDailyTokenUsage(rsiDir, record)
    return { record, dailyExceeded: false, perEpisodeExceeded: false }
  }
  record.inputTokens += usage.inputTokens
  record.outputTokens += usage.outputTokens
  record.totalTokens += usage.totalTokens
  record.callCount += 1

  let itemTotal = usage.totalTokens
  if (itemKey) {
    itemTotal = (record.byItem[itemKey] ?? 0) + usage.totalTokens
    record.byItem[itemKey] = itemTotal
  }

  const dailyExceeded = record.totalTokens >= dailyLimit
  const perEpisodeExceeded = itemTotal > perEpisodeLimit
  if (dailyExceeded) {
    record.paused = true
  }

  writeDailyTokenUsage(rsiDir, record)
  return { record, dailyExceeded, perEpisodeExceeded }
}

/** Whether session extraction may make another model call today. */
export function checkExtractAllowance(
  rsiDir: string,
  dailyTokens: number = DEFAULT_DAILY_EXTRACT_TOKENS,
  now: Date = new Date(),
): boolean {
  return (readDailyTokenUsage(rsiDir, now).extractTokens ?? 0) < dailyTokens
}

/**
 * Check whether the queue is allowed to process `itemKey` right now under the configured budgets.
 */
export function checkBudgetAllowance(
  rsiDir: string,
  itemKey?: string,
  budget: RsiBudgetConfig = {},
  now: Date = new Date(),
): {
  allowed: boolean
  reason?: 'daily_budget_exceeded' | 'per_episode_budget_exceeded'
  message?: string
  record: DailyTokenUsageRecord
} {
  const dailyLimit = budget.dailyTokens ?? DEFAULT_DAILY_TOKENS_BUDGET
  const perEpisodeLimit = budget.perEpisodeTokens ?? DEFAULT_PER_EPISODE_TOKENS_BUDGET
  const record = readDailyTokenUsage(rsiDir, now)

  if (record.paused || record.totalTokens >= dailyLimit) {
    if (!record.paused) {
      record.paused = true
      writeDailyTokenUsage(rsiDir, record)
    }
    return {
      allowed: false,
      reason: 'daily_budget_exceeded',
      message: `RSI 后台演进今日 Token 用量已达 ${record.totalTokens}/${dailyLimit}，队列已暂停至明日。`,
      record,
    }
  }

  if (itemKey && (record.byItem[itemKey] ?? 0) >= perEpisodeLimit) {
    return {
      allowed: false,
      reason: 'per_episode_budget_exceeded',
      message: `当前演进项 "${itemKey}" Token 用量（${record.byItem[itemKey]}）已超过单项上限（${perEpisodeLimit}）。`,
      record,
    }
  }

  return { allowed: true, record }
}

/**
 * If today's budget is paused and the user hasn't been notified yet (or on next session start),
 * return a notice string and increment `noticeShownCount`. At most once a day.
 */
export function consumeBudgetPauseNoticeIfAny(
  rsiDir: string,
  budget: RsiBudgetConfig = {},
  now: Date = new Date(),
): string | null {
  const dailyLimit = budget.dailyTokens ?? DEFAULT_DAILY_TOKENS_BUDGET
  const record = readDailyTokenUsage(rsiDir, now)
  if (!record.paused && record.totalTokens < dailyLimit) {
    return null
  }
  if (record.noticeShownCount > 0) return null // once a day, not in every session
  record.paused = true
  record.noticeShownCount += 1
  writeDailyTokenUsage(rsiDir, record)
  return `RSI 后台演进今日 Token 用量（${record.totalTokens}/${dailyLimit}）已达每日预算上限，后台提议队列已暂停至次日。`
}
