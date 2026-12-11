/**
 * Stage 1 acceptance helper: inspect the latest dsh session for a working directory.
 *
 * Prints the RSI-related parts of the assembled system prompt, `skill` tool calls for
 * `rsi-*` skills, the session's friction trace, and the state of the RSI repository.
 *
 * Usage:
 *   node --experimental-transform-types scripts/acceptance/inspect-session.ts \
 *     [--cwd <dir>] [--rsi-dir <dir>] [--marker <text>]...
 *
 * Defaults: --cwd is the current directory, --rsi-dir is $DSH_RSI_DIR or ~/.dsh/rsi.
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { decodeZstdJsonlBuffer, scanZstdFrames } from '../../src/sessions/reader.ts'
import { getDefaultRsiDir } from '../../src/loader/rsi-repo.ts'

interface Args {
  cwd: string
  rsiDir: string
  markers: string[]
}

function parseArgs(argv: string[]): Args {
  const args: Args = { cwd: process.cwd(), rsiDir: getDefaultRsiDir(), markers: [] }
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1]
    if (argv[i] === '--cwd' && value) args.cwd = value, i++
    else if (argv[i] === '--rsi-dir' && value) args.rsiDir = value, i++
    else if (argv[i] === '--marker' && value) args.markers.push(value), i++
  }
  return args
}

function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

/** Read only the first zstd frame to get the session header cheaply. */
function readHeaderCwd(file: string): string | undefined {
  try {
    const buffer = fs.readFileSync(file)
    const { frames } = scanZstdFrames(buffer, 1)
    const first = frames[0]
    if (!first) return undefined
    const text = decodeZstdJsonlBuffer(buffer.subarray(first.start, first.end))
    const header = JSON.parse(text.split('\n')[0] ?? '{}')
    return typeof header.cwd === 'string' ? header.cwd : undefined
  } catch {
    return undefined
  }
}

function findLatestSession(cwd: string): string | undefined {
  const root = path.join(os.homedir(), '.dsh', 'sessions')
  const target = realpathOrSelf(cwd)
  let best: { file: string; mtime: number } | undefined
  for (const projectDir of fs.readdirSync(root)) {
    const projectPath = path.join(root, projectDir)
    if (!fs.statSync(projectPath).isDirectory()) continue
    for (const sessionDir of fs.readdirSync(projectPath)) {
      const file = path.join(projectPath, sessionDir, 'session.v4.jsonl.zstd')
      if (!fs.existsSync(file)) continue
      const mtime = fs.statSync(file).mtimeMs
      if (best && mtime <= best.mtime) continue
      const headerCwd = readHeaderCwd(file)
      if (headerCwd && realpathOrSelf(headerCwd) === target) best = { file, mtime }
    }
  }
  return best?.file
}

function textOf(content: unknown): string {
  return Array.isArray(content)
    ? content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('')
    : ''
}

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const file = findLatestSession(args.cwd)
  if (!file) {
    console.log(`No session found for cwd ${args.cwd}`)
    process.exitCode = 1
    return
  }
  const events = decodeZstdJsonlBuffer(fs.readFileSync(file))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
  const header = events[0]
  console.log(`Session: ${header.id}  (${new Date(header.createdAt).toISOString()})`)
  console.log(`File:    ${file}`)

  const systemMessages = events.filter(e => e.type === 'system/message')
  const prompt = textOf(systemMessages[systemMessages.length - 1]?.data?.message?.content)
  console.log(`\n== System prompt (${prompt.length} chars), headings:`)
  prompt.split('\n').forEach((line, i) => {
    if (line.startsWith('#')) console.log(`  ${String(i).padStart(4)}  ${line.slice(0, 100)}`)
  })
  for (const marker of args.markers) {
    console.log(`  marker ${JSON.stringify(marker)}: ${prompt.includes(marker) ? 'PRESENT' : 'MISSING'}`)
  }

  console.log('\n== rsi-* skill calls:')
  const calls = events.filter(e => e.type === 'tool/call' && e.data?.name === 'skill')
  const results = new Map(events.filter(e => e.type === 'tool/result').map(e => [e.data?.message?.toolCallId, e]))
  let skillCalls = 0
  for (const call of calls) {
    let skillName = ''
    try {
      skillName = JSON.parse(call.data.arguments ?? '{}').name ?? ''
    } catch {
      // ignore malformed arguments
    }
    if (!skillName.startsWith('rsi-')) continue
    skillCalls++
    const result = results.get(call.data.callId)
    const body = textOf(result?.data?.message?.content).replace(/\s+/g, ' ')
    console.log(`  seq ${call.seq}: ${skillName} -> ${result?.data?.message?.isError ? 'ERROR ' : ''}${body.slice(0, 500)}`)
  }
  if (skillCalls === 0) console.log('  (none)')

  const tracePath = path.join(args.rsiDir, 'traces', `${String(header.id).replace(/[^a-zA-Z0-9._-]/g, '_')}.friction.json`)
  console.log(`\n== Friction trace: ${tracePath}`)
  if (fs.existsSync(tracePath)) {
    const episodes = JSON.parse(fs.readFileSync(tracePath, 'utf8')) as Array<{ signalType: string; probeable: boolean }>
    const counts = new Map<string, number>()
    for (const ep of episodes) counts.set(ep.signalType, (counts.get(ep.signalType) ?? 0) + 1)
    console.log(`  ${episodes.length} episode(s): ${[...counts].map(([k, v]) => `${k}×${v}`).join(', ') || '-'}`)
  } else {
    console.log('  (not written; the session may still be open, or it had no friction)')
  }

  console.log(`\n== RSI repository: ${args.rsiDir}`)
  if (!fs.existsSync(path.join(args.rsiDir, '.git'))) {
    console.log('  (not initialized)')
    return
  }
  const git = (...gitArgs: string[]) => execFileSync('git', gitArgs, { cwd: args.rsiDir, encoding: 'utf8' }).trim()
  const status = git('status', '--porcelain')
  console.log(`  git status: ${status ? `DIRTY\n${status}` : 'clean'}`)
  console.log(`  recent commits:\n${git('log', '-5', '--format=    %h %s')}`)
}

main()
