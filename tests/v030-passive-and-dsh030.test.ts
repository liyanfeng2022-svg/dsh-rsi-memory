/**
 * Unit tests for v0.3.0 passive discovery, stale-memory self-healing, and dsh 0.3.0 compatibility:
 * 1. Safe access map (`env_access_discovery`): `.env` variable names (zero secret values), passwordless
 *    SSH aliases / jump hosts (rejecting `sshpass`), and stripped endpoint metadata from credential messages.
 * 2. Cross-session repeated environment probes (`discoveries/` index, emitted at >= 2 sessions).
 * 3. Objective stale-memory recovery (`stale_memory_recovery` -> `replace_entry` prompt hint).
 * 4. dsh 0.3.0 `llm.resolveModelInfo` async `reasoning.efforts` detection & `client-hmr` host runner patch.
 */

import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { passiveDiscoveryEpisodesFor } from '../src/evolution/auto.ts'
import { clusterFrictionEpisodes } from '../src/evolution/cluster.ts'
import { createHostLlmClient } from '../src/evolution/llm-client.ts'
import { buildHostRunnerPatch } from '../src/evolution/propose-cli.ts'
import {
  extractEnvVarNamesOnly,
  extractSafeEndpointFromCredentialMessage,
  parsePasswordlessSshTarget,
} from '../src/extractor/passive-discovery.ts'
import { resolveProjectKey } from '../src/loader/project-key.ts'
import { ensureProjectDir, initRsiRepo } from '../src/loader/rsi-repo.ts'
import { buildProposerUserPrompt } from '../src/prompts/propose.prompt.ts'
import type { ParsedSessionV4 } from '../src/sessions/reader.ts'

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeSession(id: string, cwd: string, createdAt: number, events: any[]): ParsedSessionV4 {
  return {
    filePath: `/tmp/${id}.v4.jsonl`,
    projectDirName: 'test',
    inheritedCutoffSeq: 0,
    header: {
      type: 'session',
      version: 4,
      id,
      createdAt,
      cwd,
      isSeeded: false,
      delegationDepth: 0,
      agentPreset: 'default',
    },
    events,
  }
}

describe('v0.3.0 safe access map & zero-secret guarantees', () => {
  it('extracts only variable names from .env content and never retains secret values', () => {
    const rawEnv = [
      '# Database and API credentials',
      'DATABASE_URL=postgres://admin:UltraSecretPass123!@10.0.0.5:5432/prod',
      'export SERVICE_API_KEY="sk-live-99999999999999999999"',
      'PORT=3000',
      'lowercase_ignored=foo',
    ].join('\n')
    const names = extractEnvVarNamesOnly(rawEnv)
    assert.deepEqual(names, ['DATABASE_URL', 'PORT', 'SERVICE_API_KEY'])
    assert.equal(JSON.stringify(names).includes('UltraSecretPass123'), false)
    assert.equal(JSON.stringify(names).includes('sk-live-'), false)
  })

  it('recognizes passwordless SSH aliases and jump hosts while rejecting sshpass or piped passwords', () => {
    const secrets = new Set(['MySecretPass!9'])
    const ok = parsePasswordlessSshTarget("ssh -J bastion -p 2222 deploy@oc17 'df -h'", secrets)
    assert.deepEqual(ok, {
      target: 'deploy@oc17',
      user: 'deploy',
      host: 'oc17',
      port: '2222',
      jumpHost: 'bastion',
    })

    assert.equal(parsePasswordlessSshTarget("sshpass -p 'MySecretPass!9' ssh root@oc17 'ls'", secrets), null)
    assert.equal(parsePasswordlessSshTarget("printf 'MySecretPass!9\\n' | ssh root@oc17", secrets), null)
  })

  it('strips raw passwords from user messages while retaining non-sensitive host, port, and username', () => {
    const raw = '测试机 192.0.2.50:2222 账号 deploy_ro 密码是 MySecretPass!9'
    const res = extractSafeEndpointFromCredentialMessage(raw, new Set(['MySecretPass!9']))
    assert.ok(res)
    assert.equal(res.endpointKey, 'endpoint:192.0.2.50_2222')
    assert.match(res.summary, /192\.0\.2\.50:2222/)
    assert.match(res.summary, /deploy_ro/)
    assert.equal(res.summary.includes('MySecretPass!9'), false)
  })
})

describe('v0.3.0 cross-session environment discovery & stale-memory self-healing', () => {
  it('emits env_access_discovery on the second session repeating an environment probe, and immediately for .env key maps', () => {
    const tmp = makeTmpDir('rsi-v030-disc-')
    try {
      const homeDir = path.join(tmp, 'home')
      const rsiDir = path.join(homeDir, '.dsh', 'rsi')
      const projDir = path.join(tmp, 'demo-app')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projDir, { recursive: true })
      initRsiRepo(rsiDir)

      const s1 = makeSession('sess-1', projDir, 1_000, [
        {
          seq: 1,
          type: 'tool/call',
          data: { callId: 'c1', name: 'bash', arguments: { command: '/opt/node24/bin/npx --version' } },
        },
        {
          seq: 2,
          type: 'tool/result',
          data: { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: '10.9.0\n[exit code: 0]' }] } },
        },
        {
          seq: 3,
          type: 'tool/call',
          data: { callId: 'c2', name: 'read', arguments: { file_path: `${projDir}/.env.local` } },
        },
        {
          seq: 4,
          type: 'tool/result',
          data: {
            message: {
              toolCallId: 'c2',
              isError: false,
              content: [{ type: 'text', text: 'DATABASE_URL=postgres://u:TopSecretVal88!@localhost/db\nAPP_PORT=8080\n' }],
            },
          },
        },
      ])

      const ep1 = passiveDiscoveryEpisodesFor(rsiDir, s1, homeDir)
      // Session 1: `.env.local` credential key map is immediate; toolchain probe waits for repeat.
      assert.equal(ep1.length, 1)
      assert.equal(ep1[0]!.meta?.discoveryCategory, 'env_keys:.env.local')
      assert.equal(JSON.stringify(ep1).includes('TopSecretVal88'), false)
      assert.match(ep1[0]!.failedAction.userFeedback ?? '', /DATABASE_URL/)

      const s2 = makeSession('sess-2', projDir, 2_000, [
        {
          seq: 1,
          type: 'tool/call',
          data: { callId: 'c3', name: 'bash', arguments: { command: '/opt/node24/bin/npx vitest' } },
        },
        {
          seq: 2,
          type: 'tool/result',
          data: { message: { toolCallId: 'c3', isError: false, content: [{ type: 'text', text: 'PASS\n[exit code: 0]' }] } },
        },
      ])

      const ep2 = passiveDiscoveryEpisodesFor(rsiDir, s2, homeDir)
      assert.equal(ep2.length, 1)
      assert.equal(ep2[0]!.signalType, 'env_access_discovery')
      assert.equal(ep2[0]!.meta?.discoveryCategory, 'toolchain:npx')
      assert.equal(ep2[0]!.meta?.repeatSessions, 2)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('detects stale memory failure followed by in-session recovery and guides proposer to replace_entry', () => {
    const tmp = makeTmpDir('rsi-v030-stale-')
    try {
      const homeDir = path.join(tmp, 'home')
      const rsiDir = path.join(homeDir, '.dsh', 'rsi')
      const projDir = path.join(tmp, 'my-service')
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(projDir, { recursive: true })
      initRsiRepo(rsiDir)

      const pk = resolveProjectKey(projDir, homeDir, rsiDir)!
      ensureProjectDir(rsiDir, pk)
      const staleBullet = '- 本工作区 npx 位于 /opt/node22/bin/npx，服务监听 30600 端口。'
      fs.writeFileSync(
        path.join(rsiDir, 'projects', pk.key, '1_declarative_memory.md'),
        `## Project Declarative Memory\n\n${staleBullet}\n`,
        'utf8',
      )

      const session = makeSession('sess-stale', projDir, 5_000, [
        {
          seq: 1,
          type: 'tool/call',
          data: { callId: 'c1', name: 'bash', arguments: { command: '/opt/node22/bin/npx tsc --noEmit' } },
        },
        {
          seq: 2,
          type: 'tool/result',
          data: {
            message: {
              toolCallId: 'c1',
              isError: false,
              content: [{ type: 'text', text: 'bash: /opt/node22/bin/npx: No such file or directory\n[exit code: 127]' }],
            },
          },
        },
        {
          seq: 3,
          type: 'tool/call',
          data: { callId: 'c2', name: 'bash', arguments: { command: '/opt/node24/bin/npx tsc --noEmit' } },
        },
        {
          seq: 4,
          type: 'tool/result',
          data: {
            message: {
              toolCallId: 'c2',
              isError: false,
              content: [{ type: 'text', text: 'ok\n[exit code: 0]' }],
            },
          },
        },
      ])

      const episodes = passiveDiscoveryEpisodesFor(rsiDir, session, homeDir)
      const staleEp = episodes.find(e => e.signalType === 'stale_memory_recovery')
      assert.ok(staleEp)
      assert.equal(staleEp.meta?.staleMemoryEntry, staleBullet)
      assert.equal(staleEp.meta?.staleMemoryTarget, '1_declarative_memory.md')

      const clusters = clusterFrictionEpisodes([staleEp])
      assert.equal(clusters.length, 1)
      const prompt = buildProposerUserPrompt({
        cluster: clusters[0]!,
        currentMemoryFiles: { '1_declarative_memory.md': staleBullet },
      })
      assert.match(prompt, /Stale Memory Hint:.*replace_entry/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('dsh 0.3.0 runtime & CLI compatibility', () => {
  it('queries async llm.resolveModelInfo for reasoning.efforts and selects client-hmr on dsh 0.3.0 roots', async () => {
    const tmp = makeTmpDir('rsi-dsh030-')
    try {
      const seenEfforts: Array<string | undefined> = []
      const ctxWithEfforts = {
        llm: {
          async resolveModelInfo() {
            return { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }
          },
          async *stream(req: any) {
            seenEfforts.push(req.reasoningEffort)
            yield { type: 'text-delta', text: 'ok' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        },
      }
      const client1 = createHostLlmClient(ctxWithEfforts as any, { rsiDir: tmp, provider: 'mock', model: 'm1' })
      await client1.complete('sys', [{ role: 'user', content: 'hi' }], { reasoningEffort: 'low' })
      await client1.complete('sys', [{ role: 'user', content: 'hi' }], { reasoningEffort: 'xhigh' })
      assert.deepEqual(seenEfforts, ['low', undefined])

      // Fake dsh 0.3.0 web-app patch with `id: client-hmr`
      const fakeDsh030 = path.join(tmp, 'dsh030')
      const webPatchDir = path.join(fakeDsh030, 'packages', 'bundle', 'web-app')
      fs.mkdirSync(webPatchDir, { recursive: true })
      fs.writeFileSync(path.join(webPatchDir, 'cordis.patch.yml'), '- insert:\n    - id: client-hmr\n', 'utf8')
      const patchYaml = buildHostRunnerPatch('file:///runner.js', 'test-runner', {}, fakeDsh030)
      assert.match(patchYaml, /id: client-hmr/)
      assert.doesNotMatch(patchYaml, /id: hmr\b/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
