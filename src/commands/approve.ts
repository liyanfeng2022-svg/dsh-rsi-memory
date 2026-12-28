/**
 * Approval Queue & `/rsi-review`, `/rsi-approve`, `/rsi-reject` Commands (Stage 2.5).
 *
 * Queue location: `<rsiDir>/pending/<scopeDir>/<id>.json` (gitignored).
 * - `invariant` -> `<rsiDir>/pending/invariant/<id>.json`
 * - `user` -> `<rsiDir>/pending/user/<id>.json`
 * - `domain` -> `<rsiDir>/pending/projects/<projectKey>/<id>.json`
 *
 * Commands:
 * 1. `/rsi-review` — Lists pending patches, displaying diff preview, conflicting existing entry (if any),
 *    rationale, and evidence episode locations.
 * 2. `/rsi-approve <id> [--edit <new content>]` — Acquires `withRsiLock`, validates L0, applies the patch
 *    to the target file inside `<rsiDir>`, and commits via `commitRsiChange`.
 *    - If the target is a skill (`skills/rsi-<name>/SKILL.md`), calls `touchSkillsVersion(rsiDir)` and `skillProvider.invalidate()`.
 *    - If the target is a reflex guard (`reflex_guards.json` / `4_reflex_guards.json`), sets `approvedByHuman: true`.
 *    - Appends a positive entry to `EXPERIENCE.md` and removes the pending queue file.
 * 3. `/rsi-reject <id> [reason]` — Acquires `withRsiLock`, appends the rejected patch and reason to the
 *    corresponding scope's `EXPERIENCE.md` as a negative sample (`negative_human_reject`), and removes the pending queue file.
 */

import { evidenceFor, mergeEvidence, ownWords, recordEvidence, uniteQuotes, type EntryEvidence } from '../evolution/evidence.ts'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { resolvePatchTargetFilePath, validateProposedPatchL0 } from '../evolution/probe-l0.ts'
import { appendExperienceEntry } from '../evolution/proposer.ts'
import {
  commitRsiChange,
  ensureProjectDir,
  getDefaultRsiDir,
  initRsiRepo,
  touchSkillsVersion,
  withRsiLock,
} from '../loader/rsi-repo.ts'
import type { MountedRsiSkillProvider } from '../loader/skill-provider.ts'
import type {
  PendingPatchRecord,
  ProposedPatch,
  ReflexGuardRule,
  ToolGuidanceEntry,
} from '../types.ts'
import { markClusterReviewed } from '../evolution/proposal-index.ts'
import { appendAdoption } from '../evolution/adoption.ts'
import { appendReviewLog } from '../evolution/review-log.ts'
import { habitId, readCandidates, removeCandidate, type HabitCandidate } from '../evolution/habit-candidates.ts'
import type { RememberCommandResult } from './remember.ts'

export interface ApproveCommandsOptions {
  rsiDir?: string
  homeDir?: string
  skillProvider?: Pick<MountedRsiSkillProvider, 'invalidate'>
  now?: () => Date
  /** Who made the decision, for the review log (default: human). */
  reviewedBy?: 'human' | 'gate'
}

export function resolvePendingFilePath(
  rsiDir: string,
  scope: ProposedPatch['scope'],
  projectKey: string | null,
  id: string,
): string {
  const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_')
  if (scope === 'invariant') {
    return path.join(rsiDir, 'pending', 'invariant', `${safeId}.json`)
  }
  if (scope === 'user') {
    return path.join(rsiDir, 'pending', 'user', `${safeId}.json`)
  }
  const safeProj = (projectKey ?? 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_')
  return path.join(rsiDir, 'pending', 'projects', safeProj, `${safeId}.json`)
}

export function buildDiffPreview(
  existingContent: string,
  patch: ProposedPatch,
): { diffPreview: string; conflictingExistingEntry?: string } {
  const trimmedPatch = patch.content.trim()
  if (patch.op === 'replace_entry' && patch.replacesEntry) {
    return {
      diffPreview: `- ${patch.replacesEntry.trim()}\n+ ${trimmedPatch}`,
      conflictingExistingEntry: patch.replacesEntry.trim(),
    }
  }
  if (patch.op === 'remove_entry') {
    const target = (patch.replacesEntry ?? trimmedPatch).trim()
    return {
      diffPreview: `- ${target}`,
      conflictingExistingEntry: target,
    }
  }

  // For user preferences, check if an existing bullet shares keywords or is specified via replacesEntry
  let conflictingExistingEntry: string | undefined = patch.replacesEntry
  if (!conflictingExistingEntry && patch.scope === 'user' && existingContent.trim()) {
    const bullets = existingContent
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l.startsWith('- '))
    if (bullets.length > 0) {
      conflictingExistingEntry = bullets.find(b => b === trimmedPatch || b === `- ${trimmedPatch}`)
    }
  }

  const plusLines = trimmedPatch
    .split(/\r?\n/)
    .map(l => `+ ${l}`)
    .join('\n')
  return {
    diffPreview: plusLines,
    ...(conflictingExistingEntry !== undefined ? { conflictingExistingEntry } : {}),
  }
}

/**
 * Enqueue a L0-validated `ProposedPatch` into `<rsiDir>/pending/<scope>/<id>.json`.
 * Deduplicates by `(clusterId, scope, target)` so re-running does not flood the queue.
 */
export function enqueuePendingPatch(
  rsiDir: string,
  clusterId: string,
  projectKey: string | null,
  patch: ProposedPatch,
  now: Date = new Date(),
  extra: Pick<PendingPatchRecord, 'topicKeys' | 'mergedFrom' | 'oversize' | 'manualReason'> = {},
): PendingPatchRecord {
  const shortHash = createHash('sha256')
    .update(`${clusterId}|${patch.scope}|${patch.target}`)
    .digest('hex')
    .slice(0, 8)
  const id = `patch-${shortHash}`

  const targetFilePath = resolvePatchTargetFilePath(rsiDir, patch, projectKey)
  const existingContent =
    targetFilePath && fs.existsSync(targetFilePath)
      ? fs.readFileSync(targetFilePath, 'utf8')
      : ''

  const { diffPreview, conflictingExistingEntry } = buildDiffPreview(existingContent, patch)

  const record: PendingPatchRecord = {
    id,
    clusterId,
    projectKey: patch.scope === 'domain' ? projectKey : null,
    createdAt: now.toISOString(),
    status: 'pending',
    patch,
    diffPreview,
    ...(conflictingExistingEntry !== undefined ? { conflictingExistingEntry } : {}),
    ...(extra.topicKeys?.length ? { topicKeys: extra.topicKeys } : {}),
    ...(extra.mergedFrom?.length ? { mergedFrom: extra.mergedFrom } : {}),
    ...(extra.oversize ? { oversize: true } : {}),
    ...(extra.manualReason ? { manualReason: extra.manualReason } : {}),
  }

  const pendingPath = resolvePendingFilePath(rsiDir, patch.scope, projectKey, id)
  fs.mkdirSync(path.dirname(pendingPath), { recursive: true })
  fs.writeFileSync(pendingPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  // Clear any stale gate marker for this patch ID so re-proposed clusters are gated afresh.
  const staleGateMarker = path.join(rsiDir, 'gate', `${id}.json`)
  try {
    if (fs.existsSync(staleGateMarker)) fs.unlinkSync(staleGateMarker)
  } catch {
    // ignore
  }
  return record
}

/**
 * List all pending patch records under `<rsiDir>/pending/` alongside their file paths.
 */
export function listPendingPatches(
  rsiDir: string = getDefaultRsiDir(),
): Array<{ record: PendingPatchRecord; filePath: string }> {
  const pendingRoot = path.join(rsiDir, 'pending')
  if (!fs.existsSync(pendingRoot)) return []

  const results: Array<{ record: PendingPatchRecord; filePath: string }> = []

  const walk = (dir: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (dir === pendingRoot && entry.name === 'expired') continue
        walk(fullPath)
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        try {
          const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as PendingPatchRecord
          if (parsed && typeof parsed.id === 'string' && parsed.status === 'pending' && parsed.patch) {
            results.push({ record: parsed, filePath: fullPath })
          }
        } catch {
          // ignore malformed file
        }
      }
    }
  }

  walk(pendingRoot)
  results.sort((a, b) => a.record.id.localeCompare(b.record.id))
  return results
}

export const PENDING_EXPIRE_DAYS = 30

/**
 * Move pending patches older than `maxAgeDays` (default 30) to `<rsiDir>/pending/expired/`.
 * Never deletes them and never applies them.
 */
export function expireOldPendingPatches(
  rsiDir: string = getDefaultRsiDir(),
  now: Date = new Date(),
  maxAgeDays: number = PENDING_EXPIRE_DAYS,
): string[] {
  const cutoffMs = now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000
  const expiredDir = path.join(rsiDir, 'pending', 'expired')
  const moved: string[] = []
  for (const item of listPendingPatches(rsiDir)) {
    const createdMs = Date.parse(item.record.createdAt)
    if (!Number.isFinite(createdMs) || createdMs > cutoffMs) continue
    fs.mkdirSync(expiredDir, { recursive: true })
    const dest = path.join(expiredDir, path.basename(item.filePath))
    fs.renameSync(item.filePath, dest)
    moved.push(item.record.id)
  }
  return moved
}

export function countExpiredPendingPatches(rsiDir: string = getDefaultRsiDir()): number {
  const expiredDir = path.join(rsiDir, 'pending', 'expired')
  if (!fs.existsSync(expiredDir)) return 0
  try {
    return fs.readdirSync(expiredDir).filter(f => f.endsWith('.json')).length
  } catch {
    return 0
  }
}

function defaultHeadingForMarkdownTarget(target: string): string {
  if (target === 'guardrails.md') return '## RSI Invariant Guardrails'
  if (target === 'preferences.md') return '## User Preferences'
  return '## Project Declarative Memory'
}

function applyMarkdownPatch(existing: string, patch: ProposedPatch): string {
  const defaultHeading = defaultHeadingForMarkdownTarget(patch.target)
  const bullet = patch.content.trim().startsWith('- ') || patch.content.trim().startsWith('#')
    ? patch.content.trim()
    : `- ${patch.content.trim()}`

  const trimmed = existing.trim()
  if (!trimmed) {
    return `${defaultHeading}\n\n${bullet}\n`
  }

  const lines = trimmed.split(/\r?\n/)
  if (patch.op === 'replace_entry' && patch.replacesEntry) {
    const targetTrimmed = patch.replacesEntry.trim()
    const idx = lines.findIndex(
      l => l.trim() === targetTrimmed || l.trim() === `- ${targetTrimmed}`,
    )
    if (idx !== -1) {
      lines[idx] = bullet
      return `${lines.join('\n')}\n`
    }
  }
  if (patch.op === 'remove_entry') {
    const targetTrimmed = (patch.replacesEntry ?? patch.content).trim()
    const filtered = lines.filter(
      l => l.trim() !== targetTrimmed && l.trim() !== `- ${targetTrimmed}`,
    )
    return `${filtered.join('\n')}\n`
  }

  if (lines.some(l => l.trim() === bullet)) {
    return `${trimmed}\n`
  }
  return `${trimmed}\n${bullet}\n`
}

function applyToolGuidancePatch(
  existingJsonText: string,
  patch: ProposedPatch,
  recordId: string,
  now: Date,
): string {
  let existingArr: ToolGuidanceEntry[] = []
  if (existingJsonText.trim()) {
    try {
      const parsed = JSON.parse(existingJsonText)
      if (Array.isArray(parsed)) existingArr = parsed
    } catch {
      existingArr = []
    }
  }

  if (patch.op === 'remove_entry') {
    const targetId = (patch.replacesEntry ?? patch.content).trim()
    const filtered = existingArr.filter(item => item.id !== targetId && item.content !== targetId)
    return `${JSON.stringify(filtered, null, 2)}\n`
  }

  const rawParsed = JSON.parse(patch.content)
  const rawItems = Array.isArray(rawParsed) ? rawParsed : [rawParsed]

  for (const raw of rawItems) {
    const signature = raw.target ?? patch.errorSignature
    const entry: ToolGuidanceEntry = {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `tg-${recordId}`,
      toolName: String(raw.toolName),
      content: String(raw.content).trim(),
      ...(signature !== undefined ? { target: signature } : {}),
      evidenceSessionId:
        typeof raw.evidenceSessionId === 'string'
          ? raw.evidenceSessionId
          : (patch.evidenceEpisodeIds[0]?.split('#')[0] ?? 'unknown'),
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now.toISOString(),
    }

    const replaceIdx = existingArr.findIndex(
      e => e.id === entry.id || (patch.replacesEntry && e.id === patch.replacesEntry),
    )
    if (replaceIdx !== -1) {
      existingArr[replaceIdx] = entry
    } else {
      existingArr.push(entry)
    }
  }

  return `${JSON.stringify(existingArr, null, 2)}\n`
}

function applyReflexGuardPatch(
  existingJsonText: string,
  patch: ProposedPatch,
  recordId: string,
): string {
  let existingArr: ReflexGuardRule[] = []
  if (existingJsonText.trim()) {
    try {
      const parsed = JSON.parse(existingJsonText)
      if (Array.isArray(parsed)) existingArr = parsed
    } catch {
      existingArr = []
    }
  }

  const rawParsed = JSON.parse(patch.content)
  const rawItems = Array.isArray(rawParsed) ? rawParsed : [rawParsed]
  const guardScope: 'invariant' | 'domain' = patch.scope === 'domain' ? 'domain' : 'invariant'

  for (const raw of rawItems) {
    const rule: ReflexGuardRule = {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `guard-${recordId}`,
      scope: guardScope,
      toolName: String(raw.toolName),
      argMatchPattern: {
        ...(typeof raw.argMatchPattern?.field === 'string'
          ? { field: raw.argMatchPattern.field }
          : {}),
        regex: String(raw.argMatchPattern.regex),
      },
      rejectReason: String(raw.rejectReason).trim(),
      // Stage 2.5 requirement: human approval sets approvedByHuman = true
      approvedByHuman: true,
      evidenceSessionId:
        typeof raw.evidenceSessionId === 'string'
          ? raw.evidenceSessionId
          : (patch.evidenceEpisodeIds[0]?.split('#')[0] ?? 'unknown'),
    }

    const replaceIdx = existingArr.findIndex(
      r => r.id === rule.id || (patch.replacesEntry && r.id === patch.replacesEntry),
    )
    if (replaceIdx !== -1) {
      existingArr[replaceIdx] = rule
    } else {
      existingArr.push(rule)
    }
  }

  return `${JSON.stringify(existingArr, null, 2)}\n`
}

/** A merged record settles every source cluster it was built from. */
export function reviewedClusterIds(record: PendingPatchRecord): string[] {
  return record.mergedFrom?.length ? record.mergedFrom.map(m => m.clusterId) : [record.clusterId]
}

/** Take a proposal off the list without counting it as a lesson; its cluster waits for new evidence. */
export function dropPendingPatch(rsiDir: string, id: string, now: Date): void {
  const found = listPendingPatches(rsiDir).find(i => i.record.id === id)
  if (!found) return
  for (const clusterId of reviewedClusterIds(found.record)) markClusterReviewed(rsiDir, clusterId, 'rejected', now)
  fs.unlinkSync(found.filePath)
}

/**
 * `/rsi-review` handler: format all pending patches with diff, conflicting entry (if any),
 * rationale, and evidence episode locations.
 */
export function handleReviewCommand(
  options: ApproveCommandsOptions = {},
): RememberCommandResult {
  const rsiDir = options.rsiDir ?? getDefaultRsiDir(options.homeDir)
  const items = listPendingPatches(rsiDir)
  const candidates = readCandidates(rsiDir)
  if (items.length === 0 && candidates.length > 0) {
    return { kind: 'success', text: renderCandidates(candidates) }
  }
  if (items.length === 0) {
    return {
      kind: 'success',
      text: '当前没有待审批的记忆补丁（`pending/` 队列为空）。',
    }
  }

  const blocks: string[] = [`共有 **${items.length}** 条待审补丁：\n`]
  for (const { record, filePath } of items) {
    const { patch } = record
    const scopeLabel =
      patch.scope === 'domain' ? `domain (${record.projectKey})` : patch.scope
    const lines = [
      `### \`${record.id}\` — [${scopeLabel}] → \`${patch.target}\` (\`${patch.op}\`)`,
      `- **聚类 ID**: \`${record.clusterId}\``,
      `- **队列文件**: \`${path.relative(rsiDir, filePath)}\``,
      `- **证据切片**: ${patch.evidenceEpisodeIds.slice(0, 6).map(id => `\`${id}\``).join(', ')}${patch.evidenceEpisodeIds.length > 6 ? ` 等共 ${patch.evidenceEpisodeIds.length} 条` : ''}`,
      `- **提议理由**: ${patch.rationale}`,
    ]
    if (record.conflictingExistingEntry) {
      lines.push(`- **冲突/被替换旧条目**: \`${record.conflictingExistingEntry}\``)
    }
    if (patch.conflictsWith) {
      lines.push(`- **与外部记忆冲突**: ${patch.conflictsWith}`)
      lines.push('- **注意**: 该补丁与 AGENTS.md / MCP 记忆中用户已写的内容矛盾，已转人工审批，不会自动生效。')
    }
    lines.push('```diff', record.diffPreview, '```')
    lines.push(
      `> 审批：\`/rsi-approve ${record.id}\`（或 \`/rsi-approve ${record.id} --edit <新内容>\`） | 驳回：\`/rsi-reject ${record.id} <原因>\``,
    )
    blocks.push(lines.join('\n'))
  }
  if (candidates.length > 0) blocks.push(renderCandidates(candidates))

  return {
    kind: 'success',
    text: blocks.join('\n\n'),
  }
}

function renderCandidates(candidates: readonly HabitCandidate[]): string {
  return [
    `有 **${candidates.length}** 条推测出来的习惯，还没有生效；在别的会话再次出现时会自动转正：`,
    ...candidates.map(c => `- \`${c.id}\` [${c.projectKey ?? c.patch.scope}] ${c.patch.content.replace(/^- /, '')}（${c.patch.rationale}）`),
    '> 现在就确认：`/rsi-approve <id>`；不要：`/rsi-reject <id>`',
  ].join('\n')
}

export function parseApproveArgs(rawInput: string): { id: string; editedContent?: string } | null {
  const trimmed = rawInput.trim()
  if (!trimmed) return null
  const editMatch = /^(\S+)\s+--edit\s+([\s\S]+)$/.exec(trimmed)
  if (editMatch) {
    const id = editMatch[1]!.trim()
    const editedContent = editMatch[2]!.trim()
    if (!id || !editedContent) return null
    return { id, editedContent }
  }
  const tokens = trimmed.split(/\s+/)
  if (tokens.length !== 1 || !tokens[0]) return null
  return { id: tokens[0] }
}

export function parseRejectArgs(rawInput: string): { id: string; reason: string } | null {
  const trimmed = rawInput.trim()
  if (!trimmed) return null
  const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed)
  if (!match || !match[1]) return null
  return {
    id: match[1].trim(),
    reason: (match[2] ?? '人工驳回（未填写具体原因）').trim(),
  }
}

/** The user's words behind a patch being written: its own quotes plus those of the entry it updates. */
function approvedEvidence(
  rsiDir: string, patch: ProposedPatch, projectKey: string | null, byUser: boolean, now: Date,
): EntryEvidence | null {
  if (!patch.target.endsWith('.md') || patch.target.startsWith('skills/')) return null
  const own = patch.quotes?.length ? { quotes: patch.quotes, partial: patch.quotesPartial === true } : null
  const replaced = patch.op === 'replace_entry' ? patch.replacesEntry : undefined
  // After a change of mind the old words must not bring the old habit back, but details carried
  // over from it are not invented either: the evidence is partial.
  const old = replaced && !patch.supersedes ? evidenceFor(rsiDir, replaced) : null
  const found = mergeEvidence(replaced ? [old, own] : [own])
  if (!byUser) return found
  const approved = ownWords(patch.content, projectKey, now)
  return { quotes: uniteQuotes(found?.quotes ?? [], approved.quotes), partial: false }
}

/**
 * `/rsi-approve <id> [--edit <new content>]` handler.
 */
export async function handleApproveCommand(
  rawInput: string,
  options: ApproveCommandsOptions = {},
): Promise<RememberCommandResult> {
  const parsed = parseApproveArgs(rawInput)
  if (!parsed) {
    return {
      kind: 'error',
      text: '用法：`/rsi-approve <id> [--edit <修改后的新内容>]`',
    }
  }

  const rsiDir = options.rsiDir ?? getDefaultRsiDir(options.homeDir)
  const now = (options.now ?? (() => new Date()))()

  const candidate = readCandidates(rsiDir).find(c => c.id === parsed.id)
  if (candidate) {
    const { projectKey, patch } = candidate
    const queued = enqueuePendingPatch(rsiDir, habitId('habit', projectKey, patch.content), projectKey, patch, now)
    const edit = parsed.editedContent !== undefined ? ` --edit ${parsed.editedContent}` : ''
    const res = await handleApproveCommand(`${queued.id}${edit}`, options)
    if (res.kind === 'success') removeCandidate(rsiDir, candidate.id)
    return res
  }

  return await withRsiLock(rsiDir, () => {
    initRsiRepo(rsiDir)
    const items = listPendingPatches(rsiDir)
    const found = items.find(i => i.record.id === parsed.id)
    if (!found) {
      return {
        kind: 'error',
        text: `未找到待审补丁 \`${parsed.id}\`。请先运行 \`/rsi-review\` 查看待审列表。`,
      } as const
    }

    const { record, filePath: pendingFilePath } = found
    const effectivePatch: ProposedPatch =
      parsed.editedContent !== undefined
        ? { ...record.patch, content: parsed.editedContent }
        : record.patch

    // Re-validate with L0 static check (especially important when --edit is used or target file grew)
    const l0 = validateProposedPatchL0(effectivePatch, {
      rsiDir,
      projectKey: record.projectKey,
    })
    if (!l0.valid) {
      return {
        kind: 'error',
        text: `补丁 \`${record.id}\` 未通过 L0 静态检查（${l0.reasonCode}）：${l0.reason}`,
      } as const
    }

    const targetPath = resolvePatchTargetFilePath(rsiDir, effectivePatch, record.projectKey)
    if (!targetPath) {
      return {
        kind: 'error',
        text: `无法解析补丁 \`${record.id}\` 的目标文件路径。`,
      } as const
    }

    if (effectivePatch.scope === 'domain' && record.projectKey) {
      const projDir = path.join(rsiDir, 'projects', record.projectKey)
      fs.mkdirSync(path.join(projDir, 'skills'), { recursive: true })
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })

    const existingText = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : ''
    let updatedText: string

    if (effectivePatch.target.startsWith('skills/')) {
      updatedText = `${effectivePatch.content.trim()}\n`
    } else if (effectivePatch.target === '2_tool_guidance.json') {
      updatedText = applyToolGuidancePatch(existingText, effectivePatch, record.id, now)
    } else if (
      effectivePatch.target === 'reflex_guards.json' ||
      effectivePatch.target === '4_reflex_guards.json'
    ) {
      updatedText = applyReflexGuardPatch(existingText, effectivePatch, record.id)
    } else {
      updatedText = applyMarkdownPatch(existingText, effectivePatch)
    }

    fs.writeFileSync(targetPath, updatedText, 'utf8')

    const expPath = appendExperienceEntry(rsiDir, effectivePatch.scope, record.projectKey, {
      kind: 'positive',
      clusterId: record.clusterId,
      target: effectivePatch.target,
      summary: `Approved patch ${record.id}: ${effectivePatch.rationale}`,
      evidenceEpisodeIds: effectivePatch.evidenceEpisodeIds,
      timestamp: now.toISOString(),
    })

    // A removal adds nothing that could later be tried out or rolled back.
    const removal = effectivePatch.op === 'remove_entry'
    const evidence = removal ? null : approvedEvidence(rsiDir, effectivePatch, record.projectKey, options.reviewedBy !== 'gate', now)
    const evidenceFile = evidence ? recordEvidence(rsiDir, effectivePatch.content, evidence, now) : null
    const adoptionPath = removal ? null : appendAdoption(rsiDir, {
      adoptedAt: now.toISOString(),
      patchId: record.id,
      scope: effectivePatch.scope,
      projectKey: effectivePatch.scope === 'domain' ? record.projectKey : null,
      target: effectivePatch.target,
      contentPreview: effectivePatch.content.trim().slice(0, 200),
      content: effectivePatch.content.trim(),
      ...(options.reviewedBy === 'gate' ? { trial: true } : {}),
      topicKeys: record.topicKeys ?? [],
    })

    const reviewLogPath = appendReviewLog(rsiDir, {
      timestamp: now.toISOString(),
      patchId: record.id,
      decision: parsed.editedContent !== undefined ? 'edit' : 'approve',
      by: options.reviewedBy ?? 'human',
      scope: effectivePatch.scope,
      target: effectivePatch.target,
      contentPreview: (removal ? `删除：${effectivePatch.replacesEntry ?? ''}` : effectivePatch.content.trim()).slice(0, 200),
      ...(parsed.editedContent !== undefined ? { originalPreview: record.patch.content.trim().slice(0, 200) } : {}),
    })

    const pathsToCommit = [targetPath, expPath, ...(adoptionPath ? [adoptionPath] : []), ...(evidenceFile ? [evidenceFile] : []), reviewLogPath]
    if (effectivePatch.scope === 'domain' && record.projectKey) {
      const metaPath = path.join(rsiDir, 'projects', record.projectKey, 'meta.json')
      if (fs.existsSync(metaPath)) pathsToCommit.push(metaPath)
    }

    const scopeTag =
      effectivePatch.scope === 'domain' && record.projectKey
        ? record.projectKey
        : effectivePatch.scope
    commitRsiChange(
      rsiDir,
      pathsToCommit,
      `feat(${scopeTag}): approve ${record.id} -> ${effectivePatch.target} [cluster=${record.clusterId}]`,
    )
    for (const clusterId of reviewedClusterIds(record)) markClusterReviewed(rsiDir, clusterId, 'approved', now)

    if (effectivePatch.target.startsWith('skills/')) {
      touchSkillsVersion(rsiDir)
      options.skillProvider?.invalidate()
    }

    try {
      fs.unlinkSync(pendingFilePath)
    } catch {
      // ignore
    }

    return {
      kind: 'success',
      text: `已批准并合入补丁 \`${record.id}\`（写入 \`${path.relative(rsiDir, targetPath)}\`），从下一个会话开始生效。`,
    } as const
  })
}

/**
 * `/rsi-reject <id> [reason]` handler.
 */
export async function handleRejectCommand(
  rawInput: string,
  options: ApproveCommandsOptions = {},
): Promise<RememberCommandResult> {
  const parsed = parseRejectArgs(rawInput)
  if (!parsed) {
    return {
      kind: 'error',
      text: '用法：`/rsi-reject <id> [驳回原因]`',
    }
  }

  const rsiDir = options.rsiDir ?? getDefaultRsiDir(options.homeDir)
  const now = (options.now ?? (() => new Date()))()

  const candidate = readCandidates(rsiDir).find(c => c.id === parsed.id)
  if (candidate) {
    removeCandidate(rsiDir, parsed.id)
    appendReviewLog(rsiDir, {
      timestamp: now.toISOString(),
      patchId: candidate.id,
      decision: 'reject',
      by: options.reviewedBy ?? 'human',
      scope: candidate.patch.scope,
      target: candidate.patch.target,
      contentPreview: candidate.patch.content.trim().slice(0, 200),
      ...(parsed.reason ? { note: parsed.reason } : {}),
    })
    return { kind: 'success', text: `已删除推测的习惯 \`${parsed.id}\`。` }
  }

  return await withRsiLock(rsiDir, () => {
    initRsiRepo(rsiDir)
    const items = listPendingPatches(rsiDir)
    const found = items.find(i => i.record.id === parsed.id)
    if (!found) {
      return {
        kind: 'error',
        text: `未找到待审补丁 \`${parsed.id}\`。请先运行 \`/rsi-review\` 查看待审列表。`,
      } as const
    }

    const { record, filePath: pendingFilePath } = found
    const expPath = appendExperienceEntry(rsiDir, record.patch.scope, record.projectKey, {
      kind: options.reviewedBy === 'gate' ? 'negative_gate_reject' : 'negative_human_reject',
      clusterId: record.clusterId,
      target: record.patch.target,
      summary: `Rejected patch ${record.id} (${record.patch.content.slice(0, 120)})`,
      reason: parsed.reason,
      evidenceEpisodeIds: record.patch.evidenceEpisodeIds,
      timestamp: now.toISOString(),
    })

    const scopeTag =
      record.patch.scope === 'domain' && record.projectKey
        ? record.projectKey
        : record.patch.scope
    const reviewLogPath = appendReviewLog(rsiDir, {
      timestamp: now.toISOString(),
      patchId: record.id,
      decision: 'reject',
      by: options.reviewedBy ?? 'human',
      scope: record.patch.scope,
      target: record.patch.target,
      contentPreview: record.patch.content.trim().slice(0, 200),
      ...(parsed.reason ? { note: parsed.reason } : {}),
    })
    commitRsiChange(
      rsiDir,
      [expPath, reviewLogPath],
      `chore(${scopeTag}): reject ${record.id} and record negative sample`,
    )
    for (const clusterId of reviewedClusterIds(record)) markClusterReviewed(rsiDir, clusterId, 'rejected', now)

    try {
      fs.unlinkSync(pendingFilePath)
    } catch {
      // ignore
    }

    return {
      kind: 'success',
      text: `已驳回补丁 \`${record.id}\`，并将原因记入 \`${path.relative(rsiDir, expPath)}\` 负样本账本。`,
    } as const
  })
}

/**
 * Mount `/rsi-review`, `/rsi-approve`, and `/rsi-reject` onto `ctx.commands`.
 */
export function mountApproveCommands(
  ctx: {
    commands?: {
      register(def: {
        name: string
        description: string
        input?: { hint: string; attachments?: boolean }
        handler: (invocation: { rawInput: string }) => Promise<RememberCommandResult> | RememberCommandResult
      }): () => void
    }
  },
  options: ApproveCommandsOptions = {},
): () => void {
  const commands = ctx.commands
  if (!commands || typeof commands.register !== 'function') {
    return () => {}
  }

  const offReview = commands.register({
    name: 'rsi-review',
    description: '查看待审批的 RSI 记忆与护栏补丁队列（显示 diff、理由与证据切片）',
    handler: () => handleReviewCommand(options),
  })

  const offApprove = commands.register({
    name: 'rsi-approve',
    description: '批准并合入指定的 RSI 候选补丁（支持 --edit 修改内容，下一会话生效）',
    input: {
      hint: '<patch-id> [--edit <修改后的内容>]',
    },
    handler: invocation => handleApproveCommand(invocation.rawInput, options),
  })

  const offReject = commands.register({
    name: 'rsi-reject',
    description: '驳回指定的 RSI 候选补丁，并将驳回原因记入 EXPERIENCE.md 负样本',
    input: {
      hint: '<patch-id> [驳回原因]',
    },
    handler: invocation => handleRejectCommand(invocation.rawInput, options),
  })

  return () => {
    offReject()
    offApprove()
    offReview()
  }
}
