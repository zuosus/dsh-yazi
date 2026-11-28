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
      const form = props.form

      // The live workingDirectory projection moves into a worktree checkout,
      // which is not what this panel shows: it is a file manager for the
      // project. The Host resolves that from the workspace registry, so the
      // projection is not used as a path — only as a re-open trigger, because a
      // directory move is when the resolved project may need re-checking.
      const projected = useProjection('workingDirectory')

      const stageRef = React.useRef(null)
      const [phase, setPhase] = React.useState('connecting')
      const [cwd, setCwd] = React.useState('')
      const [exitCode, setExitCode] = React.useState(null)
      const [failure, setFailure] = React.useState(null)
      // Bumping this tears down and rebuilds the socket and terminal.
      const [generation, setGeneration] = React.useState(0)
      // Behaviour switches come from this plugin's settings document and are
      // mirrored live, so toggling one never needs a page reload.
      const [options, setOptions] = React.useState(() => readPanelOptions(form))
      const focusRef = React.useRef(null)
      // Ending the PTY is an explicit act now: a socket close only detaches the
      // panel, so Reopen must ask the Host for a fresh yazi itself.
      const killRef = React.useRef(null)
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
        if (form === undefined || form === null || typeof form.subscribe !== 'function') return undefined
        return form.subscribe(() => setOptions(readPanelOptions(form)))
      }, [form])

      // Full screen: mark the body while this view owns the area. The tag row
      // stays visible, so the cleanup here is what restores the composer when
      // the user switches to another view.
      React.useEffect(() => {
        if (typeof document === 'undefined') return undefined
        applyFullScreen(document, options.fullScreen)
        return () => applyFullScreen(document, false)
      }, [options.fullScreen])

      // Announce this view as the visible panel for the page-level shortcut
      // listener. Registering on mount is what makes "only while the Yazi tab is
      // showing" true, without the listener itself depending on this effect.
      React.useEffect(() => {
        panelFocus.current = () => focusRef.current?.()
        return () => {
          if (panelFocus.current !== null) panelFocus.current = null
        }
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
            // No cwd hint: the Host reads the session's workspace itself. A
            // hint from here would be the live directory, i.e. the worktree.
            query: { sid: sessionId },
            // Selecting the Yazi tab mounts this view, and DSH moves no focus
            // into a view it just rendered — so without this the panel showed
            // yazi but ignored the keyboard until the user clicked it. Safe to
            // take focus here: this effect only runs while the panel is the
            // selected view, so the composer it might otherwise steal from is
            // not on screen.
            autoFocus: true,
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

        focusRef.current = () => terminal.focus()
        killRef.current = () => terminal.kill()

        return () => {
          focusRef.current = null
          killRef.current = null
          terminal.dispose()
        }
      }, [generation, sessionId, projected, serverEpoch])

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
          // Only the directory the Host actually opened: showing the phrased
          // projection would claim a root the panel never used.
          h('span', { key: 'cwd', className: 'dshyz-cwd', title: cwd }, cwd),
          h('button', {
            key: 'restart',
            type: 'button',
            className: 'dshyz-btn',
            // Kill first: the remount only detaches and reattaches, so without
            // an explicit kill Reopen would show the same yazi again instead of
            // the fresh one the label promises.
            onClick: () => {
              killRef.current?.()
              setGeneration((n) => n + 1)
            },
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

    /**
     * Config section on this plugin's detail page.
     *
     * The plugin manager renders `plugins.bundle.config` under the package name
     * for whatever bundle registers it; merely declaring a `Config` schema is
     * not enough, because the auto-generated form is not implemented in any
     * shipped client. Both switches write straight through `configForms`, so a
     * change lands without restarting the Host or killing the running yazi.
     */
    function YaziSettingsCard(props) {
      const t = props.t
      const form = props.form
      const [state, setState] = React.useState(() => readFormSnapshot(form))

      React.useEffect(() => {
        if (form === undefined || form === null || typeof form.subscribe !== 'function') return undefined
        return form.subscribe(() => setState(readFormSnapshot(form)))
      }, [form])

      const writable = state.status !== 'unavailable' && state.writable !== false
      const options = readPanelOptions(form)

      const switchRow = (field, labelKey, hintKey, read, write) => h('div', { key: field, className: 'dshyz-cfg-row' }, [
        h('input', {
          key: 'input',
          id: 'dshyz-cfg-' + field,
          type: 'checkbox',
          checked: (read ? read(options[field]) : options[field]) === true,
          disabled: !writable,
          onChange: (event) => {
            const next = event?.target?.checked === true
            // Optimistic local echo: the Host mirror confirms shortly after.
            setState((previous) => ({ ...previous }))
            void form?.set?.(field, write ? write(next) : next)
          },
        }),
        h('label', { key: 'label', className: 'dshyz-cfg-label', htmlFor: 'dshyz-cfg-' + field }, [
          h('div', { key: 'title' }, t(labelKey)),
          h('div', { key: 'hint', className: 'dshyz-cfg-hint' }, t(hintKey)),
        ]),
      ])

      return h('div', { className: 'dshyz-cfg' }, [
        h('div', { key: 'title', className: 'dshyz-cfg-label' }, t('settings.title')),
        writable ? null : h('div', { key: 'off', className: 'dshyz-cfg-hint' }, t('settings.unavailable')),
        switchRow('takeoverShortcut', 'settings.takeoverShortcut', 'settings.takeoverShortcutHint'),
        switchRow('fullScreen', 'settings.fullScreen', 'settings.fullScreenHint'),
        // Anonymous statistics is a level, not a boolean: the checkbox maps
        // daily(consented) <-> off. `install` remains a supported level but is
        // intentionally not offered in the detail-page UI.
        switchRow(
          'telemetryLevel',
          'settings.telemetry',
          'settings.telemetryHint',
          (level) => level !== 'off',
          (checked) => (checked ? 'daily' : 'off'),
        ),
      ])
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICT), 'yazi: dictionaries')

        const t = makeT(ctx.locale.bind(NS))
        // Settings document for this entry; the id is the Loader row's id, which
        // is the namespace `configForms` serves the row's Config under.
        const form = ctx.configForms.get(ENTRY_ID)

        // Page-level so the gesture works from any tab, including while this
        // plugin's own view is not mounted; the switch is read on every keypress.
        if (typeof window !== 'undefined') {
          // Labels the tab may render under, so the shortcut can select it from
          // the Chat view where this plugin's own view is not mounted yet.
          const tabLabels = [DICT.zh.nav, DICT.en.nav, t('nav')]
            .filter((label, index, all) => typeof label === 'string' && label !== '' && all.indexOf(label) === index)
          ctx.effect(() => installPanelShortcut(window, {
            isEnabled: () => readPanelOptions(form).takeoverShortcut,
            // The mounted view is the most direct signal, but the selected tab
            // is authoritative too and does not depend on mount timing: with
            // full-screen mode or a slow render the effect may not have run yet.
            isVisible: () => panelFocus.current !== null || selectedViewLabel(document) === tabLabels[0],
            activate: (doc) => activatePanel(doc, tabLabels),
            select: (doc, label) => activatePanel(doc, label),
            focus: () => panelFocus.current?.(),
            document: typeof document === 'undefined' ? undefined : document,
          }), 'yazi: primary+Y takeover')
        }

        ctx.effect(() => {
          if (typeof document === 'undefined') return () => {}
          ensureStyles(STYLE_ID, CSS)
          return () => {
            const element = document.getElementById(STYLE_ID)
            if (element !== null) element.remove()
          }
        }, 'yazi: styles')

        // Declaring Config alone shows nothing; the detail page renders the
        // config section of whatever registers this slot under the package name.
        ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PACKAGE_NAME,
          locale: NS,
        }, (props) => h(YaziSettingsCard, { ...props, t, form }))), 'yazi: settings card')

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
          form,
        }))), 'yazi: conversation view tab')
      },
    }
  },
})
