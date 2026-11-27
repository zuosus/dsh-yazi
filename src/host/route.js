// HTTP upgrade route for the Yazi panel. The DSH web server admits the
// request (auth: required) and hands us the raw socket; we finish the
// WebSocket handshake and attach the socket to the session's yazi PTY.

import { stat } from 'node:fs/promises'
import { createHandshakeResponse, encodeFrame, OPCODES } from './websocket.js'
import { resolveYaziDirectory } from './cwd.js'
import { makeWorkspaceFinder } from './workspace.js'

export const UPGRADE_PATH = '/dsh-yazi/pty'

function httpError(socket, status, reason) {
  if (socket.destroyed) return
  const body = JSON.stringify({ error: reason })
  socket.end(
    'HTTP/1.1 ' + status + ' ' + reason + '\r\n' +
    'Content-Type: application/json\r\n' +
    'Content-Length: ' + Buffer.byteLength(body) + '\r\n' +
    'Connection: close\r\n' +
    '\r\n' + body,
  )
}

/**
 * Build the Host-side cwd resolver from plugin context services.
 *
 * The workspace lookup comes first so a session that entered a worktree still
 * gets the project it belongs to: `workingDirectory` moves with that entry and
 * would otherwise root the panel inside `.agents/worktrees/<name>`.
 *
 * @param ctx Host plugin context (sessions/workingDirectory/workspaceRegistry).
 */
export function makeDirectoryResolver(ctx) {
  const findWorkspace = makeWorkspaceFinder(ctx.workspaceRegistry)
  return async function resolve(request) {
    const check = async (path) => {
      try {
        const info = await stat(path)
        return info.isDirectory() ? 'dir' : 'file'
      } catch {
        return 'missing'
      }
    }
    return resolveYaziDirectory({
      getSession: (id) => ctx.sessions?.get?.(id),
      getWorkingDirectory: (session) => ctx.workingDirectory?.get(session),
      findWorkspace,
      listWorkspaces: () => ctx.workspaceRegistry?.list?.() ?? [],
      stat: check,
      defaultDirectory: ctx.workingDirectory?.defaultDirectory ?? process.cwd(),
    }, request)
  }
}

/**
 * Register the upgrade route and return its disposer.
 * @param ctx Host plugin context.
 * @param sessions A YaziSessions registry (already configured).
 * @param resolve The directory resolver (see makeDirectoryResolver).
 * @param diagnostic Optional stage logger (stage, detail) => void.
 */
export function registerYaziRoute(ctx, sessions, resolve, diagnostic = () => {}) {
  // A function-form auth rule runs BEFORE admission, so it records requests
  // the fence is about to reject — the only place a 401/403/503 leaves a trace.
  const describe = (request) => {
    const headers = request?.headers
    const get = (name) => {
      if (headers === undefined) return undefined
      if (typeof headers.get === 'function') return headers.get(name) ?? undefined
      const value = headers[name] ?? headers[name.toLowerCase()]
      return Array.isArray(value) ? value.join(',') : value
    }
    const origin = get('origin')
    const host = get('host')
    const cookie = get('cookie')
    return [
      `host=${host ?? '(none)'}`,
      `origin=${origin ?? '(none)'}`,
      `cookies=${cookie === undefined ? 0 : cookie.split(';').length}`,
      `sid=${request?.url?.searchParams?.get('sid') ?? '(none)'}`,
    ].join(' ')
  }
  return ctx.webServer.registerUpgrade({
    path: UPGRADE_PATH,
    auth: (request) => {
      diagnostic('auth', describe(request))
      return 'required'
    },
    handler: async (req, socket, head) => {
      diagnostic('upgrade', req?.url ?? '(no url)')
      const key = req.headers['sec-websocket-key']
      if (typeof key !== 'string' || key.length === 0) {
        httpError(socket, 400, 'Bad Request')
        return
      }
      let request = {}
      try {
        const url = new URL(req.url ?? UPGRADE_PATH, 'http://localhost')
        request = {
          sessionId: url.searchParams.get('sid') ?? undefined,
          hintPath: url.searchParams.get('cwd') ?? undefined,
          cols: Number(url.searchParams.get('cols')) || undefined,
          rows: Number(url.searchParams.get('rows')) || undefined,
        }
      } catch {
        // Unparseable query: fall through to defaults.
      }
      const sessionKey = request.sessionId ?? '__default__'

      // Complete the handshake before doing any work that can fail. A browser
      // WebSocket exposes no response body on error, so an HTTP status here
      // could not tell the panel "yazi is missing" from "something else broke".
      socket.write(createHandshakeResponse(key))
      socket.setNoDelay?.(true)
      // head holds bytes the client already sent after the request headers and
      // must be fed to the frame decoder like any other chunk.
      if (head && head.length > 0) socket.unshift(head)

      // Forward the real underlying reason alongside the coarse kind. The
      // panel used to show only "generic", which hid the actual failure (bad
      // cwd, PTY allocation error, missing binary, ...) from the user.
      const fail = (kind, error) => {
        const message = String(error?.message ?? error ?? '').trim()
        const payload = { t: 'error', kind }
        if (message !== '') payload.message = message
        try {
          socket.write(encodeFrame(OPCODES.text, Buffer.from(JSON.stringify(payload), 'utf8')))
          socket.end()
        } catch {
          socket.destroy?.()
        }
      }

      let resolved
      try {
        resolved = await resolve(request)
        diagnostic('resolved', resolved?.path ?? '(no path)')
      } catch (error) {
        diagnostic('failed', `resolve: ${String(error?.message ?? error)}`)
        fail(error?.name === 'CwdError' ? 'no-directory' : 'generic', error)
        return
      }

      try {
        await sessions.obtain(sessionKey, {
          cwd: resolved.path,
          cols: request.cols,
          rows: request.rows,
        })
        diagnostic('spawned', resolved.path)
      } catch (error) {
        const message = String(error?.message ?? error)
        diagnostic('failed', `spawn: ${message}`)
        const missing = /ENOENT|not found|ENOTFOUND|no such file/i.test(message)
        fail(missing ? 'not-found' : 'generic', error)
        return
      }

      const detach = sessions.attach(sessionKey, socket)
      void detach

      socket.write(encodeFrame(OPCODES.text, Buffer.from(JSON.stringify({
        t: 'hello',
        cwd: resolved.path,
        source: resolved.source,
      }), 'utf8')))

      // A reconnect gets one forced redisplay: the ±1 column round trip
      // fires SIGWINCH, and yazi repaints the whole screen on the real size.
      const { cols, rows } = request
      if (Number.isInteger(cols) && Number.isInteger(rows)) {
        socket.write(encodeFrame(OPCODES.text, Buffer.from(JSON.stringify({
          t: 'resync', cols, rows,
        }), 'utf8')))
      }
    },
  })
}

/** Anonymous client-report endpoint: the page cannot read the Host log. */
export const DIAG_PATH = '/dsh-yazi/diag'

/**
 * Register the client-report route and return its disposer.
 *
 * A browser that fails to open the socket has no way to tell the Host about it
 * (the socket is exactly what is broken), so this HTTP endpoint accepts the
 * page's own account of what it tried and records it in the same stage log.
 * Anonymous by design: it carries no secrets, only the URL and phase the page
 * already knows, and it is the only channel that survives a rejected upgrade.
 */
export function registerYaziDiagnosticRoute(ctx, diagnostic = () => {}) {
  return ctx.webServer.register({
    kind: 'exact',
    path: DIAG_PATH,
    auth: 'anonymous',
    handler(req, res) {
      let detail = '(unparseable)'
      try {
        const url = new URL(req.url ?? DIAG_PATH, 'http://dsh.invalid')
        const parts = []
        for (const [key, value] of url.searchParams) parts.push(`${key}=${value}`)
        detail = parts.join(' ')
      } catch {
        // Keep the fallback text; the report itself must never throw.
      }
      diagnostic('client', detail)
      res.writeHead(204, { 'cache-control': 'no-store' })
      res.end()
    },
  })
}
