/** Wrong habits are found and undone from the user's own past words, without the user saying anything. */
import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { handleMemoryCommand, handleRestoreCommand } from '../src/commands/memory.ts'
import { activeAdoptions, appendAdoption } from '../src/evolution/adoption.ts'
import { evidenceFor, ownWords, recordEvidence, type UserQuote } from '../src/evolution/evidence.ts'
import { LlmNoAnswerError, LlmUnavailableError, type LlmClient } from '../src/evolution/llm-client.ts'
import { readCorrections, judgeEntries, runSelfCheck } from '../src/evolution/self-check.ts'
import { initRsiRepo } from '../src/loader/rsi-repo.ts'

const NOW = new Date('2026-12-24T00:00:00Z')
const later = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000)
const quote = (text: string, over: Partial<UserQuote> = {}): UserQuote =>
  ({ text, message: text, sessionId: 's1', at: '2026-12-20T00:00:00.000Z', projectKey: 'shop-1', ...over })

type Answer = { verdict: string; fixed?: string; habit?: number }
/** Judges by entry text, so the order and grouping of questions do not matter. */
function judge(byEntry: Record<string, Answer | Answer[]>) {
  const prompts: string[] = []
  const asked = new Map<string, number>()
  const llm: LlmClient = {
    async complete(_system, messages) {
      const prompt = messages[0]!.content
      prompts.push(prompt)
      return JSON.stringify([...prompt.matchAll(/<item id="(\d+)"[^>]*>\n记忆：(.*)/g)].map(([, id, text]) => {
        const a = byEntry[text!] ?? { verdict: 'ok' }
        const n = asked.get(text!) ?? 0
        asked.set(text!, n + 1)
        return { id: Number(id), ...(Array.isArray(a) ? a[Math.min(n, a.length - 1)] : a) }
      }))
    },
  }
  return { llm, prompts }
}

function withRepo(fn: (dir: string) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-self-'))
    initRsiRepo(dir)
    fs.mkdirSync(path.join(dir, 'projects', 'shop-1'), { recursive: true })
    try {
      await fn(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}
const PREFS = 'user/preferences.md'
const SHOP = 'projects/shop-1/1_declarative_memory.md'
const write = (dir: string, file: string, ...lines: string[]) => fs.writeFileSync(path.join(dir, file), `## Memory\n\n${lines.join('\n')}\n`)
const entries = (dir: string, file = PREFS) =>
  fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), 'utf8').split('\n').filter(l => l.startsWith('- ')) : []
const back = (dir: string, entry: string, quotes: UserQuote[], partial = false) => recordEvidence(dir, entry, { quotes, partial }, NOW)
const restore = (dir: string, input: string) => handleRestoreCommand({}, { rawInput: input } as any, { rsiDir: dir, now: () => later(48) })

const WRONG = '- 总结不超过 5 条'
const RIGHT = '- 总结不超过 3 条'
const distorted = { '总结不超过 5 条': { verdict: 'distorted', fixed: '总结不超过 3 条' } }

describe('self-check', () => {
  it('rewrites a distorted entry to what the user said, commits it, and logs it', withRepo(async dir => {
    write(dir, PREFS, '- 用中文回答', WRONG)
    back(dir, WRONG, [quote('总结最多三条')])
    appendAdoption(dir, { adoptedAt: NOW.toISOString(), patchId: 'p1', scope: 'user', projectKey: null, target: 'preferences.md', contentPreview: WRONG, content: WRONG, trial: true, topicKeys: [] })
    const res = await runSelfCheck(dir, judge(distorted).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), ['- 用中文回答', RIGHT])
    assert.equal(res.corrected, 1)
    assert.equal(evidenceFor(dir, RIGHT)?.quotes[0]?.text, '总结最多三条')
    assert.deepEqual(activeAdoptions(dir).map(a => a.content), [RIGHT])
    assert.equal(readCorrections(dir)[0]!.before, WRONG)
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).trim(), '')
  }))

  it('changes nothing on one wrong verdict that is not repeated', withRepo(async dir => {
    write(dir, PREFS, RIGHT)
    back(dir, RIGHT, [quote('总结最多三条')])
    const { llm } = judge({ '总结不超过 3 条': [{ verdict: 'not_user' }, { verdict: 'ok' }] })
    await runSelfCheck(dir, llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [RIGHT])
  }))

  it('asks about an entry once, and again only when its evidence changes', withRepo(async dir => {
    write(dir, PREFS, RIGHT)
    back(dir, RIGHT, [quote('总结最多三条')])
    const { llm, prompts } = judge({})
    for (let i = 0; i < 5; i++) await runSelfCheck(dir, llm, { now: () => later(24 * i) })
    assert.equal(prompts.length, 1)
    back(dir, RIGHT, [quote('还是五条吧', { sessionId: 's2', at: NOW.toISOString() })])
    await runSelfCheck(dir, llm, { now: () => later(200) })
    assert.equal(prompts.length, 2)
  }))

  it('never asks about entries without quotes or in the user\'s own wording', withRepo(async dir => {
    write(dir, PREFS, '- 来源未知', '- 我自己写的')
    recordEvidence(dir, '- 我自己写的', ownWords('- 我自己写的', null, NOW), NOW)
    const { llm, prompts } = judge({})
    await runSelfCheck(dir, llm, { now: () => NOW })
    assert.equal(prompts.length, 0)
  }))

  it('still asks when the entry repeats a pasted sentence word for word', withRepo(async dir => {
    write(dir, PREFS, '- 接口都用 GraphQL')
    back(dir, '- 接口都用 GraphQL', [quote('接口都用 GraphQL', { message: '这篇文章说：接口都用 GraphQL。你怎么看？' })])
    await runSelfCheck(dir, judge({ '接口都用 GraphQL': { verdict: 'not_user' } }).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [])
  }))

  it('accepts answers that leave out the brackets of the array', async () => {
    const item = (entry: string) => ({ entry, scope: 'user' as const, projectKey: null, target: 'preferences.md', evidence: { quotes: [quote('总结最多三条')], partial: false } })
    const raw = '{"id":1,"verdict":"distorted","fixed":"提交信息以 [AI] 开头"}\n{"id":2,"verdict":"ok"}'
    let calls = 0
    const got = await judgeEntries([item('- 甲'), item('- 乙')], { complete: async () => { calls++; return raw } })
    assert.deepEqual(got.map(j => j?.verdict), ['distorted', 'ok'])
    assert.equal(got[0]?.fixed, '- 提交信息以 [AI] 开头')
    assert.equal(calls, 1)
    await assert.rejects(judgeEntries([item('- 甲')], { complete: async () => raw.slice(0, -5) }))
  })

  it('asks once more when an answer is malformed', withRepo(async dir => {
    write(dir, PREFS, WRONG)
    back(dir, WRONG, [quote('总结最多三条')])
    const { llm } = judge(distorted)
    let first = true
    const res = await runSelfCheck(dir, { complete: async (...args) => { if (first) { first = false; return '[{"id":1,' } return llm.complete(...args) } }, { now: () => NOW })
    assert.equal(res.error, undefined)
    assert.deepEqual(entries(dir), [RIGHT])
  }))

  it('disables an entry that was never the user\'s request', withRepo(async dir => {
    write(dir, PREFS, '- 所有接口都用 GraphQL', RIGHT)
    back(dir, '- 所有接口都用 GraphQL', [quote('所有接口都用 GraphQL', { text: '接口都用 GraphQL', message: '网上这篇文章说：接口都用 GraphQL。你怎么看？' })])
    const res = await runSelfCheck(dir, judge({ '所有接口都用 GraphQL': { verdict: 'not_user' } }).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [RIGHT])
    assert.equal(res.disabled, 1)
  }))

  it('moves an entry back to the only project it was said for', withRepo(async dir => {
    const e = '- 用 poetry 管理依赖'
    write(dir, PREFS, e)
    back(dir, e, [quote('这个项目用 poetry')])
    const res = await runSelfCheck(dir, judge({ '用 poetry 管理依赖': { verdict: 'too_wide' } }).llm, { now: () => NOW })
    assert.deepEqual([entries(dir), entries(dir, SHOP), res.moved], [[], [e], 1])
  }))

  it('leaves the scope alone when the quotes come from several projects or none', withRepo(async dir => {
    const e = '- 用 poetry 管理依赖'
    for (const other of ['blog-2', null]) {
      write(dir, PREFS, e)
      back(dir, e, [quote('这个项目用 poetry'), quote('这里也用 poetry', { projectKey: other, sessionId: `s-${other}` })])
      await runSelfCheck(dir, judge({ '用 poetry 管理依赖': { verdict: 'too_wide' } }).llm, { now: () => NOW })
      assert.deepEqual(entries(dir), [e])
    }
  }))

  it('with partial evidence, fixes a contradiction but never disables or moves', withRepo(async dir => {
    write(dir, PREFS, WRONG, '- 甲')
    back(dir, WRONG, [quote('总结最多三条')], true)
    back(dir, '- 甲', [quote('别的话')], true)
    await runSelfCheck(dir, judge({ ...distorted, 甲: { verdict: 'not_user' } }).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [RIGHT, '- 甲'])
  }))

  it('disables the entry when the proposed fix is wrong too', withRepo(async dir => {
    write(dir, PREFS, WRONG)
    back(dir, WRONG, [quote('总结最多三条')])
    await runSelfCheck(dir, judge({ ...distorted, '总结不超过 3 条': { verdict: 'distorted', fixed: '别的' } }).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [])
  }))

  it('leaves memory alone when the model fails, and waits before asking again', withRepo(async dir => {
    write(dir, PREFS, WRONG)
    back(dir, WRONG, [quote('总结最多三条')])
    let calls = 0
    const broken: LlmClient = { complete: async () => { calls++; return 'not json' } }
    await runSelfCheck(dir, broken, { now: () => NOW })
    await runSelfCheck(dir, broken, { now: () => later(1) })
    assert.equal(calls, 2)
    assert.deepEqual(entries(dir), [WRONG])
    const down: LlmClient = { complete: async () => { throw new LlmUnavailableError('down') } }
    await runSelfCheck(dir, down, { now: () => later(7) })
    await runSelfCheck(dir, judge(distorted).llm, { now: () => later(7) })
    assert.deepEqual(entries(dir), [RIGHT])
  }))

  it('does not touch an entry that changed while the model was answering', withRepo(async dir => {
    write(dir, PREFS, WRONG)
    back(dir, WRONG, [quote('总结最多三条')])
    const { llm } = judge(distorted)
    const slow: LlmClient = { complete: async (...args) => { write(dir, PREFS, '- 用户刚改过'); return llm.complete(...args) } }
    const res = await runSelfCheck(dir, slow, { now: () => NOW })
    assert.deepEqual(entries(dir), ['- 用户刚改过'])
    assert.equal(res.corrected, 0)
    assert.equal(readCorrections(dir).length, 0)
  }))
})

describe('undoing a correction', () => {
  it('shows it in /rsi-memory, restores it, and never corrects it again', withRepo(async dir => {
    write(dir, PREFS, '- 用中文回答', WRONG)
    back(dir, WRONG, [quote('总结最多三条')])
    await runSelfCheck(dir, judge(distorted).llm, { now: () => NOW })
    const id = readCorrections(dir)[0]!.id
    const shown = await handleMemoryCommand({ workingDirectory: { ensure: async () => os.homedir() } }, { rawInput: '', agent: { session: {} } } as any, { rsiDir: dir, now: () => NOW })
    assert.match(shown.text, new RegExp(`${id}[\\s\\S]*总结不超过 5 条[\\s\\S]*总结不超过 3 条[\\s\\S]*总结最多三条`))
    assert.equal((await restore(dir, id)).kind, 'success')
    assert.deepEqual(entries(dir), ['- 用中文回答', WRONG])
    await runSelfCheck(dir, judge(distorted).llm, { now: () => later(72) })
    assert.deepEqual(entries(dir), ['- 用中文回答', WRONG])
    const again = await handleMemoryCommand({ workingDirectory: { ensure: async () => os.homedir() } }, { rawInput: '', agent: { session: {} } } as any, { rsiDir: dir, now: () => NOW })
    assert.doesNotMatch(again.text, new RegExp(id))
    assert.equal((await restore(dir, id)).kind, 'error')
  }))

  it('restores a disabled and a moved entry to where they were', withRepo(async dir => {
    write(dir, PREFS, '- 甲', '- 乙')
    back(dir, '- 甲', [quote('甲话')])
    back(dir, '- 乙', [quote('乙话')])
    await runSelfCheck(dir, judge({ 甲: { verdict: 'not_user' }, 乙: { verdict: 'too_wide' } }).llm, { now: () => NOW })
    assert.deepEqual([entries(dir), entries(dir, SHOP)], [[], ['- 乙']])
    for (const c of readCorrections(dir)) await restore(dir, c.id)
    assert.deepEqual([entries(dir).sort(), entries(dir, SHOP)], [['- 乙', '- 甲'].sort(), []])
  }))
})

describe('self-check of entries without quotes', () => {
  const GUESS = '- 函数不写 docstring'
  const HABIT = '- 新函数都写中文 docstring'
  const conflict = { '函数不写 docstring': { verdict: 'contradicted', habit: 1 } }
  const adopted = (dir: string, entry: string, over: object = {}) => appendAdoption(dir, {
    adoptedAt: NOW.toISOString(), patchId: `p-${entry}`, scope: 'user', projectKey: null, target: 'preferences.md', contentPreview: entry, content: entry, trial: true, topicKeys: [], ...over,
  })
  const setup = (dir: string, over: object = {}) => {
    write(dir, PREFS, GUESS, HABIT)
    back(dir, HABIT, [quote('新写的函数都加上中文 docstring')])
    adopted(dir, GUESS, over)
  }

  it('disables one the plugin wrote when it contradicts what the user said, and restores it for good', withRepo(async dir => {
    setup(dir)
    const { llm, prompts } = judge(conflict)
    const res = await runSelfCheck(dir, llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [HABIT])
    assert.equal(res.disabled, 1)
    const [c] = readCorrections(dir)
    assert.equal(c!.verdict, 'contradicted')
    assert.deepEqual(c!.quotes, ['新写的函数都加上中文 docstring'])
    assert.equal(execFileSync('git', ['status', '--porcelain', '--', 'user', 'corrections.jsonl', 'adoptions.jsonl'], { cwd: dir, encoding: 'utf8' }).trim(), '')
    await restore(dir, c!.id)
    const asked = prompts.length
    await runSelfCheck(dir, llm, { now: () => later(72) })
    assert.ok(entries(dir).includes(GUESS))
    assert.equal(prompts.length, asked)
  }))

  it('disables the same entry again when it is learned again', withRepo(async dir => {
    setup(dir)
    await runSelfCheck(dir, judge(conflict).llm, { now: () => NOW })
    write(dir, PREFS, GUESS, HABIT)
    adopted(dir, GUESS) // the same patch id: it is made from the content
    assert.equal(activeAdoptions(dir).length, 1)
    await runSelfCheck(dir, judge(conflict).llm, { now: () => later(24) })
    assert.deepEqual(entries(dir), [HABIT])
  }))

  it('leaves entries alone that the user approved or whose origin is unknown', withRepo(async dir => {
    setup(dir, { trial: undefined })
    await runSelfCheck(dir, judge(conflict).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [GUESS, HABIT])
    write(dir, PREFS, '- 来源未知', HABIT)
    await runSelfCheck(dir, judge({ 来源未知: { verdict: 'contradicted', habit: 1 } }).llm, { now: () => later(24) })
    assert.deepEqual(entries(dir), ['- 来源未知', HABIT])
  }))

  it('needs the second, separate question to agree, and a habit that exists', withRepo(async dir => {
    setup(dir)
    for (const answers of [[{ verdict: 'contradicted', habit: 1 }, { verdict: 'ok' }], [{ verdict: 'contradicted', habit: 9 }], [{ verdict: 'contradicted' }]]) {
      fs.rmSync(path.join(dir, 'state', 'self-check.json'), { force: true })
      await runSelfCheck(dir, judge({ '函数不写 docstring': answers as Answer[] }).llm, { now: () => NOW })
      assert.deepEqual(entries(dir), [GUESS, HABIT])
    }
  }))

  it('compares a pair once, and only with habits learned since', withRepo(async dir => {
    setup(dir)
    const { llm, prompts } = judge({})
    for (let i = 0; i < 4; i++) await runSelfCheck(dir, llm, { now: () => later(24 * i) })
    assert.equal(prompts.length, 2) // the habit against its quote, then the pair
    write(dir, PREFS, GUESS, HABIT, '- 回复用中文')
    back(dir, '- 回复用中文', [quote('用中文回答')])
    await runSelfCheck(dir, llm, { now: () => later(200) })
    assert.equal(prompts.length, 4)
    assert.match(prompts[3]!, /回复用中文/)
    assert.doesNotMatch(prompts[3]!, /中文 docstring/)
  }))

  it('still holds the user\'s words against it when only the habit\'s reach was doubted', withRepo(async dir => {
    setup(dir)
    back(dir, HABIT, [quote('新写的函数都加上中文 docstring', { projectKey: 'api-2', sessionId: 's2' })]) // said in two projects: nowhere to move it
    await runSelfCheck(dir, judge({ ...conflict, '新函数都写中文 docstring': { verdict: 'too_wide' } }).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [HABIT])
  }))

  it('still holds the user\'s words against it when a second look cleared the habit', withRepo(async dir => {
    setup(dir)
    await runSelfCheck(dir, judge({ ...conflict, '新函数都写中文 docstring': [{ verdict: 'distorted', fixed: '新函数写 docstring' }, { verdict: 'ok' }] }).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [HABIT])
  }))

  it('does not trust a habit whose quotes were doubted twice', withRepo(async dir => {
    write(dir, PREFS, GUESS, HABIT)
    adopted(dir, GUESS)
    back(dir, HABIT, [quote('文章里说函数要写 docstring')], true) // partial: doubted, but never disabled for it
    await runSelfCheck(dir, judge({ ...conflict, '新函数都写中文 docstring': { verdict: 'not_user' } }).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [GUESS, HABIT])
  }))

  it('does not hold words against it that the user took back, or said for one project', withRepo(async dir => {
    write(dir, PREFS, GUESS)
    adopted(dir, GUESS)
    back(dir, HABIT, [quote('新写的函数都加上中文 docstring')]) // its entry is gone: superseded
    write(dir, SHOP, '- 本项目函数都写 docstring')
    back(dir, '- 本项目函数都写 docstring', [quote('只有这个项目要写 docstring')])
    await runSelfCheck(dir, judge(conflict).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [GUESS])
  }))
})

describe('self-check of habits the user has since changed', () => {
  const OLD = '- 回复开头称呼「老周」'
  const NEW = '- 回复第一行写「结论：」'
  const CHANGE = '以后不要称呼「老周」了，第一行改写「结论：」'
  const ok = { verdict: 'ok' }
  const over = { verdict: 'contradicted', habit: 1 }
  const setup = (dir: string, old = OLD) => {
    write(dir, PREFS, old, NEW)
    back(dir, old, [quote('开头先叫我「老周」', { at: '2026-12-01T00:00:00.000Z' })])
    back(dir, NEW, [quote('第一行改写「结论：」', { at: '2026-12-10T00:00:00.000Z', sessionId: 's2', message: CHANGE })])
  }

  it('disables a habit the user later took back, though the words are filed under the new habit', withRepo(async dir => {
    setup(dir)
    const { llm, prompts } = judge({ '回复开头称呼「老周」': [ok, over, over] })
    const res = await runSelfCheck(dir, llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [NEW])
    assert.equal(res.disabled, 1)
    assert.match(prompts[1]!, /以后不要称呼「老周」了/) // the whole message: the quote alone does not take anything back
    const [c] = readCorrections(dir)
    assert.equal(c!.verdict, 'outdated')
    assert.deepEqual(c!.quotes, ['第一行改写「结论：」'])
    await restore(dir, c!.id)
    const asked = prompts.length
    await runSelfCheck(dir, llm, { now: () => later(72) })
    assert.deepEqual(entries(dir), [NEW, OLD])
    assert.equal(prompts.length, asked)
  }))

  it('compares each pair once, and only with words said later', withRepo(async dir => {
    setup(dir)
    const { llm, prompts } = judge({ '回复第一行写「结论：」': [ok, { verdict: 'contradicted', habit: 1 }] })
    for (let i = 0; i < 3; i++) await runSelfCheck(dir, llm, { now: () => later(24 * i) })
    assert.deepEqual(entries(dir), [OLD, NEW])
    assert.equal(prompts.length, 2)
    assert.doesNotMatch(prompts[1]!, /<item[^>]*>\n记忆：回复第一行/)
  }))

  it('remembers what it compared when a later question fails', withRepo(async dir => {
    const NOTE = '- 依赖写死版本'
    const CHINESE = '- 用中文回答'
    setup(dir)
    write(dir, PREFS, OLD, NEW, NOTE)
    appendAdoption(dir, { adoptedAt: NOW.toISOString(), patchId: 'n1', scope: 'user', projectKey: null, target: 'preferences.md', contentPreview: NOTE, content: NOTE, trial: true, topicKeys: [] })
    await runSelfCheck(dir, judge({}).llm, { now: () => NOW })
    write(dir, PREFS, OLD, NEW, NOTE, CHINESE)
    back(dir, CHINESE, [quote('用中文回答')])
    let calls = 0
    const broken: LlmClient = {
      async complete(_system, messages) {
        if (++calls > 1) throw new Error('down')
        return judge({}).llm.complete('', messages)
      },
    }
    assert.match((await runSelfCheck(dir, broken, { now: () => later(24) })).error!, /down/)
    const { llm, prompts } = judge({})
    await runSelfCheck(dir, llm, { now: () => later(48) })
    assert.equal(prompts.length, 2) // the older habits, then the note, each against the new habit only
    assert.ok(prompts.every(p => /习惯：用中文回答/.test(p) && !/习惯：回复/.test(p)))
  }))

  it('confirms with only what the user said after the older habit', withRepo(async dir => {
    write(dir, PREFS, OLD, NEW)
    back(dir, OLD, [quote('以后开头先叫我「老周」', { at: '2026-12-05T00:00:00.000Z' })])
    back(dir, NEW, [
      quote('开头什么都不要称呼', { at: '2026-12-01T00:00:00.000Z' }), // taken back by the request for 老周
      quote('第一行写「结论：」', { at: '2026-12-10T00:00:00.000Z', sessionId: 's2' }),
    ])
    const { llm, prompts } = judge({ '回复开头称呼「老周」': [ok, over, ok] })
    await runSelfCheck(dir, llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [OLD, NEW])
    assert.match(prompts.at(-1)!, /第一行写「结论：」/)
    assert.doesNotMatch(prompts.at(-1)!, /开头什么都不要称呼/)
  }))

  it('needs the second, separate question to agree', withRepo(async dir => {
    setup(dir)
    await runSelfCheck(dir, judge({ '回复开头称呼「老周」': [ok, over, ok] }).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [OLD, NEW])
  }))

  it('keeps the part of a merged entry that still holds, with both quotes behind it', withRepo(async dir => {
    const merged = '- 回复开头称呼「老周」，并列出改过的文件'
    setup(dir, merged)
    const answers = { '回复开头称呼「老周」，并列出改过的文件': [ok, { ...over, rest: '回复里列出改过的文件' }, over] }
    const res = await runSelfCheck(dir, judge(answers).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), ['- 回复里列出改过的文件', NEW])
    assert.equal(res.corrected, 1)
    assert.equal(evidenceFor(dir, '- 回复里列出改过的文件')!.quotes.length, 2)
  }))

  it('leaves a merged entry alone when the part said to hold was taken back too', withRepo(async dir => {
    const merged = '- 回复开头称呼「老周」，并列出改过的文件'
    setup(dir, merged)
    const answers = { '回复开头称呼「老周」，并列出改过的文件': [ok, { ...over, rest: '开头称呼「老周」' }, over], '开头称呼「老周」': over }
    await runSelfCheck(dir, judge(answers).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [merged, NEW])
  }))

  it('does not let words for one project overrule a general habit, nor touch the user\'s own wording', withRepo(async dir => {
    write(dir, PREFS, OLD)
    back(dir, OLD, [quote('开头先叫我「老周」', { at: '2026-12-01T00:00:00.000Z' })])
    write(dir, SHOP, '- 本项目不要称呼「老周」')
    back(dir, '- 本项目不要称呼「老周」', [quote('这个项目里别叫「老周」')])
    await runSelfCheck(dir, judge({ '回复开头称呼「老周」': [ok, over, over] }).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [OLD])
    setup(dir)
    recordEvidence(dir, OLD, ownWords(OLD, null, new Date('2026-12-05T00:00:00Z')), NOW)
    await runSelfCheck(dir, judge({ '回复开头称呼「老周」': over }).llm, { now: () => later(24) })
    assert.deepEqual(entries(dir), [OLD, NEW])
  }))
})

describe('answers that are not a habit', () => {
  it('never stores the model\'s remark about the quotes as memory', withRepo(async dir => {
    for (const fixed of ['用户没有要求总结的条数。', '原话中没有任何关于总结条数的要求', '无此习惯：用户从未提出', '当时只是要求那一次总结短一点，并非每次都要这样', 'The user never asked for a limit']) {
      write(dir, PREFS, WRONG)
      back(dir, WRONG, [quote('总结最多三条')])
      fs.rmSync(path.join(dir, 'state', 'self-check.json'), { force: true })
      await runSelfCheck(dir, judge({ '总结不超过 5 条': { verdict: 'distorted', fixed } }).llm, { now: () => NOW })
      assert.deepEqual(entries(dir), [WRONG], fixed)
    }
  }))

  it('still accepts a habit about quoting when the user spoke of it', withRepo(async dir => {
    write(dir, PREFS, '- 引用时改写原话')
    back(dir, '- 引用时改写原话', [quote('引用时原话不要改')])
    await runSelfCheck(dir, judge({ 引用时改写原话: { verdict: 'distorted', fixed: '引用时原话不要改' } }).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), ['- 引用时原话不要改'])
  }))
})

/** Experiments measure what each limit on the model is worth by leaving it out. */
describe('self-check with one limit left out, for experiments only', () => {
  const OLD = '- 回复开头称呼「老周」'
  const NEW = '- 回复第一行写「结论：」'
  const ok = { verdict: 'ok' }
  const over = { verdict: 'contradicted', habit: 1 }
  const twoHabits = (dir: string) => {
    write(dir, PREFS, OLD, NEW)
    back(dir, OLD, [quote('开头先叫我「老周」', { at: '2026-12-10T00:00:00.000Z' })])
    back(dir, NEW, [quote('不要称呼，第一行写「结论：」', { at: '2026-12-01T00:00:00.000Z' })])
  }

  it('changes an entry on the first answer without the second question', withRepo(async dir => {
    write(dir, PREFS, WRONG)
    back(dir, WRONG, [quote('总结最多三条')])
    const once = { '总结不超过 5 条': [distorted['总结不超过 5 条'], ok] }
    await runSelfCheck(dir, judge(once).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [WRONG])
    fs.rmSync(path.join(dir, 'state', 'self-check.json'))
    const { llm, prompts } = judge(once)
    await runSelfCheck(dir, llm, { now: () => NOW, without: ['confirm'] })
    assert.deepEqual(entries(dir), [RIGHT])
    assert.equal(prompts.length, 1)
  }))

  it('ends a habit, and an entry without quotes, on the first answer too', withRepo(async dir => {
    const NOTE = '- 开头写问候语'
    write(dir, PREFS, OLD, NEW, NOTE)
    back(dir, OLD, [quote('开头先叫我「老周」', { at: '2026-12-01T00:00:00.000Z' })])
    back(dir, NEW, [quote('不要称呼，第一行写「结论：」', { at: '2026-12-10T00:00:00.000Z' })])
    appendAdoption(dir, { adoptedAt: NOW.toISOString(), patchId: 'n1', scope: 'user', projectKey: null, target: 'preferences.md', contentPreview: NOTE, content: NOTE, trial: true, topicKeys: [] })
    const answers = { '回复开头称呼「老周」': [ok, over, ok], 开头写问候语: [over, ok] }
    await runSelfCheck(dir, judge(answers).llm, { now: () => NOW, without: ['confirm'] })
    assert.deepEqual(entries(dir), [NEW])
  }))

  it('lets earlier words end a habit, but never holds a habit against itself', withRepo(async dir => {
    twoHabits(dir)
    const answers = { '回复开头称呼「老周」': [ok, over] }
    await runSelfCheck(dir, judge(answers).llm, { now: () => NOW })
    assert.deepEqual(entries(dir), [OLD, NEW])
    const { llm, prompts } = judge({ '回复开头称呼「老周」': [ok, over, over] })
    fs.rmSync(path.join(dir, 'state', 'self-check.json'))
    await runSelfCheck(dir, llm, { now: () => NOW, without: ['later'] })
    assert.deepEqual(entries(dir), [NEW])
    assert.match(prompts.at(-1)!, /不要称呼，第一行写/) // the earlier words reach the second question as well

    write(dir, PREFS, NEW)
    fs.rmSync(path.join(dir, 'state', 'self-check.json'))
    const alone = judge({})
    await runSelfCheck(dir, alone.llm, { now: () => NOW, without: ['later'] })
    assert.equal(alone.prompts.length, 1)
  }))

  it('stores the model\'s remark when nothing stops it', withRepo(async dir => {
    write(dir, PREFS, WRONG)
    back(dir, WRONG, [quote('总结最多三条')])
    await runSelfCheck(dir, judge({ '总结不超过 5 条': { verdict: 'distorted', fixed: '用户没有要求总结的条数' } }).llm, { now: () => NOW, without: ['remark'] })
    assert.deepEqual(entries(dir), ['- 用户没有要求总结的条数'])
  }))
})

describe('when the model thinks until its output runs out', () => {
  const N = 8
  const many = (dir: string) => {
    const lines = Array.from({ length: N }, (_, i) => `- 第${i}项最多 5 条`)
    write(dir, PREFS, ...lines)
    lines.forEach((line, i) => back(dir, line, [quote(`第${i}项最多三条`)]))
    return lines
  }
  const wrongAll = Object.fromEntries(Array.from({ length: N }, (_, i) => [`第${i}项最多 5 条`, { verdict: 'distorted', fixed: `第${i}项最多 3 条` }]))
  const count = (prompt: string) => (prompt.match(/<item /g) ?? []).length
  /** Gives no answer whenever `tooMuch` says so. */
  const running = (inner: LlmClient, tooMuch: (prompt: string) => boolean) => {
    const failed: string[] = []
    const llm: LlmClient = {
      async complete(system, messages) {
        const prompt = messages[0]!.content
        if (tooMuch(prompt)) { failed.push(prompt); throw new LlmNoAnswerError('max-tokens') }
        return inner.complete(system, messages)
      },
    }
    return { llm, failed }
  }

  it('asks in halves and corrects everything the same day', withRepo(async dir => {
    many(dir)
    const { llm, failed } = running(judge(wrongAll).llm, p => count(p) > 4)
    const res = await runSelfCheck(dir, llm, { now: () => NOW })
    assert.equal(res.error, undefined)
    assert.equal(res.corrected, N)
    assert.deepEqual(entries(dir), Array.from({ length: N }, (_, i) => `- 第${i}项最多 3 条`))
    assert.equal(failed.length, 1)
  }))

  it('leaves out only the entry that gets no answer on its own, and asks about it again later', withRepo(async dir => {
    many(dir)
    const { llm } = running(judge(wrongAll).llm, p => p.includes('第2项'))
    const res = await runSelfCheck(dir, llm, { now: () => NOW })
    assert.match(res.error!, /max-tokens/)
    assert.equal(res.corrected, N - 1)
    assert.ok(entries(dir).includes('- 第2项最多 5 条'))
    const { llm: well, prompts } = judge(wrongAll)
    await runSelfCheck(dir, well, { now: () => later(1) })
    assert.equal(prompts.length, 0)
    await runSelfCheck(dir, well, { now: () => later(7) })
    assert.equal(count(prompts[0]!), 1)
    assert.ok(entries(dir).includes('- 第2项最多 3 条'))
  }))

  it('does not settle an entry whose second question got no answer', withRepo(async dir => {
    write(dir, PREFS, WRONG)
    back(dir, WRONG, [quote('总结最多三条')])
    let calls = 0
    const { llm } = running(judge(distorted).llm, () => ++calls === 2)
    const res = await runSelfCheck(dir, llm, { now: () => NOW })
    assert.match(res.error!, /max-tokens/)
    assert.deepEqual(entries(dir), [WRONG])
    await runSelfCheck(dir, judge(distorted).llm, { now: () => later(7) })
    assert.deepEqual(entries(dir), [RIGHT])
  }))

  it('asks about habits the user has since changed in halves too', withRepo(async dir => {
    const old = Array.from({ length: 4 }, (_, i) => `- 旧习惯${i}`)
    const NEW = '- 都不要了'
    write(dir, PREFS, ...old, NEW)
    old.forEach((line, i) => back(dir, line, [quote(`旧习惯${i}`, { at: '2026-12-05T00:00:00.000Z' })]))
    back(dir, NEW, [quote('以前那几个旧习惯都不要了')])
    const ok = { verdict: 'ok' }
    const ended = { verdict: 'contradicted', habit: 1 }
    const inner = judge(Object.fromEntries(old.map(l => [l.slice(2), [ok, ended]])))
    const { llm, failed } = running(inner.llm, p => p.includes('<habit') && count(p) > 2)
    const res = await runSelfCheck(dir, llm, { now: () => NOW })
    assert.equal(res.error, undefined)
    assert.equal(failed.length, 1)
    assert.deepEqual(entries(dir), [NEW])
  }))

  it('stops asking in halves once the budget is used up', withRepo(async dir => {
    const lines = many(dir)
    const { llm, failed } = running(judge(wrongAll).llm, () => true)
    await runSelfCheck(dir, llm, { now: () => NOW, allowed: () => failed.length < 2 })
    assert.equal(failed.length, 2)
    assert.deepEqual(entries(dir), lines)
  }))
})
