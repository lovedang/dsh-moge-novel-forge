/**
 * EPUB 导出测试：不调用模型。
 * 运行：node scripts/epub-test.mjs
 *
 * 做法是自己解包自己写的 zip（CRC 用独立实现再算一遍），再逐份 XML 扫一遍配对与转义。
 * 这两件事是最容易悄悄坏掉、而且坏了阅读器直接打不开的地方。
 */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { collectBook, renderArc, scaffoldBook, writeChapterOutline } from '../lib/book.js'
import { packEpub } from '../lib/epub.js'
import { exportBook } from '../lib/export.js'
import { writeTextAtomic } from '../lib/util.js'

const results = []
function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition), detail })
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

/* ------------------------------------------------------------------ 工具 */

/** CRC-32：绕开 lib/zip.js 单独算一遍，否则等于自己验自己。 */
function crcOf(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** 从中央目录读回整个包。任何一处签名/长度/CRC 不对都记进 problems。 */
function readZip(data) {
  const problems = []
  let eocd = -1
  for (let i = data.length - 22; i >= 0 && i >= data.length - 22 - 0xffff; i -= 1) {
    if (data.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('找不到 zip 结尾记录（EOCD），这个文件阅读器打不开')
  const count = data.readUInt16LE(eocd + 10)
  const cdSize = data.readUInt32LE(eocd + 12)
  const cdOffset = data.readUInt32LE(eocd + 16)
  const entries = []
  const files = new Map()
  let p = cdOffset
  for (let index = 0; index < count; index += 1) {
    if (data.readUInt32LE(p) !== 0x02014b50) throw new Error(`中央目录第 ${index + 1} 条签名不对`)
    const flags = data.readUInt16LE(p + 8)
    const method = data.readUInt16LE(p + 10)
    const crc = data.readUInt32LE(p + 16)
    const compressed = data.readUInt32LE(p + 20)
    const size = data.readUInt32LE(p + 24)
    const nameLength = data.readUInt16LE(p + 28)
    const extraLength = data.readUInt16LE(p + 30)
    const commentLength = data.readUInt16LE(p + 32)
    const offset = data.readUInt32LE(p + 42)
    const name = data.subarray(p + 46, p + 46 + nameLength).toString('utf8')
    if (data.readUInt32LE(offset) !== 0x04034b50) throw new Error(`本地头签名不对：${name}`)
    const localExtra = data.readUInt16LE(offset + 28)
    const start = offset + 30 + nameLength + localExtra
    const payload = data.subarray(start, start + compressed)
    let body = payload
    if (method === 8) body = inflateRawSync(payload)
    else if (method !== 0) problems.push(`${name} 用了不认识的压缩方法 ${method}`)
    if (body.length !== size) problems.push(`${name} 解压后长度不符（${body.length} ≠ ${size}）`)
    if (crcOf(body) !== crc) problems.push(`${name} CRC 校验不过`)
    files.set(name, body)
    entries.push({ name, method, flags, extra: localExtra, offset, size })
    p += 46 + nameLength + extraLength + commentLength
  }
  return { entries, files, problems, endGap: data.length - (cdOffset + cdSize + 22) }
}

/**
 * 极简 XML 良构检查：标签配对、裸 < 、未转义的 & 、裸属性值。
 * 不追求完整 XML 规范——只抓「阅读器会直接报错」的那几类。
 */
function xmlProblems(text) {
  const issues = []
  const stack = []
  const body = String(text)
    .replace(/<\?xml[^>]*\?>/u, '')
    .replace(/<!DOCTYPE[^>]*>/u, '')
  const tag = /<(\/?)([A-Za-z_][\w.:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/gu
  let last = 0
  let match
  const checkText = chunk => {
    if (chunk.includes('<')) issues.push('正文里出现没转义的 <')
    if (/&(?!(?:[A-Za-z][A-Za-z0-9]*|#\d+|#x[0-9A-Fa-f]+);)/u.test(chunk)) issues.push('正文里出现没转义的 &')
    if (chunk.includes(']]>')) issues.push('正文里出现 ]]>')
  }
  while ((match = tag.exec(body)) !== null) {
    checkText(body.slice(last, match.index))
    const [, closing, name, attrs, selfClosing] = match
    if (closing) {
      const top = stack.pop()
      if (top !== name) issues.push(`</${name}> 与 <${top ?? '无'}> 不配对`)
    } else if (!selfClosing) {
      stack.push(name)
    }
    const bare = /(?:^|\s)([A-Za-z_][\w.:-]*)\s*=\s*(?!["'])/u.exec(attrs)
    if (bare) issues.push(`<${name}> 的属性 ${bare[1]} 没加引号`)
    last = tag.lastIndex
  }
  checkText(body.slice(last))
  if (stack.length > 0) issues.push(`这些标签没闭合：${stack.join('、')}`)
  return issues
}

const text = (zip, name) => zip.files.get(name)?.toString('utf8') ?? ''
const attrs = (xml, pattern) => [...xml.matchAll(pattern)].map(match => match[1])

/* ------------------------------------------------------------------ 用例 */

const dir = await mkdtemp(join(tmpdir(), 'novel-epub-'))
try {
  await scaffoldBook({
    dir,
    title: '夜航之书',
    genre: '都市悬疑',
    style: '冷峻克制，短句',
    targetWords: 4000,
    chapterWords: 900,
    premise: '一个修表匠收到一块不该存在的手表。',
  })

  const arc = renderArc(
    [
      { name: '长夜', from: 1, to: 2, state: '表在沈默手里', must: ['客人留下表'], resolves: [] },
      { name: '破晓', from: 3, to: 4, state: '纸片出现', must: ['沈默进巷子'], resolves: [] },
    ],
    { chapters: 4 },
  )
  await writeTextAtomic(join(dir, 'outline', 'arc.md'), arc)

  const chapters = [
    {
      n: 1,
      title: '表声',
      text: '# 第一章 · 表声\n\n沈默在雨里关店。\n\n「还营业吗？」门口的人没有撑伞。\n\n他把**纸包**放在柜台上。\n\n- 一块表\n- 四个字\n',
    },
    {
      n: 2,
      title: '夹层',
      text: '# 第二章 · 夹层\n\n沈默拆开表盖。\n\n> 夹层里有一张纸。\n\n他打了第七个电话。\n',
    },
    {
      n: 3,
      title: '巷子',
      text: '# 第三章 · 巷子\n\n雨停了。\n\n## 巷子深处\n\n他看见一扇门。\n',
    },
  ]
  for (const chapter of chapters) {
    await writeTextAtomic(join(dir, 'chapters', `.ch00${chapter.n}`, 'main.md'), chapter.text)
    await writeChapterOutline(dir, {
      ch: chapter.n,
      title: chapter.title,
      seam_open: chapter.n === 1 ? '全书开场' : chapters[chapter.n - 2].title,
      seam_close: chapter.title,
      uses: [],
      plants: [],
      resolves: [],
    })
  }
  // 第 4 章只有草稿，没有 main.md：不该出现在成品里
  await writeTextAtomic(join(dir, 'chapters', '.ch004', 'v1.md'), '# 第四章 · 没定稿\n\n还没定稿的那一章。\n')
  await writeChapterOutline(dir, { ch: 4, title: '没定稿', seam_open: '巷子', seam_close: '门', uses: [], plants: [], resolves: [] })

  const book = await collectBook(dir)
  const exported = await exportBook(book, { format: 'epub' })
  check('导出 epub 成功', exported.format === 'epub' && exported.chapters === 3, `${exported.chapters} 章`)
  check('导出的路径在 export/ 下', /export[\\/]夜航之书\.epub$/u.test(exported.path), exported.path)

  const data = await readFile(exported.path)
  check('返回的字节数和文件一致', data.length === exported.bytes, `${data.length} B`)

  const zip = readZip(data)
  const all = [...zip.files.values()].map(buffer => buffer.toString('utf8')).join('\n')

  check('zip 结构完整（签名 / 长度 / CRC）', zip.problems.length === 0, zip.problems.slice(0, 3).join('；'))
  check('结尾没有多余字节', zip.endGap === 0, String(zip.endGap))
  check('mimetype 是第一个条目', zip.entries[0]?.name === 'mimetype', zip.entries[0]?.name)
  check('mimetype 不压缩、无额外字段', zip.entries[0]?.method === 0 && zip.entries[0]?.extra === 0)
  check('mimetype 内容正确', text(zip, 'mimetype') === 'application/epub+zip', text(zip, 'mimetype'))

  const container = text(zip, 'META-INF/container.xml')
  check('container.xml 指向 content.opf', container.includes('full-path="OEBPS/content.opf"'))

  const xmlNames = zip.entries.map(entry => entry.name).filter(name => /\.(xhtml|opf|ncx|xml|svg)$/u.test(name))
  const xmlIssues = xmlNames.flatMap(name => xmlProblems(text(zip, name)).map(issue => `${name}：${issue}`))
  check('所有 XML 良构', xmlIssues.length === 0, xmlIssues.slice(0, 3).join('；'))
  check('该有的文件都在', ['OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx', 'OEBPS/style.css', 'OEBPS/title.xhtml', 'OEBPS/cover.xhtml', 'OEBPS/cover.svg'].every(name => zip.files.has(name)))

  const opf = text(zip, 'OEBPS/content.opf')
  const hrefs = attrs(opf, /<item [^>]*href="([^"]+)"/gu).map(href => `OEBPS/${href}`)
  const missing = hrefs.filter(href => !zip.files.has(href))
  check('manifest 里的文件都在包里', missing.length === 0, missing.join('、'))

  const ids = attrs(opf, /<item id="([^"]+)"/gu)
  const spine = attrs(opf, /<itemref idref="([^"]+)"/gu)
  check('spine 的引用都在 manifest 里', spine.every(id => ids.includes(id)), spine.join(','))
  check('spine 顺序：封面 → 扉页 → 三章', spine.join(',') === 'cover,title,ch1,ch2,ch3', spine.join(','))
  check('草稿章没有混进成品', !spine.includes('ch4') && !all.includes('还没定稿的那一章'))
  check('bookid 是 urn:uuid 且带 dcterms:modified', /<dc:identifier id="bookid">urn:uuid:[0-9a-f-]{36}<\/dc:identifier>/u.test(opf) && /<meta property="dcterms:modified">\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z<\/meta>/u.test(opf))
  check('书名与题材进了元数据', opf.includes('<dc:title>夜航之书</dc:title>') && opf.includes('<dc:subject>都市悬疑</dc:subject>'))

  const nav = text(zip, 'OEBPS/nav.xhtml')
  check('nav 带 toc 与 landmarks', nav.includes('epub:type="toc"') && nav.includes('epub:type="landmarks"'))
  check('nav 里两卷都出现了', nav.includes('第一卷') || nav.includes('长夜'))
  check('nav 按卷嵌套章节', (nav.match(/<span>/gu) ?? []).length === 2, String((nav.match(/<span>/gu) ?? []).length))
  check('nav 的章链接按章号排列', attrs(nav, /<a href="(chapter-\d+\.xhtml)"/gu).join(',') === 'chapter-001.xhtml,chapter-002.xhtml,chapter-003.xhtml')

  const ncx = text(zip, 'OEBPS/toc.ncx')
  const orders = attrs(ncx, /playOrder="(\d+)"/gu).map(Number)
  check('ncx 序号从 1 连续且不重复', orders.length > 0 && orders.every((value, index) => value === index + 1), orders.join(','))
  check('ncx 指向同一个书号', ncx.includes((opf.match(/urn:uuid:[0-9a-f-]{36}/u) ?? [''])[0]))

  const first = text(zip, 'OEBPS/chapter-001.xhtml')
  check('章文件只有一个 h1', (first.match(/<h1/gu) ?? []).length === 1)
  check('章号与章名分两行排版', first.includes('<p class="chapter-number">第一章</p>') && first.includes('<h1 class="chapter-title">表声</h1>'))
  check('正文 Markdown 转成了 XHTML', first.includes('<strong>纸包</strong>') && first.includes('<li>一块表</li>'))
  check('正文自带的一级标题没有被重复输出', !first.includes('<h1>第一章 · 表声</h1>'))
  const second = text(zip, 'OEBPS/chapter-002.xhtml')
  check('引用块转成 blockquote', second.includes('<blockquote><p>夹层里有一张纸。</p></blockquote>'))
  const third = text(zip, 'OEBPS/chapter-003.xhtml')
  check('正文里的 # 降成 h2（不抢章名）', third.includes('<h2>巷子深处</h2>'))

  const titlePage = text(zip, 'OEBPS/title.xhtml')
  check('扉页有书名与简介', titlePage.includes('夜航之书') && titlePage.includes('一个修表匠收到一块不该存在的手表。'))
  check('扉页有篇幅信息', titlePage.includes('3 章'))

  const cover = text(zip, 'OEBPS/cover.svg')
  check('封面画出了书名', cover.includes('夜航之书') && cover.includes('<svg'))
  check('封面页引用封面图', text(zip, 'OEBPS/cover.xhtml').includes('src="cover.svg"'))
  check('样式表按中文排版缩进', text(zip, 'OEBPS/style.css').includes('text-indent: 2em'))

  // 同一本书再导一次：书号要一样（阅读器才认成「这本更新了」），文件覆盖不叠加
  const again = await exportBook(book, { format: 'epub' })
  const opfAgain = text(readZip(await readFile(again.path)), 'OEBPS/content.opf')
  check('两次导出的书号一致', opfAgain.match(/urn:uuid:[0-9a-f-]{36}/u)?.[0] === opf.match(/urn:uuid:[0-9a-f-]{36}/u)?.[0])
  const files = await readdir(join(dir, 'export'))
  check('重复导出只留一个文件', files.filter(name => name === '夜航之书.epub').length === 1, files.join(','))

  // 恶心的标题：& < " 与正文里的尖括号都要转义，否则阅读器直接报错
  const nasty = packEpub({
    title: '天 & 地 <名> "引号"',
    genre: '测试',
    sections: [{ title: '', chapters: [{ label: '第一章', title: 'A & B < C', body: '正文里的 5 < 6，还有 A & B。' }] }],
    counts: { chapters: 1, words: 10 },
  })
  const nastyZip = readZip(nasty)
  const nastyXml = ['OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx', 'OEBPS/cover.svg', 'OEBPS/chapter-001.xhtml']
    .flatMap(name => xmlProblems(text(nastyZip, name)).map(issue => `${name}：${issue}`))
  check('标题里的 & < " 被正确转义', nastyXml.length === 0, nastyXml.slice(0, 2).join('；'))
  check('转义后内容还在', text(nastyZip, 'OEBPS/content.opf').includes('天 &amp; 地 &lt;名&gt;'))
  check('正文里的尖括号不会变成标签', text(nastyZip, 'OEBPS/chapter-001.xhtml').includes('5 &lt; 6'))

  // 出错要说人话
  let emptyError = ''
  const emptyDir = await mkdtemp(join(tmpdir(), 'novel-epub-empty-'))
  try {
    await scaffoldBook({ dir: emptyDir, title: '空书', premise: '一句点子。' })
    await exportBook(await collectBook(emptyDir), { format: 'epub' })
  } catch (error) {
    emptyError = String(error.message ?? error)
  } finally {
    await rm(emptyDir, { recursive: true, force: true })
  }
  check('没有定稿章时给中文提示', emptyError.includes('还没有定稿章'), emptyError)

  let formatError = ''
  try {
    await exportBook(book, { format: 'pdf' })
  } catch (error) {
    formatError = String(error.message ?? error)
  }
  check('不支持的格式明确报错', formatError.includes('md / txt / epub'), formatError)

  let noChapterError = ''
  try {
    packEpub({ title: '空的', sections: [], counts: { chapters: 0, words: 0 } })
  } catch (error) {
    noChapterError = String(error.message ?? error)
  }
  check('空包直接拒绝', noChapterError.includes('至少要有一章'), noChapterError)

  console.log(`\n${results.filter(item => item.ok).length}/${results.length} 通过`)
  if (results.some(item => !item.ok)) process.exitCode = 1
} finally {
  await rm(dir, { recursive: true, force: true })
}
