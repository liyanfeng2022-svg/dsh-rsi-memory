/**
 * Project Key resolution (Section 2.3):
 * 1. cwd in git repo: key = short hash of realpath(`git rev-parse --git-common-dir`)
 *    so the main worktree and all linked worktrees share the same domain memory.
 *    Note: in a linked worktree, `<cwd>/.git` is a file (`gitdir: ...`), not a directory.
 * 2. cwd not in git repo (81% of sessions): key = short hash of realpath(cwd).
 * 3. cwd is user home directory or filesystem root: returns null (load invariant only).
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ProjectKey } from '../types.ts'

function shortHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 8)
}

function sanitizePrefix(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'project'
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath)
  } catch {
    return path.resolve(targetPath)
  }
}

/**
 * Normalize a Git remote URL into a canonical, credential-free identifier (e.g. `github.com/owner/repo`)
 * so the same repository checked out at different paths across macOS and Linux resolves to the same synced project.
 * Strips any `user:token@`userinfo and `.git` suffix.
 */
export function normalizeGitRemoteUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null

  // SCP-like SSH syntax: `[user@]host:owner/repo(.git)`
  const scpMatch = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):([A-Za-z0-9._/-]+)$/.exec(trimmed)
  if (scpMatch && !trimmed.includes('://')) {
    const host = scpMatch[1]!.toLowerCase()
    const repoPath = scpMatch[2]!.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase()
    return repoPath ? `${host}/${repoPath}` : null
  }

  try {
    const parsed = new URL(trimmed)
    if (!parsed.hostname) return null
    const host = parsed.hostname.toLowerCase()
    const repoPath = parsed.pathname.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase()
    return repoPath ? `${host}/${repoPath}` : null
  } catch {
    return null
  }
}

/**
 * Inspect whether a directory is a git worktree (where `.git` is a file) or main git repo.
 */
export function inspectGitDirStatus(cwd: string): {
  isGitRepo: boolean
  isWorktree: boolean
  gitCommonDir?: string
  mainRoot?: string
  remoteUrl?: string
} {
  const resolvedCwd = safeRealpath(cwd)
  if (!fs.existsSync(resolvedCwd)) {
    return { isGitRepo: false, isWorktree: false }
  }

  try {
    const rawCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: resolvedCwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()

    if (!rawCommonDir) {
      return { isGitRepo: false, isWorktree: false }
    }

    const absCommonDir = safeRealpath(path.resolve(resolvedCwd, rawCommonDir))
    // For normal repos, gitCommonDir ends with `/.git`, so its parent is the main worktree root.
    const mainRoot = path.basename(absCommonDir) === '.git'
      ? path.dirname(absCommonDir)
      : resolvedCwd

    const dotGitPath = path.join(resolvedCwd, '.git')
    let isWorktree = false
    if (fs.existsSync(dotGitPath)) {
      const st = fs.lstatSync(dotGitPath)
      isWorktree = st.isFile()
    } else if (resolvedCwd !== mainRoot) {
      // Subdirectory inside a worktree or repo: check top-level worktree root's .git
      try {
        const topLevel = safeRealpath(
          execFileSync('git', ['rev-parse', '--show-toplevel'], {
            cwd: resolvedCwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim(),
        )
        const topDotGit = path.join(topLevel, '.git')
        if (fs.existsSync(topDotGit) && fs.lstatSync(topDotGit).isFile()) {
          isWorktree = true
        }
      } catch {
        // ignore
      }
    }

    let remoteUrl: string | undefined
    try {
      const rawRemote = execFileSync('git', ['config', '--get', 'remote.origin.url'], {
        cwd: resolvedCwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      const normalized = normalizeGitRemoteUrl(rawRemote)
      if (normalized) remoteUrl = normalized
    } catch {
      // repository without remote origin
    }

    return {
      isGitRepo: true,
      isWorktree,
      gitCommonDir: absCommonDir,
      mainRoot,
      ...(remoteUrl ? { remoteUrl } : {}),
    }
  } catch {
    return { isGitRepo: false, isWorktree: false }
  }
}

/**
 * Find an existing project key in `<rsiDir>/projects/<key>/meta.json` whose `root` matches
 * `targetRoot`. Prevents memory disconnection when a non-git directory later runs `git init`.
 */
export function findExistingProjectKeyByRoot(rsiDir: string, targetRoot: string): string | null {
  const projectsDir = path.join(rsiDir, 'projects')
  if (!fs.existsSync(projectsDir)) return null
  const normalizedTarget = safeRealpath(targetRoot)
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true })
  } catch {
    return null
  }
  const matches: Array<{ key: string; hasMemory: boolean; createdAt: number }> = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const metaPath = path.join(projectsDir, entry.name, 'meta.json')
    if (!fs.existsSync(metaPath)) continue
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        key?: string
        root?: string
        createdAt?: string
        mergedInto?: string
      }
      if (meta.mergedInto) continue
      if (typeof meta.root !== 'string' || !meta.root) continue
      if (safeRealpath(meta.root) !== normalizedTarget) continue
      const decPath = path.join(projectsDir, entry.name, '1_declarative_memory.md')
      const hasMemory = fs.existsSync(decPath) && fs.readFileSync(decPath, 'utf8').trim().length > 0
      const createdAt = meta.createdAt ? Date.parse(meta.createdAt) : Number.MAX_SAFE_INTEGER
      matches.push({ key: meta.key || entry.name, hasMemory, createdAt: Number.isFinite(createdAt) ? createdAt : Number.MAX_SAFE_INTEGER })
    } catch {
      // ignore malformed meta.json
    }
  }
  if (matches.length === 0) return null
  matches.sort((a, b) => Number(b.hasMemory) - Number(a.hasMemory) || a.createdAt - b.createdAt)
  return matches[0]!.key
}

/**
 * Find an existing synced project key in `<rsiDir>/projects/<key>/meta.json` whose normalized
 * `remoteUrl` matches `targetRemoteUrl` (cross-machine `dsh` project alignment).
 */
export function findExistingProjectKeyByRemoteUrl(rsiDir: string, targetRemoteUrl: string): string | null {
  const canonical = normalizeGitRemoteUrl(targetRemoteUrl) ?? targetRemoteUrl.trim().toLowerCase()
  if (!canonical) return null
  const projectsDir = path.join(rsiDir, 'projects')
  if (!fs.existsSync(projectsDir)) return null
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true })
  } catch {
    return null
  }
  const matches: Array<{ key: string; hasMemory: boolean; createdAt: number }> = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const metaPath = path.join(projectsDir, entry.name, 'meta.json')
    if (!fs.existsSync(metaPath)) continue
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        key?: string
        remoteUrl?: string
        createdAt?: string
        mergedInto?: string
      }
      if (meta.mergedInto || typeof meta.remoteUrl !== 'string' || !meta.remoteUrl) continue
      const metaCanonical = normalizeGitRemoteUrl(meta.remoteUrl) ?? meta.remoteUrl.trim().toLowerCase()
      if (metaCanonical !== canonical) continue
      const decPath = path.join(projectsDir, entry.name, '1_declarative_memory.md')
      const hasMemory = fs.existsSync(decPath) && fs.readFileSync(decPath, 'utf8').trim().length > 0
      const createdAt = meta.createdAt ? Date.parse(meta.createdAt) : Number.MAX_SAFE_INTEGER
      matches.push({
        key: meta.key || entry.name,
        hasMemory,
        createdAt: Number.isFinite(createdAt) ? createdAt : Number.MAX_SAFE_INTEGER,
      })
    } catch {
      // ignore malformed meta.json
    }
  }
  if (matches.length === 0) return null
  matches.sort((a, b) => Number(b.hasMemory) - Number(a.hasMemory) || a.createdAt - b.createdAt)
  return matches[0]!.key
}

/**
 * Resolve the ProjectKey for a given working directory.
 * Returns null if cwd is the user's home directory or filesystem root.
 * When `rsiDir` is provided and no directory exists for the newly computed key,
 * reuses an existing project key in `<rsiDir>/projects/` with the same `root`
 * (e.g. when a directory-keyed project is later initialized with `git init`).
 */
export function resolveProjectKey(
  cwd: string,
  homeDir: string = os.homedir(),
  rsiDir?: string,
): ProjectKey | null {
  // An empty cwd would resolve to the host's process.cwd(), which may be an unrelated project.
  if (!cwd || cwd.trim().length === 0) return null
  const resolvedCwd = safeRealpath(cwd)
  const resolvedHome = safeRealpath(homeDir)

  // Rule 3: home directory, filesystem root, OS temp root, or transient probe dirs -> null
  const resolvedTmp = safeRealpath(os.tmpdir())
  const baseName = path.basename(resolvedCwd)
  const inTmpDir =
    resolvedCwd === resolvedTmp ||
    resolvedCwd === '/tmp' ||
    resolvedCwd === '/var/tmp' ||
    ((resolvedCwd.startsWith(`${resolvedTmp}${path.sep}`) ||
      resolvedCwd.startsWith('/tmp/') ||
      resolvedCwd.startsWith('/var/tmp/')) &&
      /^dsh-probe-/i.test(baseName))
  if (
    resolvedCwd === '/' ||
    resolvedCwd === resolvedHome ||
    path.parse(resolvedCwd).root === resolvedCwd ||
    inTmpDir
  ) {
    return null
  }

  const gitInfo = inspectGitDirStatus(resolvedCwd)
  let resolved: ProjectKey
  if (gitInfo.isGitRepo && gitInfo.gitCommonDir && gitInfo.mainRoot) {
    const prefix = sanitizePrefix(path.basename(gitInfo.mainRoot))
    const hash = shortHash(gitInfo.gitCommonDir)
    resolved = {
      key: `${prefix}-${hash}`,
      kind: 'git',
      root: gitInfo.mainRoot,
      gitCommonDir: gitInfo.gitCommonDir,
      ...(gitInfo.remoteUrl ? { remoteUrl: gitInfo.remoteUrl } : {}),
    }
  } else {
    const prefix = sanitizePrefix(path.basename(resolvedCwd))
    const hash = shortHash(resolvedCwd)
    resolved = {
      key: `${prefix}-${hash}`,
      kind: 'directory',
      root: resolvedCwd,
    }
  }

  if (rsiDir) {
    const ownDir = path.join(rsiDir, 'projects', resolved.key)
    if (!fs.existsSync(ownDir)) {
      const existingByRoot = findExistingProjectKeyByRoot(rsiDir, resolved.root)
      if (existingByRoot) {
        return { ...resolved, key: existingByRoot }
      }
      if (resolved.remoteUrl) {
        const existingByRemote = findExistingProjectKeyByRemoteUrl(rsiDir, resolved.remoteUrl)
        if (existingByRemote) {
          return { ...resolved, key: existingByRemote }
        }
      }
    }
  }

  return resolved
}
