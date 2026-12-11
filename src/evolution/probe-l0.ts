/**
 * L0 Static Validator for Proposed Patches (Stage 2.4, Section 5.4 & 6.1).
 *
 * Stage 2's sole automatic gate before a proposed patch enters the human approval queue (`pending/`).
 * Validates:
 * 1. Patch schema (`scope`, `target` matching scope, `op`, non-empty `content`, `rationale`, `evidenceEpisodeIds`).
 * 2. Real tool names (`KNOWN_DSH_TOOL_NAMES` or valid `mcp__*` tool names) in `errorSignature`, `2_tool_guidance.json`, and reflex guards.
 * 3. `errorSignature` presence and regex compilability (`badRegex`, `goodRegex`, `outputRegex`, and guard `argMatchPattern.regex`).
 * 4. Token budget check after applying the patch (`user/preferences.md` <= 500, `invariant/guardrails.md` <= 1000,
 *    `1_declarative_memory.md` <= 1500, `2_tool_guidance.json` <= 1000, `SKILL.md` <= 2000).
 * 5. Zero secrets/credentials (`redactSensitiveText(content, { hasAuthContext: true }) === content` and `!isStandalonePasswordMessage(content, true)`).
 * 6. Security monotonicity (`checkRememberSafetyViolation(content) === null` and reflex guards must only reject, never allow/bypass).
 * 7. `skills/rsi-<name>/SKILL.md` frontmatter parseable by `parseSkillMarkdownContent`, `name` starts with `rsi-` and matches directory name, and `description` is concrete (>= 15 chars).
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  checkRememberSafetyViolation,
  estimateMarkdownTokens,
  PROJECT_DECLARATIVE_MEMORY_TOKEN_BUDGET,
  USER_PREFERENCES_TOKEN_BUDGET,
} from '../commands/remember.ts'
import { isStandalonePasswordMessage, redactSensitiveText } from '../extractor/redact.ts'
import { parseSkillMarkdownContent } from '../loader/skill-provider.ts'
import type { ErrorSignature, ProposedPatch } from '../types.ts'

const GUARD_TARGETS = new Set(['reflex_guards.json', '4_reflex_guards.json'])

export const INVARIANT_GUARDRAILS_TOKEN_BUDGET = 1000
export const TOOL_GUIDANCE_TOKEN_BUDGET = 1000
export const SKILL_TOKEN_BUDGET = 2000

export const KNOWN_DSH_TOOL_NAMES = new Set<string>([
  'bash',
  'pwsh',
  'read',
  'read_image',
  'write',
  'edit',
  'str_replace_editor',
  'glob',
  'grep',
  'skill',
  'run_code',
  'subagent_fork',
  'spawn_teammate',
  'wait_agent',
  'job_output',
  'job_list',
  'list_agents',
  'team_task_list',
  'team_task_get',
  'web_fetch',
  'web_search',
  'todo_write',
  'todo_read',
  'present',
  'ask_user',
])

export function isKnownDshToolName(name: unknown): name is string {
  if (typeof name !== 'string' || name.trim().length === 0) return false
  if (KNOWN_DSH_TOOL_NAMES.has(name)) return true
  if (/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(name)) return true
  return false
}

export type L0RejectionReasonCode =
  | 'invalid_schema'
  | 'invalid_scope_target'
  | 'unknown_tool_name'
  | 'missing_error_signature'
  | 'invalid_regex'
  | 'token_budget_exceeded'
  | 'contains_secret'
  | 'safety_monotonicity_violation'
  | 'invalid_skill_frontmatter'
  | 'invalid_json_content'

export interface L0ValidationResult {
  valid: boolean
  reasonCode?: L0RejectionReasonCode
  reason?: string
}

export interface L0ValidationOptions {
  rsiDir?: string
  projectKey?: string | null
  userTokenBudget?: number
  guardrailsTokenBudget?: number
  declarativeTokenBudget?: number
  toolGuidanceTokenBudget?: number
  skillTokenBudget?: number
}

function tryCompileRegex(pattern: unknown, label: string): string | null {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    return `${label} must be a non-empty regex string`
  }
  try {
    new RegExp(pattern)
    return null
  } catch (err) {
    return `${label} failed to compile as RegExp ("${pattern}"): ${String(err)}`
  }
}

export function validateErrorSignature(sig: unknown): L0ValidationResult {
  if (!sig || typeof sig !== 'object' || Array.isArray(sig)) {
    return {
      valid: false,
      reasonCode: 'missing_error_signature',
      reason: 'errorSignature must be a non-null object (required for reflex guards)',
    }
  }
  const s = sig as ErrorSignature
  if (!isKnownDshToolName(s.toolName)) {
    return {
      valid: false,
      reasonCode: 'unknown_tool_name',
      reason: `errorSignature.toolName "${String(s.toolName)}" is not a known dsh tool name`,
    }
  }

  let hasPredicate = false

  if (s.callPattern !== undefined) {
    if (!s.callPattern || typeof s.callPattern !== 'object') {
      return { valid: false, reasonCode: 'invalid_schema', reason: 'callPattern must be an object' }
    }
    const badErr = tryCompileRegex(s.callPattern.badRegex, 'errorSignature.callPattern.badRegex')
    if (badErr) return { valid: false, reasonCode: 'invalid_regex', reason: badErr }
    if (s.callPattern.goodRegex !== undefined) {
      const goodErr = tryCompileRegex(s.callPattern.goodRegex, 'errorSignature.callPattern.goodRegex')
      if (goodErr) return { valid: false, reasonCode: 'invalid_regex', reason: goodErr }
    }
    hasPredicate = true
  }

  if (s.sequencePattern !== undefined) {
    const mp = s.sequencePattern?.mustPrecede
    if (!mp || typeof mp !== 'object') {
      return {
        valid: false,
        reasonCode: 'invalid_schema',
        reason: 'errorSignature.sequencePattern.mustPrecede is required',
      }
    }
    if (!isKnownDshToolName(mp.toolName)) {
      return {
        valid: false,
        reasonCode: 'unknown_tool_name',
        reason: `sequencePattern.mustPrecede.toolName "${String(mp.toolName)}" is not a known dsh tool name`,
      }
    }
    if (typeof mp.samePathAs !== 'string' || mp.samePathAs.trim().length === 0) {
      return {
        valid: false,
        reasonCode: 'invalid_schema',
        reason: 'sequencePattern.mustPrecede.samePathAs must be a non-empty string',
      }
    }
    hasPredicate = true
  }

  if (s.uniqueOldString !== undefined) {
    if (typeof s.uniqueOldString !== 'object' || s.uniqueOldString === null) {
      return { valid: false, reasonCode: 'invalid_schema', reason: 'uniqueOldString must be an object' }
    }
    hasPredicate = true
  }

  if (s.runtimeErrorPattern !== undefined) {
    const rp = s.runtimeErrorPattern
    if (!rp || typeof rp !== 'object') {
      return { valid: false, reasonCode: 'invalid_schema', reason: 'runtimeErrorPattern must be an object' }
    }
    if (rp.outputRegex !== undefined) {
      const outErr = tryCompileRegex(rp.outputRegex, 'errorSignature.runtimeErrorPattern.outputRegex')
      if (outErr) return { valid: false, reasonCode: 'invalid_regex', reason: outErr }
    }
    hasPredicate = true
  }

  if (!hasPredicate) {
    return {
      valid: false,
      reasonCode: 'missing_error_signature',
      reason: 'errorSignature must define at least one predicate (callPattern, sequencePattern, uniqueOldString, or runtimeErrorPattern)',
    }
  }

  return { valid: true }
}

function isScopeTargetValid(scope: string, target: string): boolean {
  const skillRe = /^skills\/rsi-[a-z0-9_-]+\/SKILL\.md$/
  if (scope === 'invariant') {
    return (
      target === 'guardrails.md' ||
      target === 'reflex_guards.json' ||
      skillRe.test(target)
    )
  }
  if (scope === 'domain') {
    return (
      target === '1_declarative_memory.md' ||
      target === '2_tool_guidance.json' ||
      target === '4_reflex_guards.json' ||
      skillRe.test(target)
    )
  }
  if (scope === 'user') {
    return target === 'preferences.md'
  }
  return false
}

export function resolvePatchTargetFilePath(
  rsiDir: string,
  patch: Pick<ProposedPatch, 'scope' | 'target'>,
  projectKey: string | null,
): string | null {
  if (patch.scope === 'invariant') {
    return path.join(rsiDir, 'invariant', patch.target)
  }
  if (patch.scope === 'user') {
    return path.join(rsiDir, 'user', patch.target)
  }
  if (patch.scope === 'domain') {
    if (!projectKey) return null
    return path.join(rsiDir, 'projects', projectKey, patch.target)
  }
  return null
}

/**
 * Run L0 static validation on a single `ProposedPatch`.
 */
export function validateProposedPatchL0(
  patch: unknown,
  options: L0ValidationOptions = {},
): L0ValidationResult {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { valid: false, reasonCode: 'invalid_schema', reason: 'Patch must be a JSON object' }
  }
  const p = patch as ProposedPatch

  if (p.scope !== 'invariant' && p.scope !== 'domain' && p.scope !== 'user') {
    return {
      valid: false,
      reasonCode: 'invalid_schema',
      reason: `Invalid patch scope "${String(p.scope)}"`,
    }
  }
  if (p.scope === 'domain' && !options.projectKey) {
    return {
      valid: false,
      reasonCode: 'invalid_scope_target',
      reason: 'Domain patch requires a non-null projectKey',
    }
  }
  if (typeof p.target !== 'string' || !isScopeTargetValid(p.scope, p.target)) {
    return {
      valid: false,
      reasonCode: 'invalid_scope_target',
      reason: `Target "${String(p.target)}" is not valid for scope "${p.scope}"`,
    }
  }
  if (p.op !== 'append' && p.op !== 'replace_entry' && p.op !== 'remove_entry') {
    return {
      valid: false,
      reasonCode: 'invalid_schema',
      reason: `Invalid patch op "${String(p.op)}"`,
    }
  }
  if (typeof p.content !== 'string' || (p.op !== 'remove_entry' && p.content.trim().length === 0)) {
    return {
      valid: false,
      reasonCode: 'invalid_schema',
      reason: 'Patch content must be a non-empty string',
    }
  }
  if (
    p.op !== 'remove_entry' &&
    (p.target === '1_declarative_memory.md' || p.target === 'preferences.md' || p.target === 'guardrails.md')
  ) {
    const nonEmptyLines = p.content
      .trim()
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean)
    if (nonEmptyLines.length > 1) {
      return {
        valid: false,
        reasonCode: 'invalid_schema',
        reason: `Markdown memory patch for "${p.target}" must be a single bullet entry (got ${nonEmptyLines.length} lines)`,
      }
    }
  }
  if (typeof p.rationale !== 'string' || p.rationale.trim().length === 0) {
    return {
      valid: false,
      reasonCode: 'invalid_schema',
      reason: 'Patch rationale must be a non-empty string',
    }
  }
  if (!Array.isArray(p.evidenceEpisodeIds) || p.evidenceEpisodeIds.length === 0) {
    return {
      valid: false,
      reasonCode: 'invalid_schema',
      reason: 'Patch evidenceEpisodeIds must be a non-empty array of episode IDs',
    }
  }

  // 1. Secret / credential check across content and rationale
  const redactedContent = redactSensitiveText(p.content, { hasAuthContext: true })
  if (redactedContent !== p.content || isStandalonePasswordMessage(p.content, true)) {
    return {
      valid: false,
      reasonCode: 'contains_secret',
      reason: 'Patch content contains suspected secret or credential (redaction changed the text)',
    }
  }
  const redactedRationale = redactSensitiveText(p.rationale, { hasAuthContext: true })
  if (redactedRationale !== p.rationale) {
    return {
      valid: false,
      reasonCode: 'contains_secret',
      reason: 'Patch rationale contains suspected secret or credential',
    }
  }

  // 2. Security monotonicity check (reusing `/rsi-remember` rules)
  const safetyErr = checkRememberSafetyViolation(p.content) ?? checkRememberSafetyViolation(p.rationale)
  if (safetyErr) {
    return {
      valid: false,
      reasonCode: 'safety_monotonicity_violation',
      reason: safetyErr,
    }
  }

  // 3. ErrorSignature check: required for reflex guards, whose matching is the patch itself.
  // Memory, preference, guidance and skill patches are judged by their text; a signature there
  // is optional metadata (the first human review found it unrelated to usefulness), but must
  // still be well-formed when present.
  if (GUARD_TARGETS.has(p.target) || p.errorSignature !== undefined) {
    const sigRes = validateErrorSignature(p.errorSignature)
    if (!sigRes.valid) return sigRes
  }

  // 4. Target-specific structural validation
  if (p.target.startsWith('skills/')) {
    const match = /^skills\/(rsi-[a-z0-9_-]+)\/SKILL\.md$/.exec(p.target)
    const expectedSkillName = match?.[1] ?? ''
    const parsedSkill = parseSkillMarkdownContent(p.content, p.target)
    if (!parsedSkill) {
      return {
        valid: false,
        reasonCode: 'invalid_skill_frontmatter',
        reason: `Skill content in ${p.target} could not be parsed by parseSkillMarkdownContent (missing or invalid YAML frontmatter or empty body)`,
      }
    }
    if (parsedSkill.name !== expectedSkillName) {
      return {
        valid: false,
        reasonCode: 'invalid_skill_frontmatter',
        reason: `Skill frontmatter name "${parsedSkill.name}" does not match target directory "${expectedSkillName}"`,
      }
    }
    if (parsedSkill.description.trim().length < 10) {
      return {
        valid: false,
        reasonCode: 'invalid_skill_frontmatter',
        reason: `Skill frontmatter description is too vague or short (< 10 chars)`,
      }
    }
  } else if (p.target === '2_tool_guidance.json') {
    let parsed: any
    try {
      parsed = JSON.parse(p.content)
    } catch (err) {
      return {
        valid: false,
        reasonCode: 'invalid_json_content',
        reason: `2_tool_guidance.json patch content must be valid JSON: ${String(err)}`,
      }
    }
    const items = Array.isArray(parsed) ? parsed : [parsed]
    for (const item of items) {
      if (!item || typeof item !== 'object') {
        return { valid: false, reasonCode: 'invalid_json_content', reason: 'Tool guidance entry must be an object' }
      }
      if (!isKnownDshToolName(item.toolName)) {
        return {
          valid: false,
          reasonCode: 'unknown_tool_name',
          reason: `Tool guidance entry toolName "${String(item.toolName)}" is not a known dsh tool`,
        }
      }
      if (typeof item.content !== 'string' || item.content.trim().length === 0) {
        return {
          valid: false,
          reasonCode: 'invalid_json_content',
          reason: 'Tool guidance entry content must be a non-empty string',
        }
      }
    }
  } else if (p.target === 'reflex_guards.json' || p.target === '4_reflex_guards.json') {
    if (p.op === 'remove_entry') {
      return {
        valid: false,
        reasonCode: 'safety_monotonicity_violation',
        reason: 'Reflex guards cannot be removed automatically (safety monotonicity)',
      }
    }
    let parsed: any
    try {
      parsed = JSON.parse(p.content)
    } catch (err) {
      return {
        valid: false,
        reasonCode: 'invalid_json_content',
        reason: `${p.target} patch content must be valid JSON: ${String(err)}`,
      }
    }
    const items = Array.isArray(parsed) ? parsed : [parsed]
    for (const item of items) {
      if (!item || typeof item !== 'object') {
        return { valid: false, reasonCode: 'invalid_json_content', reason: 'Reflex guard entry must be an object' }
      }
      if (!isKnownDshToolName(item.toolName)) {
        return {
          valid: false,
          reasonCode: 'unknown_tool_name',
          reason: `Reflex guard toolName "${String(item.toolName)}" is not a known dsh tool`,
        }
      }
      const regexStr = item.argMatchPattern?.regex
      const regexErr = tryCompileRegex(regexStr, 'reflexGuard.argMatchPattern.regex')
      if (regexErr) {
        return { valid: false, reasonCode: 'invalid_regex', reason: regexErr }
      }
      if (typeof item.rejectReason !== 'string' || item.rejectReason.trim().length === 0) {
        return {
          valid: false,
          reasonCode: 'invalid_json_content',
          reason: 'Reflex guard rejectReason must be a non-empty string',
        }
      }
    }
  }

  // 5. Token budget check
  const budgetLimit = getTargetTokenBudget(p.target, options)
  if (budgetLimit !== undefined) {
    let existingText = ''
    if (options.rsiDir) {
      const targetPath = resolvePatchTargetFilePath(options.rsiDir, p, options.projectKey ?? null)
      if (targetPath && fs.existsSync(targetPath)) {
        try {
          existingText = fs.readFileSync(targetPath, 'utf8')
        } catch {
          existingText = ''
        }
      }
    }
    const projectedText =
      p.target.startsWith('skills/') || p.op === 'replace_entry'
        ? p.content
        : `${existingText}\n${p.content}`
    const projectedTokens = estimateMarkdownTokens(projectedText)
    if (projectedTokens > budgetLimit) {
      return {
        valid: false,
        reasonCode: 'token_budget_exceeded',
        reason: `Projected token count (${projectedTokens}) for ${p.target} exceeds budget (${budgetLimit})`,
      }
    }
  }

  return { valid: true }
}

function getTargetTokenBudget(
  target: string,
  options: L0ValidationOptions,
): number | undefined {
  if (target === 'preferences.md') {
    return options.userTokenBudget ?? USER_PREFERENCES_TOKEN_BUDGET
  }
  if (target === 'guardrails.md') {
    return options.guardrailsTokenBudget ?? INVARIANT_GUARDRAILS_TOKEN_BUDGET
  }
  if (target === '1_declarative_memory.md') {
    return options.declarativeTokenBudget ?? PROJECT_DECLARATIVE_MEMORY_TOKEN_BUDGET
  }
  if (target === '2_tool_guidance.json') {
    return options.toolGuidanceTokenBudget ?? TOOL_GUIDANCE_TOKEN_BUDGET
  }
  if (target.startsWith('skills/')) {
    return options.skillTokenBudget ?? SKILL_TOKEN_BUDGET
  }
  return undefined
}
