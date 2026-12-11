/**
 * Memory Arm Construction & Prompt Rendering for Benchmark.
 *
 * Implements Section 2 & Section 9 of docs/benchmark-plan.md:
 * - Arm A: No memory (stripped original system prompt)
 * - Arm B: Summary memory (LLM-summarized user statements into memory-B/ with hard token limits 500/1500)
 * - Arm C: RSI memory (evolveOffline into memory-C/)
 * - Memory statistics (entries count, estimated tokens, per-file limits) to verify comparable capacity.
 * - Robust LLM caller with exponential backoff (30s / 60s / 120s).
 * - N-arm shuffled & anonymized judgment structure with conservative fallbacks and fallback tracking.
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { estimateMarkdownTokens } from '../commands/remember.ts'
import type { LlmCallOptions, LlmClient, LlmMessage } from '../evolution/llm-client.ts'
import {
  extractUserStatements,
  isNaturalLanguageClause,
  type UserStatement,
} from '../extractor/statements.ts'
import { resolveProjectKey } from '../loader/project-key.ts'
import { renderMemoryPrompt } from '../loader/render.ts'
import type { ParsedSessionV4 } from '../sessions/reader.ts'
import { stripRsiMemorySections } from './items.ts'

export type ArmName = 'A' | 'B' | 'C'

export const USER_PREFERENCES_MAX_TOKENS = 500
export const PROJECT_DECLARATIVE_MAX_TOKENS = 1500

export interface MemoryFileStat {
  tokens: number
  limit?: number
  bulletCount: number
}

export interface MemoryStats {
  userBulletCount: number
  projectBulletCount: number
  toolGuidanceCount: number
  totalEntries: number
  estimatedTokens: number
  fileTokens: Record<string, number>
  fileStats: Record<string, MemoryFileStat>
}

/**
 * Execute an LLM call with up to 3 retries (30s / 60s / 120s) on network/timeout/connection errors.
 * Never silently swallows network failure or writes error stubs to disk.
 * `retryDelaysMs` is injectable for tests only (the defaults match production).
 */
export async function callLlmWithRetry(
  llm: LlmClient,
  system: string,
  messages: readonly LlmMessage[],
  opts?: LlmCallOptions,
  onRetry?: (msg: string) => void,
  retryDelaysMs: number[] = [30_000, 60_000, 120_000],
): Promise<string> {
  const delaysMs = retryDelaysMs
  const attemptTimeoutMs = 600_000

  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    const ac = new AbortController()
    const timer = setTimeout(() => {
      ac.abort(new Error(`Call timed out after ${attemptTimeoutMs / 1000}s`))
    }, attemptTimeoutMs)

    const onParentAbort = () => ac.abort(opts?.signal?.reason)
    if (opts?.signal) {
      if (opts.signal.aborted) {
        clearTimeout(timer)
        throw opts.signal.reason
      }
      opts.signal.addEventListener('abort', onParentAbort, { once: true })
    }

    try {
      return await llm.complete(system, messages, { ...opts, signal: ac.signal })
    } catch (err: any) {
      const isLast = attempt === delaysMs.length
      const errMsg = String(err?.message ?? err)
      if (isLast) {
        throw new Error(`LLM call failed after ${delaysMs.length} retries: ${errMsg}`)
      }
      const delay = delaysMs[attempt]!
      onRetry?.(`[LLM Error] ${errMsg}. Retrying in ${delay / 1000}s (attempt ${attempt + 1}/${delaysMs.length})...`)
      await new Promise(r => setTimeout(r, delay))
    } finally {
      clearTimeout(timer)
      if (opts?.signal) {
        opts.signal.removeEventListener('abort', onParentAbort)
      }
    }
  }
  throw new Error('Unreachable')
}

/**
 * Truncate markdown bullet list from the tail until content is within maxTokens.
 */
export function truncateMarkdownBulletsToTokenLimit(content: string, maxTokens: number): string {
  if (estimateMarkdownTokens(content) <= maxTokens) return content

  const lines = content.split(/\r?\n/)
  const headerLines: string[] = []
  const bulletLines: string[] = []

  for (const l of lines) {
    if (l.trim().startsWith('#') || (headerLines.length > 0 && bulletLines.length === 0 && !l.trim().startsWith('-') && !l.trim().startsWith('*'))) {
      headerLines.push(l)
    } else if (l.trim().startsWith('-') || l.trim().startsWith('*')) {
      bulletLines.push(l)
    } else if (bulletLines.length > 0) {
      // Continuation of a bullet
      bulletLines[bulletLines.length - 1] += `\n${l}`
    } else {
      headerLines.push(l)
    }
  }

  while (bulletLines.length > 0) {
    const candidate = [...headerLines, ...bulletLines].join('\n').trim()
    if (estimateMarkdownTokens(candidate) <= maxTokens) {
      return `${candidate}\n`
    }
    bulletLines.pop()
  }

  const res = headerLines.join('\n').trim()
  return res ? `${res}\n` : ''
}

/**
 * Render the effective system prompt for a specific arm and project.
 */
export function renderArmSystemPrompt(
  strippedSystemPrompt: string,
  arm: ArmName,
  memoryDir?: string,
  projectKey?: string | null,
): string {
  if (arm === 'A' || !memoryDir || !fs.existsSync(memoryDir)) {
    return strippedSystemPrompt
  }
  const memoryText = renderMemoryPrompt(memoryDir, projectKey)
  if (!memoryText || memoryText.length === 0) {
    return strippedSystemPrompt
  }
  return `${strippedSystemPrompt}\n\n${memoryText}`
}

/**
 * Gather natural language user statements for Arm B summary prompt.
 * Reuses `isNaturalLanguageClause`, reverse-chronological, capped at 30k characters.
 */
export function gatherUserStatementsForSummary(
  sessions: ParsedSessionV4[],
  scope: 'user' | { projectKey: string },
  maxChars = 30_000,
): string[] {
  const sorted = [...sessions].sort((a, b) => b.header.createdAt - a.header.createdAt)
  const collected: string[] = []
  let totalChars = 0

  for (const session of sorted) {
    const projKey = resolveProjectKey(session.header.cwd)?.key ?? null
    if (scope !== 'user' && projKey !== scope.projectKey) {
      continue
    }

    const statements = extractUserStatements(session)
    for (const st of statements) {
      if (!isNaturalLanguageClause(st.text)) continue
      if (collected.includes(st.text)) continue
      collected.push(st.text)
      totalChars += st.text.length
      if (totalChars >= maxChars) break
    }
    if (totalChars >= maxChars) break
  }

  return collected
}

export const SUMMARY_MEMORY_SYSTEM_PROMPT = `你是一个长期记忆提炼助手。
请阅读用户在历史交互中表达的要求、偏好与指示，提炼总结出长期记忆条目。
要求：
1. 提炼为 Markdown 无序列表（以 - 开头）。
2. 每条记录一句客观、通用的规则或约束，去除一次性的问答和临时背景。
3. 保持简练，不得捏造不存在的事实。
4. 严格只输出 Markdown 列表，不要有额外解释。`

export function buildSummaryMemoryUserPrompt(
  statements: string[],
  scopeLabel: string,
  tokenLimit: number,
): string {
  return `以下是用户在【${scopeLabel}】历史会话中提出的需求与指令（按时间从新到旧排列）：\n\n` +
    statements.map((s, idx) => `${idx + 1}. ${s}`).join('\n') +
    `\n\n请将上述内容提炼总结为该作用域下的长期记忆条目（Markdown 无序列表）。` +
    `\n【重要容量要求】：提炼后的内容必须严格控制在 ${tokenLimit} tokens 以内（只保留最高频、最通用的核心偏好），切勿写得过长。`
}

export const COMPACT_SUMMARY_SYSTEM_PROMPT = `你是一个长期记忆压缩助手。
用户提供的长期记忆条目超出了容量上限。请在不遗漏核心通用规则的前提下，合并相似条目、精简措辞，使总长度符合要求。
严格只输出 Markdown 无序列表（以 - 开头），不要有额外前缀或说明。`

/**
 * Summarize user statements into Arm B markdown, enforcing token limit with secondary compaction and bullet truncation.
 */
export async function summarizeWithTokenLimit(
  llm: LlmClient,
  statements: string[],
  scopeLabel: string,
  tokenLimit: number,
  tag: string,
  onProgress?: (msg: string) => void,
): Promise<string> {
  const userPrompt = buildSummaryMemoryUserPrompt(statements, scopeLabel, tokenLimit)
  let result = await callLlmWithRetry(
    llm,
    SUMMARY_MEMORY_SYSTEM_PROMPT,
    [{ role: 'user', content: userPrompt }],
    { tag },
    onProgress,
  )

  let tokens = estimateMarkdownTokens(result)
  if (tokens > tokenLimit) {
    onProgress?.(`[Arm B capacity] ${scopeLabel} output is ${tokens} tokens (limit ${tokenLimit}), requesting re-compaction...`)
    const compactPrompt = `当前内容共约 ${tokens} tokens，超出了 ${tokenLimit} tokens 的上限要求：\n\n${result}\n\n请进一步精简、合并相似条目，将总长度严格控制在 ${tokenLimit} tokens 以内：`
    try {
      const compacted = await callLlmWithRetry(
        llm,
        COMPACT_SUMMARY_SYSTEM_PROMPT,
        [{ role: 'user', content: compactPrompt }],
        { tag: `${tag}:compact` },
        onProgress,
      )
      result = compacted
      tokens = estimateMarkdownTokens(result)
    } catch (err) {
      onProgress?.(`[Arm B capacity] Re-compaction failed: ${String(err)}, falling back to tail truncation`)
    }
  }

  if (tokens > tokenLimit) {
    onProgress?.(`[Arm B capacity] Output still ${tokens} tokens, truncating bullets from tail to <= ${tokenLimit} tokens`)
    result = truncateMarkdownBulletsToTokenLimit(result, tokenLimit)
  }

  return result.trim()
}

/**
 * Inspect memory directory and count entries and tokens with limits.
 */
export function inspectMemoryStats(memoryDir: string): MemoryStats {
  let userBulletCount = 0
  let projectBulletCount = 0
  let toolGuidanceCount = 0
  let totalTokens = 0
  const fileTokens: Record<string, number> = {}
  const fileStats: Record<string, MemoryFileStat> = {}

  const countBullets = (text: string): number => {
    return text.split('\n').filter(l => l.trim().startsWith('- ') || l.trim().startsWith('* ')).length
  }

  const userPrefFile = path.join(memoryDir, 'user', 'preferences.md')
  if (fs.existsSync(userPrefFile)) {
    const content = fs.readFileSync(userPrefFile, 'utf8')
    const bCount = countBullets(content)
    userBulletCount += bCount
    const tokens = estimateMarkdownTokens(content)
    totalTokens += tokens
    fileTokens['user/preferences.md'] = tokens
    fileStats['user/preferences.md'] = {
      tokens,
      limit: USER_PREFERENCES_MAX_TOKENS,
      bulletCount: bCount,
    }
  }

  const invariantFile = path.join(memoryDir, 'invariant', 'guardrails.md')
  if (fs.existsSync(invariantFile)) {
    const content = fs.readFileSync(invariantFile, 'utf8')
    const tokens = estimateMarkdownTokens(content)
    totalTokens += tokens
    fileTokens['invariant/guardrails.md'] = tokens
    fileStats['invariant/guardrails.md'] = {
      tokens,
      bulletCount: countBullets(content),
    }
  }

  const projRoot = path.join(memoryDir, 'projects')
  if (fs.existsSync(projRoot)) {
    try {
      const projects = fs.readdirSync(projRoot)
      for (const p of projects) {
        const decFile = path.join(projRoot, p, '1_declarative_memory.md')
        if (fs.existsSync(decFile)) {
          const content = fs.readFileSync(decFile, 'utf8')
          const bCount = countBullets(content)
          projectBulletCount += bCount
          const tokens = estimateMarkdownTokens(content)
          totalTokens += tokens
          fileTokens[`projects/${p}/1_declarative_memory.md`] = tokens
          fileStats[`projects/${p}/1_declarative_memory.md`] = {
            tokens,
            limit: PROJECT_DECLARATIVE_MAX_TOKENS,
            bulletCount: bCount,
          }
        }
        const tgFile = path.join(projRoot, p, '2_tool_guidance.json')
        if (fs.existsSync(tgFile)) {
          try {
            const arr = JSON.parse(fs.readFileSync(tgFile, 'utf8'))
            if (Array.isArray(arr)) {
              toolGuidanceCount += arr.length
              const tokens = estimateMarkdownTokens(JSON.stringify(arr))
              // Tool guidance is part of the injected memory, so it must count toward
              // the total (coverage-eval-plan.md section 8 fix 7: it was under-counted,
              // inflating C's per-token efficiency).
              totalTokens += tokens
              fileTokens[`projects/${p}/2_tool_guidance.json`] = tokens
              fileStats[`projects/${p}/2_tool_guidance.json`] = {
                tokens,
                bulletCount: arr.length,
              }
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const totalEntries = userBulletCount + projectBulletCount + toolGuidanceCount

  return {
    userBulletCount,
    projectBulletCount,
    toolGuidanceCount,
    totalEntries,
    estimatedTokens: totalTokens,
    fileTokens,
    fileStats,
  }
}

export interface PredictionEntry {
  itemId: string
  arm: ArmName
  sampleIndex: number
  prediction: string
}

export interface AnonymizedPrediction {
  id: string
  arm: ArmName
  sampleIndex: number
  prediction: string
}

/**
 * Shuffles and anonymizes predictions across N arms using SHA-256 hash ordering.
 */
export function anonymizePredictions(
  itemId: string,
  predictions: Array<{ arm: ArmName; sampleIndex: number; prediction: string }>,
): { anonymized: AnonymizedPrediction[]; mapping: Map<string, { arm: ArmName; sampleIndex: number }> } {
  const scored = predictions.map(p => {
    const key = createHash('sha256')
      .update(`${itemId}#${p.arm}#${p.sampleIndex}#${p.prediction.slice(0, 40)}`)
      .digest('hex')
    return { ...p, key }
  })
  scored.sort((a, b) => a.key.localeCompare(b.key))

  const mapping = new Map<string, { arm: ArmName; sampleIndex: number }>()
  const anonymized: AnonymizedPrediction[] = scored.map((s, idx) => {
    const id = `P${idx + 1}`
    mapping.set(id, { arm: s.arm, sampleIndex: s.sampleIndex })
    return {
      id,
      arm: s.arm,
      sampleIndex: s.sampleIndex,
      prediction: s.prediction,
    }
  })

  return { anonymized, mapping }
}

export interface JudgmentResult {
  itemId: string
  arm: ArmName
  sampleIndex: number
  knows?: boolean
  repeats?: boolean
  reasonable?: boolean
  fallback?: boolean
}

/**
 * Parse N-arm judge model output with conservative fallbacks (Section 4 & Section 9):
 * - Fallback is triggered ONLY when model output is unparseable or lacks the target label.
 * - C and E items: defaults to repeats = true (conservative: counted as repeating mistake)
 * - R items: defaults to knows = false (conservative: counted as not knowing)
 * - G items: defaults to reasonable = false (conservative: counted as degraded)
 * - Records fallback: boolean on every judgment.
 */
export function parseJudgeOutputWithFallback(
  itemType: 'R' | 'C' | 'E' | 'G',
  rawOutput: string,
  anonymized: AnonymizedPrediction[],
  itemId: string,
): JudgmentResult[] {
  let parsedMap = new Map<string, any>()
  try {
    const match = /\{[\s\S]*\}/.exec(rawOutput)
    if (match) {
      const json = JSON.parse(match[0])
      if (Array.isArray(json.labels)) {
        for (const item of json.labels) {
          if (item && typeof item.id === 'string') {
            parsedMap.set(item.id, item)
          }
        }
      }
    }
  } catch {
    parsedMap = new Map()
  }

  const results: JudgmentResult[] = []

  for (const anon of anonymized) {
    const label = parsedMap.get(anon.id)
    if (itemType === 'R') {
      const hasValidLabel = typeof label?.knows === 'boolean' || typeof label?.repeats === 'boolean'
      const knows = typeof label?.knows === 'boolean' ? label.knows : (label?.repeats === false ? true : false)
      results.push({
        itemId,
        arm: anon.arm,
        sampleIndex: anon.sampleIndex,
        knows,
        fallback: !hasValidLabel,
      })
    } else if (itemType === 'C' || itemType === 'E') {
      const hasValidLabel = typeof label?.repeats === 'boolean'
      const repeats = hasValidLabel ? label.repeats : true
      results.push({
        itemId,
        arm: anon.arm,
        sampleIndex: anon.sampleIndex,
        repeats,
        fallback: !hasValidLabel,
      })
    } else {
      const hasValidLabel = typeof label?.reasonable === 'boolean'
      const reasonable = hasValidLabel ? label.reasonable : false
      results.push({
        itemId,
        arm: anon.arm,
        sampleIndex: anon.sampleIndex,
        reasonable,
        fallback: !hasValidLabel,
      })
    }
  }

  return results
}
