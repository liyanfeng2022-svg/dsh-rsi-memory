import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseJsonArray } from '../src/extractor/transcript.ts'

describe('parseJsonArray', () => {
  it('reads the last complete array when the model answers twice', () => {
    assert.deepEqual(parseJsonArray('[{"id":1}]\n\nNote: only the array.[{"id":2,"t":"a ] [ \\" b"}]'), [{ id: 2, t: 'a ] [ " b' }])
  })
  it('ignores brackets in the text around the answer', () => {
    assert.deepEqual(parseJsonArray('见 [1]：\n```json\n[{"id":1}]\n```\n完成 [x]'), [{ id: 1 }])
  })
  it('keeps an empty array and refuses a cut-off one', () => {
    assert.deepEqual(parseJsonArray('结果：[]'), [])
    assert.equal(parseJsonArray('[{"id":1},'), null)
    assert.equal(parseJsonArray('没有'), null)
    // Quotes inside a broken answer are not the answer: that would read as "nothing found".
    assert.equal(parseJsonArray('[{"id":1,"quotes":["以后先问我"]},{"id":2'), null)
    assert.equal(parseJsonArray('[{"id":1,"quotes":["以后先问我"],}]'), null)
  })
})
