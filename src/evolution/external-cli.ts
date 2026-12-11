/**
 * `npm run rsi:external -- --rsi-dir ~/.dsh/rsi`
 *
 * Zero-token read-only inspection of the external memory feature:
 * 1. For each scope (user, invariant, and every known project under the RSI repo) list which
 *    external sources would be read, with label, mtime and character counts.
 * 2. Compare the external texts against existing RSI memory entries with the character-bigram
 *    similarity used for repeat detection (>= 0.7) and print suspected duplicates.
 *    Print-only: nothing is written, no RSI file is touched.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { clauseSimilarity, REPEAT_SIMILARITY } from '../extractor/statements.ts'
import { readExternalMemory } from './external-memory.ts'
import { listMemoryEntries } from './lifecycle.ts'
import { readProjectMeta } from '../loader/rsi-repo.ts'

export interface ExternalReport {
  scopes: Array<{
    scope: 'user' | 'invariant' | 'domain'
    projectKey: string | null
    /** Present when the project directory has no readable meta.json. */
    rootUnknown?: boolean
    sources: Array<{ label: string; kind: string; mtimeMs: number; chars: number }>
  }>
  suspectedDuplicates: Array<{ memoryLine: string; sourceLabel: string; similarity: number; sourceExcerpt: string }>
}

function splitClausesForCompare(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map(l => l.replace(/^-\s*/, '').trim())
    .filter(l => l.length >= 8)
}

export function buildExternalReport(rsiDir: string, homeDir: string = os.homedir()): ExternalReport {
  const scopes: ExternalReport['scopes'] = []
  const scopeSources = new Map<string, ReturnType<typeof readExternalMemory>>()

  for (const scope of ['user', 'invariant'] as const) {
    const sources = readExternalMemory({ scope, homeDir })
    scopeSources.set(scope, sources)
    scopes.push({ scope, projectKey: null, sources: sources.map(s => ({ label: s.label, kind: s.kind, mtimeMs: s.mtimeMs, chars: s.text.length })) })
  }

  const projectsDir = path.join(rsiDir, 'projects')
  if (fs.existsSync(projectsDir)) {
    for (const key of fs.readdirSync(projectsDir)) {
      const meta = readProjectMeta(rsiDir, key)
      if (!meta) {
        // List every project directory; a missing root must be visible, not silently skipped.
        scopes.push({ scope: 'domain', projectKey: key, rootUnknown: true, sources: [] })
        continue
      }
      const sources = readExternalMemory({ scope: 'domain', projectRoot: meta.root, homeDir })
      scopeSources.set(`domain:${key}`, sources)
      scopes.push({ scope: 'domain', projectKey: key, sources: sources.map(s => ({ label: s.label, kind: s.kind, mtimeMs: s.mtimeMs, chars: s.text.length })) })
    }
  }

  // Suspected duplicates: an RSI entry whose text closely matches a clause of an external source.
  const suspectedDuplicates: ExternalReport['suspectedDuplicates'] = []
  const entries = listMemoryEntries(rsiDir)
  const seen = new Set<string>()
  for (const entry of entries) {
    const sources =
      entry.scope === 'domain'
        ? (scopeSources.get(`domain:${entry.projectKey}`) ?? [])
        : (scopeSources.get(entry.scope) ?? [])
    for (const src of sources) {
      for (const clause of splitClausesForCompare(src.text)) {
        const sim = clauseSimilarity(entry.line, clause)
        if (sim >= REPEAT_SIMILARITY) {
          const key = `${entry.line}|${src.label}`
          if (!seen.has(key)) {
            seen.add(key)
            suspectedDuplicates.push({
              memoryLine: entry.line,
              sourceLabel: src.label,
              similarity: Math.round(sim * 100) / 100,
              sourceExcerpt: clause.length > 80 ? `${clause.slice(0, 80)}…` : clause,
            })
          }
          break
        }
      }
    }
  }

  return { scopes, suspectedDuplicates }
}

export function printExternalReport(report: ExternalReport): void {
  console.log('=== RSI External Memory Sources (read-only check) ===\n')
  for (const s of report.scopes) {
    const where = s.scope === 'domain' ? `domain (project ${s.projectKey})` : s.scope
    console.log(`[${where}]`)
    if (s.rootUnknown) {
      console.log('  root 未知（缺 meta.json）：无法读取项目根的 AGENTS.md；对应会话进入演进时会自动从会话 cwd 恢复并补写 meta.json')
    } else if (s.sources.length === 0) {
      console.log('  (no external sources)')
    } else {
      for (const src of s.sources) {
        const mtime = new Date(src.mtimeMs).toISOString().slice(0, 19).replace('T', ' ')
        console.log(`  - ${src.label} (${src.kind}, ${src.chars} chars, mtime ${mtime})`)
      }
    }
    console.log('')
  }

  console.log(`=== Suspected Duplicates vs External Sources (bigram similarity >= ${REPEAT_SIMILARITY}) ===\n`)
  if (report.suspectedDuplicates.length === 0) {
    console.log('(none)')
  } else {
    for (const d of report.suspectedDuplicates) {
      console.log(`- [${d.sourceLabel}] similarity ${d.similarity}`)
      console.log(`  RSI entry: ${d.memoryLine}`)
      console.log(`  External: ${d.sourceExcerpt}`)
    }
  }
}

const invokedPath = process.argv[1]
if (invokedPath && import.meta.url === pathToFileURL(path.resolve(invokedPath)).href) {
  const argv = process.argv.slice(2)
  const arg = (n: string): string | undefined => {
    const i = argv.indexOf(n)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const rsiDir = path.resolve(arg('--rsi-dir') ?? path.join(os.homedir(), '.dsh', 'rsi'))
  try {
    printExternalReport(buildExternalReport(rsiDir))
  } catch (err) {
    console.error('External memory check failed:', err)
    process.exitCode = 1
  }
}
