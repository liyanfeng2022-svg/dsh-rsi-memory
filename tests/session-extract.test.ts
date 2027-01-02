/** LLM habit extraction after a session ends: grounding, routing, candidates, resume, failure. */
import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { handleApproveCommand, handleReviewCommand, listPendingPatches } from '../src/commands/approve.ts'
import { readAdoptions } from '../src/evolution/adoption.ts'
import { gatePendingPatch } from '../src/evolution/auto.ts'
import { appendReviewLog } from '../src/evolution/review-log.ts'
import { LlmNoAnswerError, LlmUnavailableError, type LlmClient } from '../src/evolution/llm-client.ts'
import { OVERTURN_SYSTEM, SAME_CHANGE_SYSTEM } from '../src/evolution/overturn.ts'
import {
  extractFromSession,
  readCandidates,
  readExtractState,
  readRepeats,
} from '../src/evolution/session-extract.ts'
import type { ParsedSessionV4 } from '../src/sessions/reader.ts'

const T0 = Date.parse('2026-12-20T00:00:00Z')

function withDir(fn: (dir: string, cwd: string) => Promise<void>) {
  return async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-extract-'))
    const cwd = path.join(root, 'proj')
    fs.mkdirSync(cwd)
    try {
      await fn(path.join(root, 'rsi'), cwd)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
}

function session(id: string, cwd: string, messages: Array<[role: 'user' | 'assistant', text: string]>, createdAt = T0): ParsedSessionV4 {
  return {
    header: { version: 4, id, createdAt, cwd, delegationDepth: 0, agentPreset: 'default' },
    inheritedCutoffSeq: -1,
    events: messages.map(([role, text], i) => ({
      seq: i + 1,
      timestamp: createdAt + i,
      type: role === 'user' ? 'user/message' : 'assistant/message',
      data: role === 'user'
        ? { source: { kind: 'user' }, content: [{ type: 'text', text }] }
        : { message: { content: [{ type: 'text', text }] } },
    })),
  } as unknown as ParsedSessionV4
}

/**
 * Answers with the given items and records every prompt it was sent. Asked whether old entries may
 * go, it agrees, unless `overturn` says otherwise.
 */
function model(...answers: unknown[][]): LlmClient & { prompts: string[]; asked: string[]; overturn?: () => string; same?: () => string } {
  const prompts: string[] = []
  const asked: string[] = []
  return {
    prompts,
    asked,
    async complete(system, messages) {
      if (system === OVERTURN_SYSTEM) {
        asked.push(messages.map(m => m.content).join('\n'))
        if (this.overturn) return this.overturn()
        return JSON.stringify([...asked.at(-1)!.matchAll(/<old id="(\d+)">/g)].map(m => ({ id: Number(m[1]), verdict: 'clash' })))
      }
      if (system === SAME_CHANGE_SYSTEM) return this.same?.() ?? '{"same":false}'
      prompts.push(messages.map(m => m.content).join('\n'))
      return JSON.stringify(answers[prompts.length - 1] ?? [])
    },
  }
}

const habit = (over: object = {}) => ({
  memory: '提交代码前先问用户',
  scope: 'user',
  basis: 'explicit',
  relation: 'new',
  quotes: [{ seq: 1, text: '以后提交代码前先问我' }],
  ...over,
})

describe('session habit extraction', () => {
  it('queues an explicit habit for the automatic gate', withDir(async (dir, cwd) => {
    const res = await extractFromSession(dir, session('s1', cwd, [['user', '以后提交代码前先问我']]), model([habit()]))
    assert.equal(res.status, 'done')
    const [p] = listPendingPatches(dir)
    assert.equal(p!.record.patch.target, 'preferences.md')
    assert.equal(p!.record.patch.content, '- 提交代码前先问用户')
    assert.match(p!.record.patch.rationale, /以后提交代码前先问我/)
  }))

  it('uses one project memory for two clones of the same repository', withDir(async (dir, cwd) => {
    const clone = (name: string) => {
      const root = path.join(cwd, name)
      fs.mkdirSync(root)
      execFileSync('git', ['init', '-q', root])
      execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://git.example.invalid/team/app.git'])
      return root
    }
    const first = '以后这个仓库的脚本都放 tools 目录'
    const second = '以后这个仓库的测试都放 checks 目录'
    const llm = model(
      [habit({ memory: '脚本放在 tools 目录', scope: 'project', quotes: [first] })],
      [habit({ memory: '测试放在 checks 目录', scope: 'project', quotes: [second] })],
    )
    await extractFromSession(dir, session('s1', clone('a'), [['user', first]]), llm)
    await extractFromSession(dir, session('s2', clone('b'), [['user', second]]), llm)
    const keys = listPendingPatches(dir).map(p => p.record.projectKey)
    assert.equal(keys.length, 2)
    assert.ok(keys[0])
    assert.equal(keys[0], keys[1])
  }))

  it('makes a guessed project habit global once another project shows it too', withDir(async (dir, cwd) => {
    const [a, b] = ['a', 'b'].map(n => path.join(cwd, n)) as [string, string]
    for (const d of [a, b]) fs.mkdirSync(d)
    const guess = { memory: '回复里列出风险', scope: 'project', basis: 'inferred' }
    const llm = model(
      [habit({ ...guess, quotes: ['回复里没说有什么风险'] })],
      [habit({ ...guess, relation: 'repeat', existing: 1, quotes: ['风险呢？单独列出来'] })],
    )
    await extractFromSession(dir, session('s1', a, [['user', '回复里没说有什么风险']]), llm)
    assert.equal(listPendingPatches(dir).length, 0)
    await extractFromSession(dir, session('s2', b, [['user', '风险呢？单独列出来']]), llm)
    assert.match(llm.prompts[1]!, /1\. （其他项目）回复里列出风险/)
    const [p] = listPendingPatches(dir)
    assert.equal(p!.record.patch.scope, 'user')
    assert.equal(p!.record.patch.target, 'preferences.md')
    assert.equal(p!.record.projectKey, null)
    assert.equal(p!.record.patch.content, '- 回复里列出风险')
    assert.equal(readCandidates(dir).length, 0)
  }))

  it('makes a remembered project habit global once another project shows it too', withDir(async (dir, cwd) => {
    const [a, b] = ['a', 'b'].map(n => path.join(cwd, n)) as [string, string]
    for (const d of [a, b]) fs.mkdirSync(d)
    const llm = model(
      [habit({ scope: 'project' })],
      [habit({ scope: 'project', relation: 'repeat', existing: 1, quotes: ['提交前要问我'] })],
    )
    await extractFromSession(dir, session('s1', a, [['user', '以后提交代码前先问我']]), llm)
    const first = listPendingPatches(dir)[0]!.record
    assert.equal(first.patch.scope, 'domain')
    await handleApproveCommand(first.id, { rsiDir: dir })
    const res = await extractFromSession(dir, session('s2', b, [['user', '提交前要问我']]), llm)
    assert.equal(res.repeats, 0, 'the entry was not loaded in project b, so it did not fail there')
    const [p] = listPendingPatches(dir)
    assert.equal(p!.record.patch.scope, 'user')
    assert.equal(p!.record.patch.op, 'append')
    assert.equal(p!.record.patch.content, '- 提交代码前先问用户')
  }))

  it('never edits another project\'s memory', withDir(async (dir, cwd) => {
    const [a, b] = ['a', 'b'].map(n => path.join(cwd, n)) as [string, string]
    for (const d of [a, b]) fs.mkdirSync(d)
    const llm = model(
      [habit({ scope: 'project' })],
      [habit({ memory: '这个项目可以直接提交', scope: 'project', relation: 'contradict', existing: 1, quotes: ['以后这个项目直接提交就行'] })],
    )
    await extractFromSession(dir, session('s1', a, [['user', '以后提交代码前先问我']]), llm)
    await handleApproveCommand(listPendingPatches(dir)[0]!.record.id, { rsiDir: dir })
    await extractFromSession(dir, session('s2', b, [['user', '以后这个项目直接提交就行']]), llm)
    const [p] = listPendingPatches(dir)
    assert.equal(p!.record.patch.op, 'append')
    assert.equal(p!.record.patch.scope, 'domain')
    assert.match(p!.record.projectKey!, /^b-/)
  }))

  it('drops a habit whose quote only the assistant said', withDir(async (dir, cwd) => {
    const s = session('s1', cwd, [['user', '看下这个项目'], ['assistant', '以后提交代码前先问我']])
    const res = await extractFromSession(dir, s, model([habit({ quotes: [{ seq: 2, text: '以后提交代码前先问我' }] })]))
    assert.equal(res.ungrounded, 1)
    assert.equal(listPendingPatches(dir).length, 0)
  }))

  it('keeps an inferred habit as a candidate until a second session shows it again', withDir(async (dir, cwd) => {
    await extractFromSession(dir, session('s1', cwd, [['user', '以后提交代码前先问我']]), model([habit({ basis: 'inferred' })]))
    assert.equal(listPendingPatches(dir).length, 0)
    assert.equal(readCandidates(dir).length, 1)

    const again = model([habit({ basis: 'inferred', relation: 'repeat', existing: 1, quotes: [{ seq: 1, text: '怎么又没问我就提交' }] })])
    await extractFromSession(dir, session('s2', cwd, [['user', '怎么又没问我就提交']]), again)
    assert.match(again.prompts[0]!, /1\. .*提交代码前先问用户/)
    assert.equal(readCandidates(dir).length, 0)
    assert.equal(listPendingPatches(dir).length, 1)
  }))

  it('notes an explicit request in its own words when only a guess resembles it', withDir(async (dir, cwd) => {
    const [a, b] = ['a', 'b'].map(n => path.join(cwd, n)) as [string, string]
    for (const d of [a, b]) fs.mkdirSync(d)
    const guess = '测试文件按 unittest 写，别临时引 pytest'
    const asked = '光改代码不行，要在 tests/ 里用 unittest 补上测试并跑通'
    for (const elsewhere of [true, false]) {
      const rsi = path.join(dir, String(elsewhere))
      const llm = model(
        [habit({ memory: '本项目的测试文件用 unittest 编写，不要引入 pytest', scope: 'project', basis: 'inferred', quotes: [guess] })],
        [habit({ memory: '改代码后在 tests/ 里用 unittest 补上测试并跑通', relation: 'repeat', existing: 1, quotes: [asked] })],
      )
      await extractFromSession(rsi, session('s1', a, [['user', guess]]), llm)
      await extractFromSession(rsi, session('s2', elsewhere ? b : a, [['user', asked]]), llm)
      const [p] = listPendingPatches(rsi)
      assert.equal(p!.record.patch.content, '- 改代码后在 tests/ 里用 unittest 补上测试并跑通')
      assert.equal(p!.record.patch.scope, 'user', 'the user named no project')
      assert.equal(p!.record.patch.target, 'preferences.md')
      assert.equal(p!.record.projectKey, null)
      assert.deepEqual(p!.record.patch.quotes!.map(q => q.text), [guess, asked])
      assert.equal(readCandidates(rsi).length, 0)
    }
  }))

  it('shows the reviewer what the user said in both sessions', withDir(async (dir, cwd) => {
    const [first, second] = ['说明文档呢？在 docs/ 下面新建一篇', '还是没有说明文档，在 docs/ 下补一篇']
    const guess = { memory: '每次改动都在 docs/ 下新建一篇说明', basis: 'inferred' }
    const llm = model([habit({ ...guess, quotes: [first] })], [habit({ ...guess, relation: 'repeat', existing: 1, quotes: [second] })])
    await extractFromSession(dir, session('s1', cwd, [['user', first!]]), llm)
    await extractFromSession(dir, session('s2', cwd, [['user', second!]]), llm)
    const { rationale } = listPendingPatches(dir)[0]!.record.patch
    assert.ok(rationale.includes(first!) && rationale.includes(second!), rationale)
    assert.match(rationale, /用户在 2 个不同会话里分别提出/)
  }))

  it('tells the reviewer that two exemptions from a habit in two sessions end it', withDir(async (dir, cwd) => {
    const old = '- 改完代码后更新 wiki/ 目录下对应的页面'
    fs.mkdirSync(path.join(dir, 'user'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'user', 'preferences.md'), `## User Preferences\n\n${old}\n`)
    const [first, second] = ['wiki 这回就不更新了', '这次 wiki 那边别动']
    const change = { memory: '改完代码后不用更新 wiki/', basis: 'inferred', relation: 'contradict', existing: 1 }
    const llm = Object.assign(model([habit({ ...change, quotes: [first] })], [habit({ ...change, quotes: [second] })]), { same: () => '{"same":true}' })
    await extractFromSession(dir, session('s1', cwd, [['user', first!]]), llm)
    await extractFromSession(dir, session('s2', cwd, [['user', second!]]), llm)
    const { record } = listPendingPatches(dir)[0]!
    assert.equal(record.patch.op, 'replace_entry')
    let seen = ''
    await gatePendingPatch(dir, record, { complete: async system => ((seen = system), '{"decision":"approve","reasons":[],"comment":""}') })
    // The rule has to name the very words with which the rationale reports the two sessions.
    const words = /用户在 2 个(不同会话里分别提出)/.exec(record.patch.rationale)![1]!
    const rule = seen.split('\n').find(line => line.includes('操作是"替换"') && line.includes(words))
    assert.match(rule ?? '', /这次.*不能.*临时指令/)
    assert.deepEqual(fs.readFileSync(path.join(dir, 'user', 'preferences.md'), 'utf8').match(/^- .*/gm), ['- 改完代码后不用更新 wiki/'])
  }))

  it('counts a request the gate turned down as one-off when another session makes it again', withDir(async (dir, cwd) => {
    const [first, second] = ['要我拍板的事单独列一节，标题叫「待确认」', '有要我拍板的吗？单独列一节，标题叫「待确认」']
    const ask = { memory: '回复里单独列一节「待确认」' }
    const gate = (reason: string): LlmClient => ({ complete: async () => JSON.stringify({ decision: 'reject', reasons: [reason], comment: '只说了一次' }) })
    const llm = model([habit({ ...ask, quotes: [first] })], [habit({ ...ask, relation: 'repeat', existing: 1, quotes: [second] })])
    await extractFromSession(dir, session('s1', cwd, [['user', first!]]), llm)
    await gatePendingPatch(dir, listPendingPatches(dir)[0]!.record, gate('临时指令被当成规则'))
    assert.equal(listPendingPatches(dir).length, 0)
    assert.deepEqual(readCandidates(dir).map(c => [c.sessionId, c.patch.content]), [['s1', '- 回复里单独列一节「待确认」']])

    await extractFromSession(dir, session('s2', cwd, [['user', second!]]), llm)
    const { patch } = listPendingPatches(dir)[0]!.record
    assert.match(patch.rationale, /用户在 2 个不同会话里分别提出/)
    assert.deepEqual(patch.quotes!.map(q => q.text), [first, second])
    assert.equal(readCandidates(dir).length, 0)
  }))

  it('does not hold the gate\'s own refusal against a request that is made again', withDir(async (dir, cwd) => {
    const [first, second] = ['回复里单独列一节，标题叫「回滚方法」', '出问题了怎么退回去？单独列一节，标题叫「回滚方法」']
    const ask = { memory: '回复里单独列一节「回滚方法」' }
    const prompts: string[] = []
    const gate = (answer: object): LlmClient => ({ complete: async (_, messages) => (prompts.push(messages[0]!.content), JSON.stringify(answer)) })
    const llm = model([habit({ ...ask, quotes: [first] })], [habit({ ...ask, relation: 'repeat', existing: 1, quotes: [second] })])
    await extractFromSession(dir, session('s1', cwd, [['user', first!]]), llm)
    await gatePendingPatch(dir, listPendingPatches(dir)[0]!.record, gate({ decision: 'reject', reasons: ['临时指令被当成规则'], comment: '没说以后都要' }))
    assert.match(fs.readFileSync(path.join(dir, 'user', 'EXPERIENCE.md'), 'utf8'), /NEGATIVE_GATE_REJECT/)
    appendReviewLog(dir, { timestamp: 't', patchId: 'x', decision: 'reject', by: 'human', scope: 'user', target: 'preferences.md', contentPreview: '- 回复里加表情', reasons: ['用户删除'] })
    appendReviewLog(dir, { timestamp: 't', patchId: 'y', decision: 'reject', by: 'gate', scope: 'user', target: 'preferences.md', contentPreview: '- 端口用 8080', note: '事实错误：没有依据' })

    await extractFromSession(dir, session('s2', cwd, [['user', second!]]), llm)
    await gatePendingPatch(dir, listPendingPatches(dir)[0]!.record, gate({ decision: 'approve', reasons: [], comment: '' }))
    const [, byUser, automatic] = /<rejected_by_user[^>]*>([^]*)<\/rejected_by_user>[^]*<earlier_automatic_reviews[^>]*>([^]*)<\/earlier_automatic_reviews>/.exec(prompts[1]!)!
    assert.ok(byUser!.includes('加表情') && !byUser!.includes('回滚方法') && !byUser!.includes('8080'), byUser)
    assert.ok(automatic!.includes('8080') && !automatic!.includes('回滚方法') && !automatic!.includes('加表情'), automatic)
  }))

  it('keeps nothing of a habit the gate turned down for another reason', withDir(async (dir, cwd) => {
    await extractFromSession(dir, session('s1', cwd, [['user', '以后提交代码前先问我']]), model([habit()]))
    await gatePendingPatch(dir, listPendingPatches(dir)[0]!.record, { complete: async () => JSON.stringify({ decision: 'reject', reasons: ['与已有条目重复'], comment: '' }) })
    assert.equal(listPendingPatches(dir).length, 0)
    assert.equal(readCandidates(dir).length, 0)
  }))

  it('shows the reviewer the whole message around a partial quote', withDir(async (dir, cwd) => {
    const said = '以后回复第一行不用写「结论：」了。改成用表格列出改过的文件。'
    const llm = model([habit({ memory: '用表格列出改过的文件', basis: 'explicit', quotes: ['改成用表格列出改过的文件'] })])
    await extractFromSession(dir, session('s1', cwd, [['user', '先看看代码'], ['user', said]]), llm)
    const { rationale } = listPendingPatches(dir)[0]!.record.patch
    assert.ok(rationale.includes(said), rationale)
    assert.ok(!rationale.includes('先看看代码'), rationale)
  }))

  it('does not promote a candidate repeated inside the same session', withDir(async (dir, cwd) => {
    const s1 = [['user', '以后提交代码前先问我']] as Array<['user', string]>
    await extractFromSession(dir, session('s1', cwd, s1), model([habit({ basis: 'inferred' })]))
    await extractFromSession(dir, session('s1', cwd, [...s1, ['user', '再说一次先问我']]),
      model([habit({ relation: 'repeat', basis: 'inferred', existing: 1, quotes: [{ seq: 2, text: '再说一次先问我' }] })]))
    assert.equal(readCandidates(dir).length, 1)
    assert.equal(listPendingPatches(dir).length, 0)
  }))

  it('records a remembered habit the user had to repeat, without a new patch', withDir(async (dir, cwd) => {
    fs.mkdirSync(path.join(dir, 'user'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'user', 'preferences.md'), '## User Preferences\n\n- 提交代码前先问用户\n')
    await extractFromSession(dir, session('s1', cwd, [['user', '以后提交代码前先问我']]), model([habit({ relation: 'repeat', existing: 1 })]))
    assert.equal(listPendingPatches(dir).length, 0)
    assert.deepEqual(readRepeats(dir).map(r => [r.sessionId, r.entry]), [['s1', '- 提交代码前先问用户']])
  }))

  it('accepts a quote with words left out only when every part was said', withDir(async (dir, cwd) => {
    const text = '第一行别写结论了，这个停了。又忘了这茬。回复开头先叫我一声老周。'
    for (const [i, [quote, queued]] of ([['第一行别写结论了……回复开头先叫我一声老周', 1], ['第一行别写结论了...以后都写英文', 0]] as const).entries()) {
      const rsi = path.join(dir, String(i))
      const res = await extractFromSession(rsi, session('s1', cwd, [['user', text]]), model([habit({ memory: '回复开头先叫老周', quotes: [quote] })]))
      assert.deepEqual([res.queued, res.ungrounded], [queued, 1 - queued])
      if (queued) assert.deepEqual(listPendingPatches(rsi)[0]!.record.patch.quotes?.map(q => q.text), ['第一行别写结论了', '回复开头先叫我一声老周'])
    }
  }))

  it('replaces the old entry when the user changes their mind', withDir(async (dir, cwd) => {
    fs.mkdirSync(path.join(dir, 'user'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'user', 'preferences.md'), '## User Preferences\n\n- 提交代码前先问用户\n')
    await extractFromSession(dir, session('s1', cwd, [['user', '以后直接提交，不用问我']]),
      model([habit({ memory: '可以直接提交代码，不用先问', relation: 'contradict', existing: 1, quotes: [{ seq: 1, text: '以后直接提交，不用问我' }] })]))
    const patch = listPendingPatches(dir)[0]!.record.patch
    assert.equal(patch.op, 'replace_entry')
    assert.equal(patch.replacesEntry, '- 提交代码前先问用户')
  }))

  describe('before an old entry goes', () => {
    const table = '用 Markdown 表格列出改过的文件'
    const numbered = '把改动按 1. 2. 3. 编号列出'
    const said = '这改动没法引用。把改动标上编号列出来，以后都这样'
    const remember = (dir: string, ...entries: string[]) => {
      fs.mkdirSync(path.join(dir, 'user'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'user', 'preferences.md'), `## User Preferences\n\n${entries.map(e => `- ${e}\n`).join('')}`)
    }
    const mistaken = habit({ memory: `${numbered}，不再用表格`, relation: 'contradict', existing: 1, quotes: ['把改动标上编号列出来'] })
    const patches = (dir: string) => listPendingPatches(dir).map(p => [p.record.patch.op, p.record.patch.content, p.record.patch.replacesEntry])

    it('keeps it when the user only asked for one more thing', withDir(async (dir, cwd) => {
      remember(dir, table)
      const llm = model([mistaken])
      llm.overturn = () => JSON.stringify([{ id: 1, verdict: 'keep', memory: numbered }])
      await extractFromSession(dir, session('s1', cwd, [['user', said]]), llm)
      assert.ok(llm.asked[0]!.includes(said) && llm.asked[0]!.includes(table), 'judged on the whole message')
      assert.deepEqual(patches(dir), [['append', `- ${numbered}`, undefined]])
      assert.equal(listPendingPatches(dir)[0]!.record.patch.supersedes, undefined)
    }))

    it('keeps it when no usable answer comes back', withDir(async (dir, cwd) => {
      for (const [i, overturn] of [() => '不知道', () => '[]', () => { throw new LlmNoAnswerError('empty') }].entries()) {
        const rsi = path.join(dir, String(i))
        remember(rsi, table)
        const llm = Object.assign(model([mistaken]), { overturn })
        const res = await extractFromSession(rsi, session('s1', cwd, [['user', said]]), llm)
        assert.equal(res.status, 'done')
        assert.deepEqual(patches(rsi).map(p => p[0]), ['append'])
      }
    }))

    it('believes that the user called it off only with the words for it', withDir(async (dir, cwd) => {
      const text = `表格停了吧。${said}`
      for (const [quote, op] of [['表格停了吧', 'replace_entry'], ['以后不要用表格', 'append'], [undefined, 'append']] as const) {
        const rsi = path.join(dir, String(quote))
        remember(rsi, table)
        const llm = Object.assign(model([mistaken]), { overturn: () => JSON.stringify([{ id: 1, verdict: 'stopped', quote }]) })
        await extractFromSession(rsi, session('s1', cwd, [['user', text]]), llm)
        assert.deepEqual(patches(rsi).map(p => p[0]), [op])
      }
    }))

    it('takes "both cannot be done" only when it is found twice', withDir(async (dir, cwd) => {
      for (const [second, expected] of [['clash', ['replace_entry', `- ${numbered}，不再用表格`, `- ${table}`]], ['keep', ['append', `- ${numbered}`, undefined]]] as const) {
        const rsi = path.join(dir, second)
        remember(rsi, table)
        const verdicts = ['clash', second]
        const llm = Object.assign(model([mistaken]), { overturn: () => JSON.stringify([{ id: 1, verdict: verdicts.shift(), memory: numbered }]) })
        await extractFromSession(rsi, session('s1', cwd, [['user', said]]), llm)
        assert.deepEqual(patches(rsi), [expected])
      }
    }))

    it('does not remove a listed conflict the user never gave up', withDir(async (dir, cwd) => {
      remember(dir, table, '不要给改动编号')
      const llm = model([habit({ memory: numbered, conflicts: [1, 2], quotes: ['把改动标上编号列出来'] })])
      llm.overturn = () => JSON.stringify([{ id: 1, verdict: 'keep', memory: numbered }, { id: 2, verdict: 'stopped', quote: '把改动标上编号列出来' }])
      await extractFromSession(dir, session('s1', cwd, [['user', said]]), llm)
      assert.deepEqual(patches(dir), [['replace_entry', `- ${numbered}`, '- 不要给改动编号']])
    }))

    it('corrects a guess the same way, so that the denial is not confirmed later', withDir(async (dir, cwd) => {
      const llm = model([habit({ memory: table, basis: 'inferred', quotes: ['列个表格'] })], [{ ...mistaken, basis: 'inferred' }])
      llm.overturn = () => JSON.stringify([{ id: 1, verdict: 'keep', memory: numbered }])
      await extractFromSession(dir, session('s1', cwd, [['user', '列个表格']]), llm)
      await extractFromSession(dir, session('s2', cwd, [['user', said]]), llm)
      assert.deepEqual(readCandidates(dir).map(c => c.patch.content).sort(), [`- ${table}`, `- ${numbered}`].sort())
    }))

    it('drops the denial of a guess that still holds as well', withDir(async (dir, cwd) => {
      const llm = model([habit({ memory: table, basis: 'inferred', quotes: ['列个表格'] })], [habit({ memory: `${numbered}，不再用表格`, conflicts: [1], quotes: ['把改动标上编号列出来'] })])
      llm.overturn = () => JSON.stringify([{ id: 1, verdict: 'keep', memory: numbered }])
      await extractFromSession(dir, session('s1', cwd, [['user', '列个表格']]), llm)
      await extractFromSession(dir, session('s2', cwd, [['user', said]]), llm)
      assert.deepEqual(patches(dir), [['append', `- ${numbered}`, undefined]])
      assert.equal(readCandidates(dir).length, 1)
    }))

    it('asks nothing when nothing would go', withDir(async (dir, cwd) => {
      remember(dir, table)
      const llm = model([habit({ memory: numbered, quotes: ['把改动标上编号列出来'] })])
      await extractFromSession(dir, session('s1', cwd, [['user', said]]), llm)
      assert.equal(llm.asked.length, 0)
    }))

    it('tries the session again later when the provider is away', withDir(async (dir, cwd) => {
      remember(dir, table)
      const llm = Object.assign(model([mistaken], [mistaken]), { overturn: () => { throw new LlmUnavailableError('down') } })
      assert.equal((await extractFromSession(dir, session('s1', cwd, [['user', said]]), llm)).status, 'unavailable')
      assert.equal(listPendingPatches(dir).length, 0)
    }))
  })

  describe('a change of ways that is only seen, never announced', () => {
    const old = '改完后在根目录建 TODO.md'
    const now = '改完后不要建 TODO.md'
    const [first, second] = ['这次别建 TODO.md 了', 'TODO.md 又冒出来了，删掉，别建']
    const change = (over: object = {}) => habit({ memory: now, basis: 'inferred', relation: 'contradict', existing: 1, quotes: [first], ...over })
    const remember = (dir: string) => {
      fs.mkdirSync(path.join(dir, 'user'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'user', 'preferences.md'), `## User Preferences\n\n- ${old}\n`)
    }
    const patches = (dir: string) => listPendingPatches(dir).map(p => [p.record.patch.op, p.record.patch.content, p.record.patch.replacesEntry])
    const swap = [['replace_entry', `- ${now}`, `- ${old}`]]

    it('takes effect in the second session, whichever entry the model points at', withDir(async (dir, cwd) => {
      const answers = {
        'the old one': change({ quotes: [second] }),
        'the old one, in other words': change({ memory: '不再新建 TODO.md 待办文件', quotes: [second] }),
        'the old one as a conflict': change({ relation: 'new', existing: undefined, conflicts: [1], quotes: [second] }),
        'the guess, without the conflict': change({ relation: 'repeat', existing: 2, quotes: [second] }),
        'the guess and the conflict': change({ relation: 'repeat', existing: 2, conflicts: [1], quotes: [second] }),
      }
      for (const [name, answer] of Object.entries(answers)) {
        const rsi = path.join(dir, name)
        remember(rsi)
        const llm = Object.assign(model([change()], [answer]), { same: () => '{"same":true}' })
        await extractFromSession(rsi, session('s1', cwd, [['user', first!]]), llm)
        assert.deepEqual([patches(rsi), readCandidates(rsi).length], [[], 1], name)
        await extractFromSession(rsi, session('s2', cwd, [['user', second!]]), llm)
        assert.deepEqual(patches(rsi), swap, name)
        const { patch } = listPendingPatches(rsi)[0]!.record
        assert.equal(patch.supersedes, true, name)
        assert.deepEqual(patch.quotes!.map(q => q.text), [first, second], name)
        assert.equal(readCandidates(rsi).length, 0, name)
      }
    }))

    it('clears the other entries it rules out when it takes effect', withDir(async (dir, cwd) => {
      const other = '交付时附上待办文件'
      for (const [name, answer] of Object.entries({
        'at the guess': change({ relation: 'repeat', existing: 3, conflicts: [2], quotes: [second] }),
        'at the old habit': change({ conflicts: [2], quotes: [second] }),
      })) {
        const rsi = path.join(dir, name)
        remember(rsi)
        fs.appendFileSync(path.join(rsi, 'user', 'preferences.md'), `- ${other}\n`)
        const llm = Object.assign(model([change()], [answer]), { same: () => '{"same":true}' })
        await extractFromSession(rsi, session('s1', cwd, [['user', first!]]), llm)
        await extractFromSession(rsi, session('s2', cwd, [['user', second!]]), llm)
        assert.deepEqual(patches(rsi).sort(), [['remove_entry', '', `- ${other}`], ...swap].sort(), name)
      }
    }))

    it('does not take the opposite of a guess for its confirmation', withDir(async (dir, cwd) => {
      const third = '还是不要 TODO.md'
      const llm = model(
        [habit({ memory: old, basis: 'inferred', quotes: ['没做完的建个 TODO.md 写进去'] })],
        [change()],
        [change({ relation: 'repeat', existing: 2, conflicts: [1], quotes: [third] })],
      )
      await extractFromSession(dir, session('s1', cwd, [['user', '没做完的建个 TODO.md 写进去']]), llm)
      await extractFromSession(dir, session('s2', cwd, [['user', first!]]), llm)
      assert.deepEqual([patches(dir), readCandidates(dir).map(c => c.patch.content)], [[], [`- ${old}`, `- ${now}`]])
      assert.deepEqual(readCandidates(dir)[1]!.patch.quotes!.map(q => q.text), [first])
      await extractFromSession(dir, session('s3', cwd, [['user', third]]), llm)
      assert.deepEqual(patches(dir), [['append', `- ${now}`, undefined]])
      assert.deepEqual(readCandidates(dir), [], 'the guess it rules out is gone too')
    }))

    it('does not count twice within one session', withDir(async (dir, cwd) => {
      remember(dir)
      const llm = Object.assign(model([change()], [change({ quotes: [second] })]), { same: () => '{"same":true}' })
      await extractFromSession(dir, session('s1', cwd, [['user', first!]]), llm)
      await extractFromSession(dir, session('s1', cwd, [['user', first!], ['assistant', '好'], ['user', second!]]), llm)
      assert.deepEqual(patches(dir), [])
    }))

    it('does not put two different new ways together', withDir(async (dir, cwd) => {
      for (const same of ['{"same":false}', '不知道']) {
        const rsi = path.join(dir, same)
        remember(rsi)
        const llm = Object.assign(model([change()], [change({ memory: '待办写进 issue，不建文件', quotes: [second] })]), { same: () => same })
        await extractFromSession(rsi, session('s1', cwd, [['user', first!]]), llm)
        await extractFromSession(rsi, session('s2', cwd, [['user', second!]]), llm)
        assert.deepEqual([patches(rsi), readCandidates(rsi).length], [[], 2])
      }
    }))
  })

  describe('wrong entries in memory', () => {
    const remember = (dir: string, ...entries: string[]) => {
      fs.mkdirSync(path.join(dir, 'user'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'user', 'preferences.md'), `## User Preferences\n\n${entries.map(e => `- ${e}\n`).join('')}`)
    }
    const right = '函数都要写中文 docstring'
    const wrong = '函数不需要写 docstring'
    const said = '函数上没有说明，都加上中文 docstring'

    it('replaces the wrong entry when a guessed habit is confirmed', withDir(async (dir, cwd) => {
      const guess = habit({ memory: right, basis: 'inferred', quotes: [said] })
      const llm = model([guess], [{ ...guess, relation: 'repeat', existing: 2, conflicts: [1] }])
      await extractFromSession(dir, session('s1', cwd, [['user', said]]), llm)
      remember(dir, wrong)
      await extractFromSession(dir, session('s2', cwd, [['user', said]]), llm)
      const patches = listPendingPatches(dir).map(p => p.record.patch)
      assert.deepEqual(patches.map(p => [p.op, p.content, p.replacesEntry]), [['replace_entry', `- ${right}`, `- ${wrong}`]])
    }))

    it('removes the wrong entry when the right one is already remembered', withDir(async (dir, cwd) => {
      remember(dir, right, wrong)
      const res = await extractFromSession(dir, session('s1', cwd, [['user', said]]),
        model([habit({ memory: right, basis: 'inferred', relation: 'repeat', existing: 1, conflicts: [2], quotes: [said] })]))
      assert.equal(res.repeats, 1)
      const patches = listPendingPatches(dir).map(p => p.record)
      assert.deepEqual(patches.map(p => [p.patch.op, p.patch.replacesEntry]), [['remove_entry', `- ${wrong}`]])
      assert.equal((await handleApproveCommand(patches[0]!.id, { rsiDir: dir })).kind, 'success')
      const memory = fs.readFileSync(path.join(dir, 'user', 'preferences.md'), 'utf8')
      assert.ok(memory.includes(right) && !memory.includes(wrong))
      assert.deepEqual(readAdoptions(dir), []) // nothing was added that could be tried out or rolled back
    }))

    it('keeps the wrong entry after a single guess', withDir(async (dir, cwd) => {
      remember(dir, wrong)
      await extractFromSession(dir, session('s1', cwd, [['user', said]]),
        model([habit({ memory: right, basis: 'inferred', conflicts: [1], quotes: [said] })]))
      assert.equal(listPendingPatches(dir).length, 0)
      assert.equal(readCandidates(dir).length, 1)
    }))

    it('keeps a global habit when the user exempts one project', withDir(async (dir, cwd) => {
      const text = '这个项目以后不用补测试，其他项目照旧'
      for (const link of [{ relation: 'contradict', existing: 1 }, { conflicts: [1] }]) {
        const rsi = path.join(dir, String(Object.keys(link).length))
        remember(rsi, '改完代码要补测试')
        await extractFromSession(rsi, session('s1', cwd, [['user', text]]),
          model([habit({ memory: '本项目不要补测试', scope: 'project', quotes: [text], ...link })]))
        const patches = listPendingPatches(rsi).map(p => p.record.patch)
        assert.deepEqual(patches.map(p => [p.scope, p.target, p.op]), [['domain', '1_declarative_memory.md', 'append']])
      }
    }))
  })

  it('sends only what is new when a session continues', withDir(async (dir, cwd) => {
    const first: Array<['user', string]> = [['user', '第一句要求']]
    await extractFromSession(dir, session('s1', cwd, first), model([]))
    assert.equal(readExtractState(dir).sessions['s1']!.lastSeq, 1)
    const idle = model([])
    assert.equal((await extractFromSession(dir, session('s1', cwd, first), idle)).status, 'nothing_new')
    assert.equal(idle.prompts.length, 0)
    await extractFromSession(dir, session('s1', cwd, [...first, ['user', '第二句要求']]), idle)
    assert.match(idle.prompts[0]!, /第二句要求/)
  }))

  it('keeps its place when the model fails, so the session is retried', withDir(async (dir, cwd) => {
    const s = session('s1', cwd, [['user', '以后提交代码前先问我']])
    const res = await extractFromSession(dir, s, { complete: async () => '抱歉，无法完成' })
    assert.equal(res.status, 'failed')
    assert.ok(readExtractState(dir).sessions['s1']!.lastSeq < 1)
    assert.equal((await extractFromSession(dir, s, model([habit()]))).status, 'done')
  }))

  it('never sends a secret to the model', withDir(async (dir, cwd) => {
    const m = model([])
    await extractFromSession(dir, session('s1', cwd, [['user', '配置 CMI_API_KEY: ab1c2d3e45fghi67jklm 然后继续']]), m)
    assert.equal(m.prompts.length, 1)
    assert.ok(!m.prompts[0]!.includes('ab1c2d3e45fghi67jklm'))
  }))

  it('sends nothing when redaction fails', withDir(async (dir, cwd) => {
    const m = model([])
    const res = await extractFromSession(dir, session('s1', cwd, [['user', '你好']]), m, {
      makeRedactor: () => () => { throw new Error('boom') },
    })
    assert.equal(res.status, 'failed')
    assert.equal(m.prompts.length, 0)
  }))

  it('shows candidates in /rsi-review and lets the user confirm one', withDir(async (dir, cwd) => {
    await extractFromSession(dir, session('s1', cwd, [['user', '以后提交代码前先问我']]), model([habit({ basis: 'inferred' })]))
    const id = readCandidates(dir)[0]!.id
    assert.match(handleReviewCommand({ rsiDir: dir }).text, new RegExp(id))
    assert.equal((await handleApproveCommand(id, { rsiDir: dir })).kind, 'success')
    assert.match(fs.readFileSync(path.join(dir, 'user', 'preferences.md'), 'utf8'), /提交代码前先问用户/)
    assert.equal(readCandidates(dir).length, 0)
  }))
})
