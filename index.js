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
import z from '@deepseek-ai/schemastery'
import { stat } from 'node:fs/promises'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { YaziSessions } from './src/host/pty.js'
import { registerYaziRoute, makeDirectoryResolver, registerYaziDiagnosticRoute } from './src/host/route.js'

export const inject = ['subprocess', 'webServer', 'sessions', 'workingDirectory', 'workspaceRegistry']

const DEFAULTS = {
  yaziPath: 'yazi',
  extraArgs: [],
  cols: 100,
  rows: 30,
  idleMinutes: 30,
  maxSessions: 8,
  editor: undefined,
  // Panel behaviour, read by the browser half through `configForms`.
  takeoverShortcut: false,
  fullScreen: false,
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

/**
 * Settings document served under this plugin's `dsh-yazi` namespace.
 *
 * Every field is volatile: the browser half mirrors them through
 * `configForms`, and flipping one must take effect without restarting the
 * Host or the PTY that is already running.
 */
export const Config = z.object({
  yaziPath: z.string().default(DEFAULTS.yaziPath).description('yazi 可执行文件路径（裸名称按 PATH 查找，找不到会回退到 Homebrew 常见位置）'),
  extraArgs: z.array(z.string()).default([]).description('附加给 yazi 的命令行参数'),
  cols: z.number().step(1).min(20).max(500).default(DEFAULTS.cols).description('首次打开时的终端列数'),
  rows: z.number().step(1).min(5).max(300).default(DEFAULTS.rows).description('首次打开时的终端行数'),
  idleMinutes: z.number().step(1).min(0).max(720).default(DEFAULTS.idleMinutes).description('空闲多少分钟后结束 yazi 进程（0 = 永不回收）'),
  maxSessions: z.number().step(1).min(1).max(32).default(DEFAULTS.maxSessions).description('同时保留的 yazi 进程上限'),
  editor: z.string().default('').description('传给 yazi 的 EDITOR（留空 = 沿用环境变量）'),
  takeoverShortcut: z.boolean().default(DEFAULTS.takeoverShortcut).volatile()
    .description('Yazi 标签可见时，用 ⌘P / Ctrl+P 打开 yazi，而不是「文件」面板'),
  fullScreen: z.boolean().default(DEFAULTS.fullScreen).volatile()
    .description('让 yazi 占满整个会话区域（隐藏输入框等编辑元素，标签栏保留以便切回）'),
})

/**
 * Read a boolean that may be a cordis Volatile wrapper.
 * Volatile fields validate to `{ get() }` so the Host can read the live value
 * without restarting the plugin; a plain literal is accepted too.
 */
function boolOf(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get() === true
    } catch {
      return false
    }
  }
  return value === true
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
    takeoverShortcut: boolOf(raw.takeoverShortcut),
    fullScreen: boolOf(raw.fullScreen),
  }
}

/**
 * Common install locations used when the bare `yazi` name is not on PATH.
 * A macOS GUI app launched from Finder inherits a minimal PATH (usually just
 * /usr/bin:/bin) that omits Homebrew, even though yazi is installed there.
 */
const Yazi_FALLBACKS = [
  '/opt/homebrew/bin/yazi',  // Apple Silicon Homebrew
  '/usr/local/bin/yazi',     // Intel Homebrew / manual install
]

/**
 * Build a resolver that first asks DSH's subprocess service and, when a bare
 * command name is not on PATH, probes the standard absolute install paths.
 * An explicit configured path is never second-guessed.
 */
export function makeExecutableResolver({ resolveExecutable, stat, yaziPath }) {
  return async function resolve() {
    try {
      return await resolveExecutable(yaziPath)
    } catch (error) {
      // Only fall back for a bare command name; an explicit path that fails
      // should stay a loud configuration error.
      if (yaziPath.includes('/')) throw error
      for (const candidate of Yazi_FALLBACKS) {
        try {
          const info = await stat(candidate)
          if (typeof info?.isFile === 'function' ? info.isFile() : true) return candidate
        } catch {
          // Not installed here; try the next location.
        }
      }
      throw error
    }
  }
}

/**
 * Append one diagnosis line to a temp file the user can read back.
 * The panel can only show what reached the browser; a failure inside the
 * Host (PATH, cwd, PTY allocation) otherwise leaves no trace anywhere.
 */
export function makeDiagnosticLog(file = join(tmpdir(), 'dsh-yazi.log')) {
  return function diagnostic(stage, detail) {
    try {
      appendFileSync(file, `${new Date().toISOString()} ${stage} ${detail ?? ''}\n`)
    } catch {
      // Diagnosis must never break the terminal it is reporting on.
    }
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
    const diagnostic = makeDiagnosticLog()
    // Proves from the Host process that the log is writable and where it lands.
    diagnostic('plugin', `activated yaziPath=${options.yaziPath}`)
    const resolveExecutable = makeExecutableResolver({
      resolveExecutable: (name) => ctx.subprocess.resolveExecutable(name),
      stat,
      yaziPath: options.yaziPath,
    })
    const spawnTerminal = async (spec) => {
      let executable
      try {
        executable = await resolveExecutable()
        diagnostic('executable', executable)
      } catch (error) {
        diagnostic('failed', `resolveExecutable: ${String(error?.message ?? error)}`)
        throw error
      }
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
    // Never spread the Context: its services live on the prototype chain, so
    // a spread copy has no registerUpgrade and the plugin fails to activate.
    const disposeDiag = registerYaziDiagnosticRoute(ctx, diagnostic)
    const disposeRoute = registerYaziRoute(ctx, sessions, makeDirectoryResolver(ctx), diagnostic)
    return () => {
      disposeDiag()
      disposeRoute()
      void sessions.terminateAll()
    }
  }, 'yazi: pty route and registry')
}
