/** How to log in to the user's machines, learned from connections that really worked. */
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { accessPath, forgetLogin, learnLogins, listLogins, nameLogins, renderLogins } from '../src/evolution/machine-access.ts'
import type { LlmClient } from '../src/evolution/llm-client.ts'
import { loginAttempts } from '../src/extractor/logins.ts'
import type { ParsedSessionV4 } from '../src/sessions/reader.ts'

const DAY = 24 * 60 * 60 * 1000
const T0 = Date.parse('2026-12-01T00:00:00Z')
const at = (day: number) => new Date(T0 + day * DAY)

type Step = [command: string, output?: string, exit?: number]
function session(id: string, day: number, steps: Step[], user: string[] = []): ParsedSessionV4 {
  const time = T0 + day * DAY
  const events = [
    ...user.map(text => ({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })),
    ...steps.flatMap(([command, output = 'ok', exit = 0], i) => [
      { type: 'tool/call', data: { callId: `c${i}`, name: 'bash', arguments: JSON.stringify({ command }) } },
      { type: 'tool/result', data: { message: { toolCallId: `c${i}`, content: [{ type: 'text', text: `${output}\n[exit code: ${exit}]` }] } } },
    ]),
  ].map((e, i) => ({ ...e, seq: i + 1, time: time + i * 1000 }))
  return { header: { version: 4, id, createdAt: time, cwd: '/p', delegationDepth: 0 }, inheritedCutoffSeq: -1, events } as unknown as ParsedSessionV4
}

function withDir(fn: (dir: string) => void | Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-access-'))
    try {
      await fn(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}
const commands = (dir: string, day = 20) => listLogins(dir, at(day)).map(l => l.command)
const refused = (host: string, port = 22): [string, number] => [`ssh: connect to host ${host} port ${port}: Connection refused`, 255]
const denied = (who: string): [string, number] => [`${who}: Permission denied (publickey,password).`, 255]

describe('reading a login from a command and its result', () => {
  const read = (...step: Step) => loginAttempts(session('s', 0, [step])).map(a => [a.command, a.ok])

  it('takes address, port, user, key and jump host from what was run', () => {
    for (const [command, expected] of [
      ['ssh -p 10122 dev@10.0.0.5 "ls; ssh other"', 'ssh -p 10122 dev@10.0.0.5'],
      ['cd /x && ssh -o BatchMode=yes -i ~/.ssh/k dev@h.example.com uptime 2>&1 | tail -2', 'ssh -i ~/.ssh/k dev@h.example.com'],
      ['ssh -tt -p2222 -l dev h -- ls', 'ssh -p 2222 dev@h'],
      ['ssh box17', 'ssh box17'],
      ['ssh h -p 23 ls', 'ssh -p 23 h'],
      ['ssh -J dev@jump:2200 dev@10.1.0.2 id', 'ssh -J dev@jump:2200 dev@10.1.0.2'],
      ['KEY=$HOME/.ssh/k2; ssh -i "$KEY" dev@h ls', 'ssh -i ~/.ssh/k2 dev@h'],
      ['timeout 20 ssh dev@h ls', 'ssh dev@h'],
      ['scp -q -P 10122 a.sh dev@10.0.0.5:/tmp/', 'ssh -p 10122 dev@10.0.0.5'],
      ["sshpass -p 'x1y2z3' ssh root@h ls", 'ssh root@h'],
      ["ssh dev@h bash -s <<'EOF'\nssh nobody@nowhere\nEOF", 'ssh dev@h'],
    ] as const) assert.deepEqual(read(command), [[expected, true]], command)
  })

  it('ignores what is not a login or not known', () => {
    for (const step of [
      ['env | grep ssh'], ['env A=b # ssh'], ['timeout; sshpass; nohup ssh'], ['ssh -V'], ['ssh -G box17'], ['ssh -T git@github.com'], ['echo "ssh dev@h"'], ['ssh $HOST ls'], ['ssh-keygen -t ed25519'], ['cat ~/.ssh/config'],
      ['ssh dev@h true 2>/dev/null; echo $?', '255'], ['ssh dev@h ls', 'bash: ssh: command not found', 127], ['timeout 5 ssh dev@h ls', '', 124], ['test -f x && ssh dev@h ls', '', 1],
    ] as Step[]) assert.deepEqual(read(...step), [], step[0])
  })

  it('tells a failed connection from a failed command', () => {
    assert.deepEqual(read('ssh dev@h "grep x y"', '', 1), [['ssh dev@h', true]])
    assert.deepEqual(read('ssh dev@h "cat /root/x"', 'cat: /root/x: Permission denied', 1), [['ssh dev@h', true]])
    assert.deepEqual(read('ssh dev@h ls', '', 255), [['ssh dev@h', false]])
    assert.deepEqual(read('ssh dev@h ls | head', refused('h')[0], 0), [['ssh dev@h', false]])
    assert.deepEqual(read('ssh dev@h ls || true', denied('dev@h')[0], 0), [['ssh dev@h', false]])
    assert.deepEqual(read('ssh a ls; ssh dev@b ls', refused('b')[0], 255), [['ssh dev@b', false]])
    assert.deepEqual(read('ssh a ls; ssh dev@b ls'), [['ssh a', true], ['ssh dev@b', true]])
  })
})

describe('remembered logins', () => {
  it('keeps only what worked, in a file that is never synced', withDir(dir => {
    learnLogins(dir, session('s1', 0, [['ssh root@h ls', ...denied('root@h')], ['ssh -p 2222 dev@h ls']]))
    assert.deepEqual(commands(dir), ['ssh -p 2222 dev@h'])
    assert.equal(path.relative(dir, accessPath(dir)).split(path.sep)[0], 'state')
    assert.equal(fs.statSync(accessPath(dir)).mode & 0o077, 0)
  }))

  const changes: Array<[string, Step, Step, string]> = [
    ['port', ['ssh dev@h ls', ...refused('h')], ['ssh -p 2222 dev@h ls'], 'ssh -p 2222 dev@h'],
    ['user', ['ssh dev@h ls', ...denied('dev@h')], ['ssh ops@h ls'], 'ssh ops@h'],
    ['key', ['ssh dev@h ls', ...denied('dev@h')], ['ssh -i ~/.ssh/new dev@h ls'], 'ssh -i ~/.ssh/new dev@h'],
  ]
  for (const [what, failed, worked, expected] of changes) {
    it(`replaces the login when the ${what} changed, in whatever order sessions are read`, withDir(async dir => {
      const sessions = [session('s1', 0, [['ssh dev@h ls']]), session('s2', 5, [failed, worked])]
      for (const order of [sessions, [...sessions].reverse(), [...sessions, ...sessions]]) {
        fs.rmSync(accessPath(dir), { force: true })
        for (const s of order) learnLogins(dir, s)
        assert.deepEqual(commands(dir), [expected])
      }
    }))
  }

  it('keeps a login that failed while nothing else is known, and says so', withDir(dir => {
    learnLogins(dir, session('s1', 0, [['ssh dev@h ls']]))
    learnLogins(dir, session('s2', 5, [['ssh dev@h ls', 'ssh: connect to host h port 22: Operation timed out', 255]]))
    assert.match(renderLogins(dir, at(6)), /`ssh dev@h`.*2026-12-06.*连接超时/)
    assert.equal(renderLogins(dir, at(60)), '')
    learnLogins(dir, session('s3', 7, [['ssh dev@h ls']]))
    assert.doesNotMatch(renderLogins(dir, at(8)), /失败/)
  }))

  it('does not give up an account because the network was down', withDir(dir => {
    learnLogins(dir, session('s1', 0, [['ssh dev@h ls'], ['ssh ops@h ls']]))
    learnLogins(dir, session('s2', 5, [['ssh dev@h ls', ...refused('h')], ['ssh ops@h ls']]))
    assert.deepEqual(commands(dir).sort(), ['ssh dev@h', 'ssh ops@h'])
    assert.doesNotMatch(renderLogins(dir, at(6)), /失败/)
  }))

  it('only collects when self-correction is off', withDir(dir => {
    learnLogins(dir, session('s1', 0, [['ssh dev@h ls']]))
    learnLogins(dir, session('s2', 5, [['ssh dev@h ls', ...refused('h')], ['ssh -p 2222 dev@h ls']]))
    const text = renderLogins(dir, at(6), { correct: false })
    assert.match(text, /`ssh -p 2222 dev@h`\n- `ssh dev@h`$/)
    assert.doesNotMatch(text, /失败/)
  }))

  it('keeps machines behind one address apart', withDir(dir => {
    learnLogins(dir, session('s1', 0, [['ssh -p 1001 dev@h ls'], ['ssh -p 1002 dev@h ls']]))
    assert.equal(commands(dir).length, 2)
  }))

  it('forgets on request until it is used again', withDir(dir => {
    learnLogins(dir, session('s1', 0, [['ssh dev@h ls']]))
    forgetLogin(dir, listLogins(dir, at(1))[0]!.id, at(1))
    learnLogins(dir, session('s1', 0, [['ssh dev@h ls']])) // read again, not used again
    assert.deepEqual(commands(dir), [])
    learnLogins(dir, session('s2', 2, [['ssh dev@h ls']]))
    assert.deepEqual(commands(dir), ['ssh dev@h'])
  }))

  it('never holds a password, and suggests a key instead', withDir(dir => {
    learnLogins(dir, session('s1', 0, [["sshpass -p 'Kx7mQ2wz9' ssh -p 2222 root@h ls"]], ['root 密码 Kx7mQ2wz9']))
    assert.ok(!fs.readFileSync(accessPath(dir), 'utf8').includes('Kx7mQ2wz9'))
    assert.match(renderLogins(dir, at(1)), /ssh-copy-id -p 2222 root@h/)
    // Only along with asking for the password, not whenever the machine is used.
    assert.match(renderLogins(dir, at(1)), /只在需要用户输密码时/)
    assert.doesNotMatch(renderLogins(dir, at(1)), /用到这台时告诉用户/)
    learnLogins(dir, session('s2', 2, [['ssh -p 2222 root@h ls']]))
    assert.doesNotMatch(renderLogins(dir, at(3)), /ssh-copy-id/)
  }))

  it('is not put off by a machine name that looks like a password', withDir(dir => {
    learnLogins(dir, session('s1', 0, [['ssh -i ~/.ssh/db0412_ecs root@10.0.0.5 ls']], ['db0412 的密码我忘了，用密钥登录']))
    assert.deepEqual(commands(dir), ['ssh -i ~/.ssh/db0412_ecs root@10.0.0.5'])
  }))

  it('remembers who has to type the sudo password', withDir(dir => {
    learnLogins(dir, session('s1', 0, [['ssh dev@h "sudo -n systemctl restart x"', 'sudo: a password is required', 1]]))
    assert.match(renderLogins(dir, at(1)), /sudo.*用户/)
    learnLogins(dir, session('s2', 2, [['ssh dev@h "sudo systemctl restart x"']]))
    assert.doesNotMatch(renderLogins(dir, at(3)), /sudo/)
  }))
})

describe('what the user calls a machine', () => {
  const llm = (answer: unknown) => {
    const prompts: string[] = []
    return { prompts, client: { complete: async (_s: string, m: readonly { content: string }[]) => (prompts.push(m[0]!.content), JSON.stringify(answer)) } as LlmClient }
  }
  const learn = async (dir: string, s: ParsedSessionV4, answer: unknown) => {
    learnLogins(dir, s)
    const { client, prompts } = llm(answer)
    await nameLogins(dir, s, client)
    return prompts
  }

  it('is taken from the user, never invented', withDir(async dir => {
    const s = session('s1', 0, [['ssh dev@10.0.0.5 ls']], ['去测试机 10.0.0.5 看看日志'])
    await learn(dir, s, [{ id: 1, name: '预发环境' }])
    assert.equal(listLogins(dir, at(1))[0]!.name, undefined)
    const prompts = await learn(dir, s, [{ id: 1, name: '测试机' }])
    assert.match(prompts[0]!, /ssh dev@10\.0\.0\.5/)
    assert.match(renderLogins(dir, at(1)), /- 测试机：`ssh dev@10\.0\.0\.5`/)
    assert.deepEqual(await learn(dir, s, []), []) // named: not asked again
  }))

  it('has to tell machines apart', withDir(async dir => {
    const said = ['新服务器、这台服务器、那台 机器、我的服务器、the server、My Server、this machine、客户的主机']
    for (const [i, name] of ['这台服务器', '那台 机器', '我的服务器', 'the server', 'My Server', 'this machine'].entries()) {
      const s = session(`g${i}`, i, [[`ssh dev@10.0.1.${i} ls`]], said)
      await learn(dir, s, [{ id: 1, name }])
      assert.equal(listLogins(dir, at(i + 1))[0]!.name, undefined, name)
    }
    for (const [i, name] of ['新服务器', '客户的主机'].entries()) {
      await learn(dir, session(`n${i}`, 10 + i, [[`ssh dev@10.0.2.${i} ls`]], said), [{ id: 1, name }])
      assert.equal(listLogins(dir, at(11 + i))[0]!.name, name)
    }
  }))

  it('moves the name when the machine moved to another address', withDir(async dir => {
    await learn(dir, session('s1', 0, [['ssh dev@10.0.0.5 ls']], ['去测试机看看日志']), [{ id: 1, name: '测试机' }])
    await learn(dir, session('s2', 5, [['ssh dev@10.0.0.5 ls', ...refused('10.0.0.5')], ['ssh dev@10.0.0.9 ls']], ['地址换了，用 10.0.0.9']), [{ id: 1, name: '测试机' }])
    assert.deepEqual(listLogins(dir, at(6)).map(l => [l.name, l.command]), [['测试机', 'ssh dev@10.0.0.9']])
  }))

  it('is not asked for when the user said nothing, and only a few times otherwise', withDir(async dir => {
    assert.deepEqual(await learn(dir, session('s1', 0, [['ssh dev@h ls']]), []), [])
    let asked = 0
    for (let i = 1; i < 6; i++) asked += (await learn(dir, session(`s${i}`, i, [['ssh dev@h ls']], ['看看日志']), [])).length
    assert.equal(asked, 3)
  }))

  it('never sends a password', withDir(async dir => {
    const prompts = await learn(dir, session('s1', 0, [["SSHPASS=Kx7mQ2wz9 sshpass -e ssh root@h ls"]], ['测试机 h root Kx7mQ2wz9']), [{ id: 1, name: '测试机' }])
    assert.ok(prompts.length === 1 && !prompts[0]!.includes('Kx7mQ2wz9'))
  }))
})
