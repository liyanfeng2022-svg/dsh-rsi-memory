/**
 * Reader for dsh v4 session logs (`session.v4.jsonl.zstd` and plaintext `session.v4.jsonl`).
 * Handles multi-frame concatenated Zstandard archives natively using Node's `node:zlib`
 * without requiring external binary or native dependencies.
 * Shared by Stage 0 offline analysis and Stage 1 friction extractor.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528

export interface ZstdFrameRange {
  start: number
  end: number
}

export interface ZstdFrameScan {
  frames: ZstdFrameRange[]
  tornStart?: number
}

export interface SessionHeaderV4 {
  type: 'session'
  version: 4
  id: string
  createdAt: number
  cwd: string
  parentSession?: string
  isSeeded: boolean
  origin?: string
  delegationDepth: number
  agentPreset?: string
}

export interface SessionEventRow {
  type: string
  seq: number
  time: number
  data: Record<string, any>
  sourceEventSeqs?: number[]
  surfaceOp?: string
}

export interface ParsedSessionV4 {
  filePath: string
  projectDirName: string
  header: SessionHeaderV4
  events: SessionEventRow[]
  /**
   * If `header.isSeeded === true`, events up to and including `inheritedCutoffSeq`
   * were copied from `parentSession` when the subagent/fork was seeded.
   */
  inheritedCutoffSeq: number
}

/**
 * Scan a concatenated Zstandard buffer for structurally complete frames.
 * Aligned with dsh `packages/session/session-persistence-jsonl/src/zstd.ts`.
 */
export function scanZstdFrames(buffer: Buffer, maxFrames = Number.POSITIVE_INFINITY): ZstdFrameScan {
  const frames: ZstdFrameRange[] = []
  let offset = 0

  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    }
    offset += 4

    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`)
    }

    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`)
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length === maxFrames) return { frames }
  }

  return { frames }
}

/**
 * Decode a multi-frame Zstandard buffer into UTF-8 JSONL string.
 */
export function decodeZstdJsonlBuffer(buffer: Buffer): string {
  const { frames } = scanZstdFrames(buffer)
  const decodedFrames = frames.map(f => zstdDecompressSync(buffer.subarray(f.start, f.end)))
  return Buffer.concat(decodedFrames).toString('utf8')
}

export interface SkippedSessionFile {
  filePath: string
  reason: string
}

export interface LoadSessionsReport {
  sessions: ParsedSessionV4[]
  skippedFiles: SkippedSessionFile[]
}

/**
 * Parse a single `session.v4.jsonl.zstd` or `session.v4.jsonl` file.
 * Tolerates a truncated final line in plaintext `.jsonl` files (or after the last Zstd frame).
 */
export function readSessionV4File(filePath: string): ParsedSessionV4 {
  const rawBuffer = fs.readFileSync(filePath)
  const text = filePath.endsWith('.zstd')
    ? decodeZstdJsonlBuffer(rawBuffer)
    : rawBuffer.toString('utf8')

  const lines = text.split('\n').filter(line => line.trim().length > 0)
  if (lines.length === 0) {
    throw new Error(`Empty session file: ${filePath}`)
  }

  const header = JSON.parse(lines[0]!) as SessionHeaderV4
  if (header.type !== 'session' || header.version !== 4) {
    throw new Error(`Unsupported session header in ${filePath}: ${lines[0]}`)
  }

  const events: SessionEventRow[] = []
  let inheritedCutoffSeq = -1

  for (let i = 1; i < lines.length; i++) {
    let row: SessionEventRow
    try {
      row = JSON.parse(lines[i]!) as SessionEventRow
    } catch (err) {
      // Tolerate a truncated last line in a crash/in-progress plaintext jsonl
      if (i === lines.length - 1) {
        break
      }
      throw err
    }
    events.push(row)
    if (header.isSeeded && row.type === 'session/end-seed' && row.data?.inherited === true) {
      if (row.seq > inheritedCutoffSeq) {
        inheritedCutoffSeq = row.seq
      }
    }
  }

  const projectDirName = path.basename(path.dirname(path.dirname(filePath)))
  return {
    filePath,
    projectDirName,
    header,
    events,
    inheritedCutoffSeq,
  }
}

/**
 * Discover and load all `session.v4.jsonl.zstd` / `session.v4.jsonl` files under `~/.dsh/sessions`
 * along with any skipped/unreadable v4 files (P2).
 */
export interface SessionLogFile {
  filePath: string
  mtimeMs: number
  size: number
}

/** Every session log under `sessionsRoot` with its mtime and size, without decompressing any. */
export function listSessionLogFiles(
  sessionsRoot: string = path.join(os.homedir(), '.dsh', 'sessions'),
): SessionLogFile[] {
  if (!fs.existsSync(sessionsRoot)) return []
  const out: SessionLogFile[] = []
  for (const projDir of fs.readdirSync(sessionsRoot).sort()) {
    const projPath = path.join(sessionsRoot, projDir)
    try {
      if (!fs.statSync(projPath).isDirectory()) continue
    } catch {
      continue
    }
    for (const sessDir of fs.readdirSync(projPath).sort()) {
      for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
        const filePath = path.join(projPath, sessDir, name)
        try {
          const st = fs.statSync(filePath)
          out.push({ filePath, mtimeMs: st.mtimeMs, size: st.size })
          break
        } catch {
          // try the next name
        }
      }
    }
  }
  return out
}

export function loadAllV4SessionsWithReport(
  sessionsRoot: string = path.join(os.homedir(), '.dsh', 'sessions'),
): LoadSessionsReport {
  const sessions: ParsedSessionV4[] = []
  const skippedFiles: SkippedSessionFile[] = []
  for (const { filePath } of listSessionLogFiles(sessionsRoot)) {
    try {
      sessions.push(readSessionV4File(filePath))
    } catch (err) {
      skippedFiles.push({ filePath, reason: err instanceof Error ? err.message : String(err) })
    }
  }
  return { sessions, skippedFiles }
}

export function loadAllV4Sessions(sessionsRoot: string = path.join(os.homedir(), '.dsh', 'sessions')): ParsedSessionV4[] {
  return loadAllV4SessionsWithReport(sessionsRoot).sessions
}

/**
 * Return only the events that originated in this session (filtering out inherited seed events
 * when `deduplicateInherited === true`).
 */
export function getOwnEvents(session: ParsedSessionV4, deduplicateInherited = true): SessionEventRow[] {
  if (!deduplicateInherited || !session.header.isSeeded || session.inheritedCutoffSeq < 0) {
    return session.events
  }
  return session.events.filter(ev => ev.seq > session.inheritedCutoffSeq)
}
