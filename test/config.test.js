import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig } from '../index.js'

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
