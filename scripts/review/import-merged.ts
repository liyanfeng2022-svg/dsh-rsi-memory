/**
 * Import a human-confirmed merged list (`merged-import.json`) into an RSI repository through
 * the same path as `/rsi-approve`: each entry becomes a pending record, then is approved
 * (L0 re-check, target write, EXPERIENCE.md entry, git commit).
 *
 * Usage:
 *   node --experimental-transform-types scripts/review/import-merged.ts \
 *     --list <merged-import.json> --source-rsi-dir <batch dir> [--rsi-dir ~/.dsh/rsi] [--apply]
 *
 * Without `--apply` it only validates and prints what would be written.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { enqueuePendingPatch, handleApproveCommand, listPendingPatches } from '../../src/commands/approve.ts'
import { resolvePatchTargetFilePath, validateProposedPatchL0 } from '../../src/evolution/probe-l0.ts'
import { resolveProjectKey } from '../../src/loader/project-key.ts'
import { ensureProjectDir, initRsiRepo } from '../../src/loader/rsi-repo.ts'
import { loadAllV4Sessions } from '../../src/sessions/reader.ts'
import type { PendingPatchRecord, ProjectKey, ProposedPatch } from '../../src/types.ts'

interface MergedEntry {
  key: string
  scope: ProposedPatch['scope']
  target: string
  projectKey: string | null
  content: string
  sourcePatchIds: string[]
  merged: boolean
}

function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

function readSourceRecords(sourceRsiDir: string): Map<string, PendingPatchRecord> {
  const out = new Map<string, PendingPatchRecord>()
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.json')) {
        const r = JSON.parse(fs.readFileSync(p, 'utf8')) as PendingPatchRecord
        out.set(r.id, r)
      }
    }
  }
  walk(path.join(sourceRsiDir, 'pending'))
  return out
}

function buildPatch(entry: MergedEntry, sources: PendingPatchRecord[], reviewedOn: string): ProposedPatch {
  const first = sources[0]!.patch
  const origin = entry.merged
    ? `人工评审（${reviewedOn}）确认，合并自 ${entry.sourcePatchIds.join('、')}。`
    : `人工评审（${reviewedOn}）确认，来源 ${entry.sourcePatchIds[0]}。`
  const { replacesEntry: _drop, ...rest } = first
  return {
    ...rest,
    scope: entry.scope,
    target: entry.target,
    op: 'append',
    content: entry.content,
    rationale: [origin, ...sources.map(s => s.patch.rationale)].join('\n\n'),
    evidenceEpisodeIds: [...new Set(sources.flatMap(s => s.patch.evidenceEpisodeIds))],
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const listPath = argValue(argv, '--list')
  const sourceRsiDir = argValue(argv, '--source-rsi-dir')
  if (!listPath || !sourceRsiDir) throw new Error('--list and --source-rsi-dir are required')
  const rsiDir = path.resolve(argValue(argv, '--rsi-dir') ?? path.join(os.homedir(), '.dsh', 'rsi'))
  const apply = argv.includes('--apply')
  const now = new Date()
  const reviewedOn = now.toISOString().slice(0, 10)

  const list = JSON.parse(fs.readFileSync(listPath, 'utf8')) as { entries: MergedEntry[] }
  const sources = readSourceRecords(sourceRsiDir)

  // Real project identities, so project directories get the same meta.json the loader writes.
  const projectKeys = new Map<string, ProjectKey>()
  for (const s of loadAllV4Sessions()) {
    const pk = resolveProjectKey(s.header.cwd)
    if (pk && !projectKeys.has(pk.key)) projectKeys.set(pk.key, pk)
  }

  const planned = list.entries.map(entry => {
    const srcs = entry.sourcePatchIds.map(id => {
      const r = sources.get(id)
      if (!r) throw new Error(`${entry.key}: source patch ${id} not found in ${sourceRsiDir}`)
      return r
    })
    const patch = buildPatch(entry, srcs, reviewedOn)
    const l0 = validateProposedPatchL0(patch, { rsiDir, projectKey: entry.projectKey })
    if (!l0.valid) throw new Error(`${entry.key}: L0 rejected (${l0.reasonCode}): ${l0.reason}`)
    if (entry.scope === 'domain' && !projectKeys.has(entry.projectKey ?? '')) {
      throw new Error(`${entry.key}: no session cwd resolves to project ${entry.projectKey}`)
    }
    const target = resolvePatchTargetFilePath(rsiDir, patch, entry.projectKey)
    return { entry, patch, clusterId: srcs[0]!.clusterId, target }
  })

  for (const p of planned) {
    const proj = p.entry.projectKey ? ` (${projectKeys.get(p.entry.projectKey)?.root})` : ''
    console.log(`${p.entry.key}  ${p.entry.scope}  -> ${p.target}${proj}`)
  }
  if (!apply) {
    console.log(`\nDry run: ${planned.length} entries pass L0. Re-run with --apply to write ${rsiDir}.`)
    return
  }

  initRsiRepo(rsiDir)
  const before = new Set(listPendingPatches(rsiDir).map(p => p.record.id))
  for (const p of planned) {
    if (p.entry.scope === 'domain') ensureProjectDir(rsiDir, projectKeys.get(p.entry.projectKey!)!, now)
    const record = enqueuePendingPatch(rsiDir, p.clusterId, p.entry.projectKey, p.patch, now)
    if (before.has(record.id)) throw new Error(`${p.entry.key}: ${record.id} was already pending in ${rsiDir}`)
    const res = await handleApproveCommand(record.id, { rsiDir, now: () => now })
    console.log(`${p.entry.key}  ${res.kind}: ${res.text}`)
    if (res.kind !== 'success') throw new Error(`${p.entry.key}: import stopped`)
  }
}

main().catch(err => {
  console.error(String(err instanceof Error ? err.message : err))
  process.exit(1)
})
