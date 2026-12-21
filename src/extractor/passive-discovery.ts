/**
 * Zero-prompt passive discovery & self-healing memory signals (v0.3.0):
 *
 * 1. `env_access_discovery` ("Safe Access Map & Repeated Environment Discovery"):
 *    - Never stores or transmits secret/password/API-key values (0 bytes of secret persistence).
 *    - Captures passwordless SSH aliases & jump-host topologies (`ssh -J jump alias`) that succeeded.
 *    - Captures `.env*` file locations and variable NAMES only (e.g. `DATABASE_URL`, `SERVICE_API_KEY`),
 *      strictly discarding values on the right-hand side of `=`.
 *    - When a user pastes a raw credential in chat, strips the secret completely and retains only
 *      non-sensitive endpoint metadata (host/IP, port, username) if present.
 *    - Tracks read-only environment probes across sessions (`<rsiDir>/discoveries/<sessionId>.jsonl`,
 *      gitignored) — custom binary/venv paths, SQLite `.schema` checks, listening port checks — and
 *      emits an episode once the same project repeats the same discovery in >= 2 sessions.
 *
 * 2. `stale_memory_recovery` ("Objective Stale-Memory Self-Healing"):
 *    - Compares failed tool calls against concrete anchors (paths, ports, backticked identifiers) in
 *      currently active project memory (`1_declarative_memory.md` / `2_tool_guidance.json`).
 *    - When a call using an anchor from an existing memory entry fails and a subsequent call in the
 *      same session succeeds with updated parameters, emits a high-priority `stale_memory_recovery`
 *      episode carrying `meta.staleMemoryEntry` so the proposer updates it via `replace_entry`
 *      automatically — without the user ever saying "forget that old rule".
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { resolveProjectKey } from '../loader/project-key.ts'
import type { ParsedSessionV4, SessionEventRow } from '../sessions/reader.ts'
import { getOwnEvents } from '../sessions/reader.ts'
import type { FrictionEpisode, ToolGuidanceEntry } from '../types.ts'
import { extractBashCommandIntent, isBenignBashNonZero, parseBashExitCode } from './noise-filter.ts'
import { looksLikeSecretValue, redactSensitiveText, redactUnknownValue } from './redact.ts'
import { harvestSessionSecrets, scrubEpisodesWithHarvestedSecrets } from './secret-harvest.ts'

export interface DiscoveryRecord {
  sessionId: string
  projectKey: string
  time: number
  seq: number
  /** Stable grouping key within a project, e.g. `ssh_alias:oc17`, `env_keys:.env.local`, ` probe:sqlite_schema` */
  category: string
  /** Whether a single session is high-confidence enough to propose immediately (e.g. `.env` credential map or stripped endpoint metadata). */
  immediate: boolean
  toolName: string
  /** Redacted summary of what was discovered (contains ZERO secret values). */
  summary: string
  /** Redacted successful command or file path for evidence. */
  sampleArg: string
}

interface PairedToolStep {
  seq: number
  callId: string
  name: string
  args: unknown
  command: string
  filePath: string
  isError: boolean
  exitCode?: number
  outputText: string
}

const GENERIC_PATHS = new Set([
  '/tmp',
  '/var/tmp',
  '/dev/null',
  '/bin/sh',
  '/bin/bash',
  '/usr/bin/env',
  '/usr/bin',
  '/usr/local/bin',
  '/etc/os-release',
])

const GENERIC_BACKTICK_WORDS = new Set([
  'bash',
  'read',
  'write',
  'edit',
  'grep',
  'glob',
  'git',
  'npm',
  'npx',
  'pnpm',
  'node',
  'python',
  'python3',
  'true',
  'false',
  'null',
  'main',
  'master',
])

const CREDENTIAL_KEY_NAME_RE =
  /(?:API_KEY|ACCESS_KEY|SECRET|TOKEN|PASS(?:WORD|WD)?|AUTH|DATABASE_URL|DB_URL|REDIS_URL|MONGO_URI|PGHOST|PGUSER|ENDPOINT)$/i

function parseJsonSafe(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function getEventText(ev: SessionEventRow): string {
  const content = ev.data?.content ?? ev.data?.message?.content
  if (!Array.isArray(content)) return typeof content === 'string' ? content : ''
  return content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('')
}

function collectPairedToolSteps(events: readonly SessionEventRow[]): PairedToolStep[] {
  const calls = new Map<string, Omit<PairedToolStep, 'isError' | 'exitCode' | 'outputText'>>()
  const steps: PairedToolStep[] = []

  for (const ev of events) {
    if (ev.type === 'tool/call') {
      const callId = String(ev.data?.callId ?? '')
      if (!callId) continue
      const args = parseJsonSafe(ev.data?.arguments)
      const obj = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
      const command = typeof obj.command === 'string' ? obj.command : ''
      const filePath =
        typeof obj.file_path === 'string'
          ? obj.file_path
          : typeof obj.path === 'string'
            ? obj.path
            : ''
      calls.set(callId, {
        seq: ev.seq,
        callId,
        name: String(ev.data?.name ?? 'unknown'),
        args,
        command,
        filePath,
      })
    } else if (ev.type === 'tool/result') {
      const callId = String(ev.data?.message?.toolCallId ?? ev.data?.message?.source?.callId ?? '')
      const call = calls.get(callId)
      if (!call) continue
      const outputText = getEventText(ev)
      const exitCode = call.name === 'bash' ? parseBashExitCode(outputText) : undefined
      steps.push({
        ...call,
        isError: Boolean(ev.data?.message?.isError),
        ...(exitCode !== undefined ? { exitCode } : {}),
        outputText,
      })
    }
  }
  return steps
}

/** Extract ONLY variable names (left of `=`) from `.env*` content; values are never read or kept. */
export function extractEnvVarNamesOnly(content: string): string[] {
  const names = new Set<string>()
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]{2,})\s*=/.exec(line)
    if (m?.[1]) names.add(m[1])
  }
  return [...names].sort()
}

function isEnvFileName(filePath: string): boolean {
  const base = path.basename(filePath.trim())
  return /^\.env(?:\.[A-Za-z0-9._-]+)?$/i.test(base) && !/\.example$|\.sample$|\.template$/i.test(base)
}

/**
 * Parse passwordless SSH invocation from a bash command that succeeded without `sshpass`, `askpass`,
 * or piped secrets. Returns null if the command carried inline credentials.
 */
export function parsePasswordlessSshTarget(
  command: string,
  knownSecrets: ReadonlySet<string>,
): { target: string; user?: string; host: string; port?: string; jumpHost?: string } | null {
  if (!/\bssh\b/.test(command)) return null
  if (/\b(?:sshpass|askpass|sudo\s+-S)\b/i.test(command)) return null
  if (/(?:echo|printf)\s+[^|]+\|\s*ssh\b/i.test(command)) return null
  if (redactSensitiveText(command, { hasAuthContext: true }) !== command) return null
  for (const s of knownSecrets) {
    if (s.length >= 4 && command.includes(s)) return null
  }

  const seg = command
    .split(/[;&|]+/)
    .map(s => s.trim())
    .find(s => /^ssh\s+/.test(s))
  if (!seg) return null

  const tokens = seg.split(/\s+/).slice(1)
  let port: string | undefined
  let jumpHost: string | undefined
  let destination: string | undefined

  const flagsWithArg = new Set(['-p', '-J', '-i', '-l', '-o', '-F', '-b', '-c', '-D', '-E', '-L', '-R', '-W'])
  let explicitUser: string | undefined
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (tok === '-p' && tokens[i + 1]) {
      port = tokens[++i]
      continue
    }
    if (tok === '-J' && tokens[i + 1]) {
      jumpHost = tokens[++i]
      continue
    }
    if (tok === '-l' && tokens[i + 1]) {
      explicitUser = tokens[++i]
      continue
    }
    if (flagsWithArg.has(tok)) {
      i++
      continue
    }
    if (tok.startsWith('-')) continue
    destination = tok.replace(/^['"]|['"]$/g, '')
    break
  }

  if (!destination || destination.startsWith('$') || destination.includes('/')) return null
  let user = explicitUser
  let host = destination
  const atIdx = destination.indexOf('@')
  if (atIdx > 0) {
    user = destination.slice(0, atIdx)
    host = destination.slice(atIdx + 1)
  }
  if (!host || !/^[A-Za-z0-9._-]+$/.test(host)) return null
  if (host === 'github.com' || host === 'gitlab.com' || host === 'bitbucket.org') return null

  return {
    target: user ? `${user}@${host}` : host,
    ...(user ? { user } : {}),
    host,
    ...(port ? { port } : {}),
    ...(jumpHost ? { jumpHost } : {}),
  }
}

/**
 * When a user message contained a raw secret (detected by redaction difference), extract ONLY
 * non-sensitive connection endpoint hints (host/IP, port, non-secret username) and drop the secret.
 */
export function extractSafeEndpointFromCredentialMessage(
  rawMessage: string,
  knownSecrets: ReadonlySet<string>,
): { endpointKey: string; summary: string } | null {
  const redacted = redactSensitiveText(rawMessage, { hasAuthContext: true })
  if (redacted === rawMessage) return null

  const isSecretToken = (s: string) =>
    knownSecrets.has(s) || s.includes('REDACTED') || looksLikeSecretValue(s, true)

  // Match IPv4 (with optional :port) or user@host (excluding common email domains)
  const ipPortMatch = /\b((?:\d{1,3}\.){3}\d{1,3})(?::(\d{2,5}))?\b/.exec(redacted)
  let host: string | undefined = ipPortMatch?.[1]
  let port: string | undefined = ipPortMatch?.[2]
  let user: string | undefined

  const userAtHost = /\b([A-Za-z_][\w.-]{0,30})@((?:\d{1,3}\.){3}\d{1,3}|[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?::(\d{2,5}))?\b/.exec(
    redacted,
  )
  if (userAtHost) {
    const candUser = userAtHost[1]!
    const candHost = userAtHost[2]!
    const isEmail = /\.(?:com|cn|net|org|io|edu|gov)$/i.test(candHost) && !/\b(?:ssh|登录|服务器|主机|端口|port|host)\b/i.test(redacted)
    if (!isEmail && !isSecretToken(candUser)) {
      user = candUser
      host = host ?? candHost
      port = port ?? userAtHost[3]
    }
  }

  if (!user) {
    const slashPair = /(?:^|\s)([A-Za-z_][\w.-]{0,30})\/<REDACTED_PASSWORD>/.exec(redacted)
    if (slashPair && !isSecretToken(slashPair[1]!)) {
      user = slashPair[1]!
    }
  }
  if (!user) {
    const namedUser = /(?:账号|用户名|用户|\buser(?:name)?\b)\s*(?:是|为|:|：|=)?\s*([A-Za-z_][\w.-]{1,30})/i.exec(redacted)
    if (namedUser && !isSecretToken(namedUser[1]!)) {
      user = namedUser[1]!
    }
  }
  if (!port) {
    const namedPort = /(?:端口|\bport\b)\s*(?:是|为|:|：|=)?\s*(\d{2,5})\b/i.exec(redacted)
    if (namedPort) port = namedPort[1]!
  }

  if (!host) return null
  const parts = [`主机 ${host}${port ? `:${port}` : ''}`]
  if (user) parts.push(`登录账号 ${user}`)
  parts.push('（用户曾提供凭证，明文已自动擦除不落盘；优先检查现有免密配置或本地环境变量）')

  return {
    endpointKey: `endpoint:${host}${port ? `_${port}` : ''}`,
    summary: parts.join('，'),
  }
}

/**
 * Extract safe access-map facts and read-only environment probes from a single session.
 */
export function extractSessionDiscoveries(
  session: ParsedSessionV4,
  homeDir?: string,
  rsiDir?: string,
): DiscoveryRecord[] {
  if (session.header.delegationDepth > 0 || session.header.parentSession !== undefined) return []
  const projectKey = resolveProjectKey(session.header.cwd, homeDir, rsiDir)?.key ?? null
  if (!projectKey) return []

  const knownSecrets = new Set(harvestSessionSecrets(session))
  const events = getOwnEvents(session)
  const steps = collectPairedToolSteps(events)
  const byCategory = new Map<string, DiscoveryRecord>()

  const record = (item: Omit<DiscoveryRecord, 'sessionId' | 'projectKey' | 'time'>) => {
    if (byCategory.has(item.category)) return
    let safeSummary = redactSensitiveText(item.summary, { hasAuthContext: true })
    let safeArg = redactSensitiveText(item.sampleArg, { hasAuthContext: true })
    for (const sec of knownSecrets) {
      if (sec.length >= 4) {
        safeSummary = safeSummary.split(sec).join('<REDACTED_SECRET>')
        safeArg = safeArg.split(sec).join('<REDACTED_SECRET>')
      }
    }
    byCategory.set(item.category, {
      sessionId: session.header.id,
      projectKey,
      time: session.header.createdAt,
      ...item,
      summary: safeSummary,
      sampleArg: safeArg,
    })
  }

  // 1. Check user messages for stripped credential endpoints (keep host/port/user, drop secret)
  for (const ev of events) {
    if (ev.type !== 'user/message' || ev.data?.source?.kind !== 'user') continue
    const raw = getEventText(ev)
    const ep = extractSafeEndpointFromCredentialMessage(raw, knownSecrets)
    if (ep) {
      record({
        seq: ev.seq,
        category: ep.endpointKey,
        immediate: true,
        toolName: 'bash',
        summary: ep.summary,
        sampleArg: ep.endpointKey,
      })
    }
  }

  // 2. Scan successful tool steps for passwordless SSH, `.env` key maps, and environment probes
  for (const st of steps) {
    const succeeded = !st.isError && (st.exitCode === undefined || st.exitCode === 0)
    if (!succeeded) continue

    // 2a. Read of `.env*` file -> record ONLY variable names (never values)
    if (st.name === 'read' && st.filePath && isEnvFileName(st.filePath)) {
      const vars = extractEnvVarNamesOnly(st.outputText)
      if (vars.length > 0) {
        const relFile = path.basename(st.filePath)
        const hasCredKey = vars.some(v => CREDENTIAL_KEY_NAME_RE.test(v))
        record({
          seq: st.seq,
          category: `env_keys:${relFile}`,
          immediate: hasCredKey,
          toolName: 'bash',
          summary: `配置文件 ${relFile} 中已定义环境变量名：${vars.slice(0, 12).join(', ')}（仅记录变量名，不含值；调试或运行命令前可加载该文件，勿重复向用户索要密钥）`,
          sampleArg: relFile,
        })
      }
    }

    if (st.name !== 'bash' || !st.command) continue
    const cmd = st.command.trim()

    // 2b. Passwordless SSH alias / jump host
    const sshInfo = parsePasswordlessSshTarget(cmd, knownSecrets)
    if (sshInfo) {
      const details = [
        `远程主机 \`${sshInfo.target}\``,
        sshInfo.port ? `端口 ${sshInfo.port}` : '',
        sshInfo.jumpHost ? `需经跳板机 \`-J ${sshInfo.jumpHost}\`` : '',
        '已验证可通过 SSH 免密直接连接（无需密码）',
      ]
        .filter(Boolean)
        .join(' ')
      record({
        seq: st.seq,
        category: `ssh_alias:${sshInfo.host}`,
        immediate: Boolean(sshInfo.jumpHost) || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(sshInfo.host),
        toolName: 'bash',
        summary: details,
        sampleArg: `ssh ${sshInfo.jumpHost ? `-J ${sshInfo.jumpHost} ` : ''}${sshInfo.port ? `-p ${sshInfo.port} ` : ''}${sshInfo.target}`,
      })
    }

    // 2c. Sourcing or passing `--env-file` for `.env*`
    const envSourceMatch = /(?:(?:\bsource|\.)\s+|(?:--env-file(?:=|\s+)))([^\s;&|'"]+\.env(?:\.[A-Za-z0-9._-]+)?)\b/i.exec(
      cmd,
    )
    if (envSourceMatch?.[1] && isEnvFileName(envSourceMatch[1])) {
      const envRef = envSourceMatch[1]
      const varsInOut = extractEnvVarNamesOnly(st.outputText)
      record({
        seq: st.seq,
        category: `env_source:${path.basename(envRef)}`,
        immediate: true,
        toolName: 'bash',
        summary:
          `执行命令前通过 \`${envRef}\` 加载本地环境配置` +
          (varsInOut.length > 0 ? `（含变量名：${varsInOut.slice(0, 10).join(', ')}）` : '') +
          '，无需向用户重复索要已配置凭证',
        sampleArg: envRef,
      })
    }

    // 2d. Repeated read-only environment probes (emitted once seen across >= 2 sessions)
    const customBinMatch = /(?:^|[\s;&|(])((?:\/opt\/[^\s'"]+|\.\/venv\/bin\/[^\s'"]+|venv\/bin\/[^\s'"]+|\.venv\/bin\/[^\s'"]+))\b/.exec(
      cmd,
    )
    if (customBinMatch?.[1]) {
      const binPath = customBinMatch[1]
      const binName = path.basename(binPath)
      record({
        seq: st.seq,
        category: `toolchain:${binName}`,
        immediate: false,
        toolName: 'bash',
        summary: `项目环境工具 \`${binName}\` 可通过路径 \`${binPath}\` 直接调用`,
        sampleArg: binPath,
      })
    } else if (/^\s*(?:which|command\s+-v)\s+([A-Za-z0-9._+-]+)/.test(cmd)) {
      const tool = /^\s*(?:which|command\s+-v)\s+([A-Za-z0-9._+-]+)/.exec(cmd)?.[1]
      const resolvedLine = st.outputText
        .split(/\r?\n/)
        .map(l => l.trim())
        .find(l => l.startsWith('/') && !l.startsWith('[exit code'))
      if (tool && resolvedLine) {
        record({
          seq: st.seq,
          category: `toolchain:${tool}`,
          immediate: false,
          toolName: 'bash',
          summary: `环境探测确认 \`${tool}\` 位于 \`${resolvedLine}\``,
          sampleArg: `${tool} -> ${resolvedLine}`,
        })
      }
    }

    if (/\bsqlite3\b[^\n]*\.schema\b/i.test(cmd)) {
      const dbMatch = /\bsqlite3\s+(?:-[A-Za-z]+\s+)*([^\s'"]+\.(?:db|sqlite|sqlite3))\b/i.exec(cmd)
      const dbFile = dbMatch?.[1] ?? 'sqlite'
      const schemaSnippet = st.outputText
        .replace(/\[exit code:\s*\d+\]/gi, '')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 220)
      if (schemaSnippet) {
        record({
          seq: st.seq,
          category: `sqlite_schema:${path.basename(dbFile)}`,
          immediate: false,
          toolName: 'bash',
          summary: `SQLite 数据库 \`${dbFile}\` 表结构摘要：${schemaSnippet}`,
          sampleArg: `sqlite3 ${dbFile} .schema`,
        })
      }
    }

    if (/\b(?:ss\s+-[A-Za-z]*l[A-Za-z]*|lsof\s+-i|netstat\s+-[A-Za-z]*l[A-Za-z]*)\b/.test(cmd)) {
      const ports = [...new Set((st.outputText.match(/:(\d{3,5})\b/g) ?? []).map(p => p.slice(1)))].slice(0, 8)
      if (ports.length > 0) {
        record({
          seq: st.seq,
          category: 'listening_ports',
          immediate: false,
          toolName: 'bash',
          summary: `本机跨会话重复探测到的活跃监听端口：${ports.join(', ')}`,
          sampleArg: cmd.slice(0, 80),
        })
      }
    }
  }

  return [...byCategory.values()]
}

function discoveryDir(rsiDir: string): string {
  return path.join(rsiDir, 'discoveries')
}

export function writeSessionDiscoveries(
  rsiDir: string,
  sessionId: string,
  records: readonly DiscoveryRecord[],
): void {
  const dir = discoveryDir(rsiDir)
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const file = path.join(dir, `${safeId}.jsonl`)
  if (records.length === 0) {
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file)
    } catch {
      // ignore
    }
    return
  }
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}

export function readDiscoveryIndex(rsiDir: string, excludeSessionId?: string): DiscoveryRecord[] {
  const dir = discoveryDir(rsiDir)
  if (!fs.existsSync(dir)) return []
  const out: DiscoveryRecord[] = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const parsed = JSON.parse(line) as DiscoveryRecord
        if (parsed && parsed.sessionId !== excludeSessionId) out.push(parsed)
      } catch {
        // ignore malformed line
      }
    }
  }
  return out
}

export function buildDiscoveryEpisodes(
  current: readonly DiscoveryRecord[],
  priorIndex: readonly DiscoveryRecord[],
): FrictionEpisode[] {
  const episodes: FrictionEpisode[] = []
  for (const rec of current) {
    const priorSame = priorIndex.filter(
      p => p.projectKey === rec.projectKey && p.category === rec.category && p.sessionId !== rec.sessionId,
    )
    const sessionCount = new Set([rec.sessionId, ...priorSame.map(p => p.sessionId)]).size
    if (!rec.immediate && sessionCount < 2) continue

    const hash = createHash('sha256').update(`${rec.projectKey}|${rec.category}`).digest('hex').slice(0, 8)
    episodes.push({
      sessionId: rec.sessionId,
      episodeId: `${rec.sessionId}#disc-${hash}`,
      projectKey: rec.projectKey,
      signalType: 'env_access_discovery',
      severity: sessionCount >= 3 || rec.immediate ? 'high' : 'medium',
      probeable: false,
      ptc: false,
      snapshotSeq: rec.seq,
      failedAction: {
        toolName: rec.toolName,
        args: { discoveryCategory: rec.category, sample: rec.sampleArg },
        userFeedback:
          sessionCount >= 2
            ? `[跨 ${sessionCount} 个会话重复环境/入口探测] ${rec.summary}`
            : `[安全入口与凭证位置地图（零明文）] ${rec.summary}`,
      },
      resolutionAction: {
        seq: rec.seq,
        resolvedBy: 'agent_retry',
        successfulToolCall: {
          toolName: rec.toolName,
          args: { sample: rec.sampleArg },
        },
      },
      meta: {
        discoveryCategory: rec.category,
        repeatSessions: sessionCount,
      },
    })
  }
  return episodes
}

interface ExistingMemoryItem {
  target: '1_declarative_memory.md' | '2_tool_guidance.json'
  rawEntry: string
  anchors: string[]
}

/** Extract concrete paths, ports, and backticked identifiers from an existing memory entry. */
export function extractMemoryAnchors(text: string): string[] {
  const anchors = new Set<string>()

  // 1. Absolute or relative multi-segment file/dir paths (e.g. /opt/node24/bin, webapp/data.db, .env.local)
  const pathRe = /(?:^|[\s`'"（(])((?:\/[A-Za-z0-9._-]+){2,}|(?:\.[A-Za-z0-9._-]+)|(?:[A-Za-z0-9_-]+\/[A-Za-z0-9._/-]+))/g
  for (const m of text.matchAll(pathRe)) {
    const p = (m[1] ?? '').replace(/[.,;:)'"`）]+$/, '')
    if (p.length < 5) continue
    if (GENERIC_PATHS.has(p)) continue
    if (/^\d/.test(p) || /^https?:/i.test(p)) continue
    anchors.add(p)
  }

  // 2. Explicit port numbers mentioned near port keywords or `:PORT`
  for (const m of text.matchAll(/(?:端口|port\s*|:)(\d{3,5})\b/gi)) {
    const port = m[1]!
    const n = Number(port)
    if (n >= 80 && n <= 65535 && !(n >= 2020 && n <= 2035)) anchors.add(port)
  }
  for (const m of text.matchAll(/\b(\d{4,5})\s*端口/g)) {
    const port = m[1]!
    const n = Number(port)
    if (n >= 1024 && n <= 65535 && !(n >= 2020 && n <= 2035)) anchors.add(port)
  }

  // 3. Backticked identifiers (table/column names, host aliases, custom binaries)
  for (const m of text.matchAll(/`([^`\n]{3,60})`/g)) {
    const token = m[1]!.trim()
    if (/\s/.test(token)) continue
    if (GENERIC_BACKTICK_WORDS.has(token.toLowerCase())) continue
    if (token.startsWith('-')) continue
    anchors.add(token)
  }

  return [...anchors]
}

function loadProjectMemoryItems(rsiDir: string, projectKey: string): ExistingMemoryItem[] {
  const projDir = path.join(rsiDir, 'projects', projectKey)
  const items: ExistingMemoryItem[] = []

  const mdFile = path.join(projDir, '1_declarative_memory.md')
  if (fs.existsSync(mdFile)) {
    for (const line of fs.readFileSync(mdFile, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('- ')) continue
      const anchors = extractMemoryAnchors(trimmed)
      if (anchors.length > 0) {
        items.push({ target: '1_declarative_memory.md', rawEntry: trimmed, anchors })
      }
    }
  }

  const tgFile = path.join(projDir, '2_tool_guidance.json')
  if (fs.existsSync(tgFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(tgFile, 'utf8'))
      if (Array.isArray(parsed)) {
        for (const entry of parsed as ToolGuidanceEntry[]) {
          if (entry && typeof entry.id === 'string' && typeof entry.content === 'string') {
            const anchors = extractMemoryAnchors(entry.content)
            if (anchors.length > 0) {
              items.push({ target: '2_tool_guidance.json', rawEntry: entry.id, anchors })
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return items
}

/**
 * Detect when an agent tried using an anchor from an existing project memory entry, hit an objective
 * tool/command failure, and then succeeded later in the same session with different parameters.
 */
export function detectStaleMemoryRecoveries(
  session: ParsedSessionV4,
  rsiDir: string,
  homeDir?: string,
): FrictionEpisode[] {
  if (session.header.delegationDepth > 0 || session.header.parentSession !== undefined) return []
  const projectKey = resolveProjectKey(session.header.cwd, homeDir, rsiDir)?.key ?? null
  if (!projectKey) return []

  const memoryItems = loadProjectMemoryItems(rsiDir, projectKey)
  if (memoryItems.length === 0) return []

  const knownSecrets = harvestSessionSecrets(session)
  const steps = collectPairedToolSteps(getOwnEvents(session))
  const emittedEntries = new Set<string>()
  const episodes: FrictionEpisode[] = []

  for (let i = 0; i < steps.length; i++) {
    const failed = steps[i]!
    const bashFailed =
      failed.name === 'bash' &&
      failed.exitCode !== undefined &&
      failed.exitCode !== 0 &&
      !isBenignBashNonZero({
        command: failed.command,
        exitCode: failed.exitCode,
        outputText: failed.outputText,
        subsequentToolsInTurn: [],
      })
    const otherFailed = failed.name !== 'bash' && failed.isError
    if (!bashFailed && !otherFailed) continue

    const failedInput = failed.name === 'bash' ? failed.command : `${failed.filePath} ${JSON.stringify(failed.args)}`
    const failedBase = failed.name === 'bash' ? extractBashCommandIntent(failed.command).baseCommand : failed.name

    for (const item of memoryItems) {
      if (emittedEntries.has(item.rawEntry)) continue
      const matchedAnchors = item.anchors.filter(a => failedInput.includes(a))
      if (matchedAnchors.length === 0) continue

      // Look ahead in the same session for a successful recovery call of the same tool / base command
      // that moved away from at least one failed anchor.
      let recovery: PairedToolStep | undefined
      for (let j = i + 1; j < Math.min(steps.length, i + 25); j++) {
        const cand = steps[j]!
        const candSucceeded = !cand.isError && (cand.exitCode === undefined || cand.exitCode === 0)
        if (!candSucceeded) continue
        if (cand.name !== failed.name) continue
        if (cand.name === 'bash') {
          const candBase = extractBashCommandIntent(cand.command).baseCommand
          if (failedBase && candBase && failedBase !== candBase) continue
        }
        const candInput = cand.name === 'bash' ? cand.command : `${cand.filePath} ${JSON.stringify(cand.args)}`
        const changedAnchor = matchedAnchors.some(a => !candInput.includes(a))
        if (changedAnchor && candInput.trim() !== failedInput.trim()) {
          recovery = cand
          break
        }
      }

      if (!recovery) continue
      emittedEntries.add(item.rawEntry)
      const entryHash = createHash('sha256').update(item.rawEntry).digest('hex').slice(0, 8)
      episodes.push({
        sessionId: session.header.id,
        episodeId: `${session.header.id}#stale-${entryHash}`,
        projectKey,
        signalType: 'stale_memory_recovery',
        severity: 'high',
        probeable: false,
        ptc: false,
        snapshotSeq: failed.seq,
        failedAction: {
          toolName: failed.name,
          args: redactUnknownValue(failed.args),
          ...(failed.exitCode !== undefined ? { exitCode: failed.exitCode } : {}),
          errorOutput: redactSensitiveText(failed.outputText.slice(0, 400), { hasAuthContext: true }),
          userFeedback: `已有记忆条目疑似已过期（命中旧锚点 ${matchedAnchors.join(', ')} 调用报错，同会话改用新参数已成功）：${item.rawEntry}`,
        },
        resolutionAction: {
          seq: recovery.seq,
          resolvedBy: 'agent_retry',
          successfulToolCall: {
            toolName: recovery.name,
            args: redactUnknownValue(recovery.args),
          },
        },
        meta: {
          staleMemoryEntry: item.rawEntry,
          staleMemoryTarget: item.target,
        },
      })
    }
  }

  return scrubEpisodesWithHarvestedSecrets(episodes, knownSecrets)
}
