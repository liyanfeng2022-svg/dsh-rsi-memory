/**
 * Regression tests for the 6 improvements bundled in v0.2.2 from multi-environment feedback:
 * 1. Stale gate marker cleared on re-enqueue; already-adopted pending files cleaned up.
 * 2. L0 rejects multi-line bullet entries for declarative/preference/guardrail markdown targets.
 * 3. Symlink-safe CLI entrypoint detection & tmp/probe directory exclusion in project-key.
 * 4. Domain proposer receives global user/invariant memory read-only for cross-scope deduplication.
 * 5. Broad catch-all project_requirement topic does not trigger automatic trial rollback.
 * 6. `/rsi-diag` produces a redacted diagnostic summary without leaking paths or memory text.
 */

import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { enqueuePendingPatch, listPendingPatches } from '../src/commands/approve.ts'
import { buildDiagnosticReport } from '../src/commands/memory.ts'
import { appendAdoption } from '../src/evolution/adoption.ts'
import { validateProposedPatchL0 } from '../src/evolution/probe-l0.ts'
import { loadScopeMemoryFiles } from '../src/evolution/proposer.ts'
import { evaluateTrials, TRIAL_MIN_SESSIONS } from '../src/evolution/trial.ts'
import { resolveProjectKey } from '../src/loader/project-key.ts'
import { initRsiRepo } from '../src/loader/rsi-repo.ts'
import { isDirectCliExecution } from '../src/loader/services.ts'
import type { ProposedPatch } from '../src/types.ts'

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

describe('v0.2.2 multi-environment feedback fixes', () => {
  it('clears stale gate marker when re-enqueuing the same cluster patch', () => {
    const rsiDir = makeTmpDir('rsi-v022-gate-')
    try {
      initRsiRepo(rsiDir)
      const patch: ProposedPatch = {
        scope: 'domain',
        target: '1_declarative_memory.md',
        op: 'append',
        content: '- Run schema check before querying sqlite.',
        rationale: 'Evidence from repeated sqlite errors.',
        evidenceEpisodeIds: ['ep-1'],
      }
      const first = enqueuePendingPatch(rsiDir, 'c-1', 'proj-1', patch, new Date('2026-12-11T01:00:00Z'))
      const markerPath = path.join(rsiDir, 'gate', `${first.id}.json`)
      fs.mkdirSync(path.dirname(markerPath), { recursive: true })
      fs.writeFileSync(markerPath, JSON.stringify({ patchCreatedAt: first.createdAt }), 'utf8')
      assert.equal(fs.existsSync(markerPath), true)

      enqueuePendingPatch(rsiDir, 'c-1', 'proj-1', patch, new Date('2026-12-11T02:00:00Z'))
      assert.equal(fs.existsSync(markerPath), false)
      assert.equal(listPendingPatches(rsiDir).length, 1)
    } finally {
      fs.rmSync(rsiDir, { recursive: true, force: true })
    }
  })

  it('rejects multi-line bullet patches for markdown memory targets in L0', () => {
    const multiLine: ProposedPatch = {
      scope: 'domain',
      target: '1_declarative_memory.md',
      op: 'append',
      content: '- Rule one.\n- Rule two.',
      rationale: 'Two unrelated rules.',
      evidenceEpisodeIds: ['ep-1'],
    }
    const res = validateProposedPatchL0(multiLine, { projectKey: 'proj-1' })
    assert.equal(res.valid, false)
    assert.equal(res.reasonCode, 'invalid_schema')

    const singleLine: ProposedPatch = {
      ...multiLine,
      content: '- Rule one only.',
    }
    assert.equal(validateProposedPatchL0(singleLine, { projectKey: 'proj-1' }).valid, true)
  })

  it('detects direct CLI execution through symlinks and excludes /tmp and dsh-probe-* project keys', () => {
    const tmp = makeTmpDir('rsi-v022-cli-')
    try {
      const realScript = path.join(tmp, 'real-cli.js')
      const linkScript = path.join(tmp, 'linked-cli.js')
      fs.writeFileSync(realScript, '// cli\n', 'utf8')
      fs.symlinkSync(realScript, linkScript)

      const metaUrl = pathToFileURL(fs.realpathSync(realScript)).href
      assert.equal(isDirectCliExecution(metaUrl, realScript), true)
      assert.equal(isDirectCliExecution(metaUrl, linkScript), true)
      assert.equal(isDirectCliExecution(metaUrl, path.join(tmp, 'other.js')), false)

      const probeDir = path.join(os.tmpdir(), 'dsh-probe-abc123')
      fs.mkdirSync(probeDir, { recursive: true })
      try {
        assert.equal(resolveProjectKey(os.tmpdir()), null)
        assert.equal(resolveProjectKey(probeDir), null)
      } finally {
        fs.rmSync(probeDir, { recursive: true, force: true })
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('loads global user/invariant memory read-only when proposing domain patches', () => {
    const rsiDir = makeTmpDir('rsi-v022-scope-')
    try {
      initRsiRepo(rsiDir)
      fs.writeFileSync(path.join(rsiDir, 'user', 'preferences.md'), '## User Preferences\n\n- Always plan first.\n', 'utf8')
      fs.writeFileSync(path.join(rsiDir, 'invariant', 'guardrails.md'), '## Guardrails\n\n- Do not repeat read.\n', 'utf8')
      const { files } = loadScopeMemoryFiles(rsiDir, 'domain', 'proj-1')
      const keys = Object.keys(files)
      assert.ok(keys.some(k => k.includes('user/preferences.md')))
      assert.ok(keys.some(k => k.includes('invariant/guardrails.md')))
    } finally {
      fs.rmSync(rsiDir, { recursive: true, force: true })
    }
  })

  it('does not auto-rollback entries attributed solely to broad project_requirement buckets', () => {
    const rsiDir = makeTmpDir('rsi-v022-trial-')
    try {
      initRsiRepo(rsiDir)
      const adoptedAt = '2026-12-01T00:00:00Z'
      const adoptedMs = Date.parse(adoptedAt)
      appendAdoption(rsiDir, {
        adoptedAt,
        patchId: 'patch-broad',
        scope: 'domain',
        projectKey: 'proj-1',
        target: '1_declarative_memory.md',
        contentPreview: '- Use light blue palette.',
        content: '- Use light blue palette.',
        trial: true,
        topicKeys: ['domain:proj-1|user_correction|domain_correction:project_requirement'],
      })
      appendAdoption(rsiDir, {
        adoptedAt,
        patchId: 'patch-specific',
        scope: 'domain',
        projectKey: 'proj-1',
        target: '1_declarative_memory.md',
        contentPreview: '- Run sqlite schema first.',
        content: '- Run sqlite schema first.',
        trial: true,
        topicKeys: ['domain:proj-1|command_retry_chain|cmd:sqlite3:exit_1'],
      })

      const sessions: Parameters<typeof evaluateTrials>[1][number][] = []
      // Before: 10 clean sessions (0 affected)
      for (let i = 0; i < 10; i++) {
        sessions.push({
          sessionId: `before-${i}`,
          projectKey: 'proj-1',
          createdAt: adoptedMs - (i + 1) * 86_400_000,
          episodes: [],
        })
      }
      // After: TRIAL_MIN_SESSIONS sessions, all hitting both topics (verdict = '变差')
      for (let i = 0; i < TRIAL_MIN_SESSIONS; i++) {
        sessions.push({
          sessionId: `after-${i}`,
          projectKey: 'proj-1',
          createdAt: adoptedMs + (i + 1) * 3_600_000,
          episodes: [
            {
              topicKey: 'domain:proj-1|user_correction|domain_correction:project_requirement',
              signalType: 'user_correction' as const,
            },
            {
              topicKey: 'domain:proj-1|command_retry_chain|cmd:sqlite3:exit_1',
              signalType: 'command_retry_chain' as const,
            },
          ],
        })
      }

      const decisions = evaluateTrials(rsiDir, sessions, new Date('2026-12-11T00:00:00Z'))
      const broad = decisions.find(d => d.adoption.patchId === 'patch-broad')
      const specific = decisions.find(d => d.adoption.patchId === 'patch-specific')
      assert.equal(broad?.action, 'keep')
      assert.equal(specific?.action, 'rollback')
    } finally {
      fs.rmSync(rsiDir, { recursive: true, force: true })
    }
  })

  it('builds a redacted /rsi-diag report without leaking paths or memory text', () => {
    const rsiDir = makeTmpDir('rsi-v022-diag-')
    try {
      initRsiRepo(rsiDir)
      const projDir = path.join(rsiDir, 'projects', 'secret-project-12345678')
      fs.mkdirSync(projDir, { recursive: true })
      fs.writeFileSync(
        path.join(projDir, '1_declarative_memory.md'),
        '## Project Declarative Memory\n\n- SECRET_TOKEN_RULE_TEXT\n',
        'utf8',
      )
      const report = buildDiagnosticReport(rsiDir, new Date('2026-12-11T12:00:00Z'))
      assert.match(report, /RSI 插件诊断摘要/)
      assert.match(report, /project-1: 1条/)
      assert.doesNotMatch(report, /secret-project-12345678/)
      assert.doesNotMatch(report, /SECRET_TOKEN_RULE_TEXT/)
    } finally {
      fs.rmSync(rsiDir, { recursive: true, force: true })
    }
  })
})
