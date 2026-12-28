/**
 * 墨阁 · 小说工坊 —— 待确认箱。
 *
 * 流水线走到一个「review」关口时，把要作者点头的东西登记到
 * `<书>/ledger/pending.json`，然后停下。作者在面板或对话里处理：
 *
 *   approve  采用（改后采用 = 先改文件再点采用）
 *   reject   打回重做（note = 修改意见，下一次生成会带上它）
 *   skip     跳过这一次确认，照原样继续
 *
 * 每条登记按 gate + key 唯一定位一个决定点（例如 batch / batch-002、
 * finalize / ch005）。流水线每次到关口都调 checkGate()：
 *   没登记过        → 登记并等待
 *   还没处理        → 继续等待
 *   已采用 / 已跳过 → 放行
 *   已打回          → 把意见交给调用方重做，并把这条标成 redone
 *
 * 状态只存在磁盘上，所以重启、换会话、换入口（面板/对话）都能接着走。
 */
import { join } from 'node:path'
import { readTextOr, writeTextAtomic } from './util.js'

export const PENDING_FILE = join('ledger', 'pending.json')

const GATE_LABELS = {
  idea: '立项',
  outline: '蓝图',
  world: '世界设定',
  batch: '章纲',
  draft: '正文',
  finalize: '定稿',
  facts: '设定变更',
}

export function gateLabel(gate) {
  return GATE_LABELS[gate] ?? gate
}

async function load(dir) {
  const raw = await readTextOr(join(dir, PENDING_FILE), null)
  if (raw === null) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === 'object') : []
  } catch {
    // 文件坏了不能让整条流水线瘫掉：当作空箱，原文件留一份备查。
    await writeTextAtomic(join(dir, 'ledger', `pending.broken-${Date.now().toString(36)}.json`), raw).catch(() => {})
    return []
  }
}

async function save(dir, items) {
  // 已处理的决定也全部保留：它们既是审计记录，也是关口放行的依据；
  // 按条数裁掉会让「之前点过采用」的关口在后来重新登记/重新询问。
  const open = items.filter(item => item.status === 'open')
  const closed = items.filter(item => item.status !== 'open')
  const next = [...closed, ...open].sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0))
  await writeTextAtomic(join(dir, PENDING_FILE), `${JSON.stringify(next, null, 2)}\n`)
  return next
}

function newId() {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
}

/** 列出待确认项（默认只列未处理的）。 */
export async function listPending(dir, { status = 'open' } = {}) {
  const items = await load(dir)
  return status === 'all' ? items : items.filter(item => item.status === status)
}

export async function getPending(dir, id) {
  return (await load(dir)).find(item => item.id === id) ?? null
}

/** 同一决定点最近的一条（不含已被重做替换掉的）。 */
function latestFor(items, gate, key) {
  const matches = items.filter(item => item.gate === gate && item.key === key && item.status !== 'redone')
  return matches.length > 0 ? matches[matches.length - 1] : null
}

/**
 * 关口判定。describe() 只在需要新登记时才调用。
 * @returns {Promise<{state:'pass'|'wait'|'redo', item?:object, note?:string}>}
 */
export async function checkGate(dir, { mode, gate, key, describe, contentHash = null }) {
  if (mode !== 'review') {
    // 关口已经改成自动：之前挂着没处理的同一决定点顺手放行，别让箱子里留死条目。
    const items = await load(dir)
    const stale = items.filter(item => item.gate === gate && item.key === key && item.status === 'open')
    if (stale.length > 0) {
      for (const item of stale) {
        item.status = 'skipped'
        item.note = '关口已改为自动，已放行'
        item.resolvedAt = Date.now()
      }
      await save(dir, items)
    }
    return { state: 'pass' }
  }
  const items = await load(dir)
  const boundHash = contentHash !== null && contentHash !== undefined && String(contentHash).length > 0 ? String(contentHash) : ''
  let latest = latestFor(items, gate, key)
  // 0.43：蓝图/世界設定等关口的内容变了，旧批准不能再放行，旧待办也不能再点。
  // 不传 contentHash 的调用方保持 0.42 行为（批次/定稿另有自己的版本身份）。
  if (latest && boundHash && String(latest.contentHash ?? '') !== boundHash) {
    const previousStatus = latest.status
    latest.status = 'redone'
    latest.redoneAt = Date.now()
    latest.invalidatedByHash = boundHash
    latest.note = previousStatus === 'open'
      ? '关口内容在等待确认期间发生了变化，旧待办已作废'
      : `关口内容已变化（上一次为 ${String(latest.contentHash ?? '未绑定')}），旧确认已失效，需要重新确认`
    await save(dir, items)
    latest = null
  }
  if (!latest) {
    const info = (await describe?.()) ?? {}
    const item = {
      id: newId(),
      gate,
      key,
      title: String(info.title ?? `${gateLabel(gate)}待确认`),
      summary: String(info.summary ?? ''),
      files: Array.isArray(info.files) ? info.files.map(String) : [],
      ...(boundHash ? { contentHash: boundHash } : {}),
      ...(info.chapter ? { chapter: Number(info.chapter) } : {}),
      ...(info.payload !== undefined ? { payload: info.payload } : {}),
      status: 'open',
      createdAt: Date.now(),
    }
    items.push(item)
    await save(dir, items)
    return { state: 'wait', item }
  }
  if (latest.status === 'open') return { state: 'wait', item: latest }
  if (latest.status === 'approved' || latest.status === 'skipped') return { state: 'pass', item: latest }
  if (latest.status === 'rejected') {
    latest.status = 'redone'
    latest.redoneAt = Date.now()
    await save(dir, items)
    return { state: 'redo', item: latest, note: String(latest.note ?? '') }
  }
  return { state: 'pass', item: latest }
}

/** 直接登记一条（不经过关口判定），用于「设定变更」这类不阻塞写作的确认。 */
export async function addPending(dir, { gate, key, title, summary = '', files = [], chapter, payload }) {
  const items = await load(dir)
  // 同一决定点（如某章的重大设定变更）重新提取时，旧 open 项只属于旧稿/旧提取结果。
  // 留作 redone 审计，新结果另起一条；绝不能让新 staging 被旧 payload 引用。
  for (const item of items) {
    if (item.gate === gate && item.key === key && item.status === 'open') {
      item.status = 'redone'
      item.redoneAt = Date.now()
      item.note = '同一决定点有新的登记，旧条目已作废'
    }
  }
  const item = {
    id: newId(),
    gate,
    key,
    title: String(title ?? `${gateLabel(gate)}待确认`),
    summary: String(summary),
    files: files.map(String),
    ...(chapter ? { chapter: Number(chapter) } : {}),
    ...(payload !== undefined ? { payload } : {}),
    status: 'open',
    createdAt: Date.now(),
  }
  items.push(item)
  await save(dir, items)
  return item
}

const DECISIONS = { approve: 'approved', reject: 'rejected', skip: 'skipped' }

/** 处理一条待确认项。返回更新后的条目；找不到或已处理过会抛错。 */
export async function resolvePending(dir, id, { decision, note = '' }) {
  const status = DECISIONS[decision]
  if (!status) throw new Error(`未知的处理方式：${decision}（可用：approve / reject / skip）`)
  const items = await load(dir)
  const item = items.find(entry => entry.id === id)
  if (!item) throw new Error('找不到这条待确认项，可能已经被处理过了。')
  if (item.status !== 'open') throw new Error(`这条待确认项已经处理过了（${item.status}）。`)
  if (status === 'rejected' && String(note).trim().length === 0) {
    throw new Error('打回重做需要写一句修改意见，否则重做出来还是一样。')
  }
  item.status = status
  item.note = String(note ?? '').trim()
  item.resolvedAt = Date.now()
  await save(dir, items)
  return item
}

/** 把某个决定点标记为已放行（用于「以后这类都自动」或改成全自动时清箱）。 */
export async function clearGate(dir, gate) {
  const items = await load(dir)
  let changed = 0
  for (const item of items) {
    if (item.status === 'open' && (gate === undefined || item.gate === gate)) {
      item.status = 'skipped'
      item.note = '创作方式改为自动，已放行'
      item.resolvedAt = Date.now()
      changed += 1
    }
  }
  if (changed > 0) await save(dir, items)
  return changed
}

/**
 * 把同一决定点里已过期的 open 条目作废（保留审计，不删）。例如某章换了版本：
 * 旧的定稿确认不能再留着让作者点，点采用也只能按版本身份校验后作废。
 */
export async function supersedePending(dir, { gate, predicate, note = '已有新的决定点，旧条目已作废' }) {
  const items = await load(dir)
  let changed = 0
  for (const item of items) {
    if (item.gate !== gate || item.status !== 'open') continue
    if (predicate && !predicate(item)) continue
    item.status = 'redone'
    item.redoneAt = Date.now()
    item.note = note
    changed += 1
  }
  if (changed > 0) await save(dir, items)
  return changed
}
