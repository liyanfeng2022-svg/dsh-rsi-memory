import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  countExpiredPendingPatches,
  enqueuePendingPatch,
  expireOldPendingPatches,
  listPendingPatches,
} from '../src/commands/approve.ts'
import { handleMemoryCommand } from '../src/commands/memory.ts'
import { gatePendingPatch } from '../src/evolution/auto.ts'
import { buildMergedPatch } from '../src/evolution/consolidate.ts'
import { checkFileBudgetForPatch, decideGate } from '../src/evolution/gate.ts'
import type { LlmClient } from '../src/evolution/llm-client.ts'
import { mountGlobalSections } from '../src/loader/global.ts'
import { initRsiRepo } from '../src/loader/rsi-repo.ts'
import { PROPOSER_SYSTEM_PROMPT } from '../src/prompts/propose.prompt.ts'
import type { PendingPatchRecord, ProposedPatch } from '../src/types.ts'

function mkTempRsi(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-maint-'))
  initRsiRepo(dir)
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

function makePatch(overrides: Partial<ProposedPatch> = {}): ProposedPatch {
  return {
    scope: 'domain',
    target: '1_declarative_memory.md',
    op: 'append',
    content: '- 测试规则：默认使用 Python 3.11。',
    rationale: '测试依据',
    evidenceEpisodeIds: ['s1#ep-1'],
    ...overrides,
  }
}

describe('maintenance-plan sections 2-4: entry cap, pending notice, expiry & lifecycle', () => {
  it('includes 150-token entry length cap rule in PROPOSER_SYSTEM_PROMPT', () => {
    assert.match(PROPOSER_SYSTEM_PROMPT, /150 tokens/)
    assert.match(PROPOSER_SYSTEM_PROMPT, /replace_entry/)
  })

  it('marks oversized merged entry with oversize=true and blocks auto-approval', async () => {
    const { dir, cleanup } = mkTempRsi()
    try {
      const p1 = enqueuePendingPatch(dir, 'c1', 'proj-a', makePatch())
      const p2 = enqueuePendingPatch(dir, 'c2', 'proj-a', makePatch())
      const longText = `- 超长合并条目：${'必须严格遵守所有路径、命令与验证约束并且不要擅自跳过任何步骤'.repeat(12)}`
      const merged = buildMergedPatch([p1, p2], longText)
      assert.equal(merged.oversize, true)

      const record: PendingPatchRecord = { ...p1, oversize: true, patch: { ...p1.patch, content: longText } }
      const gate = decideGate(
        record,
        { id: record.id, decision: 'approve', reasons: [], comment: '' },
        { verdict: '有效' } as any,
        { usableAgreement: 0.95, falseApprovals: [], compared: 20 },
      )
      assert.equal(gate.autoApprove, false)
      assert.ok(gate.reasons.some(r => r.includes('单条长度超出上限')))

      let llmCalls = 0
      const llm: LlmClient = {
        async complete() {
          llmCalls++
          return '{}'
        },
      }
      const res = await gatePendingPatch(dir, record, llm)
      assert.equal(res.action, 'human')
      assert.equal(llmCalls, 0)
    } finally {
      cleanup()
    }
  })

  it('blocks patches that would exceed target file budget with reason 文件将超出上限 and triggers compaction', async () => {
    const { dir, cleanup } = mkTempRsi()
    try {
      const targetFile = path.join(dir, 'projects', 'proj-a', '1_declarative_memory.md')
      fs.mkdirSync(path.dirname(targetFile), { recursive: true })
      // Fill close to 1500 tokens budget
      const filler = Array.from({ length: 12 }, (_, i) => `- 已有规则 ${i + 1}：${'保留项目约定与环境约束不得随意改动'.repeat(5)}`).join('\n')
      fs.writeFileSync(targetFile, `## Project Declarative Memory\n\n${filler}\n`, 'utf8')

      const bigAddition = `- 新增规则：${'所有涉及生产库的查询和写入必须先确认范围'.repeat(10)}`
      const rec = enqueuePendingPatch(dir, 'c-over', 'proj-a', makePatch({ content: bigAddition }))

      const check = checkFileBudgetForPatch(dir, rec)
      assert.equal(check.exceeds, true)

      const decision = decideGate(
        rec,
        { id: rec.id, decision: 'approve', reasons: [], comment: '' },
        { verdict: '有效' } as any,
        { usableAgreement: 0.95, falseApprovals: [], compared: 20 },
        0.8,
        check,
      )
      assert.equal(decision.autoApprove, false)
      assert.ok(decision.reasons.includes('文件将超出上限'))

      let compactTriggered = false
      const llm: LlmClient = {
        async complete(_sys, _msgs, opts) {
          if (opts?.tag?.startsWith('compact:')) compactTriggered = true
          return JSON.stringify({ entries: [{ text: '- 精简', sources: [1] }], dropped: [] })
        },
      }
      const res = await gatePendingPatch(dir, rec, llm, () => new Date('2026-12-09T00:00:00Z'))
      assert.equal(res.action, 'human')
      assert.equal(compactTriggered, true)
    } finally {
      cleanup()
    }
  })

  it('never asks the model to remind the user of what waits; /rsi-memory lists it', async () => {
    const { dir, cleanup } = mkTempRsi()
    try {
      const now = new Date('2026-12-09T10:00:00Z')
      enqueuePendingPatch(dir, 'c-old', null, makePatch({ scope: 'user', target: 'preferences.md', content: '- 等了五天的改动' }), new Date('2026-12-04T10:00:00Z'))
      const prefFile = path.join(dir, 'user', 'preferences.md')
      fs.mkdirSync(path.dirname(prefFile), { recursive: true })
      fs.writeFileSync(prefFile, '- 临时冻结某配置（记录于 2026-10-01；发布完成后失效）\n', 'utf8')

      const texts: string[] = []
      const systemPrompt = {
        section(s: { text: string | ((context: { scope?: object }) => string) }) {
          texts.push(typeof s.text === 'string' ? s.text : s.text({ scope: {} }))
          return () => {}
        },
      }
      mountGlobalSections(systemPrompt, { rsiDir: dir, now: () => now })
      assert.match(texts.join('\n'), /临时冻结某配置/)
      assert.doesNotMatch(texts.join('\n'), /提醒用户|等待用户确认|待复查|rsi-memory/)

      const res = await handleMemoryCommand({}, { rawInput: '', agent: { id: 'a1', ctx: {} } }, { rsiDir: dir, now: () => now })
      assert.match(res.text, /待确认补丁[\s\S]*等了五天的改动/)
      assert.match(res.text, /可能已过期[\s\S]*临时冻结某配置/)
    } finally {
      cleanup()
    }
  })

  it('moves patches older than 30 days to pending/expired/ and renders pending, expired, and lifecycle sections in /rsi-memory', async () => {
    const { dir, cleanup } = mkTempRsi()
    try {
      const now = new Date('2026-12-09T10:00:00Z')
      // 35 days old -> should expire
      enqueuePendingPatch(dir, 'c-exp', 'proj-a', makePatch({ content: '- 很久以前的补丁' }), new Date('2026-11-04T10:00:00Z'))
      // 5 days old -> stays pending
      enqueuePendingPatch(
        dir,
        'c-keep',
        null,
        makePatch({ scope: 'user', target: 'preferences.md', op: 'replace_entry', replacesEntry: '- 旧偏好', content: '- 新偏好' }),
        new Date('2026-12-04T10:00:00Z'),
      )
      // Dated memory entry > 30 days old -> lifecycle candidate
      const prefFile = path.join(dir, 'user', 'preferences.md')
      fs.mkdirSync(path.dirname(prefFile), { recursive: true })
      fs.writeFileSync(prefFile, '## User Preferences\n\n- 临时冻结某配置（记录于 2026-10-01；发布完成后失效）\n', 'utf8')

      const moved = expireOldPendingPatches(dir, now)
      assert.equal(moved.length, 1)
      assert.equal(countExpiredPendingPatches(dir), 1)
      assert.equal(listPendingPatches(dir).length, 1)

      const res = await handleMemoryCommand({}, { rawInput: '', agent: { id: 'a1', ctx: {} } }, { rsiDir: dir, now: () => now })
      assert.equal(res.kind, 'success')
      assert.match(res.text, /待确认补丁/)
      assert.match(res.text, /已等 5 天/)
      assert.match(res.text, /原因：偏好/)
      assert.match(res.text, /- 旧偏好/)
      assert.match(res.text, /\+ - 新偏好/)
      assert.match(res.text, /已过期 1 条/)
      assert.match(res.text, /可能已过期/)
      assert.match(res.text, /临时冻结某配置/)
    } finally {
      cleanup()
    }
  })
})
