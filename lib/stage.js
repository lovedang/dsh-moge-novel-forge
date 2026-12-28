/**
 * 墨阁 · 小说工坊 —— 一本书走到哪一步了。
 *
 * 五个阶段，全部从磁盘产物推断（book.toml 的 stage 只在「完本」时作为事实写入）：
 *
 *   seed       还没有点子
 *   idea       有点子，故事核还没成形（提问 → 方向 → 故事核）
 *   blueprint  故事核有了，蓝图没齐（总纲 / 章位表 / 世界设定），或等作者确认
 *   serial     连载中
 *   done       完本
 *
 * 这里只读、不调用模型，面板和工具都靠它回答两个问题：
 * 「现在在哪」和「下一步点什么」。
 */
import { join } from 'node:path'
import { finalizedCount, gateMode, ideaReady, nextChapterNumber, readStall, targetChapters } from './book.js'
import { listPending } from './pending.js'
import { readTextOr } from './util.js'

export const STAGES = ['seed', 'idea', 'blueprint', 'serial', 'done']

export const STAGE_LABELS = {
  seed: '点子',
  idea: '立项',
  blueprint: '蓝图',
  serial: '连载',
  done: '完本',
}

/** 蓝图需要的世界设定最少有哪几类卡。 */
export const CORE_WORLD_FOLDERS = ['characters', 'locations']

async function readJson(path) {
  const raw = await readTextOr(path, null)
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 立项过程的中间产物：提问与回答、三个方向与选择。 */
export async function readIdeation(dir) {
  const [interview, pitches] = await Promise.all([
    readJson(join(dir, 'outline', 'interview.json')),
    readJson(join(dir, 'outline', 'pitches.json')),
  ])
  return {
    interview: interview && Array.isArray(interview.questions) ? interview : null,
    pitches: pitches && Array.isArray(pitches.directions) ? pitches : null,
  }
}

export function blueprintParts(book) {
  const folders = new Set(book.bible.map(card => card.folder))
  return {
    master: book.master.trim().length > 0,
    arc: Boolean(book.arc && book.arc.segments.length > 0),
    world: CORE_WORLD_FOLDERS.every(folder => folders.has(folder)),
  }
}

/** 1..target 是否每一章都有定稿；只数 main.md 会被中间缺章骗过。 */
function hasFinalizedRange(book, total) {
  const done = new Set(book.chapters.filter(chapter => chapter.hasMain).map(chapter => chapter.n))
  for (let n = 1; n <= total; n += 1) if (!done.has(n)) return false
  return true
}

/**
 * @param {object} book collectBook() 的结果
 * @param {object} [extra]
 * @param {Array} [extra.pending] 未处理的待确认项
 * @param {object} [extra.ideation] readIdeation() 的结果
 */
export function inferStage(book, { pending = [], ideation = { interview: null, pitches: null }, stall = null } = {}) {
  const meta = book.meta
  const total = targetChapters(meta)
  const finalized = finalizedCount(book)
  const started = book.chapters.length > 0 || book.batches.length > 0
  const open = pending.filter(item => item.status === 'open')
  const parts = blueprintParts(book)
  const hasIdea = ideaReady(book.idea)
  const hasSeed = String(book.seed ?? '').trim().length > 0

  let stage
  // `book.toml` 里的 stage 只是「当时的结论」：作者之后可能把章数改大、或者撤回了某章的定稿。
  // 所以只有「真的写完了」才认 done，其余按当前文件重新推断。
  const reallyDone = started && finalized >= total && hasFinalizedRange(book, total)
  if (reallyDone) stage = 'done'
  else if (started) stage = 'serial'
  else if (!hasIdea) stage = hasSeed ? 'idea' : 'seed'
  else if (!parts.master || !parts.arc || !parts.world) stage = 'blueprint'
  else if (open.some(item => item.gate === 'outline' || item.gate === 'world')) stage = 'blueprint'
  else stage = 'serial'

  return {
    stage,
    label: STAGE_LABELS[stage],
    index: STAGES.indexOf(stage),
    totalChapters: total,
    finalized,
    nextChapter: nextChapterNumber(book),
    remaining: Math.max(0, total - finalized),
    parts: { seed: hasSeed, idea: hasIdea, ...parts },
    ideaStep: ideaStepOf({ hasSeed, hasIdea, ideation, meta }),
    pending: open.length,
    stall: stallOf(stall, book),
    next: stallOf(stall, book)
      ? {
          action: 'stalled',
          label: `第 ${stall.chapter} 章卡住了`,
          hint: '定稿反复过不去。看看这三条路怎么走。',
          chapter: Number(stall.chapter),
          reasons: Array.isArray(stall.reasons) ? stall.reasons.map(String) : [],
        }
      : nextAction({ stage, meta, book, open, parts, ideation, hasSeed, total, finalized }),
  }
}

/** 「卡住的章」只有在它还没定稿时才算数（作者可能已经用手改好、或已经定稿了）。 */
function stallOf(stall, book) {
  if (!stall || !(Number(stall.chapter) > 0)) return null
  const chapter = book.chapters.find(item => item.n === Number(stall.chapter))
  if (chapter?.hasMain) return null
  return {
    chapter: Number(stall.chapter),
    reasons: Array.isArray(stall.reasons) ? stall.reasons.map(String) : [],
    stalled: Boolean(stall.stalled),
    attempts: Number(stall.attempts) || 0,
    at: Number(stall.at) || 0,
  }
}

/** 立项内部走到哪一小步（面板的立项向导据此显示）。 */
function ideaStepOf({ hasSeed, hasIdea, ideation }) {
  if (hasIdea) return 'ready'
  if (!hasSeed) return 'seed'
  const interview = ideation.interview
  if (!interview) return 'interview'
  const answered = interview.answers && Object.keys(interview.answers).length > 0
  if (!answered && !interview.skipped) return 'answer'
  const pitches = ideation.pitches
  if (!pitches) return 'pitch'
  return 'choose'
}

/** 「下一步」按钮：永远只有一个，文案是作者能听懂的话。 */
function nextAction({ stage, meta, book, open, parts, ideation, hasSeed, total, finalized }) {
  // 「设定变更」类的确认不阻塞写作：它们留在箱子里，主按钮照常往下走。
  const blocking = open.filter(item => item.gate !== 'facts')
  if (blocking.length > 0 && stage !== 'seed' && stage !== 'idea') {
    const first = blocking[0]
    const passive = open.length - blocking.length
    // 按钮写「要做什么」，不写「你还有几件事」；顺便说清另外几项不挡路，免得和待确认箱的数字打架
    return {
      action: 'pending',
      label: `去确认这 ${blocking.length} 项`,
      // 标题就在右边的待确认箱里，这里只说「还有几项不挡路」，别重复
      hint: passive > 0 ? `另有 ${passive} 项设定变更，不挡着往下写。` : '',
      pendingId: first.id,
    }
  }
  if (stage === 'seed') return { action: 'seed', label: '写下你的点子', hint: '一句话就够：谁，遇到了什么事。' }
  if (stage === 'idea') {
    if (gateMode(meta, 'idea') === 'auto') return { action: 'foundation', label: '让墨阁替我立项', hint: '自动补全故事核、总纲和设定，过程中的假设会记下来给你看。' }
    const step = ideaStepOf({ hasSeed, hasIdea: false, ideation })
    if (step === 'interview') return { action: 'interview', label: '开始立项', hint: '墨阁先问你几个问题，点选即可。' }
    if (step === 'answer') return { action: 'answer', label: '回答几个问题', hint: `还差 ${(ideation.interview?.questions ?? []).length} 个问题就能看到方向。` }
    if (step === 'pitch') return { action: 'pitch', label: '看三个方向', hint: '根据你的回答给出三个不同走向。' }
    return { action: 'choose', label: '选一个方向', hint: '选定后生成故事核。' }
  }
  if (stage === 'blueprint') {
    const missing = [!parts.master ? '总纲' : '', !parts.arc ? '章位表' : '', !parts.world ? '世界设定' : ''].filter(Boolean)
    return { action: 'foundation', label: missing.length > 0 ? '搭建蓝图' : '开始写第一章', hint: missing.length > 0 ? `还缺：${missing.join('、')}。` : '蓝图已齐。' }
  }
  if (stage === 'done') return { action: 'export', label: '导出成书', hint: `全书 ${finalized} 章已定稿。` }
  const n = nextChapterNumber(book)
  const chapter = book.chapters.find(item => item.n === n)
  const drafted = Boolean(chapter && chapter.versions.length > 0)
  if (!drafted && gateMode(meta, 'draft') === 'manual') {
    const planned = Boolean(chapter?.outline) || book.batches.some(batch => batch.chapters.some(item => item.n === n))
    return planned
      ? { action: 'write-self', label: `写第 ${n} 章`, hint: '这一章由你执笔；写完保存，再让墨阁审校。', chapter: n }
      : { action: 'autopilot', label: `规划第 ${n} 章起的章纲`, hint: '先有章纲，再动笔。', chapter: n }
  }
  const left = total - finalized
  return {
    action: 'autopilot',
    label: finalized === 0 && !drafted ? '开始写第一章' : drafted ? `继续第 ${n} 章` : '接着写一章',
    hint: left <= 5 && left > 0 ? `还有 ${left} 章完本。` : `第 ${Math.min(n, total)} / ${total} 章。`,
    chapter: n,
  }
}

/** 一次读齐阶段所需的附加信息并推断。 */
export async function stageOf(dir, book) {
  const [pending, ideation, stall] = await Promise.all([listPending(dir), readIdeation(dir), readStall(dir)])
  return { ...inferStage(book, { pending, ideation, stall }), ideation, pendingItems: pending }
}
