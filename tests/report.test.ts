/**
 * Unit tests for the Stage 3a adoption ledger and recurrence report.
 */

import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { appendAdoption, readAdoptions, type AdoptionRecord } from '../src/evolution/adoption.ts'
import { computeRecurrenceReport, fisherLowerTail, type SessionFriction } from '../src/evolution/report.ts'
import { toLedgerEpisode } from '../src/evolution/session-ledger.ts'
import type { FrictionEpisode } from '../src/types.ts'

const DAY = 24 * 60 * 60 * 1000
const T = Date.parse('2026-10-26T10:00:00Z')

function ep(signalType: FrictionEpisode['signalType'], extra: Partial<FrictionEpisode> = {}): FrictionEpisode {
  return {
    sessionId: 's',
    episodeId: 'e',
    projectKey: 'p-1',
    signalType,
    severity: 'high',
    probeable: false,
    ptc: false,
    snapshotSeq: 1,
    failedAction: { toolName: 'edit', args: {} },
    ...extra,
  }
}

function session(id: string, dayOffset: number, episodes: FrictionEpisode[]): SessionFriction {
  return { sessionId: id, projectKey: 'p-1', createdAt: T + dayOffset * DAY, episodes: episodes.map(toLedgerEpisode) }
}

describe('fisherLowerTail', () => {
  it('matches the hypergeometric lower tail', () => {
    assert.ok(Math.abs(fisherLowerTail(4, 4, 0, 4) - 1 / 70) < 1e-9)
    assert.equal(fisherLowerTail(0, 4, 0, 4), 1)
  })
})

describe('computeRecurrenceReport', () => {
  const adoption: AdoptionRecord = {
    adoptedAt: new Date(T).toISOString(),
    patchId: 'patch-1',
    scope: 'invariant',
    projectKey: null,
    target: 'guardrails.md',
    contentPreview: '- 改前先读',
    topicKeys: ['invariant|edit_unread|file_not_read_before_modify'],
  }

  it('counts affected sessions before and after adoption and calls a clear drop effective', () => {
    const sessions = [
      ...[1, 2, 3, 4, 5, 6].map(d => session(`b${d}`, -d, [ep('edit_unread')])),
      ...[1, 2, 3, 4, 5, 6].map(d => session(`a${d}`, d, [])),
    ]
    const r = computeRecurrenceReport([adoption], sessions, new Date(T + 10 * DAY)).entries[0]!
    assert.deepEqual([r.before.affectedSessions, r.before.sessions, r.after.affectedSessions, r.after.sessions], [6, 6, 0, 6])
    assert.equal(r.verdict, '有效')
  })

  it('reports insufficient data with few sessions after adoption', () => {
    const sessions = [session('b1', -1, [ep('edit_unread')]), session('a1', 1, [])]
    assert.equal(computeRecurrenceReport([adoption], sessions, new Date(T + 2 * DAY)).entries[0]!.verdict, '数据不足')
  })

  it('matches corrections by feedback pattern and lists new topics after adoption', () => {
    const withPattern: AdoptionRecord = { ...adoption, topicKeys: [], feedbackPattern: '先回答' }
    const corr = ep('user_correction', { failedAction: { toolName: 'bash', args: {}, userFeedback: '先回答我的问题' } })
    const sessions = [session('b1', -1, [corr]), session('a1', 1, [ep('edit_no_match')])]
    const report = computeRecurrenceReport([withPattern], sessions, new Date(T + 2 * DAY))
    assert.equal(report.entries[0]!.before.affectedSessions, 1)
    assert.deepEqual(report.newTopicsAfterAdoption.map(t => t.topicKey), ['invariant|edit_no_match|old_string_not_found'])
  })
})

describe('adoption ledger', () => {
  it('appends and reads records', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-adopt-'))
    try {
      const rec: AdoptionRecord = { adoptedAt: 'x', patchId: 'p', scope: 'user', projectKey: null, target: 'preferences.md', contentPreview: 'c', topicKeys: [] }
      appendAdoption(dir, rec)
      appendAdoption(dir, { ...rec, patchId: 'q' })
      assert.deepEqual(readAdoptions(dir).map(r => r.patchId), ['p', 'q'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('review lessons', () => {
  it('summarizes decisions, rejection reasons and recent misses', async () => {
    const { summarizeReviewLessons } = await import('../src/evolution/review-log.ts')
    const base = { timestamp: 't', by: 'human' as const, scope: 'domain', target: '1_declarative_memory.md' }
    const text = summarizeReviewLessons([
      { ...base, patchId: 'a', decision: 'approve', contentPreview: '- 好条目' },
      { ...base, patchId: 'b', decision: 'reject', contentPreview: '- 模型 X 不可用', reasons: ['事实错误'], note: '实际可用' },
    ])
    assert.match(text, /共 2 条/)
    assert.match(text, /事实错误（1）/)
    assert.match(text, /\[reject\].*模型 X 不可用.*备注：实际可用/)
    assert.equal(summarizeReviewLessons([]), '')
    // What the plugin turned down by itself is not the user's opinion.
    const automatic = summarizeReviewLessons([{ ...base, by: 'gate', patchId: 'c', decision: 'reject', contentPreview: '- 端口 8080', note: '事实错误' }])
    assert.match(automatic, /^自动审核共 1 条/)
    assert.doesNotMatch(automatic, /用户|人工/)
  })
})

describe('memory lifecycle', () => {
  it('flags old dated facts and old conditional entries, but not fresh ones', async () => {
    const { findLifecycleCandidates } = await import('../src/evolution/lifecycle.ts')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-life-'))
    try {
      fs.mkdirSync(path.join(dir, 'projects', 'p-1'), { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'projects', 'p-1', '1_declarative_memory.md'),
        [
          '## Project Declarative Memory',
          '- 网关模型 X 暂不可用（记录于 2026-09-01；网关恢复后失效）',
          '- 网关模型 Y 暂不可用（记录于 2026-10-20；网关恢复后失效）',
          '- 部署优先级：在 admin 逐用户部署完成之前，先不要修改 403 分支',
          '- 8022 是 ECS 部署机',
        ].join('\n'),
      )
      const adoptions: AdoptionRecord[] = [
        { adoptedAt: '2026-10-01T00:00:00Z', patchId: 'p4', scope: 'domain', projectKey: 'p-1', target: '1_declarative_memory.md', contentPreview: '部署优先级：在 admin 逐用户部署完成之前', topicKeys: [] },
      ]
      const c = findLifecycleCandidates(dir, adoptions, undefined, { now: new Date('2026-10-27T00:00:00Z') })
      assert.equal(c.length, 2)
      assert.match(c[0]!.reason, /记录于 2026-09-01/)
      assert.match(c[1]!.reason, /带期限的条目/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('understanding curve', () => {
  it('scores periods against the baseline and attributes drops to covered topics', async () => {
    const { computeUnderstandingCurve, MIN_PERIOD_TURNS, understandingIndex } = await import('../src/evolution/understanding.ts')
    assert.equal(understandingIndex({ R: 0.2, C: 2, E: 1 }, { R: 0.2, C: 2, E: 1 }), 0)
    assert.equal(understandingIndex({ R: 0.2, C: 2, E: 0 }, { R: 0.1, C: 1, E: 5 }), 50) // E ignored: zero baseline
    const t0 = Date.parse('2026-10-27T00:00:00Z')
    const s = (id: string, day: number, signals: string[], turns = 80, projectKey = 'p-1') => ({
      sessionId: id, projectKey, createdAt: t0 + day * DAY, interactive: true, turns, toolCalls: 20,
      episodes: signals.map(sig => ({
        topicKey: sig === 'edit_unread'
          ? 'invariant|edit_unread|file_not_read_before_modify'
          : sig === 'req_correction'
            ? 'p-1|user_correction|domain_correction:project_requirement'
            : `x|${sig}`,
        signalType: (sig === 'req_correction' ? 'user_correction' : sig) as any,
      })),
    })
    const summaries = [
      ...[1, 2, 3, 4].map(d => s(`b${d}`, -d, ['user_repeat', 'user_correction', 'req_correction', 'edit_unread'], 50, 'p-1')),
      // Week 1: 240 turns (>= 200) -> scored; has only requirement-feedback correction -> excluded from C & index
      ...[1, 2, 3].map(d => s(`a${d}`, d, ['req_correction'], 80, 'p-1')),
      // Week 2: 50 turns (< 200) -> insufficient data, index must be undefined
      s('a4', 9, ['user_repeat'], 50, 'p-2'),
    ]
    const adoption: AdoptionRecord = { adoptedAt: new Date(t0).toISOString(), patchId: 'p', scope: 'invariant', projectKey: null, target: 'guardrails.md', contentPreview: '', topicKeys: ['invariant|edit_unread|file_not_read_before_modify'] }
    const curve = computeUnderstandingCurve(summaries, [adoption], t0, new Date(t0 + 14 * DAY))
    assert.equal(MIN_PERIOD_TURNS, 200)
    // R is repeats per 100 turns: 4 repeats / 200 turns * 100 = 2
    assert.equal(curve.baseline.R, 2)
    // C counts only rule corrections (4 / 200 * 100 = 2), requirementCorrections tracked separately (4 / 200 * 100 = 2)
    assert.equal(curve.baseline.C, 2)
    assert.equal(curve.baseline.C_req, 2)
    assert.equal(curve.periods.length, 2)
    // Week 1 has 240 turns >= 200 and 0 rule corrections/repeats/errors -> index 100 (req_correction excluded)
    assert.equal(curve.periods[0]!.turns, 240)
    assert.equal(curve.periods[0]!.C, 0)
    assert.ok(curve.periods[0]!.C_req > 0)
    assert.equal(curve.periods[0]!.index, 100)
    // Week 2 has 50 turns < 200 -> index undefined
    assert.equal(curve.periods[1]!.turns, 50)
    assert.equal(curve.periods[1]!.index, undefined)
    // Per-project breakdown matches session totals
    const p1 = curve.byProject.find(r => r.projectKey === 'p-1')!
    const p2 = curve.byProject.find(r => r.projectKey === 'p-2')!
    assert.equal(p1.before.turns, 200)
    assert.equal(p1.after.turns, 240)
    assert.equal(p2.before.turns, 0)
    assert.equal(p2.after.turns, 50)
    assert.equal(p2.after.R, 2)
    assert.equal(curve.attribution.coveredBefore, 2)
    assert.equal(curve.attribution.coveredAfter, 0)
  })
})
