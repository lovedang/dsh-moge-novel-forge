/**
 * 运行观测基础自检（Phase 0）：
 *   - RunManager 事件/current/增量/取消/内存与落盘历史；
 *   - createLlm 的 llm-start / llm-progress / llm-end 事件与通过 run 中止；
 *   - 快照恢复时把上次的 running 当成 interrupted。
 *
 *   node scripts/run-test.mjs
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLlm } from '../lib/llm.js'
import { RunManager } from '../lib/runs.js'

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const base = await mkdtemp(join(tmpdir(), 'novel-forge-runs-'))

try {
  /* ---------------------------------------------------- RunManager 基础 */
  const dir = join(base, 'book')
  const runs = new RunManager()
  const run = runs.start({ bookDir: dir, source: 'tool', action: 'autopilot', label: '自动连载' })
  runs.step(run.id, { step: 'write', chapter: 1, text: '写 ch001：1200 字' })
  runs.event(run.id, { type: 'phase-start', phase: 'write', chapter: 1 })
  runs.event(run.id, { type: 'llm-start', label: 'write-ch001', provider: 'fake', model: 'fake-1' })
  runs.event(run.id, { type: 'llm-progress', label: 'write-ch001', chars: 321, reasoningChars: 12 })
  check('事件带递增 seq', run.seq >= 5 && run.events.every((event, index) => index === 0 || event.seq > run.events[index - 1].seq))
  check('llm-progress 更新 current.llm.chars', run.current?.llm?.chars === 321 && run.current?.llm?.reasoningChars === 12, JSON.stringify(run.current))
  check('step 事件留在 steps 里，且带可读 text', run.steps.length === 1 && run.steps[0].text.includes('写 ch001'))
  const midSeq = run.seq
  const beforeFinish = await runs.read(dir, run.id, midSeq)
  check('没有新事件时增量返回空数组', beforeFinish.events.length === 0 && beforeFinish.run?.status === 'running')
  runs.finish(run.id, { status: 'done', result: { text: '已完成' } })
  check('finish 清空 current 并结束事件', run.current === null && run.status === 'done' && run.events.at(-1)?.type === 'run-end')
  const sinceMid = await runs.read(dir, run.id, midSeq)
  check('since 过滤只返回之后的事件', sinceMid.events.length === 1 && sinceMid.events[0].type === 'run-end', `events=${sinceMid.events.length}`)
  await runs.flush(run.id)
  const snapshotPath = join(dir, 'ledger', 'runs', `${run.id}.json`)
  const snapshot = JSON.parse(await readFile(snapshotPath, 'utf8'))
  check('快照落盘包含步骤与事件', Array.isArray(snapshot.steps) && snapshot.steps.length === 1 && snapshot.events.some(event => event.type === 'llm-progress'))
  check('快照不包含 AbortController 等活对象', !('controller' in snapshot) && !('persistChain' in snapshot))

  const fresh = new RunManager()
  const listed = (await fresh.list(dir)).runs
  check('新 RunManager 能从快照 list 出已完成 run', listed.length === 1 && listed[0].id === run.id && listed[0].status === 'done' && listed[0].lastStep?.text?.includes('写 ch001'))
  const fromDisk = await fresh.read(dir, run.id, 0)
  check('新 RunManager 能从快照读回事件', fromDisk.events.length >= 5 && fromDisk.run?.id === run.id)
  check('非法 id 不能读到目录外的内容', (await fresh.read(dir, '../book', 0)).run === null)

  const interruptedPath = join(dir, 'ledger', 'runs', 'rinterrupted.json')
  await writeFile(
    interruptedPath,
    JSON.stringify({ ...snapshot, id: 'rinterrupted', status: 'running', label: '上次写正文', current: { phase: 'write', chapter: 2 }, finishedAt: null }),
    'utf8',
  )
  const interrupted = (await fresh.list(dir)).runs.find(item => item.id === 'rinterrupted')
  check('快照里停在 running 的 run 被当作 interrupted（不可取消）', interrupted?.status === 'interrupted' && !interrupted?.current && String(interrupted?.error).includes('打断'), interrupted?.status ?? '')
  const noCancel = fresh.cancel('rinterrupted')
  check('磁盘上的 interrupted run 不能取消', noCancel.ok === false)

  /* ---------------------------------------------------- LLM 进度与取消 */
  const streamDelay = 70
  const makeStream = () => async function* stream() {
    for (const part of ['风', '雨', '停', '了', '。']) {
      await sleep(streamDelay)
      yield { type: 'text-delta', index: 0, text: part }
    }
    yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 5 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const fakeCtx = { llm: { stream: makeStream() } }
  const llm = createLlm(fakeCtx, { provider: 'fake', model: 'fake-1', retryDelaysMs: [] }, () => {})
  const liveRuns = new RunManager()
  llm.setEventHook((event, exec) => {
    if (exec?.runId) liveRuns.event(exec.runId, event)
  })
  const live = liveRuns.start({ bookDir: dir, source: 'tool', label: '写正文' })
  const pending = llm.complete({
    system: 's',
    user: 'u',
    exec: { runId: live.id, signal: live.controller.signal },
    signal: live.controller.signal,
    label: 'write-ch002',
  })
  await sleep(150)
  const midpointTypes = live.events.map(event => event.type)
  check('模型返回前已有 llm-start 与 llm-progress', midpointTypes.includes('llm-start') && midpointTypes.includes('llm-progress') && !midpointTypes.includes('llm-end'), midpointTypes.join(','))
  check('返回前 current.llm 已经记录已收字数（小于最终值）', live.current?.llm?.chars > 0 && live.current.llm.chars < 5 && live.current?.llm?.model === 'fake-1', JSON.stringify(live.current?.llm))
  const completed = await pending
  check('模型调用完成，返回完整正文', completed.text === '风雨停了。' && completed.provider === 'fake')
  const doneTypes = live.events.map(event => event.type)
  check('llm-end 在 llm-progress 之后且记录字符/用量', doneTypes.indexOf('llm-end') > doneTypes.indexOf('llm-progress') && live.events.at(-1)?.type === 'llm-end' && live.events.at(-1)?.chars === 5 && Boolean(live.events.at(-1)?.usage), `chars=${live.events.at(-1)?.chars}`)
  check('llm-end 后 current.llm 被清空', !live.current?.llm)
  liveRuns.finish(live.id, { status: 'done' })

  // 中途取消：流仍然每 70ms 吐一块，取消后 llm 必须抛 ABORTED 并发出失败的 llm-end
  const live2 = liveRuns.start({ bookDir: dir, source: 'tool', label: '写正文（取消）' })
  const pending2 = llm.complete({
    system: 's',
    user: 'u',
    exec: { runId: live2.id, signal: live2.controller.signal },
    signal: live2.controller.signal,
    label: 'write-ch003',
  }).then(
    value => ({ ok: true, value }),
    error => ({ ok: false, code: error?.code ?? '', message: String(error?.message ?? error) }),
  )
  await sleep(90)
  const cancelResult = liveRuns.cancel(live2.id)
  const outcome = await pending2
  check('RunManager.cancel 返回 cancelling 并中止 signal', cancelResult.ok === true && live2.controller.signal.aborted)
  check('被取消的模型调用以 ABORTED 结束', outcome.ok === false && outcome.code === 'ABORTED', JSON.stringify(outcome))
  const abortEnd = live2.events.findLast(event => event.type === 'llm-end')
  check('取消也会发出 ok=false 的 llm-end', abortEnd?.ok === false && abortEnd?.code === 'ABORTED', JSON.stringify(abortEnd && { ok: abortEnd.ok, code: abortEnd.code }))
  liveRuns.finish(live2.id, { status: 'cancelled', error: '已取消' })
  check('取消后状态收敛、current 清空', live2.status === 'cancelled' && !live2.current && live2.events.at(-1)?.type === 'run-end')
} finally {
  await rm(base, { recursive: true, force: true })
}

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
