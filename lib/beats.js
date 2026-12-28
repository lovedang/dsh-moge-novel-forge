/**
 * 墨阁 · 章纲节拍账本与反重复校验（0.41.0）
 *
 * 借鉴 ainovel-cli 的“节拍历史避免连续章节结构雷同”和 InkOS 的“结构化 delta”：
 * 只记录每章公开的戏剧契约（title / goal / turn / cost / uses），在规划落盘前
 * 阻止重复章名与实质同义的章纲，并把近期契约交给下一次规划器。
 *
 * 不是文采评分器：它只拦“确定重复”，近似重复作为警告留给审校/作者。
 */
import { readTextOr, writeTextAtomic } from './util.js'
import { join } from 'node:path'
import { isNearDuplicateTitle, normalizeEvidenceChain, normalizeSceneTypes, titleSimilarity } from './narrative.js'
import { narrativeCapacity } from './length-policy.js'

export const BEATS_FILE = 'beats.json'

function clean(value, max = 240) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, max)
}

export function normalizeTitle(value) {
  const full = String(value ?? '')
    .replace(/[《》「」『』“”"'‘’·.、:：!！?？,，;；\s]/gu, '')
    .toLowerCase()
  // 很多旧书/测试的章名就叫「第12章」。把它归一成空串会误判成没标题、或让所有数字章名互撞；
  // 去掉章号前缀只用于有实义题名时（如「第12章 夜雨」→「夜雨」），纯章号则保留全名。
  const stripped = full.replace(/^第[0-9零一二三四五六七八九十百千万]+章[-—]?/u, '')
  return stripped || full
}

function normField(value) {
  return String(value ?? '')
    .replace(/[，。！？、；：“”‘’《》「」『』（）()\s,.!?;:'"-]/gu, '')
    .toLowerCase()
}

function bigrams(text) {
  const s = normField(text)
  const out = new Set()
  if (s.length <= 2) {
    if (s) out.add(s)
    return out
  }
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2))
  return out
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const item of a) if (b.has(item)) inter += 1
  return inter / (a.size + b.size - inter)
}

function contractOf(chapter) {
  const evidenceRaw = chapter?.evidence_chain
  const declared = Array.isArray(evidenceRaw)
    ? evidenceRaw.length > 0
    : (typeof evidenceRaw === 'string' && evidenceRaw.trim().length > 2 && evidenceRaw.trim() !== '[]')
  return {
    n: Number(chapter?.n) || 0,
    title: clean(chapter?.title, 40),
    // 只把真正的戏剧契约字段当契约。旧格式章纲常常没有 goal/turn/cost，
    // 不能把通用 summary 当 goal 来判重（那会让批量旧书/导入规划被误拦）。
    goal: clean(chapter?.goal, 220),
    opposition: clean(chapter?.opposition, 220),
    turn: clean(chapter?.turn, 220),
    cost: clean(chapter?.cost, 220),
    uses: Array.isArray(chapter?.uses) ? chapter.uses.map(String).slice(0, 12) : [],
    scene_types: normalizeSceneTypes(chapter?.scene_types),
    evidence_chain: normalizeEvidenceChain(chapter?.evidence_chain),
    evidence_declared: declared,
  }
}

function outlineList(book) {
  const list = []
  for (const chapter of Array.isArray(book?.chapters) ? book.chapters : []) {
    if (chapter?.outline) list.push({ ...chapter.outline, n: Number(chapter.n) || Number(chapter.outline.n) || 0 })
  }
  for (const batch of Array.isArray(book?.batches) ? book.batches : []) {
    for (const item of Array.isArray(batch?.chapters) ? batch.chapters : []) {
      if (!item) continue
      if (!list.some(existing => Number(existing.n) === Number(item.n))) list.push(item)
    }
  }
  return list
}

/** 返回 [{code, severity:'error'|'warn', message, n, against?}]；兼容没有 goal/turn/cost 的旧测试章纲。 */
export function validatePlanChapters(book, newChapters = [], { range = null } = {}) {
  const chapters = Array.isArray(newChapters) ? newChapters : []
  const from = Number(range?.from ?? chapters[0]?.n ?? 0)
  const to = Number(range?.to ?? chapters[chapters.length - 1]?.n ?? 0)
  const existing = outlineList(book)
    .filter(item => !(Number(item.n) >= from && Number(item.n) <= to))
    .sort((a, b) => Number(a.n) - Number(b.n))
  // 反向重规划中段时不能只拿全书末尾 30 条当“最近”：取当前范围之前最近 30 条 + 之后最近 30 条。
  const prior = [
    ...existing.filter(item => Number(item.n) < from).slice(-30),
    ...existing.filter(item => Number(item.n) > to).slice(0, 30),
  ].map(contractOf)
  const existingContracts = existing.map(contractOf)
  const fresh = chapters.map(contractOf)
  const errors = []
  const warnings = []

  const titleSeen = new Map()
  for (const item of [...existingContracts, ...fresh]) {
    const key = normalizeTitle(item.title)
    if (!key) continue
    if (titleSeen.has(key)) {
      const against = titleSeen.get(key)
      // 只对 fresh 报错；prior 之间的历史重复由体检提示，不阻挡当前规划
      if (fresh.some(entry => entry.n === item.n) || fresh.some(entry => entry.n === against.n)) {
        errors.push({
          code: 'PLAN_TITLE_DUPLICATE',
          severity: 'error',
          n: item.n,
          against: against.n,
          message: `章名重复：第 ${item.n} 章与第 ${against.n} 章都叫「${item.title}」`,
        })
      }
    } else {
      titleSeen.set(key, item)
    }
  }
  for (const item of fresh) {
    // 缺标题的旧格式/测试章纲不在这里判死：只做重复校验，标题是否完整仍由作者/审校把握。
    const goal = normField(item.goal)
    const turn = normField(item.turn)
    const cost = normField(item.cost)
    const goalBi = bigrams(item.goal)
    const turnBi = bigrams(item.turn)
    const costBi = bigrams(item.cost)
    for (const other of prior) {
      if (!other.title && !other.goal && !other.turn && !other.cost) continue
      const goalSim = goal && normField(other.goal) ? jaccard(goalBi, bigrams(other.goal)) : 0
      const turnSim = turn && normField(other.turn) ? jaccard(turnBi, bigrams(other.turn)) : 0
      const costSim = cost && normField(other.cost) ? jaccard(costBi, bigrams(other.cost)) : 0
      const pairSim = goal && normField(other.goal) ? jaccard(bigrams(`${item.goal}${item.turn}${item.cost}`), bigrams(`${other.goal}${other.turn}${other.cost}`)) : 0
      const exactRepeat =
        (goal.length >= 10 && goal === normField(other.goal) && turn.length >= 8 && turn === normField(other.turn)) ||
        (goal.length >= 12 && goal === normField(other.goal) && cost.length >= 8 && cost === normField(other.cost)) ||
        (pairSim >= 0.94 && goal.length >= 8)
      if (exactRepeat && other.n > 0) {
        errors.push({
          code: 'PLAN_CONTRACT_REPEAT',
          severity: 'error',
          n: item.n,
          against: other.n,
          message: `第 ${item.n} 章与第 ${other.n} 章的戏剧契约高度重复（goal/turn/cost 几乎相同）；请换一个事件、转折或代价，不要只改措辞`,
        })
      } else if ((goalSim >= 0.86 || turnSim >= 0.9 || pairSim >= 0.84) && other.n > 0) {
        warnings.push({
          code: 'PLAN_CONTRACT_SIMILAR',
          severity: 'warn',
          n: item.n,
          against: other.n,
          message: `第 ${item.n} 章与第 ${other.n} 章的契约相似度偏高（可能重复同一冲突）`,
        })
      }
    }
  }
  // 0.42：近重复章名（只换虚词/近义字）与证据链完整性
  for (const item of fresh) {
    for (const other of [...existingContracts, ...fresh.filter(entry => entry.n < item.n)]) {
      if (!item.title || !other.title || other.n === item.n) continue
      if (normalizeTitle(item.title) === normalizeTitle(other.title)) continue
      if (!isNearDuplicateTitle(item.title, other.title)) continue
      const strong = titleSimilarity(item.title, other.title) >= 0.999
      const finding = {
        code: 'PLAN_TITLE_SIMILAR',
        severity: strong ? 'error' : 'warn',
        n: item.n,
        against: other.n,
        message: `第 ${item.n} 章《${item.title}》与第 ${other.n} 章《${other.title}》只是换了虚词/近义字（近重复标题）；请换成可辨认的不同章名与事件`,
      }
      ;(strong ? errors : warnings).push(finding)
      break
    }
    if (item.evidence_declared) {
      if (item.evidence_chain.length === 0) {
        errors.push({ code: 'PLAN_EVIDENCE_INCOMPLETE', severity: 'error', n: item.n, message: `第 ${item.n} 章 evidence_chain 不是有效的 [{clue,inference,conclusion}] 列表；推理章必须写清前提` })
      }
      for (const [i, link] of item.evidence_chain.entries()) {
        const inf = normField(link.inference)
        const con = normField(link.conclusion)
        if (!normField(link.clue) || !inf || !con || inf.length < 6 || inf === con) {
          errors.push({
            code: 'PLAN_EVIDENCE_INCOMPLETE', severity: 'error', n: item.n,
            message: `第 ${item.n} 章证据链第 ${i + 1} 条缺少可核对的线索/推断/结论，或推断只是把结论换个说法（写成：线索→推断→结论，推断要有中间桥）`,
          })
        }
      }
    }
  }
  // 0.46：章纲容量匹配本章目标字数。超出容量的节拍/证据链/场面类型在写手那里只能二选一：
  // 要么写不完 close，要么把一章写成两章；让规划器先删，而不是等写手超长再压。
  {
    const targetWords = Number(book?.meta?.chapter_words) || 2500
    const capacity = narrativeCapacity(targetWords)
    // 到期伏笔总数可能超过整批常规容量（短书世界常把多条伏笔都压到末章）。
    // 此时允许把回收提前到本批较早章，并给出本批单章临时上限；否则「必须收」和「不许堆」会互相卡死。
    let resolveLimit = capacity.resolves
    let dueOverflowNote = ''
    if (Array.isArray(book?.bible) && chapters.length > 0 && to > 0) {
      const existingResolved = new Set()
      for (const item of existing) for (const id of Array.isArray(item?.resolves) ? item.resolves : []) existingResolved.add(String(id))
      let dueCount = 0
      for (const card of book.bible) {
        if (!(card?.kind === 'foreshadowing' || card?.folder === 'foreshadowings')) continue
        if (/resolved|回收|已收/u.test(String(card.data?.status ?? ''))) continue
        const plan = Number(card.data?.plan_resolve_chapter) || 0
        if (plan > 0 && plan <= to && !existingResolved.has(String(card.id))) dueCount += 1
      }
      const batchCapacity = capacity.resolves * chapters.length
      if (dueCount > batchCapacity) {
        resolveLimit = Math.max(resolveLimit, Math.ceil(dueCount / chapters.length))
        dueOverflowNote = `本批有 ${dueCount} 条到期/开放伏笔，超过 ${chapters.length} 章×${capacity.resolves} 的常规总容量 ${batchCapacity}，本批单章临时上限为 ${resolveLimit}`
      }
    }
    for (const raw of chapters) {
      const n = Number(raw?.n) || 0
      const beats = Array.isArray(raw?.beats) ? raw.beats.map(item => clean(item, 100)).filter(Boolean).length : 0
      const chains = normalizeEvidenceChain(raw?.evidence_chain).length
      const scenes = normalizeSceneTypes(raw?.scene_types).length
      const resolves = Array.isArray(raw?.resolves) ? new Set(raw.resolves.map(String).filter(Boolean)).size : 0
      const over = []
      if (beats > capacity.beats) over.push(`节拍 ${beats} > ${capacity.beats}`)
      if (chains > capacity.chains) over.push(`证据链 ${chains} > ${capacity.chains}`)
      if (scenes > capacity.scenes) over.push(`场面类型 ${scenes} > ${capacity.scenes}`)
      if (resolves > resolveLimit) over.push(`回收伏笔 ${resolves} > ${resolveLimit}`)
      if (over.length > 0) {
        errors.push({
          code: 'PLAN_CAPACITY_EXCEEDED',
          severity: 'error',
          n,
          message: `第 ${n} 章目标 ${targetWords} 字最多承载 ${capacity.scenes} 场关键戏 / ${capacity.beats} 个节拍 / ${capacity.chains} 条证据链 / ${capacity.resolves} 条回收伏笔；当前${over.join('、')}。${dueOverflowNote ? `${dueOverflowNote}；请把到期伏笔提前到本批较早章真实回收并登记 resolves，不能全堆在最后一章。` : '请删次要场面、合并节拍/证据链；到期伏笔若集中同章超过容量，可提前到本批较早章真实回收并登记较早章的 resolves（允许早于计划回收章），不要全堆末章或让写手超章兑现全部。'}`,
        })
      }
      // 0.49b：摘要塞满全章多事件/多结局与写手实际超长、遗漏收束高度相关（真实 GO：147–192字摘要→1924–2499字且返修卡死）。
      // 用目标字数给摘要一个硬上限，让规划器在开头就把支线留给下一章，而不是写到正文再压缩。
      const summary = String(raw?.summary ?? '').replace(/\s+/gu, ' ').trim()
      const summaryLength = [...summary].length
      if (summaryLength > capacity.summaryChars) {
        errors.push({
          code: 'PLAN_SUMMARY_TOO_DENSE',
          severity: 'error',
          n,
          message: `第 ${n} 章梗概 ${summaryLength} 字，超过目标 ${targetWords} 字的章纲摘要上限 ${capacity.summaryChars} 字：只写本章主目标、一次转折和代价，把多条支线/后续结果留给下一章；摘要塞满会让写手超长或漏掉收束。`,
        })
      }
    }
  }
  // 0.54：到期伏笔不能留到完本之后。真实六章小样 ch5 应收的朱笔划名到 ch6 完结仍未 resolves。
  // 只查「本批结束前到期且至今没有章纲登记回收」的伏笔；旧书没有对应的新规划就不追溯。
  if (Array.isArray(book?.bible) && book.bible.length > 0 && to > 0) {
    const resolved = new Set()
    for (const item of existing) for (const id of Array.isArray(item?.resolves) ? item.resolves : []) resolved.add(String(id))
    for (const raw of chapters) for (const id of Array.isArray(raw?.resolves) ? raw.resolves : []) resolved.add(String(id))
    for (const card of book.bible) {
      if (!(card?.kind === 'foreshadowing' || card?.folder === 'foreshadowings')) continue
      if (/resolved|回收|已收/u.test(String(card.data?.status ?? ''))) continue
      const plan = Number(card.data?.plan_resolve_chapter) || 0
      if (!(plan > 0) || plan > to || resolved.has(String(card.id))) continue
      const name = card.data?.name ?? card.id
      errors.push({
        code: 'PLAN_FORESHADOW_OVERDUE',
        severity: 'error',
        n: Math.max(from || 1, Math.min(to, plan)),
        message: `伏笔「${name}」（${card.id}）计划在第 ${plan} 章回收，到本批第 ${to} 章仍未在任何章纲 resolves 里登记回收；必须在本批安排一次真实回收并写入对应章 resolves，或由作者改伏笔卡 plan_resolve_chapter，不能留到完结之后。`,
      })
    }
  }
  // 0.42：场面类型连续复用。只有双方都显式写了 scene_types 才参与（旧书/旧测试零回归）。
  const allContracts = [...existing.map(contractOf), ...fresh].sort((a, b) => a.n - b.n)
  const sceneKey = list => (Array.isArray(list) && list.length > 0 ? [...list].sort().join('|') : '')
  const sceneCounts = new Map()
  for (const item of allContracts) {
    const key = sceneKey(item.scene_types)
    if (key) sceneCounts.set(key, (sceneCounts.get(key) ?? 0) + 1)
  }
  for (const item of fresh) {
    const key = sceneKey(item.scene_types)
    if (!key) continue
    const index = allContracts.findIndex(entry => entry.n === item.n)
    let reported = false
    for (const other of [allContracts[index - 1], allContracts[index + 1]].filter(Boolean)) {
      if (sceneKey(other.scene_types) !== key) continue
      const gs = jaccard(bigrams(item.goal), bigrams(other.goal))
      const ps = jaccard(bigrams(`${item.goal}${item.turn}${item.cost}`), bigrams(`${other.goal}${other.turn}${other.cost}`))
      const repeatedProgram = gs >= 0.45 || ps >= 0.4
      const finding = {
        code: 'PLAN_SCENE_REPEAT',
        severity: 'error',
        n: item.n,
        against: other.n,
        message: `第 ${item.n} 章与相邻第 ${other.n} 章场面类型相同（${item.scene_types.join(' / ')}${repeatedProgram ? '，且契约推进方式近似' : ''}）；相邻章要换场面形态，不要同一取证/对峙程序换皮`,
      }
      errors.push(finding)
      reported = true
      break
    }
    if (!reported && (sceneCounts.get(key) ?? 0) >= 3) {
      warnings.push({
        code: 'PLAN_SCENE_REPEAT', severity: 'warn', n: item.n,
        message: `第 ${item.n} 章的场面类型组合（${item.scene_types.join(' / ')}）在全书已出现 ${sceneCounts.get(key)} 次；请换一种场景形态，或让信息/代价/关系发生不可逆变化`,
      })
    }
  }
  // 同批内部也查重复
  for (let i = 0; i < fresh.length; i += 1) {
    for (let j = i + 1; j < fresh.length; j += 1) {
      const a = fresh[i]
      const b = fresh[j]
      const sim = jaccard(bigrams(`${a.goal}${a.turn}${a.cost}`), bigrams(`${b.goal}${b.turn}${b.cost}`))
      if (sim >= 0.94 && normField(a.goal).length >= 8) {
        errors.push({
          code: 'PLAN_CONTRACT_REPEAT',
          severity: 'error',
          n: b.n,
          against: a.n,
          message: `同批第 ${a.n} 与第 ${b.n} 章戏剧契约高度重复；请给出不同的转折与代价`,
        })
      } else if (sim >= 0.84) {
        warnings.push({ code: 'PLAN_CONTRACT_SIMILAR', severity: 'warn', n: b.n, against: a.n, message: `同批第 ${a.n} 与第 ${b.n} 章契约相似度偏高` })
      }
    }
  }
  return { errors, warnings }
}

export async function readBeatLedger(dir) {
  const raw = await readTextOr(join(dir, 'ledger', BEATS_FILE), '')
  if (!raw) return { version: 1, chapters: {} }
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && parsed.chapters && typeof parsed.chapters === 'object'
      ? { version: 1, chapters: parsed.chapters }
      : { version: 1, chapters: {} }
  } catch {
    return { version: 1, chapters: {} }
  }
}

export async function updateBeatLedger(dir, chapters = []) {
  const ledger = await readBeatLedger(dir)
  for (const chapter of chapters) {
    if (!chapter || !Number(chapter.n)) continue
    ledger.chapters[String(chapter.n)] = {
      n: Number(chapter.n),
      ...contractOf(chapter),
      plannedAt: Date.now(),
    }
  }
  try {
    await writeTextAtomic(join(dir, 'ledger', BEATS_FILE), `${JSON.stringify(ledger, null, 2)}\n`)
  } catch {
    // 账本是规划辅助；写失败不阻挡已经校验通过的章纲
  }
  return ledger
}

/** 给规划器的近期契约清单（含标题、目标、转折、代价、uses），最多 limit 条。 */
export function recentBeatContext(book, { from = 0, to = 0, limit = 14 } = {}) {
  const cutoff = Number(from) > 0 ? Number(from) : Number(to) > 0 ? Number(to) : Number.POSITIVE_INFINITY
  const list = outlineList(book)
    .filter(item => Number(item.n) > 0 && Number(item.n) < cutoff)
    .sort((a, b) => Number(a.n) - Number(b.n))
    .slice(-limit)
  if (list.length === 0) return ''
  return list
    .map(item => {
      const fields = [
        item.title ? `「${clean(item.title, 20)}」` : '',
        item.goal ? `目标：${clean(item.goal, 70)}` : '',
        item.turn ? `转折：${clean(item.turn, 60)}` : '',
        item.cost ? `代价：${clean(item.cost, 60)}` : '',
        Array.isArray(item.uses) && item.uses.length > 0 ? `uses:${item.uses.join(',')}` : '',
        normalizeSceneTypes(item.scene_types).length > 0 ? `场面:${normalizeSceneTypes(item.scene_types).join('/')}` : '',
      ].filter(Boolean)
      return `- ch${String(item.n).padStart(3, '0')} ${fields.join('；')}`
    })
    .join('\n')
}

/** 给规划器的近期章纲原文（保留完整字段，最多 limit 章，防止“只看摘要就重写同一冲突”）。 */
export function recentOutlineContext(book, { from = 0, to = 0, limit = 4, budgetBytes = 0 } = {}) {
  const cutoff = Number(from) > 0 ? Number(from) : Number(to) > 0 ? Number(to) : Number.POSITIVE_INFINITY
  const list = outlineList(book)
    .filter(item => Number(item.n) > 0 && Number(item.n) < cutoff)
    .sort((a, b) => Number(a.n) - Number(b.n))
    .slice(-limit)
  if (list.length === 0) return ''
  const blocks = list.map(item => {
      const lines = [`### ch${String(item.n).padStart(3, '0')}「${clean(item.title, 30)}」`]
      for (const [label, key] of [['目标', 'goal'], ['阻碍', 'opposition'], ['转折', 'turn'], ['代价', 'cost'], ['梗概', 'summary'], ['收束', 'seam_close']]) {
        if (item[key]) lines.push(`- ${label}：${clean(item[key], 180)}`)
      }
      if (Array.isArray(item.uses) && item.uses.length > 0) lines.push(`- uses：${item.uses.join(', ')}`)
      const scene = normalizeSceneTypes(item.scene_types)
      if (scene.length > 0) lines.push(`- 场面类型：${scene.join(' / ')}`)
      for (const link of normalizeEvidenceChain(item.evidence_chain)) lines.push(`- 证据链：${link.clue} → ${link.inference} → ${link.conclusion}`)
      return lines.join('\n')
    })
  const budget = Number(budgetBytes) || 0
  if (budget <= 0) return blocks.join('\n\n')
  // 从最新章往前装箱：预算只够一部分时，留下的必须是离下一批最近的完整章纲，而不是最旧的几章。
  // 若单章就超过预算，仍保留最新这一章交由上层 tail 截断（总比整块丢失最新章好）。
  const picked = []
  let used = 0
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const size = Buffer.byteLength(blocks[index], 'utf8') + (picked.length > 0 ? 2 : 0)
    if (picked.length > 0 && used + size > budget) break
    picked.unshift(blocks[index])
    used += size
    if (used >= budget) break
  }
  return picked.join('\n\n')
}
