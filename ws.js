/**
 * 最小 WebSocket 服务端工具（RFC 6455），零依赖。
 *
 * 只做本项目需要的事：握手、发送文本/二进制、回复 ping/close、解析客户端的
 * close/ping/pong。不处理分片消息和扩展协商——浏览器发来的控制帧都很小。
 */
import { createHash } from 'node:crypto'

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** 计算 Sec-WebSocket-Accept。 */
export function acceptKey(key) {
  return createHash('sha1').update(`${String(key ?? '')}${WS_GUID}`).digest('base64')
}

/**
 * 生成 101 响应文本；缺少 key 时返回 undefined。
 * @param {{ headers: Record<string, string|string[]|undefined> }} req
 */
export function handshakeResponse(req) {
  const raw = req?.headers?.['sec-websocket-key']
  const key = Array.isArray(raw) ? raw[0] : raw
  if (typeof key !== 'string' || key.length === 0) return undefined
  return [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    '',
    '',
  ].join('\r\n')
}

/** 编码一个服务端帧（不掩码）。 */
export function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8')
  const length = body.length
  let header
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length])
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, body])
}

/** 增量帧解析器（客户端→服务端，帧带掩码）。 */
export class FrameParser {
  constructor() {
    this.buf = Buffer.alloc(0)
  }

  /**
   * 喂入一块数据，返回本次能解析出的完整帧。
   * @param {Buffer} chunk
   * @returns {Array<{opcode:number, payload:Buffer}>}
   */
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    const out = []
    for (;;) {
      if (this.buf.length < 2) break
      const b0 = this.buf[0]
      const b1 = this.buf[1]
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let off = 2
      if (len === 126) {
        if (this.buf.length < 4) break
        len = this.buf.readUInt16BE(2)
        off = 4
      } else if (len === 127) {
        if (this.buf.length < 10) break
        len = Number(this.buf.readBigUInt64BE(2))
        off = 10
      }
      const maskLen = masked ? 4 : 0
      const total = off + maskLen + len
      if (this.buf.length < total) break
      let payload = this.buf.subarray(off + maskLen, total)
      if (masked) {
        const mask = this.buf.subarray(off, off + 4)
        const un = Buffer.alloc(len)
        for (let i = 0; i < len; i++) un[i] = payload[i] ^ mask[i & 3]
        payload = un
      } else {
        payload = Buffer.from(payload)
      }
      out.push({ opcode, payload })
      this.buf = this.buf.subarray(total)
    }
    return out
  }
}

/**
 * 单个 WebSocket 连接的包装：暴露 sendText / sendBinary / bufferedAmount，
 * 供 Stream.broadcastText / broadcastBinary 使用。
 */
export class WsConnection {
  /**
   * @param {import('node:net').Socket} socket
   */
  constructor(socket) {
    this.socket = socket
    this.parser = new FrameParser()
    this.closed = false
    /** 下游积压字节数（用于慢客户端丢 GOP）。 */
    this.bufferedAmount = 0
    /** 正在等关键帧（慢客户端丢帧恢复中）。 */
    this.waitingKey = false
    /** @type {((frame:{opcode:number,payload:Buffer}) => void)|undefined} */
    this.onMessage = undefined
    /** @type {(() => void)|undefined} */
    this.onClose = undefined

    try { socket.setNoDelay(true) } catch { /* 忽略 */ }

    socket.on('data', (chunk) => {
      for (const frame of this.parser.push(chunk)) {
        if (frame.opcode === 0x9) {          // ping → pong
          this.#write(encodeFrame(0xa, frame.payload))
          continue
        }
        if (frame.opcode === 0xa) continue   // pong，忽略
        if (frame.opcode === 0x8) {          // close
          this.close()
          return
        }
        if (frame.opcode === 0x1 || frame.opcode === 0x2) {
          try { this.onMessage?.(frame) } catch { /* 忽略回调异常 */ }
        }
      }
    })
    socket.on('close', () => this.#markClosed())
    socket.on('error', () => this.#markClosed())
  }

  #write(buffer) {
    if (this.closed) return
    try {
      this.socket.write(buffer)
      this.bufferedAmount = this.socket.writableLength ?? 0
    } catch {
      this.#markClosed()
    }
  }

  /** 发文本。 */
  sendText(text) {
    this.#write(encodeFrame(0x1, Buffer.from(String(text), 'utf8')))
  }

  /** 发二进制。 */
  sendBinary(payload) {
    this.#write(encodeFrame(0x2, Buffer.isBuffer(payload) ? payload : Buffer.from(payload)))
  }

  #markClosed() {
    if (this.closed) return
    this.closed = true
    try { this.onClose?.() } catch { /* 忽略 */ }
  }

  /** 主动关闭。 */
  close() {
    if (this.closed) return
    try { this.socket.write(encodeFrame(0x8, Buffer.alloc(0))) } catch { /* 忽略 */ }
    try { this.socket.end() } catch { /* 忽略 */ }
    this.#markClosed()
  }
}
