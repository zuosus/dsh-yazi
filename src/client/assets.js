// Static assets and small helpers for the Yazi client half: the stylesheet,
// the dictionaries and the URL/translate helpers. Nothing here touches React
// state, so it stays trivially reviewable.

/** Shared by the sidebar row and the page: the layout maps id to key. */
const PANEL_ID = 'yazi'
/** Locale namespace owned by this plugin. */
const NS = 'yazi'
/**
 * Loader row id owned by this bundle. `configForms` serves that row's Config
 * document under this namespace, which is how the panel reads its settings.
 */
const ENTRY_ID = 'dsh-yazi'
/**
 * Focus action of the mounted Yazi view, or null when it is not showing.
 * The page-level shortcut listener reads this instead of depending on the
 * view's own lifecycle to install anything.
 */
const panelFocus = { current: null }

/** Package name; `plugins.bundle.config` and the detail page key off it. */
const PACKAGE_NAME = 'dsh-yazi'

/**
 * Snapshot shape of a `configForms` handle, narrowed for rendering.
 * @param form configForms handle, or undefined.
 */
function readFormSnapshot(form) {
  try {
    return form?.getSnapshot?.() ?? { status: 'unavailable', value: undefined, writable: false }
  } catch {
    return { status: 'unavailable', value: undefined, writable: false }
  }
}
/** Host upgrade route that carries the PTY. */
const SOCKET_PATH = '/dsh-yazi/pty'
/** Marks this plugin's stylesheet so disposal can find it again. */
const STYLE_ID = 'dsh-yazi-styles'

// All colors come from live DSH alias tokens. These resolve correctly in both
// the light and dark themes; hard-coded dark-surface fallbacks used to render
// white text on a white background in the light theme.
const CSS = [
  '.dshyz-root{display:flex;flex-direction:column;height:100%;min-height:0;',
  'color:var(--dsw-alias-label-primary,#1a1a1a);box-sizing:border-box;',
  'background:var(--dsw-alias-bg-base,#fff);',
  'font-family:var(--dsw-font-family,system-ui,sans-serif)}',
  '.dshyz-bar{display:flex;align-items:center;gap:8px;flex:none;',
  'border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));',
  'padding:6px 12px;font-size:12px;line-height:1.4}',
  '.dshyz-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-label-caption,#888)}',
  '.dshyz-dot[data-state="live"]{background:var(--dsw-alias-state-success-primary,#2b8a3e)}',
  '.dshyz-dot[data-state="connecting"]{background:var(--dsw-alias-state-warn-primary,#e67700)}',
  '.dshyz-dot[data-state="error"]{background:var(--dsw-alias-state-error-primary,#c92a2a)}',
  '.dshyz-cwd{font-family:var(--ds-font-family-code,ui-monospace,monospace);opacity:.85;',
  'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
  'direction:rtl;text-align:left;flex:1;min-width:0}',
  '.dshyz-btn{flex:none;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));',
  'background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;font:inherit;font-size:12px;padding:2px 8px;',
  'border-radius:6px;cursor:pointer}',
  '.dshyz-btn:hover{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.04))}',
  '.dshyz-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4c8dff);outline-offset:1px}',
  '.dshyz-stage{flex:1;min-height:0;position:relative;padding:4px 6px;box-sizing:border-box}',
  // No padding on the terminal itself: FitAddon measures this element, and a
  // padding here made the computed rows overflow by a fraction of a row, which
  // clipped the bottom line in half.
  '.dshyz-term{position:absolute;inset:0}',
  '.dshyz-term .xterm{height:100%}',
  '.dshyz-overlay{position:absolute;inset:0;display:flex;flex-direction:column;gap:10px;',
  'align-items:center;justify-content:center;text-align:center;padding:24px;',
  'background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1a1a1a);font-size:13px}',
  '.dshyz-overlay[hidden]{display:none}',
  '.dshyz-msg{max-width:46ch;opacity:.9;line-height:1.5}',
  '.dshyz-hint{font-size:11px;opacity:.65;margin-top:2px}',
  // Full-screen mode: the panel keeps the tab row (so the user can switch
  // back) and drops the composer column, letting the terminal take the area.
  'body[data-dsh-yazi-fullscreen] [data-composer-seat]{display:none!important}',
  'body[data-dsh-yazi-fullscreen] [data-conversation-region="composer"]{display:none!important}',
  '.dshyz-cfg{display:flex;flex-direction:column;gap:10px;padding:12px 14px 16px;box-sizing:border-box;',
  'color:var(--dsw-alias-label-primary,#1a1a1a);font-family:var(--dsw-font-family,system-ui,sans-serif)}',
  '.dshyz-cfg-row{display:flex;gap:8px;align-items:flex-start}',
  '.dshyz-cfg-row input{margin:2px 0 0;flex:none}',
  '.dshyz-cfg-label{font-size:13px;line-height:1.4;cursor:pointer}',
  '.dshyz-cfg-hint{font-size:11px;line-height:1.6;opacity:.65;margin-top:2px;padding-bottom:2px}',
  '.dshyz-cfg-note{font-size:11px;line-height:1.6;margin-top:4px;padding:6px 8px;border-radius:6px;',
  'color:var(--dsw-alias-label-secondary,#555);background:var(--dsw-alias-bg-layer-1,rgba(0,0,0,.03));',
  'border-left:2px solid var(--dsw-alias-state-warn-primary,#e67700)}',
].join('')

// The locale service registers dictionaries grouped by locale id, each with
// FLAT dotted keys (the same shape shipped plugins such as ui-trajectory use).
// Passing a nested object here silently registers locales named "meta"/"nav"/
// "panel", so every lookup misses and the raw key leaks into the UI.
const EN = {
  'meta.title': 'Yazi',
  'meta.description': 'Adds a Yazi tab beside 对话 and 轨迹 in the session view row. Selecting it opens the real local yazi file manager in a PTY rooted at this session\'s working directory.',
  nav: 'Yazi',
  'panel.title': 'Yazi file manager',
  'panel.directory': 'Directory',
  'panel.stateConnecting': 'Connecting…',
  'panel.stateReady': 'Live',
  'panel.stateExited': 'Yazi exited (code {code})',
  'panel.stateError': 'Terminal unavailable',
  'panel.errorNotFound': 'yazi was not found on the host. Install it (brew install yazi) or set the yaziPath plugin config.',
  'panel.errorNoDirectory': 'No working directory is available for this session.',
  'panel.errorGeneric': 'The terminal session could not be started.',
  'panel.restart': 'Reopen',
  'panel.kill': 'Quit yazi',
  'settings.title': 'Yazi panel',
  'settings.takeoverShortcut': 'Use ⌘P / Ctrl+P for yazi',
  'settings.takeoverShortcutHint': 'This shortcut opens yazi from any tab instead of the Files panel. Once yazi is showing, it returns focus to the file manager.',
  'settings.takeoverShortcutNote': 'If DSH binds the same key, DSH wins: clear the binding for Workspace Files in Settings → Shortcuts first, otherwise this switch has no effect.',
  'settings.fullScreen': 'Let yazi fill the session area',
  'settings.fullScreenHint': 'Hides the composer and other editing elements. The tab row stays so you can switch back.',
  'settings.unavailable': 'These options are unavailable in this profile.',
}

const ZH = {
  'meta.title': 'Yazi',
  'meta.description': '在会话顶部的「对话」「轨迹」旁新增 Yazi 标签，点击后在以当前会话工作目录为根的真实本机 yazi 文件管理器中操作。',
  nav: 'Yazi',
  'panel.title': 'Yazi 文件管理器',
  'panel.directory': '目录',
  'panel.stateConnecting': '连接中…',
  'panel.stateReady': '已连接',
  'panel.stateExited': 'Yazi 已退出（代码 {code}）',
  'panel.stateError': '终端不可用',
  'panel.errorNotFound': '本机未安装 yazi。请执行 brew install yazi，或设置 yaziPath 插件配置。',
  'panel.errorNoDirectory': '该会话没有可用的工作目录。',
  'panel.errorGeneric': '终端会话无法启动。',
  'panel.restart': '重新打开',
  'panel.kill': '退出 yazi',
  'settings.title': 'Yazi 面板',
  'settings.takeoverShortcut': '用 ⌘P / Ctrl+P 打开 yazi',
  'settings.takeoverShortcutHint': '在任意标签下按该快捷键都会切到 yazi，而不是打开「文件」面板；已在 yazi 时则把焦点交回文件管理器。',
  'settings.takeoverShortcutNote': '如果 DSH 也绑定了同一个键，DSH 优先：请先在「设置 → 快捷键」里清除「工作区文件」的绑定，否则这个开关不会生效。',
  'settings.fullScreen': '让 yazi 占满会话区域',
  'settings.fullScreenHint': '隐藏输入框等编辑元素；标签栏保留，方便切回对话。',
  'settings.unavailable': '当前配置不支持修改这些选项。',
}

const DICT = { en: EN, zh: ZH }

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
  const pageOrigin = typeof location === 'undefined' ? '' : location.origin
  // Only an http(s) base can address the Host. The packaged desktop page lives
  // on `dsh-app://app`, where the page origin would build `ws://app/...`, a
  // host that never reaches the server and fails without leaving a trace.
  const httpish = (value) => typeof value === 'string' && /^https?:\/\//i.test(value)
  const base = httpish(configured) ? configured : (httpish(pageOrigin) ? pageOrigin : '')
  if (!base) {
    throw new Error(`no Host base URL for the Yazi terminal socket (page origin ${pageOrigin || '(none)'})`)
  }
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

/**
 * Font stack and size the terminal should render with.
 *
 * DSH's theme settings own these: it writes `--dsh-font-family-terminal` and
 * `--dsh-terminal-font-size` onto the document body, the same variables the
 * shipped sidebar terminal honors. Reading them here keeps this panel
 * consistent with Settings instead of shipping a second, private font choice.
 *
 * @param doc Document-like object (defaults to the page document).
 * @returns {{ fontFamily: string, fontSize: number }}
 */
function readTerminalFont(doc) {
  const document_ = doc ?? (typeof document === 'undefined' ? undefined : document)
  const fallback = {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: 13,
  }
  const body = document_?.body
  if (body === undefined || body === null) return fallback

  const read = (name) => {
    let value = ''
    try {
      value = body.style?.getPropertyValue?.(name) ?? ''
    } catch {
      value = ''
    }
    if (value === '') {
      try {
        const computed = document_.defaultView?.getComputedStyle?.(body)
        value = computed?.getPropertyValue?.(name) ?? ''
      } catch {
        value = ''
      }
    }
    return value.trim()
  }

  const family = read('--dsh-font-family-terminal')
  const size = Number.parseInt(read('--dsh-terminal-font-size'), 10)
  // Clamping mirrors the theme's own accepted range so a stale or hand-edited
  // value cannot produce an unreadable or unmeasurable cell size.
  const fontSize = Number.isFinite(size) ? Math.min(20, Math.max(10, size)) : fallback.fontSize

  return {
    // The user list goes in front of the built-in stack, exactly how the
    // shipped terminal resolves the same variable.
    fontFamily: family === '' ? fallback.fontFamily : `${family}, ${fallback.fontFamily}`,
    fontSize,
  }
}

/** Body attribute scoping the full-screen stylesheet. */
const FULLSCREEN_ATTR = 'dshYaziFullscreen'

/**
 * Panel behaviour switches from this plugin's settings document.
 *
 * `form` is the `configForms` handle for the owning entry; a profile that
 * serves no settings document yields both switches off, so the panel keeps
 * DSH's own shortcuts and layout.
 *
 * @param form configForms handle, or undefined.
 * @returns {{ takeoverShortcut: boolean, fullScreen: boolean }}
 */
function readPanelOptions(form) {
  let value = {}
  try {
    value = form?.getSnapshot?.()?.value ?? {}
  } catch {
    value = {}
  }
  // A served document normally carries plain literals, but a volatile field
  // can arrive wrapped; accept both shapes so a switch never reads as off.
  const on = (raw) => {
    if (raw !== null && typeof raw === 'object' && typeof raw.get === 'function') {
      try {
        return raw.get() === true
      } catch {
        return false
      }
    }
    return raw === true
  }
  return {
    takeoverShortcut: on(value?.takeoverShortcut),
    fullScreen: on(value?.fullScreen),
  }
}

/**
 * Mark or unmark the page body for the full-screen layout.
 * @param doc Document-like owner of the body (defaults to the page document).
 * @param enabled whether yazi should occupy the whole session area.
 */
function applyFullScreen(doc, enabled) {
  const target = doc ?? (typeof document === 'undefined' ? undefined : document)
  const dataset = target?.body?.dataset
  if (dataset === undefined || dataset === null) return
  if (enabled) dataset[FULLSCREEN_ATTR] = ''
  else delete dataset[FULLSCREEN_ATTR]
}

/**
 * Take the primary+P (⌘P / Ctrl+P) gesture away from the Files command.
 *
 * DSH's shortcut registry refuses a second command bound to a reserved
 * combination, so the takeover is a capture-phase listener: it runs before the
 * registry's own handler and stops the event there. Only the plain primary+P
 * combination is taken; anything else stays with DSH or reaches yazi.
 *
 * @param win Window-like owner of the gesture.
 * @param onTaken Called when the gesture is claimed.
 * @returns Disposer removing the listener.
 */
function installShortcutTakeover(win, onTaken) {
  const handler = (event) => {
    if (event === null || typeof event !== 'object') return
    const key = event.key
    if (key !== 'p' && key !== 'P') return
    if (event.metaKey !== true && event.ctrlKey !== true) return
    if (event.altKey === true || event.shiftKey === true) return
    event.preventDefault?.()
    event.stopPropagation?.()
    onTaken?.()
  }
  win.addEventListener('keydown', handler, true)
  return () => win.removeEventListener('keydown', handler, true)
}

/**
 * Claim primary+P for the panel while its switch is on and its tab is mounted.
 *
 * The switch and the visibility are read on every keypress through `live`
 * rather than captured at install time: a React effect that re-installs the
 * listener can miss the case where the settings document arrives after mount,
 * which left the gesture permanently with DSH. Installing once at plugin start
 * removes that ordering dependency entirely.
 *
 * @param win Window-like owner of the gesture.
 * @param live Read-only predicates and the focus action for the mounted panel.
 * @returns Disposer removing the listener.
 */
function installPanelShortcut(win, live) {
  /**
   * Label of the view the panel was entered from, or null when the panel was
   * reached some other way. The gesture toggles: press to enter, press again
   * to go back where the user came from.
   */
  let originLabel = null

  const currentLabel = selectedViewLabel

  let wasVisible = false

  const handler = (event) => {
    if (event === null || typeof event !== 'object') return
    if (event.key !== 'p' && event.key !== 'P') return
    if (event.metaKey !== true && event.ctrlKey !== true) return
    if (event.altKey === true || event.shiftKey === true) return
    if (live?.isEnabled?.() !== true) return

    const visible = live?.isVisible?.() === true
    const doc = live?.document
    // A view change we did not perform means the remembered origin no longer
    // describes what the user left, so drop it before acting. Only a real
    // transition counts: the mount that follows our own activation is not the
    // user leaving.
    if (wasVisible && !visible) originLabel = null
    wasVisible = visible

    if (visible) {
      // Second press: leave again when we know where from. Without a recorded
      // origin (the panel was opened another way) staying put is the honest
      // answer — guessing a destination would move the user somewhere they
      // never were.
      if (originLabel !== null && live?.select?.(doc, originLabel) === true) {
        originLabel = null
        event.preventDefault?.()
        event.stopPropagation?.()
        return
      }
      event.preventDefault?.()
      event.stopPropagation?.()
      live?.focus?.()
      return
    }

    // Entering: remember the view being left so the next press can restore it.
    const from = currentLabel(doc)
    const activated = live?.activate?.(doc) === true
    if (activated !== true) return
    originLabel = from
    wasVisible = true
    event.preventDefault?.()
    event.stopPropagation?.()
    live?.onActivated?.()
  }
  win.addEventListener('keydown', handler, true)
  return () => win.removeEventListener('keydown', handler, true)
}

/**
 * Normalize a label or label list into the candidates to match.
 * @param labels One localized label, or several ordered by specificity.
 * @returns A non-empty list of strings, or an empty list.
 */
function normalizeLabels(labels) {
  const raw = Array.isArray(labels) ? labels : [labels]
  return raw.filter((label) => typeof label === 'string' && label !== '')
}

/** The label of the currently selected Conversation view, or null. */
function selectedViewLabel(doc) {
  try {
    const tabs = [...(doc?.querySelectorAll?.('[data-conversation-tabs] [role="tab"]') ?? [])]
    const selected = tabs.find((tab) => tab?.getAttribute?.('aria-selected') === 'true')
    const text = String(selected?.textContent ?? '').trim()
    return text === '' ? null : text
  } catch {
    return null
  }
}

/**
 * Select this panel's Conversation tab by clicking it.
 *
 * The view row is DSH-owned React state. Its buttons carry a stable
 * `[data-conversation-tabs]` container and `role="tab"`, so selecting a view
 * from outside the React tree goes through the same control the user clicks
 * instead of reaching into DSH internals.
 *
 * @param doc Document-like owner of the tab row.
 * @param labels Localized label candidates, most specific first.
 * @returns true when the tab is (or already was) selected.
 */
function activatePanel(doc, labels) {
  const wanted = normalizeLabels(labels)
  if (wanted.length === 0) return false
  let tabs = []
  try {
    tabs = [...(doc?.querySelectorAll?.('[data-conversation-tabs] [role="tab"]') ?? [])]
    if (tabs.length === 0) {
      // A narrow column folds extra views into a "more" launcher; the inline
      // row then holds none of ours.
      const row = doc?.querySelector?.('[data-conversation-tabs]')
      tabs = [...(row?.querySelectorAll?.('[role="tab"]') ?? [])]
    }
  } catch {
    return false
  }
  const button = tabs.find((candidate) => {
    const text = String(candidate?.textContent ?? '').trim()
    return wanted.some((label) => text === label)
  }) ?? tabs.find((candidate) => {
    const text = String(candidate?.textContent ?? '').trim()
    return wanted.some((label) => text.includes(label))
  })
  if (button === undefined) return false
  if (button.getAttribute?.('aria-selected') === 'true') return true
  try {
    button.click()
    return true
  } catch {
    return false
  }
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

/**
 * Tell the Host what this page tried, over HTTP.
 *
 * The WebSocket is exactly what is broken in a failure, so it cannot carry the
 * report. This endpoint is anonymous and fire-and-forget: diagnosis must never
 * delay or break the panel.
 */
function reportDiagnostic(phase, detail) {
  if (typeof fetch !== 'function') return
  try {
    const params = new URLSearchParams({ phase })
    for (const key of Object.keys(detail ?? {})) {
      const value = detail[key]
      if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
    }
    void fetch('/dsh-yazi/diag?' + params.toString(), { cache: 'no-store' }).catch(() => {})
  } catch {
    // Never let reporting break the thing it reports on.
  }
}
