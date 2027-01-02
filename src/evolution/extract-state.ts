/** How far each session has been read by the model, kept per kind of reading so they do not wait for each other. */

import * as fs from 'node:fs'
import * as path from 'node:path'

export interface SessionExtractRecord {
  /** Last event already read; -1 before the first chunk succeeds. */
  lastSeq: number
  /** Consecutive failures since the last success. */
  attempts: number
  updatedAt: string
  /** Waiting to be read (new, paused by the budget, or failed and due a retry). */
  pending?: boolean
}

/** A session is given up after this many failures in a row, until it gets new messages. */
export const MAX_EXTRACT_ATTEMPTS = 3

export interface ExtractState {
  /** When extraction was first turned on; logs last written before that are not read. */
  enabledAt?: string
  sessions: Record<string, SessionExtractRecord>
}

/** `session` reads for habits (the name of its file predates the second kind). */
export type ExtractKind = 'session' | 'procedure' | 'pointer'

const statePath = (rsiDir: string, kind: ExtractKind) => path.join(rsiDir, 'state', `${kind}-extract.json`)

export function readExtractState(rsiDir: string, kind: ExtractKind = 'session'): ExtractState {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(rsiDir, kind), 'utf8')) as ExtractState
    if (parsed && typeof parsed.sessions === 'object' && parsed.sessions) return parsed
  } catch {
    // first run or a torn file
  }
  return { sessions: {} }
}

function writeState(rsiDir: string, state: ExtractState, kind: ExtractKind): void {
  const file = statePath(rsiDir, kind)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

export function saveRecord(rsiDir: string, sessionId: string, record: SessionExtractRecord, kind: ExtractKind = 'session'): void {
  const state = readExtractState(rsiDir, kind)
  state.sessions[sessionId] = record
  writeState(rsiDir, state, kind)
}

/** The time extraction was first turned on in this repository; set on the first call. */
export function extractionEnabledAt(rsiDir: string, now: Date): number {
  const state = readExtractState(rsiDir)
  if (!state.enabledAt) {
    state.enabledAt = now.toISOString()
    writeState(rsiDir, state, 'session')
  }
  return Date.parse(state.enabledAt)
}

export function markForExtraction(rsiDir: string, sessionId: string, now: Date, kind: ExtractKind = 'session'): void {
  const lastSeq = readExtractState(rsiDir, kind).sessions[sessionId]?.lastSeq ?? -1
  saveRecord(rsiDir, sessionId, { lastSeq, attempts: 0, updatedAt: now.toISOString(), pending: true }, kind)
}

export function pendingExtractions(rsiDir: string, kind: ExtractKind = 'session'): string[] {
  return Object.entries(readExtractState(rsiDir, kind).sessions)
    .filter(([, r]) => r.pending && r.attempts < MAX_EXTRACT_ATTEMPTS)
    .map(([id]) => id)
}
