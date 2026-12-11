/**
 * `npm run rsi:probe -- --rsi-dir <dir> [--patch <id>] [--k 3] [--max-episodes 2] [--max-tokens 32768]`
 *
 * Boots dsh in host mode (same as `rsi:propose --host`) and runs the Stage 3b replay probe on
 * pending patches, writing `<rsiDir>/probes/<patchId>.json` and printing one line per patch.
 * Cost: per patch about 2 × k × episodes probe calls plus one judge call per episode.
 */

import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DEFAULT_STAGING_RSI_DIR, resolveDshRoot, runInHost } from './propose-cli.ts'

export interface ProbeCliArgs {
  rsiDir: string
  patchIds: string[]
  k: number
  maxEpisodes: number
  maxTokens: number
  sessionsRoot?: string
  dshRoot: string
}

export function parseProbeCliArgs(argv: string[]): ProbeCliArgs {
  const args: ProbeCliArgs = {
    rsiDir: DEFAULT_STAGING_RSI_DIR,
    patchIds: [],
    k: 3,
    maxEpisodes: 2,
    maxTokens: 32768,
    dshRoot: resolveDshRoot(),
  }
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    const num = (v: string | undefined) => (v && Number.parseInt(v, 10) > 0 ? Number.parseInt(v, 10) : undefined)
    if (argv[i] === '--rsi-dir' && next) (args.rsiDir = path.resolve(next)), i++
    else if (argv[i] === '--patch' && next) args.patchIds.push(next), i++
    else if (argv[i] === '--k' && num(next)) (args.k = num(next)!), i++
    else if (argv[i] === '--max-episodes' && num(next)) (args.maxEpisodes = num(next)!), i++
    else if (argv[i] === '--max-tokens' && num(next)) (args.maxTokens = num(next)!), i++
    else if (argv[i] === '--sessions-root' && next) (args.sessionsRoot = path.resolve(next)), i++
    else if (argv[i] === '--dsh-root' && next) (args.dshRoot = path.resolve(next)), i++
  }
  return args
}

const invokedPath = process.argv[1]
if (invokedPath && import.meta.url === pathToFileURL(path.resolve(invokedPath)).href) {
  const args = parseProbeCliArgs(process.argv.slice(2))
  runInHost(args.dshRoot, './host-probe-runner.ts', 'rsi-probe', { args })
    .then(code => {
      process.exitCode = code
    })
    .catch(err => {
      console.error('Probe failed:', err)
      process.exitCode = 1
    })
}
