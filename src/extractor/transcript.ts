/**
 * Condensed, redacted session transcripts for LLM extraction, plus the checks that keep the
 * model's answers grounded in them. Pure: no network, no writes.
 */

import { getOwnEvents, type ParsedSessionV4 } from '../sessions/reader.ts'
import { redactSensitiveText } from './redact.ts'
import { harvestSessionSecrets, replaceKnownSecretsInValue } from './secret-harvest.ts'

export interface TranscriptLine {
  seq: number
  kind: 'user' | 'assistant' | 'call' | 'result'
  text: string
}

/** Longest text kept per event, in characters; 0 leaves that kind of event out. */
export interface TranscriptLimits {
  user: number
  assistant: number
  call: number
  failure: number
  result: number
}

export const FULL_TRANSCRIPT: TranscriptLimits = { user: 3000, assistant: 700, call: 350, failure: 700, result: 120 }
/** Habits come from what the user says; the rest is only context for it. */
export const HABIT_TRANSCRIPT: TranscriptLimits = { user: 3000, assistant: 500, call: 120, failure: 160, result: 0 }

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('\n')
}

/** Keep the head and tail of long text: errors are usually summarised at the end. */
export function clip(text: string, max: number): string {
  const t = text.trim()
  if (t.length <= max) return t
  const head = Math.floor(max * 0.6)
  return `${t.slice(0, head)} …(略)… ${t.slice(t.length - (max - head))}`
}

/**
 * Second, stricter pass on top of the plugin's redactor, which missed a few key-like values in
 * these sessions. Over-masking (public keys, fingerprints) is fine here.
 */
export function strictMask(text: string): string {
  return text
    .replace(/\b(?:sk-|ghp_|gho_|github_pat_|xox[bp]-|npm_(?!config_)|AKIA|eyJ)[A-Za-z0-9_.-]{6,}/g, '<REDACTED_KEY>')
    .replace(
      /((?:[A-Z0-9]+_)*(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS)["'\\]*\s*[:=]\s*["'\\]*)(?!<REDACTED|\$|process\.|os\.)[A-Za-z0-9_+/.-]{8,}/g,
      '$1<REDACTED_KEY>',
    )
    .replace(
      /(?<![\w/.-])(?=[A-Za-z0-9+/_]*[0-9])(?=[A-Za-z0-9+/_]*[A-Z])(?=[A-Za-z0-9+/_]*[a-z])[A-Za-z0-9+_][A-Za-z0-9+/_]{31,}={0,2}/g,
      m => ((m.match(/\//g) ?? []).length > 3 ? m : '<REDACTED_BLOB>'),
    )
}

/** Redact BEFORE clipping, so a secret cut in half cannot slip past the patterns. */
export function makeRedactor(session: ParsedSessionV4): (text: string) => string {
  const secrets = harvestSessionSecrets(session)
  return text => strictMask(redactSensitiveText(replaceKnownSecretsInValue(text, secrets)))
}

/** Condensed, redacted transcript. User messages stay nearly whole; tool output is mostly dropped. */
export function renderTranscript(
  session: ParsedSessionV4,
  limits: TranscriptLimits = FULL_TRANSCRIPT,
  redact: (text: string) => string = makeRedactor(session),
): TranscriptLine[] {
  const out: TranscriptLine[] = []
  const push = (seq: number, kind: TranscriptLine['kind'], label: string, raw: string, max: number) => {
    if (max <= 0 || !raw.trim()) return
    out.push({ seq, kind, text: `[#${seq}] ${label}: ${clip(redact(raw), max)}` })
  }
  for (const ev of getOwnEvents(session)) {
    if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
      push(ev.seq, 'user', '用户', textOf(ev.data?.content ?? ev.data?.message?.content), limits.user)
    } else if (ev.type === 'assistant/message') {
      push(ev.seq, 'assistant', '助手', textOf(ev.data?.message?.content), limits.assistant)
    } else if (ev.type === 'tool/call') {
      const args = typeof ev.data?.arguments === 'string' ? ev.data.arguments : JSON.stringify(ev.data?.arguments ?? {})
      push(ev.seq, 'call', `调用 ${ev.data?.name ?? 'tool'}`, args, limits.call)
    } else if (ev.type === 'tool/result') {
      const text = textOf(ev.data?.message?.content)
      const failed = Boolean(ev.data?.message?.isError) || /\[exit code: [1-9]/.test(text)
      push(ev.seq, 'result', failed ? '结果(失败)' : '结果', text, failed ? limits.failure : limits.result)
    }
  }
  return out
}

/** Split into chunks of at most `maxChars`, repeating a little context across the boundary. */
export function chunkLines(lines: ReadonlyArray<{ text: string }>, maxChars = 120_000, overlapLines = 15): string[] {
  return chunkTranscript(lines, maxChars, overlapLines).map(c => c.map(l => l.text).join('\n'))
}

export function chunkTranscript<T extends { text: string }>(lines: readonly T[], maxChars = 120_000, overlapLines = 15): T[][] {
  const chunks: T[][] = []
  let start = 0
  while (start < lines.length) {
    let end = start
    let size = 0
    while (end < lines.length && (end === start || size + lines[end]!.text.length + 1 <= maxChars)) {
      size += lines[end]!.text.length + 1
      end++
    }
    chunks.push(lines.slice(start, end))
    if (end >= lines.length) break
    start = Math.max(end - overlapLines, start + 1)
  }
  return chunks
}

/** End of the bracketed span that starts at `start`, skipping strings; -1 when it never closes. */
function closingBracket(text: string, start: number): number {
  let depth = 0
  let inString = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '[') depth++
    else if (c === ']' && --depth === 0) return i
  }
  return -1
}

/**
 * The JSON array in a model's answer, whatever text is around it; null when there is none. Models
 * sometimes answer twice, so the last array holds; arrays of objects come before stray ones like "[1]".
 */
export function parseJsonArray(output: string): unknown[] | null {
  const found: unknown[][] = []
  for (let i = output.indexOf('['); i >= 0; i = output.indexOf('[', i + 1)) {
    const end = closingBracket(output, i)
    if (end < 0) break
    try {
      found.push(JSON.parse(output.slice(i, end + 1)) as unknown[])
    } catch {
      // Not JSON. Never look inside: a quote list in a broken answer would pass for the answer.
    }
    i = end
  }
  return found.findLast(a => a.some(x => typeof x === 'object' && x !== null)) ?? found.findLast(a => a.length === 0) ?? found.at(-1) ?? null
}

const squash = (s: string) => s.replace(/\\[nrt"']/g, '').replace(/[\s"'`\\]+/g, '')

/** Whether a quote really occurs in `source`, ignoring whitespace, quotes and escapes. */
export function quoteMatcher(source: string): (quote: string) => boolean {
  const hay = squash(source)
  return quote => {
    const needle = squash(quote)
    return needle.length >= 4 && hay.includes(needle)
  }
}

/** The quote, or its parts when the model left words out with "…"; empty unless all of it was said. */
export function verbatimParts(quote: string, said: (quote: string) => boolean): string[] {
  if (said(quote)) return [quote]
  const parts = quote.split(/…+|\.{3,}/).map(p => p.trim()).filter(Boolean)
  return parts.length > 1 && parts.every(said) ? parts : []
}
