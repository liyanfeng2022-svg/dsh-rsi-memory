/**
 * Redaction utility for scrubbing secrets, passwords, tokens, and sensitive credentials
 * from command strings, tool arguments, error outputs, and user messages BEFORE persisting
 * to disk or sending to Proposer LLMs.
 */

import { commandSecrets, statedSecrets, suspects } from './secret-detect.ts'

const SECRET_STRING_PATTERNS: { regex: RegExp; replacement: string }[] = [
  // printf 'pass\n' | ... sudo -S or echo 'pass' | ... sudo -S
  {
    regex: /((?:printf|echo)\s+(?:-[neE]+\s+)?)(['"][^'"]+['"]|\S+)(\s*\|\s*(?:[^|]*?\bsudo\b[^|]*?-S|\bssh\b))/gi,
    replacement: '$1"<REDACTED_PASSWORD>"$3',
  },
  // Heredoc or redirect creating an askpass script: cat > /tmp/askpass.sh <<'EOF' \n #!/... \n echo 'secret'
  {
    regex: /(\b(?:cat|tee)\b[^\n]*?\baskpass[^\n]*?\n(?:(?:#!|\s*set\s|\s*#)[^\n]*\n)*\s*(?:echo|printf)\s+(?:-[neE]+\s+)?)(['"][^'"\n]+['"]|[^\s'"|;&><]+)/gi,
    replacement: '$1"<REDACTED_PASSWORD>"',
  },
  // Single-line creation of an askpass script: echo "echo 'secret'" > /tmp/askpass.sh
  {
    regex: /(\b(?:echo|printf)\s+['"]?(?:#![^\n]*\\n\s*)?(?:echo|printf)\s+(?:-[neE]+\s+)?)(['"][^'"\n]+['"]|[^\s'"|;&><]+)(['"]?\s*>+?\s*\S*askpass\S*)/gi,
    replacement: '$1"<REDACTED_PASSWORD>"$3',
  },
  // Fallback password assignment in command substitution: PW=$(... || echo 'secret') or PASS=$(echo 'secret')
  {
    regex: /(\b[A-Za-z0-9_]*(?:PW|PASS|PASSWD|PASSWORD|SECRET|TOKEN|KEY)[A-Za-z0-9_]*\s*=\s*\$\([^)\n]*?\b(?:echo|printf)\s+(?:-[neE]+\s+)?)(['"][^'"\n]+['"]|[^\s)'";&|]+)/gi,
    replacement: '$1"<REDACTED_PASSWORD>"',
  },
  // Fallback echo after reading a password/secret file or keychain: cat .../.deploy/pass 2>/dev/null || echo 'secret'
  {
    regex: /(\b(?:cat|head|tail|security)\b[^\n|]*?(?:pass|pw|secret|token|keychain)[^\n|]*?\|\|\s*(?:echo|printf)\s+(?:-[neE]+\s+)?)(['"][^'"\n]+['"]|[^\s)'";&|]+)/gi,
    replacement: '$1"<REDACTED_PASSWORD>"',
  },
  // sshpass -p 'secret'
  {
    regex: /(\bsshpass\s+-p\s*)(['"][^'"]+['"]|\S+)/gi,
    replacement: '$1"<REDACTED_PASSWORD>"',
  },
  // Environment variable or CLI assignments: PASSWORD=..., PW=..., SUDO_PASS=..., TOKEN=..., API_KEY=..., SECRET=...
  // Excludes command substitutions `$(...)`, variable expansions `$VAR` / `"$VAR"`, property access `obj[...]`, and pure numeric counters.
  {
    regex: /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SUDO_PASS|SSH_PASS|DB_PASS|PG_PASS|REDIS_PASS|BASIC_PASS|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_TOKEN|BEARER_TOKEN)[A-Za-z0-9_]*\s*=\s*|\bPW\s*=\s*)(?!['"]?\$(?:\(|[A-Za-z_{])|\d+\b|[A-Za-z_$][A-Za-z0-9_$]*\s*(?:\.|\[|\())(['"][^'"\n]+['"]|[^\s;&|)'"\[\].]+)/gi,
    replacement: '$1"<REDACTED_SECRET>"',
  },
  // Authorization: Bearer ...
  {
    regex: /(Authorization\s*:\s*Bearer\s+)[A-Za-z0-9._\-+/=]+/gi,
    replacement: '$1<REDACTED_TOKEN>',
  },
  // Common API keys (sk-..., ghp_..., glpat-..., AIza...)
  {
    regex: /\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,})\b/g,
    replacement: '<REDACTED_API_KEY>',
  },
  // URL embedded credentials: https://user:password@host
  {
    regex: /((?<![a-z])[a-z]{1,20}:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi,
    replacement: '$1<REDACTED_PASSWORD>$3',
  },
]

/**
 * Natural language or key-value secret statement: "密码是 xxx", "密码 xxx", "token: xxx",
 * "the password is xxx", "api_key = xxx". The value is only redacted when it looks like a
 * secret (see {@link looksLikeSecretValue}), so "max token: 4096", "token 为 320K",
 * "密码为空时…" and type annotations such as `readonly apiKey: string` stay intact.
 * Groups: keyword, connector, opening quote, value.
 */
const NATURAL_LANGUAGE_SECRET_REGEX =
  /(密码|口令|密钥|\b(?:password|passwd|pwd|token|secret|api[_ ]?key|apikey)\b)(\s*(?:是|为|:|：|=)\s*|\s+is\s+|\s+)(['"`]?)([^\s'"`，。,;；)]+)\3/gi

/** `user/password` credential pairs such as `root/Abc12345!`, matched as a whole token. */
const USER_SLASH_PASSWORD_REGEX = /(^|\s)([A-Za-z_][\w.-]{0,31})\/([^\s/]{6,64})(?=\s|$)/g

/**
 * Env-style names with any prefix (`CMI_API_KEY`, `ENGINE_TOKEN`, `WEB_PASS`), assigned with `=` or
 * `:`, optionally JSON-quoted. Groups: name with connector and opening quote, value.
 */
const ENV_SECRET_REGEX =
  /((?<![A-Z0-9_])(?:[A-Z0-9]+_)*(?:API_?KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|PW)\b(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)([A-Za-z0-9_+/.@!#%^&*~-]{8,})/g

/** An absolute, home or relative path with at least two segments. */
const PATH_VALUE_REGEX = /^(?:~|\.{1,2})?\/[\w.@-]+\/|^(?:~|\.{1,2})\//

function looksLikeEnvSecret(lead: string, raw: string): boolean {
  const value = raw.replace(/[.。]+$/, '')
  if (PATH_VALUE_REGEX.test(value) || /^\d+\//.test(value)) return false
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return false
  if (/^\d+$/.test(value)) return value.length >= 16
  // Without digits only a long quoted literal counts: bare words are usually identifiers.
  return /\d/.test(value) ? value.length >= 8 : /["']$/.test(lead) && value.length >= 16
}

/** Values that are never secrets even after a secret keyword (types, empties, booleans). */
const NON_SECRET_WORDS = new Set([
  'string', 'number', 'boolean', 'bigint', 'object', 'symbol', 'any', 'unknown', 'never', 'void',
  'null', 'undefined', 'none', 'nil', 'empty', 'true', 'false', 'required', 'optional',
])

function hasStrongPasswordShape(value: string): boolean {
  return /[A-Za-z]/.test(value) && /\d/.test(value) && /[!@#$%^&*?+=~]/.test(value)
}

/**
 * Decide whether the value following a secret keyword is an actual secret.
 * @param strict - true when the keyword and value are separated by whitespace only
 *   ("密码 xxx"), which needs a stronger password shape to avoid redacting prose.
 */
export function looksLikeSecretValue(raw: string, strict: boolean): boolean {
  // A trailing sentence period is prose, not part of the value; `!` is kept since passwords often end with it.
  const value = raw.replace(/[.。]+$/, '')
  if (value.length < 4) return false
  if (/[㐀-鿿]/.test(value)) return false
  if (value.startsWith('$') || value.startsWith('<REDACTED')) return false
  if (PATH_VALUE_REGEX.test(value)) return false
  if (/^\d+(?:\.\d+)?[kmgt]?b?$/i.test(value)) return false
  if (NON_SECRET_WORDS.has(value.toLowerCase())) return false
  if (/[()[\]{}]/.test(value)) return false
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return false

  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter(re => re.test(value)).length
  if (strict) {
    return (value.length >= 6 && hasStrongPasswordShape(value)) || (value.length >= 20 && classes >= 3)
  }
  return (value.length >= 6 && classes >= 2) || value.length >= 16
}

function redactNaturalLanguageSecrets(input: string): string {
  return input
    .replace(NATURAL_LANGUAGE_SECRET_REGEX, (match, keyword: string, connector: string, quote: string, value: string) => {
      const strict = connector.trim().length === 0
      return looksLikeSecretValue(value, strict) ? `${keyword}${connector}${quote}<REDACTED_SECRET>${quote}` : match
    })
    .replace(USER_SLASH_PASSWORD_REGEX, (match, lead: string, user: string, password: string) => {
      if (!hasStrongPasswordShape(password)) return match
      if (/\.(?:ts|js|py|sh|md|json|ya?ml|txt|log|csv|html|css)$/i.test(password)) return match
      return `${lead}${user}/<REDACTED_PASSWORD>`
    })
}

/**
 * Detect whether a standalone user message (or single-token string) is a raw password.
 * Carefully avoids false positives on Chinese text ("继续"), file paths ("/Users/..."),
 * URLs, email addresses, host strings ("user@1.2.3.4"), or normal identifiers/versions.
 */
export function isStandalonePasswordMessage(input: string, hasAuthContext = false): boolean {
  if (!input) return false
  const trimmed = input.trim()
  if (trimmed.length < 6 || trimmed.length > 64) return false
  // Must be a single token with no whitespace or newlines
  if (/\s/.test(trimmed)) return false
  // Must be printable ASCII only (never matches Chinese like "继续" or "好的")
  if (!/^[\x21-\x7e]+$/.test(trimmed)) return false
  // Never match file paths, URLs, slash commands, relative paths, or CLI flags
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('.') ||
    trimmed.startsWith('~') ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('<REDACTED')
  ) {
    return false
  }
  // Never match email addresses or user@host / user@ip
  if (/^[^@\s]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}$/.test(trimmed)) return false
  if (/^[A-Za-z0-9._-]+@\d{1,3}(?:\.\d{1,3}){3}$/.test(trimmed)) return false

  const hasLetter = /[A-Za-z]/.test(trimmed)
  const hasDigit = /\d/.test(trimmed)
  const hasPasswordSymbol = /[!@#$%^&*?+=~]/.test(trimmed)

  // Strong standalone password shape: letters + digits + password symbol (e.g. `abc@123!`, `P@ssw0rd!`)
  if (hasLetter && hasDigit && hasPasswordSymbol) {
    return true
  }

  // If immediately following an auth/sudo/ssh/askpass context, also catch alphanumeric+symbol or mixed-case+digit passwords
  if (hasAuthContext && hasLetter && (hasDigit || hasPasswordSymbol)) {
    // Exclude common filenames like `foo123.py` or `test_1.ts`
    if (/\.(?:ts|js|py|sh|md|json|yml|yaml|txt|log|csv|gd|html|css)$/i.test(trimmed)) {
      return false
    }
    return true
  }

  return false
}

export function redactSensitiveText(input: string, options?: { hasAuthContext?: boolean }): string {
  if (!input) return input
  if (isStandalonePasswordMessage(input, options?.hasAuthContext)) {
    return '<REDACTED_PASSWORD>'
  }
  let out = input
  for (const secret of [...commandSecrets(input), ...statedSecrets(input), ...suspects(input)].sort((a, b) => b.length - a.length)) out = out.split(secret).join('<REDACTED_PASSWORD>')
  for (const { regex, replacement } of SECRET_STRING_PATTERNS) {
    out = out.replace(regex, replacement)
  }
  out = out.replace(ENV_SECRET_REGEX, (match, lead: string, value: string) =>
    looksLikeEnvSecret(lead, value) ? `${lead}<REDACTED_SECRET>` : match,
  )
  out = redactNaturalLanguageSecrets(out)
  // Also catch shebang + echo inside askpass scripts even when heredoc header is formatted differently
  if (/askpass/i.test(out)) {
    out = out.replace(
      /(#![^\n]+\n(?:(?:\s*set\s|\s*#)[^\n]*\n)*\s*(?:echo|printf)\s+(?:-[neE]+\s+)?)(['"][^'"\n]+['"]|[^\s'"|;&><]+)/gi,
      '$1"<REDACTED_PASSWORD>"',
    )
  }
  return out
}

export function redactUnknownValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactSensitiveText(value)
  }
  if (Array.isArray(value)) {
    return value.map(item => redactUnknownValue(item))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/password|passwd|secret|token|api_?key|private_?key/i.test(k) && typeof v === 'string') {
        out[k] = '<REDACTED_SECRET>'
      } else {
        out[k] = redactUnknownValue(v)
      }
    }
    return out
  }
  return value
}
