/**
 * 墨阁 · 小说工坊 —— 世界设定库。
 *
 * 十类设定卡的字段约定、读写、三轮生成，以及由地点卡生成地图。
 *
 * 卡片文件 = frontmatter（结构化字段，英文键）+ 正文（「## 小节」形式的描述）。
 * 结构化字段让面板能做表单、让地图能算邻接、让检查能判断「人在哪」；
 * 描述性的东西留在正文里给写手读。
 *
 * 带附加信息的列表项用竖线分隔成一行字符串（frontmatter 只支持扁平数组）：
 *   adjacent:        ["loc.north|山口|步行五日"]      邻接板块 | 通路 | 路程
 *   relations:       ["fac.qi|敌对|边境争端"]         对方势力 | 关系 | 原因
 *   control_history: ["12|fac.qi"]                    从第几章起 | 归属势力
 */
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { BIBLE_KINDS, cardPath, collectBook, readBible, targetChapters } from './book.js'
import { narrativeCapacity } from './length-policy.js'
import { buildMap, renderMapSvg, seedFrom, shortenRoute, shortestRoute, FACTION_COLORS } from './map.js'
import {
  DIRECTIONS,
  TERRAINS,
  worldCoreSystem,
  worldCoreUser,
  worldExtraSystem,
  worldExtraUser,
  worldLinksSystem,
  worldLinksUser,
} from './prompts-world.js'
import { exists, listDir, pad, parseFrontmatter, readTextOr, stringifyFrontmatter, writeTextAtomic } from './util.js'
import { listPending, resolvePending } from './pending.js'
import { rotateWorldEpoch } from './world-epoch.js'

/* ------------------------------------------------------------ 字段约定 */

/**
 * fields   进 frontmatter 的结构化字段（顺序即表单顺序）
 * lists    其中哪些是列表
 * numbers  其中哪些是数字
 * refs     其中哪些指向别的卡：{ 字段: 目标卡的目录 }
 * sections 正文里的固定小节（顺序即显示顺序）
 */
export const CARD_SCHEMAS = {
  characters: {
    label: '人物',
    fields: ['name', 'aliases', 'importance', 'age', 'role', 'faction', 'status', 'location', 'holds'],
    lists: ['aliases', 'holds'],
    refs: { faction: 'factions', location: 'locations', holds: 'items' },
    sections: ['外貌', '性格', '语言习惯', '动机', '秘密', '底线', '成长弧线', '言行史'],
  },
  factions: {
    label: '势力',
    fields: ['name', 'aliases', 'type', 'leader', 'seat', 'relations', 'color'],
    lists: ['aliases', 'relations'],
    refs: { seat: 'locations' },
    sections: ['组织方式', '目标', '实力', '内部矛盾'],
  },
  locations: {
    label: '地点',
    fields: ['name', 'aliases', 'type', 'parent', 'faction', 'terrain', 'size', 'direction', 'capital_of', 'adjacent', 'control_history'],
    lists: ['aliases', 'adjacent', 'control_history'],
    refs: { parent: 'locations', faction: 'factions', capital_of: 'factions' },
    sections: ['描述'],
  },
  items: {
    label: '物品',
    // state = 这东西现在什么样（「两半已合」「缺齿在东」）。物证小说里最要命的就是它：
    // 没有这个字段，写手只能凭记忆，读者会看见虎符拼了两次。
    // 真伪物证（真碑/假碑、原件/仿件）额外用 truth_group + truth_value 登记：
    // 同一 truth_group 同时只能有一个有效真品；被替代的旧真品标 truth_status=retired。
    fields: ['name', 'aliases', 'type', 'owner', 'location', 'state', 'truth_group', 'truth_value', 'truth_status'],
    lists: ['aliases'],
    refs: { owner: 'characters', location: 'locations' },
    sections: ['来历', '外观', '作用', '代价'],
  },
  power: { label: '力量体系', fields: ['name', 'type'], sections: ['等级', '获取方式', '代价', '上限'] },
  worldview: { label: '世界观', fields: ['name', 'type', 'scope'], sections: ['规则', '违反的后果'] },
  timeline: { label: '时间线', fields: ['name', 'story_date'], sections: ['事件'] },
  relationships: {
    label: '关系',
    fields: ['name', 'subject', 'object', 'kind', 'temperature'],
    refs: { subject: 'characters', object: 'characters' },
    sections: ['描述'],
  },
  foreshadowings: {
    label: '伏笔',
    fields: ['name', 'plant_chapter', 'plan_resolve_chapter', 'status'],
    numbers: ['plant_chapter', 'plan_resolve_chapter'],
    sections: ['描述'],
  },
  plotlines: {
    label: '情节线',
    fields: ['name', 'kind', 'span', 'max_gap_chapters'],
    numbers: ['max_gap_chapters'],
    sections: ['描述'],
  },
}

const FIELD_LABELS = {
  name: '名字',
  aliases: '别名',
  importance: '重要度',
  age: '年龄',
  role: '身份',
  faction: '所属势力',
  status: '状态',
  location: '所在地',
  holds: '持有物品',
  type: '类型',
  leader: '领袖',
  seat: '驻地',
  relations: '对外关系',
  color: '地图颜色',
  parent: '所在板块',
  terrain: '地形',
  size: '大小',
  direction: '方位',
  capital_of: '是谁的都城/总部',
  adjacent: '相邻板块',
  control_history: '归属变更',
  owner: '持有者',
  state: '现状',
  truth_group: '真伪组',
  truth_value: '真伪值',
  truth_status: '真伪状态',
  scope: '适用范围',
  story_date: '故事内时间',
  subject: '甲方',
  object: '乙方',
  kind: '类别',
  temperature: '关系温度',
  plant_chapter: '埋设章',
  plan_resolve_chapter: '计划回收章',
  span: '跨度',
  max_gap_chapters: '最多隔几章',
}

export function fieldLabel(field) {
  return FIELD_LABELS[field] ?? field
}

/* ------------------------------------------------------------ 文本工具 */

function line(value, max = 300) {
  return String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, max)
}

function paragraph(value, max = 1600) {
  return String(value ?? '')
    .replace(/\r\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
    .slice(0, max)
}

function list(value, max = 120) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' && value.trim().length > 0 ? value.split(/[,，、;；\n]+/u) : []
  return [...new Set(raw.map(item => line(item, max)).filter(item => item.length > 0 && item !== '—' && item !== '无'))]
}

const isAsciiKey = key => /^[A-Za-z_][\w.-]*$/u.test(key)

/** 正文 ↔ 小节。小节之前的文字算引言，原样保留。 */
export function parseSections(body) {
  const text = String(body ?? '').replace(/\r\n/gu, '\n')
  const parts = text.split(/\n(?=##\s)/u)
  let intro = ''
  const sections = []
  for (const part of parts) {
    const match = /^##\s+([^\n]+)\n?([\s\S]*)$/u.exec(part.replace(/^\n+/u, ''))
    if (!match) {
      intro += part
      continue
    }
    sections.push({ title: match[1].trim(), text: match[2].trim() })
  }
  return { intro: intro.trim(), sections }
}

export function renderSections({ intro = '', sections = [] }) {
  const parts = []
  if (intro.trim().length > 0) parts.push(intro.trim(), '')
  for (const section of sections) {
    parts.push(`## ${section.title}`, '', section.text.trim().length > 0 ? section.text.trim() : '（待补）', '')
  }
  return `\n${parts.join('\n')}`
}

/** 列表项里用竖线带的附加信息。 */
export function splitRef(value) {
  return String(value ?? '')
    .split('|')
    .map(part => part.trim())
}

const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

function chineseToNumber(text) {
  const match = /[零一二两三四五六七八九十百]+/u.exec(text)
  if (!match) return null
  let total = 0
  let current = 0
  for (const char of match[0]) {
    if (char === '百') {
      total += (current || 1) * 100
      current = 0
    } else if (char === '十') {
      total += (current || 1) * 10
      current = 0
    } else {
      current = CN_DIGIT[char] ?? 0
    }
  }
  return total + current
}

/** 把「步行五日」「乘船半月」「地铁二十分钟」换算成天数（给最短路线用）；看不懂算 1 天。 */
export function parseDays(text) {
  const value = String(text ?? '')
  if (value.trim().length === 0) return 1
  const arabic = /\d+(?:\.\d+)?/u.exec(value)
  let amount = arabic ? Number(arabic[0]) : chineseToNumber(value)
  const half = /半/u.test(value)
  if (amount === null || !Number.isFinite(amount) || amount === 0) amount = half ? 0.5 : 1
  else if (half && /[个]?半/u.test(value) && !/半[日天月年]/u.test(value)) amount += 0.5
  if (/年/u.test(value)) return amount * 360
  if (/月/u.test(value)) return amount * 30
  if (/旬/u.test(value)) return amount * 10
  if (/周|星期|礼拜/u.test(value)) return amount * 7
  if (/日|天|宿|昼夜/u.test(value)) return amount
  if (/时辰/u.test(value)) return amount / 12
  if (/小时|钟头/u.test(value)) return amount / 24
  if (/刻/u.test(value)) return amount / 96
  if (/分钟|分/u.test(value)) return amount / 1440
  return 1
}

export function adjacencyOf(card) {
  return list(card?.data?.adjacent, 200)
    .map(item => {
      const [to, via = '', travel = ''] = splitRef(item)
      return { to, via, travel, days: parseDays(travel) }
    })
    .filter(item => item.to.length > 0)
}

export function relationsOf(card) {
  return list(card?.data?.relations, 240)
    .map(item => {
      const [to, kind = '', reason = ''] = splitRef(item)
      return { to, kind, reason }
    })
    .filter(item => item.to.length > 0)
}

/** 板块归属的变更记录，按章号升序。 */
export function controlHistoryOf(card) {
  return list(card?.data?.control_history, 120)
    .map(item => {
      const [chapter, faction = ''] = splitRef(item)
      return { chapter: Number(chapter), faction }
    })
    .filter(item => Number.isFinite(item.chapter) && item.chapter > 0)
    .sort((a, b) => a.chapter - b.chapter)
}

/** 第 chapter 章时这块板块归谁（chapter 省略 = 现在）。 */
export function ownerAt(card, chapter) {
  // faction 字段记录的是「现在」；回放更早的章节时，从开局归属（faction_initial）沿变更记录往后推。
  const current = String(card?.data?.faction ?? '')
  const limit = Number(chapter)
  if (!(limit > 0)) return current
  const history = controlHistoryOf(card)
  if (history.length === 0) return current
  let value = String(card?.data?.faction_initial ?? '')
  for (const entry of history) {
    if (entry.chapter <= limit) value = entry.faction
  }
  return value
}

/* ------------------------------------------------------------ id 登记 */

function slug(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
}

/** 给模型返回的 id 排重、补前缀，并记住「原始写法 / 名字 → 最终 id」，供后面解析引用。 */
export class IdRegistry {
  constructor(existingIds = []) {
    this.ids = new Set(existingIds)
    this.alias = new Map()
  }

  remember(card) {
    this.ids.add(card.id)
    this.alias.set(card.id.toLowerCase(), card.id)
    const name = line(card.data?.name ?? card.name)
    if (name.length > 0 && !this.alias.has(name)) this.alias.set(name, card.id)
  }

  claim(prefix, rawId, name) {
    const raw = String(rawId ?? '').trim()
    const tail = slug(raw.replace(/^[a-z]+\./iu, '')) || slug(name) || 'n'
    let id = `${prefix}${tail}`
    let counter = 2
    while (this.ids.has(id)) {
      id = `${prefix}${tail}-${counter}`
      counter += 1
    }
    this.ids.add(id)
    this.alias.set(id.toLowerCase(), id)
    if (raw.length > 0) this.alias.set(raw.toLowerCase(), id)
    const cleanName = line(name)
    if (cleanName.length > 0 && !this.alias.has(cleanName)) this.alias.set(cleanName, id)
    return id
  }

  /** 把模型写的引用（id / 走样的 id / 名字）解析成真实存在的 id；解析不了返回空串。 */
  resolve(ref, prefix) {
    const text = line(ref)
    if (text.length === 0) return ''
    const hit = this.alias.get(text.toLowerCase()) ?? this.alias.get(text)
    if (hit && (!prefix || hit.startsWith(prefix))) return hit
    return ''
  }
}

/* ------------------------------------------------------------ 卡片读写 */

/**
 * 写一张卡。raw 里英文键进 frontmatter（只收约定字段），中文键进正文小节。
 * 已存在同 id 的卡：overwrite=false 时跳过；true 时合并（保留工具回填的字段与没提到的小节）。
 */
export async function upsertCard(dir, folder, raw, { overwrite = false } = {}) {
  const schema = CARD_SCHEMAS[folder]
  const spec = BIBLE_KINDS[folder]
  if (!schema || !spec) throw new Error(`未知的设定卡类型：${folder}`)
  const id = String(raw.id ?? '')
  if (!id.startsWith(spec.idPrefix)) throw new Error(`卡片 id 必须以 ${spec.idPrefix} 开头：${id}`)
  const path = cardPath(dir, folder, id)
  const existingText = await readTextOr(path, null)
  if (existingText !== null && !overwrite) return { id, path, skipped: true }

  const existing = existingText === null ? { data: {}, body: '' } : parseFrontmatter(existingText)
  const data = { ...existing.data, id }
  for (const field of schema.fields) {
    if (raw[field] === undefined) continue
    if (schema.lists?.includes(field)) data[field] = list(raw[field], 240)
    else if (schema.numbers?.includes(field)) {
      const number = Number(raw[field])
      if (Number.isFinite(number)) data[field] = Math.round(number)
    } else data[field] = line(raw[field], 200)
  }
  if (data.name === undefined || String(data.name).length === 0) {
    // 没给名字时先留空：正文里当然不会出现 "qin-jiu" 这种 slug，
    // 拿它当名字会让「章纲点了名、正文没出现」的判定永远误报。
    data.name = ''
  }
  // 工具回填 / 内部使用的字段原样通过
  for (const passthrough of ['review', 'faction_initial', 'appears_in', 'resolve_chapter_actual']) {
    if (raw[passthrough] !== undefined) data[passthrough] = raw[passthrough]
  }

  const parsed = parseSections(existing.body)
  const byTitle = new Map(parsed.sections.map(section => [section.title, section]))
  for (const [key, value] of Object.entries(raw)) {
    if (isAsciiKey(key)) continue
    const text = paragraph(value)
    if (text.length === 0) continue
    byTitle.set(key, { title: key, text })
  }
  const ordered = []
  for (const title of schema.sections) {
    if (byTitle.has(title)) {
      ordered.push(byTitle.get(title))
      byTitle.delete(title)
    } else if (title === '言行史') {
      ordered.push({ title, text: '（定稿后逐章回写。）' })
    }
  }
  for (const section of byTitle.values()) ordered.push(section)

  await writeTextAtomic(path, stringifyFrontmatter(data, renderSections({ intro: parsed.intro, sections: ordered })))
  return { id, path, skipped: false }
}

/** 给面板看的卡片：字段按约定顺序展开，正文拆成小节。 */
export function cardView(card) {
  const schema = CARD_SCHEMAS[card.folder] ?? { fields: ['name'], sections: [] }
  const fields = {}
  for (const field of schema.fields) {
    const value = card.data[field]
    if (schema.lists?.includes(field)) fields[field] = list(value, 240)
    else fields[field] = value === undefined || value === null ? '' : String(value)
  }
  const { intro, sections } = parseSections(card.body)
  return {
    id: card.id,
    folder: card.folder,
    kind: card.kind,
    name: String(card.data.name ?? card.id),
    pending: String(card.data.review ?? '') === 'pending',
    fields,
    intro,
    sections,
    appearsIn: Array.isArray(card.data.appears_in) ? card.data.appears_in : [],
  }
}

export function schemaView() {
  const out = {}
  for (const [folder, schema] of Object.entries(CARD_SCHEMAS)) {
    out[folder] = {
      label: schema.label,
      prefix: BIBLE_KINDS[folder].idPrefix,
      fields: schema.fields.map(field => ({
        key: field,
        label: fieldLabel(field),
        list: Boolean(schema.lists?.includes(field)),
        number: Boolean(schema.numbers?.includes(field)),
        ref: schema.refs?.[field] ?? null,
      })),
      sections: schema.sections,
    }
  }
  return out
}

const CHOICES = {
  importance: ['protagonist', 'antagonist', 'major', 'supporting'],
  size: ['small', 'medium', 'large'],
  terrain: TERRAINS,
  direction: DIRECTIONS,
}

export function fieldChoices(folder, field) {
  if (folder === 'locations' && field === 'type') return ['region', 'city', 'site']
  if (folder === 'plotlines' && field === 'kind') return ['main', 'sub']
  if (folder === 'characters' && field === 'importance') return CHOICES.importance
  if (folder === 'locations' && CHOICES[field]) return CHOICES[field]
  return null
}

/* ------------------------------------------------------------ 规模 */

/** 按篇幅和题材决定世界做多大、要不要力量体系、地图用哪种比例尺。 */
export function worldPlan(meta) {
  const chapters = targetChapters(meta)
  const genre = `${meta.genre ?? ''} ${meta.style ?? ''}`
  const speculative = /玄幻|奇幻|仙侠|修真|修仙|武侠|科幻|魔法|异世界|末日|末世|星际|赛博|克苏鲁|灵异|超能|异能|神话|架空|西幻|蒸汽|废土/u.test(genre)
  const worldScale = speculative || /历史|战争|权谋|宫廷|三国|王朝|航海|冒险|史诗|江湖|谍战/u.test(genre)
  const tier = chapters <= 12 ? 0 : chapters <= 80 ? 1 : 2
  const pick = (...values) => values[tier]
  // 0.58：短书不能按常规档一口气生成 2–3 个伏笔却只有 1–2 个回收槽位（0.56 真实小样 2章×1200字
  // 生成 3 个到期伏笔，常规总容量只有 2，规划器只能靠容量不足例外把它们挤进短章）。
  // 世界生成时就按「总章数 × 单章回收容量」收住层 0 的伏笔数量。
  const perChapterResolves = narrativeCapacity(meta.chapter_words).resolves
  const totalResolveSlots = Math.max(1, chapters * perChapterResolves)
  const foreshadowingRange = (() => {
    if (tier !== 0) return pick('2–3', '4–6', '6–9')
    const high = Math.min(3, totalResolveSlots)
    const low = Math.min(2, high)
    return low >= high ? String(high) : `${low}–${high}`
  })()
  return {
    chapters,
    speculative,
    scale: worldScale ? 'world' : 'city',
    core: { characters: pick('3–4', '5–7', '7–9'), factions: pick('2', '3–4', '4–6'), regions: pick('3–4', '5–7', '7–10'), sites: pick('3–5', '6–9', '9–14') },
    extra: { worldview: pick('1', '2', '2–3'), power: speculative ? pick('1', '1', '1–2') : '0', items: pick('1–2', '2–4', '4–6'), timeline: pick('2', '3–4', '4–6') },
    links: { relationships: pick('2–3', '4–6', '6–9'), sublines: pick('1', '2', '2–3'), foreshadowings: foreshadowingRange },
    tokens: { core: pick(5200, 7200, 9200), extra: pick(2800, 3800, 4800), links: pick(3400, 4600, 5800) },
  }
}

/**
 * 0.59：短书伏笔数量的确定性上限（不只靠 worldPlan 的提示数量）。
 * 只对层0（全书≤12章）生效：最多保留 chapters × 单章回收容量 条，多余的不落卡并报告 dropped 供警告。
 * 保持模型生成顺序；plant_chapter/plan_resolve_chapter 不在这里改写，回收分散仍由提示与规划容量门处理。
 */
export function fitForeshadowBudget(items, { chapters = 0, chapterWords = 0 } = {}) {
  const list = Array.isArray(items) ? items : []
  const totalChapters = Number(chapters) || 0
  if (totalChapters <= 0 || totalChapters > 12) return { items: list, dropped: [], limit: list.length }
  const limit = Math.max(1, totalChapters * narrativeCapacity(chapterWords).resolves)
  if (list.length <= limit) return { items: list, dropped: [], limit: list.length }
  return { items: list.slice(0, limit), dropped: list.slice(limit), limit }
}

/* ------------------------------------------------------------ 归一化 */

function normalizeTerrain(value, scale) {
  const text = line(value, 20)
  if (TERRAINS.includes(text)) return text
  const rules = [
    [/海|洋|湾|峡/u, '海域'],
    [/湖|河|江|水|泽国/u, '水域'],
    [/山|岭|峰|崖/u, '山地'],
    [/林|森/u, '森林'],
    [/漠|沙|戈壁/u, '荒漠'],
    [/沼|泽|湿地/u, '沼泽'],
    [/雪|冰|寒/u, '雪原'],
    [/草/u, '草原'],
    [/丘/u, '丘陵'],
    [/城|市|街|镇|区/u, '城区'],
    [/郊|村|田|野|园/u, '郊野'],
  ]
  for (const [pattern, terrain] of rules) if (pattern.test(text)) return terrain
  return scale === 'city' ? '城区' : '平原'
}

function normalizeDirection(value) {
  const text = line(value, 12)
  if (DIRECTIONS.includes(text)) return text
  const compact = text.replace(/[部方面侧边]/gu, '')
  if (DIRECTIONS.includes(compact)) return compact
  if (/中|央|腹/u.test(text)) return '中'
  return ''
}

const SIZES = ['small', 'medium', 'large']
const IMPORTANCE = ['protagonist', 'antagonist', 'major', 'supporting']

function sectionsOf(raw) {
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (isAsciiKey(key)) continue
    const text = paragraph(value)
    if (text.length > 0) out[key] = text
  }
  return out
}

const arrayOf = (value, key) => (Array.isArray(value?.[key]) ? value[key].filter(item => item && typeof item === 'object') : [])

/** 第一轮：人物、势力、板块、据点。修好互相的指向，保证后面的图和检查都能用。 */
export function normalizeCoreWorld(value, { registry, scale }) {
  const factions = arrayOf(value, 'factions')
    .map(raw => ({ raw, name: line(raw.name, 40) }))
    .filter(item => item.name.length > 0)
    .map((item, index) => ({
      id: registry.claim('fac.', item.raw.id, item.name),
      name: item.name,
      type: line(item.raw.type, 20) || '组织',
      leader: line(item.raw.leader, 40),
      color: FACTION_COLORS[index % FACTION_COLORS.length],
      ...sectionsOf(item.raw),
    }))

  let regions = arrayOf(value, 'regions')
    .map(raw => ({ raw, name: line(raw.name, 40) }))
    .filter(item => item.name.length > 0)
    .map(item => ({
      id: registry.claim('loc.', item.raw.id, item.name),
      name: item.name,
      type: 'region',
      terrain: normalizeTerrain(item.raw.terrain, scale),
      size: SIZES.includes(item.raw.size) ? item.raw.size : 'medium',
      factionRef: item.raw.faction,
      direction: normalizeDirection(item.raw.direction),
      ...sectionsOf(item.raw),
    }))

  const rawSites = arrayOf(value, 'sites')
    .map(raw => ({ raw, name: line(raw.name, 40) }))
    .filter(item => item.name.length > 0)

  // 模型没给板块但给了据点：补一块「故事发生地」把据点都装进去，地图至少有一块。
  if (regions.length === 0) {
    regions = [
      {
        id: registry.claim('loc.', 'loc.main-region', scale === 'city' ? '城区' : '故事发生地'),
        name: scale === 'city' ? '城区' : '故事发生地',
        type: 'region',
        terrain: scale === 'city' ? '城区' : '平原',
        size: 'large',
        factionRef: '',
        direction: '中',
      },
    ]
  }

  for (const region of regions) {
    region.faction = registry.resolve(region.factionRef, 'fac.')
    delete region.factionRef
  }

  const regionIds = new Set(regions.map(region => region.id))
  const sites = rawSites.map(item => {
    const id = registry.claim('loc.', item.raw.id, item.name)
    const parent = registry.resolve(item.raw.parent, 'loc.')
    return {
      id,
      name: item.name,
      type: item.raw.type === 'city' ? 'city' : 'site',
      parent: regionIds.has(parent) ? parent : regions[0].id,
      capital_of: registry.resolve(item.raw.capital_of, 'fac.'),
      ...sectionsOf(item.raw),
    }
  })

  // 势力的驻地 = 标了 capital_of 的据点；一个势力只认第一个。
  const seatOf = new Map()
  for (const site of sites) {
    if (!site.capital_of) continue
    if (seatOf.has(site.capital_of)) site.capital_of = ''
    else seatOf.set(site.capital_of, site.id)
  }
  for (const faction of factions) faction.seat = seatOf.get(faction.id) ?? ''

  const locationIds = new Set([...regionIds, ...sites.map(site => site.id)])
  const characters = arrayOf(value, 'characters')
    .map(raw => ({ raw, name: line(raw.name, 40) }))
    .filter(item => item.name.length > 0)
    .map(item => {
      const location = registry.resolve(item.raw.location, 'loc.')
      return {
        id: registry.claim('char.', item.raw.id, item.name),
        name: item.name,
        aliases: list(item.raw.aliases, 40),
        importance: IMPORTANCE.includes(item.raw.importance) ? item.raw.importance : 'supporting',
        age: line(item.raw.age, 20),
        role: line(item.raw.role, 60),
        faction: registry.resolve(item.raw.faction, 'fac.'),
        status: '在世',
        location: locationIds.has(location) ? location : '',
        holds: [],
        ...sectionsOf(item.raw),
      }
    })
  if (characters.length > 0 && !characters.some(character => character.importance === 'protagonist')) {
    characters[0].importance = 'protagonist'
  }
  return { factions, regions, sites, characters }
}

export function normalizeExtraWorld(value, { registry, speculative }) {
  const worldview = arrayOf(value, 'worldview')
    .filter(raw => line(raw.name).length > 0)
    .map(raw => ({ id: registry.claim('world.', raw.id, raw.name), name: line(raw.name, 40), type: 'world', scope: line(raw.scope, 80) || '本书通用', ...sectionsOf(raw) }))
  const power = speculative
    ? arrayOf(value, 'power')
        .filter(raw => line(raw.name).length > 0)
        .map(raw => ({ id: registry.claim('power.', raw.id, raw.name), name: line(raw.name, 40), type: 'power', ...sectionsOf(raw) }))
    : []
  const items = arrayOf(value, 'items')
    .filter(raw => line(raw.name).length > 0)
    .map(raw => ({
      id: registry.claim('item.', raw.id, raw.name),
      name: line(raw.name, 40),
      type: line(raw.type, 20) || '器物',
      owner: registry.resolve(raw.owner, 'char.'),
      location: registry.resolve(raw.location, 'loc.'),
      ...sectionsOf(raw),
    }))
  const timeline = arrayOf(value, 'timeline')
    .filter(raw => line(raw.name).length > 0)
    .map(raw => ({ id: registry.claim('tl.', raw.id, raw.name), name: line(raw.name, 40), story_date: line(raw.story_date, 60), ...sectionsOf(raw) }))
  return { worldview, power, items, timeline }
}

export function normalizeLinks(value, { registry, regionIds, chapters }) {
  const adjacent = []
  const seen = new Set()
  for (const raw of arrayOf(value, 'adjacent')) {
    const a = registry.resolve(raw.a, 'loc.')
    const b = registry.resolve(raw.b, 'loc.')
    if (!regionIds.has(a) || !regionIds.has(b) || a === b) continue
    const key = a < b ? `${a}|${b}` : `${b}|${a}`
    if (seen.has(key)) continue
    seen.add(key)
    // 竖线是分隔符，内容里不能再有；路程写成一句长话就截成最要紧的那一截（「骑马两日」）
    adjacent.push({
      a,
      b,
      via: shortenRoute(line(raw.via, 24)),
      travel: shortenRoute(line(raw.travel, 24)),
    })
  }
  const factionRelations = []
  const seenFactions = new Set()
  for (const raw of arrayOf(value, 'faction_relations')) {
    const a = registry.resolve(raw.a, 'fac.')
    const b = registry.resolve(raw.b, 'fac.')
    if (!a || !b || a === b) continue
    const key = a < b ? `${a}|${b}` : `${b}|${a}`
    if (seenFactions.has(key)) continue
    seenFactions.add(key)
    factionRelations.push({ a, b, kind: line(raw.kind, 12).replace(/\|/gu, '／') || '中立', reason: line(raw.reason, 120).replace(/\|/gu, '／') })
  }
  const relationships = arrayOf(value, 'relationships')
    .map(raw => ({ raw, subject: registry.resolve(raw.subject, 'char.'), object: registry.resolve(raw.object, 'char.') }))
    .filter(item => item.subject && item.object && item.subject !== item.object)
    .map(item => ({
      id: registry.claim('rel.', item.raw.id, `${item.subject.slice(5)}-${item.object.slice(5)}`),
      name: line(item.raw.name, 40) || line(item.raw.kind, 40) || '关系',
      subject: item.subject,
      object: item.object,
      kind: line(item.raw.kind, 40),
      temperature: line(item.raw.temperature, 12),
      ...sectionsOf(item.raw),
    }))
  const plotlines = arrayOf(value, 'plotlines')
    .filter(raw => line(raw.name).length > 0)
    .map(raw => ({
      id: registry.claim('plot.', raw.id, raw.name),
      name: line(raw.name, 40),
      kind: raw.kind === 'main' ? 'main' : 'sub',
      span: line(raw.span, 24) || `ch001-ch${pad(chapters)}`,
      max_gap_chapters: clampNumber(raw.max_gap_chapters, 2, Math.max(3, chapters), Math.min(15, Math.max(3, Math.round(chapters / 4)))),
      ...sectionsOf(raw),
    }))
  if (plotlines.length > 0 && !plotlines.some(item => item.kind === 'main')) plotlines[0].kind = 'main'
  const foreshadowings = arrayOf(value, 'foreshadowings')
    .filter(raw => line(raw.name).length > 0)
    .map(raw => {
      const plant = clampNumber(raw.plant_chapter, 1, chapters, 1)
      // 回收章号不许超过全书：超出的伏笔永远收不回来，会一直挂在体检里。
      const resolve = clampNumber(raw.plan_resolve_chapter, Math.min(chapters, plant + 1), chapters, chapters)
      return { id: registry.claim('fs.', raw.id, raw.name), name: line(raw.name, 40), plant_chapter: plant, plan_resolve_chapter: resolve, status: '待埋', ...sectionsOf(raw) }
    })
  return { adjacent, factionRelations, relationships, plotlines, foreshadowings }
}

function clampNumber(value, min, max, fallback) {
  const number = Math.round(Number(value))
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

const DIRECTION_XY = { 北: [50, 20], 东北: [76, 24], 东: [80, 50], 东南: [76, 76], 南: [50, 80], 西南: [24, 76], 西: [20, 50], 西北: [24, 24], 中: [50, 50] }

/**
 * 保证板块连成一张图：没有任何邻接时按方位就近连；有孤立的板块（群）就接到最近的一块上。
 * 模型常常漏掉一两块，这里兜住，地图和「两地相隔多远」才算得出来。
 */
export function connectRegions(regions, adjacent) {
  if (regions.length < 2) return adjacent
  const position = new Map(
    regions.map((region, index) => {
      const xy = DIRECTION_XY[region.direction] ?? [30 + ((index * 37) % 40), 30 + ((index * 53) % 40)]
      return [region.id, xy]
    }),
  )
  const distance = (a, b) => {
    const p = position.get(a)
    const q = position.get(b)
    return Math.hypot(p[0] - q[0], p[1] - q[1])
  }
  const links = [...adjacent]
  const has = (a, b) => links.some(link => (link.a === a && link.b === b) || (link.a === b && link.b === a))
  for (;;) {
    // 连通分量
    const group = new Map()
    for (const region of regions) group.set(region.id, region.id)
    const find = id => {
      let root = id
      while (group.get(root) !== root) root = group.get(root)
      return root
    }
    for (const link of links) group.set(find(link.a), find(link.b))
    const roots = new Set(regions.map(region => find(region.id)))
    if (roots.size <= 1) break
    // 找跨分量的最近一对，连上
    let best = null
    for (const a of regions) {
      for (const b of regions) {
        if (a.id >= b.id || find(a.id) === find(b.id) || has(a.id, b.id)) continue
        const d = distance(a.id, b.id)
        if (!best || d < best.d) best = { a: a.id, b: b.id, d }
      }
    }
    if (!best) break
    links.push({ a: best.a, b: best.b, via: '', travel: '' })
  }
  return links
}

/* ------------------------------------------------------------ 地图输入 */

/**
 * 新地点该挂到哪块板块。
 *
 * 作者写「他走进誊写院」的时候，章纲里同时用到了「老驿巷」——那就是答案：
 * 这一章发生在哪块板块，新地点就在哪块板块。没有 `parent` 的地点根本画不到地图上，
 * 作者会以为这个地方不存在，体检还会说「两地不相通」（其实是没画上去）。
 *
 * 只在**答案唯一**时才认：这一章用了两块板块的地方，说明这一章跨了地方，猜错比空着更糟。
 *
 * @param {string[]} uses 这一章章纲用到的资源 id
 * @param {Map<string,{folder:string,data:object}>} cardsById
 * @returns {string} 板块 id；判断不出来时是空串
 */
export function inferRegionFor(uses, cardsById) {
  const anchors = new Set()
  for (const id of uses ?? []) {
    const card = cardsById.get(String(id))
    if (!card || card.folder !== 'locations') continue
    if (String(card.data?.type ?? '') === 'region') {
      anchors.add(card.id)
      continue
    }
    const parent = String(card.data?.parent ?? '')
    if (parent) anchors.add(parent)
  }
  return anchors.size === 1 ? [...anchors][0] : ''
}

/**
 * 给没有 parent 的地点卡补上板块：翻它最早被章纲用到的那一章，
 * 看那一章其它地点都在哪块板块。答案不唯一就不动（见 inferRegionFor）。
 * 老书里那批待补地点卡就是缺这一步，才一直画不到地图上。
 * @returns {Promise<number>} 补了几张
 */
async function adoptOrphanSites(dir, book) {
  const locations = book.bible.filter(card => card.folder === 'locations')
  const regionIds = new Set(locations.filter(card => String(card.data.type) === 'region').map(card => card.id))
  const orphans = locations.filter(card => String(card.data.type) !== 'region' && !regionIds.has(String(card.data.parent ?? '')))
  if (orphans.length === 0) return 0
  const cardMap = new Map(book.bible.map(card => [card.id, card]))
  const chapters = [...book.chapters].sort((a, b) => a.n - b.n)
  // 章纲不一定引用过它（设定回写建的地点只出现在「谁走哪儿去了」里）：
  // 那就看变更日志——他第一次走到那儿是在第几章，就用那一章的板块。
  const facts = await readFacts(dir)
  const firstChapterOf = id => {
    const used = chapters.find(item => (item.outline?.uses ?? []).includes(id))
    if (used) return used
    const entry = facts.find(item => !item.undone && !item.superseded && (item.to === id || item.card === id) && Number(item.chapter) > 0)
    return entry ? chapters.find(item => item.n === Number(entry.chapter)) ?? null : null
  }
  let adopted = 0
  const regionOfPlace = id => {
    const card = cardMap.get(String(id ?? ''))
    if (!card || card.folder !== 'locations') return ''
    if (String(card.data.type) === 'region') return card.id
    const parent = String(card.data.parent ?? '')
    return regionIds.has(parent) ? parent : ''
  }
  for (const orphan of orphans) {
    // 首选证据：有人「从哪儿走到这儿」——起点所在的板块就是答案
    const move = facts.find(item => !item.undone && !item.superseded && item.field === 'location' && item.to === orphan.id && item.from)
    let region = regionOfPlace(move?.from)
    if (!region) {
      const chapter = firstChapterOf(orphan.id)
      if (chapter) region = inferRegionFor(chapter.outline?.uses ?? [], cardMap)
    }
    if (!region || !regionIds.has(region)) continue
    try {
      await upsertCard(dir, 'locations', { id: orphan.id, parent: region }, { overwrite: true })
      orphan.data.parent = region
      adopted += 1
    } catch {
      // 这张卡写不进去（被锁、格式不对）就跳过：地图照旧少这一处，不影响别的
    }
  }
  return adopted
}

/** 从设定卡里取出画地图需要的东西。 */
export function mapInput(book) {
  const locations = book.bible.filter(card => card.folder === 'locations')
  const regionCards = locations.filter(card => String(card.data.type) === 'region')
  const regionIds = new Set(regionCards.map(card => card.id))
  const regions = regionCards.map(card => ({
    id: card.id,
    name: String(card.data.name ?? card.id),
    terrain: TERRAINS.includes(String(card.data.terrain)) ? String(card.data.terrain) : '平原',
    size: SIZES.includes(String(card.data.size)) ? String(card.data.size) : 'medium',
    faction: String(card.data.faction ?? ''),
    direction: String(card.data.direction ?? ''),
  }))
  const sites = locations
    .filter(card => String(card.data.type) !== 'region' && regionIds.has(String(card.data.parent ?? '')))
    .map(card => ({
      id: card.id,
      name: String(card.data.name ?? card.id),
      type: String(card.data.type) === 'city' ? 'city' : 'site',
      parent: String(card.data.parent),
      capitalOf: String(card.data.capital_of ?? ''),
    }))
  const links = []
  const seen = new Set()
  for (const card of regionCards) {
    for (const entry of adjacencyOf(card)) {
      if (!regionIds.has(entry.to) || entry.to === card.id) continue
      const key = card.id < entry.to ? `${card.id}|${entry.to}` : `${entry.to}|${card.id}`
      if (seen.has(key)) continue
      seen.add(key)
      links.push({ a: card.id, b: entry.to, via: entry.via, travel: entry.travel, days: entry.days })
    }
  }
  const factions = book.bible
    .filter(card => card.folder === 'factions')
    .map((card, index) => ({
      id: card.id,
      name: String(card.data.name ?? card.id),
      color: /^#[0-9a-f]{6}$/iu.test(String(card.data.color ?? '')) ? String(card.data.color) : FACTION_COLORS[index % FACTION_COLORS.length],
    }))
  return { regions, sites, links, factions, regionCards, orphanSites: locations.length - regionCards.length - sites.length }
}

export const MAP_DIR = join('bible', 'map')

export async function readMap(dir) {
  const raw = await readTextOr(join(dir, MAP_DIR, 'map.json'), null)
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.regions) ? parsed : null
  } catch {
    return null
  }
}

/**
 * 重做世界设定前，把属于旧设定的事实/角色视界/暂存提取移入归档区，并作废旧 facts 待确认。
 * 新卡池的 id 可能与旧卡重名；不隔离的话 readFacts/readMindFile 会把旧世界状态接到新卡上。
 * @returns {Promise<{archiveDir:string, archived:string[], clearedPending:number}>}
 */
export async function archiveWorldDependencies(dir) {
  const archiveDir = join(dir, 'ledger', 'archive', `world-reset-${new Date().toISOString().replace(/[:.]/gu, '-')}`)
  const archived = []
  for (const rel of ['facts.jsonl', 'character-minds', 'staging', 'mind-coverage.json', 'maintenance.json', 'performance', 'signals']) {
    const source = join(dir, 'ledger', rel)
    if (!(await exists(source))) continue
    await mkdir(archiveDir, { recursive: true })
    await rename(source, join(archiveDir, rel.replace(/[\\/]/gu, '-')))
    archived.push(rel)
  }
  let clearedPending = 0
  for (const entry of await listPending(dir)) {
    try {
      await resolvePending(dir, entry.id, {
        decision: 'reject',
        note: `世界设定重做，基于旧设定的${entry.gate === 'facts' ? '事实提取' : '确认'}已作废`,
      })
      clearedPending += 1
    } catch {
      // 单条历史 pending 损坏不挡世界重做
    }
  }
  return { archiveDir, archived, clearedPending }
}

/* ------------------------------------------------------------ Forge 方法 */

export const worldMethods = {
  /**
   * 三轮生成世界设定，然后画地图。每一轮先落盘再往下；进度记在 bible/.world.json，
   * 所以中途断了重跑只补没做完的轮次。overwrite = 作者打回重做：先清空（调用方已留快照）。
   */
  async buildWorld(dir, { exec, onStep, instruction, overwrite = false, retryFailed = false } = {}) {
    const emit = step => {
      try {
        onStep?.(step)
      } catch {
        // 订阅者的异常不能打断生成
      }
    }
    const progressPath = join(dir, 'bible', '.world.json')
    if (overwrite) {
      // 重做世界设定会把旧卡池连同 id 一起换掉；旧 facts/角色视界若留在原处，
      // 会按同名/同 id 被读回新设定（死人状态、旧目标、旧秘密全串进新世界）。
      // 只归档、不直接删除：先归档到 ledger/archive/world-reset-*，随后新设定从空白卡池开始。
      await archiveWorldDependencies(dir)
      await rotateWorldEpoch(dir, 'world-overwrite')
      for (const folder of Object.keys(CARD_SCHEMAS)) {
        for (const entry of await listDir(join(dir, 'bible', folder))) {
          if (entry.isFile() && entry.name.endsWith('.md') && entry.name.toLowerCase() !== 'readme.md') {
            await rm(join(dir, 'bible', folder, entry.name), { force: true })
          }
        }
      }
      await rm(progressPath, { force: true })
    }
    const progress = (await readJsonOr(progressPath, null)) ?? { rounds: {} }
    if (!progress.rounds || typeof progress.rounds !== 'object') progress.rounds = {}
    // 上次没生成出来的轮次：作者点「补齐」时重跑。
    if (retryFailed) {
      for (const round of ['extras', 'links']) if (progress.rounds[round] === 'failed') delete progress.rounds[round]
    }
    const saveProgress = async () => writeTextAtomic(progressPath, `${JSON.stringify({ ...progress, at: Date.now() }, null, 2)}\n`)

    let book = await collectBook(dir, { includeBibleBody: false })
    const meta = book.meta
    const plan = worldPlan(meta)
    const registry = new IdRegistry()
    for (const card of book.bible) registry.remember(card)
    const created = []
    const warnings = []
    const target = this.targetFor(meta, 'planner')
    const arcText = book.arc?.text ? parseFrontmatter(book.arc.text).body : ''

    // ① 骨架：人物、势力、板块、据点（必须成功）
    if (progress.rounds.core !== 'done') {
      exec?.signal?.throwIfAborted?.()
      const existing = book.bible.length > 0 ? rosterOf(book.bible) : ''
      const { value } = await this.llm.completeJson({
        system: worldCoreSystem(),
        user: worldCoreUser({ meta, idea: book.idea, master: book.master, arc: arcText, scale: plan.scale, counts: plan.core, instruction, existing }),
        maxTokens: plan.tokens.core,
        temperature: 0.8,
        signal: exec?.signal,
        exec,
        label: 'world-core',
        target,
      })
      const core = normalizeCoreWorld(value, { registry, scale: plan.scale })
      if (core.characters.length === 0) throw new Error('模型没有给出任何人物，世界设定不可用，请再试一次。')
      for (const faction of core.factions) created.push((await upsertCard(dir, 'factions', faction)).id)
      for (const region of core.regions) created.push((await upsertCard(dir, 'locations', { ...region, faction_initial: region.faction })).id)
      for (const site of core.sites) created.push((await upsertCard(dir, 'locations', site)).id)
      for (const character of core.characters) created.push((await upsertCard(dir, 'characters', character)).id)
      progress.rounds.core = 'done'
      await saveProgress()
      emit({ step: 'world-round', round: 1, name: '人物、势力与地点', cards: created.length })
      book = await collectBook(dir, { includeBibleBody: false })
    }

    // ② 规矩与东西：世界规则、力量体系、物品、大事记（失败不拦路，记一条提醒）
    if (!progress.rounds.extras) {
      exec?.signal?.throwIfAborted?.()
      try {
        const { value } = await this.llm.completeJson({
          system: worldExtraSystem({ speculative: plan.speculative }),
          user: worldExtraUser({ meta, idea: book.idea, roster: rosterOf(book.bible), counts: plan.extra, instruction }),
          maxTokens: plan.tokens.extra,
          temperature: 0.8,
          signal: exec?.signal,
          exec,
          label: 'world-extra',
          target,
        })
        const extra = normalizeExtraWorld(value, { registry, speculative: plan.speculative })
        const before = created.length
        for (const card of extra.worldview) created.push((await upsertCard(dir, 'worldview', card)).id)
        for (const card of extra.power) created.push((await upsertCard(dir, 'power', card)).id)
        for (const card of extra.timeline) created.push((await upsertCard(dir, 'timeline', card)).id)
        for (const card of extra.items) created.push((await upsertCard(dir, 'items', card)).id)
        // 物品写了持有者：同步到人物卡的「持有物品」
        const holders = new Map()
        for (const item of extra.items) {
          if (!item.owner) continue
          holders.set(item.owner, [...(holders.get(item.owner) ?? []), item.id])
        }
        for (const [owner, ids] of holders) await this.patchCard(dir, owner, { holds: ids })
        progress.rounds.extras = 'done'
        emit({ step: 'world-round', round: 2, name: '规则、物品与大事记', cards: created.length - before })
      } catch (error) {
        if (exec?.signal?.aborted) throw error
        progress.rounds.extras = 'failed'
        warnings.push(`世界规则与物品没有生成出来（${messageOf(error)}），可以稍后在「世界」页补。`)
        emit({ step: 'world-round', round: 2, name: '规则、物品与大事记', error: messageOf(error) })
      }
      await saveProgress()
      book = await collectBook(dir, { includeBibleBody: false })
    }

    // ③ 连线：邻接与路程、势力关系、人物关系、情节线、伏笔
    if (!progress.rounds.links) {
      exec?.signal?.throwIfAborted?.()
      const input = mapInput(book)
      const regionIds = new Set(input.regions.map(region => region.id))
      let links = { adjacent: [], factionRelations: [], relationships: [], plotlines: [], foreshadowings: [] }
      try {
        const { value } = await this.llm.completeJson({
          system: worldLinksSystem(),
          user: worldLinksUser({
            meta,
            idea: book.idea,
            arc: arcText,
            roster: rosterOf(book.bible),
            regions: input.regions.map(region => `- ${region.id}：${region.name}（${region.terrain}${region.direction ? `，${region.direction}` : ''}）`).join('\n'),
            chapters: plan.chapters,
            counts: plan.links,
            instruction,
          }),
          maxTokens: plan.tokens.links,
          temperature: 0.7,
          signal: exec?.signal,
          exec,
          label: 'world-links',
          target,
        })
        links = normalizeLinks(value, { registry, regionIds, chapters: plan.chapters })
        // 0.59：数量提示之外再确定性封顶——短书模型多给的伏笔不落卡，避免总数超出全书回收槽位。
        const fittedForeshadowings = fitForeshadowBudget(links.foreshadowings, { chapters: plan.chapters, chapterWords: meta.chapter_words })
        if (fittedForeshadowings.dropped.length > 0) {
          links.foreshadowings = fittedForeshadowings.items
          const droppedNames = fittedForeshadowings.dropped.map(card => card.name || card.id).slice(0, 4).join('、')
          warnings.push(`短书伏笔预算上限为 ${plan.chapters} 章 × ${narrativeCapacity(meta.chapter_words).resolves} 条 = ${fittedForeshadowings.limit} 条，本次生成多出的 ${fittedForeshadowings.dropped.length} 个伏笔未落卡（${droppedNames}${fittedForeshadowings.dropped.length > 4 ? '…' : ''}）；可在「世界」页按需手动补卡。`)
        }
        progress.rounds.links = 'done'
      } catch (error) {
        if (exec?.signal?.aborted) throw error
        progress.rounds.links = 'failed'
        warnings.push(`人物关系、情节线与伏笔没有生成出来（${messageOf(error)}），板块先按方位就近相连。`)
        emit({ step: 'world-round', round: 3, name: '关系、情节线与伏笔', error: messageOf(error) })
      }
      // 邻接：模型给的 + 兜底补连通，对称写回两边的板块卡
      const adjacent = connectRegions(input.regions, links.adjacent)
      const byRegion = new Map()
      for (const link of adjacent) {
        byRegion.set(link.a, [...(byRegion.get(link.a) ?? []), `${link.b}|${link.via}|${link.travel}`])
        byRegion.set(link.b, [...(byRegion.get(link.b) ?? []), `${link.a}|${link.via}|${link.travel}`])
      }
      for (const [id, entries] of byRegion) await this.patchCard(dir, id, { adjacent: entries })
      const byFaction = new Map()
      for (const relation of links.factionRelations) {
        byFaction.set(relation.a, [...(byFaction.get(relation.a) ?? []), `${relation.b}|${relation.kind}|${relation.reason}`])
        byFaction.set(relation.b, [...(byFaction.get(relation.b) ?? []), `${relation.a}|${relation.kind}|${relation.reason}`])
      }
      for (const [id, entries] of byFaction) await this.patchCard(dir, id, { relations: entries })
      const before = created.length
      for (const card of links.relationships) created.push((await upsertCard(dir, 'relationships', card)).id)
      for (const card of links.plotlines) created.push((await upsertCard(dir, 'plotlines', card)).id)
      for (const card of links.foreshadowings) created.push((await upsertCard(dir, 'foreshadowings', card)).id)
      if (progress.rounds.links === 'done') emit({ step: 'world-round', round: 3, name: '关系、情节线与伏笔', cards: created.length - before })
      await saveProgress()
    }

    // ④ 地图
    let map = null
    try {
      map = await this.rebuildMap(dir)
      progress.map = true
      await saveProgress()
      emit({ step: 'map', regions: map.regions, sites: map.sites })
    } catch (error) {
      warnings.push(`地图没有画出来（${messageOf(error)}），可以在「世界 · 地图」里点重新生成。`)
    }
    return { created: created.length, ids: created, warnings, map: map ? { regions: map.regions, sites: map.sites } : null, rounds: progress.rounds }
  },

  /** 世界设定是否已经搭完（三轮都跑过）。没有进度文件的旧书按「有人物和地点卡」算。 */
  async worldComplete(dir) {
    const progress = await readJsonOr(join(dir, 'bible', '.world.json'), null)
    if (!progress) return null
    const rounds = progress.rounds ?? {}
    return rounds.core === 'done' && Boolean(rounds.extras) && Boolean(rounds.links)
  },

  /** 有没有上次没生成出来的轮次（规则与物品 / 关系与伏笔）。 */
  async worldHasFailedRounds(dir) {
    const progress = await readJsonOr(join(dir, 'bible', '.world.json'), null)
    const rounds = progress?.rounds ?? {}
    return rounds.extras === 'failed' || rounds.links === 'failed'
  },

  /** 只改一张卡的几个结构化字段（不动正文）。 */
  async patchCard(dir, id, patch) {
    const book = await readBible(dir, { includeBody: true })
    const card = book.find(item => item.id === id)
    if (!card) return null
    return await upsertCard(dir, card.folder, { id, ...patch }, { overwrite: true })
  },

  /**
   * 重新生成地图并落盘（map.json + map.svg）。
   * reseed = 换一张布局；move = 把某块板块拖到指定位置（图面坐标），之后它就固定在那。
   */
  async rebuildMap(dir, { reseed = false, move, resetLayout = false } = {}) {
    const book = await collectBook(dir, { includeBibleBody: false })
    // 旧书补位：早先建的待补地点卡没有 parent，画不到图上。
    // 用「第一次出现的那一章」的其它地点推一次——这是作者本来就在正文里写下的关系。
    const adopted = await adoptOrphanSites(dir, book)
    const input = mapInput(adopted > 0 ? await collectBook(dir, { includeBibleBody: false }) : book)
    const previous = await readMap(dir)
    let seed = previous?.seed ?? seedFrom(`${book.meta.title}|${input.regions.map(region => region.id).join(',')}`)
    if (reseed) seed = (Math.imul(seed, 1664525) + 1013904223 + Date.now()) >>> 0
    const manual = { positions: resetLayout || reseed ? {} : { ...(previous?.manual?.positions ?? {}) } }
    if (move && input.regions.some(region => region.id === move.id) && Number.isFinite(move.x) && Number.isFinite(move.y)) {
      manual.positions[move.id] = { x: Math.round(Math.min(114, Math.max(6, move.x / 10)) * 10) / 10, y: Math.round(Math.min(74, Math.max(6, move.y / 10)) * 10) / 10 }
    }
    // 卡被删了的板块，手动位置也跟着清掉
    for (const id of Object.keys(manual.positions)) {
      if (!input.regions.some(region => region.id === id)) delete manual.positions[id]
    }
    const map = buildMap({ regions: input.regions, sites: input.sites, links: input.links, seed, manual })
    await writeTextAtomic(join(dir, MAP_DIR, 'map.json'), `${JSON.stringify(map)}\n`)
    const svg = renderMapSvg(map, { factions: input.factions, title: book.meta.title, people: peopleAt(book, null, []) })
    await writeTextAtomic(join(dir, MAP_DIR, 'map.svg'), svg)
    return { regions: map.regions.length, sites: map.sites.length, roads: map.roads.length, seed, orphanSites: input.orphanSites, adopted }
  },

  /**
   * 给面板的地图：按章回放（chapter）、图层开关、可选的路线高亮。
   * 设定卡比 map.json 新（加了板块、改了邻接）时自动重画。
   */
  async mapView(dir, { chapter, layers, from, to } = {}) {
    const book = await collectBook(dir, { includeBibleBody: false })
    const input = mapInput(book)
    let map = await readMap(dir)
    // 没有板块的书（旧书、现实题材）：只是来看一眼，不往书里写任何文件。
    if (!map && input.regions.length === 0) {
      map = buildMap({ regions: [] })
    } else if (!map || mapStale(map, input)) {
      try {
        await this.rebuildMap(dir)
        map = await readMap(dir)
      } catch (error) {
        // 书正被写作任务占用：先用旧图，等任务结束再重画。
        if (error?.code !== 'BOOK_BUSY') throw error
      }
    }
    if (!map) return { svg: '', empty: true, regions: [], sites: [], factions: input.factions }
    const facts = await readFacts(dir)
    const at = Number(chapter) > 0 ? Number(chapter) : null
    const ownership = {}
    for (const card of input.regionCards) ownership[card.id] = at ? ownerAt(card, at) : String(card.data.faction ?? '')
    const route = from && to ? shortestRoute(map, from, to) : null
    const finalized = book.chapters.filter(item => item.hasMain).map(item => item.n)
    const svg = renderMapSvg(map, {
      factions: input.factions,
      ownership,
      people: peopleAt(book, at, facts),
      layers,
      title: book.meta.title,
      subtitle: at ? `第 ${at} 章时` : '',
      route: route?.regions ?? [],
    })
    const nameOf = id => String(book.bible.find(card => card.id === id)?.data?.name ?? id)
    return {
      svg,
      empty: Boolean(map.empty),
      width: map.width,
      height: map.height,
      regions: map.regions.map(region => ({ id: region.id, name: region.name, terrain: region.terrain, faction: ownership[region.id] ?? '', x: region.label.x, y: region.label.y, fixed: Boolean(map.manual?.positions?.[region.id]) })),
      sites: map.sites.map(site => ({ id: site.id, name: site.name, parent: site.parent, x: site.x, y: site.y })),
      factions: input.factions,
      roads: map.roads.map(road => ({ a: road.a, b: road.b, via: road.via, travel: road.travel, kind: road.kind })),
      orphanSites: input.orphanSites,
      lastChapter: finalized.length > 0 ? finalized[finalized.length - 1] : 0,
      chapter: at,
      route: route
        ? {
            days: route.days,
            regions: route.regions.map(id => ({ id, name: nameOf(id) })),
            legs: route.legs.map(leg => ({ from: nameOf(leg.a), to: nameOf(leg.b), via: leg.via, travel: leg.travel, kind: leg.kind })),
          }
        : from && to
          ? { unreachable: true }
          : null,
    }
  },
}

/* ------------------------------------------------------------- helpers */

/** 图里的板块/据点/邻接和卡片对不上了，就该重画。 */
function mapStale(map, input) {
  const regionIds = input.regions.map(region => `${region.id}:${region.terrain}:${region.name}`).sort().join(',')
  const mapRegionIds = (map.regions ?? []).map(region => `${region.id}:${region.terrain}:${region.name}`).sort().join(',')
  if (regionIds !== mapRegionIds) return true
  const siteIds = input.sites.map(site => `${site.id}:${site.parent}:${site.name}`).sort().join(',')
  const mapSiteIds = (map.sites ?? []).map(site => `${site.id}:${site.parent}:${site.name}`).sort().join(',')
  if (siteIds !== mapSiteIds) return true
  const key = link => (link.a < link.b ? `${link.a}|${link.b}` : `${link.b}|${link.a}`)
  const links = input.links.map(link => `${key(link)}:${link.via}:${link.travel}`).sort().join(',')
  const roads = (map.roads ?? []).map(road => `${key(road)}:${road.via}:${road.travel}`).sort().join(',')
  return links !== roads
}

export const FACTS_FILE = join('ledger', 'facts.jsonl')

export async function readFacts(dir) {
  const raw = (await readTextOr(join(dir, FACTS_FILE), '')) ?? ''
  const out = []
  for (const text of raw.split('\n')) {
    if (text.trim().length === 0) continue
    try {
      const entry = JSON.parse(text)
      if (entry && typeof entry === 'object') out.push(entry)
    } catch {
      // 坏行跳过
    }
  }
  return out
}

/**
 * 第 chapter 章时，重要人物各在哪（chapter = null 表示现在）。
 * 现在的位置看人物卡；回放时从变更日志往回推。
 */
export function peopleAt(book, chapter, facts) {
  const people = []
  for (const card of book.bible) {
    if (card.folder !== 'characters') continue
    if (!/protagonist|antagonist|major/u.test(String(card.data.importance ?? ''))) continue
    let at = String(card.data.location ?? '')
    if (chapter) {
      const moves = facts.filter(entry => entry.card === card.id && entry.field === 'location' && !entry.undone && !entry.superseded).sort((a, b) => a.chapter - b.chapter)
      if (moves.length > 0) {
        at = String(moves[0].from ?? '')
        for (const move of moves) if (move.chapter <= chapter) at = String(move.to ?? '')
      }
    }
    if (at.length === 0) continue
    if (/已故|死亡|身亡/u.test(String(card.data.status ?? '')) && !chapter) continue
    people.push({ id: card.id, name: String(card.data.name ?? card.id), at })
  }
  return people
}

function rosterOf(cards) {
  const label = folder => CARD_SCHEMAS[folder]?.label ?? folder
  return cards
    .slice(0, 90)
    .map(card => {
      const extra = [card.data.role, card.data.type && card.folder !== 'characters' ? card.data.type : '', card.data.importance].filter(Boolean).join('，')
      return `- ${card.id}：${card.data.name ?? ''}（${label(card.folder)}${extra ? `，${extra}` : ''}）`
    })
    .join('\n')
}

async function readJsonOr(path, fallback) {
  const raw = await readTextOr(path, null)
  if (raw === null) return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
