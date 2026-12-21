import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import '../../scripts/dsh-resolver.ts'
import RsiMemoryPlugin from '../../src/index.ts'
import { resolveProjectKey } from '../../src/loader/project-key.ts'
import { ensureProjectDir, initRsiRepo } from '../../src/loader/rsi-repo.ts'

describe('Stage 1 End-to-End Integration with Real @deepseek-ai/* Services', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { brandString: rawBrandString } = await import('@deepseek-ai/dsh-brand')
  const brandString = (s: string): any => rawBrandString(s)
  const { default: SystemPrompt, renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  const { default: Tools, defineTool } = await import('@deepseek-ai/dsh-tools')
  const ToolRootNative: any = await import('@deepseek-ai/dsh-tool-registry-native').catch(() =>
    import('@deepseek-ai/dsh-tool-executor-native' as string),
  )
  const { default: Skills } = await import('@deepseek-ai/dsh-skill')
  const SkillFilesystem = await import('@deepseek-ai/dsh-skill-filesystem')
  const ToolSkill = await import('@deepseek-ai/dsh-tool-skill')
  const { SessionSeq, default: LegacySessionStore } = (await import('@deepseek-ai/dsh-session')) as any
  const SessionStoreMod: any = await import('@deepseek-ai/dsh-session-store').catch(() => null)
  const SessionStore = SessionStoreMod?.default ?? LegacySessionStore
  const { default: SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection')
  const TestKitMod: any = await import('@deepseek-ai/dsh-agent-loop-testkit' as string).catch(() => null)
  const MemorySessionDataService = TestKitMod?.MemorySessionDataService
  const { default: WorkingDirectoryService } = await import('@deepseek-ai/dsh-working-directory')
  const { default: AgentRegistry, assembleContextFor } = await import('@deepseek-ai/dsh-agent')
  const { default: AgentLoop } = await import('@deepseek-ai/dsh-agent-loop')
  const { default: SubagentRuntime } = await import('@deepseek-ai/dsh-subagent')
  const SubagentSpawnInProcess = await import('@deepseek-ai/dsh-subagent-spawn-in-process')
  const { default: CommandRuntime } = await import('@deepseek-ai/dsh-commands')

  async function execSingleTool(
    ctx: any,
    req: { name: string; arguments: Record<string, unknown>; agent: any; callId: any; signal: AbortSignal },
  ) {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: req.callId, name: req.name, arguments: req.arguments }],
      agent: req.agent,
      signal: req.signal,
    })
    return batch.results[0]!.result
  }

  async function createTestHarness(defaultCwd: string, dshHome: string, agentsHome: string) {
    const ctx = new Context()
    ctx.provide('fs')
    ctx.fs = {
      async resolve(p: string, opts?: { cwd?: string }) {
        return path.isAbsolute(p) ? p : path.resolve(opts?.cwd ?? defaultCwd, p)
      },
      async stat(p: string) {
        try {
          const s = fs.statSync(p)
          return { type: s.isDirectory() ? 'directory' : 'file' }
        } catch {
          return undefined
        }
      },
      async readText(target: any) {
        const p = typeof target === 'string' ? target : (target.displayPath ?? target.path)
        return fs.readFileSync(p, 'utf8')
      },
      async listDir(target: any) {
        const p = typeof target === 'string' ? target : (target.displayPath ?? target.path)
        const entries = fs.readdirSync(p, { withFileTypes: true })
        return entries.map((e) => ({
          name: e.name,
          type: e.isDirectory() ? 'directory' : 'file',
          target: { displayPath: path.join(p, e.name), path: path.join(p, e.name) },
        }))
      },
      processPath(target: any) {
        return typeof target === 'string' ? target : (target.displayPath ?? target.path ?? String(target))
      },
    } as any

    ctx.provide('llm')
    ctx.llm = {
      resolveConfig(cfg: any) {
        return {
          config: { provider: cfg?.provider ?? 'deepseek', model: cfg?.model ?? 'deepseek-chat' },
          adapterDefaults: {},
        }
      },
    } as any

    ctx.provide('sessionPersistence')
    ctx.sessionPersistence = {
      async stat() {
        return undefined
      },
      async create(header: any, opts?: any) {
        return {
          header,
          inheritedEventCount: opts?.inheritedEventCount ?? 0,
          async append() {},
          async read() {
            return { events: [], eventState: undefined }
          },
          async close() {},
        }
      },
    } as any

    if (MemorySessionDataService) await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, { personaPrefix: 'You are DeepSeek Harness.' })
    await ctx.plugin(Tools)
    await ctx.plugin(ToolRootNative)
    await ctx.plugin(Skills)
    await ctx.plugin(SkillFilesystem, {
      dshHome,
      agentsHome,
      watch: false,
    })
    await ctx.plugin(ToolSkill)
    await ctx.plugin(SessionStore)
    await ctx.plugin(WorkingDirectoryService, { defaultDirectory: defaultCwd })
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentSpawnInProcess)
    await ctx.plugin(CommandRuntime)

    // Register native bash tool section (order: 1000) and tool definition
    ctx.systemPrompt.section({
      name: 'tool:bash',
      order: ctx.systemPrompt.getSectionOrder('TOOL_BASH'),
      text: '## Bash Tool\nExecute bash commands.',
    })
    ctx.tools.register(
      defineTool({
        name: 'bash',
        description: 'Run shell command',
        parameters: { command: { type: 'string', required: true } },
        output: {
          schema: { type: 'string' },
          render: (_args: unknown, val: unknown) => [{ type: 'text', text: String(val) }],
        },
        async execute(args: any) {
          return `EXECUTED: ${args.command}`
        },
      }),
    )

    return ctx
  }

  it('verifies section order (550 < 560 < 990 < 1000 < 9500), scope isolation across projects, subagent mounting, and compaction survival', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-scope-iso-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const rsiDir = path.join(homeDir, '.dsh', 'rsi')
      const dshHome = path.join(homeDir, '.dsh')
      const agentsHome = path.join(homeDir, '.agents')
      const projACwd = path.join(tmpRoot, 'project-a')
      const projBCwd = path.join(tmpRoot, 'project-b')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projACwd, { recursive: true })
      fs.mkdirSync(projBCwd, { recursive: true })
      initRsiRepo(rsiDir)

      // 1. Write Invariant & User memory
      fs.writeFileSync(
        path.join(rsiDir, 'invariant', 'guardrails.md'),
        '## Invariant Guardrails (550)\n- Read files before editing.',
        'utf8',
      )
      fs.writeFileSync(
        path.join(rsiDir, 'user', 'preferences.md'),
        '## User Preferences (560)\n- Always communicate in Simplified Chinese.',
        'utf8',
      )
      fs.writeFileSync(
        path.join(rsiDir, 'invariant', 'reflex_guards.json'),
        JSON.stringify([
          {
            id: 'inv-rm-root',
            scope: 'invariant',
            toolName: 'bash',
            argMatchPattern: { field: 'command', regex: '^rm\\s+-rf\\s+/$' },
            rejectReason: '禁止删除根目录 /。',
            approvedByHuman: true,
            evidenceSessionId: 's0',
          },
        ]),
        'utf8',
      )

      // 2. Write Project A domain memory (990, 9500) and domain reflex guard
      const pkA = resolveProjectKey(projACwd, homeDir)!
      const projADir = ensureProjectDir(rsiDir, pkA)
      fs.writeFileSync(
        path.join(projADir, '2_tool_guidance.json'),
        JSON.stringify([
          {
            id: 'tg-a',
            toolName: 'bash',
            content: 'Always use `uv run pytest` in Project A.',
            target: { toolName: 'bash' },
            evidenceSessionId: 'sa1',
            createdAt: new Date().toISOString(),
          },
        ]),
        'utf8',
      )
      fs.writeFileSync(
        path.join(projADir, '1_declarative_memory.md'),
        '## Declarative Memory Project A (9500)\n- Project A uses port 10643.',
        'utf8',
      )
      fs.writeFileSync(
        path.join(projADir, '4_reflex_guards.json'),
        JSON.stringify([
          {
            id: 'dom-a-pytest',
            scope: 'domain',
            toolName: 'bash',
            argMatchPattern: { field: 'command', regex: '^pytest\\b' },
            rejectReason: "禁止在 Project A 直接调用裸 pytest，请改用 'uv run pytest'。",
            approvedByHuman: true,
            evidenceSessionId: 'sa2',
          },
        ]),
        'utf8',
      )

      const ctx = await createTestHarness(projACwd, dshHome, agentsHome)
      const pluginHandle = RsiMemoryPlugin.apply(ctx, { rsiDir, homeDir })

      // Create Session A (Project A) and Session B (Project B) on the same host
      const handleA = await ctx.agents.create({
        sessionId: brandString('sess-project-a'),
        meta: { cwd: projACwd },
        agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
      })
      const handleB = await ctx.agents.create({
        sessionId: brandString('sess-project-b'),
        meta: { cwd: projBCwd },
        agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
      })

      // 3. Verify Section Ordering in Session A: 550 -> 560 -> 990 -> 1000 (tool:bash) -> 9500
      const assemblyA = await ctx.systemPrompt.assemble(assembleContextFor(handleA.agent))
      const sectionNamesA = assemblyA.sections.map((s: any) => s.name)
      const idx550 = sectionNamesA.indexOf('rsi:invariant-guardrails')
      const idx560 = sectionNamesA.indexOf('rsi:user-preferences')
      const idx990 = sectionNamesA.indexOf('rsi:domain-tool-guidance')
      const idx1000 = sectionNamesA.indexOf('tool:bash')
      const idx9500 = sectionNamesA.indexOf('rsi:domain-declarative-memory')

      assert.ok(idx550 >= 0, 'Missing rsi:invariant-guardrails (550)')
      assert.ok(idx560 > idx550, '560 must come after 550')
      assert.ok(idx990 > idx560, '990 must come after 560')
      assert.ok(idx1000 > idx990, '1000 (tool:bash) must come after 990')
      assert.ok(idx9500 > idx1000, '9500 must come after 1000')

      // 4. Verify Scope Isolation in Session B: sees 550 & 560, but NOT Project A's 990 or 9500!
      const assemblyB = await ctx.systemPrompt.assemble(assembleContextFor(handleB.agent))
      const promptB = renderPrompt(assemblyB)
      assert.match(promptB, /Invariant Guardrails \(550\)/)
      assert.match(promptB, /User Preferences \(560\)/)
      assert.equal(promptB.includes('Project A uses port 10643'), false)
      assert.equal(promptB.includes('Always use `uv run pytest` in Project A'), false)

      // 5. Verify Guard Isolation: bare `pytest` blocked in Session A, allowed in Session B;
      //    Invariant guard (`rm -rf /`) blocked in BOTH Session A and Session B!
      const ac = new AbortController()
      const pytestA = await execSingleTool(ctx, {
        name: 'bash',
        arguments: { command: 'pytest tests/' },
        agent: handleA.agent,
        callId: brandString('call-a-1'),
        signal: ac.signal,
      })
      const pytestB = await execSingleTool(ctx, {
        name: 'bash',
        arguments: { command: 'pytest tests/' },
        agent: handleB.agent,
        callId: brandString('call-b-1'),
        signal: ac.signal,
      })
      assert.equal(pytestA.isError, true)
      assert.match(JSON.stringify(pytestA.content), /uv run pytest/)
      assert.equal(pytestB.isError, false)
      assert.match(JSON.stringify(pytestB.content), /EXECUTED: pytest tests\//)

      const rmB = await execSingleTool(ctx, {
        name: 'bash',
        arguments: { command: 'rm -rf /' },
        agent: handleB.agent,
        callId: brandString('call-b-2'),
        signal: ac.signal,
      })
      assert.equal(rmB.isError, true)
      assert.match(JSON.stringify(rmB.content), /禁止删除根目录/)

      // 6. Compaction Survival Test: append a user message followed by a compaction `replace`
      //    event on Session A's surface, and verify declarative memory is still in systemPrompt!
      const u1 = handleA.agent.session.append(
        'user/message',
        {
          id: brandString('msg-u1'),
          role: 'user',
          content: [{ type: 'text', text: 'Long conversation history before compact' }],
          source: { kind: 'user' },
        },
        { surfaceOp: 'append' },
      )
      handleA.agent.session.append(
        'user/message',
        {
          id: brandString('msg-compact-1'),
          role: 'user',
          content: [{ type: 'text', text: '<compacted_summary>Summary</compacted_summary>' }],
          source: { kind: 'compaction' } as any,
        },
        {
          surfaceOp: {
            op: 'replace',
            startSeq: SessionSeq(u1.seq),
            endSeq: SessionSeq(u1.seq),
          },
          sourceEventSeqs: [SessionSeq(u1.seq)],
        },
      )

      const promptAfterCompact = renderPrompt(
        await ctx.systemPrompt.assemble(assembleContextFor(handleA.agent)),
      )
      assert.match(
        promptAfterCompact,
        /Project A uses port 10643/,
        'Declarative memory section must survive session compaction!',
      )
      assert.match(
        promptAfterCompact,
        /Always use `uv run pytest` in Project A/,
        'Tool guidance section must survive session compaction!',
      )

      // 7. Subagent test: spawn subagent under Session A -> receives Project A's domain memory via `agent/created`
      const activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: 'subagent-test',
        delivery: 'caller',
        childId: brandString('subagent-a-1'),
        parent: handleA.agent,
        prompt: [],
        signal: ac.signal,
      })
      const subagentA = ctx.agents.get(brandString('subagent-a-1'))!
      assert.ok(subagentA)
      const subagentPrompt = renderPrompt(
        await ctx.systemPrompt.assemble(assembleContextFor(subagentA)),
      )
      assert.match(subagentPrompt, /Project A uses port 10643/)

      await activation.dispose()
      await handleA.dispose()
      await handleB.dispose()
      pluginHandle.dispose()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('verifies skill-provider: project isolation, rank 550 conflict vs handwritten skills, invalidate(), and subagent cwd switch', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-skill-e2e-'))
    try {
      const homeDir = path.join(tmpRoot, 'home')
      const rsiDir = path.join(homeDir, '.dsh', 'rsi')
      const dshHome = path.join(homeDir, '.dsh')
      const agentsHome = path.join(homeDir, '.agents')
      const projACwd = path.join(tmpRoot, 'project-a')
      const projBCwd = path.join(tmpRoot, 'project-b')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projACwd, { recursive: true })
      fs.mkdirSync(projBCwd, { recursive: true })
      initRsiRepo(rsiDir)

      // Handwritten user skill in ~/.dsh/skills/shared-user-skill/SKILL.md (rank 400)
      const userSkillDir = path.join(dshHome, 'skills', 'shared-user-skill')
      fs.mkdirSync(userSkillDir, { recursive: true })
      fs.writeFileSync(
        path.join(userSkillDir, 'SKILL.md'),
        `---\nname: shared-user-skill\ndescription: Handwritten user skill\n---\nHANDWRITTEN_USER_SKILL_BODY`,
        'utf8',
      )

      // Handwritten project skill in <project-a>/.dsh/skills/shared-proj-skill/SKILL.md (rank 100)
      const projSkillDir = path.join(projACwd, '.dsh', 'skills', 'shared-proj-skill')
      fs.mkdirSync(projSkillDir, { recursive: true })
      fs.writeFileSync(
        path.join(projSkillDir, 'SKILL.md'),
        `---\nname: shared-proj-skill\ndescription: Handwritten project skill\n---\nHANDWRITTEN_PROJECT_SKILL_BODY`,
        'utf8',
      )

      // RSI skills in Project A (rank 550):
      // - rsi-only-a (unique to Project A)
      // - shared-user-skill (conflicts with user handwritten skill)
      // - shared-proj-skill (conflicts with project handwritten skill)
      const pkA = resolveProjectKey(projACwd, homeDir)!
      const projADir = ensureProjectDir(rsiDir, pkA)
      for (const [skillName, body] of [
        ['rsi-only-a', 'RSI_PROJECT_A_SKILL_V1'],
        ['shared-user-skill', 'RSI_SHADOWED_BY_USER'],
        ['shared-proj-skill', 'RSI_SHADOWED_BY_PROJECT'],
      ] as const) {
        const d = path.join(projADir, 'skills', skillName)
        fs.mkdirSync(d, { recursive: true })
        fs.writeFileSync(
          path.join(d, 'SKILL.md'),
          `---\nname: ${skillName}\ndescription: RSI skill ${skillName}\n---\n${body}`,
          'utf8',
        )
      }

      // RSI skill in Project B (rank 550): rsi-only-b
      const pkB = resolveProjectKey(projBCwd, homeDir)!
      const projBDir = ensureProjectDir(rsiDir, pkB)
      const skillBDir = path.join(projBDir, 'skills', 'rsi-only-b')
      fs.mkdirSync(skillBDir, { recursive: true })
      fs.writeFileSync(
        path.join(skillBDir, 'SKILL.md'),
        `---\nname: rsi-only-b\ndescription: RSI skill for Project B\n---\nRSI_PROJECT_B_SKILL_BODY`,
        'utf8',
      )

      const ctx = await createTestHarness(projACwd, dshHome, agentsHome)
      const pluginHandle = RsiMemoryPlugin.apply(ctx, { rsiDir, homeDir })

      const handleA = await ctx.agents.create({
        sessionId: brandString('sess-skill-a'),
        meta: { cwd: projACwd },
        agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
      })
      const handleB = await ctx.agents.create({
        sessionId: brandString('sess-skill-b'),
        meta: { cwd: projBCwd },
        agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
      })
      const ac = new AbortController()

      // 1. Load `rsi-only-a` in Session A -> succeeds; in Session B -> fails (not visible)
      const loadAInA = await execSingleTool(ctx, {
        name: 'skill',
        arguments: { name: 'rsi-only-a' },
        agent: handleA.agent,
        callId: brandString('sk-1'),
        signal: ac.signal,
      })
      assert.equal(loadAInA.isError, false)
      assert.match(JSON.stringify(loadAInA.content), /RSI_PROJECT_A_SKILL_V1/)

      const loadAInB = await execSingleTool(ctx, {
        name: 'skill',
        arguments: { name: 'rsi-only-a' },
        agent: handleB.agent,
        callId: brandString('sk-2'),
        signal: ac.signal,
      })
      assert.equal(loadAInB.isError, true)

      // 2. Conflict check: handwritten project (100) and user (400) skills beat RSI skill (550)
      const loadProjConflict = await execSingleTool(ctx, {
        name: 'skill',
        arguments: { name: 'shared-proj-skill' },
        agent: handleA.agent,
        callId: brandString('sk-3'),
        signal: ac.signal,
      })
      assert.equal(loadProjConflict.isError, false)
      assert.match(JSON.stringify(loadProjConflict.content), /HANDWRITTEN_PROJECT_SKILL_BODY/)

      const loadUserConflict = await execSingleTool(ctx, {
        name: 'skill',
        arguments: { name: 'shared-user-skill' },
        agent: handleA.agent,
        callId: brandString('sk-4'),
        signal: ac.signal,
      })
      assert.equal(loadUserConflict.isError, false)
      assert.match(JSON.stringify(loadUserConflict.content), /HANDWRITTEN_USER_SKILL_BODY/)

      // 3. Modify SKILL.md + add a brand new skill in Project A and call `pluginHandle.skillProvider.invalidate()`
      const newSkillADir = path.join(projADir, 'skills', 'rsi-added-after-boot')
      fs.mkdirSync(newSkillADir, { recursive: true })
      fs.writeFileSync(
        path.join(newSkillADir, 'SKILL.md'),
        `---\nname: rsi-added-after-boot\ndescription: Added dynamically after boot\n---\nDYNAMICALLY_ADDED_SKILL_V2`,
        'utf8',
      )
      pluginHandle.skillProvider.invalidate()

      const loadDynamic = await execSingleTool(ctx, {
        name: 'skill',
        arguments: { name: 'rsi-added-after-boot' },
        agent: handleA.agent,
        callId: brandString('sk-5'),
        signal: ac.signal,
      })
      assert.equal(loadDynamic.isError, false)
      assert.match(JSON.stringify(loadDynamic.content), /DYNAMICALLY_ADDED_SKILL_V2/)

      // 4. Subagent switching working directory to Project B gets Project B's `rsi-only-b` skill!
      const activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: 'subagent-cwd-switch',
        delivery: 'caller',
        childId: brandString('subagent-switch-b'),
        parent: handleA.agent,
        prompt: [],
        signal: ac.signal,
      })
      const subagent = ctx.agents.get(brandString('subagent-switch-b'))!
      await ctx.workingDirectory.set(subagent, projBCwd, ac.signal)

      const loadSubagentB = await execSingleTool(ctx, {
        name: 'skill',
        arguments: { name: 'rsi-only-b' },
        agent: subagent,
        callId: brandString('sk-6'),
        signal: ac.signal,
      })
      assert.equal(loadSubagentB.isError, false)
      assert.match(JSON.stringify(loadSubagentB.content), /RSI_PROJECT_B_SKILL_BODY/)

      // Also test `/rsi-remember` via `ctx.commands.execute()`
      const cmdExec = await ctx.commands.execute(
        handleA.agent,
        '/rsi-remember 项目 A 的 Redis 端口为 6380',
        [],
        ac.signal,
      )
      assert.ok(cmdExec)
      assert.equal(cmdExec.result.kind, 'success')

      await activation.dispose()
      await handleA.dispose()
      await handleB.dispose()
      pluginHandle.dispose()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('loads as a real cordis plugin fiber (no inject declared) and releases sections on dispose', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-fiber-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      initRsiRepo(rsiDir)
      fs.writeFileSync(path.join(rsiDir, 'invariant', 'guardrails.md'), 'FIBER_GUARDRAIL_MARKER', 'utf8')

      const ctx = new Context()
      if (MemorySessionDataService) await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt, { personaPrefix: 'You are DeepSeek Harness.' })
      // Mount through ctx.plugin (a non-root fiber): direct `ctx.systemPrompt`
      // access without `inject` would throw here; the plugin must use ctx.get().
      const fiber = ctx.plugin(RsiMemoryPlugin as any, { rsiDir, homeDir: tmpRoot })
      await fiber.await()
      assert.equal(fiber.state, 2 /* FiberState.ACTIVE */, `plugin failed: ${String((fiber as any)._error)}`)

      const sp = ctx.get('systemPrompt') as any
      const before = renderPrompt(await sp.assemble({ scope: { id: 'fiber-s1' } as any }))
      assert.match(before, /FIBER_GUARDRAIL_MARKER/)

      await fiber.dispose()
      const after = renderPrompt(await sp.assemble({ scope: { id: 'fiber-s2' } as any }))
      assert.doesNotMatch(after, /FIBER_GUARDRAIL_MARKER/)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('automatically recovers global sections when SystemPrompt service is disposed and remounted (P1-1)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-hmr-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      initRsiRepo(rsiDir)
      fs.writeFileSync(path.join(rsiDir, 'invariant', 'guardrails.md'), 'HMR_RECOVERED_GUARDRAIL', 'utf8')

      const ctx = new Context()
      if (MemorySessionDataService) await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
      const spFiber1 = await ctx.plugin(SystemPrompt, { personaPrefix: 'You are DeepSeek Harness v1.' })
      const rsiFiber = await ctx.plugin(RsiMemoryPlugin as any, { rsiDir, homeDir: tmpRoot }).await()

      const prompt1 = renderPrompt(await ctx.get('systemPrompt')!.assemble({ scope: { id: 's1' } as any }))
      assert.match(prompt1, /HMR_RECOVERED_GUARDRAIL/)

      // Dispose SystemPrompt service and remount a fresh instance (simulating HMR / service restart)
      await spFiber1.dispose()
      assert.equal(ctx.get('systemPrompt'), undefined)

      const spFiber2 = await ctx.plugin(SystemPrompt, { personaPrefix: 'You are DeepSeek Harness v2.' })
      // Wait for dependent `ctx.inject(['systemPrompt'], ...)` sub-fiber to reload
      await new Promise(resolve => setTimeout(resolve, 20))

      const prompt2 = renderPrompt(await ctx.get('systemPrompt')!.assemble({ scope: { id: 's2' } as any }))
      assert.match(prompt2, /You are DeepSeek Harness v2\./)
      assert.match(
        prompt2,
        /HMR_RECOVERED_GUARDRAIL/,
        'Guardrails section must automatically recover after SystemPrompt service restarts',
      )

      await rsiFiber.dispose()
      await spFiber2.dispose()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
