/**
 * 墨阁 · 小说工坊 —— 全书检索。
 *
 * 写到几十章之后，「这块表第一次出现是哪一章」「那个驿站叫什么」是最常问的两句。
 * 章列表按章号排、设定按类别排，都替不了「先搜出来再点进去」。
 *
 * 一份实现，两个入口：面板的搜索框（lib/panel.js）和对话里的 novel_read（lib/tools.js）。
 * 搜的是：正文（定稿 main.md；没定稿就搜最新一版草稿）+ 设定卡的字段与正文小节。
 * 多个词按「都出现」算，天生就能再筛一遍。
 */
import { readChapterSet } from './book.js'
import { CARD_SCHEMAS, cardView, fieldChoices } from './world.js'

/** 这些字段是机器值（颜色码、章号、内部标记），搜到也不该拿来当摘要念给作者听。 */
const SKIP_FIELDS = new Set(['name', 'color', 'appears_in', 'review', 'id'])

export const MAX_QUERY = 120

/** 把卡片的字段结构（字符串 / 列表 / 嵌套）摊平成可搜的若干段文字。 */
export function flattenText(value, out = []) {
  if (typeof value === 'string' || typeof value === 'number') out.push(String(value))
  else if (Array.isArray(value)) for (const item of value) flattenText(item, out)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) flattenText(item, out)
  return out
}

/** 命中的那一段原文：命中位置前后各取一截，换行压成空格，两头加省略号。没命中返回空串。 */
export function snippetAround(text, term, radius = 34) {
  const flat = String(text ?? '').replace(/\s+/gu, ' ').trim()
  const at = term ? flat.toLowerCase().indexOf(term) : -1
  if (at < 0) return ''
  const start = Math.max(0, at - radius)
  const end = Math.min(flat.length, at + term.length + radius + 16)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

/** 一个词出现了几次（给结果行标「3 处」）。 */
export function countTerm(text, term) {
  if (!term) return 0
  const low = String(text ?? '').toLowerCase()
  let count = 0
  let at = low.indexOf(term)
  while (at >= 0 && count < 999) {
    count += 1
    at = low.indexOf(term, at + term.length)
  }
  return count
}

/** 拿正文去匹配时先去掉自带的一级标题：那就是章名，结果行里已经有了。 */
function proseOf(text) {
  return String(text ?? '').replace(/^\s*#\s[^\n]*\n+/u, '')
}

/**
 * @param {object} book collectBook(dir, { includeBibleBody: true }) 的结果
 * @param {string} rawQuery 搜索词，空格分隔多个词（要同时出现）
 * @param {{limit?:number}} [options]
 * @returns {Promise<{q:string, terms:string[], chapters:Array, cards:Array, total:number, truncated:boolean}>}
 */
export async function findInBook(book, rawQuery, options = {}) {
  const text = String(rawQuery ?? '').replace(/\s+/gu, ' ').trim()
  if (text.length === 0) return { q: '', terms: [], chapters: [], cards: [], total: 0, truncated: false }
  const limit = Math.min(200, Math.max(1, Number(options.limit) || 60))
  const terms = text.split(' ').filter(Boolean).slice(0, 6).map(term => term.toLowerCase())
  const hit = haystack => {
    const low = haystack.toLowerCase()
    return terms.every(term => low.includes(term))
  }

  const chapters = []
  for (const chapter of book.chapters ?? []) {
    let body = String(chapter.mainText ?? '')
    if (body.length === 0) {
      // 还没定稿：他要找的东西通常就在刚才写的那一版草稿里
      const set = await readChapterSet(book.dir, chapter.n, { includeVersionText: true })
      body = String(set.versions.at(-1)?.text ?? '')
    }
    if (body.length === 0 || !hit(body)) continue
    const prose = proseOf(body)
    chapters.push({
      n: chapter.n,
      title: String(chapter.title ?? ''),
      status: chapter.status,
      words: Number(chapter.words) || 0,
      hits: countTerm(body, terms[0]),
      snippet: snippetAround(prose, terms[0]) || snippetAround(body, terms[0]),
    })
  }

  const cards = []
  for (const card of book.bible ?? []) {
    const view = cardView(card)
    const fields = view.fields ?? {}
    // 结果行说人话：优先卡片正文里的那句；正文里没有，就退回名字、别名这些念得出口的字段值
    // （枚举字段的值是英语标记，念出来是「supporting」，不往里放）
    const prose = [view.intro, ...flattenText(view.sections)].join('\n')
    const readable = [view.name]
    for (const [key, value] of Object.entries(fields)) {
      if (SKIP_FIELDS.has(key) || fieldChoices(view.folder, key)) continue
      readable.push(...flattenText(value))
    }
    const haystack = [view.id, view.name, ...flattenText(fields), prose].join('\n')
    if (!hit(haystack)) continue
    cards.push({
      id: view.id,
      folder: view.folder,
      kind: view.kind,
      label: cardLabel(view.folder),
      name: view.name,
      pending: view.pending,
      snippet: snippetAround(prose, terms[0]) || snippetAround([...new Set(readable)].filter(Boolean).join(' · '), terms[0]),
    })
  }

  return {
    q: text,
    terms,
    chapters: chapters.slice(0, limit),
    cards: cards.slice(0, limit),
    total: chapters.length + cards.length,
    truncated: chapters.length > limit || cards.length > limit,
  }
}

function cardLabel(folder) {
  return CARD_SCHEMAS[folder]?.label ?? folder
}
