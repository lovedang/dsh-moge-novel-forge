/**
 * 把面板渲染成静态 HTML，用来截图看界面（不启动 DSH）。
 *
 *   node scripts/preview.mjs        → .tmp/preview/{shelf,book,chapter}.html
 *
 * 为什么要它：界面问题只有看见才知道。测试能断言"有没有这个按钮"，
 * 但断不出"挤在一起""看不清层级""留白不对"。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLIENT = join(ROOT, 'client', 'client.js')
const OUT = join(ROOT, '.tmp', 'preview')
mkdirSync(OUT, { recursive: true })

const source = readFileSync(CLIENT, 'utf8')

/* ---------- 1. 抽出面板自己的 CSS ---------- */
const cssStart = source.indexOf('const CSS = `') + 'const CSS = `'.length
const cssEnd = source.indexOf('`', cssStart)
const CSS = source.slice(cssStart, cssEnd)

/* ---------- 2. 用渲染垫片加载客户端 ---------- */
const FRAGMENT = Symbol('Fragment')
let hooks = 0
class Component {
  constructor(props) { this.props = props ?? {}; this.state = {} }
  setState(patch) { this.state = { ...this.state, ...(typeof patch === 'function' ? patch(this.state) : patch) } }
}
Component.prototype.isReactComponent = {}
const React = {
  Fragment: FRAGMENT,
  Component,
  createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat(Infinity) } },
  useState(initial) { hooks += 1; return [typeof initial === 'function' ? initial() : initial, () => {}] },
  useEffect() { hooks += 1 },
  useRef(value) { hooks += 1; return { current: value } },
}
globalThis.window = {
  __NOVEL_FORGE_DEBUG__: true,
  __ModuleLoader__: { load({ factory }) { globalThis.__loaded = factory(name => { if (name === 'react') return React; throw new Error(`require(${name})`) }) } },
  addEventListener() {}, removeEventListener() {},
  localStorage: { getItem: () => null, setItem: () => {} },
  dispatchEvent() {}, devicePixelRatio: 2, setTimeout: () => 0,
  setInterval: () => 0, clearInterval: () => {},
}
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })
globalThis.document = { querySelectorAll: () => [] }
new Function('window', 'fetch', source)(globalThis.window, globalThis.fetch)
const debug = globalThis.window.__novelForgeDebug

/* ---------- 3. vnode → HTML ---------- */
const VOID_TAGS = new Set(['input', 'br', 'hr', 'img', 'meta', 'link', 'source'])
const esc = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
// React 里 style 的数值会自动补 px，预览得自己补——否则 max-width:120 这种会失效
const UNITLESS = new Set(['zIndex', 'opacity', 'flex', 'flexGrow', 'flexShrink', 'order', 'fontWeight', 'lineHeight', 'zoom'])
const styleOf = style =>
  Object.entries(style)
    .map(([key, value]) => {
      const css = key.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)
      if (typeof value === 'number' && !UNITLESS.has(key)) return `${css}:${value}px`
      return `${css}:${value}`
    })
    .join(';')

function renderNode(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return esc(node)
  if (Array.isArray(node)) return node.map(renderNode).join('')
  if (node.type === FRAGMENT) return (node.children ?? []).map(renderNode).join('')
  if (typeof node.type === 'function') {
    hooks = 0
    const props = { ...(node.props ?? {}), ...(node.children && node.children.length > 0 ? { children: node.children } : {}) }
    if (node.type.prototype?.isReactComponent) {
      const instance = new node.type(props)
      instance.props = props
      instance.state = { ...(node.type.name === 'PanelBoundary' ? { error: null } : {}), ...(instance.state ?? {}) }
      return renderNode(instance.render())
    }
    return renderNode(node.type(props))
  }
  const attrs = []
  for (const [key, value] of Object.entries(node.props ?? {})) {
    if (key === 'children' || value === null || value === undefined || value === false) continue
    if (/^on[A-Z]/.test(key)) continue
    if (key === 'dangerouslySetInnerHTML') continue
    if (key === 'style' && typeof value === 'object') { attrs.push(`style="${esc(styleOf(value))}"`); continue }
    if (key === 'className') { attrs.push(`class="${esc(value)}"`); continue }
    if (key === 'htmlFor') { attrs.push(`for="${esc(value)}"`); continue }
    if (value === true) { attrs.push(key); continue }
    attrs.push(`${key}="${esc(value)}"`)
  }
  const tag = node.type
  if (tag === 'textarea') {
    // textarea 的值要作为子节点写进去：写成 value 属性浏览器不会显示
    const value = node.props?.value ?? node.props?.defaultValue ?? (node.children ?? []).join('')
    return `<textarea${attrs.filter(item => !/^value=/i.test(item) && !/^defaultvalue=/i.test(item)).map(item => ` ${item}`).join('')}>${esc(value)}</textarea>`
  }
  const head = `<${tag}${attrs.length > 0 ? ` ${attrs.join(' ')}` : ''}>`
  if (VOID_TAGS.has(tag)) return head
  // dangerouslySetInnerHTML：地图是服务端渲染好的 SVG，原样嵌进去（lib/map.js 已对动态文本做 esc）
  const raw = node.props?.dangerouslySetInnerHTML?.__html
  if (raw !== undefined) return `${head}${raw}</${tag}>`
  return `${head}${(node.children ?? []).map(renderNode).join('')}</${tag}>`
}

/* ---------- 4. 数据：够看出界面层级就行 ---------- */
const bookA = {
  dir: 'T:\\作品\\长夜未至', title: '长夜未至', genre: '都市悬疑', style: '冷峻克制',
  targetWords: 600000, chapterWords: 2500, chapters: 240, finalized: 63, words: 158000, next: 64, lastOpened: 63, models: {},
}
const bookB = {
  dir: 'T:\\作品\\深渊回响', title: '深渊回响', genre: '玄幻', style: '热血爽快',
  targetWords: 300000, chapterWords: 2600, chapters: 120, finalized: 12, words: 31000, next: 13, lastOpened: 12, models: {},
}

const chapterList = []
for (let n = 1; n <= 240; n += 1) {
  const status = n <= 63 ? 'final' : n === 64 ? 'draft' : n <= 80 ? 'planned' : 'empty'
  chapterList.push({ n, title: n <= 80 ? `第${n}章 标题占位` : '', status, words: n <= 63 ? 2500 : 0, versions: n <= 64 ? 1 : 0, changed: n === 61 })
}

const state = {
  dir: bookA.dir, title: '长夜未至', genre: '都市悬疑', style: '冷峻克制，短句为主',
  targetWords: 600000, chapterWords: 2500, batchSize: 5, totalChapters: 240,
  words: 158000, finalized: 63, planned: 17, next: 64, rolling: 63,
  models: { writer: 'opencode-go/deepseek-v4.1-flash' },
  tuningSettings: { temperature: 0.85, adverbBudget: 5, seamGate: 'warn', skipReview: false, forbiddenPatterns: ['缓缓|微微|轻轻'], autoRevise: true, maxReviseAttempts: 2, factsWriteback: true },
  tuningDefaults: { temperature: 0.85, adverbBudget: 5, autoRevise: true, maxReviseAttempts: 2, factsWriteback: true, forbiddenPatterns: 0 },
  mode: 'auto', approval: { idea: 'auto', outline: 'auto', world: 'auto', batch: 'auto', draft: 'auto', finalize: 'auto', facts: 'auto' },
  budget: { used: 312, max: 2000 },
  estimate: { remainingChapters: 177, perChapter: 0 },
  revision: 412,
  stage: { id: 'serial', label: '连载', index: 3, parts: { seed: true, idea: true, master: true, arc: true, world: true }, remaining: 177, next: { action: 'autopilot', label: '接着写一章', hint: '按章位表把这一批写完' }, ideaStep: 'done' },
  stall: null,
  seed: '一个守夜人每晚收到一封没有地址的信。',
  logline: '他必须在信里写的日期之前，找到寄信的人。',
  cards: { characters: 12, factions: 4, locations: 9, items: 6, foreshadowings: 8 },
  steer: [{ text: '让顾九提前暴露', done: false }],
  pending: [],
  chapters: chapterList,
  batches: [
    { id: 'b1', status: 'finalized', from: 1, to: 5, done: 5, total: 5 },
    { id: 'b2', status: 'finalized', from: 6, to: 10, done: 5, total: 5 },
    { id: 'b3', status: 'reviewing', from: 61, to: 65, done: 3, total: 5 },
  ],
  health: {
    ok: false, blocking: 0, total: 3,
    findings: [
      { severity: 'warn', scope: 'fs.echo', chapter: 12, message: '伏笔「回声」计划第 40 章回收，第 63 章还没收', hint: '在章纲里安排一次回收' },
      { severity: 'info', scope: 'char.gu', chapter: null, message: '顾九 已经 22 章没出场', hint: '' },
      { severity: 'info', scope: 'book', chapter: null, message: '文风漂移：平均句长 21.3 vs 基准 15.8', hint: '' },
    ],
  },
  activeJob: null, busy: null, lastJob: null,
  bookVersion: 'v1',
  authorRules: ['对话多一点，内心独白少一点', '不要用缓缓、微微、轻轻这类副词'],
  maxChaptersPerCall: 3,
  styleProfile: '',
}

const base = {
  open: true, loading: false, books: [bookA, bookB], book: bookA.dir, state,
  models: null, job: null, actionPending: false, error: null, chapter: null, chapterLoading: false,
  ideation: null, blueprint: null, world: null, map: null, facts: null, cardSel: null,
  mapSel: null, mapEdit: false, mapZoom: 1,
  mapOpts: { chapter: 0, layers: { faction: true, terrain: true, roads: true, people: true, labels: true }, from: '', to: '' },
  confirm: null, dirty: false, editing: false, outlineEdit: false, notice: null, focusPending: null,
  selecting: false, selected: [], menuFor: null, renaming: null, exportMenu: null, runAllMenu: null,
  search: null, showArchived: false, archivedCount: 0, pending: {}, view: 'list',
  lastExport: null, route: { name: 'book', book: bookA.dir },
  runs: [], run: null, runEvents: [], runOpen: false, runSheet: false,
}

const chapter = {
  n: 64, title: '雨停之前', status: 'draft', words: 2380,
  versions: [{ id: 'v1', source: 'writer-a', words: 2380 }],
  outline: {
    title: '雨停之前', goal: '沈默在渡口堵住送信人', opposition: '对方知道他的名字',
    turn: '信不是给他的', cost: '他失去唯一的证人', seam_open: '雨夜的渡口', seam_close: '江面上一盏灯灭了',
    uses: ['陈砚'], plants: ['半张船票'], resolves: ['回声'],
  },
  text: '雨从傍晚下到九点四十，没有停的意思。渡口的灯在江面上抖成一条细线。'.repeat(6),
}

/* ---------- 5. 出 HTML ---------- */
const HOST_VARS = `
:root{
  --dsw-alias-label-primary:#1c1c1e; --dsw-alias-label-secondary:#6b6b70;
  --dsw-alias-bg-base:#ffffff; --dsw-alias-bg-layered:#f4f4f5; --dsw-alias-bg-overlay:#fafafa; --dsw-alias-bg-layer-1:#fafafa;
  --dsw-alias-separator:#e5e5e7; --dsw-alias-brand-primary:#b5562f;
  font-family:'Segoe UI Var','Segoe UI',system-ui,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;
  -webkit-font-smoothing:antialiased;
}
body{margin:0;background:#f3f2f0;color:var(--dsw-alias-label-primary);}
.stage{width:1000px;margin:0 auto;padding:20px 0 40px;}
.caption{width:1000px;margin:0 auto;padding:14px 2px 6px;font-size:12px;color:#8a8a8f;letter-spacing:.02em}
`

function page(title, body) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>${HOST_VARS}</style><style>${CSS}</style></head>
<body><div class="caption">${esc(title)}</div><div class="stage"><div class="nf-host">${body}</div></div></body></html>`
}

const modelsFixture = {
  default: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
  providers: [
    { id: 'opencode-go', name: 'OpenCode Go', models: [{ id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' }] },
    { id: 'info', name: 'Info', models: [{ id: 'deepseek-v4-pro', name: 'deepseek-v4-pro' }] },
  ],
}

const reviewFixture = {
  overall: 'warn',
  fresh: true,
  text_hash: 'h1',
  issues: [
    { severity: 'block', where: '他没有说话，只是看着江面', problem: '和上一章矛盾：第 63 章他已经死了', fix: '改成他妹妹在场' },
    { severity: 'warn', where: '雨从傍晚下到九点四十', problem: '同一句在四段里重复了三次', fix: '后两处换成一个动作' },
    { severity: 'nit', where: '', problem: '「的」字有点多', fix: '' },
  ],
  highlights: ['渡口的灯写成了一条细线，画面立住了'],
}

const scenes = [
  ['shelf', { ...base, route: { name: 'shelf' }, state: null, chapter: null }],
  ['book', { ...base, route: { name: 'book', book: bookA.dir } }],
  ['chapter', { ...base, route: { name: 'chapter', book: bookA.dir, chapter: 64 }, chapter }],
  // 章页的审校报告：逐条勾选、引用原文、改法——作者改稿前最常看的地方
  ['chapter-review', { ...base, route: { name: 'chapter', book: bookA.dir, chapter: 64 }, chapter: { ...chapter, review: reviewFixture } }],
  // 设置页：作者最常调的一页（模型、字数、预算），一直没被截图审过
  ['settings', { ...base, route: { name: 'settings', book: bookA.dir }, models: modelsFixture }],
]

const runNow = Date.now()
const activeRun = {
  id: 'r-demo', bookDir: bookA.dir, source: 'tool', action: 'autopilot', label: '自动连载', status: 'running', cancelling: false,
  startedAt: runNow - 214000, updatedAt: runNow - 1200,
  current: { phase: 'write', chapter: 64, startedAt: runNow - 85000, llm: { label: 'write-ch064', provider: 'opencode-go', model: 'deepseek-v4.1-flash', startedAt: runNow - 85000, chars: 1240, reasoningChars: 0, at: runNow - 1200 } },
  lastStep: { step: 'plan', text: '规划了 batch-013：第64–68章' },
}
const activeRunEvents = [
  { seq: 1, type: 'run-start', at: runNow - 214000, source: 'tool' },
  { seq: 2, type: 'phase-start', at: runNow - 213000, phase: 'foundation' },
  { seq: 3, type: 'llm-start', at: runNow - 212000, label: 'foundation' },
  { seq: 4, type: 'llm-end', at: runNow - 196000, label: 'foundation', ok: true, ms: 16000, chars: 800 },
  { seq: 5, type: 'phase-done', at: runNow - 195000, phase: 'foundation' },
  { seq: 6, type: 'phase-start', at: runNow - 150000, phase: 'plan', from: 64, to: 68 },
  { seq: 7, type: 'llm-start', at: runNow - 149000, label: 'plan', model: 'deepseek-v4.1-flash' },
  { seq: 8, type: 'llm-end', at: runNow - 102000, label: 'plan', ok: true, ms: 47000, chars: 1880 },
  { seq: 9, type: 'phase-done', at: runNow - 101000, phase: 'plan', from: 64, to: 68 },
  { seq: 10, type: 'step', at: runNow - 100000, step: 'plan', text: '规划了 batch-013：第64–68章' },
  { seq: 11, type: 'phase-start', at: runNow - 85000, phase: 'write', chapter: 64 },
  { seq: 12, type: 'llm-start', at: runNow - 84000, label: 'write-ch064', model: 'deepseek-v4.1-flash' },
  { seq: 13, type: 'llm-progress', at: runNow - 1200, label: 'write-ch064', chars: 1240 },
]
scenes.push(['run-dock', { ...base, route: { name: 'book', book: bookA.dir }, run: activeRun, runs: [activeRun] }])
scenes.push(['run-drawer', { ...base, route: { name: 'book', book: bookA.dir }, run: activeRun, runEvents: activeRunEvents, runOpen: true, runs: [activeRun, { id: 'old', label: '全部写完', status: 'cancelled', source: 'panel', startedAt: runNow - 900000 }] }])
scenes.push(['run-sheet', { ...base, route: { name: 'book', book: bookA.dir }, runSheet: true }])

// 有真实书的数据（scripts/dump-payload.mjs 产出）时，把蓝图各页也画出来
// ——这页是"还没被审视过"的地方，最可能藏着真问题。
try {
  const payload = JSON.parse(readFileSync(join(OUT, 'payload.json'), 'utf8'))
  if (payload?.state?.dir) {
    const realState = payload.state
    const realBook = {
      dir: realState.dir, title: realState.title, genre: realState.genre, style: realState.style,
      targetWords: realState.targetWords, chapterWords: realState.chapterWords,
      chapters: realState.totalChapters ?? 0, finalized: realState.finalized, words: realState.words,
      next: realState.next, lastOpened: realState.finalized, models: {},
    }
    for (const tab of ['core', 'master', 'arc', 'world', 'map']) {
      scenes.push([
        `blueprint-${tab}`,
        {
          ...base,
          books: [realBook],
          book: realState.dir,
          state: realState,
          blueprint: payload.blueprint,
          world: payload.world,
          map: payload.map,
          route: { name: 'blueprint', book: realState.dir, tab },
        },
      ])
    }
    // 真实书 + 「要留意」展开态：作者最常看的就是这里，别只截折叠态
    scenes.push([
      'book-findings',
      {
        ...base,
        books: [realBook],
        book: realState.dir,
        state: { ...realState, findingsOpen: true },
        route: { name: 'book', book: realState.dir },
      },
    ])
  }
} catch {
  // 没有 payload 就只出三张
}

for (const [name, patch] of scenes) {
  debug.set({ ...base, ...patch })
  hooks = 0
  const tree = debug.components.Panel({})
  writeFileSync(join(OUT, `${name}.html`), page(name, renderNode(tree)), 'utf8')
  console.log(`ok  ${join(OUT, `${name}.html`)}`)
}
