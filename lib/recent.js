/**
 * 墨阁 · 小说工坊 —— 「最近打开的书」。
 *
 * 书不一定在 <工作区>/novels 下（作者可能把稿子放在任何盘符），
 * 所以插件自己记一份最近打开清单，面板据此列出书。
 * 存在 <DSH_HOME>/novel-forge/recent.json，最多 20 条，失败不影响写作。
 */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { exists, readTextOr, writeTextAtomic } from './util.js'

function filePath() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'novel-forge', 'recent.json')
}

/** @returns {Promise<Array<{dir:string,title:string,at:number}>>} */
export async function loadRecent() {
  const text = await readTextOr(filePath(), '')
  if (!text) return []
  try {
    const data = JSON.parse(text)
    const list = Array.isArray(data?.books) ? data.books : []
    return list
      .filter(item => item && typeof item.dir === 'string')
      .map(item => ({ dir: item.dir, title: typeof item.title === 'string' ? item.title : '', at: Number(item.at) || 0 }))
      .slice(0, 20)
  } catch {
    return []
  }
}

export async function rememberRecent(dir, title = '') {
  try {
    if (!dir || typeof dir !== 'string') return
    // 只记真实存在的书：不存在的路径记进来，只会在书架上占掉一个「最近」名额。
    if (!(await exists(join(dir, 'book.toml')))) return
    const list = await loadRecent()
    const entry = { dir, title: String(title ?? ''), at: Date.now() }
    const next = [entry, ...list.filter(item => item.dir !== dir)].slice(0, 20)
    await writeTextAtomic(filePath(), `${JSON.stringify({ books: next }, null, 2)}\n`)
  } catch {
    // 记不住不影响写作
  }
}

/** 书被移入回收站 / 彻底删除后，从最近打开清单里移除；文件系统是幂等的，失败不影响主流程。 */
export async function forgetRecent(dir) {
  try {
    if (!dir || typeof dir !== 'string') return
    const target = resolve(dir)
    const same = value => {
      const other = resolve(String(value ?? ''))
      return process.platform === 'win32' ? other.toLowerCase() === target.toLowerCase() : other === target
    }
    const list = await loadRecent()
    const next = list.filter(item => !same(item.dir))
    if (next.length === list.length) return
    await writeTextAtomic(filePath(), `${JSON.stringify({ books: next }, null, 2)}\n`)
  } catch {
    // 清单清理失败不影响书本身的移动
  }
}
