/**
 * Synchronous Reflex Guard Compiler (Section 2.2 & Section 4.3).
 *
 * Precompiles `ReflexGuardRule[]` into a synchronous `ToolGuard` callback:
 *   `type ToolGuard = (execution: Readonly<ToolExecution>) => string | undefined`
 *
 * Engineering invariants:
 * - Zero async / zero LLM calls on the tool execution path.
 * - Only rules with `approvedByHuman === true` are compiled.
 * - Defensive argument structure checks (`exec.name`, `exec.arguments` as `unknown`).
 * - Works identically for native tool calls and nested PTC calls (`exec.parent !== undefined`).
 */

import * as fs from 'node:fs'
import type { ReflexGuardRule } from '../types.ts'

export interface ToolExecutionLike {
  readonly name: string
  readonly arguments: unknown
  readonly agent?: unknown
  readonly callId?: string
  readonly parent?: symbol
}

export type CompiledToolGuard = (execution: Readonly<ToolExecutionLike>) => string | undefined

export interface GuardCompileOptions {
  /** Optional scope filter ('invariant' | 'domain') */
  scope?: 'invariant' | 'domain'
  /** Optional callback invoked when a guard intercepts a call (for RsiMetrics) */
  onIntercept?: (rule: ReflexGuardRule, execution: Readonly<ToolExecutionLike>) => void
  /** Optional warning logger for malformed rules */
  onWarn?: (message: string) => void
}

interface CompiledRuleEntry {
  readonly rule: ReflexGuardRule
  readonly toolName: string
  readonly field: string | undefined
  readonly regex: RegExp
  readonly formattedReason: string
}

function formatRejectReason(reason: string): string {
  const trimmed = reason.trim()
  if (trimmed.startsWith('[RSI Guard')) {
    return trimmed
  }
  return `[RSI Guard] ${trimmed}`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractTargetString(args: unknown, field: string | undefined): string | undefined {
  if (field !== undefined) {
    if (!isPlainObject(args)) return undefined
    if (!Object.hasOwn(args, field)) return undefined
    const raw = args[field]
    if (raw === undefined || raw === null) return undefined
    if (typeof raw === 'string') return raw
    if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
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

export function isValidReflexGuardRule(candidate: unknown): candidate is ReflexGuardRule {
  if (!isPlainObject(candidate)) return false
  if (typeof candidate.id !== 'string' || candidate.id.trim().length === 0) return false
  if (candidate.scope !== 'invariant' && candidate.scope !== 'domain') return false
  if (typeof candidate.toolName !== 'string' || candidate.toolName.trim().length === 0) return false
  if (typeof candidate.rejectReason !== 'string' || candidate.rejectReason.trim().length === 0) return false
  if (typeof candidate.approvedByHuman !== 'boolean') return false
  if (typeof candidate.evidenceSessionId !== 'string') return false
  if (!isPlainObject(candidate.argMatchPattern)) return false
  const pattern = candidate.argMatchPattern
  if (typeof pattern.regex !== 'string' || pattern.regex.length === 0) return false
  if (pattern.field !== undefined && (typeof pattern.field !== 'string' || pattern.field.trim().length === 0)) {
    return false
  }
  return true
}

/**
 * Precompile an array of `ReflexGuardRule` into a synchronous `ToolGuard` function.
 * Returns `null` if there are no active (`approvedByHuman: true`) rules after filtering.
 */
export function compileReflexGuards(
  rules: readonly unknown[],
  options: GuardCompileOptions = {},
): CompiledToolGuard | null {
  const compiledEntries: CompiledRuleEntry[] = []

  for (const raw of rules) {
    if (!isValidReflexGuardRule(raw)) {
      options.onWarn?.(`Skipping malformed reflex guard rule: ${JSON.stringify(raw)}`)
      continue
    }
    if (!raw.approvedByHuman) {
      continue
    }
    if (options.scope !== undefined && raw.scope !== options.scope) {
      continue
    }
    try {
      const regex = new RegExp(raw.argMatchPattern.regex)
      compiledEntries.push({
        rule: raw,
        toolName: raw.toolName,
        field: raw.argMatchPattern.field,
        regex,
        formattedReason: formatRejectReason(raw.rejectReason),
      })
    } catch (err: unknown) {
      options.onWarn?.(
        `Skipping reflex guard "${raw.id}" with invalid regex "${raw.argMatchPattern.regex}": ${String(err)}`,
      )
    }
  }

  if (compiledEntries.length === 0) {
    return null
  }

  // Group by toolName for O(1) lookup on hot path
  const byTool = new Map<string, CompiledRuleEntry[]>()
  for (const entry of compiledEntries) {
    const list = byTool.get(entry.toolName)
    if (list) list.push(entry)
    else byTool.set(entry.toolName, [entry])
  }

  return function rsiReflexGuard(execution: Readonly<ToolExecutionLike>): string | undefined {
    if (!execution || typeof execution.name !== 'string') return undefined
    const entries = byTool.get(execution.name)
    if (!entries) return undefined

    for (const entry of entries) {
      const targetStr = extractTargetString(execution.arguments, entry.field)
      if (targetStr === undefined) continue
      if (entry.regex.test(targetStr)) {
        try {
          options.onIntercept?.(entry.rule, execution)
        } catch {
          // Never allow metrics observer errors to break tool guard execution
        }
        return entry.formattedReason
      }
    }
    return undefined
  }
}

/**
 * Load a JSON file containing `ReflexGuardRule[]` and precompile it into a `CompiledToolGuard`.
 */
export function loadAndCompileGuardFile(
  filePath: string,
  options: GuardCompileOptions = {},
): CompiledToolGuard | null {
  if (!fs.existsSync(filePath)) return null
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!Array.isArray(parsed)) {
      options.onWarn?.(`Reflex guard file at ${filePath} is not a JSON array`)
      return null
    }
    return compileReflexGuards(parsed, options)
  } catch (err: unknown) {
    options.onWarn?.(`Failed to load reflex guard file at ${filePath}: ${String(err)}`)
    return null
  }
}
