import test from 'node:test'
import assert from 'node:assert/strict'
import { makeWorkspaceFinder } from '../src/host/workspace.js'

const registry = (workspaces) => ({ list: () => workspaces })

test('resolves the workspace whose account lists the session', () => {
  const find = makeWorkspaceFinder(registry([
    { path: '/one', sessionIds: [] },
    { path: '/two', sessionIds: ['sess-1'] },
  ]))
  assert.equal(find(undefined, 'sess-1').path, '/two')
})

test('a worktree session resolves to its project, not the checkout', () => {
  // Entering a worktree moves `workingDirectory` but leaves the header alone,
  // so the registry still accounts this session to the project it came from.
  const find = makeWorkspaceFinder(registry([
    { path: '/repo', sessionIds: ['sess-1'] },
  ]))
  const session = {
    header: { cwd: '/repo' },
    workingDirectory: '/repo/.agents/worktrees/wiki',
  }
  assert.equal(find(session, 'sess-1').path, '/repo')
})

test('an unaccounted session resolves to nothing instead of guessing', () => {
  const find = makeWorkspaceFinder(registry([{ path: '/repo', sessionIds: [] }]))
  assert.equal(find({ header: { cwd: '/repo' } }, 'sess-9'), undefined)
})

test('a missing session id never matches, even with one workspace', () => {
  const find = makeWorkspaceFinder(registry([{ path: '/repo', sessionIds: [] }]))
  assert.equal(find({}, undefined), undefined)
})

test('a registry entry without an account array is skipped', () => {
  const find = makeWorkspaceFinder(registry([{ path: '/repo' }]))
  assert.equal(find(undefined, 'sess-1'), undefined)
})

test('a missing registry is tolerated', () => {
  const find = makeWorkspaceFinder(undefined)
  assert.equal(find(undefined, 'sess-1'), undefined)
})
