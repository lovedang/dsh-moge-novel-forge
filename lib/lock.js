/**
 * 墨阁 · 小说工坊 —— 书锁。
 *
 * 同一本书同一时刻只允许一条写作流水线在跑：面板任务、对话里的工具调用、
 * 另一个 DSH 进程，谁先拿到 `<书>/.lock` 谁写，后来者立刻得到一句人话的拒绝，
 * 而不是两边抢版本号、互相覆盖。
 *
 * 设计要点：
 *   · `.lock` 获取后不再改写；每个 nonce 的心跳写在独立 `.lock-beat-<nonce>`。
 *     持有者每 15 秒续一次自己的心跳，心跳停了超过 staleMs 就视为遗留锁。
 *     即使旧持有者恢复，也不会覆盖接管者的锁。
 *   · 同一条调用链可重入（autopilot → reviseChapter → reviewChapter），
 *     用 AsyncLocalStorage 记「这条链已经持有哪些书」。
 *   · 书目录还不存在（正在建书）时不加锁。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { open, readFile, rename as renameFile, rm, stat, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { writeTextAtomic } from './util.js'

const held = new AsyncLocalStorage()

/**
 * 书的「改动序号」（`ledger/revision`）。每次受保护的写操作 +1，
 * 读的时候前后各读一次就知道「这次读有没有被写打断」——不用为读到一半的数据猜。
 */
export async function readRevision(dir) {
  const raw = await readFile(join(dir, 'ledger', 'revision'), 'utf8').catch(() => '')
  return Number(String(raw).trim()) || 0
}

async function bumpRevision(dir) {
  const next = (await readRevision(dir)) + 1
  const path = join(dir, 'ledger', 'revision')
  const tmp = `${path}.tmp-${process.pid}`
  await writeFile(tmp, `${next}\n`, 'utf8').catch(() => {})
  await renameFile(tmp, path).catch(() => {})
}
const HEARTBEAT_MS = 15_000
export const LOCK_STALE_MS = 60_000
export const LOCK_FILE = '.lock'

export class BookBusyError extends Error {
  constructor(message, info = {}) {
    super(message)
    this.name = 'BookBusyError'
    this.code = 'BOOK_BUSY'
    this.info = info
  }
}

function keyOf(dir) {
  const value = resolve(String(dir))
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function payload(owner, nonce) {
  return `${JSON.stringify({
    pid: process.pid,
    host: hostname(),
    owner: String(owner ?? ''),
    at: Date.now(),
    nonce,
  })}\n`
}

/** 这把锁还是不是「我」的：pid / 主机 / nonce 都对得上才算。 */
function isMine(info, nonce) {
  if (!info) return false
  return Number(info.pid) === process.pid && info.host === hostname() && String(info.nonce ?? '') === nonce
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function beatPath(path, nonce) {
  return `${path}-beat-${nonce}`
}

async function readLock(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    const info = parsed && typeof parsed === 'object' ? parsed : null
    if (!info?.nonce) return info
    // 锁文件获取后不再改写；心跳时间只在自己的租约文件里。
    const beat = await readFile(beatPath(path, String(info.nonce)), 'utf8')
      .then(raw => JSON.parse(raw))
      .catch(() => null)
    if (beat && Number.isFinite(Number(beat.at))) return { ...info, at: Number(beat.at) }
    return info
  } catch {
    return null
  }
}

/** 锁是否已经没人管了：心跳超时，或同机进程已不存在。 */
function isStale(info, staleMs) {
  if (!info) return true
  const sameHost = info.host === hostname()
  const pidKnown = Number.isInteger(info.pid)
  // 同机进程已经没了：不用等心跳超时，直接可以接管。
  if (sameHost && pidKnown && !pidAlive(info.pid)) return true
  const age = Date.now() - Number(info.at ?? 0)
  if (!Number.isFinite(age) || age > staleMs) {
    // 同机进程还活着时只认「进程退出/主动释放」：租约没有 fencing，旧持有者卡住超过 staleMs 后
    // 恢复还会继续写；按超时接管会造出两个写者。跨机（共享盘）没法查 pid，只能看心跳超时。
    if (sameHost && pidKnown) return false
    return true
  }
  return false
}

async function acquire(path, owner, staleMs) {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36)
  const beat = beatPath(path, nonce)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let created = false
    try {
      await writeTextAtomic(beat, `${JSON.stringify({ at: Date.now() })}\n`)
      const handle = await open(path, 'wx')
      created = true
      try {
        await handle.writeFile(payload(owner, nonce), 'utf8')
      } finally {
        await handle.close()
      }
      return nonce
    } catch (error) {
      if (created) await rm(path, { force: true }).catch(() => {})
      await rm(beat, { force: true }).catch(() => {})
      if (error?.code !== 'EEXIST') throw error
      const info = await readLock(path)
      if (!isStale(info, staleMs)) {
        const seconds = Math.max(0, Math.round((Date.now() - Number(info.at ?? Date.now())) / 1000))
        const sameHostAlive = info?.host === hostname() && Number.isInteger(info?.pid) && pidAlive(info.pid)
        const hint = sameHostAlive
          ? `同一台机器上的进程（pid ${info.pid}）还活着，等它结束或退出后才会放行。`
          : '等它结束再试；如果确定没有任务在跑，一分钟后会自动放行。'
        throw new BookBusyError(
          `这本书正在被另一个任务使用（${describeOwner(info?.owner)}，${seconds} 秒前还在工作）。${hint}`,
          info,
        )
      }
      // 遗留锁：删除旧锁与可确定的旧心跳；旧持有者之后只会写它自己的孤立心跳文件。
      await rm(path, { force: true }).catch(() => {})
      if (info?.nonce) await rm(beatPath(path, String(info.nonce)), { force: true }).catch(() => {})
    }
  }
  throw new BookBusyError('这本书的锁刚被另一个任务拿走了，请稍后再试。')
}

const OWNER_LABELS = {
  autopilot: '自动连载',
  writeChapter: '写章',
  reviewChapter: '审校',
  reviseChapter: '返修',
  finalizeChapter: '定稿',
  planChapters: '规划章纲',
  ensureBible: '生成设定',
  ensureFoundation: '搭建蓝图',
  writeMasterOutline: '写总纲',
  writeIdea: '立项',
  saveArcSegments: '保存章位表',
}

function describeOwner(owner) {
  const text = String(owner ?? '')
  return OWNER_LABELS[text] ?? (text.length > 0 ? text : '未知任务')
}

/**
 * 在书锁保护下执行 fn。同一调用链重入直接执行；拿不到锁抛 BookBusyError。
 * @template T
 * @param {string} dir 书目录
 * @param {string} owner 谁在用（显示给另一个等待者看）
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withBookLock(dir, owner, fn, { staleMs = LOCK_STALE_MS, heartbeatMs = HEARTBEAT_MS } = {}) {
  const key = keyOf(dir)
  const current = held.getStore()
  if (current?.has(key)) return await fn()

  // 书还没建出来：没有可保护的东西。
  try {
    const info = await stat(dir)
    if (!info.isDirectory()) return await fn()
  } catch {
    return await fn()
  }

  const path = join(dir, LOCK_FILE)
  const nonce = await acquire(path, owner, staleMs)
  // 进来就 +1：告诉同时在读的人「这份快照可能不完整」
  await bumpRevision(dir).catch(() => {})
  const timer = setInterval(() => {
    // 心跳只写自己的租约文件；即使中途被接管，也不会覆盖新持有者的 .lock。
    void readLock(path)
      .then(info => (isMine(info, nonce) ? writeTextAtomic(beatPath(path, nonce), `${JSON.stringify({ at: Date.now() })}\n`) : null))
      .catch(() => {})
  }, Math.max(5, Number(heartbeatMs) || HEARTBEAT_MS))
  timer.unref?.()
  const next = new Set(current ?? [])
  next.add(key)
  try {
    return await held.run(next, fn)
  } finally {
    clearInterval(timer)
    // 写完再 +1：读过的人用「读前读后 revision 相同」判断快照一致，
    // 如果只在进入时 +1，一次「在写进行中开始、写结束前读完」的读会看到 revision 没变，
    // 于是把中间态当成一致快照（2026-12-12 并发测试偶发撕裂就是这么来的）。
    await bumpRevision(dir).catch(() => {})
    // 只删自己那把：如果期间被别人判定超时接管了，这里删的就是别人的锁
    const info = await readLock(path).catch(() => null)
    if (isMine(info, nonce)) await rm(path, { force: true }).catch(() => {})
    await rm(beatPath(path, nonce), { force: true }).catch(() => {})
  }
}

/**
 * 当前 async 上下文是不是正拿着这本书的锁。
 * 读的人靠它区分「别人在写」和「自己在写」——自己在写时不能等，否则自锁。
 */
export function isHoldingBook(dir) {
  const store = held.getStore()
  return Boolean(store && store.has(keyOf(dir)))
}

/** 只读查询：这本书现在是否被占用（面板显示「正在写作」用）。 */
export async function lockInfo(dir, { staleMs = LOCK_STALE_MS } = {}) {
  const info = await readLock(join(dir, LOCK_FILE))
  if (!info || isStale(info, staleMs)) return null
  return { owner: describeOwner(info.owner), pid: info.pid, at: info.at }
}
