/**
 * Browser half of the Yazi plugin.
 *
 * Contributes a `Yazi` tab to the Conversation view row — the same row that
 * holds `对话` / `轨迹` / `Git` — via the `conversation.view` slot. Selecting it
 * renders an xterm.js terminal fed by the Host's `/dsh-yazi/pty` WebSocket,
 * which bridges to a real PTY running the local yazi in this session's
 * working directory.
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

    /** The terminal page inside the Conversation view. */
    function YaziView(props) {
      const sessionId = props.sessionId
      const useProjection = props.useProjection
      const t = props.t

      // Session-scope gives us the live workingDirectory projection directly;
      // a Host `workspace-root/change` updates it, so it is never stale.
      const projected = useProjection('workingDirectory')
      const directory = typeof projected === 'string' && projected !== '' ? projected : undefined

      const stageRef = React.useRef(null)
      const [phase, setPhase] = React.useState('connecting')
      const [cwd, setCwd] = React.useState('')
      const [exitCode, setExitCode] = React.useState(null)
      const [failure, setFailure] = React.useState(null)
      // Bumping this tears down and rebuilds the socket and terminal.
      const [generation, setGeneration] = React.useState(0)
      const [serverEpoch, setServerEpoch] = React.useState(null)

      // A Host restart rebuilds its routes, so a long-lived page must reconnect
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
        const messageOf = (error) => {
          const text = String(error?.message ?? error ?? '')
          return text === '' ? undefined : text
        }
        let bundle
        try {
          bundle = loadXterm()
        } catch (error) {
          setFailure({ kind: 'generic', detail: `Terminal library failed to load: ${messageOf(error) ?? 'unknown error'}` })
          setPhase('error')
          return undefined
        }
        ensureStyles(STYLE_ID + '-xterm', bundle.css)

        setPhase('connecting')
        setFailure(null)
        setExitCode(null)
        setCwd('')

        let terminal
        try {
          terminal = mountYaziTerminal({
            stage,
            bundle,
            // No cols/rows here: the terminal fits itself to the container and
            // reports the real size on socket open and on every resize.
            query: { sid: sessionId, cwd: directory },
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
                setFailure({ kind: event.kind, detail: event.detail })
                setPhase('error')
              }
            },
          })
        } catch (error) {
          setFailure({ kind: 'generic', detail: `Terminal mount failed: ${messageOf(error) ?? 'unknown error'}` })
          setPhase('error')
          return undefined
        }

        return () => terminal.dispose()
      }, [generation, sessionId, directory, serverEpoch])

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
          h('span', { key: 'cwd', className: 'dshyz-cwd', title: cwd || directory || '' },
            cwd || directory || ''),
          h('button', {
            key: 'restart',
            type: 'button',
            className: 'dshyz-btn',
            onClick: () => setGeneration((n) => n + 1),
          }, t('panel.restart')),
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
                  : failure.kind === 'no-directory'
                    ? t('panel.errorNoDirectory')
                    : t('panel.errorGeneric')),
            failure !== null && typeof failure.detail === 'string' && failure.detail !== ''
              ? h('div', {
                key: 'detail',
                className: 'dshyz-hint',
                title: failure.detail,
                role: 'status',
              }, failure.detail)
              : null,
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

        ctx.effect(() => ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'yazi',
          order: 12,
          locale: NS,
          label: () => t('nav'),
        }, (props) => h(YaziView, {
          sessionId: props.sessionId,
          useProjection: props.useProjection,
          t,
        }))), 'yazi: conversation view tab')
      },
    }
  },
})
