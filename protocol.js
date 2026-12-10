/**
 * scrcpy 协议解析（纯函数 + 环形缓冲，无副作用）。
 *
 * 协议来源：https://github.com/Genymobile/scrcpy/blob/master/doc/develop.md
 * 视频 socket 字节流顺序：
 *   1. codec id (u32 BE)         h264 = 0x68323634
 *   2. session packet (12 字节)   byte0 bit7=1；byte4-7 宽；byte8-11 高
 *   3. 媒体包 × N                 12 字节帧头 + payload
 *      帧头：bit7=0 媒体包 / bit6=config / bit5=关键帧；低 61 位 PTS；后 4 字节包长
 *
 * 性能要点（修掉插件的 O(n²)）：
 *   插件每来一个 chunk 就 `Buffer.concat([this.buffer, chunk])`，高码率下是 O(n²)。
 *   这里用 ByteQueue：读写偏移 + 摊还 O(1) 扩容/压缩，不整体重拼。
 */

/** codec id 数字 → 名字。 */
const CODEC_IDS = {
  '0x68323634': 'h264',
  '0x68323635': 'h265',
  '0x00617631': 'av1',
  '0x00767038': 'vp8',
  '0x00767039': 'vp9',
}

/** Android MotionEvent action（与 @yume-chan/scrcpy 的枚举一致）。 */
export const MotionAction = {
  Down: 0,
  Up: 1,
  Move: 2,
  Cancel: 3,
}

/** Android KeyEvent action。 */
export const KeyAction = {
  Down: 0,
  Up: 1,
}

/**
 * scrcpy server 用的 abstract socket 名。
 *
 * server 端用 Integer.parseInt(value, 0x10) 解析 scid（即按十六进制读），
 * socket 名又用 %08x 格式化。所以传十六进制串、socket 名也是 8 位十六进制。
 *
 * @param {number} scid
 * @returns {string}
 */
export function scrcpySocketName(scid) {
  const value = Number(scid)
  if (!Number.isFinite(value) || value === -1) return 'scrcpy'
  return `scrcpy_${(value >>> 0).toString(16).padStart(8, '0')}`
}

/**
 * 读 4 字节 codec id。
 * @param {Buffer} buffer
 * @returns {{id:string, name:string|undefined}|undefined}
 */
export function readCodecId(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return undefined
  const hex = `0x${buffer.readUInt32BE(0).toString(16).padStart(8, '0')}`
  return { id: hex, name: CODEC_IDS[hex] }
}

/**
 * 解析 12 字节 session packet。
 * byte0 最高位=1；bit0=client resized；byte4-7 宽；byte8-11 高。
 * @param {Buffer} buffer
 * @returns {{clientResized:boolean, width:number, height:number}|undefined}
 */
export function parseSessionPacket(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return undefined
  if ((buffer[0] & 0x80) === 0) return undefined
  return {
    clientResized: (buffer[0] & 0x01) !== 0,
    width: buffer.readUInt32BE(4),
    height: buffer.readUInt32BE(8),
  }
}

/**
 * 解析 12 字节媒体包帧头。
 *
 * PTS 是 61 位大端无符号整数，spread 在前 8 字节里（首字节高 3 位是标志）。
 * 用 BigInt 累加再掩码，避免 JS number 丢精度。
 *
 * @param {Buffer} buffer
 * @returns {{media:boolean, config:boolean, key:boolean, pts:number, size:number}|undefined}
 */
export function parseFrameHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return undefined
  const first = buffer[0]
  const media = (first & 0x80) === 0
  const config = (first & 0x40) !== 0
  const key = (first & 0x20) !== 0
  let pts = 0n
  for (let index = 0; index < 8; index += 1) pts = (pts << 8n) | BigInt(buffer[index])
  pts &= 0x1fffffffffffffffn
  return { media, config, key, pts: Number(pts), size: buffer.readUInt32BE(8) }
}

/**
 * 按 Annex-B 起始码拆 NAL。
 * @param {Buffer} buffer
 * @returns {Array<{type:number, data:Buffer}>}
 */
export function splitAnnexB(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return []
  const starts = []
  for (let index = 0; index + 3 < buffer.length; index += 1) {
    if (buffer[index] === 0x00 && buffer[index + 1] === 0x00 && buffer[index + 2] === 0x01) {
      starts.push({ at: index, length: 3 })
      index += 2
      continue
    }
    if (buffer[index] === 0x00 && buffer[index + 1] === 0x00 && buffer[index + 2] === 0x00 && buffer[index + 3] === 0x01) {
      starts.push({ at: index, length: 4 })
      index += 3
    }
  }
  if (starts.length === 0) return []
  const nals = []
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]
    const payloadStart = start.at + start.length
    const payloadEnd = index + 1 < starts.length ? starts[index + 1].at : buffer.length
    if (payloadEnd <= payloadStart) continue
    const data = buffer.subarray(payloadStart, payloadEnd)
    nals.push({ type: data[0] & 0x1f, data })
  }
  return nals
}

/**
 * 从 NAL 列表里找 SPS(7) / PPS(8)。
 * @param {Array<{type:number, data:Buffer}>} nals
 * @returns {{sps:Buffer|undefined, pps:Buffer|undefined}}
 */
export function extractSpsPps(nals) {
  let sps
  let pps
  for (const nal of Array.isArray(nals) ? nals : []) {
    if (nal.type === 7 && sps === undefined) sps = nal.data
    if (nal.type === 8 && pps === undefined) pps = nal.data
  }
  return { sps, pps }
}

/**
 * 从 SPS 的前三个字节构造 WebCodecs 的 codec 字符串。
 * @param {Buffer} sps 含 NAL header 的 SPS
 * @returns {string|undefined}
 */
export function spsToCodecString(sps) {
  if (!Buffer.isBuffer(sps) || sps.length < 4) return undefined
  const profile = sps[1]
  const constraints = sps[2]
  const level = sps[3]
  return `avc1.${profile.toString(16).padStart(2, '0')}${constraints.toString(16).padStart(2, '0')}${level.toString(16).padStart(2, '0')}`
}

/**
 * 把若干 NAL 拼回 Annex-B 字节流（前面补 4 字节起始码）。
 * @param {Array<Buffer>} nals
 * @returns {Buffer}
 */
export function joinAnnexB(nals) {
  const parts = []
  for (const nal of Array.isArray(nals) ? nals : []) {
    if (!Buffer.isBuffer(nal) || nal.length === 0) continue
    parts.push(Buffer.from([0x00, 0x00, 0x00, 0x01]))
    parts.push(nal)
  }
  return Buffer.concat(parts)
}

/**
 * 增量字节队列 —— 替代 `Buffer.concat([buf, chunk])` 的 O(n²) 写法。
 *
 * 做法：单块 Buffer + 读偏移。写入时容量不够才扩容（翻倍），
 * 读偏移超过一半才压缩（copyWithin，摊还 O(1)），不每 chunk 重拼。
 */
export class ByteQueue {
  /** @param {number} [initialCapacity] */
  constructor(initialCapacity = 64 * 1024) {
    this.buf = Buffer.allocUnsafe(initialCapacity)
    this.read = 0
    this.write = 0
  }

  /** 可读字节数。 */
  get length() {
    return this.write - this.read
  }

  /**
   * 追加一块数据。
   * @param {Buffer|Uint8Array} chunk
   */
  push(chunk) {
    const src = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const needed = this.length + src.length
    if (needed > this.buf.length) {
      // 先压缩：把未读数据挪到开头，避免直接翻倍浪费
      if (this.read > 0) {
        this.buf.copyWithin(0, this.read, this.write)
        this.write -= this.read
        this.read = 0
      }
      if (needed > this.buf.length) {
        let capacity = this.buf.length
        while (capacity < needed) capacity *= 2
        const grown = Buffer.allocUnsafe(capacity)
        this.buf.copy(grown, 0, this.read, this.write)
        this.buf = grown
      }
    }
    src.copy(this.buf, this.write)
    this.write += src.length
  }

  /**
   * 取前 n 字节的视图（不消费）。数据不足 n 时返回 undefined。
   * @param {number} n
   * @returns {Buffer|undefined}
   */
  peek(n) {
    if (this.length < n) return undefined
    return this.buf.subarray(this.read, this.read + n)
  }

  /**
   * 消费 n 字节。
   * @param {number} n
   */
  consume(n) {
    this.read += n
    if (this.read >= this.write) {
      this.read = 0
      this.write = 0
      return
    }
    // 读偏移过半时压缩，保证摊还 O(1)
    if (this.read > this.buf.length / 2) {
      this.buf.copyWithin(0, this.read, this.write)
      this.write -= this.read
      this.read = 0
    }
  }

  /** 清空。 */
  clear() {
    this.read = 0
    this.write = 0
  }
}
