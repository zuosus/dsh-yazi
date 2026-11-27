# DECISIONS

<!-- APPEND-ONLY LOG: 新条目插入到此行之后 -->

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
兜底，超出时回收最久未用的。

## DEC-003 2026-11-27 二进制帧传屏幕，JSON 文本帧传控制

PTY 输出是 UTF-8 字节流，可能在任何字节处被切断。走二进制帧直接交给 xterm.js 的
`write(Uint8Array)`，解码交给终端模拟器，插件不碰编码边界。控制消息（按键、尺寸、
结束、心跳）走文本 JSON 帧，便于校验与调试。

## DEC-004 2026-11-27 工作目录由客户端上报 sessionId，Host 逐级回退

Host 没有任何「当前显示哪个会话」的概念（那是 Client 的 `mainView` 引用计数），
所以 sessionId 必须由面板通过 WebSocket 查询串提供。解析顺序：
`workingDirectory.get(session)` → `session.header.cwd` → 客户端 hint →
第一个已注册 workspace → `defaultDirectory` → `process.cwd()`，
并逐级校验目录仍存在且是目录。

## DEC-005 2026-11-27 yazi 不套 DSH 沙箱

yazi 是用户自己的文件管理器，要能进 workspace 之外的目录，否则等于不能用。
`spawnTerminal` 本身不做沙箱包裹，这里刻意不调用 `ctx.sandbox.confine`。
这一条写进 `docs/DETAIL.md`，避免被误认为疏漏。
