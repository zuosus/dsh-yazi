// Working-directory resolution for the Yazi panel. Pure function with
// injected dependencies so the whole ladder is unit-testable.

export class CwdError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CwdError'
  }
}

/**
 * Find a directory for yazi to open in.
 *
 * The panel is a file manager for the *project*, so a session that entered a
 * worktree must not drag the panel into the checkout. Precedence:
 *
 *   1. the workspace that owns this session (registry `sessionIds`)
 *   2. the session's immutable `header.cwd` (the original project)
 *   3. the session's live `workingDirectory` projection (moves with the UI)
 *   4. a client-provided hint (e.g. the path the panel already renders)
 *   5. the first registered workspace whose path still exists
 *   6. the configured default directory
 *
 * Rules 1 and 2 both name the project. The live projection is only a fallback
 * for sessions that have neither, which is what keeps a worktree entry from
 * becoming the panel's root.
 *
 * Every candidate is stat'ed and must still be a directory; vanished
 * directories fall through to the next candidate.
 *
 * @param deps { getSession, getWorkingDirectory, findWorkspace, listWorkspaces, stat, defaultDirectory }
 *   stat: (path) => Promise<'dir' | 'file' | 'missing'>
 *   findWorkspace: (session, sessionId) => Workspace | undefined
 * @param request { sessionId?, hintPath? }
 * @returns Promise<{ path: string, source: 'ownership'|'header'|'session'|'hint'|'workspace'|'default' }>
 * @throws {CwdError} when no candidate survives.
 */
export async function resolveYaziDirectory(deps, request = {}) {
  const candidates = []
  const session = request.sessionId ? deps.getSession(request.sessionId) : undefined
  // Ownership is asked for even without a live session: `ctx.sessions.get()`
  // only answers for live ones, while the registry's account still names the
  // project a cold session belongs to.
  if (request.sessionId !== undefined) {
    const owned = deps.findWorkspace?.(session, request.sessionId)
    if (owned && typeof owned.path === 'string' && owned.path.length > 0) {
      candidates.push({ path: owned.path, source: 'ownership' })
    }
  }
  if (session !== undefined) {
    const header = session.header && session.header.cwd
    if (typeof header === 'string' && header.length > 0) {
      candidates.push({ path: header, source: 'header' })
    }
    const live = deps.getWorkingDirectory(session)
    if (typeof live === 'string' && live.length > 0) {
      candidates.push({ path: live, source: 'session' })
    }
  }
  if (typeof request.hintPath === 'string' && request.hintPath.length > 0) {
    candidates.push({ path: request.hintPath, source: 'hint' })
  }
  const workspaces = deps.listWorkspaces() ?? []
  for (const workspace of workspaces) {
    if (workspace && typeof workspace.path === 'string' && workspace.path.length > 0) {
      candidates.push({ path: workspace.path, source: 'workspace' })
    }
  }
  if (typeof deps.defaultDirectory === 'string' && deps.defaultDirectory.length > 0) {
    candidates.push({ path: deps.defaultDirectory, source: 'default' })
  }
  const seen = new Set()
  for (const candidate of candidates) {
    if (seen.has(candidate.path)) continue
    seen.add(candidate.path)
    let kind
    try {
      kind = await deps.stat(candidate.path)
    } catch {
      kind = 'missing'
    }
    if (kind === 'dir') return { path: candidate.path, source: candidate.source }
  }
  throw new CwdError('no usable working directory for the Yazi panel')
}
