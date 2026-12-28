/**
 * Global `rsi-memory` SkillProvider (Section 2.1, Section 3, Section 8).
 *
 * Registers a single global `SkillProvider` via `ctx.skills.registerProvider()` with:
 * - `name: 'rsi-memory'`
 * - `rank: 550` (`RSI_SKILL_RANK = 550`), placing RSI skills strictly below
 *   project (`.dsh/skills` 100, `.agents/skills` 200), custom (300), and user
 *   (`~/.dsh/skills` 400, `~/.agents/skills` 500) hand-written skills, and above
 *   bundled skills (600).
 * - `list(options)` resolves `ProjectKey` from `options.cwd`, returning invariant
 *   skills (`~/.dsh/rsi/invariant/skills/<name>/SKILL.md`) plus the current project's
 *   domain skills (`~/.dsh/rsi/projects/<project-key>/skills/<name>/SKILL.md`).
 * - Exposes `invalidate()` (delegating to `control.invalidate()`) so memory updates
 *   immediately invalidate the `ctx.skills` catalog cache.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { doubtText, PROCEDURE_PREFIX, procedureId, readProcedureState, standingOf } from '../evolution/procedure-state.ts'
import { resolveProjectKey } from './project-key.ts'
import { getDefaultRsiDir, isProjectArchived, touchSkillsVersion } from './rsi-repo.ts'

export { touchSkillsVersion }
export const RSI_SKILL_PROVIDER_NAME = 'rsi-memory'
export const RSI_SKILL_RANK = 550

export interface RsiSkillInvocationPolicy {
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

export interface RsiSkillCandidate {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly invocation: RsiSkillInvocationPolicy
  readonly source: 'custom'
  readonly provider: typeof RSI_SKILL_PROVIDER_NAME
  readonly rank: number
  readonly metadata?: Record<string, unknown>
  readonly locator: {
    readonly path: string
    readonly directory: string
    readonly scope: 'invariant' | 'domain'
  }
}

export interface RsiSkillDefinition {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly invocation: RsiSkillInvocationPolicy
  readonly source: 'custom'
  readonly provider: typeof RSI_SKILL_PROVIDER_NAME
  readonly resourceBase: { readonly kind: 'directory'; readonly path: string }
  readonly path: string
  readonly metadata?: Record<string, unknown>
  readonly content: string
}

export interface SkillLookupOptionsLike {
  readonly cwd?: string
  readonly signal?: AbortSignal
}

export interface SkillProviderControlLike {
  invalidate(): void
  readonly signal?: AbortSignal
}

export interface RsiSkillProviderOptions {
  rsiDir?: string
  homeDir?: string
  now?: Date
  onWarn?: (message: string) => void
  /** Debounce delay in ms before calling control.invalidate() on file watch events (default: 300). */
  watchDebounceMs?: number
  /** Polling interval in ms for .skills-version fallback watcher (default: 2000). */
  pollIntervalMs?: number
  /** Force polling .skills-version instead of recursive fs.watch (for testing or unsupported OS). */
  forcePolling?: boolean
  /** Warn about procedures that failed when last followed, and leave out broken ones (default true). */
  correctProcedures?: boolean
}

export interface MountedRsiSkillProvider {
  readonly providerName: typeof RSI_SKILL_PROVIDER_NAME
  readonly rank: number
  invalidate(): void
  dispose(): void
}

const SKILL_NAME_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function isValidSkillName(name: string): boolean {
  return name.length > 0 && name.length <= 64 && SKILL_NAME_REGEX.test(name)
}

export interface ParsedSkillMarkdown {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly invocation: RsiSkillInvocationPolicy
  readonly metadata?: Record<string, unknown>
  readonly data: Record<string, unknown>
  readonly body: string
}

/**
 * Parse a `SKILL.md` file's YAML frontmatter and markdown body using `yaml`,
 * validating required `name` and `description` fields in alignment with `skill-filesystem`.
 */
export function parseSkillMarkdownContent(
  rawContent: string,
  filePathForDiag: string = 'SKILL.md',
  onWarn?: (msg: string) => void,
): ParsedSkillMarkdown | null {
  const normalized = rawContent.replace(/^\uFEFF/, '')
  const firstNewline = normalized.indexOf('\n')
  if (firstNewline < 0) {
    onWarn?.(`skill file ${filePathForDiag} ignored: missing YAML frontmatter`)
    return null
  }
  const firstLine = normalized.slice(0, firstNewline).replace(/\r$/, '')
  if (firstLine !== '---') {
    onWarn?.(`skill file ${filePathForDiag} ignored: missing YAML frontmatter`)
    return null
  }

  let lineStart = firstNewline + 1
  let closingStart = -1
  let bodyStart = -1
  while (lineStart <= normalized.length) {
    const nextNewline = normalized.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? normalized.length : nextNewline
    const line = normalized.slice(lineStart, lineEnd).replace(/\r$/, '')
    if (line === '---') {
      closingStart = lineStart
      bodyStart = nextNewline < 0 ? normalized.length : nextNewline + 1
      break
    }
    if (nextNewline < 0) break
    lineStart = nextNewline + 1
  }

  if (closingStart < 0 || bodyStart < 0) {
    onWarn?.(`skill file ${filePathForDiag} ignored: unclosed YAML frontmatter`)
    return null
  }

  const yamlText = normalized.slice(firstNewline + 1, closingStart)
  let parsedYaml: unknown
  try {
    parsedYaml = parseYaml(yamlText)
  } catch (err) {
    onWarn?.(`skill file ${filePathForDiag} ignored: invalid YAML frontmatter: ${String(err)}`)
    return null
  }

  if (typeof parsedYaml !== 'object' || parsedYaml === null || Array.isArray(parsedYaml)) {
    onWarn?.(`skill file ${filePathForDiag} ignored: invalid YAML frontmatter (expected mapping)`)
    return null
  }

  const data = parsedYaml as Record<string, unknown>

  const name = typeof data.name === 'string' ? data.name.trim() : ''
  const description = typeof data.description === 'string' ? data.description.trim() : ''
  if (!name || !description) {
    onWarn?.(`skill file ${filePathForDiag} ignored: frontmatter requires name and description`)
    return null
  }
  if (!isValidSkillName(name)) {
    onWarn?.(`skill file ${filePathForDiag} ignored: invalid skill name "${name}"`)
    return null
  }

  const disableModel = data['disable-model-invocation'] === true
  const userInvocable = data['user-invocable'] !== false
  const whenToUse = typeof data.whenToUse === 'string' && data.whenToUse.trim().length > 0
    ? data.whenToUse.trim()
    : undefined
  const metadata =
    typeof data.metadata === 'object' && data.metadata !== null && !Array.isArray(data.metadata)
      ? (data.metadata as Record<string, unknown>)
      : undefined

  return {
    name,
    description,
    ...(whenToUse !== undefined ? { whenToUse } : {}),
    invocation: {
      modelInvocable: !disableModel,
      userInvocable,
    },
    ...(metadata !== undefined ? { metadata } : {}),
    data,
    body: normalized.slice(bodyStart).trim(),
  }
}

function scanSkillRootDir(
  skillsRootDir: string,
  scope: 'invariant' | 'domain',
  onWarn?: (msg: string) => void,
): RsiSkillCandidate[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(skillsRootDir, { withFileTypes: true })
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code !== 'ENOENT') {
      onWarn?.(`Failed to read skills directory ${skillsRootDir}: ${String(err)}`)
    }
    return []
  }

  // Sort deterministically by directory name
  entries.sort((a, b) => a.name.localeCompare(b.name))

  const candidates: RsiSkillCandidate[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const fullEntryPath = path.join(skillsRootDir, entry.name)
    let isDir = entry.isDirectory()
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(fullEntryPath).isDirectory()
      } catch {
        isDir = false
      }
    }
    if (!isDir) continue

    const skillMdPath = path.join(fullEntryPath, 'SKILL.md')
    if (!fs.existsSync(skillMdPath)) continue

    try {
      const resolvedSkillMdPath = fs.realpathSync(skillMdPath)
      const raw = fs.readFileSync(resolvedSkillMdPath, 'utf8')
      const parsed = parseSkillMarkdownContent(raw, resolvedSkillMdPath, onWarn)
      if (!parsed) continue
      candidates.push({
        name: parsed.name,
        description: parsed.description,
        ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
        invocation: parsed.invocation,
        source: 'custom',
        provider: RSI_SKILL_PROVIDER_NAME,
        rank: RSI_SKILL_RANK,
        ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {}),
        locator: {
          path: resolvedSkillMdPath,
          directory: path.dirname(resolvedSkillMdPath),
          scope,
        },
      })
    } catch (err: unknown) {
      onWarn?.(`Failed to read skill file ${skillMdPath}: ${String(err)}`)
    }
  }
  return candidates
}

/**
 * Create the `rsi-memory` SkillProvider object for `ctx.skills.registerProvider()`.
 */
export function createRsiSkillProvider(options: RsiSkillProviderOptions = {}) {
  const rsiDir = options.rsiDir ?? getDefaultRsiDir(options.homeDir)
  const homeDir = options.homeDir ?? os.homedir()

  /** How a procedure did when it was last followed on this machine; other skills are always good. */
  const standing = (skill: { name: string; metadata?: Record<string, unknown> }, scope: string): Pick<ReturnType<typeof standingOf>, 'standing' | 'last'> => {
    const saved = skill.metadata?.procedure as { learnedAt?: number } | undefined
    if (options.correctProcedures === false || !saved || !skill.name.startsWith(PROCEDURE_PREFIX)) return { standing: 'good' }
    return standingOf(readProcedureState(rsiDir).runs[procedureId(scope, skill.name)], saved.learnedAt ?? 0)
  }
  const inUse = (candidates: RsiSkillCandidate[], scope: string) =>
    candidates.flatMap(c => {
      const { standing: how, last } = standing(c, scope)
      if (how === 'broken') return []
      return how === 'doubtful' && last ? [{ ...c, description: `${c.description}（${doubtText(last)}）` }] : [c]
    })

  return {
    name: RSI_SKILL_PROVIDER_NAME,
    async list(lookupOptions: SkillLookupOptionsLike = {}) {
      lookupOptions.signal?.throwIfAborted()
      const invariantSkillsDir = path.join(rsiDir, 'invariant', 'skills')
      const invariantCandidates = inUse(scanSkillRootDir(invariantSkillsDir, 'invariant', options.onWarn), 'invariant')

      let domainCandidates: RsiSkillCandidate[] = []
      if (lookupOptions.cwd !== undefined && lookupOptions.cwd.trim().length > 0) {
        const projectKey = resolveProjectKey(lookupOptions.cwd, homeDir, rsiDir)
        if (
          projectKey !== null &&
          !isProjectArchived(rsiDir, projectKey.key, 180, options.now)
        ) {
          const domainSkillsDir = path.join(rsiDir, 'projects', projectKey.key, 'skills')
          domainCandidates = inUse(scanSkillRootDir(domainSkillsDir, 'domain', options.onWarn), projectKey.key)
        }
      }

      // Domain skills come first so if an invariant and domain skill share a name,
      // the project-specific domain skill wins within the rsi-memory provider.
      const seen = new Set<string>()
      const merged: RsiSkillCandidate[] = []
      for (const cand of [...domainCandidates, ...invariantCandidates]) {
        if (seen.has(cand.name)) continue
        seen.add(cand.name)
        merged.push(cand)
      }

      return {
        candidates: merged,
        complete: true,
      }
    },
    async get(
      candidate: RsiSkillCandidate,
      lookupOptions: SkillLookupOptionsLike = {},
    ): Promise<RsiSkillDefinition | undefined> {
      lookupOptions.signal?.throwIfAborted()
      const locator = candidate.locator
      if (!locator || typeof locator.path !== 'string') return undefined
      if (!fs.existsSync(locator.path)) return undefined
      try {
        const raw = fs.readFileSync(locator.path, 'utf8')
        const parsed = parseSkillMarkdownContent(raw, locator.path, options.onWarn)
        if (!parsed) return undefined
        // <scope>/skills/<name>/SKILL.md
        const { standing: how, last } = standing(parsed, path.basename(path.resolve(locator.directory, '..', '..')))
        const doubt = how !== 'good' && last ? `> ${doubtText(last)}${last.error ? `。当时的报错：${last.error}` : ''}\n\n` : ''
        return {
          name: parsed.name,
          description: parsed.description,
          ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
          invocation: parsed.invocation,
          source: 'custom',
          provider: RSI_SKILL_PROVIDER_NAME,
          resourceBase: { kind: 'directory', path: locator.directory },
          path: locator.path,
          ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {}),
          content: `${doubt}${parsed.body}`,
        }
      } catch {
        return undefined
      }
    },
  }
}

function isSkillRelativePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normalized) return false
  if (normalized === 'invariant/skills' || normalized.startsWith('invariant/skills/')) {
    return true
  }
  return /^projects\/[^/]+\/skills(?:\/|$)/.test(normalized)
}

/**
 * Whether `fs.watch(dir, { recursive: true })` is supported: macOS and Windows always,
 * Linux since Node 20. Elsewhere the provider falls back to polling `.skills-version`,
 * which only fires when writers call `touchSkillsVersion()`.
 */
export function platformSupportsRecursiveWatch(
  platform: NodeJS.Platform = process.platform,
  nodeVersion: string = process.versions.node,
): boolean {
  if (platform === 'darwin' || platform === 'win32') return true
  if (platform === 'linux') return Number.parseInt(nodeVersion.split('.')[0] ?? '0', 10) >= 20
  return false
}

/**
 * Mount the global `rsi-memory` SkillProvider on `ctx.skills` and return a handle
 * with `invalidate()` and `dispose()`.
 *
 * Also watches `~/.dsh/rsi` (`invariant/skills/` and `projects/<key>/skills/`) via
 * recursive `fs.watch` (with a 300ms debounce) and falls back to `fs.watchFile` on
 * `~/.dsh/rsi/.skills-version` so skills written by external CLI processes or Stage 2
 * consolidation are discovered automatically across processes.
 */
export function mountRsiSkillProvider(
  ctx: {
    skills?: {
      registerProvider(
        factory: (control: SkillProviderControlLike) => ReturnType<typeof createRsiSkillProvider>,
      ): () => void
    }
  },
  options: RsiSkillProviderOptions = {},
): MountedRsiSkillProvider {
  const skills = ctx.skills
  const rsiDir = options.rsiDir ?? getDefaultRsiDir(options.homeDir)
  const debounceMs = options.watchDebounceMs ?? 300
  const pollIntervalMs = options.pollIntervalMs ?? 2000

  let controlRef: SkillProviderControlLike | undefined
  let disposeProvider: (() => void) | undefined
  let fsWatcher: fs.FSWatcher | undefined
  let watchedVersionFile: string | undefined
  let versionPollListener: ((curr: fs.Stats, prev: fs.Stats) => void) | undefined
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const scheduleInvalidate = () => {
    if (disposed) return
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      if (!disposed) {
        controlRef?.invalidate()
      }
    }, debounceMs)
    if (typeof debounceTimer === 'object' && typeof debounceTimer.unref === 'function') {
      debounceTimer.unref()
    }
  }

  const startPollingFallback = () => {
    if (disposed || watchedVersionFile !== undefined) return
    const versionFile = path.join(rsiDir, '.skills-version')
    const listener = (curr: fs.Stats, prev: fs.Stats) => {
      if (curr.mtimeMs !== prev.mtimeMs) {
        scheduleInvalidate()
      }
    }
    watchedVersionFile = versionFile
    versionPollListener = listener
    fs.watchFile(versionFile, { interval: pollIntervalMs, persistent: false }, listener)
  }

  const stopWatchers = () => {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
    if (fsWatcher !== undefined) {
      try {
        fsWatcher.close()
      } catch {
        // Ignore close errors
      }
      fsWatcher = undefined
    }
    if (watchedVersionFile !== undefined && versionPollListener !== undefined) {
      try {
        fs.unwatchFile(watchedVersionFile, versionPollListener)
      } catch {
        // Ignore unwatch errors
      }
      watchedVersionFile = undefined
      versionPollListener = undefined
    }
  }

  const startWatchers = () => {
    if (disposed) return
    try {
      fs.mkdirSync(rsiDir, { recursive: true })
    } catch {
      // Ignore if rsiDir cannot be created
    }

    const supportsRecursiveWatch = !options.forcePolling && platformSupportsRecursiveWatch()

    if (!supportsRecursiveWatch) {
      startPollingFallback()
      return
    }

    try {
      fsWatcher = fs.watch(
        rsiDir,
        { recursive: true, persistent: false },
        (_eventType, filename) => {
          if (disposed) return
          if (!filename) {
            scheduleInvalidate()
            return
          }
          if (isSkillRelativePath(String(filename))) {
            scheduleInvalidate()
          }
        },
      )
      fsWatcher.on('error', () => {
        if (fsWatcher !== undefined) {
          try {
            fsWatcher.close()
          } catch {
            // Ignore
          }
          fsWatcher = undefined
        }
        startPollingFallback()
      })
    } catch {
      startPollingFallback()
    }
  }

  if (skills && typeof skills.registerProvider === 'function') {
    disposeProvider = skills.registerProvider(control => {
      controlRef = control
      if (control.signal) {
        if (control.signal.aborted) {
          stopWatchers()
        } else {
          control.signal.addEventListener('abort', () => stopWatchers(), { once: true })
        }
      }
      return createRsiSkillProvider(options)
    })
    startWatchers()
  }

  return {
    providerName: RSI_SKILL_PROVIDER_NAME,
    rank: RSI_SKILL_RANK,
    invalidate() {
      controlRef?.invalidate()
    },
    dispose() {
      if (disposed) return
      disposed = true
      stopWatchers()
      disposeProvider?.()
    },
  }
}
