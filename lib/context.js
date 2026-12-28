/**
 * 墨阁 · 小说工坊 —— 写前背包（给写手的一次性上下文）。
 *
 * 对应墨阁 `internal/novel/context.go`：按固定顺序拼装、按预算截断，
 * 让写手「只写该写的这一段」，而不是凭记忆自由发挥。
 *
 * 顺序（越靠前越不会被牺牲）：
 *   1 章纲（含接缝锚点）      2 本章出场资源卡      3 上一章结尾原文
 *   4 近批滚动摘要            5 卷级摘要            6 文风基准
 *   7 行文红线                8 批次状态
 */
import { arcPosition, targetChapters } from './book.js'
import { renderMindBrief } from './minds.js'
import { pad, tailBytes, tailParagraphs, truncate, truncateBytes } from './util.js'
import { WEAK_ADVERBS } from './prose.js'
import { evidenceChainText, normalizeEvidenceChain, normalizeSceneTypes } from './narrative.js'

export const PACK_BUDGET = {
  compass: 1500,
  storySoFar: 1500,
  outline: 2400,
  cardsTotal: 7000,
  cardEach: 1400,
  previousTail: 1200,
  happened: 800,
  rolling: 1600,
  rollingVolume: 800,
  handoff: 1800,
  canon: 3400,
  stateHistory: 1500,
  overusedHabits: 700,
  related: 1800,
  minds: 4200,
  styleAnchor: 900,
  rules: 700,
  authorNotes: 1200,
  referenceEvidence: 1600,
  seriesCanon: 2400,
}

/**
 * @param {object} book collectBook() 的结果（bible 需含 body）
 * @param {number} n 章号
 * @param {object} [options]
 * @returns {{text:string, blocks:Array<{name:string,bytes:number,truncated:boolean}>}}
 */
export function buildContextPack(book, n, options = {}) {
  const budget = { ...PACK_BUDGET, ...(options.budget ?? {}) }
  const rules = options.rules ?? {}
  const blocks = []

  const compass = renderCompass(book, n)
  if (compass.length > 0) blocks.push(block('本书指南针', compass, budget.compass))

  const plan = findPlan(book, n)
  const nameOf = id => String(book.bible.find(card => card.id === id)?.data?.name ?? id)
  const outlineText = plan ? renderPlan(plan, n, nameOf) : '（本章还没有章纲：先写章纲，再写正文。）'
  blocks.push(block('章纲', outlineText, budget.outline))

  const cardIds = plan ? [...new Set([...(plan.uses ?? []), ...(plan.plants ?? []), ...(plan.resolves ?? [])])] : []
  const cardText = renderCards(book, cardIds, budget)
  if (cardText.length > 0) blocks.push(block('本章出场资源', cardText, budget.cardsTotal))

  // 全书前情只取最近的部分：更早的事已经被后面的段落承接，写手要的是「怎么走到这儿的」。
  const soFar = String(book.storySoFar ?? '').trim()
  // 传完整原文给 block：截断与 rawBytes/truncated 都只由 block 一处决定，manifest 才忠实。
  if (soFar.length > 0) blocks.push(block('全书前情（从开头到现在，越靠后越近）', soFar, budget.storySoFar, { tail: true }))

  const previous = book.chapters.find(chapter => chapter.n === n - 1)
  if (previous) {
    const source = previous.mainText ?? previousTailOfLatestVersion(previous)
    if (source) blocks.push(block(`上一章（ch${pad(n - 1)}）结尾原文`, tailParagraphs(source, 2), budget.previousTail))
  }

  // 上一章「已经发生过」的事实：不让写手把响过的钟再敲一次、签过的字再签一次。
  // 实跑里两次被打回都是这个毛病，而审校靠的正是言行史与变更日志——现在就摆在写手面前。
  const happened = renderHappened(book, n - 1, options.facts ?? [])
  if (happened.length > 0) blocks.push(block(`上一章（ch${pad(n - 1)}）已经发生的事（别再让它发生一次）`, happened, budget.happened))
  if (options.canonText) blocks.push(block('当前正史状态（由卡片与事实生成的唯一状态投影）', options.canonText, budget.canon))
  if (options.stateHistory) blocks.push(block('当前正史状态·焦点变更时间线（正史是本章开头状态；本章正文可写出新的合法交接/变化）', options.stateHistory, budget.stateHistory))
  if (options.overusedHabits) blocks.push(block('近章用滥的动作/口癖（不是禁词；本章换具体动作、对白或留白）', options.overusedHabits, budget.overusedHabits))
  if (options.relatedChapters) blocks.push(block('相关历史章节（按实体/伏笔/关键词检索）', options.relatedChapters, budget.related))

  if (book.rolling && book.rolling.body.trim().length > 0) {
    blocks.push(block(`近批滚动摘要（覆盖到 ch${pad(book.rolling.covered)}）`, book.rolling.body.trim(), budget.rolling, { tail: true }))
  }
  if (options.handoff) blocks.push(block('上一批交接与不可逆事项', options.handoff, budget.handoff, { tail: true }))
  if (book.rollingVolume && book.rollingVolume.body.trim().length > 0) {
    blocks.push(block('卷级摘要', book.rollingVolume.body.trim(), budget.rollingVolume))
  }

  if (Array.isArray(options.minds) && options.minds.length > 0) {
    const brief = renderMindBrief(options.minds, { budgetBytes: budget.minds, role: 'writer' })
    if (brief.length > 0) blocks.push(block(`角色视界（截至 ch${pad(Number(options.mindChapter) || 0)} 定稿）`, brief, budget.minds))
  }

  const styleText = renderStyle(book, options.styleAnchor, n)
  if (styleText.length > 0) blocks.push(block('文风基准', styleText, budget.styleAnchor))

  blocks.push(block('行文红线（系统会确定性扫描）', renderRules(rules), budget.rules))
  // 作者手记越靠后越新（“最新要求”在末尾）：必须保留尾段，不能按开头截掉最新几段。
  if (options.authorNotes) blocks.push(block('作者手记（notes/tuning.md，长期有效）', options.authorNotes, budget.authorNotes, { tail: true }))
  if (options.seriesCanon) blocks.push(block('系列正史（冻结读集，只准使用这一版）', options.seriesCanon, budget.seriesCanon))
  if (options.referenceEvidence) blocks.push(block('参考素材证据（非正史·仅参考）', options.referenceEvidence, budget.referenceEvidence))

  const batch = book.batches.find(item => item.chapters.some(chapter => chapter.n === n))
  if (batch) {
    blocks.push(
      block(
        '批次状态',
        `当前批次 ${batch.id}（${batch.status}），本章是其中第 ${batch.chapters.findIndex(chapter => chapter.n === n) + 1}/${batch.chapters.length} 章。同批其它章的梗概：\n${batch.chapters
          .filter(chapter => chapter.n !== n)
          .map(chapter => `- ch${pad(chapter.n)}：${chapter.summary || '（无梗概）'}`)
          .join('\n')}`,
        700,
      ),
    )
  }
  if (Array.isArray(options.signals) && options.signals.length > 0) {
    const lines = options.signals
      .filter(signal => signal?.message)
      .map(signal => `- ${signal.message}${signal.hint ? `（当时建议：${signal.hint}）` : ''}`)
    if (lines.length > 0) blocks.push(block('上一章留下的提醒（参考，不是待改的正文）', lines.join('\n'), 900))
  }

  const text = blocks.map(item => `<${item.name}>\n${item.value}\n</${item.name}>`).join('\n\n')
  // value 留给上下文总线写哈希/清单用；对外仍是同一份 text。
  return {
    text,
    blocks: blocks.map(({ name, value, bytes, truncated, rawBytes, budgetBytes, overBudget }) => ({
      name, value, bytes, truncated, rawBytes, budgetBytes, overBudget,
    })),
  }
}

/**
 * 返修用的“写前事实底稿”：只取本章出场资源卡、上一章已发生事实、前情/滚动摘要、
 * 批次状态与上一章提醒。返修以前只有审校问题清单+正文，没有这些，改起来容易拿旧设定/重复已发生动作。
 * 复用 buildContextPack 的同一份来源与预算，避免重新拼一套会漂移的上下文。
 */
export function buildRevisionReference(book, n, options = {}) {
  const pack = buildContextPack(book, n, { ...options, minds: [] })
  const keep = block => block.name === '章纲'
    || block.name === '本书指南针'
    || block.name === '本章出场资源'
    || block.name.startsWith('全书前情')
    || block.name.startsWith('当前正史状态')
    || block.name.startsWith('近章用滥的动作')
    || block.name.startsWith('相关历史章节')
    || block.name.startsWith('上一批交接')
    || (block.name.startsWith('上一章（ch') && block.name.includes('已经发生的事'))
    || block.name.startsWith('近批滚动摘要')
    || block.name === '卷级摘要'
    || block.name === '批次状态'
    || block.name.startsWith('上一章留下的提醒')
  return pack.blocks.filter(keep).map(block => `### ${block.name}\n${block.value}`).join('\n\n')
}

// 这些块在 ContextBus 里是 pinned/必保：不能先在这里静默截断，再让 manifest 事后猜测“原本超没超预算”。
// 超预算就完整保留并在 manifest 标 overBudget/pinnedViolations，由调用方看见。
const PACK_PINNED_NAMES = new Set(['本书指南针', '章纲', '文风基准', '行文红线（系统会确定性扫描）'])

function block(name, value, limit, { tail = false } = {}) {
  const raw = String(value ?? '').trim()
  const preserve = PACK_PINNED_NAMES.has(name) || name.startsWith('角色视界') || name.startsWith('当前正史状态') || name.startsWith('上一批交接')
  const limited = preserve ? raw : tail ? tailBytes(raw, limit) : truncateBytes(raw, limit)
  const rawBytes = Buffer.byteLength(raw, 'utf8')
  const bytes = Buffer.byteLength(limited, 'utf8')
  return {
    name,
    value: limited,
    bytes,
    rawBytes,
    budgetBytes: limit,
    truncated: !preserve && limited !== raw,
    overBudget: preserve && limit > 0 && rawBytes > limit,
  }
}

function findPlan(book, n) {
  const chapter = book.chapters.find(item => item.n === n)
  if (chapter?.outline) return chapter.outline
  for (const batch of book.batches) {
    const planned = batch.chapters.find(item => item.n === n)
    if (planned) return planned
  }
  return null
}

/**
 * 章纲块。接缝单独占三行、写明「要让人亲眼看到」，是因为实跑里打回的原因一半在这里：
 * 写手把 close 写成了「他准备去查」「他意识到要动手」，形态对了、事情没发生，审校只能判不通过。
 * uses 用「名字（id）」显示：只给 id 的话，写手还得回头去资源卡里对一遍谁是谁。
 */
function renderPlan(plan, n, nameOf = id => id) {
  const listed = ids =>
    (ids ?? []).map(id => {
      const name = nameOf(id)
      return name && name !== id ? `${name}（${id}）` : id
    })
  const contract = [
    plan.goal ? `- 目标（他这一章想达成的事）：${plan.goal}` : '',
    plan.opposition ? `- 阻碍（挡着他的具体人 / 规矩 / 代价）：${plan.opposition}` : '',
    plan.turn ? `- 转折（从哪一刻起不再按计划走）：${plan.turn}` : '',
    plan.cost ? `- 代价（他为推进付出了什么）：${plan.cost}` : '',
  ].filter(Boolean)
  const sceneTypes = normalizeSceneTypes(plan.scene_types)
  const evidence = normalizeEvidenceChain(plan.evidence_chain)
  return [
    `第 ${n} 章${plan.title ? ` · ${plan.title}` : ''}`,
    plan.summary ? `梗概：${plan.summary}` : plan.body ? plan.body.trim().slice(0, 1200) : '',
    contract.length > 0
      ? `戏剧契约（每一句都要落到正文里，别只写成叙述者的总结）：\n${contract.join('\n')}`
      : '',
    sceneTypes.length > 0 ? `场面类型：${sceneTypes.join(' / ')}` : '',
    evidence.length > 0 ? `证据链（正文必须写出线索、中间推断、结论；不能跳步）：\n${evidenceChainText(evidence)}` : '',
    '接缝：',
    `- 上一章收在：${plan.seam_open || '（承接上一章结尾）'}`,
    `- 这一章必须收在：${plan.seam_close || '（未定义——先去补章纲）'}`,
    '  最后那一段要让人亲眼看到这件事发生。停在「他准备去」「他意识到要」等于没写到。',
    `uses（必须在场）：${listed(plan.uses).join('、') || '—'}`,
    `plants（本章埋下）：${listed(plan.plants).join('、') || '—'}`,
    `resolves（本章回收）：${listed(plan.resolves).join('、') || '—'}`,
  ]
    .filter(Boolean)
    .join('\n')
}

const FIELD_TEXT = { location: '去了', status: '状态变成', owner: '东西到了', faction: '归属变成', aliases: '又叫' }

/**
 * 第 n 章「已经发生的事」：变更日志（谁去了哪、谁死了、东西到了谁手里）+ 言行史里那一行。
 * 只取这一章的、最多 10 条：写手要的是「别重复」，不是复述整章。
 */
function renderHappened(book, n, facts) {
  if (!(n > 0)) return ''
  const cards = new Map(book.bible.map(card => [card.id, card]))
  const nameOf = id => String(cards.get(String(id))?.data?.name ?? id ?? '')
  const lines = []
  for (const entry of Array.isArray(facts) ? facts : []) {
    if (Number(entry?.chapter) !== n || entry.undone || entry.superseded) continue
    const label = FIELD_TEXT[entry.field] ?? entry.field ?? '变化'
    const from = entry.from ? `${nameOf(entry.from)} → ` : ''
    lines.push(`- ${nameOf(entry.card)} ${label}：${from}${nameOf(entry.to) || entry.to || '（无）'}`)
  }
  const mark = new RegExp(`^[-*]\\s*第\\s*${n}\\s*章\\s*[：:]\\s*(.+)$`, 'u')
  for (const card of book.bible) {
    if (card.folder !== 'characters' || !card.body) continue
    for (const line of String(card.body).split('\n')) {
      const hit = mark.exec(line.trim())
      if (hit) lines.push(`- ${String(card.data?.name ?? card.id)}：${hit[1].trim()}`)
    }
  }
  return [...new Set(lines)].slice(0, 10).join('\n')
}

function renderCards(book, ids, budget) {
  const cards = book.bible.filter(card => ids.includes(card.id))
  const nameOf = id => String(book.bible.find(card => card.id === id)?.data?.name ?? id)
  const missing = ids.filter(id => !cards.some(card => card.id === id))
  const lines = []
  for (const card of cards) {
    const head = `### ${card.id} · ${card.data.name ?? ''}（${labelOf(card.kind)}）`
    const fields = [
      card.data.status ? `状态：${card.data.status}` : '',
      card.data.state ? `现状：${card.data.state}` : '',
      card.data.owner ? `持有者：${nameOf(card.data.owner)}` : '',
      card.data.importance ? `重要度：${card.data.importance}` : '',
      card.data.plant_chapter ? `埋设：ch${pad(card.data.plant_chapter)}` : '',
      card.data.plan_resolve_chapter ? `计划回收：ch${pad(card.data.plan_resolve_chapter)}` : '',
      card.data.scope ? `范围：${card.data.scope}` : '',
      card.data.kind ? `线型：${card.data.kind}` : '',
      card.data.truth_group ? `真伪组：${card.data.truth_group}` : '',
      card.data.truth_value ? `真伪值：${card.data.truth_value}` : '',
      card.data.truth_status ? `真伪状态：${card.data.truth_status}` : '',
    ].filter(Boolean)
    if (card.folder === 'characters') {
      const voice = String(card.data.voice ?? bodySection(card.body, '语言习惯')).replace(/\s+/gu, ' ').trim()
      const motive = String(card.data.agency ?? bodySection(card.body, '动机')).replace(/\s+/gu, ' ').trim()
      if (voice) fields.push(`声口：${truncate(voice, 100)}`)
      if (motive) fields.push(`想要：${truncate(motive, 90)}`)
    }
    const body = compactCardBody(card.body, budget.cardEach)
    lines.push([head, fields.join(' · '), body].filter(Boolean).join('\n'))
  }
  if (missing.length > 0) lines.push(`### 缺失的卡（正文里别硬造）\n${missing.join('、')}`)
  const affiliations = renderAffiliations(book, cards)
  if (affiliations.length > 0) lines.push(affiliations)
  return truncate(lines.join('\n\n'), budget.cardsTotal)
}

function bodySection(body, title) {
  const match = new RegExp(`(?:^|\\n)##\\s*${title}\\s*\\r?\\n([\\s\\S]*?)(?=\\r?\\n##\\s|$)`, 'u').exec(String(body ?? ''))
  return match ? match[1].trim() : ''
}

/** 取文本末尾不超过 maxBytes 的部分，并从一个段落开头切起。 */
function compactCardBody(body, limit) {
  const text = String(body ?? '')
    // 言行史优先：它是写手对齐人物语气最有用的一段
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
  return truncate(text, limit)
}

function renderStyle(book, anchorChars = 600, n = null) {
  const style = book.meta?.style ?? ''
  // 只从“本章之前”找文风锚点：审校/返修旧章时不能拿本章自己或更后面的章当“上一章开头”。
  const latest = [...book.chapters]
    .filter(chapter => n === null || n === undefined || Number(chapter.n) < Number(n))
    .sort((a, b) => Number(a.n) - Number(b.n))
    .reverse()
    .find(chapter => chapter.hasMain || chapter.versions.length > 0)
  const anchorText = latest ? (latest.mainText ?? previousTailOfLatestVersion(latest) ?? '').slice(0, anchorChars) : ''
  const lines = []
  if (style && style !== '待定') lines.push(`本书文风：${style}`)
  if (anchorText.trim().length > 0) lines.push(`上一章开头（叙事距离与句长以此为基准，不要复述内容）：\n${anchorText.trim()}`)
  return lines.join('\n\n')
}

function renderRules(rules) {
  const adverbBudget = Number(rules.adverbBudget ?? 5)
  return [
    `1. 不留占位符：[待补充]、TODO、此处省略、xxx 一个都不许出现。`,
    `2. 万能副词预算：${WEAK_ADVERBS.join('/')} 合计 ≤${adverbBudget} 处。`,
    `3. 情绪不贴标签：「感到愤怒」改成生理反应 + 微动作；不写「心中暗道」「眸中闪过」。`,
    `4. 正文不出现工作记忆编号：chNNN、batch-NNN、fs.xxx、char.xxx 一律不许。`,
    `5. 只写接缝区间内的内容：从 open 状态写到 close 状态，不提前推进后续剧情。`,
    `6. 不复述上一章；开场用新动作或新画面接住。`,
  ].join('\n')
}

function previousTailOfLatestVersion(chapter) {
  if (!chapter.versions || chapter.versions.length === 0) return ''
  return chapter.versions[chapter.versions.length - 1].text ?? ''
}

function labelOf(kind) {
  const map = {
    character: '人物',
    item: '物品',
    power: '力量体系',
    world: '世界观',
    location: '地点',
    foreshadowing: '伏笔',
    plotline: '情节线',
    timeline: '时间线',
    relationship: '关系',
    faction: '势力',
  }
  return map[kind] ?? kind
}

/**
 * 章位表在“当前目标章数”内的有效视图：改小目标章数后，旧弧中超出 total 的段
 * 不再属于全书；截断后的最后一段即终局段，避免指南针仍提示“后面还有一段”。
 */
export function boundedArcSegments(segments, total) {
  const limit = Math.max(0, Math.round(Number(total) || 0))
  const raw = (Array.isArray(segments) ? segments : [])
    .filter(segment => Number(segment?.from) <= limit && Number(segment?.to) >= Number(segment?.from))
    .map(segment => ({ ...segment, to: Math.min(limit, Number(segment.to)) }))
    .filter(segment => segment.to >= Number(segment.from))
    .sort((a, b) => Number(a.from) - Number(b.from))
  return raw.map((segment, index) => ({ ...segment, index: index + 1 }))
}

/**
 * 本书指南针：这本书讲什么、主角要什么、这一章在全书的哪一段、这一段必须发生什么。
 * 放在背包最前面——写到第八十章的写手，也得知道这本书是往哪走的。
 */
export function renderCompass(book, n) {
  const idea = book.idea?.data ?? {}
  const lines = []
  const add = (label, value) => {
    const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
    if (text.length > 0) lines.push(`${label}：${text}`)
  }
  add('一句话故事', idea.logline)
  add('主题', idea.theme)
  add('主角想要', idea.want)
  add('挡在前面的', idea.obstacle)
  add('结局基调', idea.ending_tone)
  const total = targetChapters(book.meta)
  const bounded = book.arc && Array.isArray(book.arc.segments)
    ? { ...book.arc, segments: boundedArcSegments(book.arc.segments, total) }
    : book.arc
  const position = arcPosition(bounded, n)
  if (position) {
    const { segment, next, isLast, count } = position
    lines.push(`位置：全书 ${total} 章，这是第 ${n} 章，处在第 ${segment.index}/${count} 段「${segment.name}」（第 ${segment.from}–${segment.to} 章）。`)
    if (segment.state) lines.push(`这一段结束时：${segment.state}`)
    if (segment.must.length > 0) lines.push(`这一段必须发生：${segment.must.join('；')}`)
    if (isLast && segment.to < total) {
      lines.push(
        `当前是滚动卷弧窗口的最后一段（到第 ${segment.to} 章为止，全书共 ${total} 章）：完成这一段必须发生的事，但这不是全书终局。` +
        '后续卷/弧会在窗口边界按实际剧情展开；不要提前大结局、不要提前收完所有悬念、也不要把未到期的伏笔硬塞进本窗。',
      )
    } else if (isLast) {
      lines.push(
        n >= total
          ? '这是全书最后一章：写出结局，收住所有悬念，最后一个画面要配得上结局基调。不要留「未完待续」。'
          : '全书进入最后一段：只收不放，不要再开新线、不要再埋新伏笔。',
      )
    } else if (next) {
      lines.push(`下一段「${next.name}」的事留给后面写，本章不要抢。`)
    }
  } else if (total > 0) {
    lines.push(`位置：全书 ${total} 章，这是第 ${n} 章。${n >= total ? '这是最后一章：写出结局，收住所有悬念。' : ''}`)
  }
  return lines.join('\n')
}

/** 人物出场时，顺带把他的势力与所在地的要点带上（各一两句），写手不用猜他是谁的人、人在哪。 */
function renderAffiliations(book, cards) {
  const byId = new Map(book.bible.map(card => [card.id, card]))
  const wanted = new Map()
  for (const card of cards) {
    if (card.kind !== 'character') continue
    for (const field of ['faction', 'location']) {
      const target = byId.get(String(card.data[field] ?? ''))
      if (target && !cards.includes(target)) wanted.set(target.id, target)
    }
  }
  // 所在地是据点时，把它所在的板块也带上一句（归属与地形）
  for (const card of [...wanted.values()]) {
    const parent = byId.get(String(card.data.parent ?? ''))
    if (parent && !cards.includes(parent)) wanted.set(parent.id, parent)
  }
  if (wanted.size === 0) return ''
  const lines = []
  for (const card of wanted.values()) {
    const brief = truncate(
      String(card.body ?? '')
        .replace(/^##\s+[^\n]*$/gmu, '')
        .replace(/\s+/gu, ' ')
        .trim(),
      160,
    )
    const facts = [
      card.data.type && card.kind !== 'character' ? String(card.data.type) : '',
      card.data.terrain ? `地形${card.data.terrain}` : '',
      card.kind === 'location' && card.data.faction ? `归属${byId.get(String(card.data.faction))?.data?.name ?? card.data.faction}` : '',
      card.kind === 'location' && card.data.parent ? `位于${byId.get(String(card.data.parent))?.data?.name ?? card.data.parent}` : '',
    ].filter(Boolean)
    lines.push(`- ${card.data.name ?? card.id}（${labelOf(card.kind)}${facts.length > 0 ? `，${facts.join('，')}` : ''}）${brief ? `：${brief}` : ''}`)
  }
  return `### 相关的势力与地点（背景，不必都写进正文）\n${lines.join('\n')}`
}
