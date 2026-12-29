/**
 * 墨阁 · 小说工坊 —— 创作流水线。
 *
 * 每一步都是「先落盘、再返回」：
 *   立项 → 设定池 → 总纲 → 批次章纲 → 写章 → 审校 → 定稿 → 滚动摘要 → 下一批
 *
 * 机器负责结构与门禁，模型只负责内容。任何一步失败都保留已完成的产物，
 * 下一次调用可以接着跑（autopilot 因此天然可断点续跑）。
 */
import { basename, dirname, join, resolve } from 'node:path'
import { appendFile, mkdir } from 'node:fs/promises'
import {
  BIBLE_KINDS,
  arcPosition,
  batchRange,
  candidateOf,
  clearStall,
  collectBook,
  finalizedCount,
  gateMode,
  nextChapterNumber,
  readBible,
  readBookMeta,
  readBatches,
  readChapterSet,
  readStall,
  readSteer,
  readStyleProfile,
  renderBatchCard,
  renderOutlineBody,
  targetChapters,
  upstreamFingerprint,
  textHash,
  writeBibleCard,
  writeBookMeta,
  writeStall,
  writeChapterOutline,
  writeSteer,
} from './book.js'
import { boundedArcSegments, buildContextPack, buildRevisionReference, PACK_BUDGET } from './context.js'
import { assembleContext, manifestFromPack, recordContextManifest, resolveRoleCast } from './context-bus.js'
import { saveChapterSignals, signalsFromReview, topSignalsForNext } from './signals.js'
import { referenceTermsFor, retrieveReferenceEvidence } from './references.js'
import { seriesContextForBook } from './series.js'
import { authorRulesBlock } from './ai.js'
import { foundationMethods, snapshot } from './foundation.js'
import { checkLedger, finalizeGuard, healthReport, seamBlockers, seamHints } from './gates.js'
import { withBookLock } from './lock.js'
import { ensureMaintenance, pendingMaintenance } from './maintenance.js'
import { collectMindHealth, loadMindBrief, loadMindRoster, renderMindBrief } from './minds.js'
import { readPerformanceBrief, runChapterPerformance } from './performance.js'
import { checkGate, supersedePending } from './pending.js'
import { memoryMethods } from './memory.js'
import { loadRecent, rememberRecent } from './recent.js'
import { RunManager } from './runs.js'
import { scanProse, scanSummary } from './prose.js'
import { reviewFreshness, reviewStaleReasons } from './review-freshness.js'
import { readWorldEpoch } from './world-epoch.js'
import { auditCanon, auditNarrativeIntegrity, buildCanonState, isForeshadowResolved, isStubForeshadow, promoteHardReviewIssues, renderCanonBlock, renderStateHistory, writeCanonSnapshot } from './canon.js'
import { normalizeEvidenceChain, normalizeSceneTypes, renderOverusedHabits } from './narrative.js'
import { recentBeatContext, recentOutlineContext, updateBeatLedger, validatePlanChapters } from './beats.js'
import { retrieveRelatedChapters } from './retrieval.js'
import { scaleProfile } from './scale.js'
import { lengthLimits, resolveLengthPolicy } from './length-policy.js'
import { CARD_SCHEMAS, IdRegistry, inferRegionFor, readFacts, readMap, upsertCard, worldMethods } from './world.js'
import {
  bibleSystem,
  bibleUser,
  outlineSystem,
  outlineUser,
  parseJsonObject,
  parsePlanArray,
  plannerSystem,
  plannerCardsText,
  plannerUser,
  polishSystem,
  compressSystem,
  compressUser,
  expandSystem,
  expandUser,
  reviewSystem,
  reviewUser,
  reviewerVersionText,
  reviseSystem,
  reviseUser,
  summarySystem,
  summaryUser,
  volumeSummarySystem,
  volumeSummaryUser,
  writerSystem,
  writerUser,
} from './prompts.js'
import {
  chapterDir,
  chapterLabel,
  countWords,
  ensureDir,
  exists,
  extractJson,
  formatDate,
  humanizeError,
  nowIso,
  pad,
  parseFrontmatter,
  readTextOr,
  stringifyFrontmatter,
  stringifyToml,
  tailParagraphs,
  writeTextAtomic,
} from './util.js'

/** 路径比较键：Windows 不区分大小写。 */
function keyOfDir(dir) {
  let resolved = String(dir ?? '')
  try {
    resolved = resolve(resolved)
  } catch {
    // 解析不了就用原串
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** 记录本轮上下文回执；失败不回滚已经生成的正文，只把原因留给下一步排障。 */
async function saveContextReceipt(dir, manifest) {
  try {
    return await recordContextManifest(dir, manifest)
  } catch (error) {
    return { error: messageOf(error) }
  }
}

/** 作者手记不是死备注：取最近 1200 字进入规划/写作/审校/返修上下文。 */
async function readAuthorNotes(dir) {
  try {
    const raw = String((await readTextOr(join(dir, 'notes', 'tuning.md'), '')) ?? '').trim()
    return raw.length > 1200 ? raw.slice(-1200) : raw
  } catch {
    return ''
  }
}

/** 只读素材证据 + 系列正史冻结读集：两者都只进上下文，绝不自动写正史。 */
async function contextSupplement(dir, book, outline, extraText = '') {
  let referenceEvidence = ''
  let referenceIds = []
  let series = null
  try {
    const terms = referenceTermsFor(book, outline, extraText)
    const found = await retrieveReferenceEvidence(dir, { terms, limit: 3, maxBytes: 1600 })
    referenceEvidence = found.text
    referenceIds = found.evidence.map(item => `${item.refId}@${item.snapshot}#${item.locator}`)
  } catch {
    // 素材库读失败不影响创作
  }
  try {
    series = await seriesContextForBook(dir, book.meta)
  } catch {
    series = null
  }
  return {
    referenceEvidence,
    referenceIds,
    seriesCanon: series?.block?.value ?? '',
    series: series
      ? { seriesId: series.seriesId, readsThrough: series.readsThrough, currentRevision: series.currentRevision, file: series.file }
      : null,
  }
}

/** 需要书锁保护的方法（都以书目录为第一个参数）。 */
const LOCKED_METHODS = [
  'autopilot',
  'writeChapter',
  'reviewChapter',
  'reviseChapter',
  'finalizeChapter',
  'planChapters',
  'ensureBible',
  'writeMasterOutline',
  'writeIdea',
  'writeRolling',
  'saveDraft',
  'ensureFoundation',
  'interview',
  'answerInterview',
  'pitch',
  'chooseDirection',
  'writeStoryCore',
  'updateStoryCore',
  'writeArc',
  'extendArc',
  'ensureArcHorizon',
  'saveArcText',
  'buildWorld',
  'rebuildMap',
  'approve',
  'setMode',
  'undoFact',
  'saveSeed',
  'saveStyle',
  'learnStyle',
  'afterFinalize',
  'resumeMaintenance',
  'rebuildCharacterMinds',
]

export class Forge {
  /**
   * @param {object} options
   * @param {object} options.ctx 宿主上下文
   * @param {object} options.config 插件配置
   * @param {object} options.llm createLlm() 的返回
   * @param {(msg:string)=>void} [options.log]
   */
  constructor({ ctx, config, llm, log = () => {}, runs }) {
    this.ctx = ctx
    this.config = config
    this.llm = llm
    this.log = log
    /**
     * 运行观测（Phase 0）：面板任务与对话工具共用同一个 RunManager。
     * 面板通过 forge.runs 读取 / 取消；Forge 的每个 llm 调用按 exec.runId 记进对应 run。
     */
    this.runs = runs ?? new RunManager({ log: this.log })
    try {
      this.llm?.setEventHook?.((event, exec) => {
        const runId = exec?.runId
        if (runId) this.runs.event(runId, event)
      })
    } catch {
      // 观测钩子装不上不该阻止写作
    }
    // 每一次模型调用前先过这本书的预算门：手动写/审/试跑之外的维护调用也一样。
    try {
      this.llm?.setBudgetCheck?.(async ({ exec } = {}) => {
        await this.checkBudget(exec)
      })
    } catch {
      // 预算钩子装不上不该阻止写作；autopilot 自己还有一层检查
    }
    /** 进程内缓存：给系统提示用「上一本动过的书」，不参与任何判定。 */
    this.lastBook = null
    /**
     * 按会话记「这个会话最近动过的书」。
     *
     * 以前只有一份 lastBook：两个会话（或一个会话 + 面板后台任务）同时开不同的书时，
     * A 会话的系统提示会显示 B 的书名和目录，模型据此可能去操作错的书。
     * 键是 host 的 session id（exec.agent.session.id），提示侧按同一个 id 取。
     */
    this.booksBySession = new Map()
    /** 缓存上限：会话关掉之后不该无限留着。 */
    this.sessionBooksLimit = 64
    /** 每本书的模型调用计数（起始行数 + 本进程增量），预算门用它。 */
    this.usageCounts = new Map()

    // 会写盘的入口统一套书锁：同一本书同一时刻只有一条流水线在写（面板与对话工具共用）。
    // 同一条调用链内重入不再加锁，所以 autopilot 里嵌套调用这些方法不会自己卡自己。
    for (const name of LOCKED_METHODS) {
      const inner = this[name]
      if (typeof inner !== 'function') continue
      this[name] = (dir, ...args) => withBookLock(dir, name, () => inner.call(this, dir, ...args))
    }
  }

  /** 记一个运行事件（没有 runId 就什么都不做——试跑、维护等不带 run 的调用不受影响）。 */
  runEvent(exec, event) {
    const runId = exec?.runId
    if (!runId) return null
    try {
      return this.runs.event(runId, event)
    } catch {
      return null
    }
  }

  /** 阶段开始/完成事件；阶段名与 pipeline 的阶段一致。 */
  runPhase(exec, phase, state, data = {}) {
    if (!exec?.runId) return null
    return this.runEvent(exec, { type: `phase-${state}`, phase, ...data })
  }

  /** 书级模型覆盖：book.toml [models] 里写 "provider/model"；没写就跟随默认。 */
  targetFor(meta, purpose) {
    const raw = meta?.models?.[purpose]
    if (typeof raw !== 'string') return undefined
    const index = raw.indexOf('/')
    if (index <= 0) return undefined
    const provider = raw.slice(0, index).trim()
    const model = raw.slice(index + 1).trim()
    return provider.length > 0 && model.length > 0 ? { provider, model } : undefined
  }

  /**
   * 记录最近操作的书（同步、廉价），供系统提示显示当前书。
   * recent = false 时只更新进程内状态、不写「最近打开」清单：读状态的入口不该产生磁盘写。
   */
  remember(dir, book, { recent = true } = {}) {
    const meta = book?.meta ?? null
    this.lastBook = {
      dir,
      title: meta?.title ?? '',
      finalized: book ? finalizedCount(book) : 0,
      next: book ? nextChapterNumber(book) : 1,
      at: Date.now(),
      ...(book ? {} : { incomplete: true }),
    }
    // 面板要靠这份清单找到「工作区之外」的书；失败不影响写作。
    if (recent) void rememberRecent(dir, meta?.title ?? '').catch(() => {})
  }

  /** 书被移入回收站或彻底删除后，清掉进程内指向它的最近书指针，避免系统提示还指向旧目录。 */
  forgetBook(dir) {
    const same = value => {
      const left = resolve(String(value ?? ''))
      const right = resolve(String(dir ?? ''))
      return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
    }
    if (this.lastBook?.dir && same(this.lastBook.dir)) this.lastBook = null
    for (const [sessionId, entry] of this.booksBySession ?? []) {
      if (same(entry?.dir)) this.booksBySession.delete(sessionId)
    }
  }

  /**
   * 把「这个会话在写哪本书」记到会话自己的名下（工具入口调用）。
   * 只用于系统提示显示，不参与任何判定；失败不影响写作。
   */
  async noteSession(exec, dir, book = null) {
    try {
      const sessionId = exec?.agent?.session?.id
      if (!sessionId || !dir) return
      let title = book?.meta?.title ?? ''
      let words = 0
      if (!book) {
        const meta = await readBookMeta(dir).catch(() => null)
        title = meta?.title ?? ''
      } else {
        words = Number(book.words) || 0
      }
      this.booksBySession.set(String(sessionId), { dir, title, words, at: Date.now() })
      if (this.booksBySession.size > this.sessionBooksLimit) {
        // 最旧的一条先走（Map 保持插入顺序，重复写会刷新位置）
        const oldest = this.booksBySession.keys().next().value
        if (oldest !== undefined) this.booksBySession.delete(oldest)
      }
    } catch {
      // 记不下来只是提示少一行
    }
  }

  /**
   * 系统提示用的「这个会话当前的书」。必须同步：提示在每次请求前组装，不能读盘。
   * 没有记录时返回空串——宁可不显示，也不能把别的会话的书说成"当前书"。
   */
  sessionBookNote(sessionId) {
    const entry = sessionId ? this.booksBySession.get(String(sessionId)) : null
    if (!entry) return ''
    const title = entry.title.length > 0 ? `《${entry.title}》` : '（未命名的新书）'
    return `这个会话当前的书：${title} · 目录 ${entry.dir}`
  }

  /** 工具入口：解析出书目录（book 参数可以是绝对路径，也可以是 novels/ 下的 slug）。 */
  async resolveBookDir(bookArg, exec) {
    const cwd = await this.workingDirectory(exec)
    const root = join(cwd, this.config.novelRoot || 'novels')
    if (bookArg && bookArg.trim().length > 0) {
      const value = bookArg.trim()
      if (/^[a-zA-Z]:[\\/]/u.test(value) || value.startsWith('/') || value.startsWith('\\\\')) return value
      if (value.startsWith('.') || value.includes('/') || value.includes('\\')) return join(cwd, value)
      const candidates = [join(root, value), join(cwd, value)]
      for (const candidate of candidates) {
        if (await exists(join(candidate, 'book.toml'))) return candidate
      }
      return join(root, value)
    }
    // 省略 book：当前目录本身就是一本书，否则取 novels/ 下最新的一本
    if (await exists(join(cwd, 'book.toml'))) {
      await this.rememberDir(cwd)
      return cwd
    }
    const books = await this.listBooks(exec)
    if (books.length === 0) {
      throw new Error(`当前目录没有书。先调用 novel_scaffold 建一本（默认落在 ${root}/<slug>）。`)
    }
    // 省略 book 时优先本工作区的书，本工作区没有才看最近打开/额外书；
    // 同一池里按最近打开时间排，没有记录时按 slug 稳定排序。
    const rootKey = keyOfDir(root)
    const inWorkspace = books.filter(item => keyOfDir(dirname(item.dir)) === rootKey)
    const pool = inWorkspace.length > 0 ? inWorkspace : [...books]
    const recentIndex = new Map((await loadRecent().catch(() => [])).map((item, index) => [keyOfDir(item.dir), index]))
    pool.sort((a, b) => {
      const left = recentIndex.get(keyOfDir(a.dir))
      const right = recentIndex.get(keyOfDir(b.dir))
      if (left !== undefined || right !== undefined) return (left ?? Number.MAX_SAFE_INTEGER) - (right ?? Number.MAX_SAFE_INTEGER)
      return String(a.slug).localeCompare(String(b.slug))
    })
    const dir = pool[0].dir
    await this.rememberDir(dir)
    return dir
  }

  async rememberDir(dir) {
    try {
      const meta = await readBookMeta(dir)
      this.lastBook = { dir, title: meta.title, finalized: null, next: null, at: Date.now() }
      return meta
    } catch {
      return null
    }
  }

  async workingDirectory(exec) {
    const agent = exec?.agent
    if (agent) {
      try {
        const service = this.ctx.workingDirectory
        if (service && typeof service.ensure === 'function') {
          return await service.ensure(agent, exec.signal)
        }
      } catch {
        // 服务不可用 / 会话没有目录 → 落到进程 cwd
      }
    }
    return process.cwd()
  }

  async listBooks(exec) {
    const cwd = await this.workingDirectory(exec)
    const root = join(cwd, this.config.novelRoot || 'novels')
    const { listDir } = await import('./util.js')
    const dirs = []
    const seen = new Set()
    const add = dir => {
      if (!dir) return
      const key = keyOfDir(dir)
      if (seen.has(key)) return
      seen.add(key)
      dirs.push(String(dir))
    }
    for (const entry of await listDir(root)) if (entry.isDirectory()) add(join(root, entry.name))
    for (const extra of this.config.extraBooks ?? []) add(String(extra))
    for (const item of await loadRecent().catch(() => [])) add(item?.dir)
    if (this.lastBook?.dir) add(this.lastBook.dir)
    for (const item of this.booksBySession?.values?.() ?? []) add(item?.dir)
    const out = []
    for (const dir of dirs) {
      if (!(await exists(join(dir, 'book.toml')))) continue
      const meta = await readBookMeta(dir)
      out.push({ dir, slug: basename(dir), title: meta.title, genre: meta.genre, words: Number(meta.target_words) || 0 })
    }
    return out.sort((a, b) => a.slug.localeCompare(b.slug))
  }

  /* ------------------------------------------------------------ 立项 */

  /**
   * 旧入口（novel_outline action=idea）：把一句话创意存成点子，再直接生成故事核。
   * 想逐步参与（回答问题、选方向）用 interview / pitch / chooseDirection。
   */
  async writeIdea(dir, { premise, instruction, exec }) {
    const ideaPath = join(dir, 'outline', 'idea.md')
    const text = String(premise ?? '').trim()
    if (text.length === 0 && (await exists(ideaPath))) return { path: ideaPath, created: false }
    if (text.length > 0) await this.saveSeed(dir, text)
    const result = await this.writeStoryCore(dir, { auto: true, note: instruction, exec })
    return { path: result.path, created: true, preview: `${result.core.logline}\n\n${result.core.synopsis}`.slice(0, 400) }
  }

  async writeMasterOutline(dir, { instruction, exec } = {}) {
    const meta = await readBookMeta(dir)
    const idea = await this.readIdea(dir)
    const result = await this.llm.complete({
      system: outlineSystem(),
      user: outlineUser({ idea, meta, instruction, chapters: targetChapters(meta) }),
      maxTokens: 3000,
      temperature: 0.7,
      signal: exec?.signal,
      exec,
      label: 'master-outline', target: this.targetFor(meta, 'planner'),
    })
    const text = stripFence(result.text)
    if (text.trim().length < 80) throw new Error('模型给出的总纲太短，不能用，请再试一次。')
    const path = join(dir, 'outline', 'master.md')
    await writeTextAtomic(path, text.endsWith('\n') ? text : `${text}\n`)
    return { path, chars: text.length }
  }

  async readIdea(dir) {
    const text = await readTextOr(join(dir, 'outline', 'idea.md'), null)
    if (text === null) return null
    const { data, body } = parseFrontmatter(text)
    return { data, body }
  }

  /* ---------------------------------------------------------- 设定池 */

  /**
   * 保证设定池可用：
   *   空的 / force → 完整的三轮世界生成（人物、势力、板块、据点、规则、关系、伏笔）并画地图；
   *   上次有轮次没生成出来 → 补那几轮；
   *   旧书缺某几类卡 → 只补缺口，不动已有人设。
   */
  async ensureBible(dir, { force = false, exec } = {}) {
    const existing = await readBible(dir, { includeBody: false })
    if (existing.length === 0 || force) {
      const redo = force && existing.length > 0
      if (redo) await snapshot(dir, 'bible', ['bible'])
      const world = await this.buildWorld(dir, { exec, overwrite: redo })
      return { created: world.created, ids: world.ids, existing: 0, warnings: world.warnings, map: world.map }
    }
    if ((await this.worldComplete(dir)) === false || (await this.worldHasFailedRounds(dir))) {
      const world = await this.buildWorld(dir, { exec, retryFailed: true })
      if (world.created > 0) return { created: world.created, ids: world.ids, existing: existing.length, warnings: world.warnings, map: world.map }
    }
    const requiredFolders = ['characters', 'locations', 'plotlines', 'foreshadowings']
    const existingFolders = new Set(existing.map(card => card.folder))
    const gaps = requiredFolders.filter(folder => !existingFolders.has(folder))
    if (gaps.length === 0) return { created: 0, existing: existing.length }
    const meta = await readBookMeta(dir)
    const idea = await this.readIdea(dir)
    const master = (await collectBook(dir, { includeBibleBody: false, lightVersions: true })).master
    const filled = await this.fillBibleGaps(dir, { gaps, meta, idea, master, exec })
    return { created: filled.length, existing: existing.length, ids: filled, gapFill: gaps }
  }
  /** 只为缺少的类别补卡，返回新建的 id 列表。 */
  async fillBibleGaps(dir, { gaps, meta, idea, master, exec }) {
    const labels = { characters: '人物', locations: '地点', plotlines: '情节线', foreshadowings: '伏笔', worldview: '世界观', items: '物品' }
    const { value } = await this.llm.completeJson({
      system: bibleSystem(),
      user: `${bibleUser({ idea, meta, master })}\n\n只输出这些类别：${gaps.map(folder => `${folder}（${labels[folder] ?? folder}）`).join(' / ')}。\n每个类别 3–5 条；不要重复已有的人物。`,
      maxTokens: 3000,
      temperature: 0.7,
      signal: exec?.signal,
      exec,
      label: 'bible-gap', target: this.targetFor(meta, 'planner'),
    })
    const ids = []
    for (const raw of collectCardObjects(value)) {
      const id = String(raw.id ?? '').trim()
      if (id.length === 0) continue
      const folder = folderFromCard(raw)
      if (!folder || !gaps.includes(folder)) continue
      const { id: _ignored, ...rest } = raw
      await writeBibleCard(dir, { kind: folder, id, data: rest, body: renderCardBody(raw) })
      ids.push(id)
    }
    return ids
  }

  /* ---------------------------------------------------------- 批次规划 */

  /**
   * 规划 [from, to] 的章纲：模型产出 JSON，章号范围由代码钉死。
   *
   * 规划器除了总纲，还会拿到：这一批在章位表里的位置（这一段必须发生什么、是不是最后一段）、
   * 全书前情、作者的转向要求。章纲里用到的新面孔会立刻建成待补的设定卡，写手不会面对「缺失的卡」。
   * 已经定稿的章不改章纲（除非 force）。
   */
  async planChapters(dir, { from, to, instruction, exec, batchIndex, force = false }) {
    this.runPhase(exec, 'plan', 'start', { chapter: from, from, to })
    // 旧书补课：前情功能上线之前写的书只有 rolling.md，先把已有的搬进 story-so-far，规划时才看得到「前面发生过什么」
    await this.backfillStorySoFar(dir).catch(() => {})
    let book = await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
    const total = targetChapters(book.meta)
    // 不论从 autopilot、工具 novel_plan 还是直接调用进来，规划任何批次前都先保证卷弧已展开到它；
    // 否则滚动书跳过窗口后，指南针会把越界章落到最后一段并提前走收尾提示。
    if (book.arc?.segments?.length > 0 && Number(to) > 0) {
      const coverage = Math.max(0, ...book.arc.segments.map(segment => Number(segment.to) || 0))
      const needed = Math.min(total, Number(to))
      if (coverage < needed) {
        const horizon = await this.ensureArcHorizon(dir, { to: needed, exec, instruction })
        if (horizon?.extended) {
          book = await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
        }
      }
    }
    const profile = scaleProfile(book.meta)
    const steerItems = await readSteer(dir)
    const openSteer = steerItems.filter(item => !item.done)
    const authorNotes = await readAuthorNotes(dir)
    let minds = ''
    if (typeof this.mindsEnabled === 'function' ? this.mindsEnabled(book.meta) : this.config.characterMinds !== false) {
      try {
        const prior = await loadMindRoster(dir, book, { throughChapter: Math.max(0, from - 1) })
        minds = renderMindBrief(prior.minds.filter(view => view.hasState), { budgetBytes: 1800, role: 'planner' })
      } catch {
        // 视界只是规划参考；读不到时不让规划失败
      }
    }
    const planPosition = positionNote(book, from, to)
    const planSteer = openSteer.map(item => `- ${item.text}`).join('\n')
    const planExtra = await contextSupplement(dir, book, { summary: [book.master, planSteer, instruction].filter(Boolean).join(' ') }, '')
    const planFacts = await readFacts(dir).catch(() => [])
    const planCanon = buildCanonState(book, { facts: planFacts, throughChapter: Math.max(0, from - 1) })
    const canonText = renderCanonBlock(planCanon, { maxItems: 26, maxCharacters: 18, maxThreads: 18 })
    await writeCanonSnapshot(dir, { book, facts: planFacts, generatedAt: planCanon.generatedAt })
    const handoff = buildHandoffNote(book)
    const recentOutlines = recentOutlineContext(book, { from, to, limit: profile.recentOutlines, budgetBytes: profile.context.recentOutlines })
    const beatsText = recentBeatContext(book, { from, to, limit: 14 })
    const related = retrieveRelatedChapters(book, {
      chapter: from,
      outline: book.chapters.find(item => Number(item.n) === from - 1)?.outline ?? null,
      extraText: `${planPosition ?? ''} ${String(book.arc?.segments?.at?.(-1)?.state ?? '')}`,
      limit: profile.relatedChapters,
    })
    const planBlocks = assembleContext({
      stage: 'plan',
      profile: 'plan',
      chapter: from,
      book: book.meta?.title ?? '',
      sourceVersions: {
        master: textHash(String(book.master ?? '')),
        bible: textHash(JSON.stringify((book.bible ?? []).map(card => [card.id, card.data?.status, card.data?.location]))),
        rolling: textHash(String(book.rolling?.body ?? '')),
        storySoFar: textHash(String(book.storySoFar ?? '')),
        mindsThrough: Math.max(0, from - 1),
        seriesRevision: planExtra.series?.readsThrough ?? null,
        references: planExtra.referenceIds,
      },
      blocks: [
        { id: 'task', name: '任务', value: `规划第 ${from} 到第 ${to} 章（共 ${to - from + 1} 章）的章纲。`, source: 'planChapters', priority: 'normal', pinned: true },
        { id: 'master', name: '总纲', value: String(book.master ?? ''), source: 'outline/master.md', budgetBytes: profile.context.master },
        { id: 'position', name: '全书位置', value: planPosition ?? '', source: 'outline/arc.md', pinned: true },
        { id: 'handoff', name: '上一批交接', value: handoff, source: 'outline/rolling.md#handoff', budgetBytes: profile.context.handoff, pinned: true },
        { id: 'storySoFar', name: '全书前情', value: String(book.storySoFar ?? ''), source: 'outline/story-so-far.md', budgetBytes: profile.context.storySoFar, tail: true },
        { id: 'rolling', name: '滚动摘要', value: String(book.rolling?.body ?? ''), source: 'outline/rolling.md', budgetBytes: profile.context.rolling, tail: true },
        { id: 'rollingVolume', name: '卷级摘要', value: String(book.rollingVolume?.body ?? ''), source: 'outline/rolling-volume.md', budgetBytes: profile.context.rollingVolume, priority: 'optional', tail: true },
        { id: 'canonState', name: '当前正史状态', value: canonText, source: 'ledger/canon.json (derived)', budgetBytes: profile.context.canon, pinned: true },
        { id: 'recentOutlines', name: '最近章纲', value: recentOutlines, source: 'outline/chapters', budgetBytes: profile.context.recentOutlines, priority: 'optional', tail: true },
        { id: 'beats', name: '已用节拍', value: beatsText, source: 'ledger/beats.json', budgetBytes: 2400, priority: 'optional', tail: true },
        { id: 'relatedChapters', name: '相关历史章节', value: related.text, source: 'ledger/retrieval (derived)', budgetBytes: profile.context.related, priority: 'optional' },
        { id: 'cards', name: '设定卡', value: plannerCardsText(book.bible), source: 'bible', pinned: true },
        { id: 'minds', name: '角色视界', value: minds, source: 'ledger/character-minds', budgetBytes: 1800, pinned: true },
        { id: 'steer', name: '转向要求', value: planSteer, source: 'book.toml.steer', pinned: true },
        { id: 'rules', name: '长期要求', value: authorRulesBlock(book.meta), source: 'book.toml.author_rules' },
        { id: 'instruction', name: '作者要求', value: String(instruction ?? ''), source: 'caller.instruction' },
        { id: 'authorNotes', name: '作者手记', value: authorNotes, source: 'notes/tuning.md', budgetBytes: 1200 },
        { id: 'seriesCanon', name: '系列正史', value: planExtra.seriesCanon, source: planExtra.series?.file ?? '.series', budgetBytes: 2400 },
        { id: 'referenceEvidence', name: '参考素材证据', value: planExtra.referenceEvidence, source: 'references', budgetBytes: 1600, priority: 'optional' },
      ],
    })
    await saveContextReceipt(dir, planBlocks.manifest)
    const registry = new IdRegistry()
    for (const card of book.bible) registry.remember(card)
    const unresolved = []
    const knownBefore = new Set(book.bible.map(card => card.id))
    const baseUser = plannerUser({
      book,
      master: book.master,
      rolling: book.rolling,
      rollingVolume: book.rollingVolume,
      bible: book.bible,
      from,
      to,
      instruction,
      position: planBlocks.byId.position ?? planPosition,
      storySoFar: planBlocks.byId.storySoFar ?? '',
      steer: planBlocks.byId.steer ?? planSteer,
      minds: planBlocks.byId.minds ?? '',
      authorNotes: planBlocks.byId.authorNotes ?? '',
      seriesCanon: planBlocks.byId.seriesCanon ?? '',
      referenceEvidence: planBlocks.byId.referenceEvidence ?? '',
      masterText: planBlocks.byId.master ?? '',
      cardsText: planBlocks.byId.cards ?? '',
      rulesText: planBlocks.byId.rules ?? '',
      storySoFarText: planBlocks.byId.storySoFar ?? '',
      rollingText: planBlocks.byId.rolling ?? '',
      rollingVolumeText: planBlocks.byId.rollingVolume ?? '',
      handoff: planBlocks.byId.handoff ?? '',
      canonText: planBlocks.byId.canonState ?? '',
      recentOutlines: planBlocks.byId.recentOutlines ?? '',
      beatsText: planBlocks.byId.beats ?? '',
      relatedChapters: planBlocks.byId.relatedChapters ?? '',
    })
    const planSystemText = plannerSystem({ chapterWords: Number(book.meta?.chapter_words) || 0 })
    let result = null
    let chapters = null
    let validation = { errors: [], warnings: [] }
    let retryNote = ''
    for (let attempt = 0; attempt < 2; attempt += 1) {
      result = await this.llm.completeJson({
        system: planSystemText,
        user: `${baseUser}${retryNote ? `\n\n## 上一次草案未通过章纲校验，必须重试修复\n${retryNote}\n请重新输出第 ${from}–${to} 章的完整 JSON 数组，保留合格章纲但换掉重复/空壳项。` : ''}`,
        maxTokens: Math.min(14000, 2600 + (to - from + 1) * 1300),
        temperature: attempt === 0 ? 0.7 : 0.55,
        signal: exec?.signal,
        exec,
        label: 'plan', target: this.targetFor(book.meta, 'planner'),
      })
      chapters = parsePlanArrayFromValue(result.value, from, to)
      if (chapters === null) {
        retryNote = `模型没有覆盖全部章号 ${from}–${to}。`
        chapters = null
        continue
      }
      validation = validatePlanChapters(book, chapters, { range: { from, to } })
      const hints = new Map()
      for (const raw of Array.isArray(result.value) ? result.value : []) {
        for (const item of Array.isArray(raw?.new) ? raw.new : []) {
          if (item && typeof item.id === 'string') hints.set(item.id.trim(), item)
        }
      }
      const plantErrors = []
      for (const chapter of chapters) {
        for (const raw of chapter.plants ?? []) {
          const id = registry.resolve(raw) || (String(raw).includes('.') ? String(raw) : '')
          if (!id || !id.startsWith('fs.') || knownBefore.has(id)) continue
          const hint = hints.get(id)
          const hintName = String(hint?.name ?? '').trim()
          const hintDesc = String(hint?.desc ?? hint?.description ?? hint?.描述 ?? '').trim()
          if (!hint || hintName.length === 0 || hintName === id.replace(/^fs\./u, '') || hintDesc.length === 0) {
            plantErrors.push(`第 ${chapter.n} 章新伏笔 ${id} 缺少可读名称(name)与描述(desc)；空壳伏笔不能进入章纲`)
          }
        }
      }
      if (plantErrors.length > 0) {
        if (attempt === 0) {
          retryNote = [...validation.errors.map(item => item.message), ...plantErrors].join('\n')
          continue
        }
        // 重试后仍没有补齐：宁可去掉这个空壳伏笔引用，也不在设定池里造拼音空卡。
        for (const chapter of chapters) {
          chapter.plants = (chapter.plants ?? []).filter(raw => {
            const id = registry.resolve(raw) || (String(raw).includes('.') ? String(raw) : '')
            if (!id || !id.startsWith('fs.') || knownBefore.has(id)) return true
            const hint = hints.get(id)
            const ok = hint && String(hint.name ?? '').trim().length > 0 && String(hint.name).trim() !== id.replace(/^fs\./u, '')
              && String(hint.desc ?? hint.description ?? hint.描述 ?? '').trim().length > 0
            if (!ok) this.journal?.({ step: 'plan', note: `丢弃无描述的新伏笔引用 ${id}（ch${chapter.n}）` })
            return Boolean(ok)
          })
        }
        validation.errors = validation.errors.filter(error => !error.code?.startsWith('PLAN_NEW_PLANT'))
      }
      if (validation.errors.length > 0 && attempt === 0) {
        retryNote = validation.errors.map(item => item.message).join('\n')
        continue
      }
      break
    }
    if (chapters === null) throw new Error('章纲规划结果缺章：模型没有覆盖全部章号，请重试或缩小批次。')
    if (validation.errors.length > 0) throw new Error(`章纲规划未通过反重复校验：${validation.errors.map(item => item.message).join('；')}`)
    if (validation.warnings.length > 0) {
      this.journal?.({ step: 'plan', note: `章纲节拍提醒 ${validation.warnings.length} 条：${validation.warnings.slice(0, 3).map(item => item.message).join('；')}` })
    }
    // 模型写的引用常有走样：漏前缀（zhou-he）、直接写名字（秦九）。
    // 先按「id / 去掉前缀的 id / 卡名 / 别名」解析回真实 id——解析不了才当新面孔，别静默丢掉。
    for (const chapter of chapters) {
      const fix = list => {
        const out = []
        for (const raw of list) {
          const id = registry.resolve(raw) || (String(raw).includes('.') ? String(raw) : '')
          if (id) out.push(id)
          else unresolved.push(String(raw))
        }
        return [...new Set(out)]
      }
      chapter.uses = fix(chapter.uses)
      chapter.plants = fix(chapter.plants)
      chapter.resolves = fix(chapter.resolves)
    }
    if (unresolved.length > 0) {
      // 只是记一笔：这些会走下面的「新面孔」逻辑，能建卡的就建卡
      this.journal?.({ step: 'plan', note: `未解析的引用 ${unresolved.length} 个：${[...new Set(unresolved)].slice(0, 6).join('、')}` })
    }

    // 新面孔登记：章纲引用了设定池里没有的 id，就建一张待补的卡；回收一个不存在的伏笔没有意义，直接去掉。
    const known = new Set(book.bible.map(card => card.id))
    const cardMap = new Map(book.bible.map(card => [card.id, card]))
    const hints = new Map()
    for (const raw of Array.isArray(result.value) ? result.value : []) {
      for (const item of Array.isArray(raw?.new) ? raw.new : []) {
        if (item && typeof item.id === 'string') hints.set(item.id.trim(), item)
      }
    }
    const createdCards = []
    for (const chapter of chapters) {
      chapter.resolves = chapter.resolves.filter(id => known.has(id))
      for (const key of ['uses', 'plants']) {
        const kept = []
        for (const id of chapter[key]) {
          if (known.has(id)) {
            kept.push(id)
            continue
          }
          const folder = folderFromCard({ id })
          if (!folder || !CARD_SCHEMAS[folder]) continue
          const hint = hints.get(id) ?? {}
          const desc = String(hint.desc ?? hint.description ?? hint.描述 ?? '').trim().slice(0, 300)
          const readableName = String(hint.name ?? '').trim().slice(0, 40)
          if (folder === 'foreshadowings' && (!readableName || readableName === id.replace(/^fs\./u, '') || !desc)) {
            this.journal?.({ step: 'plan', note: `拒绝空壳伏笔 ${id}（缺少可读名称或描述）` })
            continue
          }
          const card = { id, name: String(hint.name ?? '').trim().slice(0, 40) || id.slice(id.indexOf('.') + 1), review: 'pending' }
          if (desc) card['简介'] = desc
          if (folder === 'foreshadowings') {
            card.plant_chapter = chapter.n
            const planned = Number(hint.plan_resolve_chapter)
            if (Number.isFinite(planned) && planned > chapter.n) card.plan_resolve_chapter = Math.min(total, Math.round(planned))
            card.status = '待埋'
          }
          if (folder === 'characters') Object.assign(card, { importance: 'supporting', status: '在世' })
          if (folder === 'items') {
            for (const key of ['truth_group', 'truth_value', 'truth_status', 'state', 'owner']) {
              const value = String(hint[key] ?? '').trim()
              if (value) card[key] = value.slice(0, 120)
            }
          }
          if (folder === 'locations') {
            card.type = 'site'
            // 跟着这一章其它地点走：没有板块的新地点画不到地图上
            const region = inferRegionFor(chapter.uses, cardMap)
            if (region) card.parent = region
          }
          try {
            await upsertCard(dir, folder, card)
            known.add(id)
            cardMap.set(id, { id, folder, data: { ...card } })
            kept.push(id)
            createdCards.push(id)
          } catch {
            // id 写法不合规：这一项不进章纲，免得体检报「引用了不存在的资源」
          }
        }
        chapter[key] = kept
      }
    }

    const finalized = new Map(book.chapters.filter(chapter => chapter.hasMain && chapter.outline).map(chapter => [chapter.n, chapter]))
    for (const [index, chapter] of chapters.entries()) {
      const locked = !force ? finalized.get(chapter.n) : null
      if (locked) {
        // 定稿章的章纲是既成事实：批次卡里沿用它，不让重新规划改写历史。
        chapters[index] = {
          n: chapter.n,
          title: locked.outline.title,
          summary: chapter.summary,
          goal: locked.outline.goal,
          opposition: locked.outline.opposition,
          turn: locked.outline.turn,
          cost: locked.outline.cost,
          seam_open: locked.outline.seam_open,
          seam_close: locked.outline.seam_close,
          uses: locked.outline.uses,
          plants: locked.outline.plants,
          resolves: locked.outline.resolves,
          beats: [],
          ...(Array.isArray(locked.outline.scene_types) && locked.outline.scene_types.length > 0 ? { scene_types: locked.outline.scene_types } : {}),
          ...(Array.isArray(locked.outline.evidence_chain) && locked.outline.evidence_chain.length > 0 ? { evidence_chain: locked.outline.evidence_chain } : {}),
        }
        continue
      }
      await writeChapterOutline(dir, {
        ch: chapter.n,
        title: chapter.title,
        goal: chapter.goal,
        opposition: chapter.opposition,
        turn: chapter.turn,
        cost: chapter.cost,
        seam_open: chapter.seam_open,
        seam_close: chapter.seam_close,
        uses: chapter.uses,
        plants: chapter.plants,
        resolves: chapter.resolves,
        scene_types: chapter.scene_types,
        evidence_chain: chapter.evidence_chain,
        body: renderOutlineBody(chapter),
      })
    }

    // 批次号：重排已有批次就沿用它的号；新批次取「现有最大号 + 1」。
    // （不能按 from / 批次大小 推算——中途改过批次大小就会撞号、覆盖旧批次卡。）
    const existingBatch = book.batches.find(batch => batch.chapters.some(chapter => chapter.n === from))
    const index = Number(batchIndex) > 0 && !book.batches.some(batch => batch.index === Number(batchIndex) && batch !== existingBatch)
      ? Number(batchIndex)
      : existingBatch?.index ?? Math.max(0, ...book.batches.map(batch => batch.index)) + 1
    const card = renderBatchCard({
      index,
      status: 'confirmed',
      from,
      to,
      chapters,
      notes: ['章纲由工具生成，可手改；改完重跑写章即可。'],
      // 记下这批章纲依据的「总纲 + 章位表」：之后上游一改，体检就会提醒这批可能过期
      upstream: await upstreamFingerprint(dir),
    })
    await writeTextAtomic(join(dir, card.path), card.text)

    if (openSteer.length > 0) {
      await writeSteer(
        dir,
        steerItems.map(item => (item.done ? item : { done: true, text: `${item.text}（第 ${from}–${to} 章的章纲已采纳）` })),
      )
    }
    await updateBeatLedger(dir, chapters.map(chapter => ({
      n: chapter.n,
      title: chapter.title,
      goal: chapter.goal ?? '',
      opposition: chapter.opposition ?? '',
      turn: chapter.turn ?? '',
      cost: chapter.cost ?? '',
      uses: chapter.uses ?? [],
    })))
    this.runPhase(exec, 'plan', 'done', { chapter: from, from, to })
    return {
      batch: card.id,
      chapters: chapters.map(chapter => ({ n: chapter.n, title: chapter.title })),
      newCards: createdCards,
      steerUsed: openSteer.length,
    }
  }
  /* ------------------------------------------------------------ 写章 */

  async writeChapter(dir, n, { instruction, exec, targetWords, autoRepair = true } = {}) {
    this.runPhase(exec, 'write', 'start', { chapter: n })
    const book = await collectBook(dir, { includeBibleBody: true, lightVersions: true })
    const meta = book.meta
    const profile = scaleProfile(meta)
    let outline = book.chapters.find(chapter => chapter.n === n)?.outline ?? null
    if (!outline) {
      const planned = book.batches.flatMap(batch => batch.chapters).find(chapter => chapter.n === n)
      if (!planned) throw new Error(`第 ${n} 章还没有章纲：先调用 novel_plan 规划这一批。`)
      outline = planned
    }
    const cast = resolveRoleCast(book, outline ?? {}, { draftText: '' })
    const presentIds = cast.map(item => item.id)
    const minds =
      (typeof this.mindsEnabled === 'function' ? !this.mindsEnabled(meta) : this.config.characterMinds === false)
        ? []
        : await loadMindBrief(dir, book.bible, { throughChapter: Math.max(0, n - 1), presentIds }).catch(() => [])
    const facts = await readFacts(dir)
    const canonFocus = [...(outline?.uses ?? []), ...(outline?.plants ?? []), ...(outline?.resolves ?? [])]
    const canonText = renderCanonBlock(buildCanonState(book, { facts, throughChapter: Math.max(0, n - 1) }), { maxItems: 26, maxCharacters: 18, maxThreads: 18, focusIds: canonFocus })
    const stateHistory = renderStateHistory(book, facts, { throughChapter: Math.max(0, n - 1), focusIds: canonFocus })
    const overusedHabits = renderOverusedHabits(book, { throughChapter: Math.max(0, n - 1) })
    const related = retrieveRelatedChapters(book, { chapter: n, outline: outline ?? {}, limit: profile.relatedChapters })
    const handoff = buildHandoffNote(book)
    const authorNotes = await readAuthorNotes(dir)
    const extras = await contextSupplement(dir, book, outline ?? {}, String(instruction ?? '').slice(0, 400))
    const priorSignals = n > 1 ? await topSignalsForNext(dir, n - 1).catch(() => []) : []
    // 0.38 角色参演：在场角色先演 → 最小必要边界评审 → 批准后的演出进入写手 prompt。
    // 关闭时完全不调用模型、不写 ledger、不加 prompt 段，行为回到 0.37。
    const performanceOn =
      (typeof this.performanceEnabled === 'function' ? this.performanceEnabled(meta) : this.config.characterPerformance !== false) &&
      (typeof this.mindsEnabled === 'function' ? this.mindsEnabled(meta) : this.config.characterMinds !== false)
    let performance = null
    if (performanceOn) {
      try {
        performance = await runChapterPerformance({
          llm: this.llm,
          dir,
          book,
          outline: outline ?? {},
          chapter: n,
          target: this.targetFor(meta, 'writer'),
          guardTarget: this.targetFor(meta, 'reviewer'),
          exec,
        })
      } catch (error) {
        performance = {
          status: 'failed',
          reason: String(error?.message ?? error).slice(0, 300),
          brief: '',
          used: [],
          cast: [],
        }
      }
    }
    const performanceBrief = String(performance?.brief ?? '').trim()
    const performanceBlock = performanceBrief
      ? { name: '角色参演演出', value: performanceBrief, source: `ledger/performance/ch${pad(n)}.json`, pinned: true, priority: 'normal' }
      : null
    // 显式目标 > 本章已有目标（重写/续写不丢自定义目标）> 书级默认。
    const goal = Number(targetWords) > 0
      ? Number(targetWords)
      : Number(book.chapters.find(item => item.n === n)?.wordTarget) > 0
        ? Number(book.chapters.find(item => item.n === n).wordTarget)
        : Number(meta.chapter_words) || 2500
    const authorStyle = await readStyleProfile(dir)
    const instructionUsed = String(instruction ?? '')
    const styleBlocks = [
      ...(authorStyle ? [{ name: '作者的写法（本次写手）', value: authorStyle.slice(0, 2000), truncated: authorStyle.length > 2000 }] : []),
      ...(instructionUsed.trim() ? [{ name: '作者额外要求（本次写手）', value: instructionUsed, truncated: false }] : []),
    ]
    const pack = buildContextPack(book, n, {
      rules: this.rules(meta),
      facts,
      canonText,
      stateHistory,
      overusedHabits,
      relatedChapters: related.text,
      handoff,
      budget: {
        storySoFar: profile.context.storySoFar,
        rolling: profile.context.rolling,
        canon: profile.context.canon,
        related: profile.context.related,
        handoff: profile.context.handoff,
        rollingVolume: profile.context.rollingVolume,
      },
      minds,
      mindChapter: Math.max(0, n - 1),
      signals: priorSignals,
      authorNotes,
      seriesCanon: extras.seriesCanon,
      referenceEvidence: extras.referenceEvidence,
    })
    const packReceipt = manifestFromPack({
      stage: 'write',
      profile: 'write',
      chapter: n,
      book: meta.title ?? '',
      cast,
      blocks: [...pack.blocks, ...styleBlocks, ...(performanceBlock ? [performanceBlock] : [])],
      sourceVersions: {
        outline: textHash(JSON.stringify(outline ?? {})),
        bible: textHash(JSON.stringify(book.bible.map(card => [card.id, card.data?.status, card.data?.location]))),
        facts: textHash(JSON.stringify(facts)),
        mindsThrough: Math.max(0, n - 1),
        style: textHash(authorStyle),
        signals: priorSignals.map(signal => signal.id),
        seriesRevision: extras.series?.readsThrough ?? null,
        references: extras.referenceIds,
        ...(performanceBrief ? { performance: performance?.briefHash ?? performance?.hash ?? textHash(performanceBrief) } : {}),
      },
    })
    await saveContextReceipt(dir, packReceipt.manifest)
    const mindBrief = renderMindBrief(minds, { budgetBytes: PACK_BUDGET.minds, role: 'writer' })
    const system = writerSystem(meta)
    const user = writerUser(pack.text, meta, { chapter: n, targetWords: goal, instruction, styleProfile: authorStyle, performance: performanceBrief })

    let draft = await this.llm.complete({
      system,
      user,
      maxTokens: Math.max(2600, Math.round(goal * 2.4)),
      temperature: Number(meta.tuning?.temperature ?? this.config.temperature ?? 0.85),
      signal: exec?.signal,
      exec,
      label: `write-ch${pad(n)}`, target: this.targetFor(meta, 'writer'),
    })
    let body = normalizeChapterText(draft.text, n, outline.title)
    const scanRules = this.rules(meta, { targetWords: goal })
    const lengthPolicy = scanRules.lengthPolicy
    const limits = lengthLimits(lengthPolicy, goal)
    let scan = scanProse(body, scanRules)
    const ceiling = limits.aim
    const tooLong = countWords(body) > limits.trigger
    let trimmed = false
    let expanded = false
    const isShortBlock = result => result.issues.some(item => item.code === 'TOO_SHORT_TARGET' && item.severity === 'block')
    // TOO_LONG 变 block 只是「超过本书硬上限」，与 TOO_SHORT_TARGET 一样归篇幅问题；
    // 走压缩/补足专用路径，不要因为篇幅 block 就误用普通润色提示。
    const hasOtherBlock = result => result.issues.some(item => item.severity === 'block' && item.code !== 'TOO_SHORT_TARGET' && item.code !== 'TOO_LONG')

    // 一次就写太长很常见：趁修行的这次调用一起压下去，比「先审校再返修」省一轮。
    // 篇幅太短不走这里：润色提示不改情节、不补细节，专门走下面的 expand 补足调用。
    if (autoRepair && (hasOtherBlock(scan) || tooLong)) {
      const initialTooLong = tooLong
      const performanceKeep = performanceBrief
        ? `\n\n必须保留的已批准角色演出（压缩/修复时不得删除或改换其中的台词与动作；只可删掉重复叙述）：\n${performanceBrief}`
        : ''
      // 0.44：只超长（没有别的硬伤）时最多压两遍。第一遍常有“确实短了但仍高于宽容上限”，
      // 直接把它交给审校只会换来一轮更贵的返修；第二遍只对仍超标且确有变短的稿再压一次。
      const maxTrimPasses = initialTooLong && !hasOtherBlock(scan) ? 2 : 1
      for (let pass = 0; pass < maxTrimPasses; pass += 1) {
        const beforeWords = countWords(body)
        const currentTooLong = beforeWords > limits.trigger
        if (pass > 0 && (!currentTooLong || hasOtherBlock(scan))) break
        const problems = [
          ...scan.issues.filter(item => item.severity === 'block' && item.code !== 'TOO_SHORT_TARGET').map(item => `- ${item.message}`),
          ...(currentTooLong ? [`- 篇幅 ${beforeWords} 字，超过硬上限 ${ceiling} 字：删掉次要场景、砍掉重复的描写，把整章压到 ${ceiling} 字以内；不要新增场景，也不要改动收束`] : []),
        ].join('\n')
        if (!problems) break
        const overlongOnly = currentTooLong && !hasOtherBlock(scan)
        const repair = await this.llm.complete({
          system: overlongOnly ? compressSystem() : polishSystem(),
          user: overlongOnly
            ? `${compressUser({ text: body, currentWords: beforeWords, ceiling, goal })}${performanceKeep}`
            : `下面这一章违反了硬性行文规则，请修复后输出完整正文（不要解释改了什么）：\n\n违反项：\n${problems}${performanceKeep}\n\n原文：\n${body}`,
          maxTokens: Math.max(2600, Math.round(goal * 2.4)),
          temperature: 0.6,
          signal: exec?.signal,
          exec,
          label: `repair-ch${pad(n)}`, target: this.targetFor(meta, 'writer'),
        })
        const repaired = normalizeChapterText(repair.text, n, outline.title)
        const repairedScan = scanProse(repaired, scanRules)
        const repairedWords = countWords(repaired)
        // 采用压过之后的版本：只要它没有新的阻塞项，而且确实更短（或本来就因阻塞被打回）。
        const acceptable = repairedScan.level !== 'block' || scan.level === 'block'
        const adopted = acceptable && repaired.trim().length > 0 && (repairedWords <= beforeWords || scan.level === 'block')
        if (!adopted) break
        if (initialTooLong && repairedWords < beforeWords) trimmed = true
        const progressed = repairedWords < beforeWords
        const gained = beforeWords - repairedWords
        const meaningful = gained >= Math.max(40, Math.round(beforeWords * 0.04))
        body = repaired
        scan = repairedScan
        if (repairedWords <= limits.trigger) break
        if (!progressed) break
        // 首遍只抠掉几个字说明模型没真正压缩：别再把同一份稿送第二遍白花调用。
        if (pass === 0 && !meaningful) break
        // 0.56：首遍后还比宽容上限高出一成以上，说明模型明显没按目标压；再送第二遍只会更贵，
        // 真实 1200 字小样里两次二遍都反而更长/几乎不变。离达标很近时才值得再试一遍。
        if (pass === 0 && repairedWords > Math.round(limits.trigger * 1.12)) break
      }
    }

    // 新书开启了目标字数下限：初稿过短先补一次，只补具体细节、不换故事。
    // 采用条件：更长、没有新增别的硬伤、不越过已有的字数上限；补不够就保留原稿，交给审校/返修与字数门。
    const minRatio = lengthPolicy.minRatio
    let expandInfo = null
    if (autoRepair && lengthPolicy.minGate && minRatio > 0 && minRatio < 1 && isShortBlock(scan) && !hasOtherBlock(scan)) {
      const beforeWords = countWords(body)
      const minWords = limits.min
      const maxWords = limits.aim
      const expandStartedAt = Date.now()
      const expandAssembled = assembleContext({
        stage: 'expand',
        profile: 'expand',
        chapter: n,
        book: meta.title ?? '',
        cast,
        sourceVersions: {
          draft: textHash(body),
          mindsThrough: Math.max(0, n - 1),
          ...(performanceBrief ? { performance: performance?.briefHash ?? performance?.hash ?? textHash(performanceBrief) } : {}),
        },
        blocks: [
          { id: 'minds', name: '角色视界', value: mindBrief, source: 'ledger/character-minds', pinned: true },
          ...(performanceBrief ? [{ id: 'performance', name: '角色参演演出', value: performanceBrief, source: 'ledger/performance', pinned: true }] : []),
          { id: 'draft', name: '原稿', value: body, source: 'writeChapter draft', pinned: true },
        ],
      })
      await saveContextReceipt(dir, expandAssembled.manifest)
      const expand = await this.llm.complete({
        system: expandSystem(),
        user: expandUser({ text: body, targetWords: goal, minWords, maxWords, currentWords: beforeWords, minds: expandAssembled.byId.minds ?? '', performance: expandAssembled.byId.performance ?? '' }),
        maxTokens: Math.max(2600, Math.round(goal * 2.4)),
        temperature: 0.65,
        signal: exec?.signal,
        exec,
        label: `expand-ch${pad(n)}`, target: this.targetFor(meta, 'writer'),
      })
      const grown = normalizeChapterText(expand.text, n, outline.title)
      const grownScan = scanProse(grown, scanRules)
      const grownWords = countWords(grown)
      let rejectReason = ''
      if (grown.trim().length === 0) rejectReason = 'empty'
      else if (grownWords <= beforeWords) rejectReason = 'not-longer'
      else if (grownWords > limits.trigger) rejectReason = 'too-long'
      else if (grownScan.issues.some(item => item.severity === 'block' && item.code !== 'TOO_SHORT_TARGET')) rejectReason = 'other-block'
      const adopted = rejectReason === ''
      if (adopted) {
        body = grown
        scan = grownScan
        expanded = true
      }
      const stillShort = adopted && isShortBlock(grownScan)
      expandInfo = {
        beforeWords,
        afterWords: grownWords,
        adopted,
        ...(adopted ? {} : { reason: rejectReason }),
        ...(stillShort ? { stillShort: true } : {}),
        scan: grownScan.level,
        ms: Date.now() - expandStartedAt,
      }
      // 被拒的补足稿不进正文，但必须留下可诊断的记录：下次遇到 ch001 那种「71 秒 expand 后仍未采用」
      // 能知道是太长、没变长，还是带进了别的硬伤，不用再靠 usage token 猜。
      try {
        await mkdir(join(dir, 'ledger'), { recursive: true })
        await appendFile(
          join(dir, 'ledger', 'expand.jsonl'),
          `${JSON.stringify({
            at: Date.now(),
            chapter: n,
            targetWords: goal,
            minWords,
            maxWords,
            beforeWords,
            afterWords: grownWords,
            adopted,
            reason: adopted ? (stillShort ? 'adopted-still-short' : 'adopted') : rejectReason,
            ms: expandInfo.ms,
            blockCodes: [...new Set(grownScan.issues.filter(item => item.severity === 'block').map(item => item.code))],
            ...(adopted ? {} : { preview: String(grown).replace(/\s+/gu, ' ').trim().slice(0, 24) }),
          })}\n`,
          'utf8',
        )
      } catch {
        // 诊断记录写不进不影响正文；下次 write step 里仍有 expand 摘要。
      }
    }

    const folder = join(dir, 'chapters', chapterDir(n))
    await ensureDir(folder)
    // 把本章实际字数目标写进章 meta：后续审校/定稿在别的调用里也要按同一目标判，
    // 不能让 novel_write(targetWords=1500) 写出的稿被书级 2500 的目标拦下。
    if (outline && !(await exists(join(folder, 'outline.md')))) {
      await writeChapterOutline(dir, { ch: n, ...outline })
    }
    const version = await nextVersionNumber(folder)
    const relative = join('chapters', chapterDir(n), `v${version}-writer-a.md`)
    await writeTextAtomic(join(dir, relative), ensureTrailingNewline(body))
    await rememberWordTarget(dir, n, goal, { version: `v${version}` })

    const words = countWords(body)
    this.runPhase(exec, 'write', 'done', { chapter: n, words, version: `v${version}` })
    return {
      n,
      title: outline.title ?? '',
      version: `v${version}`,
      path: relative,
      words,
      ...(trimmed ? { trimmed } : {}),
      ...(expanded ? { expanded } : {}),
      ...(expandInfo ? { expand: expandInfo } : {}),
      targetWords: goal,
      scan: { level: scan.level, issues: scan.issues, stats: scan.stats },
      usage: draft.usage,
      ...(performance
        ? {
            performance: {
              status: performance.status ?? '',
              ...(performance.reason ? { reason: performance.reason } : {}),
              used: (performance.used ?? []).map(item => ({ id: item.id, name: item.name, decision: item.decision ?? '' })),
              ...(performance.briefHash ? { briefHash: performance.briefHash } : {}),
              path: join('ledger', 'performance', `ch${pad(n)}.json`),
            },
          }
        : {}),
    }
  }

  /* ------------------------------------------------------------ 审校 */

  /** 行文扫描用的规则：副词预算 + 作者自定的禁写正则。 */
  rules(meta, { targetWords = 0 } = {}) {
    // 书级微调（book.toml [tuning]）优先于插件配置：一本书的口味不该影响另一本。
    const tuned = Number(meta?.tuning?.adverbBudget)
    const seamGate = String(meta?.tuning?.seam_gate ?? 'warn')
    // 显式传入本章目标（writeChapter.targetWords / 章 meta.word_target）时，
    // 扫描、审校、定稿都按这一目标判，不再各自拿书级 chapter_words 另算。
    const chapterWords = Number(targetWords) > 0 ? Number(targetWords) : Number(meta?.chapter_words) || 0
    const policy = resolveLengthPolicy(meta)
    const forbiddenPatterns = [
      ...new Set([
        ...(Array.isArray(this.config.forbiddenPatterns) ? this.config.forbiddenPatterns : []),
        ...(Array.isArray(meta?.tuning?.forbidden_patterns) ? meta.tuning.forbidden_patterns : []),
      ]),
    ]
    return {
      // 章节目标字数：行文扫描拿它判「过长」（口径来自本书生效的 lengthPolicy）
      ...(chapterWords > 0 ? { targetWords: chapterWords } : {}),
      // 只有本书显式开启下限门（新书默认或作者 opt-in）才拦短稿；老书默认不追溯。
      ...(chapterWords > 0 && policy.minGate ? { minWordsRatio: policy.minRatio } : {}),
      lengthPolicy: policy,
      seamGate,
      adverbBudget: tuned > 0 ? tuned : this.config.adverbBudget,
      forbiddenPatterns,
    }
  }

  /**
   * 审校一章「当前要处理的那一版」：有草稿取最新一版（返修、作者改稿都会产生新版本），
   * 只有定稿没有版本文件的旧书才审 main.md。也可以用 version 指定审哪一版。
   * 报告里记下所审那一版的内容指纹；定稿门只认指纹对得上的报告。
   */
  async reviewChapter(dir, n, { exec, save = true, version, withSeamHints = true, instruction } = {}) {
    const book = await collectBook(dir, { includeBibleBody: true, chapterTextFor: n, lightVersions: true })
    const chapter = book.chapters.find(item => item.n === n)
    if (!chapter) throw new Error(`第 ${n} 章不存在。`)
    const candidate = pickVersion(chapter, version)
    if (!candidate || !candidate.text) throw new Error(`第 ${n} 章还没有正文可审。`)
    this.runPhase(exec, 'review', 'start', { chapter: n })
    const text = candidate.text
    const hash = textHash(text)
    const cast = resolveRoleCast(book, chapter.outline ?? {}, { draftText: text })
    const presentIds = cast.map(item => item.id)
    const minds =
      (typeof this.mindsEnabled === 'function' ? !this.mindsEnabled(book.meta) : this.config.characterMinds === false)
        ? []
        : await loadMindBrief(dir, book.bible, { throughChapter: Math.max(0, n - 1), presentIds }).catch(() => [])
    const facts = await readFacts(dir)
    // 0.42：审校前先跑一次确定性人物身份/真品唯一/证据链审计；既写入审校提示，也在模型漏报时兜底。
    const narrativeFindings = auditNarrativeIntegrity(book, { throughChapter: n, chapter: n, text })
      .filter(item => !item.chapter || Number(item.chapter) === Number(n))
    const profile = scaleProfile(book.meta)
    const canonFocus = [...(chapter.outline?.uses ?? []), ...(chapter.outline?.plants ?? []), ...(chapter.outline?.resolves ?? [])]
    const canonText = renderCanonBlock(buildCanonState(book, { facts, throughChapter: Math.max(0, n - 1) }), { maxItems: 26, maxCharacters: 18, maxThreads: 18, focusIds: canonFocus })
    const stateHistory = renderStateHistory(book, facts, { throughChapter: Math.max(0, n - 1), focusIds: canonFocus })
    const overusedHabits = renderOverusedHabits(book, { throughChapter: Math.max(0, n - 1) })
    const related = retrieveRelatedChapters(book, { chapter: n, outline: chapter.outline ?? {}, limit: profile.relatedChapters })
    const handoff = buildHandoffNote(book)
    const chapterTarget = await wordTargetForVersion(dir, n, candidate.version, chapter.wordTarget, book.meta.chapter_words)
    const rules = this.rules(book.meta, { targetWords: chapterTarget })
    const authorNotes = await readAuthorNotes(dir)
    const extras = await contextSupplement(dir, book, chapter.outline ?? {}, text.slice(0, 300))
    const pack = buildContextPack(book, n, {
      rules,
      facts,
      canonText,
      stateHistory,
      overusedHabits,
      relatedChapters: related.text,
      handoff,
      budget: {
        storySoFar: profile.context.storySoFar,
        rolling: profile.context.rolling,
        canon: profile.context.canon,
        related: profile.context.related,
        handoff: profile.context.handoff,
        rollingVolume: profile.context.rollingVolume,
      },
      minds,
      mindChapter: Math.max(0, n - 1),
      authorNotes,
      seriesCanon: extras.seriesCanon,
      referenceEvidence: extras.referenceEvidence,
    })
    const hints = withSeamHints ? seamHints(book, n, text) : []
    const authorStyle = await readStyleProfile(dir)
    const styleUsed = authorStyle.slice(0, 2000)
    const instructionUsed = String(instruction ?? '').slice(0, 400)
    const extraBlocks = [
      ...(styleUsed ? [{ name: '作者的写法（本次审校）', value: styleUsed, truncated: authorStyle.length > styleUsed.length }] : []),
      ...(instructionUsed.trim() ? [{ name: '本次审校额外要求', value: instructionUsed, truncated: String(instruction ?? '').length > instructionUsed.length }] : []),
    ]
    const packReceipt = manifestFromPack({
      stage: 'review',
      profile: 'review',
      chapter: n,
      book: book.meta?.title ?? '',
      cast,
      blocks: [...pack.blocks, ...extraBlocks, { name: '当前审校正文', value: text, truncated: false }],
      sourceVersions: {
        outline: await outlineVersion(dir, n),
        draft: hash,
        bible: textHash(JSON.stringify(book.bible.map(card => [card.id, card.data?.status, card.data?.location]))),
        facts: textHash(JSON.stringify(facts)),
        mindsThrough: Math.max(0, n - 1),
        rules: textHash(JSON.stringify(rules)),
        style: textHash(authorStyle),
        seamHints: hints.length,
        seriesRevision: extras.series?.readsThrough ?? null,
        references: extras.referenceIds,
      },
    })
    await saveContextReceipt(dir, packReceipt.manifest)
    const scan = scanProse(text, rules)
    const reviewerTarget = this.targetFor(book.meta, 'reviewer')
    const { value, raw } = await this.llm.completeJson({
      system: reviewSystem(book.meta),
      user: reviewUser({
        chapter: n,
        text,
        packText: pack.text,
        scan,
        styleProfile: styleUsed,
        seamHints: hints,
        instruction: instructionUsed,
        narrativeChecks: narrativeFindings.map(item => `[${item.severity}] ${item.message}${item.hint ? `（${item.hint}）` : ''}`),
      }),
      maxTokens: 6000,
      temperature: 0.3,
      signal: exec?.signal,
      exec,
      label: `review-ch${pad(n)}`, target: reviewerTarget,
    })
    const report = normalizeReview(value)
    promoteHardReviewIssues(report, { enabled: book.meta?.tuning?.strict_continuity !== false })
    applyNarrativeFindings(report, narrativeFindings, n)
    report.n = n
    report.text_hash = hash
    report.version = candidate.version
    // 审校口径版本（当前审校提示词的指纹）+ 实际出报告模型：换提示词/模型之后，旧“通过”不再被当成同一种审校
    report.reviewer_version = textHash(reviewerVersionText(book.meta))
    report.reviewer_model = raw?.provider && raw?.model ? `${raw.provider}/${raw.model}` : String(raw?.model ?? '')
    // 记录“实际请求的目标”（显式指定失败回退默认模型时与 reviewer_model 不同）；
    // 新鲜度比较的是这个目标，不再把同目标的合法回退误判成换模型。
    report.reviewer_target = reviewerTarget ? `${reviewerTarget.provider}/${reviewerTarget.model}` : report.reviewer_model
    if (raw?.fallbackFrom) report.reviewer_fallback_from = String(raw.fallbackFrom)
    const worldEpoch = await readWorldEpoch(dir)
    if (worldEpoch) report.world_epoch = worldEpoch
    // 报告同时绑定「这一版章纲」：只改章纲不改正文，旧的“通过”也不该再算数
    report.outline_hash = await outlineVersion(dir, n)
    if (save) {
      const id = `review-ch${pad(n)}-${Date.now().toString(36)}`
      const path = join(dir, 'ledger', `${id}.md`)
      const frontmatter = {
        id,
        chapter: n,
        overall: report.overall,
        verdicts: JSON.stringify(report.verdicts),
        version: candidate.version,
        text_hash: hash,
        outline_hash: report.outline_hash,
        reviewer: 'novel-forge/reviewer',
        reviewer_version: report.reviewer_version,
        reviewer_model: report.reviewer_model,
        ...(report.reviewer_fallback_from ? { reviewer_fallback_from: report.reviewer_fallback_from } : {}),
        reviewer_target: report.reviewer_target,
        ...(report.world_epoch ? { world_epoch: report.world_epoch } : {}),
        date: formatDate(),
      }
      const body = renderReviewBody(report, n)
      await writeTextAtomic(path, stringifyFrontmatter(frontmatter, body))
      const details = `${JSON.stringify({ chapter: n, ...report }, null, 2)}\n`
      // 每章一份明细（返修要读问题清单）；latest-review.json 是旧位置，留着兼容。
      await writeTextAtomic(join(dir, 'ledger', `review-ch${pad(n)}.latest.json`), details)
      await writeTextAtomic(join(dir, 'ledger', 'latest-review.json'), details)
      try {
        await saveChapterSignals(dir, n, { source: 'review', signals: signalsFromReview(report, n) })
      } catch {
        // 信号落盘失败不挡审校报告与定稿门
      }
      report.path = path
    }
    report.scan = { level: scan.level, issues: scan.issues }
    this.runPhase(exec, 'review', 'done', { chapter: n, overall: report.overall })
    return report
  }

  /* ------------------------------------------------------------ 定稿 */

  /**
   * 定稿：把候选稿写成 main.md。过三道门才写：
   *   行文硬门（占位符 / 工作编号 / 禁写内容）、章纲门（有章纲）、审校门。
   * 审校门的规矩：这一版必须被审过（报告的内容指纹对得上）且没有不通过项。
   * 「审校调用失败」不等于「审校通过」——没有报告就不放行。
   *
   * @param {object} [options]
   * @param {string} [options.version] 指定定哪一版（缺省 = 最新一版）
   * @param {boolean} [options.force] 越过全部门禁（会记入 ledger/forced.jsonl）
   * @param {boolean} [options.skipReview] 这一次不要求模型审校（只过确定性的门）
   * @param {boolean} [options.dryRun] 只判定能不能定稿，不写盘
   */
  async finalizeChapter(dir, n, { version, exec, force = false, skipReview = false, dryRun = false } = {}) {
    const book = await collectBook(dir, { includeBibleBody: true, chapterTextFor: n, lightVersions: true })
    const chapter = book.chapters.find(item => item.n === n)
    if (!chapter) throw new Error(`第 ${n} 章不存在。`)
    const picked = pickVersion(chapter, version)
    if (!picked) {
      if (version) throw new Error(`找不到版本 ${version}。`)
      throw new Error(`第 ${n} 章还没有草稿，先写这一章。`)
    }
    if (picked.source === 'main') {
      // 只有定稿、没有版本文件的旧章：已经是终稿，无事可做。
      return { ok: true, n, version: 'main', words: countWords(picked.text), already: true }
    }
    const text = picked.text
    const hash = textHash(text)
    const review = await this.readLatestReview(dir, n)
    const requireReview = !skipReview && this.config.blockOnReviewFailure !== false && book.meta.tuning?.skip_review !== true
    const chapterTarget = await wordTargetForVersion(dir, n, picked.version, chapter.wordTarget, book.meta.chapter_words)
    const rules = this.rules(book.meta, { targetWords: chapterTarget })
    // skipReview = 「作者认可现在这一版」：不再拿审校结论当门，只留行文硬门与章纲门。
    // 接缝硬门：只有作者在 book.toml 里把 seam_gate 设成 block 才拦（默认只提醒）。
    const seamReasons =
      !force && rules.seamGate === 'block' ? seamBlockers(book, n, text) : []
    // （以前这里仍会把 blocked 的结论拿去拦，和「只过确定性的门」的说法对不上。）
    const reviewerTarget = this.targetFor(book.meta, 'reviewer')
    const reviewerModel = reviewerTarget ? `${reviewerTarget.provider}/${reviewerTarget.model}` : ''
    const worldEpoch = await readWorldEpoch(dir)
    const narrativeFindings = auditNarrativeIntegrity(book, { throughChapter: n, chapter: n, text })
      .filter(item => !item.chapter || Number(item.chapter) === Number(n))
    const narrativeReasons = narrativeFindings
      .filter(item => item.severity === 'block')
      .map(item => `叙事不变量：${item.message}${item.hint ? `（${item.hint}）` : ''}`)
    const guard = finalizeGuard({
      text,
      review: requireReview ? review : null,
      outline: chapter.outline,
      rules,
      requireReview,
      hash,
      outlineHash: await outlineVersion(dir, n),
      reviewerVersion: textHash(reviewerVersionText(book.meta)),
      reviewerModel,
      worldEpoch,
      seam: seamReasons,
      extraReasons: narrativeReasons,
    })
    if (!guard.pass && !force) {
      return {
        ok: false,
        n,
        version: picked.version,
        reasons: guard.reasons,
        scan: guard.scan,
        // 只差一次审校（没审过，或稿子改过）：调用方应该去审，而不是去返修。
        needsReview: requireReview && (!review || guard.stale),
      }
    }
    if (dryRun) return { ok: true, n, version: picked.version, words: countWords(text), dryRun: true }

    const folder = join(dir, 'chapters', chapterDir(n))
    // 先登记「定稿后维护待做」，再写 main.md：写盘前崩溃也能在下次跑的时候被认出来并补做。
    const maintenancePolicy = typeof this.memoryPolicyFor === 'function' ? this.memoryPolicyFor(book.meta) : ''
    await ensureMaintenance(dir, n, hash, { policy: maintenancePolicy })
    await writeTextAtomic(join(folder, 'main.md'), ensureTrailingNewline(text))
    await rememberVersionWordTarget(dir, n, 'main', chapterTarget)
    const metaLines = [
      '# 章节版本集元信息（由 novel-forge 生成）',
      `ch = ${n}`,
      `title = "${escapeToml(chapter.outline?.title ?? chapter.title ?? '')}"`,
      'status = "final"',
      `word_count = ${countWords(text)}`,
      ...(chapterTarget > 0 ? [`word_target = ${chapterTarget}`] : []),
      '',
      '[current]',
      `version = "${picked.version}"`,
      `hash = "${hash}"`,
      `finalized = "${formatDate()}"`,
    ]
    for (const item of chapter.versions) {
      metaLines.push('', '[[versions]]', `id = "v${item.version}"`, `source = "${escapeToml(item.source)}"`, `adopted = ${item.file === picked.file ? 'true' : 'false'}`)
    }
    await writeTextAtomic(join(folder, 'meta.toml'), `${metaLines.join('\n')}\n`)

    if (force && guard.reasons.length > 0) {
      // 强制越过门禁要留痕：以后查「这一章为什么没审就定了」有据可依。
      const { appendFile, mkdir } = await import('node:fs/promises')
      await mkdir(join(dir, 'ledger'), { recursive: true })
      await appendFile(
        join(dir, 'ledger', 'forced.jsonl'),
        `${JSON.stringify({ at: Date.now(), chapter: n, version: picked.version, reasons: guard.reasons })}\n`,
        'utf8',
      )
    }

    // 定稿了就说明「卡住的章」已经处理掉了
    await clearStall(dir, n)
    // 定稿后的出场索引与矩阵共享一次 collect/checkLedger；之前两步各扫一遍全书，
    // 数千章时每章定稿都把整本账本重算两次（O(N²) 写放大）。
    const ledgerBook = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
    const matrixLedger = {}
    const writeback = await this.writeBackAppearances(dir, n, text, { book: ledgerBook, ledgerOut: matrixLedger })
    await this.refreshMatrix(dir, { book: ledgerBook, ledger: matrixLedger })
    const batchStatus = await this.refreshBatchStatus(dir, n)
    return {
      ok: true,
      n,
      version: picked.version,
      words: countWords(text),
      scan: guard.scan,
      writeback,
      batchStatus,
      refinalized: chapter.hasMain,
      ...(guard.reasons.length > 0 ? { forcedReasons: guard.reasons } : {}),
    }
  }

  /**
   * 作者自己写（或改）一章：把文字存成一个新版本 vN-author.md，不直接动定稿。
   * 没有章纲的章会补一份最简章纲（标题取正文首行），否则定稿门会拦。
   * 存完之后走正常流程：审校 → 定稿。
   */
  async saveDraft(dir, n, text, { title, targetWords } = {}) {
    const chapterNumber = Math.round(Number(n))
    if (!(chapterNumber > 0)) throw new Error('缺少章号。')
    const raw = String(text ?? '').replace(/\r\n/gu, '\n')
    if (raw.trim().length === 0) throw new Error('正文是空的，没有可保存的内容。')
    const current = await readChapterSet(dir, chapterNumber, { includeVersionText: true })
    const heading = /^\s*#\s+(.+)$/mu.exec(raw)
    const headingTitle = heading ? heading[1].replace(/^第[0-9零一二三四五六七八九十百千]+章\s*[·.、:：-]?\s*/u, '').trim() : ''
    const chapterTitle = String(title ?? '').trim() || current.outline?.title || headingTitle
    const body = normalizeChapterText(raw, chapterNumber, chapterTitle)
    const meta = await readBookMeta(dir)
    const explicitTarget = Number(targetWords) > 0 ? Number(targetWords) : 0
    const chapterTarget = explicitTarget > 0
      ? explicitTarget
      : Number(current.wordTarget) > 0
        ? Number(current.wordTarget)
        : Number(meta.chapter_words) || 0
    const rules = this.rules(meta, {
      targetWords: chapterTarget,
    })
    const folder = join(dir, 'chapters', chapterDir(chapterNumber))
    await ensureDir(folder)
    const latest = candidateOf(current)
    if (latest && latest.source === 'version' && textHash(latest.text) === textHash(body)) {
      if (explicitTarget > 0) await rememberWordTarget(dir, chapterNumber, chapterTarget, { version: latest.version })
      return { n: chapterNumber, version: latest.version, words: countWords(body), unchanged: true, scan: summarizeScan(scanProse(body, rules)) }
    }
    if (!current.outline) {
      await writeChapterOutline(dir, {
        ch: chapterNumber,
        title: chapterTitle,
        seam_open: '',
        seam_close: '',
        uses: [],
        plants: [],
        resolves: [],
        body: `\n# 第${chapterNumber}章${chapterTitle ? ` · ${chapterTitle}` : ''}\n\n（这一章由作者直接执笔，章纲待补。）\n`,
      })
    }
    const version = await nextVersionNumber(folder)
    const relative = join('chapters', chapterDir(chapterNumber), `v${version}-author.md`)
    await writeTextAtomic(join(dir, relative), ensureTrailingNewline(body))
    await rememberWordTarget(dir, chapterNumber, chapterTarget, { version: `v${version}` })
    const scan = scanProse(body, rules)
    return { n: chapterNumber, version: `v${version}`, path: relative, words: countWords(body), scan: summarizeScan(scan) }
  }

  /** 定稿后回写批次状态：整批定稿 → finalized，部分定稿 → reviewing。 */
  async refreshBatchStatus(dir, n) {
    const batches = await readBatches(dir)
    const batch = batches.find(item => item.chapters.some(chapter => chapter.n === n))
    if (!batch) return null
    const done = []
    for (const chapter of batch.chapters) {
      done.push(await exists(join(dir, 'chapters', chapterDir(chapter.n), 'main.md')))
    }
    const status = done.every(Boolean) ? 'finalized' : done.some(Boolean) ? 'reviewing' : 'confirmed'
    if (status === batch.status) return status
    const raw = (await readTextOr(batch.path, '')) ?? ''
    if (raw.length === 0) return status
    const { data, body } = parseFrontmatter(raw)
    await writeTextAtomic(batch.path, stringifyFrontmatter({ ...data, status }, body))
    return status
  }

  /** 这一章最近一次审校的结论（含它审的是哪一版的内容指纹）。没审过返回 null。 */
  async readLatestReview(dir, n) {
    const { listDir } = await import('./util.js')
    const base = join(dir, 'ledger')
    const candidates = []
    for (const entry of await listDir(base)) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      if (!entry.name.startsWith(`review-ch${pad(n)}-`)) continue
      const text = (await readTextOr(join(base, entry.name), '')) ?? ''
      const { data } = parseFrontmatter(text)
      if (Number(data.chapter) !== n) continue
      candidates.push({ path: join(base, entry.name), name: entry.name, data })
    }
    if (candidates.length === 0) return null
    // 文件名里带时间戳（36 进制、等长），按名字排序即按时间排序。
    candidates.sort((a, b) => (a.name.length - b.name.length) || a.name.localeCompare(b.name))
    const latest = candidates[candidates.length - 1]
    let verdicts = {}
    try {
      const raw = latest.data.verdicts
      verdicts = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw && typeof raw === 'object' ? raw : {}
    } catch {
      verdicts = {}
    }
    return {
      overall: latest.data.overall,
      verdicts,
      text_hash: typeof latest.data.text_hash === 'string' ? latest.data.text_hash : '',
      outline_hash: typeof latest.data.outline_hash === 'string' ? latest.data.outline_hash : '',
      version: typeof latest.data.version === 'string' ? latest.data.version : '',
      path: latest.path,
      reviewer: latest.data.reviewer,
      reviewer_version: typeof latest.data.reviewer_version === 'string' ? latest.data.reviewer_version : '',
      reviewer_model: typeof latest.data.reviewer_model === 'string' ? latest.data.reviewer_model : '',
      reviewer_fallback_from: typeof latest.data.reviewer_fallback_from === 'string' ? latest.data.reviewer_fallback_from : '',
      reviewer_target: typeof latest.data.reviewer_target === 'string' ? latest.data.reviewer_target : '',
      world_epoch: typeof latest.data.world_epoch === 'string' ? latest.data.world_epoch : '',
      date: latest.data.date,
    }
  }

  /** 把本章实际出场的资源写回卡片 frontmatter（appears_in / 伏笔状态）。 */
  async writeBackAppearances(dir, n, text, { book: preloaded = null, ledgerOut = null } = {}) {
    const book = preloaded ?? await collectBook(dir, { includeBibleBody: false, lightVersions: true })
    const ledger = checkLedger(book)
    const { appearances, lastSeen } = ledger
    if (ledgerOut) Object.assign(ledgerOut, { appearances, lastSeen })
    const ids = appearances.get(n) ?? []
    const appeared = new Set(ids)
    const updated = []
    for (const id of ids) {
      const card = book.bible.find(item => item.id === id)
      if (!card) continue
      const raw = await readTextOr(card.path, null)
      if (raw === null) continue
      const { data, body } = parseFrontmatter(raw)
      const list = new Set(Array.isArray(data.appears_in) ? data.appears_in : [])
      if (list.has(n)) continue
      list.add(n)
      data.appears_in = [...list].sort((a, b) => a - b)
      await writeTextAtomic(card.path, stringifyFrontmatter(data, body))
      updated.push(id)
    }
    // 重定稿后正文里不再出现的资源：清掉卡上该章旧的 appears_in，不把旧版本出场记录留在 frontmatter。
    for (const card of book.bible) {
      if (appeared.has(card.id)) continue
      const raw = await readTextOr(card.path, null)
      if (raw === null) continue
      const { data, body } = parseFrontmatter(raw)
      const list = Array.isArray(data.appears_in) ? data.appears_in : []
      let changed = false
      if (list.includes(n)) {
        data.appears_in = list.filter(value => Number(value) !== Number(n))
        changed = true
      }
      if (Number(data.resolve_chapter_actual) === Number(n)) {
        data.status = String(data.resolve_previous_status ?? '待回收')
        delete data.resolve_chapter_actual
        delete data.resolve_previous_status
        changed = true
      }
      if (!changed) continue
      await writeTextAtomic(card.path, stringifyFrontmatter(data, body))
    }

    // 伏笔回收：章纲 resolves 只是计划，必须正文里确实出现/点名了这张伏笔卡才标记已回收。
    // 只写“resolved”却无正文证据会把未兑现的伏笔静默变成健康绿灯，后续规划和体检都不再催收。
    const chapter = book.chapters.find(item => item.n === n)
    const resolves = chapter?.outline?.resolves ?? []
    const resolved = []
    for (const id of resolves) {
      const card = book.bible.find(item => item.id === id)
      if (!card || card.kind !== 'foreshadowing') continue
      // 正文至少要点到这张伏笔卡（全名/别名，或去掉“撕掉的”这类修饰后的核心名，如「第七页」）。
      // 章纲的 resolves 只说明“计划在这章回收”，不能替代正文证据。
      const name = String(card.data?.name ?? '').trim()
      const aliases = Array.isArray(card.data?.aliases) ? card.data.aliases.map(String) : []
      const core = name.replace(/^.*的/u, '').trim()
      const terms = [name, ...aliases, ...(core.length >= 2 ? [core] : [])].map(item => item.trim()).filter(item => item.length >= 2)
      const mentioned = appeared.has(id) || terms.some(term => String(text ?? '').includes(term))
      if (!mentioned) continue
      const raw = await readTextOr(card.path, null)
      if (raw === null) continue
      const { data, body } = parseFrontmatter(raw)
      if (/resolved|已收/u.test(String(data.status ?? ''))) continue
      data.resolve_previous_status = String(data.status ?? '')
      data.status = 'resolved'
      data.resolve_chapter_actual = n
      await writeTextAtomic(card.path, stringifyFrontmatter(data, body))
      resolved.push(id)
    }
    return { appeared: ids, cards: updated, resolved, unresolved: resolves.filter(id => !resolved.includes(id) && book.bible.find(card => card.id === id)?.kind === 'foreshadowing') }
  }

  async refreshMatrix(dir, { book: preloaded = null, ledger: preloadedLedger = null } = {}) {
    const book = preloaded ?? await collectBook(dir, { includeBibleBody: false, lightVersions: true })
    const { appearances, lastSeen } = preloadedLedger ?? checkLedger(book)
    const byCard = new Map()
    for (const [chapter, ids] of appearances ?? []) {
      for (const id of ids ?? []) {
        if (!byCard.has(id)) byCard.set(id, [])
        byCard.get(id).push(chapter)
      }
    }
    const lines = ['# 资源-章节矩阵', '', `> 由 novel-finalize 自动维护；最近更新 ${formatDate()}。`, '', '| 资源 | 类型 | 首次 | 最近 | 出场次数 |', '|---|---|---|---|---|']
    for (const card of book.bible) {
      const chapters = byCard.get(card.id) ?? []
      if (chapters.length === 0) continue
      lines.push(
        `| ${card.id}（${card.data.name ?? ''}） | ${card.kind} | ch${pad(chapters[0])} | ch${pad(lastSeen.get(card.id) ?? chapters[chapters.length - 1])} | ${chapters.length} |`,
      )
    }
    if (lines.length === 6) lines.push('| （暂无出场记录） | | | | |')
    await writeTextAtomic(join(dir, 'ledger', 'matrix.md'), `${lines.join('\n')}\n`)
    return { rows: Math.max(0, lines.length - 6) }
  }

  /* -------------------------------------------------------- 滚动摘要 */

  async writeRolling(dir, { from, to, exec } = {}) {
    const book = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
    const finalized = book.chapters.filter(chapter => chapter.hasMain)
    if (finalized.length === 0) return { updated: false, reason: '还没有定稿章' }
    const span = from && to ? finalized.filter(chapter => chapter.n >= from && chapter.n <= to) : finalized.slice(-5)
    if (span.length === 0) return { updated: false, reason: '区间内没有定稿章' }
    let minds = ''
    if (typeof this.mindsEnabled === 'function' ? this.mindsEnabled(book.meta) : this.config.characterMinds !== false) {
      try {
        const roster = await loadMindRoster(dir, book, { throughChapter: span[span.length - 1].n })
        minds = renderMindBrief(roster.minds.filter(view => view.hasState), { budgetBytes: 1600, role: 'summary' })
      } catch {
        // 摘要不因视界读取失败而停写
      }
    }
    const chapterBlocks = span.map((chapter, index) => {
      const raw = String(chapter.mainText ?? '')
      const prefix = raw.slice(0, 1400)
      return {
        id: `chapter-${index + 1}`,
        name: `ch${pad(chapter.n)} ${chapter.title ?? ''}`,
        value: raw,
        source: `chapters/.ch${pad(chapter.n)}/main.md`,
        budgetBytes: Buffer.byteLength(prefix, 'utf8'),
      }
    })
    const previousBody = String(book.rolling?.body ?? '')
    const summaryAssembled = assembleContext({
      stage: 'summary',
      profile: 'summary',
      chapter: span[span.length - 1].n,
      book: book.meta?.title ?? '',
      sourceVersions: {
        from: span[0].n,
        to: span[span.length - 1].n,
        chapters: textHash(JSON.stringify(span.map(chapter => [chapter.n, chapter.mainText ?? '']))),
        rolling: textHash(String(book.rolling?.body ?? '')),
        mindsThrough: span[span.length - 1].n,
      },
      blocks: [
        ...(previousBody
          ? [{ id: 'previousRolling', name: '上一版摘要', value: previousBody, source: 'outline/rolling.md', budgetBytes: Buffer.byteLength(previousBody.slice(0, 1000), 'utf8') }]
          : []),
        ...chapterBlocks,
        { id: 'minds', name: '角色视界', value: minds, source: 'ledger/character-minds', pinned: true },
      ],
    })
    await saveContextReceipt(dir, summaryAssembled.manifest)
    const summarySpan = span.map((chapter, index) => ({
      ...chapter,
      mainText: summaryAssembled.byId[`chapter-${index + 1}`] ?? '',
    }))
    const summaryPrevious = book.rolling
      ? { ...book.rolling, body: summaryAssembled.byId.previousRolling ?? '' }
      : book.rolling
    // 摘要要的是 Markdown 正文，不是 JSON——用 complete，不要用 completeJson。
    const result = await this.llm.complete({
      system: summarySystem(),
      user: summaryUser({ from: span[0].n, to: span[span.length - 1].n, chapters: summarySpan, previousRolling: summaryPrevious, minds: summaryAssembled.byId.minds ?? '' }),
      maxTokens: 2400,
      temperature: 0.4,
      signal: exec?.signal,
      exec,
      label: 'rolling', target: this.targetFor(book.meta, 'summary'),
    })
    const body = stripFence(result.text).slice(0, 2400)
    if (body.trim().length < 40) return { updated: false, reason: '摘要过短，已跳过' }
    const data = {
      covered: span[span.length - 1].n,
      batch: book.batches.filter(batch => batch.chapters.some(chapter => chapter.n === span[span.length - 1].n)).map(batch => batch.id)[0] ?? '',
      status: 'done',
      updated: formatDate(),
    }
    await writeTextAtomic(join(dir, 'outline', 'rolling.md'), stringifyFrontmatter(data, `${body.trim()}\n`))
    return { updated: true, covered: data.covered, chars: body.length }
  }

  /**
   * 卷级摘要：长篇/巨篇每约 50 章（或完本时）把已有卷摘要与新窗口的前情压成一份长期记忆。
   * 不做硬门禁：生成失败只记日志；下一窗口会再尝试，不拖垮正文/滚动摘要。
   */
  async writeRollingVolume(dir, { from, to, exec, force = false } = {}) {
    const book = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
    const span = { from: Math.max(1, Number(from) || 1), to: Math.max(1, Number(to) || 0) }
    const previous = String(book.rollingVolume?.body ?? '')
    const previousCovered = Number(book.rollingVolume?.data?.covered ?? book.rollingVolume?.covered ?? 0) || 0
    const targetTo = Math.max(span.to, previousCovered)
    // 卷摘要必须绑定输入依据：重定稿旧章、批准重大事实后 rolling/facts/前情变了，即使 covered 没变也要重建，
    // 否则长期记忆永远停在旧的持有/生死/伏笔状态。
    const basis = textHash(JSON.stringify({
      rolling: String(book.rolling?.body ?? ''),
      story: String(book.storySoFar ?? ''),
      cards: book.bible.map(card => [card.id, card.data?.owner, card.data?.state, card.data?.status, card.data?.location, card.data?.faction, card.data?.plan_resolve_chapter]),
    }))
    if (!force && targetTo <= previousCovered && book.rollingVolume?.data?.basis === basis) {
      return { updated: false, covered: previousCovered, skipped: true }
    }
    const windowText = String(book.storySoFar ?? '')
    const result = await this.llm.complete({
      system: volumeSummarySystem(),
      user: volumeSummaryUser({ previousVolume: previous, windowText, from: span.from, to: targetTo }),
      maxTokens: 2200,
      temperature: 0.3,
      signal: exec?.signal,
      exec,
      label: 'rolling-volume', target: this.targetFor(book.meta, 'summary'),
    })
    // 卷摘要要长期随每次规划/写作/审校进上下文；1200 字（约3.6KB）在长篇/巨篇档位预算内可完整保留。
    const body = String(result.text ?? '').trim().slice(0, 1200)
    if (body.length < 60) return { updated: false, reason: '卷级摘要过短' }
    const data = { covered: targetTo, from: 1, updated: formatDate(), basis }
    await writeTextAtomic(join(dir, 'outline', 'rolling-volume.md'), stringifyFrontmatter(data, `${body}\n`))
    return { updated: true, covered: targetTo, chars: body.length }
  }

  /* ------------------------------------------------------------ 润色 / 重写 */

  async rewriteChapter(dir, n, { instruction, exec, targetWords } = {}) {
    if (!instruction || instruction.trim().length === 0) throw new Error('重写需要一句具体要求（写什么、改哪里、往哪个方向改）。')
    return await this.writeChapter(dir, n, { instruction, exec, targetWords })
  }

  /**
   * 按最新审校报告返修：把 block/warn 项变成改写清单 → 在原稿上定向修改（不推翻重写）
   * → 存成新版本 → 重审 →（可选）定稿。
   *
   * 改的永远是「当前那一版」（最新版本，哪怕这一章已经定稿过）；清单也必须是针对这一版的，
   * 过期的清单不拿来改新稿。定稿这一步遵守审核关口：审核式下只登记待确认，不直接落 main.md。
   */
  async reviseChapter(dir, n, { extraInstruction, exec, autoFinalize = true, picked = null } = {}) {
    const book = await collectBook(dir, { includeBibleBody: true, chapterTextFor: n, lightVersions: true })
    const chapter = book.chapters.find(item => item.n === n)
    if (!chapter) throw new Error(`第 ${n} 章不存在。`)
    const candidate = candidateOf(chapter)
    const currentText = candidate?.text
    if (!currentText) throw new Error(`第 ${n} 章还没有正文可返修。`)

    const cast = resolveRoleCast(book, chapter.outline ?? {}, { draftText: currentText })
    const presentIds = cast.map(item => item.id)
    const mindsOn = typeof this.mindsEnabled === 'function' ? this.mindsEnabled(book.meta) : this.config.characterMinds !== false
    const minds = mindsOn
      ? await loadMindBrief(dir, book.bible, { throughChapter: Math.max(0, n - 1), presentIds }).catch(() => [])
      : []
    const mindBrief = renderMindBrief(minds, { budgetBytes: PACK_BUDGET.minds, role: 'writer' })
    const report = await this.readReviewDetails(dir, n)
    const reviewerTarget = this.targetFor(book.meta, 'reviewer')
    const freshness = reviewFreshness(report, {
      textHash: textHash(currentText),
      outlineHash: await outlineVersion(dir, n),
      reviewerVersion: textHash(reviewerVersionText(book.meta)),
      reviewerModel: reviewerTarget ? `${reviewerTarget.provider}/${reviewerTarget.model}` : '',
      worldEpoch: await readWorldEpoch(dir),
    })
    const fresh = freshness.fresh
    const all = fresh ? (report.issues ?? []).filter(item => item.severity !== 'nit') : []
    // 作者可以只勾其中几条：勾了就只改这几条，别顺手全改（有时他就想留一条）
    const pickedIssues = Array.isArray(picked)
      ? picked.map(Number).filter(index => Number.isInteger(index) && index >= 0 && index < all.length).map(index => all[index])
      : null
    const issues = pickedIssues && pickedIssues.length > 0 ? pickedIssues : all
    if (issues.length === 0 && !extraInstruction) {
      const staleReasons = reviewStaleReasons(freshness)
      return {
        ok: false,
        n,
        reason: !report
          ? '这一版还没有审校过：先审校，才有清单可修。'
          : staleReasons.length > 0
            ? `这份审校报告已过期（${staleReasons.join('；')}）：先重新审校当前版本，旧问题清单不能直接拿来改。`
            : '没有需要修的问题（最近一次审校没有列出要改的地方）。',
      }
    }

    // 上一章的结尾：「前后衔接」这类问题，光看本章是改不对的。
    const previous = book.chapters.find(item => item.n === n - 1)
    const previousTail = previous ? tailParagraphs(previous.mainText ?? previous.versions[previous.versions.length - 1]?.text ?? '', 2).slice(0, 600) : ''
    const targetWords = await wordTargetForVersion(dir, n, candidate.version, chapter.wordTarget, book.meta.chapter_words)
    const revisePolicy = resolveLengthPolicy(book.meta)
    const reviseLimits = lengthLimits(revisePolicy, targetWords)
    const currentWords = countWords(currentText)
    const targetMin = reviseLimits.min
    const reviseMinWords = reviseLimits.min
    const reviseMaxWords = reviseLimits.aim
    // 开启字数门的短稿：允许返修把它补到目标的 115% 以内，而不是被「涨幅不能超过八成」的护栏挡回去。
    const expandingShort = targetMin > 0 && currentWords < targetMin

    const reviseStyle = await readStyleProfile(dir)
    const reviseRules = Array.isArray(book.meta.author_rules) ? book.meta.author_rules.join('\n') : ''
    const reviseNotes = await readAuthorNotes(dir)
    const reviseExtras = await contextSupplement(dir, book, chapter.outline ?? {}, currentText.slice(0, 300))
    const reviseFacts = await readFacts(dir)
    const reviseProfile = scaleProfile(book.meta)
    const reviseCanonFocus = [...(chapter.outline?.uses ?? []), ...(chapter.outline?.plants ?? []), ...(chapter.outline?.resolves ?? [])]
    const reviseCanonText = renderCanonBlock(buildCanonState(book, { facts: reviseFacts, throughChapter: Math.max(0, n - 1) }), { maxItems: 26, maxCharacters: 18, maxThreads: 18, focusIds: reviseCanonFocus })
    const reviseStateHistory = renderStateHistory(book, reviseFacts, { throughChapter: Math.max(0, n - 1), focusIds: reviseCanonFocus })
    const reviseHabits = renderOverusedHabits(book, { throughChapter: Math.max(0, n - 1) })
    const reviseRelated = retrieveRelatedChapters(book, { chapter: n, outline: chapter.outline ?? {}, limit: reviseProfile.relatedChapters })
    const reviseHandoff = buildHandoffNote(book)
    const reviseRulesData = this.rules(book.meta, { targetWords })
    const reviseReference = buildRevisionReference(book, n, {
      rules: reviseRulesData,
      facts: reviseFacts,
      canonText: reviseCanonText,
      stateHistory: reviseStateHistory,
      overusedHabits: reviseHabits,
      relatedChapters: reviseRelated.text,
      handoff: reviseHandoff,
      budget: {
        storySoFar: reviseProfile.context.storySoFar,
        rolling: reviseProfile.context.rolling,
        rollingVolume: reviseProfile.context.rollingVolume,
        canon: reviseProfile.context.canon,
        related: reviseProfile.context.related,
        handoff: reviseProfile.context.handoff,
      },
      authorNotes: reviseNotes,
      seriesCanon: reviseExtras.seriesCanon,
      referenceEvidence: reviseExtras.referenceEvidence,
    })
    // 写章时已批准的角色演出：返修默认保留，只有审校/作者明确要求时才改。
    // 与写章同一套开关：关掉角色参演/角色视界后，旧 ledger 不得继续硬约束返修。
    const performanceOn =
      (typeof this.performanceEnabled === 'function' ? this.performanceEnabled(book.meta) : this.config.characterPerformance !== false) &&
      mindsOn
    const lastPerformance = performanceOn ? await readPerformanceBrief(dir, n).catch(() => null) : null
    const performanceBrief = lastPerformance?.brief ?? ''
    const reviseAssembled = assembleContext({
      stage: 'revise',
      profile: 'revise',
      chapter: n,
      book: book.meta?.title ?? '',
      cast,
      sourceVersions: {
        draft: textHash(currentText),
        outline: textHash(JSON.stringify(chapter.outline ?? {})),
        facts: textHash(JSON.stringify(reviseFacts)),
        mindsThrough: Math.max(0, n - 1),
        style: textHash(reviseStyle),
        review: report?.text_hash ?? '',
        seriesRevision: reviseExtras.series?.readsThrough ?? null,
        references: reviseExtras.referenceIds,
        ...(performanceBrief ? { performance: lastPerformance.hash } : {}),
      },
      blocks: [
        { id: 'issues', name: '必须修的清单', value: JSON.stringify(issues, null, 2), source: 'ledger/review-chNNN.latest.json', pinned: true },
        { id: 'instruction', name: '作者额外要求', value: String(extraInstruction ?? ''), source: 'caller.instruction / steer', pinned: true },
        { id: 'minds', name: '角色视界', value: mindBrief, source: 'ledger/character-minds', pinned: true },
        { id: 'rules', name: '长期要求', value: reviseRules, source: 'book.toml.author_rules', pinned: true },
        { id: 'authorNotes', name: '作者手记', value: reviseNotes, source: 'notes/tuning.md', budgetBytes: 1200 },
        { id: 'seriesCanon', name: '系列正史', value: reviseExtras.seriesCanon, source: reviseExtras.series?.file ?? '.series', budgetBytes: 2400 },
        { id: 'referenceEvidence', name: '参考素材证据', value: reviseExtras.referenceEvidence, source: 'references', budgetBytes: 1600, priority: 'optional' },
        { id: 'reference', name: '本章设定与已发生事实', value: reviseReference, source: 'context pack (revise)', budgetBytes: Math.max(800, Buffer.byteLength(reviseReference, 'utf8')), priority: 'optional' },
        ...(performanceBrief ? [{ id: 'performance', name: '角色参演演出', value: performanceBrief, source: 'ledger/performance', pinned: true }] : []),
        { id: 'style', name: '作者的写法', value: reviseStyle, source: 'outline/style.md', budgetBytes: Buffer.byteLength(reviseStyle.slice(0, 2000), 'utf8') },
        { id: 'previousTail', name: '上一章结尾', value: previousTail, source: '上一章结尾', priority: 'optional' },
        { id: 'draft', name: '当前正文', value: currentText, source: candidate?.version ?? 'latest', pinned: true },
      ],
    })
    await saveContextReceipt(dir, reviseAssembled.manifest)

    // 定向修改：给模型原稿 + 清单，要求只在原稿上改，篇幅浮动 ≤10%。
    const result = await this.llm.complete({
      system: reviseSystem({
        targetWords,
        currentWords,
        minWords: reviseMinWords,
        maxWords: reviseMaxWords,
        expandingShort,
      }),
    user: reviseUser({
      chapter: n,
      outline: chapter.outline,
      currentText,
      issues,
      extraInstruction: reviseAssembled.byId.instruction ?? '',
      previousTail: reviseAssembled.byId.previousTail ?? '',
      styleProfile: reviseAssembled.byId.style ?? '',
      authorRules: reviseAssembled.byId.rules ?? '',
      authorNotes: reviseAssembled.byId.authorNotes ?? '',
      seriesCanon: reviseAssembled.byId.seriesCanon ?? '',
      referenceEvidence: reviseAssembled.byId.referenceEvidence ?? '',
      mindBrief: reviseAssembled.byId.minds ?? '',
      reference: reviseAssembled.byId.reference ?? '',
      performance: reviseAssembled.byId.performance ?? '',
      targetWords,
      currentWords,
      minWords: reviseMinWords,
      maxWords: reviseMaxWords,
      expandingShort,
    }),
      maxTokens: Math.max(2600, Math.round(Math.max(countWords(currentText) * 2.6, expandingShort ? targetWords * 2.4 : 0))),
      temperature: 0.5,
      signal: exec?.signal,
      exec,
      label: `revise-ch${pad(n)}`, target: this.targetFor(book.meta, 'writer'),
    })
    let body = normalizeChapterText(result.text, n, chapter.outline?.title ?? chapter.title)
    let sizing = `${countWords(currentText)} → ${countWords(body)} 字`
    // 返修稿大幅缩水 = 模型把原文概括掉了；大幅膨胀 = 它在「修」的时候又写了一章。
    // 两种都不采用，原稿原样留着——否则一轮轮的返修只会让这一章离目标越来越远。
    //
    // 膨胀要跟自己比（一轮涨太多）**也**要跟目标比（一轮轮叠上去：真机上见过 700 字的目标被修到 2000 字）。
    const ratio = countWords(body) / Math.max(1, countWords(currentText))
    let words = countWords(body)
    const ceiling = Math.max(Math.round(countWords(currentText) * 1.25), targetWords > 0 ? Math.round(targetWords * 1.4) : 0)
    if (ratio < 0.6) {
      return { ok: false, n, reason: `返修稿比原稿短了四成以上（${sizing}），像是被概括了，没有采用。可以再试一次。`, sizing }
    }
    if (ratio > 1.8 && !(expandingShort && words <= reviseLimits.aim)) {
      return {
        ok: false,
        n,
        oversized: true,
        ceiling: Math.max(Math.round(countWords(currentText) * 1.25), targetWords > 0 ? Math.round(targetWords * 1.4) : 0),
        reason: `返修稿比原稿长了八成（${sizing}）：它在改的时候又写了一章，没有采用。可以只针对某一条意见再试。`,
        sizing,
      }
    }
    if (targetWords > 0 && words > ceiling) {
      const limit = Math.max(Math.round(countWords(currentText) * 1.25), Math.round(targetWords * 1.4))
      return {
        ok: false,
        n,
        oversized: true,
        ceiling: limit,
        reason:
          `返修稿 ${words} 字，超过了这一版允许的上限 ${limit} 字（原稿 ${countWords(currentText)} 字的 1.25 倍 / 章目标 ${targetWords} 字的 1.4 倍），没有采用。` +
          ' 返修只该改问题，不该把一章写成两章。',
        sizing,
      }
    }
    // 0.65：0.64 的真实 GO 已证明只靠提示词管不住“超目标返修反而变长”（1671→1770）。
    // 确定性后处理：原稿已超理想上限、返修稿反而更长时，再用专用压缩提示压一次；
    // 只有确实回到不超过原稿、未缩水过度、扫描无硬伤才采用，否则保留返修稿，不冒险采用坏压缩。
    let postTrim = null
    const originalWords = countWords(currentText)
    const idealMax = reviseLimits.aim
    // 0.67：0.65/0.66 真实GO显示小幅变长（+59/+48字）时压缩调用原样返回，白花1次调用与十几秒。
    // 只有增长超过 max(40字, 原稿5%) 才值得再试压缩；小幅增长直接保留返修稿，省掉无效调用。
    const reviseGrowth = words - originalWords
    const trimThreshold = Math.max(40, Math.round(originalWords * 0.05))
    if (idealMax > 0 && originalWords > idealMax && reviseGrowth > trimThreshold) {
      const revisedWords = words
      // 0.66：0.65 要求 1730→1380（删350，-20%）模型原样返回。先要求可行的小幅减字：
      // 至少回到原稿以下40字（1671→上限1631，只要求从1730删约100字），避免目标过陡导致完全不删。
      const trimCeiling = Math.max(idealMax, originalWords - 40)
      try {
        const trim = await this.llm.complete({
          system: compressSystem(),
          user: compressUser({ text: body, currentWords: revisedWords, ceiling: trimCeiling, goal: targetWords }),
          maxTokens: Math.max(1600, Math.round(revisedWords * 2.2)),
          temperature: 0.35,
          signal: exec?.signal,
          exec,
          label: `trim-ch${pad(n)}`,
          target: this.targetFor(book.meta, 'writer'),
        })
        const trimmedBody = normalizeChapterText(trim.text, n, chapter.outline?.title ?? chapter.title)
        const trimmedWords = countWords(trimmedBody)
        const trimmedScan = scanProse(trimmedBody, this.rules(book.meta, { targetWords }))
        const acceptable = trimmedWords < revisedWords && trimmedWords <= originalWords && trimmedWords >= Math.max(1, Math.round(revisedWords * 0.6)) && trimmedScan.level !== 'block'
        if (acceptable) {
          body = trimmedBody
          words = trimmedWords
          sizing = `${originalWords} → ${trimmedWords} 字（返修稿 ${revisedWords} 字，压缩回不超原稿）`
          postTrim = { applied: true, originalWords, revisedWords, trimmedWords, ceiling: trimCeiling, idealMax }
        } else {
          postTrim = { applied: false, originalWords, revisedWords, trimmedWords, ceiling: trimCeiling, idealMax, reason: '压缩稿未满足安全采用条件，保留返修稿' }
        }
      } catch (error) {
        if (exec?.signal?.aborted) throw error
        postTrim = { applied: false, originalWords, revisedWords, ceiling: trimCeiling, idealMax, reason: `压缩调用失败：${messageOf(error)}` }
      }
    }
    const scan = scanProse(body, this.rules(book.meta, { targetWords }))

    const folder = join(dir, 'chapters', chapterDir(n))
    await ensureDir(folder)
    const version = await nextVersionNumber(folder)
    await writeTextAtomic(join(dir, 'chapters', chapterDir(n), `v${version}-fix.md`), ensureTrailingNewline(body))
    await rememberWordTarget(dir, n, targetWords, { version: `v${version}` })

    const review = await this.reviewChapter(dir, n, { exec })
    const out = {
      n,
      version: `v${version}`,
      words: countWords(body),
      scan: { level: scan.level, issues: scan.issues },
      review: review.overall,
      verdicts: review.verdicts,
      fixed: issues.length,
      sizing,
      targetWords,
      idealMax,
      overTargetAfter: targetWords > 0 && words > idealMax,
      overBy: targetWords > 0 ? Math.max(0, words - idealMax) : 0,
      ...(postTrim ? { postTrim } : {}),
    }
    if (autoFinalize) {
      const finalized = await this.finalizeOrAsk(dir, n, { exec })
      out.finalize = finalized.ok
        ? { ok: true, words: finalized.words }
        : { ok: false, waiting: Boolean(finalized.waiting), reasons: finalized.reasons ?? ['返修后仍未通过审校'] }
    }
    return { ok: true, ...out }
  }

  /** 读最新一次审校的明细（问题清单存在每章一份的 json 里）。 */
  async readReviewDetails(dir, n) {
    for (const name of [`review-ch${pad(n)}.latest.json`, 'latest-review.json']) {
      const json = await readTextOr(join(dir, 'ledger', name), null)
      if (!json) continue
      try {
        const parsed = JSON.parse(json)
        if (Number(parsed.chapter) === Number(n)) return parsed
      } catch {
        // 落到下一个来源
      }
    }
    const summary = await this.readLatestReview(dir, n)
    if (!summary) return null
    return { ...summary, chapter: n, issues: [] }
  }

  /* ---------------------------------------------------------- 定稿与确认 */

  /** 给「定稿」待确认项准备的说明：字数、审校结论、亮点与还剩的提醒。 */
  /**
   * 定稿确认的版本身份：待确认项必须绑定到「哪一版正文 + 哪一版章纲」，
   * 否则作者批准旧条目时会把后来生成的另一版直接定稿。
   */
  async finalizeIdentity(dir, n) {
    const book = await collectBook(dir, { chapterTextFor: n, includeBibleBody: false, lightVersions: true })
    const chapter = book.chapters.find(item => item.n === n)
    const candidate = candidateOf(chapter)
    const version = String(candidate?.version ?? '')
    const textHashValue = textHash(String(candidate?.text ?? ''))
    const outlineHash = await outlineVersion(dir, n)
    return {
      key: `ch${pad(n)}:${version}:${textHashValue.slice(0, 8)}:${outlineHash.slice(0, 8)}`,
      version,
      textHash: textHashValue,
      outlineHash,
    }
  }

  async describeFinalize(dir, n) {
    const chapter = await readChapterSet(dir, n, { includeVersionText: true })
    const candidate = candidateOf(chapter)
    const details = await this.readReviewDetails(dir, n)
    const verdict = details?.overall === 'pass' ? '审校通过' : details?.overall === 'warn' ? '审校通过，有几条提醒' : '已过门禁'
    const warns = (details?.issues ?? []).filter(item => item.severity !== 'nit').length
    const highlight = (details?.highlights ?? [])[0]
    return {
      chapter: n,
      title: `第 ${n} 章「${chapter.title || '无标题'}」可以定稿了`,
      summary: [`${countWords(candidate?.text ?? '')} 字`, verdict, warns > 0 ? `${warns} 条提醒` : '', highlight ? `亮点：${highlight}` : ''].filter(Boolean).join(' · '),
      files: candidate ? [join('chapters', chapterDir(n), candidate.file).replace(/\\/gu, '/')] : [],
    }
  }

  /**
   * 自动流程里的定稿：先看能不能定（门禁），再看要不要问作者（审核关口）。
   *   全自动 → 直接定稿并做定稿后的回写
   *   审核式 → 登记一条待确认，返回 waiting；作者点头时（approve）才真正定稿
   */
  async finalizeOrAsk(dir, n, { exec, skipReview = false, onStep } = {}) {
    const probe = await this.finalizeChapter(dir, n, { exec, skipReview, dryRun: true })
    if (!probe.ok) return { ok: false, reasons: probe.reasons, needsReview: probe.needsReview }
    const meta = await readBookMeta(dir)
    const mode = gateMode(meta, 'finalize')
    const identity = await this.finalizeIdentity(dir, n)
    const key = identity.key
    const describe = async () => ({
      ...(await this.describeFinalize(dir, n)),
      payload: { version: identity.version, textHash: identity.textHash, outlineHash: identity.outlineHash },
    })
    await supersedePending(dir, {
      gate: 'finalize',
      predicate: item => Number(item.chapter) === Number(n) && item.key !== key,
      note: '这一章的稿子或章纲已更新，旧定稿确认作废',
    })
    let gate = await checkGate(dir, { mode, gate: 'finalize', key, describe })
    // 这一版就是按打回意见改出来的新稿：旧的「打回」已经消化，重新登记一条给作者看。
    if (gate.state === 'redo') gate = await checkGate(dir, { mode, gate: 'finalize', key, describe })
    if (gate.state === 'wait') {
      return { ok: false, waiting: true, pending: { gate: 'finalize', key, id: gate.item.id, title: gate.item.title, message: gate.item.summary, chapter: n }, reasons: ['等你确认后定稿'] }
    }
    return await this.finalizeAndRecord(dir, n, { exec, skipReview, onStep })
  }

  /** 定稿 + 定稿后的回写（事实回写、批次摘要、完本判定）。作者亲手点「定稿」走这里。 */
  async finalizeAndRecord(dir, n, { exec, version, force = false, skipReview = false, onStep } = {}) {
    return await withBookLock(dir, 'finalizeChapter', async () => {
      // 上一次定稿后维护没做完的章（facts / 摘要 / 完本标记），顺手补掉。
      // 本次要定的这一章除外：它马上会被重新登记、重新维护。
      try {
        await this.resumeMaintenance(dir, { exec, onStep, except: n })
      } catch (error) {
        if (exec?.signal?.aborted) throw error
        // 补做失败不拦这次定稿；待补记录还在 ledger/maintenance.json
      }
      const finalized = await this.finalizeChapter(dir, n, { exec, version, force, skipReview })
      if (!finalized.ok || finalized.already) return finalized
      const after = await this.afterFinalize(dir, n, { exec, onStep })
      return { ...finalized, after }
    })
  }

  /** 模型调用预算：book.toml [budget] max_calls > 0 时生效。 */
  async budgetState(dir) {
    const meta = await readBookMeta(dir)
    const max = Math.round(Number(meta.budget?.max_calls) || 0)
    const used = await this.usageUsed(dir)
    return { max, used, exceeded: max > 0 && used >= max, near: max > 0 && used >= max * 0.8 }
  }

  /**
   * 模型调用前的预算门。由 llm 层（每次真正发起调用前）调用：
   * 书级上限不再只拦 autopilot，手动写、批量、试跑后的维护等入口一视同仁。
   * exec 没有 bookDir（例如设置页的模型 A/B 试跑）时不占用、也不受书级上限约束。
   */
  async checkBudget(exec) {
    const dir = exec?.bookDir
    if (!dir || exec?.budgetExempt === true) return
    const budget = await this.budgetState(dir)
    if (!budget.exceeded) return
    const error = new Error(
      `这本书的模型调用已经用了 ${budget.used} 次，达到你设的上限 ${budget.max} 次。到设置里调高上限（或设为 0 取消上限）后再继续。`,
    )
    error.code = 'BUDGET_EXCEEDED'
    error.budget = budget
    throw error
  }

  /**
   * 这本书到目前为止调用了几次模型。
   *
   * 以前直接数 ledger/usage.jsonl 的行数，但那一行是异步 fire-and-forget 追加的：
   * 写盘失败或落后时，预算会被低估到「门形同虚设」。这里改成「起始行数 + 进程内增量」，
   * 文件仍照写（审计用），但门禁读的是内存里的准数。
   */
  async usageUsed(dir) {
    const key = keyOfDir(dir)
    let entry = this.usageCounts.get(key)
    if (!entry) {
      const raw = (await readTextOr(join(dir, 'ledger', 'usage.jsonl'), '')) ?? ''
      const base = raw.length === 0 ? 0 : raw.split('\n').filter(line => line.trim().length > 0).length
      entry = { base, delta: 0 }
      this.usageCounts.set(key, entry)
    }
    return entry.base + entry.delta
  }

  /**
   * 记一次模型调用（由 llm 的用量钩子调用）。
   * 还没初始化过计数的书先忽略：下一次读预算时会用文件行数初始化，那里已经含这一次。
   */
  noteUsage(dir) {
    const entry = this.usageCounts.get(keyOfDir(dir))
    if (entry) entry.delta += 1
  }

  /* -------------------------------------------------------- 自动连载 */

  /**
   * 全自动：补地基 → 规划 → 写 → 审 → 返修 → 定稿 → 回写，直到写完 chapters 章、
   * 遇到阻塞（blocked）、走到要作者确认的关口（paused）或全书完本（complete）。
   *
   * 单次调用最多写 config.maxChaptersPerCall 章，保证一次工具调用不会跑太久。
   * 每一步都先落盘；任何一步失败或被取消，已完成的产物都在，下次调用从断点继续。
   *
   * 三条不许破的规矩：
   *   · 审校没有完成（调用失败）≠ 审校通过：这一章停在草稿，不定稿；
   *   · 定稿门只认「审的就是这一版」的报告；
   *   · review 关口不替作者做决定：登记待确认后停下。
   */
  async autopilot(dir, { chapters = 1, instruction, exec, force = false, skipReview = false, holdFinalize = false, onStep } = {}) {
    const limit = Math.max(1, Math.min(Number(chapters) || 1, Number(this.config.maxChaptersPerCall) || 3))
    const steps = []
    /** 每一步都同时进返回值与可选订阅者（面板靠它显示实时进度）。 */
    const emit = step => {
      steps.push(step)
      try {
        onStep?.(step)
      } catch {
        // 订阅者自己的异常不能打断写作
      }
    }
    const aborted = () => Boolean(exec?.signal?.aborted)
    let done = 0
    let blocked = null
    let paused = null
    let complete = false
    let rollingCovered = 0
    let lastFinalized = 0

    const finish = async () => {
      if (done > 0 && lastFinalized > rollingCovered && !aborted()) {
        // 这一批还没写完，但下一章要接着写：把近况摘要刷新到刚定稿的这一章。
        try {
          const after = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
          const size = Number(after.meta.batch?.size) || 5
          const rolling = await this.writeRolling(dir, { from: Math.max(1, lastFinalized - size + 1), to: lastFinalized, exec })
          if (rolling.updated) emit({ step: 'rolling', covered: rolling.covered })
        } catch (error) {
          emit({ step: 'rolling', error: messageOf(error) })
        }
      }
      const book = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
      this.remember(dir, book)
      const health = await this.health(dir).catch(() => healthReport(book))
      return {
        wrote: done,
        nextChapter: nextChapterNumber(book),
        finalizedTotal: finalizedCount(book),
        totalChapters: targetChapters(book.meta),
        blocked,
        paused,
        complete,
        steps,
        health: { ok: health.ok, blocking: health.blocking, findings: health.findings.slice(0, 8) },
      }
    }

    // 定稿后维护没做完的章先补（facts / 滚动摘要 / story-so-far / 完本标记）。
    // 补不上不拦路：进度留在 ledger/maintenance.json，health 会报，下一次还会再试。
    this.runPhase(exec, 'maintenance', 'start')
    try {
      await this.resumeMaintenance(dir, { exec, onStep: emit })
    } catch (error) {
      if (aborted()) throw error
      emit({ step: 'maintenance', error: messageOf(error) })
    }
    this.runPhase(exec, 'maintenance', 'done')

    // 开写之前：故事核、总纲、章位表、世界设定缺什么补什么；走到关口就停。
    this.runPhase(exec, 'foundation', 'start')
    let legacyNoArc = false
    try {
      const foundation = await this.ensureFoundation(dir, { exec, onStep: emit })
      if (!foundation.ready) {
        paused = foundation.wait
        return await finish()
      }
      if (foundation?.repaired) emit({ step: 'foundation-repair', repaired: foundation.repaired, arc: foundation.arc ?? null })
      if (foundation?.legacy) legacyNoArc = true
    } catch (error) {
      if (aborted()) throw error
      blocked =
        error?.code === 'BUDGET_EXCEEDED'
          ? { phase: 'budget', message: messageOf(error) }
          : { phase: 'foundation', message: messageOf(error) }
      return await finish()
    } finally {
      this.runPhase(exec, 'foundation', 'done')
    }

    for (let i = 0; i < limit; i += 1) {
      exec?.signal?.throwIfAborted?.()
      const budget = await this.budgetState(dir)
      if (budget.exceeded) {
        blocked = { phase: 'budget', message: `这本书的模型调用已经用了 ${budget.used} 次，达到你设的上限 ${budget.max} 次。到设置里调高上限后再继续。` }
        break
      }
      let book = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
      const meta = book.meta
      const total = targetChapters(meta)
      const n = nextChapterNumber(book)
      if (n > total) {
        // 目标章数已经写完：不再往后规划。要续写就调大目标字数或目标章数。
        complete = true
        if (meta.stage !== 'done') {
          const fresh = await readBookMeta(dir)
          fresh.stage = 'done'
          await writeBookMeta(dir, fresh)
          emit({ step: 'done', chapters: total })
        }
        break
      }
      // 0.43：没有卷弧（章位表缺失/无有效段）时不再静默无弧开写；ensureFoundation 对缺弧旧书已尝试只补蓝图。
      if (!legacyNoArc && !(book.arc?.segments?.length > 0)) {
        blocked = {
          phase: 'arc',
          chapter: n,
          message: '还没有可用的章位表（卷弧缺失）：先在蓝图/章位表里补出段落，再继续自动连载；不会在没有章位表的情况下开写。',
        }
        break
      }
      const batchSize = Number(meta.batch?.size) || 5
      const planned = () => book.chapters.some(chapter => chapter.n === n && chapter.outline) || book.batches.some(batch => batch.chapters.some(chapter => chapter.n === n))
      const existingBatchForN = book.batches.find(batch => batch.chapters.some(chapter => chapter.n === n))
      const horizonNeed = planned()
        ? Math.min(total, Math.max(n, ...(existingBatchForN?.chapters ?? []).map(chapter => Number(chapter.n) || 0)))
        : Math.min(total, n + batchSize - 1)
      if (book.arc?.segments?.length > 0) {
        const coverage = Math.max(0, ...book.arc.segments.map(segment => Number(segment.to) || 0))
        if (coverage < horizonNeed) {
          try {
            const horizon = await this.ensureArcHorizon(dir, { to: horizonNeed, exec })
            if (horizon?.extended) emit({ step: 'arc-window', from: horizon.from, to: horizon.to, coverage: horizon.coverage, fallback: Boolean(horizon.fallback) })
            book = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
          } catch (error) {
            if (aborted()) throw error
            blocked =
              error?.code === 'BUDGET_EXCEEDED'
                ? { phase: 'budget', chapter: n, message: messageOf(error) }
                : { phase: 'arc', chapter: n, message: `滚动卷弧展开失败：${messageOf(error)}` }
            break
          }
        }
      }

      if (!planned()) {
        const from = n
        const to = Math.min(n + batchSize - 1, total)
        try {
          const plan = await this.planChapters(dir, { from, to, instruction, exec })
          emit({ step: 'plan', batch: plan.batch, chapters: plan.chapters.map(chapter => chapter.n), newCards: plan.newCards.length })
        } catch (error) {
          if (aborted()) throw error
          blocked =
            error?.code === 'BUDGET_EXCEEDED'
              ? { phase: 'budget', chapter: n, message: messageOf(error) }
              : { phase: 'plan', chapter: n, message: messageOf(error) }
          break
        }
        book = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
      }

      // 章纲关口：只在这一批还没动笔时问。写到一半才切成审核式的批次不回头问。
      const batch = book.batches.find(item => item.chapters.some(chapter => chapter.n === n))
      const untouched =
        Boolean(batch) &&
        batch.chapters.every(entry => {
          const state = book.chapters.find(chapter => chapter.n === entry.n)
          return !state || (state.versions.length === 0 && !state.hasMain)
        })
      if (batch && untouched) {
        const first = batch.chapters[0].n
        const last = batch.chapters[batch.chapters.length - 1].n
        const describe = async () => {
          const fresh = (await readBatches(dir)).find(item => item.id === batch.id) ?? batch
          return {
            title: `第 ${first}–${last} 章的章纲`,
            summary: fresh.chapters.map(chapter => `第${chapter.n}章「${chapter.title || '无标题'}」`).join('、'),
            files: [`outline/chapters/${batch.id}.md`, ...fresh.chapters.map(chapter => `chapters/${chapterDir(chapter.n)}/outline.md`)],
          }
        }
        let gate
        try {
          gate = await this.gateOrRedo(dir, {
            gate: 'batch',
            key: batch.id,
            describe,
            redo: async note => {
              const plan = await this.planChapters(dir, { from: first, to: last, instruction: `作者打回了上一版章纲。修改意见：${note}`, exec })
              emit({ step: 'plan', batch: plan.batch, chapters: plan.chapters.map(chapter => chapter.n), newCards: plan.newCards.length, redo: true })
            },
          })
        } catch (error) {
          if (aborted()) throw error
          blocked =
            error?.code === 'BUDGET_EXCEEDED'
              ? { phase: 'budget', chapter: n, message: messageOf(error) }
              : { phase: 'plan', chapter: n, message: messageOf(error) }
          break
        }
        if (gate.wait) {
          paused = gate.wait
          break
        }
        book = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
      }

      // 正文
      const drafted = Boolean(book.chapters.find(chapter => chapter.n === n && chapter.versions.length > 0))
      if (drafted) {
        // 已有草稿就先审/定稿，不要每调一次 autopilot 就重写一版（否则永远收敛不了）。
        emit({ step: 'reuse', chapter: n })
      } else if (gateMode(meta, 'draft') === 'manual') {
        paused = { gate: 'draft', chapter: n, title: `第 ${n} 章由你来写`, message: '在这一章的页面里写好并保存，再点「下一步」，墨阁会接着审校。' }
        break
      } else {
        try {
          const write = await this.writeChapter(dir, n, { instruction, exec })
          emit({
            step: 'write',
            chapter: n,
            words: write.words,
            version: write.version,
            scan: write.scan.level,
            ...(write.expanded ? { expanded: true } : {}),
            ...(write.expand ? { expand: write.expand } : {}),
          })
        } catch (error) {
          if (aborted()) throw error
          blocked =
            error?.code === 'BUDGET_EXCEEDED'
              ? { phase: 'budget', chapter: n, message: messageOf(error) }
              : { phase: 'write', chapter: n, message: messageOf(error) }
          break
        }
      }

      // 审校：这一版还没被审过才审（指纹对得上的旧报告直接复用，省一次调用）。
      if (!skipReview) {
        const probe = await this.finalizeChapter(dir, n, { exec, dryRun: true })
        if (!probe.ok && probe.needsReview) {
          let review = null
          let failure = null
          let failureCode = ''
          for (let attempt = 0; attempt < 2 && !review; attempt += 1) {
            try {
              review = await this.reviewChapter(dir, n, { exec, instruction })
            } catch (error) {
              if (aborted()) throw error
              failure = messageOf(error)
              failureCode = error?.code ?? ''
              if (failureCode === 'BUDGET_EXCEEDED') break
            }
          }
          if (review) {
            emit({ step: 'review', chapter: n, overall: review.overall })
          } else {
            emit({ step: 'review', chapter: n, error: failure })
            if (!force) {
              // 审校没做成不等于通过：这一章留在草稿，等下次重试。
              blocked =
                failureCode === 'BUDGET_EXCEEDED'
                  ? { phase: 'budget', chapter: n, message: failure }
                  : { phase: 'review', chapter: n, message: `审校没有完成（${failure}）。这一章先停在草稿，没有定稿；稍后再点一次就会重新审校。` }
              break
            }
          }
        }
      }

      // 过门禁：不过就按清单返修，最多 maxReviseAttempts 轮；之后过审核关口（被打回就按意见再改）。
      const maxRevise = Number(meta.tuning?.max_revise_attempts ?? this.config.maxReviseAttempts ?? 2)
      const autoRevise = meta.tuning?.auto_revise !== undefined ? meta.tuning.auto_revise !== false : this.config.autoRevise !== false
      let reviseRound = 0
      let waiting = null
      let ready = false
      let failedReasons = []
      /** 这一章每次审校失败的「维度集合」：连着两轮一模一样，说明返修没命中问题，停下来别烧钱了。 */
      let lastSignature = ''
      let stalled = false
      let consistencyRetryUsed = false
      let forceConsistencyFocus = false
      for (let cycle = 0; cycle < 3 && !ready && !waiting; cycle += 1) {
        let check = await this.finalizeChapter(dir, n, { exec, force, skipReview, dryRun: true })
        // 先记下这一轮的「失败维度」：下一轮返修如果维度丝毫没变，说明返修没命中问题。
        if (!lastSignature) {
          const initialDetail = await this.readReviewDetails(dir, n).catch(() => null)
          lastSignature = failureSignature(check.reasons, initialDetail)
        }
        // 默认最多 maxRevise 轮；同一条「设定一致」连续复现时允许额外一轮只修阻塞项的定向返修。
        while (!check.ok && !force && autoRevise && (reviseRound < maxRevise || forceConsistencyFocus) && !check.needsReview) {
          reviseRound += 1
          emit({ step: 'revise', chapter: n, attempt: reviseRound, reasons: check.reasons })
          this.runPhase(exec, 'revise', 'start', { chapter: n, attempt: reviseRound })
          try {
            const hard = check.reasons.filter(reason => reason.startsWith('行文红线'))
            // 「写太长」是返修最常见的失败：这种不是改不动，而是它顺手又写了一章——
            // 明确要求保住篇幅再试一次，比直接判「返修改不动它」公道。
            let revised = await this.reviseChapter(dir, n, {
              exec,
              autoFinalize: false,
              extraInstruction: (() => {
                const lines = []
                if (hard.length > 0) lines.push(`必须修掉这些硬性问题：${hard.join('；')}`)
                // 门禁自己给的理由（「接缝：…」「章纲…」）也要交给它，不然它无从下手
                const gated = (check.reasons ?? []).filter(reason => reason.startsWith('接缝：'))
                if (gated.length > 0) lines.push(`定稿门要求：${gated.join('；')}`)
                if (forceConsistencyFocus) {
                  lines.push('上一轮返修后审校仍然卡在同一条「设定一致」。这一轮只做最小改动修掉阻塞项，不要扩写、不要新增场景或解释句：先把物品此刻在谁手里/哪里、角色是否已经看见或取出核对清楚；若某物还在袖中、怀里或未交出，先把取出/交接动作写到第一次使用或比对之前，或把使用/比对挪到取出之后。不得用比喻或含糊说法掩盖顺序错误。')
                  forceConsistencyFocus = false
                }
                return lines.length > 0 ? lines.join('\n') : undefined
              })(),
            })
            if (!revised.ok && revised.oversized) {
              // 说清具体上限，比一句「保持篇幅」有用得多
              const ceilingText = Number(revised.ceiling) > 0 ? `，压到 ${revised.ceiling} 字以内` : ''
              const tooLong = `严格保持篇幅：改写后的字数必须落在原稿的 90%–110% 之间${ceilingText}。不许扩写、不许新增场景，只改被指出的问题。`
              emit({ step: 'revise', chapter: n, attempt: reviseRound, ok: false, error: revised.reason, retrying: true })
              revised = await this.reviseChapter(dir, n, { exec, autoFinalize: false, extraInstruction: tooLong })
            }
            if (!revised.ok) {
              emit({ step: 'revise', chapter: n, attempt: reviseRound, ok: false, error: revised.reason })
              break
            }
            check = await this.finalizeChapter(dir, n, { exec, skipReview, dryRun: true })
            emit({ step: 'revise', chapter: n, attempt: reviseRound, ok: check.ok, review: revised.review, version: revised.version, sizing: revised.sizing })
            const detail = await this.readReviewDetails(dir, n).catch(() => null)
            const signature = failureSignature(check.reasons, detail)
            if (!check.ok && signature.length > 0 && signature === lastSignature) {
              const dimensionOnly = failureSignature(check.reasons)
              const blocks = Array.isArray(detail?.issues) ? detail.issues.filter(item => item.severity === 'block') : []
              const consistencyOnly = dimensionOnly === '审校未通过项：设定一致' && blocks.length > 0 && blocks.every(item => item.category === 'consistency')
              if (consistencyOnly && !consistencyRetryUsed && reviseRound <= maxRevise) {
                consistencyRetryUsed = true
                forceConsistencyFocus = true
                emit({ step: 'revise', chapter: n, attempt: reviseRound, ok: false, error: '同一设定问题复现：追加一次只修阻塞项的定向返修', retrying: true })
                continue
              }
              stalled = true
              emit({ step: 'revise', chapter: n, attempt: reviseRound, ok: false, error: '审校意见没有变化，返修没有命中问题' })
              break
            }
            lastSignature = signature
          } catch (error) {
            if (aborted()) throw error
            emit({ step: 'revise', chapter: n, attempt: reviseRound, ok: false, error: messageOf(error) })
            break
          } finally {
            this.runPhase(exec, 'revise', 'done', { chapter: n, attempt: reviseRound })
          }
        }
        if (!check.ok) {
          failedReasons = check.reasons
          const detail = await this.readReviewDetails(dir, n).catch(() => null)
          const signature = failureSignature(check.reasons, detail)
          if (signature.length > 0 && signature === lastSignature) stalled = true
          lastSignature = signature
          break
        }
        const identity = await this.finalizeIdentity(dir, n)
        await supersedePending(dir, {
          gate: 'finalize',
          predicate: item => Number(item.chapter) === Number(n) && item.key !== identity.key,
          note: '这一章的稿子或章纲已更新，旧定稿确认作废',
        })
        const gate = await checkGate(dir, {
          mode: gateMode(meta, 'finalize'),
          gate: 'finalize',
          key: identity.key,
          describe: async () => ({
            ...(await this.describeFinalize(dir, n)),
            payload: { version: identity.version, textHash: identity.textHash, outlineHash: identity.outlineHash },
          }),
        })
        if (gate.state === 'pass') {
          ready = true
        } else if (gate.state === 'wait') {
          waiting = { gate: 'finalize', key: identity.key, id: gate.item.id, title: gate.item.title, message: gate.item.summary, chapter: n }
        } else {
          // 作者打回：按他的意见在原稿上改，改完重新过门禁、重新问。
          emit({ step: 'revise', chapter: n, note: gate.note, byAuthor: true })
          try {
            const revised = await this.reviseChapter(dir, n, { exec, autoFinalize: false, extraInstruction: `作者的修改意见（优先满足）：${gate.note}` })
            emit({ step: 'revise', chapter: n, ok: revised.ok, review: revised.review, version: revised.version, sizing: revised.sizing, byAuthor: true, error: revised.ok ? undefined : revised.reason })
          } catch (error) {
            if (aborted()) throw error
            failedReasons = [`按你的意见返修时出错：${messageOf(error)}`]
            break
          }
        }
      }
      if (waiting) {
        paused = waiting
        break
      }
      if (!ready) {
        const reasons = failedReasons.length > 0 ? failedReasons : ['返修后仍未通过门禁']
        // 记到书里：界面据此把「下一步」换成三个出口，作者处理掉之后自动消失
        await writeStall(dir, {
          chapter: n,
          reasons,
          stalled,
          attempts: reviseRound,
          at: Date.now(),
        }).catch(() => {})
        blocked = {
          phase: 'finalize',
          chapter: n,
          reasons,
          stalled,
          message: stalled
            ? `第 ${n} 章的审校意见反复是同一批（${summarizeReasons(reasons)}），返修改不动它。多半是审校太严，或者这一章本身没什么可改的。`
            : undefined,
        }
        emit({ step: 'finalize', chapter: n, ok: false, reasons, stalled })
        break
      }

      if (holdFinalize) {
        this.runPhase(exec, 'finalize', 'start', { chapter: n })
        blocked = {
          phase: 'finalize',
          chapter: n,
          reasons: ['按这次的要求停在定稿前'],
          message: `按这次的要求停在定稿前：第 ${n} 章已经写好并通过审校，但没有写入正文。下次不设「先别定稿」就会定稿。`,
        }
        emit({ step: 'finalize', chapter: n, ok: false, held: true, reasons: blocked.reasons })
        this.runPhase(exec, 'finalize', 'done', { chapter: n, ok: false, held: true })
        break
      }
      this.runPhase(exec, 'finalize', 'start', { chapter: n })
      const finalized = await this.finalizeChapter(dir, n, { exec, force, skipReview })
      if (!finalized.ok) {
        blocked = { phase: 'finalize', chapter: n, reasons: finalized.reasons }
        emit({ step: 'finalize', chapter: n, ok: false, reasons: finalized.reasons })
        this.runPhase(exec, 'finalize', 'done', { chapter: n, ok: false })
        break
      }
      emit({ step: 'finalize', chapter: n, ok: true, words: finalized.words, revised: reviseRound > 0 })
      this.runPhase(exec, 'finalize', 'done', { chapter: n, ok: true, words: finalized.words })
      done += 1
      lastFinalized = n
      this.runPhase(exec, 'facts', 'start', { chapter: n })
      const after = await this.afterFinalize(dir, n, { exec, onStep: emit })
      this.runPhase(exec, 'facts', 'done', { chapter: n, rolling: after.rolling || null, done: Boolean(after.done) })
      if (after.rolling) rollingCovered = after.rolling
      if (after.done) {
        complete = true
        break
      }
    }

    return await finish()
  }

  /* ------------------------------------------------------------ 体检 */

  /** 全书体检（不调用模型）：章纲、账本、疲软、文风，外加用变更日志与地图查设定连续性。 */
  /** 全书体检。传入已解析的 book 时复用（/state 刚读过整本书，不再全量重读第二遍）。 */
  async health(dir, { book: preloaded } = {}) {
    // 面板 /state 传入的是 includeBibleBody:false 的书；正史空壳审计必须能看到伏笔卡正文，
    // 否则“英文 slug 名 + 描述在 body 里”的正常伏笔会被误判为空壳。复用其余书数据，只补读卡片。
    const book = preloaded
      ? { ...preloaded, bible: await readBible(dir, { includeBody: false, includeBodyFolders: ['foreshadowings'] }) }
      : await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
    const [facts, map, upstream, maintenance, minds] = await Promise.all([
      readFacts(dir),
      readMap(dir),
      upstreamFingerprint(dir),
      pendingMaintenance(dir).catch(() => []),
      (typeof this.mindsEnabled === 'function' ? !this.mindsEnabled(book.meta) : this.config.characterMinds === false)
        ? Promise.resolve([])
        : collectMindHealth(dir, book.bible).catch(() => []),
    ])
    // 事实账本也记账依据的正文哈希：正文被改过而事实未重算 → 显式告警，不假装现行事实。
    const factGroups = new Map()
    for (const entry of facts) {
      if (!entry || entry.undone || entry.superseded || !entry.basisHash || !(Number(entry.chapter) > 0)) continue
      const chapter = Number(entry.chapter)
      if (!factGroups.has(chapter)) factGroups.set(chapter, [])
      factGroups.get(chapter).push(entry)
    }
    const factsStale = []
    for (const [chapter, list] of factGroups) {
      const main = await readTextOr(join(dir, 'chapters', chapterDir(chapter), 'main.md'), null)
      if (main === null) continue
      const current = textHash(main)
      if (list.some(entry => entry.basisHash !== current)) {
        factsStale.push({
          code: 'FACT_STALE',
          severity: 'warn',
          scope: `ch${pad(chapter)}`,
          message: `第 ${chapter} 章的事实回写依据正文已经改过（${list.length} 条变更未重算）`,
          hint: '旧事实没有被悄悄改写；可核对后重新定稿/回写本章，或到「记事」里逐条撤销不再成立的变更',
        })
      }
    }
    const canonFindings = auditCanon(book, { facts })
    const narrativeFindings = auditNarrativeIntegrity(book, { allEvidence: true })
    return healthReport(book, { continuity: { facts, map }, upstream: { upstream }, maintenance, minds, factsStale, canon: [...canonFindings, ...narrativeFindings] })
  }

  async state(dir) {
    const book = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
    this.remember(dir, book, { recent: false })
    return book
  }
}

// 立项与蓝图、世界设定与地图、长程记忆：各自成文件，以 mixin 的形式装到 Forge 上。
Object.assign(Forge.prototype, foundationMethods, worldMethods, memoryMethods)

/* ------------------------------------------------------------- helpers */

/** 把模型返回的对象里所有「像卡片的对象」摊平。 */
function collectCardObjects(value) {
  if (Array.isArray(value)) return value.filter(item => item && typeof item === 'object')
  if (!value || typeof value !== 'object') return []
  const out = []
  for (const [key, inner] of Object.entries(value)) {
    if (Array.isArray(inner)) {
      for (const item of inner) {
        if (!item || typeof item !== 'object') continue
        out.push(typeof item.id === 'string' || typeof item.kind === 'string' ? item : { ...item, kind: key })
      }
    } else if (inner && typeof inner === 'object' && typeof inner.id === 'string') {
      out.push(inner)
    }
  }
  return out
}

/** id 前缀优先，其次 kind 字段。 */
function folderFromCard(raw) {
  const id = String(raw.id ?? '')
  const prefixes = [
    ['char.', 'characters'],
    ['item.', 'items'],
    ['power.', 'power'],
    ['world.', 'worldview'],
    ['loc.', 'locations'],
    ['fs.', 'foreshadowings'],
    ['plot.', 'plotlines'],
    ['tl.', 'timeline'],
    ['rel.', 'relationships'],
    ['fac.', 'factions'],
  ]
  for (const [prefix, folder] of prefixes) {
    if (id.startsWith(prefix)) return folder
  }
  const kind = String(raw.kind ?? raw.type ?? '').toLowerCase()
  const byKind = {
    character: 'characters',
    person: 'characters',
    item: 'items',
    power: 'power',
    world: 'worldview',
    worldview: 'worldview',
    setting: 'worldview',
    location: 'locations',
    place: 'locations',
    foreshadowing: 'foreshadowings',
    plotline: 'plotlines',
    plot: 'plotlines',
    timeline: 'timeline',
    relationship: 'relationships',
    faction: 'factions',
  }
  return byKind[kind]
}

function stripFence(text) {  const value = String(text ?? '').trim()
  const fence = /^```[a-zA-Z]*\n([\s\S]*?)```$/u.exec(value)
  return fence ? fence[1].trim() : value
}

/** 正文规范化：去围栏、去自评段、保证有章标题行。 */
export function normalizeChapterText(raw, n, title) {
  let body = stripFence(raw)
  body = body
    .replace(/^\s*(?:以下是|这是|好的[，,]?)[^\n]*\n/u, '')
    .split(/\n##+\s*(?:自检|自查|本章自检|写作说明|附[:：])/u)[0]
    .split(/\n(?:【自检】|【自查】)/u)[0]
    .trim()
  if (!/^#\s/u.test(body)) {
    body = `# ${chapterLabel(n)}${title ? ` · ${title}` : ''}\n\n${body}`
  } else {
    body = body.replace(/^#\s+.*$/u, `# ${chapterLabel(n)}${title ? ` · ${title}` : ''}`)
  }
  return ensureTrailingNewline(body)
}

function ensureTrailingNewline(text) {
  const value = String(text ?? '').replace(/[ \t]+$/gmu, '').trim()
  return value.length === 0 ? '' : `${value}\n`
}

function renderCardBody(raw) {
  const sections = []
  const skip = new Set(['id', 'name', 'type', 'aliases', 'importance', 'status', 'kind', 'scope', 'plant_chapter', 'plan_resolve_chapter', 'span', 'max_gap_chapters', 'story_date', 'subject', 'object'])
  for (const [key, value] of Object.entries(raw)) {
    if (skip.has(key)) continue
    if (value === undefined || value === null || String(value).trim().length === 0) continue
    sections.push(`## ${key}\n\n${String(value).trim()}\n`)
  }
  if (!sections.some(section => section.startsWith('## 言行史'))) {
    sections.push('## 言行史\n\n（完稿后由工具逐章回写。）\n')
  }
  return `\n${sections.join('\n')}`
}

function normalizeReview(value) {
  const verdicts = {}
  for (const key of ['consistency', 'seam', 'prose', 'pace', 'continuity']) {
    const raw = value?.verdicts?.[key]
    verdicts[key] = ['pass', 'warn', 'fail'].includes(String(raw).toLowerCase()) ? String(raw).toLowerCase() : 'warn'
  }
  const issues = Array.isArray(value?.issues)
    ? value.issues
        .filter(item => item && typeof item === 'object')
        .map(item => ({
          severity: ['block', 'warn', 'nit'].includes(String(item.severity)) ? item.severity : 'warn',
          where: String(item.where ?? '').slice(0, 60),
          problem: String(item.problem ?? '').slice(0, 200),
          fix: String(item.fix ?? '').slice(0, 200),
          ...(item.category ? { category: String(item.category).slice(0, 24) } : {}),
          ...(item.evidence ? { evidence: String(item.evidence).slice(0, 240) } : {}),
        }))
    : []
  const hasFail = Object.values(verdicts).includes('fail')
  const hasBlockIssue = issues.some(item => item.severity === 'block')
  const overallRaw = String(value?.overall ?? '').toLowerCase()
  let overall = ['pass', 'warn', 'blocked'].includes(overallRaw)
    ? overallRaw
    : hasFail || hasBlockIssue
      ? 'blocked'
      : Object.values(verdicts).includes('warn') || issues.length > 0
        ? 'warn'
        : 'pass'
  // blocked 只在真有 fail/block 项时成立：避免审校「感觉不好」就卡住整条流水线。
  if (overall === 'blocked' && !hasFail && !hasBlockIssue) overall = 'warn'
  if (overall !== 'blocked' && (hasFail || hasBlockIssue)) overall = 'blocked'
  return {
    overall,
    verdicts,
    issues,
    highlights: Array.isArray(value?.highlights) ? value.highlights.map(item => String(item).slice(0, 200)).slice(0, 3) : [],
  }
}

/**
 * 0.42：确定性叙事不变量并入审校报告。
 * block（人物身份分裂/真品唯一性冲突）即使模型漏报也必须拦住定稿；warn（证据链落点不足）
 * 只是提醒并把 pass 降为 warn，不制造新的 fail 维度。
 */
function applyNarrativeFindings(report, findings, n) {
  if (!report || !Array.isArray(report.issues)) return
  for (const finding of Array.isArray(findings) ? findings : []) {
    if (!finding || finding.severity !== 'block') continue
    const problem = String(finding.message ?? '')
    if (!problem) continue
    if (report.issues.some(issue => String(issue.problem ?? '') === problem)) continue
    report.issues.push({
      severity: 'block',
      category: 'consistency',
      where: String(finding.scope ?? `ch${pad(n)}`).slice(0, 60),
      evidence: String(finding.message ?? '').slice(0, 240),
      problem: problem.slice(0, 200),
      fix: String(finding.hint ?? '按机检提示修正后重审').slice(0, 200),
      code: finding.code ?? 'NARRATIVE_INVARIANT',
    })
    report.overall = 'blocked'
    report.verdicts = { ...(report.verdicts ?? {}), consistency: 'fail' }
  }
  for (const finding of Array.isArray(findings) ? findings : []) {
    if (!finding || finding.severity !== 'warn') continue
    const problem = String(finding.message ?? '')
    if (!problem) continue
    if (report.issues.some(issue => String(issue.problem ?? '') === problem)) continue
    report.issues.push({
      severity: 'warn',
      category: finding.code === 'EVIDENCE_TEXT_MISSING' ? 'logic' : 'continuity',
      where: String(finding.scope ?? `ch${pad(n)}`).slice(0, 60),
      evidence: String(finding.message ?? '').slice(0, 240),
      problem: problem.slice(0, 200),
      fix: String(finding.hint ?? '核对后修改').slice(0, 200),
      code: finding.code ?? 'NARRATIVE_WARNING',
    })
    if (report.overall === 'pass') report.overall = 'warn'
  }
}

function renderReviewBody(report, n) {
  const lines = [
    `# 审校报告 · 第${n}章`,
    '',
    `- 结论：**${report.overall}**`,
    `- 维度：${Object.entries(report.verdicts).map(([key, value]) => `${key}=${value}`).join(' · ')}`,
    '',
  ]
  if (report.issues.length > 0) {
    lines.push('## 问题清单', '')
    for (const issue of report.issues) {
      lines.push(`- **${issue.severity}** ${issue.where ? `「${issue.where}」` : ''}${issue.problem}`)
      if (issue.category || issue.evidence) lines.push(`  - 依据：${[issue.category, issue.evidence].filter(Boolean).join(' · ')}`)
      if (issue.fix) lines.push(`  - 改法：${issue.fix}`)
    }
    lines.push('')
  }
  if (report.highlights.length > 0) {
    lines.push('## 亮点', '')
    for (const item of report.highlights) lines.push(`- ${item}`)
    lines.push('')
  }
  return lines.join('\n')
}

async function nextVersionNumber(folder) {
  const { listDir } = await import('./util.js')
  let max = 0
  for (const entry of await listDir(folder)) {
    const match = /^v(\d+)/u.exec(entry.name)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return max + 1
}

/**
 * 在章 meta.toml 顶部（第一个 [table] 之前）记下本章目标字数。
 * 不改动已有的 status/versions/current 段落，只增改 word_target 一行。
 */
const WORD_TARGETS_FILE = join('ledger', 'word-targets.json')

async function readWordTargetLedger(dir) {
  const raw = await readTextOr(join(dir, WORD_TARGETS_FILE), null)
  if (!raw) return { version: 1, chapters: {} }
  try {
    const parsed = JSON.parse(raw)
    return {
      version: 1,
      chapters: parsed && typeof parsed.chapters === 'object' && !Array.isArray(parsed.chapters) ? parsed.chapters : {},
    }
  } catch {
    return { version: 1, chapters: {} }
  }
}

async function rememberVersionWordTarget(dir, n, version, target) {
  const value = Math.round(Number(target) || 0)
  const key = String(version ?? '').trim()
  if (!(value > 0) || !key) return
  const ledger = await readWordTargetLedger(dir)
  const chapter = ledger.chapters[String(n)] && typeof ledger.chapters[String(n)] === 'object' ? ledger.chapters[String(n)] : {}
  chapter[key] = value
  ledger.chapters[String(n)] = chapter
  await writeTextAtomic(join(dir, WORD_TARGETS_FILE), `${JSON.stringify(ledger, null, 2)}\n`)
}

/** 取指定候选版本的目标字数：显式版本账本 → 当前章目标 → 书级目标。旧书缺账本时回退老口径。 */
async function wordTargetForVersion(dir, n, version, currentTarget = 0, bookTarget = 0) {
  const key = String(version ?? '').trim()
  if (key) {
    const ledger = await readWordTargetLedger(dir).catch(() => ({ chapters: {} }))
    const value = Number(ledger.chapters[String(n)]?.[key])
    if (value > 0) return value
  }
  const current = Number(currentTarget)
  if (current > 0) return current
  return Number(bookTarget) || 0
}

async function rememberWordTarget(dir, n, target, { version = '' } = {}) {
  const value = Math.round(Number(target) || 0)
  if (!(value > 0)) return
  if (version) await rememberVersionWordTarget(dir, n, version, value)
  const path = join(dir, 'chapters', chapterDir(n), 'meta.toml')
  const existing = await readTextOr(path, '')
  const lines = String(existing).split(/\r?\n/u).filter(line => !/^\s*word_target\s*=/u.test(line))
  const assignment = `word_target = ${value}`
  if (lines.every(line => line.trim().length === 0)) {
    await writeTextAtomic(path, `# 章节版本集元信息（由 novel-forge 生成）\n${assignment}\n`)
    return
  }
  let at = lines.findIndex(line => /^\s*\[/u.test(line))
  if (at < 0) at = lines.length
  while (at > 0 && lines[at - 1] === '') at -= 1
  lines.splice(at, 0, assignment)
  await writeTextAtomic(path, `${lines.join('\n').replace(/\n*$/u, '')}\n`)
}

function inferBatchIndex(from, size) {
  const batchSize = Math.max(1, Number(size) || 5)
  return Math.max(1, Math.ceil(from / batchSize))
}

function parsePlanArrayFromValue(value, from, to) {
  // 优先用 prompts 里的严格版（缺章即失败）；JSON 已经是对象时直接转换。
  if (Array.isArray(value)) {
    const mapped = value
      .map(raw => ({
        n: Number(raw?.n),
        title: String(raw?.title ?? '').slice(0, 24),
        summary: String(raw?.summary ?? '').slice(0, 400),
        goal: String(raw?.goal ?? '').slice(0, 160),
        opposition: String(raw?.opposition ?? '').slice(0, 160),
        turn: String(raw?.turn ?? '').slice(0, 160),
        cost: String(raw?.cost ?? '').slice(0, 160),
        seam_open: String(raw?.seam_open ?? '').slice(0, 160),
        seam_close: String(raw?.seam_close ?? '').slice(0, 160),
        uses: toList(raw?.uses),
        plants: toList(raw?.plants),
        resolves: toList(raw?.resolves),
        beats: toList(raw?.beats).slice(0, 6),
        scene_types: normalizeSceneTypes(raw?.scene_types),
        evidence_chain: normalizeEvidenceChain(raw?.evidence_chain),
      }))
      .filter(item => Number.isFinite(item.n))
    const byNumber = new Map(mapped.map(item => [item.n, item]))
    const out = []
    for (let n = from; n <= to; n += 1) {
      const item = byNumber.get(n)
      if (!item) return null
      out.push(item)
    }
    return out
  }
  return parsePlanArray(JSON.stringify(value), from, to)
}

function toList(value) {
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean)
  if (typeof value === 'string' && value.trim().length > 0 && value !== '—') {
    return value.split(/[,，、]+/u).map(item => item.trim()).filter(Boolean)
  }
  return []
}

function escapeToml(value) {
  return String(value ?? '').replace(/\\/gu, '\\\\').replace(/"/gu, '\\"').replace(/\n/gu, ' ')
}

function messageOf(error) {
  return humanizeError(error)
}

/** 取一章里要处理的那一版：指定了 version 就找它（vN / 文件名 / main），否则取候选稿。 */
function pickVersion(chapter, version) {
  if (version === undefined || version === null || String(version).length === 0) return candidateOf(chapter)
  const wanted = String(version)
  if (wanted === 'main') {
    return typeof chapter.mainText === 'string' ? { text: chapter.mainText, version: 'main', file: 'main.md', source: 'main' } : null
  }
  const found = chapter.versions.find(item => `v${item.version}` === wanted || item.file === wanted)
  if (!found || typeof found.text !== 'string') return null
  return { text: found.text, version: `v${found.version}`, file: found.file, source: 'version' }
}

/** 这一章章纲文件的内容版本：审校报告用它与「当时那一版章纲」绑定。 */
async function outlineVersion(dir, n) {
  const { fileVersion } = await import('./util.js')
  return await fileVersion(join(dir, 'chapters', chapterDir(n), 'outline.md'))
}

/**
 * 审校失败的「问题签名」：维度名 + 当前 block 问题的指纹。
 * 0.45：只比维度会把“修掉了旧一致性错误、却引入了新一致性错误”误判成原地打转；
 * 把 block issue 的 category/problem 纳入后，新问题算进展，同一问题复现才停。
 */
function failureSignature(reasons, report = null) {
  const base = (reasons ?? [])
    .filter(reason => reason.startsWith('审校未通过项') || reason.startsWith('接缝：') || reason.startsWith('行文红线'))
    .map(reason => reason.replace(/^接缝：/u, '接缝#'))
    .join('|')
  const blocks = (Array.isArray(report?.issues) ? report.issues : [])
    .filter(item => item?.severity === 'block')
    .map(item => `${item.category ?? 'other'}:${String(item.problem ?? '').replace(/\s+/gu, '').slice(0, 90)}`)
    .sort()
  return [...(base ? [base] : []), ...(blocks.length > 0 ? [`blocks[${blocks.join('|')}]`] : [])].join('|')
}

function summarizeReasons(reasons) {
  const items = (reasons ?? []).map(reason => reason.replace(/^审校未通过项：/u, '')).filter(Boolean)
  return items.length > 0 ? items.join('、') : '门禁未通过'
}

function summarizeScan(scan) {
  return { level: scan.level, issues: scan.issues, stats: scan.stats }
}

/** 文本末尾不超过 max 字的部分，从一个小节开头切起。 */
/**
 * 把滚动摘要尾部的「给下一批写手的提醒」单独提为最高优先级交接块。
 * 摘要很长时普通块会截断；交接块永远保留最近部分，避免规划器像 0.40 那样丢掉约束。
 */
function buildHandoffNote(book) {
  const body = String(book?.rolling?.body ?? '').trim()
  if (!body) return ''
  const covered = Number(book?.rolling?.covered) || 0
  const idx = body.search(/(?:^|\n)\s*(?:#{1,4}\s*|\*\*)?\s*(?:给下一批|下一批写手|交接)/u)
  const tail = idx >= 0 ? body.slice(idx).trim() : body.slice(-1200).trim()
  return `${covered > 0 ? `覆盖到第 ${covered} 章。` : ''}${tail}`
}

function tailText(text, max) {
  const value = String(text ?? '').trim()
  if (value.length <= max) return value
  const tail = value.slice(-max)
  const cut = tail.indexOf('\n## ')
  return cut >= 0 ? tail.slice(cut + 1) : tail
}

/**
 * 告诉规划器「这一批在全书的哪里」：进度、所在段落必须发生的事、要回收的伏笔、是不是该收尾了。
 * 没有章位表的旧书只给进度，以及到了最后几章时的收尾提醒。
 */
function positionNote(book, from, to) {
  const total = targetChapters(book.meta)
  const done = finalizedCount(book)
  const lines = [`全书共 ${total} 章。这一批是第 ${from}–${to} 章；已定稿 ${done} 章（${total > 0 ? Math.round((done / total) * 100) : 0}%）。`]
  const open = book.bible.filter(card => card.kind === 'foreshadowing' && !isForeshadowResolved(card.data.status) && !isStubForeshadow(card))
  const describe = card => `${card.id}（${card.data.name ?? ''}${card.data.plan_resolve_chapter ? `，计划第 ${card.data.plan_resolve_chapter} 章收` : ''}）`

  const allSegments = book.arc?.segments ?? []
  const rawCovered = Math.max(0, ...allSegments.map(segment => Number(segment.to) || 0))
  const segmentsView = boundedArcSegments(allSegments, total)
  const boundedArc = segmentsView.length > 0 ? { ...book.arc, segments: segmentsView } : null
  const start = arcPosition(boundedArc, from)
  const end = arcPosition(boundedArc, to)
  const arcCovered = Math.max(0, ...segmentsView.map(segment => Number(segment.to) || 0))
  if (allSegments.length > 0 && rawCovered < total) {
    lines.push(`当前卷弧窗口已展开到第 ${rawCovered} 章（全书共 ${total} 章）；后续窗口会随实际剧情滚动展开，不要提前写全书大结局。`)
  }
  if (start && end) {
    const segments = segmentsView.filter(segment => segment.to >= from && segment.from <= to)
    for (const segment of segments) {
      lines.push(`第 ${segment.index} 段「${segment.name}」（第 ${segment.from}–${segment.to} 章）`)
      if (segment.state) lines.push(`  这一段结束时：${segment.state}`)
      if (segment.must.length > 0) lines.push(`  必须发生：${segment.must.join('；')}`)
      if (segment.resolves.length > 0) lines.push(`  要回收：${segment.resolves.join('、')}`)
    }
    if (end.next) lines.push(`之后是「${end.next.name}」（第 ${end.next.from} 章起）：那一段的事不要提前写。`)
  }

  const finalStretch = end ? end.isLast && arcCovered >= total : to >= total
  if (finalStretch) {
    lines.push('这一批已经进入全书最后一段：只收不放。不许新埋伏笔（plants 留空），不许开新的情节线。')
    if (open.length > 0) lines.push(`还没回收的伏笔必须在这一段里全部回收，写进对应章的 resolves：${open.map(describe).join('、')}`)
    if (to >= total) lines.push(`第 ${total} 章是全书最后一章：它的 seam_close 写全书的终局画面，不留「未完待续」。`)
  } else {
    const overdue = open.filter(card => {
      const plan = Number(card.data.plan_resolve_chapter)
      return plan > 0 && plan < from
    })
    if (overdue.length > 0) lines.push(`已经超期未回收的伏笔（本批必须安排回收，或在本批章纲里写明延期理由）：${overdue.map(describe).join('、')}`)
    const due = open.filter(card => {
      const plan = Number(card.data.plan_resolve_chapter)
      return plan >= from && plan <= to
    })
    if (due.length > 0) lines.push(`这一批到期该回收的伏笔：${due.map(describe).join('、')}`)
  }
  return lines.join('\n')
}

export { scanSummary }
