/**
 * 墨阁 · 创作数据总线（0.37.0）
 *
 * 统一「哪些数据以什么身份进给了哪个阶段」：
 *   · 每个块有 id / source / priority / pinned / budget；
 *   · 必保块(pinned)超预算不静默截断：保留全文并留下 pinnedViolation；
 *   · 每次创作调用落一份 ContextManifest（源哈希、块哈希、字节、截断/省略、选角理由），
 *     只记回执不存完整提示词正文（省钱，也不把正文复制进 ledger）。
 *
 * 这里不引入数据库，全部清单都是可由磁盘事实源重建的派生文件。
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { pad, tailBytes, truncateBytes, writeTextAtomic } from './util.js'

export const CONTEXT_PROFILES = {
  plan: { label: '章纲规划', pinned: ['task', 'position', 'steer', 'minds', 'cards', 'canonState', 'handoff'] },
  write: { label: '写章', pinned: ['outline', 'minds', 'style', 'rules'] },
  review: { label: '审校', pinned: ['outline', 'facts', 'minds', 'rules', 'draft'] },
  revise: { label: '返修', pinned: ['issues', 'instruction', 'minds', 'rules', 'draft'] },
  expand: { label: '补足篇幅', pinned: ['minds', 'draft'] },
  facts: { label: '事实/心智回写', pinned: ['roster', 'minds'] },
  summary: { label: '滚动摘要', pinned: ['chapters', 'minds'] },
}

export function contextHash(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16)
}

export function byteLength(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

/**
 * 给当前章选「谁的心智必须进到这一轮」：章纲直接列出的角色（uses/plants/resolves）
 * + 章纲字段/正文里实际点名的角色。返回带理由的列表；无匹配时由 loadMindBrief 的重要角色兜底。
 */
export function resolveRoleCast(book, outline, { draftText = '', max = 8 } = {}) {
  const picked = new Map()
  const add = (id, reason) => {
    const value = String(id ?? '').trim()
    if (!value || picked.has(value) || picked.size >= max) return
    picked.set(value, reason)
  }
  for (const field of ['uses', 'plants', 'resolves']) {
    for (const id of Array.isArray(outline?.[field]) ? outline[field] : []) add(id, `outline.${field}`)
  }
  const chars = (book?.bible ?? []).filter(card => card.kind === 'character' || card.folder === 'characters')
  const scope = [
    draftText,
    outline?.title,
    outline?.summary,
    outline?.goal,
    outline?.opposition,
    outline?.turn,
    outline?.cost,
    outline?.seam_open,
    outline?.seam_close,
  ]
    .filter(Boolean)
    .join('\n')
  if (scope.trim().length > 0) {
    for (const card of chars) {
      const names = [card.data?.name, ...(Array.isArray(card.data?.aliases) ? card.data.aliases : [])]
        .map(name => String(name ?? '').trim())
        .filter(name => [...name].length >= 2)
      if (names.some(name => scope.includes(name))) add(card.id, draftText ? 'text.mention' : 'outline.mention')
    }
  }
  return [...picked.entries()].map(([id, reason]) => ({ id, reason }))
}

function normalizeBlock(input, { pinned, defaultBudget = 0 }) {
  const id = String(input.id ?? input.key ?? input.name ?? `block-${Math.random().toString(36).slice(2, 6)}`)
  const name = String(input.name ?? id)
  const raw = String(input.value ?? input.text ?? '').trim()
  const rawBytes = Math.max(byteLength(raw), Number(input.rawBytes) > 0 ? Number(input.rawBytes) : 0)
  const limit = Number(input.budgetBytes ?? input.budget ?? defaultBudget) || 0
  const isPinned = input.pinned ?? pinned?.includes(id) ?? false
  // 必保块不在这里静默截断：预算装不下就原样保留并标出越界，交给调用方/manifest 看见。
  const shouldTrim = !isPinned && limit > 0 && rawBytes > limit
  const value = shouldTrim ? (input.tail ? tailBytes(raw, limit) : truncateBytes(raw, limit)) : raw
  const usedBytes = byteLength(value)
  return {
    id,
    name,
    value,
    source: String(input.source ?? ''),
    priority: input.priority === 'low' || input.priority === 'optional' ? 'optional' : 'normal',
    pinned: Boolean(isPinned),
    budgetBytes: limit,
    rawBytes,
    usedBytes,
    truncated: shouldTrim || Boolean(input.truncated),
    overBudget: Boolean(isPinned && limit > 0 && rawBytes > limit),
    hash: contextHash(value),
  }
}

/**
 * 装配一个阶段要用的块。返回内容文本、按 id 索引的块值，以及可落盘的 manifest。
 */
export function assembleContext({
  stage,
  profile = stage,
  chapter = null,
  book = '',
  blocks = [],
  budgetBytes = 0,
  sourceVersions = {},
  cast = [],
  extra = {},
} = {}) {
  const def = CONTEXT_PROFILES[profile] ?? { label: profile, pinned: [] }
  const prepared = []
  for (const raw of blocks) prepared.push(normalizeBlock(raw, { pinned: def.pinned }))
  // 全局预算优先牺牲 optional 尾部；pinned 永不因总预算被丢。
  let totalBudget = Number(budgetBytes) || 0
  let trimmedByTotal = []
  if (totalBudget > 0) {
    let total = prepared.reduce((sum, item) => sum + item.usedBytes, 0)
    for (let index = prepared.length - 1; index >= 0 && total > totalBudget; index -= 1) {
      const item = prepared[index]
      if (item.pinned || item.priority !== 'optional') continue
      const excess = total - totalBudget
      const keep = Math.max(0, item.usedBytes - excess)
      const value = keep > 0 ? truncateBytes(item.value, keep) : ''
      if (value !== item.value) {
        total -= item.usedBytes - byteLength(value)
        item.value = value
        item.usedBytes = byteLength(value)
        item.hash = contextHash(value)
        item.truncated = true
        trimmedByTotal.push(item.id)
      }
    }
  }
  const manifest = {
    version: 1,
    id: `${chapter ? `ch${pad(chapter)}` : 'book'}-${stage}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    stage,
    profile,
    profileLabel: def.label,
    chapter: chapter == null ? null : Number(chapter),
    book: String(book ?? ''),
    createdAt: Date.now(),
    sourceVersions,
    budgetBytes: totalBudget,
    blocks: prepared.map(item => ({
      id: item.id,
      name: item.name,
      source: item.source,
      priority: item.priority,
      pinned: item.pinned,
      budgetBytes: item.budgetBytes,
      rawBytes: item.rawBytes,
      usedBytes: item.usedBytes,
      truncated: item.truncated,
      overBudget: item.overBudget,
      hash: item.hash,
    })),
    truncatedByTotal: trimmedByTotal,
    pinnedViolations: prepared.filter(item => item.overBudget).map(item => item.id),
    omitted: prepared.filter(item => item.usedBytes === 0).map(item => item.id),
    cast,
    ...extra,
  }
  const text = prepared
    .filter(item => item.usedBytes > 0)
    .map(item => `<${item.name}>\n${item.value}\n</${item.name}>`)
    .join('\n\n')
  const byId = Object.fromEntries(prepared.map(item => [item.id, item.value]))
  return { text, byId, blocks: prepared, manifest }
}

/** 落盘：history 文件 + latest 指针（都只含元数据/哈希，不含正文）。 */
export async function recordContextManifest(dir, manifest) {
  const folder = join(dir, 'ledger', 'context')
  const body = `${JSON.stringify(manifest, null, 2)}\n`
  const scope = manifest.chapter == null ? 'book' : `ch${pad(manifest.chapter)}`
  await writeTextAtomic(join(folder, `${manifest.id}.json`), body)
  await writeTextAtomic(join(folder, `latest-${scope}-${manifest.stage}.json`), body)
  return join(folder, `${manifest.id}.json`)
}

/** 兼容现有 buildContextPack 的块数组：补上稳定 id/source/pinned 后再交给 manifest。 */
export function manifestFromPack({ stage, profile, chapter, book, blocks = [], sourceVersions = {}, cast = [] }) {
  const known = {
    本书指南针: { id: 'compass', source: 'outline/idea+master+arc', priority: 'normal', pinned: true },
    章纲: { id: 'outline', source: 'chapters/.chNNN/outline.md', priority: 'normal', pinned: true },
    本章出场资源: { id: 'cards', source: 'bible', priority: 'normal', pinned: false },
    '全书前情（从开头到现在，越靠后越近）': { id: 'storySoFar', source: 'outline/story-so-far.md', priority: 'optional', pinned: false },
    '近批滚动摘要（覆盖到 ch）': { id: 'rolling', source: 'outline/rolling.md', priority: 'normal', pinned: false },
    卷级摘要: { id: 'rollingVolume', source: 'outline/rolling-volume.md', priority: 'optional', pinned: false },
    '上一批交接与不可逆事项': { id: 'handoff', source: 'outline/rolling.md#handoff', priority: 'normal', pinned: true },
    文风基准: { id: 'style', source: 'book.toml+上一章', priority: 'normal', pinned: true },
    '行文红线（系统会确定性扫描）': { id: 'rules', source: 'book.toml.author_rules+scan rules', priority: 'normal', pinned: true },
    批次状态: { id: 'batch', source: 'book.batches', priority: 'optional', pinned: false },
    '上一章留下的提醒（参考，不是待改的正文）': { id: 'signals', source: 'ledger/signals', priority: 'optional', pinned: false },
    '作者手记（notes/tuning.md，长期有效）': { id: 'authorNotes', source: 'notes/tuning.md', priority: 'normal', pinned: false },
    '参考素材证据（非正史·仅参考）': { id: 'referenceEvidence', source: 'references (read-only snapshots)', priority: 'optional', pinned: false },
    '系列正史（冻结读集，只准使用这一版）': { id: 'seriesCanon', source: '.series canon (reads_through)', priority: 'normal', pinned: false },
    角色参演演出: { id: 'performance', source: 'ledger/performance', priority: 'normal', pinned: true },
    当前审校正文: { id: 'draft', source: 'chapters/.chNNN 当前版本', priority: 'normal', pinned: true },
  }
  const items = []
  for (const raw of blocks) {
    const name = String(raw.name ?? '')
    let meta = known[name]
    if (!meta && name.startsWith('上一章（') && name.includes('已经发生的事')) meta = { id: 'happened', source: 'facts+言行史', priority: 'normal', pinned: false }
    else if (!meta && name.startsWith('上一章（')) meta = { id: 'previousTail', source: '上一章结尾', priority: 'normal', pinned: false }
    else if (!meta && name.startsWith('近批滚动摘要')) meta = { id: 'rolling', source: 'outline/rolling.md', priority: 'normal', pinned: false }
    else if (!meta && name.startsWith('角色视界')) meta = { id: 'minds', source: 'ledger/character-minds', priority: 'normal', pinned: true }
    else if (!meta && name.startsWith('系列正史')) meta = { id: 'seriesCanon', source: '.series canon (reads_through)', priority: 'normal', pinned: false }
    else if (!meta && name.startsWith('当前正史状态')) meta = { id: 'canonState', source: 'ledger/canon.json (derived)', priority: 'normal', pinned: true }
    else if (!meta && name.startsWith('上一批交接')) meta = { id: 'handoff', source: 'outline/rolling.md#handoff', priority: 'normal', pinned: true }
    else if (!meta && name.startsWith('相关历史章节')) meta = { id: 'relatedChapters', source: 'ledger/retrieval (derived)', priority: 'optional', pinned: false }
    const fallbackId = meta?.id ?? name.replace(/\s+/gu, '-').slice(0, 30)
    items.push({
      id: fallbackId,
      name,
      value: raw.value ?? '',
      source: meta?.source ?? '',
      priority: meta?.priority ?? 'normal',
      pinned: meta?.pinned ?? false,
      budgetBytes: Number(raw.budgetBytes ?? raw.budget ?? 0) || 0,
      rawBytes: Number(raw.rawBytes) > 0 ? Number(raw.rawBytes) : undefined,
      truncated: Boolean(raw.truncated),
    })
  }
  const assembled = assembleContext({ stage, profile, chapter, book, blocks: items, sourceVersions, cast })
  // pack 已经过自己的预算截断：保留原截断事实（raw 已不可知时从块记录带过来）。
  for (const item of assembled.manifest.blocks) {
    const original = blocks.find(raw => String(raw.name ?? '') === item.name)
    if (original && original.truncated) {
      item.truncated = true
      if (item.pinned) assembled.manifest.pinnedViolations.push(item.id)
    }
  }
  assembled.manifest.pinnedViolations = [...new Set(assembled.manifest.pinnedViolations)]
  return { ...assembled, blocks: assembled.manifest.blocks }
}
