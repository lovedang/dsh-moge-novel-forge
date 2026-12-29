/**
 * UI 数据流回归（0.39.0）：用带 hooks / effect 的极小 React 运行时驱动真实组件与事件处理器。
 * 不发真实请求、不读写真实书：fetch 与 localStorage 全部在这里用内存假后端替代。
 * 运行：node scripts/ui-dataflow-test.mjs
 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT = join(HERE, '..', 'client', 'client.js')

const DIR_A = 'T:\\测试\\甲书'
const DIR_B = 'T:\\测试\\乙书'
const DIR_C = 'T:\\测试\\丙书'

const FRAGMENT = Symbol('Fragment')

/* ------------------------------------------------------------ 假宿主 / hooks 运行时 */

let activeRecord = null
let activeCursor = 0
let pendingEffects = []
let runtimeMounted = false

function sameDeps(a, b) {
  if (!a || !b || a.length !== b.length) return false
  return a.every((value, index) => Object.is(value, b[index]))
}

function hookRecord() {
  if (!activeRecord) throw new Error('hook called outside component')
  return activeRecord
}

class FakeComponent {
  constructor(props) {
    this.props = props ?? {}
    this.state = {}
  }
  setState() {}
}
FakeComponent.prototype.isReactComponent = {}

const React = {
  Fragment: FRAGMENT,
  Component: FakeComponent,
  createElement(type, props, ...children) {
    const flat = []
    const push = item => {
      if (Array.isArray(item)) item.forEach(push)
      else flat.push(item)
    }
    children.forEach(push)
    return { type, props: props ?? {}, children: flat }
  },
  useState(initial) {
    const record = hookRecord()
    const index = activeCursor
    activeCursor += 1
    const slots = record.hooks
    if (!(index in slots)) slots[index] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
    const slot = slots[index]
    const set = next => {
      if (!runtimeMounted || !record.alive) return
      const value = typeof next === 'function' ? next(slot.value) : next
      if (Object.is(value, slot.value)) return
      slot.value = value
      record.runtime.schedule()
    }
    return [slot.value, set]
  },
  useEffect(fn, deps) {
    const record = hookRecord()
    const index = activeCursor
    activeCursor += 1
    const slots = record.hooks
    if (!(index in slots)) slots[index] = { kind: 'effect', cleanup: null, deps: null, initialized: false }
    const slot = slots[index]
    if (!slot.initialized || deps === undefined || !sameDeps(slot.deps, deps)) pendingEffects.push({ record, index, fn, deps })
  },
  useRef(initial) {
    const record = hookRecord()
    const index = activeCursor
    activeCursor += 1
    const slots = record.hooks
    if (!(index in slots)) slots[index] = { kind: 'ref', current: initial }
    return slots[index]
  },
}

const h = (type, props, ...children) => React.createElement(type, props, ...children)

function buildNode(node, parentPath, slotKey, records, rendered, runtime) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (typeof node === 'string' || typeof node === 'number') return node
  if (Array.isArray(node)) return node.map((child, index) => buildNode(child, parentPath, `i${index}`, records, rendered, runtime))
  if (typeof node.type === 'function') {
    const key = node.props?.key
    const path = `${parentPath}/C:${node.type.name || 'anon'}:${key ?? slotKey ?? '0'}`
    let record = records.get(path)
    if (!record) {
      record = { path, hooks: [], alive: true, runtime }
      records.set(path, record)
    }
    record.alive = true
    rendered.add(path)
    if (node.type.prototype?.isReactComponent) {
      const instance = new node.type({ ...node.props, children: node.children })
      instance.props = { ...node.props, children: node.children }
      const out = instance.render()
      return buildNode(out, `${path}/out`, '0', records, rendered, runtime)
    }
    const previous = activeRecord
    const previousCursor = activeCursor
    activeRecord = record
    activeCursor = 0
    let out
    try {
      out = node.type({ ...node.props, ...(node.children && node.children.length > 0 ? { children: node.children } : {}) })
    } finally {
      activeRecord = previous
      activeCursor = previousCursor
    }
    return buildNode(out, `${path}/out`, '0', records, rendered, runtime)
  }
  if (node.type === FRAGMENT) {
    const path = `${parentPath}/F:${node.props?.key ?? slotKey ?? '0'}`
    return {
      type: FRAGMENT,
      props: node.props ?? {},
      children: (node.children ?? []).map((child, index) => buildNode(child, path, `i${index}`, records, rendered, runtime)),
    }
  }
  const path = `${parentPath}/H:${String(node.type)}:${node.props?.key ?? slotKey ?? '0'}`
  return {
    type: node.type,
    props: node.props ?? {},
    children: (node.children ?? []).map((child, index) => buildNode(child, path, `i${index}`, records, rendered, runtime)),
  }
}

function createRuntime(Component, props) {
  const records = new Map()
  let mounted = true
  let scheduled = false
  let tree = null
  const errors = []
  let rendered = new Set()
  const runtime = {
    errors,
    schedule() {
      if (!mounted || scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        if (mounted) runtime.render()
      })
    },
    render() {
      if (!mounted) return
      rendered = new Set()
      pendingEffects = []
      runtimeMounted = true
      const root = { type: Component, props: props ?? {}, children: [] }
      tree = buildNode(root, '', 'root', records, rendered, runtime)
      for (const [path, record] of [...records]) {
        if (rendered.has(path)) continue
        record.alive = false
        for (const slot of record.hooks) {
          if (slot?.kind === 'effect' && typeof slot.cleanup === 'function') {
            try {
              slot.cleanup()
            } catch (error) {
              errors.push(String(error?.message ?? error))
            }
          }
        }
        records.delete(path)
      }
      const effects = pendingEffects
      pendingEffects = []
      for (const effect of effects) {
        const { record, index, fn, deps } = effect
        if (!record.alive || !records.has(record.path)) continue
        const slot = record.hooks[index]
        if (typeof slot.cleanup === 'function') {
          try {
            slot.cleanup()
          } catch (error) {
            errors.push(String(error?.message ?? error))
          }
        }
        try {
          const cleanup = fn()
          slot.cleanup = typeof cleanup === 'function' ? cleanup : null
          slot.deps = deps
          slot.initialized = true
        } catch (error) {
          errors.push(String(error?.stack ?? error?.message ?? error))
        }
      }
    },
    get tree() {
      return tree
    },
    unmount() {
      mounted = false
      runtimeMounted = false
      for (const record of records.values()) {
        record.alive = false
        for (const slot of record.hooks) {
          if (slot?.kind === 'effect' && typeof slot.cleanup === 'function') {
            try {
              slot.cleanup()
            } catch (error) {
              errors.push(String(error?.message ?? error))
            }
          }
        }
      }
      records.clear()
      tree = null
    },
  }
  return runtime
}

/* ------------------------------------------------------------ 环境与假后端 */

const storage = new Map()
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
  localStorage: {
    getItem: key => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  },
  dispatchEvent() {},
  devicePixelRatio: 1,
  setTimeout: (...args) => globalThis.setTimeout(...args),
  clearTimeout: (...args) => globalThis.clearTimeout(...args),
  setInterval: (...args) => globalThis.setInterval(...args),
  clearInterval: (...args) => globalThis.clearInterval(...args),
}
globalThis.document = {
  hidden: false,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  removeEventListener() {},
}
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })

const source = await readFile(CLIENT, 'utf8')
// 客户端在加载时捕获 fetch；这里包一层转发，测试里的假后端才能逐个用例替换。
new Function('window', 'fetch', source)(globalThis.window, (...args) => globalThis.fetch(...args))

const mod = globalThis.__loaded
const debug = globalThis.window.__novelForgeDebug
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function settle(predicate = null, timeout = 2000) {
  const deadline = Date.now() + timeout
  await sleep(0)
  while (Date.now() < deadline) {
    if (predicate && predicate()) return true
    await sleep(10)
  }
  return predicate ? Boolean(predicate()) : true
}
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.type === FRAGMENT) return (node.children ?? []).map(textOf).join('')
  if (typeof node.type === 'string') return (node.children ?? []).map(textOf).join('')
  return ''
}
function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}
function findAll(tree, predicate) {
  const out = []
  walk(tree, node => {
    if (predicate(node)) out.push(node)
  })
  return out
}
const findAction = (tree, name) => findAll(tree, node => node.type === 'button' && node.props?.['data-nf-action'] === name)
const findInput = (tree, attr, value) => findAll(tree, node => (node.type === 'input' || node.type === 'textarea') && node.props?.[attr] === value)
const findButtonByText = (tree, label) => findAll(tree, node => node.type === 'button' && textOf(node).trim() === label)
function clickButton(node) {
  if (!node) throw new Error('button not found')
  if (node.props.disabled) throw new Error(`button disabled: ${textOf(node)}`)
  return node.props.onClick?.({ preventDefault() {}, stopPropagation() {} })
}
function changeValue(node, value) {
  if (!node) throw new Error('input not found')
  return node.props.onChange?.({ target: { value, selectionStart: 0, selectionEnd: String(value).length } })
}

/* ------------------------------------------------------------ 初始 store 快照 / fixtures */

const INITIAL_STORE = JSON.parse(JSON.stringify(debug.store))
function resetStore(patch = {}) {
  for (const key of Object.keys(debug.store)) delete debug.store[key]
  Object.assign(debug.store, JSON.parse(JSON.stringify(INITIAL_STORE)), patch)
  storage.clear()
}

function mockFetch(handler) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const raw = String(url).replace(/^\/api\/novel-forge/u, '')
    const parsed = new URL(raw, 'http://fake.local')
    const call = {
      method: init.method ?? 'GET',
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams.entries()),
      body: init.body ? JSON.parse(init.body) : null,
    }
    calls.push(call)
    const response = (await handler(call, calls)) ?? { status: 200, body: {} }
    const status = Number(response.status) || 200
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => response.body ?? {},
    }
  }
  return calls
}

const MODELS = {
  default: { provider: 'p', model: 'writer-default' },
  providers: [{ id: 'p', name: 'P', models: [{ id: 'writer-default', name: 'writer-default' }] }],
}
function makeState(dir, patch = {}) {
  return {
    dir,
    title: dir === DIR_A ? '甲书' : dir === DIR_B ? '乙书' : '丙书',
    genre: '悬疑',
    style: '冷峻',
    targetWords: 20000,
    chapterWords: 2000,
    totalChapters: 10,
    batchSize: 5,
    words: 0,
    finalized: 0,
    planned: 0,
    next: 1,
    mode: 'review',
    approval: { draft: 'auto' },
    models: { writer: '', reviewer: '', planner: '', summary: '' },
    tuningSettings: { temperature: '', adverbBudget: '', seamGate: '', minWordsRatio: '', skipReview: false, forbiddenPatterns: [], autoRevise: null, maxReviseAttempts: null, factsWriteback: null, characterMinds: null, characterPerformance: null },
    tuningDefaults: { temperature: 0.85, adverbBudget: 5, autoRevise: true, maxReviseAttempts: 2, factsWriteback: true, characterMinds: true, characterPerformance: true, forbiddenPatterns: 0 },
    budget: { max: 0, used: 0 },
    styleProfile: '旧写法说明',
    authorRules: [],
    pending: [],
    chapters: [],
    batches: [],
    health: { ok: true, blocking: 0, total: 0, counts: { block: 0, warn: 0, info: 0, actionable: 0 }, findings: [] },
    arcCoverage: null,
    ...patch,
  }
}
const commonGet = (call, state = makeState(DIR_A)) => {
  if (call.path === '/state') return { status: 200, body: state.dir === call.query.book ? state : makeState(call.query.book) }
  if (call.path === '/usage') return { status: 200, body: { totals: { calls: 0, tokensIn: 0, tokensOut: 0 } } }
  if (call.path === '/references') return { status: 200, body: { references: [] } }
  if (call.path === '/proposals') return { status: 200, body: { proposals: [] } }
  if (call.path === '/series') return { status: 200, body: { series: null } }
  if (call.path === '/models') return { status: 200, body: MODELS }
  if (call.path === '/revision') return { status: 200, body: { version: 'r1' } }
  return null
}

const chapterA = { n: 1, title: '甲书第一章', status: 'final', text: '甲书独有的正文内容。', words: 8, baseVersion: 'a-v1', versions: [{ id: 'v1', source: 'writer', words: 8 }], outline: null, review: null }
const chapterB = { ...chapterA, title: '乙书第一章', text: '乙书独有的正文内容。', baseVersion: 'b-v1' }

/* ============================================================ 1. 设置主保存与 profile */

async function testSettingsMainSave() {
  resetStore({
    route: { name: 'settings', book: DIR_A },
    book: DIR_A,
    books: [{ dir: DIR_A, title: '甲书' }],
    state: makeState(DIR_A),
    models: MODELS,
    proposals: [],
    references: null,
    seriesStatus: null,
  })
  let serverProfile = '旧写法说明'
  const draftKey = `novel-forge:draft:${DIR_A}:settings`
  storage.set(draftKey, JSON.stringify({ value: { form: {}, profile: '草稿里的旧写法', sample: '', tryPrompt: '', tryA: '', tryB: '' }, at: Date.now() - 1000 }))
  const calls = mockFetch(async call => {
    const common = commonGet(call, { ...makeState(DIR_A), styleProfile: serverProfile })
    if (common) return common
    if (call.method === 'POST' && call.path === '/style') {
      serverProfile = call.body.text
      return { status: 200, body: { ok: true } }
    }
    if (call.method === 'POST' && call.path === '/book') return { status: 200, body: { ok: true, book: {} } }
    return { status: 200, body: {} }
  })
  function Host() {
    return h(debug.components.SettingsView, { s: debug.store })
  }
  const rt = createRuntime(Host, {})
  rt.render()
  await settle()
  let tree = rt.tree
  const area = findInput(tree, 'data-nf-input', 'style-profile')[0]
  check('设置主保存 · 初始写法来自 state', area?.props?.value === '旧写法说明', String(area?.props?.value))
  changeValue(area, '全新写法：短句，多动作')
  await settle(() => debug.store.dirty === true)
  tree = rt.tree
  check('设置主保存 · 改写写法会触发 dirty/草稿保护', debug.store.dirty === true && storage.has(draftKey), `dirty=${debug.store.dirty}, draft=${storage.has(draftKey)}`)
  const saveButton = findAction(tree, 'save-settings')[0]
  clickButton(saveButton)
  await settle(() => /写法已保存|已保存|没有改动/u.test(String(debug.store.notice ?? '')))
  tree = rt.tree
  const stylePosts = calls.filter(call => call.method === 'POST' && call.path === '/style')
  const bookPosts = calls.filter(call => call.method === 'POST' && call.path === '/book')
  const afterArea = findInput(tree, 'data-nf-input', 'style-profile')[0]
  check(
    '设置主保存 · 纯 profile 修改走 /style 且真正保存',
    stylePosts.length === 1 && stylePosts[0].body.text === '全新写法：短句，多动作' && bookPosts.length === 0 && serverProfile === '全新写法：短句，多动作',
    JSON.stringify({ stylePosts: stylePosts.map(call => call.body), bookPosts: bookPosts.length }),
  )
  check(
    '设置主保存 · 成功后清 dirty/草稿、保留新写法、不提示无改动',
    afterArea?.props?.value === '全新写法：短句，多动作' &&
      debug.store.dirty === false &&
      !storage.has(draftKey) &&
      !textOf(tree).includes('没保存的表单草稿') &&
      !findAction(tree, 'draft-restore').length &&
      /写法已保存/u.test(String(debug.store.notice ?? '')) &&
      !/没有改动/u.test(String(debug.store.notice ?? '')),
    JSON.stringify({ value: afterArea?.props?.value, dirty: debug.store.dirty, draft: storage.has(draftKey), notice: debug.store.notice, banner: textOf(tree).includes('没保存的表单草稿') }),
  )
  rt.unmount()

  // 失败路径：/book 成功、/style 失败 → 保留 dirty、草稿与写法文本，并显示错误
  resetStore({
    route: { name: 'settings', book: DIR_A },
    book: DIR_A,
    books: [{ dir: DIR_A, title: '甲书' }],
    state: makeState(DIR_A),
    models: MODELS,
  })
  storage.set(draftKey, JSON.stringify({ value: { form: {}, profile: 'x', sample: '', tryPrompt: '', tryA: '', tryB: '' }, at: Date.now() - 1000 }))
  const failingCalls = mockFetch(async call => {
    const common = commonGet(call, makeState(DIR_A))
    if (common) return common
    if (call.method === 'POST' && call.path === '/style') return { status: 500, body: { error: '写法接口失败' } }
    if (call.method === 'POST' && call.path === '/book') return { status: 200, body: { ok: true } }
    return { status: 200, body: {} }
  })
  const rt2 = createRuntime(Host, {})
  rt2.render()
  await settle()
  let tree2 = rt2.tree
  changeValue(findInput(tree2, 'data-nf-input', 'style-profile')[0], '会保存失败的写法')
  await settle(() => debug.store.dirty === true)
  clickButton(findAction(rt2.tree, 'save-settings')[0])
  await settle(() => /写法接口失败/u.test(String(debug.store.error ?? '')), 1000)
  tree2 = rt2.tree
  const failArea = findInput(tree2, 'data-nf-input', 'style-profile')[0]
  check(
    '设置主保存 · /style 失败保留 dirty、草稿和本地写法',
    failArea?.props?.value === '会保存失败的写法' && debug.store.dirty === true && storage.has(draftKey) && /写法接口失败/u.test(String(debug.store.error ?? '')),
    JSON.stringify({ value: failArea?.props?.value, dirty: debug.store.dirty, draft: storage.has(draftKey), error: debug.store.error }),
  )
  rt2.unmount()
}

/* ============================================================ 2. 切书缓存清理 / 请求归属 */

async function testBookOwnership() {
  // 2a. 确定性同章号复用：A 第1章 → 切 B 同一章，挂起期间绝不能出现 A 的正文；失败也不留 A
  resetStore({ route: { name: 'chapter', book: DIR_A, chapter: 1 }, book: DIR_A, bookTitle: '', state: makeState(DIR_A) })
  let bDeferred = deferred()
  mockFetch(async call => {
    if (call.path === '/chapter') {
      if (call.query.book === DIR_A) return { status: 200, body: chapterA }
      return bDeferred.promise
    }
    return commonGet(call) ?? { status: 200, body: {} }
  })
  await debug.loadChapter(1)
  check('切书章节 · 先正常载入 A 第1章', debug.store.chapter?.text === chapterA.text, String(debug.store.chapter?.text))
  debug.set({ book: DIR_B, route: { name: 'chapter', book: DIR_B, chapter: 1 }, state: makeState(DIR_B) })
  const pendingB = debug.loadChapter(1)
  check(
    '切书章节 · B 请求挂起时同章号不复用 A 正文',
    debug.store.chapter?.text === undefined && debug.store.chapter?.title !== chapterA.title,
    JSON.stringify(debug.store.chapter),
  )
  bDeferred.resolve({ status: 200, body: chapterB })
  await pendingB
  check('切书章节 · B 返回后显示 B 正文', debug.store.chapter?.text === chapterB.text, String(debug.store.chapter?.text))

  // 2b. A 迟到响应不能覆盖 B
  resetStore({ route: { name: 'chapter', book: DIR_A, chapter: 1 }, book: DIR_A, state: makeState(DIR_A) })
  const aDeferred = deferred()
  mockFetch(async call => {
    if (call.path === '/chapter') return call.query.book === DIR_A ? aDeferred.promise : { status: 200, body: chapterB }
    return commonGet(call) ?? { status: 200, body: {} }
  })
  debug.set({ book: DIR_B, route: { name: 'chapter', book: DIR_B, chapter: 1 }, state: makeState(DIR_B) })
  const pB = debug.loadChapter(1)
  await pB
  check('切书竞态 · B 正文先到', debug.store.chapter?.text === chapterB.text)
  // 这时再发 A 的旧请求：它晚于 B 前被发起的情形用另一个顺序模拟
  debug.set({ book: DIR_A, route: { name: 'chapter', book: DIR_A, chapter: 1 }, state: makeState(DIR_A) })
  const pA = debug.loadChapter(1)
  debug.set({ book: DIR_B, route: { name: 'chapter', book: DIR_B, chapter: 1 }, state: makeState(DIR_B) })
  await debug.loadChapter(1)
  aDeferred.resolve({ status: 200, body: chapterA })
  await pA
  check(
    '切书竞态 · 迟到的 A 章节响应被忽略，不覆盖 B',
    debug.store.chapter?.text === chapterB.text && debug.store.book === DIR_B,
    JSON.stringify({ book: debug.store.book, text: debug.store.chapter?.text }),
  )

  // 2c. B 章节请求失败时也不得把 A 的正文留在 B 的页面上
  resetStore({ route: { name: 'chapter', book: DIR_A, chapter: 1 }, book: DIR_A, state: makeState(DIR_A) })
  mockFetch(async call => {
    if (call.path === '/chapter') {
      if (call.query.book === DIR_A) return { status: 200, body: chapterA }
      return { status: 404, body: { error: '第 1 章打不开' } }
    }
    return commonGet(call) ?? { status: 200, body: {} }
  })
  await debug.loadChapter(1)
  debug.set({ book: DIR_B, route: { name: 'chapter', book: DIR_B, chapter: 1 }, state: makeState(DIR_B) })
  await debug.loadChapter(1)
  check(
    '切书章节 · B 章节失败后不残留 A 正文',
    debug.store.chapter?.text !== chapterA.text && /第 1 章打不开/u.test(String(debug.store.error ?? '')),
    JSON.stringify({ chapter: debug.store.chapter, error: debug.store.error }),
  )

  // 2d. /state 迟到响应不能覆盖当前书
  resetStore({ route: { name: 'book', book: DIR_A }, book: DIR_A, state: null })
  const stateADeferred = deferred()
  mockFetch(async call => {
    if (call.path === '/state' && call.query.book === DIR_A) return stateADeferred.promise
    if (call.path === '/state' && call.query.book === DIR_B) return { status: 200, body: makeState(DIR_B) }
    return commonGet(call) ?? { status: 200, body: {} }
  })
  const pStateA = debug.refreshState(DIR_A)
  await sleep(5)
  debug.set({ route: { name: 'book', book: DIR_B }, book: DIR_B, state: null })
  await debug.refreshState(DIR_B)
  stateADeferred.resolve({ status: 200, body: makeState(DIR_A) })
  await pStateA
  check(
    '切书竞态 · 迟到的 A /state 不覆盖 B',
    debug.store.state?.dir === DIR_B && debug.store.book === DIR_B,
    JSON.stringify({ stateDir: debug.store.state?.dir, book: debug.store.book }),
  )

  // 2e. 切书清空书级缓存
  resetStore({ route: { name: 'book', book: DIR_A }, book: DIR_A, state: makeState(DIR_A) })
  mockFetch(async call => commonGet(call) ?? { status: 200, body: {} })
  // 先按真实路径进入 A，让客户端缓存归属记为 A；再模拟 A 的蓝图/世界等缓存已经加载。
  await debug.navigate({ name: 'book', book: DIR_A })
  debug.set({ chapter: chapterA, blueprint: { title: 'A蓝图' }, world: { cards: [{ id: 'char.a' }] }, minds: { minds: [] }, map: { regions: [] }, facts: [{ id: 'f1' }], ideation: { seed: 'A' }, usage: { totals: { calls: 9 } }, state: makeState(DIR_A), book: DIR_A, route: { name: 'book', book: DIR_A } })
  await debug.navigate({ name: 'book', book: DIR_B })
  check(
    '切书缓存 · loadRoute 清空 chapter/blueprint/world/minds/map/facts/ideation/usage',
    debug.store.state?.dir === DIR_B &&
      debug.store.chapter === null &&
      debug.store.blueprint === null &&
      debug.store.world === null &&
      debug.store.minds === null &&
      debug.store.map === null &&
      debug.store.facts === null &&
      debug.store.ideation === null &&
      debug.store.usage === null,
    JSON.stringify({ state: debug.store.state?.dir, chapter: debug.store.chapter, world: debug.store.world, blueprint: debug.store.blueprint }),
  )

  // 2f. 蓝图/地图加载对当前书校验：切走后的迟到结果忽略
  resetStore({ route: { name: 'blueprint', book: DIR_B, tab: 'world' }, book: DIR_B, state: makeState(DIR_B), world: null })
  const worldBDeferred = deferred()
  const mapBDeferred = deferred()
  const mapDeferreds = [deferred(), deferred()]
  let mapCallIndex = 0
  mockFetch(async call => {
    if (call.path === '/world') return worldBDeferred.promise
    if (call.path === '/minds') return { status: 200, body: { minds: [{ id: 'mindB' }] } }
    if (call.path === '/map') {
      const pending = mapDeferreds[mapCallIndex] ?? mapDeferreds[mapDeferreds.length - 1]
      mapCallIndex += 1
      return pending.promise
    }
    return commonGet(call) ?? { status: 200, body: {} }
  })
  const pWorld = debug.loadBlueprintTab('world')
  debug.set({ route: { name: 'book', book: DIR_C }, book: DIR_C, state: makeState(DIR_C) })
  worldBDeferred.resolve({ status: 200, body: { cards: [{ id: 'char.b' }] } })
  await pWorld
  check('切书竞态 · B 的迟到 /world 不落到已切到的 C', debug.store.world === null, JSON.stringify(debug.store.world))
  debug.set({ route: { name: 'blueprint', book: DIR_B, tab: 'world' }, book: DIR_B, state: makeState(DIR_B) })
  const pMinds = debug.loadBlueprintTab('minds')
  await pMinds
  check('蓝图加载 · 当前书 B 的 minds 正常落地', debug.store.minds?.minds?.[0]?.id === 'mindB', JSON.stringify(debug.store.minds))
  // 地图：B 发起，切到 C 后再回 B? 直接用令牌：两次加载，后一次结果生效，前一次忽略
  const firstMap = debug.loadMap(undefined, DIR_B)
  const secondMap = debug.loadMap({ chapter: 1 }, DIR_B)
  mapDeferreds[1].resolve({ status: 200, body: { regions: [{ id: 'latest' }] } })
  await secondMap
  mapDeferreds[0].resolve({ status: 200, body: { regions: [{ id: 'late' }] } })
  await firstMap
  check('地图加载 · 并发旧请求被忽略', debug.store.map?.regions?.[0]?.id === 'latest', JSON.stringify(debug.store.map))
}

/* ============================================================ 3. 409 reload 文案与选中态 */

async function testConflictReload() {
  const baseCard = {
    id: 'char.a',
    folder: 'characters',
    kind: 'character',
    name: '旧名',
    pending: false,
    version: 'v1',
    fields: { name: '旧名', importance: 'supporting', role: '旧身份', status: '在世', faction: '', location: '' },
    sections: [{ title: '外貌', text: '旧描述' }, { title: '动机', text: '' }],
    appearsIn: [],
  }
  const schema = {
    characters: {
      label: '人物',
      prefix: 'char.',
      fields: [
        { key: 'name', label: '名字' },
        { key: 'importance', label: '重要度' },
        { key: 'role', label: '身份' },
        { key: 'status', label: '状态' },
        { key: 'faction', label: '所属势力', ref: 'factions' },
        { key: 'location', label: '所在地', ref: 'locations' },
        { key: 'holds', label: '持有物品', list: true, ref: 'items' },
      ],
      sections: ['外貌', '性格', '动机', '言行史'],
    },
  }
  const worldV1 = { schema, choices: { 'characters.importance': ['protagonist', 'supporting'], 'characters.status': ['在世', '已故'] }, names: {}, cards: [baseCard], rounds: { core: 'done' }, failedRounds: false }
  const diskCard = { ...baseCard, version: 'v2', name: '磁盘新名', fields: { ...baseCard.fields, name: '磁盘新名', role: '磁盘身份' }, sections: [{ title: '外貌', text: '磁盘新描述' }, { title: '动机', text: '' }] }
  const worldV2 = { ...worldV1, cards: [diskCard] }
  resetStore({
    route: { name: 'blueprint', book: DIR_A, tab: 'world' },
    book: DIR_A,
    state: makeState(DIR_A),
    world: worldV1,
    cardSel: { group: 'characters', id: 'char.a' },
    dirty: false,
  })
  let conflictOnce = false
  const calls = mockFetch(async call => {
    const common = commonGet(call, makeState(DIR_A))
    if (common) return common
    if (call.path === '/card' && call.method === 'POST') {
      if (!conflictOnce && !call.body?.force) {
        conflictOnce = true
        return {
          status: 409,
          body: {
            error: '这张卡在你编辑的时候被改过',
            conflict: true,
            kind: 'card',
            id: 'char.a',
            folder: 'characters',
            message: '这张卡在你编辑的时候被改过，而且改的是同一处：名字。',
            collisions: [{ label: '名字', theirs: '磁盘新名' }],
          },
        }
      }
      return { status: 200, body: { ok: true, card: diskCard } }
    }
    if (call.path === '/world') return { status: 200, body: worldV2 }
    return { status: 200, body: {} }
  })
  function Host() {
    return h(debug.components.WorldTab, { s: debug.store, world: debug.store.world ?? worldV1, book: DIR_A, running: false })
  }
  const rt = createRuntime(Host, {})
  rt.render()
  await settle()
  let tree = rt.tree
  const nameInput = findAll(tree, node => node.type === 'input' && node.props?.value === '旧名')[0]
  changeValue(nameInput, '我的新名')
  await settle(() => debug.store.dirty === true)
  tree = rt.tree
  clickButton(findAction(tree, 'card-save')[0])
  await settle(() => Boolean(debug.store.conflict))
  check('保存冲突 · 409 打开冲突对话框', Boolean(debug.store.conflict?.actions?.length), JSON.stringify(debug.store.conflict?.title))
  const reloadAction = debug.store.conflict?.actions?.find(action => action.label.includes('重新载入'))
  check('保存冲突 · 有独立的重新载入动作', typeof reloadAction?.run === 'function')
  reloadAction.run()
  await settle(() => /重新载入/u.test(String(debug.store.notice ?? '')) && debug.store.world?.cards?.[0]?.version === 'v2', 1500)
  rt.render()
  tree = rt.tree
  const cardPosts = calls.filter(call => call.method === 'POST' && call.path === '/card')
  const forcePosts = cardPosts.filter(call => call.body?.force === true)
  checkoutNotice: {
    const notice = String(debug.store.notice ?? '')
    check(
      '保存冲突 · 重新载入不提示“已保存”、不发送 force 覆盖',
      /没有保存/u.test(notice) && !/已保存/u.test(notice) && forcePosts.length === 0 && cardPosts.length === 1,
      JSON.stringify({ notice, cardPosts: cardPosts.length, forcePosts: forcePosts.length }),
    )
  }
  const diskInput = findAll(tree, node => node.type === 'input' && node.props?.value === '磁盘新名')[0]
  const staleInput = findAll(tree, node => node.type === 'input' && node.props?.value === '我的新名')[0]
  check('保存冲突 · 重载后显示磁盘新版并保持按原 card.id 选中', debug.store.cardSel?.id === 'char.a' && Boolean(diskInput) && !staleInput, JSON.stringify({ cardSel: debug.store.cardSel, disk: Boolean(diskInput), stale: Boolean(staleInput) }))
  rt.unmount()
}

/* ============================================================ 4. AI 提案收尾 */

async function testProposalSettlement() {
  // 4a. 章纲：采用并保存成功 → adopt；保存失败不 adopt；放弃 → reject
  const outlineChapter = { n: 3, outline: { summary: '旧梗概', goal: '旧目标', opposition: '', turn: '', cost: '' } }
  resetStore({ route: { name: 'chapter', book: DIR_A, chapter: 3 }, book: DIR_A, state: makeState(DIR_A), dirty: false })
  let outlineCalls = []
  let outlineShouldFail = false
  let outlineSeq = 0
  const callsOutline = mockFetch(async call => {
    const common = commonGet(call, makeState(DIR_A))
    if (common) return common
    if (call.method === 'POST' && call.path === '/ai/assist') {
      outlineSeq += 1
      return { status: 200, body: { ok: true, fields: { summary: `新梗概${outlineSeq}`, goal: '新目标', opposition: '新阻碍', turn: '新转折', cost: '新代价' }, proposalId: `p-out-${outlineSeq}` } }
    }
    if (call.method === 'POST' && call.path === '/outline') {
      if (outlineShouldFail) return { status: 500, body: { error: '章纲写盘失败' } }
      return { status: 200, body: { ok: true } }
    }
    if (call.method === 'POST' && call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return { status: 200, body: {} }
  })
  let done = 0
  function OutlineHost() {
    return h(debug.components.OutlineEditor, { book: DIR_A, chapter: outlineChapter, onDone: () => { done += 1 } })
  }
  const rtOutline = createRuntime(OutlineHost, {})
  rtOutline.render()
  await settle()
  clickButton(findAction(rtOutline.tree, 'outline-ai')[0])
  await settle(() => textOf(rtOutline.tree).includes('新梗概1'))
  clickButton(findButtonByText(rtOutline.tree, '全部填入表单')[0])
  await settle(() => debug.store.dirty === true)
  check('AI 提案 · 章纲填入后、保存前不提前 adopt', !callsOutline.some(call => call.path === '/proposal/resolve'))
  clickButton(findButtonByText(rtOutline.tree, '保存章纲')[0])
  await settle(() => callsOutline.some(call => call.path === '/proposal/resolve'), 1000)
  const outlineResolve = callsOutline.filter(call => call.method === 'POST' && call.path === '/proposal/resolve')
  check(
    'AI 提案 · 章纲保存成功后 adopt 对应提案',
    outlineResolve.length === 1 && outlineResolve[0].body.id === 'p-out-1' && outlineResolve[0].body.action === 'adopt' && callsOutline.some(call => call.path === '/outline'),
    JSON.stringify(outlineResolve.map(call => call.body)),
  )
  rtOutline.unmount()
  // 保存失败：重新生成 + 保存失败 → reject 旧/新，不 adopt
  callsOutline.length = 0
  outlineSeq = 1
  outlineShouldFail = true
  outlineCalls = callsOutline
  const rtFail = createRuntime(OutlineHost, {})
  rtFail.render()
  await settle()
  clickButton(findAction(rtFail.tree, 'outline-ai')[0])
  await settle(() => textOf(rtFail.tree).includes('新梗概2'))
  clickButton(findButtonByText(rtFail.tree, '全部填入表单')[0])
  await settle(() => debug.store.dirty === true)
  clickButton(findButtonByText(rtFail.tree, '保存章纲')[0])
  await settle(() => /章纲写盘失败/u.test(String(debug.store.error ?? '')), 1000)
  check(
    'AI 提案 · 章纲保存失败不得 adopt',
    !callsOutline.some(call => call.path === '/proposal/resolve' && call.body.action === 'adopt'),
    JSON.stringify(callsOutline.filter(call => call.path === '/proposal/resolve').map(call => call.body)),
  )
  rtFail.unmount()
  // 放弃 / 重新生成
  resetStore({ route: { name: 'chapter', book: DIR_A, chapter: 3 }, book: DIR_A, state: makeState(DIR_A), dirty: false })
  const callsDiscard = mockFetch(async call => {
    const common = commonGet(call, makeState(DIR_A))
    if (common) return common
    if (call.method === 'POST' && call.path === '/ai/assist') {
      outlineSeq += 1
      return { status: 200, body: { ok: true, fields: { summary: `重生成${outlineSeq}`, goal: 'x', opposition: 'y', turn: 'z', cost: 'c' }, proposalId: `p-gen-${outlineSeq}` } }
    }
    if (call.method === 'POST' && call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return { status: 200, body: {} }
  })
  const rtGen = createRuntime(OutlineHost, {})
  rtGen.render()
  await settle()
  clickButton(findAction(rtGen.tree, 'outline-ai')[0])
  await settle(() => findButtonByText(rtGen.tree, '放弃').length > 0)
  const firstId = `p-gen-${outlineSeq}`
  clickButton(findAction(rtGen.tree, 'outline-ai')[0])
  await settle(() => callsDiscard.some(call => call.path === '/proposal/resolve' && call.body.id === firstId && call.body.action === 'reject'))
  check('AI 提案 · 章纲重新生成时 reject 上一条提案', callsDiscard.some(call => call.path === '/proposal/resolve' && call.body.id === firstId && call.body.action === 'reject'), JSON.stringify(callsDiscard.filter(call => call.path === '/proposal/resolve').map(call => call.body)))
  await settle(() => findButtonByText(rtGen.tree, '放弃').length > 0)
  const secondId = `p-gen-${outlineSeq}`
  clickButton(findButtonByText(rtGen.tree, '放弃')[0])
  await settle(() => callsDiscard.some(call => call.path === '/proposal/resolve' && call.body.id === secondId && call.body.action === 'reject'))
  check('AI 提案 · 章纲放弃时 reject 当前提案', callsDiscard.some(call => call.path === '/proposal/resolve' && call.body.id === secondId && call.body.action === 'reject'))
  rtGen.unmount()

  // 4b. 选段改写：采用进正文不提前 adopt；保存成功才 adopt；预览放弃/再生成 reject
  const editChapter = { n: 2, title: '章名', text: '旧正文里有一段要润色的文字。', baseVersion: 'bv1', words: 15, status: 'draft', targetWords: 2000, review: null, outline: null }
  resetStore({ route: { name: 'chapter', book: DIR_A, chapter: 2 }, book: DIR_A, state: makeState(DIR_A), dirty: false })
  let editSeq = 0
  const callsEdit = mockFetch(async call => {
    if (call.path === '/ai/assist' && call.method === 'POST') {
      editSeq += 1
      return { status: 200, body: { ok: true, text: `改后片段${editSeq}`, proposalId: `p-edit-${editSeq}` } }
    }
    if (call.path === '/draft' && call.method === 'POST') return { status: 200, body: { ok: true, version: 'v2', words: 10, n: 2 } }
    if (call.path === '/chapter') return { status: 200, body: { ...editChapter, text: '改后片段1正文', baseVersion: 'bv2' } }
    if (call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  function ChapterHost() {
    return h(debug.components.ChapterEditor, { chapter: editChapter, book: DIR_A, running: false, error: null })
  }
  const rtEdit = createRuntime(ChapterHost, {})
  rtEdit.render()
  await settle()
  let editTree = rtEdit.tree
  const editor = findInput(editTree, 'data-nf-input', 'chapter-text')[0]
  editor.props.onChange({ target: { value: editChapter.text, selectionStart: 0, selectionEnd: 6 } })
  await settle()
  editTree = rtEdit.tree
  clickButton(findAction(editTree, 'chapter-ai-polish')[0])
  await settle(() => Boolean(findAction(rtEdit.tree, 'chapter-ai-apply')[0]))
  clickButton(findAction(rtEdit.tree, 'chapter-ai-apply')[0])
  await settle(() => rtEdit.tree && debug.store.dirty === true)
  check('AI 提案 · 选段采用替换后、保存前不提前 adopt', !callsEdit.some(call => call.path === '/proposal/resolve'))
  clickButton(findAction(rtEdit.tree, 'draft-save')[0])
  await settle(() => callsEdit.some(call => call.path === '/proposal/resolve'), 1200)
  const editResolves = callsEdit.filter(call => call.path === '/proposal/resolve')
  check(
    'AI 提案 · 正文保存成功后 adopt 对应提案',
    editResolves.length === 1 && editResolves[0].body.id === 'p-edit-1' && editResolves[0].body.action === 'adopt' && callsEdit.some(call => call.path === '/draft' && call.body.text.includes('改后片段1')),
    JSON.stringify(editResolves.map(call => call.body)),
  )
  rtEdit.unmount()
  // 选段：再生成 reject 旧，再放弃 reject 新
  resetStore({ route: { name: 'chapter', book: DIR_A, chapter: 2 }, book: DIR_A, state: makeState(DIR_A), dirty: false })
  editSeq = 1
  const callsEdit2 = mockFetch(async call => {
    if (call.path === '/ai/assist' && call.method === 'POST') {
      editSeq += 1
      return { status: 200, body: { ok: true, text: `改后片段${editSeq}`, proposalId: `p-edit-${editSeq}` } }
    }
    if (call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const rtEdit2 = createRuntime(ChapterHost, {})
  rtEdit2.render()
  await settle()
  findInput(rtEdit2.tree, 'data-nf-input', 'chapter-text')[0].props.onChange({ target: { value: editChapter.text, selectionStart: 0, selectionEnd: 6 } })
  await settle()
  clickButton(findAction(rtEdit2.tree, 'chapter-ai-polish')[0])
  await settle(() => Boolean(findButtonByText(rtEdit2.tree, '再生成')[0]))
  clickButton(findButtonByText(rtEdit2.tree, '再生成')[0])
  await settle(() => callsEdit2.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-edit-2' && call.body.action === 'reject'), 1000)
  check('AI 提案 · 选段再生成时 reject 上一稿提案', callsEdit2.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-edit-2' && call.body.action === 'reject'), JSON.stringify(callsEdit2.filter(call => call.path === '/proposal/resolve').map(call => call.body)))
  await settle(() => Boolean(findButtonByText(rtEdit2.tree, '放弃')[0]))
  clickButton(findButtonByText(rtEdit2.tree, '放弃')[0])
  await settle(() => callsEdit2.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-edit-3' && call.body.action === 'reject'), 1000)
  check('AI 提案 · 选段放弃时 reject 当前提案', callsEdit2.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-edit-3' && call.body.action === 'reject'))
  rtEdit2.unmount()

  // 4c. 设定卡：AI 补全采用并保存成功 → adopt；失败不 adopt；放弃 reject；从文字建卡带入的提案保存后 adopt
  const card = {
    id: 'char.a', folder: 'characters', kind: 'character', name: '旧名', pending: false, version: 'v1',
    fields: { name: '旧名', importance: 'supporting', role: '旧身份', status: '在世', faction: '', location: '' },
    sections: [{ title: '外貌', text: '旧描述' }, { title: '动机', text: '' }], appearsIn: [],
  }
  const schema = {
    characters: {
      label: '人物', prefix: 'char.',
      fields: [{ key: 'name', label: '名字' }, { key: 'importance', label: '重要度' }, { key: 'role', label: '身份' }, { key: 'status', label: '状态' }, { key: 'faction', label: '所属势力', ref: 'factions' }, { key: 'location', label: '所在地', ref: 'locations' }, { key: 'holds', label: '持有物品', list: true, ref: 'items' }],
      sections: ['外貌', '性格', '动机', '言行史'],
    },
  }
  const world = { schema, choices: { 'characters.importance': ['protagonist', 'supporting'], 'characters.status': ['在世', '已故'] }, names: {}, cards: [card], rounds: { core: 'done' }, failedRounds: false }
  resetStore({ route: { name: 'blueprint', book: DIR_A, tab: 'world' }, book: DIR_A, state: makeState(DIR_A), world, cardSel: { group: 'characters', id: 'char.a' }, dirty: false })
  let cardSeq = 0
  let cardSaveShouldFail = false
  const callsCard = mockFetch(async call => {
    if (call.path === '/ai/assist' && call.method === 'POST') {
      cardSeq += 1
      return { status: 200, body: { ok: true, fields: { name: `AI名${cardSeq}`, role: 'AI身份' }, sections: [{ title: '外貌', text: 'AI外貌' }], proposalId: `p-card-${cardSeq}` } }
    }
    if (call.path === '/card' && call.method === 'POST') {
      if (cardSaveShouldFail) return { status: 500, body: { error: '卡保存失败' } }
      return { status: 200, body: { ok: true, card: { ...card, version: 'v2', name: call.body.fields?.name ?? call.body.fields?.name ?? card.name } } }
    }
    if (call.path === '/world') return { status: 200, body: world }
    if (call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  function CardHost() {
    return h(debug.components.CardEditor, { s: debug.store, world, card, folder: 'characters', book: DIR_A, running: false })
  }
  const rtCard = createRuntime(CardHost, {})
  rtCard.render()
  await settle()
  clickButton(findAction(rtCard.tree, 'card-ai-draft')[0])
  await settle(() => Boolean(findAction(rtCard.tree, 'card-ai-apply')[0]))
  clickButton(findAction(rtCard.tree, 'card-ai-apply')[0])
  await settle(() => debug.store.dirty === true)
  check('AI 提案 · 设定卡填入后、保存前不提前 adopt', !callsCard.some(call => call.path === '/proposal/resolve'))
  clickButton(findAction(rtCard.tree, 'card-save')[0])
  await settle(() => callsCard.some(call => call.path === '/proposal/resolve'), 1200)
  const cardResolves = callsCard.filter(call => call.path === '/proposal/resolve')
  check(
    'AI 提案 · 设定卡保存成功后 adopt 对应提案',
    cardResolves.length === 1 && cardResolves[0].body.id === 'p-card-1' && cardResolves[0].body.action === 'adopt' && callsCard.some(call => call.path === '/card'),
    JSON.stringify(cardResolves.map(call => call.body)),
  )
  rtCard.unmount()
  // 设定卡保存失败不 adopt
  resetStore({ route: { name: 'blueprint', book: DIR_A, tab: 'world' }, book: DIR_A, state: makeState(DIR_A), world, cardSel: { group: 'characters', id: 'char.a' }, dirty: false })
  cardSeq = 1
  cardSaveShouldFail = true
  const callsCardFail = mockFetch(async call => {
    if (call.path === '/ai/assist' && call.method === 'POST') {
      cardSeq += 1
      return { status: 200, body: { ok: true, fields: { name: '失败名' }, sections: [], proposalId: `p-card-${cardSeq}` } }
    }
    if (call.path === '/card' && call.method === 'POST') return { status: 500, body: { error: '卡保存失败' } }
    if (call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const rtCardFail = createRuntime(CardHost, {})
  rtCardFail.render()
  await settle()
  clickButton(findAction(rtCardFail.tree, 'card-ai-draft')[0])
  await settle(() => Boolean(findAction(rtCardFail.tree, 'card-ai-apply')[0]))
  clickButton(findAction(rtCardFail.tree, 'card-ai-apply')[0])
  await settle(() => debug.store.dirty === true)
  clickButton(findAction(rtCardFail.tree, 'card-save')[0])
  await settle(() => /卡保存失败/u.test(String(debug.store.error ?? '')), 1000)
  check('AI 提案 · 设定卡保存失败不得 adopt', !callsCardFail.some(call => call.path === '/proposal/resolve' && call.body.action === 'adopt'), JSON.stringify(callsCardFail.filter(call => call.path === '/proposal/resolve').map(call => call.body)))
  rtCardFail.unmount()
  // 放弃预览 → reject
  resetStore({ route: { name: 'blueprint', book: DIR_A, tab: 'world' }, book: DIR_A, state: makeState(DIR_A), world, cardSel: { group: 'characters', id: 'char.a' }, dirty: false })
  cardSeq = 3
  cardSaveShouldFail = false
  const callsCardDiscard = mockFetch(async call => {
    if (call.path === '/ai/assist' && call.method === 'POST') {
      cardSeq += 1
      return { status: 200, body: { ok: true, fields: { name: '放弃名' }, sections: [], proposalId: `p-card-${cardSeq}` } }
    }
    if (call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const rtCardDiscard = createRuntime(CardHost, {})
  rtCardDiscard.render()
  await settle()
  clickButton(findAction(rtCardDiscard.tree, 'card-ai-draft')[0])
  await settle(() => Boolean(findButtonByText(rtCardDiscard.tree, '放弃')[0]))
  clickButton(findButtonByText(rtCardDiscard.tree, '放弃')[0])
  await settle(() => callsCardDiscard.some(call => call.path === '/proposal/resolve'), 1000)
  check('AI 提案 · 设定卡放弃预览时 reject', callsCardDiscard.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-card-4' && call.body.action === 'reject'), JSON.stringify(callsCardDiscard.filter(call => call.path === '/proposal/resolve').map(call => call.body)))
  rtCardDiscard.unmount()
  // 从文字建卡带入的提案：保存成功才 adopt
  resetStore({ route: { name: 'blueprint', book: DIR_A, tab: 'world' }, book: DIR_A, state: makeState(DIR_A), world: { ...world, cards: [] }, cardSel: { group: 'characters', creating: 'characters' }, cardSeed: { folder: 'characters', fields: { name: '种子名', importance: 'supporting', status: '在世' }, sections: [], proposalId: 'p-newcard' }, dirty: false })
  const callsNewCard = mockFetch(async call => {
    if (call.path === '/card' && call.method === 'POST') return { status: 200, body: { ok: true, card: { ...card, id: 'char.seed', name: '种子名', version: 'v1' } } }
    if (call.path === '/world') return { status: 200, body: { ...world, cards: [{ ...card, id: 'char.seed', name: '种子名' }] } }
    if (call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  function SeedHost() {
    return h(debug.components.CardEditor, { s: debug.store, world: { ...world, cards: [] }, card: null, folder: 'characters', book: DIR_A, running: false })
  }
  const rtSeed = createRuntime(SeedHost, {})
  rtSeed.render()
  await settle()
  check('AI 提案 · 从文字建卡带入的提案保存前不 adopt', !callsNewCard.some(call => call.path === '/proposal/resolve'))
  clickButton(findAction(rtSeed.tree, 'card-save')[0])
  await settle(() => callsNewCard.some(call => call.path === '/proposal/resolve'), 1200)
  check('AI 提案 · 从文字建卡保存成功后 adopt', callsNewCard.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-newcard' && call.body.action === 'adopt'), JSON.stringify(callsNewCard.filter(call => call.path === '/proposal/resolve').map(call => call.body)))
  rtSeed.unmount()

  // 设定卡已采用但未保存：切卡/卸载必须 reject；点删除成功也必须 reject。
  resetStore({ route: { name: 'blueprint', book: DIR_A, tab: 'world' }, book: DIR_A, state: makeState(DIR_A), world, cardSel: { group: 'characters', id: 'char.a' }, dirty: false })
  const callsCardUnmount = mockFetch(async call => {
    if (call.path === '/ai/assist' && call.method === 'POST') return { status: 200, body: { ok: true, fields: { name: '会卸载的AI名' }, sections: [], proposalId: 'p-card-unmount' } }
    if (call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const rtCardUnmount = createRuntime(CardHost, {})
  rtCardUnmount.render()
  await settle()
  clickButton(findAction(rtCardUnmount.tree, 'card-ai-draft')[0])
  await settle(() => Boolean(findAction(rtCardUnmount.tree, 'card-ai-apply')[0]))
  clickButton(findAction(rtCardUnmount.tree, 'card-ai-apply')[0])
  await settle(() => debug.store.dirty === true)
  rtCardUnmount.unmount()
  await settle(() => callsCardUnmount.some(call => call.path === '/proposal/resolve'), 1000)
  check(
    'AI 提案 · 设定卡采用后未保存就卸载/切卡：cleanup reject',
    callsCardUnmount.filter(call => call.path === '/proposal/resolve').length === 1 &&
      callsCardUnmount.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-card-unmount' && call.body.action === 'reject'),
    JSON.stringify(callsCardUnmount.filter(call => call.path === '/proposal/resolve').map(call => call.body)),
  )
  resetStore({ route: { name: 'blueprint', book: DIR_A, tab: 'world' }, book: DIR_A, state: makeState(DIR_A), world, cardSel: { group: 'characters', id: 'char.a' }, dirty: false })
  const callsCardRemove = mockFetch(async call => {
    if (call.path === '/ai/assist' && call.method === 'POST') return { status: 200, body: { ok: true, fields: { name: '删除前采用的AI名' }, sections: [], proposalId: 'p-card-remove' } }
    if (call.path === '/card/delete' && call.method === 'POST') return { status: 200, body: { ok: true, cleaned: { chapters: [], batches: [] } } }
    if (call.path === '/world') return { status: 200, body: world }
    if (call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const rtCardRemove = createRuntime(CardHost, {})
  rtCardRemove.render()
  await settle()
  clickButton(findAction(rtCardRemove.tree, 'card-ai-draft')[0])
  await settle(() => Boolean(findAction(rtCardRemove.tree, 'card-ai-apply')[0]))
  clickButton(findAction(rtCardRemove.tree, 'card-ai-apply')[0])
  await settle(() => debug.store.dirty === true)
  clickButton(findAction(rtCardRemove.tree, 'card-delete')[0])
  await settle(() => Boolean(debug.store.confirm?.onOk), 500)
  debug.store.confirm.onOk()
  await settle(() => callsCardRemove.some(call => call.path === '/proposal/resolve'), 1200)
  check(
    'AI 提案 · 设定卡采用后成功删除这张卡：reject 未保存提案',
    callsCardRemove.some(call => call.path === '/card/delete') &&
      callsCardRemove.filter(call => call.path === '/proposal/resolve').length === 1 &&
      callsCardRemove.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-card-remove' && call.body.action === 'reject'),
    JSON.stringify({ resolves: callsCardRemove.filter(call => call.path === '/proposal/resolve').map(call => call.body), deletes: callsCardRemove.filter(call => call.path === '/card/delete').length }),
  )
  rtCardRemove.unmount()

  // 4d. 角色代理：带入补一笔并保存成功 → adopt；不用/重想 → reject
  const mind = {
    id: 'char.shen', name: '沈默', role: '修表匠', importance: 'protagonist', status: '在世', chapter: 2, hasState: true, updatedAt: 11,
    goal: '找到送表的人', plan: '先试探顾九', emotion: '警觉',
    knowledge: [], learned: [], suspects: [], misbeliefs: [], stances: [], secretBoundaries: [], timeline: [{ chapter: 2, source: 'auto', goal: '旧目标', plan: '旧打算', emotion: '旧心绪', note: '', learned: [], suspects: [], misbeliefs: [] }],
    latestEntry: { chapter: 2, source: 'auto', goal: '旧目标', plan: '旧打算', emotion: '旧心绪', note: '', learned: [], suspects: [], misbeliefs: [] },
  }
  const mindsData = { book: DIR_A, title: '甲书', chapter: 2, latestFinalized: 2, nextChapter: 3, minds: [mind] }
  resetStore({ route: { name: 'blueprint', book: DIR_A, tab: 'minds' }, book: DIR_A, state: makeState(DIR_A), minds: mindsData, dirty: false })
  let mindSeq = 0
  const callsMind = mockFetch(async call => {
    if (call.path === '/mind/act' && call.method === 'POST') {
      mindSeq += 1
      return { status: 200, body: { ok: true, proposalId: `p-mind-${mindSeq}`, character: { id: 'char.shen', name: '沈默' }, chapter: 2, result: { intent: '先稳住他', action: '把账册合上', inner: '不能露怯', speech: '账册我收着。' } } }
    }
    if (call.path === '/mind' && call.method === 'POST') return { status: 200, body: { ok: true } }
    if (call.path === '/minds') return { status: 200, body: mindsData }
    if (call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  function MindsHost() {
    return h(debug.components.MindsTab, { s: debug.store, data: mindsData, book: DIR_A })
  }
  const rtMinds = createRuntime(MindsHost, {})
  rtMinds.render()
  await settle()
  changeValue(findInput(rtMinds.tree, 'data-nf-input', 'mind-scene')[0], '她举起一张拓印问他还要不要上楼。')
  await settle()
  clickButton(findAction(rtMinds.tree, 'mind-act')[0])
  await settle(() => Boolean(findAction(rtMinds.tree, 'mind-adopt')[0]), 1000)
  clickButton(findAction(rtMinds.tree, 'mind-adopt')[0])
  await settle(() => findInput(rtMinds.tree, 'data-nf-input', 'mind-goal')[0]?.props?.value === '先稳住他')
  check('AI 提案 · 角色代理带入补一笔后、保存前不 adopt', !callsMind.some(call => call.path === '/proposal/resolve'))
  clickButton(findAction(rtMinds.tree, 'mind-save')[0])
  await settle(() => callsMind.some(call => call.path === '/proposal/resolve'), 1000)
  check('AI 提案 · 角色代理随视界保存成功后 adopt', callsMind.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-mind-1' && call.body.action === 'adopt'), JSON.stringify(callsMind.filter(call => call.path === '/proposal/resolve').map(call => call.body)))
  // 再想一版：旧的已采用；新结果点「不用这条提案」→ reject
  clickButton(findAction(rtMinds.tree, 'mind-act')[0])
  await settle(() => Boolean(findAction(rtMinds.tree, 'mind-act-discard')[0]), 1000)
  clickButton(findAction(rtMinds.tree, 'mind-act-discard')[0])
  await settle(() => callsMind.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-mind-2' && call.body.action === 'reject'), 1000)
  check('AI 提案 · 角色代理不用这条提案时 reject', callsMind.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-mind-2' && call.body.action === 'reject'), JSON.stringify(callsMind.filter(call => call.path === '/proposal/resolve').map(call => call.body)))
  rtMinds.unmount()
}

/* ============================================================ 5. 提炼写法等待终态 */

async function testLearnStyle() {
  resetStore({
    route: { name: 'settings', book: DIR_A },
    book: DIR_A,
    books: [{ dir: DIR_A, title: '甲书' }],
    state: makeState(DIR_A),
    models: MODELS,
  })
  let polls = 0
  let jobDone = false
  mockFetch(async call => {
    const common = commonGet(call, makeState(DIR_A))
    if (common) return common
    if (call.method === 'POST' && call.path === '/style/sample') return { status: 200, body: { jobId: 'style-job-1' } }
    if (call.method === 'GET' && call.path === '/job') {
      polls += 1
      if (polls <= 2) return { status: 200, body: { id: 'style-job-1', action: 'style', label: '提炼写法', status: 'running', book: DIR_A, steps: [], result: null, error: null } }
      jobDone = true
      return { status: 200, body: { id: 'style-job-1', action: 'style', label: '提炼写法', status: 'done', book: DIR_A, steps: [], result: { profile: '新提炼的写法：短句、具体动作、少解释。', saved: true }, error: null } }
    }
    return { status: 200, body: {} }
  })
  function Host() {
    return h(debug.components.SettingsView, { s: debug.store })
  }
  const rt = createRuntime(Host, {})
  rt.render()
  await settle()
  // 等待期间先改一个别的设置，让本地保持 dirty；提炼完成仍须回填 profile
  const titleInput = findAll(rt.tree, node => node.type === 'input' && node.props?.value === '甲书')[0]
  changeValue(titleInput, '甲书（改名中）')
  await settle(() => debug.store.dirty === true)
  const sampleArea = findInput(rt.tree, 'data-nf-input', 'style-sample')[0]
  changeValue(sampleArea, '雨落在瓦上。他数到第七声，才推开门。屋里没人，只有一只倒扣的茶盏。'.repeat(3))
  await settle()
  clickButton(findAction(rt.tree, 'learn-style')[0])
  await settle(() => polls >= 1, 800)
  await sleep(120)
  let tree = rt.tree
  const answerBeforeDone = textOf(tree)
  const button = findAction(tree, 'learn-style')[0]
  check(
    '提炼写法 · 首次 /job 仍 running 时不提前判失败/解锁按钮',
    polls < 3 && button?.props?.disabled === true && !answerBeforeDone.includes('没提炼出来') && !answerBeforeDone.includes('这次没有提炼出'),
    JSON.stringify({ polls, disabled: button?.props?.disabled, notice: textOf(tree).includes('提炼') }),
  )
  await settle(() => jobDone && findInput(rt.tree, 'data-nf-input', 'style-profile')[0]?.props?.value === '新提炼的写法：短句、具体动作、少解释。', 3500)
  tree = rt.tree
  const afterProfile = findInput(tree, 'data-nf-input', 'style-profile')[0]?.props?.value
  const afterText = textOf(tree)
  check(
    '提炼写法 · 任务 done 后即使其他表单 dirty 也回填 profile，且显示成功而非失败',
    polls >= 3 && afterProfile === '新提炼的写法：短句、具体动作、少解释。' && afterText.includes('提炼好了') && !afterText.includes('没提炼出来'),
    JSON.stringify({ polls, profile: afterProfile, hasSuccess: afterText.includes('提炼好了') }),
  )
  const styleButton = findAction(rt.tree, 'learn-style')[0]
  check('提炼写法 · 终态后按钮恢复可用', styleButton?.props?.disabled === false, String(styleButton?.props?.disabled))
  rt.unmount()

  // error 终态：显示真实错误，不能显示成功/提前失败
  resetStore({ route: { name: 'settings', book: DIR_A }, book: DIR_A, books: [{ dir: DIR_A, title: '甲书' }], state: makeState(DIR_A), models: MODELS })
  let errorPolls = 0
  mockFetch(async call => {
    const common = commonGet(call, makeState(DIR_A))
    if (common) return common
    if (call.method === 'POST' && call.path === '/style/sample') return { status: 200, body: { jobId: 'style-job-err' } }
    if (call.method === 'GET' && call.path === '/job') {
      errorPolls += 1
      if (errorPolls === 1) return { status: 200, body: { id: 'style-job-err', action: 'style', label: '提炼写法', status: 'running', book: DIR_A, steps: [], result: null, error: null } }
      return { status: 200, body: { id: 'style-job-err', action: 'style', label: '提炼写法', status: 'error', book: DIR_A, steps: [], result: null, error: '模型额度用完啦' } }
    }
    return { status: 200, body: {} }
  })
  const rtErr = createRuntime(Host, {})
  rtErr.render()
  await settle()
  changeValue(findInput(rtErr.tree, 'data-nf-input', 'style-sample')[0], '雨落在瓦上。他数到第七声，才推开门。屋里没人，只有一只倒扣的茶盏。'.repeat(3))
  await settle()
  clickButton(findAction(rtErr.tree, 'learn-style')[0])
  await settle(() => textOf(rtErr.tree).includes('模型额度用完啦'), 3500)
  check('提炼写法 · error 终态显示服务端真实错误', textOf(rtErr.tree).includes('模型额度用完啦') && !textOf(rtErr.tree).includes('提炼好了'), textOf(rtErr.tree).slice(0, 120))
  rtErr.unmount()
}

/* ============================================================ 附加：回收站恢复刷新 world；书架终态刷新 */

async function testOptionalRefreshes() {
  // 回收站恢复：/trash/restore 后必须重新读 /world，列表立刻出现恢复的卡
  const existing = { id: 'char.keep', folder: 'characters', kind: 'character', name: '原有者', pending: false, version: 'v1', fields: { name: '原有者', importance: 'supporting', status: '在世' }, sections: [{ title: '外貌', text: '' }], appearsIn: [] }
  const restored = { ...existing, id: 'char.back', name: '归来者', fields: { ...existing.fields, name: '归来者' } }
  const schema = { characters: { label: '人物', prefix: 'char.', fields: [{ key: 'name', label: '名字' }], sections: ['外貌'] } }
  const worldBefore = { schema, choices: {}, names: { 'char.keep': '原有者' }, cards: [existing], rounds: { core: 'done' }, failedRounds: false, outlineRefs: {} }
  const worldAfter = { ...worldBefore, cards: [existing, restored], names: { ...worldBefore.names, 'char.back': '归来者' } }
  resetStore({ route: { name: 'blueprint', book: DIR_A, tab: 'world' }, book: DIR_A, state: makeState(DIR_A), world: null, dirty: false })
  let restoredFlag = false
  const calls = mockFetch(async call => {
    const common = commonGet(call, makeState(DIR_A))
    if (common) return common
    if (call.path === '/world') return { status: 200, body: restoredFlag ? worldAfter : worldBefore }
    if (call.path === '/trash' && call.method === 'GET') return { status: 200, body: restoredFlag ? { items: [], count: 0 } : { items: [{ id: 't1', kind: 'card', cardId: 'char.back', folder: 'characters', name: '归来者', deletedAt: Date.now() - 5000, alive: true }], count: 1 } }
    if (call.path === '/trash/restore' && call.method === 'POST') {
      restoredFlag = true
      return { status: 200, body: { ok: true, restored: 'char.back' } }
    }
    return { status: 200, body: {} }
  })
  debug.set({ world: worldBefore })
  function Host() {
    return h(debug.components.WorldTab, { s: debug.store, world: debug.store.world ?? worldBefore, book: DIR_A, running: false })
  }
  const rt = createRuntime(Host, {})
  rt.render()
  await settle()
  clickButton(findAction(rt.tree, 'trash')[0])
  await settle(() => textOf(rt.tree).includes('放回来'), 1000)
  clickButton(findAction(rt.tree, 'trash-restore')[0])
  await settle(() => /放回来了/u.test(String(debug.store.notice ?? '')), 1500)
  const tree = rt.tree
  check(
    '回收站恢复 · 成功后重读 /world 并立刻显示恢复的卡',
    calls.some(call => call.path === '/world') && calls.some(call => call.path === '/trash/restore') && debug.store.world?.cards?.some(card => card.id === 'char.back') && textOf(tree).includes('归来者') && !/失败/u.test(String(debug.store.error ?? '')),
    JSON.stringify({ worldCalls: calls.filter(call => call.path === '/world').length, cards: debug.store.world?.cards?.map(card => card.id), notice: debug.store.notice }),
  )
  rt.unmount()

  // 书架 runWatch 终态：刷新 /books，书架卡不再“正在写”
  resetStore({
    open: true,
    route: { name: 'shelf' },
    book: DIR_A,
    books: [{ dir: DIR_A, title: '甲书', running: true, finalized: 0, words: 0 }],
    state: makeState(DIR_A),
    run: null,
    runs: [],
    runEvents: [],
  })
  const shelfCalls = mockFetch(async call => {
    if (call.path === '/runs') return { status: 200, body: { runs: [{ id: 'run-1', bookDir: DIR_A, source: 'panel', label: '自动连载', status: 'running', startedAt: Date.now() }] } }
    if (call.path === '/run') return { status: 200, body: { run: { id: 'run-1', bookDir: DIR_A, source: 'panel', label: '自动连载', status: 'done', startedAt: Date.now(), finishedAt: Date.now(), current: null }, events: [], seq: 1 } }
    if (call.path === '/books') return { status: 200, body: { books: [{ dir: DIR_A, title: '甲书', running: false, finalized: 1, words: 2000 }], archived: 0 } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const prevSetTimeout = globalThis.window.setTimeout
  const prevClearTimeout = globalThis.window.clearTimeout
  globalThis.window.setTimeout = () => 1
  globalThis.window.clearTimeout = () => {}
  try {
    await debug.runWatchTick()
    await settle(() => shelfCalls.some(call => call.path === '/books'), 1000)
    check(
      '书架终态 · runWatch 发现任务结束后刷新 /books，清掉“正在写”',
      shelfCalls.some(call => call.path === '/books') && debug.store.books?.[0]?.running === false && debug.store.books?.[0]?.finalized === 1,
      JSON.stringify({ calls: shelfCalls.map(call => call.path), book: debug.store.books?.[0] }),
    )
  } finally {
    globalThis.window.setTimeout = prevSetTimeout
    globalThis.window.clearTimeout = prevClearTimeout
    debug.stopRunWatch({ clear: true })
  }
}

/* ============================================================ 第二轮：0.40 回归 */

async function testSettingsDraftPartialAndMismatch() {
  const draftKey = `novel-forge:draft:${DIR_A}:settings`
  function SettingsHost() {
    return h(debug.components.SettingsView, { s: debug.store })
  }
  const seedDraft = () =>
    storage.set(draftKey, JSON.stringify({ value: { form: { title: '旧草稿书名' }, profile: '旧草稿写法', sample: '', tryPrompt: '', tryA: '', tryB: '' }, at: Date.now() - 2000 }))

  // A. 只改「我的写法」点专用保存写法：成功后旧设置草稿也必须消失，不能留旧横幅。
  resetStore({ route: { name: 'settings', book: DIR_A }, book: DIR_A, books: [{ dir: DIR_A, title: '甲书' }], state: makeState(DIR_A), models: MODELS })
  let server = makeState(DIR_A)
  seedDraft()
  mockFetch(async call => {
    if (call.path === '/state') return { status: 200, body: server }
    if (call.method === 'POST' && call.path === '/style') {
      server = { ...server, styleProfile: String(call.body.text).trim() }
      return { status: 200, body: { ok: true } }
    }
    return commonGet(call, server) ?? { status: 200, body: {} }
  })
  const rtStyle = createRuntime(SettingsHost, {})
  rtStyle.render()
  await settle()
  changeValue(findInput(rtStyle.tree, 'data-nf-input', 'style-profile')[0], '只改写法')
  await settle(() => debug.store.dirty === true)
  clickButton(findAction(rtStyle.tree, 'save-style')[0])
  await settle(() => debug.store.state?.styleProfile === '只改写法' && debug.store.dirty === false && !storage.has(draftKey), 1500)
  rtStyle.render()
  check(
    '草稿 · 只改写法并保存成功后清 localStorage 与旧草稿横幅',
    debug.store.state?.styleProfile === '只改写法' && !storage.has(draftKey) && !textOf(rtStyle.tree).includes('没保存的表单草稿') && !findAction(rtStyle.tree, 'draft-restore').length,
    JSON.stringify({ profile: debug.store.state?.styleProfile, draft: storage.has(draftKey), banner: textOf(rtStyle.tree).includes('没保存的表单草稿') }),
  )
  rtStyle.unmount()

  // B. /book 成功、/style 失败：明确提示部分成功；保留 profile 输入与 dirty/草稿；重试只补 /style。
  resetStore({ route: { name: 'settings', book: DIR_A }, book: DIR_A, books: [{ dir: DIR_A, title: '甲书' }], state: makeState(DIR_A), models: MODELS })
  server = makeState(DIR_A)
  seedDraft()
  let failStyle = true
  const callsPartial = mockFetch(async call => {
    if (call.path === '/state') return { status: 200, body: server }
    if (call.method === 'POST' && call.path === '/book') {
      if (typeof call.body.title === 'string') server = { ...server, title: call.body.title.trim() }
      if (typeof call.body.genre === 'string') server = { ...server, genre: call.body.genre.trim() || '待定' }
      if (typeof call.body.style === 'string') server = { ...server, style: call.body.style.trim() || '待定' }
      return { status: 200, body: { ok: true } }
    }
    if (call.method === 'POST' && call.path === '/style') {
      if (failStyle) return { status: 500, body: { error: '写法服务暂时不可用' } }
      server = { ...server, styleProfile: String(call.body.text).trim() }
      return { status: 200, body: { ok: true } }
    }
    return commonGet(call, server) ?? { status: 200, body: {} }
  })
  const rtPartial = createRuntime(SettingsHost, {})
  rtPartial.render()
  await settle()
  changeValue(findAll(rtPartial.tree, node => node.type === 'input' && node.props?.value === '甲书')[0], '新甲书')
  changeValue(findInput(rtPartial.tree, 'data-nf-input', 'style-profile')[0], '新写法')
  await settle(() => debug.store.dirty === true)
  clickButton(findAction(rtPartial.tree, 'save-settings')[0])
  await settle(() => /设置已保存，写法未保存/u.test(String(debug.store.error ?? '')), 1500)
  rtPartial.render()
  let partialTree = rtPartial.tree
  check(
    '主保存 · /book 成功 /style 失败：报“设置已保存，写法未保存”，刷新已落盘部分',
    /设置已保存，写法未保存/u.test(String(debug.store.error ?? '')) &&
      /写法服务暂时不可用/u.test(String(debug.store.error ?? '')) &&
      debug.store.state?.title === '新甲书' &&
      debug.store.state?.styleProfile === '旧写法说明' &&
      debug.store.dirty === true &&
      storage.has(draftKey) &&
      findAll(partialTree, node => node.type === 'input' && node.props?.value === '新甲书').length > 0 &&
      findInput(partialTree, 'data-nf-input', 'style-profile')[0]?.props?.value === '新写法' &&
      !/已保存。写作规则/u.test(String(debug.store.notice ?? '')),
    JSON.stringify({ error: debug.store.error, title: debug.store.state?.title, profile: debug.store.state?.styleProfile, dirty: debug.store.dirty, draft: storage.has(draftKey) }),
  )
  const bookPostsBeforeRetry = callsPartial.filter(call => call.method === 'POST' && call.path === '/book').length
  failStyle = false
  clickButton(findAction(rtPartial.tree, 'save-settings')[0])
  await settle(() => debug.store.state?.styleProfile === '新写法' && debug.store.dirty === false && debug.store.error === null, 1500)
  rtPartial.render()
  partialTree = rtPartial.tree
  const stylePostsAfter = callsPartial.filter(call => call.method === 'POST' && call.path === '/style')
  check(
    '主保存 · 部分失败后重试只补 /style，成功后清 dirty/草稿并保留两个新值',
    callsPartial.filter(call => call.method === 'POST' && call.path === '/book').length === bookPostsBeforeRetry &&
      stylePostsAfter.length === 2 &&
      debug.store.state?.styleProfile === '新写法' &&
      debug.store.state?.title === '新甲书' &&
      debug.store.dirty === false &&
      !storage.has(draftKey) &&
      !textOf(partialTree).includes('没保存的表单草稿') &&
      findInput(partialTree, 'data-nf-input', 'style-profile')[0]?.props?.value === '新写法',
    JSON.stringify({ bookPosts: callsPartial.filter(call => call.method === 'POST' && call.path === '/book').length, stylePosts: stylePostsAfter.length, state: { title: debug.store.state?.title, profile: debug.store.state?.styleProfile }, dirty: debug.store.dirty }),
  )
  rtPartial.unmount()

  // C. 服务端返回 ok 但刷新回来的 state 与请求不符：不得报“已保存”，保留输入、dirty 与草稿。
  resetStore({ route: { name: 'settings', book: DIR_A }, book: DIR_A, books: [{ dir: DIR_A, title: '甲书' }], state: makeState(DIR_A), models: MODELS })
  server = makeState(DIR_A)
  seedDraft()
  mockFetch(async call => {
    if (call.path === '/state') return { status: 200, body: server }
    // 旧式“静默忽略”服务端：返回 ok，但没把新书名写进 state。
    if (call.method === 'POST' && call.path === '/book') return { status: 200, body: { ok: true } }
    return commonGet(call, server) ?? { status: 200, body: {} }
  })
  const rtMismatch = createRuntime(SettingsHost, {})
  rtMismatch.render()
  await settle()
  changeValue(findAll(rtMismatch.tree, node => node.type === 'input' && node.props?.value === '甲书')[0], '后端没保存的新书名')
  await settle(() => debug.store.dirty === true)
  clickButton(findAction(rtMismatch.tree, 'save-settings')[0])
  await settle(() => /保存未生效/u.test(String(debug.store.error ?? '')), 1500)
  rtMismatch.render()
  check(
    '主保存 · 刷新后的 state 不符合请求时不报成功，指出字段并保留输入/草稿',
    /保存未生效/u.test(String(debug.store.error ?? '')) &&
      /书名/u.test(String(debug.store.error ?? '')) &&
      !/已保存/u.test(String(debug.store.notice ?? '')) &&
      findAll(rtMismatch.tree, node => node.type === 'input' && node.props?.value === '后端没保存的新书名').length > 0 &&
      debug.store.dirty === true &&
      storage.has(draftKey),
    JSON.stringify({ error: debug.store.error, notice: debug.store.notice, dirty: debug.store.dirty }),
  )
  rtMismatch.unmount()

  // D. /book 返回字段级错误（如空书名 400）：显示具体错误，保留输入与草稿，不显示成功。
  resetStore({ route: { name: 'settings', book: DIR_A }, book: DIR_A, books: [{ dir: DIR_A, title: '甲书' }], state: makeState(DIR_A), models: MODELS })
  server = makeState(DIR_A)
  seedDraft()
  mockFetch(async call => {
    if (call.path === '/state') return { status: 200, body: server }
    if (call.method === 'POST' && call.path === '/book') return { status: 400, body: { error: '书名不能为空；要改书名请填写新名字。' } }
    return commonGet(call, server) ?? { status: 200, body: {} }
  })
  const rt400 = createRuntime(SettingsHost, {})
  rt400.render()
  await settle()
  changeValue(findAll(rt400.tree, node => node.type === 'input' && node.props?.value === '甲书')[0], '')
  await settle(() => debug.store.dirty === true)
  clickButton(findAction(rt400.tree, 'save-settings')[0])
  await settle(() => /书名不能为空/u.test(String(debug.store.error ?? '')), 1000)
  rt400.render()
  check(
    '主保存 · /book 400 显示具体字段错误，保留清空后的输入/dirty/草稿',
    /书名不能为空；要改书名请填写新名字/u.test(String(debug.store.error ?? '')) &&
      textOf(rt400.tree).includes('书名不能为空') &&
      !/已保存/u.test(String(debug.store.notice ?? '')) &&
      debug.store.dirty === true &&
      storage.has(draftKey) &&
      findAll(rt400.tree, node => node.type === 'input' && node.props?.value === '').length > 0,
    JSON.stringify({ error: debug.store.error, notice: debug.store.notice, dirty: debug.store.dirty, draft: storage.has(draftKey) }),
  )
  rt400.unmount()
}

async function testLoadChapterRouteGuard() {
  resetStore({
    route: { name: 'chapter', book: DIR_A, chapter: 2 },
    book: DIR_A,
    state: makeState(DIR_A),
    chapter: { ...chapterB, n: 2, title: '第二章', text: '第二章正文' },
  })
  const calls = mockFetch(async call => {
    if (call.path === '/chapter') return { status: 200, body: { ...chapterA, n: Number(call.query.n), title: `第${call.query.n}章`, text: `正文${call.query.n}` } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  await debug.loadChapter(1)
  check(
    '章号校验 · 路由在第 2 章时调用 loadChapter(1) 被忽略，不请求也不改章节',
    !calls.some(call => call.path === '/chapter' && call.query.n === '1') && debug.store.chapter?.n === 2 && debug.store.chapter?.text === '第二章正文',
    JSON.stringify({ calls: calls.map(call => `${call.path}?${call.query.n ?? ''}`), chapter: debug.store.chapter?.n }),
  )
  // 旧章请求在途时切到下一章：迟到的旧章响应不得覆盖当前章。
  const oldDeferred = deferred()
  mockFetch(async call => {
    if (call.path === '/chapter') {
      if (call.query.n === '1') return oldDeferred.promise
      return { status: 200, body: { ...chapterB, n: Number(call.query.n), title: '第三章', text: '第三章正文' } }
    }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  debug.set({ route: { name: 'chapter', book: DIR_A, chapter: 1 }, chapter: { n: 1, title: '待载入' }, dirty: false })
  const pendingOld = debug.loadChapter(1)
  await sleep(5)
  debug.set({ route: { name: 'chapter', book: DIR_A, chapter: 3 } })
  await debug.openChapter(3).catch(() => {})
  // openChapter 走 guarded；dirty=false 时直接执行
  await debug.loadChapter(3)
  oldDeferred.resolve({ status: 200, body: { ...chapterA, n: 1, title: '旧第一章', text: '旧第一章正文' } })
  await pendingOld
  check(
    '章号校验 · 迟到的旧章响应不覆盖新章（同书内）',
    debug.store.route.chapter === 3 && debug.store.chapter?.n === 3 && debug.store.chapter?.text === '第三章正文',
    JSON.stringify({ routeChapter: debug.store.route.chapter, chapter: debug.store.chapter?.n, text: debug.store.chapter?.text }),
  )
  // openChapter 换章时清 outlineEdit
  debug.set({ route: { name: 'chapter', book: DIR_A, chapter: 2 }, outlineEdit: true, dirty: false, chapter: { ...chapterB, n: 2, text: '第二章正文' } })
  await debug.openChapter(3)
  check('章纲编辑 · openChapter 换章时清掉 outlineEdit，不在新章自动打开章纲编辑器', debug.store.route.chapter === 3 && debug.store.outlineEdit === false, JSON.stringify({ route: debug.store.route.chapter, outlineEdit: debug.store.outlineEdit }))
}

async function testOutlineLifecycleAndAdoption() {
  const outlineChapter = { n: 3, title: '第三章', outline: { title: '第三章', summary: '旧梗概', goal: '旧目标', opposition: '', turn: '', cost: '', seam_open: '旧的开场接缝', seam_close: '旧章必须收在门口' } }
  function Host() {
    return h(debug.components.OutlineEditor, { book: DIR_A, chapter: outlineChapter, onDone: () => {} })
  }
  // A. 生成预览但不采用、直接保存：应 reject 未采用预览，不能 adopt。
  resetStore({ route: { name: 'chapter', book: DIR_A, chapter: 3 }, book: DIR_A, state: makeState(DIR_A), dirty: false, outlineEdit: true })
  const calls = mockFetch(async call => {
    const common = commonGet(call, makeState(DIR_A))
    if (common) return common
    if (call.method === 'POST' && call.path === '/ai/assist') return { status: 200, body: { ok: true, fields: { summary: '未采用的新梗概', goal: '未采用目标', opposition: 'x', turn: 'y', cost: 'z' }, proposalId: 'p-outline-unused' } }
    if (call.method === 'POST' && call.path === '/outline') return { status: 200, body: { ok: true } }
    if (call.method === 'POST' && call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return { status: 200, body: {} }
  })
  const rt = createRuntime(Host, {})
  rt.render()
  await settle()
  clickButton(findAction(rt.tree, 'outline-ai')[0])
  await settle(() => textOf(rt.tree).includes('未采用的新梗概'))
  clickButton(findButtonByText(rt.tree, '保存章纲')[0])
  await settle(() => calls.some(call => call.path === '/proposal/resolve'), 1000)
  const resolves = calls.filter(call => call.path === '/proposal/resolve')
  check(
    '章纲提案 · 未采用预览直接保存：reject 预览、不得 adopt',
    calls.some(call => call.path === '/outline') && resolves.length === 1 && resolves[0].body.id === 'p-outline-unused' && resolves[0].body.action === 'reject' && !resolves.some(call => call.body.action === 'adopt'),
    JSON.stringify(resolves.map(call => call.body)),
  )
  rt.unmount()

  // B. 采用进表单后未保存就卸载：按发起时的书 reject。
  resetStore({ route: { name: 'chapter', book: DIR_A, chapter: 3 }, book: DIR_A, state: makeState(DIR_A), dirty: false, outlineEdit: true })
  const callsUnmount = mockFetch(async call => {
    const common = commonGet(call, makeState(DIR_A))
    if (common) return common
    if (call.method === 'POST' && call.path === '/ai/assist') return { status: 200, body: { ok: true, fields: { summary: '采用但没保存', goal: 'g', opposition: 'o', turn: 't', cost: 'c' }, proposalId: 'p-outline-unmount' } }
    if (call.method === 'POST' && call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return { status: 200, body: {} }
  })
  const rtUnmount = createRuntime(Host, {})
  rtUnmount.render()
  await settle()
  clickButton(findAction(rtUnmount.tree, 'outline-ai')[0])
  await settle(() => textOf(rtUnmount.tree).includes('采用但没保存'))
  clickButton(findButtonByText(rtUnmount.tree, '全部填入表单')[0])
  await settle(() => debug.store.dirty === true)
  rtUnmount.unmount()
  await settle(() => callsUnmount.some(call => call.path === '/proposal/resolve'), 1000)
  check(
    '章纲提案 · 采用进表单未保存就卸载：reject 对应提案（用发起时的 book）',
    callsUnmount.some(call => call.path === '/proposal/resolve' && call.body.book === DIR_A && call.body.id === 'p-outline-unmount' && call.body.action === 'reject'),
    JSON.stringify(callsUnmount.filter(call => call.path === '/proposal/resolve').map(call => call.body)),
  )
  // C. 采用进表单并保存成功：只 adopt 它。
  resetStore({ route: { name: 'chapter', book: DIR_A, chapter: 3 }, book: DIR_A, state: makeState(DIR_A), dirty: false, outlineEdit: true })
  const callsApplied = mockFetch(async call => {
    const common = commonGet(call, makeState(DIR_A))
    if (common) return common
    if (call.method === 'POST' && call.path === '/ai/assist') return { status: 200, body: { ok: true, fields: { summary: '采用并保存', goal: 'g2', opposition: 'o2', turn: 't2', cost: 'c2', seam_open: '新开场画面', seam_close: '新收束动作', beats: ['表单起', '表单合'], scene_types: ['查证'], evidence_chain: [{ clue: '线索甲', inference: '推断过程长', conclusion: '结论甲' }] }, capacityWarning: '这份草稿超过本章容量：梗概 160 字 > 130 字。采用前可先改小，保存时仍会再提醒。', proposalId: 'p-outline-applied' } }
    if (call.method === 'POST' && call.path === '/outline') return { status: 200, body: { ok: true, capacityWarning: '本章目标 1000 字建议最多 2 场关键戏 / 3 个节拍 / 2 条证据链、梗概≤130字；当前梗概 160 字 > 130 字。' } }
    if (call.method === 'POST' && call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return { status: 200, body: {} }
  })
  const rtApplied = createRuntime(Host, {})
  rtApplied.render()
  await settle()
  clickButton(findAction(rtApplied.tree, 'outline-ai')[0])
  await settle(() => textOf(rtApplied.tree).includes('采用并保存'))
  check(
    'AI 章纲草稿在采用前预览里显示容量提醒',
    /容量提醒：.*梗概 160 字 > 130 字/u.test(textOf(rtApplied.tree)) && !/章纲已更新/.test(String(debug.store.notice ?? '')),
    JSON.stringify({ warningShown: textOf(rtApplied.tree).includes('容量提醒：'), notice: debug.store.notice }),
  )
  clickButton(findButtonByText(rtApplied.tree, '全部填入表单')[0])
  await settle(() => debug.store.dirty === true)
  check(
    '采用进表单后提示仍保留草稿容量提醒',
    /已填入表单/.test(String(debug.store.notice ?? '')) && /容量提醒：.*梗概 160 字 > 130 字/u.test(String(debug.store.notice ?? '')),
    JSON.stringify({ notice: debug.store.notice, dirty: debug.store.dirty }),
  )
  clickButton(findButtonByText(rtApplied.tree, '保存章纲')[0])
  await settle(() => callsApplied.some(call => call.path === '/proposal/resolve'), 1000)
  check(
    '章纲提案 · 采用进表单并保存成功：只 adopt 采用的 id',
    callsApplied.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-outline-applied' && call.body.action === 'adopt') &&
      !callsApplied.some(call => call.path === '/proposal/resolve' && call.body.action === 'reject'),
    JSON.stringify(callsApplied.filter(call => call.path === '/proposal/resolve').map(call => call.body)),
  )
  {
    const savedOutlineBody = callsApplied.filter(call => call.method === 'POST' && call.path === '/outline').at(-1)?.body ?? {}
    check(
      '章纲提案 · 节拍/场面类型/证据链也填进表单并随保存提交',
      savedOutlineBody.beats === '表单起\n表单合' && savedOutlineBody.scene_types === '查证' && String(savedOutlineBody.evidence_chain ?? '').includes('线索：线索甲 → 推断：推断过程长 → 结论：结论甲'),
      JSON.stringify({ beats: savedOutlineBody.beats, scene_types: savedOutlineBody.scene_types, evidence_chain: savedOutlineBody.evidence_chain }),
    )
    check(
      '章纲编辑器渲染开场/收束接缝，AI 提案的接缝填入表单并随保存提交',
      savedOutlineBody.seam_open === '新开场画面' && savedOutlineBody.seam_close === '新收束动作' && textOf(rtApplied.tree).includes('开场接缝（从哪个状态') && textOf(rtApplied.tree).includes('收束接缝（本章结束必须已经发生'),
      JSON.stringify({ seam_open: savedOutlineBody.seam_open, seam_close: savedOutlineBody.seam_close }),
    )
  }
  check(
    '章纲保存响应带容量提醒时显示给作者（不阻断已保存）',
    /章纲已更新/.test(String(debug.store.notice ?? '')) && /容量提醒：.*梗概≤130字/.test(String(debug.store.notice ?? '')) && /梗概 160 字 > 130 字/.test(String(debug.store.notice ?? '')),
    JSON.stringify({ notice: debug.store.notice, dirty: debug.store.dirty }),
  )
  rtApplied.unmount()
}

async function testRunSheetLifecycle() {
  function SheetHost() {
    return h(debug.components.RunSheet, { s: debug.store, stage: null })
  }
  // A. understand 在途时调用唯一关闭入口不关闭；完成后底部取消走同一入口 reject。
  resetStore({ route: { name: 'book', book: DIR_A }, book: DIR_A, state: { ...makeState(DIR_A), maxChaptersPerCall: 3 }, runSheet: true, runSheetClose: null })
  const intentGate = deferred()
  const callsA = mockFetch(async call => {
    if (call.method === 'POST' && call.path === '/ai/intent') return intentGate.promise
    if (call.method === 'POST' && call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const rtA = createRuntime(SheetHost, {})
  rtA.render()
  await settle()
  check('RunSheet · 挂载后向 store 登记唯一关闭入口', typeof debug.store.runSheetClose === 'function')
  changeValue(findInput(rtA.tree, 'data-nf-input', 'run-intent')[0], '连写一章')
  await settle()
  clickButton(findButtonByText(rtA.tree, '让墨阁理解')[0])
  await settle(() => callsA.some(call => call.path === '/ai/intent'))
  debug.store.runSheetClose?.()
  await sleep(30)
  check('RunSheet · busy 时（Esc 走的）关闭入口不关闭', debug.store.runSheet === true)
  intentGate.resolve({ status: 200, body: { ok: true, action: 'run', chapters: 1, summary: '从下一章写 1 章', notes: [], proposalId: 'p-intent-1' } })
  await settle(() => textOf(rtA.tree).includes('从下一章写 1 章'), 1000)
  clickButton(findButtonByText(rtA.tree, '取消')[0])
  await settle(() => callsA.some(call => call.path === '/proposal/resolve'), 1000)
  const resA = callsA.filter(call => call.path === '/proposal/resolve')
  check(
    'RunSheet · 底部取消 reject 已解析的 intent 并关闭',
    debug.store.runSheet === false && resA.length === 1 && resA[0].body.id === 'p-intent-1' && resA[0].body.action === 'reject',
    JSON.stringify(resA.map(call => call.body)),
  )
  rtA.unmount()

  // B. 关闭/卸载后迟到的 /ai/intent 响应：用发起时的书 reject 返回的 proposalId。
  resetStore({ route: { name: 'book', book: DIR_B }, book: DIR_B, state: { ...makeState(DIR_B), maxChaptersPerCall: 3 }, runSheet: true, runSheetClose: null })
  const lateGate = deferred()
  const callsB = mockFetch(async call => {
    if (call.method === 'POST' && call.path === '/ai/intent') return lateGate.promise
    if (call.method === 'POST' && call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_B)) ?? { status: 200, body: {} }
  })
  const rtB = createRuntime(SheetHost, {})
  rtB.render()
  await settle()
  changeValue(findInput(rtB.tree, 'data-nf-input', 'run-intent')[0], '写两章')
  await settle()
  clickButton(findButtonByText(rtB.tree, '让墨阁理解')[0])
  await settle(() => callsB.some(call => call.path === '/ai/intent'))
  rtB.unmount()
  lateGate.resolve({ status: 200, body: { ok: true, action: 'run', chapters: 2, summary: '写两章', notes: [], proposalId: 'p-intent-late' } })
  await settle(() => callsB.some(call => call.path === '/proposal/resolve'), 1000)
  check(
    'RunSheet · 卸载后迟到的 intent 响应被 reject（用发起时的 DIR_B）',
    callsB.some(call => call.path === '/proposal/resolve' && call.body.book === DIR_B && call.body.id === 'p-intent-late' && call.body.action === 'reject'),
    JSON.stringify(callsB.filter(call => call.path === '/proposal/resolve').map(call => call.body)),
  )

  // C. 已解析未开始就卸载：unmount cleanup reject。
  resetStore({ route: { name: 'book', book: DIR_A }, book: DIR_A, state: { ...makeState(DIR_A), maxChaptersPerCall: 3 }, runSheet: true, runSheetClose: null })
  const callsC = mockFetch(async call => {
    if (call.method === 'POST' && call.path === '/ai/intent') return { status: 200, body: { ok: true, action: 'run', chapters: 1, summary: '写一章', notes: [], proposalId: 'p-intent-unmount' } }
    if (call.method === 'POST' && call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const rtC = createRuntime(SheetHost, {})
  rtC.render()
  await settle()
  changeValue(findInput(rtC.tree, 'data-nf-input', 'run-intent')[0], '写一章')
  await settle()
  clickButton(findButtonByText(rtC.tree, '让墨阁理解')[0])
  await settle(() => textOf(rtC.tree).includes('写一章'), 1000)
  rtC.unmount()
  await settle(() => callsC.some(call => call.path === '/proposal/resolve'), 1000)
  check(
    'RunSheet · 已解析后直接卸载：cleanup reject intent',
    callsC.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-intent-unmount' && call.body.action === 'reject'),
    JSON.stringify(callsC.filter(call => call.path === '/proposal/resolve').map(call => call.body)),
  )

  // D. 服务端 reused：不得 adopt、不得关闭，提示本次设置未提交。
  resetStore({ route: { name: 'book', book: DIR_A }, book: DIR_A, state: { ...makeState(DIR_A), maxChaptersPerCall: 3 }, runSheet: true, runSheetClose: null })
  const callsD = mockFetch(async call => {
    if (call.method === 'POST' && call.path === '/ai/intent') return { status: 200, body: { ok: true, action: 'run', chapters: 2, summary: '写两章', notes: [], proposalId: 'p-intent-reused' } }
    if (call.method === 'POST' && call.path === '/action') return { status: 200, body: { jobId: 'old-job', reused: true } }
    if (call.method === 'GET' && call.path === '/job') return { status: 200, body: { id: 'old-job', action: 'autopilot', label: '自动连载', status: 'running', book: DIR_A, steps: [], result: null, error: null } }
    if (call.method === 'POST' && call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const rtD = createRuntime(SheetHost, {})
  rtD.render()
  await settle()
  changeValue(findInput(rtD.tree, 'data-nf-input', 'run-intent')[0], '写两章')
  await settle()
  clickButton(findButtonByText(rtD.tree, '让墨阁理解')[0])
  await settle(() => textOf(rtD.tree).includes('写两章'), 1000)
  clickButton(findAction(rtD.tree, 'run-sheet-start')[0])
  await settle(() => textOf(rtD.tree).includes('本次设置没有提交'), 1200)
  const resolvedD = callsD.filter(call => call.path === '/proposal/resolve')
  check(
    'RunSheet · /action reused：不 adopt、不关闭，明确提示本次设置未提交',
    debug.store.runSheet === true &&
      resolvedD.length === 0 &&
      textOf(rtD.tree).includes('本次设置没有提交') &&
      callsD.some(call => call.path === '/action'),
    JSON.stringify({ open: debug.store.runSheet, resolves: resolvedD.map(call => call.body), text: textOf(rtD.tree).slice(-160) }),
  )
  rtD.unmount()
  debug.stopPolling?.()
  debug.set({ job: null, chain: null, actionPending: false })

  // E. 直接验证 runAction 的结构化返回值。
  resetStore({ route: { name: 'book', book: DIR_A }, book: DIR_A, state: makeState(DIR_A), job: null, actionPending: false })
  mockFetch(async call => {
    if (call.method === 'POST' && call.path === '/action') return { status: 200, body: { jobId: 'old-2', reused: true } }
    if (call.method === 'GET' && call.path === '/job') return { status: 200, body: { id: 'old-2', action: 'autopilot', label: '自动连载', status: 'running', book: DIR_A, steps: [], result: null, error: null } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const direct = await debug.runAction('autopilot', { chapters: 1 })
  check('runAction · 返回结构化 {accepted:true,reused:true}，不再用裸 true 表示新任务', direct?.accepted === true && direct?.reused === true, JSON.stringify(direct))
  debug.stopPolling?.()
  debug.set({ job: null, chain: null, actionPending: false })
}

async function testExtraAIAbandonment() {
  // A. 选段已有预览 → 选区清空再点 AI：旧预览必须先 reject。
  const editChapter = { n: 2, title: '章名', text: '旧正文里有一段要润色的文字。', baseVersion: 'bv1', words: 15, status: 'draft', targetWords: 2000, review: null, outline: null }
  resetStore({ route: { name: 'chapter', book: DIR_A, chapter: 2 }, book: DIR_A, state: makeState(DIR_A), dirty: false })
  const calls = mockFetch(async call => {
    if (call.method === 'POST' && call.path === '/ai/assist') return { status: 200, body: { ok: true, text: '润色后的文字', proposalId: 'p-edit-empty' } }
    if (call.method === 'POST' && call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  function ChapterHost() {
    return h(debug.components.ChapterEditor, { chapter: editChapter, book: DIR_A, running: false, error: null })
  }
  const rt = createRuntime(ChapterHost, {})
  rt.render()
  await settle()
  let tree = rt.tree
  findInput(tree, 'data-nf-input', 'chapter-text')[0].props.onChange({ target: { value: editChapter.text, selectionStart: 0, selectionEnd: 6 } })
  await settle()
  clickButton(findAction(rt.tree, 'chapter-ai-polish')[0])
  await settle(() => Boolean(findAction(rt.tree, 'chapter-ai-apply')[0]))
  // 折叠选区后再点一次：空选区路径
  findInput(rt.tree, 'data-nf-input', 'chapter-text')[0].props.onSelect({ target: { selectionStart: 2, selectionEnd: 2 } })
  await settle()
  clickButton(findAction(rt.tree, 'chapter-ai-polish')[0])
  await settle(() => calls.some(call => call.path === '/proposal/resolve'), 1000)
  const resolves = calls.filter(call => call.path === '/proposal/resolve')
  check(
    '选段提案 · 选区清空再点 AI：先 reject 旧预览，不再静默丢弃',
    resolves.length === 1 && resolves[0].body.id === 'p-edit-empty' && resolves[0].body.action === 'reject' && calls.filter(call => call.path === '/ai/assist').length === 1,
    JSON.stringify({ resolves: resolves.map(call => call.body), assistCalls: calls.filter(call => call.path === '/ai/assist').length }),
  )
  rt.unmount()
  // B. 选段采用进正文但未保存直接卸载：cleanup 按发起书 reject。
  resetStore({ route: { name: 'chapter', book: DIR_A, chapter: 2 }, book: DIR_A, state: makeState(DIR_A), dirty: false })
  const callsUnmount = mockFetch(async call => {
    if (call.method === 'POST' && call.path === '/ai/assist') return { status: 200, body: { ok: true, text: '采用未保存的改写', proposalId: 'p-edit-unmount' } }
    if (call.method === 'POST' && call.path === '/proposal/resolve') return { status: 200, body: { ok: true } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const rt2 = createRuntime(ChapterHost, {})
  rt2.render()
  await settle()
  findInput(rt2.tree, 'data-nf-input', 'chapter-text')[0].props.onChange({ target: { value: editChapter.text, selectionStart: 0, selectionEnd: 6 } })
  await settle()
  clickButton(findAction(rt2.tree, 'chapter-ai-polish')[0])
  await settle(() => Boolean(findAction(rt2.tree, 'chapter-ai-apply')[0]))
  clickButton(findAction(rt2.tree, 'chapter-ai-apply')[0])
  await settle(() => debug.store.dirty === true)
  rt2.unmount()
  await settle(() => callsUnmount.some(call => call.path === '/proposal/resolve'), 1000)
  check(
    '选段提案 · 采用进正文未保存就卸载：cleanup reject 对应提案',
    callsUnmount.some(call => call.path === '/proposal/resolve' && call.body.id === 'p-edit-unmount' && call.body.action === 'reject'),
    JSON.stringify(callsUnmount.filter(call => call.path === '/proposal/resolve').map(call => call.body)),
  )
}

async function testProjectPanelsPartialError() {
  function SettingsHost() {
    return h(debug.components.SettingsView, { s: debug.store })
  }
  resetStore({ route: { name: 'settings', book: DIR_A }, book: DIR_A, books: [{ dir: DIR_A, title: '甲书' }], state: makeState(DIR_A), models: MODELS, references: null, proposals: null, seriesStatus: null, projectErrors: {} })
  let failSeries = true
  let failProposals = false
  const refsBody = { references: [{ id: 'ref-keep', title: '保留的素材', uses: ['world'], snapshot: 'snap1234' }] }
  const proposalsBody = { proposals: [{ id: 'p-keep', kind: 'character_act', title: '保住这条提案', source: 'character-act', payload: { result: { intent: '别把我清空' } } }] }
  mockFetch(async call => {
    if (call.path === '/references') return { status: 200, body: refsBody }
    if (call.path === '/proposals') return failProposals ? { status: 500, body: { error: '提案索引临时读不到' } } : { status: 200, body: proposalsBody }
    if (call.path === '/series') return failSeries ? { status: 500, body: { error: '系列文件坏了' } } : { status: 200, body: { series: null } }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  await debug.loadProjectPanels(DIR_A)
  check(
    '项目层加载 · 单个接口失败不清空其它数据，并记录面板级错误',
    debug.store.references?.references?.[0]?.id === 'ref-keep' &&
      debug.store.proposals?.[0]?.id === 'p-keep' &&
      /系列文件坏了/u.test(String(debug.store.projectErrors?.series ?? '')) &&
      !debug.store.projectErrors?.proposals &&
      !debug.store.projectErrors?.references,
    JSON.stringify({ refs: debug.store.references?.references?.length, proposals: debug.store.proposals?.length, errors: debug.store.projectErrors }),
  )
  const rt = createRuntime(SettingsHost, {})
  rt.render()
  await settle(() => textOf(rt.tree).includes('保住这条提案'), 1200)
  rt.render()
  const text1 = textOf(rt.tree)
  check(
    '项目层面板 · 提案/素材仍显示，系列读取错误在对应面板可读',
    text1.includes('保住这条提案') && text1.includes('保留的素材') && text1.includes('系列信息读取失败') && text1.includes('系列文件坏了') && !text1.includes('现在没有待处理的提案。'),
    text1.slice(Math.max(0, text1.indexOf('提案收件箱')), text1.indexOf('提案收件箱') + 260),
  )
  // 再刷新时 /proposals 失败：不得清空已成功读到的提案，并显示提案读取失败。
  failProposals = true
  await debug.loadProjectPanels(DIR_A)
  rt.render()
  const text2 = textOf(rt.tree)
  check(
    '项目层面板 · 后续 /proposals 失败保留上次提案并显示错误',
    debug.store.proposals?.[0]?.id === 'p-keep' &&
      /提案索引临时读不到/u.test(String(debug.store.projectErrors?.proposals ?? '')) &&
      text2.includes('保住这条提案') &&
      text2.includes('提案读取失败') &&
      text2.includes('提案索引临时读不到'),
    JSON.stringify({ proposals: debug.store.proposals?.map(item => item.id), errors: debug.store.projectErrors }),
  )
  failSeries = false
  failProposals = false
  await debug.loadProjectPanels(DIR_A)
  check(
    '项目层加载 · 成功刷新后清掉对应面板错误',
    !debug.store.projectErrors?.series && !debug.store.projectErrors?.proposals && !debug.store.projectErrors?.references && debug.store.proposals?.[0]?.id === 'p-keep',
    JSON.stringify(debug.store.projectErrors),
  )
  rt.unmount()
}

async function testRunDockFeedback() {
  function DockHost() {
    return h(debug.components.RunDock, { s: debug.store })
  }
  function DrawerHost() {
    return h(debug.components.RunDrawer, { s: debug.store })
  }
  const state = makeState(DIR_A, { pending: [] })
  resetStore({
    route: { name: 'chapters', book: DIR_A }, book: DIR_A, state, runOpen: false, runNoticeDismissed: '',
    run: { id: 'run-bad-1', book: DIR_A, source: 'tool', label: '续写两章', status: 'error', error: '模型额度用完了', startedAt: 1000, finishedAt: 4000 },
  })
  const rt = createRuntime(DockHost, {})
  rt.render()
  const dockText = textOf(rt.tree)
  const terminal = findAll(rt.tree, node => node.props?.['data-nf-action'] === 'run-dock-terminal')[0]
  check(
    '终态运行条 · 出错后留在此页，显示原因与状态语义，非概览页有直接回概览入口',
    dockText.includes('上次运行出错了') && dockText.includes('模型额度用完了') && terminal?.props.role === 'status' && terminal?.props['aria-live'] === 'polite' && terminal?.props['data-nf-status'] === 'error' && findAction(rt.tree, 'run-terminal-overview').length === 1 && textOf(findAction(rt.tree, 'run-terminal-overview')[0]).trim() === '回概览',
    dockText.slice(0, 220),
  )
  clickButton(findAction(rt.tree, 'run-terminal-dismiss')[0])
  rt.render()
  check(
    '终态运行条 · 点「知道了」只收起这一条，不误伤下一次运行',
    debug.store.runNoticeDismissed === 'run-bad-1' && findAction(rt.tree, 'run-dock-terminal').length === 0,
    JSON.stringify({ dismissed: debug.store.runNoticeDismissed, count: findAction(rt.tree, 'run-dock-terminal').length }),
  )
  debug.set({ run: { id: 'run-blocked-2', book: DIR_A, source: 'tool', label: '规划下一批', status: 'blocked', startedAt: 5000, finishedAt: 6000, current: { phase: 'plan', chapter: 1 } } })
  rt.render()
  const blockedText = textOf(rt.tree)
  clickButton(findAction(rt.tree, 'run-terminal-open')[0])
  const drawer = createRuntime(DrawerHost, {})
  drawer.render()
  const drawerText = textOf(drawer.tree)
  check(
    '终态运行条 · 新失败 id 会重新出现；被拦状态可在当前页打开详情并看到下一步',
    blockedText.includes('运行被拦住了') && blockedText.includes('有一步没通过校验') && debug.store.runOpen === true && drawerText.includes('下一步：按提示修改后回概览再点下一步') && drawerText.includes('已经写好的部分都保留'),
    `${blockedText.slice(0, 180)} / ${drawerText.slice(drawerText.indexOf('下一步：'), drawerText.indexOf('下一步：') + 120)}`,
  )
  clickButton(findAction(drawer.tree, 'run-drawer-overview')[0])
  await settle(() => debug.store.route?.name === 'book', 1000)
  check(
    '终态运行抽屉 · 「回概览再继续」关闭抽屉并直接回到当前书的概览',
    debug.store.runOpen === false && debug.store.route?.name === 'book' && debug.store.route?.book === DIR_A,
    JSON.stringify({ runOpen: debug.store.runOpen, route: debug.store.route }),
  )
  drawer.unmount()
  rt.unmount()

  // 终止后的运行页：不再说「查看进度」，应说「查看详情 / 时间线」。
  resetStore({
    route: { name: 'runs', book: DIR_A }, book: DIR_A, state, runOpen: false, runNoticeDismissed: '',
    run: { id: 'run-stop-3', book: DIR_A, source: 'panel', label: '续写两章', status: 'cancelled', startedAt: 7000, finishedAt: 8000 },
    runs: [{ id: 'run-stop-3', book: DIR_A, source: 'panel', label: '续写两章', status: 'cancelled', startedAt: 7000, finishedAt: 8000 }],
  })
  const runsView = createRuntime(() => h(debug.components.RunsView, { s: debug.store }), {})
  runsView.render()
  const runsText = textOf(runsView.tree)
  check(
    '运行页终态 · 已结束的运行提供「查看详情 / 时间线」而非「查看进度」',
    runsText.includes('查看详情 / 时间线') && !runsText.includes('查看进度 / 时间线'),
    runsText.slice(runsText.indexOf('查看详情'), runsText.indexOf('查看详情') + 40),
  )
  runsView.unmount()

  // 停下前必须先确认；取消不丢已写内容，确认后才发 /run/cancel。
  resetStore({
    route: { name: 'book', book: DIR_A }, book: DIR_A, state, runOpen: false, runNoticeDismissed: '',
    run: { id: 'run-live-1', book: DIR_A, source: 'panel', label: '续写两章', status: 'running', startedAt: Date.now() - 5000, current: { phase: 'write', chapter: 1 } },
  })
  const calls = mockFetch(async call => {
    if (call.method === 'POST' && call.path === '/run/cancel') return { status: 200, body: { ok: true } }
    return { status: 200, body: {} }
  })
  const live = createRuntime(DockHost, {})
  live.render()
  clickButton(findAction(live.tree, 'run-stop')[0])
  const confirm = debug.store.confirm
  check(
    '停止防误触 · 第一次点「停下」只弹确认，默认安全选项是继续运行，不发取消请求',
    calls.length === 0 && confirm?.title === '先停下这次运行？' && confirm?.ok === '停下' && confirm?.cancel === '继续运行' && confirm?.danger === true && confirm.message.includes('已经写好的部分') && confirm.message.includes('当前正在调用的这一步不会保存'),
    JSON.stringify({ calls, confirm }),
  )
  const onOk = confirm.onOk
  debug.set({ confirm: null })
  onOk()
  await settle(() => calls.some(call => call.path === '/run/cancel'), 1000)
  const cancelCall = calls.find(call => call.path === '/run/cancel')
  check(
    '停止防误触 · 确认后才发 /run/cancel，并立即显示正在停下',
    cancelCall?.method === 'POST' && cancelCall.body?.id === 'run-live-1' && cancelCall.body?.book === DIR_A && debug.store.run?.cancelling === true && debug.store.confirm === null,
    JSON.stringify({ cancelCall, run: debug.store.run, confirm: debug.store.confirm }),
  )
  live.unmount()
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })
}

async function testReviseLengthFeedback() {
  const job = {
    id: 'revise-len-1', action: 'revise', status: 'done', book: DIR_A,
    result: { ok: true, chapter: 2, version: 'v4', review: 'warn', sizing: '1671 → 1719 字', words: 1719, targetWords: 1200, idealMax: 1380, overTargetAfter: true, overBy: 339 },
  }
  const rt = createRuntime(() => h(debug.components.JobDone, { job }), {})
  rt.render()
  const text = textOf(rt.tree)
  check(
    '返修完成摘要 · 显示前后字数/仍超上限，并提供再精简一次与去章节页入口',
    text.includes('1671 → 1719 字') && text.includes('仍超目标上限 1380 字') && text.includes('超出 339 字') && text.includes('可再精简') && text.includes('重审通过') && text.includes('让墨阁再精简一次') && findAction(rt.tree, 'revise-trim-again').length === 1 && String(findAction(rt.tree, 'revise-trim-again')[0].props.title).includes('会消耗模型调用'),
    text.slice(0, 260),
  )
  clickButton(findAction(rt.tree, 'revise-over-open-chapter')[0])
  await settle(() => debug.store.route?.name === 'chapter', 1000)
  check(
    '返修超限完成摘要 · 「去章节页再精简」直达该章编辑页，不自动改稿',
    debug.store.route?.name === 'chapter' && debug.store.route?.book === DIR_A && debug.store.route?.chapter === 2,
    JSON.stringify(debug.store.route),
  )
  rt.unmount()
  const fitJob = { ...job, id: 'revise-len-2', result: { ...job.result, sizing: '1671 → 1600 字', words: 1600, overTargetAfter: false, overBy: 0 } }
  const rt2 = createRuntime(() => h(debug.components.JobDone, { job: fitJob }), {})
  rt2.render()
  const text2 = textOf(rt2.tree)
  check('返修完成摘要 · 回到目标上限内不显示超限提醒与去精简/再精简入口', text2.includes('1671 → 1600 字') && !text2.includes('仍超目标上限') && !text2.includes('可再精简') && findAction(rt2.tree, 'revise-over-open-chapter').length === 0 && findAction(rt2.tree, 'revise-trim-again').length === 0, text2.slice(0, 220))
  rt2.unmount()
}

async function testLiveOutput() {
  const { LiveOutput, RunDrawer } = debug.components
  check('流式组件暴露给调试钩子', typeof LiveOutput === 'function' && typeof RunDrawer === 'function')
  if (typeof LiveOutput !== 'function' || typeof RunDrawer !== 'function') return
  const live = { attemptId: 'a1', label: 'write-ch003', kind: 'draft', chapter: 3, retry: false, text: '风从门缝里灌进来。', chars: 10, state: 'streaming' }
  const rt = createRuntime(() => h(LiveOutput, { live, variant: 'chapter' }), {})
  rt.render()
  let txt = textOf(rt.tree)
  check('实时正文面板：显示章号、阶段、正文与不存档提示', txt.includes('正在写第 3 章 · 初稿') && txt.includes('风从门缝里灌进来。') && txt.includes('过程稿') && txt.includes('不存档'), txt.slice(0, 180))
  const follow = findAction(rt.tree, 'live-follow')[0]
  check('实时正文面板：默认跟随最新', Boolean(follow) && follow.props['aria-pressed'] === 'true')
  if (follow) clickButton(follow)
  await settle(() => textOf(rt.tree).includes('跟随最新'))
  check('实时正文面板：点击后切换为手动', textOf(rt.tree).includes('跟随最新'))
  rt.unmount()
  const rt2 = createRuntime(() => h(LiveOutput, { live: { ...live, attemptId: 'a2', label: 'write-ch003/retry', retry: true, text: '', chars: 0 } }), {})
  rt2.render()
  const t2 = textOf(rt2.tree)
  check('实时正文面板：重试标识与等待首段文本', t2.includes('重试') && t2.includes('等待模型输出第一段正文'), t2.slice(0, 160))
  rt2.unmount()
  const rt3 = createRuntime(() => h(LiveOutput, { live: { ...live, label: 'review-ch003', kind: 'text', chapter: null, text: '审校输出样例' } }), {})
  rt3.render()
  const t3 = textOf(rt3.tree)
  check('实时正文面板：非正文调用显示通用实时输出', t3.includes('审校模型 · 实时输出') && t3.includes('审校输出样例'), t3.slice(0, 150))
  rt3.unmount()
  const drawerRun = { id: 'live-run', status: 'running', source: 'tool', label: '自动连载', startedAt: Date.now(), updatedAt: Date.now(), current: { phase: 'write', chapter: 3, llm: { label: 'write-ch003', model: 'm', chars: 10, startedAt: Date.now() } }, live, seq: 1 }
  const rt4 = createRuntime(() => h(RunDrawer, { s: { runOpen: true, run: drawerRun, runEvents: [], runs: [], route: { name: 'chapter', chapter: 3 }, state: {} } }), {})
  rt4.render()
  const t4 = textOf(rt4.tree)
  check('运行抽屉：写章时显示实时正文', t4.includes('正在写第 3 章 · 初稿') && t4.includes('风从门缝里灌进来。'), t4.slice(0, 220))
  rt4.unmount()
}

async function testLengthConfigUi() {
  /* ---- 新建表单：推荐/自定义尺度 + 阈值预设 → /create 载荷 ---- */
  resetStore({ open: true, route: { name: 'shelf' }, books: [], state: null, models: MODELS })
  let created = false
  const calls = mockFetch(async call => {
    const common = commonGet(call)
    if (common) return common
    if (call.method === 'POST' && call.path === '/create') return { status: 200, body: { ok: true, book: { dir: DIR_A, title: '新书' } } }
    return { status: 200, body: {} }
  })
  const rt = createRuntime(() => h(debug.components.CreateForm, { onCancel() {}, onDone() { created = true } }), {})
  rt.render()
  const val = name => findInput(rt.tree, 'data-nf-input', `create-${name}`)[0]?.props?.value
  check('新建表单：默认显示推荐档 60 章 × 2500 字 = 15 万字，字数门 0.85/1.15/1.35', String(val('targetChapters')) === '60' && String(val('chapterWords')) === '2500' && String(val('targetWords')) === '150000' && String(val('minWordsRatio')) === '0.85' && String(val('aimMaxRatio')) === '1.15' && String(val('maxWordsRatio')) === '1.35', JSON.stringify({ ch: val('targetChapters'), w: val('chapterWords'), t: val('targetWords'), gate: [val('minWordsRatio'), val('aimMaxRatio'), val('maxWordsRatio')] }))
  clickButton(findAll(rt.tree, node => node.props?.['data-nf-choice'] === 'size:short')[0])
  await settle(() => String(val('targetChapters')) === '12')
  check('新建表单：点短篇预设会联动章数/每章字数/总字数', String(val('targetChapters')) === '12' && String(val('chapterWords')) === '2500' && String(val('targetWords')) === '30000', JSON.stringify({ ch: val('targetChapters'), w: val('chapterWords'), t: val('targetWords') }))
  changeValue(findInput(rt.tree, 'data-nf-input', 'create-targetChapters')[0], '10')
  await settle(() => String(val('targetChapters')) === '10')
  changeValue(findInput(rt.tree, 'data-nf-input', 'create-chapterWords')[0], '1800')
  await settle(() => String(val('chapterWords')) === '1800')
  check('新建表单：手改尺度切换为自定义并提示目标总字数不一致', String(val('targetChapters')) === '10' && String(val('chapterWords')) === '1800' && String(val('targetWords')) === '30000' && textOf(rt.tree).includes('不一致') && findAction(rt.tree, 'create-align-total').length === 1, textOf(rt.tree).slice(0, 200))
  clickButton(findAction(rt.tree, 'create-align-total')[0])
  await settle(() => String(val('targetWords')) === '18000')
  check('新建表单：对齐总字数 = 10 × 1800 = 18000，提示消失', String(val('targetWords')) === '18000' && !textOf(rt.tree).includes('不一致'), String(val('targetWords')))
  clickButton(findAction(rt.tree, 'create-gate-preset-strict')[0])
  await settle(() => String(val('minWordsRatio')) === '0.9')
  check('新建表单：点严格阈值预设回填 0.90/1.10/1.20', String(val('minWordsRatio')) === '0.9' && String(val('aimMaxRatio')) === '1.1' && String(val('maxWordsRatio')) === '1.2')
  changeValue(findInput(rt.tree, 'data-nf-input', 'create-aimMaxRatio')[0], '1.12')
  await settle(() => String(val('aimMaxRatio')) === '1.12')
  changeValue(findInput(rt.tree, 'data-nf-input', 'seed')[0], '一个自定义篇幅的测试故事。')
  await settle(() => findAction(rt.tree, 'create-submit')[0]?.props?.disabled === false)
  changeValue(findInput(rt.tree, 'data-nf-input', 'create-targetWords')[0], '')
  await settle(() => String(val('targetWords')) === '')
  clickButton(findAction(rt.tree, 'create-submit')[0])
  await settle(() => /目标总字数/u.test(String(debug.store.error ?? '')))
  check('新建表单：清空目标总字数会在本地拦住并说明原因，不发 /create', /目标总字数要大于 0/u.test(String(debug.store.error ?? '')) && !calls.some(call => call.path === '/create'), String(debug.store.error ?? ''))
  changeValue(findInput(rt.tree, 'data-nf-input', 'create-targetWords')[0], '18000')
  await settle(() => String(val('targetWords')) === '18000')
  await settle(() => findAction(rt.tree, 'create-submit')[0]?.props?.disabled === false)
  clickButton(findAction(rt.tree, 'create-submit')[0])
  await settle(() => calls.some(call => call.path === '/create'))
  const body = calls.find(call => call.path === '/create')?.body
  check(
    '新建表单提交：自定义章数/字数/三阈值与 custom 预设一起进 /create',
    body?.targetChapters === 10 && body?.chapterWords === 1800 && body?.targetWords === 18000 && body?.lengthPreset === 'custom' && String(body?.minWordsRatio) === '0.9' && String(body?.aimMaxRatio) === '1.12' && String(body?.maxWordsRatio) === '1.2' && created && !debug.store.error,
    JSON.stringify(body),
  )
  rt.unmount()

  /* ---- 设置页：字数门预设按钮 → /book 载荷 → 回读一致 ---- */
  const policy = { minRatio: 0.85, minGate: true, aimRatio: 1.15, hardRatio: 1.35, warnRatio: 1.15, triggerRatio: 1.35, source: 'preset', presetId: 'standard' }
  const tuningSettings = { ...makeState(DIR_A).tuningSettings, minWordsRatio: 0.85, aimMaxRatio: 1.15, maxWordsRatio: 1.35, lengthPreset: 'standard' }
  let serverState = makeState(DIR_A, { lengthPolicy: policy, tuningSettings })
  resetStore({ open: true, route: { name: 'settings', book: DIR_A }, book: DIR_A, books: [{ dir: DIR_A, title: '甲书' }], state: serverState, models: MODELS, proposals: [], references: null, seriesStatus: null })
  const setCalls = mockFetch(async call => {
    if (call.method === 'POST' && call.path === '/book') {
      const t = call.body?.tuning ?? {}
      const next = { ...serverState.tuningSettings }
      for (const key of ['minWordsRatio', 'aimMaxRatio', 'maxWordsRatio']) if (t[key] !== undefined) next[key] = Number(t[key])
      serverState = {
        ...serverState,
        tuningSettings: next,
        lengthPolicy: { ...serverState.lengthPolicy, minRatio: Number(next.minWordsRatio), aimRatio: Number(next.aimMaxRatio), hardRatio: Number(next.maxWordsRatio), source: 'preset', presetId: 'strict' },
      }
      return { status: 200, body: { ok: true, book: {} } }
    }
    return commonGet(call, serverState) ?? { status: 200, body: {} }
  })
  function SettingsHost() {
    return h(debug.components.SettingsView, { s: debug.store })
  }
  const rt2 = createRuntime(SettingsHost, {})
  rt2.render()
  await settle()
  let tree = rt2.tree
  clickButton(findAction(tree, 'tuning-gate-preset-strict')[0])
  await settle(() => debug.store.dirty === true)
  tree = rt2.tree
  const settingVal = name => findInput(tree, 'data-nf-input', name)[0]?.props?.value
  check('设置页字数门：预设按钮回填严格 0.9/1.1/1.2 并标脏', String(settingVal('tuning-min-words')) === '0.9' && String(settingVal('tuning-aim-max')) === '1.1' && String(settingVal('tuning-max-words')) === '1.2' && debug.store.dirty === true, JSON.stringify({ min: settingVal('tuning-min-words'), aim: settingVal('tuning-aim-max'), hard: settingVal('tuning-max-words') }))
  const previewBeforeSave = textOf(rt2.tree)
  check(
    '设置页：改动阈值后显示保存前影响预览（旧→新、已定稿不回写、说明生效时机）',
    previewBeforeSave.includes('保存后会影响什么') && previewBeforeSave.includes('字数门：下限 85% / 理想 115% / 硬上限 135% → 下限 90% / 理想 110% / 硬上限 120%') && /已定稿 \d+ 章不回写/u.test(previewBeforeSave) && previewBeforeSave.includes('审校是否过期不因阈值变化重算') && previewBeforeSave.includes('点「保存」后才写盘'),
    previewBeforeSave.slice(Math.max(0, previewBeforeSave.indexOf('保存后会影响什么') - 10), previewBeforeSave.indexOf('保存后会影响什么') + 260),
  )
  clickButton(findAction(tree, 'save-settings')[0])
  await settle(() => /已保存/u.test(String(debug.store.notice ?? '')) || /不一致|失败|错误/u.test(String(debug.store.error ?? '')), 1500)
  const bookPost = setCalls.find(call => call.method === 'POST' && call.path === '/book')
  check(
    '设置页字数门保存：只把三项新值送 /book，回读一致、清 dirty 且预览消失',
    Boolean(bookPost) && String(bookPost.body?.tuning?.minWordsRatio) === '0.9' && String(bookPost.body?.tuning?.aimMaxRatio) === '1.1' && String(bookPost.body?.tuning?.maxWordsRatio) === '1.2' && !debug.store.error && debug.store.dirty === false && serverState.lengthPolicy.presetId === 'strict' && !textOf(rt2.tree).includes('保存后会影响什么'),
    JSON.stringify({ tuning: bookPost?.body?.tuning, error: debug.store.error, notice: debug.store.notice, dirty: debug.store.dirty, previewAfter: textOf(rt2.tree).includes('保存后会影响什么') }),
  )
  rt2.unmount()

  /* ---- 影响预览（纯函数）：显式章数 / 只改字数自动重算 / 新章数少于已定稿 / 非法输入不误导 ---- */
  const previewPolicy = { minRatio: 0.85, minGate: true, aimRatio: 1.15, hardRatio: 1.35, warnRatio: 1.15, triggerRatio: 1.35, source: 'preset', presetId: 'standard' }
  const previewTuning = { ...makeState(DIR_A).tuningSettings, minWordsRatio: 0.85, aimMaxRatio: 1.15, maxWordsRatio: 1.35, lengthPreset: 'standard' }
  const previewState = makeState(DIR_A, { totalChapters: 10, finalized: 2, planned: 3, targetWords: 20000, chapterWords: 2000, lengthPolicy: previewPolicy, tuningSettings: previewTuning })
  const baseForm = debug.helpers.readForm(previewState)
  const explicitPreview = debug.helpers.settingsImpactPreview(previewState, { ...baseForm, targetChapters: '20' })
  check(
    '影响预览 · 显式改章数：明示 10→20、已定稿 2 章保留、已有章纲未写 3 章可能要复核',
    explicitPreview.length === 1 && explicitPreview[0].id === 'scale' && explicitPreview[0].title.includes('全书章数 10 → 20') && explicitPreview[0].detail.includes('已定稿 2 章保留不回写') && explicitPreview[0].detail.includes('已有章纲、尚未写正文的 3 章'), JSON.stringify(explicitPreview),
  )
  const autoPreview = debug.helpers.settingsImpactPreview(previewState, { ...baseForm, targetWords: '99000' })
  check(
    '影响预览 · 只改总字数：预告会按新字数自动重算章数 10 → 50',
    autoPreview.length === 1 && autoPreview[0].title.includes('目标总字数 20000 → 99000') && autoPreview[0].title.includes('目标章数按新字数自动重算 10 → 50'), JSON.stringify(autoPreview),
  )
  const fewerPreview = debug.helpers.settingsImpactPreview(previewState, { ...baseForm, targetChapters: '1' })
  check('影响预览 · 新章数少于已定稿：明确已定稿 2 章不会删除', fewerPreview[0]?.detail.includes('新章数少于已定稿 2 章，已定稿不会删除'), fewerPreview[0]?.detail)
  const unchangedPreview = debug.helpers.settingsImpactPreview(previewState, baseForm)
  const invalidPreview = debug.helpers.settingsImpactPreview(previewState, { ...baseForm, minWordsRatio: '0.9', aimMaxRatio: '1.1', maxWordsRatio: '1.1' })
  const invalidScalePreview = debug.helpers.settingsImpactPreview(previewState, { ...baseForm, targetChapters: '2001' })
  check('影响预览 · 未改动、非法阈值或越界规模不产生误导提示', unchangedPreview.length === 0 && invalidPreview.length === 0 && invalidScalePreview.length === 0, JSON.stringify({ unchangedPreview, invalidPreview, invalidScalePreview }))
}

async function testShelfManagementUi() {
  /* ---- A. 卡片结构 · 菜单删除 · 回收站恢复 / 彻底删除 ---- */
  const makeShelfBook = patch => ({
    dir: DIR_A,
    title: '甲书',
    titlePending: false,
    genre: '悬疑',
    style: '冷峻',
    stage: 'serial',
    stageLabel: '连载',
    words: 20000,
    targetWords: 30000,
    finalized: 2,
    totalChapters: 10,
    chapters: 10,
    pending: 0,
    archived: false,
    running: false,
    ...patch,
  })
  let shelfBooks = [makeShelfBook()]
  let trashItems = []
  const originalBook = makeShelfBook()
  const trashId = 'tb1'
  const deletedAt = new Date(2026, 11, 28, 21, 5).getTime()
  const calls = mockFetch(async call => {
    if (call.method === 'GET' && call.path === '/books') {
      return { status: 200, body: { books: shelfBooks, archived: shelfBooks.filter(book => book.archived).length, trashCount: trashItems.length } }
    }
    if (call.method === 'GET' && call.path === '/book/trash') {
      return { status: 200, body: { items: trashItems, count: trashItems.filter(item => item.exists).length } }
    }
    if (call.method === 'POST' && call.path === '/book/delete') {
      const target = shelfBooks.find(book => book.dir === call.body?.book)
      if (!target) return { status: 400, body: { error: '这本书不在书架里。' } }
      if (call.body?.confirmTitle !== target.title) return { status: 400, body: { error: '书名不匹配，删除已取消。请刷新书架后再试。' } }
      if (target.running) return { status: 409, body: { error: '这本书还有任务在运行，先停下或等它结束后再删除。' } }
      shelfBooks = shelfBooks.filter(book => book !== target)
      trashItems = [{ id: trashId, title: target.title, originalDir: target.dir, deletedAt, exists: true }]
      return { status: 200, body: { ok: true, entry: trashItems[0], book: null } }
    }
    if (call.method === 'POST' && call.path === '/book/trash/restore') {
      const item = trashItems.find(entry => entry.id === call.body?.id)
      if (!item) return { status: 400, body: { error: '这条回收站记录已经不在了。' } }
      if (shelfBooks.some(book => book.dir === item.originalDir)) return { status: 400, body: { error: '原目录已有内容，不能覆盖。' } }
      shelfBooks = [...shelfBooks, { ...originalBook }]
      trashItems = trashItems.filter(entry => entry !== item)
      return { status: 200, body: { ok: true, entry: item, book: shelfBooks[shelfBooks.length - 1] } }
    }
    if (call.method === 'POST' && call.path === '/book/trash/purge') {
      const item = trashItems.find(entry => entry.id === call.body?.id)
      if (!item) return { status: 400, body: { error: '这条回收站记录已经不在了。' } }
      if (call.body?.confirmTitle !== item.title) return { status: 400, body: { error: '书名不匹配，彻底删除已取消。' } }
      trashItems = trashItems.filter(entry => entry !== item)
      return { status: 200, body: { ok: true, entry: item } }
    }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const shelfPatch = () => ({
    open: true,
    route: { name: 'shelf' },
    book: null,
    books: [...shelfBooks],
    archivedCount: 0,
    trashCount: trashItems.length,
    state: null,
    models: MODELS,
    menuFor: null,
    renaming: null,
    confirm: null,
    error: null,
    notice: null,
  })
  const ShelfHost = () => h(debug.components.Shelf, { s: debug.store })
  resetStore(shelfPatch())
  const rt = createRuntime(ShelfHost, {})
  rt.render()
  await settle()
  const card = () => findAll(rt.tree, node => node.type === 'article' && node.props?.['data-nf-book'] === DIR_A)[0]
  const initialCard = card()
  const main = findAll(initialCard, node => node.type === 'button' && node.props?.className === 'nf-card-main')[0]
  const more = findAll(initialCard, node => node.props?.['data-nf-more'] === DIR_A)[0]
  check(
    '书架卡片：article 容器 + 主按钮与「⋯」兄弟按钮，不再嵌套 role=button / 冒泡键盘事件',
    Boolean(initialCard && main && more) &&
      initialCard.props.role === undefined &&
      typeof initialCard.props.onClick === 'undefined' &&
      typeof initialCard.props.onKeyDown === 'undefined' &&
      main.props.role === undefined &&
      main.props['aria-label'] === '打开《甲书》' &&
      findAll(main, node => node === more).length === 0 &&
      findAll(main, node => node.type === 'div').length === 0 &&
      findAll(initialCard, node => node.props?.['data-nf-more'] === DIR_A).length === 1 &&
      findAll(initialCard, node => node.props?.className === 'nf-card-name').length === 1 &&
      more.props['aria-haspopup'] === 'menu' &&
      more.props['aria-expanded'] === 'false',
    JSON.stringify({ cardRole: initialCard?.props?.role, mainLabel: main?.props?.['aria-label'], more: Boolean(more) }),
  )
  const titleRule = source.match(/\.nf-card-title\{[^}]*\}/u)?.[0] ?? ''
  const flagRule = source.match(/\.nf-card-flag\{[^}]*\}/u)?.[0] ?? ''
  const moreRule = source.match(/\.nf-card-more\{[^}]*\}/u)?.[0] ?? ''
  const menuRule = source.match(/\.nf-menu\{[^}]*\}/u)?.[0] ?? ''
  const shelfRule = source.match(/\.nf-shelf\{[^}]*\}/u)?.[0] ?? ''
  const headRule = source.match(/\.nf-shelf-head\{[^}]*\}/u)?.[0] ?? ''
  check(
    '书架样式：标题为「⋯」留位、归档徽标在流内、菜单抬升层级、窄屏可收缩换行',
    titleRule.includes('display:flex') &&
      titleRule.includes('padding-right:30px') &&
      flagRule.includes('display:inline-flex') &&
      !flagRule.includes('position:absolute') &&
      moreRule.includes('position:absolute') &&
      moreRule.includes('right:10px') &&
      menuRule.includes('z-index:32') &&
      source.includes('.nf-card.menu-open{z-index:30;}') &&
      source.includes('.nf-card{display:block;position:relative;') &&
      source.includes('.nf-card-main:focus-visible{outline:2px solid var(--nf-ink);outline-offset:3px;}') &&
      /\.nf-menu-item:disabled\{[^}]*cursor:not-allowed/u.test(source) &&
      shelfRule.includes('minmax(min(100%,272px),1fr)') &&
      headRule.includes('flex-wrap:wrap'),
    JSON.stringify({ titleRule, flagRule: flagRule.slice(0, 100), moreRule: moreRule.slice(0, 120), menuRule: menuRule.slice(0, 140), shelfRule }),
  )

  clickButton(more)
  rt.render()
  const openCard = card()
  check(
    '书架菜单：「⋯」只开菜单不打开书，打开菜单的卡片提升层级',
    debug.store.menuFor === DIR_A &&
      debug.store.route.name === 'shelf' &&
      String(openCard?.props?.className).includes('menu-open') &&
      findAll(openCard, node => node.props?.role === 'menu').length === 1 &&
      findAll(openCard, node => node.props?.['data-nf-more'] === DIR_A)[0]?.props?.['aria-expanded'] === 'true',
    JSON.stringify({ menuFor: debug.store.menuFor, route: debug.store.route, cls: openCard?.props?.className }),
  )
  const trashItem = findAction(rt.tree, 'trash-book')[0]
  check(
    '书架菜单：有「删除（移入回收站）…」入口且标为危险项',
    Boolean(trashItem) &&
      textOf(trashItem).includes('删除（移入回收站）') &&
      trashItem.props.role === 'menuitem' &&
      !trashItem.props.disabled &&
      String(trashItem.props.className).includes('danger'),
    JSON.stringify({ text: textOf(trashItem), className: trashItem?.props?.className, disabled: trashItem?.props?.disabled }),
  )
  clickButton(trashItem)
  rt.render()
  await settle(() => Boolean(debug.store.confirm))
  const confirmDelete = debug.store.confirm
  check(
    '书架删除：先弹确认框说明可恢复、标危险；菜单收起且此时不发删除请求',
    confirmDelete?.title === '删除这本书？' &&
      confirmDelete?.danger === true &&
      confirmDelete?.ok === '移入回收站' &&
      String(confirmDelete?.message).includes('回收站') &&
      String(confirmDelete?.message).includes('恢复') &&
      !calls.some(call => call.path === '/book/delete') &&
      debug.store.menuFor === null &&
      debug.store.route.name === 'shelf',
    JSON.stringify({ confirm: confirmDelete, menuFor: debug.store.menuFor }),
  )
  confirmDelete?.onOk()
  await settle(() => shelfBooks.length === 0 && debug.store.books?.length === 0 && /已移入回收站/u.test(String(debug.store.notice ?? '')) && debug.store.trashCount === 1)
  debug.store.confirm = null
  rt.render()
  const deleteCall = calls.filter(call => call.method === 'POST' && call.path === '/book/delete').at(-1)
  check(
    '书架删除：确认后带书名 POST /book/delete，卡片消失、角标与提示同步',
    deleteCall?.body?.book === DIR_A &&
      deleteCall?.body?.confirmTitle === '甲书' &&
      debug.store.books.length === 0 &&
      debug.store.trashCount === 1 &&
      /《甲书》已移入回收站/u.test(String(debug.store.notice ?? '')) &&
      !debug.store.error &&
      textOf(findAction(rt.tree, 'open-trash')[0]).includes('回收站（1）') &&
      !card(),
    JSON.stringify({ deleteCall: deleteCall?.body, books: debug.store.books?.length, trashCount: debug.store.trashCount, notice: debug.store.notice, error: debug.store.error }),
  )

  clickButton(findAction(rt.tree, 'open-trash')[0])
  await settle(() => calls.some(call => call.path === '/book/trash') && textOf(rt.tree).includes('书架回收站') && textOf(rt.tree).includes('甲书'), 2500)
  const dialog = findAll(rt.tree, node => node.props?.role === 'dialog' && node.props?.['aria-labelledby'] === 'nf-trash-title')[0]
  const dialogText = textOf(dialog)
  check(
    '回收站：抽屉列出书名、原目录与删除时间，并提供恢复/彻底删除两个明确动作',
    Boolean(dialog) &&
      dialogText.includes('书架回收站') &&
      dialogText.includes('甲书') &&
      dialogText.includes(DIR_A) &&
      dialogText.includes('删除于 2026-12-28 21:05') &&
      dialogText.includes('可以恢复到原路径') &&
      findAction(rt.tree, `trash-restore:${trashId}`).length === 1 &&
      findAction(rt.tree, `trash-purge:${trashId}`).length === 1 &&
      !dialogText.includes('回收站是空的'),
    JSON.stringify({ dialogText: dialogText.slice(0, 300), actions: findAll(rt.tree, node => String(node.props?.['data-nf-action'] ?? '').startsWith('trash-')).map(node => node.props['data-nf-action']) }),
  )
  clickButton(findAction(rt.tree, `trash-restore:${trashId}`)[0])
  await settle(() => shelfBooks.length === 1 && trashItems.length === 0 && debug.store.books?.length === 1 && /已恢复/u.test(String(debug.store.notice ?? '')) && debug.store.trashCount === 0 && !textOf(rt.tree).includes('正在读取回收站'), 2500)
  rt.render()
  const restoreCall = calls.filter(call => call.method === 'POST' && call.path === '/book/trash/restore').at(-1)
  check(
    '回收站恢复：POST /book/trash/restore 后回到书架，角标清零、抽屉显示空态',
    restoreCall?.body?.id === trashId &&
      Boolean(card()) &&
      /已恢复《甲书》/u.test(String(debug.store.notice ?? '')) &&
      debug.store.trashCount === 0 &&
      debug.store.books.some(book => book.dir === DIR_A) &&
      textOf(findAction(rt.tree, 'open-trash')[0]) === '回收站' &&
      textOf(rt.tree).includes('回收站是空的') &&
      !debug.store.error,
    JSON.stringify({ restoreCall: restoreCall?.body, books: debug.store.books?.map(book => book.dir), trashCount: debug.store.trashCount, notice: debug.store.notice, empty: textOf(rt.tree).includes('回收站是空的') }),
  )

  clickButton(findButtonByText(rt.tree, '关闭')[0])
  await settle(() => !textOf(rt.tree).includes('书架回收站'))
  clickButton(findAll(rt.tree, node => node.props?.['data-nf-more'] === DIR_A)[0])
  rt.render()
  clickButton(findAction(rt.tree, 'trash-book')[0])
  rt.render()
  await settle(() => Boolean(debug.store.confirm))
  debug.store.confirm?.onOk()
  await settle(() => calls.filter(call => call.method === 'POST' && call.path === '/book/delete').length === 2 && shelfBooks.length === 0 && debug.store.books?.length === 0 && debug.store.trashCount === 1 && /已移入回收站/u.test(String(debug.store.notice ?? '')), 2500)
  debug.store.confirm = null
  rt.render()
  clickButton(findAction(rt.tree, 'open-trash')[0])
  await settle(() => Boolean(findAction(rt.tree, `trash-purge:${trashId}`)[0]), 2500)
  clickButton(findAction(rt.tree, `trash-purge:${trashId}`)[0])
  rt.render()
  await settle(() => Boolean(debug.store.confirm))
  const confirmPurge = debug.store.confirm
  check(
    '回收站彻底删除：先弹不可撤销的确认框，未确认前不发删除请求',
    confirmPurge?.title === '彻底删除这本书？' &&
      confirmPurge?.danger === true &&
      confirmPurge?.ok === '彻底删除' &&
      String(confirmPurge?.message).includes('不可撤销') &&
      calls.filter(call => call.path === '/book/trash/purge').length === 0 &&
      trashItems.length === 1,
    JSON.stringify({ title: confirmPurge?.title, danger: confirmPurge?.danger, message: String(confirmPurge?.message ?? '').slice(0, 120), purgeCalls: calls.filter(call => call.path === '/book/trash/purge').length }),
  )
  confirmPurge?.onOk()
  await settle(() => trashItems.length === 0 && debug.store.trashCount === 0 && /已彻底删除/u.test(String(debug.store.notice ?? '')) && textOf(rt.tree).includes('回收站是空的'), 2500)
  debug.store.confirm = null
  rt.render()
  const purgeCall = calls.filter(call => call.method === 'POST' && call.path === '/book/trash/purge').at(-1)
  check(
    '回收站彻底删除：确认后带 id 与书名 POST，回收站清空并显示空态',
    purgeCall?.body?.id === trashId &&
      purgeCall?.body?.confirmTitle === '甲书' &&
      trashItems.length === 0 &&
      shelfBooks.length === 0 &&
      debug.store.books.length === 0 &&
      debug.store.trashCount === 0 &&
      /已彻底删除《甲书》/u.test(String(debug.store.notice ?? '')) &&
      !debug.store.error &&
      textOf(rt.tree).includes('回收站是空的') &&
      rt.errors.length === 0,
    JSON.stringify({ purgeCall: purgeCall?.body, trashCount: debug.store.trashCount, notice: debug.store.notice, error: debug.store.error, errors: rt.errors }),
  )
  rt.unmount()

  /* ---- A2. 目录已丢失的回收站记录：不能恢复，但允许清除残留记录 ---- */
  const staleItem = { id: 'tb-stale1', title: '旧记录', originalDir: 'T:\\测试\\旧记录', deletedAt, exists: false }
  let purgedArg = null
  let restoredArg = null
  const rtStale = createRuntime(
    () =>
      h(debug.components.BookTrashDialog, {
        items: [staleItem],
        loading: false,
        error: '',
        busy: '',
        onClose() {},
        onRestore: item => {
          restoredArg = item
        },
        onPurge: item => {
          purgedArg = item
        },
      }),
    {},
  )
  rtStale.render()
  const staleRestore = findAction(rtStale.tree, 'trash-restore:tb-stale1')[0]
  const stalePurge = findAction(rtStale.tree, 'trash-purge:tb-stale1')[0]
  check(
    '回收站：目录已不在磁盘时禁用恢复，但保留「清除记录」',
    Boolean(staleRestore && stalePurge) &&
      staleRestore.props.disabled === true &&
      stalePurge.props.disabled === false &&
      textOf(stalePurge) === '清除记录' &&
      textOf(rtStale.tree).includes('目录已不在磁盘'),
    JSON.stringify({ restoreDisabled: staleRestore?.props?.disabled, purgeDisabled: stalePurge?.props?.disabled, purgeText: textOf(stalePurge) }),
  )
  clickButton(stalePurge)
  check(
    '回收站：清除记录按钮把对应条目交给上层确认流程',
    purgedArg === staleItem && restoredArg === null,
    JSON.stringify({ purged: purgedArg?.id, restored: restoredArg?.id ?? null }),
  )
  rtStale.unmount()

  /* ---- B. 已归档徽标在标题流内 · 运行中书禁用删除 ---- */
  shelfBooks = [
    makeShelfBook({ archived: true, stage: 'blueprint', stageLabel: '蓝图' }),
    makeShelfBook({ dir: DIR_B, title: '乙书', running: true, runningJob: { id: 'j1', label: '自动连载', text: '写第 2 章' } }),
  ]
  trashItems = []
  const callsBefore = calls.length
  resetStore({ ...shelfPatch(), archivedCount: 1 })
  const rtRun = createRuntime(ShelfHost, {})
  rtRun.render()
  await settle()
  const cards = () => findAll(rtRun.tree, node => node.type === 'article' && String(node.props?.className ?? '').includes('nf-card'))
  const archivedCard = cards().find(node => node.props['data-nf-book'] === DIR_A)
  const runningCard = cards().find(node => node.props['data-nf-book'] === DIR_B)
  const titleNode = findAll(archivedCard, node => node.props?.className === 'nf-card-title')[0]
  check(
    '书架卡片：已归档徽标在标题流内，与书名/阶段并列而非绝对定位覆盖',
    Boolean(archivedCard && titleNode) &&
      findAll(titleNode, node => node.props?.className === 'nf-card-flag' && textOf(node) === '已归档').length === 1 &&
      findAll(titleNode, node => node.props?.className === 'nf-card-name')[0]?.children?.[0] === '甲书' &&
      findAll(titleNode, node => node.props?.className === 'nf-card-stage').length === 1 &&
      findAll(archivedCard, node => node.props?.className === 'nf-card-more').length === 1,
    JSON.stringify({ title: textOf(titleNode), archived: Boolean(archivedCard), running: Boolean(runningCard) }),
  )
  clickButton(findAll(runningCard, node => node.props?.['data-nf-more'] === DIR_B)[0])
  rtRun.render()
  const blockedTrash = findAction(rtRun.tree, 'trash-book')[0]
  blockedTrash?.props?.onClick?.({ stopPropagation() {} })
  rtRun.render()
  check(
    '书架运行中：删除菜单项禁用并说明先停任务；触发也不会弹确认框或发请求',
    Boolean(blockedTrash) &&
      blockedTrash.props.disabled === true &&
      textOf(blockedTrash).includes('删除（请先停下正在运行的任务）') &&
      String(blockedTrash.props.title).includes('先停下') &&
      debug.store.confirm === null &&
      calls.filter(call => call.path === '/book/delete').length === 2 &&
      calls.length === callsBefore,
    JSON.stringify({ text: textOf(blockedTrash), disabled: blockedTrash?.props?.disabled, title: blockedTrash?.props?.title, confirm: debug.store.confirm, newCalls: calls.slice(callsBefore).map(call => call.path) }),
  )
  rtRun.unmount()
}

async function testShelfBatchUi() {
  const deletedAt = new Date(2026, 11, 29, 9, 30).getTime()
  const makeBook = patch => ({
    dir: DIR_A,
    title: '甲书',
    titlePending: false,
    genre: '悬疑',
    style: '冷峻',
    stage: 'serial',
    stageLabel: '连载',
    words: 20000,
    targetWords: 30000,
    finalized: 2,
    totalChapters: 10,
    chapters: 10,
    pending: 0,
    archived: false,
    running: false,
    ...patch,
  })
  let shelfBooks = [makeBook(), makeBook({ dir: DIR_B, title: '乙书', words: 5000, finalized: 0 })]
  let trashItems = []
  let trashSeq = 0
  const calls = mockFetch(async call => {
    if (call.method === 'GET' && call.path === '/books') {
      return { status: 200, body: { books: shelfBooks, archived: shelfBooks.filter(book => book.archived).length, trashCount: trashItems.length } }
    }
    if (call.method === 'GET' && call.path === '/book/trash') {
      return { status: 200, body: { items: trashItems, count: trashItems.filter(item => item.exists).length } }
    }
    if (call.method === 'POST' && call.path === '/archive-batch') {
      const dirs = Array.isArray(call.body?.books) ? call.body.books : []
      if (call.body?.archived === undefined) return { status: 400, body: { error: '缺少 archived' } }
      if (dirs.length === 0) return { status: 400, body: { error: '先选择至少一本书。' } }
      const targets = shelfBooks.filter(book => dirs.includes(book.dir))
      if (targets.length !== dirs.length) return { status: 400, body: { error: '有书不在书架里。' } }
      if (targets.some(book => book.runningJob)) return { status: 409, body: { error: '这本书还有任务在运行。' } }
      const archived = Boolean(call.body.archived)
      const changed = targets.filter(book => Boolean(book.archived) !== archived)
      shelfBooks = shelfBooks.map(book => (dirs.includes(book.dir) ? { ...book, archived } : book))
      return { status: 200, body: { ok: true, archived, count: changed.length, dirs } }
    }
    if (call.method === 'POST' && call.path === '/book/delete-batch') {
      const items = Array.isArray(call.body?.books) ? call.body.books : []
      if (items.length === 0) return { status: 400, body: { error: '先选择至少一本书。' } }
      const targets = []
      for (const item of items) {
        const book = shelfBooks.find(entry => entry.dir === item?.book)
        if (!book) return { status: 400, body: { error: '有书不在书架里。' } }
        if (item?.confirmTitle !== (book.title ?? '')) return { status: 400, body: { error: '书名不匹配，删除已取消。' } }
        if (book.runningJob) return { status: 409, body: { error: '这本书还有任务在运行，先停下或等它结束后再删除。' } }
        targets.push(book)
      }
      const moved = targets.map(book => ({ id: `tb${++trashSeq}`, title: book.title, originalDir: book.dir, deletedAt, exists: true }))
      shelfBooks = shelfBooks.filter(book => !targets.includes(book))
      trashItems = [...moved, ...trashItems]
      return { status: 200, body: { ok: true, count: moved.length, moved } }
    }
    if (call.method === 'POST' && call.path === '/book/trash/restore-batch') {
      const ids = Array.isArray(call.body?.ids) ? call.body.ids : []
      if (ids.length === 0) return { status: 400, body: { error: '先选择要恢复的书。' } }
      const targets = trashItems.filter(item => ids.includes(item.id))
      if (targets.length !== ids.length) return { status: 400, body: { error: '这条回收站记录已经不在了。' } }
      if (targets.some(item => item.exists === false)) return { status: 400, body: { error: '目录已不在磁盘上，无法恢复。' } }
      if (targets.some(item => shelfBooks.some(book => book.dir === item.originalDir))) return { status: 400, body: { error: '原目录已经有内容。' } }
      const books = targets.map(item => makeBook({ dir: item.originalDir, title: item.title, words: 1000, finalized: 0 }))
      shelfBooks = [...shelfBooks, ...books]
      trashItems = trashItems.filter(item => !ids.includes(item.id))
      return { status: 200, body: { ok: true, count: targets.length, restored: targets, books } }
    }
    if (call.method === 'POST' && call.path === '/book/trash/purge-batch') {
      const items = Array.isArray(call.body?.items) ? call.body.items : []
      if (items.length === 0) return { status: 400, body: { error: '先选择要彻底删除的书。' } }
      const targets = []
      for (const item of items) {
        const found = trashItems.find(entry => entry.id === item?.id)
        if (!found) return { status: 400, body: { error: '这条回收站记录已经不在了。' } }
        if (item?.confirmTitle !== found.title) return { status: 400, body: { error: '书名不匹配，彻底删除已取消。' } }
        targets.push(found)
      }
      trashItems = trashItems.filter(item => !targets.includes(item))
      return { status: 200, body: { ok: true, count: targets.length, purged: targets.map(item => ({ ...item, existed: item.exists })) } }
    }
    return commonGet(call, makeState(DIR_A)) ?? { status: 200, body: {} }
  })
  const shelfPatch = () => ({
    open: true,
    route: { name: 'shelf' },
    book: null,
    books: [...shelfBooks],
    archivedCount: shelfBooks.filter(book => book.archived).length,
    trashCount: trashItems.length,
    state: null,
    models: MODELS,
    menuFor: null,
    renaming: null,
    confirm: null,
    pending: {},
    error: null,
    notice: null,
  })
  const ShelfHost = () => h(debug.components.Shelf, { s: debug.store })
  const inputBy = (tree, attr, value) => findAll(tree, node => node.type === 'input' && node.props?.[attr] === value)[0]
  const cardOf = (tree, dir) => findAll(tree, node => node.type === 'article' && node.props?.['data-nf-book'] === dir)[0]
  const mainOf = (tree, dir) => findAll(cardOf(tree, dir), node => node.type === 'button' && node.props?.className === 'nf-card-main')[0]
  const batchbarOf = tree => findAll(tree, node => node.props?.['data-nf-action'] === 'shelf-batchbar')[0]
  const enterBatch = async (runtime, count) => {
    clickButton(findAction(runtime.tree, 'toggle-shelf-select')[0])
    await settle(() => Boolean(batchbarOf(runtime.tree)) && textOf(batchbarOf(runtime.tree)).includes(`已选 0 / ${count} 本`), 1500)
  }
  const selectAllShelf = async (runtime, count) => {
    clickButton(findAction(runtime.tree, 'shelf-select-all')[0])
    await settle(() => textOf(batchbarOf(runtime.tree)).includes(`已选 ${count} / ${count} 本`), 1500)
  }
  resetStore(shelfPatch())
  const rt = createRuntime(ShelfHost, {})
  rt.render()
  await settle()

  check(
    '书架批量：默认不显示批量栏与勾选框；进入批量模式后「⋯」让位给勾选框、卡片按钮改为选择',
    findAction(rt.tree, 'toggle-shelf-select').length === 1 &&
      textOf(findAction(rt.tree, 'toggle-shelf-select')[0]) === '批量管理' &&
      !batchbarOf(rt.tree) &&
      findAll(rt.tree, node => node.props?.['data-nf-more']).length === 2 &&
      findAll(rt.tree, node => node.props?.['data-nf-select']).length === 0,
    JSON.stringify({ toggle: textOf(findAction(rt.tree, 'toggle-shelf-select')[0]), more: findAll(rt.tree, node => node.props?.['data-nf-more']).length }),
  )
  await enterBatch(rt, 2)
  check(
    '书架批量：进入批量模式显示工具栏与每本勾选框，不再显示「⋯」菜单',
    textOf(batchbarOf(rt.tree)).includes('已选 0 / 2 本') &&
      textOf(findAction(rt.tree, 'toggle-shelf-select')[0]) === '退出批量' &&
      findAll(rt.tree, node => node.props?.['data-nf-select'] === DIR_A).length === 1 &&
      findAll(rt.tree, node => node.props?.['data-nf-select'] === DIR_B).length === 1 &&
      findAll(rt.tree, node => node.props?.['data-nf-more']).length === 0 &&
      mainOf(rt.tree, DIR_A)?.props?.['aria-label'] === '选择《甲书》' &&
      mainOf(rt.tree, DIR_A)?.props?.['aria-pressed'] === 'false' &&
      findAction(rt.tree, 'shelf-batch-delete')[0]?.props?.disabled === true,
    JSON.stringify({ bar: textOf(batchbarOf(rt.tree)), label: mainOf(rt.tree, DIR_A)?.props?.['aria-label'] }),
  )
  clickButton(mainOf(rt.tree, DIR_A))
  await settle(() => textOf(batchbarOf(rt.tree)).includes('已选 1 / 2 本'), 1500)
  check(
    '书架批量：批量模式下点卡片只勾选不打开书，选中卡片有高亮态且勾选框同步',
    debug.store.route.name === 'shelf' &&
      debug.store.book === null &&
      textOf(batchbarOf(rt.tree)).includes('已选 1 / 2 本') &&
      String(cardOf(rt.tree, DIR_A)?.props?.className).includes('selected') &&
      !String(cardOf(rt.tree, DIR_B)?.props?.className).includes('selected') &&
      inputBy(rt.tree, 'data-nf-select', DIR_A)?.props?.checked === true &&
      inputBy(rt.tree, 'data-nf-select', DIR_B)?.props?.checked === false &&
      mainOf(rt.tree, DIR_A)?.props?.['aria-pressed'] === 'true' &&
      !calls.some(call => call.path === '/state'),
    JSON.stringify({ route: debug.store.route, selected: inputBy(rt.tree, 'data-nf-select', DIR_A)?.props?.checked, calls: calls.map(call => call.path) }),
  )
  clickButton(findAction(rt.tree, 'shelf-select-all')[0])
  await settle(() => textOf(batchbarOf(rt.tree)).includes('已选 2 / 2 本'), 1500)
  const allSelectedNow =
    inputBy(rt.tree, 'data-nf-select', DIR_A)?.props?.checked === true &&
    inputBy(rt.tree, 'data-nf-select', DIR_B)?.props?.checked === true &&
    findAction(rt.tree, 'shelf-select-all')[0]?.props?.disabled === true &&
    findAction(rt.tree, 'shelf-batch-archive')[0]?.props?.disabled === false &&
    findAction(rt.tree, 'shelf-batch-delete')[0]?.props?.disabled === false &&
    findAction(rt.tree, 'shelf-batch-unarchive')[0]?.props?.disabled === true
  clickButton(findAction(rt.tree, 'shelf-select-none')[0])
  await settle(() => textOf(batchbarOf(rt.tree)).includes('已选 0 / 2 本'), 1500)
  check(
    '书架批量：全选 / 清空与按钮可用状态联动（未归档时只能归档，不能取消归档）',
    allSelectedNow &&
      inputBy(rt.tree, 'data-nf-select', DIR_A)?.props?.checked === false &&
      findAction(rt.tree, 'shelf-batch-delete')[0]?.props?.disabled === true &&
      findAction(rt.tree, 'shelf-batch-archive')[0]?.props?.disabled === true &&
      findAction(rt.tree, 'shelf-select-none')[0]?.props?.disabled === true,
    JSON.stringify({ allSelectedNow }),
  )

  await selectAllShelf(rt, 2)
  clickButton(findAction(rt.tree, 'shelf-batch-archive')[0])
  await settle(
    () =>
      calls.some(call => call.path === '/archive-batch') &&
      shelfBooks.every(book => book.archived === true) &&
      debug.store.books?.every(book => book.archived === true) &&
      /已归档 2 本书/u.test(String(debug.store.notice ?? '')) &&
      !batchbarOf(rt.tree),
    2500,
  )
  rt.render()
  const archiveCall = calls.filter(call => call.path === '/archive-batch').at(-1)
  check(
    '书架批量归档：POST /archive-batch（books 数组 + archived），刷新后退出批量模式并提示',
    JSON.stringify(archiveCall?.body) === JSON.stringify({ books: [DIR_A, DIR_B], archived: true }) &&
      debug.store.books.every(book => book.archived === true) &&
      /已归档 2 本书，稿件没有删除/u.test(String(debug.store.notice ?? '')) &&
      !debug.store.error &&
      !batchbarOf(rt.tree) &&
      findAll(rt.tree, node => node.props?.className === 'nf-card-flag').length === 2 &&
      textOf(findAction(rt.tree, 'toggle-shelf-select')[0]) === '批量管理',
    JSON.stringify({ body: archiveCall?.body, notice: debug.store.notice, flags: findAll(rt.tree, node => node.props?.className === 'nf-card-flag').length }),
  )

  await enterBatch(rt, 2)
  await selectAllShelf(rt, 2)
  const unarchiveReady = findAction(rt.tree, 'shelf-batch-unarchive')[0]?.props?.disabled === false
  clickButton(findAction(rt.tree, 'shelf-batch-unarchive')[0])
  await settle(
    () =>
      calls.filter(call => call.path === '/archive-batch').length === 2 &&
      shelfBooks.every(book => book.archived === false) &&
      debug.store.books?.every(book => book.archived === false) &&
      /已取消归档 2 本书/u.test(String(debug.store.notice ?? '')) &&
      !batchbarOf(rt.tree),
    2500,
  )
  rt.render()
  const unarchiveCall = calls.filter(call => call.path === '/archive-batch').at(-1)
  check(
    '书架批量取消归档：已归档的书可选「取消归档」，POST 带 archived=false 并同步卡片徽标',
    unarchiveReady &&
      JSON.stringify(unarchiveCall?.body) === JSON.stringify({ books: [DIR_A, DIR_B], archived: false }) &&
      debug.store.books.every(book => book.archived === false) &&
      /已取消归档 2 本书/u.test(String(debug.store.notice ?? '')) &&
      findAll(rt.tree, node => node.props?.className === 'nf-card-flag').length === 0,
    JSON.stringify({ ready: unarchiveReady, body: unarchiveCall?.body, notice: debug.store.notice }),
  )

  // 运行中的书：整批操作先禁用；只选非运行中的书时恢复可用
  shelfBooks = [makeBook(), makeBook({ dir: DIR_B, title: '乙书', running: true, runningJob: { id: 'j1', label: '自动连载', text: '写第 2 章' } })]
  resetStore(shelfPatch())
  const rtRun = createRuntime(ShelfHost, {})
  rtRun.render()
  await settle()
  await enterBatch(rtRun, 2)
  await selectAllShelf(rtRun, 2)
  const blockedButtons =
    findAction(rtRun.tree, 'shelf-batch-delete')[0]?.props?.disabled === true &&
    findAction(rtRun.tree, 'shelf-batch-archive')[0]?.props?.disabled === true &&
    String(findAction(rtRun.tree, 'shelf-batch-delete')[0]?.props?.title).includes('先停下')
  inputBy(rtRun.tree, 'data-nf-select', DIR_B)?.props?.onChange({})
  await settle(() => textOf(batchbarOf(rtRun.tree)).includes('已选 1 / 2 本'), 1500)
  check(
    '书架批量：所选含运行中任务时禁用归档/删除并说明原因；只选其余书后按钮恢复',
    blockedButtons &&
      textOf(batchbarOf(rtRun.tree)).includes('已选 1 / 2 本') &&
      findAction(rtRun.tree, 'shelf-batch-delete')[0]?.props?.disabled === false &&
      findAction(rtRun.tree, 'shelf-batch-delete')[0]?.props?.onClick,
    JSON.stringify({ blockedButtons }),
  )
  rtRun.unmount()

  // 批量删除：确认 → 移入回收站 → 从回收站批量恢复
  shelfBooks = [makeBook(), makeBook({ dir: DIR_B, title: '乙书', words: 5000, finalized: 0 })]
  trashItems = []
  resetStore(shelfPatch())
  const rt2 = createRuntime(ShelfHost, {})
  rt2.render()
  await settle()
  await enterBatch(rt2, 2)
  await selectAllShelf(rt2, 2)
  clickButton(findAction(rt2.tree, 'shelf-batch-delete')[0])
  rt2.render()
  await settle(() => Boolean(debug.store.confirm))
  const batchConfirm = debug.store.confirm
  check(
    '书架批量删除：先弹确认框列出书名与数量，说明可恢复；确认前不发删除请求',
    batchConfirm?.title === '删除选中的 2 本书？' &&
      batchConfirm?.ok === '移入回收站' &&
      batchConfirm?.danger === true &&
      String(batchConfirm?.message).includes('《甲书》') &&
      String(batchConfirm?.message).includes('《乙书》') &&
      String(batchConfirm?.message).includes('回收站') &&
      !calls.some(call => call.path === '/book/delete-batch'),
    JSON.stringify({ confirm: batchConfirm }),
  )
  batchConfirm?.onOk()
  await settle(
    () =>
      calls.some(call => call.path === '/book/delete-batch') &&
      shelfBooks.length === 0 &&
      debug.store.books?.length === 0 &&
      debug.store.trashCount === 2 &&
      /已把 2 本书移入回收站/u.test(String(debug.store.notice ?? '')),
    2500,
  )
  debug.store.confirm = null
  rt2.render()
  const batchDeleteCall = calls.filter(call => call.path === '/book/delete-batch').at(-1)
  check(
    '书架批量删除：POST /book/delete-batch 逐本带书名确认，卡片清空、回收站角标 +2、退出批量模式',
    JSON.stringify(batchDeleteCall?.body) === JSON.stringify({ books: [{ book: DIR_A, confirmTitle: '甲书' }, { book: DIR_B, confirmTitle: '乙书' }] }) &&
      shelfBooks.length === 0 &&
      debug.store.books.length === 0 &&
      debug.store.trashCount === 2 &&
      /已把 2 本书移入回收站/u.test(String(debug.store.notice ?? '')) &&
      !debug.store.error &&
      !batchbarOf(rt2.tree) &&
      textOf(findAction(rt2.tree, 'open-trash')[0]).includes('回收站（2）') &&
      findAll(rt2.tree, node => node.type === 'article').length === 0,
    JSON.stringify({ body: batchDeleteCall?.body, trashCount: debug.store.trashCount, notice: debug.store.notice, bar: Boolean(batchbarOf(rt2.tree)) }),
  )

  // 回收站批量恢复
  const ids1 = trashItems.map(item => item.id)
  clickButton(findAction(rt2.tree, 'open-trash')[0])
  await settle(() => Boolean(inputBy(rt2.tree, 'data-nf-action', 'trash-select-all')) && textOf(rt2.tree).includes('已选 0') === false && textOf(rt2.tree).includes('共 2 本'), 2500)
  inputBy(rt2.tree, 'data-nf-action', 'trash-select-all')?.props?.onChange({})
  await settle(() => textOf(rt2.tree).includes('已选 2 本'), 1500)
  const trashCheckboxes = findAll(rt2.tree, node => node.type === 'input' && String(node.props?.['data-nf-trash-select'] ?? '').length > 0)
  const restoreSelectedButton = findAction(rt2.tree, 'trash-restore-selected')[0]
  const purgeSelectedButton = findAction(rt2.tree, 'trash-purge-selected')[0]
  clickButton(restoreSelectedButton)
  await settle(
    () =>
      calls.some(call => call.path === '/book/trash/restore-batch') &&
      trashItems.length === 0 &&
      debug.store.books?.length === 2 &&
      debug.store.trashCount === 0 &&
      /已恢复 2 本书/u.test(String(debug.store.notice ?? '')) &&
      textOf(rt2.tree).includes('回收站是空的'),
    2500,
  )
  rt2.render()
  const restoreBatchCall = calls.filter(call => call.path === '/book/trash/restore-batch').at(-1)
  check(
    '回收站批量恢复：全选后 POST /book/trash/restore-batch 带全部 ids；书回书架、回收站空态、角标清零',
    ids1.length === 2 &&
      trashCheckboxes.length === 2 &&
      trashCheckboxes.every(node => node.props?.checked === true) &&
      purgeSelectedButton?.props?.disabled === false &&
      JSON.stringify(restoreBatchCall?.body) === JSON.stringify({ ids: ids1 }) &&
      debug.store.books.length === 2 &&
      debug.store.trashCount === 0 &&
      /已恢复 2 本书/u.test(String(debug.store.notice ?? '')) &&
      textOf(rt2.tree).includes('回收站是空的'),
    JSON.stringify({ ids1, body: restoreBatchCall?.body, books: debug.store.books?.map(book => book.title), notice: debug.store.notice }),
  )

  // 再次批量删除 → 回收站批量彻底删除
  clickButton(findByTextOrNull(rt2.tree, '关闭'))
  await settle(() => !textOf(rt2.tree).includes('书架回收站'))
  await enterBatch(rt2, 2)
  await selectAllShelf(rt2, 2)
  clickButton(findAction(rt2.tree, 'shelf-batch-delete')[0])
  rt2.render()
  await settle(() => Boolean(debug.store.confirm))
  debug.store.confirm?.onOk()
  await settle(() => shelfBooks.length === 0 && debug.store.books?.length === 0 && debug.store.trashCount === 2 && calls.filter(call => call.path === '/book/delete-batch').length === 2, 2500)
  debug.store.confirm = null
  rt2.render()
  const ids2 = trashItems.map(item => item.id)
  clickButton(findAction(rt2.tree, 'open-trash')[0])
  await settle(() => Boolean(inputBy(rt2.tree, 'data-nf-action', 'trash-select-all')) && textOf(rt2.tree).includes('共 2 本'), 2500)
  inputBy(rt2.tree, 'data-nf-action', 'trash-select-all')?.props?.onChange({})
  await settle(() => textOf(rt2.tree).includes('已选 2 本'), 1500)
  clickButton(findAction(rt2.tree, 'trash-purge-selected')[0])
  rt2.render()
  await settle(() => Boolean(debug.store.confirm))
  const batchPurgeConfirm = debug.store.confirm
  check(
    '回收站批量彻底删除：先弹不可撤销的确认框，确认前不发 purge-batch 请求',
    batchPurgeConfirm?.title === '彻底删除选中的 2 条记录？' &&
      batchPurgeConfirm?.ok === '彻底删除' &&
      batchPurgeConfirm?.danger === true &&
      String(batchPurgeConfirm?.message).includes('2 本书的整个目录') &&
      String(batchPurgeConfirm?.message).includes('不可撤销') &&
      !calls.some(call => call.path === '/book/trash/purge-batch'),
    JSON.stringify({ confirm: batchPurgeConfirm }),
  )
  batchPurgeConfirm?.onOk()
  await settle(
    () =>
      calls.some(call => call.path === '/book/trash/purge-batch') &&
      trashItems.length === 0 &&
      debug.store.trashCount === 0 &&
      /已彻底删除 2 条回收站记录/u.test(String(debug.store.notice ?? '')) &&
      textOf(rt2.tree).includes('回收站是空的'),
    2500,
  )
  debug.store.confirm = null
  rt2.render()
  const purgeBatchCall = calls.filter(call => call.path === '/book/trash/purge-batch').at(-1)
  check(
    '回收站批量彻底删除：POST /book/trash/purge-batch 逐条带 confirmTitle，回收站清空并保持空态',
    ids2.length === 2 &&
      JSON.stringify(purgeBatchCall?.body) === JSON.stringify({ items: [{ id: ids2[0], confirmTitle: '甲书' }, { id: ids2[1], confirmTitle: '乙书' }] }) &&
      trashItems.length === 0 &&
      debug.store.trashCount === 0 &&
      /已彻底删除 2 条回收站记录/u.test(String(debug.store.notice ?? '')) &&
      textOf(rt2.tree).includes('回收站是空的') &&
      !debug.store.error,
    JSON.stringify({ ids2, body: purgeBatchCall?.body, notice: debug.store.notice }),
  )

  // 失踪目录的残留记录：全选后禁用恢复所选，但可批量清除记录
  trashItems = [{ id: 'ghost1', title: '失踪之书', originalDir: 'T:\\测试\\失踪之书', deletedAt, exists: false }]
  clickButton(findByTextOrNull(rt2.tree, '关闭'))
  await settle(() => !textOf(rt2.tree).includes('书架回收站'))
  clickButton(findAction(rt2.tree, 'open-trash')[0])
  await settle(() => Boolean(inputBy(rt2.tree, 'data-nf-action', 'trash-select-all')) && textOf(rt2.tree).includes('共 1 本'), 2500)
  inputBy(rt2.tree, 'data-nf-action', 'trash-select-all')?.props?.onChange({})
  await settle(() => textOf(rt2.tree).includes('已选 1 本'), 1500)
  const ghostRestoreBtn = findAction(rt2.tree, 'trash-restore-selected')[0]
  const ghostPurgeBtn = findAction(rt2.tree, 'trash-purge-selected')[0]
  const ghostUi =
    ghostRestoreBtn?.props?.disabled === true &&
    String(ghostRestoreBtn?.props?.title).includes('不能恢复') &&
    ghostPurgeBtn?.props?.disabled === false &&
    textOf(ghostPurgeBtn) === '清除所选记录'
  clickButton(ghostPurgeBtn)
  rt2.render()
  await settle(() => Boolean(debug.store.confirm))
  const ghostConfirm = debug.store.confirm
  const ghostConfirmOk =
    ghostConfirm?.title === '清除选中的 1 条记录？' &&
    ghostConfirm?.ok === '清除记录' &&
    String(ghostConfirm?.message).includes('只清除回收站记录')
  ghostConfirm?.onOk()
  await settle(
    () =>
      calls.some(call => call.path === '/book/trash/purge-batch') &&
      trashItems.length === 0 &&
      debug.store.trashCount === 0 &&
      /已清除 1 条残留回收站记录/u.test(String(debug.store.notice ?? '')),
    2500,
  )
  debug.store.confirm = null
  rt2.render()
  const ghostPurgeCall = calls.filter(call => call.path === '/book/trash/purge-batch').at(-1)
  check(
    '回收站批量清除残留记录：禁用恢复所选、按钮与确认改用「清除记录」语义，POST 带原书名',
    ghostUi &&
      ghostConfirmOk &&
      JSON.stringify(ghostPurgeCall?.body) === JSON.stringify({ items: [{ id: 'ghost1', confirmTitle: '失踪之书' }] }) &&
      /已清除 1 条残留回收站记录/u.test(String(debug.store.notice ?? '')) &&
      textOf(rt2.tree).includes('回收站是空的'),
    JSON.stringify({ ghostUi, ghostConfirmOk, body: ghostPurgeCall?.body, notice: debug.store.notice }),
  )
  rt2.unmount()
}

function findByTextOrNull(tree, label) {
  return findButtonByText(tree, label)[0]
}

/* ------------------------------------------------------------ 运行 */

check('模块可加载并暴露调试钩子', typeof mod?.apply === 'function' && Boolean(debug?.store))
for (const [name, fn] of [
  ['1 设置主保存与 profile', testSettingsMainSave],
  ['2 切书缓存与请求归属', testBookOwnership],
  ['3 409 重新载入', testConflictReload],
  ['4 AI 提案收尾', testProposalSettlement],
  ['5 提炼写法终态', testLearnStyle],
  ['6 附加刷新', testOptionalRefreshes],
  ['7 草稿清理与部分保存/对账', testSettingsDraftPartialAndMismatch],
  ['8 章号与章纲生命周期', testLoadChapterRouteGuard],
  ['9 章纲提案采用边界', testOutlineLifecycleAndAdoption],
  ['10 RunSheet intent 生命周期与 reused', testRunSheetLifecycle],
  ['11 选段提案隐式放弃', testExtraAIAbandonment],
  ['12 项目层独立加载与错误显示', testProjectPanelsPartialError],
  ['13 运行终态提示与停止确认', testRunDockFeedback],
  ['14 返修字数与超限透明提示', testReviseLengthFeedback],
  ['15 实时正文输出面板', testLiveOutput],
  ['16 推荐/自定义字数配置 UI 数据流', testLengthConfigUi],
  ['17 书架删除/回收站/卡片结构', testShelfManagementUi],
  ['18 书架批量操作 UI 数据流', testShelfBatchUi],
]) {
  try {
    await fn()
  } catch (error) {
    check(`${name} 测试执行`, false, String(error?.stack ?? error).slice(0, 500))
  }
}

const passed = results.filter(item => item.ok).length
console.log(`\n${passed}/${results.length} 通过`)
if (passed !== results.length) process.exitCode = 1
