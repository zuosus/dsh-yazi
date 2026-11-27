/**
 * Browser half of the Yazi panel plugin.
 *
 * Registers two slots that share one id: the `sidebar.panellist` row (the duck
 * icon) and the `main` keyed page it opens. The page hosts an xterm.js
 * terminal fed by the Host's `/dsh-yazi/pty` WebSocket route, which bridges to a
 * real PTY running the local yazi.
 *
 * Plain script, no JSX and no imports: the loader hands this factory the shared
 * `react`, and the returned plugin declares only the services it uses.
 */
window.__ModuleLoader__.load({
  id: 'dsh-yazi',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement

    /** Shared by the sidebar row and the page: the layout maps id to key. */
    const PANEL_ID = 'yazi'
    /** Locale namespace owned by this plugin. */
    const NS = 'yazi'
    /** Host upgrade route that carries the PTY. */
    const SOCKET_PATH = '/dsh-yazi/pty'
    /** Marks this plugin's stylesheet so disposal can find it again. */
    const STYLE_ID = 'dsh-yazi-styles'

    const CSS = [
      '.dshyz-root{display:flex;flex-direction:column;height:100%;min-height:0;',
      'background:var(--dsw-alias-bg-base,#111);color:var(--dsw-alias-text-primary,#eee);',
      'padding-top:var(--dsh-frame-top-clearance,0px);box-sizing:border-box;',
      'font-family:var(--dsw-font-sans,system-ui,sans-serif)}',
      '.dshyz-bar{display:flex;align-items:center;gap:8px;flex:none;',
      'border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(255,255,255,.1));padding:6px 12px;',
      'font-size:12px;line-height:1.4}',
      '.dshyz-dot{width:6px;height:6px;border-radius:50%;flex:none;background:#8a8a8a}',
      '.dshyz-dot[data-state="live"]{background:#37b24d}',
      '.dshyz-dot[data-state="connecting"]{background:#f59f00}',
      '.dshyz-dot[data-state="error"]{background:#e03131}',
      '.dshyz-cwd{font-family:var(--dsw-font-mono,ui-monospace,monospace);opacity:.85;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align:left;flex:1;min-width:0}',
      '.dshyz-btn{flex:none;border:1px solid var(--dsw-alias-border-subtle,rgba(255,255,255,.16));',
      'background:transparent;color:inherit;font:inherit;font-size:12px;padding:2px 8px;',
      'border-radius:6px;cursor:pointer}',
      '.dshyz-btn:hover{background:var(--dsw-alias-bg-hover,rgba(255,255,255,.07))}',
      '.dshyz-btn:focus-visible{outline:2px solid var(--dsw-alias-accent,#4c8dff);outline-offset:1px}',
      '.dshyz-stage{flex:1;min-height:0;position:relative}',
      '.dshyz-term{position:absolute;inset:0;padding:6px 8px;box-sizing:border-box}',
      '.dshyz-term .xterm{height:100%}',
      '.dshyz-overlay{position:absolute;inset:0;display:flex;flex-direction:column;gap:10px;',
      'align-items:center;justify-content:center;text-align:center;padding:24px;',
      'background:var(--dsw-alias-bg-base,#111);font-size:13px}',
      '.dshyz-overlay[hidden]{display:none}',
      '.dshyz-msg{max-width:46ch;opacity:.85;line-height:1.5}',
      '.dshyz-hint{font-size:11px;opacity:.55;margin-top:2px}',
    ].join('')

    const DICT = {
      meta: {
        title: 'Yazi',
        description: 'Adds a Yazi row to the left navigation bar that opens the real local yazi file manager in the main panel, with the current workspace as its working directory.',
      },
      nav: 'Yazi',
      panel: {
        title: 'Yazi file manager',
        directory: 'Directory',
        stateConnecting: 'Connecting…',
        stateReady: 'Live',
        stateExited: 'Yazi exited (code {code})',
        stateError: 'Terminal unavailable',
        errorNotFound: 'yazi was not found on the host. Install it (brew install yazi) or set the yaziPath plugin config.',
        errorGeneric: 'The terminal session could not be started.',
        restart: 'Reopen',
        kill: 'Quit yazi',
      },
    }

    /** Duck mark for the navigation row; the row passes size and active. */
    function YaziIcon(props) {
      const size = props && props.size ? props.size : 18
      const active = Boolean(props && props.active)
      const opacity = active ? 1 : 0.72
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 64 64',
        role: 'img',
        'aria-label': 'Yazi',
        style: { opacity, display: 'block' },
      }, [
        h('path', {
          key: 'body',
          d: 'M13 45c0-9 8-14 17-14h6c9 0 15 5 15 14 0 6-7 9-21 9s-17-3-17-9z',
          fill: '#E8A33D',
        }),
        h('circle', { key: 'head', cx: 41, cy: 24, r: 10, fill: '#E8A33D' }),
        h('path', {
          key: 'neck',
          d: 'M34 24h10v12H34z',
          fill: '#E8A33D',
        }),
        h('path', {
          key: 'beak',
          d: 'M49 21h9a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-9z',
          fill: '#C96F2B',
        }),
        h('circle', { key: 'eye', cx: 44, cy: 22, r: 2.3, fill: '#2A2A2E' }),
        h('path', {
          key: 'tail',
          d: 'M14 44c-3-2-5-6-5-10 3 1 6 3 8 6z',
          fill: '#D18C2C',
        }),
      ])
    }

    /** Turn a locale template into a renderer with {name} substitution. */
    function makeT(bind) {
      return function t(key, params) {
        const raw = bind(key)
        const text = typeof raw === 'string' ? raw : key
        if (params === undefined) return text
        return text.replace(/\{(\w+)\}/g, (match, name) => (
          name in params ? String(params[name]) : match
        ))
      }
    }

    /**
     * Absolute WebSocket URL for the PTY route.
     *
     * The desktop shell serves the page from `dsh-app://app`, where
     * `location.origin` cannot address the Host; it injects
     * `__DSH_TRANSPORT__.streamBaseUrl` for exactly this case. In the HTTP GUI
     * that global is absent and the page origin is already correct.
     */
    function socketUrl(query) {
      const transport = typeof window === 'undefined' ? undefined : window.__DSH_TRANSPORT__
      const base = (transport && transport.streamBaseUrl) || (typeof location === 'undefined' ? '' : location.origin)
      const url = new URL(SOCKET_PATH, base)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
      }
      return url.toString()
    }

    /**
     * The directory of the session shown in the main view.
     *
     * `main` slots are root-scope: they receive no `sessionId`, so the active
     * session is read from the `mainView` reference count, which is the idiom
     * the shipped panels use. The current `workingDirectory` projection wins
     * over the Summary's `cwd`, because a Host move updates only the projection.
     */
    function useActiveSession(props) {
      const useSessions = props.useSessions
      const useWorkspaces = props.useWorkspaces
      return useSessions((state) => {
        let sessionId
        for (const session of Object.values(state.byId)) {
          if ((session.retainedBy && session.retainedBy.mainView) > 0) {
            sessionId = session.id
            break
          }
        }
        if (sessionId === undefined) return null
        const projected = state.projectionsBySession && state.projectionsBySession[sessionId]
        const fromProjection = projected && projected.values && projected.values.workingDirectory
        const summary = state.byId[sessionId]
        const fromSummary = summary && summary.projectionValues && summary.projectionValues.workingDirectory
        const directory = (typeof fromProjection === 'string' && fromProjection)
          || (typeof fromSummary === 'string' && fromSummary)
          || (summary && summary.cwd)
          || undefined
        return { sessionId, directory: typeof directory === 'string' ? directory : undefined }
      }, sameSession)
    }

    function sameSession(a, b) {
      if (a === b) return true
      if (a === null || b === null || a === undefined || b === undefined) return false
      return a.sessionId === b.sessionId && a.directory === b.directory
    }

    function useWorkspacePath(props, sessionId) {
      return props.useWorkspaces((state) => {
        if (sessionId === undefined) return undefined
        for (const workspace of state.items) {
          if (workspace.sessionIds.includes(sessionId)) return workspace.path
        }
        return undefined
      })
    }

    /**
     * Inject xterm's own stylesheet once. It is part of the vendored bundle
     * rather than a network asset, so the page stays offline-safe.
     */
    function ensureTerminalStyles(css) {
      if (typeof document === 'undefined') return
      const id = STYLE_ID + '-xterm'
      const existing = document.getElementById(id)
      if (existing !== null && existing.textContent === css) return
      if (existing !== null) existing.remove()
      const element = document.createElement('style')
      element.id = id
      element.textContent = css
      document.head.appendChild(element)
    }

    /** The terminal panel. */
    function YaziPage(props) {
      const t = props.t
      const active = useActiveSession(props)
      const workspacePath = useWorkspacePath(props, active ? active.sessionId : undefined)

      const stageRef = React.useRef(null)
      const [phase, setPhase] = React.useState('connecting')
      const [cwd, setCwd] = React.useState('')
      const [exitCode, setExitCode] = React.useState(null)
      const [failure, setFailure] = React.useState(null)
      // Bumping this tears down and rebuilds the socket + terminal.
      const [generation, setGeneration] = React.useState(0)
      const [serverEpoch, setServerEpoch] = React.useState(null)

      const sessionId = active ? active.sessionId : undefined
      const directory = active ? active.directory : undefined

      // React to a server restart: the Host rebuilds links on activation, so a
      // long-lived page must reconnect instead of trusting a dead socket.
      React.useEffect(() => {
        if (typeof window === 'undefined') return undefined
        const transport = window.__DSH_TRANSPORT__
        const epoch = transport && (transport.epoch ?? transport.serverEpoch)
        if (epoch !== undefined) setServerEpoch(epoch)
        return undefined
      }, [])

      React.useEffect(() => {
        const stage = stageRef.current
        if (stage === null || typeof window === 'undefined') return undefined

        let disposed = false
        let socket = null
        let term = null
        let fit = null
        let observer = null
        let fitTimer = 0
        let sawHello = false

        setPhase('connecting')
        setFailure(null)
        setExitCode(null)
        setCwd('')

        const { Terminal, FitAddon, css } = loadXterm()
        ensureTerminalStyles(css)

        term = new Terminal({
          allowProposedApi: true,
          convertEol: false,
          cursorBlink: true,
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: 13,
          lineHeight: 1.2,
          scrollback: 2000,
          theme: {
            background: '#101014',
            foreground: '#e6e6e6',
            cursor: '#e8a33d',
            selectionBackground: '#3a3a44',
          },
        })
        fit = new FitAddon()
        term.loadAddon(fit)
        term.open(stage)
        // The panel may still be off-screen on the first frame; fit on the next
        // tick once the layout has real dimensions.
        try { fit.fit() } catch { /* not laid out yet */ }

        const send = (payload) => {
          if (socket === null || socket.readyState !== 1) return
          socket.send(JSON.stringify(payload))
        }

        const currentSize = () => {
          try { fit.fit() } catch { /* keep last known size */ }
          return { cols: term.cols, rows: term.rows }
        }

        const open = () => {
          const size = currentSize()
          const url = socketUrl({
            sid: sessionId,
            cwd: workspacePath || directory,
            cols: size.cols,
            rows: size.rows,
          })
          socket = new WebSocket(url)
          socket.binaryType = 'arraybuffer'

          socket.onopen = () => {
            if (disposed) return
            send({ t: 'size', cols: term.cols, rows: term.rows })
          }

          socket.onmessage = (event) => {
            if (disposed) return
            if (typeof event.data === 'string') {
              let message
              try { message = JSON.parse(event.data) } catch { return }
              if (message.t === 'hello') {
                sawHello = true
                if (typeof message.cwd === 'string' && message.cwd !== '') setCwd(message.cwd)
                setFailure(null)
                setPhase('live')
              } else if (message.t === 'resync') {
                // Force a full repaint: a one-column detour fires SIGWINCH.
                const { cols, rows } = message
                if (Number.isInteger(cols) && Number.isInteger(rows)) {
                  send({ t: 'size', cols: Math.max(1, cols - 1), rows })
                  window.setTimeout(() => send({ t: 'size', cols, rows }), 60)
                }
              } else if (message.t === 'error') {
                setFailure({ kind: message.kind === 'not-found' ? 'not-found' : 'generic' })
                setPhase('error')
              } else if (message.t === 'exit') {
                setExitCode(typeof message.code === 'number' ? message.code : null)
                setPhase('error')
              }
              return
            }
            term.write(new Uint8Array(event.data))
          }

          socket.onclose = (event) => {
            if (disposed) return
            // A close before the greeting means the route never started yazi.
            if (!sawHello && event.code !== 1000) {
              setFailure({ kind: 'generic' })
              setPhase('error')
            }
          }

          socket.onerror = () => {
            if (disposed) return
            if (!sawHello) {
              setFailure({ kind: 'generic' })
              setPhase('error')
            }
          }
        }

        const onDataDisposable = term.onData((data) => send({ t: 'in', d: data }))

        const scheduleFit = () => {
          if (fitTimer !== 0) window.clearTimeout(fitTimer)
          fitTimer = window.setTimeout(() => {
            fitTimer = 0
            if (disposed) return
            const size = currentSize()
            send({ t: 'size', cols: size.cols, rows: size.rows })
          }, 120)
        }

        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(scheduleFit)
          observer.observe(stage)
        }
        window.addEventListener('resize', scheduleFit)

        open()
        term.focus()

        return () => {
          disposed = true
          if (fitTimer !== 0) window.clearTimeout(fitTimer)
          window.removeEventListener('resize', scheduleFit)
          if (observer !== null) observer.disconnect()
          try { onDataDisposable.dispose() } catch { /* already gone */ }
          if (socket !== null) {
            try { socket.close(1000, 'panel closed') } catch { /* already closed */ }
            socket = null
          }
          if (term !== null) {
            try { term.dispose() } catch { /* already disposed */ }
            term = null
          }
        }
      }, [generation, sessionId, directory, workspacePath, serverEpoch])

      return h('div', { className: 'dshyz-root' }, [
        h('div', { key: 'bar', className: 'dshyz-bar' }, [
          h('span', {
            key: 'dot',
            className: 'dshyz-dot',
            'data-state': phase === 'live' ? 'live' : phase === 'error' ? 'error' : 'connecting',
            'aria-hidden': 'true',
          }),
          h('span', { key: 'label', className: 'dshyz-hint', 'aria-live': 'polite' },
            phase === 'live'
              ? t('panel.stateReady')
              : phase === 'error'
                ? t('panel.stateError')
                : t('panel.stateConnecting')),
          h('span', {
            key: 'cwd',
            className: 'dshyz-cwd',
            title: cwd === '' ? (directory ?? '') : cwd,
          }, cwd === '' ? (directory ?? '') : cwd),
          h('button', {
            key: 'restart',
            type: 'button',
            className: 'dshyz-btn',
            onClick: () => setGeneration((n) => n + 1),
          }, t('panel.restart')),
          h('button', {
            key: 'kill',
            type: 'button',
            className: 'dshyz-btn',
            onClick: () => {
              if (socket && socket.readyState === 1) {
                socket.send(JSON.stringify({ t: 'kill' }))
              }
            },
          }, t('panel.kill')),
        ]),
        h('div', { key: 'stage', className: 'dshyz-stage' }, [
          h('div', { key: 'term', className: 'dshyz-term', ref: stageRef }),
          h('div', {
            key: 'overlay',
            className: 'dshyz-overlay',
            hidden: phase === 'live',
            role: 'status',
          }, [
            h('div', { key: 'msg', className: 'dshyz-msg' },
              failure === null
                ? t('panel.stateConnecting')
                : failure.kind === 'not-found'
                  ? t('panel.errorNotFound')
                  : t('panel.errorGeneric')),
            failure !== null && phase === 'error'
              ? h('button', {
                key: 'retry',
                type: 'button',
                className: 'dshyz-btn',
                onClick: () => setGeneration((n) => n + 1),
              }, t('panel.restart'))
              : null,
            exitCode !== null
              ? h('div', { key: 'exit', className: 'dshyz-hint' },
                t('panel.stateExited', { code: exitCode }))
              : null,
          ]),
        ]),
      ])
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICT), 'yazi: dictionaries')
        const t = makeT(ctx.locale.bind(NS))

        ctx.effect(() => {
          if (typeof document === 'undefined') return () => {}
          const previous = document.getElementById(STYLE_ID)
          if (previous !== null) previous.remove()
          const element = document.createElement('style')
          element.id = STYLE_ID
          element.textContent = CSS
          document.head.appendChild(element)
          return () => element.remove()
        }, 'yazi: styles')

        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 2,
          label: () => t('nav'),
          locale: NS,
        }, YaziIcon)), 'yazi: sidebar row')

        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({ t }),
        }, YaziPage)), 'yazi: page')
      },
    }
  },
})
