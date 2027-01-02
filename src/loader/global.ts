/**
 * Global Invariant & User Memory Loader (Section 2.1, 2.2, 8).
 *
 * Mounts in global `apply(ctx)` via `ctx.inject`:
 * - `mountGlobalSections(c.systemPrompt, opts)`:
 *   - `invariant/guardrails.md` (`order: 550`, `name: 'rsi:invariant-guardrails'`)
 *   - `user/preferences.md` (`order: 560`, `name: 'rsi:user-preferences'`)
 *   - `state/machine-access.json` (`order: 562`, `name: 'rsi:machine-access'`)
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
import { renderLogins } from '../evolution/machine-access.ts'
import type { GuardCompileOptions, ToolExecutionLike } from './guard-compiler.ts'
import { loadAndCompileGuardFile } from './guard-compiler.ts'
import { getDefaultRsiDir } from './rsi-repo.ts'

export const INVARIANT_GUARDRAILS_SECTION_NAME = 'rsi:invariant-guardrails'
export const INVARIANT_GUARDRAILS_ORDER = 550

export const USER_PREFERENCES_SECTION_NAME = 'rsi:user-preferences'
export const USER_PREFERENCES_ORDER = 560

export const MACHINE_ACCESS_SECTION_NAME = 'rsi:machine-access'
export const MACHINE_ACCESS_ORDER = 562

export interface GlobalLoaderOptions extends GuardCompileOptions {
  rsiDir?: string
  now?: () => Date
  /** Show the remembered logins (default true). */
  machineAccess?: boolean
  /** Whether self-correction applies to them (default true). */
  correctLogins?: boolean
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

/** The text as it was when the session first asked for it, so its prompt cache stays valid. */
function scopeStable(read: () => string): (context?: { scope?: object }) => string {
  const snapshots = new WeakMap<object, string>()
  return context => {
    const scope = context?.scope
    if (typeof scope !== 'object' || scope === null) return read()
    let text = snapshots.get(scope)
    if (text === undefined) snapshots.set(scope, (text = read()))
    return text
  }
}

/**
 * Mount global Invariant guardrails (`order: 550`), User preferences (`order: 560`),
 * and remembered logins (`order: 562`, from local state) onto `systemPrompt`. What waits for the user
 * is listed by `/rsi-memory` only: a section lasts for the whole session, so a reminder here came back in every reply.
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
    text: scopeStable(() => readMarkdownFileTrimmed(guardrailsPath, options.onWarn)),
  })

  const disposePreferences = systemPrompt.section({
    name: USER_PREFERENCES_SECTION_NAME,
    order: USER_PREFERENCES_ORDER,
    interpolate: false,
    text: scopeStable(() => readMarkdownFileTrimmed(preferencesPath, options.onWarn)),
  })

  const disposeAccess = options.machineAccess === false ? undefined : systemPrompt.section({
    name: MACHINE_ACCESS_SECTION_NAME,
    order: MACHINE_ACCESS_ORDER,
    interpolate: false,
    text: scopeStable(() => renderLogins(rsiDir, nowFn(), { correct: options.correctLogins !== false })),
  })

  return () => {
    disposeAccess?.()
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
