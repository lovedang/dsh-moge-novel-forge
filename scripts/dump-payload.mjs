/**
 * 用真实书的数据，把面板接口的返回 dump 成 JSON —— 给 preview.mjs 当夹具用。
 *
 *   node scripts/dump-payload.mjs "C:\path\to\book"
 *
 * 不调用模型：只走 GET 路由。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const BOOK = process.argv[2]
if (!BOOK) {
  console.error('用法：node scripts/dump-payload.mjs <书目录>')
  process.exit(1)
}

const load = (...parts) => import(pathToFileURL(join(ROOT, ...parts)).href)
const { DEFAULTS } = await load('index.js')
const { createLlm } = await load('lib', 'llm.js')
const { registerPanel } = await load('lib', 'panel.js')
const { Forge } = await load('lib', 'pipeline.js')

let handler = null
const cfg = { ...DEFAULTS, provider: 'fake', model: 'fake-1' }
const fakeCtx = {
  webServer: { register: ({ handler: h }) => { handler = h; return () => {} } },
  llm: { stream: async function* () {} },
  workingDirectory: { defaultDirectory: dirname(BOOK), ensure: async () => dirname(BOOK) },
  agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-1' }) },
}
const llm = createLlm(fakeCtx, cfg)
registerPanel(fakeCtx, new Forge({ ctx: fakeCtx, config: cfg, llm }), cfg)

function get(route) {
  return new Promise(resolve => {
    const req = { method: 'GET', url: `/api/novel-forge${route}`, headers: { host: '127.0.0.1:1' } }
    const res = {
      statusCode: 0,
      setHeader() {},
      end(text) {
        let body = null
        try { body = JSON.parse(text) } catch { body = text }
        resolve({ status: this.statusCode, body })
      },
    }
    Promise.resolve(handler(req, res))
  })
}

const q = encodeURIComponent(BOOK)
const out = { book: BOOK }
for (const [key, route] of Object.entries({
  state: `/state?book=${q}`,
  books: '/books',
  blueprint: `/blueprint?book=${q}`,
  world: `/world?book=${q}`,
  map: `/map?book=${q}`,
  arc: `/arc?book=${q}`,
  chapter: `/chapter?book=${q}&n=1`,
})) {
  const res = await get(route)
  out[key] = res.status === 200 ? res.body : { error: res.body, status: res.status }
  console.log(`${key.padEnd(10)} ${res.status}`)
}

mkdirSync(join(ROOT, '.tmp', 'preview'), { recursive: true })
writeFileSync(join(ROOT, '.tmp', 'preview', 'payload.json'), JSON.stringify(out, null, 1), 'utf8')
console.log('written: .tmp/preview/payload.json')
