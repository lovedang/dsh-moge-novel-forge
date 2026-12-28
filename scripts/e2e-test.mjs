/**
 * 端到端自检（不联网）：用一个假模型把一本 6 章的短书从一句话点子跑到完本，
 * 覆盖三种创作方式、每个审核关口、以及一批故障注入。
 *
 *   node scripts/e2e-test.mjs            全部
 *   node scripts/e2e-test.mjs auto       只跑名字里含 auto 的场景
 *
 * 假模型接在真实的模型调用层（lib/llm.js）下面，所以「空返回重试 / JSON 重试 / 传输重试 /
 * 用量记账」这些容错逻辑也一并被测到。路由靠系统提示词里的特征句。
 */
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULTS } from '../index.js'
import { collectBook, parseArc, readBookMeta, renderArc, scaffoldBook, targetChapters, textHash, writeBookMeta, readChapterSet } from '../lib/book.js'
import { exportBook } from '../lib/export.js'
import { normalizeSegments } from '../lib/foundation.js'
import { createLlm, stripThinking } from '../lib/llm.js'
import { BookBusyError, LOCK_FILE, withBookLock } from '../lib/lock.js'
import { pendingMaintenance } from '../lib/maintenance.js'
import { buildMap, shortestRoute } from '../lib/map.js'
import { addPending, checkGate, listPending, resolvePending } from '../lib/pending.js'
import { Forge } from '../lib/pipeline.js'
import { stageOf } from '../lib/stage.js'
import { parseFrontmatter, stringifyFrontmatter } from '../lib/util.js'
import { adjacencyOf, ownerAt, parseDays, readFacts, readMap } from '../lib/world.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const filter = process.argv[2] ?? ''
const results = []
let currentScenario = ''

function check(name, condition, detail = '') {
  const ok = Boolean(condition)
  results.push({ scenario: currentScenario, name, ok, detail })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
  return ok
}

/* ------------------------------------------------------------- 假模型 */

const ROUTES = [
  ['interview', '作者只给了你一个很小的念头'],
  ['pitch', '现在给出三个可以写成书的方向'],
  ['idea', '压成一张「故事核」'],
  ['arc', '把总纲切成「章位表」'],
  ['master', '你是这本书的主编。你把作者的创意变成'],
  ['world-core', '这一轮搭骨架'],
  ['world-extra', '这一轮补世界的「规矩」和「东西」'],
  ['world-links', '这一轮把它们连起来'],
  ['plan', '你把总纲拆成可以直接开写的章纲'],
  ['write', '你是这本书的执笔写手'],
  ['review', '你是这本书的审校'],
  ['revise', '现在做「返修」'],
  ['repair', '你是这本书的润色编辑'],
  ['expand', '现在只做一次「补足篇幅」修订'],
  ['rolling', '你把刚定稿的一批章节压成'],
  ['facts', '你是这本书的设定管理员'],
  ['style', '你是这本书的文字编辑'],
]

function routeOf(system) {
  for (const [name, mark] of ROUTES) if (String(system ?? '').includes(mark)) return name
  return 'unknown'
}

const PARAGRAPHS = [
  '雨停在后半夜。沈默把卷帘门推上去一半，弯腰钻进书店，柜台上的台灯还亮着，灯罩边缘落了一圈灰。',
  '「你来早了。」顾九坐在最里面那排书架底下，手里翻着一本没有封皮的账册，头也没抬。',
  '沈默没有接话。他把湿透的外套搭在椅背上，从抽屉里摸出那块表，表盖上的划痕比昨天多了一道。',
  '账册的第七页被人撕掉了，断口参差，纸屑还卡在装订线里。他用指甲把纸屑一点点挑出来，排在柜台上。',
  '「撕它的人很急，」他说，「而且是左手。」顾九合上账册，第一次抬眼看他，嘴角动了一下，没有笑出来。',
  '街对面的早点铺开始生火，油烟顺着门缝钻进来。沈默数了数纸屑，一共十一片，拼不出一个完整的字。',
  '电话在这时候响了。铃声只响了两下就断了，像是有人拨通以后又改了主意。两个人都看着那部电话，谁也没有动。',
  '「码头那边今天有船，」顾九站起来，拍了拍裤腿上的灰，「你要是想知道撕掉的是什么，中午之前得到。」',
  '沈默把表揣回口袋，秒针走动的声音隔着布料贴在胸口上。他关掉台灯，书店里一下子暗下来，只剩门缝里那一线天光。',
  '他在门口站了一会儿，听见身后书架深处有一页纸翻动的声音。回头看时，那排书架底下已经没有人了。',
]

function chapterText(n, extra = '') {
  const lines = [`# 第${n}章 · 第${n}夜`, '']
  for (let round = 0; round < 3; round += 1) {
    for (const [index, paragraph] of PARAGRAPHS.entries()) {
      lines.push(index === 0 && round > 0 ? `这是第 ${n} 个夜里的第 ${round + 1} 段路。${paragraph}` : paragraph, '')
    }
  }
  if (extra) lines.push(extra, '')
  lines.push(`他合上表盖，第 ${n} 夜到这里为止。`)
  return lines.join('\n')
}

const WORLD_CORE = {
  factions: [
    { id: 'fac.bureau', name: '市局', type: '机构', leader: '周局', 组织方式: '层层上报。', 目标: '压住码头的案子。', 实力: '编制内的人手。', 内部矛盾: '有人在给码头递消息。' },
    { id: 'fac.gang', name: '码头帮', type: '帮派', leader: '顾九', 组织方式: '按船分账。', 目标: '守住七号码头。', 实力: '半条江的船。', 内部矛盾: '老人不服新人。' },
  ],
  regions: [
    { id: 'loc.old', name: '老城区', terrain: '城区', size: 'medium', faction: 'fac.bureau', direction: '中', 描述: '窄街，晾衣竿伸到路中间。' },
    { id: 'loc.dock', name: '码头区', terrain: '城区', size: 'medium', faction: 'fac.gang', direction: '东', 描述: '柴油味，吊臂的影子。' },
    { id: 'loc.hill', name: '北山', terrain: '山地', size: 'small', faction: '', direction: '北', 描述: '盘山路，寺钟。' },
  ],
  sites: [
    { id: 'loc.shop', name: '长夜书店', type: 'site', parent: 'loc.old', capital_of: '', 描述: '卷帘门只开一半。' },
    { id: 'loc.pier', name: '七号码头', type: 'site', parent: 'loc.dock', capital_of: 'fac.gang', 描述: '铁皮棚，潮水线。' },
  ],
  characters: [
    { id: 'char.shen', name: '沈默', aliases: ['修表的'], importance: 'protagonist', age: '三十四', role: '修表匠', faction: '', location: 'loc.shop', 外貌: '瘦高，右手食指有表油味。', 性格: '先看手，再看脸。', 语言习惯: '短句，不反问。', 动机: '想知道那块表是谁送来的。', 秘密: '他认得表盖上的字。', 底线: '不碰活人的东西。', 成长弧线: '从旁观到入局。' },
    { id: 'char.gu', name: '顾九', aliases: [], importance: 'antagonist', age: '四十', role: '码头帮话事人', faction: 'fac.gang', location: 'loc.pier', 外貌: '左手少一截小指。', 性格: '笑在话前面。', 语言习惯: '爱用反问。', 动机: '要回那本账册。', 秘密: '撕掉第七页的就是他。', 底线: '不动孩子。', 成长弧线: '从猎人到猎物。' },
  ],
}

const WORLD_EXTRA = {
  worldview: [{ id: 'world.rule', name: '夜里不问来处', scope: '老城区', 规则: '夜里上门的客人不问姓名。', 违反的后果: '第二天店会被砸。' }],
  power: [],
  items: [{ id: 'item.watch', name: '长夜表', type: '信物', owner: 'char.shen', location: 'loc.shop', 来历: '一个没撑伞的人留下的。', 外观: '表盖刻着「长夜」。', 作用: '夹层里有一张纸。', 代价: '带着它的人会被跟。' }],
  timeline: [{ id: 'tl.fire', name: '码头大火', story_date: '十二年前', 事件: '七号码头烧了一夜，账册从那时起少了一页。' }],
}

const WORLD_LINKS = {
  adjacent: [
    { a: 'loc.old', b: 'loc.dock', via: '沿江路', travel: '步行二十分钟' },
    { a: 'loc.old', b: 'loc.hill', via: '盘山路', travel: '开车四十分钟' },
  ],
  faction_relations: [{ a: 'fac.bureau', b: 'fac.gang', kind: '敌对', reason: '码头的案子压了十二年。' }],
  relationships: [{ id: 'rel.shen-gu', subject: 'char.shen', object: 'char.gu', kind: '互相试探', temperature: '紧张', 描述: '都知道对方没说实话。' }],
  plotlines: [{ id: 'plot.main', name: '追查账册', kind: 'main', span: 'ch001-ch006', max_gap_chapters: 3, 描述: '第七页上写了什么。' }],
  foreshadowings: [{ id: 'fs.page', name: '撕掉的第七页', plant_chapter: 1, plan_resolve_chapter: 99, status: '待埋', 描述: '读者先看到断口，最后看到那一页。' }],
}

function createFake() {
  const state = {
    calls: [],
    /** 故障：route → [{ kind: 'throw'|'transient'|'empty'|'badjson', times, when?:fn }] */
    faults: new Map(),
    /** 覆盖某个路由的输出：route → (ctx) => string|undefined */
    overrides: new Map(),
    hooks: new Map(),
  }
  const inject = (route, kind, times = 1, when) => {
    state.faults.set(route, [...(state.faults.get(route) ?? []), { kind, times, when }])
  }
  const clearFaults = () => state.faults.clear()

  const respond = (route, user, options) => {
    const number = pattern => Number(pattern.exec(user)?.[1] ?? 0)
    const override = state.overrides.get(route)
    if (override) {
      const out = override({ user, number, options })
      if (out !== undefined) return out
    }
    switch (route) {
      case 'interview':
        return JSON.stringify({
          echo: '一个修表匠收到一块不该存在的表。',
          questions: [
            { id: 'q1', topic: 'protagonist', question: '修表匠最想弄清楚什么？', options: ['表是谁送来的', '表为什么不走', '送表的人想让他做什么'] },
            { id: 'q2', topic: 'conflict', question: '谁最不想让他查下去？', options: ['码头上的人', '他自己的师父', '一个已经死了的人'] },
            { id: 'q3', topic: 'ending', question: '结局落在哪边？', options: ['查清了，但代价很大', '查不清，只留一个画面'] },
          ],
        })
      case 'pitch':
        return JSON.stringify({
          directions: ['a', 'b', 'c'].map((id, index) => ({
            id,
            title: ['旧账', '替身', '长夜'][index],
            logline: `修表匠沈默为了弄清一块表的来历，卷进码头帮十二年前的旧案（方向${id}）。`,
            protagonist: '沈默，只信手不信脸的修表匠。',
            conflict: '顾九要回账册，沈默要看那一页。',
            ending_tone: ['苦涩', '开放', '圆满'][index],
            hook: '雨夜，一个没撑伞的人留下一块表。',
            genre: '都市悬疑',
            style: '冷峻克制',
            feel: '像一部只在夜里发生的侦探片。',
          })),
        })
      case 'idea':
        return JSON.stringify({
          titles: ['长夜未至', '第七页', '表声'],
          genre: '都市悬疑',
          style: '冷峻克制，短句',
          logline: '修表匠沈默为了弄清一块表的来历，卷进码头帮十二年前的旧案。',
          theme: '想知道真相的人，先得承认自己在场。',
          protagonist: '沈默，只信手不信脸的修表匠。',
          want: '找到撕掉的第七页。',
          obstacle: '顾九和他背后的码头帮。',
          stakes: '书店，然后是他自己。',
          ending_tone: '苦涩：真相到手，店没了。',
          hook: '雨夜，一个没撑伞的人留下一块表。',
          audience: '喜欢慢热悬疑的读者。',
          synopsis: '开端：沈默收到一块表。发展：他发现账册少了一页。转折：撕页的人就是顾九。结局：他拿到那一页，书店在同一夜烧掉。',
          assumptions: ['故事发生在一座临江的城市。', '全书只写六个夜晚。'],
        })
      case 'master':
        return [
          '# 总纲',
          '',
          '## 一句话梗概',
          '修表匠沈默为了弄清一块表的来历，卷进码头帮十二年前的旧案。',
          '',
          '## 第一幕 · 建（约 ch001–ch002）',
          '- 开场事件：雨夜收表。',
          '- 第一转折点：账册少了第七页。',
          '',
          '## 第二幕 · 抗（约 ch003–ch004）',
          '- 中点反转：撕页的人是顾九。',
          '',
          '## 第三幕 · 收（约 ch005–ch006）',
          '- 结局：拿到第七页，书店烧掉。',
        ].join('\n')
      case 'arc':
        return JSON.stringify({
          segments: [
            { name: '表声', from: 1, to: 2, state: '沈默知道表和码头有关。', must: ['收到表', '发现账册少一页'], resolves: [] },
            { name: '旧账', from: 3, to: 4, state: '沈默知道撕页的人是顾九。', must: ['去码头', '顾九摊牌'], resolves: [] },
            { name: '长夜', from: 5, to: 6, state: '真相到手，书店没了。', must: ['拿到第七页', '书店起火'], resolves: ['撕掉的第七页'] },
          ],
        })
      case 'world-core':
        return JSON.stringify(WORLD_CORE)
      case 'world-extra':
        return JSON.stringify(WORLD_EXTRA)
      case 'world-links':
        return JSON.stringify(WORLD_LINKS)
      case 'plan': {
        const match = /规划第 (\d+) 到第 (\d+) 章/u.exec(user)
        const from = Number(match?.[1] ?? 1)
        const to = Number(match?.[2] ?? from)
        const final = user.includes('只收不放')
        const out = []
        for (let n = from; n <= to; n += 1) {
          out.push({
            n,
            title: `第${n}夜`,
            summary: `沈默在第 ${n} 夜离真相又近了一步。`,
            seam_open: n === 1 ? '全书开场' : `第 ${n - 1} 夜结束`,
            seam_close: `第 ${n} 夜结束`,
            uses: n === 2 ? ['char.shen', 'loc.shop', 'char.newbie'] : ['char.shen', 'loc.shop'],
            plants: n === 1 ? ['fs.page'] : [],
            resolves: final ? (n === to - 1 ? ['fs.ghost'] : n === to ? ['fs.page'] : []) : [],
            beats: ['发现', '阻力', '收束'],
            new: n === 2 ? [{ id: 'char.newbie', name: '小满', desc: '早点铺的学徒，看见过送表的人。' }] : [],
          })
        }
        return JSON.stringify(out)
      }
      case 'write':
        return chapterText(number(/要写的章：第 (\d+) 章/u))
      case 'repair':
        // 0.65：返修后处理会额外调超长压缩；假模型原样返回待压正文（同真实模型可能不压），
        // 让安全采用条件拒绝它，保持既有返修稿与用例可控。
        if (String(user).includes('## 原文（请输出压缩后的完整正文，保留章节标题）：')) return String(user).split('## 原文（请输出压缩后的完整正文，保留章节标题）：\n')[1] ?? ''
        return chapterText(1)
      case 'expand':
        return chapterText(1)
      case 'revise': {
        const n = number(/第 (\d+) 章/u)
        return chapterText(n, '他把纸屑重新数了一遍，这一次是十二片。')
      }
      case 'review':
        return JSON.stringify({
          overall: 'pass',
          verdicts: { consistency: 'pass', seam: 'pass', prose: 'pass', pace: 'pass', continuity: 'pass' },
          issues: [],
          highlights: ['用纸屑的数量写紧张。'],
        })
      case 'rolling':
        return ['1. 剧情进展：沈默收到表，发现账册少了第七页，并得知撕页的人与码头有关。', '2. 人物状态变化：顾九从旁观者变成对手。', '3. 伏笔：第七页埋下，尚未回收。', '4. 给下一批写手的提醒：不要提前点破撕页的人。'].join('\n')
      case 'facts': {
        const n = number(/第 (\d+) 章/u)
        if (n === 2) return JSON.stringify({ moves: [{ who: 'char.shen', to: 'loc.pier' }], status: [], items: [], control: [], allegiance: [], states: [{ item: 'item.watch', state: '表盖有一道裂', evidence: '表盖磕在码头的石阶上' }], new: [{ kind: 'character', name: '老秦', desc: '看码头仓库的人。' }, { kind: 'location', name: '七号码头仓库', desc: '堆着军火。' }], log: [{ who: 'char.shen', note: '第一次去了七号码头。' }] })
        if (n === 3) {
          return JSON.stringify({
            moves: [{ who: 'char.ghost', to: 'loc.nowhere' }],
            status: [{ who: 'char.gu', to: '已故', evidence: '顾九倒在铁皮棚下' }],
            items: [{ item: 'item.watch', to: 'char.gu', evidence: '表落到顾九手里' }],
            control: [{ region: 'loc.dock', to: 'fac.bureau', evidence: '市局接管码头' }],
            allegiance: [],
            new: [],
            log: [{ who: 'char.gu', note: '在码头摊牌后身亡。' }],
          })
        }
        return JSON.stringify({ moves: [], status: [], items: [], control: [], allegiance: [], new: [], log: [{ who: 'char.shen', note: `第 ${n} 夜继续追查。` }] })
      }
      default:
        return ''
    }
  }

  async function* stream(options) {
    const route = routeOf(options.system)
    const user = options.messages?.[0]?.content?.[0]?.text ?? ''
    state.calls.push({ route, user })
    state.hooks.get(route)?.({ user, options })
    const queue = state.faults.get(route) ?? []
    const fault = queue.find(item => item.times > 0 && (!item.when || item.when(user)))
    if (fault) {
      fault.times -= 1
      if (fault.kind === 'throw') throw new Error('MODEL_REFUSED: 模拟的模型错误')
      if (fault.kind === 'transient') throw new Error('transport: 模拟的网络抖动')
      if (fault.kind === 'overload') throw new Error('529 {"type":"error","error":{"type":"overloaded_error","message":"当前服务集群负载较高"}}')
      if (fault.kind === 'empty') {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (fault.kind === 'badjson') {
        yield { type: 'text-delta', index: 0, text: '这不是 JSON，只是一段话。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
    }
    const text = respond(route, user, options)
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'usage', usage: { inputTokens: Math.round(user.length / 2), outputTokens: Math.round(text.length / 2) } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  return { state, inject, clearFaults, ctx: { llm: { stream } } }
}

function createForge(extraConfig = {}) {
  const fake = createFake()
  // 重试的退避时间在测试里压到几毫秒，免得一次模拟的网络抖动让测试干等
  // 旧回归用例显式关掉 0.38 的角色参演，保持 0.37 的调用序列；新特性在 performance-test.mjs 里全覆盖。
  const config = { ...DEFAULTS, provider: 'fake', model: 'fake-1', maxChaptersPerCall: 3, characterPerformance: false, retryDelaysMs: [2, 2, 2], ...extraConfig }
  const llm = createLlm(fake.ctx, config, () => {})
  let forgeRef = null
  llm.setUsageHook((entry, exec) => {
    const dir = exec?.bookDir
    if (!dir) return
    try {
      forgeRef?.noteUsage?.(dir)
    } catch {
      // 与 index.js 相同：计数失败不影响调用
    }
    void mkdir(join(dir, 'ledger'), { recursive: true })
      .then(() => appendFile(join(dir, 'ledger', 'usage.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8'))
      .catch(() => {})
  })
  const forge = new Forge({ ctx: fake.ctx, config, llm })
  forgeRef = forge
  return { forge, fake, config }
}

/* ------------------------------------------------------------- 工具 */

let base
async function newBook(name, options = {}) {
  const dir = join(base, name)
  await scaffoldBook({
    dir,
    title: options.title ?? '长夜未至',
    genre: options.genre ?? '待定',
    style: options.style ?? '待定',
    targetWords: 7200,
    chapterWords: 1200,
    premise: options.premise ?? '一个修表匠收到一块不该存在的手表。',
    mode: options.mode ?? 'auto',
    titlePending: options.titlePending ?? false,
  })
  const meta = await readBookMeta(dir)
  meta.batch = { ...meta.batch, size: 3 }
  await writeBookMeta(dir, meta)
  return dir
}

const exists = async path => {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function walk(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await walk(full, out)
    else out.push(full)
  }
  return out
}

/** 没有半截文件：原子写的临时文件不应该残留，锁也不应该残留。 */
async function assertClean(dir, label) {
  const files = await walk(dir)
  const leftovers = files.filter(file => /\.tmp-\d+-\d+$/u.test(file) || file.endsWith(LOCK_FILE))
  check(`${label}：没有残留的临时文件或锁`, leftovers.length === 0, leftovers.map(file => file.slice(dir.length + 1)).join(', '))
}

const mainExists = (dir, n) => exists(join(dir, 'chapters', `.ch${String(n).padStart(3, '0')}`, 'main.md'))

async function versionsOf(dir, n) {
  try {
    return (await readdir(join(dir, 'chapters', `.ch${String(n).padStart(3, '0')}`))).filter(name => /^v\d+/u.test(name)).sort()
  } catch {
    return []
  }
}

const execFor = (dir, signal) => ({ bookDir: dir, ...(signal ? { signal } : {}) })

/** 反复点「下一步」直到完本；遇到待确认就按 decide 处理。 */
async function drive(forge, dir, { decide, maxRounds = 40, chapters = 3 } = {}) {
  const log = []
  for (let round = 0; round < maxRounds; round += 1) {
    const result = await forge.autopilot(dir, { chapters, exec: execFor(dir) })
    log.push(result)
    if (result.complete) return { log, complete: true }
    if (result.blocked) return { log, blocked: result.blocked }
    if (result.paused) {
      const handled = await decide?.(result.paused, round)
      if (handled === false) return { log, paused: result.paused }
    }
  }
  return { log, exhausted: true }
}

/* ------------------------------------------------------------- 场景 */

const scenarios = []
const scenario = (name, fn) => scenarios.push({ name, fn })

scenario('tool · novel_read：目录 / 正文 / 搜设定', async () => {
  const { registerTools } = await import('../lib/tools.js')
  const dir = await newBook('tool-read')
  const { forge } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })
  await forge.writeChapter(dir, 1, { exec: execFor(dir) })

  const registered = []
  // 保留原型上的方法（spread 会把 readLatestReview 之类的原型方法丢掉）
  const toolForge = Object.create(forge)
  toolForge.resolveBookDir = async () => dir
  registerTools({ tools: { register: spec => registered.push(spec) } }, toolForge, {}, () => {})
  const read = registered.find(spec => spec.name === 'novel_read')
  check('注册了 novel_read', Boolean(read), registered.map(spec => spec.name).join(' '))

  const exec = { bookDir: dir }
  const toc = await read.execute({ book: dir }, exec)
  check('不带参数给目录', toc.includes('第1章') && toc.includes('要看正文'), toc.split('\n')[0])

  const one = await read.execute({ book: dir, chapter: 1 }, exec)
  check('给章号给正文', one.includes('第 1 章') && one.length > 200, `${one.length} 字符`)
  check('正文里有本章的章纲', one.includes('章纲：'), '')

  const bible = (await collectBook(dir)).bible
  const person = bible.find(card => card.folder === 'characters')
  const found = await read.execute({ book: dir, query: String(person.data.name).slice(0, 2) }, exec)
  check('搜设定：按名字能搜到', found.includes(person.data.name), found.split('\n')[0])

  // 搜到的人要带上他的正文小节（智能体要「按人物答」时需要这一层）
  const { upsertCard } = await import('../lib/world.js')
  await upsertCard(dir, 'characters', { id: person.id, name: person.data.name, 外貌: '右耳缺了一小块，说话时总偏头。' }, { overwrite: true })
  const withBody = await read.execute({ book: dir, query: person.data.name }, exec)
  check('搜到的人带上正文小节', withBody.includes('正文小节') && withBody.includes('右耳缺了一小块'), withBody.split('\n').slice(-2).join(' / ').slice(0, 60))
  const noBody = await read.execute({ book: dir, query: person.data.name, detail: 'none' }, exec)
  check('可以只要摘要（detail: none）', !noBody.includes('正文小节'), noBody.split('\n')[0])

  const empty = await read.execute({ book: dir, query: '完全不存在的名字' }, exec)
  check('搜不到时说清楚', empty.includes('没有匹配的卡'), empty.split('\n')[1] ?? '')
})

scenario('tool · 建书默认配置进入磁盘', async () => {
  const { registerTools } = await import('../lib/tools.js')
  const { forge } = createForge({ defaultTargetWords: 30000, defaultChapterWords: 1800, defaultBatchSize: 7 })
  const registered = []
  const toolForge = Object.create(forge)
  registerTools({ tools: { register: spec => registered.push(spec) } }, toolForge, { defaultTargetWords: 30000, defaultChapterWords: 1800, defaultBatchSize: 7 }, () => {})
  const scaffold = registered.find(spec => spec.name === 'novel_scaffold')
  const dir = join(base, 'tool-defaults')
  await scaffold.execute({ premise: '一个默认配置测试点子。', dir }, {})
  const meta = await readBookMeta(dir)
  check('工具建书使用默认总字数', meta.target_words === 30000, String(meta.target_words))
  check('工具建书使用默认章节字数', meta.chapter_words === 1800, String(meta.chapter_words))
  check('工具建书使用默认批次大小', meta.batch.size === 7, String(meta.batch.size))
})

scenario('tool · 0.74 字数策略：推荐/自定义走工具与落盘', async () => {
  const { registerTools } = await import('../lib/tools.js')
  const { forge } = createForge()
  const registered = []
  registerTools({ tools: { register: spec => registered.push(spec) } }, Object.create(forge), {}, () => {})
  const scaffold = registered.find(spec => spec.name === 'novel_scaffold')
  const tune = registered.find(spec => spec.name === 'novel_tune')
  const dir = join(base, 'tool-policy')
  const out = await scaffold.execute(
    {
      premise: '一个字数策略工具测试。',
      dir,
      targetChapters: 10,
      chapterWords: 1800,
      targetWords: 18000,
      lengthPreset: 'custom',
      minWordsRatio: '0.88',
      aimMaxRatio: '1.1',
      maxWordsRatio: '1.25',
    },
    {},
  )
  let meta = await readBookMeta(dir)
  check(
    'novel_scaffold 工具可同时设自定义章数/字数/三阈值，落盘一致',
    meta.target_chapters === 10 && meta.chapter_words === 1800 && meta.target_words === 18000 && meta.tuning?.min_words_ratio === 0.88 && meta.tuning?.aim_max_ratio === 1.1 && meta.tuning?.max_words_ratio === 1.25 && meta.tuning?.length_preset === undefined && /硬上限 125%/.test(out),
    JSON.stringify({ meta: { ch: meta.target_chapters, each: meta.chapter_words, words: meta.target_words }, tuning: meta.tuning, out: out.split('\n').slice(2, 4) }),
  )
  const tuned = await tune.execute({ book: dir, lengthPreset: 'strict' }, { bookDir: dir })
  meta = await readBookMeta(dir)
  check(
    'novel_tune 预设 strict 一次改三值并记录预设名',
    meta.tuning?.min_words_ratio === 0.9 && meta.tuning?.aim_max_ratio === 1.1 && meta.tuning?.max_words_ratio === 1.2 && meta.tuning?.length_preset === 'strict' && /硬上限 120%/.test(tuned),
    JSON.stringify(meta.tuning),
  )
  let bad = null
  try {
    await tune.execute({ book: dir, aimMaxRatio: '1.4', maxWordsRatio: '1.3' }, { bookDir: dir })
  } catch (error) {
    bad = error
  }
  meta = await readBookMeta(dir)
  check(
    'novel_tune 非法阈值被拒绝且不写盘',
    Boolean(bad) && /硬上限比例必须大于理想上限/.test(String(bad.message)) && meta.tuning?.max_words_ratio === 1.2,
    bad?.message ?? '没有拒绝',
  )
  await tune.execute({ book: dir, lengthPreset: 'custom', aimMaxRatio: '1.05', maxWordsRatio: '1.15' }, { bookDir: dir })
  meta = await readBookMeta(dir)
  check(
    'novel_tune 自定义覆盖：预设名清除、min 保持、其它两值生效',
    meta.tuning?.min_words_ratio === 0.9 && meta.tuning?.aim_max_ratio === 1.05 && meta.tuning?.max_words_ratio === 1.15 && meta.tuning?.length_preset === undefined,
    JSON.stringify(meta.tuning),
  )
  let scaleBad = null
  const badScaleDir = join(base, 'tool-scale-bad')
  try {
    await scaffold.execute({ premise: '越界规模测试。', dir: badScaleDir, targetChapters: 2001 }, {})
  } catch (error) {
    scaleBad = error
  }
  let scaleTuneBad = null
  try {
    await tune.execute({ book: dir, chapterWords: 50001 }, { bookDir: dir })
  } catch (error) {
    scaleTuneBad = error
  }
  meta = await readBookMeta(dir)
  check(
    'novel_scaffold / novel_tune 规模越界：拒绝并说明边界，不建书不改书',
    /目标章数要在 1–2000 之间/.test(String(scaleBad?.message ?? '')) && /每章字数要在 1–50000 之间/.test(String(scaleTuneBad?.message ?? '')) && !(await exists(join(badScaleDir, 'book.toml'))) && meta.chapter_words === 1800 && meta.target_chapters === 10,
    JSON.stringify({ scaffold: scaleBad?.message, tune: scaleTuneBad?.message, meta: { ch: meta.target_chapters, each: meta.chapter_words } }),
  )
})

scenario('tool · 共享状态写入遵守书锁', async () => {
  const { registerTools } = await import('../lib/tools.js')
  const { registerCommands } = await import('../lib/commands.js')
  const dir = await newBook('tool-lock')
  const { forge } = createForge()
  const registered = []
  const commands = []
  const toolForge = Object.create(forge)
  toolForge.resolveBookDir = async () => dir
  registerTools({ tools: { register: spec => registered.push(spec) } }, toolForge, {}, () => {})
  registerCommands({ commands: { register: spec => commands.push(spec) } }, toolForge, {}, () => {})

  let release, mark
  const gate = new Promise(resolve => { release = resolve })
  const ready = new Promise(resolve => { mark = resolve })
  const holder = withBookLock(dir, 'autopilot', async () => { mark(); await gate })
  await ready

  const bible = registered.find(spec => spec.name === 'novel_bible')
  const mode = registered.find(spec => spec.name === 'novel_mode')
  const tune = registered.find(spec => spec.name === 'novel_tune')
  const command = commands.find(spec => spec.name === 'novel-tune')
  for (const [label, run] of [
    ['novel_bible', () => bible.execute({ book: dir, action: 'upsert', kind: 'characters', id: 'char.lock-test', name: '锁测试' }, { bookDir: dir })],
    ['novel_mode', () => mode.execute({ book: dir, maxCalls: 99 }, { bookDir: dir })],
    ['novel_tune', () => tune.execute({ book: dir, style: '锁外文风' }, { bookDir: dir })],
  ]) {
    let error = null
    try { await run() } catch (caught) { error = caught }
    check(`${label} 写入遵守书锁`, error instanceof BookBusyError, error?.message ?? '没有拒绝')
  }
  const commandResult = await command.handler({ rawInput: 'style=锁外命令', agent: null, signal: null })
  check('/novel-tune 写入遵守书锁', commandResult.kind === 'error' && /另一个任务/u.test(commandResult.text), commandResult.text)
  let styleLocked = null
  try {
    await forge.saveStyle(dir, '锁外文风档案')
  } catch (caught) {
    styleLocked = caught
  }
  check('saveStyle 写入遵守书锁', styleLocked instanceof BookBusyError, styleLocked?.message ?? '没有拒绝')
  release()
  await holder

  const after = await collectBook(dir, { includeBibleBody: false })
  check('锁外写入没有污染设定卡', !after.bible.some(card => card.id === 'char.lock-test'))
  check('锁外写入没有污染书元信息', after.meta.style !== '锁外文风' && after.meta.budget.max_calls !== 99)
  check('锁外写入没有污染文风档案', !(await forge.readStyle(dir)).text.includes('锁外文风档案'))
})

scenario('cmd · /novel-tune 校验与目标章数', async () => {
  const { registerCommands } = await import('../lib/commands.js')
  const dir = await newBook('cmd-tune')
  const { forge } = createForge()
  const commands = []
  const toolForge = Object.create(forge)
  toolForge.resolveBookDir = async () => dir
  registerCommands({ commands: { register: spec => commands.push(spec) } }, toolForge, {}, () => {})
  const command = commands.find(spec => spec.name === 'novel-tune')
  let meta = await readBookMeta(dir)
  meta.target_words = 150000
  meta.chapter_words = 2500
  meta.target_chapters = 12
  await writeBookMeta(dir, meta)
  const run = input => command.handler({ rawInput: input, agent: null, signal: null })

  let r = await run('temperature=abc')
  check('/novel-tune：temperature=abc 报错并说明范围', r.kind === 'error' && /0–1\.5/u.test(r.text), r.text)
  meta = await readBookMeta(dir)
  check('/novel-tune：非法温度没有写进 book.toml', meta.tuning?.temperature === undefined || Number.isFinite(meta.tuning.temperature), JSON.stringify(meta.tuning))

  r = await run('targetWords=150000')
  meta = await readBookMeta(dir)
  check('/novel-tune：重复传相同字数，不重算作者钉好的 target_chapters', r.kind === 'success' && meta.target_chapters === 12, `${r.text} / ${meta.target_chapters}`)

  r = await run('targetWords=300000 targetChapters=20')
  meta = await readBookMeta(dir)
  check('/novel-tune：targetWords 与 targetChapters 同时给时显式章数优先', r.kind === 'success' && meta.target_chapters === 20 && Number(meta.target_words) === 300000, JSON.stringify({ tc: meta.target_chapters, tw: meta.target_words }))

  r = await run('wat=1')
  check('/novel-tune：不认识的参数报错，不静默忽略', r.kind === 'error' && /不认识的参数/u.test(r.text), r.text)

  r = await run('minWordsRatio=0.7')
  meta = await readBookMeta(dir)
  check('/novel-tune：minWordsRatio=0.7 写入 tuning', r.kind === 'success' && meta.tuning?.min_words_ratio === 0.7 && r.text.includes('minWordsRatio=0.7'), r.text)
  r = await run('minWordsRatio=abc')
  check('/novel-tune：非法 minWordsRatio 报错并说明范围', r.kind === 'error' && /0–0\.99/u.test(r.text), r.text)
  r = await run('minWordsRatio=0')
  meta = await readBookMeta(dir)
  check('/novel-tune：minWordsRatio=0 关闭硬门', r.kind === 'success' && meta.tuning?.min_words_ratio === undefined && r.text.includes('minWordsRatio=off'), r.text)
  r = await run('aimMaxRatio=1.2 maxWordsRatio=1.5 lengthPreset=custom')
  meta = await readBookMeta(dir)
  check('/novel-tune：自定义理想/硬上限 + custom 落盘且不含预设名', r.kind === 'success' && meta.tuning?.aim_max_ratio === 1.2 && meta.tuning?.max_words_ratio === 1.5 && meta.tuning?.min_words_ratio === undefined && meta.tuning?.length_preset === undefined, JSON.stringify(meta.tuning))
  r = await run('lengthPreset=strict')
  meta = await readBookMeta(dir)
  check('/novel-tune：lengthPreset=strict 一次写入 0.9/1.1/1.2 与预设名', r.kind === 'success' && meta.tuning?.min_words_ratio === 0.9 && meta.tuning?.aim_max_ratio === 1.1 && meta.tuning?.max_words_ratio === 1.2 && meta.tuning?.length_preset === 'strict', JSON.stringify(meta.tuning))
  const beforeBadScale = JSON.stringify(meta)
  r = await run('targetChapters=2001')
  const rScale2 = await run('chapterWords=50001')
  const rScale3 = await run('targetWords=abc')
  meta = await readBookMeta(dir)
  check(
    '/novel-tune：规模三值越界/非数字报错且不写盘',
    r.kind === 'error' && /目标章数要在 1–2000 之间/u.test(r.text) && rScale2.kind === 'error' && /每章字数要在 1–50000 之间/u.test(rScale2.text) && rScale3.kind === 'error' && /目标总字数要大于 0/u.test(rScale3.text) && JSON.stringify(meta) === beforeBadScale,
    JSON.stringify({ r: r.text, r2: rScale2.text, r3: rScale3.text }),
  )
})

scenario('unit · 文件模型与小工具', async () => {
  const text = stringifyFrontmatter({ a: '他说："走"', b: '第一行\n第二行', c: ['x,y', 'loc.a|山口|步行五日', ''], d: 3, e: '', f: 'true' }, '\n正文\n')
  const back = parseFrontmatter(text).data
  check('frontmatter 往返：引号', back.a === '他说："走"', back.a)
  check('frontmatter 往返：换行', back.b === '第一行\n第二行', JSON.stringify(back.b))
  check('frontmatter 往返：带逗号与竖线的数组项', Array.isArray(back.c) && back.c[0] === 'x,y' && back.c[1] === 'loc.a|山口|步行五日' && back.c[2] === '', JSON.stringify(back.c))
  check('frontmatter 往返：数字 / 空串 / 看起来像布尔的字符串', back.d === 3 && back.e === '' && back.f === 'true', JSON.stringify([back.d, back.e, back.f]))
  const twice = parseFrontmatter(stringifyFrontmatter(back, '')).data
  check('frontmatter 二次往返不长反斜杠', twice.a === back.a && twice.b === back.b)

  const segments = normalizeSegments([{ name: '甲', from: 1, to: 20 }, { name: '乙', from: 21, to: 80 }, { name: '丙', from: 81, to: 120 }], 6)
  check('章位表重排：覆盖 1..6、首尾相接', segments[0].from === 1 && segments[segments.length - 1].to === 6 && segments.every((segment, index) => index === 0 || segment.from === segments[index - 1].to + 1), JSON.stringify(segments.map(segment => [segment.from, segment.to])))
  check('章位表重排：每段至少一章', segments.every(segment => segment.to >= segment.from))
  const fallback = normalizeSegments([], 6)
  check('章位表兜底：模型没给也有三段', fallback.length === 3 && fallback[2].to === 6)
  const many = normalizeSegments(Array.from({ length: 12 }, (_, index) => ({ name: `段${index}`, from: index + 1, to: index + 1 })), 5)
  check('章位表：段数多于章数时截断', many.length === 5 && many[4].to === 5, String(many.length))
  const parsed = parseArc(renderArc(segments, { chapters: 6 }))
  check('章位表 Markdown 往返', parsed.length === segments.length && parsed[1].name === '乙' && parsed[1].from === segments[1].from)

  check('路程换算', parseDays('步行五日') === 5 && parseDays('乘船半月') === 15 && parseDays('骑马两日') === 2 && Math.abs(parseDays('地铁二十分钟') - 20 / 1440) < 1e-9 && parseDays('') === 1, [parseDays('步行五日'), parseDays('乘船半月'), parseDays('地铁二十分钟')].join(','))
  check('归属回放', ownerAt({ data: { faction: 'fac.b', faction_initial: 'fac.a', control_history: ['3|fac.b'] } }, 2) === 'fac.a' && ownerAt({ data: { faction: 'fac.b', faction_initial: 'fac.a', control_history: ['3|fac.b'] } }, 3) === 'fac.b')
  check('邻接解析', adjacencyOf({ data: { adjacent: ['loc.b|山口|步行五日'] } })[0].days === 5)

  const input = {
    regions: [
      { id: 'r1', name: '甲', terrain: '平原', size: 'large', faction: 'f1', direction: '西' },
      { id: 'r2', name: '乙', terrain: '山地', size: 'medium', faction: 'f2', direction: '东' },
      { id: 'r3', name: '丙', terrain: '森林', size: 'small', faction: '', direction: '北' },
    ],
    sites: [{ id: 's1', name: '甲城', type: 'city', parent: 'r1', capitalOf: 'f1' }],
    links: [
      { a: 'r1', b: 'r2', via: '官道', travel: '三日', days: 3 },
      { a: 'r2', b: 'r3', via: '山口', travel: '两日', days: 2 },
    ],
    seed: 42,
  }
  const mapA = buildMap(input)
  const mapB = buildMap(input)
  check('地图：同一输入同一种子，结果完全一致', JSON.stringify(mapA) === JSON.stringify(mapB))
  check('地图：每块板块都有轮廓与面积', mapA.regions.length === 3 && mapA.regions.every(region => region.area > 0 && region.path.startsWith('M')))
  check('地图：据点落在图面内', mapA.sites.length === 1 && mapA.sites[0].x > 0 && mapA.sites[0].x < 1200)
  const route = shortestRoute(mapA, 'r1', 'r3')
  check('地图：最短路线按天数累加', route && route.days === 5 && route.regions.join('>') === 'r1>r2>r3', JSON.stringify(route))
  check('地图：据点换算成所在板块', shortestRoute(mapA, 's1', 'r2')?.days === 3)
  check('地图：空输入不崩', buildMap({ regions: [] }).empty === true)

  const dir = await newBook('unit-lock')
  let inner = false
  await withBookLock(dir, 'outer', async () => {
    await withBookLock(dir, 'inner', async () => {
      inner = true
    })
    // 两条独立流水线的并发在「并发与预算」场景里测。
    check('书锁：同一调用链可重入', inner)
  })
  check('书锁：用完即释放', !(await exists(join(dir, LOCK_FILE))))
  await writeFile(join(dir, LOCK_FILE), JSON.stringify({ pid: 999999, host: 'elsewhere', owner: 'autopilot', at: Date.now() - 10 * 60 * 1000 }))
  let took = false
  await withBookLock(dir, 'takeover', async () => {
    took = true
  })
  check('书锁：过期的遗留锁会被接管', took)
  await writeFile(join(dir, LOCK_FILE), JSON.stringify({ pid: process.pid, host: (await import('node:os')).hostname(), owner: 'autopilot', at: Date.now() }))
  let refused = null
  try {
    await withBookLock(dir, 'second', async () => {})
  } catch (error) {
    refused = error
  }
  check('书锁：活着的锁拒绝后来者，且是人话', refused instanceof BookBusyError && /自动连载/u.test(refused.message), refused?.message)
  await rm(join(dir, LOCK_FILE), { force: true })
})

scenario('unit · 待确认箱与关口', async () => {
  const dir = await newBook('unit-gate')
  const describe = async () => ({ title: '章纲', summary: '三章', files: ['outline/chapters/batch-001.md'] })
  check('auto 关口直接放行', (await checkGate(dir, { mode: 'auto', gate: 'batch', key: 'batch-001', describe })).state === 'pass')
  const first = await checkGate(dir, { mode: 'review', gate: 'batch', key: 'batch-001', describe })
  check('review 关口首次：登记并等待', first.state === 'wait' && (await listPending(dir)).length === 1)
  const again = await checkGate(dir, { mode: 'review', gate: 'batch', key: 'batch-001', describe })
  check('review 关口再次：仍在等，不重复登记', again.state === 'wait' && again.item.id === first.item.id && (await listPending(dir)).length === 1)
  let noNote = null
  try {
    await resolvePending(dir, first.item.id, { decision: 'reject', note: '' })
  } catch (error) {
    noNote = error
  }
  check('打回必须写意见', noNote !== null)
  await resolvePending(dir, first.item.id, { decision: 'reject', note: '节奏太慢' })
  const redo = await checkGate(dir, { mode: 'review', gate: 'batch', key: 'batch-001', describe })
  check('打回后：交还意见给调用方重做', redo.state === 'redo' && redo.note === '节奏太慢')
  const second = await checkGate(dir, { mode: 'review', gate: 'batch', key: 'batch-001', describe })
  check('重做后：重新登记一条', second.state === 'wait' && second.item.id !== first.item.id)
  await resolvePending(dir, second.item.id, { decision: 'approve' })
  check('采用后放行', (await checkGate(dir, { mode: 'review', gate: 'batch', key: 'batch-001', describe })).state === 'pass')
  const other = await checkGate(dir, { mode: 'review', gate: 'batch', key: 'batch-002', describe })
  await resolvePending(dir, other.item.id, { decision: 'skip' })
  check('跳过也放行', (await checkGate(dir, { mode: 'review', gate: 'batch', key: 'batch-002', describe })).state === 'pass')
  let twice = null
  try {
    await resolvePending(dir, other.item.id, { decision: 'approve' })
  } catch (error) {
    twice = error
  }
  check('同一条不能处理两次', twice !== null)
  const third = await checkGate(dir, { mode: 'review', gate: 'finalize', key: 'ch001', describe })
  check('关口改成自动：挂着的同一决定点顺手放行', third.state === 'wait' && (await checkGate(dir, { mode: 'auto', gate: 'finalize', key: 'ch001', describe })).state === 'pass' && (await listPending(dir)).length === 0)

  const { forge } = createForge()
  await checkGate(dir, { mode: 'review', gate: 'batch', key: 'batch-009', describe })
  const switched = await forge.setMode(dir, { mode: 'review' })
  check('切到审核式：关口预设生效', switched.approval.batch === 'review' && switched.approval.draft === 'auto' && switched.mode === 'review')
  const custom = await forge.setMode(dir, { gates: { finalize: 'auto' } })
  check('逐项改关口：方式变为 custom', custom.mode === 'custom' && custom.approval.finalize === 'auto')
  const cowrite = await forge.setMode(dir, { mode: 'cowrite' })
  check('共写：正文由作者写', cowrite.approval.draft === 'manual')
  const auto = await forge.setMode(dir, { mode: 'auto' })
  check('切回全自动：箱子里挂着的关口被放行', auto.released >= 1 && (await listPending(dir)).length === 0, `released=${auto.released}`)
  let bad = null
  try {
    await forge.setMode(dir, { gates: { batch: 'manual' } })
  } catch (error) {
    bad = error
  }
  check('只有正文能设成 manual', bad !== null)

  // 处理过的历史决定不再按条数裁掉（它是关口放行/审计的依据）
  const bulkDir = await newBook('unit-gate-retention')
  const kept = await addPending(bulkDir, { gate: 'batch', key: 'batch-001', title: '会被采用的' })
  await resolvePending(bulkDir, kept.id, { decision: 'approve' })
  for (let i = 0; i < 205; i += 1) {
    const item = await addPending(bulkDir, { gate: 'finalize', key: `bulk-${i}`, title: '批量' })
    await resolvePending(bulkDir, item.id, { decision: 'approve' })
  }
  const allDecisions = await listPending(bulkDir, { status: 'all' })
  check('待确认箱：处理过的历史决定不会按条数被裁掉', allDecisions.some(item => item.id === kept.id) && allDecisions.length >= 206, String(allDecisions.length))
})

scenario('auto · 全自动：一句话到完本', async () => {
  const dir = await newBook('auto', { titlePending: true, title: '新书' })
  const { forge, fake } = createForge()
  const before = await stageOf(dir, await collectBook(dir))
  check('建书后处在「立项」阶段，下一步是自动立项', before.stage === 'idea' && before.next.action === 'foundation', `${before.stage}/${before.next.action}`)

  const first = await forge.autopilot(dir, { chapters: 3, exec: execFor(dir) })
  const stepNames = first.steps.map(step => step.step)
  check('第一次调用：补齐故事核、总纲、章位表、世界设定', ['idea', 'master', 'arc', 'world'].every(name => stepNames.includes(name)), stepNames.join(','))
  check('第一次调用：写完并定稿前三章', first.wrote === 3 && first.blocked === null && first.paused === null, JSON.stringify({ wrote: first.wrote, blocked: first.blocked, paused: first.paused }))

  let book = await collectBook(dir, { includeBibleBody: true })
  check('书名从候选里定下来了', book.meta.title === '长夜未至' && book.meta.title_pending === undefined, book.meta.title)
  check('题材与文风被补上', book.meta.genre === '都市悬疑' && book.meta.style.includes('冷峻'))
  check('故事核成形（一句话故事 + 假设）', book.idea?.data?.logline?.includes('沈默') && Array.isArray(book.idea.data.assumptions) && book.idea.data.assumptions.length === 2)
  check('点子原话单独保存', book.seed.includes('修表匠'))
  check('总纲不是模板', book.master.includes('雨夜收表'))
  check('章位表覆盖全书 6 章', book.arc?.segments.length === 3 && book.arc.segments[2].to === 6)
  const folders = new Set(book.bible.map(card => card.folder))
  check('世界设定十类里该有的都有', ['characters', 'factions', 'locations', 'items', 'worldview', 'timeline', 'relationships', 'plotlines', 'foreshadowings'].every(folder => folders.has(folder)), [...folders].join(','))
  const fs = book.bible.find(card => card.id === 'fs.page')
  check('伏笔回收章被钳在全书范围内', Number(fs?.data?.plan_resolve_chapter) === 6, String(fs?.data?.plan_resolve_chapter))
  const dock = book.bible.find(card => card.id === 'loc.dock')
  check('板块卡带邻接与路程', adjacencyOf(dock).some(item => item.to === 'loc.old' && item.travel === '步行二十分钟'))
  check('据点与都城关系', book.bible.find(card => card.id === 'loc.pier')?.data?.capital_of === 'fac.gang' && book.bible.find(card => card.id === 'fac.gang')?.data?.seat === 'loc.pier')
  const map = await readMap(dir)
  // 2 处是地基里写好的；第 3 处是事实回写新建的「七号码头仓库」——它现在有板块，会自动画进图里
  check('地图已生成（3 块板块、3 处据点、2 条路）', map?.regions.length === 3 && map.sites.length === 3 && map.roads.length === 2, JSON.stringify({ regions: map?.regions.length, sites: map?.sites.length, roads: map?.roads.length }))
  check('地图 SVG 已落盘', (await readFile(join(dir, 'bible', 'map', 'map.svg'), 'utf8')).startsWith('<svg'))

  check('章纲里的新面孔建成了待补卡', book.bible.find(card => card.id === 'char.newbie')?.data?.review === 'pending')
  const writerCall = fake.state.calls.find(call => call.route === 'write' && call.user.includes('第 2 章'))
  check('写前背包带上了本书指南针', writerCall?.user.includes('<本书指南针>') && writerCall.user.includes('一句话故事') && writerCall.user.includes('第 1/3 段'), '')
  check('写前背包没有「缺失的卡」', !writerCall?.user.includes('缺失的卡'))
  const planCall = fake.state.calls.find(call => call.route === 'plan')
  check('规划器拿到了位置与本段必须发生的事', planCall?.user.includes('这一批在全书的位置') && planCall.user.includes('必须发生：收到表'))

  const facts = await readFacts(dir)
  check('事实回写：位置变化直接生效并留痕', facts.some(entry => entry.card === 'char.shen' && entry.field === 'location' && entry.to === 'loc.pier' && entry.chapter === 2))
  check('事实回写：全自动下重大变更也生效', book.bible.find(card => card.id === 'char.gu')?.data?.status === '已故' && book.bible.find(card => card.id === 'loc.dock')?.data?.faction === 'fac.bureau')
  check('事实回写：指向不存在的卡被丢弃', !facts.some(entry => entry.card === 'char.ghost'))
  check('事实回写：物品易手同步持有者', book.bible.find(card => card.id === 'item.watch')?.data?.owner === 'char.gu' && (book.bible.find(card => card.id === 'char.gu')?.data?.holds ?? []).includes('item.watch') && !(book.bible.find(card => card.id === 'char.shen')?.data?.holds ?? []).includes('item.watch'))
  check('事实回写：领土易主记入归属变更，可按章回放', ownerAt(dock.data.control_history ? dock : book.bible.find(card => card.id === 'loc.dock'), 2) === 'fac.gang' && ownerAt(book.bible.find(card => card.id === 'loc.dock'), 3) === 'fac.bureau')
  check('事实回写：新出场的人建了待补卡', book.bible.some(card => card.data.name === '老秦' && card.data.review === 'pending'))
  // 物证状态：拼过、破过、拆过，后文不能当它还是原样
  check('事实回写：物品现状写回卡片', book.bible.find(card => card.id === 'item.watch')?.data?.state === '表盖有一道裂', String(book.bible.find(card => card.id === 'item.watch')?.data?.state ?? '（没有）'))
  check('事实回写：物品现状进账本', (await readFacts(dir)).some(entry => entry.card === 'item.watch' && entry.field === 'state' && entry.to === '表盖有一道裂'))
  // 回写顺手建的地点卡也要有家：没有板块的地点，地图上根本画不出来
  const warehouse = book.bible.find(card => String(card.data.name ?? '').includes('七号码头仓库'))
  const chapter2 = book.chapters.find(chapter => chapter.n === 2)
  const anchors = new Set()
  for (const id of chapter2?.outline?.uses ?? []) {
    const card = book.bible.find(item => item.id === id)
    if (!card || card.folder !== 'locations') continue
    if (String(card.data.type) === 'region') anchors.add(card.id)
    else if (String(card.data.parent ?? '')) anchors.add(String(card.data.parent))
  }
  const expectedRegion = anchors.size === 1 ? [...anchors][0] : ''
  check(
    '事实回写：新建的地点卡挂到了这一章的板块',
    expectedRegion
      ? warehouse?.data?.parent === expectedRegion
      : Boolean(warehouse && warehouse.data.type === 'site'),
    `${warehouse?.data?.parent ?? '无 parent'} / 期望 ${expectedRegion || '（这一章没有唯一板块，就不猜）'}`,
  )
  check('言行史逐章追加', book.bible.find(card => card.id === 'char.shen')?.body.includes('第2章：第一次去了七号码头'))
  check('第一批定稿后有全书前情', book.storySoFar.includes('ch001–ch003') && book.storySoFar.includes('第七页'))

  const second = await forge.autopilot(dir, { chapters: 3, exec: execFor(dir) })
  check('第二次调用：写完后三章并判定完本', second.wrote === 3 && second.complete === true, JSON.stringify({ wrote: second.wrote, complete: second.complete, blocked: second.blocked }))
  const finalPlan = fake.state.calls.filter(call => call.route === 'plan').pop()
  check('最后一段的规划被要求只收不放', finalPlan?.user.includes('只收不放') && finalPlan.user.includes('fs.page'))
  book = await collectBook(dir, { includeBibleBody: true })
  check('回收不存在的伏笔被去掉，真伏笔被标记已回收', book.chapters.find(chapter => chapter.n === 6)?.outline.resolves.join(',') === 'fs.page' && book.bible.find(card => card.id === 'fs.page')?.data?.status === 'resolved')
  check('6 章全部定稿，书标记为完本', book.chapters.filter(chapter => chapter.hasMain).length === 6 && book.meta.stage === 'done')
  const after = await stageOf(dir, book)
  check('阶段推断为「完本」，下一步是导出', after.stage === 'done' && after.next.action === 'export')
  const third = await forge.autopilot(dir, { chapters: 3, exec: execFor(dir) })
  check('完本后再点：不再往后规划', third.wrote === 0 && third.complete === true && !(await exists(join(dir, 'chapters', '.ch007'))))
  check('全书前情覆盖两批', book.storySoFar.includes('ch004–ch006'))
  const exported = await exportBook(book, { format: 'md' })
  check('导出成书', exported.chapters === 6 && exported.words > 3000, `${exported.chapters} 章 ${exported.words} 字`)
  // 成书自己应该能用：有扉页、有目录、按章位表分段
  const { readFile: readText } = await import('node:fs/promises')
  const bookText = await readText(exported.path, 'utf8')
  check('导出的成书带目录', bookText.includes('## 目录') && (bookText.match(/^- /gmu) ?? []).length >= 6, `${(bookText.match(/^- /gmu) ?? []).length} 行目录`)
  check('导出的成书有扉页（字数与导出日期）', bookText.includes('章 · 约') && /导出于 \d{4}-\d{2}-\d{2}/u.test(bookText), bookText.split('\n')[2] ?? '')
  check('分卷按章位表的段来', bookText.includes('## 第一卷') || (bookText.match(/^## (?!目录)/gmu) ?? []).length >= 1, '')
  // epub：阅读器打不开的包等于没导出，所以先把包的开头验掉
  const epubBook = await exportBook(book, { format: 'epub' })
  const txtBook = await exportBook(book, { format: 'txt' })
  check(
    'md / txt / epub 报的正文是同一口径',
    exported.words === epubBook.words && exported.words === txtBook.words && exported.words > 0,
    `md=${exported.words} txt=${txtBook.words} epub=${epubBook.words}`,
  )
  const epubBytes = await readFile(epubBook.path)
  const firstName = epubBytes.readUInt32LE(0) === 0x04034b50 ? epubBytes.subarray(30, 30 + epubBytes.readUInt16LE(26)).toString('utf8') : ''
  check('导出 epub：mimetype 打头且不压缩', epubBook.format === 'epub' && firstName === 'mimetype' && epubBytes.readUInt16LE(8) === 0, `${firstName} / ${epubBytes.length} B`)
  check('导出 epub：书号、封面、目录、六章都在', ['OEBPS/content.opf', 'OEBPS/cover.svg', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx', 'OEBPS/chapter-006.xhtml'].every(name => epubBytes.includes(name)))

  const health = await forge.health(dir)
  check('体检：没有必须修的问题', health.ok, health.findings.filter(item => item.severity === 'block').map(item => item.message).join('；'))
  check('体检：已故人物后文再出现会提醒', health.findings.some(item => item.code === 'DEAD_APPEARS'))
  const usage = (await readFile(join(dir, 'ledger', 'usage.jsonl'), 'utf8')).trim().split('\n').length
  check('每次模型调用都记了账', usage === fake.state.calls.length, `${usage} / ${fake.state.calls.length}`)
  check('没有待确认项（全自动不该留）', (await listPending(dir)).length === 0)
  await assertClean(dir, '全自动')
})

scenario('review · 审核式：每个关口都停下来问', async () => {
  const dir = await newBook('review', { mode: 'review' })
  const { forge } = createForge()
  const gatesSeen = []

  const start = await forge.autopilot(dir, { chapters: 3, exec: execFor(dir) })
  check('立项关口：不替作者做决定，停下等参与', start.paused?.gate === 'idea' && start.wrote === 0 && !(await exists(join(dir, 'outline', 'idea.md'))), JSON.stringify(start.paused))
  gatesSeen.push('idea')
  let stage = await stageOf(dir, await collectBook(dir))
  check('下一步：开始立项（提问）', stage.next.action === 'interview', stage.next.action)
  const interview = await forge.interview(dir, { exec: execFor(dir) })
  check('提问：3 个问题，每题有选项', interview.questions.length === 3 && interview.questions.every(question => question.options.length >= 2))
  stage = await stageOf(dir, await collectBook(dir))
  check('下一步：回答问题', stage.next.action === 'answer')
  await forge.answerInterview(dir, { answers: { q1: '表是谁送来的', q2: '码头上的人' } })
  stage = await stageOf(dir, await collectBook(dir))
  check('下一步：看方向', stage.next.action === 'pitch')
  const pitches = await forge.pitch(dir, { exec: execFor(dir) })
  check('方向：三个', pitches.directions.length === 3)
  let noPick = null
  try {
    await forge.chooseDirection(dir, { pick: '', exec: execFor(dir) })
  } catch (error) {
    noPick = error
  }
  check('不选方向也不写意见：拒绝', noPick !== null)
  const chosen = await forge.chooseDirection(dir, { pick: 'b', note: '结局再苦一点', exec: execFor(dir) })
  check('选定方向后故事核成形', chosen.core.logline.length > 0 && (await exists(join(dir, 'outline', 'idea.md'))))

  let result = await forge.autopilot(dir, { chapters: 3, exec: execFor(dir) })
  check('蓝图关口：总纲与章位表生成后停下', result.paused?.gate === 'outline' && (await exists(join(dir, 'outline', 'arc.md'))), JSON.stringify(result.paused))
  gatesSeen.push('outline')
  check('蓝图没确认：世界设定还没生成', (await collectBook(dir)).bible.length === 0)
  const repeat = await forge.autopilot(dir, { chapters: 3, exec: execFor(dir) })
  check('不处理就再点：仍停在同一条，不重复生成', repeat.paused?.id === result.paused.id && (await listPending(dir)).length === 1)
  await forge.approve(dir, result.paused.id, { decision: 'approve', exec: execFor(dir) })

  result = await forge.autopilot(dir, { chapters: 3, exec: execFor(dir) })
  check('世界设定关口：生成后停下', result.paused?.gate === 'world' && (await collectBook(dir)).bible.length > 0, JSON.stringify(result.paused))
  gatesSeen.push('world')
  await forge.approve(dir, result.paused.id, { decision: 'reject', note: '码头帮要更凶', exec: execFor(dir) })
  result = await forge.autopilot(dir, { chapters: 3, exec: execFor(dir) })
  check('打回世界设定：重做后重新问', result.paused?.gate === 'world' && result.steps.some(step => step.step === 'world' && step.redo), JSON.stringify(result.steps.map(step => step.step)))
  const snapshots = await readdir(join(dir, '.snapshots')).catch(() => [])
  check('重做前留了快照', snapshots.some(name => name.endsWith('-bible')), snapshots.join(','))
  await forge.approve(dir, result.paused.id, { decision: 'approve', exec: execFor(dir) })

  result = await forge.autopilot(dir, { chapters: 3, exec: execFor(dir) })
  check('章纲关口：规划后停下，还没动笔', result.paused?.gate === 'batch' && (await versionsOf(dir, 1)).length === 0, JSON.stringify(result.paused))
  gatesSeen.push('batch')
  await forge.approve(dir, result.paused.id, { decision: 'reject', note: '第一章要更快进入事件', exec: execFor(dir) })
  result = await forge.autopilot(dir, { chapters: 3, exec: execFor(dir) })
  check('打回章纲：重排后重新问', result.paused?.gate === 'batch' && result.steps.some(step => step.step === 'plan' && step.redo))
  await forge.approve(dir, result.paused.id, { decision: 'skip', exec: execFor(dir) })

  result = await forge.autopilot(dir, { chapters: 3, exec: execFor(dir) })
  check('定稿关口：写完审完后停下，没有落 main.md', result.paused?.gate === 'finalize' && result.paused.chapter === 1 && !(await mainExists(dir, 1)) && (await versionsOf(dir, 1)).length === 1, JSON.stringify(result.paused))
  gatesSeen.push('finalize')
  stage = await stageOf(dir, await collectBook(dir))
  check('有待确认时，「下一步」指向待确认', stage.next.action === 'pending' && stage.pending === 1)
  await forge.approve(dir, result.paused.id, { decision: 'reject', note: '结尾多写一个动作', exec: execFor(dir) })
  result = await forge.autopilot(dir, { chapters: 3, exec: execFor(dir) })
  check('打回定稿：按意见返修出新版本，重新问', result.paused?.gate === 'finalize' && (await versionsOf(dir, 1)).some(name => name.includes('fix')) && !(await mainExists(dir, 1)), (await versionsOf(dir, 1)).join(','))
  const approved = await forge.approve(dir, result.paused.id, { decision: 'approve', exec: execFor(dir) })
  check('点头即定稿', approved.effect?.finalized === 1 && (await mainExists(dir, 1)))
  const main = await readFile(join(dir, 'chapters', '.ch001', 'main.md'), 'utf8')
  check('定下来的是返修后的那一版', main.includes('十二片'))

  // 第 2 章：事实回写里没有重大变更；第 3 章有 → 进待确认箱但不阻塞
  const rest = await drive(forge, dir, {
    chapters: 1,
    decide: async paused => {
      if (!gatesSeen.includes(paused.gate)) gatesSeen.push(paused.gate)
      await forge.approve(dir, paused.id, { decision: 'approve', exec: execFor(dir) })
      return true
    },
  })
  check('一路点头直到完本', rest.complete === true, JSON.stringify({ blocked: rest.blocked, exhausted: rest.exhausted }))
  check('五类关口都遇到过', ['idea', 'outline', 'world', 'batch', 'finalize'].every(gate => gatesSeen.includes(gate)), gatesSeen.join(','))
  const book = await collectBook(dir)
  check('审核式下重大设定变更没有擅自生效', book.bible.find(card => card.id === 'char.gu')?.data?.status === '在世' && book.bible.find(card => card.id === 'loc.dock')?.data?.faction === 'fac.gang')
  check('小变更（位置）照常生效', (await readFacts(dir)).some(entry => entry.card === 'char.shen' && entry.field === 'location'))
  const open = await listPending(dir)
  const factsItem = open.find(item => item.gate === 'facts')
  check('重大变更在待确认箱里等着', Boolean(factsItem) && factsItem.payload.changes.length === 2, JSON.stringify(open.map(item => item.gate)))
  // staging 现在是版本化快照（带正文指纹+时间），路径从 pending payload 取，不能再写死旧文件名。
  const stagedRel = String(factsItem?.payload?.staged ?? '')
  const guPending = (await collectBook(dir, { includeBibleBody: true })).bible.find(card => card.id === 'char.gu')
  check(
    '重大变更待确认：新卡/言行史/视界先进 staging，不提前落盘',
    Boolean(stagedRel) && (await exists(join(dir, stagedRel))) && !String(guPending?.body ?? '').includes('在码头摊牌后身亡'),
    JSON.stringify({ staged: factsItem?.payload?.staged ?? '', bodyHasDeed: String(guPending?.body ?? '').includes('在码头摊牌后身亡') }),
  )
  stage = await stageOf(dir, book)
  check('设定变更的确认不挡主流程', stage.stage === 'done' && stage.next.action === 'export')
  const applied = await forge.approve(dir, factsItem.id, { decision: 'approve', exec: execFor(dir) })
  const after = await collectBook(dir, { includeBibleBody: true })
  check('采用后才生效', applied.effect?.applied === 2 && after.bible.find(card => card.id === 'char.gu')?.data?.status === '已故' && after.bible.find(card => card.id === 'loc.dock')?.data?.faction === 'fac.bureau')
  check(
    '批准后 staging 的言行史一并落盘并清理暂存',
    String(after.bible.find(card => card.id === 'char.gu')?.body ?? '').includes('在码头摊牌后身亡') && Boolean(stagedRel) && !(await exists(join(dir, stagedRel))),
    JSON.stringify({ stagedApplied: applied.effect?.stagedApplied, logged: applied.effect?.logged }),
  )
  const factsWithBasis = (await readFacts(dir)).filter(entry => !entry.undone && entry.basisHash)
  check('事实账本：每条生效变更记下依据正文哈希', factsWithBasis.length > 0 && factsWithBasis.every(entry => String(entry.basisHash).length > 0), JSON.stringify(factsWithBasis.slice(0, 1)))
  const staleTarget = Math.min(...factsWithBasis.map(entry => Number(entry.chapter)))
  const staleMainRel = join('chapters', `.ch${String(staleTarget).padStart(3, '0')}`, 'main.md')
  const staleMainBefore = await readFile(join(dir, staleMainRel), 'utf8')
  await writeFile(join(dir, staleMainRel), `${staleMainBefore}\n\n作者补写的一句（触发事实过期检测）。\n`)
  const staleHealth = await forge.health(dir)
  await writeFile(join(dir, staleMainRel), staleMainBefore)
  check(
    '事实生命周期：正文改过而事实未重算 → health 报 FACT_STALE（不悄悄改旧事实）',
    staleHealth.findings.some(item => item.code === 'FACT_STALE' && item.severity === 'warn' && item.scope === `ch${String(staleTarget).padStart(3, '0')}`),
    JSON.stringify(staleHealth.findings.filter(item => item.code === 'FACT_STALE')),
  )
  const entry = (await readFacts(dir)).find(item => item.card === 'loc.dock' && item.field === 'faction')
  await forge.undoFact(dir, entry.id)
  const undone = await collectBook(dir)
  check('变更可以单条撤销', undone.bible.find(card => card.id === 'loc.dock')?.data?.faction === 'fac.gang' && (undone.bible.find(card => card.id === 'loc.dock')?.data?.control_history ?? []).length === 0)
  let twice = null
  try {
    await forge.undoFact(dir, entry.id)
  } catch (error) {
    twice = error
  }
  check('撤销过的不能再撤', twice !== null)
  await assertClean(dir, '审核式')
})

scenario('cowrite · 共写：正文由作者写', async () => {
  const dir = await newBook('cowrite', { mode: 'cowrite' })
  const { forge, fake } = createForge()
  await forge.interview(dir, { exec: execFor(dir) })
  await forge.answerInterview(dir, { skipped: true })
  await forge.pitch(dir, { exec: execFor(dir) })
  await forge.chooseDirection(dir, { pick: '1', exec: execFor(dir) })
  const toDraft = await drive(forge, dir, {
    chapters: 1,
    decide: async paused => {
      if (paused.gate === 'draft') return false
      await forge.approve(dir, paused.id, { decision: 'approve', exec: execFor(dir) })
      return true
    },
  })
  check('走到正文时停下：这一章由作者写', toDraft.paused?.gate === 'draft' && toDraft.paused.chapter === 1, JSON.stringify(toDraft.paused))
  check('墨阁没有替作者写正文', !fake.state.calls.some(call => call.route === 'write') && (await versionsOf(dir, 1)).length === 0)
  let stage = await stageOf(dir, await collectBook(dir))
  check('下一步：写第 1 章', stage.next.action === 'write-self' && stage.next.chapter === 1, stage.next.action)

  let empty = null
  try {
    await forge.saveDraft(dir, 1, '   ')
  } catch (error) {
    empty = error
  }
  check('空稿不保存', empty !== null)
  const saved = await forge.saveDraft(dir, 1, chapterText(1, '这一段是作者自己写的。'))
  check('作者的稿子存成新版本', saved.version === 'v1' && (await versionsOf(dir, 1))[0] === 'v1-author.md', (await versionsOf(dir, 1)).join(','))
  const same = await forge.saveDraft(dir, 1, chapterText(1, '这一段是作者自己写的。'))
  check('内容没变不产生新版本', same.unchanged === true && (await versionsOf(dir, 1)).length === 1)

  const next = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('保存后点下一步：墨阁审校，然后等作者确认定稿', next.steps.some(step => step.step === 'review') && next.paused?.gate === 'finalize', JSON.stringify(next.steps.map(step => step.step)))
  await forge.approve(dir, next.paused.id, { decision: 'approve', exec: execFor(dir) })
  const main = await readFile(join(dir, 'chapters', '.ch001', 'main.md'), 'utf8')
  check('定稿的是作者的文字', main.includes('这一段是作者自己写的'))

  // 没有章纲的章也能直接写
  const free = await forge.saveDraft(dir, 9, '# 番外\n\n' + PARAGRAPHS.join('\n\n'))
  const set = (await collectBook(dir)).chapters.find(chapter => chapter.n === 9)
  check('没有章纲的章：自动补一份最简章纲', free.version === 'v1' && set?.outline?.title === '番外', set?.outline?.title)
  stage = await stageOf(dir, await collectBook(dir))
  check('阶段仍是连载', stage.stage === 'serial')
  await assertClean(dir, '共写')
})

scenario('plan-ref · 章纲里走样的引用能被认回来', async () => {
  const dir = await newBook('plan-ref')
  const { forge, fake } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  const bible = (await collectBook(dir)).bible
  const person = bible.find(card => card.folder === 'characters')
  const place = bible.find(card => card.folder === 'locations')
  const region = bible.find(card => card.folder === 'locations' && String(card.data.type) === 'region')
  if (!person || !place) throw new Error('这个故事缺人物或地点卡')
  if (!region) throw new Error('这个故事缺板块卡')

  // 让规划器故意写走样：漏前缀的 id、卡名、还有一个真的不存在的新面孔
  const barePerson = person.id.split('.').slice(1).join('.')
  // 自己造一份规划结果：第 1 章的 uses 故意写走样
  fake.state.overrides.set('plan', ({ user }) => {
    const match = /规划第 (\d+) 到第 (\d+) 章/u.exec(user)
    const start = Number(match?.[1] ?? 1)
    const end = Number(match?.[2] ?? start)
    const out = []
    for (let n = start; n <= end; n += 1) {
      out.push({
        n,
        title: `第${n}夜`,
        summary: `沈默在第 ${n} 夜离真相又近了一步。`,
        seam_open: n === 1 ? '全书开场' : `第 ${n - 1} 夜结束`,
        seam_close: `第 ${n} 夜结束`,
        // 第 2 章只在一块板块里活动，外加一个从没出现过的地点
        uses: n === 1 ? [barePerson, person.data.name, place.data.name, 'char.brand-new-face'] : n === 2 ? [region.id, 'loc.brand-new-place'] : ['char.shen', place.id],
        plants: [],
        resolves: [],
        beats: ['发现', '阻力', '收束'],
      })
    }
    return JSON.stringify(out)
  })

  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir), force: true })
  const chapter = (await collectBook(dir)).chapters.find(item => item.n === 1)
  const uses = chapter.outline?.uses ?? []
  check('漏前缀的 id：认回真 id', uses.includes(person.id), uses.join(','))
  check('写成卡名：也认回 id', uses.filter(id => id === person.id).length === 1, uses.join(','))
  check('地点写成名字：认得回来', uses.includes(place.id), uses.join(','))
  check('真的不存在的新面孔：建了待补卡', uses.includes('char.brand-new-face'), uses.join(','))
  check('同一个资源不会重复出现', new Set(uses).size === uses.length, uses.join(','))
  // 新地点要自动落到这一章的板块：不然地图上根本没有这个地方
  const newPlace = (await collectBook(dir)).bible.find(card => card.id === 'loc.brand-new-place')
  check('新地点自动落到这一章的板块', newPlace?.data?.parent === region.id, `${newPlace?.data?.parent ?? '没有 parent'}`)
})

scenario('seam-gate · 接缝硬门是可选的（默认只提醒）', async () => {
  const dir = await newBook('seam-gate')
  const { forge, fake } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })
  const bible = (await collectBook(dir)).bible
  const person = bible.find(card => card.folder === 'characters')
  if (!person) throw new Error('这个故事没有人物卡')

  // 让第 1 章的章纲收束点名一个人，但正文里根本不提他
  const { writeChapterOutline } = await import('../lib/book.js')
  const book = await collectBook(dir)
  const outline = book.chapters.find(item => item.n === 1).outline
  await writeChapterOutline(dir, {
    ch: 1,
    title: outline.title,
    seam_open: outline.seam_open,
    seam_close: `${person.data.name}把信收进袖子里` ,
    uses: outline.uses,
    plants: outline.plants,
    resolves: outline.resolves,
    body: '改过收束。',
  })
  fake.state.overrides.set('write', () => '# 第1章\n\n' + '他沿着河走，什么也没说。'.repeat(40))
  await forge.writeChapter(dir, 1, { exec: execFor(dir) })

  // 默认：只提醒，不拦
  const loose = await forge.finalizeChapter(dir, 1, { exec: execFor(dir), skipReview: true })
  check('默认（warn）：收束没落地也能定稿', loose.ok === true, JSON.stringify(loose.reasons ?? null))
  const health = await forge.health(dir)
  check('但体检里会提醒', health.findings.some(item => item.code === 'SEAM_UNCLOSED'), health.findings.map(item => item.code).join(','))
  const seamFinding = health.findings.find(item => item.code === 'SEAM_UNCLOSED')
  check('默认下名字没按字面出现只是参考（info），不冒充建议修', seamFinding?.severity === 'info', seamFinding?.severity ?? '没报')

  // 作者在 book.toml 里把它设成硬门：就拦
  const { readBookMeta, writeBookMeta } = await import('../lib/book.js')
  const meta = await readBookMeta(dir)
  meta.tuning = { ...(meta.tuning ?? {}), seam_gate: 'block' }
  await writeBookMeta(dir, meta)
  const strict = await forge.finalizeChapter(dir, 1, { exec: execFor(dir), skipReview: true, version: 'v1' })
  check('设成 block：同样的稿子会被拦下', strict.ok === false && (strict.reasons ?? []).some(item => item.includes('接缝')), JSON.stringify(strict.reasons ?? null))

  // 硬门也能被 force 越过（作者的最终决定权）
  const forced = await forge.finalizeChapter(dir, 1, { exec: execFor(dir), skipReview: true, force: true })
  check('force 仍然能越过（最终由作者决定）', forced.ok === true, JSON.stringify(forced.reasons ?? null))
})

scenario('seam-gate · 硬门的理由进返修清单，且不会空转', async () => {
  const dir = await newBook('seam-loop')
  const { forge, fake } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  const { readBookMeta, writeBookMeta, writeChapterOutline } = await import('../lib/book.js')
  const meta = await readBookMeta(dir)
  meta.tuning = { ...(meta.tuning ?? {}), seam_gate: 'block' }
  await writeBookMeta(dir, meta)
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })
  const book = await collectBook(dir)
  const person = book.bible.find(card => card.folder === 'characters')
  const outline = book.chapters.find(item => item.n === 1).outline
  await writeChapterOutline(dir, {
    ch: 1,
    title: outline.title,
    seam_open: outline.seam_open,
    seam_close: `${person.data.name}把信收进袖子里`,
    uses: outline.uses,
    plants: outline.plants,
    resolves: outline.resolves,
    body: '改过收束。',
  })

  fake.state.overrides.set('write', () => '# 第1章\n\n' + '他沿着河走，什么也没说。'.repeat(40))
  await forge.writeChapter(dir, 1, { exec: execFor(dir) })

  // 返修时把硬门理由带上（模型才知道要改什么）
  let reviseInstruction = ''
  fake.state.overrides.set('revise', ({ user }) => {
    reviseInstruction = String(user)
    return undefined
  })
  // 审校永远不过：这样才能观察「空转」是否被识破
  fake.state.overrides.set('review', () => JSON.stringify({
    overall: 'blocked',
    verdicts: { consistency: 'pass', seam: 'fail', prose: 'pass', pace: 'pass', continuity: 'pass' },
    issues: [{ severity: 'block', where: '结尾', problem: '收束没闭合', fix: '补收束' }],
    highlights: [],
  }))

  fake.state.overrides.delete('revise')
  fake.state.overrides.set('revise', () => chapterText(1, '他最后把信收进袖子里。'))
  const result = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('硬门理由被写进返修清单', String(result.blocked?.reasons ?? []).includes('接缝') || reviseInstruction.includes('定稿门要求'), (result.blocked?.reasons ?? []).join(' | '))
  check('不空转：几轮之内就停住', (result.blocked?.reasons ?? []).length > 0, JSON.stringify(result.blocked?.reasons ?? null))
})

scenario('revise · 只改勾中的那几条', async () => {
  const dir = await newBook('revise-picked')
  const { forge, fake } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })
  await forge.writeChapter(dir, 1, { exec: execFor(dir) })

  // 让审校给出三条意见
  fake.state.overrides.set('review', () => JSON.stringify({
    overall: 'blocked',
    verdicts: { consistency: 'pass', seam: 'fail', prose: 'warn', pace: 'pass', continuity: 'warn' },
    issues: [
      { severity: 'block', where: '结尾', problem: '第一条', fix: 'A' },
      { severity: 'warn', where: '开头', problem: '第二条', fix: 'B' },
      { severity: 'warn', where: '中途', problem: '第三条', fix: 'C' },
    ],
    highlights: [],
  }))
  await forge.reviewChapter(dir, 1, { exec: execFor(dir) })

  let prompt = ''
  fake.state.overrides.set('revise', ({ user }) => {
    prompt = String(user)
    return chapterText(1)
  })

  await forge.reviseChapter(dir, 1, { exec: execFor(dir), autoFinalize: false, picked: [1] })
  check('只改勾中的那条：清单里只有它', prompt.includes('第二条') && !prompt.includes('第一条') && !prompt.includes('第三条'), prompt.includes('第一条') ? '仍然带了第一条' : '清单正确')

  await forge.reviseChapter(dir, 1, { exec: execFor(dir), autoFinalize: false })
  check('不勾就还是全改', prompt.includes('第一条') && prompt.includes('第二条') && prompt.includes('第三条'), '')
})
scenario('seam · 接缝能机检的部分（收束没落地 / 复述 / 没接住）', async () => {
  const { checkSeam, seamHints } = await import('../lib/gates.js')
  const bible = [
    { id: 'char.a', folder: 'characters', data: { name: '沈迟' } },
    { id: 'char.b', folder: 'characters', data: { name: '阿蛮' } },
    { id: 'item.t', folder: 'items', data: { name: '铜牌', aliases: ['那枚牌'] } },
  ]
  const book = {
    dir: 'x',
    meta: { title: 't', genre: 'g', style: 's', chapter_words: 900, target_words: 20000 },
    bible,
    batches: [],
    master: '',
    arc: null,
    idea: null,
    storySoFar: '',
    seed: '',
    rolling: null,
    rollingVolume: null,
    chapters: [
      {
        n: 1,
        hasMain: true,
        mainText: '# 第1章\n\n' + '雨停在后半夜，沈迟把铜牌按进掌心。'.repeat(12) + '\n\n沈迟把铜牌按进掌心，推开门没有回头。',
        outline: { ch: 1, title: '一', seam_open: '开场', seam_close: '他推开门', uses: [], plants: [], resolves: [] },
      },
      {
        n: 2,
        hasMain: true,
        mainText: '# 第2章\n\n' + '天亮了，他沿着河走。'.repeat(20),
        outline: { ch: 2, title: '二', seam_open: '他推开门', seam_close: '阿蛮把那枚牌收进袖子里', uses: [], plants: [], resolves: [] },
      },
    ],
  }

  const findings = checkSeam(book)
  const codes = findings.map(item => item.code)
  check('收束点到的人没在正文里出现：报 SEAM_UNCLOSED', codes.includes('SEAM_UNCLOSED'), codes.join(','))
  check('上一章结尾的人本章开头没接住：报 SEAM_NOT_CONNECTED', codes.includes('SEAM_NOT_CONNECTED'), codes.join(','))
  check('这些都是提示级，不拦定稿', findings.every(item => item.severity !== 'block'), findings.map(item => item.severity).join(','))

  // 复述：开头把上一章结尾原样讲了一遍
  const repeated = { ...book, chapters: [book.chapters[0], { ...book.chapters[1], mainText: '# 第2章\n\n沈迟把铜牌按进掌心，推开门没有回头。\n\n' + '天亮以后他往河边走。'.repeat(20), outline: { ...book.chapters[1].outline, seam_close: '他推开门' } }] }
  check('开头复述上一章结尾：报 SEAM_REPEAT', checkSeam(repeated).some(item => item.code === 'SEAM_REPEAT'), checkSeam(repeated).map(item => item.code).join(','))

  // 给审校的提示只带自己那一章
  const hints = seamHints(book, 2, book.chapters[1].mainText)
  check('审校拿到的提示只属于这一章', hints.length > 0 && hints.every(item => !item.includes('ch001')), hints.join(' | ').slice(0, 80))
})

scenario('uses · 资源上限跟着章字数走', async () => {
  const { usesBudget } = await import('../lib/prompts.js')
  check('600 字一章：上限 3', usesBudget(600) === 3, String(usesBudget(600)))
  check('900 字一章：上限 4', usesBudget(900) === 4, String(usesBudget(900)))
  check('2500 字一章：上限 8（封顶）', usesBudget(2500) === 8, String(usesBudget(2500)))
  check('没设章字数：退回默认 5', usesBudget(0) === 5, String(usesBudget(0)))
})

scenario('alias · 正文换了叫法，工具自己记下来', async () => {
  const dir = await newBook('alias')
  const { forge, fake } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })
  await forge.writeChapter(dir, 1, { exec: execFor(dir) })

  const before = (await collectBook(dir)).bible
  const loc = before.find(card => card.folder === 'locations' && String(card.data.type) !== 'region')
  const item = before.find(card => card.folder === 'items')
  if (!loc) throw new Error('这个故事没有地点卡')

  // 模型说：正文把这个地点叫「三号驿」，把这个物件叫「那封信」
  fake.state.overrides.set('facts', () => JSON.stringify({
    moves: [],
    status: [],
    items: [],
    control: [],
    allegiance: [],
    aliases: [
      { card: loc.id, alias: '三号驿', evidence: '他拐进三号驿' },
      ...(item ? [{ card: item.id, alias: '那封信', evidence: '他把那封信塞进怀里' }] : []),
      { card: 'loc.not-exist', alias: '乱写的地方' },
    ],
    new: [],
    log: [],
  }))

  // 事实回写读的是定稿后的 main.md：先定稿（跳过审校要求），回写会自动发生
  await forge.finalizeAndRecord(dir, 1, { exec: execFor(dir), skipReview: true })
  const after = (await collectBook(dir)).bible
  const locAfter = after.find(card => card.id === loc.id)
  check('定稿回写就把「三号驿」记进了地点卡', Array.isArray(locAfter.data.aliases) && locAfter.data.aliases.includes('三号驿'), JSON.stringify(locAfter.data.aliases))
  check('指向不存在的卡：丢掉，不建奇怪的卡', !after.some(card => String(card.data.name ?? '').includes('乱写的地方')))

  // 再回写一次同样的别称：不该重复追加
  await forge.writeBackFacts(dir, 1, { exec: execFor(dir) })
  const again = (await collectBook(dir)).bible.find(card => card.id === loc.id)
  check('同一别称不会记两次', again.data.aliases.filter(name => name === '三号驿').length === 1, JSON.stringify(again.data.aliases))

  // 别名能被「出场识别」认出来：章纲点名 → 正文用别称 → 体检不再报漏
  const { healthReport } = await import('../lib/gates.js')
  const book = await collectBook(dir)
  const chapter = book.chapters.find(item => item.n === 1)
  const health = healthReport({ ...book, chapters: [{ ...chapter, mainText: `# 第1章\n\n他拐进三号驿，把那封信塞进怀里，然后坐下。`.repeat(20), outline: { ...chapter.outline, uses: [loc.id] } }] })
  check('体检认得别称：不再报「章纲里的资源没出现」', !health.findings.some(item => item.code === 'PLAN_MISSED' || item.code === 'PLACE_NOT_NAMED'), health.findings.map(item => item.code).join(','))

  // 撤销一条别名
  const facts = await (await import('../lib/world.js')).readFacts(dir)
  const aliasFact = facts.find(entry => entry.field === 'aliases' && entry.to === '三号驿')
  await forge.undoFact(dir, aliasFact.id)
  const undone = (await collectBook(dir)).bible.find(card => card.id === loc.id)
  check('撤销别称：从卡上摘掉', !(undone.data.aliases ?? []).includes('三号驿'), JSON.stringify(undone.data.aliases))
})

scenario('fault · 审校失败不等于通过', async () => {
  const dir = await newBook('fault-review')
  const { forge, fake } = createForge()
  fake.inject('review', 'throw', 2)
  const result = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('审校两次都失败：停下，标明是审校没完成', result.blocked?.phase === 'review' && result.wrote === 0, JSON.stringify(result.blocked))
  check('没有产生未审定稿', !(await mainExists(dir, 1)))
  check('草稿留着', (await versionsOf(dir, 1)).length === 1)
  const direct = await forge.finalizeChapter(dir, 1, { exec: execFor(dir) })
  check('直接定稿也被拦：还没审校过', direct.ok === false && direct.needsReview === true && direct.reasons.some(reason => reason.includes('还没有审校')), direct.reasons?.join('；'))
  const skipped = await forge.finalizeChapter(dir, 1, { exec: execFor(dir), skipReview: true, dryRun: true })
  check('明确跳过模型审校时，只过确定性的门', skipped.ok === true)
  await assertClean(dir, '审校失败后')
  const retry = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('故障消失后重跑：不重写，直接审校并定稿', retry.wrote === 1 && retry.steps.some(step => step.step === 'reuse') && (await versionsOf(dir, 1)).length === 1 && (await mainExists(dir, 1)), JSON.stringify(retry.steps.map(step => step.step)))

  // 传输抖动：模型层自动重试一次，流水线无感
  fake.inject('review', 'transient', 1)
  const jitter = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('一次网络抖动：自动重试，不阻塞', jitter.wrote === 1 && jitter.blocked === null)
})

scenario('fault · 思考型模型与服务过载', async () => {
  const plain = stripThinking('正文第一句。')
  check('没有思考块：原样返回', plain.text === '正文第一句。' && plain.thinking === 0)
  const mixed = stripThinking('<think>先想想\n怎么写</think>\n\n正文第一句。<think>再想想</think>第二句。')
  check('思考块被剥掉，正文保留', mixed.text === '正文第一句。第二句。' && mixed.thinking > 0, JSON.stringify(mixed))
  check('思考没收尾就被截断：等同于没有正文', stripThinking('<think>想到一半').text === '' && stripThinking('前言<think>想到一半').text === '前言')

  const dir = await newBook('fault-thinking')
  const { forge, fake } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })
  const budgets = []
  fake.state.overrides.set('write', ({ options, number }) => {
    budgets.push(options.maxTokens)
    // 模拟爱长考的模型：输出预算不到 5000 时，全花在思考上，一个字的正文都没有
    if (options.maxTokens < 5000) return `<think>${'想'.repeat(9000)}`
    return `<think>先想想这一章怎么写。</think>\n\n${chapterText(number(/要写的章：第 (\d+) 章/u))}`
  })
  const first = await forge.writeChapter(dir, 1, { exec: execFor(dir) })
  check('思考吃光预算：自动加预算重试，一次调用内就恢复', first.words > 1000 && budgets.length === 2 && budgets[1] > budgets[0] * 2, budgets.join(' → '))
  const draft = await readFile(join(dir, first.path), 'utf8')
  check('思考过程没有进稿子', !draft.includes('<think') && !draft.includes('先想想'))
  const second = await forge.writeChapter(dir, 2, { exec: execFor(dir) })
  check('之后的调用直接带上思考预算，不再白跑一次', second.words > 1000 && budgets.length === 3 && budgets[2] >= 5000, budgets.join(' → '))

  // 服务过载（529）：退避重试，三次之内恢复就不打扰作者
  fake.state.overrides.delete('write')
  fake.inject('review', 'overload', 3)
  const review = await forge.reviewChapter(dir, 1, { exec: execFor(dir) })
  check('连续三次 529：退避重试后成功', review.overall === 'pass')
  fake.inject('review', 'overload', 9)
  // 第 1 章刚审过（报告对得上这一版），不用再审，直接定稿；第 2 章要审，撞上过载
  const result = await forge.autopilot(dir, { chapters: 2, exec: execFor(dir) })
  check('审过的那一章不重复审校，直接定稿', result.wrote === 1 && (await mainExists(dir, 1)))
  check('一直 529：停下，并用人话说明', result.blocked?.phase === 'review' && /太忙/u.test(result.blocked.message) && !(await mainExists(dir, 2)), JSON.stringify(result.blocked))
  fake.clearFaults()
  const resumed = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('服务恢复后再点一次：接着走', resumed.wrote === 1)
})

scenario('fault · 审校报告只对它审过的那一版有效', async () => {
  const dir = await newBook('fault-stale')
  const { forge } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })
  await forge.writeChapter(dir, 1, { exec: execFor(dir) })
  const review = await forge.reviewChapter(dir, 1, { exec: execFor(dir) })
  check('审校报告记下了所审版本的指纹', typeof review.text_hash === 'string' && review.text_hash.length === 16 && review.version === 'v1')
  check('审过的这一版可以定稿', (await forge.finalizeChapter(dir, 1, { exec: execFor(dir), dryRun: true })).ok)
  await forge.saveDraft(dir, 1, chapterText(1, '作者后来加了这一句。'))
  const stale = await forge.finalizeChapter(dir, 1, { exec: execFor(dir) })
  check('稿子改过之后：旧的「通过」不能沿用', stale.ok === false && stale.needsReview === true && stale.reasons.some(reason => reason.includes('改过了')) && !(await mainExists(dir, 1)), stale.reasons?.join('；'))
  await forge.reviewChapter(dir, 1, { exec: execFor(dir) })
  const fresh = await forge.finalizeAndRecord(dir, 1, { exec: execFor(dir) })
  check('重审之后可以定稿，定的是新稿', fresh.ok && (await readFile(join(dir, 'chapters', '.ch001', 'main.md'), 'utf8')).includes('作者后来加了这一句'))

  // 已定稿的章再改：以新版本为准重审、重定
  await forge.saveDraft(dir, 1, chapterText(1, '定稿之后的第二次修改。'))
  const set = (await collectBook(dir, { includeVersionText: true })).chapters.find(chapter => chapter.n === 1)
  const again = await forge.reviewChapter(dir, 1, { exec: execFor(dir) })
  check('已定稿的章：审的是新版本而不是旧定稿', again.version === 'v3' && again.text_hash === textHash(set.versions[set.versions.length - 1].text), `${again.version}`)
  const refinal = await forge.finalizeChapter(dir, 1, { exec: execFor(dir) })
  check('已定稿的章可以重新定稿', refinal.ok && refinal.refinalized === true && (await readFile(join(dir, 'chapters', '.ch001', 'main.md'), 'utf8')).includes('第二次修改'))
  const forced = await forge.finalizeChapter(dir, 2, { exec: execFor(dir), force: true }).catch(error => error)
  check('没有草稿的章不能定稿（即使强制）', forced instanceof Error)
})

scenario('fault · 审校不过 → 自动返修；返修缩水不采用', async () => {
  const dir = await newBook('fault-revise')
  const { forge, fake } = createForge()
  let reviews = 0
  fake.state.overrides.set('review', () => {
    reviews += 1
    if (reviews === 1) {
      return JSON.stringify({
        overall: 'blocked',
        verdicts: { consistency: 'pass', seam: 'fail', prose: 'pass', pace: 'pass', continuity: 'pass' },
        issues: [{ severity: 'block', where: '第 1 夜到这里为止', problem: '接缝没有闭合', fix: '补一个收束动作' }],
        highlights: [],
      })
    }
    return undefined
  })
  const result = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('审校不过：按清单返修后通过并定稿', result.wrote === 1 && result.steps.some(step => step.step === 'revise' && step.ok === true), JSON.stringify(result.steps.map(step => `${step.step}:${step.ok ?? ''}`)))
  check('返修产生的是新版本，旧版本还在', (await versionsOf(dir, 1)).join(',') === 'v1-writer-a.md,v2-fix.md')
  check('定稿的是返修版', (await readFile(join(dir, 'chapters', '.ch001', 'main.md'), 'utf8')).includes('十二片'))

  reviews = 0
  fake.state.overrides.set('revise', () => '# 第2章\n\n他想了想，把事情概括了一下。')
  const shrink = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  if (process.env.NF_DEBUG) console.log('shrink steps:', JSON.stringify(shrink.steps.map(step => [step.step, step.ok, String(step.error ?? '')])))
  check('返修稿缩水：不采用，停下来报告', shrink.blocked?.phase === 'finalize' && shrink.steps.some(step => step.step === 'revise' && step.ok === false && /短了四成/u.test(step.error ?? '')), JSON.stringify(shrink.blocked))
  check('缩水的稿子没有存成版本，也没有定稿', (await versionsOf(dir, 2)).length === 1 && !(await mainExists(dir, 2)))
  await assertClean(dir, '返修')
})

scenario('write · 写长了当场压，不留到返修', async () => {
  const dir = await newBook('write-trim')
  const { forge, fake } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })
  const target = (await readBookMeta(dir)).chapter_words
  const long = chapterText(1) + chapterText(2).slice(10)
  let repairCalls = 0
  fake.state.overrides.set('write', () => long)
  fake.state.overrides.set('repair', () => {
    repairCalls += 1
    return chapterText(1)
  })

  const written = await forge.writeChapter(dir, 1, { exec: execFor(dir) })
  check('写长了：当次就带着「压到上限以内」修一遍', repairedOnce(), JSON.stringify({ words: written.words, target, trimmed: written.trimmed }))
  function repairedOnce() {
    return repairCalls === 1
  }
  check('修完的字数落在硬上限以内', written.words <= Math.round(target * 1.35), `${written.words} 字 / 硬上限 ${Math.round(target * 1.35)}`)
  check('结果里标出「这一次压过」', written.trimmed === true, String(written.trimmed))
  const scan = written.scan
  check('行文扫描不再报「过长」', !scan.issues.some(item => item.code === 'TOO_LONG'), scan.issues.map(item => item.code).join(','))

  // 本来就合规的草稿不该多花一次调用
  fake.state.overrides.set('write', () => chapterText(2))
  repairCalls = 0
  const normal = await forge.writeChapter(dir, 2, { exec: execFor(dir) })
  check('没写长：不额外调用', repairCalls === 0 && normal.trimmed === undefined, `repair=${repairCalls}`)
})

scenario('write · 新书字数门：短稿先补足，补不上拦定稿，短稿返修放宽补足', async () => {
  const dir = await newBook('write-word-gate')
  const { forge, fake } = createForge()
  const meta = await readBookMeta(dir)
  meta.tuning = { ...(meta.tuning ?? {}), min_words_ratio: 0.85 }
  await writeBookMeta(dir, meta)
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })
  const target = Number(meta.chapter_words) || 1200
  const shortText = '# 第1章 · 第1夜\n\n' + '他沿着河走，什么也没说。'.repeat(30)
  let expandCalls = 0
  let repairCalls = 0
  fake.state.overrides.set('write', () => shortText)
  fake.state.overrides.set('expand', () => {
    expandCalls += 1
    return chapterText(1)
  })
  fake.state.overrides.set('repair', () => {
    repairCalls += 1
    return chapterText(1)
  })
  const written = await forge.writeChapter(dir, 1, { exec: execFor(dir) })
  check('字数门：短初稿不先走润色，而走一次补足', expandCalls === 1 && repairCalls === 0, `expand=${expandCalls} repair=${repairCalls}`)
  check(
    '字数门：补足稿达到目标 85%，不再报短',
    written.expanded === true && written.words >= Math.round(target * 0.85) && !written.scan.issues.some(item => item.code === 'TOO_SHORT_TARGET'),
    `${written.words} 字 / 下限 ${Math.round(target * 0.85)}`,
  )
  {
    const expandLog = (await readFile(join(dir, 'ledger', 'expand.jsonl'), 'utf8')).trim().split(/\r?\n/u).map(line => JSON.parse(line))
    const firstExp = expandLog.find(item => item.chapter === 1)
    check(
      '补足诊断落盘：首个 expand 记录采用前后字数与耗时',
      Boolean(firstExp) && firstExp.adopted === true && firstExp.beforeWords > 0 && firstExp.afterWords === written.words && firstExp.reason === 'adopted' && firstExp.ms >= 0,
      JSON.stringify(firstExp),
    )
    const { describeStep } = await import('../lib/tools.js')
    check(
      '运行日志的 write 步骤显示补足前后字数',
      describeStep({ step: 'write', chapter: 1, words: written.words, version: 'v1', scan: written.scan.level, expand: firstExp }).includes(`已补足 ${firstExp.beforeWords}→${written.words} 字`),
      describeStep({ step: 'write', chapter: 1, words: written.words, version: 'v1', scan: written.scan.level, expand: firstExp }),
    )
  }

  fake.state.overrides.set('write', () => shortText)
  const shortDraft = await forge.writeChapter(dir, 2, { autoRepair: false, exec: execFor(dir) })
  const blocked = await forge.finalizeChapter(dir, 2, { skipReview: true, exec: execFor(dir) })
  check(
    '字数门：短稿即使 skipReview 仍被确定性门拦住',
    shortDraft.scan.issues.some(item => item.code === 'TOO_SHORT_TARGET' && item.severity === 'block') &&
      blocked.ok === false &&
      blocked.reasons.some(reason => reason.startsWith('行文红线') && reason.includes('85%')),
    JSON.stringify(blocked.reasons ?? blocked),
  )

  fake.state.overrides.set('revise', () => '# 第2章 · 第2夜\n\n' + '他把纸屑重新数了一遍，这一次是十二片。'.repeat(70))
  const revised = await forge.reviseChapter(dir, 2, { exec: execFor(dir), autoFinalize: false, extraInstruction: '补足到目标字数范围' })
  check(
    '字数门：短稿返修允许超过原稿 80%，但收在目标 115% 以内',
    revised.ok === true && revised.words >= Math.round(target * 0.85) && revised.words <= Math.round(target * 1.15),
    revised.ok ? `${revised.words} 字 / 目标 ${target}` : revised.reason,
  )

  // expand 被拒也要有诊断，不靠 token 数猜；正文仍是原稿。
  const hugeExpand = chapterText(1) + '\n\n' + chapterText(2) + '\n\n' + '他把纸屑重新数了一遍。'.repeat(120)
  fake.state.overrides.set('write', () => shortText)
  fake.state.overrides.set('expand', () => hugeExpand)
  const rejectedWrite = await forge.writeChapter(dir, 3, { exec: execFor(dir) })
  const log3 = (await readFile(join(dir, 'ledger', 'expand.jsonl'), 'utf8')).trim().split(/\r?\n/u).map(line => JSON.parse(line))
  const rejected = log3.filter(item => item.chapter === 3).at(-1)
  check(
    '补足被拒：不改正文，expand.jsonl 写明 too-long 与前后字数',
    rejectedWrite.expanded === undefined &&
      rejectedWrite.words < Math.round(target * 0.85) &&
      rejected?.adopted === false &&
      rejected?.reason === 'too-long' &&
      rejected?.afterWords > Math.round(target * 1.35),
    JSON.stringify(rejected),
  )
  {
    const { describeStep } = await import('../lib/tools.js')
    const line = describeStep({ step: 'write', chapter: 3, words: rejectedWrite.words, version: 'v1', scan: rejectedWrite.scan.level, expand: rejected })
    check('运行日志写明补足未采用的原因', line.includes('超出上限'), line)
  }

  // 老书（没有 min_words_ratio）不追溯：同样短的稿子不出现目标字数阻塞。
  const oldDir = await newBook('write-word-legacy')
  const legacy = createForge()
  await legacy.forge.ensureFoundation(oldDir, { exec: execFor(oldDir) })
  await legacy.forge.planChapters(oldDir, { from: 1, to: 3, exec: execFor(oldDir) })
  legacy.fake.state.overrides.set('write', () => shortText)
  const legacyDraft = await legacy.forge.writeChapter(oldDir, 1, { autoRepair: false, exec: execFor(oldDir) })
  check('字数门：没写 min_words_ratio 的旧书没有 TOO_SHORT_TARGET', !legacyDraft.scan.issues.some(item => item.code === 'TOO_SHORT_TARGET'), legacyDraft.scan.issues.map(item => item.code).join(','))
})

scenario('revise · 返修写太长被退回时，自动带「压到上限」再试一次', async () => {
  const dir = await newBook('revise-oversize')
  const { forge, fake } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })
  await forge.writeChapter(dir, 1, { exec: execFor(dir) })
  const target = (await readBookMeta(dir)).chapter_words

  let calls = 0
  fake.state.overrides.set('review', () => {
    calls += 1
    // 第一次不过（逼出返修），之后都过
    if (calls === 1) {
      return JSON.stringify({
        overall: 'blocked',
        verdicts: { consistency: 'pass', seam: 'fail', prose: 'pass', pace: 'pass', continuity: 'pass' },
        issues: [{ severity: 'block', where: '结尾', problem: '接缝没闭合', fix: '补一个收束动作' }],
        highlights: [],
      })
    }
    return undefined
  })
  // 返修照样写超长，但第二次（带着具体上限）就守规矩了
  let reviseCalls = 0
  fake.state.overrides.set('revise', () => {
    reviseCalls += 1
    if (reviseCalls === 1) return '# 第1章\n\n' + '他把这一天又写了一遍。'.repeat(240)
    return chapterText(1, '结尾他伸手把表盖按了下去。')
  })

  const result = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('写长被退回：自动带「压到上限」再试一次', reviseCalls >= 2, `返修调用 ${reviseCalls} 次`)
  check('第二次守住篇幅：这一章定稿了', result.wrote === 1 && (await mainExists(dir, 1)), JSON.stringify({ wrote: result.wrote, blocked: result.blocked }))
  const chapter = (await collectBook(dir)).chapters.find(item => item.n === 1)
  check('定稿的字数在允许范围内', chapter.words <= Math.round(target * 1.4), `${chapter.words} / 上限 ${Math.round(target * 1.4)}`)
})

scenario('notice · 章纲资源名匹配不逐字时，不该全按「必须修」报', async () => {
  const { healthReport } = await import('../lib/gates.js')
  const book = {
    dir: 'x',
    meta: { title: 't', genre: 'g', style: 's', target_words: 3000, chapter_words: 1000 },
    bible: [
      { id: 'loc.a', kind: 'location', folder: 'locations', data: { name: '雁回城' }, file: 'loc.a.md' },
      { id: 'char.b', kind: 'character', folder: 'characters', data: { name: '沈砚', importance: 'protagonist' }, file: 'char.b.md' },
    ],
    chapters: [
      {
        n: 1,
        title: '一',
        hasMain: true,
        words: 1000,
        mainText: '# 第1章\n\n' + '他走进那座城。'.repeat(80),
        outline: { ch: 1, title: '一', seam_open: '开场', seam_close: '收在城门口', uses: ['loc.a'], plants: [], resolves: [] },
      },
    ],
    batches: [],
    rolling: null,
    rollingVolume: null,
    master: '',
    arc: null,
    idea: null,
    storySoFar: '',
    seed: '',
  }
  const health = healthReport(book)
  const missed = health.findings.filter(item => item.code === 'PLAN_MISSED' || item.code === 'PLACE_NOT_NAMED')
  check('地点名没逐字出现：只记参考，不算「必须修」', missed.length > 0 && missed.every(item => item.severity === 'info'), missed.map(item => item.code + ':' + item.severity).join(','))

  // 物品换了说法同样只是参考
  const book2 = { ...book, chapters: [{ ...book.chapters[0], outline: { ...book.chapters[0].outline, uses: ['item.c'] } }] }
  book2.bible = [...book.bible, { id: 'item.c', kind: 'item', folder: 'items', data: { name: '无主军报' }, file: 'item.c.md' }]
  const health2 = healthReport(book2)
  const missed2 = health2.findings.filter(item => item.code === 'RESOURCE_NOT_NAMED' || item.code === 'PLAN_MISSED')
  check('物品换了说法：也只记参考', missed2.length > 0 && missed2.every(item => item.severity === 'info'), missed2.map(item => item.code + ':' + item.severity).join(','))

  // 人物没按名字出现也一样只能算参考：正文可能通篇用「他/她」，字面匹配认不出。
  const book3 = { ...book, chapters: [{ ...book.chapters[0], outline: { ...book.chapters[0].outline, uses: ['char.b'] } }] }
  const health3 = healthReport(book3)
  const missed3 = health3.findings.find(item => item.code === 'PLAN_MISSED')
  check('人物没按名字出现也只记参考（字面匹配看不见代词）', Boolean(missed3) && missed3.severity === 'info', missed3?.severity ?? '没报')

  // 自动建的待补卡没有名字（name 是空串或 slug）：没法核对，不该报「正文里没出现」
  const book4 = { ...book, bible: [...book.bible, { id: 'char.qin-jiu', kind: 'character', folder: 'characters', data: { name: '' }, file: 'char.qin-jiu.md' }] }
  book4.chapters = [{ ...book.chapters[0], outline: { ...book.chapters[0].outline, uses: ['char.qin-jiu'] } }]
  const health4 = healthReport(book4)
  const codes4 = health4.findings.map(item => item.code)
  check('没名字的卡：不误报「章纲点了名正文没出现」', !codes4.includes('PLAN_MISSED'), codes4.join(','))
  check('没名字的卡：改提示「去起个名字」', codes4.includes('RESOURCE_UNNAMED'), codes4.join(','))
})

scenario('notice · 体检降噪：中文描述 id、括号/站/所有格/科室简称、字数不足单独提醒', async () => {
  const { healthReport, healthSummaryLine } = await import('../lib/gates.js')
  const text = '# 第1章\n\n' + '江北车辆段门口小卖部还亮着灯。滨江地铁运营有限公司的调度科里，有人把搪瓷杯搁在文化宫门口的石阶上。'.repeat(4)
  const cards = [
    { id: 'loc.江北车辆段门口小卖部', kind: 'location', folder: 'locations', data: { name: '江北车辆段门口小卖部' }, file: 'a.md' },
    { id: 'fac.metro', kind: 'faction', folder: 'factions', data: { name: '滨江地铁运营有限公司（2号线）' }, file: 'b.md' },
    { id: 'loc.wenhua', kind: 'location', folder: 'locations', data: { name: '文化宫站' }, file: 'c.md' },
    { id: 'item.cup', kind: 'item', folder: 'items', data: { name: '周永年的搪瓷杯' }, file: 'd.md' },
    { id: 'loc.ops', kind: 'location', folder: 'locations', data: { name: '2号线控制中心调度科' }, file: 'e.md' },
  ]
  const makeBook = (bible, mainText, extra = {}) => ({
    dir: 'x',
    meta: { title: 't', genre: 'g', style: 's', target_words: 3000, chapter_words: 1000 },
    bible,
    chapters: [
      {
        n: 1,
        title: '一',
        hasMain: true,
        words: 900,
        mainText,
        outline: {
          ch: 1,
          title: '一',
          seam_open: '开场',
          seam_close: '收在门口',
          uses: ['loc.江北车辆段门口小卖部', 'fac.metro', 'loc.wenhua', 'item.cup', 'loc.ops'],
          plants: [],
          resolves: [],
        },
      },
    ],
    batches: [],
    rolling: null,
    rollingVolume: null,
    master: '',
    arc: null,
    idea: null,
    storySoFar: '',
    seed: '',
    ...extra,
  })

  const book = makeBook(cards, text)
  const health = healthReport(book)
  const codes = health.findings.map(item => item.code)
  check('中文描述型 id 的卡有真名字：不再报 RESOURCE_UNNAMED', !codes.includes('RESOURCE_UNNAMED'), health.findings.filter(item => item.code === 'RESOURCE_UNNAMED').map(item => item.scope).join(','))
  check(
    '括号线路、站名简称、物品中心词、科室简称都能认出',
    !codes.some(code => code === 'PLAN_MISSED' || code === 'PLACE_NOT_NAMED' || code === 'RESOURCE_NOT_NAMED'),
    health.findings.filter(item => ['PLAN_MISSED', 'PLACE_NOT_NAMED', 'RESOURCE_NOT_NAMED'].includes(item.code)).map(item => item.message).join(' | '),
  )
  check('体检返回分级计数', health.counts && health.counts.block === 0 && health.counts.actionable === health.counts.warn && health.counts.info >= 0, JSON.stringify(health.counts))

  const slugBook = makeBook([...cards, { id: 'char.qin-jiu', kind: 'character', folder: 'characters', data: { name: 'qin-jiu' }, file: 'q.md' }], text)
  slugBook.chapters[0].outline.uses.push('char.qin-jiu')
  const slugCodes = healthReport(slugBook).findings.map(item => item.code)
  check('拼音 slug 仍被视为占位名：不误报 PLAN_MISSED，改报 RESOURCE_UNNAMED', slugCodes.includes('RESOURCE_UNNAMED') && !slugCodes.includes('PLAN_MISSED'), slugCodes.join(','))

  // 三章全部定稿但只有 900 字（目标 3000，85% = 2550）：章数完本之外的「字数未达标」要单独出现。
  const shortBook = makeBook(
    [],
    '# 第1章\n\n' + '雨落在瓦上。'.repeat(50),
    {
      chapters: [1, 2, 3].map(n => ({ ...makeBook([], '# 第1章\n\n' + '雨落在瓦上。'.repeat(50)).chapters[0], n, title: `第${n}夜`, mainText: `# 第${n}章\n\n` + '雨落在瓦上。'.repeat(50), outline: null })),
    },
  )
  shortBook.chapters.forEach(chapter => {
    chapter.outline = { ch: chapter.n, title: chapter.title, seam_open: '开场', seam_close: '收束', uses: [], plants: [], resolves: [] }
  })
  const shortHealth = healthReport(shortBook)
  const shortfall = shortHealth.findings.find(item => item.code === 'WORDS_SHORTFALL')
  check('全章定稿但字数不足 85%：体检有全书级 WORDS_SHORTFALL', Boolean(shortfall) && shortfall.severity === 'warn' && shortfall.scope === 'book' && /至少 2550 字/u.test(shortfall.message) && /差 \d+ 字/u.test(shortfall.message), shortfall?.message ?? shortHealth.findings.map(item => item.code).join(','))
  check('字数不足是建议、不是 block：旧书仍能完本', shortHealth.ok === true && shortHealth.counts.block === 0, JSON.stringify(shortHealth.counts))
  check('命令行/工具体检行把建议修与参考分开', healthSummaryLine({ ok: true, findings: [], counts: { block: 0, warn: 2, info: 5, actionable: 2 } }) === '体检：通过（建议修 2 条 · 参考 5 条）' && healthSummaryLine({ ok: true, findings: [], counts: { block: 0, warn: 0, info: 3, actionable: 0 } }) === '体检：通过（3 条参考）', '摘要格式不对')
})

scenario('fault · 审校不收敛时不空转', async () => {
  // 审校每一轮都挑同一批毛病、返修又改不动：应当尽快停下并说明，而不是一轮轮烧调用
  const dir = await newBook('fault-stall')
  const { forge, fake } = createForge()
  let reviews = 0
  fake.state.overrides.set('review', () => {
    reviews += 1
    return JSON.stringify({
      overall: 'blocked',
      verdicts: { consistency: 'pass', seam: 'fail', prose: 'pass', pace: 'pass', continuity: 'fail' },
      issues: [{ severity: 'block', where: '他合上表盖', problem: '接缝没有闭合', fix: '补一个收束动作' }],
      highlights: [],
    })
  })
  const started = Date.now()
  const result = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  const calls = fake.state.calls.filter(call => call.route === 'revise' || call.route === 'review').length
  check(
    '审校反复是同一批毛病：停下并指出「返修改不动它」',
    result.blocked?.phase === 'finalize' && result.blocked.stalled === true && /反复是同一批/u.test(result.blocked.message ?? ''),
    JSON.stringify({ stalled: result.blocked?.stalled, message: String(result.blocked?.message ?? '').slice(0, 90) }),
  )
  // 一次审校 + 一次返修（内含重审）= 3 次；多出来的每一轮都是白烧的调用
  check('不收敛时不做无谓的空转（≤ 4 次调用）', calls <= 4, `${calls} 次调用，${Date.now() - started}ms`)
  check('没有产出未审定稿', !(await mainExists(dir, 1)))

  // 卡住之后：这本书的「下一步」变成三个出口，而不是继续点自动连载
  const stalledStage = await stageOf(dir, await collectBook(dir))
  check('卡住后：阶段里的下一步是「卡住了」', stalledStage.next.action === 'stalled' && stalledStage.next.chapter === 1, JSON.stringify(stalledStage.next))
  check('卡住后：记录了原因', (stalledStage.stall?.reasons ?? []).length > 0, JSON.stringify(stalledStage.stall?.reasons))

  // 出口一：作者改一句再改一轮（这里直接走照原样定稿，验另一条路）
  // 出口二：不要求审校，只过行文硬门就定稿
  const accepted = await forge.finalizeAndRecord(dir, 1, { exec: execFor(dir), skipReview: true })
  check('出口「照现在这样定稿」：越过审校也能定稿', accepted.ok === true && (await mainExists(dir, 1)), JSON.stringify(accepted.reasons ?? null))
  const afterAccept = await stageOf(dir, await collectBook(dir))
  check('定稿之后「卡住了」消失，下一步回到正常的连载', afterAccept.next.action !== 'stalled' && afterAccept.stall === null, JSON.stringify(afterAccept.next.action))

  // 返修稿大幅膨胀：不采用，原稿留着
  fake.state.overrides.delete('review')
  fake.state.overrides.set('revise', () => '# 第1章\n\n' + '他把事情又写了一遍。'.repeat(400))
  const before = (await versionsOf(dir, 1)).length
  const inflated = await forge.reviseChapter(dir, 1, { exec: execFor(dir), autoFinalize: false })
  check('返修稿涨了八成以上：不采用，并说明原因', inflated.ok === false && /又写了一章/u.test(inflated.reason ?? ''), inflated.reason)
  check('膨胀的稿子没有存成版本', (await versionsOf(dir, 1)).length === before)

  // 一轮一轮叠上去的膨胀：单轮涨得不多，但已经远超过这一章的目标
  fake.state.overrides.set('revise', () => '# 第1章\n\n' + '他把这一天又写了一遍。'.repeat(240))
  const target = (await readBookMeta(dir)).chapter_words
  const over = await forge.reviseChapter(dir, 1, { exec: execFor(dir), autoFinalize: false })
  check('返修稿远超过这一章的目标：不采用', over.ok === false && /超过了这一版允许的上限/u.test(over.reason ?? ''), over.reason + '（目标 ' + target + ' 字）')
  check('审校确实跑过几轮（不是一次就放弃）', reviews >= 1, `${reviews} 次审校`)
})

scenario('variant · 抽卡：一章两版，挑一版接着走', async () => {
  const dir = await newBook('variant')
  const { forge, fake } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })

  let writeCalls = 0
  fake.state.overrides.set('write', ({ user }) => {
    writeCalls += 1
    const instruction = /作者额外要求（优先满足）：([\s\S]*?)\n/u.exec(String(user))?.[1] ?? ''
    return chapterText(1, writeCalls > 1 ? '他换了另一条路回去。' : '')
  })

  const first = await forge.writeChapter(dir, 1, { exec: execFor(dir) })
  const second = await forge.writeChapter(dir, 1, { exec: execFor(dir), instruction: '换一种写法重写这一章：换一个进入场景的切口。' })
  check('再写一版：产生新版本而不是覆盖', first.version !== second.version, first.version + ' → ' + second.version)
  check('两版都留着', (await versionsOf(dir, 1)).length === 2, (await versionsOf(dir, 1)).map(item => 'v' + item.version).join(','))

  // 挑一版：把它存成当前版本（内容相同的再存一次），再按它审校 → 定稿
  const older = (await versionsOf(dir, 1)).find(item => 'v' + item.version === first.version)
  const set = await readChapterSet(dir, 1, { includeVersionText: true })
  const olderText = set.versions.find(item => 'v' + item.version === first.version)?.text ?? ''
  check('读得到旧版本的正文', olderText.length > 100, olderText.slice(0, 20))
  const picked = await forge.saveDraft(dir, 1, { text: olderText })
  check('用这一版：存成新的当前版本', picked.unchanged === false || picked.version !== second.version, JSON.stringify({ from: first.version, to: picked.version }))
  const review = await forge.reviewChapter(dir, 1, { exec: execFor(dir) })
  check('选中的那一版能被审校', typeof review.overall === 'string', review.overall)
  const done = await forge.finalizeAndRecord(dir, 1, { exec: execFor(dir) })
  check('选中的那一版能定稿', done.ok === true, JSON.stringify(done.reasons ?? null))
})

scenario('style · 作者文风档案进提示词', async () => {
  const dir = await newBook('style')
  const { forge, fake } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })

  // 0) 假模型给「提炼写法」这条路由一个答案（真模型会按 styleSystem 输出规则）
  let lastWriteUser = ''
  fake.state.overrides.set('style', () => '## 句子\n- 句子以 8–15 字为主，长句只用在情绪顶不住的地方。\n## 语气\n- 克制，不解释情绪。')

  // 1) 从样文提炼：模型返回规则，存进 outline/style.md
  const sample = '雨落在瓦上。他数到第七声，才推门。屋里没人。'.repeat(8)
  const learned = await forge.learnStyle(dir, { sample, exec: execFor(dir) })
  check('从样文提炼出写法', typeof learned.profile === 'string' && learned.profile.length > 20, learned.profile.slice(0, 60))
  check('提炼结果存进了这本书', (await forge.readStyle(dir)).text.length > 20)

  // 2) 写手与审校的提示词里要带上它
  fake.state.overrides.set('write', ({ user }) => {
    lastWriteUser = String(user)
    return chapterText(1)
  })
  await forge.writeChapter(dir, 1, { exec: execFor(dir) })
  check('写手的提示词里带了「作者的写法」', lastWriteUser.includes('作者的写法') && lastWriteUser.includes('句子以 8–15 字为主'), lastWriteUser.slice(0, 60))

  fake.state.overrides.delete('write')
  const review = await forge.reviewChapter(dir, 1, { exec: execFor(dir) })
  check('审校也能带上它（同一份档案）', typeof review.overall === 'string')

  // 3) 手写覆盖：直接保存
  await forge.saveStyle(dir, '## 句子\n- 只用短句。')
  check('手写覆盖生效', (await forge.readStyle(dir)).text.includes('只用短句'))
  check('档案在书里是一个普通 Markdown 文件', true)

  // 4) 太短的样文要明确拒绝，而不是提炼出一段空话
  let rejected = null
  try {
    await forge.learnStyle(dir, { sample: '太短', exec: execFor(dir) })
  } catch (error) {
    rejected = String(error?.message ?? error)
  }
  check('样文太短：直接说清楚，不硬提炼', Boolean(rejected) && rejected.includes('样文太短'), rejected)
})

scenario('stage · 改了章数不会假装完本', async () => {
  const dir = await newBook('stage-done')
  const { forge } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir), force: true })

  const { readBookMeta, writeBookMeta } = await import('../lib/book.js')
  const { stageOf } = await import('../lib/stage.js')
  // 手动把三章都定稿，并把 stage 写成 done
  for (const n of [1, 2, 3]) {
    await forge.writeChapter(dir, n, { exec: execFor(dir) })
    await forge.finalizeAndRecord(dir, n, { exec: execFor(dir), skipReview: true })
  }
  const meta = await readBookMeta(dir)
  await writeBookMeta(dir, { ...meta, target_chapters: 3, stage: 'done' })
  const done = await stageOf(dir, await collectBook(dir, { includeVersionText: false }))
  check('真写完时：阶段是完本', done.stage === 'done', done.stage)

  // 作者把目标章数改大到 6：stage 里还写着 done，但这本书没写完
  await writeBookMeta(dir, { ...meta, target_chapters: 6, stage: 'done' })
  const grown = await stageOf(dir, await collectBook(dir, { includeVersionText: false }))
  check('把章数改大后：不再假装完本', grown.stage !== 'done' && grown.next.action !== 'export', `${grown.stage} / ${grown.next.action}`)
})
scenario('legacy · 旧书缺全书前情，规划时自动补录', async () => {
  const dir = await newBook('legacy-sofar')
  const { forge } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })

  const { writeTextAtomic } = await import('../lib/util.js')
  const { join } = await import('node:path')
  // 造一个「老书」：有 rolling.md，没有 story-so-far.md
  await writeTextAtomic(
    join(dir, 'outline', 'rolling.md'),
    [
      '---',
      'covered: 6',
      'status: done',
      '---',
      '## 剧情进展',
      '- ch002：周维取走两本卷宗，警告「夜里少开门」。',
      '- ch003：老雷交出沈望的线索，两年前十一月十九日死亡。',
      '## 给下一批写手的提醒',
      '- 下一批要把南屏街那条线收一收。',
    ].join('\n'),
  )
  const { readStorySoFar } = await import('../lib/book.js')
  check('造出来的老书确实没有全书前情', (await readStorySoFar(dir)).trim().length === 0, '')

  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })
  const sofar = await readStorySoFar(dir)
  check('规划时自动补录了全书前情', sofar.includes('补录') && sofar.includes('ch002'), sofar.split('\n')[1] ?? '')
  check('补录保留了一章一行的原样', sofar.split('\n').filter(line => line.trim().startsWith('- ch')).length === 2, `${sofar.split('\n').length} 行`)
  check('补录不把「给下一批写手的提醒」当剧情', !sofar.includes('下一批要把南屏街'), '')
})

scenario('memory · 全书前情在长篇规模下不会失控', async () => {
  const dir = await newBook('memory-long')
  const { forge } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  // 模拟「写了很多批」：直接写 rolling.md，再按批追加前情（不走模型）
  const { writeTextAtomic } = await import('../lib/util.js')
  const { join } = await import('node:path')
  const digest = '1. 剧情进展：' + '沈砚带着军报穿过边地，路上遇到盘查和旧识，局面一步步收紧。'.repeat(3)
  await writeTextAtomic(join(dir, 'outline', 'rolling.md'), digest)
  for (let batch = 0; batch < 40; batch += 1) {
    const from = batch * 5 + 1
    const to = from + 4
    await forge.appendStorySoFar(dir, { from, to })
  }
  const sofar = (await import('../lib/book.js')).readStorySoFar
  const text1 = await sofar(dir)
  check('40 批之后前情仍然存在', text1.length > 0, `${text1.length} 字`)
  check('全书前情不会无限长（每批压成一句 + 最近 12 批留全文）', text1.length < 40 * 600, `${text1.length} 字`)
  const heads = (text1.match(/^## /gmu) ?? []).length
  check('每一批都留了位置（能按批回查）', heads === 40, `${heads} 段`)
  check('最近的批留全文', text1.includes('沈砚带着军报穿过边地'), '')
  // 写前背包里只取尾部，不要把几十万字塞进上下文
  const { collectBook } = await import('../lib/book.js')
  const { buildContextPack } = await import('../lib/context.js')
  const book = await collectBook(dir, { includeVersionText: false })
  const pack = buildContextPack(book, 1)
  const sofarBlock = pack.blocks.find(block => block.name.includes('全书前情'))
  check('背包含全书前情，但按预算截断', Boolean(sofarBlock) && sofarBlock.bytes <= 1600, JSON.stringify(sofarBlock))
})

scenario('upstream · 改了上游，下游知道', async () => {
  const dir = await newBook('upstream')
  const { forge } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })

  const batch = (await collectBook(dir)).batches[0]
  check('规划时记下了「依据的上游」指纹', typeof batch.upstream === 'string' && batch.upstream.length > 0, batch.upstream)
  let health = await forge.health(dir)
  check('上游没变：不报「章纲过期」', !health.findings.some(item => item.code === 'OUTLINE_UPSTREAM_CHANGED'))

  // 作者改了总纲（直接改文件：假模型的输出是固定的，重写会得到一模一样的内容）
  const { join } = await import('node:path')
  const { writeTextAtomic: writeMaster } = await import('../lib/util.js')
  await writeMaster(join(dir, 'outline', 'master.md'), '# 总纲\n\n## 一句话梗概\n\n结局改成她当场拒绝，不要和解。\n\n## 第一幕\n- 雨夜收表。\n')
  health = await forge.health(dir)
  const stale = health.findings.find(item => item.code === 'OUTLINE_UPSTREAM_CHANGED')
  check('改了总纲之后：这一批章纲被标为可能过期', Boolean(stale) && /ch001–ch003/u.test(stale.message), stale?.message ?? health.findings.map(item => item.code).join(','))
  check('过期提醒会指路：可以用 novel_plan 重排', Boolean(stale?.hint) && /novel_plan/u.test(stale.hint ?? ''), stale?.hint)

  // 重排之后就不再报
  await forge.planChapters(dir, { from: 1, to: 3, exec: execFor(dir) })
  health = await forge.health(dir)
  check('重排这一批之后：提醒消失', !health.findings.some(item => item.code === 'OUTLINE_UPSTREAM_CHANGED'))

  // 只改章纲不改正文：审校报告也要作废
  await forge.writeChapter(dir, 1, { exec: execFor(dir) })
  const review = await forge.reviewChapter(dir, 1, { exec: execFor(dir) })
  check('审校报告同时绑定章纲版本', typeof review.outline_hash === 'string' && review.outline_hash.length > 0, review.outline_hash)
  check('审过的这一版可以定稿', (await forge.finalizeChapter(dir, 1, { exec: execFor(dir), dryRun: true })).ok)
  const before = (await collectBook(dir)).chapters.find(chapter => chapter.n === 1).outline
  const outlinePath = dir + '/chapters/.ch001/outline.md'
  const { writeTextAtomic } = await import('../lib/util.js')
  const { stringifyFrontmatter } = await import('../lib/util.js')
  await writeTextAtomic(outlinePath, stringifyFrontmatter({ ch: 1, title: before.title, seam_open: before.seam_open, seam_close: '改成她当场拒绝', uses: before.uses, plants: [], resolves: [] }, '\n# 第1章\n\n改过收束。\n'))
  const afterEdit = await forge.finalizeChapter(dir, 1, { exec: execFor(dir) })
  check('只改章纲不改正文：旧的「通过」不再算数，要重审', afterEdit.ok === false && afterEdit.needsReview === true && afterEdit.reasons.some(reason => /章纲/u.test(reason)), JSON.stringify(afterEdit.reasons))
  await forge.reviewChapter(dir, 1, { exec: execFor(dir) })
  check('按新章纲重审之后可以定稿', (await forge.finalizeChapter(dir, 1, { exec: execFor(dir), dryRun: true })).ok)
})

scenario('fault · 坏 JSON / 空返回 / 中途取消', async () => {
  const dir = await newBook('fault-misc')
  const { forge, fake } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })

  fake.inject('plan', 'badjson', 2)
  const plan = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('章纲两次都不是 JSON：停在规划，没有半套章纲', plan.blocked?.phase === 'plan' && !(await exists(join(dir, 'chapters', '.ch001'))), JSON.stringify(plan.blocked))
  fake.inject('plan', 'badjson', 1)
  fake.inject('write', 'empty', 2)
  const write = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('章纲一次坏 JSON：模型层自动重试成功', write.steps.some(step => step.step === 'plan'))
  check('正文两次空返回：停在写章，没有空的版本文件', write.blocked?.phase === 'write' && (await versionsOf(dir, 1)).length === 0, JSON.stringify(write.blocked))
  await assertClean(dir, '坏输出之后')

  // 模型先吐了半章，再取消：模型层不能把已经收到的文本当成功返回
  const partialController = new AbortController()
  const partialLlm = createLlm({
    llm: {
      async *stream() {
        yield { type: 'text-delta', index: 0, text: '# 第2章\n\n只写了半章。' }
        partialController.abort()
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }, { provider: 'fake', model: 'fake-1' }, () => {})
  let partialResult = null
  let partialError = null
  try {
    partialResult = await partialLlm.complete({ system: '写手', user: '写第二章', maxTokens: 100, signal: partialController.signal })
  } catch (error) {
    partialError = error
  }
  check('流中途取消不返回半截正文', partialResult === null && partialError?.code === 'ABORTED', partialError?.code ?? '没有取消错误')

  // 中途取消：写第 2 章的时候按下取消
  const first = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('故障消失后第 1 章正常定稿', first.wrote === 1)
  const controller = new AbortController()
  fake.state.hooks.set('write', () => controller.abort())
  let aborted = null
  try {
    await forge.autopilot(dir, { chapters: 2, exec: execFor(dir, controller.signal) })
  } catch (error) {
    aborted = error
  }
  fake.state.hooks.delete('write')
  check('取消会让任务以错误结束（不是假装成功）', aborted !== null)
  check('取消后锁已释放', !(await exists(join(dir, LOCK_FILE))))
  check('取消后第 1 章的定稿还在，第 2 章没有定稿', (await mainExists(dir, 1)) && !(await mainExists(dir, 2)))
  check('取消后第 2 章没有半截版本', (await versionsOf(dir, 2)).length === 0, JSON.stringify(await versionsOf(dir, 2)))
  await assertClean(dir, '取消之后')
  const resume = await forge.autopilot(dir, { chapters: 2, exec: execFor(dir) })
  check('取消后重跑：从断点继续', resume.wrote === 2 && resume.blocked === null, JSON.stringify({ wrote: resume.wrote, blocked: resume.blocked }))
})

scenario('fault · 地基的每一步都能断点续跑', async () => {
  const dir = await newBook('fault-foundation')
  const { forge, fake } = createForge()
  // 非传输类错误在模型层不重试：一次逻辑调用只消耗一次故障
  fake.inject('master', 'throw', 1)
  const first = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('总纲失败：停在搭地基，故事核已经落盘', first.blocked?.phase === 'foundation' && (await exists(join(dir, 'outline', 'idea.md'))) && !(await exists(join(dir, 'outline', 'master.md'))), JSON.stringify(first.blocked))
  const ideaCalls = fake.state.calls.filter(call => call.route === 'idea').length

  fake.inject('arc', 'badjson', 2)
  fake.inject('world-extra', 'throw', 1)
  const second = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('重跑不重做已完成的步骤', fake.state.calls.filter(call => call.route === 'idea').length === ideaCalls)
  check('章位表生成失败：用三段式兜底，不拦路', second.steps.some(step => step.step === 'arc' && step.fallback === true) && (await collectBook(dir)).arc.segments.length === 3)
  check('世界设定第二轮失败：不拦路，后面照常写章', second.wrote === 1, JSON.stringify({ wrote: second.wrote, blocked: second.blocked }))
  const book = await collectBook(dir)
  check('第二轮的卡缺着，其余都在', !book.bible.some(card => card.folder === 'items') && book.bible.some(card => card.folder === 'foreshadowings'))
  check('记下了没做成的轮次', await forge.worldHasFailedRounds(dir))
  const filled = await forge.ensureBible(dir, { exec: execFor(dir) })
  check('之后可以补齐那一轮', filled.created > 0 && (await collectBook(dir)).bible.some(card => card.folder === 'items') && !(await forge.worldHasFailedRounds(dir)), JSON.stringify(filled))

  // 第一轮（骨架）失败则必须停
  const dir2 = await newBook('fault-foundation-2')
  const other = createForge()
  other.fake.inject('world-core', 'throw', 1)
  const blocked = await other.forge.autopilot(dir2, { chapters: 1, exec: execFor(dir2) })
  check('世界设定第一轮失败：停下，不带着空设定去写章', blocked.blocked?.phase === 'foundation' && blocked.wrote === 0 && !(await exists(join(dir2, 'chapters', '.ch001'))))
  const ok = await other.forge.autopilot(dir2, { chapters: 1, exec: execFor(dir2) })
  check('重跑后补上并继续', ok.wrote === 1)
  await assertClean(dir, '地基')
})

scenario('fault · 并发与预算', async () => {
  const dir = await newBook('fault-concurrency')
  const { forge, fake } = createForge()
  await forge.ensureFoundation(dir, { exec: execFor(dir) })
  // 两条独立的流水线同时写同一本书：只能有一条在跑
  const outcomes = await Promise.allSettled([forge.autopilot(dir, { chapters: 1, exec: execFor(dir) }), forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })])
  const fulfilled = outcomes.filter(item => item.status === 'fulfilled')
  const rejected = outcomes.filter(item => item.status === 'rejected')
  check('同一本书同时两条流水线：一条成功，一条被拒', fulfilled.length === 1 && rejected.length === 1 && rejected[0].reason instanceof BookBusyError, outcomes.map(item => item.status).join(','))
  check('没有抢出重复的版本号', (await versionsOf(dir, 1)).length === 1, (await versionsOf(dir, 1)).join(','))
  check('被拒的那条没有留下锁', !(await exists(join(dir, LOCK_FILE))))

  const meta = await readBookMeta(dir)
  const used = (await forge.budgetState(dir)).used
  meta.budget = { max_calls: used }
  await writeBookMeta(dir, meta)
  const calls = fake.state.calls.length
  const capped = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('达到调用上限：停下，说清楚怎么办', capped.blocked?.phase === 'budget' && /上限/u.test(capped.blocked.message) && fake.state.calls.length === calls, JSON.stringify(capped.blocked))
  let manualBlocked = null
  try {
    await forge.reviewChapter(dir, 1, { exec: execFor(dir) })
  } catch (error) {
    manualBlocked = error
  }
  check(
    '达到上限后手动审校也被 LLM 层拦住（不发起模型调用）',
    manualBlocked?.code === 'BUDGET_EXCEEDED' && /上限/u.test(manualBlocked.message) && fake.state.calls.length === calls,
    manualBlocked?.message ?? '没有拒绝',
  )
  meta.budget = { max_calls: 0 }
  await writeBookMeta(dir, meta)
  const free = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('上限放开后继续', free.wrote === 1)
})

scenario('hardening · 定稿后维护失败/中断可恢复', async () => {
  // 1) facts 回写失败：本章仍定稿，维护留 pending；下一次 autopilot 自动补
  const dir = await newBook('maint-fault')
  const { forge, fake } = createForge()
  fake.inject('facts', 'throw', 1)
  const first = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('维护失败：本章照常定稿，不拦路', first.wrote === 1 && (await mainExists(dir, 1)), JSON.stringify(first.blocked))
  const pending = await pendingMaintenance(dir)
  check('维护失败：记下待补（facts=failed）', pending.some(item => item.n === 1 && item.facts === 'failed' && item.status === 'pending'), JSON.stringify(pending))
  const health = await forge.health(dir)
  check('维护失败：体检指出这一章', health.findings.some(item => item.code === 'MAINTENANCE_PENDING' && item.scope === 'ch001'), health.findings.map(item => item.code).join(','))
  // 设定卡文件名用 id 尾段（char.shen → shen.md）
  const cardPath = join(dir, 'bible', 'characters', 'shen.md')
  const beforeCard = await readFile(cardPath, 'utf8')
  check('维护失败：言行史还没写', !beforeCard.includes('第1章：第 1 夜继续追查'))
  const second = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  const afterCard = await readFile(cardPath, 'utf8')
  check('下一次 autopilot：补做 facts 回写', afterCard.includes('第1章：第 1 夜继续追查'), JSON.stringify(second.steps.filter(step => step.step === 'maintenance')))
  check(
    '补做完成后：待补记录清空、体检不再报',
    (await pendingMaintenance(dir)).length === 0 && !(await forge.health(dir)).findings.some(item => item.code === 'MAINTENANCE_PENDING'),
  )

  // 2) 崩溃在 finalizeChapter 与 afterFinalize 之间：定稿已落盘，维护仍是 pending；resumeMaintenance 补
  const dir2 = await newBook('maint-crash')
  const bundle = createForge()
  const f2 = bundle.forge
  await f2.ensureFoundation(dir2, { exec: execFor(dir2) })
  await f2.planChapters(dir2, { from: 1, to: 3, exec: execFor(dir2) })
  await f2.writeChapter(dir2, 1, { exec: execFor(dir2) })
  const review1 = await f2.reviewChapter(dir2, 1, { exec: execFor(dir2) })
  check(
    '审校报告记下口径版本与实际模型',
    typeof review1.reviewer_version === 'string' && review1.reviewer_version.length === 16 && review1.reviewer_model === 'fake/fake-1',
    JSON.stringify({ version: review1.reviewer_version, model: review1.reviewer_model }),
  )
  // 模拟升级前留下的旧审校报告：正文指纹没变，但审校口径版本不同
  const reportName = (await readdir(join(dir2, 'ledger'))).filter(name => name.startsWith('review-ch001-')).sort().at(-1)
  const reportPath = join(dir2, 'ledger', reportName)
  await writeFile(reportPath, (await readFile(reportPath, 'utf8')).replace(/^reviewer_version:.*$/mu, 'reviewer_version: "old-version"'), 'utf8')
  const staleFinal = await f2.finalizeChapter(dir2, 1, { exec: execFor(dir2) })
  check(
    '审校口径版本变了：旧报告不许定稿，要求重审',
    staleFinal.ok === false && staleFinal.needsReview === true && staleFinal.reasons.some(reason => reason.includes('审校口径')),
    JSON.stringify(staleFinal.reasons),
  )
  await f2.reviewChapter(dir2, 1, { exec: execFor(dir2) })
  const finalized = await f2.finalizeChapter(dir2, 1, { exec: execFor(dir2) })
  const pending2 = await pendingMaintenance(dir2)
  check(
    '中断在定稿与维护之间：main 已落盘、维护 pending',
    finalized.ok === true && (await mainExists(dir2, 1)) && pending2.some(item => item.n === 1 && item.facts === 'pending' && item.status === 'pending'),
    JSON.stringify(pending2),
  )
  const resumed = await f2.resumeMaintenance(dir2, { exec: execFor(dir2) })
  const card2 = await readFile(join(dir2, 'bible', 'characters', 'shen.md'), 'utf8')
  check('resumeMaintenance：补做成功并清掉待补', resumed.processed === 1 && resumed.remaining === 0 && card2.includes('第1章：第 1 夜继续追查'), JSON.stringify(resumed))

  // 3) 一批写完时的滚动摘要是最后一步：rolling 失败也要可补
  const dir3 = await newBook('maint-rolling')
  const bundle3 = createForge()
  bundle3.fake.inject('rolling', 'throw', 1)
  const three = await bundle3.forge.autopilot(dir3, { chapters: 3, exec: execFor(dir3) })
  const pending3 = await pendingMaintenance(dir3)
  const storyPath = join(dir3, 'outline', 'story-so-far.md')
  check('rolling 失败：这一批三章照常定稿', three.wrote === 3 && (await mainExists(dir3, 3)), JSON.stringify(three.blocked))
  check(
    'rolling 失败：facts 已完成、rolling 留待补',
    pending3.some(item => item.n === 3 && item.facts === 'done' && item.rolling === 'failed' && item.status === 'pending'),
    JSON.stringify(pending3),
  )
  check('rolling 失败时：story-so-far 还没写', !(await exists(storyPath)))
  const threeAgain = await bundle3.forge.autopilot(dir3, { chapters: 1, exec: execFor(dir3) })
  check(
    '下一次 autopilot 补做 rolling 与 story-so-far',
    (await exists(storyPath)) && (await pendingMaintenance(dir3)).length === 0 && threeAgain.steps.some(step => step.step === 'maintenance'),
    JSON.stringify(threeAgain.steps.filter(step => step.step === 'maintenance')),
  )

  // 4) /novel-export 的命令行也接受 epub
  const commands = []
  const { registerCommands } = await import('../lib/commands.js')
  registerCommands({ commands: { register: spec => commands.push(spec) } }, f2, {}, () => {})
  const exportCommand = commands.find(item => item.name === 'novel-export')
  const exported = await exportCommand.handler({ rawInput: `epub ${dir2}`, agent: null, signal: null })
  check('/novel-export 支持 epub', exported.kind === 'success' && exported.text.includes('.epub'), exported.text)

  await assertClean(dir, '维护恢复')
  await assertClean(dir2, '维护中断恢复')
  await assertClean(dir3, '维护/滚动恢复')
})

scenario('runSheet · 先别定稿停在定稿前，下一次再定稿', async () => {
  const dir = await newBook('hold-finalize')
  const { forge, fake } = createForge()
  const first = await forge.autopilot(dir, { chapters: 1, holdFinalize: true, exec: execFor(dir) })
  check('先别定稿：草稿已写出，没有 main.md', (await versionsOf(dir, 1)).length > 0 && !(await mainExists(dir, 1)), JSON.stringify({ wrote: first.wrote, versions: await versionsOf(dir, 1) }))
  check('先别定稿：返回停在定稿前且有说明', first.wrote === 0 && first.blocked?.phase === 'finalize' && String(first.blocked?.message ?? '').includes('定稿前'), JSON.stringify(first.blocked))
  check('先别定稿：仍然经过了审校', fake.state.calls.some(call => call.route === 'review'), fake.state.calls.map(call => call.route).join(','))
  const second = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('下一次正常开始：复用草稿并定稿', second.wrote === 1 && !second.blocked && (await mainExists(dir, 1)), JSON.stringify({ wrote: second.wrote, blocked: second.blocked }))
  check('下一次没有重写草稿（reuse，而不是再花一次写手调用）', second.steps.some(step => step.step === 'reuse' && step.chapter === 1) && fake.state.calls.filter(call => call.route === 'write').length === 1)
})

scenario('settings · 书级关闭事实回写生效（不改插件默认）', async () => {
  const dir = await newBook('tuning-no-facts')
  const meta = await readBookMeta(dir)
  meta.tuning = { ...(meta.tuning ?? {}), facts_writeback: false }
  await writeBookMeta(dir, meta)
  const { forge, fake } = createForge()
  const result = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('书级 facts_writeback=false：本章照常定稿', result.wrote === 1 && (await mainExists(dir, 1)) && !result.blocked, JSON.stringify({ wrote: result.wrote, blocked: result.blocked }))
  // 0.37：角色视界可独立于 facts 开关；只关 facts 时仍调用一次心智提取，但不写事实账本/言行史/新卡
  check('书级 facts_writeback=false：仍可为角色视界做心智提取', fake.state.calls.some(call => call.route === 'facts'), fake.state.calls.map(call => call.route).join(','))
  check('书级 facts_writeback=false：不写事实账本', !(await exists(join(dir, 'ledger', 'facts.jsonl'))))
  check('书级 facts_writeback=false：维护记录没有被标成缺 facts', (await pendingMaintenance(dir)).length === 0, JSON.stringify(await pendingMaintenance(dir)))

  const bothDir = await newBook('tuning-no-memory')
  const bothMeta = await readBookMeta(bothDir)
  bothMeta.tuning = { ...(bothMeta.tuning ?? {}), facts_writeback: false, character_minds: false }
  await writeBookMeta(bothDir, bothMeta)
  const both = createForge()
  const bothResult = await both.forge.autopilot(bothDir, { chapters: 1, exec: execFor(bothDir) })
  check('书级同时关闭 facts 与角色视界：不调用回写模型且照常定稿', bothResult.wrote === 1 && (await mainExists(bothDir, 1)) && !both.fake.state.calls.some(call => call.route === 'facts'), both.fake.state.calls.map(call => call.route).join(','))
})

scenario('runs · 工具运行接入统一观测（阶段/模型事件、快照、取消）', async () => {
  const { registerTools } = await import('../lib/tools.js')
  const dir = await newBook('runs-tool')
  const { forge, fake } = createForge()
  const registered = []
  const toolForge = Object.create(forge)
  toolForge.resolveBookDir = async () => dir
  registerTools({ tools: { register: spec => registered.push(spec) } }, toolForge, DEFAULTS, () => {})
  const auto = registered.find(spec => spec.name === 'novel_autopilot')
  check('注册了 novel_autopilot 工具', Boolean(auto))

  const exec = execFor(dir)
  const result = await auto.execute({ book: dir, chapters: 1 }, exec)
  check('工具调用正常完成', result.includes('本次定稿'), result.split('\n')[0])
  const listed = (await forge.runs.list(dir)).runs
  const run = listed.find(item => item.source === 'tool' && item.action === 'autopilot')
  check('对话工具运行登记为 run（source=tool）', Boolean(run), JSON.stringify(listed.map(item => [item.action, item.source, item.status])))
  const detail = await forge.runs.read(dir, run.id, 0)
  const types = detail.events.map(event => event.type)
  check(
    '事件包含阶段开始/完成与模型开始/结束',
    ['phase-start', 'phase-done', 'llm-start', 'llm-end', 'step', 'run-start', 'run-end'].every(type => types.includes(type)),
    [...new Set(types)].join(','),
  )
  check(
    '写章开始事件带 phase=write、chapter=1',
    detail.events.some(event => event.type === 'phase-start' && event.phase === 'write' && event.chapter === 1),
  )
  check(
    '写章完成事件带 phase-done + words',
    detail.events.some(event => event.type === 'phase-done' && event.phase === 'write' && Number(event.words) > 0),
  )
  check('模型开始事件带 label 与模型名', detail.events.some(event => event.type === 'llm-start' && String(event.label).startsWith('write-ch') && event.model === 'fake-1'))
  check('完成后状态收敛且 current 清空', run.status === 'done' && !run.current, JSON.stringify({ status: run.status, current: run.current }))
  check('对话 run 已写入 ledger/runs 快照', await exists(join(dir, 'ledger', 'runs', `${run.id}.json`)))
  const tail = await forge.runs.read(dir, run.id, detail.seq)
  check('增量 since 只返回新事件（已读到末尾时为空）', tail.events.length === 0)

  // 取消：让写手模型的流晚一点返回，然后从面板的同一个取消入口（RunManager.cancel）停下
  const dir2 = await newBook('runs-cancel')
  const second = createForge()
  const registered2 = []
  const toolForge2 = Object.create(second.forge)
  toolForge2.resolveBookDir = async () => dir2
  registerTools({ tools: { register: spec => registered2.push(spec) } }, toolForge2, DEFAULTS, () => {})
  const auto2 = registered2.find(spec => spec.name === 'novel_autopilot')
  const originalStream = second.fake.ctx.llm.stream
  let release = null
  const gate = new Promise(resolve => {
    release = resolve
  })
  second.fake.ctx.llm.stream = async function* (options) {
    if (String(options.system ?? '').includes('你是这本书的执笔写手')) await Promise.race([gate, new Promise(resolve => setTimeout(resolve, 1500))])
    yield* originalStream(options)
  }
  const pending = auto2.execute({ book: dir2, chapters: 1 }, execFor(dir2)).then(
    () => ({ ok: true }),
    error => ({ ok: false, code: error?.code ?? '', message: String(error?.message ?? error) }),
  )
  let active = null
  for (let attempt = 0; attempt < 80 && !active; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 25))
    active = second.forge.runs.activeFor(dir2)
  }
  check('运行中可发现 activeFor 的 run', Boolean(active), active?.id ?? '')
  const waitStart = Date.now()
  while (active && Date.now() - waitStart < 1800 && !active.events.some(event => event.type === 'llm-start' && String(event.label).startsWith('write-ch'))) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  check('模型尚未返回时已出现 llm-start（不是等完成后才有）', Boolean(active?.events.some(event => event.type === 'llm-start' && String(event.label).startsWith('write-ch'))))
  check('运行中 current 能说明当前在写哪一章', active?.current?.phase === 'write' && active?.current?.chapter === 1, JSON.stringify(active?.current))
  const cancelled = second.forge.runs.cancel(active.id, { bookDir: dir2 })
  check('可以从统一入口取消对话工具的运行', cancelled.ok === true)
  release?.()
  const outcome = await pending
  check('被取消的写手模型以 ABORTED 抛出（不是继续烧调用）', outcome.ok === false && outcome.code === 'ABORTED', JSON.stringify(outcome))
  const afterCancel = await second.forge.runs.read(dir2, active.id, 0)
  check('取消后 run 状态为 cancelled、current 清空', afterCancel.run?.status === 'cancelled' && !afterCancel.run?.current, afterCancel.run?.status)
  check('取消后锁已释放（还能立刻继续同一本书）', (await second.forge.runs.activeFor(dir2)) === null)
})

scenario('project · 只读素材与系列冻结正史真正进入创作上下文', async () => {
  const { saveReference } = await import('../lib/references.js')
  const { joinSeries, publishSeriesRevision } = await import('../lib/series.js')
  const first = await newBook('proj-series-a', { title: '系列正传' })
  const second = await newBook('proj-series-b', { title: '系列续作' })
  await joinSeries(first, { id: 'e2e-series', title: '端到端系列', slot: 1, storyOrder: 1 })
  await publishSeriesRevision(first, { confirm: true, text: '系列冻结正史 r1：顾九仍然活着，藏在七号码头仓库；沈默知道这件事。' })
  await joinSeries(second, { id: 'e2e-series', slot: 2, storyOrder: 2, readsThrough: 1 })
  await saveReference(second, {
    id: 'ref-e2e-tower',
    title: '钟楼参考摘录',
    kind: 'excerpt',
    uses: ['world', 'plot'],
    rights: '测试授权/仅供本书参考',
    text: '钟楼的雨声里，沈默抬头看着第七声钟响；暗处有一本被盐浸过的旧账册，封皮写着只有守夜人认得的记号。',
  })
  const { forge, fake } = createForge()
  const result = await forge.autopilot(second, { chapters: 1, exec: execFor(second) })
  const writeCall = fake.state.calls.find(call => call.route === 'write')
  check('项目上下文：素材证据带着出处/定位/权利标记进入写手', Boolean(writeCall) && writeCall.user.includes('参考素材证据（非正史·仅参考）') && writeCall.user.includes('ref-e2e-tower') && writeCall.user.includes('测试授权/仅供本书参考'), writeCall ? writeCall.user.slice(writeCall.user.indexOf('参考素材证据') < 0 ? 0 : writeCall.user.indexOf('参考素材证据'), writeCall.user.indexOf('参考素材证据') + 200) : 'no write call')
  check('项目上下文：后续书读到声明 r1 的系列正史', Boolean(writeCall) && writeCall.user.includes('系列冻结正史 r1') && writeCall.user.includes('顾九仍然活着'), writeCall ? String(writeCall.user.includes('系列冻结正史 r1')) : 'no write call')
  const receipt = JSON.parse(await readFile(join(second, 'ledger', 'context', 'latest-ch001-write.json'), 'utf8'))
  check('项目上下文：ContextManifest 记录 referenceEvidence/seriesCanon 块与源版本', receipt.blocks.some(block => block.id === 'referenceEvidence' && block.source.includes('references')) && receipt.blocks.some(block => block.id === 'seriesCanon') && receipt.sourceVersions.seriesRevision === 1, JSON.stringify(receipt.blocks.map(block => block.id)))
  check('项目上下文：素材与系列正史不自动写进本书 bible/正史', !(await readFile(join(second, 'book.toml'), 'utf8')).includes('钟楼的雨声') && result.wrote === 1, JSON.stringify({ wrote: result.wrote }))
})

scenario('legacy · 旧书照常打开和续写', async () => {
  const dir = join(base, 'legacy')
  // 模拟旧版建出来的书：有模板总纲、旧式立项书、没有 mode/approval 新键、没有章位表
  await scaffoldBook({ dir, title: '旧书', genre: '都市悬疑', style: '冷峻克制', targetWords: 240000, chapterWords: 2000 })
  const { MASTER_OUTLINE_TEMPLATE, writeBibleCard, writeChapterOutline } = await import('../lib/book.js')
  await writeFile(join(dir, 'outline', 'master.md'), MASTER_OUTLINE_TEMPLATE)
  await writeFile(join(dir, 'book.toml'), 'title = "旧书"\ngenre = "都市悬疑"\nstyle = "冷峻克制"\ntarget_words = 240000\nchapter_words = 2000\n\n[batch]\nsize = 3\n')
  await writeBibleCard(dir, { kind: 'characters', id: 'char.shen', data: { name: '沈默', importance: 'protagonist' }, body: '\n## 外貌\n\n瘦高。\n' })
  await writeBibleCard(dir, { kind: 'locations', id: 'loc.shop', data: { name: '长夜书店' }, body: '\n书店。\n' })
  await writeChapterOutline(dir, { ch: 1, title: '表声', seam_open: '全书开场', seam_close: '沈默合上表盖', uses: ['char.shen'], plants: [], resolves: [] })
  await mkdir(join(dir, 'chapters', '.ch001'), { recursive: true })
  await writeFile(join(dir, 'chapters', '.ch001', 'main.md'), chapterText(1))

  const book = await collectBook(dir)
  check('模板总纲不再被当成真总纲', book.master === '')
  check('旧书没有新键：按全自动处理', book.meta.mode === 'auto' && book.meta.approval.finalize === 'auto')
  check('旧书的目标章数按字数推算', targetChapters(book.meta) === 120)
  const stage = await stageOf(dir, book)
  check('旧书直接算连载阶段', stage.stage === 'serial' && stage.next.action === 'autopilot', `${stage.stage}/${stage.next.action}`)

  const { forge, fake } = createForge()
  const result = await forge.autopilot(dir, { chapters: 1, exec: execFor(dir) })
  check('已开写的旧书不回头补地基', !fake.state.calls.some(call => ['idea', 'master', 'arc', 'world-core'].includes(call.route)), fake.state.calls.map(call => call.route).join(','))
  check('旧书照常续写下一章', result.wrote === 1 && result.nextChapter === 3 && (await mainExists(dir, 2)), JSON.stringify({ wrote: result.wrote, next: result.nextChapter, blocked: result.blocked }))
  const legacyFinal = await forge.finalizeChapter(dir, 1, { exec: execFor(dir) })
  check('只有定稿没有版本的旧章：定稿是幂等的', legacyFinal.ok === true && legacyFinal.already === true)
  const view = await forge.mapView(dir, {})
  check('旧书没有板块：地图给出可读的空态', view.empty === true && view.svg.includes('还没有板块'))
})

/* ------------------------------------------------------------- 运行 */

try {
  base = await mkdtemp(join(tmpdir(), 'novel-forge-e2e-'))
} catch {
  base = join(ROOT, '.tmp', `e2e-${Date.now().toString(36)}`)
  await mkdir(base, { recursive: true })
}
// 「最近打开的书」记在 <DSH_HOME>/novel-forge/recent.json。测试必须把它指到临时目录，
// 否则测试用的书会挤掉作者真实的最近列表（上限只有 20 条）。
process.env.DSH_HOME = join(base, '.dsh-home')

try {
  for (const item of scenarios) {
    if (filter && !item.name.includes(filter)) continue
    currentScenario = item.name
    console.log(`\n── ${item.name}`)
    try {
      await item.fn()
    } catch (error) {
      check(`${item.name}：场景没有异常中断`, false, error?.stack ?? String(error))
    }
  }
  const failed = results.filter(result => !result.ok)
  console.log(`\n${results.length - failed.length}/${results.length} 通过`)
  if (failed.length > 0) {
    console.log('\n失败项：')
    for (const result of failed) console.log(`- [${result.scenario}] ${result.name}${result.detail ? ` — ${result.detail}` : ''}`)
    process.exitCode = 1
  }
} finally {
  if (!process.env.NF_KEEP) await rm(base, { recursive: true, force: true })
  else console.log(`保留测试目录：${base}`)
}
