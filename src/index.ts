/**
 * Main plugin entry for `@deepseek-ai/dsh-rsi-memory` (Stage 1).
 *
 * Mounts:
 * 1. `~/.dsh/rsi` repository & `.gitignore` initialization (`initRsiRepo`)
 * 2. Global Invariant guardrails (`order: 550`) and User preferences (`order: 560`)
 *    via `ctx.inject(['systemPrompt'], ...)` (`mountGlobalSections`)
 * 3. Global Invariant reflex guards via `ctx.inject(['tools'], ...)` (`mountGlobalGuards`)
 * 4. Global `rsi-memory` SkillProvider (`rank: 550`) via `ctx.inject(['skills'], ...)` (`mountRsiSkillProvider`)
 * 5. `/rsi-remember` fast-track command via `ctx.inject(['commands'], ...)` (`mountRememberCommand`)
 * 6. Session / Agent scoped Domain memory (`order: 990`, `order: 9500`) and
 *    Domain reflex guards via `agent/created` (`mountSessionScopeHook`)
 * 7. Real-time session teardown Friction Extractor via `session/disposed` (`mountRealtimeFrictionExtractor`)
 */

import { mountApproveCommands } from './commands/approve.ts'
import { mountMemoryCommands } from './commands/memory.ts'
import { mountRememberCommand } from './commands/remember.ts'
import type { RsiBudgetConfig } from './evolution/budget.ts'
import type { EvolutionQueueController } from './evolution/queue.ts'
import { mountAutoEvolution, type SessionExtractConfig } from './evolution/auto.ts'
import { createEvolutionQueue } from './evolution/queue.ts'
import { mountRealtimeFrictionExtractor } from './extractor/index.ts'
import { mountGlobalGuards, mountGlobalSections } from './loader/global.ts'
import type { ToolExecutionLike } from './loader/guard-compiler.ts'
import { getDefaultRsiDir, initRsiRepo } from './loader/rsi-repo.ts'
import { mountSessionScopeHook } from './loader/session-scope.ts'
import type { MountedRsiSkillProvider } from './loader/skill-provider.ts'
import { mountRsiSkillProvider } from './loader/skill-provider.ts'
import type { ReflexGuardRule } from './types.ts'

export const name = 'dsh-rsi-memory'

export interface RsiPluginConfig {
  rsiDir?: string
  homeDir?: string
  budget?: RsiBudgetConfig
  /** Idle timeout in ms after `turn/end` before extracting friction (default: 10 minutes) */
  idleExtractMs?: number
  /**
   * Silent automatic evolution (default on): learn from idle sessions and history, gate with the
   * model reviewer, apply, watch on trial, roll back what makes things worse. Spends model
   * tokens within `budget.dailyTokens` (default 200k/day). `false` keeps memory static.
   */
  autoPropose?: boolean
  /** Reading finished sessions with the model to learn habits; see `SessionExtractConfig`. */
  extract?: SessionExtractConfig
  /** Unattended correction: habits against the user's own past words, logins against connections, procedures against later runs (default on). */
  selfCheck?: { enabled?: boolean }
  /** Remember on this machine how to log in to the user's servers, never a password (default on). */
  machineAccess?: { enabled?: boolean }
  /** Keep ways of doing recurring tasks that worked, as skills that load on demand (default off). */
  procedures?: { enabled?: boolean }
  /** Remember which existing skill, or which call, does what the user asks for by name; one line each, no skill is written (default on). */
  pointers?: { enabled?: boolean }
  /** Output cap per background model call (default 32768; reasoning models need room). */
  maxTokens?: number
  /** Delay before the startup history scan (default 60s). */
  startupDelayMs?: number
  onIntercept?: (rule: ReflexGuardRule, execution: Readonly<ToolExecutionLike>) => void
  onWarn?: (message: string) => void
}

export interface RsiPluginHandle {
  (): void
  readonly rsiDir: string
  readonly skillProvider: MountedRsiSkillProvider
  readonly evolutionQueue: EvolutionQueueController
  dispose(): void
}

/** Automatic evolution is the default; `autoPropose: false` turns it off. */
export function isAutoProposeEnabled(config: RsiPluginConfig): boolean {
  return config.autoPropose !== false
}

export function apply(ctx: any, config: RsiPluginConfig = {}): RsiPluginHandle {
  const rsiDir = config.rsiDir ?? getDefaultRsiDir(config.homeDir)
  const warn =
    config.onWarn ??
    ((msg: string) => {
      const formatted = `[dsh-rsi-memory] ${msg}`
      if (typeof ctx.logger?.warn === 'function') {
        ctx.logger.warn(formatted)
        return
      }
      try {
        process.stderr.write(`${formatted}\n`)
      } catch {
        // ignore
      }
    })

  try {
    initRsiRepo(rsiDir)
  } catch (err) {
    warn(`Failed to initialize RSI repository at "${rsiDir}": ${String(err)}`)
  }

  const opts = {
    rsiDir,
    ...(config.homeDir !== undefined ? { homeDir: config.homeDir } : {}),
    ...(config.onIntercept !== undefined ? { onIntercept: config.onIntercept } : {}),
    onWarn: warn,
  }

  let provider: MountedRsiSkillProvider = {
    providerName: 'rsi-memory',
    rank: 550,
    invalidate() {},
    dispose() {},
  }

  const skillProviderProxy: MountedRsiSkillProvider = {
    providerName: 'rsi-memory',
    rank: 550,
    invalidate() {
      provider.invalidate()
    },
    dispose() {
      provider.dispose()
    },
  }

  ctx.inject(['systemPrompt'], (c: any) => {
    mountGlobalSections(c.systemPrompt, { ...opts, machineAccess: config.machineAccess?.enabled !== false, correctLogins: config.selfCheck?.enabled !== false })
  })
  ctx.inject(['tools'], (c: any) => {
    mountGlobalGuards(c.tools, opts)
  })
  ctx.inject(['skills'], (c: any) => {
    provider = mountRsiSkillProvider(c, { ...opts, correctProcedures: config.selfCheck?.enabled !== false })
  })
  ctx.inject(['commands'], (c: any) => {
    mountRememberCommand(c, opts)
    mountMemoryCommands(c, opts)
    mountApproveCommands(c, { ...opts, skillProvider: skillProviderProxy })
  })

  const evolutionQueue = createEvolutionQueue(ctx, {
    rsiDir,
    budget: config.budget,
    onWarn: warn,
  })
  const auto = isAutoProposeEnabled(config) && typeof ctx.on === 'function'
    ? mountAutoEvolution(ctx, {
        rsiDir,
        ...(config.budget !== undefined ? { budget: config.budget } : {}),
        ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
        ...(config.extract !== undefined ? { extract: config.extract } : {}),
        ...(config.selfCheck !== undefined ? { selfCheck: config.selfCheck } : {}),
        ...(config.machineAccess !== undefined ? { machineAccess: config.machineAccess } : {}),
        ...(config.procedures !== undefined ? { procedures: config.procedures } : {}),
        ...(config.pointers !== undefined ? { pointers: config.pointers } : {}),
        ...(config.startupDelayMs !== undefined ? { startupDelayMs: config.startupDelayMs } : {}),
        onWarn: warn,
      })
    : undefined

  let disposeSessionScopeHook: (() => void) | undefined
  let disposeRealtimeExtractor: (() => void) | undefined
  if (typeof ctx.on === 'function') {
    disposeSessionScopeHook = mountSessionScopeHook(ctx, { ...opts, pointers: config.pointers?.enabled !== false, correctPointers: config.selfCheck?.enabled !== false })
    disposeRealtimeExtractor = mountRealtimeFrictionExtractor(ctx, {
      ...opts,
      ...(config.idleExtractMs !== undefined ? { idleExtractMs: config.idleExtractMs } : {}),
      onExtracted(session, episodes) {
        auto?.onSessionExtracted(session, episodes)
      },
    })
  }

  ctx.emit?.('rsi-memory/mounted', { name: 'rsi-memory', rsiDir })

  const noopDispose = (): void => {
    auto?.dispose()
    evolutionQueue.dispose()
    provider.dispose()
    disposeRealtimeExtractor?.()
    disposeSessionScopeHook?.()
  }
  const handle = Object.assign(noopDispose, {
    rsiDir,
    skillProvider: skillProviderProxy,
    evolutionQueue,
    dispose: noopDispose,
  }) as RsiPluginHandle

  return handle
}

export default { name, apply }

export * from './commands/approve.ts'
export * from './commands/remember.ts'
export * from './evolution/budget.ts'
export * from './evolution/cluster.ts'
export * from './evolution/external-memory.ts'
export * from './evolution/llm-client.ts'
export * from './evolution/portable-export.ts'
export * from './evolution/probe-l0.ts'
export * from './evolution/procedure-extract.ts'
export * from './evolution/procedures.ts'
export * from './evolution/pointers.ts'
export * from './evolution/propose-cli.ts'
export * from './evolution/proposer.ts'
export * from './evolution/queue.ts'
export * from './evolution/roi.ts'
export * from './evolution/sync.ts'
export * from './extractor/index.ts'
export * from './extractor/tool-runs.ts'
export * from './loader/global.ts'
export * from './loader/guard-compiler.ts'
export * from './loader/project-key.ts'
export * from './loader/rsi-repo.ts'
export * from './loader/session-scope.ts'
export * from './loader/skill-provider.ts'
export * from './types.ts'
