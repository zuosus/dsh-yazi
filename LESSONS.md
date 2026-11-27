# LESSONS

<!-- APPEND-ONLY LOG: 新条目插入到此行之后 -->

## LES-001 2026-11-27 yazi 的 `--help` 会因缺 PTY 直接失败

`yazi --help` 报 `Error: Inappropriate ioctl for device (os error 25)`。
探测「装没装 yazi」不能用跑 `--help`，要用 `ctx.subprocess.resolveExecutable('yazi')`
或绝对路径 `stat`。顺带：`script -q /dev/null yazi` 在受限沙箱里也失败
（`openpty: Operation not permitted`），验证 PTY 行为要用 DSH 自己的终端会话。

## LES-002 2026-11-27 本机 yazi 主题配置本身有错

`~/.config/yazi/theme.toml` 把 `"$schema"` 当成主题键，yazi 启动时报
`Theme load failed … must be 1-20 characters in kebab-case`。
这不影响 yazi 可用，但面板会原样显示这条提示；排障时别误判成插件问题。

## LES-003 2026-11-27 ASAR 里的文件只能用 read 工具或 Electron runtime 访问

`ls`／`cat`／`grep`／`glob` 都无法穿过 `app.asar`。读安装树文档要用 `read` 工具，
跑脚本要用 `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" -e '...'`。
据此定位了 `spawnTerminal` 的 spec 字段名（`cols`/`rows` 分开、`terminalType` 才是 TERM）。

## LES-004 2026-11-27 Host 前端 origin 是 `dsh-app://app`

桌面壳把页面挂在 `dsh-app://app`，所以客户端拼 WebSocket 地址时必须优先用
`window.__DSH_TRANSPORT__.streamBaseUrl`，不能直接用 `location.origin`。
HTTP 场景下没有这个全局，回退到 `location.origin`。
