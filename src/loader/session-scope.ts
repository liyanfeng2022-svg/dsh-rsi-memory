/**
 * Session / Agent Scope Domain Memory Loader (Section 2.1, 2.2, 8).
 *
 * Listens to `agent/created` (fires for both root agents and in-process subagents
 * after `setup` sets their working directory), resolves `ProjectKey` from the agent's
 * `cwd`, and registers on `agent.ctx`:
 * - `2_tool_guidance.json` (`order: 990`, `name: 'rsi:domain-tool-guidance'`)
 * - `1_declarative_memory.md` (`order: 9500`, `name: 'rsi:domain-declarative-memory'`)
 * - `4_reflex_guards.json` (`agent.ctx.tools.guard(...)`, `scope: 'domain'`, `approvedByHuman: true`)
 *
 * When `agent/disposed` occurs, `agent.scope` unwinds and automatically releases
 * all scoped sections and guards.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { renderPointers } from '../evolution/pointers.ts'
import type { ProjectKey, ToolGuidanceEntry } from '../types.ts'
import type { GuardCompileOptions, ToolExecutionLike } from './guard-compiler.ts'
import { loadAndCompileGuardFile } from './guard-compiler.ts'
import { resolveProjectKey } from './project-key.ts'
import { getDefaultRsiDir, isProjectArchived, touchProjectLastUsed } from './rsi-repo.ts'
import { getService } from './services.ts'
import { compileShadowGuardsForProject } from './shadow-guard.ts'

export const DOMAIN_TOOL_GUIDANCE_SECTION_NAME = 'rsi:domain-tool-guidance'
export const DOMAIN_TOOL_GUIDANCE_ORDER = 990

export const DOMAIN_DECLARATIVE_MEMORY_SECTION_NAME = 'rsi:domain-declarative-memory'
export const DOMAIN_DECLARATIVE_MEMORY_ORDER = 9500

export const POINTERS_SECTION_NAME = 'rsi:pointers'
export const POINTERS_ORDER = 9490

export interface SessionScopeLoaderOptions extends GuardCompileOptions {
  rsiDir?: string
  homeDir?: string
  now?: Date
  /** Show which skill or call to use for what the user names (default on). */
  pointers?: boolean
  /** Leave out pointers that failed since or whose skill is gone (default true). */
  correctPointers?: boolean
}

export interface AgentScopeContextLike {
  systemPrompt?: {
    section(section: {
      name: string
      order: number
      text: string
      interpolate?: boolean
    }): () => void
  }
  tools?: {
    guard(fn: (exec: Readonly<ToolExecutionLike>) => string | undefined): () => void
  }
  get?(name: string): unknown
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isValidToolGuidanceEntry(candidate: unknown): candidate is ToolGuidanceEntry {
  if (!isPlainObject(candidate)) return false
  if (typeof candidate.id !== 'string' || candidate.id.trim().length === 0) return false
  if (typeof candidate.toolName !== 'string' || candidate.toolName.trim().length === 0) return false
  if (typeof candidate.content !== 'string' || candidate.content.trim().length === 0) return false
  return true
}

export function renderToolGuidanceSection(entries: readonly ToolGuidanceEntry[]): string {
  const valid = entries.filter(isValidToolGuidanceEntry)
  if (valid.length === 0) return ''
  const lines = ['## Learned Tool Usage Guidance']
  for (const entry of valid) {
    lines.push(`- **[${entry.toolName}]**: ${entry.content.trim()}`)
  }
  return lines.join('\n')
}

export function loadToolGuidanceSectionText(
  filePath: string,
  onWarn?: (msg: string) => void,
): string {
  try {
    if (!fs.existsSync(filePath)) return ''
  } catch (err: unknown) {
    onWarn?.(`Failed to access tool guidance file at ${filePath}: ${String(err)}`)
    return ''
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!Array.isArray(parsed)) {
      onWarn?.(`Tool guidance file at ${filePath} is not a JSON array`)
      return ''
    }
    const valid: ToolGuidanceEntry[] = []
    for (const item of parsed) {
      if (isValidToolGuidanceEntry(item)) {
        valid.push(item)
      } else {
        onWarn?.(`Skipping malformed tool guidance entry in ${filePath}: ${JSON.stringify(item)}`)
      }
    }
    return renderToolGuidanceSection(valid)
  } catch (err: unknown) {
    onWarn?.(`Failed to read tool guidance file at ${filePath}: ${String(err)}`)
    return ''
  }
}

/**
 * Says which project the entries belong to: the working directory may have any name (in a
 * container often just /workspace), and an exception to a general habit must win over it.
 */
export function projectMemorySection(text: string, projectKey: string): string {
  const name = projectKey.replace(/-[0-9a-f]{8}$/, '')
  return `The entries below apply to the current project (\`${name}\`). Where one differs from User Preferences, follow the entry here.\n\n${text}`
}

function readDeclarativeMemoryText(filePath: string, onWarn?: (msg: string) => void): string {
  try {
    if (!fs.existsSync(filePath)) return ''
    return fs.readFileSync(filePath, 'utf8').trim()
  } catch (err: unknown) {
    onWarn?.(`Failed to read declarative memory file at ${filePath}: ${String(err)}`)
    return ''
  }
}

/**
 * Mount domain sections (`order: 990`, `order: 9500`) and domain reflex guards
 * for `cwd` onto a specific agent/session scoped context (`agent.ctx`).
 */
export function mountAgentScopeMemory(
  agentCtx: AgentScopeContextLike,
  cwd: string,
  options: SessionScopeLoaderOptions = {},
): { projectKey: ProjectKey | null; dispose: () => void } {
  const rsiDir = options.rsiDir ?? getDefaultRsiDir(options.homeDir)
  const homeDir = options.homeDir ?? os.homedir()
  const projectKey = resolveProjectKey(cwd, homeDir, rsiDir)
  const disposers: Array<() => void> = []
  const systemPrompt =
    getService<typeof agentCtx.systemPrompt>(agentCtx, 'systemPrompt')
  const dispose = () => {
    for (const undo of disposers.splice(0)) {
      try {
        undo()
      } catch {
        // ignore
      }
    }
  }

  // Kept with the local state, so a project may have these before it has a directory of its own.
  const pointers = options.pointers !== false && systemPrompt ? renderPointers(rsiDir, cwd, { homeDir, correct: options.correctPointers !== false }) : ''
  if (pointers) {
    disposers.push(systemPrompt!.section({ name: POINTERS_SECTION_NAME, order: POINTERS_ORDER, interpolate: false, text: pointers }))
  }

  if (!projectKey) {
    return { projectKey: null, dispose }
  }

  if (isProjectArchived(rsiDir, projectKey.key, 180, options.now)) {
    return { projectKey, dispose }
  }

  const projDir = path.join(rsiDir, 'projects', projectKey.key)
  try {
    const st = fs.statSync(projDir)
    if (!st.isDirectory()) return { projectKey, dispose }
    fs.accessSync(projDir, fs.constants.R_OK | fs.constants.X_OK)
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code !== 'ENOENT') {
      options.onWarn?.(`Failed to access project memory directory at ${projDir}: ${String(err)}`)
    }
    return { projectKey, dispose }
  }

  touchProjectLastUsed(rsiDir, projectKey, options.now)

  if (systemPrompt) {
    const guidancePath = path.join(projDir, '2_tool_guidance.json')
    const guidanceText = loadToolGuidanceSectionText(guidancePath, options.onWarn)
    if (guidanceText.length > 0) {
      disposers.push(
        systemPrompt.section({
          name: DOMAIN_TOOL_GUIDANCE_SECTION_NAME,
          order: DOMAIN_TOOL_GUIDANCE_ORDER,
          interpolate: false,
          text: guidanceText,
        }),
      )
    }

    const declarativePath = path.join(projDir, '1_declarative_memory.md')
    const declarativeText = readDeclarativeMemoryText(declarativePath, options.onWarn)
    if (declarativeText.length > 0) {
      disposers.push(
        systemPrompt.section({
          name: DOMAIN_DECLARATIVE_MEMORY_SECTION_NAME,
          order: DOMAIN_DECLARATIVE_MEMORY_ORDER,
          interpolate: false,
          text: projectMemorySection(declarativeText, projectKey.key),
        }),
      )
    }
  }

  const tools = getService<typeof agentCtx.tools>(agentCtx, 'tools')
  if (tools) {
    const guardPath = path.join(projDir, '4_reflex_guards.json')
    const compiledGuard = loadAndCompileGuardFile(guardPath, {
      ...options,
      scope: 'domain',
    })
    if (compiledGuard) {
      disposers.push(tools.guard(compiledGuard))
    }
    const shadowGuard = compileShadowGuardsForProject(rsiDir, projectKey.key)
    if (shadowGuard) {
      disposers.push(tools.guard(shadowGuard))
    }
  }

  return {
    projectKey,
    dispose,
  }
}

export interface AgentLike {
  readonly id: string
  readonly ctx: AgentScopeContextLike
  readonly session?: {
    readonly header?: {
      readonly cwd?: string
    }
  }
}

/**
 * Resolve an agent's effective working directory via `ctx.workingDirectory.ensure(agent, signal)`
 * with fallback to `ctx.workingDirectory.get(agent.session)` or `agent.session.header.cwd`.
 * Returns `undefined` when none is available: never guess with the host's `process.cwd()`,
 * which may belong to an unrelated project.
 */
export async function resolveAgentWorkingDirectory(
  ctx: {
    workingDirectory?: {
      ensure?(agent: unknown, signal?: AbortSignal): Promise<string>
      get?(session: unknown): string
    }
    get?(name: string): unknown
  },
  agent: AgentLike,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const wd =
    getService<typeof ctx.workingDirectory>(ctx, 'workingDirectory')
  if (wd) {
    if (typeof wd.ensure === 'function') {
      try {
        return await wd.ensure(agent, signal)
      } catch {
        // Fall through to synchronous getters if directory validation fails
      }
    }
    if (typeof wd.get === 'function' && agent.session !== undefined) {
      try {
        return wd.get(agent.session)
      } catch {
        // Fall through
      }
    }
  }
  const headerCwd = agent.session?.header?.cwd
  return typeof headerCwd === 'string' && headerCwd.trim().length > 0 ? headerCwd : undefined
}

/**
 * Subscribe to `agent/created` on the root plugin `ctx` and mount project-scoped
 * domain sections and guards onto `agent.ctx`.
 *
 * dsh dispatches `agent/created` with `ctx.serial` and a listener failure rejects
 * the agent creation, so this listener never throws: any failure is reported via
 * `onWarn` and the agent starts without domain memory.
 */
export function mountSessionScopeHook(
  ctx: {
    on(
      event: 'agent/created',
      listener: (payload: { agent: AgentLike; source?: string; signal?: AbortSignal }) => Promise<void> | void,
    ): () => void
    workingDirectory?: {
      ensure?(agent: unknown, signal?: AbortSignal): Promise<string>
      get?(session: unknown): string
    }
    get?(name: string): unknown
  },
  options: SessionScopeLoaderOptions = {},
): () => void {
  return ctx.on('agent/created', async ({ agent, signal }) => {
    try {
      const cwd = await resolveAgentWorkingDirectory(ctx, agent, signal)
      if (cwd === undefined) {
        options.onWarn?.(`Skipping domain memory for agent "${agent?.id}": working directory is unknown`)
        return
      }
      mountAgentScopeMemory(agent.ctx, cwd, options)
    } catch (err: unknown) {
      options.onWarn?.(`Failed to mount domain memory for agent "${agent?.id}": ${String(err)}`)
    }
  })
}
