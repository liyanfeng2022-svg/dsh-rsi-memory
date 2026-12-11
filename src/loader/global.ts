/**
 * Global Invariant & User Memory Loader (Section 2.1, 2.2, 8).
 *
 * Mounts in global `apply(ctx)` via `ctx.inject`:
 * - `mountGlobalSections(c.systemPrompt, opts)`:
 *   - `invariant/guardrails.md` (`order: 550`, `name: 'rsi:invariant-guardrails'`)
 *   - `user/preferences.md` (`order: 560`, `name: 'rsi:user-preferences'`)
 * - `mountGlobalGuards(c.tools, opts)`:
 *   - `invariant/reflex_guards.json` (`c.tools.guard(...)`, `scope: 'invariant'`, `approvedByHuman: true`)
 *
 * Within-session prompt stability:
 * Each section snapshots the file content on the first assembly of a given `context.scope`
 * (via a `WeakMap`), so changes written by `/rsi-remember --user` or Composer do not
 * invalidate the prompt prefix cache mid-session, while taking effect immediately on the
 * next session.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { listPendingPatches } from '../commands/approve.ts'
import { activeAdoptions } from '../evolution/adoption.ts'
import { findLifecycleCandidates } from '../evolution/lifecycle.ts'
import type { GuardCompileOptions, ToolExecutionLike } from './guard-compiler.ts'
import { loadAndCompileGuardFile } from './guard-compiler.ts'
import { getDefaultRsiDir } from './rsi-repo.ts'

export const INVARIANT_GUARDRAILS_SECTION_NAME = 'rsi:invariant-guardrails'
export const INVARIANT_GUARDRAILS_ORDER = 550

export const USER_PREFERENCES_SECTION_NAME = 'rsi:user-preferences'
export const USER_PREFERENCES_ORDER = 560

export const PENDING_NOTICE_SECTION_NAME = 'rsi:pending-notice'
export const PENDING_NOTICE_ORDER = 565

export const PENDING_NOTICE_MIN_AGE_DAYS = 3
export const PENDING_NOTICE_COOLDOWN_MS = 24 * 60 * 60 * 1000

export interface GlobalLoaderOptions extends GuardCompileOptions {
  rsiDir?: string
  now?: () => Date
}

export interface SystemPromptServiceLike {
  section(section: {
    name: string
    order: number
    text: string | ((context: { scope?: object }) => string)
    interpolate?: boolean
  }): () => void
}

export interface ToolsServiceLike {
  guard(fn: (exec: Readonly<ToolExecutionLike>) => string | undefined): () => void
}

function readMarkdownFileTrimmed(filePath: string, onWarn?: (msg: string) => void): string {
  try {
    if (!fs.existsSync(filePath)) return ''
    return fs.readFileSync(filePath, 'utf8').trim()
  } catch (err: unknown) {
    onWarn?.(`Failed to read markdown memory file at ${filePath}: ${String(err)}`)
    return ''
  }
}

function createScopeStableTextProvider(
  filePath: string,
  onWarn?: (msg: string) => void,
): (context?: { scope?: object }) => string {
  const scopeSnapshots = new WeakMap<object, string>()
  return (context?: { scope?: object }): string => {
    const scopeKey = context?.scope
    if (scopeKey !== undefined && typeof scopeKey === 'object' && scopeKey !== null) {
      const cached = scopeSnapshots.get(scopeKey)
      if (cached !== undefined) return cached
      const current = readMarkdownFileTrimmed(filePath, onWarn)
      scopeSnapshots.set(scopeKey, current)
      return current
    }
    return readMarkdownFileTrimmed(filePath, onWarn)
  }
}

const DAY_MS = 24 * 60 * 60 * 1000

function noticeStatePath(rsiDir: string): string {
  return path.join(rsiDir, 'state', 'notice.json')
}

function readNoticeState(rsiDir: string): { lastNotifiedAt?: string } {
  const file = noticeStatePath(rsiDir)
  if (!fs.existsSync(file)) return {}
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as { lastNotifiedAt?: string }
  } catch {
    return {}
  }
}

function writeNoticeState(rsiDir: string, lastNotifiedAt: string): void {
  const file = noticeStatePath(rsiDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify({ lastNotifiedAt }, null, 2)}\n`, 'utf8')
}

/**
 * Build a one-line session-start reminder when there are pending patches older than 3 days
 * or lifecycle-review (possibly outdated) memory entries. Never includes patch contents.
 * Throttled to at most once per 24 hours via `state/notice.json`.
 */
export function buildPendingNoticeText(rsiDir: string, now: Date = new Date()): string {
  const state = readNoticeState(rsiDir)
  if (state.lastNotifiedAt) {
    const lastMs = Date.parse(state.lastNotifiedAt)
    if (Number.isFinite(lastMs) && now.getTime() - lastMs < PENDING_NOTICE_COOLDOWN_MS) {
      return ''
    }
  }

  const pending = listPendingPatches(rsiDir)
  const oldPending = pending.filter(item => {
    const createdMs = Date.parse(item.record.createdAt)
    return Number.isFinite(createdMs) && now.getTime() - createdMs >= PENDING_NOTICE_MIN_AGE_DAYS * DAY_MS
  })

  const lifecycle = findLifecycleCandidates(rsiDir, activeAdoptions(rsiDir), undefined, { now })

  if (oldPending.length === 0 && lifecycle.length === 0) return ''

  writeNoticeState(rsiDir, now.toISOString())

  if (oldPending.length > 0) {
    const oldestMs = Math.min(...oldPending.map(p => Date.parse(p.record.createdAt)))
    const oldestDays = Math.max(PENDING_NOTICE_MIN_AGE_DAYS, Math.floor((now.getTime() - oldestMs) / DAY_MS))
    const extra = lifecycle.length > 0 ? `，另有 ${lifecycle.length} 条记忆可能已过期待复查` : ''
    return `RSI 有 ${oldPending.length} 条记忆改动等待用户确认（最早 ${oldestDays} 天前）${extra}，请在本次回复末尾用一句话提醒用户运行 /rsi-memory 查看。`
  }

  return `RSI 有 ${lifecycle.length} 条记忆可能已过期待复查，请在本次回复末尾用一句话提醒用户运行 /rsi-memory 查看。`
}

function createScopeStableNoticeProvider(
  rsiDir: string,
  nowFn: () => Date,
): (context?: { scope?: object }) => string {
  const scopeSnapshots = new WeakMap<object, string>()
  return (context?: { scope?: object }): string => {
    const scopeKey = context?.scope
    if (scopeKey !== undefined && typeof scopeKey === 'object' && scopeKey !== null) {
      const cached = scopeSnapshots.get(scopeKey)
      if (cached !== undefined) return cached
      const text = buildPendingNoticeText(rsiDir, nowFn())
      scopeSnapshots.set(scopeKey, text)
      return text
    }
    return buildPendingNoticeText(rsiDir, nowFn())
  }
}

/**
 * Mount global Invariant guardrails (`order: 550`), User preferences (`order: 560`), and
 * pending-patch/lifecycle notice (`order: 565`) onto `systemPrompt`.
 */
export function mountGlobalSections(
  systemPrompt: SystemPromptServiceLike | undefined,
  options: GlobalLoaderOptions = {},
): () => void {
  if (!systemPrompt) return () => {}
  const rsiDir = options.rsiDir ?? getDefaultRsiDir()
  const nowFn = options.now ?? (() => new Date())
  const guardrailsPath = path.join(rsiDir, 'invariant', 'guardrails.md')
  const preferencesPath = path.join(rsiDir, 'user', 'preferences.md')

  const disposeGuardrails = systemPrompt.section({
    name: INVARIANT_GUARDRAILS_SECTION_NAME,
    order: INVARIANT_GUARDRAILS_ORDER,
    interpolate: false,
    text: createScopeStableTextProvider(guardrailsPath, options.onWarn),
  })

  const disposePreferences = systemPrompt.section({
    name: USER_PREFERENCES_SECTION_NAME,
    order: USER_PREFERENCES_ORDER,
    interpolate: false,
    text: createScopeStableTextProvider(preferencesPath, options.onWarn),
  })

  const disposeNotice = systemPrompt.section({
    name: PENDING_NOTICE_SECTION_NAME,
    order: PENDING_NOTICE_ORDER,
    interpolate: false,
    text: createScopeStableNoticeProvider(rsiDir, nowFn),
  })

  return () => {
    disposeNotice()
    disposePreferences()
    disposeGuardrails()
  }
}

/**
 * Mount global Invariant reflex guards onto `tools`. When called inside
 * `ctx.inject(['tools'], c => ...)`, `c.tools` binds the guard lifetime to `c`.
 */
export function mountGlobalGuards(
  tools: ToolsServiceLike | undefined,
  options: GlobalLoaderOptions = {},
): () => void {
  if (!tools) return () => {}
  const rsiDir = options.rsiDir ?? getDefaultRsiDir()
  const guardFilePath = path.join(rsiDir, 'invariant', 'reflex_guards.json')

  const compiledGuard = loadAndCompileGuardFile(guardFilePath, {
    ...options,
    scope: 'invariant',
  })
  if (!compiledGuard) return () => {}
  return tools.guard(compiledGuard)
}

/**
 * Convenience helper for mounting both global sections and global guards from a context object.
 */
export function mountGlobalMemory(
  ctx: {
    systemPrompt?: SystemPromptServiceLike
    tools?: ToolsServiceLike
  },
  options: GlobalLoaderOptions = {},
): () => void {
  const disposeSections = mountGlobalSections(ctx.systemPrompt, options)
  const disposeGuards = mountGlobalGuards(ctx.tools, options)
  return () => {
    disposeGuards()
    disposeSections()
  }
}
