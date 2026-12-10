/**
 * protocol.js 自测：ByteQueue 等价性 + 性能 + 协议解析。
 * 运行：node test-protocol.mjs
 */
import {
  ByteQueue,
  parseFrameHeader,
  parseSessionPacket,
  readCodecId,
  scrcpySocketName,
  splitAnnexB,
  extractSpsPps,
  spsToCodecString,
  joinAnnexB,
} from './protocol.js'

let failed = 0
const check = (name, cond, detail) => {
  if (cond) console.log(`  PASS  ${name}${detail ? '  ' + detail : ''}`)
  else { failed++; console.log(`  FAIL  ${name}${detail ? '  ' + detail : ''}`) }
}

// ---------- 1) ByteQueue 等价性：与朴素模型逐字节对照 ----------
console.log('[1] ByteQueue 等价性（随机写入/读取 20000 次）')
{
  const q = new ByteQueue(64)          // 故意给极小初值，强制触发扩容/压缩路径
  const model = []                     // 朴素模型：数组 of Buffer
  let ok = true
  let mismatches = 0
  for (let i = 0; i < 20000; i++) {
    const n = 1 + Math.floor(Math.random() * 300)
    const chunk = Buffer.alloc(n)
    for (let j = 0; j < n; j++) chunk[j] = Math.floor(Math.random() * 256)
    q.push(chunk)
    model.push(chunk)

    if (i % 3 === 0) {
      const take = Math.min(q.length, Math.floor(Math.random() * 500))
      if (take > 0) {
        const expect = Buffer.concat(model).subarray(0, take)
        const got = q.peek(take)
        if (!got || !got.equals(expect)) { ok = false; mismatches++; if (mismatches > 2) break }
        q.consume(take)
        const rest = q.peek(q.length)
        model.length = 0
        if (rest) model.push(Buffer.from(rest))
      }
    }
  }
  check('随机对照无差异', ok, `mismatches=${mismatches}`)
  // 边界：容量不足时 peek 返回 undefined
  const q2 = new ByteQueue(16)
  q2.push(Buffer.alloc(5))
  check('peek 数据不足返回 undefined', q2.peek(10) === undefined)
  q2.push(Buffer.alloc(20))
  check('扩容后 length 正确', q2.length === 25, `length=${q2.length}`)
}

// ---------- 2) 性能：concat O(n²) vs ByteQueue ----------
console.log('[2] 性能对照（20000 × 1400B chunk，边写边消费）')
{
  const chunks = []
  for (let i = 0; i < 20000; i++) chunks.push(Buffer.alloc(1400, i & 0xff))

  let t0 = Date.now()
  let buf = Buffer.alloc(0)
  for (const c of chunks) {
    buf = Buffer.concat([buf, c])
    if (buf.length > 1000) buf = buf.subarray(1000)   // 模拟消费
  }
  const tConcat = Date.now() - t0

  t0 = Date.now()
  const q = new ByteQueue(64 * 1024)
  for (const c of chunks) {
    q.push(c)
    if (q.length > 1000) q.consume(1000)
  }
  const tQueue = Date.now() - t0

  const speedup = tConcat / Math.max(1, tQueue)
  console.log(`  concat=${tConcat}ms  ByteQueue=${tQueue}ms  提速 ${speedup.toFixed(1)}x`)
  check('ByteQueue 不慢于 concat', tQueue <= tConcat, `${tQueue}ms vs ${tConcat}ms`)
}

// ---------- 3) 协议解析：用实测抓到的真实字节验证 ----------
console.log('[3] 协议解析（真实字节）')
{
  const codec = readCodecId(Buffer.from('68323634', 'hex'))
  check('codecId h264', codec?.name === 'h264', JSON.stringify(codec))

  const sess = parseSessionPacket(Buffer.from('80000000000002d000000194', 'hex'))
  check('sessionPacket 720x404', sess?.width === 720 && sess?.height === 404, JSON.stringify(sess))

  // 之前从真实流抓到的帧头：004226aaf8a3e00000 + size
  const hdr = parseFrameHeader(Buffer.from('004226aaf8a3e00000000000014f', 'hex'))
  check('frameHeader media/config/key', hdr?.media === true && hdr?.config === false && hdr?.key === false, JSON.stringify(hdr))
  check('frameHeader size 存在', typeof hdr?.size === 'number' && hdr.size >= 0, `size=${hdr?.size}`)

  // 关键帧标志位：bit5
  const keyHdr = parseFrameHeader(Buffer.from('202426aaf8a3e00000000000014f', 'hex'))
  check('key 标志位 bit5', keyHdr?.key === true, JSON.stringify(keyHdr))

  // config 包：bit6
  const cfgHdr = parseFrameHeader(Buffer.from('402426aaf8a3e00000000000014f', 'hex'))
  check('config 标志位 bit6', cfgHdr?.config === true, JSON.stringify(cfgHdr))

  check('socketName 8位十六进制', scrcpySocketName(2135304869) === 'scrcpy_7f462aa5', scrcpySocketName(2135304869))
}

// ---------- 4) AnnexB / SPS / PPS ----------
console.log('[4] AnnexB 拆分与 SPS/PPS')
{
  const annex = Buffer.concat([
    Buffer.from([0, 0, 0, 1]), Buffer.from([0x67, 0x42, 0x00, 0x1f]),
    Buffer.from([0, 0, 0, 1]), Buffer.from([0x68, 0xce]),
    Buffer.from([0, 0, 1]), Buffer.from([0x65, 0x88]),      // 3 字节起始码
  ])
  const nals = splitAnnexB(annex)
  check('拆出 3 个 NAL', nals.length === 3, `count=${nals.length}`)
  const { sps, pps } = extractSpsPps(nals)
  check('取到 SPS/PPS', !!sps && !!pps)
  const codecStr = spsToCodecString(sps)
  check('SPS → codec 字符串', codecStr === 'avc1.42001f', codecStr)
  const rejoined = joinAnnexB([sps, pps])
  check('joinAnnexB 补 4 字节起始码', rejoined[0] === 0 && rejoined[1] === 0 && rejoined[2] === 0 && rejoined[3] === 1)
}

console.log('')
console.log(failed === 0 ? '=== 全部通过 ===' : `=== 失败 ${failed} 项 ===`)
process.exit(failed === 0 ? 0 : 1)
