/**
 * 墨阁 · 智能入口（阶段 1 MVP）
 *
 * 这里只负责「把作者的一句话变成可确认的意图/草稿」——纯函数，不落盘、不替作者拍板。
 * 面板的 /ai/intent 与 /ai/assist 调用它，结果交给作者确认后再走既有保存/运行入口。
 */
import { narrativeCapacity } from './length-policy.js'
import { normalizeEvidenceChain, normalizeSceneTypes, SCENE_TYPE_VOCAB } from './narrative.js'

const clip = (value, max) => String(value ?? '').trim().slice(0, max)

export function authorRules(meta) {
  const raw = Array.isArray(meta?.author_rules) ? meta.author_rules : []
  return raw.map(item => clip(item, 400)).filter(Boolean).slice(0, 30)
}

export function authorRulesBlock(meta) {
  const rules = authorRules(meta)
  if (rules.length === 0) return ''
  return `## 作者的长期要求（这本书一直生效，优先遵守）\n${rules.map(rule => `- ${rule}`).join('\n')}`
}

/* ------------------------------------------------------------ 本次运行意图 */

export function buildIntentPrompt({ meta, request = '', next = 1, finalized = 0, total = 0, mode = 'auto', perCall = 3 } = {}) {
  const system = `你是「墨阁」的写作运行意图解析器。只把作者的话解析成 JSON，不执行写作，不替作者做结构决定。

## 当前这本书
 《${meta?.title ?? '未命名'}》· ${meta?.genre ?? '未定'} · 文风：${meta?.style ?? '未定'} · 已定稿 ${finalized} 章 / 目标 ${total} 章 · 下一章第 ${next} 章 · 创作方式 ${mode === 'auto' ? '全自动' : mode === 'review' ? '审核式（遇到人工关口会停）' : '共写'} · 单次最多推进 ${perCall} 章。

${authorRulesBlock(meta)}

## 只能使用这些字段
- action: "run"（作者要开始/继续写作）或 "other"（提问、闲聊、与本次运行无关）
- chapters: 整数 1–${perCall}，本次写几章；作者只是说「继续/开始/下一步」时用 1
- all: true 表示连续推进直到完本；此时不要用 chapters
- stopAt: 绝对章号（写到第几章就停），与 all:true 一起用
- holdFinalize: true = 作者明确说先别定稿 / 只写草稿 / 停在定稿前
- skipReview: true = 作者明确说这次不审校
- force: true = 作者明确说「强制定稿 / 不管审校直接定」（平时绝不自动设）
- instruction: 作者对这次写作的额外要求（文风、节奏、内容、审校口径等），保留原话，最多 300 字
- remember: true = 作者明确说「以后都这样 / 以后一直」
- summary: 一句中文说明（会显示给作者）
- notes: 最多两条需要提醒作者的事（可选数组）

## 解析约定
- 「连写三章 / 再写两章 / 写 3 章」→ chapters: N；若 N 大于单次上限 ${perCall}，改用 all:true + stopAt: ${next}+N-1。
- 「一直写 / 写到完本 / 全部写完」→ all:true，不设 stopAt。
- 「写到第 20 章 / 写够 20 章」→ all:true + stopAt:20（这是绝对章号）。若与当前进度冲突，写进 notes。
- 「先别定稿 / 只要草稿」→ holdFinalize:true；「跳过审校 / 不用审」→ skipReview:true。
- 「审校严一点 / 章末用具体动作收尾 / 对话多一点」→ 放进 instruction，不要映射成不存在的开关。
- 作者只是提问、否定、或与开始写作无关 → action:"other"，summary 用人话回应；不要胡编运行参数。
- 不确定的地方宁可不猜，写进 notes。

只输出 JSON 对象，不要解释、不要代码围栏：
{"action":"run","chapters":1,"all":false,"stopAt":null,"holdFinalize":false,"skipReview":false,"force":false,"instruction":"","remember":false,"summary":"","notes":[]}`

  return { system, user: `作者的话：${clip(request, 500)}` }
}

const noteList = value => (Array.isArray(value) ? value.map(item => clip(item, 160)).filter(Boolean).slice(0, 2) : [])

/** 服务器侧的归一化与摘要：模型的输出只能当建议，数字/范围/相互冲突都按这里收口。 */
export function normalizeRunIntent(value, { next = 1, finalized = 0, total = 0, mode = 'auto', perCall = 3 } = {}) {
  const raw = value && typeof value === 'object' ? value : {}
  const start = Math.max(1, Math.round(Number(next) || 1))
  const cap = Math.max(1, Math.round(Number(perCall) || 3))
  const notes = noteList(raw.notes)
  if (raw.action === 'other') {
    return { action: 'other', summary: clip(raw.summary, 240) || '这句话没听出是想开始写作。换个说法试试，或者直接用下面的详细设置。', notes }
  }
  let all = raw.all === true
  let requestedChapters = Math.round(Number(raw.chapters) || 0)
  let chapters = requestedChapters >= 1 ? Math.min(requestedChapters, cap) : 0
  let stopAt = Number.isFinite(Number(raw.stopAt)) && Number(raw.stopAt) > 0 ? Math.round(Number(raw.stopAt)) : null
  if (stopAt !== null && stopAt < start) {
    notes.push(`第 ${stopAt} 章已经写过了；现在下一章是第 ${start} 章。`)
    return { action: 'other', summary: `第 ${stopAt} 章已经写过了，现在该从第 ${start} 章往下写。`, notes }
  }
  if (stopAt !== null) all = true
  if (requestedChapters > cap && stopAt === null) {
    all = true
    stopAt = start + requestedChapters - 1
    chapters = 0
    notes.push(`单次最多推进 ${cap} 章：这次改为连续写到第 ${stopAt} 章，每轮最多 ${cap} 章。`)
  }
  if (all) chapters = 0
  if (!all && chapters <= 0) chapters = 1
  let instruction = clip(raw.instruction, 400)
  let force = raw.force === true
  let skipReview = raw.skipReview === true
  if (force) {
    skipReview = true
    notes.push('会越过审校门禁强制定稿；只应在你明确要求时使用。')
  }
  if (raw.holdFinalize === true && raw.force === true) notes.push('「先别定稿」与「强制定稿」冲突，已按定稿处理。')
  const holdFinalize = raw.force === true ? false : raw.holdFinalize === true
  if (raw.remember === true && instruction.length === 0) notes.push('没说具体要长期保留哪些要求；只按本次处理。')
  const remember = raw.remember === true && instruction.length > 0

  let summary
  if (all && stopAt !== null) summary = `从第 ${start} 章开始，连续写到第 ${stopAt} 章`
  else if (all) summary = `从第 ${start} 章开始，一直写到全书完本；遇到人工关口或预算上限会停下等你`
  else summary = `从第 ${start} 章开始写 ${chapters} 章`
  if (holdFinalize) summary += '；这次先停在定稿前，不把草稿写进正文'
  if (skipReview && !force) summary += '；这次跳过审校'
  if (force) summary += '；这次强制定稿'
  if (instruction) summary += `；额外要求：${clip(instruction, 100)}`
  if (mode === 'review' && all) summary += '（当前是审核式：每个关口仍会停下来等你确认）'

  return { action: 'run', chapters: all ? 0 : chapters, all, stopAt, holdFinalize, skipReview, force, instruction, remember, summary, notes }
}

/* ------------------------------------------------------------ 章纲起草 */

export function buildOutlineDraftPrompt({ meta, chapter, total = 0, master = '', rolling = '', existing = {}, previous = '', instruction = '' } = {}) {
  const capacity = narrativeCapacity(meta?.chapter_words)
  const span = (lo, hi) => (hi > lo ? `${lo}–${hi}` : `${lo}`)
  const system = `你是「墨阁」的结构编辑。为下面这一章写一版可直接开写的章纲（戏剧契约 + 节拍/场面/证据链 + 开收束接缝），只输出 JSON 对象，不要解释、不要代码围栏。

## 输出字段
- summary: 本章梗概，2–3 句话、**不超过 ${capacity.summaryChars} 字**（按目标字数算）：只写本章主目标、一次转折和代价，不提前写后续，不把多条支线结局都塞进来
- goal: 主角这一章要达成/失败的一件事（能在一章内发生）
- opposition: 挡着他的具体人、限制或代价（不要写天气/情绪）
- turn: 从哪一刻起不再按原计划走（能定位到一个动作或一句发现）
- cost: 他为推进真的付出了什么
- seam_open: 本章开场承接的状态/画面（1句、≤60字）：从上一章结尾的动作或处境接住，别复述上一章，不新增场景
- seam_close: 本章结束必须**已经发生**的收束画面/状态（1–2个动作、≤60字）：一个最终可见画面 + 必须状态，不写“她明白了/终于决定”这类抽象判词，不罗列多人下场或多个后续；要能落到 goal/turn/cost 的结果
- beats: ${span(2, capacity.beats)} 个短节拍，**每条≤80字**（只写关键动作/发现，不展开成整段正文，必须有收束拍）
- scene_types: ${span(1, capacity.scenes)} 个，从 ${SCENE_TYPE_VOCAB.join('、')} 里选
- evidence_chain: ${span(0, capacity.chains)} 条 {clue, inference, conclusion}；有推理/查证/认出/揭示时必须写，推断要有中间步骤（不能把 conclusion 换个说法），纯过场可为空数组。**clue/inference/conclusion 各≤90字**，只写短句，不抄整段对白或长描写

本章容量：目标 ${Number(meta?.chapter_words) || 0} 字，最多 ${capacity.scenes} 场关键戏 / ${capacity.beats} 个节拍 / ${capacity.chains} 条证据链。超出容量会被规划校验退回；短章只推进一个目标、一次反转。
**草案也要自洽**：goal/turn/cost 的数字与时序不能互相矛盾（例如抄到第五个名字原件散尽，就不能又要求从同一原件完整抄下七个）；同一物有多份（如抄本分两份）要写清每份在哪、谁持有、怎么交接。写不下就把支线留给下一章，不要新增设定。
**输出要紧凑**：摘要2–3句，各字段一两句，整份 JSON 尽量控制在约1000个中文字内；这是给作者点“采用”的草案，不是正文。放不下时先缩短 beats、接缝和 evidence_chain，不要截断 JSON。

每一项都用中文、具体、可拍成戏。已有章纲是作者的意思：除非作者要求改写，否则保留它的方向，只把空项补全、把含糊处说具体。不要新增重大设定，不要提前写后面的剧情。

${authorRulesBlock(meta)}`

  const showExisting = (key, value) => {
    if (key === 'beats' && Array.isArray(value)) return value.map(item => clip(item, 200)).filter(Boolean).join('｜')
    if (key === 'scene_types' && Array.isArray(value)) return value.join(' / ')
    if (key === 'evidence_chain' && Array.isArray(value)) return value.map(item => `线索：${item?.clue ?? ''}→推断：${item?.inference ?? ''}→结论：${item?.conclusion ?? ''}`).join('；')
    return clip(value, 1200)
  }
  const existingLines = ['summary', 'goal', 'opposition', 'turn', 'cost', 'seam_open', 'seam_close', 'beats', 'scene_types', 'evidence_chain']
    .filter(key => existing?.[key] !== undefined && existing?.[key] !== null && showExisting(key, existing[key]).trim().length > 0)
    .map(key => `- ${key}: ${showExisting(key, existing[key])}`)
    .join('\n')
  const user = [
    `## 这本书`,
    `《${meta?.title ?? '未命名'}》· ${meta?.genre ?? '未定'} · 文风：${meta?.style ?? '未定'} · 第 ${chapter} 章 / 目标 ${total} 章`,
    master ? `## 总纲（节选）\n${clip(master, 2800)}` : '',
    rolling ? `## 前情摘要（节选）\n${clip(rolling, 1200)}` : '',
    previous ? `## 上一章信息\n${clip(previous, 1000)}` : '',
    existingLines ? `## 这一章已有的章纲（尽量保留，可提到更具体）\n${existingLines}` : '（这一章还没有章纲。）',
    instruction ? `## 作者对这一版的要求\n${clip(instruction, 500)}` : '',
    `只输出 JSON 对象：{"summary":"","goal":"","opposition":"","turn":"","cost":"","seam_open":"","seam_close":"","beats":[""],"scene_types":[""],"evidence_chain":[{"clue":"","inference":"","conclusion":""}]}`,
  ]
    .filter(Boolean)
    .join('\n\n')
  return { system, user }
}

const OUTLINE_KEYS = ['summary', 'goal', 'opposition', 'turn', 'cost']

export function normalizeOutlineDraft(value) {
  const raw = value && typeof value === 'object' ? value : {}
  const fields = {}
  for (const key of OUTLINE_KEYS) fields[key] = clip(raw[key], 2000)
  if (!OUTLINE_KEYS.some(key => fields[key].length > 0)) return null
  for (const key of ['seam_open', 'seam_close']) {
    if (typeof raw[key] !== 'string') continue
    const seam = clip(raw[key], 500)
    if (seam) fields[key] = seam
  }
  const beatsRaw = Array.isArray(raw.beats) ? raw.beats : typeof raw.beats === 'string' ? raw.beats.split(/\r?\n+/u) : []
  const beats = beatsRaw.map(item => clip(item, 200)).filter(Boolean).slice(0, 6)
  if (beats.length > 0) fields.beats = beats
  const sceneTypes = normalizeSceneTypes(raw.scene_types)
  if (sceneTypes.length > 0) fields.scene_types = sceneTypes.slice(0, 4)
  const evidence = normalizeEvidenceChain(raw.evidence_chain)
    .filter(item => item.clue && item.inference && item.conclusion)
    .slice(0, 4)
  if (evidence.length > 0) fields.evidence_chain = evidence
  return fields
}

/**
 * 0.53：AI 章纲草稿在作者点「采用」之前就提示容量/接缝问题。
 * 返回人话警告数组；空数组 = 未发现结构性超限。只量数量与长度，不判语义。
 */
export function outlineDraftWarnings(fields, chapterWords = 0) {
  const capacity = narrativeCapacity(chapterWords)
  const warnings = []
  const chars = value => [...String(value ?? '').replace(/\s+/gu, ' ').trim()].length
  const summaryLength = chars(fields?.summary)
  if (summaryLength > capacity.summaryChars) warnings.push(`梗概 ${summaryLength} 字 > ${capacity.summaryChars} 字`)
  if (Array.isArray(fields?.beats) && fields.beats.length > capacity.beats) warnings.push(`节拍 ${fields.beats.length} 条 > ${capacity.beats} 条`)
  if (Array.isArray(fields?.scene_types) && fields.scene_types.length > capacity.scenes) warnings.push(`场面类型 ${fields.scene_types.length} 个 > ${capacity.scenes} 个`)
  if (Array.isArray(fields?.evidence_chain) && fields.evidence_chain.length > capacity.chains) warnings.push(`证据链 ${fields.evidence_chain.length} 条 > ${capacity.chains} 条`)
  const seamOpenLength = chars(fields?.seam_open)
  if (seamOpenLength > 60) warnings.push(`开场接缝 ${seamOpenLength} 字 > 建议 60 字`)
  const seamCloseLength = chars(fields?.seam_close)
  if (seamCloseLength > 60) warnings.push(`收束接缝 ${seamCloseLength} 字 > 建议 60 字`)
  return warnings
}

/* ------------------------------------------------------------ 局部文字编辑 */

const EDIT_ACTIONS = {
  rewrite: '按作者的要求改写下面这段文字：保留原有事实、人名、时间与信息量，只调整表达或作者指定的地方。',
  polish: '润色下面这段文字：把抽象情绪改成具体的动作、感官或留白；去掉套话、重复和解释腔，但不要改变事实和情节。',
  expand: '扩写下面这段文字：增加具体的动作、感官细节或有信息量的对话，让它更有现场感；不要把篇幅涨到两倍以上，不要新增设定事实或改变结局。',
  shorten: '精简下面这段文字：删掉重复、解释和空转的句子，保留所有关键事实、动作与转折；目标约原长的 60%–75%。',
  draft: '根据上下文和作者要求，写一版这段内容；不要解释你在做什么。',
}

export function buildEditPrompt({ meta, action = 'rewrite', text = '', instruction = '', context = '' } = {}) {
  const lead = EDIT_ACTIONS[action] ?? EDIT_ACTIONS.rewrite
  const system = `你是「墨阁」的局部文字编辑。只处理作者给你的这一段或这一项，不改动其它内容，不引入与已有设定冲突的新信息。

## 这次要做什么
${lead}

## 铁律
- 直接输出修改后的文本，不要解释、不要前言、不要引号包裹、不要 markdown 代码围栏。
- 保持原文的视角、时态、人名与事实；不确定的小事实保持原样，不自行新增设定。
- 作者的明确要求优先。

${authorRulesBlock(meta)}`
  const body = clip(text, 12000)
  const user = [
    `## 这本书`,
    `《${meta?.title ?? '未命名'}》· ${meta?.genre ?? '未定'} · 文风：${meta?.style ?? '未定'}`,
    context ? `## 所在位置与上下文（只作参考，不要改写它）\n${clip(context, 2500)}` : '',
    instruction ? `## 作者的要求\n${clip(instruction, 500)}` : '',
    body ? `## 原文（只改这一段）\n${body}` : '## 原文\n（这里是空的：请根据上下文和作者要求写一版）',
    '只输出改后的文本本身。',
  ]
    .filter(Boolean)
    .join('\n\n')
  return { system, user }
}

/** 去掉模型偶尔爱加的代码围栏/前后空白；只有包着整段时才剥。 */
export function cleanEditResult(text) {
  let value = String(text ?? '').trim()
  const fenced = /^```[^\n]*\n([\s\S]*?)\n```$/u.exec(value)
  if (fenced) value = fenced[1].trim()
  return value
}

export const CANONICAL_EDIT_ACTIONS = Object.keys(EDIT_ACTIONS)
