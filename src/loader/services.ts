/**
 * Scoped service lookup for `agent.ctx` and optional `workingDirectory` resolution.
 *
 * Architectural rule (P1-1):
 * - Root plugin mounts (`systemPrompt`, `tools`, `skills`, `commands`) MUST use
 *   `ctx.inject([service], c => ...)` in `src/index.ts` so that registrations bind
 *   to the injected child context `c` and automatically recover when a service restarts
 *   (e.g. HMR or plugin reload).
 * - This helper is reserved ONLY for:
 *   1. `agent.ctx` inside `agent/created` (`src/loader/session-scope.ts`), because an
 *      agent's lifetime is short and any service restart creates a new agent;
 *   2. Optional `workingDirectory` lookup when resolving an agent's `cwd`.
 */
export function getService<T = any>(ctx: any, name: string): T | undefined {
  if (ctx == null) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value as T
    } catch {
      // fall through to property access
    }
  }
  try {
    const value = ctx[name]
    return value === undefined || value === null ? undefined : (value as T)
  } catch {
    return undefined
  }
}
