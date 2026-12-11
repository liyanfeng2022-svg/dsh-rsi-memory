/**
 * One-shot dsh plugin for `rsi:bench coverage`: runs the memory coverage evaluation
 * inside dsh host mode through the host's `ctx.llm` (never reading credentials.yaml
 * or writing ~/.dsh/rsi; audit logs go to <outDir>/temp-rsi).
 *
 * Flow (coverage-eval-plan.md section 8):
 * 1. verifyMemoryCutoff — the reused memory must not have seen the test window.
 * 2. buildCoverageCandidates — all R and C candidates from message-timestamp-window
 *    clipped interactive sessions.
 * 3. classifyCandidates — ONE call (unless the per-run classify-cache.json hits),
 *    assigning durable / rule / group; the cache is persisted immediately so a
 *    resumed run never re-classifies.
 * 4. buildItemsFromClassified — one item per semantic group, content-hash itemId.
 * 5. --dry-run stops here and prints the full item list; otherwise judging runs.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { loadAllV4Sessions } from '../sessions/reader.ts'
import { createHostLlmClient } from './llm-client.ts'
import {
  buildCoverageCandidates,
  buildItemsFromClassified,
  classifyCandidates,
  estimateCoverageTokens,
  executeCoverageRun,
  loadClassifyCache,
  saveClassifyCache,
  verifyMemoryCutoff,
  COVERAGE_CUTOFF_MS,
  COVERAGE_UNTIL_MS,
  type CoverageItem,
} from '../bench/coverage.ts'
import type { CoverageCliArgs } from '../bench/bench-cli.ts'

export const name = 'rsi-coverage-runner'

export interface Config {
  args: CoverageCliArgs
}

export function apply(ctx: any, config: Config): void {
  const args = config.args
  const outDir = path.resolve(args.outputRoot, args.runId)
  const logFile = path.join(outDir, 'run.log')

  const log = (msg: string) => {
    const line = `[${new Date().toISOString()}] ${msg}`
    console.log(line)
    try {
      fs.mkdirSync(outDir, { recursive: true })
      fs.appendFileSync(logFile, `${line}\n`, 'utf8')
    } catch {
      // logging must never break the run
    }
  }

  const fromRunDir = path.resolve(args.outputRoot, args.fromRun)
  const memoryBDir = path.join(fromRunDir, 'memory-B')
  const memoryCDir = path.join(fromRunDir, 'memory-C')

  // Isolated temp rsi dir under outDir so production ~/.dsh/rsi is strictly untouched
  const isolatedRsiDir = path.join(outDir, 'temp-rsi')

  // Some hand-declared reasoning models do not declare reasoningEfforts,
  // so dsh rejects explicit effort with UNSUPPORTED_REASONING_EFFORT. Omitting the
  // option uses the provider's default reasoning, which is the closest supported behavior.
  // maxTokens: the plan's 4096 is fully consumed by reasoning tokens on this model
  // (finish: max-tokens with no answer text on 12/14 judge calls); 16384 leaves room for
  // both reasoning and the small JSON verdict.
  const llm = createHostLlmClient(ctx, {
    rsiDir: isolatedRsiDir,
    defaultMaxTokens: 16384,
  })

  const exitWith = (reason: string, code: number) => {
    try {
      fs.mkdirSync(outDir, { recursive: true })
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] exit: ${reason}\n`, 'utf8')
    } catch {
      // ignore
    }
    ctx.appExit(code)
  }

  setImmediate(async () => {
    const startedMs = Date.now()
    try {
      log(`Coverage evaluation ${args.runId} (from-run ${args.fromRun}, concurrency ${args.concurrency}${args.dryRun ? ', dry run' : ''}).`)
      log(`Cutoff ${new Date(COVERAGE_CUTOFF_MS).toISOString()}, until ${new Date(COVERAGE_UNTIL_MS).toISOString()}.`)

      // Section 2.1 guard: the reused memory must not have seen the test window.
      verifyMemoryCutoff(fromRunDir, COVERAGE_CUTOFF_MS)
      log('memory-C cutoff check passed (no training session at or after the cutoff).')

      const sessions = loadAllV4Sessions(args.sessionsRoot)
      log(`Loaded ${sessions.length} sessions from ${args.sessionsRoot}.`)

      const { candidates, rCount, cCount } = buildCoverageCandidates(sessions)
      log(`Candidates: R ${rCount} / C ${cCount} (total ${candidates.length}).`)

      // Per-run classification cache (section 8 fix 1): resume must hit the cache.
      const cacheFile = path.join(outDir, 'classify-cache.json')
      const cache = loadClassifyCache(cacheFile)
      log(`Classify cache: ${Object.keys(cache).length} entries preloaded from ${cacheFile}.`)

      const verdicts = await classifyCandidates(candidates, llm, cache, log)
      saveClassifyCache(cacheFile, cache)
      log(`Classify cache saved: ${Object.keys(cache).length} entries.`)

      const built = buildItemsFromClassified(candidates, verdicts)
      const items: CoverageItem[] = built.items
      log(
        `Classification: durable ${built.durableCandidateCount}/${candidates.length} candidates → ${built.groupCount} semantic groups → ${items.length} items (R ${items.filter(i => i.type === 'R').length} / C ${items.filter(i => i.type === 'C').length}).`,
      )

      // Persist items.json
      fs.mkdirSync(outDir, { recursive: true })
      fs.writeFileSync(path.join(outDir, 'items.json'), JSON.stringify(items, null, 2), 'utf8')
      log(`Wrote ${items.length} items to items.json.`)

      // Per-session item counts (section 8 fix 5 reporting)
      log('Items per session:')
      for (const s of built.perSessionCounts) {
        log(`  ${s.sessionId}: R ${s.rCount} / C ${s.cCount}`)
      }

      if (args.dryRun) {
        // Section 8 rerun protocol: print every question for manual review.
        log('\n=== Dry Run: all item questions ===')
        for (const it of items) {
          log(`[${it.id}] (${it.type}, ${it.projectKey ?? '-'}) ${it.question}`)
          if (it.type === 'C' && it.correctedAction) log(`        被纠正的动作: ${it.correctedAction.slice(0, 200)}`)
          if (it.memberClauses.length > 1) {
            log(`        同组合并 ${it.memberClauses.length} 条候选:`)
            for (const c of it.memberClauses) log(`          - ${c.slice(0, 100)}`)
          }
        }
        const est = estimateCoverageTokens(items, memoryBDir, memoryCDir)
        log(`\n[Dry Run] Estimated judge tokens: ~${est.judge.toLocaleString()} for ${items.length} items; classification calls: ${est.classifyCalls}.`)
        log(`[Dry Run] Summary: candidates R ${rCount} / C ${cCount}; durable ${built.durableCandidateCount}; groups ${built.groupCount}; items R ${items.filter(i => i.type === 'R').length} / C ${items.filter(i => i.type === 'C').length}.`)
        log('[Dry Run] Done. No judging was performed.')
        exitWith('dry run complete', 0)
        return
      }

      const summary = await executeCoverageRun({
        outDir,
        items,
        memoryBDir,
        memoryCDir,
        llm,
        concurrency: args.concurrency,
        onProgress: log,
        candidateCounts: { r: rCount, c: cCount, durable: built.durableCandidateCount, groups: built.groupCount },
        perSessionCounts: built.perSessionCounts,
      })

      const minutes = ((Date.now() - startedMs) / 60_000).toFixed(1)
      log(`Coverage run finished in ${minutes} min. Score B=${summary.arms.B.score.toFixed(1)} C=${summary.arms.C.score.toFixed(1)}.`)
      exitWith('normal completion', 0)
    } catch (err) {
      log(`Benchmark execution failed in host: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
      exitWith(`exception: ${err instanceof Error ? err.message : String(err)}`, 1)
    }
  })
}
