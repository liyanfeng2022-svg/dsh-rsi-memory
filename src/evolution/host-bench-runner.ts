/**
 * One-shot dsh plugin for `rsi:bench`: runs the offline benchmark inside dsh host mode
 * through the host's `ctx.llm` (using user's configured model, never reading credentials.yaml or ~/.dsh/rsi).
 */

import * as path from 'node:path'
import { loadAllV4Sessions } from '../sessions/reader.ts'
import { createHostLlmClient } from './llm-client.ts'
import { executeBenchmarkRun } from '../bench/run.ts'
import { buildBenchmarkItems, splitSessionsByTime } from '../bench/items.ts'
import type { BenchCliArgs } from '../bench/bench-cli.ts'

export const name = 'rsi-bench-runner'

export interface Config {
  args: BenchCliArgs
}

export function apply(ctx: any, config: Config): void {
  const args = config.args
  const benchDir = path.resolve(args.outputRoot, args.runId)

  // Isolated temp rsi dir under benchDir so production ~/.dsh/rsi is strictly untouched
  const isolatedRsiDir = path.join(benchDir, 'temp-rsi')

  const llm = createHostLlmClient(ctx, {
    rsiDir: isolatedRsiDir,
    defaultMaxTokens: args.maxTokens,
  })

  setImmediate(async () => {
    try {
      const allSessions = loadAllV4Sessions(args.sessionsRoot)
      const suite = buildBenchmarkItems({
        sessions: allSessions,
        cutoff: args.cutoff,
        perType: args.perType,
        seed: args.seed,
      })

      const { trainSessions } = splitSessionsByTime(allSessions, { cutoff: args.cutoff })

      await executeBenchmarkRun({
        benchDir,
        items: suite.items,
        trainSessions,
        llm,
        k: args.k,
        cutoffDate: suite.cutoffDate,
        onProgress: msg => console.log(msg),
      })

      ctx.appExit(0)
    } catch (err) {
      console.error('Benchmark execution failed in host:', err)
      ctx.appExit(1)
    }
  })
}
