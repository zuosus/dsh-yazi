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
    if (path === '/checkout') return 'dir'
    if (path === '/checkout/.agents/worktrees/wiki') return 'dir'
    if (path === '/a-file') return 'file'
    return 'missing'
  }
  // Mirrors `ctx.workspaceRegistry`: `sessionIds` is the ownership record, so a
  // workspace is the owner only when it actually lists the session.
  const findWorkspace = (candidate, sessionId) => {
    const header = candidate?.header?.cwd
    for (const workspace of workspaces) {
      if (sessionId !== undefined && Array.isArray(workspace.sessionIds)) {
        if (workspace.sessionIds.includes(sessionId)) return workspace
      }
      if (typeof header === 'string' && header === workspace.path) return workspace
    }
    return undefined
  }
  return {
    getSession: (id) => (id === 'sess-1' ? session : undefined),
    getWorkingDirectory: (s) => s.workingDirectory,
    findWorkspace,
    listWorkspaces: () => workspaces,
    stat,
    defaultDirectory,
  }
}

// The workspace, not the checkout: entering a worktree is a move of the
// session directory, and the file manager is a view of the project itself.
test('opens the workspace root when the session sits in a worktree', async () => {
  const deps = makeDeps({
    session: { workingDirectory: '/checkout/.agents/worktrees/wiki', header: { cwd: '/workspace' } },
    workspaces: [{ path: '/workspace', sessionIds: ['sess-1'] }],
  })
  const result = await resolveYaziDirectory(deps, { sessionId: 'sess-1' })
  assert.deepEqual(result, { path: '/workspace', source: 'ownership' })
})

test('opens the workspace root even when the header itself is a worktree', async () => {
  const deps = makeDeps({
    session: { workingDirectory: '/checkout/.agents/worktrees/wiki', header: { cwd: '/checkout/.agents/worktrees/wiki' } },
    workspaces: [{ path: '/checkout', sessionIds: ['sess-1'] }],
  })
  const result = await resolveYaziDirectory(deps, { sessionId: 'sess-1' })
  assert.deepEqual(result, { path: '/checkout', source: 'ownership' })
})

test('without a workspace record the original project still wins over the worktree', async () => {
  const deps = makeDeps({
    session: { workingDirectory: '/checkout/.agents/worktrees/wiki', header: { cwd: '/workspace' } },
  })
  const result = await resolveYaziDirectory(deps, { sessionId: 'sess-1' })
  assert.deepEqual(result, { path: '/workspace', source: 'header' })
})

test('a cold session still resolves through its registry account', async () => {
  // getSession returns undefined for a session that is not live; ownership must
  // not depend on it, or a worktree session reopened cold re-roots the panel.
  const deps = makeDeps({ workspaces: [{ path: '/workspace', sessionIds: ['sess-cold'] }] })
  const result = await resolveYaziDirectory(deps, { sessionId: 'sess-cold' })
  assert.deepEqual(result, { path: '/workspace', source: 'ownership' })
})

test('keeps the live directory for a session that has no workspace and no header', async () => {
  const deps = makeDeps({ session: { workingDirectory: '/hint-dir', header: {} } })
  const result = await resolveYaziDirectory(deps, { sessionId: 'sess-1' })
  assert.deepEqual(result, { path: '/hint-dir', source: 'session' })
})

test('falls through to the live directory when the workspace directory vanished', async () => {
  const deps = makeDeps({
    session: { workingDirectory: '/hint-dir', header: { cwd: '/gone' } },
    workspaces: [{ path: '/gone', sessionIds: ['sess-1'] }],
  })
  const result = await resolveYaziDirectory(deps, { sessionId: 'sess-1' })
  assert.deepEqual(result, { path: '/hint-dir', source: 'session' })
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
