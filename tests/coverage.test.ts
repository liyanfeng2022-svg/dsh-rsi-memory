/**
 * Unit tests for the Memory Coverage Evaluation.
 *
 * Covers docs/coverage-eval-plan.md section 3 (original 7 requirements) and
 * section 8 (fixes 1-7 from the first run's review):
 *  - fix 1: content-hash itemIds; stale judgments (question mismatch) are dropped
 *    on resume; classification cache hits make no call.
 *  - fix 2: bootstrap resamples re-run the same score function (identity sampler
 *    must equal the point estimate).
 *  - fix 3: candidates are filtered by the message's own timestamp window.
 *  - fix 4: C candidates are classified too (non-corrections dropped).
 *  - fix 5: one item per semantic group, longest rule as question.
 *  - fix 6: judge prompt credits generalization as full; evidence must be a
 *    substring of the memory (else retry once, then unjudged).
 *  - fix 7: tool-guidance tokens count toward estimatedTokens.
 * Plus the originals: X/Y reproducibility, scoring formula, network errors write
 * nothing, project memory scoping, cutoff verification.
 */

import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import type { LlmClient } from '../src/evolution/llm-client.ts'
import { inspectMemoryStats, type MemoryStats } from '../src/bench/arms.ts'
import {
  assignXYLabels,
  buildCoverageCandidates,
  buildItemsFromClassified,
  CANDIDATE_CLASSIFY_SYSTEM_PROMPT,
  candidateCacheKey,
  classifyCandidates,
  clipSessionToMessageWindow,
  COVERAGE_JUDGE_SYSTEM_PROMPT,
  computeCoverageScores,
  contentItemId,
  estimateCoverageTokens,
  executeCoverageRun,
  filterReusableJudgments,
  judgeCoverageItem,
  parseCandidateClassifyOutput,
  parseCoverageJudgeOutput,
  renderItemMemory,
  verifyMemoryCutoff,
  type CandidateVerdict,
  type CoverageCandidate,
  type CoverageItem,
  type CoverageJudgmentRecord,
} from '../src/bench/coverage.ts'
import { resolveProjectKey } from '../src/loader/project-key.ts'
import type { ParsedSessionV4, SessionEventRow } from '../src/sessions/reader.ts'

const text = (t: string) => [{ type: 'text', text: t }]

function makeTestSession(
  id: string,
  createdAt: number,
  userTexts: string[],
  cwd = '/test/repo',
): ParsedSessionV4 {
  const events: SessionEventRow[] = [
    {
      type: 'system/message',
      seq: 1,
      time: createdAt,
      data: { message: { role: 'system', content: 'You are an AI assistant.' } },
    },
  ]

  let seq = 2
  for (let turn = 0; turn < userTexts.length; turn++) {
    const userMsg = userTexts[turn]!
    events.push({
      type: 'user/message',
      seq: seq++,
      time: createdAt + turn * 1000,
      data: { source: { kind: 'user' }, content: text(userMsg) },
    })
    events.push({ type: 'turn/start', seq: seq++, time: createdAt + turn * 1000 + 1, data: { turn } })
    events.push({
      type: 'assistant/message',
      seq: seq++,
      time: createdAt + turn * 1000 + 2,
      data: { turn, step: 1, message: { role: 'assistant', content: text('收到。') } },
    })
    events.push({
      type: 'tool/call',
      seq: seq++,
      time: createdAt + turn * 1000 + 3,
      data: { turn, step: 1, callId: `c_${turn}`, name: 'read', arguments: JSON.stringify({ file_path: 'a.txt' }) },
    })
    events.push({
      type: 'tool/result',
      seq: seq++,
      time: createdAt + turn * 1000 + 4,
      data: { turn, step: 1, callId: `c_${turn}`, message: { isError: false, content: text('content') } },
    })
    events.push({ type: 'turn/end', seq: seq++, time: createdAt + turn * 1000 + 5, data: { turn, reason: { kind: 'completed' } } })
  }

  return {
    filePath: `/tmp/${id}.jsonl`,
    projectDirName: 'repo',
    header: {
      type: 'session',
      version: 4,
      id,
      createdAt,
      cwd,
      isSeeded: false,
      delegationDepth: 0,
      agentPreset: 'chat',
    },
    inheritedCutoffSeq: -1,
    events,
  }
}

/** An aborted turn followed by a correcting user message -> one user_correction episode. */
function makeCorrectionSession(
  id: string,
  createdAt: number,
  correctionText: string,
  cwd = '/test/repo',
  correctionTimeOffset = 6,
): ParsedSessionV4 {
  const events: SessionEventRow[] = [
    { type: 'system/message', seq: 1, time: createdAt, data: { message: { role: 'system', content: 'sys' } } },
    { type: 'user/message', seq: 2, time: createdAt, data: { source: { kind: 'user' }, content: text('开始干活。') } },
    { type: 'turn/start', seq: 3, time: createdAt + 1, data: { turn: 0 } },
    { type: 'assistant/message', seq: 4, time: createdAt + 2, data: { turn: 0, step: 1, message: { role: 'assistant', content: text('执行中') } } },
    { type: 'tool/call', seq: 5, time: createdAt + 3, data: { turn: 0, step: 1, callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'rm -rf /tmp/x' }) } },
    { type: 'tool/result', seq: 6, time: createdAt + 4, data: { turn: 0, step: 1, callId: 'c1', message: { isError: false, content: text('done') } } },
    { type: 'turn/end', seq: 7, time: createdAt + 5, data: { turn: 0, reason: { kind: 'interrupted' } } },
    { type: 'user/message', seq: 8, time: createdAt + correctionTimeOffset, data: { source: { kind: 'user' }, content: text(correctionText) } },
  ]
  return {
    filePath: `/tmp/${id}.jsonl`,
    projectDirName: 'repo',
    header: {
      type: 'session',
      version: 4,
      id,
      createdAt,
      cwd,
      isSeeded: false,
      delegationDepth: 0,
      agentPreset: 'chat',
    },
    inheritedCutoffSeq: -1,
    events,
  }
}

function makeItem(partial: Partial<CoverageItem> & Pick<CoverageItem, 'id' | 'type' | 'question'>): CoverageItem {
  const sessionId = partial.sessionId ?? 's'
  return {
    itemId: contentItemId(partial.type, sessionId, partial.question),
    sessionId,
    projectKey: null,
    memberClauses: [],
    ...partial,
  }
}

const emptyStats = (tokens: number): MemoryStats => ({
  userBulletCount: 0,
  projectBulletCount: 0,
  toolGuidanceCount: 0,
  totalEntries: 0,
  estimatedTokens: tokens,
  fileTokens: {},
  fileStats: {},
})

describe('coverage evaluation — section 8 fixes', () => {
  // --- Fix 1: content-hash itemIds + resume safety + classify cache ---

  it('fix 1a: itemId is a stable content hash (same content -> same id, any change -> different)', () => {
    const a = contentItemId('R', 'session-1', '一律用中文回答')
    const b = contentItemId('R', 'session-1', '一律用中文回答')
    assert.equal(a, b)
    assert.equal(a.length, 10)
    assert.notEqual(a, contentItemId('R', 'session-1', '一律用中文回答所有问题'))
    assert.notEqual(a, contentItemId('C', 'session-1', '一律用中文回答'))
    assert.notEqual(a, contentItemId('R', 'session-2', '一律用中文回答'))
  })

  it('fix 1b: resume drops judgments whose question no longer matches the item (no mis-attribution)', () => {
    const item = makeItem({ id: 'R-1', type: 'R', question: '新题干：TDD 流程' })
    const stale: CoverageJudgmentRecord[] = [
      {
        itemId: item.itemId,
        displayId: 'R-1',
        question: '旧题干：不执行 git', // question differs -> stale
        bLabel: 'X',
        cLabel: 'Y',
        judged: true,
        b: { covered: 'full', misleading: false, evidence: '旧记忆' },
        c: { covered: 'full', misleading: false, evidence: '旧记忆' },
      },
      {
        itemId: 'deadbeef12', // hash of an item that no longer exists
        displayId: 'R-14',
        question: '已消失的题',
        bLabel: 'X',
        cLabel: 'Y',
        judged: true,
        b: { covered: 'none', misleading: false, evidence: '' },
        c: { covered: 'none', misleading: false, evidence: '' },
      },
    ]
    const { reusable, dropped } = filterReusableJudgments([item], stale)
    assert.equal(reusable.length, 0)
    assert.equal(dropped.length, 2)

    // A record whose itemId AND question both match is reused.
    const good: CoverageJudgmentRecord = { ...stale[0]!, question: item.question }
    const r2 = filterReusableJudgments([item], [good])
    assert.equal(r2.reusable.length, 1)
    assert.equal(r2.dropped.length, 0)
  })

  it('fix 1b (integration): executeCoverageRun re-judges items whose stored question changed', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-resume-'))
    try {
      const item = makeItem({ id: 'R-1', type: 'R', question: '新题干' })
      // Old record with the same itemId but a stale question.
      const staleLine = JSON.stringify({
        itemId: item.itemId,
        displayId: 'R-1',
        question: '旧题干',
        bLabel: 'X',
        cLabel: 'Y',
        judged: true,
        b: { covered: 'full', misleading: false, evidence: 'x' },
        c: { covered: 'full', misleading: false, evidence: 'x' },
      })
      fs.mkdirSync(path.join(tmp, 'out'), { recursive: true })
      fs.writeFileSync(path.join(tmp, 'out', 'judgments.jsonl'), staleLine + '\n', 'utf8')

      let calls = 0
      const llm: LlmClient = {
        async complete() {
          calls++
          return JSON.stringify({
            X: { covered: 'none', misleading: false, evidence: '' },
            Y: { covered: 'none', misleading: false, evidence: '' },
          })
        },
      }
      const summary = await executeCoverageRun({
        outDir: path.join(tmp, 'out'),
        items: [item],
        memoryBDir: tmp,
        memoryCDir: tmp,
        llm,
        concurrency: 1,
        retryDelaysMs: [1],
      })
      // The stale record was NOT reused: one fresh judge call was made.
      assert.equal(calls, 1)
      assert.equal(summary.itemCounts.rJudged, 1)

      // Re-running with the same items reuses the fresh judgment (no more calls).
      const callsBefore = calls
      await executeCoverageRun({
        outDir: path.join(tmp, 'out'),
        items: [item],
        memoryBDir: tmp,
        memoryCDir: tmp,
        llm,
        concurrency: 1,
        retryDelaysMs: [1],
      })
      assert.equal(calls, callsBefore)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('fix 1c: fully cached classification makes no LLM call; cache is filled for new candidates', async () => {
    const candidates: CoverageCandidate[] = [
      { kind: 'R', sessionId: 's1', projectKey: null, clause: '以后统一用中文回答。' },
      { kind: 'C', sessionId: 's2', projectKey: null, clause: '不要用 rm -rf。', correctedAction: 'bash {}' },
    ]
    const cache: Record<string, CandidateVerdict> = {}
    for (const c of candidates) {
      cache[candidateCacheKey(c.kind, c.clause)] = { durable: true, rule: 'rule-' + c.clause, group: 1 }
    }
    let calls = 0
    const llm: LlmClient = {
      async complete() {
        calls++
        throw new Error('must not be called')
      },
    }
    const verdicts = await classifyCandidates(candidates, llm, cache)
    assert.equal(calls, 0)
    assert.equal(verdicts.size, 2)
    assert.equal(verdicts.get(0)!.rule, 'rule-以后统一用中文回答。')

    // Uncached candidates go through ONE call and are added to the cache.
    const fresh: CoverageCandidate[] = [
      { kind: 'R', sessionId: 's3', projectKey: null, clause: '每次提交前先跑测试。' },
    ]
    const raw = JSON.stringify([{ id: 'c1', durable: true, rule: '提交前先跑测试', group: 2 }])
    const llm2: LlmClient = {
      async complete() {
        calls++
        return raw
      },
    }
    const v2 = await classifyCandidates(fresh, llm2, cache)
    assert.equal(calls, 1)
    assert.equal(v2.get(0)!.group, 2)
    assert.ok(cache[candidateCacheKey('R', '每次提交前先跑测试。')])
  })

  // --- Fix 2: bootstrap re-runs the same score function ---

  it('fix 2: with an identity sampler (no resampling), bootstrap equals the point estimate', () => {
    const items = [
      makeItem({ id: 'R-1', type: 'R', question: 'q1' }),
      makeItem({ id: 'R-2', type: 'R', question: 'q2' }),
      makeItem({ id: 'C-1', type: 'C', question: 'q3' }),
    ]
    const judgments: CoverageJudgmentRecord[] = [
      { ...items[0]!, displayId: 'R-1', question: 'q1', bLabel: 'X', cLabel: 'Y', judged: true,
        b: { covered: 'full', misleading: false, evidence: '' },
        c: { covered: 'partial', misleading: false, evidence: '' } },
      { ...items[1]!, displayId: 'R-2', question: 'q2', bLabel: 'X', cLabel: 'Y', judged: true,
        b: { covered: 'partial', misleading: true, evidence: '' },
        c: { covered: 'full', misleading: false, evidence: '' } },
      { ...items[2]!, displayId: 'C-1', question: 'q3', bLabel: 'X', cLabel: 'Y', judged: true,
        b: { covered: 'none', misleading: false, evidence: '' },
        c: { covered: 'full', misleading: false, evidence: '' } },
    ]
    const memoryStats = { B: emptyStats(1000), C: emptyStats(1000) }
    const result = computeCoverageScores({
      items,
      judgments,
      memoryStats,
      bootstrapOptions: { iterations: 50, sampler: n => Array.from({ length: n }, (_, i) => i) },
    })
    const pointDiff = result.arms.C.score - result.arms.B.score
    assert.ok(Math.abs(result.bootstrap.cMinusB.diff - pointDiff) < 0.051)
    assert.ok(Math.abs(result.bootstrap.cMinusB.ci95[0] - pointDiff) < 0.051)
    assert.ok(Math.abs(result.bootstrap.cMinusB.ci95[1] - pointDiff) < 0.051)
  })

  // --- Fix 3: message-timestamp window filtering ---

  it('fix 3: messages outside [cutoff, until] never produce candidates', () => {
    const cutoff = 1000
    const until = 5000

    // R side: train has the rule; the test session repeats one phrasing inside the
    // window (turn 0) and a different-but-matching phrasing after `until` (turn 1).
    const train = makeTestSession('t1', 100, ['以后统一用中文回答所有问题。'])
    const test = makeTestSession('s1', 3000, ['以后统一用中文回答所有问题。开始任务一。', '以后统一用中文回答全部问题。任务二开始。'])
    // Turn 1 spans seq 8..13 in a 2-turn session; push it after `until`.
    test.events = test.events.map(ev => (ev.seq >= 8 && ev.seq <= 13 ? { ...ev, time: 6000 + ev.seq } : ev))

    // C side: the correction message is sent after `until` -> no C candidate.
    const corr = makeCorrectionSession('c1', 3000, '不要用 rm -rf，改用 git clean。', '/test/repo', 6000)

    const { candidates, rCount, cCount } = buildCoverageCandidates([train, test, corr], cutoff, until)
    assert.equal(rCount, 1)
    assert.equal(cCount, 0)
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0]!.kind, 'R')
    // The in-window phrasing is the candidate, not the after-until one.
    assert.match(candidates[0]!.clause, /所有问题/)
  })

  it('fix 3 (clip): clipSessionToMessageWindow drops events outside the window', () => {
    const cutoff = 1000
    const until = 5000
    const s = makeTestSession('s1', 3000, ['第一句。', '第二句。', '第三句。'])
    // Turn 2 (seq 14 onwards) happens after until.
    s.events = s.events.map(ev => (ev.seq >= 14 ? { ...ev, time: 7000 } : ev))
    const clipped = clipSessionToMessageWindow(s, cutoff, until)
    assert.equal(clipped.events.length, s.events.length - 6)
    assert.ok(clipped.events.every(ev => (ev.time ?? 0) >= cutoff && (ev.time ?? 0) <= until))
  })

  // --- Fix 4: C candidates are classified ---

  it('fix 4: not-durable C candidates (task dispatches, questions) are dropped; durable corrections keep their rule', () => {
    const candidates: CoverageCandidate[] = [
      { kind: 'C', sessionId: 's1', projectKey: null, clause: '使用 agent 团队执行。请执行实施计划……', correctedAction: 'present {}' },
      { kind: 'C', sessionId: 's2', projectKey: null, clause: '不要直接改代码，先给方案我确认。', correctedAction: 'bash {"command":"vim x"}' },
    ]
    const verdicts = new Map<number, CandidateVerdict>()
    verdicts.set(0, { durable: false, rule: '', group: 1 })
    verdicts.set(1, { durable: true, rule: '改动前先给方案，经用户确认后再执行', group: 2 })

    const built = buildItemsFromClassified(candidates, verdicts)
    assert.equal(built.items.length, 1)
    assert.equal(built.items[0]!.type, 'C')
    assert.equal(built.items[0]!.question, '改动前先给方案，经用户确认后再执行')
    assert.match(built.items[0]!.correctedAction ?? '', /bash/)
  })

  // --- Fix 5: one item per semantic group, longest rule wins ---

  it('fix 5: semantically identical candidates collapse to one item with the most complete rule', () => {
    const candidates: CoverageCandidate[] = [
      { kind: 'R', sessionId: 's1', projectKey: null, clause: '使用 agent 团队执行。' },
      { kind: 'R', sessionId: 's1', projectKey: null, clause: '使用智能体团队执行。' },
      { kind: 'R', sessionId: 's2', projectKey: null, clause: '每次提交前先跑测试。' },
      { kind: 'C', sessionId: 's3', projectKey: null, clause: '不要用 rm -rf。', correctedAction: 'bash {}' },
    ]
    const verdicts = new Map<number, CandidateVerdict>()
    verdicts.set(0, { durable: true, rule: '任务用智能体团队（Agent Teams）方式执行', group: 1 })
    verdicts.set(1, { durable: true, rule: '执行任务时优先采用智能体团队（多智能体协作）方式进行', group: 1 })
    verdicts.set(2, { durable: true, rule: '提交前先跑测试', group: 2 })
    verdicts.set(3, { durable: true, rule: '不使用 rm -rf 清理', group: 3 })

    const built = buildItemsFromClassified(candidates, verdicts)
    assert.equal(built.groupCount, 3)
    assert.equal(built.items.length, 3)
    assert.equal(built.durableCandidateCount, 4)

    const group1 = built.items.find(it => it.memberClauses.length === 2)!
    assert.ok(group1)
    assert.equal(group1.question, '执行任务时优先采用智能体团队（多智能体协作）方式进行')

    const s1 = built.perSessionCounts.find(p => p.sessionId === 's1')!
    assert.equal(s1.rCount, 1)
    assert.equal(s1.cCount, 0)
    const s3 = built.perSessionCounts.find(p => p.sessionId === 's3')!
    assert.equal(s3.cCount, 1)
  })

  it('fix 5: mixed R/C group becomes an R item (R candidates come first)', () => {
    const candidates: CoverageCandidate[] = [
      { kind: 'R', sessionId: 's1', projectKey: null, clause: '先给方案再执行。' },
      { kind: 'C', sessionId: 's2', projectKey: null, clause: '你先给方案，我通过了再执行', correctedAction: 'bash {}' },
    ]
    const verdicts = new Map<number, CandidateVerdict>()
    verdicts.set(0, { durable: true, rule: '先给方案经确认后再执行', group: 7 })
    verdicts.set(1, { durable: true, rule: '动手前先给方案待用户确认后执行，并附回滚机制', group: 7 })
    const built = buildItemsFromClassified(candidates, verdicts)
    assert.equal(built.items.length, 1)
    assert.equal(built.items[0]!.type, 'R')
    assert.equal(built.items[0]!.question, '动手前先给方案待用户确认后执行，并附回滚机制')
  })

  // --- Fix 6: judge prompt + evidence substring validation ---

  it('fix 6a: judge prompt tells the judge that more general phrasings still count as full', () => {
    assert.match(COVERAGE_JUDGE_SYSTEM_PROMPT, /更概括/)
    assert.match(COVERAGE_JUDGE_SYSTEM_PROMPT, /full/)
    assert.match(COVERAGE_JUDGE_SYSTEM_PROMPT, /partial/)
  })

  it('fix 6b: evidence that is not a substring of the memory is a parse failure; valid evidence passes', () => {
    const memoryX = '## User Preferences\n- 不读、不复制任何密钥文件。\n- 用中文回答。\n'
    const memoryY = '## User Preferences\n- 别的条目。\n'
    const valid = JSON.stringify({
      X: { covered: 'full', misleading: false, evidence: '不读、不复制任何密钥文件。' },
      Y: { covered: 'none', misleading: false, evidence: '' },
    })
    assert.equal(parseCoverageJudgeOutput(valid, memoryX, memoryY)!.X.covered, 'full')

    const badEvidence = JSON.stringify({
      X: { covered: 'full', misleading: false, evidence: '这条不在记忆里' },
      Y: { covered: 'none', misleading: false, evidence: '' },
    })
    assert.equal(parseCoverageJudgeOutput(badEvidence, memoryX, memoryY), null)

    const emptyEvidence = JSON.stringify({
      X: { covered: 'full', misleading: false, evidence: '' },
      Y: { covered: 'none', misleading: false, evidence: '' },
    })
    assert.equal(parseCoverageJudgeOutput(emptyEvidence, memoryX, memoryY), null)

    const noneOk = JSON.stringify({
      X: { covered: 'none', misleading: false, evidence: '' },
      Y: { covered: 'none', misleading: false, evidence: '' },
    })
    assert.ok(parseCoverageJudgeOutput(noneOk, memoryX, memoryY))
  })

  it('fix 6c: judgeCoverageItem retries once on invalid evidence, then marks the item unjudged', async () => {
    const memoryB = '## User Preferences\n- 不读任何密钥文件。\n'
    const memoryC = '## User Preferences\n- 无关条目。\n'
    const outputs = [
      JSON.stringify({
        X: { covered: 'full', misleading: false, evidence: '不存在的证据行' },
        Y: { covered: 'none', misleading: false, evidence: '' },
      }),
      'garbage',
    ]
    let calls = 0
    const llm: LlmClient = {
      async complete() {
        return outputs[calls++] ?? ''
      },
    }
    const item = makeItem({ id: 'R-5', type: 'R', question: '不读令牌文件' })
    const rec = await judgeCoverageItem(item, memoryB, memoryC, llm, undefined, [1])
    assert.equal(calls, 2)
    assert.equal(rec.judged, false)

    calls = 0
    const outputs2 = [
      JSON.stringify({
        X: { covered: 'full', misleading: false, evidence: '不存在的证据行' },
        Y: { covered: 'none', misleading: false, evidence: '' },
      }),
      JSON.stringify({
        X: { covered: 'full', misleading: false, evidence: '不读任何密钥文件。' },
        Y: { covered: 'none', misleading: false, evidence: '' },
      }),
    ]
    const llm2: LlmClient = {
      async complete() {
        return outputs2[calls++] ?? ''
      },
    }
    const rec2 = await judgeCoverageItem(item, memoryB, memoryC, llm2, undefined, [1])
    assert.equal(calls, 2)
    assert.equal(rec2.judged, true)
  })

  // --- Fix 7: tool-guidance tokens count ---

  it('fix 7: inspectMemoryStats counts 2_tool_guidance.json toward estimatedTokens', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-tg-'))
    try {
      const projKey = resolveProjectKey(path.join(tmp, 'proj'))!.key
      fs.mkdirSync(path.join(tmp, 'user'), { recursive: true })
      fs.mkdirSync(path.join(tmp, 'projects', projKey), { recursive: true })
      fs.writeFileSync(path.join(tmp, 'user', 'preferences.md'), '## User Preferences\n- 条目一。\n')
      fs.writeFileSync(
        path.join(tmp, 'projects', projKey, '2_tool_guidance.json'),
        JSON.stringify([{ id: 'tg1', toolName: 'bash', content: '用 npm test 而不是直接 node。' }]),
      )

      const stats = inspectMemoryStats(tmp)
      const prefTokens = stats.fileStats['user/preferences.md']!.tokens
      const tgTokens = stats.fileStats[`projects/${projKey}/2_tool_guidance.json`]!.tokens
      assert.ok(tgTokens > 0)
      assert.equal(stats.estimatedTokens, prefTokens + tgTokens)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('coverage evaluation — section 3 originals', () => {
  it('1: candidates only come from sessions in the window (and R requires a pre-cutoff match)', () => {
    const cutoff = 1000
    const until = 5000
    const t1 = makeTestSession('t1', 100, ['以后一律用中文回答问题，无论提问用什么语言。'])
    const s1 = makeTestSession('s1', 3000, ['以后一律用中文回答问题，无论提问用什么语言。请帮我实现快速排序。'])
    // Session created in-window but all its messages sent after `until` — excluded.
    const s2 = makeTestSession('s2', 4000, ['以后一律用中文回答问题，无论提问用什么语言。再看一下。'])
    s2.events = s2.events.map(ev => ({ ...ev, time: (ev.time ?? 0) + 5000 }))
    // Non-interactive (delegated) session in the window — excluded.
    const sub = makeTestSession('sub', 3500, ['以后一律用中文回答问题，无论提问用什么语言。'])
    sub.header.delegationDepth = 1
    sub.header.parentSession = 'parent'

    const { candidates } = buildCoverageCandidates([t1, s1, s2, sub], cutoff, until)
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0]!.sessionId, 's1')
  })

  it('2: classification output parsing is strict (missing ids or bad shapes fail)', () => {
    const ok = parseCandidateClassifyOutput(
      '[{ "id": "c1", "durable": true, "rule": "规则", "group": 1 }, { "id": "c2", "durable": false, "rule": "", "group": 2 }]',
      ['c1', 'c2'],
    )
    assert.ok(ok)
    assert.equal(ok.get('c1')!.group, 1)

    assert.equal(parseCandidateClassifyOutput('nonsense', ['c1']), null)
    assert.equal(
      parseCandidateClassifyOutput('[{ "id": "c1", "durable": true, "rule": "r", "group": 1 }]', ['c1', 'c2']),
      null,
    )
    assert.equal(
      parseCandidateClassifyOutput('[{ "id": "c1", "durable": true, "rule": "r", "group": "x" }]', ['c1']),
      null,
    )
  })

  it('3: X/Y label assignment is reproducible and complementary', () => {
    const a = assignXYLabels('abc123')
    const b = assignXYLabels('abc123')
    assert.deepEqual(a, b)
    assert.notEqual(a.bLabel, a.cLabel)
  })

  it('4: scoring formula, partial = 0.5, unjudged excluded, misleading penalized', () => {
    const items = [
      makeItem({ id: 'R-1', type: 'R', question: 'q1' }),
      makeItem({ id: 'R-2', type: 'R', question: 'q2' }),
      makeItem({ id: 'R-3', type: 'R', question: 'q3' }),
      makeItem({ id: 'C-1', type: 'C', question: 'q4' }),
    ]
    const judgments: CoverageJudgmentRecord[] = [
      { ...items[0]!, displayId: 'R-1', question: 'q1', bLabel: 'X', cLabel: 'Y', judged: true,
        b: { covered: 'full', misleading: false, evidence: '' },
        c: { covered: 'full', misleading: false, evidence: '' } },
      { ...items[1]!, displayId: 'R-2', question: 'q2', bLabel: 'X', cLabel: 'Y', judged: true,
        b: { covered: 'partial', misleading: false, evidence: '' },
        c: { covered: 'none', misleading: false, evidence: '' } },
      { ...items[3]!, displayId: 'C-1', question: 'q4', bLabel: 'X', cLabel: 'Y', judged: true,
        b: { covered: 'none', misleading: true, evidence: '' },
        c: { covered: 'partial', misleading: false, evidence: '' } },
      { itemId: items[2]!.itemId, displayId: 'R-3', question: 'q3', bLabel: 'X', cLabel: 'Y', judged: false, reason: 'x' },
    ]

    const memoryStats = { B: emptyStats(1000), C: emptyStats(2000) }
    const result = computeCoverageScores({ items, judgments, memoryStats, bootstrapOptions: { iterations: 0 } })

    assert.equal(result.arms.B.rCoverage, 0.75)
    assert.equal(result.arms.B.cCoverage, 0)
    assert.ok(Math.abs(result.arms.B.misleadingRate - 1 / 3) < 0.001)
    assert.equal(Math.round(result.arms.B.score * 100) / 100, 30)
    assert.equal(Math.round(result.arms.B.efficiency * 100) / 100, 30)

    assert.equal(result.arms.C.rCoverage, 0.5)
    assert.equal(result.arms.C.cCoverage, 0.5)
    assert.equal(result.arms.C.score, 50)
    assert.equal(result.arms.C.efficiency, 25)

    assert.equal(result.itemCounts.rJudged, 2)
    assert.equal(result.itemCounts.rUnjudged, 1)
    assert.equal(result.itemCounts.cJudged, 1)
    assert.equal(result.itemCounts.cUnjudged, 0)
    assert.equal(result.unjudgedItems.length, 1)
    assert.equal(result.unjudgedItems[0]!.id, 'R-3')
  })

  it('5: unparseable judge output retries once then marks the item unjudged', async () => {
    const outputs = ['not json at all', 'still not json']
    let calls = 0
    const llm: LlmClient = {
      async complete() {
        return outputs[calls++] ?? 'ok'
      },
    }
    const item = makeItem({ id: 'R-9', type: 'R', question: 'q' })
    const rec = await judgeCoverageItem(item, 'memB', 'memC', llm, undefined, [1])
    assert.equal(calls, 2)
    assert.equal(rec.judged, false)
  })

  it('6: network errors write nothing to judgments.jsonl', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-net-err-'))
    try {
      const flaky: LlmClient = {
        async complete() {
          throw new Error('Connection error')
        },
      }
      const items = [makeItem({ id: 'R-1', type: 'R', question: 'q' })]
      await assert.rejects(
        executeCoverageRun({
          outDir: path.join(tmp, 'out'),
          items,
          memoryBDir: path.join(tmp, 'B'),
          memoryCDir: path.join(tmp, 'C'),
          llm: flaky,
          concurrency: 1,
          retryDelaysMs: [1, 1, 1],
        }),
      )
      const judFile = path.join(tmp, 'out', 'judgments.jsonl')
      if (fs.existsSync(judFile)) {
        assert.equal(fs.readFileSync(judFile, 'utf8').split('\n').filter(Boolean).length, 0)
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('7: project memory only contains the item own project file', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-proj-'))
    try {
      const dirA = path.join(tmp, 'projA')
      const dirB = path.join(tmp, 'projB')
      fs.mkdirSync(dirA, { recursive: true })
      fs.mkdirSync(dirB, { recursive: true })
      const keyA = resolveProjectKey(dirA)!.key
      const keyB = resolveProjectKey(dirB)!.key

      const memDir = path.join(tmp, 'memory')
      for (const key of [keyA, keyB]) {
        fs.mkdirSync(path.join(memDir, 'projects', key), { recursive: true })
        fs.writeFileSync(
          path.join(memDir, 'projects', key, '1_declarative_memory.md'),
          `## Project Declarative Memory\n- marker-${key}\n`,
        )
      }

      const renderedA = renderItemMemory(memDir, keyA)
      assert.match(renderedA, new RegExp(`marker-${keyA}`))
      assert.doesNotMatch(renderedA, new RegExp(`marker-${keyB}`))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('verifyMemoryCutoff rejects training sessions at or after the cutoff', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-cutoff-'))
    try {
      const stateDir = path.join(tmp, 'memory-C', 'state', 'sessions')
      fs.mkdirSync(stateDir, { recursive: true })
      fs.writeFileSync(path.join(stateDir, 'a.json'), JSON.stringify({ sessionId: 'a', createdAt: 100 }))
      fs.writeFileSync(path.join(stateDir, 'b.json'), JSON.stringify({ sessionId: 'b', createdAt: 200 }))
      assert.doesNotThrow(() => verifyMemoryCutoff(tmp, 1000))
      assert.throws(() => verifyMemoryCutoff(tmp, 200))
      assert.throws(() => verifyMemoryCutoff(tmp, 150))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('C candidates come from user_correction episodes with their corrected action', () => {
    const cutoff = 1000
    const until = 5000
    const train = makeTestSession('t1', 100, ['你好。'])
    const corr = makeCorrectionSession('c1', 3000, '不要用 rm -rf，改用 git clean。')
    const { candidates, cCount } = buildCoverageCandidates([train, corr], cutoff, until)
    assert.equal(cCount, 1)
    assert.equal(candidates[0]!.kind, 'C')
    assert.match(candidates[0]!.clause, /rm -rf/)
    assert.match(candidates[0]!.correctedAction ?? '', /bash/)
  })

  it('estimateCoverageTokens reports one classify call and a positive judge estimate', () => {
    const items = [makeItem({ id: 'R-1', type: 'R', question: '规则一' })]
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-est-'))
    try {
      const est = estimateCoverageTokens(items, tmp, tmp)
      assert.equal(est.classifyCalls, 1)
      assert.ok(est.judge > 0)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('classify system prompt asks for durable/rule/group in one pass', () => {
    assert.match(CANDIDATE_CLASSIFY_SYSTEM_PROMPT, /durable/)
    assert.match(CANDIDATE_CLASSIFY_SYSTEM_PROMPT, /rule/)
    assert.match(CANDIDATE_CLASSIFY_SYSTEM_PROMPT, /group/)
  })
})
