/**
 * Tests for the read-only external memory feature (docs/external-memory-plan.md).
 *
 * Commit 1: reading rules, MCP JSONL rendering, path precedence, truncation & redaction,
 * disable/missing/oversize behavior, and the zero-token `rsi:external` report.
 * Commit 2: proposer prompt section, gate routing of `conflictsWith` patches, and the
 * benchmark path reading no external sources.
 */

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import {
  DEFAULT_MCP_MEMORY_FILE,
  EXTERNAL_MAX_SOURCE_CHARS,
  EXTERNAL_MAX_TOTAL_CHARS,
  readExternalMemory,
  renderMemoryEntityLine,
  resolveMcpMemoryFile,
} from '../src/evolution/external-memory.ts'

/** Length of the `…[truncated]` marker appended to truncated sources. */
const TRUNCATION_SUFFIX_LENGTH = '…[truncated]'.length
import { buildExternalReport } from '../src/evolution/external-cli.ts'
import { initRsiRepo } from '../src/loader/rsi-repo.ts'

function tmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ext-home-'))
}

function writeIf(dir: string, name: string, content: string): string {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, content, 'utf8')
  return file
}

describe('external memory reading rules', () => {
  it('reads the two global AGENTS.md files in every scope; project files only in domain scope at the project root', () => {
    const home = tmpHome()
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ext-proj-'))
    try {
      writeIf(path.join(home, '.dsh'), 'AGENTS.md', '- global dsh rule')
      writeIf(path.join(home, '.agents'), 'AGENTS.md', '- global agents rule')
      writeIf(projectRoot, 'AGENTS.md', '- project rule')
      writeIf(projectRoot, 'CLAUDE.local.md', '- local overlay rule')
      // A subdirectory must never be read.
      writeIf(path.join(projectRoot, 'sub'), 'AGENTS.md', '- nested rule')

      const opts: { homeDir: string; mcpMemoryFile: string | null } = { homeDir: home, mcpMemoryFile: null }
      for (const scope of ['user', 'invariant'] as const) {
        const sources = readExternalMemory({ ...opts, scope })
        assert.deepEqual(
          sources.map(s => s.label).sort(),
          ['~/.agents/AGENTS.md', '~/.dsh/AGENTS.md'],
          `${scope} scope sees only the two global files`,
        )
      }

      const domain = readExternalMemory({ ...opts, scope: 'domain', projectRoot })
      const labels = domain.map(s => s.label)
      assert.ok(labels.includes('~/.dsh/AGENTS.md'))
      assert.ok(labels.includes('~/.agents/AGENTS.md'))
      assert.ok(labels.some(l => l.endsWith('/AGENTS.md') && l !== '~/.dsh/AGENTS.md' && l !== '~/.agents/AGENTS.md'), 'project root AGENTS.md is included')
      assert.ok(labels.some(l => l.endsWith('CLAUDE.local.md')), 'all four project candidates are included')
      assert.equal(labels.some(l => l.includes('sub')), false, 'subdirectory files are never read')
      assert.ok(domain.every(s => !s.text.includes('nested rule')))
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
      fs.rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  it('renders entities as single lines, skips relations and malformed lines', () => {
    assert.equal(
      renderMemoryEntityLine('{"type":"entity","name":"plan-first","entityType":"工作规则","observations":["先方案","后执行"]}'),
      '- [工作规则] plan-first: 先方案；后执行',
    )
    assert.equal(renderMemoryEntityLine('{"type":"relation","from":"a","to":"b","relationType":"uses"}'), null)
    assert.equal(renderMemoryEntityLine('not json at all'), null)
    assert.equal(renderMemoryEntityLine('{"type":"entity","name":"","entityType":"x","observations":[]}'), null)
    assert.equal(renderMemoryEntityLine('{"type":"entity","name":"empty-obs","entityType":"x","observations":[null,42,""]}'), '- [x] empty-obs: （无观察记录）')
  })

  it('resolves the MCP memory file as config > MEMORY_FILE_PATH > default path', () => {
    const home = tmpHome()
    try {
      assert.equal(
        resolveMcpMemoryFile({ homeDir: home, mcpMemoryFile: '/cfg/memory.jsonl' }, {}),
        '/cfg/memory.jsonl',
      )
      assert.equal(
        resolveMcpMemoryFile({ homeDir: home }, { MEMORY_FILE_PATH: '/env/memory.jsonl' }),
        '/env/memory.jsonl',
      )
      assert.equal(
        resolveMcpMemoryFile({ homeDir: home }, {}),
        path.join(home, DEFAULT_MCP_MEMORY_FILE),
      )
      assert.equal(resolveMcpMemoryFile({ homeDir: home, mcpMemoryFile: null }, { MEMORY_FILE_PATH: '/env/memory.jsonl' }), null)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('reads the MCP JSONL and redacts secrets from every source', () => {
    const home = tmpHome()
    try {
      writeIf(path.join(home, '.dsh'), 'AGENTS.md', 'API key is sk-abcdefghijklmnop1234567890.')
      const mcp = writeIf(home, DEFAULT_MCP_MEMORY_FILE, [
        '{"type":"entity","name":"db","entityType":"service","observations":["token: sk-abcdefghijklmnopqrstuvwxyz123456"]}',
        'broken line',
        '',
        '{"type":"entity","name":"ok","entityType":"fact","observations":["部署机是 10122 端口"]}',
      ].join('\n'))

      const sources = readExternalMemory({ scope: 'user', homeDir: home, mcpMemoryFile: mcp })
      const mcpSource = sources.find(s => s.kind === 'mcp-memory')!
      assert.ok(mcpSource, 'MCP source is present')
      assert.match(mcpSource.text, /- \[fact\] ok: 部署机是 10122 端口/)
      assert.equal(mcpSource.text.includes('sk-abcdefghijklmnopqrstuvwxyz123456'), false, 'MCP secret is redacted')
      assert.equal(mcpSource.text.includes('broken line'), false)

      const agentsSource = sources.find(s => s.label === '~/.dsh/AGENTS.md')!
      assert.equal(agentsSource.text.includes('sk-abcdefghijklmnop1234567890'), false, 'AGENTS.md secret is redacted')
      assert.match(agentsSource.text, /<REDACTED_API_KEY>/)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('truncates each source at 6000 chars and the total at 12000 chars', () => {
    const home = tmpHome()
    try {
      writeIf(path.join(home, '.dsh'), 'AGENTS.md', `a`.repeat(8000))
      writeIf(path.join(home, '.agents'), 'AGENTS.md', `b`.repeat(8000))
      const mcp = writeIf(home, DEFAULT_MCP_MEMORY_FILE, `{"type":"entity","name":"n","entityType":"t","observations":["${'c'.repeat(8000)}"]}`)

      // Two 6000-char sources exhaust the 12000 total; the third (MCP) is dropped in order.
      const sources = readExternalMemory({ scope: 'user', homeDir: home, mcpMemoryFile: mcp })
      assert.equal(sources.length, 2)
      for (const s of sources) {
        assert.ok(s.text.length <= EXTERNAL_MAX_SOURCE_CHARS + TRUNCATION_SUFFIX_LENGTH, `source ${s.label} within per-source cap`)
        assert.match(s.text, /\[truncated\]$/, 'truncated sources are marked')
      }
      const total = sources.reduce((n, s) => n + s.text.length, 0)
      assert.ok(total <= EXTERNAL_MAX_TOTAL_CHARS + 2 * TRUNCATION_SUFFIX_LENGTH, 'total within combined cap')

      // Small sources all fit: every source is present untruncated.
      fs.rmSync(path.join(home, '.dsh', 'AGENTS.md'), { force: true })
      fs.rmSync(path.join(home, '.agents', 'AGENTS.md'), { force: true })
      const all = readExternalMemory({ scope: 'user', homeDir: home, mcpMemoryFile: mcp })
      assert.equal(all.length, 1)
      assert.match(all[0]!.text, /- \[t\] n: c+/)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('returns an empty array when disabled, when files are missing, or when a file exceeds 1MB', () => {
    const home = tmpHome()
    try {
      assert.deepEqual(readExternalMemory({ scope: 'user', homeDir: home, mcpMemoryFile: null, enabled: false }), [])
      // Nothing exists under this home: all sources skipped, no error.
      assert.deepEqual(readExternalMemory({ scope: 'user', homeDir: home, mcpMemoryFile: null }), [])

      // A >1MB file is skipped entirely.
      const big = writeIf(path.join(home, '.dsh'), 'AGENTS.md', 'x'.repeat(1_048_577))
      assert.deepEqual(readExternalMemory({ scope: 'user', homeDir: home, mcpMemoryFile: null }), [])
      fs.rmSync(big, { force: true })

      const mcp = writeIf(home, DEFAULT_MCP_MEMORY_FILE, 'x'.repeat(1_048_577))
      assert.deepEqual(readExternalMemory({ scope: 'user', homeDir: home, mcpMemoryFile: mcp }), [])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('rsi:external report', () => {
  it('lists sources per scope and flags suspected duplicates without touching the repo', () => {
    const home = tmpHome()
    const rsiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ext-report-'))
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ext-projroot-'))
    try {
      writeIf(path.join(home, '.dsh'), 'AGENTS.md', '- 改动前先给出方案，经用户确认后再执行。')
      writeIf(projectRoot, 'AGENTS.md', '- 本项目部署机是 10122 端口。')

      initRsiRepo(rsiDir)
      writeIf(path.join(rsiDir, 'user'), 'preferences.md', '## User Preferences\n\n- 先给出方案，经用户确认后再执行改动。\n')
      writeIf(path.join(rsiDir, 'invariant'), 'guardrails.md', '## Invariant Guardrails\n')
      // Register the project so the report can resolve its root.
      const projKey = 'ext-proj'
      writeIf(path.join(rsiDir, 'projects', projKey), 'meta.json', JSON.stringify({ key: projKey, root: projectRoot, kind: 'directory', createdAt: '2026-10-29T00:00:00Z' }))
      writeIf(path.join(rsiDir, 'projects', projKey), '1_declarative_memory.md', '- 本项目部署机是 10122 端口。')

      const report = buildExternalReport(rsiDir, home)
      const userScope = report.scopes.find(s => s.scope === 'user')!
      assert.ok(userScope.sources.some(s => s.label === '~/.dsh/AGENTS.md'))
      const projScope = report.scopes.find(s => s.scope === 'domain' && s.projectKey === projKey)!
      assert.ok(projScope.sources.some(s => s.label.endsWith('AGENTS.md') && s.label !== '~/.dsh/AGENTS.md'))

      assert.ok(report.suspectedDuplicates.length >= 2, 'both near-duplicates are flagged')
      assert.ok(report.suspectedDuplicates.some(d => d.sourceLabel === '~/.dsh/AGENTS.md'))
      assert.ok(report.suspectedDuplicates.every(d => d.similarity >= 0.7))
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
      fs.rmSync(rsiDir, { recursive: true, force: true })
      fs.rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  it('reports no sources when nothing exists', () => {
    const home = tmpHome()
    const rsiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ext-empty-'))
    try {
      const report = buildExternalReport(rsiDir, home)
      assert.ok(report.scopes.every(s => s.sources.length === 0))
      assert.deepEqual(report.suspectedDuplicates, [])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
      fs.rmSync(rsiDir, { recursive: true, force: true })
    }
  })
})

describe('proposer prompt integration', () => {
  const cluster = {
    clusterId: 'c-ext',
    clusterKey: 'user|user_correction|bash|c-ext',
    scope: 'user',
    projectKey: null,
    signalType: 'user_correction',
    toolName: 'bash',
    normalizedFeature: 'c-ext',
    severity: 'high',
    probeable: false,
    totalCount: 1,
    representatives: [],
    allEpisodeIds: ['s#1'],
    sessionIds: ['s'],
  } as any

  it('includes the already_known_elsewhere section with source labels when externalMemory is given', async () => {
    const { proposeForCluster } = await import('../src/evolution/proposer.ts')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ext-prop-'))
    try {
      const { initRsiRepo } = await import('../src/loader/rsi-repo.ts')
      initRsiRepo(dir)
      let prompt = ''
      const llm = {
        complete: async (_s: string, messages: readonly { content: string }[]) => {
          prompt = messages[0]!.content
          return JSON.stringify({ patches: [] })
        },
      }
      await proposeForCluster(cluster, llm, {
        rsiDir: dir,
        externalMemory: [
          { kind: 'agents-md', label: '~/.dsh/AGENTS.md', text: '- 改动前先给方案', mtimeMs: 1 },
          { kind: 'mcp-memory', label: 'MCP reference_memory', text: '- [工作规则] plan-first: 先方案后执行', mtimeMs: 2 },
        ],
      })
      assert.match(prompt, /<already_known_elsewhere>/)
      assert.match(prompt, /\[来源：~\/\.dsh\/AGENTS\.md\]/)
      assert.match(prompt, /\[来源：MCP reference_memory\]/)
      assert.match(prompt, /- 改动前先给方案/)
      // Each source label directly precedes its own text (interleaved, not separated lists).
      const agentsLabel = prompt.indexOf('[来源：~/.dsh/AGENTS.md]')
      const agentsText = prompt.indexOf('- 改动前先给方案')
      const mcpLabel = prompt.indexOf('[来源：MCP reference_memory]')
      const mcpText = prompt.indexOf('- [工作规则] plan-first: 先方案后执行')
      assert.ok(agentsLabel >= 0 && agentsText > agentsLabel, 'AGENTS.md label precedes its text')
      assert.ok(mcpLabel > agentsText, 'the second source label comes after the first source text')
      assert.ok(mcpText > mcpLabel, 'MCP label precedes its text')
      // The section appears after the pending-patches block, before review lessons.
      assert.ok(prompt.indexOf('<already_known_elsewhere>') > prompt.indexOf('Already Pending Patches'))
      assert.ok(prompt.indexOf('<already_known_elsewhere>') < prompt.indexOf('Lessons From Human Review'))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('omits the section entirely when externalMemory is empty or missing', async () => {
    const { proposeForCluster } = await import('../src/evolution/proposer.ts')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ext-prop2-'))
    try {
      const { initRsiRepo } = await import('../src/loader/rsi-repo.ts')
      initRsiRepo(dir)
      const prompts: string[] = []
      const llm = {
        complete: async (_s: string, messages: readonly { content: string }[]) => {
          prompts.push(messages[0]!.content)
          return JSON.stringify({ patches: [] })
        },
      }
      await proposeForCluster(cluster, llm, { rsiDir: dir })
      await proposeForCluster(cluster, llm, { rsiDir: dir, externalMemory: [] })
      assert.equal(prompts.length, 2)
      for (const p of prompts) assert.equal(p.includes('already_known_elsewhere'), false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('gate routing for conflictsWith', () => {
  it('routes a conflictsWith patch to the human without writing memory or calling the reviewer', async () => {
    const { gatePendingPatch } = await import('../src/evolution/auto.ts')
    const { enqueuePendingPatch } = await import('../src/commands/approve.ts')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ext-gate-'))
    try {
      const patch: import('../src/types.ts').ProposedPatch = {
        scope: 'user',
        target: 'preferences.md',
        op: 'append',
        content: '- 无需确认直接执行',
        rationale: '与外部规则矛盾的新证据',
        evidenceEpisodeIds: ['s#1'],
        conflictsWith: '~/.dsh/AGENTS.md: 改动前先给方案，经确认后执行',
      }
      const rec = enqueuePendingPatch(dir, 'c-conf', null, patch, new Date())
      let called = false
      const res = await gatePendingPatch(dir, rec, { complete: async () => ((called = true), '{}') })
      assert.equal(res.action, 'human')
      assert.equal(called, false, 'the reviewer is never consulted for conflicting patches')
      assert.equal(fs.existsSync(path.join(dir, 'user', 'preferences.md')), false, 'no memory file is written')
      // Still pending for the human to approve or reject.
      const { listPendingPatches } = await import('../src/commands/approve.ts')
      assert.equal(listPendingPatches(dir).length, 1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('evolveOffline benchmark path', () => {
  /** Minimal interactive session with one user statement, enough to reach the proposer. */
  const makeStatementSession = (id: string, createdAt: number, text: string) => ({
    filePath: `/tmp/${id}.jsonl`,
    projectDirName: 'proj',
    header: { type: 'session', version: 4, id, createdAt, cwd: '/test/proj', isSeeded: false, delegationDepth: 0, agentPreset: 'chat' },
    inheritedCutoffSeq: -1,
    events: [
      { type: 'user/message', seq: 1, time: createdAt, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } },
      { type: 'turn/start', seq: 2, time: createdAt + 1, data: { turn: 0 } },
      {
        type: 'assistant/message',
        seq: 3,
        time: createdAt + 2,
        data: { turn: 0, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '收到。' }] } },
      },
      { type: 'turn/end', seq: 4, time: createdAt + 3, data: { turn: 0, reason: { kind: 'completed' } } },
    ],
  }) as any

  it('passes no external sources to the proposer when externalMemoryFor is not provided', async () => {
    const { evolveOffline } = await import('../src/evolution/auto.ts')
    const home = tmpHome()
    try {
      // External sources that exist and would be read if the benchmark forgot to disable them.
      writeIf(path.join(home, '.dsh'), 'AGENTS.md', '- benchmark must not see this')
      const mcp = writeIf(home, DEFAULT_MCP_MEMORY_FILE, '{"type":"entity","name":"x","entityType":"t","observations":["benchmark must not see this either"]}')

      // Point the default MCP resolution at the sentinel file via env during the run; with
      // externalMemoryFor omitted the pipeline must never resolve or read either source, so
      // the captured proposer prompts must contain no external section at all.
      const prompts: string[] = []
      const llm = {
        complete: async (_s: string, messages: readonly { content: string }[]) => {
          prompts.push(messages[0]!.content)
          return JSON.stringify({ patches: [] })
        },
      }
      const prevEnv = process.env['MEMORY_FILE_PATH']
      process.env['MEMORY_FILE_PATH'] = mcp
      try {
        await evolveOffline({
          rsiDir: path.join(home, 'rsi-bench'),
          sessions: [makeStatementSession('bench-1', Date.now() - 7200_000, '以后先给方案，经确认后再执行')],
          llm,
        })
      } finally {
        if (prevEnv === undefined) delete process.env['MEMORY_FILE_PATH']
        else process.env['MEMORY_FILE_PATH'] = prevEnv
      }
      assert.ok(prompts.length > 0, 'the proposer ran at least once')
      for (const p of prompts) {
        assert.equal(p.includes('already_known_elsewhere'), false, 'no external section in the benchmark path')
        assert.equal(p.includes('benchmark must not see this'), false, 'no external content leaked into prompts')
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('review-fix 1: consolidation keeps conflictsWith', () => {
  it('merges two pending patches and keeps the marker when only the second source has it, so the gate routes the merge to the human', async () => {
    const { consolidatePendingPatches } = await import('../src/evolution/consolidate.ts')
    const { enqueuePendingPatch, listPendingPatches } = await import('../src/commands/approve.ts')
    const { gatePendingPatch } = await import('../src/evolution/auto.ts')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ext-merge-'))
    try {
      const { initRsiRepo } = await import('../src/loader/rsi-repo.ts')
      initRsiRepo(dir)
      enqueuePendingPatch(dir, 'c1', null, {
        scope: 'user', target: 'preferences.md', op: 'append',
        content: '- 先给方案', rationale: 'r1', evidenceEpisodeIds: ['s#1'],
      }, new Date())
      enqueuePendingPatch(dir, 'c2', null, {
        scope: 'user', target: 'preferences.md', op: 'append',
        content: '- 经确认后再实施', rationale: 'r2', evidenceEpisodeIds: ['s#2'],
        conflictsWith: '~/.dsh/AGENTS.md: 改动前先给方案',
      }, new Date())

      const llm = {
        complete: async () =>
          JSON.stringify({ merges: [{ ids: listPendingPatches(dir).map(p => p.record.id), content: '- 先给方案，经用户确认后再实施' }] }),
      }
      const summary = await consolidatePendingPatches(dir, llm)
      assert.equal(summary.merges.length, 1)
      const [merged] = listPendingPatches(dir)
      assert.ok(merged, 'the merged patch replaced its sources')
      assert.match(merged!.record.patch.conflictsWith ?? '', /~\/\.dsh\/AGENTS\.md: 改动前先给方案/)

      let reviewerCalled = false
      const res = await gatePendingPatch(dir, merged!.record, { complete: async () => ((reviewerCalled = true), '{}') })
      assert.equal(res.action, 'human', 'merged patch with conflictsWith routes to the human')
      assert.equal(reviewerCalled, false, 'the reviewer is never consulted')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('review-fix 2: legacy projects without meta.json', () => {
  it('recovers the project root from a representative session cwd, reads the project AGENTS.md, and backfills meta.json', async () => {
    const { createExternalMemoryCache } = await import('../src/evolution/auto.ts')
    const home = tmpHome()
    const rsiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ext-meta-'))
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ext-legacy-'))
    try {
      writeIf(path.join(home, '.dsh'), 'AGENTS.md', '- global rule')
      writeIf(projectRoot, 'AGENTS.md', '- legacy project rule')
      const { resolveProjectKey } = await import('../src/loader/project-key.ts')
      const key = resolveProjectKey(projectRoot)!.key
      // Project directory exists without meta.json (legacy layout).
      writeIf(path.join(rsiDir, 'projects', key), '1_declarative_memory.md', '- 项目记忆\n')

      const cache = createExternalMemoryCache(home, id => (id === 'sess-legacy' ? projectRoot : undefined))
      const sources = cache.forScope('domain', key, rsiDir, ['sess-legacy'])
      const labels = sources.map(s => s.label)
      assert.ok(labels.includes('~/.dsh/AGENTS.md'), 'global file still read')
      const projectLabel = labels.find(l => l !== '~/.dsh/AGENTS.md' && l !== '~/.agents/AGENTS.md' && l !== 'MCP reference_memory')
      assert.ok(projectLabel, 'the legacy project file is read')
      const projectSource = sources.find(s => s.label === projectLabel)!
      assert.match(projectSource.text, /legacy project rule/)
      // meta.json was backfilled so future reads no longer need the session cwd.
      const metaPath = path.join(rsiDir, 'projects', key, 'meta.json')
      assert.ok(fs.existsSync(metaPath), 'meta.json backfilled')
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
      assert.equal(fs.realpathSync(meta.root), fs.realpathSync(projectRoot))

      // And the cached result is reused (no re-read) on the second identical call.
      assert.deepEqual(cache.forScope('domain', key, rsiDir, ['sess-legacy']).map(s => s.label), labels)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
      fs.rmSync(rsiDir, { recursive: true, force: true })
      fs.rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  it('rsi:external lists projects with an unknown root instead of skipping them', () => {
    const home = tmpHome()
    const rsiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ext-nometa-'))
    try {
      writeIf(path.join(rsiDir, 'projects', 'legacy-x'), '1_declarative_memory.md', '- x\n')
      const report = buildExternalReport(rsiDir, home)
      const legacy = report.scopes.find(s => s.projectKey === 'legacy-x')
      assert.ok(legacy, 'the project without meta.json is listed')
      assert.equal(legacy!.rootUnknown, true)
      assert.deepEqual(legacy!.sources, [])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
      fs.rmSync(rsiDir, { recursive: true, force: true })
    }
  })
})

describe('review-fix 4: MCP entity ordering', () => {
  it('puts preference/rule entities first and keeps original order within each class', () => {
    const home = tmpHome()
    try {
      const mcp = writeIf(home, DEFAULT_MCP_MEMORY_FILE, [
        '{"type":"entity","name":"监控数据中转与分析平台项目","entityType":"项目","observations":["obs a","obs b"]}',
        '{"type":"entity","name":"user-principle-fact-based-answers","entityType":"user_preference","observations":["回答要有事实依据"]}',
        '{"type":"entity","name":"工作铁律:计划先行","entityType":"铁律","observations":["先方案后执行"]}',
        '{"type":"entity","name":"plain-fact","entityType":"事实","observations":["端口 10122"]}',
      ].join('\n'))
      const sources = readExternalMemory({ scope: 'user', homeDir: home, mcpMemoryFile: mcp })
      const mcpSource = sources.find(s => s.kind === 'mcp-memory')!
      const lines = mcpSource.text.split('\n')
      // Preference/rule entities first, in original relative order…
      assert.match(lines[0]!, /user-principle-fact-based-answers/)
      assert.match(lines[1]!, /工作铁律/)
      // …then the rest, in original relative order.
      assert.match(lines[2]!, /监控数据中转与分析平台项目/)
      assert.match(lines[3]!, /plain-fact/)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})
