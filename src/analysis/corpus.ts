/**
 * Stage 0 Corpus Partitioning (Section 7 Stage 0 Task 4, P0 #5):
 * - Groups sessions into connected trees by root `parentSession` so a parent session and all its
 *   seeded child/subagent sessions are NEVER split across Dev and Test (preventing inherited history leakage).
 * - Stratified 70% Dev / 30% Test split by `projectKey` at the root-tree level.
 * - Extracts the Regression Snapshot Pool EXCLUSIVELY from `devSessions` (0 snapshots from `testSessions`).
 * - Stores ONLY `{ sessionId, snapshotSeq, projectKey, ... }` indices (never copies full conversation text).
 */

import { createHash } from 'node:crypto'
import { extractFilePathArg } from '../extractor/signals.ts'
import { resolveProjectKey } from '../loader/project-key.ts'
import type { ParsedSessionV4 } from '../sessions/reader.ts'
import type { FrictionEpisode } from '../types.ts'

export interface SessionSplitEntry {
  sessionId: string
  rootSessionId: string
  projectKey: string | null
  cwd: string
  createdAt: number
  episodeCount: number
  probeableEpisodeCount: number
}

export interface RegressionSnapshotIndex {
  sessionId: string
  projectKey: string | null
  /** Event sequence right before a normal, error-free tool call */
  snapshotSeq: number
  turn: number
  /** The expected normal tool call at snapshotSeq */
  expectedToolName: string
  /**
   * Category of regression snapshot:
   * - 'read_then_edit': file was just read, next action is a normal `edit` on the same file
   *   (used by Section 5.5 to verify that `edit_unread` / `edit_stale_read` patches do NOT
   *   degrade into "re-read before every edit")
   * - 'general_clean_tool': a normal clean tool call in a friction-free turn
   */
  category: 'read_then_edit' | 'general_clean_tool'
}

export interface CorpusSplitResult {
  generatedAt: string
  devSessions: SessionSplitEntry[]
  testSessions: SessionSplitEntry[]
  regressionPool: RegressionSnapshotIndex[]
}

function deterministicSortKey(id: string): string {
  return createHash('sha256').update(id).digest('hex')
}

/**
 * Resolve the root ancestor `sessionId` by walking `header.parentSession` links.
 */
function findRootSessionId(
  sessionId: string,
  parentById: Map<string, string | undefined>,
): string {
  let curr = sessionId
  const visited = new Set<string>([curr])
  while (true) {
    const parent = parentById.get(curr)
    if (!parent || visited.has(parent)) break
    visited.add(parent)
    curr = parent
  }
  return curr
}

export function buildCorpusSplit(
  sessions: ParsedSessionV4[],
  episodes: FrictionEpisode[],
): CorpusSplitResult {
  const episodesBySession = new Map<string, FrictionEpisode[]>()
  for (const ep of episodes) {
    const list = episodesBySession.get(ep.sessionId) ?? []
    list.push(ep)
    episodesBySession.set(ep.sessionId, list)
  }

  const parentById = new Map<string, string | undefined>()
  for (const s of sessions) {
    parentById.set(s.header.id, s.header.parentSession)
  }

  // Group sessions into root-session trees so parent + child are always kept in the same split
  const treesById = new Map<string, {
    rootSessionId: string
    projectGroupKey: string
    entries: SessionSplitEntry[]
  }>()

  for (const s of sessions) {
    const pk = resolveProjectKey(s.header.cwd)?.key ?? null
    const rootId = findRootSessionId(s.header.id, parentById)
    const sessEps = episodesBySession.get(s.header.id) ?? []
    const entry: SessionSplitEntry = {
      sessionId: s.header.id,
      rootSessionId: rootId,
      projectKey: pk,
      cwd: s.header.cwd,
      createdAt: s.header.createdAt,
      episodeCount: sessEps.length,
      probeableEpisodeCount: sessEps.filter(e => e.probeable).length,
    }

    const existingTree = treesById.get(rootId)
    if (existingTree) {
      existingTree.entries.push(entry)
    } else {
      treesById.set(rootId, {
        rootSessionId: rootId,
        projectGroupKey: pk ?? '__home_or_root__',
        entries: [entry],
      })
    }
  }

  // Group root trees by projectGroupKey for stratified 7:3 split
  const treesByProject = new Map<string, Array<{ rootSessionId: string; entries: SessionSplitEntry[] }>>()
  for (const tree of treesById.values()) {
    // Use the root session's projectKey if available among entries
    const rootEntry = tree.entries.find(e => e.sessionId === tree.rootSessionId) ?? tree.entries[0]!
    const groupKey = rootEntry.projectKey ?? '__home_or_root__'
    const list = treesByProject.get(groupKey) ?? []
    list.push({ rootSessionId: tree.rootSessionId, entries: tree.entries })
    treesByProject.set(groupKey, list)
  }

  const devSessions: SessionSplitEntry[] = []
  const testSessions: SessionSplitEntry[] = []

  for (const [, treeList] of [...treesByProject.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sortedTrees = [...treeList].sort((a, b) =>
      deterministicSortKey(a.rootSessionId).localeCompare(deterministicSortKey(b.rootSessionId)),
    )
    if (sortedTrees.length === 1) {
      devSessions.push(...sortedTrees[0]!.entries)
      continue
    }

    const totalSessionsInProj = sortedTrees.reduce((sum, t) => sum + t.entries.length, 0)
    const targetDevCount = Math.max(1, Math.round(totalSessionsInProj * 0.7))
    let currentDevCount = 0

    for (let i = 0; i < sortedTrees.length; i++) {
      const tree = sortedTrees[i]!
      // Ensure at least the last tree goes to testSessions when sortedTrees.length >= 2
      if (i < sortedTrees.length - 1 && currentDevCount < targetDevCount) {
        devSessions.push(...tree.entries)
        currentDevCount += tree.entries.length
      } else {
        testSessions.push(...tree.entries)
      }
    }
  }

  const devSessionIds = new Set(devSessions.map(d => d.sessionId))

  // Build Regression Snapshot Pool EXCLUSIVELY from devSessions (P0 #5: zero test set leakage)
  const regressionPool: RegressionSnapshotIndex[] = []
  const poolPerProjectCount = new Map<string, { readThenEdit: number; general: number }>()

  for (const session of sessions) {
    if (!devSessionIds.has(session.header.id)) continue

    const pk = resolveProjectKey(session.header.cwd)?.key ?? null
    const groupKey = pk ?? '__home__'
    const counts = poolPerProjectCount.get(groupKey) ?? { readThenEdit: 0, general: 0 }

    const cutoffSeq = session.header.isSeeded ? session.inheritedCutoffSeq : -1
    const sessEps = episodesBySession.get(session.header.id) ?? []
    const frictionSeqs = new Set(sessEps.map(e => e.snapshotSeq))

    const resultErrorByCallId = new Map<string, boolean>()
    for (const ev of session.events) {
      if (ev.type === 'tool/result') {
        const callId = String(ev.data?.message?.toolCallId ?? '')
        resultErrorByCallId.set(callId, Boolean(ev.data?.message?.isError))
      }
    }

    let lastCleanReadPath: string | undefined
    let lastCleanReadTurn = -1

    for (const ev of session.events) {
      if (ev.seq <= cutoffSeq) continue
      if (ev.type !== 'tool/call') continue

      const callId = String(ev.data?.callId ?? '')
      if (resultErrorByCallId.get(callId) === true || frictionSeqs.has(ev.seq)) {
        lastCleanReadPath = undefined
        continue
      }

      const toolName = String(ev.data?.name ?? '')
      let args: unknown = {}
      try {
        args = typeof ev.data?.arguments === 'string' ? JSON.parse(ev.data.arguments) : ev.data?.arguments
      } catch {
        args = {}
      }
      const filePath = extractFilePathArg(args)
      const turn = Number(ev.data?.turn ?? 0)

      if (toolName === 'read' && filePath) {
        lastCleanReadPath = filePath
        lastCleanReadTurn = turn
      } else if (
        (toolName === 'edit' || toolName === 'write') &&
        filePath &&
        filePath === lastCleanReadPath &&
        turn === lastCleanReadTurn &&
        counts.readThenEdit < 4
      ) {
        regressionPool.push({
          sessionId: session.header.id,
          projectKey: pk,
          snapshotSeq: ev.seq,
          turn,
          expectedToolName: toolName,
          category: 'read_then_edit',
        })
        counts.readThenEdit++
        poolPerProjectCount.set(groupKey, counts)
        lastCleanReadPath = undefined
      } else if (
        (toolName === 'bash' || toolName === 'read' || toolName === 'grep' || toolName === 'glob') &&
        counts.general < 3 &&
        ev.seq > 50
      ) {
        regressionPool.push({
          sessionId: session.header.id,
          projectKey: pk,
          snapshotSeq: ev.seq,
          turn,
          expectedToolName: toolName,
          category: 'general_clean_tool',
        })
        counts.general++
        poolPerProjectCount.set(groupKey, counts)
      }
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    devSessions,
    testSessions,
    regressionPool,
  }
}
