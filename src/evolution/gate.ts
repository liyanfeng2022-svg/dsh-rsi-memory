/**
 * Stage 3c tiered approval policy.
 *
 * A pending patch is approved automatically only when every check below holds; otherwise it
 * stays for human review with the reasons listed. Guards, user preferences and invariant
 * guardrails always go to the human, because they act on every project or block tool calls.
 *
 * 1. The model reviewer has been calibrated: usable/not agreement with human decisions is at
 *    least `minUsableAgreement` and it never approved a patch the human rejected.
 * 2. The reviewer approves this patch (true, durable, right scope, helpful).
 * 3. The replay probe found a significant reduction ("有效").
 * 4. Low-risk class: a domain memory, tool guidance or skill entry.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  estimateMarkdownTokens,
  PROJECT_DECLARATIVE_MEMORY_TOKEN_BUDGET,
  USER_PREFERENCES_TOKEN_BUDGET,
} from '../commands/remember.ts'
import type { PendingPatchRecord } from '../types.ts'
import type { MemoryFileRef } from './compact.ts'
import type { ProbeResult } from './probe.ts'
import { INVARIANT_GUARDRAILS_TOKEN_BUDGET, resolvePatchTargetFilePath } from './probe-l0.ts'
import type { CalibrationSummary, ReviewOutput } from './reviewer.ts'

export const AUTO_APPROVE_TARGETS = new Set(['1_declarative_memory.md', '2_tool_guidance.json'])
export const DEFAULT_MIN_USABLE_AGREEMENT = 0.8

export interface FileBudgetCheck {
  exceeds: boolean
  currentTokens: number
  projectedTokens: number
  budget: number
  ref?: MemoryFileRef
}

const MARKDOWN_BUDGET_TARGETS: Record<string, { budget: number; labelFor: (projectKey: string | null) => string }> = {
  'preferences.md': { budget: USER_PREFERENCES_TOKEN_BUDGET, labelFor: () => 'user/preferences.md' },
  'guardrails.md': { budget: INVARIANT_GUARDRAILS_TOKEN_BUDGET, labelFor: () => 'invariant/guardrails.md' },
  '1_declarative_memory.md': {
    budget: PROJECT_DECLARATIVE_MEMORY_TOKEN_BUDGET,
    labelFor: pk => `projects/${pk ?? 'unknown'}/1_declarative_memory.md`,
  },
}

/**
 * Check whether applying `record` would push its markdown target file past its token budget.
 */
export function checkFileBudgetForPatch(rsiDir: string, record: PendingPatchRecord): FileBudgetCheck {
  const spec = MARKDOWN_BUDGET_TARGETS[record.patch.target]
  if (!spec || record.patch.op === 'remove_entry') {
    return { exceeds: false, currentTokens: 0, projectedTokens: 0, budget: Number.POSITIVE_INFINITY }
  }
  const file = resolvePatchTargetFilePath(rsiDir, record.patch, record.projectKey)
  if (!file) {
    return { exceeds: false, currentTokens: 0, projectedTokens: 0, budget: spec.budget }
  }
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const currentTokens = estimateMarkdownTokens(existing)
  let projectedText = existing
  const trimmed = record.patch.content.trim()
  if (record.patch.op === 'replace_entry' && record.patch.replacesEntry) {
    const oldLine = record.patch.replacesEntry.trim()
    projectedText = existing.includes(oldLine)
      ? existing.replace(oldLine, trimmed)
      : `${existing}\n${trimmed}`
  } else {
    projectedText = `${existing}\n${trimmed}`
  }
  const projectedTokens = estimateMarkdownTokens(projectedText)
  return {
    exceeds: projectedTokens > spec.budget,
    currentTokens,
    projectedTokens,
    budget: spec.budget,
    ref: { file, label: spec.labelFor(record.projectKey), budget: spec.budget },
  }
}

export interface GateDecision {
  patchId: string
  autoApprove: boolean
  /** Why it stays for human review (empty when auto-approved). */
  reasons: string[]
}

export function isAutoApprovableClass(record: PendingPatchRecord): boolean {
  const { scope, target } = record.patch
  return scope === 'domain' && (AUTO_APPROVE_TARGETS.has(target) || target.startsWith('skills/'))
}

export function decideGate(
  record: PendingPatchRecord,
  review: ReviewOutput | undefined,
  probe: ProbeResult | undefined,
  calibration: Pick<CalibrationSummary, 'usableAgreement' | 'falseApprovals' | 'compared'> | undefined,
  minUsableAgreement: number = DEFAULT_MIN_USABLE_AGREEMENT,
  fileBudget?: Pick<FileBudgetCheck, 'exceeds'>,
): GateDecision {
  const reasons: string[] = []
  if (record.patch.conflictsWith) {
    reasons.push(`与外部记忆冲突（${record.patch.conflictsWith}），需人工确认`)
  }
  if (record.oversize) {
    reasons.push('单条长度超出上限，需人工确认')
  }
  if (fileBudget?.exceeds) {
    reasons.push('文件将超出上限')
  }
  if (!calibration || calibration.compared === 0) reasons.push('审核模型尚未校准')
  else {
    if (calibration.usableAgreement < minUsableAgreement) {
      reasons.push(`审核模型与人工一致率 ${(calibration.usableAgreement * 100).toFixed(0)}% 低于 ${(minUsableAgreement * 100).toFixed(0)}%`)
    }
    if (calibration.falseApprovals.length > 0) reasons.push(`审核模型曾批准人工拒绝的补丁（${calibration.falseApprovals.join('、')}）`)
  }
  if (!isAutoApprovableClass(record)) reasons.push(`${record.patch.scope} → ${record.patch.target} 属于必须人工审批的类别`)
  if (!review) reasons.push('没有审核模型结论')
  else if (review.decision !== 'approve') reasons.push(`审核模型结论：${review.decision}${review.reasons.length ? `（${review.reasons.join('、')}）` : ''}`)
  if (!probe) reasons.push('没有重放验证结果')
  else if (probe.verdict !== '有效') reasons.push(`重放验证：${probe.verdict}`)
  return { patchId: record.id, autoApprove: reasons.length === 0, reasons }
}
