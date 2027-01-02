/** Which skill to use, or how to call a tool right away: learned only from what really worked. */
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { MAX_EXTRACT_ATTEMPTS, readExtractState } from '../src/evolution/extract-state.ts'
import type { LlmClient } from '../src/evolution/llm-client.ts'
import { CHECK_SYSTEM, extractPointers, forgetPointer, listPointers, notePointerUse, POINTER_SYSTEM, renderPointers, tookDetour } from '../src/evolution/pointers.ts'
import type { ParsedSessionV4 } from '../src/sessions/reader.ts'

const T0 = Date.parse('2026-12-01T00:00:00Z')
const HOUR = 3_600_000

type Step = { say: string } | { skill: string; gone?: true; body?: string } | { run: string; out?: string; exit?: number } | { read: string }

/** A project directory with its skills, and sessions that happened in it. */
function world(fn: (w: { rsi: string; cwd: string; session: (id: string, hour: number, steps: Step[]) => ParsedSessionV4; skill: (name: string) => string }) => void | Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-pointers-'))
    const cwd = path.join(dir, 'shop')
    fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
    const base = (name: string) => path.join(cwd, '.dsh/skills', name)
    const session = (id: string, hour: number, steps: Step[]) => {
      const time = T0 + hour * HOUR
      const events = steps.flatMap((s, i): any[] => {
        if ('say' in s) return [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: s.say }] } }]
        const [name, args, text, isError] = 'skill' in s
          ? ['skill', { name: s.skill }, s.gone ? `skill "${s.skill}" is unknown or no longer available` : `<skill_content name="${s.skill}">\n<skill_resources>\nBase directory for this skill: ${base(s.skill)}\nResolve relative paths.\n</skill_resources>\n${s.body ?? '照着做'}`, !!s.gone]
          : 'run' in s ? ['bash', { command: s.run }, `${s.out ?? 'ok'}\n[exit code: ${s.exit ?? 0}]`, false]
            : ['read', { file_path: s.read }, 'text', false]
        return [{ type: 'tool/call', data: { callId: `c${i}`, name, arguments: JSON.stringify(args) } },
          { type: 'tool/result', data: { message: { toolCallId: `c${i}`, isError, content: [{ type: 'text', text }] } } }]
      }).map((e, i) => ({ ...e, seq: i + 1, time: time + i * 1000 }))
      return { header: { version: 4, id, createdAt: time, cwd, delegationDepth: 0 }, inheritedCutoffSeq: -1, events } as unknown as ParsedSessionV4
    }
    const skill = (name: string) => {
      fs.mkdirSync(base(name), { recursive: true })
      fs.writeFileSync(path.join(base(name), 'SKILL.md'), `---\nname: ${name}\n---\n`)
      return base(name)
    }
    try {
      await fn({ rsi: path.join(dir, 'rsi'), cwd, session, skill })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

/** Answers the reading with `found`, the check with `use` (default: only the first request). */
function model(found: unknown, use: number[] = [1]) {
  const asked: Array<{ system: string; prompt: string }> = []
  const llm: LlmClient = {
    async complete(system, messages) {
      asked.push({ system, prompt: messages.map(m => m.content).join('\n') })
      return JSON.stringify(system === CHECK_SYSTEM ? use.map(n => ({ request: n })) : found)
    },
  }
  return { llm, asked }
}

const looked: Step[] = [{ say: '出一下这期的小黄本' }, { skill: 'period-summary' }, { skill: 'expense-list' }, { skill: 'period-ledger' }, { run: 'python3 ops/compose.py --layout period-ledger' }]
const CURL = `curl -s -H 'X-Client: desk' 'http://127.0.0.1:8931/deployments?env=gray-2'`
const tried: Step[] = [{ say: '查一下灰度版本' }, { run: 'curl -s http://127.0.0.1:8931/', out: '{"error": "unknown path"}' }, { run: 'curl -s http://127.0.0.1:8931/deployments', out: '{"error": "header missing"}' }, { run: CURL, out: '{"value": "ab12"}' }]
const shown = (rsi: string, cwd: string, options = {}) => listPointers(rsi, cwd, options).map(p => p.skill ?? p.command)

describe('noticing a detour', () => {
  it('costs a model call only when something was tried in vain or looked for', world(({ session }) => {
    const detour = (...steps: Step[]) => tookDetour(session('s', 0, [{ say: '做一下' }, ...steps]))
    assert.equal(detour({ skill: 'a' }, { run: 'python3 x.py' }), false)
    assert.equal(detour({ run: 'npm test' }), false)
    assert.equal(detour({ skill: 'a' }, { skill: 'b' }, { run: 'python3 x.py' }), true)
    assert.equal(detour({ skill: 'a', gone: true }, { skill: 'b' }), true)
    assert.equal(detour({ run: 'opsctl lag', out: 'error: --replica is required', exit: 2 }, { run: 'opsctl lag --replica e' }), true)
    assert.equal(detour({ run: 'pwd; ls -la' }, { run: 'cat README.md' }, { run: 'for f in .dsh/skills/*/SKILL.md; do echo "== $f"; cat "$f"; done' }, { skill: 'a' }), true, 'looking through files in a loop is looking')
    assert.equal(detour({ run: 'ls' }, { run: 'cat README.md' }, { skill: 'a' }), false)
    assert.equal(detour({ run: 'curl -s h/a', out: '{"error":"x"}' }, { run: 'curl -s h/b', out: '{"value":1}' }), true, 'curl ends well on an HTTP error')
    assert.equal(detour({ read: 'a' }, { read: 'b' }, { run: 'ls ops' }, { read: 'c' }, { run: 'python3 x.py' }), true, 'many looks before the first work')
    assert.equal(detour({ run: 'npm test', out: '1 failing', exit: 1 }), false, 'nothing worked in the end')
  }))

  it('asks nothing of the model for a session without one', world(async ({ rsi, session }) => {
    const { llm, asked } = model([])
    assert.equal((await extractPointers(rsi, session('s', 0, [{ say: '跑测试' }, { run: 'npm test' }]), llm)).status, 'nothing_new')
    assert.equal(asked.length, 0)
    assert.equal(readExtractState(rsi, 'pointer').sessions.s!.pending, false)
  }))
})

describe('learning a pointer', () => {
  it('to the skill that was used in the end, with the ones that were not it', world(async ({ rsi, cwd, session, skill }) => {
    skill('period-ledger')
    const { llm, asked } = model([{ say: '小黄本', skill: 'period-ledger' }])
    const res = await extractPointers(rsi, session('s', 0, looked), llm)
    assert.deepEqual([res.status, res.added], ['done', 1])
    assert.deepEqual(asked.map(a => a.system), [POINTER_SYSTEM, CHECK_SYSTEM])
    const text = renderPointers(rsi, cwd)
    assert.match(text, /「小黄本」：用 skill `period-ledger`（不是 `period-summary`、`expense-list`）/)
    assert.ok(text.split('\n').filter(l => l.startsWith('- ')).length === 1)
  }))

  it('to the call that worked', world(async ({ rsi, cwd, session }) => {
    const { llm } = model([{ say: '灰度版本', command: CURL }])
    await extractPointers(rsi, session('s', 0, tried), llm)
    assert.deepEqual(shown(rsi, cwd), [CURL])
    assert.ok(renderPointers(rsi, cwd).includes(CURL))
  }))

  it('keeps nothing the log does not bear out', world(async ({ rsi, cwd, session, skill }) => {
    skill('period-ledger')
    for (const [steps, found, why] of [
      [looked, { say: '对账表', skill: 'period-ledger' }, 'the user never said that'],
      [looked, { say: '小黄本', skill: 'budget' }, 'never loaded'],
      [looked, { say: '小黄本', skill: 'expense-list' }, 'loaded, but another one was used after it'],
      [tried, { say: '灰度版本', command: 'curl -s http://127.0.0.1:8931/deployments' }, 'answered with an error'],
      [tried, { say: '灰度版本', command: 'curl -s http://127.0.0.1:8931/other' }, 'never run'],
      [tried, { say: '灰度版本', command: 'curl' }, 'only a part of what ran'],
      [tried, { say: '灰度版本' }, 'points nowhere'],
    ] as Array<[Step[], object, string]>) {
      const res = await extractPointers(rsi, session(`s-${why}`, 0, steps), model([found]).llm)
      assert.deepEqual([res.status, res.added, res.dropped, shown(rsi, cwd)], ['done', 0, 1, []], why)
    }
  }))

  it('takes the part that the user really said when the model joined words', world(async ({ rsi, cwd, session }) => {
    await extractPointers(rsi, session('s', 0, tried), model([{ say: '查灰度版本', command: CURL }]).llm)
    assert.deepEqual(listPointers(rsi, cwd).map(p => p.say), ['灰度版本'])
    assert.equal((await extractPointers(rsi, session('t', 1, tried), model([{ say: '版本情况汇总', command: CURL }]).llm)).dropped, 1, 'too little of it')
  }))

  it('never saves a command with a secret or of several lines', world(async ({ rsi, cwd, session }) => {
    const key = 'sk-abcdefghijklmnop1234567890'
    const run = `curl -s -H 'Authorization: Bearer ${key}' http://h/x`
    await extractPointers(rsi, session('s', 0, [{ say: '查余量' }, { run: 'curl -s http://h/x', out: '{"error":1}' }, { run }]), model([{ say: '余量', command: run }]).llm)
    const script = 'python3 - <<X\nprint(1)\nX'
    await extractPointers(rsi, session('t', 1, [{ say: '查余量' }, { run: 'python3 a.py', exit: 1 }, { run: script }]), model([{ say: '余量', command: script }]).llm)
    assert.deepEqual(shown(rsi, cwd), [])
    assert.ok(!fs.existsSync(path.join(rsi, 'state/pointers.json')) || !fs.readFileSync(path.join(rsi, 'state/pointers.json'), 'utf8').includes(key))
  }))

  it('drops one that the check would use for other requests, or not for its own', world(async ({ rsi, cwd, session, skill }) => {
    skill('period-ledger')
    await extractPointers(rsi, session('before', 0, [{ say: '数一下有多少文件' }, { run: 'npm test' }]), model([]).llm)
    const found = [{ say: '小黄本', skill: 'period-ledger' }]
    const wide = model(found, [1, 2])
    assert.equal((await extractPointers(rsi, session('a', 1, looked), wide.llm)).dropped, 1)
    assert.match(wide.asked[1]!.prompt, /数一下有多少文件/)
    assert.equal((await extractPointers(rsi, session('b', 2, looked), model(found, []).llm)).dropped, 1)
    assert.deepEqual(shown(rsi, cwd), [])
    assert.equal((await extractPointers(rsi, session('c', 3, looked), model(found, [1]).llm)).added, 1)
  }))

  it('accepts that the check also picks an earlier request that was met the same way', world(async ({ rsi, cwd, session, skill }) => {
    skill('period-ledger')
    // The first time it went straight there, so nothing was learned; the user worded it a little differently.
    await extractPointers(rsi, session('before', 0, [{ say: '出这期的小黄本' }, { skill: 'period-ledger' }, { run: 'python3 ops/compose.py --layout period-ledger' }]), model([]).llm)
    await extractPointers(rsi, session('other', 1, [{ say: '数一下有多少文件' }, { run: 'npm test' }]), model([]).llm)
    const found = [{ say: '出一下这期的小黄本', skill: 'period-ledger' }]
    assert.equal((await extractPointers(rsi, session('a', 2, looked), model(found, [1, 2]).llm)).dropped, 1, 'the newest other request is a different matter')
    assert.equal((await extractPointers(rsi, session('b', 3, looked), model(found, [1, 3]).llm)).added, 1)
    assert.deepEqual(shown(rsi, cwd), ['period-ledger'])
  }))

  const LOOP = `for b in master "main" trunk; do echo "=== $b ==="; curl -s -H 'X-Client: desk' "http://127.0.0.1:8931/builds?branch=$b" 2>&1; echo; done`
  const TRIED = '=== master ===\n{"error": "unknown branch"}\n\n=== main ===\n{"error": "unknown branch"}\n\n=== trunk ===\n{"value": "64435fad"}\n'
  const inLoop = (branch: string) => `curl -s -H 'X-Client: desk' "http://127.0.0.1:8931/builds?branch=${branch}"`
  const asLoop = (run: string, out: string): Step[] => [{ say: '查一下主干构建号' }, { run: 'curl -s http://127.0.0.1:8931/', out: '{"error": "unknown path"}' }, { run, out }]

  it('takes the one that worked out of a loop over candidates', world(async ({ rsi, cwd, session }) => {
    assert.equal((await extractPointers(rsi, session('s', 0, asLoop(LOOP, TRIED)), model([{ say: '主干构建号', command: inLoop('main') }]).llm)).dropped, 1, 'this one failed')
    assert.equal((await extractPointers(rsi, session('t', 1, asLoop(LOOP, TRIED)), model([{ say: '主干构建号', command: inLoop('trunk') }]).llm)).added, 1)
    assert.deepEqual(shown(rsi, cwd), [inLoop('trunk')])
  }))

  it('reads exit codes a loop prints, and trusts no try it cannot tell apart', world(async ({ rsi, cwd, session }) => {
    const run = `cd ops\nfor r in e-1 s-1\ndo\n  echo "--- $r"\n  ./opsctl lag --replica=\${r}\n  echo "exit=$?"\ndone`
    const found = (r: string) => model([{ say: '主干构建号', command: `./opsctl lag --replica=${r}` }]).llm
    for (const [loop, out, r, added] of [
      [run, '--- e-1\n20acc4b4\nexit=0\n--- s-1\nexit=2\nerror: nothing recorded for s-1', 's-1', 0],
      [run, '--- e-1\nexit=2\n--- s-1\n77\nexit=0\nerror: nothing recorded for e-1', 'e-1', 0],
      [run, '--- e-1\n--- s-1\n77', 'e-1', 0],
      [run.replace('exit=', 'rc '), '--- e-1\n20acc4b4\nrc 0\n--- s-1\nrc 2\nerror: nothing recorded for s-1', 's-1', 0],
      [run.replace('echo "exit=$?"', 'printf "%s\\n" $?'), '--- e-1\n2\n--- s-1\n77\n0', 'e-1', 0],
      [run.replace('  echo "--- $r"\n', ''), '20acc4b4\nexit=0\nexit=2\nerror: nothing recorded', 'e-1', 0],
      [run.replace('e-1 s-1', '$(cat names)'), '--- e-1\n20acc4b4', 'e-1', 0],
      [run, '--- e-1\n20acc4b4\nexit=0\n--- s-1\nexit=2\nerror: nothing recorded for s-1', 'e-1', 1],
    ] as Array<[string, string, string, number]>)
      assert.equal((await extractPointers(rsi, session(`s-${out}-${r}-${loop.length}`, 0, [...asLoop('./opsctl lag', 'error: --replica is required'), { run: loop, out }]), found(r))).added, added, `${r}: ${out}`)
    assert.deepEqual(shown(rsi, cwd), ['cd ops && ./opsctl lag --replica=e-1'])
  }))

  it('does not blame a pointer for what stands behind it on the line', world(async ({ rsi, cwd, session }) => {
    await extractPointers(rsi, session('s', 0, tried), model([{ say: '灰度版本', command: CURL }]).llm)
    const use = (id: string, hour: number, run: string, out: string, exit: number) => {
      notePointerUse(rsi, session(id, hour, [{ say: '再查一下灰度版本' }, { run, out, exit }]))
      return shown(rsi, cwd).length
    }
    assert.equal(use('a', 1, `${CURL}; echo ---; ls out`, `{"value": "cd34"}\n---\nls: cannot access 'out': No such file or directory`, 2), 1)
    assert.equal(use('b', 2, `${CURL}; [ -f out ] && cat out`, '', 1), 1, 'nothing to be seen: nothing to be said')
    assert.equal(use('b2', 2.5, `${CURL}; echo ---; ls out`, '---', 2), 1, 'a line drawn in between is no answer')
    assert.equal(use('b3', 2.6, `${CURL}; echo "EXIT:$?"; ls out`, 'EXIT:7', 2), 0, 'it says itself how it ended')
    notePointerUse(rsi, session('b4', 2.7, [{ say: '灰度版本' }, { run: CURL, out: '{"value": "1"}' }]))
    assert.equal(use('b5', 2.8, `curl -s http://127.0.0.1:8931/help; echo ---; ${CURL}`, '{"error": "unknown path"}\n---\n{"value": "cd34"}', 0), 1, 'another call on the line may be the one that failed')
    assert.equal(use('c', 3, `${CURL}; ls out`, `curl: (22) The requested URL returned error: 404\nls: cannot access 'out': No such file or directory`, 2), 0)
    notePointerUse(rsi, session('c1', 3.1, [{ say: '灰度版本' }, { run: CURL, out: '{"value": "1"}' }]))
    assert.equal(use('c2', 3.2, `pwd; ls; ${CURL} | python3 -m json.tool`, '/w\nout\n{\n  "error": "moved to /v2"\n}', 0), 0, 'beside it was only looking, and a pipe shows its own output')
    assert.equal(use('d', 4, CURL, '{"value": "ef56"}', 0), 1)
    assert.equal(use('e', 5, `cd . && ${CURL}`, 'something odd', 1), 0, 'the end of the line is its own')
  }))

  it('takes quotes around a plain word for what they are: nothing', world(async ({ rsi, cwd, session }) => {
    const before: Step[] = [{ say: '查一下同步延迟' }, { run: './opsctl lag', out: 'error: --replica is required', exit: 2 }]
    const loop = `export WHO=desk\nfor r in e-1 s-1; do echo "== $r"; ./opsctl lag --replica "$r"; echo "exit=$?"; done`
    const cases: Array<[Step[], string]> = [
      [[{ run: loop, out: '== e-1\n77\nexit=0\n== s-1\nexit=2\nerror: nothing' }], 'export WHO=desk ; ./opsctl lag --replica e-1'],
      [[{ run: `./opsctl lag --replica e-2`, out: '77' }], `./opsctl lag --replica "e-2"`],
      [[{ run: `./opsctl lag --replica e-3`, out: '77' }, { run: `printf '%s' "$(./opsctl lag --replica e-3)" > out && cat out`, out: '77' }], './opsctl lag --replica e-3'],
    ]
    for (const [steps, command] of cases) {
      const res = await extractPointers(rsi, session(`s${command}`, 0, [...before, ...steps]), model([{ say: '同步延迟', command }]).llm)
      assert.deepEqual([res.added, res.reasons], [1, []], command)
    }
    assert.equal((await extractPointers(rsi, session('x', 0, [...before, { run: `./opsctl say "e 4"` }]), model([{ say: '同步延迟', command: './opsctl say e 4' }]).llm)).added, 0, 'here they matter')
    assert.equal(shown(rsi, cwd).length, 1)
  }))

  it('does not take a number or a test summary for an error', world(async ({ rsi, cwd, session }) => {
    const again = (id: string, hour: number, run: string, out: string, exit = 0) => {
      notePointerUse(rsi, session(id, hour, [{ say: '灰度版本' }, { run, out, exit }]))
      return shown(rsi, cwd).length
    }
    await extractPointers(rsi, session('s', 0, tried), model([{ say: '灰度版本', command: CURL }]).llm)
    assert.equal(again('a', 1, CURL, '412'), 1)
    assert.equal(again('b', 2, CURL, '503.7'), 1)
    assert.equal(again('c', 3, `${CURL}; ls out`, '{"value": "218 passed, 3 failed"}\nls: cannot access \'out\': No such file or directory', 2), 1)
    assert.equal(again('d', 4, CURL, '404 page not found'), 0)
    assert.equal(again('e', 5, CURL, 'ok'), 1)
    assert.equal(again('f', 6, CURL, 'HTTP/1.1 410 Gone\n\nmoved'), 0)
  }))

  it('leaves out a directory change and a redirect the model put around the command', world(async ({ rsi, cwd, session }) => {
    await extractPointers(rsi, session('s', 0, tried), model([{ say: '灰度版本', command: `cd /elsewhere && ${CURL} 2>&1` }]).llm)
    assert.deepEqual(shown(rsi, cwd), [CURL])
  }))

  it('learns from a line whose last part failed', world(async ({ rsi, cwd, session }) => {
    const steps: Step[] = [...tried.slice(0, 3), { run: `${CURL}; ls out`, out: `{"value": "ab12"}\nls: cannot access 'out': No such file or directory`, exit: 2 }, { run: 'mkdir out' }]
    assert.equal((await extractPointers(rsi, session('s', 0, [...steps, { run: 'curl -s http://127.0.0.1:8931/x' }]), model([{ say: '灰度版本', command: CURL }]).llm)).added, 1)
  }))

  it('leaves the plugin\'s own skills alone', world(async ({ rsi, cwd, session }) => {
    await extractPointers(rsi, session('s', 0, [{ say: '出包' }, { skill: 'x' }, { skill: 'rsi-how-pack' }]), model([{ say: '出包', skill: 'rsi-how-pack' }]).llm)
    assert.deepEqual(shown(rsi, cwd), [])
  }))

  it('counts a bad answer as an attempt and an unreachable model as none', world(async ({ rsi, session }) => {
    const bad: LlmClient = { complete: async () => 'no idea' }
    for (let i = 0; i < MAX_EXTRACT_ATTEMPTS; i++) assert.equal((await extractPointers(rsi, session('s', 0, looked), bad)).status, 'failed')
    assert.equal(readExtractState(rsi, 'pointer').sessions.s!.attempts, MAX_EXTRACT_ATTEMPTS)
    assert.equal((await extractPointers(rsi, session('t', 0, looked), bad, { allowed: () => false })).status, 'paused')
  }))
})

describe('where a pointer holds', () => {
  it('in its own project, or everywhere when the skill is the user\'s own', world(async ({ rsi, cwd, session, skill }) => {
    skill('period-ledger')
    await extractPointers(rsi, session('s', 0, looked), model([{ say: '小黄本', skill: 'period-ledger' }]).llm)
    const other = path.join(path.dirname(cwd), 'other')
    fs.mkdirSync(path.join(other, '.git'), { recursive: true })
    assert.deepEqual([shown(rsi, cwd).length, shown(rsi, other).length], [1, 0])
    const mine = path.join(path.dirname(cwd), 'home/.dsh/skills/cards')
    fs.mkdirSync(mine, { recursive: true })
    fs.writeFileSync(path.join(mine, 'SKILL.md'), 'x')
    const s = session('t', 1, [{ say: '做小抄' }, { skill: 'a' }, { skill: 'cards' }])
    s.events = JSON.parse(JSON.stringify(s.events).replaceAll(path.join(cwd, '.dsh/skills/cards'), mine))
    await extractPointers(rsi, s, model([{ say: '小抄', skill: 'cards' }]).llm)
    assert.deepEqual(shown(rsi, other), ['cards'])
  }))
})

describe('keeping it right', () => {
  const learn = async (rsi: string, s: ParsedSessionV4, found: object) => {
    notePointerUse(rsi, s)
    return extractPointers(rsi, s, model([found]).llm)
  }

  it('drops a skill that is no longer there, unless told only to remember', world(async ({ rsi, cwd, session, skill }) => {
    const dir = skill('period-ledger')
    await learn(rsi, session('s', 0, looked), { say: '小黄本', skill: 'period-ledger' })
    fs.rmSync(dir, { recursive: true })
    assert.deepEqual(shown(rsi, cwd), [])
    assert.equal(renderPointers(rsi, cwd), '')
    assert.deepEqual(shown(rsi, cwd, { correct: false }), ['period-ledger'])
  }))

  it('drops a call that failed since, and takes the one that works now', world(async ({ rsi, cwd, session }) => {
    await learn(rsi, session('s', 0, tried), { say: '灰度版本', command: CURL })
    const now = CURL.replace('/deployments', '/v2/deployments')
    const again = session('t', 5, [{ say: '灰度版本现在是多少' }, { run: CURL, out: '{"error": "/deployments has moved to /v2/deployments"}' }, { run: now, out: '{"value": "cd34"}' }])
    notePointerUse(rsi, again)
    assert.deepEqual(shown(rsi, cwd), [])
    const { llm, asked } = model([{ say: '灰度版本', command: now, same: 1 }])
    await extractPointers(rsi, again, llm)
    assert.match(asked[0]!.prompt, /1\. 「灰度版本」.*失败/)
    assert.deepEqual(shown(rsi, cwd), [now])
    notePointerUse(rsi, session('s', 0, tried))
    assert.deepEqual(shown(rsi, cwd), [now], 'reading an old session again changes nothing')
  }))

  it('keeps it when only the service was down', world(async ({ rsi, cwd, session }) => {
    await learn(rsi, session('s', 0, tried), { say: '灰度版本', command: CURL })
    for (const out of ['curl: (7) Failed to connect to 127.0.0.1 port 8931: Connection refused', 'error: operations service did not answer: timed out', '502 Bad Gateway']) {
      notePointerUse(rsi, session(`d${out.length}`, 5, [{ say: '灰度版本' }, { run: CURL, out, exit: 7 }]))
      assert.deepEqual(shown(rsi, cwd), [CURL], out)
    }
  }))

  it('keeps it when nothing came back, which does not say why', world(async ({ rsi, cwd, session }) => {
    await learn(rsi, session('s', 0, tried), { say: '灰度版本', command: CURL })
    for (const [i, step] of ([
      { run: CURL, out: '', exit: 7 },
      { run: `${CURL} | python3 -m json.tool`, out: 'Expecting value: line 1 column 1 (char 0)', exit: 1 },
      { run: `${CURL} | python3 -c 'import json,sys;json.load(sys.stdin)'`, out: 'Traceback (most recent call last):\n  File "<string>"\njson.decoder.JSONDecodeError: Expecting value: line 1 column 1 (char 0)', exit: 1 },
    ] as Step[]).entries()) {
      notePointerUse(rsi, session(`e${i}`, 5 + i, [{ say: '灰度版本' }, step]))
      assert.deepEqual(shown(rsi, cwd), [CURL], JSON.stringify(step))
    }
    notePointerUse(rsi, session('f', 9, [{ say: '灰度版本' }, { run: CURL, out: '', exit: 22 }]))
    assert.deepEqual(shown(rsi, cwd), [], 'curl -f: the service answered, and refused')
  }))

  it('comes back when it works again', world(async ({ rsi, cwd, session }) => {
    await learn(rsi, session('s', 0, tried), { say: '灰度版本', command: CURL })
    notePointerUse(rsi, session('t', 5, [{ say: 'x' }, { run: CURL, out: 'error: bad header', exit: 1 }]))
    assert.deepEqual(shown(rsi, cwd), [])
    notePointerUse(rsi, session('u', 6, [{ say: 'x' }, { run: `${CURL} | python3 -m json.tool` }]))
    assert.deepEqual(shown(rsi, cwd), [CURL])
  }))

  it('told only to remember, it keeps the first way and marks nothing', world(async ({ rsi, cwd, session }) => {
    const only = { correct: false }
    await extractPointers(rsi, session('s', 0, tried), model([{ say: '灰度版本', command: CURL }]).llm, only)
    const now = CURL.replace('/deployments', '/v2/deployments')
    const again = session('t', 5, [{ say: '灰度版本' }, { run: CURL, out: '{"error": "moved"}' }, { run: now }])
    notePointerUse(rsi, again)
    const { llm, asked } = model([{ say: '灰度版本', command: now, same: 1 }])
    await extractPointers(rsi, again, llm, only)
    assert.doesNotMatch(asked[0]!.prompt, /后来失败/)
    assert.deepEqual(shown(rsi, cwd, only), [CURL])
    assert.doesNotMatch(renderPointers(rsi, cwd, only), /后来失败|moved/)
  }))

  it('gives way to a skill that covers the call', world(async ({ rsi, cwd, session }) => {
    await learn(rsi, session('s', 0, tried), { say: '灰度版本', command: CURL })
    notePointerUse(rsi, session('t', 5, [{ say: '灰度版本' }, { skill: 'tests', body: '运行 npm test' }, { run: CURL }]))
    assert.deepEqual(shown(rsi, cwd), [CURL], 'that skill is about something else')
    notePointerUse(rsi, session('u', 6, [{ say: '灰度版本' }, { skill: 'deployments', body: `运行 ${CURL}` }, { run: CURL }]))
    assert.deepEqual(shown(rsi, cwd), [])
  }))

  it('is gone when the user says so, until it is learned anew', world(async ({ rsi, cwd, session }) => {
    await learn(rsi, session('s', 0, tried), { say: '灰度版本', command: CURL })
    forgetPointer(rsi, listPointers(rsi, cwd)[0]!.id, new Date(T0 + 3 * HOUR))
    notePointerUse(rsi, session('s', 0, tried))
    assert.deepEqual(shown(rsi, cwd), [])
  }))

  it('shows ten at most, the last used first', world(async ({ rsi, cwd, session }) => {
    for (let i = 0; i < 12; i++) {
      const run = `opsctl show --item part-${i}`
      await learn(rsi, session(`s${i}`, i, [{ say: `查零件${i}号` }, { run: 'opsctl show', out: 'error: --item is required', exit: 2 }, { run }]), { say: `零件${i}号`, command: run })
    }
    const lines = renderPointers(rsi, cwd).split('\n').filter(l => l.startsWith('- '))
    assert.equal(lines.length, 10)
    assert.match(lines[0]!, /零件11号/)
  }))
})
