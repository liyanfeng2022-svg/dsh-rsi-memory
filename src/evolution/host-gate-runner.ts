/**
 * One-shot dsh plugin for `rsi:gate`: for each pending patch, run the model reviewer, run the
 * replay probe only when the reviewer approves and the class allows auto-approval (to spend
 * tokens only where they can matter), apply the tiered policy, and with `apply` approve the
 * patches that pass. Results go to `<rsiDir>/gate/<patchId>.json`.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { handleApproveCommand, listPendingPatches } from '../commands/approve.ts'
import { loadAllV4Sessions } from '../sessions/reader.ts'
import { recordTokenConsumption } from './budget.ts'
import { decideGate, isAutoApprovableClass, replaceOverturnedEntry } from './gate.ts'
import { createHostLlmClient } from './llm-client.ts'
import { resolvePatchTargetFilePath } from './probe-l0.ts'
import { probePatch } from './probe.ts'
import { reviewPatch } from './reviewer.ts'

export const name = 'rsi-gate-runner'

export interface Config {
  args: {
    rsiDir: string
    calibrationPath?: string
    apply: boolean
    k: number
    maxEpisodes: number
    maxTokens: number
  }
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
      const calibration =
        args.calibrationPath && fs.existsSync(args.calibrationPath)
          ? JSON.parse(fs.readFileSync(args.calibrationPath, 'utf8'))
          : undefined
      const sessions = new Map(loadAllV4Sessions().map(s => [s.header.id, s]))
      const outDir = path.join(args.rsiDir, 'gate')
      fs.mkdirSync(outDir, { recursive: true })

      for (const { record } of listPendingPatches(args.rsiDir)) {
        const target = resolvePatchTargetFilePath(args.rsiDir, record.patch, record.projectKey)
        const existingMemory = target && fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : ''
        const review = await reviewPatch(
          {
            id: record.id,
            scope: record.patch.scope,
            target: record.patch.target,
            projectKey: record.projectKey,
            content: record.patch.content,
            op: record.patch.op,
            replacesEntry: record.patch.replacesEntry,
            rationale: record.patch.rationale,
            existingMemory,
          },
          llm,
        )
        const probe =
          review.decision === 'approve' && isAutoApprovableClass(record)
            ? await probePatch(record, sessions, llm, { k: args.k, maxEpisodes: args.maxEpisodes })
            : undefined
        const decision = decideGate(record, review, probe, calibration)
        fs.writeFileSync(path.join(outDir, `${record.id}.json`), `${JSON.stringify({ decision, review, probe }, null, 2)}\n`, 'utf8')

        let applied = ''
        if (decision.autoApprove && args.apply) {
          const instead = await replaceOverturnedEntry(args.rsiDir, record, review, existingMemory, llm)
          const res = await handleApproveCommand(instead ? `${record.id} --edit ${instead}` : record.id, { rsiDir: args.rsiDir, reviewedBy: 'gate' })
          applied = res.kind === 'success' ? '  → 已自动合入' : `  → 合入失败：${res.text}`
        }
        console.log(
          `${record.id}  ${decision.autoApprove ? '自动合入' : '人工审批'}  审核:${review.decision}` +
            (probe ? `  重放:${probe.verdict}` : '') +
            (decision.reasons.length ? `  原因：${decision.reasons.join('；')}` : '') +
            applied,
        )
      }
      ctx.appExit(0)
    } catch (err) {
      console.error('Gate failed:', err)
      ctx.appExit(1)
    }
  })
}
