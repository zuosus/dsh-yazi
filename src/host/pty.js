// One long-lived yazi PTY per session key. A WebSocket socket is only an
// attachment: closing the panel detaches without killing yazi, and an
// optional idle reaper drops sessions that nobody is looking at.

import { encodeFrame, FrameParser, OPCODES, CLOSE_CODES } from './websocket.js'
import { parseControlMessage, encodeControlMessage, ProtocolError } from './protocol.js'

const DEFAULT_MAX_SESSIONS = 8
const REAP_INTERVAL_MS = 10 * 1000
const PING_INTERVAL_MS = 30 * 1000

export class YaziSessions {
  /**
   * @param spawnTerminal (spec) => Promise<handle> from ctx.subprocess.
   * @param config { argv, cols, rows, env?, idleMs?, maxSessions?, reapIntervalMs? }
   *   idleMs === 0 disables the idle reaper.
   */
  constructor({ spawnTerminal, config = {} }) {
    this._spawnTerminal = spawnTerminal
    this._config = config
    this._sessions = new Map()
    this._idleMs = config.idleMs ?? 0
    this._maxSessions = config.maxSessions ?? DEFAULT_MAX_SESSIONS
    if (this._idleMs > 0) {
      const interval = config.reapIntervalMs ?? REAP_INTERVAL_MS
      this._reaper = setInterval(() => this._reap(), interval)
      this._reaper.unref?.()
    }
  }

  isLive(key) {
    return this._sessions.has(key)
  }

  get size() {
    return this._sessions.size
  }

  /**
   * Get or create the session for a key. The spec merges the configured
   * argv/cols/rows with per-request cwd and terminal dimensions.
   */
  async obtain(key, { cwd, cols, rows } = {}) {
    const existing = this._sessions.get(key)
    if (existing !== undefined) return existing
    this._evictIfNeeded()
    const spec = {
      argv: this._config.argv,
      cwd,
      cols: cols ?? this._config.cols,
      rows: rows ?? this._config.rows,
      terminalType: 'xterm-256color',
    }
    if (this._config.env) spec.env = this._config.env
    const handle = await this._spawnTerminal(spec)
    const entry = { key, handle, attachments: new Set(), lastActivity: Date.now(), settled: false }
    this._sessions.set(key, entry)
    handle.done.then(
      (info) => this._handleExit(entry, info ?? {}),
      (error) => this._handleExit(entry, { code: -1, error: String(error?.message ?? error) }),
    )
    return entry
  }

  /**
   * Pump the PTY to one socket and forward its frames.
   * @returns detach function (idempotent).
   */
  attach(key, socket) {
    const entry = this._sessions.get(key)
    if (entry === undefined) {
      throw new Error('attach: no live session for ' + key)
    }
    const handle = entry.handle
    const parser = new FrameParser()
    let cleaned = false

    const writeFrame = (frame) => {
      if (socket.destroyed) return
      try {
        if (socket.write(frame) === false) {
          handle.output.pause?.()
          socket.once('drain', () => {
            if (!socket.destroyed) handle.output.resume?.()
          })
        }
      } catch {
        socket.destroy?.()
      }
    }

    const onOutput = (chunk) => {
      writeFrame(encodeFrame(OPCODES.binary, chunk))
    }

    const onData = (chunk) => {
      let frames
      try {
        frames = parser.push(chunk)
      } catch (error) {
        this._closeWithError(socket, error?.closeCode ?? CLOSE_CODES.protocol)
        return
      }
      for (const frame of frames) this._dispatchFrame(entry, socket, frame)
    }

    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearInterval(socketPinger)
      handle.output.removeListener('data', onOutput)
      socket.removeListener('data', onData)
      socket.removeListener('close', cleanup)
      socket.removeListener('error', cleanup)
      entry.attachments.delete(socket)
      entry.lastActivity = Date.now()
    }

    const socketPinger = setInterval(() => {
      if (socket.destroyed) return
      writeFrame(encodeFrame(OPCODES.ping, Buffer.alloc(0)))
    }, PING_INTERVAL_MS)
    socketPinger.unref?.()

    handle.output.on('data', onOutput)
    socket.on('data', onData)
    socket.on('close', cleanup)
    socket.on('error', cleanup)
    entry.attachments.add(socket)
    entry.lastActivity = Date.now()
    return cleanup
  }

  terminate(key) {
    const entry = this._sessions.get(key)
    if (entry === undefined) return
    this._terminate(entry)
  }

  async terminateAll() {
    for (const entry of [...this._sessions.values()]) this._terminate(entry)
    await this._drain()
  }

  _dispatchFrame(entry, socket, frame) {
    const handle = entry.handle
    if (frame.type === 'binary') {
      handle.write(frame.payload)
      return
    }
    if (frame.type === 'text') {
      let message
      try {
        message = parseControlMessage(frame.payload.toString('utf8'))
      } catch (error) {
        const code = error instanceof ProtocolError ? error.closeCode : CLOSE_CODES.protocol
        this._closeWithError(socket, code)
        return
      }
      if (message.t === 'in') handle.write(message.data)
      else if (message.t === 'size') handle.resize(message.cols, message.rows)
      else if (message.t === 'kill') this._terminate(entry)
      else if (message.t === 'ping') writeSocket(socket, encodeFrame(OPCODES.pong, Buffer.alloc(0)))
      return
    }
    if (frame.type === 'ping') {
      writeSocket(socket, encodeFrame(OPCODES.pong, frame.payload))
      return
    }
    if (frame.type === 'pong') return
    if (frame.type === 'close') {
      // A socket close ends an ATTACHMENT, not the process. DSH renders the
      // selected view with `{ only: viewId }`, so switching to another tab
      // unmounts the panel and the browser closes its socket with 1000 —
      // terminating here would kill yazi on every tab switch and the next visit
      // would spawn a fresh one at the workspace root, losing the directory and
      // cursor the one-PTY-per-session design exists to keep. Echo the close and
      // release the socket; the 'close' handler in attach() detaches it, and the
      // idle reaper or `kill` (the toolbar's Quit yazi) is what ends yazi.
      writeSocket(socket, encodeFrame(OPCODES.close, frame.code ?? CLOSE_CODES.normal))
      socket.destroy?.()
    }
  }

  _terminate(entry) {
    if (entry.settled) return
    entry.settled = true
    this._sessions.delete(entry.key)
    try {
      entry.handle.terminate()
    } catch {
      this._settle(entry, { code: -1 })
    }
  }

  _handleExit(entry, info) {
    if (entry.settled) return
    entry.settled = true
    this._sessions.delete(entry.key)
    this._settle(entry, info)
  }

  _settle(entry, info) {
    const exitMessage = encodeControlMessage({
      t: 'exit',
      code: info.code ?? null,
      signal: info.signal ?? null,
      error: info.error ?? null,
    })
    for (const socket of [...entry.attachments]) {
      writeSocket(socket, encodeFrame(OPCODES.text, Buffer.from(exitMessage, 'utf8')))
      socket.close?.()
      socket.destroy?.()
    }
    entry.attachments.clear()
  }

  _closeWithError(socket, code) {
    writeSocket(socket, encodeFrame(OPCODES.close, code))
    socket.destroy?.()
  }

  _reap() {
    const now = Date.now()
    for (const entry of [...this._sessions.values()]) {
      if (entry.attachments.size > 0) continue
      if (now - entry.lastActivity >= this._idleMs) this._terminate(entry)
    }
  }

  _evictIfNeeded() {
    if (this._sessions.size < this._maxSessions) return
    let lru
    for (const entry of this._sessions.values()) {
      if (entry.attachments.size > 0) continue
      if (lru === undefined || entry.lastActivity < lru.lastActivity) lru = entry
    }
    if (lru !== undefined) this._terminate(lru)
  }

  _drain() {
    for (const entry of this._sessions.values()) {
      if (entry.handle.done) entry.handle.done.catch?.(() => {})
    }
    return Promise.resolve()
  }
}

function writeSocket(socket, frame) {
  if (socket.destroyed) return
  try {
    socket.write(frame)
  } catch {
    // The socket is already unusable; cleanup happens on its close event.
  }
}
