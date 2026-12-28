/**
 * Pure function to render RSI memory prompt sections for a given project.
 *
 * Aligned with the sections registered by `mountGlobalSections` and `mountAgentScopeMemory`,
 * and the canonical ordering in deepseek-harness system-prompt:
 * - order 550: invariant/guardrails.md
 * - order 560: user/preferences.md
 * - order 990: projects/<projectKey>/2_tool_guidance.json
 * - order 9500: projects/<projectKey>/1_declarative_memory.md
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ProjectKey } from '../types.ts'
import { loadToolGuidanceSectionText, projectMemorySection } from './session-scope.ts'

export function renderMemoryPrompt(
  rsiDir: string,
  projectKey?: string | ProjectKey | null,
): string {
  const parts: string[] = []

  const guardrailsPath = path.join(rsiDir, 'invariant', 'guardrails.md')
  if (fs.existsSync(guardrailsPath)) {
    const text = fs.readFileSync(guardrailsPath, 'utf8').trim()
    if (text.length > 0) parts.push(text)
  }

  const preferencesPath = path.join(rsiDir, 'user', 'preferences.md')
  if (fs.existsSync(preferencesPath)) {
    const text = fs.readFileSync(preferencesPath, 'utf8').trim()
    if (text.length > 0) parts.push(text)
  }

  const projKeyStr = typeof projectKey === 'object' && projectKey !== null ? projectKey.key : projectKey
  if (projKeyStr) {
    const projDir = path.join(rsiDir, 'projects', projKeyStr)
    const guidancePath = path.join(projDir, '2_tool_guidance.json')
    const guidanceText = loadToolGuidanceSectionText(guidancePath)
    if (guidanceText.length > 0) parts.push(guidanceText)

    const declarativePath = path.join(projDir, '1_declarative_memory.md')
    if (fs.existsSync(declarativePath)) {
      const text = fs.readFileSync(declarativePath, 'utf8').trim()
      if (text.length > 0) parts.push(projectMemorySection(text, projKeyStr))
    }
  }

  return parts.join('\n\n')
}
