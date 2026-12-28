/**
 * 质量基线测量：只回答“文本长什么样”，不回答“好不好”。
 *
 * 这些指标用于定位候选问题：对话比例、比喻数、否定短句数都不是质量判定。
 * 真正的读者价值必须由盲评给出；这里刻意不生成综合质量分。
 */
import { countProse, parseFrontmatter } from './util.js'

export const DRAMATIC_FIELDS = ['pov', 'goal', 'opposition', 'strategy', 'turn', 'cost', 'relationship_delta', 'end_pull']

const round = (value, digits = 4) => Number(Number(value ?? 0).toFixed(digits))
const mean = values => values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length

export function median(values) {
  const nums = [...values].filter(Number.isFinite).sort((a, b) => a - b)
  if (nums.length === 0) return 0
  const middle = Math.floor(nums.length / 2)
  return nums.length % 2 === 0 ? (nums[middle - 1] + nums[middle]) / 2 : nums[middle]
}

/** 去掉正文最前面的章标题，避免把工作标题算进可读字数。 */
export function stripChapterHeading(text) {
  const body = String(text ?? '')
  const lines = body.split(/\r?\n/u)
  if (lines.length > 0 && /^#{1,6}\s/u.test(lines[0])) lines.shift()
  return lines.join('\n').trim()
}

/** 对一段定稿正文做确定性测量。 */
export function measureText(text) {
  const raw = parseFrontmatter(String(text ?? '')).body
  const body = stripChapterHeading(raw)
  const chars = countProse(body)
  const paragraphs = body.split(/\n{1,}/u).map(item => item.trim()).filter(item => countProse(item) > 0)
  const sentences = body
    .split(/[。！？!?…]+/u)
    .map(item => item.trim())
    .filter(item => countProse(item) > 0)
  const sentenceLengths = sentences.map(item => countProse(item))
  const dialogue = body.match(/[「“"『][^」”"』\n]{2,}[」”"』]/gu) ?? []
  const dialogueChars = dialogue.reduce((sum, item) => sum + countProse(item), 0)
  const lastParagraph = paragraphs[paragraphs.length - 1] ?? ''
  const standaloneNegations = (body.match(/^不是[^\n]{0,60}$/gmu) ?? []).length
  const similes = (body.match(/仿佛|似乎|如同|宛如|好像|像/gu) ?? []).length

  return {
    chars,
    paragraphs: paragraphs.length,
    sentences: sentences.length,
    dialogueChars,
    dialogueRatio: chars > 0 ? round(dialogueChars / chars) : 0,
    dialogueTurns: dialogue.length,
    medianSentenceChars: round(median(sentenceLengths), 1),
    shortSentenceRatio: sentenceLengths.length > 0 ? round(sentenceLengths.filter(value => value <= 15).length / sentenceLengths.length) : 0,
    longSentenceRatio: sentenceLengths.length > 0 ? round(sentenceLengths.filter(value => value >= 35).length / sentenceLengths.length) : 0,
    standaloneNegations,
    similes,
    lastParagraphChars: countProse(lastParagraph),
    endsWithQuestion: /[？?]\s*$/u.test(lastParagraph),
    endOpenCue: /但|却|忽然|突然|还没|尚未|不知道|如果|原来|竟然|居然/u.test(lastParagraph),
  }
}

/** 章纲里八项戏剧契约定义了几项；缺项保持未知，不伪造。 */
export function dramaticCoverage(data = {}) {
  const defined = DRAMATIC_FIELDS.filter(field => {
    const value = data?.[field]
    return value !== undefined && value !== null && String(value).trim().length > 0
  })
  const missing = DRAMATIC_FIELDS.filter(field => !defined.includes(field))
  return { defined, missing, ratio: round(defined.length / DRAMATIC_FIELDS.length) }
}

/** 确定性等距采样：始终包含首尾，适合做盲评包。 */
export function selectBlindChapters(total, count = 5) {
  const last = Math.max(1, Math.round(Number(total) || 1))
  const wanted = Math.max(1, Math.round(Number(count) || 1))
  if (wanted === 1) return [1]
  if (wanted >= last) return Array.from({ length: last }, (_, index) => index + 1)
  const picked = new Set([1, last])
  for (let index = 1; index < wanted - 1; index += 1) {
    picked.add(Math.floor(1 + (last - 1) * index / (wanted - 1)))
  }
  for (let n = 1; picked.size < wanted && n <= last; n += 1) picked.add(n)
  return [...picked].sort((a, b) => a - b)
}

/** 汇总分布与计数，不生成综合质量分。 */
export function summarizeRows(rows = []) {
  const list = Array.isArray(rows) ? rows : []
  const reviewCounts = { pass: 0, warn: 0, blocked: 0, unknown: 0 }
  const seamCounts = {}
  let contractDefined = 0
  let contractMissing = 0
  for (const row of list) {
    const verdict = String(row.reviewOverall ?? 'unknown')
    if (Object.hasOwn(reviewCounts, verdict)) reviewCounts[verdict] += 1
    else reviewCounts.unknown += 1
    for (const code of row.seamCodes ?? []) seamCounts[code] = (seamCounts[code] ?? 0) + 1
    contractDefined += row.contract?.defined?.length ?? 0
    contractMissing += row.contract?.missing?.length ?? 0
  }
  return {
    chapters: list.length,
    chars: list.reduce((sum, row) => sum + (row.chars ?? 0), 0),
    avgDialogueRatio: round(mean(list.map(row => row.dialogueRatio ?? 0))),
    medianDialogueRatio: round(median(list.map(row => row.dialogueRatio ?? 0))),
    chaptersDialogueUnder5: list.filter(row => (row.dialogueRatio ?? 0) < 0.05).length,
    chaptersDialogueUnder15: list.filter(row => (row.dialogueRatio ?? 0) < 0.15).length,
    avgParagraphs: round(mean(list.map(row => row.paragraphs ?? 0)), 1),
    medianSentenceChars: round(median(list.map(row => row.medianSentenceChars ?? 0)), 1),
    shortSentenceRatio: round(mean(list.map(row => row.shortSentenceRatio ?? 0))),
    longSentenceRatio: round(mean(list.map(row => row.longSentenceRatio ?? 0))),
    standaloneNegations: list.reduce((sum, row) => sum + (row.standaloneNegations ?? 0), 0),
    similes: list.reduce((sum, row) => sum + (row.similes ?? 0), 0),
    weakAdverbs: list.reduce((sum, row) => sum + (row.weakAdverbs ?? 0), 0),
    cliches: list.reduce((sum, row) => sum + (row.cliches ?? 0), 0),
    emotionLabels: list.reduce((sum, row) => sum + (row.emotionLabels ?? 0), 0),
    longParagraphs: list.reduce((sum, row) => sum + (row.longParagraphs ?? 0), 0),
    contractDefined,
    contractMissing,
    reviewCounts,
    seamCounts,
  }
}

const pct = value => `${Math.round(Number(value ?? 0) * 100)}%`

/** 生成可读的 Markdown 基线；末尾必须保留指标限制。 */
export function renderBaselineMarkdown(report) {
  const summary = report.summary ?? {}
  const lines = [
    `# 质量基线 · ${report.book?.title ?? '未命名'}`,
    '',
    `- 源目录：\`${report.book?.dir ?? ''}\``,
    `- 定稿章：${summary.chapters ?? 0}`,
    `- 可读字数：${summary.chars ?? 0}`,
    `- 对话比例：平均 ${pct(summary.avgDialogueRatio)} / 中位 ${pct(summary.medianDialogueRatio)}`,
    `- 对话低于 5%：${summary.chaptersDialogueUnder5 ?? 0} 章；低于 15%：${summary.chaptersDialogueUnder15 ?? 0} 章`,
    `- 句长中位数：${summary.medianSentenceChars ?? 0} 字；短句占比 ${pct(summary.shortSentenceRatio)}；长句占比 ${pct(summary.longSentenceRatio)}`,
    `- 戏剧契约：已定义 ${summary.contractDefined ?? 0} 项 / 缺失 ${summary.contractMissing ?? 0} 项`,
    `- 审校分布：pass ${summary.reviewCounts?.pass ?? 0} / warn ${summary.reviewCounts?.warn ?? 0} / blocked ${summary.reviewCounts?.blocked ?? 0}`,
    '',
    '## 逐章指标',
    '',
    '| 章 | 字数 | 对话 | 句长中位 | 短句 | 比喻 | 否定短句 | 审校 | 契约 |',
    '|---:|---:|---:|---:|---:|---:|---:|---|---|',
  ]
  for (const row of report.chapters ?? []) {
    lines.push(`| ${row.n} | ${row.chars} | ${pct(row.dialogueRatio)} | ${row.medianSentenceChars} | ${pct(row.shortSentenceRatio)} | ${row.similes} | ${row.standaloneNegations} | ${row.reviewOverall ?? 'unknown'} | ${row.contract?.defined?.length ?? 0}/8 |`)
  }
  lines.push(
    '',
    '## 口径与限制',
    '',
    '- 这些指标描述文本形态，不是质量评分。',
    '- 对话低不一定是问题；动作场景可以很少对话，必须结合场景功能判断。',
    '- 比喻、否定短句、句长只用于发现风格疲劳，不能自动判错。',
    '- 戏剧契约覆盖为 0 表示旧章纲没有这些字段，不表示章节一定没有戏剧功能。',
    '- 审校 pass/warn 是流程结论，不等于读者评价。',
    '- 想看下一章、人物是否鲜明、修整成本，必须由盲评给出。',
    '',
  )
  return lines.join('\n')
}
