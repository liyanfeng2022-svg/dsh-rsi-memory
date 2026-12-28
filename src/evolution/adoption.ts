/**
 * Adoption ledger (`<rsiDir>/adoptions.jsonl`, git-tracked): one line per approved memory entry,
 * with what it is meant to prevent. Stage 3a compares friction recurrence before and after each
 * `adoptedAt` to decide whether an entry works.
 *
 * Matching recurrence:
 * - `topicKeys`: tool-agnostic friction topics (`scopeKey|signalType|normalizedFeature`), exact
 *   for tool errors; set automatically from the source clusters.
 * - `feedbackPattern`: optional regex over user-correction text, for corrections that land in a
 *   broad topic bucket (e.g. "先回答我的问题" under a project's generic requirement topic).
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

export interface AdoptionRecord {
  adoptedAt: string
  patchId: string
  scope: 'invariant' | 'domain' | 'user'
  /** Domain entries are measured in this project's sessions; null means all sessions. */
  projectKey: string | null
  target: string
  contentPreview: string
  /** Full entry text as written to the target, so it can be rolled back or forgotten. */
  content?: string
  /** Applied automatically (no human approval): watched more strictly. */
  trial?: boolean
  topicKeys: string[]
  feedbackPattern?: string
}

/** Later outcome of an adoption, appended to the same ledger. */
export interface AdoptionEvent {
  event: 'kept' | 'rolled_back' | 'forgotten' | 'archived_low_roi' | 'corrected'
  patchId: string
  at: string
  reason: string
}

export function getAdoptionLedgerPath(rsiDir: string): string {
  return path.join(rsiDir, 'adoptions.jsonl')
}

export function appendAdoption(rsiDir: string, record: AdoptionRecord): string {
  const file = getAdoptionLedgerPath(rsiDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
  return file
}

function readLedgerLines(rsiDir: string): any[] {
  const file = getAdoptionLedgerPath(rsiDir)
  if (!fs.existsSync(file)) return []
  const out: any[] = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      // skip a torn line
    }
  }
  return out
}

export function readAdoptions(rsiDir: string): AdoptionRecord[] {
  return readLedgerLines(rsiDir).filter(l => l && typeof l.event !== 'string') as AdoptionRecord[]
}

export function readAdoptionEvents(rsiDir: string): AdoptionEvent[] {
  return readLedgerLines(rsiDir).filter(l => l && typeof l.event === 'string') as AdoptionEvent[]
}

export function appendAdoptionEvent(rsiDir: string, event: AdoptionEvent): string {
  const file = getAdoptionLedgerPath(rsiDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8')
  return file
}

/**
 * Adoptions still in memory (not rolled back or forgotten). An event only ends adoptions written
 * before it: the same content learned again has the same patch id, and is in memory again.
 */
export function activeAdoptions(rsiDir: string): AdoptionRecord[] {
  let active: AdoptionRecord[] = []
  for (const line of readLedgerLines(rsiDir)) {
    if (!line) continue
    if (typeof line.event !== 'string') active.push(line as AdoptionRecord)
    else if (line.event !== 'kept') active = active.filter(a => a.patchId !== line.patchId)
  }
  return active
}
