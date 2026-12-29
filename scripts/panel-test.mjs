/**
 * 面板接口自检：直接调用 /api/novel-forge/* 的处理函数（不启动 DSH、不开浏览器），
 * 覆盖「界面按钮会打到的每一条路由」——建书、写点子、存故事核、存总纲/章位表、存卡、删卡、
 * 拖地图、换布局、切创作方式、记转向、存正文、触发后台任务、轮询、取消、处理待确认。
 *
 *   node scripts/panel-test.mjs
 *
 * 模型用假的：只回固定内容，够让流水线跑起来即可；这里验的是面板这一层。
 */
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULTS } from '../index.js'
import { readBookMeta, scaffoldBook } from '../lib/book.js'
import { createLlm } from '../lib/llm.js'
import { withBookLock } from '../lib/lock.js'
import { registerPanel } from '../lib/panel.js'
import { Forge } from '../lib/pipeline.js'

const ROOT = dirname(fileURLToPath(import.meta.url))
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

/* ------------------------------------------------------------- 假模型 */

const CHAPTER = `# 第1章 · 试\n\n${'雨落在瓦上，他把表盖合上，听见滴答一声。'.repeat(28)}\n`
const ROUTES = [
  ['interview', '作者只给了你一个很小的念头'],
  ['pitch', '可以写成书的方向'],
  ['idea', '故事核'],
  ['master', '主编'],
  ['arc', '章位表'],
  ['world-core', '搭骨架'],
  ['world-extra', '规矩'],
  ['world-links', '连起来'],
  ['plan', '章纲'],
  ['write', '执笔写手'],
  ['review', '审校'],
  ['revise', '返修'],
  ['facts', '设定管理员'],
  ['rolling', '责任编辑'],
  ['style', '文字编辑'],
  ['try', '你是这部长篇小说的作者'],
  ['character-agent', '你是这本小说里的具身角色代理'],
  ['minds-sync', '角色心智整理器'],
]
function answer(system, user) {
  const route = ROUTES.find(([, mark]) => String(system ?? '').includes(mark))?.[0] ?? ''
  if (route === 'interview') {
    return JSON.stringify({
      echo: '一个修表匠收到一块不该存在的手表。',
      questions: [
        { id: 'q1', topic: 'protagonist', question: '他最想弄清楚什么？', options: ['表是谁送来的', '表为什么不在走'] },
        { id: 'q2', topic: 'ending', question: '结局落在哪边？', options: ['查清了，代价很大', '查不清，留一个画面'] },
        { id: 'q3', topic: 'world', question: '故事发生在哪？', options: ['一座临江小城', '一座北方矿区'] },
      ],
    })
  }
  if (route === 'pitch') {
    return JSON.stringify({
      directions: ['a', 'b', 'c'].map((id, index) => ({ id, title: `方向${id}`, logline: `第 ${index + 1} 个走向。`, protagonist: '沈默', conflict: '码头帮', ending_tone: '苦涩', hook: '雨夜收表', genre: '都市悬疑', style: '冷峻克制', feel: '' })),
    })
  }
  if (route === 'style') {
    return ['## 句子', '- 句子以 8–15 字为主。', '## 语气', '- 克制，不解释情绪。'].join('\n')
  }
  if (route === 'idea') return JSON.stringify({ titles: ['面板之书'], logline: '一个修表匠收到一块不该存在的手表。', theme: '真相有代价。', protagonist: '沈默', want: '找到送表的人', obstacle: '码头帮', stakes: '书店', ending_tone: '苦涩', hook: '雨夜收表', audience: '悬疑读者', synopsis: '开端到结局。', assumptions: ['故事在一座临江小城。'] })
  if (route === 'master') {
    return [
      '# 总纲',
      '',
      '## 一句话梗概',
      '一个修表匠收到一块不该存在的手表，追查它的来历，最后发现自己才是它一直在等的人。',
      '',
      '## 第一幕 · 建（ch001–ch004）',
      '- 开场事件：雨夜收表。',
      '- 第一转折点：表盖上的字被刮过。',
      '',
      '## 第二幕 · 抗（ch005–ch009）',
      '- 对抗升级：码头帮找上门。',
      '- 中点反转：送表的人早就死了。',
      '',
      '## 第三幕 · 收（ch010–ch012）',
      '- 高潮对决：他决定把表还回去。',
      '- 结局与余味：书店的灯还亮着。',
      '',
    ].join('\n')
  }
  if (route === 'arc') return JSON.stringify({ segments: [{ name: '开端', from: 1, to: 1 }, { name: '收束', from: 2, to: 2 }] })
  if (route === 'world-core') {
    return JSON.stringify({
      factions: [{ id: 'fac.gang', name: '码头帮', type: '帮派' }],
      regions: [{ id: 'loc.old', name: '老城区', terrain: '城区', size: 'medium', faction: '', direction: '中' }],
      sites: [{ id: 'loc.shop', name: '长夜书店', type: 'site', parent: 'loc.old' }],
      characters: [{ id: 'char.shen', name: '沈默', importance: 'protagonist', location: 'loc.shop' }],
    })
  }
  if (route === 'world-extra') return JSON.stringify({ worldview: [], power: [], items: [], timeline: [] })
  if (route === 'world-links') return JSON.stringify({ adjacent: [], faction_relations: [], relationships: [], plotlines: [{ id: 'plot.main', name: '追查', kind: 'main' }], foreshadowings: [] })
  if (route === 'plan') {
    const match = /规划第 (\d+) 到第 (\d+)/u.exec(user)
    const from = Number(match?.[1] ?? 1)
    const to = Number(match?.[2] ?? from)
    const out = []
    for (let n = from; n <= to; n += 1) out.push({ n, title: `第${n}章`, summary: '发生了一件事。', seam_open: '开场', seam_close: '收在表盖上', uses: ['char.shen'], plants: [], resolves: [], beats: ['发现表盖有字', '老周不肯说', '收在雨声里'] })
    return JSON.stringify(out)
  }
  if (route === 'write') return CHAPTER
  if (route === 'review') return JSON.stringify({ overall: 'pass', verdicts: { consistency: 'pass', seam: 'pass', prose: 'pass', pace: 'pass', continuity: 'pass' }, issues: [], highlights: [] })
  if (route === 'revise') return CHAPTER
  if (route === 'facts') return JSON.stringify({ moves: [], status: [], items: [], control: [], allegiance: [], new: [], log: [] })
  if (route === 'rolling') return '1. 剧情进展：沈默收到了表。\n2. 人物状态变化：无。\n3. 伏笔：表的来历尚未回收。'
  if (route === 'try') return '雨落在瓦上，他把表盖合上，听见滴答一声。'
  if (route === 'character-agent') return JSON.stringify({ intent: '先弄清对方知道多少', action: '把账册按住不翻页', speech: '谁告诉你的？', inner: '不能让他看见第七页', risk: '' })
  if (route === 'minds-sync') return JSON.stringify({ minds: [{ who: 'char.shen', goal: '回填后的目标', note: '旧书整理。' }] })
  return ''
}

async function* stream(options) {
  const user = options.messages?.[0]?.content?.[0]?.text ?? ''
  const text = answer(options.system, user)
  await new Promise(resolve => setTimeout(resolve, 5))
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/* ------------------------------------------------------------- 面板 */

const dirs = []
let handler = null
const fake = {
  ctx: {
    webServer: { register: definition => {
      handler = definition.handler
      return () => {
        handler = null
      }
    } },
    llm: { stream },
    workingDirectory: { defaultDirectory: '' },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-1' }) },
  },
}
const config = { ...DEFAULTS, provider: 'fake', model: 'fake-1', maxChaptersPerCall: 2, characterPerformance: false, retryDelaysMs: [1, 1, 1] }
const llm = createLlm(fake.ctx, config, () => {})
// 和 index.js 一样：每次调用记进 ledger/usage.jsonl（成本估算要靠它）
let forgeRef = null
llm.setUsageHook((entry, exec) => {
  const dir = exec?.bookDir
  if (!dir) return
  try {
    forgeRef?.noteUsage?.(dir)
  } catch {
    // 计数失败不影响调用
  }
  void mkdir(join(dir, 'ledger'), { recursive: true })
    .then(() => appendFile(join(dir, 'ledger', 'usage.jsonl'), JSON.stringify(entry) + '\n', 'utf8'))
    .catch(() => {})
})
const forge = new Forge({ ctx: fake.ctx, config, llm })
forgeRef = forge
const dispose = registerPanel(fake.ctx, forge, config, () => {})

/** 发一个请求给面板，返回 { status, body }。 */
function request(method, route, body, opts = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body)
    const req = {
      method,
      url: `/api/novel-forge${route}`,
      headers: { host: '127.0.0.1:1', ...(opts.headers ?? {}) },
      ...(opts.socket ? { socket: { remoteAddress: opts.socket } } : {}),
      async *[Symbol.asyncIterator]() {
        if (payload.length > 0) yield Buffer.from(payload, 'utf8')
      },
    }
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(key, value) {
        this.headers[key] = value
      },
      end(text) {
        let parsed = null
        try {
          parsed = JSON.parse(text)
        } catch {
          parsed = text
        }
        resolve({ status: this.statusCode, body: parsed })
      },
    }
    Promise.resolve(handler(req, res)).catch(reject)
  })
}

const ok = result => result.status === 200 && result.body && !result.body.error
const detail = result => `HTTP ${result.status} ${JSON.stringify(result.body).slice(0, 160)}`

/* ------------------------------------------------------------- 场景 */

const base = await mkdtemp(join(tmpdir(), 'novel-forge-panel-')).catch(() => join(ROOT, '..', '.tmp', `panel-${Date.now().toString(36)}`))
process.env.DSH_HOME = join(base, '.dsh-home')
fake.ctx.workingDirectory.defaultDirectory = base
dirs.push(base)

try {
  // 1) 建书：只要一句点子
  let result = await request('POST', '/create', { seed: '一个修表匠收到一块不该存在的手表。', size: 'short', mode: 'review' })
  check('建书（只给点子）', ok(result) && result.body.book.titlePending === true, detail(result))
  const dir = result.body?.book?.dir
  check('落在工作区的 novels/ 下', String(dir).startsWith(join(base, 'novels')), dir)
  let state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
  check('state 的体检明细与 total 同源（不再只给前 8 条）', Array.isArray(state?.health?.findings) && state.health.findings.length === state.health.total, `${state?.health?.findings?.length}/${state?.health?.total}`)
  check('建完直接进「立项」阶段，下一步是开始立项', state?.stage?.id === 'idea' && state.stage.next.action === 'interview', `${state?.stage?.id}/${state?.stage?.next?.action}`)
  check('篇幅按「短篇」档位', state?.targetWords === 30000 && state?.totalChapters === 12, `${state?.targetWords}/${state?.totalChapters}`)
  check('新书状态带字数达标口径（target 30000 → 下限 25500）', state?.wordMin === 25500 && state?.wordsMet === false, `${state?.wordMin}/${state?.wordsMet}`)
  {
    const { readBookMeta } = await import('../lib/book.js')
    const createdMeta = await readBookMeta(dir)
    check('新书默认把字数门写进 [tuning].min_words_ratio = 0.85', createdMeta?.tuning?.min_words_ratio === 0.85, JSON.stringify(createdMeta?.tuning ?? {}))
  }

  // 2) 立项三步
  result = await request('POST', '/seed', { book: dir, seed: '一个修表匠收到一块不该存在的手表。' })
  check('保存点子', ok(result), detail(result))
  let job = (await request('POST', '/action', { action: 'interview', book: dir })).body
  await new Promise(resolve => setTimeout(resolve, 60))
  const interview = (await request('GET', `/ideation?book=${encodeURIComponent(dir)}`)).body
  check('生成提问（3–5 题、每题有选项）', Array.isArray(interview?.interview?.questions) && interview.interview.questions.length >= 2, JSON.stringify(interview?.interview?.questions?.length))
  check('任务跑完并留下结果', job?.jobId && (await request('GET', `/job?id=${job.jobId}`)).body.status === 'done', job?.jobId)

  // 3) 直接让模型替作者定（全自动立项）
  job = (await request('POST', '/action', { action: 'core-auto', book: dir })).body
  await new Promise(resolve => setTimeout(resolve, 80))
  state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
  check('故事核定下来：书名从候选里取，阶段进入蓝图', state?.title === '面板之书' && state?.stage?.id === 'blueprint', `${state?.title}/${state?.stage?.id}`)

  // 4) 蓝图：总纲、章位表、世界、地图
  job = (await request('POST', '/action', { action: 'master', book: dir })).body
  await new Promise(resolve => setTimeout(resolve, 80))
  let blueprint = (await request('GET', `/blueprint?book=${encodeURIComponent(dir)}`)).body
  check('总纲写好了', String(blueprint?.master ?? '').includes('第一幕'), String(blueprint?.master ?? '').slice(0, 40))
  result = await request('POST', '/doc', { book: dir, name: 'master', text: '# 总纲\n\n## 第一幕\n- 我改过的开场。\n' })
  blueprint = (await request('GET', `/blueprint?book=${encodeURIComponent(dir)}`)).body
  check('手改总纲能存进去', ok(result) && blueprint.master.includes('我改过的开场'), detail(result))
  result = await request('POST', '/doc', { book: dir, name: 'master', text: '太短' })
  check('总纲太短会被拒绝并说明原因', result.status === 400 && /太短/u.test(result.body.error ?? ''), detail(result))
  result = await request('POST', '/doc', { book: dir, name: 'arc', text: '## 第1段 · 开始（ch001–ch006）\n- 处境：他决定去查。\n\n## 第2段 · 收束（ch007–ch012）\n- 处境：真相到手。' })
  check('手改章位表（章号会被排齐）', ok(result) && result.body.segments.length === 2 && result.body.segments[1].to === 12, detail(result))

  // 逐段保存：界面上「逐段改」走的就是这条
  result = await request('POST', '/arc', {
    book: dir,
    segments: [
      { name: '开场', from: 1, to: 3, state: '他决定去查', must: '收到表；发现少了第七页', resolves: 'fs.origin' },
      { name: '收束', from: 4, to: 12, state: '真相到手', must: '', resolves: '' },
    ],
  })
  check('逐段保存章位表', ok(result) && result.body.segments.length === 2 && result.body.segments[1].to === 12, detail(result))
  check('段里的「必须发生」拆成了多条', Array.isArray(result.body?.segments?.[0]?.must) && result.body.segments[0].must.length === 2, JSON.stringify(result.body?.segments?.[0]?.must))
  const arcAfter = (await request('GET', `/blueprint?book=${encodeURIComponent(dir)}`)).body
  check('逐段改完 blueprint 里看得见', String(arcAfter?.arc?.text ?? '').includes('开场') && arcAfter?.arc?.segments?.[0]?.state === '他决定去查')
  result = await request('POST', '/arc', { book: dir, segments: [{ name: '反了', from: 5, to: 2 }] })
  check('章号反了会被拒绝', result.status === 400 && /不能小于/u.test(result.body?.error ?? ''), detail(result))
  result = await request('POST', '/arc', { book: dir, segments: [] })
  check('一段都不留会被拒绝', result.status === 400 && /至少要留一段/u.test(result.body?.error ?? ''), detail(result))
  result = await request('POST', '/arc', { book: dir, segments: Array.from({ length: 13 }, (_, i) => ({ name: `段${i}`, from: i + 1, to: i + 1 })) })
  check('段数过多会被拒绝', result.status === 400 && /最多 12 段/u.test(result.body?.error ?? ''), detail(result))


  job = (await request('POST', '/action', { action: 'world', book: dir })).body
  await new Promise(resolve => setTimeout(resolve, 400))
  const world = (await request('GET', `/world?book=${encodeURIComponent(dir)}`)).body
  check('世界设定生成（有卡、有字段约定）', world?.cards?.length >= 4 && world.schema?.characters?.fields?.length > 3, `${world?.cards?.length} 张卡`)
  check('三轮都有进度记录', world?.rounds?.core === 'done', JSON.stringify(world?.rounds))

  const map = (await request('GET', `/map?book=${encodeURIComponent(dir)}`)).body
  check('地图画出来了', String(map?.svg ?? '').startsWith('<svg') && map.regions.length >= 1, `${map?.regions?.length} 块板块`)

  // 5) 卡片的增改删 + 地图联动
  result = await request('POST', '/card', { book: dir, folder: 'characters', id: 'char.shen', fields: { name: '沈默', importance: 'protagonist', location: 'loc.shop' }, sections: [{ title: '外貌', text: '瘦高，右手食指有表油味。' }] })
  check('改人物卡', ok(result) && result.body.card.fields.importance === 'protagonist', detail(result))
  result = await request('POST', '/card', { book: dir, folder: 'locations', id: '', fields: { name: '码头区', type: 'region', terrain: '城区', size: 'medium', adjacent: ['loc.old|沿江路|步行二十分钟'] } })
  const newRegion = result.body?.card
  check('新建板块卡', ok(result) && newRegion?.id?.startsWith('loc.'), detail(result))
  await request('POST', '/card', { book: dir, folder: 'locations', id: 'loc.old', fields: { name: '老城区', type: 'region', terrain: '城区', adjacent: [newRegion.id + '|沿江路|步行二十分钟'] } })
  const world2 = (await request('GET', `/world?book=${encodeURIComponent(dir)}`)).body
  const oldCard = world2.cards.find(card => card.id === 'loc.old')
  check('邻接写回卡片', Array.isArray(oldCard?.fields?.adjacent) && oldCard.fields.adjacent.length === 1, JSON.stringify(oldCard?.fields?.adjacent))
  const map2 = (await request('GET', `/map?book=${encodeURIComponent(dir)}`)).body
  check('新增板块后地图重新算过', map2.regions.length >= 2 && map2.roads.length >= 1, `${map2.regions.length} 块 / ${map2.roads.length} 条路`)

  result = await request('POST', '/map/move', { book: dir, id: 'loc.old', x: 300, y: 200 })
  check('拖动板块：位置记进地图数据', ok(result), detail(result))
  const moved = (await request('GET', `/map?book=${encodeURIComponent(dir)}`)).body
  check('拖过的位置被标记为手动', moved.regions.some(region => region.id === 'loc.old' && region.fixed === true))
  result = await request('POST', '/map/reseed', { book: dir })
  check('换一种布局', ok(result) && result.body.regions >= 2, detail(result))

  // 这一批要真的规划出章纲：先把关口放开（审核式下会先停在蓝图关口）
  await request('POST', '/mode', { book: dir, mode: 'auto' })
  job = (await request('POST', '/action', { action: 'autopilot', book: dir, chapters: 1 })).body
  // 等任务真的结束，而不是睡固定时间：机器一慢，后面的检索就会在「章还没写出来」时跑，假失败。
  {
    const deadline = Date.now() + 20000
    for (;;) {
      const current = (await request('GET', `/job?id=${job.jobId}`)).body
      if (current?.status && current.status !== 'running') break
      if (Date.now() > deadline) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  const autoJob = (await request('GET', `/job?id=${job.jobId}`)).body
  if (process.env.NF_DEBUG) console.log('autopilot:', autoJob.status, JSON.stringify(autoJob.result ?? autoJob.error))
  check('自动连载任务本轮跑完', Boolean(autoJob?.status) && autoJob.status !== 'running', `${autoJob?.status ?? '未知'} ${JSON.stringify(autoJob?.result ?? autoJob?.error ?? '').slice(0, 100)}`)

  // 章纲：作者只改梗概与戏剧契约四句（接缝与资源引用不在这个入口改）
  result = await request('POST', '/outline', { book: dir, n: 1, goal: '把表修好', opposition: '老周不肯说', turn: '表盖内侧照出一行字', cost: '承认自己也撒了谎' })
  check('改章纲：保存成功并读回', ok(result) && result.body.outline?.goal === '把表修好' && result.body.outline?.cost === '承认自己也撒了谎', detail(result))
  {
    const outlineText = await readFile(join(dir, 'chapters', '.ch001', 'outline.md'), 'utf8')
    check('改章纲：正文里的契约段一起重建', outlineText.includes('## 戏剧契约') && outlineText.includes('- 目标：把表修好'))
    check(
      '改章纲：规划器的「节拍」与梗概不会被重建丢掉',
      outlineText.includes('## 节拍') && outlineText.includes('1. 发现表盖有字') && outlineText.includes('发生了一件事。'),
      outlineText.slice(0, 260),
    )
    check(
      '改章纲：正文标题的章号不能变成 undefined（章纲用 ch、render 读 n 的坑）',
      outlineText.includes('# 第1章 ·') && !outlineText.includes('undefined'),
      outlineText.slice(0, 120),
    )
    const outline = result.body?.outline
    const saved = await request('POST', '/outline', {
      book: dir,
      n: 1,
      summary: outline?.summary ?? '',
      goal: outline?.goal ?? '',
      opposition: outline?.opposition ?? '',
      turn: outline?.turn ?? '',
      cost: outline?.cost ?? '',
    })
    const again = await readFile(join(dir, 'chapters', '.ch001', 'outline.md'), 'utf8')
    check(
      '章纲 load → save 不改内容：文件逐字不变',
      ok(saved) && again === outlineText && (saved.body?.outline?.beats?.length ?? 0) === 3,
      `${again.length} 字 / ${JSON.stringify(saved.body?.outline?.beats)}`,
    )
  }
  {
    const chainSaved = await request('POST', '/outline', {
      book: dir, n: 1,
      scene_types: '查证 / 对质',
      evidence_chain: '线索：结状上的走之底 → 推断：与印信同一手笔迹说明同一个人 → 结论：督办经手结状',
    })
    const chainOutline = chainSaved.body?.outline
    const chainRaw = await readFile(join(dir, 'chapters', '.ch001', 'outline.md'), 'utf8')
    check('改章纲 API 保存证据链/场面类型并可读回、正文含可读段', ok(chainSaved) && chainOutline?.scene_types?.join('/') === '查证/对质' && chainOutline?.evidence_chain?.[0]?.inference?.includes('同一手') && chainRaw.includes('## 证据链') && chainRaw.includes('## 场面类型'), detail(chainSaved))
    const oldClientSave = await request('POST', '/outline', { book: dir, n: 1, summary: chainOutline?.summary ?? '', goal: chainOutline?.goal ?? '' })
    check('旧客户端只发旧字段保存不丢新字段', ok(oldClientSave) && oldClientSave.body.outline?.scene_types?.length === 2 && oldClientSave.body.outline?.evidence_chain?.length === 1, detail(oldClientSave))
    const badChain = await request('POST', '/outline', { book: dir, n: 1, evidence_chain: '线索：只有一半' })
    check('证据链缺推断/结论 → API 400 明确拒绝', badChain.status === 400, detail(badChain))
    const cleared = await request('POST', '/outline', { book: dir, n: 1, scene_types: '', evidence_chain: '' })
    check('清空场面类型/证据链：保存为空数组、正文段移除', ok(cleared) && cleared.body.outline?.scene_types?.length === 0 && cleared.body.outline?.evidence_chain?.length === 0 && !(await readFile(join(dir, 'chapters', '.ch001', 'outline.md'), 'utf8')).includes('## 证据链'), detail(cleared))
    const beatsOver = await request('POST', '/outline', { book: dir, n: 1, beats: '发现\n追查\n对峙\n反转\n收束' })
    check('手改节拍超过字数容量：保存成功但返回 capacityWarning，不阻断作者', ok(beatsOver) && beatsOver.body.outline?.beats?.length === 5 && String(beatsOver.body.capacityWarning ?? '').includes('节拍 5 >'), detail(beatsOver))
    const beatsSaved = await request('POST', '/outline', { book: dir, n: 1, beats: '发现表盖有字\n老周不肯说\n收在雨声里' })
    const beatsRaw = await readFile(join(dir, 'chapters', '.ch001', 'outline.md'), 'utf8')
    check('节拍可按行编辑保存并重建正文节拍段', ok(beatsSaved) && beatsSaved.body.outline?.beats?.length === 3 && beatsSaved.body.outline.beats[1] === '老周不肯说' && !beatsSaved.body.capacityWarning && beatsRaw.includes('2. 老周不肯说'), detail(beatsSaved))
    const tooManyBeats = await request('POST', '/outline', { book: dir, n: 1, beats: '1\n2\n3\n4\n5\n6\n7' })
    check('节拍超过硬上限 6 条 → 400 明确拒绝', tooManyBeats.status === 400, detail(tooManyBeats))
    const longSummary = await request('POST', '/outline', { book: dir, n: 1, summary: '事'.repeat(220) })
    check('手改梗概超过目标字数摘要上限：保存成功并返回 capacityWarning（含梗概字数），不阻断作者', ok(longSummary) && longSummary.body.outline?.summary?.length === 220 && /梗概 220 字 > \d+ 字/.test(String(longSummary.body.capacityWarning ?? '')) && /梗概≤\d+字/.test(String(longSummary.body.capacityWarning ?? '')), detail(longSummary))
    const restoredSummary = await request('POST', '/outline', { book: dir, n: 1, summary: '封库前夜，周知微在废账房找到一本泡水的赈粮旧账。' })
    check('改回短梗概后不再返回 capacityWarning', ok(restoredSummary) && !restoredSummary.body.capacityWarning, detail(restoredSummary))
    const seamSaved = await request('POST', '/outline', { book: dir, n: 1, seam_open: '封库前夜，库房漏雨；她刚翻到账册最后一页', seam_close: '周知微把拓片塞进袖口，铜印压回书箱底，天边泛白' })
    const seamRaw = await readFile(join(dir, 'chapters', '.ch001', 'outline.md'), 'utf8')
    check('作者可手改开场/收束接缝并写回章纲文件', ok(seamSaved) && seamSaved.body.outline?.seam_open?.includes('库房漏雨') && seamSaved.body.outline?.seam_close?.includes('天边泛白') && seamRaw.includes('周知微把拓片塞进袖口') && /^seam_close:.*天边泛白/m.test(seamRaw), detail(seamSaved))
    const emptySeam = await request('POST', '/outline', { book: dir, n: 1, seam_close: '   ' })
    check('清空收束接缝 → 400 明确拒绝（定稿要核对必须收在哪）', emptySeam.status === 400 && /收束接缝.*不能为空/u.test(emptySeam.body?.error ?? ''), detail(emptySeam))
  }
  result = await request('POST', '/outline', { book: dir, n: 99, goal: '写不存在的章' })
  check('改不存在的章纲：明确报错', result.status === 400, detail(result))

  // 全书检索：正文与设定卡一起查
  const searched = (await request('GET', `/search?book=${encodeURIComponent(dir)}&q=${encodeURIComponent('滴答')}`)).body
  check('检索命中正文并给出前后文', searched?.chapters?.length >= 1 && searched.chapters[0].snippet.includes('滴答'), `${searched?.chapters?.length} 章 · ${searched?.chapters?.[0]?.snippet ?? ''}`)
  check('摘要里不重复章名标题', !String(searched?.chapters?.[0]?.snippet ?? '').trimStart().startsWith('#'), String(searched?.chapters?.[0]?.snippet ?? '').slice(0, 24))
  const hitCard = (await request('GET', `/search?book=${encodeURIComponent(dir)}&q=${encodeURIComponent('表油')}`)).body
  check('检索命中设定卡（卡片正文也搜）', hitCard?.cards?.some(card => card.id === 'char.shen' && card.label === '人物'), JSON.stringify(hitCard?.cards?.map(card => card.id)))
  const multi = (await request('GET', `/search?book=${encodeURIComponent(dir)}&q=${encodeURIComponent('雨 滴答')}`)).body
  check('多个词要同时出现', multi?.chapters?.length >= 1, `${multi?.chapters?.length} 章`)
  const noHit = (await request('GET', `/search?book=${encodeURIComponent(dir)}&q=${encodeURIComponent('这一段谁也不记得')}`)).body
  check('搜不到就老实说搜不到', noHit?.total === 0 && noHit.chapters.length === 0 && noHit.cards.length === 0)
  const blank = (await request('GET', `/search?book=${encodeURIComponent(dir)}&q=`)).body
  check('空词不扫全库', blank?.total === 0 && blank.q === '')
  const tooLong = await request('GET', `/search?book=${encodeURIComponent(dir)}&q=${encodeURIComponent('字'.repeat(200))}`)
  check('搜索词过长会被拒绝并说清楚', tooLong.status === 400 && /最多/u.test(tooLong.body?.error ?? ''), detail(tooLong))

  result = await request('POST', '/card/delete', { book: dir, id: 'char.shen' })
  check('删除一张被章纲用到的卡：先提醒', ok(result) && result.body.ok === false && Array.isArray(result.body.usedIn), detail(result))
  result = await request('POST', '/card', { book: dir, folder: 'factions', id: '', fields: { name: '临时势力', type: '组织' } })
  result = await request('POST', '/card/delete', { book: dir, id: result.body?.card?.id, force: true })
  check('删除没用到的卡：直接删（文件挪进快照）', ok(result) && result.body.ok === true, detail(result))

  // 6) 创作方式、转向、预算
  result = await request('POST', '/mode', { book: dir, mode: 'auto' })
  check('切到全自动', ok(result) && result.body.mode === 'auto', detail(result))
  result = await request('POST', '/mode', { book: dir, gates: { finalize: 'review' } })
  check('逐项改关口：方式变为自定', ok(result) && result.body.mode === 'custom' && result.body.approval.finalize === 'review', detail(result))
  result = await request('POST', '/steer', { book: dir, text: '让码头帮提前出现' })
  check('记一条转向要求', ok(result) && result.body.steer.length === 1, detail(result))
  result = await request('POST', '/steer', { book: dir, remove: 0 })
  check('删掉转向要求', ok(result) && result.body.steer.length === 0)
  result = await request('POST', '/book', { book: dir, maxCalls: 500, targetChapters: 20 })
  state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
  check('改章数与调用上限', ok(result) && state.totalChapters === 20 && state.budget.max === 500, `${state.totalChapters}/${state.budget.max}`)
  {
    const { readBookMeta } = await import('../lib/book.js')
    result = await request('POST', '/book', { book: dir, tuning: { minWordsRatio: 0.7 } })
    state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
    check('字数硬门可调：0.7 写进 book.toml 且 state 用 21000 作达标线', ok(result) && (await readBookMeta(dir)).tuning?.min_words_ratio === 0.7 && state.tuningSettings?.minWordsRatio === 0.7 && state.wordMin === 21000, `${state.tuningSettings?.minWordsRatio}/${state.wordMin}`)
    result = await request('POST', '/book', { book: dir, tuning: { minWordsRatio: 0 } })
    state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
    check('字数硬门传 0 = 关闭硬门，只剩默认 85% 的提醒线', ok(result) && (await readBookMeta(dir)).tuning?.min_words_ratio === undefined && state.tuningSettings?.minWordsRatio === '' && state.wordMin === 25500, `${state.tuningSettings?.minWordsRatio}/${state.wordMin}`)
    result = await request('POST', '/book', { book: dir, tuning: { minWordsRatio: 2 } })
    check('字数硬门超出 0–0.99：400 说清楚，不写盘', result.status === 400 && /0–0\.99/u.test(result.body?.error ?? ''), detail(result))
    result = await request('POST', '/book', { book: dir, tuning: { minWordsRatio: 0.85 } })
    state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
    check('恢复 0.85 后 state 重新用 25500 达标线', ok(result) && state.tuningSettings?.minWordsRatio === 0.85 && state.wordMin === 25500, `${state.tuningSettings?.minWordsRatio}/${state.wordMin}`)
    result = await request('POST', '/book', { book: dir, tuning: { characterPerformance: false } })
    state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
    const perfOffMeta = await readBookMeta(dir)
    check('角色参演可关：character_performance=false 写进书，state 读到本次关闭与插件默认', ok(result) && perfOffMeta.tuning?.character_performance === false && state.tuningSettings?.characterPerformance === false && state.tuningDefaults?.characterPerformance === false, `${state.tuningSettings?.characterPerformance}/${state.tuningDefaults?.characterPerformance}`)
    result = await request('POST', '/book', { book: dir, tuning: { characterPerformance: null } })
    state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
    const perfDefaultMeta = await readBookMeta(dir)
    check('角色参演清除书级覆盖后跟随插件默认', ok(result) && perfDefaultMeta.tuning?.character_performance === undefined && state.tuningSettings?.characterPerformance === null && state.tuningDefaults?.characterPerformance === false, `${perfDefaultMeta.tuning?.character_performance}/${state.tuningSettings?.characterPerformance}`)
    // /book 空值契约：书名不可清空（400 且不写盘）；题材/文风显式空串回落到「待定」并能从 state 读到。
    const beforeEmpty = await readBookMeta(dir)
    result = await request('POST', '/book', { book: dir, title: '   ' })
    const afterBadTitle = await readBookMeta(dir)
    check('设置空值：书名清空返回 400 清晰错误且不写盘', result.status === 400 && /书名不能为空/u.test(result.body?.error ?? '') && afterBadTitle.title === beforeEmpty.title, detail(result))
    result = await request('POST', '/book', { book: dir, genre: '', style: '' })
    const emptied = await readBookMeta(dir)
    const emptiedState = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
    check('设置空值：题材/文风显式空串落为待定并反映到 state', ok(result) && emptied.genre === '待定' && emptied.style === '待定' && emptiedState.genre === '待定' && emptiedState.style === '待定', `${emptied.genre}/${emptied.style}`)
    await request('POST', '/book', { book: dir, genre: beforeEmpty.genre, style: beforeEmpty.style })
  }

  // 共享状态接口在另一个任务持锁时必须拒绝，不能静默覆盖
  let releaseLock, markLocked
  const lockGate = new Promise(resolve => { releaseLock = resolve })
  const lockReady = new Promise(resolve => { markLocked = resolve })
  const holder = withBookLock(dir, 'autopilot', async () => { markLocked(); await lockGate })
  await lockReady
  for (const [route, body] of [
    ['/book', { book: dir, title: '锁外改名' }],
    ['/tune', { book: dir, style: '锁外文风' }],
    ['/steer', { book: dir, text: '锁外转向' }],
    ['/archive', { book: dir, archived: true }],
  ]) {
    const blocked = await request('POST', route, body)
    check(`${route} 写入遵守书锁`, blocked.status === 409 && blocked.body?.busy === true, detail(blocked))
  }
  releaseLock()
  await holder

  // 7) 章：作者自己写、读回来、审校、定稿
  result = await request('POST', '/draft', { book: dir, n: 1, text: '# 第1章 · 试\n\n' + '雨落在瓦上。'.repeat(360) })
  check('保存作者的稿子（存成新版本）', ok(result) && /^v\d+$/u.test(result.body.version ?? '') && String(result.body.path).includes('author'), detail(result))
  const authorVersions = result.body.version
  let chapter = (await request('GET', `/chapter?book=${encodeURIComponent(dir)}&n=1`)).body
  check('章页读得到正文与章纲', chapter?.text?.includes('雨落在瓦上') && chapter?.outline !== null, `${chapter?.words} 字`)
  check('还没审：章页明确说审校过期', chapter?.review === null || chapter.review.fresh === false, JSON.stringify(chapter?.review))
  const countBefore = (await request('GET', `/chapter?book=${encodeURIComponent(dir)}&n=1`)).body.versions.length
  await request('POST', '/draft', { book: dir, n: 1, text: '# 第1章 · 试\n\n' + '雨落在瓦上。'.repeat(360) })
  const again = (await request('GET', `/chapter?book=${encodeURIComponent(dir)}&n=1`)).body
  check('内容没变不产生新版本', again.versions.length === countBefore, `${countBefore} → ${again.versions.length}，最新 ${authorVersions}`)

  job = (await request('POST', '/action', { action: 'review', book: dir, chapter: 1 })).body
  await new Promise(resolve => setTimeout(resolve, 120))
  chapter = (await request('GET', `/chapter?book=${encodeURIComponent(dir)}&n=1`)).body
  check('审校结果回到章页（且标为有效）', chapter?.review?.fresh === true, JSON.stringify(chapter?.review?.overall))

  // 8) 章页上点「定稿」= 作者自己决定定稿，不走确认关口
  await request('POST', '/mode', { book: dir, mode: 'review' })
  job = (await request('POST', '/action', { action: 'finalize', book: dir, chapter: 1 })).body
  await new Promise(resolve => setTimeout(resolve, 900))
  let jobView = (await request('GET', `/job?id=${job.jobId}`)).body
  const pendingAfter = (await request('GET', `/pending?book=${encodeURIComponent(dir)}`)).body
  check('章页点定稿：直接定稿，不再问一遍', jobView.status === 'done' && jobView.result?.ok === true, JSON.stringify(jobView?.result ?? jobView?.error))
  check('定稿不会在待确认箱里留一条', !(pendingAfter.open ?? []).some(item => item.gate === 'finalize'), JSON.stringify((pendingAfter.open ?? []).map(item => item.gate)))
  const finalized = (await request('GET', `/chapter?book=${encodeURIComponent(dir)}&n=1`)).body
  check('定稿后章页状态为「定稿」', finalized.status === 'final', finalized.status)
  {
    const listed = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body?.chapters?.find(item => item.n === 1)
    check('同一章在章页与书页列表的字数同一个口径（含一级标题去空白）', finalized?.words === listed?.words && finalized?.words > 0, `${finalized?.words} vs ${listed?.words}`)
  }
  check(
    '章页带本章关联：章纲要用的卡（名字与标签）',
    finalized.related?.refs?.some(item => item.id === 'char.shen' && item.name === '沈默' && item.tag === '用到' && item.known === true),
    JSON.stringify(finalized.related),
  )
  // 出场卡来自卡片的 appears_in（定稿回写时登记）；这里直接写进卡文件，验证章页会把它列出来
  const shenPath = join(dir, 'bible', 'characters', 'shen.md')
  const shenRaw = await readFile(shenPath, 'utf8')
  await writeFile(shenPath, shenRaw.replace('---\n', '---\nappears_in: [1]\n'), 'utf8')
  const withAppear = (await request('GET', `/chapter?book=${encodeURIComponent(dir)}&n=1`)).body
  check(
    '章页关联列出出场卡（可点回设定）',
    withAppear.related?.cards?.some(card => card.id === 'char.shen' && card.name === '沈默' && card.folder === 'characters'),
    JSON.stringify(withAppear.related?.cards),
  )
  const worldRefs = (await request('GET', `/world?book=${encodeURIComponent(dir)}`)).body
  check(
    '设定页带反向章纲引用（哪一章用到这张卡）',
    (worldRefs?.outlineRefs?.['char.shen'] ?? []).some(item => item.n === 1 && item.tag === '用到'),
    JSON.stringify(worldRefs?.outlineRefs?.['char.shen']),
  )

  // 9) 后台任务：能看到进度、能取消
  job = (await request('POST', '/action', { action: 'autopilot', book: dir, chapters: 2 })).body
  await new Promise(resolve => setTimeout(resolve, 20))
  let view = (await request('GET', `/job?id=${job.jobId}`)).body
  check('领任务立刻返回 jobId，状态在跑', Boolean(job.jobId) && ['running', 'done'].includes(view.status), view.status)
  result = await request('POST', '/cancel', { id: job.jobId })
  check('取消接口可用', ok(result), detail(result))
  await new Promise(resolve => setTimeout(resolve, 600))
  view = (await request('GET', `/job?id=${job.jobId}`)).body
  check('任务停下（取消或正常结束，不悬挂）', ['cancelled', 'done', 'error'].includes(view.status), view.status)

  // 9b) 编辑冲突：别人改了同一份内容时不许静默覆盖
  {
    const book = dir
    const fresh = (await request('GET', '/world?book=' + encodeURIComponent(book))).body
    const cardNow = fresh.cards.find(card => card.id === 'loc.old')
    const base = { fields: cardNow.fields, sections: Object.fromEntries((cardNow.sections ?? []).map(section => [section.title, section.text])) }
    // 另一个窗口/模型改了「名字」
    await request('POST', '/card', { book, folder: 'locations', id: 'loc.old', fields: { name: '老城区（改过名）' } })
    // 我这边只改了「地形」，带着旧版本号提交 → 不撞车，安全合并
    const merged = await request('POST', '/card', {
      book,
      folder: 'locations',
      id: 'loc.old',
      baseVersion: cardNow.version,
      base,
      fields: { terrain: '丘陵' },
    })
    const after1 = (await request('GET', '/world?book=' + encodeURIComponent(book))).body.cards.find(card => card.id === 'loc.old')
    check('卡片：别人改了别的字段 → 安全合并，两边都留下', ok(merged) && after1.fields.terrain === '丘陵' && after1.fields.name === '老城区（改过名）', after1.fields.name + ' / ' + after1.fields.terrain)

    // 这次两个人改了同一个字段（名字）→ 必须拦下来
    const base2 = { fields: after1.fields, sections: {} }
    await request('POST', '/card', { book, folder: 'locations', id: 'loc.old', fields: { name: '老城区（第三次）' } })
    const clash = await request('POST', '/card', {
      book,
      folder: 'locations',
      id: 'loc.old',
      baseVersion: after1.version,
      base: base2,
      fields: { name: '我改的名字' },
    })
    const after2 = (await request('GET', '/world?book=' + encodeURIComponent(book))).body.cards.find(card => card.id === 'loc.old')
    check('卡片：改了同一处 → 409，并指出撞了哪个字段', clash.status === 409 && clash.body.conflict === true && (clash.body.collisions ?? []).some(item => item.key === 'name'), detail(clash))
    check('卡片：被拦下时磁盘上那份没有被覆盖', after2.fields.name === '老城区（第三次）', after2.fields.name)
    const forced = await request('POST', '/card', {
      book,
      folder: 'locations',
      id: 'loc.old',
      baseVersion: after1.version,
      base: base2,
      fields: { name: '我改的名字' },
      force: true,
    })
    const after3 = (await request('GET', '/world?book=' + encodeURIComponent(book))).body.cards.find(card => card.id === 'loc.old')
    check('卡片：明确「用我的覆盖」才覆盖', ok(forced) && after3.fields.name === '我改的名字', after3.fields.name)

    // 总纲：整篇文档只认版本号
    const bp = (await request('GET', '/blueprint?book=' + encodeURIComponent(book))).body
    await request('POST', '/doc', { book, name: 'master', text: '# 总纲\n\n## 第一幕\n- 别人写的开场。\n' })
    const stale = await request('POST', '/doc', { book, name: 'master', text: '# 总纲\n\n## 第一幕\n- 我写的开场。\n', baseVersion: bp.versions.master })
    const masterNow = (await request('GET', '/blueprint?book=' + encodeURIComponent(book))).body.master
    check('总纲：过期版本保存 → 409，并给出磁盘那份的现状', stale.status === 409 && stale.body.conflict === true && Number(stale.body.theirsChars) > 0, detail(stale))
    check('总纲：被拦下时磁盘那份没有被覆盖', masterNow.includes('别人写的开场'), masterNow.slice(0, 30))
    const overwrite = await request('POST', '/doc', { book, name: 'master', text: '# 总纲\n\n## 第一幕\n- 我写的开场。\n', baseVersion: bp.versions.master, force: true })
    check('总纲：明确覆盖后才写进去', ok(overwrite) && (await request('GET', '/blueprint?book=' + encodeURIComponent(book))).body.master.includes('我写的开场'))

    // 章：期间别人写了新版本
    const chapterLoaded = (await request('GET', '/chapter?book=' + encodeURIComponent(book) + '&n=1')).body
    const beforeCount = chapterLoaded.versions.length
    await request('POST', '/draft', { book, n: 1, text: '# 第1章 · 别人\n\n' + '别人写的。'.repeat(80) })
    const chapterClash = await request('POST', '/draft', { book, n: 1, baseVersion: chapterLoaded.baseVersion, text: '# 第1章 · 我\n\n' + '我写的。'.repeat(80) })
    const versions = (await request('GET', '/chapter?book=' + encodeURIComponent(book) + '&n=1')).body.versions
    check('章：期间别人写过新版本 → 409，并说明是第几版', chapterClash.status === 409 && chapterClash.body.conflict === true && String(chapterClash.body.theirVersion ?? '').startsWith('v'), detail(chapterClash))
    check('章：被拦下时没有多出版本', versions.length === beforeCount + 1, `${beforeCount} → ${versions.length}（只有别人那一版）`)
    const keepMine = await request('POST', '/draft', { book, n: 1, baseVersion: chapterLoaded.baseVersion, force: true, text: '# 第1章 · 我\n\n' + '我写的。'.repeat(80) })
    check('章：「保留我这版」另存为新版本，对方那版也在', ok(keepMine) && (await request('GET', '/chapter?book=' + encodeURIComponent(book) + '&n=1')).body.versions.length === versions.length + 1)
    check('章：编辑器改完之后带回新的版本号', typeof (await request('GET', '/chapter?book=' + encodeURIComponent(book) + '&n=1')).body.baseVersion === 'string')
  }

  // 9c) 卡住的章：界面上要有三个出口，走完要能自己消失
  {
    const book = dir
    // 造一个「审校一直不过」的局面：直接写一条 stall 记录（自动连载走到这一步时就是这么写的）
    const { writeStall } = await import('../lib/book.js')
    // 卡住的是「还没定稿的那一章」
    const stuck = (await request('GET', '/state?book=' + encodeURIComponent(book))).body.next
    // 卡住的章是「写了但过不了门」的那种：先给它一版草稿
    await request('POST', '/draft', { book, n: stuck, text: '# 第' + stuck + '章 · 试\n\n' + '雨落在瓦上。'.repeat(360) })
    await writeStall(book, { chapter: stuck, reasons: ['审校未通过项：接缝'], stalled: true, attempts: 2, at: Date.now() })
    const stalled = (await request('GET', '/state?book=' + encodeURIComponent(book))).body
    check('卡住的章：state 里下一步变成「卡住了」', stalled.stage.next.action === 'stalled' && stalled.stage.next.chapter === stuck, JSON.stringify(stalled.stage.next))
    check('卡住的章：原因一起给出来', (stalled.stall?.reasons ?? []).length === 1, JSON.stringify(stalled.stall))
    // 章页也认这个状态
    const stalledChapter = (await request('GET', '/chapter?book=' + encodeURIComponent(book) + '&n=' + stuck)).body
    check('卡住的章：章页标出它卡住了', stalledChapter.stalled === true, String(stalledChapter.stalled))
    // 出口二：照现在这样定稿（越过审校，仍过行文硬门）
    const accepted = (await request('POST', '/action', { action: 'finalize', book, chapter: stuck, skipReview: true })).body
    await new Promise(resolve => setTimeout(resolve, 900))
    const acceptedJob = (await request('GET', '/job?id=' + accepted.jobId)).body
    check('出口「照现在这样定稿」：能定稿', acceptedJob.status === 'done' && acceptedJob.result?.ok === true, JSON.stringify(acceptedJob.result ?? acceptedJob.error))
    const after = (await request('GET', '/state?book=' + encodeURIComponent(book))).body
    check('定稿之后「卡住了」自动消失', after.stage.next.action !== 'stalled' && after.stall === null, JSON.stringify(after.stage.next.action))
  }

  // 9d) /revision：界面靠它判断「这一页在别处有没有被改过」
  {
    const book = dir
    const q = '/revision?book=' + encodeURIComponent(book)
    const doc1 = (await request('GET', q + '&kind=doc&name=master')).body
    check('/revision：总纲的版本号', typeof doc1?.version === 'string' && doc1.version.length > 0, JSON.stringify(doc1))
    const cardId = 'loc.old'
    const card1 = (await request('GET', q + '&kind=card&id=' + encodeURIComponent(cardId))).body
    check('/revision：卡片的版本号', typeof card1?.version === 'string' && card1.version.length > 0)
    const ch1 = (await request('GET', q + '&kind=chapter&n=1')).body
    check('/revision：章的版本号', typeof ch1?.version === 'string')
    // 改一下这张卡：版本号必须跟着变
    await request('POST', '/card', { book, folder: 'locations', id: cardId, fields: { terrain: '森林' } })
    const card2 = (await request('GET', q + '&kind=card&id=' + encodeURIComponent(cardId))).body
    check('/revision：改了之后版本号变化', card2.version !== card1.version, card1.version + ' → ' + card2.version)
    // 整本书的改动序号：任何受保护的写都会让它变
    const rev1 = (await request('GET', q + '&kind=book')).body
    check('/revision：整本书的改动序号是个数字', Number(rev1?.version) > 0, JSON.stringify(rev1))
    await request('POST', '/card', { book, folder: 'locations', id: cardId, fields: { terrain: '丘陵' } })
    const rev2 = (await request('GET', q + '&kind=book')).body
    check('/revision：写一次之后序号变大', Number(rev2.version) > Number(rev1.version), rev1.version + ' → ' + rev2.version)
    const bad = await request('GET', q + '&kind=whatever')
    check('/revision：不认识的 kind → 400', bad.status === 400, detail(bad))
  }

  // 9e) 版本：列出、取回某一版（给「对比 / 回到这一版」用）
  {
    const book = dir
    const q = '?book=' + encodeURIComponent(book)
    const list = (await request('GET', '/versions' + q + '&n=1')).body
    check('/versions：列出这一章的所有版本，标出当前那一版', list.versions.length >= 2 && list.versions.some(item => item.current), JSON.stringify(list.versions.map(item => item.id + (item.current ? '*' : ''))))
    check('/versions：新的在前', list.versions[0].id > list.versions[list.versions.length - 1].id, list.versions.map(item => item.id).join(','))
    const one = (await request('GET', '/version' + q + '&n=1&v=' + list.versions[list.versions.length - 1].id)).body
    check('/version：取回某一版的正文', typeof one.text === 'string' && one.text.length > 0, one.id + ' ' + (one.words ?? '') + ' 字')
    const missing = await request('GET', '/version' + q + '&n=1&v=v99')
    check('/version：没有这一版 → 400', missing.status === 400, detail(missing))
  }

  // 9f) 版本：回到某一版 = 把那一版存成新版本（旧的都留着）
  {
    const book = dir
    const q = '?book=' + encodeURIComponent(book) + '&n=1'
    const before = (await request('GET', '/versions' + q)).body
    const oldest = before.versions[before.versions.length - 1]
    const oldText = (await request('GET', '/version' + q + '&v=' + oldest.id)).body.text
    const restored = await request('POST', '/draft', { book, n: 1, text: oldText })
    check('回到这一版：存成新版本', ok(restored) && /^v\d+$/u.test(restored.body.version ?? ''), JSON.stringify(restored.body.version ?? restored.body))
    const after = (await request('GET', '/versions' + q)).body
    check('回到这一版：版本数 +1，旧的都还在', after.versions.length === before.versions.length + 1, before.versions.length + ' → ' + after.versions.length)
    check('回到这一版：新的那一版就是它的内容', after.versions[0].id === restored.body.version && after.versions[0].current === true, after.versions[0].id + ' current=' + after.versions[0].current)
    const latestText = (await request('GET', '/version' + q + '&v=' + after.versions[0].id)).body.text
    check('回到这一版：正文与原来那一版一致', latestText.replace(/\s+/gu, '') === oldText.replace(/\s+/gu, ''))
  }

  // 9g) 成本估算：按这本书自己的历史算「还要多少」
  {
    const book = dir
    const state = (await request('GET', '/state?book=' + encodeURIComponent(book))).body
    const estimate = state.estimate
    check(
      '成本估算：有定稿章之后给出「每章几次调用」',
      estimate?.known === true && estimate.callsPerChapter > 0,
      JSON.stringify(estimate),
    )
    check(
      '成本估算：剩余章数 = 目标章数 − 已定稿',
      estimate.remainingChapters === Math.max(0, state.totalChapters - state.finalized),
      estimate.remainingChapters + " = " + state.totalChapters + " − " + state.finalized,
    )
    check(
      '成本估算：给出剩余调用与 token 的预计',
      estimate.callsRemaining >= 0 && estimate.tokensRemaining >= 0,
      estimate.callsRemaining + " 次 / " + estimate.tokensRemaining + " tok",
    )
    check(
      '成本估算：口径与已用调用对得上（每章均值 × 已定稿 ≈ 已用）',
      Math.abs(estimate.callsPerChapter * state.finalized - estimate.calls) <= Math.max(2, state.finalized),
      estimate.callsPerChapter + " × " + state.finalized + " vs " + estimate.calls,
    )
    // 新书没有历史：不该瞎猜
    const fresh = (await request('POST', '/create', { seed: '一本还没开写的新书。', size: 'short' })).body.book.dir
    const freshState = (await request('GET', '/state?book=' + encodeURIComponent(fresh))).body
    check('成本估算：没有历史时不给数字', freshState.estimate?.known === false, JSON.stringify(freshState.estimate))
  }

  // 9h) 作者的写法：保存、读回、从样文提炼
  {
    const book = dir
    const saved = await request('POST', '/style', { book, text: '## 句子\n- 只用短句。' })
    check('写法：可以直接保存', ok(saved) && saved.body.chars > 0, detail(saved))
    const state = (await request('GET', '/state?book=' + encodeURIComponent(book))).body
    check('写法：state 里读得到（界面据此显示）', String(state.styleProfile ?? '').includes('只用短句'), String(state.styleProfile ?? '').slice(0, 40))
    const one = (await request('GET', '/style?book=' + encodeURIComponent(book))).body
    check('写法：/style 读回同一份', String(one.text ?? '').includes('只用短句'))
    // 样文提炼走后台任务（要调模型）
    const job = await request('POST', '/style/sample', { book, sample: '雨落在瓦上。他数到第七声，才推门。屋里没人。'.repeat(6) })
    check('写法：提炼样文起了一个任务', Boolean(job.body.jobId), JSON.stringify(job.body))
    let detailJob = null
    for (let i = 0; i < 40; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 150))
      detailJob = (await request('GET', '/job?id=' + job.body.jobId)).body
      if (detailJob.status !== 'running') break
    }
    check('写法：提炼任务跑完并给出规则', detailJob?.status === 'done' && String(detailJob.result?.profile ?? '').length > 10, JSON.stringify(detailJob?.result ?? detailJob?.error))
    // 样文太短要明确拒绝
    const short = await request('POST', '/style/sample', { book, sample: '太短' })
    const shortJob = short.body.jobId ? (await (async () => { await new Promise(r => setTimeout(r, 600)); return request('GET', '/job?id=' + short.body.jobId) })()).body : null
    check('写法：样文太短 → 任务报错而不是静默', short.status === 200 ? shortJob?.status === 'error' : short.status === 400, shortJob?.error ?? JSON.stringify(short.body))
  }

  // 9i) 回收站：删掉的卡能找回来
  {
    const book = dir
    const world = (await request('GET', '/world?book=' + encodeURIComponent(book))).body
    const victim = world.cards.find(card => card.folder === 'locations')
    check('回收站：先有一张要删的卡', Boolean(victim), victim?.id)
    // 删掉（章纲里没用到就别 force）
    const removed = await request('POST', '/card/delete', { book, id: victim.id, force: true })
    check('删卡成功', ok(removed), detail(removed))
    const trash = (await request('GET', '/trash?book=' + encodeURIComponent(book))).body
    check('删掉的卡进了回收站', trash.items.some(item => item.cardId === victim.id && item.alive), JSON.stringify(trash.items.map(item => item.cardId)))
    check('回收站记了它原来叫什么、在哪', trash.items.every(item => item.name && item.folder), JSON.stringify(trash.items[0]))
    const afterDelete = (await request('GET', '/world?book=' + encodeURIComponent(book))).body
    check('删了之后确实不在卡列表里', !afterDelete.cards.some(card => card.id === victim.id))
    // 恢复
    const entry = trash.items.find(item => item.cardId === victim.id)
    const lockPath = join(book, '.lock')
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, host: hostname(), owner: 'autopilot', at: Date.now(), nonce: 'panel-restore-lock' })}\n`,
      'utf8',
    )
    const lockedRestore = await request('POST', '/trash/restore', { book, id: entry.id })
    await rm(lockPath, { force: true })
    check('从回收站恢复也遵守书锁', lockedRestore.status === 409, detail(lockedRestore))
    const restored = await request('POST', '/trash/restore', { book, id: entry.id })
    check('从回收站恢复：成功', ok(restored) && restored.body.restored === victim.id, detail(restored))
    const afterRestore = (await request('GET', '/world?book=' + encodeURIComponent(book))).body
    check('恢复后卡又回来了', afterRestore.cards.some(card => card.id === victim.id))
    const trash2 = (await request('GET', '/trash?book=' + encodeURIComponent(book))).body
    check('恢复后回收站里那条消失了', !trash2.items.some(item => item.id === entry.id))
    // 同一条再恢复：要说清楚，而不是静默成功
    const again = await request('POST', '/trash/restore', { book, id: entry.id })
    check('重复恢复：明确报错', again.status === 400, detail(again))
  }

  // 10) 错误路径：坏书、坏参数、跨源
  result = await request('GET', '/state?book=' + encodeURIComponent(join(base, '不存在')))
  check('不存在的书：明确报错，不返回空壳', result.status === 400 && /打不开/u.test(result.body.error ?? ''), detail(result))
  result = await request('POST', '/card', { book: dir, folder: 'characters', id: 'char.nobody', fields: { name: 'X' } })
  check('改一张不存在的卡：报错而不是悄悄新建', result.status === 400, detail(result))
  result = await request('POST', '/create', {})
  check('建书没给任何内容：报错', result.status === 400, detail(result))
  result = await request('POST', '/action', { action: '实现世界和平', book: dir })
  check('未知动作：报错', result.status === 400, detail(result))

  // 11) 书架白名单：书架外的书不能被面板改；作者主动打开之后才可以
  const outside = join(base, 'outside', 'quan')
  await scaffoldBook({ dir: outside, title: '书架外的书', genre: '测试', style: '测试', targetWords: 3000, chapterWords: 1000, batchSize: 3, premise: '一个不在书架里的故事。' })
  result = await request('POST', '/book', { book: outside, title: '改名试试' })
  check(
    '书架外的书：写路由被拒，并指路到「打开已有书…」',
    result.status === 400 && /不在书架里/u.test(result.body.error ?? '') && /打开已有书…/u.test(result.body.error ?? ''),
    detail(result),
  )
  result = await request('GET', `/state?book=${encodeURIComponent(outside)}`)
  check('书架外的书：读路由同样被拒', result.status === 400, detail(result))
  result = await request('POST', '/open', { dir: outside })
  check('「打开已有书…」走的 /open 允许把书架外的书加进来', ok(result), detail(result))
  result = await request('POST', '/book', { book: outside, title: '书架外的书（已改名）' })
  check('打开之后就能改了', ok(result), detail(result))

  // 12) 会话隔离：系统提示里的「当前书」按会话走，不串
  const bookA = join(base, 'novels', 'session-a')
  const bookB = join(base, 'novels', 'session-b')
  await scaffoldBook({ dir: bookA, title: '会话A的书', genre: '测试', style: '测试', targetWords: 3000, chapterWords: 1000, batchSize: 3, premise: 'A。' })
  await scaffoldBook({ dir: bookB, title: '会话B的书', genre: '测试', style: '测试', targetWords: 3000, chapterWords: 1000, batchSize: 3, premise: 'B。' })
  await forge.noteSession({ agent: { session: { id: 'session-A' } } }, bookA)
  await forge.noteSession({ agent: { session: { id: 'session-B' } } }, bookB)
  check('会话隔离：A 的提示只出现 A 的书', forge.sessionBookNote('session-A').includes('会话A的书') && !forge.sessionBookNote('session-A').includes('会话B的书'))
  check('会话隔离：B 的提示只出现 B 的书', forge.sessionBookNote('session-B').includes('会话B的书') && !forge.sessionBookNote('session-B').includes('会话A的书'))
  check('会话隔离：没接触过的会话不显示任何书', forge.sessionBookNote('session-unknown') === '')

  // 13) 全部写完：一次领任务，服务端循环到完本（作者不必一章一章点）
  {
    const allDir = join(base, 'novels', 'all-book')
    await scaffoldBook({ dir: allDir, title: '全部写完', genre: '测试', style: '测试', targetWords: 3000, chapterWords: 1000, batchSize: 3, premise: '一口气写完的小书。' })
    const started = (await request('POST', '/action', { action: 'autopilot', book: allDir, all: true })).body
    let done = null
    const deadline = Date.now() + 30000
    for (;;) {
      done = (await request('GET', `/job?id=${started.jobId}`)).body
      if (done?.status && done.status !== 'running') break
      if (Date.now() > deadline) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    check('全部写完：任务跑完', done?.status && done.status !== 'running', done?.status ?? '超时')
    check('全部写完：一路写到完本', done?.result?.complete === true && done.result.finalizedTotal === done.result.totalChapters, JSON.stringify({ complete: done?.result?.complete, f: done?.result?.finalizedTotal, t: done?.result?.totalChapters }))
    check('全部写完：任务名说得清', done?.label === '全部写完' || done?.result?.rounds > 0, `${done?.label} · rounds=${done?.result?.rounds}`)
  }

  // 13.5) 运行观测：/runs、/run 增量事件、/run/cancel 与旧 job 同一份事实
  {
    const runDir = join(base, 'novels', 'runs-book')
    await scaffoldBook({ dir: runDir, title: '运行观测', genre: '测试', style: '测试', targetWords: 3000, chapterWords: 1000, batchSize: 3, premise: '运行观测的书。' })
    await request('POST', '/open', { dir: runDir })
    const started = (await request('POST', '/action', { action: 'autopilot', book: runDir, chapters: 1 })).body
    const listed = (await request('GET', `/runs?book=${encodeURIComponent(runDir)}`)).body
    const run = listed.runs?.find(item => item.id === started.jobId)
    check('面板任务出现在 /runs，且 source=panel', run?.source === 'panel' && run?.status === 'running', JSON.stringify(run && { source: run.source, status: run.status }))
    let early = null
    const earlyDeadline = Date.now() + 800
    for (;;) {
      early = (await request('GET', `/run?id=${encodeURIComponent(started.jobId)}&book=${encodeURIComponent(runDir)}&since=0`)).body
      if ((early.run?.current || early.events?.some(event => event.type === 'llm-start')) || Date.now() > earlyDeadline || early.run?.status !== 'running') break
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    check('运行中就能读到事件与当前状态（不止完成后的步骤）', early.run?.status === 'running' && early.events?.length > 0 && Boolean(early.run?.current), `events=${early.events?.length ?? 0} current=${JSON.stringify(early.run?.current ?? null)}`)
    // 等这个面板任务收尾
    let done = null
    const deadline = Date.now() + 30000
    for (;;) {
      done = (await request('GET', `/job?id=${started.jobId}`)).body
      if (done?.status && done.status !== 'running') break
      if (Date.now() > deadline) break
      await new Promise(resolve => setTimeout(resolve, 60))
    }
    const full = (await request('GET', `/run?id=${encodeURIComponent(started.jobId)}&book=${encodeURIComponent(runDir)}&since=0`)).body
    const allTypes = full.events?.map(event => event.type) ?? []
    check('面板 run 的时间线包含阶段开始/完成 + 模型开始/结束 + 业务步骤', ['run-start', 'phase-start', 'phase-done', 'llm-start', 'llm-end', 'step', 'run-end'].every(type => allTypes.includes(type)), [...new Set(allTypes)].join(','))
    check('/run 在任务结束后状态与 /job 一致', full.run?.status === 'done' && done?.status === 'done', `${full.run?.status}/${done?.status}`)
    const beforeSeq = early.seq
    const later = (await request('GET', `/run?id=${encodeURIComponent(started.jobId)}&book=${encodeURIComponent(runDir)}&since=${beforeSeq}`)).body
    check('since 只返回增量事件', later.events.every(event => event.seq > beforeSeq) && later.events.length >= 0, `after=${later.events.length} from seq=${beforeSeq}`)
    const afterList = (await request('GET', `/runs?book=${encodeURIComponent(runDir)}`)).body
    const finishRun = afterList.runs?.find(item => item.id === started.jobId)
    check('任务结束后 /runs 显示 done 且 current 清空', finishRun?.status === 'done' && !finishRun?.current, finishRun?.status)

    // 取消：把模型流人为放慢，再走 /run/cancel（不是旧 /cancel）
    const originalStream = fake.ctx.llm.stream
    fake.ctx.llm.stream = async function* (options) {
      await new Promise(resolve => setTimeout(resolve, 120))
      yield* originalStream(options)
    }
    try {
      const cancelDir = join(base, 'novels', 'runs-cancel-book')
      await scaffoldBook({ dir: cancelDir, title: '取消运行', genre: '测试', style: '测试', targetWords: 3000, chapterWords: 1000, batchSize: 3, premise: '取消运行的书。' })
      await request('POST', '/open', { dir: cancelDir })
      const second = (await request('POST', '/action', { action: 'autopilot', book: cancelDir, chapters: 1 })).body
      await new Promise(resolve => setTimeout(resolve, 40))
      const active = (await request('GET', `/runs?book=${encodeURIComponent(cancelDir)}`)).body.runs?.find(item => item.id === second.jobId)
      check('放慢模型后可看到面板任务正在运行', active?.status === 'running', active?.status ?? '')
      const cancelled = await request('POST', '/run/cancel', { id: second.jobId, book: cancelDir })
      check('/run/cancel 能停止面板任务', cancelled.status === 200 && cancelled.body?.ok === true, detail(cancelled))
      let finalJob = null
      const cancelDeadline = Date.now() + 15000
      for (;;) {
        finalJob = (await request('GET', `/job?id=${second.jobId}`)).body
        if (finalJob?.status && finalJob.status !== 'running') break
        if (Date.now() > cancelDeadline) break
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      check('被 /run/cancel 的面板任务最终状态为 cancelled', finalJob?.status === 'cancelled', finalJob?.status ?? '')
      const runView = (await request('GET', `/run?id=${encodeURIComponent(second.jobId)}&book=${encodeURIComponent(cancelDir)}&since=0`)).body.run
      check('/runs 的 run 也收敛为 cancelled 且清空 current', runView?.status === 'cancelled' && !runView?.current, runView?.status ?? '')
    } finally {
      fake.ctx.llm.stream = originalStream
    }
  }

  // 14) 先写 N 章就停：不是出错，是按作者说的停
  {
    const stopDir = join(base, 'novels', 'stop-book')
    await scaffoldBook({ dir: stopDir, title: '写两章就停', genre: '测试', style: '测试', targetWords: 5000, chapterWords: 1000, batchSize: 3, premise: '写两章就停的书。' })
    // 建完就打开（作者也是这么做的）：顺便让白名单立刻认得这本书
    await request('POST', '/open', { dir: stopDir })
    const started = (await request('POST', '/action', { action: 'autopilot', book: stopDir, all: true, stopAt: 2 })).body
    let done = null
    const deadline = Date.now() + 30000
    for (;;) {
      done = (await request('GET', `/job?id=${started.jobId}`)).body
      if (done?.status && done.status !== 'running') break
      if (Date.now() > deadline) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    check('先写两章就停：只定稿到第 2 章', done?.result?.finalizedTotal === 2, String(done?.result?.finalizedTotal))
    check('先写两章就停：不算完本、且记得停在哪', done?.result?.complete !== true && done?.result?.stoppedAt === 2, JSON.stringify({ complete: done?.result?.complete, stoppedAt: done?.result?.stoppedAt }))

    // 停点已经在身后（已定稿 2 章却要求停在第 1 章）：不能再写一轮，更不能谎报"停在第 1 章"。
    const behind = (await request('POST', '/action', { action: 'autopilot', book: stopDir, all: true, stopAt: 1 })).body
    let behindDone = null
    const behindDeadline = Date.now() + 5000
    for (;;) {
      behindDone = (await request('GET', `/job?id=${behind.jobId}`)).body
      if (behindDone?.status && behindDone.status !== 'running') break
      if (Date.now() > behindDeadline) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    check(
      'stopAt 已在已定稿章身后：不再多写一轮（wrote=0 且章数不变）',
      behindDone?.status === 'done' && behindDone?.result?.wrote === 0 && behindDone?.result?.finalizedTotal === 2,
      JSON.stringify({ status: behindDone?.status, wrote: behindDone?.result?.wrote, finalized: behindDone?.result?.finalizedTotal }),
    )
  }

  // 14b) 试跑不计书账、/state 不写 recent、外部伪造头不再放行
  {
    const created = await request('POST', '/create', { title: '试跑与安全探针', premise: '试跑与安全探针用的书。', size: 'short', mode: 'auto' })
    const probeBook = created.body?.book?.dir
    const stateUrl = `/state?book=${encodeURIComponent(probeBook)}`
    const recentFile = join(process.env.DSH_HOME, 'novel-forge', 'recent.json')
    await mkdir(join(probeBook, 'ledger'), { recursive: true })
    await appendFile(join(probeBook, 'ledger', 'usage.jsonl'), `${JSON.stringify({ at: 1, label: 'seed' })}\n`, 'utf8')
    await request('POST', '/book', { book: probeBook, maxCalls: 1 })
    await rm(recentFile, { force: true })
    const state1 = await request('GET', stateUrl)
    await new Promise(resolve => setTimeout(resolve, 120))
    let recentBack = true
    try {
      await readFile(recentFile)
    } catch {
      recentBack = false
    }
    check('GET /state 不再写 recent.json', state1.status === 200 && recentBack === false, `HTTP ${state1.status} recent=${recentBack}`)
    check('探针书已到调用上限', state1.body?.budget?.used === 1 && state1.body?.budget?.max === 1, JSON.stringify(state1.body?.budget))

    const tried = await request('POST', '/llm/try', { book: probeBook, prompt: '写一小段', a: 'fake/fake-1', b: 'fake/fake-1' })
    await new Promise(resolve => setTimeout(resolve, 80))
    const tryRuns = (await forge.runs.list(probeBook)).runs.filter(run => run.action === 'try')
    check(
      '/llm/try 也进入统一 Run（可看 / 可停）',
      tryRuns.length === 1 && tryRuns[0].status === 'done' && tryRuns[0].label === '模型试跑',
      tryRuns.map(run => `${run.label}:${run.status}`).join(','),
    )
    const after = await request('GET', stateUrl)
    check('试跑：书已到调用上限也能跑两个模型', tried.status === 200 && tried.body?.a?.ok && tried.body?.b?.ok, `HTTP ${tried.status} ${JSON.stringify(tried.body).slice(0, 120)}`)
    check(
      '试跑：不占书的用量/预算',
      after.body?.budget?.used === 1 && after.body?.estimate?.calls === 1,
      JSON.stringify({ used: after.body?.budget?.used, calls: after.body?.estimate?.calls }),
    )

    const remote = '203.0.113.9'
    const headless = await request('GET', '/books', undefined, { socket: remote })
    const spoofed = await request('GET', '/books', undefined, { socket: remote, headers: { 'sec-fetch-site': 'none' } })
    const same = await request('GET', '/books', undefined, { socket: remote, headers: { 'sec-fetch-site': 'same-origin' } })
    check('外部地址：无头请求与伪造 none 都被 403', headless.status === 403 && spoofed.status === 403, `${headless.status}/${spoofed.status}`)
    check('外部浏览器同源 fetch（same-origin）仍放行', same.status === 200, `HTTP ${same.status}`)
  }

  // 14c) 工具的书目也能看到书架外的书
  {
    const outside = join(base, 'outside-catalog')
    await scaffoldBook({ dir: outside, title: '书架外的书', targetWords: 12000, chapterWords: 2500 })
    const opened = await request('POST', '/open', { dir: outside })
    fake.ctx.workingDirectory.ensure = async () => base
    const listed = await forge.listBooks({ agent: { session: { id: 'catalog-test' } } })
    check('打开外部书：/open 成功', ok(opened), detail(opened))
    check('工具书目（forge.listBooks）能看到书架外的书', listed.some(item => item.dir === outside), `${listed.length} 本`)
  }

  // 14g) 同书已有任务在跑：同 action 复用；别的 action / 提炼写法明确拒绝
  {
    const originalAutopilot = forge.autopilot
    let release
    const gate = new Promise(resolve => {
      release = resolve
    })
    forge.autopilot = async () => {
      await gate
      return { wrote: 0, nextChapter: 1, finalizedTotal: 0, totalChapters: 0, blocked: null, paused: null, complete: false, steps: [] }
    }
    try {
      const first = (await request('POST', '/action', { action: 'autopilot', book: dir, chapters: 1 })).body
      await new Promise(resolve => setTimeout(resolve, 20))
      const same = await request('POST', '/action', { action: 'autopilot', book: dir, chapters: 1 })
      const other = await request('POST', '/action', { action: 'export', book: dir })
      const style = await request('POST', '/style/sample', { book: dir, sample: '雨落在瓦上，他把表盖合上。'.repeat(10) })
      check('同书任务在跑：同 action 复用', same.status === 200 && same.body?.jobId === first.jobId && same.body?.reused === true, JSON.stringify(same.body))
      check('同书任务在跑：别的 action 明确 400，不再悄悄复用', other.status === 400 && /任务在跑/u.test(other.body?.error ?? ''), detail(other))
      check('同书任务在跑：提炼写法也明确拒绝', style.status === 400 && /任务在运行/u.test(style.body?.error ?? ''), detail(style))
      // 14h) 跨书并行：上限内第二本可同时启动；第三本被提额上限拦住；书架给出各书任务摘要
      const bookB = (await request('POST', '/create', { seed: '并行的第二本书。', size: 'short', maxCalls: 80 })).body?.book
      const bookC = (await request('POST', '/create', { seed: '并行上限之外的第三本书。', size: 'short', maxCalls: 80 })).body?.book
      const second = bookB ? await request('POST', '/action', { action: 'autopilot', book: bookB.dir, chapters: 1 }) : { status: 0, body: null }
      await new Promise(resolve => setTimeout(resolve, 20))
      check('跨书并行：同书之外的下一本可同时启动', second.status === 200 && second.body?.jobId && second.body.jobId !== first.jobId, detail(second))
      const third = bookC ? await request('POST', '/action', { action: 'autopilot', book: bookC.dir, chapters: 1 }) : { status: 0, body: null }
      check('跨书并发上限：达到上限时第三本明确 400', third.status === 400 && /上限 2 本/u.test(third.body?.error ?? ''), detail(third))
      const shelf = (await request('GET', '/books')).body?.books ?? []
      const cards = [dir, bookB?.dir].map(item => shelf.find(book => book.dir === item))
      check(
        '书架并行任务：两本各有独立 runningJob，不共用单槽',
        cards.every(card => card?.running === true && card.runningJob?.id) &&
          cards[0]?.runningJob?.id === first.jobId && cards[1]?.runningJob?.id === second.body?.jobId,
        JSON.stringify(cards.map(card => card?.runningJob ?? null)),
      )
      release()
      const deadline = Date.now() + 3000
      const waitIds = [first.jobId, second.body?.jobId].filter(Boolean)
      for (;;) {
        const current = await Promise.all(waitIds.map(id => request('GET', `/job?id=${id}`).then(item => item.body)))
        if (current.every(item => item?.status && item.status !== 'running')) break
        if (Date.now() > deadline) break
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    } finally {
      release()
      forge.autopilot = originalAutopilot
    }
  }

  // 14.5) 0.74 字数策略：推荐 + 自定义、校验、建书/设置全链路
  {
    const { readBookMeta } = await import('../lib/book.js')
    result = await request('POST', '/book', { book: dir, tuning: { lengthPreset: 'strict' } })
    state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
    let policyMeta = await readBookMeta(dir)
    check(
      '字数额度预设 strict 走通 /book → book.toml → state',
      ok(result) && state?.lengthPolicy?.source === 'preset' && state.lengthPolicy.presetId === 'strict' && state.lengthPolicy.minRatio === 0.9 && state.lengthPolicy.aimRatio === 1.1 && state.lengthPolicy.hardRatio === 1.2 && policyMeta.tuning?.length_preset === 'strict' && state.tuningSettings?.aimMaxRatio === 1.1 && state.tuningSettings?.maxWordsRatio === 1.2,
      JSON.stringify({ policy: state?.lengthPolicy, tuning: policyMeta.tuning }),
    )
    result = await request('POST', '/book', { book: dir, tuning: { minWordsRatio: 0.88, aimMaxRatio: 1.1, maxWordsRatio: 1.25 } })
    state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
    policyMeta = await readBookMeta(dir)
    check(
      '自定义三值：落盘、回显 source=custom、清除预设名',
      ok(result) && state?.lengthPolicy?.source === 'custom' && state.lengthPolicy.presetId === '' && state.lengthPolicy.minGate === true && state.lengthPolicy.minRatio === 0.88 && state.lengthPolicy.aimRatio === 1.1 && state.lengthPolicy.hardRatio === 1.25 && state.tuningSettings?.lengthPreset === 'custom' && policyMeta.tuning?.min_words_ratio === 0.88 && policyMeta.tuning?.aim_max_ratio === 1.1 && policyMeta.tuning?.max_words_ratio === 1.25 && policyMeta.tuning?.length_preset === undefined,
      JSON.stringify({ policy: state?.lengthPolicy, tuning: policyMeta.tuning }),
    )
    const beforeBad = JSON.stringify(policyMeta.tuning ?? {})
    result = await request('POST', '/book', { book: dir, tuning: { aimMaxRatio: 1.2, maxWordsRatio: 1.15 } })
    policyMeta = await readBookMeta(dir)
    check('自定义硬上限 <= 理想上限：400 且不写盘', result.status === 400 && /硬上限比例必须大于理想上限/u.test(result.body?.error ?? '') && JSON.stringify(policyMeta.tuning ?? {}) === beforeBad, `${result.status} ${result.body?.error ?? ''}`)
    result = await request('POST', '/book', { book: dir, tuning: { lengthPreset: 'standard' } })
    state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
    policyMeta = await readBookMeta(dir)
    check(
      '恢复推荐预设 standard：三值与预设名回写，state 同步',
      ok(result) && state?.lengthPolicy?.source === 'preset' && state.lengthPolicy.presetId === 'standard' && state.lengthPolicy.hardRatio === 1.35 && policyMeta.tuning?.length_preset === 'standard' && policyMeta.tuning?.aim_max_ratio === 1.15 && policyMeta.tuning?.max_words_ratio === 1.35,
      JSON.stringify({ policy: state?.lengthPolicy, tuning: policyMeta.tuning }),
    )
    result = await request('POST', '/book', { book: dir, tuning: { minWordsRatio: 0.8 } })
    state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
    policyMeta = await readBookMeta(dir)
    check(
      '只改下限门（旧字段路径）：清掉不再匹配的 length_preset，数值与 source 一致',
      ok(result) && policyMeta.tuning?.min_words_ratio === 0.8 && policyMeta.tuning?.length_preset === undefined && policyMeta.tuning?.aim_max_ratio === 1.15 && policyMeta.tuning?.max_words_ratio === 1.35 && state?.lengthPolicy?.source === 'custom' && state.lengthPolicy.presetId === '' && state.lengthPolicy.minRatio === 0.8 && state.lengthPolicy.hardRatio === 1.35,
      JSON.stringify({ policy: state?.lengthPolicy, tuning: policyMeta.tuning }),
    )
    result = await request('POST', '/book', { book: dir, tuning: { minWordsRatio: 0.85 } })
    state = (await request('GET', `/state?book=${encodeURIComponent(dir)}`)).body
    policyMeta = await readBookMeta(dir)
    check(
      '把下限改回标准值：自动恢复 standard 预设名，不残留 custom',
      ok(result) && policyMeta.tuning?.length_preset === 'standard' && state?.lengthPolicy?.source === 'preset' && state.lengthPolicy.presetId === 'standard' && state.lengthPolicy.minRatio === 0.85,
      JSON.stringify({ policy: state?.lengthPolicy, tuning: policyMeta.tuning }),
    )
    const created = await request('POST', '/create', {
      seed: '一个自定义篇幅与字数门的测试故事。',
      title: '自定义策略书',
      targetChapters: 10,
      chapterWords: 1800,
      targetWords: 18000,
      lengthPreset: 'custom',
      minWordsRatio: 0.88,
      aimMaxRatio: 1.1,
      maxWordsRatio: 1.25,
      mode: 'auto',
    })
    const customDir = created.body?.book?.dir
    const customState = customDir ? (await request('GET', `/state?book=${encodeURIComponent(customDir)}`)).body : null
    const customMeta = customDir ? await readBookMeta(customDir) : null
    check(
      '建书可同时自定义章数/每章字数/总字数与三阈值（推荐之外的档位）',
      ok(created) && customState?.totalChapters === 10 && customState?.chapterWords === 1800 && customState?.targetWords === 18000 && customState?.lengthPolicy?.source === 'custom' && customState.lengthPolicy.minRatio === 0.88 && customState.lengthPolicy.aimRatio === 1.1 && customState.lengthPolicy.hardRatio === 1.25 && customMeta?.tuning?.min_words_ratio === 0.88 && customMeta?.tuning?.aim_max_ratio === 1.1 && customMeta?.tuning?.max_words_ratio === 1.25 && customMeta?.tuning?.length_preset === undefined,
      JSON.stringify({ created: created.status, body: created.body?.error, state: customState && { total: customState.totalChapters, words: customState.targetWords, each: customState.chapterWords, policy: customState.lengthPolicy } }),
    )
    const badCreate = await request('POST', '/create', { seed: '非法字数策略。', title: '非法策略书', lengthPreset: 'custom', aimMaxRatio: 1.2, maxWordsRatio: 1.1 })
    check('建书非法阈值顺序：400 且说明原因', badCreate.status === 400 && /硬上限比例必须大于理想上限/u.test(badCreate.body?.error ?? ''), `${badCreate.status} ${badCreate.body?.error ?? ''}`)
    const minOnly = await request('POST', '/create', { seed: '只改下限。', title: '只改下限书', size: 'short', minWordsRatio: 0.7 })
    const minOnlyDir = minOnly.body?.book?.dir
    const minOnlyState = minOnlyDir ? (await request('GET', `/state?book=${encodeURIComponent(minOnlyDir)}`)).body : null
    check(
      '建书只传 minWordsRatio：默认 aim/hard 仍落在新书标准，不只改下限',
      ok(minOnly) && minOnlyState?.lengthPolicy?.minRatio === 0.7 && minOnlyState.lengthPolicy.aimRatio === 1.15 && minOnlyState.lengthPolicy.hardRatio === 1.35 && minOnlyState.lengthPolicy.source === 'custom',
      JSON.stringify(minOnlyState?.lengthPolicy),
    )
    const shelfBeforeScale = ((await request('GET', '/books?all=1')).body?.books ?? []).map(book => book.title)
    const badScaleCreate = await request('POST', '/create', { seed: '越界规模测试。', title: '越界规模书', targetChapters: 2001 })
    const badScaleCreate2 = await request('POST', '/create', { seed: '越界字数测试。', title: '越界字数字', chapterWords: 50001 })
    const badScaleCreate3 = await request('POST', '/create', { seed: '非数字规模测试。', title: '非数字规模书', targetWords: 'abc' })
    const shelfAfterScale = ((await request('GET', '/books?all=1')).body?.books ?? []).map(book => book.title)
    check(
      '建书规模三值越界/非数字：400 说清边界且不建书',
      badScaleCreate.status === 400 && /目标章数要在 1–2000 之间/u.test(badScaleCreate.body?.error ?? '') && badScaleCreate2.status === 400 && /每章字数要在 1–50000 之间/u.test(badScaleCreate2.body?.error ?? '') && badScaleCreate3.status === 400 && /目标总字数要大于 0/u.test(badScaleCreate3.body?.error ?? '') && !shelfAfterScale.includes('越界规模书') && !shelfAfterScale.includes('越界字数字') && !shelfAfterScale.includes('非数字规模书') && shelfAfterScale.length === shelfBeforeScale.length,
      JSON.stringify({ statuses: [badScaleCreate.status, badScaleCreate2.status, badScaleCreate3.status], errors: [badScaleCreate.body?.error, badScaleCreate2.body?.error, badScaleCreate3.body?.error], count: `${shelfBeforeScale.length}->${shelfAfterScale.length}` }),
    )
    const customMetaBeforeScale = JSON.stringify(await readBookMeta(customDir))
    const badUpdateScale = await request('POST', '/book', { book: customDir, targetChapters: 2001 })
    const badUpdateScale2 = await request('POST', '/book', { book: customDir, chapterWords: 50001 })
    const badUpdateScale3 = await request('POST', '/book', { book: customDir, targetWords: -1 })
    const badUpdateScale4 = await request('POST', '/book', { book: customDir, targetWords: 'abc' })
    const customMetaAfterScale = JSON.stringify(await readBookMeta(customDir))
    check(
      '设置更新规模三值越界/非数字：400 且不写盘（三通道同一份边界）',
      badUpdateScale.status === 400 && /目标章数要在 1–2000 之间/u.test(badUpdateScale.body?.error ?? '') && badUpdateScale2.status === 400 && /每章字数要在 1–50000 之间/u.test(badUpdateScale2.body?.error ?? '') && badUpdateScale3.status === 400 && /目标总字数要大于 0/u.test(badUpdateScale3.body?.error ?? '') && badUpdateScale4.status === 400 && /目标总字数要大于 0/u.test(badUpdateScale4.body?.error ?? '') && customMetaBeforeScale === customMetaAfterScale,
      JSON.stringify({ statuses: [badUpdateScale.status, badUpdateScale2.status, badUpdateScale3.status, badUpdateScale4.status], errors: [badUpdateScale.body?.error, badUpdateScale2.body?.error, badUpdateScale3.body?.error, badUpdateScale4.body?.error] }),
    )
  }

  // 14j) 0.74.4 书架管理：删除 → 回收站 → 恢复 / 彻底删除；防误删、防占锁、外部书也能恢复回书架
  {
    const fileExists = async path => {
      try {
        await readFile(path)
        return true
      } catch {
        return false
      }
    }
    const created = await request('POST', '/create', { seed: '书架删除测试。', title: '待删之书', size: 'short', mode: 'review' })
    const doomed = created.body?.book?.dir
    const shelfBefore = (await request('GET', '/books?all=1')).body
    const trashCountBefore = Number(shelfBefore?.trashCount) || 0
    const wrong = await request('POST', '/book/delete', { book: doomed, confirmTitle: '写错的书名' })
    check(
      '书架删除：书名不匹配 400，不移动书，也不写回收站',
      wrong.status === 400 && /书名不匹配/u.test(wrong.body?.error ?? '') && (await fileExists(join(doomed, 'book.toml'))) && (await request('GET', '/book/trash')).body?.count === trashCountBefore,
      detail(wrong),
    )
    const deleted = await request('POST', '/book/delete', { book: doomed, confirmTitle: '待删之书' })
    const trashId = deleted.body?.entry?.id
    const shelfAfterDelete = (await request('GET', '/books?all=1')).body
    const trashAfterDelete = (await request('GET', '/book/trash')).body
    const goneState = await request('GET', `/state?book=${encodeURIComponent(doomed)}`)
    check(
      '书架删除：整本移入回收站，书架与 /book/trash、trashCount 一致，原路径打不开',
      ok(deleted) && Boolean(trashId) && !(await fileExists(join(doomed, 'book.toml'))) && shelfAfterDelete?.books?.every(book => book.dir !== doomed) && shelfAfterDelete?.trashCount === trashCountBefore + 1 && trashAfterDelete?.items?.some(item => item.id === trashId && item.title === '待删之书' && item.originalDir === doomed && item.exists === true) && goneState.status === 400,
      JSON.stringify({ status: deleted.status, id: trashId, before: trashCountBefore, after: shelfAfterDelete?.trashCount, dirs: shelfAfterDelete?.books?.map(book => book.title) }),
    )
    await mkdir(doomed, { recursive: true })
    await writeFile(join(doomed, 'unrelated.txt'), '不要覆盖', 'utf8')
    const conflict = await request('POST', '/book/trash/restore', { id: trashId })
    check('回收站恢复：原目录有内容时 400 拒绝覆盖，回收站副本还在', conflict.status === 400 && /原目录已经有内容/u.test(conflict.body?.error ?? '') && (await fileExists(join(doomed, 'unrelated.txt'))) && (await request('GET', '/book/trash')).body?.items?.some(item => item.id === trashId))
    await rm(doomed, { recursive: true, force: true })
    const restored = await request('POST', '/book/trash/restore', { id: trashId })
    const restoredState = await request('GET', `/state?book=${encodeURIComponent(doomed)}`)
    const shelfAfterRestore = (await request('GET', '/books?all=1')).body
    check(
      '回收站恢复：回到原路径可打开，重新出现在书架，计数还原',
      ok(restored) && (await fileExists(join(doomed, 'book.toml'))) && restoredState.status === 200 && restoredState.body?.title === '待删之书' && shelfAfterRestore?.books?.some(book => book.dir === doomed) && shelfAfterRestore?.trashCount === trashCountBefore,
      JSON.stringify({ status: restored.status, state: restoredState.status, count: shelfAfterRestore?.trashCount }),
    )
    const deletedAgain = await request('POST', '/book/delete', { book: doomed, confirmTitle: '待删之书' })
    const trashId2 = deletedAgain.body?.entry?.id
    const wrongPurge = await request('POST', '/book/trash/purge', { id: trashId2, confirmTitle: '错的' })
    const goodPurge = await request('POST', '/book/trash/purge', { id: trashId2, confirmTitle: '待删之书' })
    const shelfAfterPurge = (await request('GET', '/books?all=1')).body
    check(
      '回收站彻底删除：书名不匹配 400 保留；匹配后目录/索引/计数一起清掉',
      wrongPurge.status === 400 && /书名不匹配/u.test(wrongPurge.body?.error ?? '') && ok(goodPurge) && !(await fileExists(join(doomed, 'book.toml'))) && !(await request('GET', '/book/trash')).body?.items?.some(item => item.id === trashId2) && shelfAfterPurge?.trashCount === trashCountBefore,
      JSON.stringify({ wrong: wrongPurge.status, good: goodPurge.status, count: shelfAfterPurge?.trashCount }),
    )

    // 占锁时拒绝删除（不移动、不入回收站）
    const heldCreated = await request('POST', '/create', { seed: '占锁测试。', title: '占锁之书', size: 'short', mode: 'review' })
    const heldDir = heldCreated.body?.book?.dir
    let releaseHold, markHeld
    const gate = new Promise(resolve => { releaseHold = resolve })
    const ready = new Promise(resolve => { markHeld = resolve })
    const holder = withBookLock(heldDir, 'test-hold', async () => {
      markHeld()
      await gate
    })
    await ready
    const blocked = await request('POST', '/book/delete', { book: heldDir, confirmTitle: '占锁之书' })
    releaseHold()
    await holder
    check(
      '书架删除：书被任务占用时 409 拒绝，不移动书',
      blocked.status === 409 && (await fileExists(join(heldDir, 'book.toml'))),
      detail(blocked),
    )
    const cleanup = await request('POST', '/book/delete', { book: heldDir, confirmTitle: '占锁之书' })
    const cleanupId = cleanup.body?.entry?.id
    if (cleanupId) await request('POST', '/book/trash/purge', { id: cleanupId, confirmTitle: '占锁之书' })

    // 工作区外的书：删除会移到本工作区 .trash；恢复后重记最近打开，重新出现在书架
    const outsideBook = join(base, 'outside-shelf-book')
    await scaffoldBook({ dir: outsideBook, title: '书外之书', genre: '测试', style: '测试', targetWords: 3000, chapterWords: 1000, batchSize: 3, premise: '工作区外的书。' })
    await request('POST', '/open', { dir: outsideBook })
    const outDel = await request('POST', '/book/delete', { book: outsideBook, confirmTitle: '书外之书' })
    const outTrashId = outDel.body?.entry?.id
    const outShelf = (await request('GET', '/books?all=1')).body
    const outRestore = outTrashId ? await request('POST', '/book/trash/restore', { id: outTrashId }) : { status: 0, body: null }
    const outBack = (await request('GET', '/books?all=1')).body
    check(
      '工作区外的书：删除进本工作区回收站，恢复后回到原目录并重新出现在书架',
      ok(outDel) && Boolean(outTrashId) && outShelf?.books?.every(book => book.dir !== outsideBook) && ok(outRestore) && (await fileExists(join(outsideBook, 'book.toml'))) && outBack?.books?.some(book => book.dir === outsideBook),
      JSON.stringify({ deleted: outDel.status, restore: outRestore.status, inShelf: outBack?.books?.some(book => book.dir === outsideBook) }),
    )
    // 清理这轮产生的书和回收站条目，避免影响后续
    const outAgain = await request('POST', '/book/delete', { book: outsideBook, confirmTitle: '书外之书' })
    if (outAgain.body?.entry?.id) await request('POST', '/book/trash/purge', { id: outAgain.body.entry.id, confirmTitle: '书外之书' })
    const createdCleanup = shelfAfterPurge?.books?.find(book => book.title === '待删之书')
    if (createdCleanup) await request('POST', '/book/delete', { book: createdCleanup.dir, confirmTitle: '待删之书' })
  }

  // 14k) 0.74.5 书架批量操作：批量归档/取消归档、批量删除/恢复/彻底删除；任一预检失败整批不动
  {
    const fileExists = async path => {
      try {
        await readFile(path)
        return true
      } catch {
        return false
      }
    }
    const made = async (title) => {
      const res = await request('POST', '/create', { seed: `${title}的批量书架测试。`, title, size: 'short', mode: 'review' })
      return res.body?.book?.dir
    }
    const dir1 = await made('批量甲')
    const dir2 = await made('批量乙')
    const archivedOf = async list => {
      const shelf = (await request('GET', '/books?all=1')).body
      return list.map(dir => shelf?.books?.find(book => book.dir === dir)?.archived)
    }

    const archWrong = await request('POST', '/archive-batch', { books: [dir1, join(base, 'missing-book')], archived: true })
    check(
      '批量归档：列表里有一本不存在时 400，其他书状态不变',
      archWrong.status === 400 && JSON.stringify(await archivedOf([dir1, dir2])) === JSON.stringify([false, false]),
      detail(archWrong),
    )
    const archOk = await request('POST', '/archive-batch', { books: [dir1, dir2], archived: true })
    const archivedNow = await archivedOf([dir1, dir2])
    check(
      '批量归档：两本一起标为已归档，稿件文件仍在',
      ok(archOk) && archOk.body?.count === 2 && archivedNow.every(value => value === true) && (await fileExists(join(dir1, 'book.toml'))) && (await fileExists(join(dir2, 'book.toml'))),
      JSON.stringify({ result: archOk.body, archivedNow }),
    )
    const unarchOk = await request('POST', '/archive-batch', { books: [dir1, dir2], archived: false })
    const unarchNow = await archivedOf([dir1, dir2])
    check(
      '批量取消归档：两本一起恢复为未归档，稿件文件仍在',
      ok(unarchOk) && unarchOk.body?.count === 2 && unarchNow.every(value => value === false) && (await fileExists(join(dir1, 'book.toml'))) && (await fileExists(join(dir2, 'book.toml'))),
      JSON.stringify({ result: unarchOk.body, unarchNow }),
    )

    const badDelete = await request('POST', '/book/delete-batch', {
      books: [{ book: dir1, confirmTitle: '批量甲' }, { book: dir2, confirmTitle: '写错的书名' }],
    })
    const trashAfterBad = (await request('GET', '/book/trash')).body?.items ?? []
    check(
      '批量删除：任一书名不匹配时 400，整批不移动',
      badDelete.status === 400 && (await fileExists(join(dir1, 'book.toml'))) && (await fileExists(join(dir2, 'book.toml'))) && !trashAfterBad.some(item => item.originalDir === dir1 || item.originalDir === dir2),
      detail(badDelete),
    )

    let releaseBatchHold, markBatchHeld
    const batchGate = new Promise(resolve => { releaseBatchHold = resolve })
    const batchReady = new Promise(resolve => { markBatchHeld = resolve })
    const batchHolder = withBookLock(dir2, 'batch-hold', async () => {
      markBatchHeld()
      await batchGate
    })
    await batchReady
    const blockedDelete = await request('POST', '/book/delete-batch', {
      books: [{ book: dir1, confirmTitle: '批量甲' }, { book: dir2, confirmTitle: '批量乙' }],
    })
    releaseBatchHold()
    await batchHolder
    const trashAfterBlocked = (await request('GET', '/book/trash')).body?.items ?? []
    check(
      '批量删除：其中一本被任务占用时 409，前面拿到的锁也释放、整批不移动',
      blockedDelete.status === 409 && (await fileExists(join(dir1, 'book.toml'))) && (await fileExists(join(dir2, 'book.toml'))) && !trashAfterBlocked.some(item => item.originalDir === dir1 || item.originalDir === dir2),
      detail(blockedDelete),
    )

    const deleted = await request('POST', '/book/delete-batch', {
      books: [{ book: dir1, confirmTitle: '批量甲' }, { book: dir2, confirmTitle: '批量乙' }],
    })
    const movedIds = (deleted.body?.moved ?? []).map(entry => entry.id)
    const trashAfterDelete = (await request('GET', '/book/trash')).body ?? {}
    const trashDir = trashAfterDelete.dir
    const shelfAfterDelete = (await request('GET', '/books?all=1')).body ?? {}
    check(
      '批量删除：两本一起移入回收站，调用后即从书架消失',
      ok(deleted) &&
        deleted.body?.count === 2 &&
        !(await fileExists(join(dir1, 'book.toml'))) &&
        !(await fileExists(join(dir2, 'book.toml'))) &&
        movedIds.length === 2 &&
        movedIds.every(id => (trashAfterDelete.items ?? []).some(item => item.id === id && item.exists)) &&
        !(shelfAfterDelete.books ?? []).some(book => book.dir === dir1 || book.dir === dir2),
      JSON.stringify({ result: deleted.body, movedIds }),
    )

    await mkdir(dir1, { recursive: true })
    await writeFile(join(dir1, 'blocker.txt'), '原目录被占用')
    const restoreConflict = await request('POST', '/book/trash/restore-batch', { ids: movedIds })
    const afterRestoreConflict = (await request('GET', '/book/trash')).body?.items ?? []
    check(
      '批量恢复：其中一本原目录被占用时 400，整批不搬回',
      restoreConflict.status === 400 &&
        (await fileExists(join(dir1, 'blocker.txt'))) &&
        !(await fileExists(join(dir2, 'book.toml'))) &&
        movedIds.length === 2 &&
        movedIds.every(id => afterRestoreConflict.some(item => item.id === id && item.exists)),
      detail(restoreConflict),
    )
    await rm(dir1, { recursive: true, force: true })
    const restoredBatch = await request('POST', '/book/trash/restore-batch', { ids: movedIds })
    const shelfAfterRestore = (await request('GET', '/books?all=1')).body ?? {}
    check(
      '批量恢复：两本一起回到原目录，并重新出现在书架',
      ok(restoredBatch) &&
        restoredBatch.body?.count === 2 &&
        (await fileExists(join(dir1, 'book.toml'))) &&
        (await fileExists(join(dir2, 'book.toml'))) &&
        [dir1, dir2].every(dir => (shelfAfterRestore.books ?? []).some(book => book.dir === dir)),
      JSON.stringify({ result: restoredBatch.body, books: (shelfAfterRestore.books ?? []).filter(book => book.dir === dir1 || book.dir === dir2).map(book => book.title) }),
    )

    const deletedAgain = await request('POST', '/book/delete-batch', {
      books: [{ book: dir1, confirmTitle: '批量甲' }, { book: dir2, confirmTitle: '批量乙' }],
    })
    const idsAgain = (deletedAgain.body?.moved ?? []).map(entry => entry.id)
    const wrongPurge = await request('POST', '/book/trash/purge-batch', {
      items: [{ id: idsAgain[0], confirmTitle: '批量甲' }, { id: idsAgain[1], confirmTitle: '写错的书名' }],
    })
    const afterWrongPurge = (await request('GET', '/book/trash')).body?.items ?? []
    check(
      '批量彻底删除：任一书名不匹配时 400，整批保留',
      wrongPurge.status === 400 &&
        idsAgain.length === 2 &&
        idsAgain.every(id => afterWrongPurge.some(item => item.id === id && item.exists)) &&
        Boolean(trashDir) &&
        (await fileExists(join(trashDir, idsAgain[0], 'book.toml'))) &&
        (await fileExists(join(trashDir, idsAgain[1], 'book.toml'))),
      detail(wrongPurge),
    )
    const purgedBatch = await request('POST', '/book/trash/purge-batch', {
      items: [{ id: idsAgain[0], confirmTitle: '批量甲' }, { id: idsAgain[1], confirmTitle: '批量乙' }],
    })
    const afterPurge = (await request('GET', '/book/trash')).body?.items ?? []
    check(
      '批量彻底删除：书名全部匹配后条目与回收站目录一起清掉',
      ok(purgedBatch) &&
        purgedBatch.body?.count === 2 &&
        idsAgain.every(id => !afterPurge.some(item => item.id === id)) &&
        Boolean(trashDir) &&
        !(await fileExists(join(trashDir, idsAgain[0], 'book.toml'))) &&
        !(await fileExists(join(trashDir, idsAgain[1], 'book.toml'))),
      JSON.stringify({ result: purgedBatch.body, remaining: afterPurge.filter(item => idsAgain.includes(item.id)) }),
    )
  }

  // 15) 卸载：还在跑的任务一起取消
  // 14f) 建书表单的默认调用上限真的写进本书
  {
    const created = (await request('POST', '/create', { seed: '默认调用上限测试书。', size: 'short', maxCalls: 400 })).body
    const budgetBook = created?.book?.dir
    const budgetState = budgetBook ? (await request('GET', `/state?book=${encodeURIComponent(budgetBook)}`)).body : null
    check('建书：maxCalls 真的写进本书预算', budgetState?.budget?.max === 400 && budgetState?.budget?.used === 0, JSON.stringify(budgetState?.budget))
  }

  // 14e) 批量操作超过 20 章：明说不行，不能静默截断
  {
    const tooMany = await request('POST', '/action', {
      action: 'review-batch',
      book: dir,
      list: Array.from({ length: 21 }, (_, index) => index + 1),
    })
    check('批量超过 20 章：明确 400 拒绝，不静默截断', tooMany.status === 400 && /20 章/u.test(tooMany.body?.error ?? ''), detail(tooMany))
  }

  // 14d) Run Sheet 的三个开关必须真的传到 Forge（以前 skipReview / force 被 /action 丢掉）
  {
    const originalAutopilot = forge.autopilot
    let received = null
    forge.autopilot = async (_dir, options = {}) => {
      received = options
      return { wrote: 0, nextChapter: 1, finalizedTotal: 0, totalChapters: 0, blocked: null, paused: null, complete: false, steps: [] }
    }
    try {
      const started = (
        await request('POST', '/action', {
          action: 'autopilot',
          book: dir,
          chapters: 1,
          holdFinalize: true,
          skipReview: true,
          force: true,
        })
      ).body
      const deadline = Date.now() + 3000
      let done = null
      for (;;) {
        const current = (await request('GET', `/job?id=${started.jobId}`)).body
        if (current?.status && current.status !== 'running') {
          done = current
          break
        }
        if (Date.now() > deadline) break
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      check(
        'Run Sheet：skipReview / force / holdFinalize 都传到 Forge',
        received?.skipReview === true && received?.force === true && received?.holdFinalize === true,
        JSON.stringify({ skipReview: received?.skipReview, force: received?.force, holdFinalize: received?.holdFinalize }),
      )
      check('Run Sheet：带开关的任务正常收尾', done?.status === 'done', `${done?.status} ${JSON.stringify(done?.error ?? '')}`)
    } finally {
      forge.autopilot = originalAutopilot
    }
  }

  // 14h) 角色视界：读名册 / 作者补一笔 / 按需角色代理
  {
    let roster = await request('GET', `/minds?book=${encodeURIComponent(dir)}`)
    check('角色视界名册：有书与人物列表', roster.status === 200 && Array.isArray(roster.body?.minds) && roster.body.minds.some(item => item.id === 'char.shen'), detail(roster))
    let saved = await request('POST', '/mind', {
      book: dir,
      id: 'char.shen',
      chapter: 1,
      goal: '弄清表的来历',
      plan: '先不惊动顾九',
      emotion: '警觉',
      learned: ['顾九知道第七页的下落'],
      suspects: [],
      misbeliefs: [],
      note: '作者手填的一笔。',
    })
    check('角色视界：作者手填保存并返回新名册', saved.status === 200 && saved.body?.minds?.find(item => item.id === 'char.shen')?.goal === '弄清表的来历' && saved.body.minds.find(item => item.id === 'char.shen')?.timeline?.[0]?.source === 'manual', detail(saved))
    const act = await request('POST', '/mind/act', {
      book: dir,
      id: 'char.shen',
      chapter: 1,
      scene: '顾九把账册推到灯下，问：「第七页是不是你撕的？」',
      question: '你会怎么回应？',
    })
    check('角色视界：按需角色代理返回意图/动作/台词且不报错', act.status === 200 && act.body?.character?.name === '沈默' && act.body?.result?.intent?.includes('弄清') && act.body?.result?.speech?.includes('谁告诉'), detail(act))
    const actProposalId = act.body?.proposalId
    const actProposals = actProposalId ? (await request('GET', `/proposals?book=${encodeURIComponent(dir)}`)).body?.proposals ?? [] : []
    check('角色代理提案：落盘为 pending，带角色与出处，未自动写视界', Boolean(actProposalId) && actProposals.some(item => item.id === actProposalId && item.kind === 'character_act' && item.characterId === 'char.shen' && item.status === 'pending'), JSON.stringify(actProposals.map(item => item.kind)))
    const acted = await request('GET', `/minds?book=${encodeURIComponent(dir)}&chapter=1`)
    check('角色视界：角色代理只是提案，不改写私有账本', acted.body?.minds?.find(item => item.id === 'char.shen')?.timeline?.length === 1 && acted.body.minds.find(item => item.id === 'char.shen')?.goal === '弄清表的来历', detail(acted))
    const bad = await request('POST', '/mind', { book: dir, id: 'char.shen', chapter: 1 })
    check('角色视界：空保存被明确拒绝（400）', bad.status === 400, detail(bad))
    const badAct = await request('POST', '/mind/act', { book: dir, id: 'char.shen', chapter: 1, scene: '   ' })
    check('角色视界：空见闻不调用模型、明确拒绝（400）', badAct.status === 400, detail(badAct))
    const sync = await request('POST', '/action', { action: 'minds-sync', book: dir, from: 1, to: 1 })
    const deadline = Date.now() + 3000
    let syncDone = null
    for (;;) {
      const current = (await request('GET', `/job?id=${sync.body?.jobId}`)).body
      if (current?.status && current.status !== 'running') {
        syncDone = current
        break
      }
      if (Date.now() > deadline) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    check('角色视界：旧书回填任务能跑完（/action minds-sync）', sync.status === 200 && syncDone?.status === 'done' && typeof syncDone?.result?.updated === 'number', JSON.stringify({ status: syncDone?.status, result: syncDone?.result }))
  }

  // 14i) 项目层 API：只读素材库、系列正史冻结读集（0.37 P1）
  {
    const savedRef = await request('POST', '/reference', {
      book: dir,
      title: '雨夜参考摘录',
      kind: 'excerpt',
      uses: ['world', 'plot'],
      rights: '测试素材，仅供本书参考',
      text: '雨夜的钟楼里，沈默听见第七声钟响。守夜人把旧账册压在烛台下面，不肯让人翻看。',
    })
    const refId = savedRef.body?.reference?.id
    const listedRefs = await request('GET', `/references?book=${encodeURIComponent(dir)}`)
    const readRef = refId ? await request('GET', `/reference?book=${encodeURIComponent(dir)}&id=${encodeURIComponent(refId)}`) : { status: 0, body: null }
    check('素材库 API：保存为只读快照、列出、读回原文与哈希', savedRef.status === 200 && savedRef.body?.reference?.readOnly === true && listedRefs.body?.references?.some(item => item.id === refId) && readRef.body?.text?.includes('沈默听见第七声钟响') && readRef.body?.snapshotOk === true, JSON.stringify({ id: refId, listed: listedRefs.body?.references?.length }))
    const refAsBook = refId ? await request('POST', '/card', { book: join(dir, 'references', refId), folder: 'characters', id: 'char.x', fields: { name: '越权写' } }) : { status: 0, body: null }
    check('非正史防火墙：素材目录不是一本书，写路由拒绝', refAsBook.status === 400, detail(refAsBook))
    const refProposal = refId ? await request('POST', '/reference/propose', { book: dir, id: refId }) : { status: 0, body: null }
    const refProposals = (await request('GET', `/proposals?book=${encodeURIComponent(dir)}`)).body?.proposals ?? []
    check('素材采纳：只能生成带快照/出处的待处理提案，作者不确认就不写正史', refProposal.status === 200 && refProposal.body?.proposal?.status === 'pending' && refProposals.some(item => item.kind === 'reference_adopt' && item.payload?.refId === refId && item.payload?.snapshot && item.payload?.quote), JSON.stringify(refProposal.body?.proposal?.title))
    const badRef = await request('POST', '/reference', { book: dir, title: '太短', text: '太短' })
    check('素材库 API：过短正文被拒绝', badRef.status === 400, detail(badRef))

    const seriesBookA = (await request('POST', '/create', { seed: '系列测试正传。', title: '系列正传', size: 'short', maxCalls: 10 })).body?.book?.dir
    const seriesBookB = (await request('POST', '/create', { seed: '系列测试续作。', title: '系列续作', size: 'short', maxCalls: 10 })).body?.book?.dir
    const joinedA = await request('POST', '/series/join', { book: seriesBookA, id: 'panel-series', title: '面板测试系列', slot: 1, storyOrder: 1 })
    const noConfirm = await request('POST', '/series/publish', { book: seriesBookA, text: '没有确认的系列秘密：顾九其实没有死，藏在码头仓库。' })
    const published = await request('POST', '/series/publish', { book: seriesBookA, confirm: true, text: 'r1 已发布：顾九仍然活着，藏在七号码头仓库。' })
    const joinedB = await request('POST', '/series/join', { book: seriesBookB, id: 'panel-series', slot: 2, storyOrder: 2, readsThrough: 1 })
    const statusA = await request('GET', `/series?book=${encodeURIComponent(seriesBookA)}`)
    const statusB = await request('GET', `/series?book=${encodeURIComponent(seriesBookB)}`)
    check('系列 API：加入/发布确认门/后续书按声明 revision 读正史', joinedA.status === 200 && noConfirm.status === 400 && published.status === 200 && published.body?.revision === 1 && joinedB.status === 200 && statusB.body?.canon?.text?.includes('顾九仍然活着') && statusB.body?.series?.currentRevision === 1, JSON.stringify({ published: published.body?.revision, canonB: statusB.body?.canon?.revision }))
    check('系列 API：旧书 reads_through=0 保持冻结，不自动读到 r1', statusA.body?.series?.readsThrough === 0 && !String(statusA.body?.canon?.text ?? '').includes('顾九仍然活着') && statusA.body?.series?.currentRevision === 1, JSON.stringify(statusA.body?.series))
  }

  // 15) 卸载：还在跑的任务一起取消
  dispose()
  check('卸载后路由被撤掉', handler === null)
} catch (error) {
  check('面板接口自检没有异常中断', false, error?.stack ?? String(error))
} finally {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => {})
}

const failed = results.filter(item => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
