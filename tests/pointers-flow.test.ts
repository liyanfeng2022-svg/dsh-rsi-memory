/** Pointers inside the plugin: on by default, learned in the background, shown in their project, listed and forgotten. */
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { handleForgetCommand, handleMemoryCommand } from '../src/commands/memory.ts'
import { mountAutoEvolution, type AutoEvolutionOptions } from '../src/evolution/auto.ts'
import { CHECK_SYSTEM, POINTER_SYSTEM } from '../src/evolution/pointers.ts'
import { mountAgentScopeMemory, POINTERS_SECTION_NAME } from '../src/loader/session-scope.ts'

const ON = { pointers: { enabled: true } }
const OLD = 'opsctl waiting --pool gpu-a'
const NEW = 'opsctl waiting --partition gpu-a'

function env(fn: (e: ReturnType<typeof make>) => Promise<void>) {
  return async () => {
    const e = make()
    try {
      await fn(e)
    } finally {
      fs.rmSync(e.root, { recursive: true, force: true })
    }
  }
}

function make() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-pointers-flow-'))
  const [rsiDir, sessionsRoot, cwd] = [path.join(root, 'rsi'), path.join(root, 'sessions'), path.join(root, 'proj')]
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
  const asked: string[] = []
  let count = 0
  return {
    root, rsiDir, cwd, asked, found: [] as unknown[],
    /** One finished session: a request, and commands with what they printed (a failure when it starts with "error"). */
    write(id: string, say: string, ...runs: Array<[string, string]>) {
      const createdAt = Date.now() - 60_000 + count++ * 1000
      const events = [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: say }] } }, ...runs.flatMap(([command, out], i) => [
        { type: 'tool/call', data: { callId: `c${i}`, name: 'bash', arguments: JSON.stringify({ command }) } },
        { type: 'tool/result', data: { message: { toolCallId: `c${i}`, content: [{ type: 'text', text: `${out}\n[exit code: ${out.startsWith('error') ? 2 : 0}]` }] } } }])]
      const dir = path.join(sessionsRoot, 'proj', id)
      fs.mkdirSync(dir, { recursive: true })
      const header = { type: 'session', version: 4, id, createdAt, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
      fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), [header, ...events.map((e, i) => ({ ...e, seq: i + 1, time: createdAt + i }))].map(l => `${JSON.stringify(l)}\n`).join(''))
    },
    async cycle(options: Partial<AutoEvolutionOptions>) {
      const auto = mountAutoEvolution({}, {
        rsiDir, sessionsRoot, homeDir: root, startupDelayMs: 1e8, cycleIntervalMs: 1e8,
        llmClient: { complete: async system => {
          asked.push(system)
          return system === POINTER_SYSTEM ? JSON.stringify(this.found) : system === CHECK_SYSTEM ? '[{"request":1}]' : '[]'
        } },
        ...options,
      })
      try {
        await auto.scanHistory()
        await auto.runCycle()
      } finally {
        auto.dispose()
      }
    },
    section(options = {}) {
      const sections: any[] = []
      mountAgentScopeMemory({ systemPrompt: { section: s => (sections.push(s), () => {}) } }, cwd, { rsiDir, homeDir: root, ...options })
      return sections.find(s => s.name === POINTERS_SECTION_NAME)?.text ?? ''
    },
  }
}
type E = ReturnType<typeof make>
const learn = async (e: E, options: Partial<AutoEvolutionOptions> = ON) => {
  await e.cycle(options) // turns reading on
  e.found = [{ say: '显卡排队数', command: OLD }]
  e.write('s1', '查一下显卡排队数', ['opsctl waiting', 'error: --pool is required'], [OLD, 'ab12'])
  await e.cycle(options)
}

describe('pointers in the plugin', () => {
  it('are on unless switched off', env(async e => {
    await learn(e, {})
    assert.equal(e.asked.filter(s => s === POINTER_SYSTEM).length, 1)
    assert.match(e.section(), /显卡排队数/)
  }))

  it('can be switched off', env(async e => {
    await learn(e, { pointers: { enabled: false } })
    assert.ok(!e.asked.includes(POINTER_SYSTEM))
    assert.equal(e.section({ pointers: false }), '')
    assert.ok(!fs.existsSync(path.join(e.rsiDir, 'state/pointers.json')))
  }))

  it('are learned in the background and shown in their project before it has any other memory', env(async e => {
    await learn(e)
    assert.equal(e.asked.filter(s => s === POINTER_SYSTEM).length, 1)
    assert.match(e.section(), /「显卡排队数」：运行 `opsctl waiting --pool gpu-a`/)
    assert.equal(e.section({ pointers: false }), '')
    await e.cycle(ON)
    assert.equal(e.asked.filter(s => s === POINTER_SYSTEM).length, 1, 'a session is read once')
  }))

  it('follow what later runs show, unless correction is off', env(async e => {
    await learn(e)
    e.found = [{ say: '显卡排队数', command: NEW, same: 1 }]
    e.write('s2', '显卡排队数现在是多少', [OLD, 'error: unknown option --pool, it is now --partition'], [NEW, 'cd34'])
    await e.cycle(ON)
    assert.match(e.section(), /--partition/)
    assert.doesNotMatch(e.section(), /--pool/)
  }))

  it('stay as they are with correction off', env(async e => {
    const keep = { ...ON, selfCheck: { enabled: false } }
    await learn(e, keep)
    e.found = [{ say: '显卡排队数', command: NEW, same: 1 }]
    e.write('s2', '显卡排队数现在是多少', [OLD, 'error: unknown option --pool, it is now --partition'], [NEW, 'cd34'])
    await e.cycle(keep)
    assert.match(e.section({ correctPointers: false }), /--pool/)
    assert.doesNotMatch(e.section({ correctPointers: false }), /--partition/)
  }))

  it('are listed with the memory and can be forgotten', env(async e => {
    await learn(e)
    const ctx = { workingDirectory: { get: () => e.cwd } }
    const call = (rawInput: string) => ({ rawInput, agent: { session: { header: { cwd: e.cwd } } } }) as any
    const options = { rsiDir: e.rsiDir, homeDir: e.root }
    const list = await handleMemoryCommand(ctx, call(''), options)
    assert.match(list.text!, /1\. 「显卡排队数」：运行/)
    assert.match((await handleForgetCommand(ctx, call('1'), options)).text!, /已删除/)
    assert.equal(e.section(), '')
  }))
})
