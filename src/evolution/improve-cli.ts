/**
 * `npm run rsi:improve-proposer -- [--rsi-dir ~/.dsh/rsi] [--clusters 6] [--adopt]`
 *
 * Stage 4: draft a better proposer addendum from review lessons and A/B it on dev clusters
 * (inside dsh). Cost: 1 + 4 × clusters model calls. Writes a report under analysis/review/;
 * `--adopt` writes the addendum to the RSI repo only if the candidate scores better.
 */

import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveDshRoot, runInHost } from './propose-cli.ts'

const invokedPath = process.argv[1]
if (invokedPath && import.meta.url === pathToFileURL(path.resolve(invokedPath)).href) {
  const argv = process.argv.slice(2)
  const arg = (n: string) => {
    const i = argv.indexOf(n)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const args = {
    rsiDir: path.resolve(arg('--rsi-dir') ?? path.join(os.homedir(), '.dsh', 'rsi')),
    corpusDir: path.resolve(arg('--corpus-dir') ?? 'analysis/corpus'),
    reportPath: path.resolve(`analysis/review/improve-${new Date().toISOString().slice(0, 10)}.json`),
    clusters: Number.parseInt(arg('--clusters') ?? '6', 10),
    adopt: argv.includes('--adopt'),
    maxTokens: Number.parseInt(arg('--max-tokens') ?? '32768', 10),
  }
  const dshRoot = resolveDshRoot(arg('--dsh-root'))
  runInHost(dshRoot, './host-improve-runner.ts', 'rsi-improve', { args })
    .then(code => {
      process.exitCode = code
    })
    .catch(err => {
      console.error('Improve failed:', err)
      process.exitCode = 1
    })
}
