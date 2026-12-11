/**
 * Stage 4 memory lifecycle: find entries that may no longer belong in memory, so it does not
 * only grow. Offline (no model calls); it lists candidates and can queue `remove_entry`
 * patches for human review, never deleting anything itself.
 *
 * Candidates:
 * - dated facts ("（记录于 YYYY-MM-DD；<失效条件>）") older than `datedReviewDays`;
 * - conditional entries ("在 … 之前 / 完成之前") adopted more than `conditionalReviewDays` ago;
 * - entries whose recurrence verdict is "变差";
 * - entries of projects unused for `unusedProjectDays`.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { readProjectLastUsedAt } from '../loader/rsi-repo.ts'
import type { AdoptionRecord } from './adoption.ts'
import type { RecurrenceReport } from './report.ts'

const DAY_MS = 24 * 60 * 60 * 1000

export interface MemoryEntry {
  scope: 'user' | 'invariant' | 'domain'
  projectKey: string | null
  target: string
  /** The bullet line as stored. */
  line: string
}

export interface LifecycleCandidate {
  entry: MemoryEntry
  reason: string
}

export interface LifecycleOptions {
  now?: Date
  datedReviewDays?: number
  conditionalReviewDays?: number
  unusedProjectDays?: number
}

const DATED_PATTERN = /（记录于\s*(\d{4}-\d{2}-\d{2})[；;]\s*([^）]+)）/
const CONDITIONAL_PATTERN = /在[^。；]{1,40}(完成)?之前/

function bulletsOf(file: string): string[] {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.startsWith('- '))
}

export function listMemoryEntries(rsiDir: string): MemoryEntry[] {
  const out: MemoryEntry[] = []
  for (const line of bulletsOf(path.join(rsiDir, 'user', 'preferences.md'))) out.push({ scope: 'user', projectKey: null, target: 'preferences.md', line })
  for (const line of bulletsOf(path.join(rsiDir, 'invariant', 'guardrails.md'))) out.push({ scope: 'invariant', projectKey: null, target: 'guardrails.md', line })
  const projects = path.join(rsiDir, 'projects')
  if (fs.existsSync(projects)) {
    for (const key of fs.readdirSync(projects)) {
      for (const line of bulletsOf(path.join(projects, key, '1_declarative_memory.md'))) {
        out.push({ scope: 'domain', projectKey: key, target: '1_declarative_memory.md', line })
      }
    }
  }
  return out
}

/** The adoption whose content an entry came from, matched by its stored preview. */
function adoptionFor(entry: MemoryEntry, adoptions: readonly AdoptionRecord[]): AdoptionRecord | undefined {
  const norm = (t: string) => t.replace(/^-\s*/, '').replace(/\s+/g, '').slice(0, 24)
  return adoptions.find(
    a => a.projectKey === entry.projectKey && a.target === entry.target && norm(a.contentPreview) !== '' && norm(entry.line).startsWith(norm(a.contentPreview).slice(0, 12)),
  )
}

export function findLifecycleCandidates(
  rsiDir: string,
  adoptions: readonly AdoptionRecord[],
  report: RecurrenceReport | undefined,
  options: LifecycleOptions = {},
): LifecycleCandidate[] {
  const now = (options.now ?? new Date()).getTime()
  const datedDays = options.datedReviewDays ?? 30
  const conditionalDays = options.conditionalReviewDays ?? 14
  const unusedDays = options.unusedProjectDays ?? 90
  const worse = new Set(report?.entries.filter(e => e.verdict === '变差').map(e => e.adoption.patchId) ?? [])

  const out: LifecycleCandidate[] = []
  for (const entry of listMemoryEntries(rsiDir)) {
    const dated = DATED_PATTERN.exec(entry.line)
    if (dated) {
      const age = (now - Date.parse(dated[1]!)) / DAY_MS
      if (age >= datedDays) out.push({ entry, reason: `记录于 ${dated[1]}（${Math.floor(age)} 天前），请确认失效条件「${dated[2]!.trim()}」是否已满足` })
      continue
    }
    const adoption = adoptionFor(entry, adoptions)
    if (adoption && worse.has(adoption.patchId)) {
      out.push({ entry, reason: '复发率报告显示合入后同类摩擦反而增加' })
      continue
    }
    if (CONDITIONAL_PATTERN.test(entry.line) && adoption) {
      const age = (now - Date.parse(adoption.adoptedAt)) / DAY_MS
      if (age >= conditionalDays) out.push({ entry, reason: `带期限的条目，已合入 ${Math.floor(age)} 天，请确认条件是否已结束` })
      continue
    }
    if (entry.projectKey) {
      const last = readProjectLastUsedAt(rsiDir, entry.projectKey)
      if (last && (now - Date.parse(last)) / DAY_MS >= unusedDays) {
        out.push({ entry, reason: `项目 ${entry.projectKey} 已 ${Math.floor((now - Date.parse(last)) / DAY_MS)} 天未使用` })
      }
    }
  }
  return out
}
