import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SOURCE = readFileSync(join(ROOT, 'src', 'client', 'terminal.js'), 'utf8')

/** Load terminal.js plus a socketUrl stub into a fresh context. */
function loadTerminal() {
  // The bundle's socketUrl builds a URL, so the sandbox needs the global.
  const context = { console, URL }
  context.globalThis = context
  vm.createContext(context)
  context.__reports = []
  context.__font = { fontFamily: 'Probe Mono', fontSize: 17 }
  // assets.js comes first for real: the focus decision it owns is part of what
  // this suite is checking, and stubbing it would test the stub instead.
  vm.runInContext(
    readFileSync(join(ROOT, 'src', 'client', 'assets.js'), 'utf8'),
    context,
    { filename: 'assets.js' },
  )
  vm.runInContext(
    // Mirror the real socketUrl: reflect the query onto the URL, so a test can
    // assert what the panel actually asks the Host for.
    'function socketUrl(query) { const u = new URL(' + JSON.stringify('ws://test/pty') + '); ' +
      'for (const k of Object.keys(query)) { const v = query[k]; ' +
      'if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v)) } ' +
      'return u.toString() }\n' +
      'function reportDiagnostic(phase, detail) { __reports.push({ phase, detail }) }\n' +
      'function readTerminalFont(doc) { return __font }\n' +
      SOURCE,
    context,
    { filename: 'terminal.js' },
  )
  return context
}

/** The PTY reserves columns beyond the terminal grid so yazi never paints into
 *  the clipped right edge. Read it from the loaded source, not a hard-coded
 *  number, so the assertions track the real value. */
function slackOf(context) {
  return vm.runInContext('PTY_COLUMN_SLACK', context)
}

function fakeTerminal() {
  const written = []
  let dataHandler = null
  return {
    cols: 100,
    rows: 30,
    written,
    opened: null,
    focused: 0,
    dataHandlerRef: () => dataHandler,
    open(stage) { this.opened = stage },
    loadAddon() {},
    onData(fn) { dataHandler = fn; return { dispose() {} } },
    write(chunk) { written.push(chunk) },
    // xterm's real focus() is a no-op once the terminal is disposed, so the
    // fake records calls and lets a test assert the guard around them.
    focus() { this.focused += 1 },
    dispose() { this.disposed = true },
  }
}

function fakeFit() {
  return {
    fit() { this.fitted = (this.fitted ?? 0) + 1 },
  }
}

function harness() {
  const sockets = []
  const timers = []
  const observed = []
  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      sockets.push(this)
    }
    send(payload) { this.sent.push(payload) }
    close() { this.readyState = 3 }
  }
  const term = fakeTerminal()
  let terminalOptions = null
  let fontsReadyResolve
  const fontsReady = new Promise((resolve) => { fontsReadyResolve = resolve })
  const documentStub = { fonts: { ready: fontsReady } }
  const win = {
    document: documentStub,
    WebSocket: FakeWebSocket,
    ResizeObserver: class {
      constructor(cb) { this.cb = cb }
      observe(stage) { observed.push(stage) }
      disconnect() { this.disconnected = true }
    },
    addEventListener() {},
    removeEventListener() {},
    clearTimeout() {},
    setTimeout(fn) { timers.push(fn); return timers.length },
  }
  const context = loadTerminal()
  const events = []
  const bundle = {
    Terminal: function Terminal(options) { terminalOptions = options; return term },
    FitAddon: function FitAddon() { return fakeFit() },
    css: '',
  }
  const handle = context.mountYaziTerminal({
    stage: { id: 'stage' },
    bundle,
    query: { sid: 's1', cols: 100, rows: 30 },
    // Normalize across the vm realm boundary so deepStrictEqual compares
    // plain host-realm data instead of failing on differing prototypes.
    notify: (event) => events.push(JSON.parse(JSON.stringify(event))),
    win,
  })
  return { handle, socket: sockets[0], sockets, events, term, win, timers, context, options: () => terminalOptions, fontsReadyResolve }
}

test('mount opens the terminal, observes the stage and announces connecting', () => {
  const { events, term } = harness()
  assert.equal(term.opened.id, 'stage')
  assert.deepEqual(events, [{ type: 'connecting' }])
})

test('opening the socket syncs the size with safety columns of slack', () => {
  const { socket, term, context } = harness()
  socket.readyState = 1
  socket.onopen()
  // FitAddon uses the fractional CSS cell width; xterm renders on a rounded
  // device-pixel grid. Reserving columns keeps the rightmost glyph — a CJK
  // glyph needs two cells — from being clipped by the container.
  const sent = socket.sent.map((s) => JSON.parse(s))
  assert.deepEqual(sent, [{ t: 'size', cols: term.cols - slackOf(context), rows: term.rows }])
  assert.ok(slackOf(context) >= 2, 'a single cell is not enough for a trailing wide glyph')
})

test('a hello message reports ready with the directory and source', () => {
  const { socket, events } = harness()
  socket.readyState = 1
  socket.onmessage({ data: JSON.stringify({ t: 'hello', cwd: '/workspace', source: 'session' }) })
  assert.deepEqual(events.at(-1), { type: 'ready', cwd: '/workspace', source: 'session' })
})

test('binary frames are written to the terminal as bytes', () => {
  const { socket, term } = harness()
  const payload = Uint8Array.from([27, 91, 63, 49, 48, 52, 57, 104]).buffer
  socket.onmessage({ data: payload })
  assert.equal(term.written.length, 1)
  assert.deepEqual([...term.written[0]], [27, 91, 63, 49, 48, 52, 57, 104])
})

test('an error message maps not-found to the install hint', () => {
  const { socket, events } = harness()
  socket.onmessage({ data: JSON.stringify({ t: 'error', kind: 'not-found' }) })
  assert.deepEqual(events.at(-1), { type: 'error', kind: 'not-found' })
})

test('error kinds other than not-found are forwarded, not collapsed to generic', () => {
  const { socket, events } = harness()
  socket.onmessage({ data: JSON.stringify({ t: 'error', kind: 'no-directory' }) })
  assert.deepEqual(events.at(-1), { type: 'error', kind: 'no-directory' })
})

test('an error detail from the host is forwarded for diagnosis', () => {
  const { socket, events } = harness()
  socket.onmessage({ data: JSON.stringify({ t: 'error', kind: 'generic', message: 'posix_openpt failed' }) })
  assert.equal(events.at(-1).type, 'error')
  assert.equal(events.at(-1).kind, 'generic')
  assert.equal(events.at(-1).detail, 'posix_openpt failed')
})

test('an error with no kind defaults to generic', () => {
  const { socket, events } = harness()
  socket.onmessage({ data: JSON.stringify({ t: 'error' }) })
  assert.deepEqual(events.at(-1), { type: 'error', kind: 'generic' })
})

test('an exit message reports the exit code', () => {
  const { socket, events } = harness()
  socket.onmessage({ data: JSON.stringify({ t: 'exit', code: 3 }) })
  assert.deepEqual(events.at(-1), { type: 'exit', code: 3 })
})

test('an exit without a numeric code reports null', () => {
  const { socket, events } = harness()
  socket.onmessage({ data: JSON.stringify({ t: 'exit', code: 'boom' }) })
  assert.deepEqual(events.at(-1), { type: 'exit', code: null })
})

test('an opening socket reports its dimensions so the Host can plan a repaint', () => {
  // The route only sends `resync` when the connection carries cols/rows. This
  // client used to send `sid` alone, so `resync` was never emitted and a
  // reattached panel — a live yazi that has already painted — received nothing
  // to redraw with and stayed black until a keypress forced a partial repaint.
  const { socket, term } = harness()
  assert.match(socket.url, /[?&]cols=\d+/, 'the socket URL must carry cols')
  assert.match(socket.url, /[?&]rows=\d+/, 'the socket URL must carry rows')
  assert.ok(Number(new RegExp('[?&]cols=(\\d+)').exec(socket.url)[1]) >= 2, 'cols must be usable')
})

test('a resync detours by one column and returns to the width it was told', () => {
  const { socket, timers } = harness()
  socket.readyState = 1
  // `resync` echoes the connection query, which already carries a PTY width —
  // the panel subtracted the safety slack when it opened the socket. Subtracting
  // it again here would leave the PTY two columns narrow and quietly undo the
  // one-column grid discipline.
  socket.onmessage({ data: JSON.stringify({ t: 'resync', cols: 99, rows: 30 }) })
  assert.deepEqual(JSON.parse(socket.sent.at(-1)), { t: 'size', cols: 98, rows: 30 },
    'the detour is exactly one column, which is what fires SIGWINCH')
  timers.at(-1)()
  assert.deepEqual(JSON.parse(socket.sent.at(-1)), { t: 'size', cols: 99, rows: 30 },
    'and it settles back on the width the Host reported')
})

test('the resync width matches the width sent on open, with no double slack', () => {
  const { socket, term, timers, context } = harness()
  socket.readyState = 1
  // socket.onopen sends the PTY width for a 100-column grid.
  socket.onopen()
  const opening = JSON.parse(socket.sent.at(-1))
  assert.equal(opening.cols, term.cols - slackOf(context), 'slack applied exactly once')
  // The Host echoes that same width back in resync; the detour must land on it.
  socket.onmessage({ data: JSON.stringify({ t: 'resync', cols: opening.cols, rows: term.rows }) })
  timers.at(-1)()
  assert.equal(JSON.parse(socket.sent.at(-1)).cols, opening.cols,
    'a reattach must not shrink the PTY further than the opening slack')
})

test('a resync with non-integer dimensions is ignored', () => {
  const { socket } = harness()
  socket.readyState = 1
  socket.onmessage({ data: JSON.stringify({ t: 'resync', cols: 'wide', rows: null }) })
  assert.equal(socket.sent.length, 0)
})

test('malformed control JSON is ignored rather than thrown', () => {
  const { socket, events } = harness()
  assert.doesNotThrow(() => socket.onmessage({ data: 'not json' }))
  assert.doesNotThrow(() => socket.onmessage({ data: 'null' }))
  assert.doesNotThrow(() => socket.onmessage({ data: '42' }))
  assert.deepEqual(events, [{ type: 'connecting' }])
})

test('keystrokes from the terminal are sent as input frames', () => {
  const { term, socket } = harness()
  socket.readyState = 1
  term.dataHandlerRef()('q')
  assert.deepEqual(JSON.parse(socket.sent.at(-1)), { t: 'in', d: 'q' })
})

test('input is dropped while the socket is not open', () => {
  const { term, socket } = harness()
  socket.readyState = 0
  term.dataHandlerRef()('q')
  assert.equal(socket.sent.length, 0)
})

test('kill asks the host to terminate the PTY', () => {
  const { handle, socket } = harness()
  socket.readyState = 1
  handle.kill()
  assert.deepEqual(JSON.parse(socket.sent.at(-1)), { t: 'kill' })
})

test('a close before the greeting is an error carrying the close code', () => {
  const before = harness()
  before.socket.onclose({ code: 1006, reason: 'abnormal' })
  assert.equal(before.events.at(-1).type, 'error')
  assert.equal(before.events.at(-1).kind, 'generic')
  assert.match(before.events.at(-1).detail, /1006/)

  const after = harness()
  after.socket.onmessage({ data: JSON.stringify({ t: 'hello', cwd: '/w', source: 'session' }) })
  after.socket.onclose({ code: 1000 })
  assert.deepEqual(after.events.at(-1), { type: 'closed' })
})

test('a socket error before the greeting reports an error with detail', () => {
  const { socket, events } = harness()
  socket.onerror({ message: 'connection refused' })
  assert.equal(events.at(-1).type, 'error')
  assert.equal(events.at(-1).kind, 'generic')
  assert.match(events.at(-1).detail, /connection refused/)
})

test('dispose tears everything down once and ignores later events', () => {
  const { handle, socket, term, win } = harness()
  handle.dispose()
  assert.equal(term.disposed, true)
  assert.equal(socket.readyState, 3)
  // A second dispose must not throw or double-dispose.
  assert.doesNotThrow(() => handle.dispose())
  // Events arriving after disposal are ignored.
  const before = socket.sent.length
  socket.onmessage({ data: JSON.stringify({ t: 'exit', code: 1 }) })
  assert.equal(socket.sent.length, before)
  assert.ok(win)
})

test('the resize path re-fits and re-syncs the size', () => {
  const { handle, socket, timers } = harness()
  socket.readyState = 1
  handle.resize()
  timers.at(-1)()
  const last = JSON.parse(socket.sent.at(-1))
  assert.equal(last.t, 'size')
  assert.equal(typeof last.cols, 'number')
})

test('mount reports the socket URL it is about to open', () => {
  const context = loadTerminal()
  const events = []
  const term = fakeTerminal()
  const sockets = []
  class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 0; sockets.push(this) }
    send() {}
    close() { this.readyState = 3 }
  }
  const win = { WebSocket: FakeWebSocket, addEventListener() {}, removeEventListener() {}, clearTimeout() {}, setTimeout() { return 1 } }
  context.mountYaziTerminal({
    stage: { id: 'stage' },
    bundle: { Terminal: function () { return term }, FitAddon: function () { return fakeFit() }, css: '' },
    query: { sid: 's1' },
    notify: (event) => events.push(event),
    win,
  })
  const report = context.__reports.find((entry) => entry.phase === 'connecting')
  assert.ok(report, 'the connecting report must be sent')
  assert.match(report.detail.url, /^ws:\/\/test\/pty\?/, 'the report must carry the real socket URL')
  // The opening query is what tells the Host whether this is a fresh yazi or a
  // reattached one that still needs a full repaint.
  assert.match(report.detail.url, /[?&]sid=s1/)
  assert.match(report.detail.url, /[?&]cols=\d+/)
  assert.match(report.detail.url, /[?&]rows=\d+/)
  // If a glyph is ever clipped again, these numbers tell us immediately whether
  // the grid, the slack, or the PTY width drifted — no guesswork needed.
  assert.equal(report.detail.gridCols, term.cols)
  assert.equal(report.detail.ptyCols, term.cols - slackOf(context))
  assert.equal(report.detail.slack, slackOf(context))
})

test('a rejected socket reports the close code to the Host', () => {
  const { socket, context } = harness()
  socket.onclose({ code: 1006, reason: 'no cookie' })
  const report = context.__reports.find((entry) => entry.phase === 'closed')
  assert.ok(report, 'a close must be reported over HTTP')
  assert.equal(report.detail.code, 1006)
  assert.equal(report.detail.reason, 'no cookie')
})

test('an unaddressable page base names the page origin in the error', () => {
  const context = {
    console,
    URL,
    URLSearchParams,
    location: { origin: 'dsh-app://app' },
  }
  context.window = { __DSH_TRANSPORT__: undefined }
  context.globalThis = context
  vm.createContext(context)
  vm.runInContext(readFileSync(join(ROOT, 'src', 'client', 'assets.js'), 'utf8'), context, { filename: 'assets.js' })
  assert.throws(() => context.socketUrl({ sid: 's1' }), /dsh-app:\/\/app/)
})

test('the terminal uses the font DSH settings specify for terminals', () => {
  const { options } = harness()
  const optionsUsed = options()
  assert.equal(optionsUsed.fontFamily, 'Probe Mono')
  assert.equal(optionsUsed.fontSize, 17)
})

test('mounting takes the keyboard without a mouse click', () => {
  // Switching to the Yazi tab mounts a fresh terminal. Nothing in DSH moves
  // focus into a view it just rendered, so if mount does not focus, the panel
  // shows yazi but swallows every keystroke until the user clicks it.
  const { term } = harness()
  assert.equal(term.focused, 1, 'mount must focus the terminal once')
})

test('mounting focuses before the greeting, so keys are not lost while connecting', () => {
  const { term, socket } = harness()
  assert.equal(term.focused, 1)
  // Still connecting: focus already belongs to the panel.
  socket.readyState = 1
  socket.onmessage({ data: JSON.stringify({ t: 'hello', cwd: '/w', source: 'session' }) })
  assert.equal(term.focused, 1, 'the greeting must not focus a second time')
})

test('a disposed terminal is never focused again', () => {
  const { handle, term } = harness()
  handle.dispose()
  const before = term.focused
  assert.doesNotThrow(() => handle.focus())
  assert.equal(term.focused, before, 'focus on a disposed panel must be a no-op')
})

test('re-fits once web fonts are ready, so the grid does not outgrow the container', async () => {
  // FitAddon measures cell width at mount. On this page the terminal font can
  // arrive later (theme font or an @font-face); when it does the cells get
  // wider and the old column count paints past the right edge. A fonts-ready
  // re-fit is what keeps the PTY size in sync with the final metrics.
  const { socket, term, timers, fontsReadyResolve, context } = harness()
  socket.readyState = 1
  const before = term.cols
  // Simulate the font swap: a wider cell means fewer columns fit.
  term.cols = before - 2
  fontsReadyResolve()
  // The promise callback is microtask-scheduled; let it run, then the debounced
  // fit timer.
  await Promise.resolve()
  assert.ok(timers.length > 0, 'fonts-ready must schedule a re-fit')
  timers.at(-1)()
  const last = JSON.parse(socket.sent.at(-1))
  assert.equal(last.t, 'size')
  assert.equal(last.cols, term.cols - slackOf(context), 'pty size must follow the re-fitted column count')
})

test('the auto-focus can be declined so it never steals the keyboard', () => {
  // Some users deliberately switch tabs without wanting to type into yazi
  // (reading a conversation while yazi stays open). The behaviour is a
  // parameter, not a hard-wired side effect, so the view can pass false.
  const context = loadTerminal()
  const term = fakeTerminal()
  const sockets = []
  class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 0; sockets.push(this) }
    send() {}
    close() { this.readyState = 3 }
  }
  const win = {
    WebSocket: FakeWebSocket,
    addEventListener() {},
    removeEventListener() {},
    clearTimeout() {},
    setTimeout() { return 1 },
  }
  context.mountYaziTerminal({
    stage: { id: 'stage' },
    bundle: { Terminal: function () { return term }, FitAddon: function () { return fakeFit() }, css: '' },
    query: { sid: 's1' },
    notify: () => {},
    win,
    autoFocus: false,
  })
  assert.equal(term.focused, 0, 'autoFocus: false must leave focus where it was')
})
