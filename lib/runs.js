/**
 * 墨阁 · 运行观测（Phase 0）
 *
 * 所有长动作——面板任务、对话里的工具调用——都登记成同一个 Run，
 * 有自己的 id、来源、当前阶段/模型调用、事件时间线和可取消的 AbortController。
 * 面板通过 `/runs`、`/run?id=&since=` 读取；不再只把"已完成的业务步骤"当进度。
 *
 * 事件：
 *   run-start / run-end
 *   phase-start / phase-done          （write / review / plan / revise / finalize ...）
 *   llm-start / llm-progress / llm-end
 *   step                              （业务完成步骤，保留旧 steps 语义）
 *   log
 *
 * 内存保留最近 MAX_EVENTS 条事件；快照落 `ledger/runs/<id>.json`（节流）。
 * 应用重启后快照里的 running 会被当作 interrupted 展示——没有活的 AbortController，不能取消。
 */
import { readdir, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readTextOr, writeTextAtomic } from './util.js'

export const RUNS_DIR = join('ledger', 'runs')
const MAX_MEMORY_RUNS = 40
const MAX_EVENTS = 600
const PERSISTED_EVENTS = 220
const MAX_STEPS = 200
const KEEP_SNAPSHOTS = 30
const PERSIST_MS = 800
/** 实时预览只是瞬态观测：每次模型尝试最多保留 256K 字符，绝不写入 events/快照。 */
const MAX_LIVE_CHARS = 256 * 1024

function keyOf(dir) {
  const value = resolve(String(dir ?? ''))
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function newId() {
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

function safeId(id) {
  return /^[A-Za-z0-9_-]{1,80}$/u.test(String(id ?? '')) ? String(id) : ''
}

function pathOf(dir, id) {
  return join(dir, RUNS_DIR, `${safeId(id)}.json`)
}

function friendlyId(value) {
  return value && typeof value === 'object' ? String(value.id ?? '') : ''
}

/**
 * 把内部调用 label 映射成 UI 能看懂的“正在做什么”。
 * 只读识别；不认识的一律当普通输出（kind='text'），不影响调用本身。
 */
export function liveLabelInfo(label) {
  const raw = String(label ?? '')
  const head = raw.split('/')[0]
  const match = /^(write|repair|revise|expand|trim)-ch(\d+)$/u.exec(head)
  if (!match) return { kind: 'text', chapter: null, retry: raw.includes('/') }
  const kind = { write: 'draft', repair: 'repair', revise: 'revise', expand: 'expand', trim: 'trim' }[match[1]]
  return { kind, chapter: Number(match[2]), retry: raw.includes('/') }
}

export class RunManager {
  constructor({ log = () => {} } = {}) {
    this.runs = new Map()
    this.log = log
  }

  /**
   * 建一个 run。id 可指定（面板任务沿用 job.id）；同一 id 重复 start 返回已有的。
   * controller 可传入外部共享的 AbortController（面板任务），否则自己建一个。
   */
  start({ id, bookDir, source = 'panel', action = 'run', label = '', controller, startedAt } = {}) {
    if (!bookDir) throw new Error('RunManager.start: 缺少 bookDir')
    const givenId = id ? String(id) : ''
    if (givenId && this.runs.has(givenId)) return this.runs.get(givenId)
    const run = {
      id: givenId || newId(),
      bookDir: String(bookDir),
      source: String(source),
      action: String(action || 'run'),
      label: String(label || action || '任务'),
      status: 'running',
      cancelling: false,
      startedAt: Number(startedAt) || Date.now(),
      updatedAt: Number(startedAt) || Date.now(),
      finishedAt: null,
      controller: controller ?? new AbortController(),
      events: [],
      seq: 0,
      steps: [],
      current: null,
      live: null,
      result: null,
      error: null,
      journaledAt: 0,
      persistChain: Promise.resolve(),
    }
    this.runs.set(run.id, run)
    this._pruneMemory()
    this.event(run.id, { type: 'run-start', label: run.label, source: run.source, action: run.action, startedAt: run.startedAt })
    return run
  }

  get(runId) {
    return this.runs.get(String(runId ?? '')) ?? null
  }

  activeFor(bookDir) {
    const key = keyOf(bookDir)
    return (
      [...this.runs.values()]
        .filter(run => run.status === 'running' && keyOf(run.bookDir) === key)
        .sort((a, b) => b.startedAt - a.startedAt)[0] ?? null
    )
  }

  /** 记事件并更新 current；返回带 seq/at 的事件。 */
  event(runId, event) {
    const run = this.runs.get(String(runId ?? ''))
    if (!run || !event || typeof event !== 'object') return null
    // llm-live 是节流后的正文实时预览：进瞬态 live 缓冲，不进时间线/快照，也不占事件序号。
    if (event.type === 'llm-live') {
      this._applyLive(run, event)
      return null
    }
    const at = Number(event.at) || Date.now()
    run.seq += 1
    const payload = { ...event, seq: run.seq, at }
    run.events.push(payload)
    if (run.events.length > MAX_EVENTS) run.events.splice(0, run.events.length - MAX_EVENTS)
    run.updatedAt = at
    this._apply(run, payload)
    if (run.status === 'running') this._persist(run, false)
    return payload
  }

  /** 更新某次 run 的瞬态预览；新的 attemptId 会整体替换旧预览，避免重试串稿。 */
  _applyLive(run, event) {
    if (!run || run.status !== 'running') return
    const attemptId = String(event.attemptId ?? '')
    if (!attemptId) return
    const at = Number(event.at) || Date.now()
    let live = run.live
    if (!live || live.attemptId !== attemptId) {
      // 已有更新的一次尝试时，迟到的旧 attempt 增量一律丢弃；只有明确的 llm-start 才能开新预览。
      if (live && !event.newAttempt) return
      const info = liveLabelInfo(event.label)
      live = run.live = {
        attemptId,
        label: String(event.label ?? ''),
        kind: info.kind,
        chapter: info.chapter,
        retry: Boolean(info.retry),
        text: '',
        chars: 0,
        state: 'streaming',
        startedAt: at,
        updatedAt: at,
        truncated: false,
      }
    }
    if (event.text !== undefined) {
      const raw = String(event.text ?? '')
      const cut = raw.length > MAX_LIVE_CHARS
      live.text = cut ? raw.slice(-MAX_LIVE_CHARS) : raw
      live.chars = raw.length
      live.truncated = cut
    }
    if (event.state) live.state = String(event.state)
    live.updatedAt = at
    run.updatedAt = at
  }

  /** 业务步骤（旧 emit 的 step）；text 可选，客户端可直接显示。 */
  step(runId, step) {
    const run = this.runs.get(String(runId ?? ''))
    if (!run || !step || typeof step !== 'object') return null
    const at = Number(step.at) || Date.now()
    const payload = { ...step, type: 'step', at }
    const recorded = this.event(run.id, payload)
    if (recorded) {
      run.steps.push(recorded)
      if (run.steps.length > MAX_STEPS) run.steps.splice(0, run.steps.length - MAX_STEPS)
    }
    return recorded
  }

  finish(runId, { status = 'done', result = null, error = null } = {}) {
    const run = this.runs.get(String(runId ?? ''))
    if (!run) return null
    if (run.status !== 'running') return this.view(run, { compact: true })
    run.status = String(status)
    run.cancelling = false
    run.finishedAt = Date.now()
    run.updatedAt = run.finishedAt
    run.current = null
    run.live = null
    run.result = result ?? null
    run.error = error == null ? null : String(error)
    this.event(run.id, { type: 'run-end', status: run.status, error: run.error })
    this._persist(run, true)
    void this._pruneSnapshots(run.bookDir)
    return this.view(run, { compact: true })
  }

  cancel(runId, { bookDir } = {}) {
    const run = this.runs.get(String(runId ?? ''))
    if (!run) return { ok: false, error: '任务不在了（可能已经结束，或应用重启过）。' }
    if (bookDir && keyOf(bookDir) !== keyOf(run.bookDir)) return { ok: false, error: '这本书里没有这个任务。' }
    if (run.status !== 'running') return { ok: true, status: run.status }
    run.cancelling = true
    this.event(run.id, { type: 'log', message: '作者要求停止任务' })
    try {
      run.controller?.abort?.()
    } catch {
      // 已经中止过
    }
    this._persist(run, true)
    return { ok: true, status: 'cancelling' }
  }

  view(run, { compact = false, withLive = false } = {}) {
    const base = {
      id: run.id,
      bookDir: run.bookDir,
      source: run.source,
      action: run.action,
      label: run.label,
      status: run.status,
      cancelling: Boolean(run.cancelling),
      startedAt: run.startedAt,
      updatedAt: run.updatedAt,
      finishedAt: run.finishedAt ?? null,
      current: run.current ?? null,
      result: run.result ?? null,
      error: run.error ?? null,
      seq: run.seq,
      lastStep: run.steps.length > 0 ? run.steps[run.steps.length - 1] : null,
    }
    // 只有内存里的当前运行读取才带实时正文；_persist/list 都不传 withLive，快照永远不含正文。
    if (withLive && run.live) base.live = run.live
    if (!compact) base.steps = run.steps.slice(-80)
    return base
  }

  async flush(runId) {
    const run = this.runs.get(String(runId ?? ''))
    if (!run) return
    await run.persistChain
  }

  /** 这本书的 run 摘要（内存里的 + 落盘的），按开始时间倒序。 */
  async list(bookDir) {
    const key = keyOf(bookDir)
    const out = []
    const seen = new Set()
    for (const run of this.runs.values()) {
      if (keyOf(run.bookDir) !== key) continue
      out.push(this.view(run, { compact: true }))
      seen.add(run.id)
    }
    const dir = join(bookDir, RUNS_DIR)
    for (const entry of await listNames(dir)) {
      if (!entry.endsWith('.json')) continue
      const id = entry.slice(0, -5)
      if (!safeId(id) || seen.has(id)) continue
      const raw = await readTextOr(join(dir, entry), null)
      if (!raw) continue
      try {
        const data = JSON.parse(raw)
        const view = this._viewFromDisk(data, id)
        if (view) out.push(view)
      } catch {
        // 坏快照跳过
      }
    }
    out.sort((a, b) => Number(b.startedAt) - Number(a.startedAt))
    return { runs: out }
  }

  /** 读一个 run + since 之后的事件；内存里没有就回退落盘快照。 */
  async read(bookDir, runId, since = 0) {
    const id = String(runId ?? '')
    if (!safeId(id)) return { run: null, events: [], seq: 0 }
    const run = this.runs.get(id)
    if (run && keyOf(run.bookDir) === keyOf(bookDir)) {
      return {
        run: this.view(run, { withLive: true }),
        events: run.events.filter(event => event.seq > since),
        seq: run.seq,
      }
    }
    const raw = await readTextOr(pathOf(bookDir, id), null)
    if (!raw) return { run: null, events: [], seq: 0 }
    try {
      const data = JSON.parse(raw)
      if (!data || typeof data !== 'object') return { run: null, events: [], seq: 0 }
      const events = Array.isArray(data.events) ? data.events.filter(event => Number(event.seq) > since) : []
      return { run: this._viewFromDisk(data, id, { compact: false }), events, seq: Number(data.seq) || 0 }
    } catch {
      return { run: null, events: [], seq: 0 }
    }
  }

  _apply(run, event) {
    const current = run.current
    if (event.type === 'phase-start') {
      run.current = {
        phase: String(event.phase ?? ''),
        chapter: event.chapter == null ? null : Number(event.chapter),
        attempt: event.attempt == null ? null : Number(event.attempt),
        from: event.from == null ? null : Number(event.from),
        to: event.to == null ? null : Number(event.to),
        startedAt: event.at,
        llm: current?.llm ?? null,
      }
    } else if (event.type === 'phase-done') {
      const cur = run.current
      if (cur?.phase === event.phase) {
        cur.phase = null
        cur.phaseDoneAt = event.at
      }
      if (run.current && !run.current.phase && !run.current.llm) run.current = null
    } else if (event.type === 'llm-start') {
      run.current = {
        ...(run.current ?? {}),
        llm: {
          label: String(event.label ?? ''),
          provider: String(event.provider ?? ''),
          model: String(event.model ?? ''),
          attemptId: event.attemptId ? String(event.attemptId) : '',
          startedAt: event.at,
          chars: 0,
          reasoningChars: 0,
        },
      }
      if (event.attemptId) {
        this._applyLive(run, {
          label: event.label,
          attemptId: event.attemptId,
          text: '',
          state: 'streaming',
          at: event.at,
          newAttempt: true,
        })
      }
    } else if (event.type === 'llm-progress') {
      const llm = run.current?.llm
      if (llm && (!event.label || llm.label === event.label)) {
        llm.chars = Number(event.chars) || 0
        llm.reasoningChars = Number(event.reasoningChars) || 0
        if (event.attemptId) llm.attemptId = String(event.attemptId)
        llm.at = event.at
      }
    } else if (event.type === 'llm-end') {
      if (run.live && (!event.attemptId || run.live.attemptId === String(event.attemptId))) {
        run.live.state = event.ok ? 'done' : 'error'
        run.live.updatedAt = Number(event.at) || run.live.updatedAt
      }
      if (run.current?.llm && (!event.label || run.current.llm.label === event.label)) run.current.llm = null
      if (run.current && !run.current.phase && !run.current.llm) run.current = null
    } else if (event.type === 'run-end') {
      run.current = null
      run.live = null
    }
  }

  _persist(run, force) {
    const now = Date.now()
    if (!force && now - run.journaledAt < PERSIST_MS) return
    run.journaledAt = now
    const snapshot = {
      ...this.view(run),
      events: run.events.slice(-PERSISTED_EVENTS),
      seq: run.seq,
    }
    const file = pathOf(run.bookDir, run.id)
    run.persistChain = run.persistChain
      .then(() => writeTextAtomic(file, `${JSON.stringify(snapshot, null, 2)}\n`))
      .catch(error => {
        try {
          this.log(`run 快照写入失败：${error?.message ?? error}`)
        } catch {
          // 日志也不能打断写作
        }
      })
  }

  _pruneMemory() {
    if (this.runs.size <= MAX_MEMORY_RUNS) return
    const finished = [...this.runs.values()]
      .filter(run => run.status !== 'running')
      .sort((a, b) => Number(a.startedAt) - Number(b.startedAt))
    for (const run of finished.slice(0, Math.max(0, this.runs.size - MAX_MEMORY_RUNS))) this.runs.delete(run.id)
  }

  async _pruneSnapshots(bookDir) {
    try {
      const dir = join(bookDir, RUNS_DIR)
      const names = (await readdir(dir)).filter(name => name.endsWith('.json'))
      if (names.length <= KEEP_SNAPSHOTS) return
      const active = new Set([...this.runs.values()].filter(run => run.status === 'running').map(run => `${run.id}.json`))
      const rows = await Promise.all(
        names.map(async name => ({ name, mtime: await stat(join(dir, name)).then(info => info.mtimeMs).catch(() => 0) })),
      )
      rows.sort((a, b) => b.mtime - a.mtime)
      for (const row of rows.slice(KEEP_SNAPSHOTS)) {
        if (active.has(row.name)) continue
        await rm(join(dir, row.name), { force: true }).catch(() => {})
      }
    } catch {
      // 清理失败不影响任务
    }
  }

  _viewFromDisk(data, fallbackId, { compact = true } = {}) {
    if (!data || typeof data !== 'object') return null
    const running = data.status === 'running'
    const base = {
      id: String(data.id ?? fallbackId),
      bookDir: String(data.bookDir ?? ''),
      source: String(data.source ?? 'panel'),
      action: String(data.action ?? 'run'),
      label: String(data.label ?? data.action ?? '任务'),
      status: running ? 'interrupted' : String(data.status ?? 'done'),
      cancelling: false,
      startedAt: Number(data.startedAt) || 0,
      updatedAt: Number(data.updatedAt) || 0,
      finishedAt: data.finishedAt == null ? null : Number(data.finishedAt),
      current: running ? null : data.current ?? null,
      result: data.result ?? null,
      error: running
        ? '上次的任务被打断了（应用关闭或插件重载）。已经写好的部分都在，再点一次「下一步」会从断点继续。'
        : (data.error ?? null),
      seq: Number(data.seq) || 0,
      lastStep: data.lastStep ?? (Array.isArray(data.steps) && data.steps.length > 0 ? data.steps[data.steps.length - 1] : null),
    }
    if (!compact) base.steps = Array.isArray(data.steps) ? data.steps : []
    return base
  }
}

async function listNames(dir) {
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}
