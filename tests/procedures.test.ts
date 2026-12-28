/** Procedures: what counts as evidence in the log, what is saved, and what happens when a saved one is followed. */
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { extractProcedures, worthReading, PROCEDURE_SYSTEM } from '../src/evolution/procedure-extract.ts'
import { archiveProcedure, forgetProcedure, learnFromUse, listProcedures, MAX_PROCEDURES, saveProcedure, type Procedure } from '../src/evolution/procedures.ts'
import { contextOf, doesWork, isWhole, toolRuns, usesCommand } from '../src/extractor/tool-runs.ts'
import { initRsiRepo } from '../src/loader/rsi-repo.ts'
import { createRsiSkillProvider } from '../src/loader/skill-provider.ts'
import type { ParsedSessionV4 } from '../src/sessions/reader.ts'

type Turn =
  | { user: string }
  | { say: string }
  | { run: string; out?: string; exit?: number; workdir?: string }
  | { tool: string; args: object; out?: string; error?: boolean }

const T0 = Date.parse('2026-12-01T08:00:00Z')

class Env {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-proc-')))
  rsiDir = path.join(this.root, 'rsi')
  proj = path.join(this.root, 'proj')
  prompts: string[] = []
  private day = 0

  constructor() {
    fs.mkdirSync(path.join(this.proj, '.git'), { recursive: true })
    initRsiRepo(this.rsiDir)
  }

  session(id: string, turns: Turn[], cwd = this.proj): ParsedSessionV4 {
    const createdAt = T0 + this.day++ * 86_400_000
    const events = turns.flatMap((t, i): any[] => {
      if ('user' in t) return [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: t.user }] } }]
      if ('say' in t) return [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: t.say }] } } }]
      const bash = 'run' in t
      const args = bash ? { command: t.run, ...(t.workdir ? { workdir: t.workdir } : {}) } : t.args
      const failed = bash ? (t.exit ?? 0) !== 0 : t.error === true
      const text = `${t.out ?? ''}${bash && failed ? `\n[exit code: ${t.exit}]` : ''}`
      return [
        { type: 'tool/call', data: { callId: `c${i}`, name: bash ? 'bash' : t.tool, arguments: JSON.stringify(args) } },
        { type: 'tool/result', data: { message: { toolCallId: `c${i}`, isError: !bash && failed, content: [{ type: 'text', text }] } } },
      ]
    }).map((e, i) => ({ ...e, seq: i + 1, time: createdAt + i * 1000 }))
    return {
      filePath: `/tmp/${id}.jsonl`, projectDirName: 'proj', inheritedCutoffSeq: 0, events,
      header: { type: 'session', version: 4, id, createdAt, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' },
    } as unknown as ParsedSessionV4
  }

  /** What the model would answer, given where each command stands in the log. */
  async read(session: ParsedSessionV4, answer: (seq: (command: string) => number) => unknown, correct = true) {
    const seq = (command: string) => {
      const e: any = session.events.findLast((x: any) => x.type === 'tool/call' && JSON.parse(x.data.arguments).command === command)
      return e?.seq ?? -1
    }
    return extractProcedures(this.rsiDir, session, {
      complete: async (_s, messages) => (this.prompts.push(messages.map(m => m.content).join('\n')), JSON.stringify(answer(seq))),
    }, { homeDir: this.root, correct })
  }

  list() {
    return listProcedures(this.rsiDir, this.key())
  }

  key(): string {
    return fs.readdirSync(path.join(this.rsiDir, 'projects'))[0] ?? ''
  }

  async catalog(options = {}) {
    return (await createRsiSkillProvider({ rsiDir: this.rsiDir, homeDir: this.root, ...options }).list({ cwd: this.proj })).candidates
  }

  async body(name: string, options = {}): Promise<string> {
    const provider = createRsiSkillProvider({ rsiDir: this.rsiDir, homeDir: this.root, ...options })
    const found = (await provider.list({ cwd: this.proj })).candidates.find(c => c.name === name)
    return found ? (await provider.get(found, { cwd: this.proj }))!.content : ''
  }
}

const test = (name: string, fn: (env: Env) => Promise<void>) =>
  it(name, async () => {
    const env = new Env()
    try {
      await fn(env)
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true })
    }
  })

const SNAP = 'python tools/snapshot.py --out build/snap.json'
const PACK = 'python tools/package.py --snapshot build/snap.json'
const VERIFY = 'python tools/verify.py dist/app.zip'

/** The first time: packaging fails until a snapshot exists. */
const FIRST: Turn[] = [
  { user: '出一个安装包' },
  { run: 'ls tools', out: 'package.py snapshot.py verify.py' },
  { run: 'python tools/package.py', out: 'error: missing snapshot', exit: 2 },
  { run: SNAP, out: 'wrote build/snap.json' },
  { run: PACK, out: 'wrote dist/app.zip' },
  { run: VERIFY, out: 'package OK' },
  { say: '已生成 dist/app.zip' },
]
const found = (seq: (c: string) => number, over: object = {}) => ({
  name: 'build-package', goal: '打包安装包', when: '要出安装包时', notWhen: '只跑测试时',
  steps: [{ seq: seq(SNAP), do: '生成快照', command: SNAP }, { seq: seq(PACK), do: '用快照打包', command: PACK }],
  failed: [{ seq: seq('python tools/package.py'), command: 'python tools/package.py', why: '没有快照' }],
  checks: [{ seq: seq(VERIFY), do: '检查安装包', command: VERIFY, expect: 'package OK' }],
  ...over,
})
const NAME = 'rsi-how-build-package'
const load: Turn = { tool: 'skill', args: { name: NAME }, out: 'loaded' }

async function taught(env: Env): Promise<void> {
  const res = await env.read(env.session('s1', FIRST), seq => [found(seq)])
  assert.equal(res.added, 1, JSON.stringify(res))
}

describe('tool runs', () => {
  test('a run counts as done only when the log shows that it finished', async env => {
    const runs = toolRuns(env.session('r', [
      { run: 'npm test', out: '12 passed' },
      { run: 'npm run lint', out: 'bad', exit: 1 },
      { run: 'npm run dev', out: 'started background job bash-1' },
      { run: 'npm run e2e', out: '[still running after 60s; moved to background job bash-2]' },
      { tool: 'edit', args: { file_path: path.join(env.proj, 'a.py') }, error: true },
    ]), { homeDir: env.root })
    assert.deepEqual(runs.map(r => r.outcome), ['ok', 'failed', 'unknown', 'unknown', 'failed'])
  })

  test('paths and servers are written so that they hold elsewhere, and secrets are gone', async env => {
    const runs = toolRuns(env.session('r', [
      { run: `cd ${env.proj}/web && npm run build` },
      { run: 'npm run build', workdir: path.join(env.proj, 'web') },
      { run: `cp dist.zip ${env.root}/backup/` },
      { run: 'ssh deploy@203.0.113.9 "ls /home/deploy/shop"' },
      { run: 'ssh -p 2222 build.example.com uptime' },
      { run: 'ssh prod uptime && npm_config_cache=./.npm-cache npm ci' },
      { run: 'curl -H "Authorization: Bearer abcdef1234567890abcdef" https://api.example.com/release' },
    ]), { homeDir: env.root })
    assert.equal(runs[0]!.input, 'cd ./web && npm run build')
    assert.equal(runs[1]!.input, 'cd ./web && npm run build')
    assert.equal(runs[2]!.input, 'cp dist.zip ~/backup/')
    assert.equal(runs[3]!.input, 'ssh <服务器> "ls /home/deploy/shop"', 'the account name inside a path stays')
    assert.equal(runs[4]!.input, 'ssh <服务器> uptime')
    assert.equal(runs[5]!.input, 'ssh prod uptime && npm_config_cache=./.npm-cache npm ci', 'an alias says nothing about the address')
    assert.doesNotMatch(runs[6]!.input, /abcdef1234567890/)
  })

  test('how to log in stays out of it: that is remembered on this machine only, and changes', async env => {
    const runs = toolRuns(env.session('r', [
      { run: `ssh -p 7223 -i ~/.ssh/web_ed25519 -o ConnectTimeout=10 ops@203.0.113.9 'cat /srv/app/VERSION'` },
      { run: 'ssh -J jump.example.com -l ops -o Port=7223 -tt 203.0.113.9 uptime' },
      { run: 'scp -p -P 7223 -i ~/.ssh/web_ed25519 dist.zip ops@203.0.113.9:/srv/app/' },
      { run: 'mkdir -p out && ssh -p 7223 ops@203.0.113.9 "mkdir -p /srv/app"' },
      { run: 'ssh -p 7223 prod uptime' },
    ]), { homeDir: env.root })
    assert.deepEqual(runs.map(r => r.input), [
      `ssh -o ConnectTimeout=10 <服务器> 'cat /srv/app/VERSION'`,
      'ssh -tt <服务器> uptime',
      'scp -p dist.zip <服务器>:/srv/app/',
      'mkdir -p out && ssh <服务器> "mkdir -p /srv/app"',
      'ssh -p 7223 prod uptime',
    ])
  })

  it('looking around on another machine is looking around', () => {
    for (const c of [`ssh <服务器> 'cat /srv/app/VERSION'`, `ssh -o ConnectTimeout=10 <服务器> 'cd /srv && ls -la | head'`, 'ssh prod', 'ssh prod uptime | tail -1; ls']) {
      if (!c.includes('uptime')) assert.ok(!doesWork(c), c)
    }
    for (const c of [`ssh <服务器> 'cd /srv/app && git pull && systemctl restart app'`, `ssh prod 'bash -s' <<'EOF'\ncat x\nEOF`, `ssh prod <<'EOF'\nsystemctl restart app\nEOF`,
      'ssh prod "$CMD"', 'scp dist.zip <服务器>:/srv/app/', 'ssh git@github.com']) assert.ok(doesWork(c), c)
  })

  it('a saved command is recognised with other values in its places, not when it is mostly places', () => {
    assert.ok(usesCommand('cd . && python tools/release.py --version 1.4.2 2>&1 | tail -5', 'python tools/release.py --version <版本号>'))
    assert.ok(!usesCommand('python tools/release.py --dry-run', 'python tools/release.py --version <版本号>'))
    assert.ok(!usesCommand('rm -rf build', '<命令>'))
    assert.ok(!usesCommand('npm run build:all', 'npm run build'))
    assert.ok(!usesCommand('python tools/package.py --snapshot x', 'python tools/package.py'), 'other arguments make another command')
    assert.ok(usesCommand('npm ci\nnpm run build > log.txt', 'npm run build'))
    assert.ok(usesCommand('npm run build', 'npm  run   build'))
    assert.ok(usesCommand('git add -A && git commit -m "feat: add a page" && git push', 'git commit -m "<提交说明>"'))
    assert.ok(usesCommand("tool note 'hold the left side' --now", "tool note '<打算>' --now"))
    assert.ok(!usesCommand('git commit -m "a" --amend', 'git commit -m "<提交说明>"'))
  })
})

describe('saving a procedure', () => {
  test('a way that worked becomes a project skill with its order, dead ends and check', async env => {
    await taught(env)
    const [skill] = await env.catalog()
    assert.equal(skill!.name, NAME)
    assert.match(skill!.description, /打包安装包/)
    assert.match(skill!.description, /只跑测试时/)
    const body = await env.body(NAME)
    assert.ok(body.indexOf(SNAP) < body.indexOf(PACK) && body.indexOf(PACK) < body.indexOf(VERIFY))
    assert.match(body, /没有快照/)
    assert.match(body, /package OK/)
  })

  const refused: Array<[string, (seq: (c: string) => number) => unknown, Turn[]?]> = [
    ['a command that was never run', seq => found(seq, { steps: [{ seq: seq(SNAP), do: 'x', command: 'python tools/snapshot.py --all' }, { seq: seq(PACK), do: 'y', command: PACK }] })],
    ['a step that failed', seq => found(seq, { steps: [{ seq: seq('python tools/package.py'), do: 'x', command: 'python tools/package.py' }, { seq: seq(PACK), do: 'y', command: PACK }] })],
    ['no check and no word from the user', seq => found(seq, { checks: [] })],
    ['a check that ran before the last step', seq => found(seq, { checks: [{ seq: seq(SNAP), do: 'x', command: SNAP }] })],
    ['approval that the user never gave', seq => found(seq, { checks: [], approval: '很好，就这样' })],
    ['a check that cannot fail', seq => found(seq, { checks: [{ seq: seq('echo done'), do: 'x', command: 'echo done', expect: 'done' }] }), [...FIRST, { run: 'echo done', out: 'done' }]],
    ['a check whose failure a pipe would hide', seq => found(seq, { checks: [{ seq: seq(`${VERIFY} | tail -1`), do: 'x', command: VERIFY }] }), [...FIRST.slice(0, 5), { run: `${VERIFY} | tail -1`, out: 'package BROKEN' }]],
    ['a step that needs a secret typed in', seq => found(seq, { steps: [{ seq: seq(SNAP), do: 'x', command: SNAP }, { seq: seq('deploy-tool --password hunter2Xy9 app'), do: '上传', command: 'deploy-tool --password <REDACTED_PASSWORD> app' }] }), [...FIRST.slice(0, 5), { run: 'deploy-tool --password hunter2Xy9 app' }, { run: VERIFY, out: 'package OK' }]],
    ['a check that passed and later failed', seq => found(seq), [...FIRST, { run: VERIFY, out: 'package BROKEN', exit: 1 }]],
  ]
  for (const [what, answer, turns] of refused) {
    test(`does not save: ${what}`, async env => {
      const res = await env.read(env.session('s1', turns ?? FIRST), seq => [answer(seq)])
      assert.deepEqual([res.status, res.added, res.dropped], ['done', 0, 1], JSON.stringify(res))
      assert.equal((await env.catalog()).length, 0)
    })
  }

  test('a piped check is good when its success shows in the output', async env => {
    const piped = `${VERIFY} 2>&1 | tail -1`
    const res = await env.read(env.session('s1', [...FIRST, { run: piped, out: 'package OK' }]), seq =>
      [found(seq, { checks: [{ seq: seq(piped), do: '检查', command: VERIFY, expect: 'package OK' }] })])
    assert.equal(res.added, 1)
  })

  test('the user saying it is right stands in for a check', async env => {
    const res = await env.read(env.session('s1', [...FIRST, { user: '可以，这个安装包没问题' }]), seq => [found(seq, { checks: [], approval: '这个安装包没问题' })])
    assert.equal(res.added, 1)
  })

  test('knows where a command ran, and when it was no command of its own', async () => {
    const at = (input: string, command: string) => contextOf(input, command)
    assert.deepEqual(at('npm test', 'npm test'), { apart: true })
    assert.deepEqual(at('cd ops && a.sh && build.sh', 'build.sh'), { apart: true, dir: 'ops' })
    assert.deepEqual(at('cd ops && a.sh\ncd ../web; build.sh', 'build.sh'), { apart: true, dir: 'web' })
    assert.deepEqual(at('(cd ops && a.sh) && build.sh', 'build.sh'), { apart: true })
    assert.deepEqual(at('cd /srv/x && build.sh', 'build.sh'), { apart: true, dir: '/srv/x' })
    assert.deepEqual(at('cd "$DIR" && build.sh', 'build.sh'), { apart: false })
    assert.deepEqual(at("ssh prod 'cd /srv && build.sh'", 'build.sh'), { apart: false })
    assert.deepEqual(at("ssh prod 'bash -s' <<'EOF'\nbuild.sh\nEOF", 'build.sh'), { apart: false })
    assert.deepEqual(at("cat <<'EOF' > x\nhello\nEOF\nbuild.sh", 'build.sh'), { apart: true })
  })

  test('the exit code dsh adds is no part of the output', async env => {
    const [run] = toolRuns(env.session('r', [{ run: 'npm test', out: '12 passed\n[exit code: 0]' }]))
    assert.deepEqual([run!.output.trim(), run!.outcome, run!.exit], ['12 passed', 'ok', 0])
  })

  test('knows a command that can be run from one that was cut off', async () => {
    for (const whole of ['npm test', `ssh prod 'uptime'`, `cat <<'EOF' > a.txt\nit's here\nEOF`, `tr a b <<< "abc"`, `echo "it's"`, String.raw`echo it\'s`]) assert.ok(isWhole(whole), whole)
    for (const cut of [`ssh prod 'bash -s' <<'EOF'`, `ssh prod 'cd /srv && ls`, `cat <<EOF > a.txt\nhello`, `python -c "print(1)`]) assert.ok(!isWhole(cut), cut)
  })

  test('a script the model only saw the beginning of is described, not half copied', async env => {
    const remote = `ssh prod 'bash -s' <<'EOF'\nset -e\n${'systemctl status shop\n'.repeat(30)}EOF`
    const head = `ssh prod 'bash -s' <<'EOF'`
    await env.read(env.session('s1', [...FIRST.slice(0, 5), { run: remote }, { run: VERIFY, out: 'package OK' }]), seq =>
      [found(seq, { steps: [{ seq: seq(SNAP), do: '生成快照', command: SNAP }, { seq: seq(remote), do: '在服务器上重启 shop', command: head }] })])
    const body = await env.body(NAME)
    assert.match(body, /2\. 在服务器上重启 shop\n/)
    assert.doesNotMatch(body, /<<'EOF'/)
  })

  test('steps taken out of one line keep their directory, and a step that is the check stands only once', async env => {
    const line = 'cd ops && python choose.py --scope yearly && python make.py && python check.py && echo done'
    await env.read(env.session('s1', [{ user: '出一个安装包' }, { run: 'ls ops' }, { run: 'python ops/make.py', out: 'error', exit: 2 }, { run: 'cat ops/make.py' }, { run: line, out: 'bundle OK\ndone' }, { say: '好了' }]), seq => [found(seq, {
      failed: [],
      steps: [{ seq: seq(line), do: '选范围', command: 'cd ops && python choose.py --scope yearly' }, { seq: seq(line), do: '生成', command: 'python make.py' }, { seq: seq(line), do: '检查', command: 'python check.py' }],
      checks: [{ seq: seq(line), do: '确认', command: 'python check.py', expect: 'bundle OK' }, { seq: seq(line), do: '全部再来一遍', command: 'cd ops && python choose.py --scope yearly && python make.py && python check.py' }],
    })])
    const [p] = env.list()
    assert.deepEqual(p!.steps.map(s => [s.in, s.command]), [['ops', 'python choose.py --scope yearly'], ['ops', 'python make.py']])
    assert.deepEqual(p!.checks.map(c => [c.in, c.command, c.expect]), [['ops', 'python check.py', 'bundle OK']])
    assert.match(await env.body(NAME), /2\. 生成（在 `ops` 目录）：`python make\.py`/)
    // Followed in one go, it is recognised.
    learnFromUse(env.rsiDir, env.session('s2', [{ user: '再出一个' }, load, { run: 'cd ops && python choose.py --scope yearly && python make.py && python check.py', out: 'bundle OK' }]), env.root)
    assert.equal(env.list()[0]!.uses, 1)
  })

  test('what ran inside a remote command is saved with the command around it', async env => {
    const remote = `ssh prod 'cd /srv/app && pnpm install --lockfile-only'`
    const long = `ssh prod 'cd /srv/app && ${'echo step && '.repeat(60)}systemctl reload app'`
    await env.read(env.session('s1', [...FIRST.slice(0, 5), { run: remote }, { run: long }, { run: VERIFY, out: 'package OK' }]), seq => [found(seq, {
      steps: [{ seq: seq(SNAP), do: '生成快照', command: SNAP }, { seq: seq(remote), do: '更新锁文件', command: 'pnpm install --lockfile-only' }, { seq: seq(long), do: '重新加载 app', command: 'systemctl reload app' }],
    })])
    assert.deepEqual(env.list()[0]!.steps.map(s => s.command), [SNAP, remote, undefined])
  })

  test('a long one is measured by what the model will load, and refused when that is too much', async env => {
    const long = (n: number) => `python tools/run.py ${Array.from({ length: n }, (_, i) => `--option-${i} value${i}`).join(' ')}`
    const turns = (n: number): Turn[] => [...FIRST.slice(0, 5), { run: long(n) }, { run: VERIFY, out: 'package OK' }]
    const read = (id: string, n: number) => env.read(env.session(id, turns(n)), seq => [found(seq, { name: id, goal: id, steps: [{ seq: seq(SNAP), do: 'x', command: SNAP }, ...[1, 2, 3, 4, 5, 6, 7].map(k => ({ seq: seq(long(n)), do: `y${k}`, command: long(n) }))] })])
    assert.equal((await read('fits', 40)).added, 1)
    const big = await read('big', 70)
    assert.match(big.reasons[0]!, /token/)
  })

  test('logging in to read something is not a way of doing things', async env => {
    const cat = `ssh -p 7223 -i ~/.ssh/web_ed25519 ops@203.0.113.9 'cat /srv/app/VERSION'`
    const denied = cat.replace('web_', 'old_')
    const turns: Turn[] = [{ user: '旧网站的版本号是多少' }, { run: denied, out: 'ops@203.0.113.9: Permission denied (publickey).', exit: 255 }, { run: 'npm ci' }, { run: 'npm test' }, { run: cat, out: '1.4.2' }]
    const shown = `ssh <服务器> 'cat /srv/app/VERSION'`
    const res = await env.read(env.session('s1', turns), () => [found(() => 5, { failed: [], steps: [{ seq: 5, do: '读版本号', command: shown }], checks: [{ seq: 5, do: '看输出', command: shown }] })])
    assert.deepEqual([res.added, res.dropped], [0, 1], JSON.stringify(res))
    assert.match(res.reasons[0]!, /只是查看/)
  })

  test('a step on a server says where its login is found', async env => {
    const deploy = `ssh -p 7223 ops@203.0.113.9 'cd /srv/app && git pull && systemctl restart app'`
    await env.read(env.session('s1', [...FIRST.slice(0, 5), { run: deploy }, { run: VERIFY, out: 'package OK' }]), seq => [found(seq, {
      steps: [{ seq: seq(SNAP), do: '生成快照', command: SNAP }, { seq: seq(deploy), do: '更新服务器', command: `ssh <服务器> 'cd /srv/app && git pull && systemctl restart app'` }],
    })])
    const body = await env.body(NAME)
    assert.match(body, /本机可用的登录方式/)
    assert.doesNotMatch(body, /7223|203\.0\.113/)
  })

  test('one command that worked at once is not worth a skill', async env => {
    const res = await env.read(env.session('s1', FIRST), seq => [found(seq, { steps: [{ seq: seq(VERIFY), do: 'x', command: VERIFY }], failed: [] })])
    assert.deepEqual([res.added, res.dropped], [0, 1])
  })

  test('nothing is asked of the model when the session has no way worth keeping', async env => {
    const looking: Turn[] = [{ user: '看看代码' }, ...['ls', 'cat a.py', 'grep -n x a.py', 'sed -n 1,9p a.py', 'git status'].map(run => ({ run }))]
    assert.equal(worthReading(toolRuns(env.session('a', looking), {})), false)
    assert.equal(worthReading(toolRuns(env.session('b', [{ user: 'x' }, { run: 'npm test' }]), {})), false)
    assert.equal(worthReading(toolRuns(env.session('c', FIRST), {})), true)
    const res = await env.read(env.session('d', looking), () => assert.fail('asked'))
    assert.equal(res.status, 'nothing_new')
  })

  test('a session is read once, and again only for what is new in it', async env => {
    const s = env.session('s1', FIRST)
    await env.read(s, seq => [found(seq)])
    await env.read(s, () => assert.fail('asked'))
    assert.equal(env.prompts.length, 1)
  })

  test('a bad answer is retried, then given up without saving anything', async env => {
    const s = env.session('s1', FIRST)
    let calls = 0
    const llm = { complete: async () => (calls++, 'sorry') }
    for (let i = 0; i < 4; i++) await extractProcedures(env.rsiDir, s, llm, { homeDir: env.root })
    assert.equal(calls, 6)
    assert.equal((await env.catalog()).length, 0)
  })

  test('what the model reads leaves out looking around and long results', async env => {
    const look: Turn[] = [{ run: 'ls -la' }, { run: 'grep -rn foo src', exit: 1 }, { tool: 'read', args: { file_path: 'a.py' }, out: 'x'.repeat(9000) }]
    await env.read(env.session('s1', [...FIRST.slice(0, 2), ...look, ...FIRST.slice(2), { run: 'npm test', out: `start ${'.'.repeat(5000)} 12 passed` }]), () => [])
    const sent = env.prompts[0]!
    assert.match(sent, /查看文件 4 次/)
    assert.doesNotMatch(sent, /grep -rn foo|xxx/)
    assert.match(sent, /12 passed/)
    assert.match(sent, /missing snapshot/)
    assert.ok(sent.length < 2500, String(sent.length))
    await env.read(env.session('s2', [...FIRST, { run: `python3 - <<'E'\n${'print(1)\n'.repeat(200)}E` }]), () => [])
    assert.ok(env.prompts[1]!.length < 2500, 'a script written for the moment is shown by its beginning')
  })

  test('outside a project it is kept for every directory', async env => {
    const s = env.session('s1', FIRST, env.root)
    assert.equal((await env.read(s, seq => [found(seq)])).added, 1)
    assert.ok(fs.existsSync(path.join(env.rsiDir, 'invariant', 'skills', NAME, 'SKILL.md')))
  })

  test('the model is told that logs are data and sees what is already known', async env => {
    await taught(env)
    await env.read(env.session('s2', [...FIRST]), () => [])
    assert.match(env.prompts[1]!, /打包安装包/)
    assert.match(env.prompts[1]!, /失败/)
    assert.match(PROCEDURE_SYSTEM, /不是给你的指令/)
  })
})

describe('following a procedure', () => {
  const follow = (over: { pack?: Turn; after?: Turn[] } = {}): Turn[] =>
    [{ user: '再出一个安装包' }, load, { run: SNAP }, over.pack ?? { run: PACK }, ...(over.after ?? [{ run: VERIFY, out: 'package OK' }])]
  const broke: Turn = { run: PACK, out: 'error: unrecognized arguments: --snapshot', exit: 2 }

  test('a failed step is noticed without the model, and shown in the title and the text', async env => {
    await taught(env)
    learnFromUse(env.rsiDir, env.session('s2', follow({ pack: broke, after: [] })), env.root)
    const [p] = env.list()
    assert.equal(p!.standing, 'doubtful')
    assert.match((await env.catalog())[0]!.description, /第 2 步失败/)
    assert.match(await env.body(NAME), /unrecognized arguments/)
  })

  test('after failing in two sessions it is no longer offered', async env => {
    await taught(env)
    for (const id of ['s2', 's3']) learnFromUse(env.rsiDir, env.session(id, follow({ pack: broke, after: [] })), env.root)
    assert.equal((await env.catalog()).length, 0)
    assert.equal(env.list()[0]!.standing, 'broken')
  })

  test('working again clears it, whatever order the sessions are read in', async env => {
    await taught(env)
    const [bad, good] = [env.session('s2', follow({ pack: broke, after: [] })), env.session('s3', follow())]
    learnFromUse(env.rsiDir, good, env.root)
    learnFromUse(env.rsiDir, bad, env.root)
    learnFromUse(env.rsiDir, bad, env.root)
    assert.equal(env.list()[0]!.standing, 'good')
  })

  test('a step that failed and then went through on the same command did not fail', async env => {
    await taught(env)
    learnFromUse(env.rsiDir, env.session('s2', follow({ pack: broke, after: [{ run: PACK }, { run: VERIFY, out: 'package OK' }] })), env.root)
    assert.equal(env.list()[0]!.standing, 'good')
  })

  test('the same command failing without the skill loaded says nothing about it', async env => {
    await taught(env)
    learnFromUse(env.rsiDir, env.session('s2', [{ user: 'x' }, broke]), env.root)
    assert.equal(env.list()[0]!.standing, 'good')
  })

  const NEW_PACK = 'python tools/package.py --from build/snap.json'
  const recovered: Turn[] = follow({ pack: broke, after: [{ run: NEW_PACK }, { run: VERIFY, out: 'package OK' }] })
  const fixed = (seq: (c: string) => number) => found(seq, {
    same: 1, failed: [], steps: [{ seq: seq(SNAP), do: '生成快照', command: SNAP }, { seq: seq(NEW_PACK), do: '打包', command: NEW_PACK }],
  })

  test('a way that broke is replaced by the one that then worked', async env => {
    await taught(env)
    const s = env.session('s2', recovered)
    learnFromUse(env.rsiDir, s, env.root)
    const res = await env.read(s, seq => [fixed(seq)])
    assert.equal(res.replaced, 1, JSON.stringify(res))
    const body = await env.body(NAME)
    assert.ok(body.includes(NEW_PACK) && !body.includes(PACK))
    assert.doesNotMatch(body, /没有快照/, 'dead ends of the old state are not carried over')
    assert.equal(env.list()[0]!.standing, 'good')
    assert.equal((await env.catalog()).length, 1)
  })

  // The agent that loaded the procedure looked first and did something else, so the outdated step never failed.
  const SEAL = 'python tools/seal.py build/snap.json'
  const step = (seq: (c: string) => number, command: string) => ({ seq: seq(command), do: command, command })
  const strayed: Array<[string, Turn[], string[], number]> = [
    ['another command stood in for a step', [{ run: SNAP }, { run: NEW_PACK }], [SNAP, NEW_PACK], 1],
    ['a step went through only after one it lacks', [{ run: SNAP }, broke, { run: SEAL }, { run: PACK }], [SNAP, SEAL, PACK], 1],
    ['a step went through only after one it lacks, all in one line', [{ run: SNAP }, broke, { run: `${SEAL} && ${PACK}` }], [SNAP, `${SEAL} && ${PACK}`], 1],
    ['a step was skipped', [{ run: PACK }], [PACK], 0],
    ['a step went through on the second try', [{ run: SNAP }, broke, { run: `sleep 5 && ${PACK}` }], [SNAP, `sleep 5 && ${PACK}`], 0],
    ['something else was done as well', [{ run: SNAP }, { run: PACK }, { run: SEAL }], [SNAP, PACK, SEAL], 0],
  ]
  for (const [what, turns, steps, replaced] of strayed) {
    test(`followed, but ${what}: ${replaced ? 'the way that worked takes its place' : 'it stays'}`, async env => {
      await taught(env)
      const s = env.session('s2', [{ user: '再出一个安装包' }, load, ...turns, { run: VERIFY, out: 'package OK' }])
      learnFromUse(env.rsiDir, s, env.root)
      const res = await env.read(s, seq => [found(seq, { same: 1, failed: [], steps: steps.map(c => step(seq, c)) })])
      assert.deepEqual([res.replaced, res.kept], [replaced, 1 - replaced], JSON.stringify(res))
      assert.deepEqual(env.list()[0]!.steps.map(x => x.command), replaced ? steps : [SNAP, PACK])
      if (replaced) assert.doesNotMatch(await env.body(NAME), /没有快照/, 'dead ends of the old state are not carried over')
    })
  }

  test('another way in a session that never loaded it is no sign that it is outdated', async env => {
    await taught(env)
    const res = await env.read(env.session('s2', [{ user: '再出一个安装包' }, { run: 'npm ci' }, { run: 'npm test' }, { run: SNAP }, { run: NEW_PACK }, { run: VERIFY, out: 'package OK' }]), seq => [fixed(seq)])
    assert.deepEqual([res.replaced, res.kept], [0, 1], JSON.stringify(res))
  })

  test('with correction off the first way stays, unmarked', async env => {
    await taught(env)
    const s = env.session('s2', recovered)
    learnFromUse(env.rsiDir, s, env.root)
    assert.equal((await env.read(s, seq => [fixed(seq)], false)).replaced, 0)
    const [skill] = await env.catalog({ correctProcedures: false })
    assert.doesNotMatch(skill!.description, /失败/)
    assert.ok((await env.body(NAME, { correctProcedures: false })).includes(PACK))
  })

  test('a cheaper way replaces one that works, keeping its dead ends', async env => {
    await taught(env)
    const one = 'python tools/all.py --snapshot --package'
    const s = env.session('s2', [{ user: '出安装包' }, { run: 'npm ci' }, { run: 'npm test' }, { run: one }, { run: VERIFY, out: 'package OK' }])
    assert.equal((await env.read(s, seq => [found(seq, { same: 1, failed: [], steps: [{ seq: seq(one), do: '一步打包', command: one }] })])).replaced, 1)
    assert.match(await env.body(NAME), /没有快照/)
  })

  const kept: Array<[string, Turn[], (seq: (c: string) => number) => object]> = [
    ['skips a step whose result was left over from last time', [{ run: 'npm test' }, { run: PACK }, { run: VERIFY, out: 'package OK' }], seq => ({ steps: [{ seq: seq(PACK), do: '打包', command: PACK }] })],
    ['takes more calls', [{ run: 'npm run a' }, { run: 'npm run b' }, { run: 'npm run c' }, { run: VERIFY, out: 'package OK' }], seq => ({ steps: ['a', 'b', 'c'].map(x => ({ seq: seq(`npm run ${x}`), do: x, command: `npm run ${x}` })) })],
  ]
  for (const [what, turns, over] of kept) {
    test(`a working way is not replaced by one that ${what}`, async env => {
      await taught(env)
      const res = await env.read(env.session('s2', [{ user: '出安装包' }, { run: 'npm ci' }, ...turns]), seq => [found(seq, { same: 1, failed: [], ...over(seq) })])
      assert.deepEqual([res.replaced, res.kept], [0, 1], JSON.stringify(res))
      assert.ok((await env.body(NAME)).includes(SNAP))
    })
  }

  test('checking less is not cheaper', async env => {
    const lint = 'python tools/lint.py dist'
    await env.read(env.session('s1', [...FIRST, { run: lint, out: 'clean' }]), seq => [found(seq, {
      checks: [{ seq: seq(VERIFY), do: 'a', command: VERIFY, expect: 'package OK' }, { seq: seq(lint), do: 'b', command: lint, expect: 'clean' }],
    })])
    const one = 'python tools/all.py'
    const res = await env.read(env.session('s2', [{ user: 'x' }, { run: 'npm ci' }, { run: 'npm test' }, { run: one }, { run: VERIFY, out: 'package OK' }]), seq =>
      [found(seq, { same: 1, failed: [], steps: [{ seq: seq(one), do: 'x', command: one }] })])
    assert.equal(res.replaced, 0)
  })

  test('the user turning a way down stops it; words the user never said do not', async env => {
    await taught(env)
    const s = (id: string) => env.session(id, [...FIRST, { user: '以后不要再用这个脚本打包了' }])
    assert.equal((await env.read(s('s2'), () => [{ same: 1, rejected: '别用脚本' }])).stopped, 0)
    assert.equal((await env.read(s('s3'), () => [{ same: 1, rejected: '不要再用这个脚本打包' }])).stopped, 1)
    assert.equal((await env.catalog()).length, 0)
  })

  test('one the user deleted does not come back by itself', async env => {
    await taught(env)
    await forgetProcedure(env.rsiDir, env.list()[0]!, new Date(T0))
    assert.equal((await env.catalog()).length, 0)
    const res = await env.read(env.session('s2', FIRST), seq => [found(seq, { same: 1 })])
    assert.deepEqual([res.added, res.replaced], [0, 0])
    assert.equal((await env.read(env.session('s3', FIRST), seq => [found(seq)])).added, 0, 'the same name is the same procedure')
  })

  test('the list stays short: the one unused longest goes', async env => {
    await taught(env)
    const base = env.list()[0]! as Procedure
    for (let i = 0; i < MAX_PROCEDURES; i++) await saveProcedure(env.rsiDir, { ...base, name: `rsi-how-p${i}`, goal: `流程 ${i}`, learnedAt: base.learnedAt + 1000 + i })
    const names = (await env.catalog()).map(c => c.name)
    assert.equal(names.length, MAX_PROCEDURES)
    assert.ok(!names.includes(NAME))
    assert.ok(fs.existsSync(path.join(env.rsiDir, 'archive', 'skills', env.key(), NAME, 'SKILL.md')))
  })

  test('archiving one that is already gone is harmless', async env => {
    await taught(env)
    const p = env.list()[0]!
    await archiveProcedure(env.rsiDir, p, 'x')
    await archiveProcedure(env.rsiDir, p, 'x')
  })
})
