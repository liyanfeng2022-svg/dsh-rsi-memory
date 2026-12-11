/**
 * One-time project memory merger (e.g., merging legacy directory-keyed `my-app-oldhash`
 * into git-keyed `my-app-newhash` after `git init`).
 *
 * Merges `1_declarative_memory.md` (deduped by trimmed line), `2_tool_guidance.json`
 * (deduped by `id`), and `4_reflex_guards.json` (deduped by `id`), marks `fromKey/meta.json`
 * with `mergedInto: toKey`, and commits once via `commitRsiChange`.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { commitRsiChange, getDefaultRsiDir, withRsiLock } from './rsi-repo.ts'

export interface ProjectMergeResult {
  fromKey: string
  toKey: string
  addedBullets: number
  addedToolGuidance: number
  addedGuards: number
  dryRun: boolean
}

function readJsonArray(file: string): any[] {
  if (!fs.existsSync(file)) return []
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export async function mergeProjectMemoryDirs(
  rsiDir: string,
  fromKey: string,
  toKey: string,
  options: { dryRun?: boolean } = {},
): Promise<ProjectMergeResult> {
  const dryRun = options.dryRun === true
  const fromDir = path.join(rsiDir, 'projects', fromKey)
  const toDir = path.join(rsiDir, 'projects', toKey)
  if (!fs.existsSync(fromDir)) {
    throw new Error(`Source project directory does not exist: ${fromDir}`)
  }
  if (!fs.existsSync(toDir)) {
    throw new Error(`Target project directory does not exist: ${toDir}`)
  }

  const fromDec = path.join(fromDir, '1_declarative_memory.md')
  const toDec = path.join(toDir, '1_declarative_memory.md')
  const fromText = fs.existsSync(fromDec) ? fs.readFileSync(fromDec, 'utf8') : ''
  const toText = fs.existsSync(toDec) ? fs.readFileSync(toDec, 'utf8') : '## Project Declarative Memory\n'

  const existingSet = new Set(
    toText
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l.startsWith('- ')),
  )
  const incomingBullets = fromText
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.startsWith('- ') && !existingSet.has(l))

  const fromTg = readJsonArray(path.join(fromDir, '2_tool_guidance.json'))
  const toTg = readJsonArray(path.join(toDir, '2_tool_guidance.json'))
  const toTgIds = new Set(toTg.map((e: any) => String(e?.id ?? '')))
  const incomingTg = fromTg.filter((e: any) => e?.id && !toTgIds.has(String(e.id)))

  const fromGuards = readJsonArray(path.join(fromDir, '4_reflex_guards.json'))
  const toGuards = readJsonArray(path.join(toDir, '4_reflex_guards.json'))
  const toGuardIds = new Set(toGuards.map((e: any) => String(e?.id ?? '')))
  const incomingGuards = fromGuards.filter((e: any) => e?.id && !toGuardIds.has(String(e.id)))

  if (!dryRun) {
    await withRsiLock(rsiDir, () => {
      const changed: string[] = []
      if (incomingBullets.length > 0) {
        const merged = `${toText.trimEnd()}\n${incomingBullets.join('\n')}\n`
        fs.writeFileSync(toDec, merged, 'utf8')
        changed.push(toDec)
      }
      if (incomingTg.length > 0) {
        const tgFile = path.join(toDir, '2_tool_guidance.json')
        fs.writeFileSync(tgFile, `${JSON.stringify([...toTg, ...incomingTg], null, 2)}\n`, 'utf8')
        changed.push(tgFile)
      }
      if (incomingGuards.length > 0) {
        const gFile = path.join(toDir, '4_reflex_guards.json')
        fs.writeFileSync(gFile, `${JSON.stringify([...toGuards, ...incomingGuards], null, 2)}\n`, 'utf8')
        changed.push(gFile)
      }
      const fromMetaPath = path.join(fromDir, 'meta.json')
      const fromMeta = fs.existsSync(fromMetaPath) ? JSON.parse(fs.readFileSync(fromMetaPath, 'utf8')) : { key: fromKey }
      fromMeta.mergedInto = toKey
      fromMeta.mergedAt = new Date().toISOString()
      fs.writeFileSync(fromMetaPath, `${JSON.stringify(fromMeta, null, 2)}\n`, 'utf8')
      changed.push(fromMetaPath)
      commitRsiChange(rsiDir, changed, `chore(rsi): merge project memory ${fromKey} -> ${toKey}`)
    })
  }

  return {
    fromKey,
    toKey,
    addedBullets: incomingBullets.length,
    addedToolGuidance: incomingTg.length,
    addedGuards: incomingGuards.length,
    dryRun,
  }
}

const invoked = process.argv[1]
if (invoked && import.meta.url === pathToFileURL(path.resolve(invoked)).href) {
  const argv = process.argv.slice(2)
  const arg = (name: string) => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const rsiDir = path.resolve(arg('--rsi-dir') ?? getDefaultRsiDir(os.homedir()))
  const fromKey = arg('--from')
  const toKey = arg('--to')
  const dryRun = argv.includes('--dry-run')
  if (!fromKey || !toKey) {
    console.error('Usage: node --experimental-transform-types src/loader/project-merge.ts --from <oldKey> --to <newKey> [--rsi-dir <dir>] [--dry-run]')
    process.exit(1)
  }
  const res = await mergeProjectMemoryDirs(rsiDir, fromKey, toKey, { dryRun })
  console.log(JSON.stringify(res, null, 2))
}
