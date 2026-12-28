/**
 * 0.38 角色参演（草稿层）自检：真实 Forge.writeChapter + 内存假 LLM，不联网。
 *
 * 验证：选角只用 uses 的在场角色；角色先演→一次边界评审→批准台词/动作进 writer prompt；
 * 复审修订/拒绝/失败降级；关闭开关零新调用；audit ledger 与 ContextManifest；不写正史。
 */
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS } from '../index.js'
import { Forge } from '../lib/pipeline.js'
import { scaffoldBook, writeBibleCard, writeChapterOutline, readBookMeta, writeBookMeta, textHash } from '../lib/book.js'
import { countWords } from '../lib/util.js'
import { performanceCast, buildPerformanceScene, normalizePerformanceGuard, renderPerformanceBrief, readPerformanceRecord } from '../lib/performance.js'
import { writerUser, reviseUser, expandUser } from '../lib/prompts.js'
import { buildContextPack } from '../lib/context.js'

let passed = 0
let total = 0
function check(name, condition, detail = '') {
  total += 1
  if (condition) passed += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${name}${detail && !condition ? ` — ${detail}` : ''}`)
}

const base = await mkdtemp(join(tmpdir(), 'novel-perf-'))
check('插件默认 characterPerformance=true（可用书级/插件开关关闭）', DEFAULTS.characterPerformance === true)
const sleepText = '雨落在旧街的瓦檐上，顺着门框滴到青砖。沈砚把账本压在柜台边，抬头看了一眼门口。阿蘅抱着钥匙站在那里，手指扣紧木框，没有让开。'
function chapterBody() {
  let text = ''
  while (countWords(text) < 1200) text += `${sleepText}\n\n`
  return text.trim()
}
const CHAPTER = chapterBody()

function createFake() {
  const state = {
    calls: [],
    guardMode: 'adopt',
    actorFail: false,
    guardThrow: false,
  }
  const llm = {
    async complete(params) {
      state.calls.push({ method: 'complete', label: params.label, system: params.system, user: params.user })
      return { text: CHAPTER, usage: { inputTokens: 11, outputTokens: 22 } }
    },
    async completeJson(params) {
      state.calls.push({ method: 'completeJson', label: params.label, system: params.system, user: params.user })
      if (String(params.label ?? '').startsWith('character-')) {
        if (state.actorFail) throw new Error('ACTOR_DOWN')
        const hit = /## 人物卡：[^\n]*（(char\.[^）]+)）/.exec(String(params.user ?? ''))
        const id = hit?.[1] ?? 'char.unknown'
        return {
          value: { intent: `${id}要拦住对方`, action: `${id}把手按在门框上`, speech: `${id}说：站住。`, inner: `${id}心里一沉` },
          raw: { provider: 'fake', model: 'fake-1' },
        }
      }
      if (String(params.label ?? '').startsWith('performance-guard')) {
        if (state.guardThrow) throw new Error('GUARD_DOWN')
        const ids = [...String(params.user ?? '').matchAll(/## 角色演出：[^\n]*（(char\.[^）]+)）/gu)].map(match => match[1])
        if (state.guardMode === 'missing') return { value: { characters: [] }, raw: { provider: 'fake', model: 'fake-1' } }
        if (state.guardMode === 'reject') {
          return { value: { characters: ids.map(id => ({ characterId: id, decision: 'reject', reasons: ['测试拒绝'], adopted: {} })) }, raw: {} }
        }
        if (state.guardMode === 'revise') {
          return {
            value: {
              characters: ids.map(id => ({
                characterId: id,
                decision: 'revise',
                reasons: ['测试最小删改'],
                scores: { fidelity: 5, boundary: 5 },
                adopted: { intent: `${id}的修订意图`, action: `${id}的修订动作`, speech: `${id}的修订台词`, inner: '' },
              })),
            },
            raw: {},
          }
        }
        if (state.guardMode === 'mixed') {
          return {
            value: {
              characters: ids.map(id => id === 'char.shen'
                ? { characterId: id, decision: 'adopt', adopted: {} }
                : { characterId: id, decision: 'reject', reasons: ['测试拒用'], adopted: {} }),
            },
            raw: {},
          }
        }
        return { value: { characters: ids.map(id => ({ characterId: id, decision: 'adopt', reasons: [], adopted: {} })) }, raw: {} }
      }
      if (String(params.label ?? '').startsWith('review-')) {
        return {
          value: { overall: 'pass', verdicts: { consistency: 'pass', seam: 'pass', prose: 'pass', pace: 'pass', continuity: 'pass' }, issues: [], highlights: [] },
          raw: { provider: 'fake', model: 'fake-1' },
        }
      }
      throw new Error(`unexpected completeJson label ${params.label}`)
    },
    setEventHook() {},
    setBudgetCheck() {},
  }
  return { llm, state }
}

async function makeBook(name, { config = {}, tuning = {} } = {}) {
  const dir = join(base, name)
  await scaffoldBook({ dir, title: '参演测试', genre: '都市悬疑', style: '冷峻克制', targetWords: 2400, chapterWords: 1200, premise: '修表匠发现账本少了一页。', mode: 'auto' })
  await writeBibleCard(dir, { kind: 'characters', id: 'char.shen', data: { name: '沈砚', importance: 'protagonist', aliases: [] }, body: '\n## 性格\n\n话少，先看东西再看人。\n' })
  await writeBibleCard(dir, { kind: 'characters', id: 'char.aheng', data: { name: '阿蘅', importance: 'antagonist' }, body: '\n## 性格\n\n站在门口，先问别人要什么。\n' })
  await writeChapterOutline(dir, {
    ch: 1, title: '门后的雨', goal: '把账本留在铺里', opposition: '阿蘅挡在门口', turn: '雨落下来', cost: '他交出了钥匙',
    seam_open: '沈砚站在门口，阿蘅把账本抱在胸前。', seam_close: '沈砚把钥匙放在柜台上，走进雨里。',
    uses: ['char.shen', 'char.aheng'], plants: [], resolves: [],
    body: '# 门后的雨\n\n## 本章梗概\n\n沈砚和阿蘅在门口对峙。\n\n## 节拍\n\n1. 阿蘅挡在门口，要他把账本留下。\n2. 雨落下来，他交出钥匙。\n\n## 戏剧契约\n\n- 目标：把账本留在铺里\n',
  })
  let meta = await readBookMeta(dir)
  meta.tuning = { ...(meta.tuning ?? {}), ...tuning }
  await writeBookMeta(dir, meta)
  const configFull = { ...DEFAULTS, provider: 'fake', model: 'fake-1', characterPerformance: true, ...config }
  const { llm, state } = createFake()
  const forge = new Forge({ ctx: {}, config: configFull, llm })
  return { dir, forge, llm, state, config: configFull }
}

const callLabels = state => state.calls.map(call => call.label)
const writerCall = state => state.calls.find(call => call.label === 'write-ch001')
const guardCall = state => state.calls.find(call => call.label === 'performance-guard-ch001')
const roleCalls = state => state.calls.filter(call => String(call.label ?? '').startsWith('character-'))

/* ------------------------------------------------------ 纯函数 */
const castBook = {
  bible: [
    { kind: 'character', id: 'char.a', data: { name: '甲一', importance: 'supporting' } },
    { kind: 'character', id: 'char.b', data: { name: '乙二', importance: 'supporting' } },
    { kind: 'character', id: 'char.c', data: { name: '丙三', importance: 'supporting' } },
    { kind: 'character', id: 'char.hero', data: { name: '主角', importance: 'protagonist' } },
    { kind: 'location', id: 'loc.x', data: { name: '甲一' } },
  ],
}
const castOutline = { ch: 4, uses: ['char.a', 'char.b', 'char.hero', 'loc.x'], seam_open: '甲一推开木门，雨声压进来。', beats: ['甲一把灯举高，照着墙上的旧账。'], summary: '整章梗概：主角会在钟楼揭穿真相。', turn: '隐藏转折。', cost: '隐藏代价。' }
{
  const scene = buildPerformanceScene(castOutline, 4)
  check('参演场景只取 seam_open + 第一拍，不含整章 summary/turn/cost', scene.includes('甲一推开木门') && scene.includes('本章开场节拍') && !scene.includes('整章梗概') && !scene.includes('隐藏转折') && !scene.includes('隐藏代价'), scene)
  check('参演场景：无 beats 时退回 summary', buildPerformanceScene({ summary: '只有梗概' }, 1).includes('只有梗概'))
  const cast = performanceCast(castBook, castOutline, { sceneText: scene })
  check('参演选角：只取 outline.uses 的 character，取到场景中名字出现的 + 主角；不取非 uses/非人物', JSON.stringify(cast.map(item => item.id)) === JSON.stringify(['char.a', 'char.hero']), JSON.stringify(cast))
  check('参演选角：不把 plants/resolves 或仅摘要提到的角色拉来演', performanceCast(castBook, { uses: ['char.b'], plants: ['char.a'], resolves: ['char.c'], seam_open: '' }, { sceneText: '乙二站在柜台前' }).map(item => item.id).join(',') === 'char.b')
}
const rawAct = { character: { id: 'char.a', name: '甲' }, result: { intent: '原意图', action: '原动作', speech: '原台词', inner: '原内心', risk: 'risk 字段不入简报' } }
{
  const adopt = normalizePerformanceGuard({ characters: [{ characterId: 'char.a', decision: 'adopt' }] }, [rawAct])[0]
  check('守门 adopt：采用原始字段', adopt.decision === 'adopt' && adopt.fields.speech === '原台词' && !('risk' in adopt.fields))
  const revise = normalizePerformanceGuard({ characters: [{ characterId: 'char.a', decision: 'revise', adopted: { speech: '改后台词', action: '改后动作' } }] }, [rawAct])[0]
  check('守门 revise：只用 adopted 字段', revise.decision === 'revise' && revise.fields.speech === '改后台词' && revise.fields.action === '改后动作' && revise.fields.intent === undefined)
  const rejected = normalizePerformanceGuard({ characters: [{ characterId: 'char.a', decision: 'reject' }] }, [rawAct])[0]
  const missing = normalizePerformanceGuard({ characters: [] }, [rawAct])[0]
  check('守门 reject / 缺失：不采用任何演出字段', rejected.fields === null && missing.fields === null && missing.decision === 'skipped')
  const brief = renderPerformanceBrief([{ name: '甲', fields: { speech: '原台词' } }])
  check('演出简报含必须采用指令与原台词、角色名', brief.includes('必须写进本章草稿') && brief.includes('甲') && brief.includes('原台词') && brief.includes('原样'))
  check('演出简报：空采用集返回空串', renderPerformanceBrief([]) === '')
}
{
  const pack = buildContextPack({
    meta: { title: '测试', genre: '悬疑', style: '克制', chapter_words: 1000, target_chapters: 1, tuning: {} },
    bible: [], chapters: [{ n: 1, hasMain: false, versions: [], outline: { ch: 1, title: '一', summary: '一', uses: [], beats: [] } }], batches: [], storySoFar: '', master: '', arc: '', idea: '',
  }, 1, {})
  const wu = writerUser(pack.text, { title: '测试', genre: '悬疑', style: '克制' }, { chapter: 1, targetWords: 1000, styleProfile: '', performance: 'BRIEF_X' })
  check('writerUser 注入 performance，并仍在交稿前自查之前', wu.includes('BRIEF_X') && wu.indexOf('BRIEF_X') < wu.indexOf('## 交稿前自查'))
  const ru = reviseUser({ chapter: 1, outline: {}, currentText: '旧文', issues: [{ problem: '修' }], extraInstruction: '', performance: 'BRIEF_X' })
  check('reviseUser 带 performance 简报', ru.includes('BRIEF_X'))
  const eu = expandUser({ text: '旧文', targetWords: 1000, minWords: 850, maxWords: 1150, currentWords: 500, performance: 'BRIEF_X' })
  check('expandUser 带 performance 简报', eu.includes('BRIEF_X'))
}

/* ------------------------------------------------------ 全链路：启用 + adopt */
{
  const { dir, forge, state } = await makeBook('adopt')
  const before = { toml: await readFile(join(dir, 'book.toml'), 'utf8'), bible: await readFile(join(dir, 'bible', 'characters', 'shen.md'), 'utf8') }
  const result = await forge.writeChapter(dir, 1)
  const wl = callLabels(state)
  const seq = wl.filter(label => label !== 'repair-ch001' && label !== 'expand-ch001')
  const roleOnce = seq.filter(label => String(label).startsWith('character-'))
  check('启用参演：先调用两个在场角色代理 + 一次守门 + 写手', roleOnce.length === 2 && seq.includes('performance-guard-ch001') && seq.includes('write-ch001') && seq.indexOf('performance-guard-ch001') > Math.max(...roleOnce.map(label => seq.indexOf(label))) && seq.indexOf('write-ch001') > seq.indexOf('performance-guard-ch001'), seq.join(','))
  check('启用参演：写手 prompt 含已批准演出块与原台词', Boolean(writerCall(state)) && writerCall(state).user.includes('已批准的角色演出') && writerCall(state).user.includes('char.shen说：站住。') && writerCall(state).user.includes('char.aheng说：站住。'))
  check('启用参演：写手 prompt 不含未采用的 risk/评审字段名', Boolean(writerCall(state)) && !writerCall(state).user.includes('risk 字段'))
  check('启用参演：writeChapter 返回值带 performance 摘要', result.performance?.status === 'ok' && result.performance.used.length === 2, JSON.stringify(result.performance))
  const record = await readPerformanceRecord(dir, 1)
  check('ledger/performance/ch001.json 落盘：ok / cast / used / briefHash', record?.status === 'ok' && record.cast.length === 2 && record.used.length === 2 && record.briefHash === textHash(record.brief) && record.brief.includes('已批准的角色演出'))
  const receipt = JSON.parse(await readFile(join(dir, 'ledger', 'context', 'latest-ch001-write.json'), 'utf8'))
  check('ContextManifest：有角色参演演出块（pinned）与 performance 源 hash', receipt.blocks.some(block => block.id === 'performance' && block.name === '角色参演演出' && block.pinned) && receipt.sourceVersions.performance === record.briefHash, JSON.stringify(receipt.sourceVersions))
  const wf = await stat(join(dir, 'chapters', '.ch001', result.path.split(/[\\/]/).pop()))
  check('草稿版本已落盘，main.md 未生成', wf.isFile() && !(await stat(join(dir, 'chapters', '.ch001', 'main.md')).then(() => true).catch(() => false)))
  const after = { toml: await readFile(join(dir, 'book.toml'), 'utf8'), bible: await readFile(join(dir, 'bible', 'characters', 'shen.md'), 'utf8') }
  check('角色参演不自动改 book.toml / 人物卡 / 正史', before.toml === after.toml && before.bible === after.bible && !(await stat(join(dir, 'ledger', 'facts.jsonl')).then(() => true).catch(() => false)))

  // 返修/补足 prompt 会带同一份批准演出
  const wu = writerUser('', { title: '测试', genre: '悬疑', style: '克制' }, { chapter: 1, targetWords: 1000, performance: record.brief })
  check('写手 prompt 中已批准台词可直接作为执行指令', wu.includes('char.shen说：站住。') && wu.includes('char.aheng说：站住。'))
}

/* ------------------------------------------------------ 返修沿用已批准演出 */
{
  const { dir, forge, state } = await makeBook('reviseflow')
  const first = await forge.writeChapter(dir, 1)
  const current = await readFile(join(dir, first.path), 'utf8')
  forge.readReviewDetails = async () => ({ issues: [], text_hash: textHash(current) })
  const revised = await forge.reviseChapter(dir, 1, { extraInstruction: '把阿蘅的声音改冷一点', autoFinalize: false })
  const reviseCall = state.calls.find(call => call.label === 'revise-ch001')
  const receipt = JSON.parse(await readFile(join(dir, 'ledger', 'context', 'latest-ch001-revise.json'), 'utf8'))
  check('reviseChapter 把已批准角色演出带入返修 prompt', !!reviseCall && reviseCall.user.includes('已批准的角色演出') && reviseCall.user.includes('char.shen说：站住。') && revised?.n === 1, JSON.stringify({ revised, labels: callLabels(state) }).slice(0, 240))
  check('revise ContextManifest 带 performance 块与源 hash', receipt.blocks.some(block => block.id === 'performance' && block.pinned) && receipt.sourceVersions.performance === textHash((await readPerformanceRecord(dir, 1)).brief))
}

/* ------------------------------------------------------ 全链路：守门 revise / reject / missing / throw */
{
  const reviseRun = await makeBook('revise')
  reviseRun.state.guardMode = 'revise'
  const r = await reviseRun.forge.writeChapter(reviseRun.dir, 1)
  check('守门 revise：writer 只收到 adopted 修订台词与修订动作', r.performance.status === 'ok' && writerCall(reviseRun.state).user.includes('char.shen的修订台词') && writerCall(reviseRun.state).user.includes('char.shen的修订动作') && !writerCall(reviseRun.state).user.includes('char.shen说：站住。'))
  const record = await readPerformanceRecord(reviseRun.dir, 1)
  check('守门 revise：ledger 记录 decision 与 adopted 字段', record.evaluations.every(item => item.decision === 'revise' && item.fields.speech.endsWith('修订台词')) && record.used.every(item => item.fields.inner === undefined))
}
{
  const mixed = await makeBook('mixed')
  mixed.state.guardMode = 'mixed'
  const r = await mixed.forge.writeChapter(mixed.dir, 1)
  const wu = writerCall(mixed.state).user
  check('守门 mixed：adopt 的角色进写手，reject 的角色不进写手', r.performance.status === 'ok' && wu.includes('char.shen说：站住。') && !wu.includes('char.aheng说：站住。'), wu.slice(wu.indexOf('已批准的角色演出'), wu.indexOf('已批准的角色演出') + 300))
  const record = await readPerformanceRecord(mixed.dir, 1)
  check('守门 mixed：ledger 保留两种决定与 used', record.evaluations.find(item => item.character.id === 'char.aheng')?.decision === 'reject' && record.used.length === 1)
}
{
  const missing = await makeBook('missing')
  missing.state.guardMode = 'missing'
  const r = await missing.forge.writeChapter(missing.dir, 1)
  const record = await readPerformanceRecord(missing.dir, 1)
  check('守门无有效决定：整轮跳过，写手 prompt 不加演出、写章仍成功', r.performance.status === 'skipped' && r.performance.reason === 'no_adopted_acts' && !writerCall(missing.state).user.includes('已批准的角色演出') && record.status === 'skipped')
}
{
  const failed = await makeBook('guardfail')
  failed.state.guardThrow = true
  const r = await failed.forge.writeChapter(failed.dir, 1)
  const record = await readPerformanceRecord(failed.dir, 1)
  check('守门异常降级：写章仍成功、无演出进 prompt、ledger 记 guard_failed', r.n === 1 && r.performance.status === 'failed' && String(r.performance.reason).includes('guard_failed') && !writerCall(failed.state).user.includes('已批准的角色演出') && record.status === 'failed')
}
{
  const actorFailed = await makeBook('actorfail')
  actorFailed.state.actorFail = true
  const r = await actorFailed.forge.writeChapter(actorFailed.dir, 1)
  const record = await readPerformanceRecord(actorFailed.dir, 1)
  check('角色代理异常降级：无 guard 调用、写手照常写、ledger 记 all_actors_failed', r.performance.status === 'skipped' && !guardCall(actorFailed.state) && !!writerCall(actorFailed.state) && record.reason === 'all_actors_failed')
}

/* ------------------------------------------------------ 关闭开关 / minds 关闭 */
{
  const off = await makeBook('configoff', { config: { characterPerformance: false } })
  const r = await off.forge.writeChapter(off.dir, 1)
  const labels = callLabels(off.state)
  const recordExists = await stat(join(off.dir, 'ledger', 'performance', 'ch001.json')).then(() => true).catch(() => false)
  const receipt = JSON.parse(await readFile(join(off.dir, 'ledger', 'context', 'latest-ch001-write.json'), 'utf8'))
  check('插件 config 关闭：无角色/守门调用，无 performance 段/ledger/清单块，写章成功', r.n === 1 && labels.join(',') === 'write-ch001' && !writerCall(off.state).user.includes('已批准的角色演出') && !recordExists && !receipt.blocks.some(block => block.id === 'performance') && r.performance === undefined, labels.join(','))
}
{
  const bookOff = await makeBook('bookoff', { tuning: { character_performance: false } })
  const r = await bookOff.forge.writeChapter(bookOff.dir, 1)
  const labels = callLabels(bookOff.state)
  check('书级 tuning 关闭：即使插件 config 开启，也无角色/守门调用', r.n === 1 && labels.join(',') === 'write-ch001', labels.join(','))
}
{
  const noMinds = await makeBook('nominds', { config: { characterMinds: false } })
  const r = await noMinds.forge.writeChapter(noMinds.dir, 1)
  const labels = callLabels(noMinds.state)
  check('characterMinds 关闭：角色参演自动跳过，不调用代理/守门', r.n === 1 && labels.join(',') === 'write-ch001', labels.join(','))
}

/* ------------------------------------------------------ ContextManifest 可被单独重建 / use hash 稳定 */
{
  const { dir, forge, state } = await makeBook('verify')
  const r1 = await forge.writeChapter(dir, 1)
  const record = await readPerformanceRecord(dir, 1)
  check('每次写章收到唯一 briefHash、用于源版本与返修读回', r1.performance.status === 'ok' && record.briefHash === r1.performance.briefHash && r1.performance.briefHash.length === 16)
}

/* ------------------------------------------------------ novel_tune 参数 */
{
  const { dir, forge } = await makeBook('tooltune')
  const { registerTools } = await import('../lib/tools.js')
  const specs = []
  const toolForge = Object.create(forge)
  toolForge.resolveBookDir = async () => dir
  registerTools({ tools: { register: spec => specs.push(spec) } }, toolForge, {}, () => {})
  const tune = specs.find(spec => spec.name === 'novel_tune')
  const out = await tune.execute({ book: dir, characterPerformance: false }, { bookDir: dir })
  const meta = await readBookMeta(dir)
  check('novel_tune 接受 characterPerformance 并写书级 tuning', meta.tuning?.character_performance === false && /角色参演（草稿层）→ 关闭/u.test(out), out)
}

await rm(base, { recursive: true, force: true })
console.log(`\n${passed}/${total} 通过`)
if (passed !== total) process.exitCode = 1
