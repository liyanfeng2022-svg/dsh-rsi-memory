/**
 * Memory & Cold-Skill ROI Quantification and Zombie Pruning (v0.4.0 P1).
 *
 * Prevents long-running memory bloat ("append-only rot") while recording paper-grade empirical
 * ROI metrics across longitudinal sessions:
 * - Tracks cold-tier `rsi-*` skill invocations (`SessionSummary.invokedRsiSkills`), hot-tier
 *   always-on prompt token cost, and empirical friction recurrence delta.
 * - Automatically archives cold-tier `skills/rsi-<name>/SKILL.md` skills that remain unused (`0` hits)
 *   across `>= ZOMBIE_SKILL_MIN_SESSIONS` (default 50) interactive sessions in their scope after
 *   adoption, moving them to `<rsiDir>/archive/skills/<scopeOrProject>/<skillName>/` so they stop
 *   occupying catalog tokens while preserving full Git history and archived Markdown.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { estimateMarkdownTokens } from '../commands/remember.ts'
import { commitRsiChange, touchSkillsVersion, withRsiLock } from '../loader/rsi-repo.ts'
import { activeAdoptions, appendAdoptionEvent, type AdoptionRecord } from './adoption.ts'
import { resolvePatchTargetFilePath } from './probe-l0.ts'
import { computeRecurrenceReport } from './report.ts'
import type { SessionSummary } from './session-ledger.ts'

export const ZOMBIE_SKILL_MIN_SESSIONS = 50
/** Catalog header cost (~25 tokens for name + description) of an uninvoked cold-tier skill. */
export const COLD_SKILL_CATALOG_TOKEN_COST = 25

export interface MemoryRoiEntry {
  patchId: string
  scope: 'user' | 'invariant' | 'domain'
  projectKey: string | null
  target: string
  tier: 'hot' | 'cold_skill' | 'tool_guidance'
  skillName?: string
  sessionsAfterAdoption: number
  skillHitSessions: number
  frictionDeltaRate: number
  alwaysOnTokenCost: number
  roiScore: number
  isZombieSkill: boolean
}

export interface MemoryRoiReport {
  entries: MemoryRoiEntry[]
  activeSkillCount: number
  archivedSkillCount: number
  totalSkillHitSessions: number
  estimatedSavedAlwaysOnTokens: number
}

function extractSkillNameFromTarget(target: string): string | undefined {
  const m = /^skills\/(rsi-[a-z0-9_-]+)\/SKILL\.md$/i.exec(target)
  return m?.[1]?.toLowerCase()
}

function countDirectorySkills(dir: string): number {
  if (!fs.existsSync(dir)) return 0
  let count = 0
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'SKILL.md'))) {
        count++
      }
    }
  } catch {
    return 0
  }
  return count
}

export function countAllRsiSkills(rsiDir: string): {
  invariantSkills: number
  projectSkills: number
  archivedSkills: number
} {
  const invariantSkills = countDirectorySkills(path.join(rsiDir, 'invariant', 'skills'))
  let projectSkills = 0
  const projectsDir = path.join(rsiDir, 'projects')
  if (fs.existsSync(projectsDir)) {
    try {
      for (const proj of fs.readdirSync(projectsDir, { withFileTypes: true })) {
        if (proj.isDirectory()) {
          projectSkills += countDirectorySkills(path.join(projectsDir, proj.name, 'skills'))
        }
      }
    } catch {
      // ignore
    }
  }

  let archivedSkills = 0
  const archiveRoot = path.join(rsiDir, 'archive', 'skills')
  if (fs.existsSync(archiveRoot)) {
    try {
      for (const bucket of fs.readdirSync(archiveRoot, { withFileTypes: true })) {
        if (bucket.isDirectory()) {
          archivedSkills += countDirectorySkills(path.join(archiveRoot, bucket.name))
        }
      }
    } catch {
      // ignore
    }
  }

  return { invariantSkills, projectSkills, archivedSkills }
}

/**
 * Compute per-entry ROI across active adoptions and longitudinal session summaries.
 */
export function computeMemoryRoiReport(
  rsiDir: string,
  sessions: readonly SessionSummary[],
  options: { zombieSkillMinSessions?: number; now?: Date } = {},
): MemoryRoiReport {
  const zombieMin = options.zombieSkillMinSessions ?? ZOMBIE_SKILL_MIN_SESSIONS
  const now = options.now ?? new Date()
  const adoptions = activeAdoptions(rsiDir)
  const recReport =
    adoptions.length > 0 && sessions.length > 0 ? computeRecurrenceReport(adoptions, sessions, now) : null
  const recByPatch = new Map(recReport?.entries.map(e => [e.adoption.patchId, e]) ?? [])

  const interactiveSessions = sessions.filter(s => s.interactive !== false)
  let estimatedSavedAlwaysOnTokens = 0

  const entries: MemoryRoiEntry[] = adoptions.map((a: AdoptionRecord) => {
    const adoptedMs = Date.parse(a.adoptedAt)
    const scopedAfter = interactiveSessions.filter(s => {
      if (Number.isFinite(adoptedMs) && s.createdAt <= adoptedMs) return false
      if (a.scope === 'domain' && a.projectKey) return s.projectKey === a.projectKey
      return true
    })

    const skillName = extractSkillNameFromTarget(a.target)
    const tier: MemoryRoiEntry['tier'] = skillName
      ? 'cold_skill'
      : a.target === '2_tool_guidance.json'
        ? 'tool_guidance'
        : 'hot'

    const skillHitSessions = skillName
      ? scopedAfter.filter(s => (s.invokedRsiSkills ?? []).includes(skillName)).length
      : 0

    const rec = recByPatch.get(a.patchId)
    const beforeRate =
      rec && rec.before.sessions > 0 ? rec.before.affectedSessions / rec.before.sessions : 0
    const afterRate =
      rec && rec.after.sessions > 0 ? rec.after.affectedSessions / rec.after.sessions : 0
    const frictionDeltaRate = beforeRate - afterRate

    const fullTokens = estimateMarkdownTokens(a.content ?? a.contentPreview)
    const alwaysOnTokenCost =
      tier === 'cold_skill' ? COLD_SKILL_CATALOG_TOKEN_COST : Math.max(1, fullTokens)

    if (tier === 'cold_skill' && fullTokens > COLD_SKILL_CATALOG_TOKEN_COST) {
      estimatedSavedAlwaysOnTokens += fullTokens - COLD_SKILL_CATALOG_TOKEN_COST
    }

    const benefit = Math.max(0, frictionDeltaRate) * 100 + skillHitSessions * 4
    const roiScore = Number((benefit / (alwaysOnTokenCost + 10)).toFixed(4))
    const isZombieSkill =
      tier === 'cold_skill' && scopedAfter.length >= zombieMin && skillHitSessions === 0

    return {
      patchId: a.patchId,
      scope: a.scope,
      projectKey: a.projectKey,
      target: a.target,
      tier,
      ...(skillName ? { skillName } : {}),
      sessionsAfterAdoption: scopedAfter.length,
      skillHitSessions,
      frictionDeltaRate: Number(frictionDeltaRate.toFixed(4)),
      alwaysOnTokenCost,
      roiScore,
      isZombieSkill,
    }
  })

  const skillCounts = countAllRsiSkills(rsiDir)
  const totalSkillHitSessions = interactiveSessions.filter(
    s => (s.invokedRsiSkills?.length ?? 0) > 0,
  ).length

  return {
    entries,
    activeSkillCount: skillCounts.invariantSkills + skillCounts.projectSkills,
    archivedSkillCount: skillCounts.archivedSkills,
    totalSkillHitSessions,
    estimatedSavedAlwaysOnTokens,
  }
}

/**
 * Automatically archive cold-tier `rsi-*` skills that had `0` invocations over
 * `>= zombieSkillMinSessions` (default 50) subsequent interactive sessions in their scope.
 */
export async function pruneLowRoiSkills(
  rsiDir: string,
  sessions: readonly SessionSummary[],
  options: { zombieSkillMinSessions?: number; now?: Date } = {},
): Promise<{ archivedSkills: string[] }> {
  const now = options.now ?? new Date()
  const report = computeMemoryRoiReport(rsiDir, sessions, options)
  const zombies = report.entries.filter(e => e.isZombieSkill && e.skillName)
  if (zombies.length === 0) return { archivedSkills: [] }

  const archivedSkills: string[] = []
  await withRsiLock(rsiDir, () => {
    const commitPaths: string[] = []
    for (const z of zombies) {
      const srcFile = resolvePatchTargetFilePath(
        rsiDir,
        { scope: z.scope, target: z.target },
        z.projectKey,
      )
      if (!srcFile || !fs.existsSync(srcFile)) continue
      const srcDir = path.dirname(srcFile)
      const bucket = z.scope === 'domain' && z.projectKey ? z.projectKey : 'invariant'
      const destDir = path.join(rsiDir, 'archive', 'skills', bucket, z.skillName!)
      fs.mkdirSync(path.dirname(destDir), { recursive: true })
      fs.rmSync(destDir, { recursive: true, force: true })
      fs.cpSync(srcDir, destDir, { recursive: true })
      fs.rmSync(srcDir, { recursive: true, force: true })

      const ledgerPath = appendAdoptionEvent(rsiDir, {
        event: 'archived_low_roi',
        patchId: z.patchId,
        at: now.toISOString(),
        reason: `连续 ${z.sessionsAfterAdoption} 个会话 0 次调用，自动归档至 archive/skills/${bucket}/${z.skillName}`,
      })
      commitPaths.push(srcFile, path.join(destDir, 'SKILL.md'), ledgerPath)
      archivedSkills.push(z.skillName!)
    }
    if (archivedSkills.length > 0) {
      touchSkillsVersion(rsiDir)
      commitRsiChange(
        rsiDir,
        commitPaths,
        `chore(rsi): archive ${archivedSkills.length} unused low-ROI skill${archivedSkills.length === 1 ? '' : 's'} (${archivedSkills.join(', ')})`,
      )
    }
  })

  return { archivedSkills }
}
