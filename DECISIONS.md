# DECISIONS

<!-- APPEND-ONLY LOG: 新条目插入到此行之后 -->
## DEC-034 2026-11-29 client.js 整体包进 IIFE，不再占用页面全局名

Host 把 `client.js` 当 classic script 下发，并把多个插件的 bundle 拼进同一个 combo script，所以拼接产物里每个顶层 `const`/`function` 都是页面级绑定：同名 `const` 会让后加载的整段脚本 `SyntaxError`（该批插件静默消失），同名 `function` 会静默覆盖先加载的实现。四个源文件本来只需要彼此可见，不需要页面可见。

- 构建脚本在拼接结果外包一层 `(() => { … })()`；`main.js` 的 `window.__ModuleLoader__.load` 仍在 IIFE 内执行，factory 照旧闭包到 `loadXterm`/`mountYaziTerminal` 等 30 个名字，行为不变。
- 只有模块注册保持全局，因为那是 loader 必须看见的唯一入口。
- 测试：新增 `test/bundle.test.js`，从产物里扫描全部顶层声明并逐个断言 `typeof name === 'undefined'`；对未包装的 0.2.4 产物这条用例会红（已验证），包装后绿。原来依赖「截取 `__ModuleLoader__` 之前片段」的两条 vendor 用例改为按 section 标记提取并单独求值。

## DEC-033 2026-11-28 右缘仍裁一个汉字：余量加到 3 列并记录实测数字

用户复报：DEC-030 的 1 列余量把裁剪从两个汉字减到一个，但仍缺字——`wall_ms` 表格行末是 `最慢，`，下一行开头的高亮 `须` 之前应是 `必`，却没显示。

- **为什么 1 列不够**：一个 CJK 字占 **2 个单元格**。余量只有 1 列时，若一个宽字正好落在预览区最后一列，它需要的第二格已在可视区之外，于是整字被丢。真 PTY（node-pty 起真 yazi + glow -w=$w）复现确认：这是宽字落在边界的裁剪，不是字体加载竞态。
- **余量改为 3 列**：`PTY_COLUMN_SLACK` 从 1 增到 3，给宽字及其换行留足缓冲。Playwright + 真 xterm 实测三种视口宽度下，PTY 网格比可视区窄约 23px（3 格），足以容纳边界上的宽字。
- **记录实测数字**：`connecting` 诊断现在带 `gridCols / ptyCols / slack`。万一再裁字，日志会立刻告诉我们是网格、余量还是 PTY 宽度漂移，不必再次盲猜。
- **测试**：断言直接从源码读 `PTY_COLUMN_SLACK`（不再硬编码 1），并明确要求余量 ≥2；`make check` 200 条全绿。版本不变。
## DEC-032 2026-11-28 重挂时补发 cols/rows 才让 resync 生效，并修掉重复的列余量

用户在 DEC-031 修复后报告第二层症状：切回来状态确实保住了，但整屏全黑，只有按 `hl` 移动光标时被碰到的那几行才重绘。

- **根因：`resync` 从来没被发出过。** 路由只在升级请求的 query 里带整数 `cols`/`rows` 时才回 `resync`，
  而客户端 `socketUrl(query)` 只传了 `sid`（见 `main.js` 的 `query: { sid: sessionId }`），于是那条整屏重绘路径是死代码。
  第一层 bug 存在时它被掩盖了：切标签会杀掉 yazi，下次得到的是全新进程的完整首绘，没人需要 resync。
  DEC-031 让进程活下来之后，重挂拿到的是一个"已经画过、且屏幕内容只在旧 xterm 里"的 yazi，新 xterm 是空白，
  而 Host 又不发 resync → 全黑，直到按键触发局部重绘。这与用户描述逐字吻合。
- **修复一：开连接时就带上尺寸。** `terminal.js` 在构建 URL 前先 `fitQuietly()`，把 `term.cols - 1`、`term.rows`
  写进 query，路由因此能发 `resync`。
- **修复二：resync 不再重复扣列余量。** 原先 `safeCols = cols - PTY_COLUMN_SLACK`，而 `cols` 已经是客户端扣过余量的
  PTY 宽度；修一之后每次重挂都会再多扣一列，悄悄把 PTY 变窄、抵消 DEC-030 的一列纪律。现在 `resync` 原样采用
  上报宽度，只做 ±1 列抖动：`cols → cols - 1 → cols`。
- **验证方式（关键）**：不能只看"收到字节"。用 `@xterm/headless` 在两侧各建一个**真实 xterm**，第二个从空白开始，
  经真实路由 + 真实 `YaziSessions` + 真实 PTY + 真实 yazi 驱动，然后**逐行比对两块屏幕**：30 行全非空、逐行一致，
  共 6/6 通过。测试过程中两个坑值得记：xterm 的 `write` 是异步的，读屏前必须等回调；以及 in-harness 若在 resync
  之后立刻再发一次同尺寸，会把 ±1 列抖动抹平，从而假性失败（这正是真实客户端不会做的顺序，因为 `onopen` 先于 resync）。
- **测试先行**：`test/terminal.test.js` 新增/重写 4 条（开连接 query 必须带 cols/rows、connecting 上报的 URL 同时带
  sid/cols/rows、resync 只抖一列并回到上报宽度、resync 不得二次扣余量），并把 `socketUrl` 测试桩改成真实反射 query
  （否则新用例观察不到 URL）。先确认全红，改后 `make check` 200 条全绿。
- **代价**：客户端 2 处（开连接带尺寸、resync 去重扣列）；无协议、路由、配置变化。每个重挂多一次 `fitQuietly()`，
  本来就要在字体就绪后做一次，成本可忽略。
- 版本不变（补丁级修复，随下次发布）。

## DEC-031 2026-11-28 浏览器关闭 socket 只结束挂接，绝不再顺带终止 yazi

用户报告：在 yazi 标签里移动光标、进入子目录，切到别的标签再切回来，yazi 像被 reset 一样回到工作区第一个条目。
README 的表格本来承诺「Switch to another view tab → Socket detaches; yazi keeps running」，实际行为与文档相反。

- **根因在 Host 的 close 分支**：`YaziSessions._dispatchFrame` 收到 WebSocket `close` 帧时，除了回 echo 还调用
  `this._terminate(entry)`。DSH 的 `conversation.view` 槽用 `{ only: viewId }` 渲染（切走即卸载），
  面板卸载时 `terminal.dispose()` 执行 `socket.close(1000, 'panel closed')`，于是每次切标签都真的 kill 掉了 PTY。
  下次切回来，`obtain()` 找不到活会话 → 重新 spawn 一个 yazi，cwd 仍是工作区根、光标回到第一个条目。
- **日志证据**：`$TMPDIR/dsh-yazi.log` 里 session `48392126…` 一个会话留下 21 组 connect→spawn 记录，
  即 21 次切标签 = 21 个 yazi 进程，这与「一会话一 PTY」的设计直接矛盾。
- **修复**：close 帧只回 echo + `socket.destroy()`，挂接由 `attach()` 的 close 监听摘除；PTY 的生命周期改由
  空闲回收（`idleMinutes`，默认 30 分钟）和显式 `kill`（工具栏「退出 yazi」）负责。这正是「一条 socket 只是一次挂接」
  的本意，也与 README 的承诺一致。
- **真机端到端验证**：用 node-pty 起真 yazi（真 PTY、真 xterm 协议帧）驱动真实 `YaziSessions`，11 项检查全绿：
  切标签后 `spawns=1` 且 `isLive=true`，返回后重绘仍是同一子目录、同一光标条目；`kill` 仍能结束会话。
  同一套用例跑修复前代码（`/tmp/prefix-src`）得 6/11：第二只 yazi 被 spawn（`spawns=2`）、返回后画面回到
  `alpha.txt,inner.txt` 根目录、光标落到 `sub1`——与用户描述完全一致，证明这是该 bug 而非环境问题。
- **测试先行**：`test/pty.test.js` 新增 3 条（close 帧不杀 PTY、重开不二次 spawn、kill 仍生效；`fakeSocket`
  补 `destroy()` 与 `clientCloseFrame()`），`test/client.test.js` 新增 1 条（Reopen 必须先 kill）。先跑确认对应用例为红（pty 2 条、client 1 条），改后 `make check` 199 条全绿。
- **Reopen 必须显式 kill**：原来工具栏 Reopen 只 bump `generation`，重挂时靠「关闭 socket 会杀 PTY」顺带拿到新进程；
  这条隐式路径被修复后不复存在，若不补，Reopen 会退化成「重连同一个 yazi」的空操作。现在视图持有一个 `killRef`
  （`terminal.kill()`），点击时先发 `kill` 再 bump `generation`，重挂后 `obtain()` 因会话已终止而 spawn 新 yazi。
  真机验证：kill 后 `isLive=false`，随后 obtain 得到**新 pid**并重新落在工作区根目录（4/4 通过）。
- **副产物是好的**：浏览器刷新/页面跳转关掉 socket 时 yazi 也不再被误杀，回来仍是原状态；真正回收靠空闲回收与插件卸载。
- **代价**：Host 侧 1 处分支（删 1 行加注释），客户端 Reopen 补 1 处 `killRef` 接线；无协议、配置变化，不新增进程或状态。
- 版本不变（补丁级修复，随下次发布）。

## DEC-030 2026-11-28 终端列数留 1 列余量，避免 yazi 右缘被裁

用户报告：yazi 视图里 README 预览的右缘被截断——`**实` 右边应是 `验期` 却看不到。根因方向：xterm 的 FitAddon 用**分数 CSS 单元格宽度**算列数（`floor(可用宽 / css.cell.width)`），而 xterm 实际按设备像素取整后的网格绘制；再叠加字体度量在挂载后才稳定（主题字体 / `@font-face`），初始算出的列数会偏大，yazi 按偏大的 PTY 列数排版，最右 1~数个字符被容器裁掉。

- **PTY 列数保留 1 列余量**：`syncSize()` 发送 `term.cols - 1` 而不是 `term.cols`；`resync` 的 ±1 列抖动同样整体下移一格。xterm 自己的网格仍是满列，yazi 少画一列，右侧永远留出一个单元格的空白，不再出现裁字。
- **字体就绪后重排**：挂载时挂 `document.fonts.ready.then(scheduleFit)`（带 `disposed` 守卫），字体度量稳定后再 fit 一次并把新尺寸同步给 PTY。这两件事分别覆盖「稳态余量」与「字体加载竞态」。
- **Playwright 实测**：在真实 xterm + FitAddon 上，2314/900/380 三种容器宽度下调 fit 后，PTY 像素宽（`ptyCols * cellW`）都比可视 `.xterm-screen` 窄约 7.8px（恰好一个单元格），`xtermOverflow` 为 0。修复前两者相等，任何取整/字体误差都会直接裁字。
- **测试先行**：新增 3 条断言（socket 尺寸带余量、resync 抖动保持余量、fonts.ready 触发重排），先确认全红，改后连同原有用例共 195 条全绿（`make check`）。
- 版本不变（补丁级修复，随下次发布）。
## DEC-029 2026-11-28 Yazi 视图挂载时主动聚焦终端（修复切 tab 后键盘无响应）

用户报告：切到 Yazi 标签后 yazi 不接收键盘，必须先用鼠标点一下面板。根因不是 WebSocket 或 PTY，
而是浏览器焦点：`mountYaziTerminal` 只调用 `term.open(stage)`，而 xterm 的 `open()` 不会移动焦点。

- **实测证据**：用 Playwright + 真 Chrome 跑同一段 xterm 代码，先让一个 composer 类元素持有焦点再
  `open()`，`document.activeElement` 仍是那个元素；此时敲 `abc`，字符全部落进 composer
  （`oldTyped: "|composer:abc"`）。改成 `open()` 后显式 `term.focus()`，焦点落到
  `.xterm-helper-textarea`，`abc` 进入终端且 composer 保持空（`composerUntouched: true`）。
- **为什么之前"点一下就好"**：鼠标点击落在 xterm 的 helper textarea 上，是浏览器默认行为替我们做了
  这件事。焦点本来就没有交给终端，点击只是补上了缺失的那一步。
- **为什么必须挂载时聚焦**：DSH 的 `conversation.view` 槽位用 `{ only: viewId }` 渲染（见
  dsh-client-ui-renderer），切走即卸载、切回即重新挂载。所以"只在 ready 后聚焦一次"会漏掉
  第二次切回；挂在挂载路径上才与卸载/挂载的节奏一致。
- **在 greeting 之前聚焦，不等到 ready**：终端对象在 `open()` 后就接受按键，早聚焦可以避免
  yazi 还在绘制时敲的键落进 composer。已有测试断言 greeting 不会二次聚焦。
- **`autoFocus` 是参数而非硬编码**：默认 `true`，传 `false` 可挂载但不抢焦点。这样"切过去只是想
  看 yazi 状态、不想打字"的场景仍有出口，也让测试能分别验证两条路径。
- **`focus()` 收敛为一个函数**：原先返回对象里的内联 `focus` 与新增的挂载路径会各写一份，合并成
  模块内 `focus()`，并统一加 `disposed` 守卫——否则 dispose 后调用会对已销毁的终端操作。
- **测试**：新增 5 条（挂载即聚焦、greeting 不二次聚焦、dispose 后不聚焦、`autoFocus: false`
  不抢焦点、视图确实传 `autoFocus: true` 的产物断言）。先跑确认 3 条 focus 用例因行为缺失而红，
  改后 194 条全绿（`make check`）。
- 版本不变（补丁级修复，随下次发布）。

## DEC-028 2026-11-27 统一 README hero 图约定：hero.png（PNG / 根目录 / README 引用 / files 收录）

用户要求把 hero 图统一到约定：文件名恰好为 `hero.png`、PNG 格式、位于仓库根目录、由 README.md 与 README.zh.md 以 `./hero.png` 引用，并收录进 package.json 的 `files`。

- **用 `git mv` 而非删除+新增**：`git mv hero-yazi.png hero.png` 保留文件历史，避免产生「删旧建新」的假象，符合同类资源替换（DEC-020 图标换 WebP）一贯做法。
- **格式与位置**：原文件已是合法 PNG（1536×656、8-bit RGB，PNG magic bytes `89 50 4E 47 0D 0A 1A 0A`），无需转码；仅改名为 `hero.png` 并留在仓库根目录。
- **引用点**：README.md 与 README.zh.md 的 hero 图引用都从 `./hero-yazi.png` 改为 `./hero.png`，alt 文案保持 `dsh-yazi hero` 不变（中立且简单）。全仓 grep 确认只有这两处引用 hero 图。
- **随包发布**：package.json 的 `files` 数组新增 `hero.png`（放在 `icon.webp` 之后），确保 npm 包内带上这张图，README 在 registry 上的图片链接可用。
- **测试先行**：新增 `test/hero.test.js`（4 条），断言 hero.png 存在且带 PNG magic bytes、旧名 hero-yazi.png 已消失、两份 README 都引用 `./hero.png` 且不出现旧名、package.json 收录 `hero.png` 且不收录旧名。改前先跑确认 4 条全红（行为缺失，非环境问题），改后全绿。
- 测试：`make test`（node --test）全部通过。

## DEC-027 2026-11-27 ⛔️ 进入 worktree 后 yazi 仍打开工作区路径（取代: DEC-004 的解析顺序）

用户报告：会话当场处于 worktree 时，yazi 打开的是 worktree 目录，这是错的，应该打开工作区自身的路径。

- **根因**：DEC-004 的阶梯把 `workingDirectory.get(session)` 放在最前。`enter_worktree` 正是通过
  `workingDirectory.set` 发布 `workspace-root/change` 来移动会话目录的（见 worktrees 子系统文档：
  "the Session's directory is moved ... through ctx.workingDirectory.set"），所以实时投影天然等于
  `<checkout>/.agents/worktrees/<name>`，结果 yazi 的根目录跟着落进了 checkout。
- **为什么"工作区路径"能代表项目**：worktree 文档明确写着进入 checkout "does not change the Session's
  original project"，而 `SessionHeader.cwd` 与 `Workspace.sessionIds` 都锚定在这个原始项目上。因此
  工作区路径不是猜出来的——它就是 header 语义的直接读法。
- **新阶梯**：`workspaceRegistry` 中把该 session 记在 `sessionIds` 里的工作区 `path` → `header.cwd`
  → 实时 `workingDirectory` → 客户端 hint → 首个已注册工作区 → `defaultDirectory`，逐级仍校验目录存在且是目录。
  前两级都指向项目；实时投影降级为"两者都没有"时的兜底，这正是 worktree 不再成为根目录的原因。
- **归属用 `sessionIds`，不按路径形状猜**：先写的版本用 `path.startsWith(<ws> + '/.agents/worktrees/')`
  识别 checkout，但那把 `directory` 配置、名字前缀等实现细节硬编码进插件。`Workspace.sessionIds`
  是注册表的正式记账，且 `list()` 返回时已按规范化的 header 索引过滤过，直接用它更准也更稳。
  `sessionId` 还必须在**没有活动 Session** 时也参与判断：`ctx.sessions.get()` 只回答 live 会话，
  冷会话重新打开时若只依赖它就会退回实时投影、又落回 worktree。
- **客户端不再上报实时目录**：面板原来把 `cwd: <workingDirectory 投影>` 当 hint 发过去，并在工具栏
  把这个投影当根目录显示。Host 已能自己解析，hint 现在是多余且误导的信息源，删除；工具栏只显示
  Host 实际打开的目录（`hello.cwd`），避免"显示 worktree、实际打开工作区"这种自相矛盾的画面。
  投影仍保留在 effect 依赖里，仅作为"目录移动了，重新解析一次"的触发信号。
- **兜底行为**：工作区目录被删、会话没有登记工作区时，仍逐级回退到 header、实时目录，不会出现
  "因为找不到工作区就不开面板"。原有 10 条阶梯用例全部保留并通过。
- 测试：新增 `test/workspace.test.js`（6 条，归属判定）、`test/cwd.test.js` 5 条阶梯用例、
  `test/route.test.js` 3 条用真实临时目录跑 `makeDirectoryResolver` 的集成用例、client 1 条
  "工具栏不得把 worktree 当根目录"。全部 184 条通过；红→绿已逐条确认（先红后改）。

## DEC-026 2026-11-27 增加匿名安装 + DAU 统计，详情页默认开启的同意开关

用户要求：增加插件安装和 DAU 统计；详情页增加统计选项，默认打开，由用户选择是否同意匿名统计；上报服务端地址与 ../dsh-decision-engine 相同。

- **复用协议而非另起炉灶**：采集端就是 decision-engine 的 `https://dsh.zuos.us/api/e`，上报体用同一套短键（`v/p/id/k/ver/os/arch/host/day`），`p` 固定为 `dsh-yazi`。服务端按 `p` 分插件统计，因此不新建表、不改协议版本。上报内容只有随机 UUIDv4 安装 id、版本、平台、架构、事件种类（install / heartbeat）；**不含**路径、文件名、会话内容、API key。
- **为什么用 `telemetryLevel` 三档而不是一个布尔**：直接照搬 decision-engine 的 `off/install/daily` 模型。`install` 档会让 DAU 恒为 0（已装用户第二天起不再上报），所以**默认 `daily`**——它同时覆盖首次安装事件和每当地日一次的活跃心跳。详情页只暴露一个勾选框：`daily` = 同意（默认勾选），`off` = 拒绝；`install` 仍是合法档位但不在 UI 暴露，避免用户选到让 DAU 失效的档。
- **默认开 ≠ 强制开**：`cordis.patch.yml` 与 Schemastery `Config` 都写 `daily` 默认值；用户显式写 `off` 时压过默认。`off` 是硬承诺：不读状态文件、不建目录、不发任何请求（`startTelemetry` 在构造 reporter 之前就短路）。
- **状态文件与节流**：`<DSH_HOME>/plugins/dsh-yazi/analytics.json`，与 decision-engine / pocket-kit 同目录约定。按 `Asia/Shanghai` 固定 +8 算日（中国无夏令时），`lastAttemptDay` 保证每当地日最多一次；损坏状态退化为全新安装而不是永远不报；连续 30 次失败后 `degraded` 彻底降级；先落盘状态再发请求，避免同日重复发。
- **绝不阻塞插件**：`apply()` 里 `void startTelemetry(...)`；`TelemetryReporter.start()` 吞掉所有异常（最多一条 warn），超时 5 秒，统计故障不会变成终端故障。
- **客户端不擅自默认**：`readPanelOptions()` 在没有服务端下发的 level 时读成 `off`，"默认开"由 Host 的 Config 决定——浏览器端不能替用户假设同意。
- **纯函数与副作用分离**：`src/host/telemetry.js` 把日期、状态、是否该发、上报体做成纯函数，副作用集中在 `TelemetryReporter`，注入 `dir/fetchImpl/clock`。测试完全不碰真实网络；新增 20 条用例（15 纯模块 + 5 startTelemetry），连同 config/client 共 169 条全绿。
- 版本 0.2.1 → 0.3.0（新功能）。

## DEC-025 2026-11-27 快捷键由 ⌘P 改为 ⌘Y，并删掉快捷键冲突的提示

用户要求把插件快捷键从 ⌘P 换成 ⌘Y，同时删除所有与快捷键冲突相关的文字。

- 判定键：`installPanelShortcut` 与已删除的旧 helper 都只认 `event.key` 的
  `p`/`P`，现在改为 `y`/`Y`；仍同时接受 meta 与 ctrl，保持 macOS/iPad 与 Windows
  的 primary 语义。捕获阶段安装、按键时读开关、以及「再按一次回到原标签」的开关式
  行为都不变。
- 删除的冲突文案：`settings.takeoverShortcutNote`（中英双语，要求用户先去
  「设置 → 快捷键」清除「工作区文件」的绑定）连同设置卡片里的 note 节点与
  `.dshyz-cfg-note` 样式一起移除；开关副文案里「而不是打开『文件』面板」的措辞
  也改掉，因为它描述的正是同一件抢占关系。
- 字段名 `takeoverShortcut` 保留：改名会让已安装 profile 里 `true` 的配置回落到
  默认 `false`，用户得重新开一次开关。名字里的 takeover 现在只表示「接管这个键」，
  不再暗示与 DSH 自己的绑定冲突。
- 顺手删掉 `installShortcutTakeover`：它自 DEC-024 起就没有调用方，仅被旧测试引用，
  两份按键判断逻辑并存只会让下一次改键漏改一处。
- 测试同步：用例里的 `key: 'p'` 改为 `'y'`，设置卡片新增三条断言，确认渲染结果里
  不再出现「快捷键 / Shortcuts / 清除 / 工作区文件 / Workspace Files」等字样。


## DEC-024 2026-11-27 ⌘P 改为开关式：再按一次回到原来的标签

用户希望「快捷键进 Yazi 后，再按一次回到原标签」。实现：第一次按键记录当前选中
标签的文案（`originLabel`），第二次按键按该文案点回原标签。为不把用户困住：
- 没有记录来源（例如从别处直接进 Yazi）时只聚焦，不乱猜目标；
- 目标标签已不存在时保持原地，而不是跳到猜测的标签；
- 检测到「可见 → 不可见」的转换（用户手动切走）就清空记忆，避免下次按 ⌘P
  把用户送回到一个已经无关的旧标签。

同时把 `isVisible` 加了一个不依赖挂载时序的回退：`panelFocus.current !== null`
之外，还认「当前选中标签就是 Yazi」。否则整屏模式或渲染较慢时 effect 未跑，
第二次按键会被误判为「尚未进入」，从而重复进入而不返回。


## DEC-023 2026-11-27 快捷键开关下写明前置条件：需先清除 DSH 自己的绑定

用户确认：只要 DSH 快捷键里「工作区文件」仍绑定 ⌘P（这是默认值），插件的
⌘P 就不会生效——DSH 优先。这在实现上无法绕过（注册表拒绝重复默认绑定，原生
菜单加速键也不经过网页事件），所以按用户要求把它作为**说明**写在开关下面：
`settings.takeoverShortcutNote`，中英双语，明确指出去「设置 → 快捷键」清除
「工作区文件」的绑定。

这条说明放在开关 label **之外**，避免点说明文字顺带切换开关。


## DEC-022 2026-11-27 ⌘P 改为「任意标签下切到 Yazi」，并修掉 apply 的初始化顺序错误

用户反馈 ⌘P 完全没反应，并追问「什么叫 Yazi 标签可见」。原实现的语义是
「Yazi 视图已挂载时才接管」，而用户在对话标签下按 ⌘P，视图没挂载，于是永远让给
DSH 的「文件」。

现在：任意标签下按 ⌘P 都会切到 Yazi。切换靠点击 DSH 自己的标签按钮
（`[data-conversation-tabs] [role="tab"]`，按文案匹配），不碰 React 内部状态；
已选中则只把焦点交回终端。找不到标签时**不拦截**，避免吞掉快捷键却什么都不做。

同时发现并修掉一个致命 bug：`tabLabels` 引用了尚未初始化的 `t`
（`const t = makeT(...)` 在其后），`apply` 抛 `ReferenceError: Cannot access 't'
before initialization`，导致整个客户端插件失效——这正是「完全没反应」的直接原因。
教训：改动 apply 内的语句顺序后，必须真的执行一次 apply（构建产物上跑），
仅跑单元测试发现不了这类 TDZ 错误。


## DEC-021 2026-11-27 ⌘P 接管改为页面级安装 + 按键时读开关

原实现把监听装在 `YaziView` 的 effect 里，且依赖 `options.takeoverShortcut`
触发重装。只要挂载那一刻设置文档还没到（或订阅没触发），监听就永远不会装上，
⌘P 始终落在 DSH 的「文件」上。现在：
- 监听在 `apply` 里一次性安装（页面级，与组件生命周期无关）；
- 每次按键实时读 `readPanelOptions(form)`，并用 `panelFocus.current` 判断
  Yazi 视图是否正显示；
- 两个条件都满足才 preventDefault + stopPropagation，其余情况完全不干预。
DSH 自己的 keydown 挂在 window 冒泡阶段，本监听在 window 捕获阶段，因此先执行。


## DEC-020 2026-11-27 声明 Config 不会自动生成表单，必须注册 plugins.bundle.config

上一轮只加了 `export const Config`，详情页依然空白。原因是插件管理器的自动表单
尚未实现（notify-sounds 自己的注释也写明 `autoGenerate` 「not yet consumed by any
shipped client」，只作为前向兼容声明）。实际渲染路径是：
- 包详情页：`plugins.bundle.config`（keyed，key = 包名）
- 行详情页：`plugins.row.config`（key = `<包名>#<行 id>`）
- 独立设置页：`settings.section`

因此本轮补上 `plugins.bundle.config` 卡片，key 用包名 `dsh-yazi`。表单值仍走
`configForms.get(namespace)`，写入走 `form.set(field, value)`；namespace 是
Loader 行 id `dsh-yazi`。


## DEC-020 2026-11-27 插件图标改用 Yazi 官方 WebP，不再手写 SVG

用户要求图标不用 SVG，改用 https://yazi-rs.github.io/webp/logo.webp。该资源是
Yazi 官方鸭子 logo（256x256、5834 字节、image/webp），在插件管理器允许的
WebP 格式与 256 KiB 限制内，且是用户指定的第三方资源，不再自行绘制近似鸭标。
改动：`package.json` 的 `./icon` 导出与 `files` 由 `icon.svg` 改为 `icon.webp`，
下载官方字节到包内；删除 `icon.svg` 及 `src/client/assets.js` 中从未被调用的
`YaziIcon` SVG 组件，并重新生成 `client.js`。

## DEC-019 2026-11-27 插件配置页来自 Schemastery Config，namespace 是 Loader 行 id

插件设置页不是自绘的：Plugin Manager 从 `export const Config`（Schemastery）投影 JSON
Schema 渲染表单，`dsh-app-boot` 在投影时先安装 `installRuntimeInterception`，所以插件
里的 `import z from '@deepseek-ai/schemastery'` 能解析。浏览器侧用
`ctx.configForms.get(<Loader 行 id>)` 读同一份文档 —— 对 dsh-yazi 就是 `dsh-yazi`，
注意不是包名。字段全部 `.volatile()`，改开关无需重启插件或 PTY。

两个行为开关：
- `takeoverShortcut`：DSH 的快捷键注册表对重复默认绑定直接抛错，所以不能注册第二个
  ⌘P。改为捕获阶段监听 keydown（window, capture），命中 primary+P 时
  preventDefault + stopPropagation，把 ⌘P 从「文件」手里拿走，只在本视图挂载期间生效。
- `fullScreen`：在 body 上写 `data-dsh-yazi-fullscreen`，配合一条 CSS 隐藏
  `[data-composer-seat]`。刻意不隐藏标签栏，否则用户没法切回对话。

## DEC-018 2026-11-27 终端字体以 DSH 设置为准，不自定义

面板原来硬编码 `ui-monospace, SFMono-Regular, Menlo, monospace` / 13px，与
「设置 → 终端字体」不一致。ui-theme 把 `--dsh-font-family-terminal` 和
`--dsh-terminal-font-size` 写在 `document.body.style` 上（与它自己读取的位置一致），
`readTerminalFont()` 读这两个变量：用户列表置于内置等宽栈之前（与 base.css 同规则），
字号按主题允许的 10..20 夹取，未设置时回落原默认值。


## DEC-017 2026-11-27 vendor 包装器只拦 define，不拦 window/self

`scripts/vendor.mjs` 现在生成 `const self = globalThis.self ?? globalThis` 与
`const window = globalThis.window ?? globalThis`，只保留 `const define = undefined`
阻止 AMD 分支。UMD 在 `typeof exports === 'object' && typeof module === 'object'`
时走 CommonJS 分支，不会向 globalThis 写任何东西，所以不再需要影子化浏览器全局。


## DEC-016 2026-11-27 宿主侧阶段日志落盘

面板只能显示浏览器收到的内容；如果失败发生在宿主（PATH、cwd、PTY 分配），
两侧都没有痕迹，只能反复猜。路由现在把 `upgrade` / `resolved` / `executable` /
`spawned` / `failed(<原因>)` 追加写入 `$TMPDIR/dsh-yazi.log`。下一步据此定位
「终端不可用」的真实阶段。



## DEC-014 2026-11-27 GUI 应用 PATH 缺 Homebrew：yazi 用绝对路径回退

macOS 从 Finder 启动的 GUI 应用只继承 `/usr/bin:/bin` 之类最小 PATH，不含
`/opt/homebrew/bin`。`ctx.subprocess.resolveExecutable('yazi')` 走 DSH 的
scrubbed PATH，因此即使 `command -v yazi` 有值，插件里仍报 `not found on PATH`。
修复：`makeExecutableResolver` 在 PATH 查找失败且配置的是裸命令名时，探测
标准安装路径（`/opt/homebrew/bin/yazi`、`/usr/local/bin/yazi`）。显式配置的
绝对路径失败时不回退，保持配置错误可见。

## DEC-015 2026-11-27 所有失败路径都要带 detail

`终端不可用` 只说明进入 error 阶段，无法定位。socket close/error（含 1006、
认证 401/503）、xterm 加载、mount 同步抛错现在都把真实原因作为 detail 显示在
面板中央。这样任何后续「连不上」都能直接看到底层原因，不再反复猜。

## DEC-012 2026-11-27 locale 字典必须按 locale 分组 + 扁平点号 key

Bug：tab 标题显示 `nav`，错误提示显示 `panel.errorGeneric`（原始 key）。根因是
`ctx.locale.register(NS, DICT)` 传的是嵌套对象 `{meta,nav,panel}`，而契约（见
`dsh-client-ui-trajectory/src/client/locales.ts`）要求 `{ en: {...}, zh: {...} }`，
每个字典用扁平点号 key（`'panel.errorGeneric'`）。传嵌套对象会把 `meta`/`nav`/
`panel` 注册成三个 locale id，所有查询落空，`bind()` 回退返回 key 本身。
修复：`DICT = { en: EN, zh: ZH }`，key 全部改成扁平点号。注意 `locale/*.json` 只放
插件元数据（`meta.title`），客户端翻译字典在 client.js 里注册。

## DEC-013 2026-11-27 颜色只用真实 alias token；错误要带底层原因

Bug：白底白字。原因是 CSS 用了不存在的 token（`--dsw-alias-text-primary`
回退 `#eee`、`--dsw-alias-bg-base` 浅色主题为白色），真实 token 是
`--dsw-alias-label-primary` / `--dsw-alias-border-l1` / `--dsw-alias-brand-primary`
（见 `dsh-client-ui-theme/src/styles/design-platform.css`）。字体用
`--dsw-font-family` / `--ds-font-family-code`，旧的 `--dsw-font-sans`/`--dsw-font-mono`
也不存在。

Bug：`errorGeneric` 掩盖真实错误。Host 路由现在在 error 控制帧里附带 `message`
（底层异常文本），客户端透传 `kind`（不再把 `no-directory` 折叠成 `generic`）
与 `detail`，面板显示明细。这样"无响应"能直接看到是 cwd/PTY/二进制哪种失败。

## DEC-001 2026-11-27 用自写 WebSocket 帧编解码，不用 `ws` 包

Profile 插件无法从自己的 `node_modules` 解析安装树里的 `ws`／`node-pty`（实测
`require` 会 `MODULE_NOT_FOUND`），而 `ctx.webServer.registerUpgrade` 只交给我们一个
裸 `Duplex`，101 握手、帧边界、ping/pong 全部由 handler 自己负责。

因此 Host 侧手写 RFC 6455 的最小实现：只接受客户端掩码帧，支持分片与控制帧，
载荷上限可配。好处是零运行时依赖、纯函数便于 `node:test`；代价是不支持扩展
（permessage-deflate），对本地 loopback 的 PTY 流量没有影响。

## DEC-002 2026-11-27 一个 Session 一个常驻 PTY，socket 只是附件

切走面板就杀掉 yazi 会丢掉目录位置与选中项；yazi 冷启动还要读配置。
所以 PTY 以 `sessionId` 为键常驻，WebSocket 断开只 detach，不 terminate，
另设 `idleMinutes`（默认 30）回收无附件的会话，插件卸载时全部 terminate。

代价是 Host 端持有的 PTY 数量等于「用过的会话数」，上限由 `maxSessions`（默认 8）
兜底，超出时回收最久未用的无附件会话。

## DEC-003 2026-11-27 二进制帧传屏幕，JSON 文本帧传控制

PTY 输出是 UTF-8 字节流，可能在任何字节处被切断。走二进制帧直接交给 xterm.js 的
`write(Uint8Array)`，解码交给终端模拟器，插件不碰编码边界。控制消息（按键、尺寸、
结束、心跳）走文本 JSON 帧，便于校验与调试。

## DEC-004 2026-11-27 工作目录由客户端上报 sessionId，Host 逐级回退

Host 没有任何「当前显示哪个会话」的概念（那是 Client 的 `mainView` 引用计数），
所以 sessionId 必须由面板通过 WebSocket 查询串提供。解析顺序：
`workingDirectory.get(session)` → `session.header.cwd` → 客户端 hint →
第一个已注册 workspace → `defaultDirectory`，并逐级校验目录仍存在且是目录。

## DEC-005 2026-11-27 yazi 不套 DSH 沙箱

yazi 是用户自己的文件管理器，要能进 workspace 之外的目录，否则等于不能用。
`spawnTerminal` 本身不做沙箱包裹，这里刻意不调用 `ctx.sandbox.confine`。
路由本身要求认证，且只会 spawn 配置里的那个可执行文件。

## DEC-006 2026-11-27 内联 xterm，但用「代码拼接」而不是字符串求值

GUI 页面的 CSP 是 `script-src 'self' 'unsafe-inline'`，**没有 `'unsafe-eval'`**。
所以既不能 `eval` 也不能 `new Function` 去跑 UMD bundle。

做法：把 UMD 源码作为**真实代码**拼进一个作用域，该作用域里预先声明
`module`/`exports`/`define`，UMD 因而走 CommonJS 分支、经 `module.exports` 交出
导出，既不污染全局也不需要求值字符串。xterm 5.5.0 与 addon-fit 0.10.0 源码实测
不含 `eval`／`new Function`，这条路径完整可行。

求值时机也延后到第一次 `loadXterm()`：没打开 Yazi 面板的页面不必为 290KB 的
xterm 付执行成本。

## DEC-007 2026-11-27 握手先完成，失败用控制帧报告

最初想在 spawn 失败时直接回 HTTP 500，但浏览器侧 `WebSocket.onerror`拿不到
响应体，面板无法区分「没装 yazi」和「其他错误」。改为先写 101 完成握手，
再用 `{t:'error', kind:'not-found'}` 说明原因，面板据此给出可操作的提示。

## DEC-008 2026-11-27 重连时做一次 ±1 列抖动

xterm 不持久化屏幕，重连只拿到新输出会留一片空白。重连后向 PTY 发一次
`cols-1` 再发回 `cols`，`SIGWINCH` 会令 yazi 整屏重绘。

## DEC-009 2026-11-27 客户端拆成 assets / terminal / main 三段再拼接

`main.js` 一度涨到 494 行，逼近 500 行硬上限。拆成三块后每块都在 300 行内：
`assets.js`（样式、词典、鸭子、URL/翻译助手）、`terminal.js`（xterm 挂载 + WS 协议
处理 + fit/teardown，无 React 依赖）、`main.js`（React 组件与插槽注册）。

真正的收益不是行数，而是**可测性**：`terminal.js` 不依赖 React 和真实 DOM，用假
WebSocket 与假 Terminal 就能覆盖消息路由（hello/error/exit/resync、二进制写入、
关闭语义、dispose 幂等），这部分逻辑以前完全没被覆盖。构建脚本按顺序拼接四个
源文件，任何一段出现 `import`／`export` 都会让构建失败。

## DEC-010 2026-11-27 修正挂载点：从 sidebar 改到 conversation.view

最初把 Yazi 注册到 `sidebar.panellist` + `main`，做成了与「对话」并列的独立主栏面板。
用户指出真实需求是**会话顶部 tab 行**（`对话`、`轨迹` 那一排）里新增 `Yazi`。
该 tab 行由 `conversation.view` 列表槽承载（session-scope），`dsh-git-panel`
等插件就是据此加 tab 的。

改为只注册 `conversation.view`（id `yazi`，order 12，落在 `轨迹`(10) 与
`decisions`(15) 之间）。session-scope 还带来两个直接好处：直接拿到 `sessionId`
和 `useProjection('workingDirectory')`，因此工作目录是**当前实时投影**，
无需在 root-scope 里用 `mainView` 引用计数去猜哪个会话是当前会话。

Host 侧路由无需改动：`/dsh-yazi/pty?sid=<sessionId>` 依旧按 sessionId 定位 PTY。

## DEC-011 2026-11-27 加载时机：去掉 immediately，声明 conversation UI 依赖

改为 `conversation.view` 后，用户刷新看到左栏 Yazi 消失（新 client.js 已加载），
但 tab 没出现。实时槽位确认 `conversation.view` 的 occupants 里没有 yazi。

对照所有能正常加 tab 的插件（dsh-retrace / dsh-image-gen / git-panel）：它们都在
`dsh.client.inject` 里声明 `@deepseek-ai/dsh-client-ui-conversation`，且都不带
`immediately`。我原来写的是 `immediately: true` 且无 inject 依赖——client 在
phase-one 抢先执行，此时 `conversation.view` 槽位尚未由 conversation.session 声明，
`ctx.slots.inject` 静默落空。

修复：`dsh.client` 改为
`{ platform: web, inject: [dsh-client-locale, dsh-client-ui-conversation] }`。
manifest 变更需要页面刷新才会重新加载 client。

注意：`dsh.client.inject` 在 manifest 类型里标注为「informational package-name
dependencies」，但实际上所有 conversation.view 插件都靠它建立加载顺序，此处遵循
已验证的既有模式。
