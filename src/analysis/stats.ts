/**
 * Stage 0 Basic Statistics (Section 1.3 & Section 7 Stage 0 Task 2).
 * Computes baseline statistics across all v4 sessions:
 * - Event counts (raw vs deduplicated for seeded subagents)
 * - Tool calls and error distributions
 * - Edit / Write error breakdown (unread / stale_read_changed / stale_read_missing / multi_match / no_match / other)
 * - Read parameter distribution (with offset/limit vs full-file)
 * - Bash exit code distribution (parsed from last occurrence of `[exit code: N]`)
 * - Turn end reason distribution
 * - Compaction frequency and whether root baseline AGENTS.md was ever re-injected after compaction (vs newly discovered subdir AGENTS.md)
 * - PTC (`run_code`) usage rate
 * - Working directory distribution (git repo vs non-git vs worktree)
 */

import { parseBashExitCode } from '../extractor/noise-filter.ts'
import { classifyEditWriteError, classifyStaleReadReason } from '../extractor/signals.ts'
import { inspectGitDirStatus, resolveProjectKey } from '../loader/project-key.ts'
import type { ParsedSessionV4, SkippedSessionFile } from '../sessions/reader.ts'

export interface DirectoryStat {
  cwd: string
  projectKey: string | null
  sessionCount: number
  isGitRepo: boolean
  isWorktree: boolean
}

export interface BaselineStats {
  totalSessions: number
  skippedSessionFiles: SkippedSessionFile[]
  seededSessions: number
  subagentSessions: number
  totalEventsRaw: number
  totalEventsDedup: number
  totalToolCallsRaw: number
  totalToolCallsDedup: number

  directories: DirectoryStat[]
  gitDirectoryCount: number
  worktreeDirectoryCount: number
  gitSessionCount: number
  nonGitSessionCount: number

  sessionsWithCompaction: number
  compactionStartCountRaw: number
  /** Sessions where root/baseline AGENTS.md (`set baseline ...`) was re-injected after compaction (P1 #7) */
  baselineAgentsMdReinjectedAfterCompaction: number
  /** Sessions where a newly entered subdirectory AGENTS.md (`set scope ...`) was injected after compaction (P1 #7) */
  subdirAgentsMdDiscoveredAfterCompaction: number

  ptcCallCount: number

  eventTypeCountsRaw: Record<string, number>
  toolCallCountsRaw: Record<string, number>
  toolErrorCountsRaw: Record<string, number>
  toolErrorCountsDedup: Record<string, number>

  editWriteErrorBreakdownRaw: Record<string, number>
  editWriteErrorBreakdownDedup: Record<string, number>
  /** Raw count of `file changed since it was read` vs `file no longer exists` (P1 #9) */
  staleReadBreakdownRaw: {
    changed_since_read: number
    file_no_longer_exists: number
  }
  staleReadBreakdownDedup: {
    changed_since_read: number
    file_no_longer_exists: number
  }

  readCallsTotalRaw: number
  readCallsWithOffsetOrLimitRaw: number

  bashCallsTotalRaw: number
  bashIsErrorTrueCountRaw: number
  bashNonZeroExitCodesRaw: Record<string, number>

  turnEndReasonsRaw: Record<string, number>
  approvalOutcomesRaw: Record<string, number>
}

export function computeBaselineStats(
  sessions: ParsedSessionV4[],
  skippedSessionFiles: SkippedSessionFile[] = [],
): BaselineStats {
  let seededSessions = 0
  let subagentSessions = 0
  let totalEventsRaw = 0
  let totalEventsDedup = 0
  let totalToolCallsRaw = 0
  let totalToolCallsDedup = 0

  const cwdMap = new Map<string, number>()
  let sessionsWithCompaction = 0
  let compactionStartCountRaw = 0
  let baselineAgentsMdReinjectedAfterCompaction = 0
  let subdirAgentsMdDiscoveredAfterCompaction = 0
  let ptcCallCount = 0

  const eventTypeCountsRaw: Record<string, number> = {}
  const toolCallCountsRaw: Record<string, number> = {}
  const toolErrorCountsRaw: Record<string, number> = {}
  const toolErrorCountsDedup: Record<string, number> = {}

  const editWriteErrorBreakdownRaw: Record<string, number> = {
    edit_unread: 0,
    edit_stale_read: 0,
    edit_multi_match: 0,
    edit_no_match: 0,
    other_fs_error: 0,
  }
  const editWriteErrorBreakdownDedup: Record<string, number> = {
    edit_unread: 0,
    edit_stale_read: 0,
    edit_multi_match: 0,
    edit_no_match: 0,
    other_fs_error: 0,
  }
  const staleReadBreakdownRaw = {
    changed_since_read: 0,
    file_no_longer_exists: 0,
  }
  const staleReadBreakdownDedup = {
    changed_since_read: 0,
    file_no_longer_exists: 0,
  }

  let readCallsTotalRaw = 0
  let readCallsWithOffsetOrLimitRaw = 0

  let bashCallsTotalRaw = 0
  let bashIsErrorTrueCountRaw = 0
  const bashNonZeroExitCodesRaw: Record<string, number> = {}

  const turnEndReasonsRaw: Record<string, number> = {}
  const approvalOutcomesRaw: Record<string, number> = {}

  for (const session of sessions) {
    if (session.header.isSeeded) seededSessions++
    if (session.header.origin === 'subagent') subagentSessions++

    const cwd = session.header.cwd
    cwdMap.set(cwd, (cwdMap.get(cwd) ?? 0) + 1)

    const callNameById = new Map<string, { name: string; args: unknown }>()
    let hadCompaction = false
    let firstCompactionEndSeq = Number.POSITIVE_INFINITY
    let reinjectedBaselineAgentsMd = false
    let discoveredSubdirAgentsMd = false

    for (const ev of session.events) {
      const isOwn = !session.header.isSeeded || ev.seq > session.inheritedCutoffSeq
      totalEventsRaw++
      if (isOwn) totalEventsDedup++

      eventTypeCountsRaw[ev.type] = (eventTypeCountsRaw[ev.type] ?? 0) + 1

      if (ev.type === 'compaction/start') {
        hadCompaction = true
        compactionStartCountRaw++
      }
      if (ev.type === 'compaction/end' && ev.seq < firstCompactionEndSeq) {
        firstCompactionEndSeq = ev.seq
      }
      if (
        ev.type === 'user/message' &&
        ev.data?.source?.kind === 'agent-instructions' &&
        ev.seq > firstCompactionEndSeq
      ) {
        const changes = Array.isArray(ev.data?.source?.changes) ? (ev.data.source.changes as string[]) : []
        const hasBaseline = changes.some(c => typeof c === 'string' && c.includes('baseline'))
        if (hasBaseline || changes.length === 0) {
          reinjectedBaselineAgentsMd = true
        } else {
          discoveredSubdirAgentsMd = true
        }
      }

      if (ev.type === 'tool/call') {
        totalToolCallsRaw++
        if (isOwn) totalToolCallsDedup++

        const toolName = String(ev.data?.name ?? 'unknown')
        toolCallCountsRaw[toolName] = (toolCallCountsRaw[toolName] ?? 0) + 1
        if (toolName === 'run_code') ptcCallCount++

        let parsedArgs: any = {}
        try {
          parsedArgs = typeof ev.data?.arguments === 'string'
            ? JSON.parse(ev.data.arguments)
            : ev.data?.arguments ?? {}
        } catch {
          parsedArgs = {}
        }
        callNameById.set(String(ev.data?.callId ?? ''), { name: toolName, args: parsedArgs })

        if (toolName === 'read') {
          readCallsTotalRaw++
          if (
            (parsedArgs && parsedArgs.offset !== undefined && parsedArgs.offset !== null) ||
            (parsedArgs && parsedArgs.limit !== undefined && parsedArgs.limit !== null)
          ) {
            readCallsWithOffsetOrLimitRaw++
          }
        }
        if (toolName === 'bash') {
          bashCallsTotalRaw++
        }
      }

      if (ev.type === 'tool/result') {
        const callId = String(ev.data?.message?.toolCallId ?? ev.data?.message?.source?.callId ?? '')
        const callInfo = callNameById.get(callId)
        const toolName = callInfo?.name ?? 'unknown'
        const isErr = Boolean(ev.data?.message?.isError)
        const outText = Array.isArray(ev.data?.message?.content)
          ? ev.data.message.content.map((c: any) => c.text ?? '').join('')
          : ''

        if (isErr) {
          toolErrorCountsRaw[toolName] = (toolErrorCountsRaw[toolName] ?? 0) + 1
          if (isOwn) {
            toolErrorCountsDedup[toolName] = (toolErrorCountsDedup[toolName] ?? 0) + 1
          }

          if (toolName === 'edit' || toolName === 'write' || toolName === 'str_replace_editor') {
            const kind = classifyEditWriteError(ev.data?.error?.code, outText)
            editWriteErrorBreakdownRaw[kind] = (editWriteErrorBreakdownRaw[kind] ?? 0) + 1
            if (isOwn) {
              editWriteErrorBreakdownDedup[kind] = (editWriteErrorBreakdownDedup[kind] ?? 0) + 1
            }
            if (kind === 'edit_stale_read') {
              const reason = classifyStaleReadReason(outText)
              staleReadBreakdownRaw[reason]++
              if (isOwn) {
                staleReadBreakdownDedup[reason]++
              }
            }
          }
          if (toolName === 'bash') {
            bashIsErrorTrueCountRaw++
          }
        }

        if (toolName === 'bash') {
          const code = parseBashExitCode(outText)
          if (code !== undefined && code !== 0) {
            const key = String(code)
            bashNonZeroExitCodesRaw[key] = (bashNonZeroExitCodesRaw[key] ?? 0) + 1
          }
        }
      }

      if (ev.type === 'turn/end') {
        const kind = String(ev.data?.reason?.kind ?? 'unknown')
        turnEndReasonsRaw[kind] = (turnEndReasonsRaw[kind] ?? 0) + 1
      }

      if (ev.type === 'approval/decided') {
        const outcome = String(ev.data?.outcome ?? 'unknown')
        approvalOutcomesRaw[outcome] = (approvalOutcomesRaw[outcome] ?? 0) + 1
      }
    }

    if (hadCompaction) sessionsWithCompaction++
    if (reinjectedBaselineAgentsMd) baselineAgentsMdReinjectedAfterCompaction++
    if (discoveredSubdirAgentsMd) subdirAgentsMdDiscoveredAfterCompaction++
  }

  const directories: DirectoryStat[] = []
  let gitDirectoryCount = 0
  let worktreeDirectoryCount = 0
  let gitSessionCount = 0
  let nonGitSessionCount = 0

  for (const [cwd, sessionCount] of [...cwdMap.entries()].sort((a, b) => b[1] - a[1])) {
    const gitStatus = inspectGitDirStatus(cwd)
    const projKey = resolveProjectKey(cwd)
    if (gitStatus.isGitRepo) {
      gitDirectoryCount++
      gitSessionCount += sessionCount
    } else {
      nonGitSessionCount += sessionCount
    }
    if (gitStatus.isWorktree) {
      worktreeDirectoryCount++
    }
    directories.push({
      cwd,
      projectKey: projKey?.key ?? null,
      sessionCount,
      isGitRepo: gitStatus.isGitRepo,
      isWorktree: gitStatus.isWorktree,
    })
  }

  return {
    totalSessions: sessions.length,
    skippedSessionFiles,
    seededSessions,
    subagentSessions,
    totalEventsRaw,
    totalEventsDedup,
    totalToolCallsRaw,
    totalToolCallsDedup,
    directories,
    gitDirectoryCount,
    worktreeDirectoryCount,
    gitSessionCount,
    nonGitSessionCount,
    sessionsWithCompaction,
    compactionStartCountRaw,
    baselineAgentsMdReinjectedAfterCompaction,
    subdirAgentsMdDiscoveredAfterCompaction,
    ptcCallCount,
    eventTypeCountsRaw,
    toolCallCountsRaw,
    toolErrorCountsRaw,
    toolErrorCountsDedup,
    editWriteErrorBreakdownRaw,
    editWriteErrorBreakdownDedup,
    staleReadBreakdownRaw,
    staleReadBreakdownDedup,
    readCallsTotalRaw,
    readCallsWithOffsetOrLimitRaw,
    bashCallsTotalRaw,
    bashIsErrorTrueCountRaw,
    bashNonZeroExitCodesRaw,
    turnEndReasonsRaw,
    approvalOutcomesRaw,
  }
}
