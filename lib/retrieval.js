/**
 * 墨阁 · 相关历史章节检索（0.41.0）
 *
 * 不引入向量数据库：用「章纲 uses/plants/resolves 的实体重叠 +
 * 标题/梗概/目标的中文 2-gram 重叠」做确定性检索。
 * 目的不是替代全文，而是把『与本章真正相关的旧章』放回规划/写手/审校视野，
 * 弥补长篇摘要层层压缩后“只记得最近一章、忘了旧伏笔/旧道具”的问题。
 */

function clean(value, max = 160) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, max)
}

function bigrams(text) {
  const s = String(text ?? '').replace(/[\s，。！？、；：“”‘’《》「」『』（）()0-9]/gu, '')
  const out = new Set()
  if (s.length <= 2) {
    if (s) out.add(s)
    return out
  }
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2))
  return out
}

function overlapCount(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0
  let count = 0
  for (const item of a) if (b.has(item)) count += 1
  return count
}

function outlineOf(chapter) {
  const o = chapter?.outline ?? {}
  return {
    ids: [...new Set([...(o.uses ?? []), ...(o.plants ?? []), ...(o.resolves ?? [])].map(String))],
    text: [o.title, o.summary, o.goal, o.turn, o.cost, o.seam_open, o.seam_close].filter(Boolean).join(' '),
  }
}

function chapterSource(chapter) {
  return String(chapter?.mainText ?? chapter?.versions?.at?.(-1)?.text ?? '')
}

/**
 * @param {object} book
 * @param {{chapter:number, outline?:object, extraText?:string, limit?:number}} opts
 * @returns {{items:Array<{n:number,title:string,score:number,summary:string,excerpt:string}>, text:string}}
 */
export function retrieveRelatedChapters(book, { chapter, outline = null, extraText = '', limit = 3 } = {}) {
  const n = Number(chapter) || 0
  const prior = (Array.isArray(book?.chapters) ? book.chapters : [])
    .filter(item => Number(item.n) > 0 && Number(item.n) < n && (item.hasMain || item.versions?.length > 0 || item.outline))
    .sort((a, b) => Number(a.n) - Number(b.n))
  if (prior.length === 0) return { items: [], text: '' }
  const focus = outline ?? book?.chapters?.find?.(item => Number(item.n) === n)?.outline ?? {}
  const query = outlineOf({ outline: focus })
  const queryIds = new Set(query.ids)
  const queryGrams = bigrams(`${query.text} ${extraText}`)
  // 当前章尚未有 outline 时，用上一章作查询焦点
  if (queryIds.size === 0 && queryGrams.size === 0 && prior.length > 0) {
    const last = outlineOf(prior[prior.length - 1])
    for (const id of last.ids) queryIds.add(id)
    for (const g of bigrams(last.text)) queryGrams.add(g)
  }
  const queryNames = (book?.bible ?? [])
    .filter(card => queryIds.has(card.id))
    .map(card => String(card.data?.name ?? '').trim())
    .filter(name => name.length >= 2)
  const entries = prior.map(item => {
    const o = outlineOf(item)
    return { item, o, grams: bigrams(o.text) }
  })
  const docFreq = new Map()
  for (const { o } of entries) for (const id of o.ids) docFreq.set(id, (docFreq.get(id) ?? 0) + 1)
  // 主角 id 常在几乎每章 uses 里；按 document frequency 降权，让稀有道具/伏笔/配角实体真正影响排序。
  const idWeight = id => 0.8 + 8 / Math.sqrt(Math.max(1, docFreq.get(id) ?? 0))
  const scored = []
  for (const { item, o, grams: oGrams } of entries) {
    const idOverlap = o.ids.filter(id => queryIds.has(id))
    const idScore = idOverlap.reduce((sum, id) => sum + idWeight(id), 0)
    // 同名实体（人物/道具名）在梗概里命中，按名字长度加权
    const nameHits = queryNames.filter(name => o.text.includes(name)).length
    const shared = overlapCount(queryGrams, oGrams)
    const dice = queryGrams.size > 0 && oGrams.size > 0 ? (2 * shared) / (queryGrams.size + oGrams.size) : 0
    const textScore = dice * 6
    // 仅靠文本相似时必须至少有 3 个共享 bigram 且达到最低 Dice，避免“自己/发现”一个泛词 + 近邻分就凑数。
    const textOnly = idOverlap.length === 0 && nameHits === 0
    const qualifies = !textOnly || (shared >= 3 && dice >= 0.05)
    if (!qualifies) continue
    // 越近的章略加权，但相关实体优先
    const recency = Math.max(0, 1 - (n - Number(item.n)) / Math.max(80, n)) * 0.5
    const score = idScore + Math.min(6, nameHits * 1.5) + textScore + recency
    if (score > 1) scored.push({ item, score, idOverlap })
  }
  scored.sort((a, b) => b.score - a.score || Number(b.item.n) - Number(a.item.n))
  const picked = scored.slice(0, Math.max(0, Number(limit) || 0))
  const items = picked.map(({ item, score }) => {
    const o = item.outline ?? {}
    const src = chapterSource(item)
    const excerpt = src ? clean(src.split(/\n+/).filter(line => line.trim() && !line.trim().startsWith('#')).slice(-2).join(' '), 220) : ''
    return {
      n: Number(item.n),
      title: String(o.title ?? item.title ?? ''),
      score: Number(score.toFixed(2)),
      summary: clean(o.summary ?? o.goal ?? '', 180),
      excerpt,
      ids: [...new Set([...(o.uses ?? []), ...(o.plants ?? []), ...(o.resolves ?? [])])].map(String).slice(0, 8),
    }
  })
  const lines = items.map(item =>
    `- ch${String(item.n).padStart(3, '0')}「${item.title}」${item.summary ? `｜${item.summary}` : ''}${item.excerpt ? `\n  结尾/片段：${item.excerpt}` : ''}`,
  )
  return { items, text: lines.length > 0 ? lines.join('\n') : '' }
}
