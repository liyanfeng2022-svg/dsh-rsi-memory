/**
 * One-shot dsh plugin for `rsi:calibrate`: runs the model reviewer over human-labeled patches
 * through the host's `ctx.llm`, writes the calibration summary next to the labels, and exits.
 */

import * as fs from 'node:fs'
import { createHostLlmClient } from './llm-client.ts'
import type { CalibrationRow, ReviewDecision, ReviewOutput } from './reviewer.ts'
import { reviewPatch, summarizeCalibration } from './reviewer.ts'

export const name = 'rsi-calibrate-runner'

export interface Config {
  args: { labelsPath: string; outPath: string; rsiDir: string; maxTokens: number }
}

interface LabeledPatch {
  patchId: string
  scope: string
  target: string
  projectKey: string | null
  content: string
  decision: ReviewDecision
}

export function apply(ctx: any, config: Config): void {
  const { labelsPath, outPath, rsiDir, maxTokens } = config.args
  const llm = createHostLlmClient(ctx, { rsiDir, defaultMaxTokens: maxTokens })

  setImmediate(async () => {
    try {
      const labels = JSON.parse(fs.readFileSync(labelsPath, 'utf8')).patches as LabeledPatch[]
      const rows: CalibrationRow[] = []
      const details: ReviewOutput[] = []
      for (const p of labels) {
        // Reviewed as the human saw it: an empty memory, no other entries to compare with.
        const out = await reviewPatch({ id: p.patchId, scope: p.scope, target: p.target, projectKey: p.projectKey, content: p.content }, llm)
        rows.push({ id: p.patchId, human: p.decision, model: out.decision })
        details.push(out)
        console.log(`${p.patchId}  human ${p.decision.padEnd(7)} model ${out.decision.padEnd(7)} ${out.reasons.join('、')}  ${out.comment}`)
      }
      const summary = summarizeCalibration(rows)
      fs.writeFileSync(outPath, `${JSON.stringify({ ...summary, details }, null, 2)}\n`, 'utf8')
      console.log(
        `\nCompared ${summary.compared}: exact agreement ${(summary.agreement * 100).toFixed(0)}%, ` +
          `usable/not agreement ${(summary.usableAgreement * 100).toFixed(0)}%, ` +
          `false approvals ${summary.falseApprovals.length ? summary.falseApprovals.join(', ') : 'none'}`,
      )
      ctx.appExit(0)
    } catch (err) {
      console.error('Calibration failed:', err)
      ctx.appExit(1)
    }
  })
}
