# LESSONS

<!-- APPEND-ONLY LOG: 新条目插入到此行之后 -->
## LES-029 2026-11-28 终端右缘余量要按最宽字形算，一个 CJK 字占两格

给 TUI 的 PTY 宽度留安全余量时，按 1 个「列」算不够：CJK 汉字占 2 个单元格，若它正好落在预览区最后一列，第二格已在可视区外，整字消失——表现就是「上一行末尾少了一个字，跑到下一行」。余量至少按最宽字形（2 格）再留缓冲，本例取 3 列。诊断要记录 `gridCols / ptyCols / slack` 实测数字；否则每次裁字都只能靠猜列数，反复试错。
## LES-027 屏幕是否真的被画出来，只能靠读终端的屏幕缓冲区，不能靠"收到字节"

判断一个 TUI 重绘是否成功，`received > 0` 是不够的，甚至有 2045B 也可能画错地方。唯一可靠的断言是把字节喂给
**真实 xterm**（`@xterm/headless`）再读 buffer 逐行比对，尤其是"新开一个空白终端去接一块旧屏幕"这类场景。
两个必须记住的坑：① xterm 的 `write` 是异步的，读屏前要等它的回调，否则读到的是尚未 flush 的半屏；
② 造 E2E 假客户端时，帧的顺序必须和真实客户端一致——在 `resync` 之后立刻补发一次同尺寸 `size`，会把 ±1 列的
抖动抹平，让正确的实现看起来是坏的。先怀疑假客户端，再怀疑产品代码。

## LES-028 没被触发的分支等于不存在：死代码会掩盖两处 bug

`resync` 那条整屏重绘路径一直存在、也有测试，但它需要一个客户端从不发送的参数才能触发，所以从没跑过。
它同时掩盖了两件事：一是进程被杀后自然有完整首绘，没人发现重绘缺失；二是该分支里重复扣掉的列余量。
凡是有前置条件的路径，测试要断言"前置条件真的满足了"（这里：开连接的 query 里必须有 cols/rows），
而不是只测条件满足之后的内部逻辑。

## LES-026 WebSocket 的 close 帧等于「这次挂接结束」，不等于「进程该退出」

把 `close` 帧当成终止信号，会在「面板随标签卸载」这类最普通的交互里杀掉长驻进程——DSH 的 `conversation.view`
用 `{ only: viewId }` 渲染，切走即卸载、组件卸载即关 socket，于是每个标签切换都变成一次进程重启，
用户看到的现象是「状态被 reset」。凡是把 TUI/PTY 挂在某个视图上的插件，都要把两条通道分清楚：
挂接的断开交给 socket 的 close/error 事件去清理，进程的生死只由显式 kill、空闲回收或插件卸载决定。
验证时不能只断言「socket 关了」，必须断言「关 socket 之后同一个进程仍是活的，且重新挂接拿到的是同一个进程」，
并对着修复前的代码跑一遍确认用例会红——否则分不清是修复生效还是用例本来就恒绿。

## LES-025 2026-11-28 FitAddon 算出的列数不是「安全列数」，右缘要留余量

把 `term.cols` 直接当 PTY 列数发给 yazi，首个/最右一个字符会被容器裁掉。FitAddon 用分数 CSS 单元格宽度做 `floor`，xterm 却按设备像素取整绘制；字体若在挂载后才稳定，单元格会变宽，旧的列数就画到可视区之外。凡是把 xterm 网格尺寸同步给一个 TUI 进程，都要发 `cols - 1`（留一格余量），并在 `document.fonts.ready` 后再 fit 一次。验证时不能只断言「发出去的 cols 是数字」，要断言 PTY 网格像素宽严格小于可视区宽。
## LES-024 2026-11-28 xterm 的 open() 不会移动焦点，"点一下才灵"就是焦点没交出去

`term.open(el)` 只把 DOM 挂上去，`document.activeElement` 原地不动；键盘事件只发给聚焦元素，所以
面板看得见却"听不见"。鼠标点击之所以能修好，是因为点中了 xterm 的 `.xterm-helper-textarea`——
浏览器替我们补了 `focus()`。凡是嵌入 xterm 的视图，挂载后都要显式 `term.focus()`；验证时不要只看
"终端渲染出来了"，要断言 `activeElement` 是 `.xterm-helper-textarea`，并真的敲几个键看它们进的是
终端还是输入框。

## LES-022 2026-11-27 workingDirectory 不是"项目"，它是会被 Host 移动的游标

把 `ctx.workingDirectory.get(session)` 当作"这个会话的项目目录"来用，会在会话进入 worktree 后
立刻出错：`enter_worktree` 就是通过 `workingDirectory.set` 发布 `workspace-root/change` 来移动这个
目录的，所以它读到的是 `<checkout>/.agents/worktrees/<name>`。真正的项目锚点是
`SessionHeader.cwd` 与 `Workspace.sessionIds`（worktree 文档写明进入 checkout "does not change the
Session's original project"）。凡是"要展示/打开用户的项目"的地方，先读归属，再考虑这个游标。

## LES-023 2026-11-27 ctx.sessions.get() 只回答活动会话，冷会话会静默走兜底

`ctx.sessions.get(id)` 在会话没挂载时返回 `undefined`。把目录解析整段写在 `if (session !== undefined)`
里，看起来只是"少一个候选"，实际是冷会话重新打开时跳过工作区归属、退回实时投影，于是又打开 worktree——
表现和没修一样，但单元测试如果都传活会话就永远发现不了。判断归属时把 `sessionId` 单独传下去，
不要寄生于 session 对象是否可取。

## LES-020 2026-11-27 Schemastery 这个版本没有 z.literal，枚举要用 z.const

照现代 schema 库的直觉写 `z.union([z.literal('off'), ...])`，运行期直接 `TypeError: z.literal is not a function`，整个 Host 模块加载失败、所有测试一次性红掉。该版本（`schemastery 3.19.0`）的枚举常量叫 `z.const('off')`。另外 `Schema['~standard'].validate()` 要传**整个字段对象**（`{ telemetryLevel: 'off' }`），不能把单个值传进去——单独调用 `z.string().validate({})` 会误报 "expected string but got {}"，让人以为 schema 写错了。

## LES-021 2026-11-27 默认开的同意开关，浏览器端不能自己假设"开"

匿名统计默认开启这件事必须由 Host 的 Config 决定并下发。浏览器 `readPanelOptions()` 在文档未到达时一律读成 `off`：如果客户端自作主张把缺省显示成"同意"，就会出现 UI 说同意、Host 实际没发（或反过来）的错配。默认值的唯一真源是 `cordis.patch.yml` + `Config` schema。

## LES-019 2026-11-27 const 的 TDZ 错误只在真正执行时暴露

把一段用到 `t` 的代码插到 `const t = makeT(...)` 之前，模块加载不报错、
单元测试也全绿，但 `apply()` 一执行就 `ReferenceError: Cannot access 't'
before initialization`，整个插件静默失效。凡是在 `apply` 里增删语句，
都要在构建产物上真正调用一次 `apply()` 验证，而不是只看测试通过。


## LES-018 2026-11-27 终端的父元素不要留 padding

xterm 的 FitAddon 用**父元素**的 computed 高度算 rows；在父元素上加 padding
会让内容盒比测得的小，算出的 rows 多出不到一行，最后一行被裁成一半。把 padding
移到外层 stage，term 用 `inset:0` 铺满且自身无 padding，行数就正好。


## LES-017 2026-11-27 「有 schema 却没界面」先查渲染槽位

`cordis_inspect Config.listConfigs` 报 `status: schema` 只证明 schema 能被投影，
不代表 UI 会渲染它。判断配置界面是否存在，要查客户端是否注册了对应槽位
（`plugins.bundle.config` / `plugins.row.config` / `settings.section`），
以及该槽位的 key 是否与包名或行 id 一致。


## LES-016 2026-11-27 测试加载的是构建产物，不是源码

client 测试里 `loadPlugin()` 读的是 `client.js`（构建产物），而新增的
`loadAssets()` 读 `src/client/assets.js`。改了源码只跑测试会出现「实现明明写了却
失败」，因为产物没重建。改 client 源码后先 `make build` 再判断红绿。


## LES-015 2026-11-27 主题设置读 body.style，不读 getComputedStyle

ui-theme 写入并读取的都是 `document.body.style.getPropertyValue('--dsh-...')`。
自定义 UI 要与设置一致就跟这个来源；getComputedStyle 可作为兜底，但不要只用它，
否则在样式尚未落到计算值之前会拿不到用户选择。


## LES-014 2026-11-27 把 window 影子成 undefined 会让 xterm 直接炸

vendor 包装器为「不泄漏全局」写了 `const window = undefined`，结果 xterm 在模块
初始化时用 `('requestIdleCallback' in window)` 做特性检测，对 undefined 用 `in`
直接抛 TypeError；FitAddon 还依赖 `window.getComputedStyle`。表现是面板永远
「终端不可用」，且因为 throw 发生在 mount 之前，宿主与客户端都没有任何日志。
教训：第三方 UMD 需要的浏览器全局不能影子成 undefined；要阻止全局写入，靠
CommonJS 分支（module/exports 存在时 UMD 不会写 global）即可。


## LES-013 2026-11-27 绝不要展开 Context

为了塞一个额外字段写了 `{ ...ctx, diagnostic }`，插件直接激活失败：
`TypeError: Cannot read properties of undefined (reading 'registerUpgrade')`。
Cordis 的 Context 把服务挂在原型链上，展开只复制自有属性。要额外参数就加函数形参，
不要复制 Context。


## LES-012 2026-11-27 沙箱内的自测写入不能代表宿主能写

验证「落盘日志」时，我在 bash 里写 `~/.dsh/log/` 被沙箱静默拒绝（catch 吞掉了），
看起来像代码没生效。诊断文件应放在双方都能访问的位置（如 `$TMPDIR`），
并在宿主进程里再确认一次实际路径。



## LES-011 2026-11-27 shell 里能跑不代表 GUI 子进程找得到

`command -v yazi` 在终端里返回 `/opt/homebrew/bin/yazi`，但 DSH 作为 GUI 应用
从 Finder 启动时子进程 PATH 没有 Homebrew 目录。凡是插件要通过 PATH 启动外部
二进制，都要准备绝对路径回退，或让用户显式配置绝对路径。

## LES-009 2026-11-27 界面显示原始 i18n key 说明字典根本没注册上

看到 `nav` / `panel.errorGeneric` 这种原始 key，第一反应是「少翻译」，实际是
`locale.register` 参数形状错了：`bind()` 查不到就返回 key 本身，不报错也不 warning。
排查要看安装的 shipped 插件源码里 `locale.register(NS, {...})` 的真实调用，不要猜
API 形状。契约：`{ en: {...}, zh: {...} }` + 扁平点号 key。

## LES-010 2026-11-27 自定义 CSS 颜色 token 要先确认存在

DSH 的 CSS 变量是 `--dsw-alias-*`（`label-primary`/`bg-layer-1`/`border-l1` 等），
不是 `--dsw-alias-text-primary` 之类。写错 token 不报错，只静默用 fallback；深色
fallback 在浅色主题下就是白底白字。写之前用 `Theme.listTokens`（cordis_inspect）
或读 `dsh-client-ui-theme/src/styles/design-platform.css` 核对。字体 token 是
`--dsw-font-family` / `--ds-font-family-code`。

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

## LES-005 2026-11-27 GUI 的 CSP 没有 `unsafe-eval`，UMD 内联必须拼代码

`curl -D -` 看首页响应头：

```
content-security-policy: default-src 'none'; script-src 'self' 'unsafe-inline';
  style-src 'unsafe-inline'; connect-src 'self'; ...
```

没有 `'unsafe-eval'`，所以 `new Function(umdSource)` 会被浏览器拦掉。要内联一个
UMD 包，把它当**代码**拼进作用域，并在该作用域里放 `module`/`exports`/`define`。
`connect-src 'self'` 对同源 `ws://` 同样成立，WebSocket 不需要额外放行。

## LES-006 2026-11-27 测试替身里的 TDZ 会伪装成产品 bug

`fakeHandle()` 里 `done: new Promise(r => { handle._resolveDone = r })` —— 对象字面量
求值时 `handle` 还在暂时性死区，Promise 执行器同步抛 `ReferenceError`，变成
**rejected** 的 `done`。注册表把 rejection 当成「PTY 立刻退出」→ 条目被删 →
后续 12 个测试报 `attach: no live session`，看起来像注册表写错了。

修法：先声明 `let resolveDone`，用外部变量接住 resolver，再构造对象。

## LES-007 2026-11-27 帧解码器要能区分方向

客户端帧必须带掩码，服务端帧不带。测试里用同一个 `FrameParser` 去解服务端写出的
帧会报 `client frame is not masked`。给解析器加 `requireMask` 选项（默认 true 守
服务端入口，测试里传 false 解自己的输出），比写两份解码器简单。

## LES-008 2026-11-27 UMD 导出可能是命名空间对象，不是类

`@xterm/addon-fit` 的 `module.exports` 是 `{ FitAddon }` 而不是 `FitAddon` 本身。
`@xterm/xterm` 同样是 `{ Terminal }`。取用时要 `ns.X ?? ns`，否则
`new FitAddon()` 报 "not a constructor"。
