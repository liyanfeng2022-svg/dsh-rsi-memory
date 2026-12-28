/**
 * SSH logins in a session log: which login each command used, and whether the connection worked.
 * Reads only the command and its result, calls no model, and never returns a password.
 */

import * as path from 'node:path'
import { getOwnEvents, type ParsedSessionV4 } from '../sessions/reader.ts'
import { parseBashExitCode } from './noise-filter.ts'
import { parseShell, type ShellCommand, type Word } from './shell.ts'

export interface Login {
  host: string
  port?: number
  user?: string
  /** Private key file given with `-i`. */
  key?: string
  jump?: string
}

export type LoginFailure = 'auth' | 'hostkey' | 'refused' | 'timeout' | 'unreachable' | 'unresolved' | 'closed'

export interface LoginAttempt {
  login: Login
  /** The command that logs in this way, without what was run there. */
  command: string
  ok: boolean
  failure?: LoginFailure
  /** The password was handed over by the command, not a key. */
  password?: true
  /** Whether sudo on that machine asked for a password. */
  sudo?: 'password' | 'free'
  at: number
}

const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/
const USER = /^[A-Za-z_][\w.-]{0,31}$/
const JUMP = /^[\w.@:,-]+$/
const KEY = /^[~/.\w@+-]+$/
/** Code hosts take SSH connections but give no login. */
const CODE_HOSTS = /^(?:[\w-]+\.)?(?:github|gitlab|bitbucket|gitee|codeup\.aliyun)\.(?:com|org)$/i

const TAKES_VALUE = { ssh: 'BbcDEeFIiJLlmOopQRSWw', scp: 'cDFiJloPSX', sftp: 'BbcDFiJloPRSsX' } as const
type Tool = keyof typeof TAKES_VALUE

export function loginCommand(l: Login): string {
  return ['ssh', ...(l.jump ? ['-J', l.jump] : []), ...(l.port ? ['-p', l.port] : []), ...(l.key ? ['-i', l.key] : []), l.user ? `${l.user}@${l.host}` : l.host].join(' ')
}

/** Drop what only wraps a command: `timeout 20`, `env A=b`, `nohup`, and `sshpass` with its options. */
function unwrap({ assigns, words }: ShellCommand): { words: Word[]; password: boolean } {
  let rest = [...words]
  let password = assigns.some(([name]) => name === 'SSH_ASKPASS')
  for (;;) {
    const name = path.posix.basename(rest[0] ?? '')
    if (['command', 'exec', 'nohup', 'time', 'then', 'do', 'else', 'if', 'while', '!', '{'].includes(name)) rest = rest.slice(1)
    else if (name === 'env') {
      rest = rest.slice(1)
      while (rest[0]?.includes('=')) rest = rest.slice(1)
    }
    else if (name === 'timeout') {
      rest = rest.slice(1)
      while (rest[0]?.startsWith('-')) rest = rest.slice(/^-[ks]$/.test(rest[0]) ? 2 : 1)
      rest = rest.slice(1)
    } else if (name === 'sshpass') {
      password = true
      rest = rest.slice(1)
      while (rest.length > 0 && (rest[0] === null || rest[0]!.startsWith('-'))) rest = rest.slice(/^-[pfdP]$/.test(rest[0] ?? '') ? 2 : 1)
    } else return { words: rest, password }
  }
}

function readLogin(command: ShellCommand, cwd: string): { login: Login; password: boolean; remote: string } | null {
  const { words, password } = unwrap(command)
  const tool = path.posix.basename(words[0] ?? '') as Tool
  if (!Object.hasOwn(TAKES_VALUE, tool)) return null
  const login: Partial<Login> = {}
  const operands: Word[] = []
  let unknown = false
  const option = (name: string, value: Word) => {
    if (value === null) unknown = true
    else if (name === (tool === 'ssh' ? 'p' : 'P')) login.port = Number(value)
    else if (name === 'l' && tool === 'ssh') login.user = value
    else if (name === 'i') login.key = value
    else if (name === 'J') login.jump = value
    else if (name === 'o') {
      const [, key = '', v = ''] = /^\s*(\w+)[\s=]+(.*)$/.exec(value) ?? []
      const short = ({ port: tool === 'ssh' ? 'p' : 'P', identityfile: 'i', proxyjump: 'J' } as Record<string, string>)[key.toLowerCase()]
      if (short) option(short, v)
      else if (key.toLowerCase() === 'user') login.user = v
    }
  }
  for (let i = 1; i < words.length; i++) {
    const w = words[i]
    if (w === null || w === undefined || !/^-./.test(w)) {
      operands.push(w ?? null)
      // Options may follow the host; from the next plain word on it is the remote command.
      if (tool === 'ssh' && operands.length === 2) {
        operands.push(...words.slice(i + 1))
        break
      }
      continue
    }
    if (w === '--') continue
    for (let c = 1; c < w.length; c++) {
      if (tool === 'ssh' && 'GVQO'.includes(w[c]!)) return null
      if (!TAKES_VALUE[tool].includes(w[c]!)) continue
      option(w[c]!, c + 1 < w.length ? w.slice(c + 1) : (words[++i] ?? null))
      break
    }
  }
  const targets = tool === 'ssh' ? operands.slice(0, 1)
    : tool === 'sftp' ? operands.slice(0, 1).map(o => o?.split(':')[0] ?? null)
      : [...new Set(operands.filter(o => o === null || /^[^/:]+:/.test(o)).map(o => o?.split(':')[0] ?? null))]
  const target = targets[0]
  if (unknown || targets.length !== 1 || !target) return null
  const split = target.lastIndexOf('@')
  const user = split > 0 ? target.slice(0, split) : login.user
  const host = target.slice(split + 1)
  if (!HOST.test(host) || CODE_HOSTS.test(host) || user === 'git' || (user !== undefined && !USER.test(user))) return null
  if (login.port !== undefined && !(Number.isInteger(login.port) && login.port > 0 && login.port < 65536)) return null
  if (login.jump !== undefined && !JUMP.test(login.jump)) return null
  if (login.key !== undefined) {
    if (!KEY.test(login.key)) return null
    if (!/^[~/]/.test(login.key)) login.key = path.posix.join(cwd, login.key)
  }
  return {
    login: {
      host,
      ...(login.port !== undefined && login.port !== 22 ? { port: login.port } : {}),
      ...(user !== undefined ? { user } : {}),
      ...(login.key !== undefined ? { key: login.key } : {}),
      ...(login.jump !== undefined ? { jump: login.jump } : {}),
    },
    password,
    remote: tool === 'ssh' ? operands.slice(1).map(o => o ?? '').join(' ') : '',
  }
}

/** What `ssh` runs over there: '' for a plain login, null when the log does not show it, undefined for any other command. */
export function remoteCommand(command: ShellCommand): Word | undefined {
  if (path.posix.basename(unwrap(command).words[0] ?? '') !== 'ssh') return undefined
  const login = readLogin(command, '/')
  return !login || command.words.includes(null) ? null : login.remote
}

/** The machines a command logs in to. */
export function loginTargets(command: string): Array<Pick<Login, 'host' | 'user'>> {
  return parseShell(command).flatMap(c => readLogin(c, '/')?.login ?? [])
}

/** Every host and account named in a login command, so that they are not taken for passwords. */
export function loginNames(command: string): string[] {
  return loginTargets(command).flatMap(({ host, user }) => [host, user].filter((x): x is string => x !== undefined))
}

/** Connection errors as OpenSSH prints them, with the host they name. */
const FAILURES: ReadonlyArray<[RegExp, LoginFailure]> = [
  [/connect to host (\S+) port \d+: .*(?:timed out|timeout)/i, 'timeout'],
  [/connect to host (\S+) port \d+: Connection refused/i, 'refused'],
  [/connect to host (\S+) port \d+: /i, 'unreachable'],
  [/Could not resolve hostname ([^\s:]+)/i, 'unresolved'],
  [/^(?:\S+@)?([\w.-]+): Permission denied \([a-z,-]+\)/im, 'auth'],
  [/^Permission denied, please try again/im, 'auth'],
  [/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/, 'hostkey'],
  [/Connection (?:closed|reset) by (?:remote host|(?:authenticating user \S+ )?([\w.-]+) port \d+)/i, 'closed'],
]

const SUDO_ASKS = /sudo: (?:a password is required|a terminal is required|no tty present)/

function attemptsOf(command: string, output: string, exit: number | undefined, at: number, cwd: string): LoginAttempt[] {
  const parsed = parseShell(command)
  const uses = parsed.map((c, i) => ({ i, muted: c.muted === true, ...readLogin(c, cwd) })).filter((u): u is typeof u & { login: Login; password: boolean; remote: string } => u.login !== undefined)
  if (uses.length === 0 || exit === undefined || exit === 124) return []
  if (/\bssh(?:pass)?: (?:command )?not found/.test(output)) return []
  const byCommand = new Map(uses.map(u => [loginCommand(u.login), u]))
  const failures = FAILURES.flatMap(([re, kind]) => {
    const m = re.exec(output)
    return m ? [{ kind, host: m[1] }] : []
  })
  const named = (host: string) => failures.find(f => f.host === host)
  const only = byCommand.size === 1
  const result = (u: (typeof uses)[number]): Pick<LoginAttempt, 'ok' | 'failure'> | null => {
    const failure = named(u.login.host) ?? (only ? failures[0] : undefined)
    if (failure) return { ok: false, failure: failure.kind }
    if (only) {
      if (exit === 255) return { ok: false, failure: 'closed' }
      // Nothing says whether it ran: an earlier command stopped the script, or errors were hidden.
      if (exit !== 0 && u.i > 0 && !parsed.slice(0, u.i).every(c => c.words.length === 0 || c.words[0] === 'export')) return null
      return u.muted ? null : { ok: true }
    }
    // Several machines: a failure that names none of them could be any of them.
    return exit === 0 && failures.length === 0 && !u.muted ? { ok: true } : null
  }
  return [...byCommand].flatMap(([cmd, u]) => {
    const r = result(u)
    if (!r) return []
    const usesSudo = /(?:^|[\s;&|(])sudo\s/.test(u.remote)
    const sudo = !r.ok || !usesSudo ? undefined : /\bsudo\s+(?:-\w+\s+)*-\w*S/.test(u.remote) || SUDO_ASKS.test(output) ? 'password' : exit === 0 ? 'free' : undefined
    return [{ login: u.login, command: cmd, at, ...r, ...(u.password ? { password: true as const } : {}), ...(sudo ? { sudo } : {}) }]
  })
}

function textOf(content: unknown): string {
  return Array.isArray(content) ? content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('') : ''
}

/** Every login a session tried whose outcome can be told from the log, in order. */
export function loginAttempts(session: ParsedSessionV4): LoginAttempt[] {
  const calls = new Map<string, string>()
  const out: LoginAttempt[] = []
  for (const ev of getOwnEvents(session)) {
    if (ev.type === 'tool/call' && ev.data?.name === 'bash') {
      try {
        const args = typeof ev.data.arguments === 'string' ? JSON.parse(ev.data.arguments) : ev.data.arguments
        if (typeof args?.command === 'string' && /\b(?:ssh|scp|sftp)\b/.test(args.command)) calls.set(String(ev.data.callId), args.command)
      } catch {
        // arguments cut off in the log
      }
    } else if (ev.type === 'tool/result') {
      const command = calls.get(String(ev.data?.message?.toolCallId ?? ev.data?.message?.source?.callId ?? ''))
      if (command === undefined) continue
      const output = textOf(ev.data?.message?.content)
      out.push(...attemptsOf(command, output, parseBashExitCode(output), ev.time, session.header.cwd))
    }
  }
  return out
}
