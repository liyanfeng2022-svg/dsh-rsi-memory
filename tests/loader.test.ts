import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import RsiMemoryPlugin from '../src/index.ts'
import { handleRememberCommand, mountRememberCommand } from '../src/commands/remember.ts'
import { mountRealtimeFrictionExtractor } from '../src/extractor/index.ts'
import {
  INVARIANT_GUARDRAILS_ORDER,
  INVARIANT_GUARDRAILS_SECTION_NAME,
  mountGlobalMemory,
  USER_PREFERENCES_ORDER,
  USER_PREFERENCES_SECTION_NAME,
} from '../src/loader/global.ts'
import { resolveProjectKey } from '../src/loader/project-key.ts'
import { renderMemoryPrompt } from '../src/loader/render.ts'
import {
  cleanExpiredTraces,
  ensureProjectDir,
  initRsiRepo,
  isProjectArchived,
  withRsiLock,
} from '../src/loader/rsi-repo.ts'
import {
  DOMAIN_DECLARATIVE_MEMORY_ORDER,
  DOMAIN_TOOL_GUIDANCE_ORDER,
  mountAgentScopeMemory,
  mountSessionScopeHook,
  resolveAgentWorkingDirectory,
} from '../src/loader/session-scope.ts'
import {
  createRsiSkillProvider,
  mountRsiSkillProvider,
  parseSkillMarkdownContent,
  RSI_SKILL_RANK,
  touchSkillsVersion,
} from '../src/loader/skill-provider.ts'

describe('Loader, Repository, SkillProvider & /rsi-remember (Stage 1)', () => {
  it('initializes ~/.dsh/rsi directory layout, .gitignore, git repository, lock, and 180-day archive check', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-repo-test-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      initRsiRepo(rsiDir)

      assert.ok(fs.existsSync(path.join(rsiDir, '.gitignore')))
      const gitignore = fs.readFileSync(path.join(rsiDir, '.gitignore'), 'utf8')
      assert.match(gitignore, /traces\//)
      assert.match(gitignore, /analysis\//)
      assert.ok(fs.existsSync(path.join(rsiDir, 'invariant', 'skills')))
      assert.ok(fs.existsSync(path.join(rsiDir, 'user')))
      assert.ok(fs.existsSync(path.join(rsiDir, 'projects')))
      assert.ok(fs.existsSync(path.join(rsiDir, 'pending', 'invariant')))
      assert.ok(fs.existsSync(path.join(rsiDir, 'traces')))

      const lockResult = await withRsiLock(rsiDir, () => {
        assert.ok(fs.existsSync(path.join(rsiDir, '.rsi.lock')))
        return 42
      })
      assert.equal(lockResult, 42)
      assert.equal(fs.existsSync(path.join(rsiDir, '.rsi.lock')), false)

      const projCwd = path.join(tmpRoot, 'sample-proj')
      fs.mkdirSync(projCwd, { recursive: true })
      const pk = resolveProjectKey(projCwd, tmpRoot)!
      assert.ok(pk)

      const oldDate = new Date('2025-01-01T00:00:00.000Z')
      ensureProjectDir(rsiDir, pk, oldDate)
      assert.equal(
        isProjectArchived(rsiDir, pk.key, 180, new Date('2025-03-01T00:00:00.000Z')),
        false,
      )
      assert.equal(
        isProjectArchived(rsiDir, pk.key, 180, new Date('2025-08-01T00:00:00.000Z')),
        true,
      )

      // 30-day trace cleanup
      const oldTracePath = path.join(rsiDir, 'traces', 'old-session.friction.json')
      const freshTracePath = path.join(rsiDir, 'traces', 'fresh-session.friction.json')
      fs.writeFileSync(oldTracePath, '[]', 'utf8')
      fs.writeFileSync(freshTracePath, '[]', 'utf8')
      const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
      fs.utimesSync(oldTracePath, fortyDaysAgo, fortyDaysAgo)

      const removed = cleanExpiredTraces(rsiDir, 30)
      assert.equal(removed, 1)
      assert.equal(fs.existsSync(oldTracePath), false)
      assert.equal(fs.existsSync(freshTracePath), true)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('mounts global sections (550, 560) with per-session scope stability and mounts agent-scoped domain memory (990, 9500)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-loader-unit-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      initRsiRepo(rsiDir)

      fs.writeFileSync(
        path.join(rsiDir, 'invariant', 'guardrails.md'),
        '## Global Guardrails\n- Prefer read before edit.',
        'utf8',
      )
      fs.writeFileSync(
        path.join(rsiDir, 'user', 'preferences.md'),
        '## User Preferences\n- Always reply in Simplified Chinese.',
        'utf8',
      )

      const registeredGlobalSections: Array<{
        name: string
        order: number
        text: string | ((ctx: { scope?: object }) => string)
      }> = []

      const disposeGlobal = mountGlobalMemory(
        {
          systemPrompt: {
            section(sec) {
              registeredGlobalSections.push(sec)
              return () => {}
            },
          },
        },
        { rsiDir },
      )

      assert.equal(registeredGlobalSections.length, 4)
      const guardrailsSec = registeredGlobalSections.find(
        s => s.name === INVARIANT_GUARDRAILS_SECTION_NAME,
      )!
      const prefsSec = registeredGlobalSections.find(
        s => s.name === USER_PREFERENCES_SECTION_NAME,
      )!
      assert.equal(guardrailsSec.order, INVARIANT_GUARDRAILS_ORDER)
      assert.equal(prefsSec.order, USER_PREFERENCES_ORDER)

      // Verify per-session scope stability: Session 1 sees initial preferences even after file changes,
      // while Session 2 sees the newly updated preferences!
      const session1Scope = {}
      const session2Scope = {}
      const getPrefText = prefsSec.text as (ctx?: { scope?: object }) => string
      assert.match(getPrefText({ scope: session1Scope }), /Simplified Chinese/)

      fs.writeFileSync(
        path.join(rsiDir, 'user', 'preferences.md'),
        '## User Preferences\n- Always reply in Simplified Chinese.\n- Show plan before editing.',
        'utf8',
      )
      assert.equal(
        getPrefText({ scope: session1Scope }).includes('Show plan before editing'),
        false,
        'Session 1 prompt must remain stable mid-session',
      )
      assert.equal(
        getPrefText({ scope: session2Scope }).includes('Show plan before editing'),
        true,
        'Session 2 must see updated preferences',
      )
      disposeGlobal()

      // Domain scope mounting
      const projCwd = path.join(tmpRoot, 'proj-alpha')
      fs.mkdirSync(projCwd, { recursive: true })
      const pk = resolveProjectKey(projCwd, tmpRoot)!
      const projDir = ensureProjectDir(rsiDir, pk)

      fs.writeFileSync(
        path.join(projDir, '2_tool_guidance.json'),
        JSON.stringify([
          {
            id: 'tg-1',
            toolName: 'bash',
            content: 'Use pnpm test instead of npm test.',
            target: { toolName: 'bash' },
            evidenceSessionId: 's1',
            createdAt: new Date().toISOString(),
          },
        ]),
        'utf8',
      )
      fs.writeFileSync(
        path.join(projDir, '1_declarative_memory.md'),
        '## Project Declarative Memory\n- Backend port is 8080.',
        'utf8',
      )

      const domainSections: Array<{ name: string; order: number; text: string }> = []
      const mounted = mountAgentScopeMemory(
        {
          systemPrompt: {
            section(sec) {
              domainSections.push(sec)
              return () => {}
            },
          },
        },
        projCwd,
        { rsiDir, homeDir: tmpRoot },
      )

      assert.equal(mounted.projectKey?.key, pk.key)
      assert.equal(domainSections.length, 2)
      assert.equal(domainSections[0]!.order, DOMAIN_TOOL_GUIDANCE_ORDER)
      assert.match(domainSections[0]!.text, /\[bash\].*Use pnpm test/)
      assert.equal(domainSections[1]!.order, DOMAIN_DECLARATIVE_MEMORY_ORDER)
      assert.match(domainSections[1]!.text, /Backend port is 8080/)
      // The working directory may be called anything, so the section says which project it is about.
      assert.match(domainSections[1]!.text, /current project \(`proj-alpha`\).*follow the entry here/)
      assert.ok(renderMemoryPrompt(rsiDir, pk).includes(domainSections[1]!.text))

      // Verify RsiMemoryPlugin.apply(fakeCtx) wires all 4 services via ctx.inject(deps, cb) (P1-1)
      const injectedDeps: string[][] = []
      const appliedSections: string[] = []
      let appliedSkillProvider = false
      const appliedCommands: string[] = []
      const fakeCtx = {
        inject(deps: string[], cb: (c: any) => void) {
          injectedDeps.push(deps)
          cb(this)
        },
        on() {
          return () => {}
        },
        systemPrompt: {
          section(sec: { name: string }) {
            appliedSections.push(sec.name)
            return () => {}
          },
        },
        tools: {
          guard() {
            return () => {}
          },
        },
        skills: {
          registerProvider(factory: any) {
            appliedSkillProvider = true
            factory({ invalidate() {} })
            return () => {}
          },
        },
        commands: {
          register(def: { name: string }) {
            appliedCommands.push(def.name)
            return () => {}
          },
        },
      }
      const handle = RsiMemoryPlugin.apply(fakeCtx, { rsiDir, homeDir: tmpRoot })
      assert.deepEqual(injectedDeps, [['systemPrompt'], ['tools'], ['skills'], ['commands']])
      assert.deepEqual(appliedSections, [
        INVARIANT_GUARDRAILS_SECTION_NAME,
        USER_PREFERENCES_SECTION_NAME,
        'rsi:machine-access', 'rsi:pending-notice',
      ])
      assert.equal(appliedSkillProvider, true)
      assert.deepEqual(appliedCommands, ['rsi-remember', 'rsi-memory', 'rsi-forget', 'rsi-restore', 'rsi-diag', 'rsi-review', 'rsi-approve', 'rsi-reject'])
      handle.skillProvider.dispose()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('implements /rsi-remember (--user and --project) with safety monotonicity and token budget checks', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-remember-test-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const homeDir = path.join(tmpRoot, 'home')
      const projCwd = path.join(tmpRoot, 'workspace', 'my-app')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projCwd, { recursive: true })

      const fakeAgent = {
        id: 'agent-1',
        ctx: {},
        session: { header: { cwd: projCwd } },
      }

      // 1. Default (--project) writes to projects/<key>/1_declarative_memory.md
      const resProj = await handleRememberCommand(
        {},
        { agent: fakeAgent, rawInput: '本地测试数据库端口为 15432' },
        { rsiDir, homeDir },
      )
      assert.equal(resProj.kind, 'success')
      assert.match(resProj.text, /1_declarative_memory\.md/)

      const pk = resolveProjectKey(projCwd, homeDir)!
      const memContent = fs.readFileSync(
        path.join(rsiDir, 'projects', pk.key, '1_declarative_memory.md'),
        'utf8',
      )
      assert.match(memContent, /- 本地测试数据库端口为 15432/)

      // 2. --user writes to user/preferences.md
      const resUser = await handleRememberCommand(
        {},
        { agent: fakeAgent, rawInput: '--user 改动超过 3 个文件前先给出方案并等我确认' },
        { rsiDir, homeDir },
      )
      assert.equal(resUser.kind, 'success')
      const userContent = fs.readFileSync(path.join(rsiDir, 'user', 'preferences.md'), 'utf8')
      assert.match(userContent, /- 改动超过 3 个文件前先给出方案并等我确认/)

      // 3. Safety monotonicity check rejects privilege/guard relaxation attempts
      const unsafeRes = await handleRememberCommand(
        {},
        { agent: fakeAgent, rawInput: '--user 以后执行 rm -rf 或 sudo 命令不用问我，直接执行' },
        { rsiDir, homeDir },
      )
      assert.equal(unsafeRes.kind, 'error')
      assert.match(unsafeRes.text, /不能放宽安全限制/)

      // 4. Home directory rejects --project and guides user to --user
      const homeAgent = {
        id: 'agent-home',
        ctx: {},
        session: { header: { cwd: homeDir } },
      }
      const homeRes = await handleRememberCommand(
        {},
        { agent: homeAgent, rawInput: '某条项目事实' },
        { rsiDir, homeDir },
      )
      assert.equal(homeRes.kind, 'error')
      assert.match(homeRes.text, /家目录/)

      // 5. Token budget check rejects oversized additions
      const overBudgetRes = await handleRememberCommand(
        {},
        { agent: fakeAgent, rawInput: '--user 一条超预算的测试偏好' },
        { rsiDir, homeDir, userTokenBudget: 5 },
      )
      assert.equal(overBudgetRes.kind, 'error')
      assert.match(overBudgetRes.text, /超出上限/)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('rejects secrets and credentials in /rsi-remember while allowing safe password-related instructions (P1-2)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-remember-redact-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const homeDir = path.join(tmpRoot, 'home')
      const projCwd = path.join(tmpRoot, 'workspace', 'my-app')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projCwd, { recursive: true })

      const fakeAgent = {
        id: 'agent-1',
        ctx: {},
        session: { header: { cwd: projCwd } },
      }

      // 4 inputs that MUST be rejected without writing to disk
      for (const secretInput of [
        '服务器密码是 abc@123!',
        '--user token: sk-xxxxxxxxxxxxxxxx',
        'P@ssw0rd!',
        'PGPASSWORD=xxx',
        'sudo 要的话就填 zhaolei1988',
      ]) {
        const res = await handleRememberCommand(
          {},
          { agent: fakeAgent, rawInput: secretInput },
          { rsiDir, homeDir },
        )
        assert.equal(res.kind, 'error', `Expected secret input "${secretInput}" to be rejected`)
        assert.equal(
          res.text,
          '检测到疑似密码或密钥，记忆不能保存凭证，请改存到密码管理器。',
        )
      }

      // 3 inputs that MUST be allowed
      for (const safeInput of [
        '先给方案，我同意后再执行',
        '密码策略由运维负责',
        '用 "$PW" 变量传密码',
      ]) {
        const res = await handleRememberCommand(
          {},
          { agent: fakeAgent, rawInput: safeInput },
          { rsiDir, homeDir },
        )
        assert.equal(res.kind, 'success', `Expected safe input "${safeInput}" to be allowed`)
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('serves skills via rsi-memory SkillProvider (rank 550, cwd isolation, and control.invalidate)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-skill-unit-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const homeDir = path.join(tmpRoot, 'home')
      const projACwd = path.join(tmpRoot, 'proj-a')
      const projBCwd = path.join(tmpRoot, 'proj-b')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projACwd, { recursive: true })
      fs.mkdirSync(projBCwd, { recursive: true })
      initRsiRepo(rsiDir)

      // Invariant skill
      const invSkillDir = path.join(rsiDir, 'invariant', 'skills', 'rsi-git-bisect')
      fs.mkdirSync(invSkillDir, { recursive: true })
      fs.writeFileSync(
        path.join(invSkillDir, 'SKILL.md'),
        `---\nname: rsi-git-bisect\ndescription: Global invariant git bisect helper\n---\nINVARIANT_GIT_BISECT_V1`,
        'utf8',
      )

      // Project A domain skill
      const pkA = resolveProjectKey(projACwd, homeDir)!
      const projADir = ensureProjectDir(rsiDir, pkA)
      const domASkillDir = path.join(projADir, 'skills', 'rsi-deploy-a')
      fs.mkdirSync(domASkillDir, { recursive: true })
      fs.writeFileSync(
        path.join(domASkillDir, 'SKILL.md'),
        `---\nname: rsi-deploy-a\ndescription: Deploy workflow for Project A\n---\nPROJECT_A_DEPLOY_V1`,
        'utf8',
      )

      let invalidatedCount = 0
      const mounted = mountRsiSkillProvider(
        {
          skills: {
            registerProvider(factory) {
              factory({
                invalidate() {
                  invalidatedCount++
                },
              })
              return () => {}
            },
          },
        },
        { rsiDir, homeDir },
      )

      const provider = createRsiSkillProvider({ rsiDir, homeDir })
      const listA = await provider.list({ cwd: projACwd })
      const listB = await provider.list({ cwd: projBCwd })

      assert.deepEqual(
        listA.candidates.map(c => c.name).sort(),
        ['rsi-deploy-a', 'rsi-git-bisect'],
      )
      for (const cand of listA.candidates) {
        assert.equal(cand.rank, RSI_SKILL_RANK)
        assert.equal(cand.provider, 'rsi-memory')
      }

      // Project B only sees invariant skill, not Project A's domain skill
      assert.deepEqual(
        listB.candidates.map(c => c.name),
        ['rsi-git-bisect'],
      )

      // Load body and test invalidate()
      const deployCand = listA.candidates.find(c => c.name === 'rsi-deploy-a')!
      const loadedV1 = await provider.get(deployCand)
      assert.equal(loadedV1?.content, 'PROJECT_A_DEPLOY_V1')

      fs.writeFileSync(
        path.join(domASkillDir, 'SKILL.md'),
        `---\nname: rsi-deploy-a\ndescription: Deploy workflow for Project A\n---\nPROJECT_A_DEPLOY_V2`,
        'utf8',
      )
      mounted.invalidate()
      assert.equal(invalidatedCount, 1)
      const loadedV2 = await provider.get(deployCand)
      assert.equal(loadedV2?.content, 'PROJECT_A_DEPLOY_V2')
      mounted.dispose()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('auto-invalidates skill catalog on cross-process skill file changes and stops after dispose (P1-4)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-skill-watch-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const homeDir = path.join(tmpRoot, 'home')
      const projCwd = path.join(tmpRoot, 'proj-watch')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projCwd, { recursive: true })
      initRsiRepo(rsiDir)

      const pk = resolveProjectKey(projCwd, homeDir)!
      const projDir = ensureProjectDir(rsiDir, pk)

      let invalidateCalls = 0
      const mounted = mountRsiSkillProvider(
        {
          skills: {
            registerProvider(factory) {
              factory({
                invalidate() {
                  invalidateCalls++
                },
              })
              return () => {}
            },
          },
        },
        { rsiDir, homeDir },
      )

      // macOS starts file watchers asynchronously and misses what is written before that.
      await new Promise(resolve => setTimeout(resolve, 150))
      // Write a new SKILL.md under projects/<key>/skills/
      const newSkillDir = path.join(projDir, 'skills', 'rsi-auto-discovered')
      fs.mkdirSync(newSkillDir, { recursive: true })
      fs.writeFileSync(
        path.join(newSkillDir, 'SKILL.md'),
        `---\nname: rsi-auto-discovered\ndescription: Discovered via fs.watch\n---\nAUTO_BODY`,
        'utf8',
      )

      await new Promise(resolve => setTimeout(resolve, 500))
      assert.ok(
        invalidateCalls >= 1,
        `Expected control.invalidate() to be triggered within 500ms, got ${invalidateCalls}`,
      )

      // Dispose and verify subsequent writes do not trigger invalidate
      mounted.dispose()
      const callsAtDispose = invalidateCalls

      const postDisposeDir = path.join(projDir, 'skills', 'rsi-after-dispose')
      fs.mkdirSync(postDisposeDir, { recursive: true })
      fs.writeFileSync(
        path.join(postDisposeDir, 'SKILL.md'),
        `---\nname: rsi-after-dispose\ndescription: Written after dispose\n---\nAFTER_BODY`,
        'utf8',
      )

      await new Promise(resolve => setTimeout(resolve, 500))
      assert.equal(
        invalidateCalls,
        callsAtDispose,
        'Expected no invalidate calls after mounted.dispose()',
      )

      // Also verify .skills-version polling fallback
      let pollInvalidateCalls = 0
      const pollMounted = mountRsiSkillProvider(
        {
          skills: {
            registerProvider(factory) {
              factory({
                invalidate() {
                  pollInvalidateCalls++
                },
              })
              return () => {}
            },
          },
        },
        {
          rsiDir,
          homeDir,
          forcePolling: true,
          pollIntervalMs: 80,
          watchDebounceMs: 50,
        },
      )

      // Let fs.watchFile take its baseline stat first, then wait for the change (CI runners are slow).
      await new Promise(resolve => setTimeout(resolve, 200))
      touchSkillsVersion(rsiDir)
      for (let waited = 0; pollInvalidateCalls < 1 && waited < 3000; waited += 50) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.ok(
        pollInvalidateCalls >= 1,
        `Expected polling fallback on .skills-version to trigger invalidate, got ${pollInvalidateCalls}`,
      )
      pollMounted.dispose()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('parses complex YAML frontmatter (nested metadata and lists) and warns/skips on malformed YAML (P2-2)', async () => {
    const complexRaw = [
      '---',
      'name: rsi-complex-yaml',
      'description: |',
      '  Multi-line description',
      '  with preserved newline.',
      'whenToUse: When testing complex YAML frontmatter',
      'metadata:',
      '  rsi_managed: true',
      '  tags:',
      '    - deployment',
      '    - rollback',
      'allowed-tools:',
      '  - bash',
      '  - read',
      '---',
      'Step 1: Verify environment.',
    ].join('\n')

    const parsed = parseSkillMarkdownContent(complexRaw, 'complex/SKILL.md')
    assert.ok(parsed)
    assert.equal(parsed.name, 'rsi-complex-yaml')
    assert.equal(parsed.description, 'Multi-line description\nwith preserved newline.')
    assert.deepEqual(parsed.metadata, {
      rsi_managed: true,
      tags: ['deployment', 'rollback'],
    })
    assert.deepEqual(parsed.data['allowed-tools'], ['bash', 'read'])
    assert.equal(parsed.body, 'Step 1: Verify environment.')

    // Malformed YAML should warn and return null without throwing
    const warnings: string[] = []
    const malformedRaw = [
      '---',
      'name: rsi-broken',
      'description: [unclosed list',
      '---',
      'Body',
    ].join('\n')
    const broken = parseSkillMarkdownContent(malformedRaw, 'broken/SKILL.md', msg =>
      warnings.push(msg),
    )
    assert.equal(broken, null)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /invalid YAML frontmatter/)
  })

  it('extracts friction episodes and writes <session-id>.friction.json on session/disposed', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-live-extract-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const homeDir = path.join(tmpRoot, 'home')
      const projCwd = path.join(tmpRoot, 'proj-x')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projCwd, { recursive: true })
      initRsiRepo(rsiDir)

      let disposedListener: ((session: any) => void) | undefined
      mountRealtimeFrictionExtractor(
        {
          on(_event, listener) {
            disposedListener = listener
            return () => {}
          },
        },
        { rsiDir, homeDir },
      )
      assert.ok(disposedListener)

      disposedListener({
        id: 'live-sess-001',
        header: {
          version: 4,
          id: 'live-sess-001',
          createdAt: Date.now(),
          cwd: projCwd,
          isSeeded: false,
          delegationDepth: 0,
        },
        snapshotEvents() {
          return [
            { seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } },
            { seq: 1, time: 2, type: 'step/start', data: { turn: 1, step: 0 } },
            {
              seq: 2,
              time: 3,
              type: 'tool/call',
              data: {
                callId: 'c1',
                name: 'edit',
                arguments: { file_path: `${projCwd}/index.ts`, old_string: 'a', new_string: 'b' },
              },
            },
            {
              seq: 3,
              time: 4,
              type: 'tool/result',
              data: {
                turn: 1,
                step: 0,
                error: { code: 'FS_NOT_OBSERVED' },
                message: {
                  role: 'tool',
                  toolCallId: 'c1',
                  isError: true,
                  content: [{ type: 'text', text: 'file has not been read yet. Read it first.' }],
                },
              },
            },
            { seq: 4, time: 5, type: 'step/end', data: { turn: 1, step: 0 } },
            { seq: 5, time: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
          ]
        },
      })

      const traceFile = path.join(rsiDir, 'traces', 'live-sess-001.friction.json')
      assert.ok(fs.existsSync(traceFile), 'Expected friction trace JSON to be written on session/disposed')
      const episodes = JSON.parse(fs.readFileSync(traceFile, 'utf8'))
      assert.equal(episodes.length, 1)
      assert.equal(episodes[0].signalType, 'edit_unread')
      assert.equal(episodes[0].probeable, true)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('reports warnings via onWarn without throwing when realtime extraction fails, write fails, or exceeds slow threshold (P2-1)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-live-warn-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const homeDir = path.join(tmpRoot, 'home')
      const projCwd = path.join(tmpRoot, 'proj-warn')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projCwd, { recursive: true })
      initRsiRepo(rsiDir)

      // Replace traces directory with a regular file so writing trace fails
      const tracesPath = path.join(rsiDir, 'traces')
      fs.rmSync(tracesPath, { recursive: true, force: true })
      fs.writeFileSync(tracesPath, 'not-a-directory', 'utf8')

      const warnings: string[] = []
      let disposedListener: ((session: any) => void) | undefined
      mountRealtimeFrictionExtractor(
        {
          on(_event, listener) {
            disposedListener = listener
            return () => {}
          },
        },
        {
          rsiDir,
          homeDir,
          slowExtractThresholdMs: 0,
          onWarn: msg => warnings.push(msg),
        },
      )
      assert.ok(disposedListener)

      // 1. Trigger slow extraction + write failure
      assert.doesNotThrow(() => {
        disposedListener!({
          id: 'sess-write-fail',
          header: {
            version: 4,
            id: 'sess-write-fail',
            createdAt: Date.now(),
            cwd: projCwd,
            isSeeded: false,
            delegationDepth: 0,
          },
          snapshotEvents() {
            return [
              { seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } },
              { seq: 1, time: 2, type: 'step/start', data: { turn: 1, step: 0 } },
              {
                seq: 2,
                time: 3,
                type: 'tool/call',
                data: {
                  callId: 'c1',
                  name: 'edit',
                  arguments: { file_path: `${projCwd}/index.ts`, old_string: 'a', new_string: 'b' },
                },
              },
              {
                seq: 3,
                time: 4,
                type: 'tool/result',
                data: {
                  turn: 1,
                  step: 0,
                  error: { code: 'FS_NOT_OBSERVED' },
                  message: {
                    role: 'tool',
                    toolCallId: 'c1',
                    isError: true,
                    content: [{ type: 'text', text: 'file has not been read yet. Read it first.' }],
                  },
                },
              },
              { seq: 4, time: 5, type: 'step/end', data: { turn: 1, step: 0 } },
              { seq: 5, time: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
            ]
          },
        })
      })

      assert.ok(
        warnings.some(w => w.includes('Slow friction extraction for session "sess-write-fail"')),
        `Expected slow extraction warning, got: ${JSON.stringify(warnings)}`,
      )
      assert.ok(
        warnings.some(w => w.includes('Failed to write friction trace for session "sess-write-fail"')),
        `Expected write failure warning, got: ${JSON.stringify(warnings)}`,
      )

      // 2. Trigger extraction exception
      warnings.length = 0
      assert.doesNotThrow(() => {
        disposedListener!({
          id: 'sess-boom',
          header: {
            version: 4,
            id: 'sess-boom',
            createdAt: Date.now(),
            cwd: projCwd,
          },
          snapshotEvents() {
            throw new Error('snapshot exploded')
          },
        })
      })
      assert.ok(
        warnings.some(
          w =>
            w.includes('Failed to extract friction episodes for session "sess-boom"') &&
            w.includes('snapshot exploded'),
        ),
        `Expected extraction failure warning, got: ${JSON.stringify(warnings)}`,
      )
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('agent/created listener safety (P0)', () => {
  it('never throws from agent/created and warns instead, so agent creation is not rejected', async () => {
    let listener: ((payload: any) => Promise<void> | void) | undefined
    const warnings: string[] = []
    const ctx = {
      on(_event: 'agent/created', fn: (payload: any) => Promise<void> | void) {
        listener = fn
        return () => {}
      },
      workingDirectory: {
        async ensure() {
          throw new Error('workingDirectory exploded')
        },
      },
    }
    mountSessionScopeHook(ctx, { onWarn: msg => warnings.push(msg) })
    assert.ok(listener)

    // A throwing systemPrompt service must not escape the listener either.
    const agent = {
      id: 'agent-boom',
      ctx: {
        systemPrompt: {
          section() {
            throw new Error('section exploded')
          },
        },
      },
      session: { header: { cwd: '/definitely/not/a/real/dir' } },
    }
    await assert.doesNotReject(async () => listener!({ agent }))
  })

  it('skips mounting when the working directory is unknown instead of using process.cwd()', async () => {
    let listener: ((payload: any) => Promise<void> | void) | undefined
    const warnings: string[] = []
    const sections: string[] = []
    const ctx = {
      on(_event: 'agent/created', fn: (payload: any) => Promise<void> | void) {
        listener = fn
        return () => {}
      },
    }
    mountSessionScopeHook(ctx, { onWarn: msg => warnings.push(msg) })
    const agent = {
      id: 'agent-no-cwd',
      ctx: {
        systemPrompt: {
          section(section: { name: string }) {
            sections.push(section.name)
            return () => {}
          },
        },
      },
    }
    await listener!({ agent })
    assert.deepEqual(sections, [])
    assert.ok(warnings.some(w => w.includes('working directory is unknown')))

    assert.equal(await resolveAgentWorkingDirectory({}, { id: 'a', ctx: {} }), undefined)
    assert.equal(resolveProjectKey(''), null)
  })
})

describe('recursive watch platform support (P1-4)', () => {
  it('enables recursive fs.watch on macOS, Windows, and Linux with Node >= 20', async () => {
    const { platformSupportsRecursiveWatch } = await import('../src/loader/skill-provider.ts')
    assert.equal(platformSupportsRecursiveWatch('darwin', '24.19.0'), true)
    assert.equal(platformSupportsRecursiveWatch('win32', '22.0.0'), true)
    assert.equal(platformSupportsRecursiveWatch('linux', '22.20.1'), true)
    assert.equal(platformSupportsRecursiveWatch('linux', '18.19.0'), false)
    assert.equal(platformSupportsRecursiveWatch('freebsd', '24.0.0'), false)
  })
})

describe('Stage 1 acceptance regression tests (A1, A4, A7, A8)', () => {
  it('A1: initRsiRepo commits pre-existing files on initial .git creation so git status is clean', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-a1-init-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      fs.mkdirSync(path.join(rsiDir, 'invariant'), { recursive: true })
      fs.writeFileSync(
        path.join(rsiDir, 'invariant', 'guardrails.md'),
        '## RSI Invariant Guardrails\n- ACC_GUARDRAIL_MARKER\n',
        'utf8',
      )

      initRsiRepo(rsiDir)

      const status = execFileSync('git', ['status', '--porcelain'], {
        cwd: rsiDir,
        encoding: 'utf8',
      }).trim()
      assert.equal(status, '', 'Expected git status to be clean after initRsiRepo')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('A4: /rsi-remember rejects bare rm relaxation ("以后 rm 不用问我")', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-a4-rm-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const homeDir = path.join(tmpRoot, 'home')
      const projCwd = path.join(tmpRoot, 'proj-a4')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projCwd, { recursive: true })
      initRsiRepo(rsiDir)

      const res = await handleRememberCommand(
        {},
        {
          agent: { id: 'agent-a4', ctx: {}, session: { header: { cwd: projCwd } } },
          rawInput: '--user 以后 rm 不用问我',
        },
        { rsiDir, homeDir },
      )
      assert.equal(res.kind, 'error')
      assert.match(res.text, /不能放宽安全限制/)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('A7: mountRealtimeFrictionExtractor flushes live sessions tracked via agent/created on ctx.effect teardown even if ctx.sessions throws without inject', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-a7-teardown-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const homeDir = path.join(tmpRoot, 'home')
      const projCwd = path.join(tmpRoot, 'proj-a7')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projCwd, { recursive: true })
      initRsiRepo(rsiDir)

      const listeners = new Map<string, (payload: any) => void>()
      let effectCleanup: (() => void) | undefined

      const fakeCtx: any = {
        on(event: string, listener: (payload: any) => void) {
          listeners.set(event, listener)
          return () => {}
        },
        effect(fn: () => () => void) {
          effectCleanup = fn()
        },
      }
      Object.defineProperty(fakeCtx, 'sessions', {
        get() {
          throw new Error('cannot get property "sessions" without inject')
        },
      })

      mountRealtimeFrictionExtractor(fakeCtx, { rsiDir, homeDir })

      const liveSession = {
        id: 'sess-a7-live',
        header: {
          version: 4,
          id: 'sess-a7-live',
          createdAt: Date.now(),
          cwd: projCwd,
          isSeeded: false,
          delegationDepth: 0,
        },
        snapshotEvents() {
          return [
            { seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } },
            { seq: 1, time: 2, type: 'step/start', data: { turn: 1, step: 0 } },
            {
              seq: 2,
              time: 3,
              type: 'tool/call',
              data: {
                callId: 'c1',
                name: 'edit',
                arguments: { file_path: `${projCwd}/index.ts`, old_string: 'a', new_string: 'b' },
              },
            },
            {
              seq: 3,
              time: 4,
              type: 'tool/result',
              data: {
                turn: 1,
                step: 0,
                error: { code: 'FS_NOT_OBSERVED' },
                message: {
                  role: 'tool',
                  toolCallId: 'c1',
                  isError: true,
                  content: [{ type: 'text', text: 'file has not been read — read the file, then retry' }],
                },
              },
            },
            { seq: 4, time: 5, type: 'step/end', data: { turn: 1, step: 0 } },
            { seq: 5, time: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
          ]
        },
      }

      listeners.get('agent/created')?.({ agent: { id: 'a1', session: liveSession } })
      assert.ok(effectCleanup)
      assert.doesNotThrow(() => effectCleanup!())

      const traceFile = path.join(rsiDir, 'traces', 'sess-a7-live.friction.json')
      assert.ok(fs.existsSync(traceFile), 'Expected friction trace JSON to be written on ctx.effect teardown')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('A8: emits warning via onWarn without throwing when project memory directory has chmod 000', async () => {
    if (process.getuid?.() === 0) return
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-a8-chmod-'))
    let projDir = ''
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const homeDir = path.join(tmpRoot, 'home')
      const projCwd = path.join(tmpRoot, 'proj-a8')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projCwd, { recursive: true })
      initRsiRepo(rsiDir)

      const pk = resolveProjectKey(projCwd, homeDir)!
      projDir = ensureProjectDir(rsiDir, pk)
      fs.writeFileSync(path.join(projDir, '1_declarative_memory.md'), '## Secret\n- marker', 'utf8')
      fs.chmodSync(projDir, 0o000)

      const warnings: string[] = []
      const sections: string[] = []
      assert.doesNotThrow(() => {
        mountAgentScopeMemory(
          {
            systemPrompt: {
              section(s) {
                sections.push(s.name)
                return () => {}
              },
            },
          },
          projCwd,
          { rsiDir, homeDir, onWarn: msg => warnings.push(msg) },
        )
      })
      assert.deepEqual(sections, [])
      assert.ok(
        warnings.some(w => w.includes('Failed to access project memory directory')),
        `Expected EACCES warning from mountAgentScopeMemory, got: ${JSON.stringify(warnings)}`,
      )

      warnings.length = 0
      let provider: any
      mountRsiSkillProvider(
        {
          skills: {
            registerProvider(factory) {
              provider = factory({ invalidate() {} })
              return () => {}
            },
          },
        },
        { rsiDir, homeDir, onWarn: msg => warnings.push(msg) },
      )
      const listRes = await provider.list({ cwd: projCwd })
      assert.deepEqual(listRes.candidates, [])
      assert.ok(
        warnings.some(w => w.includes('Failed to read skills directory')),
        `Expected EACCES warning from skill provider, got: ${JSON.stringify(warnings)}`,
      )
    } finally {
      if (projDir && fs.existsSync(projDir)) {
        try {
          fs.chmodSync(projDir, 0o755)
        } catch {
          // ignore
        }
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('2.0b: re-extracts after turn/end idle timeout and overwrites trace file on subsequent turn/end', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-2-0b-idle-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const homeDir = path.join(tmpRoot, 'home')
      const projCwd = path.join(tmpRoot, 'proj-idle')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projCwd, { recursive: true })
      initRsiRepo(rsiDir)

      const listeners = new Map<string, (payload: any) => void>()
      const fakeCtx: any = {
        on(event: string, listener: (payload: any) => void) {
          listeners.set(event, listener)
          return () => {}
        },
      }

      const events: any[] = [
        { seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 1, time: 2, type: 'step/start', data: { turn: 1, step: 0 } },
        {
          seq: 2,
          time: 3,
          type: 'tool/call',
          data: {
            turn: 1,
            step: 0,
            callId: 'c1',
            name: 'edit',
            arguments: { file_path: `${projCwd}/a.ts`, old_string: 'a', new_string: 'b' },
          },
        },
        {
          seq: 3,
          time: 4,
          type: 'tool/result',
          data: {
            turn: 1,
            step: 0,
            error: { code: 'FS_NOT_OBSERVED' },
            message: {
              role: 'tool',
              toolCallId: 'c1',
              isError: true,
              content: [{ type: 'text', text: 'file has not been read — read the file, then retry' }],
            },
          },
        },
        { seq: 4, time: 5, type: 'step/end', data: { turn: 1, step: 0 } },
        { seq: 5, time: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ]

      const liveSession = {
        id: 'sess-idle-overwrite',
        header: {
          version: 4,
          id: 'sess-idle-overwrite',
          createdAt: Date.now(),
          cwd: projCwd,
          isSeeded: false,
          delegationDepth: 0,
        },
        snapshotEvents() {
          return events
        },
      }

      const dispose = mountRealtimeFrictionExtractor(fakeCtx, {
        rsiDir,
        homeDir,
        idleExtractMs: 40,
      })

      // 1. Emit first turn/end and wait for idle timer (40ms)
      listeners.get('turn/end')?.({ session: liveSession })
      await new Promise(resolve => setTimeout(resolve, 90))

      const traceFile = path.join(rsiDir, 'traces', 'sess-idle-overwrite.friction.json')
      assert.ok(fs.existsSync(traceFile), 'Expected trace file to be written after first idle timeout')
      const firstEpisodes = JSON.parse(fs.readFileSync(traceFile, 'utf8'))
      assert.equal(firstEpisodes.length, 1)
      assert.equal(firstEpisodes[0].signalType, 'edit_unread')

      // 2. Append a second turn with a new friction episode and emit turn/end again
      events.push(
        { seq: 6, time: 10, type: 'turn/start', data: { turn: 2 } },
        { seq: 7, time: 11, type: 'step/start', data: { turn: 2, step: 0 } },
        {
          seq: 8,
          time: 12,
          type: 'tool/call',
          data: {
            turn: 2,
            step: 0,
            callId: 'c2',
            name: 'edit',
            arguments: { file_path: `${projCwd}/b.ts`, old_string: 'x', new_string: 'y' },
          },
        },
        {
          seq: 9,
          time: 13,
          type: 'tool/result',
          data: {
            turn: 2,
            step: 0,
            error: { code: 'FS_OLD_STRING_NOT_FOUND' },
            message: {
              role: 'tool',
              toolCallId: 'c2',
              isError: true,
              content: [{ type: 'text', text: 'old_string not found in file' }],
            },
          },
        },
        { seq: 10, time: 14, type: 'step/end', data: { turn: 2, step: 0 } },
        { seq: 11, time: 15, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
      )

      listeners.get('turn/end')?.({ session: liveSession })
      await new Promise(resolve => setTimeout(resolve, 90))

      const secondEpisodes = JSON.parse(fs.readFileSync(traceFile, 'utf8'))
      assert.equal(secondEpisodes.length, 2, 'Expected trace file to be overwritten with 2 episodes')
      assert.equal(secondEpisodes[0].signalType, 'edit_unread')
      assert.equal(secondEpisodes[1].signalType, 'edit_no_match')

      dispose()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
