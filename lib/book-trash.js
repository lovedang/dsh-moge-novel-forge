/**
 * 整本书的回收站。
 *
 * 书架上的“删除”不是把稿子直接抹掉：整本书目录移到 <novelRoot>/.trash/<id>/
 * 并写 <novelRoot>/.trash/index.json；可恢复、可彻底删除。真正删除前必须书名对得上，
 * 避免列表过期/误点把另一本书删掉。
 *
 * 只处理目录移动与索引；路由、书锁和 known / recent 缓存的清理由 panel.js 负责。
 */
import { cp, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { exists, readTextOr, writeTextAtomic } from './util.js'

export const BOOK_TRASH_DIR = '.trash'
const INDEX_FILE = 'index.json'
const ID_RE = /^[a-z0-9-]{6,80}$/u

const reject = (message, code = 'BAD_REQUEST') => Object.assign(new Error(message), { code })

export function bookTrashDir(root) {
  return join(root, BOOK_TRASH_DIR)
}

/** 串行化同一进程内的回收站索引写操作（读改写；本地单用户足够，不额外上全局书锁）。 */
let trashQueue = Promise.resolve()
function serial(fn) {
  const next = trashQueue.then(fn, fn)
  trashQueue = next.catch(() => {})
  return next
}

async function readIndex(root) {
  const raw = await readTextOr(join(bookTrashDir(root), INDEX_FILE), '')
  if (!raw) return { version: 1, items: [] }
  try {
    const parsed = JSON.parse(raw)
    const items = Array.isArray(parsed?.items) ? parsed.items : []
    return {
      version: 1,
      items: items
        .filter(item => item && typeof item.id === 'string' && ID_RE.test(item.id) && typeof item.originalDir === 'string')
        .map(item => ({
          id: item.id,
          title: typeof item.title === 'string' ? item.title : '',
          originalDir: item.originalDir,
          deletedAt: Number(item.deletedAt) || 0,
        })),
    }
  } catch {
    return { version: 1, items: [] }
  }
}

async function writeIndex(root, index) {
  const dir = bookTrashDir(root)
  await mkdir(dir, { recursive: true })
  await writeTextAtomic(join(dir, INDEX_FILE), `${JSON.stringify({ version: 1, items: index.items }, null, 2)}\n`)
}

function newId() {
  return `b${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

async function cleanupLockArtifacts(dir) {
  // 书锁文件跟着目录一起被移走会阻塞以后的“恢复”：把本次移动带过去的 .lock / 心跳一并清掉。
  for (const name of await readdir(dir).catch(() => [])) {
    if (name === '.lock' || name.startsWith('.lock-beat-')) await rm(join(dir, name), { force: true }).catch(() => {})
  }
}

/** 同盘用 rename；跨盘回退 cp + rm，cp 失败或 rm 失败时清理副本并抛出，不吞错。 */
async function moveDir(from, to) {
  await mkdir(dirname(to), { recursive: true })
  try {
    await rename(from, to)
    return
  } catch (error) {
    if (!['EXDEV', 'EPERM', 'EACCES'].includes(error?.code)) throw error
  }
  await cp(from, to, { recursive: true, errorOnExist: true, force: false })
  try {
    await rm(from, { recursive: true, force: true })
  } catch (error) {
    await rm(to, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

/** 当前可读的回收站索引（只给 UI 展示；不创建目录）。 */
export async function listBookTrash(root) {
  const index = await readIndex(root)
  const dir = bookTrashDir(root)
  const items = []
  for (const item of index.items) {
    const stored = join(dir, item.id)
    const existsBook = await exists(join(stored, 'book.toml'))
    items.push({ ...item, exists: existsBook })
  }
  items.sort((a, b) => b.deletedAt - a.deletedAt)
  return { dir, items, count: items.length }
}

/**
 * 把整本书移入回收站；书目录必须真实存在并像一本书。
 * @returns {Promise<{id:string,title:string,originalDir:string,deletedAt:number}>}
 */
export async function moveBookToTrash({ root, dir, title = '' }) {
  return serial(async () => {
    const source = resolve(String(dir))
    if (!(await exists(join(source, 'book.toml')))) throw reject('这本书目录里没有 book.toml，不能移入回收站。')
    const rootPath = resolve(String(root))
    if (!rootPath) throw reject('没有工作区根目录，不能移动书。')
    const index = await readIndex(rootPath)
    let id = newId()
    while (index.items.some(item => item.id === id) || (await exists(join(bookTrashDir(rootPath), id)))) id = newId()
    const stored = join(bookTrashDir(rootPath), id)
    const entry = { id, title: String(title ?? ''), originalDir: source, deletedAt: Date.now() }
    await mkdir(join(rootPath, BOOK_TRASH_DIR), { recursive: true })
    await moveDir(source, stored)
    await cleanupLockArtifacts(stored)
    try {
      index.items.unshift(entry)
      await writeIndex(rootPath, index)
    } catch (error) {
      // 索引写不进去就把书挪回原处，不能出现“书不在书架也不在索引里”的孤儿目录。
      await moveDir(stored, source).catch(() => {})
      throw error
    }
    return entry
  })
}

/** 从回收站恢复；原目录已有任何东西时拒绝，不覆盖。 */
export async function restoreBookFromTrash(root, id) {
  return serial(async () => {
    if (!ID_RE.test(String(id ?? ''))) throw reject('回收站条目编号不合法。')
    const rootPath = resolve(String(root))
    const index = await readIndex(rootPath)
    const entry = index.items.find(item => item.id === id)
    if (!entry) throw reject('这条回收站记录已经不在了。')
    const stored = join(bookTrashDir(rootPath), id)
    if (!(await exists(stored))) throw reject('回收站里的目录已经不在磁盘上了，无法恢复。')
    if (await exists(entry.originalDir)) throw reject(`原目录已经有内容：${entry.originalDir}。请先移走或改掉同名目录，再恢复。`)
    await moveDir(stored, entry.originalDir)
    await cleanupLockArtifacts(entry.originalDir)
    index.items = index.items.filter(item => item.id !== id)
    await writeIndex(rootPath, index)
    return entry
  })
}

/** 彻底删除回收站中的一个条目；必须传对书名（防误删），目录已经不在时只清索引。 */
export async function purgeBookFromTrash(root, id, { confirmTitle } = {}) {
  return serial(async () => {
    if (!ID_RE.test(String(id ?? ''))) throw reject('回收站条目编号不合法。')
    const rootPath = resolve(String(root))
    const index = await readIndex(rootPath)
    const entry = index.items.find(item => item.id === id)
    if (!entry) throw reject('这条回收站记录已经不在了。')
    if (String(confirmTitle ?? '') !== entry.title) throw reject('书名不匹配，彻底删除已取消。请刷新回收站后再试。')
    const stored = join(bookTrashDir(rootPath), id)
    const existed = await exists(stored)
    if (existed) await rm(stored, { recursive: true, force: true })
    index.items = index.items.filter(item => item.id !== id)
    await writeIndex(rootPath, index)
    return { ...entry, existed }
  })
}

/**
 * 批量恢复：先整体预检（编号、记录、目录、原目录占用），全部通过才逐个搬回；
 * 中途搬迁或写索引失败会把已经恢复的书放回回收站，不留下半成功状态。
 * @param {string[]} ids
 */
export async function restoreBooksFromTrash(root, ids = []) {
  return serial(async () => {
    if (!Array.isArray(ids) || ids.length === 0) throw reject('先选择要恢复的书。')
    const rootPath = resolve(String(root))
    const unique = []
    for (const raw of ids) {
      const id = String(raw ?? '')
      if (!ID_RE.test(id)) throw reject('回收站条目编号不合法。')
      if (!unique.includes(id)) unique.push(id)
    }
    const index = await readIndex(rootPath)
    const planned = []
    for (const id of unique) {
      const entry = index.items.find(item => item.id === id)
      if (!entry) throw reject('这条回收站记录已经不在了。')
      const stored = join(bookTrashDir(rootPath), id)
      if (!(await exists(stored))) throw reject(`《${entry.title || '未命名'}》在回收站里的目录已经不在磁盘上了，无法恢复。`)
      if (await exists(entry.originalDir)) throw reject(`原目录已经有内容：${entry.originalDir}。请先移走或改掉同名目录，再恢复。`)
      planned.push({ entry, stored })
    }
    const moved = []
    try {
      for (const item of planned) {
        await moveDir(item.stored, item.entry.originalDir)
        moved.push(item)
        await cleanupLockArtifacts(item.entry.originalDir)
      }
    } catch (error) {
      for (const item of [...moved].reverse()) {
        await moveDir(item.entry.originalDir, item.stored).catch(() => {})
        await cleanupLockArtifacts(item.stored).catch(() => {})
      }
      throw error
    }
    index.items = index.items.filter(item => !unique.includes(item.id))
    try {
      await writeIndex(rootPath, index)
    } catch (error) {
      // 索引没写进去：把刚搬回去的书全部放回回收站，避免“原目录有书、索引还挂着同一条”。
      for (const item of [...planned].reverse()) {
        await moveDir(item.entry.originalDir, item.stored).catch(() => {})
        await cleanupLockArtifacts(item.stored).catch(() => {})
      }
      throw error
    }
    return planned.map(item => item.entry)
  })
}

/**
 * 批量彻底删除/清除残留记录：先校验全部 id 与对应书名，任何一个不匹配就不删任何条目。
 * @param {Array<{id:string, confirmTitle:string}>} items
 */
export async function purgeBooksFromTrash(root, items = []) {
  return serial(async () => {
    if (!Array.isArray(items) || items.length === 0) throw reject('先选择要彻底删除的书。')
    const rootPath = resolve(String(root))
    const index = await readIndex(rootPath)
    const wanted = new Map()
    for (const raw of items) {
      const id = String(raw?.id ?? '')
      if (!ID_RE.test(id)) throw reject('回收站条目编号不合法。')
      if (wanted.has(id)) continue
      const entry = index.items.find(item => item.id === id)
      if (!entry) throw reject('这条回收站记录已经不在了。')
      if (String(raw?.confirmTitle ?? '') !== entry.title) throw reject(`《${entry.title || '未命名'}》书名不匹配，彻底删除已取消。请刷新回收站后再试。`)
      wanted.set(id, entry)
    }
    const purged = []
    for (const [id, entry] of wanted) {
      const stored = join(bookTrashDir(rootPath), id)
      const existed = await exists(stored)
      if (existed) await rm(stored, { recursive: true, force: true })
      purged.push({ ...entry, existed })
    }
    index.items = index.items.filter(item => !wanted.has(item.id))
    await writeIndex(rootPath, index)
    return purged
  })
}
