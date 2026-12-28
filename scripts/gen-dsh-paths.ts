/**
 * Generate `tsconfig.integration.json` by reading `compilerOptions.paths` from
 * `$DSH_ROOT/tsconfig.base.json` (default: `~/deepseek-harness`).
 *
 * Usage:
 *   node --experimental-transform-types scripts/gen-dsh-paths.ts
 */

import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(__dirname, '..')
const dshRoot = path.resolve(process.env.DSH_ROOT ?? path.join(os.homedir(), 'deepseek-harness'))
const dshTsconfigPath = path.join(dshRoot, 'tsconfig.base.json')

if (!fs.existsSync(dshTsconfigPath)) {
  throw new Error(
    `Cannot find "${dshTsconfigPath}". Set DSH_ROOT to your local deepseek-harness checkout.`,
  )
}

const raw = fs.readFileSync(dshTsconfigPath, 'utf8')
const cleaned = raw.replace(/^\s*\/\/.*$/gm, '')
const parsed = JSON.parse(cleaned) as {
  compilerOptions?: {
    paths?: Record<string, string[]>
  }
}

function toRel(absTarget: string): string {
  const rel = path.relative(pluginRoot, absTarget).replace(/\\/g, '/')
  return rel.startsWith('.') ? rel : `./${rel}`
}

const rawPaths = parsed.compilerOptions?.paths ?? {}
const mappedPaths: Record<string, string[]> = {}

for (const [specifier, targets] of Object.entries(rawPaths)) {
  mappedPaths[specifier] = targets.map(t => {
    const absTarget = path.resolve(dshRoot, t)
    // Prefer built .d.ts declarations when available so skipLibCheck avoids re-checking dsh internals
    for (const dtsSuffix of ['/lib/types/index.d.ts', '/lib/index.d.ts']) {
      const dtsCandidate = absTarget.replace(/\/src\/index\.ts$/, dtsSuffix)
      if (dtsCandidate !== absTarget && fs.existsSync(dtsCandidate)) {
        return toRel(dtsCandidate)
      }
    }
    return toRel(absTarget)
  })
}

for (const pkg of ['zod', 'chokidar', 'js-yaml', 'semver', 'resolve.exports']) {
  const pkgDir = path.join(dshRoot, 'node_modules', pkg)
  if (fs.existsSync(pkgDir)) {
    mappedPaths[pkg] = [toRel(pkgDir)]
  }
}

const outConfig = {
  extends: './tsconfig.json',
  compilerOptions: {
    skipLibCheck: true,
    noUncheckedIndexedAccess: false,
    noImplicitAny: false,
    noImplicitThis: false,
    useUnknownInCatchVariables: false,
    typeRoots: ['./node_modules/@types', toRel(path.join(dshRoot, 'node_modules', '@types'))],
    paths: mappedPaths,
  },
  include: ['src/**/*.ts', 'tests/**/*.ts', 'scripts/**/*.ts'],
}

const outPath = path.join(pluginRoot, 'tsconfig.integration.json')
fs.writeFileSync(outPath, `${JSON.stringify(outConfig, null, 2)}\n`, 'utf8')
console.log(`Generated ${outPath} with ${Object.keys(mappedPaths).length} path mappings from ${dshRoot}`)

if (process.argv.includes('--typecheck')) {
  const localTsc = path.join(pluginRoot, 'node_modules', '.bin', 'tsc')
  const dshTsc = path.join(dshRoot, 'node_modules', '.bin', 'tsc')
  const tscBin = fs.existsSync(localTsc) ? localTsc : dshTsc
  const res = spawnSync(tscBin, ['-p', outPath, '--noEmit', '--pretty', 'false'], {
    encoding: 'utf8',
    cwd: pluginRoot,
  })
  const dshRelPrefix = `${toRel(dshRoot)}/`
  const lines = `${res.stdout ?? ''}${res.stderr ?? ''}`.split(/\r?\n/)
  const pluginErrors: string[] = []
  let skipContinuation = false
  for (const line of lines) {
    if (!line.trim()) continue
    if (/^\S.*(?::\d+:\d+|\(\d+,\d+\)):\s+error TS\d+:/.test(line)) {
      const normalized = line.startsWith('.') ? line : `./${line}`
      const isUpstreamDshInternal = normalized.startsWith(dshRelPrefix) || line.startsWith(`${dshRoot}/`)
      skipContinuation = isUpstreamDshInternal
      if (!isUpstreamDshInternal) pluginErrors.push(line)
    } else if (!skipContinuation && !/^Found \d+ errors? in /.test(line) && !/^Errors\s+Files$/.test(line) && !/^\s+\d+\s+\.\.\//.test(line)) {
      pluginErrors.push(line)
    }
  }
  if (pluginErrors.length > 0) {
    process.stderr.write(`${pluginErrors.join('\n')}\n`)
    process.exit(2)
  }
  console.log('Integration typecheck passed (0 errors in plugin src/tests/scripts against dsh types).')
}
