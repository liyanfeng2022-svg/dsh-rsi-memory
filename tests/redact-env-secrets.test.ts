/** Env-style secret names the redactor used to miss. All values below are made up. */
import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { redactSensitiveText } from '../src/extractor/redact.ts'

describe('env-style secret assignments', () => {
  it('redacts values after prefixed KEY/TOKEN/PASS names, with colon, equals, quotes or a trailing period', () => {
    for (const [text, secret] of [
      ['CMI_API_KEY: ab1c2d3e45fghi67jklm', 'ab1c2d3e45fghi67jklm'],
      ['CMI_API_KEY=ab1c2d3e45fghi67jklm.', 'ab1c2d3e45fghi67jklm'],
      ['ENGINE_TOKEN=0123abcd4567ef890123abcd4567ef89', '0123abcd4567ef890123abcd4567ef89'],
      ['{"ENGINE_TOKEN": "0123abcd4567ef89"}', '0123abcd4567ef89'],
      ['{\\"ENGINE_TOKEN\\": \\"0123abcd4567ef89\\"}', '0123abcd4567ef89'],
      ['line one\\nENGINE_TOKEN=0123abcd4567ef89', '0123abcd4567ef89'],
      ['WEB_PASS = "AbCde1fGH2jK"', 'AbCde1fGH2jK'],
      ["PORTAL_TOKEN = 'portal-local-secret-value'", 'portal-local-secret-value'],
    ] as const) {
      const out = redactSensitiveText(text)
      assert.ok(!out.includes(secret), `leaked: ${text}`)
      assert.match(out, /<REDACTED/)
    }
  })

  it('keeps paths, code references, counters and placeholders', () => {
    for (const s of [
      'PASS=/Users/me/.deploy/pass',
      'PASSWD: /etc/sudoers.d/90-app',
      'ENGINE_TOKEN: settings.engineToken',
      'ENGINE_TOKEN: process.env.ENGINE_TOKEN2',
      'PASS=199/TOTAL',
      'MAX_TOKEN: 128000',
      'API_KEY: ${LOCAL_KEY_1}',
      'ENGINE_TOKEN 存放在 /opt/app/.env',
    ]) assert.equal(redactSensitiveText(s), s)
  })
})
