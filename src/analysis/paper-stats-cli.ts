/**
 * Read-Only Empirical Statistics & LaTeX/Markdown Table Exporter for Academic Paper Evaluation.
 *
 * Usage:
 *   node --experimental-transform-types src/analysis/paper-stats-cli.ts [--rsi-dir ~/.dsh/rsi] [--format markdown|latex|json]
 *
 * Strictly read-only and 100% anonymized: outputs aggregate counts, signal distributions,
 * hot/cold token footprint, skill ROI metrics, and trial recurrence outcomes without ever
 * emitting project paths, hostnames, or raw memory/session text.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  estimateMarkdownTokens,
  PROJECT_DECLARATIVE_MEMORY_TOKEN_BUDGET,
  USER_PREFERENCES_TOKEN_BUDGET,
} from '../commands/remember.ts'
import { activeAdoptions, readAdoptionEvents, readAdoptions } from '../evolution/adoption.ts'
import { INVARIANT_GUARDRAILS_TOKEN_BUDGET } from '../evolution/probe-l0.ts'
import { computeRecurrenceReport } from '../evolution/report.ts'
import { readReviewLog } from '../evolution/review-log.ts'
import { computeMemoryRoiReport, countAllRsiSkills } from '../evolution/roi.ts'
import { readSessionSummaries } from '../evolution/session-ledger.ts'
import { getDefaultRsiDir } from '../loader/rsi-repo.ts'
import { isDirectCliExecution } from '../loader/services.ts'

export interface PaperEmpiricalStats {
  generatedAt: string
  sessions: {
    totalIndexed: number
    interactive: number
    distinctProjects: number
    totalTurns: number
    totalToolCalls: number
  }
  signalsByType: Record<string, number>
  memoryFootprint: {
    userBullets: number
    userTokens: number
    userBudget: number
    invariantBullets: number
    invariantTokens: number
    invariantBudget: number
    activeProjectsWithMemory: number
    meanProjectTokens: number
    maxProjectTokens: number
    projectBudget: number
    toolGuidanceEntries: number
    activeColdSkills: number
    archivedColdSkills: number
    skillHitSessions: number
    estimatedSavedAlwaysOnTokensPerTurn: number
  }
  evolutionLoop: {
    totalAdoptionsEver: number
    currentlyActive: number
    keptAfterTrial: number
    rolledBackByTrial: number
    archivedLowRoi: number
    forgottenByHuman: number
    reviews: { approve: number; edit: number; reject: number; unsure: number }
    recurrenceVerdicts: { effective: number; neutral: number; worse: number; insufficientData: number }
    proposerAddendumExists: boolean
    proposerAddendumTokens: number
  }
}

function countFileStats(filePath: string): { bullets: number; tokens: number } {
  if (!fs.existsSync(filePath)) return { bullets: 0, tokens: 0 }
  const text = fs.readFileSync(filePath, 'utf8')
  const bullets = text.split(/\r?\n/).filter(l => l.trim().startsWith('- ')).length
  return { bullets, tokens: estimateMarkdownTokens(text) }
}

export function collectPaperEmpiricalStats(rsiDir: string, now: Date = new Date()): PaperEmpiricalStats {
  const summaries = readSessionSummaries(rsiDir)
  const interactive = summaries.filter(s => s.interactive !== false)
  const distinctProjects = new Set(summaries.map(s => s.projectKey).filter(Boolean)).size
  const totalTurns = interactive.reduce((acc, s) => acc + (s.turns ?? 0), 0)
  const totalToolCalls = interactive.reduce((acc, s) => acc + (s.toolCalls ?? 0), 0)

  const signalsByType: Record<string, number> = {}
  for (const s of summaries) {
    for (const ep of s.episodes ?? []) {
      signalsByType[ep.signalType] = (signalsByType[ep.signalType] ?? 0) + 1
    }
  }

  const userStats = countFileStats(path.join(rsiDir, 'user', 'preferences.md'))
  const invStats = countFileStats(path.join(rsiDir, 'invariant', 'guardrails.md'))

  const projectsDir = path.join(rsiDir, 'projects')
  const projTokenList: number[] = []
  let toolGuidanceEntries = 0
  if (fs.existsSync(projectsDir)) {
    for (const d of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const st = countFileStats(path.join(projectsDir, d.name, '1_declarative_memory.md'))
      const tgFile = path.join(projectsDir, d.name, '2_tool_guidance.json')
      let tgCount = 0
      if (fs.existsSync(tgFile)) {
        try {
          const arr = JSON.parse(fs.readFileSync(tgFile, 'utf8'))
          if (Array.isArray(arr)) tgCount = arr.length
        } catch {
          // ignore
        }
      }
      toolGuidanceEntries += tgCount
      if (st.bullets > 0 || st.tokens > 0 || tgCount > 0) {
        projTokenList.push(st.tokens)
      }
    }
  }

  const meanProjectTokens =
    projTokenList.length > 0
      ? Number((projTokenList.reduce((a, b) => a + b, 0) / projTokenList.length).toFixed(1))
      : 0
  const maxProjectTokens = projTokenList.length > 0 ? Math.max(...projTokenList) : 0

  const skillCounts = countAllRsiSkills(rsiDir)
  const roi = computeMemoryRoiReport(rsiDir, summaries, { now })

  const allAdoptions = readAdoptions(rsiDir)
  const active = activeAdoptions(rsiDir)
  const events = readAdoptionEvents(rsiDir)
  const reviews = readReviewLog(rsiDir)
  const reviewCounts = { approve: 0, edit: 0, reject: 0, unsure: 0 }
  for (const r of reviews) {
    if (r.decision in reviewCounts) reviewCounts[r.decision as keyof typeof reviewCounts]++
  }

  const rec = active.length > 0 && summaries.length > 0 ? computeRecurrenceReport(active, summaries, now) : null
  const verdicts = { effective: 0, neutral: 0, worse: 0, insufficientData: 0 }
  if (rec) {
    for (const e of rec.entries) {
      if (e.verdict === '有效') verdicts.effective++
      else if (e.verdict === '暂无差异') verdicts.neutral++
      else if (e.verdict === '变差') verdicts.worse++
      else verdicts.insufficientData++
    }
  }

  const addendumPath = path.join(rsiDir, 'proposer-addendum.md')
  const addendumText = fs.existsSync(addendumPath) ? fs.readFileSync(addendumPath, 'utf8').trim() : ''

  return {
    generatedAt: now.toISOString(),
    sessions: {
      totalIndexed: summaries.length,
      interactive: interactive.length,
      distinctProjects,
      totalTurns,
      totalToolCalls,
    },
    signalsByType,
    memoryFootprint: {
      userBullets: userStats.bullets,
      userTokens: userStats.tokens,
      userBudget: USER_PREFERENCES_TOKEN_BUDGET,
      invariantBullets: invStats.bullets,
      invariantTokens: invStats.tokens,
      invariantBudget: INVARIANT_GUARDRAILS_TOKEN_BUDGET,
      activeProjectsWithMemory: projTokenList.length,
      meanProjectTokens,
      maxProjectTokens,
      projectBudget: PROJECT_DECLARATIVE_MEMORY_TOKEN_BUDGET,
      toolGuidanceEntries,
      activeColdSkills: skillCounts.invariantSkills + skillCounts.projectSkills,
      archivedColdSkills: skillCounts.archivedSkills,
      skillHitSessions: roi.totalSkillHitSessions,
      estimatedSavedAlwaysOnTokensPerTurn: roi.estimatedSavedAlwaysOnTokens,
    },
    evolutionLoop: {
      totalAdoptionsEver: allAdoptions.length,
      currentlyActive: active.length,
      keptAfterTrial: events.filter(e => e.event === 'kept').length,
      rolledBackByTrial: events.filter(e => e.event === 'rolled_back').length,
      archivedLowRoi: events.filter(e => e.event === 'archived_low_roi').length,
      forgottenByHuman: events.filter(e => e.event === 'forgotten').length,
      reviews: reviewCounts,
      recurrenceVerdicts: verdicts,
      proposerAddendumExists: addendumText.length > 0,
      proposerAddendumTokens: addendumText ? estimateMarkdownTokens(addendumText) : 0,
    },
  }
}

export function formatPaperStatsMarkdown(s: PaperEmpiricalStats): string {
  const sigRows = Object.entries(s.signalsByType)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `| \`${k}\` | ${v} |`)
  return [
    `## Empirical RSI Telemetry Summary (${s.generatedAt.slice(0, 10)})`,
    '',
    '### Table 1: Longitudinal Corpus & Signal Distribution',
    '| Metric | Value |',
    '| :--- | ---: |',
    `| Indexed Sessions (Interactive) | ${s.sessions.totalIndexed} (${s.sessions.interactive}) |`,
    `| Distinct Active Workspaces | ${s.sessions.distinctProjects} |`,
    `| Total Agent Turns / Tool Calls | ${s.sessions.totalTurns} / ${s.sessions.totalToolCalls} |`,
    ...sigRows,
    '',
    '### Table 2: Hot/Cold Memory Footprint & KV-Cache Savings',
    '| Tier & Artifact | Entries / Count | Token Footprint (Budget) |',
    '| :--- | ---: | ---: |',
    `| Hot: \`user/preferences.md\` | ${s.memoryFootprint.userBullets} | ${s.memoryFootprint.userTokens} (${s.memoryFootprint.userBudget}) |`,
    `| Hot: \`invariant/guardrails.md\` | ${s.memoryFootprint.invariantBullets} | ${s.memoryFootprint.invariantTokens} (${s.memoryFootprint.invariantBudget}) |`,
    `| Hot: Domain \`1_declarative_memory.md\` (${s.memoryFootprint.activeProjectsWithMemory} projs) | — | mean ${s.memoryFootprint.meanProjectTokens}, max ${s.memoryFootprint.maxProjectTokens} (${s.memoryFootprint.projectBudget}) |`,
    `| Tool-Bound: \`2_tool_guidance.json\` | ${s.memoryFootprint.toolGuidanceEntries} | — |`,
    `| Cold Skills: \`skills/rsi-*/SKILL.md\` (Active / Archived) | ${s.memoryFootprint.activeColdSkills} / ${s.memoryFootprint.archivedColdSkills} | ~${s.memoryFootprint.activeColdSkills * 25} catalog tokens (saves ~${s.memoryFootprint.estimatedSavedAlwaysOnTokensPerTurn}t/turn) |`,
    `| Cold Skill Invocation Sessions | ${s.memoryFootprint.skillHitSessions} | — |`,
    '',
    '### Table 3: Dual-Loop Gate, Trial Homeostasis & Meta-Improvement',
    '| Stage | Outcome Distribution |',
    '| :--- | :--- |',
    `| Reviewer Gate Decisions | approve=${s.evolutionLoop.reviews.approve}, edit=${s.evolutionLoop.reviews.edit}, reject=${s.evolutionLoop.reviews.reject}, unsure=${s.evolutionLoop.reviews.unsure} |`,
    `| Lifecycle Homeostasis | total=${s.evolutionLoop.totalAdoptionsEver}, active=${s.evolutionLoop.currentlyActive}, kept=${s.evolutionLoop.keptAfterTrial}, rolled_back=${s.evolutionLoop.rolledBackByTrial}, archived_low_roi=${s.evolutionLoop.archivedLowRoi}, forgotten=${s.evolutionLoop.forgottenByHuman} |`,
    `| Post-Adoption Recurrence | effective=${s.evolutionLoop.recurrenceVerdicts.effective}, neutral=${s.evolutionLoop.recurrenceVerdicts.neutral}, worse=${s.evolutionLoop.recurrenceVerdicts.worse}, pending_10_sess=${s.evolutionLoop.recurrenceVerdicts.insufficientData} |`,
    `| Outer-Loop Proposer Addendum | ${s.evolutionLoop.proposerAddendumExists ? `Active (~${s.evolutionLoop.proposerAddendumTokens} tokens)` : 'Baseline'} |`,
  ].join('\n')
}

export function formatPaperStatsLatex(s: PaperEmpiricalStats): string {
  const m = s.memoryFootprint
  const e = s.evolutionLoop
  return [
    '% Auto-generated by paper-stats-cli.ts (100% anonymized)',
    '\\begin{table}[t]',
    '\\centering',
    '\\caption{Longitudinal Memory Footprint and Dual-Loop RSI Homeostasis}',
    '\\label{tab:rsi-longitudinal}',
    '\\begin{tabular}{lrr}',
    '\\toprule',
    '\\textbf{Component / Metric} & \\textbf{Count} & \\textbf{Tokens / Budget} \\\\',
    '\\midrule',
    `Indexed Sessions (Interactive) & ${s.sessions.totalIndexed} (${s.sessions.interactive}) & ${s.sessions.totalTurns} turns / ${s.sessions.totalToolCalls} calls \\\\`,
    `Hot: User Preferences & ${m.userBullets} & ${m.userTokens} / ${m.userBudget} \\\\`,
    `Hot: Invariant Guardrails & ${m.invariantBullets} & ${m.invariantTokens} / ${m.invariantBudget} \\\\`,
    `Hot: Project Memory (${m.activeProjectsWithMemory} projects) & -- & mean ${m.meanProjectTokens} (max ${m.maxProjectTokens} / ${m.projectBudget}) \\\\`,
    `Tool-Bound Guidance & ${m.toolGuidanceEntries} & -- \\\\`,
    `Cold Procedural Skills (Active / Archived) & ${m.activeColdSkills} / ${m.archivedColdSkills} & saves $\\sim$${m.estimatedSavedAlwaysOnTokensPerTurn} tok/turn \\\\`,
    '\\midrule',
    `Gate Reviews (Approve / Edit / Reject) & ${e.reviews.approve} / ${e.reviews.edit} / ${e.reviews.reject} & -- \\\\`,
    `Trial Outcomes (Kept / Rolled Back / Low-ROI Archived) & ${e.keptAfterTrial} / ${e.rolledBackByTrial} / ${e.archivedLowRoi} & active=${e.currentlyActive} \\\\`,
    '\\bottomrule',
    '\\end{tabular}',
    '\\end{table}',
  ].join('\n')
}

if (isDirectCliExecution(import.meta.url)) {
  const args = process.argv.slice(2)
  let rsiDir = getDefaultRsiDir()
  let format: 'markdown' | 'latex' | 'json' = 'markdown'
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--rsi-dir' && args[i + 1]) {
      rsiDir = path.resolve(args[++i]!)
    } else if (args[i] === '--format' && args[i + 1]) {
      const f = args[++i]!
      if (f === 'markdown' || f === 'latex' || f === 'json') format = f
    }
  }
  const stats = collectPaperEmpiricalStats(rsiDir)
  if (format === 'json') {
    process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`)
  } else if (format === 'latex') {
    process.stdout.write(`${formatPaperStatsLatex(stats)}\n`)
  } else {
    process.stdout.write(`${formatPaperStatsMarkdown(stats)}\n`)
  }
}
