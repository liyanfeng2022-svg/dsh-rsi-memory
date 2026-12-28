/**
 * How saved procedures did when they were followed on this machine (`state/procedures.json`, never
 * synced: what fails here may well work elsewhere). Whether one still holds is worked out from
 * these runs when it is offered, so the order sessions are read in does not matter.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

export const PROCEDURE_PREFIX = 'rsi-how-'

export interface FollowedRun {
  session: string
  at: number
  ok: boolean
  /** The step that failed, counted from 1; checks come after the steps. */
  step?: number
  error?: string
}

/** `doubtful`: the last time it was followed, a step failed. `broken`: so it did in two sessions in a row. */
export type Standing = 'good' | 'doubtful' | 'broken'

interface ProcedureState {
  runs: Record<string, FollowedRun[]>
  /** Deleted by the user; not learned again. */
  forgotten: Record<string, { at: number; goal: string }>
}

const MAX_RUNS = 20

/** `scope` is a project key or `invariant`. */
export const procedureId = (scope: string, name: string) => `${scope}/${name}`

export function readProcedureState(rsiDir: string): ProcedureState {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(rsiDir, 'state', 'procedures.json'), 'utf8'))
    return { runs: parsed?.runs ?? {}, forgotten: parsed?.forgotten ?? {} }
  } catch {
    return { runs: {}, forgotten: {} }
  }
}

export function updateProcedureState(rsiDir: string, change: (state: ProcedureState) => void): void {
  const state = readProcedureState(rsiDir)
  change(state)
  const file = path.join(rsiDir, 'state', 'procedures.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

/** Reading a session again replaces what it said before. */
export function recordFollowed(rsiDir: string, id: string, run: FollowedRun): void {
  updateProcedureState(rsiDir, state => {
    state.runs[id] = [...(state.runs[id] ?? []).filter(r => r.session !== run.session), run].sort((a, b) => a.at - b.at).slice(-MAX_RUNS)
  })
}

/** Runs from before it was last rewritten say nothing about it. */
export function standingOf(runs: readonly FollowedRun[] | undefined, learnedAt: number): { standing: Standing; last?: FollowedRun; uses: number } {
  const own = (runs ?? []).filter(r => r.at > learnedAt)
  const last = own.at(-1)
  const failures = own.length - 1 - own.findLastIndex(r => r.ok)
  return { standing: failures === 0 ? 'good' : failures === 1 ? 'doubtful' : 'broken', uses: own.length, ...(last ? { last } : {}) }
}

/** Added to the title and the text of one whose last use failed. */
export function doubtText(run: FollowedRun): string {
  return `${new Date(run.at).toISOString().slice(0, 10)} 照做时第 ${run.step ?? '?'} 步失败，先核实再用`
}
