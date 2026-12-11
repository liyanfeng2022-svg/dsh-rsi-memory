/**
 * `npm run rsi:calibrate -- --labels <labels.json> [--max-tokens 32768]`
 *
 * Runs the Stage 3c model reviewer (inside dsh, like `rsi:propose --host`) over patches a human
 * already decided, and reports how often it agrees. Writes `calibration-<date>.json` beside the
 * labels. One model call per labeled patch.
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
  const labelsPath = path.resolve(arg('--labels') ?? 'analysis/review/batch-2026-10-26/labels.json')
  const outPath = path.join(path.dirname(labelsPath), `calibration-${new Date().toISOString().slice(0, 10)}.json`)
  const args = {
    labelsPath,
    outPath,
    // Audit log and token usage of reviewer calls go to the staging repo, never ~/.dsh/rsi.
    rsiDir: path.resolve(arg('--rsi-dir') ?? DEFAULT_STAGING_RSI_DIR),
    maxTokens: Number.parseInt(arg('--max-tokens') ?? '32768', 10),
  }
  const dshRoot = resolveDshRoot(arg('--dsh-root'))
  runInHost(dshRoot, './host-calibrate-runner.ts', 'rsi-calibrate', { args })
    .then(code => {
      process.exitCode = code
    })
    .catch(err => {
      console.error('Calibration failed:', err)
      process.exitCode = 1
    })
}
