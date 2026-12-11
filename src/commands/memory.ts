/**
 * `/rsi-memory` and `/rsi-forget`: the only memory UI in silent mode.
 *
 * `/rsi-memory` lists what is remembered for this session (user preferences, global guardrails,
 * the current project) with trial status, plus guards waiting for approval.
 * `/rsi-forget <编号 | 关键词>` removes one entry; the removal is committed and logged as a
 * lesson, so the same thing is not learned again from old evidence.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { activeAdoptions, appendAdoptionEvent, type AdoptionRecord } from '../evolution/adoption.ts'
import { listStuckCompactions } from '../evolution/compact.ts'
import { findLifecycleCandidates, type LifecycleCandidate } from '../evolution/lifecycle.ts'
import { computeRecurrenceReport } from '../evolution/report.ts'
import { appendReviewLog } from '../evolution/review-log.ts'
import { readSessionSummaries } from '../evolution/session-ledger.ts'
import { resolveProjectKey } from '../loader/project-key.ts'
import { commitRsiChange, getDefaultRsiDir, withRsiLock } from '../loader/rsi-repo.ts'
import { resolveAgentWorkingDirectory } from '../loader/session-scope.ts'
import type { PendingPatchRecord } from '../types.ts'
import { countExpiredPendingPatches, expireOldPendingPatches, listPendingPatches } from './approve.ts'
import type { RememberCommandInvocation, RememberCommandResult } from './remember.ts'

export interface MemoryCommandOptions {
  rsiDir?: string
  homeDir?: string
  now?: () => Date
}

export interface ListedEntry {
  number: number
  scope: 'user' | 'invariant' | 'domain'
  projectKey: string | null
  target: string
  file: string
  line: string
  adoption?: AdoptionRecord
}

const SCOPE_LABEL = { user: '个人偏好（所有项目）', invariant: '通用规则（所有项目）', domain: '本项目' } as const

function readLines(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : []
}

/** Entries visible to a session in `projectKey`, numbered in display order. */
export function listVisibleEntries(rsiDir: string, projectKey: string | null): ListedEntry[] {
  const adoptions = activeAdoptions(rsiDir)
  const sources: Array<{ scope: ListedEntry['scope']; projectKey: string | null; target: string; file: string }> = [
    { scope: 'user', projectKey: null, target: 'preferences.md', file: path.join(rsiDir, 'user', 'preferences.md') },
    { scope: 'invariant', projectKey: null, target: 'guardrails.md', file: path.join(rsiDir, 'invariant', 'guardrails.md') },
  ]
  if (projectKey) {
    sources.push({ scope: 'domain', projectKey, target: '1_declarative_memory.md', file: path.join(rsiDir, 'projects', projectKey, '1_declarative_memory.md') })
  }
  const out: ListedEntry[] = []
  for (const src of sources) {
    for (const raw of readLines(src.file)) {
      const line = raw.trim()
      if (!line.startsWith('- ')) continue
      const adoption = adoptions.find(
        a => a.target === src.target && a.projectKey === src.projectKey && (a.content ?? '').split(/\r?\n/).some(l => l.trim() === line),
      )
      out.push({ number: out.length + 1, ...src, line, ...(adoption ? { adoption } : {}) })
    }
  }
  return out
}

async function currentProjectKey(ctx: any, invocation: RememberCommandInvocation, homeDir: string, rsiDir: string): Promise<string | null> {
  const cwd = await resolveAgentWorkingDirectory(ctx, invocation.agent, invocation.signal)
  return cwd === undefined ? null : (resolveProjectKey(cwd, homeDir, rsiDir)?.key ?? null)
}

const DAY_MS = 24 * 60 * 60 * 1000

export interface PendingDisplayItem {
  record: PendingPatchRecord
  waitDays: number
  reason: string
}

function readGateReason(rsiDir: string, patchId: string): string | undefined {
  const gateFile = path.join(rsiDir, 'gate', `${patchId}.json`)
  if (!fs.existsSync(gateFile)) return undefined
  try {
    const j = JSON.parse(fs.readFileSync(gateFile, 'utf8'))
    if (typeof j?.reason === 'string' && j.reason.trim()) return j.reason.trim()
  } catch {
    // ignore
  }
  return undefined
}

export function describePendingReason(record: PendingPatchRecord, gateReason?: string): string {
  if (record.manualReason) return record.manualReason
  if (gateReason) return gateReason
  if (record.patch.target.endsWith('reflex_guards.json')) return 'guard'
  if (record.patch.conflictsWith) return `冲突（${record.patch.conflictsWith}）`
  if (record.oversize) return '单条超长'
  if (record.patch.scope === 'user') return '偏好'
  if (record.patch.scope === 'invariant') return '护栏'
  return '待确认'
}

export interface MemoryListExtras {
  pendingItems?: readonly PendingDisplayItem[]
  expiredCount?: number
  lifecycleCandidates?: readonly LifecycleCandidate[]
  recurrenceSummaryLine?: string
  ineffectiveNotes?: readonly string[]
}

export function formatMemoryList(
  entries: readonly ListedEntry[],
  pendingGuards: number,
  pendingConflicts = 0,
  stuckCompactions: readonly string[] = [],
  extras: MemoryListExtras = {},
): string {
  const pendingItems = extras.pendingItems ?? []
  const expiredCount = extras.expiredCount ?? 0
  const lifecycleCandidates = extras.lifecycleCandidates ?? []

  if (
    entries.length === 0 &&
    pendingGuards === 0 &&
    pendingConflicts === 0 &&
    stuckCompactions.length === 0 &&
    pendingItems.length === 0 &&
    expiredCount === 0 &&
    lifecycleCandidates.length === 0
  ) {
    return '还没有记住任何内容。用一段时间后会自动积累，也可以用 `/rsi-remember` 直接告诉我。'
  }
  const lines: string[] = []
  if (extras.recurrenceSummaryLine) {
    lines.push(extras.recurrenceSummaryLine)
  }
  if (extras.ineffectiveNotes?.length) {
    for (const note of extras.ineffectiveNotes) lines.push(note)
  }

  let lastScope = ''
  for (const e of entries) {
    if (e.scope !== lastScope) {
      lines.push(`\n**${SCOPE_LABEL[e.scope]}**`)
      lastScope = e.scope
    }
    const status = e.adoption?.trial ? '（试用中）' : ''
    lines.push(`${e.number}. ${e.line.replace(/^-\s*/, '')}${status}`)
  }
  if (stuckCompactions.length > 0) {
    lines.push('')
    for (const label of stuckCompactions) {
      lines.push(`⚠️ ${label} 超出上限且无法自动精简，请手动处理`)
    }
  }

  if (pendingItems.length > 0) {
    lines.push('\n**待确认补丁（按等待时间排序）**')
    for (const item of pendingItems) {
      const { record, waitDays, reason } = item
      lines.push(`- \`${record.id}\`（已等 ${waitDays} 天｜原因：${reason}｜目标：${record.patch.scope}/${record.patch.target}）`)
      if (record.patch.op === 'replace_entry' && record.diffPreview) {
        for (const dl of record.diffPreview.split(/\r?\n/)) {
          lines.push(`  ${dl}`)
        }
      } else {
        const preview = record.patch.content.replace(/\s+/g, ' ').slice(0, 120)
        lines.push(`  ${preview}`)
      }
    }
    lines.push('使用 `/rsi-approve <id>` 批准，或 `/rsi-reject <id> [原因]` 拒绝。')
  } else {
    if (pendingGuards > 0) lines.push(`\n另有 ${pendingGuards} 条拦截规则等待确认：用 \`/rsi-review\` 查看。`)
    if (pendingConflicts > 0) lines.push(`\n另有 ${pendingConflicts} 条补丁与 AGENTS.md / MCP 记忆中已有内容冲突，等待确认：用 \`/rsi-review\` 查看双方原文。`)
  }

  if (expiredCount > 0) {
    lines.push(`\n已过期 ${expiredCount} 条（等待超过 30 天，已移至 pending/expired/）。`)
  }

  if (lifecycleCandidates.length > 0) {
    lines.push('\n**可能已过期（建议复查）**')
    for (const c of lifecycleCandidates) {
      lines.push(`- ${c.entry.line.replace(/^-\s*/, '')}`)
      lines.push(`  原因：${c.reason}`)
    }
  }

  lines.push('\n不需要的条目用 `/rsi-forget <编号>` 删除。')
  return lines.join('\n').trim()
}

export async function handleMemoryCommand(ctx: any, invocation: RememberCommandInvocation, options: MemoryCommandOptions = {}): Promise<RememberCommandResult> {
  const homeDir = options.homeDir ?? os.homedir()
  const rsiDir = options.rsiDir ?? getDefaultRsiDir(homeDir)
  const now = (options.now ?? (() => new Date()))()
  expireOldPendingPatches(rsiDir, now)

  const entries = listVisibleEntries(rsiDir, await currentProjectKey(ctx, invocation, homeDir, rsiDir))
  const allPending = listPendingPatches(rsiDir)
  const pendingItems: PendingDisplayItem[] = allPending
    .map(p => {
      const createdMs = Date.parse(p.record.createdAt)
      const waitDays = Number.isFinite(createdMs) ? Math.max(0, Math.floor((now.getTime() - createdMs) / DAY_MS)) : 0
      const reason = describePendingReason(p.record, readGateReason(rsiDir, p.record.id))
      return { record: p.record, waitDays, reason }
    })
    .sort((a, b) => b.waitDays - a.waitDays)

  const guards = allPending.filter(p => p.record.patch.target.endsWith('reflex_guards.json')).length
  const conflicts = allPending.filter(p => p.record.patch.conflictsWith).length
  const stuck = listStuckCompactions(rsiDir)
  const expiredCount = countExpiredPendingPatches(rsiDir)
  const adoptions = activeAdoptions(rsiDir)
  const lifecycleCandidates = findLifecycleCandidates(rsiDir, adoptions, undefined, { now })

  let recurrenceSummaryLine: string | undefined
  const ineffectiveNotes: string[] = []
  const summaries = readSessionSummaries(rsiDir)
  if (adoptions.length > 0 && summaries.length > 0) {
    const recReport = computeRecurrenceReport(adoptions, summaries, now)
    let effective = 0
    let ineffective = 0
    let insufficient = 0
    for (const e of recReport.entries) {
      if (e.verdict === '有效') effective++
      else if (e.verdict === '数据不足') insufficient++
      else {
        ineffective++
        const preview = e.adoption.contentPreview.replace(/\s+/g, ' ').slice(0, 40)
        ineffectiveNotes.push(`- [无效] ${preview}：记忆存在但未被遵守，考虑改写得更具体，或改成工具指南`)
      }
    }
    recurrenceSummaryLine = `**复发率摘要**：有效 ${effective} 条、无效 ${ineffective} 条、数据不足 ${insufficient} 条`
  }

  const text = formatMemoryList(entries, guards, conflicts, stuck, {
    pendingItems,
    expiredCount,
    lifecycleCandidates,
    ...(recurrenceSummaryLine ? { recurrenceSummaryLine } : {}),
    ...(ineffectiveNotes.length ? { ineffectiveNotes } : {}),
  })
  return { kind: 'success', text }
}

export async function handleForgetCommand(ctx: any, invocation: RememberCommandInvocation, options: MemoryCommandOptions = {}): Promise<RememberCommandResult> {
  const homeDir = options.homeDir ?? os.homedir()
  const rsiDir = options.rsiDir ?? getDefaultRsiDir(homeDir)
  const now = (options.now ?? (() => new Date()))()
  const query = invocation.rawInput.trim()
  if (!query) return { kind: 'error', text: '用法：`/rsi-forget <编号 | 关键词>`，编号见 `/rsi-memory`。' }

  const entries = listVisibleEntries(rsiDir, await currentProjectKey(ctx, invocation, homeDir, rsiDir))
  const matches = /^\d+$/.test(query) ? entries.filter(e => e.number === Number(query)) : entries.filter(e => e.line.includes(query))
  if (matches.length === 0) return { kind: 'error', text: `没有找到「${query}」。用 \`/rsi-memory\` 查看编号。` }
  if (matches.length > 1) {
    return { kind: 'error', text: `有 ${matches.length} 条包含「${query}」，请用编号：\n${matches.map(m => `${m.number}. ${m.line.replace(/^-\s*/, '')}`).join('\n')}` }
  }
  const entry = matches[0]!

  return await withRsiLock(rsiDir, () => {
    const lines = readLines(entry.file)
    const kept = lines.filter(l => l.trim() !== entry.line)
    fs.writeFileSync(entry.file, `${kept.join('\n').replace(/\n+$/, '')}\n`, 'utf8')
    const paths = [entry.file]
    paths.push(
      appendReviewLog(rsiDir, {
        timestamp: now.toISOString(),
        patchId: entry.adoption?.patchId ?? 'manual',
        decision: 'reject',
        by: 'human',
        scope: entry.scope,
        target: entry.target,
        contentPreview: entry.line.slice(0, 200),
        reasons: ['用户删除'],
      }),
    )
    // The adoption is gone once none of its lines remain.
    const a = entry.adoption
    if (a && !(a.content ?? '').split(/\r?\n/).some(l => l.trim() && kept.some(k => k.trim() === l.trim()))) {
      paths.push(appendAdoptionEvent(rsiDir, { event: 'forgotten', patchId: a.patchId, at: now.toISOString(), reason: '用户删除' }))
    }
    commitRsiChange(rsiDir, paths, `chore(rsi): forget "${entry.line.slice(2, 40)}" at user request`)
    return { kind: 'success', text: `已删除：${entry.line.replace(/^-\s*/, '')}\n从下一个会话开始不再使用；这次删除也会记下来，避免以后再学回来。` } as const
  })
}

export function mountMemoryCommands(ctx: any, options: MemoryCommandOptions = {}): () => void {
  const commands = ctx.commands
  if (!commands || typeof commands.register !== 'function') return () => {}
  const offList = commands.register({
    name: 'rsi-memory',
    description: '查看记住了什么（个人偏好、通用规则、本项目）',
    handler: (invocation: RememberCommandInvocation) => handleMemoryCommand(ctx, invocation, options),
  })
  const offForget = commands.register({
    name: 'rsi-forget',
    description: '删除一条记忆',
    input: { hint: '<编号 | 关键词>' },
    handler: (invocation: RememberCommandInvocation) => handleForgetCommand(ctx, invocation, options),
  })
  return () => {
    offList?.()
    offForget?.()
  }
}
