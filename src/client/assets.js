// Static assets and small helpers for the Yazi client half: the stylesheet,
// the dictionaries, the duck mark and the URL/translate helpers. Nothing here
// touches React state, so it stays trivially reviewable.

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
  'border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(255,255,255,.1));',
  'padding:6px 12px;font-size:12px;line-height:1.4}',
  '.dshyz-dot{width:6px;height:6px;border-radius:50%;flex:none;background:#8a8a8a}',
  '.dshyz-dot[data-state="live"]{background:#37b24d}',
  '.dshyz-dot[data-state="connecting"]{background:#f59f00}',
  '.dshyz-dot[data-state="error"]{background:#e03131}',
  '.dshyz-cwd{font-family:var(--dsw-font-mono,ui-monospace,monospace);opacity:.85;',
  'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
  'direction:rtl;text-align:left;flex:1;min-width:0}',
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
  const h = props.h
  const size = props.size ? props.size : 18
  const active = Boolean(props.active)
  return h('svg', {
    width: size,
    height: size,
    viewBox: '0 0 64 64',
    role: 'img',
    'aria-label': 'Yazi',
    style: { opacity: active ? 1 : 0.72, display: 'block' },
  }, [
    h('path', {
      key: 'body',
      d: 'M13 45c0-9 8-14 17-14h6c9 0 15 5 15 14 0 6-7 9-21 9s-17-3-17-9z',
      fill: '#E8A33D',
    }),
    h('circle', { key: 'head', cx: 41, cy: 24, r: 10, fill: '#E8A33D' }),
    h('path', { key: 'neck', d: 'M34 24h10v12H34z', fill: '#E8A33D' }),
    h('path', {
      key: 'beak',
      d: 'M49 21h9a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-9z',
      fill: '#C96F2B',
    }),
    h('circle', { key: 'eye', cx: 44, cy: 22, r: 2.3, fill: '#2A2A2E' }),
    h('path', { key: 'tail', d: 'M14 44c-3-2-5-6-5-10 3 1 6 3 8 6z', fill: '#D18C2C' }),
  ])
}

/** Turn a locale bind function into a renderer with {name} substitution. */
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
 * The packaged desktop page is served from `dsh-app://app`, where the page
 * origin cannot address the Host; the shell injects
 * `__DSH_TRANSPORT__.streamBaseUrl` for that case. In the HTTP GUI the global is
 * absent and the page origin is already correct.
 */
function socketUrl(query) {
  const transport = typeof window === 'undefined' ? undefined : window.__DSH_TRANSPORT__
  const configured = transport && transport.streamBaseUrl
  const base = configured || (typeof location === 'undefined' ? '' : location.origin)
  if (!base) throw new Error('no base URL for the Yazi terminal socket')
  const url = new URL(SOCKET_PATH, base)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  for (const key of Object.keys(query)) {
    const value = query[key]
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value))
    }
  }
  return url.toString()
}

/** Inject a stylesheet once, replacing an older copy of the same id. */
function ensureStyles(id, css) {
  if (typeof document === 'undefined') return
  const existing = document.getElementById(id)
  if (existing !== null && existing.textContent === css) return
  if (existing !== null) existing.remove()
  const element = document.createElement('style')
  element.id = id
  element.textContent = css
  document.head.appendChild(element)
}
