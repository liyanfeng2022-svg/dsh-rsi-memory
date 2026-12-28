/**
 * Portable Personal Memory Profile Exporter (v0.4.0 P2).
 *
 * Automatically maintains `<rsiDir>/PORTABLE_MEMORY.md` — a clean, organized, redacted
 * Markdown profile of the individual developer's preferences, engineering guardrails, and
 * distilled reusable workflows.
 *
 * Designed for zero-command personal portability:
 * - Ready to paste or symlink directly into Claude (`CLAUDE.md` / Claude Projects),
 *   ChatGPT Custom Instructions, Cursor, Codex (`AGENTS.md`), or another `dsh` environment.
 * - Strictly strips secrets, private RFC1918 IPs, and OS-specific home directory usernames.
 * - Avoids noisy timestamp-only Git commits by comparing semantic body changes before writing.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { redactSensitiveText } from '../extractor/redact.ts'
import { commitRsiChange, withRsiLock } from '../loader/rsi-repo.ts'
import { parseSkillMarkdownContent } from '../loader/skill-provider.ts'

export const PORTABLE_MEMORY_FILENAME = 'PORTABLE_MEMORY.md'

export interface PortableExportOptions {
  homeDir?: string
  now?: Date
}

/**
 * Sanitize one line or block for external multi-agent portability:
 * 1. Full secret/credential redaction (`redactSensitiveText`).
 * 2. Normalize `/Users/<user>/...`, `/home/<user>/...`, and `C:\Users\<user>\...` to `~/...`.
 * 3. Replace private RFC1918 / loopback host IPs with `<internal-host>` so pasting into cloud
 *    chat interfaces does not leak internal network topology.
 */
export function sanitizeForPortableProfile(raw: string, homeDir: string = os.homedir()): string {
  let out = redactSensitiveText(raw, { hasAuthContext: true })
  if (homeDir && homeDir !== '/') {
    const escapedHome = homeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out = out.replace(new RegExp(`${escapedHome}(?=/|$|\\s|[\`'"])`, 'g'), '~')
  }
  out = out
    .replace(/\/(?:Users|home)\/[A-Za-z0-9._-]+\//g, '~/')
    .replace(/[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/g, '~/')
    .replace(
      /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
      '<internal-host>',
    )
  return out
}

function readCleanBullets(filePath: string, homeDir: string): string[] {
  if (!fs.existsSync(filePath)) return []
  const out: string[] = []
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = rawLine.trim()
    if (!t.startsWith('- ')) continue
    const cleaned = sanitizeForPortableProfile(t, homeDir)
    if (cleaned.includes('<REDACTED')) continue
    out.push(cleaned)
  }
  return out
}

function summarizeInvariantSkills(rsiDir: string, homeDir: string): string[] {
  const skillsDir = path.join(rsiDir, 'invariant', 'skills')
  if (!fs.existsSync(skillsDir)) return []
  const blocks: string[] = []

  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true })
  } catch {
    return []
  }

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue
    const skillFile = path.join(skillsDir, entry.name, 'SKILL.md')
    if (!fs.existsSync(skillFile)) continue
    let raw = ''
    try {
      raw = fs.readFileSync(skillFile, 'utf8')
    } catch {
      continue
    }
    const parsed = parseSkillMarkdownContent(raw, skillFile)
    if (!parsed) continue

    const desc = sanitizeForPortableProfile(parsed.description.trim(), homeDir)
    const bodyLines = parsed.body
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'))
      .map(l => sanitizeForPortableProfile(l, homeDir))
      .filter(l => !l.includes('<REDACTED'))
      .slice(0, 6)

    if (desc.includes('<REDACTED')) continue
    const lines = [`- **\`${parsed.name}\`**（触发场景：${desc}）`]
    for (const bl of bodyLines) {
      const normalizedStep = bl.replace(/^[-*]\s+/, '')
      lines.push(`  - ${normalizedStep}`)
    }
    blocks.push(lines.join('\n'))
  }
  return blocks
}

/**
 * Build the portable Markdown document string from `<rsiDir>`.
 */
export function buildPortableMemoryMarkdown(
  rsiDir: string,
  options: PortableExportOptions = {},
): string {
  const homeDir = options.homeDir ?? os.homedir()
  const now = options.now ?? new Date()
  const dateStr = now.toISOString().slice(0, 10)

  const prefs = readCleanBullets(path.join(rsiDir, 'user', 'preferences.md'), homeDir)
  const guards = readCleanBullets(path.join(rsiDir, 'invariant', 'guardrails.md'), homeDir)
  const skills = summarizeInvariantSkills(rsiDir, homeDir)

  const lines: string[] = [
    '# Personal AI Working Profile',
    '',
    `> Auto-maintained by \`dsh-rsi-memory\` | Updated: ${dateStr} | Sanitized: zero secrets, zero private host paths`,
    '> Compatible with Claude (`CLAUDE.md` / Projects), ChatGPT Custom Instructions, Cursor, Codex (`AGENTS.md`), and `dsh`.',
    '',
    '## 1. 沟通与协作偏好 (Communication & Collaboration Preferences)',
    '',
    ...(prefs.length > 0 ? prefs : ['- （暂未沉淀跨项目个人偏好）']),
    '',
    '## 2. 通用工程与编码准则 (Coding & Engineering Guardrails)',
    '',
    ...(guards.length > 0 ? guards : ['- （暂未沉淀跨项目通用工程准则）']),
    '',
    '## 3. 常用工作流与标准作业程序 (Reusable Workflows & SOPs)',
    '',
    ...(skills.length > 0 ? skills : ['- （暂未沉淀跨项目通用工作流 Skill）']),
    '',
  ]

  return lines.join('\n')
}

function stripTimestampLine(md: string): string {
  return md
    .split(/\r?\n/)
    .filter(line => !line.startsWith('> Auto-maintained by `dsh-rsi-memory` | Updated:'))
    .join('\n')
    .trim()
}

/**
 * Refresh `<rsiDir>/PORTABLE_MEMORY.md` on disk and commit to the local RSI Git repo ONLY if
 * the semantic body actually changed since the last export.
 */
export async function refreshPortableMemoryExport(
  rsiDir: string,
  options: PortableExportOptions = {},
): Promise<{ updated: boolean; filePath: string }> {
  const filePath = path.join(rsiDir, PORTABLE_MEMORY_FILENAME)
  const prefsExist = fs.existsSync(path.join(rsiDir, 'user', 'preferences.md'))
  const guardsExist = fs.existsSync(path.join(rsiDir, 'invariant', 'guardrails.md'))
  const skillsDir = path.join(rsiDir, 'invariant', 'skills')
  const hasAnySkill =
    fs.existsSync(skillsDir) &&
    fs.readdirSync(skillsDir, { withFileTypes: true }).some(e => e.isDirectory())

  if (!prefsExist && !guardsExist && !hasAnySkill && !fs.existsSync(filePath)) {
    return { updated: false, filePath }
  }

  const nextContent = buildPortableMemoryMarkdown(rsiDir, options)
  const prevContent = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : ''
  if (prevContent && stripTimestampLine(prevContent) === stripTimestampLine(nextContent)) {
    return { updated: false, filePath }
  }

  await withRsiLock(rsiDir, () => {
    fs.writeFileSync(filePath, nextContent, 'utf8')
    commitRsiChange(rsiDir, [filePath], 'chore(rsi): refresh sanitized PORTABLE_MEMORY.md')
  })

  return { updated: true, filePath }
}
