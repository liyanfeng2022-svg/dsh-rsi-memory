/** A compaction must not lose what an entry said; only the entries it damages go back. */
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { compactMemoryFile, tightenSingleEntry, type MemoryFileRef } from '../src/evolution/compact.ts'
import { evidenceFor, recordEvidence } from '../src/evolution/evidence.ts'
import type { LlmClient } from '../src/evolution/llm-client.ts'
import { missingDetails, REWRITE_CHECK_SYSTEM } from '../src/evolution/rewrite-check.ts'
import { initRsiRepo } from '../src/loader/rsi-repo.ts'

const NOW = new Date('2026-12-24T00:00:00Z')
const PAD = '，这条说明写得比较长，是为了让文件超过需要精简的大小'.repeat(3)

describe('missingDetails', () => {
  const cases: Array<[string, string[], string, string[]]> = [
    ['a file name', ['- 改动写进 CHANGELOG.md'], '- 改动要有记录', ['CHANGELOG.md']],
    ['a number', ['- 总结不超过 3 条'], '- 总结不超过 30 条', ['3']],
    ['a command', ['- 提交前运行 `npm run lint`'], '- 提交前运行检查', ['npm run lint']],
    ['a listed item', ['- 写明「风险」和「回滚方法」'], '- 写明「风险」', ['回滚方法']],
    ['a tool named in Chinese text', ['- 用 pnpm 装依赖'], '- 装依赖', ['pnpm']],
  ]
  for (const [name, from, to, expected] of cases) {
    it(`reports ${name}`, () => assert.deepEqual(missingDetails(from, to), expected))
  }
  it('accepts a rewording that keeps the details', () => {
    assert.deepEqual(missingDetails(['- 提交代码之前，要先运行 `npm test`，至多重试 2 次'], '- 提交前跑 `npm test`（重试≤2次）'), [])
  })
  it('does not require the date an entry was recorded', () => {
    assert.deepEqual(missingDetails(['- 用中文回答（记录于 2026-12-01）'], '- 用中文回答'), [])
  })
  it('does not treat every English word of an English entry as a detail', () => {
    assert.deepEqual(missingDetails(['- Always ask the user before committing'], '- Ask before commits'), [])
  })
})

async function compact(entries: string[], result: object, verdicts: unknown, setup: (dir: string) => void = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-rewrite-'))
  try {
    initRsiRepo(dir)
    const file = path.join(dir, 'user', 'preferences.md')
    fs.writeFileSync(file, `## User Preferences\n\n${entries.join('\n')}\n`)
    setup(dir)
    const ref: MemoryFileRef = { file, label: 'user/preferences.md', budget: 500 }
    const prompts: string[] = []
    const llm: LlmClient = {
      async complete(_s, messages) {
        prompts.push(messages[0]!.content)
        if (prompts.length === 1) return JSON.stringify(result)
        if (verdicts instanceof Error) throw verdicts
        return JSON.stringify(verdicts)
      },
    }
    const res = await compactMemoryFile(dir, ref, llm, { now: NOW })
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.startsWith('- '))
    return { res, lines, prompts, evidence: lines.map(l => evidenceFor(dir, l)) }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const A = `- 改动写进 CHANGELOG.md${PAD}`
const B = `- 总结不超过 3 条${PAD}`
const C = `- 用中文回答${PAD}`
const D = `- 先给方案再动手${PAD}`
const E = `- 不要自动推送代码${PAD}`
const good = [
  { text: '- 改动写进 CHANGELOG.md', sources: [1] }, { text: '- 总结不超过 3 条', sources: [2] },
  { text: '- 用中文回答', sources: [3] }, { text: '- 先给方案再动手', sources: [4] }, { text: '- 不自动推送代码', sources: [5] },
]
const all = [A, B, C, D, E]

describe('compaction keeps what entries said', () => {
  it('restores only the entry that lost a detail', async () => {
    const { res, lines } = await compact(all, { entries: [{ text: '- 改动要有记录', sources: [1] }, ...good.slice(1)], dropped: [] }, [])
    assert.equal(res.compacted, true)
    assert.deepEqual(lines, [A, ...good.slice(1).map(g => g.text)])
  })

  it('restores an entry whose meaning the model says has changed', async () => {
    const { lines, prompts } = await compact(all, { entries: [...good.slice(0, 4), { text: '- 自动推送代码', sources: [5] }], dropped: [] },
      [{ id: 'R5', ok: false, why: '意思相反' }])
    assert.equal(lines.at(-1), E)
    assert.match(prompts[1]!, /自动推送代码/)
    assert.match(prompts[1]!, /不要自动推送代码/)
  })

  it('restores a dropped entry that nothing else covers', async () => {
    const dropped = { entries: good.slice(0, 4), dropped: [{ index: 5, reason: '重复' }] }
    assert.ok((await compact(all, dropped, [{ id: 'D5', ok: false }])).lines.includes(E))
    assert.ok(!(await compact(all, dropped, [{ id: 'D5', ok: true }])).lines.includes(E))
  })

  it('an entry sharing a restored source goes back too, without duplicates', async () => {
    const { lines } = await compact(all, {
      entries: [{ text: '- 改动要有记录，总结不超过 3 条', sources: [1, 2] }, { text: '- 总结要短', sources: [2] }, ...good.slice(2)], dropped: [],
    }, [])
    assert.deepEqual(lines, [A, B, ...good.slice(2).map(g => g.text)])
  })

  it('still compacts when the check itself cannot run', async () => {
    const { res, lines } = await compact(all, { entries: good, dropped: [] }, new Error('down'))
    assert.equal(res.compacted, true)
    assert.equal(lines.length, 5)
  })

  it('hands the quotes of the sources to the merged entry', async () => {
    const q = (text: string) => ({ quotes: [{ text, sessionId: 's', at: NOW.toISOString(), projectKey: null }], partial: false })
    const { evidence, prompts } = await compact(all, { entries: [{ text: '- 改动写进 CHANGELOG.md；总结不超过 3 条', sources: [1, 2] }, ...good.slice(2)], dropped: [] }, [],
      dir => { recordEvidence(dir, A, q('写进更新日志'), NOW); recordEvidence(dir, B, q('最多三条'), NOW) })
    assert.deepEqual(evidence[0]?.quotes.map(x => x.text), ['写进更新日志', '最多三条'])
    assert.equal(evidence[1], null)
    assert.match(prompts[1]!, /最多三条/)
  })

  it('tries once more, told what went wrong, when going back leaves the file too large', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-again-'))
    try {
      initRsiRepo(dir)
      const file = path.join(dir, 'user', 'preferences.md')
      fs.writeFileSync(file, `## User Preferences\n\n${all.join('\n')}\n`)
      const merged = (text: string) => JSON.stringify({ entries: [{ text, sources: [1, 2, 3, 4, 5] }], dropped: [] })
      const kept = '- 改动写进 CHANGELOG.md；总结不超过 3 条；用中文回答；先给方案再动手；不自动推送代码'
      const asked: string[] = []
      const llm: LlmClient = {
        async complete(system, messages) {
          if (system === REWRITE_CHECK_SYSTEM) return '[]'
          asked.push(messages[0]!.content)
          return merged(asked.length === 1 ? '- 改动要有记录；总结要短；用中文回答；先给方案再动手；不自动推送代码' : kept)
        },
      }
      const res = await compactMemoryFile(dir, { file, label: 'user/preferences.md', budget: 300 }, llm, { now: NOW })
      assert.equal(res.compacted, true)
      assert.equal(asked.length, 2)
      assert.match(asked[1]!, /CHANGELOG\.md/)
      assert.match(asked[1]!.split('</entries>')[1]!, /CHANGELOG\.md/)
      assert.ok(fs.readFileSync(file, 'utf8').includes(kept))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not overwrite an entry added while the model was answering', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-race-'))
    try {
      initRsiRepo(dir)
      const file = path.join(dir, 'user', 'preferences.md')
      fs.writeFileSync(file, `## User Preferences\n\n${all.join('\n')}\n`)
      const llm: LlmClient = {
        async complete() {
          if (!fs.readFileSync(file, 'utf8').includes('刚加的')) fs.appendFileSync(file, '- 刚加的\n')
          return JSON.stringify({ entries: good, dropped: [] })
        },
      }
      const res = await compactMemoryFile(dir, { file, label: 'user/preferences.md', budget: 500 }, llm, { now: NOW })
      assert.equal(res.compacted, false)
      assert.match(fs.readFileSync(file, 'utf8'), /刚加的/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a single entry is not shortened at the cost of a detail', async () => {
    const long = `- 改动写进 CHANGELOG.md${PAD}${PAD}`
    const answer = (text: string): LlmClient => ({ complete: async () => JSON.stringify({ entries: [{ text, sources: [1] }], dropped: [] }) })
    assert.equal(await tightenSingleEntry(long, answer('- 改动要有记录')), long)
    assert.equal(await tightenSingleEntry(long, answer('- 改动写进 CHANGELOG.md')), '- 改动写进 CHANGELOG.md')
  })
})
