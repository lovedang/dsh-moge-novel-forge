/**
 * 墨阁 · 小说工坊 —— 确定性质量门。
 *
 * 全部是纯函数：输入一本书的已解析状态，输出 findings 数组。
 * 模型不可豁免这里——「审校说通过」不算通过，门禁绿了才算。
 *
 * finding = {
 *   code, severity: 'block'|'warn'|'info', scope: 'book'|'batch-001'|'ch007',
 *   message, hint?
 * }
 *
 * 原则：**门禁可以漏报，不能编故事**。宁可不报，也不要报一条让作者去求证半天的假问题——
 * 「两地不相通」其实是那个地方没画到图上；「单章资源 11 个」其实数的是这一章提过的所有名字。
 * 每条告警都该能指到一段真文字或一张真卡。
 */
import { asIdList, finalizedCount, targetChapters } from './book.js'
import { usesBudget } from './prompts.js'
import { hopsBetween } from './map.js'
import { scanProse } from './prose.js'
import { reviewFreshness } from './review-freshness.js'
import { countProse, countWords, pad, parseFrontmatter } from './util.js'
import { isNearDuplicateTitle } from './narrative.js'

export const SEVERITY_ORDER = { block: 0, warn: 1, info: 2 }

/* ------------------------------------------------------------ 章纲门 */

export function checkOutline(book) {
  const findings = []
  const planned = new Set()
  for (const batch of book.batches) {
    for (const chapter of batch.chapters) {
      if (planned.has(chapter.n)) {
        findings.push(f('DUPLICATE_PLAN', 'block', batch.id, `ch${pad(chapter.n)} 被多个批次重复规划`))
      }
      planned.add(chapter.n)
    }
  }
  for (const chapter of book.chapters) {
    if (chapter.outline) planned.add(chapter.n)
  }

  const max = Math.max(0, ...planned)
  for (let n = 1; n <= max; n += 1) {
    if (!planned.has(n)) {
      findings.push(f('CHAPTER_GAP', 'block', 'book', `章号不连续：缺 ch${pad(n)}（已规划到 ch${pad(max)}）`, '补齐章纲或在批次卡里调整范围'))
    }
  }

  for (const chapter of book.chapters) {
    const outline = chapter.outline
    if (!outline) continue
    if (Number(outline.ch) !== chapter.n) {
      findings.push(f('OUTLINE_CH_MISMATCH', 'block', `ch${pad(chapter.n)}`, `章纲 frontmatter ch=${outline.ch} 与目录编号不一致`))
    }
    if (!outline.seam_close || outline.seam_close.trim().length === 0) {
      findings.push(f('SEAM_OPEN_ENDED', 'warn', `ch${pad(chapter.n)}`, '章纲缺 seam_close：写手不知道收在哪里', '补一句「本章结束时读者应看到什么」'))
    }
    if (!outline.title || outline.title.trim().length === 0) {
      findings.push(f('NO_TITLE', 'info', `ch${pad(chapter.n)}`, '章纲缺标题'))
    }
    if (outline.uses.length === 0 && chapter.n > 1) {
      findings.push(f('NO_RESOURCES', 'warn', `ch${pad(chapter.n)}`, '章纲未声明出场资源（uses）：这一章容易写成空转'))
    }
    // 规划器偶尔一次塞进七八个资源：读者记不住，写手也只能一人一句带过。
    // 预算按这一章的目标字数算，跟写手提示词里的那一句用同一个函数。
    const planBudget = usesBudget(book.meta?.chapter_words ?? chapter.wordTarget ?? 0)
    if (outline.uses.length > planBudget + 1) {
      findings.push(
        f(
          'PLAN_OVERLOAD',
          'warn',
          `ch${pad(chapter.n)}`,
          `章纲排了 ${outline.uses.length} 个出场资源，按这一章的字数建议 ≤${planBudget}`,
          '把不重要的挪到别的章，或者降级成一句话带过——一章里能立起来的人物就那么几个',
        ),
      )
    }
  }

  for (const batch of book.batches) {
    if (batch.chapters.length === 0 && batch.status !== 'finalized') {
      findings.push(f('EMPTY_BATCH', 'warn', batch.id, '批次卡没有任何章节小节'))
    }
  }
  return findings
}

/* ------------------------------------------------------------ 资源账本 */

/**
 * 计算「实际出场」：在正文里找卡片 name / aliases / id。
 * 墨阁是让模型上报 + 账本回填；这里用确定性文本匹配，宁可漏报也不错报。
 */
export function computeAppearances(cards, chapters) {
  const matchers = []
  for (const card of cards) {
    const needles = new Set()
    const isItem = card.kind === 'item' || card.folder === 'items'
    const isPlaceOrOrg = ['location', 'faction'].includes(card.kind) || ['locations', 'factions'].includes(card.folder)
    const add = value => {
      const text = String(value ?? '').trim()
      const put = item => {
        if (item.length >= 2) needles.add(item)
      }
      put(text)
      // 括号里的注常是版本/线路说明（「滨江地铁运营有限公司（2号线）」）：正文通常只写核心名。
      const core = text.replace(/[（(【\[].*?[）)】\]]/gu, '').trim()
      if (core.length >= 2) put(core)
      if (isPlaceOrOrg) {
        // 「文化宫站」在正文里可能只写站牌上认得的「文化宫」。
        if (/站$/u.test(text) && text.length >= 3) put(text.slice(0, -1))
        // 「2号线控制中心调度科」可能被写成「调度科」；只对机构性后缀取末段。
        const tail = text.match(/[\u4e00-\u9fff]{1,2}(?:科|室|部|处|中心)$/u)?.[0] ?? ''
        if (tail.length >= 3 && tail !== text) put(tail)
      }
      // 物品名带所有格时（「周永年的搪瓷杯」），正文常说中心词「搪瓷杯」。
      // 只对物品做，且至少 3 字，避免「一分钟」这类泛词把未出场误判成出场。
      if (isItem && text.includes('的')) {
        const tail = text.slice(text.lastIndexOf('的') + 1).replace(/[「」《》"']/gu, '').trim()
        if (tail.length >= 3 && tail !== text) put(tail)
      }
      // 名字里并列的几方（「北岚、赵楚、南周三国」）：正文通常只会点到其中一方
      for (const part of text.split(/[、，,和与及]/u)) {
        const piece = part.trim().replace(/[「」《》"']/gu, '')
        put(piece)
      }
    }
    add(card.data.name)
    for (const alias of asIdList(card.data.aliases)) add(alias)
    if (needles.size === 0) continue
    matchers.push({ card, needles: [...needles] })
  }
  const perChapter = new Map()
  const lastSeen = new Map()
  for (const chapter of chapters) {
    const text = chapter.mainText ?? ''
    if (text.length === 0) continue
    const body = parseFrontmatter(text).body
    const ids = []
    for (const { card, needles } of matchers) {
      if (needles.some(needle => body.includes(needle))) {
        ids.push(card.id)
        lastSeen.set(card.id, chapter.n)
      }
    }
    perChapter.set(chapter.n, ids)
  }
  return { perChapter, lastSeen }
}

export function checkLedger(book, { staleAfterChapters = 15 } = {}) {
  const findings = []
  const cardsById = new Map(book.bible.map(card => [card.id, card]))
  const { perChapter, lastSeen } = computeAppearances(book.bible, book.chapters)
  const finalized = book.chapters.filter(chapter => chapter.hasMain)
  const lastChapter = finalized.length > 0 ? finalized[finalized.length - 1].n : 0

  // 1) 计划遗漏 + 脏资源
  for (const chapter of finalized) {
    const appeared = new Set(perChapter.get(chapter.n) ?? [])
    const declared = [
      ...(chapter.outline?.uses ?? []),
      ...(chapter.outline?.plants ?? []),
      ...(chapter.outline?.resolves ?? []),
    ]
    // 情节线本来就不会在正文里被"点名"，不参与字面匹配（另有断线检测）
    // 还没起名字的卡（自动建的待补卡）没法核对「正文里有没有出现」：不报误伤，单独提示去起名。
    const nameless = (chapter.outline?.uses ?? []).filter(id => {
      const card = cardsById.get(id)
      if (!card || card.kind === 'plotline') return false
      const name = String(card.data?.name ?? '').trim()
      const tail = String(id).split('.').slice(1).join('.')
      // 事实回写建的卡用的是中文可读 id（loc.江北车辆段门口小卖部），name 与尾段相同是正常的真名字；
      // 只有空名，或拼音/ASCII slug 被原样当名字时，才当作占位名。
      return name.length === 0 || (name === tail && /^[A-Za-z0-9_.\-·\s]+$/u.test(tail))
    })
    for (const id of nameless) {
      findings.push(
        f('RESOURCE_UNNAMED', 'info', `ch${pad(chapter.n)}`, `${id} 这张卡还没有名字，没法核对正文里有没有出现（不影响定稿）`, '到「世界设定」里给它起个名字，之后的检查才有依据'),
      )
    }
    const missingPlan = (chapter.outline?.uses ?? []).filter(id => !appeared.has(id) && cardsById.get(id)?.kind !== 'plotline' && !nameless.includes(id))
    if (missingPlan.length > 0) {
      // 名字全部堆进一句话会变成一堵墙（真实书上一条就十几项，作者读完不知道该怎么办）：
      // 只列前三个，其余折成「等 N 项」；单个名字也截短——真实书的卡名常常是一整句话
      const allNames = missingPlan.map(id => {
        const raw = `${cardsById.get(id)?.data?.name ?? id}`
        return raw.length > 12 ? `${raw.slice(0, 12)}…` : raw
      })
      const shownNames = allNames.slice(0, 3)
      const names = allNames.length > shownNames.length ? `${shownNames.join('、')} 等 ${allNames.length} 项` : shownNames.join('、')
      // 地点、物品、伏笔在正文里天然会换说法；人物也常常只写「他/她」。
      // 这是字面匹配的结果，只能当参考，不能当「审校不过/字数不足」那样的事实门；
      // 真正有没有在戏里，要作者点开看。
      const kinds = missingPlan.map(id => cardsById.get(id)?.kind)
      const soft = kinds.every(kind => kind === 'location' || kind === 'item' || kind === 'foreshadowing')
      const code = soft ? (kinds.every(kind => kind === 'location') ? 'PLACE_NOT_NAMED' : 'RESOURCE_NOT_NAMED') : 'PLAN_MISSED'
      findings.push(
        f(
          code,
          'info',
          `ch${pad(chapter.n)}`,
          `章纲写了要在这一章出现「${names}」，正文里没找到`,
          soft ? '正文换个说法很正常；确认一下它确实在戏里就行' : '字面匹配只作参考：可能用了代词或换称；确认确实在戏里，否则补写或改章纲',
        ),
      )
    }
    const dirty = declared.filter(id => id && !cardsById.has(id))
    if (dirty.length > 0) {
      findings.push(f('DIRTY_RESOURCE', 'block', `ch${pad(chapter.n)}`, `引用了设定池里不存在的资源：${[...new Set(dirty)].join('、')}`, '补卡或改章纲'))
    }
  }

  // 单章负载：数的是「读者这一章要新记住多少」，不是「这一章提到过多少张卡」。
  // 老面孔再出现不是负担；「大雍」「北狄」这种背景名出现十次也不该报警。
  // 数的是首次出现的卡，预算跟写手提示词共用 usesBudget。
  const seenEver = new Set()
  const seenNames = new Set()
  const loadName = id => String(cardsById.get(id)?.data?.name ?? id).replace(/\s+/gu, '').toLowerCase()
  for (const chapter of finalized) {
    const appeared = [...new Set(perChapter.get(chapter.n) ?? [])]
    const fresh = appeared.filter(id => !seenEver.has(id))
    // 0.48：同一处「修志馆」可能同时有势力卡和地点卡；读者只需记住一个名字。
    // 负载按归一显示名去重，同章重名只算一次，上一章出现过的同名卡也不再算新设定。
    const freshNamed = []
    const freshNames = new Set()
    for (const id of fresh) {
      const key = loadName(id)
      if (seenNames.has(key) || freshNames.has(key)) continue
      freshNames.add(key)
      freshNamed.push(id)
    }
    for (const id of appeared) {
      seenEver.add(id)
      seenNames.add(loadName(id))
    }
    const budget = usesBudget(chapter.words || book.meta?.chapter_words || 0)
    if (freshNamed.length > budget) {
      const names = freshNamed.slice(0, 6).map(id => cardsById.get(id)?.data?.name ?? id)
      findings.push(
        f(
          'RESOURCE_OVERLOAD',
          'warn',
          `ch${pad(chapter.n)}`,
          `这一章首次出现 ${freshNamed.length} 个新设定（按 ${chapter.words || '?'} 字建议 ≤${budget}）：${names.join('、')}${freshNamed.length > names.length ? '…' : ''}`,
          '把不重要的往后挪，或者只提一句不展开',
        ),
      )
    }
  }

  // 2) 伏笔超期 / 已回收未标记
  for (const card of book.bible.filter(item => item.kind === 'foreshadowing')) {
    const plan = Number(card.data.plan_resolve_chapter ?? 0) || 0
    const status = String(card.data.status ?? '')
    const resolved = /resolved|回收|已收/u.test(status)
    // 0.57：计划回收章本身也应是“到期检查点”——到 chN 已定稿仍未写回，不等到 chN+1 才报。
    // 若章纲已登记 resolves 但卡仍待埋，说明正文未点名/未写回状态，单独提示“只差正文证据”，避免与“完全没安排”混为一条。
    if (!resolved && plan > 0 && lastChapter >= plan) {
      const outlineHits = (Array.isArray(book.chapters) ? book.chapters : [])
        .filter(chapter => chapter.hasMain !== false && Array.isArray(chapter.outline?.resolves) && chapter.outline.resolves.map(String).includes(String(card.id)))
        .map(chapter => Number(chapter.n))
        .filter(n => Number.isFinite(n))
      if (outlineHits.length > 0) {
        findings.push(f(
          'FORESHADOW_OUTLINE_ONLY', 'warn', card.id,
          `章纲第 ${outlineHits.map(pad).join('、')} 章已登记 resolves，但正文还没点名伏笔「${card.data.name}」（${card.id}），卡状态仍「${status || '待埋'}」：回收尚未写回；请在对应章正文写出该伏笔的关键线索/动作，或补卡别名后重新体检，不要只靠章纲登记。`,
          '章纲 resolves 只是计划，必须有正文证据才标 resolved',
        ))
      } else {
        findings.push(f('FORESHADOW_OVERDUE', 'warn', card.id, `伏笔「${card.data.name}」计划在 ch${pad(plan)} 回收，现在已到 ch${pad(lastChapter)} 仍未回收`))
      }
    }
    if (resolved && lastChapter === 0) {
      findings.push(f('FORESHADOW_UNPLANTED', 'info', card.id, `伏笔「${card.data.name}」标记为已回收，但全书还没有定稿章`))
    }
  }

  // 3) 长期未出场（主角/重要人物）
  for (const card of book.bible.filter(item => item.kind === 'character')) {
    const importance = String(card.data.importance ?? 'supporting')
    if (!/protagonist|major/u.test(importance)) continue
    const last = lastSeen.get(card.id) ?? 0
    if (last === 0) continue
    if (lastChapter - last > staleAfterChapters) {
      findings.push(f('CHARACTER_MISSING', 'warn', card.id, `「${card.data.name}」已 ${lastChapter - last} 章未出场（最后 ch${pad(last)}）`, '重要人物长期消失会让读者出戏'))
    }
  }

  // 4) 情节线断线
  for (const card of book.bible.filter(item => item.kind === 'plotline')) {
    const budget = Number(card.data.max_gap_chapters ?? 15) || 15
    const last = lastSeen.get(card.id) ?? 0
    if (last === 0) continue
    if (lastChapter - last > budget) {
      findings.push(f('PLOTLINE_BROKEN', 'warn', card.id, `情节线「${card.data.name}」已 ${lastChapter - last} 章未推进（预算 ${budget}）`))
    }
  }

  // 5) id 前缀错（墨阁里这类卡会整张不可见）
  for (const card of book.bible) {
    if (card.invalidId) {
      findings.push(f('BAD_CARD_ID', 'block', card.id, `卡片 ${card.file} 的 id 前缀与目录不符，工具无法索引`, '按 bible/README.md 的前缀规范改名'))
    }
  }
  return { findings, appearances: perChapter, lastSeen }
}

/**
 * 批次的上游有没有变：生成这批章纲时记下的「总纲 + 章位表」指纹，和现在比。
 * 变了就说明作者改了走向，这一批章纲可能还照着旧路子走。
 */
export function checkUpstream(book, { upstream = '' } = {}) {
  const findings = []
  if (!upstream) return findings
  for (const batch of book.batches) {
    if (!batch.upstream || batch.upstream === upstream) continue
    const done = batch.chapters.filter(chapter => book.chapters.find(item => item.n === chapter.n)?.hasMain).length
    const first = batch.chapters[0]?.n ?? 0
    const last = batch.chapters[batch.chapters.length - 1]?.n ?? 0
    const scope = first > 0 ? `ch${pad(first)}–ch${pad(last)}` : batch.id
    findings.push(
      f(
        'OUTLINE_UPSTREAM_CHANGED',
        done === 0 ? 'warn' : 'info',
        batch.id,
        `总纲或章位表在 ${scope} 的章纲之后改过：这一批（已定稿 ${done}/${batch.chapters.length} 章）可能还照着旧走向`,
        '需要的话用 novel_plan 重排这一批；已经定稿的章不受影响',
      ),
    )
  }
  return findings
}

/* ------------------------------------------------------ 接缝（可机检的部分） */

/** 正文里出现过的「有名字的实体」：卡名、别名、id。 */
function namesIn(text, cards, { aliases = true } = {}) {
  const hit = new Set()
  for (const card of cards) {
    const names = [String(card.data?.name ?? ''), ...(aliases && Array.isArray(card.data?.aliases) ? card.data.aliases.map(String) : [])].filter(item => item.length >= 2)
    for (const name of names) if (text.includes(name)) hit.add(card.id)
  }
  return hit
}

/**
 * 接缝里能机检的三件事（其余仍交给审校）：
 *   1) 章纲的 close 里点到的人 / 物，正文里根本没出现 → 这一章很可能没走到收束；
 *   2) 开头把上一章的结尾又讲了一遍（连续 12 个字以上重合）→ 复述；
 *   3) 上一章结尾出现的人，本章开头三段一个都没有 → 可能没接住。
 * 只报「有证据」的，全部是 warn/info，交给审校与作者判断。
 */
export function checkSeam(book, { gate = 'warn' } = {}) {
  const findings = []
  const cards = book.bible ?? []
  const byN = new Map((book.chapters ?? []).map(chapter => [chapter.n, chapter]))
  for (const chapter of book.chapters ?? []) {
    if (!chapter.hasMain || !chapter.outline) continue
    const text = String(chapter.mainText ?? '')
    if (text.length < 200) continue
    const cardsInText = namesIn(text, cards)
    const close = String(chapter.outline.seam_close ?? '')
    if (close.length > 0) {
      // 只认卡名，不认别名：close 是散文，别名常常是「边界猎户」这种通用角色词，一把就会被误绑到某张卡上。
      const closeIds = namesIn(close, cards, { aliases: false })
      // 只对人物判：物品 / 地点在正文里几乎不会用全名（会写成「那封信」「那处驿站」），
      // 用全名核对必然误报。三本真书实测过：只判人物之后，误报归零。
      const missing = [...closeIds].filter(id => {
        const card = cards.find(item => item.id === id)
        if (!card || card.folder !== 'characters') return false
        return !cardsInText.has(id)
      })
      if (missing.length > 0) {
        const names = [...new Set(missing.map(id => String(cards.find(card => card.id === id)?.data?.name ?? id)))].join('、')
        findings.push(
          f(
            'SEAM_UNCLOSED',
            // 默认也只是字面匹配：第四本真书 ch004 的收束明明走到了（纸边铅笔小字），
            // 只是通篇用「他」没写「沈砚」。默认降为参考；作者主动开 seam_gate='block' 时才硬拦。
            gate === 'block' ? 'block' : 'info',
            `ch${pad(chapter.n)}`,
            `章纲的收束写到了「${names}」，正文里没有出现：这一章可能没有真的走到收束`,
            '要么补上收束那一下，要么把章纲的 close 改得和正文一致',
          ),
        )
      }
    }
    const prev = byN.get(chapter.n - 1)
    if (prev?.hasMain) {
      const prevTail = String(prev.mainText ?? '').trim().split(/\n\s*\n/u).filter(Boolean).slice(-1)[0] ?? ''
      const head = text.trim().split(/\n\s*\n/u).filter(Boolean).slice(0, 3).join('\n')
      // 复述：开头和上一章结尾有 12 字以上的连续重合
      const overlap = longestOverlap(prevTail, head)
      if (overlap >= 12) {
        findings.push(
          f('SEAM_REPEAT', 'info', `ch${pad(chapter.n)}`, `开头和上一章结尾有 ${overlap} 个字连续重合：可能在复述上一章`, '开头换成新动作'),
        )
      }
      // 没接住：上一章结尾提到的人，本章开头三段一个都没有
      const prevIds = namesIn(prevTail, cards)
      const headIds = namesIn(head, cards)
      const dropped = [...prevIds].filter(id => !headIds.has(id))
      if (prevIds.size > 0 && dropped.length === prevIds.size) {
        findings.push(
          f(
            'SEAM_NOT_CONNECTED',
            'info',
            `ch${pad(chapter.n)}`,
            '上一章结尾出现的人物，本章开头三段一个都没接住：读者会觉得断了一下',
            '开头的第一句就让他们中的一个出现',
          ),
        )
      }
    }
  }
  return findings
}

/** 定稿门用：作者把 `seam_gate` 设成 block 时，收束没落地就拦下来。 */
export function seamBlockers(book, n, text) {
  const patched = {
    ...book,
    chapters: (book.chapters ?? []).map(chapter => (chapter.n === n ? { ...chapter, mainText: text, hasMain: true } : chapter)),
  }
  return checkSeam(patched, { gate: 'block' })
    .filter(item => item.scope === `ch${pad(n)}` && item.severity === 'block')
    .map(item => item.message)
}

/** 给审校用：这一章的接缝机检结果（只有它自己的那几条）。 */
export function seamHints(book, n, text) {
  const patched = {
    ...book,
    chapters: (book.chapters ?? []).map(chapter => (chapter.n === n ? { ...chapter, mainText: text, hasMain: true } : chapter)),
  }
  return checkSeam(patched)
    .filter(item => item.scope === `ch${pad(n)}`)
    .map(item => item.message)
}

/** 两段文字最长的连续重合字数（只需知道够不够 12，超了就不再算）。 */
function longestOverlap(a, b) {
  const left = String(a ?? '').replace(/\s+/gu, '')
  const right = String(b ?? '').replace(/\s+/gu, '')
  if (left.length < 12 || right.length < 12) return 0
  let best = 0
  for (let start = 0; start < left.length - 11; start += 1) {
    const window = left.slice(start, start + 12)
    if (right.includes(window)) {
      best = 12
      // 试着往外扩，找到真正的最长值
      let size = 12
      while (size < 80) {
        const next = left.slice(start, start + size + 1)
        if (next.length <= size || !right.includes(next)) break
        size += 1
      }
      best = Math.max(best, size)
      break
    }
  }
  return best
}

/* ------------------------------------------------------ 跨章疲软（pulse） */

export function checkPulse(book, { runLength = 3 } = {}) {
  const findings = []
  const cardsById = new Map(book.bible.map(card => [card.id, card]))
  const { perChapter } = computeAppearances(book.bible, book.chapters)
  const finalized = book.chapters.filter(chapter => chapter.hasMain)
  if (finalized.length < runLength) return findings

  const seenEver = new Set()
  let run = []
  const flush = () => {
    if (run.length >= runLength) {
      findings.push(
        f(
          'STALE_RUN',
          'warn',
          'book',
          `连续 ${run.length} 章（ch${pad(run[0].n)}–ch${pad(run[run.length - 1].n)}）没有新增元素、伏笔回收或情节线推进`,
          '安排一次新场景/新角色/旧伏笔回收，别让中段变成日常流水账',
        ),
      )
    }
    run = []
  }

  for (const chapter of finalized) {
    const ids = perChapter.get(chapter.n) ?? []
    const outline = chapter.outline
    const planted = new Set([...(outline?.plants ?? []), ...(outline?.resolves ?? [])])
    let fresh = 0
    for (const id of ids) {
      if (!seenEver.has(id)) fresh += 1
      seenEver.add(id)
    }
    const resolved = (outline?.resolves ?? []).some(id => {
      const card = cardsById.get(id)
      return card?.kind === 'foreshadowing'
    })
    const plotMoved = ids.some(id => cardsById.get(id)?.kind === 'plotline')
    if (fresh > 0 || resolved || planted.size > 0 || plotMoved) {
      flush()
    } else {
      run.push(chapter)
    }
  }
  flush()
  return findings
}

/* ------------------------------------------------------- 文风漂移（style） */

export function checkStyleDrift(book, { baselineChapters = 5, tolerance = 0.4 } = {}) {
  const findings = []
  const finalized = book.chapters.filter(chapter => chapter.hasMain)
  if (finalized.length <= baselineChapters) return findings
  const baseline = finalized.slice(0, baselineChapters)
  const baseAvg = mean(baseline.map(chapter => sentenceLength(chapter.mainText)))
  if (!(baseAvg > 0)) return findings
  for (const chapter of finalized.slice(baselineChapters)) {
    const value = sentenceLength(chapter.mainText)
    if (!(value > 0)) continue
    const drift = Math.abs(value - baseAvg) / baseAvg
    if (drift > tolerance) {
      findings.push(
        f(
          'STYLE_DRIFT',
          'info',
          `ch${pad(chapter.n)}`,
          `平均句长 ${value.toFixed(1)} vs 基准 ${baseAvg.toFixed(1)}（偏离 ${(drift * 100).toFixed(0)}%）`,
          '长跑演进是正常的；只有读者反馈「不像同一本书」时才需要修正基准',
        ),
      )
    }
  }
  return findings
}

function sentenceLength(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  const body = parseFrontmatter(text).body
  const sentences = body.split(/[。！？!?…]+/u).map(item => item.trim()).filter(item => countProse(item) > 0)
  if (sentences.length === 0) return 0
  return sentences.reduce((sum, item) => sum + countProse(item), 0) / sentences.length
}

function mean(values) {
  const nums = values.filter(value => value > 0)
  return nums.length === 0 ? 0 : nums.reduce((sum, value) => sum + value, 0) / nums.length
}

/**
 * 章名重复：目录里一眼就看得见，也常常意味着两章写的是同一件事
 * （实跑里撞过两次：第 9 章和第 11 章都叫「假旗换真报」）。
 */
export function checkTitles(book) {
  const findings = []
  const seen = new Map()
  const accepted = []
  for (const chapter of book.chapters ?? []) {
    const title = String(chapter.title ?? '').trim()
    if (title.length === 0) continue
    const key = title.replace(/\s+/gu, '')
    if (seen.has(key)) {
      const first = seen.get(key)
      findings.push(
        f('TITLE_DUPLICATE', 'warn', `ch${pad(chapter.n)}`, `第 ${first} 章和第 ${chapter.n} 章都叫「${title}」`, '改掉其中一个；同名章在目录里像是同一章写了两遍'),
      )
      continue
    }
    const near = accepted.find(item => isNearDuplicateTitle(title, item.title))
    if (near) {
      findings.push(
        f('TITLE_SIMILAR', 'warn', `ch${pad(chapter.n)}`, `第 ${near.n} 章《${near.title}》与第 ${chapter.n} 章《${title}》只是换了虚词/近义字，目录里像同一章写了两遍（近重复）`, '两章标题与核心动作要有可辨认的差异；不要只删“的”或加“连夜”绕过同名检查'),
      )
    }
    seen.set(key, chapter.n)
    accepted.push({ n: chapter.n, title })
  }
  return findings
}

/* ---------------------------------------------------------------- 总门 */

/**
 * 全书体检。
 * @returns {{ok:boolean, blocking:number, findings:Array, group:object, stats:object}}
 */
export function healthReport(book, options = {}) {
  const outline = checkOutline(book)
  const ledger = checkLedger(book, options.ledger)
  const pulse = checkPulse(book, options.pulse)
  const style = checkStyleDrift(book, options.style)
  const continuity = options.continuity ? checkContinuity(book, options.continuity) : []
  const upstream = checkUpstream(book, options.upstream ?? {})
  const seam = checkSeam(book, { gate: options.seamGate ?? 'warn' })
  const titles = checkTitles(book)
  const minds = Array.isArray(options.minds) ? options.minds : []
  const factsStale = Array.isArray(options.factsStale) ? options.factsStale : []
  const canonFindings = Array.isArray(options.canon) ? options.canon : []
  // 定稿后维护（facts / 摘要 / 完本标记）没做完的章：不拦定稿（稿子已经认可），但必须让作者看见。
  const maintenance = (Array.isArray(options.maintenance) ? options.maintenance : []).map(entry => {
    const n = Number(entry?.n) || 0
    const why = String(entry?.lastError ?? '').replace(/\s+/gu, ' ').trim().slice(0, 80)
    return f(
      'MAINTENANCE_PENDING',
      'warn',
      `ch${pad(n)}`,
      `第 ${n} 章定稿后的回写还没有完成${why ? `（${why}）` : ''}`,
      '下次自动连载/定稿时会自动补做；也可以到章页重新定稿一次',
    )
  })
  // 字数达标与章数完本分开：全章定稿了但正文不到目标的 85%，给一条全书级的建议（不拦定稿、不改旧书）。
  const targetWords = Number(book.meta?.target_words) || 0
  const totalChapters = Number(targetChapters(book.meta)) || 0
  const finalChapters = book.chapters.filter(chapter => chapter.hasMain && typeof chapter.mainText === 'string' && chapter.mainText.trim().length > 0)
  const finalWords = finalChapters.reduce((sum, chapter) => sum + countWords(chapter.mainText), 0)
  const tunedRatio = Number(book.meta?.tuning?.min_words_ratio)
  const wordRatio = tunedRatio > 0 && tunedRatio < 1 ? tunedRatio : 0.85
  const wordMin = targetWords > 0 ? Math.round(targetWords * wordRatio) : 0
  const wordsShortfall =
    totalChapters > 0 && finalChapters.length >= totalChapters && targetWords > 0 && finalWords > 0 && finalWords < wordMin
      ? [
          f(
            'WORDS_SHORTFALL',
            'warn',
            'book',
            `${finalChapters.length} 章已定稿，但合计 ${finalWords} 字，只有目标 ${targetWords} 字的 ${Math.round((finalWords / targetWords) * 100)}%（至少 ${wordMin} 字才算字数达标，差 ${wordMin - finalWords} 字）`,
            '章数完本不等于字数达标：逐章返修补写不足的章，或到设置把目标字数改成你认可的数',
          ),
        ]
      : []
  const findings = [...outline, ...ledger.findings, ...pulse, ...style, ...continuity, ...upstream, ...seam, ...titles, ...maintenance, ...wordsShortfall, ...minds, ...factsStale, ...canonFindings]
  findings.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9))
  const counts = {
    block: findings.filter(item => item.severity === 'block').length,
    warn: findings.filter(item => item.severity === 'warn').length,
    info: findings.filter(item => item.severity === 'info').length,
  }
  counts.actionable = counts.block + counts.warn
  return {
    ok: counts.block === 0,
    blocking: counts.block,
    counts,
    findings,
    group: {
      outline: outline.length,
      ledger: ledger.findings.length,
      pulse: pulse.length,
      style: style.length,
      continuity: continuity.length,
      upstream: upstream.length,
      seam: seam.length,
      titles: titles.length,
      maintenance: maintenance.length,
      canon: canonFindings.length,
    },
    stats: {
      chapters: book.chapters.length,
      finalized: finalizedCount(book),
      cards: book.bible.length,
      lastChapter: book.chapters.length > 0 ? book.chapters[book.chapters.length - 1].n : 0,
    },
  }
}

/** 体检行文：把「建议修」与只是「参考」的条数分开说，别把 27 条参考都写成要作者处理的建议。 */
export function healthSummaryLine(health) {
  const findings = Array.isArray(health?.findings) ? health.findings : []
  const counts = health?.counts ?? {
    block: findings.filter(item => item.severity === 'block').length,
    warn: findings.filter(item => item.severity === 'warn').length,
    info: findings.filter(item => item.severity === 'info').length,
  }
  if (!health?.ok) {
    const extras = [counts.warn > 0 ? `建议修 ${counts.warn} 条` : '', counts.info > 0 ? `参考 ${counts.info} 条` : ''].filter(Boolean).join(' · ')
    return `体检：${counts.block} 条必须修${extras ? ` · ${extras}` : ''}`
  }
  if (counts.warn === 0) return counts.info > 0 ? `体检：通过（${counts.info} 条参考）` : '体检：通过'
  return `体检：通过（建议修 ${counts.warn} 条${counts.info > 0 ? ` · 参考 ${counts.info} 条` : ''}）`
}

export function formatFindings(findings, { limit = 15 } = {}) {
  if (findings.length === 0) return '体检通过：没有发现问题。'
  const lines = findings.slice(0, limit).map(item => {
    const tag = item.severity === 'block' ? '必须修' : item.severity === 'warn' ? '建议修' : '参考'
    return `- [${tag}] ${item.scope} · ${item.message}${item.hint ? `（${item.hint}）` : ''}`
  })
  if (findings.length > limit) lines.push(`- …另有 ${findings.length - limit} 条`)
  return lines.join('\n')
}

/* ------------------------------------------------------ 定稿前的硬门 */

/**
 * 定稿守卫：行文扫描 + 审校结论 + 章纲存在性。
 * @returns {{pass:boolean, reasons:string[]}}
 */
const VERDICT_LABELS = { consistency: '设定一致', seam: '接缝', prose: '行文', pace: '节奏', continuity: '前后衔接' }

/**
 * @param {object} input
 * @param {string} input.text 要定稿的那一版正文
 * @param {object|null} input.review 最近一次审校（含 text_hash = 它审的是哪一版）
 * @param {object|null} input.outline
 * @param {object} [input.rules]
 * @param {boolean} [input.requireReview] true = 没审过、或审的不是这一版，都不许定稿
 * @param {string} [input.hash] 这一版正文的内容指纹
 * @param {string} [input.reviewerVersion] 当前审校口径的版本指纹（报告里记的是出报告时的）
 */
export function finalizeGuard({ text, review, outline, rules, requireReview = false, hash = '', outlineHash = '', reviewerVersion = '', reviewerModel = '', worldEpoch = '', seam = [], extraReasons = [] }) {
  const reasons = [...(Array.isArray(extraReasons) ? extraReasons : [])]
  // 接缝硬门（默认关；作者在 book.toml 里把 seam_gate 设成 block 才生效）
  for (const item of Array.isArray(seam) ? seam : []) reasons.push(`接缝：${item}`)
  if (!outline) reasons.push('没有章纲，无法判断这一章该收在哪里')
  const scan = scanProse(text, rules)
  if (scan.level === 'block') {
    for (const item of scan.issues.filter(entry => entry.severity === 'block')) reasons.push(`行文红线：${item.message}`)
  }
  // 审校报告只对它审过的那一版有效：稿子改过之后，旧的「通过」不能沿用。
  // 正文/章纲/审校口径/本书指定审校模型：与返修、章节页共用同一判定。
  const freshness = reviewFreshness(review, { textHash: hash, outlineHash, reviewerVersion, reviewerModel, worldEpoch })
  const { textStale, outlineStale, versionStale, modelStale, worldStale, stale } = freshness
  if (requireReview && !review) reasons.push('这一版还没有审校过：先审校，再定稿')
  else if (requireReview && textStale) reasons.push('稿子在上次审校之后改过了：需要重新审校这一版')
  else if (requireReview && outlineStale) reasons.push('章纲在上次审校之后改过了：需要按新的章纲重审这一版')
  else if (requireReview && modelStale) reasons.push('本书指定的审校模型在上次审校之后变了：需要用当前模型重审这一版')
  else if (requireReview && worldStale) reasons.push('世界设定重做后这份旧审校已作废：需要在新设定下重新审校这一版')
  else if (requireReview && versionStale) {
    reasons.push(
      String(review?.reviewer_version ?? '').length === 0
        ? '这份审校报告来自旧版本（没有审校口径版本）：需要重新审校这一版'
        : '审校口径（提示词）已经变了：需要重新审校这一版',
    )
  }
  if (review && !stale) {
    if (String(review.overall ?? '').toLowerCase() === 'blocked') reasons.push('审校没有通过，需要先按审校意见返修')
    const verdicts = review.verdicts ?? {}
    const fails = Object.entries(verdicts).filter(([, value]) => String(value).toLowerCase() === 'fail')
    if (fails.length > 0) reasons.push(`审校未通过项：${fails.map(([key]) => VERDICT_LABELS[key] ?? key).join('、')}`)
  }
  return { pass: reasons.length === 0, reasons, scan, stale, freshness }
}

/* ------------------------------------------------------ 设定连续性 */

/**
 * 用变更日志和地图查两类「读者会出戏」的问题：
 *   · 人物一章之内跨了好几段路（或去了地图上不相通的地方）
 *   · 已经死了的人物后面又出场
 * 都只是提醒：回忆、被人提起、快马加鞭，都可能是合理的。
 */
export function checkContinuity(book, { facts = [], map = null } = {}) {
  const findings = []
  const cardsById = new Map(book.bible.map(card => [card.id, card]))
  const nameOf = id => String(cardsById.get(id)?.data?.name ?? id)
  const active = facts.filter(entry => entry && !entry.undone && !entry.superseded)

  if (map && Array.isArray(map.roads) && map.roads.length > 0) {
    // 地图上没有这个地方（新地点卡还没指定所在板块）：无从判断。
    // 不能因为它没画上去就说「两地不相通」——那是地图不完整，不是剧情有问题。
    const onMap = new Set([...(map.regions ?? []).map(region => region.id), ...(map.sites ?? []).map(site => site.id)])
    for (const entry of active) {
      if (entry.field !== 'location' || !entry.from || !entry.to) continue
      if (!onMap.has(entry.from) || !onMap.has(entry.to)) continue
      const hops = hopsBetween(map, entry.from, entry.to)
      if (hops === Infinity) {
        findings.push(f('UNREACHABLE_MOVE', 'warn', `ch${pad(entry.chapter)}`, `「${nameOf(entry.card)}」这一章从${nameOf(entry.from)}到了${nameOf(entry.to)}，但地图上两地不相通`, '补一条通路，或在正文里交代他是怎么过去的'))
      } else if (hops >= 3) {
        findings.push(f('LONG_JUMP', 'info', `ch${pad(entry.chapter)}`, `「${nameOf(entry.card)}」这一章从${nameOf(entry.from)}到了${nameOf(entry.to)}，中间隔着 ${hops} 段路`, '确认正文交代了赶路或时间跨度'))
      }
    }
  }

  const deaths = new Map()
  for (const entry of active) {
    if (entry.field !== 'status') continue
    if (/已故|死亡|身亡|牺牲|遇害/u.test(String(entry.to ?? ''))) deaths.set(entry.card, entry.chapter)
    else deaths.delete(entry.card)
  }
  if (deaths.size > 0) {
    const { perChapter } = computeAppearances(book.bible, book.chapters)
    for (const [id, chapter] of deaths) {
      const later = [...perChapter.entries()].filter(([n, ids]) => n > chapter && ids.includes(id)).map(([n]) => n)
      if (later.length > 0) {
        findings.push(f('DEAD_APPEARS', 'warn', `ch${pad(later[0])}`, `「${nameOf(id)}」在第 ${chapter} 章已故，但第 ${later.slice(0, 4).join('、')} 章的正文里又出现了他的名字`, '如果是回忆或被人提起可以忽略；如果是活着出场就要改'))
      }
    }
  }
  return findings
}

function f(code, severity, scope, message, hint) {
  return { code, severity, scope, message, ...(hint ? { hint } : {}) }
}
