/** Procedures inside the plugin: background cycle, skill catalogue, commands and switches. */
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { handleForgetCommand, handleMemoryCommand } from '../src/commands/memory.ts'
import { mountAutoEvolution, type AutoEvolutionOptions } from '../src/evolution/auto.ts'
import { LlmUnavailableError } from '../src/evolution/llm-client.ts'
import { PROCEDURE_SYSTEM } from '../src/evolution/procedure-extract.ts'
import { HABIT_SYSTEM } from '../src/evolution/session-extract.ts'
import { apply } from '../src/index.ts'
import { initRsiRepo } from '../src/loader/rsi-repo.ts'
import { createRsiSkillProvider } from '../src/loader/skill-provider.ts'

type Turn = { user: string } | { run: string; out?: string; exit?: number } | { skill: string }

const NAME = 'rsi-how-build-package'
const FIRST: Turn[] = [
  { user: '出一个安装包' },
  { run: 'python tools/package.py', out: 'error: missing snapshot', exit: 2 },
  { run: 'python tools/snapshot.py' },
  { run: 'python tools/package.py --snap' },
  { run: 'python tools/verify.py', out: 'package OK' },
]
const ANSWER = [{
  name: 'build-package', goal: '打包安装包', when: '要出安装包时',
  steps: [{ do: '生成快照', command: 'python tools/snapshot.py' }, { do: '打包', command: 'python tools/package.py --snap' }],
  checks: [{ do: '检查', command: 'python tools/verify.py', expect: 'package OK' }],
}]
const BROKEN: Turn[] = [{ user: '再出一个' }, { skill: NAME }, { run: 'python tools/snapshot.py' }, { run: 'python tools/package.py --snap', out: 'error: unknown option', exit: 2 }]

class Env {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-proc-flow-')))
  rsiDir = path.join(this.root, 'rsi')
  sessionsRoot = path.join(this.root, 'sessions')
  cwd = path.join(this.root, 'proj')
  options = { rsiDir: this.rsiDir, homeDir: this.root }
  answer: () => string = () => JSON.stringify(ANSWER)
  habits: () => string = () => '[]'
  asked = 0
  private count = 0

  constructor() {
    fs.mkdirSync(path.join(this.cwd, '.git'), { recursive: true })
    fs.mkdirSync(this.sessionsRoot, { recursive: true })
    initRsiRepo(this.rsiDir)
  }

  write(id: string, turns: Turn[]): void {
    const createdAt = Date.now() - 600_000 + this.count++ * 60_000
    const header = { type: 'session', version: 4, id, createdAt, cwd: this.cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
    const events = turns.flatMap((t, i): object[] => {
      if ('user' in t) return [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: t.user }] } }]
      const [name, args, text] = 'run' in t ? ['bash', { command: t.run }, `${t.out ?? 'done'}${t.exit ? `\n[exit code: ${t.exit}]` : ''}`] : ['skill', { name: t.skill }, 'loaded']
      return [
        { type: 'tool/call', data: { callId: `c${i}`, name, arguments: JSON.stringify(args) } },
        { type: 'tool/result', data: { message: { toolCallId: `c${i}`, isError: false, content: [{ type: 'text', text }] } } },
      ]
    })
    const dir = path.join(this.sessionsRoot, 'proj', id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), [header, ...events.map((e, i) => ({ ...e, seq: i + 1, time: createdAt + i }))].map(l => `${JSON.stringify(l)}\n`).join(''))
  }

  async cycle(options: Partial<AutoEvolutionOptions> = {}): Promise<void> {
    const auto = mountAutoEvolution({}, {
      ...this.options, sessionsRoot: this.sessionsRoot, startupDelayMs: 1e8, cycleIntervalMs: 1e8, procedures: { enabled: true },
      llmClient: {
        complete: async system => {
          if (system === PROCEDURE_SYSTEM) return this.asked++, this.answer()
          return system === HABIT_SYSTEM ? this.habits() : JSON.stringify({ patches: [], decision: 'approve', reasons: [], comment: '' })
        },
      },
      ...options,
    })
    try {
      await auto.scanHistory()
      await auto.runCycle()
    } finally {
      auto.dispose()
    }
  }

  async catalog() {
    return (await createRsiSkillProvider(this.options).list({ cwd: this.cwd })).candidates
  }

  invocation(rawInput = ''): any {
    return { agent: { session: { header: { cwd: this.cwd } } }, rawInput }
  }
}

const test = (name: string, fn: (env: Env) => Promise<void>) =>
  it(name, async () => {
    const env = new Env()
    try {
      await env.cycle() // only sessions after this one are read with the model
      await fn(env)
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true })
    }
  })

describe('procedures in the background cycle', () => {
  test('a finished session leaves a skill, and the session after it a warning', async env => {
    env.write('s1', FIRST)
    await env.cycle()
    assert.deepEqual((await env.catalog()).map(c => c.name), [NAME])
    env.answer = () => '[]'
    env.write('s2', BROKEN)
    await env.cycle()
    assert.match((await env.catalog())[0]!.description, /第 2 步失败/)
    await env.cycle()
    assert.equal(env.asked, 2, 'nothing new, nothing asked')
  })

  test('it is off unless asked for', async env => {
    env.write('s1', FIRST)
    await env.cycle({ procedures: undefined })
    assert.deepEqual([env.asked, (await env.catalog()).length], [0, 0])
  })

  test('a failed habit reading does not hold it up, nor the other way round', async env => {
    env.habits = () => 'sorry'
    env.write('s1', FIRST)
    await env.cycle()
    assert.equal((await env.catalog()).length, 1)
  })

  test('when the model cannot be reached the session waits', async env => {
    env.answer = () => {
      throw new LlmUnavailableError('offline')
    }
    env.write('s1', FIRST)
    for (let i = 0; i < 5; i++) await env.cycle()
    env.answer = () => JSON.stringify(ANSWER)
    await env.cycle()
    assert.equal((await env.catalog()).length, 1)
  })

  test('habits of every session come before procedures when the allowance is short', async env => {
    const order: string[] = []
    env.habits = () => (order.push('habit'), '[]')
    env.answer = () => (order.push('procedure'), '[]')
    env.write('s1', FIRST)
    env.write('s2', FIRST)
    await env.cycle()
    assert.deepEqual(order, ['habit', 'habit', 'procedure', 'procedure'])
  })

  test('is listed by /rsi-memory and deleted by /rsi-forget for good', async env => {
    env.write('s1', FIRST)
    await env.cycle()
    const list = async () => (await handleMemoryCommand({}, env.invocation(), env.options)).text
    assert.match(await list(), /1\. 打包安装包（`rsi-how-build-package`）：2 步，摸索时用了 4 次调用，照做只要 3 次/)
    assert.equal((await handleForgetCommand({}, env.invocation('1'), env.options)).kind, 'success')
    assert.doesNotMatch(await list(), /打包安装包/)
    env.write('s2', FIRST)
    await env.cycle()
    assert.equal((await env.catalog()).length, 0)
  })

  test('the switch for correction reaches the skill catalogue', async env => {
    env.write('s1', FIRST)
    await env.cycle()
    env.answer = () => '[]'
    env.write('s2', BROKEN)
    await env.cycle()
    for (const [enabled, warned] of [[true, true], [false, false]] as const) {
      let provider: any
      const ctx: any = {
        inject: (names: string[], fn: (c: any) => void) => names.includes('skills') && fn({ skills: { registerProvider: (make: any) => ((provider = typeof make === 'function' ? make({ invalidate() {} }) : make), () => {}) } }),
      }
      const dispose: any = apply(ctx, { ...env.options, autoPropose: false, selfCheck: { enabled } })
      assert.equal(/失败/.test((await provider.list({ cwd: env.cwd })).candidates[0].description), warned)
      if (typeof dispose === 'function') dispose()
    }
  })
})
