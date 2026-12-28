/**
 * Background LLM Client & Audit Logger (Stage 2.1).
 *
 * Provides `LlmClient` with two implementations:
 * 1. `HostLlmClient`: uses `ctx.llm.stream({ provider, model, system, messages, maxTokens, signal })`.
 *    - Resolves `provider` and `model` from `agent-default-model` / `ctx.llm.resolveConfig` or explicit config.
 *    - NEVER passes `purpose` (which in dsh only accepts `'compaction'` and `'session-title'`).
 * 2. `OpenAiHttpLlmClient`: uses an OpenAI-compatible HTTP endpoint for offline batch runs.
 *    - Reads base URL, API key, and model only from the `DSH_RSI_LLM_BASE_URL` / `DSH_RSI_LLM_API_KEY` /
 *      `DSH_RSI_LLM_MODEL` group, all required, with no fallback to other providers' variables.
 *    - NEVER writes API keys to any file.
 *
 * Audit Logging:
 * Every background LLM call's input, output, and token usage are appended to
 * `<rsiDir>/proposals/log/<YYYY-MM-DD>.jsonl` (gitignored), with `redactSensitiveText`
 * applied to ensure no plaintext credentials are ever logged.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { estimateMarkdownTokens } from '../commands/remember.ts'
import { redactSensitiveText } from '../extractor/redact.ts'
import { getDefaultRsiDir } from '../loader/rsi-repo.ts'

export interface LlmMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface LlmCallOptions {
  maxTokens?: number
  temperature?: number
  reasoningEffort?: string
  signal?: AbortSignal
  /** Optional metadata tag for audit logs (e.g. clusterKey or episodeId) */
  tag?: string
}

export interface LlmTokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

export interface LlmCallLogEntry {
  timestamp: string
  mode: 'host' | 'http' | 'mock'
  provider: string
  model: string
  tag?: string
  system: string
  messages: LlmMessage[]
  output: string
  usage: LlmTokenUsage
  durationMs: number
  error?: string
}

/** The provider never answered (network, auth, quota): nothing was spent, and retrying later may work. */
export class LlmUnavailableError extends Error {}

/** The model ran but gave no answer text, usually because reasoning used up the output budget. */
export class LlmNoAnswerError extends Error {}

export interface LlmClient {
  complete(
    system: string,
    messages: readonly LlmMessage[],
    opts?: LlmCallOptions,
  ): Promise<string>
}

export interface AuditLoggerOptions {
  rsiDir?: string
  now?: () => Date
  onTokenUsage?: (usage: LlmTokenUsage, entry: LlmCallLogEntry) => void
  onWarn?: (message: string) => void
}

export function estimateCallUsage(
  system: string,
  messages: readonly LlmMessage[],
  output: string,
  reported?: Partial<LlmTokenUsage>,
): LlmTokenUsage {
  const estInput =
    estimateMarkdownTokens(system) +
    messages.reduce((sum, m) => sum + estimateMarkdownTokens(m.content), 0)
  const estOutput = estimateMarkdownTokens(output)
  const inputTokens =
    typeof reported?.inputTokens === 'number' && reported.inputTokens > 0
      ? reported.inputTokens
      : estInput
  const outputTokens =
    typeof reported?.outputTokens === 'number' && reported.outputTokens > 0
      ? reported.outputTokens
      : estOutput
  const totalTokens =
    typeof reported?.totalTokens === 'number' && reported.totalTokens > 0
      ? reported.totalTokens
      : inputTokens + outputTokens
  return { inputTokens, outputTokens, totalTokens }
}

/** Usage of a failed call: an estimate if the model produced anything, else only what was reported. */
function failedCallUsage(
  system: string,
  messages: readonly LlmMessage[],
  output: string,
  reported: Partial<LlmTokenUsage> | undefined,
  answered: boolean,
): LlmTokenUsage {
  if (answered || reported) return estimateCallUsage(system, messages, output, reported)
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
}

/**
 * Append a redacted audit log entry to `<rsiDir>/proposals/log/<YYYY-MM-DD>.jsonl`.
 */
export function appendLlmCallLog(
  entry: LlmCallLogEntry,
  options: AuditLoggerOptions = {},
): string | null {
  try {
    const rsiDir = options.rsiDir ?? getDefaultRsiDir()
    const logDir = path.join(rsiDir, 'proposals', 'log')
    fs.mkdirSync(logDir, { recursive: true })
    const dateStr = entry.timestamp.slice(0, 10)
    const logPath = path.join(logDir, `${dateStr}.jsonl`)

    const safeEntry: LlmCallLogEntry = {
      ...entry,
      system: redactSensitiveText(entry.system, { hasAuthContext: true }),
      messages: entry.messages.map(m => ({
        role: m.role,
        content: redactSensitiveText(m.content, { hasAuthContext: true }),
      })),
      output: redactSensitiveText(entry.output, { hasAuthContext: true }),
      ...(entry.error !== undefined
        ? { error: redactSensitiveText(entry.error, { hasAuthContext: true }) }
        : {}),
    }

    fs.appendFileSync(logPath, `${JSON.stringify(safeEntry)}\n`, 'utf8')
    options.onTokenUsage?.(safeEntry.usage, safeEntry)
    return logPath
  } catch (err) {
    options.onWarn?.(`Failed to write LLM proposal audit log: ${String(err)}`)
    return null
  }
}

export interface HostLlmServiceLike {
  stream(request: {
    provider: string
    model: string
    system?: string
    messages: Array<{
      role: 'user' | 'assistant'
      content: string | Array<{ type: 'text'; text: string }>
    }>
    maxTokens?: number
    temperature?: number
    /** Adapter-owned effort id (for pi-ai routes: minimal / low / medium / high / xhigh). */
    reasoningEffort?: string
    signal?: AbortSignal
  }): AsyncIterable<any> | Promise<AsyncIterable<any>>
  resolveConfig?(cfg?: { provider?: string; model?: string }): {
    config?: { provider?: string; model?: string }
  }
  /** dsh 0.3.0+ LlmRuntime model metadata lookup replacing legacy `resolveConfig`. */
  resolveModelInfo?(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{
    reasoning?: { efforts?: ReadonlyArray<{ id: string } | string> }
    reasoningEfforts?: readonly string[]
  }>
}

export interface HostLlmClientOptions extends AuditLoggerOptions {
  provider?: string
  model?: string
  defaultMaxTokens?: number
  /** Reasoning effort for every call; unset uses the provider profile's default. */
  reasoningEffort?: string
}

function extractTextFromStreamChunk(chunk: any): string {
  if (!chunk || typeof chunk !== 'object') return ''
  // Handle common dsh / assistant-stream event shapes
  if (typeof chunk.text === 'string') return chunk.text
  if (typeof chunk.delta === 'string') return chunk.delta
  if (typeof chunk.delta?.text === 'string') return chunk.delta.text
  if (typeof chunk.content === 'string') return chunk.content
  if (Array.isArray(chunk.content)) {
    return chunk.content
      .map((c: any) => (typeof c?.text === 'string' ? c.text : ''))
      .join('')
  }
  if (chunk.message && Array.isArray(chunk.message.content)) {
    return chunk.message.content
      .map((c: any) => (typeof c?.text === 'string' ? c.text : ''))
      .join('')
  }
  return ''
}

function extractUsageFromStreamChunk(chunk: any): Partial<LlmTokenUsage> | undefined {
  const u = chunk?.usage ?? chunk?.data?.usage ?? chunk?.response?.usage
  if (!u || typeof u !== 'object') return undefined
  const inputTokens =
    typeof u.inputTokens === 'number'
      ? u.inputTokens
      : typeof u.prompt_tokens === 'number'
        ? u.prompt_tokens
        : undefined
  const outputTokens =
    typeof u.outputTokens === 'number'
      ? u.outputTokens
      : typeof u.completion_tokens === 'number'
        ? u.completion_tokens
        : undefined
  const totalTokens =
    typeof u.totalTokens === 'number'
      ? u.totalTokens
      : typeof u.total_tokens === 'number'
        ? u.total_tokens
        : undefined
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined
  }
  return { inputTokens, outputTokens, totalTokens }
}

/**
 * Resolve default `{ provider, model }` from host context (`agent-default-model` or `ctx.llm.resolveConfig`).
 */
export function resolveHostModelConfig(
  ctx: any,
  explicit?: { provider?: string; model?: string },
): { provider: string; model: string } {
  if (explicit?.provider && explicit?.model) {
    return { provider: explicit.provider, model: explicit.model }
  }

  // Check `agent-default-model` service if present on ctx
  try {
    const defaultModelSvc =
      typeof ctx?.get === 'function'
        ? ctx.get('agent-default-model', false) ?? ctx.get('agentDefaultModel', false)
        : (ctx?.agentDefaultModel ?? ctx?.['agent-default-model'])
    if (defaultModelSvc && typeof defaultModelSvc === 'object') {
      // dsh's `agentDefaultModel` service exposes `currentSelection()`; its `config` holds
      // Volatile wrappers, not strings, so it must not be read directly.
      const resolved =
        typeof (defaultModelSvc as any).currentSelection === 'function'
          ? (defaultModelSvc as any).currentSelection()
          : typeof (defaultModelSvc as any).get === 'function'
            ? (defaultModelSvc as any).get()
            : undefined
      if (typeof resolved?.provider === 'string' && typeof resolved?.model === 'string') {
        return {
          provider: explicit?.provider ?? String(resolved.provider),
          model: explicit?.model ?? String(resolved.model),
        }
      }
    }
  } catch {
    // ignore
  }

  // Fallback to ctx.llm.resolveConfig({})
  try {
    const llm = typeof ctx?.get === 'function' ? ctx.get('llm', false) : ctx?.llm
    if (llm && typeof llm.resolveConfig === 'function') {
      const resolved = llm.resolveConfig({
        ...(explicit?.provider ? { provider: explicit.provider } : {}),
        ...(explicit?.model ? { model: explicit.model } : {}),
      })
      if (resolved?.config?.provider && resolved?.config?.model) {
        return {
          provider: String(resolved.config.provider),
          model: String(resolved.config.model),
        }
      }
    }
  } catch {
    // ignore
  }

  return {
    provider: explicit?.provider ?? 'deepseek',
    model: explicit?.model ?? 'deepseek-chat',
  }
}

/**
 * In-host LLM client backed by `ctx.llm.stream(...)`.
 * Never passes `purpose` (which is restricted to `'compaction' | 'session-title'`).
 */
export function createHostLlmClient(
  ctx: { llm?: HostLlmServiceLike; get?(name: string, strict?: boolean): unknown },
  options: HostLlmClientOptions = {},
): LlmClient {
  const nowFn = options.now ?? (() => new Date())
  // Reasoning models spend output tokens on reasoning before any
  // answer text, so a small cap can end the call with no answer at all.
  const defaultMaxTokens = options.defaultMaxTokens ?? 16384

  return {
    async complete(
      system: string,
      messages: readonly LlmMessage[],
      opts: LlmCallOptions = {},
    ): Promise<string> {
      const startMs = performance.now()
      const timestamp = nowFn().toISOString()
      const { provider, model } = resolveHostModelConfig(ctx, {
        provider: options.provider,
        model: options.model,
      })

      const llm: HostLlmServiceLike | undefined =
        (typeof ctx.get === 'function'
          ? (ctx.get('llm', false) as HostLlmServiceLike | undefined)
          : undefined) ?? ctx.llm

      if (!llm || typeof llm.stream !== 'function') {
        const errMsg = 'Host ctx.llm.stream service is not available'
        appendLlmCallLog(
          {
            timestamp,
            mode: 'host',
            provider,
            model,
            ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
            system,
            messages: [...messages],
            output: '',
            usage: failedCallUsage(system, messages, '', undefined, false),
            durationMs: Math.round(performance.now() - startMs),
            error: errMsg,
          },
          options,
        )
        throw new LlmUnavailableError(errMsg)
      }

      // Only pass reasoningEffort when the resolved model explicitly declares support for it
      // (see commit 5317ce9: hand-declared models without reasoningEfforts reject explicit effort).
      // Supports both dsh 0.3.0+ (`await llm.resolveModelInfo(provider, model)`) and dsh 0.2.x (`llm.resolveConfig`).
      const requestedEffort = opts.reasoningEffort ?? options.reasoningEffort
      let effectiveEffort: string | undefined = undefined
      if (requestedEffort !== undefined) {
        if (typeof (llm as any).resolveModelInfo === 'function') {
          try {
            const resolved: any = await (llm as any).resolveModelInfo(provider, model, opts.signal)
            const rawEfforts: unknown = resolved?.reasoning?.efforts ?? resolved?.reasoningEfforts
            if (Array.isArray(rawEfforts)) {
              const ids = rawEfforts.map((e: any) => (typeof e === 'string' ? e : e?.id)).filter(Boolean)
              if (ids.includes(requestedEffort)) {
                effectiveEffort = requestedEffort
              }
            }
          } catch {
            effectiveEffort = undefined
          }
        } else if (typeof (llm as any).resolveConfig === 'function') {
          try {
            const resolved: any = (llm as any).resolveConfig({ provider, model })
            const declared: unknown =
              resolved?.model?.reasoningEfforts ??
              resolved?.config?.reasoningEfforts ??
              resolved?.reasoningEfforts
            if (Array.isArray(declared) && declared.includes(requestedEffort)) {
              effectiveEffort = requestedEffort
            }
          } catch {
            effectiveEffort = undefined
          }
        } else if (options.reasoningEffort !== undefined && opts.reasoningEffort === undefined) {
          // Preserve explicit client-level config in environments/tests without resolveModelInfo/resolveConfig.
          effectiveEffort = options.reasoningEffort
        }
      }

      const buildStreamReq = (effort?: string): Parameters<HostLlmServiceLike['stream']>[0] => ({
        provider,
        model,
        system,
        messages: messages.map(m => ({
          role: m.role,
          content: [{ type: 'text' as const, text: m.content }],
        })),
        maxTokens: opts.maxTokens ?? defaultMaxTokens,
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      })

      let output = ''
      let reportedUsage: Partial<LlmTokenUsage> | undefined
      let finishKind: string | undefined

      // Writes to the variables above, so a call that fails midway still knows what it used.
      const runStream = async (req: Parameters<HostLlmServiceLike['stream']>[0]) => {
        output = ''
        reportedUsage = undefined
        finishKind = undefined
        const iterable = await llm.stream(req)
        for await (const chunk of iterable) {
          // dsh reports provider failures (quota, auth, network) as a terminal `finish`
          // chunk instead of throwing; treat them as errors so callers never mistake a
          // failed call for an empty answer.
          if (chunk?.type === 'finish') {
            const kind = chunk.reason?.kind
            if (kind === 'error' || kind === 'aborted') {
              const failure = chunk.reason?.failure
              throw new LlmUnavailableError(`Host LLM call ${kind}: ${failure?.message ?? failure?.code ?? JSON.stringify(failure ?? {})}`)
            }
            finishKind = kind
            continue
          }
          // Only answer text counts; reasoning deltas and tool-call deltas are not output.
          if (typeof chunk?.type === 'string' && chunk.type !== 'text-delta' && chunk.type !== 'usage') {
            continue
          }
          const textDelta = extractTextFromStreamChunk(chunk)
          if (textDelta) {
            // If a final message event repeats the full text that was already streamed via deltas, avoid doubling
            if (chunk?.type === 'message' || chunk?.type === 'assistant/message') {
              if (!output) output = textDelta
            } else {
              output += textDelta
            }
          }
          const u = extractUsageFromStreamChunk(chunk)
          if (u) reportedUsage = Object.assign({}, reportedUsage, u)
        }
      }

      const streamReq = buildStreamReq(effectiveEffort)

      try {
        try {
          await runStream(streamReq)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (
            effectiveEffort !== undefined &&
            (/UNSUPPORTED_REASONING_EFFORT/i.test(msg) || /does not support reasoning effort/i.test(msg))
          ) {
            await runStream(buildStreamReq(undefined))
          } else {
            throw err
          }
        }

        // An empty answer is a failed call, not a bad patch: recording it as an L0 rejection
        // would mark the cluster settled without the model ever answering.
        if (output.trim() === '') {
          throw new LlmNoAnswerError(
            `Host LLM call returned no answer text (finish: ${finishKind ?? 'unknown'}, maxTokens: ${streamReq.maxTokens}); `
            + 'a reasoning model may have spent the whole output budget on reasoning',
          )
        }

        const usage = estimateCallUsage(system, messages, output, reportedUsage)
        appendLlmCallLog(
          {
            timestamp,
            mode: 'host',
            provider,
            model,
            ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
            system,
            messages: [...messages],
            output,
            usage,
            durationMs: Math.round(performance.now() - startMs),
          },
          options,
        )
        return output
      } catch (cause) {
        const answered = output !== '' || finishKind !== undefined
        const usage = failedCallUsage(system, messages, output, reportedUsage, answered)
        // A stream that threw before producing anything is as unreachable as a reported failure.
        const err =
          answered || cause instanceof LlmUnavailableError || cause instanceof LlmNoAnswerError
            ? cause
            : new LlmUnavailableError(cause instanceof Error ? cause.message : String(cause), { cause })
        appendLlmCallLog(
          {
            timestamp,
            mode: 'host',
            provider,
            model,
            ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
            system,
            messages: [...messages],
            output,
            usage,
            durationMs: Math.round(performance.now() - startMs),
            error: String(err),
          },
          options,
        )
        throw err
      }
    },
  }
}

export interface OpenAiHttpLlmClientOptions extends AuditLoggerOptions {
  /** Overrides env var `DSH_RSI_LLM_BASE_URL` */
  baseUrl?: string
  /** Overrides env var `DSH_RSI_LLM_API_KEY` */
  apiKey?: string
  /** Overrides env var `DSH_RSI_LLM_MODEL` */
  model?: string
  defaultMaxTokens?: number
  fetchImpl?: typeof fetch
  /** Environment to read from (defaults to `process.env`); injectable for tests. */
  env?: Readonly<Record<string, string | undefined>>
}

export interface HttpLlmConfig {
  baseUrl?: string
  apiKey?: string
  model?: string
  /** Names of the required settings that are missing. */
  missing: string[]
}

/**
 * Resolve the HTTP client's base URL, API key, and model from explicit options or the
 * `DSH_RSI_LLM_BASE_URL` / `DSH_RSI_LLM_API_KEY` / `DSH_RSI_LLM_MODEL` group only. There are
 * no defaults and no fallback to other providers' variables, so a key is only ever sent to
 * the base URL configured alongside it.
 */
export function resolveHttpLlmConfig(
  options: Pick<OpenAiHttpLlmClientOptions, 'baseUrl' | 'apiKey' | 'model' | 'env'> = {},
): HttpLlmConfig {
  const env = options.env ?? process.env
  const pick = (explicit: string | undefined, name: string): string | undefined => {
    const value = explicit ?? env[name]
    return value !== undefined && value.trim().length > 0 ? value.trim() : undefined
  }
  const baseUrl = pick(options.baseUrl, 'DSH_RSI_LLM_BASE_URL')
  const apiKey = pick(options.apiKey, 'DSH_RSI_LLM_API_KEY')
  const model = pick(options.model, 'DSH_RSI_LLM_MODEL')
  const missing: string[] = []
  if (!baseUrl) missing.push('DSH_RSI_LLM_BASE_URL')
  if (!apiKey) missing.push('DSH_RSI_LLM_API_KEY')
  if (!model) missing.push('DSH_RSI_LLM_MODEL')
  return {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(model !== undefined ? { model } : {}),
    missing,
  }
}

/**
 * Offline batch LLM client using an OpenAI-compatible `/chat/completions` HTTP endpoint.
 * Reads credentials strictly from environment variables (or in-memory options) and NEVER writes keys to disk.
 */
export function createOpenAiHttpLlmClient(
  options: OpenAiHttpLlmClientOptions = {},
): LlmClient {
  const nowFn = options.now ?? (() => new Date())
  const defaultMaxTokens = options.defaultMaxTokens ?? 4096
  const fetchFn = options.fetchImpl ?? globalThis.fetch

  return {
    async complete(
      system: string,
      messages: readonly LlmMessage[],
      opts: LlmCallOptions = {},
    ): Promise<string> {
      const startMs = performance.now()
      const timestamp = nowFn().toISOString()

      // Base URL, key, and model come from one explicit group only. Mixing in other providers'
      // variables (OPENAI_BASE_URL, DEEPSEEK_API_KEY, ...) could send a key to the wrong host.
      const httpConfig = resolveHttpLlmConfig(options)
      const baseUrl = (httpConfig.baseUrl ?? '').replace(/\/+$/, '')
      const apiKey = httpConfig.apiKey ?? ''
      const model = httpConfig.model ?? ''

      if (httpConfig.missing.length > 0) {
        const errMsg = `Missing LLM HTTP config: set ${httpConfig.missing.join(', ')} (all three DSH_RSI_LLM_* variables are required together)`
        appendLlmCallLog(
          {
            timestamp,
            mode: 'http',
            provider: baseUrl,
            model,
            ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
            system,
            messages: [...messages],
            output: '',
            usage: failedCallUsage(system, messages, '', undefined, false),
            durationMs: Math.round(performance.now() - startMs),
            error: errMsg,
          },
          options,
        )
        throw new LlmUnavailableError(errMsg)
      }

      const endpoint = baseUrl.endsWith('/chat/completions')
        ? baseUrl
        : `${baseUrl}/chat/completions`

      let output = ''
      let reportedUsage: Partial<LlmTokenUsage> | undefined

      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            messages: [
              ...(system ? [{ role: 'system', content: system }] : []),
              ...messages.map(m => ({ role: m.role, content: m.content })),
            ],
            max_tokens: opts.maxTokens ?? defaultMaxTokens,
            temperature: opts.temperature ?? 0.2,
          }),
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        })

        if (!res.ok) {
          const errBody = await res.text().catch(() => '')
          throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 300)}`)
        }

        const data = (await res.json()) as any
        output = String(data?.choices?.[0]?.message?.content ?? '')
        reportedUsage = extractUsageFromStreamChunk(data)

        const usage = estimateCallUsage(system, messages, output, reportedUsage)
        appendLlmCallLog(
          {
            timestamp,
            mode: 'http',
            provider: baseUrl,
            model,
            ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
            system,
            messages: [...messages],
            output,
            usage,
            durationMs: Math.round(performance.now() - startMs),
          },
          options,
        )
        return output
      } catch (err) {
        const usage = failedCallUsage(system, messages, output, reportedUsage, output !== '')
        appendLlmCallLog(
          {
            timestamp,
            mode: 'http',
            provider: baseUrl,
            model,
            ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
            system,
            messages: [...messages],
            output,
            usage,
            durationMs: Math.round(performance.now() - startMs),
            error: String(err),
          },
          options,
        )
        throw err
      }
    },
  }
}
