# dsh-yazi

Yazi 文件管理器面板插件（DeepSeek Harness）。

在左侧导航栏新增一个 `Yazi` 行，点击后主栏整块变成真实的本机 yazi 界面，
工作目录取当前会话的 workspace。实现方式：Host 用 `ctx.subprocess.spawnTerminal`
分配真 PTY 运行 yazi，通过 `ctx.webServer.registerUpgrade` 的 WebSocket 路由
把 PTY 字节流送到浏览器，浏览器侧用 xterm.js 渲染。

## 目录

| 路径 | 职责 |
|---|---|
| `index.js` | Host 插件入口：配置、PTY 注册表、路由注册/注销 |
| `src/host/` | 升级握手、WebSocket 帧编解码、PTY 会话、目录解析 |
| `src/client/` | 导航行、主栏面板、xterm 挂载（构建成 `client.js`） |
| `client.js` | 唯一被 Host 服务的客户端产物，由 `scripts/build-client.mjs` 生成 |
| `docs/` | 插件详情页文档 |
| `test/` | `node:test` 单元测试 |

## 开发

```sh
make build   # 生成 vendor.js 与 client.js
make test    # node --test
make check   # build + test
```

插件行为与限制见 `docs/DETAIL.md`；设计取舍见 `DECISIONS.md`，踩过的坑见 `LESSONS.md`。
