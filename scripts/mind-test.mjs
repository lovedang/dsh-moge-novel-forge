/**
 * 角色心智自检（不联网、不调用真实模型）：
 *   · 私有账本的解析、秘密边界、手填优先、按章回放
 *   · 定稿后事实回写里一次顺手产出 minds，不增加模型调用
 *   · 写前背包 / 审校提示拿到角色视界，但别人的秘密文本与总纲不进角色代理
 *   · 按需角色代理只拿自己的卡 + 私有视界 + 导演给的见闻
 *   · novel_character 工具注册与 list / show / update / act
 */
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS } from '../index.js'
import {
  collectBook,
  readBible,
  scaffoldBook,
  writeBibleCard,
  writeChapterOutline,
} from '../lib/book.js'
import { buildContextPack } from '../lib/context.js'
import { createLlm } from '../lib/llm.js'
import {
  applyMindObservations,
  buildCharacterActPrompt,
  loadMindBrief,
  loadMindRoster,
  mindPath,
  normalizeActResult,
  normalizeMindObservations,
  performCharacterAct,
  readMindFile,
  renderMindBrief,
  saveMindEntry,
  secretOfCard,
  viewAt,
} from '../lib/minds.js'
import { Forge } from '../lib/pipeline.js'
import { expandUser, reviewUser } from '../lib/prompts.js'
import { registerTools } from '../lib/tools.js'
import { writeTextAtomic } from '../lib/util.js'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
  return Boolean(ok)
}

const base = await mkdtemp(join(tmpdir(), 'novel-forge-mind-'))
const dir = join(base, 'book')
const dir2 = join(base, 'book-forge')
const chapters = {}
let factsValue = null
let captures = []
let mindActCalls = 0

function ctxForFake() {
  return {
    llm: {
      async *stream(options) {
        const system = String(options.system ?? '')
        const user = options.messages?.[0]?.content?.[0]?.text ?? ''
        captures.push({ system, user })
        let text = ''
        if (system.includes('你是这本书的设定管理员')) {
          text = JSON.stringify(factsValue)
        } else if (system.includes('你是这本小说里的具身角色代理')) {
          mindActCalls += 1
          text = JSON.stringify({
            intent: '把话头压回去，先弄清对方知道了多少',
            action: '拇指按住账册封皮，不翻页',
            speech: '你从哪里听来的？',
            inner: '不能让他看出第七页和我有关',
            risk: '',
          })
        } else if (system.includes('角色心智整理器')) {
          text = JSON.stringify({
            minds: [{ who: 'char.shen', learned: [{ text: '整理器确认顾九在隐瞒', about: 'char.gu' }], goal: '整理器重建的目标', note: '旧书回填。' }],
          })
        } else if (system.includes('你是这本书的执笔写手')) {
          text = `# 第2章 · 试探\n\n${'雨落在窗上，他把账册合上，看着对面的人。'.repeat(55)}`
        } else if (system.includes('你是这本书的审校')) {
          text = JSON.stringify({ overall: 'pass', verdicts: { consistency: 'pass', seam: 'pass', prose: 'pass', pace: 'pass', continuity: 'pass' }, issues: [], highlights: [] })
        } else if (system.includes('你是长篇小说的结构编辑')) {
          const span = /规划第 (\d+) 到第 (\d+) 章/.exec(user)
          const from = Number(span?.[1]) || 1
          const to = Number(span?.[2]) || from
          text = JSON.stringify(
            Array.from({ length: to - from + 1 }, (_, index) => ({
              n: from + index,
              title: `第${from + index}章`,
              summary: '沈默与顾九对质，账册第七页的归属有了变化。',
              goal: '逼顾九承认撕了账册第七页',
              opposition: '顾九拿旧规矩挡他',
              turn: '顾九先提起了沈默的秘密',
              cost: '沈默交出一页底稿',
              seam_open: '顾九要离开',
              seam_close: '顾九留下半张纸条',
              uses: ['char.shen', 'char.gu'],
              plants: [],
              resolves: [],
              beats: ['对质', '试探'],
            })),
          )
        } else if (system.includes('现在做「返修」')) {
          const current = /## 当前正文（[^\n]*）\n([\s\S]*?)\n\n只输出修改后的完整正文。/u.exec(user)
          text = current?.[1] ?? ''
        } else if (system.includes('你是这本书的责任编辑')) {
          text = '1. 剧情进展：沈默与顾九对质。\n2. 人物状态变化：两人互相提防。\n3. 伏笔：账册第七页仍未收回。'
        } else {
          text = '{}'
        }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 13 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
}

const config = { ...DEFAULTS, provider: 'fake', model: 'fake-1', maxChaptersPerCall: 3, characterPerformance: false, retryDelaysMs: [1, 1, 1] }

async function addCast(target) {
  await writeBibleCard(target, {
    kind: 'characters',
    id: 'char.shen',
    data: { name: '沈默', importance: 'protagonist', role: '修表匠' },
    body: '\n## 动机\n\n想知道表盖上的字。\n\n## 秘密\n\n他认得表盖上的字。\n',
  })
  await writeBibleCard(target, {
    kind: 'characters',
    id: 'char.gu',
    data: { name: '顾九', importance: 'antagonist', role: '码头帮话事人' },
    body: '\n## 动机\n\n要回那本账册。\n\n## 秘密\n\n撕掉第七页的就是他。\n',
  })
  await writeBibleCard(target, {
    kind: 'characters',
    id: 'char.other',
    data: { name: '路人甲', importance: 'major', role: '看门的' },
    body: '\n## 动机\n\n看完这一夜。\n',
  })
}

try {
  await scaffoldBook({ dir, title: '心智之书', genre: '悬疑', style: '冷峻', targetWords: 3000, chapterWords: 1000, premise: '一本会让人互相隐瞒的账册。', mode: 'auto' })
  await addCast(dir)
  const cards = await readBible(dir, { includeBody: true })
  check('秘密从人物卡「秘密」小节解析', secretOfCard(cards.find(card => card.id === 'char.shen')).includes('表盖上的字'))
  check('没写秘密的人物不伪造秘密', secretOfCard(cards.find(card => card.id === 'char.other')) === '')

  const before = viewAt(cards, await readMindFile(dir, 'char.shen'), 'char.shen', 0)
  check('初始视界：本人知道自己的秘密，别人默认不知道', before.ownSecret?.text.includes('表盖上的字') && before.secretBoundaries.some(item => item.secretOf === 'char.gu' && item.status === 'unaware'), JSON.stringify(before.secretBoundaries))
  const initialBrief = renderMindBrief([before])
  check('初始写作边界只列名字，不泄露秘密正文', initialBrief.includes('顾九的秘密') && !initialBrief.includes('撕掉第七页的就是他'), initialBrief.slice(0, 120))

  const observations = {
    minds: [
      {
        who: 'char.shen',
        learned: [{ text: '顾九承认第七页是他撕的', about: 'char.gu' }],
        stances: [{ toward: 'char.gu', attitude: '提防，不让他看见账册' }],
        goal: '问清顾九还藏了什么',
        plan: '先守住账册',
        emotion: '警觉',
        note: '第一次确认顾九不是旁观者。',
      },
      {
        who: 'char.gu',
        suspects: [{ text: '沈默认得表盖上的字', about: 'char.shen' }],
        plan: '盯住沈默的手',
        emotion: '戒备',
        note: '开始提防沈默。',
      },
      { who: 'char.ghost', goal: '不该被接受' },
      { who: 'char.other', learned: ['听见账册掉在地上'], note: '被吓了一跳。' },
    ],
  }
  const normalized = normalizeMindObservations(observations, cards)
  check('归一化：只接受在场人物，丢掉幽灵角色', normalized.length === 3 && !normalized.some(item => item.who === 'char.ghost'), normalized.map(item => item.who).join(','))
  const changed = await applyMindObservations(dir, 1, observations, { cards })
  check('角色私有账本写盘：shen / gu / other', changed.includes('char.shen') && changed.includes('char.gu') && changed.includes('char.other') && (await readFile(mindPath(dir, 'char.shen'), 'utf8')).includes('问清顾九还藏了什么'), changed.join(','))

  const shen1 = viewAt(cards, await readMindFile(dir, 'char.shen'), 'char.shen', 1)
  const gu1 = viewAt(cards, await readMindFile(dir, 'char.gu'), 'char.gu', 1)
  check('学到别人的秘密：认知和秘密边界一起变', shen1.learned.some(item => item.aboutName === '顾九') && shen1.secretBoundaries.find(item => item.secretOf === 'char.gu')?.status === 'knows')
  check('怀疑别人的秘密：只标怀疑，不升级成已知', gu1.secretBoundaries.find(item => item.secretOf === 'char.shen')?.status === 'suspects' && gu1.suspects.length === 1)
  const briefWithMinds = renderMindBrief([gu1])
  check('角色视界里仍保留未知边界与目标', briefWithMinds.includes('沈默的秘密') && briefWithMinds.includes('盯住沈默的手') && !briefWithMinds.includes('他认得表盖上的字'), briefWithMinds.slice(0, 160))

  // 重复回写同一章：覆盖 auto 条目，不叠两遍。
  await applyMindObservations(dir, 1, observations, { cards })
  const replaced = viewAt(cards, await readMindFile(dir, 'char.shen'), 'char.shen', 1)
  check('同一章重复回写是幂等的', replaced.timeline.length === 1 && replaced.goal === '问清顾九还藏了什么' && replaced.learned.length === 1, JSON.stringify({ n: replaced.timeline.length, goal: replaced.goal, learned: replaced.learned.length }))

  // 作者手填优先。
  await saveMindEntry(dir, 'char.shen', { chapter: 1, goal: '作者手填的目标', plan: '先不摊牌', note: '作者改过。' })
  await applyMindObservations(dir, 1, { minds: [{ who: 'char.shen', goal: '自动应该被挡住' }] }, { cards })
  const manual = viewAt(cards, await readMindFile(dir, 'char.shen'), 'char.shen', 1)
  check('作者手填的章不被自动回写覆盖', manual.goal === '作者手填的目标' && manual.timeline[0].source === 'manual', JSON.stringify({ goal: manual.goal, source: manual.timeline[0]?.source }))
  check(
    '手填只改目标时保留既有认知关联与对旁人的态度',
    manual.learned.some(item => item.about === 'char.gu' && item.aboutName === '顾九') &&
      manual.secretBoundaries.find(item => item.secretOf === 'char.gu')?.status === 'knows' &&
      manual.stances.some(item => item.toward === 'char.gu' && item.attitude.includes('提防')),
    JSON.stringify({ learned: manual.learned, stances: manual.stances }),
  )
  await applyMindObservations(dir, 2, { minds: [{ who: 'char.shen', goal: '第二章的目标' }] }, { cards })
  const at1 = viewAt(cards, await readMindFile(dir, 'char.shen'), 'char.shen', 1)
  const at2 = viewAt(cards, await readMindFile(dir, 'char.shen'), 'char.shen', 2)
  check('按章回放：ch1 还看不到 ch2 的目标', at1.timeline.length === 1 && at1.goal === '作者手填的目标' && at2.timeline.length === 2 && at2.goal === '第二章的目标', `${at1.goal}/${at2.goal}`)

  /* ------------------------------------------------ 真实 Forge + 假 LLM */
  await scaffoldBook({ dir: dir2, title: '流水线心智', genre: '悬疑', style: '冷峻', targetWords: 3000, chapterWords: 1000, premise: '两个人在雨夜对质。', mode: 'auto' })
  await addCast(dir2)
  await writeChapterOutline(dir2, { ch: 1, title: '夜雨', summary: '沈默收到账册。', seam_open: '收到账册', seam_close: '账册合上', uses: ['char.shen', 'char.gu'], plants: [], resolves: ['char.shen', 'char.gu'], beats: ['发现', '对质'] })
  await writeChapterOutline(dir2, { ch: 2, title: '试探', summary: '沈默和顾九互相试探。', seam_open: '账册合上', seam_close: '顾九离开', uses: ['char.shen', 'char.gu'], plants: [], resolves: ['char.shen', 'char.gu'], beats: ['试探', '隐瞒'] })
  await mkdir(join(dir2, 'chapters', '.ch001'), { recursive: true })
  const ch1Text = `# 第1章 · 夜雨\n\n${'沈默把账册推到灯下。顾九看着他的手。'.repeat(70)}\n`
  await writeTextAtomic(join(dir2, 'chapters', '.ch001', 'main.md'), ch1Text)

  const fakeCtx = ctxForFake()
  const llm = createLlm(fakeCtx, config, () => {})
  const forge = new Forge({ ctx: fakeCtx, config, llm })
  factsValue = {
    moves: [],
    status: [],
    items: [],
    control: [],
    allegiance: [],
    new: [],
    log: [{ who: 'char.shen', note: '把账册推到灯下。' }],
    minds: [
      { who: 'char.shen', learned: [{ text: '顾九在盯着自己的手', about: 'char.gu' }], stances: [{ toward: 'char.gu', attitude: '提防顾九' }], goal: '问清顾九还藏了什么', plan: '先守住账册', note: '确认顾九也在试探。' },
      { who: 'char.gu', goal: '拿回账册第七页', suspects: ['沈默认得表盖上的字'], note: '开始提防沈默。' },
    ],
  }
  const callsBeforeFacts = captures.length
  const facts = await forge.writeBackFacts(dir2, 1, { exec: { bookDir: dir2 } })
  check('事实回写的同一次模型调用顺手产出角色视界，不多调一次', captures.length === callsBeforeFacts + 1 && facts.minds === 2 && facts.mindIds.includes('char.gu'), JSON.stringify({ calls: captures.length - callsBeforeFacts, minds: facts.minds }))
  check('写回后盘上有两个角色的私有账本', (await readMindFile(dir2, 'char.shen')).chapters['1']?.goal === '问清顾九还藏了什么' && (await readMindFile(dir2, 'char.gu')).chapters['1']?.plan === '')
  check('自动回写保留对旁人的态度（stances 有生产者与落盘）', (await readMindFile(dir2, 'char.shen')).chapters['1']?.stances?.some(item => item.toward === 'char.gu' && item.attitude === '提防顾九'))
  const healthPending = await forge.health(dir2)
  check('体检提示已有角色视界记录时，重要角色没有私有记录', healthPending.findings.some(item => item.code === 'MIND_EMPTY' && item.message.includes('路人甲')), healthPending.findings.filter(item => item.code.startsWith('MIND_')).map(item => item.code).join(','))

  const book2 = await collectBook(dir2, { includeBibleBody: true })
  const roster = await loadMindRoster(dir2, book2)
  const rosterAt1 = await loadMindRoster(dir2, book2, { chapter: 1 })
  check('名册按最新定稿章给视界，也能按章回看', roster.latestFinalized === 1 && roster.chapter === 1 && rosterAt1.minds.some(item => item.id === 'char.shen' && item.hasState), JSON.stringify({ latest: roster.latestFinalized, chapter: roster.chapter }))

  const capturedStart = captures.length
  const chapter = await forge.writeChapter(dir2, 2, { exec: { bookDir: dir2 }, autoRepair: false })
  const writerCapture = captures.slice(capturedStart).find(item => item.system.includes('你是这本书的执笔写手'))
  check('写手写第 2 章拿到上一章为止的角色视界（不是第 2 章之后）', Boolean(writerCapture) && writerCapture.user.includes('<角色视界') && writerCapture.user.includes('问清顾九还藏了什么') && writerCapture.user.includes('绝不可提前说破') && writerCapture.user.includes('沈默的秘密'), writerCapture ? writerCapture.user.slice(writerCapture.user.indexOf('<角色视界'), writerCapture.user.indexOf('<角色视界') + 180) : 'no writer call')
  check('写手拿到角色视界后正常产出版本文件', chapter.n === 2 && chapter.version === 'v1' && chapter.words > 500, JSON.stringify({ version: chapter.version, words: chapter.words }))

  const finalized2 = await forge.finalizeAndRecord(dir2, 2, { skipReview: true, exec: { bookDir: dir2 } })
  const shen2 = viewAt(await readBible(dir2, { includeBody: true }), await readMindFile(dir2, 'char.shen'), 'char.shen', 2)
  check('完整定稿链（定稿→维护→事实回写→角色视界）自动长出第 2 章', finalized2.ok === true && shen2.timeline.length === 2 && shen2.timeline[1].note === '确认顾九也在试探。' && shen2.goal === '问清顾九还藏了什么', JSON.stringify({ ok: finalized2.ok, timeline: shen2.timeline.map(item => item.chapter), goal: shen2.goal }))
  const facts2Capture = [...captures].reverse().find(item => item.system.includes('你是这本书的设定管理员'))
  check(
    '事实回写读取上一章私有视界，避免把旧知重复写成新变化',
    Boolean(facts2Capture) && facts2Capture.user.includes('上一章结束时的角色私有视界') && facts2Capture.user.includes('问清顾九还藏了什么') && facts2Capture.user.includes('不要把旧知重复写成'),
    facts2Capture ? facts2Capture.user.slice(0, 200) : 'no facts capture',
  )

  const views = await loadMindBrief(dir2, (await readBible(dir2, { includeBody: true })), { throughChapter: 1, presentIds: ['char.shen', 'char.gu'] })
  const pack = buildContextPack(book2, 2, { minds: views, mindChapter: 1 })
  const reviewWith = reviewUser({ chapter: 2, text: '正文。', packText: pack.text, scan: { issues: [] } })
  const reviewWithout = reviewUser({ chapter: 2, text: '正文。', packText: '<章纲>\n本章\n</章纲>', scan: { issues: [] } })
  check('背包里的角色视界带截止章与边界', pack.text.includes('<角色视界（截至 ch001 定稿）>') && pack.text.includes('绝不可提前说破'))
  check('审校提示只在有角色视界时附上认知边界规则，并单独切出不被章纲 6000 字截断', reviewWith.includes('角色认知边界') && reviewWith.includes('沈默的秘密') && !reviewWithout.includes('角色认知边界'))

  /* --------------------------------------------------- 按需角色代理隔离 */
  captures = []
  const actBefore = mindActCalls
  const actFileBefore = await readFile(mindPath(dir2, 'char.gu'), 'utf8')
  const act = await performCharacterAct({
    llm,
    dir: dir2,
    book: book2,
    id: 'char.gu',
    chapter: 1,
    scene: '沈默把账册推到灯下，问他：「第七页是不是你撕的？」',
    question: '你会怎么回应？',
    exec: { bookDir: dir2 },
  })
  const actCapture = captures[0]
  const actFileAfter = await readFile(mindPath(dir2, 'char.gu'), 'utf8')
  check('按需角色代理调用完成并归一化', mindActCalls === actBefore + 1 && act.character.name === '顾九' && act.result.intent.includes('压回去') && act.result.speech.includes('你从哪里'), JSON.stringify(act.result))
  check('角色代理只带自己的卡与私有视界（含自己的秘密）', actCapture.user.includes('撕掉第七页的就是他') && actCapture.user.includes('拿回账册第七页') && actCapture.user.includes('沈默把账册推到灯下'), actCapture.user.slice(0, 100))
  check('角色代理看不到别人的秘密、目标或总纲', !actCapture.user.includes('他认得表盖上的字') && !actCapture.user.includes('问清顾九还藏了什么') && !actCapture.user.includes('三幕') && !actCapture.user.includes('<角色视界'))
  check('角色代理只是提案：私有账本不变', actFileBefore === actFileAfter)
  check('角色代理提示的构造者不泄露边界名单', (() => {
    const prompt = buildCharacterActPrompt({ card: { id: 'char.gu', data: { name: '顾九' }, body: '\n## 秘密\n\n撕掉第七页的就是他。' }, view: { id: 'char.gu', goal: '', plan: '盯住沈默的手', emotion: '', knowledge: [], stances: [], secretBoundaries: gu1.secretBoundaries }, chapter: 1, scene: '见闻', question: '问' })
    return prompt.user.includes('盯住沈默的手') && !prompt.user.includes('沈默的秘密') && !prompt.user.includes('表盖上的字')
  })())
  check('归一化角色代理输出：空对象不接受', normalizeActResult({}) === null && normalizeActResult({ intent: '  ' }) === null)

  /* ------------------------------------------------------------ 工具 */
  const registered = []
  const toolCtx = { tools: { register: spec => { registered.push(spec); return () => {} } } }
  registerTools(toolCtx, forge, config, () => {})
  const characterTool = registered.find(spec => spec.name === 'novel_character')
  check('注册了 novel_character 工具', Boolean(characterTool), registered.map(spec => spec.name).join(','))
  const listed = await characterTool.execute({ book: dir2, action: 'list' }, { bookDir: dir2 })
  check('novel_character list：列出人物与自己已记录的进展', listed.includes('角色视界 · 共 3 人') && listed.includes('沈默') && listed.includes('顾九') && listed.includes('问清顾九还藏了什么'), listed.slice(0, 140))
  const shown = await characterTool.execute({ book: dir2, action: 'show', character: 'char.gu', chapter: 1 }, { bookDir: dir2 })
  check('novel_character show：给私有视界与秘密边界', shown.includes('认知边界') && shown.includes('怀疑：') && shown.includes('还不知道 沈默的秘密') && shown.includes('顾九'), shown.slice(0, 160))
  const updated = await characterTool.execute({ book: dir2, action: 'update', character: 'char.other', chapter: 1, goal: '想早点收工', learned: '听见账册落地\n看见两人对峙', note: '作者补一笔。' }, { bookDir: dir2 })
  check('novel_character update：作者补充走手填优先', updated.includes('已保存') && updated.includes('想早点收工') && (await readMindFile(dir2, 'char.other')).chapters['1']?.source === 'manual')
  const healthAfterUpdate = await forge.health(dir2)
  check('补齐所有重要角色记录后体检不再提示缺失', !healthAfterUpdate.findings.some(item => item.code === 'MIND_EMPTY'), healthAfterUpdate.findings.filter(item => item.code.startsWith('MIND_')).map(item => item.code).join(','))
  await writeTextAtomic(join(dir2, 'ledger', 'character-minds', 'ghost.json'), JSON.stringify({ version: 1, id: 'char.ghost', chapters: { '1': { chapter: 1, source: 'auto', at: 1, learned: [], suspects: [], misbeliefs: [], goal: '不该有卡', plan: '', emotion: '', note: '', stances: [] } } }))
  const healthOrphan = await forge.health(dir2)
  check('体检发现人物卡已不在的私有账本孤儿文件', healthOrphan.findings.some(item => item.code === 'MIND_ORPHAN' && item.severity === 'warn' && item.message.includes('char.ghost')), healthOrphan.findings.filter(item => item.code.startsWith('MIND_')).map(item => item.code).join(','))
  await rm(join(dir2, 'ledger', 'character-minds', 'ghost.json'), { force: true })
  captures = []
  const toolAct = await characterTool.execute({ book: dir2, action: 'act', character: 'char.gu', chapter: 1, scene: '沈默盯着他的手。', question: '你会说什么？' }, { bookDir: dir2 })
  const runs = await forge.runs.list(dir2)
  check('novel_character act：进统一运行观测并有可读结果', toolAct.includes('角色代理') && toolAct.includes('意图：') && toolAct.includes('台词：') && runs.runs.some(run => run.action === 'character' && run.status === 'done'), toolAct.slice(0, 140))
  check('novel_character act：走了模型调用', captures.some(item => item.system.includes('具身角色代理')))

  const rebuilt = await forge.rebuildCharacterMinds(dir2, { from: 1, to: 1, exec: { bookDir: dir2 } })
  const rebuiltShen = viewAt((await readBible(dir2, { includeBody: true })), await readMindFile(dir2, 'char.shen'), 'char.shen', 1)
  check('旧书回填：按章节调用整理器写成 auto 视界', rebuilt.chapters === 1 && rebuilt.updated === 1 && rebuiltShen.goal === '整理器重建的目标' && rebuiltShen.learned.some(item => item.text.includes('整理器确认')), JSON.stringify({ rebuilt, goal: rebuiltShen.goal }))
  const rebuiltOther = viewAt((await readBible(dir2, { includeBody: true })), await readMindFile(dir2, 'char.other'), 'char.other', 1)
  check('旧书回填不覆盖作者手填', rebuiltOther.goal === '想早点收工' && rebuiltOther.timeline[0]?.source === 'manual', JSON.stringify({ goal: rebuiltOther.goal, source: rebuiltOther.timeline[0]?.source }))

  /* ------------------------------------------- 深度接入：预算、返修、规划、摘要 */
  const synthetic = ['甲', '乙', '丙', '丁'].map((name, index) => ({
    id: `char.test${index}`,
    name,
    importance: 'major',
    goal: `${name}此刻要查清账册最后一页的下落`,
    plan: `${name}准备今夜独自去码头翻旧账`,
    emotion: `${name}强压着不安`,
    knowledge: Array.from({ length: 8 }, (_, item) => ({
      kind: 'learned',
      chapter: 1,
      text: `${name}知道第${item + 1}件旧事：账册第三页的墨迹和码头那晚的潮声对不上。`,
    })),
    stances: [{ toward: 'char.gu', towardName: '顾九', attitude: '戒备' }],
    secretBoundaries: [{ secretOf: `char.secret${index}`, ownerName: `${name}的对手`, status: 'unaware' }],
  }))
  const compact = renderMindBrief(synthetic, { budgetBytes: 2400, role: 'writer' })
  const compactCount = name => compact.split(name).length - 1
  check(
    '角色视界按预算分配：四人全部保留目标与秘密边界，输出不超过预算',
    Buffer.byteLength(compact, 'utf8') <= 2400 &&
      synthetic.every(view => compact.includes(`### ${view.name}`)) &&
      compact.split('绝不可提前说破').length - 1 === 4 &&
      compactCount('此刻目标') === 4 &&
      !compact.includes('已截断'),
    JSON.stringify({ bytes: Buffer.byteLength(compact, 'utf8'), heads: synthetic.filter(view => compact.includes(`### ${view.name}`)).length, boundaries: compact.split('绝不可提前说破').length - 1 }),
  )
  const fullNoBudget = renderMindBrief(synthetic)
  check('角色视界不传预算时仍返回全量（工具/测试用）', !fullNoBudget.includes('…') && fullNoBudget.includes('第8件旧事'))
  const expandPrompt = expandUser({ text: '原稿正文', targetWords: 1000, minWords: 850, maxWords: 1150, currentWords: 500, minds: '### 沈默\n- 绝不可提前说破：顾九的秘密' })
  check('初稿补足篇幅时也携带角色视界与认知边界', expandPrompt.includes('角色视界与认知边界') && expandPrompt.includes('顾九的秘密') && expandPrompt.includes('原稿正文'))

  const fallbackViews = await loadMindBrief(dir2, await readBible(dir2, { includeBody: true }), { throughChapter: 2, presentIds: ['loc.nowhere'] })
  check('章纲只引用地点/物品时，角色视界回退到最重要角色，而不是整块为空', fallbackViews.length === 3 && fallbackViews[0].id === 'char.shen', fallbackViews.map(view => view.id).join(','))
  const scopedViews = await loadMindBrief(dir2, await readBible(dir2, { includeBody: true }), { throughChapter: 2, presentIds: ['char.gu'] })
  check('章纲列出了具体角色时只取该角色，不滥塞名册', scopedViews.length === 1 && scopedViews[0].id === 'char.gu', scopedViews.map(view => view.id).join(','))

  captures = []
  await forge.planChapters(dir2, { from: 3, to: 3, exec: { bookDir: dir2 } })
  const plannerCapture = captures.find(item => item.system.includes('你是长篇小说的结构编辑'))
  check(
    '规划器拿到上一章截止的角色视界（目标/打算/认知边界），章纲不再是盲目编排',
    Boolean(plannerCapture) &&
      plannerCapture.user.includes('各角色此刻的私有视界（规划时参考）') &&
      plannerCapture.user.includes('问清顾九还藏了什么') &&
      plannerCapture.user.includes('绝不可提前说破') &&
      plannerCapture.user.includes('不要让他们直接使用尚未得知的秘密'),
    plannerCapture ? plannerCapture.user.slice(plannerCapture.user.indexOf('各角色此刻的私有视界'), plannerCapture.user.indexOf('各角色此刻的私有视界') + 260) : 'no planner capture',
  )

  captures = []
  const revised = await forge.reviseChapter(dir2, 2, {
    autoFinalize: false,
    extraInstruction: '把沈默的台词收紧一点，其余保持。',
    exec: { bookDir: dir2 },
  })
  const reviseCapture = captures.find(item => item.system.includes('现在做「返修」'))
  check(
    '返修提示拿到角色视界与认知边界（不再让改稿模型盲改）',
    revised.ok === true &&
      Boolean(reviseCapture) &&
      reviseCapture.user.includes('角色视界与认知边界') &&
      reviseCapture.user.includes('整理器重建的目标') &&
      reviseCapture.user.includes('绝不可提前说破') &&
      reviseCapture.system.includes('守住角色视界'),
    revised.ok ? (reviseCapture ? reviseCapture.user.slice(reviseCapture.user.indexOf('角色视界与认知边界'), reviseCapture.user.indexOf('角色视界与认知边界') + 180) : 'no revise capture') : JSON.stringify(revised),
  )

  captures = []
  const rolling = await forge.writeRolling(dir2, { from: 1, to: 2, exec: { bookDir: dir2 } })
  const summaryCapture = captures.find(item => item.system.includes('你是这本书的责任编辑'))
  check(
    '滚动摘要拿到角色私有状态与认知边界（把“谁还不能知道什么”写进下一批记忆）',
    rolling.updated === true &&
      Boolean(summaryCapture) &&
      summaryCapture.user.includes('各角色此刻的私有状态与认知边界') &&
      summaryCapture.user.includes('问清顾九还藏了什么') &&
      summaryCapture.user.includes('绝不可提前说破'),
    rolling.updated ? (summaryCapture ? summaryCapture.user.slice(summaryCapture.user.indexOf('各角色此刻的私有状态'), summaryCapture.user.indexOf('各角色此刻的私有状态') + 180) : 'no summary capture') : JSON.stringify(rolling),
  )

  // 生命周期：条目记下依据的正文哈希；正文改过而视界未重算时标 stale，并在渲染里明确提醒
  const mainRel = join('chapters', '.ch001', 'main.md')
  const mainText = await readFile(join(dir2, mainRel), 'utf8')
  const freshRoster = await loadMindRoster(dir2, await collectBook(dir2), { throughChapter: 1 })
  const freshViews = freshRoster.minds.filter(view => view.hasState)
  check(
    '视界生命周期：定稿回写后的条目带 basisHash，读回为 current',
    freshViews.length > 0 && freshViews.every(view => typeof view.basisHash === 'string' && view.basisHash.length > 0 && view.freshness === 'current'),
    JSON.stringify(freshViews.map(view => [view.id, view.freshness, view.basisHash])),
  )
  await writeTextAtomic(join(dir2, mainRel), `${mainText}\n\n补写一句以验证正文变更。\n`)
  const staleRoster = await loadMindRoster(dir2, await collectBook(dir2), { throughChapter: 1 })
  const staleView = staleRoster.minds.find(view => view.hasState)
  check(
    '视界生命周期：正文被改过 → 旧视界标 stale，渲染明确显示待重算',
    Boolean(staleView) && staleView.freshness === 'stale' && renderMindBrief([staleView], { budgetBytes: 4200, role: 'writer' }).includes('旧视界待重算'),
    JSON.stringify({ freshness: staleView?.freshness, text: staleView ? renderMindBrief([staleView], { budgetBytes: 4200, role: 'writer' }).slice(0, 80) : '' }),
  )
  await writeTextAtomic(join(dir2, mainRel), mainText)

  const mindDir = join(dir2, 'ledger', 'character-minds')
  await rm(mindDir, { recursive: true, force: true })
  await writeTextAtomic(mindDir, 'blocker')
  const failedMind = await forge.writeBackFacts(dir2, 1, { exec: { bookDir: dir2 } })
  check('角色视界写入失败会显式报告（交给维护层下次补做），不再静默吞掉', typeof failedMind.mindsError === 'string' && failedMind.mindsError.length > 0, JSON.stringify(failedMind))
} catch (error) {
  check('角色心智自检没有异常中断', false, String(error?.stack ?? error))
} finally {
  await rm(base, { recursive: true, force: true }).catch(() => {})
}

const failed = results.filter(item => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
