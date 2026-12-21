/**
 * Review log (`<rsiDir>/reviews.jsonl`, git-tracked): every human or gate decision on a patch.
 * Summarized into "lessons" for the proposer, so the reasons patches were rejected or edited
 * shape the next proposals in every scope (Stage 4 experience feedback).
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

export interface ReviewLogEntry {
  timestamp: string
  patchId: string
  decision: 'approve' | 'edit' | 'reject' | 'unsure'
  by: 'human' | 'gate'
  scope: string
  target: string
  contentPreview: string
  /** For `edit` decisions: the original proposal before revision, so self-improvement sees the diff. */
  originalPreview?: string
  reasons?: string[]
  note?: string
}

export function getReviewLogPath(rsiDir: string): string {
  return path.join(rsiDir, 'reviews.jsonl')
}

export function appendReviewLog(rsiDir: string, entry: ReviewLogEntry): string {
  const file = getReviewLogPath(rsiDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
  return file
}

export function readReviewLog(rsiDir: string): ReviewLogEntry[] {
  const file = getReviewLogPath(rsiDir)
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(l => l.trim())
    .flatMap(l => {
      try {
        return [JSON.parse(l) as ReviewLogEntry]
      } catch {
        return []
      }
    })
}

/** Compact lessons for the proposer prompt: decision counts, rejection reasons, recent misses. */
export function summarizeReviewLessons(entries: readonly ReviewLogEntry[], maxExamples = 6): string {
  if (entries.length === 0) return ''
  const counts = new Map<string, number>()
  for (const e of entries) counts.set(e.decision, (counts.get(e.decision) ?? 0) + 1)
  const reasons = new Map<string, number>()
  for (const e of entries) if (e.decision !== 'approve') for (const r of e.reasons ?? []) reasons.set(r, (reasons.get(r) ?? 0) + 1)
  const misses = entries.filter(e => e.decision === 'reject' || e.decision === 'edit' || e.note).slice(-maxExamples)
  const formatMiss = (e: ReviewLogEntry): string => {
    const cleanAfter = e.contentPreview.replace(/\s+/g, ' ').slice(0, 80)
    const body =
      e.decision === 'edit' && e.originalPreview
        ? `原提议「${e.originalPreview.replace(/\s+/g, ' ').slice(0, 80)}」→ 改后「${cleanAfter}」`
        : `「${cleanAfter}」`
    return (
      `- [${e.decision}] ${e.scope} → ${e.target}：${body}` +
      `${e.reasons?.length ? ` 原因：${e.reasons.join('、')}` : ''}${e.note ? ` 备注：${e.note}` : ''}`
    )
  }
  return [
    `人工审核共 ${entries.length} 条：${[...counts].map(([d, n]) => `${d} ${n}`).join('，')}。`,
    reasons.size ? `不可用/需修改的原因：${[...reasons].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r}（${n}）`).join('，')}。` : '',
    ...misses.map(formatMiss),
  ]
    .filter(Boolean)
    .join('\n')
}
