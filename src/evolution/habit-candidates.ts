/**
 * Habits the extractor inferred but the user never stated outright
 * (`<rsiDir>/state/habit-candidates.json`, device-only). A candidate is not injected anywhere. It
 * becomes a normal patch once another session shows it again, or when the user approves it.
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ProposedPatch } from '../types.ts'

export interface HabitCandidate {
  id: string
  projectKey: string | null
  patch: ProposedPatch
  sessionId: string
  createdAt: string
}

/** Oldest candidates fall off, so guesses nobody confirms do not pile up. */
export const MAX_CANDIDATES = 100

export function habitId(prefix: 'cand' | 'habit' | 'drop', projectKey: string | null, content: string): string {
  return `${prefix}-${createHash('sha256').update(`${projectKey ?? ''}|${content.trim()}`).digest('hex').slice(0, 8)}`
}

function candidatesPath(rsiDir: string): string {
  return path.join(rsiDir, 'state', 'habit-candidates.json')
}

export function readCandidates(rsiDir: string): HabitCandidate[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(candidatesPath(rsiDir), 'utf8'))
    return Array.isArray(parsed) ? (parsed as HabitCandidate[]) : []
  } catch {
    return []
  }
}

function writeCandidates(rsiDir: string, items: readonly HabitCandidate[]): void {
  const file = candidatesPath(rsiDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(items.slice(-MAX_CANDIDATES), null, 2)}\n`, 'utf8')
}

export function addCandidate(rsiDir: string, candidate: HabitCandidate): void {
  const items = readCandidates(rsiDir)
  if (items.some(c => c.id === candidate.id)) return
  writeCandidates(rsiDir, [...items, candidate])
}

export function removeCandidate(rsiDir: string, id: string): void {
  writeCandidates(rsiDir, readCandidates(rsiDir).filter(c => c.id !== id))
}
