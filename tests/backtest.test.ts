/**
 * Unit tests for the zero-token pending-patch backtest and the local review page.
 */

import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  backtestPatch,
  collectRecordedToolCalls,
  extractPatchCallPattern,
  type SplitData,
} from '../src/evolution/backtest.ts'
import { buildReviewItems, buildReviewPageHtml, deriveReviewFlags } from '../src/evolution/review-page.ts'
import type { ParsedSessionV4, SessionEventRow } from '../src/sessions/reader.ts'
import type { FrictionEpisode, PendingPatchRecord, ProposedPatch } from '../src/types.ts'

function call(seq: number, turn: number, callId: string, name: string, args: unknown): SessionEventRow {
  return { type: 'tool/call', seq, time: seq, data: { turn, step: 1, callId, name, arguments: JSON.stringify(args) } }
}

function result(seq: number, callId: string, text: string, isError = false): SessionEventRow {
  return {
    type: 'tool/result',
    seq,
    time: seq,
    data: { message: { toolCallId: callId, isError, content: [{ type: 'text', text }] } },
  }
}

function session(id: string, events: SessionEventRow[], seeded?: { cutoff: number }): ParsedSessionV4 {
  return {
    filePath: `/tmp/${id}/session.v4.jsonl`,
    projectDirName: 'p',
    header: {
      type: 'session',
      version: 4,
      id,
      createdAt: 1790000000000,
      cwd: '/tmp/proj',
      isSeeded: seeded !== undefined,
      delegationDepth: 0,
    },
    inheritedCutoffSeq: seeded?.cutoff ?? -1,
    events,
  }
}

function episode(sessionId: string, episodeId: string, snapshotSeq: number, signalType: FrictionEpisode['signalType']): FrictionEpisode {
  return {
    sessionId,
    episodeId,
    projectKey: 'proj-1',
    signalType,
    severity: 'high',
    probeable: false,
    ptc: false,
    snapshotSeq,
    failedAction: { toolName: 'bash', args: {} },
  }
}

function record(id: string, patch: Partial<ProposedPatch>, clusterId = 'c1'): PendingPatchRecord {
  return {
    id,
    clusterId,
    projectKey: 'proj-1',
    createdAt: '2026-10-26T00:00:00.000Z',
    status: 'pending',
    patch: {
      scope: 'domain',
      target: '1_declarative_memory.md',
      op: 'append',
      content: 'rule',
      rationale: 'why',
      evidenceEpisodeIds: ['e1'],
      ...patch,
    },
    diffPreview: '+ rule',
  }
}

describe('extractPatchCallPattern', () => {
  it('reads a guard rule from reflex guard content', () => {
    const { pattern } = extractPatchCallPattern(record('g', {
      target: '4_reflex_guards.json',
      content: JSON.stringify({ id: 'x', toolName: 'bash', argMatchPattern: { field: 'command', regex: '^pytest' } }),
    }).patch)
    assert.deepEqual(pattern, { source: 'guard', toolName: 'bash', field: 'command', regex: '^pytest' })
  })

  it('reads errorSignature.callPattern, and notes prompt-only patches', () => {
    const sigPatch = record('s', {
      errorSignature: { toolName: 'bash', callPattern: { field: 'command', badRegex: 'npm test', goodRegex: 'pnpm test' } },
    }).patch
    assert.equal(extractPatchCallPattern(sigPatch).pattern?.source, 'callPattern')
    assert.equal(extractPatchCallPattern(sigPatch).pattern?.goodRegex, 'pnpm test')
    assert.match(extractPatchCallPattern(record('p', { scope: 'user', target: 'preferences.md' }).patch).note ?? '', /prompt-only/)
  })
})

describe('collectRecordedToolCalls', () => {
  it('marks isError and non-zero bash exits as failed, and skips inherited seed events', () => {
    const s = session('s1', [
      call(1, 0, 'inh', 'bash', { command: 'inherited' }),
      result(2, 'inh', '[exit code: 1]'),
      call(3, 1, 'a', 'bash', { command: 'ok' }),
      result(4, 'a', 'fine\n[exit code: 0]'),
      call(5, 1, 'b', 'bash', { command: 'boom' }),
      result(6, 'b', 'oops\n[exit code: 2]'),
      call(7, 1, 'c', 'edit', { file_path: '/x' }),
      result(8, 'c', 'file has not been read', true),
    ], { cutoff: 2 })
    const calls = collectRecordedToolCalls(s)
    assert.deepEqual(calls.map(c => [c.seq, c.failed]), [[3, false], [5, true], [7, true]])
  })

  it('hides a password typed while logging in', () => {
    const calls = collectRecordedToolCalls(session('s2', [
      call(1, 1, 'a', 'bash', { command: "sshpass -p 'Harbor#771' ssh root@10.0.0.8 uptime" }),
      result(2, 'a', '[exit code: 0]'),
      call(3, 1, 'b', 'bash', { command: 'echo Harbor#771 > note.txt' }),
      result(4, 'b', '[exit code: 0]'),
    ]))
    assert.equal(calls.length, 2)
    assert.doesNotMatch(JSON.stringify(calls), /Harbor#771/)
  })
})

describe('backtestPatch', () => {
  const s = session('s1', [
    call(1, 1, 'a', 'bash', { command: 'ssh host "cd node_modules && ls"' }),
    result(2, 'a', '[exit code: 0]'),
    call(3, 1, 'b', 'bash', { command: 'ls' }),
    result(4, 'b', '[exit code: 0]'),
    call(5, 2, 'c', 'bash', { command: 'ssh host "cat node_modules/x"' }),
    result(6, 'c', '[exit code: 0]'),
    call(7, 3, 'd', 'bash', { command: 'ssh host "ls node_modules"' }),
    result(8, 'd', '[exit code: 1]'),
  ])
  // Correction episode whose snapshotSeq is the turn's last call (seq 3), not the bad call (seq 1).
  const episodes = [episode('s1', 'e1', 3, 'user_correction'), episode('s1', 'e2', 7, 'command_retry_chain')]
  const data: SplitData = {
    sessions: [s],
    calls: collectRecordedToolCalls(s),
    episodes,
    clusterIdByEpisode: new Map([['e1', 'c1'], ['e2', 'other']]),
  }
  const empty: SplitData = { sessions: [], calls: [], episodes: [], clusterIdByEpisode: new Map() }
  const rec = record('p1', { errorSignature: { toolName: 'bash', callPattern: { field: 'command', badRegex: 'node_modules' } } })

  it('counts matched, failed, friction and clean calls, and credits correction episodes per turn', () => {
    const bt = backtestPatch(rec, { dev: data, test: empty })
    const dev = bt.splits.dev
    assert.equal(dev.toolCalls, 4)
    assert.equal(dev.matched, 3)
    assert.equal(dev.matchedFailed, 1)
    assert.equal(dev.matchedFriction, 1) // seq 7 is e2's failed call
    assert.equal(dev.matchedClean, 2) // seq 1 and seq 5
    assert.equal(dev.clusterEpisodes, 1)
    assert.equal(dev.clusterEpisodesCaught, 1) // seq 1 matched in the same turn as e1's snapshot
    assert.equal(dev.cleanExamples.length, 2)
    assert.equal(bt.splits.test.matched, 0)
  })

  it('does not credit tool-error episodes from other calls in the same turn', () => {
    const toolErr: SplitData = { ...data, episodes: [episode('s1', 'e1', 3, 'command_retry_chain')] }
    assert.equal(backtestPatch(rec, { dev: toolErr, test: empty }).splits.dev.clusterEpisodesCaught, 0)
  })

  it('reports an invalid regex instead of throwing', () => {
    const bad = record('p2', { errorSignature: { toolName: 'bash', callPattern: { badRegex: '(' } } })
    const bt = backtestPatch(bad, { dev: data, test: empty })
    assert.match(bt.patternNote ?? '', /invalid regex/)
    assert.equal(bt.splits.dev.matched, 0)
    assert.equal(bt.splits.dev.clusterEpisodes, 1)
  })
})

describe('review page', () => {
  function bt(dev: Partial<ReturnType<typeof base>>, test: Partial<ReturnType<typeof base>>, source: 'guard' | 'callPattern' = 'callPattern') {
    return {
      patchId: 'p1',
      clusterId: 'c1',
      pattern: { source, toolName: 'bash', regex: 'x' },
      splits: { dev: { ...base(), ...dev }, test: { ...base(), ...test } },
    }
  }
  function base() {
    return { sessions: 1, toolCalls: 0, matched: 0, matchedFailed: 0, matchedFriction: 0, matchedClean: 0, clusterEpisodes: 0, clusterSessions: 0, clusterEpisodesCaught: 0, cleanExamples: [] as string[] }
  }

  it('flags signatures that miss their own evidence, broad signatures, and guard false positives', () => {
    const rec = record('p1', {})
    const miss = deriveReviewFlags(rec, bt({ clusterEpisodes: 2, matched: 12, matchedClean: 12 }, { clusterEpisodes: 1 }))
    assert.equal(miss.length, 2)
    assert.match(miss[0]!, /没有命中自己的证据/)
    assert.match(miss[1]!, /签名过宽/)
    const guard = deriveReviewFlags(rec, bt({ clusterEpisodes: 1, clusterEpisodesCaught: 1, matched: 2, matchedClean: 1 }, { clusterEpisodes: 1 }, 'guard'))
    assert.equal(guard.length, 1)
    assert.match(guard[0]!, /作为 guard 会误拦 1 次正常调用/)
    const noRecur = deriveReviewFlags(rec, bt({ clusterEpisodes: 1, clusterEpisodesCaught: 1 }, {}))
    assert.match(noRecur[0]!, /测试集中没有复发/)
  })

  it('offers an unsure choice that stays out of the usable rate', () => {
    const html = buildReviewPageHtml(buildReviewItems([record('p1', {})], []), { rsiDir: '/tmp/r', generatedAt: 'now' })
    assert.equal(html.includes("['unsure', '❓ 无法判断']"), true)
    assert.equal(html.includes('var rate = judged ? (a + e) / judged : 0;'), true)
    assert.equal(html.includes("'事实错误', '临时状态，会过期'"), true)
  })

  it('embeds patch text without letting it close the data script', () => {
    const rec = record('p1', { content: '</script><img src=x onerror=alert(1)>' })
    const html = buildReviewPageHtml(buildReviewItems([rec], []), { rsiDir: '/tmp/r', generatedAt: 'now' })
    const dataBlock = html.slice(html.indexOf('id="data">'), html.indexOf('</script>', html.indexOf('id="data">')))
    assert.equal(dataBlock.includes('<img'), false)
    assert.equal(dataBlock.includes('\\u003c/script>'), true)
  })
})
