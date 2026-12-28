/**
 * 0.40 生命周期/传输/上下文回归（不联网）。
 * 覆盖：输出截断与预算、审校新鲜度/回退/世界 epoch、版本级字数目标、
 * 返修短稿口径、维护策略指纹、滚动摘要失败重试、facts 重定稿淘汰、
 * 审核式 staged 失败重试、角色视界覆盖缺口/依赖链、pinned 完整性与手记尾部。
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS } from '../index.js'
import { Forge } from '../lib/pipeline.js'
import { scaffoldBook, writeBibleCard, writeChapterOutline, readBookMeta, writeBookMeta, readBible, collectBook, readChapterSet, textHash } from '../lib/book.js'
import { countWords } from '../lib/util.js'
import { createLlm } from '../lib/llm.js'
import { reviewFreshness } from '../lib/review-freshness.js'
import { finalizeGuard } from '../lib/gates.js'
import { reviseSystem, reviseUser, plannerUser } from '../lib/prompts.js'
import { buildContextPack } from '../lib/context.js'
import { manifestFromPack } from '../lib/context-bus.js'
import { loadMindRoster, loadMindBrief, applyMindObservations, readMindFile } from '../lib/minds.js'
import { readMaintenance, pendingMaintenance, ensureMaintenance } from '../lib/maintenance.js'
import { archiveWorldDependencies, readFacts } from '../lib/world.js'
import { readWorldEpoch, rotateWorldEpoch } from '../lib/world-epoch.js'
import { readPerformanceBrief } from '../lib/performance.js'
import { addPending, listPending } from '../lib/pending.js'
import { readTextOr, writeTextAtomic } from '../lib/util.js'

let passed = 0
let total = 0
function check(name, condition, detail = '') {
  total += 1
  if (condition) passed += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${name}${condition ? '' : ` — ${detail}`}`)
}

const base = await mkdtemp(join(tmpdir(), 'novel-lifecycle-'))
const passReview = { overall: 'pass', verdicts: { consistency: 'pass', seam: 'pass', prose: 'pass', pace: 'pass', continuity: 'pass' }, issues: [], highlights: [] }
const VALID_SUMMARY = '1. 剧情进展：沈砚守住旧街的账本，雨停之前没有离开柜台。\n2. 人物状态变化：沈砚仍守着旧街。\n3. 伏笔：账本最后一页还没有找回。\n4. 给下一批写手的提醒：别让他空手离开。'

function makeText(marker = '', desired = 1100, chapter = 1) {
  let body = `# 第${chapter}章 · 雨夜\n\n`
  let count = 0
  while (countWords(body) < desired) {
    const prefix = marker && count === 0 ? `【${marker}】` : ''
    body += `${prefix}雨落在旧街的青瓦上，沈砚把账本压在柜台边，抬头看了一眼门口。\n\n`
    count += 1
  }
  return body.trim()
}

function createFake({ writerText = makeText(), reviewValue = passReview, factsQueue = [], rollingTexts = [], defaultRolling = VALID_SUMMARY } = {}) {
  const state = { calls: [], writerText, reviewValue, factsQueue: [...factsQueue], rollingTexts: [...rollingTexts], defaultRolling, factsCalls: 0 }
  const llm = {
    async complete(params) {
      state.calls.push({ method: 'complete', label: params.label, system: params.system, user: params.user, maxTokens: params.maxTokens })
      let text = typeof state.writerText === 'function' ? state.writerText(params) : state.writerText
      if (String(params.label ?? '').startsWith('rolling')) {
        text = state.rollingTexts.length > 0 ? state.rollingTexts.shift() : state.defaultRolling
        if (typeof text === 'function') text = text(params)
      }
      return { text, usage: { inputTokens: 1, outputTokens: 1 } }
    },
    async completeJson(params) {
      state.calls.push({ method: 'completeJson', label: params.label, system: params.system, user: params.user, maxTokens: params.maxTokens })
      const label = String(params.label ?? '')
      if (label.startsWith('facts-')) {
        state.factsCalls += 1
        if (state.factsQueue.length === 0) throw new Error(`facts queue empty for ${label}`)
        return { value: state.factsQueue.shift(), raw: { provider: 'fake', model: 'fake-1' } }
      }
      if (label.startsWith('review-')) return { value: state.reviewValue, raw: { provider: 'fake', model: 'fake-1' } }
      if (label.startsWith('character-')) return { value: { intent: '看门口', action: '按住账本', speech: '谁', inner: '别出声', risk: '' }, raw: { provider: 'fake', model: 'fake-1' } }
      throw new Error(`unexpected completeJson label ${label}`)
    },
    setEventHook() {},
    setBudgetCheck() {},
  }
  return { llm, state }
}

async function makeBook(name, {
  mode = 'auto',
  tuning = { facts_writeback: false, character_minds: false, character_performance: false },
  chapterWords = 1200,
  targetTerms = 6000,
  targetChapters = 6,
  outline = true,
  locations = false,
  cards = {},
  fakeOptions = {},
  config = {},
} = {}) {
  const dir = join(base, name)
  await scaffoldBook({ dir, title: '生命周期测试', genre: '悬疑', style: '冷峻克制', targetWords: targetTerms, chapterWords, premise: '修表匠在雨夜发现账本少了一页。', mode })
  await writeBibleCard(dir, {
    kind: 'characters',
    id: 'char.shen',
    data: { name: '沈砚', importance: 'protagonist', aliases: [], ...(locations ? { location: 'loc.a' } : {}) },
    body: '\n## 性格\n\n话少，先看东西再看人。\n',
  })
  if (cards.aheng) {
    await writeBibleCard(dir, { kind: 'characters', id: 'char.aheng', data: { name: '阿蘅', importance: 'antagonist', aliases: [] }, body: '\n## 性格\n\n站在门口，先问别人要什么。\n' })
  }
  if (locations) {
    await writeBibleCard(dir, { kind: 'locations', id: 'loc.a', data: { name: '旧街', type: 'region', terrain: '城镇' }, body: '\n旧街。\n' })
    await writeBibleCard(dir, { kind: 'locations', id: 'loc.b', data: { name: '码头', type: 'site', parent: 'loc.a' }, body: '\n码头。\n' })
  }
  if (cards.foreshadowing) {
    await writeBibleCard(dir, { kind: 'foreshadowing', id: 'fs.page', data: { name: '撕掉的账页', status: '待回收', plan_resolve_chapter: 5 }, body: '\n## 回收方式\n\n当众翻出账页。\n' })
  }
  const meta = await readBookMeta(dir)
  meta.target_chapters = targetChapters
  meta.tuning = { ...(meta.tuning ?? {}), ...tuning }
  await writeBookMeta(dir, meta)
  if (outline) {
    await writeChapterOutline(dir, {
      ch: 1, title: '雨夜', goal: '把账本留在铺里', opposition: '阿蘅挡在门口', turn: '雨落下来', cost: '他交出了钥匙',
      seam_open: '沈砚站在门口，阿蘅把账本抱在胸前。', seam_close: '沈砚把钥匙放在柜台上，走进雨里。',
      uses: ['char.shen'], plants: [], resolves: [], body: '# 雨夜\n\n## 本章梗概\n\n沈砚和阿蘅在门口对峙。\n',
    })
  }
  const fake = createFake(fakeOptions)
  const configFull = { ...DEFAULTS, provider: 'fake', model: 'fake-1', characterPerformance: false, characterMinds: true, factsWriteback: true, retryDelaysMs: [1, 1, 1], ...config }
  const forge = new Forge({ ctx: {}, config: configFull, llm: fake.llm })
  return { dir, forge, fake, meta, configFull }
}

async function writeMain(dir, n, text) {
  const folder = join(dir, 'chapters', `.ch${String(n).padStart(3, '0')}`)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'main.md'), `${String(text).trimEnd()}\n`, 'utf8')
}

function streamCtx(streamFactory) {
  return { llm: { stream: streamFactory } }
}

/* 1. 审校新鲜度：回退目标、缺失指纹 fail-closed、世界 epoch */
{
  const report = {
    overall: 'pass', verdicts: {}, issues: [], text_hash: 't', outline_hash: 'o', reviewer_version: 'v',
    reviewer_model: 'default/ok', reviewer_target: 'go/A', reviewer_fallback_from: 'go/A',
  }
  const same = reviewFreshness(report, { textHash: 't', outlineHash: 'o', reviewerVersion: 'v', reviewerModel: 'go/A' })
  const changed = reviewFreshness(report, { textHash: 't', outlineHash: 'o', reviewerVersion: 'v', reviewerModel: 'go/B' })
  check('审校回退默认模型但请求目标未变：仍 fresh', same.fresh === true && same.modelStale === false, JSON.stringify(same))
  check('本书指定审校目标真的变了：modelStale', changed.modelStale === true && changed.fresh === false, JSON.stringify(changed))
  const legacyFallback = reviewFreshness({ ...report, reviewer_target: undefined }, { textHash: 't', outlineHash: 'o', reviewerVersion: 'v', reviewerModel: 'go/A' })
  check('旧报告只有 reviewer_fallback_from 也能按请求目标判定', legacyFallback.fresh === true, JSON.stringify(legacyFallback))
  const missing = reviewFreshness({ overall: 'pass', reviewer_version: 'v' }, { textHash: 't', outlineHash: 'o', reviewerVersion: 'v' })
  check('旧报告缺正文/章纲指纹：fail-closed 过期', missing.textStale === true && missing.outlineStale === true && missing.fresh === false, JSON.stringify(missing))
  const epoch = reviewFreshness({ ...report, world_epoch: 'old' }, { textHash: 't', outlineHash: 'o', reviewerVersion: 'v', reviewerModel: 'go/A', worldEpoch: 'new' })
  const noEpoch = reviewFreshness(report, { textHash: 't', outlineHash: 'o', reviewerVersion: 'v', reviewerModel: 'go/A', worldEpoch: 'new' })
  check('世界重做后旧报告/无 epoch 报告都过期', epoch.worldStale === true && noEpoch.worldStale === true && epoch.fresh === false)
  const guard = finalizeGuard({
    text: makeText('门', 60), review: { ...report, text_hash: textHash(makeText('门', 60)), reviewer_model: 'default/ok', reviewer_target: 'go/A' },
    outline: { title: '雨夜' }, rules: {}, requireReview: true, hash: textHash(makeText('门', 60)), outlineHash: 'o', reviewerVersion: 'v', reviewerModel: 'go/A', worldEpoch: 'new', seam: [],
  })
  check('定稿门：世界 epoch 不匹配拦下', guard.pass === false && guard.reasons.some(reason => reason.includes('世界设定重做')), JSON.stringify(guard.reasons))
}

/* 2. 模型层：截断输出不冒充成功；JSON 重试提高预算；预算拒绝真降额；上下文越窗不重试/不换模型 */
{
  const calls = []
  let mode = 'truncate-once'
  const llm = createLlm({
    llm: {
      async *stream(options) {
        calls.push({ maxTokens: options.maxTokens, model: options.model })
        const system = String(options.system ?? '')
        if (mode === 'truncate-once') {
          if (calls.length === 1) {
            yield { type: 'text-delta', index: 0, text: '半截正文' }
            yield { type: 'finish', reason: { kind: 'length' } }
            return
          }
          yield { type: 'text-delta', index: 0, text: '完整成品' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (mode === 'truncate-always') {
          yield { type: 'text-delta', index: 0, text: '还是半截' }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
          return
        }
        if (mode === 'bad-json') {
          yield { type: 'text-delta', index: 0, text: system ? 'not json at all' : 'not json' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (mode === 'context') throw new Error('CONTEXT_WINDOW_EXCEEDED: prompt is too large')
        if (mode === 'budget') {
          if (Number(options.maxTokens) > 4096) throw new Error('400 invalid max_tokens: value too large')
          yield { type: 'text-delta', index: 0, text: '降预算后成功' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      },
    },
  }, { provider: 'fake', model: 'fake-1', retryDelaysMs: [] }, () => {})
  const first = await llm.complete({ system: 'x', user: 'y', maxTokens: 500 })
  check('半截输出（finish=length）自动升预算重试并采用完整成品', first.text === '完整成品' && calls.length === 2 && calls[1].maxTokens > calls[0].maxTokens, JSON.stringify({ first: first.text, calls }))
  calls.length = 0
  mode = 'truncate-always'
  let truncError = null
  let truncResult = null
  try { truncResult = await llm.complete({ system: 'x', user: 'y', maxTokens: 500 }) } catch (error) { truncError = error }
  check('持续截断：抛 TRUNCATED_OUTPUT，不返回半截', truncResult === null && truncError?.code === 'TRUNCATED_OUTPUT' && calls.length === 2, JSON.stringify({ code: truncError?.code, calls }))
  calls.length = 0
  mode = 'bad-json'
  let jsonError = null
  try { await llm.completeJson({ system: 'x', user: 'y', maxTokens: 1200 }) } catch (error) { jsonError = error }
  check('JSON 解析失败重试时提高 maxTokens', jsonError?.code === 'BAD_JSON' && calls.length === 2 && calls[1].maxTokens > calls[0].maxTokens, JSON.stringify({ code: jsonError?.code, calls }))
  calls.length = 0
  mode = 'context'
  let contextError = null
  try { await llm.complete({ system: 'x', user: 'y', maxTokens: 500, target: { provider: 'explicit', model: 'm' } }) } catch (error) { contextError = error }
  check('上下文越窗：只调用一次、不回退默认模型', contextError !== null && calls.length === 1, JSON.stringify({ calls, message: contextError?.message }))
  calls.length = 0
  mode = 'budget'
  const budgetResult = await llm.complete({ system: 'x', user: 'y', maxTokens: 8000 })
  check('模型拒绝过大 max_tokens：下一次真的降到 4096 以下', budgetResult.text === '降预算后成功' && calls.length === 2 && calls[1].maxTokens < calls[0].maxTokens && calls[1].maxTokens <= 4096, JSON.stringify(calls))
}

/* 3. 版本级目标字数：重写继承、作者手写可设、旧版按自己的目标审/定稿 */
{
  const { dir, forge, fake } = await makeBook('word-target')
  fake.state.writerText = makeText('第一版', 700)
  const v1 = await forge.writeChapter(dir, 1, { targetWords: 600 })
  fake.state.writerText = makeText('重写', 700)
  const rewritten = await forge.rewriteChapter(dir, 1, { instruction: '换一个说法重写' })
  fake.state.writerText = makeText('手写', 1100)
  const saved = await forge.saveDraft(dir, 1, makeText('手写', 1100), { targetWords: 1200 })
  const ledger = JSON.parse(await readFile(join(dir, 'ledger', 'word-targets.json'), 'utf8'))
  check('重写不传 targetWords：继承本章自定义 600，而非回落书级 1200', v1.targetWords === 600 && rewritten.targetWords === 600 && rewritten.scan.issues.every(item => item.code !== 'TOO_SHORT_TARGET' && item.code !== 'TOO_LONG'), JSON.stringify({ v1: v1.targetWords, rewritten: rewritten.targetWords, scan: rewritten.scan.issues.map(i => i.code) }))
  check('版本级台账：v1/v2=600，作者手写 v3=1200', ledger.chapters?.['1']?.v1 === 600 && ledger.chapters?.['1']?.v2 === 600 && ledger.chapters?.['1']?.v3 === 1200, JSON.stringify(ledger))
  const reviewV3 = await forge.reviewChapter(dir, 1, { version: 'v3' })
  // 定稿门读“最近一次审校”：旧版本要定稿，必须让最近一次审校正好针对它。
  const reviewV1 = await forge.reviewChapter(dir, 1, { version: 'v1' })
  check('审校 v1 按 600 判（700 字不报 TOO_SHORT_TARGET），审校 v3 按 1200 判', !(reviewV1.scan?.issues ?? []).some(item => item.code === 'TOO_SHORT_TARGET') && !(reviewV3.scan?.issues ?? []).some(item => item.code === 'TOO_SHORT_TARGET'), JSON.stringify({ v1: reviewV1.scan?.issues?.map(i => i.code), v3: reviewV3.scan?.issues?.map(i => i.code), versions: [rewritten.version, saved.version] }))
  const final = await forge.finalizeChapter(dir, 1, { version: 'v1' })
  const set = await readChapterSet(dir, 1)
  check('用 v1 定稿：按 v1 的 600 目标过门，meta.word_target 写 600', final.ok === true && set.wordTarget === 600, JSON.stringify({ ok: final.ok, reasons: final.reasons, wordTarget: set.wordTarget }))
}

/* 4. 返修短稿口径：目标/下限/上限写进 system+user，不再与“扩写通道”打架 */
{
  const shortSystem = reviseSystem({ targetWords: 2500, currentWords: 700, minWords: 2125, maxWords: 2875, expandingShort: true })
  const shortUser = reviseUser({ chapter: 1, outline: {}, currentText: makeText('短稿', 700), issues: [{ problem: '补足节拍' }], extraInstruction: '', previousTail: '', targetWords: 2500, currentWords: 700, minWords: 2125, maxWords: 2875, expandingShort: true })
  check('短稿返修：提示给出当前 700/目标 2500/下限 2125/上限 2875', shortSystem.includes('2500') && shortSystem.includes('2125') && shortSystem.includes('2875') && shortUser.includes('当前原稿 700 字') && shortUser.includes('2125') && shortUser.includes('2875'), shortSystem.slice(0, 260))
  check('短稿返修不再无条件要求“必须在原稿 90%–110%”“不得超过原稿 110%”', !shortSystem.includes('必须在原稿的 90%–110%') && !shortSystem.includes('修改后的字数不得超过原稿的 110%'), shortSystem.slice(0, 360))
  const normalSystem = reviseSystem({ targetWords: 2500, currentWords: 2400, minWords: 2125, maxWords: 2875, expandingShort: false })
  check('非短稿返修仍要求约 90%–110%', normalSystem.includes('90%–110%') && normalSystem.includes('不得超过原稿的 110%'))
}

/* 5. 滚动摘要太短不能静默 done：记 failed/pending，resume 重试成功 */
{
  const { dir, forge, fake } = await makeBook('rolling-retry', { targetChapters: 1, fakeOptions: { rollingTexts: ['太短'] } })
  await forge.saveDraft(dir, 1, makeText('摘', 1100))
  await forge.reviewChapter(dir, 1)
  const fin = await forge.finalizeChapter(dir, 1)
  const after = await forge.afterFinalize(dir, 1)
  const marker = (await readMaintenance(dir)).chapters['1']
  const pending1 = await pendingMaintenance(dir)
  check('首轮摘要过短：rollingError 明确、marker=failed、维护仍 pending', fin.ok === true && Boolean(after.rollingError) && marker.rolling === 'failed' && pending1.some(item => item.n === 1), JSON.stringify({ after, marker }))
  check('摘要过短时没有写入 rolling.md', (await readTextOr(join(dir, 'outline', 'rolling.md'), null)) === null)
  fake.state.rollingTexts.push(VALID_SUMMARY)
  const resumed = await forge.resumeMaintenance(dir)
  const marker2 = (await readMaintenance(dir)).chapters['1']
  const rollingText = await readTextOr(join(dir, 'outline', 'rolling.md'), '')
  const story = await readTextOr(join(dir, 'outline', 'story-so-far.md'), '')
  check('resumeMaintenance 重试摘要成功：rolling done + rolling/story-so-far 落盘', resumed.remaining === 0 && marker2.status === 'done' && marker2.rolling === 'done' && rollingText.includes('沈砚守住旧街') && story.includes('旧街'), JSON.stringify({ resumed, marker2, rolling: rollingText.slice(0, 60), story: story.slice(0, 60) }))
}

/* 5b. 0.43 卷级摘要独立维护：rolling 已 done，卷摘要失败仍留 pending，resume 只重试卷摘要 */
{
  const { dir, forge, fake } = await makeBook('volume-retry', {
    targetTerms: 320000, chapterWords: 2500, targetChapters: 125,
    fakeOptions: { rollingTexts: [VALID_SUMMARY, '太短'] },
  })
  for (let n = 1; n <= 125; n += 1) await writeMain(dir, n, `# 第${n}章 · 测\n\n旧街雨停，账本页码还在，沈砚仍守在柜台边。\n`)
  const after = await forge.afterFinalize(dir, 125)
  const marker = (await readMaintenance(dir)).chapters['125']
  const pending1 = await pendingMaintenance(dir)
  check('长篇卷摘要过短：rolling=done 但 volume=failed，维护 pending（不被吞成一次性事件）', Boolean(after.rollingVolumeError) && marker.rolling === 'done' && marker.volume === 'failed' && marker.status === 'pending' && pending1.some(item => item.n === 125), JSON.stringify({ after, marker, pending: pending1.map(item => item.n) }))
  const resumed = await forge.resumeMaintenance(dir)
  const marker2 = (await readMaintenance(dir)).chapters['125']
  const volumeText = await readTextOr(join(dir, 'outline', 'rolling-volume.md'), '')
  const rollingCalls = fake.state.calls.filter(call => call.label === 'rolling').length
  const volumeCalls = fake.state.calls.filter(call => call.label === 'rolling-volume').length
  check('resumeMaintenance 只重试失败的卷摘要：volume done、维护清零、不重跑滚动摘要', resumed.remaining === 0 && marker2.volume === 'done' && marker2.status === 'done' && rollingCalls === 1 && volumeCalls === 2 && volumeText.includes('沈砚守住旧街'), JSON.stringify({ resumed, marker2, rollingCalls, volumeCalls, volumeText: volumeText.slice(0, 60) }))
}

/* 6. 维护策略指纹：开关关闭时定稿，打开后同文重定稿会补跑 facts/minds */
{
  const { dir, forge, fake } = await makeBook('maintenance-policy')
  await forge.saveDraft(dir, 1, makeText('同文', 1100))
  await forge.reviewChapter(dir, 1)
  await forge.finalizeChapter(dir, 1)
  const first = await forge.afterFinalize(dir, 1)
  const marker1 = (await readMaintenance(dir)).chapters['1']
  check('facts/minds 全关：首轮维护 skipped；覆盖水位记 gap', first.pendingMaintenance === false && marker1.facts === 'skipped' && marker1.policy === 'facts:0;minds:0', JSON.stringify({ first, marker1 }))
  const cov1 = JSON.parse(await readTextOr(join(dir, 'ledger', 'mind-coverage.json'), '{}'))
  check('覆盖水位：开关关闭的定稿章标 gap（不是 current）', cov1.chapters?.['1']?.status === 'gap', JSON.stringify(cov1))
  const meta = await readBookMeta(dir)
  meta.tuning = { ...(meta.tuning ?? {}), facts_writeback: true, character_minds: true, character_performance: false }
  await writeBookMeta(dir, meta)
  fake.state.factsQueue.push({ minds: [{ who: 'char.shen', goal: '重开后的新目标', learned: [{ text: '雨停之后有人敲门' }] }] })
  const again = await forge.finalizeChapter(dir, 1)
  const second = await forge.afterFinalize(dir, 1)
  const marker2 = (await readMaintenance(dir)).chapters['1']
  const mind = await readMindFile(dir, 'char.shen')
  const cov2 = JSON.parse(await readTextOr(join(dir, 'ledger', 'mind-coverage.json'), '{}'))
  check('打开开关后同文重新定稿：因策略指纹变化重跑 facts/minds', again.ok === true && fake.state.factsCalls === 1 && second.pendingMaintenance === false && marker2.facts === 'done' && marker2.policy === 'facts:1;minds:1', JSON.stringify({ factsCalls: fake.state.factsCalls, second, marker2 }))
  check('重跑写入视界并清掉 gap：freshness=covered，条目含新目标', mind.chapters?.['1']?.goal === '重开后的新目标' && cov2.chapters?.['1']?.status === 'covered', JSON.stringify({ chapters: mind.chapters, coverage: cov2 }))
}

/* 7. 同章重定稿淘汰旧 facts：可回滚的 rollback；后章占有字段则只 supersede；旧言行史行清理；旧 pending 自动作废 */
{
  const { dir, forge, fake } = await makeBook('facts-retire', { locations: true, config: { characterMinds: false, factsWriteback: true } })
  await writeMain(dir, 1, makeText('第一版正文', 700))
  fake.state.factsQueue.push(
    { moves: [{ who: 'char.shen', to: 'loc.b', evidence: '他去了码头' }], log: [{ who: 'char.shen', note: '第一版言行' }] },
    { minds: [], log: [] },
  )
  await forge.writeBackFacts(dir, 1)
  let card = (await readBible(dir, { includeBody: true })).find(item => item.id === 'char.shen')
  check('旧版 facts 生效：沈砚到了码头且言行史写入', card?.data?.location === 'loc.b' && String(card?.body ?? '').includes('第一版言行'), JSON.stringify({ location: card?.data?.location, body: String(card?.body ?? '').slice(-120) }))
  await writeMain(dir, 1, makeText('第二版正文', 760))
  await forge.writeBackFacts(dir, 1)
  card = (await readBible(dir, { includeBody: true })).find(item => item.id === 'char.shen')
  const facts = await readFacts(dir)
  const old = facts.find(entry => entry.chapter === 1 && entry.field === 'location')
  check('新版无移动：旧位置已回滚(码头→旧街) 且旧账目标 superseded', card?.data?.location === 'loc.a' && old?.superseded === true && old?.supersededReason === 'rolled-back', JSON.stringify({ location: card?.data?.location, old }))
  check('新版没再写 log：旧版该章言行史行不再残留', !String(card?.body ?? '').includes('第一版言行'), String(card?.body ?? '').slice(-160))

  const later = await makeBook('facts-later', { locations: true, config: { characterMinds: false, factsWriteback: true } })
  await writeMain(later.dir, 1, makeText('A', 700))
  later.fake.state.factsQueue.push({ moves: [{ who: 'char.shen', to: 'loc.b', evidence: '第1章去了码头' }] })
  await later.forge.writeBackFacts(later.dir, 1)
  await writeMain(later.dir, 2, makeText('B', 720, 2))
  later.fake.state.factsQueue.push({ moves: [{ who: 'char.shen', to: 'loc.a', evidence: '第2章回到旧街' }] })
  await later.forge.writeBackFacts(later.dir, 2)
  await writeMain(later.dir, 1, makeText('A2', 760))
  later.fake.state.factsQueue.push({ minds: [] })
  await later.forge.writeBackFacts(later.dir, 1)
  const laterCard = (await readBible(later.dir, { includeBody: true })).find(item => item.id === 'char.shen')
  const laterFacts = await readFacts(later.dir)
  const superseded = laterFacts.find(entry => entry.chapter === 1 && entry.field === 'location')
  check('第2章已占同字段：重定稿第1章只 supersede 旧事实，不把卡片从第2章状态错误回滚', laterCard?.data?.location === 'loc.a' && superseded?.superseded === true && superseded?.supersededReason === 'later-chapter-owns-field', JSON.stringify({ location: laterCard?.data?.location, superseded }))

  const pendingBook = await makeBook('facts-pending', { mode: 'review', cards: { aheng: true } })
  await writeMain(pendingBook.dir, 1, makeText('待确认A', 740))
  pendingBook.fake.state.factsQueue.push({ status: [{ who: 'char.shen', to: '已故', evidence: '旧版' }] }, { minds: [] })
  await pendingBook.forge.writeBackFacts(pendingBook.dir, 1)
  let allPending = await listPending(pendingBook.dir, { status: 'all' })
  const oldPending = allPending.find(item => item.gate === 'facts')
  await writeMain(pendingBook.dir, 1, makeText('新稿无重大', 780))
  await pendingBook.forge.writeBackFacts(pendingBook.dir, 1)
  allPending = await listPending(pendingBook.dir, { status: 'all' })
  const oldAfter = allPending.find(item => item.id === oldPending?.id)
  const openFacts = (await listPending(pendingBook.dir)).filter(item => item.gate === 'facts')
  const pendingCard = (await readBible(pendingBook.dir, { includeBody: false })).find(item => item.id === 'char.shen')
  check('新提取无 major：旧版 fact 待确认也自动作废，不留在收件箱误导作者', oldAfter?.status === 'redone' && openFacts.length === 0 && pendingCard?.data?.status !== '已故', JSON.stringify({ status: oldAfter?.status, openFacts: openFacts.length, card: pendingCard?.data?.status }))
}

/* 8. 审核式 staged 批准：视界写失败进维护重试；之后只重试提交（不再调事实模型）；成功后覆盖水位 covered */
{
  const { dir, forge, fake } = await makeBook('staged-retry', {
    mode: 'review',
    cards: { aheng: true },
    tuning: { facts_writeback: true, character_minds: true, character_performance: false },
    config: { factsWriteback: true, characterMinds: true },
  })
  await forge.saveDraft(dir, 1, makeText('待确认', 1100))
  await forge.reviewChapter(dir, 1)
  await forge.finalizeChapter(dir, 1)
  fake.state.factsQueue.push({
    status: [{ who: 'char.shen', to: '已故', evidence: '他倒在门口' }],
    minds: [{ who: 'char.shen', goal: '临终前守住账本', learned: [{ text: '门外的脚步停了' }] }],
  })
  await forge.afterFinalize(dir, 1)
  const pending = (await listPending(dir)).find(item => item.gate === 'facts')
  check('审核式重大变更：等待确认期间覆盖水位标 pending', Boolean(pending) && JSON.parse(await readTextOr(join(dir, 'ledger', 'mind-coverage.json'), '{}')).chapters?.['1']?.status === 'pending')
  // 让角色视界写入失败：character-minds 位置被普通文件占住
  await writeFile(join(dir, 'ledger', 'character-minds'), 'blocked', 'utf8')
  const approved = await forge.approve(dir, pending.id, { decision: 'approve' })
  const marker1 = (await readMaintenance(dir)).chapters['1']
  const pendingMaint = await pendingMaintenance(dir)
  check('批准时视界写入失败：approve 返回 mindsError/maintenancePending，marker 记 failed+stagedRetry', approved.effect?.stagedApplied === true && Boolean(approved.effect?.mindsError) && approved.effect?.maintenancePending === true && marker1.facts === 'failed' && Boolean(marker1.stagedRetry), JSON.stringify({ effect: approved.effect, marker1 }))
  check('视界失败时该章仍在维护待补队列', pendingMaint.some(item => item.n === 1 && item.facts === 'failed'), JSON.stringify(pendingMaint))
  await rm(join(dir, 'ledger', 'character-minds'), { force: true })
  const resumed = await forge.resumeMaintenance(dir)
  const marker2 = (await readMaintenance(dir)).chapters['1']
  const mind = await readMindFile(dir, 'char.shen')
  const card = (await readBible(dir, { includeBody: false })).find(item => item.id === 'char.shen')
  const coverage = JSON.parse(await readTextOr(join(dir, 'ledger', 'mind-coverage.json'), '{}'))
  check('resumeMaintenance 只重试提交（facts LLM 仍只调过 1 次），视界落盘、卡片生效、staging 清理', resumed.remaining === 0 && fake.state.factsCalls === 1 && card?.data?.status === '已故' && mind.chapters?.['1']?.goal === '临终前守住账本' && coverage.chapters?.['1']?.status === 'covered' && !(await readTextOr(join(dir, marker2.stagedRetry || 'ledger/staging/missing'), null)), JSON.stringify({ resumed, factsCalls: fake.state.factsCalls, status: card?.data?.status, goal: mind.chapters?.['1']?.goal, marker2 }))
  check('重试完成后维护转 done', marker2.status === 'done' && marker2.facts === 'done', JSON.stringify(marker2))
}

/* 9. 审核式批准后：若该章已生成滚动摘要（批次末章），摘要要失效并重生成 */
{
  const { dir, forge, fake } = await makeBook('staged-rolling', {
    mode: 'review', targetChapters: 1, tuning: { facts_writeback: true, character_minds: true, character_performance: false },
    config: { factsWriteback: true, characterMinds: true },
    fakeOptions: { rollingTexts: [`${VALID_SUMMARY}（批准前旧摘要）`, `${VALID_SUMMARY}（批准后新摘要）`] },
  })
  await forge.saveDraft(dir, 1, makeText('末章', 1100))
  await forge.reviewChapter(dir, 1)
  await forge.finalizeChapter(dir, 1)
  fake.state.factsQueue.push({ status: [{ who: 'char.shen', to: '受伤', evidence: '旧世界无' }] })
  await forge.afterFinalize(dir, 1)
  const pending = (await listPending(dir)).find(item => item.gate === 'facts')
  const rollingBefore = await readTextOr(join(dir, 'outline', 'rolling.md'), '')
  const approved = await forge.approve(dir, pending.id, { decision: 'approve' })
  const rollingAfter = await readTextOr(join(dir, 'outline', 'rolling.md'), '')
  const marker = (await readMaintenance(dir)).chapters['1']
  const rollingCalls = fake.state.calls.filter(call => call.method === 'complete' && String(call.label).startsWith('rolling')).length
  check('批次末章重大变更批准后：滚动摘要失效并重新生成（前情随之更新）', Boolean(pending) && rollingBefore.includes('批准前旧摘要') && rollingAfter.includes('批准后新摘要') && rollingCalls === 2 && marker.status === 'done' && marker.rolling === 'done', JSON.stringify({ rollingBefore: rollingBefore.slice(-80), rollingAfter: rollingAfter.slice(-80), rollingCalls, marker, refresh: approved.effect?.refresh }))
}

/* 10. 世界重做 epoch：相关派生账本归档、旧 pending 全作废、演出简报/审校/维护失效 */
{
  const { dir, forge } = await makeBook('world-epoch', { tuning: { facts_writeback: false, character_minds: false, character_performance: false } })
  await mkdir(join(dir, 'ledger', 'performance'), { recursive: true })
  await mkdir(join(dir, 'ledger', 'signals'), { recursive: true })
  await mkdir(join(dir, 'ledger', 'character-minds'), { recursive: true })
  await mkdir(join(dir, 'ledger', 'staging'), { recursive: true })
  await writeFile(join(dir, 'ledger', 'facts.jsonl'), `${JSON.stringify({ id: 'f1', chapter: 1, card: 'char.shen', field: 'location', from: 'loc.a', to: 'loc.b' })}\n`, 'utf8')
  await writeFile(join(dir, 'ledger', 'mind-coverage.json'), JSON.stringify({ version: 1, chapters: { 1: { status: 'covered' } } }), 'utf8')
  await writeFile(join(dir, 'ledger', 'maintenance.json'), JSON.stringify({ chapters: { 1: { hash: 'h', facts: 'failed', rolling: 'pending', status: 'pending' } } }), 'utf8')
  await writeFile(join(dir, 'ledger', 'performance', 'ch001.json'), JSON.stringify({ chapter: 1, brief: '旧世界演出简报', briefHash: 'h', worldEpoch: '' }), 'utf8')
  await writeFile(join(dir, 'ledger', 'signals', 'ch001.json'), JSON.stringify({ chapter: 1, signals: [] }), 'utf8')
  await writeFile(join(dir, 'ledger', 'character-minds', 'char.shen.json'), JSON.stringify({ id: 'char.shen', chapters: { 1: { chapter: 1, source: 'auto', goal: '旧世界目标' } } }), 'utf8')
  await writeFile(join(dir, 'ledger', 'staging', 'facts-old.json'), '{}', 'utf8')
  await addPending(dir, { gate: 'facts', key: 'ch001', chapter: 1, title: '旧事实', payload: { changes: [] } })
  await addPending(dir, { gate: 'finalize', key: 'old-finalize', chapter: 1, title: '旧定稿确认', payload: {} })
  await addPending(dir, { gate: 'batch', key: 'old-batch', chapter: 1, title: '旧章纲确认', payload: {} })
  const briefBefore = await readPerformanceBrief(dir, 1)
  const archived = await archiveWorldDependencies(dir)
  const epoch = await rotateWorldEpoch(dir, 'world-overwrite')
  const all = await listPending(dir, { status: 'all' })
  const briefAfter = await readPerformanceBrief(dir, 1)
  const left = await pendingMaintenance(dir)
  check('世界重做归档 facts/minds/staging/coverage/maintenance/performance/signals', ['facts.jsonl', 'character-minds', 'staging', 'mind-coverage.json', 'maintenance.json', 'performance', 'signals'].every(rel => archived.archived.includes(rel)) && archived.archived.length === 7, JSON.stringify(archived))
  check('重做前旧演出简报可用；重做后（旧文件已归档+epoch 变化）不可用', Boolean(briefBefore?.brief) && briefAfter === null && (await readFacts(dir)).length === 0, JSON.stringify({ before: briefBefore?.brief, after: briefAfter }))
  check('世界重做把 facts/finalize/batch 所有 open pending 都标 rejected，旧维护队列为空', archived.clearedPending === 3 && all.filter(item => ['facts', 'finalize', 'batch'].includes(item.gate)).every(item => item.status === 'rejected') && left.length === 0, JSON.stringify({ cleared: archived.clearedPending, all: all.map(x => [x.gate, x.status]) }))
  check('world epoch 持久化且非空', epoch.length > 5 && (await readWorldEpoch(dir)) === epoch)
  const oldReport = { overall: 'pass', verdicts: {}, issues: [], text_hash: 't', outline_hash: 'o', reviewer_version: 'v' }
  check('世界重做前审校报告（无新 epoch）在新 epoch 下过期', reviewFreshness(oldReport, { textHash: 't', outlineHash: 'o', reviewerVersion: 'v', worldEpoch: epoch }).fresh === false)

  const flow = await makeBook('epoch-flow')
  await flow.forge.saveDraft(flow.dir, 1, makeText('epoch', 1100))
  const epoch1 = await rotateWorldEpoch(flow.dir, 'test')
  const reviewed = await flow.forge.reviewChapter(flow.dir, 1)
  const freshDry = await flow.forge.finalizeChapter(flow.dir, 1, { dryRun: true })
  await rotateWorldEpoch(flow.dir, 'test-again')
  const staleDry = await flow.forge.finalizeChapter(flow.dir, 1, { dryRun: true })
  check('审校报告写入当前 world_epoch；epoch 未变可过定稿门', reviewed.world_epoch === epoch1 && freshDry.ok === true, JSON.stringify({ epoch: reviewed.world_epoch, freshDry, reasons: freshDry.reasons }))
  check('世界重做旋转 epoch 后：旧审校过期，定稿门要求重新审校', staleDry.ok === false && staleDry.needsReview === true && staleDry.reasons.some(reason => reason.includes('世界设定重做')), JSON.stringify(staleDry))
}

/* 11. 角色视界覆盖缺口 + 依赖链：关闭期间定稿→gap；开启后补建→current；前章重整理→后章 stale */
{
  const { dir, forge, fake } = await makeBook('minds-gap', { chapterWords: 1200, cards: { aheng: true }, tuning: { facts_writeback: false, character_minds: false, character_performance: false } })
  await writeMain(dir, 1, makeText('第一章', 760, 1))
  await writeMain(dir, 2, makeText('第二章', 780, 2))
  await forge.afterFinalize(dir, 1)
  await forge.afterFinalize(dir, 2)
  const rosterGap = await loadMindRoster(dir, await collectBook(dir), { throughChapter: 2 })
  const shenGap = rosterGap.minds.find(view => view.id === 'char.shen')
  check('角色视界关闭期间定稿：loadMindRoster 明确标 gap（缺 ch1、ch2），不冒充 current', shenGap?.freshness === 'gap' && JSON.stringify(shenGap?.missingChapters) === '[1,2]', JSON.stringify({ freshness: shenGap?.freshness, missing: shenGap?.missingChapters }))
  const meta = await readBookMeta(dir)
  meta.tuning = { ...(meta.tuning ?? {}), character_minds: true, facts_writeback: false, character_performance: false }
  await writeBookMeta(dir, meta)
  fake.state.factsQueue.push(
    { minds: [{ who: 'char.shen', goal: '第一目标' }] },
    { minds: [{ who: 'char.shen', goal: '第二目标', learned: [{ text: '雨停后的新知识' }] }] },
  )
  await forge.afterFinalize(dir, 1)
  await forge.afterFinalize(dir, 2)
  const roster = await loadMindRoster(dir, await collectBook(dir), { throughChapter: 2 })
  const shen = roster.minds.find(view => view.id === 'char.shen')
  check('开启视界并补建 ch1/ch2 后：freshness=current，gap 消失', shen?.freshness === 'current' && !shen?.missingChapters && shen?.goal === '第二目标', JSON.stringify({ freshness: shen?.freshness, missing: shen?.missingChapters, goal: shen?.goal, reasons: shen?.staleReasons }))
  // 重新整理第 1 章视界（模拟第 1 章重定稿后的回写）：第 2 章旧条目必须 stale，直到重算
  const cards = await readBible(dir, { includeBody: true })
  await applyMindObservations(dir, 1, { minds: [{ who: 'char.shen', goal: '第一目标已改' }] }, { cards })
  const afterEarlier = await loadMindRoster(dir, await collectBook(dir), { throughChapter: 2 })
  const staleLater = afterEarlier.minds.find(view => view.id === 'char.shen')
  check('前章重新整理后：后续章旧视界标 stale（不会因最后一条正文没变而 current）', staleLater?.freshness === 'stale' && staleLater?.staleReasons?.some(reason => reason.includes('ch002')), JSON.stringify({ freshness: staleLater?.freshness, reasons: staleLater?.staleReasons }))
  await applyMindObservations(dir, 2, { minds: [{ who: 'char.shen', goal: '第二目标', learned: [{ text: '重新整理后的知识' }] }] }, { cards })
  const afterRebuild = await loadMindRoster(dir, await collectBook(dir), { throughChapter: 2 })
  const currentAgain = afterRebuild.minds.find(view => view.id === 'char.shen')
  check('重算后续章视界后恢复 current', currentAgain?.freshness === 'current' && currentAgain?.goal === '第二目标', JSON.stringify({ freshness: currentAgain?.freshness, reasons: currentAgain?.staleReasons, goal: currentAgain?.goal }))
}

/* 12. 上下文：pinned 章纲完整保留并显式 overBudget；作者手记保尾；规划 prompt 用组装后的块/规则 */
{
  const outline = {
    title: '雨夜', goal: '目标', opposition: '阻碍', turn: '转折', cost: '代价', seam_open: '开场', seam_close: '收束',
    uses: ['char.shen'], plants: [], resolves: ['fs.tail-marker'], summary: '梗概'.repeat(350), body: '长'.repeat(1000),
  }
  const book = {
    meta: { title: '测', style: '冷峻', chapter_words: 1200 },
    bible: [{ id: 'char.shen', kind: 'character', folder: 'characters', data: { name: '沈砚' }, body: '话少。' }],
    chapters: [{ n: 1, outline, versions: [] }],
    batches: [],
  }
  const pack = buildContextPack(book, 1, { authorNotes: `${'旧要求'.repeat(260)}\n末尾唯一定位标记`, rules: { adverbBudget: 5 } })
  const outlineBlock = pack.blocks.find(item => item.name === '章纲')
  const notesBlock = pack.blocks.find(item => item.name.startsWith('作者手记'))
  check('pinned 章纲不再预先截断：完整保留结尾 resolves 标记', pack.text.includes('fs.tail-marker') && outlineBlock?.truncated === false && outlineBlock?.overBudget === true && outlineBlock?.rawBytes > 2400, JSON.stringify({ outline: outlineBlock && { bytes: outlineBlock.bytes, raw: outlineBlock.rawBytes, truncated: outlineBlock.truncated, over: outlineBlock.overBudget }, hasMarker: pack.text.includes('fs.tail-marker') }))
  const manifest = manifestFromPack({ stage: 'write', profile: 'write', chapter: 1, book: '测', blocks: pack.blocks, sourceVersions: {} })
  const manifestOutline = manifest.manifest.blocks.find(item => item.id === 'outline')
  check('manifest 如实反映章纲超预算（pinned/pinnedViolations/usedBytes>budgetBytes）', manifestOutline?.pinned === true && manifestOutline?.overBudget === true && manifestOutline?.usedBytes > manifestOutline?.budgetBytes && manifest.manifest.pinnedViolations.includes('outline'), JSON.stringify(manifestOutline))
  check('作者手记按尾保留：最新标记在块内且标记为 truncated', pack.text.includes('末尾唯一定位标记') && notesBlock?.truncated === true && notesBlock?.bytes <= 1200, JSON.stringify(notesBlock && { bytes: notesBlock.bytes, truncated: notesBlock.truncated }))
  const prompt = plannerUser({
    book: { meta: { title: '测', genre: '悬疑', style: '冷峻', target_words: 6000, chapter_words: 1200 } },
    master: `${'X'.repeat(5000)}RAWTAIL`, rolling: { body: 'RAW_ROLLING' }, rollingVolume: { body: 'RAW_VOLUME' }, bible: [],
    from: 1, to: 2, instruction: '', position: '位置', storySoFar: 'RAW_SOFAR', steer: '转向', minds: '', authorNotes: '', seriesCanon: '', referenceEvidence: '',
    masterText: 'ASSEMBLED_MASTER', cardsText: 'ASSEMBLED_CARDS', rulesText: 'ASSEMBLED_RULES',
    storySoFarText: 'ASSEMBLED_SOFAR', rollingText: 'ASSEMBLED_ROLLING', rollingVolumeText: 'ASSEMBLED_VOLUME',
  })
  check('规划 prompt 只用组装后的总纲/前情/滚动/卡/规则，不偷渡超预算原文', !prompt.includes('RAWTAIL') && !prompt.includes('RAW_ROLLING') && !prompt.includes('RAW_SOFAR') && prompt.includes('ASSEMBLED_MASTER') && prompt.includes('ASSEMBLED_CARDS') && prompt.includes('ASSEMBLED_RULES') && prompt.includes('ASSEMBLED_VOLUME'), prompt.slice(0, 500))
}

/* 13. 伏笔回收必须以正文出现为依据；重定稿删掉伏笔时回退自动回收/清理 appears_in */
{
  const { dir, forge } = await makeBook('foreshadow', { outline: false, cards: { foreshadowing: true } })
  await writeChapterOutline(dir, {
    ch: 1, title: '雨夜', goal: '找回账页', opposition: '门锁', turn: '雨停', cost: '钥匙', seam_open: '开场', seam_close: '收束',
    uses: ['char.shen'], plants: [], resolves: ['fs.page'], body: '# 雨夜\n\n## 本章梗概\n\n沈砚在门口。\n',
  })
  const noNameText = '雨落在旧街的青瓦上，沈砚把账本压在柜台边，没有说话。'
  const withNameText = '雨落在旧街的青瓦上，沈砚翻开账本，撕掉的账页露了出来。'
  await writeMain(dir, 1, noNameText)
  const without = await forge.writeBackAppearances(dir, 1, noNameText)
  let card = (await readBible(dir, { includeBody: false })).find(item => item.id === 'fs.page')
  check('章纲写了 resolves 但正文没出现伏笔：不标记已回收，返回未确认', without.resolved.length === 0 && without.unresolved.includes('fs.page') && card?.data?.status === '待回收', JSON.stringify({ resolved: without.resolved, status: card?.data?.status }))
  await writeMain(dir, 1, withNameText)
  const withName = await forge.writeBackAppearances(dir, 1, withNameText)
  card = (await readBible(dir, { includeBody: false })).find(item => item.id === 'fs.page')
  check('正文出现伏笔名：才标记 resolved 并记回收章', withName.resolved.includes('fs.page') && card?.data?.status === 'resolved' && Number(card?.data?.resolve_chapter_actual) === 1, JSON.stringify({ resolved: withName.resolved, data: card?.data }))
  await writeMain(dir, 1, noNameText)
  const removed = await forge.writeBackAppearances(dir, 1, noNameText)
  card = (await readBible(dir, { includeBody: false })).find(item => item.id === 'fs.page')
  const appears = Array.isArray(card?.data?.appears_in) ? card.data.appears_in : []
  check('重定稿删掉伏笔名：回退自动回收状态并清 appears_in', removed.resolved.length === 0 && card?.data?.status === '待回收' && !appears.includes(1) && card?.data?.resolve_chapter_actual === undefined, JSON.stringify({ data: card?.data, removed }))
}

console.log(`\n${passed}/${total} passed`)
await rm(base, { recursive: true, force: true }).catch(() => {})
if (passed !== total) process.exitCode = 1
