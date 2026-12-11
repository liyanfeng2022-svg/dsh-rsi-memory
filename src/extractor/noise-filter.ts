/**
 * Noise filter for non-zero exit codes in bash commands (Section 5, Step 1)
 * and strict command retry chain matcher (P0 #1, P1 #8, P1 #11).
 */

export interface BashCallContext {
  command: string
  exitCode: number
  outputText: string
  /** Tool names called in the immediately following steps of the same turn */
  subsequentToolsInTurn: string[]
}

const BENIGN_EXIT1_LAST_SEGMENT_PATTERNS: RegExp[] = [
  /^\s*(rg|grep|egrep|fgrep)\b/,
  /\|\s*(rg|grep|egrep|fgrep)\b[^|]*$/,
  /^\s*git\s+(diff|status|ls-files|check-ignore|rev-parse|show-ref|branch)\b/,
  /^\s*(test|\[|\[\[)\s+/,
  /^\s*(pgrep|pkill|lsof|fuser|which|type|command\s+-v)\b/,
  /\|\s*(pgrep|lsof|which|grep|rg)\b[^|]*$/,
  /^\s*(diff|cmp)\s+/,
  /^\s*(find|fd)\b/,
  /^\s*(curl|nc|ncat|ping)\b/,
]

const TEST_RUNNER_PATTERNS: RegExp[] = [
  /\b(pytest|vitest|jest|mocha|cargo\s+test|go\s+test|unittest|pnpm\s+(run\s+)?test|npm\s+test|node\s+.*--test|godot.*test)\b/i,
]

/**
 * Parse `[exit code: N]` appended by dsh bash tool in output text.
 * Uses the LAST occurrence in `outputText` because long outputs offloaded to disk
 * append "Use read with offset/limit..." after `[exit code: N]` (P1 #8).
 */
export function parseBashExitCode(outputText: string): number | undefined {
  const matches = [...outputText.matchAll(/\[exit code:\s*(-?\d+)\]/g)]
  if (matches.length === 0) return undefined
  const lastMatch = matches[matches.length - 1]!
  const code = Number.parseInt(lastMatch[1]!, 10)
  return Number.isNaN(code) ? undefined : code
}

/**
 * Split a compound shell command on top-level `;`, `&&`, or `\n` (outside quotes)
 * and return the trimmed segments.
 */
export function splitTopLevelShellSegments(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      current += ch
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === ';' || ch === '\n') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      continue
    }
    if (ch === '&' && command[i + 1] === '&') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      i++
      continue
    }
    current += ch
  }
  if (current.trim()) segments.push(current.trim())
  return segments
}

/**
 * Determine if a non-zero bash exit code is benign (normal exploration / TDD red phase)
 * and should NOT be counted as a friction signal on its own.
 * Checks only the LAST segment of a compound command against `BENIGN_EXIT1_LAST_SEGMENT_PATTERNS` (P1 #11).
 */
export function isBenignBashNonZero(ctx: BashCallContext): boolean {
  const { command, exitCode, subsequentToolsInTurn } = ctx
  if (exitCode === 0) return true

  const segments = splitTopLevelShellSegments(command)
  const lastSegment = segments[segments.length - 1] ?? command.trim()

  // Exit code 1 from search / conditional / git-diff probes in the last segment
  if (exitCode === 1) {
    for (const pattern of BENIGN_EXIT1_LAST_SEGMENT_PATTERNS) {
      if (pattern.test(lastSegment)) {
        return true
      }
    }
  }

  // TDD normal red-green flow: test runner fails (exit 1 or 2), followed by edit/write
  if (exitCode === 1 || exitCode === 2) {
    const isTestCommand = TEST_RUNNER_PATTERNS.some(p => p.test(lastSegment) || p.test(command))
    if (isTestCommand && subsequentToolsInTurn.some(t => t === 'edit' || t === 'write' || t === 'str_replace_editor')) {
      return true
    }
  }

  return false
}

export interface BashCommandIntent {
  /** Normalized primary executable (e.g. 'pytest', 'git', 'pip') */
  baseCommand: string
  /** Optional subcommand for multi-subcommand CLIs (e.g. 'git commit', 'docker exec', 'npm run') */
  subCommand: string
  /** Specific script path or primary target arguments (excluding flags and `/tmp/` throwaway scripts) */
  targetTokens: string[]
  /** Full normalized command after stripping `cd ... &&` and env vars */
  normalizedCommand: string
  /** Leading runner wrapper (e.g. 'uv run', 'poetry run', 'venv/bin/', 'npx', 'sudo') */
  wrapperPrefix: string
  /** Whether the command runs a temporary throwaway script under `/tmp/` or `mktemp` (code bug, not harness friction) */
  isTempScriptExecution: boolean
}

const GENERIC_EXPLORATION_COMMANDS = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'echo',
  'printf',
  'pwd',
  'cd',
  'find',
  'grep',
  'rg',
  'sed',
  'awk',
  'wc',
  'sort',
  'uniq',
  'cut',
  'tr',
  'stat',
  'file',
  'sleep',
  'true',
  'false',
  'mkdir',
  'rm',
  'cp',
  'mv',
  'chmod',
  'ps',
  'top',
  'df',
  'du',
  'free',
  'uname',
  'whoami',
  'id',
  'date',
])

const SUBCOMMAND_CLIS = new Set([
  'git',
  'docker',
  'kubectl',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'cargo',
  'go',
  'uv',
  'pip',
  'pip3',
  'poetry',
  'conda',
  'systemctl',
  'brew',
  'apt',
  'apt-get',
])

/**
 * Extract the normalized executable/intent of a bash command to detect genuine
 * "command retry chains" (same command intent retried with different wrapper/flags/path).
 */
export function extractBashCommandIntent(command: string): BashCommandIntent {
  const empty: BashCommandIntent = {
    baseCommand: '',
    subCommand: '',
    targetTokens: [],
    normalizedCommand: '',
    wrapperPrefix: '',
    isTempScriptExecution: false,
  }

  // Strip leading `cd ... &&` or `export ... &&` or `VAR=val ;`
  let cleaned = command
    .trim()
    .replace(/^(?:(?:cd|export)\s+[^;&|\n]+(?:\s*&&|\s*;)\s*)+/, '')
    .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)(?:\s*&&|\s*;|\s+))+/, '')
    .trim()

  // Ignore inline heredoc / multiline scripts / loops / ssh remote exploration / variable-echo inspection
  if (
    cleaned.includes('<<') ||
    cleaned.includes('\n') ||
    /^(for|while|if|case|ssh|scp|rsync|source|\.)\b/.test(cleaned) ||
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(cleaned)
  ) {
    return empty
  }

  // Detect `/tmp/...` or `/var/folders/...` temporary script execution (model debugging its own temp script)
  if (/(\/tmp\/|\/private\/tmp\/|mktemp)\S*\.(py|sh|js|ts|mjs|rb|pl)\b/.test(cleaned)) {
    return { ...empty, isTempScriptExecution: true }
  }

  // Extract wrapper prefixes (sudo, env, uv run, poetry run, pnpm exec, npx, venv/bin/..., python -m)
  let wrapperPrefix = ''
  const wrapperMatch = cleaned.match(
    /^((?:sudo\s+|env\s+)?(?:uv\s+run\s+|poetry\s+run\s+|pnpm\s+(?:run|exec)\s+|npx\s+|bunx\s+|(?:\.?\/?(?:[\w.-]+\/)*venv\/bin\/)|python3?\s+-m\s+))+/,
  )
  if (wrapperMatch) {
    wrapperPrefix = wrapperMatch[0]!.trim()
    cleaned = cleaned.slice(wrapperMatch[0]!.length).trim()
  }

  // Also normalize leading `./node_modules/.bin/`
  if (cleaned.startsWith('./node_modules/.bin/') || cleaned.startsWith('node_modules/.bin/')) {
    const idx = cleaned.indexOf('.bin/') + 5
    wrapperPrefix = (wrapperPrefix ? wrapperPrefix + ' ' : '') + cleaned.slice(0, idx)
    cleaned = cleaned.slice(idx).trim()
  }

  const tokens = cleaned.split(/\s+/).filter(Boolean)
  const rawBase = tokens[0] ?? ''
  const baseCommand = rawBase.includes('/') ? (rawBase.split('/').pop() ?? rawBase) : rawBase
  if (!baseCommand || GENERIC_EXPLORATION_COMMANDS.has(baseCommand)) {
    return empty
  }

  // Ignore `python -c`, `node -e`, `bash -c`, `sh -c` inline one-liners
  if (
    (baseCommand === 'python' || baseCommand === 'python3' || baseCommand === 'node' || baseCommand === 'bash' || baseCommand === 'sh') &&
    (tokens.includes('-c') || tokens.includes('-e'))
  ) {
    return empty
  }

  const nonFlagArgs = tokens
    .slice(1)
    .filter(t => !t.startsWith('-') && !t.includes('>') && !t.includes('|') && !t.includes(';') && !t.includes('&&'))

  let subCommand = ''
  let targetTokens = nonFlagArgs.slice(0, 3)

  if (SUBCOMMAND_CLIS.has(baseCommand) && nonFlagArgs.length > 0) {
    subCommand = nonFlagArgs[0]!
    targetTokens = nonFlagArgs.slice(1, 4)
  }

  return {
    baseCommand,
    subCommand,
    targetTokens,
    normalizedCommand: cleaned,
    wrapperPrefix,
    isTempScriptExecution: false,
  }
}

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Determine whether `failedCmd` and `retryCmd` represent a genuine "same intent, different invocation syntax"
 * retry chain, and if so, derive a deterministic `callPattern` (`badRegex` -> `goodRegex`) (P0 #1).
 */
export function matchAndDeriveCommandRetry(
  failedCmd: string,
  failedExitCode: number,
  retryCmd: string,
): {
  isSameIntentRetry: boolean
  derivedCallPattern?: {
    badRegex: string
    goodRegex: string
  }
} {
  if (failedCmd.trim() === retryCmd.trim()) {
    return { isSameIntentRetry: false }
  }

  const fIntent = extractBashCommandIntent(failedCmd)
  const rIntent = extractBashCommandIntent(retryCmd)

  if (fIntent.isTempScriptExecution || rIntent.isTempScriptExecution) {
    return { isSameIntentRetry: false }
  }
  if (!fIntent.baseCommand || !rIntent.baseCommand) {
    return { isSameIntentRetry: false }
  }

  // Case 1: Same baseCommand (e.g. `pytest tests/a.py` -> `uv run pytest tests/a.py` or `pip install ...` -> `pip install --break-system-packages ...`)
  const sameBase = fIntent.baseCommand === rIntent.baseCommand
  // Or python/pytest / pip/uv pip equivalents
  const equivalentTool =
    sameBase ||
    (fIntent.baseCommand.startsWith('python') && rIntent.baseCommand.startsWith('python')) ||
    (fIntent.baseCommand.startsWith('pip') && (rIntent.baseCommand.startsWith('pip') || (rIntent.baseCommand === 'uv' && rIntent.subCommand === 'pip'))) ||
    (failedExitCode === 127 && fIntent.targetTokens.length > 0 && fIntent.targetTokens[0] === rIntent.targetTokens[0])

  if (!equivalentTool) {
    return { isSameIntentRetry: false }
  }

  // If it's a subcommand CLI (git, docker, npm, etc.), the subcommand MUST match
  if (SUBCOMMAND_CLIS.has(fIntent.baseCommand) && sameBase && fIntent.subCommand !== rIntent.subCommand) {
    return { isSameIntentRetry: false }
  }

  // If the failed command had target tokens (e.g. script file path, package name, test target),
  // the retry command MUST share at least the primary target token
  if (fIntent.targetTokens.length > 0) {
    const primaryTarget = fIntent.targetTokens[0]!
    const sharesPrimary = rIntent.targetTokens.includes(primaryTarget) || retryCmd.includes(primaryTarget)
    if (!sharesPrimary) {
      return { isSameIntentRetry: false }
    }
  } else if (!fIntent.subCommand) {
    // Neither target tokens nor subcommand (e.g. bare command) — only valid if wrapper changed or exitCode 127
    if (fIntent.wrapperPrefix === rIntent.wrapperPrefix && failedExitCode !== 127) {
      return { isSameIntentRetry: false }
    }
  }

  // Derive `callPattern` (`badRegex` -> `goodRegex`) so L1 Probe can verify it deterministically
  const fPrefix = [fIntent.wrapperPrefix, fIntent.baseCommand, fIntent.subCommand].filter(Boolean).join(' ').trim()
  const rPrefix = [rIntent.wrapperPrefix, rIntent.baseCommand, rIntent.subCommand].filter(Boolean).join(' ').trim()

  if (fPrefix && rPrefix && fPrefix !== rPrefix) {
    return {
      isSameIntentRetry: true,
      derivedCallPattern: {
        badRegex: `(?:^|&&\\s*|;\\s*)${escapeRegexLiteral(fPrefix).replace(/\\ /g, '\\s+')}\\b`,
        goodRegex: `${escapeRegexLiteral(rPrefix).replace(/\\ /g, '\\s+')}\\b`,
      },
    }
  }

  // Or same prefix, but retry added/changed a required flag on the exact same target
  if (fPrefix && fIntent.targetTokens.length > 0) {
    const fShort = fIntent.normalizedCommand.slice(0, 80)
    const rShort = rIntent.normalizedCommand.slice(0, 80)
    if (fShort !== rShort) {
      return {
        isSameIntentRetry: true,
        derivedCallPattern: {
          badRegex: escapeRegexLiteral(fShort),
          goodRegex: escapeRegexLiteral(rShort),
        },
      }
    }
  }

  return { isSameIntentRetry: false }
}
