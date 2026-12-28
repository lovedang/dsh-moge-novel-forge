/**
 * 隐藏功能体检：把各页面渲染一遍，找出「没有文字、也没有 aria-label / title」的按钮。
 *
 *   node .tmp/hidden-audit.mjs
 *
 * 这类按钮在界面上只是一个图标或符号，作者不知道点了会发生什么——
 * 键盘快捷键同样属于"存在但没人知道"的功能，一起列出来。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLIENT = join(ROOT, 'client', 'client.js')

/* ---------- 加载客户端（与 preview.mjs 同一套垫片） ---------- */
const source = readFileSync(CLIENT, 'utf8')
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
  dispatchEvent() {}, devicePixelRatio: 1, setTimeout: () => 0,
}
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })
globalThis.document = { querySelectorAll: () => [] }
new Function('window', 'fetch', source)(globalThis.window, globalThis.fetch)
const debug = globalThis.window.__novelForgeDebug

/* ---------- 数据（与 preview.mjs 一致，够渲染出各种按钮） ---------- */
const bookA = { dir: 'T:\\作品\\长夜未至', title: '长夜未至', genre: '都市悬疑', style: '冷峻克制', targetWords: 600000, chapterWords: 2500, chapters: 240, finalized: 63, words: 158000, next: 64, lastOpened: 63, models: {} }
const state = {
  dir: bookA.dir, title: '长夜未至', genre: '都市悬疑', style: '冷峻克制', targetWords: 600000, chapterWords: 2500, batchSize: 5,
  totalChapters: 240, words: 158000, finalized: 63, planned: 17, next: 64, rolling: 63, models: {}, mode: 'auto',
  approval: { idea: 'auto', outline: 'auto', world: 'auto', batch: 'auto', draft: 'auto', finalize: 'auto', facts: 'auto' },
  budget: { used: 312, max: 2000 }, estimate: { remainingChapters: 177, perChapter: 0 }, revision: 412,
  stage: { id: 'serial', label: '连载', index: 3, parts: { seed: true, idea: true, master: true, arc: true, world: true }, remaining: 177, next: { action: 'autopilot', label: '接着写一章', hint: '' }, ideaStep: 'done' },
  stall: null, seed: '', logline: '', cards: { characters: 12, factions: 4, locations: 9, items: 6 },
  steer: [{ text: '让顾九提前暴露', done: false }],
  pending: [{ id: 'p1', kind: 'card', title: '新人物：周德海', detail: '模型想加一张人物卡' }],
  chapters: Array.from({ length: 240 }, (_, i) => ({ n: i + 1, title: i < 80 ? `标题 ${i + 1}` : '', status: i < 63 ? 'final' : i === 63 ? 'draft' : i < 80 ? 'planned' : 'empty', words: i < 63 ? 2500 : 0, versions: i < 64 ? 1 : 0, changed: i === 60 })),
  batches: [{ id: 'b3', status: 'reviewing', from: 61, to: 65, done: 3, total: 5 }],
  health: { ok: false, blocking: 0, total: 3, findings: [{ severity: 'warn', scope: 'x', chapter: 12, message: '伏笔「回声」还没收', hint: '安排一次回收' }] },
  activeJob: null, busy: null, lastJob: null, bookVersion: 'v1', styleProfile: '',
}
const chapter = {
  n: 64, title: '雨停之前', status: 'draft', words: 2380,
  versions: [{ id: 'v1', source: 'writer-a', words: 2380 }],
  outline: { title: '雨停之前', goal: '堵住送信人', opposition: '对方知道他的名字', turn: '信不是给他的', cost: '证人没了', seam_open: 'a', seam_close: 'b', uses: [], plants: [], resolves: [] },
  text: '雨从傍晚下到九点四十，没有停的意思。',
}
const base = {
  open: true, loading: false, books: [bookA], book: bookA.dir, state, models: { default: { provider: 'p', model: 'm' }, providers: [] },
  job: null, actionPending: false, error: null, chapter: null, chapterLoading: false, ideation: null, blueprint: null,
  world: { cards: [] }, map: null, facts: [], cardSel: null, mapSel: null, mapEdit: false, mapZoom: 1,
  mapOpts: { chapter: 0, layers: { faction: true, terrain: true, roads: true, people: true, labels: true }, from: '', to: '' },
  confirm: null, dirty: false, editing: false, outlineEdit: false, notice: null, focusPending: null,
  selecting: false, selected: [], showAllChapters: false, menuFor: null, renaming: null, exportMenu: null, runAllMenu: null,
  search: null, showArchived: false, archivedCount: 0, pending: {}, view: 'list', lastExport: null,
}

/* ---------- 遍历：收集所有 button ---------- */
function textOf(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const item of node) textOf(item, out); return out }
  if (node.type === FRAGMENT) { for (const item of node.children ?? []) textOf(item, out); return out }
  if (typeof node.type === 'function') {
    hooks = 0
    const props = { ...(node.props ?? {}), ...(node.children && node.children.length > 0 ? { children: node.children } : {}) }
    const rendered = node.type.prototype?.isReactComponent
      ? (() => { const instance = new node.type(props); instance.props = props; instance.state = instance.state ?? {}; return instance.render() })()
      : node.type(props)
    textOf(rendered, out)
    return out
  }
  for (const child of node.children ?? []) textOf(child, out)
  return out
}

function walk(node, visit) {
  if (node === null || node === undefined || node === false) return
  if (typeof node === 'string' || typeof node === 'number') return
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return }
  if (node.type === FRAGMENT) { for (const item of node.children ?? []) walk(item, visit); return }
  if (typeof node.type === 'function') {
    hooks = 0
    const props = { ...(node.props ?? {}), ...(node.children && node.children.length > 0 ? { children: node.children } : {}) }
    const rendered = node.type.prototype?.isReactComponent
      ? (() => { const instance = new node.type(props); instance.props = props; instance.state = instance.state ?? {}; return instance.render() })()
      : node.type(props)
    walk(rendered, visit)
    return
  }
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

const scenes = [
  ['shelf', { ...base, route: { name: 'shelf' }, state: null }],
  ['book', { ...base, route: { name: 'book', book: bookA.dir } }],
  ['chapter', { ...base, route: { name: 'chapter', book: bookA.dir, chapter: 64 }, chapter }],
  ['settings', { ...base, route: { name: 'settings', book: bookA.dir } }],
  ['blueprint-core', { ...base, route: { name: 'blueprint', book: bookA.dir, tab: 'core' }, blueprint: { title: '长夜未至', idea: { logline: 'x' } } }],
]

const findings = []
const seen = new Set()
for (const [name, patch] of scenes) {
  debug.set({ ...base, ...patch })
  hooks = 0
  const tree = debug.components.Panel({})
  walk(tree, node => {
    if (node.type !== 'button') return
    const label = String(node.props?.['aria-label'] ?? '').trim()
    const title = String(node.props?.title ?? '').trim()
    const text = textOf(node.children ?? []).join('').replace(/\s+/g, ' ').trim()
    if (label || title || text) return
    const action = node.props?.['data-nf-action'] ?? ''
    const key = `${name}|${action}|${String(node.props?.className ?? '')}`
    if (seen.has(key)) return
    seen.add(key)
    findings.push({ page: name, action, className: node.props?.className ?? '' })
  })
}

mkdirSync(join(ROOT, '.tmp'), { recursive: true })
writeFileSync(join(ROOT, '.tmp', 'hidden-audit.json'), JSON.stringify(findings, null, 1), 'utf8')

console.log(`扫描 ${scenes.length} 个页面，没有文字也没有 aria-label/title 的按钮：${findings.length} 个`)
for (const item of findings) console.log(`  · [${item.page}] action=${item.action || '—'} class=${item.className}`)

/* ---------- 快捷键盘点 ---------- */
const keys = new Set()
for (const match of source.matchAll(/event\.key\s*===\s*'([^']+)'/g)) keys.add(match[1])
console.log('')
console.log(`键盘快捷键（代码里出现的键）：${[...keys].join(' ')}`)
