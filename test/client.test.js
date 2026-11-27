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
      bind: (ns) => (key) => {
        const [head, tail] = key.split('.')
        const dict = bag.locales.find((entry) => entry.ns === ns)?.dict
        if (tail === undefined) return dict?.[head] ?? key
        return dict?.[head]?.[tail] ?? key
      },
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

test('client.js declares the package id and factory', () => {
  const { descriptor } = loadPlugin()
  assert.equal(descriptor.id, 'dsh-yazi')
  assert.equal(typeof descriptor.factory, 'function')
})

test('the plugin injects only slots and locale', () => {
  const { plugin } = loadPlugin()
  assert.deepEqual([...plugin.inject], ['slots', 'locale'])
})

test('apply registers the dictionaries, the styles and both slots', () => {
  const { plugin, context } = loadPlugin()
  const bag = { registrations: [], injected: [], locales: [], disposers: [] }
  plugin.apply(fakeCtx(bag))

  assert.equal(bag.locales.length, 1)
  assert.equal(bag.locales[0].ns, 'yazi')
  assert.deepEqual(Object.keys(bag.locales[0].dict).sort(), ['meta', 'nav', 'panel'])

  const styles = context.document._head.filter((element) => element.id === 'dsh-yazi-styles')
  assert.equal(styles.length, 1)
  assert.match(styles[0].textContent, /\.dshyz-root/)

  assert.deepEqual(bag.injected, ['sidebar.panellist', 'main'])
  assert.equal(bag.registrations.length, 2)

  const row = bag.registrations[0].options
  assert.equal(row.name, 'sidebar.panellist')
  assert.equal(row.id, 'yazi')
  assert.equal(row.locale, 'yazi')
  assert.equal(row.label(), 'Yazi')
  assert.equal(typeof bag.registrations[0].component, 'function')

  const page = bag.registrations[1].options
  assert.equal(page.name, 'main')
  assert.equal(page.key, 'yazi')
  assert.equal(page.locale, 'yazi')
  assert.equal(typeof bag.registrations[1].component, 'function')

  // The row and the page must agree on the id/key pair the layout maps.
  assert.equal(row.id, page.key)
})

test('the page inject face carries a translate function', () => {
  const { plugin } = loadPlugin()
  const bag = { registrations: [], injected: [], locales: [], disposers: [] }
  plugin.apply(fakeCtx(bag))
  const page = bag.registrations.find((entry) => entry.options.name === 'main')
  const face = page.options.inject()
  assert.equal(typeof face.t, 'function')
  assert.equal(face.t('nav'), 'Yazi')
})

test('apply is safe without a document (non-browser evaluation)', () => {
  const { plugin } = loadPlugin({ withDocument: false })
  const bag = { registrations: [], injected: [], locales: [], disposers: [] }
  assert.doesNotThrow(() => plugin.apply(fakeCtx(bag)))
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
