/**
 * Scoped Proposer & Experience Ledger Appender (Stage 2.3 & 2.4).
 *
 * Takes an `EpisodeCluster`, reads the current memory files and `EXPERIENCE.md` for that scope,
 * invokes `LlmClient` with `PROPOSER_SYSTEM_PROMPT` and `buildProposerUserPrompt`, parses the
 * JSON output into `ProposedPatch[]` (at most 1 patch per cluster), and runs `validateProposedPatchL0`.
 *
 * If a patch fails L0 validation, it is immediately recorded as a negative sample in the
 * corresponding `EXPERIENCE.md` and NEVER enters the `pending/` approval queue.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { listPendingPatches } from '../commands/approve.ts'
import { readReviewLog, summarizeReviewLessons } from './review-log.ts'
import { redactSensitiveText } from '../extractor/redact.ts'
import { getDefaultRsiDir } from '../loader/rsi-repo.ts'
import { parseSkillMarkdownContent } from '../loader/skill-provider.ts'
import type { SessionEventRow } from '../sessions/reader.ts'
import type { ExternalMemorySource } from './external-memory.ts'
import {
  buildProposerUserPrompt,
  PROPOSER_SYSTEM_PROMPT,
} from '../prompts/propose.prompt.ts'
import type { ProposedPatch } from '../types.ts'
import type { ClusterScope, EpisodeCluster } from './cluster.ts'
import type { LlmClient } from './llm-client.ts'
import type { L0RejectionReasonCode, L0ValidationOptions, L0ValidationResult } from './probe-l0.ts'
import { validateProposedPatchL0 } from './probe-l0.ts'

export interface ProposeClusterOptions extends L0ValidationOptions {
  rsiDir?: string
  /** Optional map of `sessionId -> SessionEventRow[]` to extract recent messages before `snapshotSeq` */
  sessionEventsById?: Map<string, readonly SessionEventRow[]>
  maxEpisodeBlockTokens?: number
  now?: () => Date
  /**
   * Extra proposer rules appended to the system prompt. Defaults to
   * `<rsiDir>/proposer-addendum.md`, which `rsi:improve-proposer` maintains (Stage 4).
   */
  systemAddendum?: string
  /** Rules the user already wrote in AGENTS.md / MCP memory for this cluster's scope. */
  externalMemory?: ExternalMemorySource[]
}

const SAID_BY_USER: ReadonlySet<string> = new Set(['user_repeat', 'user_statement'])

export const PROPOSER_ADDENDUM_FILE = 'proposer-addendum.md'

export function readProposerAddendum(rsiDir: string): string {
  const file = path.join(rsiDir, PROPOSER_ADDENDUM_FILE)
  try {
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : ''
  } catch {
    return ''
  }
}

export function proposerSystemPrompt(addendum: string): string {
  return addendum.trim()
    ? `${PROPOSER_SYSTEM_PROMPT}\n\n## ADDITIONAL RULES LEARNED FROM REVIEW\n${addendum.trim()}`
    : PROPOSER_SYSTEM_PROMPT
}

export interface ProposeClusterResult {
  clusterId: string
  acceptedPatch: ProposedPatch | null
  rejectedPatches: Array<{
    rawPatch: unknown
    validation: L0ValidationResult
  }>
  rawModelOutput: string
}

export function resolveExperienceFilePath(
  rsiDir: string,
  scope: ClusterScope,
  projectKey: string | null,
): string {
  if (scope === 'invariant') {
    return path.join(rsiDir, 'invariant', 'EXPERIENCE.md')
  }
  if (scope === 'user') {
    return path.join(rsiDir, 'user', 'EXPERIENCE.md')
  }
  if (projectKey) {
    return path.join(rsiDir, 'projects', projectKey, 'EXPERIENCE.md')
  }
  return path.join(rsiDir, 'invariant', 'EXPERIENCE.md')
}

export interface ExperienceEntryInput {
  kind: 'positive' | 'negative_l0' | 'negative_human_reject' | 'negative_gate_reject'
  clusterId: string
  target?: string
  summary: string
  reason?: string
  evidenceEpisodeIds?: string[]
  timestamp?: string
}

/**
 * Append a simple structured entry to the corresponding scope's `EXPERIENCE.md`
 * (Stage 2 foundation; full Reflector distillation is Stage 4).
 */
export function appendExperienceEntry(
  rsiDir: string,
  scope: ClusterScope,
  projectKey: string | null,
  entry: ExperienceEntryInput,
): string {
  const filePath = resolveExperienceFilePath(rsiDir, scope, projectKey)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })

  const ts = entry.timestamp ?? new Date().toISOString()
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').trim() : ''
  const header = existing || `# RSI Experience Ledger (${scope}${projectKey ? `: ${projectKey}` : ''})`

  const safeSummary = redactSensitiveText(entry.summary.replace(/\r?\n/g, ' ').trim(), {
    hasAuthContext: true,
  })
  const safeReason = entry.reason
    ? redactSensitiveText(entry.reason.replace(/\r?\n/g, ' ').trim(), { hasAuthContext: true })
    : undefined

  const lines = [
    `### [${ts}] ${entry.kind.toUpperCase()} — cluster \`${entry.clusterId}\`${entry.target ? ` (\`${entry.target}\`)` : ''}`,
    `- **Summary**: ${safeSummary}`,
    ...(safeReason ? [`- **Reason**: ${safeReason}`] : []),
    ...(entry.evidenceEpisodeIds && entry.evidenceEpisodeIds.length > 0
      ? [`- **Evidence**: ${entry.evidenceEpisodeIds.slice(0, 5).join(', ')}`]
      : []),
  ]

  const updated = `${header}\n\n${lines.join('\n')}\n`
  fs.writeFileSync(filePath, updated, 'utf8')
  return filePath
}

/**
 * Read current memory files for a given scope so Proposer can avoid duplicates or identify conflicts.
 */
export function loadScopeMemoryFiles(
  rsiDir: string,
  scope: ClusterScope,
  projectKey: string | null,
): { files: Record<string, string>; experienceNotes: string } {
  const files: Record<string, string> = {}
  const readSafe = (p: string): string => {
    try {
      return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''
    } catch {
      return ''
    }
  }

  const summarizeSkillsDir = (skillsDir: string): string => {
    if (!fs.existsSync(skillsDir)) return ''
    const lines: string[] = []
    try {
      for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const skillFile = path.join(skillsDir, entry.name, 'SKILL.md')
        if (!fs.existsSync(skillFile)) continue
        const parsed = parseSkillMarkdownContent(readSafe(skillFile), skillFile)
        if (parsed) {
          lines.push(`- ${parsed.name}: ${parsed.description}`)
        }
      }
    } catch {
      return ''
    }
    return lines.sort().join('\n')
  }

  if (scope === 'invariant') {
    files['guardrails.md'] = readSafe(path.join(rsiDir, 'invariant', 'guardrails.md'))
    files['reflex_guards.json'] = readSafe(path.join(rsiDir, 'invariant', 'reflex_guards.json'))
    const invSkills = summarizeSkillsDir(path.join(rsiDir, 'invariant', 'skills'))
    if (invSkills) files['invariant/skills/* (existing RSI skills)'] = invSkills
  } else if (scope === 'user') {
    files['preferences.md'] = readSafe(path.join(rsiDir, 'user', 'preferences.md'))
  } else if (scope === 'domain' && projectKey) {
    const projDir = path.join(rsiDir, 'projects', projectKey)
    files['1_declarative_memory.md'] = readSafe(path.join(projDir, '1_declarative_memory.md'))
    files['2_tool_guidance.json'] = readSafe(path.join(projDir, '2_tool_guidance.json'))
    files['4_reflex_guards.json'] = readSafe(path.join(projDir, '4_reflex_guards.json'))
    const projSkills = summarizeSkillsDir(path.join(projDir, 'skills'))
    if (projSkills) files['skills/* (existing project RSI skills)'] = projSkills
    const globalUser = readSafe(path.join(rsiDir, 'user', 'preferences.md')).trim()
    if (globalUser) files['user/preferences.md (global read-only, do not duplicate)'] = globalUser
    const globalInv = readSafe(path.join(rsiDir, 'invariant', 'guardrails.md')).trim()
    if (globalInv) files['invariant/guardrails.md (global read-only, do not duplicate)'] = globalInv
    const invSkills = summarizeSkillsDir(path.join(rsiDir, 'invariant', 'skills'))
    if (invSkills) files['invariant/skills/* (global read-only RSI skills)'] = invSkills
  }

  const expPath = resolveExperienceFilePath(rsiDir, scope, projectKey)
  const expFull = readSafe(expPath)
  // Keep last ~2000 chars of EXPERIENCE.md
  const experienceNotes = expFull.length > 2000 ? expFull.slice(-2000) : expFull
  return { files, experienceNotes }
}

/**
 * Extract up to `maxMessages` recent messages before `snapshotSeq` from a session's event array,
 * redacted and truncated so the total episode block stays well within 8k tokens.
 */
export function extractRecentMessagesBeforeSnapshot(
  events: readonly SessionEventRow[],
  snapshotSeq: number,
  maxMessages: number = 6,
): string[] {
  const collected: string[] = []
  for (let i = events.length - 1; i >= 0 && collected.length < maxMessages; i--) {
    const ev = events[i]!
    if (ev.seq >= snapshotSeq) continue
    if (ev.type === 'user/message' || ev.type === 'assistant/message' || ev.type === 'tool/result') {
      const content = ev.data?.content ?? ev.data?.message?.content
      const text = Array.isArray(content)
        ? content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('')
        : ''
      if (text.trim()) {
        const redacted = redactSensitiveText(text.slice(0, 350), { hasAuthContext: true })
        collected.unshift(`[seq ${ev.seq} ${ev.type}]: ${redacted}`)
      }
    }
  }
  return collected
}

/**
 * Parse JSON output from Proposer LLM (tolerating optional ```json ... ``` markdown fences).
 */
export function parseProposerJsonOutput(rawOutput: string): {
  ok: boolean
  patches: unknown[]
  parseError?: string
} {
  const trimmed = rawOutput.trim()
  if (!trimmed) {
    return { ok: false, patches: [], parseError: 'Empty LLM output' }
  }

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmed

  try {
    const parsed = JSON.parse(candidate)
    if (Array.isArray(parsed)) {
      return { ok: true, patches: parsed }
    }
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as any).patches)) {
      return { ok: true, patches: (parsed as any).patches }
    }
    if (parsed && typeof parsed === 'object' && typeof (parsed as any).scope === 'string') {
      return { ok: true, patches: [parsed] }
    }
    return {
      ok: false,
      patches: [],
      parseError: 'JSON root must be an object with "patches" array or a single patch object',
    }
  } catch (err) {
    return {
      ok: false,
      patches: [],
      parseError: `Failed to parse Proposer JSON: ${String(err)}`,
    }
  }
}

/**
 * Run Proposer + L0 static check for a single `EpisodeCluster`.
 * Enforces at most 1 accepted patch per cluster; any L0 rejection is logged to `EXPERIENCE.md`.
 */
export async function proposeForCluster(
  cluster: EpisodeCluster,
  llmClient: LlmClient,
  options: ProposeClusterOptions = {},
): Promise<ProposeClusterResult> {
  const rsiDir = options.rsiDir ?? getDefaultRsiDir()
  const nowFn = options.now ?? (() => new Date())
  const { files, experienceNotes } = loadScopeMemoryFiles(rsiDir, cluster.scope, cluster.projectKey)

  const episodeContextMessages: Record<string, string[]> = {}
  if (options.sessionEventsById) {
    for (const rep of cluster.representatives) {
      const evs = options.sessionEventsById.get(rep.sessionId)
      if (evs) {
        episodeContextMessages[rep.episodeId] = extractRecentMessagesBeforeSnapshot(
          evs,
          rep.snapshotSeq,
        )
      }
    }
  }

  // Pending patches a new one could duplicate: user and invariant ones always (a cluster of any
  // scope may propose there), plus this cluster's own project.
  const pendingPatchContents = listPendingPatches(rsiDir)
    .map(p => p.record)
    .filter(r => r.patch.scope !== 'domain' || r.projectKey === cluster.projectKey)
    .map(r => `[${r.patch.scope}${r.projectKey ? `:${r.projectKey}` : ''} → ${r.patch.target}] ${r.patch.content}`)

  const userPrompt = buildProposerUserPrompt({
    cluster,
    episodeContextMessages,
    currentMemoryFiles: files,
    experienceNotes,
    pendingPatchContents,
    externalMemory: options.externalMemory,
    reviewLessons: summarizeReviewLessons(readReviewLog(rsiDir)),
    today: nowFn().toISOString().slice(0, 10),
    maxEpisodeBlockTokens: options.maxEpisodeBlockTokens ?? 8000,
  })

  const rawModelOutput = await llmClient.complete(
    proposerSystemPrompt(options.systemAddendum ?? readProposerAddendum(rsiDir)),
    [{ role: 'user', content: userPrompt }],
    { tag: cluster.clusterId },
  )

  const parsed = parseProposerJsonOutput(rawModelOutput)
  if (!parsed.ok) {
    const validation: L0ValidationResult = {
      valid: false,
      reasonCode: 'invalid_json_content',
      reason: parsed.parseError ?? 'Invalid JSON output from Proposer',
    }
    appendExperienceEntry(rsiDir, cluster.scope, cluster.projectKey, {
      kind: 'negative_l0',
      clusterId: cluster.clusterId,
      summary: `Proposer output failed JSON parsing (${cluster.signalType})`,
      reason: validation.reason,
      evidenceEpisodeIds: cluster.allEpisodeIds.slice(0, 5),
      timestamp: nowFn().toISOString(),
    })
    return {
      clusterId: cluster.clusterId,
      acceptedPatch: null,
      rejectedPatches: [{ rawPatch: rawModelOutput, validation }],
      rawModelOutput,
    }
  }

  let acceptedPatch: ProposedPatch | null = null
  const rejectedPatches: Array<{ rawPatch: unknown; validation: L0ValidationResult }> = []

  // Take at most 1 valid patch per cluster
  for (const rawCandidate of parsed.patches) {
    // Default evidenceEpisodeIds to cluster representatives if omitted by LLM
    if (
      rawCandidate &&
      typeof rawCandidate === 'object' &&
      !Array.isArray((rawCandidate as any).evidenceEpisodeIds)
    ) {
      ;(rawCandidate as any).evidenceEpisodeIds = cluster.representatives.map(r => r.episodeId)
    }

    // What a tool can do shows in its results, not in what the user keeps asking for.
    const validation: L0ValidationResult = SAID_BY_USER.has(cluster.signalType) && (rawCandidate as any)?.target === '2_tool_guidance.json'
      ? { valid: false, reasonCode: 'invalid_scope_target', reason: `Statements of the user (${cluster.signalType}) are no evidence for tool guidance` }
      : validateProposedPatchL0(rawCandidate, {
          ...options,
          rsiDir,
          projectKey: cluster.projectKey,
        })

    if (!validation.valid) {
      rejectedPatches.push({ rawPatch: rawCandidate, validation })
      appendExperienceEntry(rsiDir, cluster.scope, cluster.projectKey, {
        kind: 'negative_l0',
        clusterId: cluster.clusterId,
        target: typeof (rawCandidate as any)?.target === 'string' ? (rawCandidate as any).target : undefined,
        summary: `Rejected candidate patch by L0 static check [${validation.reasonCode}]`,
        reason: validation.reason,
        evidenceEpisodeIds: cluster.allEpisodeIds.slice(0, 5),
        timestamp: nowFn().toISOString(),
      })
      continue
    }

    if (!acceptedPatch) {
      acceptedPatch = rawCandidate as ProposedPatch
    }
  }

  return {
    clusterId: cluster.clusterId,
    acceptedPatch,
    rejectedPatches,
    rawModelOutput,
  }
}

export interface L0BatchStats {
  totalCandidates: number
  acceptedCount: number
  rejectedCount: number
  rejectionByReason: Partial<Record<L0RejectionReasonCode, number>>
}

export function summarizeL0BatchStats(results: readonly ProposeClusterResult[]): L0BatchStats {
  const rejectionByReason: Partial<Record<L0RejectionReasonCode, number>> = {}
  let acceptedCount = 0
  let rejectedCount = 0

  for (const res of results) {
    if (res.acceptedPatch) acceptedCount++
    for (const rej of res.rejectedPatches) {
      rejectedCount++
      const code = rej.validation.reasonCode ?? 'invalid_schema'
      rejectionByReason[code] = (rejectionByReason[code] ?? 0) + 1
    }
  }

  return {
    totalCandidates: acceptedCount + rejectedCount,
    acceptedCount,
    rejectedCount,
    rejectionByReason,
  }
}
