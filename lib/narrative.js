/**
 * 墨阁 · 叙事约束小工具（0.42.0）
 *
 * 纯函数，不读写磁盘：
 *   · 章纲新增的证据链（线索→推断→结论）与场面类型解析/规整；
 *   · 章名近重复相似度（去掉“的/了”等虚词后仍相同/高度相似）；
 *   · 用于判断证据链文字是否落进正文的轻量覆盖率。
 */

export const SCENE_TYPE_VOCAB = ['查证', '对质', '潜入', '追踪', '对话', '谈判', '行动', '救援', '冲突', '战斗', '揭示', '回忆', '日常', '过渡', '仪式', '公审']

const SCENE_ALIASES = [
  [/查档|查案|取证|验料|验碑|摸碑|搜证|调查|盘问/u, '查证'],
  [/审讯|质问|逼问|当面对峙|对簿/u, '对质'],
  [/潜行|夜探|夜闯|翻墙|暗访/u, '潜入'],
  [/追查|跟踪|盯梢|尾随|寻人/u, '追踪'],
  [/交谈|闲谈|问答|探问/u, '对话'],
  [/交涉|交易|讨价|劝说/u, '谈判'],
  [/营救|救人|脱身|突围/u, '救援'],
  [/打斗|厮杀|武斗/u, '战斗'],
  [/揭晓|揭穿|真相|认罪|坦白/u, '揭示'],
  [/追忆|闪回|往事/u, '回忆'],
  [/公堂|大典|公审|仪式|大堂/u, '公审'],
]

export function normalizeSceneTypes(value) {
  let list = value
  if (typeof list === 'string') {
    const text = list.trim()
    if (!text) return []
    if (text.startsWith('[')) {
      try { list = JSON.parse(text) } catch { list = null }
    }
    if (!Array.isArray(list)) list = text.split(/[,，、/|；;\s]+/u)
  }
  if (!Array.isArray(list)) return []
  const out = []
  for (const raw of list) {
    let text = String(raw ?? '').replace(/\s+/gu, '').slice(0, 16)
    if (!text) continue
    for (const [re, canonical] of SCENE_ALIASES) {
      if (re.test(text)) { text = canonical; break }
    }
    if (!out.includes(text)) out.push(text)
  }
  return out.slice(0, 4)
}

function evidenceOne(item) {
  if (!item || typeof item !== 'object') return null
  const pick = (...keys) => keys.map(key => String(item[key] ?? '').replace(/\s+/gu, ' ').trim()).find(Boolean) ?? ''
  const clue = pick('clue', '线索', 'evidence')
  const inference = pick('inference', '推断', 'reasoning', '推理', 'reason')
  const conclusion = pick('conclusion', '结论', 'claim', 'result')
  if (!clue && !inference && !conclusion) return null
  return { clue: clue.slice(0, 180), inference: inference.slice(0, 260), conclusion: conclusion.slice(0, 140) }
}

/**
 * 把模型/作者写的证据链统一成 [{clue, inference, conclusion}]。
 * 接受 JSON 字符串（frontmatter 存法）、字符串数组（“线索：A → 推断：B → 结论：C”）或对象数组。
 */
export function normalizeEvidenceChain(value) {
  let raw = value
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text || text === '[]' || text === '—' || text === '-') return []
    try {
      const parsed = JSON.parse(text)
      raw = parsed
    } catch {
      raw = text.split(/\r?\n+/u).map(line => line.replace(/^\s*(?:[-*]|\d+[.、)）])\s*/u, '').trim()).filter(Boolean)
    }
  }
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const text = item.replace(/^\s*(?:[-*]|\d+[.、)）])\s*/u, '').trim()
      if (!text) continue
      const parts = text.split(/\s*(?:→|->|⇒|＞|>|\||｜)\s*/u)
      const asObj = parts.length >= 3
        ? { clue: parts[0], inference: parts[1], conclusion: parts.slice(2).join(' ') }
        : (() => {
            const get = (label, next) => {
              const re = new RegExp(`${label}[：:]\\s*([\\s\\S]*?)(?=\\s*(?:${next})[：:]|$)`, 'u')
              return re.exec(text)?.[1]?.trim() ?? ''
            }
            return { clue: get('线索', '推断|推理|结论'), inference: get('推断|推理', '结论'), conclusion: get('结论', '$^') }
          })()
      const one = evidenceOne({
        clue: String(asObj.clue ?? '').replace(/^(?:线索|clue)[：:]\s*/iu, ''),
        inference: String(asObj.inference ?? '').replace(/^(?:推断|推理|inference)[：:]\s*/iu, ''),
        conclusion: String(asObj.conclusion ?? '').replace(/^(?:结论|conclusion)[：:]\s*/iu, ''),
      })
      if (one) out.push(one)
    } else {
      const one = evidenceOne(item)
      if (one) out.push(one)
    }
  }
  return out.slice(0, 4)
}

export function evidenceChainText(chain) {
  return normalizeEvidenceChain(chain)
    .map((item, i) => `${i + 1}. 线索：${item.clue} → 推断：${item.inference} → 结论：${item.conclusion}`)
    .join('\n')
}

function looseTitle(value) {
  return String(value ?? '')
    .replace(/[《》「」『』“”"'‘’·.、:：!！?？,，;；\s]/gu, '')
    .replace(/^第[0-9零一二三四五六七八九十百千万]+章[-—]?/u, '')
    .replace(/[的了着过地得]/gu, '')
    .toLowerCase()
}

/** 0..1；去虚词后相同给 1；其余按字符集合 Dice。短标题从严。 */
export function titleSimilarity(a, b) {
  const x = looseTitle(a)
  const y = looseTitle(b)
  if (!x || !y) return 0
  if (x === y) return Math.min(x.length, y.length) >= 3 ? 1 : 0
  if (Math.min(x.length, y.length) < 4) return 0
  const A = new Set([...x])
  const B = new Set([...y])
  let hit = 0
  for (const ch of A) if (B.has(ch)) hit += 1
  return (2 * hit) / (A.size + B.size)
}

export function isNearDuplicateTitle(a, b) {
  const x = looseTitle(a)
  const y = looseTitle(b)
  if (!x || !y) return false
  if (x === y) return Math.min(x.length, y.length) >= 3
  return Math.min(x.length, y.length) >= 4 && titleSimilarity(x, y) >= 0.8
}

const STOP_BIGRAMS = new Set(['一个', '这个', '那个', '什么', '不是', '没有', '已经', '可以', '他们', '她们', '自己', '知道', '出来', '起来', '时候', '地方', '因为', '所以', '但是', '然后', '如果', '只是', '还是', '就是', '这里', '那里', '他的', '她的', '它的', '一下', '这样', '那样', '里面', '外面', '上来', '下来', '过去', '过来'])

function hanBigrams(text) {
  const s = String(text ?? '').replace(/[^\p{Script=Han}]/gu, '')
  const set = new Set()
  for (let i = 0; i + 1 < s.length; i += 1) set.add(s.slice(i, i + 2))
  return set
}

export function evidenceCoverage(source, text) {
  const src = String(source ?? '').replace(/[^\p{Script=Han}]/gu, '')
  const hay = String(text ?? '').replace(/[^\p{Script=Han}]/gu, '')
  if (!src) return 1
  if (src.length <= 2) return hay.includes(src) ? 1 : 0
  const srcBigrams = [...hanBigrams(src)].filter(g => !STOP_BIGRAMS.has(g))
  if (srcBigrams.length === 0) return 1
  const textBigrams = hanBigrams(hay)
  const hit = srcBigrams.filter(g => textBigrams.has(g)).length
  return hit / srcBigrams.length
}

export function evidenceGapFindings(chain, text, n) {
  const items = normalizeEvidenceChain(chain)
  const findings = []
  for (const [index, item] of items.entries()) {
    const clueCov = evidenceCoverage(item.clue, text)
    const conclusionCov = evidenceCoverage(item.conclusion, text)
    if (clueCov < 0.25 || conclusionCov < 0.2) {
      findings.push({
        code: 'EVIDENCE_TEXT_MISSING',
        severity: 'warn',
        scope: `ch${String(n).padStart(3, '0')}`,
        chapter: n,
        message: `第 ${n} 章章纲的证据链第 ${index + 1} 条落入正文不足（线索覆盖 ${Math.round(clueCov * 100)}%、结论覆盖 ${Math.round(conclusionCov * 100)}%）：线索「${item.clue.slice(0, 40)}」→ 结论「${item.conclusion.slice(0, 36)}」`,
        hint: '正文里写出这条线索与结论（可换措辞，但读者要能复核）；若本章不需要该推理，回改章纲证据链而不是让正文凭空跳步',
        evidence: { index, clue: item.clue, inference: item.inference, conclusion: item.conclusion, clueCoverage: Number(clueCov.toFixed(2)), conclusionCoverage: Number(conclusionCov.toFixed(2)) },
      })
    }
  }
  return findings
}

/**
 * 0.44 跨章动作套语/口癖。只做保守的“近章用滥”提醒，不当作硬门：
 * 同一动作标签在近 recent 个定稿章里跨 ≥minChapters 章出现 ≥minHits 次就报。
 * 不是禁词——作者仍可用，但写手/审校会看到它已被用滥，鼓励换具体动作或留白。
 */
export const HABIT_PHRASES = [
  '指腹', '停住', '没应声', '没有应声', '顿了顿', '顿了一下', '半晌', '沉默',
  '没有立刻', '没有马上', '看了他一眼', '看了她一眼', '低声说', '沉声说', '轻声说',
  '没说话', '没有说话', '收回目光', '抬眼', '垂眸', '垂眼', '攥紧', '喉结', '眉心', '嘴角', '指节',
]

export function overusedHabitPhrases(book, { throughChapter = null, recent = 20, minChapters = 4, minHits = 6 } = {}) {
  const limit = throughChapter === null || throughChapter === undefined ? Infinity : Number(throughChapter)
  const chapters = (Array.isArray(book?.chapters) ? book.chapters : [])
    .filter(item => item && item.hasMain && typeof item.mainText === 'string' && Number(item.n) > 0 && Number(item.n) <= limit)
    .sort((a, b) => Number(a.n) - Number(b.n))
    .slice(-Math.max(1, Number(recent) || 20))
  if (chapters.length < minChapters) return []
  const out = []
  for (const phrase of HABIT_PHRASES) {
    let hits = 0
    const chapterNumbers = []
    for (const chapter of chapters) {
      let count = 0
      let from = 0
      for (;;) {
        const idx = chapter.mainText.indexOf(phrase, from)
        if (idx < 0) break
        count += 1
        from = idx + phrase.length
      }
      if (count > 0) {
        hits += count
        chapterNumbers.push(Number(chapter.n))
      }
    }
    if (hits >= minHits && chapterNumbers.length >= minChapters) out.push({ phrase, hits, chapters: chapterNumbers.length, chapterNumbers })
  }
  return out.sort((a, b) => b.hits - a.hits || b.chapters - a.chapters || a.phrase.localeCompare(b.phrase))
}

export function renderOverusedHabits(book, options = {}) {
  const list = overusedHabitPhrases(book, options)
  if (list.length === 0) return ''
  const recent = Math.max(1, Number(options.recent) || 20)
  const lines = [`近 ${recent} 个定稿章里这些动作/口癖已经用滥（不是禁词；本章不要再用它们当默认反应，换成具体动作、对白或留白）：`]
  for (const item of list.slice(0, 8)) {
    lines.push(`- 「${item.phrase}」出现 ${item.hits} 次，跨 ${item.chapters} 章（ch${item.chapterNumbers.slice(0, 8).join('、ch')}）`)
  }
  return lines.join('\n')
}
