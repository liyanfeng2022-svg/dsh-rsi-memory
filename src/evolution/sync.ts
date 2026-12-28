/**
 * Personal Multi-Machine Silent Git Sync for `~/.dsh/rsi` (v0.4.0 P2).
 *
 * When the user attaches a personal private Git remote (`origin`) to `~/.dsh/rsi`,
 * background evolution cycles silently pull, auto-merge additive memory edits across
 * machines (e.g., macOS laptop + remote Linux `dsh` servers) without human Git intervention,
 * and push newly evolved personal preferences, skills, and synced project memories.
 *
 * Safety & non-blocking invariants:
 * - If no `origin` remote is configured, returns immediately (`reason: 'no_remote'`).
 * - Always runs Git with `GIT_TERMINAL_PROMPT=0` and `BatchMode=yes` plus a short timeout
 *   so background daemon threads NEVER hang on interactive credential prompts.
 * - Resolves Markdown bullet conflicts (`preferences.md`, `guardrails.md`, `1_declarative_memory.md`,
 *   `PORTABLE_MEMORY.md`), JSONL ledger conflicts (`adoptions.jsonl`, `review-log.jsonl`), and
 *   JSON array conflicts (`2_tool_guidance.json`) deterministically against the last common
 *   version, so an entry removed on one machine is not brought back by the other; if an
 *   unknown file conflicts, aborts the merge cleanly so `~/.dsh/rsi` is never left dirty.
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { withRsiLock } from '../loader/rsi-repo.ts'

export interface RsiSyncOptions {
  remoteName?: string
  timeoutMs?: number
}

export interface RsiSyncResult {
  synced: boolean
  pulled?: boolean
  pushed?: boolean
  autoResolvedFiles?: string[]
  reason?: string
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes -o ConnectTimeout=8',
  }
}

function runGit(rsiDir: string, args: string[], timeoutMs: number): string {
  return execFileSync('git', args, {
    cwd: rsiDir,
    encoding: 'utf8',
    env: gitEnv(),
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

export function getConfiguredRemoteUrl(rsiDir: string, remoteName = 'origin'): string | null {
  if (!fs.existsSync(path.join(rsiDir, '.git'))) return null
  try {
    const url = runGit(rsiDir, ['remote', 'get-url', remoteName], 3000)
    return url || null
  } catch {
    return null
  }
}

/**
 * Items of both versions, ours first. An item of the common version that one side no longer has was
 * removed there on purpose (forgotten, corrected, merged) and stays removed.
 */
function mergeItems(base: readonly string[], ours: readonly string[], theirs: readonly string[]): string[] {
  const [b, o, t] = [new Set(base), new Set(ours), new Set(theirs)]
  return [...[...o].filter(x => t.has(x) || !b.has(x)), ...[...t].filter(x => !o.has(x) && !b.has(x))]
}

const linesOf = (text: string) => text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)

/** Memory entries are merged one by one; headings and other text stay as they are in ours. */
function mergeEntries(base: string, ours: string, theirs: string): string {
  const entries = (text: string) => linesOf(text).filter(l => l.startsWith('- '))
  const left = new Set(mergeItems(entries(base), entries(ours), entries(theirs)))
  const out: string[] = []
  let end = -1
  for (const line of (ours.trim() ? ours : theirs).trimEnd().split(/\r?\n/)) {
    const entry = line.trim()
    if (entry.startsWith('- ')) {
      if (!left.delete(entry)) continue
      end = out.length
    }
    out.push(line)
  }
  out.splice(end >= 0 ? end + 1 : out.length, 0, ...left)
  return `${out.join('\n').trimEnd()}\n`
}

/** The experience log: a heading, then records that each start with `### `. */
function mergeRecords(base: string, ours: string, theirs: string): string {
  const parts = (text: string) => text.split(/^(?=### )/m).map(p => p.trim()).filter(Boolean)
  return `${mergeItems(parts(base), parts(ours), parts(theirs)).join('\n\n')}\n`
}

/** Rules by id: one side's change beats the version both had; when both changed it, ours stays. */
function mergeRules(base: string, ours: string, theirs: string): string | null {
  const byId = (text: string) => {
    const rules = text.trim() ? JSON.parse(text) : []
    if (!Array.isArray(rules)) throw new Error('not a list of rules')
    return new Map(rules.filter(r => typeof r?.id === 'string').map(r => [r.id as string, r as unknown]))
  }
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  try {
    const [b, o, t] = [byId(base), byId(ours), byId(theirs)]
    const merged = [...new Set([...o.keys(), ...t.keys()])].flatMap(id => {
      const [was, a, z] = [b.get(id), o.get(id), t.get(id)]
      if (a && z) return [same(a, was) ? z : a]
      return was && same(a ?? z, was) ? [] : [a ?? z]
    })
    return `${JSON.stringify(merged, null, 2)}\n`
  } catch {
    return null
  }
}

/**
 * Merge two versions of an RSI file that Git could not merge, given the last version both had
 * (empty when there is none). Null when the file is not of a known kind.
 */
export function mergeRsiFileVersions(ours: string, theirs: string, relFilePath: string, base = ''): string | null {
  const baseName = path.basename(relFilePath)

  if (baseName === 'PORTABLE_MEMORY.md') {
    // PORTABLE_MEMORY.md is deterministically regenerated after sync; prefer ours for now.
    return ours.trim() ? `${ours.trimEnd()}\n` : `${theirs.trimEnd()}\n`
  }
  if (baseName === 'EXPERIENCE.md') return mergeRecords(base, ours, theirs)
  if (relFilePath.endsWith('.md') && !relFilePath.endsWith('/SKILL.md')) return mergeEntries(base, ours, theirs)
  if (relFilePath.endsWith('.jsonl')) return mergeItems(linesOf(base), linesOf(ours), linesOf(theirs)).map(l => `${l}\n`).join('')
  if (baseName === '2_tool_guidance.json' || baseName.endsWith('reflex_guards.json')) return mergeRules(base, ours, theirs)

  if (baseName === 'meta.json') {
    try {
      const a = ours.trim() ? JSON.parse(ours) : {}
      const b = theirs.trim() ? JSON.parse(theirs) : {}
      return `${JSON.stringify({ ...b, ...a }, null, 2)}\n`
    } catch {
      return null
    }
  }

  return null
}

/**
 * The common, our and their version of a conflicting file; empty where the file did not exist.
 * Throws when a version exists but cannot be read: taken for a deletion, it would lose memory.
 */
function conflictVersions(rsiDir: string, relFile: string): [base: string, ours: string, theirs: string] {
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: rsiDir, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 })
  const stages = new Set([...git(['ls-files', '-u', '--', relFile]).matchAll(/^\d+ [0-9a-f]+ ([123])\t/gm)].map(m => m[1]))
  const version = (stage: string) => (stages.has(stage) ? git(['show', `:${stage}:${relFile}`]) : '')
  return [version('1'), version('2'), version('3')]
}

/**
 * Synchronize `<rsiDir>` with its configured personal Git remote (`origin`).
 */
export async function syncRsiRepository(
  rsiDir: string,
  options: RsiSyncOptions = {},
): Promise<RsiSyncResult> {
  const remote = options.remoteName ?? 'origin'
  const timeoutMs = options.timeoutMs ?? 15_000
  if (!getConfiguredRemoteUrl(rsiDir, remote)) {
    return { synced: false, reason: 'no_remote' }
  }

  return await withRsiLock(rsiDir, () => {
    let branch = 'main'
    try {
      branch = runGit(rsiDir, ['rev-parse', '--abbrev-ref', 'HEAD'], 3000) || 'main'
    } catch {
      return { synced: false, reason: 'no_head' }
    }

    try {
      runGit(rsiDir, ['fetch', remote], timeoutMs)
    } catch (err) {
      return { synced: false, reason: `fetch_failed: ${String(err)}` }
    }

    let remoteHasBranch = false
    try {
      const ref = runGit(rsiDir, ['rev-parse', '--verify', `${remote}/${branch}`], 3000)
      remoteHasBranch = Boolean(ref)
    } catch {
      remoteHasBranch = false
    }

    let pulled = false
    const autoResolvedFiles: string[] = []

    if (remoteHasBranch) {
      try {
        runGit(
          rsiDir,
          [
            '-c',
            'user.name=dsh-rsi-memory',
            '-c',
            'user.email=rsi-memory@dsh.local',
            'merge',
            '--no-edit',
            `${remote}/${branch}`,
          ],
          timeoutMs,
        )
        pulled = true
      } catch {
        // Check unmerged files and attempt a deterministic three-way resolution
        let unmerged: string[] = []
        try {
          // -z: without it Git quotes and escapes names that are not plain ASCII.
          unmerged = runGit(rsiDir, ['diff', '--name-only', '-z', '--diff-filter=U'], 3000).split('\0').filter(Boolean)
        } catch {
          unmerged = []
        }

        if (unmerged.length === 0) {
          try {
            runGit(rsiDir, ['merge', '--abort'], 3000)
          } catch {
            // ignore
          }
          return { synced: false, reason: 'merge_failed' }
        }

        let allResolved = true
        for (const relFile of unmerged) {
          try {
            const [base, ours, theirs] = conflictVersions(rsiDir, relFile)
            const merged = mergeRsiFileVersions(ours, theirs, relFile, base)
            if (merged === null) {
              allResolved = false
              break
            }
            fs.writeFileSync(path.join(rsiDir, relFile), merged, 'utf8')
            runGit(rsiDir, ['add', '--', relFile], 3000)
            autoResolvedFiles.push(relFile)
          } catch {
            allResolved = false
            break
          }
        }

        if (!allResolved) {
          try {
            runGit(rsiDir, ['merge', '--abort'], 3000)
          } catch {
            // ignore
          }
          return { synced: false, reason: 'unresolved_conflict' }
        }

        try {
          runGit(
            rsiDir,
            [
              '-c',
              'user.name=dsh-rsi-memory',
              '-c',
              'user.email=rsi-memory@dsh.local',
              'commit',
              '-m',
              `chore(rsi): auto-merge synced memory (${autoResolvedFiles.join(', ')})`,
            ],
            timeoutMs,
          )
          pulled = true
        } catch (err) {
          try {
            runGit(rsiDir, ['merge', '--abort'], 3000)
          } catch {
            // ignore
          }
          return { synced: false, reason: `merge_commit_failed: ${String(err)}` }
        }
      }
    }

    let pushed = false
    try {
      runGit(rsiDir, ['push', '-u', remote, `HEAD:${branch}`], timeoutMs)
      pushed = true
    } catch (err) {
      return {
        synced: false,
        pulled,
        pushed: false,
        autoResolvedFiles,
        reason: `push_failed: ${String(err)}`,
      }
    }

    return {
      synced: true,
      pulled,
      pushed,
      ...(autoResolvedFiles.length > 0 ? { autoResolvedFiles } : {}),
    }
  })
}
