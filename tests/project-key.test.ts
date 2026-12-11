/**
 * Unit tests for ProjectKey resolution (Section 2.3):
 * Covers git repositories, linked git worktrees (where `.git` is a file),
 * non-git directories, and home / root directories.
 */

import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { inspectGitDirStatus, resolveProjectKey } from '../src/loader/project-key.ts'

describe('resolveProjectKey', () => {
  it('returns null for user home directory and filesystem root', () => {
    const home = os.homedir()
    assert.equal(resolveProjectKey(home, home), null)
    assert.equal(resolveProjectKey('/', home), null)
  })

  it('resolves a non-git directory with kind="directory" and stable hash', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rsi-nongit-'))
    try {
      const projDir = path.join(tmpBase, 'my-app')
      fs.mkdirSync(projDir, { recursive: true })

      const key1 = resolveProjectKey(projDir)
      const key2 = resolveProjectKey(projDir)
      assert.ok(key1)
      assert.equal(key1!.kind, 'directory')
      assert.match(key1!.key, /^my-app-[0-9a-f]{8}$/)
      assert.equal(key1!.key, key2?.key)
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true })
    }
  })

  it('resolves git main worktree and linked worktree to the exact same ProjectKey', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rsi-git-'))
    try {
      const mainRepo = path.join(tmpBase, 'demo-repo')
      const linkedWorktree = path.join(tmpBase, 'demo-wt')
      fs.mkdirSync(mainRepo, { recursive: true })

      execFileSync('git', ['init'], { cwd: mainRepo, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo, stdio: 'ignore' })
      fs.writeFileSync(path.join(mainRepo, 'README.md'), '# demo\n', 'utf8')
      execFileSync('git', ['add', 'README.md'], { cwd: mainRepo, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, stdio: 'ignore' })

      // Create a linked git worktree where `.git` is a file
      execFileSync('git', ['worktree', 'add', '-b', 'wt-branch', linkedWorktree], {
        cwd: mainRepo,
        stdio: 'ignore',
      })

      const mainStatus = inspectGitDirStatus(mainRepo)
      const wtStatus = inspectGitDirStatus(linkedWorktree)
      assert.equal(mainStatus.isGitRepo, true)
      assert.equal(mainStatus.isWorktree, false)
      assert.equal(wtStatus.isGitRepo, true)
      assert.equal(wtStatus.isWorktree, true)

      const mainKey = resolveProjectKey(mainRepo)
      const wtKey = resolveProjectKey(linkedWorktree)
      assert.ok(mainKey)
      assert.ok(wtKey)
      assert.equal(mainKey!.kind, 'git')
      assert.equal(wtKey!.kind, 'git')
      // Critical invariant: main worktree and linked worktree share the exact same key and root
      assert.equal(mainKey!.key, wtKey!.key)
      assert.equal(mainKey!.root, wtKey!.root)
      assert.equal(mainKey!.gitCommonDir, wtKey!.gitCommonDir)
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true })
    }
  })

  it('reuses existing directory-keyed project key after git init and merges legacy project memory dirs cleanly', async () => {
    const { initRsiRepo } = await import('../src/loader/rsi-repo.ts')
    const { mergeProjectMemoryDirs } = await import('../src/loader/project-merge.ts')
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-pk-gitinit-'))
    const projDir = path.join(tmpBase, 'demo-project')
    const rsiDir = path.join(tmpBase, 'rsi')
    fs.mkdirSync(projDir, { recursive: true })
    initRsiRepo(rsiDir)

    try {
      // 1. Before git init -> directory key
      const beforeKey = resolveProjectKey(projDir, os.homedir(), rsiDir)!
      assert.equal(beforeKey.kind, 'directory')
      const legacyDir = path.join(rsiDir, 'projects', beforeKey.key)
      fs.mkdirSync(legacyDir, { recursive: true })
      fs.writeFileSync(path.join(legacyDir, 'meta.json'), JSON.stringify({ key: beforeKey.key, root: beforeKey.root, kind: 'directory' }), 'utf8')
      fs.writeFileSync(path.join(legacyDir, '1_declarative_memory.md'), '## Project Declarative Memory\n\n- 旧规则1\n- 旧规则2\n', 'utf8')

      // 2. Run git init in projDir -> resolving with rsiDir MUST reuse old directory key!
      execFileSync('git', ['init'], { cwd: projDir, stdio: 'ignore' })
      const afterKey = resolveProjectKey(projDir, os.homedir(), rsiDir)!
      assert.equal(afterKey.kind, 'git')
      assert.equal(afterKey.key, beforeKey.key)

      // 3. Test one-time merger for already-split dirs (oldKey -> newKey)
      const splitKey = resolveProjectKey(projDir, os.homedir())! // without rsiDir gives new git key
      assert.notEqual(splitKey.key, beforeKey.key)
      const splitDir = path.join(rsiDir, 'projects', splitKey.key)
      fs.mkdirSync(splitDir, { recursive: true })
      fs.writeFileSync(path.join(splitDir, 'meta.json'), JSON.stringify({ key: splitKey.key, root: splitKey.root, kind: 'git' }), 'utf8')
      fs.writeFileSync(path.join(splitDir, '1_declarative_memory.md'), '## Project Declarative Memory\n\n- 旧规则2\n- 新规则3\n', 'utf8')

      const merged = await mergeProjectMemoryDirs(rsiDir, beforeKey.key, splitKey.key)
      assert.equal(merged.addedBullets, 1) // only 旧规则1 added, 旧规则2 deduped
      const mergedText = fs.readFileSync(path.join(splitDir, '1_declarative_memory.md'), 'utf8')
      assert.match(mergedText, /旧规则1/)
      assert.match(mergedText, /旧规则2/)
      assert.match(mergedText, /新规则3/)
      const oldMeta = JSON.parse(fs.readFileSync(path.join(legacyDir, 'meta.json'), 'utf8'))
      assert.equal(oldMeta.mergedInto, splitKey.key)
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true })
    }
  })
})
