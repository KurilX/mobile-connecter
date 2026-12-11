/**
 * 多设备 scrcpy 服务：Map<serial, Stream>。
 *
 * 每台设备一条独立 Stream，互不干扰。浏览器按 serial 订阅：
 *   WS   /stream?serial=<serial>   订阅某台设备的视频 + 控制
 *   GET  /api/devices              设备列表（含各流状态）
 *   POST /api/start  {serial}      启动该设备的流
 *   POST /api/stop   {serial}      停止该设备的流
 *   POST /api/reset  {serial}      强制吐关键帧（治「画面不是最新」）
 *   GET  /shot?serial=<serial>     截图降级
 *   GET  /healthz                  健康检查
 *
 * 相比 DSH 插件：插件是单例 this.stream，换设备不换流（selectedSerial 与
 * stream.serial 会不同步——这正是「拔了板子画面还卡在板子上」的根因）。
 * 这里每台设备一个实例，设备掉了只清自己那份。
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Stream } from './stream.js'
import { handshakeResponse, WsConnection, encodeFrame } from './ws.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// ---------- 参数 ----------
const argv = process.argv.slice(2)
const argVal = (name) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : undefined
}
const LISTEN_PORT = Number(argVal('port') || process.env.PORT || 8890)

/**
 * 解析 adb 路径。
 *
 * 优先级：--adb 参数 > ADB_PATH 环境变量 > 本仓库 vendor/adb.exe > PATH 上的 adb。
 * 仓库默认不携带 adb.exe（那是 Google platform-tools 的 ~8MB Windows 专有二进制，
 * 不适合随源码分发），所以必须支持回退到系统已装的 adb。
 *
 * @returns {string}
 */
function resolveAdbPath() {
  const explicit = argVal('adb') || process.env.ADB_PATH
  if (explicit) return explicit
  const bundled = path.join(__dirname, 'vendor', 'adb.exe')
  if (fs.existsSync(bundled)) return bundled
  // 回退：用 PATH 上的 adb（Windows 上是 adb.exe）
  return process.platform === 'win32' ? 'adb.exe' : 'adb'
}

const ADB_PATH = resolveAdbPath()
const SERVER_PATH = argVal('server') || process.env.SCRCPY_SERVER || path.join(__dirname, 'vendor', 'scrcpy-server')

// ---------- 日志 ----------
const ts = () => new Date().toTimeString().slice(0, 8)
const log = (...a) => console.log(`[${ts()}]`, ...a)
const warn = (...a) => console.warn(`[${ts()}] ⚠`, ...a)

// ================= adb 设备枚举 =================

/** 跑一条不带 serial 的 adb 命令。 */
function runAdbGlobal(args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const child = spawn(ADB_PATH, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 忽略 */ }
      resolve({ ok: false, stdout, stderr, error: 'adb 超时' })
    }, timeoutMs)
    child.stdout.on('data', (c) => { stdout += String(c) })
    child.stderr.on('data', (c) => { stderr += String(c) })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ ok: false, stdout, stderr, error: error.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, stdout, stderr, code })
    })
  })
}

/**
 * 解析 `adb devices -l` 输出。
 * @returns {Array<{serial:string, state:string, model:string, product:string, device:string}>}
 */
function parseDevices(stdout) {
  const out = []
  for (const raw of String(stdout ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length === 0) continue
    if (line.startsWith('List of devices')) continue
    if (line.startsWith('*')) continue            // daemon 启动提示
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    const serial = parts[0]
    const state = parts[1]
    const pick = (key) => {
      const hit = parts.find((p) => p.startsWith(key + ':'))
      return hit ? hit.slice(key.length + 1) : ''
    }
    out.push({ serial, state, model: pick('model'), product: pick('product'), device: pick('device') })
  }
  return out
}

// ================= 多设备核心：Map<serial, Stream> =================

/** @type {Map<string, Stream>} */
const streams = new Map()
/** 当前 adb 报的在线设备（每次轮询刷新）。 */
let devices = []
/** serial → 设备的附加信息（model 等）。 */
const deviceInfo = new Map()
/** adb 是否真的能跑（启动时探测一次，null 表示不可用）。 */
let adbVersion = null

/** 取（或惰性创建）某台设备的 Stream。 */
function getStream(serial) {
  const key = String(serial ?? '').trim()
  if (key.length === 0) return undefined
  let stream = streams.get(key)
  if (stream === undefined) {
    stream = new Stream({
      serial: key,
      adbPath: ADB_PATH,
      serverPath: SERVER_PATH,
      logger: { warn, log },
    })
    streams.set(key, stream)
    log(`➕ 新建 Stream ${key}`)
  }
  return stream
}

/** 启动某台设备的流。 */
async function startStream(serial) {
  const stream = getStream(serial)
  if (stream === undefined) return { ok: false, error: '没有指定设备。' }
  const result = await stream.start()
  if (result.ok !== true) {
    log(`❌ 启动 ${serial} 失败：${result.error}`)
  } else {
    log(`✅ 流已启动 ${serial}  ${stream.width}×${stream.height}  ${stream.codec}`)
  }
  return result
}

/** 停止某台设备的流，并从 Map 移除。 */
async function stopStream(serial, reason = '手动停止') {
  const key = String(serial ?? '').trim()
  const stream = streams.get(key)
  if (stream === undefined) return { ok: true, note: '没有这条流' }
  // 通知订阅者：画面作废
  stream.broadcastText(JSON.stringify({ type: 'status', event: 'reset', serial: key, reason }))
  for (const client of stream.clients) {
    try { client.close() } catch { /* 忽略 */ }
  }
  stream.clients.clear()
  await stream.stop()
  streams.delete(key)
  log(`🗑  Stream 已移除 ${key}（${reason}）`)
  return { ok: true }
}

/**
 * 连续缺席计数：serial → 连续多少次轮询没看到它。
 *
 * 为什么要这个：`adb devices` 会因为 adb server 重启、scrcpy-server 重新拉起、
 * USB 供电抖动等原因出现**瞬时空窗**（一次轮询看不到设备、下一次又回来了）。
 * 只凭一次缺席就杀流会造成误杀 —— 实测见过「手机根本没拔，流却被移除，
 * 12 秒后又自己建回来」。
 *
 * 所以必须连续 MISS_THRESHOLD 次缺席才认定设备真的掉了。
 */
const missCount = new Map()
const MISS_THRESHOLD = 3

/** 轮询设备列表；掉线的设备自动停流。 */
async function pollDevices() {
  const result = await runAdbGlobal(['devices', '-l'])
  if (result.ok !== true) {
    warn(`adb devices 失败：${result.error ?? result.stderr}`)
    return
  }
  devices = parseDevices(result.stdout)
  for (const d of devices) deviceInfo.set(d.serial, d)

  const online = new Set(devices.filter((d) => d.state === 'device').map((d) => d.serial))

  for (const serial of [...streams.keys()]) {
    const d = devices.find((x) => x.serial === serial)
    const present = online.has(serial)
    const badState = d !== undefined && d.state !== 'device'

    if (present) {
      // 回来了：清零缺席计数
      missCount.delete(serial)
      continue
    }

    const n = (missCount.get(serial) ?? 0) + 1
    missCount.set(serial, n)

    if (n < MISS_THRESHOLD) {
      // 还在容忍窗口内：不清流，只是打个日志
      warn(`设备 ${serial} 暂不可见（${n}/${MISS_THRESHOLD}），先不动它的流`)
      continue
    }

    missCount.delete(serial)
    if (badState) {
      warn(`设备 ${serial} 状态为 ${d.state}，停流`)
      await stopStream(serial, `设备状态 ${d.state}`)
    } else {
      warn(`设备 ${serial} 连续 ${MISS_THRESHOLD} 次不可见，认定已断开，停流`)
      await stopStream(serial, '设备已断开')
    }
  }
}

// ================= HTTP =================

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(payload)
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (c) => {
      data += String(c)
      if (data.length > 1 << 20) req.destroy()
    })
    req.on('end', () => {
      try { resolve(data.length ? JSON.parse(data) : {}) } catch { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(fs.readFileSync(path.join(__dirname, 'index.html')))
    return
  }

  if (url.pathname === '/api/devices') {
    sendJson(res, 200, {
      ok: true,
      devices: devices.map((d) => ({
        ...d,
        stream: streams.get(d.serial)?.status() ?? null,
      })),
      streams: [...streams.keys()],
    })
    return
  }

  if (url.pathname === '/api/start' || url.pathname === '/api/stop' || url.pathname === '/api/reset') {
    const body = await readBody(req)
    const serial = String(body.serial ?? url.searchParams.get('serial') ?? '').trim()
    if (serial.length === 0) { sendJson(res, 400, { ok: false, error: '缺少 serial' }); return }

    if (url.pathname === '/api/start') {
      const result = await startStream(serial)
      sendJson(res, 200, result)
      return
    }
    if (url.pathname === '/api/stop') {
      sendJson(res, 200, await stopStream(serial, '手动停止'))
      return
    }
    // /api/reset：强制吐关键帧
    const stream = streams.get(serial)
    if (stream === undefined) { sendJson(res, 404, { ok: false, error: '没有这条流' }); return }
    const ok = stream.resetVideo()
    sendJson(res, 200, { ok, serial, resetCount: stream.resetCount })
    return
  }

  if (url.pathname === '/shot') {
    // 截图降级：adb exec-out screencap
    const serial = String(url.searchParams.get('serial') ?? '').trim()
    if (serial.length === 0) { sendJson(res, 400, { ok: false, error: '缺少 serial' }); return }
    const child = spawn(ADB_PATH, ['-s', serial, 'exec-out', 'screencap', '-p'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' })
    child.stdout.pipe(res)
    child.on('error', () => { try { res.end() } catch { /* 忽略 */ } })
    return
  }

  if (url.pathname === '/healthz') {
    sendJson(res, 200, {
      ok: true,
      adb: ADB_PATH,
      // 注意：回退到 PATH 上的 adb 时 ADB_PATH 是裸命令名 "adb.exe"，
      // fs.existsSync 只查当前目录会误报 false。用 adbUsable 表示真实可用性。
      adbBundled: fs.existsSync(path.join(__dirname, 'vendor', 'adb.exe')),
      adbUsable: adbVersion !== null,
      adbVersion,
      serverExists: fs.existsSync(SERVER_PATH),
      devices: devices.length,
      streams: [...streams.values()].map((s) => s.status()),
    })
    return
  }

  sendJson(res, 404, { ok: false, error: '未知路由' })
})

// ================= WebSocket 订阅 =================

/**
 * 安全地拒绝一个 upgrade 请求。
 *
 * 必须先挂 error 监听再 end/destroy：裸 socket 上一旦出现 ECONNRESET，
 * Node 会抛未捕获的 'error' 事件直接打挂整个进程（实测踩过）。
 * 任何人对 /stream?serial=不存在 发连接后立刻断开都能触发，等于 DoS。
 *
 * @param {import('node:net').Socket} socket
 * @param {string} statusLine
 */
function rejectUpgrade(socket, statusLine) {
  // 已销毁/已结束的 socket 不用再管
  if (socket.destroyed) return
  let done = false
  const finish = () => {
    if (done) return
    done = true
    try { socket.destroy() } catch { /* 忽略 */ }
  }
  // 吞掉 error，绝不让它冒泡成 unhandled
  socket.on('error', finish)
  socket.on('close', finish)
  try {
    socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`)
  } catch {
    finish()
  }
}

server.on('upgrade', (req, socket, head) => {
  // 入口第一件事就兜住 error：upgrade 的 socket 是裸的，任何路径出 ECONNRESET
  // 都会变成 unhandled 'error' 打挂整个进程。下面的 rejectUpgrade / WsConnection
  // 各自还会再挂自己的 handler，这里是最后一道防线。
  socket.on('error', () => {
    try { socket.destroy() } catch { /* 忽略 */ }
  })

  const url = new URL(req.url, 'http://x')
  if (url.pathname !== '/stream') { rejectUpgrade(socket, '404 Not Found'); return }

  const serial = String(url.searchParams.get('serial') ?? '').trim()
  const stream = streams.get(serial)
  if (stream === undefined) {
    rejectUpgrade(socket, '404 Not Found')
    return
  }

  const response = handshakeResponse(req)
  if (response === undefined) {
    rejectUpgrade(socket, '400 Bad Request')
    return
  }
  socket.write(response)

  const conn = new WsConnection(socket)
  stream.clients.add(conn)
  log(`🖥  浏览器订阅 ${serial}（该流 ${stream.clients.size} 个）`)

  // 补发 meta：否则中途连上的浏览器不知道 codec/尺寸、解不出画面
  conn.sendText(JSON.stringify(stream.meta()))
  // 回放整段 GOP：保证第一帧是关键帧，否则 WebCodecs 抛
  // "A key frame is required after configure() or flush()"
  for (const frame of stream.gopFrames()) {
    try { conn.sendBinary(frame) } catch { break }
  }
  // 订阅后立刻逼一个关键帧，治「重连后画面不是最新」
  stream.resetVideo()

  conn.onMessage = (frame) => {
    if (frame.opcode !== 0x1) return
    try {
      stream.handleControlMessage(JSON.parse(frame.payload.toString('utf8')))
    } catch {
      // 忽略坏消息
    }
  }
  conn.onClose = () => {
    stream.clients.delete(conn)
    log(`🔌 浏览器离开 ${serial}（该流 ${stream.clients.size} 个）`)
  }

  // head 里可能有紧跟的数据，喂进解析器
  if (head && head.length > 0) {
    for (const f of conn.parser.push(head)) {
      if (f.opcode === 0x1) {
        try { stream.handleControlMessage(JSON.parse(f.payload.toString('utf8'))) } catch { /* 忽略 */ }
      }
    }
  }
})

// ================= 启动 =================

async function main() {
  // 探测 adb 是否真的能跑（不分 bundled 还是 PATH 上的）
  const ver = await runAdbGlobal(['version'], 8000)
  if (ver.ok === true) {
    adbVersion = String(ver.stdout).split(/\r?\n/)[0].trim() || 'unknown'
    log(`adb 可用：${ADB_PATH}  ${adbVersion}`)
  } else {
    adbVersion = null
    warn(`adb 不可用：${ADB_PATH}  ${ver.error ?? ver.stderr ?? ''}`)
    warn('  用 --adb 指定路径，或把 adb 加进 PATH（Android SDK platform-tools）')
  }
  if (!fs.existsSync(SERVER_PATH)) {
    warn(`找不到 scrcpy-server：${SERVER_PATH}（用 --server 指定）`)
  }

  await pollDevices()
  log(`启动时发现 ${devices.length} 台设备：${devices.map((d) => `${d.serial}(${d.state})`).join(', ') || '无'}`)

  server.listen(LISTEN_PORT, '0.0.0.0', () => {
    log('')
    log('══════════════════════════════════════════')
    log('  多设备 scrcpy 服务已启动')
    log('  浏览器打开： http://127.0.0.1:' + LISTEN_PORT)
    log('  健康检查：   http://127.0.0.1:' + LISTEN_PORT + '/healthz')
    log('  设备列表：   http://127.0.0.1:' + LISTEN_PORT + '/api/devices')
    log('  adb：        ' + ADB_PATH)
    log('══════════════════════════════════════════')
    log('')
  })

  // 每 3 秒轮询设备，掉线自动停流
  setInterval(() => { void pollDevices() }, 3000)

  // 每 15 秒汇报
  setInterval(() => {
    const summary = [...streams.values()].map((s) => {
      const st = s.status()
      return `${s.serial}:${st.running ? '运行' : '停'} ${st.width}×${st.height} 帧${st.framesSent} 客户端${st.clients}`
    })
    log(`状态：设备${devices.length} 流${streams.size}  ${summary.join(' | ') || '无流'}`)
  }, 15000)
}

process.on('SIGINT', async () => {
  log('收到中断，清理中…')
  for (const serial of [...streams.keys()]) {
    await stopStream(serial, '进程退出')
  }
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 800)
})

/**
 * 只在被直接执行时启动（`node server.js`）。
 * 被 import 时（自测、依赖探针）不 listen，方便安全加载。
 */
const isDirectRun = (() => {
  try {
    return process.argv[1] !== undefined &&
      path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

if (isDirectRun) {
  main().catch((error) => {
    console.error('启动失败：', error)
    process.exit(1)
  })
}

export { server, streams, devices, pollDevices, startStream, stopStream }
