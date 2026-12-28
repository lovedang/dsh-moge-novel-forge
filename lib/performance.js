/**
 * 墨阁 · 0.38 角色参演（草稿层）。
 *
 * 角色代理先按各自私有视界即兴演出 → 一次最小必要边界评审 → 把批准后的台词/动作
 * 作为写手必须采用的演出简报。这里只产 ledger 与 prompt 文本，不直接写正文、正史或视界。
 */
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { textHash } from './book.js'
import { loadMindBrief, performCharacterAct, renderMindBrief } from './minds.js'
import { pad, writeTextAtomic } from './util.js'
import { readWorldEpoch } from './world-epoch.js'

export const PERFORMANCE_DIR = join('ledger', 'performance')
export const PERFORMANCE_MAX_CAST = 4
export const PERFORMANCE_SCHEMA_VERSION = 1

const clean = value => String(value ?? '').trim()

/** 只由上一章收束 + 本章第一拍组成「此刻的见闻」；不用 summary/turn/cost/后续 beats。 */
export function buildPerformanceScene(outline = {}, chapter = 0) {
  const seam = clean(outline?.seam_open)
  const firstBeat = Array.isArray(outline?.beats) ? clean(outline.beats[0]) : ''
  const bits = []
  if (seam) bits.push(`上一章收在：${seam}`)
  if (firstBeat) bits.push(`本章开场节拍：${firstBeat}`)
  if (bits.length === 0) {
    const summary = clean(outline?.summary)
    if (summary) bits.push(`本章开场：${summary.slice(0, 600)}`)
  }
  return bits.join('\n')
}

function cardNames(card) {
  return [card?.data?.name, ...(Array.isArray(card?.data?.aliases) ? card.data.aliases : [])]
    .map(clean)
    .filter(name => [...name].length >= 2)
}

/**
 * 在场角色：只从 outline.uses 里的 character 卡取；先取名字/别名出现在开场场景里的，
 * 再补 outline 常用「他」指代的主角；最多 PERFORMANCE_MAX_CAST 人。
 */
export function performanceCast(book, outline, { sceneText = buildPerformanceScene(outline, outline?.ch ?? 0), max = PERFORMANCE_MAX_CAST } = {}) {
  const limit = Math.max(1, Math.min(PERFORMANCE_MAX_CAST, Number(max) || PERFORMANCE_MAX_CAST))
  const usedIds = new Set((Array.isArray(outline?.uses) ? outline.uses : []).map(clean).filter(Boolean))
  const candidates = (book?.bible ?? []).filter(card => (card.kind === 'character' || card.folder === 'characters') && usedIds.has(card.id))
  const picked = []
  const seen = new Set()
  const add = card => {
    if (!card || seen.has(card.id) || picked.length >= limit) return
    seen.add(card.id)
    picked.push({ id: card.id, name: clean(card.data?.name) || card.id, importance: clean(card.data?.importance) })
  }
  for (const card of candidates) {
    if (cardNames(card).some(name => sceneText.includes(name))) add(card)
  }
  if (picked.length < limit) {
    for (const card of candidates) {
      if (clean(card.data?.importance) === 'protagonist') add(card)
    }
  }
  return picked
}

function pickFields(value) {
  const source = value && typeof value === 'object' ? value : {}
  const fields = {}
  for (const key of ['intent', 'action', 'speech', 'inner']) {
    const text = clean(source[key])
    if (text) fields[key] = text.slice(0, 800)
  }
  return fields
}

function guardPrompt({ items, scene }) {
  const system = `你是这本小说这场戏的角色演出边界评审。你只审阅角色智能体的即兴演出，不续写、不改写整场戏，也不替作者改章纲。只输出 JSON 对象，不要解释、不要代码围栏。

## 铁律
1. 每个角色只能知道自己的人物卡、私有视界、以及导演给的开场场景；不能知道别人的秘密、别人的内心、未发生的未来。
2. 角色演出必须符合该角色的目标、性格、语言习惯；不替其他角色做决定，不用通用 AI 腔覆盖人物声音。
3. 只在确有越界、OOC、与已知事实矛盾时做**最小必要删改**：删掉/替换那一个越界字段或句子即可；不要为了保守把有特色的台词改写成干巴巴的第三人称要点。没有越界就 adopt。
4. 不得新增情节、设定、物件、秘密或未来事实；adopted 只能来自原演出，不能扩写。`
  const blocks = items.map(({ view, card, act }) => {
    const name = clean(card?.data?.name) || clean(view?.name) || act.character?.name || act.character?.id
    const id = act.character?.id ?? view?.id ?? card?.id
    const privateText = renderMindBrief(view ? [view] : [], { budgetBytes: 0, role: 'writer' })
    return [
      `## 角色演出：${name}（${id}）`,
      `### 人物卡正文（节选）\n${clean(card?.body).slice(0, 2200) || '（无）'}`,
      `### 该角色私有视界（截至上一章）\n${privateText || '（无）'}`,
      `### 原始演出 JSON\n${JSON.stringify(pickFields(act.result), null, 2)}`,
    ].join('\n\n')
  })
  const user = [
    '## 开场场景（导演给的公开事实）',
    scene || '（无）',
    '',
    ...blocks,
    '',
    '## 返回格式',
    '对每个角色输出一项：',
    JSON.stringify({
      characters: [{
        characterId: 'char.xxx',
        decision: 'adopt|revise|reject',
        scores: { fidelity: 0, boundary: 0 },
        reasons: ['一句话理由'],
        adopted: { intent: '', action: '', speech: '', inner: '' },
      }],
    }, null, 2),
    'rules：adopt 采用原始演出，adopted 可为空对象；revise 时 adopted 给出删改后的 intent/action/speech/inner（缺失字段留空串）；reject 时 adopted 留空。',
    '只输出 JSON：{"characters":[...]}。',
  ].join('\n')
  return { system, user }
}

export function buildPerformanceGuardPrompt({ items, scene = '' }) {
  return guardPrompt({ items, scene })
}

function findGuardItem(value, act) {
  if (!value) return null
  const id = clean(act?.character?.id)
  const name = clean(act?.character?.name)
  if (Array.isArray(value)) return value.find(item => {
    const itemId = clean(item?.characterId ?? item?.character_id ?? item?.id ?? item?.character?.id)
    const itemName = clean(item?.name ?? item?.character?.name)
    return (id && itemId === id) || (name && (itemName === name || itemId === name))
  }) ?? null
  if (typeof value === 'object') {
    for (const key of ['characters', 'assignments', 'results', 'acts', 'items']) {
      if (Array.isArray(value[key])) return findGuardItem(value[key], act)
    }
    if (Array.isArray(value.characters)) return findGuardItem(value.characters, act)
    const objId = clean(value.characterId ?? value.character_id ?? value.id ?? value.character?.id)
    if ((id && objId === id) || clean(value.name) === name) return value
  }
  return null
}

/**
 * 把评审的原始 JSON 归一为逐角色的采用结果。adopt 用原演出；revise 用 adopted；
 * reject/缺失/未知决定不采用（宁可跳过，不用未经评审的台词）。
 */
export function normalizePerformanceGuard(value, acts = []) {
  return acts.map(act => {
    const item = findGuardItem(value, act)
    const raw = pickFields(act.result)
    if (!item) return { ...act, decision: 'skipped', reasons: ['评审没有给出这个角色的决定'], fields: null, guard: null }
    const decisionRaw = clean(item.decision ?? item.verdict ?? item.action).toLowerCase()
    const decision = ['adopt', 'revise', 'reject'].includes(decisionRaw) ? decisionRaw : 'skipped'
    const reasons = Array.isArray(item.reasons) ? item.reasons.map(clean).filter(Boolean).slice(0, 6) : (item.reason ? [clean(item.reason)] : [])
    const scores = item.scores && typeof item.scores === 'object' ? item.scores : null
    if (decision === 'adopt') return { ...act, decision, reasons, scores, fields: raw, guard: item }
    if (decision === 'revise') {
      const revised = pickFields(item.adopted ?? item.revised ?? item.fields)
      return { ...act, decision, reasons, scores, fields: Object.keys(revised).length > 0 ? revised : null, guard: item }
    }
    return { ...act, decision, reasons, scores, fields: decision === 'reject' ? null : null, guard: item }
  })
}

/** 只把已采用角色的字段拼成写在 writer prompt 中的强制演出简报。 */
export function renderPerformanceBrief(used = []) {
  const sections = []
  for (const item of used) {
    const fields = item?.fields ?? {}
    const name = clean(item?.name ?? item?.character?.name) || '角色'
    const lines = []
    if (clean(fields.intent)) lines.push(`- 意图：${clean(fields.intent)}`)
    if (clean(fields.action)) lines.push(`- 动作：${clean(fields.action)}`)
    if (clean(fields.speech)) lines.push(`- 台词：${clean(fields.speech)}`)
    if (clean(fields.inner)) lines.push(`- 没说出口的一闪念：${clean(fields.inner)}`)
    if (lines.length === 0) continue
    sections.push(`### ${name}\n${lines.join('\n')}`)
  }
  if (sections.length === 0) return ''
  return [
    '## 已批准的角色演出（必须写进本章草稿）',
    '以下演出来自各角色自己的私有视界，并已通过边界评审。请让它们在正文中直接发生：',
    '- 台词必须尽量原样出现（只允许调整引号和句末标点），不得改写成大意或替换成写手自己的话。',
    '- 动作必须写成具体、可见的描写；意图按原意发生；一闪念只能化成角色可见的反应或暗示，绝不能让其他角色知道。',
    '- 写手只补场景叙述、衔接和必要的动作细节，不得新增/改变角色的关键行动。若小节拍和章纲有表层冲突，优先让这组演出成立，再用叙述把章纲的其余部分接上。',
    '- 若审校或作者明确要求修改某句，按审校/作者的清单处理；否则不要删掉已批准台词。',
    '',
    ...sections,
  ].join('\n')
}

async function saveRecord(dir, chapter, record) {
  const folder = join(dir, PERFORMANCE_DIR)
  await mkdir(folder, { recursive: true })
  const file = join(folder, `ch${pad(chapter)}.json`)
  await writeTextAtomic(file, `${JSON.stringify(record, null, 2)}\n`)
  return file
}

/** 写章前的一次角色参演。任何内部失败都不抛给写章主链，而是返回可记录的失败/跳过结果。 */
export async function runChapterPerformance({
  llm,
  dir,
  book,
  outline,
  chapter,
  cast,
  target,
  guardTarget,
  guardLlm = llm,
  exec,
} = {}) {
  const scene = buildPerformanceScene(outline, chapter)
  const performanceCastItems = Array.isArray(cast) ? cast : performanceCast(book, outline, { sceneText: scene })
  const recordBase = {
    schema: PERFORMANCE_SCHEMA_VERSION,
    chapter,
    at: new Date().toISOString(),
    worldEpoch: await readWorldEpoch(dir),
    enabled: true,
    scene,
    sceneHash: textHash(scene),
    cast: performanceCastItems.map(item => ({ id: item.id, name: item.name, importance: item.importance ?? '' })),
  }
  const finish = async (record) => {
    let path = ''
    try {
      path = await saveRecord(dir, chapter, record)
    } catch {
      // ledger 写失败不应阻断写章
    }
    return { ...record, path, brief: record.brief ?? '', hash: record.briefHash ?? '' }
  }
  if (performanceCastItems.length === 0) {
    return finish({ ...recordBase, status: 'skipped', reason: 'no_present_cast', acts: [], used: [], brief: '' })
  }
  const views = await loadMindBrief(dir, book?.bible ?? [], {
    throughChapter: Math.max(0, Number(chapter) - 1),
    presentIds: performanceCastItems.map(item => item.id),
  }).catch(() => [])
  const viewById = new Map(views.map(view => [view.id, view]))
  const acts = []
  for (const item of performanceCastItems) {
    try {
      const result = await performCharacterAct({
        llm,
        dir,
        book,
        id: item.id,
        chapter: Math.max(0, Number(chapter) - 1),
        throughChapter: Math.max(0, Number(chapter) - 1),
        scene,
        question: '这一章开场，眼前这一刻你会怎么应对？只凭你自己的目标、认知和此刻能感知到的事。',
        target,
        exec,
      })
      acts.push({
        character: result.character,
        chapter: result.chapter,
        result: result.result,
        model: result.model,
      })
    } catch (error) {
      acts.push({
        character: { id: item.id, name: item.name },
        chapter: Math.max(0, Number(chapter) - 1),
        failed: true,
        error: String(error?.message ?? error).slice(0, 300),
      })
    }
  }
  const usableActs = acts.filter(act => !act.failed)
  if (usableActs.length === 0) {
    return finish({ ...recordBase, status: 'skipped', reason: 'all_actors_failed', acts, used: [], brief: '' })
  }
  const items = usableActs.map(act => ({
    act,
    view: viewById.get(act.character.id) ?? null,
    card: (book?.bible ?? []).find(card => card.id === act.character.id) ?? null,
  }))
  let guardValue = null
  let guardRawText = ''
  try {
    const prompt = buildPerformanceGuardPrompt({ items, scene })
    const guard = await guardLlm.completeJson({
      system: prompt.system,
      user: prompt.user,
      maxTokens: 3200,
      temperature: 0.1,
      signal: exec?.signal,
      exec,
      label: `performance-guard-ch${pad(chapter)}`,
      target: guardTarget ?? target,
    })
    guardValue = guard?.value ?? null
    guardRawText = guard?.text ?? ''
  } catch (error) {
    return finish({
      ...recordBase,
      status: 'failed',
      reason: `guard_failed: ${String(error?.message ?? error).slice(0, 300)}`,
      acts,
      used: [],
      brief: '',
    })
  }
  const evaluated = normalizePerformanceGuard(guardValue, usableActs)
  const used = []
  for (const item of evaluated) {
    if (!item.fields) continue
    used.push({ id: item.character.id, name: item.character.name, fields: item.fields, decision: item.decision, reasons: item.reasons ?? [] })
  }
  const brief = renderPerformanceBrief(used)
  const guardRecord = evaluated.map(item => ({
    character: item.character,
    decision: item.decision,
    reasons: item.reasons ?? [],
    scores: item.scores ?? null,
    guard: item.guard ?? null,
    fields: item.fields ?? null,
  }))
  const record = {
    ...recordBase,
    status: used.length > 0 ? 'ok' : 'skipped',
    ...(used.length > 0 ? {} : { reason: 'no_adopted_acts' }),
    acts,
    evaluations: guardRecord,
    used,
    brief,
    briefHash: textHash(brief),
    rawGuardText: clean(guardRawText).slice(0, 4000),
  }
  return finish(record)
}

/** 读回某章最新一次角色参演记录；不存在返回 null。 */
export async function readPerformanceRecord(dir, chapter) {
  try {
    const file = join(dir, PERFORMANCE_DIR, `ch${pad(chapter)}.json`)
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/** 这是一次轻量查询：只关心返修/补足时是否要沿用该章已批准的演出简报。 */
export async function readPerformanceBrief(dir, chapter) {
  const record = await readPerformanceRecord(dir, chapter)
  const currentEpoch = await readWorldEpoch(dir)
  // 重做世界设定后，旧世界批准的角色演出不能继续当“必保留台词”注入返修/补足。
  if (currentEpoch && String(record?.worldEpoch ?? '') !== currentEpoch) return null
  const brief = clean(record?.brief)
  return brief ? { brief, hash: record?.briefHash ?? textHash(brief), record } : null
}
