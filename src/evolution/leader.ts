/**
 * Cross-process leadership for automatic evolution.
 *
 * Several dsh processes (web, desktop, a second profile) may mount the plugin on the same
 * `~/.dsh/rsi`. Only the lease holder runs scans, proposals, gating and trials, so work and
 * budget are not spent twice. The lease (`<rsiDir>/state/leader.json`) is keyed by host and
 * process id, so a hot reload in the same process keeps it; it is renewed on every cycle and
 * expires if its process stops, after which any other process takes over. A process stopped
 * without disposing the plugin (Ctrl+C, a crash) leaves its lease behind; when that owner is on
 * this host and its process no longer exists, the lease is taken over at once instead of after
 * it expires. Sessions run in other processes are still learned from: the leader's incremental
 * scan picks up their logs.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { withRsiLock } from '../loader/rsi-repo.ts'

export const LEADER_LEASE_MS = 30 * 60 * 1000

interface Lease {
  owner: string
  expiresAt: string
}

export function processOwnerId(): string {
  return `${os.hostname()}:${process.pid}`
}

function leasePath(rsiDir: string): string {
  return path.join(rsiDir, 'state', 'leader.json')
}

function readLease(rsiDir: string): Lease | null {
  try {
    return JSON.parse(fs.readFileSync(leasePath(rsiDir), 'utf8')) as Lease
  } catch {
    return null
  }
}

/**
 * Whether a lease owner is a process on this host that no longer exists. Owners on other hosts,
 * or not in `host:pid` form, are never judged dead here; their lease runs until it expires.
 */
export function isDeadLocalOwner(owner: string): boolean {
  const m = /^(.+):(\d+)$/.exec(owner)
  if (!m || m[1] !== os.hostname()) return false
  const pid = Number(m[2])
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/** Take or renew the lease; false while another live process holds it. */
export async function tryAcquireLeadership(
  rsiDir: string,
  owner: string = processOwnerId(),
  now: Date = new Date(),
  ttlMs: number = LEADER_LEASE_MS,
): Promise<boolean> {
  return await withRsiLock(rsiDir, () => {
    const lease = readLease(rsiDir)
    if (lease && lease.owner !== owner && Date.parse(lease.expiresAt) > now.getTime() && !isDeadLocalOwner(lease.owner)) {
      return false
    }
    const file = leasePath(rsiDir)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ owner, expiresAt: new Date(now.getTime() + ttlMs).toISOString() }), 'utf8')
    return true
  })
}

/** Give up the lease if this process holds it (plugin disposed). */
export function releaseLeadership(rsiDir: string, owner: string = processOwnerId()): void {
  const lease = readLease(rsiDir)
  if (lease?.owner === owner) fs.rmSync(leasePath(rsiDir), { force: true })
}
