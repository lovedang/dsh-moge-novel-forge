/**
 * 墨阁 · 小说工坊 —— 角色心智（私有时间线 / 认知边界 / 按需角色代理）。
 *
 * 和 bible 人物卡、ledger/facts.jsonl 的分工：
 *   · 人物卡是作者/世界看到的「人物设定」；
 *   · facts.jsonl 是客观事实（谁到了哪、东西归谁、谁已死）；
 *   · 这里是**每个角色自己的主观版本**：他亲历了什么、听说了什么、误以为什么、
 *     此刻想要什么、打算怎么做、对谁是什么态度。
 *
 * 关键纪律：
 *   1. 角色私有账本按章覆盖保存；事实回写的 `minds` 只取「从该角色视角能经历/得知」的事。
 *   2. 写前背包只给写手/审校「角色视界」提示；按需角色代理只看到自己的卡和私有时间线，
 *      看不到全知总纲、别人的私有时间线，也看不到别人尚未揭开的秘密。
 *   3. 作者手改（source=manual）优先于自动整理：同一章自动回写不会覆盖作者手填。
 */
import { mkdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { readBible, isValidCardTail, textHash } from './book.js'
import { parseSections } from './world.js'
import { chapterDir, listDir, pad, readTextOr, writeTextAtomic } from './util.js'

export const MINDS_DIR = join('ledger', 'character-minds')
export const MIND_COVERAGE_FILE = join('ledger', 'mind-coverage.json')
export const MINDS_SCHEMA_VERSION = 1

const IMPORTANCE_RANK = { protagonist: 0, antagonist: 1, major: 2, supporting: 3 }
const KIND_LABEL = { learned: '知道', suspect: '怀疑', misbelief: '误信' }
const STATUS_LABEL = { unaware: '还不知道', knows: '已知', suspects: '在怀疑', misbeliefs: '误信' }

function cleanText(value, max = 220) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, max)
}

function badRequest(message) {
  const error = new Error(message)
  error.code = 'BAD_REQUEST'
  return error
}

function charId(value) {
  return String(value ?? '').trim()
}

/**
 * 角色视界的条目统一形状：
 *   { text, about? }  about 可选：这件事关于哪个角色（用于判断角色获知了谁的秘密）
 */
function normalizeItems(value, validIds = null, maxItems = 8) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/\r?\n/u)
      : value && typeof value === 'object'
        ? [value]
        : []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    let text = ''
    let about = ''
    if (typeof item === 'string' || typeof item === 'number') {
      text = cleanText(item, 220)
    } else if (item && typeof item === 'object') {
      text = cleanText(item.text ?? item.fact ?? item.content ?? item.note ?? item.description, 220)
      about = charId(item.about ?? item.secretOf ?? item.target)
    }
    if (text.length === 0) continue
    if (about && validIds && !validIds.has(about)) about = ''
    if (about && validIds === null) {
      // 读旧文件时没有卡池可验；只保留像 id 的短串。
      if (!/^char\.[\w\u4e00-\u9fff.-]{1,79}$/u.test(about)) about = ''
    }
    const key = `${about}\u0000${text}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ text, ...(about ? { about } : {}) })
    if (out.length >= maxItems) break
  }
  return out
}

function normalizeStances(value, validIds = null, maxItems = 8) {
  const raw = Array.isArray(value) ? value : []
  const map = new Map()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const toward = charId(item.toward ?? item.target ?? item.who)
    const attitude = cleanText(item.attitude ?? item.stance ?? item.text, 160)
    if (!toward || attitude.length === 0) continue
    if (validIds && !validIds.has(toward)) continue
    map.set(toward, { toward, attitude })
    if (map.size >= maxItems) break
  }
  return [...map.values()]
}

function normalizeMindEntry(raw, { chapter = 0, source = 'auto', validIds = null, now = Date.now() } = {}) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const learned = normalizeItems(input.learned ?? input.knows ?? input.knowledge, validIds)
  const suspects = normalizeItems(input.suspects ?? input.suspect, validIds, 6)
  const misbeliefs = normalizeItems(input.misbeliefs ?? input.misbelieves, validIds, 6)
  const stances = normalizeStances(input.stances ?? input.attitudes, validIds, 6)
  const entry = {
    chapter: Number.isInteger(Number(chapter)) && Number(chapter) > 0 ? Number(chapter) : 0,
    source: source === 'manual' ? 'manual' : 'auto',
    at: Number(now) || Date.now(),
    learned,
    suspects,
    misbeliefs,
    goal: cleanText(input.goal ?? input.want, 180),
    plan: cleanText(input.plan ?? input.intent, 180),
    emotion: cleanText(input.emotion ?? input.mood, 100),
    note: cleanText(input.note ?? input.change ?? input.summary, 220),
    stances,
  }
  if (input.basisHash) entry.basisHash = String(input.basisHash)
  if (input.prevHash) entry.prevHash = String(input.prevHash)
  if (input.dependencyStale) {
    entry.dependencyStale = true
    if (input.dependencyReason) entry.dependencyReason = String(input.dependencyReason).slice(0, 120)
  }
  return entry
}

function hasEntry(entry) {
  return Boolean(
    entry &&
      (entry.goal ||
        entry.plan ||
        entry.emotion ||
        entry.note ||
        entry.learned.length > 0 ||
        entry.suspects.length > 0 ||
        entry.misbeliefs.length > 0 ||
        entry.stances.length > 0),
  )
}

function mindKey(id) {
  const value = String(id ?? '')
  const tail = value.startsWith('char.') ? value.slice(5) : value
  return /^char\./u.test(value) && isValidCardTail(tail) ? tail : null
}

/** 私有账本路径（与人物卡同名但放在 ledger/ 下；id 复用卡片路径的合法字符约束）。 */
export function mindPath(dir, id) {
  const key = mindKey(id)
  if (!key) throw new Error(`角色 id 不合规：${id}`)
  return join(dir, MINDS_DIR, `${key}.json`)
}

function emptyMind(id) {
  return { version: MINDS_SCHEMA_VERSION, id, chapters: {}, updatedAt: 0 }
}

function normalizeMindFile(raw, id) {
  const out = emptyMind(id)
  if (!raw || typeof raw !== 'object') return out
  const chapters = raw.chapters && typeof raw.chapters === 'object' && !Array.isArray(raw.chapters) ? raw.chapters : {}
  for (const [key, value] of Object.entries(chapters)) {
    const n = Number(key)
    if (!Number.isInteger(n) || n <= 0 || !value || typeof value !== 'object') continue
    const entry = normalizeMindEntry(value, { chapter: n, source: value.source, now: value.at })
    if (hasEntry(entry)) out.chapters[String(n)] = entry
  }
  out.updatedAt = Number(raw.updatedAt) || 0
  return out
}

export async function readMindFile(dir, id) {
  let file
  try {
    file = mindPath(dir, id)
  } catch {
    return emptyMind(id)
  }
  const raw = await readTextOr(file, null)
  if (!raw) return emptyMind(id)
  try {
    return normalizeMindFile(JSON.parse(raw), id)
  } catch {
    return emptyMind(id)
  }
}

/**
 * 角色视界处理水位：按章记 covered / gap（角色视界开关关闭）/ pending（待确认或写入失败）。
 * 账本缺失（旧书）时返回空记录，沿用旧的“只看已有条目”判断，不追溯误报。
 */
export async function readMindCoverage(dir) {
  const raw = await readTextOr(join(dir, MIND_COVERAGE_FILE), null)
  if (!raw) return { version: 1, chapters: {} }
  try {
    const parsed = JSON.parse(raw)
    const source = parsed?.chapters && typeof parsed.chapters === 'object' && !Array.isArray(parsed.chapters) ? parsed.chapters : {}
    const chapters = {}
    for (const [key, value] of Object.entries(source)) {
      const n = Number(key)
      if (!Number.isInteger(n) || n <= 0 || !value || typeof value !== 'object') continue
      const status = ['covered', 'gap', 'pending'].includes(value.status) ? value.status : 'pending'
      chapters[String(n)] = {
        status,
        ...(value.reason ? { reason: String(value.reason).slice(0, 160) } : {}),
        at: Number(value.at) || 0,
      }
    }
    return { version: 1, chapters, updatedAt: Number(parsed?.updatedAt) || 0 }
  } catch {
    return { version: 1, chapters: {} }
  }
}

export async function markMindCoverage(dir, chapter, status, reason = '') {
  const n = Math.round(Number(chapter))
  if (!(n > 0) || !['covered', 'gap', 'pending'].includes(status)) return null
  const data = await readMindCoverage(dir)
  const entry = { status, ...(reason ? { reason: String(reason).slice(0, 160) } : {}), at: Date.now() }
  data.chapters[String(n)] = entry
  data.updatedAt = Date.now()
  await writeTextAtomic(join(dir, MIND_COVERAGE_FILE), `${JSON.stringify(data, null, 2)}\n`)
  return entry
}

async function writeMindFile(dir, id, file) {
  const path = mindPath(dir, id)
  await mkdir(join(dir, MINDS_DIR), { recursive: true })
  await writeTextAtomic(path, `${JSON.stringify({ ...file, version: MINDS_SCHEMA_VERSION, updatedAt: Date.now() }, null, 2)}\n`)
  return path
}

/** 人物卡正文里的「## 秘密」小节：这是作者设定的角色秘密，默认只有本人知道。 */
export function secretOfCard(card) {
  if (!card || card.folder !== 'characters') return ''
  const text =
    parseSections(String(card.body ?? '')).sections.find(section => section.title === '秘密')?.text ??
    card.data?.秘密 ??
    ''
  const value = cleanText(text, 600)
  return value === '（待补）' || value === '（无）' || value === '无' ? '' : value
}

function characterCards(cards) {
  const list = Array.isArray(cards) ? cards.filter(card => card && card.folder === 'characters') : []
  return list.sort((a, b) => {
    const ai = IMPORTANCE_RANK[String(a.data?.importance ?? '')] ?? 4
    const bi = IMPORTANCE_RANK[String(b.data?.importance ?? '')] ?? 4
    return ai - bi || String(a.data?.name ?? a.id).localeCompare(String(b.data?.name ?? b.id), 'zh-Hans-CN')
  })
}

function cardBrief(card) {
  return {
    id: card.id,
    name: String(card.data?.name || card.id),
    role: String(card.data?.role ?? ''),
    importance: String(card.data?.importance ?? ''),
    status: String(card.data?.status ?? ''),
  }
}

function roleLabel(importance) {
  return { protagonist: '主角', antagonist: '对手', major: '重要配角', supporting: '配角' }[importance] ?? '角色'
}

/**
 * 组合某角色截至第 chapter 章的主观视界。纯函数，方便测试/面板/写前背包复用。
 * @param {Array} cards readBible(dir,{includeBody:true}) 的结果
 * @param {object} file readMindFile() 的结果
 * @param {string} id
 * @param {number} [chapter] 截止章号；不传 = 全部
 */
export function viewAt(cards, file, id, chapter) {
  const list = characterCards(cards)
  const card = list.find(item => item.id === id)
  if (!card) return null
  const at = Number.isFinite(Number(chapter)) ? Math.max(0, Math.round(Number(chapter))) : Infinity
  const entries = Object.values(file?.chapters ?? {})
    .filter(entry => entry && entry.chapter <= at)
    .sort((a, b) => a.chapter - b.chapter || (a.at ?? 0) - (b.at ?? 0))
  const byId = new Map(list.map(item => [item.id, String(item.data?.name || item.id)]))
  const knowledgeMap = new Map()
  const stanceMap = new Map()
  let goal = ''
  let plan = ''
  let emotion = ''
  for (const entry of entries) {
    if (entry.goal) goal = entry.goal
    if (entry.plan) plan = entry.plan
    if (entry.emotion) emotion = entry.emotion
    for (const [kind, items] of [
      ['learned', entry.learned],
      ['suspect', entry.suspects],
      ['misbelief', entry.misbeliefs],
    ]) {
      for (const item of items ?? []) {
        const key = item.text
        knowledgeMap.set(key, {
          kind,
          text: item.text,
          ...(item.about && byId.has(item.about) ? { about: item.about, aboutName: byId.get(item.about) } : {}),
          chapter: entry.chapter,
        })
      }
    }
    for (const stance of entry.stances ?? []) {
      if (!byId.has(stance.toward)) continue
      stanceMap.set(stance.toward, {
        toward: stance.toward,
        towardName: byId.get(stance.toward),
        attitude: stance.attitude,
        chapter: entry.chapter,
      })
    }
  }
  const knowledge = [...knowledgeMap.values()]
  const secrets = list
    .map(item => ({ owner: item.id, ownerName: byId.get(item.id), text: secretOfCard(item) }))
    .filter(item => item.text.length > 0)
  const boundaries = new Map()
  for (const secret of secrets) {
    if (secret.owner === id) continue
    boundaries.set(secret.owner, {
      secretOf: secret.owner,
      ownerName: secret.ownerName,
      status: 'unaware',
      chapter: null,
      source: '',
    })
  }
  // 按时间顺序回放：同一章里后写的条目覆盖先写的；只有显式关联了秘密主人（about）才改变秘密边界。
  for (const entry of entries) {
    for (const [kind, items, status] of [
      ['learned', entry.learned, 'knows'],
      ['suspects', entry.suspects, 'suspects'],
      ['misbeliefs', entry.misbeliefs, 'misbeliefs'],
    ]) {
      for (const item of items ?? []) {
        if (!item.about || !boundaries.has(item.about)) continue
        boundaries.set(item.about, {
          secretOf: item.about,
          ownerName: byId.get(item.about),
          status,
          chapter: entry.chapter,
          source: entry.source,
        })
      }
    }
  }
  const ownSecret = secretOfCard(card)
  return {
    ...cardBrief(card),
    chapter: Number.isFinite(at) ? at : entries.length > 0 ? entries[entries.length - 1].chapter : 0,
    hasState: entries.length > 0,
    updatedAt: Number(file?.updatedAt) || 0,
    goal,
    plan,
    emotion,
    knowledge,
    learned: knowledge.filter(item => item.kind === 'learned'),
    suspects: knowledge.filter(item => item.kind === 'suspect'),
    misbeliefs: knowledge.filter(item => item.kind === 'misbelief'),
    stances: [...stanceMap.values()],
    ownSecret: ownSecret ? { text: ownSecret } : null,
    secretBoundaries: [...boundaries.values()],
    timeline: entries,
    latestEntry: entries.length > 0 ? entries[entries.length - 1] : null,
  }
}

/**
 * 读一本书的人物—视界名册。每次实时从磁盘组合，不缓存；文字量很小。
 * @param {object} [options]
 * @param {number} [options.chapter] 截止章号；省略 = 最新定稿章
 * @param {number} [options.throughChapter] 明确截止章号（写手取 n-1 时用）
 */
export async function loadMindRoster(dir, book = null, { chapter, throughChapter } = {}) {
  const cards = await readBible(dir, { includeBody: true })
  const chapters = Array.isArray(book?.chapters) ? book.chapters : []
  const finalized = chapters.filter(item => item.hasMain).map(item => Number(item.n)).filter(Number.isFinite)
  const latestFinalized = finalized.length > 0 ? Math.max(...finalized) : 0
  const at =
    throughChapter !== undefined && throughChapter !== null
      ? Math.max(0, Math.round(Number(throughChapter) || 0))
      : Number(chapter) > 0
        ? Math.round(Number(chapter))
        : latestFinalized
  const minds = []
  const coverage = await readMindCoverage(dir)
  const mainCache = new Map()
  for (const card of characterCards(cards)) {
    const file = await readMindFile(dir, card.id)
    const view = viewAt(cards, file, card.id, at)
    if (view) minds.push(await annotateFreshness(dir, view, coverage, mainCache))
  }
  return { chapter: at, latestFinalized, minds }
}

/**
 * 逐条核对视界时间线的依赖：自己那一章正文、前章正文（prevHash）、以及前章重定稿留下的
 * dependencyStale 标记。只查最后一条会漏掉“第 4 章重写后，第 5 章旧目标仍被当现行”的情况。
 */
async function mindStaleReasons(dir, entries, cache = new Map()) {
  const mainOf = async n => {
    const key = Number(n)
    if (!cache.has(key)) cache.set(key, await readTextOr(join(dir, 'chapters', chapterDir(key), 'main.md'), null))
    return cache.get(key)
  }
  const reasons = []
  const sorted = [...(entries ?? [])].sort((a, b) => Number(a.chapter) - Number(b.chapter))
  for (const entry of sorted) {
    const n = Number(entry?.chapter) || 0
    if (entry?.dependencyStale) {
      reasons.push(`ch${pad(n)} 依赖的前章已重定稿，旧视界需复核${entry.dependencyReason ? `（${entry.dependencyReason}）` : ''}`)
    }
    if (entry?.basisHash) {
      const main = await mainOf(n)
      if (main === null || textHash(main) !== String(entry.basisHash)) reasons.push(`ch${pad(n)} 依据的正文已改，旧视界待重算`)
    }
    if (entry?.prevHash && n > 1) {
      const previous = await mainOf(n - 1)
      if (previous === null || textHash(previous) !== String(entry.prevHash)) reasons.push(`ch${pad(n)} 的前一章正文已改，旧视界待复核`)
    }
  }
  return [...new Set(reasons)]
}

/**
 * 存储条目时记下依据的正文/前章哈希；读回后逐条核对，并检查 coverage 是否有空档
 * （角色视界关闭或待确认期间定稿的章，不能假装被处理过）。
 */
async function annotateFreshness(dir, view, coverage = null, cache = new Map()) {
  const cov = coverage ?? (await readMindCoverage(dir))
  const at = Number(view.chapter) || 0
  const gaps = at > 0
    ? Object.entries(cov.chapters)
        .filter(([key, item]) => Number(key) <= at && item && (item.status === 'gap' || item.status === 'pending'))
        .map(([key, item]) => ({ chapter: Number(key), status: item.status, reason: item.reason || '' }))
        .sort((a, b) => a.chapter - b.chapter)
    : []
  if (gaps.length > 0) {
    view.freshness = 'gap'
    view.missingChapters = gaps.map(item => item.chapter)
    view.staleReasons = gaps.map(item => `ch${pad(item.chapter)} ${item.status === 'gap' ? '未整理（角色视界开关关闭）' : `待补/写入失败${item.reason ? `：${item.reason}` : ''}`}`)
    return view
  }
  const entries = Array.isArray(view.timeline) ? view.timeline : []
  const reasons = await mindStaleReasons(dir, entries, cache)
  if (reasons.length > 0) {
    view.freshness = 'stale'
    view.staleReasons = reasons.slice(0, 8)
    if (view.latestEntry?.basisHash) view.basisHash = view.latestEntry.basisHash
    return view
  }
  const latest = view.latestEntry
  if (!latest?.basisHash) {
    view.freshness = latest ? 'unverified' : 'empty'
    return view
  }
  view.basisHash = latest.basisHash
  view.freshness = 'current'
  return view
}

/** 给写手/审校只取本章出场人物的私有视界（不把整本人物名册塞进背包）。 */
export async function loadMindBrief(dir, cards, { throughChapter = 0, presentIds = [] } = {}) {
  const chars = characterCards(cards)
  const wanted = new Set((Array.isArray(presentIds) ? presentIds : []).map(String))
  const matched = chars.filter(card => wanted.has(card.id))
  // 章纲只列了地点/物品，或引用的角色都不在卡池时，不能空手而归：退回最重要的几名角色兜底。
  const selected = matched.length > 0 ? matched : chars.slice(0, 4)
  const views = []
  const coverage = await readMindCoverage(dir)
  const mainCache = new Map()
  for (const card of selected) {
    const file = await readMindFile(dir, card.id)
    const view = viewAt(cards, file, card.id, throughChapter)
    if (view) views.push(await annotateFreshness(dir, view, coverage, mainCache))
  }
  return views
}

export function normalizeMindObservations(value, cards = []) {
  const list = Array.isArray(value?.minds)
    ? value.minds
    : Array.isArray(value?.observations)
      ? value.observations
      : Array.isArray(value)
        ? value
        : []
  const chars = characterCards(cards)
  const validIds = new Set(chars.map(card => card.id))
  const out = new Map()
  const now = Date.now()
  for (const raw of list.slice(0, 10)) {
    if (!raw || typeof raw !== 'object') continue
    const who = charId(raw.who ?? raw.character ?? raw.id)
    if (!validIds.has(who)) continue
    const entry = normalizeMindEntry(raw, { chapter: 0, source: 'auto', validIds, now })
    if (!hasEntry(entry)) continue
    const previous = out.get(who)
    if (!previous) {
      out.set(who, entry)
      continue
    }
    // 同一人重复出现：列表合并，非空字段以较后的为准。
    out.set(who, {
      ...previous,
      ...entry,
      learned: dedupeItems([...previous.learned, ...entry.learned]),
      suspects: dedupeItems([...previous.suspects, ...entry.suspects]),
      misbeliefs: dedupeItems([...previous.misbeliefs, ...entry.misbeliefs]),
      stances: dedupeStances([...previous.stances, ...entry.stances]),
    })
  }
  return [...out.entries()].map(([who, entry]) => ({ who, entry }))
}

function dedupeItems(list) {
  const map = new Map()
  for (const item of list) map.set(`${item.about ?? ''}\u0000${item.text}`, item)
  return [...map.values()].slice(0, 12)
}

function dedupeStances(list) {
  const map = new Map()
  for (const item of list) map.set(item.toward, item)
  return [...map.values()].slice(0, 8)
}

/**
 * 把定稿后模型提取的 `minds` 写入各角色私有账本。
 * 同一章重复跑是幂等的（覆盖该章 auto 条目）；作者手改的那一章不覆盖。
 */
export async function applyMindObservations(dir, chapter, value, { cards = null } = {}) {
  let pool = cards
  if (!pool) pool = await readBible(dir, { includeBody: false })
  const n = Math.round(Number(chapter))
  if (!(n > 0)) return []
  const observations = normalizeMindObservations(value, pool)
  const changed = []
  const main = await readTextOr(join(dir, 'chapters', chapterDir(n), 'main.md'), null)
  const basisHash = main === null ? '' : textHash(main)
  const previousMain = n > 1 ? await readTextOr(join(dir, 'chapters', chapterDir(n - 1), 'main.md'), null) : null
  const prevHash = previousMain === null ? '' : textHash(previousMain)
  const byId = new Map(observations.map(({ who, entry }) => [who, entry]))
  const chars = characterCards(pool)
  for (const card of chars) {
    const who = card.id
    const file = await readMindFile(dir, who)
    if (file.chapters[String(n)]?.source === 'manual') continue
    const entry = byId.get(who)
    const current = file.chapters[String(n)]
    let dirty = false
    if (entry) {
      file.id = who
      file.chapters[String(n)] = {
        ...entry,
        chapter: n,
        source: 'auto',
        at: Date.now(),
        ...(basisHash ? { basisHash } : {}),
        ...(prevHash ? { prevHash } : {}),
      }
      dirty = true
      changed.push(who)
    } else if (current?.source === 'auto') {
      // 同一章重新提取后模型不再认为这个角色有本章变化：旧 auto 条目必须清掉，
      // 否则它会一直作为“当前认知”进入后续规划/写手/审校。手填（manual）条目永远保留。
      delete file.chapters[String(n)]
      dirty = true
    }
    // 第 n 章重新整理/重定稿后，后续章节的旧 auto 视界都基于旧第 n 章推导，不能再冒充 current。
    // 内容先保留（作者可复核/重建），但标记 dependencyStale；重建到该章成功后会写新条目清掉旧标记。
    for (const [key, later] of Object.entries(file.chapters)) {
      if (!(Number(key) > n) || !later || later.dependencyStale) continue
      later.dependencyStale = true
      later.dependencyReason = `第${n}章重新定稿/整理后需复核`
      dirty = true
    }
    if (dirty) {
      await writeMindFile(dir, who, file)
    }
  }
  return changed
}

/** 作者/面板手改某一章的角色视界（source=manual，自动回写不会覆盖）。 */
export async function saveMindEntry(dir, id, input = {}) {
  const cards = await readBible(dir, { includeBody: true })
  const card = cards.find(item => item.folder === 'characters' && item.id === id)
  if (!card) throw badRequest(`找不到这个人物：${id}`)
  const n = Math.round(Number(input.chapter))
  if (!(n > 0)) throw badRequest('要保存到第几章：chapter 要是正整数。')
  const file = await readMindFile(dir, id)
  if (input.remove === true) {
    delete file.chapters[String(n)]
    await writeMindFile(dir, id, file)
    return { ok: true, id, chapter: n, removed: true }
  }
  const validIds = new Set(cards.filter(item => item.folder === 'characters').map(item => item.id))
  const previous = file.chapters[String(n)] ?? null
  const hasInput = ['goal', 'plan', 'emotion', 'note'].some(key => cleanText(input[key], 220).length > 0) ||
    ['learned', 'suspects', 'misbeliefs'].some(key => {
      const value = input[key]
      if (Array.isArray(value)) return value.length > 0
      if (typeof value === 'string') return value.trim().length > 0
      return Boolean(value && typeof value === 'object')
    }) ||
    (Array.isArray(input.stances) && input.stances.length > 0)
  if (!hasInput) throw badRequest('这一份角色视界是空的：至少写一条目标、打算、认知或备注。')
  // 手填正文用的是「一行一条」的纯文本；同章已有条目里相同的文本要保留 about（秘密边界）
  // 与未在表单里出现的 stances，不能让作者只改一句目标就把整条认知边界洗掉。
  const carry = (incoming, previousItems) => {
    if (incoming === undefined) return previousItems ?? []
    const list = typeof incoming === 'string' ? incoming.split(/\r?\n/u) : incoming
    if (!Array.isArray(list)) return incoming
    const prev = Array.isArray(previousItems) ? previousItems : []
    return list.map(item => {
      if (item && typeof item === 'object') return item
      const text = cleanText(item, 220)
      const old = prev.find(entry => entry?.text === text && entry?.about)
      return old ? { text, about: old.about } : item
    })
  }
  const entry = normalizeMindEntry(
    {
      learned: carry(input.learned, previous?.learned),
      suspects: carry(input.suspects, previous?.suspects),
      misbeliefs: carry(input.misbeliefs, previous?.misbeliefs),
      goal: input.goal,
      plan: input.plan,
      emotion: input.emotion,
      note: input.note,
      stances: input.stances !== undefined ? input.stances : previous?.stances ?? [],
    },
    { chapter: n, source: 'manual', validIds },
  )
  if (!hasEntry(entry)) throw badRequest('这一份角色视界是空的：至少写一条目标、打算、认知或备注。')
  const main = await readTextOr(join(dir, 'chapters', chapterDir(n), 'main.md'), null)
  if (main !== null) entry.basisHash = textHash(main)
  file.chapters[String(n)] = entry
  await writeMindFile(dir, id, file)
  return { ok: true, id, chapter: n, entry }
}

function itemLabel(item) {
  return `${item.text}${item.aboutName ? `（关于${item.aboutName}）` : ''}`
}

/**
 * 给写手/审校的「角色视界」块：只展示出场角色的私有状态 + 不能提前知道的旁人秘密（只列名字，不泄露内容）。
 */
const MIND_INTROS = {
  writer: '（只用于约束角色言行。角色不能使用自己还不知道的秘密、别人的内心或未发生的事；叙述者仍可全知。）',
  planner: '（以下为各角色此刻的私有视界与认知边界。规划章纲时让角色按自己的动机、打算与已知信息行动；不要让他们直接使用尚未得知的秘密，但可以设计事件逼他们面对。）',
  summary: '（以下为各角色此刻的私有视界与认知边界。写摘要时写清谁仍不知道什么、谁改变了目标，供下一批写手防止越界。）',
  facts: '（以下为上一章结束时各角色的私有视界。只把本章相对这些旧知真正新得知、新怀疑、新误信或新变化写进 minds；不要重复旧知。）',
}

function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

/** 按字节裁一段文字，保留可读省略号；不做中段切割。 */
function clipBytes(value, maxBytes) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  if (maxBytes <= 0) return ''
  if (utf8Bytes(text) <= maxBytes) return text
  if (maxBytes <= 3) return ''
  let out = ''
  let used = 0
  for (const char of text) {
    const size = utf8Bytes(char)
    if (used + size > maxBytes - 3) break
    out += char
    used += size
  }
  return out ? `${out}…` : ''
}

/**
 * 把角色私有视界渲染成提示词块。
 *
 * 预算模式（默认给写前背包/规划/摘要用）按“所有角色先都有头、目标和认知边界，
 * 再给核心目标/打算/心绪，最后才用剩余额度塞最新认知与态度”的优先级分配；
 * 绝不沿用旧实现那样整段 `truncateBytes` 从前往后切——那样后排角色会在无声处整块消失。
 * 不传 budgetBytes 时保留全量格式（工具/测试看完整内容）。
 */
export function renderMindBrief(views, { budgetBytes = 0, role = 'writer' } = {}) {
  const list = Array.isArray(views) ? views.filter(view => view && view.id) : []
  if (list.length === 0) return ''
  const intro = MIND_INTROS[role] ?? MIND_INTROS.writer
  const entries = list.map(view => {
    const core = []
    if (view.goal) core.push({ label: '- 此刻目标：', text: view.goal })
    if (view.plan) core.push({ label: '- 眼下打算：', text: view.plan })
    if (view.emotion) core.push({ label: '- 此刻心绪：', text: view.emotion })
    const knowledge = Array.isArray(view.knowledge)
      ? [...view.knowledge].sort((a, b) => Number(a.chapter) - Number(b.chapter))
      : []
    const knowledgeLines = knowledge
      .slice(-8)
      .map(item => `- [${KIND_LABEL[item.kind] ?? item.kind} · ch${pad(item.chapter)}] ${itemLabel(item)}`)
    const stances = Array.isArray(view.stances) ? view.stances : []
    const stanceLine = stances.length > 0
      ? `- 对旁人的态度：${stances.slice(0, 4).map(item => `${item.towardName}（${item.attitude}）`).join('；')}`
      : ''
    const boundaries = Array.isArray(view.secretBoundaries) ? view.secretBoundaries : []
    const unknown = boundaries.filter(item => item.status === 'unaware')
    const suspects = boundaries.filter(item => item.status === 'suspects')
    const boundaryLines = []
    if (unknown.length > 0) boundaryLines.push(`- 绝不可提前说破/当作已知：${unknown.slice(0, 6).map(item => `${item.ownerName}的秘密`).join('、')}`)
    if (suspects.length > 0) boundaryLines.push(`- 正在怀疑：${suspects.slice(0, 4).map(item => `${item.ownerName}的秘密`).join('、')}`)
    return {
      head: `### ${view.name}（${roleLabel(view.importance)} · ${view.id}）${view.freshness === 'stale' ? '（依据正文已改，旧视界待重算）' : view.freshness === 'gap' ? '（缺少部分定稿章的视界，旧目标/认知可能已过期，待补建）' : ''}`,
      core,
      knowledgeLines,
      stanceLine,
      boundaryLines,
    }
  })

  const fullText = [
    intro,
    ...entries.map(entry => {
      const lines = [entry.head, ...entry.core.map(item => item.label + item.text)]
      if (entry.knowledgeLines.length === 0) lines.push('- 私有认知：暂无新增记录（只看人物卡与本章之前的正文）')
      else lines.push(...entry.knowledgeLines)
      if (entry.stanceLine) lines.push(entry.stanceLine)
      lines.push(...entry.boundaryLines)
      return lines.join('\n')
    }),
  ].join('\n\n')
  const limit = Math.round(Number(budgetBytes) || 0)
  if (limit <= 0 || utf8Bytes(fullText) <= limit) return fullText
  if (limit <= utf8Bytes(intro) + entries.length * 24) return clipBytes(fullText, limit)

  const parts = entries.map(() => ({ core: [], extras: [] }))
  const linesOf = index => [
    entries[index].head,
    ...parts[index].core,
    ...entries[index].boundaryLines,
    ...parts[index].extras,
  ]
  const renderAll = () => [intro, ...entries.map((_, index) => linesOf(index).join('\n'))].join('\n\n')
  const fits = () => utf8Bytes(renderAll()) <= limit
  // 进预算前先保证认知边界不因预算被砍；预算极小时才退回普通截断。
  if (!fits()) return clipBytes(fullText, limit)

  // 先分给核心状态；留 ~38% 给最新认知与态度。
  const corePool = Math.floor((limit - utf8Bytes(renderAll())) * 0.62)
  const coreShare = Math.floor(corePool / entries.length)
  for (let index = 0; index < entries.length; index += 1) {
    const base = utf8Bytes(linesOf(index).join('\n'))
    const limitForChunk = base + coreShare
    for (const item of entries[index].core) {
      const before = utf8Bytes(linesOf(index).join('\n'))
      const room = limitForChunk - before - 1 - utf8Bytes(item.label)
      if (room < 6) continue
      const text = clipBytes(item.text, room)
      if (!text) continue
      parts[index].core.push(item.label + text)
      if (!fits()) {
        parts[index].core.pop()
        break
      }
    }
  }

  // 再把剩余额度逐人分给最新认知（新→旧），最后才轮到态度；用不完的额度自动留给后面的角色。
  for (let index = 0; index < entries.length; index += 1) {
    const candidates = [
      ...[...entries[index].knowledgeLines].reverse(),
      ...(entries[index].stanceLine ? [entries[index].stanceLine] : []),
    ]
    for (const raw of candidates) {
      const globalLeft = limit - utf8Bytes(renderAll())
      if (globalLeft <= 0) break
      const fair = Math.floor(globalLeft / Math.max(1, entries.length - index))
      if (fair < 16) break
      const before = utf8Bytes(linesOf(index).join('\n'))
      const room = Math.min(fair, limit - before - 1) - 1
      if (room < 16) break
      if (utf8Bytes(raw) <= room) {
        parts[index].extras.push(raw)
      } else {
        const marker = raw.startsWith('- [') ? raw.indexOf('] ') + 2 : raw.indexOf('：') + 1
        const label = marker > 2 ? raw.slice(0, marker) : ''
        const clipRoom = room - utf8Bytes(label)
        if (label && clipRoom >= 12) parts[index].extras.push(label + clipBytes(raw.slice(marker), clipRoom))
        break
      }
      if (!fits()) {
        parts[index].extras.pop()
        break
      }
    }
  }
  const out = renderAll()
  return utf8Bytes(out) <= limit ? out : clipBytes(out, limit)
}

/* ------------------------------------------------------- 按需角色代理 */

/** 角色代理只看到自己的部分：人物卡（含自己的秘密）、私有时间线、导演给的见闻。 */
export function buildCharacterActPrompt({ card, view, chapter = 0, scene = '', question = '' }) {
  const body = String(card.body ?? '').trim().slice(0, 4000)
  const name = String(card.data?.name || card.id)
  const ownSecret = String(view?.ownSecret?.text ?? secretOfCard(card))
  const ownSecretLine = ownSecret && !body.includes(ownSecret) ? `\n## 你自己的秘密\n\n${ownSecret}` : ''
  const fields = [
    card.data?.role ? `身份：${card.data.role}` : '',
    card.data?.importance ? `重要度：${roleLabel(card.data.importance)}` : '',
    card.data?.status ? `状态：${card.data.status}` : '',
  ].filter(Boolean)
  const lines = []
  if (view?.goal) lines.push(`- 此刻目标：${view.goal}`)
  if (view?.plan) lines.push(`- 眼下打算：${view.plan}`)
  if (view?.emotion) lines.push(`- 此刻心绪：${view.emotion}`)
  for (const item of (view?.knowledge ?? []).slice(-10)) {
    lines.push(`- [${KIND_LABEL[item.kind] ?? item.kind} · ch${pad(item.chapter)}] ${itemLabel(item)}`)
  }
  for (const stance of (view?.stances ?? []).slice(0, 4)) lines.push(`- 对${stance.towardName}的态度：${stance.attitude}`)
  if (lines.length === 0) lines.push('- 还没有私有记录：只按人物卡与此刻见闻反应，不要补写前史。')
  const system = `你是这本小说里的具身角色代理。你不是作者，不是全知叙述者，只扮演「${name}」（${card.id}）。

## 铁律
1. 你只知道自己的人物卡、私有时间线，以及导演在「你此刻的见闻」里给你的事实。
2. 不能使用未给你的秘密、别人的内心、未来大纲或全知真相；不要假装知道。
3. 你可以误解、隐瞒、回避、试探、说不完整的话，但必须符合性格、语言习惯、动机、底线和当前目标。
4. 信息不足时，用符合角色的方式追问、戒备、猜测或沉默，不要补写新设定。
5. 你不决定剧情；只给出这个角色此刻最可能的意图、动作、台词和内心。

只输出 JSON 对象，不要解释、不要代码围栏：
{
  "intent": "此刻最想达成或弄清什么（一句）",
  "action": "会做的具体动作（一句）",
  "speech": "可能说出口的话（没有就空串）",
  "inner": "没说出口的一闪念（一句）",
  "risk": "哪里可能越界或不符合人设（自查一句，没有可空）"
}`
  const user = [
    `## 人物卡：${name}（${card.id}）`,
    fields.join(' · '),
    body || '（人物卡正文为空）',
    ownSecretLine,
    '',
    `## 你的私有时间线（截至第 ${Number(chapter) || 0} 章定稿）`,
    lines.join('\n'),
    '',
    '## 你此刻的见闻（导演给的事实，只代表你在这个场景能感知到的）',
    cleanText(scene, 3000) || '（没有额外见闻）',
    '',
    '## 此刻的问题',
    cleanText(question, 800) || '基于以上见闻，你此刻会怎么想、怎么说、怎么做？',
    '',
    '只输出 JSON 对象。',
  ].join('\n')
  return { system, user }
}

export function normalizeActResult(value) {
  if (!value || typeof value !== 'object') return null
  const result = {
    intent: cleanText(value.intent ?? value.goal ?? value.want, 220),
    action: cleanText(value.action ?? value.do ?? value.behavior, 220),
    speech: cleanText(value.speech ?? value.line ?? value.dialogue, 320),
    inner: cleanText(value.inner ?? value.thought ?? value.subtext, 220),
    risk: cleanText(value.risk ?? value.boundary ?? value.warning, 200),
  }
  return Object.values(result).some(Boolean) ? result : null
}

export async function performCharacterAct({ llm, dir, book = null, id, chapter = 0, throughChapter, scene = '', question = '', target, exec }) {
  const cards = await readBible(dir, { includeBody: true })
  const card = cards.find(item => item.folder === 'characters' && item.id === id)
  if (!card) throw badRequest(`找不到这个人物：${id}`)
  const chapters = Array.isArray(book?.chapters) ? book.chapters : []
  const finalized = chapters.filter(item => item.hasMain).map(item => Number(item.n)).filter(Number.isFinite)
  // throughChapter 是显式截止章（0 表示“截至第 0 章/尚未定稿”）；不能把写第 1 章传进来的 0
  // 当成“省略参数→用最新定稿章”，否则重写第 1 章会看到后面所有章的私有视界。
  const hasThrough = throughChapter !== undefined && throughChapter !== null && Number.isFinite(Number(throughChapter))
  const at = hasThrough
    ? Math.max(0, Math.round(Number(throughChapter)))
    : Number(chapter) > 0
      ? Math.round(Number(chapter))
      : finalized.length > 0
        ? Math.max(...finalized)
        : 0
  const file = await readMindFile(dir, id)
  const view = viewAt(cards, file, id, at)
  const prompt = buildCharacterActPrompt({ card, view, chapter: at, scene, question })
  const { value, raw } = await llm.completeJson({
    system: prompt.system,
    user: prompt.user,
    maxTokens: 2000,
    temperature: 0.55,
    signal: exec?.signal,
    exec,
    label: `character-${mindKey(id) ?? 'role'}`,
    target,
  })
  const result = normalizeActResult(value)
  if (!result) throw new Error('角色代理没有给出可用的反应，再试一次。')
  return {
    character: { id: card.id, name: String(card.data?.name || card.id) },
    chapter: at,
    result,
    model: raw?.provider && raw?.model ? `${raw.provider}/${raw.model}` : String(raw?.model ?? ''),
  }
}

/* ------------------------------------------------------- 旧书回填 / 人工重建 */

/**
 * 整理器（全知编辑）看得到人物卡与已定稿正文，只负责重建各角色的**主观**变化；
 * 它的输出仍按 auto 条目写回，不覆盖作者 hand-fill。
 */
function buildMindRebuildPrompt({ chapter, title, text, cards, views }) {
  const roster = cards
    .map(card => {
      const name = String(card.data?.name || card.id)
      const secret = secretOfCard(card)
      return `- ${card.id} ${name}（${roleLabel(card.data?.importance)}${card.data?.role ? `，${card.data.role}` : ''}${secret ? `；他自己的秘密：${secret}` : ''}）`
    })
    .join('\n')
  const before = (views ?? [])
    .map(view => {
      const bits = [
        view.goal ? `目标：${view.goal}` : '',
        view.plan ? `打算：${view.plan}` : '',
        view.emotion ? `心绪：${view.emotion}` : '',
        ...(view.knowledge ?? []).slice(-6).map(item => `${KIND_LABEL[item.kind] ?? item.kind}：${itemLabel(item)}`),
      ].filter(Boolean)
      return `- ${view.id} ${view.name}：${bits.length > 0 ? bits.join('；') : '（暂无私有记录）'}`
    })
    .join('\n')
  const system = `你是这本长篇小说的角色心智整理器。你拿到人物名册、上一章结束时各角色的私有视界，以及刚定稿的一章正文。

请重建这一章给每个在场/直接受影响角色带来的**主观变化**。你不是在续写，也不改正文。

## 纪律
1. 只写这个角色本人能亲历、亲耳听到、亲眼看到，或在本章内明确推出来的事。叙述者知道但角色没接触的真相，不能写进他的认知。
2. learned：本章新得知的情报；若得知的是某个角色的秘密，在该项写 "about":"那个人物 id"；不确定就不要加 about。
3. suspects：开始怀疑但不确定的事；misbeliefs：明确形成的错误认知（也可写 "about"）；没有就空数组。
4. goal：此刻具体想要什么；plan：接下来打算怎么做；emotion：此刻心绪；note：20–60 字写这一章在他心里留下的变化。
5. 只列本章真的有变化的角色，最多 6 人；没变化的人不要写。
6. 输出只允许 JSON 对象，格式：
{"minds":[{"who":"char.xxx","learned":[{"text":"……","about":"char.yyy"}],"suspects":["……"],"misbeliefs":["……"],"goal":"……","plan":"……","emotion":"……","note":"……"}]}

## 人物名册
${roster || '（还没有人物卡）'}`
  const user = [
    `## 上一章结束时的私有视界（第 ${Math.max(0, Number(chapter) - 1)} 章）`,
    before || '（暂无）',
    '',
    `## 刚定稿的第 ${chapter} 章${title ? ` · ${title}` : ''} 正文`,
    String(text ?? '').slice(0, 12000),
    '',
    '只输出这一章的 minds JSON 对象。',
  ].join('\n')
  return { system, user }
}

/**
 * 把已定稿的章逐章整理成角色私有时间线。只用于旧书补建或作者主动重建；
 * 新书正常写作不需要它——定稿时的事实回写已经顺手产出 minds。
 */
export async function rebuildMindsFromFinalized({ llm, dir, book = null, from = 1, to = null, exec, onStep, target }) {
  const chapters = Array.isArray(book?.chapters) ? book.chapters.filter(item => item.hasMain) : []
  const fromN = Math.max(1, Math.round(Number(from) || 1))
  const toN = Number(to) > 0 ? Math.round(Number(to)) : Infinity
  const list = chapters.filter(item => item.n >= fromN && item.n <= toN).sort((a, b) => a.n - b.n)
  let updated = 0
  let processed = 0
  for (const chapter of list) {
    exec?.signal?.throwIfAborted?.()
    const cards = await readBible(dir, { includeBody: true })
    const allIds = cards.filter(card => card.folder === 'characters').map(card => card.id)
    const before = await loadMindBrief(dir, cards, { throughChapter: Math.max(0, chapter.n - 1), presentIds: allIds })
    const prompt = buildMindRebuildPrompt({ chapter: chapter.n, title: chapter.title, text: chapter.mainText ?? '', cards, views: before })
    const { value } = await llm.completeJson({
      system: prompt.system,
      user: prompt.user,
      maxTokens: 3200,
      temperature: 0.25,
      signal: exec?.signal,
      exec,
      label: `minds-ch${pad(chapter.n)}`,
      target,
    })
    const changed = await applyMindObservations(dir, chapter.n, value, { cards })
    await markMindCoverage(dir, chapter.n, 'covered').catch(() => {})
    updated += changed.length
    processed += 1
    try {
      onStep?.({ step: 'minds', chapter: chapter.n, updated: changed.length, done: true })
    } catch {
      // 观察者异常不影响回填
    }
  }
  return { chapters: processed, updated, from: fromN, to: Number.isFinite(toN) ? toN : chapters.reduce((max, item) => Math.max(max, item.n), 0) }
}

/**
 * 体检用：只读扫描私有账本，找孤立文件（人物卡已删/改名）与“已有角色在记录，
 * 但重要角色还没有任何私有记录”的缺口。没有私有账本文件时不产生任何告警。
 */
export async function collectMindHealth(dir, cards = []) {
  const chars = characterCards(cards)
  const entries = await listDir(join(dir, MINDS_DIR)).catch(() => [])
  const files = entries.filter(entry => entry.isFile() && entry.name.endsWith('.json'))
  const byId = new Set(chars.map(card => card.id))
  const saved = new Set()
  const orphans = []
  for (const file of files) {
    const id = `char.${basename(file.name, '.json')}`
    if (byId.has(id)) {
      const mind = await readMindFile(dir, id)
      if (Object.keys(mind.chapters).length > 0) saved.add(id)
    } else {
      orphans.push(id)
    }
  }
  const findings = []
  for (const id of orphans.slice(0, 8)) {
    findings.push({
      code: 'MIND_ORPHAN',
      severity: 'warn',
      scope: 'book',
      message: `角色私有账本里还有 ${id} 的记录，但人物卡已经不在`,
      hint: `不影响写作；需要的话备份后删掉 ledger/character-minds/${id.slice(5)}.json`,
    })
  }
  const coverage = await readMindCoverage(dir)
  const uncovered = Object.entries(coverage.chapters)
    .filter(([, item]) => item && (item.status === 'gap' || item.status === 'pending'))
    .map(([key, item]) => ({ chapter: Number(key), status: item.status, reason: item.reason || '' }))
    .sort((a, b) => a.chapter - b.chapter)
  if (uncovered.length > 0) {
    const list = uncovered.map(item => `ch${pad(item.chapter)}${item.status === 'pending' ? '（待确认/待补）' : '（未整理）'}`).join('、')
    findings.push({
      code: 'MIND_GAP',
      severity: 'warn',
      scope: 'book',
      message: `角色视界有未覆盖的定稿章：${list}`,
      hint: '上下文会标出“缺少部分定稿章的视界”；可在「蓝图 · 角色视界」从指定章补建/重建，或重新定稿并保持角色视界开关开启',
    })
  }
  if (saved.size > 0) {
    const missing = chars.filter(card => ['protagonist', 'antagonist', 'major'].includes(String(card.data?.importance ?? '')) && !saved.has(card.id))
    if (missing.length > 0) {
      findings.push({
        code: 'MIND_EMPTY',
        severity: 'info',
        scope: 'book',
        message: `重要角色还没有私有视界记录：${missing.slice(0, 6).map(card => String(card.data?.name || card.id)).join('、')}${missing.length > 6 ? ` 等 ${missing.length} 人` : ''}`,
        hint: '可在「蓝图 · 角色视界」点「从已定稿章整理」补建（每章一次模型整理）；不补也不影响写作',
      })
    }
    const stale = []
    const mainCache = new Map()
    for (const id of saved) {
      const mind = await readMindFile(dir, id)
      const reasons = await mindStaleReasons(dir, Object.values(mind.chapters ?? {}), mainCache)
      if (reasons.length > 0) {
        const name = chars.find(card => card.id === id)?.data?.name ?? id
        stale.push(`${name}（${reasons[0].split('，')[0]}）`)
      }
    }
    if (stale.length > 0) {
      findings.push({
        code: 'MIND_STALE',
        severity: 'warn',
        scope: 'book',
        message: `角色视界的依据正文改过，还未重算：${stale.slice(0, 6).join('、')}${stale.length > 6 ? ` 等 ${stale.length} 人` : ''}`,
        hint: '上下文会明确标出「旧视界待重算」；可在「蓝图 · 角色视界」按章回填，或等下一次定稿回写覆盖该章自动条目',
      })
    }
  }
  return findings
}

export const MIND_LABELS = { KIND_LABEL, STATUS_LABEL }
