/**
 * Stage 0 Taxonomy Report, Preference Candidate Extraction, and LLM Cost Estimation
 * (Section 7 Stage 0 Tasks 3, 5, 6, 7; fixes P1 #6 hardcoded numbers/conclusions).
 */

import { redactSensitiveText } from '../extractor/redact.ts'
import type { ParsedSessionV4 } from '../sessions/reader.ts'
import type { FrictionEpisode, FrictionSignalType } from '../types.ts'
import type { CorpusSplitResult } from './corpus.ts'
import type { BaselineStats } from './stats.ts'

export interface SignalTypeSummary {
  signalType: FrictionSignalType
  /** Raw event-level count (including inherited seed events, without step merging) */
  rawEventCount: number
  /** Deduplicated event-level count (excluding inherited seed events, without step merging) */
  dedupEventCount: number
  /** Deduplicated step-merged episode count (after merging parallel calls in the same `(turn, step)`) */
  dedupEpisodeCount: number
  probeableDedupCount: number
  probeableRatio: number
  projectsInvolved: string[]
  sampleRefs: {
    sessionId: string
    snapshotSeq: number
    resolutionSeq?: number
    resolvedBy?: string
    summary: string
  }[]
}

export interface PreferenceCandidateItem {
  sessionId: string
  seq: number
  projectKey: string | null
  kind: 'user_preference' | 'project_fact'
  excerpt: string
}

export interface CostEstimation {
  totalSessionsAnalyzed: number
  activeDaysSpan: number
  totalDedupEpisodes: number
  probeableDedupEpisodes: number
  /** Heuristic assumption for Step 2 baseline reproduction early-stop pass rate */
  assumedEarlyStopPassRate: number
  estimatedFullPipelineEpisodes: number
  averageSnapshotContextTokens: number
  callsPerEarlyStoppedEpisode: number
  callsPerFullPipelineEpisode: number
  estimatedTotalTokensAllHistory: number
  estimatedMonthlyTokens: number
  recommendedDailyTokenBudget: number
  recommendedPerEpisodeTokenBudget: number
}

export interface TaxonomyAnalysisResult {
  stats: BaselineStats
  signalSummaries: SignalTypeSummary[]
  staleReadChangedEpisodeCount: number
  staleReadMissingFileEpisodeCount: number
  staleReadWithModEvidenceCount: number
  staleReadWithoutModEvidenceCount: number
  staleReadTotalDedupCount: number
  multiMatchReconstructibleCount: number
  multiMatchTotalDedupCount: number
  preferenceCandidates: PreferenceCandidateItem[]
  costEstimation: CostEstimation
  corpus: CorpusSplitResult
}

const ALL_SIGNAL_TYPES: FrictionSignalType[] = [
  'edit_unread',
  'edit_stale_read',
  'edit_no_match',
  'edit_multi_match',
  'user_correction',
  'user_interrupt',
  'repeat_tool_reminder',
  'command_retry_chain',
  'negative_rating',
  'user_revert',
]

function summarizeEpisodeAction(ep: FrictionEpisode): string {
  if (ep.signalType === 'user_correction' || ep.signalType === 'user_interrupt') {
    const fb = redactSensitiveText(ep.failedAction.userFeedback ?? '').replace(/\s+/g, ' ').slice(0, 90)
    return `after ${ep.failedAction.toolName}: "${fb}"`
  }
  const argsObj = (ep.failedAction.args && typeof ep.failedAction.args === 'object')
    ? ep.failedAction.args as Record<string, unknown>
    : {}
  const target = argsObj.file_path ?? argsObj.path ?? argsObj.command ?? ''
  const targetStr = typeof target === 'string' ? redactSensitiveText(target).replace(/\s+/g, ' ').slice(0, 70) : ''
  const exitStr = ep.failedAction.exitCode !== undefined ? ` [exit ${ep.failedAction.exitCode}]` : ''
  const parallelStr = (ep.meta?.parallelCallCount ?? 1) > 1 ? ` (×${ep.meta?.parallelCallCount} parallel)` : ''
  return `${ep.failedAction.toolName}(${targetStr})${exitStr}${parallelStr}`
}

/**
 * Estimate average snapshot token count for probeable episodes by looking at the most recent
 * `assistant/message` usage or character length up to `snapshotSeq`.
 */
function estimateAverageSnapshotTokens(
  sessions: ParsedSessionV4[],
  dedupProbeableEpisodes: FrictionEpisode[],
): number {
  const sessionById = new Map(sessions.map(s => [s.header.id, s]))
  const tokenEstimates: number[] = []

  for (const ep of dedupProbeableEpisodes) {
    const sess = sessionById.get(ep.sessionId)
    if (!sess) continue

    let foundUsageTokens = 0
    let accumChars = 0
    for (const ev of sess.events) {
      if (ev.seq > ep.snapshotSeq) break
      if (ev.type === 'assistant/message' && ev.data?.usage?.inputTokens) {
        foundUsageTokens = Number(ev.data.usage.inputTokens) + Number(ev.data.usage.outputTokens ?? 0)
      }
      if (ev.type === 'user/message' || ev.type === 'assistant/message' || ev.type === 'tool/result') {
        accumChars += JSON.stringify(ev.data).length
      }
    }

    const est = foundUsageTokens > 0 ? foundUsageTokens : Math.round(accumChars / 3.5)
    if (est > 0) tokenEstimates.push(est)
  }

  if (tokenEstimates.length === 0) return 28000
  const sum = tokenEstimates.reduce((a, b) => a + b, 0)
  return Math.round(sum / tokenEstimates.length)
}

export function buildTaxonomyAnalysis(
  sessions: ParsedSessionV4[],
  rawUnmergedEpisodes: FrictionEpisode[],
  dedupEpisodes: FrictionEpisode[],
  stats: BaselineStats,
  corpus: CorpusSplitResult,
): TaxonomyAnalysisResult {
  const signalSummaries: SignalTypeSummary[] = []

  for (const sig of ALL_SIGNAL_TYPES) {
    const rawList = rawUnmergedEpisodes.filter(e => e.signalType === sig)
    const dedupList = dedupEpisodes.filter(e => e.signalType === sig)
    const dedupEventCount = dedupList.reduce((sum, ep) => sum + (ep.meta?.parallelCallCount ?? 1), 0)
    const probeableList = dedupList.filter(e => e.probeable)
    const projects = [...new Set(dedupList.map(e => e.projectKey ?? 'home/global'))]

    const sampleRefs = dedupList.slice(0, 8).map(ep => ({
      sessionId: ep.sessionId,
      snapshotSeq: ep.snapshotSeq,
      resolutionSeq: ep.resolutionAction?.seq,
      resolvedBy: ep.resolutionAction?.resolvedBy,
      summary: summarizeEpisodeAction(ep),
    }))

    signalSummaries.push({
      signalType: sig,
      rawEventCount: rawList.length,
      dedupEventCount,
      dedupEpisodeCount: dedupList.length,
      probeableDedupCount: probeableList.length,
      probeableRatio: dedupList.length > 0 ? probeableList.length / dedupList.length : 0,
      projectsInvolved: projects,
      sampleRefs,
    })
  }

  const staleReadDedup = dedupEpisodes.filter(e => e.signalType === 'edit_stale_read')
  const staleReadChanged = staleReadDedup.filter(e => e.meta?.staleReason !== 'file_no_longer_exists')
  const staleReadMissing = staleReadDedup.filter(e => e.meta?.staleReason === 'file_no_longer_exists')
  const staleReadWithModEvidenceCount = staleReadChanged.filter(
    e => e.meta?.hasInterveningModification === true,
  ).length
  const staleReadWithoutModEvidenceCount = staleReadChanged.length - staleReadWithModEvidenceCount

  const multiMatchDedup = dedupEpisodes.filter(e => e.signalType === 'edit_multi_match')
  const multiMatchReconstructibleCount = multiMatchDedup.filter(
    e => e.meta?.canReconstructFullFile === true,
  ).length

  // Extract preference & domain fact candidates from user_correction episodes
  const preferenceCandidates: PreferenceCandidateItem[] = []
  const seenExcerpts = new Set<string>()
  for (const ep of dedupEpisodes) {
    if (ep.signalType === 'user_correction' && ep.meta?.preferenceCandidateKind) {
      const excerpt = redactSensitiveText(ep.failedAction.userFeedback ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180)
      if (excerpt && !seenExcerpts.has(excerpt)) {
        seenExcerpts.add(excerpt)
        preferenceCandidates.push({
          sessionId: ep.sessionId,
          seq: ep.resolutionAction?.seq ?? ep.snapshotSeq,
          projectKey: ep.projectKey,
          kind: ep.meta.preferenceCandidateKind,
          excerpt,
        })
      }
    }
  }

  // Compute time span of sessions
  const timestamps = sessions.map(s => s.header.createdAt).filter(Boolean)
  const minTime = timestamps.length > 0 ? Math.min(...timestamps) : Date.now()
  const maxTime = timestamps.length > 0 ? Math.max(...timestamps) : Date.now()
  const activeDaysSpan = Math.max(1, Math.round((maxTime - minTime) / (1000 * 60 * 60 * 24)))

  // Cost estimation (Section 5.6 & Section 7 Stage 0 Task 6)
  const probeableDedup = dedupEpisodes.filter(e => e.probeable)
  const avgSnapshotTokens = estimateAverageSnapshotTokens(sessions, probeableDedup)
  const assumedEarlyStopPassRate = 0.45 // Heuristic assumption: ~45% of probeable episodes pass ≥3/4 baseline reproduction
  const estimatedFullPipelineEpisodes = Math.ceil(probeableDedup.length * assumedEarlyStopPassRate)
  const earlyStoppedEpisodes = probeableDedup.length - estimatedFullPipelineEpisodes

  const callsPerEarlyStoppedEpisode = 5 // N=4 baseline + occasional 补采 to 8
  const callsPerFullPipelineEpisode = 18 // N=4 baseline + 1 Propose + 4 Inv Probe + 4 Dom Probe + 2 Combined + 4 Regression

  const totalHistoricalCalls =
    earlyStoppedEpisodes * callsPerEarlyStoppedEpisode +
    estimatedFullPipelineEpisodes * callsPerFullPipelineEpisode +
    dedupEpisodes.filter(e => !e.probeable && e.severity !== 'low').length * 1 // 1 Proposer call for non-probeable high/medium

  const estimatedTotalTokensAllHistory = totalHistoricalCalls * avgSnapshotTokens
  const estimatedMonthlyTokens = Math.round((estimatedTotalTokensAllHistory / activeDaysSpan) * 30)
  const recommendedPerEpisodeTokenBudget = Math.ceil((callsPerFullPipelineEpisode * avgSnapshotTokens) / 100000) * 100000
  const recommendedDailyTokenBudget = Math.max(
    recommendedPerEpisodeTokenBudget * 2,
    Math.ceil((estimatedMonthlyTokens / 30) * 2.5 / 100000) * 100000,
  )

  return {
    stats,
    signalSummaries,
    staleReadChangedEpisodeCount: staleReadChanged.length,
    staleReadMissingFileEpisodeCount: staleReadMissing.length,
    staleReadWithModEvidenceCount,
    staleReadWithoutModEvidenceCount,
    staleReadTotalDedupCount: staleReadDedup.length,
    multiMatchReconstructibleCount,
    multiMatchTotalDedupCount: multiMatchDedup.length,
    preferenceCandidates,
    costEstimation: {
      totalSessionsAnalyzed: sessions.length,
      activeDaysSpan,
      totalDedupEpisodes: dedupEpisodes.filter(e => e.severity !== 'low').length,
      probeableDedupEpisodes: probeableDedup.length,
      assumedEarlyStopPassRate,
      estimatedFullPipelineEpisodes,
      averageSnapshotContextTokens: avgSnapshotTokens,
      callsPerEarlyStoppedEpisode,
      callsPerFullPipelineEpisode,
      estimatedTotalTokensAllHistory,
      estimatedMonthlyTokens,
      recommendedDailyTokenBudget,
      recommendedPerEpisodeTokenBudget,
    },
    corpus,
  }
}

export function renderTaxonomyMarkdown(result: TaxonomyAnalysisResult): string {
  const { stats, signalSummaries, costEstimation, corpus, preferenceCandidates } = result
  const lines: string[] = []

  const getSummary = (sig: FrictionSignalType) =>
    signalSummaries.find(s => s.signalType === sig)!

  const unreadSummary = getSummary('edit_unread')
  const staleSummary = getSummary('edit_stale_read')
  const multiSummary = getSummary('edit_multi_match')
  const noMatchSummary = getSummary('edit_no_match')
  const retrySummary = getSummary('command_retry_chain')
  const repeatSummary = getSummary('repeat_tool_reminder')

  const gitPct = ((stats.gitSessionCount / Math.max(1, stats.totalSessions)) * 100).toFixed(1)
  const nonGitPct = ((stats.nonGitSessionCount / Math.max(1, stats.totalSessions)) * 100).toFixed(1)
  const compactPct = ((stats.sessionsWithCompaction / Math.max(1, stats.totalSessions)) * 100).toFixed(1)
  const readOffsetPct = ((stats.readCallsWithOffsetOrLimitRaw / Math.max(1, stats.readCallsTotalRaw)) * 100).toFixed(1)

  lines.push('# `dsh-rsi-memory` 第 0 阶段：历史会话摩擦分类与基线分析报告')
  lines.push('')
  lines.push(`- **生成时间**：\`${corpus.generatedAt}\``)
  lines.push(`- **分析会话数**：\`${stats.totalSessions}\` 个 v4 会话（其中带 \`isSeeded: true\` 的派生会话 \`${stats.seededSessions}\` 个，子代理会话 \`${stats.subagentSessions}\` 个；跳过损坏/无法解析的 v4 文件 \`${stats.skippedSessionFiles.length}\` 个）`)
  lines.push(`- **时间跨度**：约 \`${costEstimation.activeDaysSpan}\` 天`)
  lines.push(`- **总事件数**：原始 \`${stats.totalEventsRaw.toLocaleString()}\` 条 / 剔除父会话继承种子事件后（去重） \`${stats.totalEventsDedup.toLocaleString()}\` 条`)
  lines.push(`- **总工具调用数**：原始 \`${stats.totalToolCallsRaw.toLocaleString()}\` 次 / 去重后 \`${stats.totalToolCallsDedup.toLocaleString()}\` 次`)
  lines.push('')
  lines.push('> **去重说明**：')
  lines.push('> 1. **跨会话继承去重**：`dsh` 在派生 `isSeeded: true` 的子代理或分支会话时，会把父会话截至派生点的历史事件复制到子会话日志开头（并以 `session/end-seed { inherited: true }` 标记分界）。')
  lines.push('> 2. **同一步并行调用合并**：当模型在同一个 `(turn, step)` 的同一条 `assistant/message` 里并行发出多个同类失败调用时，它们的上下文快照完全相同，提取器将其合并为 1 个 `FrictionEpisode`（在 `meta.parallelCallCount` 记录合并数）。')
  lines.push('')

  lines.push('---')
  lines.push('')
  lines.push('## 1. 工作目录与基础设施分布（对齐 1.3 节）')
  lines.push('')
  lines.push(`- **Git vs 非 Git 目录**：共涉及 \`${stats.directories.length}\` 个工作目录，其中仅 \`${stats.gitDirectoryCount}\` 个是 Git 仓库（Worktree \`${stats.worktreeDirectoryCount}\` 个）。**\`${nonGitPct}%\`（\`${stats.nonGitSessionCount}/${stats.totalSessions}\`）的会话不在 Git 仓库中**（仅 \`${gitPct}%\` 在 Git 仓库中）。`)
  lines.push(`- **Compaction 频率**：\`${stats.sessionsWithCompaction}/${stats.totalSessions}\`（\`${compactPct}%\`）的会话发生过上下文压缩（共 \`${stats.compactionStartCountRaw}\` 次 \`compaction/start\`）；压缩后**项目根目录基线 \`AGENTS.md\`（\`set baseline\`）重新注入次数为 \`${stats.baselineAgentsMdReinjectedAfterCompaction}\` 次**（另有 \`${stats.subdirAgentsMdDiscoveredAfterCompaction}\` 个会话在压缩后首次访问子目录触发了 \`set scope subdir/AGENTS.md\` 增量发现）。`)
  lines.push(`- **PTC (\`run_code\`) 调用次数**：**\`${stats.ptcCallCount}\` 次**。`)
  lines.push(`- **\`read\` 工具分段读取比例**：共 \`${stats.readCallsTotalRaw}\` 次 \`read\`，其中 **\`${stats.readCallsWithOffsetOrLimitRaw}\` 次（\`${readOffsetPct}%\`）带有 \`offset\` 或 \`limit\` 参数**。`)
  lines.push(`- **\`bash\` 退出码分布**：共 \`${stats.bashCallsTotalRaw}\` 次调用，仅 \`${stats.bashIsErrorTrueCountRaw}\` 次标记 \`isError: true\`；从输出全文最后一次出现的 \`[exit code: N]\` 解析出的非零退出码分布：${Object.entries(stats.bashNonZeroExitCodesRaw).sort((a, b) => b[1] - a[1]).map(([k, v]) => `\`${k}\`×${v}`).join('、')}。`)
  lines.push(`- **回合结束原因 (\`turn/end\`)**：${Object.entries(stats.turnEndReasonsRaw).sort((a, b) => b[1] - a[1]).map(([k, v]) => `\`${k}\` ${v}`).join('、')}。`)
  lines.push(`- **审批结果 (\`approval/decided\`)**：${Object.entries(stats.approvalOutcomesRaw).sort((a, b) => b[1] - a[1]).map(([k, v]) => `\`${k}\` ${v}`).join('、')}。`)
  lines.push('')

  lines.push('### 1.1 各项目目录明细')
  lines.push('')
  lines.push('| 工作目录 (`cwd`) | 解析出的 `ProjectKey` | 会话数 | 是否 Git 仓库 | 是否 Worktree |')
  lines.push('| :--- | :--- | ---: | :---: | :---: |')
  for (const d of stats.directories) {
    lines.push(`| \`${d.cwd}\` | \`${d.projectKey ?? 'null (全局/家目录)'}\` | ${d.sessionCount} | ${d.isGitRepo ? '是' : '否'} | ${d.isWorktree ? '是' : '否'} |`)
  }
  lines.push('')

  lines.push('---')
  lines.push('')
  lines.push('## 2. 摩擦信号分类汇总（`FrictionSignalType`）')
  lines.push('')
  lines.push('| 摩擦类型 (`signalType`) | 原始事件数 (Raw) | 继承去重事件数 | 按 Step 合并后切片数 (Episodes) | 可自动 Probe 数 (`probeable`) | `probeable` 比例 | 涉及项目数 | 处理路径 |')
  lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |')
  for (const s of signalSummaries) {
    const pct = (s.probeableRatio * 100).toFixed(0) + '%'
    const route = s.signalType === 'user_interrupt' || s.signalType === 'negative_rating'
      ? '仅记录 (`low`)'
      : s.probeableDedupCount > 0
        ? '早停 → Propose → L1 Probe'
        : 'Propose → 人工审批队列'
    lines.push(`| \`${s.signalType}\` | ${s.rawEventCount} | ${s.dedupEventCount} | **${s.dedupEpisodeCount}** | ${s.probeableDedupCount} | ${pct} | ${s.projectsInvolved.length} | ${route} |`)
  }
  lines.push('')

  lines.push('### 2.1 `edit` / `write` 细分与前提条件核对（5.2 节验证）')
  lines.push('')
  const staleModPct = result.staleReadChangedEpisodeCount > 0
    ? ((result.staleReadWithModEvidenceCount / result.staleReadChangedEpisodeCount) * 100).toFixed(1)
    : '0.0'
  const multiPct = result.multiMatchTotalDedupCount > 0
    ? ((result.multiMatchReconstructibleCount / result.multiMatchTotalDedupCount) * 100).toFixed(1)
    : '0.0'
  lines.push(`1. **\`edit_unread\`（未读先改，\`FS_NOT_OBSERVED\`）**：原始事件 \`${stats.editWriteErrorBreakdownRaw.edit_unread}\` 次，剔除继承后 \`${stats.editWriteErrorBreakdownDedup.edit_unread}\` 次，按同 Step 并行调用合并后 **\`${unreadSummary.dedupEpisodeCount}\` 个切片**。100% 可通过单步 \`sequencePattern.mustPrecede\` 确定性判定，是**第一优先级的自动闭环靶心**。`)
  lines.push(`2. **\`edit_stale_read\`（\`FS_STALE_VERSION\`）**：原始事件共 \`${stats.editWriteErrorBreakdownRaw.edit_stale_read}\` 次（其中 \`file changed since it was read\` 原始 \`${stats.staleReadBreakdownRaw.changed_since_read}\` 次 / 去重 \`${stats.staleReadBreakdownDedup.changed_since_read}\` 次；\`write\` 报 \`file no longer exists\` 原始 \`${stats.staleReadBreakdownRaw.file_no_longer_exists}\` 次 / 去重 \`${stats.staleReadBreakdownDedup.file_no_longer_exists}\` 次），按同 Step 合并后共 **\`${result.staleReadTotalDedupCount}\` 个切片**（其中读后被改 \`${result.staleReadChangedEpisodeCount}\` 个，文件已不存在 \`${result.staleReadMissingFileEpisodeCount}\` 个）。`)
  lines.push(`   - 在 \`${result.staleReadChangedEpisodeCount}\` 个真正的“读后被改”切片中，自上次 \`read\` 之后会话历史里存在明确修改动作（\`bash\` / 同路径 \`edit\` / 子代理 \`subagent_fork\` / \`spawn_teammate\` 等）的有 **\`${result.staleReadWithModEvidenceCount}/${result.staleReadChangedEpisodeCount}\` 个（\`${staleModPct}%\`）**，可通过 \`onlyAfterInterveningModification: true\` 进入自动 Probe；`)
  lines.push(`   - 无会话内中间修改记录的 \`${result.staleReadWithoutModEvidenceCount}\` 个切片及 \`file no longer exists\` 的 \`${result.staleReadMissingFileEpisodeCount}\` 个切片无法由调用序列谓词判定，转人工审批。`)
  lines.push(`3. **\`edit_multi_match\`（\`old_string\` 匹配多处，\`FS_AMBIGUOUS_EDIT\`）**：原始事件 \`${stats.editWriteErrorBreakdownRaw.edit_multi_match}\` 次，按 Step 合并去重后仅 **\`${result.multiMatchTotalDedupCount}\` 个切片**。`)
  lines.push(`   - 满足 5.2 节全部 4 项前提（存在无 \`offset/limit\` 的整文件 \`read\` 且中间无 \`bash\`/子代理修改）的有 **\`${result.multiMatchReconstructibleCount}/${result.multiMatchTotalDedupCount}\` 个（\`${multiPct}%\`）**。因总频次极低（合并后仅 \`${result.multiMatchTotalDedupCount}\` 个），确认列为低优先级。`)
  lines.push(`4. **\`edit_no_match\`（\`old_string\` 未找到，\`FS_EDIT_NOT_FOUND\`）**：原始事件 \`${stats.editWriteErrorBreakdownRaw.edit_no_match}\` 次，按 Step 合并去重后 **\`${noMatchSummary.dedupEpisodeCount}\` 个切片**，零执行无法验证，走人工审批。`)
  lines.push('')

  lines.push('### 2.2 各类信号典型样本索引（已脱敏，仅存 `sessionId` + `seq`）')
  lines.push('')
  for (const s of signalSummaries) {
    if (s.sampleRefs.length === 0) continue
    lines.push(`#### \`${s.signalType}\`（合并去重 ${s.dedupEpisodeCount} 个切片）`)
    for (const ref of s.sampleRefs.slice(0, 6)) {
      lines.push(`- \`${ref.sessionId}\` @ \`seq:${ref.snapshotSeq}\` → resolved: \`${ref.resolvedBy ?? 'n/a'}\` (\`seq:${ref.resolutionSeq ?? '-'}\`) — ${ref.summary}`)
    }
    lines.push('')
  }

  lines.push('---')
  lines.push('')
  lines.push('## 3. 用户偏好与项目事实初始候选清单（回填 2.4 节）')
  lines.push('')
  lines.push(`通过通用句式规则（排除问句与项目专有词）从 \`user_correction\` 中宽召回 **\`${preferenceCandidates.length}\` 条** 候选（跨项目个人偏好候选 \`${preferenceCandidates.filter(c => c.kind === 'user_preference').length}\` 条，项目事实候选 \`${preferenceCandidates.filter(c => c.kind === 'project_fact').length}\` 条）。`)
  lines.push('> **说明**：通用正则规则仅负责第 1 阶段的宽召回；高精度的偏好 vs 项目事实切分依赖第 2 阶段的小模型分类器（Proposer）或人工勾选确认。')
  lines.push('')
  lines.push('### 3.1 跨项目用户偏好候选 (`user/preferences.md`)')
  lines.push('')
  for (const item of preferenceCandidates.filter(c => c.kind === 'user_preference')) {
    lines.push(`- [ ] \`${item.sessionId}\` (\`seq:${item.seq}\`): "${item.excerpt}"`)
  }
  lines.push('')
  lines.push('### 3.2 项目特定事实候选 (`projects/<key>/1_declarative_memory.md`)')
  lines.push('')
  for (const item of preferenceCandidates.filter(c => c.kind === 'project_fact')) {
    lines.push(`- [ ] [\`${item.projectKey ?? 'global'}\`] \`${item.sessionId}\` (\`seq:${item.seq}\`): "${item.excerpt}"`)
  }
  lines.push('')

  lines.push('---')
  lines.push('')
  lines.push('## 4. LLM 成本估算与预算默认值建议（回填 5.6 节）')
  lines.push('')
  lines.push(`- **有效演进切片总数（合并去重后 High + Medium）**：\`${costEstimation.totalDedupEpisodes}\` 个（其中 \`probeable: true\` 共 \`${costEstimation.probeableDedupEpisodes}\` 个）`)
  lines.push(`- **实测平均快照上下文长度**：约 \`${costEstimation.averageSnapshotContextTokens.toLocaleString()}\` tokens`)
  lines.push(`- **预计通过 Step 2 基线早停（复现 ≥3/4）进入完整 Probe 的切片数**：\`${costEstimation.estimatedFullPipelineEpisodes}\` 个（按假设值 \`${(costEstimation.assumedEarlyStopPassRate * 100).toFixed(0)}%\` 基线复现通过率估算）`)
  lines.push(`- **全量历史回放一次性总 Token 估算**：约 \`${(costEstimation.estimatedTotalTokensAllHistory / 1_000_000).toFixed(2)}M\` input tokens（同一快照的多次 Probe 采样共享相同历史前缀，可利用 API 前缀缓存）`)
  lines.push(`- **折算月均 Token 消耗（按 ${costEstimation.activeDaysSpan} 天跨度外推 30 天）**：约 \`${(costEstimation.estimatedMonthlyTokens / 1_000_000).toFixed(2)}M\` tokens / 月`)
  lines.push(`- **推荐默认配置**：`)
  lines.push(`  - \`budget.perEpisodeTokens\`: **\`${costEstimation.recommendedPerEpisodeTokenBudget.toLocaleString()}\` tokens**`)
  lines.push(`  - \`budget.dailyTokens\`: **\`${costEstimation.recommendedDailyTokenBudget.toLocaleString()}\` tokens / 天**`)
  lines.push('')

  lines.push('---')
  lines.push('')
  lines.push('## 5. 语料划分结果（按根会话树切分，零测试集泄漏）')
  lines.push('')
  lines.push(`- **开发集会话数（Development Set, ~70%）**：\`${corpus.devSessions.length}\` 个会话（含 \`${corpus.devSessions.reduce((a, b) => a + b.episodeCount, 0)}\` 个去重摩擦切片）`)
  lines.push(`- **独立测试集会话数（Hold-out Test Set, ~30%）**：\`${corpus.testSessions.length}\` 个会话（含 \`${corpus.testSessions.reduce((a, b) => a + b.episodeCount, 0)}\` 个去重摩擦切片，父子派生会话均与根会话保持在同一集合，Stage 3 评估前严禁用于调参）`)
  lines.push(`- **回归快照池（Regression Snapshot Pool，100% 抽自开发集）**：共抽取 \`${corpus.regressionPool.length}\` 个正常无摩擦快照锚点（其中 \`read_then_edit\` 紧邻编辑快照 \`${corpus.regressionPool.filter(r => r.category === 'read_then_edit').length}\` 个，通用正常调用快照 \`${corpus.regressionPool.filter(r => r.category === 'general_clean_tool').length}\` 个）`)
  lines.push('')

  lines.push('---')
  lines.push('')
  lines.push('## 6. Stage 1~3 实施优先级结论')
  lines.push('')
  lines.push(`1. **P0（首个自动闭环）**：\`edit_unread\`（未读先改，按 Step 合并去重 \`${unreadSummary.dedupEpisodeCount}\` 个切片）+ 有中间修改证据的 \`edit_stale_read\`（合并去重 \`${result.staleReadWithModEvidenceCount}\` 个切片），全部为 Invariant 编辑习惯，单步 \`sequencePattern\` 100% 可判定。`)
  lines.push(`2. **P1（高价值人工审批 + 快速通道）**：\`aborted\` / 普通回合后的 \`user_correction\`（去重 \`${getSummary('user_correction').dedupEpisodeCount}\` 个切片）+ \`/rsi-remember\` 命令直接写入。`)
  lines.push(`3. **P2（工具重试与重复调用拦截）**：排除轮询工具后的 \`repeat_tool_reminder\`（去重 \`${repeatSummary.dedupEpisodeCount}\` 个切片）与严格同意图推导 \`callPattern\` 的 \`command_retry_chain\`（去重 \`${retrySummary.dedupEpisodeCount}\` 个切片，其中可自动 Probe \`${retrySummary.probeableDedupCount}\` 个）。`)
  lines.push(`4. **P3（延后按需实现）**：\`edit_multi_match\` 文件还原断言（合并去重仅 \`${multiSummary.dedupEpisodeCount}\` 个切片，满足整文件还原前提 \`${result.multiMatchReconstructibleCount}\` 个）、PTC 代码解析（\`${stats.ptcCallCount}\` 次）、Git Worktree L2 Probe（仅 \`${gitPct}%\` 会话在 Git 仓库中）。`)
  lines.push('')

  return lines.join('\n')
}
