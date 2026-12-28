#!/usr/bin/env node
/**
 * 质量基线 CLI：对定稿书计算可重复指标，并生成不含来源信息的盲评包。
 *
 *   node scripts/quality-baseline.mjs <bookDir...> --out docs/quality --packet docs/quality/blind-packet
 *
 * 不调用模型，不修改源书，不生成综合质量分。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { collectBook, targetChapters } from '../lib/book.js'
import { checkLedger, checkSeam, healthReport } from '../lib/gates.js'
import { dramaticCoverage, measureText, renderBaselineMarkdown, selectBlindChapters, stripChapterHeading, summarizeRows } from '../lib/quality.js'
import { scanProse } from '../lib/prose.js'
import { chapterDir, pad, parseFrontmatter, readTextOr, writeTextAtomic } from '../lib/util.js'
import { readFacts, readMap } from '../lib/world.js'
import { upstreamFingerprint } from '../lib/book.js'

function usage() {
  return [
    '用法：node scripts/quality-baseline.mjs <书目录...> [--out docs/quality] [--packet docs/quality/blind-packet]',
    '',
    '输出：',
    '  <out>/<slug>-baseline.json / .md',
    '  <out>/summary.md',
    '  <packet>/S01.md …',
    '  <packet>/README.md / scorecard.md',
    '  <out>/blind-manifest.json（盲评完成前不要打开）',
  ].join('\n')
}

function parseArgs(argv) {
  const books = []
  let out = 'docs/quality'
  let packet = null
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') return { help: true }
    if (arg === '--out') {
      out = argv[++index]
      if (!out) throw new Error('--out 后面要跟目录')
      continue
    }
    if (arg === '--packet') {
      packet = argv[++index]
      if (!packet) throw new Error('--packet 后面要跟目录')
      continue
    }
    if (arg.startsWith('--')) throw new Error(`不认识参数：${arg}`)
    books.push(resolve(arg))
  }
  if (books.length === 0) throw new Error('至少给一本书目录')
  return { books, out: resolve(out), packet: packet ? resolve(packet) : null }
}

async function readJsonOrNull(path) {
  const raw = await readTextOr(path, null)
  if (raw === null) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function slugOf(dir) {
  return String(basename(dir)).replace(/[^\w\u4e00-\u9fff.-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'book'
}

async function buildReport(bookDir) {
  const book = await collectBook(bookDir, { includeBibleBody: false, includeVersionText: false })
  const [facts, map, upstream] = await Promise.all([readFacts(bookDir), readMap(bookDir), upstreamFingerprint(bookDir)])
  const health = healthReport(book, { continuity: { facts, map }, upstream: { upstream } })
  const seams = checkSeam(book)
  const ledger = checkLedger(book)
  const seenEver = new Set()
  const rows = []

  for (const chapter of book.chapters.filter(item => item.hasMain && String(item.mainText ?? '').trim().length > 0)) {
    const text = String(chapter.mainText)
    const measured = measureText(text)
    const scan = scanProse(text, { targetWords: chapter.wordTarget || book.meta.chapter_words || 0 })
    const outlineData = chapter.outline?.path ? parseFrontmatter(await readTextOr(chapter.outline.path, '')).data : {}
    const review = await readJsonOrNull(join(bookDir, 'ledger', `review-ch${pad(chapter.n)}.latest.json`))
    const appeared = ledger.appearances.get(chapter.n) ?? []
    const newResources = appeared.filter(id => !seenEver.has(id))
    for (const id of appeared) seenEver.add(id)
    rows.push({
      n: chapter.n,
      title: chapter.title ?? '',
      ...measured,
      weakAdverbs: scan.stats.adverbs,
      cliches: scan.stats.cliches,
      emotionLabels: scan.stats.emotionLabels,
      longParagraphs: scan.issues.filter(issue => issue.code === 'LONG_PARAGRAPH').length,
      reviewOverall: review?.overall ?? 'unknown',
      reviewIssues: Array.isArray(review?.issues) ? review.issues.length : 0,
      contract: dramaticCoverage(outlineData),
      seamCodes: seams.filter(issue => issue.scope === `ch${pad(chapter.n)}`).map(issue => issue.code),
      newResources: newResources.length,
    })
  }

  const summary = summarizeRows(rows)
  return {
    book: {
      dir: bookDir,
      title: book.meta.title,
      genre: book.meta.genre,
      style: book.meta.style,
      targetWords: book.meta.target_words,
      chapterWords: book.meta.chapter_words,
      totalChapters: targetChapters(book.meta),
    },
    summary,
    health: {
      ok: health.ok,
      blocking: health.blocking,
      warn: health.findings.filter(issue => issue.severity === 'warn').length,
      info: health.findings.filter(issue => issue.severity === 'info').length,
      codes: health.findings.reduce((counts, issue) => ({ ...counts, [issue.code]: (counts[issue.code] ?? 0) + 1 }), {}),
    },
    chapters: rows,
  }
}

function shuffle(list, seed = 20261126) {
  const items = [...list]
  let state = seed >>> 0
  const random = () => {
    state += 0x6D2B79F5
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
  for (let index = items.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1))
    ;[items[index], items[other]] = [items[other], items[index]]
  }
  return items
}

async function buildBlindPacket(reports, packetDir, outDir) {
  await mkdir(packetDir, { recursive: true })
  const samples = []
  const manifest = []
  reports.forEach((report, bookIndex) => {
    const label = String.fromCharCode(65 + bookIndex)
    const finalized = report.chapters.map(row => row.n)
    const picked = selectBlindChapters(finalized.length, 5).map(index => finalized[index - 1])
    for (const [sampleIndex, n] of picked.entries()) {
      const row = report.chapters.find(item => item.n === n)
      if (!row) continue
      samples.push({
        id: `${label}-${String(sampleIndex + 1).padStart(2, '0')}`,
        bookLabel: label,
        chapter: n,
        title: row.title,
        dir: report.book.dir,
        bookTitle: report.book.title,
      })
    }
  })

  const shuffled = shuffle(samples)
  for (const [index, sample] of shuffled.entries()) {
    const code = `S${String(index + 1).padStart(2, '0')}`
    const source = await readFile(join(sample.dir, 'chapters', chapterDir(sample.chapter), 'main.md'), 'utf8')
    const body = stripChapterHeading(source)
    await writeTextAtomic(join(packetDir, `${code}.md`), `# 样本 ${code}\n\n${body}\n`)
    manifest.push({ sample: code, bookLabel: sample.bookLabel, chapter: sample.chapter, title: sample.title, dir: sample.dir, bookTitle: sample.bookTitle })
  }

  const readme = [
    '# 盲评样本',
    '',
    `共 ${samples.length} 个样本，顺序已打乱。每个样本只保留正文，不含书名、模型、审校结论、原始章号和来源路径。`,
    '',
    '## 读法',
    '',
    '1. 按 S01 → S15 顺序读，每读完一篇立刻填 scorecard，不要回头改前面的分数。',
    '2. 只凭阅读感受打分，不猜模型、不猜提示词、不比较文风是否一致。',
    '3. 完成后才可打开 `docs/quality/blind-manifest.json` 对照来源。',
    '',
    '## 评分',
    '',
    '- 继续读：1=不想继续，5=立刻想看下一段/下一章',
    '- 人物：1=分不清/记不住，5=声音与动机鲜明',
    '- 场景：1=没有张力或变化，5=有明确欲望、阻力、转折或代价',
    '- 文字：1=读起来费劲或像模板，5=自然、具体、有节奏',
    '',
    '分数不是综合质量分；请务必写“最想改的一处”。',
    '',
  ].join('\n')
  await writeTextAtomic(join(packetDir, 'README.md'), readme)

  const scorecard = [
    '# 盲评记分卡',
    '',
    '| 样本 | 继续读 1–5 | 人物 1–5 | 场景 1–5 | 文字 1–5 | 最想改的一处 |',
    '|---|---:|---:|---:|---:|---|',
    ...manifest.map(item => `| ${item.sample} |  |  |  |  |  |`),
    '',
    '## 整体',
    '',
    '- 最愿意继续读的三个样本：',
    '- 最想放弃的三个样本：',
    '- 你反复感到疲劳的是哪一类段落/章节：',
    '- 如果只改一处，你会改什么：',
    '',
  ].join('\n')
  await writeTextAtomic(join(packetDir, 'scorecard.md'), scorecard)
  await writeTextAtomic(join(outDir, 'blind-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

function renderSummary(reports) {
  const lines = [
    '# 三本真跑书 · 质量基线汇总',
    '',
    '> 这些指标描述文本形态，不是质量评分。审校结论与读者评价分开看。',
    '',
    '| 书 | 章 | 字数 | 对话均值 | 对话<5% | 对话<15% | 句长中位 | 契约定义 | pass/warn/blocked |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---|',
  ]
  for (const report of reports) {
    const s = report.summary
    lines.push(`| ${report.book.title} | ${s.chapters} | ${s.chars} | ${Math.round(s.avgDialogueRatio * 100)}% | ${s.chaptersDialogueUnder5} | ${s.chaptersDialogueUnder15} | ${s.medianSentenceChars} | ${s.contractDefined}/${s.contractDefined + s.contractMissing} | ${s.reviewCounts.pass}/${s.reviewCounts.warn}/${s.reviewCounts.blocked} |`)
  }
  lines.push('', '## 阅读门槛', '', '- 盲评未完成前，不能把任何指标差异解释为“质量提升”。', '- 当前章纲没有戏剧契约字段，因此契约覆盖为 0；这是 P2 要补的结构，不是对旧稿的自动差评。', '')
  return lines.join('\n')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(usage())
    return
  }
  await mkdir(options.out, { recursive: true })
  const reports = []
  for (const dir of options.books) {
    const report = await buildReport(dir)
    reports.push(report)
    const slug = slugOf(dir)
    await writeTextAtomic(join(options.out, `${slug}-baseline.json`), `${JSON.stringify(report, null, 2)}\n`)
    await writeTextAtomic(join(options.out, `${slug}-baseline.md`), renderBaselineMarkdown(report))
    console.log(`已测量《${report.book.title}》：${report.summary.chapters} 章，${report.summary.chars} 字`)
  }
  await writeTextAtomic(join(options.out, 'summary.md'), renderSummary(reports))
  if (options.packet) await buildBlindPacket(reports, options.packet, options.out)
  console.log(`报告目录：${options.out}`)
  if (options.packet) console.log(`盲评包：${options.packet}`)
}

main().catch(error => {
  console.error(error?.stack ?? error)
  process.exitCode = 1
})
