/**
 * Unit tests for Stage 0 session reader, noise filter, signal classifiers, redaction,
 * corpus splitting (zero leakage), and episode builder (P0/P1/P2 fixes).
 */

import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { buildCorpusSplit } from '../src/analysis/corpus.ts'
import { buildEpisodesFromSession } from '../src/extractor/episode-builder.ts'
import { mountRealtimeFrictionExtractor } from '../src/extractor/index.ts'
import {
  extractBashCommandIntent,
  isBenignBashNonZero,
  matchAndDeriveCommandRetry,
  parseBashExitCode,
} from '../src/extractor/noise-filter.ts'
import { isStandalonePasswordMessage, redactSensitiveText, redactUnknownValue } from '../src/extractor/redact.ts'
import { harvestSessionSecrets } from '../src/extractor/secret-harvest.ts'
import {
  checkMultiMatchReconstructible,
  checkStaleReadInterveningModification,
  classifyEditWriteError,
  classifyHumanUserMessage,
  classifyStaleReadReason,
  isQuestionMessage,
} from '../src/extractor/signals.ts'
import { decodeZstdJsonlBuffer, scanZstdFrames } from '../src/sessions/reader.ts'
import type { ParsedSessionV4, SessionEventRow } from '../src/sessions/reader.ts'

describe('scanZstdFrames & decodeZstdJsonlBuffer', () => {
  it('decodes concatenated multi-frame Zstandard buffers accurately', () => {
    const line1 = JSON.stringify({ type: 'session', version: 4, id: 's-1' }) + '\n'
    const line2 = JSON.stringify({ type: 'turn/start', seq: 0, data: { turn: 1 } }) + '\n'
    const frame1 = zstdCompressSync(Buffer.from(line1, 'utf8'))
    const frame2 = zstdCompressSync(Buffer.from(line2, 'utf8'))
    const concat = Buffer.concat([frame1, frame2])

    const scan = scanZstdFrames(concat)
    assert.equal(scan.frames.length, 2)
    assert.equal(scan.tornStart, undefined)

    const decoded = decodeZstdJsonlBuffer(concat)
    assert.equal(decoded, line1 + line2)
  })
})

describe('noise-filter (P0 #1, P1 #8, P1 #11)', () => {
  it('parses last [exit code: N] even when followed by truncation hint (P1 #8)', () => {
    assert.equal(parseBashExitCode('some output\n[exit code: 127]\n'), 127)
    assert.equal(
      parseBashExitCode('long output...\n[exit code: 1]\n\n[150 lines not shown. Full output saved to /tmp/out.txt. Use read with offset/limit to view.]'),
      1,
    )
    assert.equal(parseBashExitCode('clean output'), undefined)
  })

  it('checks only the last segment of compound commands for benign exit code 1 (P1 #11)', () => {
    // `echo ...; grep ...` -> last segment is grep -> benign
    assert.equal(
      isBenignBashNonZero({
        command: 'echo "=== check ==="; grep -n "foo" src/a.ts',
        exitCode: 1,
        outputText: '=== check ===\n[exit code: 1]',
        subsequentToolsInTurn: [],
      }),
      true,
    )
    // `npm run build && git status` failing with exit 1 -> last segment is git status, wait:
    // if `npm run build && git status` fails at `npm run build`, git status is the last segment in syntax,
    // wait: `git status` never exits 1! Only `git diff --quiet` exits 1, whereas `npm run build; echo done` has `echo`.
    // And `git status && npm run build` has `npm run build` as last segment -> NOT benign!
    assert.equal(
      isBenignBashNonZero({
        command: 'git status && npm run build',
        exitCode: 1,
        outputText: 'Build failed\n[exit code: 1]',
        subsequentToolsInTurn: [],
      }),
      false,
    )
    assert.equal(
      isBenignBashNonZero({
        command: 'pytest tests/test_auth.py',
        exitCode: 1,
        outputText: '1 failed\n[exit code: 1]',
        subsequentToolsInTurn: ['edit'],
      }),
      true,
    )
  })

  it('strictly matches same-intent command retries and excludes /tmp scripts or ssh exploration (P0 #1)', () => {
    const intent1 = extractBashCommandIntent('cd /app && uv run pytest tests/unit/test_a.py -v')
    assert.equal(intent1.baseCommand, 'pytest')
    assert.deepEqual(intent1.targetTokens, ['tests/unit/test_a.py'])

    const tmpIntent = extractBashCommandIntent('python3 /tmp/test_fix.py')
    assert.equal(tmpIntent.isTempScriptExecution, true)

    // Unrelated ssh commands must NOT match
    const sshMatch = matchAndDeriveCommandRetry("ssh build-host 'grep foo /var/log/a.log'", 1, "ssh build-host 'ls -la /var/log'")
    assert.equal(sshMatch.isSameIntentRetry, false)

    // Genuine wrapper change on same target MUST match and derive callPattern
    const pytestMatch = matchAndDeriveCommandRetry('pytest tests/test_a.py', 127, 'uv run pytest tests/test_a.py')
    assert.equal(pytestMatch.isSameIntentRetry, true)
    assert.ok(pytestMatch.derivedCallPattern)
    const derived = pytestMatch.derivedCallPattern!
    assert.match('pytest tests/test_a.py', new RegExp(derived.badRegex))
    assert.match('uv run pytest tests/test_a.py', new RegExp(derived.goodRegex))
  })
})

describe('signals, redaction & episode-builder (P0 #2, #3, #4, P1 #9, #10, #12)', () => {
  it('classifies edit/write errors and separates file_no_longer_exists from changed_since_read (P1 #9)', () => {
    assert.equal(
      classifyEditWriteError('FS_NOT_OBSERVED', 'Error: cannot modify "a.ts": file has not been read'),
      'edit_unread',
    )
    assert.equal(
      classifyEditWriteError('FS_STALE_VERSION', 'Error: cannot edit "a.ts": file changed since it was read'),
      'edit_stale_read',
    )
    assert.equal(
      classifyStaleReadReason('Error: cannot edit "a.ts": file changed since it was read'),
      'changed_since_read',
    )
    assert.equal(
      classifyStaleReadReason('Error: cannot write "a.ts": file no longer exists'),
      'file_no_longer_exists',
    )
  })

  it('excludes questions from user_correction and avoids project-specific terms (P0 #4)', () => {
    assert.equal(isQuestionMessage('这台 ECS 的 10188 端口公网能够访问吗？'), true)
    assert.equal(isQuestionMessage('这台 ECS 的 10188 端口公网能够访问码？'), true)
    assert.equal(classifyHumanUserMessage('为什么会报错？', false).kind, 'normal')
    assert.equal(classifyHumanUserMessage('继续', true).kind, 'continuation')

    const c2 = classifyHumanUserMessage('给出计划，没让你开始执行，当计划我同意后才能执行。', true)
    assert.equal(c2.kind, 'correction')
    assert.equal(c2.preferenceCandidate, 'user_preference')
  })

  it('redacts sudo -S passwords, tokens, and API keys (P1 #12)', () => {
    const rawCmd = "printf 'MyS3cretPass!\\n' | sudo -S systemctl restart nginx"
    const scrubbed = redactSensitiveText(rawCmd)
    assert.equal(scrubbed.includes('MyS3cretPass!'), false)
    assert.equal(scrubbed.includes('<REDACTED_PASSWORD>'), true)

    const obj = redactUnknownValue({ command: rawCmd, apiKey: 'sk-1234567890abcdef123456' }) as any
    assert.equal(obj.apiKey, '<REDACTED_SECRET>')
    assert.equal(obj.command.includes('MyS3cretPass!'), false)
  })

  it('redacts askpass script echo, PW=$(... || echo ...) fallback, and standalone user password messages without false positives', () => {
    // 1. askpass script echo
    const askpassCmd = [
      "cd /tmp && cat > /tmp/askpass.sh <<'EOF'",
      '#!/usr/bin/env bash',
      "echo 'Secr3t@2026'",
      'EOF',
      'chmod +x /tmp/askpass.sh',
      'echo "--- try SSH_ASKPASS approach ---"',
      'export SSH_ASKPASS=/tmp/askpass.sh',
    ].join('\n')
    const scrubbedAskpass = redactSensitiveText(askpassCmd)
    assert.equal(scrubbedAskpass.includes('Secr3t@2026'), false)
    assert.equal(scrubbedAskpass.includes('echo "<REDACTED_PASSWORD>"'), true)
    // Normal echo in the same script must NOT be redacted
    assert.equal(scrubbedAskpass.includes('echo "--- try SSH_ASKPASS approach ---"'), true)

    // 2. PW=$(... || echo '...') fallback assignment
    const fallbackCmd = [
      "ssh ecs 'bash -s' <<'REMOTE'",
      "PW=$(cat /workspace/app/.deploy/pass 2>/dev/null || echo 'Fallb@ck99')",
      'printf \'%s\\n\' "$PW" | sudo -S -p \'\' systemctl status postgresql',
      'REMOTE',
    ].join('\n')
    const scrubbedFallback = redactSensitiveText(fallbackCmd)
    assert.equal(scrubbedFallback.includes('Fallb@ck99'), false)
    assert.equal(scrubbedFallback.includes('|| echo "<REDACTED_PASSWORD>")'), true)

    // 3. Standalone password sent by user as a message (both direct and via episode-builder)
    assert.equal(redactSensitiveText('MyPass@1234'), '<REDACTED_PASSWORD>')
    const sessionWithUserPw: ParsedSessionV4 = {
      filePath: '/tmp/pw/session.v4.jsonl',
      projectDirName: 'pw',
      header: {
        type: 'session',
        version: 4,
        id: 'session-pw-test',
        createdAt: 1790000000000,
        cwd: '/tmp/proj',
        isSeeded: false,
        delegationDepth: 0,
      },
      inheritedCutoffSeq: -1,
      events: [
        {
          type: 'turn/start',
          seq: 1,
          time: 1000,
          data: { turn: 1 },
        },
        {
          type: 'tool/call',
          seq: 2,
          time: 1001,
          data: {
            turn: 1,
            step: 1,
            callId: 'c_ssh',
            name: 'bash',
            arguments: JSON.stringify({ command: 'export SSH_ASKPASS=/tmp/askpass.sh && ssh user@1.2.3.4' }),
          },
        },
        {
          type: 'turn/end',
          seq: 3,
          time: 1002,
          data: { turn: 1, reason: { kind: 'interrupted' } },
        },
        {
          type: 'user/message',
          seq: 4,
          time: 1003,
          data: {
            source: { kind: 'user' },
            content: [{ type: 'text', text: ' RawPass@9876 ' }],
          },
        },
      ],
    }
    const pwEpisodes = buildEpisodesFromSession(sessionWithUserPw)
    assert.equal(pwEpisodes.length, 1)
    assert.equal(pwEpisodes[0]!.failedAction.userFeedback, '<REDACTED_PASSWORD>')

    // 4. Negative checks: must NOT false-positive on normal content
    assert.equal(redactSensitiveText('继续'), '继续')
    assert.equal(redactSensitiveText('好的，先看日志'), '好的，先看日志')
    assert.equal(redactSensitiveText('不要想复杂了，就是页面简单调整'), '不要想复杂了，就是页面简单调整')
    assert.equal(redactSensitiveText('/workspace/dsh-plugin/src/extractor/redact.ts'), '/workspace/dsh-plugin/src/extractor/redact.ts')
    assert.equal(redactSensitiveText('./src/index.ts'), './src/index.ts')
    assert.equal(redactSensitiveText('user@203.0.113.10'), 'user@203.0.113.10')
    assert.equal(redactSensitiveText('user@example.com'), 'user@example.com')
    assert.equal(redactSensitiveText("const password = body['password']"), "const password = body['password']")
    assert.equal(redactSensitiveText('export PGPASSWORD="$POSTGRES_PASSWORD"'), 'export PGPASSWORD="$POSTGRES_PASSWORD"')
  })

  it('detects subagent_fork as intervening modification for edit_stale_read (P1 #10)', () => {
    const events: SessionEventRow[] = [
      {
        type: 'tool/call',
        seq: 1,
        time: 100,
        data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: '/a.py' }) },
      },
      {
        type: 'tool/call',
        seq: 2,
        time: 101,
        data: { turn: 1, step: 2, callId: 'c_sub', name: 'subagent_fork', arguments: JSON.stringify({ prompt: 'edit /a.py' }) },
      },
      {
        type: 'tool/call',
        seq: 3,
        time: 102,
        data: { turn: 1, step: 3, callId: 'c2', name: 'edit', arguments: JSON.stringify({ file_path: '/a.py', old_string: 'x', new_string: 'y' }) },
      },
    ]
    assert.equal(checkStaleReadInterveningModification(events, 2, '/a.py'), true)
    assert.equal(checkMultiMatchReconstructible(events, 2, '/a.py'), false)
  })

  it('merges parallel same-step edit failures and excludes wait_agent repeat reminders (P0 #2, #3)', () => {
    const mockSession: ParsedSessionV4 = {
      filePath: '/tmp/mock/session.v4.jsonl',
      projectDirName: '--tmp-mock--',
      header: {
        type: 'session',
        version: 4,
        id: 'session-mock-parallel',
        createdAt: 1790000000000,
        cwd: '/tmp/mock-project',
        isSeeded: false,
        delegationDepth: 0,
      },
      inheritedCutoffSeq: -1,
      events: [
        // Two parallel unread edits in the exact same (turn=1, step=1)
        {
          type: 'tool/call',
          seq: 10,
          time: 1000,
          data: {
            turn: 1,
            step: 1,
            callId: 'call_edit_1',
            name: 'edit',
            arguments: JSON.stringify({ file_path: '/tmp/mock-project/a.ts', old_string: 'a', new_string: 'b' }),
          },
        },
        {
          type: 'tool/call',
          seq: 11,
          time: 1000,
          data: {
            turn: 1,
            step: 1,
            callId: 'call_edit_2',
            name: 'edit',
            arguments: JSON.stringify({ file_path: '/tmp/mock-project/b.ts', old_string: 'c', new_string: 'd' }),
          },
        },
        {
          type: 'tool/result',
          seq: 12,
          time: 1001,
          data: {
            turn: 1,
            step: 1,
            error: { name: 'FsError', code: 'FS_NOT_OBSERVED' },
            message: {
              toolCallId: 'call_edit_1',
              isError: true,
              content: [{ type: 'text', text: 'Error: cannot modify "/tmp/mock-project/a.ts": file has not been read' }],
            },
          },
        },
        {
          type: 'tool/result',
          seq: 13,
          time: 1001,
          data: {
            turn: 1,
            step: 1,
            error: { name: 'FsError', code: 'FS_NOT_OBSERVED' },
            message: {
              toolCallId: 'call_edit_2',
              isError: true,
              content: [{ type: 'text', text: 'Error: cannot modify "/tmp/mock-project/b.ts": file has not been read' }],
            },
          },
        },
        // Polling tool `wait_agent` triggering repeat-tool-reminder -> should be excluded
        {
          type: 'tool/call',
          seq: 20,
          time: 1010,
          data: {
            turn: 1,
            step: 2,
            callId: 'call_wait_1',
            name: 'wait_agent',
            arguments: JSON.stringify({ timeoutMs: 5000 }),
          },
        },
        {
          type: 'user/message',
          seq: 21,
          time: 1011,
          data: {
            source: { kind: 'repeat-tool-reminder' },
            content: [{ type: 'text', text: '<system-reminder>Repeated wait_agent</system-reminder>' }],
          },
        },
      ],
    }

    const episodes = buildEpisodesFromSession(mockSession)
    assert.equal(episodes.length, 1)
    assert.equal(episodes[0]!.signalType, 'edit_unread')
    assert.equal(episodes[0]!.snapshotSeq, 10)
    assert.equal(episodes[0]!.meta?.parallelCallCount, 2)
  })

  it('excludes MCP status-polling tools from repeat reminders but keeps other MCP tools', () => {
    const repeatSession = (toolName: string): ParsedSessionV4 => ({
      filePath: '/tmp/mock/session.v4.jsonl',
      projectDirName: '--tmp-mock--',
      header: { type: 'session', version: 4, id: `session-${toolName}`, createdAt: 1790000000000, cwd: '/tmp/mock-project', isSeeded: false, delegationDepth: 0 },
      inheritedCutoffSeq: -1,
      events: [
        { type: 'tool/call', seq: 20, time: 1010, data: { turn: 1, step: 1, callId: 'call_1', name: toolName, arguments: JSON.stringify({ id: 'r1' }) } },
        {
          type: 'user/message',
          seq: 21,
          time: 1011,
          data: { source: { kind: 'repeat-tool-reminder' }, content: [{ type: 'text', text: `<system-reminder>Repeated ${toolName}</system-reminder>` }] },
        },
      ],
    })
    assert.equal(buildEpisodesFromSession(repeatSession('mcp__reports__check_run')).length, 0)
    assert.equal(buildEpisodesFromSession(repeatSession('mcp__jobs__get_status')).length, 0)
    assert.equal(buildEpisodesFromSession(repeatSession('mcp__reports__start_analysis')).length, 1)
  })

  it('keeps parent and child sessions in the same corpus split and extracts regression pool only from dev (P0 #5)', () => {
    const parentSess: ParsedSessionV4 = {
      filePath: '/tmp/p/session.v4.jsonl',
      projectDirName: 'p',
      header: {
        type: 'session',
        version: 4,
        id: 'root-1',
        createdAt: 1000,
        cwd: '/tmp/proj',
        isSeeded: false,
        delegationDepth: 0,
      },
      inheritedCutoffSeq: -1,
      events: [],
    }
    const childSess: ParsedSessionV4 = {
      filePath: '/tmp/c/session.v4.jsonl',
      projectDirName: 'p',
      header: {
        type: 'session',
        version: 4,
        id: 'child-1',
        parentSession: 'root-1',
        createdAt: 2000,
        cwd: '/tmp/proj',
        isSeeded: true,
        delegationDepth: 1,
      },
      inheritedCutoffSeq: 10,
      events: [],
    }
    const otherRoot: ParsedSessionV4 = {
      filePath: '/tmp/o/session.v4.jsonl',
      projectDirName: 'p',
      header: {
        type: 'session',
        version: 4,
        id: 'root-2',
        createdAt: 3000,
        cwd: '/tmp/proj',
        isSeeded: false,
        delegationDepth: 0,
      },
      inheritedCutoffSeq: -1,
      events: [],
    }

    const split = buildCorpusSplit([parentSess, childSess, otherRoot], [])
    const devIds = new Set(split.devSessions.map(d => d.sessionId))
    const testIds = new Set(split.testSessions.map(t => t.sessionId))
    assert.equal(devIds.has('root-1'), devIds.has('child-1'))
    assert.equal(testIds.has('root-1'), testIds.has('child-1'))
  })
})

describe('natural-language secret redaction value shape', () => {
  const isRejected = (s: string) =>
    redactSensitiveText(s, { hasAuthContext: true }) !== s || isStandalonePasswordMessage(s, true)

  it('redacts secret statements, including whitespace-only, English "is", and user/password forms', () => {
    for (const s of [
      '服务器密码是 abc@123!',
      '密码 abc@123!',
      'the password is hunter2x',
      'ssh 密码：Qw3rty!@',
      'root/Abc12345! 登录 ECS',
      'token: sk-abcdefghijklmnop1234',
    ]) {
      assert.ok(isRejected(s), `expected redaction: ${s}`)
    }
    assert.equal(redactSensitiveText('root/Abc12345! 登录 ECS'), 'root/<REDACTED_PASSWORD> 登录 ECS')
    assert.equal(redactSensitiveText('the password is hunter2x'), 'the password is <REDACTED_PASSWORD>')
  })

  it('keeps numbers, units, empties, prose, type annotations, code references, and paths intact', () => {
    for (const s of [
      '上下文 token 为 320K',
      'max token: 4096',
      'token 预算是 500',
      '密码为空时提示用户',
      '密码策略由运维负责',
      'readonly apiKey: string',
      'readonly token: string;',
      "const password = body['password']",
      'token: process.env.TOKEN',
      'the token is valid',
      'password is required',
      'git push origin/main',
      'cd docs/plans',
    ]) {
      assert.equal(redactSensitiveText(s), s, `expected unchanged: ${s}`)
    }
  })

  it('2.0a: harvests session secrets across all 4 categories and scrubs irregular appearances across all episode fields', () => {
    const irregularPw = 'K9mX7pL2vR8q' // No special symbol, so wouldn't match standalone shape without context, and appears raw in errorOutput
    const sudoPw = 'SudoSecr3t#99'
    const envPw = 'DbPass_2026_X'
    const userAuthPw = 'UserAuth8899'

    const session: ParsedSessionV4 = {
      filePath: '/tmp/harvest/session.v4.jsonl',
      projectDirName: 'harvest',
      header: {
        type: 'session',
        version: 4,
        id: 'session-harvest-2-0a',
        createdAt: 1790000000000,
        cwd: '/tmp/proj',
        isSeeded: false,
        delegationDepth: 0,
      },
      inheritedCutoffSeq: -1,
      events: [
        // Turn 1: askpass script defines `irregularPw`, sudo -S uses `sudoPw`, env var uses `envPw`
        { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
        {
          type: 'tool/call',
          seq: 2,
          time: 1001,
          data: {
            turn: 1,
            step: 1,
            callId: 'c_setup',
            name: 'bash',
            arguments: JSON.stringify({
              command: [
                "cat > /tmp/askpass.sh <<'EOF'",
                '#!/usr/bin/env bash',
                `echo '${irregularPw}'`,
                'EOF',
                `printf '${sudoPw}\\n' | sudo -S true`,
                `PG_PASS='${envPw}' psql -c 'select 1'`,
              ].join('\n'),
            }),
          },
        },
        {
          type: 'tool/result',
          seq: 3,
          time: 1002,
          data: {
            turn: 1,
            step: 1,
            message: {
              toolCallId: 'c_setup',
              isError: false,
              content: [{ type: 'text', text: 'Permission denied, please provide ssh password\n[exit code: 0]' }],
            },
          },
        },
        { type: 'turn/end', seq: 4, time: 1003, data: { turn: 1, reason: { kind: 'interrupted' } } },
        // User sends standalone credential in auth context
        {
          type: 'user/message',
          seq: 5,
          time: 1004,
          data: {
            source: { kind: 'user' },
            content: [{ type: 'text', text: userAuthPw }],
          },
        },
        // Turn 2: an unrelated `edit_unread` failure whose errorOutput and args irregularly leak those 4 secrets
        // without any `password=` or `sudo -S` or `askpass` keyword nearby!
        { type: 'turn/start', seq: 6, time: 1005, data: { turn: 2 } },
        {
          type: 'tool/call',
          seq: 7,
          time: 1006,
          data: {
            turn: 2,
            step: 1,
            callId: 'c_edit_leak',
            name: 'edit',
            arguments: JSON.stringify({
              file_path: '/tmp/proj/config.ts',
              old_string: `const a = "${irregularPw}"; const b = "${sudoPw}";`,
              new_string: `const c = "${envPw}"; const d = "${userAuthPw}";`,
            }),
          },
        },
        {
          type: 'tool/result',
          seq: 8,
          time: 1007,
          data: {
            turn: 2,
            step: 1,
            error: { code: 'FS_NOT_OBSERVED' },
            message: {
              toolCallId: 'c_edit_leak',
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `Error: cannot modify "/tmp/proj/config.ts": file has not been read (debug dump: [${irregularPw}] / [${sudoPw}] / [${envPw}] / [${userAuthPw}])`,
                },
              ],
            },
          },
        },
        { type: 'turn/end', seq: 9, time: 1008, data: { turn: 2, reason: { kind: 'completed' } } },
      ],
    }

    const harvested = harvestSessionSecrets(session)
    assert.ok(harvested.includes(irregularPw))
    assert.ok(harvested.includes(sudoPw))
    assert.ok(harvested.includes(envPw))
    assert.ok(harvested.includes(userAuthPw))

    const episodes = buildEpisodesFromSession(session)
    assert.ok(episodes.length >= 1)
    const serialized = JSON.stringify(episodes)
    assert.equal(serialized.includes(irregularPw), false, 'irregularPw leaked into episodes')
    assert.equal(serialized.includes(sudoPw), false, 'sudoPw leaked into episodes')
    assert.equal(serialized.includes(envPw), false, 'envPw leaked into episodes')
    assert.equal(serialized.includes(userAuthPw), false, 'userAuthPw leaked into episodes')
  })
})

describe('classifyHumanUserMessage: dispatches, pasted material, status reports', () => {
  it('ignores bare task dispatches but keeps an instruction put in front of one', () => {
    assert.equal(classifyHumanUserMessage('请执行实施计划 /workspace/demo/docs/plans/x.md（7 个任务）。 要求： 1. 先完整读一遍', false).kind, 'normal')
    assert.equal(classifyHumanUserMessage('请按 /workspace/demo/docs/plans/m7b.md 执行 M7b，从 Task 1 做到 Task 5。', false).kind, 'normal')
    const lead = classifyHumanUserMessage('使用 agent 团队执行。请执行实施计划 /workspace/demo/docs/plans/x.md', false)
    assert.equal(lead.kind, 'correction')
    assert.equal(lead.reason, 'dispatch_lead_in')
  })

  it('judges pasted documents by their first line only', () => {
    assert.equal(classifyHumanUserMessage('## 结论：方案可行\n' + '分析内容，必须注意。'.repeat(40), false).kind, 'normal')
  })

  it('labels status reports as project facts, not corrections of the agent', () => {
    const s = classifyHumanUserMessage('测试网关的 demo-model 已经不可用，有没有替换的本地模型', false)
    assert.equal(s.kind, 'correction')
    assert.equal(s.reason, 'status_report')
    assert.equal(s.preferenceCandidate, 'project_fact')
    assert.equal(classifyHumanUserMessage('恢复了', false).kind, 'normal')
    assert.notEqual(classifyHumanUserMessage('错了，这个服务已下线，不要再调它', false).reason, 'status_report')
  })

  it('catches post-abort prohibition directives while keeping continuations and pure questions non-corrections', () => {
    const realProhibitions = [
      '没有故障不能制造故障，继续',
      '继续，你先排查，不要执行',
      '你可以检查，但是不要改动代码？不要开始实施。',
      '不要在我本机进行实施。',
      '不要视觉自检',
      '不要主动弹出，让维护人员自己点选。',
      '不要那么高的 python 版本，3.11 就行',
      '另外，用量的前面已经上线的部分你不要改动',
      '千万不要改动里面任何配置、脚本和内容',
      '不是从本机，是登录中转服务器后，再访问登录192.0.2.10',
      '你先看，不要做任何操作或是改动',
      '你先给我方案，我确认后再开始执行',
    ]
    for (const msg of realProhibitions) {
      const res = classifyHumanUserMessage(msg, true)
      assert.equal(res.kind, 'correction', `expected correction for: ${msg}`)
    }

    const nonCorrections = [
      '继续',
      '好的',
      '收到',
      'test',
      '继续下一步',
      '这个是怎么回事？',
      '现在我点击 AI 诊断，不到 2 秒就反馈了结果，是根据实际情况探测生成的预诊结果吗？',
      '可以吗？',
    ]
    for (const msg of nonCorrections) {
      const res = classifyHumanUserMessage(msg, true)
      assert.notEqual(res.kind, 'correction', `expected non-correction for: ${msg}`)
    }
  })
})

describe('classifyHumanUserMessage: English phrasing', () => {
  it('recognizes English corrections, prohibitions and preferences', () => {
    assert.equal(classifyHumanUserMessage("That's wrong, I meant the staging config.", false).kind, 'correction')
    assert.equal(classifyHumanUserMessage("No, don't touch the migrations folder.", false).kind, 'correction')
    assert.equal(classifyHumanUserMessage("That's not what I asked for, keep the old layout.", false).kind, 'correction')
    const halt = classifyHumanUserMessage("continue, but don't change the database schema", true)
    assert.equal(halt.kind, 'correction')
    const pref = classifyHumanUserMessage('From now on, always use pnpm instead of npm.', false)
    assert.equal(pref.kind, 'correction')
    assert.equal(pref.preferenceCandidate, 'user_preference')
    const plan = classifyHumanUserMessage('Give me a plan first and wait until I approve it.', false)
    assert.equal(plan.preferenceCandidate, 'user_preference')
    const status = classifyHumanUserMessage('The API gateway is down since this morning, switch to the backup.', false)
    assert.equal(status.preferenceCandidate, 'project_fact')
  })

  it('leaves ordinary English requests and questions alone', () => {
    assert.equal(classifyHumanUserMessage('Please add a unit test for the parser.', false).kind, 'normal')
    assert.equal(classifyHumanUserMessage('It always fails on the CI runner, can you take a look', false).kind, 'normal')
    assert.equal(classifyHumanUserMessage('Why does the build fail on Node 22', false).kind, 'normal')
    assert.equal(isQuestionMessage('How do I run the integration tests'), true)
    assert.equal(classifyHumanUserMessage('ok', true).kind, 'continuation')
    assert.equal(classifyHumanUserMessage('go on', true).kind, 'continuation')
  })
})

describe('mountRealtimeFrictionExtractor: Cordis 4.0 root compatibility', () => {
  it('reads root via Symbol.for("cordis.root") or constructor.root without crashing when ctx.root throws', () => {
    const rootEvents: string[] = []
    const rootCtx = {
      on(event: string) {
        rootEvents.push(event)
        return () => {}
      },
    }

    // 1. Cordis 4.0 proxy that throws on `ctx.root` and exposes root via Symbol.for('cordis.root')
    const cordis4GlobalSymTarget: any = {
      on() {
        return () => {}
      },
      [Symbol.for('cordis.root')]: rootCtx,
    }
    const cordis4GlobalSymCtx = new Proxy(cordis4GlobalSymTarget, {
      get(target, prop, receiver) {
        if (prop === 'root') throw new Error('property "root" is not available in Cordis 4.0')
        return Reflect.get(target, prop, receiver)
      },
    })
    const dispose1 = mountRealtimeFrictionExtractor(cordis4GlobalSymCtx, { idleExtractMs: 0 })
    assert.ok(rootEvents.includes('session/disposed'))
    dispose1()

    // 2. Cordis 4.0 proxy exposing root via Context.root (ctx.constructor.root)
    const customRootSym = Symbol('cordis.custom.root')
    const rootEvents2: string[] = []
    const rootCtx2 = {
      on(event: string) {
        rootEvents2.push(event)
        return () => {}
      },
    }
    class FakeCordis4Context {
      static root = customRootSym;
      [customRootSym] = rootCtx2
      on() {
        return () => {}
      }
    }
    const cordis4CtorCtx = new Proxy(new FakeCordis4Context(), {
      get(target, prop, receiver) {
        if (prop === 'root') throw new Error('property "root" is not available in Cordis 4.0')
        return Reflect.get(target, prop, receiver)
      },
    })
    const dispose2 = mountRealtimeFrictionExtractor(cordis4CtorCtx as any, { idleExtractMs: 0 })
    assert.ok(rootEvents2.includes('session/disposed'))
    dispose2()

    // 3. Legacy Cordis 3.x fallback via `ctx.root`
    const legacyEvents: string[] = []
    const legacyCtx = {
      on() {
        return () => {}
      },
      root: {
        on(event: string) {
          legacyEvents.push(event)
          return () => {}
        },
      },
    }
    const dispose3 = mountRealtimeFrictionExtractor(legacyCtx, { idleExtractMs: 0 })
    assert.ok(legacyEvents.includes('session/disposed'))
    dispose3()
  })
})
