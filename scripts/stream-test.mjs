/**
 * 流式正文观测自检（0.73 打磨）：
 *   - llm-live 不进事件时间线/落盘快照；Run.live 只存在于内存读视图；
 *   - 增量预览按 index 组装、剥思考、与最终返回文本一致；
 *   - 新 attempt 替换旧预览，重试/回退不串稿；
 *   - 取消/结束/重启后不残留过程稿。
 *
 *   node scripts/stream-test.mjs
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLlm } from '../lib/llm.js'
import { RunManager, liveLabelInfo } from '../lib/runs.js'

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const base = await mkdtemp(join(tmpdir(), 'novel-forge-stream-'))

try {
  /* ---------------------------------------------- label 映射 */
  check('label 映射：write-ch012 → 初稿第 12 章', liveLabelInfo('write-ch012').kind === 'draft' && liveLabelInfo('write-ch012').chapter === 12)
  check('label 映射：/retry 仍属同一章/同一阶段', liveLabelInfo('revise-ch003/retry').kind === 'revise' && liveLabelInfo('revise-ch003/retry').chapter === 3 && liveLabelInfo('revise-ch003/retry').retry === true)
  check('label 映射：不认识的 review 不当成正文', liveLabelInfo('review-ch003').kind === 'text' && liveLabelInfo('review-ch003').chapter === null)

  /* ---------------------------------------------- RunManager.live 瞬态边界 */
  const dir = join(base, 'book')
  const runs = new RunManager()
  const run = runs.start({ bookDir: dir, source: 'tool', action: 'autopilot', label: '自动连载' })
  runs.event(run.id, { type: 'llm-start', label: 'write-ch002', attemptId: 'a1', provider: 'fake', model: 'm1', at: 100 })
  check('llm-start 建立空预览，标明章号/阶段', run.live?.text === '' && run.live?.chapter === 2 && run.live?.kind === 'draft' && run.live?.state === 'streaming', JSON.stringify(run.live))
  const seqBefore = run.seq
  const eventsBefore = run.events.length
  runs.event(run.id, { type: 'llm-live', attemptId: 'a1', label: 'write-ch002', text: '风雨', chars: 2, state: 'streaming', at: 200 })
  check('llm-live 更新 live 文本/字数', run.live?.text === '风雨' && run.live?.chars === 2, JSON.stringify(run.live))
  check('llm-live 不进 events、不占 seq', run.seq === seqBefore && run.events.length === eventsBefore && !run.events.some(event => event.type === 'llm-live'))
  const midRead = await runs.read(dir, run.id, 0)
  check('内存 read 返回 live；list 不带 live', midRead.run?.live?.text === '风雨' && !('live' in (await runs.list(dir)).runs[0]))

  // 新 attempt：整条预览替换；旧 attempt 迟到的 delta 被忽略
  runs.event(run.id, { type: 'llm-start', label: 'write-ch002/retry', attemptId: 'a2', provider: 'fake', model: 'm2', at: 300 })
  runs.event(run.id, { type: 'llm-live', attemptId: 'a1', label: 'write-ch002', text: '旧尝试的文字', chars: 6, state: 'streaming', at: 310 })
  check('新 attempt 清空旧预览；旧 attempt 的 delta 不能写回', run.live?.attemptId === 'a2' && run.live?.text === '' && run.live?.retry === true, JSON.stringify(run.live))
  runs.event(run.id, { type: 'llm-live', attemptId: 'a2', label: 'write-ch002/retry', text: '完整正文', chars: 4, state: 'done', at: 400 })
  check('新 attempt 接收自己的正文', run.live?.text === '完整正文' && run.live?.state === 'done')

  runs.finish(run.id, { status: 'done', result: { ok: true } })
  check('run.finish 清空 live', run.live === null)
  await runs.flush(run.id)
  const snapshotRaw = await readFile(join(dir, 'ledger', 'runs', `${run.id}.json`), 'utf8')
  check('落盘快照不含实时正文/live 字段', !snapshotRaw.includes('完整正文') && !snapshotRaw.includes('"live"'))
  const afterDisk = await runs.read(dir, run.id, 0)
  check('结束后/换实例读回没有 live', !afterDisk.run.live)
  const fresh = new RunManager()
  check('新 RunManager 从快照读回也没有 live', !(await fresh.read(dir, run.id, 0)).run.live)

  /* ---------------------------------------------- createLlm 实时输出（慢流） */
  const parts = ['<thi', 'nk>秘密思考</think>风', '雨', '停了。']
  const liveRuns = new RunManager()
  const llm = createLlm(
    {
      llm: {
        stream: async function* () {
          for (const part of parts) {
            await sleep(520)
            yield { type: 'text-delta', index: 0, text: part }
          }
          yield { type: 'text-delta', index: 1, text: '（第二块）' }
          yield { type: 'usage', usage: { inputTokens: 9, outputTokens: 8 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    },
    { provider: 'fake', model: 'fake-1', retryDelaysMs: [] },
    () => {},
  )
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
  await sleep(1200)
  const partial = live.live
  check('模型返回前 live 有中间文本且来自首个 attempt', Boolean(partial?.text) && partial.text.includes('风') && partial.state === 'streaming' && partial.chapter === 2, JSON.stringify(partial && { text: partial.text, state: partial.state, chapter: partial.chapter }))
  check('实时预览不泄露思考块/半截标签', !String(partial?.text ?? '').includes('秘密思考') && !String(partial?.text ?? '').includes('<thi'), JSON.stringify(partial?.text))
  const completed = await pending
  check('返回完整正文（按 index 排序）', completed.text === '风雨停了。（第二块）', JSON.stringify(completed.text))
  check('最终 live 与返回文本一致', live.live?.text === completed.text && live.live?.state === 'done', JSON.stringify(live.live && { text: live.live.text, state: live.live.state }))
  check('live 事件不进入时间线，也不是 llm-end 的文本', !live.events.some(event => event.type === 'llm-live') && !JSON.stringify(live.events).includes('风雨停了'))
  liveRuns.finish(live.id, { status: 'done' })
  await liveRuns.flush(live.id)

  /* ---------------------------------------------- 重试/回退：新 attempt 重置 */
  const retryEvents = []
  let calls = 0
  const retryLlm = createLlm(
    {
      llm: {
        stream: async function* () {
          calls += 1
          if (calls === 1) {
            yield { type: 'text-delta', index: 0, text: '第一版半截' }
            yield { type: 'finish', reason: { kind: 'length' } }
          } else {
            yield { type: 'text-delta', index: 0, text: '第二版完整' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          }
        },
      },
    },
    { provider: 'fake', model: 'fake-1', retryDelaysMs: [] },
    () => {},
  )
  const retryRuns = new RunManager()
  retryLlm.setEventHook((event, exec) => {
    if (!exec?.runId) return
    if (event.type === 'llm-live') retryEvents.push(event)
    retryRuns.event(exec.runId, event)
  })
  const retryRun = retryRuns.start({ bookDir: dir, source: 'tool', label: '写正文（重试）' })
  const retryResult = await retryLlm.complete({
    system: 's',
    user: 'u',
    maxTokens: 512,
    exec: { runId: retryRun.id, signal: retryRun.controller.signal },
    signal: retryRun.controller.signal,
    label: 'write-ch004',
  })
  const liveCommits = retryEvents.filter(event => event.state === 'done')
  const attempts = [...new Set(retryEvents.map(event => event.attemptId))]
  check('截断后自动重试：真实调用两次', calls === 2)
  check('两次尝试有不同 attemptId，最终只采用第二版', attempts.length === 2 && retryResult.text === '第二版完整' && retryRun.live?.text === '第二版完整', JSON.stringify({ attempts, text: retryRun.live?.text }))
  check('第一版没有被拼接进第二版（无“半截”）', !String(retryRun.live?.text ?? '').includes('半截') && liveCommits.length >= 2)
  retryRuns.finish(retryRun.id, { status: 'done' })
  await retryRuns.flush(retryRun.id)
} finally {
  await rm(base, { recursive: true, force: true })
}

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
