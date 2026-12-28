/** Project skills follow the repository, not the directory it was cloned to. */
import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { it } from 'node:test'
import { resolveProjectKey } from '../src/loader/project-key.ts'
import { ensureProjectDir, initRsiRepo } from '../src/loader/rsi-repo.ts'
import { createRsiSkillProvider } from '../src/loader/skill-provider.ts'

it('lists project skills learned in another clone of the same repository', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-skill-clone-'))
  try {
    const clone = (name: string) => {
      const dir = path.join(root, name)
      execFileSync('git', ['init', '-q', dir])
      execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://git.example.invalid/team/app.git'])
      return dir
    }
    const rsiDir = path.join(root, 'rsi')
    initRsiRepo(rsiDir)
    const project = resolveProjectKey(clone('a'), root, rsiDir)!
    ensureProjectDir(rsiDir, project)
    const skill = path.join(rsiDir, 'projects', project.key, 'skills', 'release')
    fs.mkdirSync(skill, { recursive: true })
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: release\ndescription: How to release\n---\nSteps\n')
    const found = await createRsiSkillProvider({ rsiDir, homeDir: root }).list({ cwd: clone('b') })
    assert.ok(JSON.stringify(found).includes('release'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
