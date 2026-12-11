/**
 * Read-only view of the user's other memory locations: AGENTS.md instruction files and the
 * MCP reference-memory knowledge graph.
 *
 * The proposer and reviewer treat these as "already known elsewhere": rules the user already
 * wrote there do not need an RSI entry, and entries contradicting them must go to the human.
 * This module NEVER writes to any of those files and never copies their content into the RSI
 * repository; it only returns bounded, redacted text for prompt construction.
 *
 * Sources (mirroring dsh `agent-instructions`):
 * - Global: `~/.dsh/AGENTS.md`, `~/.agents/AGENTS.md` (every scope).
 * - Project root only, domain scope only: `AGENTS.md`, `CLAUDE.md`, `AGENTS.local.md`,
 *   `CLAUDE.local.md`. No subdirectories, no upward walk.
 * - MCP memory JSONL (one entity or relation per line), resolved as
 *   config `mcpMemoryFile` > env `MEMORY_FILE_PATH` > `~/.dsh-reference-memory.jsonl`.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { redactSensitiveText } from '../extractor/redact.ts'

export interface ExternalMemorySource {
  kind: 'agents-md' | 'mcp-memory'
  /** e.g. "~/.dsh/AGENTS.md", "/workspace/my-project/AGENTS.md", "MCP reference_memory" */
  label: string
  /** Truncated and redacted text (entities only, one line each, for MCP memory). */
  text: string
  mtimeMs: number
}

export interface ExternalMemoryOptions {
  scope: 'user' | 'invariant' | 'domain'
  /** Domain scope only: the project root from `readProjectMeta(rsiDir, key).root`. */
  projectRoot?: string
  homeDir?: string
  /** Explicit MCP memory file; `null` disables MCP memory entirely. */
  mcpMemoryFile?: string | null
  /** Master switch for the whole feature (default: enabled). */
  enabled?: boolean
}

export const EXTERNAL_MAX_SOURCE_CHARS = 6000
export const EXTERNAL_MAX_TOTAL_CHARS = 12000
/** Files larger than this are skipped entirely (mirrors dsh `maxSourceBytes`). */
const MAX_SOURCE_BYTES = 1_048_576

export const PROJECT_INSTRUCTION_CANDIDATES = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md'] as const
export const DEFAULT_MCP_MEMORY_FILE = '.dsh-reference-memory.jsonl'

const TRUNCATION_SUFFIX = '…[truncated]'

function homeOf(options: ExternalMemoryOptions): string {
  return options.homeDir ?? os.homedir()
}

function displayPath(p: string, home: string): string {
  return p === home ? '~' : p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p
}

interface ReadFileOutcome {
  text: string
  mtimeMs: number
}

/** Read one file defensively: missing, unreadable, or >1MB files are skipped (returns null). */
function readSourceFile(filePath: string): ReadFileOutcome | null {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return null
    return { text: fs.readFileSync(filePath, 'utf8'), mtimeMs: stat.mtimeMs }
  } catch {
    return null
  }
}

/** Render one MCP memory entity as a single line; relations and malformed lines are skipped. */
export function renderMemoryEntityLine(line: string): string | null {
  let parsed: any
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || parsed.type !== 'entity') return null
  const name = typeof parsed.name === 'string' ? parsed.name.trim() : ''
  if (!name) return null
  const entityType = typeof parsed.entityType === 'string' && parsed.entityType.trim() ? parsed.entityType.trim() : 'entity'
  const observations = Array.isArray(parsed.observations)
    ? parsed.observations.filter((o: unknown): o is string => typeof o === 'string' && o.trim().length > 0)
    : []
  const body = observations.length > 0 ? observations.join('；') : '（无观察记录）'
  return `- [${entityType}] ${name}: ${body}`
}

/** MCP memory file resolution: explicit config > env `MEMORY_FILE_PATH` > default path. */
export function resolveMcpMemoryFile(
  options: Pick<ExternalMemoryOptions, 'homeDir' | 'mcpMemoryFile'>,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (options.mcpMemoryFile === null) return null
  if (options.mcpMemoryFile !== undefined && options.mcpMemoryFile.trim().length > 0) {
    return path.resolve(options.mcpMemoryFile)
  }
  const fromEnv = env['MEMORY_FILE_PATH']
  if (fromEnv !== undefined && fromEnv.trim().length > 0) {
    return path.resolve(fromEnv)
  }
  return path.join(options.homeDir ?? os.homedir(), DEFAULT_MCP_MEMORY_FILE)
}

/** entityType values that mark a preference or rule entity, sorted to the front. */
const PREFERENCE_ENTITY_TYPE = /preference|偏好|规则|指令|铁律/i

function isPreferenceEntity(renderedLine: string): boolean {
  // Lines render as `- [entityType] name: ...`; the type is the first bracketed segment.
  const m = /^\-\s*\[([^\]]*)\]/.exec(renderedLine)
  return m !== null && PREFERENCE_ENTITY_TYPE.test(m[1]!)
}

function readMcpMemory(filePath: string): ReadFileOutcome | null {
  const file = readSourceFile(filePath)
  if (!file) return null
  const lines = file.text.split('\n').map(l => l.trim()).filter(l => l.length > 0)
  const rendered = lines.map(renderMemoryEntityLine).filter((l): l is string => l !== null)
  if (rendered.length === 0) return null
  // Preference/rule entities come first: one project entity can carry dozens of observations
  // and otherwise crowd the 6000-char budget, truncating user preferences behind it. Stable
  // within each class (original file order preserved).
  const preferences = rendered.filter(l => isPreferenceEntity(l))
  const rest = rendered.filter(l => !isPreferenceEntity(l))
  return { text: [...preferences, ...rest].join('\n'), mtimeMs: file.mtimeMs }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}${TRUNCATION_SUFFIX}` : text
}

/**
 * Collect the external memory sources visible to one scope. Read-only; any missing,
 * unreadable, oversized, or empty source is skipped without error.
 */
export function readExternalMemory(options: ExternalMemoryOptions): ExternalMemorySource[] {
  if (options.enabled === false) return []
  const home = homeOf(options)
  const candidates: Array<{ kind: 'agents-md' | 'mcp-memory'; label: string; file: string | null }> = [
    ...(['.dsh', '.agents'] as const).map(dir => ({
      kind: 'agents-md' as const,
      label: `~/${dir}/AGENTS.md`,
      file: path.join(home, dir, 'AGENTS.md'),
    })),
    ...(options.scope === 'domain' && options.projectRoot
      ? PROJECT_INSTRUCTION_CANDIDATES.map(name => ({
          kind: 'agents-md' as const,
          label: `${displayPath(options.projectRoot!, home)}/${name}`,
          file: path.join(options.projectRoot!, name),
        }))
      : []),
    {
      kind: 'mcp-memory' as const,
      label: 'MCP reference_memory',
      file: resolveMcpMemoryFile(options),
    },
  ]

  const out: ExternalMemorySource[] = []
  let totalChars = 0
  for (const cand of candidates) {
    if (!cand.file) continue
    const read = cand.kind === 'mcp-memory' ? readMcpMemory(cand.file) : readSourceFile(cand.file)
    if (!read) continue
    const body = truncate(redactSensitiveText(read.text.trim(), { hasAuthContext: true }), EXTERNAL_MAX_SOURCE_CHARS)
    if (!body) continue
    const budget = EXTERNAL_MAX_TOTAL_CHARS - totalChars
    if (budget <= 0) break
    const limited = budget < body.length ? truncate(body, budget) : body
    out.push({ kind: cand.kind, label: cand.label, text: limited, mtimeMs: read.mtimeMs })
    totalChars += limited.length
  }
  return out
}

/** Compact audit record for a source list: label, mtime and size only — never the content. */
export interface ExternalMemoryUsage {
  label: string
  kind: ExternalMemorySource['kind']
  mtimeMs: number
  chars: number
}

export function summarizeExternalUsage(sources: readonly ExternalMemorySource[]): ExternalMemoryUsage[] {
  return sources.map(s => ({ label: s.label, kind: s.kind, mtimeMs: s.mtimeMs, chars: s.text.length }))
}
