/**
 * Friction Episode Clustering (Stage 2.2).
 *
 * Groups `FrictionEpisode[]` into deduplicated clusters BEFORE calling Proposer so that
 * repeated occurrences of the same root friction (e.g. 45 `edit_unread` episodes across sessions)
 * produce at most ONE patch proposal per cluster.
 *
 * Design rules:
 * - Only `high` and `medium` severity episodes enter evolution (`low` is recorded only, Section 5.6 #3).
 * - Cluster key = `scopeKey + signalType + normalizedToolName + normalizedErrorFeature`.
 * - Scope grouping:
 *   - Universal habit signals (`edit_unread`, `edit_stale_read`, `edit_multi_match`, `edit_no_match`,
 *     `repeat_tool_reminder`, and `user_correction` with `preferenceCandidateKind === 'user_preference'`)
 *     merge across projects (`scope: 'invariant'` or `'user'`, `projectKey: null`).
 *   - Project-specific signals (`command_retry_chain`, `user_revert`, and `user_correction` without
 *     cross-project preference flag) group by `episode.projectKey` (`scope: 'domain'`).
 * - Representative selection:
 *   - Selects 3 to 5 representative episodes per cluster (prioritizing resolved episodes with
 *     `agent_retry` or `user_intervention` and diverse projects/sessions), while keeping total
 *     count and all `episodeIds` for evidence tracking.
 */

import { createHash } from 'node:crypto'
import { extractBashCommandIntent } from '../extractor/noise-filter.ts'
import { statementTopicFeature } from '../extractor/statements.ts'
import type { FrictionEpisode, FrictionSignalType } from '../types.ts'

export type ClusterScope = 'invariant' | 'domain' | 'user'

export interface EpisodeCluster {
  /** Deterministic cluster identifier, e.g. `inv-edit_unread-fs_not_observed-a1b2c3` */
  clusterId: string
  /** Full raw key used for grouping */
  clusterKey: string
  scope: ClusterScope
  /** Present when `scope === 'domain'` */
  projectKey: string | null
  signalType: FrictionSignalType
  toolName: string
  normalizedFeature: string
  severity: 'high' | 'medium'
  probeable: boolean
  /** Total number of matching episodes in this cluster */
  totalCount: number
  /** Up to `maxRepresentatives` (default 5) representative episodes passed to Proposer */
  representatives: FrictionEpisode[]
  /** All episode IDs belonging to this cluster */
  allEpisodeIds: string[]
  /** Distinct session IDs involved */
  sessionIds: string[]
}

export interface ClusterOptions {
  /** Maximum representative episodes per cluster (default: 5, minimum 3 when available) */
  maxRepresentatives?: number
  /** Include `low` severity episodes? Default: false (Section 5.6 #3: low only recorded, not evolved) */
  includeLowSeverity?: boolean
}

const UNIVERSAL_HABIT_SIGNALS = new Set<FrictionSignalType>([
  'edit_unread',
  'edit_stale_read',
  'edit_multi_match',
  'edit_no_match',
  'repeat_tool_reminder',
])

function normalizeToolFamily(signalType: FrictionSignalType, toolName: string): string {
  if (
    signalType === 'edit_unread' ||
    signalType === 'edit_stale_read' ||
    signalType === 'edit_multi_match' ||
    signalType === 'edit_no_match'
  ) {
    // Unify edit / write / str_replace_editor for filesystem read-before-edit habits
    if (toolName === 'edit' || toolName === 'write' || toolName === 'str_replace_editor') {
      return 'fs_modify'
    }
  }
  return toolName || 'unknown'
}

/**
 * Compute a normalized error feature string so episodes of the same underlying issue
 * merge into a single cluster.
 */
export function computeNormalizedErrorFeature(ep: FrictionEpisode): string {
  switch (ep.signalType) {
    case 'edit_unread':
      return 'file_not_read_before_modify'

    case 'edit_stale_read': {
      const reason = ep.meta?.staleReason ?? 'changed_since_read'
      if (reason === 'file_no_longer_exists') return 'file_no_longer_exists'
      return ep.meta?.hasInterveningModification
        ? 'changed_since_read_with_intervening_mod'
        : 'changed_since_read_external'
    }

    case 'edit_multi_match':
      return 'old_string_ambiguous_multi_match'

    case 'edit_no_match':
      return 'old_string_not_found'

    case 'repeat_tool_reminder':
      return `repeat_tool_loop:${ep.failedAction.toolName}`

    case 'command_retry_chain': {
      const cmd =
        typeof (ep.failedAction.args as any)?.command === 'string'
          ? (ep.failedAction.args as any).command
          : ''
      const intent = extractBashCommandIntent(cmd)
      const base = intent.baseCommand || 'bash'
      const exit = ep.failedAction.exitCode ?? 'err'
      return `cmd:${base}:exit_${exit}`
    }

    case 'user_correction': {
      if (ep.meta?.preferenceCandidateKind === 'user_preference') {
        const fb = (ep.failedAction.userFeedback ?? '').trim()
        if (/计划|方案|同意|确认|\b(?:plan|proposal|approve|confirm)/i.test(fb)) return 'user_pref:plan_before_execute'
        if (/中文|语言|english|chinese|language/i.test(fb)) return 'user_pref:language_style'
        if (/不要开始|先回答|只回答|\b(?:just answer|answer first|only answer)\b/i.test(fb)) return 'user_pref:answer_before_coding'
        return 'user_pref:general_workflow'
      }
      // Project-level user corrections: group by project + rough topic so each project gets consolidated domain facts
      const fb = (ep.failedAction.userFeedback ?? '').trim()
      if (/团队|team|subagent|子代理|agent/i.test(fb)) return 'domain_correction:agent_team_workflow'
      if (/docker|ecs|服务器|部署|端口|ssh|\b(?:server|deploy|deployment|port|host)\b/i.test(fb)) return 'domain_correction:infra_deployment'
      return 'domain_correction:project_requirement'
    }

    case 'user_revert':
      return 'workspace_user_revert'

    case 'user_interrupt':
      return 'turn_interrupted'

    case 'negative_rating':
      return 'negative_feedback'

    // All repeats within one scope form one cluster: one proposal turns a repeated requirement
    // list into one memory entry instead of one model call per clause.
    case 'user_repeat':
      return 'repeated_statements'
    case 'user_statement':
      return statementTopicFeature(ep)
    case 'env_access_discovery':
      return ep.meta?.discoveryCategory ?? 'env_access_map'
    case 'stale_memory_recovery': {
      const target = ep.meta?.staleMemoryTarget ?? '1_declarative_memory.md'
      const lineHash = createHash('sha256')
        .update((ep.meta?.staleMemoryEntry ?? '').trim())
        .digest('hex')
        .slice(0, 8)
      return `stale_memory:${target}:${lineHash}`
    }
  }
}

export function determineEpisodeClusterScope(ep: FrictionEpisode): {
  scope: ClusterScope
  scopeKey: string
  projectKey: string | null
} {
  if (ep.signalType === 'user_correction' && ep.meta?.preferenceCandidateKind === 'user_preference') {
    return { scope: 'user', scopeKey: 'user', projectKey: null }
  }
  // Something the user repeats in several projects, or says outside any project, is about them.
  if ((ep.signalType === 'user_repeat' && ep.meta?.crossProject) || ((ep.signalType === 'user_repeat' || ep.signalType === 'user_statement') && !ep.projectKey)) {
    return { scope: 'user', scopeKey: 'user', projectKey: null }
  }
  if (UNIVERSAL_HABIT_SIGNALS.has(ep.signalType)) {
    return { scope: 'invariant', scopeKey: 'invariant', projectKey: null }
  }
  if (ep.projectKey) {
    return { scope: 'domain', scopeKey: `domain:${ep.projectKey}`, projectKey: ep.projectKey }
  }
  return { scope: 'invariant', scopeKey: 'invariant', projectKey: null }
}

const MAX_REPEAT_REPRESENTATIVES = 15

/** One episode per distinct repeated statement, most-repeated first. */
export function selectDistinctStatements(episodes: readonly FrictionEpisode[], max: number): FrictionEpisode[] {
  const byTopic = new Map<string, FrictionEpisode>()
  for (const ep of episodes) {
    const topic = statementTopicFeature(ep)
    const cur = byTopic.get(topic)
    if (!cur || (ep.meta?.repeatSessions ?? 0) > (cur.meta?.repeatSessions ?? 0)) byTopic.set(topic, ep)
  }
  return [...byTopic.values()].sort((a, b) => (b.meta?.repeatSessions ?? 0) - (a.meta?.repeatSessions ?? 0)).slice(0, max)
}

/**
 * Pick up to `maxRepresentatives` (default 5) representative episodes from a cluster:
 * 1. Prefer episodes that have a successful resolution (`agent_retry` or `user_intervention`).
 * 2. Prefer diversity across `projectKey` and `sessionId`.
 */
export function selectRepresentativeEpisodes(
  episodes: readonly FrictionEpisode[],
  maxRepresentatives: number = 5,
): FrictionEpisode[] {
  if (episodes.length <= maxRepresentatives) {
    return [...episodes]
  }

  const scored = episodes.map((ep, idx) => {
    let score = 0
    if (ep.resolutionAction?.resolvedBy === 'agent_retry') score += 20
    else if (ep.resolutionAction?.resolvedBy === 'user_intervention') score += 15
    if (ep.probeable) score += 5
    return { ep, idx, score }
  })

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx)

  const selected: FrictionEpisode[] = []
  const usedIds = new Set<string>()
  const seenSessions = new Set<string>()
  const seenProjects = new Set<string>()

  // Pass 1: maximize project diversity
  for (const item of scored) {
    if (selected.length >= maxRepresentatives) break
    const proj = item.ep.projectKey ?? '__null__'
    if (!seenProjects.has(proj)) {
      seenProjects.add(proj)
      seenSessions.add(item.ep.sessionId)
      usedIds.add(item.ep.episodeId)
      selected.push(item.ep)
    }
  }

  // Pass 2: maximize session diversity
  for (const item of scored) {
    if (selected.length >= maxRepresentatives) break
    if (usedIds.has(item.ep.episodeId)) continue
    if (!seenSessions.has(item.ep.sessionId)) {
      seenSessions.add(item.ep.sessionId)
      usedIds.add(item.ep.episodeId)
      selected.push(item.ep)
    }
  }

  // Pass 3: fill up to maxRepresentatives in score order
  for (const item of scored) {
    if (selected.length >= maxRepresentatives) break
    if (usedIds.has(item.ep.episodeId)) continue
    usedIds.add(item.ep.episodeId)
    selected.push(item.ep)
  }

  return selected
}

/**
 * Tool-agnostic topic of a cluster key (`scopeKey|signal|tool|feature` → `scopeKey|signal|feature`).
 * Clusters that differ only by the last tool called share a topic, which is what recurrence
 * after an adopted patch is measured against.
 */
export function topicKeyOfClusterKey(clusterKey: string): string {
  const [scopeKey, signal, , feature] = clusterKey.split('|')
  return `${scopeKey}|${signal}|${feature}`
}

export function episodeTopicKey(ep: FrictionEpisode): string {
  const { scopeKey } = determineEpisodeClusterScope(ep)
  return `${scopeKey}|${ep.signalType}|${computeNormalizedErrorFeature(ep)}`
}

/**
 * Cluster an array of `FrictionEpisode`s into `EpisodeCluster[]`, sorted by
 * severity (`high` before `medium`) and then by `totalCount` descending.
 */
export function clusterFrictionEpisodes(
  episodes: readonly FrictionEpisode[],
  options: ClusterOptions = {},
): EpisodeCluster[] {
  const maxReps = options.maxRepresentatives ?? 5
  const includeLow = options.includeLowSeverity ?? false

  const groups = new Map<
    string,
    {
      scope: ClusterScope
      projectKey: string | null
      signalType: FrictionSignalType
      toolName: string
      normalizedFeature: string
      episodes: FrictionEpisode[]
    }
  >()

  for (const ep of episodes) {
    if (!includeLow && ep.severity === 'low') continue

    const { scope, scopeKey, projectKey } = determineEpisodeClusterScope(ep)
    const toolName = normalizeToolFamily(ep.signalType, ep.failedAction.toolName)
    const normalizedFeature = computeNormalizedErrorFeature(ep)
    const clusterKey = `${scopeKey}|${ep.signalType}|${toolName}|${normalizedFeature}`

    const existing = groups.get(clusterKey)
    if (existing) {
      existing.episodes.push(ep)
    } else {
      groups.set(clusterKey, {
        scope,
        projectKey,
        signalType: ep.signalType,
        toolName,
        normalizedFeature,
        episodes: [ep],
      })
    }
  }

  const clusters: EpisodeCluster[] = []
  for (const [clusterKey, group] of groups.entries()) {
    const hash = createHash('sha256').update(clusterKey).digest('hex').slice(0, 8)
    const prefix = group.scope === 'domain' && group.projectKey ? group.projectKey : group.scope
    const clusterId = `${prefix}-${group.signalType}-${hash}`

    const hasHigh = group.episodes.some(e => e.severity === 'high')
    const severity: 'high' | 'medium' = hasHigh ? 'high' : 'medium'
    const probeable = group.episodes.some(e => e.probeable)
    const representatives =
      group.signalType === 'user_repeat'
        ? selectDistinctStatements(group.episodes, MAX_REPEAT_REPRESENTATIVES)
        : selectRepresentativeEpisodes(group.episodes, maxReps)
    const allEpisodeIds = group.episodes.map(e => e.episodeId)
    const sessionIds = [...new Set(group.episodes.map(e => e.sessionId))]

    clusters.push({
      clusterId,
      clusterKey,
      scope: group.scope,
      projectKey: group.projectKey,
      signalType: group.signalType,
      toolName: group.toolName,
      normalizedFeature: group.normalizedFeature,
      severity,
      probeable,
      totalCount: group.episodes.length,
      representatives,
      allEpisodeIds,
      sessionIds,
    })
  }

  clusters.sort((a, b) => {
    const sevA = a.severity === 'high' ? 2 : 1
    const sevB = b.severity === 'high' ? 2 : 1
    if (sevA !== sevB) return sevB - sevA
    if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount
    return a.clusterId.localeCompare(b.clusterId)
  })

  return clusters
}
