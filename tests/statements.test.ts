/**
 * Unit tests for "said once, never again" statement signals.
 */

import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import {
  buildStatementEpisodes,
  extractUserStatements,
  isNaturalLanguageClause,
  readStatementIndex,
  splitClauses,
  writeSessionStatements,
} from '../src/extractor/statements.ts'
import { clusterFrictionEpisodes } from '../src/evolution/cluster.ts'
import type { ParsedSessionV4 } from '../src/sessions/reader.ts'

function session(id: string, createdAt: number, messages: string[], extra: Partial<ParsedSessionV4['header']> = {}): ParsedSessionV4 {
  return {
    filePath: `/tmp/${id}`,
    projectDirName: 'p',
    header: { type: 'session', version: 4, id, createdAt, cwd: '/tmp/proj-a', isSeeded: false, delegationDepth: 0, agentPreset: 'standard', ...extra },
    inheritedCutoffSeq: -1,
    events: messages.map((m, i) => ({ type: 'user/message', seq: i + 1, time: createdAt + i, data: { source: { kind: 'user' }, content: [{ type: 'text', text: m }] } })),
  }
}

describe('statement extraction', () => {
  it('keeps natural-language clauses and drops pasted output, commands and paths', () => {
    assert.equal(isNaturalLanguageClause('不执行 git 命令，日志写到 docs 目录下面'), true)
    assert.equal(isNaturalLanguageClause('root@host:~# systemctl restart gateway'), false)
    assert.equal(isNaturalLanguageClause('sudo -u oneclaw-gw git -C /srv/oneclaw fetch origin'), false)
    assert.equal(isNaturalLanguageClause('"users": [ { "id": 1 } ]'), false)
    assert.deepEqual(splitClauses('要求：\n1. 先写测试、确认失败；2. 不执行 git 命令；'), ['要求：', '先写测试、确认失败；', '不执行 git 命令；'].filter(c => c.length >= 8))
  })

  it('ignores one-shot headless sessions, which carry no agent preset', () => {
    assert.equal(extractUserStatements(session('s', 1, ['只回复两个字：正常，不要调用任何工具'], { agentPreset: undefined })).length, 0)
  })

  it('ignores subagent sessions and pasted logs', () => {
    assert.equal(extractUserStatements(session('s', 1, ['先写测试、确认失败，再写实现'], { delegationDepth: 1 })).length, 0)
    const log = Array.from({ length: 10 }, (_, i) => `Oct 05 11:17:3${i} host systemd[1]: started unit ${i}`).join('\n')
    assert.equal(extractUserStatements(session('s', 1, [log])).length, 0)
  })
})

describe('repeat detection', () => {
  it('turns a clause said in an earlier session into one user_repeat cluster per project', () => {
    const a = extractUserStatements(session('s1', 1000, ['请执行计划。先写测试、确认失败，再写实现、确认通过；不执行 git 命令；']))
    const b = extractUserStatements(session('s2', 2000, ['继续下一个里程碑。先写测试，确认失败，再写实现，确认通过；不执行git命令；']))
    const eps = buildStatementEpisodes(b, a)
    const repeats = eps.filter(e => e.signalType === 'user_repeat')
    assert.equal(repeats.length, 2)
    assert.equal(repeats[0]!.meta?.repeatSessions, 2)
    const clusters = clusterFrictionEpisodes(repeats)
    assert.equal(clusters.length, 1)
    assert.equal(clusters[0]!.representatives.length, 2)
    assert.equal(buildStatementEpisodes(a, []).filter(e => e.signalType === 'user_repeat').length, 0)
  })

  it('marks explicit lasting requests as user_statement', () => {
    const st = extractUserStatements(session('s1', 1, ['以后这类分析一定要调用 report-runner 来跑']))
    assert.deepEqual(buildStatementEpisodes(st, []).map(e => e.signalType), ['user_statement'])
  })

  it('detects English lasting requests, but not plain observations', () => {
    const lasting = extractUserStatements(session('s1', 1, ['From now on, always run the linter before committing.']))
    assert.deepEqual(buildStatementEpisodes(lasting, []).map(e => e.signalType), ['user_statement'])
    const observation = extractUserStatements(session('s2', 1, ['The build always fails on the CI runners today.']))
    assert.deepEqual(buildStatementEpisodes(observation, []).map(e => e.signalType), [])
  })

  it('detects English repeats by word bigrams without matching unrelated sentences', () => {
    const a = extractUserStatements(session('e1', 1000, ['Run the unit tests before you commit any change.']))
    const b = extractUserStatements(session('e2', 2000, ['Please run the unit tests before you commit any change.']))
    assert.equal(buildStatementEpisodes(b, a).filter(e => e.signalType === 'user_repeat').length, 1)
    const c = extractUserStatements(session('e3', 3000, ['Please update the readme with the new install steps.']))
    assert.equal(buildStatementEpisodes(c, a).filter(e => e.signalType === 'user_repeat').length, 0)
  })

  it('splits English sentences into clauses', () => {
    assert.deepEqual(splitClauses('Use pnpm for installs. Never use npm here.'), ['Use pnpm for installs.', 'Never use npm here.'])
  })

  it('replaces a session in the index on re-extraction', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-stmt-'))
    try {
      const st = extractUserStatements(session('s1', 1, ['先写测试、确认失败，再写实现']))
      writeSessionStatements(dir, 's1', st)
      writeSessionStatements(dir, 's1', st)
      assert.equal(readStatementIndex(dir).length, st.length)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
