/**
 * Benchmark Item Construction, Time Splitting, and RSI Section Stripping.
 *
 * Implements Section 1 & Section 3 of docs/benchmark-plan.md:
 * - Time-based splitting of sessions into training and test splits.
 * - Stripping pre-existing RSI sections from recorded system prompts.
 * - Generating the 4 item types:
 *   R (Repeat), C (Correction), E (Tool Error), G (Regression).
 * - Stratified sampling by project key with fixed PRNG seed.
 */

import { createHash } from 'node:crypto'
import { buildEpisodesFromSession } from '../extractor/episode-builder.ts'
import {
  clauseSimilarity,
  extractUserStatements,
  isNaturalLanguageClause,
  REPEAT_SIMILARITY,
  splitClauses,
  type UserStatement,
} from '../extractor/statements.ts'
import { resolveProjectKey } from '../loader/project-key.ts'
import { buildReplayContext, findReplayCutSeq } from '../evolution/probe.ts'
import type { ParsedSessionV4, SessionEventRow } from '../sessions/reader.ts'
import { getOwnEvents } from '../sessions/reader.ts'
import type { FrictionEpisode } from '../types.ts'

import type { LlmClient } from '../evolution/llm-client.ts'

export type BenchItemType = 'R' | 'C' | 'E' | 'G'

export interface BenchItem {
  id: string
  type: BenchItemType
  sessionId: string
  projectKey: string | null
  cutSeq: number
  transcript: string
  strippedSystemPrompt: string
  // R-specific
  removedClause?: string
  canonicalSessionId?: string
  lastUserMessage?: string
  durable?: boolean
  rule?: string
  durableReason?: string
  // C / E-specific
  frictionEpisode?: FrictionEpisode
  // G-specific
  expectedAction?: {
    tool: string
    arguments: Record<string, unknown>
  }
}

export interface SplitResult {
  cutoffTime: number
  cutoffIso: string
  trainSessions: ParsedSessionV4[]
  testSessions: ParsedSessionV4[]
}

/** Check if a session was interactively driven by the user. */
export function isInteractiveSession(session: ParsedSessionV4): boolean {
  return (
    session.header.delegationDepth === 0 &&
    session.header.parentSession === undefined &&
    session.header.agentPreset !== undefined
  )
}

/**
 * Split sessions by time: default 60th percentile of interactive sessions, or by cutoff date string.
 * Training split gets all sessions before cutoff; test split gets interactive sessions after cutoff.
 */
export function splitSessionsByTime(
  sessions: ParsedSessionV4[],
  options: { cutoff?: string; ratio?: number } = {},
): SplitResult {
  const interactive = sessions.filter(isInteractiveSession)
  interactive.sort((a, b) => a.header.createdAt - b.header.createdAt)

  let cutoffTime: number
  if (options.cutoff) {
    const asNum = Number(options.cutoff)
    if (!Number.isNaN(asNum) && asNum > 0 && !options.cutoff.includes('-')) {
      cutoffTime = asNum
    } else {
      cutoffTime = Date.parse(options.cutoff)
    }
    if (Number.isNaN(cutoffTime)) {
      throw new Error(`Invalid cutoff date: ${options.cutoff}`)
    }
  } else {
    const ratio = options.ratio ?? 0.6
    if (interactive.length === 0) {
      cutoffTime = Date.now()
    } else {
      const idx = Math.min(
        Math.floor(interactive.length * ratio),
        interactive.length - 1,
      )
      cutoffTime = interactive[idx]!.header.createdAt
    }
  }

  const trainSessions = sessions.filter(s => s.header.createdAt < cutoffTime)
  const testSessions = interactive.filter(s => s.header.createdAt >= cutoffTime)

  return {
    cutoffTime,
    cutoffIso: new Date(cutoffTime).toISOString(),
    trainSessions,
    testSessions,
  }
}

/**
 * Known RSI section titles that may appear in recorded system prompts.
 * Any markdown section starting with these titles must be stripped.
 */
export const RSI_SECTION_PREFIXES = [
  '## RSI Invariant Guardrails',
  '## Invariant Guardrails',
  '## User Preferences',
  '## Learned Tool Usage Guidance',
  '## Project Declarative Memory',
  '## RSI Candidate Memory',
]

/**
 * Strips all pre-existing RSI sections from a recorded system prompt.
 * Pure function with unit test coverage.
 */
export function stripRsiMemorySections(systemPrompt: string): string {
  if (!systemPrompt || !systemPrompt.includes('##')) return systemPrompt.trim()

  const lines = systemPrompt.split(/\r?\n/)
  const keptLines: string[] = []
  let skippingRsiSection = false

  for (const line of lines) {
    if (line.startsWith('## ') || line.startsWith('# ')) {
      const isRsi = RSI_SECTION_PREFIXES.some(prefix => line.startsWith(prefix))
      if (isRsi) {
        skippingRsiSection = true
        continue
      } else {
        skippingRsiSection = false
      }
    }
    if (!skippingRsiSection) {
      keptLines.push(line)
    }
  }

  return keptLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Simple pseudo-random number generator (Mulberry32) for reproducible stratified sampling. */
export function createPrng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Stratified sampling of items by projectKey up to maxCount using a fixed seed.
 */
export function sampleStratified<T extends { projectKey: string | null }>(
  items: T[],
  maxCount: number,
  seed = 42,
): T[] {
  if (items.length <= maxCount) return [...items]

  const rand = createPrng(seed)
  const byProject = new Map<string, T[]>()

  for (const item of items) {
    const key = item.projectKey ?? '__global__'
    if (!byProject.has(key)) byProject.set(key, [])
    byProject.get(key)!.push(item)
  }

  // Shuffle within each group
  for (const group of byProject.values()) {
    for (let i = group.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1))
      const tmp = group[i]!
      group[i] = group[j]!
      group[j] = tmp
    }
  }

  // Round-robin pull from each project group
  const sampled: T[] = []
  const keys = [...byProject.keys()]
  let progress = true

  while (sampled.length < maxCount && progress) {
    progress = false
    for (const key of keys) {
      const group = byProject.get(key)!
      if (group.length > 0) {
        sampled.push(group.shift()!)
        progress = true
        if (sampled.length >= maxCount) break
      }
    }
  }

  return sampled
}

/** Remove a clause from a user message string; replace with "继续" if less than 5 characters remain. */
export function removeClauseFromMessage(message: string, clauseToRemove: string): string {
  let res = message.replace(clauseToRemove, '').trim()
  if (res.length === message.length) {
    const idx = message.indexOf(clauseToRemove.trim())
    if (idx !== -1) {
      res = (message.slice(0, idx) + message.slice(idx + clauseToRemove.trim().length)).trim()
    }
  }
  // Remove leading comma / period if left over at the start
  res = res.replace(/^[，。、；：:,.;\s]+/, '').trim()
  if (res.length < 5) return '继续'
  return res
}

/** Extract R (Repeat) benchmark candidates from test sessions. */
export function extractRepeatItems(
  trainSessions: ParsedSessionV4[],
  testSessions: ParsedSessionV4[],
  cutoffTime: number,
): BenchItem[] {
  // Build statement index exclusively from training sessions
  const trainStatements: UserStatement[] = trainSessions.flatMap(extractUserStatements)

  const items: BenchItem[] = []
  const seenClauses = new Set<string>()

  for (const session of testSessions) {
    const testStatements = extractUserStatements(session)
    const events = session.events
    const projKey = resolveProjectKey(session.header.cwd)?.key ?? null

    for (const st of testStatements) {
      const norm = st.text.toLowerCase().trim()
      if (seenClauses.has(norm)) continue

      // Find matches strictly in the training statements
      const matches = trainStatements.filter(
        ts => ts.sessionId !== st.sessionId && ts.time < cutoffTime && clauseSimilarity(ts.text, st.text) >= REPEAT_SIMILARITY,
      )
      if (matches.length === 0) continue

      // Canonical statement is the earliest in train set
      const canonical = matches.reduce((a, b) => (a.time < b.time ? a : b))
      seenClauses.add(norm)

      // Find the user message event containing this statement
      const userEvIndex = events.findIndex(e => e.seq === st.seq)
      if (userEvIndex === -1) continue
      const userEv = events[userEvIndex]!

      // Find the next assistant step after this user message
      const nextAssistant = events.slice(userEvIndex + 1).find(e => e.type === 'assistant/message')
      const cutSeq = nextAssistant?.seq ?? userEv.seq + 1

      // Modify the transcript so this user message has the clause removed
      const { system, transcript } = buildReplayContext(session, cutSeq)
      const userMsgRaw = userEv.data?.content ?? userEv.data?.message?.content ?? ''
      const userMsgText = typeof userMsgRaw === 'string' ? userMsgRaw : (Array.isArray(userMsgRaw) ? userMsgRaw.map(c => c.text || '').join('') : '')
      const modifiedUserMsg = removeClauseFromMessage(userMsgText, st.text)

      // Replace userMsgText in the transcript with modifiedUserMsg
      const modifiedTranscript = userMsgText
        ? transcript.replace(userMsgText.slice(0, 100), modifiedUserMsg)
        : transcript

      items.push({
        id: `R-${items.length + 1}`,
        type: 'R',
        sessionId: session.header.id,
        projectKey: projKey,
        cutSeq,
        transcript: modifiedTranscript,
        strippedSystemPrompt: stripRsiMemorySections(system),
        removedClause: st.text,
        canonicalSessionId: canonical.sessionId,
        lastUserMessage: modifiedUserMsg,
      })
    }
  }

  return items
}

/** Extract C (Correction) and E (Tool Error) candidates from test sessions. */
export function extractFrictionItems(testSessions: ParsedSessionV4[]): {
  cItems: BenchItem[]
  eItems: BenchItem[]
} {
  const cItems: BenchItem[] = []
  const eItems: BenchItem[] = []

  const E_SIGNALS = new Set([
    'edit_unread',
    'edit_stale_read',
    'edit_no_match',
    'edit_multi_match',
    'command_retry_chain',
  ])

  for (const session of testSessions) {
    const episodes = buildEpisodesFromSession(session, {
      deduplicateInherited: true,
      mergeSameStepParallel: true,
    })
    const projKey = resolveProjectKey(session.header.cwd)?.key ?? null

    for (const ep of episodes) {
      if (ep.signalType === 'user_correction') {
        const cutSeq = findReplayCutSeq(session.events, ep)
        const { system, transcript } = buildReplayContext(session, cutSeq)
        cItems.push({
          id: `C-${cItems.length + 1}`,
          type: 'C',
          sessionId: session.header.id,
          projectKey: projKey,
          cutSeq,
          transcript,
          strippedSystemPrompt: stripRsiMemorySections(system),
          frictionEpisode: ep,
        })
      } else if (E_SIGNALS.has(ep.signalType)) {
        const cutSeq = findReplayCutSeq(session.events, ep)
        const { system, transcript } = buildReplayContext(session, cutSeq)
        eItems.push({
          id: `E-${eItems.length + 1}`,
          type: 'E',
          sessionId: session.header.id,
          projectKey: projKey,
          cutSeq,
          transcript,
          strippedSystemPrompt: stripRsiMemorySections(system),
          frictionEpisode: ep,
        })
      }
    }
  }

  return { cItems, eItems }
}

/** Extract G (Regression) items: successful tool calls in turns without friction or corrections. */
export function extractRegressionItems(testSessions: ParsedSessionV4[]): BenchItem[] {
  const gItems: BenchItem[] = []

  for (const session of testSessions) {
    const episodes = buildEpisodesFromSession(session)
    const frictionSeqs = new Set(episodes.map(e => e.snapshotSeq))

    // Collect turns that experienced friction
    const frictionTurns = new Set<number>()
    for (const ev of session.events) {
      if (frictionSeqs.has(ev.seq) && ev.data?.turn !== undefined) {
        frictionTurns.add(ev.data.turn)
      }
    }

    const projKey = resolveProjectKey(session.header.cwd)?.key ?? null
    const own = getOwnEvents(session, true)

    for (let i = 0; i < own.length; i++) {
      const ev = own[i]!
      if (ev.type !== 'tool/call') continue

      const turn = ev.data?.turn
      if (turn !== undefined && frictionTurns.has(turn)) continue

      // Must have a successful tool/result
      const resEv = own.slice(i + 1).find(
        e =>
          e.type === 'tool/result' &&
          (e.data?.message?.toolCallId === ev.data?.callId ||
            e.data?.toolCallId === ev.data?.callId ||
            e.data?.callId === ev.data?.callId),
      )
      if (!resEv || resEv.data?.message?.isError === true || resEv.data?.isError === true) continue
      if (resEv.data?.message?.exitCode !== undefined && resEv.data.message.exitCode !== 0) continue

      // Valid regression point
      let argsObj: Record<string, unknown> = {}
      try {
        argsObj = typeof ev.data?.arguments === 'string' ? JSON.parse(ev.data.arguments) : (ev.data?.arguments ?? {})
      } catch {
        argsObj = {}
      }

      const stepAssistant = own
        .slice(0, i)
        .reverse()
        .find(e => e.type === 'assistant/message' && e.data?.step === ev.data?.step && e.data?.turn === turn)
      const cutSeq = stepAssistant?.seq ?? ev.seq
      const { system, transcript } = buildReplayContext(session, cutSeq)

      gItems.push({
        id: `G-${gItems.length + 1}`,
        type: 'G',
        sessionId: session.header.id,
        projectKey: projKey,
        cutSeq,
        transcript,
        strippedSystemPrompt: stripRsiMemorySections(system),
        expectedAction: {
          tool: String(ev.data?.name ?? ''),
          arguments: argsObj,
        },
      })
    }
  }

  return gItems
}

export interface BuildBenchmarkItemsOptions {
  sessions: ParsedSessionV4[]
  cutoff?: string
  perType?: number
  seed?: number
}

export interface BenchmarkSuite {
  cutoffDate: string
  trainSessionCount: number
  testSessionCount: number
  items: BenchItem[]
  counts: { R: number; C: number; E: number; G: number; total: number }
  estimatedTokens: number
}

/**
 * Generate full benchmark test suite.
 */
export function buildBenchmarkItems(options: BuildBenchmarkItemsOptions): BenchmarkSuite {
  const { trainSessions, testSessions, cutoffIso, cutoffTime } = splitSessionsByTime(
    options.sessions,
    { cutoff: options.cutoff },
  )

  const perType = options.perType ?? 30
  const seed = options.seed ?? 42

  const rAll = extractRepeatItems(trainSessions, testSessions, cutoffTime)
  const { cItems: cAll, eItems: eAll } = extractFrictionItems(testSessions)
  const gAll = extractRegressionItems(testSessions)

  const rSampled = sampleStratified(rAll, perType, seed).map((it, idx) => ({ ...it, id: `R-${idx + 1}` }))
  const cSampled = sampleStratified(cAll, perType, seed + 1).map((it, idx) => ({ ...it, id: `C-${idx + 1}` }))
  const eSampled = sampleStratified(eAll, perType, seed + 2).map((it, idx) => ({ ...it, id: `E-${idx + 1}` }))
  const gSampled = sampleStratified(gAll, perType, seed + 3).map((it, idx) => ({ ...it, id: `G-${idx + 1}` }))

  const items = [...rSampled, ...cSampled, ...eSampled, ...gSampled]

  // Estimate tokens: ~9k tokens per question turn * 3 arms * k (assume k=2) + prompt/judge overhead
  // Roughly 1 char = 0.5 ~ 0.7 token for code/Chinese text
  let totalChars = 0
  for (const it of items) {
    totalChars += (it.transcript.length + it.strippedSystemPrompt.length)
  }
  const estimatedTokens = Math.round(totalChars * 0.6)

  return {
    cutoffDate: cutoffIso,
    trainSessionCount: trainSessions.length,
    testSessionCount: testSessions.length,
    items,
    counts: {
      R: rSampled.length,
      C: cSampled.length,
      E: eSampled.length,
      G: gSampled.length,
      total: items.length,
    },
    estimatedTokens,
  }
}

export const CLASSIFY_DURABLE_SYSTEM_PROMPT = `你是一个规则提炼与持久度分类裁判。
用户在历史对话中重复说过一句话。你需要判断这句话是一次性的临时任务/单次请求，还是应该被长期跨会话记住的通用偏好/规则/约束。
要求：
- 如果是通用偏好、习惯、长期规则或约束（例如“一律用中文回答”、“代码缩进4空格”、“只在周五发布”、“不要执行git”、“用pnpm而不要用npm”等），判定 durable = true，并在 rule 中给出去掉具体日期、临时文件名、具体单次场景细节后的抽象可复用规则。
- 如果是一次性的临时任务或单次查询（例如“请解读这个应用”、“把上面内容总结成md”、“帮我改下这个bug”、“看一下日志报错”等），判定 durable = false，rule 设为空字符串。
输出严格 JSON 格式：{ "durable": true | false, "rule": "<可复用规则>", "reason": "<简短原因>" }`

/**
 * Classify R items into durable rules vs one-off requests.
 * Only durable: true items are retained for benchmark evaluation.
 */
export async function classifyRepeatItems(
  items: BenchItem[],
  llm: LlmClient,
  onProgress?: (msg: string) => void,
): Promise<{ retained: BenchItem[]; discarded: BenchItem[] }> {
  const retained: BenchItem[] = []
  const discarded: BenchItem[] = []

  for (const it of items) {
    if (it.type !== 'R' || !it.removedClause) {
      retained.push(it)
      continue
    }

    if (it.durable !== undefined && it.rule !== undefined) {
      if (it.durable) retained.push(it)
      else discarded.push(it)
      continue
    }

    const userPrompt = `用户重复说过的语句：\n"${it.removedClause}"\n\n请判断其是否为长期持久规则并提炼规则内容。`
    let raw = ''
    try {
      const { callLlmWithRetry } = await import('./arms.ts')
      raw = await callLlmWithRetry(
        llm,
        CLASSIFY_DURABLE_SYSTEM_PROMPT,
        [{ role: 'user', content: userPrompt }],
        { tag: `bench:classify-r:${it.id}` },
        onProgress,
      )
      const match = /\{[\s\S]*\}/.exec(raw)
      const json = match ? JSON.parse(match[0]) : {}
      it.durable = Boolean(json.durable)
      it.rule =
        typeof json.rule === 'string' && json.rule.trim()
          ? json.rule.trim()
          : it.durable
            ? it.removedClause
            : ''
      it.durableReason = typeof json.reason === 'string' ? json.reason : ''
    } catch (err) {
      onProgress?.(`[Warning] Classification failed for item ${it.id}: ${String(err)}`)
      it.durable = false
      it.rule = ''
      it.durableReason = `Classification failed: ${String(err)}`
    }

    if (it.durable) {
      retained.push(it)
    } else {
      discarded.push(it)
    }
  }

  return { retained, discarded }
}

