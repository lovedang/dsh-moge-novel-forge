/**
 * 定稿后的维护（facts 回写 / 滚动摘要 / story-so-far / 完本标记）需要可恢复。
 *
 * `ledger/maintenance.json` 按章记一条：
 *   { hash, policy?, facts: pending|done|failed|skipped, rolling: pending|done|failed,
 *     volume: pending|done|failed|skipped, status: pending|done, attempts, lastError, updatedAt }
 *
 * 定稿写 main.md 之前先登记 pending；afterFinalize 每完成一步写回进度，
 * 全部完成后才标 done。崩溃或某一步失败时记录留在 pending，
 * 下一次 autopilot / finalizeAndRecord 的 `resumeMaintenance()` 会补做。
 *
 * 兼容：旧书没有这个文件、也没有旧章的记录 —— 不追溯，只覆盖新定稿的章。
 */
import { join } from 'node:path'
import { readTextOr, writeTextAtomic } from './util.js'

export const MAINTENANCE_FILE = join('ledger', 'maintenance.json')

function empty() {
  return { version: 1, chapters: {} }
}

function pathOf(dir) {
  return join(dir, MAINTENANCE_FILE)
}

function normalize(raw) {
  if (!raw || typeof raw !== 'object') return empty()
  const chapters = raw.chapters && typeof raw.chapters === 'object' && !Array.isArray(raw.chapters) ? raw.chapters : {}
  return { version: Number(raw.version) || 1, chapters }
}

/** 读整份维护记录；坏文件按空处理（不因为一份辅助账本让定稿/体检瘫掉）。 */
export async function readMaintenance(dir) {
  const text = await readTextOr(pathOf(dir), null)
  if (!text) return empty()
  try {
    return normalize(JSON.parse(text))
  } catch {
    return empty()
  }
}

async function save(dir, state) {
  await writeTextAtomic(pathOf(dir), `${JSON.stringify({ ...state, updatedAt: Date.now() }, null, 2)}\n`)
}

/**
 * 定稿前登记这一章要维护。同一章同一内容哈希且生效策略相同重复登记时保留已有进度
 * （例如失败后重试；已 done 的同一版不重复跑）；内容变了（返修后重定稿）或
 * “定稿回写 / 角色视界”开关变化导致 policy 不同才重置 facts。
 * rolling 是摘要进度，不随 facts 策略重置（避免只翻开关就重新摘要同一批）。
 */
export async function ensureMaintenance(dir, n, hash, { policy = null } = {}) {
  const state = await readMaintenance(dir)
  const key = String(n)
  const previous = state.chapters[key]
  const policyKey = policy === null || policy === undefined ? null : String(policy)
  const samePolicy = policyKey === null || previous?.policy === policyKey
  if (previous && previous.hash === String(hash ?? '') && samePolicy) return previous
  const sameHash = Boolean(previous) && previous.hash === String(hash ?? '')
  const entry = {
    hash: String(hash ?? ''),
    ...(policyKey !== null ? { policy: policyKey } : {}),
    facts: 'pending',
    rolling: sameHash && previous.rolling === 'done' ? 'done' : 'pending',
    volume: sameHash && previous.volume === 'done' ? 'done' : 'pending',
    status: 'pending',
    attempts: 0,
    lastError: '',
    updatedAt: Date.now(),
  }
  state.chapters[key] = entry
  await save(dir, state)
  return entry
}

export async function patchMaintenance(dir, n, patch) {
  const state = await readMaintenance(dir)
  const key = String(n)
  const previous = state.chapters[key] ?? {
    hash: '',
    facts: 'pending',
    rolling: 'pending',
    status: 'pending',
    attempts: 0,
    lastError: '',
    updatedAt: 0,
  }
  const next = { ...previous, ...patch, updatedAt: Date.now() }
  state.chapters[key] = next
  await save(dir, state)
  return next
}

export async function dropMaintenance(dir, n) {
  const state = await readMaintenance(dir)
  if (!(String(n) in state.chapters)) return false
  delete state.chapters[String(n)]
  await save(dir, state)
  return true
}

/** 还没做完的章（按章号升序）。 */
export async function pendingMaintenance(dir) {
  const state = await readMaintenance(dir)
  return Object.entries(state.chapters)
    .filter(([, entry]) => entry && entry.status !== 'done')
    .map(([n, entry]) => ({ n: Number(n), ...entry }))
    .sort((a, b) => a.n - b.n)
}
