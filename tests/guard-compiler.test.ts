import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import {
  compileReflexGuards,
  loadAndCompileGuardFile,
} from '../src/loader/guard-compiler.ts'
import type { ReflexGuardRule } from '../src/types.ts'

describe('Guard Compiler (Stage 1)', () => {
  it('compiles only approvedByHuman=true rules and blocks matching tool calls synchronously', () => {
    const intercepted: string[] = []
    const rules: ReflexGuardRule[] = [
      {
        id: 'guard-unapproved',
        scope: 'domain',
        toolName: 'bash',
        argMatchPattern: { field: 'command', regex: '^npm test' },
        rejectReason: 'Use pnpm test instead of npm test.',
        approvedByHuman: false,
        evidenceSessionId: 's1',
      },
      {
        id: 'guard-pytest',
        scope: 'domain',
        toolName: 'bash',
        argMatchPattern: { field: 'command', regex: '^(python3?\\s+-m\\s+)?pytest\\b' },
        rejectReason: "禁止直接调用裸 pytest。请改用 'uv run pytest ...' 重新发起调用。",
        approvedByHuman: true,
        evidenceSessionId: 's2',
      },
    ]

    const guard = compileReflexGuards(rules, {
      onIntercept: rule => intercepted.push(rule.id),
    })
    assert.ok(guard, 'Expected compiled guard function')

    // Unapproved rule must not block
    assert.equal(
      guard({ name: 'bash', arguments: { command: 'npm test' } }),
      undefined,
    )

    // Approved rule must block and auto-prefix [RSI Guard]
    const blocked = guard({
      name: 'bash',
      arguments: { command: 'pytest tests/unit' },
    })
    assert.equal(
      blocked,
      "[RSI Guard] 禁止直接调用裸 pytest。请改用 'uv run pytest ...' 重新发起调用。",
    )
    assert.deepEqual(intercepted, ['guard-pytest'])

    // Allowed command passes through
    assert.equal(
      guard({ name: 'bash', arguments: { command: 'uv run pytest tests/unit' } }),
      undefined,
    )

    // Other tools pass through
    assert.equal(
      guard({ name: 'edit', arguments: { command: 'pytest tests/unit' } }),
      undefined,
    )
  })

  it('defensively validates unknown exec.arguments structures without throwing', () => {
    const rules: ReflexGuardRule[] = [
      {
        id: 'guard-field',
        scope: 'invariant',
        toolName: 'bash',
        argMatchPattern: { field: 'command', regex: 'rm\\s+-rf\\s+/$' },
        rejectReason: '[RSI Guard] Forbidden root deletion',
        approvedByHuman: true,
        evidenceSessionId: 's1',
      },
    ]

    const guard = compileReflexGuards(rules)!
    assert.ok(guard)

    // null, undefined, primitives, arrays, and objects without `command` must all safely return undefined
    assert.equal(guard({ name: 'bash', arguments: null }), undefined)
    assert.equal(guard({ name: 'bash', arguments: undefined }), undefined)
    assert.equal(guard({ name: 'bash', arguments: 'rm -rf /' }), undefined)
    assert.equal(guard({ name: 'bash', arguments: 123 }), undefined)
    assert.equal(guard({ name: 'bash', arguments: ['rm -rf /'] }), undefined)
    assert.equal(guard({ name: 'bash', arguments: { other: 'rm -rf /' } }), undefined)
    assert.equal(guard({ name: 'bash', arguments: { command: null } }), undefined)

    // Matching field works on both direct and nested PTC calls (exec.parent present)
    const ptcToken = Symbol('ptc-parent')
    assert.equal(
      guard({
        name: 'bash',
        arguments: { command: 'rm -rf /' },
        parent: ptcToken,
      }),
      '[RSI Guard] Forbidden root deletion',
    )
  })

  it('supports whole-arguments matching when field is omitted and skips invalid regexes gracefully', () => {
    const warnings: string[] = []
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-guard-test-'))
    try {
      const filePath = path.join(tmpDir, '4_reflex_guards.json')
      fs.writeFileSync(
        filePath,
        JSON.stringify([
          {
            id: 'bad-regex',
            scope: 'domain',
            toolName: 'bash',
            argMatchPattern: { field: 'command', regex: '[unclosed-group' },
            rejectReason: 'Should be skipped',
            approvedByHuman: true,
            evidenceSessionId: 's0',
          },
          {
            id: 'whole-arg-match',
            scope: 'domain',
            toolName: 'edit',
            argMatchPattern: { regex: 'generated/schema\\.graphql' },
            rejectReason: 'Do not edit generated/schema.graphql directly; edit schema.prisma instead.',
            approvedByHuman: true,
            evidenceSessionId: 's1',
          },
        ]),
        'utf8',
      )

      const guard = loadAndCompileGuardFile(filePath, {
        scope: 'domain',
        onWarn: msg => warnings.push(msg),
      })
      assert.ok(guard)
      assert.equal(warnings.length, 1)
      assert.match(warnings[0]!, /invalid regex/)

      const res = guard({
        name: 'edit',
        arguments: { file_path: '/repo/src/generated/schema.graphql', old_string: 'a', new_string: 'b' },
      })
      assert.equal(
        res,
        '[RSI Guard] Do not edit generated/schema.graphql directly; edit schema.prisma instead.',
      )
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
