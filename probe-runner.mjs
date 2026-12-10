/**
 * 依赖隔离验证：在模块加载钩子下导入全部源码模块，然后读钩子线程写的日志做统计。
 *
 * 目的：证明本项目不加载 .dsh / DSH 插件目录下的任何文件，
 * 且 npm 侧只依赖 @yume-chan/scrcpy。
 *
 * 用法：node probe-runner.mjs
 */
import { register } from 'node:module'
import { readFileSync, existsSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const LOG = path.join(__dirname, '.probe-loaded.txt')

register('./probe-hooks.mjs', import.meta.url)

// 导入全部源码模块（触发完整解析链）。server.js 只在直接执行时才 listen，
// 被 import 时安全，不会抢端口。
await import('./protocol.js')
await import('./ws.js')
await import('./stream.js')
await import('./server.js')

// 给钩子线程一点时间刷盘
await new Promise((r) => setTimeout(r, 300))

const raw = existsSync(LOG) ? readFileSync(LOG, 'utf8') : ''
const loaded = [...new Set(raw.split(/\r?\n/).filter(Boolean))]

const dshHits = loaded.filter((p) => /\.dsh[\\/]|dsh-android-tool|x-android-tool/i.test(p))
const groups = { nodeBuiltin: 0, npm: 0, project: 0, other: 0 }
for (const p of loaded) {
  if (p.startsWith('node:')) groups.nodeBuiltin++
  else if (p.includes('node_modules')) groups.npm++
  else if (/mobile-connecter|android-multidevice/i.test(p)) groups.project++
  else groups.other++
}

const line = (...a) => console.log(a.join(''))

line('')
line('════════ 依赖隔离验证（模块加载实测）════════')
line(`总计加载 ${loaded.length} 条（去重后）`)
line(`  node: 内置     ${groups.nodeBuiltin}`)
line(`  node_modules   ${groups.npm}`)
line(`  项目自身        ${groups.project}`)
line(`  其他            ${groups.other}`)
line('')
line('──── 是否加载 DSH / .dsh 相关 ────')
if (dshHits.length === 0) line('✅ 零命中 —— 完全没有触碰 DSH')
else { line(`❌ 命中 ${dshHits.length} 条：`); dshHits.forEach((p) => line('   ' + p)) }

line('')
line('──── 加载的 npm 包 ────')
const pkgs = [...new Set(loaded.filter((p) => p.includes('node_modules')).map((p) => {
  const m = p.match(/node_modules[\\/](@[^\\/]+[\\/][^\\/]+|[^\\/]+)/)
  return m ? m[1].replace(/\\/g, '/') : p
}))]
if (pkgs.length === 0) line('   （无）')
pkgs.sort().forEach((p) => line('   ' + p))

line('')
line('──── 项目自身文件 ────')
loaded.filter((p) => !p.startsWith('node:') && !p.includes('node_modules') && /mobile-connecter|android-multidevice/i.test(p))
  .map((p) => path.basename(p)).sort()
  .forEach((p) => line('   ' + p))

line('')
line('──── 其他（任何非 node:/非 node_modules/非本项目）────')
const others = loaded.filter((p) => !p.startsWith('node:') && !p.includes('node_modules') && !/mobile-connecter|android-multidevice/i.test(p))
if (others.length === 0) line('   ✅ 无')
else others.forEach((p) => line('   ⚠️ ' + p))

// 自检：探针本身必须真的抓到东西，否则结果是假绿
line('')
line('──── 探针自检 ────')
if (loaded.length < 10) {
  line(`❌ 探针异常：只记录到 ${loaded.length} 条，导入十几个模块不可能这么少 —— 这个结果不可信`)
  process.exitCode = 1
} else {
  line(`✅ 探针有效：记录到 ${loaded.length} 条，数量合理`)
}

try { unlinkSync(LOG) } catch { /* 忽略 */ }
