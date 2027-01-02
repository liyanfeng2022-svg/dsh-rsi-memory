/**
 * What a session actually ran, one entry per tool call: the command, how it ended and what it
 * printed. Secrets are removed, and paths and servers are written so that a command also holds in
 * another checkout, on another day. This is the evidence that saved procedures are checked against.
 */

import * as path from 'node:path'
import { resolveProjectKey } from '../loader/project-key.ts'
import { getOwnEvents, type ParsedSessionV4 } from '../sessions/reader.ts'
import { loginTargets, remoteCommand } from './logins.ts'
import { parseBashExitCode } from './noise-filter.ts'
import { parseShell } from './shell.ts'
import { makeRedactor } from './transcript.ts'

export interface ToolRun {
  seq: number
  tool: string
  /** The shell command; for other tools the file, or the arguments. */
  input: string
  /** `unknown`: it was sent to the background, or the log ends before its result. */
  outcome: 'ok' | 'failed' | 'unknown'
  exit?: number
  output: string
  at: number
}

const BACKGROUND = /^started background job \S+|\[still running after \S+ moved to background job [^\]]+\]\s*$/

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** One line, with line breaks as the `;` they amount to, and no quotes around a word that needs none. */
const squeeze = (s: string) => s.trim().replace(/\\\n/g, ' ').replace(/\s*\n\s*/g, ' ; ').replace(/\s+/g, ' ').replace(/(?<=[ =])(["'])([\w.:/@%+,-]+)\1(?=[ ;|&)]|$)/g, '$2')

export function toolRuns(session: ParsedSessionV4, options: { homeDir?: string; redact?: (text: string) => string } = {}): ToolRun[] {
  const redact = options.redact ?? makeRedactor(session)
  const cwd = session.header.cwd
  const home = options.homeDir ?? process.env.HOME
  const root = resolveProjectKey(cwd, options.homeDir)?.root
  const places = ([[cwd, '.'], [root, '.'], [home, '~']] as Array<[string | undefined, string]>)
    .filter((p): p is [string, string] => p[0] !== undefined && p[0].length > 1)
    .sort((a, b) => b[0].length - a[0].length)
    .map(([dir, name]) => [new RegExp(`${escape(dir.replace(/\/+$/, ''))}(?![\\w.-])`, 'g'), name] as const)
  const portable = (text: string) => places.reduce((t, [dir, name]) => t.replace(dir, name), text)

  const command = (args: Record<string, unknown>): string => {
    let text = String(args.command ?? '')
    // Addresses stay on this machine; an alias from ~/.ssh/config gives none away.
    const hosts = loginTargets(text).map(l => l.host).filter(h => /[.:]/.test(h))
    text = portable(redact(text))
    if (hosts.length > 0) text = text.replace(new RegExp(`(?<![\\w.-])(?:[\\w.-]+@)?(?:${hosts.map(escape).join('|')})(?![\\w-])`, 'g'), '<服务器>')
      // So do port, key and account: they are remembered with the login, and change without the way changing.
      .replace(/\b(ssh|scp|sftp)(\s[^\n;|&]*?)(?=\s\S*<服务器>)/g, (_, tool: string, options: string) =>
        tool + options.replace(tool === 'ssh' ? /\s-[piJl]\s*\S+/g : /\s-[PiJ]\s*\S+/g, '').replace(/\s-o\s*(?:Port|IdentityFile|ProxyJump|User)[=\s]\S+/gi, ''))
    const dir = typeof args.workdir === 'string' ? portable(path.resolve(cwd, args.workdir)) : '.'
    return dir === '.' ? text : `cd ${dir} && ${text}`
  }

  const runs = new Map<string, ToolRun>()
  for (const ev of getOwnEvents(session)) {
    if (ev.type === 'tool/call' && ev.data?.callId) {
      let args: Record<string, unknown> = {}
      try {
        const raw = ev.data.arguments
        args = (typeof raw === 'string' ? JSON.parse(raw) : raw) ?? {}
      } catch {
        // cut-off arguments: the call is kept without them
      }
      const tool = String(ev.data.name ?? '')
      const file = args.file_path ?? args.path
      const input = tool === 'bash' ? command(args) : portable(redact(typeof file === 'string' ? file : JSON.stringify(args)))
      runs.set(ev.data.callId, { seq: ev.seq, tool, input, outcome: 'unknown', output: '', at: ev.time ?? session.header.createdAt })
    } else if (ev.type === 'tool/result') {
      const run = runs.get(ev.data?.message?.toolCallId)
      if (!run) continue
      const content = ev.data.message.content
      const text = Array.isArray(content) ? content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('\n') : String(content ?? '')
      const exit = parseBashExitCode(text)
      run.output = portable(redact(text.replace(/\n?\[exit code: \d+\]\s*$/, '')))
      if (exit !== undefined) run.exit = exit
      if (ev.data.message.isError || (exit !== undefined && exit !== 0)) run.outcome = 'failed'
      else if (!BACKGROUND.test(text)) run.outcome = 'ok'
    }
  }
  return [...runs.values()]
}

const LOOP = /^(.*?)\bfor (\w+) in ([^;]+?) ?; ?do\b ?;? ?(.*?) ?; ?done\b/

/**
 * A loop over candidates (`for x in a b; do echo "== $x"; cmd $x; done`) as the single tries it was,
 * each with what it printed. Only when each try announces itself first: otherwise nobody can tell
 * whose output is whose, and the run stays as it is. A try that printed nothing is `unknown`.
 */
export function unrolled(run: ToolRun): ToolRun[] {
  const m = run.tool === 'bash' && run.outcome !== 'unknown' ? LOOP.exec(squeeze(run.input)) : null
  if (!m) return [run]
  const [, before, name, list, body] = m as unknown as [string, string, string, string, string]
  const variable = new RegExp(`\\$(?:\\{${name}\\}|${name}(?!\\w))`, 'g')
  const words = list.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []
  if (words.some(w => (w.startsWith("'") ? false : /[$`]/.test(w)) || (!/^["']/.test(w) && /[*?[{]/.test(w)))) return [run]
  if (/\b(?:for|while|until|break|continue)\b/.test(body) || body.replace(/"[^"]*"/g, '').match(/'[^']*'/g)?.some(q => q.search(variable) >= 0)) return [run]
  const says = /^echo ("[^"]*"|[^;&|"'<>]+)(?=\s*[;&])/.exec(body)?.[1]?.trim().replace(/^"|"$/g, '')
  if (!says || says.search(variable) < 0) return [run]

  // How a try ended, where the loop prints it; printed in a way not known here, nothing is known.
  const codes = [...body.matchAll(/\becho ("[^"]*\$\?[^"]*"|[^;&|"'<>]*\$\?[^;&|"'<>]*)/g)].map(c => c[1]!.trim().replace(/^"|"$/g, ''))
  if ((body.match(/\$\?/g)?.length ?? 0) !== codes.length) return [run]

  // The announcement and the exit code are the loop's, not the command's.
  const own = [`echo ${/^echo ("[^"]*"|[^;&|"'<>]+)/.exec(body)![1]}`, ...[...body.matchAll(/\becho (?:"[^"]*\$\?[^"]*"|[^;&|"'<>]*\$\?[^;&|"'<>]*)/g)].map(c => c[0])]
    .reduce((b, e) => b.replace(e, () => ''), body).replace(/^[\s;&]+|[\s;&]+$/g, '')

  const values = words.map(w => w.replace(/^["']|["']$/g, ''))
  const lines = run.output.split('\n')
  const starts: number[] = []
  for (const v of values) {
    const at = lines.findIndex((l, i) => i > (starts.at(-1) ?? -1) && l.trim() === says.replace(variable, () => v).trim())
    if (at < 0) return [run]
    starts.push(at)
  }
  return values.map((v, i) => {
    const part = lines.slice(starts[i]! + 1, starts[i + 1])
    const ending = codes.map(c => new RegExp(`^\\s*${escape(c.replace(variable, () => v)).replace('\\$\\?', '(\\d+)')}\\s*$`))
    const ends = part.map(l => ending.map(e => e.exec(l)?.[1]).find(x => x !== undefined))
    const output = part.filter((_, n) => ends[n] === undefined).join('\n').trim()
    const bad = ends.some(e => e !== undefined && e !== '0') || (i === values.length - 1 && run.outcome === 'failed')
    const { exit: _, ...rest } = run
    return { ...rest, seq: run.seq + i / 1000, input: before + own.replace(variable, () => v), output, outcome: bad ? 'failed' : output.replace(/<REDACTED\w*>/g, '').trim() ? 'ok' : 'unknown' }
  })
}

/** `<…>` in a saved command stands for a value that changes from time to time. */
const PLACE = /(<[^<>\n]{1,40}>)/

/** Where a saved command occurs in what was run (as `squeeze` writes it). A command that is mostly places matches nothing. */
function spanOf(input: string, command: string): { start: number; end: number } | null {
  const parts = squeeze(command).split(PLACE)
  if (parts.filter((_, i) => i % 2 === 0).join('').replace(/\W/g, '').length < 4) return null
  const pattern = parts.map((p, i) => {
    if (i % 2 === 0) return escape(p)
    // Inside quotes a value may have spaces.
    const quote = /["']$/.exec(parts[i - 1]!)?.[0]
    return quote && parts[i + 1]!.startsWith(quote) ? `[^${quote}]*` : `(?:"[^"]*"|'[^']*'|[^\\s;|&]+)`
  }).join('')
  // The whole command: `package.py` alone is not what ran in `package.py --snapshot x`.
  const m = new RegExp(`(?<![\\w./:-])${pattern}(?=\\s*(?:$|[|;&)"'\`]|\\d?>))`).exec(squeeze(input))
  return m ? { start: m.index, end: m.index + m[0].length } : null
}

export function usesCommand(input: string, command: string): boolean {
  return spanOf(input, command) !== null
}

const CD = /(?:^|[;&|(]\s*)cd\s+("[^"]*"|'[^']*'|[^\s;&|()]+)/g

/**
 * What a command that is part of a longer line depended on: the directory it ran in (none: the
 * project's), and whether it can stand apart at all, which it cannot inside `ssh host '…'`.
 */
export function contextOf(input: string, command: string): { apart: boolean; dir?: string } {
  let before = squeeze(input).slice(0, spanOf(input, command)?.start ?? 0)
  const doc = [...before.matchAll(/(?<!<)<<(?!<)-?\s*(["']?)([A-Za-z_]\w*)\1/g)].at(-1)
  if (doc && !before.slice(doc.index + doc[0].length).split(' ; ').some(line => line.trim() === doc[2])) return { apart: false }
  if (/["']/.test(before.replace(/\\./g, '').replace(/"[^"]*"|'[^']*'/g, ''))) return { apart: false }
  // A finished subshell leaves the directory as it was.
  while (/\([^()]*\)/.test(before)) before = before.replace(/\([^()]*\)/g, '')
  let dir = '.'
  for (const [, word] of before.matchAll(CD)) {
    const to = word!.replace(/^["']|["']$/g, '')
    if (/[$`*]|^-$/.test(to)) return { apart: false }
    dir = /^[/~]/.test(to) ? to : path.posix.join(dir, to)
  }
  return dir === '.' ? { apart: true } : { apart: true, dir }
}

/** Whether the run could end well although this command in it failed: `cmd | tail`, `cmd; echo`, `cmd || true`. */
export function hidesFailure(input: string, command: string): boolean {
  const text = squeeze(input)
  const rest = text.slice(spanOf(input, command)?.end ?? 0).replace(/"[^"]*"|'[^']*'/g, '').replace(/\d?>&\d|&>/g, '')
  return !/\bpipefail\b/.test(text) && /[|;]|(?<!&)&(?!&)/.test(rest)
}

/** Whether something else on the line did work too, so that an error may be that one's. What the command is piped into only shows its output. */
export function sharesLine(input: string, command: string): boolean {
  let rest = squeeze(input)
  for (let span = spanOf(rest, command); span; span = spanOf(rest, command)) rest = `${rest.slice(0, span.start)}\0${rest.slice(span.end)}`
  return rest.split(/;|&&|\|\|/).some(piece => !piece.includes('\0') && doesWork(piece))
}

/** Whether a command can be run as it stands: every quote closed, every here-document ended. */
export function isWhole(command: string): boolean {
  let rest = command
  for (const m of command.matchAll(/(?<!<)<<(?!<)-?\s*(["']?)([A-Za-z_]\w*)\1/g)) {
    const from = m.index + m[0].length
    const end = new RegExp(`\\n\\s*${m[2]}\\s*(?:\\n|$)`).exec(command.slice(from))
    if (!end) return false
    // What stands in between is no shell; its quotes do not count.
    rest = rest.replace(command.slice(from, from + end.index + end[0].length), '\n')
  }
  rest = rest.replace(/\\[\s\S]/g, '').replace(/"[^"]*"|'[^']*'/g, '')
  return !/["']/.test(rest)
}

const LOOKING = new Set(['ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'rg', 'find', 'fd', 'pwd', 'echo', 'printf', 'cd', 'wc', 'which', 'type', 'sed', 'awk', 'tree', 'file', 'stat', 'du', 'df', 'ps', 'sleep', 'true', 'date', 'whoami', 'sort', 'uniq', 'jq', 'export', 'source', 'set', 'env'])
const GIT_LOOKING = /^(?:status|log|diff|show|branch|remote|rev-parse|ls-files|blame)$/

/** What only steers a script; `for x in …` names no program at all. */
const STEERS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'time'])
const NO_PROGRAM = new Set(['for', 'done', 'fi', '}', '[', '[[', 'test', 'exit', ':'])

/** Whether a command does more than look around, here or on the machine it logs in to. */
export function doesWork(command: string): boolean {
  // To the shell a place would be a redirect.
  return parseShell(command.replace(new RegExp(PLACE, 'g'), 'x')).some(c => {
    const remote = remoteCommand(c)
    if (remote !== undefined) return remote === null || (remote ? doesWork(remote) : /<<-?\s*["']?\w/.test(command))
    const [name, sub] = c.words.slice(c.words.findIndex(w => !STEERS.has(w ?? '')))
    return !!name && !NO_PROGRAM.has(name) && !LOOKING.has(path.posix.basename(name)) && !(name === 'git' && GIT_LOOKING.test(sub ?? ''))
  })
}
