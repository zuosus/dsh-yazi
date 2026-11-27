// Ownership lookup for the Yazi panel: which registered workspace does a
// session belong to?
//
// The registry records membership in `Workspace.sessionIds`, validated against
// each session's immutable `header.cwd`. Entering a worktree publishes a
// `workspace-root/change` and leaves that header alone — the docs put it as
// "it does not change the Session's original project" — so membership keeps
// naming the project even while the session works inside `.agents/worktrees/`.
// That is exactly the split the panel needs.

/**
 * Build the ownership finder handed to `resolveYaziDirectory`.
 *
 * @param registry The `ctx.workspaceRegistry` service.
 * @returns (session, sessionId?) => Workspace | undefined
 */
export function makeWorkspaceFinder(registry) {
  return function findWorkspace(_session, sessionId) {
    if (sessionId === undefined) return undefined
    // `list()` is a synchronous projection whose `sessionIds` is already
    // filtered through the canonical-cwd header index, so a stale entry cannot
    // claim a session it no longer owns.
    for (const workspace of registry?.list?.() ?? []) {
      if (Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId)) {
        return workspace
      }
    }
    return undefined
  }
}
