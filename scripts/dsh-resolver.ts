/**
 * Node.js custom module resolver hook for running `@deepseek-ai/*` source packages
 * directly against a local `deepseek-harness` checkout using `node --experimental-transform-types`.
 *
 * Usage:
 *   node --experimental-transform-types --import ./scripts/dsh-resolver.ts <script.ts>
 *
 * Set `DSH_ROOT` when the checkout is not at `~/deepseek-harness`.
 */

import * as fs from 'node:fs'
import * as module from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const CANDIDATE_DSH_ROOTS = [
  process.env.DSH_ROOT,
  path.join(os.homedir(), 'deepseek-harness'),
].filter((p): p is string => Boolean(p))

function findDshRoot(): string {
  for (const candidate of CANDIDATE_DSH_ROOTS) {
    try {
      const tsconfigPath = path.join(candidate, 'tsconfig.base.json')
      if (fs.existsSync(tsconfigPath)) {
        fs.accessSync(tsconfigPath, fs.constants.R_OK)
        return candidate
      }
    } catch {
      // Try next candidate
    }
  }
  throw new Error(
    `Could not locate readable deepseek-harness root. Set DSH_ROOT env var. Tried: ${CANDIDATE_DSH_ROOTS.join(', ')}`,
  )
}

const dshRoot = findDshRoot()
const rawTsconfig = fs.readFileSync(path.join(dshRoot, 'tsconfig.base.json'), 'utf8')
const cleanJson = rawTsconfig.replace(/^\s*\/\/.*$/gm, '')
const tsconfig = JSON.parse(cleanJson) as {
  compilerOptions?: { paths?: Record<string, string[]> }
}
const pathsMap: Record<string, string[]> = tsconfig.compilerOptions?.paths ?? {}

function toDataUrl(code: string): string {
  return `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
}

const SHIM_URLS: Record<string, string> = {
  'resolve.exports': toDataUrl(`
export function exports() { return ['./src/index.ts'] }
export function imports() { return ['./src/index.ts'] }
`),
  semver: toDataUrl(`
export function valid(v) { return v }
export function validRange(r) { return r }
export function satisfies() { return true }
export function parse(v) { return { version: v, major: 0, minor: 1, patch: 0 } }
export default { valid, validRange, satisfies, parse }
`),
  'js-yaml': toDataUrl(`
export class Type {
  constructor(tag, options) {
    this.tag = tag
    this.options = options
  }
}
export const JSON_SCHEMA = {
  extend() { return this }
}
export function load(text) {
  const trimmed = String(text).trim()
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    return JSON.parse(trimmed)
  }
  const lines = String(text).split(/\\r?\\n/).filter(l => l.trim() && !l.trim().startsWith('#'))
  const result = []
  let currentTop = null
  let currentSubList = null
  let currentSubItem = null

  function stripQuotes(s) {
    const t = s.trim()
    if (t === 'true') return true
    if (t === 'false') return false
    if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
      return t.slice(1, -1)
    }
    return t
  }

  for (const line of lines) {
    const indent = line.match(/^\\s*/)?.[0].length ?? 0
    const content = line.trim()
    if (indent === 0 && content.startsWith('- ')) {
      currentTop = {}
      result.push(currentTop)
      currentSubList = null
      currentSubItem = null
      const rest = content.slice(2).trim()
      if (rest.endsWith(':')) {
        const key = rest.slice(0, -1).trim()
        currentSubList = []
        currentTop[key] = currentSubList
      } else {
        const m = rest.match(/^([A-Za-z0-9_-]+)\\s*:\\s*(.*)$/)
        if (m) currentTop[m[1]] = stripQuotes(m[2])
      }
    } else if (indent >= 2 && content.startsWith('- ') && currentSubList) {
      currentSubItem = {}
      currentSubList.push(currentSubItem)
      const rest = content.slice(2).trim()
      const m = rest.match(/^([A-Za-z0-9_-]+)\\s*:\\s*(.*)$/)
      if (m) currentSubItem[m[1]] = stripQuotes(m[2])
    } else if (indent >= 4 && currentSubItem) {
      const m = content.match(/^([A-Za-z0-9_-]+)\\s*:\\s*(.*)$/)
      if (m) currentSubItem[m[1]] = stripQuotes(m[2])
    } else if (indent >= 2 && currentTop) {
      const m = content.match(/^([A-Za-z0-9_-]+)\\s*:\\s*(.*)$/)
      if (m) currentTop[m[1]] = stripQuotes(m[2])
    }
  }
  return result
}
export function dump(data) {
  return JSON.stringify(data, null, 2)
}
`),
  chokidar: toDataUrl(`
export function watch() {
  return { on() { return this }, close: async () => {} }
}
export default { watch }
`),
  zod: toDataUrl(`
function makeSchema(transformFn, shapeObj) {
  const schema = {
    shape: shapeObj || {},
    _parse(val) {
      return transformFn ? transformFn(val) : val
    },
    parse(val) {
      return schema._parse(val)
    },
    safeParse(val) {
      try {
        return { success: true, data: schema._parse(val) }
      } catch (error) {
        return { success: false, error }
      }
    },
    int() { return schema },
    nonnegative() { return schema },
    positive() { return schema },
    min() { return schema },
    max() { return schema },
    refine() { return schema },
    superRefine() { return schema },
    nullable() { return schema },
    optional() { return schema },
    exactOptional() { return schema },
    readonly() { return schema },
    strict() { return schema },
    passthrough() { return schema },
    default() { return schema },
    describe() { return schema },
    or() { return schema },
    and() { return schema },
    extend(extra) { return z.object({ ...schema.shape, ...(extra || {}) }) },
    merge(other) { return z.object({ ...schema.shape, ...(other?.shape || {}) }) },
    pick() { return schema },
    omit() { return schema },
    partial() { return schema },
    required() { return schema },
    catchall() { return schema },
    pipe() { return schema },
    brand() { return schema },
    catch() { return schema },
    trim() { return schema },
    regex() { return schema },
    startsWith() { return schema },
    endsWith() { return schema },
    transform(fn) {
      const prev = transformFn
      return makeSchema(v => ( v === null || v === undefined ? v : fn(prev ? prev(v) : v) ), schema.shape)
    },
  }
  return schema
}
export const z = {
  object(shape) {
    return makeSchema(val => {
      if (val === null || typeof val !== 'object' || Array.isArray(val)) return val
      const out = { ...val }
      if (shape && typeof shape === 'object') {
        for (const [k, s] of Object.entries(shape)) {
          if (k in out && s && typeof s._parse === 'function') {
            out[k] = s._parse(out[k])
          }
        }
      }
      return out
    }, shape)
  },
  string() { return makeSchema() },
  number() { return makeSchema() },
  boolean() { return makeSchema() },
  null() { return makeSchema() },
  undefined() { return makeSchema() },
  unknown() { return makeSchema() },
  any() { return makeSchema() },
  never() { return makeSchema() },
  literal() { return makeSchema() },
  enum() { return makeSchema() },
  nativeEnum() { return makeSchema() },
  union() { return makeSchema() },
  discriminatedUnion() { return makeSchema() },
  array(itemSchema) {
    return makeSchema(val => Array.isArray(val) && itemSchema?._parse ? val.map(v => itemSchema._parse(v)) : val)
  },
  record() { return makeSchema() },
  tuple() { return makeSchema() },
  lazy(fn) { return makeSchema(v => fn()._parse(v)) },
  custom() { return makeSchema() },
  instanceof() { return makeSchema() },
  intersection() { return makeSchema() },
  void() { return makeSchema() },
  date() { return makeSchema() },
  bigint() { return makeSchema() },
  symbol() { return makeSchema() },
  map() { return makeSchema() },
  set() { return makeSchema() },
  function() { return makeSchema() },
  promise() { return makeSchema() },
  coerce: {
    string() { return makeSchema(v => String(v)) },
    number() { return makeSchema(v => Number(v)) },
    boolean() { return makeSchema(v => Boolean(v)) },
  },
}
export default z
`),
}

function resolveCandidateFile(absPath: string): string | null {
  if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) return absPath
  for (const ext of ['.ts', '.js', '/index.ts', '/index.js']) {
    const p = absPath + ext
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p
  }
  return null
}

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (SHIM_URLS[specifier]) {
      return { url: SHIM_URLS[specifier]!, shortCircuit: true }
    }
    if (pathsMap[specifier]) {
      const targetRel = pathsMap[specifier]![0]!
      const resolved = resolveCandidateFile(path.resolve(dshRoot, targetRel))
      if (resolved) {
        return { url: pathToFileURL(resolved).href, shortCircuit: true }
      }
    }
    if (specifier.startsWith('@deepseek-ai/')) {
      const parts = specifier.split('/')
      if (parts.length > 2) {
        const pkgName = `${parts[0]}/${parts[1]}`
        const subRel = parts.slice(2).join('/')
        const baseTarget = pathsMap[`${pkgName}/*`]?.[0] ?? pathsMap[pkgName]?.[0]
        if (baseTarget) {
          const baseDir = baseTarget.endsWith('/*')
            ? baseTarget.slice(0, -2)
            : baseTarget.endsWith('/index.ts')
              ? path.dirname(baseTarget)
              : baseTarget
          const resolved = resolveCandidateFile(path.resolve(dshRoot, baseDir, subRel))
          if (resolved) {
            return { url: pathToFileURL(resolved).href, shortCircuit: true }
          }
        }
      }
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file://')) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL))
      const cand = resolveCandidateFile(path.resolve(parentDir, specifier))
      if (cand) {
        return { url: pathToFileURL(cand).href, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file://') && url.endsWith('.ts')) {
      const filePath = fileURLToPath(url)
      const raw = fs.readFileSync(filePath, 'utf8')
      if (raw.includes('@Remote')) {
        const cleaned = raw.replace(/^\s*@Remote(?:\([^)]*\))?\s*$/gm, '')
        return (nextLoad as any)(url, { ...context, source: cleaned })
      }
    }
    return nextLoad(url, context)
  },
})
