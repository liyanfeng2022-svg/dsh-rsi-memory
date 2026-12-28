/** The user's own words are kept with every habit, through each way an entry can be rewritten. */
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { enqueuePendingPatch, handleApproveCommand, listPendingPatches } from '../src/commands/approve.ts'
import { handleMemoryCommand } from '../src/commands/memory.ts'
import { handleRememberCommand } from '../src/commands/remember.ts'
import { gatePendingPatch } from '../src/evolution/auto.ts'
import { consolidatePendingPatches } from '../src/evolution/consolidate.ts'
import { evidenceFor, mergeEvidence, recordEvidence, type UserQuote } from '../src/evolution/evidence.ts'
import { replaceOverturnedEntry } from '../src/evolution/gate.ts'
import type { LlmClient } from '../src/evolution/llm-client.ts'
import { OVERTURN_SYSTEM } from '../src/evolution/overturn.ts'
import { extractFromSession } from '../src/evolution/session-extract.ts'
import { mergeRsiFileVersions } from '../src/evolution/sync.ts'
import { readReviewLog } from '../src/evolution/review-log.ts'
import { initRsiRepo } from '../src/loader/rsi-repo.ts'
import type { ParsedSessionV4 } from '../src/sessions/reader.ts'
import type { ProposedPatch } from '../src/types.ts'

const T0 = Date.parse('2026-12-20T00:00:00Z')
const NOW = new Date('2026-12-24T00:00:00Z')

function withDir(fn: (dir: string, cwd: string) => Promise<void>) {
  return async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-evidence-'))
    const cwd = path.join(root, 'proj')
    fs.mkdirSync(cwd)
    const dir = path.join(root, 'rsi')
    initRsiRepo(dir)
    try {
      await fn(dir, cwd)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
}

const quote = (text: string, over: Partial<UserQuote> = {}): UserQuote =>
  ({ text, sessionId: 's1', at: new Date(T0).toISOString(), projectKey: null, ...over })

function session(id: string, cwd: string, texts: string[], createdAt = T0): ParsedSessionV4 {
  return {
    header: { version: 4, id, createdAt, cwd, delegationDepth: 0, agentPreset: 'default' },
    inheritedCutoffSeq: -1,
    events: texts.map((text, i) => ({
      seq: i + 1, time: createdAt + (i + 1) * 1000, type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    })),
  } as unknown as ParsedSessionV4
}

const answers = (...items: unknown[]): LlmClient => {
  let n = 0
  return { complete: async system => JSON.stringify(system === OVERTURN_SYSTEM ? [{ id: 1, verdict: 'clash' }] : items[n++] ?? []) }
}

const patch = (over: Partial<ProposedPatch> = {}): ProposedPatch => ({
  scope: 'user', target: 'preferences.md', op: 'append', content: '- 提交前先问用户', rationale: '用户原话', evidenceEpisodeIds: ['s1#habit'], ...over,
})
const prefs = (dir: string) => path.join(dir, 'user', 'preferences.md')
const gate = { reviewedBy: 'gate' as const, now: () => NOW }

describe('evidence store', () => {
  it('finds quotes by entry text, whatever the bullet or override tag', withDir(async dir => {
    recordEvidence(dir, '- 用 poetry 管理依赖', { quotes: [quote('这个项目用 poetry')], partial: false }, NOW)
    assert.equal(evidenceFor(dir, '- [本项目特例] 用 poetry 管理依赖')?.quotes[0]?.text, '这个项目用 poetry')
    assert.equal(evidenceFor(dir, '- 用 venv 管理依赖'), null)
  }))

  it('unites quotes without repeating them, oldest first', () => {
    const late = quote('b', { at: '2026-12-22T00:00:00Z' })
    const merged = mergeEvidence([{ quotes: [late, quote('a')], partial: false }, { quotes: [quote('a')], partial: false }])
    assert.deepEqual(merged?.quotes.map(q => q.text), ['a', 'b'])
    assert.equal(merged?.partial, false)
  })

  it('is partial when any source has no quotes', () => {
    assert.equal(mergeEvidence([{ quotes: [quote('a')], partial: false }, null])?.partial, true)
    assert.equal(mergeEvidence([null, null]), null)
  })

  it('survives a two-device merge', withDir(async dir => {
    const row = (entry: string) => {
      const file = recordEvidence(dir, entry, { quotes: [quote(entry)], partial: false }, NOW)
      const text = fs.readFileSync(file, 'utf8')
      fs.rmSync(file)
      return text
    }
    fs.writeFileSync(path.join(dir, 'evidence.jsonl'), mergeRsiFileVersions(row('- 甲'), row('- 乙'), 'evidence.jsonl')!)
    assert.ok(evidenceFor(dir, '- 甲') && evidenceFor(dir, '- 乙'))
  }))
})

describe('evidence follows the entry', () => {
  it('from the session to memory, with the message, time and project of the quote', withDir(async (dir, cwd) => {
    const said = '这段代码先别管。以后提交代码前先问我，免得又推错分支。'
    await extractFromSession(dir, session('s1', cwd, [said]), answers([
      { memory: '提交代码前先问用户', scope: 'user', basis: 'explicit', relation: 'new', quotes: ['以后提交代码前先问我'] },
    ]), { homeDir: path.dirname(cwd), now: () => NOW })
    await handleApproveCommand(listPendingPatches(dir)[0]!.record.id, { rsiDir: dir, ...gate })
    const found = evidenceFor(dir, '- 提交代码前先问用户')!
    assert.equal(found.partial, false)
    assert.equal(found.quotes[0]!.text, '以后提交代码前先问我')
    assert.match(found.quotes[0]!.message!, /免得又推错分支/)
    assert.equal(found.quotes[0]!.sessionId, 's1')
    assert.equal(found.quotes[0]!.at, new Date(T0 + 1000).toISOString())
    assert.ok(found.quotes[0]!.projectKey)
  }))

  it('an update keeps the old quotes; a change of mind drops them', withDir(async dir => {
    recordEvidence(dir, '- 旧', { quotes: [quote('旧话')], partial: false }, NOW)
    for (const [content, supersedes, expected] of [['- 更新', false, ['旧话', '新话']], ['- 改主意', true, ['新话']]] as const) {
      fs.writeFileSync(prefs(dir), '## User Preferences\n\n- 旧\n')
      const p = enqueuePendingPatch(dir, content, null, patch({
        op: 'replace_entry', replacesEntry: '- 旧', content, quotes: [quote('新话', { at: NOW.toISOString() })], ...(supersedes ? { supersedes } : {}),
      }), NOW)
      await handleApproveCommand(p.id, { rsiDir: dir, ...gate })
      assert.deepEqual(evidenceFor(dir, content)?.quotes.map(q => q.text), expected)
      // After a change of mind, details carried over from the old entry have no quote left.
      assert.equal(evidenceFor(dir, content)?.partial, supersedes)
    }
  }))

  it('an update of an entry of unknown origin is only partly covered', withDir(async dir => {
    fs.writeFileSync(prefs(dir), '## User Preferences\n\n- 旧\n')
    const p = enqueuePendingPatch(dir, 'c', null, patch({ op: 'replace_entry', replacesEntry: '- 旧', quotes: [quote('新话')] }), NOW)
    await handleApproveCommand(p.id, { rsiDir: dir, ...gate })
    assert.equal(evidenceFor(dir, '- 提交前先问用户')?.partial, true)
  }))

  it('extraction marks a contradiction as superseding, an update not', withDir(async (dir, cwd) => {
    for (const [relation, expected] of [['contradict', true], ['update', undefined]] as const) {
      fs.writeFileSync(prefs(dir), '## User Preferences\n\n- 每次都写测试\n')
      await extractFromSession(dir, session(`s-${relation}`, cwd, ['以后不用再写测试了']), answers([
        { memory: `不写测试 ${relation}`, scope: 'user', basis: 'explicit', relation, existing: 1, quotes: ['以后不用再写测试了'] },
      ]), { homeDir: path.dirname(cwd), now: () => NOW })
      const found = listPendingPatches(dir).find(p => p.record.patch.content.includes(relation))!
      assert.equal(found.record.patch.supersedes, expected)
    }
  }))

  it('a habit confirmed by a second session keeps the quotes of both', withDir(async (dir, cwd) => {
    const run = (id: string, text: string, item: object) => extractFromSession(dir, session(id, cwd, [text]), answers([
      { memory: '交付时附上测试结果', scope: 'user', basis: 'inferred', quotes: [text], ...item },
    ]), { homeDir: path.dirname(cwd), now: () => NOW })
    await run('s1', '你怎么没贴测试结果', { relation: 'new' })
    await run('s2', '又忘了贴测试结果', { relation: 'repeat', existing: 1 })
    assert.deepEqual(listPendingPatches(dir)[0]!.record.patch.quotes?.map(q => q.text), ['你怎么没贴测试结果', '又忘了贴测试结果'])
  }))

  it('saying it again adds a quote to an entry whose origin was unknown', withDir(async (dir, cwd) => {
    fs.writeFileSync(prefs(dir), '## User Preferences\n\n- 提交前先问用户\n')
    await extractFromSession(dir, session('s9', cwd, ['说过了提交前先问我']), answers([
      { memory: '提交前先问用户', scope: 'user', basis: 'explicit', relation: 'repeat', existing: 1, quotes: ['说过了提交前先问我'] },
    ]), { homeDir: path.dirname(cwd), now: () => NOW })
    const found = evidenceFor(dir, '- 提交前先问用户')
    assert.equal(found?.quotes[0]?.text, '说过了提交前先问我')
    assert.equal(found?.partial, true)
  }))

  it('what the user typed or approved is its own evidence', withDir(async dir => {
    await handleRememberCommand({}, { rawInput: '--user 回答用中文' } as any, { rsiDir: dir, now: () => NOW } as any)
    assert.equal(evidenceFor(dir, '- 回答用中文')?.quotes[0]?.text, '回答用中文')
    const p = enqueuePendingPatch(dir, 'c', null, patch(), NOW)
    await handleApproveCommand(`${p.id} --edit - 提交前必须先问我`, { rsiDir: dir, now: () => NOW })
    assert.equal(evidenceFor(dir, '- 提交前必须先问我')?.quotes.at(-1)?.text, '提交前必须先问我')
  }))

  it('merging pending patches unites their quotes, partial when one has none', withDir(async dir => {
    const a = enqueuePendingPatch(dir, 'a', null, patch({ content: '- 甲', quotes: [quote('甲话')] }), NOW)
    const b = enqueuePendingPatch(dir, 'b', null, patch({ content: '- 乙' }), NOW)
    const llm: LlmClient = { complete: async () => JSON.stringify({ merges: [{ ids: [a.id, b.id], content: '- 甲和乙' }] }) }
    await consolidatePendingPatches(dir, llm, { now: () => NOW })
    const [merged] = listPendingPatches(dir)
    assert.equal(merged!.record.patch.content, '- 甲和乙')
    assert.deepEqual(merged!.record.patch.quotes?.map(q => q.text), ['甲话'])
    await handleApproveCommand(merged!.record.id, { rsiDir: dir, ...gate })
    assert.equal(evidenceFor(dir, '- 甲和乙')?.partial, true)
  }))

  it('an entry the reviewer finds overturned does not pass on its quotes', withDir(async dir => {
    recordEvidence(dir, '- 旧', { quotes: [quote('旧话')], partial: false }, NOW)
    const text = '## User Preferences\n\n- 旧\n'
    fs.writeFileSync(prefs(dir), text)
    const p = enqueuePendingPatch(dir, 'c', null, patch({ quotes: [quote('新话')] }), NOW)
    await replaceOverturnedEntry(dir, p, { decision: 'approve', reasons: [], overturns: '旧' } as any, text, answers(), NOW)
    await handleApproveCommand(p.id, { rsiDir: dir, ...gate })
    assert.deepEqual(evidenceFor(dir, '- 提交前先问用户')?.quotes.map(q => q.text), ['新话'])
  }))

  it('an entry the reviewer merges into the new one passes on its quotes', withDir(async dir => {
    recordEvidence(dir, '- 改完补测试', { quotes: [quote('要补上测试')], partial: false }, NOW)
    const text = '## User Preferences\n\n- 改完补测试\n'
    fs.writeFileSync(prefs(dir), text)
    const p = enqueuePendingPatch(dir, 'c', null, patch({ content: '- 改完补测试，不用 pytest', quotes: [quote('别加 pytest', { sessionId: 's2' })] }), NOW)
    await replaceOverturnedEntry(dir, p, { decision: 'edit', reasons: ['与已有条目重复'], overturns: '- 改完补测试' } as any, text, answers(), NOW)
    await handleApproveCommand(p.id, { rsiDir: dir, ...gate })
    assert.equal(fs.readFileSync(prefs(dir), 'utf8').match(/^- /gm)?.length, 1)
    const found = evidenceFor(dir, '- 改完补测试，不用 pytest')
    assert.deepEqual(found?.quotes.map(q => q.text).sort(), ['别加 pytest', '要补上测试'].sort())
    assert.equal(found?.partial, false)
  }))
})

describe('a habit the user stated', () => {
  const setup = (dir: string, known: boolean) => {
    fs.writeFileSync(prefs(dir), '## User Preferences\n\n- 回复单独列一节「风险」\n')
    if (known) recordEvidence(dir, '- 回复单独列一节「风险」', { quotes: [quote('单独列一节风险')], partial: false }, NOW)
  }
  const stricter = { op: 'replace_entry' as const, replacesEntry: '- 回复单独列一节「风险」', content: '- 任何回复都必须列「风险」，至少写一条后果', evidenceEpisodeIds: ['s2#ep-1'] }
  const reviewer = () => {
    let calls = 0
    return { llm: { complete: async () => (calls++, JSON.stringify({ decision: 'approve', reasons: [], comment: '' })) } as LlmClient, calls: () => calls }
  }

  it('is not made stricter without new words of the user', withDir(async dir => {
    setup(dir, true)
    const p = enqueuePendingPatch(dir, 'user-user_repeat-1', null, patch(stricter), NOW)
    const { llm, calls } = reviewer()
    assert.equal((await gatePendingPatch(dir, p, llm, () => NOW)).action, 'dropped')
    assert.match(fs.readFileSync(prefs(dir), 'utf8'), /^- 回复单独列一节「风险」$/m)
    assert.equal(listPendingPatches(dir).length, 0)
    assert.equal(calls(), 0)
    assert.deepEqual(readReviewLog(dir), []) // a lesson would count against the habit itself
  }))

  it('still changes on new words, and entries without any words can be rewritten', withDir(async dir => {
    for (const [known, quotes] of [[false, undefined], [true, [quote('风险要写后果', { sessionId: 's2' })]]] as const) {
      setup(dir, known)
      const p = enqueuePendingPatch(dir, `c-${known}`, null, patch({ ...stricter, ...(quotes ? { quotes: [...quotes] } : {}) }), NOW)
      assert.equal((await gatePendingPatch(dir, p, reviewer().llm, () => NOW)).action, 'approved')
    }
  }))

  it('still changes when the user corrected the assistant', withDir(async dir => {
    setup(dir, true)
    const p = enqueuePendingPatch(dir, 'user-user_correction-1', null, patch(stricter), NOW)
    assert.equal((await gatePendingPatch(dir, p, reviewer().llm, () => NOW)).action, 'approved')
  }))

  it('shows how often the user mentioned it again', withDir(async (dir, cwd) => {
    fs.writeFileSync(prefs(dir), '## User Preferences\n\n- 提交前先问用户\n- 用中文\n')
    for (const id of ['s1', 's2']) {
      await extractFromSession(dir, session(id, cwd, [`说过了提交前先问我 ${id}`]), answers([
        { memory: '提交前先问用户', scope: 'user', basis: 'explicit', relation: 'repeat', existing: 1, quotes: [`说过了提交前先问我 ${id}`] },
      ]), { homeDir: path.dirname(cwd), now: () => NOW })
    }
    const { text } = await handleMemoryCommand({}, { rawInput: '', agent: { session: { header: { cwd: path.dirname(cwd) } } } } as any, { rsiDir: dir, homeDir: path.dirname(cwd), now: () => NOW })
    assert.match(text, /1\. 提交前先问用户（记住后你又提过 2 次，最近一次：「说过了提交前先问我 s2」）/)
    assert.match(text, /2\. 用中文$/m)
  }))
})
