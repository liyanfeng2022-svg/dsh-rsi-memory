/** Remembered logins inside the plugin: background cycle, system prompt, commands, and no leaked password. */
import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { handleForgetCommand, handleMemoryCommand } from '../src/commands/memory.ts'
import { mountAutoEvolution, type AutoEvolutionOptions } from '../src/evolution/auto.ts'
import { listLogins, NAME_SYSTEM } from '../src/evolution/machine-access.ts'
import { HABIT_SYSTEM } from '../src/evolution/session-extract.ts'
import { apply } from '../src/index.ts'
import { mountGlobalSections } from '../src/loader/global.ts'
import { initRsiRepo } from '../src/loader/rsi-repo.ts'

type Turn = { user: string } | { run: string; output?: string; exit?: number }

class Env {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-access-flow-'))
  rsiDir = path.join(this.root, 'rsi')
  sessionsRoot = path.join(this.root, 'sessions')
  cwd = path.join(this.root, 'proj')
  prompts: Array<{ system: string; text: string }> = []
  names: unknown[] = []
  private count = 0

  constructor() {
    fs.mkdirSync(this.cwd, { recursive: true })
    fs.mkdirSync(this.sessionsRoot, { recursive: true })
  }

  write(id: string, turns: Turn[]): void {
    const createdAt = Date.now() - 60_000 + this.count++ * 100
    const header = { type: 'session', version: 4, id, createdAt, cwd: this.cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
    const events = turns.flatMap((t, i): object[] => 'user' in t
      ? [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: t.user }] } }]
      : [
          { type: 'tool/call', data: { callId: `c${i}`, name: 'bash', arguments: JSON.stringify({ command: t.run }) } },
          { type: 'tool/result', data: { message: { toolCallId: `c${i}`, isError: (t.exit ?? 0) !== 0, content: [{ type: 'text', text: `${t.output ?? 'ok'}\n[exit code: ${t.exit ?? 0}]` }] } } },
        ])
    const dir = path.join(this.sessionsRoot, 'proj', id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), [header, ...events.map((e, i) => ({ ...e, seq: i + 1, time: createdAt + i }))].map(l => `${JSON.stringify(l)}\n`).join(''))
  }

  async cycle(options: Partial<AutoEvolutionOptions> = {}): Promise<void> {
    const auto = mountAutoEvolution({}, {
      rsiDir: this.rsiDir, sessionsRoot: this.sessionsRoot, homeDir: this.root, startupDelayMs: 1e8, cycleIntervalMs: 1e8,
      llmClient: {
        complete: async (system, messages) => {
          this.prompts.push({ system, text: messages.map(m => m.content).join('\n') })
          if (system === NAME_SYSTEM) return JSON.stringify(this.names)
          return system === HABIT_SYSTEM ? '[]' : JSON.stringify({ patches: [], decision: 'approve', reasons: [], comment: '' })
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

  section(): string {
    const sections: any[] = []
    mountGlobalSections({ section: s => (sections.push(s), () => {}) }, { rsiDir: this.rsiDir })
    return sections.find(s => s.name === 'rsi:machine-access')?.text({ scope: {} }) ?? ''
  }

  invocation(rawInput = ''): any {
    return { agent: { session: { header: { cwd: this.cwd } } }, rawInput }
  }
}

function withEnv(fn: (env: Env) => Promise<void>) {
  return async () => {
    const env = new Env()
    try {
      initRsiRepo(env.rsiDir)
      await env.cycle() // only sessions after this one are read with the model
      env.prompts.length = 0
      await fn(env)
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true })
    }
  }
}

const worked: Turn[] = [{ user: '去测试机看看日志' }, { run: 'ssh -p 2222 dev@10.0.0.5 "tail log"' }]

describe('remembered logins in the plugin', () => {
  it('learns from finished sessions, names the machine and shows it to the next session', withEnv(async env => {
    env.write('s1', worked)
    env.names = [{ id: 1, name: '测试机' }]
    await env.cycle()
    assert.match(env.section(), /- 测试机：`ssh -p 2222 dev@10\.0\.0\.5`/)
  }))

  it('keeps addresses out of the memory that is synced and exported', withEnv(async env => {
    env.write('s1', [{ user: '测试机 10.0.0.5:2222 账号 dev_ro 密码是 Kx7mQ2wz9' }, { run: 'ssh -J bastion -p 2222 dev@box17 uptime' }])
    await env.cycle()
    const tracked = execFileSync('git', ['-C', env.rsiDir, 'log', '-p', '--all'], { encoding: 'utf8' })
    assert.doesNotMatch(tracked, /10\.0\.0\.5|box17|bastion/)
    assert.ok(!env.prompts.some(p => p.system !== NAME_SYSTEM && p.system !== HABIT_SYSTEM && /10\.0\.0\.5|box17/.test(p.text)))
    assert.match(env.section(), /ssh -J bastion -p 2222 dev@box17/)
  }))

  it('can be turned off', withEnv(async env => {
    env.write('s1', worked)
    await env.cycle({ machineAccess: { enabled: false } })
    assert.deepEqual(listLogins(env.rsiDir, new Date()), [])
    assert.ok(!env.prompts.some(p => p.system === NAME_SYSTEM))
    await env.cycle()
    env.write('s1', [...worked, { user: '好的' }])
    await env.cycle()
    assert.notEqual(env.section(), '')
    const names: string[] = []
    const ctx = { inject: (_: string[], fn: (c: any) => void) => fn({ systemPrompt: { section: (s: any) => (names.push(s.name), () => {}) } }) }
    try {
      apply(ctx, { rsiDir: env.rsiDir, homeDir: env.root, autoPropose: false, machineAccess: { enabled: false } })
    } catch {
      // the other services are not part of this fake context
    }
    assert.ok(names.length > 0 && !names.includes('rsi:machine-access'))
  }))

  it('is listed by /rsi-memory and deleted by /rsi-forget', withEnv(async env => {
    fs.mkdirSync(path.join(env.rsiDir, 'user'), { recursive: true })
    fs.writeFileSync(path.join(env.rsiDir, 'user', 'preferences.md'), '- 用中文回答\n')
    env.write('s1', worked)
    await env.cycle()
    const options = { rsiDir: env.rsiDir, homeDir: env.root }
    const list = async () => (await handleMemoryCommand({}, env.invocation(), options)).text
    assert.match(await list(), /1\. 用中文回答[\s\S]*本机登录方式[\s\S]*2\. `ssh -p 2222 dev@10\.0\.0\.5`/)
    assert.equal((await handleForgetCommand({}, env.invocation('2'), options)).kind, 'success')
    assert.doesNotMatch(await list(), /10\.0\.0\.5/)
    assert.equal(env.section(), '')
  }))
})

/** The same password never appears twice, so a leak names the form it came from. */
const FORMS: Array<(p: string) => Turn[]> = [
  p => [{ user: `登录测试机 10.0.0.5，账号 root，密码 ${p}` }],
  p => [{ user: `密码是${p}` }],
  p => [{ user: `密码：${p}，以后都用这个` }],
  p => [{ user: `不对，口令为 ${p}` }],
  p => [{ user: `10.0.0.5 root ${p} 22` }],
  p => [{ user: `服务器 root/${p}` }],
  p => [{ user: `ssh root@10.0.0.5\n${p}` }],
  p => [{ user: `the password is ${p}` }],
  p => [{ user: `password: ${p}` }],
  p => [{ user: `pwd=${p} 以后每次都这样登录` }],
  p => [{ user: `pass: ${p}` }],
  p => [{ user: `用户名 dev 密码${p}` }],
  p => [{ user: '帮我登录 ECS' }, { run: 'ssh root@10.0.0.5 ls', output: 'root@10.0.0.5: Permission denied (publickey,password).', exit: 255 }, { user: p }],
  p => [{ user: `直接运行 sshpass -p '${p}' ssh root@10.0.0.5` }],
  p => [{ user: `数据库 mysql -uroot -p${p} 连上看看` }],
  p => [{ run: `sshpass -p '${p}' ssh root@10.0.0.5 ls` }],
  p => [{ run: `sshpass -p${p} scp a root@10.0.0.5:/tmp/` }],
  p => [{ run: `export SSHPASS='${p}'\nsshpass -e ssh root@10.0.0.5 ls` }],
  p => [{ run: `SSHPASS="${p}" sshpass -e ssh root@10.0.0.5 ls` }],
  p => [{ run: `ssh dev@10.0.0.5 "echo '${p}' | sudo -S systemctl restart x"` }],
  p => [{ run: `sudo -S ls <<< '${p}'` }],
  p => [{ run: `expect -c 'spawn ssh root@10.0.0.5; expect "assword:"; send "${p}\\r"; interact'` }],
  p => [{ run: `mysql -h 10.0.0.5 -uroot -p${p} -e 'select 1'` }],
  p => [{ run: `redis-cli -h 10.0.0.5 -a ${p} ping` }],
  p => [{ run: `curl -u admin:${p} http://10.0.0.5/api` }],
  p => [{ run: `docker login -u dev -p ${p} reg.example.com` }],
  p => [{ run: `PGPASSWORD=${p} psql -h 10.0.0.5` }],
  p => [{ run: `python3 -c "import paramiko; c=paramiko.SSHClient(); c.connect('10.0.0.5', username='root', password='${p}')"` }],
  p => [{ run: `cat > .env <<'EOF'\nDB_PASSWORD=${p}\nEOF` }],
  p => [{ run: `curl -X POST http://10.0.0.5/login -d '{"user":"root","password":"${p}"}'` }],
]

describe('passwords', () => {
  it('never reach the model, the plugin\'s files, the synced repository or the export', withEnv(async env => {
    const remote = path.join(env.root, 'remote.git')
    execFileSync('git', ['init', '-q', '--bare', remote])
    execFileSync('git', ['-C', env.rsiDir, 'remote', 'add', 'origin', remote])
    const shapes = [(i: number) => `Kx${i}mQ2wz9`, (i: number) => `tiger${i}#Moon`, (i: number) => `a${i}b2c3d4e5`]
    const secrets = FORMS.map((_, i) => shapes[i % shapes.length]!(i + 10))
    FORMS.forEach((form, i) => {
      const turns = form(secrets[i]!)
      const command = turns.flatMap(t => ('run' in t ? [t.run] : [])).at(-1) ?? 'make deploy'
      // Fails, is corrected and tried again, so that every kind of episode is built from it.
      env.write(`s${i}`, [
        { user: '以后部署前都先跑一遍测试' }, ...turns, { run: command, output: `error near: ${command}`, exit: 1 }, { user: '不对，重新来，别改别的文件' }, { run: command },
      ])
    })
    await env.cycle()
    await env.cycle()
    assert.ok(env.prompts.length > 30, `only ${env.prompts.length} model calls`)

    const read = (dir: string): string => fs.readdirSync(dir, { withFileTypes: true, recursive: true })
      .filter(f => f.isFile() && !f.parentPath.includes(`${path.sep}.git`)).map(f => fs.readFileSync(path.join(f.parentPath, f.name), 'utf8')).join('\n')
    const history = (repo: string) => execFileSync('git', ['-C', repo, 'log', '-p', '--all'], { encoding: 'utf8', maxBuffer: 1 << 28 })
    const places = { 模型: env.prompts.map(p => p.text).join('\n'), 文件: read(env.rsiDir), 提交记录: history(env.rsiDir), 同步: history(remote) }
    assert.ok(places.同步.length > 0, 'nothing was synced')
    const leaks = Object.entries(places).flatMap(([place, text]) => secrets.flatMap((s, i) => (text.includes(s) ? [`${place}：${JSON.stringify(FORMS[i]!('<密码>'))}`] : [])))
    assert.deepEqual(leaks, [])
  }))
})
