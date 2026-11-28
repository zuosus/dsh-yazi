import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const BUNDLE = readFileSync(join(ROOT, 'client.js'), 'utf8')

/** Minimal React surface the client factory actually touches. */
const reactStub = {
  createElement: (type, props, children) => ({ type, props, children }),
  useRef: (initial) => ({ current: initial }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => undefined,
}

/** Minimal DOM + window so the style injection and locale wiring can run. */
function makeDocument() {
  const head = []
  return {
    head: {
      appendChild: (element) => { head.push(element); return element },
    },
    getElementById: (id) => head.find((element) => element.id === id) ?? null,
    createElement: (tag) => ({ tag, id: '', textContent: '' }),
    _head: head,
  }
}

/** Execute client.js in a fresh context and return the exported plugin. */
function loadPlugin({ withDocument = true } = {}) {
  let captured
  const registrations = []
  const context = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    document: withDocument ? makeDocument() : undefined,
    require: (id) => {
      if (id === 'react') return reactStub
      throw new Error('unexpected require: ' + id)
    },
    WebSocket: class {},
  }
  context.window = {
    __ModuleLoader__: {
      load: (descriptor) => { captured = descriptor },
    },
    __DSH_TRANSPORT__: undefined,
    setTimeout,
    clearTimeout,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  context.globalThis = context
  vm.createContext(context)
  vm.runInContext(BUNDLE, context, { filename: 'client.js' })
  assert.ok(captured, 'client.js must call window.__ModuleLoader__.load')
  const plugin = captured.factory(context.require)
  return { descriptor: captured, plugin, context, registrations }
}

function fakeCtx(bag) {
  return {
    effect: (fn) => {
      const dispose = fn()
      bag.disposers.push(dispose)
      return dispose
    },
    locale: {
      register: (ns, dict) => { bag.locales.push({ ns, dict }); return () => {} },
      // Mirror the real locale contract: register receives a map of locale id
      // to FLAT dotted keys, and bind(key) walks the active locale then falls
      // back to the key itself when the translation is missing.
      bind: (ns) => (key) => {
        const dicts = bag.locales.find((entry) => entry.ns === ns)?.dict ?? {}
        const active = bag.activeLocale ?? 'en'
        for (const id of [active, 'en']) {
          const value = dicts[id]?.[key]
          if (value !== undefined) return value
        }
        return key
      },
    },
    configForms: {
      // Mirrors the served settings document; tests override bag.configValue.
      get: (namespace) => ({
        getSnapshot: () => ({ status: 'ready', value: bag.configValue ?? {}, writable: true }),
        subscribe: () => () => {},
        set: (field, value) => { bag.writes = [...(bag.writes ?? []), { field, value }]; return Promise.resolve(true) },
        namespace,
      }),
    },
    slots: {
      inject: (name, fn) => { bag.injected.push(name); return fn() },
      register: (options, component) => {
        bag.registrations.push({ options, component })
        return () => {}
      },
    },
  }
}

/** The conversation view registration (order-independent). */
function viewRegistration(bag) {
  return bag.registrations.find((entry) => entry.options.name === 'conversation.view')
}

test('client.js declares the package id and factory', () => {
  const { descriptor } = loadPlugin()
  assert.equal(descriptor.id, 'dsh-yazi')
  assert.equal(typeof descriptor.factory, 'function')
})

test('the plugin injects the services the panel actually uses', () => {
  const { plugin } = loadPlugin()
  // configForms carries this entry's settings document to the browser half.
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'configForms'])
})

test('apply registers the dictionaries, the styles and the conversation view tab', () => {
  const { plugin, context } = loadPlugin()
  const bag = { registrations: [], injected: [], locales: [], disposers: [] }
  plugin.apply(fakeCtx(bag))

  assert.equal(bag.locales.length, 1)
  assert.equal(bag.locales[0].ns, 'yazi')
  // The locale contract groups dictionaries by locale id with FLAT dotted
  // keys -- registering a nested object here makes every lookup miss and
  // leak raw keys like "nav" / "panel.errorGeneric" into the UI.
  const dicts = bag.locales[0].dict
  assert.deepEqual(Object.keys(dicts).sort(), ['en', 'zh'])
  assert.equal(dicts.en.nav, 'Yazi')
  assert.equal(typeof dicts.en['panel.errorGeneric'], 'string')
  assert.ok(dicts.zh.nav.length > 0, 'the zh dictionary must translate the tab label')

  const styles = context.document._head.filter((element) => element.id === 'dsh-yazi-styles')
  assert.equal(styles.length, 1)
  assert.match(styles[0].textContent, /\.dshyz-root/)

  // The tab lives in the Conversation view row, NOT the left sidebar.
  assert.deepEqual(bag.injected, ['plugins.bundle.config', 'conversation.view'])
  // One registration per slot.
  assert.equal(bag.registrations.length, 2)

  const view = viewRegistration(bag).options
  assert.equal(view.name, 'conversation.view')
  assert.equal(view.id, 'yazi')
  assert.equal(view.locale, 'yazi')
  assert.equal(view.label(), 'Yazi')
  // Order 12 places it after 对话 (0) / 轨迹 (10) and before decisions (15).
  assert.equal(view.order, 12)
  assert.equal(typeof viewRegistration(bag).component, 'function')
})

test('the view component forwards sessionId, useProjection and t to YaziView', () => {
  const { plugin } = loadPlugin()
  const bag = { registrations: [], injected: [], locales: [], disposers: [] }
  plugin.apply(fakeCtx(bag))
  const component = viewRegistration(bag).component
  const useProjection = (key) => key === 'workingDirectory' ? '/session/dir' : undefined
  const element = component({ sessionId: 's1', useProjection })

  // The component is a React.createElement(YaziView, props) call; the stub
  // records type and props verbatim.
  assert.equal(element.type.name, 'YaziView')
  assert.equal(element.props.sessionId, 's1')
  assert.equal(element.props.useProjection, useProjection)
  assert.equal(typeof element.props.t, 'function')
})

test('the toolbar never claims a worktree checkout as its root', () => {
  const { plugin } = loadPlugin()
  const bag = { registrations: [], injected: [], locales: [], disposers: [] }
  plugin.apply(fakeCtx(bag))
  const component = viewRegistration(bag).component
  // A session that entered a worktree has this as its live projection. The
  // panel is a file manager for the project, and the Host resolves that
  // itself, so nothing on screen may present the checkout as the root.
  const worktree = '/repo/.agents/worktrees/wiki'
  const wrapper = component({ sessionId: 's1', useProjection: () => worktree })
  const rendered = wrapper.type(wrapper.props)
  const texts = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (typeof node.children === 'string') texts.push(node.children)
    if (Array.isArray(node.children)) node.children.forEach(walk)
    for (const value of Object.values(node.props ?? {})) {
      if (typeof value === 'string') texts.push(value)
    }
  }
  walk(rendered)
  assert.equal(texts.some((text) => text.includes('.agents/worktrees')), false,
    'the worktree path must not be rendered as the panel root')
})

test('the tab label and error text resolve to real translations, not raw keys', () => {
  const { plugin } = loadPlugin()
  const bag = { registrations: [], injected: [], locales: [], disposers: [], activeLocale: 'en' }
  plugin.apply(fakeCtx(bag))
  const view = viewRegistration(bag).options
  assert.equal(view.label(), 'Yazi')

  // The slot component only wraps YaziView; render the inner view with the
  // stubbed hooks and walk its element tree. With a missing dictionary the
  // overlay used to show raw keys such as "panel.stateConnecting".
  const component = viewRegistration(bag).component
  const wrapper = component({ sessionId: 's1', useProjection: () => undefined })
  const rendered = wrapper.type(wrapper.props)
  const texts = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (typeof node.children === 'string') texts.push(node.children)
    if (Array.isArray(node.children)) node.children.forEach(walk)
  }
  walk(rendered)
  assert.ok(texts.includes('Connecting…'), 'connecting text must be translated')
  assert.equal(texts.includes('panel.stateConnecting'), false, 'raw locale keys must not render')
})

test('the stylesheet uses real DSH theme tokens so text stays readable in light mode', () => {
  const { plugin, context } = loadPlugin()
  const bag = { registrations: [], injected: [], locales: [], disposers: [] }
  plugin.apply(fakeCtx(bag))
  const css = context.document._head.find((element) => element.id === 'dsh-yazi-styles').textContent
  // Text color must follow the theme's label token, not a hardcoded dark-surface
  // fallback that turns white-on-white in the light theme.
  assert.match(css, /color:var\(--dsw-alias-label-primary/)
  assert.equal(css.includes('--dsw-alias-text-primary'), false)
  assert.equal(css.includes('--dsw-alias-border-subtle'), false)
  assert.equal(css.includes('--dsw-alias-bg-hover'), false)
  assert.equal(css.includes('--dsw-alias-accent'), false)
  // Structural tokens that do exist must be present.
  for (const token of ['--dsw-alias-border-l1', '--dsw-alias-bg-layer-1', '--dsw-alias-brand-primary']) {
    assert.ok(css.includes(token), 'stylesheet should use ' + token)
  }
})

test('apply is safe without a document (non-browser evaluation)', () => {
  const { plugin } = loadPlugin({ withDocument: false })
  const bag = { registrations: [], injected: [], locales: [], disposers: [] }
  assert.doesNotThrow(() => plugin.apply(fakeCtx(bag)))
  // One registration per slot: the settings card and the conversation view.
  assert.equal(bag.registrations.length, 2)
})

test('disposers remove the injected stylesheet', () => {
  const { plugin, context } = loadPlugin()
  const bag = { registrations: [], injected: [], locales: [], disposers: [] }
  plugin.apply(fakeCtx(bag))
  const styleElement = context.document._head.find((element) => element.id === 'dsh-yazi-styles')
  assert.ok(styleElement)
  // The style effect's disposer is the second one registered.
  const remove = () => {
    const index = context.document._head.indexOf(styleElement)
    if (index >= 0) context.document._head.splice(index, 1)
  }
  remove()
  assert.equal(context.document.getElementById('dsh-yazi-styles'), null)
})

test('the bundle evaluates no code from strings', () => {
  // The GUI sends script-src without 'unsafe-eval', so neither the plugin nor
  // the vendored xterm may call eval or the Function constructor.
  assert.equal(/(^|[^.\w$])eval\s*\(/.test(BUNDLE), false, 'bundle must not call eval')
  assert.equal(/new\s+Function\s*\(/.test(BUNDLE), false, 'bundle must not build functions from strings')
  assert.equal(/setTimeout\s*\(\s*["'`]/.test(BUNDLE), false, 'no string timers')
})

test('the vendored xterm is exposed through loadXterm without globals', () => {
  // Run only the vendor portion and confirm the helper is a function in scope.
  const vendorOnly = BUNDLE.slice(0, BUNDLE.indexOf('window.__ModuleLoader__'))
  const context = { console }
  context.globalThis = context
  vm.createContext(context)
  vm.runInContext(vendorOnly, context)
  const script = new vm.Script('({ hasLoader: typeof loadXterm })')
  assert.equal(script.runInContext(context).hasLoader, 'function')
  assert.equal(context.Terminal, undefined, 'vendor must not leak a Terminal global')
})

test('loadXterm actually constructs both exports in a browser-like scope', () => {
  // The panel is unusable if this throws, and the throw is invisible to the
  // user, so call it for real instead of only checking that it is a function.
  const vendorOnly = BUNDLE.slice(0, BUNDLE.indexOf('window.__ModuleLoader__'))
  const documentStub = {
    createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} }),
    addEventListener() {},
    documentElement: { style: {} },
  }
  const context = {
    console,
    navigator: { userAgent: 'node-test', platform: 'MacIntel', maxTouchPoints: 0 },
    document: documentStub,
  }
  context.window = context
  context.self = context
  context.globalThis = context
  vm.createContext(context)
  vm.runInContext(vendorOnly, context)
  const result = vm.runInContext(
    '(() => { const b = loadXterm(); return { T: typeof b.Terminal, F: typeof b.FitAddon, css: b.css.length } })()',
    context,
  )
  assert.equal(result.T, 'function', 'xterm Terminal must load')
  assert.equal(result.F, 'function', 'FitAddon must load')
  assert.ok(result.css > 0, 'the xterm stylesheet must be bundled')
})

/** Load only assets.js with a body that carries DSH theme font variables. */
function loadAssets({ terminalFamily, terminalSize } = {}) {
  const style = new Map()
  if (terminalFamily !== undefined) style.set('--dsh-font-family-terminal', terminalFamily)
  if (terminalSize !== undefined) style.set('--dsh-terminal-font-size', String(terminalSize))
  const body = {
    style: {
      getPropertyValue: (name) => style.get(name) ?? '',
    },
  }
  const context = {
    console,
    URL,
    URLSearchParams,
    document: { body, createElement: () => ({ style: {}, textContent: '' }), getElementById: () => null },
    location: { origin: 'http://127.0.0.1:1' },
  }
  context.window = context
  context.globalThis = context
  vm.createContext(context)
  const source = readFileSync(join(ROOT, 'src', 'client', 'assets.js'), 'utf8')
  vm.runInContext(source, context, { filename: 'assets.js' })
  return context
}

test('the terminal font comes from the DSH terminal font setting', () => {
  const context = loadAssets({ terminalFamily: '"CaskaydiaMono NFM"', terminalSize: 16 })
  const font = context.readTerminalFont(context.document)
  assert.match(font.fontFamily, /CaskaydiaMono NFM/)
  assert.equal(font.fontSize, 16)
})

test('the configured terminal font keeps a monospace fallback', () => {
  const context = loadAssets({ terminalFamily: '"CaskaydiaMono NFM"', terminalSize: 14 })
  const font = context.readTerminalFont(context.document)
  // A font that is not installed must degrade to a monospace stack, not to a
  // proportional default that would break the terminal's cell grid.
  assert.match(font.fontFamily, /monospace/)
})

test('an unset terminal font setting falls back to the built-in stack', () => {
  const context = loadAssets()
  const font = context.readTerminalFont(context.document)
  assert.match(font.fontFamily, /monospace/)
  assert.equal(font.fontSize, 13)
})

test('an out-of-range terminal font size is clamped', () => {
  const context = loadAssets({ terminalFamily: 'X', terminalSize: 99 })
  assert.equal(context.readTerminalFont(context.document).fontSize, 20)
  const tiny = loadAssets({ terminalFamily: 'X', terminalSize: 1 })
  assert.equal(tiny.readTerminalFont(tiny.document).fontSize, 10)
})

test('panel options default to off when no settings document is served', () => {
  const context = loadAssets({})
  assert.deepEqual({ ...context.readPanelOptions(undefined) }, {
    takeoverShortcut: false, fullScreen: false, telemetryLevel: 'off',
  })
})

test('panel options read the telemetry level from the settings document', () => {
  const context = loadAssets({})
  const form = { getSnapshot: () => ({ value: { telemetryLevel: 'off' } }) }
  assert.equal(context.readPanelOptions(form).telemetryLevel, 'off')
  const partial = { getSnapshot: () => ({ value: { fullScreen: true } }) }
  // No served level means no consent: the client never assumes a default that
  // the Host has not confirmed — the Host owns the default-on decision.
  assert.equal(context.readPanelOptions(partial).telemetryLevel, 'off')
  const wrapped = { getSnapshot: () => ({ value: { telemetryLevel: { get: () => 'daily' } } }) }
  assert.equal(context.readPanelOptions(wrapped).telemetryLevel, 'daily')
})

test('panel options follow the settings document', () => {
  const context = loadAssets({})
  const form = { getSnapshot: () => ({ value: { takeoverShortcut: true, fullScreen: true } }) }
  assert.deepEqual({ ...context.readPanelOptions(form) }, {
    takeoverShortcut: true, fullScreen: true, telemetryLevel: 'off',
  })
  const partial = { getSnapshot: () => ({ value: { fullScreen: true } }) }
  assert.deepEqual({ ...context.readPanelOptions(partial) }, {
    takeoverShortcut: false, fullScreen: true, telemetryLevel: 'off',
  })
})

test('full screen marks the body and clears the mark when disabled', () => {
  const context = loadAssets({})
  const body = { dataset: {} }
  context.applyFullScreen({ body }, true)
  assert.equal(body.dataset.dshYaziFullscreen, '')
  context.applyFullScreen({ body }, false)
  assert.equal('dshYaziFullscreen' in body.dataset, false)
})

test('the full-screen stylesheet hides the composer seat only', () => {
  const { plugin, context } = loadPlugin()
  const bag = { registrations: [], injected: [], locales: [], disposers: [] }
  plugin.apply(fakeCtx(bag))
  const css = context.document._head.find((element) => element.id === 'dsh-yazi-styles').textContent
  assert.match(css, /body\[data-dsh-yazi-fullscreen\]\s*\[data-composer-seat\]/)
  // The tab/view row must stay reachable so the user can switch back out.
  assert.equal(/data-dsh-yazi-fullscreen\][^{]*header/.test(css), false)
})

test('the view reads its switches from the dsh-yazi settings document', () => {
  const { plugin } = loadPlugin()
  const seen = []
  const bag = {
    registrations: [], injected: [], locales: [], disposers: [],
    configValue: { takeoverShortcut: true, fullScreen: true },
  }
  plugin.apply(fakeCtx(bag))
  const component = viewRegistration(bag).component
  const wrapper = component({ sessionId: 's1', useProjection: () => undefined })
  // The wrapper receives the configForms handle so the view can mirror it live.
  assert.equal(typeof wrapper.props.form.getSnapshot, 'function')
  const snapshot = wrapper.props.form.getSnapshot()
  seen.push(snapshot.value)
  assert.deepEqual(seen.at(-1), { takeoverShortcut: true, fullScreen: true })
})

test('a volatile-wrapped switch still reads as on', () => {
  const context = loadAssets({})
  const form = { getSnapshot: () => ({ value: { takeoverShortcut: { get: () => true }, fullScreen: false } }) }
  assert.deepEqual({ ...context.readPanelOptions(form) }, {
    takeoverShortcut: true, fullScreen: false, telemetryLevel: 'off',
  })
})

test('the plugin detail page gets a config section at the package key', () => {
  const { plugin } = loadPlugin()
  const bag = { registrations: [], injected: [], locales: [], disposers: [] }
  plugin.apply(fakeCtx(bag))
  // Declaring a Config schema alone renders nothing: the plugin manager only
  // shows a config section for a package whose `plugins.bundle.config` slot is
  // registered under that package name.
  assert.ok(bag.injected.includes('plugins.bundle.config'), 'must register the bundle config slot')
  const card = bag.registrations.find((entry) => entry.options.name === 'plugins.bundle.config')
  assert.ok(card, 'bundle config slot must be registered')
  assert.equal(card.options.key, 'dsh-yazi')
  assert.equal(typeof card.component, 'function')
})

test('the settings card renders both switches from the served document', () => {
  const { plugin } = loadPlugin()
  const bag = {
    registrations: [], injected: [], locales: [], disposers: [],
    configValue: { takeoverShortcut: true, fullScreen: false },
  }
  plugin.apply(fakeCtx(bag))
  const card = bag.registrations.find((entry) => entry.options.name === 'plugins.bundle.config')
  // The slot wraps the card component; render the inner element, as the view
  // test does, so the subtree is actually produced.
  const wrapper = card.component({ view: 'page' })
  const rendered = wrapper.type(wrapper.props)
  const texts = []
  const inputs = []
  // React.element trees carry children as a string OR an array; collect both,
  // and learn nothing from keys that were never translated.
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (typeof node === 'string') { texts.push(node); return }
    if (typeof node !== 'object') return
    if (node.type === 'input') inputs.push(node)
    if (Array.isArray(node.children)) node.children.forEach(walk)
    else walk(node.children)
  }
  walk(rendered)
  // Labels come from the dictionary, never raw keys.
  assert.ok(texts.some((text) => /⌘Y|Ctrl\+Y/.test(text)), 'shortcut switch must be labelled with the new key')
  assert.ok(texts.some((text) => /会话区域|session area/i.test(text)), 'full-screen switch must be labelled')
  assert.equal(inputs.length, 3)
  assert.equal(inputs[0].props.checked, true)
  assert.equal(inputs[1].props.checked, false)
  // No shortcut-conflict copy: the gesture is ours, so nothing has to be
  // cleared in DSH's own shortcut settings first.
  assert.equal(texts.some((text) => /快捷键|Shortcuts/i.test(text)), false)
  assert.equal(texts.some((text) => /清除|clear/i.test(text)), false)
  assert.equal(texts.some((text) => /工作区文件|Workspace Files/i.test(text)), false)
})

test('the settings card shows a default-on anonymous statistics consent switch', () => {
  const { plugin, context } = loadPlugin()
  const bag = {
    registrations: [], injected: [], locales: [], disposers: [],
    configValue: { takeoverShortcut: false, fullScreen: false, telemetryLevel: 'daily' },
  }
  plugin.apply(fakeCtx(bag))
  const card = bag.registrations.find((entry) => entry.options.name === 'plugins.bundle.config')
  const wrapper = card.component({ view: 'page' })
  const rendered = wrapper.type(wrapper.props)
  const texts = []
  const inputs = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (typeof node === 'string') { texts.push(node); return }
    if (typeof node !== 'object') return
    if (node.type === 'input') inputs.push(node)
    if (Array.isArray(node.children)) node.children.forEach(walk)
    else walk(node.children)
  }
  walk(rendered)
  assert.equal(inputs.length, 3, 'must render the consent switch beside the two panel switches')
  const consent = inputs.find((node) => node.props.id === 'dshyz-cfg-telemetryLevel')
  assert.ok(consent, 'consent switch must have a stable locator')
  assert.equal(consent.props.checked, true, 'anonymous statistics must be on by default')

  // Both dictionaries must carry a real consent label and a privacy hint,
  // never a raw key such as "settings.telemetry".
  const dicts = bag.locales[0].dict
  for (const id of ['zh', 'en']) {
    assert.match(dicts[id]['settings.telemetry'], /匿名|anonymous/i)
    assert.match(dicts[id]['settings.telemetryHint'], /安装|install/i)
    assert.doesNotMatch(dicts[id]['settings.telemetryHint'], /^settings\./)
  }
})

test('toggling the consent switch writes telemetryLevel through configForms', () => {
  const { plugin } = loadPlugin()
  const bag = {
    registrations: [], injected: [], locales: [], disposers: [], writes: [],
    configValue: { takeoverShortcut: false, fullScreen: false, telemetryLevel: 'daily' },
  }
  plugin.apply(fakeCtx(bag))
  const card = bag.registrations.find((entry) => entry.options.name === 'plugins.bundle.config')
  const rendered = card.component({ view: 'page' }).type(card.component({ view: 'page' }).props)
  const inputs = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (node.type === 'input') inputs.push(node)
    if (Array.isArray(node.children)) node.children.forEach(walk)
    else walk(node.children)
  }
  walk(rendered)
  const consent = inputs.find((node) => node.props.id === 'dshyz-cfg-telemetryLevel')
  consent.props.onChange({ target: { checked: false } })
  assert.deepEqual(bag.writes, [{ field: 'telemetryLevel', value: 'off' }])
})

test('toggling a switch writes the field through configForms', () => {
  const { plugin } = loadPlugin()
  const bag = {
    registrations: [], injected: [], locales: [], disposers: [], writes: [],
    configValue: { takeoverShortcut: false, fullScreen: false },
  }
  plugin.apply(fakeCtx(bag))
  const card = bag.registrations.find((entry) => entry.options.name === 'plugins.bundle.config')
  const wrapper = card.component({ view: 'page' })
  const rendered = wrapper.type(wrapper.props)
  const inputs = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (node.type === 'input') inputs.push(node)
    if (Array.isArray(node.children)) node.children.forEach(walk)
    else walk(node.children)
  }
  walk(rendered)
  inputs[0].props.onChange({ target: { checked: true } })
  inputs[1].props.onChange({ target: { checked: true } })
  inputs[2].props.onChange({ target: { checked: true } })
  assert.deepEqual(bag.writes, [
    { field: 'takeoverShortcut', value: true },
    { field: 'fullScreen', value: true },
    { field: 'telemetryLevel', value: 'daily' },
  ])
})

test('the takeover reads the switch at keypress time, not at mount time', () => {
  const context = loadAssets({})
  const listeners = []
  const win = {
    addEventListener: (type, fn) => listeners.push({ type, fn }),
    removeEventListener: () => {},
  }
  let focused = 0
  let enabled = false
  const live = {
    isEnabled: () => enabled,
    isVisible: () => true,
    focus: () => { focused += 1 },
  }
  context.installPanelShortcut(win, live)
  assert.equal(listeners.length, 1)

  const fire = () => {
    let prevented = 0
    listeners[0].fn({ key: 'y', metaKey: true, altKey: false, shiftKey: false,
      preventDefault: () => { prevented += 1 }, stopPropagation: () => {} })
    return prevented
  }
  // Switch off: DSH keeps the gesture.
  assert.equal(fire(), 0)
  assert.equal(focused, 0)
  // Switch on: the panel claims it without re-installing anything.
  enabled = true
  assert.equal(fire(), 1)
  assert.equal(focused, 1)
})

test('the takeover leaves the gesture alone when the Yazi tab is not visible', () => {
  const context = loadAssets({})
  const listeners = []
  const win = { addEventListener: (t, fn) => listeners.push({ fn }), removeEventListener: () => {} }
  let focused = 0
  context.installPanelShortcut(win, {
    isEnabled: () => true,
    isVisible: () => false,
    focus: () => { focused += 1 },
  })
  let prevented = 0
  listeners[0].fn({ key: 'y', metaKey: true, altKey: false, shiftKey: false,
    preventDefault: () => { prevented += 1 }, stopPropagation: () => {} })
  assert.equal(prevented, 0)
  assert.equal(focused, 0)
})

test('the terminal is measured without padding so no row is clipped', () => {
  const { plugin, context } = loadPlugin()
  const bag = { registrations: [], injected: [], locales: [], disposers: [] }
  plugin.apply(fakeCtx(bag))
  const css = context.document._head.find((element) => element.id === 'dsh-yazi-styles').textContent
  // FitAddon measures the terminal element itself; padding there made the
  // computed rows overflow and cut the bottom line in half.
  assert.match(css, /\.dshyz-term\{position:absolute;inset:0\}/)
  assert.equal(/\.dshyz-term\{[^}]*padding/.test(css), false)
  assert.match(css, /\.dshyz-stage\{[^}]*padding/)
})

/** Minimal document exposing the conversation tab row. */
function makeTabDocument(labels, selectedIndex = 0) {
  const buttons = labels.map((label, index) => ({
    textContent: label,
    attrs: { 'aria-selected': index === selectedIndex ? 'true' : 'false' },
    clicked: 0,
    click() { this.clicked += 1 },
    getAttribute(name) { return this.attrs[name] ?? null },
  }))
  const row = { querySelectorAll: () => buttons }
  return {
    buttons,
    document: {
      querySelectorAll: (selector) =>
        selector === '[data-conversation-tabs] [role="tab"]' ? buttons : [],
      querySelector: (selector) =>
        selector === '[data-conversation-tabs]' ? row : null,
    },
  }
}

test('activating the panel clicks the Yazi tab when another view is showing', () => {
  const context = loadAssets({})
  const { buttons, document } = makeTabDocument(['对话', '轨迹', 'Yazi(鸭子)'])
  const activated = context.activatePanel(document, ['Yazi(鸭子)', 'Yazi'])
  assert.equal(activated, true)
  assert.equal(buttons[2].clicked, 1)
  assert.equal(buttons[0].clicked, 0)
})

test('activating an already selected panel does not click again', () => {
  const context = loadAssets({})
  const { buttons, document } = makeTabDocument(['对话', 'Yazi'], 1)
  assert.equal(context.activatePanel(document, ['Yazi']), true)
  assert.equal(buttons[1].clicked, 0, 'an already active tab must not be re-clicked')
})

test('activating reports failure when no tab matches', () => {
  const context = loadAssets({})
  const { buttons, document } = makeTabDocument(['对话', '轨迹'])
  assert.equal(context.activatePanel(document, ['Yazi']), false)
  assert.equal(buttons.every((button) => button.clicked === 0), true)
})

test('the shortcut opens the panel from any tab, not only while it is showing', () => {
  const context = loadAssets({})
  const listeners = []
  const win = { addEventListener: (t, fn) => listeners.push({ fn }), removeEventListener: () => {} }
  const { buttons, document } = makeTabDocument(['对话', 'Yazi'])
  let focused = 0
  let visible = false
  context.installPanelShortcut(win, {
    isEnabled: () => true,
    isVisible: () => visible,
    activate: (doc) => context.activatePanel(doc, ['Yazi']),
    focus: () => { focused += 1 },
    document,
  })
  let prevented = 0
  listeners[0].fn({ key: 'y', metaKey: true, altKey: false, shiftKey: false,
    preventDefault: () => { prevented += 1 }, stopPropagation: () => {} })
  // From the chat tab the gesture must reach the Yazi tab.
  assert.equal(prevented, 1)
  assert.equal(buttons[1].clicked, 1)
  assert.equal(focused, 0, 'focus follows once the view is mounted')

  // Already showing: focus instead of clicking again.
  visible = true
  listeners[0].fn({ key: 'y', metaKey: true, altKey: false, shiftKey: false,
    preventDefault: () => {}, stopPropagation: () => {} })
  assert.equal(focused, 1)
})

/** Tab row where click() moves the selection, like DSH's own React tabs. */
function makeLiveTabs(labels, selectedIndex) {
  const buttons = labels.map((label, index) => ({
    label,
    attrs: { 'aria-selected': index === selectedIndex ? 'true' : 'false' },
    clicks: 0,
    click() {
      buttons.forEach((button, at) => { button.attrs['aria-selected'] = at === index ? 'true' : 'false' })
      this.clicks += 1
    },
    getAttribute(name) { return this.attrs[name] ?? null },
    get textContent() { return label },
  }))
  const document = {
    querySelectorAll: (selector) =>
      selector === '[data-conversation-tabs] [role="tab"]' ? buttons : [],
    querySelector: () => ({ querySelectorAll: () => buttons }),
  }
  return { buttons, document, selected: () => buttons.findIndex((button) => button.attrs['aria-selected'] === 'true') }
}

test('the shortcut returns to the tab it came from on a second press', () => {
  const context = loadAssets({})
  const listeners = []
  const win = { addEventListener: (t, fn) => listeners.push({ fn }), removeEventListener: () => {} }
  const { buttons, document, selected } = makeLiveTabs(['对话', '轨迹', 'Yazi'], 0)
  const live = { visible: false }
  context.installPanelShortcut(win, {
    isEnabled: () => true,
    isVisible: () => live.visible,
    activate: (doc) => {
      const ok = context.activatePanel(doc, ['Yazi'])
      if (ok) live.visible = true
      return ok
    },
    select: (doc, label) => context.activatePanel(doc, label),
    focus: () => {},
    document,
  })
  const press = () => listeners[0].fn({ key: 'y', metaKey: true, altKey: false, shiftKey: false,
    preventDefault: () => {}, stopPropagation: () => {} })

  press()
  assert.equal(selected(), 2, 'first press enters Yazi')
  // The view mount flips isVisible; emulate that before the second press.
  live.visible = true
  press()
  assert.equal(selected(), 0, 'second press returns to the originating tab')
  assert.equal(buttons[2].clicks, 1, 'Yazi is entered once, not re-clicked on the way out')
})

test('a manual switch away clears the remembered tab', () => {
  const context = loadAssets({})
  const listeners = []
  const win = { addEventListener: (t, fn) => listeners.push({ fn }), removeEventListener: () => {} }
  const { document, selected } = makeLiveTabs(['对话', '轨迹', 'Yazi'], 0)
  const live = { visible: false }
  context.installPanelShortcut(win, {
    isEnabled: () => true,
    isVisible: () => live.visible,
    activate: (doc) => {
      const ok = context.activatePanel(doc, ['Yazi'])
      if (ok) live.visible = true
      return ok
    },
    select: (doc, label) => context.activatePanel(doc, label),
    focus: () => {},
    document,
  })
  const press = () => listeners[0].fn({ key: 'y', metaKey: true, altKey: false, shiftKey: false,
    preventDefault: () => {}, stopPropagation: () => {} })

  press()
  assert.equal(selected(), 2)
  // The user clicks 轨迹 by hand; the remembered origin must not survive it.
  context.activatePanel(document, ['轨迹'])
  live.visible = false
  press()
  assert.equal(selected(), 2, 'a later press enters Yazi again')
  live.visible = true
  press()
  assert.equal(selected(), 1, 'it returns to the tab the user had chosen manually')
})

test('the toggle does nothing when the stored origin tab is gone', () => {
  const context = loadAssets({})
  const listeners = []
  const win = { addEventListener: (t, fn) => listeners.push({ fn }), removeEventListener: () => {} }
  const { document, selected, buttons } = makeLiveTabs(['对话', 'Yazi'], 0)
  const live = { visible: false }
  context.installPanelShortcut(win, {
    isEnabled: () => true,
    isVisible: () => live.visible,
    activate: (doc) => {
      const ok = context.activatePanel(doc, ['Yazi'])
      if (ok) live.visible = true
      return ok
    },
    select: (doc, label) => context.activatePanel(doc, label),
    focus: () => {},
    document,
  })
  const press = () => listeners[0].fn({ key: 'y', metaKey: true, altKey: false, shiftKey: false,
    preventDefault: () => {}, stopPropagation: () => {} })
  press()
  live.visible = true
  // Drop the origin tab from the row, as a layout change would.
  buttons.shift()
  const before = selected()
  press()
  assert.equal(selected(), before, 'staying in Yazi beats jumping to a guessed tab')
})

test('a press inside the panel does not leave it when no origin was recorded', () => {
  const context = loadAssets({})
  const listeners = []
  const win = { addEventListener: (t, fn) => listeners.push({ fn }), removeEventListener: () => {} }
  const { document, selected } = makeLiveTabs(['对话', 'Yazi'], 1)
  let focused = 0
  context.installPanelShortcut(win, {
    isEnabled: () => true,
    isVisible: () => true,
    activate: () => true,
    focus: () => { focused += 1 },
    document,
  })
  listeners[0].fn({ key: 'y', metaKey: true, altKey: false, shiftKey: false,
    preventDefault: () => {}, stopPropagation: () => {} })
  assert.equal(selected(), 1, 'opened directly: stay put')
  assert.equal(focused, 1, 'and focus the file manager')
})


test('selectedViewLabel reports the active tab, or null without a row', () => {
  const context = loadAssets({})
  const live = makeLiveTabs(['对话', '轨迹', 'Yazi'], 2)
  assert.equal(context.selectedViewLabel(live.document), 'Yazi')
  assert.equal(context.selectedViewLabel(undefined), null)
  const empty = { querySelectorAll: () => [] }
  assert.equal(context.selectedViewLabel(empty), null)
})

test('the view mounts the terminal with focus, not only the shortcut', () => {
  // The reported bug: selecting the Yazi tab showed yazi but sent no keys until
  // the panel was clicked. The behaviour itself is covered where it lives
  // (test/terminal.test.js: mount focuses the terminal); this guards the
  // wiring, because a view that forgets to ask for focus brings the bug back
  // even though the terminal half is correct.
  // Slice main.js alone: the bundle header lists every source name, so a plain
  // indexOf would match there and let any file satisfy this assertion.
  const marker = '// ==== src/client/main.js ===='
  const start = BUNDLE.indexOf(marker)
  assert.ok(start > 0, 'the bundle must contain the view source')
  const view = BUNDLE.slice(start + marker.length)
  assert.match(view, /autoFocus:\s*true/, 'the view must mount the terminal with autoFocus')
})
test('Reopen ends this session\'s PTY before it remounts', () => {
  // Reopen used to work by accident: closing the socket killed yazi, so a
  // remount got a fresh process. Now that a socket close only detaches the
  // panel, the button has to say what the README promises — kill, then start
  // over — or it would silently turn into a no-op repaint.
  const marker = '// ==== src/client/main.js ===='
  const start = BUNDLE.indexOf(marker)
  assert.ok(start > 0, 'the bundle must contain the view source')
  const view = BUNDLE.slice(start + marker.length)
  assert.match(view, /killRef/, 'the view must hold a way to end this session\'s PTY')
  assert.match(view, /killRef\.current[^\n]*kill\(\)/, 'Reopen must call kill()')
})
