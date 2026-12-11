/**
 * One-shot dsh plugin for `rsi:probe`: runs the Stage 3b replay probe through the host's
 * `ctx.llm` (stored provider credentials, never read here), writes one result file per patch,
 * prints a summary, and exits.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { listPendingPatches } from '../commands/approve.ts'
import { loadAllV4Sessions } from '../sessions/reader.ts'
import { recordTokenConsumption } from './budget.ts'
import { createHostLlmClient } from './llm-client.ts'
import type { ProbeCliArgs } from './probe-cli.ts'
import { probePatch } from './probe.ts'

export const name = 'rsi-probe-runner'

export interface Config {
  args: ProbeCliArgs
}

export function apply(ctx: any, config: Config): void {
  const args = config.args
  const llm = createHostLlmClient(ctx, {
    rsiDir: args.rsiDir,
    defaultMaxTokens: args.maxTokens,
    onTokenUsage: (usage, entry) => recordTokenConsumption(args.rsiDir, usage, entry.tag),
  })

  setImmediate(async () => {
    try {
      const sessions = loadAllV4Sessions(args.sessionsRoot)
      const byId = new Map(sessions.map(s => [s.header.id, s]))
      const records = listPendingPatches(args.rsiDir)
        .map(p => p.record)
        .filter(r => args.patchIds.length === 0 || args.patchIds.includes(r.id))
      const outDir = path.join(args.rsiDir, 'probes')
      fs.mkdirSync(outDir, { recursive: true })
      for (const record of records) {
        const result = await probePatch(record, byId, llm, { k: args.k, maxEpisodes: args.maxEpisodes })
        fs.writeFileSync(path.join(outDir, `${record.id}.json`), `${JSON.stringify(result, null, 2)}\n`, 'utf8')
        console.log(
          `${record.id}  ${result.verdict}  baseline repeats ${result.baselineRepeats}/${result.samplesPerArm}, ` +
            `patched ${result.patchedRepeats}/${result.samplesPerArm}, p=${result.pImproved.toFixed(2)}` +
            (result.missingEpisodes.length ? `, missing ${result.missingEpisodes.length} episodes` : ''),
        )
      }
      ctx.appExit(0)
    } catch (err) {
      console.error('Probe failed:', err)
      ctx.appExit(1)
    }
  })
}
