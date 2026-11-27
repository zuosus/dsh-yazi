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
 * Precedence:
 *   1. the session's live `workingDirectory` projection (moves with the UI)
 *   2. the session's immutable `header.cwd` (original project)
 *   3. a client-provided hint (e.g. the workspace path from the UI)
 *   4. the first registered workspace whose path still exists
 *   5. the configured default directory
 *
 * Every candidate is stat'ed and must still be a directory; vanished
 * directories fall through to the next candidate.
 *
 * @param deps { getSession, getWorkingDirectory, listWorkspaces, stat, defaultDirectory }
 *   stat: (path) => Promise<'dir' | 'file' | 'missing'>
 * @param request { sessionId?, hintPath? }
 * @returns Promise<{ path: string, source: 'session'|'header'|'hint'|'workspace'|'default' }>
 * @throws {CwdError} when no candidate survives.
 */
export async function resolveYaziDirectory(deps, request = {}) {
  const candidates = []
  const session = request.sessionId ? deps.getSession(request.sessionId) : undefined
  if (session !== undefined) {
    const live = deps.getWorkingDirectory(session)
    if (typeof live === 'string' && live.length > 0) {
      candidates.push({ path: live, source: 'session' })
    }
    const header = session.header && session.header.cwd
    if (typeof header === 'string' && header.length > 0) {
      candidates.push({ path: header, source: 'header' })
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
