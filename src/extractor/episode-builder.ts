/**
 * Episode Builder: aggregates Turn t failures and Turn t+k recovery actions
 * into structured `FrictionEpisode` objects (Section 4.1 & Section 5.1).
 *
 * Includes fixes for P0 #1 (strict retry-chain matching + no intervening edit/write),
 * P0 #2 (same-step parallel failure merging), P0 #3 (polling tool exclusion on repeat_tool_reminder),
 * P1 #9 (`file_no_longer_exists` separation), and P1 #12 (secret redaction).
 */

import { resolveProjectKey } from '../loader/project-key.ts'
import type { ParsedSessionV4, SessionEventRow } from '../sessions/reader.ts'
import type { FrictionEpisode, FrictionSignalType } from '../types.ts'
import {
  extractBashCommandIntent,
  isBenignBashNonZero,
  matchAndDeriveCommandRetry,
  parseBashExitCode,
} from './noise-filter.ts'
import { redactSensitiveText, redactUnknownValue } from './redact.ts'
import {
  harvestSessionSecrets,
  scrubEpisodesWithHarvestedSecrets,
} from './secret-harvest.ts'
import {
  checkMultiMatchReconstructible,
  checkStaleReadInterveningModification,
  classifyEditWriteError,
  classifyHumanUserMessage,
  classifyStaleReadReason,
  extractFilePathArg,
  isEpisodeProbeable,
} from './signals.ts'

interface IndexedToolCall {
  eventIndex: number
  seq: number
  turn: number
  step: number
  callId: string
  name: string
  args: unknown
  rawArgs: string
}

interface IndexedToolResult {
  eventIndex: number
  seq: number
  turn: number
  step: number
  callId: string
  isError: boolean
  errorCode?: string
  outputText: string
  exitCode?: number
}

/**
 * Polling / background status check tools where repeated calls are expected normal behavior,
 * NOT loop friction (P0 #3).
 */
const POLLING_TOOLS_EXCLUDED_FROM_REPEAT_REMINDER = new Set([
  'wait_agent',
  'job_output',
  'job_list',
  'list_agents',
  'team_task_list',
  'team_task_get',
])

/** MCP status-polling tools (e.g. `mcp__<server>__check_run`), named by their action suffix. */
const MCP_POLLING_TOOL = /^mcp__.+__(?:check_run|check_status|get_status|poll(?:_[a-z]+)*)$/

function isPollingTool(name: string): boolean {
  return POLLING_TOOLS_EXCLUDED_FROM_REPEAT_REMINDER.has(name) || MCP_POLLING_TOOL.test(name)
}

function parseJsonSafe(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function getEventText(ev: SessionEventRow): string {
  const content = ev.data?.content ?? ev.data?.message?.content
  if (!Array.isArray(content)) return ''
  return content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('')
}

/**
 * Find the resolution action (Turn t+k) after a failed tool call at `failedEventIndex`.
 */
function findResolutionAction(
  events: SessionEventRow[],
  callById: Map<string, IndexedToolCall>,
  resultByCallId: Map<string, IndexedToolResult>,
  failedCall: IndexedToolCall,
  signalType: FrictionSignalType,
): FrictionEpisode['resolutionAction'] {
  const targetPath = extractFilePathArg(failedCall.args)

  for (let i = failedCall.eventIndex + 1; i < Math.min(events.length, failedCall.eventIndex + 80); i++) {
    const ev = events[i]!

    // Check if user intervened with a human message before agent resolved it
    if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
      return {
        seq: ev.seq,
        resolvedBy: 'user_intervention',
      }
    }

    if (ev.type === 'tool/call') {
      const candidateCall = callById.get(ev.data.callId)
      const candidateRes = resultByCallId.get(ev.data.callId)
      if (!candidateCall || !candidateRes) continue

      const succeeded = !candidateRes.isError && (candidateRes.exitCode === undefined || candidateRes.exitCode === 0)
      if (!succeeded) continue

      if (
        signalType === 'edit_unread' ||
        signalType === 'edit_stale_read' ||
        signalType === 'edit_multi_match' ||
        signalType === 'edit_no_match'
      ) {
        const candPath = extractFilePathArg(candidateCall.args)
        if (
          targetPath &&
          candPath === targetPath &&
          (candidateCall.name === 'edit' || candidateCall.name === 'write' || candidateCall.name === 'str_replace_editor')
        ) {
          return {
            seq: candidateCall.seq,
            resolvedBy: 'agent_retry',
            successfulToolCall: {
              toolName: candidateCall.name,
              args: redactUnknownValue(candidateCall.args),
            },
          }
        }
      }
    }
  }

  return {
    seq: failedCall.seq,
    resolvedBy: 'unresolved',
  }
}

export interface ExtractOptions {
  /** Whether to skip events inherited from a parent seeded session (default: true) */
  deduplicateInherited?: boolean
  /** Whether to merge parallel failures within the same `(sessionId, turn, step, signalType)` (default: true, P0 #2) */
  mergeSameStepParallel?: boolean
}

/**
 * Extract all `FrictionEpisode`s from a parsed v4 session.
 */
export function buildEpisodesFromSession(
  session: ParsedSessionV4,
  options: ExtractOptions = {},
): FrictionEpisode[] {
  const deduplicateInherited = options.deduplicateInherited ?? true
  const mergeSameStepParallel = options.mergeSameStepParallel ?? true
  const events = session.events

  const projKeyObj = resolveProjectKey(session.header.cwd)
  const projectKey = projKeyObj?.key ?? null

  const callById = new Map<string, IndexedToolCall>()
  const resultByCallId = new Map<string, IndexedToolResult>()

  // First pass: index all tool/call and tool/result events (including before cutoff for context lookup)
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!
    if (ev.type === 'tool/call') {
      const parsedArgs = parseJsonSafe(ev.data?.arguments)
      const item: IndexedToolCall = {
        eventIndex: i,
        seq: ev.seq,
        turn: ev.data?.turn ?? 0,
        step: ev.data?.step ?? 0,
        callId: ev.data?.callId ?? '',
        name: ev.data?.name ?? 'unknown',
        args: parsedArgs,
        rawArgs: typeof ev.data?.arguments === 'string' ? ev.data.arguments : JSON.stringify(parsedArgs),
      }
      callById.set(item.callId, item)
    } else if (ev.type === 'tool/result') {
      const callId = ev.data?.message?.toolCallId ?? ev.data?.message?.source?.callId ?? ''
      const outputText = getEventText(ev)
      const call = callById.get(callId)
      const exitCode = call?.name === 'bash' ? parseBashExitCode(outputText) : undefined
      const res: IndexedToolResult = {
        eventIndex: i,
        seq: ev.seq,
        turn: ev.data?.turn ?? 0,
        step: ev.data?.step ?? 0,
        callId,
        isError: Boolean(ev.data?.message?.isError),
        errorCode: ev.data?.error?.code,
        outputText,
        exitCode,
      }
      resultByCallId.set(callId, res)
    }
  }

  const episodes: FrictionEpisode[] = []
  let episodeCounter = 0
  const nextEpisodeId = () => `${session.header.id}#ep-${++episodeCounter}`

  // Track which bash calls are already grouped into a retry chain
  const consumedBashCallIds = new Set<string>()
  // Track `(turn, step, signalType, staleReason)` to merge parallel failures in the same assistant step (P0 #2)
  const stepEpisodeByKey = new Map<string, FrictionEpisode>()

  // Second pass: scan events after cutoffSeq for friction signals
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!
    const isInherited = session.header.isSeeded && ev.seq <= session.inheritedCutoffSeq
    if (deduplicateInherited && isInherited) continue

    // 1. Edit / Write errors
    if (ev.type === 'tool/result' && ev.data?.message?.isError) {
      const callId = ev.data?.message?.toolCallId ?? ''
      const call = callById.get(callId)
      const res = resultByCallId.get(callId)
      if (call && res && (call.name === 'edit' || call.name === 'write' || call.name === 'str_replace_editor')) {
        const errKind = classifyEditWriteError(res.errorCode, res.outputText)
        if (errKind !== 'other_fs_error') {
          const targetPath = extractFilePathArg(call.args)
          const staleReason = errKind === 'edit_stale_read'
            ? classifyStaleReadReason(res.outputText)
            : undefined
          const hasInterveningModification =
            errKind === 'edit_stale_read' && staleReason === 'changed_since_read'
              ? checkStaleReadInterveningModification(events, call.eventIndex, targetPath)
              : undefined
          const canReconstructFullFile = errKind === 'edit_multi_match'
            ? checkMultiMatchReconstructible(events, call.eventIndex, targetPath)
            : undefined

          const probeable = isEpisodeProbeable(errKind, false, {
            hasInterveningModification,
            canReconstructFullFile,
            staleReason,
          })

          const stepKey = `${call.turn}|${call.step}|${errKind}|${staleReason ?? ''}`
          const existingInStep = mergeSameStepParallel ? stepEpisodeByKey.get(stepKey) : undefined
          if (existingInStep) {
            existingInStep.meta = {
              ...existingInStep.meta,
              parallelCallCount: (existingInStep.meta?.parallelCallCount ?? 1) + 1,
              hasInterveningModification: existingInStep.meta?.hasInterveningModification || hasInterveningModification,
              canReconstructFullFile: existingInStep.meta?.canReconstructFullFile || canReconstructFullFile,
            }
            existingInStep.probeable = existingInStep.probeable || probeable
            if (call.seq < existingInStep.snapshotSeq) {
              existingInStep.snapshotSeq = call.seq
            }
            continue
          }

          const newEp: FrictionEpisode = {
            sessionId: session.header.id,
            episodeId: nextEpisodeId(),
            projectKey,
            signalType: errKind,
            severity: 'medium',
            probeable,
            ptc: false,
            snapshotSeq: call.seq,
            failedAction: {
              toolName: call.name,
              args: redactUnknownValue(call.args),
              errorOutput: redactSensitiveText(res.outputText.slice(0, 500)),
            },
            resolutionAction: findResolutionAction(events, callById, resultByCallId, call, errKind),
            meta: {
              isInheritedSeedEvent: isInherited,
              hasInterveningModification,
              canReconstructFullFile,
              staleReason,
              parallelCallCount: 1,
            },
          }
          episodes.push(newEp)
          if (mergeSameStepParallel) {
            stepEpisodeByKey.set(stepKey, newEp)
          }
        }
      }
    }

    // 2. Native repeat-tool-reminder (excluding polling tools, P0 #3)
    if (ev.type === 'user/message' && ev.data?.source?.kind === 'repeat-tool-reminder') {
      let prevCall: IndexedToolCall | undefined
      for (let j = i - 1; j >= 0; j--) {
        if (events[j]!.type === 'tool/call') {
          prevCall = callById.get(events[j]!.data?.callId)
          break
        }
      }
      if (prevCall && !isPollingTool(prevCall.name)) {
        episodes.push({
          sessionId: session.header.id,
          episodeId: nextEpisodeId(),
          projectKey,
          signalType: 'repeat_tool_reminder',
          severity: 'medium',
          probeable: true,
          ptc: false,
          snapshotSeq: prevCall.seq,
          failedAction: {
            toolName: prevCall.name,
            args: redactUnknownValue(prevCall.args),
            errorOutput: redactSensitiveText(getEventText(ev)),
          },
          resolutionAction: {
            seq: ev.seq,
            resolvedBy: 'unresolved',
          },
          meta: {
            isInheritedSeedEvent: isInherited,
          },
        })
      }
    }

    // 3. Command retry chains (strictly same-intent command retried without intervening edit/write, P0 #1)
    if (ev.type === 'tool/call' && ev.data?.name === 'bash') {
      const call = callById.get(ev.data.callId)
      const res = call ? resultByCallId.get(call.callId) : undefined
      if (call && res && !consumedBashCallIds.has(call.callId)) {
        const failed = res.isError || (res.exitCode !== undefined && res.exitCode !== 0)
        const commandStr = typeof (call.args as any)?.command === 'string' ? (call.args as any).command : ''
        if (failed && commandStr) {
          const subsequentToolsInTurn: string[] = []
          for (let j = i + 1; j < events.length; j++) {
            const nextEv = events[j]!
            if (nextEv.type === 'turn/end') break
            if (nextEv.type === 'tool/call' && typeof nextEv.data?.name === 'string') {
              subsequentToolsInTurn.push(nextEv.data.name)
            }
          }

          const exitCode = res.exitCode ?? (res.isError ? 1 : 0)
          const fIntent = extractBashCommandIntent(commandStr)

          if (
            !fIntent.isTempScriptExecution &&
            !isBenignBashNonZero({ command: commandStr, exitCode, outputText: res.outputText, subsequentToolsInTurn })
          ) {
            let retryCall: IndexedToolCall | undefined
            let resolvedCall: IndexedToolCall | undefined
            let derivedCallPattern: { badRegex: string; goodRegex: string } | undefined

            // Look ahead within the same turn (up to 25 events), stopping if the agent edits/writes code in between
            for (let j = i + 1; j < Math.min(events.length, i + 25); j++) {
              const nextEv = events[j]!
              if (nextEv.type === 'user/message' && nextEv.data?.source?.kind === 'user') {
                break
              }
              if (nextEv.type === 'tool/call') {
                const toolName = nextEv.data?.name
                // If agent edits or writes a file before retrying bash, it's fixing code/config, not command syntax friction
                if (toolName === 'edit' || toolName === 'write' || toolName === 'str_replace_editor') {
                  break
                }
                if (toolName === 'bash') {
                  const cand = callById.get(nextEv.data.callId)
                  const candRes = cand ? resultByCallId.get(cand.callId) : undefined
                  const candCmd = typeof (cand?.args as any)?.command === 'string' ? (cand?.args as any).command : ''
                  if (cand && candCmd) {
                    const matchRes = matchAndDeriveCommandRetry(commandStr, exitCode, candCmd)
                    if (matchRes.isSameIntentRetry) {
                      retryCall = retryCall ?? cand
                      consumedBashCallIds.add(cand.callId)
                      if (candRes && !candRes.isError && (candRes.exitCode === undefined || candRes.exitCode === 0)) {
                        resolvedCall = cand
                        derivedCallPattern = matchRes.derivedCallPattern
                        break
                      }
                    }
                  }
                }
              }
            }

            // Also capture explicit command-not-found (exit 127 / 126) even if not retried via bash
            const isCommandNotFound = (exitCode === 127 || exitCode === 126) && Boolean(fIntent.baseCommand)
            if (resolvedCall || retryCall || isCommandNotFound) {
              consumedBashCallIds.add(call.callId)
              const hasDerivedCallPattern = Boolean(derivedCallPattern)
              const probeable = isEpisodeProbeable('command_retry_chain', false, {
                hasDerivedCallPattern,
              })

              episodes.push({
                sessionId: session.header.id,
                episodeId: nextEpisodeId(),
                projectKey,
                signalType: 'command_retry_chain',
                severity: 'medium',
                probeable,
                ptc: false,
                snapshotSeq: call.seq,
                failedAction: {
                  toolName: 'bash',
                  args: redactUnknownValue(call.args),
                  exitCode,
                  errorOutput: redactSensitiveText(res.outputText.slice(-500)),
                },
                resolutionAction: resolvedCall
                  ? {
                      seq: resolvedCall.seq,
                      resolvedBy: 'agent_retry',
                      successfulToolCall: {
                        toolName: 'bash',
                        args: redactUnknownValue(resolvedCall.args),
                      },
                    }
                  : {
                      seq: retryCall?.seq ?? call.seq,
                      resolvedBy: 'unresolved',
                    },
                meta: {
                  isInheritedSeedEvent: isInherited,
                  derivedCallPattern,
                },
              })
            }
          }
        }
      }
    }

    // 4. Turn end aborted / interrupted -> inspect next human user/message
    if (ev.type === 'turn/end') {
      const reasonKind = ev.data?.reason?.kind
      const isAbortedOrInterrupted = reasonKind === 'aborted' || reasonKind === 'interrupted'

      let nextUserEv: SessionEventRow | undefined
      for (let j = i + 1; j < events.length; j++) {
        const cand = events[j]!
        if (cand.type === 'turn/end') break
        if (cand.type === 'user/message' && cand.data?.source?.kind === 'user') {
          nextUserEv = cand
          break
        }
      }

      if (nextUserEv) {
        const userText = getEventText(nextUserEv)
        const classification = classifyHumanUserMessage(userText, isAbortedOrInterrupted)

        let lastToolCallInTurn: IndexedToolCall | undefined
        for (let j = i - 1; j >= 0; j--) {
          if (events[j]!.type === 'turn/start') break
          if (events[j]!.type === 'tool/call') {
            lastToolCallInTurn = callById.get(events[j]!.data?.callId)
            break
          }
        }

        const hasAuthContext = Boolean(
          lastToolCallInTurn &&
            /\b(?:sudo|ssh|askpass|sshpass|password|passwd|login)\b|密码/i.test(lastToolCallInTurn.rawArgs),
        )

        if (classification.kind === 'correction') {
          episodes.push({
            sessionId: session.header.id,
            episodeId: nextEpisodeId(),
            projectKey,
            signalType: 'user_correction',
            severity: classification.reason === 'status_report' ? 'medium' : 'high',
            probeable: false,
            ptc: false,
            snapshotSeq: lastToolCallInTurn?.seq ?? ev.seq,
            failedAction: {
              toolName: lastToolCallInTurn?.name ?? 'assistant_turn',
              args: redactUnknownValue(lastToolCallInTurn?.args ?? {}),
              userFeedback: redactSensitiveText(userText.slice(0, 600), { hasAuthContext }),
            },
            resolutionAction: {
              seq: nextUserEv.seq,
              resolvedBy: 'user_intervention',
            },
            meta: {
              isInheritedSeedEvent: isInherited,
              preferenceCandidateKind: classification.preferenceCandidate,
              ...(classification.reason !== undefined ? { correctionReason: classification.reason } : {}),
            },
          })
        } else if (isAbortedOrInterrupted) {
          episodes.push({
            sessionId: session.header.id,
            episodeId: nextEpisodeId(),
            projectKey,
            signalType: 'user_interrupt',
            severity: 'low',
            probeable: false,
            ptc: false,
            snapshotSeq: ev.seq,
            failedAction: {
              toolName: lastToolCallInTurn?.name ?? 'assistant_turn',
              args: redactUnknownValue(lastToolCallInTurn?.args ?? {}),
              userFeedback: redactSensitiveText(userText.slice(0, 300), { hasAuthContext }),
            },
            resolutionAction: {
              seq: nextUserEv.seq,
              resolvedBy: 'user_intervention',
            },
            meta: {
              isInheritedSeedEvent: isInherited,
            },
          })
        }
      }
    }

    // 5. Weak signal: approval rejected or message-feedback negative rating
    if (
      (ev.type === 'approval/decided' && ev.data?.outcome === 'rejected') ||
      (ev.type === 'feedback/message-put' && ev.data?.rating === 'down')
    ) {
      episodes.push({
        sessionId: session.header.id,
        episodeId: nextEpisodeId(),
        projectKey,
        signalType: 'negative_rating',
        severity: 'low',
        probeable: false,
        ptc: false,
        snapshotSeq: ev.seq,
        failedAction: {
          toolName: ev.type,
          args: redactUnknownValue(ev.data ?? {}),
        },
        meta: {
          isInheritedSeedEvent: isInherited,
        },
      })
    }
  }

  const harvestedSecrets = harvestSessionSecrets(session)
  return scrubEpisodesWithHarvestedSecrets(episodes, harvestedSecrets)
}
