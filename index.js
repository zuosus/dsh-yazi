/**
 * Host half of the Yazi panel plugin.
 *
 * Registers one HTTP upgrade route (`/dsh-yazi/pty`) that bridges a browser
 * WebSocket to a real PTY running the local yazi, and a registry that keeps
 * one yazi process per session so switching panels never loses state.
 *
 * The browser half (`client.js`) draws the sidebar row and the terminal panel;
 * it cannot reach Host services directly, so every byte crosses this route.
 *
 * Known limitation, by design: `spawnTerminal` runs yazi as the user without
 * the DSH file sandbox — a file manager that could not leave the workspace
 * would be useless. The route requires authentication and only ever spawns the
 * configured yazi binary.
 */
import { YaziSessions } from './src/host/pty.js'
import { registerYaziRoute, makeDirectoryResolver } from './src/host/route.js'

export const inject = ['subprocess', 'webServer', 'sessions', 'workingDirectory', 'workspaceRegistry']

const DEFAULTS = {
  yaziPath: 'yazi',
  extraArgs: [],
  cols: 100,
  rows: 30,
  idleMinutes: 30,
  maxSessions: 8,
  editor: undefined,
}

function positive(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** Zero is meaningful here (disables the idle reaper). */
function nonNegative(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/** Normalize the patch row's config into spawn-ready values. */
export function normalizeConfig(raw = {}) {
  const extraArgs = Array.isArray(raw.extraArgs)
    ? raw.extraArgs.filter(item => typeof item === 'string')
    : DEFAULTS.extraArgs
  const yaziPath = typeof raw.yaziPath === 'string' ? raw.yaziPath.trim() : ''
  const editor = typeof raw.editor === 'string' ? raw.editor.trim() : ''
  return {
    yaziPath: yaziPath.length > 0 ? yaziPath : DEFAULTS.yaziPath,
    extraArgs,
    cols: Math.round(positive(raw.cols, DEFAULTS.cols)),
    rows: Math.round(positive(raw.rows, DEFAULTS.rows)),
    idleMinutes: nonNegative(raw.idleMinutes, DEFAULTS.idleMinutes),
    maxSessions: Math.round(positive(raw.maxSessions, DEFAULTS.maxSessions)),
    editor: editor.length > 0 ? editor : undefined,
  }
}

/**
 * Attach the upgrade route and the PTY registry to the plugin context.
 * @param {import('@deepseek-ai/cordis').Context} ctx The Host plugin context.
 * @param {object} config The patch row's config (see normalizeConfig).
 */
export function apply(ctx, config) {
  const options = normalizeConfig(config)

  ctx.effect(() => {
    const spawnTerminal = async (spec) => {
      const executable = await ctx.subprocess.resolveExecutable(options.yaziPath)
      return ctx.subprocess.spawnTerminal({
        ...spec,
        argv: [executable, ...options.extraArgs],
        env: options.editor ? { EDITOR: options.editor } : undefined,
      })
    }
    const sessions = new YaziSessions({
      spawnTerminal,
      config: {
        argv: [options.yaziPath],
        cols: options.cols,
        rows: options.rows,
        idleMs: options.idleMinutes > 0 ? options.idleMinutes * 60_000 : 0,
        maxSessions: options.maxSessions,
      },
    })
    const disposeRoute = registerYaziRoute(ctx, sessions, makeDirectoryResolver(ctx))
    return () => {
      disposeRoute()
      void sessions.terminateAll()
    }
  }, 'yazi: pty route and registry')
}
