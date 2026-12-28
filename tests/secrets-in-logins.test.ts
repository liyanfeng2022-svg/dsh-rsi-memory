/** Passwords the way people really type them, in chat and in login commands. */
import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { redactSensitiveText } from '../src/extractor/redact.ts'
import { harvestSessionSecrets } from '../src/extractor/secret-harvest.ts'
import { extractUserStatements } from '../src/extractor/statements.ts'
import { buildReplayContext } from '../src/evolution/probe.ts'
import type { ParsedSessionV4 } from '../src/sessions/reader.ts'

const P = 'Kx7mQ2wz9'

function session(user: string[], commands: string[] = []): ParsedSessionV4 {
  const events = [
    ...user.map(text => ({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })),
    ...commands.map((command, i) => ({ type: 'tool/call', data: { callId: `c${i}`, name: 'bash', arguments: JSON.stringify({ command }) } })),
  ].map((e, i) => ({ ...e, seq: i + 1, time: 1000 + i }))
  return { header: { version: 4, id: 's', createdAt: 1000, cwd: '/p', delegationDepth: 0, agentPreset: 'default' }, inheritedCutoffSeq: -1, events } as unknown as ParsedSessionV4
}

describe('passwords in commands', () => {
  for (const command of [
    `export SSHPASS='${P}'\nsshpass -e ssh dev@10.0.0.5`, `SSHPASS=${P} sshpass -e ssh dev@h`, `sshpass -p${P} ssh dev@h`, `sshpass -p '${P}' ssh dev@h`,
    `sudo -S ls <<< '${P}'`, `echo ${P} | sudo -S ls`, `mysql -uroot -p${P} db`, `mysql --password=${P} db`, `redis-cli -a ${P} ping`,
    `curl -u admin:${P} http://h/x`, `docker login -u me -p ${P} reg.example.com`, `expect -c 'spawn ssh h; expect "word:"; send "${P}\\r"'`, `PGPASSWORD=${P} psql`,
    `curl -d '{"user":"root","password":"${P}"}' http://h`, `curl -d "{\\"password\\": \\"${P}\\", \\"a\\": 1}" http://h`,
  ]) {
    it(command.replace(/\n/g, ' ; '), () => {
      assert.deepEqual(harvestSessionSecrets(session([], [command])), [P])
      assert.ok(!redactSensitiveText(command).includes(P))
    })
  }

  it('leaves commands without a password alone', () => {
    for (const command of [
      'ssh -p 2222 -i ~/.ssh/id dev@10.0.0.5 "ls -la"', 'sshpass -e ssh dev@h', 'export SSHPASS="$(security find-generic-password -w)"', 'mysql -u root -p db',
      'docker run -p 8080:80 nginx1', 'mkdir -p src/abc123', 'curl -u "$USER:$PASS" http://h', 'sudo ls', 'git commit -m "password: 见文档"', 'python3 -c "f(password=args.password, pwd=os.getcwd())"', 'grep -n "password: string" a.ts', 'echo "$PASSWORD"', 'curl -d \'{"password":"$P"}\' http://h', 'python3 -u run1.py',
    ]) {
      assert.deepEqual(harvestSessionSecrets(session([], [command])), [], command)
      assert.equal(redactSensitiveText(command), command)
    }
  })
})

describe('passwords in chat', () => {
  for (const [text, secret] of [
    [`密码 ${P}`, P], [`用户名 dev 密码${P}`, P], [`登录服务器 10.0.0.5，root/${P}`, P], [`服务器 root ${P}`, P], [`10.0.0.5 root ${P} 22`, P],
    [`测试机 10.0.0.5 端口 22 账号 dev ${P}`, P], [`pass: ${P}`, P], ['密码是 123456', '123456'], ['密码是abcdefgh', 'abcdefgh'], ['登录密码：admin@2024', 'admin@2024'],
    ['ssh root@10.0.0.5\nabc12345', 'abc12345'], ['登录信息：10.0.0.5:22 / root / a1b2c3d4e5', 'a1b2c3d4e5'], ['用a1b2c3d4e5登录那台服务器', 'a1b2c3d4e5'],
  ] as const) {
    it(text.replace(/\n/g, ' ⏎ '), () => assert.deepEqual(harvestSessionSecrets(session([text])), [secret]))
  }

  it('leaves host names, paths, versions and ordinary words alone', () => {
    for (const text of [
      '登录服务器 db0412 看看日志', '在 10.0.0.5 上装 python3.12 和 ubuntu22', '服务器 root 账号由我来执行', '登录后把 src/a1b2.ts 部署过去', '密码为空时要报错', '密码是必填项', 'max token: 4096',
      'password: string', '忘记密码的页面改成 v2', '把 dev@10.0.0.5:/opt/app1 同步下来', '提交 a1b2c3d 部署到服务器', '登录接口用 OAuth2，返回 HTTP401', '服务器上的 iPhone15 截图',
      'ssh 上跑测试\npass src/loginForm/check.test.ts:12:ok\n12:Aa_PASS=\n3:Port=web-a1', '服务器装 left-pad@1.3.0',
      'root@iZ2zeab12Cd9xZ:~# ls\niZ2zeab12Cd9xZ 上没有日志', '服务器日志 2026-12-01T08:00:01.123Z pid=48211 maxSize=-1073741824', 'ssh 上的任务 snapBuildImage-P-20261201-12a3 失败了',
    ]) assert.deepEqual(harvestSessionSecrets(session([text])), [], text)
  })

  it('does not take a name used in a login command for a password', () => {
    assert.deepEqual(harvestSessionSecrets(session(['ssh 登录 dev2 Prod3Host'], ['ssh dev2@Prod3Host uptime'])), [])
  })
})

describe('anything password-like near a mention of a password', () => {
  for (const text of [
    `账密 root:${P}@10.0.0.5`, `密码改成${P}了`, '密码改成 sunshine 了', `密码还是${P}`, `帐号：root\n密　码：${P}`, `服务器 root\n密码\n${P}`,
    `echo "dev:${P}" | chpasswd`, `echo hunterxx | passwd --stdin dev`, `chpasswd <<< "dev:${P}"`, `plink -pw ${P} root@h ls`, `mongosh -u admin -p ${P} --host h`,
    `python3 -c "c=pexpect.spawn('ssh root@h'); c.sendline('${P}')"`, `lftp -u root,${P} sftp://h`, `smbclient //h/x -U dev%${P}`,
  ]) {
    it(text.replace(/\n/g, ' ⏎ '), () => {
      const secret = [P, 'a1b2c3d4e5', 'sunshine', 'hunterxx'].find(s => text.includes(s))!
      assert.ok(harvestSessionSecrets(session([text])).includes(secret))
      assert.ok(!redactSensitiveText(text).includes(secret))
    })
  }

  it('includes commands that log in, and short messages while logging in', () => {
    for (const command of [`ftp -n h <<EOF\nuser root ${P}\nEOF`, `su - dev <<< '${P}'`, `openssl enc -k ${P} -in a`, `x.py --user root --pwd ${P}`, `cat > ~/.pgpass <<E\nh:5432:db:app:${P}\nE`])
      assert.ok(harvestSessionSecrets(session([], [command])).includes(P), command)
    assert.deepEqual(harvestSessionSecrets(session(['试试 a1b2c3d4e5，不行再告诉我'], ['ssh root@h ls'])), ['a1b2c3d4e5'])
    assert.deepEqual(harvestSessionSecrets(session(['试试 a1b2c3d4e5，不行再告诉我'], ['git show'])), [])
    assert.deepEqual(harvestSessionSecrets(session(['去 db0412 看看日志'], ['ssh -i ~/.ssh/k root@h ls'])), [])
  })

  it('keeps what a rule about passwords is made of', () => {
    for (const text of [
      '密码登录改为 ed25519 密钥', '密码用 argon2id 哈希，不要用 md5', '密码错误返回 HTTP401', '密码放在 ~/.config/app2/env 里', '密码框的测试在 login-form.test.ts:120', '忘记密码页升级到 v2.13.0，超时 30000ms',
      'sudo 密码由用户自己在终端输入', '数据库密码从环境变量 DB_PASSWORD 读取，端口 5432', 'web01 和 web02 的密码由运维保管',
    ]) assert.equal(redactSensitiveText(text), text)
  })
})

describe('a password the user never calls one', () => {
  const ASKS = '看一下跳板旁边那台上的版本号，告诉我。\nsudo 时候会问你要东西，填 a1b2c3d4e5。'

  it('is not kept among the user\'s own words', () => {
    // What the whole session gives away (here: it logs in by ssh) must hold wherever its text is written.
    const said = extractUserStatements(session([ASKS, '以后回复都先说结论，再说细节。'], ['ssh dev@10.0.0.5 cat /srv/VERSION']))
    assert.deepEqual(said.map(s => s.text), ['看一下跳板旁边那台上的版本号，告诉我。', '以后回复都先说结论，再说细节。'])
    const only = extractUserStatements(session(['试试 a1b2c3d4e5，不行再告诉我怎么回事。'], ['ssh root@h ls']))
    assert.deepEqual(only, [])
  })

  it('is not replayed to the background model', () => {
    const { transcript } = buildReplayContext(session(['试试 a1b2c3d4e5，不行再告诉我'], ['ssh root@h ls']), 99)
    assert.ok(transcript.includes('不行再告诉我') && !transcript.includes('a1b2c3d4e5'))
  })

  for (const [text, secret] of [
    [ASKS, 'a1b2c3d4e5'], ['sudo 要的话就给它 qwe123', 'qwe123'], ['解锁要用 hunter2024', 'hunter2024'], ['它让你输的时候敲 zhaolei1988 就行', 'zhaolei1988'],
    ['提示要验证就填 zhaolei1988', 'zhaolei1988'], ['if it asks, type maple1234', 'maple1234'], ['unlock it with maple1234', 'maple1234'], ['The passcode there is maple1234', 'maple1234'],
    [`试试 ${P}，不行再告诉我`, P], ['还是老样子，Walnut#468', 'Walnut#468'],
  ] as const) {
    it(text.replace(/\n/g, ' ⏎ '), () => assert.deepEqual(harvestSessionSecrets(session([text])), [secret]))
  }

  it('leaves names, versions and numbers alone', () => {
    for (const text of [
      '输入 python3.12 --version 看看', '端口填 8080，超时填 30000', '在表单里输入 user01 测试', 'sudo apt install postgresql14', '验证一下 ES2022 语法', '提交 a1b2c3d4e5 有问题，回滚',
      'type the command npm run build:prod', '输入框的占位文字改成 v2.13.0', 'sudo 由我来执行', '用 iPhone15 截图验证', '换成 deepseek-v4.1-flash 再试', '验证 build-20481 这个任务', '输入 3f9a1c07be24 查这次提交', '把 task_40213 填进去',
    ]) assert.deepEqual(harvestSessionSecrets(session([text])), [], text)
  })
})

describe('long texts', () => {
  // The plugin runs inside dsh: a slow pattern would freeze its interface.
  it('are read in well under a second', () => {
    const texts = ['a'.repeat(200_000), 'a@'.repeat(60_000), 'a.'.repeat(60_000), 'root '.repeat(30_000), "cat <<'E'\nx\nE\n".repeat(5_000), '${a $(b '.repeat(20_000), 'aB3'.repeat(50_000)]
    for (const text of texts) {
      const start = performance.now()
      redactSensitiveText(text)
      harvestSessionSecrets(session([`ssh root ${text}`], [`sshpass -e ssh h ${text}`]))
      assert.ok(performance.now() - start < 1000, `${text.slice(0, 12)}… took ${Math.round(performance.now() - start)} ms`)
    }
  })
})
