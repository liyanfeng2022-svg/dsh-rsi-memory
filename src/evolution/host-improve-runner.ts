/**
 * One-shot dsh plugin for `rsi:improve-proposer`: draft a new proposer addendum from review
 * lessons, score current vs candidate on the same dev clusters, write a report, and with
 * `adopt` write the candidate to `<rsiDir>/proposer-addendum.md` (git commit) only if it wins.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { buildEpisodesFromSession } from '../extractor/episode-builder.ts'
import { loadAllV4Sessions } from '../sessions/reader.ts'
import { clusterFrictionEpisodes } from './cluster.ts'
import { runImprovementRound } from './improve.ts'
import { createHostLlmClient } from './llm-client.ts'

export const name = 'rsi-improve-runner'

export interface Config {
  args: {
    rsiDir: string
    corpusDir: string
    reportPath: string
    clusters: number
    adopt: boolean
    maxTokens: number
  }
}

export function apply(ctx: any, config: Config): void {
  const args = config.args
  // Audit log and token usage go beside the report, never into the memory repo being improved.
  const llm = createHostLlmClient(ctx, { rsiDir: path.join(path.dirname(args.reportPath), 'improve-audit'), defaultMaxTokens: args.maxTokens })

  setImmediate(async () => {
    try {
      const devIds = new Set(
        (JSON.parse(fs.readFileSync(path.join(args.corpusDir, 'dev-sessions.json'), 'utf8')) as Array<{ sessionId: string }>).map(d => d.sessionId),
      )
      const sessions = loadAllV4Sessions().filter(s => devIds.has(s.header.id))
      const episodes = sessions.flatMap(s => buildEpisodesFromSession(s, { deduplicateInherited: true, mergeSameStepParallel: true }))
      const clusters = clusterFrictionEpisodes(episodes).slice(0, args.clusters)
      const sessionEventsById = new Map(sessions.map(s => [s.header.id, s.events as readonly any[]]))

      const round = await runImprovementRound({ rsiDir: args.rsiDir, clusters, llm, sessionEventsById, adopt: args.adopt })
      if (!round) throw new Error('improver returned no <addendum>')
      fs.mkdirSync(path.dirname(args.reportPath), { recursive: true })
      fs.writeFileSync(args.reportPath, `${JSON.stringify({ clusters: clusters.map(c => c.clusterId), ...round }, null, 2)}\n`, 'utf8')
      const line = (label: string, s: typeof round.baseline) =>
        `${label}: proposed ${s.proposed}/${clusters.length}, approve ${s.decisions.approve}, edit ${s.decisions.edit}, reject ${s.decisions.reject}, unsure ${s.decisions.unsure}`
      console.log(line('current  ', round.baseline))
      console.log(line('candidate', round.candidate))
      console.log(`\nCandidate addendum:\n${round.candidate.addendum}\n`)
      console.log(round.better ? 'Candidate is better.' : 'Candidate is not better; keeping the current addendum.')
      if (round.adopted) console.log(`Adopted into ${args.rsiDir}`)
      ctx.appExit(0)
    } catch (err) {
      console.error('Improve failed:', err)
      ctx.appExit(1)
    }
  })
}
