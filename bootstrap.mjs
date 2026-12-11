/**
 * Windows 一键启动引导脚本（由 start.bat 调用）。
 *
 * 为什么要有这一层：
 *   cmd.exe 按 OEM 码页（简体中文 Windows 上是 GBK）逐字节解析 .bat 文件，
 *   所以 .bat 里写 UTF-8 中文字符会被拆成破碎的命令（实测报
 *   "'安装失败' 不是内部或外部命令"）。start.bat 保持纯 ASCII，
 *   中文提示全部由本脚本（Node，天然 UTF-8）输出。
 *
 * 职责：环境检查 → 依赖安装 → adb 探测 → 端口检查 → 启动服务 → 开浏览器。
 *
 * 用法：node bootstrap.mjs [端口]
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.argv[2]) || 8890

// ---------- 输出小工具 ----------
const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', red: '\x1b[31m',
  green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m', bold: '\x1b[1m',
}
// 不支持 ANSI 的旧控制台就退化成纯文本
const useColor = process.stdout.isTTY === true
const c = (color, s) => (useColor ? color + s + C.reset : s)

const say = (s = '') => console.log(s)
const ok = (step, msg) => say(`${c(C.green, '[OK]')} ${c(C.dim, step)} ${msg}`)
const info = (step, msg) => say(`${c(C.cyan, '[..]')} ${c(C.dim, step)} ${msg}`)
const fail = (step, msg) => say(`${c(C.red, '[!!]')} ${c(C.dim, step)} ${msg}`)

function die(step, lines) {
  fail(step, lines[0])
  for (const l of lines.slice(1)) say('        ' + l)
  say('')
  process.exitCode = 1
  process.exit(1)
}

// ---------- 1/5 Node 版本 ----------
function checkNode() {
  const major = Number(process.versions.node.split('.')[0])
  if (!(major >= 20)) {
    die('1/5', [
      `Node.js 版本过低：当前 v${process.versions.node}，需要 >= 20`,
      '请从 https://nodejs.org/ 安装新版后重试',
    ])
  }
  ok('1/5', `Node.js v${process.versions.node}`)
}

// ---------- 2/5 npm 依赖 ----------
function haveDeps() {
  return existsSync(path.join(__dirname, 'node_modules', '@yume-chan', 'scrcpy'))
}

function installDeps() {
  if (haveDeps()) { ok('2/5', '依赖已就绪'); return }
  info('2/5', '首次运行，正在安装依赖（约 10–30 秒）…')
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const r = spawnSync(npm, ['install', '--no-audit', '--no-fund'], {
    cwd: __dirname, stdio: 'inherit', shell: false,
  })
  if (r.status !== 0) {
    die('2/5', [
      '依赖安装失败',
      '请检查网络连通性；如果需要代理：',
      '  npm config set proxy http://127.0.0.1:7890',
      '  npm config set https-proxy http://127.0.0.1:7890',
    ])
  }
  if (!haveDeps()) die('2/5', ['依赖安装后仍找不到 @yume-chan/scrcpy，请手动执行 npm install'])
  ok('2/5', '依赖安装完成')
}

// ---------- 3/5 adb ----------
function findAdb() {
  const bundled = path.join(__dirname, 'vendor', 'adb.exe')
  if (existsSync(bundled)) return bundled
  const probe = spawnSync('adb', ['version'], { stdio: 'ignore' })
  if (probe.status === 0) return 'adb'
  return null
}

function checkAdb() {
  const adb = findAdb()
  if (adb === null) {
    die('3/5', [
      '没有找到 adb',
      'adb 属于 Android SDK platform-tools，任选其一：',
      '  1) 下载 platform-tools 并把目录加入 PATH',
      '  2) 把 adb.exe 放到本目录的 vendor\\ 下',
      '下载：https://developer.android.com/tools/releases/platform-tools',
    ])
  }
  const v = spawnSync(adb, ['version'], { encoding: 'utf8' })
  const line = String(v.stdout || '').split(/\r?\n/)[0].trim()
  ok('3/5', `adb → ${adb}${line ? '  ' + c(C.dim, line) : ''}`)
  return adb
}

// ---------- 4/5 端口 ----------
function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.once('listening', () => srv.close(() => resolve(true)))
    srv.listen(port, '0.0.0.0')
  })
}

async function checkPort() {
  if (await portFree(PORT)) { ok('4/5', `端口 ${PORT} 空闲`); return }
  // 端口被占用：如果占用者就是本服务，直接当成功，开浏览器即可
  const alive = await probeHealth(PORT)
  if (alive) {
    ok('4/5', `端口 ${PORT} 已被本服务占用，直接使用`)
    say('')
    say(c(C.yellow, '  服务已在运行，无需重复启动。') + '  浏览器打开： ' + c(C.cyan, `http://127.0.0.1:${PORT}`))
    openBrowser(PORT)
    process.exit(0)
  }
  die('4/5', [
    `端口 ${PORT} 已被其他程序占用`,
    '换一个端口启动，例如：  start.bat 8891',
  ])
}

function probeHealth(port) {
  return new Promise((resolve) => {
    const req = net.connect({ host: '127.0.0.1', port }, () => {
      req.write(`GET /healthz HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n`)
    })
    let buf = ''
    const timer = setTimeout(() => { req.destroy(); resolve(false) }, 1200)
    req.on('data', (d) => { buf += String(d); if (buf.length > 4096) { clearTimeout(timer); req.destroy(); resolve(buf.includes('mobile-connecter') || buf.includes('"ok":true')) } })
    req.on('close', () => { clearTimeout(timer); resolve(buf.includes('"ok":true')) })
    req.on('error', () => { clearTimeout(timer); resolve(false) })
  })
}

// ---------- 5/5 启动 ----------
function openBrowser(port) {
  const url = `http://127.0.0.1:${port}`
  // 延迟 3 秒再开，等服务先 listen 上
  setTimeout(() => {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
    }
  }, 3000)
}

function banner(adb) {
  const line = '─'.repeat(60)
  say('')
  say(c(C.cyan, line))
  say('  ' + c(C.bold, 'mobile-connecter') + c(C.dim, '  ·  Android 多设备串流与控制'))
  say(c(C.cyan, line))
  say(`  浏览器打开：  ${c(C.cyan, `http://127.0.0.1:${PORT}`)}`)
  say(`  健康检查：    ${c(C.dim, `http://127.0.0.1:${PORT}/healthz`)}`)
  say(`  设备列表：    ${c(C.dim, `http://127.0.0.1:${PORT}/api/devices`)}`)
  say(`  adb：         ${c(C.dim, adb)}`)
  say('')
  say(`  ${c(C.yellow, '停止服务：')}本窗口按 Ctrl+C，或直接关掉窗口`)
  say(c(C.cyan, line))
  say('')
}

// ---------- 主流程 ----------
async function main() {
  say('')
  say(c(C.cyan, '══════════════════════════════════════════════════════════'))
  say('  ' + c(C.bold, 'mobile-connecter 一键启动') + c(C.dim, '  环境检查'))
  say(c(C.cyan, '══════════════════════════════════════════════════════════'))

  checkNode()
  installDeps()
  const adb = checkAdb()
  await checkPort()

  banner(adb)
  info('5/5', '正在启动服务…')
  say('')

  // 用当前 Node 直接跑 server.js，透传端口
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), '--port', String(PORT)], {
    cwd: __dirname,
    stdio: 'inherit',
    env: { ...process.env, ADB_PATH: adb === 'adb' ? '' : adb },
  })

  openBrowser(PORT)

  // Ctrl+C 优雅转发给子进程
  const forward = (sig) => {
    try { child.kill(sig) } catch { /* 忽略 */ }
  }
  process.on('SIGINT', () => forward('SIGINT'))
  process.on('SIGTERM', () => forward('SIGTERM'))

  child.on('exit', (code, signal) => {
    say('')
    say(c(C.cyan, '─'.repeat(60)))
    if (signal) say(`  服务已被信号 ${signal} 终止`)
    else say(`  服务已退出（退出码 ${code}）`)
    say(c(C.cyan, '─'.repeat(60)))
    process.exit(code ?? 0)
  })
  child.on('error', (e) => {
    fail('5/5', `启动子进程失败：${e.message}`)
    process.exit(1)
  })
}

main().catch((e) => {
  say('')
  fail('!!', `启动脚本异常：${e && e.stack ? e.stack : e}`)
  process.exit(1)
})
