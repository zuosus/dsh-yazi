import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig, makeExecutableResolver } from '../index.js'

test('normalizeConfig falls back to the defaults', () => {
  const config = normalizeConfig()
  assert.equal(config.yaziPath, 'yazi')
  assert.deepEqual(config.extraArgs, [])
  assert.equal(config.cols, 100)
  assert.equal(config.rows, 30)
  assert.equal(config.idleMinutes, 30)
  assert.equal(config.maxSessions, 8)
  assert.equal(config.editor, undefined)
})

test('normalizeConfig accepts a full row config', () => {
  const config = normalizeConfig({
    yaziPath: '/opt/homebrew/bin/yazi',
    extraArgs: ['--cwd', '/tmp'],
    cols: '120',
    rows: 40,
    idleMinutes: 5,
    maxSessions: 3,
    editor: 'nvim',
  })
  assert.equal(config.yaziPath, '/opt/homebrew/bin/yazi')
  assert.deepEqual(config.extraArgs, ['--cwd', '/tmp'])
  assert.equal(config.cols, 120)
  assert.equal(config.rows, 40)
  assert.equal(config.idleMinutes, 5)
  assert.equal(config.maxSessions, 3)
  assert.equal(config.editor, 'nvim')
})

test('normalizeConfig rejects junk values', () => {
  const config = normalizeConfig({
    yaziPath: '   ',
    extraArgs: 'not-an-array',
    cols: -5,
    rows: 'abc',
    idleMinutes: NaN,
    maxSessions: 0,
    editor: 42,
  })
  assert.equal(config.yaziPath, 'yazi')
  assert.deepEqual(config.extraArgs, [])
  assert.equal(config.cols, 100)
  assert.equal(config.rows, 30)
  assert.equal(config.idleMinutes, 30)
  assert.equal(config.maxSessions, 8)
  assert.equal(config.editor, undefined)
})

test('normalizeConfig filters non-string extra args', () => {
  const config = normalizeConfig({ extraArgs: ['ok', 1, null, 'fine'] })
  assert.deepEqual(config.extraArgs, ['ok', 'fine'])
})

test('normalizeConfig keeps idleMinutes at zero (reaper disabled)', () => {
  const config = normalizeConfig({ idleMinutes: 0 })
  assert.equal(config.idleMinutes, 0)
})

test('executable resolver falls back to Homebrew paths when PATH misses yazi', async () => {
  const attempts = []
  const resolveExecutable = async (name) => {
    attempts.push(name)
    throw new Error(`subprocess-local: command ${JSON.stringify(name)} was not found on PATH`)
  }
  const stat = async (path) => {
    if (path === '/opt/homebrew/bin/yazi') return { isFile: () => true }
    const error = new Error('ENOENT')
    error.code = 'ENOENT'
    throw error
  }
  const resolve = makeExecutableResolver({ resolveExecutable, stat, yaziPath: 'yazi' })
  assert.equal(await resolve(), '/opt/homebrew/bin/yazi')
  assert.equal(attempts[0], 'yazi')
})

test('executable resolver honours an explicit configured absolute path', async () => {
  const attempts = []
  const resolveExecutable = async (name) => { attempts.push(name); return name }
  const resolve = makeExecutableResolver({
    resolveExecutable,
    stat: async () => ({ isFile: () => true }),
    yaziPath: '/usr/local/bin/yazi',
  })
  assert.equal(await resolve(), '/usr/local/bin/yazi')
  assert.deepEqual(attempts, ['/usr/local/bin/yazi'])
})

test('executable resolver surfaces the original error when no fallback exists', async () => {
  const resolveExecutable = async () => { throw new Error('PATH lookup failed') }
  const stat = async () => { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error }
  const resolve = makeExecutableResolver({ resolveExecutable, stat, yaziPath: 'yazi' })
  await assert.rejects(resolve(), /PATH lookup failed/)
})

test('the diagnostic log appends one line per stage to a file', async () => {
  const { makeDiagnosticLog } = await import('../index.js')
  const { mkdtemp, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'yazi-diag-'))
  const file = join(dir, 'log.txt')
  const diagnostic = makeDiagnosticLog(file)
  diagnostic('upgrade', '/dsh-yazi/pty?sid=s1')
  diagnostic('failed', 'spawn: ENOENT')
  const text = await readFile(file, 'utf8')
  assert.match(text, /upgrade \/dsh-yazi\/pty\?sid=s1/)
  assert.match(text, /failed spawn: ENOENT/)
})

test('normalizeConfig accepts the two panel-behavior options', () => {
  const config = normalizeConfig({ takeoverShortcut: true, fullScreen: true })
  assert.equal(config.takeoverShortcut, true)
  assert.equal(config.fullScreen, true)
})

test('the panel-behavior options default to off', () => {
  const config = normalizeConfig()
  assert.equal(config.takeoverShortcut, false)
  assert.equal(config.fullScreen, false)
})

test('non-boolean panel-behavior values fall back to off', () => {
  const config = normalizeConfig({ takeoverShortcut: 'yes', fullScreen: 1 })
  assert.equal(config.takeoverShortcut, false)
  assert.equal(config.fullScreen, false)
})

test('normalizeConfig defaults anonymous statistics to on', () => {
  const config = normalizeConfig()
  assert.equal(config.telemetryLevel, 'daily')
})

test('normalizeConfig honours an explicit telemetry level', () => {
  assert.equal(normalizeConfig({ telemetryLevel: 'off' }).telemetryLevel, 'off')
  assert.equal(normalizeConfig({ telemetryLevel: 'install' }).telemetryLevel, 'install')
  assert.equal(normalizeConfig({ telemetryLevel: 'daily' }).telemetryLevel, 'daily')
})

test('normalizeConfig falls back to daily for an invalid telemetry level', () => {
  assert.equal(normalizeConfig({ telemetryLevel: 'nonsense' }).telemetryLevel, 'daily')
  assert.equal(normalizeConfig({ telemetryLevel: 42 }).telemetryLevel, 'daily')
})

test('the plugin declares a Config schema so the settings page can render it', async () => {
  const mod = await import('../index.js')
  // A Schemastery schema is a callable object carrying the Standard Schema face.
  assert.equal(typeof mod.Config, 'function')
  assert.equal(typeof mod.Config['~standard'].validate, 'function')
  const result = mod.Config['~standard'].validate({})
  assert.ok(!result.issues, 'an empty config must validate against defaults')
  // The behaviour switches are volatile so editing them never restarts the
  // plugin (which would terminate the running yazi); read them through the
  // wrapper the schema produces.
  assert.equal(result.value.takeoverShortcut.get(), false)
  assert.equal(result.value.fullScreen.get(), false)
  assert.equal(result.value.telemetryLevel.get(), 'daily',
    'anonymous statistics must default to on (daily)')
  assert.equal(result.value.yaziPath, 'yazi')

  const on = mod.Config['~standard'].validate({ takeoverShortcut: true, fullScreen: true, telemetryLevel: 'off' })
  assert.equal(on.value.takeoverShortcut.get(), true)
  assert.equal(on.value.fullScreen.get(), true)
  assert.equal(on.value.telemetryLevel.get(), 'off',
    'the consent switch must be able to turn statistics off')
})
