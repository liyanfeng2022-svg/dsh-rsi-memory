/**
 * Loader & Scope Verification Experiments for `@deepseek-ai/dsh-rsi-memory`.
 *
 * Run with:
 *   node --experimental-transform-types --import ./experiments/dsh-resolver.ts ./experiments/loader-experiment.ts
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { loadOverlayPatches, mountRootInclude } from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createScope, scopeChainOf, scopeOf, type Scope, type ScopeKey } from '@deepseek-ai/dsh-scope'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import Skills from '@deepseek-ai/dsh-skill'
import * as SkillFilesystem from '@deepseek-ai/dsh-skill-filesystem'
import * as ToolSkill from '@deepseek-ai/dsh-tool-skill'
import AgentRegistry, { assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawnInProcess from '@deepseek-ai/dsh-subagent-spawn-in-process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

async function mintAgentScope(
  ctx: Context,
  name: string,
  inject: string[] = ['systemPrompt', 'tools'],
): Promise<{ scope: Scope; key: ScopeKey }> {
  let scope!: Scope
  await ctx.plugin(
    Object.assign(
      (inner: Context) => {
        scope = createScope(inner, { name })
      },
      { inject },
    ),
  )
  return { scope, key: scopeOf(scope.ctx)! }
}

async function runExperiment1() {
  console.log('================================================================')
  console.log('EXPERIMENT 1: Session / Agent Scope Isolation (section & guard)')
  console.log('================================================================')

  const ctx = new Context()
  await ctx.plugin(SystemPrompt, { personaPrefix: 'You are DeepSeek Harness.' })
  await ctx.plugin(Tools)

  ctx.tools.register(
    defineTool({
      name: 'bash',
      description: 'Run shell command',
      parameters: {
        command: { type: 'string', required: true },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, val) => [{ type: 'text', text: String(val) }],
      },
      async execute(args) {
        return `EXECUTED: ${args.command}`
      },
    }),
  )

  const agentA = await mintAgentScope(ctx, 'session-project-A', ['systemPrompt', 'tools'])
  const agentB = await mintAgentScope(ctx, 'session-project-B', ['systemPrompt', 'tools'])

  agentA.scope.ctx.systemPrompt.section({
    name: 'rsi:project-memory',
    order: 9500,
    text: '## Learned Project Preferences (Project A)\n- Always use `uv run pytest` instead of bare `pytest`.',
  })

  agentA.scope.ctx.tools.guard(exec => {
    if (exec.name === 'bash' && /^pytest\b/.test(String((exec.arguments as any)?.command ?? ''))) {
      return '[RSI Guard L2] Bare pytest blocked in Project A; use `uv run pytest`.'
    }
    return undefined
  })

  const promptA = renderPrompt(await ctx.systemPrompt.assemble({ scope: agentA.key }))
  const promptB = renderPrompt(await ctx.systemPrompt.assemble({ scope: agentB.key }))

  console.log('\n--- [1a] systemPrompt.assemble({ scope: agentA }) ---')
  console.log(promptA)
  console.log('\n--- [1b] systemPrompt.assemble({ scope: agentB }) ---')
  console.log(promptB)

  const ac = new AbortController()
  const resA = await ctx.tools.execute({
    name: 'bash',
    arguments: { command: 'pytest tests/a.py' },
    agent: agentA.key as any,
    callId: brandString('c1') as any,
    signal: ac.signal,
  })
  const resB = await ctx.tools.execute({
    name: 'bash',
    arguments: { command: 'pytest tests/a.py' },
    agent: agentB.key as any,
    callId: brandString('c2') as any,
    signal: ac.signal,
  })

  console.log('\n--- [1c] tools.execute({ name: "bash", arguments: { command: "pytest tests/a.py" } }) ---')
  console.log('Agent A (Project A):', JSON.stringify({ isError: resA.isError, content: resA.content }))
  console.log('Agent B (Project B):', JSON.stringify({ isError: resB.isError, content: resB.content }))
}

async function runExperiment2() {
  console.log('\n================================================================')
  console.log('EXPERIMENT 2: Skill Registration & Precedence vs User/Project Skills')
  console.log('================================================================')

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rsi-exp2-'))
  try {
    const dshHome = path.join(tmpRoot, 'user-dsh-home')
    const agentsHome = path.join(tmpRoot, 'user-agents-home')
    const projectACwd = path.join(tmpRoot, 'project-a')

    // User-authored skill at ~/.dsh/skills/user-conflict-skill/SKILL.md (rank 400)
    const userSkillDir = path.join(dshHome, 'skills', 'user-conflict-skill')
    fs.mkdirSync(userSkillDir, { recursive: true })
    fs.writeFileSync(
      path.join(userSkillDir, 'SKILL.md'),
      `---\nname: user-conflict-skill\ndescription: User hand-written skill in ~/.dsh/skills\n---\nUSER_HANDWRITTEN_BODY_FROM_DSH_HOME`,
    )

    // Project-authored skill at <project-a>/.dsh/skills/proj-conflict-skill/SKILL.md (rank 100)
    const projSkillDir = path.join(projectACwd, '.dsh', 'skills', 'proj-conflict-skill')
    fs.mkdirSync(projSkillDir, { recursive: true })
    fs.writeFileSync(
      path.join(projSkillDir, 'SKILL.md'),
      `---\nname: proj-conflict-skill\ndescription: Project hand-written skill in .dsh/skills\n---\nPROJECT_HANDWRITTEN_BODY_FROM_DOT_DSH`,
    )

    const ctx = new Context()
    ctx.provide('agents')
    ctx.provide('workingDirectory')
    ctx.agents = {} as any
    ctx.workingDirectory = {
      async ensure() {
        return projectACwd
      },
    } as any
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await ctx.plugin(Skills)
    await ctx.plugin(SkillFilesystem, {
      dshHome,
      agentsHome,
      watch: false,
    })
    await ctx.plugin(ToolSkill)

    const agentA = await mintAgentScope(ctx, 'session-project-A', ['tools', 'skills'])
    const ac = new AbortController()

    const dispProvider = ctx.skills.registerProvider(() => ({
      name: 'rsi-memory',
      async list(options) {
        if (options.cwd !== projectACwd) return { candidates: [], complete: true }
        return {
          complete: true,
          candidates: [
            {
              name: 'proj-conflict-skill',
              description: 'RSI provider version',
              invocation: { modelInvocable: true, userInvocable: true },
              source: 'custom',
              provider: 'rsi-memory',
              rank: 550,
              locator: 'proj-conflict-skill',
            },
            {
              name: 'user-conflict-skill',
              description: 'RSI provider version',
              invocation: { modelInvocable: true, userInvocable: true },
              source: 'custom',
              provider: 'rsi-memory',
              rank: 550,
              locator: 'user-conflict-skill',
            },
            {
              name: 'rsi-only-provider-skill',
              description: 'RSI provider unique skill',
              invocation: { modelInvocable: true, userInvocable: true },
              source: 'custom',
              provider: 'rsi-memory',
              rank: 550,
              locator: 'rsi-only-provider-skill',
            },
          ],
        }
      },
      async get(candidate) {
        return {
          name: candidate.name,
          description: candidate.description,
          invocation: candidate.invocation,
          source: candidate.source,
          provider: 'rsi-memory',
          content: `RSI_PROVIDER_RANK_550_BODY_FOR_${candidate.name}`,
        }
      },
    }))

    const loadedProvVsProj = await ctx.tools.execute({
      name: 'skill',
      arguments: { name: 'proj-conflict-skill' },
      agent: agentA.key as any,
      callId: brandString('s6') as any,
      signal: ac.signal,
    })
    const loadedProvVsUser = await ctx.tools.execute({
      name: 'skill',
      arguments: { name: 'user-conflict-skill' },
      agent: agentA.key as any,
      callId: brandString('s7') as any,
      signal: ac.signal,
    })
    const loadedProvOnly = await ctx.tools.execute({
      name: 'skill',
      arguments: { name: 'rsi-only-provider-skill' },
      agent: agentA.key as any,
      callId: brandString('s8') as any,
      signal: ac.signal,
    })

    console.log('\n--- [2] Global `ctx.skills.registerProvider()` with `rank: 550` + `options.cwd` filter ---')
    console.log('vs Project skill (.dsh/skills, rank 100):', JSON.stringify(loadedProvVsProj.content))
    console.log('vs User skill (~/.dsh/skills, rank 400):', JSON.stringify(loadedProvVsUser.content))
    console.log('Unique RSI skill (rank 550):', JSON.stringify(loadedProvOnly.content))
    dispProvider()
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

async function runExperiment3() {
  console.log('\n================================================================')
  console.log('EXPERIMENT 3: Local Plugin Mount via cordis.patch.yml')
  console.log('================================================================')

  const tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rsi-exp3-'))
  const prevRsiDir = process.env.DSH_RSI_DIR
  process.env.DSH_RSI_DIR = path.join(tmpConfigDir, 'rsi')
  try {
    const baseConfigPath = path.join(tmpConfigDir, 'cordis.yml')
    fs.writeFileSync(
      baseConfigPath,
      `- id: system-prompt\n  name: '@deepseek-ai/dsh-system-prompt'\n`,
    )

    const patchPath = path.join(repoRoot, 'cordis.patch.yml')
    const patches = loadOverlayPatches('dsh', patchPath)
    console.log('\n--- [3a] Parsed & anchored patches from cordis.patch.yml ---')
    console.log(JSON.stringify(patches, null, 2))

    const ctx = new Context()
    await ctx.plugin(Loader)

    const mountedEvents: unknown[] = []
    ctx.on('rsi-memory/mounted' as any, (payload: unknown) => {
      mountedEvents.push(payload)
    })

    await mountRootInclude(ctx, baseConfigPath, patches)
    await ctx.loader.await()

    const entries = [...ctx.loader.entries()].map(e => ({
      id: e.id,
      name: e.options?.name,
      active: Boolean(e.fiber?.uid),
      state: e.fiber?.state,
      error: (e.fiber as any)?._error ? String((e.fiber as any)._error?.stack ?? (e.fiber as any)._error).split('\n').slice(0, 4).join(' | ') : undefined,
    }))
    console.log('\n--- [3b] Mounted Loader Entries & Emitted Events ---')
    console.log('Loader entries:', JSON.stringify(entries, null, 2))
    console.log('Mounted events received:', JSON.stringify(mountedEvents))

    // [3c] The mounted plugin must actually contribute its invariant section.
    const guardrailsPath = path.join(process.env.DSH_RSI_DIR!, 'invariant', 'guardrails.md')
    fs.mkdirSync(path.dirname(guardrailsPath), { recursive: true })
    fs.writeFileSync(guardrailsPath, '## RSI Invariant\n- EXP3_GUARDRAIL_MARKER\n', 'utf8')
    const sp = ctx.get('systemPrompt') as any
    const promptMounted = sp ? renderPrompt(await sp.assemble({ scope: { id: 'exp3-session' } as any })) : ''
    console.log('\n--- [3c] systemPrompt contains invariant section via patch mount ---')
    console.log('Has EXP3_GUARDRAIL_MARKER:', promptMounted.includes('EXP3_GUARDRAIL_MARKER'))

    // [3d] Unloading the plugin entry must release its section (ctx.effect wiring).
    const rsiEntry = [...ctx.loader.entries()].find(e => e.id === 'include:rsi-memory')
    await rsiEntry?.fiber?.dispose()
    const promptAfter = sp ? renderPrompt(await sp.assemble({ scope: { id: 'exp3-session-2' } as any })) : ''
    console.log('After plugin dispose, has EXP3_GUARDRAIL_MARKER:', promptAfter.includes('EXP3_GUARDRAIL_MARKER'))
  } finally {
    if (prevRsiDir === undefined) delete process.env.DSH_RSI_DIR
    else process.env.DSH_RSI_DIR = prevRsiDir
    fs.rmSync(tmpConfigDir, { recursive: true, force: true })
  }
}

async function runExperiment4() {
  console.log('\n================================================================')
  console.log('EXPERIMENT 4: Real AgentLoop `agent/created` Hook & Subagent Scope Inheritance')
  console.log('================================================================')

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rsi-exp4-'))
  try {
    const projectACwd = path.join(tmpRoot, 'project-a')
    const projectBCwd = path.join(tmpRoot, 'project-b')
    fs.mkdirSync(projectACwd, { recursive: true })
    fs.mkdirSync(projectBCwd, { recursive: true })

    const ctx = new Context()
    // Minimal fs & llm stubs required by WorkingDirectoryService and AgentLoop
    ctx.provide('fs')
    ctx.fs = {
      async resolve(p: string, opts?: { cwd?: string }) {
        return path.isAbsolute(p) ? p : path.resolve(opts?.cwd ?? process.cwd(), p)
      },
      async stat(p: string) {
        try {
          const s = fs.statSync(p)
          return { type: s.isDirectory() ? 'directory' : 'file' }
        } catch {
          return undefined
        }
      },
      processPath(p: string) {
        return p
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
      async *stream() {
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Subagent done.' }],
            stopReason: 'stop',
          },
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

    await ctx.plugin(SystemPrompt, { personaPrefix: 'You are DeepSeek Harness.' })
    await ctx.plugin(Tools)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(WorkingDirectoryService, { defaultDirectory: projectACwd })
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentSpawnInProcess)

    ctx.tools.register(
      defineTool({
        name: 'bash',
        description: 'Run shell command',
        parameters: { command: { type: 'string', required: true } },
        output: {
          schema: { type: 'string' },
          render: (_args, val) => [{ type: 'text', text: String(val) }],
        },
        async execute(args) {
          return `EXECUTED: ${args.command}`
        },
      }),
    )

    const lifecycleLog: string[] = []

    // Global plugin listener: mount project-specific section & guard on `agent.ctx` inside `agent/created`
    ctx.on('agent/created', async ({ agent, source, signal }) => {
      const cwd = await ctx.workingDirectory.ensure(agent, signal)
      const projLabel = path.basename(cwd)
      lifecycleLog.push(`agent/created: id=${agent.id}, source=${source}, cwd=${projLabel}, origin=${agent.session.header.origin ?? 'root'}`)

      agent.ctx.systemPrompt.section({
        name: 'rsi:declarative-memory',
        order: 9500,
        text: `## Declarative Memory (${projLabel})\n- Project directory is ${projLabel}`,
      })
      agent.ctx.tools.guard(exec => {
        if (exec.name === 'bash' && String((exec.arguments as any)?.command ?? '').includes(`forbidden-in-${projLabel}`)) {
          return `[RSI Guard] Command blocked in ${projLabel}`
        }
        return undefined
      })
    })

    ctx.on('agent/disposed', ({ agent }) => {
      lifecycleLog.push(`agent/disposed: id=${agent.id}`)
    })

    // 4a. Create Root Agent A (project-a) and Root Agent B (project-b)
    const handleA = await ctx.agents.create({
      sessionId: brandString<SessionId>('root-agent-a'),
      meta: { cwd: projectACwd },
    })
    const handleB = await ctx.agents.create({
      sessionId: brandString<SessionId>('root-agent-b'),
      meta: { cwd: projectBCwd },
    })

    // Register a parent-only section directly on handleA.agent.ctx (NOT via agent/created)
    // to test whether a subagent's scopeChainOf(child) inherits parentAgent.ctx registrations!
    handleA.agent.ctx.systemPrompt.section({
      name: 'test:parent-only-section',
      order: 9600,
      text: 'PARENT_ONLY_DIRECT_SECTION_ON_ROOT_A',
    })

    // 4b. Spawn an in-process subagent under Root Agent A
    // Note: we don't send a user message so the LLM loop stays idle while we inspect the published child Agent.
    let childAgentRef: Agent | undefined
    ctx.on('subagent/start', info => {
      childAgentRef = ctx.agents.get(info.id)
    })

    const activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'test-subagent',
      delivery: 'caller',
      childId: brandString<SessionId>('subagent-of-a'),
      request: {
        parent: handleA.agent,
        prompt: [],
      },
      signal: new AbortController().signal,
    })
    const childAgent = childAgentRef ?? ctx.agents.get(brandString<SessionId>('subagent-of-a'))!

    console.log('\n--- [4a] Lifecycle Events Observed ---')
    console.log(lifecycleLog.join('\n'))

    console.log('\n--- [4b] Scope Chain Check (Does subagent inherit parentAgent scope?) ---')
    const chainA = scopeChainOf(handleA.agent).map(k => (k as any)?.id ?? 'preset/other')
    const chainChild = scopeChainOf(childAgent).map(k => (k as any)?.id ?? 'preset/other')
    console.log('scopeChainOf(rootAgentA):', JSON.stringify(chainA))
    console.log('scopeChainOf(childAgent):', JSON.stringify(chainChild))
    console.log('Does childAgent scopeChain include rootAgentA?', scopeChainOf(childAgent).includes(handleA.agent))

    const promptRootA = renderPrompt(await ctx.systemPrompt.assemble(assembleContextFor(handleA.agent)))
    const promptRootB = renderPrompt(await ctx.systemPrompt.assemble(assembleContextFor(handleB.agent)))
    const promptChild = renderPrompt(await ctx.systemPrompt.assemble(assembleContextFor(childAgent)))

    console.log('\n--- [4c] Prompt Assembly Comparison ---')
    console.log('Root A has "Declarative Memory (project-a)":', promptRootA.includes('Declarative Memory (project-a)'))
    console.log('Root A has "PARENT_ONLY_DIRECT_SECTION_ON_ROOT_A":', promptRootA.includes('PARENT_ONLY_DIRECT_SECTION_ON_ROOT_A'))
    console.log('Root B has "Declarative Memory (project-b)":', promptRootB.includes('Declarative Memory (project-b)'))
    console.log('Root B has "Declarative Memory (project-a)":', promptRootB.includes('Declarative Memory (project-a)'))
    console.log('Child of A has "PARENT_ONLY_DIRECT_SECTION_ON_ROOT_A" (via scope inheritance):', promptChild.includes('PARENT_ONLY_DIRECT_SECTION_ON_ROOT_A'))
    console.log('Child of A has "Declarative Memory (project-a)" (via its own `agent/created` event):', promptChild.includes('Declarative Memory (project-a)'))

    // 4d. Disposal check
    await activation.dispose()
    await handleA.dispose()
    await handleB.dispose()

    console.log('\n--- [4d] After Disposal ---')
    console.log(lifecycleLog.slice(-3).join('\n'))
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

await runExperiment1()
await runExperiment2()
await runExperiment3()
await runExperiment4()
