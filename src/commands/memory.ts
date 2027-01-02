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
import { activeAdoptions, appendAdoptionEvent, readAdoptionEvents, type AdoptionRecord } from '../evolution/adoption.ts'
import { listStuckCompactions } from '../evolution/compact.ts'
import { entryKey } from '../evolution/evidence.ts'
import { findLifecycleCandidates, type LifecycleCandidate } from '../evolution/lifecycle.ts'
import { describeLogin, forgetLogin, listLogins, type KnownLogin } from '../evolution/machine-access.ts'
import { describePointer, forgetPointer, pointersOf, type Pointer } from '../evolution/pointers.ts'
import { forgetProcedure, listProcedures, type KnownProcedure } from '../evolution/procedures.ts'
import { INVARIANT_GUARDRAILS_TOKEN_BUDGET } from '../evolution/probe-l0.ts'
import { computeRecurrenceReport } from '../evolution/report.ts'
import { readReviewLog, appendReviewLog } from '../evolution/review-log.ts'
import { readCorrections, undoCorrection, type Correction } from '../evolution/self-check.ts'
import { computeMemoryRoiReport, countAllRsiSkills } from '../evolution/roi.ts'
import { readRepeats, type HabitRepeat } from '../evolution/session-extract.ts'
import { readSessionSummaries } from '../evolution/session-ledger.ts'
import { resolveProjectKey } from '../loader/project-key.ts'
import { commitRsiChange, getDefaultRsiDir, withRsiLock } from '../loader/rsi-repo.ts'
import { resolveAgentWorkingDirectory } from '../loader/session-scope.ts'
import { readGuardHits } from '../loader/shadow-guard.ts'
import type { PendingPatchRecord } from '../types.ts'
import { countExpiredPendingPatches, expireOldPendingPatches, listPendingPatches } from './approve.ts'
import {
  estimateMarkdownTokens,
  PROJECT_DECLARATIVE_MEMORY_TOKEN_BUDGET,
  USER_PREFERENCES_TOKEN_BUDGET,
  type RememberCommandInvocation,
  type RememberCommandResult,
} from './remember.ts'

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
  /** Times the user mentioned an entry again after it was remembered, by its text. */
  repeats?: readonly HabitRepeat[]
  /** Entries changed by self-correction, still undoable. */
  corrections?: readonly Correction[]
  /** Ways of doing recurring tasks, numbered after the entries. */
  procedures?: readonly KnownProcedure[]
  /** Remembered logins, numbered after the procedures. */
  logins?: readonly KnownLogin[]
  /** Which skill or call to use for what the user names, numbered after the logins. */
  pointers?: readonly Pointer[]
}

/** How many corrections `/rsi-memory` lists, newest first. */
const MAX_LISTED_CORRECTIONS = 10

function describeProcedure(p: KnownProcedure): string {
  const cost = p.callsToFind > p.calls ? `，摸索时用了 ${p.callsToFind} 次调用，照做只要 ${p.calls} 次` : ''
  const how = p.standing === 'broken' ? '，连续两次照做失败，已停用' : p.standing === 'doubtful' ? '，上次照做失败，下次会先核实' : ''
  return `${p.goal}（\`${p.name}\`）：${p.steps.length} 步${cost}${p.uses > 0 ? `，用过 ${p.uses} 次` : ''}${how}`
}

function formatCorrection(c: Correction): string[] {
  const bare = (line: string) => line.replace(/^-\s*/, '')
  const what = c.after ? `改为：${bare(c.after)}` : c.movedTo ? `改为只用于项目 ${c.movedTo}` : '已停用'
  return [`- \`${c.id}\` ${bare(c.before)}`, `  ${what}`, `  你说过：${c.quotes.slice(-3).map(q => `「${q}」`).join('；')}`]
}

function formatRepeats(entry: ListedEntry, repeats: readonly HabitRepeat[]): string {
  const again = repeats.filter(r => entryKey(r.entry) === entryKey(entry.line))
  return again.length > 0 ? `（记住后你又提过 ${again.length} 次，最近一次：「${again.at(-1)!.quote}」）` : ''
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
  const corrections = extras.corrections ?? []
  const logins = extras.logins ?? []
  const procedures = extras.procedures ?? []
  const pointers = extras.pointers ?? []

  if (
    entries.length === 0 &&
    pendingGuards === 0 &&
    pendingConflicts === 0 &&
    stuckCompactions.length === 0 &&
    pendingItems.length === 0 &&
    expiredCount === 0 &&
    lifecycleCandidates.length === 0 &&
    corrections.length === 0 &&
    procedures.length === 0 &&
    logins.length === 0 &&
    pointers.length === 0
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
    lines.push(`${e.number}. ${e.line.replace(/^-\s*/, '')}${status}${formatRepeats(e, extras.repeats ?? [])}`)
  }
  if (procedures.length > 0) {
    lines.push('\n**做法（遇到同类任务时才加载全文）**')
    procedures.forEach((p, i) => lines.push(`${entries.length + i + 1}. ${describeProcedure(p)}`))
  }
  if (logins.length > 0) {
    lines.push('\n**本机登录方式（只存在这台电脑上，不含密码）**')
    logins.forEach((l, i) => lines.push(`${entries.length + procedures.length + i + 1}. ${describeLogin(l)}`))
  }
  if (pointers.length > 0) {
    lines.push('\n**指路（这个项目里，你说的事直接怎么做）**')
    pointers.forEach((p, i) => lines.push(`${entries.length + procedures.length + logins.length + i + 1}. ${describePointer(p)}`))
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

  if (corrections.length > 0) {
    lines.push('\n**对照你的原话自动纠正的记忆**')
    for (const c of corrections.slice(-MAX_LISTED_CORRECTIONS).reverse()) lines.push(...formatCorrection(c))
    lines.push('改错了可以用 `/rsi-restore <id>` 恢复，之后不会再自动改动它。')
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

  const projectKey = await currentProjectKey(ctx, invocation, homeDir, rsiDir)
  const entries = listVisibleEntries(rsiDir, projectKey)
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
  const skillCounts = countAllRsiSkills(rsiDir)
  const roiReport = computeMemoryRoiReport(rsiDir, summaries, { now })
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
    corrections: readCorrections(rsiDir),
    repeats: readRepeats(rsiDir),
    procedures: listProcedures(rsiDir, projectKey),
    logins: listLogins(rsiDir, now),
    pointers: pointersOf(rsiDir, projectKey),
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

  const projectKey = await currentProjectKey(ctx, invocation, homeDir, rsiDir)
  const entries = listVisibleEntries(rsiDir, projectKey)
  const procedures = listProcedures(rsiDir, projectKey)
  const logins = listLogins(rsiDir, now)
  const listed: Array<{ number: number; line: string; entry?: ListedEntry; procedure?: KnownProcedure; login?: KnownLogin; pointer?: Pointer }> = [
    ...entries.map(e => ({ number: e.number, line: e.line.replace(/^-\s*/, ''), entry: e })),
    ...procedures.map((p, i) => ({ number: entries.length + i + 1, line: describeProcedure(p), procedure: p })),
    ...logins.map((l, i) => ({ number: entries.length + procedures.length + i + 1, line: describeLogin(l), login: l })),
    ...pointersOf(rsiDir, projectKey).map((p, i) => ({ number: entries.length + procedures.length + logins.length + i + 1, line: describePointer(p), pointer: p })),
  ]
  const matches = listed.filter(e => (/^\d+$/.test(query) ? e.number === Number(query) : e.line.includes(query)))
  if (matches.length === 0) return { kind: 'error', text: `没有找到「${query}」。用 \`/rsi-memory\` 查看编号。` }
  if (matches.length > 1) {
    return { kind: 'error', text: `有 ${matches.length} 条包含「${query}」，请用编号：\n${matches.map(m => `${m.number}. ${m.line}`).join('\n')}` }
  }
  const { entry, procedure, login, pointer } = matches[0]!
  if (procedure) {
    await forgetProcedure(rsiDir, procedure, now)
    return { kind: 'success', text: `已删除做法：${procedure.goal}\n以后不会再自动记住它。` }
  }
  if (login) {
    forgetLogin(rsiDir, login.id, now)
    return { kind: 'success', text: `已删除：${login.command}\n从下一个会话开始不再使用；以后再用它登录成功，会重新记住。` }
  }
  if (pointer) {
    forgetPointer(rsiDir, pointer.id, now)
    return { kind: 'success', text: `已删除：${describePointer(pointer)}\n从下一个会话开始不再使用。原来的 skill 没有改动。` }
  }
  if (!entry) return { kind: 'error', text: `没有找到「${query}」。` }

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

/** `/rsi-restore <id>`: undo a self-correction for good. */
export async function handleRestoreCommand(_ctx: any, invocation: RememberCommandInvocation, options: MemoryCommandOptions = {}): Promise<RememberCommandResult> {
  const rsiDir = options.rsiDir ?? getDefaultRsiDir(options.homeDir ?? os.homedir())
  const id = invocation.rawInput.trim()
  if (!id) return { kind: 'error', text: '用法：`/rsi-restore <id>`，id 见 `/rsi-memory` 的自动纠正记录。' }
  const restored = await undoCorrection(rsiDir, id, (options.now ?? (() => new Date()))())
  if (!restored) return { kind: 'error', text: `没有找到可恢复的纠正「${id}」。用 \`/rsi-memory\` 查看。` }
  return { kind: 'success', text: `已恢复：${restored.before.replace(/^-\s*/, '')}\n从下一个会话开始生效，以后不会再自动改动它。` }
}

function readPluginVersion(): string {
  try {
    const pkgPath = new URL('../../package.json', import.meta.url)
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

function countBulletsAndTokens(file: string): { bullets: number; tokens: number } {
  if (!fs.existsSync(file)) return { bullets: 0, tokens: 0 }
  const text = fs.readFileSync(file, 'utf8')
  const bullets = text.split(/\r?\n/).filter(l => l.trim().startsWith('- ')).length
  return { bullets, tokens: estimateMarkdownTokens(text) }
}

/**
 * Build a redacted, shareable Markdown diagnostic report for troubleshooting and cross-environment feedback.
 * Contains only aggregate counts, health status, and anonymized project stats — never raw paths or memory text.
 */
export function buildDiagnosticReport(rsiDir: string, now: Date = new Date()): string {
  const version = readPluginVersion()
  const userStats = countBulletsAndTokens(path.join(rsiDir, 'user', 'preferences.md'))
  const invStats = countBulletsAndTokens(path.join(rsiDir, 'invariant', 'guardrails.md'))

  const projectsDir = path.join(rsiDir, 'projects')
  const projectRows: Array<{ label: string; bullets: number; tokens: number; guidance: number }> = []
  let totalToolGuidance = 0
  if (fs.existsSync(projectsDir)) {
    const dirs = fs
      .readdirSync(projectsDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name)
      .sort()
    for (let i = 0; i < dirs.length; i++) {
      const memFile = path.join(projectsDir, dirs[i]!, '1_declarative_memory.md')
      const stats = countBulletsAndTokens(memFile)
      let guidance = 0
      const guidanceFile = path.join(projectsDir, dirs[i]!, '2_tool_guidance.json')
      if (fs.existsSync(guidanceFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(guidanceFile, 'utf8'))
          if (Array.isArray(parsed)) guidance = parsed.length
        } catch {
          // ignore
        }
      }
      totalToolGuidance += guidance
      if (stats.bullets > 0 || stats.tokens > 0 || guidance > 0) {
        projectRows.push({ label: `project-${i + 1}`, bullets: stats.bullets, tokens: stats.tokens, guidance })
      }
    }
  }

  const adoptions = activeAdoptions(rsiDir)
  const events = readAdoptionEvents(rsiDir)
  const settledIds = new Set(events.map(e => e.patchId))
  const inTrial = adoptions.filter(a => a.trial && !settledIds.has(a.patchId)).length
  const rolledBack = events.filter(e => e.event === 'rolled_back').length
  const forgotten = events.filter(e => e.event === 'forgotten').length
  const archivedLowRoi = events.filter(e => e.event === 'archived_low_roi').length
  const kept = events.filter(e => e.event === 'kept').length

  const reviews = readReviewLog(rsiDir)
  const reviewCounts = { approve: 0, edit: 0, reject: 0, unsure: 0 }
  for (const r of reviews) {
    if (r.decision in reviewCounts) reviewCounts[r.decision as keyof typeof reviewCounts]++
  }

  const pending = listPendingPatches(rsiDir).length
  const expired = countExpiredPendingPatches(rsiDir)
  const stuck = listStuckCompactions(rsiDir)
  const summaries = readSessionSummaries(rsiDir)
  const skillCounts = countAllRsiSkills(rsiDir)
  const roiReport = computeMemoryRoiReport(rsiDir, summaries, { now })
  const report = adoptions.length > 0 && summaries.length > 0 ? computeRecurrenceReport(adoptions, summaries, now) : null
  const verdictCounts = { 有效: 0, 暂无差异: 0, 变差: 0, 数据不足: 0 }
  if (report) {
    for (const e of report.entries) {
      if (e.verdict in verdictCounts) verdictCounts[e.verdict as keyof typeof verdictCounts]++
    }
  }

  const guardHits = readGuardHits(rsiDir)
  const hitsByRule = new Map<string, number>()
  for (const h of guardHits) hitsByRule.set(h.ruleId, (hitsByRule.get(h.ruleId) ?? 0) + 1)

  const lines: string[] = [
    `## RSI 插件诊断摘要（已脱敏，${now.toISOString().slice(0, 10)}）`,
    '',
    `- 环境：\`dsh-rsi-memory@${version}\` · Node \`${process.version}\` · \`${process.platform}/${process.arch}\``,
    `- 会话台账：${summaries.length} 个已索引会话`,
    '',
    '### 记忆容量',
    `- user/preferences.md：${userStats.bullets} 条，~${userStats.tokens}/${USER_PREFERENCES_TOKEN_BUDGET} tokens`,
    `- invariant/guardrails.md：${invStats.bullets} 条，~${invStats.tokens}/${INVARIANT_GUARDRAILS_TOKEN_BUDGET} tokens`,
    `- 项目记忆：${projectRows.length} 个活跃项目` +
      (projectRows.length > 0
        ? `（${projectRows.map(r => `${r.label}: ${r.bullets}条/~${r.tokens}t${r.guidance > 0 ? `/工具引导${r.guidance}条` : ''}`).join('；')}，单项目上限 ${PROJECT_DECLARATIVE_MEMORY_TOKEN_BUDGET}t）`
        : ''),
    `- 工具引导（2_tool_guidance.json）：共 ${totalToolGuidance} 条`,
    `- 冷层技能（skills/rsi-*/SKILL.md）：活跃 ${skillCounts.invariantSkills + skillCounts.projectSkills} 个（全局 ${skillCounts.invariantSkills} · 项目 ${skillCounts.projectSkills} · 低ROI归档 ${skillCounts.archivedSkills}），累计命中会话 ${roiReport.totalSkillHitSessions} 次，预估节省常驻 ~${roiReport.estimatedSavedAlwaysOnTokens} tokens/轮`,
    '',
    '### 演进与审核健康度',
    `- 生效记忆：${adoptions.length} 条（试用中 ${inTrial} · 已保留 ${kept} · 自动回滚 ${rolledBack} · 低ROI归档 ${archivedLowRoi} · 人工遗忘 ${forgotten}）`,
    `- 审核记录：共 ${reviews.length} 次（approve ${reviewCounts.approve} / edit ${reviewCounts.edit} / reject ${reviewCounts.reject} / unsure ${reviewCounts.unsure}）`,
    `- 待审队列：pending ${pending} 条，expired ${expired} 条`,
    `- 压缩状态：${stuck.length === 0 ? '正常' : `异常（${stuck.length} 个文件连续失败）`}`,
  ]
  if (report) {
    lines.push(
      `- 复发率统计：有效 ${verdictCounts['有效']} / 暂无差异 ${verdictCounts['暂无差异']} / 变差 ${verdictCounts['变差']} / 数据不足 ${verdictCounts['数据不足']}`,
    )
  }
  if (guardHits.length > 0) {
    const summary = [...hitsByRule.entries()].map(([id, n]) => `${id}=${n}`).join(', ')
    lines.push(`- 只记录守卫命中：共 ${guardHits.length} 次（${summary}）`)
  } else {
    lines.push('- 只记录守卫命中：0 次')
  }
  lines.push('', '> 本摘要不含项目路径、会话原文或记忆正文，可直接用于跨环境对比或提交 Issue。')
  return lines.join('\n')
}

export async function handleDiagCommand(
  _ctx: any,
  _invocation: RememberCommandInvocation,
  options: MemoryCommandOptions = {},
): Promise<RememberCommandResult> {
  const homeDir = options.homeDir ?? os.homedir()
  const rsiDir = options.rsiDir ?? getDefaultRsiDir(homeDir)
  const now = (options.now ?? (() => new Date()))()
  return { kind: 'success', text: buildDiagnosticReport(rsiDir, now) }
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
  const offRestore = commands.register({
    name: 'rsi-restore',
    description: '恢复一条被自动纠正的记忆',
    input: { hint: '<id>' },
    handler: (invocation: RememberCommandInvocation) => handleRestoreCommand(ctx, invocation, options),
  })
  const offDiag = commands.register({
    name: 'rsi-diag',
    description: '生成脱敏诊断摘要（版本、容量、审核与压缩健康度）',
    handler: (invocation: RememberCommandInvocation) => handleDiagCommand(ctx, invocation, options),
  })
  return () => {
    offList?.()
    offForget?.()
    offRestore?.()
    offDiag?.()
  }
}
