/**
 * 系统提示自检：不启动 DSH、不调用模型，只把插件的 apply() 跑在假宿主上。
 *
 * 验的是「提示里说了什么、按谁的会话说的」这件事——它没有别的测试覆盖，
 * 而错了的代价很实在：模型会照着别的会话的书去操作。
 *
 *   node scripts/prompt-test.mjs
 *
 * 覆盖：
 *   · 工具不可见时整段不出现；
 *   · 全局那段只讲「作坊怎么用」，不宣称「当前书」；
 *   · agent/created 里拿到的是 { agent, source, signal } 载荷（不是裸 agent）；
 *   · 每个会话的 section 只显示自己的书，别的会话的书不会漏进来；
 *   · 监听器收到畸形载荷也不抛错（宿主是 serial 派发，抛错会让 agent 创建失败）。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { scaffoldBook } from '../lib/book.js'

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const base = await mkdtemp(join(tmpdir(), 'novel-forge-prompt-'))

/* -------------------------------------------------------------- 假宿主 */

const sections = []
const listeners = new Map()

const ctx = {
  logger: { info() {} },
  effect: fn => {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  inject: (_deps, callback) => {
    // skills / commands / webServer 这些可选服务：这里不提供，插件应安静跳过
    void callback
  },
  on: (event, callback) => {
    listeners.set(event, callback)
    return () => listeners.delete(event)
  },
  tools: {
    register: () => () => {},
    get: () => ({ name: 'novel_autopilot' }),
  },
  systemPrompt: {
    section: definition => {
      sections.push(definition)
      return () => {
        const index = sections.indexOf(definition)
        if (index >= 0) sections.splice(index, 1)
      }
    },
    getSectionOrder: () => 5000,
  },
  llm: { stream: async function* () {} },
  workingDirectory: { defaultDirectory: base, ensure: async () => base },
  agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-1' }) },
}

// debug: true 让 apply 把 forge 挂到 ctx 上（只有测试需要这个内部句柄）
apply(ctx, { provider: 'fake', model: 'fake-1', debug: true })
const forge = ctx.novelForge?.forge ?? null
check('apply 之后能拿到 Forge（debug 钩子）', Boolean(forge))

/* ---------------------------------------------------------- 全局提示段 */

const global = sections.find(item => item.name === 'novel-forge:workspace')
check('注册了全局提示段', Boolean(global))
check('工具不可见时不出现', String(global?.text?.({}) ?? '') === '')
const globalText = String(global?.text?.({ scope: {} }) ?? '')
check('全局段只讲用法，不宣称当前书', globalText.includes('墨阁小说工坊已就绪') && !globalText.includes('当前的书'))

/* ------------------------------------------------------ 每会话提示段 */

const onCreated = listeners.get('agent/created')
check('监听了 agent/created', typeof onCreated === 'function')

const registered = new Map()
const agentCtxFor = sessionId => ({
  systemPrompt: {
    section: definition => {
      registered.set(sessionId, definition)
      return () => registered.delete(sessionId)
    },
  },
})

onCreated({ agent: { id: 'session-A', ctx: agentCtxFor('session-A') }, source: 'fresh' })
onCreated({ agent: { id: 'session-B', ctx: agentCtxFor('session-B') }, source: 'fresh' })
check('按会话各注册了一份', registered.size === 2 && registered.get('session-A')?.name === 'novel-forge:workspace')

check('还没动过书：会话段留空（退回全局文案）', String(registered.get('session-A')?.text?.({ scope: {} }) ?? '') === '')

const bookA = join(base, 'novels', 'a')
const bookB = join(base, 'book-b')
await scaffoldBook({ dir: bookA, title: 'A的书', genre: '测试', style: '测试', targetWords: 3000, chapterWords: 1000, batchSize: 3, premise: 'A 的点子。' })
await scaffoldBook({ dir: bookB, title: 'B的书', genre: '测试', style: '测试', targetWords: 3000, chapterWords: 1000, batchSize: 3, premise: 'B 的点子。' })

await forge.noteSession({ agent: { session: { id: 'session-A' } } }, bookA)
await forge.noteSession({ agent: { session: { id: 'session-B' } } }, bookB)

const textA = String(registered.get('session-A')?.text?.({ scope: {} }) ?? '')
const textB = String(registered.get('session-B')?.text?.({ scope: {} }) ?? '')
check('A 的提示只出现 A 的书', textA.includes('A的书') && !textA.includes('B的书'), textA.slice(0, 60))
check('B 的提示只出现 B 的书', textB.includes('B的书') && !textB.includes('A的书'), textB.slice(0, 60))
check('没接触过的会话不显示任何书', forge.sessionBookNote('session-unknown') === '')

/* ------------------------------------------------------------ 健壮性 */

let threw = null
try {
  onCreated(undefined)
  onCreated({})
  onCreated({ agent: {} })
  onCreated({ agent: { id: 'x' } })
  onCreated('garbage')
} catch (error) {
  threw = error
}
check('畸形载荷不会让 agent 创建失败', threw === null, threw ? String(threw.message) : '')

/* ---------------------------------------------------------------- 收尾 */

await rm(base, { recursive: true, force: true }).catch(() => {})

const failed = results.filter(item => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
