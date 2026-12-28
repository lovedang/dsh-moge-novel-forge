/**
 * 墨阁 · 小说工坊 —— 从点子到蓝图。
 *
 * 这一层补上流水线最前面缺的那一段：
 *
 *   点子 seed.md → 提问 interview.json → 三个方向 pitches.json → 故事核 idea.md
 *        → 总纲 master.md → 章位表 arc.md → 世界设定 bible/ + 地图
 *
 * ensureFoundation() 是唯一入口：缺哪步做哪步，已有的不重做（幂等），
 * 每一步先落盘再往下走，所以中途失败或被取消，重跑会从断点继续。
 * 走到「review」关口就登记待确认并停下，由作者在面板或对话里处理。
 *
 * 以 mixin 形式装到 Forge 上（见 pipeline.js 末尾的 installFoundation）。
 */
import { cp, mkdir, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  approvalPreset,
  collectBook,
  gateMode,
  ideaReady,
  parseArc,
  readBookMeta,
  readSeed,
  renderArc,
  targetChapters,
  readStyleProfile,
  writeBookMeta,
  writeStyleProfile,
  writeSeed,
  textHash,
  APPROVAL_GATES,
  APPROVAL_PRESETS,
} from './book.js'
import { checkGate, clearGate, getPending, resolvePending } from './pending.js'
import { arcSystem, arcUser, arcWindowSystem, arcWindowUser, coreSystem, coreUser, interviewSystem, interviewUser, pitchSystem, pitchUser, styleSystem, styleUser } from './prompts-foundation.js'
import { blueprintParts, readIdeation } from './stage.js'
import { chapterDir, exists, formatDate, parseFrontmatter, readTextOr, stringifyFrontmatter, writeTextAtomic } from './util.js'
import { scaleProfile } from './scale.js'
import { buildCanonState, renderCanonBlock } from './canon.js'
import { readFacts } from './world.js'

async function fileTreeHash(root, relative) {
  const pieces = []
  async function walk(rel) {
    const entries = await readdir(join(root, rel), { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const child = join(rel, entry.name)
      if (entry.isDirectory()) await walk(child)
      else if (entry.isFile()) {
        const raw = await readFile(join(root, child)).catch(() => Buffer.alloc(0))
        pieces.push(`${child.replace(/\\/gu, '/')}:${textHash(raw.toString('utf8'))}`)
      }
    }
  }
  await walk(relative)
  return textHash(pieces.join('|'))
}

const CORE_FIELDS = ['logline', 'theme', 'protagonist', 'want', 'obstacle', 'stakes', 'ending_tone', 'hook', 'audience']

const CORE_LABELS = {
  logline: '一句话故事',
  theme: '主题',
  protagonist: '主角',
  want: '他想要什么',
  obstacle: '谁在挡他',
  stakes: '赌注',
  ending_tone: '结局基调',
  hook: '开场钩子',
  audience: '目标读者',
}

export const foundationMethods = {
  /* ------------------------------------------------------------ 点子 */

  /* ------------------------------------------------------ 作者文风档案 */

  /** 直接保存作者手写的写法说明（会原样进写手与审校的提示词）。 */
  async saveStyle(dir, text) {
    const body = await writeStyleProfile(dir, text)
    return { text: body, chars: body.length }
  },

  /**
   * 从作者贴的样文里提炼「怎么写」，存成这本书的文风档案。
   * 只提炼规律、不抄原文；档案会原样进写手与审校的提示词。
   */
  async learnStyle(dir, { sample, save = true, exec } = {}) {
    const body = String(sample ?? '').trim()
    if (body.length < 80) throw new Error('样文太短了（不足 80 字），贴一段你自己写的、能代表这本书语感的东西。')
    const answer = await this.llm.complete({
      system: styleSystem(),
      user: styleUser(body),
      maxTokens: 1200,
      temperature: 0.3,
      signal: exec?.signal,
      exec,
      label: 'style',
      target: this.targetFor?.(await readBookMeta(dir), 'planner'),
    })
    const profile = String(answer.text ?? '').trim()
    if (profile.length < 20) throw new Error('模型没有给出可用的写法说明，换一段更完整的样文再试。')
    if (save) await writeStyleProfile(dir, profile)
    return { profile, saved: Boolean(save) }
  },

  /** 读回这本书的文风档案。 */
  async readStyle(dir) {
    return { text: await readStyleProfile(dir) }
  },

  async saveSeed(dir, text) {
    const seed = await writeSeed(dir, text)
    return { seed }
  },

  /* ------------------------------------------------------------ 提问 */

  /** 读点子，生成 3–5 个带选项的问题。已有且不强制重问时直接返回旧的。 */
  async interview(dir, { exec, force = false } = {}) {
    const existing = (await readIdeation(dir)).interview
    if (existing && !force) return existing
    const seed = await readSeed(dir)
    if (seed.length === 0) throw new Error('还没有点子：先写一句你想写的故事。')
    const meta = await readBookMeta(dir)
    const { value } = await this.llm.completeJson({
      system: interviewSystem(),
      user: interviewUser({ seed, meta }),
      maxTokens: 1600,
      temperature: 0.7,
      signal: exec?.signal,
      exec,
      label: 'interview',
      target: this.targetFor(meta, 'planner'),
    })
    const questions = normalizeQuestions(value)
    if (questions.length < 2) throw new Error('模型没有问出可用的问题，请再试一次。')
    const data = { echo: cleanLine(value?.echo, 200), questions, answers: {}, createdAt: Date.now() }
    await writeJson(join(dir, 'outline', 'interview.json'), data)
    return data
  },

  /** 保存作者的回答。answers = { q1: '选项或自己写的话' }；skipped = 作者说「你定」。 */
  async answerInterview(dir, { answers = {}, skipped = false } = {}) {
    const current = (await readIdeation(dir)).interview
    if (!current) throw new Error('还没有问题可答：先生成提问。')
    const next = { ...(current.answers ?? {}) }
    for (const question of current.questions) {
      const raw = answers[question.id]
      if (typeof raw !== 'string') continue
      const text = raw.trim()
      if (text.length === 0) delete next[question.id]
      else next[question.id] = text.slice(0, 400)
    }
    const data = { ...current, answers: next, skipped: Boolean(skipped) && Object.keys(next).length === 0, answeredAt: Date.now() }
    await writeJson(join(dir, 'outline', 'interview.json'), data)
    return data
  },

  /* ------------------------------------------------------------ 方向 */

  /** 根据点子与回答给三个方向。instruction = 作者对这一轮方向的要求（「再黑暗一点」）。 */
  async pitch(dir, { exec, instruction } = {}) {
    const seed = await readSeed(dir)
    if (seed.length === 0) throw new Error('还没有点子：先写一句你想写的故事。')
    const meta = await readBookMeta(dir)
    const interview = (await readIdeation(dir)).interview
    const { value } = await this.llm.completeJson({
      system: pitchSystem(),
      user: pitchUser({ seed, qa: qaOf(interview), meta, instruction }),
      maxTokens: 2400,
      temperature: 0.9,
      signal: exec?.signal,
      exec,
      label: 'pitch',
      target: this.targetFor(meta, 'planner'),
    })
    const directions = normalizeDirections(value)
    if (directions.length < 2) throw new Error('模型没有给出足够的方向，请再试一次。')
    const data = { directions, chosen: null, instruction: instruction ? String(instruction) : '', createdAt: Date.now() }
    await writeJson(join(dir, 'outline', 'pitches.json'), data)
    return data
  },

  /** 选一个方向（pick = a/b/c 或序号），可附一句补充；随后生成故事核。 */
  async chooseDirection(dir, { pick, note, exec } = {}) {
    const pitches = (await readIdeation(dir)).pitches
    if (!pitches) throw new Error('还没有方向可选：先生成三个方向。')
    const key = String(pick ?? '').trim().toLowerCase()
    const options = pitches.directions.map(item => item.id).join(' / ')
    let direction = null
    if (key.length === 0 || key === 'mix') {
      // 「都不完全是我要的」：不选方向，只按作者的一句话来。
      if (!note || String(note).trim().length === 0) throw new Error(`请选一个方向（${options}），或者写一句你自己想要的走向。`)
    } else {
      direction = pitches.directions.find(item => item.id === key) ?? pitches.directions[Number(key) - 1] ?? null
      if (!direction) throw new Error(`没有这个方向：${pick}（可选：${options}）`)
    }
    const result = await this.writeStoryCore(dir, { direction, note, exec })
    await writeJson(join(dir, 'outline', 'pitches.json'), { ...pitches, chosen: direction?.id ?? 'mix', note: note ? String(note) : '' })
    return result
  },

  /* ------------------------------------------------------------ 故事核 */

  /**
   * 生成故事核并写 outline/idea.md。auto = 全自动：没有问答与选择，由模型决定并记下假设。
   * 书名待定时用第一个候选书名；题材/文风待定时一并补上。
   */
  async writeStoryCore(dir, { direction = null, note, exec, auto = false } = {}) {
    const meta = await readBookMeta(dir)
    let seed = await readSeed(dir)
    if (seed.length === 0) {
      const hasGenre = meta.genre && meta.genre !== '待定'
      if (meta.title_pending && !hasGenre) throw new Error('还没有点子：先写一句你想写的故事。')
      seed = `书名《${meta.title}》${hasGenre ? `，题材：${meta.genre}` : ''}${meta.style && meta.style !== '待定' ? `，文风：${meta.style}` : ''}。（作者没有给更多说明。）`
    }
    const interview = (await readIdeation(dir)).interview
    const { value } = await this.llm.completeJson({
      system: coreSystem(),
      user: coreUser({ seed, qa: qaOf(interview), direction, note, meta, auto }),
      maxTokens: 2600,
      temperature: 0.7,
      signal: exec?.signal,
      exec,
      label: 'idea',
      target: this.targetFor(meta, 'planner'),
    })
    const core = normalizeCore(value, direction)
    if (core.logline.length === 0) throw new Error('模型没有给出一句话故事，故事核不完整，请再试一次。')
    const next = { ...meta }
    if (meta.title_pending && core.titles.length > 0) {
      next.title = core.titles[0]
      delete next.title_pending
    }
    if ((!meta.genre || meta.genre === '待定') && core.genre) next.genre = core.genre
    if ((!meta.style || meta.style === '待定') && core.style) next.style = core.style
    await writeBookMeta(dir, next)
    const path = await writeIdeaFile(dir, { core, meta: next, seed, auto })
    return { path, core, title: next.title, genre: next.genre, style: next.style }
  },

  /** 作者在面板里手改故事核：只改给出的字段，其余保留；正文随之重排。 */
  async updateStoryCore(dir, patch = {}) {
    const meta = await readBookMeta(dir)
    const text = await readTextOr(join(dir, 'outline', 'idea.md'), null)
    const data = text === null ? {} : parseFrontmatter(text).data
    const core = normalizeCore({ ...data, titles: data.titles, assumptions: data.assumptions }, null)
    for (const field of [...CORE_FIELDS, 'synopsis']) {
      if (typeof patch[field] === 'string') core[field] = field === 'synopsis' ? patch[field].trim().slice(0, 3000) : cleanLine(patch[field], 600)
    }
    if (Array.isArray(patch.assumptions)) core.assumptions = patch.assumptions.map(item => cleanLine(item, 200)).filter(Boolean)
    if (core.logline.length === 0) throw new Error('一句话故事不能为空：它是后面每一步的基准。')
    const next = { ...meta }
    if (typeof patch.title === 'string' && patch.title.trim().length > 0) {
      next.title = patch.title.trim().slice(0, 60)
      delete next.title_pending
    }
    if (typeof patch.genre === 'string' && patch.genre.trim().length > 0) next.genre = patch.genre.trim().slice(0, 40)
    if (typeof patch.style === 'string' && patch.style.trim().length > 0) next.style = patch.style.trim().slice(0, 120)
    await writeBookMeta(dir, next)
    const path = await writeIdeaFile(dir, { core, meta: next, seed: await readSeed(dir), auto: Boolean(data.auto) })
    return { path, core, title: next.title }
  },

  /* ------------------------------------------------------------ 章位表 */

  /** 把总纲切成章位表。章号范围由代码重排，保证首尾相接、覆盖全书。 */
  async writeArc(dir, { exec, instruction } = {}) {
    const book = await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
    const meta = book.meta
    const chapters = targetChapters(meta)
    const profile = scaleProfile(meta)
    if (profile.rollingArc) {
      const existingCoverage = book.arc?.segments?.length
        ? Math.max(...book.arc.segments.map(segment => Number(segment.to) || 0))
        : 0
      const hasWrittenText = book.chapters.some(chapter => chapter.hasMain || (chapter.versions?.length ?? 0) > 0)
      if (existingCoverage > 0 && (hasWrittenText || existingCoverage > Math.min(chapters, profile.arcWindow))) {
        const error = new Error(`这本书已经有正文或已展开到第 ${existingCoverage} 章；不能用滚动章位表从第 1 章重写覆盖，请编辑现有章位表或让后续规划自动续展。`)
        error.code = 'ARC_REWRITE_BLOCKED'
        throw error
      }
      const window = await this._arcWindow(dir, { book, from: 1, to: Math.min(chapters, profile.arcWindow), startIndex: 1, instruction, exec })
      const path = join(dir, 'outline', 'arc.md')
      await writeTextAtomic(path, renderArc(window.segments, { chapters }))
      return { path, segments: window.segments, chapters, rolling: true, horizon: window.segments.at(-1)?.to ?? 0, fallback: window.fallback }
    }
    const wanted = segmentRange(chapters)
    let raw = []
    try {
      const { value } = await this.llm.completeJson({
        system: arcSystem(),
        user: arcUser({ meta, idea: book.idea, master: book.master, chapters, wanted, instruction }),
        maxTokens: Math.min(4200, 900 + wanted.max * 280),
        temperature: 0.6,
        signal: exec?.signal,
        exec,
        label: 'arc',
        target: this.targetFor(meta, 'planner'),
      })
      raw = Array.isArray(value) ? value : Array.isArray(value?.segments) ? value.segments : []
    } catch (error) {
      if (exec?.signal?.aborted) throw error
      // 章位表不该卡死整条流水线：模型两次都给不出来就用三段式兜底，作者可以在蓝图页补写。
      this.log?.(`章位表生成失败，使用三段式兜底：${error?.message ?? error}`)
    }
    const segments = normalizeSegments(raw, chapters)
    const path = join(dir, 'outline', 'arc.md')
    await writeTextAtomic(path, renderArc(segments, { chapters }))
    return { path, segments, chapters, fallback: raw.length === 0 }
  },

  /** 调用一次滚动窗口章位表并整理成只覆盖该窗口的 segments。 */
  async _arcWindow(dir, { book, from, to, startIndex, instruction, exec }) {
    const meta = book.meta
    const total = targetChapters(meta)
    const facts = await readFacts(dir).catch(() => [])
    const canon = buildCanonState(book, { facts, throughChapter: Math.max(0, from - 1) })
    const openThreads = canon.activeForeshadowings.map(item =>
      `${item.id}「${item.name}」${item.planResolveChapter ? `（计划 ch${item.planResolveChapter}）` : ''}`)
    let raw = []
    try {
      const { value } = await this.llm.completeJson({
        system: arcWindowSystem({ initial: from === 1 }),
        user: arcWindowUser({
          meta,
          idea: book.idea,
          master: book.master,
          total,
          from,
          to,
          startIndex,
          previousText: book.arc?.text ?? '',
          storySoFar: String(book.storySoFar ?? ''),
          rolling: String(book.rolling?.body ?? ''),
          canonText: renderCanonBlock(canon, { maxItems: 20, maxCharacters: 16, maxThreads: 16 }),
          openThreads,
          instruction,
        }),
        maxTokens: 3600,
        temperature: 0.6,
        signal: exec?.signal,
        exec,
        label: 'arc-window',
        target: this.targetFor(meta, 'planner'),
      })
      raw = Array.isArray(value) ? value : Array.isArray(value?.segments) ? value.segments : []
    } catch (error) {
      if (exec?.signal?.aborted || error?.code === 'BUDGET_EXCEEDED' || error?.code === 'ABORTED') throw error
      const wrapped = new Error(`滚动章位表生成失败：${error?.message ?? error}`)
      wrapped.code = 'ARC_WINDOW_FAILED'
      this.log?.(wrapped.message)
      throw wrapped
    }
    const hasContent = Array.isArray(raw) && raw.some(item => item && typeof item === 'object'
      && (String(item.name ?? '').trim().length > 0 || String(item.state ?? '').trim().length > 0))
    if (!hasContent) {
      const error = new Error('滚动章位表没有返回有效段落（缺少段名与处境）')
      error.code = 'ARC_WINDOW_FAILED'
      throw error
    }
    return { segments: normalizeWindowSegments(raw, from, to, startIndex), fallback: false, from, to }
  },

  /** 只追加后续窗口的卷弧；不重写已写章位表。 */
  async extendArc(dir, { to, instruction, exec } = {}) {
    const book = await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
    const meta = book.meta
    const total = targetChapters(meta)
    const profile = scaleProfile(meta)
    const existing = book.arc?.segments ?? []
    const coverage = existing.length > 0 ? Math.max(...existing.map(segment => Number(segment.to) || 0)) : 0
    if (coverage >= total) return { extended: false, coverage, total, segments: existing }
    const from = coverage + 1
    const windowEnd = Math.min(total, from + Math.min(profile.arcWindow, total - from + 1) - 1)
    const wanted = Math.min(total, Math.max(from, Number(to) || 0, windowEnd))
    const window = await this._arcWindow(dir, { book, from, to: wanted, startIndex: existing.length + 1, instruction, exec })
    const segments = [...existing, ...window.segments]
    await writeTextAtomic(join(dir, 'outline', 'arc.md'), renderArc(segments, { chapters: total }))
    return { extended: true, from, to: wanted, coverage: wanted, total, segments, fallback: window.fallback }
  },

  /** 自动连载前调用：确保当前要写的章节落在已展开的卷弧窗口内。 */
  async ensureArcHorizon(dir, { to, exec, instruction } = {}) {
    const meta = await readBookMeta(dir)
    const total = targetChapters(meta)
    const profile = scaleProfile(meta)
    const book = await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
    if (!book.arc || book.arc.segments.length === 0) return { extended: false, reason: 'no-arc' }
    let coverage = Math.max(...book.arc.segments.map(segment => Number(segment.to) || 0))
    const needed = Math.min(total, Math.max(1, Number(to) || 0))
    let lastResult = { extended: false, coverage, total }
    let guard = 0
    const guardLimit = Math.max(4, Math.ceil((needed - coverage) / Math.max(1, profile.arcWindow)) + 2)
    while (coverage < needed && guard < guardLimit) {
      guard += 1
      const nextTo = profile.rollingArc ? Math.min(total, coverage + profile.arcWindow) : total
      lastResult = await this.extendArc(dir, { to: nextTo, exec, instruction })
      coverage = Number(lastResult.coverage) || coverage
      if (!lastResult.extended) break
    }
    return lastResult
  },

  /** 作者手改章位表（整篇 Markdown）。解析不出任何一段就拒绝，避免把地图改没了。 */
  async saveArcText(dir, text) {
    const segments = parseArc(text)
    if (segments.length === 0) throw new Error('这份章位表里没有能识别的段落。每段标题要像「## 第1段 · 名字（ch001–ch004）」。')
    const meta = await readBookMeta(dir)
    const chapters = targetChapters(meta)
    const profile = scaleProfile(meta)
    // 滚动卷弧只展开了部分窗口：手改/重排章位表时保留已覆盖范围，绝不把 60 章窗口拉满 128 章，
    // 也不套用旧“最多 12 段”上限把已经展开的后续窗口截掉。
    const covered = Math.max(0, ...segments.map(segment => Number(segment.to) || 0))
    const span = profile.rollingArc ? Math.min(chapters, Math.max(1, covered)) : chapters
    const maxSegments = profile.rollingArc ? Math.max(12, segments.length) : 12
    const fixed = normalizeSegments(segments, span, { maxSegments })
    await writeTextAtomic(join(dir, 'outline', 'arc.md'), renderArc(fixed, { chapters }))
    return { segments: fixed, chapters }
  },

  /* -------------------------------------------------------- 一键搭地基 */

  /**
   * 把开写之前缺的东西补齐。返回：
   *   { ready: true }                          可以写第一章了
   *   { ready: false, wait: {gate, …} }        停在某个关口等作者
   * 已经开写的书（有章纲/草稿/定稿）直接放行，不回头补地基。
   */
  async ensureFoundation(dir, { exec, onStep } = {}) {
    const emit = step => {
      try {
        onStep?.(step)
      } catch {
        // 订阅者的异常不能打断流水线
      }
    }
    let book = await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
    const started = book.chapters.length > 0 || book.batches.length > 0
    if (started) {
      const startedParts = blueprintParts(book)
      // 0.20 时代以前的旧书可能没有 mode/approval 新键，也没有章位表：保持“旧书照常续写”的兼容，
      // 不为了补卷弧让老书改道重搭蓝图；有 mode 的书才按新架构要求保证卷弧。
      const rawMeta = await readTextOr(join(dir, 'book.toml'), '')
      const modernMeta = /^\s*mode\s*=/mu.test(rawMeta) || /^\s*\[approval\]/mu.test(rawMeta)
      if (startedParts.arc || !modernMeta) return { ready: true, skipped: 'started', ...(!modernMeta ? { legacy: true } : {}) }
      // 0.43：已开写但缺卷弧的旧书不再静默放行。只补缺的蓝图文件，不改已有章纲/正文。
      if (!startedParts.master) {
        if (!ideaReady(book.idea)) {
          const error = new Error('这本书已有章纲/草稿，但总纲和章位表都缺失，故事核也不完整；先补蓝图或章位表，不能在没有卷弧的情况下继续自动连载。')
          error.code = 'FOUNDATION_INCOMPLETE'
          throw error
        }
        exec?.signal?.throwIfAborted?.()
        const master = await this.writeMasterOutline(dir, { exec })
        emit({ step: 'master', chars: master.chars, repaired: true })
      }
      exec?.signal?.throwIfAborted?.()
      const arc = await this.writeArc(dir, { exec })
      if (!arc?.segments?.length) {
        const error = new Error('已有章纲/草稿的书缺少章位表，补齐时没有得到可用段落；请先补蓝图再继续。')
        error.code = 'FOUNDATION_INCOMPLETE'
        throw error
      }
      emit({ step: 'arc', segments: arc.segments.length, chapters: arc.chapters, fallback: arc.fallback, repaired: true })
      return { ready: true, skipped: 'started', repaired: 'arc', arc: { segments: arc.segments.length, chapters: arc.chapters, fallback: arc.fallback } }
    }
    let meta = book.meta

    // ① 故事核
    if (!ideaReady(book.idea)) {
      if (gateMode(meta, 'idea') !== 'auto') {
        const ideation = await readIdeation(dir)
        const step = !book.seed ? 'seed' : !ideation.interview ? 'interview' : !ideation.pitches ? 'pitch' : 'choose'
        return {
          ready: false,
          wait: {
            gate: 'idea',
            step,
            title: '立项需要你参与',
            message: '先回答几个问题、选一个方向，故事核定下来才能搭蓝图。',
          },
        }
      }
      exec?.signal?.throwIfAborted?.()
      const core = await this.writeStoryCore(dir, { auto: true, exec })
      emit({ step: 'idea', title: core.title, logline: core.core.logline })
      book = await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
      meta = book.meta
    }

    // ② 总纲 + 章位表
    let parts = blueprintParts(book)
    if (!parts.master) {
      exec?.signal?.throwIfAborted?.()
      const master = await this.writeMasterOutline(dir, { exec })
      emit({ step: 'master', chars: master.chars })
    }
    if (!parts.arc) {
      exec?.signal?.throwIfAborted?.()
      const arc = await this.writeArc(dir, { exec })
      emit({ step: 'arc', segments: arc.segments.length, chapters: arc.chapters, fallback: arc.fallback })
    }
    const outlineGate = await this.gateOrRedo(dir, {
      gate: 'outline',
      key: 'outline',
      fingerprint: async () => textHash(JSON.stringify({
        master: await readTextOr(join(dir, 'outline', 'master.md'), ''),
        arc: await readTextOr(join(dir, 'outline', 'arc.md'), ''),
        chapters: targetChapters(await readBookMeta(dir)),
      })),
      describe: async () => {
        const fresh = await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
        return {
          title: '蓝图：总纲与章位表',
          summary: `全书 ${targetChapters(fresh.meta)} 章，分 ${fresh.arc?.segments.length ?? 0} 段。确认走向后再生成世界设定。`,
          files: ['outline/master.md', 'outline/arc.md'],
        }
      },
      redo: async note => {
        const before = await readTextOr(join(dir, 'outline', 'master.md'), '')
        await snapshot(dir, 'outline', ['outline/master.md', 'outline/arc.md'])
        const master = await this.writeMasterOutline(dir, {
          exec,
          instruction: `这是按作者意见的重写。作者的修改意见：${note}\n\n上一版总纲（在它的基础上改，作者没提的部分尽量保留）：\n${String(before).slice(0, 3000)}`,
        })
        emit({ step: 'master', chars: master.chars, redo: true })
        const arc = await this.writeArc(dir, { exec, instruction: `作者对上一版的修改意见：${note}` })
        emit({ step: 'arc', segments: arc.segments.length, chapters: arc.chapters, redo: true })
      },
    })
    if (outlineGate.wait) return { ready: false, wait: outlineGate.wait }

    // ③ 世界设定 + 地图
    book = await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
    parts = blueprintParts(book)
    if (!parts.world) {
      exec?.signal?.throwIfAborted?.()
      const world = await this.buildWorld(dir, { exec, onStep: emit })
      emit({ step: 'world', cards: world.created, map: world.map })
    }
    const worldGate = await this.gateOrRedo(dir, {
      gate: 'world',
      key: 'world',
      fingerprint: async () => fileTreeHash(dir, 'bible'),
      describe: async () => {
        const fresh = await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
        const count = folder => fresh.bible.filter(card => card.folder === folder).length
        return {
          title: '世界设定与地图',
          summary: `人物 ${count('characters')} · 势力 ${count('factions')} · 地点 ${count('locations')} · 物品 ${count('items')} · 伏笔 ${count('foreshadowings')}。可以逐张改，改完再采用。`,
          files: ['bible/', 'bible/map/map.svg'],
        }
      },
      redo: async note => {
        await snapshot(dir, 'bible', ['bible'])
        const world = await this.buildWorld(dir, { exec, onStep: emit, instruction: note, overwrite: true })
        emit({ step: 'world', cards: world.created, map: world.map, redo: true })
      },
    })
    if (worldGate.wait) return { ready: false, wait: worldGate.wait }

    return { ready: true }
  },

  /**
   * 关口通用流程：放行 / 等待 / 打回重做（重做完重新登记并等待）。
   * @returns {Promise<{wait?:object}>}
   */
  async gateOrRedo(dir, { gate, key, describe, redo, chapter, fingerprint = null, contentHash = null }) {
    const meta = await readBookMeta(dir)
    const mode = gateMode(meta, gate)
    const hashOf = async () => {
      if (typeof fingerprint === 'function') return String((await fingerprint()) ?? '')
      return contentHash === null || contentHash === undefined ? null : String(contentHash)
    }
    let content = await hashOf()
    let result = await checkGate(dir, { mode, gate, key, describe, contentHash: content })
    if (result.state === 'redo') {
      await redo?.(result.note)
      content = await hashOf()
      result = await checkGate(dir, { mode, gate, key, describe, contentHash: content })
    }
    if (result.state === 'wait') {
      return {
        wait: {
          gate,
          key,
          id: result.item.id,
          title: result.item.title,
          message: result.item.summary,
          ...(chapter ? { chapter } : {}),
        },
      }
    }
    return {}
  },

  /* ------------------------------------------------------------ 确认 */

  /**
   * 处理一条待确认项。decision = approve / reject / skip。
   * 定稿类的确认「点头即定稿」：采用后立刻落 main.md 并做定稿后的回写。
   */
  async approve(dir, id, { decision = 'approve', note = '', exec } = {}) {
    const before = await getPending(dir, id)
    if (!before) throw new Error('找不到这条待确认项，可能已经被处理过了。')
    const item = await resolvePending(dir, id, { decision, note })
    const accepted = decision === 'approve' || decision === 'skip'
    let effect = null

    if (item.gate === 'finalize' && accepted && item.chapter) {
      const payload = item.payload && typeof item.payload === 'object' ? item.payload : {}
      const identity = typeof this.finalizeIdentity === 'function' ? await this.finalizeIdentity(dir, item.chapter) : null
      const bound = Boolean(identity && payload.version !== undefined && payload.textHash)
      const matches = bound &&
        identity.version === String(payload.version) &&
        identity.textHash === String(payload.textHash) &&
        (!payload.outlineHash || identity.outlineHash === String(payload.outlineHash))
      if (!matches) {
        // 作者批准的是旧版稿件或旧章纲；绝不能把后来生成的新版本当成这一条点头。
        await this.voidPending(dir, id, '稿子或章纲在确认后发生了变化，旧确认已作废，需要重新确认当前版本')
        let replacement = null
        try {
          replacement = await this.finalizeOrAsk(dir, item.chapter, { exec })
        } catch {
          replacement = null
        }
        effect = {
          finalized: false,
          stale: true,
          reasons: replacement?.reasons ?? ['待确认条目不是当前这一版稿子/章纲，已作废，请重新确认当前版本'],
          ...(replacement?.pending ? { pending: replacement.pending } : {}),
        }
      } else {
        const finalized = await this.finalizeChapter(dir, item.chapter, { exec, version: String(payload.version) })
        if (finalized.ok) {
          const after = await this.afterFinalize(dir, item.chapter, { exec })
          effect = { finalized: item.chapter, words: finalized.words, ...after }
        } else {
          // 点头之后稿子又变了（或审校过期）：这次确认作废，下一轮会重新审、重新问。
          await this.voidPending(dir, id, '稿子在确认后发生了变化，需要重新审校')
          effect = { finalized: false, reasons: finalized.reasons }
        }
      }
    }

    if (item.gate === 'facts' && decision === 'approve' && Array.isArray(item.payload?.changes)) {
      const currentMain = await readTextOr(join(dir, 'chapters', chapterDir(Number(item.chapter)), 'main.md'), null)
      const currentHash = currentMain === null ? '' : textHash(currentMain)
      if (item.payload.basisHash && currentHash !== String(item.payload.basisHash)) {
        await this.voidPending(dir, id, '这一章正文在事实提取后发生了变化，旧提取结果不再适用')
        effect = { applied: 0, stale: true, reasons: ['这一章正文已变化，旧的主力设定变更提取作废'] }
      } else {
        const applied = await this.applyFactChanges(dir, item.payload.changes, { chapter: item.chapter, source: 'approved' })
        effect = { applied: applied.length }
        if (item.payload?.staged) {
          let staged = null
          try {
            staged = await this.commitStagedFacts(dir, item.payload.staged, item.chapter)
            effect = { ...effect, ...staged }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            effect = { ...effect, stagedError: message }
            staged = { mindsError: message }
          }
          if (staged && typeof this.refreshAfterStagedApproval === 'function') {
            try {
              const refresh = await this.refreshAfterStagedApproval(dir, item.chapter, item.payload.staged, staged)
              if (refresh && Object.keys(refresh).length > 0) effect.refresh = refresh
              if (staged.mindsError || refresh?.pending) {
                effect.maintenancePending = true
                effect.mindsError = staged.mindsError ?? refresh?.error ?? ''
              }
            } catch (error) {
              effect.maintenanceError = error instanceof Error ? error.message : String(error)
            }
          }
        }
      }
    }

    return { item, effect }
  },

  /** 把一条已处理的确认作废（标成 redone），让流水线下次重新登记。 */
  async voidPending(dir, id, reason) {
    const raw = await readTextOr(join(dir, 'ledger', 'pending.json'), '[]')
    let items = []
    try {
      items = JSON.parse(raw)
    } catch {
      return
    }
    const item = Array.isArray(items) ? items.find(entry => entry?.id === id) : null
    if (!item) return
    item.status = 'redone'
    item.note = [item.note, reason].filter(Boolean).join('；')
    await writeTextAtomic(join(dir, 'ledger', 'pending.json'), `${JSON.stringify(items, null, 2)}\n`)
  },

  /* ---------------------------------------------------------- 创作方式 */

  /**
   * 切换创作方式（auto / review / cowrite），或逐项改关口（gates = { batch: 'review' }）。
   * 改成自动的关口，箱子里对应的待确认项顺手放行（设定变更类除外，它们不阻塞写作）。
   */
  async setMode(dir, { mode, gates } = {}) {
    const meta = await readBookMeta(dir)
    const approval = { ...meta.approval }
    if (mode !== undefined) {
      if (!APPROVAL_PRESETS[mode]) throw new Error(`未知的创作方式：${mode}（可用：auto 全自动 / review 审核式 / cowrite 共写）`)
      Object.assign(approval, approvalPreset(mode))
      meta.mode = mode
    }
    if (gates && typeof gates === 'object') {
      for (const gate of APPROVAL_GATES) {
        const value = gates[gate]
        if (value === undefined) continue
        if (!['auto', 'review', 'manual'].includes(value)) throw new Error(`关口 ${gate} 的取值只能是 auto / review / manual`)
        if (value === 'manual' && gate !== 'draft') throw new Error('只有「正文」可以设为由你亲自写（manual）。')
        approval[gate] = value
      }
      meta.mode = matchPreset(approval) ?? 'custom'
    }
    meta.approval = approval
    await writeBookMeta(dir, meta)
    let released = 0
    for (const gate of APPROVAL_GATES) {
      if (gate === 'facts') continue
      if (approval[gate] === 'auto') released += await clearGate(dir, gate)
    }
    return { mode: meta.mode, approval, released }
  },

  /** 角色私有视界总开关：书级 tuning.character_minds 优先，未设跟随插件 characterMinds。 */
  mindsEnabled(meta) {
    if (meta?.tuning?.character_minds !== undefined) return meta.tuning.character_minds !== false
    return this.config?.characterMinds !== false
  },

  /** 角色参演（草稿层）总开关：书级 tuning.character_performance 优先，未设跟随插件 characterPerformance。 */
  performanceEnabled(meta) {
    if (meta?.tuning?.character_performance !== undefined) return meta.tuning.character_performance !== false
    return this.config?.characterPerformance !== false
  },
}

/* ------------------------------------------------------------- helpers */

function matchPreset(approval) {
  for (const [name, preset] of Object.entries(APPROVAL_PRESETS)) {
    if (APPROVAL_GATES.every(gate => (approval[gate] ?? 'auto') === preset[gate])) return name
  }
  return null
}

async function writeJson(path, value) {
  await writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`)
}

function cleanLine(value, max = 300) {
  return String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, max)
}

function qaOf(interview) {
  if (!interview) return []
  const answers = interview.answers ?? {}
  return interview.questions
    .filter(question => typeof answers[question.id] === 'string' && answers[question.id].trim().length > 0)
    .map(question => ({ question: question.question, answer: answers[question.id] }))
}

export function normalizeQuestions(value) {
  const list = Array.isArray(value) ? value : Array.isArray(value?.questions) ? value.questions : []
  const out = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const question = cleanLine(raw.question ?? raw.q, 160)
    if (question.length === 0) continue
    const options = (Array.isArray(raw.options) ? raw.options : [])
      .map(option => cleanLine(typeof option === 'string' ? option : (option?.label ?? option?.text), 120))
      .filter(Boolean)
    const unique = [...new Set(options)].slice(0, 4)
    if (unique.length < 2) continue
    out.push({ id: `q${out.length + 1}`, topic: cleanLine(raw.topic, 24), question, options: unique })
    if (out.length >= 5) break
  }
  return out
}

export function normalizeDirections(value) {
  const list = Array.isArray(value) ? value : Array.isArray(value?.directions) ? value.directions : []
  const ids = ['a', 'b', 'c', 'd']
  const out = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const logline = cleanLine(raw.logline, 300)
    if (logline.length === 0) continue
    out.push({
      id: ids[out.length],
      title: cleanLine(raw.title, 30) || `方向 ${ids[out.length].toUpperCase()}`,
      logline,
      protagonist: cleanLine(raw.protagonist, 240),
      conflict: cleanLine(raw.conflict, 240),
      ending_tone: cleanLine(raw.ending_tone ?? raw.ending, 120),
      hook: cleanLine(raw.hook, 240),
      genre: cleanLine(raw.genre, 40),
      style: cleanLine(raw.style, 80),
      feel: cleanLine(raw.feel, 160),
    })
    if (out.length >= 3) break
  }
  return out
}

export function normalizeCore(value, direction) {
  let raw = value && typeof value === 'object' ? value : {}
  // 模型偶尔会把故事核包在一个外层键里（{"故事核": {...}}）：往下一层找一次。
  if (!String(raw.logline ?? '').trim()) {
    for (const inner of Object.values(raw)) {
      if (inner && typeof inner === 'object' && !Array.isArray(inner) && String(inner.logline ?? '').trim().length > 0) {
        raw = inner
        break
      }
    }
  }
  const core = {}
  for (const field of CORE_FIELDS) core[field] = cleanLine(raw[field] ?? direction?.[field], 600)
  core.synopsis = String(raw.synopsis ?? '')
    .replace(/\r\n/gu, '\n')
    .trim()
    .slice(0, 3000)
  core.genre = cleanLine(raw.genre ?? direction?.genre, 40)
  core.style = cleanLine(raw.style ?? direction?.style, 120)
  core.titles = (Array.isArray(raw.titles) ? raw.titles : [])
    .map(title => cleanLine(String(title).replace(/^[《「『"']|[》」』"']$/gu, ''), 40))
    .filter(Boolean)
    .slice(0, 3)
  core.assumptions = (Array.isArray(raw.assumptions) ? raw.assumptions : [])
    .map(item => cleanLine(item, 200))
    .filter(Boolean)
    .slice(0, 12)
  return core
}

async function writeIdeaFile(dir, { core, meta, seed, auto }) {
  const data = {
    status: 'ready',
    title: meta.title,
    genre: meta.genre,
    style: meta.style,
    ...Object.fromEntries(CORE_FIELDS.map(field => [field, core[field]])),
    synopsis: core.synopsis,
    titles: core.titles,
    assumptions: core.assumptions,
    auto: Boolean(auto),
    updated: formatDate(),
  }
  const lines = [`# 故事核 · 《${meta.title}》`, '', '> 后面的总纲、设定和每一章都以这张卡为准。可以直接改，改完后续步骤会读到。', '']
  for (const field of CORE_FIELDS) {
    lines.push(`## ${CORE_LABELS[field]}`, '', core[field] || '（待补）', '')
  }
  lines.push('## 故事梗概', '', core.synopsis || '（待补）', '')
  if (core.titles.length > 0) lines.push('## 书名候选', '', ...core.titles.map(title => `- 《${title}》`), '')
  if (core.assumptions.length > 0) {
    lines.push('## 替你做的假设', '', '> 这些是你没说、由墨阁替你定的。不同意就改。', '', ...core.assumptions.map(item => `- ${item}`), '')
  }
  if (seed) lines.push('## 点子原话', '', seed, '')
  const path = join(dir, 'outline', 'idea.md')
  await writeTextAtomic(path, stringifyFrontmatter(data, `${lines.join('\n')}`))
  return path
}

/** 全书多少章，章位表切几段合适。 */
export function segmentRange(chapters) {
  if (chapters <= 4) return { min: Math.min(2, chapters), max: Math.min(3, chapters) }
  if (chapters <= 8) return { min: 3, max: 3 }
  if (chapters <= 16) return { min: 3, max: 4 }
  if (chapters <= 36) return { min: 4, max: 6 }
  if (chapters <= 90) return { min: 6, max: 9 }
  return { min: 8, max: 12 }
}

/**
 * 把模型（或作者）给的段落整理成首尾相接、覆盖 1..chapters 的章位表。
 * 模型给的章号只当「相对长度」用，边界由这里重算——章号永远不赌模型算对。
 */
export function normalizeSegments(raw, chapters, { maxSegments = 12 } = {}) {
  const total = Math.max(1, Math.round(Number(chapters) || 1))
  const limit = Math.max(1, Math.round(Number(maxSegments) || 12))
  const cleaned = (Array.isArray(raw) ? raw : [])
    .filter(item => item && typeof item === 'object')
    .map(item => {
      const from = Number(item.from)
      const to = Number(item.to)
      return {
        name: cleanLine(item.name, 24),
        state: cleanLine(item.state, 240),
        must: toList(item.must).slice(0, 6),
        resolves: toList(item.resolves).slice(0, 8),
        weight: Math.max(1, Math.min(total, Number.isFinite(from) && Number.isFinite(to) && to >= from ? to - from + 1 : 1)),
      }
    })
    .slice(0, Math.min(limit, total))

  const segments =
    cleaned.length > 0
      ? cleaned
      : fallbackSegments(total)

  const weightSum = segments.reduce((sum, item) => sum + item.weight, 0)
  const out = []
  let cursor = 1
  let consumed = 0
  segments.forEach((segment, index) => {
    consumed += segment.weight
    const remainingSegments = segments.length - index - 1
    // 按累计比例定这一段的终点；至少占 1 章，并给后面的段各留 1 章。
    let end = index === segments.length - 1 ? total : Math.round((consumed / weightSum) * total)
    end = Math.max(cursor, Math.min(end, total - remainingSegments))
    out.push({
      index: index + 1,
      name: segment.name || `第${index + 1}段`,
      from: cursor,
      to: end,
      state: segment.state,
      must: segment.must,
      resolves: segment.resolves,
    })
    cursor = end + 1
  })
  return out
}

/**
 * 滚动窗口章位表整理：只覆盖 [from, to]，不拉伸到全书 total。
 * 模型给的相对权重按窗口长度分配；段号从 startIndex 起，保证接在已展开段之后。
 */
export function normalizeWindowSegments(raw, from, to, startIndex = 1) {
  const start = Math.max(1, Math.round(Number(from) || 1))
  const end = Math.max(start, Math.round(Number(to) || start))
  const span = end - start + 1
  const base = Math.max(1, Math.round(Number(startIndex) || 1))
  let items = (Array.isArray(raw) ? raw : [])
    .filter(item => item && typeof item === 'object')
    .map(item => {
      const a = Number(item.from)
      const b = Number(item.to)
      return {
        name: cleanLine(item.name, 24),
        state: cleanLine(item.state, 240),
        must: toList(item.must).slice(0, 6),
        resolves: toList(item.resolves).slice(0, 8),
        weight: Math.max(1, Math.min(span, Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a + 1 : 1)),
      }
    })
    .slice(0, Math.min(6, span))
  if (items.length === 0) {
    const parts = Math.max(1, Math.min(span, Math.max(1, Math.min(4, Math.round(span / 10)))))
    const size = Math.ceil(span / parts)
    items = []
    for (let i = 0; i < parts; i += 1) {
      const a = start + i * size
      const b = Math.min(end, a + size - 1)
      if (a > b) break
      items.push({ name: `滚动段${i + 1}`, state: '（滚动章位窗口自动兜底：请在蓝图页补充本窗事件或重新生成。）', must: [], resolves: [], weight: b - a + 1 })
    }
  }
  const weightSum = items.reduce((sum, item) => sum + item.weight, 0)
  const out = []
  let cursor = start
  let consumed = 0
  items.forEach((item, index) => {
    consumed += item.weight
    let segEnd = index === items.length - 1 ? end : Math.round(start - 1 + (consumed / weightSum) * span)
    segEnd = Math.max(cursor, Math.min(segEnd, end - (items.length - index - 1)))
    out.push({
      index: base + index,
      name: item.name || `第${base + index}段`,
      from: cursor,
      to: segEnd,
      state: item.state,
      must: item.must,
      resolves: item.resolves,
    })
    cursor = segEnd + 1
  })
  return out
}

function fallbackSegments(total) {
  const note = '（这一段的内容还没写：可以在蓝图页补上，或让墨阁重写章位表。）'
  if (total < 3) return [{ name: '全书', state: note, must: [], resolves: [], weight: total }]
  return [
    { name: '开端', state: note, must: [], resolves: [], weight: Math.max(1, Math.round(total * 0.25)) },
    { name: '发展与转折', state: note, must: [], resolves: [], weight: Math.max(1, Math.round(total * 0.5)) },
    { name: '高潮与结局', state: note, must: [], resolves: [], weight: Math.max(1, Math.round(total * 0.25)) },
  ]
}

function toList(value) {
  if (Array.isArray(value)) return value.map(item => cleanLine(item, 160)).filter(Boolean)
  if (typeof value === 'string') {
    return value
      .split(/[；;\n]+/u)
      .map(item => cleanLine(item, 160))
      .filter(item => item.length > 0 && item !== '—' && item !== '无')
  }
  return []
}

/** 大规模重生成之前留一份快照：<书>/.snapshots/<时间>-<名字>/…，重做不满意可以手工找回。 */
export async function snapshot(dir, name, paths) {
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)
  const base = join(dir, '.snapshots', `${stamp}-${name}`)
  let copied = 0
  for (const relative of paths) {
    const source = join(dir, relative)
    if (!(await exists(source))) continue
    await mkdir(base, { recursive: true })
    await cp(source, join(base, relative), { recursive: true })
    copied += 1
  }
  return copied > 0 ? base : null
}
