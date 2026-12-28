/**
 * 墨阁 · 权威故事正史（Canon）与连续性不变量（0.41.0）
 *
 * 设计借鉴：InkOS 的 canonical state / projection / index 分层、
 * NovelAgent 的独立事实校验与阻断式生命周期，但用纯 JSON 落在本书目录，
 * 不引入图数据库或常驻服务。
 *
 * 三份东西各司其职：
 *   - 卡片与 facts.jsonl：作者可编辑的设定 + 追加式历史事件（原始账本）
 *   - canon.json：由原始账本派生的当前状态快照（机器读写、prompt 只读这个投影）
 *   - 人类可读 Markdown：仍由原有卡片/面板负责展示
 *
 * 关键不变量：
 *   1. 道具已经封存/入册后，owner 不能在无解封/发还事件的情况下改回个人；
 *   2. 空壳伏笔（id 当名字、无描述、planner 自动造的拼音卡）不能进入正史；
 *   3. 审校把明确的道具/状态/时间线硬矛盾写成 warn 时，确定性规则把它升为 block，
 *      保证 auto 模式不会带着已点名的硬伤定稿。
 */
import { join } from 'node:path'
import { writeTextAtomic } from './util.js'
import { evidenceGapFindings, normalizeSceneTypes } from './narrative.js'

export const CANON_FILE = 'canon.json'
export const CANON_VERSION = 1

// 物品状态文本是模型提取的中文短句，不能只做“出现封条就封存”的关键词匹配：
// 真实实验书里“末页描了封条日期”“夹缝另夹封条一角”“封条与结案日期间画圈”都是纸面记录，
// 不是封存动作。这里只认明确的封存/收缴事件、贴封条动作，或封条仍未启/未拆等状态。
const RELEASE_EVENT_SOURCE =
  '(?:撤销封存|停止封存|取消封存|不再封存|已不封存|解除封存|解封|启封|发还|归还|退还|取回|领回|交还|物归原主|开封(?!市|县|府|城|区|路|街|店|铺|省|镇|村)|取出|放出|释放|撤封|封条(?:已拆|已撕|被拆|被撕|撕开|已揭开|已启|已除|已去除|已去|已毁|已破损|已无|无存|已不见|不见了|已脱落|已掉落|已落|没了|不在了)|封蜡(?:已破|已拆|已启|已揭)|拆封|销毁|烧毁|焚毁|熔毁|化为灰烬|烧成灰|烧为灰烬|撕成两半|撕成碎片|撕毁|撕碎|一分为二)'
const SEAL_EVENT_SOURCE =
  '(?:查封|收缴|暂扣|扣押|入册待|入库封|封存待|封存于|封存在|封存至|封存(?!日期|字样|记录|编号|印|条|物|箱|柜|件|的)|由[^，。；;\\n]{0,10}封[存管]|交由[^，。；;\\n]{0,10}封[存管]|(?:贴上|贴了|贴着|贴有|贴|加了|加|钉上|钉|封上|按上|盖上)[^，。；;\\n]{0,4}封条|封条[^，。；;\\n]{0,6}(?:已贴|贴好|贴住|未启|未拆|完好|未动|仍贴|已封|尚未解封|未解封|尚未启封|未启封))'

function isNegatedClaim(text, index) {
  const before = text.slice(Math.max(0, index - 10), index)
  return /(?:尚未|未曾|并未|没有|没能|并非|不是|不得|不能|禁止|无法|不再|未|没)[^，。；;、\s]{0,3}$/u.test(before)
}

function itemStateEvents(text) {
  const events = []
  const releaseRe = new RegExp(RELEASE_EVENT_SOURCE, 'gu')
  for (const match of text.matchAll(releaseRe)) {
    const index = match.index ?? 0
    if (isNegatedClaim(text, index)) continue
    const after = text.slice(index + match[0].length)
    if (/^\s*(?:未遂|未成|失败|不成|未果)/u.test(after)) continue
    events.push({ type: 'released', index, end: index + match[0].length })
  }
  const sealRe = new RegExp(SEAL_EVENT_SOURCE, 'gu')
  for (const match of text.matchAll(sealRe)) {
    const index = match.index ?? 0
    const end = index + match[0].length
    if (isNegatedClaim(text, index)) continue
    // “解除封存”里的“封存”是释放短语的一部分，不能同时当封存事件。
    if (events.some(event => event.type === 'released' && index >= event.index && index < event.end)) continue
    events.push({ type: 'sealed', index, end })
  }
  events.sort((a, b) => a.index - b.index || (a.type === 'released' ? -1 : 1))
  return events
}

/** 文本最终表达的是封存、释放，还是仅提到“封条/封存”等没有状态变化的描述。 */
export function classifyItemState(value) {
  const text = String(value ?? '')
  if (!text) return 'neutral'
  const events = itemStateEvents(text)
  return events.length > 0 ? events[events.length - 1].type : 'neutral'
}

export function isSealedState(value) {
  return classifyItemState(value) === 'sealed'
}

export function isReleasedState(value) {
  return classifyItemState(value) === 'released'
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function dataOf(card) {
  return card?.data && typeof card.data === 'object' ? card.data : {}
}

function clean(value, max = 160) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, max)
}

/** 空壳伏笔：名字就是 id 尾巴、像拼音 slug，且没有任何描述正文。 */
export function isStubForeshadow(card) {
  const data = dataOf(card)
  const idTail = String(card?.id ?? '').replace(/^fs\./u, '')
  const name = String(data.name ?? '').trim()
  const bodyLoaded = typeof card?.body === 'string'
  const body = bodyLoaded ? card.body.trim() : ''
  const desc = clean(data.description ?? data.描述 ?? data.desc ?? '')
  const slugLike = /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/iu.test(name) || name === idTail
  // body 没被读取（includeBody:false）时不能仅凭“无 description”误伤正常的中文伏笔卡；
  // 只有名字本身像草稿 id、且没有描述/正文时才认定为空壳。
  return (slugLike || name.length === 0) && !desc && body.length === 0
}

export function isForeshadowResolved(status) {
  const text = String(status ?? '')
  if (/(?:未回收|待回收|未收|待收|回收中|未解决|待解决|尚未回收|尚未解决)/u.test(text)) return false
  return /(?:resolved|已收|已回收|已解决)/u.test(text)
}

const REPLAY_FIELDS = new Set(['owner', 'state', 'status', 'location', 'faction'])

/**
 * 把卡片的“当前值”沿 active facts 逆放到 throughChapter 结束时的值。
 * 重审/返修旧章时不能拿后续章才发生的死亡/封存/易手当作这一章开头的已知状态。
 */
function cardsAsOf(cards, activeFacts, throughChapter) {
  if (throughChapter === null || throughChapter === undefined) return cards
  const limit = Math.max(0, Number(throughChapter) || 0)
  const facts = activeFacts
    .map((entry, seq) => ({ entry, seq }))
    .filter(item => item.entry && REPLAY_FIELDS.has(item.entry.field))
    .sort((a, b) => (Number(a.entry.chapter) || 0) - (Number(b.entry.chapter) || 0) || a.seq - b.seq)
  const cardIds = new Set(cards.map(card => card.id))
  const overrides = new Map()
  for (let index = facts.length - 1; index >= 0; index -= 1) {
    const entry = facts[index].entry
    if ((Number(entry.chapter) || 0) <= limit) break
    if (!cardIds.has(entry.card)) continue
    const patch = overrides.get(entry.card) ?? {}
    patch[entry.field] = String(entry.from ?? '')
    overrides.set(entry.card, patch)
  }
  if (overrides.size === 0) return cards
  return cards.map(card => overrides.has(card.id) ? { ...card, data: { ...dataOf(card), ...overrides.get(card.id) } } : card)
}

/** 从卡片 + facts 派生状态快照。facts 只保留 active（!undone && !superseded）。可传 throughChapter 取旧章时刻。 */
export function buildCanonState(book, { facts = [], generatedAt = Date.now(), throughChapter = null } = {}) {
  const allCards = asArray(book?.bible)
  const nameById = new Map(allCards.map(card => [card.id, String(dataOf(card).name ?? card.id)]))
  const activeFacts = asArray(facts).filter(entry => entry && !entry.undone && !entry.superseded)
  const limit = throughChapter === null || throughChapter === undefined ? null : Math.max(0, Number(throughChapter) || 0)
  const cards = cardsAsOf(allCards, activeFacts, limit)
  const latestChapterByCard = new Map()
  for (const entry of activeFacts) {
    const id = String(entry.card ?? '')
    const chapter = Number(entry.chapter) || 0
    if (limit !== null && chapter > limit) continue
    if (id && chapter > (latestChapterByCard.get(id) ?? 0)) latestChapterByCard.set(id, chapter)
  }
  const items = cards
    .filter(card => card.folder === 'items')
    .map(card => {
      const data = dataOf(card)
      const owner = String(data.owner ?? '')
      const state = clean(data.state ?? '', 180)
      const chapter = latestChapterByCard.get(card.id) ?? 0
      return {
        id: card.id,
        name: String(data.name ?? card.id),
        owner: owner || '',
        ownerName: owner ? nameById.get(owner) ?? owner : '',
        state,
        sealed: isSealedState(state),
        truthGroup: clean(data.truth_group ?? '', 60),
        truthValue: clean(data.truth_value ?? '', 20),
        chapter,
      }
    })
  const characters = cards
    .filter(card => card.folder === 'characters')
    .map(card => {
      const data = dataOf(card)
      return {
        id: card.id,
        name: String(data.name ?? card.id),
        importance: String(data.importance ?? ''),
        status: clean(data.status ?? '', 40),
        location: String(data.location ?? ''),
        locationName: data.location ? nameById.get(data.location) ?? data.location : '',
        faction: String(data.faction ?? ''),
        chapter: latestChapterByCard.get(card.id) ?? 0,
      }
    })
  const foreshadowings = cards
    .filter(card => card.folder === 'foreshadowings')
    .map(card => {
      const data = dataOf(card)
      const resolveChapter = Number(data.resolve_chapter_actual ?? 0) || 0
      const notYetResolved = limit !== null && resolveChapter > limit
      const status = notYetResolved ? clean(data.resolve_previous_status ?? '待回收', 24) : clean(data.status ?? '待埋', 24)
      return {
        id: card.id,
        name: String(data.name ?? card.id),
        status,
        planResolveChapter: Number(data.plan_resolve_chapter) || 0,
        resolveChapter: notYetResolved ? 0 : resolveChapter,
        plantedChapter: Number(data.plant_chapter) || 0,
        stub: isStubForeshadow(card),
        resolved: isForeshadowResolved(status),
      }
    })
  const activeForeshadowings = foreshadowings.filter(item => !item.resolved && !item.stub && (limit === null || item.plantedChapter <= limit || item.plantedChapter === 0))
  const stubForeshadowings = foreshadowings.filter(item => item.stub)
  return {
    version: CANON_VERSION,
    generatedAt,
    book: String(book?.meta?.title ?? ''),
    items,
    characters,
    foreshadowings,
    activeForeshadowings,
    stubForeshadowings,
    stats: {
      items: items.length,
      sealedItems: items.filter(item => item.sealed).length,
      characters: characters.length,
      activeForeshadowings: activeForeshadowings.length,
      stubForeshadowings: stubForeshadowings.length,
      activeFacts: activeFacts.length,
    },
  }
}

/**
 * 供 planner / writer / reviewer 阅读的紧凑正史投影。
 * 不把整本书贴进来：只给当前状态关键的持有/封存/位置/活跃伏笔。
 */
export function renderCanonBlock(canon, { maxItems = 30, maxCharacters = 22, maxThreads = 20, focusIds = [] } = {}) {
  if (!canon || typeof canon !== 'object') return ''
  const lines = ['（正史投影：由卡片与 facts 派生；与旧摘要冲突时以此为准）']
  const focus = new Set(asArray(focusIds).map(String))
  // 大规模书不能按字典序只取前 26 件：本章用到 / 已封存的硬约束优先，其次最近变更。
  const items = [...asArray(canon.items)].sort((a, b) => (Number(focus.has(b.id)) - Number(focus.has(a.id)))
    || (Number(Boolean(b.sealed)) - Number(Boolean(a.sealed)))
    || ((Number(b.chapter) || 0) - (Number(a.chapter) || 0))
    || String(a.id).localeCompare(String(b.id)))
  if (items.length > 0) {
    lines.push('### 物品归属与封存')
    for (const item of items.slice(0, maxItems)) {
      const owner = item.ownerName ? `${item.ownerName}（${item.owner}）` : '未登记持有者'
      const state = item.state ? `；状态=${item.state}` : ''
      const truth = item.truthGroup || item.truthValue ? `；真伪=${item.truthGroup || '?'}/${item.truthValue || '?'}` : ''
      lines.push(`- ${item.id}「${item.name}」持有者=${owner}${state}${truth}${item.sealed ? '；[已封存/被收缴：无解封或发还事件不得转回个人持有]' : ''}`)
    }
    if (items.length > maxItems) {
      const hiddenSealed = items.slice(maxItems).filter(item => item.sealed).length
      lines.push(`- …另有 ${items.length - maxItems} 件物品未展开${hiddenSealed > 0 ? `（其中 ${hiddenSealed} 件已封存/被收缴，硬约束以正史投影为准）` : ''}`)
    }
  }
  const rank = { protagonist: 4, major: 3, antagonist: 3, supporting: 2, minor: 1 }
  const allChars = [...asArray(canon.characters)]
  const importantChars = allChars.filter(c => c.importance === 'protagonist' || c.importance === 'major' || c.importance === 'antagonist' || focus.has(c.id))
  const shownChars = (importantChars.length > 0 ? importantChars : allChars).sort((a, b) => (Number(focus.has(b.id)) - Number(focus.has(a.id)))
    || ((rank[b.importance] ?? 0) - (rank[a.importance] ?? 0))
    || ((Number(b.chapter) || 0) - (Number(a.chapter) || 0))
    || String(a.id).localeCompare(String(b.id)))
  if (shownChars.length > 0) {
    lines.push('### 人物现状')
    for (const person of shownChars.slice(0, maxCharacters)) {
      const bits = [person.status ? `状态=${person.status}` : '', person.locationName ? `位置=${person.locationName}` : ''].filter(Boolean)
      lines.push(`- ${person.id}「${person.name}」${bits.length > 0 ? `：${bits.join('；')}` : ''}`)
    }
  }
  const threads = [...asArray(canon.activeForeshadowings)].sort((a, b) => (Number(focus.has(b.id)) - Number(focus.has(a.id)))
    || ((Number(a.planResolveChapter) || 1e9) - (Number(b.planResolveChapter) || 1e9))
    || String(a.id).localeCompare(String(b.id)))
  if (threads.length > 0) {
    lines.push('### 未回收伏笔（有正文依据的活跃项）')
    for (const thread of threads.slice(0, maxThreads)) {
      const plan = thread.planResolveChapter > 0 ? `；计划第 ${thread.planResolveChapter} 章回收` : ''
      lines.push(`- ${thread.id}「${thread.name}」${thread.status}${plan}`)
    }
    if (threads.length > maxThreads) lines.push(`- …另有 ${threads.length - maxThreads} 条未展开`)
  }
  if (asArray(canon.stubForeshadowings).length > 0) {
    lines.push(`### 注意：另有 ${canon.stubForeshadowings.length} 张无正文内容的空壳伏笔卡，不得作为正史依据或强行回收`)
  }
  return lines.join('\n')
}

/**
 * 0.44 焦点对象的 active facts 时间线（只列已定稿/已入账的变更，按章序；不调用模型）。
 * 审校与写手看到的是“本章开头正史”的来路：哪一章谁把什么交给了谁、当时原文依据是什么。
 * 它不等于“全章冻结”：本章正文可以写出新的合法交接/变化，由事实回写把新状态记到下一章。
 */
export function renderStateHistory(book, facts = [], { throughChapter = 0, focusIds = [], maxLines = 24 } = {}) {
  const limit = throughChapter === null || throughChapter === undefined ? Infinity : Math.max(0, Number(throughChapter) || 0)
  const cards = new Map(asArray(book?.bible).map(card => [card.id, card]))
  const focus = new Set((Array.isArray(focusIds) ? focusIds : []).map(String))
  const nameOf = id => {
    const key = String(id ?? '')
    if (!key) return '（空）'
    return String(cards.get(key)?.data?.name ?? key) + (cards.has(key) ? `（${key}）` : '')
  }
  const labels = { owner: '持有者', location: '所在', status: '状态', state: '现状', faction: '归属', truth_group: '真伪组', truth_value: '真伪值', truth_status: '真伪状态' }
  const active = asArray(facts)
    .filter(entry => entry && !entry.undone && !entry.superseded && Number(entry.chapter) > 0 && Number(entry.chapter) <= limit)
    .filter(entry => focus.size === 0 || focus.has(String(entry.card)) || focus.has(String(entry.from)) || focus.has(String(entry.to)))
    .sort((a, b) => Number(a.chapter) - Number(b.chapter) || Number(a.at ?? 0) - Number(b.at ?? 0))
  if (active.length === 0) return ''
  return active.slice(-Math.max(1, Number(maxLines) || 24)).map(entry => {
    const field = labels[entry.field] ?? String(entry.field ?? '变化')
    const cardName = String(cards.get(String(entry.card))?.data?.name ?? entry.card)
    const from = entry.from ? nameOf(entry.from) : '（空）'
    const to = entry.to ? nameOf(entry.to) : '（无）'
    const evidence = clean(entry.evidence ?? '', 42)
    return `- ch${String(Number(entry.chapter)).padStart(3, '0')} ${cardName}（${entry.card}）${field}：${from} → ${to}${evidence ? `（原文依据：${evidence}）` : ''}`
  }).join('\n')
}

export async function writeCanonSnapshot(dir, { book, facts = [], generatedAt = Date.now() } = {}) {
  const canon = buildCanonState(book, { facts, generatedAt })
  try {
    await writeTextAtomic(join(dir, 'ledger', CANON_FILE), `${JSON.stringify(canon, null, 2)}\n`)
  } catch {
    // 快照是派生投影，写失败不拖垮正文；下次读取会重建
  }
  return canon
}

/**
 * 全账本不变量审计：只查有硬证据、可以代码判定的状态冲突。
 * 返回的条目与体检 findings 同形；SEALED_ITEM_OWNER_CHANGE 是 block。
 */
export function auditCanon(book, { facts = [] } = {}) {
  const findings = []
  const cards = new Map(asArray(book?.bible).map(card => [card.id, card]))
  const names = new Map(asArray(book?.bible).map(card => [card.id, String(dataOf(card).name ?? card.id)]))
  const active = asArray(facts).filter(entry => entry && !entry.undone && !entry.superseded)
  const sealedSince = new Map()
  const lastOwner = new Map()
  const sealFact = new Map()
  // facts 文件是追加账本：重定稿旧章时新事实会追加在更晚章之后，文件顺序 ≠ 故事时序。
  // 按章号升序回放；同章内 collectChanges 先写 owner 再写 state，而合法“解封/发还并交还”
  // 在同一章应算释放，因此章内先把 state 事实按账本顺序回放，再判 owner。
  const byChapter = new Map()
  active.forEach((entry, seq) => {
    const card = cards.get(entry?.card)
    if (!card || card.folder !== 'items') return
    const chapter = Number(entry.chapter) || 0
    if (!byChapter.has(chapter)) byChapter.set(chapter, [])
    byChapter.get(chapter).push({ entry, seq })
  })
  for (const chapter of [...byChapter.keys()].sort((a, b) => a - b)) {
    const list = byChapter.get(chapter)
    const states = list.filter(item => item.entry.field === 'state').sort((a, b) => a.seq - b.seq)
    const owners = list.filter(item => item.entry.field === 'owner').sort((a, b) => a.seq - b.seq)
    for (const { entry } of states) {
      const text = String(entry.to ?? '')
      if (isReleasedState(text)) {
        sealedSince.delete(entry.card)
        sealFact.delete(entry.card)
      } else if (isSealedState(text)) {
        // 已经封存后重复记“封存”不刷新封存起始章；否则下一章之前同章的 owner 变更会被放过。
        if (!sealedSince.has(entry.card)) {
          sealedSince.set(entry.card, chapter)
          sealFact.set(entry.card, entry)
        }
      }
    }
    for (const { entry } of owners) {
      const card = cards.get(entry.card)
      const nextOwner = String(entry.to ?? '')
      let previousOwner = lastOwner.get(entry.card)
      // 封存之前可能只有建卡时的初始 owner，并没有一条 owner 事实；账本里每条 owner 事实自己
      // 已带 from（应用变更前的持有者），首次出现时用它作为前一持有者。
      if (previousOwner === undefined && entry.from !== undefined && entry.from !== null && String(entry.from) !== '') {
        previousOwner = String(entry.from)
      }
      const sealedChapter = sealedSince.get(entry.card)
      if (sealedChapter !== undefined && chapter > sealedChapter && previousOwner !== undefined && nextOwner !== previousOwner) {
        const cardData = dataOf(card)
        findings.push({
          code: 'SEALED_ITEM_OWNER_CHANGE',
          severity: 'block',
          scope: `ch${String(chapter).padStart(3, '0')}`,
          chapter,
          message: `物品「${cardData.name ?? entry.card}」在第 ${sealedChapter} 章已被封存/收缴，第 ${chapter} 章却把持有者从「${names.get(previousOwner) ?? previousOwner}」改成「${names.get(nextOwner) ?? nextOwner}」，其间没有解封或发还事件`,
          hint: '这通常是连续性硬伤：先核对正文是否真的写了合法取回；若改了前文，请重跑事实回写/更新 canon 快照，否则改回正确的持有关系',
          evidence: { card: entry.card, sealFactId: sealFact.get(entry.card)?.id ?? '', ownerFactId: entry.id ?? '', sealedChapter, chapter },
        })
      }
      lastOwner.set(entry.card, nextOwner)
    }
  }
  const canon = buildCanonState(book, { facts: active })
  for (const thread of canon.stubForeshadowings) {
    findings.push({
      code: 'FORESHADOW_PLACEHOLDER',
      severity: 'warn',
      scope: thread.id,
      message: `伏笔卡「${thread.id}」没有可读名称或描述，像是规划器自动生成的空壳（当前状态：${thread.status}）`,
      hint: '删除空壳卡或补全名字/描述/回收计划；不要让它进入规划器的必回收清单',
    })
  }
  return findings
}

/* ---------------------------------------------- 0.42.0 人物身份 / 真品唯一性 / 证据链 */

const TITLE_ALIAS_RE = /(?:督办|局长|处长|科长|队长|掌柜|老板|经理|将军|大人|老爷|先生|小姐|夫人|师父|师傅|指挥使|主事|总管|总管事)/u
const ALIAS_OFFICE_RE = /^(?:处|府|衙门|院|门|房|司|部|厅|的人|人马|手下|大人|老爷|先生|阁下|亲笔|停职|革职|倒台|查办|文书|卷宗)/u
const ACTOR_AFTER_RE = /^(?:从|在|被|把|将|向|对|站|坐|走|伸|说|道|问|答|看|抬|拿|露|低|转|点|摇|没|不|正|已|也|又|忽然|才|便|却|只|仍|还|朝|往|跟|与|和|同|让|使|给|收|命|喝|回|望|盯|咳|笑|冷|扶|按|踱|停|起|进|出|来|去|领|带|侧|偏|微|一|两|那|这|他|低头|伸手|抬眼|转身|开口|笑|的(?:手|脸|目光|声音|袖|肩|脚|身子|眼神|背影|话|指|靴|马|轿|人))/u
const CLAUSE_BEFORE_RE = /(?:^|[。！？；\n，,：:、\s])$/u

function aliasesOf(card) {
  const raw = card?.data?.aliases
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，、;；]+/u) : []
  return [...new Set([card?.data?.name, ...list].map(value => clean(value, 40)).filter(value => value.length >= 2))]
}

function stripDialogue(text) {
  return String(text ?? '').replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"/gu, '（对话）')
}

function isTitleLikeAlias(card, alias) {
  const role = String(card?.data?.role ?? '')
  return TITLE_ALIAS_RE.test(alias) || (role.length >= 2 && role.includes(alias))
}

function aliasActorHits(narration, alias, allAliases) {
  const hits = []
  const longer = allAliases.filter(other => other !== alias && other.includes(alias))
  let from = 0
  for (;;) {
    const idx = narration.indexOf(alias, from)
    if (idx < 0) break
    from = idx + alias.length
    const before = narration.slice(Math.max(0, idx - 8), idx)
    const after = narration.slice(idx + alias.length, idx + alias.length + 16)
    if (longer.some(other => before.endsWith(other.slice(0, other.length - alias.length)))) continue
    if (ALIAS_OFFICE_RE.test(after)) continue
    const clauseStart = CLAUSE_BEFORE_RE.test(before)
    const action = ACTOR_AFTER_RE.test(after)
    if (!clauseStart && !action) continue
    hits.push({ before: before.slice(-6), after: after.slice(0, 8) })
  }
  return hits
}

/**
 * 人物身份/头衔不变量：人物卡里列出的头衔型别名（如“督办”），不能在同一章正文里
 * 又被写成与本人并列、独立行动的另一个人物。只读正文，不调用模型。
 */
export function auditCharacterIdentity(book, { throughChapter = null, extraChapter = null } = {}) {
  const findings = []
  const cards = asArray(book?.bible).filter(card => card?.folder === 'characters')
  const limit = throughChapter === null || throughChapter === undefined ? Infinity : Math.max(0, Number(throughChapter) || 0)

  // 两张不同人物卡抢同一个名字/头衔：比正文分裂更早暴露。
  const owners = new Map()
  for (const card of cards) {
    for (const alias of aliasesOf(card)) {
      const key = alias.toLowerCase()
      if (!owners.has(key)) owners.set(key, new Map())
      owners.get(key).set(card.id, card)
    }
  }
  for (const [alias, map] of owners) {
    if (map.size > 1) {
      const list = [...map.values()]
      findings.push({
        code: 'CHARACTER_ALIAS_COLLISION', severity: 'block', scope: 'book',
        message: `人物身份冲突：人物卡 ${list.map(card => `${card.id}「${card.data?.name ?? card.id}」`).join('、')} 共用同一个名字/别名「${alias}」`,
        hint: '同一名字/头衔不能同时属于两个人物；拆分为独立卡并改头衔，或合并为同一人并删掉多余卡',
        evidence: { alias, cards: list.map(card => card.id) },
      })
    }
  }

  const chapters = new Map()
  for (const chapter of asArray(book?.chapters)) {
    const n = Number(chapter?.n) || 0
    if (n <= 0 || n > limit) continue
    if (typeof chapter.mainText === 'string' && chapter.mainText.trim().length > 0) chapters.set(n, { n, text: chapter.mainText })
  }
  if (extraChapter && Number(extraChapter.n) > 0 && Number(extraChapter.n) <= limit && typeof extraChapter.text === 'string') {
    chapters.set(Number(extraChapter.n), { n: Number(extraChapter.n), text: extraChapter.text })
  }

  for (const card of cards) {
    const name = clean(card.data?.name ?? '', 40)
    if (!name) continue
    const aliases = aliasesOf(card).filter(alias => alias !== name && isTitleLikeAlias(card, alias))
    if (aliases.length === 0) continue
    for (const chapter of chapters.values()) {
      const narration = stripDialogue(chapter.text)
      if (!narration.includes(name)) continue
      let splitAlias = ''
      let hitCount = 0
      for (const alias of aliases) {
        const hits = aliasActorHits(narration, alias, aliasesOf(card))
        if (hits.length > hitCount) { hitCount = hits.length; splitAlias = alias }
      }
      if (!splitAlias || hitCount < 2) continue
      findings.push({
        code: 'CHARACTER_ALIAS_SPLIT', severity: 'block', scope: `ch${String(chapter.n).padStart(3, '0')}`, chapter: chapter.n,
        message: `人物身份分裂：人物卡 ${card.id}「${name}」把「${splitAlias}」列为同一人的别名/头衔，但第 ${chapter.n} 章正文里「${splitAlias}」在旁白中独立行动 ${hitCount} 处，同时「${name}」也作为另一个行动者出现`,
        hint: `同一人物只能有一个行动者：把「${splitAlias}」统一回「${name}」；如果确是另一个人物，先建独立卡并改用不冲突的头衔（如“前任督办/副督办”），再写同场戏`,
        evidence: { card: card.id, name, alias: splitAlias, actorHits: hitCount },
      })
    }
  }
  return findings
}

function explicitTruthValue(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (!text) return ''
  if (/^(?:true|1|真|真品|正本|原件|真迹|yes)$/u.test(text)) return 'true'
  if (/^(?:false|0|假|假货|赝品|仿品|复制品|仿制|no)$/u.test(text)) return 'false'
  return 'unknown'
}

function truthRetired(card) {
  return /(?:retired|superseded|retired_old|作废|失效|已替换|已注销|旧版|已退场|已注销真品)/iu.test(String(card?.data?.truth_status ?? ''))
}

function truthConflictChapter(book, cards) {
  const firsts = []
  for (const card of cards) {
    const name = clean(card.data?.name ?? '', 60)
    let first = Infinity
    for (const chapter of asArray(book?.chapters)) {
      const n = Number(chapter?.n) || 0
      if (n <= 0 || n >= first) continue
      const used = Array.isArray(chapter.outline?.uses) && chapter.outline.uses.includes(card.id)
      const textHit = name.length >= 2 && typeof chapter.mainText === 'string' && chapter.mainText.includes(name)
      const outlineHit = name.length >= 2 && chapter.outline && JSON.stringify(chapter.outline).includes(name)
      if (used || textHit || outlineHit) first = n
    }
    if (Number.isFinite(first)) firsts.push(first)
  }
  if (firsts.length !== cards.length || firsts.length === 0) return null
  return Math.max(...firsts)
}

/**
 * 真品/真相唯一性：显式 truth_group + truth_value 优先；没有显式字段时，
 * 对「…真碑 / …真品 / …原件 / …正本」等收尾标记做保守隐式归组。
 * 同一组有效真品 > 1 → block（新 GO 稿的“迁城大典真碑 / 滩里的真碑”即由隐式规则命中）。
 */
export function auditObjectTruth(book) {
  const findings = []
  const items = asArray(book?.bible).filter(card => card?.folder === 'items')
  const explicit = new Map()
  const implicit = new Map()
  const TRUTH_END_RE = /(真碑|真品|真迹|真本|原件|正本|原碑|真凿|真物|真信|真剑|真刀)$/u
  for (const card of items) {
    const data = dataOf(card)
    const group = clean(data.truth_group ?? '', 60).toLowerCase()
    const value = explicitTruthValue(data.truth_value)
    const retired = truthRetired(card)
    if (group) {
      if (!explicit.has(group)) explicit.set(group, { trueCards: [], cards: [] })
      const bucket = explicit.get(group)
      bucket.cards.push(card)
      if (value === 'true' && !retired) bucket.trueCards.push(card)
      else if (value === '') {
        findings.push({
          code: 'TRUTH_VALUE_MISSING', severity: 'warn', scope: card.id,
          message: `物品 ${card.id}「${String(data.name ?? card.id)}」登记了 truth_group「${group}」但没有 truth_value（真/假）`,
          hint: '补 truth_value=真 或 假；被替代的旧真品另标 truth_status=retired',
          evidence: { card: card.id, group },
        })
      }
      continue
    }
    if (retired) continue
    const name = clean(data.name ?? '', 60)
    const hit = TRUTH_END_RE.exec(name)
    if (!hit) continue
    const key = hit[1]
    if (!implicit.has(key)) implicit.set(key, [])
    implicit.get(key).push(card)
  }
  for (const [group, bucket] of explicit) {
    if (bucket.trueCards.length > 1) {
      const ids = bucket.trueCards.map(card => card.id)
      const chapter = truthConflictChapter(book, bucket.trueCards)
      findings.push({
        code: 'TRUTH_DUPLICATE', severity: 'block', scope: chapter ? `ch${String(chapter).padStart(3, '0')}` : 'book', ...(chapter ? { chapter } : {}),
        message: `核心真相冲突：truth_group「${group}」同时存在 ${bucket.trueCards.length} 张有效真品（${ids.map((id, i) => `${id}「${nameByIdOf(items, id)}」`).join('、')}）`,
        hint: '同一真伪组同一时刻只能有一个有效真品；如果新证据推翻旧真品，把旧卡 truth_status 标为 retired/已替换并写明揭示章；不要用“又一块真碑”代替推理',
        evidence: { group, cards: ids },
      })
    }
  }
  for (const [group, list] of implicit) {
    if (list.length > 1) {
      const chapter = truthConflictChapter(book, list)
      findings.push({
        code: 'TRUTH_DUPLICATE', severity: 'block', scope: chapter ? `ch${String(chapter).padStart(3, '0')}` : 'book', ...(chapter ? { chapter } : {}),
        message: `真品唯一性冲突（隐式）：${list.length} 张物品卡都以「${group}」收尾（${list.map(card => `${card.id}「${String(card.data?.name ?? card.id)}」`).join('、')}），却没有 truth_group 区分原件/新造/替换`,
        hint: `给这些卡补 truth_group + truth_value（真/假）；同组只保留一个有效真品，其余改假、残件或 truth_status=retired。读者不能同时得到两块“真${group}”`,
        evidence: { group, cards: list.map(card => card.id), inferred: true },
      })
    }
  }
  return findings
}

function nameByIdOf(cards, id) {
  return String(cards.find(card => card.id === id)?.data?.name ?? id)
}

/** 章纲里有证据链时，检查 outline 的结论/线索在正文是否有可复核的落点（warn，不硬拦）。 */
export function auditEvidenceInText(book, { chapter, text } = {}) {
  const n = Number(chapter) || 0
  if (n <= 0 || typeof text !== 'string' || text.trim().length === 0) return []
  let outline = asArray(book?.chapters).find(item => Number(item.n) === n)?.outline ?? null
  if (!outline) {
    for (const batch of asArray(book?.batches)) {
      const planned = asArray(batch?.chapters).find(item => Number(item?.n) === n)
      if (planned) { outline = planned; break }
    }
  }
  const chain = normalizeEvidenceChainOf(outline?.evidence_chain)
  return chain.length > 0 ? evidenceGapFindings(chain, text, n) : []
}

function normalizeEvidenceChainOf(value) {
  if (Array.isArray(value)) return value
  if (typeof value === 'string') {
    try { return JSON.parse(value) } catch { return [] }
  }
  return []
}

export function auditSceneRepeat(book) {
  const findings = []
  const seen = new Map()
  const list = asArray(book?.chapters)
    .filter(item => item?.outline && item.n)
    .map(item => ({ n: Number(item.n), types: normalizeSceneTypes(item.outline.scene_types) }))
    .filter(item => item.types.length > 0)
    .sort((a, b) => a.n - b.n)
  for (const item of list) {
    const key = [...item.types].sort().join('|')
    seen.set(key, [...(seen.get(key) ?? []), item.n])
  }
  for (const [key, listN] of seen) {
    if (listN.length >= 3) {
      findings.push({
        code: 'SCENE_REPEAT', severity: 'warn', scope: `ch${String(listN[0]).padStart(3, '0')}`,
        message: `场面类型「${key.replace(/\|/gu, ' / ')}」在 ${listN.length} 章重复出现（ch${listN.slice(0, 8).join('、ch')}）`,
        hint: '同一种场面形态（查证/对质/潜入…）最多连续两章复用；第三处换成新场景或让每次取证改变嫌疑范围/关系/代价',
        evidence: { scene_types: key.split('|'), chapters: listN },
      })
    }
  }
  return findings
}

/**
 * 一次跑完 0.42 的叙事不变量（供体检、审校前/后与定稿硬门共用）。
 * extraChapter/text 传当前待审/待定稿版本；传 allEvidence=true 时逐章检查证据链落点。
 */
export function auditNarrativeIntegrity(book, { throughChapter = null, chapter = null, text = null, allEvidence = false } = {}) {
  const extra = chapter !== null && chapter !== undefined && typeof text === 'string'
    ? { n: Number(chapter), text }
    : null
  const limit = throughChapter === null || throughChapter === undefined
    ? (extra ? extra.n : null)
    : Math.max(0, Number(throughChapter) || 0)
  const findings = [
    ...auditCharacterIdentity(book, { throughChapter: limit, extraChapter: extra }),
    ...auditObjectTruth(book),
    ...auditSceneRepeat(book),
  ]
  if (extra) findings.push(...auditEvidenceInText(book, { chapter: extra.n, text: extra.text }))
  if (allEvidence) {
    for (const item of asArray(book?.chapters)) {
      if (!item?.outline || !item.hasMain || typeof item.mainText !== 'string') continue
      if (extra && Number(item.n) === extra.n) continue
      findings.push(...auditEvidenceInText(book, { chapter: item.n, text: item.mainText }))
    }
  }
  return findings
}

const HARD_CONTINUITY_PATTERNS = [
  /与(?:资源卡|角色卡|状态卡|状态|事实|正史|前文|上一?章|第\s*\d+\s*章|同段后文)[^。；\n]{0,24}(?:直接)?(?:冲突|矛盾)/u,
  /与资源卡状态冲突/u,
  // 不省略主语地单看“前后矛盾”：人物态度/心理铺垫的前后变化是文风问题，不是客观状态硬伤。
  /(?:持有|归属|所有权|封存|封印|道具|物品|死亡|已故|生死|复活|时间线|日期|钟点|数字|数目|人数|户数|年龄|地点|位置|状态|设定)[^。；\n]{0,12}(?:前后|自相|互相)矛盾/u,
  /(?:前后|自相|互相)矛盾[^。；\n]{0,12}(?:持有|归属|封存|道具|物品|死亡|时间|日期|数字|数目|状态|设定)/u,
  /同一[^。；\n]{0,10}(?:先说|前面说|前文写)[^。；\n]{0,70}(?:后说|后面说|后文写|却又|又说)[^。；\n]{0,40}/u,
  /(?:此前状态|资源卡状态)[^。；\n]{0,40}(?:冲突|未交代|矛盾)/u,
  /(?:时间|时辰|日期|年龄|数字|数目|户数)[^。；\n]{0,16}(?:倒置|矛盾|冲突|对不上|不一致)/u,
  /(?:已?(?:封存|上交|收缴|收走|销毁|死亡|去世|已故))[^。；\n]{0,30}(?:又|却|仍)[^。；\n]{0,20}(?:持有|拿出|带着|出现|出场|复活|揣)/u,
  /(?:与同段后文|与后文|与同章)[^。；\n]{0,20}直接冲突/u,
]

export function isHardContinuityIssue(issue) {
  // 只看“问题/位置”的断言，不扫描 fix：修法里常写“避免与前文矛盾/不要与状态冲突”，那不是问题本身。
  const text = `${issue?.where ?? ''} ${issue?.problem ?? ''}`
  const negated = /(?:没有|并没|并未|未曾|未|无|并无|不是|并非|不存在|不构成|未发现|未见|没有发现|避免|防止|以免|不能|无法|谈不上|若|如果|假如|是否|有没有)[^，。；;]{0,4}$/u
  return HARD_CONTINUITY_PATTERNS.some(pattern => {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    for (const match of text.matchAll(new RegExp(pattern.source, flags))) {
      const index = match.index ?? 0
      if (negated.test(text.slice(Math.max(0, index - 8), index))) continue
      return true
    }
    return false
  })
}

/**
 * 审校输出的确定性兜底：大模型有时把“道具封存后被拿回”标成 warn。
 * 这会把问题送进 auto 流程的“直接放行”分支。凡是能通过明确状态/矛盾措辞
 * 识别的硬连续性问题，强制至少为 block，并相应改 overall/verdict。
 */
export function promoteHardReviewIssues(report, { enabled = true } = {}) {
  if (!enabled || !report || !Array.isArray(report.issues)) return { report, promoted: [] }
  const promoted = []
  for (const issue of report.issues) {
    if (!issue || issue.severity === 'block') continue
    if (isHardContinuityIssue(issue)) {
      const originalSeverity = issue.severity ?? 'warn'
      issue.severity = 'block'
      promoted.push({ where: issue.where ?? '', problem: issue.problem ?? '', original_severity: originalSeverity })
    }
  }
  if (promoted.length > 0) {
    report.overall = 'blocked'
    report.verdicts = { ...(report.verdicts ?? {}), consistency: 'fail' }
    report.guard_promotions = [...(report.guard_promotions ?? []), ...promoted]
  }
  return { report, promoted }
}
