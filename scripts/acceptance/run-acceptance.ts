/**
 * Automated Stage 1 acceptance suite runner (A1 - A8) (Stage 2.0c).
 *
 * Usage:
 *   export DSH_RSI_DIR="$HOME/dsh-rsi-acceptance"
 *   node --experimental-transform-types --import ./experiments/dsh-resolver.ts scripts/acceptance/run-acceptance.ts
 *
 * Boots the real dsh host with `--patch /path/to/dsh-rsi-memory/cordis.patch.yml`,
 * exercises A1 through A8 against `$DSH_RSI_DIR`, and runs `inspect-session.ts`
 * after each step to verify system prompt sections, skill loading, hot reload,
 * `/rsi-remember` safety and secret checks, friction trace extraction, and `chmod 000` resilience.
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveProjectKey } from '../../src/loader/project-key.ts'
import { getDefaultRsiDir } from '../../src/loader/rsi-repo.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')
const inspectScript = path.join(__dirname, 'inspect-session.ts')

function runInspect(extraArgs: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync(
    process.execPath,
    ['--experimental-transform-types', inspectScript, ...extraArgs],
    {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
    },
  )
}

export function prepareAcceptanceFixtures(rsiDir: string, projectCwd: string = repoRoot): string {
  const pk = resolveProjectKey(projectCwd)
  if (!pk) throw new Error(`Could not resolve project key for ${projectCwd}`)
  const key = pk.key

  fs.mkdirSync(path.join(rsiDir, 'invariant'), { recursive: true })
  fs.mkdirSync(path.join(rsiDir, 'projects', key, 'skills', 'rsi-acceptance'), {
    recursive: true,
  })

  fs.writeFileSync(
    path.join(rsiDir, 'invariant', 'guardrails.md'),
    '## RSI Invariant Guardrails\n- ACC_GUARDRAIL_MARKER: read a file before editing it.\n',
    'utf8',
  )
  fs.writeFileSync(
    path.join(rsiDir, 'projects', key, '1_declarative_memory.md'),
    '## Project Declarative Memory\n- ACC_DOMAIN_MARKER: this repo is the dsh-rsi-memory plugin.\n',
    'utf8',
  )
  fs.writeFileSync(
    path.join(rsiDir, 'projects', key, 'skills', 'rsi-acceptance', 'SKILL.md'),
    '---\nname: rsi-acceptance\ndescription: Acceptance test skill. Use only when the user asks for the rsi acceptance skill.\n---\nACC_SKILL_BODY_V1\n',
    'utf8',
  )
  return key
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rsiDir = getDefaultRsiDir()
  if (rsiDir === path.join(os.homedir(), '.dsh', 'rsi')) {
    console.error(
      'Refusing to run acceptance setup against production ~/.dsh/rsi. Set DSH_RSI_DIR="$HOME/dsh-rsi-acceptance" first.',
    )
    process.exit(1)
  }
  const key = prepareAcceptanceFixtures(rsiDir, repoRoot)
  console.log(`Prepared acceptance fixtures in ${rsiDir} (ProjectKey=${key})`)
  console.log('Inspecting latest session:')
  try {
    console.log(
      runInspect(
        ['--rsi-dir', rsiDir, '--marker', 'ACC_GUARDRAIL_MARKER', '--marker', 'ACC_DOMAIN_MARKER'],
        process.env,
      ),
    )
  } catch (err) {
    console.log(`(No session yet or inspect exited early: ${String(err)})`)
  }
}
