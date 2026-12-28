/**
 * What the user actually said behind each remembered entry (`<rsiDir>/evidence.jsonl`, append-only
 * and git-tracked, so it travels with the memory). Entries get rewritten — merged, shortened,
 * updated — and only the user's own words can tell whether a rewrite still says the same thing.
 *
 * Rows are found by the entry's text, not by file or project, so an entry keeps its quotes when it
 * is moved, synced to another device or merged into another project.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

export interface UserQuote {
  /** Verbatim words of the user, redacted. */
  text: string
  /** The message around them, which shows whether the words are the user's or pasted. */
  message?: string
  sessionId: string
  /** ISO time the words were said; when quotes disagree, the later one holds. */
  at: string
  /** Project the words were said in. */
  projectKey: string | null
}

export interface EntryEvidence {
  /** Oldest first. */
  quotes: UserQuote[]
  /** Part of the entry came from somewhere without quotes, so a missing quote proves nothing. */
  partial: boolean
}

interface EvidenceRow extends EntryEvidence {
  entry: string
  recordedAt: string
}

export function evidencePath(rsiDir: string): string {
  return path.join(rsiDir, 'evidence.jsonl')
}

/** The entry as identified across files: no bullet, no override tag, single spaces. */
export function entryKey(entry: string): string {
  return entry.trim().replace(/^-\s*/, '').replace(/^\[(?:本项目特例|project override)\]\s*/i, '').replace(/\s+/g, ' ')
}

export function uniteQuotes(...groups: ReadonlyArray<readonly UserQuote[]>): UserQuote[] {
  const byId = new Map<string, UserQuote>()
  for (const q of groups.flat()) {
    const id = `${q.sessionId}|${q.text}`
    if (!byId.has(id)) byId.set(id, q)
  }
  return [...byId.values()].sort((a, b) => a.at.localeCompare(b.at))
}

/** Evidence of an entry made from several sources; null when none of them has any. */
export function mergeEvidence(sources: ReadonlyArray<EntryEvidence | null>): EntryEvidence | null {
  const known = sources.filter((s): s is EntryEvidence => s !== null)
  const quotes = uniteQuotes(...known.map(s => s.quotes))
  if (quotes.length === 0) return null
  return { quotes, partial: known.length < sources.length || known.some(s => s.partial) }
}

export function recordEvidence(rsiDir: string, entry: string, evidence: EntryEvidence, now: Date): string {
  const file = evidencePath(rsiDir)
  const row: EvidenceRow = { entry: entryKey(entry), recordedAt: now.toISOString(), ...evidence }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8')
  return file
}

export function readEvidence(rsiDir: string): Map<string, EntryEvidence> {
  const out = new Map<string, EntryEvidence>()
  let text: string
  try {
    text = fs.readFileSync(evidencePath(rsiDir), 'utf8')
  } catch {
    return out
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line) as EvidenceRow
      if (typeof row.entry !== 'string' || !Array.isArray(row.quotes)) continue
      const prev = out.get(row.entry)
      out.set(row.entry, {
        quotes: uniteQuotes(prev?.quotes ?? [], row.quotes),
        // Once the whole entry was backed by quotes, adding one more does not undo that.
        partial: row.partial && (prev?.partial ?? true),
      })
    } catch {
      // skip a torn line
    }
  }
  return out
}

export function evidenceFor(rsiDir: string, entry: string): EntryEvidence | null {
  return readEvidence(rsiDir).get(entryKey(entry)) ?? null
}

const COMMAND = 'command'

/** Words the user typed as memory, or a proposal the user approved: the entry is its own evidence. */
export function ownWords(entry: string, projectKey: string | null, now: Date): EntryEvidence {
  return { quotes: [{ text: entryKey(entry), sessionId: COMMAND, at: now.toISOString(), projectKey }], partial: false }
}

/** The latest thing the user did about this entry was to type, approve or restore exactly this wording. */
export function isOwnWording(entry: string, evidence: EntryEvidence): boolean {
  const last = evidence.quotes.at(-1)
  return last?.sessionId === COMMAND && last.text === entryKey(entry)
}
