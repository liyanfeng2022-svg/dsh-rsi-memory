/** Habit extraction wired into the background cycle: triggers, budget, resume, opt-out. */
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { mountAutoEvolution, type AutoEvolutionOptions } from '../src/evolution/auto.ts'
import { checkBudgetAllowance, checkExtractAllowance, readDailyTokenUsage, recordTokenConsumption } from '../src/evolution/budget.ts'
import { recordEvidence } from '../src/evolution/evidence.ts'
import { LlmUnavailableError } from '../src/evolution/llm-client.ts'
import { HABIT_SYSTEM, readExtractState } from '../src/evolution/session-extract.ts'
import { SELF_CHECK_SYSTEM } from '../src/evolution/self-check.ts'
import { readReviewLog } from '../src/evolution/review-log.ts'

const said = '以后提交代码前先问我'
const answer = JSON.stringify([{ memory: '提交代码前先问用户', scope: 'user', basis: 'explicit', relation: 'new', quotes: [said] }])

interface Env { rsiDir: string; sessionsRoot: string; cwd: string; calls: string[]; extractAnswer: { value: string }; unreachable?: boolean }

async function withAuto(options: Partial<AutoEvolutionOptions>, fn: (auto: ReturnType<typeof mountAutoEvolution>, env: Env) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-extract-auto-'))
  const env: Env = {
    rsiDir: path.join(root, 'rsi'), sessionsRoot: path.join(root, 'sessions'), cwd: path.join(root, 'proj'), calls: [], extractAnswer: { value: answer },
  }
  fs.mkdirSync(env.cwd, { recursive: true })
  fs.mkdirSync(env.sessionsRoot, { recursive: true })
  const auto = mountAutoEvolution({}, {
    rsiDir: env.rsiDir, sessionsRoot: env.sessionsRoot, homeDir: root, startupDelayMs: 1e8, cycleIntervalMs: 1e8,
    llmClient: {
      async complete(system) {
        if (env.unreachable) throw new LlmUnavailableError('ENOTFOUND')
        if (system !== HABIT_SYSTEM) return JSON.stringify({ decision: 'approve', reasons: [], comment: '' })
        env.calls.push(system)
        return env.extractAnswer.value
      },
    },
    ...options,
  })
  try {
    await fn(auto, env)
  } finally {
    auto.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
}

const header = (id: string, cwd: string, over: object = {}) =>
  ({ version: 4, id, createdAt: Date.now(), cwd, delegationDepth: 0, agentPreset: 'default', isSeeded: false, ...over })
const events = [{ seq: 1, time: Date.now(), type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: said }] } }]
const live = (id: string, cwd: string, over: object = {}) => ({ id, header: header(id, cwd, over), events }) as any

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 20))
  assert.ok(check(), 'timed out')
}

function writeLog(env: Env, id: string): string {
  const dir = path.join(env.sessionsRoot, 'proj', id)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl')
  fs.writeFileSync(file, [{ type: 'session', ...header(id, env.cwd) }, ...events].map(l => JSON.stringify(l)).join('\n') + '\n')
  return file
}

describe('background habit extraction', () => {
  it('learns a stated habit from an idle session without any user step', () =>
    withAuto({}, async (auto, env) => {
      auto.onSessionExtracted(live('s1', env.cwd), [])
      const prefs = path.join(env.rsiDir, 'user', 'preferences.md')
      await until(() => fs.existsSync(prefs) && fs.readFileSync(prefs, 'utf8').includes('提交代码前先问用户'))
      assert.equal(readReviewLog(env.rsiDir)[0]!.by, 'gate')
    }))

  it('ignores subagent sessions', () =>
    withAuto({}, async (auto, env) => {
      auto.onSessionExtracted(live('sub', env.cwd, { delegationDepth: 1, parentSession: 's0' }), [])
      await until(() => fs.existsSync(path.join(env.rsiDir, 'state', 'sessions', 'sub.json')))
      await auto.runCycle()
      assert.equal(env.calls.length, 0)
    }))

  it('makes no extraction call when turned off', () =>
    withAuto({ extract: { enabled: false } }, async (auto, env) => {
      auto.onSessionExtracted(live('s1', env.cwd), [])
      await until(() => fs.existsSync(path.join(env.rsiDir, 'state', 'sessions', 's1.json')))
      await auto.runCycle()
      assert.equal(env.calls.length, 0)
    }))

  it('leaves sessions older than the feature alone and reads newer logs', () =>
    withAuto({}, async (auto, env) => {
      const old = writeLog(env, 'old')
      fs.utimesSync(old, new Date('2026-01-01'), new Date('2026-01-01'))
      await auto.scanHistory()
      const fresh = writeLog(env, 'fresh')
      fs.utimesSync(fresh, new Date(Date.now() + 5000), new Date(Date.now() + 5000))
      await auto.scanHistory()
      await auto.runCycle()
      assert.deepEqual(Object.keys(readExtractState(env.rsiDir).sessions), ['fresh'])
    }))

  it('retries a failed session from its log, at most three times', () =>
    withAuto({}, async (auto, env) => {
      await auto.scanHistory()
      const file = writeLog(env, 's1')
      fs.utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000))
      env.extractAnswer.value = '无法回答'
      await auto.scanHistory()
      for (let i = 0; i < 5; i++) await auto.runCycle()
      // Each try asks once more right away when the answer is malformed.
      assert.equal(env.calls.length, 6)
    }))

  it('rescans on the next start when signals are still waiting', () =>
    withAuto({}, async (auto, env) => {
      await auto.scanHistory()
      await auto.runCycle()
      const scan = path.join(env.rsiDir, 'state', 'history-scan.json')
      assert.equal(JSON.parse(fs.readFileSync(scan, 'utf8')).completed, true)
      env.unreachable = true
      const episode = {
        sessionId: 's9', episodeId: 'ep-1', projectKey: 'p-1', signalType: 'user_correction', severity: 'high', snapshotSeq: 1,
        failedAction: { toolName: 'bash', args: {}, userFeedback: '不对，先给方案' }, meta: {},
      } as any
      auto.onSessionExtracted(live('s9', env.cwd), [episode])
      await until(() => JSON.parse(fs.readFileSync(scan, 'utf8')).completed !== true)
    }))

  it('stops at the extraction budget and resumes later', () =>
    withAuto({ extract: { dailyTokens: 100 } }, async (auto, env) => {
      recordTokenConsumption(env.rsiDir, { inputTokens: 100, outputTokens: 0, totalTokens: 100 }, 'extract:x')
      auto.onSessionExtracted(live('s1', env.cwd), [])
      await until(() => readExtractState(env.rsiDir).sessions['s1']?.pending === true)
      await auto.runCycle()
      assert.equal(env.calls.length, 0)
      assert.equal(readExtractState(env.rsiDir).sessions['s1']!.pending, true)
    }))
})

describe('one reader for what the user says', () => {
  /** The tags of every model call that is not the reading of a whole session. */
  const watch = () => {
    const tags: string[] = []
    const llmClient = {
      async complete(system: string, _messages: unknown, options?: { tag?: string }) {
        if (system === HABIT_SYSTEM) return '[]'
        tags.push(options?.tag ?? '')
        return '{"patches":[]}'
      },
    }
    return { tags, llmClient, proposals: () => tags.filter(t => /user_statement|user_repeat/.test(t)) }
  }
  const later = (file: string) => fs.utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000))

  it('does not propose again from single sentences of a session that is read whole', () => {
    const { llmClient, proposals } = watch()
    return withAuto({ llmClient }, async (auto, env) => {
      await auto.scanHistory()
      // The same sentence in two sessions: a lasting request, and one said again.
      for (const id of ['s1', 's2']) {
        later(writeLog(env, id))
        await auto.scanHistory()
        await auto.runCycle()
      }
      auto.onSessionExtracted(live('s3', env.cwd), [])
      await until(() => readExtractState(env.rsiDir).sessions['s3']?.pending !== true && 's3' in readExtractState(env.rsiDir).sessions)
      await auto.runCycle()
      assert.deepEqual(proposals(), [])
    })
  })

  it('still counts what the user had to say again', () => {
    const { llmClient } = watch()
    return withAuto({ llmClient }, async (auto, env) => {
      await auto.scanHistory()
      for (const id of ['s1', 's2']) {
        later(writeLog(env, id))
        await auto.scanHistory()
      }
      const summary = fs.readFileSync(path.join(env.rsiDir, 'state', 'sessions', 's2.json'), 'utf8')
      assert.match(summary, /user_repeat/)
    })
  })

  it('still learns from sessions older than the feature, which nothing reads whole', () => {
    const { llmClient, proposals } = watch()
    return withAuto({ llmClient }, async (auto, env) => {
      const old = writeLog(env, 'old')
      fs.utimesSync(old, new Date('2026-01-01'), new Date('2026-01-01'))
      await auto.scanHistory()
      await auto.runCycle()
      assert.equal(proposals().length, 1)
    })
  })

  it('still learns from single sentences when whole sessions are not read', () => {
    const { llmClient, proposals } = watch()
    return withAuto({ llmClient, extract: { enabled: false } }, async (auto, env) => {
      auto.onSessionExtracted(live('s1', env.cwd), [])
      await until(() => proposals().length > 0)
    })
  })
})

describe('extraction budget', () => {
  it('is separate from the proposal budget', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-extract-budget-'))
    try {
      recordTokenConsumption(dir, { inputTokens: 300_000, outputTokens: 0, totalTokens: 300_000 }, 'extract:s1')
      assert.equal(readDailyTokenUsage(dir).totalTokens, 0)
      assert.equal(checkBudgetAllowance(dir).allowed, true)
      assert.equal(checkExtractAllowance(dir, 300_001), true)
      assert.equal(checkExtractAllowance(dir, 300_000), false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('background self-correction', () => {
  const wrong = '- 总结不超过 5 条'
  const plant = (rsiDir: string) => {
    fs.mkdirSync(path.join(rsiDir, 'user'), { recursive: true })
    const prefs = path.join(rsiDir, 'user', 'preferences.md')
    fs.writeFileSync(prefs, `## User Preferences\n\n${wrong}\n`)
    recordEvidence(rsiDir, wrong, { quotes: [{ text: '总结最多三条', sessionId: 's0', at: '2026-12-01T00:00:00.000Z', projectKey: null }], partial: false }, new Date())
    return prefs
  }
  const llmClient = {
    async complete(system: string, messages: readonly { content: string }[]) {
      if (system !== SELF_CHECK_SYSTEM) return '[]'
      return JSON.stringify([...messages[0]!.content.matchAll(/<item id="(\d+)"[^>]*>\n记忆：(.*)/g)].map(([, id, text]) =>
        ({ id: Number(id), ...(text!.includes('5') ? { verdict: 'distorted', fixed: '总结不超过 3 条' } : { verdict: 'ok' }) })))
    },
  }

  it('corrects a wrong entry in the cycle, with no new session', () =>
    withAuto({ llmClient }, async (auto, env) => {
      const prefs = plant(env.rsiDir)
      await auto.runCycle()
      assert.match(fs.readFileSync(prefs, 'utf8'), /不超过 3 条/)
    }))

  it('does nothing when turned off or over the daily budget', async () => {
    await withAuto({ llmClient, selfCheck: { enabled: false } }, async (auto, env) => {
      const prefs = plant(env.rsiDir)
      await auto.runCycle()
      assert.match(fs.readFileSync(prefs, 'utf8'), /不超过 5 条/)
    })
    await withAuto({ llmClient, budget: { dailyTokens: 10 } }, async (auto, env) => {
      const prefs = plant(env.rsiDir)
      recordTokenConsumption(env.rsiDir, { inputTokens: 100, outputTokens: 0, totalTokens: 100 }, 'propose:x')
      await auto.runCycle()
      assert.match(fs.readFileSync(prefs, 'utf8'), /不超过 5 条/)
    })
  })
})
