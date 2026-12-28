/**
 * Unit & subsystem tests for v0.4.0 features (P0 + P1 + P2):
 * - P0: Hot-to-cold procedural skill offloading, zero-intervention budget recovery in `gatePendingPatch`, and skill directory removal on trial rollback.
 * - P1: Safe config key-pointer / artifact directory / script entry discovery (0 secrets),
 *       cross-scope project-override preservation & `[本项目特例]` tagging, `invokedRsiSkills`
 *       ledger tracking, and low-ROI zombie skill auto-archiving.
 * - P2: Sanitized `PORTABLE_MEMORY.md` export (idempotent when unchanged), cross-machine Git
 *       remote URL project alignment, and multi-machine silent Git sync with auto conflict union.
 */

import { execFileSync } from 'node:child_process'
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { enqueuePendingPatch } from '../src/commands/approve.ts'
import {
  collectPaperEmpiricalStats,
  formatPaperStatsLatex,
  formatPaperStatsMarkdown,
} from '../src/analysis/paper-stats-cli.ts'
import { buildDiagnosticReport } from '../src/commands/memory.ts'
import { appendAdoption } from '../src/evolution/adoption.ts'
import { gatePendingPatch, passiveDiscoveryEpisodesFor } from '../src/evolution/auto.ts'
import { deduplicateCrossScopeMemory, offloadProceduralEntriesToSkills } from '../src/evolution/compact.ts'
import { refreshPortableMemoryExport, sanitizeForPortableProfile } from '../src/evolution/portable-export.ts'
import { loadScopeMemoryFiles } from '../src/evolution/proposer.ts'
import { computeMemoryRoiReport, pruneLowRoiSkills } from '../src/evolution/roi.ts'
import { summarizeSession } from '../src/evolution/session-ledger.ts'
import { syncRsiRepository } from '../src/evolution/sync.ts'
import { removeEntryFromMemory } from '../src/evolution/trial.ts'
import { extractSafeConfigKeyPointers } from '../src/extractor/passive-discovery.ts'
import { normalizeGitRemoteUrl, resolveProjectKey } from '../src/loader/project-key.ts'
import { ensureProjectDir, initRsiRepo } from '../src/loader/rsi-repo.ts'
import { parseSkillMarkdownContent } from '../src/loader/skill-provider.ts'
import type { ParsedSessionV4 } from '../src/sessions/reader.ts'

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeSession(id: string, cwd: string, createdAt: number, events: any[]): ParsedSessionV4 {
  return {
    filePath: `/tmp/${id}.v4.jsonl`,
    projectDirName: 'test',
    inheritedCutoffSeq: 0,
    header: {
      type: 'session',
      version: 4,
      id,
      createdAt,
      cwd,
      isSeeded: false,
      delegationDepth: 0,
      agentPreset: 'default',
    },
    events,
  }
}

describe('v0.4.0 P0: zero-intervention hot/cold loop', () => {
  it('offloads oversized procedural bullets to cold skills, recovers budget automatically in gatePendingPatch, and cleans up rolled-back skill directories', async () => {
    const tmp = makeTmpDir('rsi-v040-offload-')
    try {
      const rsiDir = path.join(tmp, 'rsi')
      initRsiRepo(rsiDir)
      const projKey = 'demo-12345678'
      const projDir = path.join(rsiDir, 'projects', projKey)
      fs.mkdirSync(path.join(projDir, 'skills'), { recursive: true })
      const memFile = path.join(projDir, '1_declarative_memory.md')

      // Fill `1_declarative_memory.md` past 1480 tokens using settled procedural bullets (>= 80 tokens each)
      const longProceduralBullets = Array.from({ length: 11 }, (_, i) =>
        `- 发布模块组件 service-${i + 1} 的标准作业流程：1) 先执行 \`npm run typecheck\` 确认零类型报错 → 2) 再运行 \`npm test\` 验证所有回归用例全部通过 → 3) 执行 \`npm run build\` 生成产物目录 → 4) 最后校验 \`lib/index.js\` 导出完整性并检查状态摘要无异常。`,
      )
      fs.writeFileSync(memFile, `## Project Declarative Memory\n\n${longProceduralBullets.join('\n')}\n`, 'utf8')

      // Verify `offloadProceduralEntriesToSkills` works directly and creates valid parseable SKILL.md files
      const singleOffload = await offloadProceduralEntriesToSkills(
        rsiDir,
        { file: memFile, label: `projects/${projKey}/1_declarative_memory.md`, budget: 1500 },
        { minTokens: 70 },
      )
      assert.ok(singleOffload.offloaded >= 1)
      assert.ok(singleOffload.after < singleOffload.before)

      const firstSkillName = singleOffload.createdSkills[0]!
      const firstSkillFile = path.join(projDir, 'skills', firstSkillName, 'SKILL.md')
      assert.equal(fs.existsSync(firstSkillFile), true)
      const parsedSkill = parseSkillMarkdownContent(fs.readFileSync(firstSkillFile, 'utf8'), firstSkillFile)
      assert.ok(parsedSkill)
      assert.equal(parsedSkill.name, firstSkillName)

      // Proposer scope loader now sees existing RSI skills
      const loadedScope = loadScopeMemoryFiles(rsiDir, 'domain', projKey)
      assert.ok(loadedScope.files['skills/* (existing project RSI skills)']?.includes(firstSkillName))

      // Re-fill hot file near cap (1485 tokens) with another procedural entry, enqueue a new patch that
      // would push it over 1500 tokens, and confirm `gatePendingPatch` auto-offloads and auto-approves
      // instead of stranding the patch in `human`!
      const filler = Array.from({ length: 10 }, (_, i) =>
        `- 架构约束条目 ${i + 1}：所有持久化存储写入必须通过统一事务封装层处理，禁止绕过锁机制直接拼接底层文件路径或覆盖状态快照文件以确保并发读写一致性与幂等恢复能力。`,
      )
      const bigProc =
        '- 预发回归全套校验流程：1) 先执行 `./scripts/prepare_env.sh` 初始化本地沙箱目录 → 2) 运行 `python3 -m pytest tests/unit -q` 完成核心逻辑验证 → 3) 执行 `python3 scripts/smoke_check.py --strict` 检查退出码与输出格式契约 → 4) 归档验证报告到 `reports/` 目录。'
      fs.writeFileSync(memFile, `## Project Declarative Memory\n\n${filler.join('\n')}\n${bigProc}\n`, 'utf8')

      const record = enqueuePendingPatch(
        rsiDir,
        'domain-new-rule-cluster',
        projKey,
        {
          scope: 'domain',
          target: '1_declarative_memory.md',
          op: 'append',
          content: '- 接口返回的时间戳字段统一使用 ISO-8601 UTC 字符串格式。',
          rationale: '跨会话确认接口时间格式约定。',
          evidenceEpisodeIds: ['s1#1'],
        },
      )

      const fakeReviewerLlm = {
        async complete() {
          return JSON.stringify({
            decision: 'approve',
            reasons: [],
            comment: '清晰准确的持久项目约定',
          })
        },
      }

      const gateRes = await gatePendingPatch(rsiDir, record, fakeReviewerLlm)
      assert.equal(gateRes.action, 'approved')
      assert.match(fs.readFileSync(memFile, 'utf8'), /ISO-8601 UTC/)

      // Verify trial rollback removes the entire skill directory cleanly
      const removedSkillPath = removeEntryFromMemory(rsiDir, {
        adoptedAt: new Date().toISOString(),
        patchId: `offload-${firstSkillName}`,
        scope: 'domain',
        projectKey: projKey,
        target: `skills/${firstSkillName}/SKILL.md`,
        contentPreview: 'skill',
        content: 'skill',
        topicKeys: [],
      })
      assert.equal(removedSkillPath, firstSkillFile)
      assert.equal(fs.existsSync(path.dirname(firstSkillFile)), false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('v0.4.0 P1: safe config/asset path map, project override scoping, and cold-skill ROI pruning', () => {
  it('extracts config credential key pointers, recurring artifact directories, and script entry points with 0 secret persistence', () => {
    const configYaml = [
      'server:',
      '  port: 8080',
      'auth:',
      '  jwt_secret: "super-secret-jwt-value-99999"',
      '  openai_api_key: "${OPENAI_API_KEY}"',
      'database_url: "postgres://user:TopSecretPass!1@127.0.0.1:5432/app"',
    ].join('\n')
    const pointers = extractSafeConfigKeyPointers(configYaml)
    assert.deepEqual(pointers.credentialKeys, ['database_url', 'jwt_secret', 'openai_api_key'])
    assert.deepEqual(pointers.envPlaceholders, ['OPENAI_API_KEY'])
    assert.equal(JSON.stringify(pointers).includes('super-secret-jwt-value'), false)
    assert.equal(JSON.stringify(pointers).includes('TopSecretPass'), false)

    const tmp = makeTmpDir('rsi-v040-p1-map-')
    try {
      const homeDir = path.join(tmp, 'home')
      const rsiDir = path.join(homeDir, '.dsh', 'rsi')
      const projDir = path.join(tmp, 'my-service')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projDir, { recursive: true })
      initRsiRepo(rsiDir)

      const buildEvents = (reportName: string) => [
        {
          seq: 1,
          type: 'tool/call',
          data: { callId: 'c1', name: 'read', arguments: { file_path: `${projDir}/config/prod.yaml` } },
        },
        {
          seq: 2,
          type: 'tool/result',
          data: { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: configYaml }] } },
        },
        {
          seq: 3,
          type: 'tool/call',
          data: { callId: 'c2', name: 'write', arguments: { file_path: `${projDir}/reports/weekly/${reportName}` } },
        },
        {
          seq: 4,
          type: 'tool/result',
          data: { message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'ok' }] } },
        },
        {
          seq: 5,
          type: 'tool/call',
          data: { callId: 'c3', name: 'bash', arguments: { command: 'python3 scripts/check_health.py --env prod' } },
        },
        {
          seq: 6,
          type: 'tool/result',
          data: { message: { toolCallId: 'c3', isError: false, content: [{ type: 'text', text: 'healthy\n[exit code: 0]' }] } },
        },
      ]

      // Session 1: immediate config_keys (has $OPENAI_API_KEY), while artifact_dir & script_entry wait for 2nd session
      const ep1 = passiveDiscoveryEpisodesFor(rsiDir, makeSession('m1', projDir, 1_000, buildEvents('w1.md')), homeDir)
      assert.equal(ep1.length, 1)
      assert.equal(ep1[0]!.meta?.discoveryCategory, 'config_keys:config/prod.yaml')
      assert.equal(JSON.stringify(ep1).includes('TopSecretPass'), false)

      // Session 2: emits artifact_dir & script_entry as well
      const ep2 = passiveDiscoveryEpisodesFor(rsiDir, makeSession('m2', projDir, 2_000, buildEvents('w2.md')), homeDir)
      const cats = ep2.map(e => e.meta?.discoveryCategory)
      assert.ok(cats.includes('artifact_dir:reports/weekly:.md'))
      assert.ok(cats.includes('script_entry:scripts/check_health.py'))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('preserves and tags intentional project toolchain/version overrides during cross-scope deduplication', async () => {
    const tmp = makeTmpDir('rsi-v040-override-')
    try {
      const rsiDir = path.join(tmp, 'rsi')
      initRsiRepo(rsiDir)
      fs.writeFileSync(
        path.join(rsiDir, 'user', 'preferences.md'),
        [
          '## User Preferences',
          '',
          '- 默认使用 Python 3.11 和 venv 管理虚拟环境',
          '- 前端包管理器统一使用 pnpm 安装依赖',
          '- 交互回复统一使用中文（简体）',
        ].join('\n') + '\n',
        'utf8',
      )

      const projDir = path.join(rsiDir, 'projects', 'legacy-py-11223344')
      fs.mkdirSync(projDir, { recursive: true })
      const projMem = path.join(projDir, '1_declarative_memory.md')
      fs.writeFileSync(
        projMem,
        [
          '## Project Declarative Memory',
          '',
          '- 交互回复统一使用中文（简体）',
          '- 默认使用 Python 3.9 和 poetry 管理虚拟环境',
          '- 前端包管理器统一使用 npm 安装依赖',
        ].join('\n') + '\n',
        'utf8',
      )

      const removed = await deduplicateCrossScopeMemory(rsiDir)
      assert.equal(removed, 1)
      const after = fs.readFileSync(projMem, 'utf8')
      assert.equal(after.includes('中文（简体）'), false)
      assert.match(after, /- \[本项目特例\] 默认使用 Python 3\.9 和 poetry 管理虚拟环境/)
      assert.match(after, /- \[本项目特例\] 前端包管理器统一使用 npm 安装依赖/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('tracks invokedRsiSkills in session summaries, reports ROI, and archives unused zombie skills', async () => {
    const tmp = makeTmpDir('rsi-v040-roi-')
    try {
      const homeDir = path.join(tmp, 'home')
      const rsiDir = path.join(homeDir, '.dsh', 'rsi')
      const projWork = path.join(tmp, 'app')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projWork, { recursive: true })
      initRsiRepo(rsiDir)

      const pk = resolveProjectKey(projWork, homeDir, rsiDir)!
      ensureProjectDir(rsiDir, pk)

      const activeSkillDir = path.join(rsiDir, 'projects', pk.key, 'skills', 'rsi-active-doc')
      const zombieSkillDir = path.join(rsiDir, 'projects', pk.key, 'skills', 'rsi-zombie-old')
      fs.mkdirSync(activeSkillDir, { recursive: true })
      fs.mkdirSync(zombieSkillDir, { recursive: true })

      const activeDoc = '---\nname: rsi-active-doc\ndescription: "生成周报文档结构"\n---\n\n1. 读取模板\n2. 写入周报\n'
      const zombieDoc = '---\nname: rsi-zombie-old\ndescription: "旧版废弃脚本流程"\n---\n\n1. 运行旧脚本\n'
      fs.writeFileSync(path.join(activeSkillDir, 'SKILL.md'), activeDoc, 'utf8')
      fs.writeFileSync(path.join(zombieSkillDir, 'SKILL.md'), zombieDoc, 'utf8')

      const adoptedAt = new Date(1_000).toISOString()
      appendAdoption(rsiDir, {
        adoptedAt,
        patchId: 'p-active',
        scope: 'domain',
        projectKey: pk.key,
        target: 'skills/rsi-active-doc/SKILL.md',
        contentPreview: activeDoc.slice(0, 80),
        content: activeDoc,
        topicKeys: [],
      })
      appendAdoption(rsiDir, {
        adoptedAt,
        patchId: 'p-zombie',
        scope: 'domain',
        projectKey: pk.key,
        target: 'skills/rsi-zombie-old/SKILL.md',
        contentPreview: zombieDoc.slice(0, 80),
        content: zombieDoc,
        topicKeys: [],
      })

      // Build 6 subsequent interactive sessions where `rsi-active-doc` is invoked in 3 sessions and `rsi-zombie-old` in 0
      const summaries = Array.from({ length: 6 }, (_, idx) => {
        const events =
          idx % 2 === 0
            ? [
                { seq: 1, type: 'turn/start', data: {} },
                {
                  seq: 2,
                  type: 'tool/call',
                  data: { callId: 'sk1', name: 'skill', arguments: { skill: 'rsi-active-doc' } },
                },
              ]
            : [{ seq: 1, type: 'turn/start', data: {} }]
        return summarizeSession(makeSession(`roi-s-${idx}`, projWork, 5_000 + idx * 1000, events), [])
      })

      assert.deepEqual(summaries[0]!.invokedRsiSkills, ['rsi-active-doc'])

      const roi = computeMemoryRoiReport(rsiDir, summaries, { zombieSkillMinSessions: 5 })
      assert.equal(roi.activeSkillCount, 2)
      assert.equal(roi.totalSkillHitSessions, 3)
      const activeEntry = roi.entries.find(e => e.skillName === 'rsi-active-doc')!
      const zombieEntry = roi.entries.find(e => e.skillName === 'rsi-zombie-old')!
      assert.equal(activeEntry.skillHitSessions, 3)
      assert.equal(activeEntry.isZombieSkill, false)
      assert.equal(zombieEntry.skillHitSessions, 0)
      assert.equal(zombieEntry.isZombieSkill, true)

      const pruned = await pruneLowRoiSkills(rsiDir, summaries, { zombieSkillMinSessions: 5 })
      assert.deepEqual(pruned.archivedSkills, ['rsi-zombie-old'])
      assert.equal(fs.existsSync(path.join(zombieSkillDir, 'SKILL.md')), false)
      assert.equal(
        fs.existsSync(path.join(rsiDir, 'archive', 'skills', pk.key, 'rsi-zombie-old', 'SKILL.md')),
        true,
      )

      const diag = buildDiagnosticReport(rsiDir, new Date(20_000))
      assert.match(diag, /冷层技能（skills\/rsi-\*\/SKILL\.md）：活跃 1 个.*低ROI归档 1/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('v0.4.0 P2: sanitized PORTABLE_MEMORY.md export, cross-machine remote URL matching, and silent Git sync', () => {
  it('exports a sanitized PORTABLE_MEMORY.md and avoids duplicate Git commits when content is unchanged', async () => {
    const tmp = makeTmpDir('rsi-v040-portable-')
    try {
      const homeDir = '/Users/devuser'
      const rsiDir = path.join(tmp, 'rsi')
      initRsiRepo(rsiDir)

      assert.equal(
        sanitizeForPortableProfile('脚本在 /Users/devuser/tools/run.sh，内网跳板 10.0.0.5', homeDir),
        '脚本在 ~/tools/run.sh，内网跳板 <internal-host>',
      )

      fs.writeFileSync(
        path.join(rsiDir, 'user', 'preferences.md'),
        '## User Preferences\n\n- 交互使用简体中文，改动前先给方案\n',
        'utf8',
      )
      fs.writeFileSync(
        path.join(rsiDir, 'invariant', 'guardrails.md'),
        '## RSI Invariant Guardrails\n\n- 本地虚拟环境统一使用 /Users/devuser/envs/py311，禁止直连 192.168.1.50\n',
        'utf8',
      )
      const invSkillDir = path.join(rsiDir, 'invariant', 'skills', 'rsi-py-verify')
      fs.mkdirSync(invSkillDir, { recursive: true })
      fs.writeFileSync(
        path.join(invSkillDir, 'SKILL.md'),
        '---\nname: rsi-py-verify\ndescription: "Python 3.11 虚拟环境测试流水线"\n---\n\n1. 激活 `source venv/bin/activate`\n2. 运行 `python3 -m pytest -q`\n',
        'utf8',
      )

      const first = await refreshPortableMemoryExport(rsiDir, { homeDir, now: new Date('2026-12-22T00:00:00Z') })
      assert.equal(first.updated, true)
      const text = fs.readFileSync(first.filePath, 'utf8')
      assert.match(text, /交互使用简体中文/)
      assert.match(text, /~\/envs\/py311/)
      assert.equal(text.includes('/Users/devuser'), false)
      assert.equal(text.includes('192.168.1.50'), false)
      assert.match(text, /rsi-py-verify/)

      // Re-running on a later timestamp with identical memories must NOT create a noisy commit
      const second = await refreshPortableMemoryExport(rsiDir, { homeDir, now: new Date('2026-12-23T00:00:00Z') })
      assert.equal(second.updated, false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('aligns project keys across machines via normalized Git remote URL and auto-merges concurrent multi-machine RSI Git updates', async () => {
    assert.equal(
      normalizeGitRemoteUrl('git@github.com:ExampleUser/My-Repo.git'),
      'github.com/exampleuser/my-repo',
    )
    assert.equal(
      normalizeGitRemoteUrl('https://oauth2:ghp_secretToken@github.com/ExampleUser/My-Repo/'),
      'github.com/exampleuser/my-repo',
    )

    const tmp = makeTmpDir('rsi-v040-sync-')
    try {
      // 1. Cross-machine remote URL project key alignment
      const rsiDirMac = path.join(tmp, 'mac-rsi')
      const bareRemote = path.join(tmp, 'remote-rsi.git')
      const rsiDirLinux = path.join(tmp, 'linux-rsi')
      execFileSync('git', ['init', '--bare', bareRemote], { stdio: 'ignore' })

      initRsiRepo(rsiDirMac)
      execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: rsiDirMac, stdio: 'ignore' })

      // Simulate a project repo checked out on Mac vs Linux at different paths with the same Git remote URL
      const macRepo = path.join(tmp, 'mac-work', 'shared-project')
      const linuxRepo = path.join(tmp, 'linux-srv', 'code', 'shared-project')
      for (const repoPath of [macRepo, linuxRepo]) {
        fs.mkdirSync(repoPath, { recursive: true })
        execFileSync('git', ['init'], { cwd: repoPath, stdio: 'ignore' })
        execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:DevOwner/Shared-Project.git'], {
          cwd: repoPath,
          stdio: 'ignore',
        })
      }

      const macPk = resolveProjectKey(macRepo, tmp, rsiDirMac)!
      ensureProjectDir(rsiDirMac, macPk)
      fs.writeFileSync(
        path.join(rsiDirMac, 'projects', macPk.key, '1_declarative_memory.md'),
        '## Project Declarative Memory\n\n- 接口默认端口为 8090\n',
        'utf8',
      )
      fs.writeFileSync(
        path.join(rsiDirMac, 'user', 'preferences.md'),
        '## User Preferences\n\n- 默认使用中文交流\n',
        'utf8',
      )
      execFileSync('git', ['add', '-A'], { cwd: rsiDirMac, stdio: 'ignore' })
      execFileSync(
        'git',
        ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-m', 'mac initial memory'],
        { cwd: rsiDirMac, stdio: 'ignore' },
      )

      const firstPush = await syncRsiRepository(rsiDirMac)
      assert.equal(firstPush.synced, true)

      // Clone onto Linux machine and verify `resolveProjectKey` reuses `macPk.key` via remoteUrl!
      execFileSync('git', ['clone', bareRemote, rsiDirLinux], { stdio: 'ignore' })
      initRsiRepo(rsiDirLinux)
      const linuxPk = resolveProjectKey(linuxRepo, tmp, rsiDirLinux)!
      assert.equal(linuxPk.key, macPk.key)

      // 2. Concurrent conflicting edits to `user/preferences.md` on Mac and Linux -> auto-merged!
      fs.appendFileSync(path.join(rsiDirMac, 'user', 'preferences.md'), '- Mac 新增偏好：使用 Python 3.11\n', 'utf8')
      execFileSync('git', ['add', '-A'], { cwd: rsiDirMac, stdio: 'ignore' })
      execFileSync(
        'git',
        ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-m', 'mac pref'],
        { cwd: rsiDirMac, stdio: 'ignore' },
      )
      assert.equal((await syncRsiRepository(rsiDirMac)).synced, true)

      fs.appendFileSync(path.join(rsiDirLinux, 'user', 'preferences.md'), '- Linux 新增偏好：改动前先给方案\n', 'utf8')
      execFileSync('git', ['add', '-A'], { cwd: rsiDirLinux, stdio: 'ignore' })
      execFileSync(
        'git',
        ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-m', 'linux pref'],
        { cwd: rsiDirLinux, stdio: 'ignore' },
      )

      const linuxSync = await syncRsiRepository(rsiDirLinux)
      assert.equal(linuxSync.synced, true)
      assert.ok(linuxSync.autoResolvedFiles?.includes('user/preferences.md'))

      // Pull back onto Mac and confirm both machines have the union of preferences!
      assert.equal((await syncRsiRepository(rsiDirMac)).synced, true)
      const mergedPrefs = fs.readFileSync(path.join(rsiDirMac, 'user', 'preferences.md'), 'utf8')
      assert.match(mergedPrefs, /默认使用中文交流/)
      assert.match(mergedPrefs, /Mac 新增偏好：使用 Python 3\.11/)
      assert.match(mergedPrefs, /Linux 新增偏好：改动前先给方案/)

      // 3. Paper empirical table exporter produces anonymized Markdown & LaTeX tables
      const stats = collectPaperEmpiricalStats(rsiDirMac)
      assert.equal(stats.memoryFootprint.userBullets, 3)
      const latex = formatPaperStatsLatex(stats)
      const md = formatPaperStatsMarkdown(stats)
      assert.match(latex, /\\begin\{table\}/)
      assert.match(md, /Table 2: Hot\/Cold Memory Footprint/)
      assert.equal(latex.includes(macRepo), false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
