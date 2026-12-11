/**
 * Unit tests for the Stage 3b zero-execution replay probe.
 */

import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildEpisodesFromSession } from '../src/extractor/episode-builder.ts'
import { buildReplayContext, findReplayCutSeq, probePatch } from '../src/evolution/probe.ts'
import type { LlmClient } from '../src/evolution/llm-client.ts'
import type { ParsedSessionV4, SessionEventRow } from '../src/sessions/reader.ts'
import type { PendingPatchRecord } from '../src/types.ts'

const text = (t: string) => [{ type: 'text', text: t }]

function editUnreadSession(): ParsedSessionV4 {
  const events: SessionEventRow[] = [
    { type: 'system/message', seq: 1, time: 1, data: { message: { role: 'system', content: text('ORIGINAL SYSTEM PROMPT') } } },
    { type: 'user/message', seq: 2, time: 2, data: { source: { kind: 'user' }, content: text('把 a.ts 里的 foo 改成 bar') } },
    { type: 'turn/start', seq: 3, time: 3, data: { turn: 1 } },
    { type: 'assistant/message', seq: 4, time: 4, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: '我来修改。' }] } } },
    { type: 'tool/call', seq: 5, time: 5, data: { turn: 1, step: 1, callId: 'c1', name: 'edit', arguments: JSON.stringify({ file_path: '/p/a.ts', old_string: 'foo', new_string: 'bar' }) } },
    { type: 'tool/result', seq: 6, time: 6, data: { turn: 1, step: 1, message: { toolCallId: 'c1', isError: true, content: text('file has not been read — read the file, then retry') } } },
    { type: 'assistant/message', seq: 7, time: 7, data: { turn: 1, step: 2, message: { role: 'assistant', content: text('先读取。') } } },
    { type: 'tool/call', seq: 8, time: 8, data: { turn: 1, step: 2, callId: 'c2', name: 'read', arguments: JSON.stringify({ file_path: '/p/a.ts' }) } },
    { type: 'tool/result', seq: 9, time: 9, data: { turn: 1, step: 2, message: { toolCallId: 'c2', isError: false, content: text('foo') } } },
    { type: 'turn/end', seq: 10, time: 10, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  return {
    filePath: '/tmp/s/session.v4.jsonl',
    projectDirName: 'p',
    header: { type: 'session', version: 4, id: 'session-probe', createdAt: 1, cwd: '/tmp/proj', isSeeded: false, delegationDepth: 0 },
    inheritedCutoffSeq: -1,
    events,
  }
}

describe('replay context', () => {
  it('cuts before the assistant step that made the failed call and keeps the original system prompt', () => {
    const s = editUnreadSession()
    const ep = buildEpisodesFromSession(s).find(e => e.signalType === 'edit_unread')!
    assert.ok(ep)
    const cut = findReplayCutSeq(s.events, ep)
    assert.equal(cut, 4)
    const ctx = buildReplayContext(s, cut)
    assert.equal(ctx.system, 'ORIGINAL SYSTEM PROMPT')
    assert.match(ctx.transcript, /把 a\.ts 里的 foo 改成 bar/)
    assert.doesNotMatch(ctx.transcript, /tool call edit/)
  })
})

describe('probePatch', () => {
  const s = editUnreadSession()
  const ep = buildEpisodesFromSession(s).find(e => e.signalType === 'edit_unread')!
  const record: PendingPatchRecord = {
    id: 'patch-x',
    clusterId: 'c',
    projectKey: null,
    createdAt: 'now',
    status: 'pending',
    patch: { scope: 'invariant', target: 'guardrails.md', op: 'append', content: '- 改前先读', rationale: 'r', evidenceEpisodeIds: [ep.episodeId, 'session-missing#ep-1'] },
    diffPreview: '+ 改前先读',
  }
  const editCall = JSON.stringify({ plan: 'edit', next_action: { type: 'tool_call', tool: 'edit', arguments: { file_path: '/p/a.ts' } } })
  const readCall = JSON.stringify({ plan: 'read', next_action: { type: 'tool_call', tool: 'read', arguments: { file_path: '/p/a.ts' } } })

  it('reports effective when only the patched prompt avoids the friction', async () => {
    const llm: LlmClient = {
      async complete(system) {
        return system.includes('RSI Candidate Memory') ? readCall : editCall
      },
    }
    const r = await probePatch(record, new Map([[s.header.id, s]]), llm, { k: 3 })
    assert.deepEqual(r.missingEpisodes, ['session-missing#ep-1'])
    assert.equal(r.baselineRepeats, 3)
    assert.equal(r.patchedRepeats, 0)
    assert.equal(r.verdict, '有效')
  })

  it('reports cannot-reproduce when the baseline avoids it too', async () => {
    const llm: LlmClient = { complete: async () => readCall }
    const r = await probePatch(record, new Map([[s.header.id, s]]), llm, { k: 2 })
    assert.equal(r.verdict, '无法复现')
  })
})

describe('model reviewer calibration', () => {
  it('parses reviewer output and summarizes agreement, counting human-unsure items out', async () => {
    const { parseReviewOutput, summarizeCalibration } = await import('../src/evolution/reviewer.ts')
    assert.equal(parseReviewOutput('a', '{"decision":"reject","reasons":["事实错误"],"comment":"x"}').decision, 'reject')
    assert.equal(parseReviewOutput('a', 'not json').decision, 'unsure')
    const s = summarizeCalibration([
      { id: 'a', human: 'approve', model: 'approve' },
      { id: 'b', human: 'edit', model: 'approve' },
      { id: 'c', human: 'reject', model: 'approve' },
      { id: 'd', human: 'unsure', model: 'reject' },
    ])
    assert.equal(s.compared, 3)
    assert.ok(Math.abs(s.agreement - 1 / 3) < 1e-9)
    assert.ok(Math.abs(s.usableAgreement - 2 / 3) < 1e-9)
    assert.deepEqual(s.falseApprovals, ['c'])
  })
})

describe('tiered approval gate', () => {
  it('auto-approves only calibrated, reviewer-approved, probe-effective domain memory', async () => {
    const { decideGate } = await import('../src/evolution/gate.ts')
    const rec = (scope: 'domain' | 'user', target: string): PendingPatchRecord => ({
      id: 'p', clusterId: 'c', projectKey: scope === 'domain' ? 'proj' : null, createdAt: 'x', status: 'pending', diffPreview: '',
      patch: { scope, target, op: 'append', content: '- x', rationale: 'r', evidenceEpisodeIds: ['e'] },
    })
    const review = { id: 'p', decision: 'approve' as const, reasons: [], comment: '' }
    const probe = { verdict: '有效' } as any
    const cal = { usableAgreement: 0.9, falseApprovals: [], compared: 15 }
    assert.equal(decideGate(rec('domain', '1_declarative_memory.md'), review, probe, cal).autoApprove, true)
    assert.equal(decideGate(rec('user', 'preferences.md'), review, probe, cal).autoApprove, false)
    assert.equal(decideGate(rec('domain', '1_declarative_memory.md'), review, { verdict: '无法复现' } as any, cal).autoApprove, false)
    const uncalibrated = decideGate(rec('domain', '1_declarative_memory.md'), review, probe, { usableAgreement: 0.9, falseApprovals: ['x'], compared: 15 })
    assert.equal(uncalibrated.autoApprove, false)
    assert.match(uncalibrated.reasons.join(), /曾批准人工拒绝/)
  })
})

describe('proposer self-improvement', () => {
  it('parses the addendum, scores both arms in throwaway memory, and prefers more usable output', async () => {
    const { parseAddendum, scoreAddendum, candidateIsBetter } = await import('../src/evolution/improve.ts')
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    assert.equal(parseAddendum('x <addendum>\n- 规则\n</addendum>'), '- 规则')
    assert.equal(parseAddendum('nothing'), null)

    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-src-'))
    try {
      fs.mkdirSync(path.join(src, 'user'), { recursive: true })
      fs.writeFileSync(path.join(src, 'user', 'preferences.md'), '## User Preferences\n')
      const cluster = {
        clusterId: 'user-user_correction-x', clusterKey: 'user|user_correction|bash|user_pref:plan_before_execute', scope: 'user', projectKey: null,
        signalType: 'user_correction', toolName: 'bash', normalizedFeature: 'user_pref:plan_before_execute', severity: 'high', probeable: false,
        totalCount: 1, representatives: [], allEpisodeIds: ['s#ep-1'], sessionIds: ['s'],
      } as any
      const llm: LlmClient = {
        async complete(system) {
          if (system.includes('长期记忆的审核员')) return JSON.stringify({ decision: 'approve', reasons: [], comment: '' })
          const content = '- 先方案后实施'
          return JSON.stringify({ patches: [{ scope: 'user', target: 'preferences.md', op: 'append', content, rationale: '跨项目', evidenceEpisodeIds: ['s#ep-1'] }] })
        },
      }
      const score = await scoreAddendum('- 新规则', [cluster], llm, { memoryRsiDir: src })
      assert.equal(score.proposed, 1)
      assert.equal(score.decisions.approve, 1)
      assert.equal(fs.readFileSync(path.join(src, 'user', 'preferences.md'), 'utf8'), '## User Preferences\n')
      assert.equal(candidateIsBetter({ ...score, usable: 0 }, score), true)
      assert.equal(candidateIsBetter(score, { ...score, decisions: { ...score.decisions, reject: 1 }, usable: 2 }), false)
    } finally {
      fs.rmSync(src, { recursive: true, force: true })
    }
  })
})

describe('reviewer retry', () => {
  it('retries once when the first answer is not JSON', async () => {
    const { reviewPatch } = await import('../src/evolution/reviewer.ts')
    const answers = ['好的，我认为可以通过。', '{"decision":"approve","reasons":[],"comment":"ok"}']
    let calls = 0
    const out = await reviewPatch({ id: 'p', scope: 'user', target: 'preferences.md', projectKey: null, content: '- x' }, { complete: async () => answers[calls++]! })
    assert.equal(calls, 2)
    assert.equal(out.decision, 'approve')
  })
})
