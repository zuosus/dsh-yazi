# dsh-yazi

![dsh-yazi hero](./hero-yazi.png)

在会话顶部的视图 tab 行（`对话` 和 `轨迹` 旁边）新增一个 **Yazi** 标签，通过
`conversation.view` 插槽注入。选中后会打开一个真正的 PTY，在里头运行本机的
`yazi` 文件管理器，工作目录为**该会话所属的工作区路径**。

这里刻意不用会话的实时 workingDirectory：进入 worktree 会把那个目录移动成
`<checkout>/.agents/worktrees/<name>`，而项目本身仍是工作区路径。面板是项目的
视图，所以打开工作区；实时目录只在会话没有工作区记录时兜底。

## 工作原理

```
浏览器 / 桌面页面              Host（本插件）
┌────────────────────┐   ws      ┌──────────────────────────────┐
│ conversation.view  │           │ webServer.registerUpgrade    │
│  tab: Yazi（顺序 12）         │   /dsh-yazi/pty（必需）        │
├────────────────────┤  ───────► │   ├ attach(socket, {sid})    │
│ yazi view          │  ◄─────── │   └ YaziSessions.obtain(sid) │
│  xterm.js + fit    │  二进制   │        └ subprocess          │
│                    │  帧       │          .spawnTerminal(yazi)│
└────────────────────┘           └──────────────────────────────┘
```

- **二进制帧**承载 PTY 原始字节流，由 xterm.js 解码，因此插件不会对 UTF-8
  序列造成任何拆分。
- **文本帧**承载控制消息：按键、窗口大小调整、退出、ping。
- **每个会话一个 PTY**，以会话 id 为键。WebSocket 连接只是「附着」在这个
  PTY 上：关闭或切走面板只是断开连接，并不会杀掉 yazi，所以目录和选中项在
  来回切换视图后依然保留。重新连接时会触发一次 ±1 列的尺寸往返，从而发出
  `SIGWINCH`，让 yazi 重绘整个屏幕。
- 没有附着连接的会话会在 `idleMinutes`（默认 30 分钟，设为 `0` 表示禁用）
  后被回收。工具栏可以显式退出 yazi，卸载插件时会终止所有会话。

## 刷新 / 退出 / 卸载的区别

| 操作 | 效果 |
|---|---|
| 切换到其他视图 tab | 断开 WebSocket；yazi 继续运行 |
| 切回 Yazi tab | 重新附着，yazi 重绘，目录不变 |
| 工具栏 **重新打开** | 杀掉本会话的 PTY 并新建一个 |
| 工具栏 **结束 yazi** | 终止 PTY；面板会提供「重新打开」 |
| 闲置超过 `idleMinutes` | PTY 被终止，下次访问重新开始 |
| 禁用 / 卸载插件 | 终止所有 PTY，注销路由 |

## 配置

默认值在 `cordis.patch.yml` 中设置；可在插件配置行里覆盖。

| 键 | 默认值 | 含义 |
|---|---|---|
| `yaziPath` | `yazi` | `PATH` 中的可执行文件名，或绝对路径 |
| `extraArgs` | `[]` | 传给 yazi 的额外参数 |
| `cols` / `rows` | `100` / `30` | 面板自适应尺寸前的初始 PTY 大小 |
| `idleMinutes` | `30` | 无附着连接的 PTY 闲置多久后回收；`0` 表示禁用 |
| `maxSessions` | `8` | 存活 PTY 数量上限；淘汰最久未使用的未附着会话 |
| `editor` | 未设置 | 在 yazi 内导出为 `EDITOR` 的值 |
| `telemetryLevel` | `daily` | 匿名安装 + DAU 统计：`daily`（开，默认）、`install`（仅首次）、`off`（永不） |

## 匿名统计（安装量 + DAU）

插件详情页的 **Yazi 面板** 区域有一个 **允许匿名统计** 开关，**默认开启**。
关闭会写入 `telemetryLevel: off`，并彻底停止上报：不读、不建状态文件，也不发任何请求。

开启时，Host 每当地日（`Asia/Shanghai`）向 dsh-decision-engine 相同的采集端
`https://dsh.zuos.us/api/e` 上报一次：

- 首次运行发送 `install` 事件；之后每天发送一次 `heartbeat`，即一个日活；
- 上报内容只有随机 UUIDv4 安装 id、插件版本、系统与 CPU 架构以及事件种类。
  **不包含**任何路径、文件名、会话内容或 API key；
- 状态文件为 `<DSH_HOME>/plugins/dsh-yazi/analytics.json`（删除它即可换一个新的匿名 id）。
  每个当地日最多计一次；任何失败都不会影响插件运行。

## 要求与限制

- **必须已安装 yazi**（`brew install yazi`）并位于 Host 的 `PATH` 中，
  否则需通过 `yaziPath` 指定其路径。若找不到，面板会提示
  `yazi was not found on the host`。
- **页面必须能直连 Host**。终端 socket 需要同源的会话 cookie 以及 Host 源；
  已验证可用的方式是 HTTP GUI：`http://127.0.0.1:<port>`。打包后的桌面页面
  由 `dsh-app://app` 提供，只有在 shell 改写 Origin 并转发 socket 时才能工作，
  此处未做验证，因此请将浏览器 GUI 视为受支持的访问方式。
- **yazi 以你自己的身份运行，不受 DSH 文件沙箱限制**。这是有意为之：被限制在
  单个工作区内的文件管理器无法正常工作。路由在分配任何资源前都要求认证。
- yazi 会读取你自己的 `~/.config/yazi`。如果该配置有错误，yazi 自身的错误
  对话框会出现在面板里——这些文字来自 yazi，而非本插件。
- 面板显示的是实际打开的目录，因此即便目录被静默替换，也能看出来，而不是
  凭假设判断。

## 开发

```sh
make build   # 重新生成 vendor.js + client.js
make test    # node --test
make check   # build + test
```

设计说明见 `DECISIONS.md`，踩过的坑见 `LESSONS.md`。
