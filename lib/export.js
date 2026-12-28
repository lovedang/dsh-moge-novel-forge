/**
 * 墨阁 · 小说工坊 —— 成书导出。
 *
 * 只导出已定稿章（main.md）；未定稿的草稿永远不进成品。
 * 三种成品：md（给自己看、进 git）、txt（发给别人看）、epub（进阅读器，排到书架上）。
 * epub 由 lib/epub.js + lib/zip.js 自己打包，不依赖第三方库。
 */
import { join } from 'node:path'
import { packEpub } from './epub.js'
import { chapterLabel, chapterDir, ensureDir, pad, writeBytesAtomic, writeTextAtomic } from './util.js'

/**
 * @param {object} book collectBook() 结果（需 includeVersionText 才能导出草稿，这里只用 mainText）
 * @param {{format?:'md'|'txt'|'epub', title?:string}} options
 * @returns {{path:string, chapters:number, words:number, format:string, bytes?:number}}
 */
export async function exportBook(book, options = {}) {
  const format = String(options.format ?? 'md').toLowerCase()
  if (!['md', 'txt', 'epub'].includes(format)) throw new Error(`不支持的导出格式：${format}（可用 md / txt / epub）`)

  const finalized = book.chapters.filter(chapter => chapter.hasMain && chapter.mainText && chapter.mainText.trim().length > 0)
  if (finalized.length === 0) throw new Error('还没有定稿章，先 novel_write + novel_finalize 或跑 novel_autopilot。')

  const title = options.title ?? book.meta.title ?? '未命名'
  const lines = []
  // 扉页只放该放的：书名、题材、多少字。风格说明常常是一整段，塞进扉页很难看，放到下面的列表里截断展示。
  const styleText = String(book.meta.style ?? '').trim()
  const shortStyle = styleText.length > 60 ? `${styleText.slice(0, 60)}…` : styleText
  lines.push(format === 'md' ? `# ${title}` : title, '')

  const volumes = volumesOf(book)
  const volumeOf = n => volumes.find(item => n >= item.from && n <= item.to) ?? null
  const words = finalized.reduce((sum, chapter) => sum + String(chapter.mainText ?? '').replace(/\s+/gu, '').length, 0)

  // epub 不走纯文本那条路：正文要转 XHTML、章要分文件、目录要两份，交给 epub.js
  if (format === 'epub') return await writeEpub(book, { title, finalized, volumes, volumeOf, words })

  // 扉页：谁写的、多少字、什么题材——导出件自己应该说得清楚
  if (format === 'md') {
    lines.push(`- 题材：${book.meta.genre || '—'}${shortStyle ? ` · 文风：${shortStyle}` : ''}`)
    lines.push(`- ${finalized.length} 章 · 约 ${words.toLocaleString('zh-CN')} 字`)
    const day = new Date().toISOString().slice(0, 10)
    lines.push(`- 导出于 ${day}`, '')
  }

  // 目录：长篇自己要有个目录，不然翻起来只能滚
  if (format === 'md' && finalized.length > 1) {
    lines.push('## 目录', '')
    for (const chapter of finalized) {
      const volume = volumeOf(chapter.n)
      const label = `${chapterLabel(chapter.n)}${chapter.title ? ` · ${chapter.title}` : ''}`
      lines.push(`- ${volume && volumes.length > 1 ? `${volume.title}　` : ''}${label}`)
    }
    lines.push('')
  }

  for (const chapter of finalized) {
    const volume = volumeOf(chapter.n)
    if (volume && volumes.length > 1 && !lines.includes(`## ${volume.title}`)) {
      lines.push('', `## ${volume.title}`, '')
    }
    const body = stripLeadingTitle(chapter.mainText, chapter.n)
    // 有分卷时章降一级，卷 / 章层次才分得开
    const chapterHead = format === 'md' && volumes.length > 1 ? '###' : '##'
    const head = format === 'md' ? `${chapterHead} ${chapterLabel(chapter.n)}${chapter.title ? ` · ${chapter.title}` : ''}` : `${chapterLabel(chapter.n)}${chapter.title ? ` · ${chapter.title}` : ''}`
    lines.push(head, '', body, '')
  }

  const text = `${lines.join('\n').replace(/\n{4,}/gu, '\n\n\n').trim()}\n`
  const folder = join(book.dir, 'export')
  await ensureDir(folder)
  const path = join(folder, `${safeName(title)}.${format}`)
  await writeTextAtomic(path, text)
  // 三种格式只报同一个口径：已定稿章原始正文（含章标题）去空白字数。
  // 扉页、目录、卷标题是包装，不随格式不同而算进「作品多少字」。
  return { path, chapters: finalized.length, words, format }
}

/** 文件名里的非法字符换掉；空标题兜个底。 */
function safeName(title) {
  const cleaned = String(title ?? '').replace(/[\\/:*?"<>|]/gu, '_').trim()
  return cleaned.length > 0 ? cleaned : '未命名'
}

/** 成品扉页/简介里能放的一句话：优先故事核的一句话故事，其次作者最初的点子。 */
function blurbOf(book) {
  const raw = String(book.idea?.data?.logline ?? book.seed ?? '').replace(/\s+/gu, ' ').trim()
  if (raw.length === 0) return ''
  return raw.length > 140 ? `${raw.slice(0, 140)}…` : raw
}

/** 章按卷分组：没有分卷信息就一整段（不加卷标题）。 */
function epubSections(finalized, volumes, volumeOf) {
  const asChapter = chapter => ({
    label: chapterLabel(chapter.n),
    title: String(chapter.title ?? '').trim(),
    body: stripLeadingTitle(chapter.mainText, chapter.n),
  })
  if (volumes.length < 2) return [{ title: '', chapters: finalized.map(asChapter) }]
  const sections = []
  for (const chapter of finalized) {
    const volume = volumeOf(chapter.n)
    const name = volume ? String(volume.title ?? '').trim() : ''
    const last = sections[sections.length - 1]
    if (last && last.title === name) last.chapters.push(asChapter(chapter))
    else sections.push({ title: name, chapters: [asChapter(chapter)] })
  }
  return sections
}

/** 打一本 epub 到 export/ 下。封面、目录、分卷、章文件都在 lib/epub.js 里。 */
async function writeEpub(book, { title, finalized, volumes, volumeOf, words }) {
  const data = packEpub({
    title,
    genre: String(book.meta?.genre ?? ''),
    blurb: blurbOf(book),
    sections: epubSections(finalized, volumes, volumeOf),
    counts: { chapters: finalized.length, words },
    // 同一本书反复导出要用同一个书号，阅读器那边才会认成「这本更新了」而不是新书
    identifier: book.dir,
    date: new Date(),
  })
  const folder = join(book.dir, 'export')
  await ensureDir(folder)
  const path = join(folder, `${safeName(title)}.epub`)
  await writeBytesAtomic(path, data)
  return { path, chapters: finalized.length, words, format: 'epub', bytes: data.length }
}

/**
 * 分卷信息：优先用 book.toml 里手写的 `[[structure.volumes]]`；
 * 没有就用章位表的「段」——作者本来就是按段排的，导出时按段分卷最贴近他的结构。
 */
export function volumesOf(book) {
  const hand = book.meta?.structure?.volumes
  if (Array.isArray(hand) && hand.length > 0) return hand.map(item => ({ title: String(item.title ?? ''), from: Number(item.from ?? 1), to: Number(item.to ?? 0) }))
  const segments = book.arc?.segments
  if (!Array.isArray(segments) || segments.length < 2) return []
  return segments.map(segment => ({ title: String(segment.name ?? ''), from: Number(segment.from ?? 0), to: Number(segment.to ?? 0) }))
}

/** 去掉正文自带的一级标题（导出时由外层统一加章号）。 */
function stripLeadingTitle(text, n) {
  const body = String(text ?? '').trim()
  const lines = body.split(/\r?\n/u)
  if (lines.length > 0 && /^#\s/u.test(lines[0])) {
    lines.shift()
    while (lines.length > 0 && lines[0].trim().length === 0) lines.shift()
  }
  return lines.join('\n').trim()
}

export function chapterPathOf(book, n, file) {
  return join(book.dir, 'chapters', chapterDir(n), file)
}

export function chapterFileName(n, title, format = 'md') {
  return `${pad(n)}-${String(title ?? 'untitled').replace(/[\\/:*?"<>|\s]+/gu, '_')}.${format}`
}
