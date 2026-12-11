import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  compileShadowGuardsForProject,
  formatGuardHitsReport,
  readGuardHits,
} from '../src/loader/shadow-guard.ts'

describe('shadow guard config-driven pilot', () => {
  it('loads rules from project shadow_guards.json, logs matches without blocking, and ignores read-only calls or unconfigured projects', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-shadow-'))
    try {
      // Unconfigured project has no shadow guard
      assert.equal(compileShadowGuardsForProject(dir, 'other-app-00000000'), null)

      const projKey = 'demo-app-12345678'
      const projDir = path.join(dir, 'projects', projKey)
      fs.mkdirSync(projDir, { recursive: true })
      fs.writeFileSync(
        path.join(projDir, 'shadow_guards.json'),
        JSON.stringify([
          {
            id: 'demo-ops-cmd-delivery',
            description: 'Log root/ops commands without blocking',
            toolName: 'bash',
            field: 'command',
            regex:
              '(?:^|[\\s;&|(])(?:sudo\\b|systemctl\\b|ssh\\b[^\\n]*(?:\\bsudo\\b|\\bsystemctl\\b|\\b(?:cp|mv|rm|chmod|chown|tee|mkdir|install)\\b|sed\\s+-i|>>?\\s*\\/))',
          },
        ]),
        'utf8',
      )

      const guard = compileShadowGuardsForProject(dir, projKey, {
        now: () => new Date('2026-12-10T01:00:00Z'),
      })
      assert.ok(guard)

      // 1. sudo -> recorded, returns undefined (never blocks)
      assert.equal(guard!({ name: 'bash', arguments: { command: 'sudo systemctl restart demo-svc' } }), undefined)
      // 2. systemctl -> recorded
      assert.equal(guard!({ name: 'bash', arguments: { command: 'systemctl enable --now demo.service' } }), undefined)
      // 3. ssh remote write (subagent) -> recorded with isSubagent=true
      assert.equal(
        guard!({
          name: 'bash',
          arguments: { command: 'ssh staging "cp /tmp/a.conf /etc/nginx/a.conf"' },
          agent: { delegationDepth: 1 },
        }),
        undefined,
      )
      // 4. read-only ssh -> NOT recorded
      assert.equal(guard!({ name: 'bash', arguments: { command: 'ssh staging "ls -la /srv/demo"' } }), undefined)
      // 5. non-bash tool -> NOT recorded
      assert.equal(guard!({ name: 'read', arguments: { file_path: '/workspace/demo-app/README.md' } }), undefined)

      const hits = readGuardHits(dir)
      assert.equal(hits.length, 3)
      assert.equal(hits.filter(h => !h.isSubagent).length, 2)
      assert.equal(hits.filter(h => h.isSubagent).length, 1)

      const report = formatGuardHitsReport(hits)
      assert.match(report, /demo-ops-cmd-delivery/)
      assert.match(report, /\| 3 \| 2 \| 1 \|/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
