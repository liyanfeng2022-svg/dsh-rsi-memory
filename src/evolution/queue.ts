/**
 * Single-Process Serial Background Evolution Queue (Stage 2.6, Section 5).
 *
 * Responsibilities:
 * - Accepts newly extracted `FrictionEpisode[]` (from idle timeout or session teardown) or
 *   explicitly enqueued `EpisodeCluster[]`.
 * - Deduplicates against clusters that already have a pending patch in `<rsiDir>/pending/`
 *   or were already processed in this queue lifecycle.
 * - Sorts pending clusters by `severity` (`high` -> `medium`) and `totalCount` descending.
 * - Executes one cluster at a time in a single background worker loop, acquiring `withRsiLock`
 *   when mutating `<rsiDir>` and checking `checkBudgetAllowance` before each LLM call.
 * - When the daily token budget is exceeded, pauses the queue until the next UTC day and
 *   surfaces a notice on the next `agent/created` event.
 */

import { enqueuePendingPatch, listPendingPatches } from '../commands/approve.ts'
import { getDefaultRsiDir, withRsiLock } from '../loader/rsi-repo.ts'
import type { FrictionEpisode, PendingPatchRecord } from '../types.ts'
import type { RsiBudgetConfig } from './budget.ts'
import {
  checkBudgetAllowance,
  consumeBudgetPauseNoticeIfAny,
  DEFAULT_DAILY_TOKENS_BUDGET,
  readDailyTokenUsage,
  recordTokenConsumption,
} from './budget.ts'
import type { EpisodeCluster } from './cluster.ts'
import { clusterFrictionEpisodes, topicKeyOfClusterKey } from './cluster.ts'
import type { ExternalMemorySource } from './external-memory.ts'
import type { LlmCallLogEntry, LlmClient, LlmTokenUsage } from './llm-client.ts'
import { createHostLlmClient, LlmUnavailableError } from './llm-client.ts'
import { recordClusterProposal, shouldProposeCluster } from './proposal-index.ts'
import type { ProposeClusterOptions, ProposeClusterResult } from './proposer.ts'
import { proposeForCluster } from './proposer.ts'

/** Rounds a cluster gets when the model runs but fails on it; an unreachable provider does not count. */
export const MAX_CLUSTER_ATTEMPTS = 3

export interface EvolutionQueueOptions extends ProposeClusterOptions {
  rsiDir?: string
  budget?: RsiBudgetConfig
  llmClient?: LlmClient
  onWarn?: (message: string) => void
  onPatchQueued?: (record: PendingPatchRecord, result: ProposeClusterResult) => void
  now?: () => Date
  /** Output cap per model call; reasoning models need room (default 32768 in the host). */
  defaultMaxTokens?: number
  /**
   * Runs after each cluster, outside the RSI lock. Automatic mode gates the new patch here so a
   * budget pause never leaves proposals that were paid for but never applied.
   */
  afterEachCluster?: () => Promise<void>
  /** Creation time of a session, so recent friction is proposed before old history. */
  sessionTime?: (sessionId: string) => number | undefined
  /**
   * External memory (AGENTS.md / MCP) visible to a cluster's scope; used per proposal and
   * cached by the caller. Receives the cluster's session ids so a legacy project without
   * meta.json can still resolve its root from a session cwd. Omitting it (benchmark path)
   * means no external sources are read.
   */
  externalMemoryFor?: (
    scope: 'user' | 'invariant' | 'domain',
    projectKey: string | null,
    sessionIds?: readonly string[],
  ) => ExternalMemorySource[]
}

export interface EvolutionQueueController {
  enqueueEpisodes(episodes: readonly FrictionEpisode[]): void
  enqueueClusters(clusters: readonly EpisodeCluster[]): void
  drain(): Promise<ProposeClusterResult[]>
  getPendingClusterCount(): number
  isPausedByBudget(): boolean
  dispose(): void
}

export function createEvolutionQueue(
  ctx: any,
  options: EvolutionQueueOptions = {},
): EvolutionQueueController {
  const rsiDir = options.rsiDir ?? getDefaultRsiDir()
  const nowFn = options.now ?? (() => new Date())
  const budgetCfg = options.budget ?? {}

  const queuedClusters = new Map<string, EpisodeCluster>()
  const latestAt = new Map<string, number>()
  const processedClusterIds = new Set<string>()
  const failures = new Map<string, number>()
  const attempts = new Map<string, number>()
  let disposed = false
  let activeDrainPromise: Promise<ProposeClusterResult[]> | null = null

  // Wrap or create LlmClient so token usage automatically feeds into budget tracker
  const baseLlmClient: LlmClient =
    options.llmClient ??
    createHostLlmClient(ctx, {
      rsiDir,
      now: nowFn,
      onWarn: options.onWarn,
      ...(options.defaultMaxTokens !== undefined ? { defaultMaxTokens: options.defaultMaxTokens } : {}),
      onTokenUsage: (usage: LlmTokenUsage, entry: LlmCallLogEntry) => {
        recordTokenConsumption(rsiDir, usage, entry.tag, budgetCfg, nowFn())
      },
    })

  // If a custom llmClient was passed (e.g. in tests), also wrap its complete() call if needed
  const trackedLlmClient: LlmClient = options.llmClient
    ? {
        async complete(system, messages, opts) {
          const out = await baseLlmClient.complete(system, messages, opts)
          // Estimate usage if custom mock didn't go through appendLlmCallLog
          const { estimateCallUsage, appendLlmCallLog } = await import('./llm-client.ts')
          const usage = estimateCallUsage(system, messages, out)
          appendLlmCallLog(
            {
              timestamp: nowFn().toISOString(),
              mode: 'mock',
              provider: 'mock',
              model: 'mock',
              ...(opts?.tag !== undefined ? { tag: opts.tag } : {}),
              system,
              messages: [...messages],
              output: out,
              usage,
              durationMs: 0,
            },
            {
              rsiDir,
              now: nowFn,
              onWarn: options.onWarn,
              onTokenUsage: u => {
                recordTokenConsumption(rsiDir, u, opts?.tag, budgetCfg, nowFn())
              },
            },
          )
          return out
        },
      }
    : baseLlmClient

  const sortQueue = (): EpisodeCluster[] => {
    const arr = [...queuedClusters.values()]
    arr.sort((a, b) => {
      // Clusters that failed before go last, so one bad request cannot hold up the queue.
      const failed = (failures.get(a.clusterId) ?? 0) - (failures.get(b.clusterId) ?? 0)
      if (failed !== 0) return failed
      const sevA = a.severity === 'high' ? 2 : 1
      const sevB = b.severity === 'high' ? 2 : 1
      if (sevA !== sevB) return sevB - sevA
      const recent = (latestAt.get(b.clusterId) ?? 0) - (latestAt.get(a.clusterId) ?? 0)
      if (recent !== 0) return recent
      if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount
      return a.clusterId.localeCompare(b.clusterId)
    })
    return arr
  }

  const enqueueClusters = (clusters: readonly EpisodeCluster[]): void => {
    if (disposed) return
    const existingPendingClusterIds = new Set(
      listPendingPatches(rsiDir).map(p => p.record.clusterId),
    )
    for (const c of clusters) {
      if (processedClusterIds.has(c.clusterId)) continue
      if (existingPendingClusterIds.has(c.clusterId)) continue
      // Persistent across restarts: skips clusters already pending or settled without enough new evidence.
      if (!shouldProposeCluster(rsiDir, c, nowFn())) continue
      queuedClusters.set(c.clusterId, c)
      if (options.sessionTime) {
        const times = c.sessionIds.map(id => options.sessionTime!(id) ?? 0)
        latestAt.set(c.clusterId, Math.max(0, ...times))
      }
    }
  }

  const enqueueEpisodes = (episodes: readonly FrictionEpisode[]): void => {
    if (disposed || episodes.length === 0) return
    const clusters = clusterFrictionEpisodes(episodes)
    enqueueClusters(clusters)
  }

  const runLoop = async (): Promise<ProposeClusterResult[]> => {
    const results: ProposeClusterResult[] = []
    const retryNextRound: EpisodeCluster[] = []

    while (!disposed && queuedClusters.size > 0) {
      const sorted = sortQueue()
      const nextCluster = sorted[0]
      if (!nextCluster) break

      // Leave the reserve for gating patches already proposed today.
      const reserve = budgetCfg.proposeReserveTokens ?? 0
      if (reserve > 0) {
        const used = readDailyTokenUsage(rsiDir, nowFn()).totalTokens
        if (used + reserve >= (budgetCfg.dailyTokens ?? DEFAULT_DAILY_TOKENS_BUDGET)) break
      }

      // Check daily & per-episode token budget before calling Proposer
      const allowance = checkBudgetAllowance(rsiDir, nextCluster.clusterId, budgetCfg, nowFn())
      if (!allowance.allowed) {
        if (allowance.reason === 'per_episode_budget_exceeded') {
          options.onWarn?.(allowance.message ?? 'Per-episode budget exceeded')
          queuedClusters.delete(nextCluster.clusterId)
          processedClusterIds.add(nextCluster.clusterId)
          continue
        }
        // Daily budget exceeded -> pause queue until tomorrow
        options.onWarn?.(allowance.message ?? 'Daily token budget exceeded; queue paused')
        break
      }

      queuedClusters.delete(nextCluster.clusterId)
      processedClusterIds.add(nextCluster.clusterId)

      try {
        // The model call takes minutes and must not hold the RSI lock (stale after 30s, and
        // /rsi-remember would time out waiting); only the queue and index writes are locked.
        const propRes = await proposeForCluster(nextCluster, trackedLlmClient, {
          ...options,
          rsiDir,
          now: nowFn,
          externalMemory: options.externalMemoryFor
            ? options.externalMemoryFor(nextCluster.scope, nextCluster.projectKey, nextCluster.sessionIds)
            : [],
        })
        const res = await withRsiLock(rsiDir, async () => {
          if (propRes.acceptedPatch) {
            const rec = enqueuePendingPatch(
              rsiDir,
              nextCluster.clusterId,
              nextCluster.projectKey,
              propRes.acceptedPatch,
              nowFn(),
              { topicKeys: [topicKeyOfClusterKey(nextCluster.clusterKey)] },
            )
            options.onPatchQueued?.(rec, propRes)
          }
          recordClusterProposal(
            rsiDir,
            nextCluster,
            propRes.acceptedPatch ? 'pending' : propRes.rejectedPatches.length > 0 ? 'l0_rejected' : 'no_patch',
            nowFn(),
          )
          return propRes
        })
        results.push(res)
        await options.afterEachCluster?.()
      } catch (err) {
        options.onWarn?.(
          `Background proposal failed for cluster "${nextCluster.clusterId}": ${String(err)}`,
        )
        const id = nextCluster.clusterId
        failures.set(id, (failures.get(id) ?? 0) + 1)
        if (err instanceof LlmUnavailableError) {
          retryNextRound.push(nextCluster)
          break
        }
        attempts.set(id, (attempts.get(id) ?? 0) + 1)
        if (attempts.get(id)! < MAX_CLUSTER_ATTEMPTS) retryNextRound.push(nextCluster)
      }
    }
    for (const c of retryNextRound) {
      processedClusterIds.delete(c.clusterId)
      queuedClusters.set(c.clusterId, c)
    }

    return results
  }

  const drain = (): Promise<ProposeClusterResult[]> => {
    if (!activeDrainPromise) {
      activeDrainPromise = runLoop().finally(() => {
        activeDrainPromise = null
      })
    }
    return activeDrainPromise
  }

  // Hook `agent/created` to notify the user on the next session if the budget paused the queue
  const offAgentCreated =
    typeof ctx?.on === 'function'
      ? ctx.on('agent/created', () => {
          const notice = consumeBudgetPauseNoticeIfAny(rsiDir, budgetCfg, nowFn())
          if (notice) {
            options.onWarn?.(notice)
          }
        })
      : () => {}

  return {
    enqueueEpisodes,
    enqueueClusters,
    drain,
    getPendingClusterCount: () => queuedClusters.size,
    isPausedByBudget: () => !checkBudgetAllowance(rsiDir, undefined, budgetCfg, nowFn()).allowed,
    dispose() {
      disposed = true
      queuedClusters.clear()
      offAgentCreated()
    },
  }
}
