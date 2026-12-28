/** Two devices changed the same memory: what either one removed stays removed, what either one added is kept. */
import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { mergeRsiFileVersions, syncRsiRepository } from '../src/evolution/sync.ts'
import { commitRsiChange, initRsiRepo } from '../src/loader/rsi-repo.ts'

const prefs = (...entries: string[]) => `## User Preferences\n\n${entries.map(e => `- ${e}\n`).join('')}`
const FILE = 'user/preferences.md'

describe('three-way merge of memory files', () => {
  it('does not bring back an entry one device removed or corrected', () => {
    const base = prefs('甲', '错的', '丙')
    assert.equal(mergeRsiFileVersions(prefs('甲', '丙'), prefs('甲', '错的', '丙', '新'), FILE, base), prefs('甲', '丙', '新'))
    assert.equal(mergeRsiFileVersions(prefs('甲', '错的', '丙', '新'), prefs('甲', '对的', '丙'), FILE, base), prefs('甲', '丙', '新', '对的'))
  })

  it('keeps both versions when both devices changed the same entry', () => {
    assert.equal(mergeRsiFileVersions(prefs('甲一'), prefs('甲二'), FILE, prefs('甲')), prefs('甲一', '甲二'))
  })

  it('keeps everything when there is no common version', () => {
    assert.equal(mergeRsiFileVersions(prefs('甲'), prefs('乙', '甲'), FILE), prefs('甲', '乙'))
  })

  it('keeps the headings and other text of the file', () => {
    const text = (...e: string[]) => `# 标题\n\n说明文字\n\n## 第一节\n\n- 甲\n\n## 第二节\n\n${e.map(x => `- ${x}\n`).join('')}`
    assert.equal(mergeRsiFileVersions(text('乙', '丙'), text('乙', '丁'), FILE, text('乙')), text('乙', '丙', '丁'))
  })

  it('merges the experience log by record', () => {
    const record = (n: number) => `### [2026-12-0${n}] POSITIVE\n- **Summary**: 同一句\n- **Evidence**: s${n}\n`
    const log = (...n: number[]) => `# RSI Experience Ledger (user)\n\n${n.map(record).join('\n')}`
    assert.equal(mergeRsiFileVersions(log(1, 2), log(1, 3), 'user/EXPERIENCE.md', log(1)), log(1, 2, 3))
  })

  it('merges rules by id: removed stays removed, a change beats no change, ours wins a tie', () => {
    const rules = (o: Record<string, string>) => JSON.stringify(Object.entries(o).map(([id, text]) => ({ id, text })), null, 2) + '\n'
    const base = rules({ a: '1', b: '1', c: '1', d: '1' })
    for (const file of ['projects/x/2_tool_guidance.json', 'invariant/reflex_guards.json']) {
      const merged = mergeRsiFileVersions(rules({ b: '1', c: '2', d: '2' }), rules({ a: '1', b: '2', c: '1', d: '3', e: '1' }), file, base)
      assert.deepEqual(JSON.parse(merged!), [{ id: 'b', text: '2' }, { id: 'c', text: '2' }, { id: 'd', text: '2' }, { id: 'e', text: '1' }])
    }
  })

  it('keeps every line of the append-only ledgers, ours first', () => {
    assert.equal(mergeRsiFileVersions('{"n":1}\n{"n":2}\n', '{"n":1}\n{"n":3}\n', 'evidence.jsonl', '{"n":1}\n'), '{"n":1}\n{"n":2}\n{"n":3}\n')
  })
})

describe('sync of two devices', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  const save = (dir: string, file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
    commitRsiChange(dir, [path.join(dir, file)], 'edit')
  }
  const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), 'utf8')

  function withTwo(files: Record<string, string>, fn: (a: string, b: string) => Promise<void>) {
    return async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-sync-'))
      try {
        const [a, b, remote] = ['a', 'b', 'remote.git'].map(n => path.join(tmp, n)) as [string, string, string]
        git(tmp, 'init', '--bare', remote)
        initRsiRepo(a)
        for (const [file, text] of Object.entries(files)) save(a, file, text)
        git(a, 'remote', 'add', 'origin', remote)
        assert.equal((await syncRsiRepository(a)).synced, true)
        git(tmp, 'clone', '-b', git(a, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), remote, b)
        await fn(a, b)
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
      }
    }
  }

  it('a correction made on one device survives an edit on the other', withTwo({ [FILE]: prefs('甲', '错的', '丙') }, async (a, b) => {
    save(a, FILE, prefs('甲', '丙')) // self-check disabled it
    assert.equal((await syncRsiRepository(a)).synced, true)
    save(b, FILE, prefs('甲', '错的', '乙加的', '丙'))
    const res = await syncRsiRepository(b)
    assert.equal(res.synced, true, res.reason)
    assert.deepEqual(res.autoResolvedFiles, [FILE])
    assert.equal((await syncRsiRepository(a)).synced, true)
    for (const dir of [a, b]) assert.deepEqual(read(dir, FILE).match(/^- .*/gm)?.sort(), ['- 甲', '- 丙', '- 乙加的'].sort())
  }))

  const ledger = (...n: string[]) => n.map(x => `${JSON.stringify({ n: x, pad: 'x'.repeat(700_000) })}\n`).join('')
  it('merges ledgers of more than a megabyte without losing a line', withTwo({ 'evidence.jsonl': ledger('1', '2') }, async (a, b) => {
    save(a, 'evidence.jsonl', ledger('1', '2', 'a'))
    assert.equal((await syncRsiRepository(a)).synced, true)
    save(b, 'evidence.jsonl', ledger('1', '2', 'b'))
    const res = await syncRsiRepository(b)
    assert.equal(res.synced, true, res.reason)
    assert.deepEqual(read(b, 'evidence.jsonl').trim().split('\n').map(l => JSON.parse(l).n), ['1', '2', 'b', 'a'])
  }))

  const PROJECT = 'projects/商城/1_declarative_memory.md'
  it('keeps what one device added to a file the other deleted', withTwo({ [PROJECT]: prefs('甲') }, async (a, b) => {
    fs.rmSync(path.join(a, PROJECT))
    git(a, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-am', 'archive')
    assert.equal((await syncRsiRepository(a)).synced, true)
    save(b, PROJECT, prefs('甲', '新'))
    const res = await syncRsiRepository(b)
    assert.equal(res.synced, true, res.reason)
    assert.equal(read(b, PROJECT), prefs('新'))
  }))
})
