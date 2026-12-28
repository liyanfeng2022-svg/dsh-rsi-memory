import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  COMPACT_MAX_TOKENS,
  compactMemoryFile,
  listStuckCompactions,
  PER_ENTRY_COMPACTOR_SYSTEM_PROMPT,
  readCompactState,
  type MemoryFileRef,
} from '../src/evolution/compact.ts'
import { createHostLlmClient, type LlmCallOptions, type LlmClient, type LlmMessage } from '../src/evolution/llm-client.ts'
import { REWRITE_CHECK_SYSTEM } from '../src/evolution/rewrite-check.ts'
import { initRsiRepo } from '../src/loader/rsi-repo.ts'
import { formatMemoryList } from '../src/commands/memory.ts'

function setupTempRsi(): { dir: string; ref: MemoryFileRef; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-compact-'))
  initRsiRepo(dir)
  const file = path.join(dir, 'user', 'preferences.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const ref: MemoryFileRef = { file, label: 'user/preferences.md', budget: 500 }
  return {
    dir,
    ref,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  }
}

function makeLongEntries(count: number, repeatLen = 140): string {
  const lines = ['## User Preferences', '']
  for (let i = 1; i <= count; i++) {
    lines.push(`- 规则${i}：${'请严格遵守测试约束不要擅自修改文件'.repeat(Math.ceil(repeatLen / 16))}`)
  }
  return `${lines.join('\n')}\n`
}

describe('memory compaction anti-thrash (maintenance-plan section 1)', () => {
  it('skips model call when content hash is unchanged since last failure, and retries after content changes', async () => {
    const { dir, ref, cleanup } = setupTempRsi()
    try {
      fs.writeFileSync(ref.file, makeLongEntries(3, 180), 'utf8')
      let calls = 0
      const llm: LlmClient = {
        async complete(system: string) {
          if (system === REWRITE_CHECK_SYSTEM) return '[]'
          calls++
          if (calls === 1) return 'not json at all'
          return JSON.stringify({
            entries: [
              { text: '- 规则1：遵守约束', sources: [1] },
              { text: '- 规则2：遵守约束', sources: [2] },
              { text: '- 规则3：遵守约束', sources: [3] },
            ],
            dropped: [],
          })
        },
      }

      const t0 = new Date('2026-12-01T00:00:00Z')
      const r1 = await compactMemoryFile(dir, ref, llm, { now: t0 })
      assert.equal(r1.compacted, false)
      assert.equal(calls, 1)

      // Even after 25 hours, unchanged content must NOT call model again
      const t1 = new Date('2026-12-02T01:00:00Z')
      const r2 = await compactMemoryFile(dir, ref, llm, { now: t1 })
      assert.equal(r2.compacted, false)
      assert.match(r2.reason ?? '', /unchanged/)
      assert.equal(calls, 1)

      // Once content changes AND >24h elapsed, retry succeeds and clears state
      fs.writeFileSync(ref.file, `${makeLongEntries(3, 180).trimEnd()} 补充\n`, 'utf8')
      const r3 = await compactMemoryFile(dir, ref, llm, { now: t1 })
      assert.equal(r3.compacted, true)
      assert.equal(calls, 2)
      assert.equal(readCompactState(dir)[ref.label], undefined)
    } finally {
      cleanup()
    }
  })

  it('commits when result is <= budget and >= 10% smaller even if > 60% target, noting 未达目标', async () => {
    const { dir, ref, cleanup } = setupTempRsi()
    try {
      // ~550 tokens (> 500 budget)
      fs.writeFileSync(ref.file, makeLongEntries(3, 210), 'utf8')
      const llm: LlmClient = {
        async complete() {
          // ~405 tokens: > 300 (60% target), <= 500 (budget), and >10% smaller than ~600+
          const mid = '必须保留关键路径与命令约束规范要求细节'.repeat(5)
          return JSON.stringify({
            entries: [
              { text: `- 规则1：${mid}`, sources: [1] },
              { text: `- 规则2：${mid}`, sources: [2] },
              { text: `- 规则3：${mid}`, sources: [3] },
            ],
            dropped: [],
          })
        },
      }

      const res = await compactMemoryFile(dir, ref, llm, { now: new Date('2026-12-01T00:00:00Z') })
      assert.equal(res.compacted, true)
      assert.equal(res.partialTarget, true)
      assert.ok(res.after !== undefined && res.after <= ref.budget && res.after > ref.budget * 0.6)

      const lastMsg = execFileSync('git', ['-C', dir, 'log', '-1', '--pretty=%s'], { encoding: 'utf8' }).trim()
      assert.match(lastMsg, /未达目标/)
    } finally {
      cleanup()
    }
  })

  it('uses per-entry tightening prompt and passes maxTokens=8192 & reasoningEffort=low for 3 long entries', async () => {
    const { dir, ref, cleanup } = setupTempRsi()
    try {
      fs.writeFileSync(ref.file, makeLongEntries(3, 200), 'utf8')
      let capturedSystem = ''
      let capturedOpts: LlmCallOptions | undefined
      const llm: LlmClient = {
        async complete(system: string, _messages: readonly LlmMessage[], opts?: LlmCallOptions) {
          if (system === REWRITE_CHECK_SYSTEM) return '[]'
          capturedSystem = system
          capturedOpts = opts
          return JSON.stringify({
            entries: [
              { text: '- 规则1：精简版', sources: [1] },
              { text: '- 规则2：精简版', sources: [2] },
              { text: '- 规则3：精简版', sources: [3] },
            ],
            dropped: [],
          })
        },
      }

      const res = await compactMemoryFile(dir, ref, llm, { now: new Date('2026-12-01T00:00:00Z') })
      assert.equal(res.compacted, true)
      assert.equal(res.mode, 'per-entry')
      assert.equal(capturedSystem, PER_ENTRY_COMPACTOR_SYSTEM_PROMPT)
      assert.equal(capturedOpts?.maxTokens, COMPACT_MAX_TOKENS)
      assert.equal(capturedOpts?.reasoningEffort, 'low')
    } finally {
      cleanup()
    }
  })

  it('enforces 24h cooldown per file even when content changes', async () => {
    const { dir, ref, cleanup } = setupTempRsi()
    try {
      fs.writeFileSync(ref.file, makeLongEntries(3, 200), 'utf8')
      let calls = 0
      const llm: LlmClient = {
        async complete() {
          calls++
          return 'invalid'
        },
      }

      const t0 = new Date('2026-12-01T00:00:00Z')
      await compactMemoryFile(dir, ref, llm, { now: t0 })
      assert.equal(calls, 1)

      // Modify content within 24h -> must still be skipped by cooldown
      fs.writeFileSync(ref.file, `${makeLongEntries(3, 200)}# extra\n`, 'utf8')
      const tWithin = new Date('2026-12-01T12:00:00Z')
      const rCooldown = await compactMemoryFile(dir, ref, llm, { now: tWithin })
      assert.equal(rCooldown.compacted, false)
      assert.match(rCooldown.reason ?? '', /cooldown/)
      assert.equal(calls, 1)
    } finally {
      cleanup()
    }
  })

  it('stops after 3 consecutive failures and surfaces manual-handling notice in /rsi-memory', async () => {
    const { dir, ref, cleanup } = setupTempRsi()
    try {
      let calls = 0
      const llm: LlmClient = {
        async complete() {
          calls++
          return 'invalid'
        },
      }

      for (let day = 1; day <= 4; day++) {
        fs.writeFileSync(ref.file, `${makeLongEntries(3, 210)}<!-- v${day} -->\n`, 'utf8')
        const now = new Date(`2026-12-0${day}T00:00:00Z`)
        const res = await compactMemoryFile(dir, ref, llm, { now })
        assert.equal(res.compacted, false)
        if (day === 4) {
          assert.match(res.reason ?? '', /stopped after 3/)
        }
      }
      assert.equal(calls, 3)

      const stuck = listStuckCompactions(dir)
      assert.deepEqual(stuck, ['user/preferences.md'])
      const rendered = formatMemoryList([], 0, 0, stuck)
      assert.match(rendered, /user\/preferences\.md 超出上限且无法自动精简，请手动处理/)
    } finally {
      cleanup()
    }
  })

  it('omits reasoningEffort in createHostLlmClient when model does not declare reasoningEfforts and retries without it on UNSUPPORTED_REASONING_EFFORT', async () => {
    const { dir, cleanup } = setupTempRsi()
    try {
      const seenReqs: any[] = []
      const hostCtx = {
        llm: {
          resolveConfig() {
            return { config: { provider: 'mock-provider', model: 'mock-model' } }
          },
          async *stream(req: any) {
            seenReqs.push(req)
            yield { type: 'text-delta', text: 'ok' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        },
      }
      const client = createHostLlmClient(hostCtx as any, { rsiDir: dir })
      const out = await client.complete('sys', [{ role: 'user', content: 'hi' }], { reasoningEffort: 'low' })
      assert.equal(out, 'ok')
      assert.equal(seenReqs.length, 1)
      assert.equal(seenReqs[0].reasoningEffort, undefined)

      // Also verify fallback retry when provider rejects reasoningEffort at runtime
      const retryReqs: any[] = []
      const retryCtx = {
        llm: {
          resolveConfig() {
            return { config: { provider: 'mock-provider', model: 'm' }, model: { reasoningEfforts: ['low'] } }
          },
          async *stream(req: any) {
            retryReqs.push(req)
            if (req.reasoningEffort) {
              yield {
                type: 'finish',
                reason: { kind: 'error', failure: { message: 'provider "mock-provider" model "m" does not support reasoning effort "low"' } },
              }
              return
            }
            yield { type: 'text-delta', text: 'recovered' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        },
      }
      const retryClient = createHostLlmClient(retryCtx as any, { rsiDir: dir })
      const recovered = await retryClient.complete('sys', [{ role: 'user', content: 'hi' }], { reasoningEffort: 'low' })
      assert.equal(recovered, 'recovered')
      assert.equal(retryReqs.length, 2)
      assert.equal(retryReqs[0].reasoningEffort, 'low')
      assert.equal(retryReqs[1].reasoningEffort, undefined)
    } finally {
      cleanup()
    }
  })
})
