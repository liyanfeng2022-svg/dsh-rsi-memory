/**
 * `npm run rsi:review -- --rsi-dir <dir>`: backtest every pending patch on the Stage 0 dev/test
 * corpus (zero tokens) and write a local review page.
 *
 * Writes `<rsiDir>/review/backtest.json` and `<rsiDir>/review/review.html`. The page holds
 * session-derived text, so it stays a local file; open it in a browser, decide each patch,
 * and export `review-decisions.json`.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { listPendingPatches } from '../commands/approve.ts'
import { runBacktest } from './backtest.ts'
import { DEFAULT_STAGING_RSI_DIR } from './propose-cli.ts'
import { buildReviewItems, buildReviewPageHtml } from './review-page.ts'

export interface ReviewCliArgs {
  rsiDir: string
  sessionsRoot: string
  corpusDir: string
}

export function parseReviewCliArgs(argv: string[]): ReviewCliArgs {
  let rsiDir = DEFAULT_STAGING_RSI_DIR
  let sessionsRoot = path.join(os.homedir(), '.dsh', 'sessions')
  let corpusDir = path.resolve(process.cwd(), 'analysis', 'corpus')
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1]
    if (argv[i] === '--rsi-dir' && next) {
      rsiDir = path.resolve(next)
      i++
    } else if (argv[i] === '--sessions-root' && next) {
      sessionsRoot = path.resolve(next)
      i++
    } else if (argv[i] === '--corpus-dir' && next) {
      corpusDir = path.resolve(next)
      i++
    }
  }
  return { rsiDir, sessionsRoot, corpusDir }
}

export function runReviewCli(args: ReviewCliArgs): { htmlPath: string; backtestPath: string; patchCount: number } {
  const report = runBacktest(args)
  const records = listPendingPatches(args.rsiDir).map(p => p.record)
  const items = buildReviewItems(records, report.patches)

  const outDir = path.join(args.rsiDir, 'review')
  fs.mkdirSync(outDir, { recursive: true })
  const backtestPath = path.join(outDir, 'backtest.json')
  const htmlPath = path.join(outDir, 'review.html')
  fs.writeFileSync(backtestPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  fs.writeFileSync(htmlPath, buildReviewPageHtml(items, { rsiDir: args.rsiDir, generatedAt: report.generatedAt }), 'utf8')
  return { htmlPath, backtestPath, patchCount: items.length }
}

const invokedPath = process.argv[1]
if (invokedPath && import.meta.url === pathToFileURL(path.resolve(invokedPath)).href) {
  const out = runReviewCli(parseReviewCliArgs(process.argv.slice(2)))
  console.log(`Backtested ${out.patchCount} pending patches`)
  console.log(`Backtest:    ${out.backtestPath}`)
  console.log(`Review page: ${out.htmlPath}`)
}
