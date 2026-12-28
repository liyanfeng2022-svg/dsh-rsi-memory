/** The gate must know whether a patch adds, replaces or removes an entry. */
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { enqueuePendingPatch, listPendingPatches } from '../src/commands/approve.ts'
import { gatePendingPatch } from '../src/evolution/auto.ts'
import { consolidatePendingPatches } from '../src/evolution/consolidate.ts'
import { OVERTURN_SYSTEM } from '../src/evolution/overturn.ts'
import { reviewPatch } from '../src/evolution/reviewer.ts'
import type { ProposedPatch } from '../src/types.ts'

const wrong = '- 函数不需要写 docstring'

async function reviewed(over: Partial<ProposedPatch>, answer: object = {}, overturn: object = { verdict: 'clash' }): Promise<{ prompt: string; memory: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-gate-kind-'))
  try {
    const file = path.join(dir, 'user', 'preferences.md')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `## User Preferences\n\n${wrong}\n`)
    const record = enqueuePendingPatch(dir, 'c1', null, {
      scope: 'user', target: 'preferences.md', op: 'append', content: '', rationale: '用户原话：「都加上 docstring」', evidenceEpisodeIds: ['s1#habit'], ...over,
    })
    let prompt = ''
    await gatePendingPatch(dir, record, {
      async complete(system, messages) {
        if (system === OVERTURN_SYSTEM) return JSON.stringify([{ id: 1, ...overturn }])
        prompt = messages[0]!.content
        return JSON.stringify({ decision: 'approve', reasons: [], comment: '', ...answer })
      },
    })
    return { prompt, memory: fs.readFileSync(file, 'utf8') }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe('review of patches that change existing entries', () => {
  it('names the entry a removal deletes', async () => {
    const { prompt, memory } = await reviewed({ op: 'remove_entry', replacesEntry: wrong })
    assert.match(prompt, /操作：删除/)
    assert.match(prompt, /<entry_to_remove>\n- 函数不需要写 docstring\n<\/entry_to_remove>/)
    assert.ok(!memory.includes(wrong))
  })

  it('names the entry a replacement overwrites', async () => {
    const { prompt } = await reviewed({ op: 'replace_entry', replacesEntry: wrong, content: '- 函数都要写 docstring' })
    assert.match(prompt, /操作：替换/)
    assert.match(prompt, /<entry_to_replace>\n- 函数不需要写 docstring\n<\/entry_to_replace>/)
  })

  const wanted = '- 函数都要写 docstring'

  it('replaces the entry that the reviewer says the user overturned', async () => {
    const { memory } = await reviewed({ content: wanted }, { overturns: '函数不需要写 docstring' })
    assert.ok(memory.includes(wanted), memory)
    assert.ok(!memory.includes(wrong), memory)
  })

  it('replaces it with the corrected text when the reviewer also edits', async () => {
    const { memory } = await reviewed({ content: wanted }, { decision: 'edit', revisedContent: '- 新写的函数都要写 docstring', overturns: wrong })
    assert.ok(memory.includes('- 新写的函数都要写 docstring'), memory)
    assert.ok(!memory.includes(wrong), memory)
  })

  it('keeps both when the user only asked for one more thing', async () => {
    const { memory } = await reviewed({ content: wanted }, { overturns: wrong }, { verdict: 'keep' })
    assert.ok(memory.includes(wrong) && memory.includes(wanted), memory)
  })

  it('does not let the reviewer write a denial into the new entry then', async () => {
    const edit = { decision: 'edit', revisedContent: `${wanted}，不再省略`, overturns: wrong }
    assert.ok((await reviewed({ content: wanted }, edit, { verdict: 'keep', memory: '新函数都要写 docstring' })).memory.includes('- 新函数都要写 docstring\n'))
    const plain = (await reviewed({ content: wanted }, edit, { verdict: 'keep' })).memory
    assert.ok(plain.includes(`${wanted}\n`) && !plain.includes('不再省略'), plain)
  })

  it('ignores an overturned entry that is not in the file', async () => {
    const { memory } = await reviewed({ content: wanted }, { overturns: '- 没有这一条' })
    assert.ok(memory.includes(wrong) && memory.includes(wanted), memory)
  })

  it('lets only the user\'s own words overturn an entry', async () => {
    const { memory } = await reviewed({ content: wanted, evidenceEpisodeIds: ['s1#3'] }, { overturns: wrong })
    assert.ok(memory.includes(wrong), memory)
  })

  it('asks again when the reviewer wants an edit but gives no text', async () => {
    const answers = [
      { decision: 'edit', reasons: ['其他'], comment: '措辞可以更清楚' },
      { decision: 'edit', reasons: [], comment: '', revisedContent: '- 新写的函数都要写 docstring' },
    ]
    const prompts: string[] = []
    const out = await reviewPatch({ id: 'p', scope: 'user', target: 'preferences.md', projectKey: null, content: '- 函数都要写 docstring' }, {
      async complete(_system, messages) {
        prompts.push(messages[0]!.content)
        return JSON.stringify(answers[prompts.length - 1])
      },
    })
    assert.equal(prompts.length, 2)
    assert.match(prompts[1]!, /revisedContent/)
    assert.equal(out.revisedContent, '- 新写的函数都要写 docstring')
  })

  it('never merges a removal into other patches', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-gate-merge-'))
    try {
      const base = { scope: 'user' as const, target: 'preferences.md', rationale: 'r', evidenceEpisodeIds: ['s1#1'] }
      enqueuePendingPatch(dir, 'c1', null, { ...base, op: 'remove_entry', content: '', replacesEntry: wrong })
      enqueuePendingPatch(dir, 'c2', null, { ...base, op: 'append', content: '- 函数都要写 docstring' })
      let calls = 0
      await consolidatePendingPatches(dir, { async complete() { calls++; return '[]' } })
      assert.equal(calls, 0)
      assert.equal(listPendingPatches(dir).length, 2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
