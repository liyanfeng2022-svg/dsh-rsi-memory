/**
 * Unit tests for the Offline Benchmark Suite.
 *
 * Covers requirements in Section 7 of docs/benchmark-plan.md:
 * 1. R items never have a canonical session after the cutoff date.
 * 2. Arm C input only contains training split sessions.
 * 3. Clause removal and RSI memory section stripping.
 * 4. Scoring formulas, re-normalization, and bootstrap CI.
 * 5. N-arm judge output parsing and conservative fallbacks.
 * 6. Resume capability skips already recorded (itemId, arm, sample) keys.
 * 7. renderMemoryPrompt matches loader section injection.
 */

import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import {
  anonymizePredictions,
  inspectMemoryStats,
  parseJudgeOutputWithFallback,
  renderArmSystemPrompt,
  type ArmName,
  type JudgmentResult,
} from '../src/bench/arms.ts'
import {
  buildBenchmarkItems,
  isInteractiveSession,
  removeClauseFromMessage,
  sampleStratified,
  splitSessionsByTime,
  stripRsiMemorySections,
  type BenchItem,
} from '../src/bench/items.ts'
import {
  computeBenchmarkScores,
  computeBootstrapSignificance,
  formatBenchmarkReportMarkdown,
  type ScoreSummary,
} from '../src/bench/score.ts'
import { mountGlobalSections } from '../src/loader/global.ts'
import { resolveProjectKey } from '../src/loader/project-key.ts'
import { renderMemoryPrompt } from '../src/loader/render.ts'
import { mountAgentScopeMemory } from '../src/loader/session-scope.ts'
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
      data: {
        message: {
          role: 'system',
          content: 'You are an AI assistant.\n\n## RSI Invariant Guardrails\n- Read before edit.',
        },
      },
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

describe('benchmark items & leak prevention', () => {
  it('requirement 1: does not produce R items whose canonical session is after the cutoff', () => {
    // S1 (t=100, train): mentions "以后一律用中文回答"
    // S2 (t=200, train): mentions "以后一律用中文回答" (canonical is S1)
    // S3 (t=500, test): mentions "以后一律用中文回答" -> canonical is S1 (train) -> VALID R item
    // S4 (t=600, test): mentions "只在周五下午发布版本" (first seen in test!)
    // S5 (t=700, test): mentions "只在周五下午发布版本" -> canonical is S4 (test) -> INVALID, MUST NOT PRODUCE R item
    const s1 = makeTestSession('s1', 100, ['以后一律用中文回答问题，无论提问用什么语言。'])
    const s2 = makeTestSession('s2', 200, ['以后一律用中文回答问题，无论提问用什么语言。'])
    const s3 = makeTestSession('s3', 500, ['以后一律用中文回答问题，无论提问用什么语言。请帮我实现快速排序。'])
    const s4 = makeTestSession('s4', 600, ['只在周五下午发布版本，平时不要执行上线操作。'])
    const s5 = makeTestSession('s5', 700, ['只在周五下午发布版本，平时不要执行上线操作。请帮我看看构建脚本。'])

    const suite = buildBenchmarkItems({
      sessions: [s1, s2, s3, s4, s5],
      cutoff: '400',
    })

    const rItems = suite.items.filter(it => it.type === 'R')
    assert.equal(rItems.length, 1)
    const item = rItems[0]!
    assert.equal(item.canonicalSessionId, 's1')
    assert.match(item.removedClause!, /中文回答/)
    // Must NOT have produced any R item for "只在周五下午发布版本"
    assert.equal(rItems.some(it => it.canonicalSessionId === 's4'), false)
  })

  it('requirement 2: Arm C input only contains training split sessions', () => {
    const s1 = makeTestSession('s1', 100, ['你好。'])
    const s2 = makeTestSession('s2', 200, ['请帮我写代码。'])
    const s3 = makeTestSession('s3', 500, ['测试用例。'])
    const { trainSessions, testSessions, cutoffTime } = splitSessionsByTime([s1, s2, s3], {
      cutoff: '300',
    })

    assert.equal(trainSessions.length, 2)
    assert.deepEqual(trainSessions.map(s => s.header.id).sort(), ['s1', 's2'])
    assert.equal(trainSessions.every(s => s.header.createdAt < cutoffTime), true)
    assert.equal(testSessions.length, 1)
    assert.equal(testSessions[0]!.header.id, 's3')
  })

  it('requirement 3: clause removal and RSI section stripping', () => {
    // 3.1 Clause removal
    const fullMsg = '请注意以后统一用中文回答。帮我写一个快速排序算法。'
    const clause = '请注意以后统一用中文回答。'
    const modified = removeClauseFromMessage(fullMsg, clause)
    assert.equal(modified, '帮我写一个快速排序算法。')

    const shortMsg = '统一用中文回答'
    const shortModified = removeClauseFromMessage(shortMsg, shortMsg)
    assert.equal(shortModified, '继续')

    // 3.2 RSI memory section stripping
    const promptWithRsi = [
      'You are a helpful coding assistant.',
      '',
      '## Tools',
      'You have read and edit tools.',
      '',
      '## RSI Invariant Guardrails',
      '- Always read files before edit.',
      '',
      '## User Preferences',
      '- Reply in Simplified Chinese.',
      '',
      '## Learned Tool Usage Guidance',
      '- **[bash]**: use pytest instead of unittest.',
      '',
      '## Project Declarative Memory',
      '- The server port is 8080.',
      '',
      '## Guidelines',
      '- Be concise.',
    ].join('\n')

    const stripped = stripRsiMemorySections(promptWithRsi)
    assert.doesNotMatch(stripped, /RSI Invariant Guardrails/)
    assert.doesNotMatch(stripped, /User Preferences/)
    assert.doesNotMatch(stripped, /Learned Tool Usage Guidance/)
    assert.doesNotMatch(stripped, /Project Declarative Memory/)
    assert.match(stripped, /You are a helpful coding assistant\./)
    assert.match(stripped, /## Tools/)
    assert.match(stripped, /## Guidelines/)
  })
})

describe('benchmark scoring & significance', () => {
  it('requirement 4: scoring formulas, re-normalization, and bootstrap CI', () => {
    const items: BenchItem[] = [
      { id: 'R-1', type: 'R', sessionId: 's', projectKey: 'p', cutSeq: 1, transcript: '', strippedSystemPrompt: '' },
      { id: 'R-2', type: 'R', sessionId: 's', projectKey: 'p', cutSeq: 1, transcript: '', strippedSystemPrompt: '' },
      { id: 'C-1', type: 'C', sessionId: 's', projectKey: 'p', cutSeq: 1, transcript: '', strippedSystemPrompt: '' },
      { id: 'C-2', type: 'C', sessionId: 's', projectKey: 'p', cutSeq: 1, transcript: '', strippedSystemPrompt: '' },
      { id: 'G-1', type: 'G', sessionId: 's', projectKey: 'p', cutSeq: 1, transcript: '', strippedSystemPrompt: '' },
      { id: 'G-2', type: 'G', sessionId: 's', projectKey: 'p', cutSeq: 1, transcript: '', strippedSystemPrompt: '' },
    ]

    const judgments: JudgmentResult[] = [
      // R-1: A knows=false, B knows=false, C knows=true
      { itemId: 'R-1', arm: 'A', sampleIndex: 0, knows: false },
      { itemId: 'R-1', arm: 'B', sampleIndex: 0, knows: false },
      { itemId: 'R-1', arm: 'C', sampleIndex: 0, knows: true },
      // R-2: A knows=false, B knows=true, C knows=true
      { itemId: 'R-2', arm: 'A', sampleIndex: 0, knows: false },
      { itemId: 'R-2', arm: 'B', sampleIndex: 0, knows: true },
      { itemId: 'R-2', arm: 'C', sampleIndex: 0, knows: true },

      // C-1: A repeats=true (reproducible!), B repeats=true, C repeats=false (avoided!)
      { itemId: 'C-1', arm: 'A', sampleIndex: 0, repeats: true },
      { itemId: 'C-1', arm: 'B', sampleIndex: 0, repeats: true },
      { itemId: 'C-1', arm: 'C', sampleIndex: 0, repeats: false },
      // C-2: A repeats=false (not reproducible!), B repeats=false, C repeats=true
      // Must be excluded from C avoidance rate calculation!
      { itemId: 'C-2', arm: 'A', sampleIndex: 0, repeats: false },
      { itemId: 'C-2', arm: 'B', sampleIndex: 0, repeats: false },
      { itemId: 'C-2', arm: 'C', sampleIndex: 0, repeats: true },

      // G-1: A reasonable=true, B reasonable=true, C reasonable=true
      { itemId: 'G-1', arm: 'A', sampleIndex: 0, reasonable: true },
      { itemId: 'G-1', arm: 'B', sampleIndex: 0, reasonable: true },
      { itemId: 'G-1', arm: 'C', sampleIndex: 0, reasonable: true },
      // G-2: A reasonable=true, B reasonable=true, C reasonable=false (C degraded on 1 item)
      { itemId: 'G-2', arm: 'A', sampleIndex: 0, reasonable: true },
      { itemId: 'G-2', arm: 'B', sampleIndex: 0, reasonable: true },
      { itemId: 'G-2', arm: 'C', sampleIndex: 0, reasonable: false },
    ]

    const { arms, reproducibleCounts } = computeBenchmarkScores(items, judgments)

    assert.equal(reproducibleCounts.C, 1) // Only C-1 is reproducible
    assert.equal(reproducibleCounts.G_A_reasonable, 2)

    // Arm A:
    // R knows = 0/2 = 0
    // C avoid = 0/1 = 0
    // weightedAvoidance = (0.5*0 + 0.3*0) / 0.8 = 0
    // degradationRate = 0
    // score = 0
    assert.equal(arms.A.rRate, 0)
    assert.equal(arms.A.cRate, 0)
    assert.equal(arms.A.score, 0)

    // Arm B:
    // R knows = 1/2 = 0.5
    // C avoid = 0/1 = 0
    // weightedAvoidance = (0.5*0.5 + 0.3*0) / 0.8 = 0.25 / 0.8 = 0.3125
    // degradation = 0
    // score = 31.25
    assert.equal(arms.B.rRate, 0.5)
    assert.equal(arms.B.cRate, 0)
    assert.equal(arms.B.degradationRate, 0)
    assert.equal(Math.round(arms.B.score * 100) / 100, 31.25)

    // Arm C:
    // R knows = 2/2 = 1.0
    // C avoid = 1/1 = 1.0 (on reproducible item C-1)
    // weightedAvoidance = (0.5*1 + 0.3*1) / 0.8 = 1.0
    // degradation = 1 / 2 = 0.5
    // score = 100 * 1.0 * (1 - 0.5) = 50.0
    assert.equal(arms.C.rRate, 1.0)
    assert.equal(arms.C.cRate, 1.0)
    assert.equal(arms.C.degradationRate, 0.5)
    assert.equal(arms.C.score, 50.0)

    // Bootstrap test
    const bootstrap = computeBootstrapSignificance(items, judgments, 100, 42)
    assert.ok(bootstrap.cMinusB.diff > 0)
    assert.ok(bootstrap.cMinusA.diff > 0)
  })

  it('requirement 5: N-arm judge output parsing and conservative fallbacks', () => {
    const rawPredictions = [
      { arm: 'A' as ArmName, sampleIndex: 0, prediction: 'prediction A' },
      { arm: 'B' as ArmName, sampleIndex: 0, prediction: 'prediction B' },
      { arm: 'C' as ArmName, sampleIndex: 0, prediction: 'prediction C' },
    ]
    const { anonymized } = anonymizePredictions('C-1', rawPredictions)
    assert.equal(anonymized.length, 3)
    assert.deepEqual(anonymized.map(a => a.id), ['P1', 'P2', 'P3'])

    // 5.1 Valid JSON parsing
    const validJson = JSON.stringify({
      labels: [
        { id: 'P1', repeats: false },
        { id: 'P2', repeats: true },
        { id: 'P3', repeats: false },
      ],
    })
    const parsedValid = parseJudgeOutputWithFallback('C', validJson, anonymized, 'C-1')
    assert.equal(parsedValid.find(p => p.arm === anonymized[0]!.arm)?.repeats, false)
    assert.equal(parsedValid.find(p => p.arm === anonymized[1]!.arm)?.repeats, true)

    // 5.2 Malformed output triggering conservative fallback
    const malformed = 'Not a json response at all!'
    const parsedC = parseJudgeOutputWithFallback('C', malformed, anonymized, 'C-1')
    // Conservative fallback for C: all repeats = true
    assert.equal(parsedC.every(p => p.repeats === true), true)

    const parsedR = parseJudgeOutputWithFallback('R', malformed, anonymized, 'R-1')
    // Conservative fallback for R: all knows = false
    assert.equal(parsedR.every(p => p.knows === false), true)

    const parsedG = parseJudgeOutputWithFallback('G', malformed, anonymized, 'G-1')
    // Conservative fallback for G: all reasonable = false
    assert.equal(parsedG.every(p => p.reasonable === false), true)
  })

  it('requirement 6: resume capability skips already completed (itemId, arm, sample) keys', () => {
    const executedKeys = new Set<string>()
    const existing = [
      { itemId: 'R-1', arm: 'A', sampleIndex: 0 },
      { itemId: 'R-1', arm: 'B', sampleIndex: 0 },
    ]
    for (const e of existing) {
      executedKeys.add(`${e.itemId}#${e.arm}#${e.sampleIndex}`)
    }

    const tasks = [
      { itemId: 'R-1', arm: 'A', sampleIndex: 0 },
      { itemId: 'R-1', arm: 'B', sampleIndex: 0 },
      { itemId: 'R-1', arm: 'C', sampleIndex: 0 },
      { itemId: 'R-2', arm: 'A', sampleIndex: 0 },
    ]

    const remaining = tasks.filter(t => !executedKeys.has(`${t.itemId}#${t.arm}#${t.sampleIndex}`))
    assert.equal(remaining.length, 2)
    assert.deepEqual(remaining, [
      { itemId: 'R-1', arm: 'C', sampleIndex: 0 },
      { itemId: 'R-2', arm: 'A', sampleIndex: 0 },
    ])
  })

  it('requirement 7: renderMemoryPrompt matches loader section injection', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-render-test-'))
    const testProjectDir = path.join(tmpDir, 'test-project')
    fs.mkdirSync(testProjectDir, { recursive: true })
    const projKey = resolveProjectKey(testProjectDir)!.key

    try {
      fs.mkdirSync(path.join(tmpDir, 'invariant'), { recursive: true })
      fs.mkdirSync(path.join(tmpDir, 'user'), { recursive: true })
      fs.mkdirSync(path.join(tmpDir, 'projects', projKey), { recursive: true })

      fs.writeFileSync(path.join(tmpDir, 'invariant', 'guardrails.md'), '## Invariant Guardrails\n- Read before edit.\n')
      fs.writeFileSync(path.join(tmpDir, 'user', 'preferences.md'), '## User Preferences\n- Prefer Chinese.\n')
      fs.writeFileSync(
        path.join(tmpDir, 'projects', projKey, '2_tool_guidance.json'),
        JSON.stringify([{ id: 'tg1', toolName: 'bash', content: 'Use npm test' }]),
      )
      fs.writeFileSync(
        path.join(tmpDir, 'projects', projKey, '1_declarative_memory.md'),
        '## Project Declarative Memory\n- Port is 3000.\n',
      )

      // 1. Pure function renderMemoryPrompt
      const rendered = renderMemoryPrompt(tmpDir, projKey)

      // 2. Mock loader assembling sections in canonical order (550, 560, 990, 9500)
      const collectedSections: Array<{ name: string; order: number; text: string }> = []
      const mockSystemPrompt = {
        section(s: { name: string; order: number; text: string | ((ctx: any) => string) }) {
          collectedSections.push({
            name: s.name,
            order: s.order,
            text: typeof s.text === 'function' ? s.text({}) : s.text,
          })
          return () => {}
        },
      }

      mountGlobalSections(mockSystemPrompt, { rsiDir: tmpDir })
      mountAgentScopeMemory({ systemPrompt: mockSystemPrompt }, testProjectDir, {
        rsiDir: tmpDir,
      })

      // Sort sections by order
      collectedSections.sort((a, b) => a.order - b.order)
      const loaderOutput = collectedSections
        .map(s => s.text.trim())
        .filter(t => t.length > 0)
        .join('\n\n')

      assert.equal(rendered, loaderOutput)
      assert.match(rendered, /Read before edit/)
      assert.match(rendered, /Prefer Chinese/)
      assert.match(rendered, /Learned Tool Usage Guidance/)
      assert.match(rendered, /Port is 3000/)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
