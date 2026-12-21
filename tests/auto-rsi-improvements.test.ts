/**
 * Tests for zero-command automatic RSI improvements:
 * 1. Tool-invocation friction routing hint to `2_tool_guidance.json` + `/rsi-diag` count.
 * 2. Background cross-scope deduplication (`deduplicateCrossScopeMemory`) with numeric-override preservation.
 * 3. `edit` before/after diff capture (`originalPreview`) in `reviews.jsonl` & `summarizeReviewLessons`.
 */

import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { enqueuePendingPatch, handleApproveCommand } from '../src/commands/approve.ts'
import { buildDiagnosticReport } from '../src/commands/memory.ts'
import { deduplicateCrossScopeMemory } from '../src/evolution/compact.ts'
import { readReviewLog, summarizeReviewLessons } from '../src/evolution/review-log.ts'
import { initRsiRepo } from '../src/loader/rsi-repo.ts'
import { buildProposerUserPrompt } from '../src/prompts/propose.prompt.ts'
import type { ProposedPatch } from '../src/types.ts'

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

describe('zero-command automatic RSI improvements', () => {
  it('adds 2_tool_guidance.json routing hint for tool-invocation clusters and counts tool guidance in /rsi-diag', () => {
    const prompt = buildProposerUserPrompt({
      cluster: {
        clusterId: 'c-sqlite',
        clusterKey: 'domain:proj-1|command_retry_chain|bash|cmd:sqlite3:exit_1',
        scope: 'domain',
        projectKey: 'proj-1',
        signalType: 'command_retry_chain',
        toolName: 'bash',
        normalizedFeature: 'cmd:sqlite3:exit_1',
        severity: 'high',
        probeable: false,
        totalCount: 3,
        allEpisodeIds: ['ep-1', 'ep-2', 'ep-3'],
        sessionIds: ['s-1'],
        representatives: [],
      },
      currentMemoryFiles: { '1_declarative_memory.md': '' },
    })
    assert.match(prompt, /Target Hint:.*2_tool_guidance\.json/)

    const rsiDir = makeTmpDir('rsi-auto-guidance-')
    try {
      initRsiRepo(rsiDir)
      const projDir = path.join(rsiDir, 'projects', 'proj-1')
      fs.mkdirSync(projDir, { recursive: true })
      fs.writeFileSync(
        path.join(projDir, '2_tool_guidance.json'),
        JSON.stringify([{ id: 'rsi-sqlite', toolName: 'bash', content: 'Run .schema first' }], null, 2),
        'utf8',
      )
      const diag = buildDiagnosticReport(rsiDir, new Date('2026-12-11T12:00:00Z'))
      assert.match(diag, /工具引导（2_tool_guidance\.json）：共 1 条/)
      assert.match(diag, /工具引导1条/)
    } finally {
      fs.rmSync(rsiDir, { recursive: true, force: true })
    }
  })

  it('deduplicates redundant project entries covered by global memory while keeping numeric overrides', async () => {
    const rsiDir = makeTmpDir('rsi-auto-dedupe-')
    try {
      initRsiRepo(rsiDir)
      fs.writeFileSync(
        path.join(rsiDir, 'user', 'preferences.md'),
        [
          '## User Preferences',
          '',
          '- 改动较大或涉及多文件前先给出方案，待用户确认后再执行。',
          '- 运维预诊任务默认目标 ≤60 秒、≤2 次工具调用；无故障不做根因定位。',
        ].join('\n') + '\n',
        'utf8',
      )
      const projDir = path.join(rsiDir, 'projects', 'proj-a')
      fs.mkdirSync(projDir, { recursive: true })
      const memFile = path.join(projDir, '1_declarative_memory.md')
      fs.writeFileSync(
        memFile,
        [
          '## Project Declarative Memory',
          '',
          '- 改动较大或涉及多文件前先给出方案，待用户确认后再执行。',
          '- 运维预诊任务默认目标 ≤90 秒、≤4 次工具调用；无故障不做根因定位。',
          '- 本项目使用 SQLite 存储状态。',
        ].join('\n') + '\n',
        'utf8',
      )

      const removed = await deduplicateCrossScopeMemory(rsiDir)
      assert.equal(removed, 1)
      const after = fs.readFileSync(memFile, 'utf8')
      assert.doesNotMatch(after, /改动较大或涉及多文件前先给出方案/)
      assert.match(after, /≤90 秒、≤4 次工具调用/)
      assert.match(after, /本项目使用 SQLite 存储状态/)
    } finally {
      fs.rmSync(rsiDir, { recursive: true, force: true })
    }
  })

  it('records originalPreview on --edit approval and formats before/after diff in review lessons', async () => {
    const rsiDir = makeTmpDir('rsi-auto-editdiff-')
    try {
      initRsiRepo(rsiDir)
      const patch: ProposedPatch = {
        scope: 'domain',
        target: '1_declarative_memory.md',
        op: 'append',
        content: '- 勿爬取 Reddit（用户原话「不要爬 Reddit」）。',
        rationale: 'User forbade crawling Reddit.',
        evidenceEpisodeIds: ['ep-1'],
      }
      const rec = enqueuePendingPatch(rsiDir, 'c-reddit', 'proj-1', patch, new Date('2026-12-11T10:00:00Z'))
      const res = await handleApproveCommand(`${rec.id} --edit - 情报搜集勿爬取 Reddit 等科技社区站点。`, {
        rsiDir,
        reviewedBy: 'gate',
      })
      assert.equal(res.kind, 'success')
      const log = readReviewLog(rsiDir)
      assert.equal(log.length, 1)
      assert.equal(log[0]!.decision, 'edit')
      assert.match(log[0]!.originalPreview ?? '', /用户原话/)
      assert.match(log[0]!.contentPreview, /情报搜集勿爬取 Reddit/)

      const summary = summarizeReviewLessons(log)
      assert.match(summary, /原提议「.*用户原话.*」→ 改后「.*情报搜集勿爬取 Reddit.*」/)
    } finally {
      fs.rmSync(rsiDir, { recursive: true, force: true })
    }
  })
})
