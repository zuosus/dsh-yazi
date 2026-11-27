// Text-frame control protocol between the Yazi panel (browser) and the
// Host upgrade handler. JSON in, validated plain object out.

export const MAX_INPUT_BYTES = 64 * 1024
const MIN_DIMENSION = 1
const MAX_DIMENSION = 5000
const CLOSE_PROTOCOL = 1002

export class ProtocolError extends Error {
  constructor(message, closeCode = CLOSE_PROTOCOL) {
    super(message)
    this.name = 'ProtocolError'
    this.closeCode = closeCode
  }
}

function fail(message) {
  throw new ProtocolError(message, CLOSE_PROTOCOL)
}

/**
 * Validate one client text frame. Unknown extra fields are ignored so a newer
 * client can add fields without breaking this build.
 * @param text Raw text-frame payload.
 * @returns { t: 'in', data } | { t: 'size', cols, rows } | { t: 'kill' } | { t: 'ping' }
 * @throws {ProtocolError} when the frame is malformed; `closeCode` is the
 *   WebSocket close code to answer with.
 */
export function parseControlMessage(text) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    fail('control frame is not JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('control frame must be a JSON object')
  }
  if (value.t === 'in') {
    const data = value.d
    if (typeof data !== 'string' || data.length > MAX_INPUT_BYTES) {
      fail('input frame needs a string payload within the size limit')
    }
    return { t: 'in', data }
  }
  if (value.t === 'size') {
    const { cols, rows } = value
    if (
      !Number.isInteger(cols) || !Number.isInteger(rows)
      || cols < MIN_DIMENSION || cols > MAX_DIMENSION
      || rows < MIN_DIMENSION || rows > MAX_DIMENSION
    ) {
      fail('resize frame needs integer cols and rows within the limit')
    }
    return { t: 'size', cols, rows }
  }
  if (value.t === 'kill') return { t: 'kill' }
  if (value.t === 'ping') return { t: 'ping' }
  fail('unknown control frame type')
}

/** Encode a control object for the wire (browser or Host direction). */
export function encodeControlMessage(frame) {
  switch (frame.t) {
    case 'in':
      return JSON.stringify({ t: 'in', d: frame.data })
    case 'size':
      return JSON.stringify({ t: 'size', cols: frame.cols, rows: frame.rows })
    case 'kill':
      return JSON.stringify({ t: 'kill' })
    case 'ping':
      return JSON.stringify({ t: 'ping' })
    default:
      return JSON.stringify(frame)
  }
}
