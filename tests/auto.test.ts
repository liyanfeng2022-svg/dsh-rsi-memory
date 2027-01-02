/**
 * Unit tests for silent automatic evolution: model gate, trial rollback, forget.
 */

import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { enqueuePendingPatch, listPendingPatches } from '../src/commands/approve.ts'
import { activeAdoptions, readAdoptionEvents, readAdoptions } from '../src/evolution/adoption.ts'
import { gatePendingPatch } from '../src/evolution/auto.ts'
import type { LlmClient } from '../src/evolution/llm-client.ts'
import type { SessionFriction } from '../src/evolution/report.ts'
import { readReviewLog } from '../src/evolution/review-log.ts'
import { toLedgerEpisode } from '../src/evolution/session-ledger.ts'
import { applyTrialDecisions, evaluateTrials } from '../src/evolution/trial.ts'
import type { FrictionEpisode, ProposedPatch } from '../src/types.ts'

function tmpRsi(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-auto-'))
}

const reviewer = (out: object): LlmClient => ({ complete: async () => JSON.stringify(out) })

const memoryPatch = (content: string, target = '1_declarative_memory.md'): ProposedPatch => ({
  scope: 'domain',
  target,
  op: 'append',
  content,
  rationale: '用户重复说过',
  evidenceEpisodeIds: ['s#rep-1'],
})

describe('model gate', () => {
  it('applies approved patches as trial adoptions', async () => {
    const dir = tmpRsi()
    try {
      const rec = enqueuePendingPatch(dir, 'c1', 'p-1', memoryPatch('- 不执行 git 命令'), new Date(), { topicKeys: ['domain:p-1|user_repeat|repeated_statements'] })
      const res = await gatePendingPatch(dir, rec, reviewer({ decision: 'approve', reasons: [], comment: '' }))
      assert.equal(res.action, 'approved')
      assert.match(fs.readFileSync(path.join(dir, 'projects', 'p-1', '1_declarative_memory.md'), 'utf8'), /不执行 git 命令/)
      const [adoption] = readAdoptions(dir)
      assert.equal(adoption!.trial, true)
      assert.equal(adoption!.content, '- 不执行 git 命令')
      assert.equal(readReviewLog(dir)[0]!.by, 'gate')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('applies the reviewer correction on edit, records rejections, and leaves guards to the human', async () => {
    const dir = tmpRsi()
    try {
      const a = enqueuePendingPatch(dir, 'c1', 'p-1', memoryPatch('- 模型 X 不可用，勿用'))
      assert.equal((await gatePendingPatch(dir, a, reviewer({ decision: 'edit', reasons: ['临时状态，会过期'], comment: '', revisedContent: '- 模型 X 曾不可用（记录于 2026-10-27；恢复后失效）' }))).action, 'approved')
      assert.match(fs.readFileSync(path.join(dir, 'projects', 'p-1', '1_declarative_memory.md'), 'utf8'), /记录于 2026-10-27/)

      const b = enqueuePendingPatch(dir, 'c2', 'p-1', memoryPatch('- 只回复两个字'))
      assert.equal((await gatePendingPatch(dir, b, reviewer({ decision: 'reject', reasons: ['临时指令被当成规则'], comment: '一次性测试' }))).action, 'rejected')
      assert.deepEqual(listPendingPatches(dir).map(p => p.record.id), [])

      const guard: ProposedPatch = {
        ...memoryPatch(JSON.stringify({ id: 'g', toolName: 'bash', argMatchPattern: { regex: 'rm -rf /' }, rejectReason: '危险' }), '4_reflex_guards.json'),
        errorSignature: { toolName: 'bash', callPattern: { badRegex: 'rm -rf /' } },
      }
      const g = enqueuePendingPatch(dir, 'c3', 'p-1', guard)
      let called = false
      const res = await gatePendingPatch(dir, g, { complete: async () => ((called = true), '{}') })
      assert.equal(res.action, 'human')
      assert.equal(called, false)
      assert.equal(listPendingPatches(dir).length, 1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('room for habits', () => {
  // A user's tenth or so habit used to wait for a person although it was stated clearly.
  const habits = [
    '每次改动后都要在 notes/ 下新建一篇 Markdown 说明文档，写清这次改了什么',
    '回复开头先写「结论：」，用一句话说明结果，然后再展开细节。',
    '每次改完代码都要在 tests/ 下用 unittest 补齐测试并跑通，测试文件名以 test_ 开头，且测试里要包含一个异常输入的用例。',
    '改完代码后要用 git 提交，提交信息写成「类型: 说明」，类型用 feat、fix、refactor 这类，并在末尾带上改了几个文件。',
    '每次改动后不要再改根目录的 README.md，改为在根目录维护 TODO.md，把还没做的事和可以继续改进的地方列进去。',
    '每次改动后都要在 examples/ 目录下加一个能直接运行的 Python 示例脚本',
    '新写和改过的函数都要有 docstring，并且必须用英文写，不要用中文。',
    '列勾选清单时只列还没做完的条目，每行以「- [ ] 」开头，不再用「- [x] 」标已完成项，以后默认这样。',
    '待办里的每一条都要标上优先级。',
    '修改过的 Python 文件，要在同一目录下备份其原始版本，备份文件名在原文件名后加 .bak，以后每次都这样做。',
    '回复里要单独列一节，标题叫「请你决定」，列出需要用户拍板的事项；没有就写「无」。',
    '每次改动后都要把这次改动导出成 .patch 文件，放到 patches/ 目录。',
  ]
  const review = reviewer({ decision: 'approve', reasons: [], comment: '' })
  const learn = async (dir: string, content: string, i: number) =>
    (await gatePendingPatch(dir, enqueuePendingPatch(dir, `h${i}`, null, { ...memoryPatch(`- ${content}`, 'preferences.md'), scope: 'user' }), review)).action

  it('keeps a dozen ordinary habits without asking anyone', async () => {
    const dir = tmpRsi()
    try {
      for (const [i, habit] of habits.entries()) assert.equal(await learn(dir, habit, i), 'approved', habit)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('still has an end', async () => {
    const dir = tmpRsi()
    try {
      const seen: string[] = []
      for (let i = 0; i < 40; i++) seen.push(await learn(dir, `${habits[i % habits.length]}（第 ${i} 条）`, i))
      assert.ok(seen.includes('human'))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('trial rollback', () => {
  it('removes an entry whose targeted friction got worse and keeps the others', async () => {
    const dir = tmpRsi()
    try {
      const keep = enqueuePendingPatch(dir, 'ck', 'p-1', memoryPatch('- 先写测试再实现'), new Date(), { topicKeys: ['domain:p-1|user_correction|domain_correction:project_requirement'] })
      await gatePendingPatch(dir, keep, reviewer({ decision: 'approve', reasons: [], comment: '' }))
      const bad = enqueuePendingPatch(dir, 'cb', null, { ...memoryPatch('- 改前先读'), scope: 'invariant', target: 'guardrails.md' }, new Date(), { topicKeys: ['invariant|edit_unread|file_not_read_before_modify'] })
      await gatePendingPatch(dir, bad, reviewer({ decision: 'approve', reasons: [], comment: '' }))

      const adoptedAt = Date.parse(readAdoptions(dir)[0]!.adoptedAt)
      const ep = (signalType: FrictionEpisode['signalType']): FrictionEpisode => ({
        sessionId: 's', episodeId: 'e', projectKey: 'p-1', signalType, severity: 'high', probeable: false, ptc: false, snapshotSeq: 1,
        failedAction: { toolName: 'edit', args: {} },
      })
      const sessions: SessionFriction[] = [
        ...Array.from({ length: 10 }, (_, i) => ({ sessionId: `b${i}`, projectKey: 'p-1', createdAt: adoptedAt - (i + 1) * 3600_000, episodes: [] })),
        ...Array.from({ length: 12 }, (_, i) => ({ sessionId: `a${i}`, projectKey: 'p-1', createdAt: adoptedAt + (i + 1) * 3600_000, episodes: [toLedgerEpisode(ep('edit_unread'))] })),
      ]
      const later = new Date(adoptedAt + 20 * 3600_000)
      const decisions = evaluateTrials(dir, sessions, later)
      assert.deepEqual(decisions.map(d => d.action).sort(), ['keep', 'rollback'])
      assert.equal(await applyTrialDecisions(dir, decisions, later), 1)

      assert.doesNotMatch(fs.readFileSync(path.join(dir, 'invariant', 'guardrails.md'), 'utf8'), /改前先读/)
      assert.deepEqual(activeAdoptions(dir).map(a => a.patchId), [keep.id])
      assert.deepEqual(readAdoptionEvents(dir).map(e => e.event).sort(), ['kept', 'rolled_back'])
      assert.ok(readReviewLog(dir).some(r => r.reasons?.includes('试用期无效')))
      assert.deepEqual(evaluateTrials(dir, sessions, later), [])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('/rsi-memory and /rsi-forget', () => {
  it('lists visible entries with trial status and forgets one by number, logging a lesson', async () => {
    const { handleMemoryCommand, handleForgetCommand } = await import('../src/commands/memory.ts')
    const dir = tmpRsi()
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-proj-'))
    try {
      const { resolveProjectKey } = await import('../src/loader/project-key.ts')
      const key = resolveProjectKey(projectDir)!.key
      const rec = enqueuePendingPatch(dir, 'c1', key, memoryPatch('- 不执行 git 命令'))
      await gatePendingPatch(dir, rec, reviewer({ decision: 'approve', reasons: [], comment: '' }))
      fs.mkdirSync(path.join(dir, 'user'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'user', 'preferences.md'), '## User Preferences\n\n- 用中文回答\n')

      const invocation = (rawInput: string) => ({ agent: { session: { header: { cwd: projectDir } } }, rawInput }) as any
      const list = await handleMemoryCommand({}, invocation(''), { rsiDir: dir })
      assert.match(list.text, /1\. 用中文回答/)
      assert.match(list.text, /2\. 不执行 git 命令（试用中）/)

      const forgot = await handleForgetCommand({}, invocation('2'), { rsiDir: dir })
      assert.equal(forgot.kind, 'success')
      assert.doesNotMatch(fs.readFileSync(path.join(dir, 'projects', key, '1_declarative_memory.md'), 'utf8'), /不执行 git/)
      assert.deepEqual(readAdoptionEvents(dir).map(e => e.event), ['forgotten'])
      assert.ok(readReviewLog(dir).some(r => r.reasons?.includes('用户删除')))
      assert.equal((await handleForgetCommand({}, invocation('不存在'), { rsiDir: dir })).kind, 'error')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(projectDir, { recursive: true, force: true })
    }
  })
})

describe('the proposer instructions', () => {
  it('are not rewritten in the background', async () => {
    const { mountAutoEvolution } = await import('../src/evolution/auto.ts')
    const { appendReviewLog } = await import('../src/evolution/review-log.ts')
    const dir = tmpRsi()
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-sessions-'))
    const place = path.join(root, '--tmp-proj--', 's1')
    fs.mkdirSync(place, { recursive: true })
    const header = { type: 'session', version: 4, id: 's1', createdAt: 1000, cwd: '/tmp/proj-a', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
    // A failed tool call is what the improvement round used to replay its proposals on.
    const data = [
      [1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '以后都先写测试、确认失败，再写实现' }] }],
      [2, 'turn/start', { turn: 0 }],
      [3, 'tool/call', { turn: 0, step: 1, callId: 'c1', name: 'edit', arguments: '{"path":"a.ts"}' }],
      [4, 'tool/result', { turn: 0, step: 1, error: { name: 'FsError', code: 'FS_NOT_OBSERVED' }, message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'file has not been read' }] } }],
      [5, 'turn/end', { turn: 0, reason: { kind: 'completed' } }],
    ] as const
    fs.writeFileSync(path.join(place, 'session.v4.jsonl'), [
      header, ...data.map(([seq, type, d]) => ({ type, seq, time: 1000 + seq, data: d })),
    ].map(e => `${JSON.stringify(e)}\n`).join(''))
    for (let i = 0; i < 10; i++) {
      appendReviewLog(dir, { timestamp: 't', patchId: `p${i}`, decision: 'approve', by: 'gate', scope: 'user', target: 'preferences.md', contentPreview: 'x' })
    }
    const tags: string[] = []
    const llmClient = { complete: async (_s: string, _m: unknown, o?: { tag?: string }) => (tags.push(o?.tag ?? ''), '{"patches":[]}') }
    const auto = mountAutoEvolution({}, { rsiDir: dir, sessionsRoot: root, startupDelayMs: 3_600_000, llmClient, extract: { enabled: false } })
    try {
      await auto.scanHistory()
      await auto.runCycle()
      assert.ok(tags.length > 0)
      assert.deepEqual(tags.filter(t => t.startsWith('improve')), [])
    } finally {
      auto.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('budget-aware proposing in automatic mode', () => {
  const cluster = (id: string) => ({
    clusterId: id, clusterKey: `user|user_correction|bash|${id}`, scope: 'user', projectKey: null, signalType: 'user_correction',
    toolName: 'bash', normalizedFeature: id, severity: 'high', probeable: false, totalCount: 1, representatives: [],
    allEpisodeIds: [`s#${id}`], sessionIds: ['s'],
  }) as any
  const proposer: LlmClient = {
    complete: async () => JSON.stringify({ patches: [{ scope: 'user', target: 'preferences.md', op: 'append', content: '- 先给方案', rationale: '跨项目', evidenceEpisodeIds: ['s#a'] }] }),
  }

  it('runs the after-each hook once per proposed cluster', async () => {
    const { createEvolutionQueue } = await import('../src/evolution/queue.ts')
    const dir = tmpRsi()
    try {
      let hooks = 0
      const q = createEvolutionQueue({}, { rsiDir: dir, llmClient: proposer, afterEachCluster: async () => void hooks++ })
      q.enqueueClusters([cluster('a'), cluster('b')])
      await q.drain()
      assert.equal(hooks, 2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stops proposing inside the reserve but leaves the budget open for gating', async () => {
    const { createEvolutionQueue } = await import('../src/evolution/queue.ts')
    const { checkBudgetAllowance, recordTokenConsumption } = await import('../src/evolution/budget.ts')
    const dir = tmpRsi()
    try {
      const budget = { dailyTokens: 1000, proposeReserveTokens: 300 }
      recordTokenConsumption(dir, { inputTokens: 400, outputTokens: 400, totalTokens: 800 }, 'x', budget)
      let calls = 0
      const q = createEvolutionQueue({}, { rsiDir: dir, budget, llmClient: { complete: async (...a) => (calls++, proposer.complete(...a)) } })
      q.enqueueClusters([cluster('a')])
      await q.drain()
      assert.equal(calls, 0)
      assert.equal(checkBudgetAllowance(dir, undefined, budget).allowed, true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('incremental history scan', () => {
  it('scans everything first, then only new or changed session logs once the full scan completed', async () => {
    const { mountAutoEvolution } = await import('../src/evolution/auto.ts')
    const { readSessionSummaries } = await import('../src/evolution/session-ledger.ts')
    const { pendingExtractions } = await import('../src/evolution/extract-state.ts')
    const dir = tmpRsi()
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-sessions-'))
    const writeSession = (id: string, createdAt: number, text: string) => {
      const p = path.join(root, '--tmp-proj--', id)
      fs.mkdirSync(p, { recursive: true })
      const header = { type: 'session', version: 4, id, createdAt, cwd: '/tmp/proj-a', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
      const ev = { type: 'user/message', seq: 1, time: createdAt, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }
      fs.writeFileSync(path.join(p, 'session.v4.jsonl'), `${JSON.stringify(header)}\n${JSON.stringify(ev)}\n`)
    }
    const setTime = (id: string, at: Date) => fs.utimesSync(path.join(root, '--tmp-proj--', id, 'session.v4.jsonl'), at, at)
    writeSession('s1', 1000, '以后都先写测试、确认失败，再写实现')
    writeSession('s2', 2000, '以后都先写测试、确认失败，再写实现')
    // From before the feature was turned on.
    for (const id of ['s1', 's2']) setTime(id, new Date('2026-01-01'))
    const auto = mountAutoEvolution({}, { rsiDir: dir, sessionsRoot: root, startupDelayMs: 3_600_000, llmClient: { complete: async () => '{"patches":[]}' } })
    try {
      assert.ok((await auto.scanHistory()) > 0)
      assert.equal(readSessionSummaries(dir).length, 2)
      await auto.runCycle() // proposes everything queued, marking the full scan complete
      assert.equal(await auto.scanHistory(), 0)
      writeSession('s3', 3000, '以后都先写测试、确认失败，再写实现')
      setTime('s3', new Date(Date.now() + 5000))
      await auto.scanHistory()
      assert.equal(readSessionSummaries(dir).length, 3)
      assert.deepEqual(pendingExtractions(dir), ['s3']) // new, so it is read whole
    } finally {
      auto.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('cross-process leadership', () => {
  it('lets one owner hold the lease until it expires or is released', async () => {
    const { tryAcquireLeadership, releaseLeadership } = await import('../src/evolution/leader.ts')
    const dir = tmpRsi()
    try {
      const t = new Date('2026-10-27T10:00:00Z')
      assert.equal(await tryAcquireLeadership(dir, 'web', t, 60_000), true)
      assert.equal(await tryAcquireLeadership(dir, 'desktop', t, 60_000), false)
      assert.equal(await tryAcquireLeadership(dir, 'web', new Date(t.getTime() + 30_000), 60_000), true) // renew
      assert.equal(await tryAcquireLeadership(dir, 'desktop', new Date(t.getTime() + 120_000), 60_000), true) // web's lease lapsed
      releaseLeadership(dir, 'web') // not the holder: no effect
      assert.equal(await tryAcquireLeadership(dir, 'web', new Date(t.getTime() + 130_000), 60_000), false)
      releaseLeadership(dir, 'desktop')
      assert.equal(await tryAcquireLeadership(dir, 'web', new Date(t.getTime() + 140_000), 60_000), true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('takes over at once from a process on this host that exited without releasing its lease', async () => {
    const { spawnSync } = await import('node:child_process')
    const { tryAcquireLeadership, isDeadLocalOwner } = await import('../src/evolution/leader.ts')
    const exited = spawnSync(process.execPath, ['-e', '']).pid
    const host = os.hostname()
    assert.equal(isDeadLocalOwner(`${host}:${exited}`), true)
    assert.equal(isDeadLocalOwner(`${host}:${process.ppid}`), false) // alive
    assert.equal(isDeadLocalOwner(`another-host:${exited}`), false) // cannot check other hosts
    assert.equal(isDeadLocalOwner('web'), false) // not host:pid

    const dir = tmpRsi()
    try {
      const t = new Date('2026-10-27T10:00:00Z')
      assert.equal(await tryAcquireLeadership(dir, `${host}:${process.ppid}`, t, 60_000), true)
      assert.equal(await tryAcquireLeadership(dir, 'me', t, 60_000), false) // live holder keeps it
      assert.equal(await tryAcquireLeadership(dir, `${host}:${exited}`, new Date(t.getTime() + 120_000), 60_000), true)
      assert.equal(await tryAcquireLeadership(dir, 'me', new Date(t.getTime() + 130_000), 60_000), true) // dead holder, lease unexpired
      assert.equal(await tryAcquireLeadership(dir, `another-host:${exited}`, new Date(t.getTime() + 200_000), 60_000), true)
      assert.equal(await tryAcquireLeadership(dir, 'me', new Date(t.getTime() + 210_000), 60_000), false) // remote holder waits for expiry
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does no automatic work while another process leads', async () => {
    const { mountAutoEvolution } = await import('../src/evolution/auto.ts')
    const { tryAcquireLeadership } = await import('../src/evolution/leader.ts')
    const dir = tmpRsi()
    try {
      await tryAcquireLeadership(dir, 'other-process')
      enqueuePendingPatch(dir, 'c1', 'p-1', memoryPatch('- 不执行 git 命令'))
      let calls = 0
      const auto = mountAutoEvolution({}, { rsiDir: dir, startupDelayMs: 3_600_000, leaderOwner: 'me', llmClient: { complete: async () => (calls++, '{"decision":"approve","reasons":[],"comment":""}') } })
      await auto.runCycle()
      auto.dispose()
      assert.equal(calls, 0)
      assert.equal(listPendingPatches(dir).length, 1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('memory compaction', () => {
  it('rejects compactions that lose an entry and applies complete ones, keeping trial entries verbatim', async () => {
    const { compactMemoryFile, validateCompaction } = await import('../src/evolution/compact.ts')
    assert.deepEqual(validateCompaction('{"entries":[{"text":"- a","sources":[1]}],"dropped":[]}', 2), { ok: false, reason: 'entry 2 lost' })
    assert.equal(validateCompaction('{"entries":[{"text":"- a","sources":[1]}],"dropped":[{"index":2}]}', 2).ok, false)

    const dir = tmpRsi()
    try {
      const trial = enqueuePendingPatch(dir, 'ct', null, { ...memoryPatch('- 试用中的条目'), scope: 'user', target: 'preferences.md' })
      await gatePendingPatch(dir, trial, reviewer({ decision: 'approve', reasons: [], comment: '' }))
      const file = path.join(dir, 'user', 'preferences.md')
      fs.writeFileSync(file, `## User Preferences\n\n- 先给方案再动手\n- 动手前先给出方案并等确认\n- 用中文回答\n- 试用中的条目\n`)
      const llm: LlmClient = {
        complete: async () =>
          JSON.stringify({ entries: [{ text: '- 先给方案，确认后再动手', sources: [1, 2] }, { text: '- 用中文回答', sources: [3] }], dropped: [] }),
      }
      const res = await compactMemoryFile(dir, { file, label: 'user/preferences.md', budget: 500 }, llm)
      assert.equal(res.compacted, true)
      const text = fs.readFileSync(file, 'utf8')
      assert.match(text, /^## User Preferences/)
      assert.match(text, /- 先给方案，确认后再动手\n- 用中文回答/)
      assert.match(text, /- 试用中的条目/)
      assert.doesNotMatch(text, /动手前先给出方案并等确认/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('recency-first proposing', () => {
  it('proposes the cluster with the most recent session first among equal severity', async () => {
    const { createEvolutionQueue } = await import('../src/evolution/queue.ts')
    const dir = tmpRsi()
    try {
      const order: string[] = []
      const c = (id: string, session: string, count: number) => ({
        clusterId: id, clusterKey: `user|user_correction|bash|${id}`, scope: 'user', projectKey: null, signalType: 'user_correction',
        toolName: 'bash', normalizedFeature: id, severity: 'high', probeable: false, totalCount: count, representatives: [],
        allEpisodeIds: [`${session}#1`], sessionIds: [session],
      }) as any
      const times: Record<string, number> = { old: 1000, recent: 9000 }
      const q = createEvolutionQueue({}, {
        rsiDir: dir,
        sessionTime: id => times[id],
        llmClient: { complete: async (_s, _m, o) => (order.push(String(o?.tag)), '{"patches":[]}') },
      })
      q.enqueueClusters([c('old-big', 'old', 9), c('recent-small', 'recent', 1)])
      await q.drain()
      assert.deepEqual(order, ['recent-small', 'old-big'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
