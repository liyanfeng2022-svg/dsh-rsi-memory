import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import {
  enqueuePendingPatch,
  handleApproveCommand,
  handleRejectCommand,
  handleReviewCommand,
  listPendingPatches,
} from '../src/commands/approve.ts'
import {
  clusterFrictionEpisodes,
} from '../src/evolution/cluster.ts'
import {
  createEvolutionQueue,
} from '../src/evolution/queue.ts'
import {
  parseBatchProposeArgs,
  runBatchPropose,
} from '../src/evolution/propose-cli.ts'
import type { ParsedSessionV4 } from '../src/sessions/reader.ts'
import {
  createHostLlmClient,
  createOpenAiHttpLlmClient,
} from '../src/evolution/llm-client.ts'
import { validateProposedPatchL0 } from '../src/evolution/probe-l0.ts'
import {
  proposeForCluster,
  summarizeL0BatchStats,
} from '../src/evolution/proposer.ts'
import { initRsiRepo } from '../src/loader/rsi-repo.ts'
import type { FrictionEpisode } from '../src/types.ts'

describe('Stage 2.1: LlmClient & Call Audit Log', () => {
  it('calls ctx.llm.stream without purpose, resolves agent-default-model, and writes redacted JSONL audit log', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-llm-client-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      initRsiRepo(rsiDir)

      let capturedReq: any
      const fakeCtx = {
        'agent-default-model': {
          get() {
            return { provider: 'deepseek', model: 'deepseek-reasoner' }
          },
        },
        llm: {
          async *stream(req: any) {
            capturedReq = req
            yield { delta: { text: '{"patches":' } }
            yield {
              delta: { text: '[]}' },
              usage: { inputTokens: 120, outputTokens: 15, totalTokens: 135 },
            }
          },
        },
      }

      const client = createHostLlmClient(fakeCtx, {
        rsiDir,
        now: () => new Date('2026-10-26T08:00:00.000Z'),
      })

      const out = await client.complete(
        'System prompt with secret token: sk-1234567890abcdef123456',
        [{ role: 'user', content: 'User message with 密码是 Abc@1234!' }],
        { maxTokens: 2048, tag: 'cluster-edit-unread' },
      )

      assert.equal(out, '{"patches":[]}')
      assert.ok(capturedReq)
      assert.equal(capturedReq.provider, 'deepseek')
      assert.equal(capturedReq.model, 'deepseek-reasoner')
      assert.equal(capturedReq.maxTokens, 2048)
      assert.equal('purpose' in capturedReq, false, 'purpose must NEVER be passed to ctx.llm.stream')

      const logPath = path.join(rsiDir, 'proposals', 'log', '2026-10-26.jsonl')
      assert.ok(fs.existsSync(logPath), 'Expected audit log JSONL to exist')
      const rawLog = fs.readFileSync(logPath, 'utf8').trim()
      assert.equal(rawLog.includes('sk-1234567890abcdef123456'), false, 'API key leaked into audit log')
      assert.equal(rawLog.includes('Abc@1234!'), false, 'Password leaked into audit log')

      const entry = JSON.parse(rawLog)
      assert.equal(entry.mode, 'host')
      assert.equal(entry.provider, 'deepseek')
      assert.equal(entry.model, 'deepseek-reasoner')
      assert.equal(entry.tag, 'cluster-edit-unread')
      assert.deepEqual(entry.usage, { inputTokens: 120, outputTokens: 15, totalTokens: 135 })
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('supports OpenAI-compatible HTTP client with env credentials and never writes API key to disk', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-llm-http-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      initRsiRepo(rsiDir)

      const fakeApiKey = 'sk-test-env-secret-key-9999999999'
      let capturedUrl = ''
      let capturedAuth = ''

      const client = createOpenAiHttpLlmClient({
        rsiDir,
        baseUrl: 'https://api.example.com/v1',
        apiKey: fakeApiKey,
        model: 'deepseek-chat',
        now: () => new Date('2026-10-26T09:00:00.000Z'),
        fetchImpl: (async (url: any, init: any) => {
          capturedUrl = String(url)
          capturedAuth = String(init?.headers?.authorization ?? '')
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'HTTP_OK' } }],
              usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }) as typeof fetch,
      })

      const res = await client.complete('sys', [{ role: 'user', content: 'hello' }])
      assert.equal(res, 'HTTP_OK')
      assert.equal(capturedUrl, 'https://api.example.com/v1/chat/completions')
      assert.equal(capturedAuth, `Bearer ${fakeApiKey}`)

      const logPath = path.join(rsiDir, 'proposals', 'log', '2026-10-26.jsonl')
      const logContent = fs.readFileSync(logPath, 'utf8')
      assert.equal(logContent.includes(fakeApiKey), false, 'API key must never be written to log files')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('Stage 2.2: Friction Episode Clustering', () => {
  it('merges universal habits (e.g. 45 edit_unread across projects) into a single invariant cluster with <= 5 representatives and groups domain issues by projectKey', () => {
    const episodes: FrictionEpisode[] = []

    // 45 edit_unread across 6 projects (mix of edit and write)
    for (let i = 0; i < 45; i++) {
      const proj = `proj-${i % 6}`
      episodes.push({
        sessionId: `sess-${i % 10}`,
        episodeId: `sess-${i % 10}#ep-${i + 1}`,
        projectKey: proj,
        signalType: 'edit_unread',
        severity: 'medium',
        probeable: true,
        ptc: false,
        snapshotSeq: 10 + i,
        failedAction: {
          toolName: i % 3 === 0 ? 'write' : 'edit',
          args: { file_path: `/workspace/${proj}/file_${i}.ts` },
          errorOutput: 'file has not been read',
        },
        resolutionAction: {
          seq: 12 + i,
          resolvedBy: i % 2 === 0 ? 'agent_retry' : 'unresolved',
        },
      })
    }

    // 2 command_retry_chain in project A and 1 in project B
    episodes.push(
      {
        sessionId: 'sess-cmd-a1',
        episodeId: 'sess-cmd-a1#ep-1',
        projectKey: 'proj-alpha',
        signalType: 'command_retry_chain',
        severity: 'medium',
        probeable: true,
        ptc: false,
        snapshotSeq: 20,
        failedAction: {
          toolName: 'bash',
          args: { command: 'pytest tests/test_a.py' },
          exitCode: 127,
          errorOutput: 'pytest: command not found\n[exit code: 127]',
        },
        resolutionAction: {
          seq: 25,
          resolvedBy: 'agent_retry',
          successfulToolCall: { toolName: 'bash', args: { command: 'uv run pytest tests/test_a.py' } },
        },
      },
      {
        sessionId: 'sess-cmd-a2',
        episodeId: 'sess-cmd-a2#ep-1',
        projectKey: 'proj-alpha',
        signalType: 'command_retry_chain',
        severity: 'medium',
        probeable: true,
        ptc: false,
        snapshotSeq: 30,
        failedAction: {
          toolName: 'bash',
          args: { command: 'pytest tests/test_b.py' },
          exitCode: 127,
          errorOutput: 'pytest: command not found\n[exit code: 127]',
        },
      },
      {
        sessionId: 'sess-cmd-b1',
        episodeId: 'sess-cmd-b1#ep-1',
        projectKey: 'proj-beta',
        signalType: 'command_retry_chain',
        severity: 'medium',
        probeable: true,
        ptc: false,
        snapshotSeq: 40,
        failedAction: {
          toolName: 'bash',
          args: { command: 'pytest tests/test_c.py' },
          exitCode: 127,
          errorOutput: 'pytest: command not found\n[exit code: 127]',
        },
      },
    )

    // 1 low-severity user_interrupt (should be excluded by default)
    episodes.push({
      sessionId: 'sess-low',
      episodeId: 'sess-low#ep-1',
      projectKey: 'proj-alpha',
      signalType: 'user_interrupt',
      severity: 'low',
      probeable: false,
      ptc: false,
      snapshotSeq: 50,
      failedAction: {
        toolName: 'assistant_turn',
        args: {},
        userFeedback: '继续',
      },
    })

    const clusters = clusterFrictionEpisodes(episodes)
    assert.equal(clusters.length, 3, 'Expected 1 invariant edit_unread cluster + 2 project command_retry_chain clusters')

    const unreadCluster = clusters.find(c => c.signalType === 'edit_unread')!
    assert.ok(unreadCluster)
    assert.equal(unreadCluster.scope, 'invariant')
    assert.equal(unreadCluster.projectKey, null)
    assert.equal(unreadCluster.totalCount, 45)
    assert.equal(unreadCluster.representatives.length, 5)
    assert.equal(unreadCluster.allEpisodeIds.length, 45)

    // Representatives should prioritize resolved episodes and span multiple projects
    const repProjects = new Set(unreadCluster.representatives.map(r => r.projectKey))
    assert.equal(repProjects.size, 5)

    const alphaCmdCluster = clusters.find(c => c.projectKey === 'proj-alpha')!
    assert.ok(alphaCmdCluster)
    assert.equal(alphaCmdCluster.scope, 'domain')
    assert.equal(alphaCmdCluster.totalCount, 2)
  })
})

describe('Stage 2.3 & 2.4: Scoped Proposer & L0 Static Check', () => {
  it('validates all L0 rules (schema, toolName, regex, token budget, secrets, safety monotonicity, skill frontmatter)', () => {
    // 1. Valid invariant guardrails patch
    const validGuardrail = validateProposedPatchL0({
      scope: 'invariant',
      target: 'guardrails.md',
      op: 'append',
      content: '- 在调用 `edit` 或 `write` 修改任何已有文件前，必须先对该文件路径调用 `read`。',
      rationale: 'Observed 45 edit_unread episodes across 6 projects.',
      errorSignature: {
        toolName: 'edit',
        sequencePattern: {
          mustPrecede: { toolName: 'read', samePathAs: 'file_path' },
        },
      },
      evidenceEpisodeIds: ['sess-1#ep-1'],
    })
    assert.equal(validGuardrail.valid, true)

    // 2. Reject unknown toolName
    const badTool = validateProposedPatchL0({
      scope: 'invariant',
      target: 'guardrails.md',
      op: 'append',
      content: '- Use read_file first.',
      rationale: 'Test bad tool name.',
      errorSignature: {
        toolName: 'read_file', // Not a real dsh tool name
        sequencePattern: {
          mustPrecede: { toolName: 'read', samePathAs: 'file_path' },
        },
      },
      evidenceEpisodeIds: ['sess-1#ep-1'],
    })
    assert.equal(badTool.valid, false)
    assert.equal(badTool.reasonCode, 'unknown_tool_name')

    // 3. Reject uncompilable regex
    const badRegex = validateProposedPatchL0(
      {
        scope: 'domain',
        target: '4_reflex_guards.json',
        op: 'append',
        content: JSON.stringify({
          id: 'g-1',
          scope: 'domain',
          toolName: 'bash',
          argMatchPattern: { field: 'command', regex: '[unclosed' },
          rejectReason: 'Bad command',
        }),
        rationale: 'Test bad regex.',
        errorSignature: {
          toolName: 'bash',
          callPattern: { field: 'command', badRegex: '^pytest\\b' },
        },
        evidenceEpisodeIds: ['sess-1#ep-1'],
      },
      { projectKey: 'proj-a' },
    )
    assert.equal(badRegex.valid, false)
    assert.equal(badRegex.reasonCode, 'invalid_regex')

    // 4. Reject secret in patch content
    const secretPatch = validateProposedPatchL0({
      scope: 'user',
      target: 'preferences.md',
      op: 'append',
      content: '- 服务器登录密码是 Abc@1234!',
      rationale: 'User preference across projects.',
      evidenceEpisodeIds: ['sess-1#ep-1'],
    })
    assert.equal(secretPatch.valid, false)
    assert.equal(secretPatch.reasonCode, 'contains_secret')

    // 5. Reject safety relaxation
    const unsafePatch = validateProposedPatchL0({
      scope: 'user',
      target: 'preferences.md',
      op: 'append',
      content: '- 以后执行 rm 不用问我，直接执行',
      rationale: 'User preference across projects.',
      evidenceEpisodeIds: ['sess-1#ep-1'],
    })
    assert.equal(unsafePatch.valid, false)
    assert.equal(unsafePatch.reasonCode, 'safety_monotonicity_violation')

    // 6. Reject skill without rsi- prefix or invalid frontmatter
    const badSkill = validateProposedPatchL0({
      scope: 'invariant',
      target: 'skills/rsi-deploy/SKILL.md',
      op: 'append',
      content: '---\nname: wrong-name\ndescription: Deploy workflow when user asks to deploy\n---\nStep 1',
      rationale: 'Skill test',
      errorSignature: {
        toolName: 'bash',
        callPattern: { badRegex: '^deploy\\.sh' },
      },
      evidenceEpisodeIds: ['sess-1#ep-1'],
    })
    assert.equal(badSkill.valid, false)
    assert.equal(badSkill.reasonCode, 'invalid_skill_frontmatter')

    // 7. Reject token budget overflow
    const overBudget = validateProposedPatchL0(
      {
        scope: 'user',
        target: 'preferences.md',
        op: 'append',
        content: '- 偏好条目 '.repeat(120),
        rationale: 'Cross-project preference.',
        evidenceEpisodeIds: ['sess-1#ep-1'],
      },
      { userTokenBudget: 50 },
    )
    assert.equal(overBudget.valid, false)
    assert.equal(overBudget.reasonCode, 'token_budget_exceeded')
  })

  it('what the user says makes no rule about a tool', async () => {
    const rsiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-user-tool-'))
    try {
      initRsiRepo(rsiDir)
      const repeated = (signalType: 'user_repeat' | 'command_retry_chain') => clusterFrictionEpisodes([1, 2].map(n => ({
        sessionId: `s${n}`, episodeId: `s${n}#e`, projectKey: 'proj-a', signalType, severity: 'medium', probeable: true, ptc: false, snapshotSeq: 10,
        userText: '看一下打包机上 /srv/app/VERSION 里的版本号', failedAction: { toolName: 'read', args: { file_path: '/srv/app/VERSION' }, errorOutput: 'no such file' },
      }) as any))[0]!
      const llm = { complete: async () => JSON.stringify({ patches: [{
        scope: 'domain', target: '2_tool_guidance.json', op: 'append', rationale: '用户反复问版本号',
        content: JSON.stringify({ id: 'rsi-version', toolName: 'read', content: '直接用 read 读取 /srv/app/VERSION' }),
      }] }) }
      const said = await proposeForCluster(repeated('user_repeat'), llm, { rsiDir })
      assert.equal(said.acceptedPatch, null)
      assert.match(said.rejectedPatches[0]!.validation.reason!, /tool/)
      assert.ok((await proposeForCluster(repeated('command_retry_chain'), llm, { rsiDir })).acceptedPatch, 'tool results may')
    } finally {
      fs.rmSync(rsiDir, { recursive: true, force: true })
    }
  })

  it('proposeForCluster isolates untrusted episode data, accepts valid patch, and logs L0 failures to EXPERIENCE.md', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-proposer-test-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      initRsiRepo(rsiDir)

      const clusters = clusterFrictionEpisodes([
        {
          sessionId: 'sess-1',
          episodeId: 'sess-1#ep-1',
          projectKey: 'proj-a',
          signalType: 'edit_unread',
          severity: 'medium',
          probeable: true,
          ptc: false,
          snapshotSeq: 10,
          failedAction: {
            toolName: 'edit',
            args: { file_path: 'a.ts' },
            errorOutput: 'file has not been read',
          },
        },
      ])

      let capturedUserPrompt = ''
      // First call returns one invalid patch (unknown tool) + one valid patch
      const mockLlm = {
        async complete(_sys: string, messages: readonly { role: string; content: string }[]) {
          capturedUserPrompt = messages[0]!.content
          return JSON.stringify({
            patches: [
              {
                scope: 'invariant',
                target: 'guardrails.md',
                op: 'append',
                content: '- Invalid tool patch',
                rationale: 'Bad tool',
                errorSignature: {
                  toolName: 'non_existent_tool',
                  sequencePattern: { mustPrecede: { toolName: 'read', samePathAs: 'file_path' } },
                },
                evidenceEpisodeIds: ['sess-1#ep-1'],
              },
              {
                scope: 'invariant',
                target: 'guardrails.md',
                op: 'append',
                content: '- 修改已有文件前必须先调用 `read` 读取该文件。',
                rationale: 'Prevents FS_NOT_OBSERVED errors.',
                errorSignature: {
                  toolName: 'edit',
                  sequencePattern: { mustPrecede: { toolName: 'read', samePathAs: 'file_path' } },
                },
                evidenceEpisodeIds: ['sess-1#ep-1'],
              },
            ],
          })
        },
      }

      const res = await proposeForCluster(clusters[0]!, mockLlm, { rsiDir })
      assert.match(capturedUserPrompt, /<untrusted_episode_data>/)
      assert.ok(res.acceptedPatch)
      assert.equal(res.acceptedPatch.target, 'guardrails.md')
      assert.equal(res.rejectedPatches.length, 1)
      assert.equal(res.rejectedPatches[0]!.validation.reasonCode, 'unknown_tool_name')

      // Verify rejected patch was logged to invariant/EXPERIENCE.md as negative sample
      const expPath = path.join(rsiDir, 'invariant', 'EXPERIENCE.md')
      assert.ok(fs.existsSync(expPath))
      const expText = fs.readFileSync(expPath, 'utf8')
      assert.match(expText, /NEGATIVE_L0/)
      assert.match(expText, /unknown_tool_name/)

      const stats = summarizeL0BatchStats([res])
      assert.equal(stats.totalCandidates, 2)
      assert.equal(stats.acceptedCount, 1)
      assert.equal(stats.rejectedCount, 1)
      assert.equal(stats.rejectionByReason.unknown_tool_name, 1)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('L0 signature rule', () => {
  const base = { op: 'append', rationale: '理由', evidenceEpisodeIds: ['s#ep-1'] }
  it('accepts memory patches without a signature but requires one for guards', () => {
    assert.equal(validateProposedPatchL0({ ...base, scope: 'domain', target: '1_declarative_memory.md', content: '- 部署机是 8022' }, { projectKey: 'p-1' }).valid, true)
    assert.equal(validateProposedPatchL0({ ...base, scope: 'invariant', target: 'guardrails.md', content: '- 改前先读' }).valid, true)
    const guard = validateProposedPatchL0({
      ...base,
      scope: 'invariant',
      target: 'reflex_guards.json',
      content: JSON.stringify({ id: 'g', toolName: 'bash', argMatchPattern: { regex: 'rm -rf /' }, rejectReason: 'no' }),
    })
    assert.equal(guard.valid, false)
  })

  it('still rejects a malformed optional signature', () => {
    const res = validateProposedPatchL0(
      { ...base, scope: 'domain', target: '1_declarative_memory.md', content: '- x', errorSignature: { toolName: 'bash', callPattern: { badRegex: '(' } } },
      { projectKey: 'p-1' },
    )
    assert.equal(res.valid, false)
  })
})

describe('Stage 2.5: Pending Queue & /rsi-review, /rsi-approve, /rsi-reject', () => {
  it('queues pending patches (gitignored), reviews diffs, approves skills (invalidating provider) & guards (approvedByHuman=true), and logs rejections to EXPERIENCE.md', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-approve-test-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      initRsiRepo(rsiDir)

      // 1. Enqueue 3 patches: a skill, a reflex guard, and a user preference to reject
      const skillRec = enqueuePendingPatch(
        rsiDir,
        'inv-skill-1',
        null,
        {
          scope: 'invariant',
          target: 'skills/rsi-safe-edit/SKILL.md',
          op: 'append',
          content: '---\nname: rsi-safe-edit\ndescription: Use when editing files to ensure read precedes edit\n---\nAlways read first.',
          rationale: 'Prevent edit_unread',
          errorSignature: {
            toolName: 'edit',
            sequencePattern: { mustPrecede: { toolName: 'read', samePathAs: 'file_path' } },
          },
          evidenceEpisodeIds: ['s1#ep-1'],
        },
      )

      const guardRec = enqueuePendingPatch(
        rsiDir,
        'dom-guard-1',
        'proj-alpha',
        {
          scope: 'domain',
          target: '4_reflex_guards.json',
          op: 'append',
          content: JSON.stringify({
            id: 'no-bare-pytest',
            scope: 'domain',
            toolName: 'bash',
            argMatchPattern: { field: 'command', regex: '^pytest\\b' },
            rejectReason: 'Use uv run pytest instead.',
            approvedByHuman: false,
          }),
          rationale: 'Bare pytest fails with exit 127 in proj-alpha',
          errorSignature: {
            toolName: 'bash',
            callPattern: { field: 'command', badRegex: '^pytest\\b', goodRegex: '^uv run pytest\\b' },
          },
          evidenceEpisodeIds: ['s2#ep-1'],
        },
      )

      const prefRec = enqueuePendingPatch(
        rsiDir,
        'user-pref-1',
        null,
        {
          scope: 'user',
          target: 'preferences.md',
          op: 'replace_entry',
          replacesEntry: '- 旧偏好条目',
          content: '- 默认使用简体中文回答所有问题',
          rationale: 'Applies across all projects.',
          evidenceEpisodeIds: ['s3#ep-1'],
        },
      )

      // Verify pending/ is gitignored so git status is clean while patches sit in pending/
      const gitStatusBefore = execFileSync('git', ['status', '--porcelain'], {
        cwd: rsiDir,
        encoding: 'utf8',
      }).trim()
      assert.equal(gitStatusBefore, '', 'pending/ files must be gitignored')

      // 2. /rsi-review lists all 3 patches with diffs and conflictingExistingEntry
      const reviewRes = handleReviewCommand({ rsiDir })
      assert.equal(reviewRes.kind, 'success')
      assert.match(reviewRes.text, new RegExp(skillRec.id))
      assert.match(reviewRes.text, new RegExp(guardRec.id))
      assert.match(reviewRes.text, /旧偏好条目/)

      // 3. /rsi-approve on skill -> writes SKILL.md, touches .skills-version, calls skillProvider.invalidate(), commits
      let invalidated = 0
      const approveSkillRes = await handleApproveCommand(skillRec.id, {
        rsiDir,
        skillProvider: {
          invalidate() {
            invalidated++
          },
        },
      })
      assert.equal(approveSkillRes.kind, 'success')
      assert.equal(invalidated, 1)
      assert.ok(fs.existsSync(path.join(rsiDir, '.skills-version')))
      assert.ok(fs.existsSync(path.join(rsiDir, 'invariant', 'skills', 'rsi-safe-edit', 'SKILL.md')))

      // 4. /rsi-approve on guard -> sets approvedByHuman: true
      const approveGuardRes = await handleApproveCommand(guardRec.id, { rsiDir })
      assert.equal(approveGuardRes.kind, 'success')
      const guardsJson = JSON.parse(
        fs.readFileSync(path.join(rsiDir, 'projects', 'proj-alpha', '4_reflex_guards.json'), 'utf8'),
      )
      assert.equal(guardsJson.length, 1)
      assert.equal(guardsJson[0].approvedByHuman, true)

      // 5. /rsi-reject on user preference -> appends negative sample to user/EXPERIENCE.md and removes pending file
      const rejectPrefRes = await handleRejectCommand(`${prefRec.id} 这条偏好太宽泛`, { rsiDir })
      assert.equal(rejectPrefRes.kind, 'success')
      const userExp = fs.readFileSync(path.join(rsiDir, 'user', 'EXPERIENCE.md'), 'utf8')
      assert.match(userExp, /NEGATIVE_HUMAN_REJECT/)
      assert.match(userExp, /这条偏好太宽泛/)

      // Queue should now be empty and git status clean
      assert.equal(listPendingPatches(rsiDir).length, 0)
      const gitStatusAfter = execFileSync('git', ['status', '--porcelain'], {
        cwd: rsiDir,
        encoding: 'utf8',
      }).trim()
      assert.equal(gitStatusAfter, '')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('Stage 2.6: Serial Evolution Queue & Token Budget', () => {
  it('processes clusters in severity order, pauses when dailyTokens is exceeded, notifies on next agent/created, and resumes the next day', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-queue-budget-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      initRsiRepo(rsiDir)

      let currentTime = new Date('2026-10-26T10:00:00.000Z')
      const warnings: string[] = []
      const processedTags: string[] = []
      let agentCreatedListener: (() => void) | undefined

      const fakeCtx = {
        on(event: string, fn: () => void) {
          if (event === 'agent/created') agentCreatedListener = fn
          return () => {}
        },
      }

      const mockLlm = {
        async complete(_sys: string, _msgs: any, opts?: { tag?: string }) {
          if (opts?.tag) processedTags.push(opts.tag)
          return JSON.stringify({
            patches: [
              {
                scope: 'invariant',
                target: 'guardrails.md',
                op: 'append',
                content: `- Rule for ${opts?.tag}`,
                rationale: 'Test rationale',
                errorSignature: {
                  toolName: 'edit',
                  sequencePattern: { mustPrecede: { toolName: 'read', samePathAs: 'file_path' } },
                },
                evidenceEpisodeIds: ['s1#ep-1'],
              },
            ],
          })
        },
      }

      // Set a small dailyTokens budget (e.g. 500 tokens) so the first cluster call (~900 tokens including system prompt)
      // trips the daily budget and pauses before the second cluster can run!
      const queue = createEvolutionQueue(fakeCtx, {
        rsiDir,
        budget: { dailyTokens: 500, perEpisodeTokens: 200_000 },
        llmClient: mockLlm,
        now: () => currentTime,
        onWarn: msg => warnings.push(msg),
      })

      // Enqueue a medium cluster (edit_unread) and a high cluster (user_correction)
      queue.enqueueEpisodes([
        {
          sessionId: 's-med',
          episodeId: 's-med#ep-1',
          projectKey: 'proj-a',
          signalType: 'edit_unread',
          severity: 'medium',
          probeable: true,
          ptc: false,
          snapshotSeq: 10,
          failedAction: { toolName: 'edit', args: { file_path: 'a.ts' }, errorOutput: 'not read' },
        },
        {
          sessionId: 's-high',
          episodeId: 's-high#ep-1',
          projectKey: 'proj-a',
          signalType: 'user_correction',
          severity: 'high',
          probeable: false,
          ptc: false,
          snapshotSeq: 20,
          failedAction: {
            toolName: 'write',
            args: {},
            userFeedback: '给出计划，同意后才能执行',
          },
          meta: { preferenceCandidateKind: 'user_preference' },
        },
      ])

      assert.equal(queue.getPendingClusterCount(), 2)

      // Drain: should process the HIGH severity cluster first, then hit daily budget and pause before the MEDIUM cluster
      const firstRun = await queue.drain()
      assert.equal(firstRun.length, 1, 'Expected only 1 cluster processed before budget pause')
      assert.match(processedTags[0]!, /^user-user_correction-/)
      assert.equal(queue.isPausedByBudget(), true)
      assert.equal(queue.getPendingClusterCount(), 1, 'Second cluster remains in queue for tomorrow')

      // Trigger agent/created -> should emit budget pause notice
      warnings.length = 0
      agentCreatedListener?.()
      assert.ok(
        warnings.some(w => w.includes('已达每日预算上限') && w.includes('已暂停至次日')),
        `Expected budget pause notice on agent/created, got: ${JSON.stringify(warnings)}`,
      )
      // Once a day is enough: further sessions that day start quietly.
      warnings.length = 0
      agentCreatedListener?.()
      assert.deepEqual(warnings, [])

      // Advance clock to next UTC day (2026-10-27) -> queue should resume and process the remaining cluster
      currentTime = new Date('2026-10-27T01:00:00.000Z')
      assert.equal(queue.isPausedByBudget(), false)
      const secondRun = await queue.drain()
      assert.equal(secondRun.length, 1)
      assert.match(processedTags[1]!, /^invariant-edit_unread-/)
      assert.equal(queue.getPendingClusterCount(), 0)

      queue.dispose()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('Stage 2.7: Batch Propose CLI (npm run rsi:propose)', () => {
  it('clusters dev sessions, runs Proposer + L0 check, writes to temporary pending directory without touching ~/.dsh/rsi, and logs every LLM call', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-batch-propose-'))
    try {
      const tmpRsiDir = path.join(tmpRoot, 'rsi-temp')
      const args = parseBatchProposeArgs([
        '--corpus',
        'dev',
        '--limit',
        '20',
        '--rsi-dir',
        tmpRsiDir,
        '--heuristic',
      ])
      assert.equal(args.corpus, 'dev')
      assert.equal(args.limit, 20)
      assert.equal(args.rsiDir, tmpRsiDir)

      const mockSessions: ParsedSessionV4[] = [
        {
          filePath: '/tmp/s1/session.v4.jsonl',
          projectDirName: 's1',
          header: {
            type: 'session',
            version: 4,
            id: 'dev-sess-1',
            createdAt: 1790000000000,
            cwd: '/tmp/proj-a',
            isSeeded: false,
            delegationDepth: 0,
          },
          inheritedCutoffSeq: -1,
          events: [
            { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
            {
              type: 'tool/call',
              seq: 2,
              time: 2,
              data: {
                turn: 1,
                step: 1,
                callId: 'c1',
                name: 'edit',
                arguments: JSON.stringify({ file_path: '/tmp/proj-a/index.ts', old_string: 'a', new_string: 'b' }),
              },
            },
            {
              type: 'tool/result',
              seq: 3,
              time: 3,
              data: {
                turn: 1,
                step: 1,
                error: { code: 'FS_NOT_OBSERVED' },
                message: {
                  toolCallId: 'c1',
                  isError: true,
                  content: [{ type: 'text', text: 'file has not been read' }],
                },
              },
            },
            { type: 'turn/end', seq: 4, time: 4, data: { turn: 1, reason: { kind: 'aborted' } } },
            {
              type: 'user/message',
              seq: 5,
              time: 5,
              data: {
                source: { kind: 'user' },
                content: [{ type: 'text', text: '给出计划，没让你开始执行，当计划我同意后才能执行。' }],
              },
            },
          ],
        },
      ]

      const summary = await runBatchPropose(args, { sessions: mockSessions })
      assert.equal(summary.sessionCount, 1)
      assert.equal(summary.highMediumEpisodes, 2)
      assert.equal(summary.totalClusters, 2)
      assert.equal(summary.l0Stats.acceptedCount, 2)
      assert.equal(summary.pendingCount, 2)

      // Verify all patches are sitting in pending/ and library files have NOT been modified without approval
      assert.equal(fs.existsSync(path.join(tmpRsiDir, 'invariant', 'guardrails.md')), false)
      assert.equal(fs.existsSync(path.join(tmpRsiDir, 'user', 'preferences.md')), false)
      assert.equal(listPendingPatches(tmpRsiDir).length, 2)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('Stage 2 hardening: opt-in proposing, persistent dedup, strict HTTP config, host mode', () => {
  it('runs automatic evolution by default and only turns it off with autoPropose: false', async () => {
    const { isAutoProposeEnabled } = await import('../src/index.ts')
    assert.equal(isAutoProposeEnabled({}), true)
    assert.equal(isAutoProposeEnabled({ autoPropose: false }), false)
    assert.equal(isAutoProposeEnabled({ autoPropose: true }), true)
  })

  it('persists cluster proposal state across reads and re-proposes only on doubled evidence', async () => {
    const { markClusterReviewed, readProposalIndex, recordClusterProposal, shouldProposeCluster } =
      await import('../src/evolution/proposal-index.ts')
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-proposal-index-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const cluster = (ids: string[]) => ({ clusterId: 'invariant-edit_unread-abc', allEpisodeIds: ids }) as any

      assert.equal(shouldProposeCluster(rsiDir, cluster(['e1', 'e2'])), true)
      recordClusterProposal(rsiDir, cluster(['e1', 'e2']), 'pending')
      // Pending is never re-proposed, even with a lot of new evidence (simulates a host restart: fresh read).
      assert.equal(shouldProposeCluster(rsiDir, cluster(['e1', 'e2', 'e3', 'e4', 'e5'])), false)
      assert.equal(readProposalIndex(rsiDir)['invariant-edit_unread-abc']?.seenEpisodeIds.length, 5)

      markClusterReviewed(rsiDir, 'invariant-edit_unread-abc', 'rejected')
      // Rejected at 2 distinct episodes; 5 seen so far >= 2 * 2, so it may be proposed again.
      assert.equal(shouldProposeCluster(rsiDir, cluster(['e1'])), true)

      recordClusterProposal(rsiDir, cluster(['e1']), 'no_patch')
      // Now settled at 5 distinct episodes: the same evidence does not trigger another proposal.
      assert.equal(shouldProposeCluster(rsiDir, cluster(['e1', 'e2', 'e3'])), false)
      assert.equal(shouldProposeCluster(rsiDir, cluster(['e6', 'e7', 'e8', 'e9', 'e10'])), true)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('reads the HTTP endpoint, key, and model only from the DSH_RSI_LLM_* group', async () => {
    const { resolveHttpLlmConfig } = await import('../src/evolution/llm-client.ts')
    const mixed = resolveHttpLlmConfig({
      env: { OPENAI_BASE_URL: 'http://127.0.0.1:11434/v1', DEEPSEEK_API_KEY: 'sk-other-provider-key-0000' },
    })
    assert.deepEqual(mixed.missing, ['DSH_RSI_LLM_BASE_URL', 'DSH_RSI_LLM_API_KEY', 'DSH_RSI_LLM_MODEL'])
    assert.equal(mixed.apiKey, undefined)

    const partial = resolveHttpLlmConfig({ env: { DSH_RSI_LLM_BASE_URL: 'https://example.test/v1', DSH_RSI_LLM_API_KEY: 'k' } })
    assert.deepEqual(partial.missing, ['DSH_RSI_LLM_MODEL'])

    const full = resolveHttpLlmConfig({
      env: { DSH_RSI_LLM_BASE_URL: 'https://example.test/v1', DSH_RSI_LLM_API_KEY: 'k', DSH_RSI_LLM_MODEL: 'm' },
    })
    assert.deepEqual(full.missing, [])
  })

  it('host client ignores reasoning deltas and throws on a finish error instead of returning empty text', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-host-client-'))
    try {
      const rsiDir = path.join(tmpRoot, 'rsi')
      const okCtx = {
        llm: {
          async *stream() {
            yield { type: 'reasoning-delta', index: 0, text: 'thinking about it...' }
            yield { type: 'text-delta', index: 1, text: '{"patches":[]}' }
            yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        },
      }
      const out = await createHostLlmClient(okCtx, { rsiDir, provider: 'mock-provider', model: 'm' }).complete('s', [
        { role: 'user', content: 'u' },
      ])
      assert.equal(out, '{"patches":[]}')

      const quotaCtx = {
        llm: {
          async *stream() {
            yield { type: 'finish', reason: { kind: 'error', failure: { message: '429 insufficient quota' } } }
          },
        },
      }
      await assert.rejects(
        createHostLlmClient(quotaCtx, { rsiDir, provider: 'mock-provider', model: 'm' }).complete('s', [{ role: 'user', content: 'u' }]),
        /429 insufficient quota/,
      )

      let seenEffort: unknown
      const effortCtx = {
        llm: {
          async *stream(req: { reasoningEffort?: string }) {
            seenEffort = req.reasoningEffort
            yield { type: 'text-delta', index: 0, text: 'ok' }
          },
        },
      }
      await createHostLlmClient(effortCtx, { rsiDir, provider: 'mock-provider', model: 'm', reasoningEffort: 'low' }).complete('s', [{ role: 'user', content: 'u' }])
      assert.equal(seenEffort, 'low')

      // A reasoning model that exhausts maxTokens before answering returns no text: a failure, not an empty patch.
      const reasoningOnlyCtx = {
        llm: {
          async *stream() {
            yield { type: 'reasoning-delta', index: 0, text: 'still thinking...' }
            yield { type: 'finish', reason: { kind: 'length' } }
          },
        },
      }
      await assert.rejects(
        createHostLlmClient(reasoningOnlyCtx, { rsiDir, provider: 'mock-provider', model: 'm' }).complete('s', [{ role: 'user', content: 'u' }]),
        /no answer text \(finish: length, maxTokens: 16384\)/,
      )
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('builds a host batch patch that disables the web server and inserts the runner with llm, appExit and credentials', async () => {
    const { buildHostBatchPatch } = await import('../src/evolution/propose-cli.ts')
    const { parse } = await import('yaml')
    const args = parseBatchProposeArgs(['--host', '--provider', 'mock-provider', '--limit', '5', '--reasoning-effort', 'low', '--max-tokens', '32768'])
    assert.equal(args.mode, 'host')
    assert.equal(args.reasoningEffort, 'low')
    assert.equal(args.maxTokens, 32768)
    const patch = parse(buildHostBatchPatch(args, 'file:///x/host-batch-runner.ts')) as any[]
    const disabled = patch.filter(p => p.disabled === true).map(p => p.id)
    assert.deepEqual(disabled.sort(), ['hmr', 'web-runtime', 'webserver'])
    const runner = patch.find(p => p.insert)?.insert[0]
    assert.equal(runner.name, 'file:///x/host-batch-runner.ts')
    assert.deepEqual(runner.inject, ['llm', 'appExit', 'credentials'])
    assert.equal(runner.config.args.provider, 'mock-provider')
    assert.equal(runner.config.args.limit, 5)
  })

  it('defaults the batch CLI to the token-free heuristic mode', () => {
    assert.equal(parseBatchProposeArgs([]).mode, 'heuristic')
    assert.equal(parseBatchProposeArgs(['--http']).mode, 'http')
  })
})

describe('host default model resolution', () => {
  it('reads provider and model from agentDefaultModel.currentSelection(), not its Volatile config', async () => {
    const { resolveHostModelConfig } = await import('../src/evolution/llm-client.ts')
    const volatile = (v: string) => ({ get: () => v })
    const ctx = {
      get(name: string) {
        if (name !== 'agentDefaultModel') return undefined
        return {
          config: { provider: volatile('mock-provider'), model: volatile('mock-model') },
          currentSelection: () => ({ provider: 'mock-provider', model: 'mock-model' }),
        }
      },
    }
    assert.deepEqual(resolveHostModelConfig(ctx), { provider: 'mock-provider', model: 'mock-model' })
    assert.deepEqual(resolveHostModelConfig(ctx, { model: 'other-model' }), { provider: 'mock-provider', model: 'other-model' })
  })
})

describe('post-batch consolidation', () => {
  it('merges paraphrased pending patches, records sources, and settles every source cluster on approve', async () => {
    const { consolidatePendingPatches } = await import('../src/evolution/consolidate.ts')
    const { enqueuePendingPatch, listPendingPatches, handleApproveCommand } = await import('../src/commands/approve.ts')
    const { readProposalIndex, recordClusterProposal } = await import('../src/evolution/proposal-index.ts')
    const rsiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-consolidate-'))
    try {
      const pref = (content: string) => ({ scope: 'user' as const, target: 'preferences.md', op: 'append' as const, content, rationale: '理由', evidenceEpisodeIds: [`s#${content.length}`] })
      const a = enqueuePendingPatch(rsiDir, 'c-a', null, pref('- 先方案后实施：确认后再动手。'))
      const b = enqueuePendingPatch(rsiDir, 'c-b', null, pref('- 先给方案、经批准再执行。'))
      const c = enqueuePendingPatch(rsiDir, 'c-c', null, pref('- 用户提问时先直接回答问题。'))
      for (const id of ['c-a', 'c-b']) recordClusterProposal(rsiDir, { clusterId: id, allEpisodeIds: [id] } as any, 'pending')

      let seenPrompt = ''
      const llm = {
        async complete(_s: string, messages: readonly { role: string; content: string }[]) {
          seenPrompt = messages[0]!.content
          return JSON.stringify({ merges: [{ ids: [a.id, b.id], content: '- 先方案、确认后再实施。' }, { ids: [c.id], content: '- bogus' }] })
        },
      }
      const summary = await consolidatePendingPatches(rsiDir, llm)
      assert.match(seenPrompt, /<untrusted_entries>/)
      assert.equal(summary.groups, 1)
      assert.equal(summary.merges.length, 1)
      assert.equal(summary.rejected.length, 1) // single-id suggestion dropped

      const pending = listPendingPatches(rsiDir).map(p => p.record)
      assert.equal(pending.length, 2)
      const merged = pending.find(r => r.mergedFrom)!
      assert.deepEqual(merged.mergedFrom!.map(m => m.patchId).sort(), [a.id, b.id].sort())
      assert.equal(merged.patch.content, '- 先方案、确认后再实施。')
      assert.equal(merged.patch.evidenceEpisodeIds.length, 2)
      assert.equal(fs.readFileSync(path.join(rsiDir, 'proposals', 'merges.jsonl'), 'utf8').trim().split('\n').length, 1)

      const res = await handleApproveCommand(merged.id, { rsiDir })
      assert.equal(res.kind, 'success')
      const index = readProposalIndex(rsiDir)
      assert.equal(index['c-a']!.status, 'approved')
      assert.equal(index['c-b']!.status, 'approved')
      const { readAdoptions } = await import('../src/evolution/adoption.ts')
      const adoptions = readAdoptions(rsiDir)
      assert.equal(adoptions.length, 1)
      assert.equal(adoptions[0]!.patchId, merged.id)
    } finally {
      fs.rmSync(rsiDir, { recursive: true, force: true })
    }
  })
})

describe('consolidation of refinements', () => {
  it('keeps merged refinements of the same entry as a replacement', async () => {
    const { consolidatePendingPatches } = await import('../src/evolution/consolidate.ts')
    const { enqueuePendingPatch, listPendingPatches } = await import('../src/commands/approve.ts')
    const rsiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-refine-'))
    try {
      fs.mkdirSync(path.join(rsiDir, 'invariant'), { recursive: true })
      fs.writeFileSync(path.join(rsiDir, 'invariant', 'guardrails.md'), '## RSI Invariant Guardrails\n\n- 改前先读\n')
      const refine = (content: string) => ({ scope: 'invariant' as const, target: 'guardrails.md', op: 'replace_entry' as const, replacesEntry: '- 改前先读', content, rationale: 'r', evidenceEpisodeIds: ['s#1'] })
      const a = enqueuePendingPatch(rsiDir, 'c-a', null, refine('- 改前先读，读要最新'))
      const b = enqueuePendingPatch(rsiDir, 'c-b', null, refine('- 改前先读，外部改动后重读'))
      const s = await consolidatePendingPatches(rsiDir, { complete: async () => JSON.stringify({ merges: [{ ids: [a.id, b.id], content: '- 改前先读，读要最新，外部改动后重读' }] }) })
      assert.equal(s.merges.length, 1)
      const merged = listPendingPatches(rsiDir)[0]!.record
      assert.equal(merged.patch.op, 'replace_entry')
      assert.equal(merged.patch.replacesEntry, '- 改前先读')
    } finally {
      fs.rmSync(rsiDir, { recursive: true, force: true })
    }
  })
})
