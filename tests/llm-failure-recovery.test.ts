/** Failed model calls: what they cost, and that no signal or session is lost to them. */
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import type { EpisodeCluster } from '../src/evolution/cluster.ts'
import { createHostLlmClient, LlmNoAnswerError, LlmUnavailableError, type LlmClient, type LlmTokenUsage } from '../src/evolution/llm-client.ts'
import { createEvolutionQueue } from '../src/evolution/queue.ts'
import { extractFromSession, readExtractState } from '../src/evolution/session-extract.ts'
import type { ParsedSessionV4 } from '../src/sessions/reader.ts'

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-llm-failure-'))
  try {
    await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const finish = (reason: object) => ({ type: 'finish', reason })
const networkDown = finish({ kind: 'error', failure: { message: 'getaddrinfo ENOTFOUND' } })

describe('cost of failed calls', () => {
  const call = async (dir: string, chunks: object[]) => {
    const spent: LlmTokenUsage[] = []
    const ctx = { llm: { async *stream() { yield* chunks } } } as any
    const client = createHostLlmClient(ctx, { rsiDir: dir, provider: 'p', model: 'm', onTokenUsage: u => spent.push(u) })
    const error = await client.complete('系统提示', [{ role: 'user', content: '很长的内容'.repeat(100) }]).then(() => null, e => e)
    return { spent: spent[0]!, error }
  }

  it('charges nothing when the provider was never reached', () => withDir(async dir => {
    const { spent, error } = await call(dir, [networkDown])
    assert.ok(error instanceof LlmUnavailableError)
    assert.equal(spent.totalTokens, 0)
  }))

  it('charges the reported usage when reasoning used up the output budget', () => withDir(async dir => {
    const { spent, error } = await call(dir, [{ type: 'usage', usage: { inputTokens: 700, outputTokens: 900, totalTokens: 1600 } }, finish({ kind: 'max-tokens' })])
    assert.ok(error instanceof LlmNoAnswerError)
    assert.equal(spent.totalTokens, 1600)
  }))
})

describe('proposal queue after a failed call', () => {
  const cluster = (id: string): EpisodeCluster => ({
    clusterId: id, clusterKey: `${id}|user_correction|x`, scope: 'domain', projectKey: 'p-1', signalType: 'user_correction',
    severity: 'medium', totalCount: 1, sessionIds: [`s-${id}`], toolName: 'bash', normalizedFeature: 'x', probeable: false, representatives: [], allEpisodeIds: [`s-${id}#1`],
  }) as unknown as EpisodeCluster

  const queueWith = (dir: string, complete: () => Promise<string>) => {
    const seen: string[] = []
    const llmClient: LlmClient = {
      complete: (_s, _m, opts) => {
        seen.push(opts?.tag ?? '')
        return complete()
      },
    }
    return { seen, queue: createEvolutionQueue({}, { rsiDir: dir, llmClient }) }
  }

  it('stops at the first unreachable call and proposes everything once the network is back', () => withDir(async dir => {
    let down = true
    const { seen, queue } = queueWith(dir, async () => {
      if (down) throw new LlmUnavailableError('ENOTFOUND')
      return '{"patches":[]}'
    })
    queue.enqueueClusters([cluster('a'), cluster('b')])
    await queue.drain()
    assert.equal(seen.length, 1)
    assert.equal(queue.getPendingClusterCount(), 2)
    down = false
    await queue.drain()
    assert.deepEqual([...new Set(seen)].sort(), ['a', 'b'])
    assert.equal(queue.getPendingClusterCount(), 0)
  }))

  it('drops a cluster the model cannot answer after three rounds, without holding up the rest', () => withDir(async dir => {
    const { seen, queue } = queueWith(dir, async () => { throw new LlmNoAnswerError('max-tokens') })
    queue.enqueueClusters([cluster('a'), cluster('b')])
    for (let i = 0; i < 5; i++) await queue.drain()
    assert.equal(seen.filter(t => t === 'a').length, 3)
    assert.equal(seen.filter(t => t === 'b').length, 3)
    assert.equal(queue.getPendingClusterCount(), 0)
  }))
})

describe('session extraction after a failed call', () => {
  const session = (cwd: string, texts: string[]) => ({
    header: { version: 4, id: 's1', createdAt: 0, cwd, delegationDepth: 0, agentPreset: 'default' },
    inheritedCutoffSeq: -1,
    events: texts.map((text, i) => ({ seq: i + 1, time: i, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })),
  }) as unknown as ParsedSessionV4

  it('asks again right away when the answer is not valid JSON', () => withDir(async dir => {
    const answers = ['[{"memory":"用"引号"出错"}]', '[]']
    const prompts: string[] = []
    const res = await extractFromSession(path.join(dir, 'rsi'), session(dir, ['第一句']), {
      complete: async (_s, m) => (prompts.push(m[0]!.content), answers[prompts.length - 1]!),
    })
    assert.equal(res.status, 'done')
    assert.match(prompts[1]!, /不是合法 JSON/)
  }))

  it('splits a part the model cannot finish and still reads all of it', () => withDir(async dir => {
    const texts = Array.from({ length: 8 }, (_, i) => `要求编号${i}`)
    const answered: string[] = []
    const res = await extractFromSession(path.join(dir, 'rsi'), session(dir, texts), {
      complete: async (_s, m) => {
        const fresh = m[0]!.content.split('<session>')[1]!
        if ((fresh.match(/要求编号/g) ?? []).length > 4) throw new LlmNoAnswerError('max-tokens')
        answered.push(fresh)
        return '[]'
      },
    })
    assert.equal(res.status, 'done')
    for (const t of texts) assert.equal(answered.filter(a => a.includes(t)).length, 1, t)
    assert.equal(readExtractState(path.join(dir, 'rsi')).sessions['s1']!.lastSeq, 8)
  }))

  it('does not count an unreachable provider as a failed attempt', () => withDir(async dir => {
    const rsi = path.join(dir, 'rsi')
    const res = await extractFromSession(rsi, session(dir, ['第一句']), { complete: async () => { throw new LlmUnavailableError('ENOTFOUND') } })
    assert.equal(res.status, 'unavailable')
    const record = readExtractState(rsi).sessions['s1']!
    assert.equal(record.attempts, 0)
    assert.equal(record.pending, true)
  }))
})
