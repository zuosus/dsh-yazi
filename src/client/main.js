/**
 * Browser half of the Yazi panel plugin.
 *
 * Registers two slots that share one id: the `sidebar.panellist` row (the duck
 * icon) and the `main` keyed page it opens. The page hosts an xterm.js terminal
 * fed by the Host's `/dsh-yazi/pty` WebSocket route, which bridges to a real PTY
 * running the local yazi.
 *
 * Plain script, no JSX and no imports: the loader hands this factory the shared
 * `react`, and the returned plugin declares only the services it uses. The
 * vendored xterm stack and the helpers in `assets.js` / `terminal.js` are
 * concatenated into this same scope by scripts/build-client.mjs.
 */
window.__ModuleLoader__.load({
  id: 'dsh-yazi',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement

    /** The sidebar row's icon component; the slot supplies size and active. */
    function SidebarIcon(props) {
      return YaziIcon({ h, size: props.size, active: props.active })
    }

    function sameSession(a, b) {
      if (a === b) return true
      if (a === null || b === null || a === undefined || b === undefined) return false
      return a.sessionId === b.sessionId && a.directory === b.directory
    }

    /**
     * The directory of the session shown in the main view.
     *
     * `main` slots are root-scope and receive no `sessionId`, so the active
     * session is read from the `mainView` reference count — the idiom the
     * shipped panels use. The live `workingDirectory` projection wins over the
     * summary's `cwd`, because a Host move updates only the projection.
     */
    function selectActiveSession(state) {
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
      const candidate = (typeof fromProjection === 'string' && fromProjection)
        || (typeof fromSummary === 'string' && fromSummary)
        || (summary && summary.cwd)
        || undefined
      return {
        sessionId,
        directory: typeof candidate === 'string' ? candidate : undefined,
      }
    }

    function selectWorkspacePath(state, sessionId) {
      if (sessionId === undefined) return undefined
      for (const workspace of state.items) {
        if (workspace.sessionIds.indexOf(sessionId) >= 0) return workspace.path
      }
      return undefined
    }

    /** The terminal panel. */
    function YaziPage(props) {
      const t = props.t
      const active = props.useSessions(selectActiveSession, sameSession)
      const sessionId = active === null ? undefined : active.sessionId
      const directory = active === null ? undefined : active.directory
      const workspacePath = props.useWorkspaces((state) => selectWorkspacePath(state, sessionId))

      const stageRef = React.useRef(null)
      const terminalRef = React.useRef(null)
      const [phase, setPhase] = React.useState('connecting')
      const [cwd, setCwd] = React.useState('')
      const [exitCode, setExitCode] = React.useState(null)
      const [failure, setFailure] = React.useState(null)
      // Bumping this tears down and rebuilds the socket and terminal.
      const [generation, setGeneration] = React.useState(0)
      const [serverEpoch, setServerEpoch] = React.useState(null)

      // A Host restart rebuilds the routes, so a long-lived page must reconnect
      // instead of trusting a socket the new process never knew about.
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
        ensureStyles(STYLE_ID, CSS)
        let bundle
        try {
          bundle = loadXterm()
        } catch (error) {
          setFailure({ kind: 'generic' })
          setPhase('error')
          return undefined
        }
        ensureStyles(STYLE_ID + '-xterm', bundle.css)

        setPhase('connecting')
        setFailure(null)
        setExitCode(null)
        setCwd('')

        const size = { cols: 100, rows: 30 }
        const terminal = mountYaziTerminal({
          stage,
          bundle,
          query: {
            sid: sessionId,
            cwd: workspacePath || directory,
            cols: size.cols,
            rows: size.rows,
          },
          notify(event) {
            if (event.type === 'connecting') return
            if (event.type === 'ready') {
              setFailure(null)
              setPhase('live')
              if (typeof event.cwd === 'string' && event.cwd !== '') setCwd(event.cwd)
              return
            }
            if (event.type === 'exit') {
              setExitCode(event.code)
              setPhase('error')
              return
            }
            if (event.type === 'error') {
              setFailure({ kind: event.kind })
              setPhase('error')
            }
          },
        })
        terminalRef.current = terminal

        return () => {
          terminalRef.current = null
          terminal.dispose()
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
          h('span', { key: 'state', className: 'dshyz-hint', 'aria-live': 'polite' },
            phase === 'live' ? t('panel.stateReady')
              : phase === 'error' ? t('panel.stateError')
                : t('panel.stateConnecting')),
          h('span', {
            key: 'cwd',
            className: 'dshyz-cwd',
            title: cwd || directory || '',
          }, cwd || directory || ''),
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
              if (terminalRef.current !== null) terminalRef.current.kill()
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
            phase === 'error'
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
          ensureStyles(STYLE_ID, CSS)
          return () => {
            const element = document.getElementById(STYLE_ID)
            if (element !== null) element.remove()
          }
        }, 'yazi: styles')

        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 2,
          label: () => t('nav'),
          locale: NS,
        }, SidebarIcon)), 'yazi: sidebar row')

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
