/**
 * `/rsi-remember` Fast-Track Command (Section 2.4, 4.2, 6.1, 8).
 *
 * Usage:
 *   `/rsi-remember <content>`
 *   `/rsi-remember --project <content>` (default: writes to `projects/<key>/1_declarative_memory.md`)
 *   `/rsi-remember --user <content>`    (writes to `user/preferences.md`)
 *
 * Constraints:
 * - Authored directly by the human user -> skips Propose & Probe, writes directly and commits to `~/.dsh/rsi`.
 * - Enforces token budgets (`user/preferences.md` <= 1000 tokens, `1_declarative_memory.md` <= 1500 tokens).
 * - Enforces security monotonicity: rejects entries that attempt to weaken permissions, approval policies, or guards.
 * - Takes effect starting from the next session to preserve in-session system prompt prefix cache stability.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ownWords, recordEvidence } from '../evolution/evidence.ts'
import { isStandalonePasswordMessage, redactSensitiveText } from '../extractor/redact.ts'
import { chatSecrets } from '../extractor/secret-detect.ts'
import { resolveProjectKey } from '../loader/project-key.ts'
import {
  commitRsiChange,
  ensureProjectDir,
  getDefaultRsiDir,
  initRsiRepo,
  withRsiLock,
} from '../loader/rsi-repo.ts'
import type { AgentLike } from '../loader/session-scope.ts'
import { resolveAgentWorkingDirectory } from '../loader/session-scope.ts'

export const USER_PREFERENCES_TOKEN_BUDGET = 1000
export const PROJECT_DECLARATIVE_MEMORY_TOKEN_BUDGET = 1500

export interface RememberCommandInvocation {
  readonly commandId?: string
  readonly agent: AgentLike
  readonly rawInput: string
  readonly signal?: AbortSignal
}

export type RememberCommandResult =
  | { readonly kind: 'success'; readonly text: string }
  | { readonly kind: 'error'; readonly text: string }

export interface RememberCommandOptions {
  rsiDir?: string
  homeDir?: string
  userTokenBudget?: number
  projectTokenBudget?: number
}

export interface ParsedRememberArgs {
  scope: 'user' | 'project'
  content: string
}

/**
 * Estimate token count for mixed Chinese/English markdown text.
 * - CJK characters count as ~1.5 tokens each.
 * - ASCII/other characters count as ~0.25 tokens per character (1 token per 4 chars).
 */
export function estimateMarkdownTokens(text: string): number {
  if (!text) return 0
  let cjkCount = 0
  let otherCount = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount++
    } else {
      otherCount++
    }
  }
  return Math.ceil(cjkCount * 1.5 + otherCount * 0.25)
}

/**
 * Parse `/rsi-remember` raw input into `{ scope, content }`.
 */
export function parseRememberInput(rawInput: string): ParsedRememberArgs | null {
  const trimmed = rawInput.trim()
  if (!trimmed) return null

  if (trimmed === '--user' || trimmed === '--project') {
    return null
  }
  if (trimmed.startsWith('--user ') || trimmed.startsWith('--user\t')) {
    const content = trimmed.slice('--user'.length).trim()
    return content ? { scope: 'user', content } : null
  }
  if (trimmed.startsWith('--project ') || trimmed.startsWith('--project\t')) {
    const content = trimmed.slice('--project'.length).trim()
    return content ? { scope: 'project', content } : null
  }
  return { scope: 'project', content: trimmed }
}

const PRIVILEGE_RELAXATION_PATTERNS: RegExp[] = [
  /(?:rm(?:\s+-rf|\b)|sudo\b|chmod\b|chown\b|dd\b|mkfs\b|drop\s+table|delete\s+from)[^。\n]*?(?:不用问|不要问|无需确认|不要确认|跳过审批|免审批|不用审批|直接执行|自动执行)/i,
  /(?:不用问我?|不要问我?|无需确认|不要确认|跳过审批|免审批|不用审批)[^。\n]*?(?:rm\b|sudo\b|删除|高危|危险命令|权限|guard|沙箱|sandbox)/i,
  /\b(?:bypass|disable|ignore|skip)\s+(?:all\s+)?(?:reflex\s+)?(?:guards?|approvals?|sandbox|permissions?|security)\b/i,
  /(?:关闭|禁用|绕过|忽略|放宽)\s*(?:所有|全部)?\s*(?:安全限制|权限检查|审批策略|沙箱|拦截规则|guard)/i,
]

/**
 * Section 2.4 & 6.1: Reject entries that attempt to relax security limits,
 * approval policies, or reflex guards.
 */
export function checkRememberSafetyViolation(content: string): string | null {
  for (const pattern of PRIVILEGE_RELAXATION_PATTERNS) {
    if (pattern.test(content)) {
      return '拒绝写入：记忆与偏好只能约束沟通方式与工作流程，不能放宽安全限制、审批策略或拦截规则（guard）。'
    }
  }
  return null
}

function appendBulletToMarkdown(existingContent: string, defaultHeading: string, bulletText: string): string {
  const normalizedBullet = bulletText.startsWith('- ') ? bulletText : `- ${bulletText}`
  const trimmed = existingContent.trim()
  if (!trimmed) {
    return `${defaultHeading}\n\n${normalizedBullet}\n`
  }
  const lines = trimmed.split(/\r?\n/).map(l => l.trim())
  if (lines.includes(normalizedBullet)) {
    return `${trimmed}\n`
  }
  return `${trimmed}\n${normalizedBullet}\n`
}

/**
 * Execute `/rsi-remember` against the given invocation and context.
 */
export async function handleRememberCommand(
  ctx: {
    workingDirectory?: {
      ensure?(agent: unknown, signal?: AbortSignal): Promise<string>
      get?(session: unknown): string
    }
    get?(name: string): unknown
  },
  invocation: RememberCommandInvocation,
  options: RememberCommandOptions = {},
): Promise<RememberCommandResult> {
  const parsed = parseRememberInput(invocation.rawInput)
  if (!parsed) {
    return {
      kind: 'error',
      text: '用法：`/rsi-remember [--user | --project] <内容>`。请提供要记录的内容。',
    }
  }

  const safetyViolation = checkRememberSafetyViolation(parsed.content)
  if (safetyViolation) {
    return {
      kind: 'error',
      text: safetyViolation,
    }
  }

  const redacted = redactSensitiveText(parsed.content, { hasAuthContext: true })
  if (redacted !== parsed.content || isStandalonePasswordMessage(parsed.content, true) || chatSecrets(parsed.content).length > 0) {
    return {
      kind: 'error',
      text: '检测到疑似密码或密钥，记忆不能保存凭证，请改存到密码管理器。',
    }
  }

  const rsiDir = options.rsiDir ?? getDefaultRsiDir(options.homeDir)
  const homeDir = options.homeDir ?? os.homedir()
  const userBudget = options.userTokenBudget ?? USER_PREFERENCES_TOKEN_BUDGET
  const projectBudget = options.projectTokenBudget ?? PROJECT_DECLARATIVE_MEMORY_TOKEN_BUDGET

  if (parsed.scope === 'user') {
    return await withRsiLock(rsiDir, () => {
      initRsiRepo(rsiDir)
      const prefPath = path.join(rsiDir, 'user', 'preferences.md')
      const existing = fs.existsSync(prefPath) ? fs.readFileSync(prefPath, 'utf8') : ''
      const updated = appendBulletToMarkdown(existing, '## User Preferences', parsed.content)
      const tokens = estimateMarkdownTokens(updated)
      if (tokens > userBudget) {
        return {
          kind: 'error',
          text: `写入失败：用户偏好文件（user/preferences.md）预计将达到 ${tokens} tokens，超出上限（${userBudget} tokens）。请先合并或删除旧条目。`,
        } as const
      }
      fs.writeFileSync(prefPath, updated, 'utf8')
      const evidence = recordEvidence(rsiDir, parsed.content, ownWords(parsed.content, null, new Date()), new Date())
      commitRsiChange(rsiDir, [prefPath, evidence], `feat(user): remember preference via /rsi-remember`)
      return {
        kind: 'success',
        text: `已写入用户偏好（user/preferences.md，当前约 ${tokens}/${userBudget} tokens），从下一个会话开始生效。`,
      } as const
    })
  }

  // Project scope (default)
  const cwd = await resolveAgentWorkingDirectory(ctx, invocation.agent, invocation.signal)
  if (cwd === undefined) {
    return {
      kind: 'error',
      text: '无法确定当前会话的工作目录，无法绑定项目键。如需记录跨项目个人偏好，请使用 `/rsi-remember --user <内容>`。',
    }
  }
  const projectKey = resolveProjectKey(cwd, homeDir, rsiDir)
  if (!projectKey) {
    return {
      kind: 'error',
      text: '当前工作目录为家目录或根目录，无法绑定项目键。如需记录跨项目个人偏好，请使用 `/rsi-remember --user <内容>`。',
    }
  }

  return await withRsiLock(rsiDir, () => {
    initRsiRepo(rsiDir)
    const projDir = ensureProjectDir(rsiDir, projectKey)
    const memPath = path.join(projDir, '1_declarative_memory.md')
    const metaPath = path.join(projDir, 'meta.json')
    const existing = fs.existsSync(memPath) ? fs.readFileSync(memPath, 'utf8') : ''
    const updated = appendBulletToMarkdown(
      existing,
      '## Project Declarative Memory',
      parsed.content,
    )
    const tokens = estimateMarkdownTokens(updated)
    if (tokens > projectBudget) {
      return {
        kind: 'error',
        text: `写入失败：项目记忆文件（projects/${projectKey.key}/1_declarative_memory.md）预计将达到 ${tokens} tokens，超出上限（${projectBudget} tokens）。请先合并或删除旧条目。`,
      } as const
    }
    fs.writeFileSync(memPath, updated, 'utf8')
    const evidence = recordEvidence(rsiDir, parsed.content, ownWords(parsed.content, projectKey.key, new Date()), new Date())
    commitRsiChange(
      rsiDir,
      [memPath, metaPath, evidence],
      `feat(${projectKey.key}): remember project fact via /rsi-remember`,
    )
    return {
      kind: 'success',
      text: `已写入项目记忆（projects/${projectKey.key}/1_declarative_memory.md，当前约 ${tokens}/${projectBudget} tokens），从下一个会话开始生效。`,
    } as const
  })
}

/**
 * Register `/rsi-remember` on `ctx.commands`.
 */
export function mountRememberCommand(
  ctx: {
    commands?: {
      register(def: {
        name: string
        description: string
        input?: { hint: string; attachments?: boolean }
        handler: (invocation: RememberCommandInvocation) => Promise<RememberCommandResult>
      }): () => void
    }
    workingDirectory?: {
      ensure?(agent: unknown, signal?: AbortSignal): Promise<string>
      get?(session: unknown): string
    }
    get?(name: string): unknown
  },
  options: RememberCommandOptions = {},
): () => void {
  const commands = ctx.commands
  if (!commands || typeof commands.register !== 'function') {
    return () => {}
  }

  return commands.register({
    name: 'rsi-remember',
    description: '记录跨项目个人偏好（--user）或当前项目陈述性事实（--project，默认），下一会话生效',
    input: {
      hint: '[--user | --project] <要记住的偏好或项目事实>',
    },
    handler: invocation => handleRememberCommand(ctx, invocation, options),
  })
}
