/**
 * "Said once, never again": learning signals from what the user tells the agent, not only from
 * friction.
 *
 * - `user_repeat`: a clause the user writes in one session closely matches a clause they wrote
 *   in a different session. Having to repeat information is exactly what memory should remove,
 *   so this is the strongest signal. Repeats are usually near-verbatim (copied requirement lists,
 *   the same instruction typed again), which character-bigram overlap catches reliably.
 * - `user_statement`: a clause that explicitly asks for lasting behavior ("记住 / 以后 / 每次都 /
 *   一律 / 默认", or "from now on / every time / always use / remember to"). Plain declaratives
 *   are not evolved on their own (cost); if they matter they come back as repeats.
 *
 * Chinese clauses are compared by character bigrams; English clauses by word bigrams, since
 * letter pairs ("th", "in") are shared by almost any two English sentences.
 *
 * The statement index (`<rsiDir>/statements/<sessionId>.jsonl`, one small file per session)
 * holds redacted user text and is gitignored; it never leaves the machine except inside
 * proposer prompts like other evidence.
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { resolveProjectKey } from '../loader/project-key.ts'
import type { ParsedSessionV4 } from '../sessions/reader.ts'
import { getOwnEvents } from '../sessions/reader.ts'
import type { FrictionEpisode } from '../types.ts'
import { redactSensitiveText } from './redact.ts'
import { harvestSessionSecrets } from './secret-harvest.ts'
import { isQuestionMessage } from './signals.ts'

export interface UserStatement {
  sessionId: string
  projectKey: string | null
  time: number
  seq: number
  text: string
}

const MIN_CLAUSE_CHARS = 8
const MAX_CLAUSE_CHARS = 200
/** Share of the shorter clause's bigrams found in the other clause. */
export const REPEAT_SIMILARITY = 0.7
const EXPLICIT_LASTING = /(记住|以后|今后|往后|每次都|一律|永远|默认(用|使用|都)|统一(用|使用)|不要再|别再|下次)/
/** English lasting requests; bare "always" / "never" only count before an action ("it always fails" does not). */
const EXPLICIT_LASTING_EN =
  /\b(?:from now on|going forward|in (?:the )?future|every time|each time|next time|by default|as a rule|remember (?:to|that)|(?:always|never) (?:use|run|ask|check|read|write|reply|answer|respond|keep|do|make|add|commit|push|test|put|start|include|show|call|edit|change|delete|install)|(?:don'?t|do not) \w+(?: \w+){0,4} again)\b|^\s*(?:please\s+)?remember\b/i
/** Subagent briefs, voice wrappers and other machine-written prompts are not the user's words. */
const MACHINE_PROMPT = /^(你是 |\[语音助手派活\]|You are being used to benchmark)/

function normalize(text: string): string {
  return text.toLowerCase().replace(/[\s`*_#>\-，。、；：:,.;()（）「」“”"'!！?？\[\]【】]/g, '')
}

/** Mostly Latin script: fewer than 2 CJK characters. */
function isLatinText(text: string): boolean {
  return (text.match(/[\u4e00-\u9fff]/g) ?? []).length < 2
}

function bigrams(text: string): Set<string> {
  const g = new Set<string>()
  if (isLatinText(text)) {
    const words = text.toLowerCase().match(/[a-z0-9]+(?:'[a-z]+)?/g) ?? []
    if (words.length === 1) g.add(words[0]!)
    for (let i = 0; i < words.length - 1; i++) g.add(`${words[i]} ${words[i + 1]}`)
    return g
  }
  const s = normalize(text)
  for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2))
  return g
}

export function clauseSimilarity(a: string, b: string): number {
  const A = bigrams(a)
  const B = bigrams(b)
  if (A.size === 0 || B.size === 0) return 0
  let shared = 0
  for (const x of A) if (B.has(x)) shared++
  return shared / Math.min(A.size, B.size)
}

/** Split a user message into candidate clauses: lines, sentences and numbered items. */
export function splitClauses(message: string): string[] {
  return message
    .split(/\r?\n|(?<=[。！!；;])|(?<=[a-z][.?])\s+(?=[A-Z])|\s(?=\d+[.、)]\s*)/)
    .map(c => c.replace(/^\s*(\d+[.、)]|[-*•])\s*/, '').trim())
    .filter(c => c.length >= MIN_CLAUSE_CHARS && c.length <= MAX_CLAUSE_CHARS)
}

const PASTED_LINE_START = /^(root@|\$\s|>|#|\||\[|\{|\}|"|'|`|<|[MADR?]{1,2}\s+\S+\.\w+|create mode|delete mode|(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d|\d{4}-\d{2}-\d{2}[ T]\d|\d+\s+files? changed|[\w.-]+:\s*$|[\w-]+:\s+\S|at\s+\S+\s+\()/
const CODE_CHARS = /[{}[\]<>=|$;\\/"'`_~^*#@&%+]/g

/**
 * Only the user's own natural-language sentences count, not the terminal output, logs, JSON,
 * diffs and code they paste (which dominated a naive index of real sessions).
 */
export function isNaturalLanguageClause(clause: string): boolean {
  if (PASTED_LINE_START.test(clause)) return false
  const cjk = (clause.match(/[\u4e00-\u9fff]/g) ?? []).length
  const codeChars = (clause.match(CODE_CHARS) ?? []).length
  const digits = (clause.match(/\d/g) ?? []).length
  if ((codeChars + digits) / clause.length > 0.2 || /https?:\/\//.test(clause)) return false
  if (cjk >= 4) return cjk / clause.length >= 0.3
  // English: several plain words and nothing that looks like a command or path.
  if (/[/=]|&&|--|\$\(/.test(clause)) return false
  return (clause.match(/\b[a-zA-Z]{2,}\b/g) ?? []).length >= 4
}

/** A message that is mostly pasted material: many lines and little Chinese prose. */
function isPastedMessage(message: string): boolean {
  const lines = message.split(/\r?\n/).filter(l => l.trim())
  if (/```/.test(message)) return true
  if (lines.length < 8) return false
  const natural = lines.filter(l => isNaturalLanguageClause(l.trim())).length
  return natural / lines.length < 0.5
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : ''
  return content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('')
}

/** The user's own clauses in a session (redacted; questions, machine prompts and secrets skipped). */
export function extractUserStatements(session: ParsedSessionV4): UserStatement[] {
  // Subagent and teammate sessions receive briefs written by the lead agent, not the user.
  if (session.header.delegationDepth > 0 || session.header.parentSession !== undefined) return []
  // One-shot headless/CLI runs (no agent preset; UI sessions record one) are scripted prompts,
  // repeated by design: they are not things the user had to say again.
  if (session.header.agentPreset === undefined) return []
  const projectKey = resolveProjectKey(session.header.cwd)?.key ?? null
  // A password may only be told from the rest of the session, such as an ssh login further down.
  const secrets = harvestSessionSecrets(session)
  const out: UserStatement[] = []
  for (const ev of getOwnEvents(session, true)) {
    if (ev.type !== 'user/message' || ev.data?.source?.kind !== 'user') continue
    const message = textOf(ev.data?.content ?? ev.data?.message?.content).trim()
    if (!message || MACHINE_PROMPT.test(message) || isPastedMessage(message)) continue
    for (const clause of splitClauses(message)) {
      if (!isNaturalLanguageClause(clause) || isQuestionMessage(clause)) continue
      const text = redactSensitiveText(clause, { hasAuthContext: true })
      if (text.includes('<REDACTED') || secrets.some(secret => clause.includes(secret))) continue
      out.push({ sessionId: session.header.id, projectKey, time: ev.time ?? session.header.createdAt, seq: ev.seq, text })
    }
  }
  return out
}

export function getStatementIndexDir(rsiDir: string): string {
  return path.join(rsiDir, 'statements')
}

function parseLines(file: string): UserStatement[] {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap(l => {
      try {
        return [JSON.parse(l) as UserStatement]
      } catch {
        return []
      }
    })
}

/** All indexed statements (per-session files, plus a legacy single `index.jsonl` if present). */
export function readStatementIndex(rsiDir: string): UserStatement[] {
  const dir = getStatementIndexDir(rsiDir)
  if (!fs.existsSync(dir)) return []
  const perSession = new Set<string>()
  const out: UserStatement[] = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.jsonl') || name === 'index.jsonl') continue
    perSession.add(name.slice(0, -'.jsonl'.length))
    out.push(...parseLines(path.join(dir, name)))
  }
  const legacy = path.join(dir, 'index.jsonl')
  if (fs.existsSync(legacy)) out.push(...parseLines(legacy).filter(s => !perSession.has(safeName(s.sessionId))))
  return out
}

function safeName(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
}

/** Write one session's statements, replacing its earlier copy (re-extraction). */
export function writeSessionStatements(rsiDir: string, sessionId: string, statements: readonly UserStatement[]): void {
  const dir = getStatementIndexDir(rsiDir)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${safeName(sessionId)}.jsonl`)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, statements.map(s => `${JSON.stringify(s)}\n`).join(''), 'utf8')
  fs.renameSync(tmp, file)
}

function shortHash(text: string): string {
  return createHash('sha256').update(normalize(text)).digest('hex').slice(0, 8)
}

/**
 * Learning episodes for one session against the index of earlier sessions:
 * a `user_repeat` per clause already said in another session, and a `user_statement` per clause
 * that explicitly asks for lasting behavior. At most one episode per clause.
 */
export function buildStatementEpisodes(
  statements: readonly UserStatement[],
  index: readonly UserStatement[],
): FrictionEpisode[] {
  const episodes: FrictionEpisode[] = []
  const seenClauses = new Set<string>()
  for (const st of statements) {
    const key = normalize(st.text)
    if (seenClauses.has(key)) continue
    seenClauses.add(key)

    const earlier = index.filter(
      o => o.sessionId !== st.sessionId && o.time <= st.time && clauseSimilarity(o.text, st.text) >= REPEAT_SIMILARITY,
    )
    const sessions = new Set([st.sessionId, ...earlier.map(o => o.sessionId)])
    const projects = new Set([st.projectKey, ...earlier.map(o => o.projectKey)])
    const base = {
      sessionId: st.sessionId,
      projectKey: st.projectKey,
      probeable: false,
      ptc: false,
      snapshotSeq: st.seq,
    }
    if (earlier.length > 0) {
      const first = earlier.reduce((a, b) => (b.time < a.time ? b : a))
      episodes.push({
        ...base,
        episodeId: `${st.sessionId}#rep-${shortHash(st.text)}`,
        signalType: 'user_repeat',
        severity: sessions.size >= 3 ? 'high' : 'medium',
        failedAction: { toolName: 'assistant_turn', args: {}, userFeedback: st.text },
        meta: { repeatSessions: sessions.size, crossProject: projects.size > 1, canonicalStatement: first.text },
      })
    } else if (EXPLICIT_LASTING.test(st.text) || EXPLICIT_LASTING_EN.test(st.text)) {
      episodes.push({
        ...base,
        episodeId: `${st.sessionId}#stmt-${shortHash(st.text)}`,
        signalType: 'user_statement',
        severity: 'medium',
        failedAction: { toolName: 'assistant_turn', args: {}, userFeedback: st.text },
      })
    }
  }
  return episodes
}

/** Topic of a statement episode: the earliest wording, so all repeats of it cluster together. */
export function statementTopicFeature(ep: FrictionEpisode): string {
  const text = ep.meta?.canonicalStatement ?? ep.failedAction.userFeedback ?? ''
  return `${ep.signalType === 'user_repeat' ? 'repeat' : 'statement'}:${shortHash(text)}`
}
