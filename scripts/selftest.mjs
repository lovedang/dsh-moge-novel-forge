/**
 * 离线自检：不调用模型，验证工作区、章纲、门禁、导出。
 * 运行：node scripts/selftest.mjs
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectBook, readBookMeta, scaffoldBook, writeBibleCard, writeChapterOutline, writeBookMeta } from '../lib/book.js'
import { buildContextPack } from '../lib/context.js'
import { assembleContext, manifestFromPack, recordContextManifest, resolveRoleCast } from '../lib/context-bus.js'
import { readChapterSignals, saveChapterSignals, signalsFromReview, topSignalsForNext } from '../lib/signals.js'
import { listReferences, readReference, referenceTermsFor, retrieveReferenceEvidence, saveReference } from '../lib/references.js'
import { joinSeries, publishSeriesRevision, seriesConfigOf, seriesContextForBook } from '../lib/series.js'
import { checkContinuity, checkLedger, checkOutline, finalizeGuard, healthReport } from '../lib/gates.js'
import { scanProse } from '../lib/prose.js'
import { exportBook } from '../lib/export.js'
import { inferRegionFor } from '../lib/world.js'
import { reviewSystem, reviewUser, writerUser } from '../lib/prompts.js'
import { inferStage } from '../lib/stage.js'
import { stringifyFrontmatter, writeTextAtomic, countWords } from '../lib/util.js'

const results = []
function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition), detail })
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const dir = await mkdtemp(join(tmpdir(), 'novel-forge-'))
try {
  await scaffoldBook({
    dir,
    title: '自检之书',
    genre: '都市悬疑',
    style: '冷峻克制',
    targetWords: 24000,
    chapterWords: 2000,
    premise: '一个修表匠收到一块不该存在的手表。',
  })

  await writeBibleCard(dir, {
    kind: 'characters',
    id: 'char.shen',
    data: { name: '沈默', importance: 'protagonist', status: '在世' },
    body: '\n## 言行史\n\n## 外貌\n\n瘦高，右手食指有表油味。\n',
  })
  await writeBibleCard(dir, {
    kind: 'foreshadowings',
    id: 'fs.origin',
    data: { name: '表的来历', plant_chapter: 1, plan_resolve_chapter: 3, status: '待埋' },
    body: '\n表的夹层里有一张纸。\n',
  })
  await writeBibleCard(dir, {
    kind: 'plotlines',
    id: 'plot.main',
    data: { name: '追查真相', kind: 'main', max_gap_chapters: 4 },
    body: '\n主线。\n',
  })

  await writeChapterOutline(dir, {
    ch: 1,
    title: '表声',
    seam_open: '全书开场',
    seam_close: '沈默合上表盖',
    uses: ['char.shen'],
    plants: ['fs.origin'],
    resolves: [],
    body: '\n# 第一章 · 表声\n\n沈默在雨里关店，一位客人留下一块表。\n',
  })

  const dirty = `# 第一章 · 表声\n\n沈默把表放在灯下。[待补充]\nch002 的时候他会发现夹层。\n`
  const scanDirty = scanProse(dirty)
  check('占位符被拦', scanDirty.level === 'block', scanDirty.issues.map(i => i.code).join(','))
  check('工作编号被拦', scanDirty.issues.some(i => i.code === 'WORKING_ID'))

  const clean = `# 第一章 · 表声\n\n雨在玻璃上蜿蜒。沈默把最后一块怀表放回绒布，指腹还留着表油的气味。\n\n「还营业吗？」门口的人没有撑伞，肩上落着水。他把一个纸包放在柜台上，转身就走。纸包打开，是一块不认识的表。表盖上刻着「长夜」两个字。\n\n沈默戴上目镜。表针不动，游丝却是断的。断口很新。\n\n他合上表盖，听见外面雨声里混进一声很轻的滴答。\n`
  const scanClean = scanProse(clean)
  check('干净正文通过', scanClean.level !== 'block', `level=${scanClean.level} chars=${scanClean.stats.chars}`)
  {
    const chars = scanClean.stats.chars
    const shortGated = scanProse(clean, { targetWords: chars * 2, minWordsRatio: 0.85 })
    check('开启目标字数门：低于目标 85% 判 block', shortGated.level === 'block' && shortGated.issues.some(item => item.code === 'TOO_SHORT_TARGET' && item.severity === 'block'), shortGated.issues.map(item => item.code + ':' + item.severity).join(','))
    const noGate = scanProse(clean, { targetWords: chars * 2 })
    check('老书没有 minWordsRatio：不出现目标字数阻塞', !noGate.issues.some(item => item.code === 'TOO_SHORT_TARGET'), noGate.issues.map(item => item.code + ':' + item.severity).join(','))
    const enoughTarget = Math.floor(chars / 0.85)
    const enoughGated = scanProse(clean, { targetWords: enoughTarget, minWordsRatio: 0.85 })
    check('达到目标 85%：不因目标字数被拦', !enoughGated.issues.some(item => item.code === 'TOO_SHORT_TARGET'), `${chars} 字，门 ${Math.round(enoughTarget * 0.85)} 字`)
  }

  const guard = finalizeGuard({ text: clean, review: null, outline: { ch: 1 }, rules: {} })
  check('干净正文可定稿', guard.pass, guard.reasons.join('；'))

  const guardDirty = finalizeGuard({ text: dirty, review: { overall: 'blocked', verdicts: { seam: 'fail' } }, outline: { ch: 1 }, rules: {} })
  check('脏正文不可定稿', !guardDirty.pass, guardDirty.reasons.length + ' reasons')

  // 写入两章定稿，验证账本与导出
  for (const n of [1, 2]) {
    const text = n === 1 ? clean : `# 第二章 · 夹层\n\n沈默拆开表盖。纸片上只有四个字。\n\n他给那个人打了第七个电话。\n`
    await writeTextAtomic(join(dir, 'chapters', `.ch00${n}`, 'main.md'), text)
    await writeChapterOutline(dir, {
      ch: n,
      title: n === 1 ? '表声' : '夹层',
      seam_open: n === 1 ? '全书开场' : '沈默合上表盖',
      seam_close: n === 1 ? '沈默合上表盖' : '他决定去那条巷子',
      uses: ['char.shen'],
      plants: n === 1 ? ['fs.origin'] : [],
      resolves: [],
    })
  }

  const book = await collectBook(dir, { includeBibleBody: true, includeVersionText: true })
  check('读到 2 章', book.chapters.length === 2, String(book.chapters.length))
  check('读到 3 张卡', book.bible.length === 3, String(book.bible.length))
  check('定稿字数 > 0', book.chapters.every(chapter => chapter.words > 0))

  const pack = buildContextPack(book, 2)
  check('背包含章纲', pack.text.includes('第 2 章'), `${pack.blocks.length} blocks`)
  check('背包含上一章结尾', pack.text.includes('表盖') || pack.text.includes('长夜'))
  // 实跑里一半的打回是「close 没落地」：背包要把收尾要求写成能自查的一句话，资源也给人看的名字
  check('背包把「必须收在」写成要求', pack.text.includes('这一章必须收在') && pack.text.includes('亲眼看到'), pack.text.split('\n').find(line => line.includes('必须收在')) ?? '')
  check('章纲里的资源用名字显示', pack.text.includes('沈默（char.shen）'), pack.text.split('\n').find(line => line.includes('必须在场')) ?? '')
  const writerPrompt = writerUser(pack.text, book.meta, { chapter: 2, targetWords: 900 })
  check('写手提示词带交稿前自查', writerPrompt.includes('交稿前自查') && writerPrompt.includes('准备发生') && writerPrompt.includes('上一章结尾'), '')
  // 第一章没有上一章：写手与审校都不该在这上面做文章（实跑里审校因此误判过一次「复述」）
  const firstPrompt = writerUser(pack.text, book.meta, { chapter: 1, targetWords: 900 })
  check('第一章的自查不问「接住上一章」', !firstPrompt.includes('接住，是上一章结尾'), '')
  const firstReview = reviewUser({ chapter: 1, text: '正文', packText: '章纲', scan: { issues: [] } })
  check('第一章的审校说明没有上一章', firstReview.includes('全书第一章') && reviewSystem().includes('第一章没有上一章'), '')

  // 「上一章已经发生的事」：写手不该把响过的钟再敲一次
  const withFacts = buildContextPack(book, 2, { facts: [{ chapter: 1, card: 'char.shen', field: 'location', from: 'loc.shop', to: 'loc.pier' }] })
  check('背包列出上一章已经发生的事', withFacts.text.includes('已经发生的事') && withFacts.text.includes('沈默 去了'), withFacts.text.split('\n').find(line => line.includes('去了')) ?? '')
  check('第一章没有「上一章发生了什么」', !buildContextPack(book, 1, { facts: [] }).text.includes('已经发生的事'))

  // 物品现状：虎符拼了两次、信封拆了两回，都是「东西现在什么样」没地方记
  const itemBook = {
    ...book,
    bible: [...book.bible, { id: 'item.watch', folder: 'items', kind: 'item', data: { name: '那块表', state: '表盖有一道裂' }, body: '' }],
    chapters: book.chapters.map(chapter => (chapter.n === 2 ? { ...chapter, outline: { ...chapter.outline, uses: ['char.shen', 'item.watch'] } } : chapter)),
  }
  check('背包显示物品现状', buildContextPack(itemBook, 2).text.includes('现状：表盖有一道裂'), '')

  // 资源负载：数「读者这一章要新记住多少」，不是「提过多少名字」
  const crowd = Array.from({ length: 10 }, (_, i) => ({ id: `char.x${i}`, kind: 'character', folder: 'characters', data: { name: `路人工${i}` }, body: '' }))
  const scene = n => ({
    n,
    title: `第${n}章`,
    hasMain: true,
    mainText: `${crowd.map(card => card.data.name).join('，')}。${'他走了很久，什么也没说。'.repeat(20)}`,
    words: 900,
    outline: { ch: n, title: `第${n}章`, uses: crowd.map(card => card.id), plants: [], resolves: [], seam_open: '门开了', seam_close: '门关上' },
  })
  const crowded = checkLedger({ ...book, bible: crowd, chapters: [scene(1), scene(2)], batches: [] }).findings
  check('一章塞进十个新人会提醒', crowded.filter(item => item.code === 'RESOURCE_OVERLOAD' && item.scope === 'ch001').length === 1, crowded.filter(item => item.code === 'RESOURCE_OVERLOAD').map(item => item.scope).join(','))
  check('老面孔再出场不算负担', crowded.filter(item => item.code === 'RESOURCE_OVERLOAD' && item.scope === 'ch002').length === 0)
  check('章纲排太多资源会提醒', checkOutline({ ...book, bible: crowd, chapters: [scene(1)], batches: [] }).some(item => item.code === 'PLAN_OVERLOAD'))

  // 连续性：地图上没有的地方不该被说成「两地不相通」
  const mapFixture = {
    regions: [{ id: 'loc.a', name: '甲地' }, { id: 'loc.b', name: '乙地' }, { id: 'loc.c', name: '丙地' }],
    sites: [{ id: 'loc.s', name: '某据点', parent: 'loc.a' }],
    roads: [{ a: 'loc.a', b: 'loc.b', days: 1, travel: '一日' }],
  }
  const move = (from, to) => ({ id: `${from}-${to}`, card: 'char.shen', field: 'location', from, to, chapter: 2, undone: false })
  const walk = checkContinuity(book, { facts: [move('loc.s', 'loc.b'), move('loc.s', 'loc.c'), move('loc.a', 'loc.zzz')], map: mapFixture })
  check('走得通的路不报', !walk.some(item => item.code === 'UNREACHABLE_MOVE' && item.message.includes('loc.b')))
  check('地图上不通的两地会提醒', walk.some(item => item.code === 'UNREACHABLE_MOVE' && item.message.includes('loc.c')))
  check('地图上没有的地方不瞎猜', !walk.some(item => item.code === 'UNREACHABLE_MOVE' && item.message.includes('loc.zzz')))

  // 伏笔「没点名」只算参考：卡名是句子，正文不可能逐字写出来
  const whisper = checkLedger({
    ...book,
    bible: [{ id: 'fs.blank', kind: 'foreshadowing', folder: 'foreshadowings', data: { name: '修复记录里空白的那个夜' }, body: '' }],
    chapters: [{
      n: 1,
      title: '第一章',
      hasMain: true,
      mainText: '他翻过那一页，什么都没有。'.repeat(20),
      words: 900,
      outline: { ch: 1, title: '第一章', uses: ['fs.blank'], plants: ['fs.blank'], resolves: [], seam_open: 'x', seam_close: 'y' },
    }],
    batches: [],
  }).findings
  const missed = whisper.filter(item => item.code.endsWith('_NOT_NAMED') || item.code === 'PLAN_MISSED')
  check('伏笔没点名只算参考，不算问题', missed.length === 1 && missed[0].severity === 'info', missed.map(item => `${item.code}/${item.severity}`).join(','))

  // 新地点该挂到哪块板块：跟着这一章其它地点走，答案不唯一就不猜
  const placeMap = new Map([
    ['loc.region-a', { id: 'loc.region-a', folder: 'locations', data: { name: '甲州', type: 'region' } }],
    ['loc.region-b', { id: 'loc.region-b', folder: 'locations', data: { name: '乙州', type: 'region' } }],
    ['loc.shop', { id: 'loc.shop', folder: 'locations', data: { name: '书店', type: 'site', parent: 'loc.region-a' } }],
    ['char.shen', { id: 'char.shen', folder: 'characters', data: { name: '沈默' } }],
  ])
  check('新地点跟着这一章的板块走', inferRegionFor(['char.shen', 'loc.shop', 'loc.new'], placeMap) === 'loc.region-a')
  check('这一章只用了一块板块：认下来', inferRegionFor(['loc.region-a', 'loc.new'], placeMap) === 'loc.region-a')
  check('跨了两块板块就不猜', inferRegionFor(['loc.shop', 'loc.region-b', 'loc.new'], placeMap) === '')
  check('没有任何地点线索就不猜', inferRegionFor(['char.shen', 'loc.new'], placeMap) === '')

  const health = healthReport(book)

  check('体检可运行', typeof health.ok === 'boolean', `block=${health.blocking} total=${health.findings.length}`)

  // 同名章：实跑里撞过（第 9 章和第 11 章都叫「假旗换真报」）
  const twins = healthReport({ ...book, chapters: [...book.chapters, { ...book.chapters[0], n: 9, hasMain: false }] })
  check('同名章会被指出来', twins.findings.some(item => item.code === 'TITLE_DUPLICATE'), twins.findings.filter(item => item.code === 'TITLE_DUPLICATE').map(item => item.message).join('；'))

  // 完本必须覆盖 1..target：只数 main.md 会被 ch1/ch2/ch4、目标 3 骗过
  const gapped = {
    meta: { target_words: 3000, chapter_words: 1000, target_chapters: 3, mode: 'auto', approval: {} },
    chapters: [1, 2, 4].map(n => ({ n, hasMain: true, versions: [], outline: null })),
    batches: [],
    master: '总纲',
    arc: { segments: [{ from: 1, to: 3 }] },
    bible: [{ folder: 'characters' }, { folder: 'locations' }],
    idea: { data: { logline: '一句话' } },
    seed: '点子',
  }
  check('缺章不能判完本', inferStage(gapped).stage !== 'done', inferStage(gapped).label)

  const exported = await exportBook(book, { format: 'md' })
  check('导出 md', exported.chapters === 2 && exported.words > 0, `${exported.chapters} 章 ${exported.words} 字`)

  // 文风漂移 / 疲软不应崩
  const drift = healthReport(book, { style: { baselineChapters: 1 } })
  check('小样本不崩', typeof drift.ok === 'boolean')

  const meta = await import('../lib/book.js').then(m => m.readBookMeta(dir))
  await writeBookMeta(dir, { ...meta, style: '冷峻克制，短句' })
  const meta2 = await import('../lib/book.js').then(m => m.readBookMeta(dir))
  check('book.toml 往返', meta2.style === '冷峻克制，短句', meta2.style)

  const { scaffoldDefaults } = await import('../lib/tools.js')
  const defaults = scaffoldDefaults({ defaultTargetWords: 30000, defaultChapterWords: 1800, defaultBatchSize: 7 })
  check('建书默认配置可读取', defaults.targetWords === 30000 && defaults.chapterWords === 1800 && defaults.batchSize === 7, JSON.stringify(defaults))

  const customDir = join(dir, 'custom-defaults')
  await scaffoldBook({ dir: customDir, title: '配置之书', premise: '测试', batchSize: 7 })
  check('批次大小写进书元信息', (await readBookMeta(customDir)).batch.size === 7)

  const { measureText, dramaticCoverage, selectBlindChapters, summarizeRows } = await import('../lib/quality.js')
  const qualitySample = '# 第1章\n\n他停在门口。\n\n「谁在那里？」\n\n没有人回答。\n'
  const measured = measureText(qualitySample)
  check('质量指标可重复', JSON.stringify(measured) === JSON.stringify(measureText(qualitySample)))
  check('对话比例按正文字符计算', measured.dialogueRatio > 0 && measured.dialogueRatio < 1, String(measured.dialogueRatio))
  check('戏剧契约缺项不伪造', dramaticCoverage({ goal: '找到信封' }).missing.includes('opposition'))
  check('盲评样本覆盖首尾并均匀分布', JSON.stringify(selectBlindChapters(20, 5)) === JSON.stringify([1, 5, 10, 15, 20]))
  check('汇总不生成综合质量分', !Object.hasOwn(summarizeRows([measured]), 'score'))

  /* ------------------------------------------------------ P2 戏剧契约 */
  const contractDir = join(dir, 'contract-book')
  await scaffoldBook({ dir: contractDir, title: '契约之书', genre: '测试', style: '测试', targetWords: 6000, chapterWords: 2000, batchSize: 3, premise: '测试戏剧契约。' })
  const contractChapter = {
    ch: 1,
    title: '表盖合上之前',
    goal: '在关店前找到那块表的第二个买主',
    opposition: '老周咬定从没见过这块表',
    turn: '表盖内侧那行字被手电照出来',
    cost: '他当着老周的面承认自己也在撒谎',
    seam_open: '全书开场',
    seam_close: '他手里拿着那块表，站在关了一半的卷帘门下',
    uses: ['char.a'],
    plants: [],
    resolves: [],
    body: '\n# 表盖合上之前\n\n沈默在关店前去找老周。\n',
  }
  await writeChapterOutline(contractDir, contractChapter)
  const { readChapterOutline } = await import('../lib/book.js')
  const reread = await readChapterOutline(contractDir, 1)
  check('章纲往返保留四句契约', reread.goal === contractChapter.goal && reread.opposition === contractChapter.opposition && reread.turn === contractChapter.turn && reread.cost === contractChapter.cost)

  // 老文件：只有正文里的「## 戏剧契约」段，没有 frontmatter —— 手改过的章纲也要能读出来
  const { writeTextAtomic: writeOutlineFile } = await import('../lib/util.js')
  await writeOutlineFile(join(contractDir, 'chapters', '.ch001', 'outline.md'), '# 手改的章纲\n\n- 目标：把账本带走\n- 阻碍：门口的两把锁\n')
  const manual = await readChapterOutline(contractDir, 1)
  check('手改的章纲（无 frontmatter）也认契约', manual.goal === '把账本带走' && manual.opposition === '门口的两把锁' && manual.turn === '')

  const contractBook = await collectBook(contractDir, { includeBibleBody: false })
  const contractPack = buildContextPack(contractBook, 1, {})
  check('写手背包带着戏剧契约', contractPack.text.includes('戏剧契约') && contractPack.text.includes('把账本带走'))

  // 旧章纲：没有任何契约字段，背包里不出现空的「戏剧契约」段
  const legacyDir = join(dir, 'legacy-book')
  await scaffoldBook({ dir: legacyDir, title: '旧书', genre: '测试', style: '测试', targetWords: 3000, chapterWords: 1000, batchSize: 2, premise: '旧。' })
  await writeChapterOutline(legacyDir, { ch: 1, title: '旧章', summary: '旧。', seam_open: '全书开场', seam_close: '收尾', uses: [], plants: [], resolves: [], body: '\n# 旧章\n' })
  const legacyBook = await collectBook(legacyDir, { includeBibleBody: false })
  const legacyPack = buildContextPack(legacyBook, 1, {})
  check('旧章纲不出现空契约段', legacyBook.chapters[0].outline.goal === '' && !legacyPack.text.includes('戏剧契约'))

  // 审校：契约是「审美判断」，只许记 warn，不许因此判 fail / blocked
  const reviewText = reviewSystem()
  check('审校提示要求按契约核对', reviewText.includes('戏剧契约') && reviewText.includes('目标') && reviewText.includes('代价'))
  check('审校提示不许因契约判 fail', /不要因为契约没写好就判 fail/u.test(reviewText) && reviewText.includes('整项跳过'))
  check('审校请求里标明契约位置', reviewUser({ chapter: 1, text: '正文', packText: '## 戏剧契约\n- 目标：x', scan: { issues: [] } }).includes('戏剧契约'))

  // 上下文总线：必保块不静默截断；可选块可裁；清单只记元数据可读回
  const assembled = assembleContext({
    stage: 'write',
    profile: 'write',
    chapter: 1,
    book: '测试书',
    blocks: [
      { id: 'outline', name: '章纲', value: '纲'.repeat(60), source: 'outline', budgetBytes: 12, pinned: true },
      { id: 'optional', name: '可选参考', value: '料'.repeat(80), source: 'ref', priority: 'optional', budgetBytes: 12 },
      { id: 'minds', name: '角色视界', value: '他只知道自己看见的。', source: 'minds', pinned: true },
    ],
  })
  const outlineBlock = assembled.manifest.blocks.find(item => item.id === 'outline')
  const optionalBlock = assembled.manifest.blocks.find(item => item.id === 'optional')
  check('上下文总线：必保块超预算保留全文并标 pinnedViolation', outlineBlock?.usedBytes > 12 && outlineBlock?.overBudget === true && assembled.manifest.pinnedViolations.includes('outline'), JSON.stringify(outlineBlock))
  check('上下文总线：可选块按预算截断并记 truncated', optionalBlock?.truncated === true && optionalBlock.usedBytes < optionalBlock.rawBytes && optionalBlock.hash.length === 16, JSON.stringify(optionalBlock))
  check('上下文总线：清单不含正文', !JSON.stringify(assembled.manifest).includes('他只知道自己看见的'))

  const cast = resolveRoleCast(
    {
      bible: [
        { id: 'char.a', kind: 'character', data: { name: '沈默', aliases: ['老沈'] } },
        { id: 'char.b', kind: 'character', data: { name: '顾九' } },
        { id: 'loc.x', kind: 'location', data: { name: '码头' } },
      ],
    },
    { uses: ['char.b'], summary: '沈默在雨里听见钟声。' },
    { draftText: '' },
  )
  check('角色集合：章纲引用 + 摘要点名都入选并带理由', cast.some(item => item.id === 'char.b' && item.reason === 'outline.uses') && cast.some(item => item.id === 'char.a' && item.reason === 'outline.mention'), JSON.stringify(cast))
  const reviewedCast = resolveRoleCast({ bible: [{ id: 'char.a', kind: 'character', data: { name: '沈默' } }, { id: 'char.b', kind: 'character', data: { name: '顾九' } }] }, {}, { draftText: '顾九推门进来。' })
  check('角色集合：审校按当前正文实际出场补选', reviewedCast.length === 1 && reviewedCast[0].id === 'char.b' && reviewedCast[0].reason === 'text.mention', JSON.stringify(reviewedCast))

  const manifestPack = manifestFromPack({ stage: 'write', profile: 'write', chapter: 2, book: '长夜未至', blocks: legacyPack.blocks, cast: [] })
  check('上下文总线：现有写手背包映射为带 id/来源的清单', manifestPack.manifest.blocks.some(item => item.id === 'outline' && item.pinned) && manifestPack.manifest.blocks.some(item => item.id === 'compass'), JSON.stringify(manifestPack.manifest.blocks.map(item => item.id)))
  const savedManifest = await recordContextManifest(dir, manifestPack.manifest)
  const readBackManifest = JSON.parse(await readFile(savedManifest, 'utf8'))
  const latestManifest = JSON.parse(await readFile(join(dir, 'ledger', 'context', 'latest-ch002-write.json'), 'utf8'))
  check('上下文清单：落盘并可读回（含 latest 指针、块哈希）', readBackManifest.id === manifestPack.manifest.id && latestManifest.id === readBackManifest.id && readBackManifest.blocks.every(item => typeof item.hash === 'string' && item.hash.length === 16), readBackManifest.id)

  const reviewSignals = signalsFromReview(
    { overall: 'warn', issues: [{ code: 'SEAM', severity: 'block', problem: '收束没落地', fix: '在结尾补一个动作' }, { code: 'STYLE', severity: 'warn', problem: '副词偏多', fix: '删两个' }, { code: 'NIT', severity: 'nit', problem: '可选' }] },
    3,
  )
  check('信号：审校 block→revise、warn→下一章提醒、nit 不入回路', reviewSignals.length === 2 && reviewSignals[0].target === 'revise' && reviewSignals[0].severity === 'block' && reviewSignals[1].target === 'next-plan' && reviewSignals[1].severity === 'warn', JSON.stringify(reviewSignals))
  await saveChapterSignals(dir, 3, { source: 'review', signals: reviewSignals })
  const savedSignals = await readChapterSignals(dir, 3)
  const carried = await topSignalsForNext(dir, 3)
  check('信号：落盘可读回，下一章只带 warn 提醒', savedSignals?.signals?.length === 2 && carried.length === 1 && carried[0].message === '副词偏多', JSON.stringify(carried))
  const signalPack = buildContextPack(legacyBook, 2, { signals: reviewSignals })
  check('写手背包：上一章 warn 提醒进入上下文且不改章纲块', signalPack.text.includes('副词偏多') && signalPack.blocks.some(item => item.name.includes('提醒')) && signalPack.blocks.some(item => item.name === '章纲'), '')

  // 只读素材库：快照 + 证据块带来源/定位/哈希；绝不自动写正史或角色视界
  const refDir = join(dir, 'ref-book')
  await scaffoldBook({ dir: refDir, title: '参考测试书', genre: '悬疑', style: '冷峻', targetWords: 3000, chapterWords: 1000, premise: '一个关于钟楼的故事。' })
  const refBook = await collectBook(refDir, { includeBibleBody: true })
  const bibleBefore = refBook.bible.length
  const savedRef = await saveReference(refDir, { id: 'ref-rain-tower', title: '雨夜钟楼参考', kind: 'excerpt', uses: ['world', 'plot'], rights: '作者提供，仅供本书参考', text: '雨夜的钟楼里，沈默听见第七声钟响。守夜人把旧账册压在烛台下面，不肯让人翻看。' })
  const refList = await listReferences(refDir)
  const refTerms = referenceTermsFor({ bible: [{ id: 'char.shen', kind: 'character', data: { name: '沈默', aliases: [] } }] }, { summary: '沈默雨夜去钟楼查账册。' }, '')
  const refEvidence = await retrieveReferenceEvidence(refDir, { terms: refTerms, limit: 2, maxBytes: 1600 })
  check('素材库：保存为只读快照并可列出（用途/权利/哈希）', savedRef.readOnly === true && savedRef.snapshot.length === 16 && refList.references.some(item => item.id === 'ref-rain-tower' && item.uses.includes('world') && item.readOnly === true), JSON.stringify(savedRef))
  check('素材证据：按实体检索 top-K，带来源/定位/快照哈希/权利标记', refEvidence.evidence.length === 1 && refEvidence.text.includes('ref-rain-tower') && refEvidence.text.includes('段 1') && refEvidence.text.includes('作者提供') && refEvidence.evidence[0].snapshot === savedRef.snapshot, JSON.stringify(refEvidence.evidence))
  const refPack = buildContextPack(refBook, 1, { referenceEvidence: refEvidence.text })
  check('素材证据进入上下文但独立成块（非正史），不写 bible', refPack.text.includes('参考素材证据（非正史·仅参考）') && refPack.text.includes('沈默听见第七声钟响') && (await collectBook(refDir, { includeBibleBody: true })).bible.length === bibleBefore)

  // 系列层：冻结 reads_through 快照，发布不自动回灌旧书
  const seriesBase = join(dir, 'series-scope')
  const bookOne = join(seriesBase, 'book-one')
  const bookTwo = join(seriesBase, 'book-two')
  await scaffoldBook({ dir: bookOne, title: '正传', genre: '悬疑', style: '冷峻', targetWords: 3000, chapterWords: 1000, premise: '正传。' })
  await scaffoldBook({ dir: bookTwo, title: '续作', genre: '悬疑', style: '冷峻', targetWords: 3000, chapterWords: 1000, premise: '续作。' })
  const joinedOne = await joinSeries(bookOne, { id: 'test-series', title: '测试系列', slot: 1, storyOrder: 1 })
  let blockedPublish = null
  try {
    await publishSeriesRevision(bookOne, { text: '没有确认就发布的系列秘密：顾九其实没有死。' })
  } catch (error) {
    blockedPublish = error
  }
  const published = await publishSeriesRevision(bookOne, { text: 'r1 已发布：顾九仍然活着，藏在七号码头仓库。', confirm: true })
  await joinSeries(bookTwo, { id: 'test-series', slot: 2, storyOrder: 2, readsThrough: 1 })
  const metaOne = await readBookMeta(bookOne)
  const metaTwo = await readBookMeta(bookTwo)
  const ctxOne = await seriesContextForBook(bookOne, metaOne)
  const ctxTwo = await seriesContextForBook(bookTwo, metaTwo)
  await joinSeries(bookTwo, { id: 'test-series', slot: 2, storyOrder: 2, readsThrough: 0 })
  const ctxTwoPinned = await seriesContextForBook(bookTwo, await readBookMeta(bookTwo))
  await joinSeries(bookTwo, { id: 'test-series', readsThrough: 1 })
  check('系列：未确认不得发布，确认后生成新 revision', blockedPublish !== null && joinedOne.series.revision === 0 && published.revision === 1, JSON.stringify({ blocked: Boolean(blockedPublish), revision: published.revision }))
  check('系列：后续卷读到声明的 r1 正史', seriesConfigOf(metaTwo)?.readsThrough === 1 && ctxTwo?.block?.value.includes('顾九仍然活着') && ctxTwo.seriesId === 'test-series', JSON.stringify(ctxTwo?.block?.value))
  check('系列：旧书 reads_through=0 不自动看到新 revision（防剧透）', seriesConfigOf(metaOne)?.readsThrough === 0 && ctxOne?.readsThrough === 0 && ctxOne?.staleBehind === true && !ctxOne?.block, JSON.stringify({ reads: ctxOne?.readsThrough, stale: ctxOne?.staleBehind }))
  check('系列：把 reads_through 钉回旧版就不泄漏后续正史', ctxTwoPinned?.readsThrough === 0 && !ctxTwoPinned?.block)

  console.log(`\n${results.filter(r => r.ok).length}/${results.length} 通过`)
  if (results.some(r => !r.ok)) process.exitCode = 1
} finally {
  await rm(dir, { recursive: true, force: true })
}
