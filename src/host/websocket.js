// Minimal RFC 6455 support for one Host upgrade route. The DSH web server
// never writes the 101 response, so the plugin owns the handshake and every
// frame after it. Client frames must be masked; server frames are not.

import { createHash } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_MAX_PAYLOAD = 8 * 1024 * 1024

export const OPCODES = Object.freeze({
  continuation: 0x0,
  text: 0x1,
  binary: 0x2,
  close: 0x8,
  ping: 0x9,
  pong: 0xa,
})

export const CLOSE_CODES = Object.freeze({
  normal: 1000,
  goingAway: 1001,
  protocol: 1002,
  tooLarge: 1009,
  abnormal: 1006,
})

/** RFC 6455 Sec-WebSocket-Accept value for the given client key. */
export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64')
}

/**
 * Full 101 response block for the upgrade.
 * @param key The Sec-WebSocket-Key header value.
 * @throws when the key is missing or empty.
 */
export function createHandshakeResponse(key) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('Sec-WebSocket-Key header is required')
  }
  return (
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n' +
    '\r\n'
  )
}

/**
 * Encode one server-to-client frame (never masked).
 * @param opcode One of OPCODES.
 * @param payload Buffer, or a number for close frames (status code), or null.
 * @param options Optional { fin: false } to mark a fragmented frame.
 */
export function encodeFrame(opcode, payload, options = {}) {
  const fin = options.fin === false ? 0 : 0x80
  let body
  if (opcode === OPCODES.close && typeof payload === 'number') {
    body = Buffer.alloc(2)
    body.writeUInt16BE(payload, 0)
  } else if (payload == null) {
    body = Buffer.alloc(0)
  } else {
    body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  }
  const length = body.length
  let header
  if (length < 126) {
    header = Buffer.from([fin | opcode, length])
  } else if (length < 65536) {
    header = Buffer.from([fin | opcode, 126, length >> 8, length & 0xff])
  } else {
    header = Buffer.alloc(10)
    header[0] = fin | opcode
    header[1] = 127
    header.writeUInt32BE(0, 2)
    header.writeUInt32BE(length, 6)
  }
  return Buffer.concat([header, body])
}

export class FrameError extends Error {
  constructor(message, closeCode) {
    super(message)
    this.name = 'FrameError'
    this.closeCode = closeCode
  }
}

const KNOWN_OPCODES = new Set(Object.values(OPCODES))

/**
 * Incremental decoder for masked client frames. Feed socket chunks through
 * push(); complete messages are returned as frame objects.
 *
 * @param options { maxPayload: number, requireMask?: boolean }
 *   Total message size limit in bytes; `requireMask` defaults to true because
 *   client frames must be masked. Set it to false to decode the server's own
 *   (unmasked) frames, e.g. in tests.
 * @yields frames: { type: 'text'|'binary', payload: Buffer },
 *          { type: 'ping'|'pong', payload: Buffer },
 *          { type: 'close', code: number|undefined, payload: Buffer }.
 * @throws {FrameError} with a `closeCode` on any protocol violation.
 */
export class FrameParser {
  constructor(options = {}) {
    this.maxPayload = options.maxPayload ?? DEFAULT_MAX_PAYLOAD
    this._requireMask = options.requireMask !== false
    this._buffer = Buffer.alloc(0)
    this._fragment = null
  }

  push(chunk) {
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk])
    const frames = []
    for (;;) {
      const frame = this._takeFrame()
      if (frame === null) break
      if (frame.control) {
        if (frame.opcode === OPCODES.close) {
          const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : undefined
          frames.push({ type: 'close', code, payload: frame.payload })
        } else if (frame.opcode === OPCODES.ping) {
          frames.push({ type: 'ping', payload: frame.payload })
        } else {
          frames.push({ type: 'pong', payload: frame.payload })
        }
        continue
      }
      if (frame.opcode === OPCODES.continuation) {
        if (this._fragment === null) {
          throw new FrameError('continuation frame without an open message', CLOSE_CODES.protocol)
        }
        this._limit(this._fragment.size + frame.payload.length)
        this._fragment.payload = Buffer.concat([this._fragment.payload, frame.payload])
        this._fragment.size += frame.payload.length
        if (frame.fin) {
          const done = this._fragment
          this._fragment = null
          frames.push({ type: this._dataType(done.opcode), payload: done.payload })
        }
        continue
      }
      if (this._fragment !== null) {
        throw new FrameError('data frame started while a fragmented message was open', CLOSE_CODES.protocol)
      }
      if (frame.fin) {
        frames.push({ type: this._dataType(frame.opcode), payload: frame.payload })
      } else {
        this._fragment = { opcode: frame.opcode, payload: frame.payload, size: frame.payload.length }
      }
    }
    return frames
  }

  _limit(size) {
    if (size > this.maxPayload) {
      this._fragment = null
      throw new FrameError('message exceeds the size limit', CLOSE_CODES.tooLarge)
    }
  }

  _dataType(opcode) {
    return opcode === OPCODES.binary ? 'binary' : 'text'
  }

  _takeFrame() {
    const buf = this._buffer
    if (buf.length < 2) return null
    const first = buf[0]
    const fin = (first & 0x80) !== 0
    const rsv = (first >> 4) & 0x7
    const opcode = first & 0x0f
    const masked = (buf[1] & 0x80) !== 0
    const control = opcode >= 0x8
    if (!KNOWN_OPCODES.has(opcode)) {
      throw new FrameError('unknown opcode', CLOSE_CODES.protocol)
    }
    if (rsv !== 0) {
      throw new FrameError('reserved bits are set', CLOSE_CODES.protocol)
    }
    if (this._requireMask && !masked) {
      throw new FrameError('client frame is not masked', CLOSE_CODES.protocol)
    }
    let length = buf[1] & 0x7f
    let offset = 2
    if (length === 126) {
      if (buf.length < offset + 2) return null
      length = buf.readUInt16BE(offset)
      offset += 2
    } else if (length === 127) {
      if (buf.length < offset + 8) return null
      if (buf.readUInt32BE(offset) !== 0) {
        throw new FrameError('frame length overflows 32 bits', CLOSE_CODES.protocol)
      }
      length = buf.readUInt32BE(offset + 4)
      offset += 8
    }
    if (control && (!fin || length > 125)) {
      throw new FrameError('control frames must be complete and short', CLOSE_CODES.protocol)
    }
    this._limit(length)
    const maskOffset = offset
    const frameEnd = offset + (masked ? 4 : 0) + length
    if (buf.length < frameEnd) return null
    let payload = Buffer.from(buf.subarray(masked ? maskOffset + 4 : maskOffset, frameEnd))
    if (masked) {
      const mask = buf.subarray(maskOffset, maskOffset + 4)
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4]
    }
    this._buffer = buf.subarray(frameEnd)
    return { opcode, fin, control, payload }
  }
}
