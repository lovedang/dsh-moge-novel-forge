/**
 * 宿主契约自检：读 DSH 安装包里的源码，断言本插件依赖的那几条接口还在。
 *
 *   node scripts/compat-check.mjs
 *
 * 为什么需要它：墨阁没有声明 DSH 版本范围（不设上限就不会被升级拦下），
 * 代价是 DSH 大版本变动时它**不会被任何机制提醒**。这个脚本就是那个提醒：
 * 升级 DSH 之后跑一次，哪条契约没了，一眼看到，不用等运行时白屏。
 *
 * 只读、不联网、不改任何文件。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

/* ---------- 1. 找到 DSH 安装目录里的 app.asar ---------- */
const CANDIDATES = [
  'C:/Users/26034/AppData/Local/Programs/DeepSeek Harness/resources/app.asar',
  join(ROOT, 'node_modules', '@deepseek-ai', 'dsh', 'app.asar'),
]
const asarPath = CANDIDATES.find(path => {
  try {
    readFileSync(path, { flag: 'r' })
    return true
  } catch {
    return false
  }
})
if (!asarPath) {
  console.error('找不到 DSH 的 app.asar：升级后安装路径变了？把新路径加到 CANDIDATES。')
  process.exit(1)
}

/* ---------- 2. 读 asar（头部 JSON + 偏移） ---------- */
const buffer = readFileSync(asarPath)
const headerSize = buffer.readUInt32LE(12)
const header = JSON.parse(buffer.subarray(16, 16 + headerSize).toString('utf8'))
const base = 16 + headerSize

function findEntry(path) {
  const parts = path.split('/')
  let node = header
  for (const part of parts) {
    if (!node?.files?.[part]) return null
    node = node.files[part]
  }
  return node && typeof node.size === 'number' ? node : null
}

function readAsar(path) {
  const entry = findEntry(path)
  if (!entry) return null
  const start = base + Number(entry.offset)
  return buffer.subarray(start, start + Number(entry.size)).toString('utf8')
}

/* ---------- 3. 断言 ---------- */
const checks = []
const add = (name, path, test) => {
  const text = readAsar(path)
  if (text === null) return checks.push({ name, path, ok: false, why: '文件不存在（包结构变了）' })
  const result = test(text)
  checks.push(result === true ? { name, path, ok: true } : { name, path, ok: false, why: result || '断言不成立' })
}

const PKG = 'dsh/node_modules/@deepseek-ai'

// 版本：dsh-base 的包不一定在 asar 根下，退到侧栏包（同一批发布的版本号）
// asar 里的 package.json 末尾可能被截掉一两个字节，JSON.parse 会失败——直接用正则取 version。
let version = '?'
for (const candidate of [`${PKG}/dsh-base/package.json`, `${PKG}/dsh-client-ui-sidebar/package.json`]) {
  const text = readAsar(candidate)
  const match = text && text.match(/"version"\s*:\s*"([^"]+)"/)
  if (match) {
    version = match[1]
    break
  }
}

// 1) LLM 流式块：text-delta 必须带 index 与 text（llm.js 靠它拼正文）
add('LLM 流式块 text-delta 形状', `${PKG}/dsh-llm/src/types.ts`, text =>
  /\{\s*type:\s*'text-delta';\s*index:\s*number;\s*text:\s*string\s*\}/.test(text) || "找不到 { type: 'text-delta'; index; text }",
)

// 2) Web 路由：prefix 路由与 register 都还在（面板的 /api/novel-forge/* 靠它）
add('Web 路由支持 prefix', `${PKG}/dsh-host-webserver/src/index.ts`, text => {
  if (!/WebRouteKind\s*=\s*'exact'\s*\|\s*'prefix'/.test(text)) return 'WebRouteKind 不再是 exact|prefix'
  if (!/register\(route:/.test(text)) return 'register(route) 签名变了'
  return true
})

// 3) webServer 服务名（panel.js 注入的就是这个名字）
add('webServer 服务名', `${PKG}/dsh-host-webserver/src/index.ts`, text => (text.includes("super(ctx, 'webServer')") ? true : "找不到 super(ctx, 'webServer')"))

// 4) agent/created 载荷：{ agent, source, signal }（index.js 靠它挂每会话提示）
add('agent/created 载荷', `${PKG}/dsh-agent/lib/index.js`, text => {
  const at = text.indexOf('"agent/created"')
  if (at < 0) return '找不到 agent/created 事件'
  const window = text.slice(at, at + 400)
  if (!window.includes('agent:')) return '载荷里没有 agent'
  if (!window.includes('source')) return '载荷里没有 source'
  if (!window.includes('signal')) return '载荷里没有 signal'
  return true
})

// 5) 客户端槽位：左栏两套入口 + main 面板
add('侧栏槽位 sidebar.panellist / footer.action', `${PKG}/dsh-client-ui-sidebar/src/client/index.ts`, text => {
  const missing = ['sidebar.panellist', 'sidebar.footer.action'].filter(slot => !text.includes(slot))
  return missing.length === 0 || `缺少槽位：${missing.join(', ')}`
})

add('主面板槽位 main / sidebar', `${PKG}/dsh-client-ui-layout/src/client/index.ts`, text => {
  const hasMain = /'main':\s*\{\s*kind:\s*'keyed'/.test(text) || /'main':/.test(text)
  const hasSidebar = /'sidebar':/.test(text)
  if (!hasMain) return "缺少 'main' 槽"
  if (!hasSidebar) return "缺少 'sidebar' 槽"
  return true
})

/* ---------- 4. 报告 ---------- */
console.log(`DSH 版本：${version}`)
console.log(`安装包：  ${asarPath}`)
console.log('')
let failed = 0
for (const check of checks) {
  if (check.ok) {
    console.log(`ok   ${check.name}`)
  } else {
    failed += 1
    console.log(`FAIL ${check.name} — ${check.why}`)
    console.log(`     ${check.path}`)
  }
}
console.log('')
if (failed === 0) {
  console.log(`全部 ${checks.length} 条宿主契约都在。`)
  process.exit(0)
}
console.log(`${failed} / ${checks.length} 条契约不在了：先看是不是 DSH 改了接口，再动插件代码。`)
process.exit(1)
