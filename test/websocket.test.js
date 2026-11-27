import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  acceptKey, createHandshakeResponse, encodeFrame, FrameParser, OPCODES, CLOSE_CODES,
} from '../src/host/websocket.js'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** Build one client frame (always masked) for parser tests. */
function clientFrame(opcode, payload, { fin = true, mask = Buffer.from([1, 2, 3, 4]), rsv = 0 } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8')
  const masked = Buffer.from(body)
  for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4]
  const length = body.length
  const header = []
  header.push((fin ? 0x80 : 0) | (rsv << 4) | opcode)
  if (length < 126) header.push(0x80 | length)
  else if (length < 65536) header.push(0x80 | 126, length >> 8, length & 0xff)
  else {
    header.push(0x80 | 127, 0, 0, 0, 0, (length >>> 24) & 0xff, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff)
  }
  return Buffer.concat([Buffer.from(header), mask, masked])
}

test('acceptKey matches the RFC 6455 example', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
})

test('acceptKey hashes the key against the fixed GUID', () => {
  const key = 'x3JJHMbDL1EzLkh9GBhXDw=='
  const expected = createHash('sha1').update(key + GUID).digest('base64')
  assert.equal(acceptKey(key), expected)
})

test('createHandshakeResponse writes a complete 101 header block', () => {
  const response = createHandshakeResponse('dGhlIHNhbXBsZSBub25jZQ==')
  assert.match(response, /^HTTP\/1\.1 101 Switching Protocols\r\n/)
  assert.match(response, /\r\nUpgrade: websocket\r\n/i)
  assert.match(response, /\r\nConnection: Upgrade\r\n/i)
  assert.match(response, /\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=\r\n/)
  assert.ok(response.endsWith('\r\n\r\n'))
})

test('createHandshakeResponse rejects a missing key', () => {
  assert.throws(() => createHandshakeResponse(''), /Sec-WebSocket-Key/)
})

test('encodeFrame emits an unmasked binary frame by default', () => {
  const frame = encodeFrame(OPCODES.binary, Buffer.from([1, 2, 3]))
  assert.deepEqual([...frame], [0x82, 0x03, 1, 2, 3])
})

test('encodeFrame extends the length field for medium and large payloads', () => {
  assert.deepEqual([...encodeFrame(OPCODES.binary, Buffer.alloc(200)).subarray(0, 4)], [0x82, 126, 0, 200])
  const big = encodeFrame(OPCODES.binary, Buffer.alloc(70000))
  assert.equal(big[0], 0x82)
  assert.equal(big[1], 127)
  assert.equal(big.readUInt32BE(2), 0)
  assert.equal(big.readUInt32BE(6), 70000)
})

test('encodeFrame writes a close frame with its status code', () => {
  const frame = encodeFrame(OPCODES.close, CLOSE_CODES.normal)
  assert.equal(frame[0], 0x88)
  assert.equal(frame[1], 2)
  assert.equal(frame.readUInt16BE(2), 1000)
})

test('FrameParser decodes a masked text frame', () => {
  const parser = new FrameParser()
  const frames = parser.push(clientFrame(OPCODES.text, 'hello'))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].type, 'text')
  assert.equal(frames[0].payload.toString('utf8'), 'hello')
})

test('FrameParser decodes a masked binary frame', () => {
  const parser = new FrameParser()
  const frames = parser.push(clientFrame(OPCODES.binary, Buffer.from([9, 8, 7])))
  assert.equal(frames[0].type, 'binary')
  assert.deepEqual([...frames[0].payload], [9, 8, 7])
})

test('FrameParser reassembles a frame split across chunks', () => {
  const parser = new FrameParser()
  const frame = clientFrame(OPCODES.text, 'split-across-chunks')
  assert.deepEqual(parser.push(frame.subarray(0, 5)), [])
  assert.deepEqual(parser.push(frame.subarray(5, 9)), [])
  const frames = parser.push(frame.subarray(9))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].payload.toString('utf8'), 'split-across-chunks')
})

test('FrameParser joins continuation fragments into one message', () => {
  const parser = new FrameParser()
  const first = parser.push(clientFrame(OPCODES.text, 'Hello, ', { fin: false }))
  assert.deepEqual(first, [])
  const frames = parser.push(clientFrame(OPCODES.continuation, 'world'))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].payload.toString('utf8'), 'Hello, world')
})

test('FrameParser reports protocol errors instead of throwing', () => {
  const parser = new FrameParser()
  const unmasked = Buffer.from([0x81, 0x02, 0x68, 0x69])
  assert.throws(() => parser.push(unmasked), (error) => {
    assert.equal(error.closeCode, CLOSE_CODES.protocol)
    return true
  })
})

test('FrameParser rejects an oversized payload', () => {
  const parser = new FrameParser({ maxPayload: 8 })
  assert.throws(() => parser.push(clientFrame(OPCODES.binary, Buffer.alloc(64))), (error) => {
    assert.equal(error.closeCode, CLOSE_CODES.tooLarge)
    return true
  })
})

test('FrameParser rejects a fragmented control frame', () => {
  const parser = new FrameParser()
  assert.throws(() => parser.push(clientFrame(OPCODES.ping, 'x', { fin: false })), (error) => {
    assert.equal(error.closeCode, CLOSE_CODES.protocol)
    return true
  })
})

test('FrameParser rejects a reserved bit', () => {
  const parser = new FrameParser()
  assert.throws(() => parser.push(clientFrame(OPCODES.text, 'x', { rsv: 4 })), (error) => {
    assert.equal(error.closeCode, CLOSE_CODES.protocol)
    return true
  })
})

test('FrameParser rejects a continuation with no message in progress', () => {
  const parser = new FrameParser()
  assert.throws(() => parser.push(clientFrame(OPCODES.continuation, 'x')), (error) => {
    assert.equal(error.closeCode, CLOSE_CODES.protocol)
    return true
  })
})

test('FrameParser surfaces ping and pong as control frames', () => {
  const parser = new FrameParser()
  const frames = parser.push(Buffer.concat([
    clientFrame(OPCODES.ping, 'hb'),
    clientFrame(OPCODES.pong, 'ok'),
  ]))
  assert.deepEqual(frames.map(frame => frame.type), ['ping', 'pong'])
})

test('FrameParser surfaces a close frame with its code', () => {
  const parser = new FrameParser()
  const payload = Buffer.alloc(2)
  payload.writeUInt16BE(1001, 0)
  const frames = parser.push(clientFrame(OPCODES.close, payload))
  assert.equal(frames[0].type, 'close')
  assert.equal(frames[0].code, 1001)
})
