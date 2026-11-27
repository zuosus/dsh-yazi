/**
 * 匿名使用统计的上报端（Host 侧）。
 *
 * 复用 dsh-decision-engine 的采集协议：`https://dsh.zuos.us/api/e`，上报体用
 * 同样的短键（v/p/id/k/ver/os/arch/host/day），服务端按 `p`（插件 id）分插件
 * 统计。这里只上报匿名安装 id、版本、平台、架构与事件种类；**绝不**发送路径、
 * 会话内容、API key 或任何用户标识。
 *
 * 三条硬承诺（与参考插件一致）：
 *   1. `level === "off"` 时连状态文件都不读，更不发请求；
 *   2. 每当地日（`Asia/Shanghai`，固定 +8，中国无夏令时）最多一次；
 *   3. 绝不阻塞插件：所有失败都吞成一条警告，调用方 `void` 掉 `start()`。
 *
 * 纯计算（日期、状态、是否该发、上报体）与副作用（读写文件、HTTP）分开，
 * 前者可被 test/telemetry.test.js 直接断言，后者用注入的 fetch / 时钟 / 目录
 * 测试，完全不碰真实网络。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 默认上报端点，与 dsh-decision-engine 相同。 */
export const DEFAULT_ENDPOINT = 'https://dsh.zuos.us/api/e'

/** 统计档位：off 完全不联网；install 仅首次；daily 每天一次（默认）。 */
export const TELEMETRY_LEVELS = ['off', 'install', 'daily']

/** 状态文件名，与 decision-engine 同目录约定（放在插件数据目录）。 */
export const STATE_FILE = 'analytics.json'

/** 北京时间固定偏移（毫秒）。中国自 1991 年起无夏令时。 */
const TZ_OFFSET_MS = 8 * 60 * 60 * 1000

/** 单次上报超时，避免拖住进程退出。 */
const REQUEST_TIMEOUT_MS = 5000

/** 连续失败多少次后彻底降级。 */
const DEGRADE_AFTER_FAILURES = 30

/** 把毫秒时间戳格式化成 Asia/Shanghai 的日历日 `YYYY-MM-DD`。 */
export function shanghaiDay(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value)) return ''
  return new Date(value + TZ_OFFSET_MS).toISOString().slice(0, 10)
}

/** 安装 id 合法性：UUIDv4（服务端按同一规则校验）。 */
export function isValidInstallId(value) {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

/** 生成一个新的匿名安装 id（随机 UUIDv4，与账号无关）。 */
export function newInstallId() {
  return randomUUID()
}

/** 解析状态文件；任何损坏都退化为「全新安装」而不是抛错。 */
export function parseState(text) {
  let raw = null
  try {
    raw = JSON.parse(String(text ?? ''))
  } catch {
    raw = null
  }
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const firstRunAt = Number(source.firstRunAt)
  const failures = Number(source.failures)
  return {
    installId: isValidInstallId(source.installId) ? source.installId : null,
    firstRunAt: Number.isFinite(firstRunAt) && firstRunAt > 0 ? firstRunAt : null,
    firstVersion: typeof source.firstVersion === 'string' ? source.firstVersion : '',
    lastSentDay: typeof source.lastSentDay === 'string' ? source.lastSentDay : '',
    lastAttemptDay: typeof source.lastAttemptDay === 'string' ? source.lastAttemptDay : '',
    lastOkDay: typeof source.lastOkDay === 'string' ? source.lastOkDay : '',
    failures: Number.isFinite(failures) ? Math.max(0, failures) : 0,
    degraded: source.degraded === true,
  }
}

/** 序列化状态，字段顺序固定，便于人直接读。 */
export function serializeState(state) {
  return `${JSON.stringify({
    installId: state?.installId ?? null,
    firstRunAt: state?.firstRunAt ?? null,
    firstVersion: state?.firstVersion ?? '',
    lastSentDay: state?.lastSentDay ?? '',
    lastAttemptDay: state?.lastAttemptDay ?? '',
    lastOkDay: state?.lastOkDay ?? '',
    failures: state?.failures ?? 0,
    degraded: state?.degraded === true,
  }, null, 2)}\n`
}

/**
 * 决定本次要不要上报。纯函数，测试主入口。
 * @returns `"install"` / `"heartbeat"` / null（本次不发）。
 */
export function decideKind(state, { today, level } = {}) {
  if (level === 'off') return null
  if (typeof today !== 'string' || today.length === 0) return null
  if (state?.degraded === true) return null
  // 同一当地日重复启动不重发：这是「每天最多一次」的唯一执行点。
  if (state?.lastAttemptDay === today) return null
  const fresh = !isValidInstallId(state?.installId) || !Number.isFinite(Number(state?.firstRunAt))
  if (fresh) return 'install'
  if (level === 'install') return null
  return 'heartbeat'
}

/** 版本号清洗：只保留可打印版本字符，防注入与超长。 */
export function normalizeVersion(value) {
  return String(value ?? '').trim().replace(/[^0-9A-Za-z._+-]/g, '').slice(0, 32)
}

function shortField(value, max = 24) {
  return String(value ?? '').trim().replace(/[^0-9A-Za-z._+-]/g, '').slice(0, max)
}

function normalizeDay(value) {
  const text = String(value ?? '').trim()
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : ''
}

/** 插件标识（npm 包名形态）：小写，字母数字与 - . _，最长 48。 */
export function normalizePluginId(value) {
  const text = String(value ?? '').trim().toLowerCase()
  return /^[a-z0-9][a-z0-9._-]{0,47}$/.test(text) ? text : ''
}

/**
 * 构造上报体，键名刻意短：**没有地方放 prompt / 路径 / 会话内容**。
 * 字段名与 decision-engine 完全一致，服务端共用同一采集协议。
 */
export function buildPayload(input = {}) {
  const payload = {
    v: 1,
    p: normalizePluginId(input.pluginId),
    id: input.installId,
    k: input.kind,
    ver: normalizeVersion(input.version) || 'unknown',
    os: shortField(input.platform),
    arch: shortField(input.arch),
  }
  const host = normalizeVersion(input.hostVersion)
  if (host.length > 0) payload.host = host
  const day = normalizeDay(input.day)
  if (day.length > 0) payload.day = day
  const count = Number(input.count)
  if (Number.isFinite(count) && count > 0) payload.d = Math.min(Math.trunc(count), 100000)
  return payload
}

/** 校验上报端点；非法或空时回落默认值。 */
export function resolveEndpoint(raw) {
  const text = String(raw ?? '').trim()
  if (text.length === 0) return DEFAULT_ENDPOINT
  try {
    const url = new URL(text)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return DEFAULT_ENDPOINT
    return url.href
  } catch {
    return DEFAULT_ENDPOINT
  }
}

/** 档位规范化；未知值回落默认档。接受 cordis Volatile 包装。 */
export function resolveLevel(raw, fallback = 'daily') {
  let value = raw
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      value = value.get()
    } catch {
      value = undefined
    }
  }
  const text = String(value ?? '').trim()
  if (TELEMETRY_LEVELS.includes(text)) return text
  return TELEMETRY_LEVELS.includes(fallback) ? fallback : 'daily'
}

/**
 * 上报器。副作用全部集中在 `start()`；注入 dir / logger / fetchImpl / clock，
 * 测试无需真实网络或宿主环境。
 */
export class TelemetryReporter {
  #dir
  #logger
  #endpoint
  #pluginId
  #level
  #fetchImpl
  #clock
  #warned = false

  constructor(options = {}) {
    this.#dir = options.dir ?? '.'
    this.#logger = options.logger
    this.#endpoint = resolveEndpoint(options.endpoint)
    this.#pluginId = normalizePluginId(options.pluginId)
    this.#level = resolveLevel(options.level ?? 'daily')
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.#clock = typeof options.clock === 'function' ? options.clock : () => Date.now()
  }

  get level() { return this.#level }
  get endpoint() { return this.#endpoint }
  get pluginId() { return this.#pluginId }
  get statePath() { return join(this.#dir, STATE_FILE) }

  /** 只读状态文件；不存在或损坏时返回全新安装状态，不创建文件。 */
  async readState() {
    try {
      return parseState(await readFile(this.statePath, 'utf8'))
    } catch {
      return parseState('')
    }
  }

  /** 原子写状态：临时文件 + rename，避免半截 JSON。 */
  async writeState(state) {
    await mkdir(this.#dir, { recursive: true })
    const tmp = `${this.statePath}.tmp`
    await writeFile(tmp, serializeState(state), { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, this.statePath)
  }

  /** 计算本次应发的上报体（不发送、不落盘）。不该发时返回 null。 */
  async prepare(input = {}) {
    if (this.#level === 'off') return null
    if (this.#pluginId.length === 0) return null
    const now = this.#clock()
    const today = shanghaiDay(now)
    if (today.length === 0) return null
    const state = await this.readState()
    const kind = decideKind(state, { today, level: this.#level })
    if (kind === null) return null
    const installId = state.installId ?? newInstallId()
    const next = {
      ...state,
      installId,
      firstRunAt: state.firstRunAt ?? now,
      firstVersion: state.firstVersion.length > 0 ? state.firstVersion : normalizeVersion(input.version),
      lastAttemptDay: today,
    }
    const payload = buildPayload({
      pluginId: this.#pluginId,
      installId,
      kind,
      version: input.version,
      platform: input.platform,
      arch: input.arch,
      hostVersion: input.hostVersion,
      day: input.day,
      count: input.count,
    })
    return { state: next, payload, today, kind }
  }

  /** 执行一次上报。**绝不抛错**：失败只记一条警告并把状态留到下次。 */
  async start(input = {}) {
    if (this.#level === 'off') return { sent: false, kind: null, reason: 'off' }
    if (this.#pluginId.length === 0) return { sent: false, kind: null, reason: 'no-plugin-id' }
    let prepared = null
    try {
      prepared = await this.prepare(input)
    } catch (error) {
      this.#warn(`统计状态读取失败（不影响插件）：${String(error?.message ?? error)}`)
      return { sent: false, kind: null, reason: 'state-error' }
    }
    if (prepared === null) return { sent: false, kind: null, reason: 'not-due' }
    const { state, payload, today } = prepared
    // 先落状态再发送：即便发送中被杀，也不会在同一天反复重发。
    try {
      await this.writeState(state)
    } catch (error) {
      this.#warn(`统计状态写入失败（不影响插件）：${String(error?.message ?? error)}`)
    }
    const sent = await this.#post(payload)
    try {
      await this.writeState({
        ...state,
        lastSentDay: sent ? today : state.lastSentDay,
        lastOkDay: sent ? today : state.lastOkDay,
        failures: sent ? 0 : state.failures + 1,
        degraded: sent ? false : state.failures + 1 >= DEGRADE_AFTER_FAILURES,
      })
    } catch {
      /* 第二次写失败只影响下次重试，不必再警告 */
    }
    if (!sent) this.#warn(`上报未成功（端点 ${this.#endpoint}），下次启动再试；不影响插件`)
    return { sent, kind: payload.k, reason: sent ? 'ok' : 'http-failed' }
  }

  /** 真正发请求；返回是否 2xx。超时 / 网络错误一律当作没成功。 */
  async #post(payload) {
    const fetchImpl = this.#fetchImpl
    if (typeof fetchImpl !== 'function') return false
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const response = await fetchImpl(this.#endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      return Boolean(response?.ok)
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  #warn(message) {
    if (this.#warned) return
    this.#warned = true
    this.#logger?.warn?.(`dsh-yazi: ${message}`)
  }
}
