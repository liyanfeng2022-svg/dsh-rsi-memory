/**
 * Session-level Known Secret Harvester & Global Scrubbing (Stage 2.0a, Section 6.5).
 *
 * When reading a session, harvests suspected secrets from four high-confidence sources:
 * 1. Values piped into `sudo -S` or `ssh` (`printf 'pass\n' | sudo -S`, `echo 'pass' | sudo -S`)
 * 2. Values echoed inside askpass scripts (`cat > /tmp/askpass.sh ... echo 'secret'`, `echo "echo 'secret'" > ...askpass...`)
 * 3. Values assigned to password/secret variables (`PW=...`, `PASSWORD=...`, `PW=$(... || echo 'secret')`, `sshpass -p ...`, or JSON args with secret keys)
 * 4. Standalone credential messages sent by the user under authentication context (`hasAuthContext`)
 * 5. Where a password stands in a command or next to an account in chat (`secret-detect.ts`)
 *
 * Then replaces every occurrence of any harvested secret across ALL fields of ALL `FrictionEpisode`s
 * in that session, even when the secret later appears in an irregular format (e.g. echoed raw in an error message).
 */

import type { ParsedSessionV4, SessionEventRow } from '../sessions/reader.ts'
import type { FrictionEpisode } from '../types.ts'
import { loginNames } from './logins.ts'
import { isStandalonePasswordMessage, looksLikeSecretValue } from './redact.ts'
import { chatSecrets, commandSecrets, LOGIN_COMMAND, statedSecrets, suspects } from './secret-detect.ts'

const NON_SECRET_PLACEHOLDERS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'none',
  'nil',
  'empty',
  'string',
  'number',
  'boolean',
  'password',
  'passwd',
  'secret',
  'token',
  'continue',
  '继续',
  '好的',
])

function stripOuterQuotes(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function normalizeHarvestedCandidate(raw: string): string | null {
  let val = stripOuterQuotes(raw)
  // Strip trailing escaped newline (\n or \r\n) often used in `printf 'pass\n' | sudo -S`
  val = val.replace(/(?:\\r)?\\n$/, '')
  // Strip printf format string remnants if someone wrote `printf '%s\n' 'pass'` -> handled separately,
  // but ignore pure format specifiers like `%s` or `%s\n`
  if (/^%[sdx]$/i.test(val)) return null
  val = val.trim()

  // Minimum length 4 to avoid replacing short common substrings across the episode
  if (val.length < 4 || val.length > 128) return null
  if (val.startsWith('<REDACTED')) return null
  // Ignore shell variable expansions (`$PW`, `${PW}`, `$(...)`)
  if (val.startsWith('$') || val.includes('$(')) return null
  // Ignore pure digits or numeric sizes
  if (/^\d+(?:\.\d+)?[kmgt]?b?$/i.test(val)) return null
  // Ignore file paths or URLs
  if (val.startsWith('/') || val.startsWith('./') || val.startsWith('../') || val.startsWith('~/')) {
    return null
  }
  if (/^[a-z]+:\/\//i.test(val)) return null
  // Ignore strings containing whitespace or CJK characters
  if (/\s/.test(val) || /[㐀-鿿]/.test(val)) return null
  if (NON_SECRET_PLACEHOLDERS.has(val.toLowerCase())) return null

  return val
}

function getEventText(ev: SessionEventRow): string {
  const content = ev.data?.content ?? ev.data?.message?.content
  if (!Array.isArray(content)) return ''
  return content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('')
}

/**
 * Extract suspected secret literals from a shell command or text string covering Categories 1, 2, and 3.
 */
export function harvestSecretsFromCommandOrText(text: string, out: Set<string>): void {
  if (!text) return

  const addCandidate = (raw: string | undefined) => {
    if (!raw) return
    const norm = normalizeHarvestedCandidate(raw)
    if (norm) out.add(norm)
  }

  // 1a. printf 'pass\n' | sudo -S or echo 'pass' | sudo -S
  const sudoPipeRe =
    /(?:printf|echo)\s+(?:-[neE]+\s+)?(?:['"]%s\\n['"]\s+)?(['"][^'"\n]+['"]|\S+)\s*\|\s*(?:[^|]*?\bsudo\b[^|]*?-S|\bssh\b)/gi
  for (const m of text.matchAll(sudoPipeRe)) {
    addCandidate(m[1])
  }

  // 2a. Heredoc or redirect creating an askpass script: cat > /tmp/askpass.sh <<'EOF' ... echo 'secret'
  const askpassHeredocRe =
    /\b(?:cat|tee)\b[^\n]*?\baskpass[^\n]*?\n(?:(?:#!|\s*set\s|\s*#)[^\n]*\n)*\s*(?:echo|printf)\s+(?:-[neE]+\s+)?(['"][^'"\n]+['"]|[^\s'"|;&><]+)/gi
  for (const m of text.matchAll(askpassHeredocRe)) {
    addCandidate(m[1])
  }

  // 2b. Single-line creation of an askpass script: echo "echo 'secret'" > /tmp/askpass.sh
  const askpassSingleRe =
    /\b(?:echo|printf)\s+['"]?(?:#![^\n]*\\n\s*)?(?:echo|printf)\s+(?:-[neE]+\s+)?(['"][^'"\n]+['"]|[^\s'"|;&><]+)['"]?\s*>+?\s*\S*askpass\S*/gi
  for (const m of text.matchAll(askpassSingleRe)) {
    addCandidate(m[1])
  }

  // 2c. Any script text mentioning askpass that has shebang + echo
  if (/askpass/i.test(text)) {
    const askpassShebangRe =
      /#![^\n]+\n(?:(?:\s*set\s|\s*#)[^\n]*\n)*\s*(?:echo|printf)\s+(?:-[neE]+\s+)?(['"][^'"\n]+['"]|[^\s'"|;&><]+)/gi
    for (const m of text.matchAll(askpassShebangRe)) {
      addCandidate(m[1])
    }
  }

  // 3a. Fallback password assignment in command substitution: PW=$(... || echo 'secret')
  const fallbackVarRe =
    /\b[A-Za-z0-9_]*(?:PW|PASS|PASSWD|PASSWORD|SECRET|TOKEN|KEY)[A-Za-z0-9_]*\s*=\s*\$\([^)\n]*?\b(?:echo|printf)\s+(?:-[neE]+\s+)?(['"][^'"\n]+['"]|[^\s)'";&|]+)/gi
  for (const m of text.matchAll(fallbackVarRe)) {
    addCandidate(m[1])
  }

  // 3b. Fallback echo after reading a password/secret file or keychain: cat .../.deploy/pass || echo 'secret'
  const fallbackCatRe =
    /\b(?:cat|head|tail|security)\b[^\n|]*?(?:pass|pw|secret|token|keychain)[^\n|]*?\|\|\s*(?:echo|printf)\s+(?:-[neE]+\s+)?(['"][^'"\n]+['"]|[^\s)'";&|]+)/gi
  for (const m of text.matchAll(fallbackCatRe)) {
    addCandidate(m[1])
  }

  // 3c. sshpass -p 'secret'
  const sshpassRe = /\bsshpass\s+-p\s*(['"][^'"]+['"]|\S+)/gi
  for (const m of text.matchAll(sshpassRe)) {
    addCandidate(m[1])
  }

  // 3d. Direct variable assignment to password-like variable: PASSWORD='...', PW='...', SUDO_PASS='...'
  const envAssignRe =
    /\b(?:[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SUDO_PASS|SSH_PASS|DB_PASS|PG_PASS|REDIS_PASS|BASIC_PASS|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_TOKEN|BEARER_TOKEN)[A-Za-z0-9_]*|PW)\s*=\s*(?!['"]?\$(?:\(|[A-Za-z_{])|\d+\b|[A-Za-z_$][A-Za-z0-9_$]*\s*(?:\.|\[|\())(['"][^'"\n]+['"]|[^\s;&|)'"\[\].]+)/gi
  for (const m of text.matchAll(envAssignRe)) {
    addCandidate(m[1])
  }

  // 3e. Natural-language secret statement: "密码是 xxx", "password: xxx"
  const nlSecretRe =
    /(密码|口令|密钥|\b(?:password|passwd|pwd|token|secret|api[_ ]?key|apikey)\b)(\s*(?:是|为|:|：|=)\s*|\s+is\s+|\s+)(['"`]?)([^\s'"`，。,;；)]+)\3/gi
  for (const m of text.matchAll(nlSecretRe)) {
    const connector = m[2] ?? ''
    const rawVal = (m[4] ?? '').replace(/[.。]+$/, '')
    const strict = connector.trim().length === 0
    if (looksLikeSecretValue(rawVal, strict)) {
      addCandidate(rawVal)
    }
  }
}

function harvestSecretsFromObject(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    harvestSecretsFromCommandOrText(value, out)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      harvestSecretsFromObject(item, out)
    }
    return
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(?:password|passwd|secret|token|api_?key|private_?key|pw)$/i.test(k) && typeof v === 'string') {
        const norm = normalizeHarvestedCandidate(v)
        if (norm) out.add(norm)
      } else {
        harvestSecretsFromObject(v, out)
      }
    }
  }
}

/**
 * Scan all events in a session and collect known secret strings from the 4 categories:
 * 1. `sudo -S` / `ssh` piped values
 * 2. `askpass` script echoed values
 * 3. Password/secret variable assignments
 * 4. Standalone user credential messages under authentication context
 */
export function harvestSessionSecrets(session: ParsedSessionV4): string[] {
  const secrets = new Set<string>()
  const events = session.events

  const commandOf = (ev: SessionEventRow): string => {
    if (ev.type !== 'tool/call' || ev.data?.name !== 'bash') return ''
    try {
      const args = typeof ev.data.arguments === 'string' ? JSON.parse(ev.data.arguments) : ev.data.arguments
      return typeof args?.command === 'string' ? args.command : ''
    } catch {
      return ''
    }
  }
  const commands = events.map(commandOf).filter(Boolean)
  const names = new Set(commands.filter(c => /\b(?:ssh|scp|sftp)\b/.test(c)).flatMap(loginNames))
  for (const command of commands) for (const s of [...commandSecrets(command), ...statedSecrets(command), ...suspects(command), ...suspects(command, LOGIN_COMMAND)]) if (!names.has(s)) secrets.add(s)
  const loggingIn = commands.some(c => /\b(?:ssh|scp|sftp|sshpass)\b/.test(c))

  let turnHasAuthContext = false

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!

    if (ev.type === 'turn/start') {
      turnHasAuthContext = false
    }

    if (ev.type === 'tool/call') {
      const rawArgs =
        typeof ev.data?.arguments === 'string'
          ? ev.data.arguments
          : JSON.stringify(ev.data?.arguments ?? {})
      if (/\b(?:sudo|ssh|askpass|sshpass|password|passwd|login)\b|密码/i.test(rawArgs)) {
        turnHasAuthContext = true
      }
      if (typeof ev.data?.arguments === 'string') {
        try {
          const parsed = JSON.parse(ev.data.arguments)
          harvestSecretsFromObject(parsed, secrets)
        } catch {
          harvestSecretsFromCommandOrText(ev.data.arguments, secrets)
        }
      } else {
        harvestSecretsFromObject(ev.data?.arguments, secrets)
      }
    } else if (ev.type === 'tool/result') {
      const outText = getEventText(ev)
      if (/\b(?:sudo|ssh|askpass|sshpass|password|passwd|permission denied|authentication failure)\b|密码/i.test(outText)) {
        turnHasAuthContext = true
      }
      harvestSecretsFromCommandOrText(outText, secrets)
    } else if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
      const userText = getEventText(ev)
      if (isStandalonePasswordMessage(userText, turnHasAuthContext)) {
        const norm = normalizeHarvestedCandidate(userText)
        if (norm) secrets.add(norm)
      } else {
        harvestSecretsFromCommandOrText(userText, secrets)
        for (const s of [...chatSecrets(userText, names), ...commandSecrets(userText)]) secrets.add(s)
        // While logging in, a short message may hold the password without saying so.
        if (loggingIn && userText.length < 200) for (const s of suspects(userText, /^/)) if (s.length >= 8 && !names.has(s)) secrets.add(s)
      }
      // Reset auth context after inspecting the user's response
      turnHasAuthContext = false
    }
  }

  // Sort longest first so substring secrets don't partially corrupt longer secrets during replacement
  return [...secrets].sort((a, b) => b.length - a.length)
}

function replaceKnownSecretsInString(input: string, secrets: readonly string[]): string {
  if (!input || secrets.length === 0) return input
  let out = input
  for (const secret of secrets) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join('<REDACTED_PASSWORD>')
    }
  }
  return out
}

export function replaceKnownSecretsInValue<T>(value: T, secrets: readonly string[]): T {
  if (secrets.length === 0) return value
  if (typeof value === 'string') {
    return replaceKnownSecretsInString(value, secrets) as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map(item => replaceKnownSecretsInValue(item, secrets)) as unknown as T
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = replaceKnownSecretsInValue(v, secrets)
    }
    return out as unknown as T
  }
  return value
}

/**
 * Scrub all harvested session secrets from every field of every `FrictionEpisode`.
 */
export function scrubEpisodesWithHarvestedSecrets(
  episodes: readonly FrictionEpisode[],
  secrets: readonly string[],
): FrictionEpisode[] {
  if (secrets.length === 0 || episodes.length === 0) {
    return [...episodes]
  }
  return episodes.map(ep => replaceKnownSecretsInValue(ep, secrets))
}
