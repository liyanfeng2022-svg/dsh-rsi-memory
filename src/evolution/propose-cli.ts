/**
 * CLI Runner for Stage 2 Historical Corpus Batch Proposal (`npm run rsi:propose -- --corpus dev --limit 20`)
 * (Stage 2.7).
 *
 * Reads the Stage 0 development corpus (`analysis/corpus/dev-sessions.json` and `~/.dsh/sessions`),
 * extracts friction episodes (with 2.0a session-level secret harvesting), clusters them (2.2),
 * runs Proposer + L0 static validation (2.3, 2.4), and writes candidate patches into a TEMPORARY
 * `pending/` directory (`--rsi-dir <dir>`, defaulting to `/tmp/dsh-rsi-stage2-propose` or `$DSH_RSI_DIR`),
 * NEVER touching the production `~/.dsh/rsi` unless explicitly overridden.
 *
 * Usage:
 *   npm run rsi:propose -- --corpus dev --limit 20 [--rsi-dir /tmp/dsh-rsi-stage2] [--force]
 *     [--heuristic | --http | --host [--provider <id>] [--model <id>] [--reasoning-effort <id>] [--max-tokens <n>] [--dsh-root <dir>]]
 *
 * Modes (no mode spends tokens unless chosen explicitly):
 * - `--heuristic` (default): deterministic offline synthesizer, no model calls.
 * - `--http`: OpenAI-compatible endpoint from DSH_RSI_LLM_BASE_URL / _API_KEY / _MODEL (all required).
 * - `--host`: boots the local dsh `web` profile with its HTTP server disabled and runs the batch
 *   inside it, calling the host's `ctx.llm` so the provider's stored credential is
 *   used by dsh itself and never read by this plugin. Provider/model default to the profile's
 *   `agent-default-model`.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { isDirectCliExecution } from '../loader/services.ts'
import { stringify as stringifyYaml } from 'yaml'
import { enqueuePendingPatch, listPendingPatches } from '../commands/approve.ts'
import { buildEpisodesFromSession } from '../extractor/episode-builder.ts'
import { initRsiRepo } from '../loader/rsi-repo.ts'
import type { ParsedSessionV4, SessionEventRow } from '../sessions/reader.ts'
import { loadAllV4Sessions } from '../sessions/reader.ts'
import type { FrictionEpisode, ProposedPatch } from '../types.ts'
import { recordTokenConsumption } from './budget.ts'
import type { ConsolidationSummary } from './consolidate.ts'
import { consolidatePendingPatches } from './consolidate.ts'
import type { EpisodeCluster } from './cluster.ts'
import { clusterFrictionEpisodes, topicKeyOfClusterKey } from './cluster.ts'
import type { LlmCallLogEntry, LlmClient, LlmTokenUsage } from './llm-client.ts'
import {
  appendLlmCallLog,
  createOpenAiHttpLlmClient,
  estimateCallUsage,
  resolveHttpLlmConfig,
} from './llm-client.ts'
import { recordClusterProposal, shouldProposeCluster } from './proposal-index.ts'
import type { L0BatchStats, ProposeClusterResult } from './proposer.ts'
import { proposeForCluster, summarizeL0BatchStats } from './proposer.ts'

export interface BatchProposeArgs {
  corpus: 'dev' | 'all'
  limit: number
  rsiDir: string
  sessionsRoot: string
  corpusDir: string
  mode: BatchProposeMode
  /** Re-propose clusters even if the proposal index says they are pending or settled. */
  force: boolean
  /** Skip the post-batch consolidation call that merges duplicate pending patches. */
  noConsolidate?: boolean
  /** Host mode: provider/model override (defaults to the profile's agent-default-model). */
  provider?: string
  model?: string
  /** Host mode: reasoning effort per call (e.g. `low`), so reasoning models leave budget for the answer. */
  reasoningEffort?: string
  /** Host mode: output token cap per call; reasoning tokens count against it. */
  maxTokens?: number
  /** Host mode: local deepseek-harness checkout used to boot dsh. */
  dshRoot: string
}

export type BatchProposeMode = 'heuristic' | 'http' | 'host'

/**
 * Batch output defaults to the repo's git-ignored `analysis/` folder: `/tmp` is cleared on
 * reboot, which lost the first batch's pending patches and review export.
 */
export const DEFAULT_STAGING_RSI_DIR = path.resolve(process.cwd(), 'analysis', 'rsi-staging')

/**
 * Resolve the local `deepseek-harness` root directory for host-mode developer CLIs.
 * Priority: explicit `--dsh-root` > `DSH_ROOT` env var > `dsh` binary on PATH > `~/deepseek-harness`.
 */
export function resolveDshRoot(explicit?: string): string {
  if (explicit && explicit.trim()) return path.resolve(explicit.trim())
  if (process.env.DSH_ROOT && process.env.DSH_ROOT.trim()) {
    return path.resolve(process.env.DSH_ROOT.trim())
  }
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which'
    const found = execFileSync(cmd, ['dsh'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)[0]
      ?.trim()
    if (found) {
      let dir = path.dirname(fs.realpathSync(found))
      for (let i = 0; i < 6; i++) {
        if (fs.existsSync(path.join(dir, 'apps', 'cli', 'lib', 'bin.js'))) {
          return dir
        }
        const parent = path.dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
  } catch {
    // ignore PATH lookup failure
  }
  return path.resolve(os.homedir(), 'deepseek-harness')
}

export function parseBatchProposeArgs(argv: string[]): BatchProposeArgs {
  let corpus: 'dev' | 'all' = 'dev'
  let limit = 20
  let rsiDir =
    process.env.DSH_RSI_DIR &&
    path.resolve(process.env.DSH_RSI_DIR) !== path.join(os.homedir(), '.dsh', 'rsi')
      ? path.resolve(process.env.DSH_RSI_DIR)
      : DEFAULT_STAGING_RSI_DIR
  let sessionsRoot = path.join(os.homedir(), '.dsh', 'sessions')
  let corpusDir = path.resolve(process.cwd(), 'analysis', 'corpus')
  let mode: BatchProposeMode = 'heuristic'
  let force = false
  let noConsolidate = false
  let provider: string | undefined
  let model: string | undefined
  let reasoningEffort: string | undefined
  let maxTokens: number | undefined
  let dshRoot = resolveDshRoot()

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--corpus' && (next === 'dev' || next === 'all')) {
      corpus = next
      i++
    } else if (arg === '--limit' && next) {
      const n = Number.parseInt(next, 10)
      if (!Number.isNaN(n) && n > 0) limit = n
      i++
    } else if (arg === '--rsi-dir' && next) {
      rsiDir = path.resolve(next)
      i++
    } else if (arg === '--sessions-root' && next) {
      sessionsRoot = path.resolve(next)
      i++
    } else if (arg === '--corpus-dir' && next) {
      corpusDir = path.resolve(next)
      i++
    } else if (arg === '--heuristic' || arg === '--http' || arg === '--host') {
      mode = arg.slice(2) as BatchProposeMode
    } else if (arg === '--force') {
      force = true
    } else if (arg === '--no-consolidate') {
      noConsolidate = true
    } else if (arg === '--provider' && next) {
      provider = next
      i++
    } else if (arg === '--model' && next) {
      model = next
      i++
    } else if (arg === '--reasoning-effort' && next) {
      reasoningEffort = next
      i++
    } else if (arg === '--max-tokens' && next) {
      const n = Number.parseInt(next, 10)
      if (!Number.isNaN(n) && n > 0) maxTokens = n
      i++
    } else if (arg === '--dsh-root' && next) {
      dshRoot = path.resolve(next)
      i++
    }
  }

  // Safety guard: never write batch dev proposals into production ~/.dsh/rsi
  const prodRsiDir = path.join(os.homedir(), '.dsh', 'rsi')
  if (path.resolve(rsiDir) === prodRsiDir) {
    rsiDir = DEFAULT_STAGING_RSI_DIR
  }

  return {
    corpus,
    limit,
    rsiDir,
    sessionsRoot,
    corpusDir,
    mode,
    force,
    ...(noConsolidate ? { noConsolidate } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    dshRoot,
  }
}

/**
 * Deterministic offline synthesizer used when `--heuristic` is passed or when no external
 * HTTP API key is configured in the environment. Synthesizes high-precision `ProposedPatch` JSON
 * from each cluster's representative episodes and still goes through full audit logging and L0 validation.
 */
export function createHeuristicProposerLlmClient(options: {
  rsiDir: string
  clustersById: Map<string, EpisodeCluster>
  now?: () => Date
}): LlmClient {
  const nowFn = options.now ?? (() => new Date())

  return {
    async complete(system, messages, opts): Promise<string> {
      const startMs = performance.now()
      const clusterId = opts?.tag ?? ''
      const cluster = options.clustersById.get(clusterId)
      const patch = cluster ? buildHeuristicPatchForCluster(cluster) : null
      const output = JSON.stringify({ patches: patch ? [patch] : [] }, null, 2)
      const usage = estimateCallUsage(system, messages, output)

      appendLlmCallLog(
        {
          timestamp: nowFn().toISOString(),
          mode: 'mock',
          provider: 'heuristic-offline',
          model: 'heuristic-proposer-v1',
          ...(opts?.tag !== undefined ? { tag: opts.tag } : {}),
          system,
          messages: [...messages],
          output,
          usage,
          durationMs: Math.round(performance.now() - startMs),
        },
        {
          rsiDir: options.rsiDir,
          now: nowFn,
          onTokenUsage: (u: LlmTokenUsage, entry: LlmCallLogEntry) => {
            recordTokenConsumption(options.rsiDir, u, entry.tag, {}, nowFn())
          },
        },
      )

      return output
    },
  }
}

function buildHeuristicPatchForCluster(cluster: EpisodeCluster): ProposedPatch | null {
  const evidenceIds = cluster.representatives.map(r => r.episodeId)

  switch (cluster.signalType) {
    case 'edit_unread':
      return {
        scope: 'invariant',
        target: 'guardrails.md',
        op: 'append',
        content:
          '- 在调用 `edit`、`write` 或 `str_replace_editor` 修改任何已有文件前，必须先在当前会话中对该文件路径调用 `read` 获取最新内容，严禁未读先改（防止 `FS_NOT_OBSERVED`）。',
        rationale: `跨项目共出现 ${cluster.totalCount} 次 edit_unread 报错（涉及 ${cluster.sessionIds.length} 个会话），模型在未调用 read 的情况下直接调用 edit/write 被拒绝。引用证据：${evidenceIds.join(', ')}。`,
        errorSignature: {
          toolName: 'edit',
          sequencePattern: {
            mustPrecede: { toolName: 'read', samePathAs: 'file_path' },
          },
          runtimeErrorPattern: {
            isError: true,
            outputRegex: 'file has not been read',
          },
        },
        evidenceEpisodeIds: evidenceIds,
      }

    case 'edit_stale_read':
      if (cluster.normalizedFeature === 'file_no_longer_exists') {
        return {
          scope: 'invariant',
          target: 'guardrails.md',
          op: 'append',
          content:
            '- 若期间执行过可能移动或删除文件的 `bash` 命令或子代理任务，再次 `write` / `edit` 前应先确认目标文件是否仍存在并重新 `read`。',
          rationale: `共出现 ${cluster.totalCount} 次 write 报 file no longer exists。引用证据：${evidenceIds.join(', ')}。`,
          errorSignature: {
            toolName: 'write',
            runtimeErrorPattern: {
              isError: true,
              outputRegex: 'file no longer exists',
            },
          },
          evidenceEpisodeIds: evidenceIds,
        }
      }
      return {
        scope: 'invariant',
        target: 'guardrails.md',
        op: 'append',
        content:
          '- 当上次 `read` 某文件之后，如果执行过可能修改该文件的 `bash` 脚本、同名路径 `edit`/`write` 或派生了子代理（`subagent_fork`），在继续 `edit` 该文件前必须重新调用 `read` 刷新文件状态（防止 `FS_STALE_VERSION`）。',
        rationale: `共出现 ${cluster.totalCount} 次 edit_stale_read（${cluster.normalizedFeature}）。引用证据：${evidenceIds.join(', ')}。`,
        errorSignature: {
          toolName: 'edit',
          sequencePattern: {
            mustPrecede: { toolName: 'read', samePathAs: 'file_path' },
            onlyAfterInterveningModification: true,
          },
          runtimeErrorPattern: {
            isError: true,
            outputRegex: 'file changed since it was read',
          },
        },
        evidenceEpisodeIds: evidenceIds,
      }

    case 'edit_no_match':
      return {
        scope: 'invariant',
        target: 'guardrails.md',
        op: 'append',
        content:
          '- 调用 `edit` 时，`old_string` 必须严格复制自最近一次 `read` 输出的真实文本（注意去掉行号前缀 `N: `），切勿凭记忆臆造代码行。',
        rationale: `跨项目共出现 ${cluster.totalCount} 次 edit_no_match（old_string 未匹配）。引用证据：${evidenceIds.join(', ')}。`,
        errorSignature: {
          toolName: 'edit',
          runtimeErrorPattern: {
            isError: true,
            outputRegex: 'not found|no match|could not find',
          },
        },
        evidenceEpisodeIds: evidenceIds,
      }

    case 'edit_multi_match':
      return {
        scope: 'invariant',
        target: 'guardrails.md',
        op: 'append',
        content:
          '- 调用 `edit` 修改含重复结构的文档或代码时，`old_string` 应包含目标行上下至少 3~5 行唯一上下文（如所属章节标题或函数签名），避免匹配多处（`FS_AMBIGUOUS_EDIT`）。',
        rationale: `共出现 ${cluster.totalCount} 次 edit_multi_match（old_string 匹配到多处）。引用证据：${evidenceIds.join(', ')}。`,
        errorSignature: {
          toolName: 'edit',
          uniqueOldString: {
            minLinesBeyondFailed: 3,
          },
          runtimeErrorPattern: {
            isError: true,
            outputRegex: 'multiple matches|found multiple|more than once',
          },
        },
        evidenceEpisodeIds: evidenceIds,
      }

    case 'repeat_tool_reminder': {
      const tool = cluster.representatives[0]?.failedAction.toolName ?? 'bash'
      return {
        scope: 'invariant',
        target: 'guardrails.md',
        op: 'append',
        content: `- 严禁使用完全相同的参数连续重复调用 \`${tool}\`；若调用未返回预期结果，应检查原因或调整参数，而不是死循环重试。`,
        rationale: `共出现 ${cluster.totalCount} 次原生 repeat_tool_reminder 循环告警。引用证据：${evidenceIds.join(', ')}。`,
        errorSignature: {
          toolName: tool,
          runtimeErrorPattern: {
            outputRegex: 'repeat-tool-reminder',
          },
        },
        evidenceEpisodeIds: evidenceIds,
      }
    }

    case 'command_retry_chain': {
      const rep = cluster.representatives[0]!
      const derived = rep.meta?.derivedCallPattern
      const badCmd =
        typeof (rep.failedAction.args as any)?.command === 'string'
          ? (rep.failedAction.args as any).command.slice(0, 120)
          : 'command'
      const goodCmd =
        typeof (rep.resolutionAction?.successfulToolCall?.args as any)?.command === 'string'
          ? (rep.resolutionAction!.successfulToolCall!.args as any).command.slice(0, 120)
          : undefined

      if (cluster.scope === 'domain' && cluster.projectKey) {
        return {
          scope: 'domain',
          target: '2_tool_guidance.json',
          op: 'append',
          content: JSON.stringify({
            id: `tg-${cluster.clusterId}`,
            toolName: 'bash',
            content: goodCmd
              ? `避免执行失败写法 \`${badCmd}\`（退出码 ${rep.failedAction.exitCode ?? 1}），应改用成功写法：\`${goodCmd}\`。`
              : `执行 \`${ cluster.normalizedFeature }\` 相关命令时注意检查路径与参数（此前失败写法：\`${badCmd}\`）。`,
          }),
          rationale: `项目 ${cluster.projectKey} 中出现 ${cluster.totalCount} 次命令重试链（${cluster.normalizedFeature}）。引用证据：${evidenceIds.join(', ')}。`,
          errorSignature: {
            toolName: 'bash',
            callPattern: {
              field: 'command',
              badRegex: derived?.badRegex ?? '^' + badCmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 40),
              ...(derived?.goodRegex ? { goodRegex: derived.goodRegex } : {}),
            },
            runtimeErrorPattern: {
              exitCode: rep.failedAction.exitCode ?? 1,
            },
          },
          evidenceEpisodeIds: evidenceIds,
        }
      }
      return null
    }

    case 'user_correction': {
      const rep = cluster.representatives[0]!
      const fb = (rep.failedAction.userFeedback ?? '').trim()
      if (cluster.scope === 'user') {
        let prefBullet = '- 在执行较大改动或多步实施前，先向用户给出清晰的方案或先回答问题，待用户确认同意后再开始改代码。'
        if (cluster.normalizedFeature === 'user_pref:language_style') {
          prefBullet = '- 默认使用简体中文与用户沟通和输出说明。'
        } else if (cluster.normalizedFeature === 'user_pref:answer_before_coding') {
          prefBullet = '- 当用户提出问题时，先直接回答问题本身，未经要求不要直接开始修改代码和实施。'
        }
        return {
          scope: 'user',
          target: 'preferences.md',
          op: 'append',
          content: prefBullet,
          rationale: `用户在中断或纠正消息中明确声明了个人工作流与沟通习惯（"${fb.slice(0, 80)}"），属于跨所有项目通用的个人偏好而非单一项目事实。引用证据：${evidenceIds.join(', ')}。`,
          evidenceEpisodeIds: evidenceIds,
        }
      }

      if (cluster.scope === 'domain' && cluster.projectKey) {
        return {
          scope: 'domain',
          target: '1_declarative_memory.md',
          op: 'append',
          content: `- 项目工作流与环境约束（源自用户纠正）：${fb.slice(0, 140)}`,
          rationale: `用户在项目 ${cluster.projectKey} 中进行了 ${cluster.totalCount} 次纠正（${cluster.normalizedFeature}）。引用证据：${evidenceIds.join(', ')}。`,
          errorSignature: {
            toolName: rep.failedAction.toolName === 'assistant_turn' ? 'bash' : rep.failedAction.toolName,
            runtimeErrorPattern: {
              isError: true,
            },
          },
          evidenceEpisodeIds: evidenceIds,
        }
      }
      return null
    }

    default:
      return null
  }
}

export interface BatchProposeSummary {
  corpus: 'dev' | 'all'
  rsiDir: string
  sessionCount: number
  totalEpisodes: number
  highMediumEpisodes: number
  totalClusters: number
  processedClusters: number
  /** Clusters skipped because the proposal index marks them pending or settled. */
  skippedClusters: number
  /** First model-call failure; the batch stops there. */
  failure?: string
  /** Post-batch merge of duplicate pending patches. */
  consolidation?: ConsolidationSummary
  l0Stats: L0BatchStats
  pendingCount: number
}

export async function runBatchPropose(
  args: BatchProposeArgs,
  options?: {
    sessions?: ParsedSessionV4[]
    llmClient?: LlmClient
  },
): Promise<BatchProposeSummary> {
  initRsiRepo(args.rsiDir)

  let sessions = options?.sessions ?? loadAllV4Sessions(args.sessionsRoot)
  if (args.corpus === 'dev' && !options?.sessions) {
    const devSessionsPath = path.join(args.corpusDir, 'dev-sessions.json')
    if (fs.existsSync(devSessionsPath)) {
      const devEntries = JSON.parse(fs.readFileSync(devSessionsPath, 'utf8')) as Array<{
        sessionId: string
      }>
      const devIds = new Set(devEntries.map(d => d.sessionId))
      sessions = sessions.filter(s => devIds.has(s.header.id))
    }
  }

  const sessionEventsById = new Map<string, readonly SessionEventRow[]>()
  const allEpisodes: FrictionEpisode[] = []
  for (const sess of sessions) {
    sessionEventsById.set(sess.header.id, sess.events)
    allEpisodes.push(
      ...buildEpisodesFromSession(sess, {
        deduplicateInherited: true,
        mergeSameStepParallel: true,
      }),
    )
  }

  const highMediumEpisodes = allEpisodes.filter(e => e.severity !== 'low')
  const allClusters = clusterFrictionEpisodes(allEpisodes)
  const selectedClusters = allClusters.slice(0, args.limit)

  const clustersById = new Map(selectedClusters.map(c => [c.clusterId, c]))

  let llmClient: LlmClient
  if (options?.llmClient) {
    llmClient = options.llmClient
  } else if (args.mode === 'http') {
    const missing = resolveHttpLlmConfig().missing
    if (missing.length > 0) {
      throw new Error(`--http needs ${missing.join(', ')} (all three DSH_RSI_LLM_* variables)`)
    }
    llmClient = createOpenAiHttpLlmClient({
      rsiDir: args.rsiDir,
      onTokenUsage: (u, entry) => {
        recordTokenConsumption(args.rsiDir, u, entry.tag)
      },
    })
  } else if (args.mode === 'host') {
    throw new Error('--host runs inside dsh; use runHostBatchPropose() or the CLI entry')
  } else {
    llmClient = createHeuristicProposerLlmClient({
      rsiDir: args.rsiDir,
      clustersById,
    })
  }

  const results: ProposeClusterResult[] = []
  let skippedClusters = 0
  let failure: string | undefined
  for (const cluster of selectedClusters) {
    if (!args.force && !shouldProposeCluster(args.rsiDir, cluster)) {
      skippedClusters++
      continue
    }
    let res: ProposeClusterResult
    try {
      res = await proposeForCluster(cluster, llmClient, {
        rsiDir: args.rsiDir,
        sessionEventsById,
      })
    } catch (err) {
      // A failed model call (quota, auth, network) usually fails every later call too:
      // stop instead of burning through the batch, and leave the cluster unrecorded.
      failure = `cluster "${cluster.clusterId}": ${String(err)}`
      break
    }
    if (res.acceptedPatch) {
      enqueuePendingPatch(args.rsiDir, cluster.clusterId, cluster.projectKey, res.acceptedPatch, new Date(), {
        topicKeys: [topicKeyOfClusterKey(cluster.clusterKey)],
      })
    }
    recordClusterProposal(
      args.rsiDir,
      cluster,
      res.acceptedPatch ? 'pending' : res.rejectedPatches.length > 0 ? 'l0_rejected' : 'no_patch',
    )
    results.push(res)
  }

  const l0Stats = summarizeL0BatchStats(results)

  // Merge semantic duplicates among pending patches (model mode only; the heuristic client
  // cannot judge paraphrases). Skipped after a model failure so the batch stops cleanly.
  let consolidation: ConsolidationSummary | undefined
  if (args.mode !== 'heuristic' && !args.noConsolidate && failure === undefined) {
    try {
      consolidation = await consolidatePendingPatches(args.rsiDir, llmClient)
    } catch (err) {
      failure = `consolidation: ${String(err)}`
    }
  }
  const pendingCount = listPendingPatches(args.rsiDir).length

  return {
    corpus: args.corpus,
    rsiDir: args.rsiDir,
    sessionCount: sessions.length,
    totalEpisodes: allEpisodes.length,
    highMediumEpisodes: highMediumEpisodes.length,
    totalClusters: allClusters.length,
    processedClusters: results.length,
    skippedClusters,
    ...(failure !== undefined ? { failure } : {}),
    l0Stats,
    ...(consolidation !== undefined ? { consolidation } : {}),
    pendingCount,
  }
}

/** Print a batch summary in the CLI's fixed format. */
export function printBatchSummary(summary: BatchProposeSummary, limit: number): void {
  console.log('=== Stage 2 Batch Proposal Summary ===')
  console.log(`Corpus:              ${summary.corpus} (${summary.sessionCount} sessions)`)
  console.log(`Temporary RSI Dir:   ${summary.rsiDir}`)
  console.log(
    `Friction Episodes:   ${summary.totalEpisodes} total (${summary.highMediumEpisodes} high/medium severity)`,
  )
  console.log(
    `Deduplicated Clusters: ${summary.totalClusters} clusters (proposed ${summary.processedClusters}, skipped ${summary.skippedClusters} already pending or settled, --limit ${limit})`,
  )
  console.log(
    `L0 Static Check:     ${summary.l0Stats.acceptedCount} accepted / ${summary.l0Stats.rejectedCount} rejected (${JSON.stringify(summary.l0Stats.rejectionByReason)})`,
  )
  if (summary.consolidation) {
    const merged = summary.consolidation.merges.reduce((n, m) => n + m.sourceIds.length, 0)
    console.log(
      `Consolidation:       ${summary.consolidation.merges.length} merges (${merged} patches → ${summary.consolidation.merges.length}) across ${summary.consolidation.groups} groups` +
        (summary.consolidation.rejected.length ? `, ${summary.consolidation.rejected.length} suggestions dropped (${summary.consolidation.rejected.map(r => r.reason.split(':')[0]).join('; ')})` : ''),
    )
  }
  console.log(`Pending Queue Count: ${summary.pendingCount} patches written to ${summary.rsiDir}/pending/`)
  if (summary.failure !== undefined) {
    console.log(`STOPPED on model call failure: ${summary.failure}`)
  }
}

/** Overlay for the batch runner, with the serialized batch arguments. */
export function buildHostBatchPatch(args: BatchProposeArgs, runnerUrl: string): string {
  return buildHostRunnerPatch(runnerUrl, 'rsi-batch-propose', { args: { ...args, mode: 'host' } })
}

/**
 * Overlay that boots the `web` profile as a one-shot job: HTTP server, web runtime and HMR
 * disabled, plus one runner plugin. The runner injects `credentials` so it starts only after
 * stored keys (`~/.dsh/.credentials.yaml`) have loaded; otherwise the first model call races
 * that async load and the provider falls back to the bare process environment.
 */
function resolveHostHmrRowId(dshRoot?: string): string {
  if (dshRoot) {
    try {
      const webPatch = path.join(dshRoot, 'packages', 'bundle', 'web-app', 'cordis.patch.yml')
      if (fs.existsSync(webPatch)) {
        const text = fs.readFileSync(webPatch, 'utf8')
        if (/\bid:\s*client-hmr\b/.test(text) && !/\bid:\s*hmr\b/.test(text)) {
          return 'client-hmr'
        }
      }
    } catch {
      // fall back to legacy row id
    }
  }
  return 'hmr'
}

export function buildHostRunnerPatch(runnerUrl: string, id: string, config: unknown, dshRoot?: string): string {
  const hmrId = resolveHostHmrRowId(dshRoot)
  return stringifyYaml([
    { id: 'webserver', disabled: true },
    { id: 'web-runtime', disabled: true },
    { id: hmrId, disabled: true },
    { insert: [{ id, name: runnerUrl, inject: ['llm', 'appExit', 'credentials'], config }] },
  ])
}

/**
 * Boot `node <dshRoot>/apps/cli/lib/bin.js web --patch <overlay>` with one runner plugin.
 * The child prints its own output and exits through the host's `appExit`.
 * @returns the child's exit code.
 */
export async function runInHost(dshRoot: string, runnerFile: string, id: string, config: unknown): Promise<number> {
  const bin = path.join(dshRoot, 'apps', 'cli', 'lib', 'bin.js')
  if (!fs.existsSync(bin)) {
    throw new Error(`dsh CLI not found at ${bin}; set --dsh-root or DSH_ROOT to your deepseek-harness checkout`)
  }
  // Runner modules sit beside this file: `.ts` when run from source, `.js` from the built package.
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
  const runnerUrl = new URL(runnerFile.replace(/\.ts$/, ext), import.meta.url).href
  const patchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rsi-host-'))
  const patchPath = path.join(patchDir, 'runner.patch.yml')
  fs.writeFileSync(patchPath, buildHostRunnerPatch(runnerUrl, id, config, dshRoot), 'utf8')
  try {
    return await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, [bin, 'web', '--patch', patchPath], { stdio: 'inherit' })
      child.once('error', reject)
      child.once('exit', code => resolve(code ?? 1))
    })
  } finally {
    fs.rmSync(patchDir, { recursive: true, force: true })
  }
}

/** `--host`: run the batch inside dsh through `host-batch-runner.ts`. */
export function runHostBatchPropose(args: BatchProposeArgs): Promise<number> {
  return runInHost(args.dshRoot, './host-batch-runner.ts', 'rsi-batch-propose', { args: { ...args, mode: 'host' } })
}

if (isDirectCliExecution(import.meta.url)) {
  const args = parseBatchProposeArgs(process.argv.slice(2))
  const run = args.mode === 'host'
    ? runHostBatchPropose(args).then(code => {
        process.exitCode = code
      })
    : runBatchPropose(args).then(summary => {
        printBatchSummary(summary, args.limit)
        if (summary.failure !== undefined) process.exitCode = 1
      })
  run.catch(err => {
    console.error('Batch proposal failed:', err)
    process.exitCode = 1
  })
}
