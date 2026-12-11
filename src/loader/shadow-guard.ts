/**
 * Shadow (log-only) guard runner and hit telemetry (`state/guard-hits.jsonl`).
 *
 * Evaluates deterministic rules synchronously inside `tools.guard(...)`, logs matches to
 * `<rsiDir>/state/guard-hits.jsonl` (redacted), and ALWAYS returns `undefined` so calls are
 * never blocked or prompted during the shadow observation period.
 *
 * Rules are loaded purely from user/project configuration files:
 * - Global:  `<rsiDir>/invariant/shadow_guards.json`
 * - Project: `<rsiDir>/projects/<projectKey>/shadow_guards.json`
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { redactSensitiveText } from '../extractor/redact.ts'
import type { CompiledToolGuard, ToolExecutionLike } from './guard-compiler.ts'

export interface ShadowGuardRule {
  id: string
  description: string
  /** Optional projectKey prefix filter (e.g. 'my-app-'). */
  projectKeyPrefix?: string
  toolName: string
  field?: string
  regex: string
}

export interface GuardHitRecord {
  timestamp: string
  ruleId: string
  mode: 'shadow' | 'ask' | 'deny'
  projectKey: string | null
  toolName: string
  isSubagent: boolean
  commandPreview: string
}

/**
 * Default built-in shadow rules (empty by default; configure rules via `shadow_guards.json`).
 */
export const PILOT_SHADOW_GUARDS: readonly ShadowGuardRule[] = []

export function guardHitsPath(rsiDir: string): string {
  return path.join(rsiDir, 'state', 'guard-hits.jsonl')
}

export function appendGuardHit(rsiDir: string, record: GuardHitRecord): void {
  const file = guardHitsPath(rsiDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
}

export function readGuardHits(rsiDir: string): GuardHitRecord[] {
  const file = guardHitsPath(rsiDir)
  if (!fs.existsSync(file)) return []
  const out: GuardHitRecord[] = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as GuardHitRecord
      if (parsed && typeof parsed.ruleId === 'string') out.push(parsed)
    } catch {
      // ignore malformed line
    }
  }
  return out
}

function loadShadowGuardFile(file: string): ShadowGuardRule[] {
  if (!fs.existsSync(file)) return []
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (r): r is ShadowGuardRule =>
        r && typeof r.id === 'string' && typeof r.toolName === 'string' && typeof r.regex === 'string',
    )
  } catch {
    return []
  }
}

function extractFieldText(args: unknown, field: string | undefined): string | undefined {
  if (field !== undefined) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
    const v = (args as Record<string, unknown>)[field]
    return typeof v === 'string' ? v : v !== undefined && v !== null ? String(v) : undefined
  }
  if (typeof args === 'string') return args
  try {
    return JSON.stringify(args)
  } catch {
    return undefined
  }
}

function detectSubagent(exec: Readonly<ToolExecutionLike>): boolean {
  if (exec.parent !== undefined) return true
  const agent = exec.agent as any
  if (!agent || typeof agent !== 'object') return false
  return Boolean(agent.parentSession || agent.parentAgent || (typeof agent.delegationDepth === 'number' && agent.delegationDepth > 0))
}

/**
 * Compile applicable shadow guard rules for `projectKey` into a non-blocking `ToolGuard`.
 * Loads both `<rsiDir>/invariant/shadow_guards.json` and `<rsiDir>/projects/<projectKey>/shadow_guards.json`.
 * Returns `null` when no shadow rules apply to this project.
 */
export function compileShadowGuardsForProject(
  rsiDir: string,
  projectKey: string,
  options: { now?: () => Date; extraRules?: readonly ShadowGuardRule[] } = {},
): CompiledToolGuard | null {
  const globalFile = path.join(rsiDir, 'invariant', 'shadow_guards.json')
  const projectFile = path.join(rsiDir, 'projects', projectKey, 'shadow_guards.json')
  const candidates = [
    ...PILOT_SHADOW_GUARDS,
    ...loadShadowGuardFile(globalFile),
    ...loadShadowGuardFile(projectFile),
    ...(options.extraRules ?? []),
  ].filter(r => !r.projectKeyPrefix || projectKey.startsWith(r.projectKeyPrefix))

  const compiled: Array<{ rule: ShadowGuardRule; regex: RegExp }> = []
  for (const rule of candidates) {
    try {
      compiled.push({ rule, regex: new RegExp(rule.regex, 'i') })
    } catch {
      // skip invalid regex
    }
  }
  if (compiled.length === 0) return null

  const nowFn = options.now ?? (() => new Date())
  return (exec: Readonly<ToolExecutionLike>): string | undefined => {
    for (const entry of compiled) {
      if (exec.name !== entry.rule.toolName) continue
      const target = extractFieldText(exec.arguments, entry.rule.field)
      if (!target) continue
      if (!entry.regex.test(target)) continue
      const preview = redactSensitiveText(target.replace(/\s+/g, ' ').trim(), { hasAuthContext: true }).slice(0, 220)
      try {
        appendGuardHit(rsiDir, {
          timestamp: nowFn().toISOString(),
          ruleId: entry.rule.id,
          mode: 'shadow',
          projectKey,
          toolName: exec.name,
          isSubagent: detectSubagent(exec),
          commandPreview: preview,
        })
      } catch {
        // telemetry must never break tool execution
      }
    }
    return undefined
  }
}

export function formatGuardHitsReport(hits: readonly GuardHitRecord[]): string {
  if (hits.length === 0) return '## 护栏只记录试点命中统计\n\n暂无命中记录。'
  const byRule = new Map<string, GuardHitRecord[]>()
  for (const h of hits) {
    const list = byRule.get(h.ruleId)
    if (list) list.push(h)
    else byRule.set(h.ruleId, [h])
  }
  const lines = [
    '## 护栏只记录试点命中统计',
    '',
    '| 规则 ID | 模式 | 总命中 | 主会话 | 子代理 | 最近一次命中 |',
    '|---|---|---|---|---|---|',
  ]
  for (const [ruleId, list] of byRule) {
    const rootHits = list.filter(h => !h.isSubagent).length
    const subHits = list.length - rootHits
    const latest = list[list.length - 1]!
    lines.push(`| ${ruleId} | ${latest.mode} | ${list.length} | ${rootHits} | ${subHits} | ${latest.timestamp.slice(0, 16)} |`)
  }
  lines.push('', '最近命中样本（最多 5 条）：')
  for (const h of hits.slice(-5)) {
    lines.push(`- [${h.timestamp.slice(0, 16)}] (${h.ruleId} / ${h.isSubagent ? '子代理' : '主会话'}) \`${h.commandPreview}\``)
  }
  return lines.join('\n')
}
