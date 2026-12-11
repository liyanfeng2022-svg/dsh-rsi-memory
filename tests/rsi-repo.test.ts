import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { resolveProjectKey } from '../src/loader/project-key.ts'
import {
  commitRsiChange,
  ensureProjectDir,
  initRsiRepo,
  isProjectArchived,
  readProjectLastUsedAt,
  touchProjectLastUsed,
} from '../src/loader/rsi-repo.ts'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
}

function withTmp(fn: (tmpRoot: string) => void): void {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-repo-'))
  try {
    fn(tmpRoot)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

describe('rsi-repo: usage.json split (P1-3)', () => {
  it('keeps ~/.dsh/rsi clean after repeated touchProjectLastUsed', () => {
    withTmp(tmpRoot => {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const projCwd = path.join(tmpRoot, 'proj')
      fs.mkdirSync(projCwd, { recursive: true })
      initRsiRepo(rsiDir)
      const pk = resolveProjectKey(projCwd, tmpRoot)!

      const projDir = ensureProjectDir(rsiDir, pk, new Date('2026-01-01T08:00:00Z'))
      assert.ok(commitRsiChange(rsiDir, [path.join(projDir, 'meta.json')], 'test: add project'))
      assert.equal(git(rsiDir, 'status', '--porcelain'), '')

      const meta = JSON.parse(fs.readFileSync(path.join(projDir, 'meta.json'), 'utf8'))
      assert.equal(meta.lastUsedAt, undefined)
      assert.equal(meta.createdAt, '2026-01-01T08:00:00.000Z')

      for (const day of ['2026-01-02', '2026-01-03', '2026-01-04']) {
        touchProjectLastUsed(rsiDir, pk, new Date(`${day}T10:00:00Z`))
      }
      assert.equal(git(rsiDir, 'status', '--porcelain'), '')
      assert.equal(readProjectLastUsedAt(rsiDir, pk.key), '2026-01-04T10:00:00.000Z')
      assert.equal(git(rsiDir, 'ls-files', `projects/${pk.key}/usage.json`), '')
    })
  })

  it('writes usage.json at most once per day', () => {
    withTmp(tmpRoot => {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const projCwd = path.join(tmpRoot, 'proj')
      fs.mkdirSync(projCwd, { recursive: true })
      initRsiRepo(rsiDir)
      const pk = resolveProjectKey(projCwd, tmpRoot)!
      ensureProjectDir(rsiDir, pk, new Date('2026-02-01T01:00:00Z'))

      touchProjectLastUsed(rsiDir, pk, new Date('2026-02-01T09:00:00Z'))
      touchProjectLastUsed(rsiDir, pk, new Date('2026-02-01T23:00:00Z'))
      assert.equal(readProjectLastUsedAt(rsiDir, pk.key), '2026-02-01T01:00:00.000Z')

      touchProjectLastUsed(rsiDir, pk, new Date('2026-02-02T00:30:00Z'))
      assert.equal(readProjectLastUsedAt(rsiDir, pk.key), '2026-02-02T00:30:00.000Z')
    })
  })

  it('migrates legacy meta.json.lastUsedAt into usage.json with one commit and unchanged archive verdict', () => {
    withTmp(tmpRoot => {
      const rsiDir = path.join(tmpRoot, 'rsi')
      initRsiRepo(rsiDir)

      // Simulate a pre-P1-3 repository: old .gitignore and tracked meta.json with lastUsedAt.
      fs.writeFileSync(path.join(rsiDir, '.gitignore'), 'traces/\nanalysis/\n.rsi.lock\n', 'utf8')
      const key = 'legacy-proj-1234abcd'
      const legacyDir = path.join(rsiDir, 'projects', key)
      fs.mkdirSync(legacyDir, { recursive: true })
      fs.writeFileSync(
        path.join(legacyDir, 'meta.json'),
        `${JSON.stringify({ key, root: '/tmp/legacy', kind: 'directory', lastUsedAt: '2025-01-01T00:00:00.000Z' }, null, 2)}\n`,
        'utf8',
      )
      git(rsiDir, 'add', '-A')
      git(rsiDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'legacy layout')

      const probeDates = [new Date('2025-03-01T00:00:00Z'), new Date('2025-08-01T00:00:00Z')]
      const before = probeDates.map(d => isProjectArchived(rsiDir, key, 180, d))
      assert.deepEqual(before, [false, true])

      initRsiRepo(rsiDir)

      const meta = JSON.parse(fs.readFileSync(path.join(legacyDir, 'meta.json'), 'utf8'))
      assert.equal(meta.lastUsedAt, undefined)
      assert.equal(meta.createdAt, '2025-01-01T00:00:00.000Z')
      const usage = JSON.parse(fs.readFileSync(path.join(legacyDir, 'usage.json'), 'utf8'))
      assert.equal(usage.lastUsedAt, '2025-01-01T00:00:00.000Z')

      assert.deepEqual(probeDates.map(d => isProjectArchived(rsiDir, key, 180, d)), before)
      assert.equal(git(rsiDir, 'status', '--porcelain'), '')
      const log = git(rsiDir, 'log', '--format=%s')
      assert.match(log, /chore\(rsi\): move lastUsedAt to usage\.json/)
      assert.match(log, /chore\(rsi\): update \.gitignore/)
      assert.match(fs.readFileSync(path.join(rsiDir, '.gitignore'), 'utf8'), /^projects\/\*\/usage\.json$/m)

      // Idempotent: a second init creates no extra commit.
      const count = git(rsiDir, 'rev-list', '--count', 'HEAD')
      initRsiRepo(rsiDir)
      assert.equal(git(rsiDir, 'rev-list', '--count', 'HEAD'), count)
    })
  })
})
