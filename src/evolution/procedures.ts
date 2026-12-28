/**
 * Procedures: ways of doing a recurring task that worked, saved as dsh skills so that only their
 * titles are always loaded.
 *
 * - The evidence is the execution log. Every command in one was run and ended well in the session it
 *   came from, and a check passed (or the user said the result is right).
 * - Only another run can change one: a step that fails marks it, a way that then works replaces it.
 *   What the user says can stop one, never reword it.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { stringify as stringifyYaml } from 'yaml'
import { estimateMarkdownTokens } from '../commands/remember.ts'
import { doesWork, hidesFailure, type ToolRun, toolRuns, usesCommand } from '../extractor/tool-runs.ts'
import { resolveProjectKey } from '../loader/project-key.ts'
import { commitRsiChange, touchSkillsVersion, withRsiLock } from '../loader/rsi-repo.ts'
import { parseSkillMarkdownContent } from '../loader/skill-provider.ts'
import type { ParsedSessionV4 } from '../sessions/reader.ts'
import type { ProposedPatch } from '../types.ts'
import { SKILL_TOKEN_BUDGET, validateProposedPatchL0 } from './probe-l0.ts'
import { PROCEDURE_PREFIX, procedureId, readProcedureState, recordFollowed, standingOf, updateProcedureState, type FollowedRun, type Standing } from './procedure-state.ts'
import { rsiSkillCalls } from './session-ledger.ts'

/** Per project; every title is in the prompt of every session there. */
export const MAX_PROCEDURES = 20

export interface Step {
  do: string
  command?: string
  /** The directory it runs in, when that is not the project's. */
  in?: string
}

export interface Check extends Step {
  command: string
  /** What the output shows when all is well, word for word. */
  expect?: string
}

export interface DeadEnd {
  command: string
  why: string
}

export interface Procedure {
  name: string
  /** A project key, or `invariant` for work outside any project. */
  scope: string
  goal: string
  when: string
  notWhen?: string
  steps: Step[]
  checks: Check[]
  deadEnds: DeadEnd[]
  /** The user's words, when they are what shows that it worked. */
  approval?: string
  learnedAt: number
  session: string
  /** Tool calls and tokens of following it, and the calls it took to find it. */
  calls: number
  tokens: number
  callsToFind: number
}

export interface KnownProcedure extends Procedure {
  standing: Standing
  uses: number
  last?: FollowedRun
}

const scopeDir = (rsiDir: string, scope: string) => (scope === 'invariant' ? path.join(rsiDir, 'invariant') : path.join(rsiDir, 'projects', scope))
const fileOf = (rsiDir: string, p: Pick<Procedure, 'scope' | 'name'>) => path.join(scopeDir(rsiDir, p.scope), 'skills', p.name, 'SKILL.md')

/** Steps whose effects others see; the user's usual rules for them still hold. */
const REACHES_OUT = /\b(?:git\s+push|publish|deploy|rm\s+-|drop\s+table|delete\s+from|(?:docker|podman)\s+push|kubectl\s+(?:apply|delete)|terraform\s+(?:apply|destroy)|systemctl\s+(?:restart|stop))\b/i

const code = (command: string) => (command.includes('\n') ? `\n\n\`\`\`bash\n${command}\n\`\`\`\n` : `\`${command}\``)

/** What loads when the skill is called. */
function bodyOf(p: Procedure): string {
  const place = (s: Step) => (s.in ? `（在 \`${s.in}\` 目录）` : '')
  const steps = p.steps.map((s, i) => `${i + 1}. ${s.do}${s.command ? `${place(s)}：${code(s.command)}` : ''}`)
  const checks = p.checks.map((c, i) => `${p.steps.length + i + 1}. ${c.do}${place(c)}：${code(c.command)}${c.expect ? `，输出里有「${c.expect}」才算成功` : ''}`)
  return [
    `# ${p.goal}`,
    '',
    '按顺序做，`<…>` 换成这次的值。连续的命令可以用 `&&` 接起来一次运行：',
    '',
    ...steps,
    ...(checks.length > 0 ? ['', '做完检查：', '', ...checks] : []),
    ...(p.deadEnds.length > 0 ? ['', '这些试过，会失败，不要再试：', '', ...p.deadEnds.map(d => `- ${code(d.command)}：${d.why}`)] : []),
    '',
    ...([...p.steps, ...p.checks].some(s => REACHES_OUT.test(s.command ?? '')) ? ['推送、发布、删除这类步骤，照用户平时的要求办；没有说过就先问。', ''] : []),
    ...([...p.steps, ...p.checks].some(s => s.command?.includes('<服务器>')) ? ['`<服务器>` 换成「本机可用的登录方式」里那一台的端口、密钥、账号和地址。', ''] : []),
    '某一步失败，说明情况可能变了：不要重复同一条命令，看清原因再换办法，做完照样检查。',
    '',
  ].join('\n')
}

export function renderProcedure(p: Procedure): string {
  const { name, scope: _, ...rest } = p
  const head = {
    name,
    description: `${p.goal}（已走通的做法）。${p.when}用${p.notWhen ? `；${p.notWhen}不用` : ''}。`,
    metadata: { procedure: rest },
  }
  return `---\n${stringifyYaml(head).trimEnd()}\n---\n${bodyOf(p)}`
}

function readScope(rsiDir: string, scope: string): Procedure[] {
  const root = path.join(scopeDir(rsiDir, scope), 'skills')
  const out: Procedure[] = []
  for (const name of fs.existsSync(root) ? fs.readdirSync(root).sort() : []) {
    if (!name.startsWith(PROCEDURE_PREFIX)) continue
    try {
      const saved = parseSkillMarkdownContent(fs.readFileSync(path.join(root, name, 'SKILL.md'), 'utf8'))?.metadata?.procedure as Procedure | undefined
      if (saved && Array.isArray(saved.steps) && Array.isArray(saved.checks)) out.push({ ...saved, deadEnds: saved.deadEnds ?? [], name, scope })
    } catch {
      // removed or edited into something else: it is a plain skill then
    }
  }
  return out
}

/** Everything saved for a project and for work anywhere, with how it has done since. */
export function listProcedures(rsiDir: string, projectKey: string | null): KnownProcedure[] {
  const { runs } = readProcedureState(rsiDir)
  return [...(projectKey ? readScope(rsiDir, projectKey) : []), ...readScope(rsiDir, 'invariant')]
    .map(p => ({ ...p, ...standingOf(runs[procedureId(p.scope, p.name)], p.learnedAt) }))
}

/** Write one, new or in place of the same name. Returns why it was refused, if it was. */
export async function saveProcedure(rsiDir: string, p: Procedure): Promise<string | null> {
  const content = renderProcedure(p)
  const size = estimateMarkdownTokens(bodyOf(p))
  if (size > SKILL_TOKEN_BUDGET) return `全文 ${size} token，超过 ${SKILL_TOKEN_BUDGET}`
  const checked = validateProposedPatchL0(
    { scope: p.scope === 'invariant' ? 'invariant' : 'domain', target: `skills/${p.name}/SKILL.md`, op: 'append', content, rationale: `worked in ${p.session}`, evidenceEpisodeIds: [`${p.session}#procedure`] } satisfies ProposedPatch,
    // The steps stand twice in the file, for the model and for the program; only the text loads.
    { rsiDir, projectKey: p.scope === 'invariant' ? null : p.scope, skillTokenBudget: 4 * SKILL_TOKEN_BUDGET },
  )
  if (!checked.valid) return checked.reason ?? 'refused'
  await withRsiLock(rsiDir, () => {
    const file = fileOf(rsiDir, p)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, 'utf8')
    touchSkillsVersion(rsiDir)
    commitRsiChange(rsiDir, [file], `feat(rsi): procedure "${p.goal.slice(0, 40)}" from ${p.session}`)
  })
  const { runs } = readProcedureState(rsiDir)
  const usedAt = (q: Procedure) => Math.max(q.learnedAt, ...(runs[procedureId(q.scope, q.name)] ?? []).filter(r => r.ok).map(r => r.at))
  const all = readScope(rsiDir, p.scope).sort((a, b) => usedAt(b) - usedAt(a))
  for (const old of all.slice(MAX_PROCEDURES)) await archiveProcedure(rsiDir, old, '超过每个项目的条数上限，最久没有用到')
  return null
}

/** Take one out of use; the text stays under `archive/`. */
export async function archiveProcedure(rsiDir: string, p: Pick<Procedure, 'scope' | 'name'>, reason: string): Promise<void> {
  await withRsiLock(rsiDir, () => {
    const from = path.dirname(fileOf(rsiDir, p))
    if (!fs.existsSync(from)) return
    const to = path.join(rsiDir, 'archive', 'skills', p.scope, p.name)
    fs.rmSync(to, { recursive: true, force: true })
    fs.cpSync(from, to, { recursive: true })
    fs.rmSync(from, { recursive: true, force: true })
    touchSkillsVersion(rsiDir)
    commitRsiChange(rsiDir, [path.join(from, 'SKILL.md'), path.join(to, 'SKILL.md')], `chore(rsi): stop using ${p.name}: ${reason}`)
  })
}

/** Deleted by the user: gone, and not learned again. */
export async function forgetProcedure(rsiDir: string, p: Pick<Procedure, 'scope' | 'name' | 'goal'>, now: Date): Promise<void> {
  await archiveProcedure(rsiDir, p, '用户删除')
  updateProcedureState(rsiDir, state => {
    state.forgotten[procedureId(p.scope, p.name)] = { at: now.getTime(), goal: p.goal }
  })
}

export function forgottenProcedures(rsiDir: string, projectKey: string | null): Array<Pick<Procedure, 'scope' | 'name' | 'goal'>> {
  return Object.entries(readProcedureState(rsiDir).forgotten).flatMap(([id, { goal }]) => {
    const at = id.lastIndexOf('/')
    const scope = id.slice(0, at)
    return scope === projectKey || scope === 'invariant' ? [{ scope, name: id.slice(at + 1), goal }] : []
  })
}

const errorLine = (output: string) => {
  const lines = output.split('\n').map(l => l.trim()).filter(l => l && !/^\[exit code/.test(l))
  return (lines.findLast(l => /error|fail|not found|denied|invalid|unrecognized|错误|失败|不存在/i.test(l)) ?? lines.at(-1) ?? '').slice(0, 160)
}

/** How following it went: the last run of every step decides. Null when the log does not tell. */
export function followed(p: Procedure, runs: readonly ToolRun[]): Omit<FollowedRun, 'session'> | null {
  const steps = [...p.steps, ...p.checks].map(s => (s.command ? runs.findLast(r => r.tool === 'bash' && r.outcome !== 'unknown' && usesCommand(r.input, s.command!)) : undefined))
  const bad = steps.findIndex(r => r?.outcome === 'failed')
  if (bad >= 0) return { ok: false, at: steps[bad]!.at, step: bad + 1, error: errorLine(steps[bad]!.output) }
  const checks = p.checks.map((c, i) => ({ c, run: steps[p.steps.length + i] }))
  const passed = checks.length > 0
    ? checks.every(({ c, run }) => run && checkPassed(c, run))
    : p.steps.every((s, i) => !s.command || steps[i])
  const last = steps.findLast(r => r)
  return passed && last ? { ok: true, at: last.at } : null
}

/**
 * Whether the session that loaded it had to do something it does not say, though it all ended well: a
 * step was never run, or went through only after failing. Whoever reads first avoids the outdated
 * command, so `followed` sees no failure. `way` is what worked instead; one that only leaves steps out
 * or tries again says nothing.
 */
export function strayed(p: Procedure, way: Pick<Procedure, 'steps'>, since: readonly ToolRun[]): boolean {
  const as = (command: string) => since.filter(r => r.tool === 'bash' && r.outcome !== 'unknown' && usesCommand(r.input, command))
  const differs = p.steps.some(({ command }) => {
    if (!command) return false
    const own = as(command)
    return own.length === 0 || (own.some(r => r.outcome === 'failed') && own.at(-1)!.outcome === 'ok')
  })
  const known = (piece: string) => p.steps.some(s => s.command && usesCommand(s.command, piece))
  return differs && way.steps.some(s => s.command?.split(/&&|\|\||;|\n/).some(piece => doesWork(piece) && !known(piece.trim())))
}

export function checkPassed(check: Check, run: ToolRun): boolean {
  if (run.outcome !== 'ok') return false
  return check.expect ? run.output.includes(check.expect) : !hidesFailure(run.input, check.command)
}

/** Take in how the procedures loaded in this session did. No model involved; reading it again changes nothing. */
export function learnFromUse(rsiDir: string, session: ParsedSessionV4, homeDir?: string): void {
  const loaded = rsiSkillCalls(session).filter(c => c.name.startsWith(PROCEDURE_PREFIX))
  if (loaded.length === 0) return
  const known = listProcedures(rsiDir, resolveProjectKey(session.header.cwd, homeDir, rsiDir)?.key ?? null)
  const runs = toolRuns(session, homeDir !== undefined ? { homeDir } : {})
  let changed = false
  for (const name of new Set(loaded.map(c => c.name))) {
    const p = known.find(k => k.name === name)
    if (!p) continue
    const since = loaded.find(c => c.name === name)!.seq
    const run = followed(p, runs.filter(r => r.seq > since))
    if (!run) continue
    recordFollowed(rsiDir, procedureId(p.scope, p.name), { session: session.header.id, ...run })
    changed = true
  }
  if (changed) touchSkillsVersion(rsiDir)
}
