/**
 * 墨阁 · 小说工坊 —— 书籍工作区模型。
 *
 * 磁盘格式与旧版墨阁小说工作区兼容：
 *
 *   <book>/book.toml                书元信息（title / genre / style / target_words / [batch] ...）
 *   <book>/AGENTS.md                本书常驻纪律（会进系统提示）
 *   <book>/bible/{characters,items,power,worldview,locations,foreshadowings,plotlines,timeline,relationships}/
 *   <book>/outline/{idea.md,master.md,rolling.md,rolling-volume.md,chapters/batch-NNN.md}
 *   <book>/chapters/.chNNN/{outline.md,vN-*.md,main.md,meta.toml}
 *   <book>/ledger/{matrix.md,review-*.md,foreshadowings.json}
 *   <book>/notes/  <book>/export/  <book>/prompts/
 *
 * 旧书可以直接打开：缺的目录会在写的时候补，不会覆盖已有内容。
 */
import { join } from 'node:path'
import {
  chapterDir,
  countWords,
  contentHash,
  ensureDir,
  exists,
  formatDate,
  removeFile,
  listDir,
  pad,
  parseFrontmatter,
  parseToml,
  readTextOr,
  stringifyFrontmatter,
  stringifyToml,
  writeText,
  writeTextAtomic,
} from './util.js'
import { evidenceChainText, normalizeEvidenceChain, normalizeSceneTypes } from './narrative.js'
import { applyPolicyToTuning, buildLengthPolicy } from './length-policy.js'

/** bible 九类：目录名 → { kind, idPrefix, label } */
export const BIBLE_KINDS = {
  characters: { kind: 'character', idPrefix: 'char.', label: '人物' },
  items: { kind: 'item', idPrefix: 'item.', label: '物品' },
  power: { kind: 'power', idPrefix: 'power.', label: '力量体系' },
  worldview: { kind: 'world', idPrefix: 'world.', label: '世界观' },
  locations: { kind: 'location', idPrefix: 'loc.', label: '地点' },
  foreshadowings: { kind: 'foreshadowing', idPrefix: 'fs.', label: '伏笔' },
  plotlines: { kind: 'plotline', idPrefix: 'plot.', label: '情节线' },
  timeline: { kind: 'timeline', idPrefix: 'tl.', label: '时间线' },
  relationships: { kind: 'relationship', idPrefix: 'rel.', label: '关系' },
  // 第十类：国家、门派、公司、家族、组织都归「势力」，用 type 区分。
  factions: { kind: 'faction', idPrefix: 'fac.', label: '势力' },
}

/** 审核关口：auto 不停 / review 停下等确认 / manual 由作者亲自做。 */
export const APPROVAL_GATES = ['idea', 'outline', 'world', 'batch', 'draft', 'finalize', 'facts']

/** 三种创作方式 = 三套关口预设。 */
export const APPROVAL_PRESETS = {
  auto: { idea: 'auto', outline: 'auto', world: 'auto', batch: 'auto', draft: 'auto', finalize: 'auto', facts: 'auto' },
  review: { idea: 'review', outline: 'review', world: 'review', batch: 'review', draft: 'auto', finalize: 'review', facts: 'review' },
  cowrite: { idea: 'review', outline: 'review', world: 'review', batch: 'review', draft: 'manual', finalize: 'review', facts: 'review' },
}

export function approvalPreset(mode) {
  return { ...(APPROVAL_PRESETS[mode] ?? APPROVAL_PRESETS.auto) }
}

/** 关口取值（未知值一律当 auto，旧书因此保持全自动）。 */
export function gateMode(meta, gate) {
  const value = String(meta?.approval?.[gate] ?? 'auto')
  return value === 'review' || value === 'manual' ? value : 'auto'
}

/** 目标章数：显式写了就用，否则按总字数 / 每章字数推算。 */
export function targetChapters(meta) {
  const explicit = Number(meta?.target_chapters)
  if (explicit > 0) return Math.round(explicit)
  const words = Number(meta?.target_words) || 0
  const each = Number(meta?.chapter_words) || 2500
  return Math.max(3, Math.round(words / Math.max(500, each)))
}

export const BOOK_DIRS = [
  'bible',
  'outline',
  'outline/chapters',
  'outline/volumes',
  'chapters',
  'ledger',
  'notes',
  'export',
  'prompts',
]

const DEFAULT_META = {
  title: '无题之书',
  genre: '待定',
  style: '待定',
  // 默认中篇：新手更可能写完。想写长篇连载的在建书时或设置里改。
  target_words: 150000,
  chapter_words: 2500,
  structure: { mode: 'flat' },
  batch: { size: 5, writers: 1, auto_approve: true },
  versions: { keep: 'all' },
  // 创作方式：auto 全自动 / review 审核式 / cowrite 共写 / custom 逐项自定。
  mode: 'auto',
  approval: { idea: 'auto', outline: 'auto', world: 'auto', batch: 'auto', draft: 'auto', finalize: 'auto', facts: 'auto', export: 'auto' },
  // 模型调用预算：max_calls = 0 表示不设上限。
  budget: { max_calls: 0 },
  tuning: {},
}

/** 总纲模板的两句占位话：两句都还在 = 作者和模型都没动过它，等同于没有总纲。 */
const MASTER_TEMPLATE_MARKS = ['（谁 + 想要什么 + 阻碍 + 代价 + 结局基调。）', '（悬念 A：埋于 ch??? → 揭于 ch???）']

export function isTemplateMaster(text) {
  const value = String(text ?? '')
  if (value.trim().length === 0) return true
  return MASTER_TEMPLATE_MARKS.every(mark => value.includes(mark))
}

/* ------------------------------------------------------------ 书元信息 */

export async function readBookMeta(dir) {
  const raw = await readTextOr(join(dir, 'book.toml'), '')
  const parsed = raw.length > 0 ? parseToml(raw) : {}
  const meta = {
    ...DEFAULT_META,
    ...parsed,
    structure: { ...DEFAULT_META.structure, ...(parsed.structure ?? {}) },
    batch: { ...DEFAULT_META.batch, ...(parsed.batch ?? {}) },
    versions: { ...DEFAULT_META.versions, ...(parsed.versions ?? {}) },
    approval: { ...DEFAULT_META.approval, ...(parsed.approval ?? {}) },
    budget: { ...DEFAULT_META.budget, ...(parsed.budget ?? {}) },
    tuning: { ...DEFAULT_META.tuning, ...(parsed.tuning ?? {}) },
  }
  // 旧书没有 target_words 时不能套用新的中篇默认值，否则会被误判成「快写完了」。
  if (raw.length > 0 && parsed.target_words === undefined) meta.target_words = 1200000
  meta.chapter_words = Number(meta.chapter_words) > 0 ? Number(meta.chapter_words) : estimateChapterWords(meta)
  return meta
}

function estimateChapterWords(meta) {
  const target = Number(meta.target_words) || DEFAULT_META.target_words
  const estimatedChapters = Math.max(12, Math.round(target / 2500))
  return Math.max(1200, Math.round(target / estimatedChapters))
}

export async function writeBookMeta(dir, meta) {
  const ordered = {}
  // 白名单写盘：新增书级字段必须在这里登记，否则保存时会被丢掉。
  const keys = [
    'title',
    'title_pending',
    'genre',
    'style',
    'target_words',
    'chapter_words',
    'target_chapters',
    'stage',
    'mode',
    'structure',
    'batch',
    'versions',
    'approval',
    'budget',
    'tuning',
    'models',
    'archived',
  ]
  const known = new Set(keys)
  for (const key of keys) {
    if (meta[key] !== undefined) ordered[key] = meta[key]
  }
  // 作者手写 / 未来版本的自定义字段也原样保留：保存一次书设置不能把未知键悄悄丢掉。
  for (const [key, value] of Object.entries(meta)) {
    if (known.has(key) || value === undefined) continue
    ordered[key] = value
  }
  const text = [
    '# 墨阁 · 书籍元信息',
    '# 一本书 = 一个工作区。本文件描述书的静态属性；数值类项可被 /novel-tune 或工具改写。',
    '',
    stringifyToml(ordered).trim(),
    '',
  ].join('\n')
  await writeTextAtomic(join(dir, 'book.toml'), `${text}\n`)
  return meta
}

/* --------------------------------------------------------------- 建书 */

export async function scaffoldBook({
  dir,
  title,
  genre = '待定',
  style = '待定',
  targetWords,
  chapterWords,
  batchSize = 0,
  premise = '',
  chapterCount = 0,
  structure = 'flat',
  mode = 'auto',
  titlePending = false,
  minWordsRatio = 0,
  lengthPolicy = null,
}) {
  for (const sub of BOOK_DIRS) await ensureDir(join(dir, sub))
  for (const sub of Object.keys(BIBLE_KINDS)) await ensureDir(join(dir, 'bible', sub))

  const creationMode = APPROVAL_PRESETS[mode] ? mode : 'auto'
  const meta = {
    ...DEFAULT_META,
    title: title || DEFAULT_META.title,
    genre,
    style,
    target_words: Number(targetWords) > 0 ? Number(targetWords) : DEFAULT_META.target_words,
    chapter_words: Number(chapterWords) > 0 ? Number(chapterWords) : 0,
    structure: { mode: structure === 'volumes' ? 'volumes' : 'flat' },
    mode: creationMode,
    approval: { ...DEFAULT_META.approval, ...approvalPreset(creationMode) },
  }
  // 0.74：建书可给一套完整的字数策略（推荐/自定义）；不给时保留旧参数 minWordsRatio 的兼容行为。
  if (lengthPolicy && typeof lengthPolicy === 'object') {
    const built = buildLengthPolicy(lengthPolicy)
    if (built.error) throw new Error(built.error)
    meta.tuning = applyPolicyToTuning({ ...(meta.tuning ?? {}) }, built)
  } else {
    // 旧调用方：新书可显式开启目标字数下限硬门（0 = 不启用，老行为）；老书没有这个键，不追溯。
    const ratio = Number(minWordsRatio)
    if (Number.isFinite(ratio) && ratio > 0 && ratio < 1) {
      meta.tuning = { ...(meta.tuning ?? {}), min_words_ratio: ratio }
    }
  }
  if (!(Number(chapterWords) > 0)) meta.chapter_words = estimateChapterWords(meta)
  if (Number(batchSize) > 0) meta.batch = { ...meta.batch, size: Math.round(Number(batchSize)) }
  // 目标章数在建书时就钉死：它决定章位表怎么切、什么时候进入终章。
  meta.target_chapters = Number(chapterCount) > 0 ? Math.round(Number(chapterCount)) : targetChapters(meta)
  if (titlePending) meta.title_pending = true
  await writeBookMeta(dir, meta)

  const agents = await readTextOr(join(dir, 'AGENTS.md'), null)
  if (agents === null) await writeText(join(dir, 'AGENTS.md'), BOOK_CONSTITUTION)

  const bibleReadme = join(dir, 'bible', 'README.md')
  if (!(await exists(bibleReadme))) await writeText(bibleReadme, BIBLE_README)

  // 不再落总纲模板：模板会被规划器当成真总纲读进去。没有总纲就是没有，由蓝图阶段生成。

  // 点子原话单独存一份，永不改写；后面每一步都可以回头对照「作者最初想写的是什么」。
  const seedPath = join(dir, 'outline', 'seed.md')
  if (!(await exists(seedPath)) && premise.trim().length > 0) {
    await writeText(seedPath, stringifyFrontmatter({ created: formatDate() }, `${premise.trim()}\n`))
  }

  await writeText(join(dir, 'ledger', 'matrix.md'), '# 资源-章节矩阵\n\n（由 novel_ledger 工具自动维护，勿手改）\n')
  await writeText(join(dir, 'notes', 'README.md'), '# 灵感与草稿区\n\n未定稿内容只落这里，不要直接进 chapters/。\n')
  return meta
}

export const BOOK_CONSTITUTION = `# 本书工作区常驻纪律

这是「墨阁 · 小说工坊」的一本书工作区。任何在本目录工作的智能体都必须遵守。
**磁盘是唯一事实来源：没有落盘就没有完成。**

## 目录约定

- \`bible/\` —— 设定资源池（十类）。人物、物品、力量体系、世界观、地点、伏笔、情节线、时间线、关系、势力；\`bible/map/\` 是由地点卡生成的地图。
- \`outline/\` —— \`seed.md\` 点子原话；\`idea.md\` 故事核；\`master.md\` 总纲；\`arc.md\` 章位表；\`chapters/batch-NNN.md\` 批次规划卡；\`rolling.md\` 近批摘要；\`story-so-far.md\` 全书前情。
- \`chapters/\` —— 正文层。正文只在 \`chapters/.chNNN/\` 版本集内：草稿写 \`vN-<来源>.md\`，定稿为 \`main.md\`。
- \`ledger/\` —— 账本与审校报告。frontmatter 的反向索引（\`appears_in\` 等）由工具自动回填，禁止手写。
- \`notes/\` —— 灵感草稿区；\`export/\` —— 导出成品（只读展示）。

## 写作纪律

1. 动笔前先读：章纲（uses/plants/resolves/seam）、出场资源卡、前情摘要、上一章结尾原文。
2. 只写接缝锚点（seam_open → seam_close）之间的内容，禁止越界推进剧情。
3. 人物言行与 \`bible/\` 卡片一致；设定冲突时停下来报告，不自作主张改设定。
4. 正文严禁出现工作记忆编号：\`chNNN\`/\`batch-NNN\`/\`fs.xxx\` 只用于定位文件，不落进正文。
5. 行文红线：不留 \`[待补充]\`/TODO；万能副词（缓缓/淡淡/微微/轻轻/静静/默默/深深）每章 ≤5 处；
   情绪不贴标签（「感到愤怒」→ 生理反应 + 微动作）；不写「心中暗道/眸中闪过」套话。
`

export const BIBLE_README = `# 设定资源池（bible/）· 十类资源规范

每个资源 = 一个 Markdown 文件 + frontmatter（结构化字段）+ 正文（自由描述）。

| 目录 | 类型 | id 前缀 | frontmatter 字段 |
|---|---|---|---|
| characters/ | 人物 | char. | id, name, aliases, importance, age, faction, role, status, location, holds |
| items/ | 物品 | item. | id, name, type, owner, location |
| factions/ | 势力（国家/门派/公司/家族/组织） | fac. | id, name, type, leader, seat, relations |
| locations/ | 地点 | loc. | id, name, type(region/city/site), parent, faction, terrain, size, adjacent, control_history |
| power/ | 力量体系 | power. | id, name, type |
| worldview/ | 世界观 | world. | id, name, type, scope |
| foreshadowings/ | 伏笔 | fs. | id, name, plant_chapter, plan_resolve_chapter, status |
| plotlines/ | 情节线 | plot. | id, name, kind(main/sub), span, max_gap_chapters |
| timeline/ | 时间线 | tl. | id, name, story_date |
| relationships/ | 关系 | rel. | id, subject, object, kind, temperature |

约定：
- 列表型字段写成一行数组；带附加信息的条目用竖线分隔，例如
  \`adjacent: ["loc.north|山口|步行五日"]\`、\`relations: ["fac.qi|敌对|边境争端"]\`、\`control_history: ["12|fac.qi"]\`。
- \`type: region\` 的地点是地图上的一块板块；其余地点是板块里的据点（\`parent\` 指向所在板块）。
- 地图 \`bible/map/map.json\` 与 \`map.svg\` 由地点卡生成，改卡后重新生成即可，不要手改。
- 反向索引字段（appears_in 等）与状态变更由工具回写，变更记录在 \`ledger/facts.jsonl\`。
`

export const MASTER_OUTLINE_TEMPLATE = `# 总纲（master.md）

> 三幕结构。批次规划以本文件为最高依据；修改需作者批准。

## 一句话梗概

（谁 + 想要什么 + 阻碍 + 代价 + 结局基调。）

## 第一幕 · 建（约 ch001–ch020）

- 开场事件：
- 日常与裂缝：
- 第一转折点（不可回头的事件）：

## 第二幕 · 抗（约 ch021–ch080）

- 对抗升级的三个阶梯：
- 中点反转（假胜利或假失败）：
- 低谷（失去什么）：

## 第三幕 · 收（约 ch081–ch120）

- 最后的集结：
- 高潮对决：
- 结局与余味：

## 主线情节线

- plot.main：（一句话）

## 核心悬念清单

1. （悬念 A：埋于 ch??? → 揭于 ch???）
`

/* --------------------------------------------------------------- bible */

/** 读 bible 全部卡片（只读 frontmatter + 正文）。 */
export async function readBible(dir, { includeBody = true, includeBodyFolders = null } = {}) {
  const cards = []
  for (const [folder, spec] of Object.entries(BIBLE_KINDS)) {
    const base = join(dir, 'bible', folder)
    for (const entry of await listDir(base)) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      if (entry.name.toLowerCase() === 'readme.md') continue
      const path = join(base, entry.name)
      const text = (await readTextOr(path, '')) ?? ''
      const { data, body } = parseFrontmatter(text)
      const id = typeof data.id === 'string' && data.id.length > 0 ? data.id : deriveId(spec.idPrefix, entry.name)
      if (!id.startsWith(spec.idPrefix)) {
        // id 前缀错 = 墨阁里整张卡不可见；这里保留但标记，交给体检报告
        cards.push({
          id,
          kind: spec.kind,
          folder,
          file: entry.name,
          path,
          data: { ...data, id },
          body: includeBody || (Array.isArray(includeBodyFolders) && includeBodyFolders.includes(folder)) ? body : '',
          invalidId: true,
        })
        continue
      }
      cards.push({
        id, kind: spec.kind, folder, file: entry.name, path, data: { ...data, id },
        body: includeBody || (Array.isArray(includeBodyFolders) && includeBodyFolders.includes(folder)) ? body : '',
      })
    }
  }
  cards.sort((a, b) => a.id.localeCompare(b.id))
  return cards
}

export function deriveId(prefix, filename) {
  const base = filename.replace(/\.md$/u, '')
  if (base.startsWith(prefix)) return base
  return `${prefix}${base.replace(/[^\w.-]+/gu, '-')}`
}

/** 卡片 id 的尾巴会变成文件名：只许字母、数字、中文、短横线、下划线和点，不许路径分隔符。 */
export function isValidCardTail(name) {
  return /^[\w\u4e00-\u9fff][\w\u4e00-\u9fff.-]{0,79}$/u.test(String(name ?? '')) && !String(name).includes('..')
}

export function cardPath(dir, kindOrFolder, id) {
  const folder = BIBLE_KINDS[kindOrFolder] ? kindOrFolder : folderOfKind(kindOrFolder)
  if (!folder) throw new Error(`未知的设定卡类型：${kindOrFolder}`)
  const prefix = BIBLE_KINDS[folder].idPrefix
  const name = String(id).startsWith(prefix) ? String(id).slice(prefix.length) : String(id)
  if (!isValidCardTail(name)) throw new Error(`设定卡 id 不合规：${id}（只能用字母、数字、中文和短横线）`)
  return join(dir, 'bible', folder, `${name}.md`)
}

export function folderOfKind(kind) {
  for (const [folder, spec] of Object.entries(BIBLE_KINDS)) {
    if (spec.kind === kind) return folder
  }
  return undefined
}

export async function writeBibleCard(dir, card) {
  const folder = BIBLE_KINDS[card.kind] ? card.kind : folderOfKind(card.kind)
  if (!folder) throw new Error(`未知的设定卡类型：${card.kind}`)
  const spec = BIBLE_KINDS[folder]
  const id = String(card.id ?? '').startsWith(spec.idPrefix) ? card.id : `${spec.idPrefix}${card.id ?? 'unnamed'}`
  const data = { id, ...card.data }
  if (data.name === undefined) data.name = id
  if (data.type === undefined) data.type = spec.kind
  const path = cardPath(dir, folder, id)
  const existing = await readTextOr(path, null)
  let body = card.body
  if (body === undefined && existing !== null) body = parseFrontmatter(existing).body
  if (body === undefined) body = `\n## 简述\n\n（待补）\n`
  await writeTextAtomic(path, stringifyFrontmatter(data, body))
  return { path, id, kind: spec.kind }
}

/* -------------------------------------------------------------- 章纲 */

/** 从章纲正文里取一个 `## 小节` 的内容（只认二级标题，读到下一个二级标题为止）。 */
function outlineSection(body, title) {
  const match = new RegExp(`(?:^|\\n)##\\s*${title}\\s*\\r?\\n([\\s\\S]*?)(?=\\r?\\n##\\s|$)`, 'u').exec(String(body ?? ''))
  return match ? match[1].trim() : ''
}

export async function readChapterOutline(dir, n) {
  const path = join(dir, 'chapters', chapterDir(n), 'outline.md')
  const text = await readTextOr(path, null)
  if (text === null) return null
  const { data, body } = parseFrontmatter(text)
  // 戏剧契约优先读 frontmatter；老文件（只写了正文里的「## 戏剧契约」段，或作者手改过）
  // 退回从正文解析——两种写法都能用，不然手改的章纲在写手那边等于没写。
  const fromBody = key => {
    const match = new RegExp(`^\\s*[-*]\\s*${key}\\s*[：:]\\s*(.+)$`, 'mu').exec(body ?? '')
    return match ? match[1].trim() : ''
  }
  const pick = key => (typeof data[key] === 'string' && data[key].trim().length > 0 ? data[key].trim() : fromBody({ goal: '目标', opposition: '阻碍', turn: '转折', cost: '代价' }[key]))
  // 规划器写的「本章梗概」「节拍」只在正文里。读回来时解析成字段，保存章纲重建正文时才不会把它们丢掉。
  const summary = outlineSection(body, '本章梗概').slice(0, 400)
  const evidence_chain = normalizeEvidenceChain(data.evidence_chain).length > 0
    ? normalizeEvidenceChain(data.evidence_chain)
    : normalizeEvidenceChain(outlineSection(body, '证据链'))
  const scene_types = normalizeSceneTypes(data.scene_types).length > 0
    ? normalizeSceneTypes(data.scene_types)
    : normalizeSceneTypes(outlineSection(body, '场面类型'))
  const beatLines = outlineSection(body, '节拍')
    .split(/\r?\n/u)
    .map(line => line.replace(/^\s*\d+[.、)）]\s*/u, '').trim())
    .filter(Boolean)
    .slice(0, 20)
  return {
    ch: Number(data.ch ?? n),
    title: typeof data.title === 'string' ? data.title : '',
    goal: pick('goal'),
    opposition: pick('opposition'),
    turn: pick('turn'),
    cost: pick('cost'),
    seam_open: typeof data.seam_open === 'string' ? data.seam_open : '',
    seam_close: typeof data.seam_close === 'string' ? data.seam_close : '',
    uses: asIdList(data.uses),
    plants: asIdList(data.plants),
    resolves: asIdList(data.resolves),
    summary,
    beats: beatLines,
    evidence_chain,
    scene_types,
    body,
    path,
  }
}

export async function writeChapterOutline(dir, outline) {
  const n = Number(outline.ch)
  const path = join(dir, 'chapters', chapterDir(n), 'outline.md')
  const evidence_chain = normalizeEvidenceChain(outline.evidence_chain)
  const scene_types = normalizeSceneTypes(outline.scene_types)
  const data = {
    ch: n,
    title: outline.title ?? '',
    goal: outline.goal ?? '',
    opposition: outline.opposition ?? '',
    turn: outline.turn ?? '',
    cost: outline.cost ?? '',
    seam_open: outline.seam_open ?? '',
    seam_close: outline.seam_close ?? '',
    uses: outline.uses ?? [],
    plants: outline.plants ?? [],
    resolves: outline.resolves ?? [],
    ...(evidence_chain.length > 0 ? { evidence_chain: JSON.stringify(evidence_chain) } : {}),
    ...(scene_types.length > 0 ? { scene_types } : {}),
  }
  const body = outline.body && outline.body.trim().length > 0 ? outline.body : `\n# ${outline.title ?? ''}\n\n（本章梗概待补）\n`
  await writeTextAtomic(path, stringifyFrontmatter(data, body))
  return path
}

/**
 * 章纲正文（人读的那份）：梗概 + 戏剧契约 + 节拍。
 * 放在这里而不是 pipeline，是因为「保存章纲」也要用它重建正文——两处不能各写一份。
 */
export function renderOutlineBody(chapter) {
  // 章纲读出来用 ch，规划器/关卡对象用 n：两种形状都有人传，标题章号不能变成 undefined。
  const n = chapter.n ?? chapter.ch ?? ''
  const beats = (chapter.beats ?? []).map((beat, index) => `${index + 1}. ${beat}`).join('\n')
  const contract = [
    chapter.goal ? `- 目标：${chapter.goal}` : '',
    chapter.opposition ? `- 阻碍：${chapter.opposition}` : '',
    chapter.turn ? `- 转折：${chapter.turn}` : '',
    chapter.cost ? `- 代价：${chapter.cost}` : '',
  ].filter(Boolean)
  const evidence = normalizeEvidenceChain(chapter.evidence_chain)
  const sceneTypes = normalizeSceneTypes(chapter.scene_types)
  return `\n# 第${n}章${chapter.title ? ` · ${chapter.title}` : ''}\n\n## 本章梗概\n\n${chapter.summary}\n\n${contract.length > 0 ? `## 戏剧契约\n\n${contract.join('\n')}\n\n` : ''}${sceneTypes.length > 0 ? `## 场面类型\n\n${sceneTypes.join(' / ')}\n\n` : ''}${evidence.length > 0 ? `## 证据链\n\n${evidenceChainText(evidence)}\n\n` : ''}${beats ? `## 节拍\n\n${beats}\n` : ''}`
}

export function asIdList(value) {
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean)
  if (typeof value === 'string') {
    return value
      .replace(/^\[|\]$/gu, '')
      .split(/[,，、\s]+/u)
      .map(item => item.trim())
      .filter(item => item.length > 0 && item !== '—' && item !== '-')
  }
  return []
}

/* ------------------------------------------------------------ 章节集合 */

export async function readChapterSet(dir, n, { includeVersionText = false, chapterTextFor = null, lightVersions = false } = {}) {
  const folder = join(dir, 'chapters', chapterDir(n))
  const [outline, metaText, entries, mainText] = await Promise.all([
    readChapterOutline(dir, n),
    readTextOr(join(folder, 'meta.toml'), ''),
    listDir(folder),
    readTextOr(join(folder, 'main.md'), null),
  ])
  const meta = metaText.length > 0 ? parseToml(metaText) : {}
  const withVersionText = includeVersionText || (chapterTextFor !== null && Number(chapterTextFor) === Number(n))
  // 版本文件并发读：长篇一本有几百个版本文件，串行 await 会把延迟叠成一条长队。
  const versionEntries = entries.filter(entry => entry.isFile() && /^v\d+.*\.md$/u.test(entry.name))
  const lightweight = lightVersions && !withVersionText
  let versions
  if (lightweight) {
    // 百万字/千万字规模：非当前章不读全部历史版本正文。但“已定稿章”的 mainText 始终存在，
    // 只有 **尚未定稿的草稿章**（mainText 为 null）需要最新一版正文给上一章结尾/文风锚点/
    // 迟交顺序的最后文本兜底；只读最新一版，旧版本仅保留元数据，不再 O(版本数) 读入。
    versions = versionEntries
      .map(entry => {
        const match = /^v(\d+)-(.*)\.md$/u.exec(entry.name)
        return {
          file: entry.name,
          version: Number(match?.[1] ?? 0),
          source: match?.[2] ?? '',
          words: 0,
          path: join(folder, entry.name),
        }
      })
      .sort((a, b) => a.version - b.version || a.source.localeCompare(b.source))
    if (mainText === null && versions.length > 0) {
      const latest = versions[versions.length - 1]
      const text = (await readTextOr(latest.path, '')) ?? ''
      latest.text = text
      latest.words = countWords(text)
    }
  } else {
    versions = (
      await Promise.all(
        versionEntries.map(async entry => {
          const match = /^v(\d+)-(.*)\.md$/u.exec(entry.name)
          const text = (await readTextOr(join(folder, entry.name), '')) ?? ''
          return {
            file: entry.name,
            version: Number(match?.[1] ?? 0),
            source: match?.[2] ?? '',
            words: countWords(text),
            path: join(folder, entry.name),
            ...(withVersionText ? { text } : {}),
          }
        }),
      )
    )
  }
  versions.sort((a, b) => a.version - b.version || a.source.localeCompare(b.source))
  return {
    n,
    folder,
    outline,
    meta,
    versions,
    status: typeof meta.status === 'string' ? meta.status : mainText !== null ? 'final' : versions.length > 0 ? 'drafted' : outline ? 'planned' : 'empty',
    title: outline?.title ?? (typeof meta.title === 'string' ? meta.title : ''),
    words: mainText !== null ? countWords(mainText) : versions.length > 0 ? versions[versions.length - 1].words : 0,
    hasMain: mainText !== null,
    mainText,
    wordTarget: Number(meta.word_target ?? 0) || 0,
  }
}

/** 全书章节概览：扫 chapters/.chNNN 目录（各章并发读）。 */
export async function readChapters(dir, options = {}) {
  const base = join(dir, 'chapters')
  const numbers = []
  for (const entry of await listDir(base)) {
    const match = /^\.ch(\d+)$/u.exec(entry.name)
    if (entry.isDirectory() && match) numbers.push(Number(match[1]))
  }
  numbers.sort((a, b) => a - b)
  return await Promise.all(numbers.map(n => readChapterSet(dir, n, options)))
}

/* ------------------------------------------------------------ 批次卡 */

export async function readBatches(dir) {
  const base = join(dir, 'outline', 'chapters')
  const batches = []
  for (const entry of await listDir(base)) {
    if (!entry.isFile() || !/^batch-\d+\.md$/u.test(entry.name)) continue
    const id = entry.name.replace(/\.md$/u, '')
    const text = (await readTextOr(join(base, entry.name), '')) ?? ''
    const { data, body } = parseFrontmatter(text)
    batches.push({
      id,
      index: Number(/batch-(\d+)/u.exec(id)?.[1] ?? 0),
      status: typeof data.status === 'string' ? data.status : detectBatchStatus(body),
      upstream: typeof data.upstream === 'string' ? data.upstream : '',
      path: join(base, entry.name),
      chapters: parseBatchChapters(body),
      body,
    })
  }
  batches.sort((a, b) => a.index - b.index)
  return batches
}

function detectBatchStatus(body) {
  const match = /状态\s*[：:]\s*([^\n]+)/u.exec(body)
  if (!match) return 'draft'
  const text = match[1]
  if (/final|定稿/u.test(text)) return 'finalized'
  if (/review|审/u.test(text)) return 'reviewing'
  if (/confirm|确认/u.test(text)) return 'confirmed'
  return 'draft'
}

/** 解析批次卡正文里的 `## ch003 …` 小节。 */
export function parseBatchChapters(body) {
  const chapters = []
  const blocks = body.split(/\n(?=##\s*(?:ch|第)?\s*\d+)/u)
  for (const block of blocks) {
    const head = /^##\s*(?:ch|第)?\s*(\d+)\s*[·.、:：\s-]*(.*)$/u.exec(block.split('\n')[0] ?? '')
    if (!head) continue
    const n = Number(head[1])
    const field = key => {
      const match = new RegExp(`-\\s*${key}\\s*[：:]\\s*([^\\n]*)`, 'u').exec(block)
      return match ? match[1].trim() : ''
    }
    const seam = field('接缝')
    let seamOpen = ''
    let seamClose = ''
    const openMatch = /open\s*[：:]?\s*([^→]*)/iu.exec(seam)
    const closeMatch = /close\s*[：:]?\s*([^→]*)/iu.exec(seam)
    if (openMatch) seamOpen = openMatch[1].replace(/^`|`$/gu, '').trim()
    if (closeMatch) seamClose = closeMatch[1].replace(/^`|`$/gu, '').trim()
    chapters.push({
      n,
      title: head[2]?.trim() ?? '',
      summary: field('梗概'),
      // 戏剧契约（旧批次卡没有这几行 → 空串，读出来就是「没写」）
      goal: field('目标'),
      opposition: field('阻碍'),
      turn: field('转折'),
      cost: field('代价'),
      seam_open: seamOpen,
      seam_close: seamClose,
      uses: asIdList(field('uses')),
      plants: asIdList(field('plants')),
      resolves: asIdList(field('resolves')),
    })
  }
  return chapters
}

/** 用确定性的章号范围 + 模型填的内容重写批次卡（章号永远由代码算）。 */
/**
 * 作者文风档案（`outline/style.md`）：从作者自己贴的样文里提炼出来的「怎么写」规则。
 * 和 book.toml 的 `style`（一句话标签）不是一回事——这里是可执行的句子级要求，会原样进写手与审校的提示词。
 */
export function stylePath(dir) {
  return join(dir, 'outline', 'style.md')
}

/**
 * 一致的读：`collectBook` 会串行读十来个文件，中间如果有人正在写，可能拿到「章列表是新的、meta 是旧的」。
 * 这里读前后各看一次改动序号，变了就再读一遍。单个文件永远是完整的（写入都是原子的），
 * 所以这只影响「跨文件是不是同一个瞬间」，不影响文件本身。
 *
 * 重试次数默认 4：连撞两次的概率不高，但连载时写手一直在写，单章定稿路径上会反复读，
 * 偶发一次撕裂就会让「这一章能不能定稿」的判断建立在半新半旧的快照上。
 */
export async function collectBookStable(dir, options = {}) {
  const { readRevision, lockInfo, isHoldingBook } = await import('./lock.js')
  const attempts = Math.max(2, Number(options.attempts) || 8)
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // 别人正在写这本书：这一读大概率是半成品，先让开
    if (!isHoldingBook(dir) && (await lockInfo(dir))) {
      if (attempt < attempts - 1) await sleep(12)
      continue
    }
    const before = await readRevision(dir)
    const book = await collectBook(dir, options)
    const after = await readRevision(dir)
    if (before === after) return book
    // 被写打断了：立刻重读很容易又撞上同一个写者（它正连续落盘）。
    // 让出一点点时间，等它这一轮写完再读，比原地重试有效得多。
    if (attempt < attempts - 1) await sleep(10)
  }
  return await collectBook(dir, options)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 回收站：删掉的卡不该真的消失，作者手滑一次就丢一张卡太贵了。 */
export async function readTrash(dir) {
  const raw = await readTextOr(join(dir, 'ledger', 'trash.json'), null)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export async function writeTrash(dir, entries) {
  await writeTextAtomic(join(dir, 'ledger', 'trash.json'), `${JSON.stringify(entries.slice(0, 120), null, 1)}\n`)
  return entries
}

export async function addTrash(dir, entry) {
  const entries = await readTrash(dir)
  const next = [entry, ...entries.filter(item => item.id !== entry.id)]
  await writeTrash(dir, next)
  return entry
}

export async function dropTrash(dir, id) {
  const entries = await readTrash(dir)
  await writeTrash(dir, entries.filter(item => item.id !== id))
}

export async function readStyleProfile(dir) {
  const raw = await readTextOr(stylePath(dir), '')
  return String(raw ?? '').trim()
}

export async function writeStyleProfile(dir, text) {
  const body = String(text ?? '').trim()
  await writeTextAtomic(stylePath(dir), body.length > 0 ? `${body}\n` : '')
  return body
}

/**
 * 作者文风档案（`outline/style.md`）：从作者自己贴的样文里提炼出来的「怎么写」规则。
 * 和 book.toml 的 `style`（一句话标签）不是一回事——这里是可执行的句子级要求，会原样进写手与审校的提示词。
 */
export function renderBatchCard({ index, status = 'confirmed', from, to, chapters, notes = [], upstream = '' }) {
  const id = `batch-${pad(index)}`
  const range = `ch${pad(from)} – ch${pad(to)}`
  const parts = [
    // upstream = 生成这批章纲时「总纲 + 章位表」的指纹。上游之后改了，这批章纲就可能过期。
    stringifyFrontmatter({ status, ...(upstream ? { upstream } : {}) }, `# 批次卡 · ${id}\n\n- 状态：${status === 'draft' ? '待确认' : status === 'confirmed' ? '已确认' : status}\n- 范围：${range}\n${notes.map(line => `- ${line}`).join('\n')}\n`),
  ]
  for (const chapter of chapters) {
    const contract = [
      chapter.goal ? `- 目标：${chapter.goal}` : '',
      chapter.opposition ? `- 阻碍：${chapter.opposition}` : '',
      chapter.turn ? `- 转折：${chapter.turn}` : '',
      chapter.cost ? `- 代价：${chapter.cost}` : '',
    ].filter(Boolean)
    parts.push(
      [
        `## ch${pad(chapter.n)} ${chapter.title ?? ''}`.trim(),
        '',
        `- 梗概：${chapter.summary ?? ''}`,
        ...contract,
        `- 接缝：\`open:\` ${chapter.seam_open || '—'} → \`close:\` ${chapter.seam_close || '—'}`,
        `- uses：${(chapter.uses ?? []).join(', ') || '—'}`,
        `- plants：${(chapter.plants ?? []).join(', ') || '—'}`,
        `- resolves：${(chapter.resolves ?? []).join(', ') || '—'}`,
        '',
      ].join('\n'),
    )
  }
  parts.push('## 批次校验清单（写完后由审校执行）\n\n- [ ] 每章的四句戏剧契约都落到了正文里（目标是可拍的动作，不是形容词）\n- [ ] 接缝锚点链逐条吻合\n- [ ] uses 资源全部实际出场；无脏资源\n- [ ] plants 已落实且登记\n- [ ] 时间线连贯；文风与总纲一致\n')
  return { id, text: parts.join('\n'), path: join('outline', 'chapters', `${id}.md`) }
}

export function batchRange(index, size) {
  const from = (index - 1) * size + 1
  return { from, to: from + size - 1 }
}

/**
 * 「这一批章纲依据的上游是什么」：总纲 + 章位表的指纹。
 * 生成章纲时记进批次卡，之后每次体检都拿它和现在比——不一样就说明上游改过了，这批章纲可能和新的走向对不上。
 */
export async function upstreamFingerprint(dir) {
  const [master, arc] = await Promise.all([readTextOr(join(dir, 'outline', 'master.md'), ''), readTextOr(join(dir, 'outline', 'arc.md'), '')])
  return contentHash(`${master ?? ''}\n----\n${arc ?? ''}`)
}

/* --------------------------------------------------- 滚动摘要 / 总纲 */

export async function readRolling(dir) {
  const text = await readTextOr(join(dir, 'outline', 'rolling.md'), null)
  if (text === null) return null
  const { data, body } = parseFrontmatter(text)
  return { data, body, covered: Number(data.covered ?? 0) || 0 }
}

export async function readRollingVolume(dir) {
  const text = await readTextOr(join(dir, 'outline', 'rolling-volume.md'), null)
  if (text === null) return null
  const { data, body } = parseFrontmatter(text)
  return { data, body }
}

/** 总纲正文；没写过或还是模板原样时返回空串（规划器因此不会把模板当真总纲）。 */
export async function readMasterOutline(dir) {
  const text = (await readTextOr(join(dir, 'outline', 'master.md'), null)) ?? ''
  return isTemplateMaster(text) ? '' : text
}

/** 作者最初的点子原话。旧书没有 seed.md 时退回立项书里的「一句话 / 创意」小节。 */
export async function readSeed(dir) {
  const text = await readTextOr(join(dir, 'outline', 'seed.md'), null)
  if (text !== null) {
    const body = parseFrontmatter(text).body.trim()
    if (body.length > 0) return body
  }
  const idea = await readTextOr(join(dir, 'outline', 'idea.md'), null)
  if (idea === null) return ''
  const match = /##\s*(?:一句话|创意)\s*\n+([\s\S]*?)(?:\n##\s|$)/u.exec(parseFrontmatter(idea).body)
  return match ? match[1].trim() : ''
}

export async function writeSeed(dir, text) {
  const value = String(text ?? '').trim()
  if (value.length === 0) throw new Error('点子不能为空：写一句你想写的故事就行。')
  await writeTextAtomic(join(dir, 'outline', 'seed.md'), stringifyFrontmatter({ created: formatDate() }, `${value}\n`))
  return value
}

/* --------------------------------------------------------------- 章位表 */

/**
 * 章位表 outline/arc.md：把全书切成若干段，每段写清章号范围、主角处境、必须发生的事、要回收的伏笔。
 * 文件是给人读、给人改的 Markdown；这里把它解析回结构。
 *
 *   ## 第1段 · 表声（ch001–ch004）
 *   - 处境：……
 *   - 必须发生：a；b
 *   - 回收伏笔：x、y
 */
export function parseArc(text) {
  const body = parseFrontmatter(String(text ?? '')).body
  const segments = []
  for (const block of body.split(/\n(?=##\s)/u)) {
    const head = block.split('\n')[0] ?? ''
    if (!/^##\s/u.test(head)) continue
    const range = /ch\s*0*(\d+)\s*[^\dc]{1,4}\s*(?:ch)?\s*0*(\d+)/iu.exec(head)
    if (!range) continue
    const from = Number(range[1])
    const to = Number(range[2])
    if (!(from > 0) || !(to >= from)) continue
    const name = head
      .replace(/^##\s*/u, '')
      .replace(/[（(][^）)]*[）)]\s*$/u, '')
      .replace(/^第?\s*[0-9一二三四五六七八九十]+\s*段\s*[·.、:：-]?\s*/u, '')
      .trim()
    const field = keys => {
      const match = new RegExp(`^\\s*[-*]\\s*(?:${keys})\\s*[：:]\\s*(.*)$`, 'mu').exec(block)
      return match ? match[1].trim() : ''
    }
    const list = value =>
      value
        .split(/[；;、\n]+/u)
        .map(item => item.trim())
        .filter(item => item.length > 0 && item !== '—' && item !== '无')
    segments.push({
      index: segments.length + 1,
      name,
      from,
      to,
      state: field('处境|状态'),
      must: list(field('必须发生|必发生|关键事件')),
      resolves: list(field('回收伏笔|回收|要回收')),
    })
  }
  return segments
}

export function renderArc(segments, { chapters } = {}) {
  const parts = [
    stringifyFrontmatter(
      { chapters: Number(chapters) || (segments.length > 0 ? segments[segments.length - 1].to : 0), segments: segments.length, updated: formatDate() },
      '# 章位表\n\n> 全书的地图：每一段写到哪、必须发生什么、要回收什么。规划章纲时以它为准；可以直接改。\n',
    ),
  ]
  segments.forEach((segment, index) => {
    parts.push(
      [
        `## 第${index + 1}段 · ${segment.name || `第${index + 1}段`}（ch${pad(segment.from)}–ch${pad(segment.to)}）`,
        '',
        `- 处境：${segment.state || '—'}`,
        `- 必须发生：${(segment.must ?? []).join('；') || '—'}`,
        `- 回收伏笔：${(segment.resolves ?? []).join('、') || '—'}`,
        '',
      ].join('\n'),
    )
  })
  return parts.join('\n')
}

export async function readArc(dir) {
  const text = await readTextOr(join(dir, 'outline', 'arc.md'), null)
  if (text === null) return null
  const segments = parseArc(text)
  return segments.length > 0 ? { segments, text } : null
}

/** 第 n 章落在章位表的哪一段；同时给出下一段与「是不是最后一段」。 */
export function arcPosition(arc, n) {
  const segments = arc?.segments ?? []
  if (segments.length === 0) return null
  let index = segments.findIndex(segment => n >= segment.from && n <= segment.to)
  if (index < 0) index = n < segments[0].from ? 0 : segments.length - 1
  return {
    segment: segments[index],
    next: segments[index + 1] ?? null,
    isLast: index === segments.length - 1,
    count: segments.length,
  }
}

/* ------------------------------------------------- 全书前情 / 转向要求 */

/** 全书前情 outline/story-so-far.md：每批一段，只增不改，是写到中后段不忘开头的依据。 */
export async function readStorySoFar(dir) {
  const text = await readTextOr(join(dir, 'outline', 'story-so-far.md'), null)
  return text === null ? '' : parseFrontmatter(text).body.trim()
}

/** 作者的转向要求 outline/steer.md：`- [ ] 要求` 未用，`- [x] 要求` 已被某批章纲采纳。 */
export async function readSteer(dir) {
  const text = (await readTextOr(join(dir, 'outline', 'steer.md'), null)) ?? ''
  const items = []
  for (const line of text.split('\n')) {
    const match = /^\s*-\s*\[( |x|X)\]\s*(.+)$/u.exec(line)
    if (match) items.push({ done: match[1] !== ' ', text: match[2].trim() })
  }
  return items
}

export async function writeSteer(dir, items) {
  const lines = ['# 转向要求', '', '> 写在这里的话，会在规划下一批章纲时交给结构编辑；被采纳后自动打勾。', '']
  for (const item of items) lines.push(`- [${item.done ? 'x' : ' '}] ${String(item.text).replace(/\s+/gu, ' ').trim()}`)
  await writeTextAtomic(join(dir, 'outline', 'steer.md'), `${lines.join('\n')}\n`)
}

/* ------------------------------------------------------------ 卡住的章 */

/**
 * 「这一章卡住了」：自动连载在定稿这一步反复过不去时记一条到 ledger/stall.json。
 * 它要活过重启与换入口，所以落盘；作者处理掉（改好、或照原样定稿）之后清掉。
 *   { chapter, reasons, stalled, attempts, at }
 */
export async function readStall(dir) {
  const raw = await readTextOr(join(dir, 'ledger', 'stall.json'), null)
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" && Number(parsed.chapter) > 0 ? parsed : null
  } catch {
    return null
  }
}

export async function writeStall(dir, data) {
  await writeTextAtomic(join(dir, 'ledger', 'stall.json'), `${JSON.stringify(data, null, 2)}\n`)
  return data
}

/** 清掉「卡住的章」记录；chapter 省略 = 无条件清。 */
export async function clearStall(dir, chapter) {
  const current = await readStall(dir)
  if (!current) return false
  if (chapter !== undefined && Number(current.chapter) !== Number(chapter)) return false
  await removeFile(join(dir, 'ledger', 'stall.json'))
  return true
}

/* ------------------------------------------------------ 候选稿与内容指纹 */

/** 内容指纹：审校报告靠它绑定「审的是哪一版」。与编辑冲突检测用同一个算法。 */
export function textHash(text) {
  return contentHash(text)
}

/**
 * 一章「当前要处理的那一版」：有草稿版本就取最新一版（返修、作者改稿都会产生新版本），
 * 只有定稿没有版本文件的旧书才取 main.md。审校、返修、定稿都以它为准，
 * 这样「审的」和「定的」永远是同一份文字。
 */
export function candidateOf(chapter) {
  const versions = chapter?.versions ?? []
  const latest = versions.length > 0 ? versions[versions.length - 1] : null
  if (latest && typeof latest.text === 'string') {
    const main = chapter.mainText
    return {
      text: latest.text,
      version: `v${latest.version}`,
      file: latest.file,
      source: 'version',
      // 定稿之后又有了不同内容的新版本 = 有未定稿的修改
      pendingChange: typeof main === 'string' && textHash(main) !== textHash(latest.text),
    }
  }
  if (typeof chapter?.mainText === 'string') {
    return { text: chapter.mainText, version: 'main', file: 'main.md', source: 'main', pendingChange: false }
  }
  return null
}

export async function readIdea(dir) {
  const text = await readTextOr(join(dir, 'outline', 'idea.md'), null)
  if (text === null) return null
  const { data, body } = parseFrontmatter(text)
  return { data, body }
}

/* ------------------------------------------------------------- 汇总 */

/** 一次读齐（工具输出/背包装配都用它）。 */
export async function collectBook(dir, { includeBibleBody = false, includeBodyFolders = null, includeVersionText = false, chapterTextFor = null, lightVersions = false } = {}) {
  const meta = await readBookMeta(dir)
  const [chapters, batches, bible, rolling, rollingVolume, master, idea, arc, storySoFar, seed] = await Promise.all([
    readChapters(dir, { includeVersionText, chapterTextFor, lightVersions }),
    readBatches(dir),
    readBible(dir, { includeBody: includeBibleBody, includeBodyFolders }),
    readRolling(dir),
    readRollingVolume(dir),
    readMasterOutline(dir),
    readIdea(dir),
    readArc(dir),
    readStorySoFar(dir),
    readSeed(dir),
  ])
  return { dir, meta, chapters, batches, bible, rolling, rollingVolume, master, idea, arc, storySoFar, seed }
}

/** 故事核是否成形：立项书 frontmatter 里有一句话故事（logline）才算。 */
export function ideaReady(idea) {
  return typeof idea?.data?.logline === 'string' && idea.data.logline.trim().length > 0
}

/** 「下一章该写第几章」：已规划/已存在里第一个还没有定稿的章；全都定稿了才顺延。 */
export function nextChapterNumber(book) {
  const finalized = new Set(book.chapters.filter(chapter => chapter.hasMain).map(chapter => chapter.n))
  let max = 0
  const candidates = new Set()
  for (const chapter of book.chapters) {
    max = Math.max(max, chapter.n)
    if (!finalized.has(chapter.n)) candidates.add(chapter.n)
  }
  for (const batch of book.batches) {
    for (const chapter of batch.chapters) {
      max = Math.max(max, chapter.n)
      if (!finalized.has(chapter.n)) candidates.add(chapter.n)
    }
  }
  if (candidates.size > 0) return Math.min(...candidates)
  return max + 1
}

export function finalizedCount(book) {
  return book.chapters.filter(chapter => chapter.hasMain).length
}

export function wordsSoFar(book) {
  return book.chapters.reduce((sum, chapter) => sum + chapter.words, 0)
}

/** 紧凑状态文本（工具返回给模型的默认视图）。 */
export function summarizeBook(book, { maxChapters = 40 } = {}) {
  const { meta, chapters } = book
  const final = chapters.filter(chapter => chapter.hasMain)
  const drafted = chapters.filter(chapter => !chapter.hasMain && chapter.versions.length > 0)
  const planned = chapters.filter(chapter => !chapter.hasMain && chapter.versions.length === 0 && chapter.outline)
  const lines = [
    `《${meta.title}》 ${meta.genre} · ${meta.style}`,
    `目标 ${meta.target_words} 字 / 每章约 ${meta.chapter_words} 字；已定稿 ${final.length} 章 · 已起草 ${drafted.length} 章 · 已规划 ${planned.length} 章 · 累计 ${wordsSoFar(book)} 字`,
  ]
  const shown = chapters.slice(-maxChapters)
  if (shown.length > 0) {
    lines.push('章节：')
    for (const chapter of shown) {
      const state = chapter.hasMain ? '定稿' : chapter.versions.length > 0 ? '草稿' : chapter.outline ? '章纲' : '空'
      lines.push(`  ch${pad(chapter.n)} ${chapter.title || '（无标题）'} · ${state} · ${chapter.words} 字`)
    }
    if (chapters.length > shown.length) lines.push(`  …（另有 ${chapters.length - shown.length} 章未显示）`)
  }
  const pending = book.batches.filter(batch => batch.status !== 'finalized')
  if (pending.length > 0) lines.push(`待处理批次：${pending.map(batch => `${batch.id}(${batch.status})`).join('、')}`)
  if (book.rolling) lines.push(`滚动摘要覆盖到 ch${pad(book.rolling.covered)}`)
  return lines.join('\n')
}
