/**
 * stream.js 的 feed() 自测：合成 scrcpy 字节流验证解析 + 环形缓冲别名安全。
 *
 * 重点验一个真实 bug：SPS/PPS 若存环形缓冲的视图，consume() 压缩时 copyWithin
 * 会原地改写底层内存，导致关键帧拼错 → 花屏。测试会先触发压缩再检查 SPS 完整性。
 *
 * 运行：node test-stream.mjs
 */
import { Stream } from './stream.js'
import { MotionAction } from './protocol.js'

let failed = 0
const check = (name, cond, detail) => {
  if (cond) console.log(`  PASS  ${name}${detail ? '  ' + detail : ''}`)
  else { failed++; console.log(`  FAIL  ${name}${detail ? '  ' + detail : ''}`) }
}

// ---------- 合成 scrcpy 字节流 ----------
const codecId = Buffer.from('68323634', 'hex')            // h264

function sessionPacket(width, height) {
  const b = Buffer.alloc(12)
  b[0] = 0x80                                            // bit7=1 标记 session
  b.writeUInt32BE(width, 4)
  b.writeUInt32BE(height, 8)
  return b
}

function frameHeader({ config = false, key = false, pts = 0, size }) {
  const b = Buffer.alloc(12)
  let first = 0                                          // bit7=0 → 媒体包
  if (config) first |= 0x40
  if (key) first |= 0x20
  // PTS 61 位大端，spread 在前 8 字节
  const big = BigInt(pts) & 0x1fffffffffffffffn
  for (let i = 7; i >= 0; i--) {
    b[i] = Number((big >> BigInt((7 - i) * 8)) & 0xffn)
  }
  b[0] = (b[0] & 0x1f) | first                           // 高 3 位是标志，低 5 位属 PTS
  b.writeUInt32BE(size, 8)
  return b
}

// 真实结构的 SPS/PPS（profile 0x42 constraints 0x00 level 0x1f → avc1.42001f）
const SPS = Buffer.from([0x67, 0x42, 0x00, 0x1f, 0x11, 0x22, 0x33, 0x44, 0x55])
const PPS = Buffer.from([0x68, 0xce, 0x3c, 0x80])
const configPayload = Buffer.concat([
  Buffer.from([0, 0, 0, 1]), SPS,
  Buffer.from([0, 0, 0, 1]), PPS,
])
const mediaPayload = Buffer.from([0x65, 0x88, 0x99, 0xaa, 0xbb, 0xcc])   // 假 IDR slice

function makeStream() {
  const s = new Stream({
    serial: 'test-serial',
    adbPath: 'fake-adb',
    serverPath: 'fake-server',
    logger: { warn() {}, log() {} },
  })
  // 假客户端：捕获广播出去的帧
  s.frames = []
  s.texts = []
  s.clients.add({
    bufferedAmount: 0,
    waitingKey: false,
    sendText: (t) => s.texts.push(JSON.parse(t)),
    sendBinary: (b) => s.frames.push(Buffer.from(b)),
  })
  return s
}

// ---------- 1) 基本解析链路 ----------
console.log('[1] feed() 解析链路：codec → session → config → media')
{
  const s = makeStream()
  s.feed(codecId)
  s.feed(sessionPacket(720, 404))
  check('session 后拿到尺寸', s.width === 720 && s.height === 404, `${s.width}x${s.height}`)
  check('phase 进入 frame', s.phase === 'frame', s.phase)

  s.feed(Buffer.concat([frameHeader({ config: true, size: configPayload.length }), configPayload]))
  check('config 后拿到 codec 字符串', s.codec === 'avc1.42001f', s.codec)
  check('SPS 已保存', !!s.sps && s.sps.length === SPS.length, `len=${s.sps?.length}`)
  check('PPS 已保存', !!s.pps && s.pps.length === PPS.length, `len=${s.pps?.length}`)

  s.feed(Buffer.concat([frameHeader({ key: true, pts: 12345, size: mediaPayload.length }), mediaPayload]))
  check('媒体帧已广播', s.frames.length === 1, `frames=${s.frames.length}`)
  check('framesSent 计数', s.framesSent === 1, `framesSent=${s.framesSent}`)

  const f = s.frames[0]
  check('帧头 flags=1（关键帧）', f[0] === 1, `flags=${f[0]}`)
  check('帧头时间戳大端 double', Math.abs(f.readDoubleBE(1) - 12345) < 1, `ts=${f.readDoubleBE(1)}`)
  // 关键帧必须前置 SPS/PPS
  const body = f.subarray(9)
  check('关键帧前置 SPS', body.subarray(0, 4).equals(Buffer.from([0, 0, 0, 1])) && body[4] === 0x67,
    `head=${body.subarray(0, 5).toString('hex')}`)
  check('关键帧含原始媒体数据', body.includes(mediaPayload))
}

// ---------- 2) 环形缓冲别名安全（核心回归） ----------
console.log('[2] 环形缓冲别名安全：压缩后 SPS/PPS 不能被覆盖')
{
  const s = makeStream()
  s.feed(codecId)
  s.feed(sessionPacket(720, 404))
  s.feed(Buffer.concat([frameHeader({ config: true, size: configPayload.length }), configPayload]))

  const spsBefore = Buffer.from(s.sps)
  const ppsBefore = Buffer.from(s.pps)

  // 灌大量数据迫使 ByteQueue 触发扩容 + copyWithin 压缩
  for (let i = 0; i < 300; i++) {
    const junk = Buffer.alloc(700, 0xff)                 // 全 0xff，若发生别名会污染 SPS
    s.feed(Buffer.concat([frameHeader({ key: false, pts: i, size: junk.length }), junk]))
  }

  check('SPS 未被后续数据污染', s.sps.equals(spsBefore),
    `before=${spsBefore.toString('hex')} after=${s.sps.toString('hex')}`)
  check('PPS 未被后续数据污染', s.pps.equals(ppsBefore),
    `before=${ppsBefore.toString('hex')} after=${s.pps.toString('hex')}`)
  check('codec 字符串仍正确', s.codec === 'avc1.42001f', s.codec)
}

// ---------- 3) GOP 缓存：关键帧起新段 ----------
console.log('[3] GOP 缓存维护')
{
  const s = makeStream()
  s.feed(codecId)
  s.feed(sessionPacket(720, 404))
  s.feed(Buffer.concat([frameHeader({ config: true, size: configPayload.length }), configPayload]))

  // 关键帧 + 3 个 P 帧
  s.feed(Buffer.concat([frameHeader({ key: true, pts: 1, size: mediaPayload.length }), mediaPayload]))
  for (let i = 0; i < 3; i++) {
    s.feed(Buffer.concat([frameHeader({ key: false, pts: 2 + i, size: mediaPayload.length }), mediaPayload]))
  }
  check('GOP 含 4 帧（1 关键 + 3 P）', s.gop.length === 4, `gop=${s.gop.length}`)
  check('GOP 首帧是关键帧', s.gop[0][0] === 1, `flags=${s.gop[0][0]}`)

  // 新关键帧 → 缓存重置
  s.feed(Buffer.concat([frameHeader({ key: true, pts: 99, size: mediaPayload.length }), mediaPayload]))
  check('新关键帧重置 GOP 为 1', s.gop.length === 1, `gop=${s.gop.length}`)
}

// ---------- 4) 分片喂入（跨 chunk 边界） ----------
console.log('[4] 分片喂入：帧头/负载被切断也能正确重组')
{
  const s = makeStream()
  const all = Buffer.concat([
    codecId,
    sessionPacket(720, 404),
    frameHeader({ config: true, size: configPayload.length }), configPayload,
    frameHeader({ key: true, pts: 7, size: mediaPayload.length }), mediaPayload,
  ])
  // 每次只喂 3 字节，强制所有边界都被切断
  for (let i = 0; i < all.length; i += 3) {
    s.feed(all.subarray(i, Math.min(i + 3, all.length)))
  }
  check('分片后仍拿到尺寸', s.width === 720 && s.height === 404, `${s.width}x${s.height}`)
  check('分片后仍拿到 codec', s.codec === 'avc1.42001f', s.codec)
  check('分片后广播 1 帧', s.frames.length === 1, `frames=${s.frames.length}`)
}

// ---------- 5) 控制消息解析 ----------
console.log('[5] handleControlMessage 解析（不崩、不误发）')
{
  const s = makeStream()
  s.width = 720
  s.height = 404
  // 没有 controlSocket，writeControl 应返回 false 而不是抛
  let threw = false
  try {
    s.handleControlMessage({ type: 'touch', action: 'down', x: 100, y: 200 })
    s.handleControlMessage({ type: 'key', keyCode: 20 })
    s.handleControlMessage({ type: 'scroll', direction: 'down', amount: 3 })
    s.handleControlMessage({ type: 'text', text: 'hi' })
    s.handleControlMessage({ type: 'resetVideo' })
    s.handleControlMessage({ type: 'bogus' })
    s.handleControlMessage(null)
    s.handleControlMessage({ type: 'touch', action: 'invalid' })
  } catch { threw = true }
  check('各种消息都不抛异常', !threw)
  check('无控制通道时 resetVideo 返回 false', s.resetVideo() === false)
  check('无控制通道时 controlReady 为 false', s.controlReady() === false)
}

// ---------- 6) status 字段完整 ----------
console.log('[6] status() 字段')
{
  const s = makeStream()
  const st = s.status()
  for (const k of ['serial', 'running', 'stage', 'width', 'height', 'codec', 'clients', 'control', 'framesSent', 'resetCount', 'restartCount', 'msSinceFrame']) {
    if (!(k in st)) { failed++; console.log(`  FAIL  status 缺字段 ${k}`) }
  }
  check('status 字段齐全', true)
  check('clients 计数正确', st.clients === 1, `clients=${st.clients}`)
}

console.log('')
console.log(failed === 0 ? '=== 全部通过 ===' : `=== 失败 ${failed} 项 ===`)
process.exit(failed === 0 ? 0 : 1)
