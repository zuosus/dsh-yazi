import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { YaziSessions } from '../src/host/pty.js'
import { encodeFrame, FrameParser, OPCODES } from '../src/host/websocket.js'

function fakeOutput() {
  const listeners = new Map()
  return {
    paused: false,
    resumed: 0,
    on(event, fn) {
      const list = listeners.get(event) ?? []
      listeners.set(event, list)
      list.push(fn)
    },
    removeListener(event, fn) {
      const list = listeners.get(event)
      if (list === undefined) return
      const index = list.indexOf(fn)
      if (index >= 0) list.splice(index, 1)
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    },
    pause() { this.paused = true },
    resume() { this.paused = false; this.resumed += 1 },
  }
}

function fakeHandle() {
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const handle = {
    pid: 4242,
    output: fakeOutput(),
    written: [],
    sizes: [],
    terminated: false,
    exitInfo: null,
    done,
    write(data) { handle.written.push(data) },
    resize(cols, rows) { handle.sizes.push({ cols, rows }) },
    terminate() {
      if (handle.terminated) return
      handle.terminated = true
      handle.exitInfo = { code: 0 }
      resolveDone(handle.exitInfo)
    },
  }
  handle._resolveDone = resolveDone
  return handle
}

function fakeSocket() {
  const socket = new EventEmitter()
  socket.frames = []
  socket.writes = []
  socket.write = (chunk) => { socket.writes.push(chunk); return true }
  socket.destroyed = false
  socket.close = () => { socket.destroyed = true; socket.emit('close') }
  socket.destroy = () => { if (socket.destroyed) return; socket.destroyed = true; socket.emit('close') }
  // Convenience: decode everything written so far (server frames are unmasked).
  const parser = new FrameParser({ requireMask: false })
  socket.messages = () => {
    const out = []
    for (const chunk of socket.writes) out.push(...parser.push(chunk))
    return out
  }
  return socket
}

function clientTextFrame(payload) {
  const body = Buffer.from(payload, 'utf8')
  const mask = Buffer.from([9, 8, 7, 6])
  const masked = Buffer.from(body)
  for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4]
  return Buffer.concat([Buffer.from([0x81, 0x80 | body.length]), mask, masked])
}

function clientCloseFrame(code) {
  const body = Buffer.alloc(2)
  body.writeUInt16BE(code, 0)
  const mask = Buffer.from([1, 2, 3, 4])
  for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4]
  return Buffer.concat([Buffer.from([0x88, 0x80 | body.length]), mask, body])
}

function makeRegistry(handles = [], { idleMs = 0, maxSessions = 8, reapIntervalMs = 5 } = {}) {
  const specs = []
  const spawnTerminal = async (spec) => {
    specs.push(spec)
    const handle = handles.length > 0 ? handles.shift() : fakeHandle()
    return handle
  }
  const registry = new YaziSessions({
    spawnTerminal,
    config: { argv: ['/usr/bin/fake-yazi'], cols: 80, rows: 24, idleMs, maxSessions, reapIntervalMs },
  })
  return { registry, specs }
}

function decodeText(socket, index = 0) {
  const frames = socket.messages()
  const frame = frames[index]
  assert.equal(frame.type, 'text')
  return JSON.parse(frame.payload.toString('utf8'))
}

test('obtain spawns yazi with the configured terminal spec', async () => {
  const { registry, specs } = makeRegistry()
  await registry.obtain('k1', { cwd: '/workspace' })
  assert.equal(specs.length, 1)
  assert.deepEqual(specs[0].argv, ['/usr/bin/fake-yazi'])
  assert.equal(specs[0].cwd, '/workspace')
  assert.equal(specs[0].cols, 80)
  assert.equal(specs[0].rows, 24)
  assert.equal(specs[0].terminalType, 'xterm-256color')
  await registry.terminateAll()
})

test('obtain reuses the live session for the same key', async () => {
  const { registry, specs } = makeRegistry()
  const first = await registry.obtain('k1', { cwd: '/workspace' })
  const second = await registry.obtain('k1', { cwd: '/workspace' })
  assert.equal(first.handle, second.handle)
  assert.equal(specs.length, 1)
  await registry.terminateAll()
})

test('obtain starts distinct sessions for distinct keys', async () => {
  const { registry, specs } = makeRegistry()
  const a = await registry.obtain('a', { cwd: '/workspace' })
  const b = await registry.obtain('b', { cwd: '/workspace' })
  assert.notEqual(a.handle, b.handle)
  assert.equal(specs.length, 2)
  await registry.terminateAll()
})

test('attach pumps output data as binary frames', async () => {
  const handle = fakeHandle()
  const { registry } = makeRegistry([handle])
  await registry.obtain('k', { cwd: '/workspace' })
  const socket = fakeSocket()
  const detach = registry.attach('k', socket)
  handle.output.emit('data', Buffer.from('hello screen'))
  const frames = socket.messages()
  assert.equal(frames.length, 1)
  assert.equal(frames[0].type, 'binary')
  assert.equal(frames[0].payload.toString('utf8'), 'hello screen')
  detach()
  await registry.terminateAll()
})

test('attach forwards input and resize control frames to the PTY', async () => {
  const handle = fakeHandle()
  const { registry } = makeRegistry([handle])
  await registry.obtain('k', { cwd: '/workspace' })
  const socket = fakeSocket()
  const detach = registry.attach('k', socket)
  const enter = String.fromCharCode(10)
  socket.emit('data', clientTextFrame(JSON.stringify({ t: 'in', d: enter })))
  socket.emit('data', clientTextFrame(JSON.stringify({ t: 'size', cols: 100, rows: 30 })))
  assert.deepEqual(handle.written, [enter])
  assert.deepEqual(handle.sizes, [{ cols: 100, rows: 30 }])
  detach()
  await registry.terminateAll()
})

test('a kill control frame terminates the session', async () => {
  const handle = fakeHandle()
  const { registry } = makeRegistry([handle])
  await registry.obtain('k', { cwd: '/workspace' })
  const socket = fakeSocket()
  const detach = registry.attach('k', socket)
  socket.emit('data', clientTextFrame(JSON.stringify({ t: 'kill' })))
  assert.equal(handle.terminated, true)
  assert.equal(registry.isLive('k'), false)
  detach()
})

test('detaching stops the output pump', async () => {
  const handle = fakeHandle()
  const { registry } = makeRegistry([handle])
  await registry.obtain('k', { cwd: '/workspace' })
  const socket = fakeSocket()
  const detach = registry.attach('k', socket)
  handle.output.emit('data', Buffer.from('one'))
  detach()
  handle.output.emit('data', Buffer.from('two'))
  assert.equal(socket.messages().length, 1)
  await registry.terminateAll()
})

test('socket close detaches automatically', async () => {
  const handle = fakeHandle()
  const { registry } = makeRegistry([handle])
  await registry.obtain('k', { cwd: '/workspace' })
  const socket = fakeSocket()
  registry.attach('k', socket)
  socket.close()
  handle.output.emit('data', Buffer.from('late'))
  assert.equal(socket.messages().length, 0)
  await registry.terminateAll()
})

test('a client close frame detaches the socket without killing the PTY', async () => {
  const handle = fakeHandle()
  const { registry } = makeRegistry([handle])
  await registry.obtain('k', { cwd: '/workspace' })
  const socket = fakeSocket()
  registry.attach('k', socket)
  // Switching view tabs unmounts the panel, which closes its socket with 1000.
  // That is an attachment ending, not a request to end yazi: the whole point of
  // one long-lived PTY per session is that the directory and cursor survive.
  socket.emit('data', clientCloseFrame(1000))
  assert.equal(handle.terminated, false, 'a tab switch must not terminate the PTY')
  assert.equal(registry.isLive('k'), true)
  assert.equal(socket.destroyed, true, 'the detached socket is still released')
  // The close echo is the last frame this socket ever sees.
  const written = socket.messages().length
  handle.output.emit('data', Buffer.from('late'))
  assert.equal(socket.messages().length, written, 'the output pump is detached')
  await registry.terminateAll()
})

test('reopening the tab reuses the same PTY instead of spawning a new one', async () => {
  const handle = fakeHandle()
  const { registry, specs } = makeRegistry([handle])
  await registry.obtain('k', { cwd: '/workspace' })
  const first = fakeSocket()
  registry.attach('k', first)
  first.emit('data', clientCloseFrame(1000))

  // Back to the Yazi tab: the client reconnects and the route obtains the same
  // key, so it must get the live process back — a second spawn is exactly the
  // "yazi reset to the first entry" symptom.
  const again = await registry.obtain('k', { cwd: '/workspace' })
  assert.equal(specs.length, 1, 'the same session must not spawn a second yazi')
  assert.equal(again.handle, handle)
  await registry.terminateAll()
})

test('an explicit kill frame still ends the session', async () => {
  const handle = fakeHandle()
  const { registry } = makeRegistry([handle])
  await registry.obtain('k', { cwd: '/workspace' })
  const socket = fakeSocket()
  registry.attach('k', socket)
  socket.emit('data', clientTextFrame(JSON.stringify({ t: 'kill' })))
  assert.equal(handle.terminated, true)
  assert.equal(registry.isLive('k'), false)
  await registry.terminateAll()
})

test('the idle reaper terminates unattached sessions', async () => {
  const handle = fakeHandle()
  const { registry } = makeRegistry([handle], { idleMs: 10, reapIntervalMs: 5 })
  await registry.obtain('k', { cwd: '/workspace' })
  await new Promise((resolve) => { setTimeout(resolve, 40) })
  assert.equal(handle.terminated, true)
  assert.equal(registry.isLive('k'), false)
  await registry.terminateAll()
})

test('the idle reaper leaves attached sessions alone', async () => {
  const handle = fakeHandle()
  const { registry } = makeRegistry([handle], { idleMs: 10, reapIntervalMs: 5 })
  await registry.obtain('k', { cwd: '/workspace' })
  const socket = fakeSocket()
  registry.attach('k', socket)
  await new Promise((resolve) => { setTimeout(resolve, 40) })
  assert.equal(handle.terminated, false)
  assert.equal(registry.isLive('k'), true)
  socket.close()
  await registry.terminateAll()
})

test('maxSessions evicts the least recently used unattached session', async () => {
  const handleA = fakeHandle()
  const handleB = fakeHandle()
  const { registry } = makeRegistry([handleA, handleB], { maxSessions: 1 })
  await registry.obtain('a', { cwd: '/workspace' })
  await new Promise((resolve) => { setTimeout(resolve, 5) })
  await registry.obtain('b', { cwd: '/workspace' })
  assert.equal(handleA.terminated, true)
  assert.equal(handleB.terminated, false)
  await registry.terminateAll()
})

test('a self-exited PTY notifies attached sockets and drops the entry', async () => {
  const handle = fakeHandle()
  const { registry } = makeRegistry([handle])
  await registry.obtain('k', { cwd: '/workspace' })
  const socket = fakeSocket()
  registry.attach('k', socket)
  handle.exitInfo = { code: 3 }
  handle.terminated = true
  handle._resolveDone(handle.exitInfo)
  await new Promise((resolve) => { setTimeout(resolve, 5) })
  const exitMessage = decodeText(socket)
  assert.equal(exitMessage.t, 'exit')
  assert.equal(exitMessage.code, 3)
  assert.equal(socket.destroyed, true)
  assert.equal(registry.isLive('k'), false)
  await registry.terminateAll()
})

test('terminateAll clears every session', async () => {
  const handleA = fakeHandle()
  const handleB = fakeHandle()
  const { registry } = makeRegistry([handleA, handleB])
  await registry.obtain('a', { cwd: '/workspace' })
  await registry.obtain('b', { cwd: '/workspace' })
  await registry.terminateAll()
  assert.equal(handleA.terminated, true)
  assert.equal(handleB.terminated, true)
  assert.equal(registry.isLive('a'), false)
  assert.equal(registry.isLive('b'), false)
})

test('attach without a live session throws', async () => {
  const { registry } = makeRegistry()
  assert.throws(() => registry.attach('nope', fakeSocket()), /no live/)
})

test('the pump pauses the PTY when the socket backpressures and resumes on drain', async () => {
  const handle = fakeHandle()
  const { registry } = makeRegistry([handle])
  await registry.obtain('k', { cwd: '/workspace' })
  const socket = fakeSocket()
  let backpressuring = true
  socket.write = (chunk) => {
    socket.writes.push(chunk)
    return backpressuring ? false : true
  }
  const detach = registry.attach('k', socket)
  handle.output.emit('data', Buffer.from('first'))
  assert.equal(handle.output.paused, true)
  backpressuring = false
  socket.emit('drain')
  assert.equal(handle.output.paused, false)
  assert.ok(handle.output.resumed >= 1)
  handle.output.emit('data', Buffer.from('second'))
  assert.equal(socket.messages().length, 2)
  detach()
  await registry.terminateAll()
})
