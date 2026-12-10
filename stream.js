/**
 * 单设备 scrcpy 流：视频接收 + 控制发送 + GOP 缓存 + stall 自愈。
 *
 * 一个 Stream 实例只管一台设备（serial）。多设备由 server.js 的 Map<serial, Stream> 管理。
 *
 * 相比 DSH 插件的关键改动：
 *   1. 字节缓冲用 ByteQueue（摊还 O(1)），替代插件的 `Buffer.concat` O(n²)。
 *   2. stall watchdog：长时间收不到帧 → 先发 resetVideo 逼关键帧，再不行就重启流。
 *      这治的是「接线松了重连后画面不是最新、一直卡住」——TCP 松线不会立刻 close，
 *      没人主动 reset 的话浏览器会一直抱着最后一帧。
 *   3. 每个流独立持有 meta / GOP 缓存，设备掉了只清自己那份。
 */
import { spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { existsSync } from 'node:fs'
import net from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import {
  ScrcpyControlMessageSerializer,
  ScrcpyOptions5_0_1,
  AndroidMotionEventAction,
  AndroidKeyEventAction,
} from '@yume-chan/scrcpy'
import {
  ByteQueue,
  MotionAction,
  parseFrameHeader,
  parseSessionPacket,
  readCodecId,
  scrcpySocketName,
  splitAnnexB,
  extractSpsPps,
  spsToCodecString,
  joinAnnexB,
} from './protocol.js'

const REMOTE_SERVER = '/data/local/tmp/scrcpy-server.jar'

/** 默认配置（可用环境变量覆盖）。 */
export const DEFAULTS = {
  videoMaxSize: 720,
  videoBitRate: 8_000_000,
  videoFps: 30,
  videoCodecOptions: 'i-frame-interval:float=1',
  /** 多久收不到帧就认为 stall（毫秒）。 */
  stallMs: 4000,
  /** stall 后等 resetVideo 生效多久，没用就重启整条流（毫秒）。 */
  restartAfterMs: 6000,
}

/** 杀进程树（Windows 下 child.kill 杀不掉 adb shell 的子进程）。 */
function killTree(child) {
  if (child === undefined || child === null || child.killed) return
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer.on('error', () => {})
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    // 忽略
  }
}

/** 找一个空闲本地端口。 */
function getFreePort() {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.on('error', () => resolve(0))
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

/** 连一次本地端口。 */
function connectOnce(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false
    const client = net.createConnection({ host: '127.0.0.1', port })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      client.destroy()
      resolve({ ok: false, error: '连接超时' })
    }, timeoutMs)
    client.on('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: true, socket: client })
    })
    client.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, error: error.message })
    })
  })
}

/**
 * 连 scrcpy 的 video + control 两个 socket，并等 video 真的收到首包。
 *
 * 为什么不能只看 TCP connect：adb forward 在设备端还没有 LocalServerSocket 监听时
 * 也会先 accept 再 close。另外开了 control 后，server 先 accept video 再 accept
 * control，两个都连上才开始发视频数据——所以必须成对连接。
 */
async function connectVideoControl(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    const video = await connectOnce(port)
    if (video.ok !== true) {
      lastError = video.error
      await delay(220)
      continue
    }
    const control = await connectOnce(port)
    if (control.ok !== true) {
      video.socket.destroy()
      lastError = control.error
      await delay(220)
      continue
    }
    const firstChunk = await new Promise((resolvePromise) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolvePromise(undefined)
      }, 1800)
      const finish = (chunk) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise(chunk)
      }
      video.socket.once('data', (chunk) => {
        video.socket.pause()
        finish(chunk)
      })
      video.socket.once('close', () => finish(undefined))
      video.socket.once('error', () => finish(undefined))
    })
    if (Buffer.isBuffer(firstChunk) && firstChunk.length > 0) {
      return { ok: true, video: video.socket, control: control.socket, firstChunk }
    }
    video.socket.destroy()
    control.socket.destroy()
    lastError = '连接在首包前被关闭'
    await delay(220)
  }
  return { ok: false, error: lastError || '连接 scrcpy server 超时' }
}

export class Stream {
  /**
   * @param {object} options
   * @param {string} options.serial            设备序列号（adb devices 报的）
   * @param {string} options.adbPath           adb 可执行文件
   * @param {string} options.serverPath        本地 scrcpy-server 文件
   * @param {object} [options.config]          覆盖 DEFAULTS
   * @param {object} [options.logger]
   */
  constructor(options) {
    this.serial = String(options.serial ?? '').trim()
    this.adbPath = options.adbPath
    this.serverPath = options.serverPath
    this.config = { ...DEFAULTS, ...(options.config ?? {}) }
    this.logger = options.logger ?? console

    /** 下游 WebSocket 客户端（浏览器）。 */
    this.clients = new Set()

    this.serverChild = undefined
    this.socket = undefined
    this.controlSocket = undefined
    this.controlSerializer = new ScrcpyControlMessageSerializer(new ScrcpyOptions5_0_1({ control: true }))
    this.controlError = ''

    this.port = 0
    this.scid = 0
    this.running = false
    this.error = ''
    this.serverLog = ''
    this.stage = 'idle'

    this.width = 0
    this.height = 0
    this.codec = ''
    this.sps = undefined
    this.pps = undefined

    /** 环形缓冲（替代 Buffer.concat）。 */
    this.queue = new ByteQueue(256 * 1024)
    this.phase = 'codec'
    this.frameCounter = 0

    /** 统计。 */
    this.framesSent = 0
    this.bytesSent = 0
    this.lastFrameAt = 0
    this.resetCount = 0
    this.restartCount = 0

    /** GOP 缓存：从最近关键帧起的整段（已编码成 WebSocket 帧），供新客户端回放。 */
    this.gop = []

    this.starting = undefined
    this.stopping = false
    this.watchdog = undefined
  }

  /** 控制通道是否可用。 */
  controlReady() {
    return this.controlSocket !== undefined && this.controlSocket.destroyed !== true
  }

  /** 当前元信息（发给浏览器，让它知道 codec 和尺寸）。 */
  meta() {
    return {
      type: 'meta',
      serial: this.serial,
      codec: this.codec || 'avc1.42e01e',
      width: this.width,
      height: this.height,
      running: this.running,
    }
  }

  status() {
    return {
      serial: this.serial,
      running: this.running,
      stage: this.stage,
      width: this.width,
      height: this.height,
      codec: this.codec,
      clients: this.clients.size,
      control: this.controlReady(),
      controlError: this.controlError || undefined,
      port: this.port,
      socketName: this.scid ? scrcpySocketName(this.scid) : '',
      framesSent: this.framesSent,
      bytesSent: this.bytesSent,
      resetCount: this.resetCount,
      restartCount: this.restartCount,
      lastFrameAt: this.lastFrameAt,
      msSinceFrame: this.lastFrameAt > 0 ? Date.now() - this.lastFrameAt : null,
      error: this.error || undefined,
    }
  }

  // ================= 下游广播 =================

  /**
   * 广播文本消息给所有浏览器客户端。
   * @param {string} text
   */
  broadcastText(text) {
    for (const client of this.clients) {
      try {
        client.sendText(text)
      } catch {
        // 客户端写入失败由它自己的 close 处理
      }
    }
  }

  /**
   * 广播二进制帧。
   * 慢客户端积压时整段 GOP 丢掉，等下一个关键帧再恢复，避免延迟无限增长。
   * @param {Buffer} payload
   */
  broadcastBinary(payload) {
    const isKey = (payload[0] & 1) === 1
    for (const client of this.clients) {
      if (typeof client.sendBinary !== 'function') continue
      const busy = (client.bufferedAmount ?? 0) > 256 * 1024
      if (client.waitingKey === true) {
        if (!isKey) continue
        client.waitingKey = false
      } else if (busy && !isKey) {
        client.waitingKey = true
        continue
      }
      try {
        client.sendBinary(payload)
      } catch {
        // 同上
      }
    }
  }

  // ================= 控制 =================

  /**
   * 写一条 scrcpy 控制消息。
   * @param {Uint8Array} bytes
   */
  writeControl(bytes) {
    if (this.controlReady() !== true) return false
    try {
      this.controlSocket.write(Buffer.from(bytes))
      return true
    } catch (error) {
      this.controlError = error instanceof Error ? error.message : String(error)
      return false
    }
  }

  /**
   * 触摸事件。坐标是视频坐标系 0..width / 0..height。
   * @param {number} action MotionAction
   * @param {number} x
   * @param {number} y
   * @param {number} [pressure]
   */
  touch(action, x, y, pressure = 1) {
    const width = this.width || 0
    const height = this.height || 0
    if (!(width > 0) || !(height > 0)) return false
    return this.writeControl(
      this.controlSerializer.injectTouch({
        action,
        pointerId: -2n,
        pointerX: Math.max(0, Math.min(width, Math.round(x))),
        pointerY: Math.max(0, Math.min(height, Math.round(y))),
        videoWidth: width,
        videoHeight: height,
        pressure,
        buttons: 0,
      }),
    )
  }

  /** 按键（down + up 一次配对）。 */
  key(keyCode) {
    if (!this.writeControl(this.controlSerializer.injectKeyCode({
      action: AndroidKeyEventAction.Down, keyCode, repeat: 0, metaState: 0,
    }))) return false
    return this.writeControl(this.controlSerializer.injectKeyCode({
      action: AndroidKeyEventAction.Up, keyCode, repeat: 0, metaState: 0,
    }))
  }

  /** 文本输入。 */
  text(value) {
    return this.writeControl(this.controlSerializer.injectText(String(value ?? '')))
  }

  /** 滚轮。 */
  scroll(direction, amount = 1) {
    const width = this.width || 0
    const height = this.height || 0
    if (!(width > 0) || !(height > 0)) return false
    const value = Math.max(0.1, Math.min(20, Number(amount) || 1))
    const scrollX = direction === 'left' ? value : direction === 'right' ? -value : 0
    const scrollY = direction === 'up' ? value : direction === 'down' ? -value : 0
    const bytes = this.controlSerializer.injectScroll({
      pointerX: Math.round(width / 2),
      pointerY: Math.round(height / 2),
      videoWidth: width,
      videoHeight: height,
      scrollX,
      scrollY,
    })
    if (bytes === undefined) return false
    return this.writeControl(bytes)
  }

  /**
   * 强制编码器立刻吐一个关键帧。
   * 这是治「重连后画面不是最新 / 一直卡住」的关键动作。
   */
  resetVideo() {
    if (typeof this.controlSerializer.resetVideo !== 'function') return false
    const ok = this.writeControl(this.controlSerializer.resetVideo())
    if (ok) this.resetCount += 1
    return ok
  }

  /**
   * 处理浏览器发来的控制消息。
   * @param {object} message
   */
  handleControlMessage(message) {
    if (message === null || typeof message !== 'object') return
    if (message.type === 'touch') {
      const action = { down: MotionAction.Down, up: MotionAction.Up, move: MotionAction.Move, cancel: MotionAction.Cancel }[String(message.action)]
      if (action === undefined) return
      this.touch(action, Number(message.x), Number(message.y), action === MotionAction.Up ? 0 : 1)
    } else if (message.type === 'key' && Number.isFinite(Number(message.keyCode))) {
      this.key(Number(message.keyCode))
    } else if (message.type === 'scroll') {
      this.scroll(String(message.direction ?? 'down'), Number(message.amount) || 1)
    } else if (message.type === 'text') {
      this.text(message.text)
    } else if (message.type === 'resetVideo') {
      this.resetVideo()
    }
  }

  // ================= adb =================

  /** 跑一条 adb 命令。 */
  runAdb(args, timeoutMs = 15000) {
    return new Promise((resolve) => {
      const child = spawn(this.adbPath, ['-s', this.serial, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        killTree(child)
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
   * push scrcpy-server。
   *
   * 不能只推一次就缓存：scrcpy.exe 退出时会按自己的 cleanup 规则删掉
   * /data/local/tmp/scrcpy-server.jar，缓存会导致下次 ClassNotFoundException。
   * 733KB 只要几毫秒，每次都推。
   */
  async pushServer() {
    if (!existsSync(this.serverPath)) {
      return { ok: false, error: `找不到 scrcpy-server：${this.serverPath}` }
    }
    const pushed = await this.runAdb(['push', this.serverPath, REMOTE_SERVER], 90000)
    if (pushed.ok !== true) return { ok: false, error: `推送 scrcpy-server 失败：${pushed.error ?? pushed.stderr}` }
    return { ok: true }
  }

  // ================= 生命周期 =================

  /** 启动推流。 */
  async start() {
    if (this.serial.length === 0) return { ok: false, error: '没有指定设备。' }
    if (this.running) return { ok: true, ...this.status() }
    if (this.starting !== undefined) return this.starting
    this.starting = this.#start()
    try {
      return await this.starting
    } finally {
      this.starting = undefined
    }
  }

  async #start() {
    await this.stop()
    this.stopping = false
    this.error = ''
    this.controlError = ''
    this.serverLog = ''

    this.stage = 'push'
    const pushed = await this.pushServer()
    if (pushed.ok !== true) return { ok: false, error: pushed.error }

    this.scid = randomInt(1, 0x7fffffff)
    this.port = await getFreePort()
    if (!this.port) return { ok: false, error: '找不到空闲端口给 scrcpy 使用。' }

    this.stage = 'forward'
    const forward = await this.runAdb(['forward', `tcp:${this.port}`, `localabstract:${scrcpySocketName(this.scid)}`])
    if (forward.ok !== true) return { ok: false, error: `adb forward 失败：${forward.error ?? forward.stderr}` }

    const args = [
      '-s', this.serial, 'shell',
      `CLASSPATH=${REMOTE_SERVER}`,
      'app_process', '/',
      'com.genymobile.scrcpy.Server', '5.0.1',
      // server 用 Integer.parseInt(value, 0x10) 解析 scid，即按十六进制读
      `scid=${this.scid.toString(16)}`,
      'log_level=info',
      'audio=false',
      'control=true',
      'cleanup=false',
      'tunnel_forward=true',
      'send_device_meta=false',
      'send_dummy_byte=false',
      `max_size=${this.config.videoMaxSize}`,
      `video_bit_rate=${this.config.videoBitRate}`,
      `max_fps=${this.config.videoFps}`,
      'video_codec=h264',
    ]
    if (this.config.videoCodecOptions) args.push(`video_codec_options=${this.config.videoCodecOptions}`)

    this.stage = 'spawn'
    let child
    try {
      child = spawn(this.adbPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (error) {
      await this.removeForward()
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    this.serverChild = child
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
      if (stderr.length > 4000) stderr = stderr.slice(-4000)
      this.serverLog = stderr
    })
    child.on('exit', () => {
      if (this.serverChild === child) {
        this.serverChild = undefined
        if (this.running) {
          this.running = false
          this.error = stderr.trim() || 'scrcpy server 已退出'
          this.broadcastText(JSON.stringify({ type: 'status', event: 'reset', serial: this.serial, reason: this.error }))
        }
      }
    })

    this.stage = 'connect'
    const connected = await connectVideoControl(this.port, 12000)
    if (connected.ok !== true) {
      killTree(child)
      this.serverChild = undefined
      await this.removeForward()
      return { ok: false, error: connected.error || stderr.trim() || '连接 scrcpy server 失败' }
    }

    this.socket = connected.video
    this.controlSocket = connected.control
    // 触摸/按键都是很小的包，Nagle 会攒包导致 40–200ms 的控制延迟
    try {
      this.socket.setNoDelay(true)
      this.controlSocket.setNoDelay(true)
    } catch {
      // 忽略
    }
    this.controlSocket.on('error', (error) => {
      this.controlError = error instanceof Error ? error.message : String(error)
    })
    this.controlSocket.on('close', () => {
      if (this.controlSocket === undefined) return
      this.controlSocket = undefined
    })
    // 设备可能通过 control socket 回传剪贴板等消息，先读掉避免缓冲堆积
    this.controlSocket.on('data', () => {})

    this.running = true
    this.stage = 'streaming'
    this.queue.clear()
    this.phase = 'codec'
    this.sps = undefined
    this.pps = undefined
    this.codec = ''
    this.width = 0
    this.height = 0
    this.gop = []
    this.lastFrameAt = Date.now()

    const onData = (chunk) => this.feed(chunk)
    if (Buffer.isBuffer(connected.firstChunk) && connected.firstChunk.length > 0) this.feed(connected.firstChunk)
    this.socket.on('data', onData)
    this.socket.resume()
    this.socket.on('error', (error) => {
      if (this.stopping) return
      this.error = error instanceof Error ? error.message : String(error)
      void this.stop()
    })
    this.socket.on('close', () => {
      if (this.stopping) return
      if (this.running) {
        this.error = this.error || 'scrcpy 视频连接已关闭'
        void this.stop()
      }
    })

    this.#startWatchdog()
    return { ok: true, ...this.status() }
  }

  /** 停止推流并清理。 */
  async stop() {
    this.stopping = true
    this.#stopWatchdog()
    this.running = false
    this.stage = 'stopping'

    if (this.socket !== undefined) {
      try { this.socket.destroy() } catch { /* 忽略 */ }
      this.socket = undefined
    }
    if (this.controlSocket !== undefined) {
      try { this.controlSocket.destroy() } catch { /* 忽略 */ }
      this.controlSocket = undefined
    }
    if (this.serverChild !== undefined) {
      killTree(this.serverChild)
      this.serverChild = undefined
    }
    await this.removeForward()

    this.stage = 'idle'
    this.gop = []
    this.queue.clear()
    this.stopping = false
    return { ok: true }
  }

  /** 移除 adb forward。 */
  async removeForward() {
    if (this.port === 0) return
    try {
      await this.runAdb(['forward', '--remove', `tcp:${this.port}`], 5000)
    } catch {
      // 忽略
    }
  }

  // ================= stall watchdog =================

  #startWatchdog() {
    this.#stopWatchdog()
    const tick = Math.max(1000, Math.floor(this.config.stallMs / 2))
    this.watchdog = setInterval(() => {
      if (!this.running || this.stopping) return
      const idle = Date.now() - this.lastFrameAt
      if (idle < this.config.stallMs) return

      // 第一道：逼编码器吐关键帧
      if (idle < this.config.restartAfterMs) {
        if (this.resetVideo()) {
          this.logger.warn?.(`[${this.serial}] stall ${idle}ms → resetVideo`)
        }
        return
      }
      // 第二道：resetVideo 也没用，整条流重启
      this.restartCount += 1
      this.logger.warn?.(`[${this.serial}] stall ${idle}ms → 重启流（第 ${this.restartCount} 次）`)
      this.broadcastText(JSON.stringify({ type: 'status', event: 'reset', serial: this.serial, reason: '流停滞，正在重启' }))
      void this.stop().then(() => this.start()).catch(() => {})
    }, tick)
    this.watchdog.unref?.()
  }

  #stopWatchdog() {
    if (this.watchdog !== undefined) {
      clearInterval(this.watchdog)
      this.watchdog = undefined
    }
  }

  // ================= 字节流解析 =================

  /**
   * 喂入一块字节。
   * @param {Buffer} chunk
   */
  feed(chunk) {
    this.queue.push(chunk)
    let progressed = true
    while (progressed) {
      progressed = false

      if (this.phase === 'codec') {
        const head = this.queue.peek(4)
        if (head === undefined) return
        const codec = readCodecId(head)
        this.queue.consume(4)
        if (codec?.name !== 'h264') {
          this.error = `不支持的视频编码：${codec?.name ?? codec?.id ?? '未知'}`
          this.running = false
          this.broadcastText(JSON.stringify({ type: 'status', event: 'reset', serial: this.serial, reason: this.error }))
          return
        }
        this.phase = 'session'
        progressed = true
        continue
      }

      if (this.phase === 'session') {
        const head = this.queue.peek(12)
        if (head === undefined) return
        const session = parseSessionPacket(head)
        if (session === undefined) {
          this.error = 'scrcpy session packet 解析失败'
          this.running = false
          return
        }
        this.queue.consume(12)
        this.width = session.width
        this.height = session.height
        this.phase = 'frame'
        this.broadcastText(JSON.stringify(this.meta()))
        progressed = true
        continue
      }

      // phase === 'frame'
      const head = this.queue.peek(12)
      if (head === undefined) return
      // 旋转时会重新插一个 session packet
      if ((head[0] & 0x80) !== 0) {
        const session = parseSessionPacket(head)
        if (session !== undefined) {
          this.queue.consume(12)
          this.width = session.width
          this.height = session.height
          this.broadcastText(JSON.stringify(this.meta()))
          progressed = true
          continue
        }
      }
      const header = parseFrameHeader(head)
      if (header === undefined || header.size <= 0) {
        // 帧头不合法：丢弃 1 字节继续找，防止死循环卡住
        this.queue.consume(1)
        continue
      }
      const full = this.queue.peek(12 + header.size)
      if (full === undefined) return
      const payload = full.subarray(12, 12 + header.size)
      this.queue.consume(12 + header.size)

      if (header.config === true) {
        // 必须先复制：payload 是环形缓冲的视图，consume() 压缩时 copyWithin 会原地改写
        // 底层内存。直接存视图的话 SPS/PPS 会被后续数据覆盖，关键帧拼错 → 花屏。
        const owned = Buffer.from(payload)
        const nals = splitAnnexB(owned)
        const { sps, pps } = extractSpsPps(nals)
        if (sps !== undefined) this.sps = Buffer.from(sps)
        if (pps !== undefined) this.pps = Buffer.from(pps)
        if (this.sps !== undefined && this.codec === '') {
          this.codec = spsToCodecString(this.sps) ?? ''
          this.broadcastText(JSON.stringify(this.meta()))
        }
        progressed = true
        continue
      }

      if (header.media === true) {
        let data = Buffer.from(payload)
        if (header.key === true && this.sps !== undefined) {
          data = Buffer.concat([joinAnnexB([this.sps, this.pps].filter((item) => item !== undefined)), data])
        }
        this.frameCounter += 1
        const stamps = header.pts > 0 ? header.pts : this.frameCounter * 16666
        // 转发格式（与 relay 页面约定）：[flags:1][ts:float64 BE:8][Annex-B payload]
        const frame = Buffer.allocUnsafe(9 + data.length)
        frame[0] = header.key === true ? 1 : 0
        frame.writeDoubleBE(stamps, 1)
        data.copy(frame, 9)
        this.framesSent += 1
        this.bytesSent += frame.length
        this.lastFrameAt = Date.now()
        // 维护 GOP 缓存：关键帧起新段，P 帧追加。新客户端连上时回放整段，
        // 保证它收到的第一帧就是关键帧（否则 WebCodecs 会抛
        // "A key frame is required after configure() or flush()"）。
        if (header.key === true) this.gop = [frame]
        else if (this.gop.length > 0) this.gop.push(frame)
        this.broadcastBinary(frame)
        progressed = true
      }
    }
  }

  /**
   * 取 GOP 缓存（已编码的 WebSocket 帧），供新客户端回放。
   * @returns {Buffer[]}
   */
  gopFrames() {
    return this.gop
  }
}
