/**
 * 0.41 规模化架构回归（不联网）：
 * 篇幅档位、上下文保尾/handoff/canon/最近章纲/相关章节、章纲反重复与重试、
 * 空壳伏笔过滤、正史审计、审校硬连续性升级、滚动卷弧与按章版本正文加载。
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS } from '../index.js'
import { Forge } from '../lib/pipeline.js'
import { scaffoldBook, writeBibleCard, writeChapterOutline, readChapterOutline, renderOutlineBody, readBookMeta, writeBookMeta, collectBook, readArc, renderArc, readChapterSet, readBible } from '../lib/book.js'
import { readTextOr, writeTextAtomic, stringifyFrontmatter, countWords } from '../lib/util.js'
import { assembleContext, manifestFromPack } from '../lib/context-bus.js'
import { buildContextPack } from '../lib/context.js'
import { scaleProfile, scaleTier, scaleLabel } from '../lib/scale.js'
import { auditCanon, auditCharacterIdentity, auditObjectTruth, auditNarrativeIntegrity, buildCanonState, renderCanonBlock, renderStateHistory, isStubForeshadow, promoteHardReviewIssues, isHardContinuityIssue, isReleasedState, isSealedState, isForeshadowResolved, classifyItemState } from '../lib/canon.js'
import { normalizeEvidenceChain, normalizeSceneTypes, isNearDuplicateTitle, titleSimilarity, evidenceCoverage, evidenceGapFindings, overusedHabitPhrases, renderOverusedHabits } from '../lib/narrative.js'
import { validatePlanChapters, recentBeatContext, recentOutlineContext, updateBeatLedger, readBeatLedger } from '../lib/beats.js'
import { retrieveRelatedChapters } from '../lib/retrieval.js'
import { plannerCardsText, plannerUser, parsePlanArray, writerUser, writerSystem } from '../lib/prompts.js'
import { renderCompass } from '../lib/context.js'
import { normalizeSegments, normalizeWindowSegments } from '../lib/foundation.js'
import { fitForeshadowBudget, readFacts, worldPlan } from '../lib/world.js'
import { checkGate, resolvePending, listPending } from '../lib/pending.js'
import { worldCoreSystem, worldExtraSystem, worldLinksUser } from '../lib/prompts-world.js'
import { reviewSystem, reviewerVersionText, plannerSystem, compressSystem, compressUser, reviseSystem, reviseUser } from '../lib/prompts.js'
import { narrativeCapacity } from '../lib/length-policy.js'
import { buildOutlineDraftPrompt, normalizeOutlineDraft, outlineDraftWarnings } from '../lib/ai.js'
import { healthReport } from '../lib/gates.js'

let passed = 0
let total = 0
function check(name, condition, detail = '') {
  total += 1
  if (condition) passed += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${name}${condition ? '' : ` — ${detail}`}`)
}
const base = await mkdtemp(join(tmpdir(), 'novel-arch-'))

function makeFake({ completeJson, complete } = {}) {
  const state = { calls: [], jsonCalls: [], completeCalls: [] }
  const llm = {
    async complete(params) {
      state.calls.push({ method: 'complete', label: params.label, user: params.user })
      state.completeCalls.push(params)
      if (complete) return complete(params, state)
      return { text: '摘要正文：这是一段足够长的摘要内容，用于测试通过，不写真实正文。' }
    },
    async completeJson(params) {
      state.calls.push({ method: 'completeJson', label: params.label, user: params.user })
      state.jsonCalls.push(params)
      if (completeJson) return { value: await completeJson(params, state), raw: { provider: 'fake', model: 'fake-1' } }
      throw new Error(`unexpected completeJson ${params.label}`)
    },
  }
  return { llm, state }
}
function forgeOf(llm, config = {}) {
  return new Forge({ ctx: {}, config: { ...DEFAULTS, provider: 'fake', model: 'fake-1', characterPerformance: false, characterMinds: false, factsWriteback: false, retryDelaysMs: [1, 1, 1], ...config }, llm })
}
async function makeBook(name, { targetWords = 320000, chapterWords = 2500, targetChapters = 128 } = {}) {
  const dir = join(base, name)
  await scaffoldBook({ dir, title: '架构测试', genre: '悬疑', style: '冷峻克制', targetWords, chapterWords, premise: '一个关于旧凿与旧案的故事。', mode: 'auto' })
  const meta = await readBookMeta(dir)
  meta.target_chapters = targetChapters
  meta.target_words = targetWords
  meta.chapter_words = chapterWords
  await writeBookMeta(dir, meta)
  await writeBibleCard(dir, { kind: 'characters', id: 'char.shen', data: { name: '沈砚', importance: 'protagonist', aliases: [] }, body: '\n## 性格\n\n话少。\n' })
  await writeBibleCard(dir, { kind: 'characters', id: 'char.lei', data: { name: '雷监工', importance: 'major', aliases: [] }, body: '\n监工。\n' })
  return { dir, meta }
}
async function writeMain(dir, n, text) {
  const folder = join(dir, 'chapters', `.ch${String(n).padStart(3, '0')}`)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'main.md'), `${String(text).trimEnd()}\n`, 'utf8')
}
async function outlineN(dir, n, extra = {}) {
  await writeChapterOutline(dir, {
    ch: n, title: `旧事${n}`, goal: `查清第${n}件旧事`, opposition: `雷监工拦住第${n}次查证`, turn: `第${n}次发现账本缺页`, cost: `失去第${n}份抄本`,
    seam_open: `第${n}次出发`, seam_close: `第${n}次收束`, uses: ['char.shen', 'char.lei'], plants: [], resolves: [], body: `# 旧事${n}\n`, ...extra,
  })
}

/* 1. 篇幅档位与滚动策略 */
{
  check('短片档位：≤12 章', scaleTier({ target_words: 20000, chapter_words: 2500 }) === 'short' && scaleProfile({ target_words: 20000, chapter_words: 2500 }).rollingArc === false)
  check('中篇档位：13–120 章', scaleTier({ target_words: 150000, chapter_words: 2500 }) === 'novella' && scaleProfile({ target_words: 150000, chapter_words: 2500 }).rollingArc === false)
  const long = scaleProfile({ target_words: 500000, chapter_words: 2500 })
  const epic = scaleProfile({ target_words: 10000000, chapter_words: 2500 })
  check('长篇启用滚动卷弧，窗口 60 章', long.tier === 'long' && long.chapters === 200 && long.rollingArc === true && long.arcWindow === 60, JSON.stringify(long))
  check('千万字巨篇：4000 章、滚动窗口、预算递增', epic.tier === 'epic' && epic.chapters === 4000 && epic.rollingArc === true && epic.context.storySoFar > long.context.storySoFar && scaleLabel({ target_words: 10000000, chapter_words: 2500 }).includes('巨篇'), scaleLabel({ target_words: 10000000, chapter_words: 2500 }))
}

/* 2. 上下文保尾 + Canon/精确块 */
{
  const old = `开头标记-OLD-${'旧'.repeat(900)}`
  const recent = `${'近'.repeat(800)}-最近标记-RECENT`
  const ctx = assembleContext({
    stage: 'plan', profile: 'plan', chapter: 9,
    blocks: [
      { id: 'storySoFar', name: '全书前情', value: `${old}${recent}`, budgetBytes: 900, tail: true },
      { id: 'rolling', name: '滚动摘要', value: `头部标记-HEAD-${'滚'.repeat(400)}-尾部提醒-TAIL`, budgetBytes: 700, tail: true },
    ],
  })
  check('assembleContext 支持 tail：保留尾部、截断头部', ctx.byId.storySoFar.includes('最近标记-RECENT') && !ctx.byId.storySoFar.includes('OLD') && ctx.manifest.blocks.find(b => b.id === 'storySoFar')?.truncated === true, JSON.stringify(ctx.manifest.blocks.map(b => ({ id: b.id, truncated: b.truncated, raw: b.rawBytes, used: b.usedBytes }))))
  check('滚动摘要 tail 保住给下一批的提醒', ctx.byId.rolling.includes('尾部提醒-TAIL') && !ctx.byId.rolling.includes('HEAD'))
}

/* 3. Canon 状态、不变量审计、审校硬升级 */
{
  const books = [
    { id: 'item.zaozi', folder: 'items', data: { name: '旧凿', owner: 'char.lei', state: '由督办处封存' } },
    { id: 'char.shen', folder: 'characters', data: { name: '沈砚', owner: undefined, status: '在世', importance: 'protagonist' } },
    { id: 'char.lei', folder: 'characters', data: { name: '雷监工', status: '在世', importance: 'major' } },
    { id: 'fs.deng-liang', folder: 'foreshadowings', data: { name: 'deng-liang', status: '待埋', plan_resolve_chapter: 72 } },
    { id: 'fs.real', folder: 'foreshadowings', data: { name: '账页缺页', status: '待埋', plan_resolve_chapter: 60 }, body: '## 描述\n\n账页缺页。\n' },
  ]
  const book = { meta: { title: '测试' }, bible: books }
  const facts = [
    { id: 'f73', chapter: 73, card: 'item.zaozi', field: 'owner', from: 'char.shen', to: 'char.lei' },
    { id: 'f78a', chapter: 78, card: 'item.zaozi', field: 'owner', from: 'char.lei', to: 'char.shen' },
    { id: 'f78b', chapter: 78, card: 'item.zaozi', field: 'state', from: '完好', to: '由督办处封存' },
    { id: 'f80', chapter: 80, card: 'item.zaozi', field: 'owner', from: 'char.shen', to: 'char.lei' },
  ]
  const canon = buildCanonState(book, { facts })
  check('canon 快照显示道具持有者与封存状态', canon.items[0].sealed === true && canon.items[0].ownerName === '雷监工' && canon.stubForeshadowings.some(x => x.id === 'fs.deng-liang'), JSON.stringify(canon.items[0]))
  const block = renderCanonBlock(canon)
  check('canon prompt 投影含封存约束与空壳提醒', block.includes('已封存') && block.includes('空壳伏笔卡'), block.slice(0, 500))
  check('plannerCardsText 显示物品持有者与现状', plannerCardsText(books).includes('持有者：雷监工') && plannerCardsText(books).includes('现状：由督办处封存'))
  const findings = auditCanon(book, { facts })
  check('封存后 owner 无解封变更：审计报 block', findings.some(f => f.code === 'SEALED_ITEM_OWNER_CHANGE' && f.severity === 'block' && f.chapter === 80), JSON.stringify(findings))
  check('空壳伏笔被审计发现，正常伏笔不被误伤', findings.some(f => f.code === 'FORESHADOW_PLACEHOLDER' && f.scope === 'fs.deng-liang') && !findings.some(f => f.scope === 'fs.real') && isStubForeshadow(books[3]) && !isStubForeshadow(books[4]))
  const releasedFacts = [...facts.slice(0, 3), { id: 'unseal', chapter: 79, card: 'item.zaozi', field: 'state', from: '由督办处封存', to: '解封发还' }, facts[3]]
  check('有合法解封/发还事件后不再误报', !auditCanon(book, { facts: releasedFacts }).some(f => f.code === 'SEALED_ITEM_OWNER_CHANGE'))
  const report = {
    overall: 'warn', verdicts: { consistency: 'pass', continuity: 'pass' },
    issues: [{ severity: 'warn', where: '旧凿', problem: '同一把凿子先说被督办处起走，后说被他摸回揣着。读者会读出矛盾。', fix: '按状态归还' }],
  }
  const { promoted } = promoteHardReviewIssues(report)
  check('审校把硬连续性写成 warn：确定性升级为 block/blocked/consistency fail', promoted.length === 1 && report.issues[0].severity === 'block' && report.overall === 'blocked' && report.verdicts.consistency === 'fail', JSON.stringify(report))
  check('资源卡状态冲突措辞也升级', isHardContinuityIssue({ where: 'x', problem: '与资源卡状态冲突', fix: '' }) && isHardContinuityIssue({ where: 'x', problem: '与同段后文直接冲突', fix: '' }))
  const ordinary = { overall: 'warn', verdicts: { consistency: 'pass' }, issues: [{ severity: 'warn', where: '结尾', problem: '收束偏快', fix: '补动作' }] }
  promoteHardReviewIssues(ordinary)
  check('普通文风 warn 不升级', ordinary.overall === 'warn' && ordinary.issues[0].severity === 'warn')
}

/* 4. 节拍校验、规划重试、保尾注入与相关章节 */
{
  const dir = (await makeBook('plan-context')).dir
  await writeBibleCard(dir, { kind: 'items', id: 'item.zaozi', data: { name: '旧凿', owner: 'char.lei', state: '由督办处封存' }, body: '旧凿。\n' })
  for (let n = 1; n <= 8; n += 1) {
    await outlineN(dir, n, { title: n === 3 ? '账页缺页' : `旧事${n}`, uses: n === 3 ? ['char.shen', 'item.zaozi'] : ['char.shen', 'char.lei'] })
    if (n <= 3) await writeMain(dir, n, `# 旧事${n}\n\n${'旧'.repeat(50)}沈砚和雷监工在渡口查第${n}件旧事。`)
  }
  const story = `---\ncovered: 8\n---\n# 全书前情\n\n${'早期旧事'.repeat(800)}-STORY-RECENT-MARKER-${'最近前情'.repeat(150)}`
  await writeTextAtomic(join(dir, 'outline', 'story-so-far.md'), story)
  const rolling = stringifyFrontmatter({ covered: 8, batch: 'batch-001' }, `## 剧情进展\n- 远处旧摘要-ROLL-HEAD-${'滚'.repeat(2500)}\n\n## 给下一批写手的提醒\n- HANDOFF-旧凿已交督办处封存，不得无交代取回。`)
  await writeTextAtomic(join(dir, 'outline', 'rolling.md'), rolling)
  await writeTextAtomic(join(dir, 'ledger', 'facts.jsonl'), `${JSON.stringify({ id: 'f78', chapter: 8, card: 'item.zaozi', field: 'state', from: '完好', to: '由督办处封存', undone: false })}\n`)
  const { dir: dir2 } = { dir }
  const bookNow = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
  const validation = validatePlanChapters(bookNow, [
    { n: 9, title: '旧事5', goal: '查清第9件旧事', turn: '发现秘密', cost: '失去抄本' },
    { n: 10, title: '新的一章', goal: '查清第10件旧事', turn: '发现另一个秘密', cost: '失去另一份抄本' },
  ], { range: { from: 9, to: 10 } })
  check('节拍校验拦截重复章名', validation.errors.some(e => e.code === 'PLAN_TITLE_DUPLICATE' && e.n === 9), JSON.stringify(validation.errors))
  const sameContract = validatePlanChapters(bookNow, [
    { n: 9, title: '完全不同名九', goal: '查清第11件旧事', turn: '发现秘密', cost: '失去抄本' },
    { n: 10, title: '完全不同名十', goal: '查清第11件旧事', turn: '发现秘密', cost: '失去抄本' },
  ], { range: { from: 9, to: 10 } })
  check('同批高度重复的契约被拦截', sameContract.errors.some(e => e.code === 'PLAN_CONTRACT_REPEAT'), JSON.stringify(sameContract.errors))
  check('近期契约/完整章纲列表包含旧章', recentBeatContext(bookNow, { from: 9, to: 10, limit: 8 }).includes('旧事5') && recentOutlineContext(bookNow, { from: 9, to: 10, limit: 4 }).includes('##'), recentBeatContext(bookNow, { from: 9, to: 10 }))
  check('plannerUser 接收 handoff/canon/related/beats', (() => {
    const text = plannerUser({ book: bookNow, master: '总纲', rolling: null, bible: bookNow.bible, from: 9, to: 10, handoff: 'HANDOFF-X', canonText: 'CANON-X', recentOutlines: 'RECENT-OUTLINE-X', beatsText: 'BEATS-X', relatedChapters: 'RELATED-X' })
    return ['HANDOFF-X', 'CANON-X', 'RECENT-OUTLINE-X', 'BEATS-X', 'RELATED-X'].every(mark => text.includes(mark))
  })())
  const related = retrieveRelatedChapters(bookNow, { chapter: 9, outline: { uses: ['item.zaozi', 'char.shen'], summary: '渡口缺页旧凿' }, limit: 3 })
  check('结构化检索命中旧章（同实体优先）', related.items.length > 0 && related.items.some(item => item.n === 3), JSON.stringify(related.items))

  const fake = makeFake({
    completeJson: (params, state) => {
      if (state.jsonCalls.filter(c => c.label === 'plan').length === 1) {
        return [
          { n: 9, title: '账页缺页', goal: '查清第9件旧事', turn: '发现秘密', cost: '失去一份抄本', uses: ['char.shen'], plants: [], resolves: [], beats: [] },
          { n: 10, title: '新章十', goal: '查清第10件旧事', turn: '发现另一秘密', cost: '失去另一抄本', uses: ['char.shen'], plants: [], resolves: [], beats: [] },
        ]
      }
      return [
        { n: 9, title: '第九夜新线索', goal: '查清第9件旧事', turn: '发现秘密', cost: '失去一份抄本', uses: ['char.shen'], plants: [], resolves: [], beats: ['发现', '代价'] },
        { n: 10, title: '第十夜换筹码', goal: '查清第10件旧事', turn: '发现另一秘密', cost: '失去另一抄本', uses: ['char.shen'], plants: [], resolves: [], beats: ['发现', '代价'] },
      ]
    },
  })
  const forge = forgeOf(fake.llm)
  const plan = await forge.planChapters(dir, { from: 9, to: 10 })
  const planCalls = fake.state.jsonCalls.filter(c => c.label === 'plan')
  const planPrompt = planCalls.at(-1)?.user ?? ''
  const receipt = JSON.parse(await readFile(join(dir, 'ledger', 'context', 'latest-ch009-plan.json'), 'utf8'))
  const blockOf = id => receipt.blocks.find(b => b.id === id)
  check('章纲遇到重复标题会自动带反馈重试一次并成功', planCalls.length === 2 && plan.chapters.map(c => c.title).join(',') === '第九夜新线索,第十夜换筹码', String(planCalls.length))
  check('真实规划 prompt 包含最近前情尾部、handoff、正史状态、最近章纲、相关章节与节拍',
    planPrompt.includes('STORY-RECENT-MARKER') && planPrompt.includes('最近前情') && planPrompt.includes('HANDOFF-旧凿已交督办处封存') && planPrompt.includes('由督办处封存') && planPrompt.includes('已经被用过的章纲节拍') && planPrompt.includes('最近几章完整章纲') && planPrompt.includes('相关的历史章节'),
    JSON.stringify({ story: planPrompt.includes('STORY-RECENT-MARKER'), recent: planPrompt.includes('最近前情'), handoff: planPrompt.includes('HANDOFF-旧凿已交督办处封存'), canon: planPrompt.includes('由督办处封存'), beats: planPrompt.includes('已经被用过的章纲节拍'), outlines: planPrompt.includes('最近几章完整章纲'), related: planPrompt.includes('相关的历史章节'), tail: planPrompt.slice(-500) }))
  check('manifest 标明 storySoFar/rolling 保尾截断且实际发的是尾部', blockOf('storySoFar')?.truncated === true && blockOf('rolling')?.truncated === true && blockOf('handoff')?.usedBytes > 0 && blockOf('canonState')?.usedBytes > 0 && receipt.pinnedViolations?.length === 0, JSON.stringify(receipt.blocks?.map(b => ({ id: b.id, truncated: b.truncated, raw: b.rawBytes, used: b.usedBytes }))))
  check('beats.json 记录新章契约', (await readBeatLedger(dir)).chapters['9']?.title === '第九夜新线索' && (await readBeatLedger(dir)).chapters['10']?.title === '第十夜换筹码')
}

/* 5. 空壳伏笔在规划中拒绝建卡（重试后仍无效则丢弃） */
{
  const dir = (await makeBook('stub-plant', { targetWords: 30000, targetChapters: 12 })).dir
  await outlineN(dir, 1, { title: '起始章' })
  const fake = makeFake({
    completeJson: () => [
      { n: 2, title: '有草稿伏笔的一章', goal: '查清第二件事', turn: '发现第二件线索', cost: '丢掉第二份抄本', uses: ['char.shen'], plants: ['fs.deng-liang'], resolves: [], beats: [], new: [] },
    ],
  })
  const forge = forgeOf(fake.llm)
  const result = await forge.planChapters(dir, { from: 2, to: 2 })
  const bible = (await collectBook(dir, { includeBibleBody: false })).bible
  check('未知空壳伏笔重试后仍无描述：从章纲丢弃且不建空壳卡', result.chapters.length === 1 && !bible.some(card => card.id === 'fs.deng-liang'), JSON.stringify({ bible: bible.map(c => c.id), result }))
}

/* 6. 滚动卷弧：先展开窗口，再按需追加、不重不漏 */
{
  const dir = (await makeBook('rolling-arc', { targetWords: 320000, targetChapters: 128 })).dir
  const fake = makeFake({
    completeJson: () => ({
      segments: [
        { name: '新窗一段', from: 1, to: 12, state: '处境一变', must: ['事件甲', '事件乙'], resolves: [] },
        { name: '新窗二段', from: 13, to: 30, state: '处境二变', must: ['事件丙'], resolves: [] },
      ],
    }),
  })
  const forge = forgeOf(fake.llm)
  const initial = await forge.writeArc(dir)
  check('大型书初次章位表只展开一个窗口（1–60）而非写死 128 章', initial.rolling === true && initial.horizon === 60 && initial.segments.length === 2 && initial.segments[0].from === 1 && initial.segments.at(-1).to === 60, JSON.stringify(initial.segments))
  const initialBook = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
  const compass = renderCompass(initialBook, 60)
  check('滚动窗口末段不会被当成全书终局提示', compass.includes('这不是全书终局') && !compass.includes('全书进入最后一段'), compass)
  const extended = await forge.ensureArcHorizon(dir, { to: 125 })
  const arc = await readArc(dir)
  const segs = arc.segments
  let contiguous = segs.length > 0 && segs[0].from === 1
  for (let i = 1; i < segs.length; i += 1) if (segs[i].from !== segs[i - 1].to + 1) contiguous = false
  check('ensureArcHorizon 自动追加到足以覆盖目标章且连续不重叠', extended.extended !== false && segs.at(-1).to >= 125 && segs.at(-1).to === 128 && contiguous && segs.every((s, i) => s.index === i + 1), JSON.stringify(segs))
  check('窗口追加次数与分段数合理（60+60+8）', segs.length >= 3 && fake.state.jsonCalls.filter(c => c.label === 'arc-window').length === 3, JSON.stringify(fake.state.jsonCalls.map(c => c.label)))
  const normalized = normalizeWindowSegments([{ name: '甲', from: 1, to: 1, must: ['A'] }], 61, 90, 4)
  check('窗口分段整理只覆盖窗口范围、段号接续', normalized.length === 1 && normalized[0].from === 61 && normalized[0].to === 90 && normalized[0].index === 4)
}

/* 7. 版本正文按需加载：非当前章不再读入全部历史版本正文，但仍保留“最新草稿”的兜底正文 */
{
  const dir = join(base, 'light')
  await mkdir(join(dir, 'chapters', '.ch001'), { recursive: true })
  await mkdir(join(dir, 'chapters', '.ch002'), { recursive: true })
  await writeFile(join(dir, 'chapters', '.ch001', 'v1-writer-a.md'), '# 一\n\n第一章版本正文。\n', 'utf8')
  await writeFile(join(dir, 'chapters', '.ch001', 'v2-fix.md'), '# 一\n\n第一章返修正文。\n', 'utf8')
  await writeFile(join(dir, 'chapters', '.ch002', 'v1-writer-a.md'), '# 二\n\n第二章版本正文。\n', 'utf8')
  await writeFile(join(dir, 'chapters', '.ch002', 'v2-fix.md'), '# 二\n\n第二章返修正文。\n', 'utf8')
  const loaded = await readChapterSet(dir, 1, { chapterTextFor: 1, lightVersions: true })
  const other = await readChapterSet(dir, 2, { chapterTextFor: 1, lightVersions: true })
  check('chapterTextFor 加载目标章全部历史版本正文；其他草稿章只保留最新一版正文', loaded.versions.every(v => typeof v.text === 'string') && other.versions.length === 2 && other.versions[0].text === undefined && typeof other.versions[1].text === 'string' && other.versions[1].text.includes('返修正文'))
  const book = await collectBook(dir, { lightVersions: true, chapterTextFor: 1 })
  check('collectBook(lightVersions, chapterTextFor) 目标章全版本有正文、他章只有最新草稿正文', book.chapters.find(c => c.n === 1).versions[1].text.includes('返修') && book.chapters.find(c => c.n === 2).versions[0].text === undefined && book.chapters.find(c => c.n === 2).versions[1].text.includes('返修'))
  await writeFile(join(dir, 'chapters', '.ch002', 'main.md'), '# 二\n\n第二章已定稿正文。\n', 'utf8')
  const finalized = await readChapterSet(dir, 2, { chapterTextFor: 1, lightVersions: true })
  check('已定稿的非目标章直接用 mainText，不再读取任何历史版本正文', finalized.versions.every(v => v.text === undefined) && finalized.mainText.includes('已定稿正文'))
}

/* 8. 正史审计接入体检（healthReport canon） */
{
  const dir = (await makeBook('health-canon', { targetWords: 30000, targetChapters: 12 })).dir
  await writeBibleCard(dir, { kind: 'items', id: 'item.zaozi', data: { name: '旧凿', owner: 'char.lei', state: '由督办处封存' }, body: '旧凿。\n' })
  const facts = [
    { id: 'f1', chapter: 2, card: 'item.zaozi', field: 'owner', from: 'char.shen', to: 'char.lei' },
    { id: 'f2', chapter: 3, card: 'item.zaozi', field: 'state', from: '完好', to: '由督办处封存' },
    { id: 'f3', chapter: 4, card: 'item.zaozi', field: 'owner', from: 'char.lei', to: 'char.shen' },
  ]
  await writeTextAtomic(join(dir, 'ledger', 'facts.jsonl'), `${facts.map(f => JSON.stringify(f)).join('\n')}\n`)
  const { llm } = makeFake()
  const forge = forgeOf(llm)
  const health = await forge.health(dir)
  check('体检接入 canon 审计：封存后无交接取回成为 block，不再只报 warn', health.ok === false && health.findings.some(f => f.code === 'SEALED_ITEM_OWNER_CHANGE' && f.severity === 'block'), JSON.stringify(health.findings.filter(f => f.severity === 'block')))
}

/* 9. 审校输出把硬连续性写成 warn → 自动升格并拦住定稿 */
{
  const dir = (await makeBook('review-promote', { targetWords: 30000, targetChapters: 12 })).dir
  await outlineN(dir, 1, { title: '封存', plants: [] })
  await mkdir(join(dir, 'chapters', '.ch001'), { recursive: true })
  await writeFile(join(dir, 'chapters', '.ch001', 'v1-writer-a.md'), '# 封存\n\n雨落在督办处的台阶上，沈砚看见旧凿被放进封条箱，雷监工把印章压下。\n', 'utf8')
  const fake = makeFake({
    completeJson: () => ({
      overall: 'warn',
      verdicts: { consistency: 'warn', seam: 'pass', prose: 'pass', pace: 'pass', continuity: 'pass' },
      issues: [{ severity: 'warn', where: '旧凿', problem: '旧凿与资源卡状态冲突：已经由督办处封存，主角却又把它揣进怀里，没有交代解封。', fix: '补合法取回或改回封存状态' }],
      highlights: [],
    }),
  })
  const forge = forgeOf(fake.llm, { factsWriteback: false, characterMinds: false, characterPerformance: false })
  const reviewed = await forge.reviewChapter(dir, 1)
  const latest = JSON.parse(await readTextOr(join(dir, 'ledger', 'review-ch001.latest.json'), '{}'))
  const guard = await forge.finalizeChapter(dir, 1, { dryRun: true })
  const reviewCall = fake.state.jsonCalls.find(c => c.label === 'review-ch001')
  check('审校实际提示词包含正史状态投影', String(reviewCall?.user ?? '').includes('当前正史状态') && String(reviewCall?.user ?? '').includes('由卡片与 facts 派生'), String(reviewCall?.user ?? '').slice(0, 1200))
  check('审校硬连续性 warn 自动升格为 blocked 并写入报告', latest.overall === 'blocked' && latest.issues?.[0]?.severity === 'block' && latest.guard_promotions?.length === 1, JSON.stringify(latest))
  check('升格后的报告拦住定稿（dryRun 不通过）', guard.ok === false && guard.reasons?.some(reason => String(reason).includes('审校')), JSON.stringify(guard))
}

/* 10. 卷级摘要：长篇每约 50 章沉淀一次，已覆盖不重复生成 */
{
  const dir = (await makeBook('volume-summary', { targetWords: 320000, targetChapters: 128 })).dir
  await writeTextAtomic(join(dir, 'outline', 'story-so-far.md'), `# 全书前情\n\n- 主角保住了旧凿，也失去了渡口的通行权。${'旧事'.repeat(200)}\n`)
  const fake = makeFake({ complete: () => ({ text: '卷级摘要：主角在渡口失去了通行权，旧凿仍由督办处封存；账页缺页这条伏笔尚未回收，后续不得让主角无交接取回旧凿。'.repeat(2) }) })
  const forge = forgeOf(fake.llm)
  const first = await forge.writeRollingVolume(dir, { from: 1, to: 50 })
  const saved = await readTextOr(join(dir, 'outline', 'rolling-volume.md'), '')
  const skipped = await forge.writeRollingVolume(dir, { from: 1, to: 50 })
  await writeTextAtomic(join(dir, 'outline', 'story-so-far.md'), `# 全书前情\n\n- 重定稿后：旧凿已解封发还陆观潮，前面的通行权结论已变。\n`)
  const recomputed = await forge.writeRollingVolume(dir, { from: 1, to: 50 })
  const next = await forge.writeRollingVolume(dir, { from: 51, to: 60 })
  check('卷级摘要落盘并标记 covered=50，覆盖后不重复生成', first.updated === true && first.covered === 50 && saved.includes('covered: 50') && saved.includes('旧凿仍由督办处封存') && skipped.skipped === true, saved.slice(0, 400))
  check('依据变化后即使 covered 未变也重建卷摘要（重定稿/批准事实）', recomputed.updated === true && recomputed.covered === 50 && (await readTextOr(join(dir, 'outline', 'rolling-volume.md'), '')).includes('basis:'), JSON.stringify(recomputed))
  check('后续窗口推进卷级摘要 covered', next.updated === true && next.covered === 60 && fake.state.completeCalls.length === 3)
}

/* 11. 正史审计时序边界：同章解封、首次 owner 事实、重定稿追加乱序、否定词 */
{
  const book = {
    meta: { title: '审计边界' },
    bible: [
      { id: 'item.key', folder: 'items', data: { name: '钥匙', owner: 'char.shen', state: '解封发还' } },
      { id: 'char.shen', folder: 'characters', data: { name: '沈砚' } },
      { id: 'char.lei', folder: 'characters', data: { name: '雷监工' } },
    ],
  }
  const seal = { id: 'seal', chapter: 2, card: 'item.key', field: 'state', from: '完好', to: '由督办处封存' }
  const release = { id: 'release', chapter: 4, card: 'item.key', field: 'state', from: '封存', to: '解封发还' }
  const ownIn = { id: 'own-in', chapter: 2, card: 'item.key', field: 'owner', from: 'char.shen', to: 'char.lei' }
  const ownOut = { id: 'own-out', chapter: 4, card: 'item.key', field: 'owner', from: 'char.lei', to: 'char.shen' }
  check('同章先记 owner 后记解封（实际 collectChanges 顺序）不误报', !auditCanon(book, { facts: [ownIn, seal, ownOut, release] }).some(f => f.code === 'SEALED_ITEM_OWNER_CHANGE'))
  check('封存后首次出现 owner 事实（无更早 owner 日志）仍用 from 捕获变更', auditCanon(book, { facts: [seal, { id: 'own-late', chapter: 5, card: 'item.key', field: 'owner', from: 'char.lei', to: 'char.shen' }] }).some(f => f.code === 'SEALED_ITEM_OWNER_CHANGE' && f.chapter === 5))
  const reFinalizedOrder = [ownOut, seal, ownIn]
  const reFindings = auditCanon(book, { facts: reFinalizedOrder })
  check('facts 文件乱序（重定稿旧章追加在末尾）仍按章号回放并捕获 ch4 违规', reFindings.some(f => f.code === 'SEALED_ITEM_OWNER_CHANGE' && f.chapter === 4) && !reFindings.some(f => f.code === 'SEALED_ITEM_OWNER_CHANGE' && f.chapter === 2), JSON.stringify(reFindings))
  check('“尚未解封/不得取回/未取回”不是释放事件，封条仍视为封存', isReleasedState('封条尚未解封') === false && isReleasedState('不得取回，仍由督办处封存') === false && isSealedState('封条尚未解封') === true)
  check('真正的解封发还仍识别为释放', isReleasedState('解封发还本人') === true && isSealedState('解封发还本人') === false)
  check('仅提到封条日期/封条一角/封条旁画圈不是封存', !isSealedState('末页描了封条日期并添“差三日”，夹缝另夹封条一角') && !isSealedState('封条与结案日期间画圈点三笔，封皮划十字') && !isSealedState('封存日期记录在案，尚未封存'))
  check('状态先后语义：解封后又封存=封存；发还封存物=释放', isSealedState('解封后再次由督办处封存') === true && isReleasedState('解封后再次由督办处封存') === false && isReleasedState('发还封存物') === true && isSealedState('发还封存物') === false)
}

/* 12. 空壳伏笔：合法英文 slug 名但正文有描述不应被误伤；旧空壳仍命中 */
{
  const dir = (await makeBook('canon-body', { targetWords: 30000, targetChapters: 12 })).dir
  await writeBibleCard(dir, { kind: 'foreshadowings', id: 'fs.clock-07', data: { name: 'clock-07', status: '待埋', plan_resolve_chapter: 50 }, body: '\n## 描述\n\n一只走慢七分钟的怀表，传承线。\n' })
  await writeBibleCard(dir, { kind: 'foreshadowings', id: 'fs.deng-liang', data: { name: 'deng-liang', status: '待埋', plan_resolve_chapter: 40 }, body: '' })
  const plain = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
  const hydrated = await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
  const hydratedBible = await readBible(dir, { includeBody: false, includeBodyFolders: ['foreshadowings'] })
  check('未加载正文时不能凭 slug 名误伤合法伏笔（但 includeBodyFolders 读取正文后保留）', hydratedBible.find(c => c.id === 'fs.clock-07')?.body.includes('怀表') && hydratedBible.find(c => c.id === 'fs.deng-liang')?.body === '' && plain.bible.find(c => c.id === 'fs.clock-07')?.body === '')
  check('显式加载伏笔正文后：合法英文名伏笔不是空壳，真空白草稿卡仍是', !isStubForeshadow(hydrated.bible.find(c => c.id === 'fs.clock-07')) && isStubForeshadow(hydrated.bible.find(c => c.id === 'fs.deng-liang')) && !auditCanon(hydrated, { facts: [] }).some(f => f.code === 'FORESHADOW_PLACEHOLDER' && f.scope === 'fs.clock-07') && auditCanon(hydrated, { facts: [] }).some(f => f.code === 'FORESHADOW_PLACEHOLDER' && f.scope === 'fs.deng-liang'))
}

/* 13. 旧格式无契约相同梗概不误拦；最近章纲按预算保留最新章；manifest 保留 pinned canon/handoff */
{
  const legacy = validatePlanChapters({ chapters: [], batches: [] }, [
    { n: 1, title: '一', summary: '这是一个很长的通用章节概览，没有任何目标转折代价。' },
    { n: 2, title: '二', summary: '这是一个很长的通用章节概览，没有任何目标转折代价。' },
  ], { range: { from: 1, to: 2 } })
  check('旧格式没有 goal/turn/cost：相同通用 summary 不触犯契约去重', legacy.errors.length === 0, JSON.stringify(legacy))
  const mk = (n, extra = '') => ({ n, outline: { n, title: `第${n}夜的旧事`, summary: `第${n}章梗概`, goal: `目标${n}${extra}`, turn: `转折${n}`, cost: `代价${n}` } })
  const outlineBook = { chapters: [mk(1), mk(2), mk(3), mk(4, '很长的内容'.repeat(40))] }
  const recent = recentOutlineContext(outlineBook, { limit: 4, budgetBytes: 700 })
  check('近期章纲预算装箱：保留最新章、先丢最旧章', recent.includes('第4夜的旧事') && !recent.includes('第1夜的旧事'), recent.slice(0, 500))
  const supersize = '## 当前正史状态\n' + '物品封存记录'.repeat(400)
  const pack = manifestFromPack({
    stage: 'write', profile: 'write', chapter: 1, book: 'x',
    blocks: [
      { name: '当前正史状态（由卡片与事实生成的唯一状态投影）', value: supersize, rawBytes: Buffer.byteLength(supersize), budgetBytes: 100, truncated: false, overBudget: true },
      { name: '上一批交接与不可逆事项', value: '交'.repeat(200), rawBytes: 600, budgetBytes: 100, truncated: false, overBudget: false },
    ],
    sourceVersions: {},
  })
  const canonOut = pack.blocks.find(b => b.id === 'canonState')
  const handoffOut = pack.blocks.find(b => b.id === 'handoff')
  check('manifestFromPack 认识新 canon/handoff 块：canon 标 pinned、内容不被二次截断、越界显式记录', canonOut?.pinned === true && canonOut.usedBytes >= Buffer.byteLength(supersize) && canonOut.truncated === false && canonOut.overBudget === true && pack.manifest.pinnedViolations.includes('canonState') && handoffOut?.pinned === true && handoffOut.usedBytes === Buffer.byteLength('交'.repeat(200)), JSON.stringify(pack.blocks))
}

/* 14. 滚动卷弧经 saveArcText 手改/重排保留窗口与全部段，不被 normalizeSegments 拉满/截断 */
{
  const dir = (await makeBook('save-arc-rolling', { targetWords: 320000, targetChapters: 128 })).dir
  const fake = makeFake({ completeJson: () => { throw new Error('should not call llm') } })
  const forge = forgeOf(fake.llm)
  const segs = Array.from({ length: 15 }, (_, i) => ({ name: `段${i + 1}`, from: 1 + i * 4, to: 4 + i * 4, state: '处境', must: [], resolves: [] }))
  const saved = await forge.saveArcText(dir, renderArc(segs, { chapters: 128 }))
  const arc = await readArc(dir)
  check('saveArcText 对滚动书保留 partial 覆盖与超过12段的历史窗口', saved.segments.length === 15 && saved.segments.at(-1).to === 60 && arc.segments.length === 15 && arc.segments.at(-1).to === 60 && arc.segments[0].from === 1, JSON.stringify({ saved: saved.segments.length, last: saved.segments.at(-1)?.to, arc: arc?.segments?.length }))
}

/* 15. 滚动章位表遇到预算耗尽必须上抛，不能静默用兜底段继续跑 */
{
  const dir = (await makeBook('arc-budget', { targetWords: 320000, targetChapters: 128 })).dir
  const fake = makeFake({ completeJson: () => { const error = new Error('模型调用预算已到上限'); error.code = 'BUDGET_EXCEEDED'; throw error } })
  const forge = forgeOf(fake.llm)
  let caught = null
  try { await forge.writeArc(dir) } catch (error) { caught = error }
  check('滚动卷弧 LLM 预算耗尽会抛出 BUDGET_EXCEEDED 而非兜底写盘', caught?.code === 'BUDGET_EXCEEDED' && !(await readArc(dir)))
}

/* 16. scale 与 targetChapters 同口径（缺失 target_words 不误判中篇/滚动书） */
{
  const p = scaleProfile({})
  check('缺失 target_words 的极简书：targetChapters 与 scaleChapters 都是 3，档位为 short', p.chapters === 3 && p.tier === 'short' && p.rollingArc === false && p.targetWords === 0, JSON.stringify({ chapters: p.chapters, tier: p.tier, targetWords: p.targetWords }))
  check('巨篇卷级摘要预算随档位增长', scaleProfile({ target_words: 320000, chapter_words: 2500 }).context.rollingVolume === 3600 && scaleProfile({ target_words: 10000000, chapter_words: 2500 }).context.rollingVolume === 4200)
}

/* 17. 审校硬升级反误伤；卷摘要/正史 as-of；伏笔“待回收”不被当已回收 */
{
  const issue = (problem, extra = {}) => ({ severity: 'warn', where: '', problem, fix: '', ...extra })
  const soft1 = { severity: 'warn', where: '节奏', problem: '节奏略拖沓', fix: '避免与前文矛盾' }
  const soft2 = issue('没有与资源卡状态冲突')
  const soft3 = issue('主角对恩人的态度前后矛盾，缺少心理转变铺垫', { category: 'prose', fix: '补一段心理过渡' })
  const hard = issue('旧凿与资源卡状态冲突：第78章已由督办处封存，第80章却又被揣回怀里')
  check('硬连续性升级不扫描 fix；否定句与人物态度“前后矛盾”不升格', !isHardContinuityIssue(issue('节奏略拖沓', { fix: '避免与前文矛盾' })) && !isHardContinuityIssue(soft2) && !isHardContinuityIssue(soft3) && isHardContinuityIssue(hard))
  const r1 = { overall: 'warn', verdicts: { consistency: 'pass' }, issues: [soft1, soft2, soft3] }
  promoteHardReviewIssues(r1)
  check('三条普通 warn 全保留 warn，overall 不变 blocked', r1.issues.every(i => i.severity === 'warn') && r1.overall === 'warn' && r1.verdicts.consistency === 'pass', JSON.stringify(r1))
  const cbook = { meta: { title: '时序' }, bible: [
    { id: 'char.a', folder: 'characters', data: { name: '甲', status: '已故', location: 'loc.b', importance: 'protagonist' } },
    { id: 'item.x', folder: 'items', data: { name: '旧凿', owner: 'char.b', state: '由督办处封存' } },
    { id: 'char.b', folder: 'characters', data: { name: '乙' } },
    { id: 'fs.a', folder: 'foreshadowings', data: { name: '血书', status: '待回收', plant_chapter: 1, plan_resolve_chapter: 10 } },
    { id: 'fs.f', folder: 'foreshadowings', data: { name: '未来伏笔', status: 'resolved', plant_chapter: 1, resolve_chapter_actual: 30, resolve_previous_status: '待回收', plan_resolve_chapter: 30 }, body: '有正文的伏笔' },
  ] }
  const cf = [
    { id: 'f1', chapter: 30, card: 'char.a', field: 'status', from: '在世', to: '已故' },
    { id: 'f2', chapter: 28, card: 'item.x', field: 'state', from: '完好', to: '由督办处封存' },
    { id: 'f3', chapter: 28, card: 'item.x', field: 'owner', from: 'char.a', to: 'char.b' },
    { id: 'f4', chapter: 30, card: 'char.a', field: 'location', from: 'loc.a', to: 'loc.b' },
  ]
  const asOf27 = buildCanonState(cbook, { facts: cf, throughChapter: 27 })
  const asOf30 = buildCanonState(cbook, { facts: cf, throughChapter: 30 })
  check('旧章正史 as-of：ch27 时人物仍在世/在旧地、旧凿完好且在旧主手里；ch30 才死亡/封存', asOf27.characters.find(c => c.id === 'char.a').status === '在世' && asOf27.characters.find(c => c.id === 'char.a').location === 'loc.a' && asOf27.items.find(i => i.id === 'item.x').sealed === false && asOf27.items.find(i => i.id === 'item.x').owner === 'char.a' && asOf30.characters.find(c => c.id === 'char.a').status === '已故' && asOf30.items.find(i => i.id === 'item.x').sealed === true && asOf30.items.find(i => i.id === 'item.x').owner === 'char.b', JSON.stringify({ a: asOf27.characters[0], i: asOf27.items[0] }))
  check('“待回收/未回收/回收中”不再被当已回收；未来的自动 resolved 在旧章 as-of 恢复为待回收', isForeshadowResolved('待回收') === false && isForeshadowResolved('未回收') === false && isForeshadowResolved('回收中') === false && isForeshadowResolved('resolved') === true && asOf27.activeForeshadowings.some(f => f.id === 'fs.a') && asOf27.activeForeshadowings.some(f => f.id === 'fs.f') && asOf30.foreshadowings.find(f => f.id === 'fs.f').resolved === true, JSON.stringify(asOf27.activeForeshadowings))
  const manyItems = Array.from({ length: 30 }, (_, i) => ({ id: `item.a${String(i).padStart(2, '0')}`, name: `普通物${i}`, sealed: false, chapter: i }))
  manyItems.push({ id: 'item.zz', name: '关键封存物', sealed: true, chapter: 1, ownerName: '监理' })
  const projected = renderCanonBlock({ items: manyItems, characters: [], activeForeshadowings: [] }, { maxItems: 4 })
  check('canon 投影优先保留已封存物品而非字典序前N，未展开封存项有提示', projected.includes('item.zz') && projected.includes('已封存/被收缴'), projected)
}

/* 18. 反向重规划取邻近章；applyFactChanges 不让旧章覆盖后章已占字段；description 也建卡 */
{
  const chapters = Array.from({ length: 100 }, (_, i) => ({ n: i + 1, outline: { n: i + 1, title: i + 1 === 45 ? '独特标题45' : `章${i + 1}`, goal: `目标${i + 1}`, opposition: `阻${i + 1}`, turn: `转${i + 1}`, cost: `价${i + 1}`, summary: `概${i + 1}`, uses: [] } }))
  const bigOutlineBook = { chapters, batches: [] }
  const v = validatePlanChapters(bigOutlineBook, [{ n: 50, title: '独特标题45', goal: '新目标甲', opposition: '新阻甲', turn: '新转甲', cost: '新价甲' }, { n: 51, title: '另一个新章', goal: '新目标乙', opposition: '新阻乙', turn: '新转乙', cost: '新价乙' }], { range: { from: 50, to: 51 } })
  check('重规划中段仍校验全部已有章名（能抓到45章的重复标题）', v.errors.some(e => e.code === 'PLAN_TITLE_DUPLICATE' && e.against === 45), JSON.stringify(v.errors))
  const near = recentOutlineContext(bigOutlineBook, { from: 50, to: 51, limit: 2 })
  const nearBeat = recentBeatContext(bigOutlineBook, { from: 50, to: 51, limit: 2 })
  check('反向重规划的最近章纲/节拍取紧邻前章（48/49），而不是远处未来98/100', near.includes('ch049') && near.includes('ch048') && !near.includes('ch100') && nearBeat.includes('ch049') && !nearBeat.includes('ch100'), near.slice(0, 320))
  const dir = (await makeBook('fact-later', { targetWords: 30000, targetChapters: 12 })).dir
  await writeBibleCard(dir, { kind: 'characters', id: 'char.shen', data: { name: '沈砚', status: '已故' }, body: '已故。\n' })
  await writeTextAtomic(join(dir, 'ledger', 'facts.jsonl'), `${JSON.stringify({ id: 'later1', chapter: 5, card: 'char.shen', field: 'status', from: '在世', to: '已故' })}\n`)
  const { llm } = makeFake()
  const forge = forgeOf(llm)
  const applied = await forge.applyFactChanges(dir, [{ card: 'char.shen', field: 'status', to: '在世', evidence: '旧章重定稿' }], { chapter: 2, source: 'auto' })
  const cardAfter = (await readBible(dir, { includeBody: false })).find(c => c.id === 'char.shen')
  const factsAfter = await readFacts(dir)
  check('旧章重提取同字段不覆盖后章状态、不追加污染事实', Array.isArray(applied) && applied.length === 0 && cardAfter?.data?.status === '已故' && factsAfter.length === 1, JSON.stringify({ applied, status: cardAfter?.data?.status, n: factsAfter.length }))
  const hdir = (await makeBook('hint-desc', { targetWords: 30000, targetChapters: 12 })).dir
  await outlineN(hdir, 1, { title: '先导章' })
  const hfake = makeFake({ completeJson: () => [{ n: 2, title: '血书出现', goal: '查清血书来历', opposition: '守夜人拦门', turn: '血书背面露出日期', cost: '丢掉半张抄本', uses: ['char.shen'], plants: ['fs.xueshu'], resolves: [], beats: [], new: [{ id: 'fs.xueshu', name: '带血的书页', description: '半张血书，背面有日期' }] }] })
  const hforge = forgeOf(hfake.llm)
  const hplan = await hforge.planChapters(hdir, { from: 2, to: 2 })
  const hb = await collectBook(hdir, { includeBibleBody: true, lightVersions: true })
  const newCard = hb.bible.find(c => c.id === 'fs.xueshu')
  check('新伏笔用 description 字段也能真正落卡（不是只通过校验后被丢弃）', hplan.chapters.length === 1 && Boolean(newCard) && newCard.data?.name === '带血的书页' && JSON.stringify(newCard).includes('半张血书'), JSON.stringify(newCard)?.slice(0, 300))
}

/* 19. 写前背包：storySoFar 完整入 block 如实标记截断；上一章锚点不取本章/未来章；检索不被一个泛词骗中 */
{
  const chapter = (n, text, title) => ({ n, title, outline: { title, summary: '', goal: '', opposition: '', turn: '', cost: '', seam_open: 'a', seam_close: 'b', uses: [], plants: [], resolves: [] }, hasMain: false, mainText: null, versions: [{ version: 1, text }] })
  const rawStory = `${'很早以前的前情。'.repeat(300)}-STORY-TAIL`
  const sbook = {
    meta: { title: '锚点', genre: '悬疑', style: '冷峻', target_words: 3000, chapter_words: 1000, target_chapters: 3 }, idea: { data: {} },
    bible: [], batches: [], arc: null, rolling: null, rollingVolume: null, storySoFar: rawStory,
    chapters: [chapter(1, '# 第一章旧稿\n\n上一章结尾独特原文。', '第一章'), chapter(2, '# 第二章旧稿\n\n本章自己的开头不应被当上一章。', '第二章')],
  }
  const pack = buildContextPack(sbook, 2)
  const storyBlock = pack.blocks.find(b => b.name.startsWith('全书前情'))
  const styleBlock = pack.blocks.find(b => b.name === '文风基准')
  const prevBlock = pack.blocks.find(b => b.name.startsWith('上一章（ch001）结尾原文'))
  check('buildContextPack 传完整 storySoFar 给 block：rawBytes 为原文大小、如实 truncated、尾部保留', storyBlock?.truncated === true && storyBlock.rawBytes === Buffer.byteLength(rawStory) && storyBlock.value.includes('-STORY-TAIL') && storyBlock.value.includes('已截断较早部分'), JSON.stringify({ t: storyBlock?.truncated, raw: storyBlock?.rawBytes, len: Buffer.byteLength(rawStory), v: storyBlock?.value?.slice(0, 80) }))
  check('写/审/返修的上一章结尾与文风锚点只取当前章之前，不取本章/未来章', prevBlock?.value.includes('上一章结尾独特原文') && styleBlock?.value.includes('# 第一章旧稿') && !styleBlock?.value.includes('# 第二章旧稿'), JSON.stringify({ prev: prevBlock?.value?.slice(0, 80), style: styleBlock?.value?.slice(0, 140) }))
  const genericBook = {
    meta: { title: '泛词' }, bible: [],
    chapters: [
      { n: 1, hasMain: false, versions: [], outline: { n: 1, title: '自己离开', summary: '自己决定离开', uses: [] } },
      { n: 2, hasMain: false, versions: [], outline: { n: 2, title: '他自己发现线索', summary: '他自己发现线索', uses: [] } },
    ],
  }
  const generic = retrieveRelatedChapters(genericBook, { chapter: 2, outline: genericBook.chapters[1].outline, limit: 3 })
  check('相关章检索：只共享一个泛词 bigram + 近邻分不再入选', generic.items.length === 0, JSON.stringify(generic.items))
  const nf = normalizeSegments([{ from: -1e308, to: 1e308 }, { from: 1, to: 2 }, { from: 3, to: 4 }], 100)
  check('normalizeSegments 对异常巨大权重做有限值封顶，边界无 NaN 且覆盖 1–100', nf.every(seg => Number.isFinite(seg.from) && Number.isFinite(seg.to) && seg.from <= seg.to) && nf[0].from === 1 && nf.at(-1).to === 100, JSON.stringify(nf))
}

/* 20. 滚动卷弧入口统一：planChapters 自己会展开到规划范围；已展开/已写后拒绝从头重写；普通模型失败不推进覆盖；目标缩小后有界终局 */
{
  const dir = (await makeBook('plan-rolling', { targetWords: 320000, targetChapters: 128 })).dir
  const fake = makeFake({
    completeJson: (params, state) => {
      const label = String(params.label ?? '')
      if (label === 'arc-window') return { segments: [
        { name: '一段', from: 1, to: 15, state: '处境一', must: ['甲'], resolves: [] },
        { name: '二段', from: 16, to: 30, state: '处境二', must: ['乙'], resolves: [] },
      ] }
      if (label === 'plan') return [
        { n: 61, title: '进入新窗的第六十一章', goal: '在新窗查明铜钟来历', opposition: '守夜人把门', turn: '钟声倒转一息', cost: '交出旧钥匙', uses: ['char.shen'], plants: [], resolves: [], beats: ['发现'] },
      ]
      throw new Error(`unexpected ${label}`)
    },
  })
  const forge = forgeOf(fake.llm)
  await forge.writeArc(dir)
  const initialArc = await readArc(dir)
  const planned = await forge.planChapters(dir, { from: 61, to: 61 })
  const extendedArc = await readArc(dir)
  check('直接调用 planChapters 也会先把滚动窗口展开到规划范围（不再只有 autopilot 守）', initialArc.segments.at(-1).to === 60 && extendedArc.segments.at(-1).to >= 120 && planned.chapters[0].n === 61, JSON.stringify({ before: initialArc.segments.at(-1), after: extendedArc.segments.at(-1), titles: planned.chapters }))
  let rewriteErr = null
  try { await forge.writeArc(dir) } catch (error) { rewriteErr = error }
  const afterGuard = await readArc(dir)
  check('已展开多个窗口后禁止从 ch1 重写滚动章位表覆盖进度', rewriteErr?.code === 'ARC_REWRITE_BLOCKED' && afterGuard.segments.at(-1).to >= 120, JSON.stringify({ code: rewriteErr?.code, to: afterGuard.segments.at(-1)?.to }))
  const { dir: errDir } = (await makeBook('arc-window-error', { targetWords: 320000, targetChapters: 128 }))
  const okFake = makeFake({ completeJson: () => ({ segments: [{ name: '开篇', from: 1, to: 30, state: '开局', must: ['甲'], resolves: [] }, { name: '推进', from: 31, to: 60, state: '发展', must: ['乙'], resolves: [] }] }) })
  await forgeOf(okFake.llm).writeArc(errDir)
  const badFake = makeFake({ completeJson: () => { throw new Error('网络超时') } })
  const badForge = forgeOf(badFake.llm)
  let arcErr = null
  try { await badForge.ensureArcHorizon(errDir, { to: 61 }) } catch (error) { arcErr = error }
  const unchangedArc = await readArc(errDir)
  check('滚动窗口普通模型失败会抛出且不写占位段、不推进 coverage', arcErr?.code === 'ARC_WINDOW_FAILED' && unchangedArc.segments.at(-1).to === 60, JSON.stringify({ code: arcErr?.code, to: unchangedArc.segments.at(-1)?.to }))
  const shrinkBook = { meta: { chapter_words: 2500, target_words: 500000, target_chapters: 100 }, idea: { data: {} }, arc: { segments: [{ index: 1, name: '一', from: 1, to: 60, state: 'x', must: [], resolves: [] }, { index: 2, name: '二', from: 61, to: 120, state: 'y', must: [], resolves: [] }] } }
  const shrinkCompass = renderCompass(shrinkBook, 100)
  check('目标章数缩小到100：旧弧超出的后续段不生效，第100章按终局/全书最后一段处理', shrinkCompass.includes('这是全书最后一章') && !shrinkCompass.includes('下一段「二」'), shrinkCompass)
}

/* 21. 0.41.1 真实长篇暴露的漏词：封条已无/撕成两半/烧成灰应解除封存，不再误报后续易主 */
{
  const words = ['封条已无，牛皮纸封皮泡胀滴水', '被撕成两半，一半在周氏衣襟里，一半在陆观潮怀中', '烧成灰，只剩半截纸角塞在衣襟里']
  check('封条消失/撕成两半/烧成灰的 state 归类为 released 而非仍封存', words.every(word => isReleasedState(word) && !isSealedState(word)), JSON.stringify(words.map(w => classifyItemState(w))))
  const book = { meta: { title: '漏词回归' }, bible: [{ id: 'item.doc', folder: 'items', data: { name: '底册抄件', owner: 'char.lu', state: '封条已无' } }] }
  const facts = [
    { id: 'o37', chapter: 37, card: 'item.doc', field: 'owner', from: 'char.lu', to: '' },
    { id: 's37', chapter: 37, card: 'item.doc', field: 'state', from: '完好', to: '由督办处封条绕两道封存' },
    { id: 's60', chapter: 60, card: 'item.doc', field: 'state', from: '封存', to: '封条已无，牛皮纸封皮泡胀滴水' },
    { id: 'o60', chapter: 60, card: 'item.doc', field: 'owner', from: '', to: 'char.lu' },
    { id: 's61', chapter: 61, card: 'item.doc', field: 'state', from: '封条已无', to: '被撕成两半，一半在周氏衣襟里，一半在陆观潮怀中' },
    { id: 'o61', chapter: 61, card: 'item.doc', field: 'owner', from: 'char.lu', to: 'char.zhou' },
  ]
  const findings = auditCanon(book, { facts })
  check('封条已无之后同章易主、撕成两半后再易主均不再算封存期违规', !findings.some(f => f.code === 'SEALED_ITEM_OWNER_CHANGE'), JSON.stringify(findings))
}

/* 22. 0.42 人物身份/头衔分裂与别名碰撞：不把正常称呼/督办处误判 */
{
  const card = { id: 'char.shen', folder: 'characters', data: { name: '沈砚舟', aliases: ['沈督办', '督办'], role: '迁城督办' } }
  const splitBook = { meta: { title: '身份' }, bible: [card], chapters: [
    { n: 78, mainText: '沈砚舟走进来。门外有人低声道：“督办大人。”督办处的灯还亮着。' },
    { n: 79, mainText: '督办从轿里下来。沈砚舟走到督办面前停住。“督办大人，请念。”督办低头看纸。督办没答。' },
  ] }
  const found = auditCharacterIdentity(splitBook)
  check('同章旁白把督办与沈砚舟写成两个行动者 → CHARACTER_ALIAS_SPLIT block', found.length === 1 && found[0].code === 'CHARACTER_ALIAS_SPLIT' && found[0].severity === 'block' && found[0].chapter === 79 && found[0].evidence.actorHits >= 2, JSON.stringify(found))
  const normal = auditCharacterIdentity({ ...splitBook, chapters: [
    { n: 1, mainText: '沈砚舟站在督办处檐下。门外有人道：“督办大人。”沈砚舟点头：“沈督办在。”' },
    { n: 2, mainText: '沈砚舟翻开卷宗。“督办大人，这页有异。”他说。' },
  ] })
  check('正常尊称/督办处/对话引语不误报身份分裂', normal.length === 0, JSON.stringify(normal))
  const collision = auditCharacterIdentity({ meta: { title: '撞别名' }, bible: [
    { id: 'char.a', folder: 'characters', data: { name: '甲', aliases: ['老书办'], role: '书办' } },
    { id: 'char.b', folder: 'characters', data: { name: '乙', aliases: ['老书办'], role: '书办' } },
  ], chapters: [] })
  check('两张人物卡共用同一别名 → CHARACTER_ALIAS_COLLISION block', collision.some(f => f.code === 'CHARACTER_ALIAS_COLLISION' && f.severity === 'block'), JSON.stringify(collision))
}

/* 23. 0.42 真品唯一性：显式 truth_group/truth_value 与隐式“真碑”双胞 */
{
  const mk = (cards, chapters = []) => ({ meta: { title: '真伪' }, bible: cards, chapters })
  const explicit = mk([
    { id: 'item.a', folder: 'items', data: { name: '甲真碑', truth_group: '周素贞碑', truth_value: '真' } },
    { id: 'item.b', folder: 'items', data: { name: '乙真碑', truth_group: '周素贞碑', truth_value: '真' } },
  ])
  const dup = auditObjectTruth(explicit)
  check('同 truth_group 两张有效真品 → TRUTH_DUPLICATE block', dup.some(f => f.code === 'TRUTH_DUPLICATE' && f.severity === 'block'), JSON.stringify(dup))
  const retired = mk([
    { id: 'item.a', folder: 'items', data: { name: '甲真碑', truth_group: '周素贞碑', truth_value: '真', truth_status: 'retired' } },
    { id: 'item.b', folder: 'items', data: { name: '乙真碑', truth_group: '周素贞碑', truth_value: '真' } },
  ])
  check('旧真品标 truth_status=retired 后不冲突', auditObjectTruth(retired).length === 0, JSON.stringify(auditObjectTruth(retired)))
  const implicit = mk([
    { id: 'item.zhen-bei', folder: 'items', data: { name: '迁城大典真碑' } },
    { id: 'item.滩里的真碑', folder: 'items', data: { name: '滩里的真碑' } },
  ], [{ n: 1, outline: { uses: ['item.zhen-bei', 'item.滩里的真碑'], title: '真碑' }, mainText: '迁城大典真碑立在河口。滩里的真碑也出来了。' }])
  const suspected = auditObjectTruth(implicit)
  check('两张物品卡都以“真碑”收尾 → 隐式 TRUTH_DUPLICATE block', suspected.some(f => f.code === 'TRUTH_DUPLICATE' && f.severity === 'block' && f.evidence?.inferred === true), JSON.stringify(suspected))
  const legit = mk([
    { id: 'item.a', folder: 'items', data: { name: '甲真碑', truth_group: '周素贞碑', truth_value: '真' } },
    { id: 'item.b', folder: 'items', data: { name: '甲假碑', truth_group: '周素贞碑', truth_value: '假' } },
  ])
  check('同组一真一假合法，不误报', auditObjectTruth(legit).length === 0, JSON.stringify(auditObjectTruth(legit)))
}

/* 24. 0.42 近重复章名、场面类型复用与证据链章纲校验 */
{
  const baseBook = { meta: { title: '校验' }, chapters: Array.from({ length: 10 }, (_, i) => ({ n: i + 1, outline: { n: i + 1, title: i + 1 === 5 ? '当众重刻一块干净的碑' : `旧事${i + 1}`, goal: `旧目标${i + 1}`, opposition: `旧阻碍${i + 1}`, turn: `旧转折${i + 1}`, cost: `旧代价${i + 1}` } })) }
  const near = validatePlanChapters(baseBook, [{ n: 11, title: '当众重刻一块干净碑', goal: '完全不同的新目标', opposition: '新阻碍', turn: '新转折', cost: '新代价' }], { range: { from: 11, to: 11 } })
  check('去掉“的”后相同的章名 → PLAN_TITLE_SIMILAR error', near.errors.some(e => e.code === 'PLAN_TITLE_SIMILAR' && e.severity === 'error' && e.against === 5) && isNearDuplicateTitle('三百户连夜起碑', '三百户起碑') && titleSimilarity('当众重刻一块干净碑', '当众重刻一块干净的碑') === 1, JSON.stringify(near.errors))
  const evBad = validatePlanChapters(baseBook, [{ n: 11, title: '全新章名甲', goal: '新目标', opposition: '新阻碍', turn: '新转折', cost: '新代价', evidence_chain: [{ clue: '结状上的走之底', inference: '', conclusion: '督办经手结状' }] }], { range: { from: 11, to: 11 } })
  check('证据链缺推断 → PLAN_EVIDENCE_INCOMPLETE error', evBad.errors.some(e => e.code === 'PLAN_EVIDENCE_INCOMPLETE'), JSON.stringify(evBad.errors))
  const evGood = validatePlanChapters(baseBook, [{ n: 11, title: '全新章名乙', goal: '新目标', opposition: '新阻碍', turn: '新转折', cost: '新代价', evidence_chain: [{ clue: '结状上的走之底与印信一致', inference: '同一手笔迹说明同一个人写下并盖印', conclusion: '督办经手结状' }] }], { range: { from: 11, to: 11 } })
  check('完整三段证据链不报证据错', !evGood.errors.some(e => e.code === 'PLAN_EVIDENCE_INCOMPLETE'), JSON.stringify(evGood.errors))
  const sceneBook = { meta: { title: '场面' }, chapters: [{ n: 1, outline: { n: 1, title: '旧档房', goal: '夜查旧档房寻找沉河案底册', opposition: '守门老吏拦路', turn: '翻出一页刮名残纸', cost: '被记下撬门', scene_types: ['查证'] } }] }
  const repeat = validatePlanChapters(sceneBook, [{ n: 2, title: '料台账', goal: '夜查料台账寻找沉河案旧料', opposition: '守门老吏拦路', turn: '翻出料账缺页', cost: '被记下撬门', scene_types: ['查证'] }], { range: { from: 2, to: 2 } })
  check('相邻章同场面类型且推进契约近似 → PLAN_SCENE_REPEAT error', repeat.errors.some(e => e.code === 'PLAN_SCENE_REPEAT'), JSON.stringify(repeat))
  const varied = validatePlanChapters(sceneBook, [{ n: 2, title: '河口对质', goal: '把料账摊到督办面前逼他认字迹', opposition: '督办拒不认账', turn: '当众露出缺指左手', cost: '结状被收走', scene_types: ['对质'] }], { range: { from: 2, to: 2 } })
  check('换场面类型/推进方式不误报', varied.errors.length === 0 && varied.warnings.length === 0, JSON.stringify(varied))
  const recent = recentOutlineContext({ chapters: [{ n: 1, outline: { n: 1, title: '旧章', goal: '查案', uses: [], scene_types: ['查证', '对质'], evidence_chain: [{ clue: '走之底', inference: '与印信同一手', conclusion: '督办经手' }] } }] }, { from: 2, to: 2, limit: 1 })
  check('近期章纲上下文带场面类型与证据链', recent.includes('场面类型') && recent.includes('证据链：走之底'), recent)
}

/* 25. 0.42 章纲 evidence_chain/scene_types 持久化、写手上下文与证据落点 */
{
  const dir = (await makeBook('narr-outline', { targetWords: 30000, targetChapters: 12 })).dir
  const chapter = { n: 5, title: '走之底', goal: '验结状', opposition: '沈砚舟', turn: '认出同一手', cost: '抄件被扣', summary: '验结状', scene_types: ['查证', '对质'], evidence_chain: [{ clue: '结状上的走之底', inference: '与印信同一手笔迹说明同一个人', conclusion: '督办经手结状' }] }
  await writeChapterOutline(dir, { ch: 5, ...chapter, body: renderOutlineBody(chapter) })
  const back = await readChapterOutline(dir, 5)
  const raw = await readFile(join(dir, 'chapters', '.ch005', 'outline.md'), 'utf8')
  check('章纲 evidence_chain/scene_types 落盘并原样读回、正文有可读证据链段', back.scene_types.join('/') === '查证/对质' && back.evidence_chain.length === 1 && back.evidence_chain[0].inference.includes('同一手') && raw.includes('evidence_chain:') && raw.includes('## 证据链') && raw.includes('## 场面类型'), raw.slice(0, 500))
  const sbook = {
    meta: { title: '背包', genre: '悬疑', style: '冷峻', target_words: 3000, chapter_words: 1000, target_chapters: 3 }, idea: { data: {} }, bible: [{
      id: 'char.shen', kind: 'character', folder: 'characters', data: { name: '沈砚舟', aliases: ['督办'], role: '迁城督办', importance: 'antagonist', status: '在世' },
      body: '\n## 语言习惯\n\n短句，爱用“干净”“体面”反问，不说长道理。\n\n## 动机\n\n保住迁城政绩。\n\n## 成长弧线\n\n从压案到被当众戳破。\n',
    }], batches: [], arc: null, rolling: null, rollingVolume: null, storySoFar: '',
    chapters: [{ n: 1, title: '走之底', hasMain: false, mainText: null, versions: [], outline: { title: '走之底', summary: '验结状', goal: '验结状', opposition: '沈砚舟', turn: '认出同一手', cost: '抄件被扣', seam_open: 'a', seam_close: 'b', uses: ['char.shen'], plants: [], resolves: [], scene_types: ['查证'], evidence_chain: [{ clue: '结状上的走之底', inference: '与印信同一手笔迹说明同一个人', conclusion: '督办经手结状' }] } }],
  }
  const pack = buildContextPack(sbook, 1)
  check('写手背包输出场面类型、证据链与人物声口/动机', pack.text.includes('场面类型：查证') && pack.text.includes('证据链（正文必须写出线索、中间推断、结论') && pack.text.includes('声口：') && pack.text.includes('想要：') && pack.text.includes('短句，爱用'), pack.text.slice(0, 1000))
  const gaps = evidenceGapFindings(chapter.evidence_chain, '他摸到结状上的走之底，与印信一对比，墨迹与落笔都说明同一个人，督办经手结状。', 5)
  const miss = evidenceGapFindings(chapter.evidence_chain, '他坐在门口喝了一碗水，天黑了。', 5)
  check('证据链与正文覆盖：写全线索/结论无警告，完全没写提示 EVIDENCE_TEXT_MISSING', gaps.length === 0 && miss.length === 1 && miss[0].code === 'EVIDENCE_TEXT_MISSING' && miss[0].severity === 'warn' && evidenceCoverage('结状上的走之底', '他摸到结状上的走之底') === 1, JSON.stringify({ gaps, miss }))
  const parsed = parsePlanArray(JSON.stringify([{ n: 1, title: '水纹对笔迹', goal: '查清谁经手', opposition: '督办拦', turn: '认出同一手', cost: '抄件被扣', scene_types: ['查证', '对质'], evidence_chain: [{ clue: '结状上的走之底', inference: '与印信同一手笔迹说明同一个人', conclusion: '督办经手结状' }] }]), 1, 1)
  check('parsePlanArray 保留 scene_types / evidence_chain（旧输出缺字段照常为空）', parsed?.[0]?.scene_types?.join('/') === '查证/对质' && parsed[0].evidence_chain?.[0]?.inference?.includes('同一手') === true, JSON.stringify(parsed))
  const planFake = makeFake({ completeJson: () => [{ n: 2, title: '水纹对笔迹', summary: '核对结状落款与印信笔迹。', goal: '查清结状是谁经手', opposition: '督办拒不认账', turn: '认出落款与印信同一手', cost: '抄件被扣在督办处', seam_open: '抄件在桌上', seam_close: '确认经手人却拿不回抄件', uses: ['char.shen'], plants: [], resolves: [], beats: ['摊开结状', '比对走之底', '抄件被扣'], scene_types: ['查证', '对质'], evidence_chain: [{ clue: '结状上的走之底', inference: '与印信同一手笔迹说明同一个人', conclusion: '督办经手结状' }] }] })
  const planForge = forgeOf(planFake.llm)
  const planDir = (await makeBook('narr-plan', { targetWords: 3000, targetChapters: 3 })).dir
  await planForge.planChapters(planDir, { from: 2, to: 2 })
  const plannedOutline = await readChapterOutline(planDir, 2)
  const plannedRaw = await readFile(join(planDir, 'chapters', '.ch002', 'outline.md'), 'utf8')
  check('planChapters 端到端落盘 evidence_chain/scene_types，重试校验可读', plannedOutline?.scene_types?.join('/') === '查证/对质' && plannedOutline.evidence_chain?.[0]?.conclusion === '督办经手结状' && plannedRaw.includes('## 证据链') && plannedRaw.includes('## 场面类型'), plannedRaw.slice(0, 400))
}

/* 26. 0.42 审校/定稿门实际拦住人物身份分裂（模型说 pass 也不行） */
{
  const { dir } = await makeBook('narr-gate', { targetWords: 3000, targetChapters: 3 })
  await writeBibleCard(dir, { kind: 'characters', id: 'char.shen', data: { name: '沈砚舟', aliases: ['沈督办', '督办'], role: '迁城督办', importance: 'protagonist' }, body: '\n沉默。\n' })
  await writeChapterOutline(dir, { ch: 1, title: '督办', goal: '查案', opposition: '阻力', turn: '转向', cost: '代价', seam_open: '起', seam_close: '收', uses: ['char.shen'], plants: [], resolves: [], body: '\n# 督办\n' })
  const folder = join(dir, 'chapters', '.ch001'); await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'v1-writer-a.md'), '# 第1章 · 督办\n\n督办从轿里下来。沈砚舟走到督办面前停住。督办低头看纸，沈砚舟没动。督办没答。\n', 'utf8')
  const fake = makeFake({ completeJson: () => ({ overall: 'pass', verdicts: { consistency: 'pass', seam: 'pass', prose: 'pass', pace: 'pass', continuity: 'pass' }, issues: [], highlights: [] }) })
  const forge = forgeOf(fake.llm)
  const report = await forge.reviewChapter(dir, 1)
  check('审校模型返回 pass 时，确定性身份分裂仍写入 blocked 报告并标记 consistency=fail', report.overall === 'blocked' && report.verdicts.consistency === 'fail' && report.issues.some(i => i.severity === 'block' && i.code === 'CHARACTER_ALIAS_SPLIT'), JSON.stringify({ overall: report.overall, verdicts: report.verdicts, issues: report.issues }))
  const reviewPrompt = fake.state.jsonCalls.at(-1)?.user ?? ''
  check('审校提示词带机检人物身份线索与证据链/声口规范', reviewPrompt.includes('CHARACTER_ALIAS_SPLIT') || reviewPrompt.includes('人物身份分裂'), reviewPrompt.slice(0, 300))
  const fin = await forge.finalizeChapter(dir, 1, { skipReview: true })
  check('跳过审校也不能把身份分裂稿写进 main.md（finalizeGuard 叙事硬门）', fin.ok === false && fin.reasons?.some(r => r.includes('叙事不变量')) && !(await readTextOr(join(folder, 'main.md'), '')), JSON.stringify(fin.reasons))
}

/* 27. 0.43 关卡内容指纹：蓝图/世界的内容变了，旧批准与旧待办都失效 */
{
  const gateDir = join(base, 'gate-binding'); await mkdir(gateDir, { recursive: true })
  const describe = async () => ({ title: '蓝图', summary: '内容版本测试' })
  const first = await checkGate(gateDir, { mode: 'review', gate: 'outline', key: 'outline', describe, contentHash: 'hash-A' })
  check('内容指纹：首次登记带 contentHash 并等待', first.state === 'wait' && first.item?.contentHash === 'hash-A', JSON.stringify(first))
  await resolvePending(gateDir, first.item.id, { decision: 'approve' })
  const same = await checkGate(gateDir, { mode: 'review', gate: 'outline', key: 'outline', describe, contentHash: 'hash-A' })
  check('内容指纹未变：已批准继续放行', same.state === 'pass', JSON.stringify(same))
  const changed = await checkGate(gateDir, { mode: 'review', gate: 'outline', key: 'outline', describe, contentHash: 'hash-B' })
  check('内容指纹变化：旧批准失效，重新登记等待（生成新待办）', changed.state === 'wait' && changed.item?.id !== first.item.id && changed.item?.contentHash === 'hash-B', JSON.stringify(changed))
  const oldAfter = (await listPending(gateDir, { status: 'all' })).find(item => item.id === first.item.id)
  check('被内容变化作废的旧批准留下 redone 审计，不再是 approved 放行凭据', oldAfter?.status === 'redone' && oldAfter?.invalidatedByHash === 'hash-B', JSON.stringify(oldAfter))
  const openChanged = await checkGate(gateDir, { mode: 'review', gate: 'outline', key: 'outline', describe, contentHash: 'hash-C' })
  check('等待确认期间内容变化：旧待办作废并登记新指纹', openChanged.state === 'wait' && openChanged.item?.id !== changed.item.id && openChanged.item?.contentHash === 'hash-C', JSON.stringify(openChanged))
  const staleOpen = (await listPending(gateDir, { status: 'all' })).find(item => item.id === changed.item.id)
  check('等待中被替换的旧待办标 redone，作者不能再点它确认新内容', staleOpen?.status === 'redone', JSON.stringify(staleOpen))
  const legacyDir = join(base, 'gate-legacy'); await mkdir(legacyDir, { recursive: true })
  const legacy = await checkGate(legacyDir, { mode: 'review', gate: 'batch', key: 'batch-001', describe })
  await resolvePending(legacyDir, legacy.item.id, { decision: 'approve' })
  const legacyPass = await checkGate(legacyDir, { mode: 'review', gate: 'batch', key: 'batch-001', describe })
  check('不传 contentHash 的旧调用（批次/定稿旧版本）保持原放行语义', legacyPass.state === 'pass', JSON.stringify(legacyPass))
}

/* 28. 0.43 已开写但缺章位表：现代书只补卷弧；旧版兼容书仍照常续写；gateOrRedo 使用内容指纹 */
{
  const { dir } = await makeBook('repair-arc', { targetWords: 30000, targetChapters: 3 })
  await writeFile(join(dir, 'outline', 'master.md'), `# 总纲\n\n${'旧章已经写了开头，幕后真相与人物归宿逐步展开。'.repeat(18)}\n`, 'utf8')
  await outlineN(dir, 1)
  const repairForge = forgeOf(makeFake().llm)
  const repaired = await repairForge.ensureFoundation(dir)
  const arc = await readArc(dir)
  const chapterAfter = await readChapterOutline(dir, 1)
  check('已有章纲但缺卷弧的现代书：ensureFoundation 只补总纲/卷弧并返回 repaired', repaired.ready === true && repaired.repaired === 'arc' && repaired.skipped === 'started' && arc?.segments?.length > 0 && arc.segments.some(segment => Number(segment.to) >= 3) && chapterAfter?.title === '旧事1', JSON.stringify({ repaired, arc: arc?.segments?.length }))
  const gateBook = (await makeBook('gate-fingerprint', { targetWords: 30000, targetChapters: 3 })).dir
  const gateMeta = await readBookMeta(gateBook)
  gateMeta.mode = 'review'
  gateMeta.approval = { ...(gateMeta.approval ?? {}), outline: 'review' }
  await writeBookMeta(gateBook, gateMeta)
  let content = 'A'
  const fingerprintForge = forgeOf(makeFake().llm)
  const gateCall = () => fingerprintForge.gateOrRedo(gateBook, {
    gate: 'outline', key: 'outline', describe: async () => ({ title: '蓝图', summary: '指纹' }),
    fingerprint: async () => content, redo: async () => {},
  })
  const g1 = await gateCall()
  await resolvePending(gateBook, g1.wait?.id, { decision: 'approve' })
  const p1 = await gateCall()
  content = 'B'
  const g2 = await gateCall()
  check('gateOrRedo 把 fingerprint 传给关卡：批准 A 后内容改 B 会重新等待', Boolean(g1.wait?.id) && p1.wait === undefined && Boolean(g2.wait?.id) && g2.wait.id !== g1.wait.id, JSON.stringify({ g1, p1, g2 }))
}

/* 29. 0.44 焦点状态时间线（章序/焦点/active）与审校章内交接规则 */
{
  const historyBook = {
    meta: { title: '时间线' }, Bible: [],
    bible: [
      { id: 'char.liu', folder: 'characters', data: { name: '柳三娘' }, body: '' },
      { id: 'char.chen', folder: 'characters', data: { name: '陈砚生' }, body: '' },
      { id: 'item.brick', folder: 'items', data: { name: '旧城门砖' }, body: '' },
    ],
    chapters: [
      { n: 1, hasMain: true, mainText: '砖还在柳三娘篓底。' },
      { n: 3, hasMain: true, mainText: '陈砚生蹲下去，把砖从地上拾起来。' },
    ],
  }
  const historyFacts = [
    { chapter: 1, card: 'item.brick', field: 'state', from: '', to: '砖面刻有柳三娘三字', evidence: '砖上刻着“柳三娘”，字比碑背上的小' },
    { chapter: 3, card: 'item.brick', field: 'owner', from: 'char.liu', to: 'char.chen', evidence: '陈砚生蹲下去，把砖从地上拾起来' },
    { chapter: 2, card: 'item.brick', field: 'owner', from: 'char.chen', to: 'char.liu', evidence: '这条已撤销', undone: true },
  ]
  const early = renderStateHistory(historyBook, historyFacts, { throughChapter: 2, focusIds: ['item.brick'] })
  const full = renderStateHistory(historyBook, historyFacts, { throughChapter: 3, focusIds: ['item.brick'] })
  check('状态时间线只取 ≤截止章的 active facts，按章序列出持有者/状态变化及原文依据', early.includes('ch001 旧城门砖（item.brick）现状') && early.includes('ch001') && !early.includes('char.chen') && !early.includes('已撤销') && full.includes('ch003 旧城门砖（item.brick）持有者：柳三娘（char.liu） → 陈砚生（char.chen）') && full.includes('原文依据：陈砚生蹲下去'), JSON.stringify({ early, full }))
  const otherFocus = renderStateHistory(historyBook, historyFacts, { throughChapter: 3, focusIds: ['char.other'] })
  check('状态时间线按焦点过滤：无关角色不展开', otherFocus === '', otherFocus)
  const prompt = reviewSystem({})
  check('审校提示明确正史=开章状态、章内合法交接不判冲突、跨章引用须有依据', prompt.includes('章内合法交接不是矛盾') && prompt.includes('本章开头') && prompt.includes('跨章引用必须有依据') && prompt.includes('焦点变更时间线'), 'review prompt')
  check('审校提示加入近章套语提醒并升版 v7（含证据链自相矛盾/目标数字与转折自相矛盾都不逼正文伪造）', prompt.includes('近章用滥的动作/口癖') && prompt.includes('章纲证据链自相矛盾时不要逼正文伪造') && prompt.includes('章纲目标/数字与转折自相矛盾时，不要逼正文同时兑现') && prompt.includes('抄全七个名字') && reviewerVersionText({}).startsWith('review-prompt-v7-2026-12-19'), reviewerVersionText({}).slice(0, 60))
  const packBook = {
    meta: { title: '背包', genre: '悬疑', style: '冷峻', target_words: 3000, chapter_words: 1000, target_chapters: 3 }, idea: { data: {} }, bible: [], batches: [], arc: null, rolling: null, rollingVolume: null, storySoFar: '',
    chapters: [{ n: 1, title: '旧事', hasMain: false, mainText: null, versions: [], outline: { title: '旧事', summary: '查', goal: '查清', opposition: '阻', turn: '转', cost: '价', seam_open: 'a', seam_close: 'b', uses: [], plants: [], resolves: [] } }],
  }
  const statePack = buildContextPack(packBook, 1, { stateHistory: early, overusedHabits: '近章套语清单' })
  check('写手/审校背包可注入状态时间线与用滥套语清单块', statePack.text.includes('当前正史状态·焦点变更时间线') && statePack.text.includes('焦点变更时间线') && statePack.text.includes('ch001 旧城门砖') && statePack.text.includes('近章用滥的动作/口癖'), statePack.text.slice(0, 1200))
}

/* 30. 0.44 跨章动作套语/口癖提醒（近章/跨章/频次阈值，不误报单章与未来章） */
{
  const habitBook = { chapters: Array.from({ length: 6 }, (_, index) => ({ n: index + 1, hasMain: true, mainText: `他${'把指腹按在纸边，停住没应声。'.repeat(2)}` })) }
  const habits = overusedHabitPhrases(habitBook, { throughChapter: 4, minChapters: 3, minHits: 5, recent: 20 })
  const onlyEarly = overusedHabitPhrases(habitBook, { throughChapter: 2, minChapters: 3, minHits: 5, recent: 20 })
  const rendered = renderOverusedHabits(habitBook, { throughChapter: 4, minChapters: 3, minHits: 5, recent: 20 })
  check('近章跨多章高频套语→提示（指腹/停住/没应声），不足章数/次数不报，未来章不计入', habits.some(item => item.phrase === '指腹' && item.hits >= 5) && habits.some(item => item.phrase === '没应声') && onlyEarly.length === 0 && rendered.includes('「指腹」') && rendered.includes('ch1、ch2') && !rendered.includes('ch5'), JSON.stringify({ habits, onlyEarly, rendered: rendered.slice(0, 200) }))
  const cleanBook = { chapters: Array.from({ length: 5 }, (_, index) => ({ n: index + 1, hasMain: true, mainText: '雨落在瓦上，他把账本合上，推门走进街里。' })) }
  check('正常叙述不误报套语', overusedHabitPhrases(cleanBook, { minChapters: 3, minHits: 5 }) .length === 0 && renderOverusedHabits(cleanBook) === '')
}

/* 31. 0.44 超长章二次压缩（第一遍仍超 softMax 且无别的硬伤时再压一次） */
{
  const { dir } = await makeBook('trim-two-pass', { targetWords: 30000, chapterWords: 1000, targetChapters: 3 })
  await outlineN(dir, 1)
  const line = '他把账本压在柜台上，听见雨声落在瓦面。'
  const long = `# 第1章 · 旧事1\n\n${line.repeat(110)}`
  const stillLong = `# 第1章 · 旧事1\n\n${line.repeat(78)}`
  const under = `# 第1章 · 旧事1\n\n${line.repeat(52)}`
  const repairTexts = [stillLong, under]
  let repairCalls = 0
  const fake = makeFake({ complete: params => {
    const label = String(params?.label ?? '')
    if (label.startsWith('repair')) { repairCalls += 1; return { text: repairTexts[Math.min(repairCalls - 1, repairTexts.length - 1)] } }
    return { text: long }
  } })
  const forge = forgeOf(fake.llm)
  const written = await forge.writeChapter(dir, 1, { autoRepair: true })
  check('第一次压缩仍超 softMax 时再压第二遍，第二遍落到宽容上限内并被采用', repairCalls === 2 && written.trimmed === true && written.words <= Math.round(1000 * 1.35) && !written.scan.issues.some(item => item.code === 'TOO_LONG'), JSON.stringify({ repairCalls, words: written.words, trimmed: written.trimmed, issues: written.scan.issues.map(i => i.code) }))
}

/* 32. 0.44 世界设定提示：物品真伪字段与人物声口区分 */
{
  const worldPrompt = worldExtraSystem({ speculative: false })
  const corePrompt = worldCoreSystem()
  check('世界设定提示要求物证 truth_group/truth_value/truth_status/state，且人物语言习惯可区分', worldPrompt.includes('truth_group') && worldPrompt.includes('truth_value') && worldPrompt.includes('truth_status') && worldPrompt.includes('"state"') && corePrompt.includes('遮住名字仍分辨'), `${worldPrompt.slice(worldPrompt.indexOf('关键物品'), worldPrompt.indexOf('关键物品') + 180)}`)
  const planPrompt = plannerSystem({ chapterWords: 2500 })
  const compress = compressSystem()
  const compressAsk = compressUser({ text: '原文', currentWords: 1700, ceiling: 1265, goal: 1100 })
  check('规划提示要求证据链自洽（同一字不能推出对不上），压缩提示允许删次要场景但保留证据链/收束/专名并给出必删字数', planPrompt.includes('证据链必须自洽') && planPrompt.includes('异体字') && compress.includes('你是这本书的润色编辑') && compress.includes('允许删') && compress.includes('必须保留') && compressAsk.includes('硬上限 1265 字') && compressAsk.includes('至少删掉 435 字') && compressAsk.includes('证据链的线索/推断/结论'), `${planPrompt.slice(planPrompt.indexOf('证据链必须自洽'), planPrompt.indexOf('证据链必须自洽') + 120)} / ${compressAsk.slice(0, 120)}`)
  const revisePrompt = reviseSystem({ targetWords: 1100, currentWords: 1100, minWords: 935, maxWords: 1265, expandingShort: false })
  check('返修提示用【block】标记要求阻塞项优先、先写取出/交接再比对、冲突句直接删改并输出前逐条自查', revisePrompt.includes('阻塞项优先') && revisePrompt.includes('尚未交出') && revisePrompt.includes('先写取出/交接/摊开的动作') && revisePrompt.includes('标着 **【block】**') && revisePrompt.includes('直接删掉或改写冲突句') && revisePrompt.includes('输出前逐条自查清单里的每个【block】') && !revisePrompt.includes('severity=block'), revisePrompt.slice(revisePrompt.indexOf('阻塞项优先'), revisePrompt.indexOf('阻塞项优先') + 220))
  const labeledIssues = reviseUser({
    chapter: 2, outline: { title: '刮痕', seam_open: '开场', seam_close: '收束' }, currentText: '当前正文', targetWords: 1200, currentWords: 1200, minWords: 1020, maxWords: 1380,
    issues: [
      { severity: 'warn', category: 'prose', where: '一处套语', problem: '动作重复', fix: '换一个具体动作', evidence: '近章第三次' },
      { severity: 'block', category: 'consistency', where: '两本并着看', problem: '手里没有周德茂那本簿却并看', fix: '删掉冲突句，只对照另半本', evidence: '设定卡：缺名簿在周德茂袖中' },
    ],
  })
  const blockAt = labeledIssues.indexOf('1. 【block · consistency】「两本并着看」手里没有周德茂那本簿却并看')
  const warnAt = labeledIssues.indexOf('2. 【warn · prose】「一处套语」动作重复')
  check('返修清单给每条标严重度/类别与依据，block排在warn之前', blockAt >= 0 && warnAt > blockAt && labeledIssues.includes('改法：删掉冲突句，只对照另半本') && labeledIssues.includes('依据：设定卡：缺名簿在周德茂袖中') && labeledIssues.includes('依据：近章第三次'), labeledIssues.slice(labeledIssues.indexOf('## 必须修的清单'), labeledIssues.indexOf('## 当前正文')))
  const reviseOver = reviseSystem({ targetWords: 1200, currentWords: 1671, minWords: 1020, maxWords: 1380, expandingShort: false })
  const reviseOverUser = reviseUser({
    chapter: 2, outline: { title: '刮痕' }, currentText: '当前正文', targetWords: 1200, currentWords: 1671, minWords: 1020, maxWords: 1380, expandingShort: false,
    issues: [{ severity: 'block', category: 'consistency', problem: '冲突', fix: '删掉冲突句' }],
  })
  check('0.64 超目标稿返修（1671>理想上限1380）不再允许原稿90%–110%，改为不得超过原稿字数、尽量压回1380并先修block', reviseOver.includes('原稿已超过目标理想上限，返修不得再变长') && reviseOver.includes('不得超过原稿 1671 字') && reviseOver.includes('尽量压回 1380 字以内') && reviseOver.includes('先修 block') && !reviseOver.includes('必须在原稿的 90%–110% 之间') && reviseOverUser.includes('原稿已超过理想上限 1380 字') && reviseOverUser.includes('返修不得再变长（修改后不得超过原稿 1671 字）') && reviseOverUser.includes('尽量压回 1380 字以内') && reviseOverUser.includes('先修 block'), `${reviseOver.slice(reviseOver.indexOf('3. **原稿已超过'), reviseOver.indexOf('3. **原稿已超过') + 260)} / ${reviseOverUser.slice(reviseOverUser.indexOf('## 本章字数目标'), reviseOverUser.indexOf('## 本章字数目标') + 200)}`)
}

/* 33. 0.46 按目标字数限制章纲/写手容量，超容量确定性校验 */
{
  const caps = [0, 800, 1200, 2500, 4000, 8000].map(n => narrativeCapacity(n))
  check('narrativeCapacity 分档：≤800 1场/2拍/1链，≤1200 1场/3拍/1链/1回收，≤1500 2/3/2/2，≤2500 3/4/3/3，回收2/1/1/3/4/5，摘要上限130/100/100/160/200/240', caps[0].scenes === 2 && caps[0].beats === 3 && caps[0].chains === 2 && caps[1].scenes === 1 && caps[1].beats === 2 && caps[1].chains === 1 && caps[2].scenes === 1 && caps[2].beats === 3 && caps[2].chains === 1 && caps[2].resolves === 1 && caps[3].scenes === 3 && caps[3].beats === 4 && caps[3].chains === 3 && caps[4].beats === 5 && caps[5].chains === 4 && [caps[0].resolves, caps[1].resolves, caps[2].resolves, caps[3].resolves, caps[4].resolves, caps[5].resolves].join('/') === '2/1/1/3/4/5' && [caps[0].summaryChars, caps[1].summaryChars, caps[2].summaryChars, caps[3].summaryChars, caps[4].summaryChars, caps[5].summaryChars].join('/') === '130/100/100/160/200/240', JSON.stringify(caps))
  const capBook = { meta: { title: '容量', chapter_words: 1100 }, chapters: [] }
  const over = validatePlanChapters(capBook, [{ n: 1, title: '容量超限', goal: '查一件旧案', opposition: '有人拦', turn: '发现旧账', cost: '失去抄本', beats: ['起', '承', '转', '合'], scene_types: ['查证', '对质', '潜入'], evidence_chain: [
    { clue: '结状上的走之底', inference: '与印信同一手笔迹说明同一个人', conclusion: '督办经手结状' },
    { clue: '旧户籍册上的失踪人名', inference: '与碑背小样逐字相合说明藏人名', conclusion: '碑背是名册' },
    { clue: '批牍落款的新墨', inference: '起笔顿挫末笔上挑与刮改一致', conclusion: '同一只手改过卷宗' },
  ], resolves: ['fs.a', 'fs.b', 'fs.c'] }], { range: { from: 1, to: 1 } })
  const capacityErrors = over.errors.filter(item => item.code === 'PLAN_CAPACITY_EXCEEDED')
  check('超过目标字数容量：节拍/证据链/场面类型/回收伏笔均报 PLAN_CAPACITY_EXCEEDED error', capacityErrors.length === 1 && /节拍 4 > 3/.test(capacityErrors[0].message) && /证据链 3 > 1/.test(capacityErrors[0].message) && /场面类型 3 > 1/.test(capacityErrors[0].message) && /回收伏笔 3 > 1/.test(capacityErrors[0].message) && capacityErrors[0].severity === 'error', JSON.stringify(over.errors.filter(e => e.code === 'PLAN_CAPACITY_EXCEEDED')))
  const fits = validatePlanChapters(capBook, [{ n: 1, title: '容量合规', goal: '查一件旧案', opposition: '有人拦', turn: '发现旧账', cost: '失去抄本', beats: ['起', '承', '合'], scene_types: ['查证'], evidence_chain: [{ clue: '结状上的走之底', inference: '与印信同一手笔迹说明同一个人', conclusion: '督办经手结状' }] }], { range: { from: 1, to: 1 } })
  check('容量内章纲不误报', !fits.errors.some(item => item.code === 'PLAN_CAPACITY_EXCEEDED'), JSON.stringify(fits.errors))
  const dense = validatePlanChapters(capBook, [{ n: 1, title: '摘要过密', summary: '事'.repeat(101), goal: '查一件旧案', opposition: '有人拦', turn: '发现旧账', cost: '失去抄本', beats: ['起', '承', '合'], scene_types: ['查证'], evidence_chain: [{ clue: '结状上的走之底', inference: '与印信同一手笔迹说明同一个人', conclusion: '督办经手结状' }] }], { range: { from: 1, to: 1 } })
  const denseError = dense.errors.find(item => item.code === 'PLAN_SUMMARY_TOO_DENSE')
  check('章纲摘要 101 字超过 1100 字章上限 100 → PLAN_SUMMARY_TOO_DENSE error，恰好 100 字不报', denseError?.severity === 'error' && /梗概 101 字/.test(denseError.message) && /上限 100 字/.test(denseError.message) && !validatePlanChapters(capBook, [{ n: 1, title: '摘要合规', summary: '事'.repeat(100), goal: '查一件旧案', opposition: '有人拦', turn: '发现旧账', cost: '失去抄本', beats: ['起', '承', '合'], scene_types: ['查证'], evidence_chain: [{ clue: '结状上的走之底', inference: '与印信同一手笔迹说明同一个人', conclusion: '督办经手结状' }] }], { range: { from: 1, to: 1 } }).errors.some(item => item.code === 'PLAN_SUMMARY_TOO_DENSE'), JSON.stringify(dense.errors.filter(item => item.code === 'PLAN_SUMMARY_TOO_DENSE')))
  const planP = plannerSystem({ chapterWords: 1100 })
  const writerU = writerUser('（背包）', { title: '容量', genre: '悬疑', style: '冷峻' }, { chapter: 1, targetWords: 1100, instruction: '' })
  const writerS = writerSystem({ genre: '悬疑', style: '冷峻' })
  check('短目标1100容量收紧：1场/3拍/1链/1回收、摘要上限100，规划与写手提示同步', planP.includes('章纲容量匹配本章目标字数（1100 字）') && planP.includes('最多 **1 场关键戏、3 个节拍、1 条证据链、1 条回收伏笔（resolves）**') && planP.includes('按每章 resolves 容量分散到本批不同章') && planP.includes('PLAN_CAPACITY_EXCEEDED') && planP.includes('梗概硬上限 100 字') && planP.includes('PLAN_SUMMARY_TOO_DENSE') && planP.includes('seam_close 只写一个最终可见画面') && planP.includes('数字与时序必须自洽') && planP.includes('抄到第五个名字时原件字迹散尽') && planP.includes('如认罪、交出某物') && planP.includes('道具份数与归属也要自洽') && writerU.includes('本章容量：1 场关键戏、3 个节拍、1 条证据链、1 条回收伏笔上限') && writerU.includes('优先写透主戏与 close') && writerU.includes('不得漏掉写前背包里的目标、转折、代价与收束动作') && writerU.includes('估一下字数') && writerU.includes('超过目标 1265 字') && writerU.includes('写到目标 1100 字附近就收') && writerU.includes('不删目标/转折/代价/close') && writerU.includes('确认契约动作与收束都还在') && writerS.includes('只写 1–2 场关键戏、2–3 个节拍') && writerS.includes('不得省略写前背包里的目标、转折、代价和 close 动作') && writerS.includes('超过目标 115% 前先删') && !writerS.includes('章纲'), `${planP.slice(planP.indexOf('章纲容量'), planP.indexOf('章纲容量') + 180)} / ${writerU.slice(writerU.indexOf('本章容量'), writerU.indexOf('本章容量') + 140)}`)
}

/* 34. 0.47 AI 章纲草稿与作者编辑：节拍/场面类型/证据链贯通 */
{
  const meta = { title: '短章草稿', genre: '悬疑', style: '冷峻', chapter_words: 1000, author_rules: [] }
  const prompt = buildOutlineDraftPrompt({
    meta, chapter: 2, total: 5, master: '总纲', rolling: '前情', previous: '收在门口',
    existing: {
      summary: '旧梗概', goal: '旧目标', opposition: '旧阻', turn: '旧转', cost: '旧价',
      seam_open: '旧开场画面', seam_close: '旧收束动作',
      beats: ['旧起', '旧合'], scene_types: ['查证'], evidence_chain: [{ clue: '旧线索', inference: '旧推断过程', conclusion: '旧结论' }],
    },
    instruction: '更克制',
  })
  check('AI 章纲草稿提示给容量/摘要上限，要求开收束接缝/节拍/场面/证据链且数字道具自洽，已有字段带入上下文并限字数', prompt.system.includes('2–3 个短节拍') && prompt.system.includes('每条≤80字') && prompt.system.includes('各≤90字') && prompt.system.includes('约1000个中文字') && prompt.system.includes('不超过 100 字') && prompt.system.includes('草案也要自洽') && prompt.system.includes('同一物有多份') && prompt.system.includes('scene_types: 1 个，从') && prompt.system.includes('evidence_chain: 0–1 条') && prompt.system.includes('本章容量：目标 1000 字') && prompt.system.includes('seam_open: 本章开场承接') && prompt.system.includes('seam_close: 本章结束必须**已经发生**') && prompt.system.includes('≤60字') && prompt.system.includes('beats') && prompt.system.includes('evidence_chain') && prompt.user.includes('旧起｜旧合') && prompt.user.includes('查证') && prompt.user.includes('旧开场画面') && prompt.user.includes('旧收束动作') && prompt.user.includes('线索：旧线索→推断：旧推断过程→结论：旧结论') && prompt.user.includes('"seam_open":""') && prompt.user.includes('"seam_close":""') && prompt.user.includes('"beats":[""]'), `${prompt.system.slice(0, 260)} / ${prompt.user.slice(-220)}`)
  const fields = normalizeOutlineDraft({
    summary: ' 新梗概 ', goal: '目标', opposition: '阻', turn: '转折', cost: '代价', extra: 'drop',
    seam_open: ' 新开场画面 ', seam_close: ' 新收束动作 ',
    beats: [' 起 ', '承', '', '合'], scene_types: ['查证', '对质', '潜入'], evidence_chain: [
      { clue: '结状上的走之底', inference: '与印信同一手笔迹说明同一个人', conclusion: '督办经手结状' },
      { clue: '只有线索' },
    ],
  })
  check('normalizeOutlineDraft 保留可选 seam_open/seam_close/beats/scene_types/evidence_chain，丢半条证据链与未知字段', fields?.summary === '新梗概' && fields.seam_open === '新开场画面' && fields.seam_close === '新收束动作' && fields.beats?.join('|') === '起|承|合' && fields.scene_types?.join('/') === '查证/对质/潜入' && fields.evidence_chain?.length === 1 && fields.evidence_chain[0].conclusion === '督办经手结状' && fields.extra === undefined && normalizeOutlineDraft({ beats: ['只有新字段'] }) === null, JSON.stringify(fields))
  const draftOver = outlineDraftWarnings({
    summary: '事'.repeat(131), beats: ['1', '2', '3', '4'], scene_types: ['查证', '对质', '潜入'],
    evidence_chain: [{ clue: 'a', inference: 'b', conclusion: 'c' }, { clue: 'a', inference: 'b', conclusion: 'c' }, { clue: 'a', inference: 'b', conclusion: 'c' }],
    seam_open: '开'.repeat(61), seam_close: '收'.repeat(62),
  }, 1000)
  const draftFits = outlineDraftWarnings({
    summary: '短梗概', beats: ['1', '2', '3'], scene_types: ['查证'],
    evidence_chain: [{ clue: 'a', inference: 'b', conclusion: 'c' }],
    seam_open: '开', seam_close: '收',
  }, 1000)
  check('outlineDraftWarnings 采用前逐项提醒摘要/节拍/场面/证据链/两接缝超限，容量内不报', draftOver.length === 6 && draftOver.some(item => item.includes('梗概 131 字 > 100 字')) && draftOver.some(item => item.includes('节拍 4 条 > 3 条')) && draftOver.some(item => item.includes('场面类型 3 个 > 1 个')) && draftOver.some(item => item.includes('证据链 3 条 > 1 条')) && draftOver.some(item => item.includes('开场接缝 61 字 > 建议 60 字')) && draftOver.some(item => item.includes('收束接缝 62 字 > 建议 60 字')) && draftFits.length === 0, JSON.stringify({ draftOver, draftFits }))
}

/* 35. 0.48 资源负载按显示名去重：势力/地点同名“修志馆”不算两个新设定 */
{
  const loadBook = names => {
    const bible = names.map((name, index) => {
      const isLocation = index >= 4
      return {
        id: `${isLocation ? 'loc' : 'char'}.n${index}`, kind: isLocation ? 'location' : 'character',
        folder: isLocation ? 'locations' : 'characters', file: `x${index}.md`,
        data: { name, importance: isLocation ? undefined : 'minor', aliases: [] },
      }
    })
    const text = names.map(name => `他看见${name}，又在纸上写下${name}。`).join('')
    return {
      dir: 'x', meta: { title: '负载', genre: '悬疑', style: '冷峻', target_words: 5000, chapter_words: 1000 },
      bible,
      chapters: [{
        n: 1, title: '重名负载', hasMain: true, words: 1000,
        mainText: `# 第1章\n\n${text.repeat(8)}`,
        outline: { ch: 1, title: '重名负载', seam_open: '开场', seam_close: '收束', uses: bible.map(card => card.id), plants: [], resolves: [] },
      }],
      batches: [], rolling: null, rollingVolume: null, master: '', arc: null, idea: null, storySoFar: '', seed: '',
    }
  }
  const merged = healthReport(loadBook(['沈砚', '雷监工', '顾九', '陆伯', '修志馆', '修志馆']))
  check('同名势力/地点“修志馆”负载只算一个：5 个不同显示名在 1000 字预算 5 内不报 RESOURCE_OVERLOAD', !merged.findings.some(item => item.code === 'RESOURCE_OVERLOAD'), merged.findings.filter(item => item.code === 'RESOURCE_OVERLOAD').map(item => item.message).join(' / '))
  const overloaded = healthReport(loadBook(['沈砚', '雷监工', '顾九', '陆伯', '修志馆', '西仓廒']))
  const overloadedFinding = overloaded.findings.find(item => item.code === 'RESOURCE_OVERLOAD')
  check('6 个不同显示名才报 6 个新设定', overloadedFinding?.severity === 'warn' && /首次出现 6 个新设定/u.test(overloadedFinding.message) && overloadedFinding.message.includes('西仓廒') && !/修志馆、修志馆/u.test(overloadedFinding.message), overloadedFinding?.message ?? '')
}

/* 36. 0.54 到期伏笔必须在本批/终章前安排回收：规划输入显式列出，未 resolves 报 PLAN_FORESHADOW_OVERDUE */
{
  const overdueBook = {
    meta: { title: '伏笔检验', genre: '悬疑', style: '冷峻', chapter_words: 1000, target_chapters: 2 },
    chapters: [], batches: [], master: '', rolling: null,
    bible: [{
      id: 'fs.zhubi', kind: 'foreshadowing', folder: 'foreshadowings', file: 'zhubi.md',
      data: { name: '朱笔划名', plan_resolve_chapter: 2, status: 'open' }, body: '旧账名册上的朱砂圈。',
    }],
  }
  const draftN = (n, resolves = []) => ({
    n, title: `第${n}夜查账`, goal: `第${n}章核清旧账`, opposition: `第${n}章主事拦门`,
    turn: `第${n}章发现名册新痕`, cost: `第${n}章交出抄本`, resolves,
    beats: ['起', '承', '合'], scene_types: ['查证'],
    evidence_chain: [{ clue: '名册朱圈下的旧墨', inference: '与仓簿的编号顺序相合说明有人后填', conclusion: '名册有人事后补名' }],
  })
  const overdue = validatePlanChapters(overdueBook, [draftN(1), draftN(2)], { range: { from: 1, to: 2 } })
  const overdueFinding = overdue.errors.find(item => item.code === 'PLAN_FORESHADOW_OVERDUE')
  check('到期伏笔到本批结束仍未在 resolves 登记 → PLAN_FORESHADOW_OVERDUE error（含 id/计划章/本批章）', overdueFinding?.severity === 'error' && overdueFinding.message.includes('fs.zhubi') && overdueFinding.message.includes('计划在第 2 章') && overdueFinding.message.includes('本批第 2 章'), JSON.stringify(overdue.errors.filter(item => item.code === 'PLAN_FORESHADOW_OVERDUE')))
  const fixed = validatePlanChapters(overdueBook, [draftN(1), draftN(2, ['fs.zhubi'])], { range: { from: 1, to: 2 } })
  check('在对应章 resolves 登记回收 id 后不再报伏笔超期', !fixed.errors.some(item => item.code === 'PLAN_FORESHADOW_OVERDUE'), JSON.stringify(fixed.errors.filter(item => item.code === 'PLAN_FORESHADOW_OVERDUE')))
  const planInput = plannerUser({ book: overdueBook, bible: overdueBook.bible, from: 1, to: 2 })
  check('规划输入显式列出本批到期伏笔并要求真实回收/登记 resolves、每章 resolves 不超容量', planInput.includes('## 本批到期伏笔') && planInput.includes('fs.zhubi「朱笔划名」计划第 2 章回收') && planInput.includes('resolves 数组登记该 id') && planInput.includes('本批每章 resolves 通常最多 1 条') && planInput.includes('分散到本批不同章'), planInput.slice(planInput.indexOf('## 本批到期伏笔'), planInput.indexOf('## 本批到期伏笔') + 260))
  const tightBible = ['fs.a', 'fs.b', 'fs.c'].map((id, index) => ({
    id, kind: 'foreshadowing', folder: 'foreshadowings', file: `${id}.md`,
    data: { name: `旧事${index + 1}`, plan_resolve_chapter: 2, status: 'open' },
  }))
  const tightBook = { ...overdueBook, meta: { ...overdueBook.meta, chapter_words: 1200 }, bible: tightBible }
  const crowded = validatePlanChapters(tightBook, [draftN(1), draftN(2, ['fs.a', 'fs.b', 'fs.c'])], { range: { from: 1, to: 2 } })
  const crowdedError = crowded.errors.find(item => item.code === 'PLAN_CAPACITY_EXCEEDED' && item.n === 2)
  check('短书2章×1200字有3条到期伏笔（常规总容量2）：单章堆3条报错并给临时上限2', crowdedError?.message.includes('回收伏笔 3 > 2') && crowdedError?.message.includes('临时上限为 2') && crowdedError.message.includes('超过 2 章×1 的常规总容量 2'), crowdedError?.message ?? JSON.stringify(crowded.errors.map(item => item.message)))
  const spread = validatePlanChapters(tightBook, [draftN(1, ['fs.a']), draftN(2, ['fs.b', 'fs.c'])], { range: { from: 1, to: 2 } })
  check('3条到期分散到本批两章（1+2）后不再报容量/伏笔超期', !spread.errors.some(item => ['PLAN_CAPACITY_EXCEEDED', 'PLAN_FORESHADOW_OVERDUE'].includes(item.code)), JSON.stringify(spread.errors.filter(item => ['PLAN_CAPACITY_EXCEEDED', 'PLAN_FORESHADOW_OVERDUE'].includes(item.code))))
  const tightInput = plannerUser({ book: tightBook, bible: tightBible, from: 1, to: 2 })
  check('规划输入在到期伏笔超批次容量时说明容量不足例外、可提前到较早章与临时上限2', tightInput.includes('容量不足例外') && tightInput.includes('超过 2 章 × 1 条的常规总容量 2') && tightInput.includes('本批单章临时上限为 2 条') && tightInput.includes('提前到较早章真实回收'), tightInput.slice(tightInput.indexOf('**容量不足例外**'), tightInput.indexOf('**容量不足例外**') + 220))
  const balancedBook = { ...overdueBook, meta: { ...overdueBook.meta, chapter_words: 1200 }, bible: tightBible.slice(0, 2) }
  const balancedInput = plannerUser({ book: balancedBook, bible: balancedBook.bible, from: 1, to: 2 })
  check('0.62 两条到期伏笔都排第2章、总容量刚好够（无超载例外）时，规划输入仍明确允许提前到较早章回收', balancedInput.includes('多条到期集中同章时') && balancedInput.includes('允许早于其计划回收章') && balancedInput.includes('不能全堆在计划章/末章') && !balancedInput.includes('容量不足例外'), balancedInput.slice(balancedInput.indexOf('**多条到期集中同章时**'), balancedInput.indexOf('**多条到期集中同章时**') + 200))
  const balancedCrowded = validatePlanChapters(balancedBook, [draftN(1), draftN(2, ['fs.a', 'fs.b'])], { range: { from: 1, to: 2 } })
  const balancedError = balancedCrowded.errors.find(item => item.code === 'PLAN_CAPACITY_EXCEEDED' && item.n === 2)
  const balancedSpread = validatePlanChapters(balancedBook, [draftN(1, ['fs.a']), draftN(2, ['fs.b'])], { range: { from: 1, to: 2 } })
  check('0.62 两条到期堆第2章超容量→错误提示可提前到较早章；分摊1+1后通过', balancedError?.message.includes('回收伏笔 2 > 1') && balancedError.message.includes('可提前到本批较早章真实回收并登记较早章的 resolves') && !balancedSpread.errors.some(item => ['PLAN_CAPACITY_EXCEEDED', 'PLAN_FORESHADOW_OVERDUE'].includes(item.code)), balancedError?.message ?? JSON.stringify(balancedSpread.errors.map(item => item.message)))
}

/* 37. 0.57 到期伏笔体检边界：计划回收章即检查；章纲已登记但正文未点名单独提示 */
{
  const pendingBook = (withFinalResolve, includeFinal = true) => {
    const chapters = [{
      n: 1, title: '第一夜', hasMain: true, words: 1500,
      mainText: '# 第1章\n\n雨落在瓦上。'.repeat(10), outline: { ch: 1, title: '第一夜', seam_open: '开场', seam_close: '收束', uses: [], plants: [], resolves: [] },
    }]
    if (includeFinal) chapters.push({
      n: 2, title: '第二夜', hasMain: true, words: 1500,
      mainText: '# 第2章\n\n他推开门，雨声更密了。'.repeat(10),
      outline: { ch: 2, title: '第二夜', seam_open: '收束', seam_close: '门关上', uses: [], plants: [], resolves: withFinalResolve ? ['fs.pending'] : [] },
    })
    return {
      dir: 'x', meta: { title: '伏笔体检', genre: '悬疑', style: '冷峻', target_words: 3000, target_chapters: 2, chapter_words: 1500 },
      bible: [
        { id: 'fs.late', kind: 'foreshadowing', folder: 'foreshadowings', file: 'late.md', data: { name: '迟到钥匙', status: '待埋', plan_resolve_chapter: 2 }, body: '一把迟到钥匙。' },
        { id: 'fs.pending', kind: 'foreshadowing', folder: 'foreshadowings', file: 'pending.md', data: { name: '铃响又停', status: '待埋', plan_resolve_chapter: 2 }, body: '远处铃响又停。' },
      ],
      chapters, batches: [], rolling: null, rollingVolume: null, master: '', arc: null, idea: null, storySoFar: '', seed: '',
    }
  }
  const early = healthReport(pendingBook(false, false))
  check('计划第2章回收的伏笔在只定稿到第1章时还不报到期', !early.findings.some(item => ['FORESHADOW_OVERDUE', 'FORESHADOW_OUTLINE_ONLY'].includes(item.code)), JSON.stringify(early.findings.filter(item => ['FORESHADOW_OVERDUE', 'FORESHADOW_OUTLINE_ONLY'].includes(item.code))))
  const due = healthReport(pendingBook(false, true))
  const overdue = due.findings.find(item => item.code === 'FORESHADOW_OVERDUE' && item.scope === 'fs.late')
  const resolvedPlan = healthReport(pendingBook(true, true))
  const outlineOnly = resolvedPlan.findings.find(item => item.code === 'FORESHADOW_OUTLINE_ONLY' && item.scope === 'fs.pending')
  check('定稿已到计划回收章（等于最后章）仍未 resolves → FORESHADOW_OVERDUE warn', overdue?.severity === 'warn' && /计划在 ch002 回收/u.test(overdue.message) && /现在已到 ch002/u.test(overdue.message), overdue?.message ?? '')
  check('章纲已登记 resolves 但正文未点名卡 → FORESHADOW_OUTLINE_ONLY warn（不再混作完全没回收）', outlineOnly?.severity === 'warn' && outlineOnly.message.includes('章纲第 2 章已登记 resolves') && outlineOnly.message.includes('正文还没点名伏笔「铃响又停」') && outlineOnly.message.includes('卡状态仍「待埋」') && !resolvedPlan.findings.some(item => item.code === 'FORESHADOW_OVERDUE' && item.scope === 'fs.pending'), outlineOnly?.message ?? JSON.stringify(resolvedPlan.findings.filter(item => item.scope === 'fs.pending')))
}

/* 38. 0.58 短书世界生成伏笔预算与计划回收章分散 */
{
  const shortPlan = worldPlan({ title: '短书', genre: '悬疑', style: '冷峻', target_words: 2400, target_chapters: 2, chapter_words: 1200 })
  const threePlan = worldPlan({ title: '三章书', genre: '悬疑', style: '冷峻', target_words: 3600, target_chapters: 3, chapter_words: 1200 })
  const sixPlan = worldPlan({ title: '六章书', genre: '悬疑', style: '冷峻', target_words: 9000, target_chapters: 6, chapter_words: 1500 })
  const onePlan = worldPlan({ title: '一章书', genre: '悬疑', style: '冷峻', target_words: 1200, target_chapters: 1, chapter_words: 1200 })
  check('短书世界伏笔数量按总章数×单章回收容量封顶：2章×1200→2；3章×1200→2–3；6章×1500→2–3；1章→1', shortPlan.links.foreshadowings === '2' && threePlan.links.foreshadowings === '2–3' && sixPlan.links.foreshadowings === '2–3' && onePlan.links.foreshadowings === '1', JSON.stringify([shortPlan.links, threePlan.links, sixPlan.links, onePlan.links]))
  const shortPrompt = worldLinksUser({
    meta: { title: '短书', chapter_words: 1200 }, chapters: 2,
    counts: { relationships: '2–3', sublines: '1', foreshadowings: shortPlan.links.foreshadowings },
  })
  const longPrompt = worldLinksUser({
    meta: { title: '长书', chapter_words: 1500 }, chapters: 6,
    counts: { relationships: '2–3', sublines: '1', foreshadowings: sixPlan.links.foreshadowings },
  })
  check('世界 links 提示要求伏笔计划章分散且每章不超容量，并给出 2章×1=2 / 6章×2=12 的总预算', shortPrompt.includes('伏笔 2 个') && shortPrompt.includes('不要多个都排在最后一章') && shortPrompt.includes('每章最多安排 1 条计划回收') && shortPrompt.includes('全书伏笔总数不要超过 2 章 × 1 条 = 2') && longPrompt.includes('每章最多安排 2 条计划回收') && longPrompt.includes('全书伏笔总数不要超过 6 章 × 2 条 = 12'), `${shortPrompt.slice(shortPrompt.indexOf('## 任务'))} / ${longPrompt.slice(longPrompt.indexOf('每章最多'), longPrompt.indexOf('每章最多') + 70)}`)
}

/* 39. 0.59 短书世界伏笔确定性封顶：提示之外，多生成的伏笔不落卡并报告 dropped */
{
  const generated = [
    { id: 'fs.one', name: '一号伏笔' }, { id: 'fs.two', name: '二号伏笔' }, { id: 'fs.extra', name: '多余伏笔' },
  ]
  const short = fitForeshadowBudget(generated, { chapters: 2, chapterWords: 1200 })
  check('短书2章×1200字总槽位2：生成3个伏笔只保留前2个，第3个进入dropped并报告limit', short.limit === 2 && short.items.map(item => item.id).join(',') === 'fs.one,fs.two' && short.dropped.length === 1 && short.dropped[0].id === 'fs.extra', JSON.stringify({ limit: short.limit, kept: short.items.map(item => item.id), dropped: short.dropped.map(item => item.id) }))
  const three = fitForeshadowBudget(generated, { chapters: 3, chapterWords: 1200 })
  const long = fitForeshadowBudget(generated, { chapters: 13, chapterWords: 1200 })
  const fallback = fitForeshadowBudget(generated, { chapters: 2, chapterWords: 0 })
  const bad = fitForeshadowBudget(null, { chapters: 2, chapterWords: 1200 })
  check('槽位足够或非层0不裁剪；未定字数按默认容量(2)不误裁；空输入安全', three.items.length === 3 && three.dropped.length === 0 && long.items.length === 3 && long.dropped.length === 0 && fallback.items.length === 3 && fallback.dropped.length === 0 && bad.items.length === 0 && bad.dropped.length === 0, JSON.stringify({ three: three.limit, long: long.limit, fallback: fallback.limit, bad }))
}

console.log(`\n${passed}/${total} passed`)
await rm(base, { recursive: true, force: true }).catch(() => {})
if (passed !== total) process.exitCode = 1
