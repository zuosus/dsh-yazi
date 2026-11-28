// Terminal bridge for the Yazi panel: owns the xterm instance, the WebSocket
// to `/dsh-yazi/pty`, the fit/resize dance and teardown.
//
// Deliberately React-free and DOM-light so it can be driven by a fake socket
// and a fake terminal in tests — the message routing below is the part most
// likely to regress, and it is the part a browser would hide.

/**
 * Mount a terminal into `stage` and connect it to the Host.
 *
 * @param options.stage   Element to host xterm (must be laid out for a good fit).
 * @param options.bundle  Result of loadXterm(): { Terminal, FitAddon, css }.
 * @param options.query   Query object for the route: { sid, cwd, cols, rows }.
 * @param options.notify  Receives lifecycle events:
 *   { type: 'connecting' }
 *   { type: 'ready', cwd, source }
 *   { type: 'exit', code }
 *   { type: 'error', kind }
 *   { type: 'closed' }
 * @param options.win     Window-like object (defaults to `window`).
 * @param options.autoFocus
 *   Take the keyboard on mount. Defaults to true: DSH renders a view without
 *   moving focus into it, so without this the panel is visible but deaf until
 *   the user clicks it. Pass false to mount without stealing focus.
 * @returns {{ dispose: Function, resize: Function, kill: Function, send: Function, focus: Function }}
 */
// FitAddon measures the container with a fractional CSS cell width, while xterm
// paints on a device-pixel-rounded grid. The rightmost glyphs can land past the
// visible edge (a CJK glyph needs two cells, so one cell of slack is not enough
// when it lands at the last column). Keep a few columns in reserve so yazi's
// preview never paints into the clipped zone.
const PTY_COLUMN_SLACK = 3

function mountYaziTerminal(options) {
  const { stage, bundle, query, notify } = options
  const win = options.win ?? window
  const autoFocus = options.autoFocus !== false
  const { Terminal, FitAddon } = bundle
  // assets.js supplies the reporter in the built bundle; a unit test may load
  // this file alone, so the reference is guarded rather than assumed.
  const report = typeof reportDiagnostic === 'function' ? reportDiagnostic : () => {}
  // Same guard for the DSH settings reader: the shipped bundle always has it.
  const font = typeof readTerminalFont === 'function'
    ? readTerminalFont(win.document)
    : { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 13 }

  const term = new Terminal({
    allowProposedApi: true,
    convertEol: false,
    cursorBlink: true,
    fontFamily: font.fontFamily,
    fontSize: font.fontSize,
    lineHeight: 1.2,
    scrollback: 2000,
    theme: {
      background: '#101014',
      foreground: '#e6e6e6',
      cursor: '#e8a33d',
      selectionBackground: '#3a3a44',
    },
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  term.open(stage)
  // The panel may still be off-screen on the first frame; fit again once the
  // layout has real dimensions. Fit before the URL exists: the opening query
  // has to carry the grid size, because that is what lets the Host tell a
  // fresh yazi apart from a reattached one that already painted.
  fitQuietly()

  // The Host's `resync` (its only repaint trigger) requires cols/rows on the
  // connection. Sending `sid` alone made that message unreachable: a returning
  // panel found a live yazi with nothing to redraw it and stayed black until a
  // keypress forced a partial repaint. The safe-column slack applies here too.
  const opening = {
    ...query,
    cols: Math.max(1, term.cols - PTY_COLUMN_SLACK),
    rows: term.rows,
  }

  let url = ''
  try {
    url = socketUrl(opening)
  } catch (error) {
    report('url-failed', { message: error?.message })
    throw error
  }
  report('connecting', {
    url, cwd: query?.cwd, sid: query?.sid,
    gridCols: term.cols, ptyCols: opening.cols, slack: PTY_COLUMN_SLACK,
  })
  const socket = new win.WebSocket(url)
  socket.binaryType = 'arraybuffer'

  let disposed = false
  let sawReady = false
  let fitTimer = 0
  let observer = null

  function fitQuietly() {
    try {
      fit.fit()
    } catch {
      // Not laid out yet; the ResizeObserver will try again.
    }
  }

  function send(payload) {
    if (disposed || socket.readyState !== 1) return
    try {
      socket.send(JSON.stringify(payload))
    } catch {
      // The socket died between the check and the send; onclose handles it.
    }
  }

  function syncSize() {
    fitQuietly()
    send({ t: 'size', cols: Math.max(1, term.cols - PTY_COLUMN_SLACK), rows: term.rows })
  }

  function scheduleFit() {
    if (fitTimer !== 0) win.clearTimeout(fitTimer)
    fitTimer = win.setTimeout(() => {
      fitTimer = 0
      if (!disposed) syncSize()
    }, 120)
  }

  function handleControl(message) {
    if (message.t === 'hello') {
      sawReady = true
      notify({ type: 'ready', cwd: message.cwd, source: message.source })
      return
    }
    if (message.t === 'resync') {
      // Force a full repaint: a one-column detour fires SIGWINCH, and yazi
      // redraws the whole screen at the real size.
      const cols = message.cols
      const rows = message.rows
      if (Number.isInteger(cols) && Number.isInteger(rows)) {
        // `cols` is the PTY width this connection already reported, slack
        // included. Detour by exactly one column to fire SIGWINCH, then settle
        // back on it — subtracting the slack again would make every reattach
        // one column narrower than the panel.
        const safeCols = Math.max(2, cols)
        send({ t: 'size', cols: Math.max(1, safeCols - 1), rows })
        win.setTimeout(() => send({ t: 'size', cols: safeCols, rows }), 60)
      }
      return
    }
    if (message.t === 'error') {
      const known = ['not-found', 'no-directory', 'generic']
      const kind = known.includes(message.kind) ? message.kind : 'generic'
      const detail = typeof message.message === 'string' ? message.message : undefined
      notify({ type: 'error', kind, detail })
      return
    }
    if (message.t === 'exit') {
      notify({ type: 'exit', code: typeof message.code === 'number' ? message.code : null })
    }
  }

  socket.onopen = () => {
    if (disposed) return
    syncSize()
  }

  socket.onmessage = (event) => {
    if (disposed) return
    if (typeof event.data === 'string') {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      if (message !== null && typeof message === 'object') handleControl(message)
      return
    }
    term.write(new Uint8Array(event.data))
  }

  socket.onclose = (event) => {
    if (disposed) return
    // A close before the greeting means the route never started yazi. Include
    // the code/reason so the panel can show why (auth rejection, 1006, ...)
    // instead of an unexplained "terminal unavailable".
    if (!sawReady && event && event.code !== 1000) {
      const parts = [`WebSocket closed before greeting (code ${event.code}`]
      if (typeof event.reason === 'string' && event.reason !== '') parts.push(`, reason: ${event.reason}`)
      parts.push(')')
      const detail = parts.join('')
      report('closed', { code: event.code, reason: event.reason, detail })
      notify({ type: 'error', kind: 'generic', detail })
    } else notify({ type: 'closed' })
  }

  socket.onerror = (event) => {
    if (disposed) return
    if (!sawReady) {
      const message = event && typeof event.message === 'string' ? event.message : ''
      const detail = message ? `WebSocket error: ${message}` : 'WebSocket error before greeting'
      report('socket-error', { message })
      notify({ type: 'error', kind: 'generic', detail })
    }
  }

  const inputSubscription = term.onData((data) => send({ t: 'in', d: data }))

  /**
   * Give the keyboard to the terminal.
   *
   * xterm's `focus()` targets its hidden helper textarea, which is what makes
   * keystrokes reach the PTY. DSH itself never moves focus into a view it just
   * rendered, so this is the panel's own job — the shortcut path and the mount
   * path both end up here.
   */
  function focus() {
    if (disposed) return
    try {
      term.focus?.()
    } catch {
      // A disposed terminal has nothing to focus.
    }
  }

  // Take the keyboard as soon as the panel exists rather than waiting for the
  // greeting: typing while yazi is still painting should not be dropped, and
  // the browser only routes keys to a focused element.
  if (autoFocus) focus()

  // The terminal font can arrive after mount (theme font or @font-face). When
  // its metrics settle, xterm recalculates the cell size without changing the
  // container: re-fit here so the grid never stays wider than the view.
  const fonts = win.document?.fonts
  if (fonts && typeof fonts.ready?.then === 'function') {
    void fonts.ready.then(() => {
      if (!disposed) scheduleFit()
    })
  }

  if (typeof win.ResizeObserver === 'function') {
    observer = new win.ResizeObserver(scheduleFit)
    observer.observe(stage)
  }
  win.addEventListener('resize', scheduleFit)

  notify({ type: 'connecting' })

  return {
    resize: scheduleFit,
    send,
    focus,
    kill() {
      send({ t: 'kill' })
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (fitTimer !== 0) win.clearTimeout(fitTimer)
      win.removeEventListener('resize', scheduleFit)
      if (observer !== null) observer.disconnect()
      try {
        inputSubscription.dispose()
      } catch {
        // Already torn down with the terminal.
      }
      try {
        socket.close(1000, 'panel closed')
      } catch {
        // Already closed.
      }
      try {
        term.dispose()
      } catch {
        // Already disposed.
      }
    },
  }
}
