/**
 * 0.39 数据流回归（不联网）：待确认绑定、facts staging 版本化、返修上下文/开关/新鲜度、
 * 字数目标贯通、行文扫描误报与坏 token、角色视界重提取清理、世界重做归档。
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS } from '../index.js'
import { Forge } from '../lib/pipeline.js'
import { scaffoldBook, writeBibleCard, writeChapterOutline, readBookMeta, writeBookMeta, readBible, readChapterSet, collectBook, textHash } from '../lib/book.js'
import { countWords } from '../lib/util.js'
import { scanProse } from '../lib/prose.js'
import { reviewUser } from '../lib/prompts.js'
import { reviewFreshness } from '../lib/review-freshness.js'
import { finalizeGuard } from '../lib/gates.js'
import { listPending, addPending } from '../lib/pending.js'
import { buildRevisionReference } from '../lib/context.js'
import { applyMindObservations, performCharacterAct, readMindFile } from '../lib/minds.js'
import { archiveWorldDependencies, readFacts } from '../lib/world.js'
import { saveReference, retrieveReferenceEvidence } from '../lib/references.js'

let passed = 0
let total = 0
function check(name, condition, detail = '') {
  total += 1
  if (condition) passed += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${name}${condition ? '' : ` — ${detail}`}`)
}

const base = await mkdtemp(join(tmpdir(), 'novel-dataflow-'))
const passReview = { overall: 'pass', verdicts: { consistency: 'pass', seam: 'pass', prose: 'pass', pace: 'pass', continuity: 'pass' }, issues: [], highlights: [] }

function makeText(marker = '', desired = 1100) {
  let body = '# 第1章 · 雨夜\n\n'
  let count = 0
  while (countWords(body) < desired) {
    const prefix = marker && count === 0 ? `【${marker}】` : ''
    body += `${prefix}雨落在旧街的青瓦上，沈砚把账本压在柜台边，抬头看了一眼门口。\n\n`
    count += 1
  }
  return body.trim()
}

function createFake({ writerText = makeText(), reviewValue = passReview, factsQueue = [] } = {}) {
  const state = { calls: [], writerText, reviewValue, factsQueue: [...factsQueue] }
  const llm = {
    async complete(params) {
      state.calls.push({ method: 'complete', label: params.label, system: params.system, user: params.user })
      return { text: typeof state.writerText === 'function' ? state.writerText(params) : state.writerText, usage: { inputTokens: 1, outputTokens: 1 } }
    },
    async completeJson(params) {
      state.calls.push({ method: 'completeJson', label: params.label, system: params.system, user: params.user })
      const label = String(params.label ?? '')
      if (label.startsWith('review-')) return { value: state.reviewValue, raw: { provider: 'fake', model: 'fake-1' } }
      if (label.startsWith('facts-')) {
        if (state.factsQueue.length === 0) throw new Error(`facts queue empty for ${label}`)
        return { value: state.factsQueue.shift(), raw: { provider: 'fake', model: 'fake-1' } }
      }
      if (label.startsWith('character-')) {
        return {
          value: { intent: '确认门外动静', action: '把手按在柜台上', speech: '谁在外面', inner: '别出声', risk: '' },
          raw: { provider: 'fake', model: 'fake-1' },
        }
      }
      throw new Error(`unexpected completeJson label ${label}`)
    },
    setEventHook() {},
    setBudgetCheck() {},
  }
  return { llm, state }
}

async function makeBook(name, { mode = 'auto', tuning = {}, chapterWords = 1200, targetTerms = 6000, outline = true, cards = false } = {}) {
  const dir = join(base, name)
  await scaffoldBook({ dir, title: '数据流测试', genre: '悬疑', style: '冷峻克制', targetWords: targetTerms, chapterWords, premise: '修表匠发现账本少了一页。', mode })
  await writeBibleCard(dir, { kind: 'characters', id: 'char.shen', data: { name: '沈砚', importance: 'protagonist', aliases: [] }, body: '\n## 性格\n\n话少，先看东西再看人。\n' })
  if (cards) {
    await writeBibleCard(dir, { kind: 'characters', id: 'char.aheng', data: { name: '阿蘅', importance: 'antagonist', aliases: [] }, body: '\n## 性格\n\n站在门口，先问别人要什么。\n' })
  }
  const meta = await readBookMeta(dir)
  meta.target_chapters = 6
  meta.tuning = { ...(meta.tuning ?? {}), facts_writeback: false, character_minds: false, character_performance: false, ...tuning }
  await writeBookMeta(dir, meta)
  if (outline) {
    await writeChapterOutline(dir, {
      ch: 1, title: '雨夜', goal: '把账本留在铺里', opposition: '阿蘅挡在门口', turn: '雨落下来', cost: '他交出了钥匙',
      seam_open: '沈砚站在门口，阿蘅把账本抱在胸前。', seam_close: '沈砚把钥匙放在柜台上，走进雨里。',
      uses: ['char.shen'], plants: [], resolves: [],
      body: '# 雨夜\n\n## 本章梗概\n\n沈砚和阿蘅在门口对峙。\n\n## 节拍\n\n1. 阿蘅挡在门口。\n',
    })
  }
  const fake = createFake()
  const config = { ...DEFAULTS, provider: 'fake', model: 'fake-1', characterPerformance: false, characterMinds: false, factsWriteback: false, retryDelaysMs: [1, 1, 1] }
  const forge = new Forge({ ctx: {}, config, llm: fake.llm })
  return { dir, forge, fake, llm: fake.llm, config }
}

/* 1. 行文扫描：不误伤正常“等待补给”，拦住真正占位与坏 token */
{
  const normal = scanProse('他站在门口等待补给送到。她期待补给车尽早抵达，没待补充说明也继续等。', { targetWords: 100 })
  check('等待补给/期待补给不再误报 PLACEHOLDER', !normal.issues.some(item => item.code === 'PLACEHOLDER'), JSON.stringify(normal.issues))
  for (const [label, text] of [['行首待补', '待补充。'], ['括号待补', '这里（待补充）。'], ['方括号', '[待补充]'], ['TODO', 'TODO'], ['坏英文', '城那边有人在 Remarks。']]) {
    const scan = scanProse(`# 标题\n\n${text}\n\n雨落下来。`, { targetWords: 100 })
    check(`拦截真正占位/坏 token：${label}`, scan.level === 'block' && scan.issues.some(item => item.severity === 'block' && ['PLACEHOLDER', 'STRAY_TOKEN'].includes(item.code)), JSON.stringify(scan.issues))
  }
  check('正常英文专名（如 iPhone）不触发坏 token', scanProse('他把 iPhone 放在桌上。', { targetWords: 100 }).issues.every(item => item.code !== 'STRAY_TOKEN'))
}

/* 2. 定稿确认绑定版本/章纲：旧确认不能定稿新稿，批准后新稿仍重新询问 */
{
  const { dir, forge, fake } = await makeBook('finalize-binding', { mode: 'review', chapterWords: 1200, targetTerms: 6000 })
  const w1 = await forge.writeChapter(dir, 1)
  await forge.reviewChapter(dir, 1)
  const first = await forge.finalizeOrAsk(dir, 1)
  check('审核式首次定稿：登记待确认', first.waiting === true && Boolean(first.pending?.id), JSON.stringify(first))
  const oldId = first.pending?.id
  await forge.saveDraft(dir, 1, makeText('第二版暗号', 1150))
  await forge.reviewChapter(dir, 1)
  const staleApprove = await forge.approve(dir, oldId, { decision: 'approve' })
  check('旧版待确认点采用：不得把 v2 写成 main，必须作废并重新登记', staleApprove.effect?.finalized === false && staleApprove.effect?.stale === true, JSON.stringify(staleApprove))
  check('旧版采用后 main.md 仍不存在', !(await readFile(join(dir, 'chapters', '.ch001', 'main.md'), 'utf8').catch(() => null)), 'main exists')
  const open = await listPending(dir)
  const second = open.find(item => item.gate === 'finalize' && Number(item.chapter) === 1)
  check('旧条目作废后出现新版本待确认', Boolean(second) && second.id !== oldId, JSON.stringify(open))
  const approved = await forge.approve(dir, second.id, { decision: 'approve' })
  const mainAfter = await readFile(join(dir, 'chapters', '.ch001', 'main.md'), 'utf8')
  check('新版本确认后才定稿 v2', approved.effect?.finalized === 1 && mainAfter.includes('第二版暗号'), JSON.stringify(approved.effect))
  await forge.saveDraft(dir, 1, makeText('第三版暗号', 1150))
  await forge.reviewChapter(dir, 1)
  const third = await forge.finalizeOrAsk(dir, 1)
  check('已批准过 v2 后 v3 仍必须重新等待确认（不复用旧 approved）', third.waiting === true && !(await readFile(join(dir, 'chapters', '.ch001', 'main.md'), 'utf8')).includes('第三版暗号'), JSON.stringify(third))
  check('定稿绑定使用带身份的 pending key', /^ch001:v\d+:/.test(String(third.pending?.key ?? '')), String(third.pending?.key))
  void w1
  void fake
}

/* 3. 写章 targetWords 贯通写/审/定稿 + 章 meta.word_target */
{
  const { dir, forge, fake } = await makeBook('target-words', { chapterWords: 1200, targetTerms: 6000 })
  fake.state.writerText = makeText('目标六百', 700)
  const written = await forge.writeChapter(dir, 1, { targetWords: 600 })
  const codes = (written.scan?.issues ?? []).map(item => item.code)
  check('targetWords=600：900字目标书级1200下不出现 TOO_SHORT_TARGET/TOO_LONG', !codes.includes('TOO_SHORT_TARGET') && !codes.includes('TOO_LONG'), JSON.stringify(codes))
  const reviewed = await forge.reviewChapter(dir, 1)
  const finalized = await forge.finalizeChapter(dir, 1)
  const after = await readChapterSet(dir, 1)
  check('targetWords 经章 meta 持久化，审校/定稿不因书级 1200 目标拦截', after.wordTarget === 600 && finalized.ok === true && reviewed.overall === 'pass', JSON.stringify({ wordTarget: after.wordTarget, finalized, reviewed: reviewed.overall }))
  const metaText = await readFile(join(dir, 'chapters', '.ch001', 'meta.toml'), 'utf8')
  check('章 meta.toml 顶层保留 word_target = 600', /^word_target = 600$/mu.test(metaText), metaText.slice(0, 240))
}

/* 4. facts 审核式：staging 版本化、旧 pending 被替换、basis 变化拒绝应用 */
{
  const { dir, forge, fake } = await makeBook('facts-staging', { mode: 'review', cards: true })
  const mainPath = join(dir, 'chapters', '.ch001', 'main.md')
  await mkdir(join(dir, 'chapters', '.ch001'), { recursive: true })
  await writeFile(mainPath, makeText('第一版正文', 1100), 'utf8')
  fake.state.factsQueue.push(
    { status: [{ who: 'char.shen', to: '已故', evidence: 'v1' }] },
    { status: [{ who: 'char.shen', to: '失踪', evidence: 'v2' }] },
    { status: [{ who: 'char.shen', to: '在世', evidence: 'v3' }] },
  )
  const first = await forge.writeBackFacts(dir, 1)
  check('审核式 facts 第一次：产生 major pending', first.staged === true && first.pending === 1, JSON.stringify(first))
  const open1 = await listPending(dir)
  const item1 = open1.find(item => item.gate === 'facts')
  const staged1 = item1?.payload?.staged
  check('staging 文件名带正文指纹（非固定 facts-ch001.json）', Boolean(staged1) && staged1 !== 'ledger/staging/facts-ch001.json' && (await readFile(join(dir, staged1), 'utf8').catch(() => '')).includes('"basisHash"'), String(staged1))
  await writeFile(mainPath, makeText('第二版正文', 1150), 'utf8')
  const second = await forge.writeBackFacts(dir, 1)
  const all2 = await listPending(dir, { status: 'all' })
  const oldAfter = all2.find(item => item.id === item1.id)
  const open2 = await listPending(dir)
  const item2 = open2.find(item => item.gate === 'facts')
  check('同章重提取：旧 pending 标 redone、仅一条新 open、payload/staging 指向新结果', second.staged === true && oldAfter?.status === 'redone' && open2.filter(item => item.gate === 'facts').length === 1 && item2.id !== item1.id && item2.payload.staged !== staged1 && item2.payload.changes[0].to === '失踪', JSON.stringify({ old: oldAfter?.status, open: open2.map(x => [x.id, x.payload?.staged, x.payload?.changes?.[0]?.to]) }))
  await writeFile(mainPath, makeText('第三版正文未提取', 1200), 'utf8')
  const stale = await forge.approve(dir, item2.id, { decision: 'approve' })
  const cardBefore = (await readBible(dir, { includeBody: false })).find(card => card.id === 'char.shen')
  check('正文在提取后又变：批准旧 facts 被拒（stale，不写卡）', stale.effect?.stale === true && cardBefore?.data?.status !== '失踪', JSON.stringify({ effect: stale.effect, status: cardBefore?.data?.status }))
  const third = await forge.writeBackFacts(dir, 1)
  const item3 = (await listPending(dir)).find(item => item.gate === 'facts')
  const approved = item3 ? await forge.approve(dir, item3.id, { decision: 'approve' }) : null
  const cardAfter = (await readBible(dir, { includeBody: false })).find(card => card.id === 'char.shen')
  check('最新提取批准：只应用最新变更，staging 清理', third.staged === true && cardAfter?.data?.status === '在世' && approved?.effect?.stagedApplied === true, JSON.stringify({ third, effect: approved?.effect, status: cardAfter?.data?.status }))
  const facts = await readFacts(dir)
  check('旧 major（已故/失踪）没有写进卡或 fact 日志', !facts.some(entry => ['已故', '失踪'].includes(entry.to)), JSON.stringify(facts))
}

/* 5. 返修：带设定/出场卡、尊重关闭的参演开关、旧审校过期不放行 */
{
  const { dir, forge, fake } = await makeBook('revise-context', { cards: true })
  await mkdir(join(dir, 'ledger', 'performance'), { recursive: true })
  await writeFile(join(dir, 'ledger', 'performance', 'ch001.json'), JSON.stringify({ chapter: 1, brief: '旧演出简报_BRIEF_OFF', briefHash: 'old' }), 'utf8')
  await forge.saveDraft(dir, 1, makeText('原稿', 1100))
  await forge.reviewChapter(dir, 1)
  const revised = await forge.reviseChapter(dir, 1, { autoFinalize: false, extraInstruction: '只改一句' })
  const reviseCall = fake.state.calls.find(call => call.label === 'revise-ch001')
  check('关闭 characterPerformance 后返修不注入旧演出简报', !!reviseCall && !reviseCall.user.includes('旧演出简报_BRIEF_OFF'), String(reviseCall?.user ?? '').slice(0, 800))
  check('返修 prompt 带上本章出场资源卡（人物卡正文）', !!reviseCall && reviseCall.user.includes('话少，先看东西再看人'), String(reviseCall?.user ?? '').slice(0, 1200))
  check('返修执行成功并产生 fix 版本', revised.ok === true, JSON.stringify(revised).slice(0, 500))

  const staleBook = await makeBook('revise-stale')
  await staleBook.forge.saveDraft(staleBook.dir, 1, makeText('待修原稿', 1100))
  await staleBook.forge.reviewChapter(staleBook.dir, 1)
  await writeChapterOutline(staleBook.dir, {
    ch: 1, title: '雨夜改名', goal: '新目标', opposition: '新阻碍', turn: '新转折', cost: '新代价',
    seam_open: '新开', seam_close: '新收', uses: ['char.shen'], plants: [], resolves: [], body: '# 雨夜改名\n\n## 本章梗概\n\n新目标。\n',
  })
  const beforeCalls = staleBook.fake.state.calls.length
  const stale = await staleBook.forge.reviseChapter(staleBook.dir, 1, { autoFinalize: false })
  check('只改章纲/正文未变：返修拒绝旧报告，提示过期并重新审校', stale.ok === false && /过期/u.test(String(stale.reason ?? '')) && staleBook.fake.state.calls.length === beforeCalls, JSON.stringify(stale))

  const report = { overall: 'pass', verdicts: {}, issues: [], text_hash: 'a', outline_hash: 'old-outline', reviewer_version: 'rv', reviewer_model: 'p/m' }
  const fresh = reviewFreshness(report, { textHash: 'a', outlineHash: 'new-outline', reviewerVersion: 'rv', reviewerModel: 'p/m' })
  const modelStale = reviewFreshness({ ...report, outline_hash: 'new-outline' }, { textHash: 'a', outlineHash: 'new-outline', reviewerVersion: 'rv', reviewerModel: 'p/other' })
  check('审校新鲜度统一判定：章纲/模型变化为 stale', fresh.stale === true && fresh.outlineStale === true && modelStale.stale === true && modelStale.modelStale === true, JSON.stringify({ fresh, modelStale }))
  const guard = finalizeGuard({
    text: makeText('门', 60), review: { ...report, text_hash: textHash(makeText('门', 60)), outline_hash: 'o', reviewer_version: 'rv', reviewer_model: 'p/a' },
    outline: { title: '雨夜' }, rules: {}, requireReview: true, hash: textHash(makeText('门', 60)), outlineHash: 'o', reviewerVersion: 'rv', reviewerModel: 'p/b', seam: [],
  })
  check('定稿门：本书指定审校模型变化会拦下旧通过', guard.pass === false && guard.reasons.some(reason => reason.includes('审校模型')), JSON.stringify(guard.reasons))

  const longUser = reviewUser({ chapter: 2, text: `${'乙'.repeat(13000)}结尾锚点`, packText: `<章纲>\n${'甲'.repeat(7000)}\n</章纲>\n<角色视界 ch000>\n秘密\n</角色视界>`, scan: { issues: [] }, instruction: '严格一点' })
  check('reviewUser 不再静默 slice 章纲 6000/正文 12000', longUser.includes('结尾锚点') && longUser.includes('甲'.repeat(7000)) && longUser.includes('严格一点'))
  const refBook = await makeBook('ref-only')
  const ref = buildRevisionReference(await collectBook(refBook.dir, { includeBibleBody: true }), 1, { rules: {}, facts: [] })
  check('buildRevisionReference 返回本章出场资源/已发生事实通道', typeof ref === 'string' && ref.includes('本章出场资源') && ref.includes('话少'), ref.slice(0, 300))
}

/* 6. 角色视界：重提取清理消失的 auto 条目、保留 manual；第1章不得看到后续章视界 */
{
  const { dir } = await makeBook('minds', { cards: true })
  const cards = await readBible(dir, { includeBody: true })
  await applyMindObservations(dir, 2, { minds: [{ who: 'char.shen', goal: '第二章目标', learned: ['第二章暗号'] }, { who: 'char.aheng', goal: '阿蘅第二章目标' }] }, { cards })
  await applyMindObservations(dir, 2, { minds: [{ who: 'char.shen', goal: '新目标', learned: ['新知识'] }] }, { cards })
  const shen = await readMindFile(dir, 'char.shen')
  const aheng = await readMindFile(dir, 'char.aheng')
  check('重提取只含沈砚：阿蘅第2章旧 auto 条目被清理', !aheng.chapters['2'], JSON.stringify(aheng.chapters))
  check('沈砚第2章条目更新为新提取', shen.chapters['2']?.goal === '新目标' && !JSON.stringify(shen.chapters['2']).includes('第二章目标'), JSON.stringify(shen.chapters['2']))
  await applyMindObservations(dir, 2, { minds: [{ who: 'char.shen', learned: ['只保留阿蘅手填'] }] }, { cards })
  const { saveMindEntry } = await import('../lib/minds.js')
  await saveMindEntry(dir, 'char.aheng', { chapter: 2, goal: '作者手填目标' })
  await applyMindObservations(dir, 2, { minds: [{ who: 'char.shen', learned: ['再次提取'] }] }, { cards })
  const aheng2 = await readMindFile(dir, 'char.aheng')
  check('重提取不删除作者手填（manual）条目', aheng2.chapters['2']?.source === 'manual' && aheng2.chapters['2']?.goal === '作者手填目标', JSON.stringify(aheng2.chapters['2']))
  const fake = createFake()
  const book = { chapters: [{ n: 1, hasMain: true }, { n: 2, hasMain: true }] }
  await performCharacterAct({ llm: fake.llm, dir, book, id: 'char.shen', throughChapter: 0, scene: '门口有脚步声' })
  const call0 = fake.state.calls.at(-1)
  check('performCharacterAct(throughChapter=0)：不把后续章视界当第1章已知', !String(call0?.user ?? '').includes('新目标') && !String(call0?.user ?? '').includes('再次提取') && String(call0?.user ?? '').includes('截至第 0 章定稿'), String(call0?.user ?? '').slice(0, 800))
  await performCharacterAct({ llm: fake.llm, dir, book, id: 'char.shen', scene: '门口有脚步声' })
  const callLatest = fake.state.calls.at(-1)
  check('省略 throughChapter 的手动 act 仍取最新定稿章（回归）', String(callLatest?.user ?? '').includes('截至第 2 章定稿'), String(callLatest?.user ?? '').slice(0, 500))
}

/* 7. 世界重做：旧 facts/视界/staging 归档且不再被读出；旧 facts pending 被拒 */
{
  const { dir } = await makeBook('world-archive', { cards: true })
  await mkdir(join(dir, 'ledger', 'character-minds'), { recursive: true })
  await writeFile(join(dir, 'ledger', 'facts.jsonl'), JSON.stringify({ id: 'f1', chapter: 1, card: 'char.shen', field: 'status', to: '已故' }) + '\n', 'utf8')
  await writeFile(join(dir, 'ledger', 'character-minds', 'char.shen.json'), JSON.stringify({ id: 'char.shen', chapters: { '1': { goal: '旧世界目标' } } }), 'utf8')
  await mkdir(join(dir, 'ledger', 'staging'), { recursive: true })
  await writeFile(join(dir, 'ledger', 'staging', 'old.json'), '{}', 'utf8')
  await addPending(dir, { gate: 'facts', key: 'ch001', title: '旧事实', chapter: 1, payload: { changes: [] } })
  const archived = await archiveWorldDependencies(dir)
  const factsAfter = await readFacts(dir)
  const all = await listPending(dir, { status: 'all' })
  check('世界重做归档 facts/character-minds/staging，不再被 readFacts 读到', archived.archived.includes('facts.jsonl') && archived.archived.includes('character-minds') && archived.archived.includes('staging') && factsAfter.length === 0, JSON.stringify({ archived, factsAfter }))
  check('世界重做归档文件确实存在（可审计）', (await readFile(join(archived.archiveDir, 'facts.jsonl'), 'utf8')).includes('已故') && (await readFile(join(archived.archiveDir, 'character-minds', 'char.shen.json'), 'utf8')).includes('旧世界目标'), JSON.stringify(archived))
  check('世界重做把旧 facts pending 标 rejected', archived.clearedPending === 1 && all.some(item => item.gate === 'facts' && item.status === 'rejected'), JSON.stringify(all))
}

/* 8. 只读素材快照被改后不再进入证据（快照哈希失配不冒充原文） */
{
  const { dir } = await makeBook('ref-snapshot')
  await saveReference(dir, { id: 'ref-rain', title: '雨夜钟楼参考', text: '雨夜钟楼里有第七声钟响，守夜人把旧账册压在烛台下面。', uses: ['world'] })
  const terms = ['雨夜钟楼']
  const before = await retrieveReferenceEvidence(dir, { terms, uses: ['world'], maxBytes: 1600 })
  await writeFile(join(dir, 'references', 'ref-rain', 'source.md'), '雨夜钟楼被改写了，第七声钟响不再可信。\n', 'utf8')
  const after = await retrieveReferenceEvidence(dir, { terms, uses: ['world'], maxBytes: 1600 })
  check('只读素材快照被手改后：检索结果为空，不再引用旧哈希', before.evidence.length === 1 && after.evidence.length === 0, JSON.stringify({ before: before.evidence.length, after: after.evidence.length }))
}

await rm(base, { recursive: true, force: true }).catch(() => {})
console.log(`\n${passed}/${total} passed`)
if (passed !== total) process.exitCode = 1
