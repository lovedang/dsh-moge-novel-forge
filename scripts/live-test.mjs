/**
 * 真模型联调：用一个 OpenAI 兼容的接口，把一本很短的书从一句话点子跑到完本。
 *
 * 和 e2e-test 的区别：那边是假模型，验证流程与门禁；这边是真模型，验证提示词在真实输出下
 * 能不能解析、会不会卡在某个关口、写出来的东西够不够字数。
 *
 * 接口地址、密钥、模型都从环境变量读，**不要写进任何文件**：
 *
 *   $env:NF_LIVE_BASE  = 'https://example.com/v1'
 *   $env:NF_LIVE_KEY   = '<key>'
 *   $env:NF_LIVE_MODEL = '<model>'
 *   $env:NF_LIVE_EFFORT = 'low'          # 思考型模型建议设：思考量从上千 token 降到几十
 *
 *   node scripts/live-test.mjs auto     # 全自动：点子 → 完本 → 导出
 *   node scripts/live-test.mjs guided   # 审核式：提问 → 方向 → 逐关确认，其中一次打回重做
 *
 * 可选：--chapters 3（全书章数） --words 900（每章字数） --seed "你的点子"
 * 产物留在 .tmp/live/<时间>-<场景>/ 下，方便事后读稿、看地图。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULTS } from '../index.js'
import { collectBook, readBookMeta, scaffoldBook, targetChapters, writeBookMeta } from '../lib/book.js'
import { exportBook } from '../lib/export.js'
import { createLlm } from '../lib/llm.js'
import { listPending } from '../lib/pending.js'
import { Forge } from '../lib/pipeline.js'
import { stageOf } from '../lib/stage.js'
import { describeStep } from '../lib/tools.js'
import { readFacts, readMap } from '../lib/world.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BASE = String(process.env.NF_LIVE_BASE ?? '').replace(/\/+$/u, '')
const KEY = String(process.env.NF_LIVE_KEY ?? '')
const MODEL = String(process.env.NF_LIVE_MODEL ?? '')
// 思考型模型（MiniMax M 系列等）：把这些参数打开，思考会从「几千上万字」降到几十字。
// 实测 MiniMax-M3.1-Flash：reasoning_effort=low 时 reasoning_tokens 从 3 位数以上降到 10 左右。
const EFFORT = String(process.env.NF_LIVE_EFFORT ?? '')
// 可选：给这次实跑灌一份「作者的写法」（文件路径），用来验证文风档案真的进了提示词
const STYLE_FILE = String(process.env.NF_LIVE_STYLE ?? '')
// 可选：书级 tuning，JSON。例如 {"seam_gate":"block"} 打开接缝硬门
const TUNING = (() => {
  const raw = String(process.env.NF_LIVE_TUNING ?? '')
  if (raw.length === 0) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
})()
const EXTRA = (() => {
  const raw = String(process.env.NF_LIVE_BODY ?? '')
  if (raw.length === 0) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
})()
if (!BASE || !KEY || !MODEL) {
  console.error('需要环境变量 NF_LIVE_BASE / NF_LIVE_KEY / NF_LIVE_MODEL（见文件头的用法）。')
  process.exit(2)
}

const argv = process.argv.slice(2)
const scenario = argv[0] === 'guided' ? 'guided' : 'auto'
const flag = (name, fallback) => {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
}
const CHAPTERS = Math.max(2, Number(flag('chapters', 3)) || 3)
const WORDS = Math.max(400, Number(flag('words', 900)) || 900)
const SEED = String(flag('seed', '边境小城的驿卒捡到一封没有收信人的军报，三个国家都想要它。'))

const results = []
function check(name, condition, detail = '') {
  const ok = Boolean(condition)
  results.push({ name, ok, detail })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
  return ok
}

/* ------------------------------------------------------------- 模型适配 */

const stats = { calls: 0, ms: 0, tokensIn: 0, tokensOut: 0, byLabel: {} }

/** 把 OpenAI 兼容的 chat/completions 包成宿主 llm.stream 的形状（非流式，一次性吐完）。 */
async function* stream(options) {
  const messages = []
  if (options.system) messages.push({ role: 'system', content: options.system })
  for (const message of options.messages ?? []) {
    messages.push({ role: message.role, content: (message.content ?? []).map(part => part.text ?? '').join('') })
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout: 模型 300 秒没有返回')), 300_000)
  const onAbort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener?.('abort', onAbort, { once: true })
  const started = Date.now()
  let response
  try {
    response = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
      body: JSON.stringify({
        model: options.model,
        messages,
        ...(Number(options.maxTokens) > 0 ? { max_tokens: Number(options.maxTokens) } : {}),
        ...(Number.isFinite(options.temperature) ? { temperature: Math.min(1, Math.max(0.01, options.temperature)) } : {}),
        ...(EFFORT.length > 0 ? { reasoning_effort: EFFORT } : {}),
        ...EXTRA,
      }),
      signal: controller.signal,
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new Error(`network: ${error?.message ?? error}`)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener?.('abort', onAbort)
  }
  const raw = await response.text()
  if (!response.ok) throw new Error(`${response.status} ${raw.slice(0, 300)}`)
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error(`network: 接口返回的不是 JSON：${raw.slice(0, 200)}`)
  }
  const choice = data.choices?.[0]
  if (!choice) throw new Error(`LLM_FAILED: 接口没有返回内容：${raw.slice(0, 300)}`)
  const text = String(choice.message?.content ?? '')
  const usage = { inputTokens: Number(data.usage?.prompt_tokens) || 0, outputTokens: Number(data.usage?.completion_tokens) || 0 }
  stats.calls += 1
  stats.ms += Date.now() - started
  stats.tokensIn += usage.inputTokens
  stats.tokensOut += usage.outputTokens
  if (choice.message?.reasoning_content) yield { type: 'reasoning-delta', text: String(choice.message.reasoning_content) }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: choice.finish_reason === 'length' ? 'length' : 'stop' } }
}

function createForge(extra = {}) {
  const ctx = { llm: { stream } }
  const config = { ...DEFAULTS, provider: 'live', model: MODEL, maxChaptersPerCall: 3, ...extra }
  const llm = createLlm(ctx, config, message => {
    const match = /^([\w./-]+): live\/\S+ (\d+)ms text=(\d+) reasoning=(\d+)/u.exec(message)
    if (match) {
      const label = match[1].replace(/-ch\d+/u, '').replace(/\/retry$/u, '+重试')
      stats.byLabel[label] = (stats.byLabel[label] ?? 0) + 1
      console.log(`      · ${match[1]} ${(Number(match[2]) / 1000).toFixed(1)}s 正文 ${match[3]} 字${Number(match[4]) > 0 ? `，思考 ${match[4]} 字` : ''}`)
    } else if (/重试|回退|失败/u.test(message)) {
      console.log(`      ! ${message}`)
    }
  })
  llm.setUsageHook((entry, exec) => {
    const dir = exec?.bookDir
    if (!dir) return
    void mkdir(join(dir, 'ledger'), { recursive: true })
      .then(() => appendFile(join(dir, 'ledger', 'usage.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8'))
      .catch(() => {})
  })
  return new Forge({ ctx, config, llm })
}

/* ------------------------------------------------------------- 工具 */

const stamp = new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)
const dir = join(ROOT, '.tmp', 'live', `${stamp}-${scenario}`)
// 「最近打开的书」别记进作者真实的列表
process.env.DSH_HOME = join(ROOT, '.tmp', 'live', '.dsh-home')
const exec = { bookDir: dir }
const t0 = Date.now()
const clock = () => `${String(Math.floor((Date.now() - t0) / 60000)).padStart(2, '0')}:${String(Math.floor(((Date.now() - t0) % 60000) / 1000)).padStart(2, '0')}`
const onStep = step => {
  const text = describeStep(step)
  if (text) console.log(`  [${clock()}] ${text}`)
}

async function report(forge) {
  const book = await collectBook(dir, { includeBibleBody: true, includeVersionText: true })
  const stage = await stageOf(dir, book)
  const total = targetChapters(book.meta)
  console.log(`\n── 结果（${clock()}）`)
  console.log(`书名：《${book.meta.title}》 · ${book.meta.genre} · ${book.meta.style}`)
  console.log(`一句话：${book.idea?.data?.logline ?? '（无）'}`)
  console.log(`主题：${book.idea?.data?.theme ?? '（无）'}`)
  if (Array.isArray(book.idea?.data?.assumptions)) for (const item of book.idea.data.assumptions.slice(0, 4)) console.log(`  假设：${item}`)
  console.log(`章位表：${(book.arc?.segments ?? []).map(segment => `${segment.name}(${segment.from}–${segment.to})`).join(' / ') || '（无）'}`)
  const folders = {}
  for (const card of book.bible) folders[card.folder] = (folders[card.folder] ?? 0) + 1
  console.log(`设定卡：${Object.entries(folders).map(([folder, count]) => `${folder} ${count}`).join(' · ')}`)
  for (const card of book.bible.filter(item => item.folder === 'factions')) console.log(`  势力：${card.data.name}（${card.data.type}）驻地 ${card.data.seat || '—'} 关系 ${(card.data.relations ?? []).length}`)
  for (const card of book.bible.filter(item => item.folder === 'locations' && item.data.type === 'region')) {
    console.log(`  板块：${card.data.name} · ${card.data.terrain} · ${card.data.size} · 归 ${card.data.faction || '无主'} · 邻接 ${(card.data.adjacent ?? []).join(' ; ') || '—'}`)
  }
  const map = await readMap(dir)
  console.log(`地图：${map ? `${map.regions.length} 块板块 · ${map.sites.length} 处据点 · ${map.roads.length} 条通路 → ${join(dir, 'bible', 'map', 'map.svg')}` : '（无）'}`)
  for (const chapter of book.chapters) {
    const review = chapter.versions.length > 0 ? await forge.readLatestReview(dir, chapter.n) : null
    console.log(`  第${chapter.n}章「${chapter.title}」${chapter.hasMain ? '定稿' : '未定稿'} · ${chapter.words} 字 · ${chapter.versions.length} 版 · 审校 ${review?.overall ?? '—'}`)
  }
  const facts = await readFacts(dir)
  console.log(`设定变更：${facts.length} 条${facts.length > 0 ? `（${facts.slice(0, 4).map(entry => `${entry.card}.${entry.field}→${entry.to || '∅'}`).join('，')}）` : ''}`)
  const health = await forge.health(dir)
  console.log(`体检：${health.ok ? '通过' : `${health.blocking} 条必须修`}，共 ${health.findings.length} 条`)
  for (const finding of health.findings.slice(0, 6)) console.log(`  [${finding.severity}] ${finding.scope} ${finding.message}`)
  console.log(`模型调用：${stats.calls} 次 · 输入 ${stats.tokensIn} tok · 输出 ${stats.tokensOut} tok · 累计等待 ${(stats.ms / 1000).toFixed(0)}s`)
  console.log(`  按用途：${Object.entries(stats.byLabel).map(([label, count]) => `${label}×${count}`).join(' ')}`)
  console.log(`目录：${dir}`)
  return { book, stage, total, map, facts, health }
}

/* ------------------------------------------------------------- 场景 */

async function runAuto() {
  console.log(`场景：全自动 · ${CHAPTERS} 章 × ${WORDS} 字 · 模型 ${MODEL}\n点子：${SEED}\n`)
  await scaffoldBook({ dir, title: '新书', premise: SEED, targetWords: CHAPTERS * WORDS, chapterWords: WORDS, chapterCount: CHAPTERS, mode: 'auto', titlePending: true })
  const meta = await readBookMeta(dir)
  meta.batch = { ...meta.batch, size: Math.min(3, CHAPTERS) }
  if (TUNING) {
    meta.tuning = { ...(meta.tuning ?? {}), ...TUNING }
    console.log(`已设置书级 tuning：${JSON.stringify(TUNING)}\n`)
  }
  await writeBookMeta(dir, meta)
  const forge = createForge()
  let outcome = null
  if (STYLE_FILE) {
    const { readFile: readStyleFile } = await import("node:fs/promises")
    const styleText = await readStyleFile(STYLE_FILE, "utf8")
    await forge.saveStyle(dir, styleText)
    console.log(`已灌入作者的写法：${styleText.trim().length} 字\n`)
  }
  for (let round = 1; round <= CHAPTERS + 4; round += 1) {
    console.log(`第 ${round} 次「下一步」`)
    outcome = await forge.autopilot(dir, { chapters: 3, exec, onStep })
    if (outcome.complete) break
    if (outcome.blocked) {
      console.log(`  ⛔ 停在 ${outcome.blocked.phase}${outcome.blocked.chapter ? ` 第 ${outcome.blocked.chapter} 章` : ''}：${outcome.blocked.message ?? (outcome.blocked.reasons ?? []).join('；')}`)
      // 真模型偶尔会有一次不合格的输出：允许重跑一次，看断点续跑是否成立
      if (round >= CHAPTERS + 2) break
    }
    if (outcome.paused) break
  }
  const { book, stage, total, map } = await report(forge)
  check('走到了完本', outcome?.complete === true && stage.stage === 'done', outcome?.blocked ? JSON.stringify(outcome.blocked) : '')
  check('全自动没有停下来等确认', outcome?.paused === null && (await listPending(dir)).length === 0)
  check('书名、题材、文风都定下来了', !book.meta.title_pending && book.meta.genre !== '待定' && book.meta.style !== '待定', `${book.meta.title} / ${book.meta.genre}`)
  check('故事核九项齐全', ['logline', 'theme', 'protagonist', 'want', 'obstacle', 'stakes', 'ending_tone', 'hook'].every(key => String(book.idea?.data?.[key] ?? '').length > 0))
  check('章位表覆盖全书', book.arc?.segments?.[0]?.from === 1 && book.arc.segments[book.arc.segments.length - 1].to === total)
  const folders = new Set(book.bible.map(card => card.folder))
  check('设定：人物、势力、地点、情节线、伏笔都有', ['characters', 'factions', 'locations', 'plotlines', 'foreshadowings'].every(folder => folders.has(folder)), [...folders].join(','))
  check('地图：至少两块板块且连通', Boolean(map) && map.regions.length >= 2 && map.roads.length >= map.regions.length - 1, map ? `${map.regions.length} 块 / ${map.roads.length} 条路` : '')
  check(`${total} 章全部定稿`, book.chapters.filter(chapter => chapter.hasMain).length === total)
  check('每章字数不低于目标的六成', book.chapters.every(chapter => chapter.words >= WORDS * 0.6), book.chapters.map(chapter => chapter.words).join(','))
  check('正文里没有思考标签或工作编号', book.chapters.every(chapter => !/<think|\bch\d{3}\b|char\.[a-z]/u.test(chapter.mainText ?? '')))
  check('伏笔都回收了', book.bible.filter(card => card.folder === 'foreshadowings' && card.data.review !== 'pending').every(card => /resolved|已收/u.test(String(card.data.status ?? ''))), book.bible.filter(card => card.folder === 'foreshadowings').map(card => `${card.data.name}:${card.data.status}`).join('，'))
  const exported = await exportBook(await collectBook(dir), { format: 'md' })
  check('导出成书', exported.chapters === total, exported.path)
  // 真书也打一本 epub：几十万字的转义、分卷、目录规模都在这条路上
  const epub = await exportBook(await collectBook(dir), { format: 'epub' })
  check('导出 epub', epub.chapters === total && epub.bytes > 10000, `${Math.round(epub.bytes / 1024)} KB`)
  const usageLines = (await readFile(join(dir, 'ledger', 'usage.jsonl'), 'utf8')).trim().split('\n').length
  check('每次调用都记了账', usageLines === stats.calls, `${usageLines} / ${stats.calls}`)
}

async function runGuided() {
  console.log(`场景：审核式 · ${CHAPTERS} 章 × ${WORDS} 字 · 模型 ${MODEL}\n点子：${SEED}\n`)
  await scaffoldBook({ dir, title: '新书', premise: SEED, targetWords: CHAPTERS * WORDS, chapterWords: WORDS, chapterCount: CHAPTERS, mode: 'review', titlePending: true })
  const meta = await readBookMeta(dir)
  meta.batch = { ...meta.batch, size: Math.min(3, CHAPTERS) }
  await writeBookMeta(dir, meta)
  const forge = createForge()

  const interview = await forge.interview(dir, { exec })
  console.log(`[${clock()}] 提问（${interview.questions.length} 个）。理解：${interview.echo}`)
  for (const question of interview.questions) console.log(`  ${question.id} ${question.question}\n     ${question.options.map((option, index) => `${String.fromCharCode(65 + index)}. ${option}`).join('  ')}`)
  check('提问：3–5 个，每题 2–4 个选项', interview.questions.length >= 3 && interview.questions.length <= 5 && interview.questions.every(question => question.options.length >= 2 && question.options.length <= 4))
  // 模拟作者：每题选第一个选项，最后一题自己写
  const answers = Object.fromEntries(interview.questions.map((question, index) => [question.id, index === interview.questions.length - 1 ? '结局要苦一点，但留一线光' : question.options[0]]))
  await forge.answerInterview(dir, { answers })

  const pitches = await forge.pitch(dir, { exec })
  console.log(`[${clock()}] 三个方向：`)
  for (const direction of pitches.directions) console.log(`  ${direction.id.toUpperCase()}「${direction.title}」${direction.logline}\n     主角：${direction.protagonist}\n     结局：${direction.ending_tone}`)
  check('方向：三个，一句话故事互不相同', pitches.directions.length === 3 && new Set(pitches.directions.map(direction => direction.logline)).size === 3)

  const chosen = await forge.chooseDirection(dir, { pick: 'b', note: '主角要有一个只有他会有的小习惯', exec })
  console.log(`[${clock()}] 故事核：《${chosen.title}》${chosen.core.logline}`)
  check('选定方向后故事核成形', chosen.core.logline.length > 0 && chosen.core.synopsis.length > 50)

  const seen = []
  let rejectedFinalize = false
  let outcome = null
  /** 同一章连续卡住的次数：真模型上再试也是同样结果，及时停下把稿子留给作者看。 */
  const stalls = new Map()
  for (let round = 1; round <= 30; round += 1) {
    outcome = await forge.autopilot(dir, { chapters: 1, exec, onStep })
    if (outcome.complete) break
    if (outcome.blocked) {
      console.log(`  ⛔ ${outcome.blocked.phase}：${outcome.blocked.message ?? (outcome.blocked.reasons ?? []).join('；')}`)
      const key = `${outcome.blocked.phase}#${outcome.blocked.chapter ?? ''}`
      const count = (stalls.get(key) ?? 0) + 1
      stalls.set(key, count)
      if (outcome.blocked.stalled || count >= 2 || round > 26) {
        console.log('     → 同一处已经卡了两轮，停下来把稿子留给作者看')
        break
      }
      continue
    }
    const paused = outcome.paused
    if (!paused) continue
    if (!seen.includes(paused.gate)) seen.push(paused.gate)
    console.log(`  ⏸ [${clock()}] ${paused.title}：${String(paused.message ?? '').slice(0, 120)}`)
    if (paused.gate === 'finalize' && !rejectedFinalize) {
      rejectedFinalize = true
      console.log('     → 打回：结尾再多写一个具体的动作，不要用总结性的话收束')
      await forge.approve(dir, paused.id, { decision: 'reject', note: '结尾再多写一个具体的动作，不要用总结性的话收束', exec })
    } else {
      console.log('     → 采用')
      await forge.approve(dir, paused.id, { decision: 'approve', exec })
    }
  }
  const { book, stage, total } = await report(forge)
  check('四类关口都停下来问过', ['outline', 'world', 'batch', 'finalize'].every(gate => seen.includes(gate)), seen.join(','))
  check('打回定稿后按意见返修出了新版本', rejectedFinalize && book.chapters.some(chapter => chapter.versions.some(version => version.source === 'fix')), book.chapters.map(chapter => chapter.versions.map(version => version.source).join('+')).join(' | '))
  check('走到了完本', outcome?.complete === true && stage.stage === 'done')
  check(`${total} 章全部定稿`, book.chapters.filter(chapter => chapter.hasMain).length === total)
  check('每章字数不低于目标的六成', book.chapters.every(chapter => chapter.words >= WORDS * 0.6), book.chapters.map(chapter => chapter.words).join(','))
  const open = await listPending(dir)
  check('剩下的待确认只可能是设定变更', open.every(item => item.gate === 'facts'), open.map(item => item.gate).join(','))
}

try {
  await mkdir(dir, { recursive: true })
  if (scenario === 'guided') await runGuided()
  else await runAuto()
} catch (error) {
  check('场景没有异常中断', false, error?.stack ?? String(error))
}
const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过 · 用时 ${clock()}`)
if (failed.length > 0) process.exitCode = 1
