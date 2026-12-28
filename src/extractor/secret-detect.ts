/**
 * Finds passwords by where they stand: the argument a command takes as its password, and what a
 * user types next to an account, an address or the word 密码. The patterns in redact.ts look at
 * the value alone and miss plain ones such as `SSHPASS=…` or `root abc12345`.
 *
 * There is no end to the ways people write a password down, so `suspects` does not try to know
 * them: near any mention of a password, every word that could be one counts as one. Hiding a word
 * too many costs the background model a word; missing one leaks a password.
 */

import { parseShell, type Word } from './shell.ts'

const SECRET_NAME = /(?:PASS(?:WORD|WD|PHRASE)?|PW|SECRET|TOKEN|API_?KEY|ACCESS_?KEY)$/i
/** Words that stand where a password would but never are one. */
const NOT_SECRET = new Set([
  'string', 'number', 'boolean', 'object', 'unknown', 'null', 'undefined', 'none', 'empty', 'true', 'false', 'required', 'optional', 'password', 'passwd', 'secret',
  'token', 'prompt', 'hidden', 'changeme', 'example', 'yes', 'login', 'root', 'admin',
])
/** Paths, URLs and counters such as `199/TOTAL`. */
const PATHLIKE = /^(?:~|\.{1,2})?\/|^[a-z][a-z0-9+.-]*:\/\/|^\d+\//i
const ADDRESS = /^(?:[\w.-]+@)?(?:\d{1,3}(?:\.\d{1,3}){3}|[\w-]+(?:\.[\w-]+)*\.[a-z]{2,})(?::\d+)?$/i

/** Paths, file names, `key=value`, `user@host:`, `name@1.2`, times and escaped text are never a password on their own. */
const NOT_ALONE = /\/|\.[a-z]{1,5}$|\w=|^\d+:|^[\w.-]+@[\w.-]+:|@\d+(?:\.\d+)+$|^\d{4}-\d\d-\d\d|\\|^\^/i

function plausible(value: string): boolean {
  if (value.length < 4 || value.length > 128 || !/^[!-~]+$/.test(value)) return false
  if (/^\d+$/.test(value)) return value.length >= 6
  return !/^[$<%]/.test(value) && !/[(){}[\]]/.test(value) && !PATHLIKE.test(value) && !ADDRESS.test(value) && !NOT_SECRET.has(value.toLowerCase())
}
const trimEnd = (v: string) => v.replace(/[\\]?["'][,;)}\]].*$/, '').replace(/[,;.)>"'`\\]+$/, '')
const mixed = (v: string) => /[A-Za-z]/.test(v) && /\d/.test(v)
/** `python3`, `ubuntu22`, `web01`, `test-user-2`. */
const NUMBERED_WORD = /^[A-Za-z]+(?:[_.-][A-Za-z]+)*[_.-]?\d{1,2}$/
const TECHNICAL = /^(?:ed25519|ecdsa\w*|rsa\d+|sha\d+(?:sum)?|aes\d+|base\d+|utf-?\d+|oauth\d|pbkdf2|argon2\w*|http\d+|v?\d+(?:\.\d+)+[\w-]*|\d+[a-z]{1,3})$/i

const PASSWORD_CUE = /密\s*码|口\s*令|账密|密碼|passw(?:or)?d|passphrase|pgpass|sshpass|(?<!\w)(?:pass|pwd|pw)(?!\w)|sendline|sudo\s+-\w*S|smbclient|lftp|\bmongo/i

/** Commands that take a password somewhere, whatever the option is called. */
export const LOGIN_COMMAND = /\b(?:ftp|su|login|auth\w*|user(?:name)?|openssl|credentials?)\b/i

/** Every word that could be a password on a line with a cue, or on the line after it. */
export function suspects(text: string, cue: RegExp = PASSWORD_CUE): string[] {
  if (!cue.test(text)) return []
  const lines = text.split('\n')
  return lines.flatMap((line, i) => {
    if (!cue.test(line) && !(i > 0 && cue.test(lines[i - 1]!))) return []
    return [...line.matchAll(/[!-~]+/g)]
      .flatMap(([run]) => run.split(/["'`\\()[\]{}<>;|,]+/))
      .flatMap(word => (NOT_ALONE.test(word) && !/^[\w.-]+:[^/]+@/.test(word) ? [] : [word, ...word.split(/[:=%@]/)]))
      .map(w => trimEnd(w).replace(/^-p(?=.{6})/, ''))
      .filter(w => w.length >= 6 && mixed(w) && plausible(w) && !NUMBERED_WORD.test(w) && !TECHNICAL.test(w) && !NOT_ALONE.test(w))
  })
}

/** Only texts with one of these are worth parsing as shell. */
const COMMAND_CUE = /SSHPASS|sshpass|sudo\s+-|\bmysql|\bmariadb|redis-cli|\blogin\b|\bcurl\b|\bexpect\b|passwd|--pass|(?:PASS|PASSWORD|PASSWD|PASSPHRASE|PW)=/

/** Passwords handed to a command: `SSHPASS=x`, `sshpass -p x`, `mysql -px`, `sudo -S <<< x`, … */
export function commandSecrets(script: string): string[] {
  if (!COMMAND_CUE.test(script)) return []
  const found: Word[] = []
  for (const { assigns, words, stdin } of parseShell(script)) {
    for (const [name, value] of assigns) if (SECRET_NAME.test(name)) found.push(value)
    const names = words.map(w => w?.split('/').at(-1) ?? '')
    const after = (flag: RegExp, from: number) => {
      for (let i = from + 1; i < words.length; i++) {
        const m = flag.exec(words[i] ?? '')
        if (m) found.push(m[1] ? m[1] : (words[i + 1] ?? null))
      }
    }
    after(/^--(?:password|passwd|pass|passphrase)(?:=(.+))?$/, -1)
    names.forEach((name, i) => {
      if (name === 'sshpass') {
        const m = /^-p(.*)$/.exec(words[i + 1] ?? '')
        if (m) found.push(m[1] ? m[1] : (words[i + 2] ?? null))
      } else if (/^(?:mysql|mariadb)/.test(name)) found.push(...words.slice(i + 1).flatMap(w => /^-p(.+)$/.exec(w ?? '')?.[1] ?? []))
      else if (name === 'redis-cli') after(/^-a$/, i)
      else if (name === 'login') after(/^-p$/, i)
      else if (name === 'curl') {
        words.slice(i + 1).forEach((w, k) => {
          if (/^(?:-\w*u|--user)$/.test(w ?? '')) found.push(/^[^:]+:(.+)$/.exec(words[i + k + 2] ?? '')?.[1] ?? null)
        })
      } else if (name === 'sudo' && stdin && words.slice(i + 1).some(w => /^-\w*S/.test(w ?? ''))) found.push(stdin)
    })
  }
  for (const m of script.matchAll(/\b(?:echo|printf(?:\s+'[^']{0,20}')?)\s+(?:-n\s+)?["']?([^"'\s|]{4,128})["']?\s*\|\s*(?:sudo\s+)?(?:chpasswd|passwd|su|sudo\s+-\w*S)\b/g)) found.push(m[1]!.replace(/^[\w.-]+:/, ''))
  if (/\bexpect\b/.test(script)) {
    for (const m of script.matchAll(/\bsend(?:\s+--)?\s+\\?["']([^"'\s]+?)(?:\\+[rn])+\\?["']/g)) if (/\d|[^\w]/.test(m[1]!)) found.push(m[1]!)
  }
  return [...new Set(found.filter((v): v is string => v !== null && plausible(v)))]
}

const KEYWORD = /(密\s*码|口\s*令|账密|(?<![\w.$-])(?:password|passwd|pwd|pass)(?![\w-]))(["'\\]*\s*(?:(?:已经?|就|还)?(?:是|为|[改换设]成|[改换设]为)|[:：=])\s*|\s+(?:is|to)\s+|\s*)["'`「『\\]*([!-~]+)/gi

/** What stands right after the word for password. */
export function statedSecrets(text: string): string[] {
  return [...text.matchAll(KEYWORD)].flatMap(([, keyword, connector, raw]) => {
    const value = trimEnd(raw!)
    if (!plausible(value) || /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return []
    const chinese = /[密口]/.test(keyword!)
    const stated = connector!.trim() !== ''
    const secret = stated ? /[^A-Za-z_]/.test(value) || (chinese && value.length >= 6) : value.length >= 6 && mixed(value) && !NUMBERED_WORD.test(value) && !NOT_ALONE.test(value)
    return secret ? [value] : []
  })
}

const LOGIN_CUE = /\bssh|\broot\b|登录|登陆|服务器|主机|账号|帐号|用户名|(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/i
const AFTER_ACCOUNT = /(?:(?<![\w@.])(?:root|admin|ubuntu)|(?:账号|帐号|用户名)\s*[:：是为]?\s*[\w.-]{1,64}|(?<![\w.-])[\w.-]{1,64}@[\w.-]{1,128}(?::\d+)?)(?:[\s,，]+|\s*\/\s*)([!-~]{6,64})(?=$|[\s,，。;；])/gi
const USED_TO_LOG_IN = /用\s*([!-~]{6,64})\s*(?:登录|登陆|连接)/g

/** Looks random: several kinds of characters that do not split into words and numbers. */
function randomLooking(v: string): boolean {
  if (v.length < 6 || !mixed(v)) return false
  if (/[!@#$%^&*?+=~]/.test(v)) return true
  return /[a-z]/.test(v) && /[A-Z]/.test(v) && !v.split(/[-_.]/).every(p => /^(?:[A-Za-z]*\d*|[0-9a-f]*)$/.test(p))
}

/** Something is asked for to log in or unlock: people then say what to type, not that it is a password. */
const ASKED_CUE = /(?<![\w-])sudo(?![\w-])|解锁|提权|凭[据证]|暗号|问你要|passcode|credential|\bunlock/i
/** Something is to be typed. Common in any chat, so only longer words count. */
const TYPED_CUE = /[输敲填]|键入|验证|\b(?:type|enter|key in|asks?|prompts?)\b/i
/** `python3.12`, `deepseek-v4.1-flash`. */
const NAME_AND_VERSION = /^[A-Za-z]+(?:-[A-Za-z]+)*-?v?\d+(?:\.\d+)+(?:-[\w.]+)*$/
/** `build-20481`, `task_40213`, commit ids. */
const NUMBERED_NAME = /^[A-Za-z]+(?:[-_][A-Za-z]+)*[-_]\d+$|^[0-9a-f]{7,}$/

/** Passwords the user never calls one: said where something is asked for, or random enough to stand out anywhere. */
function unnamedSecrets(text: string): string[] {
  const anywhere = suspects(text, /^/).filter(v => {
    if (v.length < 8 || /^[\w.-]+@(?!\d+$)[\w.-]+$/.test(v)) return false
    return /[A-Za-z\d][!@#$%^&?+=~*]+(?:[A-Za-z\d]|$)/.test(v) || randomLooking(v)
  })
  return [...suspects(text, ASKED_CUE), ...suspects(text, TYPED_CUE).filter(v => v.length >= 8 && !NUMBERED_NAME.test(v)), ...anywhere].filter(v => !NAME_AND_VERSION.test(v))
}

/**
 * Passwords in a message the user typed. Next to an address or an account nobody writes 密码:
 * `10.0.0.5 root abc12345`. `names` are hosts and accounts known from login commands.
 */
export function chatSecrets(text: string, names: ReadonlySet<string> = new Set()): string[] {
  const found = statedSecrets(text)
  // Pasted terminal output names the machine in its prompt: `root@iZ2zeab12Cd9xZ:~#`.
  const prompts = new Set([...text.matchAll(/(?<![\w.-])[\w.-]{1,64}@([\w.-]{1,128})/g)].map(m => m[1]!))
  if (LOGIN_CUE.test(text)) {
    for (const m of text.matchAll(AFTER_ACCOUNT)) if (mixed(m[1]!) && !NUMBERED_WORD.test(m[1]!)) found.push(trimEnd(m[1]!))
    for (const m of text.matchAll(USED_TO_LOG_IN)) if (mixed(m[1]!) && !NUMBERED_WORD.test(m[1]!) && !NOT_ALONE.test(m[1]!)) found.push(m[1]!)
    for (const token of text.split(/[^!-~]+|[;()"'`|,]+/)) {
      const pair = /^[A-Za-z_][\w.-]*\/([^/]+)$/.exec(token)?.[1]
      const value = pair ?? token
      if (!NOT_ALONE.test(value) && !prompts.has(value) && randomLooking(value)) found.push(value)
    }
  }
  return [...new Set([...found, ...suspects(text), ...unnamedSecrets(text).filter(v => !prompts.has(v))])].filter(v => plausible(v) && !names.has(v))
}
