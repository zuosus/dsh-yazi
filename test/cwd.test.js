import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveYaziDirectory, CwdError } from '../src/host/cwd.js'

// stat is injected as (path) => Promise<'dir' | 'file' | 'missing'>.

function makeDeps({
  session = undefined, workspaces = [], defaultDirectory = '/tmp',
} = {}) {
  const stat = async (path) => {
    if (path === '/workspace') return 'dir'
    if (path === '/other-workspace') return 'dir'
    if (path === '/hint-dir') return 'dir'
    if (path === '/default-dir') return 'dir'
    if (path === '/a-file') return 'file'
    return 'missing'
  }
  return {
    getSession: (id) => (id === 'sess-1' ? session : undefined),
    getWorkingDirectory: (s) => s.workingDirectory,
    listWorkspaces: () => workspaces,
    stat,
    defaultDirectory,
  }
}

test('prefers the live working directory of the session', async () => {
  const deps = makeDeps({ session: { workingDirectory: '/workspace', header: { cwd: '/stale' } } })
  const result = await resolveYaziDirectory(deps, { sessionId: 'sess-1' })
  assert.deepEqual(result, { path: '/workspace', source: 'session' })
})

test('falls back to the session header when the projection is empty', async () => {
  const deps = makeDeps({ session: { workingDirectory: undefined, header: { cwd: '/workspace' } } })
  const result = await resolveYaziDirectory(deps, { sessionId: 'sess-1' })
  assert.deepEqual(result, { path: '/workspace', source: 'header' })
})

test('skips a session directory that no longer exists', async () => {
  const deps = makeDeps({ session: { workingDirectory: '/gone', header: { cwd: '/workspace' } } })
  const result = await resolveYaziDirectory(deps, { sessionId: 'sess-1' })
  assert.deepEqual(result, { path: '/workspace', source: 'header' })
})

test('uses the client hint when the session has no usable directory', async () => {
  const deps = makeDeps({ session: { workingDirectory: undefined, header: {} } })
  const result = await resolveYaziDirectory(deps, { sessionId: 'sess-1', hintPath: '/hint-dir' })
  assert.deepEqual(result, { path: '/hint-dir', source: 'hint' })
})

test('ignores a client hint that is not a directory', async () => {
  const deps = makeDeps({ workspaces: [{ path: '/other-workspace' }] })
  const result = await resolveYaziDirectory(deps, { hintPath: '/a-file' })
  assert.deepEqual(result, { path: '/other-workspace', source: 'workspace' })
})

test('falls back to the first registered workspace', async () => {
  const deps = makeDeps({ workspaces: [{ path: '/gone' }, { path: '/other-workspace' }] })
  const result = await resolveYaziDirectory(deps, {})
  assert.deepEqual(result, { path: '/other-workspace', source: 'workspace' })
})

test('falls back to the default directory', async () => {
  const deps = makeDeps({ defaultDirectory: '/default-dir' })
  const result = await resolveYaziDirectory(deps, {})
  assert.deepEqual(result, { path: '/default-dir', source: 'default' })
})

test('rejects a hint that does not exist', async () => {
  const deps = makeDeps({ defaultDirectory: '/gone-default' })
  await assert.rejects(resolveYaziDirectory(deps, { hintPath: '/missing' }), (error) => {
    assert.ok(error instanceof CwdError)
    return true
  })
})

test('throws when nothing resolves to a directory', async () => {
  const deps = makeDeps({ defaultDirectory: '/gone-default' })
  await assert.rejects(resolveYaziDirectory(deps, {}), CwdError)
})

test('does not stat when no candidates are given', async () => {
  let calls = 0
  const deps = makeDeps()
  deps.stat = async () => { calls += 1; return 'missing' }
  await assert.rejects(resolveYaziDirectory(deps, {}))
  assert.equal(calls, 1)
})
