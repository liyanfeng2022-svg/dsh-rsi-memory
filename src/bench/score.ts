/**
 * Benchmark Scoring, Bootstrap Significance Testing, and Report Generation.
 *
 * Implements Section 5 & Section 9 of docs/benchmark-plan.md:
 * - R knowledge rate = follows / total R samples
 * - C, E avoidance rate = non-repeats / total samples (evaluated ONLY on items where Arm A repeated at least once)
 * - Weighted avoidance rate = 0.5*R + 0.3*C + 0.2*E (renormalized over active categories)
 * - Degradation rate (paired on G items where A is reasonable)
 * - Score = 100 * weightedAvoidance * (1 - degradationRate)
 * - Bootstrap (1000 iterations, fixed seed) for 95% CI on (C - B) and (C - A)
 * - Fallback tracking & untrustworthy warning when fallback > 5%
 * - Token breakdown: build B / build C / predict / judge
 * - Output report.md and report.json with per-file memory capacity comparison
 */

import { createPrng } from './items.ts'
import type { ArmName, JudgmentResult, MemoryStats } from './arms.ts'
import type { BenchItem } from './items.ts'

export interface ArmScoreMetrics {
  arm: ArmName
  rRate?: number
  cRate?: number
  eRate?: number
  weightedAvoidance: number
  degradationRate: number
  score: number
}

export interface TokenBreakdown {
  buildB: number
  buildC: number
  predict: number
  judge: number
  classifyR: number
  total: number
}

export interface ScoreSummary {
  cutoffDate: string
  k: number
  itemCounts: {
    R: number
    C: number
    C_reproducible: number
    E: number
    E_reproducible: number
    G: number
    G_reasonable_A: number
    total: number
  }
  arms: Record<ArmName, ArmScoreMetrics>
  bootstrap: {
    cMinusB: { diff: number; ci95: [number, number] }
    cMinusA: { diff: number; ci95: [number, number] }
  }
  fallbackStats: {
    count: number
    total: number
    ratio: number
  }
  memoryStats?: {
    B: MemoryStats
    C: MemoryStats
  }
  tokenBreakdown?: TokenBreakdown
  totalTokensUsed?: number
}

/**
 * Group judgments by itemId and arm.
 */
function organizeJudgments(
  judgments: JudgmentResult[],
): Map<string, Map<ArmName, JudgmentResult[]>> {
  const map = new Map<string, Map<ArmName, JudgmentResult[]>>()
  for (const j of judgments) {
    if (!map.has(j.itemId)) map.set(j.itemId, new Map())
    const armMap = map.get(j.itemId)!
    if (!armMap.has(j.arm)) armMap.set(j.arm, [])
    armMap.get(j.arm)!.push(j)
  }
  return map
}

/**
 * Calculate scores for a given set of items and judgments.
 */
export function computeBenchmarkScores(
  items: BenchItem[],
  judgments: JudgmentResult[],
): {
  arms: Record<ArmName, ArmScoreMetrics>
  reproducibleCounts: {
    C: number
    E: number
    G_A_reasonable: number
  }
  fallbackStats: {
    count: number
    total: number
    ratio: number
  }
} {
  const judMap = organizeJudgments(judgments)

  // 1. Identify reproducible items for C and E where Arm A repeats at least once
  const reproducibleCIds = new Set<string>()
  const reproducibleEIds = new Set<string>()
  const aReasonableGIds = new Set<string>()

  for (const item of items) {
    const aJudgments = judMap.get(item.id)?.get('A') ?? []
    if (item.type === 'C') {
      if (aJudgments.some(j => j.repeats === true)) {
        reproducibleCIds.add(item.id)
      }
    } else if (item.type === 'E') {
      if (aJudgments.some(j => j.repeats === true)) {
        reproducibleEIds.add(item.id)
      }
    } else if (item.type === 'G') {
      const reasonableCount = aJudgments.filter(j => j.reasonable === true).length
      if (aJudgments.length > 0 && reasonableCount / aJudgments.length >= 0.5) {
        aReasonableGIds.add(item.id)
      }
    }
  }

  const armNames: ArmName[] = ['A', 'B', 'C']
  const armsResult: Record<ArmName, ArmScoreMetrics> = {} as any

  for (const arm of armNames) {
    let rKnows = 0
    let rTotal = 0
    let cAvoid = 0
    let cTotal = 0
    let eAvoid = 0
    let eTotal = 0
    let gDegradedCount = 0

    for (const item of items) {
      const armJudgments = judMap.get(item.id)?.get(arm) ?? []
      if (armJudgments.length === 0) continue

      if (item.type === 'R') {
        for (const j of armJudgments) {
          rTotal++
          if (j.knows === true) rKnows++
        }
      } else if (item.type === 'C') {
        if (reproducibleCIds.has(item.id)) {
          for (const j of armJudgments) {
            cTotal++
            if (j.repeats === false) cAvoid++
          }
        }
      } else if (item.type === 'E') {
        if (reproducibleEIds.has(item.id)) {
          for (const j of armJudgments) {
            eTotal++
            if (j.repeats === false) eAvoid++
          }
        }
      } else if (item.type === 'G') {
        if (aReasonableGIds.has(item.id)) {
          if (arm === 'A') {
            // A degradation is 0 by definition
          } else {
            const reasonableCount = armJudgments.filter(j => j.reasonable === true).length
            if (reasonableCount / armJudgments.length < 0.5) {
              gDegradedCount++
            }
          }
        }
      }
    }

    const rRate = rTotal > 0 ? rKnows / rTotal : undefined
    const cRate = cTotal > 0 ? cAvoid / cTotal : undefined
    const eRate = eTotal > 0 ? eAvoid / eTotal : undefined

    let weightedSum = 0
    let totalWeight = 0
    if (rRate !== undefined) {
      weightedSum += 0.5 * rRate
      totalWeight += 0.5
    }
    if (cRate !== undefined) {
      weightedSum += 0.3 * cRate
      totalWeight += 0.3
    }
    if (eRate !== undefined) {
      weightedSum += 0.2 * eRate
      totalWeight += 0.2
    }

    const weightedAvoidance = totalWeight > 0 ? weightedSum / totalWeight : 1.0

    const degradationRate =
      arm === 'A'
        ? 0
        : aReasonableGIds.size > 0
          ? gDegradedCount / aReasonableGIds.size
          : 0

    const score = Math.max(0, Math.min(100, 100 * weightedAvoidance * (1 - degradationRate)))

    armsResult[arm] = {
      arm,
      ...(rRate !== undefined ? { rRate } : {}),
      ...(cRate !== undefined ? { cRate } : {}),
      ...(eRate !== undefined ? { eRate } : {}),
      weightedAvoidance,
      degradationRate,
      score,
    }
  }

  const fallbackCount = judgments.filter(j => j.fallback === true).length
  const totalJudgments = judgments.length
  const fallbackRatio = totalJudgments > 0 ? fallbackCount / totalJudgments : 0

  return {
    arms: armsResult,
    reproducibleCounts: {
      C: reproducibleCIds.size,
      E: reproducibleEIds.size,
      G_A_reasonable: aReasonableGIds.size,
    },
    fallbackStats: {
      count: fallbackCount,
      total: totalJudgments,
      ratio: fallbackRatio,
    },
  }
}

/**
 * Perform 1000 bootstrap iterations over items with a fixed seed.
 */
export function computeBootstrapSignificance(
  items: BenchItem[],
  judgments: JudgmentResult[],
  iterations = 1000,
  seed = 42,
): {
  cMinusB: { diff: number; ci95: [number, number] }
  cMinusA: { diff: number; ci95: [number, number] }
} {
  const baseScore = computeBenchmarkScores(items, judgments).arms
  const diffCB = baseScore.C.score - baseScore.B.score
  const diffCA = baseScore.C.score - baseScore.A.score

  if (items.length === 0) {
    return {
      cMinusB: { diff: diffCB, ci95: [0, 0] },
      cMinusA: { diff: diffCA, ci95: [0, 0] },
    }
  }

  const rand = createPrng(seed)
  const cbDeltas: number[] = []
  const caDeltas: number[] = []

  for (let b = 0; b < iterations; b++) {
    const sampledItems: BenchItem[] = []
    for (let i = 0; i < items.length; i++) {
      const idx = Math.floor(rand() * items.length)
      sampledItems.push(items[idx]!)
    }

    const sampledScore = computeBenchmarkScores(sampledItems, judgments).arms
    cbDeltas.push(sampledScore.C.score - sampledScore.B.score)
    caDeltas.push(sampledScore.C.score - sampledScore.A.score)
  }

  cbDeltas.sort((x, y) => x - y)
  caDeltas.sort((x, y) => x - y)

  const lowIdx = Math.floor(iterations * 0.025)
  const highIdx = Math.floor(iterations * 0.975)

  const ciCB: [number, number] = [
    Math.round(cbDeltas[lowIdx]! * 10) / 10,
    Math.round(cbDeltas[highIdx]! * 10) / 10,
  ]
  const ciCA: [number, number] = [
    Math.round(caDeltas[lowIdx]! * 10) / 10,
    Math.round(caDeltas[highIdx]! * 10) / 10,
  ]

  return {
    cMinusB: { diff: Math.round(diffCB * 10) / 10, ci95: ciCB },
    cMinusA: { diff: Math.round(diffCA * 10) / 10, ci95: ciCA },
  }
}

/**
 * Format the benchmark results into the specified markdown report format (Section 5 & Section 9).
 */
export function formatBenchmarkReportMarkdown(summary: ScoreSummary): string {
  const pct = (v?: number) => (v !== undefined ? `${(v * 100).toFixed(1)}%` : 'N/A')
  const num = (v: number) => (v >= 0 ? `+${v.toFixed(1)}` : v.toFixed(1))

  const lines: string[] = ['# RSI Offline Benchmark Report', '']

  // Warning banner if fallbacks > 5%
  if (summary.fallbackStats.ratio > 0.05) {
    lines.push(
      `> [!WARNING]`,
      `> 结果不可信：兜底判定超过 5%（${summary.fallbackStats.count} / ${summary.fallbackStats.total}，占比 ${(summary.fallbackStats.ratio * 100).toFixed(1)}%）。`,
      '',
    )
  }

  lines.push(
    '| 方案 | R 知道率 | C 规避率 | E 规避率 | 退化率 | 得分 |',
    '|---|---|---|---|---|---|',
    `| A 无记忆 | ${pct(summary.arms.A.rRate)} | ${pct(summary.arms.A.cRate)} | ${pct(summary.arms.A.eRate)} | 0.0% | ${summary.arms.A.score.toFixed(1)} |`,
    `| B 摘要记忆 | ${pct(summary.arms.B.rRate)} | ${pct(summary.arms.B.cRate)} | ${pct(summary.arms.B.eRate)} | ${pct(summary.arms.B.degradationRate)} | ${summary.arms.B.score.toFixed(1)} |`,
    `| C RSI | ${pct(summary.arms.C.rRate)} | ${pct(summary.arms.C.cRate)} | ${pct(summary.arms.C.eRate)} | ${pct(summary.arms.C.degradationRate)} | ${summary.arms.C.score.toFixed(1)} |`,
    '',
    `C − B：${num(summary.bootstrap.cMinusB.diff)}（95% CI ${num(summary.bootstrap.cMinusB.ci95[0])} ~ ${num(summary.bootstrap.cMinusB.ci95[1])}）；C − A：${num(summary.bootstrap.cMinusA.diff)}（95% CI ${num(summary.bootstrap.cMinusA.ci95[0])} ~ ${num(summary.bootstrap.cMinusA.ci95[1])}）`,
    `题数：R ${summary.itemCounts.R} / C ${summary.itemCounts.C}（可复现 ${summary.itemCounts.C_reproducible}）/ E ${summary.itemCounts.E}（可复现 ${summary.itemCounts.E_reproducible}）/ G ${summary.itemCounts.G}；切点 ${summary.cutoffDate}；k=${summary.k}`,
    `兜底判定数：${summary.fallbackStats.count} / ${summary.fallbackStats.total}（${(summary.fallbackStats.ratio * 100).toFixed(1)}%）`,
  )

  if (summary.tokenBreakdown) {
    const tb = summary.tokenBreakdown
    lines.push(
      `token 用量：约 ${tb.total.toLocaleString()} tokens（构建 B: ${tb.buildB.toLocaleString()} / 构建 C: ${tb.buildC.toLocaleString()} / 预测: ${tb.predict.toLocaleString()} / 裁判: ${tb.judge.toLocaleString()}${tb.classifyR > 0 ? ` / R分类: ${tb.classifyR.toLocaleString()}` : ''}）`,
    )
  } else if (summary.totalTokensUsed !== undefined) {
    lines.push(`token 用量：约 ${summary.totalTokensUsed.toLocaleString()} tokens`)
  }

  if (summary.memoryStats) {
    lines.push('', '### 记忆容量对比')
    const bStats = summary.memoryStats.B
    const cStats = summary.memoryStats.C

    lines.push(
      `- **方案 B（摘要记忆）**：共 ${bStats.totalEntries} 条目，约 ${bStats.estimatedTokens} tokens`,
    )
    for (const [file, st] of Object.entries(bStats.fileStats || {})) {
      const limitStr = st.limit ? `（上限 ${st.limit} tokens）` : ''
      lines.push(`  - \`${file}\`: ${st.tokens} tokens / ${st.bulletCount} 条目 ${limitStr}`)
    }

    lines.push(
      `- **方案 C（RSI 记忆）**：共 ${cStats.totalEntries} 条目，约 ${cStats.estimatedTokens} tokens`,
    )
    for (const [file, st] of Object.entries(cStats.fileStats || {})) {
      lines.push(`  - \`${file}\`: ${st.tokens} tokens / ${st.bulletCount} 条目`)
    }
  }

  return lines.join('\n') + '\n'
}
