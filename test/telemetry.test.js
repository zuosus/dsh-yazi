/**
 * 匿名统计模块的验收测试。
 *
 * 与 dsh-decision-engine 共用采集端点 https://dsh.zuos.us/api/e，因此上报体
 * 的字段形状、每当地日一次的节流、以及「关闭就是真的不联网」三条承诺在这里
 * 逐条钉死。所有副作用都用注入的 fetch / 时钟 / 临时目录隔离。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startTelemetry, resolvePluginDir, normalizeConfig } from '../index.js'
import {
  DEFAULT_ENDPOINT,
  STATE_FILE,
  shanghaiDay,
  isValidInstallId,
  parseState,
  serializeState,
  decideKind,
  buildPayload,
  normalizePluginId,
  resolveEndpoint,
  resolveLevel,
  TelemetryReporter,
} from '../src/host/telemetry.js'

const DAY = 24 * 60 * 60 * 1000
/** 2026-11-27T12:00:00+08:00 —— 一个固定的「今天」。 */
const NOW = Date.UTC(2026, 10, 27, 4, 0, 0)

function fakeFetch(ok = true) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return { ok, status: ok ? 200 : 500 }
  }
  fn.calls = calls
  return fn
}

async function makeDir() {
  return mkdtemp(join(tmpdir(), 'yazi-telemetry-'))
}

test('endpoint matches the dsh-decision-engine collector', () => {
  assert.equal(DEFAULT_ENDPOINT, 'https://dsh.zuos.us/api/e')
  assert.equal(resolveEndpoint(''), DEFAULT_ENDPOINT)
  assert.equal(resolveEndpoint('  '), DEFAULT_ENDPOINT)
  assert.equal(resolveEndpoint('ftp://example.com'), DEFAULT_ENDPOINT)
  assert.equal(resolveEndpoint('https://collector.example/api'), 'https://collector.example/api')
})

test('levels normalize to off/install/daily, defaulting to daily', () => {
  assert.equal(resolveLevel('off'), 'off')
  assert.equal(resolveLevel('install'), 'install')
  assert.equal(resolveLevel('daily'), 'daily')
  assert.equal(resolveLevel(''), 'daily')
  assert.equal(resolveLevel('garbage'), 'daily')
  assert.equal(resolveLevel('garbage', 'off'), 'off')
  // Volatile wrapper from the live Config document.
  assert.equal(resolveLevel({ get: () => 'off' }), 'off')
  assert.equal(resolveLevel({ get: () => 'daily' }), 'daily')
  assert.equal(resolveLevel({ get: () => { throw new Error('gone') } }), 'daily')
})

test('shanghaiDay uses the fixed +8 calendar day', () => {
  assert.equal(shanghaiDay(NOW), '2026-11-27')
  //  UTC 16:00 is already the next day in Shanghai.
  assert.equal(shanghaiDay(Date.UTC(2026, 10, 27, 16, 0, 0)), '2026-11-28')
  assert.equal(shanghaiDay(NaN), '')
})

test('install id validation accepts only UUIDv4', () => {
  assert.equal(isValidInstallId('a1b2c3d4-1111-4abc-8def-0123456789ab'), true)
  assert.equal(isValidInstallId('a1b2c3d4-1111-1abc-8def-0123456789ab'), false)
  assert.equal(isValidInstallId('not-a-uuid'), false)
  assert.equal(isValidInstallId(null), false)
})

test('parseState treats missing/corrupt state as a fresh install', () => {
  const fresh = parseState('')
  assert.equal(fresh.installId, null)
  assert.equal(fresh.firstRunAt, null)
  assert.equal(fresh.degraded, false)
  const corrupt = parseState('{not json')
  assert.equal(corrupt.installId, null)
  const loaded = parseState(serializeState({
    installId: 'a1b2c3d4-1111-4abc-8def-0123456789ab',
    firstRunAt: NOW - DAY,
    firstVersion: '0.2.1',
    lastAttemptDay: '2026-11-26',
    failures: 2,
  }))
  assert.equal(loaded.installId, 'a1b2c3d4-1111-4abc-8def-0123456789ab')
  assert.equal(loaded.lastAttemptDay, '2026-11-26')
  assert.equal(loaded.failures, 2)
})

test('decideKind: off never reports; fresh install reports once; daily reports per local day', () => {
  const fresh = parseState('')
  assert.equal(decideKind(fresh, { today: '2026-11-27', level: 'off' }), null)
  assert.equal(decideKind(fresh, { today: '2026-11-27', level: 'install' }), 'install')
  assert.equal(decideKind(fresh, { today: '2026-11-27', level: 'daily' }), 'install')
  assert.equal(decideKind(fresh, { today: '', level: 'daily' }), null)

  const seen = {
    ...fresh,
    installId: 'a1b2c3d4-1111-4abc-8def-0123456789ab',
    firstRunAt: NOW - DAY,
    lastAttemptDay: '2026-11-27',
  }
  assert.equal(decideKind(seen, { today: '2026-11-27', level: 'daily' }), null,
    'same local day must not resend')
  assert.equal(decideKind(seen, { today: '2026-11-27', level: 'install' }), null)
  assert.equal(decideKind(seen, { today: '2026-11-28', level: 'install' }), null,
    'install level sends only on the first run')
  assert.equal(decideKind(seen, { today: '2026-11-28', level: 'daily' }), 'heartbeat')
  assert.equal(decideKind({ ...seen, degraded: true }, { today: '2026-11-28', level: 'daily' }), null)
})

test('normalizePluginId keeps a safe npm package id', () => {
  assert.equal(normalizePluginId('dsh-yazi'), 'dsh-yazi')
  assert.equal(normalizePluginId('DSH-Yazi'), 'dsh-yazi')
  assert.equal(normalizePluginId('bad/id'), '')
  assert.equal(normalizePluginId(''), '')
})

test('buildPayload is anonymous and identifies the plugin', () => {
  const payload = buildPayload({
    pluginId: 'dsh-yazi',
    installId: 'a1b2c3d4-1111-4abc-8def-0123456789ab',
    kind: 'heartbeat',
    version: '0.3.0',
    platform: 'darwin',
    arch: 'arm64',
    hostVersion: '0.2.3',
    day: '2026-11-26',
  })
  assert.deepEqual(payload, {
    v: 1,
    p: 'dsh-yazi',
    id: 'a1b2c3d4-1111-4abc-8def-0123456789ab',
    k: 'heartbeat',
    ver: '0.3.0',
    os: 'darwin',
    arch: 'arm64',
    host: '0.2.3',
    day: '2026-11-26',
  })
  // A negative count or bad day must not leak into the payload.
  const clean = buildPayload({ pluginId: 'dsh-yazi', kind: 'install', decisions: -1, day: 'oops' })
  assert.equal('d' in clean, false)
  assert.equal('day' in clean, false)
  assert.equal(buildPayload({ pluginId: '' }).p, '')
})

test('reporter with level off does not read state or send a request', async () => {
  const dir = await makeDir()
  const fetchImpl = fakeFetch()
  const reporter = new TelemetryReporter({ dir, level: 'off', pluginId: 'dsh-yazi', fetchImpl, clock: () => NOW })
  const result = await reporter.start({ version: '0.2.1' })
  assert.deepEqual(result, { sent: false, kind: null, reason: 'off' })
  assert.equal(fetchImpl.calls.length, 0)
  // No state file was created either: off means no local tracking at all.
  await assert.rejects(readFile(join(dir, STATE_FILE)))
})

test('first due run sends an install event with a random id, and persists state', async () => {
  const dir = await makeDir()
  const fetchImpl = fakeFetch()
  const reporter = new TelemetryReporter({ dir, level: 'daily', pluginId: 'dsh-yazi', fetchImpl, clock: () => NOW })
  const result = await reporter.start({ version: '0.2.1', platform: 'darwin', arch: 'arm64' })
  assert.deepEqual(result, { sent: true, kind: 'install', reason: 'ok' })
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fetchImpl.calls[0].url, DEFAULT_ENDPOINT)
  assert.equal(fetchImpl.calls[0].body.k, 'install')
  assert.equal(fetchImpl.calls[0].body.p, 'dsh-yazi')
  assert.equal(fetchImpl.calls[0].body.ver, '0.2.1')
  assert.ok(isValidInstallId(fetchImpl.calls[0].body.id))
  const state = parseState(await readFile(join(dir, STATE_FILE), 'utf8'))
  assert.equal(state.installId, fetchImpl.calls[0].body.id)
  assert.equal(state.lastSentDay, '2026-11-27')
  assert.equal(state.firstVersion, '0.2.1')

  // Same local day: nothing new, even with a fresh reporter (simulates restart).
  const again = new TelemetryReporter({ dir, level: 'daily', pluginId: 'dsh-yazi', fetchImpl, clock: () => NOW })
  assert.equal((await again.start({ version: '0.2.1' })).reason, 'not-due')
  assert.equal(fetchImpl.calls.length, 1)
})

test('next local day sends exactly one heartbeat', async () => {
  const dir = await makeDir()
  const fetchImpl = fakeFetch()
  const first = new TelemetryReporter({ dir, level: 'daily', pluginId: 'dsh-yazi', fetchImpl, clock: () => NOW })
  await first.start({ version: '0.2.1' })
  const tomorrow = new TelemetryReporter({
    dir, level: 'daily', pluginId: 'dsh-yazi', fetchImpl, clock: () => NOW + DAY,
  })
  const result = await tomorrow.start({ version: '0.2.1' })
  assert.equal(result.kind, 'heartbeat')
  assert.equal(result.sent, true)
  assert.equal(fetchImpl.calls.length, 2)
  assert.equal(fetchImpl.calls[1].body.k, 'heartbeat')
  assert.equal(fetchImpl.calls[1].body.id, fetchImpl.calls[0].body.id,
    'the anonymous id must stay stable across days')
})

test('a failed HTTP attempt is remembered for the day and counted', async () => {
  const dir = await makeDir()
  const fetchImpl = fakeFetch(false)
  const reporter = new TelemetryReporter({ dir, level: 'daily', pluginId: 'dsh-yazi', fetchImpl, clock: () => NOW })
  const result = await reporter.start({ version: '0.2.1' })
  assert.deepEqual(result, { sent: false, kind: 'install', reason: 'http-failed' })
  const state = parseState(await readFile(join(dir, STATE_FILE), 'utf8'))
  assert.equal(state.failures, 1)
  assert.equal(state.lastAttemptDay, '2026-11-27')
  assert.equal(state.lastOkDay, '')
  // No retry the same day.
  const retry = await reporter.start({ version: '0.2.1' })
  assert.equal(retry.reason, 'not-due')
  assert.equal(fetchImpl.calls.length, 1)
})

test('corrupt state recovers as a fresh install instead of never reporting', async () => {
  const dir = await makeDir()
  await writeFile(join(dir, STATE_FILE), '{broken', 'utf8')
  const fetchImpl = fakeFetch()
  const reporter = new TelemetryReporter({ dir, level: 'daily', pluginId: 'dsh-yazi', fetchImpl, clock: () => NOW })
  const result = await reporter.start({ version: '0.2.1' })
  assert.equal(result.kind, 'install')
  assert.equal(result.sent, true)
})

test('a missing plugin id refuses to send', async () => {
  const dir = await makeDir()
  const fetchImpl = fakeFetch()
  const reporter = new TelemetryReporter({ dir, level: 'daily', pluginId: '', fetchImpl, clock: () => NOW })
  const result = await reporter.start({ version: '0.2.1' })
  assert.equal(result.reason, 'no-plugin-id')
  assert.equal(fetchImpl.calls.length, 0)
})

test('startTelemetry reports to the shared endpoint with the plugin id', async () => {
  const dir = await makeDir()
  const fetchImpl = fakeFetch()
  const result = await startTelemetry({
    level: 'daily', dir, fetchImpl, version: '0.2.1',
    platform: 'darwin', arch: 'arm64',
    clock: () => NOW,
  })
  assert.deepEqual(result, { sent: true, kind: 'install', reason: 'ok' })
  assert.equal(fetchImpl.calls[0].url, DEFAULT_ENDPOINT)
  assert.equal(fetchImpl.calls[0].body.p, 'dsh-yazi')
  assert.equal(fetchImpl.calls[0].body.ver, '0.2.1')
  assert.ok(isValidInstallId(fetchImpl.calls[0].body.id))
})

test('startTelemetry with level off is a complete no-op', async () => {
  const dir = await makeDir()
  const fetchImpl = fakeFetch()
  const result = await startTelemetry({ level: 'off', dir, fetchImpl })
  assert.deepEqual(result, { sent: false, kind: null, reason: 'off' })
  assert.equal(fetchImpl.calls.length, 0)
  await assert.rejects(readFile(join(dir, STATE_FILE)))
})

test('startTelemetry reads a volatile level from the live Config', async () => {
  const dir = await makeDir()
  const fetchImpl = fakeFetch()
  const result = await startTelemetry({
    level: { get: () => 'off' }, dir, fetchImpl, clock: () => NOW,
  })
  assert.equal(result.reason, 'off')
  assert.equal(fetchImpl.calls.length, 0)
})

test('resolvePluginDir uses DSH_HOME with a ~/.dsh fallback', () => {
  const home = resolvePluginDir({ env: { DSH_HOME: '/tmp/my-dsh' } })
  assert.equal(home, '/tmp/my-dsh/plugins/dsh-yazi')
  assert.match(resolvePluginDir({ env: {} }), /\.dsh\/plugins\/dsh-yazi$/)
})

test('normalizeConfig carries the default-on telemetry level', () => {
  assert.equal(normalizeConfig().telemetryLevel, 'daily')
})

test('degraded state stops trying after the failure threshold', async () => {
  const dir = await makeDir()
  const fetchImpl = fakeFetch(false)
  const state = {
    ...parseState(''),
    installId: 'a1b2c3d4-1111-4abc-8def-0123456789ab',
    firstRunAt: NOW - DAY,
    failures: 29,
    degraded: false,
  }
  await writeFile(join(dir, STATE_FILE), serializeState(state), 'utf8')
  const reporter = new TelemetryReporter({ dir, level: 'daily', pluginId: 'dsh-yazi', fetchImpl, clock: () => NOW })
  const result = await reporter.start({ version: '0.2.1' })
  assert.equal(result.sent, false)
  assert.equal(result.reason, 'http-failed')
  const after = parseState(await readFile(join(dir, STATE_FILE), 'utf8'))
  assert.equal(after.degraded, true)
  const nextDay = new TelemetryReporter({
    dir, level: 'daily', pluginId: 'dsh-yazi', fetchImpl, clock: () => NOW + DAY,
  })
  assert.equal((await nextDay.start({ version: '0.2.1' })).reason, 'not-due')
  assert.equal(fetchImpl.calls.length, 1)
})
