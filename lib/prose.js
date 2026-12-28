/**
 * 墨阁 · 小说工坊 —— 确定性行文扫描（不调用模型）。
 *
 * 对应墨阁 `internal/novel/prose.go` 的红线口径 + 本书 AGENTS.md 的写作纪律。
 * 这里是「机器可判定」的那部分：模型说什么都不算，扫描通过才算。
 */
import { countProse, parseFrontmatter } from './util.js'
import { LENGTH_POLICY } from './length-policy.js'

/** 万能副词（每章预算 5 处）。 */
export const WEAK_ADVERBS = ['缓缓', '淡淡', '微微', '轻轻', '静静', '默默', '深深']

/** 情绪贴标签：把情绪写成结论，而不是演出来。 */
const EMOTION_LABELS = [
  /感到(?:一阵|十分|非常|无比|有些|些许)?(?:愤怒|害怕|恐惧|悲伤|难过|高兴|开心|紧张|焦虑|失望|绝望|惊讶|疑惑|羞愧|尴尬)/gu,
  /(?:心里|内心)(?:一阵|十分|非常|无比)?(?:愤怒|害怕|恐惧|悲伤|难过|高兴|开心|紧张|焦虑|失望|绝望)/gu,
  /(?:他|她|我|你)(?:很|非常|十分|无比)(?:愤怒|害怕|恐惧|悲伤|难过|高兴|开心|紧张|焦虑|失望|绝望)/gu,
]

/** 戏剧化套话（AI 腔的高频标记）。 */
const CLICHES = [
  '心中暗道',
  '心中暗想',
  '心里暗想',
  '眸中闪过',
  '眼神中闪过',
  '眼底闪过',
  '嘴角勾起',
  '嘴角微微上扬',
  '不由得',
  '不由自主',
  '空气仿佛凝固',
  '时间仿佛静止',
  '仿佛时间',
  '像是被按下了暂停',
  '一丝不易察觉',
  '不易察觉的',
  '如遭雷击',
  '如坠冰窟',
  '冷汗直流',
  '头皮发麻',
  '不寒而栗',
]

/** 占位符：未完成的稿子绝不能定稿。 */
const PLACEHOLDERS = [
  { pattern: /\[待补充\]/gu, label: '[待补充]' },
  { pattern: /\[待补\]/gu, label: '[待补]' },
  { pattern: /[【（(]\s*待补(?:充|全)?\s*[】）)]/gu, label: '[待补…]' },
  { pattern: /\bTODO\b/gu, label: 'TODO' },
  { pattern: /\bFIXME\b/gu, label: 'FIXME' },
  { pattern: /\bTBD\b/gu, label: 'TBD' },
  // 只认真正的占位形态：独占一行（可带结尾标点）。不拦截“等待补给/期待补给/等待补充说明”等正常中文。
  { pattern: /(?:^|\n)[ \t]*待补(?:充|全)?[ \t]*(?:[。.!！?？…]+)?[ \t]*(?=\n|$)/gmu, label: '待补…' },
  { pattern: /此处省略/gu, label: '此处省略' },
  { pattern: /[（(]\s*(?:略|未完|待续)\s*[）)]/gu, label: '（略）' },
  { pattern: /\bxxx+\b/giu, label: 'xxx' },
]

/** 模型/字段残片：长提示或中英文混杂生成时偶发的坏 token；不是全书禁用英文。 */
const STRAY_ARTIFACTS = [
  { pattern: /\b(?:Remarks|undefined|null|NaN|None|N\/A)\b/gu, label: '模型/字段残片' },
  { pattern: /\b(?:lorem ipsum|as an AI|I cannot|I'm sorry)\b/giu, label: '指令/占位英文' },
]

/** 工作记忆编号绝不允许落进正文。 */
const WORKING_IDS = [
  { pattern: /\bch\d{3}\b/gu, label: 'chNNN' },
  { pattern: /\bbatch-\d+\b/gu, label: 'batch-NNN' },
  { pattern: /\b(?:char|item|power|world|loc|fs|plot|tl|rel|fac)\.[\w\u4e00-\u9fff-]+/gu, label: '资源 id（如 fs.xxx）' },
]

export const DEFAULT_RULES = {
  adverbBudget: 5,
  maxParagraphChars: 400,
  minChapterWords: 800,
  maxChapterWords: 9000,
  maxCliché: 3,
  maxEmotionLabels: 2,
}

/**
 * 扫描一章正文。
 * @param {string} text 正文（可带 frontmatter）
 * @param {object} [rules] 覆盖 DEFAULT_RULES
 * @returns {{ok:boolean, level:'pass'|'warn'|'block', issues:Array, stats:object}}
 */
export function scanProse(text, rules = {}) {
  const config = { ...DEFAULT_RULES, ...rules }
  const body = parseFrontmatter(text).body
  const issues = []

  const chars = countProse(body)
  if (chars === 0) {
    issues.push(issue('EMPTY', 'block', '正文为空'))
  }

  // 1) 占位符
  for (const { pattern, label } of PLACEHOLDERS) {
    const hits = matchAll(body, pattern)
    if (hits.length > 0) {
      issues.push(issue('PLACEHOLDER', 'block', `残留占位符 ${label} ×${hits.length}`, hits[0].snippet))
    }
  }
  for (const { pattern, label } of STRAY_ARTIFACTS) {
    const hits = matchAll(body, pattern)
    if (hits.length > 0) {
      issues.push(issue('STRAY_TOKEN', 'block', `正文出现${label}「${hits[0].text}」×${hits.length}`, hits[0].snippet))
    }
  }

  // 2) 工作记忆编号
  for (const { pattern, label } of WORKING_IDS) {
    const hits = matchAll(body, pattern)
    if (hits.length > 0) {
      issues.push(issue('WORKING_ID', 'block', `正文出现工作记忆编号 ${label} ×${hits.length}`, hits[0].snippet))
    }
  }

  // 2b) 作者在插件配置里自定的禁写内容（正则）。写错的正则、能匹配空串的正则直接忽略。
  for (const source of Array.isArray(config.forbiddenPatterns) ? config.forbiddenPatterns : []) {
    let pattern
    try {
      pattern = new RegExp(String(source), 'gu')
    } catch {
      continue
    }
    if (pattern.test('')) continue
    pattern.lastIndex = 0
    const hits = matchAll(body, pattern)
    if (hits.length > 0) {
      issues.push(issue('FORBIDDEN', 'block', `出现了禁写内容「${String(source).slice(0, 24)}」×${hits.length}`, hits[0].snippet))
    }
  }

  // 3) 万能副词预算
  const adverbHits = []
  for (const adverb of WEAK_ADVERBS) {
    for (const hit of matchAll(body, new RegExp(escapeRegExp(adverb), 'gu'))) adverbHits.push({ adverb, ...hit })
  }
  if (adverbHits.length > config.adverbBudget) {
    issues.push(
      issue(
        'WEAK_ADVERB',
        'warn',
        `万能副词 ${adverbHits.length} 处 > 预算 ${config.adverbBudget}：${summarizeAdverbs(adverbHits)}`,
        adverbHits[0].snippet,
      ),
    )
  }

  // 4) 戏剧化套话
  const clicheHits = []
  for (const cliche of CLICHES) {
    const hits = matchAll(body, new RegExp(escapeRegExp(cliche), 'gu'))
    for (const hit of hits) clicheHits.push({ word: cliche, ...hit })
  }
  if (clicheHits.length > config.maxCliché) {
    issues.push(
      issue(
        'CLICHE',
        'warn',
        `戏剧化套话 ${clicheHits.length} 处 > 预算 ${config.maxCliché}：${uniqWords(clicheHits).join('、')}`,
        clicheHits[0].snippet,
      ),
    )
  }

  // 5) 情绪贴标签
  const emotionHits = []
  for (const pattern of EMOTION_LABELS) {
    for (const hit of matchAll(body, pattern)) emotionHits.push(hit)
  }
  if (emotionHits.length > config.maxEmotionLabels) {
    issues.push(issue('EMOTION_LABEL', 'warn', `情绪贴标签 ×${emotionHits.length}（应改写为生理反应+微动作）`, emotionHits[0].snippet))
  }

  // 6) 段落过长
  const paragraphs = body.split(/\n{1,}/u).map(item => item.trim()).filter(Boolean)
  const longParagraphs = paragraphs.filter(item => countProse(item) > config.maxParagraphChars)
  if (longParagraphs.length > 0) {
    issues.push(issue('LONG_PARAGRAPH', 'warn', `超长段落 ×${longParagraphs.length}（>${config.maxParagraphChars} 字，手机阅读会闷）`))
  }

  // 7) 字数：目标字数 + 本书生效策略（旧书无策略时保持旧口径：超过 135% 只 warn）
  if (chars > 0 && chars < config.minChapterWords) {
    issues.push(issue('TOO_SHORT', 'warn', `本章 ${chars} 字 < 下限 ${config.minChapterWords}`))
  }
  const target = Number(config.targetWords) > 0 ? Number(config.targetWords) : 0
  const policy = config.lengthPolicy && typeof config.lengthPolicy === 'object' ? config.lengthPolicy : null
  const aimRatio = Number(policy?.aimRatio) > 0 ? Number(policy.aimRatio) : LENGTH_POLICY.aimMaxRatio
  const warnRatio = Number(policy?.warnRatio) > 0 ? Number(policy.warnRatio) : LENGTH_POLICY.softMaxRatio
  const hardRatio = Number(policy?.hardRatio) > 0 ? Number(policy.hardRatio) : 0
  const warnLimit = target > 0 ? Math.round(target * warnRatio) : config.maxChapterWords
  // 新书可显式开启「目标字数下限」硬门（book.toml [tuning].min_words_ratio = 0.85）。
  // 老书没有这个键 → 不追溯拦截；写手提示词里的 85% 规则仍在，但不再只靠模型自觉。
  const minRatio = Number(config.minWordsRatio)
  if (target > 0 && Number.isFinite(minRatio) && minRatio > 0 && minRatio < 1 && chars > 0) {
    const minWords = Math.round(target * minRatio)
    if (chars < minWords) {
      issues.push(
        issue(
          'TOO_SHORT_TARGET',
          'block',
          `本章 ${chars} 字，低于目标 ${target} 字的 ${Math.round(minRatio * 100)}%（至少 ${minWords} 字）。补写具体动作、对白或环境细节到 ${minWords}–${Math.round(target * aimRatio)} 字，不要新增支线或重复凑字`,
        ),
      )
    }
  }
  const hardWords = target > 0 && hardRatio > 0 ? Math.round(target * hardRatio) : 0
  if (hardWords > 0 && chars > hardWords) {
    issues.push(
      issue(
        'TOO_LONG',
        'block',
        `本章 ${chars} 字，超过目标 ${target} 字的硬上限 ${hardWords} 字（${Math.round(hardRatio * 100)}%）。先精简/改写，回到硬上限以内再定稿；只有作者显式强制定稿才能越过`,
      ),
    )
  } else if (chars > warnLimit) {
    issues.push(
      issue(
        'TOO_LONG',
        'warn',
        target > 0
          ? `本章 ${chars} 字，比目标 ${target} 字多出 ${Math.round(((chars - target) / target) * 100)}%（超过理想上限 ${warnLimit} 字，定稿前建议压缩）`
          : `本章 ${chars} 字 > 上限 ${config.maxChapterWords}`,
      ),
    )
  }

  // 8) 对话密度（纯叙述 chapters 往往发闷）
  const dialogue = body.match(/[「“"『][^」”"』\n]{2,}[」”"』]/gu) ?? []
  const dialogueChars = dialogue.reduce((sum, item) => sum + countProse(item), 0)
  const dialogueRatio = chars > 0 ? dialogueChars / chars : 0
  if (chars > 1500 && dialogueRatio < 0.05) {
    issues.push(issue('NO_DIALOGUE', 'warn', '全章几乎没有对话，注意别写成说明文'))
  }

  const level = issues.some(item => item.severity === 'block') ? 'block' : issues.some(item => item.severity === 'warn') ? 'warn' : 'pass'
  return {
    ok: level !== 'block',
    level,
    issues,
    stats: {
      chars,
      paragraphs: paragraphs.length,
      dialogueRatio: Number(dialogueRatio.toFixed(3)),
      adverbs: adverbHits.length,
      cliches: clicheHits.length,
      emotionLabels: emotionHits.length,
    },
  }
}

function issue(code, severity, message, evidence = '') {
  return { code, severity, message, evidence: evidence.slice(0, 80) }
}

function matchAll(text, pattern) {
  const out = []
  const regex = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
  let match = regex.exec(text)
  while (match !== null) {
    out.push({ index: match.index, text: match[0], snippet: snippetAt(text, match.index) })
    if (match.index === regex.lastIndex) regex.lastIndex += 1
    match = regex.exec(text)
  }
  return out
}

function snippetAt(text, index) {
  const start = Math.max(0, index - 20)
  return text.slice(start, Math.min(text.length, index + 30)).replace(/\n/gu, ' ')
}

function summarizeAdverbs(hits) {
  const counts = new Map()
  for (const hit of hits) counts.set(hit.adverb, (counts.get(hit.adverb) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([word, n]) => `${word}×${n}`).join(' ')
}

function uniqWords(hits) {
  return [...new Set(hits.map(hit => hit.word))]
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** 把扫描结果压成一行（写进版本文件 frontmatter / 工具输出）。 */
export function scanSummary(scan) {
  if (scan.issues.length === 0) return `行文扫描通过（${scan.stats.chars} 字）`
  return scan.issues.map(item => `[${item.severity}] ${item.message}`).join('；')
}
