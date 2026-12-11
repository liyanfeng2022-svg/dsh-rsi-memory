/**
 * CLI Runner for the offline benchmark suite.
 *
 * Commands:
 * - `coverage`: the active memory coverage evaluation (docs/coverage-eval-plan.md)
 *   `npm run rsi:bench -- coverage --from-run run-20261028-102500 [--dry-run] [--concurrency 4]`
 * - Replay benchmark (legacy, docs/benchmark-plan.md): DISABLED per docs/coverage-eval-plan.md.
 *   The `run` subcommand prints a notice and exits; the code is kept.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveDshRoot, runInHost } from '../evolution/propose-cli.ts'
import { loadAllV4Sessions } from '../sessions/reader.ts'
import { buildBenchmarkItems } from './items.ts'

export interface BenchCliArgs {
  dryRun: boolean
  perType: number
  k: number
  cutoff?: string
  seed: number
  runId: string
  outputRoot: string
  sessionsRoot: string
  dshRoot: string
  maxTokens: number
}

export interface CoverageCliArgs {
  fromRun: string
  runId: string
  dryRun: boolean
  concurrency: number
  outputRoot: string
  sessionsRoot: string
  dshRoot: string
}

export function formatTimestampId(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const yyyy = d.getFullYear()
  const mm = pad(d.getMonth() + 1)
  const dd = pad(d.getDate())
  const hh = pad(d.getHours())
  const min = pad(d.getMinutes())
  const ss = pad(d.getSeconds())
  return `run-${yyyy}${mm}${dd}-${hh}${min}${ss}`
}

export function parseBenchCliArgs(argv: string[]): BenchCliArgs {
  const args: BenchCliArgs = {
    dryRun: false,
    perType: 30,
    k: 2,
    seed: 42,
    runId: formatTimestampId(),
    outputRoot: path.resolve(process.cwd(), 'analysis', 'bench'),
    sessionsRoot: path.join(os.homedir(), '.dsh', 'sessions'),
    dshRoot: resolveDshRoot(),
    maxTokens: 32768,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    const num = (v: string | undefined) => (v && Number.parseInt(v, 10) > 0 ? Number.parseInt(v, 10) : undefined)

    if (arg === '--dry-run') {
      args.dryRun = true
    } else if (arg === '--per-type' && num(next)) {
      args.perType = num(next)!
      i++
    } else if (arg === '--k' && num(next)) {
      args.k = num(next)!
      i++
    } else if (arg === '--cutoff' && next) {
      args.cutoff = next
      i++
    } else if (arg === '--seed' && num(next) !== undefined) {
      args.seed = Number.parseInt(next!, 10)
      i++
    } else if (arg === '--run' && next) {
      args.runId = next
      i++
    } else if (arg === '--output-root' && next) {
      args.outputRoot = path.resolve(next)
      i++
    } else if (arg === '--sessions-root' && next) {
      args.sessionsRoot = path.resolve(next)
      i++
    } else if (arg === '--dsh-root' && next) {
      args.dshRoot = path.resolve(next)
      i++
    } else if (arg === '--max-tokens' && num(next)) {
      args.maxTokens = num(next)!
      i++
    }
  }

  return args
}

export async function runDryRun(args: BenchCliArgs): Promise<void> {
  const benchDir = path.resolve(args.outputRoot, args.runId)
  fs.mkdirSync(benchDir, { recursive: true })

  console.log(`[Dry Run] Loading sessions from ${args.sessionsRoot}...`)
  const sessions = loadAllV4Sessions(args.sessionsRoot)
  console.log(`[Dry Run] Total sessions loaded: ${sessions.length}`)

  const suite = buildBenchmarkItems({
    sessions,
    cutoff: args.cutoff,
    perType: args.perType,
    seed: args.seed,
  })

  // Write items.json
  const itemsFile = path.join(benchDir, 'items.json')
  fs.writeFileSync(itemsFile, JSON.stringify(suite.items, null, 2), 'utf8')

  console.log('\n=== Benchmark Dry Run Summary ===')
  console.log(`Run ID:            ${args.runId}`)
  console.log(`Cutoff Date:       ${suite.cutoffDate}`)
  console.log(`Training Sessions: ${suite.trainSessionCount}`)
  console.log(`Test Sessions:     ${suite.testSessionCount}`)
  console.log(`Items per type:    --per-type ${args.perType} (sampled with seed ${args.seed})`)
  console.log(`Item Counts:       R: ${suite.counts.R} | C: ${suite.counts.C} | E: ${suite.counts.E} | G: ${suite.counts.G}`)
  console.log(`Total Items:       ${suite.counts.total}`)
  console.log(`Estimated Tokens:  ~${suite.estimatedTokens.toLocaleString()} tokens per sample pass`)
  console.log(`Total Est. Tokens: ~${(suite.estimatedTokens * 3 * args.k).toLocaleString()} tokens (3 arms, k=${args.k})`)
  console.log(`Items JSON:        ${itemsFile}`)
  console.log('Dry run complete. No models were called.\n')
}

export function parseCoverageCliArgs(argv: string[]): CoverageCliArgs {
  const args: CoverageCliArgs = {
    fromRun: 'run-20261028-102500',
    runId: `coverage-${formatTimestampId()}`,
    dryRun: false,
    concurrency: 4,
    outputRoot: path.resolve(process.cwd(), 'analysis', 'bench'),
    sessionsRoot: path.join(os.homedir(), '.dsh', 'sessions'),
    dshRoot: resolveDshRoot(),
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    const num = (v: string | undefined) => (v && Number.parseInt(v, 10) > 0 ? Number.parseInt(v, 10) : undefined)

    if (arg === '--dry-run') {
      args.dryRun = true
    } else if (arg === '--from-run' && next) {
      args.fromRun = next
      i++
    } else if (arg === '--run' && next) {
      args.runId = next
      i++
    } else if (arg === '--concurrency' && num(next)) {
      args.concurrency = num(next)!
      i++
    } else if (arg === '--output-root' && next) {
      args.outputRoot = path.resolve(next)
      i++
    } else if (arg === '--sessions-root' && next) {
      args.sessionsRoot = path.resolve(next)
      i++
    } else if (arg === '--dsh-root' && next) {
      args.dshRoot = path.resolve(next)
      i++
    }
  }

  return args
}

export async function main(argv: string[]): Promise<void> {
  // Subcommand: coverage (the active evaluation, docs/coverage-eval-plan.md)
  if (argv[0] === 'coverage') {
    const args = parseCoverageCliArgs(argv.slice(1))
    console.log(
      `Starting coverage evaluation ${args.runId} in host mode (from-run ${args.fromRun}${args.dryRun ? ', dry run' : `, concurrency ${args.concurrency}`})...`,
    )
    const exitCode = await runInHost(
      args.dshRoot,
      './host-coverage-runner.ts',
      'rsi-coverage-runner',
      { args },
    )
    process.exitCode = exitCode
    return
  }

  // Legacy replay benchmark: disabled per docs/coverage-eval-plan.md section 1.
  // Code is kept (parseBenchCliArgs / runDryRun above), only the entry is blocked.
  void parseBenchCliArgs
  void runDryRun
  console.log('已停用：回放 benchmark 已被记忆覆盖评测取代，见 docs/coverage-eval-plan.md（运行 `npm run rsi:bench -- coverage --from-run run-20261028-102500`）。')
  process.exitCode = 0
}

const invokedPath = process.argv[1]
if (invokedPath && import.meta.url === pathToFileURL(path.resolve(invokedPath)).href) {
  main(process.argv.slice(2)).catch(err => {
    console.error('Benchmark CLI failed:', err)
    process.exitCode = 1
  })
}
