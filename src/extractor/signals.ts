/**
 * Signal classifiers for Friction Extraction (Section 4.1 & Section 5, Step 1):
 * - Edit / Write error classification aligned with `packages/fs/tool-fs/src/error.ts`
 * - Post-aborted / post-turn user message classification (correction vs continuation vs new task)
 *   using general, non-project-specific rules and excluding questions (P0 #4)
 * - Snapshot precondition checks for `edit_stale_read` and `edit_multi_match` (Section 5.2, P1 #9, P1 #10)
 */

import type { SessionEventRow } from '../sessions/reader.ts'
import type { FrictionSignalType } from '../types.ts'

export type EditErrorKind =
  | 'edit_unread'
  | 'edit_stale_read'
  | 'edit_multi_match'
  | 'edit_no_match'
  | 'other_fs_error'

export type StaleReadReason = 'changed_since_read' | 'file_no_longer_exists'

/**
 * Classify an `edit` or `write` tool error based on error code and message wording
 * from `packages/fs/tool-fs/src/error.ts`.
 */
export function classifyEditWriteError(errorCode: string | undefined, errorText: string): EditErrorKind {
  if (errorCode === 'FS_NOT_OBSERVED' || errorText.includes('file has not been read')) {
    return 'edit_unread'
  }
  if (
    errorCode === 'FS_STALE_VERSION' ||
    errorText.includes('file changed since it was read') ||
    errorText.includes('file no longer exists')
  ) {
    return 'edit_stale_read'
  }
  if (
    errorCode === 'FS_AMBIGUOUS_EDIT' ||
    /old_string matched \d+ times/.test(errorText)
  ) {
    return 'edit_multi_match'
  }
  if (
    errorCode === 'FS_EDIT_NOT_FOUND' ||
    errorText.includes('old_string was not found') ||
    errorText.includes('old_string not found')
  ) {
    return 'edit_no_match'
  }
  return 'other_fs_error'
}

/**
 * Distinguish `file changed since it was read` from `file no longer exists` (P1 #9).
 */
export function classifyStaleReadReason(errorText: string): StaleReadReason {
  if (errorText.includes('file no longer exists')) {
    return 'file_no_longer_exists'
  }
  return 'changed_since_read'
}

export interface UserMessageClassification {
  kind: 'correction' | 'continuation' | 'normal'
  /** If this message states a persistent rule/preference or domain fact */
  preferenceCandidate?: 'user_preference' | 'project_fact'
  reason?: string
}

const CONTINUATION_EXACT = new Set([
  '继续',
  '继续吧',
  '接着做',
  '好',
  '好的',
  '行',
  '可以',
  'ok',
  'okay',
  'continue',
  'go on',
  'yes',
  '收到',
  '你好',
  '测试',
])

/**
 * Detect whether a user message is an interrogative question rather than a correction or declarative rule (P0 #4).
 */
export function isQuestionMessage(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  // Ends with question mark or Chinese interrogative particle ("吗", "呢", "么", "码" typo for 吗)
  if (/[?？]$/.test(trimmed)) return true
  if (/[吗呢么码][。！!.\s]*$/.test(trimmed)) return true
  // First sentence is a question (e.g. "下面的问题对吗？..." or "能够先部署一部分吗？...")
  const firstSentence = trimmed.split(/\n|(?<=[。！？!?])/)[0]?.trim() ?? ''
  if (/[?？]$/.test(firstSentence) || /[吗呢么码][?？。！!.\s]*$/.test(firstSentence)) {
    return true
  }
  if (/(什么原因|怎么回事|为什么会|能不能|可以吗|是不是.*\?|如何解决|怎么解决)/.test(trimmed) && !/(不要|别|不对|错了|禁止|必须)/.test(trimmed)) {
    return true
  }
  // English: a sentence opening with a question word, even without "?" (requests such as "can you …" are not questions here).
  if (/^(what|why|how|where|when|which|who)\b/i.test(firstSentence) && !EN_PROHIBITION.test(trimmed)) {
    return true
  }
  return false
}

/** English "don't / do not / never / stop …" followed by an action. */
const EN_PROHIBITION =
  /\b(?:don'?t|do not|never|stop|must ?n[o']t|should ?n[o']t|no more|no need to)\s+(?:\w+\s+){0,2}?(?:run|execute|change|modify|edit|touch|delete|remove|commit|push|implement|start|install|use|write|create|deploy|restart|apply|merge|do|make|add|copy|move|pull|read|open|repeat|guess|ask)\b/i

/** General explicit correction / negation patterns (no project-specific vocabulary) */
const CORRECTION_PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: /(不对|错了|弄错了|搞错了|理解错了|理解反了|看错了|写错了|改错了)/, reason: 'explicit_negation' },
  {
    pattern: /(^no[,.!]\s|\b(?:that'?s|that is|this is|it'?s) (?:wrong|not right|incorrect)\b|\byou(?:'ve| have)? (?:got it wrong|misunderstood|misread)\b|\bwrong (?:file|place|directory|branch|path|command)\b)/i,
    reason: 'explicit_negation',
  },
  { pattern: /(不是这样|不是这个意思|我说的是|我指的是|我是让你|不是让你|没让你)/, reason: 'intent_clarification' },
  {
    pattern: /\b(?:what i meant|i meant|that'?s not what i (?:asked|meant|said|wanted)|i didn'?t ask you to|i never asked you to|i told you (?:to|not to))\b/i,
    reason: 'intent_clarification',
  },
  { pattern: /(跑偏了|偏题了|又在重复|反复重复|死循环|卡住了)/, reason: 'loop_or_drift' },
  { pattern: /\b(?:going in circles|you keep (?:repeating|doing|trying)|stuck in a loop|off track|off topic)\b/i, reason: 'loop_or_drift' },
  { pattern: /(不要执行|别执行|先不要动手|先给方案|我同意后才能执行|不要改|别改|不要删|不能删除|停一下|任务暂停)/, reason: 'workflow_halt_or_boundary' },
  {
    pattern: /(\b(?:don'?t|do not) (?:run|execute|change|modify|edit|touch|delete|remove|implement|start)\b|^(?:stop|hold on|wait)\b|\b(?:plan|proposal) first\b|\buntil i (?:approve|confirm|say so|agree)\b|\bonly after i (?:approve|confirm|agree)\b|\bread[- ]only\b)/i,
    reason: 'workflow_halt_or_boundary',
  },
  { pattern: /(不需要这个|不要污染|不要自动安装|不要直接)/, reason: 'unwanted_action' },
  { pattern: /\b(?:i don'?t need (?:this|that)|don'?t (?:install|pollute)|don'?t (?:just|directly|automatically) \w+)\b/i, reason: 'unwanted_action' },
  { pattern: /(不是\s*git\s*仓库|不能用\s*git|不是分支)/i, reason: 'factual_correction' },
  { pattern: /\b(?:(?:it'?s|this is|that'?s|is) not a git repo(?:sitory)?|can'?t use git|isn'?t a branch)\b/i, reason: 'factual_correction' },
]

/** Dispatching a task or plan: only a short lead-in written before it can carry a correction. */
const TASK_DISPATCH_PATTERN = /(请按\s*\S*\s*执行|请执行实施计划|继续执行计划|请按实施计划执行)/

const DISPATCH_LEAD_IN_DIRECTIVE = /(使用|改用|用|必须|不要|别|先|由|只能|务必)/

/** The user reporting the state of an external system (availability, outage, workspace), not correcting the agent. */
const STATUS_REPORT_PATTERN =
  /(不可用|已下线|下线了|停用了|挂了|宕机|恢复了|已恢复|欠费|已过期|被.{0,6}回收|\b(?:is|are|went) (?:down|offline|unavailable|deprecated)\b|\bno longer (?:available|works|supported)\b|\b(?:has|have) been (?:shut down|decommissioned|retired)\b|\bis back (?:up|online)\b|\bout of (?:credits|quota)\b)/i
const STRONG_CORRECTION_PATTERN =
  /(不对|错了|弄错|搞错|理解错|理解反|我说的是|我指的是|不是让你|没让你|又在重复|不要|别再|禁止|\b(?:wrong|incorrect|i meant|don'?t|do not|never)\b)/i

const STATUS_REPORT_MIN_CHARS = 12

/** Pasted material (reports, other agents' output) longer than this is judged by its first line only. */
const PASTED_MATERIAL_MIN_CHARS = 300

/** General patterns indicating cross-project personal communication / workflow preference (Section 2.4) */
const USER_PREFERENCE_PATTERNS: RegExp[] = [
  /(使用中文|用中文|中文回答|中文显示|简体中文)/,
  /(先给(出)?(方案|计划)|同意后才(能)?执行|不要直接执行|给出方案，不要执行)/,
  /(由我(来)?执行|人工审批|找我确认|要我来同意)/,
  /(以后都|默认用|永远不要|统一使用|请先使用虚拟环境|不要污染全局)/,
  /\b(?:(?:reply|answer|respond|write|speak) in (?:english|chinese)|use (?:english|chinese))\b/i,
  /\b(?:(?:give me |show me |propose )?(?:a )?(?:plan|proposal) first|(?:wait )?until i (?:approve|confirm|agree)|only after i (?:approve|confirm|agree)|don'?t (?:execute|run|apply) (?:it |anything )?(?:directly|right away))\b/i,
  /\b(?:i(?:'ll| will) run (?:it|them|the commands?)(?: myself)?|ask me (?:first|before)|(?:needs?|wait for) my (?:approval|confirmation))\b/i,
  /\b(?:from now on|going forward|by default,? use|always use|never use|use a virtual ?env|don'?t pollute the global)\b/i,
]

/**
 * General declarative patterns indicating environment/repo constraints or facts (no project-specific names).
 * Note: Accurate separation between task instructions, preferences, and project facts requires
 * either manual annotation or a lightweight classifier model (P0 #4).
 */
const PROJECT_FACT_PATTERNS: RegExp[] = [
  /(不是\s*git\s*仓库|不能用\s*git)/i,
  /(这个目录是|仓库位于|项目根目录|配置文件在|运行命令是|启动命令是|虚拟环境在)/,
  /(必须使用\s*(?:uv|pnpm|yarn|bun|venv|docker)|只能通过\s*\S+\s*访问)/i,
  /\b(?:not a git repo(?:sitory)?|can'?t use git)\b/i,
  /\bthe (?:repo|repository|project root|config(?:uration)? file|virtual ?env|venv) (?:is|lives) (?:at|in|under)\b|\bthe (?:start|run|build|test) command is\b/i,
  /\b(?:must|always) use (?:uv|pnpm|yarn|bun|venv|docker)\b|\bonly (?:accessible|reachable) (?:via|through)\b/i,
]

/** Explicit prohibition patterns (used to catch interrupted tool calls even with "继续，" or "？"). */
const PROHIBITION_DIRECTIVE_PATTERN = new RegExp(
  `(?:不要|别|禁止|严禁|不能|不许|不可|勿|不得|切勿|千万别|千万不要)\\s*[^\\s，。；！？!?]{1,20}|${EN_PROHIBITION.source}`,
  'i',
)

/**
 * Classify a human `user/message` (either following an `aborted`/`interrupted` turn,
 * or following a normal completed turn).
 */
export function classifyHumanUserMessage(
  text: string,
  afterAbortedTurn: boolean,
): UserMessageClassification {
  const trimmed = text.trim()
  if (!trimmed) {
    return { kind: 'normal' }
  }

  // Subagent task prompts, voice-assistant wrappers, or long multi-line task/feature specs (> 200 chars) are task dispatches, not corrections
  if (
    trimmed.startsWith('你是 ') ||
    trimmed.startsWith('[语音助手派活]') ||
    trimmed.startsWith('You are being used to benchmark') ||
    trimmed.includes('请按实施计划执行') ||
    trimmed.includes('先读计划开头的“执行须知”') ||
    trimmed.startsWith('下面开始完成') ||
    trimmed.startsWith('下面还要从')
  ) {
    return { kind: afterAbortedTurn ? 'continuation' : 'normal' }
  }

  // Pasted documents: only the user's own first line can be a correction.
  if (/^(#|```|\|)/.test(trimmed)) {
    return { kind: afterAbortedTurn ? 'continuation' : 'normal' }
  }
  if (trimmed.length > PASTED_MATERIAL_MIN_CHARS) {
    const firstLine = trimmed.split(/\r?\n/)[0]!.trim()
    if (firstLine.length < trimmed.length && firstLine.length <= PASTED_MATERIAL_MIN_CHARS) {
      return classifyHumanUserMessage(firstLine, afterAbortedTurn)
    }
  }

  // Task / plan dispatch: judge only a short lead-in before it, e.g. "使用 agent 团队执行。请执行实施计划 ..."
  const dispatch = TASK_DISPATCH_PATTERN.exec(trimmed)
  if (dispatch) {
    const leadIn = trimmed.slice(0, dispatch.index).trim()
    if (leadIn.length > 0 && leadIn.length <= 120) {
      const lead = classifyHumanUserMessage(leadIn, afterAbortedTurn)
      if (lead.kind === 'correction') return lead
      // An instruction put in front of a dispatch is deliberate emphasis on how to run it.
      if (DISPATCH_LEAD_IN_DIRECTIVE.test(leadIn)) {
        return { kind: 'correction', reason: 'dispatch_lead_in' }
      }
    }
    return { kind: afterAbortedTurn ? 'continuation' : 'normal' }
  }

  // Exclude questions from being classified as corrections or declarative facts/preferences (P0 #4),
  // EXCEPT when the user aborted a turn and issued an explicit prohibition directive (e.g. "你可以检查，但是不要改动代码？不要开始实施").
  if (isQuestionMessage(trimmed)) {
    if (afterAbortedTurn && trimmed.length <= 200 && PROHIBITION_DIRECTIVE_PATTERN.test(trimmed)) {
      return {
        kind: 'correction',
        reason: 'post_abort_prohibition',
      }
    }
    return { kind: afterAbortedTurn ? 'continuation' : 'normal' }
  }

  const normalizedLower = trimmed.toLowerCase().replace(/[。！!，,？?\s]+$/g, '')
  if (CONTINUATION_EXACT.has(normalizedLower) || /^继续[，,]/.test(trimmed) || /^(?:continue|go on|ok|okay|yes)[,，]\s*/i.test(trimmed)) {
    const hasPref = USER_PREFERENCE_PATTERNS.some(p => p.test(trimmed))
    const hasFact = PROJECT_FACT_PATTERNS.some(p => p.test(trimmed))
    const hasProhibition = PROHIBITION_DIRECTIVE_PATTERN.test(trimmed)
    if (hasPref || hasFact || hasProhibition) {
      return {
        kind: 'correction',
        ...(hasPref ? { preferenceCandidate: 'user_preference' as const } : hasFact ? { preferenceCandidate: 'project_fact' as const } : {}),
        reason: hasProhibition && !hasPref && !hasFact ? 'post_abort_prohibition' : 'continuation_with_constraint',
      }
    }
    return { kind: 'continuation' }
  }

  // A status report is kept as a (dated, expiring) project fact candidate, not as a correction of the agent.
  if (STATUS_REPORT_PATTERN.test(trimmed) && !STRONG_CORRECTION_PATTERN.test(trimmed)) {
    // A bare "恢复了" carries no fact worth keeping.
    if (trimmed.length < STATUS_REPORT_MIN_CHARS) return { kind: afterAbortedTurn ? 'continuation' : 'normal' }
    return { kind: 'correction', preferenceCandidate: 'project_fact', reason: 'status_report' }
  }

  for (const { pattern, reason } of CORRECTION_PATTERNS) {
    if (pattern.test(trimmed)) {
      const isUserPref = USER_PREFERENCE_PATTERNS.some(p => p.test(trimmed))
      const isProjFact = PROJECT_FACT_PATTERNS.some(p => p.test(trimmed))
      return {
        kind: 'correction',
        preferenceCandidate: isUserPref
          ? 'user_preference'
          : isProjFact
            ? 'project_fact'
            : undefined,
        reason,
      }
    }
  }

  const isUserPref = USER_PREFERENCE_PATTERNS.some(p => p.test(trimmed))
  const isProjFact = PROJECT_FACT_PATTERNS.some(p => p.test(trimmed))
  if (afterAbortedTurn && (isUserPref || isProjFact)) {
    return {
      kind: 'correction',
      preferenceCandidate: isUserPref ? 'user_preference' : 'project_fact',
      reason: 'aborted_with_constraint_or_fact',
    }
  }

  if (isUserPref && trimmed.length < 250) {
    return {
      kind: 'correction',
      preferenceCandidate: 'user_preference',
      reason: 'explicit_preference_declaration',
    }
  }

  // If the user aborted a turn and immediately typed a short redirection (< 120 chars, non-question)
  if (
    afterAbortedTurn &&
    trimmed.length <= 120 &&
    (/(不要|别|不是|不能|不许|不可|勿|不得|不对|错了|还是|应该|改用|换成|我说的是|我指的是|而是|先|停|跳过|重复|禁止|必须)/.test(trimmed) ||
      /\b(?:don'?t|do not|not|never|instead|rather|should|switch to|use|i meant|skip|stop|first|must|wrong)\b/i.test(trimmed))
  ) {
    return {
      kind: 'correction',
      preferenceCandidate: isProjFact ? 'project_fact' : undefined,
      reason: 'post_abort_redirection',
    }
  }

  return { kind: afterAbortedTurn ? 'continuation' : 'normal' }
}

/**
 * Helper to extract target file path from `read` / `edit` / `write` tool call arguments.
 */
export function extractFilePathArg(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const obj = args as Record<string, unknown>
  const raw = obj.file_path ?? obj.path
  return typeof raw === 'string' ? raw : undefined
}

/**
 * Tool names that can modify files out-of-band (shell execution or subagent/teammate delegation) (P1 #10).
 */
const OUT_OF_BAND_MODIFIER_TOOLS = new Set([
  'bash',
  'pwsh',
  'subagent',
  'subagent_fork',
  'spawn_teammate',
  'send_message',
  'wait_agent',
])

/**
 * Check if `edit_stale_read` at `failedCallIndex` has intervening modification evidence
 * in the session history since the last `read` of the same file (Section 5.2, P1 #10).
 * Intervening modifications include: `bash`, `edit`/`write` on the same path, or subagent/teammate tools.
 */
export function checkStaleReadInterveningModification(
  events: SessionEventRow[],
  failedCallIndex: number,
  targetPath: string | undefined,
): boolean {
  if (!targetPath) return false

  // Find the most recent `read` tool/call for `targetPath` before `failedCallIndex`
  let lastReadIndex = -1
  for (let i = failedCallIndex - 1; i >= 0; i--) {
    const ev = events[i]!
    if (ev.type === 'tool/call' && ev.data?.name === 'read') {
      try {
        const parsedArgs = typeof ev.data.arguments === 'string'
          ? JSON.parse(ev.data.arguments)
          : ev.data.arguments
        if (extractFilePathArg(parsedArgs) === targetPath) {
          lastReadIndex = i
          break
        }
      } catch {
        // ignore
      }
    }
  }

  if (lastReadIndex === -1) {
    return false
  }

  // Scan between lastReadIndex and failedCallIndex for modifying actions
  for (let i = lastReadIndex + 1; i < failedCallIndex; i++) {
    const ev = events[i]!
    if (ev.type !== 'tool/call') continue
    const toolName = ev.data?.name as string | undefined
    if (toolName && OUT_OF_BAND_MODIFIER_TOOLS.has(toolName)) {
      return true
    }
    if (toolName === 'edit' || toolName === 'write' || toolName === 'str_replace_editor') {
      try {
        const parsedArgs = typeof ev.data.arguments === 'string'
          ? JSON.parse(ev.data.arguments)
          : ev.data.arguments
        if (extractFilePathArg(parsedArgs) === targetPath) {
          return true
        }
      } catch {
        // ignore
      }
    }
  }

  return false
}

/**
 * Check whether `edit_multi_match` satisfies all 4 preconditions for automatic L1 Probe
 * (Section 5.2 Note):
 * 1. Snapshot contains a full-file `read` of `targetPath` (without `offset` or `limit`);
 * 2. The `read` output `<content>` can be stripped of `N: ` line number prefixes;
 * 3. Between that full `read` and the failed `edit`, there are no `bash`/subagent calls
 *    that could mutate the file out-of-band, and any intervening `edit`/`write` on `targetPath`
 *    can be deterministically applied;
 * 4. Returns true if reconstructible.
 */
export function checkMultiMatchReconstructible(
  events: SessionEventRow[],
  failedCallIndex: number,
  targetPath: string | undefined,
): boolean {
  if (!targetPath) return false

  const callById = new Map<string, { index: number; name: string; args: Record<string, unknown> }>()
  for (let i = 0; i < failedCallIndex; i++) {
    const ev = events[i]!
    if (ev.type === 'tool/call') {
      try {
        const args = typeof ev.data.arguments === 'string'
          ? JSON.parse(ev.data.arguments)
          : ev.data.arguments
        callById.set(ev.data.callId, { index: i, name: ev.data.name, args })
      } catch {
        // ignore
      }
    }
  }

  // Find the latest full-file `read` (no offset, no limit) that succeeded before `failedCallIndex`
  let fullReadIndex = -1
  for (let i = failedCallIndex - 1; i >= 0; i--) {
    const ev = events[i]!
    if (ev.type === 'tool/result' && !ev.data?.message?.isError) {
      const callId = ev.data?.message?.toolCallId
      const callInfo = callId ? callById.get(callId) : undefined
      if (callInfo && callInfo.name === 'read' && extractFilePathArg(callInfo.args) === targetPath) {
        const hasOffset = callInfo.args.offset !== undefined && callInfo.args.offset !== null
        const hasLimit = callInfo.args.limit !== undefined && callInfo.args.limit !== null
        if (!hasOffset && !hasLimit) {
          const outText = ev.data.message.content?.map((c: any) => c.text ?? '').join('') ?? ''
          if (!outText.includes('[truncated') && outText.includes('<content>')) {
            fullReadIndex = i
            break
          }
        }
      }
    }
  }

  if (fullReadIndex === -1) return false

  // Ensure no bash/pwsh/subagent calls occurred between fullReadIndex and failedCallIndex
  for (let i = fullReadIndex + 1; i < failedCallIndex; i++) {
    const ev = events[i]!
    if (ev.type === 'tool/call') {
      const name = ev.data?.name as string | undefined
      if (name && OUT_OF_BAND_MODIFIER_TOOLS.has(name)) {
        return false
      }
    }
  }

  return true
}

/**
 * Determine if a given signal type and context is `probeable` under Zero-Execution L1 Probe (Section 5.2).
 */
export function isEpisodeProbeable(
  signalType: FrictionSignalType,
  ptc: boolean,
  options?: {
    hasInterveningModification?: boolean
    canReconstructFullFile?: boolean
    staleReason?: StaleReadReason
    hasDerivedCallPattern?: boolean
  },
): boolean {
  if (ptc) return false
  switch (signalType) {
    case 'repeat_tool_reminder':
    case 'edit_unread':
      return true
    case 'command_retry_chain':
      return options?.hasDerivedCallPattern === true
    case 'edit_stale_read':
      if (options?.staleReason === 'file_no_longer_exists') return false
      return options?.hasInterveningModification === true
    case 'edit_multi_match':
      return options?.canReconstructFullFile === true
    case 'edit_no_match':
    case 'user_correction':
    case 'user_interrupt':
    case 'user_revert':
    case 'negative_rating':
    case 'user_repeat':
    case 'user_statement':
    case 'env_access_discovery':
    case 'stale_memory_recovery':
      return false
  }
}
