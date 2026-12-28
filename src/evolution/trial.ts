/**
 * Trial period and automatic rollback.
 *
 * Every adopted entry is watched: once enough sessions in its scope have happened since
 * adoption, an entry whose targeted friction got worse is removed from memory and the removal
 * becomes a lesson for the proposer; otherwise the entry is kept. Removal is a normal, git
 * committed edit of the memory file, shared with `/rsi-forget`.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { commitRsiChange, touchSkillsVersion, withRsiLock } from '../loader/rsi-repo.ts'
import type { AdoptionRecord } from './adoption.ts'
import { activeAdoptions, appendAdoptionEvent, readAdoptionEvents } from './adoption.ts'
import { resolvePatchTargetFilePath } from './probe-l0.ts'
import type { SessionFriction } from './report.ts'
import { computeRecurrenceReport } from './report.ts'
import { appendReviewLog } from './review-log.ts'

/** Sessions in scope after adoption before an entry is judged. */
export const TRIAL_MIN_SESSIONS = 10

export interface TrialDecision {
  adoption: AdoptionRecord
  action: 'keep' | 'rollback' | 'wait'
  reason: string
}

/**
 * Coarse catch-all topic buckets shared by many unrelated business requirements.
 * An uptick in such a bucket cannot be attributed to one specific memory entry, so it
 * must not trigger automatic trial rollback of unrelated rules.
 */
function isBroadBucketTopic(topicKey: string): boolean {
  return topicKey.endsWith('|domain_correction:project_requirement')
}

export function evaluateTrials(rsiDir: string, sessions: readonly SessionFriction[], now: Date = new Date()): TrialDecision[] {
  const settled = new Set(readAdoptionEvents(rsiDir).map(e => e.patchId))
  const open = activeAdoptions(rsiDir).filter(a => !settled.has(a.patchId))
  if (open.length === 0) return []
  const report = computeRecurrenceReport(open, sessions, now)
  return report.entries.map(e => {
    const n = e.after.sessions
    if (n < TRIAL_MIN_SESSIONS) {
      return { adoption: e.adoption, action: 'wait' as const, reason: `合入后 ${n}/${TRIAL_MIN_SESSIONS} 个会话` }
    }
    if (e.verdict === '变差') {
      const topics = e.adoption.topicKeys ?? []
      if (topics.length > 0 && topics.every(isBroadBucketTopic)) {
        return {
          adoption: e.adoption,
          action: 'keep' as const,
          reason: `泛主题归因（project_requirement）不触发自动撤销，保留供人工复查（${e.before.affectedSessions}/${e.before.sessions} → ${e.after.affectedSessions}/${e.after.sessions}）`,
        }
      }
      return {
        adoption: e.adoption,
        action: 'rollback' as const,
        reason: `试用期内同类问题变多（${e.before.affectedSessions}/${e.before.sessions} → ${e.after.affectedSessions}/${e.after.sessions}），已自动撤销`,
      }
    }
    return { adoption: e.adoption, action: 'keep' as const, reason: `试用期结束：${e.verdict}` }
  })
}

/**
 * Remove an adopted entry from its memory file. Markdown entries are removed line by line
 * (every line of the adopted content); JSON targets by entry id. Returns the file it changed,
 * or null when the entry is no longer there.
 */
export function removeEntryFromMemory(rsiDir: string, adoption: AdoptionRecord): string | null {
  const file = resolvePatchTargetFilePath(rsiDir, { scope: adoption.scope, target: adoption.target }, adoption.projectKey)
  if (!file || !fs.existsSync(file)) return null

  if (adoption.target.startsWith('skills/')) {
    const skillDir = path.dirname(file)
    fs.rmSync(skillDir, { recursive: true, force: true })
    touchSkillsVersion(rsiDir)
    return file
  }

  const content = (adoption.content ?? '').trim()
  if (!content) return null
  const text = fs.readFileSync(file, 'utf8')

  if (adoption.target.endsWith('.json')) {
    let ids: string[] = []
    try {
      const parsed = JSON.parse(content)
      ids = (Array.isArray(parsed) ? parsed : [parsed]).map((x: any) => String(x?.id ?? '')).filter(Boolean)
    } catch {
      return null
    }
    let entries: any[]
    try {
      entries = JSON.parse(text)
    } catch {
      return null
    }
    if (!Array.isArray(entries)) return null
    const kept = entries.filter(e => !ids.includes(String(e?.id ?? '')))
    if (kept.length === entries.length) return null
    fs.writeFileSync(file, `${JSON.stringify(kept, null, 2)}\n`, 'utf8')
    return file
  }

  const remove = new Set(content.split(/\r?\n/).map(l => l.trim()).filter(Boolean))
  const lines = text.split(/\r?\n/)
  const kept = lines.filter(l => !remove.has(l.trim()))
  if (kept.length === lines.length) return null
  fs.writeFileSync(file, `${kept.join('\n').replace(/\n+$/, '')}\n`, 'utf8')
  return file
}

/** Apply rollbacks and keeps under the RSI lock, one git commit per change. */
export async function applyTrialDecisions(rsiDir: string, decisions: readonly TrialDecision[], now: Date = new Date()): Promise<number> {
  let changed = 0
  await withRsiLock(rsiDir, () => {
    for (const d of decisions) {
      if (d.action === 'wait') continue
      const a = d.adoption
      if (d.action === 'keep') {
        const ledger = appendAdoptionEvent(rsiDir, { event: 'kept', patchId: a.patchId, at: now.toISOString(), reason: d.reason })
        commitRsiChange(rsiDir, [ledger], `chore(rsi): keep ${a.patchId} after trial`)
        continue
      }
      const file = removeEntryFromMemory(rsiDir, a)
      const ledger = appendAdoptionEvent(rsiDir, { event: 'rolled_back', patchId: a.patchId, at: now.toISOString(), reason: d.reason })
      const log = appendReviewLog(rsiDir, {
        timestamp: now.toISOString(),
        patchId: a.patchId,
        decision: 'reject',
        by: 'gate',
        scope: a.scope,
        target: a.target,
        contentPreview: a.contentPreview,
        reasons: ['试用期无效'],
        note: d.reason,
      })
      commitRsiChange(rsiDir, [ledger, log, ...(file ? [file] : [])], `revert(rsi): roll back ${a.patchId} after trial`)
      changed++
    }
  })
  return changed
}
