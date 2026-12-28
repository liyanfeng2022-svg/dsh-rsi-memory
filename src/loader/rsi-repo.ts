/**
 * Storage & physical directory management for `~/.dsh/rsi/` (Section 3 & Section 6).
 *
 * Responsibilities:
 * - Initialize `~/.dsh/rsi/` directory layout and `.gitignore` (`traces/` and `analysis/` ignored).
 * - Initialize `~/.dsh/rsi/` as a standalone git repository if `.git` does not exist.
 * - Acquire/release file lock (`.rsi.lock`) before mutating `~/.dsh/rsi/`.
 * - Manage `projects/<project-key>/meta.json` (git-tracked: `root`, `kind`, `createdAt`) and
 *   `projects/<project-key>/usage.json` (gitignored: `lastUsedAt`), plus the 180-day archive check.
 * - Clean up expired trace files (`traces/*.friction.json` older than 30 days).
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ProjectKey } from '../types.ts'

/**
 * Git-tracked project identity (`projects/<key>/meta.json`). Stable: written once on
 * creation, so it never leaves the repository dirty.
 */
export interface ProjectMeta {
  key: string
  root: string
  kind: 'git' | 'directory'
  gitCommonDir?: string
  remoteUrl?: string
  createdAt: string
}

/**
 * Untracked, frequently-updated usage record (`projects/<key>/usage.json`, gitignored).
 * Split from `meta.json` so touching a project on every `agent/created` does not leave
 * uncommitted changes in `~/.dsh/rsi`.
 */
export interface ProjectUsage {
  lastUsedAt: string
}

/** Lines that must be present in `~/.dsh/rsi/.gitignore`; missing ones are appended. */
export const RSI_GITIGNORE_REQUIRED_LINES = [
  'traces/',
  'statements/',
  'discoveries/',
  'workflows/',
  'state/',
  'gate/',
  'analysis/',
  'pending/',
  'proposals/',
  'usage/',
  '.rsi.lock',
  'projects/*/usage.json',
  '.skills-version',
] as const

export const RSI_GITIGNORE_CONTENT = [
  '# Ignore raw friction traces and Stage 0 analysis artifacts (contain code & outputs),',
  '# the write lock, and per-project usage timestamps (churn on every session).',
  ...RSI_GITIGNORE_REQUIRED_LINES,
  '',
].join('\n')

const LEGACY_USAGE_MIGRATION_MESSAGE = 'chore(rsi): move lastUsedAt to usage.json'

export function getDefaultRsiDir(homeDir: string = os.homedir()): string {
  if (process.env.DSH_RSI_DIR && process.env.DSH_RSI_DIR.trim().length > 0) {
    return path.resolve(process.env.DSH_RSI_DIR.trim())
  }
  return path.join(homeDir, '.dsh', 'rsi')
}

/**
 * Initialize `~/.dsh/rsi` directory tree, `.gitignore`, and git repository.
 */
export function initRsiRepo(rsiDir: string = getDefaultRsiDir()): void {
  const dirs = [
    rsiDir,
    path.join(rsiDir, 'invariant', 'skills'),
    path.join(rsiDir, 'user'),
    path.join(rsiDir, 'projects'),
    path.join(rsiDir, 'pending', 'invariant'),
    path.join(rsiDir, 'pending', 'user'),
    path.join(rsiDir, 'pending', 'projects'),
    path.join(rsiDir, 'proposals', 'log'),
    path.join(rsiDir, 'usage'),
    path.join(rsiDir, 'traces'),
    path.join(rsiDir, 'analysis'),
  ]
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true })
  }

  const gitignorePath = path.join(rsiDir, '.gitignore')
  let gitignoreUpdated = false
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, RSI_GITIGNORE_CONTENT, 'utf8')
  } else {
    const existing = fs.readFileSync(gitignorePath, 'utf8')
    const present = new Set(existing.split(/\r?\n/).map(line => line.trim()))
    const missing = RSI_GITIGNORE_REQUIRED_LINES.filter(line => !present.has(line))
    if (missing.length > 0) {
      fs.writeFileSync(
        gitignorePath,
        `${existing.trimEnd()}\n${missing.join('\n')}\n`,
        'utf8',
      )
      gitignoreUpdated = true
    }
  }

  const dotGitDir = path.join(rsiDir, '.git')
  if (!fs.existsSync(dotGitDir)) {
    try {
      execFileSync('git', ['init'], {
        cwd: rsiDir,
        stdio: ['ignore', 'ignore', 'ignore'],
      })
      execFileSync('git', ['config', 'user.name', 'dsh-rsi-memory'], {
        cwd: rsiDir,
        stdio: ['ignore', 'ignore', 'ignore'],
      })
      execFileSync('git', ['config', 'user.email', 'rsi-memory@dsh.local'], {
        cwd: rsiDir,
        stdio: ['ignore', 'ignore', 'ignore'],
      })
      execFileSync('git', ['add', '-A'], {
        cwd: rsiDir,
        stdio: ['ignore', 'ignore', 'ignore'],
      })
      execFileSync('git', ['commit', '-m', 'chore(rsi): initialize rsi memory repository'], {
        cwd: rsiDir,
        stdio: ['ignore', 'ignore', 'ignore'],
      })
    } catch {
      // If git is unavailable in a minimal test environment, directory structure still works.
    }
  } else if (gitignoreUpdated) {
    // Existing repository: commit the appended ignore lines so the tree stays clean.
    gitCommitPaths(rsiDir, ['.gitignore'], 'chore(rsi): update .gitignore')
  }

  migrateLegacyProjectUsage(rsiDir)
}

/**
 * Stage and commit paths inside an already-initialized `rsiDir` (no re-initialization).
 * Returns true if a commit was created.
 */
function gitCommitPaths(rsiDir: string, filePaths: string[], commitMessage: string): boolean {
  try {
    const relPaths = filePaths.map(p => (path.isAbsolute(p) ? path.relative(rsiDir, p) : p))
    if (relPaths.length === 0) return false
    execFileSync('git', ['add', '-A', '--', ...relPaths], {
      cwd: rsiDir,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    const status = execFileSync('git', ['status', '--porcelain', '--', ...relPaths], {
      cwd: rsiDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (!status) return false

    execFileSync(
      'git',
      [
        '-c',
        'user.name=dsh-rsi-memory',
        '-c',
        'user.email=rsi-memory@dsh.local',
        'commit',
        '-m',
        commitMessage,
        '--',
        ...relPaths,
      ],
      {
        cwd: rsiDir,
        stdio: ['ignore', 'ignore', 'ignore'],
      },
    )
    return true
  } catch {
    return false
  }
}

/**
 * Commit specified relative or absolute file paths inside `rsiDir`.
 * Returns true if a commit was created, or false if there were no changes or git failed.
 */
export function commitRsiChange(
  rsiDir: string,
  filePaths: string[],
  commitMessage: string,
): boolean {
  try {
    initRsiRepo(rsiDir)
  } catch {
    return false
  }
  return gitCommitPaths(rsiDir, filePaths, commitMessage)
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Acquire an exclusive file lock (`.rsi.lock`) inside `rsiDir` before writing.
 */
export async function withRsiLock<T>(
  rsiDir: string,
  fn: () => Promise<T> | T,
  options: { timeoutMs?: number; staleMs?: number; retryIntervalMs?: number } = {},
): Promise<T> {
  fs.mkdirSync(rsiDir, { recursive: true })
  const lockPath = path.join(rsiDir, '.rsi.lock')
  const timeoutMs = options.timeoutMs ?? 5000
  const staleMs = options.staleMs ?? 30000
  const retryIntervalMs = options.retryIntervalMs ?? 25
  const deadline = Date.now() + timeoutMs

  let fd: number | undefined
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, 'wx')
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, time: Date.now() }), 'utf8')
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'EEXIST') throw err
      // Check if lock is stale
      try {
        const st = fs.statSync(lockPath)
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath)
          continue
        }
      } catch {
        // Lock was just removed
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for RSI lock at ${lockPath}`)
      }
      await sleepMs(retryIntervalMs)
    }
  }

  try {
    return await fn()
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(lockPath)
    } catch {
      // ignore
    }
  }
}

function projectDir(rsiDir: string, key: string): string {
  return path.join(rsiDir, 'projects', key)
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function writeJson(filePath: string, value: unknown): void {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** Read the git-tracked identity record. Accepts legacy files that still carry `lastUsedAt`. */
export function readProjectMeta(rsiDir: string, key: string): ProjectMeta | null {
  const raw = readJsonObject(path.join(projectDir(rsiDir, key), 'meta.json'))
  if (
    !raw ||
    typeof raw.key !== 'string' ||
    typeof raw.root !== 'string' ||
    (raw.kind !== 'git' && raw.kind !== 'directory')
  ) {
    return null
  }
  const createdAt =
    typeof raw.createdAt === 'string'
      ? raw.createdAt
      : typeof raw.lastUsedAt === 'string'
        ? raw.lastUsedAt
        : new Date(0).toISOString()
  return {
    key: raw.key,
    root: raw.root,
    kind: raw.kind,
    ...(typeof raw.gitCommonDir === 'string' ? { gitCommonDir: raw.gitCommonDir } : {}),
    ...(typeof raw.remoteUrl === 'string' ? { remoteUrl: raw.remoteUrl } : {}),
    createdAt,
  }
}

/**
 * Last-used timestamp: `usage.json` first, then legacy `meta.json.lastUsedAt` for
 * repositories that have not been migrated yet.
 */
export function readProjectLastUsedAt(rsiDir: string, key: string): string | null {
  const dir = projectDir(rsiDir, key)
  const usage = readJsonObject(path.join(dir, 'usage.json'))
  if (usage && typeof usage.lastUsedAt === 'string') return usage.lastUsedAt
  const legacy = readJsonObject(path.join(dir, 'meta.json'))
  if (legacy && typeof legacy.lastUsedAt === 'string') return legacy.lastUsedAt
  return null
}

/**
 * Write `usage.json` only when the calendar day (UTC) changes, so repeated
 * `agent/created` events within a day cost a single read.
 * Returns true if the file was written.
 */
function writeProjectUsageIfChanged(rsiDir: string, key: string, now: Date): boolean {
  const usagePath = path.join(projectDir(rsiDir, key), 'usage.json')
  const nowIso = now.toISOString()
  const current = readJsonObject(usagePath)
  if (current && typeof current.lastUsedAt === 'string' && current.lastUsedAt.slice(0, 10) === nowIso.slice(0, 10)) {
    return false
  }
  writeJson(usagePath, { lastUsedAt: nowIso } satisfies ProjectUsage)
  return true
}

/**
 * Migrate a single legacy `meta.json` (with `lastUsedAt`) to the split layout.
 * Returns the `meta.json` path if it was rewritten.
 */
function migrateLegacyProjectMetaFile(rsiDir: string, key: string): string | null {
  const dir = projectDir(rsiDir, key)
  const metaPath = path.join(dir, 'meta.json')
  const raw = readJsonObject(metaPath)
  if (!raw || typeof raw.lastUsedAt !== 'string') return null
  const meta = readProjectMeta(rsiDir, key)
  if (!meta) return null

  const usagePath = path.join(dir, 'usage.json')
  const usage = readJsonObject(usagePath)
  const usageLast = usage && typeof usage.lastUsedAt === 'string' ? Date.parse(usage.lastUsedAt) : Number.NaN
  const legacyLast = Date.parse(raw.lastUsedAt)
  // Keep whichever timestamp is newer.
  if (Number.isNaN(usageLast) || (!Number.isNaN(legacyLast) && legacyLast > usageLast)) {
    writeJson(usagePath, { lastUsedAt: raw.lastUsedAt } satisfies ProjectUsage)
  }
  writeJson(metaPath, meta)
  return metaPath
}

/**
 * Move `lastUsedAt` out of every legacy `projects/<key>/meta.json` into the gitignored
 * `usage.json`, committing the rewritten `meta.json` files once.
 */
export function migrateLegacyProjectUsage(rsiDir: string): number {
  const projectsDir = path.join(rsiDir, 'projects')
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true })
  } catch {
    return 0
  }
  const rewritten: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const metaPath = migrateLegacyProjectMetaFile(rsiDir, entry.name)
    if (metaPath) rewritten.push(metaPath)
  }
  if (rewritten.length > 0 && fs.existsSync(path.join(rsiDir, '.git'))) {
    gitCommitPaths(rsiDir, rewritten, LEGACY_USAGE_MIGRATION_MESSAGE)
  }
  return rewritten.length
}

/**
 * Section 6.2: Projects whose last use is older than 180 days are archived
 * and skipped during Loader mounting.
 */
export function isProjectArchived(
  rsiDir: string,
  key: string,
  maxIdleDays: number = 180,
  now: Date = new Date(),
): boolean {
  const lastUsedAt = readProjectLastUsedAt(rsiDir, key)
  if (!lastUsedAt) return false
  const lastUsedMs = Date.parse(lastUsedAt)
  if (Number.isNaN(lastUsedMs)) return false
  const ageDays = (now.getTime() - lastUsedMs) / (1000 * 60 * 60 * 24)
  return ageDays > maxIdleDays
}

/**
 * Ensure `projects/<key>/` exists with a stable `meta.json` (written only when missing or
 * legacy) and an up-to-date `usage.json`.
 */
export function ensureProjectDir(
  rsiDir: string,
  projectKey: ProjectKey,
  now: Date = new Date(),
): string {
  const dir = projectDir(rsiDir, projectKey.key)
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true })
  const metaPath = path.join(dir, 'meta.json')
  migrateLegacyProjectMetaFile(rsiDir, projectKey.key)
  if (!readProjectMeta(rsiDir, projectKey.key)) {
    const meta: ProjectMeta = {
      key: projectKey.key,
      root: projectKey.root,
      kind: projectKey.kind,
      ...(projectKey.gitCommonDir !== undefined ? { gitCommonDir: projectKey.gitCommonDir } : {}),
      ...(projectKey.remoteUrl !== undefined ? { remoteUrl: projectKey.remoteUrl } : {}),
      createdAt: now.toISOString(),
    }
    writeJson(metaPath, meta)
  }
  writeProjectUsageIfChanged(rsiDir, projectKey.key, now)
  return dir
}

/**
 * Refresh `projects/<key>/usage.json` (gitignored) if the project directory already exists
 * and is not archived. Never touches the git-tracked `meta.json` (except one-time legacy
 * migration), so `~/.dsh/rsi` stays clean.
 */
export function touchProjectLastUsed(
  rsiDir: string,
  projectKey: ProjectKey,
  now: Date = new Date(),
): void {
  const metaPath = path.join(projectDir(rsiDir, projectKey.key), 'meta.json')
  if (!fs.existsSync(metaPath)) return
  if (isProjectArchived(rsiDir, projectKey.key, 180, now)) return
  try {
    if (migrateLegacyProjectMetaFile(rsiDir, projectKey.key)) {
      gitCommitPaths(rsiDir, [metaPath], LEGACY_USAGE_MIGRATION_MESSAGE)
    }
    writeProjectUsageIfChanged(rsiDir, projectKey.key, now)
  } catch {
    // ignore
  }
}

/**
 * Update `~/.dsh/rsi/.skills-version` (gitignored) whenever a skill is written or removed
 * so hosts using the `fs.watchFile` polling fallback detect cross-process skill updates (P1-4).
 */
export function touchSkillsVersion(rsiDir: string = getDefaultRsiDir()): void {
  try {
    fs.mkdirSync(rsiDir, { recursive: true })
    fs.writeFileSync(path.join(rsiDir, '.skills-version'), `${Date.now()}\n`, 'utf8')
  } catch {
    // ignore
  }
}

/**
 * Section 6.4: Retain `traces/*.friction.json` for 30 days and automatically clean older files.
 */
export function cleanExpiredTraces(
  rsiDir: string,
  maxAgeDays: number = 30,
  now: Date = new Date(),
): number {
  const tracesDir = path.join(rsiDir, 'traces')
  if (!fs.existsSync(tracesDir)) return 0
  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000
  let removed = 0
  try {
    for (const entry of fs.readdirSync(tracesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.friction.json')) continue
      const fullPath = path.join(tracesDir, entry.name)
      try {
        const st = fs.statSync(fullPath)
        if (now.getTime() - st.mtimeMs > maxAgeMs) {
          fs.unlinkSync(fullPath)
          removed++
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return removed
}
