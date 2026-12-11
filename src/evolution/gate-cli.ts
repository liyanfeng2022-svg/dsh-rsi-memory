/**
 * `npm run rsi:gate -- --rsi-dir <dir> --calibration <calibration.json> [--apply] [--k 3] [--max-episodes 2]`
 *
 * Stage 3c tiered approval inside dsh: reviewer → (probe) → policy for every pending patch.
 * Dry run unless `--apply`; even then only patches passing every check in `gate.ts` are approved.
 */

import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DEFAULT_STAGING_RSI_DIR, resolveDshRoot, runInHost } from './propose-cli.ts'

const invokedPath = process.argv[1]
if (invokedPath && import.meta.url === pathToFileURL(path.resolve(invokedPath)).href) {
  const argv = process.argv.slice(2)
  const arg = (n: string) => {
    const i = argv.indexOf(n)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const calibration = arg('--calibration')
  const args = {
    rsiDir: path.resolve(arg('--rsi-dir') ?? DEFAULT_STAGING_RSI_DIR),
    ...(calibration ? { calibrationPath: path.resolve(calibration) } : {}),
    apply: argv.includes('--apply'),
    k: Number.parseInt(arg('--k') ?? '3', 10),
    maxEpisodes: Number.parseInt(arg('--max-episodes') ?? '2', 10),
    maxTokens: Number.parseInt(arg('--max-tokens') ?? '32768', 10),
  }
  const dshRoot = resolveDshRoot(arg('--dsh-root'))
  runInHost(dshRoot, './host-gate-runner.ts', 'rsi-gate', { args })
    .then(code => {
      process.exitCode = code
    })
    .catch(err => {
      console.error('Gate failed:', err)
      process.exitCode = 1
    })
}
