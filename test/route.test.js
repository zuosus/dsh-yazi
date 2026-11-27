import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerYaziRoute, UPGRADE_PATH } from '../src/host/route.js'
import { FrameParser } from '../src/host/websocket.js'

function fakeSocket() {
  const socket = new EventEmitter()
  socket.chunks = []
  socket.ended = false
  socket.destroyed = false
  socket.write = (chunk) => { socket.chunks.push(chunk); return true }
  socket.end = (chunk) => {
    if (chunk !== undefined) socket.chunks.push(chunk)
    socket.ended = true
  }
  socket.destroy = () => { socket.destroyed = true }
  socket.unshift = (buf) => { socket.chunks.unshift(buf) }
  socket.setNoDelay = () => {}
  socket.text = () => socket.chunks.map((c) => c.toString('utf8')).join('')
  /** Decode the server frames (unmasked) written so far. */
  socket.frames = () => {
    const parser = new FrameParser({ requireMask: false })
    const out = []
    for (const chunk of socket.chunks) {
      if (typeof chunk === 'string') continue
      if (chunk.toString('utf8').startsWith('HTTP/1.1')) continue
      out.push(...parser.push(chunk))
    }
    return out
  }
  return socket
}

function fakeRegistry({ failWith = null, attachThrows = false } = {}) {
  const calls = []
  return {
    calls,
    async obtain(key, options) {
      calls.push({ key, options })
      if (failWith !== null) throw new Error(failWith)
      return { key }
    },
    attach(key, socket) {
      calls.push({ attach: key, socket })
      if (attachThrows) throw new Error('attach failed')
      return () => {}
    },
  }
}

function harness({ resolve, registry, diagnostics = [] }) {
  const registered = []
  const ctx = {
    webServer: {
      registerUpgrade: (route) => {
        registered.push(route)
        return () => { registered.disposed = true }
      },
    },
  }
  const diagnostic = (stage, detail) => diagnostics.push({ stage, detail })
  const dispose = registerYaziRoute(ctx, registry, resolve, diagnostic)
  return { route: registered[0], dispose, diagnostics }
}

const KEY = 'dGhlIHNhbXBsZSBub25jZQ=='

function request(url = UPGRADE_PATH) {
  return { url, headers: { 'sec-websocket-key': KEY } }
}

test('the route registers a required-auth upgrade at the namespaced path', () => {
  const { route } = harness({ resolve: async () => ({ path: '/w', source: 'session' }), registry: fakeRegistry() })
  assert.equal(route.path, '/dsh-yazi/pty')
  // auth is a function form so it can record pre-admission requests; it must
  // still resolve to the required policy.
  assert.equal(typeof route.auth, 'function')
  assert.equal(route.auth({ headers: {}, url: new URL('http://x/dsh-yazi/pty'), transport: 'upgrade' }), 'required')
  assert.equal(typeof route.handler, 'function')
})

test('a request without a websocket key is refused', async () => {
  const { route } = harness({ resolve: async () => ({ path: '/w', source: 'session' }), registry: fakeRegistry() })
  const socket = fakeSocket()
  await route.handler({ url: UPGRADE_PATH, headers: {} }, socket)
  assert.match(socket.text(), /^HTTP\/1\.1 400/)
})

test('the happy path completes the handshake, attaches and greets', async () => {
  const registry = fakeRegistry()
  const { route } = harness({ resolve: async () => ({ path: '/workspace', source: 'session' }), registry })
  const socket = fakeSocket()
  await route.handler(request('/dsh-yazi/pty?sid=s1&cols=100&rows=30'), socket)

  assert.match(socket.text(), /^HTTP\/1\.1 101 Switching Protocols/)
  assert.match(socket.text(), /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/)
  // Session id comes from the query, cwd from the resolver.
  assert.deepEqual(registry.calls[0], { key: 's1', options: { cwd: '/workspace', cols: 100, rows: 30 } })
  assert.equal(registry.calls[1].attach, 's1')

  const hello = socket.frames().map((f) => JSON.parse(f.payload.toString('utf8')))
  assert.equal(hello[0].t, 'hello')
  assert.equal(hello[0].cwd, '/workspace')
  assert.equal(hello[0].source, 'session')
  assert.equal(hello[1].t, 'resync')
  assert.equal(hello[1].cols, 100)
})

test('a missing session id falls back to a default key', async () => {
  const registry = fakeRegistry()
  const { route } = harness({ resolve: async () => ({ path: '/w', source: 'workspace' }), registry })
  await route.handler(request(), fakeSocket())
  assert.equal(registry.calls[0].key, '__default__')
})

test('a directory failure is reported as a control frame, not an HTTP error', async () => {
  const { route } = harness({
    resolve: async () => {
      const error = new Error('none')
      error.name = 'CwdError'
      throw error
    },
    registry: fakeRegistry(),
  })
  const socket = fakeSocket()
  await route.handler(request(), socket)

  // The handshake still completes so the browser can read the reason.
  assert.match(socket.text(), /^HTTP\/1\.1 101/)
  const frames = socket.frames().map((f) => JSON.parse(f.payload.toString('utf8')))
  assert.equal(frames[0].t, 'error')
  assert.equal(frames[0].kind, 'no-directory')
  assert.equal(typeof frames[0].message, 'string')
  assert.ok(frames[0].message.length > 0, 'the real error reason must be forwarded')
  assert.equal(socket.ended, true)
})

test('a missing yazi binary is reported as not-found', async () => {
  const { route } = harness({
    resolve: async () => ({ path: '/w', source: 'session' }),
    registry: fakeRegistry({ failWith: 'spawn yazi ENOENT' }),
  })
  const socket = fakeSocket()
  await route.handler(request(), socket)
  const frames = socket.frames().map((f) => JSON.parse(f.payload.toString('utf8')))
  assert.equal(frames[0].t, 'error')
  assert.equal(frames[0].kind, 'not-found')
  assert.match(frames[0].message, /ENOENT/)
})

test('an unrelated spawn failure is reported as generic', async () => {
  const { route } = harness({
    resolve: async () => ({ path: '/w', source: 'session' }),
    registry: fakeRegistry({ failWith: 'posix_openpt failed: Operation not permitted' }),
  })
  const socket = fakeSocket()
  await route.handler(request(), socket)
  const frames = socket.frames().map((f) => JSON.parse(f.payload.toString('utf8')))
  assert.equal(frames[0].t, 'error')
  assert.equal(frames[0].kind, 'generic')
  assert.match(frames[0].message, /posix_openpt/)
})

test('the head buffer is forwarded into the socket', async () => {
  const { route } = harness({ resolve: async () => ({ path: '/w', source: 'session' }), registry: fakeRegistry() })
  const socket = fakeSocket()
  const head = Buffer.from([0x81, 0x80, 1, 2, 3, 4])
  await route.handler(request(), socket, head)
  assert.equal(socket.chunks[0], head)
})

test('query dimensions that are not numbers are dropped', async () => {
  const registry = fakeRegistry()
  const { route } = harness({ resolve: async () => ({ path: '/w', source: 'session' }), registry })
  await route.handler(request('/dsh-yazi/pty?cols=abc&rows=0'), fakeSocket())
  assert.deepEqual(registry.calls[0].options, { cwd: '/w', cols: undefined, rows: undefined })
})

test('the disposer unregisters the route', () => {
  const { dispose } = harness({ resolve: async () => ({ path: '/w', source: 'session' }), registry: fakeRegistry() })
  assert.equal(typeof dispose, 'function')
  dispose()
})

test('the route records each host-side stage for diagnosis', async () => {
  const diagnostics = []
  const { route } = harness({
    resolve: async () => ({ path: '/w', source: 'session' }),
    registry: fakeRegistry(),
    diagnostics,
  })
  const socket = fakeSocket()
  await route.handler(request('/dsh-yazi/pty?sid=s1'), socket, Buffer.alloc(0))
  const stages = diagnostics.map((line) => line.stage)
  assert.ok(stages.includes('upgrade'), 'must record the upgrade arrival')
  assert.ok(stages.includes('resolved'), 'must record the resolved directory')
})

test('the route records the failure stage and reason', async () => {
  const diagnostics = []
  const error = new Error('no usable working directory')
  error.name = 'CwdError'
  const { route } = harness({
    resolve: async () => { throw error },
    registry: fakeRegistry(),
    diagnostics,
  })
  const socket = fakeSocket()
  await route.handler(request(), socket, Buffer.alloc(0))
  const failure = diagnostics.find((line) => line.stage === 'failed')
  assert.ok(failure, 'must record a failure stage')
  assert.match(failure.detail, /no usable working directory/)
})
