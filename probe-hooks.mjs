/**
 * ESM resolve 钩子。
 *
 * ⚠️ 关键：register() 的钩子跑在独立 loader 线程，与主线程不共享模块状态
 * （在钩子线程 import 的 probe-state 与主线程拿到的是两个不同实例）。
 * 所以这里必须直接写文件，主线程读文件。
 */
import { fileURLToPath } from 'node:url'
import { appendFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const LOG = path.join(path.dirname(fileURLToPath(import.meta.url)), '.probe-loaded.txt')

let initialized = false
const ensureInit = () => {
  if (initialized) return
  initialized = true
  try { writeFileSync(LOG, '', 'utf8') } catch { /* 忽略 */ }
}

export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context)
  ensureInit()
  const url = result?.url ?? ''
  let record = ''
  if (url.startsWith('file:')) {
    try { record = fileURLToPath(url) } catch { record = '' }
  } else if (url.startsWith('node:')) {
    record = url
  }
  if (record) {
    try { appendFileSync(LOG, record + '\n', 'utf8') } catch { /* 忽略 */ }
  }
  return result
}
