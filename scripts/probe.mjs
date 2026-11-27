#!/usr/bin/env node
// Smoke-test the running GUI's Yazi upgrade route without a browser.
//
// Two checks, both meaningful:
//   1. No credentials  -> the route must answer 401, proving it is registered
//      and admission is enforced (an unregistered path destroys the socket
//      with no response at all).
//   2. With credentials -> a real 101 handshake. The cookie is the GUI's own
//      session cookie, which this script cannot mint; pass it explicitly with
//      --cookie, or read it from a logged-in browser.
//
// Usage:
//   node scripts/probe.mjs                     # 401 check against 127.0.0.1:59580
//   node scripts/probe.mjs --url http://host:port
//   node scripts/probe.mjs --cookie 'name=value'   # also attempt the 101
//   node scripts/probe.mjs --sid <sessionId> --cwd /path

import { createHash, randomBytes } from 'node:crypto'
import net from 'node:net'

function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}

const base = new URL(arg('url', 'http://127.0.0.1:59580'))
const cookie = arg('cookie', undefined)
const sid = arg('sid', undefined)
const cwd = arg('cwd', undefined)
const path = '/dsh-yazi/pty'

/** Perform a raw HTTP upgrade request and report the status line. */
function attempt(withCookie) {
  return new Promise((resolve) => {
    const key = randomBytes(16).toString('base64')
    const socket = net.connect({
      host: base.hostname,
      port: Number(base.port || 80),
    })
    let buffer = ''
    let settled = false

    const finish = (result) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch { /* already gone */ }
      resolve(result)
    }

    socket.setTimeout(6000, () => finish({ status: 'timeout', body: buffer }))

    socket.on('connect', () => {
      const params = new URLSearchParams()
      if (sid) params.set('sid', sid)
      if (cwd) params.set('cwd', cwd)
      params.set('cols', '100')
      params.set('rows', '30')
      const lines = [
        `GET ${path}?${params.toString()} HTTP/1.1`,
        `Host: ${base.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        'Origin: ' + base.origin,
      ]
      if (withCookie && cookie) lines.push('Cookie: ' + cookie)
      socket.write(lines.join('\r\n') + '\r\n\r\n')
    })

    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1')
      const statusLine = buffer.split('\r\n')[0]
      if (/^HTTP\/1\.1 101/.test(statusLine)) {
        // Verify the accept token against the key we sent.
        const expected = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
        const match = /sec-websocket-accept:\s*(\S+)/i.exec(buffer)
        finish({
          status: '101',
          acceptOk: match !== null && match[1] === expected,
        })
        return
      }
      if (/^HTTP\/1\.1 /.test(statusLine) && buffer.includes('\r\n\r\n')) {
        finish({ status: statusLine.trim(), body: buffer.slice(buffer.indexOf('\r\n\r\n') + 4) })
      }
    })
    socket.on('error', (error) => finish({ status: 'error', body: String(error.message) }))
    socket.on('close', () => finish({ status: buffer === '' ? 'closed-no-response' : 'closed', body: buffer }))
  })
}

console.log(`target: ${base.origin}${path}`)

const anonymous = await attempt(false)
console.log(`anonymous: ${anonymous.status}`)
if (anonymous.status !== 'HTTP/1.1 401 Unauthorized') {
  console.log('  NOTE: expected 401. An unregistered upgrade path closes with no')
  console.log('        response at all, so any other status means the route is not')
  console.log('        the one answering — check that the plugin is enabled.')
}

if (cookie !== undefined) {
  const authenticated = await attempt(true)
  console.log(`authenticated: ${authenticated.status}` +
    (authenticated.status === '101' ? ` (accept token ok: ${authenticated.acceptOk})` : ''))
  if (authenticated.status !== '101') {
    console.log('  body:', String(authenticated.body).slice(0, 300))
  }
} else {
  console.log('authenticated: skipped (pass --cookie to test the 101 handshake)')
}
