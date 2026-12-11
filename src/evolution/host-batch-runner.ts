/**
 * One-shot dsh plugin for `rsi:propose --host`.
 *
 * Inserted by `buildHostBatchPatch()` into the `web` profile (with its HTTP server disabled),
 * injecting `llm`, `appExit` and `credentials` (so stored keys have loaded before the first call). It runs the batch through the host's `ctx.llm`, so the
 * provider's stored credential is resolved by dsh itself and never read
 * by this plugin, then prints the summary and exits the process.
 */

import { createHostLlmClient } from './llm-client.ts'
import { recordTokenConsumption } from './budget.ts'
import type { BatchProposeArgs } from './propose-cli.ts'
import { printBatchSummary, runBatchPropose } from './propose-cli.ts'

export const name = 'rsi-batch-propose-runner'

export interface Config {
  args: BatchProposeArgs
}

export function apply(ctx: any, config: Config): void {
  const args = config.args
  const llmClient = createHostLlmClient(ctx, {
    rsiDir: args.rsiDir,
    ...(args.provider !== undefined ? { provider: args.provider } : {}),
    ...(args.model !== undefined ? { model: args.model } : {}),
    ...(args.reasoningEffort !== undefined ? { reasoningEffort: args.reasoningEffort } : {}),
    ...(args.maxTokens !== undefined ? { defaultMaxTokens: args.maxTokens } : {}),
    onTokenUsage: (usage, entry) => {
      recordTokenConsumption(args.rsiDir, usage, entry.tag)
    },
  })

  // Run after apply() returns so the plugin finishes mounting first.
  setImmediate(() => {
    runBatchPropose({ ...args, mode: 'host' }, { llmClient })
      .then(summary => {
        printBatchSummary(summary, args.limit)
        ctx.appExit(summary.failure === undefined ? 0 : 1)
      })
      .catch((err: unknown) => {
        console.error('Batch proposal failed:', err)
        ctx.appExit(1)
      })
  })
}
