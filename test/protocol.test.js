import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseControlMessage, encodeControlMessage, ProtocolError, MAX_INPUT_BYTES,
} from '../src/host/protocol.js'

// JSON payloads are built with JSON.stringify so this test file needs no
// double-quote literals at all.

test('parseControlMessage accepts an input frame', () => {
  const message = parseControlMessage(JSON.stringify({ t: 'in', d: 'x' }))
  assert.deepEqual(message, { t: 'in', data: 'x' })
})

test('parseControlMessage accepts a resize frame', () => {
  const message = parseControlMessage(JSON.stringify({ t: 'size', cols: 80, rows: 24 }))
  assert.deepEqual(message, { t: 'size', cols: 80, rows: 24 })
})

test('parseControlMessage accepts kill and ping frames', () => {
  assert.deepEqual(parseControlMessage(JSON.stringify({ t: 'kill' })), { t: 'kill' })
  assert.deepEqual(parseControlMessage(JSON.stringify({ t: 'ping' })), { t: 'ping' })
})

test('parseControlMessage rejects non-JSON text', () => {
  assert.throws(() => parseControlMessage('not json'), (error) => {
    assert.ok(error instanceof ProtocolError)
    assert.equal(error.closeCode, 1002)
    return true
  })
})

test('parseControlMessage rejects JSON that is not an object', () => {
  for (const raw of ['[]', '42', 'null']) {
    assert.throws(() => parseControlMessage(raw), (error) => {
      assert.ok(error instanceof ProtocolError)
      return true
    }, raw)
  }
})

test('parseControlMessage rejects a missing or unknown type', () => {
  assert.throws(() => parseControlMessage('{}'))
  assert.throws(() => parseControlMessage(JSON.stringify({ t: 'nope' })))
})

test('parseControlMessage rejects an input frame without a string payload', () => {
  assert.throws(() => parseControlMessage(JSON.stringify({ t: 'in' })))
  assert.throws(() => parseControlMessage(JSON.stringify({ t: 'in', d: 5 })))
})

test('parseControlMessage enforces the input size limit', () => {
  const atLimit = 'x'.repeat(MAX_INPUT_BYTES)
  const message = parseControlMessage(JSON.stringify({ t: 'in', d: atLimit }))
  assert.equal(message.data.length, MAX_INPUT_BYTES)
  assert.throws(() => parseControlMessage(JSON.stringify({ t: 'in', d: atLimit + 'x' })), (error) => {
    assert.ok(error instanceof ProtocolError)
    return true
  })
})

test('parseControlMessage validates resize dimensions', () => {
  assert.throws(() => parseControlMessage(JSON.stringify({ t: 'size', cols: 80.5, rows: 24 })))
  assert.throws(() => parseControlMessage(JSON.stringify({ t: 'size', cols: 0, rows: 24 })))
  assert.throws(() => parseControlMessage(JSON.stringify({ t: 'size', cols: 5001, rows: 24 })))
  assert.throws(() => parseControlMessage(JSON.stringify({ t: 'size', cols: 80 })))
  assert.throws(() => parseControlMessage(JSON.stringify({ t: 'size', rows: 'tall' })))
})

test('parseControlMessage ignores unknown extra fields', () => {
  const message = parseControlMessage(JSON.stringify({ t: 'in', d: 'x', extra: 1 }))
  assert.deepEqual(message, { t: 'in', data: 'x' })
})

test('encodeControlMessage round-trips through parseControlMessage', () => {
  for (const frame of [{ t: 'in', data: 'x' }, { t: 'size', cols: 80, rows: 24 }, { t: 'kill' }, { t: 'ping' }]) {
    const wire = encodeControlMessage(frame)
    assert.ok(typeof wire === 'string')
    assert.deepEqual(parseControlMessage(wire), frame)
  }
})

test('MAX_INPUT_BYTES is a positive power of two in the sane range', () => {
  assert.ok(Number.isInteger(MAX_INPUT_BYTES))
  assert.ok(MAX_INPUT_BYTES > 0 && MAX_INPUT_BYTES < (1 << 20))
  assert.equal(MAX_INPUT_BYTES & (MAX_INPUT_BYTES - 1), 0)
})
