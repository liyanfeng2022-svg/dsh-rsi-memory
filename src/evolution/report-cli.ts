/**
 * `npm run rsi:report [-- --rsi-dir ~/.dsh/rsi] [--out analysis/reports/recurrence.md] [--propose-removals]`:
 * Stage 3a recurrence of each adopted memory entry (adoption ledger + session logs), plus the
 * Stage 4 lifecycle check; `--propose-removals` queues remove_entry patches for human review.
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadAllV4Sessions } from '../sessions/reader.ts'
import { enqueuePendingPatch } from '../commands/approve.ts'
import { buildEpisodesFromSession } from '../extractor/episode-builder.ts'
import { buildStatementEpisodes, extractUserStatements, type UserStatement } from '../extractor/statements.ts'
import { activeAdoptions, readAdoptions } from './adoption.ts'
import type { SessionSummary } from './session-ledger.ts'
import { readSessionSummaries, SESSION_SUMMARY_VERSION, summarizeSession } from './session-ledger.ts'
import { computeUnderstandingCurve, formatUnderstandingCurve } from './understanding.ts'
import { findLifecycleCandidates } from './lifecycle.ts'
import { computeRecurrenceReport, formatRecurrenceReport } from './report.ts'
import { formatGuardHitsReport, readGuardHits } from '../loader/shadow-guard.ts'

/**
 * Session summaries: the host's ledger when it is current, otherwise built from the logs in
 * memory (friction plus statement signals, chronologically) without writing anything.
 */
function currentSummaries(rsiDir: string, sessionsRoot: string): SessionSummary[] {
  const ledger = readSessionSummaries(rsiDir)
  if (ledger.length > 0 && ledger.every(s => (s.version ?? 1) >= SESSION_SUMMARY_VERSION)) return ledger
  const sessions = loadAllV4Sessions(sessionsRoot).sort((a, b) => a.header.createdAt - b.header.createdAt)
  const index: UserStatement[] = []
  return sessions.map(s => {
    const statements = extractUserStatements(s)
    const episodes = [...buildEpisodesFromSession(s), ...buildStatementEpisodes(statements, index)]
    index.push(...statements)
    return summarizeSession(s, episodes)
  })
}

const invokedPath = process.argv[1]
if (invokedPath && import.meta.url === pathToFileURL(path.resolve(invokedPath)).href) {
  const argv = process.argv.slice(2)
  const arg = (name: string) => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const rsiDir = path.resolve(arg('--rsi-dir') ?? path.join(os.homedir(), '.dsh', 'rsi'))
  const sessionsRoot = path.resolve(arg('--sessions-root') ?? path.join(os.homedir(), '.dsh', 'sessions'))
  const adoptions = readAdoptions(rsiDir)
  if (adoptions.length === 0) {
    console.log(`No adoptions recorded in ${rsiDir}/adoptions.jsonl`)
  } else {
    const summaries = currentSummaries(rsiDir, sessionsRoot)
    const report = computeRecurrenceReport(adoptions, summaries)
    const curve = computeUnderstandingCurve(summaries, activeAdoptions(rsiDir), Math.min(...adoptions.map(a => Date.parse(a.adoptedAt))))
    const candidates = findLifecycleCandidates(rsiDir, adoptions, report)
    const guardHits = readGuardHits(rsiDir)
    const text = [
      formatUnderstandingCurve(curve),
      '',
      formatRecurrenceReport(report),
      '',
      formatGuardHitsReport(guardHits),
      '',
      `## 需要复查的记忆条目（${candidates.length}）`,
      ...candidates.map(c => `- ${c.entry.projectKey ?? c.entry.scope} · ${c.entry.line.slice(0, 80)}\n  ${c.reason}`),
    ].join('\n')
    if (argv.includes('--propose-removals')) {
      for (const c of candidates) {
        // One pending id per entry: key the pseudo-cluster by the entry text.
        const lineHash = createHash('sha256').update(c.entry.line).digest('hex').slice(0, 8)
        const rec = enqueuePendingPatch(rsiDir, `lifecycle:${c.entry.projectKey ?? c.entry.scope}:${lineHash}`, c.entry.projectKey, {
          scope: c.entry.scope,
          target: c.entry.target,
          op: 'remove_entry',
          content: c.entry.line,
          replacesEntry: c.entry.line,
          rationale: `记忆生命周期复查：${c.reason}`,
          evidenceEpisodeIds: ['lifecycle'],
        })
        console.log(`queued ${rec.id} (remove_entry) for review`)
      }
    }
    console.log(text)
    const out = arg('--out')
    if (out) {
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true })
      fs.writeFileSync(path.resolve(out), `${text}\n`, 'utf8')
      fs.writeFileSync(path.resolve(out).replace(/\.md$/, '') + '.json', `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    }
  }
}
