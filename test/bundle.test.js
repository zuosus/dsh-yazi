// Bundle-level checks: the Host serves client.js as a classic script and
// concatenates several plugins' bundles into one such script, so nothing this
// file declares may land in page scope. Only the loader registration is global.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const BUNDLE = readFileSync(join(ROOT, 'client.js'), 'utf8')

/** Top-level declarations: the IIFE must keep every one of them off the page. */
const DECLARED = [...BUNDLE.matchAll(/^(?:const|let|var|class|function|async function)\s+([A-Za-z_$][\w$]*)/gm)].map((match) => match[1])

const reactStub = {
  createElement: () => ({}),
  useRef: () => ({ current: null }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => undefined,
}

function makeContext() {
  const context = {
    console,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    document: {
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({ style: {}, textContent: '', setAttribute() {} }),
      body: { style: { getPropertyValue: () => '' } },
    },
    require: (id) => {
      if (id === 'react') return reactStub
      throw new Error('unexpected require: ' + id)
    },
    WebSocket: class {},
  }
  context.window = {
    __ModuleLoader__: {
      load: (descriptor) => { context.descriptor = descriptor },
    },
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  }
  context.globalThis = context
  vm.createContext(context)
  return context
}

test('the bundle leaves every helper in its own scope, not the page', () => {
  const context = makeContext()
  vm.runInContext(BUNDLE, context, { filename: 'client.js' })

  assert.ok(DECLARED.length >= 30, `expected the concatenated helpers to be visible to the scan, found ${DECLARED.length}`)
  assert.ok(DECLARED.includes('loadXterm'))
  assert.ok(DECLARED.includes('NS'))
  const leaked = DECLARED.filter((name) => vm.runInContext(`typeof ${name}`, context) !== 'undefined')
  assert.deepEqual(leaked, [], 'these names escaped the IIFE and would collide with another plugin')
  assert.equal(context.Terminal, undefined, 'the vendored xterm must not define Terminal on the page')
})

test('the wrapped bundle still registers the plugin factory', () => {
  const context = makeContext()
  vm.runInContext(BUNDLE, context, { filename: 'client.js' })
  assert.ok(context.descriptor, 'client.js must call window.__ModuleLoader__.load')
  assert.equal(context.descriptor.id, 'dsh-yazi')
  const plugin = context.descriptor.factory(context.require)
  assert.equal(typeof plugin.apply, 'function')
})

test('the bundle evaluates no code from strings', () => {
  // The GUI sends script-src without 'unsafe-eval', so neither the plugin nor
  // the vendored xterm may call eval or the Function constructor.
  assert.equal(/(^|[^.\w$])eval\s*\(/.test(BUNDLE), false, 'bundle must not call eval')
  assert.equal(/new\s+Function\s*\(/.test(BUNDLE), false, 'bundle must not build functions from strings')
  assert.equal(/setTimeout\s*\(\s*["'`]/.test(BUNDLE), false, 'no string timers')
})
/** One source section of the generated bundle, without its neighbours. */
function section(name) {
  const marker = `// ==== src/client/${name} ====`
  const start = BUNDLE.indexOf(marker)
  assert.notEqual(start, -1, `missing section ${marker}`)
  const from = start + marker.length
  const next = BUNDLE.indexOf('\n// ==== src/client/', from)
  return BUNDLE.slice(from, next === -1 ? undefined : next)
}

test('the vendored xterm still loads from inside the wrapper', () => {
  // The panel is unusable if this throws, and the throw is invisible to the
  // user, so call loadXterm for real instead of only checking its type.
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
  const loadXterm = vm.runInContext(
    `(() => {${section('vendor.js')}\n;return loadXterm })()`,
    context,
    { filename: 'vendor.js' },
  )
  const built = loadXterm()
  assert.equal(typeof built.Terminal, 'function', 'xterm Terminal must load')
  assert.equal(typeof built.FitAddon, 'function', 'FitAddon must load')
  assert.ok(built.css.length > 0, 'the xterm stylesheet must be bundled')
  assert.equal(context.Terminal, undefined, 'loading xterm must not define a page global')
})
