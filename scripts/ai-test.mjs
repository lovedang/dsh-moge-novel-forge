/**
 * 阶段 1 的智能入口基础自检：
 *   - 自然语言意图的归一化与提示词；
 *   - 章纲起草 / 局部文字编辑的提示词与解析；
 *   - 长期要求注入写手 / 规划 / 审校 / 返修提示词；
 *   - 面板 /ai/intent、/ai/assist、/rules 的真实路由（假模型，不写正文/章纲）。
 *
 *   node scripts/ai-test.mjs
 */
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS } from '../index.js'
import { cardPath as cardFilePath, readArc, readBookMeta, readChapterOutline, renderArc, renderBatchCard, scaffoldBook, writeChapterOutline } from '../lib/book.js'
import { buildEditPrompt, buildIntentPrompt, buildOutlineDraftPrompt, cleanEditResult, normalizeOutlineDraft, normalizeRunIntent } from '../lib/ai.js'
import { buildCardDraftPrompt, normalizeCardDraft } from '../lib/ai-cards.js'
import { createLlm } from '../lib/llm.js'
import { registerPanel } from '../lib/panel.js'
import { Forge } from '../lib/pipeline.js'
import { plannerUser, reviewSystem, reviewUser, reviseUser, writerSystem } from '../lib/prompts.js'
import { readTextOr, writeTextAtomic } from '../lib/util.js'

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const exists = async path => stat(path).then(() => true, () => false)

/* ---------------------------------------------------------- 纯函数 */
{
  const meta = { title: '测试书', genre: '悬疑', style: '冷峻', author_rules: ['对话多一点，内心独白少一点', '不要用「缓缓」'] }
  const ctx = { next: 5, finalized: 4, total: 20, mode: 'auto', perCall: 3 }

  const short = normalizeRunIntent({ action: 'run', chapters: 2, holdFinalize: true, instruction: '审校严一点', remember: true, summary: '模型的话' }, ctx)
  check('意图：写两章 → chapters=2 / 仍未到 all', short.action === 'run' && short.chapters === 2 && !short.all && short.stopAt === null)
  check('意图：先别定稿 / 审校要求 / 记住', short.holdFinalize === true && short.instruction === '审校严一点' && short.remember === true)
  check('意图：摘要用规范化后的字段，不照抄模型', short.summary.includes('第 5 章') && short.summary.includes('写 2 章') && short.summary.includes('先停在定稿前') && short.summary.includes('审校严一点'), short.summary)

  const more = normalizeRunIntent({ action: 'run', chapters: 7 }, ctx)
  check('意图：超过单次上限 7 章 → 连续写到第 11 章（5+7-1）', more.all === true && more.chapters === 0 && more.stopAt === 11)
  check('意图：超上限有清楚提醒', Array.isArray(more.notes) && more.notes.some(note => note.includes('单次最多推进 3 章')))

  const all = normalizeRunIntent({ action: 'run', all: true, stopAt: 20, holdFinalize: true }, ctx)
  check('意图：一直写到第 20 章 → all + stopAt', all.all === true && all.stopAt === 20 && all.summary.includes('连续写到第 20 章') && all.summary.includes('先停在定稿前'), all.summary)

  const past = normalizeRunIntent({ action: 'run', chapters: 1, stopAt: 2 }, ctx)
  check('意图：写回已经写过的第 2 章 → other + 提醒', past.action === 'other' && past.notes.some(note => note.includes('已经写过')), JSON.stringify(past))

  const forced = normalizeRunIntent({ action: 'run', force: true, holdFinalize: true }, ctx)
  check('意图：强制定稿覆盖「先别定稿」并提醒', forced.force === true && forced.skipReview === true && forced.holdFinalize === false && forced.notes.some(note => note.includes('冲突')))

  const other = normalizeRunIntent({ action: 'other', summary: '这是提问。', notes: ['不是运行指令'] }, ctx)
  check('意图：other 保留人话摘要，不硬造参数', other.action === 'other' && other.summary === '这是提问。' && !('chapters' in other))

  const intentPrompt = buildIntentPrompt({ meta, request: '连写三章，先别定稿', next: 5, finalized: 4, total: 20, mode: 'auto', perCall: 3 })
  check('意图提示带当前进度与上限', intentPrompt.system.includes('下一章第 5 章') && intentPrompt.system.includes('单次最多推进 3 章') && intentPrompt.user.includes('连写三章'))
  check('意图提示包含长期要求', intentPrompt.system.includes('作者的长期要求') && intentPrompt.system.includes('不要用「缓缓」'))

  const writer = writerSystem(meta)
  check('写手系统提示包含长期要求', writer.includes('对话多一点，内心独白少一点') && writer.includes('不要用「缓缓」'))
  check('无长期要求时不新增空段落', !writerSystem({ genre: '悬疑', style: '冷峻' }).includes('作者的长期要求'))
  const review = reviewSystem(meta)
  check('审校系统提示包含长期要求', review.includes('作者的长期要求') && review.includes('对话多一点'))
  const planner = plannerUser({ book: { meta }, master: '', rolling: null, rollingVolume: null, bible: [], from: 1, to: 3, instruction: '', position: '', storySoFar: '', steer: '' })
  check('规划用户提示包含长期要求', planner.includes('不要用「缓缓」') && planner.includes('作者的长期要求'))
  const reviewUserText = reviewUser({ chapter: 2, text: '正文', packText: '', scan: { issues: [] }, instruction: '审校严一点' })
  check('本次审校的额外要求进入审校用户提示', reviewUserText.includes('这次审校的额外要求') && reviewUserText.includes('审校严一点'))
  const reviseText = reviseUser({ chapter: 2, outline: {}, currentText: '正文', issues: [], extraInstruction: '', previousTail: '', authorRules: '不要用「缓缓」' })
  check('返修提示也能接到长期要求', reviseText.includes('作者的长期要求') && reviseText.includes('不要用「缓缓」'))

  const outlinePrompt = buildOutlineDraftPrompt({ meta, chapter: 5, total: 20, master: '总纲内容', rolling: '前情', existing: { summary: '旧梗概', goal: '旧目标' }, previous: '上一章收在门口', instruction: '更克制' })
  check('章纲起草提示带书/章/已有章纲/作者要求', outlinePrompt.user.includes('第 5 章') && outlinePrompt.user.includes('旧梗概') && outlinePrompt.user.includes('更克制') && outlinePrompt.system.includes('长期要求'), '')
  check('章纲草稿 JSON 归一化', (() => { const f = normalizeOutlineDraft({ summary: ' 新梗概 ', goal: '目标', opposition: '', turn: '转折', cost: '代价', extra: 'drop' }); return f.summary === '新梗概' && f.goal === '目标' && f.extra === undefined && f.opposition === '' })())
  check('章纲草稿全空 → null', normalizeOutlineDraft({}) === null)

  const editPrompt = buildEditPrompt({ meta, action: 'rewrite', text: '原文一句。', instruction: '更克制', context: '第 5 章上下文' })
  check('局部编辑提示带原文/要求/上下文/长期要求', editPrompt.system.includes('局部文字编辑') && editPrompt.user.includes('原文一句。') && editPrompt.user.includes('更克制') && editPrompt.user.includes('第 5 章上下文') && editPrompt.system.includes('不要用「缓缓」'))
  check('局部编辑结果会剥掉模型加的代码围栏', cleanEditResult('```markdown\n改好的句子。\n```') === '改好的句子。' && cleanEditResult('  直接回来  ') === '直接回来')

  const cardSchema = {
    label: '人物',
    fields: [
      { key: 'name', label: '名字' },
      { key: 'aliases', label: '别名', list: true },
      { key: 'age', label: '年龄', number: true },
      { key: 'role', label: '身份' },
      { key: 'faction', label: '所属势力', ref: 'factions' },
      { key: 'holds', label: '持有物品', list: true },
      { key: 'adjacent', label: '邻接', list: true },
    ],
    sections: ['外貌', '性格', '言行史'],
  }
  const cardPrompt = buildCardDraftPrompt({ meta, folder: 'characters', schema: cardSchema, draft: { fields: { name: '沈默', age: '三十四' }, sections: [{ title: '外貌', text: '瘦高。' }] }, sourceText: '他左手少一截小指。', instruction: '补隐藏动机', names: ['- char.shen · characters · 沈默'] })
  check('设定卡提示：只给 schema 字段与可用小节，排除特殊字段', cardPrompt.system.includes('aliases') && cardPrompt.system.includes('外貌') && cardPrompt.system.includes('性格') && !cardPrompt.system.includes('adjacent（邻接）') && !cardPrompt.system.includes('言行史（'))
  check('设定卡提示：带当前内容、来源文字、长期要求、可引用 id', cardPrompt.user.includes('沈默') && cardPrompt.user.includes('左手少一截小指') && cardPrompt.user.includes('补隐藏动机') && cardPrompt.user.includes('char.shen') && cardPrompt.system.includes('作者的长期要求'))
  const cardDraft = normalizeCardDraft({ fields: { name: '沈默', age: '34', aliases: '修表的、老沈', faction: 'fac.x', adjacent: ['a|b'], unknown: 'drop' }, sections: [{ title: '外貌', text: ' 瘦高。 ' }, { title: '言行史', text: '不该出现' }, { title: '胡编', text: 'drop' }] }, cardSchema)
  check('设定卡草稿归一化：只留 schema 字段/小节，列表与数字转好，排除行动史/邻接', cardDraft.fields.age === 34 && JSON.stringify(cardDraft.fields.aliases) === JSON.stringify(['修表的', '老沈']) && cardDraft.fields.unknown === undefined && cardDraft.fields.adjacent === undefined && JSON.stringify(cardDraft.sections) === JSON.stringify([{ title: '外貌', text: '瘦高。' }]), JSON.stringify(cardDraft))
  check('设定卡草稿全空 → null', normalizeCardDraft({}, cardSchema) === null && normalizeCardDraft({ fields: { name: ' ' }, sections: [] }, cardSchema) === null)
}

/* ---------------------------------------------------------- 面板接口（假模型） */
const base = await mkdtemp(join(tmpdir(), 'novel-forge-ai-'))
process.env.DSH_HOME = join(base, '.dsh-home')
let handler = null
const stateForFake = { calls: [], slow: false, cardNewEmpty: false }
async function* stream(options) {
  const system = String(options.system ?? '')
  if (stateForFake.slow && system.includes('局部文字编辑')) {
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 1500)
      options.signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    })
    if (options.signal?.aborted) {
      const error = new Error('任务已停止')
      error.code = 'ABORTED'
      throw error
    }
  }
  let text
  if (system.includes('写作运行意图解析器')) {
    stateForFake.calls.push('intent')
    text = JSON.stringify({ action: 'run', chapters: 2, holdFinalize: true, skipReview: false, force: false, instruction: '审校严一点', remember: true, summary: '模型编的摘要', notes: [] })
  } else if (system.includes('一版可直接开写的章纲')) {
    stateForFake.calls.push('outline')
    text = JSON.stringify({ summary: '沈默在书店找到半张收据。', goal: '找到收据的来处', opposition: '顾九提前锁了门', turn: '收据背面有沈默自己的字', cost: '暴露了修表铺' })
  } else if (system.includes('局部文字编辑')) {
    stateForFake.calls.push('edit')
    text = '```text\n雨停之后，沈默把收据折好压进表盖里。\n```'
  } else if (system.includes('请为下面这张')) {
    stateForFake.calls.push('card')
    text = JSON.stringify({
      fields: { name: '沈默', age: '34', role: '修表匠', aliases: ['修表的'], faction: 'fac.bad', holds: ['item.watch'], unknown: 'drop' },
      sections: [{ title: '外貌', text: '左手少了一截小指，袖口总带着表油味。' }, { title: '性格', text: '先看手，再看脸；越紧张话越少。' }, { title: '言行史', text: '不该出现' }, { title: '编外小节', text: 'drop' }],
    })
  } else if (system.includes('该建成哪一类设定卡')) {
    stateForFake.calls.push('card-new')
    text = stateForFake.cardNewEmpty
      ? JSON.stringify({ folder: 'characters', fields: {}, sections: [] })
      : JSON.stringify({
          folder: 'characters',
          fields: { name: '沈默', aliases: ['修表的'], role: '修表匠', age: 34, faction: 'fac.bad', holds: ['item.watch'], adjacent: ['a|b'], unknown: 'drop' },
          sections: [{ title: '外貌', text: '左手少一截小指。' }, { title: '言行史', text: '不该出现' }, { title: '编外小节', text: 'drop' }],
        })
  } else {
    stateForFake.calls.push('other')
    text = ''
  }
  await sleep(1)
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'usage', usage: { inputTokens: 21, outputTokens: 13 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
const fake = {
  ctx: {
    webServer: { register: definition => { handler = definition.handler; return () => { handler = null } } },
    llm: { stream },
    workingDirectory: { defaultDirectory: base },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-1' }) },
  },
}
const config = { ...DEFAULTS, provider: 'fake', model: 'fake-1', maxChaptersPerCall: 3, characterPerformance: false, retryDelaysMs: [1] }
const llm = createLlm(fake.ctx, config, () => {})
let forgeRef = null
llm.setUsageHook((entry, exec) => {
  const dir = exec?.bookDir
  if (!dir) return
  try {
    forgeRef?.noteUsage?.(dir)
  } catch {
    // 测试里也不让记账失败影响调用
  }
  void mkdir(join(dir, 'ledger'), { recursive: true })
    .then(() => appendFile(join(dir, 'ledger', 'usage.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8'))
    .catch(() => {})
})
const forge = new Forge({ ctx: fake.ctx, config, llm })
forgeRef = forge
const dispose = registerPanel(fake.ctx, forge, config, () => {})

function request(method, route, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body)
    const req = {
      method,
      url: `/api/novel-forge${route}`,
      headers: { host: '127.0.0.1:1' },
      async *[Symbol.asyncIterator]() {
        if (payload.length > 0) yield Buffer.from(payload, 'utf8')
      },
    }
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(key, value) { this.headers[key] = value },
      end(text) {
        let parsed = null
        try { parsed = JSON.parse(text) } catch { parsed = text }
        resolve({ status: this.statusCode, body: parsed })
      },
    }
    Promise.resolve(handler(req, res)).catch(reject)
  })
}

try {
  const dir = join(base, 'novels', 'ai-book')
  await scaffoldBook({ dir, title: '智能入口测试', genre: '都市悬疑', style: '冷峻克制', targetWords: 20000, chapterWords: 1200, batchSize: 3, premise: '一个修表匠收到一块不该存在的手表。' })
  let result = await request('POST', '/open', { dir })
  check('打开测试书', result.status === 200, `HTTP ${result.status}`)
  let state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
  check('/state 暴露 authorRules 与 maxChaptersPerCall', Array.isArray(state.authorRules) && state.authorRules.length === 0 && state.maxChaptersPerCall === 3, JSON.stringify({ authorRules: state.authorRules, max: state.maxChaptersPerCall }))

  result = await request('POST', '/rules', { book: dir, text: '对话多一点，内心独白少一点' })
  check('POST /rules 新增长期要求', result.status === 200 && result.body.rules?.length === 1 && result.body.rules[0] === '对话多一点，内心独白少一点', JSON.stringify(result.body))
  result = await request('POST', '/rules', { book: dir, text: '不要用「缓缓」' })
  check('POST /rules 再加一条', result.body.rules?.length === 2)
  result = await request('POST', '/rules', { book: dir, text: '对话多一点，内心独白少一点' })
  check('重复的长期要求不重复存', result.body.unchanged === true && result.body.rules.length === 2)
  let meta = await readBookMeta(dir)
  check('长期要求已写进 book.toml 元数据', Array.isArray(meta.author_rules) && meta.author_rules.length === 2, JSON.stringify(meta.author_rules))
  state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
  check('/state 能看到刚保存的长期要求', state.authorRules.includes('不要用「缓缓」'))
  result = await request('POST', '/rules', { book: dir, remove: 1 })
  check('按 index 删除长期要求', result.body.rules?.length === 1 && result.body.rules[0] === '对话多一点，内心独白少一点')
  result = await request('POST', '/rules', { book: dir, rules: ['规则一', '规则二', '规则一', ''] })
  check('/rules 整份替换会去重去空', JSON.stringify(result.body.rules) === JSON.stringify(['规则一', '规则二']), JSON.stringify(result.body.rules))

  // 书级写作规则覆盖（温度 / 副词 / 接缝门 / 自动返修 / 回写 / 禁写）
  result = await request('POST', '/book', {
    book: dir,
    tuning: { temperature: '0.75', adverbBudget: '8', seamGate: 'block', forbiddenPatterns: '缓缓|微微\n轻轻', skipReview: true, autoRevise: 'false', maxReviseAttempts: '3', factsWriteback: 'false' },
  })
  check('POST /book 可保存本书写作规则覆盖', result.status === 200, JSON.stringify(result.body))
  meta = await readBookMeta(dir)
  check(
    '写作规则写进 book.toml 的 tuning（含书级禁写）',
    meta.tuning?.temperature === 0.75 && meta.tuning?.adverbBudget === 8 && meta.tuning?.seam_gate === 'block' && meta.tuning?.skip_review === true && meta.tuning?.auto_revise === false && meta.tuning?.max_revise_attempts === 3 && meta.tuning?.facts_writeback === false && JSON.stringify(meta.tuning?.forbidden_patterns) === JSON.stringify(['缓缓|微微', '轻轻']),
    JSON.stringify(meta.tuning),
  )
  state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
  check('/state 返回可编辑的 tuningSettings', state.tuningSettings?.temperature === 0.75 && state.tuningSettings?.forbiddenPatterns?.length === 2 && state.tuningSettings?.autoRevise === false && state.tuningSettings?.factsWriteback === false, JSON.stringify(state.tuningSettings))
  const rulesNow = forge.rules(meta)
  check('书级规则会进入规则计算（禁写合并、副词预算、接缝门）', rulesNow.forbiddenPatterns.includes('缓缓|微微') && rulesNow.adverbBudget === 8 && rulesNow.seamGate === 'block', JSON.stringify({ patterns: rulesNow.forbiddenPatterns, seam: rulesNow.seamGate, adverbBudget: rulesNow.adverbBudget }))
  check('非法温度 / 非法禁写正则被拒绝', (await request('POST', '/book', { book: dir, tuning: { temperature: '9' } })).status === 400 && (await request('POST', '/book', { book: dir, tuning: { forbiddenPatterns: '[' } })).status === 400)
  result = await request('POST', '/book', { book: dir, tuning: { temperature: '', adverbBudget: '', seamGate: '', forbiddenPatterns: '', skipReview: '', autoRevise: '', maxReviseAttempts: '', factsWriteback: '' } })
  meta = await readBookMeta(dir)
  check('留空项会清回跟随插件默认', result.status === 200 && !meta.tuning?.temperature && !meta.tuning?.adverbBudget && !meta.tuning?.seam_gate && !meta.tuning?.forbidden_patterns && meta.tuning?.skip_review !== true && meta.tuning?.auto_revise === undefined && meta.tuning?.max_revise_attempts === undefined && meta.tuning?.facts_writeback === undefined, JSON.stringify(meta.tuning))

  // 目标章数与章位表联动：重排覆盖新目标，保留段名/必须发生/回收伏笔
  const arcDir = join(dir, 'outline')
  await mkdir(arcDir, { recursive: true })
  await writeFile(
    join(arcDir, 'arc.md'),
    renderArc(
      [
        { name: '开端', from: 1, to: 4, state: '起', must: ['主角入场'], resolves: [] },
        { name: '收束', from: 5, to: 8, state: '收', must: ['真相落地'], resolves: ['fs.one'] },
      ],
      { chapters: 8 },
    ),
    'utf8',
  )
  result = await request('POST', '/book', { book: dir, targetChapters: 10 })
  check('可把目标章数从 8 改到 10', result.status === 200)
  state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
  check('/state 暴露章位表覆盖与目标的差异', state.arcCoverage?.covered === 8 && state.arcCoverage?.segments === 2 && state.arcCoverage?.target === 10 && state.totalChapters === 10, JSON.stringify(state.arcCoverage))
  result = await request('POST', '/arc/rebalance', { book: dir })
  const arcAfter = await readArc(dir)
  check('/arc/rebalance 一键按目标章数重排', result.status === 200 && result.body.before === 8 && result.body.chapters === 10 && result.body.segments?.length === 2 && result.body.segments.at(-1)?.to === 10, JSON.stringify(result.body?.segments))
  check('重排保留段名 / 必须发生 / 回收伏笔', arcAfter?.segments?.length === 2 && arcAfter.segments[0].name === '开端' && arcAfter.segments[0].must?.[0] === '主角入场' && arcAfter.segments[1].name === '收束' && arcAfter.segments[1].resolves?.[0] === 'fs.one' && arcAfter.segments.at(-1).to === 10, JSON.stringify(arcAfter?.segments))
  state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
  check('重排后 /state 的覆盖范围与目标一致', state.arcCoverage?.covered === 10 && state.totalChapters === 10, JSON.stringify(state.arcCoverage))

  // 长期要求变化 → 审校口径变化 → 标出会过期的草稿审校
  await mkdir(join(dir, 'chapters', '.ch001'), { recursive: true })
  await writeFile(join(dir, 'chapters', '.ch001', 'v1-writer-a.md'), '# 第1章 · 测试\n\n这是一版还没定稿的草稿。\n', 'utf8')
  await writeFile(
    join(dir, 'ledger', 'review-ch001-old.md'),
    ['---', 'chapter: 1', 'reviewer_version: "old-version"', 'overall: pass', 'verdicts: "{}"', 'version: "v1"', 'text_hash: "x"', 'outline_hash: ""', 'date: "2026-12-15"', '---', '', '# 审校', ''].join('\n'),
    'utf8',
  )
  result = await request('POST', '/rules', { book: dir, text: '新增一条会改变审校口径的规则' })
  check('改长期要求后 /rules 返回会过期的草稿审校清单', result.status === 200 && Array.isArray(result.body.reviewImpact?.stale) && result.body.reviewImpact.stale.includes(1), JSON.stringify(result.body.reviewImpact))
  check('reviewImpact 带当前审校版本指纹', typeof result.body.reviewImpact?.reviewerVersion === 'string' && result.body.reviewImpact.reviewerVersion.length === 16, result.body.reviewImpact?.reviewerVersion ?? '')

  // 删卡引用修复：章纲 uses/plants/resolves + 批次卡里的 id 可移除或替换，再删卡
  const oldCard = await request('POST', '/card', { book: dir, folder: 'characters', fields: { name: '旧角色' } })
  const newCard = await request('POST', '/card', { book: dir, folder: 'characters', fields: { name: '新角色' } })
  const oldId = oldCard.body.card?.id
  const newId = newCard.body.card?.id
  check('可新建两张人物卡用于删卡引用测试', oldCard.status === 200 && newCard.status === 200 && oldId && newId && oldId !== newId, `${oldId} / ${newId}`)
  if (oldId && newId) {
    await writeChapterOutline(dir, {
      ch: 1, title: '测试章', goal: 'g', opposition: '', turn: '', cost: '', seam_open: '', seam_close: '',
      uses: [oldId], plants: [oldId], resolves: [oldId], body: '# 第1章 测试章\n\n梗概。\n',
    })
    const batchCard = renderBatchCard({
      index: 1, status: 'confirmed', from: 1, to: 1, upstream: '',
      chapters: [{ n: 1, title: '测试章', summary: '梗概', goal: 'g', opposition: '', turn: '', cost: '', seam_open: '', seam_close: '', uses: [oldId], plants: [oldId], resolves: [oldId] }],
    })
    await writeTextAtomic(join(dir, batchCard.path), batchCard.text)
    result = await request('POST', '/card/delete', { book: dir, id: oldId })
    check('删被引用的卡先不删，列出章纲与批次卡引用', result.body.ok === false && result.body.usedIn?.includes(1) && result.body.batchUsedIn?.includes(1) && (await readTextOr(cardFilePath(dir, 'characters', oldId), null)) !== null, JSON.stringify({ usedIn: result.body.usedIn, batchUsedIn: result.body.batchUsedIn }))
    result = await request('POST', '/card/delete', { book: dir, id: oldId, mode: 'replace', replaceWith: newId })
    let outlineNow = await readChapterOutline(dir, 1)
    let batchNow = await readTextOr(join(dir, batchCard.path), '')
    check('mode=replace 把章纲与批次卡引用换成新卡，再删旧卡', result.body.ok === true && result.body.cleaned?.chapters?.includes(1) && result.body.cleaned?.batches?.includes(1) && (await readTextOr(cardFilePath(dir, 'characters', oldId), null)) === null, JSON.stringify(result.body.cleaned))
    check('替换后章纲 / 批次卡都不再含旧 id，改为新 id', outlineNow.uses.includes(newId) && outlineNow.plants.includes(newId) && outlineNow.resolves.includes(newId) && !outlineNow.uses.includes(oldId) && !batchNow.includes(oldId) && batchNow.includes(newId), JSON.stringify({ uses: outlineNow.uses, plants: outlineNow.plants, resolves: outlineNow.resolves }))
    result = await request('POST', '/card/delete', { book: dir, id: newId })
    check('新卡被引用时同样先拦截', result.body.ok === false && result.body.usedIn?.includes(1), JSON.stringify(result.body))
    result = await request('POST', '/card/delete', { book: dir, id: newId, mode: 'remove' })
    outlineNow = await readChapterOutline(dir, 1)
    batchNow = await readTextOr(join(dir, batchCard.path), '')
    check('mode=remove 清掉章纲与批次卡的引用再删除', result.body.ok === true && result.body.cleaned?.chapters?.includes(1) && result.body.cleaned?.batches?.includes(1) && !outlineNow.uses.includes(newId) && !outlineNow.plants.includes(newId) && !outlineNow.resolves.includes(newId) && !batchNow.includes(newId), JSON.stringify(result.body.cleaned))
  }
  // /state.impact 汇总：上游已变的未写批次、旧审校、断引用
  const outlineForImpact = await readChapterOutline(dir, 1)
  await writeChapterOutline(dir, { ...outlineForImpact, uses: [...(outlineForImpact.uses ?? []), 'char.missing'] })
  const staleBatch = renderBatchCard({
    index: 2, status: 'confirmed', from: 1, to: 1, upstream: 'old-upstream',
    chapters: [{ n: 1, title: '测试章', summary: '梗概', goal: 'g', opposition: '', turn: '', cost: '', seam_open: '', seam_close: '', uses: ['char.missing'], plants: [], resolves: [] }],
  })
  await writeTextAtomic(join(dir, staleBatch.path), staleBatch.text)
  state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
  check(
    '/state.impact 汇总未写过期批次 / 旧审校 / 断引用',
    state.impact?.staleBatches?.some(batch => batch.id === 'batch-002' && batch.total === 1) && state.impact?.staleReviews?.includes(1) && state.impact?.danglingRefs?.some(ref => ref.id === 'char.missing' && ref.chapters.includes(1)),
    JSON.stringify(state.impact),
  )

  result = await request('POST', '/ai/intent', { book: dir, text: '连写两章，先别定稿，审校严一点，以后都这样' })
  check('/ai/intent 返回归一化的运行意图', result.status === 200 && result.body.chapters === 2 && result.body.holdFinalize === true && result.body.instruction === '审校严一点' && result.body.remember === true, JSON.stringify(result.body && { chapters: result.body.chapters, hold: result.body.holdFinalize, remember: result.body.remember }))
  check('/ai/intent 摘要来自服务端归一化，说明先别定稿与额外要求', result.body.summary?.includes('写 2 章') && result.body.summary?.includes('先停在定稿前') && result.body.summary?.includes('审校严一点'), result.body.summary)
  check('/ai/intent 返回实际模型与用量、耗时', typeof result.body.model === 'string' && result.body.model.includes('fake-1') && typeof result.body.ms === 'number' && Boolean(result.body.usage), JSON.stringify({ model: result.body.model, ms: result.body.ms }))
  check('/ai/intent 空文本被拒绝', (await request('POST', '/ai/intent', { book: dir, text: '   ' })).status === 400)

  const chapterBefore = await exists(join(dir, 'chapters', '.ch001', 'outline.md'))
  result = await request('POST', '/ai/assist', { book: dir, mode: 'outline-draft', chapter: 1, instruction: '更克制' })
  check('/ai/assist 章纲起草返回五个字段', result.status === 200 && result.body.fields?.goal === '找到收据的来处' && result.body.fields?.cost === '暴露了修表铺' && result.body.fields?.summary?.includes('收据'), JSON.stringify(result.body.fields))
  check('章纲起草只返回提案，不写 outline.md', chapterBefore === (await exists(join(dir, 'chapters', '.ch001', 'outline.md'))))
  check('章纲起草返回模型/耗时/用量', Boolean(result.body.model?.includes('fake-1')) && typeof result.body.ms === 'number' && Boolean(result.body.usage))

  result = await request('POST', '/ai/assist', { book: dir, mode: 'edit', action: 'rewrite', text: '旧的一句。', instruction: '更克制', chapter: 1 })
  check('/ai/assist 局部改写返回清好的文字', result.status === 200 && result.body.text === '雨停之后，沈默把收据折好压进表盖里。' && result.body.action === 'rewrite', JSON.stringify(result.body))
  check('/ai/assist 空原文（polish）被拒绝', (await request('POST', '/ai/assist', { book: dir, mode: 'edit', action: 'polish', text: '   ' })).status === 400)
  check('未知智能动作被拒绝', (await request('POST', '/ai/assist', { book: dir, mode: 'make-coffee' })).status === 400)

  const cardPath = join(dir, 'bible', 'characters', 'char.shen.md')
  const cardBefore = await exists(cardPath)
  result = await request('POST', '/ai/assist', { book: dir, mode: 'card-draft', folder: 'characters', fields: { name: '沈默', age: '三十四' }, sections: [{ title: '外貌', text: '瘦高。' }], instruction: '补隐藏动机' })
  check('/ai/assist 设定卡补全返回字段与小节建议', result.status === 200 && result.body.fields?.role === '修表匠' && result.body.fields?.aliases?.[0] === '修表的' && result.body.sections?.some(section => section.title === '外貌'), JSON.stringify({ fields: result.body.fields, sections: result.body.sections?.map(section => section.title) }))
  check('设定卡建议排除行动史/邻接/未知字段，保持 schema 干净', result.body.fields?.holds === undefined && result.body.fields?.unknown === undefined && !result.body.sections?.some(section => section.title === '言行史' || section.title === '编外小节'))
  check('设定卡补全只返回建议，不写卡文件', cardBefore === (await exists(cardPath)))
  result = await request('POST', '/ai/assist', { book: dir, mode: 'card-extract', folder: 'characters', text: '修表匠沈默左手少了一截小指。' })
  check('/ai/assist 从文字提取设定卡内容', result.status === 200 && result.body.fields?.name === '沈默' && result.body.sections?.length > 0)
  check('从文字提取缺原文被拒绝', (await request('POST', '/ai/assist', { book: dir, mode: 'card-extract', folder: 'characters', text: '   ' })).status === 400)
  check('未知设定卡类型被拒绝', (await request('POST', '/ai/assist', { book: dir, mode: 'card-draft', folder: 'aliens' })).status === 400)

  // 从一段文字新建卡：先判断类型，再给字段建议
  result = await request('POST', '/ai/assist', { book: dir, mode: 'card-new', text: '码头东头修表的沈默，左手少了半截小指。' })
  check('/ai/assist 从文字建卡会判断类型并给建议', result.status === 200 && result.body.folder === 'characters' && result.body.label === '人物' && result.body.fields?.name === '沈默' && result.body.fields?.role === '修表匠', JSON.stringify(result.body?.fields))
  check('新建卡建议排除特殊字段与言行史', result.body.fields?.holds === undefined && result.body.fields?.adjacent === undefined && result.body.fields?.unknown === undefined && (result.body.sections ?? []).every(section => section.title === '外貌'), JSON.stringify(result.body.sections))
  check('新建卡只返回建议，不写卡文件', (await exists(join(dir, 'bible', 'characters', '沈默.md'))) === false)
  check('从文字建卡缺原文被拒绝', (await request('POST', '/ai/assist', { book: dir, mode: 'card-new', text: '   ' })).status === 400)

  // 提案收件箱：所有 AI 结果落盘、可列出、有 pending→adopted/rejected 状态；不自动改书
  const proposalList = (await request('GET', `/proposals?book=${encodeURIComponent(dir)}`)).body?.proposals ?? []
  check(
    'AI 提案：意图 + 章纲/编辑/补卡/提卡/新建卡共 6 条落盘待处理',
    proposalList.length === 6 && ['ai_intent', 'ai_assist:outline-draft', 'ai_assist:edit', 'ai_assist:card-draft', 'ai_assist:card-extract', 'ai_assist:card-new'].every(kind => proposalList.some(item => item.kind === kind)),
    JSON.stringify(proposalList.map(item => item.kind)),
  )
  check('AI 提案：原建议返回体带 proposalId 且只读（卡文件仍未建）', Boolean(result.body?.proposalId) && proposalList.some(item => item.id === result.body.proposalId) && (await exists(join(dir, 'bible', 'characters', '沈默.md'))) === false, result.body?.proposalId)
  const settled = proposalList[0]
  const moved = await request('POST', '/proposal/resolve', { book: dir, id: settled.id, action: 'adopt', adoptedAs: 'author-save', note: '作者确认采用的测试' })
  const pendingAfter = (await request('GET', `/proposals?book=${encodeURIComponent(dir)}`)).body?.proposals ?? []
  const allAfter = (await request('GET', `/proposals?book=${encodeURIComponent(dir)}&all=1`)).body?.proposals ?? []
  check('AI 提案：作者处理后 pending 移出，历史留状态和来源', moved.status === 200 && moved.body?.proposal?.status === 'adopted' && pendingAfter.length === 5 && allAfter.find(item => item.id === settled.id)?.adoptedAs === 'author-save', JSON.stringify({ status: moved.body?.proposal?.status, pending: pendingAfter.length }))
  check('AI 提案：重复处理明确 400，不静默覆盖', (await request('POST', '/proposal/resolve', { book: dir, id: settled.id, action: 'reject' })).status === 400)

  check('假模型收到了 intent / outline / edit / card 四类调用', ['intent', 'outline', 'edit', 'card'].every(kind => stateForFake.calls.includes(kind)), stateForFake.calls.join(','))
  const usage = (await request('GET', `/usage?book=${encodeURIComponent(dir)}`)).body
  check('智能调用会记入本书用量（可追踪成本）', usage?.totals?.calls >= 5, `calls=${usage?.totals?.calls}`)

  const aiRuns = (await forge.runs.list(dir)).runs.filter(run => ['ai-intent', 'ai-outline', 'ai-edit', 'ai-card'].includes(run.action))
  check('智能调用也进入统一 Run 记录（source=panel、已结束）', aiRuns.length === 6 && aiRuns.every(run => run.source === 'panel' && run.status === 'done'), aiRuns.map(run => `${run.action}:${run.status}`).join(','))
  const intentRun = aiRuns.find(run => run.action === 'ai-intent')
  const intentEvents = (await forge.runs.read(dir, intentRun.id, 0)).events
  check('智能 Run 的标签与模型事件可读', intentRun.label === '理解这次怎么写' && intentEvents.some(event => event.type === 'llm-start' && event.label === 'intent') && intentEvents.some(event => event.type === 'llm-end' && event.ok === true), `${intentRun.label} / ${intentEvents.map(event => event.type).join(',')}`)

  // 模型只判断了类型、没给任何可用字段：应当给作者一句中文提示，而不是在 null 上读 fields 崩掉。
  stateForFake.cardNewEmpty = true
  const emptyCard = await request('POST', '/ai/assist', { book: dir, mode: 'card-new', text: '一段只有类型、判不出可用字段的文字。' })
  stateForFake.cardNewEmpty = false
  check(
    '从文字建卡：只给类型没给字段时给人话提示，不抛 TypeError',
    emptyCard.status === 500 && /没能判断出/u.test(String(emptyCard.body?.error ?? '')) && !/Cannot read/u.test(String(emptyCard.body?.error ?? '')),
    `HTTP ${emptyCard.status} ${JSON.stringify(emptyCard.body)}`,
  )

  // 慢速改写：从面板的运行入口（RunManager.cancel）停下
  stateForFake.slow = true
  const slowPromise = request('POST', '/ai/assist', { book: dir, mode: 'edit', action: 'rewrite', text: '慢一点改的一句。', instruction: '更克制' })
  let slowRun = null
  for (let attempt = 0; attempt < 60 && !slowRun; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 15))
    slowRun = forge.runs.activeFor(dir)
  }
  check('智能改写进行中会出现在 activeFor / 运行记录里', Boolean(slowRun) && slowRun.action === 'ai-edit' && slowRun.label === '墨阁按你的要求改', slowRun?.label ?? '')
  if (slowRun) {
    const cancel = forge.runs.cancel(slowRun.id, { bookDir: dir })
    check('智能改写可以从统一入口取消', cancel.ok === true)
  }
  const slowResult = await slowPromise
  stateForFake.slow = false
  check('被取消的智能改写返回明确失败，不写入任何字段', slowResult.status === 500 && /停止|ABORTED/u.test(String(slowResult.body?.error ?? '')), `HTTP ${slowResult.status} ${JSON.stringify(slowResult.body)}`)
  const slowAfter = slowRun ? (await forge.runs.list(dir)).runs.find(run => run.id === slowRun.id) : null
  check('被取消的智能 Run 状态收敛为 cancelled', slowAfter?.status === 'cancelled', slowAfter?.status ?? '')
} finally {
  dispose()
  await rm(base, { recursive: true, force: true })
}

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
