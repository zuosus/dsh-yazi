# dsh-yazi

![dsh-yazi hero](./hero-yazi.png)

[中文文档](./README.zh.md)

Adds a **Yazi** tab to the session's view tab row — beside `对话` and `轨迹` —
via the `conversation.view` slot. Selecting it renders the real local `yazi`
file manager in a genuine PTY, rooted at the workspace the session belongs to.

That is deliberately **not** the session's live working directory: entering a
worktree moves that directory into `<checkout>/.agents/worktrees/<name>`, while
the project itself stays the workspace path. The panel is a view of the
project, so it opens the workspace; the live directory is only a fallback for a
session with no workspace record.

## How it works

```
browser / desktop page              Host (this package)
┌────────────────────┐   ws      ┌──────────────────────────────┐
│ conversation.view  │           │ webServer.registerUpgrade    │
│  tab: Yazi (order 12)          │   /dsh-yazi/pty (required)   │
├────────────────────┤  ───────► │   ├ attach(socket, {sid})    │
│ yazi view          │  ◄─────── │   └ YaziSessions.obtain(sid) │
│  xterm.js + fit    │  binary   │        └ subprocess          │
│                    │  frames   │          .spawnTerminal(yazi)│
└────────────────────┘           └──────────────────────────────┘
```

- **Binary frames** carry raw PTY bytes. xterm.js decodes them, so no byte of a
  UTF-8 sequence is ever split by the plugin.
- **Text frames** carry control messages: keystrokes, resize, quit, ping.
- **One PTY per session** keyed by session id. A WebSocket socket is only an
  attachment: closing or switching the panel detaches without killing yazi, so
  the directory and selection survive a trip to the conversation and back.
  A reconnected socket triggers one ±1 column resize round trip, which fires
  `SIGWINCH` and makes yazi repaint the whole screen.
- Unattached sessions are reclaimed after `idleMinutes` (default 30, `0`
  disables the reaper). The toolbar can quit yazi explicitly, and unloading the
  plugin terminates every session.

## Refresh vs quit vs unload

| Action | Effect |
|---|---|
| Switch to another view tab | Socket detaches; yazi keeps running |
| Come back to the Yazi tab | Reattach, yazi repaints, same directory |
| Toolbar **Reopen** | Kill this session's PTY and start a fresh one |
| Toolbar **Quit yazi** | Terminate the PTY; the panel offers Reopen |
| Idle past `idleMinutes` | PTY terminated, next visit starts fresh |
| Disable/uninstall plugin | Every PTY terminated, route unregistered |

## Configuration

`cordis.patch.yml` sets the defaults; override them in the plugin row.

| Key | Default | Meaning |
|---|---|---|
| `yaziPath` | `yazi` | Executable name on `PATH`, or an absolute path |
| `extraArgs` | `[]` | Extra argv passed to yazi |
| `cols` / `rows` | `100` / `30` | Initial PTY size before the panel fits itself |
| `idleMinutes` | `30` | Reclaim an unattached PTY after this long; `0` disables |
| `maxSessions` | `8` | Cap on live PTYs; the least recently used unattached one is evicted |
| `editor` | unset | Value exported as `EDITOR` inside yazi |
| `telemetryLevel` | `daily` | Anonymous install + DAU statistics: `daily` (on, default), `install` (first run only), `off` (never) |

## Anonymous statistics (install + DAU)

The detail page's **Yazi panel** section has an **Allow anonymous usage statistics**
switch, **on by default**. Turning it off writes `telemetryLevel: off` and stops
all reporting: no state file is read or created and no request is made.

When on, the Host fires one anonymous report per local day (`Asia/Shanghai`)
to the same collector `dsh-decision-engine` uses (`https://dsh.zuos.us/api/e`):

- the first run sends an `install` event; later days send a `heartbeat` event
  that counts as one daily active user;
- payload contains only a random UUIDv4 install id, plugin version, OS, CPU
  architecture and the event kind. **No paths, file names, session content or
  API keys** are sent;
- the state file is `<DSH_HOME>/plugins/dsh-yazi/analytics.json` (delete it to
  start with a fresh anonymous id). A day is counted at most once; failures
  never block the plugin.

## Requirements and limits

- **yazi must be installed** (`brew install yazi`) and on the Host's `PATH`,
  or `yaziPath` must point at it. Without it the panel reports
  `yazi was not found on the host`.
- **The page must reach the Host directly.** The terminal socket needs the
  same-origin session cookie and a Host origin; the HTTP GUI at
  `http://127.0.0.1:<port>` is the verified path. The packaged desktop page is
  served from `dsh-app://app`, which only works if the shell forwards the socket
  with a rewritten Origin — untested here, so treat the browser GUI as the
  supported surface.
- **yazi runs as you, outside the DSH file sandbox.** That is deliberate: a
  file manager confined to one workspace cannot do its job. The route requires
  authentication before it allocates anything.
- yazi reads your own `~/.config/yazi`. If that configuration has an error,
  yazi's own error dialog appears inside the panel — that text comes from yazi,
  not from this plugin.
- The panel toolbar shows the directory it actually opened, so a silently
  substituted directory is visible rather than assumed. It never shows the
  live working directory, which can differ when a worktree is checked out.

## Development

```sh
make build   # regenerate vendor.js + client.js
make test    # node --test
make check   # build + test
```

Design notes live in `DECISIONS.md`; hard-won traps in `LESSONS.md`.
