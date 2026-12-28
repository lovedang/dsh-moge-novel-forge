/**
 * 离线渲染测试（v2 工作区）：不装浏览器，用极简 React 垫片把组件真的跑一遍。
 *
 * 覆盖：书架（多书）/ 新建 / 书工作台（五个阶段）/ 立项向导 / 待确认箱 / 章节阅读与编辑 /
 *       蓝图六栏（故事核·总纲·章位表·世界·地图·记事）/ 设置（创作方式·模型）/ 写作中 / 两个外部入口，
 *       以及逃逸矩阵：任何路由 × 任何数据态都留着出口。
 * 运行：node scripts/render-test.mjs
 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT = join(HERE, '..', 'client', 'client.js')

const FRAGMENT = Symbol('Fragment')
let hookCursor = 0

/** 极简 class 组件支持：错误边界只能用 class，垫片得认。 */
class Component {
  constructor(props) {
    this.props = props ?? {}
    this.state = {}
  }

  setState(patch) {
    this.state = { ...this.state, ...(typeof patch === 'function' ? patch(this.state) : patch) }
  }
}
Component.prototype.isReactComponent = {}

const React = {
  Fragment: FRAGMENT,
  Component,
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat(Infinity) }
  },
  useState(initial) {
    hookCursor += 1
    return [typeof initial === 'function' ? initial() : initial, () => {}]
  },
  useEffect() {
    hookCursor += 1
  },
  useRef(value) {
    hookCursor += 1
    return { current: value }
  },
}

/** 渲染一个元素/组件（含 class 组件），给 textOf 与 collect 共用。 */
function renderNode(node, props) {
  if (node.type.prototype && node.type.prototype.isReactComponent) {
    const instance = new node.type(props)
    instance.props = props
    instance.state = instance.state ?? {}
    return instance.render()
  }
  return node.type(props)
}

const bookA = {
  dir: 'T:\\目录\\长夜未至',
  title: '长夜未至',
  genre: '都市悬疑',
  style: '冷峻克制',
  targetWords: 20000,
  chapterWords: 1200,
  chapters: 10,
  finalized: 6,
  words: 8122,
  next: 7,
  lastOpened: 2,
  models: {},
}
const bookB = {
  dir: 'T:\\目录\\深渊回响',
  title: '深渊回响',
  genre: '玄幻',
  style: '热血爽快',
  targetWords: 300000,
  chapterWords: 2600,
  chapters: 3,
  finalized: 1,
  words: 7700,
  next: 4,
  lastOpened: 1,
  models: {},
}

const stateFixture = {
  dir: bookA.dir,
  title: '长夜未至',
  genre: '都市悬疑',
  style: '冷峻克制，短句，多白描',
  targetWords: 20000,
  chapterWords: 1200,
  batchSize: 5,
  words: 8122,
  finalized: 6,
  planned: 4,
  next: 7,
  rolling: 6,
  models: { writer: 'opencode-go/deepseek-v4.1-flash' },
  chapters: [
    { n: 1, title: '雨夜来的包裹', status: 'final', words: 1168, versions: 1 },
    { n: 7, title: '纸屑落在鞋面', status: 'planned', words: 0, versions: 0 },
  ],
  batches: [{ id: 'batch-001', status: 'finalized', from: 1, to: 5, done: 5, total: 5 }],
  health: {
    ok: true,
    blocking: 0,
    total: 2,
    findings: [
      { severity: 'warn', scope: 'ch004', chapter: 4, message: '章纲写了要在这一章出现「长夜书店」，正文里没找到', hint: '' },
      { severity: 'info', scope: 'book', chapter: null, message: '文风漂移：平均句长 21.3 vs 基准 15.8', hint: '' },
    ],
  },
  activeJob: null,
}

const chapterFixture = {
  n: 1,
  title: '雨夜来的包裹',
  status: 'final',
  versions: [{ id: 'v1', source: 'writer-a', words: 1168 }],
  outline: { title: '雨夜来的包裹', seam_open: '全书开场', seam_close: '沈默合上表盖', uses: ['陈砚'], plants: ['墨还没干透'], resolves: [] },
  text: '雨从傍晚下到九点四十，没有停的意思。',
  words: 20,
}

const modelsFixture = {
  default: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
  providers: [
    { id: 'opencode-go', name: 'OpenCode Go', models: [{ id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' }] },
    { id: 'info', name: 'Info', models: [{ id: 'deepseek-v4-pro', name: 'deepseek-v4-pro' }] },
  ],
}

globalThis.window = {
  __NOVEL_FORGE_DEBUG__: true,
  __ModuleLoader__: {
    load({ factory }) {
      globalThis.__loaded = factory(name => {
        if (name === 'react') return React
        throw new Error(`unexpected require(${name})`)
      })
    },
  },
  addEventListener() {},
  removeEventListener() {},
  localStorage: { getItem: () => null, setItem: () => {} },
  dispatchEvent() {},
  devicePixelRatio: 2,
  setTimeout: () => 0,
}
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })
globalThis.document = { querySelectorAll: () => [] }

const source = await readFile(CLIENT, 'utf8')
new Function('window', 'fetch', source)(globalThis.window, globalThis.fetch)

const mod = globalThis.__loaded
const debug = globalThis.window.__novelForgeDebug
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

check('模块可加载并导出 apply', typeof mod?.apply === 'function')
check(
  '注册入口：左栏一行 + main 面板（+ 兜底按钮）',
  (() => {
    const registered = []
    mod.apply({ slots: { inject: (_key, fn) => fn(), register: options => registered.push(options) } })
    const rows = registered.filter(item => item.name === 'sidebar.panellist')
    const panels = registered.filter(item => item.name === 'main')
    // 没有左栏列表的宿主才用 footer 兜底：这里两个 inject 都触发了，
    // 但 panellist 先注册成功，footer 那个应当直接跳过。
    const strays = registered.filter(item => item.name === 'conversation.input.dock' || item.name === 'shell.overlay')
    return rows.length === 1 && rows[0].id === 'novel-forge' && panels.length === 1 && panels[0].key === 'novel-forge' && strays.length === 0
  })(),
)

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.type === FRAGMENT) return (node.children ?? []).map(textOf).join('')
  if (node.type === 'style') return ''
  if (typeof node.type === 'function') {
    hookCursor = 0
    // 和 React 一样：子节点通过 props.children 交给组件
    return textOf(renderNode(node, { ...(node.props ?? {}), ...(node.children && node.children.length > 0 ? { children: node.children } : {}) }))
  }
  return (node.children ?? []).map(textOf).join('')
}

const base = {
  open: true,
  loading: false,
  books: [bookA, bookB],
  book: bookA.dir,
  state: stateFixture,
  models: modelsFixture,
  job: null,
  runs: [],
  run: null,
  runEvents: [],
  runOpen: false,
  runSheet: false,
  // 「请求已发出、jobId 还没回来」这个瞬态：不重置的话会渗到后面的用例
  actionPending: false,
  error: null,
  chapter: null,
  chapterLoading: false,
  // 瞬态都给初值：每个用例从干净的状态开始，不受上一个用例影响
  ideation: null,
  blueprint: null,
  world: null,
  map: null,
  minds: null,
  facts: null,
  cardSel: null,
  mapSel: null,
  mapEdit: false,
  mapZoom: 1,
  mapOpts: { chapter: 0, layers: { faction: true, terrain: true, roads: true, people: true, labels: true }, from: '', to: '' },
  confirm: null,
  dirty: false,
  editing: false,
  notice: null,
  focusPending: null,
  selecting: false,
  selected: [],
  menuFor: null,
  renaming: null,
}
function treeAt(patch) {
  debug.set({ ...base, ...patch })
  hookCursor = 0
  return debug.components.Panel({})
}

function renderAt(patch) {
  return textOf(treeAt(patch))
}

/** 按条件收集元素节点（带 props 的原生元素），用来查 aria / tabIndex 这些看不见的东西。 */
function collect(node, predicate, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') return out
  if (Array.isArray(node)) {
    for (const item of node) collect(item, predicate, out)
    return out
  }
  if (node.type === FRAGMENT) {
    for (const item of node.children ?? []) collect(item, predicate, out)
    return out
  }
  if (typeof node.type === 'function') {
    hookCursor = 0
    const props = node.children && node.children.length > 0 ? { ...(node.props ?? {}), children: node.children } : node.props ?? {}
    return collect(renderNode(node, props), predicate, out)
  }
  if (predicate(node)) out.push(node)
  for (const item of node.children ?? []) collect(item, predicate, out)
  return out
}

/** 渲染整页并拿回元素树（不看文字，看属性）。 */

// 1) 书架：两本书 + 新建入口 + 能回到 DSH
try {
  const text = renderAt({ route: { name: 'shelf' }, state: null })
  const need = ['书架 · 2 本', '长夜未至', '深渊回响', '都市悬疑', '玄幻', '＋ 新建', '显示已归档', '定稿 6/10 章']
  const missing = need.filter(item => !text.includes(item))
  check('书架（多书 + 返回入口）渲染', missing.length === 0, missing.length ? `缺：${missing.join('、')}` : `${text.length} 字符`)
} catch (error) {
  check('书架（多书 + 返回入口）渲染', false, String(error?.stack ?? error).slice(0, 300))
}

// 1b) 卡片菜单：浮层带 Esc 说明与归档项；仍保留出口
try {
  const text = renderAt({ route: { name: 'shelf' }, state: null, menuFor: bookA.dir })
  const need = ['打开目录', '重命名', '归档（不删稿）', '取消']
  const missing = need.filter(item => !text.includes(item))
  check('卡片菜单渲染', missing.length === 0, missing.length ? `缺：${missing.join('、')}` : '')
} catch (error) {
  check('卡片菜单渲染', false, String(error?.stack ?? error).slice(0, 200))
}

// 1c) 重命名弹窗
try {
  const text = renderAt({ route: { name: 'shelf' }, state: null, renaming: bookA.dir })
  const need = ['重命名', '保存', '取消']
  const missing = need.filter(item => !text.includes(item))
  check('重命名弹窗渲染', missing.length === 0, missing.length ? `缺：${missing.join('、')}` : '')
} catch (error) {
  check('重命名弹窗渲染', false, String(error?.stack ?? error).slice(0, 200))
}

// 2) 书工作台：进度 + 双栏 + 台账 + 设置入口
try {
  const text = renderAt({ route: { name: 'book', book: bookA.dir } })
  const need = ['《长夜未至》', '8122', '20000', '接着写一章', '连写三章', '共 2 章', '台账', '第 7 章', '写作模型', '设置', '这一次：写第 7 章']
  const missing = need.filter(item => !text.includes(item))
  check('书工作台渲染', missing.length === 0, missing.length ? `缺：${missing.join('、')}` : '')
} catch (error) {
  check('书工作台渲染', false, String(error?.stack ?? error).slice(0, 300))
}

// 3) 章节阅读：面包屑 + 正文 + 吸底动作
try {
  const text = renderAt({ route: { name: 'chapter', book: bookA.dir, chapter: 1 }, chapter: chapterFixture })
  const need = ['第 1 章', '雨夜来的包裹', '雨从傍晚下到九点四十', '接着写一章', '编辑', '审校', '按清单返修', '按一句话改', '在原稿上改', '返回']
  const missing = need.filter(item => !text.includes(item))
  check('章节阅读渲染', missing.length === 0, missing.length ? `缺：${missing.join('、')}` : '')
} catch (error) {
  check('章节阅读渲染', false, String(error?.stack ?? error).slice(0, 300))
}

// 4) 设置：模型下拉列出提供方
try {
  const text = renderAt({ route: { name: 'settings', book: bookA.dir } })
  const need = ['这本书', '全书章数', '怎么写', '全自动', '审核式', '共写', '调用上限', '模型', '写正文', '审校', '规划章纲', '跟随 DSH 默认', '高级：用两个模型各写一段做对比', '各写一段', '保存']
  const missing = need.filter(item => !text.includes(item))
  const orderOk = text.indexOf('保存') > 0 && text.indexOf('高级：用两个模型各写一段做对比') > text.indexOf('保存')
  check('设置（模型）渲染', missing.length === 0 && orderOk, missing.length ? `缺：${missing.join('、')}` : orderOk ? '' : '保存行应排在试跑之前')
} catch (error) {
  check('设置（模型）渲染', false, String(error?.stack ?? error).slice(0, 300))
}

// 4b) 批量选择模式：工具栏自带「退出选择」
try {
  const text = renderAt({ route: { name: 'book', book: bookA.dir }, selecting: true, selected: [1, 7] })
  const need = ['已选 2', '全选', '清空', '批量审校', '批量定稿', '退出选择']
  const missing = need.filter(item => !text.includes(item))
  check('批量选择工具栏渲染', missing.length === 0, missing.length ? `缺：${missing.join('、')}` : '')
} catch (error) {
  check('批量选择工具栏渲染', false, String(error?.stack ?? error).slice(0, 200))
}

// 4c) 章内翻章：有下一章就有「下一章 ›」
try {
  const text = renderAt({ route: { name: 'chapter', book: bookA.dir, chapter: 1 }, chapter: chapterFixture })
  check('章内翻章入口渲染', text.includes('下一章 ›') && !text.includes('‹ 上一章'))
} catch (error) {
  check('章内翻章入口渲染', false, String(error?.stack ?? error).slice(0, 200))
}

// 5) 写作中
try {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    job: { id: 'j', status: 'running', steps: [{ step: 'review', chapter: 4, overall: 'warn' }], result: null, error: null },
  })
  check('写作中渲染', text.includes('正在写') && text.includes('审校第 4 章'))
} catch (error) {
  check('写作中渲染', false, String(error?.stack ?? error).slice(0, 300))
}

// 5-7) 审校报告：小瑕疵要交代、返修按钮要真的存在（不是一段看着像链接的文字）
try {
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 64 },
    chapter: {
      ...chapterFixture,
      review: {
        overall: 'warn',
        fresh: true,
        text_hash: 'h1',
        issues: [
          { severity: 'block', where: '他没有说话', problem: '和上一章矛盾', fix: '改成他妹妹在场' },
          { severity: 'warn', where: '雨从傍晚', problem: '同一句重复三次', fix: '后两处换成动作' },
          { severity: 'nit', where: '', problem: '「的」多', fix: '' },
        ],
        highlights: ['渡口的灯写成了一条细线'],
      },
    },
  })
  check('审校报告交代了小瑕疵', text.includes('另有 1 条小瑕疵'), text.slice(0, 40))
  check('审校报告有返修按钮', text.includes('按勾选的'), text.slice(0, 40))
} catch (error) {
  check('审校报告交代了小瑕疵', false, String(error?.stack ?? error).slice(0, 200))
  check('审校报告有返修按钮', false, String(error?.stack ?? error).slice(0, 120))
}

// 5-6) 「要留意」展开后：每条都要有轻重字和「怎么改」，不能只靠色块
try {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: {
      ...stateFixture,
      findingsOpen: true,
      health: {
        ok: false,
        blocking: 1,
        total: 2,
        findings: [
          { severity: 'block', scope: 'chapter', chapter: 12, message: '伏笔「回声」该回收了', hint: '在第 12 章安排一次回收' },
          { severity: 'warn', scope: 'book', message: '主线推进偏慢', hint: '下一批加快' },
        ],
      },
    },
  })
  check('审校意见带轻重字与改法', text.includes('必改') && text.includes('建议') && text.includes('安排一次回收'), text.slice(0, 40))
} catch (error) {
  check('审校意见带轻重字与改法', false, String(error?.stack ?? error).slice(0, 200))
}

try {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: {
      ...stateFixture,
      health: {
        ok: true,
        blocking: 0,
        total: 9,
        counts: { block: 0, warn: 2, info: 7, actionable: 2 },
        findings: [
          { severity: 'warn', scope: 'book', message: '12 章已定稿，但合计 20292 字，低于目标 30000 字的 85%', hint: '逐章返修补写或把目标改小' },
          { severity: 'warn', scope: 'ch001', chapter: 1, message: '章纲写了苏雯，正文里没按名字出现', hint: '可能用了代词' },
          { severity: 'info', scope: 'ch008', chapter: 8, message: '章纲写到的地点换了说法', hint: '确认确实在戏里' },
        ],
      },
    },
  })
  check('体检摘要 · 建议修与参考分开计数', text.includes('要留意 2 · 另有 7 条参考') && text.includes('合计 20292 字') && !text.includes('要留意 9'), text.slice(0, 70))
} catch (error) {
  check('体检摘要 · 建议修与参考分开计数', false, String(error?.stack ?? error).slice(0, 200))
}

// 5-5) 世界设定没生成完：告诉作者还差哪一轮，别让他以为「生成过一次就齐了」
try {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: {
      ...stateFixture,
      impact: {
        staleBatches: [{ id: 'batch-001', index: 1, done: 0, total: 3 }, { id: 'batch-002', index: 2, done: 0, total: 3 }],
        staleReviews: [3, 5],
        danglingRefs: [{ id: 'char.gone', chapters: [4], batches: [] }],
      },
    },
  })
  check(
    '概览「要处理」汇总过期批次 / 旧审校 / 断引用并给跳转',
    text.includes('要处理') && text.includes('2 个未写批次的上游已变') && text.includes('batch-001、batch-002') && text.includes('2 份未定稿审校按旧口径做的') && text.includes('第 3、5 章') && text.includes('1 个断引用') && text.includes('char.gone') && text.includes('去章位表') && text.includes('看第 3 章') && text.includes('去设定'),
    text.includes('要处理') ? '有摘要' : text.slice(0, 80),
  )
} catch (error) {
  check('概览「要处理」汇总过期批次 / 旧审校 / 断引用并给跳转', false, String(error?.stack ?? error).slice(0, 200))
}

// 5-5) 世界设定没生成完：告诉作者还差哪一轮，别让他以为「生成过一次就齐了」
try {
  const text = renderAt({
    route: { name: 'blueprint', book: bookA.dir, tab: 'world' },
    world: {
      cards: [{ id: 'char.a', folder: 'characters', kind: 'character', name: '沈默', pending: false, fields: { name: '沈默' } }],
      rounds: { core: 'done', extras: 'failed', links: '' },
      failedRounds: true,
    },
  })
  check('世界设定没生成完时有提示', text.includes('世界设定还没生成完') && text.includes('扩展'), text.slice(0, 40))
} catch (error) {
  check('世界设定没生成完时有提示', false, String(error?.stack ?? error).slice(0, 200))
}

// 5-4) 手动停下过：工作台要说清「停在哪、已经写的还在」，别让作者以为白写了
try {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: {
      ...stateFixture,
      lastJob: { id: 'j', status: 'cancelled', error: '已取消。已经写好的部分都留着。', steps: [{ step: 'finalize', chapter: 3, at: 1 }] },
    },
  })
  check('手动停下后说明停在哪', text.includes('上次你停下了') && text.includes('第 3 章'), text.slice(0, 60))
} catch (error) {
  check('手动停下后说明停在哪', false, String(error?.stack ?? error).slice(0, 200))
}

// 5-3) 章页翻章：按钮上写明快捷键（[ ] 与 ← →）
try {
  const tree = treeAt({ route: { name: 'chapter', book: bookA.dir, chapter: 1 }, chapter: { ...chapterFixture } })
  const next = collect(tree, node => node.props?.['data-nf-action'] === 'next-chapter')
  check('翻章按钮写明快捷键', next.length > 0 && String(next[0].props.title ?? '').includes('→'), String(next[0]?.props?.title ?? 'none'))
} catch (error) {
  check('翻章按钮写明快捷键', false, String(error?.stack ?? error).slice(0, 200))
}

// 5-2) 长任务跑几小时时，任务面板要告诉作者「跑到第几章了」
try {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: { ...stateFixture, totalChapters: 10 },
    job: { id: 'j', status: 'running', steps: [], result: null, error: null, label: '全部写完' },
  })
  check('写作中显示「第几章 / 共几章」', text.includes('第 6 / 10 章'), text.slice(0, 80))
} catch (error) {
  check('写作中显示「第几章 / 共几章」', false, String(error?.stack ?? error).slice(0, 300))
}

// 5a) 连载中要能一键「全部写完」：作者不该被逼着一章一章点；
//     点开还该能选「先写 10 / 30 / 50 章」——写一段停下来看看，也是一种控制。
try {
  const patch = { route: { name: 'book', book: bookA.dir }, state: { ...stateFixture, totalChapters: 60 } }
  const text = renderAt(patch)
  check('连载中有「全部写完」按钮', text.includes('全部写完') && text.includes('连写三章'), text.slice(0, 60))
  const menuText = renderAt({ ...patch, runAllMenu: bookA.dir })
  check('「全部写完」能选写到哪一章', menuText.includes('一直写到完本') && menuText.includes('先写 30 章') && menuText.includes('写到第 36 章就停'), menuText.slice(0, 80))
} catch (error) {
  check('连载中有「全部写完」按钮', false, String(error?.stack ?? error).slice(0, 300))
}

// 5a-2) 全流程：七段流程条 + 全书地图（一章一格，点哪格跳哪章）
try {
  const patch = { route: { name: 'book', book: bookA.dir }, state: { ...stateFixture, totalChapters: 10 } }
  const text = renderAt(patch)
  const tree = treeAt(patch)
  const stages = collect(tree, node => Boolean(node.props?.['data-nf-stage']))
  const cells = collect(tree, node => Boolean(node.props?.['data-nf-cell']))
  check('全流程：七段流程条', stages.length === 7 && text.includes('章位表') && text.includes('完本'), String(stages.length))
  check('全流程：全书地图一章一格', cells.length === 10, String(cells.length))
  check('全流程：地图上看得见已定稿的章', cells.some(node => String(node.props.className).includes('final')), '')
  check('地图有悬停提示位', collect(tree, node => Boolean(node.props?.['data-nf-map-hint'])).length === 1, '')
} catch (error) {
  check('全流程：流程条与地图', false, String(error?.stack ?? error).slice(0, 300))
}

// 5b) 点了「下一步」、服务端还没把 jobId 返回来（job=null，actionPending=true）//     以前这里会读 null.steps，整页白掉——这是 2026-12-12 白屏的真因。
try {
  const bookText = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: stateFixture,
    job: null,
    actionPending: true,
  })
  check('任务刚发出（job=null）· 书工作台不崩', bookText.includes('准备中'), bookText.slice(0, 40))
  const chapterText = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 1 },
    chapter: { ...chapterFixture },
    job: null,
    actionPending: true,
  })
  check('任务刚发出（job=null）· 章页不崩', chapterText.includes('准备中'), chapterText.slice(0, 40))
} catch (error) {
  check('任务刚发出（job=null）不崩', false, String(error?.stack ?? error).slice(0, 300))
}

// 6) 左栏那一行：只出图标，点行切面板由宿主负责
try {
  debug.set({ ...base, open: false })
  hookCursor = 0
  const icon = treeAt({ open: false })
  hookCursor = 0
  const row = debug.components.ForgeIcon({})
  const svg = collect(row, node => node.type === 'svg')
  check('左栏行渲染图标', icon && svg.length === 1 && !textOf(row).includes('8122'))
} catch (error) {
  check('左栏行渲染图标', false, String(error?.stack ?? error).slice(0, 300))
}

/* ------------------------------------------------------------ V4 */

const stage = (id, next, extra = {}) => ({
  id,
  label: { seed: '点子', idea: '立项', blueprint: '蓝图', serial: '连载', done: '完本' }[id],
  index: ['seed', 'idea', 'blueprint', 'serial', 'done'].indexOf(id),
  parts: { seed: id !== 'seed', idea: !['seed', 'idea'].includes(id), master: !['seed', 'idea', 'blueprint'].includes(id), arc: !['seed', 'idea', 'blueprint'].includes(id), world: !['seed', 'idea', 'blueprint'].includes(id) },
  ideaStep: 'ready',
  remaining: 4,
  next,
  ...extra,
})
const v4State = (stageValue, extra = {}) => ({
  ...stateFixture,
  totalChapters: 10,
  mode: 'review',
  approval: { idea: 'review', outline: 'review', world: 'review', batch: 'review', draft: 'auto', finalize: 'review', facts: 'review' },
  budget: { max: 0, used: 12, exceeded: false, near: false },
  seed: '一个修表匠收到一块不该存在的手表。',
  logline: '修表匠沈默为了弄清一块表的来历，卷进码头帮十二年前的旧案。',
  cards: { characters: 4, factions: 2, locations: 5 },
  steer: [{ done: false, text: '让顾九提前暴露' }],
  pending: [],
  stage: stageValue,
  estimate: { known: true, remainingChapters: 54, finalized: 6, totalChapters: 60, calls: 148, callsPerChapter: 3.2, callsRemaining: 173, tokensPerChapter: 4800, tokensRemaining: 259200, chaptersWithinBudget: null },
  ...extra,
})

try {
  const shortPatch = { route: { name: 'book', book: bookA.dir }, state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), { finalized: 0, totalChapters: 4 }) }
  const closed = renderAt(shortPatch)
  const menu = renderAt({ ...shortPatch, runAllMenu: bookA.dir })
  const nearEnd = { ...shortPatch, state: { ...shortPatch.state, finalized: 3 } }
  const closedNear = renderAt(nearEnd)
  const missing = []
  if (!closed.includes('连写三章')) missing.push('还剩 4 章时应保留连写三章')
  if (menu.includes('先写 10 章') || menu.includes('先写 30 章') || menu.includes('先写 50 章')) missing.push('4 章短篇仍摆出先写 10/30/50 章')
  if (!menu.includes('一直写到完本')) missing.push('4 章短篇失去一直写到完本')
  if (closedNear.includes('连写三章')) missing.push('只剩 1 章时仍显示连写三章')
  check('「全部写完」选项按剩余章数来（4 章短篇不卖先写 30 章）', missing.length === 0, missing.join('、'))
} catch (error) {
  check('「全部写完」选项按剩余章数来', false, String(error?.stack ?? error).slice(0, 300))
}

try {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), {
    finalized: 3,
    totalChapters: 4,
    batches: [{ id: 'batch-001', status: 'reviewing', from: 1, to: 4, done: 3, total: 4 }],
  })
  const route = { name: 'book', book: bookA.dir }
  const idle = renderAt({ route, state })
  const running = renderAt({ route, state, job: { id: 'j', book: state.dir, status: 'running', action: 'autopilot', label: '自动连载', steps: [] } })
  const missing = []
  if (idle.includes('正在写第 1–4 章')) missing.push('任务已停下，却还在地图图例写「正在写第 1–4 章」')
  if (!running.includes('正在写第 1–4 章')) missing.push('任务真的在跑，地图图例却不显示正在写')
  check('全书地图的「正在写」只在任务真在跑时显示', missing.length === 0, missing.join('、'))
} catch (error) {
  check('全书地图的「正在写」只在任务真在跑时显示', false, String(error?.stack ?? error).slice(0, 300))
}

const interviewFixture = {
  echo: '一个修表匠收到一块不该存在的表。',
  questions: [
    { id: 'q1', topic: 'protagonist', question: '修表匠最想弄清楚什么？', options: ['表是谁送来的', '表为什么不走'] },
    { id: 'q2', topic: 'ending', question: '结局落在哪边？', options: ['查清了，但代价很大', '查不清，只留一个画面'] },
  ],
  answers: {},
  createdAt: 1,
}
const pitchesFixture = {
  directions: [
    { id: 'a', title: '旧账', logline: '修表匠卷进码头旧案。', protagonist: '沈默', conflict: '顾九要回账册', ending_tone: '苦涩', hook: '雨夜收表', feel: '像夜里的侦探片' },
    { id: 'b', title: '替身', logline: '他发现自己才是那块表的主人。', protagonist: '沈默', conflict: '他不记得的过去', ending_tone: '开放', hook: '表盖上的字', feel: '' },
    { id: 'c', title: '长夜', logline: '六个夜晚，一本账。', protagonist: '沈默', conflict: '时间', ending_tone: '圆满', hook: '第七页', feel: '' },
  ],
  chosen: null,
  createdAt: 2,
}
const ideaFixture = {
  logline: '修表匠沈默为了弄清一块表的来历，卷进码头帮十二年前的旧案。',
  theme: '想知道真相的人，先得承认自己在场。',
  protagonist: '沈默',
  want: '找到撕掉的第七页',
  obstacle: '顾九',
  stakes: '书店',
  ending_tone: '苦涩',
  hook: '雨夜收表',
  audience: '慢热悬疑读者',
  synopsis: '开端……结局……',
  titles: ['长夜未至', '第七页'],
  assumptions: ['故事发生在一座临江的城市。'],
  auto: true,
}
const blueprintFixture = {
  title: '长夜未至',
  genre: '都市悬疑',
  style: '冷峻克制',
  totalChapters: 10,
  stage: 'serial',
  parts: {},
  seed: '一个修表匠收到一块不该存在的手表。',
  idea: ideaFixture,
  master: '# 总纲\n\n## 第一幕 · 建\n- 雨夜收表',
  arc: {
    text: '## 第1段 · 表声（ch001–ch004）',
    segments: [
      { index: 1, name: '表声', from: 1, to: 4, state: '沈默知道表和码头有关', must: ['收到表'], resolves: [] },
      { index: 2, name: '长夜', from: 5, to: 10, state: '真相到手', must: ['拿到第七页'], resolves: ['撕掉的第七页'] },
    ],
  },
  steer: [{ done: true, text: '让顾九提前暴露（第 4–6 章的章纲已采纳）' }],
  storySoFar: '# 全书前情\n\n## ch001–ch003\n\n沈默收到表，发现账册少了第七页。',
  finalized: 6,
}
const schemaFixture = {
  characters: { label: '人物', prefix: 'char.', fields: [{ key: 'name', label: '名字' }, { key: 'importance', label: '重要度' }, { key: 'faction', label: '所属势力', ref: 'factions' }, { key: 'location', label: '所在地', ref: 'locations' }, { key: 'holds', label: '持有物品', list: true, ref: 'items' }], sections: ['外貌', '动机', '言行史'] },
  factions: { label: '势力', prefix: 'fac.', fields: [{ key: 'name', label: '名字' }, { key: 'type', label: '类型' }, { key: 'relations', label: '对外关系', list: true }, { key: 'color', label: '地图颜色' }], sections: ['目标'] },
  locations: { label: '地点', prefix: 'loc.', fields: [{ key: 'name', label: '名字' }, { key: 'type', label: '类型' }, { key: 'parent', label: '所在板块', ref: 'locations' }, { key: 'faction', label: '所属势力', ref: 'factions' }, { key: 'terrain', label: '地形' }, { key: 'adjacent', label: '相邻板块', list: true }, { key: 'control_history', label: '归属变更', list: true }], sections: ['描述'] },
  items: { label: '物品', prefix: 'item.', fields: [{ key: 'name', label: '名字' }, { key: 'owner', label: '持有者', ref: 'characters' }], sections: ['来历'] },
  worldview: { label: '世界观', prefix: 'world.', fields: [{ key: 'name', label: '名字' }], sections: ['规则'] },
  power: { label: '力量体系', prefix: 'power.', fields: [{ key: 'name', label: '名字' }], sections: ['等级'] },
  timeline: { label: '时间线', prefix: 'tl.', fields: [{ key: 'name', label: '名字' }], sections: ['事件'] },
  relationships: { label: '关系', prefix: 'rel.', fields: [{ key: 'name', label: '名字' }], sections: ['描述'] },
  foreshadowings: { label: '伏笔', prefix: 'fs.', fields: [{ key: 'name', label: '名字' }], sections: ['描述'] },
  plotlines: { label: '情节线', prefix: 'plot.', fields: [{ key: 'name', label: '名字' }], sections: ['描述'] },
}
const worldFixture = {
  schema: schemaFixture,
  choices: { 'characters.importance': ['protagonist', 'antagonist', 'major', 'supporting'], 'locations.type': ['region', 'city', 'site'], 'locations.terrain': ['平原', '山地', '城区'] },
  names: { 'char.shen': '沈默', 'fac.gang': '码头帮', 'loc.dock': '码头区', 'loc.old': '老城区', 'loc.pier': '七号码头' },
  cards: [
    { id: 'char.shen', folder: 'characters', kind: 'character', name: '沈默', pending: false, fields: { name: '沈默', importance: 'protagonist', faction: '', location: 'loc.pier', holds: [] }, intro: '', sections: [{ title: '外貌', text: '瘦高' }, { title: '言行史', text: '- 第2章：第一次去了七号码头。' }], appearsIn: [1, 2] },
    { id: 'fac.gang', folder: 'factions', kind: 'faction', name: '码头帮', pending: false, fields: { name: '码头帮', type: '帮派', relations: [], color: '#b5533c' }, intro: '', sections: [{ title: '目标', text: '守住码头' }], appearsIn: [] },
    { id: 'loc.dock', folder: 'locations', kind: 'location', name: '码头区', pending: false, fields: { name: '码头区', type: 'region', parent: '', faction: 'fac.gang', terrain: '城区', adjacent: ['loc.old|沿江路|步行二十分钟'], control_history: [] }, intro: '', sections: [{ title: '描述', text: '柴油味' }], appearsIn: [] },
    { id: 'loc.old', folder: 'locations', kind: 'location', name: '老城区', pending: false, fields: { name: '老城区', type: 'region', parent: '', faction: '', terrain: '城区', adjacent: ['loc.dock|沿江路|步行二十分钟'], control_history: [] }, intro: '', sections: [], appearsIn: [] },
    { id: 'loc.pier', folder: 'locations', kind: 'location', name: '七号码头', pending: true, fields: { name: '七号码头', type: 'site', parent: 'loc.dock', faction: '', terrain: '', adjacent: [], control_history: [] }, intro: '', sections: [], appearsIn: [] },
  ],
  rounds: { core: 'done', extras: 'failed', links: 'done' },
  failedRounds: true,
}
const mapFixture = {
  svg: '<svg><path data-region="loc.dock"/></svg>',
  empty: false,
  width: 1200,
  height: 800,
  regions: [
    { id: 'loc.dock', name: '码头区', terrain: '城区', faction: 'fac.gang', x: 700, y: 400, fixed: true },
    { id: 'loc.old', name: '老城区', terrain: '城区', faction: '', x: 400, y: 400, fixed: false },
  ],
  sites: [{ id: 'loc.pier', name: '七号码头', parent: 'loc.dock', x: 720, y: 420 }],
  factions: [{ id: 'fac.gang', name: '码头帮', color: '#b5533c' }],
  roads: [{ a: 'loc.dock', b: 'loc.old', via: '沿江路', travel: '步行二十分钟', kind: 'land' }],
  orphanSites: 1,
  lastChapter: 6,
  chapter: null,
  route: { days: 0.014, regions: [{ id: 'loc.old', name: '老城区' }, { id: 'loc.dock', name: '码头区' }], legs: [{ from: '老城区', to: '码头区', via: '沿江路', travel: '步行二十分钟', kind: 'land' }] },
}
const mindEntry1 = {
  chapter: 1,
  source: 'auto',
  at: 1,
  learned: [{ text: '顾九知道第七页的下落', about: 'char.gu' }],
  suspects: [{ text: '顾九在撒谎', about: 'char.gu' }],
  misbeliefs: [{ text: '账册只剩七页', about: '' }],
  goal: '找到送表的人',
  plan: '先试探顾九',
  emotion: '警觉',
  note: '确认顾九不是旁观者。',
  stances: [{ toward: 'char.gu', attitude: '戒备' }],
}
const mindsFixture = {
  book: bookA.dir,
  title: '长夜未至',
  chapter: 2,
  latestFinalized: 2,
  nextChapter: 3,
  minds: [
    {
      id: 'char.shen',
      name: '沈默',
      role: '修表匠',
      importance: 'protagonist',
      status: '在世',
      chapter: 2,
      hasState: true,
      updatedAt: 11,
      goal: '找到送表的人',
      plan: '先试探顾九',
      emotion: '警觉',
      knowledge: [
        { kind: 'learned', text: '顾九知道第七页的下落', about: 'char.gu', aboutName: '顾九', chapter: 1 },
        { kind: 'suspect', text: '顾九在撒谎', about: 'char.gu', aboutName: '顾九', chapter: 2 },
        { kind: 'misbelief', text: '账册只剩七页', chapter: 1 },
      ],
      learned: [{ text: '顾九知道第七页的下落', about: 'char.gu', aboutName: '顾九', chapter: 1 }],
      suspects: [{ text: '顾九在撒谎', about: 'char.gu', aboutName: '顾九', chapter: 2 }],
      misbeliefs: [{ text: '账册只剩七页', chapter: 1 }],
      stances: [{ toward: 'char.gu', towardName: '顾九', attitude: '戒备', chapter: 1 }],
      ownSecret: { text: '他认得表盖上的字。' },
      secretBoundaries: [
        { secretOf: 'char.gu', ownerName: '顾九', status: 'knows', chapter: 1, source: 'auto' },
        { secretOf: 'char.fu', ownerName: '老傅', status: 'unaware', chapter: null, source: '' },
      ],
      timeline: [mindEntry1],
      latestEntry: mindEntry1,
    },
    {
      id: 'char.gu',
      name: '顾九',
      role: '码头帮话事人',
      importance: 'antagonist',
      status: '在世',
      chapter: 2,
      hasState: false,
      updatedAt: 0,
      goal: '',
      plan: '',
      emotion: '',
      knowledge: [],
      learned: [],
      suspects: [],
      misbeliefs: [],
      stances: [],
      ownSecret: { text: '撕掉第七页的就是他。' },
      secretBoundaries: [{ secretOf: 'char.shen', ownerName: '沈默', status: 'unaware', chapter: null, source: '' }],
      timeline: [],
      latestEntry: null,
    },
  ],
}
const pendingFixture = [
  { id: 'p1', gate: 'batch', gateLabel: '章纲', key: 'batch-001', title: '第 1–5 章的章纲', summary: '第1章「雨夜来的包裹」…', files: [], chapter: null, blocking: true },
  { id: 'p2', gate: 'facts', gateLabel: '设定变更', key: 'ch003', title: '第 3 章带来 2 处重大设定变更', summary: '「顾九」状态变为已故', files: [], chapter: 3, blocking: false },
]

const v4 = (name, fn) => {
  try {
    const { missing, extra = '' } = fn()
    check(name, missing.length === 0, missing.length ? `缺：${missing.join('、')}` : extra)
  } catch (error) {
    check(name, false, String(error?.stack ?? error).slice(0, 400))
  }
}
const lacks = (text, need) => need.filter(item => !text.includes(item))

// 新建：一句话就能开始
v4('新建表单（只要一句点子）', () => {
  debug.set({ ...base })
  hookCursor = 0
  const text = textOf(debug.components.CreateForm({ onCancel() {}, onDone() {} }))
  return { missing: lacks(text, ['你想写什么？', '打算写多长', '短篇', '中篇', '长篇', '怎么写', '我来把关', '全交给墨阁', '我自己写正文', '我已经想好书名和题材了', '创建并进入立项', '取消']) }
})
v4('新建表单 · 全交给墨阁的按钮明说会立即开写', () => {
  const label = debug.helpers.createButtonText
  const missing = []
  if (label('auto', false) !== '创建并交给墨阁开写') missing.push('auto 模式按钮没明说会开写')
  if (label('auto', true) !== '正在交给墨阁…') missing.push('auto 模式提交中文案')
  if (label('review', false) !== '创建并进入立项') missing.push('审核式默认按钮不应变成自动开写')
  if (label('cowrite', false) !== '创建并进入立项') missing.push('共写默认按钮不应变成自动开写')
  return { missing }
})
v4('新建表单 · 默认带一个看得见的调用上限', () => {
  debug.set({ ...base })
  hookCursor = 0
  const tree = debug.components.CreateForm({ onCancel() {}, onDone() {} })
  const input = collect(tree, node => node.type === 'input' && node.props?.['data-nf-input'] === 'create-max-calls')[0]
  const missing = lacks(textOf(tree), ['调用上限（全书）', '填 0 = 不设上限'])
  if (!input) missing.push('缺少调用上限输入')
  else if (String(input.props.value) !== '400') missing.push(`中篇默认上限=${input.props.value}`)
  return { missing }
})
v4('新建表单 · 新书默认字数硬门提前说明', () => {
  debug.set({ ...base })
  hookCursor = 0
  const text = textOf(debug.components.CreateForm({ onCancel() {}, onDone() {} }))
  return { missing: lacks(text, ['每章至少写到本章目标的 85%', '初稿过短会先补一次', '以后都能在设置里改']) }
})

// 书架：还没写起来的书显示阶段与点子
v4('书架（新书显示阶段与点子）', () => {
  const fresh = { ...bookB, dir: 'T:\\目录\\新书', title: '新书-261117', titlePending: true, stage: 'idea', stageLabel: '立项', nextLabel: '开始立项', seed: '一个修表匠收到一块不该存在的手表。', pending: 0, totalChapters: 60, finalized: 0, chapters: 0 }
  const text = renderAt({ route: { name: 'shelf' }, state: null, books: [bookA, fresh] })
  return { missing: lacks(text, ['还没起名的新书', '立项', '一个修表匠收到', '开始立项', '定稿 0/60 章', '长夜未至']) }
})
v4('书架 · 两本书并行时各自显示任务标签，不共用单槽', () => {
  const text = renderAt({
    route: { name: 'shelf' },
    state: null,
    books: [
      { ...bookA, running: true, runningJob: { id: 'j-a', label: '全部写完', text: '写第 7 章' } },
      { ...bookB, running: true, runningJob: { id: 'j-b', label: '自动连载', text: '审校第 4 章' } },
    ],
  })
  return { missing: lacks(text, ['正在写 · 全部写完', '正在写 · 自动连载']) }
})
v4('书架空态给出第一步', () => {
  const text = renderAt({ route: { name: 'shelf' }, state: null, books: [] })
  return { missing: lacks(text, ['有一句话的念头就能开始', '写下第一个点子']) }
})

// 书工作台 × 五个阶段
v4('书工作台 · 点子阶段', () => {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('seed', { action: 'seed', label: '写下你的点子', hint: '一句话就够：谁，遇到了什么事。' }), { seed: '', logline: '', titlePending: true, chapters: [], cards: {} }),
    ideation: { seed: '', step: 'seed', mode: 'review', interview: null, pitches: null, idea: null },
  })
  return { missing: lacks(text, ['点子', '立项', '总纲', '章位表', '连载', '完本', '这本书还没有名字', '你的点子', '就写这个']) }
})
v4('书工作台 · 立项（等着提问）', () => {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('idea', { action: 'interview', label: '开始立项', hint: '墨阁先问你几个问题，点选即可。' }), { chapters: [], logline: '' }),
    ideation: { seed: '一个修表匠收到一块不该存在的手表。', step: 'interview', mode: 'review', interview: null, pitches: null, idea: null },
  })
  return { missing: lacks(text, ['开始立项', '几个问题', '问我几个问题', '不用问，直接替我定', '一个修表匠收到']) }
})
v4('立项向导 · 回答问题', () => {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('idea', { action: 'answer', label: '回答几个问题', hint: '还差 2 个问题就能看到方向。' }), { chapters: [], logline: '' }),
    ideation: { seed: '一个修表匠收到一块不该存在的手表。', step: 'answer', mode: 'review', interview: interviewFixture, pitches: null, idea: null },
  })
  return { missing: lacks(text, ['我的理解：', '修表匠最想弄清楚什么？', '表是谁送来的', '结局落在哪边？', '看三个方向', '这些都由你定', '换一批问题', '还差 2 个问题']) }
})
v4('立项向导 · 选方向', () => {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('idea', { action: 'choose', label: '选一个方向', hint: '选定后生成故事核。' }), { chapters: [], logline: '' }),
    ideation: { seed: '一个修表匠收到一块不该存在的手表。', step: 'choose', mode: 'review', interview: { ...interviewFixture, answers: { q1: '表是谁送来的' } }, pitches: pitchesFixture, idea: null },
  })
  return { missing: lacks(text, ['选个方向', '旧账', '替身', '长夜', '修表匠卷进码头旧案。', '就按这个立项', '换一批', '已回答 1 / 2 个']) }
})
v4('书工作台 · 蓝图阶段', () => {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('blueprint', { action: 'foundation', label: '搭建蓝图', hint: '还缺：总纲、章位表、世界设定。' }), { chapters: [], finalized: 0, words: 0 }),
  })
  return { missing: lacks(text, ['搭建蓝图', '还缺：总纲、章位表、世界设定。', '故事核', '总纲', '章位表', '世界', '地图', '修表匠沈默为了弄清']) }
})
v4('书工作台 · 连载（待确认箱 + 转向）', () => {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('serial', { action: 'pending', label: '有 1 项等你确认', hint: '第 1–5 章的章纲', pendingId: 'p1' }), { pending: pendingFixture }),
    focusPending: 'p1',
  })
  return { missing: lacks(text, ['有 1 项等你确认', '等你确认 · 2', '章纲', '第 1–5 章的章纲', '采用并继续', '打回…', '看章纲', '设定变更', '不采用…', '接下来我想', '让顾九提前暴露', '记下', '6 / 10 章', '创作方式', '审核式']) }
})
v4('书工作台 · 「这次怎么写」出口与 Run Sheet 的初始清单', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), { maxChaptersPerCall: 3 })
  const closed = renderAt({ route: { name: 'book', book: bookA.dir }, state })
  const open = renderAt({ route: { name: 'book', book: bookA.dir }, state, runSheet: true })
  return {
    missing: [
      ...lacks(closed, ['这次怎么写…']),
      ...lacks(open, ['这次怎么写', '说说这次怎么写', '将这样做', '写 1 章', '按关口定稿', '正常审校', '确认并开始', '展开详细设置']),
    ],
  }
})
v4('书内导航 · 概览/章节/设定/运行/设置 五个入口，当前页高亮', () => {
  const tree = treeAt({ route: { name: 'book', book: bookA.dir }, state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })) })
  const buttons = collect(tree, node => typeof node.props?.className === 'string' && node.props.className.includes('nf-booknavbtn'))
  const labels = buttons.map(button => textOf(button))
  const active = buttons.filter(button => button.props.className.includes(' on')).map(button => textOf(button))
  const missing = lacks(labels.join('|'), ['概览', '章节', '设定', '运行', '设置'])
  if (!active.includes('概览')) missing.push('当前页「概览」没有被高亮')
  return { missing }
})
v4('书内导航 / 运行 Dock · 待确认数量常驻，审核式停下也看得见', () => {
  const state = v4State(stage('serial', { action: 'pending', label: '去确认这 1 项', hint: '' }))
  state.pending = [{ id: 'p7', gate: 'finalize', gateLabel: '定稿', title: '第 7 章等你确认定稿', summary: '', chapter: 7, blocking: true, createdAt: Date.now() }]
  const tree = treeAt({ route: { name: 'settings', book: bookA.dir }, state })
  const text = textOf(tree)
  const missing = lacks(text, ['概览 · 1 项待确认', '有 1 项等你确认', '去处理'])
  const dock = collect(tree, node => node.props?.['data-nf-action'] === 'run-dock-waiting')
  if (dock.length !== 1) missing.push(`待确认 Dock 数量=${dock.length}`)
  return { missing }
})
v4('运行页 · 历史可点开看完整时间线和结果', () => {
  const runs = [{ id: 'r1', label: '审校 ch001', status: 'done', source: 'tool', startedAt: 1000, finishedAt: 2000 }]
  const fullText = '完整结果'.repeat(160)
  const tree = treeAt({
    route: { name: 'runs', book: bookA.dir },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    runs,
    run: null,
    runPicked: {
      id: 'r1',
      loading: false,
      error: '',
      events: [
        { seq: 1, type: 'run-start', at: 1000, label: '审校 ch001', source: 'tool' },
        { seq: 2, type: 'llm-progress', at: 1500, text: '逐字进度不该铺满时间线' },
        { seq: 3, type: 'run-end', at: 2000, status: 'done' },
      ],
      run: { id: 'r1', label: '审校 ch001', status: 'done', source: 'tool', startedAt: 1000, finishedAt: 2000, result: { text: fullText }, steps: [] },
    },
  })
  const text = textOf(tree)
  const missing = lacks(text, ['运行详情', '时间线', '开始运行（对话）', '运行结束：已完成', '另有 1 条逐字进度已省略'])
  if (text.includes('逐字进度不该铺满时间线')) missing.push('逐字进度仍然铺进了时间线')
  if (!text.includes(fullText)) missing.push('结果被截断')
  const buttons = collect(tree, node => node.type === 'button' && node.props?.['data-nf-action'] === 'run-history-open')
  if (buttons.length !== 1) missing.push(`历史按钮=${buttons.length}`)
  return { missing }
})
v4('书工作台 · 预测只属于「写下一章」；完本主按钮先选格式', () => {
  const missing = []
  const bpText = renderAt({ route: { name: 'book', book: bookA.dir }, state: v4State(stage('blueprint', { action: 'foundation', label: '搭建蓝图', hint: '还缺：总纲。' })) })
  if (bpText.includes('这一次：写第')) missing.push('蓝图阶段仍显示写章预测')
  const serialText = renderAt({ route: { name: 'book', book: bookA.dir }, state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })) })
  if (!serialText.includes('按历史约 3.2 次调用')) missing.push('预测没有使用服务端 estimate.callsPerChapter')
  if (serialText.includes('约 4 次调用')) missing.push('预测仍退回假的 4 次')
  const doneState = v4State(stage('done', { action: 'export', label: '导出成书', hint: '全书 6 章已定稿。' }), { finalized: 6 })
  const tree = treeAt({ route: { name: 'book', book: bookA.dir }, state: doneState })
  missing.push(...lacks(textOf(tree), ['导出成书']))
  const btn = collect(tree, node => node.type === 'button' && node.props?.['data-nf-action'] === 'next-step')[0]
  if (!btn) missing.push('找不到完本主按钮')
  else {
    btn.props.onClick()
    if (debug.store.exportMenu !== doneState.dir) missing.push(`主按钮没有打开导出菜单（${debug.store.exportMenu}）`)
  }
  const menuText = renderAt({ route: { name: 'book', book: bookA.dir }, state: doneState, exportMenu: doneState.dir })
  missing.push(...lacks(menuText, ['只导出已定稿的 6 章', '不会导出']))
  return { missing }
})
v4('书工作台 · 「一直写到完本」先确认范围与预算', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), {
    finalized: 6,
    totalChapters: 10,
    budget: { max: 0, used: 12, exceeded: false, near: false },
  })
  const tree = treeAt({ route: { name: 'book', book: bookA.dir }, state, runAllMenu: state.dir })
  const item = collect(tree, node => node.type === 'button' && node.props?.['data-nf-all'] === '0')[0]
  const missing = []
  if (!item) missing.push('缺少「一直写到完本」')
  else {
    item.props.onClick()
    const confirm = debug.store.confirm
    if (!confirm) missing.push('直接开跑，没有确认')
    else {
      if (confirm.title !== '一直写到完本') missing.push(`确认标题=${confirm.title}`)
      if (!String(confirm.message).includes('本书当前没有调用上限（不封顶）')) missing.push('没说明预算不封顶')
      if (!String(confirm.message).includes('预计约')) missing.push('没给预估调用')
      if (!String(confirm.message).includes('按这本书的历史约 3.2 次调用/章')) missing.push('确认框没有沿用服务端的估计值')
    }
  }
  return { missing }
})
v4('书工作台 · 没有历史用量时不假装能估调用数', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }))
  state.estimate = { known: false, remainingChapters: 54, finalized: 0, totalChapters: 60, calls: 0 }
  const overview = renderAt({ route: { name: 'book', book: bookA.dir }, state })
  const missing = []
  if (overview.includes('约 4 次调用')) missing.push('预测仍显示假估计 4 次')
  if (!overview.includes('还没有调用历史')) missing.push('概览没说明还没有调用历史')
  const tree = treeAt({ route: { name: 'book', book: bookA.dir }, state, runAllMenu: state.dir })
  const item = collect(tree, node => node.type === 'button' && node.props?.['data-nf-all'] === '0')[0]
  if (!item) missing.push('缺少「一直写到完本」')
  else {
    item.props.onClick()
    const confirm = debug.store.confirm
    if (!confirm) missing.push('直接开跑，没有确认')
    else if (!String(confirm.message).includes('还没有足够的历史用量')) missing.push('确认框把估不准的事说成了确定数字')
  }
  return { missing }
})
v4('章节页 · 独立的章节列表入口', () => {
  const text = renderAt({ route: { name: 'chapters', book: bookA.dir }, state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })) })
  return { missing: lacks(text, ['章节', '已定稿 6/10 章', '下一章第', '选择']) }
})
v4('章节页 · 全书完本后不说「下一章第 7 章」', () => {
  const state = v4State(stage('done', { action: 'export', label: '导出成书', hint: '' }), { finalized: 6, totalChapters: 6 })
  const text = renderAt({ route: { name: 'chapters', book: bookA.dir }, state })
  const missing = []
  if (text.includes('下一章')) missing.push('全书完本后章节页仍写「下一章」')
  if (!text.includes('已定稿 6/6 章 · 章节已全部定稿')) missing.push('没告诉作者章节已全部定稿')
  return { missing }
})
v4('运行页 · 当前/最近运行和状态', () => {
  const text = renderAt({
    route: { name: 'runs', book: bookA.dir },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    runs: [{ id: 'r1', label: '自动连载', status: 'done', source: 'tool', startedAt: Date.now() }],
    run: null,
  })
  const missing = lacks(text, ['运行', '最近运行', '自动连载', '已完成', '现在没有正在进行的运行'])
  if (text.includes('没有正在运行或最近的运行')) missing.push('有历史运行时仍说「没有最近的运行」')
  return { missing }
})
v4('运行页 · 完本后空态指向导出，不再叫作者「接着写」', () => {
  const text = renderAt({
    route: { name: 'runs', book: bookA.dir },
    state: v4State(stage('done', { action: 'export', label: '导出成书', hint: '' }), { finalized: 12, totalChapters: 12 }),
    runs: [],
    run: null,
  })
  const missing = lacks(text, ['全书已经完本', '导出成书'])
  if (text.includes('接着写一章')) missing.push('完本后运行页仍叫作者去点不存在的「接着写一章」')
  return { missing }
})
v4('刷新状态 · 服务端已无活动任务时，清掉本地 running 的旧 job', () => {
  const stale = debug.helpers.staleJobAfterState
  const missing = []
  if (!stale({ activeJob: null }, { status: 'running', book: bookA.dir }, bookA.dir)) missing.push('空 activeJob + 同书 running 旧 job 没判为应清')
  if (!stale({ activeJob: null }, { status: 'running' }, bookA.dir)) missing.push('job 没带 book 时没判为应清')
  if (stale({ activeJob: 'j1' }, { status: 'running', book: bookA.dir }, bookA.dir)) missing.push('服务端仍有活动任务却被误清')
  if (stale({ activeJob: null }, { status: 'done', book: bookA.dir }, bookA.dir)) missing.push('已完成 job 被当脏状态')
  if (stale({ activeJob: null }, { status: 'running', book: 'T:\\别的书' }, bookA.dir)) missing.push('另一本书的 running job 被误清')
  return { missing }
})
v4('多书切换 · 旧书的 job 轮询结果不会写进新书页面', () => {
  const belongs = debug.helpers.jobBelongsToBook
  const missing = []
  if (!belongs({ id: 'j1', book: bookA.dir }, bookA.dir)) missing.push('同书任务被判为不属于当前书')
  if (belongs({ id: 'j1', book: bookA.dir }, bookB.dir)) missing.push('A 书任务被塞给 B 书')
  if (belongs({ id: '', book: bookA.dir }, bookA.dir)) missing.push('没有 id 的响应被当成任务')
  if (!belongs({ id: 'legacy' }, bookA.dir)) missing.push('不带 book 的旧接口任务被误拒')
  return { missing }
})
v4('长任务进行中 · 新步骤到达时同步书页状态，且按步数变化 + 时间节流', () => {
  const due = debug.helpers.jobStateSyncDue
  const base = { jobId: 'j1', steps: 3, at: 100000, inFlight: false }
  const missing = []
  if (due(base, 'j1', 3, 200000)) missing.push('同一步数不应重复拉 /state')
  if (!due(base, 'j1', 4, 200000)) missing.push('出现新步骤后应同步 /state')
  if (due(base, 'j1', 4, 101000, 2500)) missing.push('节流窗口内不应猛拉 /state')
  if (!due(base, 'j1', 4, 103000, 2500)) missing.push('节流窗口过后新步骤应同步')
  if (!due(base, 'j2', 4, 100001, 2500)) missing.push('换了一个任务应立即同步')
  if (due({ ...base, inFlight: true }, 'j1', 9, 200000)) missing.push('已有同步请求在飞时不应叠请求')
  if (due(base, '', 9, 200000) || due(base, 'j1', NaN, 200000)) missing.push('缺 jobId/步数不应发请求')
  return { missing }
})
v4('书工作台 · 完本', () => {
  const text = renderAt({ route: { name: 'book', book: bookA.dir }, state: v4State(stage('done', { action: 'export', label: '导出成书', hint: '全书 10 章已定稿。' }), { finalized: 10 }) })
  return { missing: lacks(text, ['导出成书', '全书已完本', '10 / 10 章']) }
})
v4('书工作台 · 章节已完本但字数未达标要明说', () => {
  const text = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('done', { action: 'export', label: '导出成书', hint: '全书 12 章已定稿。' }), {
      finalized: 12,
      totalChapters: 12,
      words: 20292,
      targetWords: 30000,
      wordMin: 25500,
      wordsMet: false,
    }),
  })
  const missing = lacks(text, ['导出成书', '章节已完本 · 字数未达标', '章节已完本，但字数未达标：20292 / 30000 字', '至少写到 25500 字', '还差 5208 字'])
  if (text.includes('全书已完本')) missing.push('字数未达 85% 仍写「全书已完本」')
  return { missing }
})
v4('立项运行中 · 不再显示一个灰掉的「让墨阁替我立项」主按钮', () => {
  const state = v4State(stage('idea', { action: 'foundation', label: '让墨阁替我立项', hint: '自动补全故事核、总纲和设定，过程中的假设会记下来给你看。' }), { chapters: [], logline: '', finalized: 0, words: 0 })
  const base = { route: { name: 'book', book: bookA.dir }, state }
  const missing = []
  const idle = renderAt(base)
  if (!idle.includes('让墨阁替我立项')) missing.push('没运行时应该保留立项入口')
  const running = renderAt({ ...base, job: { id: 'j', action: 'autopilot', status: 'running', book: state.dir, steps: [], label: '全部写完' } })
  if (running.includes('让墨阁替我立项')) missing.push('运行中仍显示点不了的立项按钮')
  if (!running.includes('墨阁正在替你完成这一步')) missing.push('运行中没说明正在自动推进')
  return { missing }
})
v4('导出菜单：三种成品都给出去处', () => {
  const next = stage('done', { action: 'export', label: '导出成书', hint: '' })
  const render = patch => {
    const s = { ...base, state: v4State(next, { finalized: 10 }), ...patch }
    hookCursor = 0
    return textOf(debug.components.NextBlock({ s, stage: next }))
  }
  const open = render({ exportMenu: bookA.dir })
  const closed = render({})
  const empty = render({ exportMenu: bookA.dir, state: v4State(next, { finalized: 0 }) })
  const missing = lacks(open, ['导出', 'Markdown 文档', '纯文本', '电子书（epub）', '排进阅读器书架', 'Apple Books'])
  if (closed.includes('Markdown 文档')) missing.push('菜单没打开时不该摆出选项')
  if (closed.includes('导出 ▾')) missing.push('完本页已有「导出成书」主按钮，不应再叠一个重复的「导出 ▾」')
  if (empty.includes('电子书（epub）')) missing.push('没有定稿章时不该摆出导出选项')
  const serial = renderAt({ route: { name: 'book', book: bookA.dir }, state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), { finalized: 10 }) })
  if (!serial.includes('导出 ▾')) missing.push('连载中仍要保留小导出入口')
  return { missing }
})
v4('书工作台 · 别处正在写 / 上次被打断', () => {
  const busy = renderAt({ route: { name: 'book', book: bookA.dir }, state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), { busy: { owner: '自动连载', at: 1 } }) })
  const interrupted = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), { lastJob: { id: 'x', status: 'interrupted', error: '上次的任务被打断了。再点一次「下一步」就会从断点继续。', steps: [] } }),
  })
  return { missing: [...lacks(busy, ['这本书正在别处被使用（自动连载）']), ...lacks(interrupted, ['上次被打断了'])] }
})

// 任务：进行中可以停下；结束后说人话
v4('任务进行中（可停下）与结束文案', () => {
  const running = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    job: { id: 'j', action: 'autopilot', label: '自动连载', status: 'running', steps: [{ step: 'write', chapter: 7, text: '写 ch007：1226 字（v1，行文扫描 pass）' }], result: null, error: null },
  })
  const paused = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('serial', { action: 'pending', label: '有 1 项等你确认', hint: '' })),
    job: { id: 'j', action: 'autopilot', label: '自动连载', status: 'done', steps: [], result: { wrote: 0, finalizedTotal: 6, totalChapters: 10, blocked: null, paused: { gate: 'finalize', title: '第 7 章「纸屑落在鞋面」可以定稿了', message: '1226 字 · 审校通过' }, complete: false }, error: null },
  })
  const blocked = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('serial', { action: 'autopilot', label: '继续第 7 章', hint: '' })),
    job: { id: 'j', action: 'autopilot', label: '自动连载', status: 'done', steps: [], result: { wrote: 0, finalizedTotal: 6, totalChapters: 10, blocked: { phase: 'review', chapter: 7, message: '审校没有完成。这一章先停在草稿，没有定稿。' }, paused: null, complete: false }, error: null },
  })
  const cancelled = renderAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('serial', { action: 'autopilot', label: '继续第 7 章', hint: '' })),
    job: { id: 'j', action: 'autopilot', label: '自动连载', status: 'cancelled', steps: [], result: null, error: '已取消。已经写好的部分都留着，下次从这里接着来。' },
  })
  return {
    missing: [
      ...lacks(running, ['正在自动连载', '写 ch007：1226 字', '停下', '可以离开这个页面，任务不会中断']),
      ...lacks(paused, ['停下来等你：第 7 章「纸屑落在鞋面」可以定稿了']),
      ...lacks(blocked, ['停在审校（第 7 章）：审校没有完成']),
      ...lacks(cancelled, ['已取消。已经写好的部分都留着']),
    ],
  }
})

// Phase 0：任何来源（面板/对话）的 run 都在全局 Run Dock 与运行抽屉里实时可见
v4('运行 Dock · 进行中显示当前模型/字数/第几章，并能停下', () => {
  const now = Date.now()
  const run = {
    id: 'r1',
    source: 'tool',
    action: 'autopilot',
    label: '自动连载',
    status: 'running',
    startedAt: now - 5000,
    current: { phase: 'write', chapter: 5, startedAt: now - 2000, llm: { label: 'write-ch005', model: 'fake/fake-1', chars: 320, reasoningChars: 0, startedAt: now - 1500 } },
    lastStep: null,
  }
  const text = renderAt({ run, runOpen: false })
  return { missing: lacks(text, ['对话', '正在自动连载', '写手模型写正文（第 5 章）', 'fake/fake-1', '已收 320 字', '查看', '停下']), forbidden: ['上一步：'].filter(word => text.includes(word)) }
})

v4('运行抽屉 · 时间线把阶段开始/模型事件/完成步骤分开', () => {
  const now = Date.now()
  const run = {
    id: 'r2',
    source: 'tool',
    action: 'autopilot',
    label: '自动连载',
    status: 'running',
    startedAt: now - 6000,
    current: { phase: 'write', chapter: 5, startedAt: now - 2000, llm: { label: 'write-ch005', model: 'fake/fake-1', chars: 320, reasoningChars: 0, startedAt: now - 1500 } },
    lastStep: null,
  }
  const events = [
    { seq: 1, type: 'run-start', at: now - 6000, source: 'tool' },
    { seq: 2, type: 'phase-start', at: now - 5000, phase: 'write', chapter: 5 },
    { seq: 3, type: 'llm-start', at: now - 1500, label: 'write-ch005', model: 'fake/fake-1' },
    { seq: 4, type: 'llm-progress', at: now - 800, label: 'write-ch005', chars: 320 },
  ]
  const text = renderAt({ run, runEvents: events, runOpen: true })
  return {
    missing: lacks(text, ['自动连载', '正在运行', '对话 · ', '开始写正文 · 第 5 章', '写手模型写正文 开始调用 · fake/fake-1', '时间线', '模型调用中', '停下', '最近运行']),
  }
})

v4('运行抽屉 · 空闲时仍可看最近运行记录', () => {
  const text = renderAt({
    run: null,
    runEvents: [],
    runOpen: true,
    runs: [
      { id: 'old1', label: '自动连载', status: 'done', source: 'tool', startedAt: Date.now() - 60000 },
      { id: 'old2', label: '写正文', status: 'error', source: 'panel', startedAt: Date.now() - 90000 },
    ],
  })
  return { missing: lacks(text, ['现在没有在运行的任务', '最近运行', '自动连载', '已完成', '写正文', '出错了']) }
})

// 章：等确认的定稿、审校意见、编辑
v4('章 · 显示戏剧契约', () => {
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 1 },
    chapter: {
      ...chapterFixture,
      outline: { ...chapterFixture.outline, goal: '在关店前找到第二个买主', opposition: '老周咬定没见过这块表', turn: '表盖内侧照出一行字', cost: '承认自己也撒了谎' },
    },
  })
  return { missing: lacks(text, ['这一章的戏剧契约', '目标：在关店前找到第二个买主', '阻碍：老周咬定没见过这块表', '转折：表盖内侧照出一行字', '代价：承认自己也撒了谎', '改章纲']) }
})

v4('章 · 等你确认定稿 + 审校意见', () => {
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 7 },
    state: v4State(stage('serial', { action: 'pending', label: '有 1 项等你确认', hint: '' }), { pending: [{ id: 'p7', gate: 'finalize', gateLabel: '定稿', key: 'ch007', title: '第 7 章可以定稿了', summary: '', chapter: 7, blocking: true }] }),
    chapter: {
      ...chapterFixture,
      n: 7,
      status: 'draft',
      version: 'v2',
      pendingId: 'p7',
      review: { fresh: true, overall: 'warn', issues: [{ severity: 'warn', where: '他合上表盖', problem: '收束偏快', fix: '补一个动作' }], highlights: ['用纸屑的数量写紧张'] },
    },
  })
  return { missing: lacks(text, ['这一章等你确认定稿', '定稿', '编辑', '审校通过，有几条提醒', '建议改', '收束偏快', '改法：补一个动作', '写得好的地方', '写一句意见', '按这句话改', '草稿', 'v2']) }
})
v4('章 · 稿子改过后审校过期', () => {
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 1 },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    chapter: { ...chapterFixture, changed: true, version: 'v2', review: { fresh: false, overall: 'pass', issues: [], highlights: [] } },
  })
  return { missing: lacks(text, ['已定稿 · 有未定稿的修改', '之前的审校意见不再作数', '审校这一版']) }
})
v4('章 · 编辑（保存为新版本）', () => {
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 1 },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    chapter: { ...chapterFixture, targetWords: 1200, outline: { ...chapterFixture.outline, summary: '沈默在雨里关店。' } },
    editing: true,
  })
  return { missing: lacks(text, ['保存为新版本', '不改了', '/ 1200 字', '保存不会覆盖旧版本', '章纲：沈默在雨里关店。']) }
})
v4('章节 · 批量选择最多 20 章：全选只选前 20，并说明上限', () => {
  const chapters = Array.from({ length: 30 }, (_, index) => ({ n: index + 1, title: `第${index + 1}章`, status: 'draft', words: 100, versions: 1 }))
  const state = { ...v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })), chapters }
  const base = { route: { name: 'chapters', book: bookA.dir }, state, selecting: true, selected: [], showAllChapters: true }
  const tree = treeAt(base)
  const missing = lacks(textOf(tree), ['一次最多 20 章', '已选 0'])
  const all = collect(tree, node => node.type === 'button' && node.props?.['data-nf-action'] === 'select-all')[0]
  if (!all) missing.push('缺少全选按钮')
  else {
    all.props.onClick()
    if (debug.store.selected.length !== 20) missing.push(`全选后已选 ${debug.store.selected.length} 章`)
    if (debug.store.selected[0] !== 1) missing.push('全选应从前 20 章开始')
  }
  const tree2 = treeAt({ ...base, selected: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20] })
  const row21 = collect(tree2, node => node.type === 'button' && node.props?.['data-nf-row'] === '21')[0]
  if (!row21) missing.push('找不到第 21 章行')
  else {
    row21.props.onClick()
    if (debug.store.selected.length !== 20) missing.push(`满 20 章后还能继续选（${debug.store.selected.length}）`)
    if (!String(debug.store.notice ?? '').includes('一次最多处理 20 章')) missing.push('选满后再点没有提示')
  }
  return { missing }
})
v4('章编辑器 · 墨的选区改写条（不选中也有清楚的引导）', () => {
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 1 },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    chapter: { ...chapterFixture, targetWords: 1200 },
    editing: true,
  })
  return { missing: lacks(text, ['墨', '选中正文里的一段文字后：', '润色', '精简', '扩写', '按要求改']) }
})

v4('章编辑器 · 保存失败时错误就显示在编辑区', () => {
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 1 },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    chapter: { ...chapterFixture, targetWords: 1200 },
    editing: true,
    error: '保存失败：网络断了',
  })
  return { missing: lacks(text, ['保存为新版本', '保存失败：网络断了']) }
})

v4('章纲编辑器 · 有「让墨阁补一版」的入口（先出建议，作者再采用）', () => {
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 1 },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    chapter: { ...chapterFixture, targetWords: 1200 },
    outlineEdit: true,
  })
  return { missing: lacks(text, ['改章纲', '让墨阁补一版', '保存章纲']) }
})
v4('章 · 共写时空章由作者写', () => {
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 7 },
    state: v4State(stage('serial', { action: 'write-self', label: '写第 7 章', hint: '', chapter: 7 })),
    chapter: { ...chapterFixture, n: 7, status: 'planned', text: '', words: 0, versions: [], authorWrites: true },
  })
  return { missing: lacks(text, ['由你来写', '开始写这一章']) }
})

// 蓝图六栏
const bpState = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }))
const bp = (tab, patch = {}) => renderAt({ route: { name: 'blueprint', book: bookA.dir, tab }, state: bpState, blueprint: blueprintFixture, world: worldFixture, map: mapFixture, minds: mindsFixture, facts: [], ...patch })
v4('蓝图 · 故事核', () => ({ missing: lacks(bp('core'), ['故事核', '总纲', '章位表', '世界', '地图', '记事', '一句话故事', '主题', '他想要什么', '结局基调', '故事梗概', '替你做的假设', '故事发生在一座临江的城市。', '书名候选', '《第七页》', '最初的点子', '保存', '蓝图 · 故事核']) }))
v4('蓝图 · 故事核还没定', () => ({ missing: lacks(bp('core', { blueprint: { ...blueprintFixture, idea: null } }), ['故事核还没定', '去立项']) }))
v4('蓝图 · 角色视界（私有时间线、边界、补一笔、按需代理）', () => {
  const text = bp('minds')
  return {
    missing: lacks(text, [
      '角色视界',
      '每个人只活在自己知道的世界里',
      '沈默',
      '顾九',
      '此刻目标：找到送表的人',
      '眼下打算：先试探顾九',
      '知道 · ch001',
      '怀疑 · ch002',
      '误信 · ch001',
      '认知边界 · 旁人的秘密',
      '顾九：已知',
      '老傅：还不知道',
      '私有时间线',
      '保存后这一章记为作者手填，自动回写不会覆盖',
      '补一笔 / 修正第 2 章',
      '保存这一份',
      '让沈默只凭自己的视界想想这一幕',
      '让他此刻想想',
      '补齐主要角色视界（1/2）',
    ]),
  }
})
v4('蓝图 · 角色视界（还没有人物卡时给出路）', () => {
  const text = bp('minds', { minds: { ...mindsFixture, minds: [] } })
  return { missing: lacks(text, ['还没有角色视界', '去「世界」建人物']) }
})
v4('蓝图 · 角色视界（按需代理按钮在没写见闻时禁用）', () => {
  const tree = treeAt({ route: { name: 'blueprint', book: bookA.dir, tab: 'minds' }, state: bpState, minds: mindsFixture })
  const button = collect(tree, node => node.props?.['data-nf-action'] === 'mind-act')[0]
  const missing = []
  if (!button) missing.push('找不到让他此刻想想按钮')
  else if (button.props.disabled !== true) missing.push('空见闻时按钮没有禁用')
  const scene = collect(tree, node => node.props?.['data-nf-input'] === 'mind-scene')[0]
  if (!scene) missing.push('缺少见闻输入框')
  return { missing }
})
v4('角色视界 · 提案带入「补一笔」时预填目标/打算/心绪，保存前仍只是表单', () => {
  hookCursor = 0
  const tree = debug.components.MindEditor({
    book: bookA.dir,
    mind: mindsFixture.minds[0],
    chapter: 1,
    seed: { goal: '试演里的意图', plan: '试演里的动作', emotion: '试演里的心里话' },
  })
  const valueOf = name => collect(tree, node => (node.type === 'input' || node.type === 'textarea') && node.props?.['data-nf-input'] === name)[0]?.props?.value
  const missing = []
  if (valueOf('mind-goal') !== '试演里的意图') missing.push('目标未按种子预填')
  if (valueOf('mind-plan') !== '试演里的动作') missing.push('打算未按种子预填')
  if (valueOf('mind-emotion') !== '试演里的心里话') missing.push('心绪未按种子预填')
  if (!valueOf('mind-note')) missing.push('原有备注不应被种子清掉')
  if (!valueOf('mind-learned')) missing.push('原有认知不应被种子清掉')
  return { missing }
})
v4('蓝图 · 角色视界（回填任务进度显示已整理章数，不借用全书定稿章数）', () => {
  const text = renderAt({
    route: { name: 'blueprint', book: bookA.dir, tab: 'minds' },
    state: bpState,
    minds: mindsFixture,
    job: {
      id: 'mind-job',
      action: 'minds-sync',
      label: '整理角色视界',
      status: 'running',
      steps: [{ step: 'minds', chapter: 2, updated: 3, text: '整理 ch002 的角色视界：更新 3 人', at: Date.now() }],
      result: null,
      error: null,
      startedAt: Date.now() - 5000,
    },
  })
  return { missing: lacks(text, ['正在整理角色视界', '已整理到第 2 /', '整理 ch002 的角色视界：更新 3 人']) }
})
v4('蓝图 · 总纲', () => ({ missing: lacks(bp('master'), ['三幕走向', '保存', '让墨阁重写', '重写总纲', '快照']) }))
v4('蓝图 · 章位表', () => ({ missing: lacks(bp('arc'), ['全书 10 章分成几段', '表声', '长夜', '第 1–4 章', '必须发生', '拿到第七页', '要回收', '已定稿 6 / 10 章', '逐段改', '改文字', '重排章位表']) }))
v4('章位表 · 逐段改的入口说明', () => {
  const text = bp('arc')
  const missing = lacks(text, ['逐段改'])
  // 整篇文本框只在「改文字」里出现：默认视图不该是一大片 textarea
  if (!text.includes('改文字')) missing.push('缺少「改文字」入口')
  return { missing }
})
v4('蓝图 · 世界（列表）', () => ({ missing: lacks(bp('world'), ['人物 1', '势力 1', '地点 3', '物品 0', '规则与年表 0', '沈默', '主角', '在七号码头', '＋ 人物', '上次有一部分没生成出来', '全部重做…', '从左边选一张人物卡']) }))
v4('蓝图 · 世界（编辑板块卡）', () => {
  const text = bp('world', { cardSel: { group: 'locations', id: 'loc.dock' } })
  return { missing: lacks(text, ['码头区', '板块', '城区', '码头帮', '七号码头', '待补', '相邻板块', '老城区', '移除', '还没有易主过', '描述', '保存', '删除这张卡', 'loc.dock']) }
})
v4('蓝图 · 世界（新建卡）', () => ({ missing: lacks(bp('world', { cardSel: { group: 'characters', creating: 'characters' } }), ['新建人物', '名字', '重要度', '建卡']) }))
v4('设定卡编辑器 · 墨的「补全这张卡」与「从文字提取」入口', () => {
  const text = bp('world', { cardSel: { group: 'characters', id: 'char.shen' } })
  return { missing: lacks(text, ['补全这张卡', '从文字提取…', '保存', '名字']) }
})
v4('蓝图 · 世界（空）', () => ({ missing: lacks(bp('world', { world: { ...worldFixture, cards: [], failedRounds: false } }), ['还没有设定', '生成世界设定']) }))
v4('设定 · 引用字段显示当前卡的名字（不再是原生下拉）', () => {
  const text = bp('world', { cardSel: { group: 'characters', id: 'char.shen' } })
  return { missing: lacks(text, ['沈默', '所在地', '七号码头']) }
})
v4('设定 · 左栏卡列表有搜索框与空结果提示', () => {
  const tree = treeAt({ route: { name: 'blueprint', book: bookA.dir, tab: 'world' }, state: bpState, blueprint: blueprintFixture, world: worldFixture, map: mapFixture, facts: [], cardSel: { group: 'characters' } })
  const inputs = collect(tree, node => node.type === 'input' && node.props?.['data-nf-input'] === 'card-list-search')
  const missing = []
  if (inputs.length !== 1) missing.push(`搜索框数量=${inputs.length}`)
  if (inputs[0] && !String(inputs[0].props.placeholder ?? '').includes('在人物里搜')) missing.push(`占位=${inputs[0].props.placeholder}`)
  if (inputs[0] && inputs[0].props['aria-label'] !== '搜索人物') missing.push(`aria-label=${inputs[0].props['aria-label']}`)
  return { missing }
})
v4('设定 · 引用候选过滤（名字/别名/id/摘要，命中优先）', () => {
  const list = [
    { id: 'char.a', name: '沈默', aliases: ['修表的'], summary: '修表匠' },
    { id: 'char.b', name: '顾九', aliases: [], summary: '码头帮老大' },
    { id: 'char.c', name: '沈七', aliases: [], summary: '' },
  ]
  const byName = debug.helpers.filterCardRefs(list, '沈')
  const byAlias = debug.helpers.filterCardRefs(list, '修表')
  const byId = debug.helpers.filterCardRefs(list, 'char.b')
  const bySummary = debug.helpers.filterCardRefs(list, '码头帮')
  const none = debug.helpers.filterCardRefs(list, '不存在')
  const all = debug.helpers.filterCardRefs(list, '  ')
  const missing = []
  if (byName.map(item => item.id).join(',') !== 'char.a,char.c') missing.push(`名字命中=${byName.map(item => item.id).join(',')}`)
  if (byAlias.map(item => item.id).join(',') !== 'char.a') missing.push(`别名命中=${byAlias.map(item => item.id).join(',')}`)
  if (byId.map(item => item.id).join(',') !== 'char.b') missing.push(`id 命中=${byId.map(item => item.id).join(',')}`)
  if (bySummary.map(item => item.id).join(',') !== 'char.b') missing.push(`摘要命中=${bySummary.map(item => item.id).join(',')}`)
  if (none.length !== 0) missing.push('无匹配应为空')
  if (all.length !== 3) missing.push('空查询应返回全部')
  return { missing }
})
v4('设定 · 有「从一段文字建卡」入口', () => {
  const text = bp('world', { cardSel: { group: 'characters' } })
  return { missing: lacks(text, ['从一段文字建卡…']) }
})
v4('设定 · 文字建卡的建议属于别的分组时，切到那个分组再开表单', () => {
  const missing = []
  const loc = debug.helpers.cardSelForProposal('locations')
  if (loc.group !== 'locations' || loc.creating !== 'locations') missing.push(`地点=${JSON.stringify(loc)}`)
  const power = debug.helpers.cardSelForProposal('power')
  if (power.group !== 'rules' || power.creating !== 'power') missing.push(`力量体系=${JSON.stringify(power)}`)
  const fs = debug.helpers.cardSelForProposal('foreshadowings')
  if (fs.group !== 'threads' || fs.creating !== 'foreshadowings') missing.push(`伏笔=${JSON.stringify(fs)}`)
  return { missing }
})
v4('设定 · 从文字建卡的建议会预填新建表单', () => {
  const tree = treeAt({
    route: { name: 'blueprint', book: bookA.dir, tab: 'world' },
    state: bpState,
    blueprint: blueprintFixture,
    world: worldFixture,
    map: mapFixture,
    facts: [],
    cardSel: { group: 'characters', creating: 'characters' },
    cardSeed: { folder: 'characters', fields: { name: '沈默' }, sections: [{ title: '外貌', text: '左手少一截小指。' }] },
  })
  const text = textOf(tree)
  const textareas = collect(tree, node => node.type === 'textarea')
  const inputs = collect(tree, node => node.type === 'input')
  const missing = []
  if (!text.includes('新建人物')) missing.push('新建人物标题')
  if (!inputs.some(node => String(node.props?.value ?? '') === '沈默')) missing.push('预填字段值不在表单里')
  if (!textareas.some(node => String(node.props?.value ?? '').includes('左手少一截小指'))) missing.push('预填小节正文')
  return { missing }
})
v4('章节页 · 这一章的设定关联（出场卡与章纲要用的）', () => {
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 1 },
    chapter: {
      ...chapterFixture,
      related: {
        cards: [{ id: 'char.shen', name: '沈默', folder: 'characters' }],
        refs: [
          { id: 'loc.dock', name: '码头区', folder: 'locations', tag: '用到', known: true },
          { id: 'fs.missing', name: 'fs.missing', folder: 'foreshadowings', tag: '埋下', known: false },
        ],
      },
    },
  })
  return { missing: lacks(text, ['这一章的设定', '出场', '沈默', '章纲要用的', '码头区', '用到', '埋下', 'fs.missing']) }
})
v4('设定卡页 · 章纲反向引用可跳回那一章', () => {
  const text = renderAt({
    route: { name: 'blueprint', book: bookA.dir, tab: 'world' },
    state: bpState,
    blueprint: blueprintFixture,
    world: {
      ...worldFixture,
      outlineRefs: { 'char.shen': [{ n: 1, tag: '用到' }, { n: 4, tag: '回收' }] },
    },
    map: mapFixture,
    facts: [],
    cardSel: { group: 'characters', id: 'char.shen' },
  })
  return { missing: lacks(text, ['章纲引用（2 处）', '第 1 章', '第 4 章', '用到', '回收']) }
})
v4('蓝图 · 地图', () => {
  const text = bp('map', { mapSel: 'loc.dock', mapOpts: { chapter: 3, layers: { faction: true, terrain: true, roads: true, people: true, labels: true }, from: 'loc.old', to: 'loc.dock' } })
  return { missing: lacks(text, ['势力', '地形', '道路', '人物', '地名', '第 3 章时', '板块', '码头区', '第 3 章时归属', '码头帮', '到老城区：沿江路，步行二十分钟', '打开设定卡', '两地多远', '老城区 → 码头区 · 约 20 分钟', '调整布局', '换一种布局', '撤掉我拖动的位置', '有 1 个地点没有指定所在的板块']) }
})
v4('蓝图 · 地图（没有板块）', () => ({ missing: lacks(bp('map', { map: { svg: '<svg/>', empty: true, regions: [], sites: [], factions: [], roads: [], lastChapter: 0 } }), ['还没有地图', '去「世界」添加板块']) }))
v4('蓝图 · 记事', () => {
  const text = bp('memory', { facts: [{ id: 'f1', chapter: 2, card: 'char.shen', name: '沈默', field: '所在地', from: '长夜书店', to: '七号码头', evidence: '', major: false, undone: false }, { id: 'f2', chapter: 3, card: 'char.gu', name: '顾九', field: '状态', from: '在世', to: '已故', evidence: '顾九倒在铁皮棚下', major: true, undone: true }] })
  return { missing: lacks(text, ['全书前情', '沈默收到表，发现账册少了第七页。', '设定变更', '沈默的所在地：长夜书店 → 七号码头', '撤销', '已撤销', '转向要求']) }
})

// 确认框：盖在任何页面上都要有「取消」这条退路
v4('确认框（未保存修改）', () => {
  const text = renderAt({ route: { name: 'blueprint', book: bookA.dir, tab: 'core' }, state: bpState, blueprint: blueprintFixture, dirty: true, confirm: { title: '有没保存的修改', message: '现在离开，刚才改的内容不会保存。', ok: '放弃修改', cancel: '继续编辑', danger: true, onOk() {} } })
  return { missing: lacks(text, ['有未保存的修改', '放弃修改', '继续编辑']) }
})

// 进度带已经不在对话里了：面板自己顶栏和书工作台负责显示进度

v4('全书检索：正文与设定两栏结果', () => {
  const open = { ...base }
  const s = {
    ...open,
    search: {
      q: '表',
      loading: false,
      result: {
        q: '表',
        terms: ['表'],
        chapters: [{ n: 3, title: '铁关夜渡', status: 'final', words: 2400, hits: 2, snippet: '…他把表盖合上，听见滴答…' }],
        cards: [{ id: 'item.watch', folder: 'items', label: '物品', name: '那块表', pending: false, snippet: '…表盖上刻着长夜两个字…' }],
        total: 2,
        truncated: false,
      },
      error: null,
    },
  }
  hookCursor = 0
  const text = textOf(debug.components.ChapterList({ s }))
  const missing = lacks(text, ['正文 · 1 章', '第 3 章 · 铁关夜渡', '2 处', '他把表盖合上', '设定 · 1 张', '物品 · 那块表', '表盖上刻着长夜'])
  // 搜到之后章列表让位给结果
  if (text.includes('待写')) missing.push('搜索时不该还显示章列表')

  const none = { ...open, state: s.state, search: { q: '查无此物', loading: false, result: { q: '查无此物', terms: ['查无此物'], chapters: [], cards: [], total: 0, truncated: false }, error: null } }
  hookCursor = 0
  const empty = textOf(debug.components.ChapterList({ s: none }))
  if (!empty.includes('没有找到「查无此物」')) missing.push('没命中时要说清楚，并给换个说法的提示')
  return { missing }
})

// 保存冲突：说清谁改了什么，并给「重新载入 / 用我的」两条路
v4('保存冲突对话框（卡片）', () => {
  const text = renderAt({
    route: { name: 'blueprint', book: bookA.dir, tab: 'world' },
    state: bpState,
    world: worldFixture,
    conflict: {
      title: '这张卡被改过了',
      message: '这张卡在你编辑的时候被改过，而且改的是同一处：名字。',
      rows: [{ label: '名字', value: '老城区（改过名）' }],
      rowsLabel: '磁盘上现在是这样',
      actions: [{ label: '重新载入最新的', run() {} }, { label: '用我的（覆盖这几处）', primary: true, run() {} }],
    },
  })
  return { missing: lacks(text, ['这张卡被改过了', '磁盘上现在是这样', '名字', '老城区（改过名）', '重新载入最新的', '用我的（覆盖这几处）', '先不保存']) }
})
v4('保存冲突对话框（总纲：给出对方那一份的预览）', () => {
  const text = renderAt({
    route: { name: 'blueprint', book: bookA.dir, tab: 'master' },
    state: bpState,
    blueprint: blueprintFixture,
    conflict: {
      title: '总纲在你编辑的时候被改过',
      message: '这份总纲在你打开之后被改过（现在是 120 字）。直接保存会把它覆盖掉。',
      preview: '## 第一幕 · 建\n- 别人写的开场。',
      previewLabel: '磁盘上现在是这一份',
      actions: [{ label: '重新载入最新的', run() {} }, { label: '用我的覆盖', primary: true, run() {} }],
    },
  })
  return { missing: lacks(text, ['总纲在你编辑的时候被改过', '磁盘上现在是这一份', '别人写的开场', '用我的覆盖', '先不保存']) }
})

// 「卡住的章」：三条出口都摆出来
v4('书工作台 · 卡住的章（三个出口）', () => {
  const stalled = v4State(stage('serial', { action: 'stalled', label: '第 7 章卡住了', hint: '定稿反复过不去。', chapter: 7, reasons: ['审校未通过项：接缝、前后衔接'] }))
  stalled.stall = { chapter: 7, reasons: ['审校未通过项：接缝、前后衔接', '行文红线：万能副词 7 处 > 预算 5'], stalled: true, attempts: 2, at: 1 }
  const text = renderAt({ route: { name: 'book', book: bookA.dir }, state: stalled })
  return {
    missing: lacks(text, [
      '卡住了',
      '第 7 章过不了定稿',
      '审校未通过项：接缝、前后衔接',
      '审校连着几轮挑的是同一批毛病',
      '再改一次',
      '照现在这样定稿',
      '我来改这一章',
      '不写也行：墨阁会照审校清单再试一轮。',
      '强制定稿…',
      '只越过审校',
    ]),
  }
})
v4('书工作台 · 卡住但不是「返修改不动」（还没到反复挑同一批）', () => {
  const stalled = v4State(stage('serial', { action: 'stalled', label: '第 3 章卡住了', hint: '', chapter: 3, reasons: ['审校未通过项：设定一致'] }))
  stalled.stall = { chapter: 3, reasons: ['审校未通过项：设定一致'], stalled: false, attempts: 1, at: 1 }
  const text = renderAt({ route: { name: 'book', book: bookA.dir }, state: stalled })
  return { missing: lacks(text, ['第 3 章过不了定稿', '这一章还没过门禁', '照现在这样定稿']) }
})

// 自动保存：上次没提交就离开的草稿要能被找回
v4('章编辑器 · 恢复上次没保存的草稿', () => {
  const previous = globalThis.window.localStorage
  globalThis.window.localStorage = {
    getItem: key => (key === 'novel-forge:draft:' + bookA.dir + ':chapter:1' ? JSON.stringify({ text: '# 第1章\n\n这是上次没保存的一半稿子。', at: Date.now() - 60_000 }) : null),
    setItem() {},
    removeItem() {},
  }
  try {
    const text = renderAt({
      route: { name: 'chapter', book: bookA.dir, chapter: 1 },
      state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
      chapter: { ...chapterFixture, targetWords: 1200 },
      editing: true,
    })
    return { missing: lacks(text, ['这里有一份没保存的草稿', '接着写', '丢掉', '保存为新版本']) }
  } finally {
    globalThis.window.localStorage = previous
  }
})
v4('章编辑器 · 没有草稿时不打扰', () => {
  const previous = globalThis.window.localStorage
  globalThis.window.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
  try {
    const text = renderAt({
      route: { name: 'chapter', book: bookA.dir, chapter: 1 },
      state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
      chapter: { ...chapterFixture, targetWords: 1200 },
      editing: true,
    })
    return { missing: text.includes('这里有一份没保存的草稿') ? ['不该出现草稿提示'] : [] }
  } finally {
    globalThis.window.localStorage = previous
  }
})

// 外部改动提示：别处（模型/编辑器）改了，这一页要主动说，而不是等保存才发现
v4('章页 · 「这一章在别处被改过」提示条', () => {
  globalThis.window.__NOVEL_FORGE_FORCE_EXTERNAL__ = true
  try {
    const text = renderAt({
      route: { name: 'chapter', book: bookA.dir, chapter: 1 },
      state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
      chapter: { ...chapterFixture },
    })
    return { missing: lacks(text, ['这一章在别处被改过', '重新载入']) }
  } finally {
    delete globalThis.window.__NOVEL_FORGE_FORCE_EXTERNAL__
  }
})
v4('总纲 · 「别处改过」提示条', () => {
  globalThis.window.__NOVEL_FORGE_FORCE_EXTERNAL__ = true
  try {
    const text = renderAt({
      route: { name: 'blueprint', book: bookA.dir, tab: 'master' },
      state: bpState,
      blueprint: blueprintFixture,
    })
    return { missing: lacks(text, ['总纲在别处被改过', '重新载入']) }
  } finally {
    delete globalThis.window.__NOVEL_FORGE_FORCE_EXTERNAL__
  }
})
v4('设定卡 · 「别处改过」提示条', () => {
  globalThis.window.__NOVEL_FORGE_FORCE_EXTERNAL__ = true
  try {
    const text = renderAt({
      route: { name: 'blueprint', book: bookA.dir, tab: 'world' },
      state: bpState,
      world: worldFixture,
      cardSel: { group: 'characters', id: 'char.shen' },
    })
    return { missing: lacks(text, ['这张卡在别处被改过', '重新载入']) }
  } finally {
    delete globalThis.window.__NOVEL_FORGE_FORCE_EXTERNAL__
  }
})

// 版本：章页有「看历史版本」入口（展开后的列表与对比是交互态）
v4('章页 · 版本入口', () => {
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 1 },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    chapter: { ...chapterFixture, versions: [{ id: "v1", source: "writer-a", words: 1100 }, { id: "v2", source: "fix", words: 1200 }] },
  })
  return { missing: lacks(text, ['版本', '看历史版本']) }
})
// 成本估算：账本里要看得到「还要多少」
v4('书工作台 · 账本里的成本估算', () => {
  const text = renderAt({ route: { name: bookA.dir ? 'book' : 'book', book: bookA.dir }, state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })) })
  return { missing: lacks(text, ['预计还要', '173 次', '259k tok']) }
})
// 操作体感：空书架说清流程、待确认项带「多久前」、任务面板有「已用多久」
v4('书架 · 空的时候说清接下来会经历什么', () => {
  const text = renderAt({
    route: { name: 'shelf' },
    books: [],
    loading: false,
  })
  return { missing: lacks(text, ['有一句话的念头就能开始', '① 立项', '② 蓝图', '③ 连载', '写下第一个点子']) }
})
v4('书架 · 有「打开已有书…」入口（工作区外的旧书）', () => {
  const text = renderAt({ route: { name: 'shelf' }, books: [bookA], loading: false })
  return { missing: lacks(text, ['打开已有书…', '＋ 新建']) }
})
v4('书架 · 同名书显示目录尾巴，避免分不清', () => {
  const copy = { ...bookA, dir: 'T:\\副本\\长夜未至-体验' }
  const text = renderAt({ route: { name: 'shelf' }, state: null, books: [bookA, copy] })
  return { missing: lacks(text, ['同名的另一本', '目录/长夜未至', '副本/长夜未至-体验']) }
})
v4('待确认箱 · 每条都标「多久前」', () => {
  const state = v4State(stage('serial', { action: 'pending', label: '有 1 项等你确认', hint: '' }))
  state.pending = [
    { id: 'p1', gate: 'finalize', gateLabel: '定稿', title: '第 7 章等你确认定稿', summary: '读完觉得可以就点定稿。', chapter: 7, createdAt: Date.now() - 7 * 60 * 1000 },
  ]
  const text = renderAt({ route: { name: 'book', book: bookA.dir }, state })
  return { missing: lacks(text, ['等你确认 · 1', '7 分钟前', '定稿']) }
})
v4('任务面板 · 已用多久 + 预计还要', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }))
  const job = { id: 'j2', action: 'autopilot', label: '写', book: bookA.dir, status: 'running', startedAt: Date.now() - 4 * 60 * 1000, steps: [{ step: 'write', chapter: 7, ok: true, at: Date.now() - 3 * 60 * 1000 }, { step: 'review', chapter: 7, ok: true, at: Date.now() - 2 * 60 * 1000 }, { step: 'finalize', chapter: 6, ok: true, at: Date.now() - 130000 },
    { step: 'finalize', chapter: 7, ok: true, at: Date.now() - 60000 }] }
  const text = renderAt({ route: { name: 'book', book: bookA.dir }, state, job })
  return { missing: lacks(text, ['正在写', '已用 4 分钟', '大约还要', '可以离开这个页面']) }
})
// 作者文风档案：设置页能贴样文、能自己改、能保存
v4('设置页 · 我的写法', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }))
  state.styleProfile = '## 句子\n- 句子以 8–15 字为主。'
  const text = renderAt({ route: { name: 'settings', book: bookA.dir }, state })
  return { missing: lacks(text, ['我的写法', '保存写法', '提炼写法', '贴一段你自己写的样文']) }
})
v4('设置页 · 项目层：提案收件箱 / 只读素材参考 / 系列书', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }))
  const text = renderAt({
    route: { name: 'settings', book: bookA.dir },
    state,
    proposals: [{ id: 'p1', kind: 'character_act', title: '角色代理 · 沈默', source: 'character-act', payload: { result: { intent: '先稳住他', action: '把账册合上' } } }],
    references: { references: [{ id: 'ref-rain', title: '雨夜摘录', uses: ['world'], snapshot: 'abcd1234abcd1234' }] },
    seriesStatus: { series: { id: 'shen-yan', title: '深岩系列', slot: 2, storyOrder: 2, readsThrough: 1, currentRevision: 2, latestAvailable: true, books: [{ title: '正传', slug: 'main', readsThrough: 0 }, { title: '续作', slug: 'seq', readsThrough: 1 }] }, canon: { revision: 1, text: '已发布：顾九还活着。' } },
  })
  return { missing: lacks(text, ['提案收件箱', '角色代理 · 沈默', '先稳住他', '素材参考（只读）', '雨夜摘录', '存为只读快照', '系列书 · 深岩系列', '冻结读集', '已发布：顾九还活着', '发布新 revision']) }
})
v4('设置页 · 提案收件箱预览：ai_intent / 章纲 / 设定卡不空白', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }))
  const text = renderAt({
    route: { name: 'settings', book: bookA.dir },
    state,
    proposals: [
      { id: 'p-intent', kind: 'ai_intent', title: '这次怎么写', source: 'ai-intent', payload: { request: '连写三章，先别定稿', intent: { action: 'run', summary: '从第 7 章开始写 3 章，先停在定稿前' } } },
      { id: 'p-outline', kind: 'ai_assist:outline-draft', title: '章纲起草 · 第 7 章', source: 'ai-assist', payload: { mode: 'outline-draft', instruction: '', fields: { summary: '沈默在雨夜关店，等寄表人上门。', goal: '问清表的来历。' } } },
      { id: 'p-card', kind: 'ai_assist:card-draft', title: '设定卡补全 · 人物', source: 'ai-assist', payload: { mode: 'card-draft', folder: 'characters', instruction: '', fields: { name: '沈默', role: '修表匠' } } },
    ],
  })
  const missing = lacks(text, ['从第 7 章开始写 3 章，先停在定稿前', '沈默在雨夜关店，等寄表人上门。', '沈默', '修表匠'])
  if (typeof debug.helpers.proposalPreview !== 'function') missing.push('没有暴露 proposalPreview')
  return { missing }
})
v4('设置页 · 显示工作台实际使用的模型与来源', () => {
  const state = {
    ...v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    models: { writer: 'info/deepseek-v4-pro', reviewer: '', planner: '', summary: '' },
  }
  const text = renderAt({ route: { name: 'settings', book: bookA.dir }, state, models: modelsFixture })
  return {
    missing: lacks(text, [
      '工作台实际使用：写正文 info/deepseek-v4-pro',
      '审校 opencode-go/deepseek-v4.1-flash',
      'DSH 全局默认模型：opencode-go/deepseek-v4.1-flash',
      '两边不保证是同一个',
    ]),
  }
})
v4('设置页 · 长期要求能看见、能删除、能新增', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), { authorRules: ['对话多一点，内心独白少一点', '不要用「缓缓」'] })
  const text = renderAt({ route: { name: 'settings', book: bookA.dir }, state })
  return { missing: lacks(text, ['长期要求', '对话多一点，内心独白少一点', '不要用「缓缓」', '记住这条', '删']) }
})
v4('设置页 · 写作规则（本书）覆盖与摘要模型入口', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), {
    tuningSettings: { temperature: 0.8, adverbBudget: 7, seamGate: 'warn', minWordsRatio: 0.85, skipReview: false, forbiddenPatterns: ['缓缓'], autoRevise: true, maxReviseAttempts: 2, factsWriteback: true },
    tuningDefaults: { temperature: 0.85, adverbBudget: 5, autoRevise: true, maxReviseAttempts: 2, factsWriteback: true, forbiddenPatterns: 0 },
    models: { writer: '', reviewer: '', planner: '', summary: '' },
  })
  const text = renderAt({ route: { name: 'settings', book: bookA.dir }, state })
  return { missing: lacks(text, ['写作规则（本书）', '写手温度', '万能副词预算', '接缝硬门', '字数硬门', '自动返修', '单章自动返修最多轮数', '定稿后回写设定', '角色视界（读取+定稿更新）', '角色参演（草稿层）', '本书禁写表达', '本书默认跳过模型审校', '摘要与事实回写']) }
})
v4('设置页 · 生效摘要用来源标清，覆盖项可一键恢复默认', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), {
    tuningSettings: { temperature: 0.8, adverbBudget: 7, seamGate: 'warn', minWordsRatio: 0.85, skipReview: false, forbiddenPatterns: ['缓缓'], autoRevise: true, maxReviseAttempts: 2, factsWriteback: true, characterPerformance: false },
    tuningDefaults: { temperature: 0.85, adverbBudget: 5, autoRevise: true, maxReviseAttempts: 2, factsWriteback: true, forbiddenPatterns: 0 },
    models: { writer: '', reviewer: '', planner: '', summary: '' },
    authorRules: ['对话多一点'],
  })
  const text = renderAt({ route: { name: 'settings', book: bookA.dir }, state })
  return {
    missing: lacks(text, [
      '现在按这些规则写', '创作方式：', '写手温度：0.8（本书）', '副词预算：7（本书）', '接缝硬门：只提醒（本书）', '字数硬门：85%（本书）',
      '自动返修：开启（本书）', '定稿回写：开启（本书）', '角色参演（草稿层）：关闭（本书）', '摘要模型：跟随 DSH 默认', '长期要求：1 条',
      '本书覆盖：', '写手温度 ×', '副词预算 ×', '字数硬门 ×', '点 × 恢复默认',
    ]),
  }
})
v4('设置页 · 目标章数与章位表不一致时给一键重排', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), { arcCoverage: { covered: 8, segments: 2, target: 10 } })
  const text = renderAt({ route: { name: 'settings', book: bookA.dir }, state })
  return { missing: lacks(text, ['章位表需要按新目标重排', '章位表目前覆盖到第 8 章', '全书目标是 10 章', '按目标章数重排章位表', '去章位表看看']) }
})
v4('设置页 · 上次没保存的设置草稿有恢复入口', () => {
  const previous = globalThis.window.localStorage
  const key = 'novel-forge:draft:' + bookA.dir + ':settings'
  globalThis.window.localStorage = {
    getItem: name =>
      name === key
        ? JSON.stringify({ value: { form: { title: '草稿里的书名' }, profile: '', sample: '', tryPrompt: '', tryA: '', tryB: '' }, at: Date.now() - 60_000 })
        : null,
    setItem() {},
    removeItem() {},
  }
  try {
    const text = renderAt({ route: { name: 'settings', book: bookA.dir }, state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })) })
    return { missing: lacks(text, ['这里有一份没保存的表单草稿', '恢复草稿', '丢掉']) }
  } finally {
    globalThis.window.localStorage = previous
  }
})
v4('设置页草稿门禁 · 自动补默认值不算编辑，真改才落草稿', () => {
  const should = debug.helpers.objectDraftShouldWrite
  if (typeof should !== 'function') return { missing: ['没有暴露 objectDraftShouldWrite'] }
  const missing = []
  if (should(true, false, '{"tryB":"x"}', '{"tryB":""}')) missing.push('没改脏时仍会写草稿')
  if (should(true, true, 'same', 'same')) missing.push('值没变化也写草稿')
  if (!should(true, true, 'new', 'old')) missing.push('真改了却不写草稿')
  if (should(false, true, 'new', 'old')) missing.push('草稿功能禁用时仍会写')
  return { missing }
})
v4('体检 · info 条目的徽章叫「参考」，与标题的「参考」一致', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), {
    findingsOpen: true,
    health: {
      ok: true,
      blocking: 0,
      total: 1,
      counts: { block: 0, warn: 0, info: 1, actionable: 0 },
      findings: [{ severity: 'info', scope: 'ch001', chapter: 1, message: '章纲里的名字没按字面出现', hint: '可能用了代词，只作参考' }],
    },
  })
  const tree = treeAt({ route: { name: 'book', book: bookA.dir }, state })
  const badges = collect(tree, node => typeof node.props?.className === 'string' && node.props.className.startsWith('nf-sev')).map(textOf)
  const missing = []
  if (!badges.includes('参考')) missing.push(`没有「参考」徽章（现有：${badges.join('、')}）`)
  if (badges.includes('提示')) missing.push('info 的徽章仍叫「提示」')
  return { missing }
})
v4('设置页 · 改动判定：原样不算脏，改任一项算脏', () => {
  const state = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }))
  const base = debug.helpers.readForm(state)
  const value = { form: base, profile: state.styleProfile ?? '', sample: '', tryPrompt: '', tryA: '', tryB: '' }
  const missing = []
  if (debug.helpers.settingsDirtyOf(state, value)) missing.push('原样不应算脏')
  if (!debug.helpers.settingsDirtyOf(state, { ...value, form: { ...base, targetWords: '99999' } })) missing.push('改目标字数应算脏')
  if (!debug.helpers.settingsDirtyOf(state, { ...value, sample: '一段样文' })) missing.push('贴样文应算脏')
  if (!debug.helpers.settingsDirtyOf(state, { ...value, profile: '新的写法' })) missing.push('改写法应算脏')
  return { missing }
})
// 抽卡：一章两版，作者来挑
v4('章页 · 「再写一版」（抽卡）', () => {
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 1 },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    chapter: { ...chapterFixture },
  })
  return { missing: lacks(text, ['再写一版', '重写', '看历史版本']) }
})
// 回收站：删掉的设定卡能找回来
v4('设定页 · 回收站入口', () => {
  const text = renderAt({
    route: { name: 'blueprint', book: bookA.dir, tab: 'world' },
    state: bpState,
    world: worldFixture,
  })
  return { missing: lacks(text, ['回收站', '全部重做']) }
})
v4('设定页 · 删光卡之后回收站入口仍在', () => {
  const text = renderAt({
    route: { name: 'blueprint', book: bookA.dir, tab: 'world' },
    state: bpState,
    world: { ...worldFixture, cards: [] },
  })
  return { missing: lacks(text, ['生成世界设定', '回收站']) }
})
v4('设定页 · 有数据时错误条也显示（WorldTab）', () => {
  const text = renderAt({
    route: { name: 'blueprint', book: bookA.dir, tab: 'world' },
    state: bpState,
    world: worldFixture,
    error: '删除失败：这张卡正被引用',
  })
  return { missing: lacks(text, ['删除失败：这张卡正被引用']) }
})
// 窄屏：右栏排到后面时，给一条能直接跳到待确认箱的条
v4('书工作台 · 窄屏的「等你确认」跳转条', () => {
  const state = v4State(stage('serial', { action: 'pending', label: '去确认这 1 项', hint: '另有 1 项设定变更，不挡着往下写。' }))
  state.pending = [{ id: 'p1', gate: 'finalize', gateLabel: '定稿', title: '第 7 章等你确认定稿', summary: '', chapter: 7, createdAt: Date.now() }]
  const text = renderAt({ route: { name: 'book', book: bookA.dir }, state })
  return { missing: lacks(text, ['项等你确认', '去确认这 1 项']) }
})
// 审校清单：不想全改时可以只勾几条
v4('章页 · 审校清单逐条勾选', () => {
  const chapter = {
    ...chapterFixture,
    review: {
      overall: 'blocked',
      fresh: true,
      text_hash: 'h1',
      issues: [
        { severity: 'block', where: '结尾', problem: '接缝没闭合', fix: '补一个收束动作' },
        { severity: 'warn', where: '开头', problem: '复述了上一章', fix: '换成新动作' },
        { severity: 'warn', where: '中途', problem: '对话太密', fix: '删两组问答' },
      ],
      highlights: [],
    },
  }
  const text = renderAt({
    route: { name: 'chapter', book: bookA.dir, chapter: 1 },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    chapter,
  })
  return { missing: lacks(text, ['勾了 3 / 3 条', '按勾选的 3 条返修', '接缝没闭合', '补一个收束动作']) }
})
// 7) 逃逸矩阵：任何路由 × 任何数据状态，都必须留着「回到书架 / 回到上一层」的路
//    （面板挂在宿主的 main 槽里，不再有自己的全屏浮层，所以出口都在面板内部）
try {
  const routes = [
    { name: 'shelf' },
    { name: 'book', book: bookA.dir },
    { name: 'chapter', book: bookA.dir, chapter: 1 },
    { name: 'settings', book: bookA.dir },
    ...['core', 'master', 'arc', 'world', 'map', 'memory'].map(tab => ({ name: 'blueprint', book: bookA.dir, tab })),
    { name: 'blueprint', book: bookA.dir, tab: '不存在的分栏' },
    { name: 'blueprint' },
  ]
  const cleared = { ideation: null, blueprint: null, world: null, map: null, facts: null, cardSel: null, mapSel: null, confirm: null, dirty: false, editing: false, notice: null, focusPending: null }
  const variants = [
    ['正常（老版本数据）', {}],
    ['正常（V4 数据）', { state: bpState, blueprint: blueprintFixture, world: worldFixture, map: mapFixture, facts: [] }],
    ['数据缺失', { state: null, chapter: null, models: null }],
    ['有书但分栏数据没来', { state: bpState }],
    ['加载中', { state: null, loading: true }],
    ['请求失败', { state: null, error: '目录不存在' }],
    ['分栏请求失败', { state: bpState, error: '读不到' }],
    ['任务在跑', { state: bpState, blueprint: blueprintFixture, world: worldFixture, map: mapFixture, job: { id: 'j', action: 'world', label: '生成世界设定', status: 'running', steps: [], result: null, error: null } }],
    ['编辑中', { state: bpState, blueprint: blueprintFixture, world: worldFixture, map: mapFixture, chapter: chapterFixture, editing: true, dirty: true }],
    ['立项各步都空', { state: v4State(stage('idea', { action: 'interview', label: '开始立项', hint: '' })), ideation: null }],
  ]
  const failures = []
  for (const route of routes) {
    for (const [label, patch] of variants) {
      let text = ''
      try {
        text = renderAt({ ...cleared, route, ...patch })
      } catch (error) {
        failures.push(`${route.name}${route.tab ? `:${route.tab}` : ''}/${label} 渲染抛错：${String(error?.message ?? error).slice(0, 80)}`)
        continue
      }
      if (!text.includes('小说工坊')) failures.push(`${route.name}/${label} 缺顶栏品牌`)
      // 除了书架，每一页都还要有一条回到上一层的路（书架 / 回到这本书 / 返回）
      if (route.name !== 'shelf' && !['书架', '回到书架', '回到这本书', '返回'].some(word => text.includes(word))) failures.push(`${route.name}/${label} 没有回到上一层的路`)
      if (text.trim().length === 0) failures.push(`${route.name}/${label} 渲染成空白`)
    }
  }
  check(`逃逸矩阵（${routes.length} 路由 × ${variants.length} 数据态）`, failures.length === 0, failures.slice(0, 5).join('；'))
} catch (error) {
  check('逃逸矩阵', false, String(error?.stack ?? error).slice(0, 300))
}

// ---------------------------------------------------------------- 无障碍
// 面板挂在宿主的 main 槽里，不再是覆盖整个窗口的模态对话框：不该抢焦点、不该有 aria-modal。
v4('无障碍：面板是宿主里的一页，不是模态层', () => {
  const tree = treeAt({ route: { name: 'book', book: bookA.dir }, state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })) })
  const pages = collect(tree, node => node.props?.className === 'nf-page')
  const brands = collect(tree, node => node.props?.className === 'nf-brand')
  const missing = []
  if (pages.length !== 1) missing.push(`nf-page 出现 ${pages.length} 次`)
  else {
    if (pages[0].props['aria-modal'] === 'true') missing.push('不该再把面板标成模态层')
    if (pages[0].props.role === 'dialog') missing.push('不该再占用对话框角色')
  }
  // 左上角的「墨」以前是 div[role=button]，键盘根本到不了
  if (brands.length !== 1 || brands[0].type !== 'button') missing.push('「墨」不是真按钮')
  return { missing }
})

v4('无障碍：任务进度只播报该播报的', () => {
  const tree = treeAt({
    route: { name: 'book', book: bookA.dir },
    state: v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' })),
    job: { id: 'j', action: 'autopilot', label: '自动连载', status: 'running', steps: [{ step: 'write', chapter: 7, text: '写 ch007：1226 字（v1）' }], result: null, error: null },
  })
  const status = collect(tree, node => node.props?.role === 'status' && String(node.props?.className ?? '').includes('nf-job-title'))
  const missing = []
  if (status.length !== 1) missing.push(`进度播报区有 ${status.length} 个`)
  // 计时器每秒变一次；它在播报区里就会让读屏用户一直在听「已用 1 分 21 秒」
  if (status.length === 1 && collect(status[0], node => node.props?.className === 'nf-job-foot').length > 0) missing.push('每秒刷新的耗时被放进了播报区')
  const dots = collect(tree, node => node.props?.className === 'nf-dot')
  if (dots.length > 0 && dots.some(dot => dot.props['aria-hidden'] !== 'true')) missing.push('装饰圆点没对读屏隐藏')
  return { missing }
})

v4('无障碍：蓝图页签用左右键切换', () => {
  const tree = treeAt({ route: { name: 'blueprint', book: bookA.dir, tab: 'core' }, state: bpState, blueprint: blueprintFixture, world: worldFixture, map: mapFixture, facts: [] })
  const tabs = collect(tree, node => node.props?.role === 'tab')
  const missing = []
  // WAI-ARIA：tablist 里只有一个 tab 停在 Tab 键序列上，其余靠方向键
  if (tabs.filter(tab => tab.props.tabIndex === 0).length !== 1) missing.push('同时有多个页签能被 Tab 到')
  if (!tabs.every(tab => typeof tab.props.onKeyDown === 'function')) missing.push('页签没有方向键处理')
  return { missing }
})

// 章节页的「导出成书」必须真的打开菜单：它和概览共用 triggerNext，但菜单只画在概览里。
{
  const before = { ...debug.store }
  try {
    debug.set({
      route: { name: 'chapter', book: bookA.dir, chapter: 1 },
      state: v4State(stage('done', { action: 'export', label: '导出成书', hint: '' }), { finalized: 6 }),
      book: bookA.dir,
      exportMenu: null,
      dirty: false,
    })
    debug.triggerNext()
    const deadline = Date.now() + 500
    while (Date.now() < deadline && !(debug.store.route?.name === 'book' && debug.store.exportMenu === bookA.dir)) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const got = { route: debug.store.route?.name, menu: debug.store.exportMenu, hasState: Boolean(debug.store.state) }
    check('章节页「导出成书」：先回概览再打开格式菜单', got.route === 'book' && got.menu === bookA.dir && got.hasState, JSON.stringify(got))
    await debug.navigate({ name: 'book', book: bookA.dir })
    check('换页会收起旧的导出菜单', debug.store.exportMenu === null && debug.store.route?.name === 'book', JSON.stringify({ menu: debug.store.exportMenu, route: debug.store.route?.name }))
    const serialState = v4State(stage('serial', { action: 'autopilot', label: '接着写一章', hint: '' }), { finalized: 0, totalChapters: 4 })
    const serialTree = treeAt({ route: { name: 'book', book: bookA.dir }, state: serialState, runAllMenu: bookA.dir })
    const write3 = collect(serialTree, node => node.type === 'button' && node.props?.['data-nf-action'] === 'write3')[0]
    if (!write3) check('开始连写时收起一次性菜单', false, '找不到连写三章')
    else {
      write3.props.onClick()
      check('开始连写时收起一次性菜单', debug.store.runAllMenu === null && debug.store.exportMenu === null, JSON.stringify({ runAllMenu: debug.store.runAllMenu, exportMenu: debug.store.exportMenu }))
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  } catch (error) {
    check('章节页「导出成书」：先回概览再打开格式菜单', false, String(error?.stack ?? error).slice(0, 300))
  } finally {
    debug.set(before)
  }
}

const passed = results.filter(item => item.ok).length
console.log(`\n${passed}/${results.length} 通过`)
if (passed !== results.length) process.exitCode = 1
