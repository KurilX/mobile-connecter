/**
 * 用 Chrome DevTools Protocol 做真实时间截图。
 *
 * 为什么不用 `chrome --headless --screenshot --virtual-time-budget`：
 * --virtual-time-budget 会让页面在**虚拟时钟**里快进，而网络帧是按**真实时间**
 * 到达的。虚拟时间 10 秒可能真实 1 秒就跑完，截图时帧还没到 → 得到假黑屏。
 * 实测同一页面连截 3 次，1 次有画面 2 次黑屏，就是这个原因。
 *
 * 本脚本用真实等待时间，能反映用户实际看到的样子。
 *
 * 用法：node cdp-shot.mjs <url> <输出png> [等待毫秒]
 */
import { spawn } from 'node:child_process'
import { writeFileSync, existsSync, mkdirSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const URL_TARGET = process.argv[2] || 'http://127.0.0.1:8893'
const OUT = process.argv[3] || 'shot.png'
const WAIT_MS = Number(process.argv[4]) || 8000
const PORT = 9333

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
]
const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p))
if (!chromePath) {
  console.error('找不到 Chrome/Edge')
  process.exit(1)
}

const userDataDir = path.join(process.env.TEMP, `cdp-shot-${Date.now()}`)
mkdirSync(userDataDir, { recursive: true })

const chrome = spawn(chromePath, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${userDataDir}`,
  '--disable-gpu',
  '--hide-scrollbars',
  '--window-size=1400,1000',
  '--no-first-run',
  '--no-default-browser-check',
  'about:blank',
], { stdio: 'ignore', windowsHide: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function httpJson(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method: 'GET' }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => {
        try { resolve(JSON.parse(b)) } catch (e) { reject(e) }
      })
    })
    req.on('error', reject)
    req.end()
  })
}

async function waitForDevtools(maxMs = 15000) {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    try {
      const v = await httpJson('/json/version')
      if (v && v.webSocketDebuggerUrl) return v
    } catch { /* 还没起来 */ }
    await sleep(300)
  }
  return null
}

// 极简 CDP over WebSocket（不引第三方库）
import { createHash, randomBytes } from 'node:crypto'
import net from 'node:net'

function wsConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl)
    const key = randomBytes(16).toString('base64')
    const sock = net.connect({ host: u.hostname, port: Number(u.port) })
    const onData = (chunk) => {
      // 握手响应 + 可能的首帧，简单切分
      sock.removeListener('data', onData)
      const text = chunk.toString('latin1')
      if (!text.includes('101')) { reject(new Error('WS 握手失败')); return }
      // 握手后的剩余字节就是第一帧（如果有）
      const idx = chunk.indexOf('\r\n\r\n')
      const rest = idx >= 0 ? chunk.subarray(idx + 4) : Buffer.alloc(0)
      resolve({ sock, initial: rest })
    }
    sock.on('data', onData)
    sock.on('error', reject)
    sock.on('connect', () => {
      sock.write(
        `GET ${u.pathname}${u.search} HTTP/1.1\r\n` +
        `Host: ${u.host}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`,
      )
    })
  })
}

function encodeClientFrame(payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len = body.length
  const mask = randomBytes(4)
  let header
  if (len < 126) header = Buffer.from([0x81, 0x80 | len])
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(len, 2) }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2) }
  const masked = Buffer.alloc(len)
  for (let i = 0; i < len; i++) masked[i] = body[i] ^ mask[i & 3]
  return Buffer.concat([header, mask, masked])
}

function frameParser() {
  let buf = Buffer.alloc(0)
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
    const out = []
    for (;;) {
      if (buf.length < 2) break
      const b1 = buf[1]; const op = buf[0] & 0x0f
      let len = b1 & 0x7f; let off = 2
      if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4 }
      else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10 }
      if (buf.length < off + len) break
      out.push({ op, payload: buf.subarray(off, off + len) })
      buf = buf.subarray(off + len)
    }
    return out
  }
}

const main = async () => {
  const ver = await waitForDevtools()
  if (!ver) throw new Error('DevTools 没起来')

  // 新建标签页并拿到它的 ws url
  const target = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/json/new?' + encodeURIComponent(URL_TARGET), method: 'PUT',
    }, (res) => {
      let b = ''; res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(new Error('new tab: ' + b)) } })
    })
    req.on('error', reject); req.end()
  })

  const { sock } = await wsConnect(target.webSocketDebuggerUrl)
  const parse = frameParser()
  let id = 0
  const pending = new Map()

  sock.on('data', (chunk) => {
    for (const f of parse(chunk)) {
      if (f.op !== 0x1) continue
      try {
        const msg = JSON.parse(f.payload.toString('utf8'))
        if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
      } catch { /* 忽略 */ }
    }
  })

  const send = (method, params = {}) => new Promise((resolve) => {
    const myId = ++id
    pending.set(myId, resolve)
    sock.write(encodeClientFrame(JSON.stringify({ id: myId, method, params })))
  })

  await send('Page.enable')
  await send('Runtime.enable')
  // 关键：真实等待，让网络帧按真实时间到达
  console.log(`真实等待 ${WAIT_MS}ms …`)
  await sleep(WAIT_MS)

  // 顺便读一下页面内部状态，比只看像素更能定位问题
  const state = await send('Runtime.evaluate', {
    expression: `(() => {
      const el = (id) => document.getElementById(id);
      const canvas = el('screen');
      // 判断画布是否真的有非黑像素
      let nonBlack = 0, total = 0;
      try {
        const c = canvas.getContext('2d');
        const w = Math.min(canvas.width, 200), h = Math.min(canvas.height, 200);
        if (w > 0 && h > 0) {
          const d = c.getImageData(0, 0, w, h).data;
          total = w * h;
          for (let i = 0; i < d.length; i += 4) if (d[i] || d[i+1] || d[i+2]) nonBlack++;
        }
      } catch (e) { return { error: String(e) } }
      return {
        conn: el('conn')?.textContent,
        fpsDec: el('fpsDec')?.textContent,
        fpsRen: el('fpsRen')?.textContent,
        res: el('res')?.textContent,
        codec: el('codec')?.textContent,
        canvasW: canvas.width, canvasH: canvas.height,
        canvasHidden: canvas.hidden,
        nonBlackRatio: total ? +(nonBlack / total).toFixed(3) : 0,
        devSel: el('devSel')?.value,
      };
    })()`,
    returnByValue: true,
  })

  const shot = await send('Page.captureScreenshot', { format: 'png' })
  if (shot?.result?.data) writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'))

  const v = state?.result?.result?.value
  console.log('页面状态:', JSON.stringify(v, null, 2))
  if (v && typeof v.nonBlackRatio === 'number') {
    console.log(v.nonBlackRatio > 0.05
      ? `✅ 画布有内容（非黑像素 ${(v.nonBlackRatio * 100).toFixed(1)}%）`
      : `❌ 画布基本是黑的（非黑像素 ${(v.nonBlackRatio * 100).toFixed(1)}%）`)
  }
  console.log('截图已保存:', OUT)

  try { chrome.kill() } catch { /* 忽略 */ }
  process.exit(0)
}

main().catch((e) => {
  console.error('失败:', e.message)
  try { chrome.kill() } catch { /* 忽略 */ }
  process.exit(1)
})
