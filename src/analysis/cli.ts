/**
 * CLI runner for Stage 0 Historical Session Analysis (`pnpm rsi:analyze`).
 * Reads `~/.dsh/sessions`, computes baseline statistics, extracts friction episodes
 * (with secret redaction and same-step parallel call merging), splits the corpus
 * by root-session tree into Dev / Test / Regression Pool, and writes outputs.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildEpisodesFromSession } from '../extractor/episode-builder.ts'
import { loadAllV4SessionsWithReport } from '../sessions/reader.ts'
import { buildCorpusSplit } from './corpus.ts'
import { computeBaselineStats } from './stats.ts'
import { buildTaxonomyAnalysis, renderTaxonomyMarkdown } from './taxonomy.ts'

export function runStage0Analysis(options?: {
  sessionsRoot?: string
  outDir?: string
  dateTag?: string
}) {
  const sessionsRoot = options?.sessionsRoot ?? path.join(os.homedir(), '.dsh', 'sessions')
  const outDir = options?.outDir ?? path.resolve(process.cwd(), 'analysis')
  const dateTag = options?.dateTag ?? new Date().toISOString().slice(0, 10)

  const { sessions, skippedFiles } = loadAllV4SessionsWithReport(sessionsRoot)
  const stats = computeBaselineStats(sessions, skippedFiles)

  const rawUnmergedEpisodes = sessions.flatMap(s =>
    buildEpisodesFromSession(s, { deduplicateInherited: false, mergeSameStepParallel: false }),
  )
  const dedupEpisodes = sessions.flatMap(s =>
    buildEpisodesFromSession(s, { deduplicateInherited: true, mergeSameStepParallel: true }),
  )

  const corpus = buildCorpusSplit(sessions, dedupEpisodes)
  const analysis = buildTaxonomyAnalysis(sessions, rawUnmergedEpisodes, dedupEpisodes, stats, corpus)
  const markdown = renderTaxonomyMarkdown(analysis)

  const corpusDir = path.join(outDir, 'corpus')
  fs.mkdirSync(corpusDir, { recursive: true })

  const reportPath = path.join(outDir, `taxonomy-${dateTag}.md`)
  fs.writeFileSync(reportPath, markdown, 'utf8')

  fs.writeFileSync(
    path.join(corpusDir, 'dev-sessions.json'),
    JSON.stringify(corpus.devSessions, null, 2),
    'utf8',
  )
  fs.writeFileSync(
    path.join(corpusDir, 'test-sessions.json'),
    JSON.stringify(corpus.testSessions, null, 2),
    'utf8',
  )
  fs.writeFileSync(
    path.join(corpusDir, 'regression-pool.json'),
    JSON.stringify(corpus.regressionPool, null, 2),
    'utf8',
  )
  fs.writeFileSync(
    path.join(corpusDir, 'episodes-index.json'),
    JSON.stringify(
      dedupEpisodes.map(ep => ({
        sessionId: ep.sessionId,
        episodeId: ep.episodeId,
        projectKey: ep.projectKey,
        signalType: ep.signalType,
        severity: ep.severity,
        probeable: ep.probeable,
        snapshotSeq: ep.snapshotSeq,
        resolutionSeq: ep.resolutionAction?.seq,
        resolvedBy: ep.resolutionAction?.resolvedBy,
        meta: ep.meta,
      })),
      null,
      2,
    ),
    'utf8',
  )

  return {
    reportPath,
    corpusDir,
    analysis,
  }
}

// Run when invoked directly as CLI (using pathToFileURL to handle spaces/non-ASCII paths safely, P2)
const invokedPath = process.argv[1]
if (invokedPath && import.meta.url === pathToFileURL(path.resolve(invokedPath)).href) {
  const args = process.argv.slice(2)
  let outDir: string | undefined
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out-dir' && args[i + 1]) {
      outDir = path.resolve(args[i + 1]!)
      i++
    }
  }

  const { reportPath, corpusDir, analysis } = runStage0Analysis({ outDir })
  console.log(`[Stage 0] Analyzed ${analysis.stats.totalSessions} v4 sessions (skipped ${analysis.stats.skippedSessionFiles.length}).`)
  console.log(`[Stage 0] Raw events: ${analysis.stats.totalEventsRaw}, Deduplicated events: ${analysis.stats.totalEventsDedup}`)
  console.log(`[Stage 0] Extracted ${analysis.signalSummaries.reduce((a, b) => a + b.dedupEpisodeCount, 0)} deduplicated friction episodes (${analysis.costEstimation.probeableDedupEpisodes} probeable).`)
  console.log(`[Stage 0] Corpus split: ${analysis.corpus.devSessions.length} dev sessions, ${analysis.corpus.testSessions.length} test sessions, ${analysis.corpus.regressionPool.length} regression snapshots.`)
  console.log(`[Stage 0] Taxonomy report written to: ${reportPath}`)
  console.log(`[Stage 0] Corpus indices written to: ${corpusDir}`)
}
