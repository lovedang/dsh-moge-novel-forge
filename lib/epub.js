/**
 * 墨阁 · 小说工坊 —— EPUB 3 打包。
 *
 * 一本中文小说落进阅读器需要的东西不多：封面、扉页、目录、每章一个 XHTML、
 * 一份样式表。这里就只做这些，够 Apple Books / 微信读书 / Kindle（经 Calibre）
 * 打开并排到书架上，不做插图、脚注、多媒体、DRM。
 *
 * 目录给两份：EPUB3 的 nav.xhtml 和新阅读器仍会读的 toc.ncx。
 * 字号、行高、正文首行缩进按中文排版来，阅读器用户仍可在自己那边改。
 *
 * 输入是「已经切好的章」而不是整本书——哪章算定稿、正文怎么去标题、
 * 怎么分卷，都由 export.js 决定；这里只负责包成书。
 */
import { createHash } from 'node:crypto'
import { packZip } from './zip.js'

const MIME = 'application/epub+zip'
const NS_EPUB = 'http://www.idpf.org/2007/ops'

/* ------------------------------------------------------------------ 转义 */

/** XML 文本节点：& < > 必须转，引号转了也不碍事。 */
export function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
}

/** XML 属性值：单双引号都转。 */
function escapeAttr(text) {
  return escapeXml(text).replace(/'/gu, '&#39;')
}

/* -------------------------------------------------------------- 行内标记 */

/** 把行内 Markdown 还原成 XHTML。先转义再加标签，所以正文里的 < 不会变成标签。 */
function inlineMarkup(text) {
  let out = escapeXml(text)
  out = out.replace(/`([^`]+)`/gu, '<code>$1</code>')
  out = out.replace(/\*\*([^*]+)\*\*/gu, '<strong>$1</strong>')
  out = out.replace(/~~([^~]+)~~/gu, '<del>$1</del>')
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/gu, '$1<em>$2</em>')
  return out
}

/** 中日韩字符与全角标点：折行拼接时不插空格。 */
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f\u2010-\u201f\u2026]/

/** 段落内的软换行合并：中文不加空格，西文加一个。 */
function joinLines(lines) {
  let text = ''
  for (const line of lines) {
    if (text.length === 0) {
      text = line
      continue
    }
    const left = text.slice(-1)
    const right = line.slice(0, 1)
    text += `${CJK.test(left) || CJK.test(right) ? '' : ' '}${line}`
  }
  return text
}

/**
 * 正文 Markdown → XHTML 片段。
 * 只认作者和模型真会用的那几种：段落、标题、引用、分隔线、列表、代码块、行内强调。
 */
export function markdownToXhtml(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/gu, '\n').split('\n')
  const out = []
  let paragraph = []
  let list = null
  let quote = []
  let fence = null

  const flushParagraph = () => {
    if (paragraph.length === 0) return
    out.push(`<p>${inlineMarkup(joinLines(paragraph))}</p>`)
    paragraph = []
  }
  const flushList = () => {
    if (!list) return
    out.push(`<${list.tag}>${list.items.map(item => `<li>${inlineMarkup(item)}</li>`).join('')}</${list.tag}>`)
    list = null
  }
  const flushQuote = () => {
    if (quote.length === 0) return
    out.push(`<blockquote>${quote.map(item => `<p>${inlineMarkup(item)}</p>`).join('')}</blockquote>`)
    quote = []
  }
  const flushAll = () => {
    flushParagraph()
    flushList()
    flushQuote()
  }

  for (const raw of lines) {
    const line = raw.trimEnd()

    if (fence !== null) {
      if (/^\s*```/u.test(line)) {
        out.push(`<pre><code>${escapeXml(fence.join('\n'))}</code></pre>`)
        fence = null
      } else {
        fence.push(raw)
      }
      continue
    }
    if (/^\s*```/u.test(line)) {
      flushAll()
      fence = []
      continue
    }
    if (line.trim().length === 0) {
      flushAll()
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/u.exec(line)
    if (heading) {
      flushAll()
      // 章名已经在文档头上占了 h1；正文里的 # 与 ## 都是「这一章里的小节」，一律 h2 起，
      // 再深（### 以上）按原文层次往下排，最深 h6。
      const level = Math.min(6, Math.max(2, heading[1].length))
      out.push(`<h${level}>${inlineMarkup(heading[2].trim())}</h${level}>`)
      continue
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/u.test(line)) {
      flushAll()
      out.push('<hr/>')
      continue
    }
    const bullet = /^\s*[-*+]\s+(.*)$/u.exec(line)
    if (bullet) {
      flushParagraph()
      flushQuote()
      if (!list || list.tag !== 'ul') {
        flushList()
        list = { tag: 'ul', items: [] }
      }
      list.items.push(bullet[1].trim())
      continue
    }
    const ordered = /^\s*\d+[.)]\s+(.*)$/u.exec(line)
    if (ordered) {
      flushParagraph()
      flushQuote()
      if (!list || list.tag !== 'ol') {
        flushList()
        list = { tag: 'ol', items: [] }
      }
      list.items.push(ordered[1].trim())
      continue
    }
    const quoted = /^\s*>\s?(.*)$/u.exec(line)
    if (quoted) {
      flushParagraph()
      flushList()
      quote.push(quoted[1].trim())
      continue
    }

    flushList()
    flushQuote()
    paragraph.push(line.trim())
  }

  if (fence !== null && fence.length > 0) out.push(`<pre><code>${escapeXml(fence.join('\n'))}</code></pre>`)
  flushAll()
  return out.join('\n')
}

/* ---------------------------------------------------------------- 结构件 */

function xhtmlDocument({ title, body, lang = 'zh-CN', bodyClass = '' }) {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="${NS_EPUB}" xml:lang="${lang}" lang="${lang}">
<head>
<meta charset="utf-8"/>
<title>${escapeXml(title)}</title>
<link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body${bodyClass ? ` class="${bodyClass}"` : ''}>
${body}
</body>
</html>
`
}

/** 中文排版的样式表。阅读器里用户还能再调字号与行距。 */
function stylesheet() {
  return `@charset "utf-8";

body {
  margin: 0 6%;
  padding: 1.2em 0;
  font-family: serif;
  line-height: 1.75;
  text-align: justify;
  color: #141414;
}
p { margin: 0 0 0.55em; text-indent: 2em; }
h1, h2, h3, h4, h5, h6 { font-weight: 600; line-height: 1.45; text-indent: 0; margin: 1.4em 0 0.8em; }
blockquote { margin: 1em 1.6em; color: #454545; }
hr { border: 0; border-top: 1px solid #d0d0d0; margin: 1.6em 2em; }
ul, ol { margin: 0 0 0.8em 1.6em; padding: 0; }
li { margin: 0.2em 0; text-indent: 0; }
pre { white-space: pre-wrap; font-size: 0.9em; background: #f5f5f4; padding: 0.8em; }
code { font-family: monospace; }

.chapter-head { margin: 2em 0 1.6em; text-align: center; }
.chapter-number { margin: 0 0 0.3em; text-indent: 0; font-size: 0.9em; letter-spacing: 0.2em; color: #787878; }
.chapter-title { margin: 0; font-size: 1.45em; letter-spacing: 0.06em; }

.title-page { text-align: center; margin-top: 28%; }
.book-title { font-size: 2em; letter-spacing: 0.14em; margin: 0 0 1em; }
.book-blurb { margin: 0 1.4em 1.8em; font-size: 0.95em; line-height: 1.9; color: #555; text-indent: 0; }
.book-meta { margin: 0; font-size: 0.85em; letter-spacing: 0.08em; color: #8a8a8a; text-indent: 0; }

body.cover { margin: 0; padding: 0; }
body.cover img { display: block; width: 100%; height: auto; margin: 0; }
`
}

/** 按字数切行（供封面用），按码点切，不会把 emoji 劈开。 */
function wrapTitle(text, perLine, maxLines) {
  const chars = Array.from(String(text ?? '').trim() || '未命名')
  const lines = []
  for (let index = 0; index < chars.length && lines.length < maxLines; index += perLine) {
    lines.push(chars.slice(index, index + perLine).join(''))
  }
  if (chars.length > perLine * maxLines) {
    const last = Array.from(lines[maxLines - 1])
    last[last.length - 1] = '…'
    lines[maxLines - 1] = last.join('')
  }
  return lines
}

/**
 * 封面：没有图，用 SVG 排一张〔深底、书名居中、下压题材〕的简洁封面。
 * 阅读器不认 SVG 封面时也能靠扉页交代清楚是哪本书。
 */
function coverSvg({ title, genre }) {
  const lines = wrapTitle(title, 7, 3)
  const size = lines.length >= 3 ? 108 : lines.length === 2 ? 124 : 144
  const lineHeight = size * 1.36
  const centerY = 880
  const startY = centerY - ((lines.length - 1) * lineHeight) / 2
  const titleNodes = lines
    .map((line, index) => `<text x="600" y="${Math.round(startY + index * lineHeight)}" font-family="serif" font-size="${size}" fill="#f4f1e9" text-anchor="middle" letter-spacing="8">${escapeXml(line)}</text>`)
    .join('\n  ')
  const genreText = String(genre ?? '').trim()
  const genreNode = genreText
    ? `<text x="600" y="1552" font-family="serif" font-size="38" fill="#a8a5a0" text-anchor="middle" letter-spacing="14">${escapeXml(genreText)}</text>`
    : ''
  const ruleY = Math.round(startY + lines.length * lineHeight - lineHeight * 0.12)
  return `<?xml version="1.0" encoding="utf-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1800" viewBox="0 0 1200 1800">
  <rect width="1200" height="1800" fill="#1b1b1f"/>
  <rect x="96" y="96" width="1008" height="1608" fill="none" stroke="#5d5d67" stroke-width="2"/>
  ${titleNodes}
  <line x1="440" y1="${ruleY}" x2="760" y2="${ruleY}" stroke="#8d8a84" stroke-width="2"/>
  ${genreNode}
</svg>
`
}

function containerXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`
}

function chapterFile(index) {
  return `chapter-${String(index + 1).padStart(3, '0')}.xhtml`
}

/** 章节标题：有标题就两行（章号、章名），没标题就一行。 */
function chapterBody(chapter) {
  const label = String(chapter.label ?? '').trim()
  const name = String(chapter.title ?? '').trim()
  const head = name
    ? `<header class="chapter-head">\n<p class="chapter-number">${escapeXml(label)}</p>\n<h1 class="chapter-title">${escapeXml(name)}</h1>\n</header>`
    : `<header class="chapter-head">\n<h1 class="chapter-title">${escapeXml(label)}</h1>\n</header>`
  const body = markdownToXhtml(chapter.body)
  return `<section epub:type="chapter" class="chapter">
${head}
${body}
</section>`
}

/** 目录用的显示名：`第一章 表声`。 */
function chapterHeading(chapter) {
  const label = String(chapter.label ?? '').trim()
  const name = String(chapter.title ?? '').trim()
  return name ? `${label} ${name}` : label
}

/**
 * 扉页 oebps/title.xhtml 内容。
 * 只放读者该看的：书名、一句简介、题材、篇幅。文风与写作要求不往成品里塞。
 */
function titlePageBody(input) {
  const { title, genre, blurb, counts } = input
  const facts = []
  if (String(genre ?? '').trim()) facts.push(String(genre).trim())
  if (counts.chapters > 0) facts.push(`${counts.chapters} 章`)
  if (counts.words > 0) facts.push(`约 ${counts.words.toLocaleString('zh-CN')} 字`)
  const parts = [
    '<section epub:type="titlepage" class="title-page">',
    `<h1 class="book-title">${escapeXml(title)}</h1>`,
  ]
  if (String(blurb ?? '').trim()) parts.push(`<p class="book-blurb">${escapeXml(blurb)}</p>`)
  if (facts.length > 0) parts.push(`<p class="book-meta">${escapeXml(facts.join(' · '))}</p>`)
  parts.push('</section>')
  return parts.join('\n')
}

/**
 * 章节按分卷分组之后的骨架（供 package 文档与两份目录共用）。
 * @returns {Array<{title:string, chapters:Array<{file:string, heading:string}>}>}
 */
function groupSections(input) {
  const sections = Array.isArray(input.sections) && input.sections.length > 0
    ? input.sections
    : [{ title: '', chapters: input.chapters ?? [] }]
  let index = 0
  return sections.map(section => {
    const chapters = (section.chapters ?? []).map(chapter => {
      const item = { file: chapterFile(index), heading: chapterHeading(chapter), chapter }
      index += 1
      return item
    })
    return { title: String(section.title ?? '').trim(), chapters }
  })
}

function navXhtml(input, groups, firstFile) {
  const entries = groups
    .filter(group => group.chapters.length > 0)
    .map(group => {
      const links = group.chapters
        .map(item => `<li><a href="${escapeAttr(item.file)}">${escapeXml(item.heading)}</a></li>`)
        .join('\n')
      if (!group.title) return links
      return `<li><span>${escapeXml(group.title)}</span>\n<ol>\n${links}\n</ol>\n</li>`
    })
    .join('\n')
  const body = `<nav epub:type="toc" id="toc">
<h1>目录</h1>
<ol>
${entries}
</ol>
</nav>
<nav epub:type="landmarks" id="landmarks" hidden="hidden">
<h2>导览</h2>
<ol>
<li><a epub:type="cover" href="cover.xhtml">封面</a></li>
<li><a epub:type="titlepage" href="title.xhtml">扉页</a></li>
<li><a epub:type="bodymatter" href="${escapeAttr(firstFile)}">正文</a></li>
</ol>
</nav>`
  return xhtmlDocument({ title: '目录', body, lang: input.lang })
}

function ncx(input, groups, uuid) {
  let order = 0
  const points = []
  for (const group of groups) {
    if (group.chapters.length === 0) continue
    // 有卷名的这一层自己占一个序号，所以要在展开子项之前先取号
    const parent = group.title ? (order += 1) : 0
    const children = group.chapters.map(item => {
      order += 1
      return `<navPoint id="np${order}" playOrder="${order}"><navLabel><text>${escapeXml(item.heading)}</text></navLabel><content src="${escapeAttr(item.file)}"/></navPoint>`
    })
    if (parent === 0) {
      points.push(children.join('\n'))
      continue
    }
    points.push(`<navPoint id="np${parent}" playOrder="${parent}"><navLabel><text>${escapeXml(group.title)}</text></navLabel><content src="${escapeAttr(group.chapters[0].file)}"/>
${children.join('\n')}
</navPoint>`)
  }
  const depth = groups.some(group => group.title && group.chapters.length > 0) ? 2 : 1
  return `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="${input.lang}">
<head>
<meta name="dtb:uid" content="urn:uuid:${uuid}"/>
<meta name="dtb:depth" content="${depth}"/>
<meta name="dtb:totalPageCount" content="0"/>
<meta name="dtb:maxPageNumber" content="0"/>
</head>
<docTitle><text>${escapeXml(input.title)}</text></docTitle>
<navMap>
${points.join('\n')}
</navMap>
</ncx>
`
}

function contentOpf(input, groups, uuid, modified) {
  const items = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '<item id="style" href="style.css" media-type="text/css"/>',
    '<item id="cover-image" href="cover.svg" media-type="image/svg+xml" properties="cover-image"/>',
    '<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>',
    '<item id="title" href="title.xhtml" media-type="application/xhtml+xml"/>',
  ]
  const spine = ['<itemref idref="cover"/>', '<itemref idref="title"/>']
  let index = 0
  for (const group of groups) {
    for (const item of group.chapters) {
      const id = `ch${index + 1}`
      items.push(`<item id="${id}" href="${escapeAttr(item.file)}" media-type="application/xhtml+xml"/>`)
      spine.push(`<itemref idref="${id}"/>`)
      index += 1
    }
  }
  const metadata = [
    `<dc:identifier id="bookid">urn:uuid:${uuid}</dc:identifier>`,
    `<dc:title>${escapeXml(input.title)}</dc:title>`,
    `<dc:language>${escapeXml(input.lang)}</dc:language>`,
  ]
  if (String(input.genre ?? '').trim()) metadata.push(`<dc:subject>${escapeXml(String(input.genre).trim())}</dc:subject>`)
  if (String(input.blurb ?? '').trim()) metadata.push(`<dc:description>${escapeXml(String(input.blurb).trim())}</dc:description>`)
  if (String(input.author ?? '').trim()) metadata.push(`<dc:creator>${escapeXml(String(input.author).trim())}</dc:creator>`)
  metadata.push(`<meta property="dcterms:modified">${modified}</meta>`)
  return `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${input.lang}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
${metadata.map(line => `  ${line}`).join('\n')}
</metadata>
<manifest>
${items.map(line => `  ${line}`).join('\n')}
</manifest>
<spine toc="ncx">
${spine.map(line => `  ${line}`).join('\n')}
</spine>
</package>
`
}

/** 书的唯一标识：同一本书反复导出要用同一个 id，读者那边才认成同一本（更新而不是新建）。 */
function bookUuid(input) {
  const seed = `${input.identifier ?? ''}\n${input.title ?? ''}`
  const hex = createHash('sha1').update(seed, 'utf8').digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/* ------------------------------------------------------------------ 出口 */

/**
 * 拼出 EPUB 里的每一个文件（按写入顺序）。测试与排查用它，不必先解压。
 *
 * @param {{
 *   title:string, genre?:string, blurb?:string, author?:string, lang?:string,
 *   sections:Array<{title:string, chapters:Array<{label:string,title:string,body:string}>}>,
 *   counts?:{chapters:number, words:number}, identifier?:string, date?:Date
 * }} input
 * @returns {Array<{name:string, text?:string, data?:Buffer, store?:boolean}>}
 */
export function epubEntries(input) {
  const book = {
    lang: String(input.lang ?? 'zh-CN'),
    title: String(input.title ?? '').trim() || '未命名',
    genre: String(input.genre ?? '').trim(),
    blurb: String(input.blurb ?? '').trim(),
    author: String(input.author ?? '').trim(),
    sections: Array.isArray(input.sections) ? input.sections : [],
    counts: { chapters: Number(input.counts?.chapters ?? 0), words: Number(input.counts?.words ?? 0) },
    identifier: String(input.identifier ?? ''),
  }
  const chapters = book.sections.flatMap(section => section?.chapters ?? [])
  if (chapters.length === 0) throw new Error('EPUB 里至少要有一章定稿正文')
  if (chapters.length > 60000) throw new Error(`章数太多（${chapters.length}），单个 EPUB 最多 6 万章`)

  const groups = groupSections(book)
  const uuid = bookUuid(book)
  const at = input.date instanceof Date && Number.isFinite(input.date.getTime()) ? input.date : new Date()
  const modified = `${at.toISOString().slice(0, 19)}Z`
  const firstFile = groups.find(group => group.chapters.length > 0)?.chapters[0]?.file ?? 'title.xhtml'

  const entries = [
    // mimetype 必须是第一个、不压缩、不带额外字段，否则阅读器不认
    { name: 'mimetype', text: MIME, store: true },
    { name: 'META-INF/container.xml', text: containerXml() },
    { name: 'OEBPS/content.opf', text: contentOpf({ ...book, lang: book.lang }, groups, uuid, modified) },
    { name: 'OEBPS/style.css', text: stylesheet() },
    { name: 'OEBPS/cover.svg', text: coverSvg({ title: book.title, genre: book.genre }) },
    {
      name: 'OEBPS/cover.xhtml',
      text: xhtmlDocument({
        title: `《${book.title}》`,
        body: `<div class="cover"><img src="cover.svg" alt="《${escapeAttr(book.title)}》封面"/></div>`,
        lang: book.lang,
        bodyClass: 'cover',
      }),
    },
    {
      name: 'OEBPS/title.xhtml',
      text: xhtmlDocument({ title: book.title, body: titlePageBody(book), lang: book.lang }),
    },
    { name: 'OEBPS/nav.xhtml', text: navXhtml(book, groups, firstFile) },
    { name: 'OEBPS/toc.ncx', text: ncx(book, groups, uuid) },
  ]

  let index = 0
  for (const group of groups) {
    for (const item of group.chapters) {
      entries.push({
        name: `OEBPS/${chapterFile(index)}`,
        text: xhtmlDocument({ title: item.heading, body: chapterBody(item.chapter), lang: book.lang }),
      })
      index += 1
    }
  }
  return entries
}

/**
 * @param {Parameters<typeof epubEntries>[0]} input
 * @returns {Buffer}
 */
export function packEpub(input) {
  const entries = epubEntries(input)
  return packZip(entries.map(entry => ({ name: entry.name, data: entry.text, store: entry.store === true })), {
    date: input.date instanceof Date ? input.date : new Date(),
  })
}

export const EPUB_MIME = MIME
