/**
 * Core data structures for dsh-rsi-memory (Stage 0 ~ Stage 4).
 * Strictly aligned with IMPLEMENTATION.md Section 2.3 and Section 4.
 */

import type { UserQuote } from './evolution/evidence.ts'


export interface ProjectKey {
  /** Directory name under ~/.dsh/rsi/projects/, e.g. 'monitor-3f9a1c2e' (readable prefix + short hash) */
  key: string
  kind: 'git' | 'directory'
  /** git: main worktree root; directory: realpath(cwd) */
  root: string
  /** Only present for git projects */
  gitCommonDir?: string
  /** Normalized, credential-free git origin URL (e.g. `github.com/owner/repo`) for cross-machine alignment */
  remoteUrl?: string
}

export type FrictionSignalType =
  | 'user_correction'      // aborted 回合后的下一条用户消息、或普通回合后被判定为纠正 / 否定的用户消息
  | 'user_interrupt'       // turn/end reason 为 aborted / interrupted，且后续没有纠正文本（如只说“继续”）
  | 'user_revert'          // workspace/changes 显示用户回滚了 agent 刚做的修改
  | 'repeat_tool_reminder' // 原生 guard/repeat-tool-reminder 触发（排除 wait_agent / job_output 等轮询工具）
  | 'edit_unread'          // edit / write 报 “file has not been read”（dsh 强制先读后改），实测最多
  | 'edit_stale_read'      // edit / write 报 “file changed since it was read”
  | 'edit_multi_match'     // edit 报 old_string 匹配到多处
  | 'edit_no_match'        // edit 报 old_string 未匹配（常见原因是模型臆造了代码）
  | 'command_retry_chain'  // 同一意图下连续更换命令写法重试（依据 [exit code: N] 判断失败）
  | 'negative_rating'      // message-feedback 中的“踩”，或审批 rejected（弱信号，仅作加权）
  | 'user_repeat'          // 用户在另一个会话里重复说了已经说过的信息（“说过的事不用再说”的核心信号）
  | 'user_statement'       // 用户主动交代、明确要求长期遵守的信息（“记住”“以后”“每次都”“一律”）
  | 'env_access_discovery' // 零口述客观观察：免密 SSH 别名/跳板拓扑、.env 变量名地图、跨会话重复环境摸底（0 明文密钥）
  | 'stale_memory_recovery'// 零口述自动保鲜：按已有记忆中的路径/端口/标识符调用报错，同会话改用新参数成功后自动触发 replace_entry

export interface FrictionEpisode {
  sessionId: string
  episodeId: string
  /** 家目录等无项目会话为 null */
  projectKey: string | null
  signalType: FrictionSignalType
  /** 决定后台队列处理优先级与 Probe 采样预算（high / medium 进入演进，low 只记录） */
  severity: 'high' | 'medium' | 'low'
  /** 是否可在零执行条件下单步判定“复现”，决定走早停 / Probe 还是人工审批（见 5.2） */
  probeable: boolean
  /** 失败调用是否发生在 run_code 内部；为 true 时 probeable 恒为 false */
  ptc: boolean

  /**
   * L1 Probe 所需的上下文锚点（指向 session JSONL 中的事件序号，无需复制全文）。
   *
   * 【Stage 3 快照截取实现约束（P2 重要提醒）】：
   * `snapshotSeq` 存的是触发故障的 `tool/call`（或 `turn/end`）的事件序号。
   * 在 Stage 3 构造 L1 Probe 上下文快照时，**必须向前截取到产生该调用的 `assistant/message`（及同 step 的 `assistant/attempt`）之前**，
   * 以便让模型重新生成该轮的 `assistant/message`。
   * 若同一 `step` 内模型并行发出了多个 `tool/call`，同一个 `(sessionId, turn, step, signalType)` 已由提取器合并为单个 Episode（通过 `meta.parallelCallCount` 记录合并数），
   * 截取点统一为该 `step` 的 `assistant/message` 之前。
   */
  snapshotSeq: number

  /** 故障现场 (Turn t) —— 所有文本与参数在落盘与发送给 LLM 前均已经过脱敏 (redact) */
  failedAction: {
    /** 真实工具名，如 'bash' / 'edit' */
    toolName: string
    /** 经脱敏处理的 tool/call arguments */
    args: unknown
    /** bash：从结果文本中最后一次出现的 [exit code: N] 解析 */
    exitCode?: number
    errorOutput?: string
    /** 纠正类信号：用户消息原文（已脱敏） */
    userFeedback?: string
  }

  /** 恢复现场 (Turn t+k)：告诉后续 Proposer 最终是怎么走通的，将“开放推理”降维为“经验提炼” */
  resolutionAction?: {
    seq: number
    resolvedBy: 'agent_retry' | 'user_intervention' | 'unresolved'
    successfulToolCall?: {
      toolName: string
      args: unknown
    }
  }

  /** 附加诊断元数据（供 Stage 0 统计与分析使用） */
  meta?: {
    isInheritedSeedEvent?: boolean
    hasInterveningModification?: boolean
    canReconstructFullFile?: boolean
    /** 区分 write 报 `file no longer exists` 与真正的 `file changed since it was read` */
    staleReason?: 'changed_since_read' | 'file_no_longer_exists'
    /** 同一 (turn, step) 内并行触发同类错误的调用合并数 */
    parallelCallCount?: number
    /** 仅对 command_retry_chain：从失败写法到成功写法自动推导出的 callPattern 草案 */
    derivedCallPattern?: {
      badRegex: string
      goodRegex: string
    }
    preferenceCandidateKind?: 'user_preference' | 'project_fact'
    /** user_repeat: sessions in which this statement has now appeared (including this one) */
    repeatSessions?: number
    /** user_repeat: the statement appeared in more than one project */
    crossProject?: boolean
    /** user_repeat: earliest wording of the statement, the topic all its repeats cluster under */
    canonicalStatement?: string
    /**
     * Why a user message counted as a correction (e.g. `explicit_negation`, `loop_or_drift`).
     * `status_report` means the user reported an external system's state rather than
     * correcting the agent: such facts change and must be stored dated and expiring, if at all.
     */
    correctionReason?: string
    /** env_access_discovery: category key such as `env_keys:.env.local`, `toolchain:pytest` */
    discoveryCategory?: string
    /** stale_memory_recovery: exact existing memory bullet/entry that failed and should be replaced via replace_entry */
    staleMemoryEntry?: string
    /** stale_memory_recovery: target file of the stale entry (`1_declarative_memory.md` or `2_tool_guidance.json`) */
    staleMemoryTarget?: string
  }
}

export interface ErrorSignature {
  toolName: string
  /** 1. 供基线早停与 L1 Zero-Execution Probe 使用：只检查模型生成的下一个调用 */
  callPattern?: {
    field?: string        // 如 'command'
    badRegex: string      // 匹配错误写法，如 '^(python -m )?pytest\\b'
    goodRegex?: string    // 可选：期望的修正写法，如 '^uv run pytest\\b'
  }
  /** 2. 行为类错误（如“编辑前没有先读”）用调用序列谓词描述，而不是参数写法 */
  sequencePattern?: {
    /** 如 edit 之前必须对同一路径调用过 read（路径字段名由 samePathAs 指定，如 'file_path' / 'path'） */
    mustPrecede: { toolName: string; samePathAs: string }
    /** 仅当快照中自上次 read 之后存在可能修改该文件的动作（bash、对同一路径的 edit / write、子代理）时才适用 */
    onlyAfterInterveningModification?: boolean
  }
  /** 2b. old_string 唯一性检查（仅用于 edit_multi_match，且只在 5.2 的前提条件满足时启用） */
  uniqueOldString?: {
    minLinesBeyondFailed?: number
  }
  /** 3. 供会话中统计 signatureRecurrences 使用：检查真实执行结果 */
  runtimeErrorPattern?: {
    exitCode?: number     // bash 从结果文本中最后一次出现的 [exit code: N] 解析，不依赖 isError
    isError?: boolean     // 非 bash 工具（如 edit）用 isError
    outputRegex?: string
  }
}

export interface ToolGuidanceEntry {
  id: string
  toolName: 'bash' | 'pwsh' | 'read' | 'write' | 'edit' | 'str_replace_editor' | 'glob' | 'grep' | string
  content: string
  /** Optional metric signature; guidance is judged by its text. */
  target?: ErrorSignature
  evidenceSessionId: string
  createdAt: string
}

export interface ReflexGuardRule {
  id: string
  scope: 'invariant' | 'domain'
  toolName: string
  argMatchPattern: {
    field?: string
    regex: string
  }
  rejectReason: string
  approvedByHuman: boolean
  evidenceSessionId: string
}

export interface RsiMetrics {
  guardIntercepts: Record<string, number>
  toolCalls: Record<string, number>
  signatureRecurrences: Record<string, number>
}

export type ProposedPatchTarget =
  | 'guardrails.md'
  | 'preferences.md'
  | '1_declarative_memory.md'
  | '2_tool_guidance.json'
  | 'reflex_guards.json'
  | '4_reflex_guards.json'
  | `skills/rsi-${string}/SKILL.md`

export interface ProposedPatch {
  scope: 'invariant' | 'domain' | 'user'
  target: ProposedPatchTarget | string
  op: 'append' | 'replace_entry' | 'remove_entry'
  content: string
  /** 为什么这样改，引用哪几个切片；user 偏好还需说明为何跨项目适用 */
  rationale: string
  /** reflex guard 必填；其他目标可选（只作统计用，填写时必须合法） */
  errorSignature?: ErrorSignature
  evidenceEpisodeIds: string[]
  /** 当 op === 'replace_entry' 或 'remove_entry' 时，指明被替换/删除的旧条目文本或 ID */
  replacesEntry?: string
  /**
   * 当新规则与 AGENTS.md / MCP 记忆等外部已有内容矛盾时填写：
   * `"<来源标签>: <对方原句>"`。带此字段的补丁在门控时转人工审批，不自动生效。
   */
  conflictsWith?: string
  /** 支持这条内容的用户原话；合入时写入 evidence.jsonl */
  quotes?: UserQuote[]
  /** 内容有一部分没有用户原话支持 */
  quotesPartial?: boolean
  /** 用户推翻了被替换的旧条目：不继承它的原话，沿用的细节算作没有原话支持 */
  supersedes?: boolean
}

export interface PendingPatchRecord {
  id: string
  clusterId: string
  projectKey: string | null
  createdAt: string
  status: 'pending' | 'approved' | 'rejected'
  patch: ProposedPatch
  /** Diff 预览或冲突旧条目展示 */
  diffPreview: string
  /**
   * Friction topics this patch targets (`scopeKey|signalType|normalizedFeature`, tool-agnostic),
   * copied into the adoption ledger to measure recurrence after approval.
   */
  topicKeys?: string[]
  /** Set when consolidation merged several pending patches into this one */
  mergedFrom?: Array<{ patchId: string; clusterId: string }>
  conflictingExistingEntry?: string
  /** Set when merged/proposed entry exceeds ENTRY_MAX_TOKENS (150) after tightening */
  oversize?: boolean
  /** Optional explicit reason why this patch requires human review (e.g. "文件将超出上限") */
  manualReason?: string
}
