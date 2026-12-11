/**
 * Persistent per-cluster proposal state (`<rsiDir>/proposals/index.json`, gitignored).
 *
 * Idle re-extraction re-sends a session's whole episode list, and the host restarts often,
 * so in-memory dedup alone re-proposes the same clusters again and again. This index
 * remembers, across processes, what happened to each cluster and how much distinct
 * evidence it had when last proposed:
 * - `pending`: never re-proposed while a patch awaits review.
 * - `approved` / `rejected` / `l0_rejected` / `no_patch`: re-proposed only once the cluster's
 *   distinct evidence has grown to `REPROPOSE_EVIDENCE_FACTOR` times the count at that time.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { EpisodeCluster } from './cluster.ts'

export type ProposalStatus = 'pending' | 'approved' | 'rejected' | 'l0_rejected' | 'no_patch'

export interface ProposalIndexEntry {
  status: ProposalStatus
  /** Distinct evidence episodes when the cluster was last proposed. */
  proposedAtEvidenceCount: number
  /** Every distinct episode id seen for this cluster, across sessions and processes. */
  seenEpisodeIds: string[]
  updatedAt: string
}

export type ProposalIndex = Record<string, ProposalIndexEntry>

/** Re-propose a settled cluster once its distinct evidence reaches this multiple. */
export const REPROPOSE_EVIDENCE_FACTOR = 2

export function getProposalIndexPath(rsiDir: string): string {
  return path.join(rsiDir, 'proposals', 'index.json')
}

export function readProposalIndex(rsiDir: string): ProposalIndex {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(getProposalIndexPath(rsiDir), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as ProposalIndex) : {}
  } catch {
    return {}
  }
}

function writeProposalIndex(rsiDir: string, index: ProposalIndex): void {
  const filePath = getProposalIndexPath(rsiDir)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tmpPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8')
  fs.renameSync(tmpPath, filePath)
}

/**
 * Merge the cluster's episode ids into the index and decide whether it should be proposed.
 * Always records the newly seen evidence, even when the answer is no.
 */
export function shouldProposeCluster(rsiDir: string, cluster: EpisodeCluster, now: Date = new Date()): boolean {
  const index = readProposalIndex(rsiDir)
  const entry = index[cluster.clusterId]
  if (!entry) return true

  const seen = new Set(entry.seenEpisodeIds)
  for (const id of cluster.allEpisodeIds) seen.add(id)
  if (seen.size !== entry.seenEpisodeIds.length) {
    entry.seenEpisodeIds = [...seen]
    entry.updatedAt = now.toISOString()
    writeProposalIndex(rsiDir, index)
  }

  if (entry.status === 'pending') return false
  return seen.size >= Math.max(1, entry.proposedAtEvidenceCount) * REPROPOSE_EVIDENCE_FACTOR
}

/** Record the outcome of a proposal attempt for a cluster. */
export function recordClusterProposal(
  rsiDir: string,
  cluster: EpisodeCluster,
  status: ProposalStatus,
  now: Date = new Date(),
): void {
  const index = readProposalIndex(rsiDir)
  const seen = new Set(index[cluster.clusterId]?.seenEpisodeIds ?? [])
  for (const id of cluster.allEpisodeIds) seen.add(id)
  index[cluster.clusterId] = {
    status,
    proposedAtEvidenceCount: seen.size,
    seenEpisodeIds: [...seen],
    updatedAt: now.toISOString(),
  }
  writeProposalIndex(rsiDir, index)
}

/** Update a cluster's status after human review (`/rsi-approve`, `/rsi-reject`). */
export function markClusterReviewed(
  rsiDir: string,
  clusterId: string,
  status: 'approved' | 'rejected',
  now: Date = new Date(),
): void {
  const index = readProposalIndex(rsiDir)
  const entry = index[clusterId]
  if (!entry) return
  entry.status = status
  entry.updatedAt = now.toISOString()
  writeProposalIndex(rsiDir, index)
}
