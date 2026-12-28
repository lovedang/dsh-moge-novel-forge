/**
 * 墨阁 · 小说工坊 —— 面向模型的工具定义。
 *
 * 约定：
 *   · 每个工具返回一段**给人看的文本**（模型读得懂、日志留得住），结构化数据
 *     只在需要时以 JSON 片段内联；
 *   · 参数一律扁平（string / integer / boolean），避免 schema DSL 的嵌套坑；
 *   · 工具自己校验入参（宿主注册表不做 defineTool 级校验）；
 *   · 每个返回的最后都说清「下一步做什么」，尤其是停在关口等作者确认的时候。
 */
import { join } from 'node:path'
import { withBookLock } from './lock.js'
import {
  APPROVAL_GATES,
  BIBLE_KINDS,
  candidateOf,
  collectBook,
  finalizedCount,
  nextChapterNumber,
  readChapterSet,
  readBible,
  readBookMeta,
  scaffoldBook,
  summarizeBook,
  targetChapters,
  writeBibleCard,
  writeBookMeta,
} from './book.js'
import { exportBook } from './export.js'
import { findInBook } from './find.js'
import { formatFindings, healthSummaryLine } from './gates.js'
import { loadMindRoster, performCharacterAct, saveMindEntry } from './minds.js'
import { gateLabel, listPending } from './pending.js'
import { stageOf, STAGE_LABELS } from './stage.js'
import { CARD_SCHEMAS, readFacts, upsertCard } from './world.js'
import { formatDate, pad, readTextOr, writeTextAtomic } from './util.js'
import { applyPolicyToTuning, buildLengthPolicy, editablePolicyOf, normalizeStoredPreset, resolveLengthPolicy } from './length-policy.js'
import { validateScaleInput } from './scale-policy.js'

const str = (description, extra = {}) => ({ type: 'string', description, ...extra })
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra })
const bool = (description, extra = {}) => ({ type: 'boolean', description, ...extra })

/** 建书默认值只从这里读取一次，工具与面板共享同一份语义。 */
export function scaffoldDefaults(config = {}) {
  const positive = value => Number(value) > 0 ? Number(value) : undefined
  return {
    targetWords: positive(config.defaultTargetWords),
    chapterWords: positive(config.defaultChapterWords),
    batchSize: positive(config.defaultBatchSize),
  }
}

const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

const MODE_LABELS = { auto: '全自动', review: '审核式', cowrite: '共写', custom: '自定' }
const GATE_VALUE_LABELS = { auto: '自动', review: '等你确认', manual: '你来写' }

/**
 * 会调用模型 / 可能很久的工具：用统一 Run 记录，面板（Run Dock）能看到、能停。
 * 读状态、列表、导出之类的快工具不包 run，免得运行记录里全是噪音。
 */
const TOOL_RUN_LABELS = {
  novel_ideate: '立项',
  novel_outline: '蓝图',
  novel_bible: '生成设定卡',
  novel_world: '世界设定',
  novel_approve: '处理确认',
  novel_plan: '规划章纲',
  novel_write: '写正文',
  novel_review: '审校',
  novel_finalize: '定稿',
  novel_autopilot: '自动连载',
  novel_revise: '返修',
  novel_character: '角色视界',
}

const actionOf = (args, fallback = '') => String(args?.action ?? fallback).toLowerCase()

const TOOL_RUN_WHEN = {
  novel_ideate: args => ['questions', 'directions', 'choose', 'auto'].includes(actionOf(args, 'show')),
  novel_outline: args => !['read'].includes(actionOf(args, 'read')),
  novel_bible: args => actionOf(args, 'list') === 'generate',
  novel_world: args => actionOf(args, 'build') === 'build',
  novel_approve: args => actionOf(args, 'list') !== 'list',
  novel_plan: () => true,
  novel_write: () => true,
  novel_review: () => true,
  novel_finalize: () => true,
  novel_autopilot: () => true,
  novel_revise: () => true,
  novel_character: args => ['act', 'rebuild'].includes(actionOf(args, 'list')),
}

export function registerTools(ctx, forge, config, log = () => {}) {
  const disposers = []
  const register = definition => {
    // dsh 把 `parameters` 原样送进模型请求；裸的「参数名 → 规格」字典不是合法的
    // JSON Schema 对象，供应商会整条请求 400（Invalid schema for function …）。
    // 在这里统一补上 type/properties，并把逐参数的 required 提到顶层。
    const { parameters, execute: originalExecute, ...rest } = definition
    const properties = { ...(parameters ?? {}) }
    const required = []
    for (const [key, spec] of Object.entries(properties)) {
      if (spec && typeof spec === 'object' && spec.required === true) {
        required.push(key)
        const { required: _ignored, ...clean } = spec
        properties[key] = clean
      }
    }
    const runnable = TOOL_RUN_WHEN[definition.name]
    const execute = !runnable || !forge?.runs || typeof forge?.resolveBookDir !== 'function' || typeof originalExecute !== 'function'
      ? originalExecute
      : async (args, exec) => {
          if (!runnable(args ?? {})) return await originalExecute(args, exec)
          let dir = null
          try {
            dir = await forge.resolveBookDir(args?.book, exec)
          } catch {
            // 让原工具给作者它自己的报错；这里只是没有可挂靠的书目录，不建 run
            return await originalExecute(args, exec)
          }
          if (!dir) return await originalExecute(args, exec)
          const controller = new AbortController()
          const outerSignal = exec && typeof exec === 'object' ? exec.signal : null
          const onAbort = () => {
            try {
              controller.abort()
            } catch {
              // 已中止
            }
          }
          if (outerSignal?.aborted) controller.abort()
          else outerSignal?.addEventListener?.('abort', onAbort, { once: true })
          const label = TOOL_RUN_LABELS[definition.name] ?? definition.name.replace(/^novel_/, '')
          const run = forge.runs.start({
            bookDir: dir,
            source: 'tool',
            action: definition.name.replace(/^novel_/, ''),
            label,
            controller,
          })
          const scopedExec = { ...(exec && typeof exec === 'object' ? exec : {}), runId: run.id, signal: controller.signal }
          try {
            const result = await originalExecute(args, scopedExec)
            const text = typeof result === 'string' ? result : ''
            const status = text.includes('⛔') ? 'blocked' : text.includes('⏸') ? 'waiting' : 'done'
            forge.runs.finish(run.id, { status, result: { text: text.slice(0, 1500) } })
            return result
          } catch (error) {
            const aborted = controller.signal.aborted || error?.code === 'ABORTED'
            forge.runs.finish(run.id, {
              status: aborted ? 'cancelled' : 'error',
              error: error?.message ?? String(error),
            })
            throw error
          } finally {
            outerSignal?.removeEventListener?.('abort', onAbort)
          }
        }
    disposers.push(ctx.tools.register({
      ...rest,
      ...(execute ? { execute } : {}),
      parameters: { type: 'object', properties, ...(required.length ? { required } : {}) },
      output: textOutput,
    }))
  }
  /** 模型调用的用量要记到书里：exec 上带着书目录，用量钩子据此落 ledger/usage.jsonl。 */
  const withBook = (exec, dir) => {
    if (exec && typeof exec === 'object') {
      try {
        exec.bookDir = dir
      } catch {
        // exec 被冻结时不记账，不影响写作
      }
    }
    // 同时记「这个会话在写哪本书」：系统提示按会话取，不再是一份全局的 lastBook。
    void forge.noteSession?.(exec, dir)
    return exec
  }

  /* ------------------------------------------------------------ 建书 */

  register({
    name: 'novel_scaffold',
    description:
      '新建一本书的工作区。只有一个念头也可以建：把它写进 premise，书名可以先不填（立项后从候选里定）。建完用 novel_autopilot 全自动往下走，或用 novel_ideate 让作者参与立项。',
    parameters: {
      premise: str('作者的点子原话：一句话或一段都行（会原样存成 outline/seed.md，后面每一步都以它为起点）'),
      title: str('书名；没想好就省略，立项后从三个候选里定'),
      genre: str('题材：都市悬疑 / 玄幻 / 科幻 / 历史 …；没想好就省略'),
      style: str('文风：冷峻克制 / 热血爽快 / 细腻抒情 …；没想好就省略'),
      targetWords: int('目标总字数。缺省 150000（中篇）；短篇约 30000，长篇 500000 以上'),
      chapterWords: int('单章目标字数，缺省约 2500'),
      targetChapters: int('全书目标章数；省略时按目标总字数 / 每章字数推算。'),
      lengthPreset: str('字数门预设：standard（标准推荐，默认）/ relaxed（宽松）/ strict（严格）/ custom（自定义）。'),
      minWordsRatio: str('自定义字数下限门比例 0–0.99（0 = 关闭）；不传按预设。'),
      aimMaxRatio: str('自定义理想上限比例 1.00–1.50；不传按预设。'),
      maxWordsRatio: str('自定义硬上限比例：0 = 关闭硬门；> 0 必须大于理想上限且 ≤ 2.00；不传按预设。'),
      mode: str('创作方式：auto 全自动（缺省）| review 审核式（每个关口等作者确认）| cowrite 共写（正文由作者写）'),
      dir: str('自定义书目录（绝对路径）；省略 = <工作区>/novels/<书名>'),
    },
    async execute(args, exec) {
      const premise = String(args.premise ?? '').trim()
      const givenTitle = String(args.title ?? '').trim()
      if (premise.length === 0 && givenTitle.length === 0) throw new Error('至少给一个点子（premise）或书名（title）。')
      const cwd = await forge.workingDirectory(exec)
      const root = join(cwd, config.novelRoot || 'novels')
      const title = givenTitle || `新书-${formatDate().replace(/-/gu, '').slice(2)}-${Date.now().toString(36).slice(-3)}`
      const dir = args.dir && String(args.dir).trim().length > 0 ? String(args.dir).trim() : join(root, slugOf(title))
      if ((await readTextOr(join(dir, 'book.toml'), null)) !== null) throw new Error(`${dir} 已经是一本书了。换个书名，或用 novel_state 看它的进度。`)
      const mode = ['auto', 'review', 'cowrite'].includes(String(args.mode)) ? String(args.mode) : 'auto'
      const defaults = scaffoldDefaults(config)
      const scale = validateScaleInput(args ?? {})
      if (scale.error) throw new Error(scale.error)
      const lengthPolicy = buildLengthPolicy(
        {
          lengthPreset: args.lengthPreset ?? 'standard',
          minWordsRatio: args.minWordsRatio,
          aimMaxRatio: args.aimMaxRatio,
          maxWordsRatio: args.maxWordsRatio,
        },
        null,
      )
      if (lengthPolicy.error) throw new Error(lengthPolicy.error)
      const meta = await scaffoldBook({
        dir,
        title,
        genre: args.genre,
        style: args.style,
        targetWords: scale.values.targetWords ?? defaults.targetWords,
        chapterWords: scale.values.chapterWords ?? defaults.chapterWords,
        chapterCount: scale.values.targetChapters ?? 0,
        batchSize: defaults.batchSize,
        premise,
        mode,
        titlePending: givenTitle.length === 0,
        // 0.74：新书默认可编辑的字数策略（标准 0.85 / 1.15 / 1.35）；老书不追溯。
        lengthPolicy,
      })
      forge.remember(dir, null)
      const lines = [
        `已建书：${givenTitle ? `《${meta.title}》` : '（书名待定，立项后从候选里定）'}`,
        `目录：${dir}`,
        `篇幅：约 ${meta.target_words} 字，${targetChapters(meta)} 章，每章约 ${meta.chapter_words} 字 · 创作方式：${MODE_LABELS[mode]}`,
        `字数门：下限 ${Math.round(lengthPolicy.minRatio * 100)}%（${lengthPolicy.minRatio > 0 ? '拦短稿' : '关闭'}）· 理想上限 ${Math.round(lengthPolicy.aimRatio * 100)}% · 硬上限 ${lengthPolicy.hardRatio > 0 ? `${Math.round(lengthPolicy.hardRatio * 100)}%（拦超长）` : '关闭'}；可用 novel_tune 调整。`,
        premise ? `点子：${premise.slice(0, 120)}` : '',
        '',
        '下一步：',
      ]
      if (mode === 'auto') {
        lines.push('- novel_autopilot({ chapters: 3 })：自动立项、搭蓝图（总纲 / 章位表 / 世界设定与地图）、然后开写。重复调用直到完本。')
        lines.push('- 想让作者参与立项：novel_ideate({ action: "questions" }) 先问几个问题。')
      } else {
        lines.push('- novel_ideate({ action: "questions" })：先问作者几个问题，再给三个方向让他选。')
        lines.push('- 之后每到一个关口，novel_autopilot 会停下来并给出待确认项；作者表态后用 novel_approve 处理。')
      }
      return lines.filter(line => line !== '').join('\n')
    },
  })

  register({
    name: 'novel_list',
    description: '列出能看到的书：工作区 novels/、插件 extraBooks、最近打开过的书（含工作区外的）；返回书名、题材、阶段、已定稿章数。',
    parameters: {},
    async execute(_args, exec) {
      const books = await forge.listBooks(exec)
      if (books.length === 0) return '还没有书。用 novel_scaffold 建第一本：只要一句话的点子就够。'
      const lines = [`共 ${books.length} 本书：`]
      for (const book of books) {
        const state = await collectBook(book.dir)
        const stage = await stageOf(book.dir, state)
        lines.push(`- 《${state.meta.title}》 ${state.meta.genre} · ${stage.label} · ${stage.finalized}/${stage.totalChapters} 章 · ${book.dir}`)
      }
      return lines.join('\n')
    },
  })

  /* ------------------------------------------------------------ 状态 */

  register({
    name: 'novel_state',
    description: '读一本书的当前状态：走到哪个阶段（点子/立项/蓝图/连载/完本）、章节进度、有没有等作者确认的事、体检摘要、下一步该做什么。开工前先看它。',
    parameters: {
      book: str('书目录或 slug；省略 = 当前目录（若是书）或最近一本'),
      detail: str('brief（默认）或 full（体检明细更多）'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      const book = await collectBook(dir, { includeBibleBody: false })
      const stage = await stageOf(dir, book)
      const health = await forge.health(dir)
      const budget = await forge.budgetState(dir)
      const estimate = await estimateRemaining(dir, book)
      const lines = [
        summarizeBook(book),
        '',
        `目录：${dir}`,
        `阶段：${stage.label}（${stage.finalized}/${stage.totalChapters} 章已定稿）· 创作方式：${MODE_LABELS[book.meta.mode] ?? book.meta.mode}`,
      ]
      const parts = stage.parts
      lines.push(`地基：点子 ${mark(parts.seed)} · 故事核 ${mark(parts.idea)} · 总纲 ${mark(parts.master)} · 章位表 ${mark(parts.arc)} · 世界设定 ${mark(parts.world)}`)
      if (budget.max > 0) lines.push(`模型调用：${budget.used}/${budget.max}${budget.exceeded ? '（已到上限）' : budget.near ? '（接近上限）' : ''}`)
      if (estimate.known && estimate.remainingChapters > 0) {
        lines.push(
          `按这本书自己的历史：每章约 ${estimate.callsPerChapter} 次调用；剩下 ${estimate.remainingChapters} 章，` +
            `预计还要 ${estimate.callsRemaining} 次调用。`,
        )
      }
      if (stage.pendingItems.length > 0) {
        lines.push('', `等作者确认（${stage.pendingItems.length}）：`)
        for (const item of stage.pendingItems.slice(0, 8)) lines.push(`- [${item.id}] ${gateLabel(item.gate)} · ${item.title}${item.summary ? `：${item.summary.slice(0, 80)}` : ''}`)
        lines.push('  处理：novel_approve({ id, decision: "approve" | "reject" | "skip", note })')
      }
      lines.push('', healthSummaryLine(health))
      if (health.findings.length > 0) lines.push(formatFindings(health.findings, { limit: args.detail === 'full' ? 30 : 6 }))
      if (stage.stall) {
        lines.push('', `⚠ 第 ${stage.stall.chapter} 章卡住了（自动连载在定稿这一步过不去）：`)
        for (const reason of (stage.stall.reasons ?? []).slice(0, 4)) lines.push(`- ${reason}`)
      }
      lines.push('', `下一步：${stage.next.label}${stage.next.hint ? `（${stage.next.hint}）` : ''}`, `- ${nextToolHint(stage)}`)
      return lines.join('\n')
    },
  })

  /* ------------------------------------------------------------ 立项 */

  register({
    name: 'novel_ideate',
    description:
      '立项：把作者的一个小念头变成故事核。分四步，可以逐步走也可以一步到位——questions 读点子、生成 3–5 个带选项的问题；answer 记下作者的回答；directions 给三个差异明显的方向；choose 按作者选的方向生成故事核（outline/idea.md）。auto 跳过问答直接生成（替作者做的假设会记下来）。show 看当前进度。先把问题原样拿给作者，不要替他回答。',
    parameters: {
      book: str('书目录或 slug'),
      action: str('show（默认）| questions | answer | directions | choose | auto'),
      seed: str('替换点子原话（作者改主意时用）；省略 = 沿用已存的点子'),
      answers: str('action=answer 用：JSON 字符串，键是问题 id，值是作者的回答（选项原文或他自己的话），例如 {"q1":"表是谁送来的","q2":"码头上的人"}。作者说「你定」就传空对象并把 skipped 设为 true'),
      skipped: bool('action=answer 用：作者不想答、让你定'),
      pick: str('action=choose 用：选哪个方向（a / b / c）。作者说都不完全对，就省略 pick，把他想要的写进 note'),
      note: str('action=choose / auto 用：作者的补充或修改意见，会优先满足'),
      instruction: str('action=directions 用：作者对这一轮方向的要求，例如「再黑暗一点」'),
      force: bool('action=questions 用：已经有问题了也重新问一轮'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      withBook(exec, dir)
      const action = String(args.action ?? 'show').toLowerCase()
      if (typeof args.seed === 'string' && args.seed.trim().length > 0) await forge.saveSeed(dir, args.seed)

      if (action === 'questions') {
        const interview = await forge.interview(dir, { exec, force: args.force === true })
        return [
          interview.echo ? `我理解的点子：${interview.echo}` : '',
          '',
          '请把下面的问题原样问作者（可以点选，也可以用自己的话答，或者说「你定」）：',
          ...interview.questions.map(question => `\n[${question.id}] ${question.question}\n${question.options.map((option, index) => `   ${String.fromCharCode(65 + index)}. ${option}`).join('\n')}`),
          '',
          '作者回答后：novel_ideate({ action: "answer", answers: \'{"q1":"…"}\' })，然后 novel_ideate({ action: "directions" })。',
        ]
          .filter(line => line !== '')
          .join('\n')
      }

      if (action === 'answer') {
        let answers = {}
        if (args.answers) {
          try {
            answers = JSON.parse(String(args.answers))
          } catch {
            throw new Error('answers 必须是合法的 JSON 字符串，例如 {"q1":"表是谁送来的"}。')
          }
        }
        const interview = await forge.answerInterview(dir, { answers, skipped: args.skipped === true })
        const done = Object.keys(interview.answers ?? {}).length
        return [`已记下 ${done}/${interview.questions.length} 个回答${interview.skipped ? '（作者让我来定）' : ''}。`, '', '下一步：novel_ideate({ action: "directions" }) 给出三个方向。'].join('\n')
      }

      if (action === 'directions') {
        const pitches = await forge.pitch(dir, { exec, instruction: args.instruction })
        return [
          '三个方向（请原样拿给作者挑；可以混搭，也可以都不要、说他自己想要的）：',
          ...pitches.directions.map(direction =>
            [
              `\n【${direction.id.toUpperCase()}】${direction.title}`,
              `   一句话：${direction.logline}`,
              `   主角：${direction.protagonist}`,
              `   冲突：${direction.conflict}`,
              `   结局：${direction.ending_tone} · 开场：${direction.hook}`,
              direction.feel ? `   读起来：${direction.feel}` : '',
            ]
              .filter(Boolean)
              .join('\n'),
          ),
          '',
          '作者选定后：novel_ideate({ action: "choose", pick: "a", note: "他的补充" })。想换一批：再调一次 directions 并带上 instruction。',
        ].join('\n')
      }

      if (action === 'choose' || action === 'auto') {
        const result =
          action === 'auto'
            ? await forge.writeStoryCore(dir, { auto: true, note: args.note, exec })
            : await forge.chooseDirection(dir, { pick: args.pick, note: args.note, exec })
        const core = result.core
        return [
          `故事核已定：《${result.title}》 · ${result.genre} · ${result.style}`,
          `一句话：${core.logline}`,
          `主题：${core.theme}`,
          `主角：${core.protagonist}`,
          `想要：${core.want} · 阻碍：${core.obstacle}`,
          `结局基调：${core.ending_tone}`,
          core.titles.length > 0 ? `书名候选：${core.titles.map(title => `《${title}》`).join(' / ')}` : '',
          core.assumptions.length > 0 ? `\n替作者做的假设（请念给他听，不同意就改 outline/idea.md 或重新立项）：\n${core.assumptions.map(item => `- ${item}`).join('\n')}` : '',
          '',
          `已写入 ${result.path}`,
          '下一步：novel_autopilot({ chapters: 3 }) 搭蓝图并开写；或 novel_outline({ action: "build" }) 只搭蓝图不写章。',
        ]
          .filter(line => line !== '')
          .join('\n')
      }

      const book = await collectBook(dir)
      const stage = await stageOf(dir, book)
      const lines = [`点子：${book.seed || '（还没有）'}`]
      const interview = stage.ideation.interview
      if (interview) {
        lines.push('', '提问与回答：')
        for (const question of interview.questions) lines.push(`- [${question.id}] ${question.question} → ${interview.answers?.[question.id] ?? '（未答）'}`)
      }
      const pitches = stage.ideation.pitches
      if (pitches) {
        lines.push('', '方向：')
        for (const direction of pitches.directions) lines.push(`- ${direction.id.toUpperCase()} ${direction.title}：${direction.logline}${pitches.chosen === direction.id ? '  ← 已选' : ''}`)
      }
      if (stage.parts.idea) lines.push('', `故事核已定：${book.idea.data.logline}`)
      lines.push('', `下一步：${nextToolHint(stage)}`)
      return lines.join('\n')
    },
  })

  /* ------------------------------------------------------------ 总纲 */

  register({
    name: 'novel_outline',
    description:
      '蓝图：build 把开写前缺的东西一次补齐（故事核 → 总纲 → 章位表 → 世界设定与地图），走到作者确认的关口会停；master 重写三幕总纲；arc 重写章位表（全书分几段、每段必须发生什么、何时收尾）；read 读回总纲与章位表。',
    parameters: {
      book: str('书目录或 slug'),
      action: str('read（默认）| build | master | arc | idea'),
      premise: str('action=idea 时的创意一句话（旧用法；新书建议用 novel_ideate）'),
      instruction: str('额外要求（作者口味、必须包含的元素、要改的地方）'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      withBook(exec, dir)
      const action = String(args.action ?? 'read').toLowerCase()
      if (action === 'read') {
        const book = await collectBook(dir)
        return [
          `《${book.meta.title}》总纲：`,
          '',
          book.master.trim() || '（还没有总纲：novel_outline({ action: "build" }) 一次补齐，或 action: "master" 只写总纲）',
          '',
          '章位表：',
          book.arc
            ? book.arc.segments.map(segment => `- 第${segment.index}段「${segment.name}」ch${pad(segment.from)}–ch${pad(segment.to)}：${segment.state}${segment.must.length > 0 ? `｜必须发生：${segment.must.join('；')}` : ''}`).join('\n')
            : '（还没有章位表）',
        ].join('\n')
      }
      if (action === 'idea') {
        if (!args.premise) throw new Error('action=idea 需要 premise（一句话创意）。')
        const result = await forge.writeIdea(dir, { premise: String(args.premise), instruction: args.instruction, exec })
        return `故事核已写入 ${result.path}\n\n${result.preview ?? ''}\n\n下一步：novel_outline({ action: "build" }) 或 novel_autopilot。`
      }
      if (action === 'build') {
        const steps = []
        const result = await forge.ensureFoundation(dir, { exec, onStep: step => steps.push(step) })
        const lines = steps.map(step => `- ${describeStep(step)}`).filter(line => line !== '- ')
        if (result.ready) {
          lines.unshift(result.skipped === 'started' ? '这本书已经开写了，蓝图不回头重建。要改就用 action: "master" / "arc" 或直接改文件。' : '蓝图已齐：故事核、总纲、章位表、世界设定与地图。')
          lines.push('', '下一步：novel_autopilot({ chapters: 3 }) 开写。')
        } else {
          lines.push('', pausedText(result.wait))
        }
        return lines.join('\n')
      }
      if (action === 'arc') {
        const result = await forge.writeArc(dir, { exec, instruction: args.instruction })
        return [
          `章位表已写入 ${result.path}：全书 ${result.chapters} 章，分 ${result.segments.length} 段。${result.fallback ? '（模型这次没给出可用的章位表，先用三段式顶上，建议重试一次。）' : ''}`,
          ...result.segments.map(segment => `- 第${segment.index}段「${segment.name}」ch${pad(segment.from)}–ch${pad(segment.to)}：${segment.state}`),
          '',
          '之后规划的章纲会按它走。已经规划过的章纲不会自动重排：需要的话用 novel_plan 重新规划那一批。',
        ].join('\n')
      }
      const result = await forge.writeMasterOutline(dir, { instruction: args.instruction, exec })
      return `总纲已写入 ${result.path}（${result.chars} 字）。\n总纲改了之后，建议接着 novel_outline({ action: "arc" }) 让章位表跟上。`
    },
  })

  /* ------------------------------------------------------------ 设定池 */

  register({
    name: 'novel_bible',
    description:
      '设定卡（bible/ 十类：人物 characters / 势力 factions / 地点 locations / 物品 items / 力量体系 power / 世界观 worldview / 时间线 timeline / 关系 relationships / 伏笔 foreshadowings / 情节线 plotlines）。list 列卡片；get 读一张卡；upsert 新建或修改一张卡；generate 生成或补齐整套设定（等同 novel_world build）。国家、门派、公司都算势力；地点卡的 type=region 是地图上的一块板块，其余是板块里的据点。',
    parameters: {
      book: str('书目录或 slug'),
      action: str('list（默认）| get | upsert | generate'),
      kind: str('upsert 用：characters|factions|locations|items|power|worldview|timeline|relationships|foreshadowings|plotlines'),
      id: str('upsert/get 用：资源 id，例如 char.lin-shu、fac.north、loc.old-town'),
      name: str('upsert 用：显示名'),
      fields: str(
        'upsert 用：JSON 字符串。英文键是结构化字段（如 {"importance":"protagonist","faction":"fac.north","location":"loc.old-town"}；地点可写 {"type":"region","terrain":"山地","size":"large","faction":"fac.north","adjacent":["loc.b|山口|步行五日"]}）；中文键是正文小节（如 {"外貌":"…","动机":"…"}）。只会改你给出的键，其余保留',
      ),
      body: str('upsert 用：整篇正文 Markdown（给了就整篇替换正文；一般用 fields 里的中文键分节改更安全）'),
      force: bool('generate 时推倒重做（会先留快照）；默认只补缺的'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      withBook(exec, dir)
      const action = String(args.action ?? 'list').toLowerCase()
      if (action === 'generate') {
        const result = await forge.ensureBible(dir, { force: args.force === true, exec })
        if (result.created === 0) return `设定池已有 ${result.existing ?? 0} 张卡，没有需要补的。要推倒重做：novel_bible({ action: "generate", force: true })（会先留快照）。`
        return [
          `已生成 ${result.created} 张设定卡${result.map ? `，地图 ${result.map.regions} 块板块 / ${result.map.sites} 处据点` : ''}：`,
          ...(result.ids ?? []).slice(0, 40).map(id => `- ${id}`),
          ...(result.warnings ?? []).map(warning => `⚠ ${warning}`),
          '',
          '下一步：novel_autopilot 开写；或 novel_bible({ action: "get", id }) 逐张看、upsert 改。',
        ].join('\n')
      }
      if (action === 'upsert') {
        if (!args.kind || !args.id) throw new Error('upsert 需要 kind 与 id。')
        const folder = String(args.kind)
        if (!BIBLE_KINDS[folder]) throw new Error(`未知的设定卡类型：${folder}（可用：${Object.keys(BIBLE_KINDS).join(' / ')}）`)
        let data = {}
        if (args.fields) {
          try {
            data = JSON.parse(String(args.fields))
          } catch {
            throw new Error('fields 必须是合法 JSON 字符串。')
          }
          if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('fields 必须是一个 JSON 对象。')
        }
        if (args.name) data.name = args.name
        const prefix = BIBLE_KINDS[folder].idPrefix
        const id = String(args.id).startsWith(prefix) ? String(args.id) : `${prefix}${String(args.id)}`
        return await withBookLock(dir, 'upsertCard', async () => {
          if (typeof args.body === 'string' && args.body.length > 0) {
            const result = await writeBibleCard(dir, { kind: folder, id, data, body: args.body })
            return `已写入设定卡 ${result.id} → ${result.path}`
          }
          // 作者手动确认过的卡不再是「待补」
          const result = await upsertCard(dir, folder, { id, ...data, review: data.review ?? '' }, { overwrite: true })
          if (folder === 'locations' || folder === 'factions') await forge.rebuildMap(dir).catch(() => {})
          return `已写入设定卡 ${result.id} → ${result.path}${folder === 'locations' || folder === 'factions' ? '（地图已同步重画）' : ''}`
        })
      }
      if (action === 'get') {
        if (!args.id) throw new Error('get 需要 id。')
        const cards = await readBible(dir, { includeBody: true })
        const card = cards.find(item => item.id === args.id)
        if (!card) throw new Error(`找不到设定卡 ${args.id}。用 novel_bible({ action: "list" }) 看有哪些。`)
        const { id, ...frontmatter } = card.data
        return [`# ${id}`, '', '```json', JSON.stringify({ id, ...frontmatter }, null, 2), '```', '', card.body.trim()].join('\n')
      }
      const cards = await readBible(dir, { includeBody: false })
      if (cards.length === 0) return '设定池是空的：novel_bible({ action: "generate" }) 生成整套设定与地图。'
      const groups = new Map()
      for (const card of cards) {
        if (!groups.has(card.folder)) groups.set(card.folder, [])
        groups.get(card.folder).push(card)
      }
      const nameOf = id => cards.find(card => card.id === id)?.data?.name ?? id
      const lines = [`共 ${cards.length} 张设定卡：`]
      for (const [folder, group] of groups) {
        lines.push(`\n## ${CARD_SCHEMAS[folder]?.label ?? folder}（${group.length}）`)
        for (const card of group) {
          const extras = [
            card.data.importance,
            card.data.status,
            card.data.faction ? `属${nameOf(card.data.faction)}` : '',
            card.data.location ? `在${nameOf(card.data.location)}` : '',
            folder === 'locations' ? (String(card.data.type) === 'region' ? `板块·${card.data.terrain ?? ''}` : card.data.parent ? `位于${nameOf(card.data.parent)}` : '') : '',
            String(card.data.review ?? '') === 'pending' ? '待补' : '',
          ].filter(Boolean)
          lines.push(`- ${card.id} ${card.data.name ?? ''}${extras.length > 0 ? ` · ${extras.join(' · ')}` : ''}`)
        }
      }
      return lines.join('\n')
    },
  })

  /* ------------------------------------------------------------ 世界与地图 */

  register({
    name: 'novel_world',
    description:
      '世界设定与地图。build 三轮生成整套设定（人物/势力/板块/据点 → 规则/物品/大事记 → 邻接/关系/情节线/伏笔）并画出板块地图，已有的不重做、上次没做成的轮次会补；map 重画地图（reseed 换一种布局）；route 查两地之间怎么走、要多久；facts 列出最近写回设定的变更（谁到了哪、东西在谁手里、哪块地盘易主）；undo 撤销其中一条。',
    parameters: {
      book: str('书目录或 slug'),
      action: str('build（默认）| map | route | facts | undo'),
      instruction: str('action=build 用：作者对设定的要求'),
      reseed: bool('action=map 用：换一种布局（作者手动拖过的位置会清掉）'),
      from: str('action=route 用：起点的地点 id（板块或据点）'),
      to: str('action=route 用：终点的地点 id'),
      id: str('action=undo 用：变更记录的 id（从 facts 里看）'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      withBook(exec, dir)
      const action = String(args.action ?? 'build').toLowerCase()
      if (action === 'map') {
        const map = await forge.rebuildMap(dir, { reseed: args.reseed === true })
        if (map.regions === 0) return '还没有板块：先有类型为 region 的地点卡（novel_world build，或 novel_bible upsert 一张 {"type":"region"} 的地点）。'
        return `地图已重画：${map.regions} 块板块 · ${map.sites} 处据点 · ${map.roads} 条通路 → bible/map/map.svg${map.orphanSites > 0 ? `\n有 ${map.orphanSites} 个地点没有指定所在板块（parent），没画上去。` : ''}`
      }
      if (action === 'route') {
        if (!args.from || !args.to) throw new Error('route 需要 from 和 to（地点 id）。')
        const view = await forge.mapView(dir, { from: String(args.from), to: String(args.to) })
        if (!view.route) return '查不了：这两个地点至少有一个不在地图上。'
        if (view.route.unreachable) return '这两地在地图上不相通：没有通路把它们连起来。要么补一条邻接，要么在正文里交代他是怎么过去的。'
        if (view.route.legs.length === 0) return '这两个地点在同一块板块里。'
        return [
          `路线：${view.route.regions.map(region => region.name).join(' → ')}（约 ${formatDays(view.route.days)}）`,
          ...view.route.legs.map(leg => `- ${leg.from} → ${leg.to}：${[leg.via, leg.travel].filter(Boolean).join('，') || '路程未写'}${leg.kind === 'sea' ? '（航线）' : ''}`),
        ].join('\n')
      }
      if (action === 'facts') {
        const facts = (await readFacts(dir)).filter(entry => !entry.undone && !entry.superseded).slice(-20).reverse()
        if (facts.length === 0) return '还没有写回设定的变更。每章定稿后会自动记录。'
        const cards = await readBible(dir, { includeBody: false })
        const nameOf = id => (id ? (cards.find(card => card.id === id)?.data?.name ?? id) : '（无）')
        const fieldName = { location: '所在地', status: '状态', owner: '持有者', faction: '归属' }
        return ['最近的设定变更（新的在前）：', ...facts.map(entry => `- [${entry.id}] 第${entry.chapter}章 · ${nameOf(entry.card)}的${fieldName[entry.field] ?? entry.field}：${entry.field === 'status' ? entry.from || '（无）' : nameOf(entry.from)} → ${entry.field === 'status' ? entry.to : nameOf(entry.to)}`), '', '撤销某一条：novel_world({ action: "undo", id })'].join('\n')
      }
      if (action === 'undo') {
        if (!args.id) throw new Error('undo 需要 id（从 novel_world facts 里看）。')
        const entry = await forge.undoFact(dir, String(args.id))
        return `已撤销：第${entry.chapter}章对 ${entry.card} 的 ${entry.field} 变更，已改回原值。`
      }
      const result = await forge.buildWorld(dir, { exec, instruction: args.instruction, retryFailed: true })
      return [
        result.created > 0 ? `新生成 ${result.created} 张设定卡。` : '设定已经齐了，没有新生成。要推倒重做用 novel_bible({ action: "generate", force: true })。',
        result.map ? `地图：${result.map.regions} 块板块 · ${result.map.sites} 处据点 → bible/map/map.svg` : '',
        ...(result.warnings ?? []).map(warning => `⚠ ${warning}`),
      ]
        .filter(Boolean)
        .join('\n')
    },
  })

  /* ------------------------------------------------------------ 创作方式与确认 */

  register({
    name: 'novel_mode',
    description:
      '创作方式：show 看现在的方式与每个关口；设 mode 切换——auto 全自动（一路写到完本）、review 审核式（立项 / 蓝图 / 世界设定 / 每批章纲 / 每章定稿 / 重大设定变更都停下等作者确认）、cowrite 共写（正文由作者写，墨阁规划、审校、核对设定）。也可以用 gates 逐项改。',
    parameters: {
      book: str('书目录或 slug'),
      mode: str('auto | review | cowrite；省略 = 只看不改'),
      gates: str(`逐项改关口：JSON 字符串，键是 ${APPROVAL_GATES.join(' / ')}，值是 auto / review（draft 还可以是 manual = 作者自己写），例如 {"batch":"review","finalize":"auto"}`),
      maxCalls: int('这本书的模型调用上限（0 = 不限）。到上限会停下等作者决定'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      let gates
      if (args.gates) {
        try {
          gates = JSON.parse(String(args.gates))
        } catch {
          throw new Error('gates 必须是合法 JSON 字符串，例如 {"batch":"review"}。')
        }
      }
      const changed = args.mode !== undefined || gates !== undefined
      const writesBudget = args.maxCalls !== undefined && Number(args.maxCalls) >= 0
      const result = changed || writesBudget
        ? await withBookLock(dir, 'setMode', async () => {
            const changedMode = changed ? await forge.setMode(dir, { mode: args.mode === undefined ? undefined : String(args.mode), gates }) : null
            if (writesBudget) {
              const meta = await readBookMeta(dir)
              meta.budget = { ...(meta.budget ?? {}), max_calls: Math.round(Number(args.maxCalls)) }
              await writeBookMeta(dir, meta)
            }
            return changedMode
          })
        : null
      const meta = await readBookMeta(dir)
      const budget = await forge.budgetState(dir)
      return [
        `《${meta.title}》创作方式：${MODE_LABELS[meta.mode] ?? meta.mode}${changed ? '（已更新）' : ''}`,
        ...APPROVAL_GATES.map(gate => `- ${gateLabel(gate)}：${GATE_VALUE_LABELS[meta.approval[gate]] ?? '自动'}`),
        `模型调用：已用 ${budget.used} 次${budget.max > 0 ? ` / 上限 ${budget.max}` : '（不设上限）'}`,
        result && result.released > 0 ? `改成自动的关口上原先挂着 ${result.released} 条待确认，已放行。` : '',
      ]
        .filter(Boolean)
        .join('\n')
    },
  })

  register({
    name: 'novel_approve',
    description:
      '处理待确认项（审核式 / 共写下，流水线走到关口会停下来登记一条）。list 列出等作者表态的事；approve 采用（作者想先改就让他改完文件再采用）；reject 打回重做，必须带 note 说明要怎么改；skip 这次不看、照原样继续。定稿类的确认一采用就立刻定稿。作者没有明确表态之前不要替他 approve。',
    parameters: {
      book: str('书目录或 slug'),
      action: str('list（默认）| approve | reject | skip'),
      id: str('待确认项的 id（list 里方括号中的那串）；只有一条待确认时可以省略'),
      note: str('reject 时必填：作者的修改意见，重做时会带上'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      withBook(exec, dir)
      const action = String(args.action ?? 'list').toLowerCase()
      const open = await listPending(dir)
      if (action === 'list') {
        if (open.length === 0) return '没有等确认的事。继续用 novel_autopilot 往下走。'
        return [
          `等作者确认（${open.length}）：`,
          ...open.map(item => [`\n[${item.id}] ${gateLabel(item.gate)} · ${item.title}`, item.summary ? `   ${item.summary}` : '', item.files?.length > 0 ? `   文件：${item.files.slice(0, 6).join('、')}` : ''].filter(Boolean).join('\n')),
          '',
          '把内容拿给作者看，等他表态后：novel_approve({ action: "approve" | "reject" | "skip", id, note })。',
        ].join('\n')
      }
      if (!['approve', 'reject', 'skip'].includes(action)) throw new Error(`未知的 action：${action}（可用：list / approve / reject / skip）`)
      let id = String(args.id ?? '').trim()
      if (id.length === 0) {
        if (open.length === 1) id = open[0].id
        else throw new Error(open.length === 0 ? '没有等确认的事。' : `有 ${open.length} 条待确认，请用 id 指明处理哪一条（先 novel_approve list）。`)
      }
      const result = await forge.approve(dir, id, { decision: action, note: args.note, exec })
      const item = result.item
      const lines = [`已${action === 'approve' ? '采用' : action === 'reject' ? '打回' : '跳过'}：${gateLabel(item.gate)} · ${item.title}`]
      if (result.effect?.finalized) lines.push(`第 ${result.effect.finalized} 章已定稿（${result.effect.words} 字）。${result.effect.done ? '全书完本。' : ''}`)
      if (result.effect && result.effect.finalized === false) lines.push('没能定稿：', ...(result.effect.reasons ?? []).map(reason => `- ${reason}`), '稿子在确认之后变过了；再跑一次 novel_autopilot 会重新审校、重新问。')
      if (result.effect?.applied !== undefined) lines.push(`${result.effect.applied} 处设定变更已写回卡片。`)
      if (result.effect?.mindsError || result.effect?.stagedError) {
        lines.push(`角色视界/派生数据没有全部完成：${result.effect.mindsError || result.effect.stagedError}。`)
        lines.push('已记入定稿后维护待补；下一次 novel_autopilot / 自动续写会重试提交（不会重新调用事实提取模型）。')
      }
      const rest = await listPending(dir)
      lines.push('', rest.length > 0 ? `还有 ${rest.length} 条待确认（novel_approve list）。` : action === 'reject' ? '下一步：novel_autopilot 会按意见重做，做完再来问。' : '下一步：novel_autopilot 继续。')
      return lines.join('\n')
    },
  })

  /* ------------------------------------------------------------ 章纲 */

  register({
    name: 'novel_plan',
    description:
      '规划章纲（默认一整批 = book.toml 的 batch.size 章，不会超过全书目标章数）：规划器会拿到这一批在章位表里的位置、全书前情与作者的转向要求；章号范围由代码钉死，产出写入 chapters/.chNNN/outline.md 与批次卡。已定稿的章不会被改写。',
    parameters: {
      book: str('书目录或 slug'),
      from: int('起始章号；省略 = 下一章'),
      to: int('结束章号；省略 = from + batch.size - 1'),
      instruction: str('规划要求（节奏、必须发生的事件、作者偏好）'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      withBook(exec, dir)
      const book = await collectBook(dir)
      const total = targetChapters(book.meta)
      const from = Number(args.from) > 0 ? Number(args.from) : nextChapterNumber(book)
      const size = Number(book.meta.batch?.size) || 5
      const to = Number(args.to) > 0 ? Number(args.to) : Math.max(from, Math.min(from + size - 1, total))
      if (to < from) throw new Error('to 必须 ≥ from。')
      const result = await forge.planChapters(dir, { from, to, instruction: args.instruction, exec })
      return [
        `已规划 ${result.batch}：ch${pad(from)}–ch${pad(to)}${to > total ? `（注意：超出了全书目标 ${total} 章）` : ''}`,
        ...result.chapters.map(chapter => `- ch${pad(chapter.n)} ${chapter.title}`),
        result.newCards.length > 0 ? `新登记的待补设定卡：${result.newCards.join('、')}` : '',
        result.steerUsed > 0 ? `采纳了作者的 ${result.steerUsed} 条转向要求。` : '',
        '',
        `下一步：novel_write({ chapter: ${from} }) 或 novel_autopilot({ chapters: ${Math.min(to - from + 1, config.maxChaptersPerCall)} })。`,
      ]
        .filter(line => line !== '')
        .join('\n')
    },
  })

  /* ------------------------------------------------------------ 写章 */

  register({
    name: 'novel_write',
    description:
'写一章草稿并存成新版本（旧版本不丢）：自动装配写前背包（本书指南针 + 章纲 + 出场设定卡 + 上一章结尾 + 前情 + 文风基准 + 红线），并做确定性行文扫描。自动写的初稿低于字数硬门时会先自动补一次（记录 ledger/expand.jsonl），仍短就留给审校/返修；作者自己写了正文就放进 text：原样保存，不自动补，不调用模型。写完要审校（novel_review）才能定稿。',
    parameters: {
      book: str('书目录或 slug'),
      chapter: int('章号；省略 = 下一章'),
      instruction: str('这一章的额外要求（作者临时口味；重写时写清往哪个方向改）'),
      targetWords: int('本章目标字数；省略 = book.toml 的 chapter_words'),
      text: str('作者自己写的正文（Markdown）。给了就把它存成这一章的新版本，不让模型写'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      withBook(exec, dir)
      const book = await collectBook(dir)
      const n = Number(args.chapter) > 0 ? Number(args.chapter) : nextChapterNumber(book)
      if (typeof args.text === 'string' && args.text.trim().length > 0) {
        const saved = await forge.saveDraft(dir, n, args.text, { targetWords: args.targetWords })
        return [
          saved.unchanged ? `ch${pad(n)} 的内容和最新版本一样，没有产生新版本。` : `已保存作者的稿子：ch${pad(n)} → ${saved.path}（${saved.words} 字，${saved.version}）`,
          scanLine(saved.scan),
          ...saved.scan.issues.map(item => `- [${item.severity}] ${item.message}`),
          '',
          `下一步：novel_review({ chapter: ${n} }) 审校 → novel_finalize({ chapter: ${n} })。`,
        ].join('\n')
      }
      const result = await forge.writeChapter(dir, n, { instruction: args.instruction, targetWords: args.targetWords, exec })
      return [
        `已写 ch${pad(result.n)} 《${result.title}》 → ${result.path}`,
        `字数 ${result.words} / 目标 ${result.targetWords}`,
        scanLine(result.scan),
        ...result.scan.issues.map(item => `- [${item.severity}] ${item.message}`),
        '',
        `下一步：novel_review({ chapter: ${result.n} }) → novel_finalize({ chapter: ${result.n} })；或 novel_autopilot 自动串起来。`,
      ].join('\n')
    },
  })

  /* ------------------------------------------------------------ 审校 */

  register({
    name: 'novel_review',
    description:
      '审校一章的最新版本：按设定一致 / 接缝 / 行文 / 节奏 / 前后衔接五维判定，报告落 ledger/review-*.md。报告只对它审过的那一版有效——稿子改过就要重审，否则定稿会被拦。',
    parameters: {
      book: str('书目录或 slug'),
      chapter: int('章号；省略 = 最近有草稿的一章'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      withBook(exec, dir)
      const book = await collectBook(dir)
      const n = Number(args.chapter) > 0 ? Number(args.chapter) : latestDrafted(book)
      if (!n) throw new Error('还没有可审的章。先 novel_write。')
      const report = await forge.reviewChapter(dir, n, { exec })
      const blocked = report.overall === 'blocked'
      return [
        `审校 ch${pad(n)}（${report.version}）：**${report.overall === 'pass' ? '通过' : report.overall === 'warn' ? '通过，有提醒' : '没有通过'}**`,
        `维度：${Object.entries(report.verdicts).map(([key, value]) => `${VERDICT_LABELS[key] ?? key}=${value}`).join(' · ')}`,
        report.issues.length > 0 ? '\n问题：' : '',
        ...report.issues.map(item => `- [${item.severity}] ${item.where ? `「${item.where}」` : ''}${item.problem}${item.fix ? ` → ${item.fix}` : ''}`),
        report.highlights.length > 0 ? `\n亮点：${report.highlights.join('；')}` : '',
        '',
        `报告已落盘：${report.path ?? '（未落盘）'}`,
        blocked ? `下一步：novel_revise({ chapter: ${n} }) 按清单在原稿上修（不重写）。` : `下一步：novel_finalize({ chapter: ${n} })。`,
      ]
        .filter(Boolean)
        .join('\n')
    },
  })

  /* ------------------------------------------------------------ 定稿 */

  register({
    name: 'novel_finalize',
    description:
'定稿一章：把最新版本写成 main.md。要过四道门——字数硬门（新书默认每章至少到本章目标 85%；可用 novel_tune minWordsRatio 调低或设 "0" 关闭）、行文硬门、有章纲、这一版被审校过且没有不通过项；force 可越过。定稿后自动回写：出场索引、设定变更（谁到了哪、东西在谁手里）、整批完成时的前情摘要、最后一章时的完本标记。调用它就是作者决定定稿，所以不再走确认关口。',
    parameters: {
      book: str('书目录或 slug'),
      chapter: int('章号；省略 = 最近有草稿的一章'),
      version: str('指定版本，如 v2；省略 = 最新版本'),
      skipReview: bool('这一次不要求模型审校，只过确定性的门（作者明确说不用审时才用）'),
      force: bool('越过全部门禁强制定稿（会留痕，不推荐）'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      withBook(exec, dir)
      const book = await collectBook(dir)
      const n = Number(args.chapter) > 0 ? Number(args.chapter) : latestDrafted(book)
      if (!n) throw new Error('还没有可定稿的章。先 novel_write。')
      const result = await forge.finalizeAndRecord(dir, n, { version: args.version, force: args.force === true, skipReview: args.skipReview === true, exec })
      if (!result.ok) {
        return [
          `ch${pad(n)} 不能定稿，原因：`,
          ...result.reasons.map(reason => `- ${reason}`),
          '',
          result.needsReview ? `修法：novel_review({ chapter: ${n} }) 审校这一版，再定稿。` : `修法：novel_revise({ chapter: ${n} }) 按审校清单在原稿上修；行文红线的问题也可以让它一并修掉。`,
        ].join('\n')
      }
      if (result.already) return `ch${pad(n)} 已经是定稿，没有更新的版本可定。`
      const after = result.after ?? {}
      return [
        `ch${pad(n)} 已定稿 → chapters/.ch${pad(n)}/main.md（${result.words} 字，采用 ${result.version}${result.refinalized ? '，替换了之前的定稿' : ''}）`,
        result.writeback.appeared.length > 0 ? `回填出场：${result.writeback.appeared.join('、')}` : '',
        result.writeback.resolved?.length > 0 ? `标记回收伏笔：${result.writeback.resolved.join('、')}` : '',
        result.writeback.unresolved?.length > 0 ? `章纲计划回收、但正文未确认伏笔出场：${result.writeback.unresolved.join('、')}（未标记已回收）` : '',
        after.facts ? describeFacts(after.facts) : '',
        after.factsError ? `设定回写这次没做成（${after.factsError}），不影响定稿。` : '',
        after.mindsError ? `角色视界这次没写成（${after.mindsError}）；会在下次运行时补做，不影响定稿。` : '',
        after.rolling ? `这一批写完了：前情摘要已更新到 ch${pad(after.rolling)}。` : '',
        after.rollingError ? `前情摘要/滚动摘要这次没写成（${after.rollingError}）；已留在维护待补，下次运行会重试。` : '',
        result.forcedReasons ? `⚠ 强制定稿，未修项：${result.forcedReasons.join('；')}` : '',
        '',
        after.done ? '全书完本。下一步：novel_health 做一次完本体检，然后 novel_export 导出。' : '下一步：继续写下一章，或 novel_autopilot 批量推进。',
      ]
        .filter(Boolean)
        .join('\n')
    },
  })

  /* ---------------------------------------------------------- 自动连载 */

  register({
    name: 'novel_autopilot',
    description:
      '自动往下走：缺地基就先补（故事核 → 总纲 → 章位表 → 世界设定与地图），然后规划 → 写 → 审校 → 返修 → 定稿 → 回写设定，一次推进 N 章（上限见插件配置 maxChaptersPerCall，默认 3）。三种结果：正常推进；⛔ 被门禁或故障拦住（按原因处理后重跑，已完成的不会重做）；⏸ 走到要作者确认的关口（把内容拿给作者，用 novel_approve 处理后再调用）。要写完整本书就重复调用，直到返回「全书完本」。',
    parameters: {
      book: str('书目录或 slug'),
      chapters: int('本次推进几章（默认 1，最多 maxChaptersPerCall）', { required: true }),
      instruction: str('总体要求（全书口吻 / 这一批的特别要求）'),
      force: bool('越过定稿门禁（不推荐）'),
      skipReview: bool('跳过模型审校，只留确定性的门（省时间；质量由作者自己把关时才用）'),
      holdFinalize: bool('这次先别定稿：写好并通过审校后停在定稿前，只留草稿、不写进正文；下次不设它就会定稿'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      withBook(exec, dir)
      const onStep = exec?.runId && forge.runs?.step
        ? step => forge.runs.step(exec.runId, { ...step, text: describeStep(step) || undefined, at: Date.now() })
        : undefined
      const result = await forge.autopilot(dir, {
        chapters: args.chapters,
        instruction: args.instruction,
        force: args.force === true,
        skipReview: args.skipReview === true,
        holdFinalize: args.holdFinalize === true,
        exec,
        ...(onStep ? { onStep } : {}),
      })
      const lines = [`本次定稿 ${result.wrote} 章 · 全书 ${result.finalizedTotal}/${result.totalChapters} 章${result.complete ? ' · 全书完本' : ` · 下一章 ch${pad(result.nextChapter)}`}`, '']
      for (const step of result.steps) {
        const text = describeStep(step)
        if (text) lines.push(`- ${text}`)
      }
      if (result.blocked) {
        lines.push('', `⛔ 停在${PHASE_LABELS[result.blocked.phase] ?? result.blocked.phase}${result.blocked.chapter ? `（第 ${result.blocked.chapter} 章）` : ''}：`)
        if (result.blocked.message) lines.push(`- ${result.blocked.message}`)
        for (const reason of result.blocked.reasons ?? []) lines.push(`- ${reason}`)
        lines.push('', blockedAdvice(result.blocked))
      } else if (result.paused) {
        lines.push('', pausedText(result.paused))
      } else if (result.complete) {
        lines.push('', '全书完本。下一步：novel_health 做一次完本体检（伏笔是否都收了），然后 novel_export 导出（md 留档，epub 进阅读器）。')
      } else {
        lines.push('', `下一步：再次调用 novel_autopilot({ chapters: ${args.chapters} }) 继续。`)
      }
      if (result.health.findings.length > 0) {
        lines.push('', '体检提醒：', formatFindings(result.health.findings, { limit: 5 }))
      }
      return lines.join('\n')
    },
  })

  /* ------------------------------------------------------------ 返修 */

  register({
    name: 'novel_revise',
    description:
      '按最近一次审校报告返修一章：把要改的问题逐条变成清单 → 在原稿上定向修改（不重写、不缩水，产生新版本，旧版不丢）→ 重审 → 通过后定稿（审核式下改为登记一条待确认）。审校不过时首选它；也可以只带 instruction 让它按作者的意见改。已经定稿的章同样可以返修。',
    parameters: {
      book: str('书目录或 slug'),
      chapter: int('章号；省略 = 最近有草稿的一章'),
      instruction: str('审校清单之外，作者额外要求（例如「结尾多写一个动作」）'),
      autoFinalize: bool('重审通过后自动定稿（默认 true）'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      withBook(exec, dir)
      const book = await collectBook(dir)
      const n = Number(args.chapter) > 0 ? Number(args.chapter) : latestDrafted(book)
      if (!n) throw new Error('还没有可返修的章。先 novel_write。')
      const result = await forge.reviseChapter(dir, n, {
        extraInstruction: args.instruction,
        autoFinalize: args.autoFinalize !== false,
        exec,
      })
      if (!result.ok) return `ch${pad(n)} 没有返修：${result.reason}`
      const lines = [
        `ch${pad(n)} 已返修：${result.fixed} 条问题 → 新版本 ${result.version}（${result.sizing}）`,
        `重审结论：**${result.review === 'pass' ? '通过' : result.review === 'warn' ? '通过，有提醒' : '没有通过'}**（${Object.entries(result.verdicts).map(([key, value]) => `${VERDICT_LABELS[key] ?? key}=${value}`).join(' · ')}）`,
        scanLine(result.scan),
      ]
      if (result.finalize?.ok) lines.push(`已定稿（${result.finalize.words} 字）。`)
      else if (result.finalize?.waiting) lines.push('已登记一条定稿待确认：把这一版拿给作者看，等他表态后 novel_approve。')
      else if (result.finalize?.reasons) {
        lines.push('未定稿：')
        for (const reason of result.finalize.reasons) lines.push(`- ${reason}`)
        lines.push('', `可以再跑一次 novel_revise({ chapter: ${n} }) 针对新问题继续修。`)
      }
      return lines.join('\n')
    },
  })

  /* ------------------------------------------------------------ 体检 */

  register({
    name: 'novel_health',
    description: '全书体检（不调用模型）：章号连续性、章纲缺项、全书字数不足、资源账本告警（伏笔超期、重要人物长期没出场、情节线断线）、跨章疲软、文风漂移，以及设定连续性（人物是否跨了不相通的地方、已故人物是否又出场）。',
    parameters: {
      book: str('书目录或 slug'),
      limit: int('最多列几条（默认 15）'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      const health = await forge.health(dir)
      const book = await collectBook(dir)
      const lines = [
        `《${book.meta.title}》${healthSummaryLine(health)}`,
        `章节 ${health.stats.chapters} · 定稿 ${health.stats.finalized} · 设定卡 ${health.stats.cards}`,
        `分组：章纲 ${health.group.outline} · 账本 ${health.group.ledger} · 疲软 ${health.group.pulse} · 文风 ${health.group.style} · 设定连续性 ${health.group.continuity ?? 0}`,
        '',
        formatFindings(health.findings, { limit: Number(args.limit) > 0 ? Number(args.limit) : 15 }),
      ]
      return lines.join('\n')
    },
  })

  /* ------------------------------------------------------------ 导出 */

  /* ------------------------------------------------------------ 读 */

  register({
    name: 'novel_read',
    description: '读这本书：不带参数给目录（每章标题与状态）；给 chapter 读那一章的正文、章纲与审校结论；给 query 搜全书（设定卡的名字 / 别名 / id / 正文小节，以及正文里提到它的章——回答「谁是沈迟」「那个驿站叫啥」「这块表前面哪章出现过」时用）。作者问「写了什么」时先调它，别去读文件。',
    parameters: {
      book: str('书目录或 slug'),
      chapter: int('要读第几章；省略表示不读正文'),
      query: str('搜全书的关键词：人名、地名、物品名，或者正文里的半句话'),
      range: str('章号范围，例如 3-5（读一小段连续章节）'),
      limit: int('最多返回多少字（默认 4000）'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      // 带上设定卡的正文小节：搜到人时要能读到「外貌 / 动机」这些
      const book = await collectBook(dir, { includeVersionText: false, includeBibleBody: true })
      const limit = Number(args.limit) > 0 ? Number(args.limit) : 4000
      const lines = []

      const query = String(args.query ?? '').trim()
      if (query.length > 0) {
        const cards = book.bible ?? []
        const keyword = query.toLowerCase()
        const hits = cards.filter(card => {
          const names = [String(card.id ?? ''), String(card.data?.name ?? ''), ...(Array.isArray(card.data?.aliases) ? card.data.aliases.map(String) : [])]
          return names.some(name => name.toLowerCase().includes(keyword))
        })
        lines.push(`在设定里搜「${query}」：${hits.length} 张卡`)
        const KIND = { characters: '人物', factions: '势力', locations: '地点', items: '物品', power: '力量体系', worldview: '世界观', timeline: '时间线', relationships: '关系', foreshadowings: '伏笔', plotlines: '情节线' }
        for (const card of hits.slice(0, 12)) {
          const kind = KIND[card.folder] ?? card.folder
          const aliases = Array.isArray(card.data?.aliases) && card.data.aliases.length > 0 ? `（又名 ${card.data.aliases.join('、')}）` : ''
          const facts = [card.data?.role, card.data?.status, card.data?.location, card.data?.owner].filter(Boolean).join(' · ')
          lines.push(`- [${kind}] ${card.data?.name ?? card.id}${aliases} — ${card.id}${facts ? ` · ${facts}` : ''}`)
        }
        if (hits.length === 0) lines.push('- 没有匹配的卡。可以换个叫法再搜，或者用 novel_bible 列全部。')
        // 命中的卡把他的正文小节也带上（最多两张、每张 700 字）：智能体要「按人物答」时需要这一层
        const detail = String(args.detail ?? '').toLowerCase() !== 'none'
        if (detail && hits.length > 0) {
          for (const card of hits.slice(0, 2)) {
            lines.push('', `### ${card.data?.name ?? card.id} 的正文小节`)
            const body = String(card.body ?? '').trim()
            if (body.length === 0) lines.push('（这张卡还没有写过正文小节）')
            else lines.push(body.length > 700 ? `${body.slice(0, 700)}\n…（还有 ${body.length - 700} 字）` : body)
          }
        }
        // 正文里也搜一遍：作者常问「这话前面是不是说过」，只搜设定卡答不了这一问
        const found = await findInBook(book, query, { limit: 8 })
        if (found.chapters.length > 0) {
          lines.push('', `正文里出现「${query}」的章：${found.total - found.cards.length} 章`)
          for (const hit of found.chapters) {
            const state = hit.status === 'final' ? '' : '（未定稿）'
            lines.push(`- 第${hit.n}章「${hit.title || '未命名'}」${state}${hit.hits > 1 ? ` · ${hit.hits} 处` : ''}${hit.snippet ? `：${hit.snippet}` : ''}`)
          }
          if (found.truncated) lines.push('- （只列了前几章，要读正文就 novel_read({ chapter })）')
        }
        return lines.join('\n')
      }

      const wanted = []
      const one = Number(args.chapter)
      if (Number.isInteger(one) && one > 0) wanted.push(one)
      const range = String(args.range ?? '').trim()
      if (/^\d+\s*[-–—~]\s*\d+$/u.test(range)) {
        const [from, to] = range.split(/[-–—~]/u).map(item => Number(item.trim()))
        for (let n = Math.max(1, from); n <= Math.min(to, from + 5); n += 1) wanted.push(n)
      }

      if (wanted.length === 0) {
        lines.push(`《${book.meta.title}》 · ${book.chapters.length} 章 · 定稿 ${finalizedCount(book)}`)
        for (const chapter of book.chapters) {
          const state = chapter.hasMain ? '定稿' : chapter.versions.length > 0 ? '有草稿' : chapter.outline ? '只有章纲' : '还没规划'
          lines.push(`- 第${chapter.n}章「${chapter.title ?? '未命名'}」${state}${chapter.words > 0 ? ` · ${chapter.words} 字` : ''}${chapter.outline?.seam_close ? ` · 收在：${String(chapter.outline.seam_close).slice(0, 40)}` : ''}`)
        }
        lines.push('', '要看正文就传 chapter（或 range）；要查人就传 query。')
        return lines.join('\n')
      }

      const sets = []
      for (const n of wanted) {
        const chapter = book.chapters.find(item => item.n === n)
        if (!chapter) {
          lines.push(`第 ${n} 章还没有规划。`)
          continue
        }
        const full = await readChapterSet(dir, n, { includeVersionText: true })
        const candidate = candidateOf(full)
        const body = String(candidate?.text ?? full.mainText ?? '')
        lines.push(`## 第 ${n} 章「${chapter.title ?? '未命名'}」`)
        if (chapter.outline) {
          lines.push(`章纲：${chapter.outline.seam_open ?? '—'} → ${chapter.outline.seam_close ?? '—'}`)
        }
        const review = await forge.readLatestReview(dir, n).catch(() => null)
        if (review) lines.push(`审校：${review.overall}${(review.issues ?? []).length > 0 ? ` · ${review.issues.length} 条意见` : ''}`)
        lines.push('')
        if (body.trim().length === 0) {
          lines.push('（还没有正文）')
        } else {
          const chars = body.replace(/\s+/gu, '').length
          lines.push(body.length > limit ? `${body.slice(0, limit)}\n\n……（这一章 ${chars} 字，这里只给了前 ${limit} 字的开头；要全文让他自己打开看）` : body)
        }
        lines.push('')
        sets.push(n)
      }
      lines.push(`（读了第 ${sets.join('、')} 章）`)
      return lines.join('\n')
    },
  })

  /* ------------------------------------------------------------ 角色视界 */

  register({
    name: 'novel_character',
    description:
      '角色私有视界（角色心智）：每个角色只保存自己的时间线——亲历/得知了什么、误以为什么、此刻想要什么、打算怎么做。角色视界由 character_minds 总开关控制：关闭后不读已整理视界也不在定稿后更新；开启后写章/审校/规划/返修读取视界，定稿后由事实回写自动整理（可独立于 facts_writeback；facts 关、视界开时只整理视界；两者都关则不调用回写模型）。action=list 列人物与私有进展；show/view 看某角色截至某章的主观视界与认知边界（谁还不知道谁的秘密）；update 由作者补充/修正目标、打算、认知；act 是按需角色代理：只带该角色自己的卡与视界，加上你给的一幕见闻，回答他此刻会怎么想、怎么说、怎么做（不写盘，进运行记录，消耗本书调用预算）；rebuild 把已定稿章逐章整理成角色私有时间线（旧书补建，每章一次模型整理，不覆盖作者手填）。不要让角色知道别的角色的私有视界或未来真相。',
    parameters: {
      book: str('书目录或 slug'),
      action: str('list（默认）| show/view | update | act'),
      character: str('人物 id，例如 char.shen'),
      chapter: int('截至/保存到第几章；省略 = 最新定稿章（update 无定稿章时用第 1 章）'),
      scene: str('act 用：此刻该角色能感知到的场景与见闻；只写他能看到、听到、被告知的事，不要写别人的内心'),
      question: str('act 用：想让角色回答或决定什么'),
      goal: str('update 用：此刻目标'),
      plan: str('update 用：眼下打算'),
      emotion: str('update 用：此刻心绪'),
      learned: str('update 用：新知道的事，一行一条'),
      suspects: str('update 用：正在怀疑的事，一行一条'),
      misbeliefs: str('update 用：误以为的事，一行一条'),
      note: str('update 用：备注'),
      from: int('rebuild 用：从第几章开始整理（默认 1）'),
      to: int('rebuild 用：整理到第几章（默认最新定稿章）'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      withBook(exec, dir)
      const book = await collectBook(dir, { includeBibleBody: true })
      const action = actionOf(args, 'list')
      if (!['list', 'show', 'view', 'update', 'act', 'rebuild'].includes(action)) throw new Error(`不认识的 action：${action}（可用 list / show / update / act / rebuild）`)
      const chapter = Number(args.chapter) > 0 ? Number(args.chapter) : undefined
      if (action === 'rebuild') {
        const result = await forge.rebuildCharacterMinds(dir, {
          from: Number(args.from) > 0 ? Number(args.from) : 1,
          to: Number(args.to) > 0 ? Number(args.to) : undefined,
          exec,
        })
        return `已按已定稿章整理角色视界：处理 ${result.chapters} 章，更新 ${result.updated} 人次（ch${pad(result.from)}–ch${pad(result.to)}）。作者手填的章不会被覆盖。下一步：novel_character({ action: "list" }) 看各人的私有进展。`
      }
      if (action === 'update') {
        const id = String(args.character ?? '').trim()
        if (id.length === 0) throw new Error('update 要指定 character（人物 id）。')
        const latest = (await loadMindRoster(dir, book)).latestFinalized
        const at = chapter ?? (latest || 1)
        await saveMindEntry(dir, id, {
          chapter: at,
          goal: args.goal,
          plan: args.plan,
          emotion: args.emotion,
          learned: args.learned,
          suspects: args.suspects,
          misbeliefs: args.misbeliefs,
          note: args.note,
        })
        const fresh = await loadMindRoster(dir, book, { chapter: at })
        const view = fresh.minds.find(item => item.id === id)
        return [`已保存《${book.meta.title}》第 ${at} 章的 ${view?.name ?? id} 私有视界（作者手填，自动回写不会覆盖）。`, '', formatMindView(view), '', '下一步：novel_character({ action: "act", character, scene }) 可按这份视界演一幕。'].join('\n')
      }
      const roster = await loadMindRoster(dir, book, { chapter })
      const id = String(args.character ?? '').trim()
      if (action === 'act') {
        if (id.length === 0) throw new Error('act 要指定 character（人物 id）。')
        const scene = String(args.scene ?? '').trim()
        if (scene.length === 0) throw new Error('act 要给 scene：这个角色此刻能看到、听到、知道什么。')
        const result = await performCharacterAct({
          llm: forge.llm,
          dir,
          book,
          id,
          chapter: roster.chapter,
          throughChapter: roster.chapter,
          scene,
          question: String(args.question ?? '').trim(),
          target: forge.targetFor(book.meta, 'writer'),
          exec,
        })
        return formatActResult(result)
      }
      if (id.length === 0 || action === 'list') {
        const lines = [`《${book.meta.title}》角色视界 · 共 ${roster.minds.length} 人` + (roster.latestFinalized > 0 ? ` · 最新定稿 ch${pad(roster.latestFinalized)}` : ' · 还没有定稿章') + `（查看截至 ch${pad(roster.chapter)}）`]
        for (const mind of roster.minds) {
          const role = roleText(mind.importance)
          const bits = [mind.goal ? `目标：${mind.goal}` : '', mind.plan ? `打算：${mind.plan}` : '', mind.hasState ? `私有记录 ${mind.timeline.length} 章` : '尚无私有记录'].filter(Boolean)
          lines.push(`- ${mind.name}（${mind.id} · ${role}）：${bits.join(' · ')}`)
        }
        if (roster.minds.length > 0) {
          lines.push('', '下一步：novel_character({ action: "show", character: "char.xxx" }) 看一个人的时间线与认知边界；角色定稿后会自动更新。')
        } else {
          lines.push('还没有人物卡：先 novel_bible({ action: "generate" }) 或 novel_bible({ action: "upsert", kind: "characters", id: "char.xxx", name: "名字" })。')
        }
        return lines.join('\n')
      }
      const view = roster.minds.find(item => item.id === id)
      if (!view) throw new Error(`找不到这个人物：${id}。先 novel_character({ action: "list" }) 看全部人物。`)
      return [formatMindView(view), '', '下一步：角色会按这份视界行动；定稿后由事实回写更新（作者手填的章优先）。'].join('\n')
    },
  })

  register({
    name: 'novel_export',
    description: '导出成书（只导出已定稿章）：md / txt / epub，写到 <书>/export/ 下。epub 带封面、扉页与目录，能直接进阅读器。',
    parameters: {
      book: str('书目录或 slug'),
      format: str('md（默认）| txt | epub'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      const book = await collectBook(dir, { includeVersionText: false })
      const result = await exportBook(book, { format: args.format ?? 'md' })
      const size = result.bytes ? ` · ${Math.max(1, Math.round(result.bytes / 1024))} KB` : ''
      return `已导出：${result.path}\n定稿 ${result.chapters} 章 · 约 ${result.words} 字 · 格式 ${result.format}${size}`
    },
  })

  /* ------------------------------------------------------------ 微调 */

  register({
    name: 'novel_tune',
    description:
      '微调一本书的写作参数（写进 book.toml，下次写章立即生效）：文风、题材、总字数、每章字数、目标章数、批次大小、写手温度、万能副词预算、字数门（下限/理想上限/硬上限，预设或自定义）；steer 记一条「接下来我想…」的转向要求，下一批章纲会采纳。',
    parameters: {
      book: str('书目录或 slug'),
      style: str('文风基准，例如「冷峻克制，短句，多白描」'),
      genre: str('题材'),
      targetWords: int('目标总字数'),
      chapterWords: int('单章目标字数'),
      targetChapters: int('全书目标章数（决定什么时候收尾；改了之后建议重写章位表）'),
      batchSize: int('每批章数'),
      temperature: str('写手温度（0–1.2，字符串传，例如 "0.9"）'),
      adverbBudget: int('每章万能副词预算（默认 5）'),
      minWordsRatio: str('字数下限门：目标字数的比例 0–0.99（例如 "0.85" = 85%）；0 = 关闭下限门。不传不改'),
      aimMaxRatio: str('理想上限比例 1.00–1.50（默认 1.15）；用于提示/容量/精简目标'),
      maxWordsRatio: str('硬上限比例：0 = 关闭（只提醒）；> 0 必须大于理想上限且 ≤ 2.00（默认 1.35）；超过会在定稿时被拦'),
      lengthPreset: str('一次设置整组字数门：standard（标准推荐）/ relaxed（宽松）/ strict（严格）/ custom；与单独比例同时传时单独比例优先'),
      factsWriteback: bool('定稿后是否回写客观设定/事实（关掉不影响已定稿章；书级覆盖插件默认）'),
      characterMinds: bool('角色私有视界总开关：开=读取已整理视界并在定稿后自动整理；关=不读写视界。可独立于 factsWriteback：facts 关、这里开时只整理视界'),
      characterPerformance: bool('写章前是否让在场角色按私有视界先演，经边界评审后把批准的台词/动作强制写进草稿（只写草稿，不改正史/定稿）'),
      steer: str('转向要求：作者希望接下来的剧情往哪走（例如「让顾九提前暴露」）。会在规划下一批章纲时交给结构编辑'),
      note: str('写进 notes/tuning.md 的备注（例如「第 30 章起变沉重」）'),
    },
    async execute(args, exec) {
      const dir = await forge.resolveBookDir(args.book, exec)
      return await withBookLock(dir, 'tune', async () => {
        const meta = await readBookMeta(dir)
        const scale = validateScaleInput(args ?? {})
        if (scale.error) throw new Error(scale.error)
        const nextTargetWords = scale.values.targetWords
        const nextChapterWords = scale.values.chapterWords
        const nextTargetChapters = scale.values.targetChapters
        const beforeTargets = targetChapters(meta)
        const beforeWords = Number(meta.target_words)
        const beforeEach = Number(meta.chapter_words)
        let wordsChanged = false
        if (args.style) meta.style = String(args.style)
        if (args.genre) meta.genre = String(args.genre)
        if (nextTargetWords !== undefined) {
          const n = nextTargetWords
          if (n !== beforeWords) wordsChanged = true
          meta.target_words = n
        }
        if (nextChapterWords !== undefined) {
          const n = nextChapterWords
          if (n !== beforeEach) wordsChanged = true
          meta.chapter_words = n
        }
        if (nextTargetChapters !== undefined) meta.target_chapters = nextTargetChapters
        else if (wordsChanged) {
          // 字数真的变了而没指定章数：按新字数重算目标章数；重复传相同字数不动作者钉好的章数。
          delete meta.target_chapters
          meta.target_chapters = targetChapters(meta)
        }
        if (Number(args.batchSize) > 0) meta.batch = { ...meta.batch, size: Number(args.batchSize) }
        const tuning = { ...(meta.tuning ?? {}) }
        if (args.temperature !== undefined) {
          const value = Number(args.temperature)
          if (!Number.isFinite(value) || value < 0 || value > 1.5) throw new Error('写手温度要在 0–1.5 之间。')
          tuning.temperature = Math.round(value * 100) / 100
        }
        if (args.adverbBudget !== undefined) {
          const value = Math.round(Number(args.adverbBudget))
          if (!Number.isFinite(value) || value < 1 || value > 50) throw new Error('万能副词预算要在 1–50 之间。')
          tuning.adverbBudget = value
        }
        let lengthPolicyChanged = false
        let lengthPolicyAfter = null
        if (args.lengthPreset !== undefined || args.aimMaxRatio !== undefined || args.maxWordsRatio !== undefined) {
          const current = editablePolicyOf(resolveLengthPolicy(meta))
          const input = {
            lengthPreset: args.lengthPreset,
            aimMaxRatio: args.aimMaxRatio,
            maxWordsRatio: args.maxWordsRatio,
          }
          if (args.minWordsRatio !== undefined) input.minWordsRatio = args.minWordsRatio
          const built = buildLengthPolicy(input, current)
          if (built.error) throw new Error(built.error)
          applyPolicyToTuning(tuning, built)
          lengthPolicyAfter = built
          lengthPolicyChanged = true
        } else if (args.minWordsRatio !== undefined) {
          const value = Number(args.minWordsRatio)
          if (!Number.isFinite(value) || value < 0 || value >= 1) throw new Error('字数硬门要填 0–0.99 之间的小数比例（例如 "0.85" = 85%）；0 = 关闭为只提醒。')
          if (value === 0) delete tuning.min_words_ratio
          else tuning.min_words_ratio = Math.round(value * 100) / 100
        }
        if (args.factsWriteback !== undefined) tuning.facts_writeback = Boolean(args.factsWriteback)
        if (args.characterMinds !== undefined) tuning.character_minds = Boolean(args.characterMinds)
        if (args.characterPerformance !== undefined) tuning.character_performance = Boolean(args.characterPerformance)
        normalizeStoredPreset(tuning)
        meta.tuning = tuning
        // 目标章数变大后，已经标成完本的书重新回到连载。
        if (meta.stage === 'done' && targetChapters(meta) > beforeTargets) delete meta.stage
        await writeBookMeta(dir, meta)
        if (args.note) {
          const path = join(dir, 'notes', 'tuning.md')
          const existing = (await readTextOr(path, '')) ?? ''
          await writeTextAtomic(path, `${existing}${existing.length > 0 ? '\n' : '# 作者微调记录\n\n'}- ${formatDate()} ${args.note}\n`)
        }
        if (typeof args.steer === 'string' && args.steer.trim().length > 0) {
          const { readSteer, writeSteer } = await import('./book.js')
          const items = await readSteer(dir)
          items.push({ done: false, text: args.steer.trim().slice(0, 300) })
          await writeSteer(dir, items)
        }
        const changed = []
        if (args.style) changed.push(`文风 → ${meta.style}`)
        if (args.genre) changed.push(`题材 → ${meta.genre}`)
        if (nextTargetWords !== undefined) changed.push(`目标字数 → ${meta.target_words}`)
        if (nextChapterWords !== undefined) changed.push(`每章字数 → ${meta.chapter_words}`)
        if (nextTargetChapters !== undefined || nextTargetWords !== undefined || nextChapterWords !== undefined) changed.push(`目标章数 → ${targetChapters(meta)}`)
        if (Number(args.batchSize) > 0) changed.push(`批次大小 → ${meta.batch.size}`)
        if (args.temperature !== undefined) changed.push(`写手温度 → ${tuning.temperature}`)
        if (Number(args.adverbBudget) > 0) changed.push(`副词预算 → ${tuning.adverbBudget}`)
        if (lengthPolicyChanged) changed.push(`字数门 → 下限 ${Math.round(lengthPolicyAfter.minRatio * 100)}%（${lengthPolicyAfter.minRatio > 0 ? '开启' : '关闭'}）/ 理想 ${Math.round(lengthPolicyAfter.aimRatio * 100)}% / 硬上限 ${lengthPolicyAfter.hardRatio > 0 ? `${Math.round(lengthPolicyAfter.hardRatio * 100)}%` : '关闭（只提醒）'}`)
        else if (args.minWordsRatio !== undefined) changed.push(tuning.min_words_ratio ? `字数硬门 → ${Math.round(tuning.min_words_ratio * 100)}%` : '字数硬门 → 关闭（只提醒）')
        if (args.factsWriteback !== undefined) changed.push(`事实回写 → ${tuning.facts_writeback ? '开启' : '关闭'}`)
        if (args.characterMinds !== undefined) changed.push(`角色视界（读取+定稿更新）→ ${tuning.character_minds ? '开启' : '关闭'}`)
        if (args.characterPerformance !== undefined) changed.push(`角色参演（草稿层）→ ${tuning.character_performance ? '开启' : '关闭'}`)
        if (args.steer) changed.push(`转向要求已记下：${String(args.steer).trim().slice(0, 60)}`)
        return [
          changed.length > 0 ? `已更新：《${meta.title}》` : `《${meta.title}》参数未变。`,
          ...changed.map(item => `- ${item}`),
          args.note ? `备注已记入 notes/tuning.md：${args.note}` : '',
          '',
          '下一步：novel_write / novel_autopilot 会按新参数写。',
        ]
          .filter(Boolean)
          .join('\n')
      })
    },
  })

  log(`工具已注册 ${disposers.length} 个`)
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 卸载时单个 disposer 失败不影响其它
      }
    }
  }
}

/* ------------------------------------------------------------- 文案 */

const VERDICT_LABELS = { consistency: '设定一致', seam: '接缝', prose: '行文', pace: '节奏', continuity: '前后衔接' }

const SCAN_TEXT = { pass: '行文干净', warn: '有几处可改', block: '有硬性问题' }

const PHASE_LABELS = { foundation: '搭蓝图', plan: '规划章纲', write: '写正文', review: '审校', finalize: '定稿', budget: '调用上限' }

const mark = value => (value ? '✓' : '✗')

function scanLine(scan) {
  return scan.level === 'pass' ? '行文扫描：通过' : scan.level === 'warn' ? '行文扫描：有建议项' : '行文扫描：有阻塞项（定稿会被拦）'
}

function formatDays(days) {
  if (days >= 1) return `${Math.round(days * 10) / 10} 天`
  const hours = days * 24
  if (hours >= 1) return `${Math.round(hours * 10) / 10} 小时`
  return `${Math.max(1, Math.round(hours * 60))} 分钟`
}

function describeFacts(facts) {
  const parts = []
  if (facts.applied > 0) parts.push(`${facts.applied} 处设定变更已写回卡片`)
  if (facts.pending > 0) parts.push(`${facts.pending} 处重大变更等作者确认（novel_approve list）`)
  if (facts.created > 0) parts.push(`新登记 ${facts.created} 张待补设定卡`)
  if (facts.logged > 0) parts.push(`${facts.logged} 位人物的言行史已追加`)
  if (facts.minds > 0) parts.push(`${facts.minds} 位角色的私有视界已更新`)
  if (facts.mindsError) parts.push(`角色视界写入失败（${facts.mindsError}，下次运行会补做）`)
  return parts.length > 0 ? `设定回写：${parts.join('；')}。` : ''
}

function roleText(importance) {
  return { protagonist: '主角', antagonist: '对手', major: '重要配角', supporting: '配角' }[importance] ?? '角色'
}

function formatMindView(view) {
  if (!view) return '（没有这个人物）'
  const lines = [
    `《${view.name}》（${view.id} · ${roleText(view.importance)}${view.role ? ` · ${view.role}` : ''}）· 截至第 ${view.chapter} 章`,
    view.hasState ? `私有时间线：${view.timeline.length} 章有记录` : '私有时间线：还没有记录（目前只有人物卡与自己的秘密）',
  ]
  if (view.goal) lines.push(`- 此刻目标：${view.goal}`)
  if (view.plan) lines.push(`- 眼下打算：${view.plan}`)
  if (view.emotion) lines.push(`- 此刻心绪：${view.emotion}`)
  for (const [key, title] of [['learned', '知道'], ['suspects', '怀疑'], ['misbeliefs', '误信']]) {
    const list = view[key] ?? []
    if (list.length > 0) lines.push(`- ${title}：${list.map(item => `[ch${pad(item.chapter)}] ${item.text}${item.aboutName ? `（关于${item.aboutName}）` : ''}`).join('；')}`)
  }
  if (view.stances.length > 0) lines.push(`- 态度：${view.stances.map(item => `${item.towardName}——${item.attitude}`).join('；')}`)
  const boundaries = view.secretBoundaries ?? []
  if (boundaries.length > 0) {
    const groups = { unaware: [], suspect: [], knows: [], misbelief: [] }
    for (const item of boundaries) {
      if (item.status === 'unaware') groups.unaware.push(item.ownerName)
      else if (item.status === 'suspects') groups.suspect.push(item.ownerName)
      else if (item.status === 'knows') groups.knows.push(item.ownerName)
      else groups.misbelief.push(item.ownerName)
    }
    const text = [
      groups.knows.length > 0 ? `已知 ${groups.knows.join('、')}的秘密` : '',
      groups.suspect.length > 0 ? `在怀疑 ${groups.suspect.join('、')}的秘密` : '',
      groups.misbelief.length > 0 ? `误信了关于 ${groups.misbelief.join('、')}的秘密` : '',
      groups.unaware.length > 0 ? `还不知道 ${groups.unaware.join('、')}的秘密` : '',
    ].filter(Boolean).join('；')
    if (text) lines.push(`- 认知边界：${text}`)
  }
  if (view.ownSecret) lines.push('- 自己的秘密：已在人物卡「秘密」里（本人知道，别的角色默认不知道）')
  if (view.timeline.length > 0) {
    lines.push('', '各章记录：')
    for (const entry of view.timeline) {
      const bits = [
        entry.goal ? `目标：${entry.goal}` : '',
        entry.plan ? `打算：${entry.plan}` : '',
        entry.emotion ? `心绪：${entry.emotion}` : '',
        entry.note ? `备注：${entry.note}` : '',
      ].filter(Boolean)
      lines.push(`- ch${pad(entry.chapter)}（${entry.source === 'manual' ? '作者手填' : '自动整理'}）${bits.join('；') || `认知 ${entry.learned.length + entry.suspects.length + entry.misbeliefs.length} 条`}`)
    }
  }
  return lines.join('\n')
}

function formatActResult(result) {
  const r = result.result ?? {}
  const lines = [
    `【角色代理 · 只基于${result.character.name}自己的视界 · 截至第 ${result.chapter} 章】`,
    r.intent ? `- 意图：${r.intent}` : '',
    r.action ? `- 动作：${r.action}` : '',
    r.speech ? `- 台词：${r.speech}` : '- 台词：（这次没说出口）',
    r.inner ? `- 心里：${r.inner}` : '',
    r.risk ? `- 越界/失人设风险：${r.risk}` : '',
    '',
    `（这是角色代理的即兴提案，不改正文。${result.model ? `模型：${result.model}。` : ''}）`,
  ].filter(Boolean)
  return lines.join('\n')
}

/** 流水线的一步 → 一行人话。面板也用同一套字段，所以这里就是字段含义的事实来源。 */
export function describeStep(step) {
  switch (step.step) {
    case 'idea':
      return `故事核已定：《${step.title}》——${step.logline}`
    case 'master':
      return `${step.redo ? '按意见重写了' : '写好了'}总纲（${step.chars} 字）`
    case 'arc':
      return `${step.redo ? '按意见重排了' : '排好了'}章位表：全书 ${step.chapters} 章，分 ${step.segments} 段${step.fallback ? '（模型没给出可用的结果，先用三段式顶上）' : ''}`
    case 'world-round':
      return step.error ? `世界设定第 ${step.round} 轮（${step.name}）没做成：${step.error}` : `世界设定第 ${step.round} 轮：${step.name}，${step.cards} 张卡`
    case 'map':
      return `画好了地图：${step.regions} 块板块 · ${step.sites} 处据点`
    case 'world':
      return `${step.redo ? '按意见重做了' : '搭好了'}世界设定（${step.cards} 张卡）`
    case 'plan':
      return `${step.redo ? '按意见重排了' : '规划了'} ${step.batch}：ch${step.chapters.map(n => pad(n)).join('、')}${step.newCards > 0 ? `（新登记 ${step.newCards} 张待补设定卡）` : ''}`
    case 'write': {
      let note = ''
      const exp = step.expand
      if (exp) {
        if (exp.adopted && exp.stillShort) note = `；补足到 ${exp.afterWords} 字仍不足`
        else if (exp.adopted) note = `；已补足 ${exp.beforeWords}→${exp.afterWords} 字`
        else {
          const why = {
            empty: '补足稿为空',
            'not-longer': '补足后没有变长',
            'too-long': `补足到 ${exp.afterWords} 字超出上限`,
            'other-block': '补足带来其他硬伤',
          }[exp.reason] ?? '补足未采用'
          note = `；${why}`
        }
      }
      return `写 ch${pad(step.chapter)}：${step.words} 字（${step.version}，${SCAN_TEXT[step.scan] ?? '行文扫描'}${note}）`
    }
    case 'reuse':
      return `ch${pad(step.chapter)} 已有草稿，直接往下走`
    case 'review':
      return step.error ? `审 ch${pad(step.chapter)} 没做成：${step.error}` : `审 ch${pad(step.chapter)}：${step.overall === 'pass' ? '通过' : step.overall === 'warn' ? '通过，有提醒' : '没有通过'}`
    case 'revise': {
      const round = step.attempt ? `（第 ${step.attempt} 轮）` : ''
      if (step.byAuthor && step.ok === undefined) return `按作者的意见返修 ch${pad(step.chapter)}：${step.note}`
      if (step.ok === true) return `返修 ch${pad(step.chapter)}${round} → ${step.version}（${step.sizing ?? ''}）`
      if (step.ok === false) return `返修 ch${pad(step.chapter)}${round} 没成：${step.error ?? '重审仍未通过'}`
      return `定稿被拦，按审校清单返修 ch${pad(step.chapter)}`
    }
    case 'finalize':
      return step.ok ? `定稿 ch${pad(step.chapter)}（${step.words} 字${step.revised ? '，返修版' : ''}）` : `卡在定稿 ch${pad(step.chapter)}：${(step.reasons ?? []).join('；')}`
    case 'facts':
      return step.error ? `ch${pad(step.chapter)} 的设定回写没做成（不影响定稿）：${step.error}` : describeFacts(step).replace(/^设定回写：/u, `ch${pad(step.chapter)} 设定回写：`)
    case 'rolling':
      return step.error ? `前情摘要没更新成：${step.error}` : `前情摘要更新到 ch${pad(step.covered)}`
    case 'done':
      return `全书 ${step.chapters} 章写完，标记为完本`
    case 'minds':
      return `整理 ch${pad(step.chapter)} 的角色视界：更新 ${step.updated ?? 0} 人`
    default:
      return ''
  }
}

function pausedText(paused) {
  const lines = [`⏸ 等作者确认：${paused.title ?? gateLabel(paused.gate)}`]
  if (paused.message) lines.push(`   ${paused.message}`)
  if (paused.gate === 'idea') {
    lines.push('', '处理：novel_ideate({ action: "questions" }) → 把问题拿给作者 → answer → directions → 让作者选 → choose。作者说「你全权决定」时才用 novel_ideate({ action: "auto" })。')
  } else if (paused.gate === 'draft') {
    lines.push('', `处理：这一章由作者自己写。拿到他的稿子后 novel_write({ chapter: ${paused.chapter}, text: "…" }) 保存，再调用 novel_autopilot。`)
  } else {
    lines.push('', `处理：把内容拿给作者看（novel_approve list 有文件位置），等他表态后 novel_approve({ id: "${paused.id}", action: "approve" | "reject" | "skip", note })，然后再调用 novel_autopilot。不要替作者点头。`)
  }
  return lines.join('\n')
}

function blockedAdvice(blocked) {
  switch (blocked.phase) {
    case 'review':
      return '处理：直接再调用一次 novel_autopilot，会重新审校；草稿不会重写。'
    case 'budget':
      return '处理：问作者是否继续；继续的话 novel_mode({ maxCalls: 更大的数 })，或 maxCalls: 0 取消上限。'
    case 'foundation':
    case 'plan':
    case 'write':
      return '处理：多半是模型这一次没给出可用的结果，直接重跑即可（已完成的步骤不会重做）；连续失败就换个模型或把要求写具体。'
    default:
      return `处理：novel_revise({ chapter: ${blocked.chapter} }) 再修一轮，或让作者看一眼稿子后用 instruction 说明怎么改；作者认可现状时可以 novel_finalize({ chapter: ${blocked.chapter}, force: true })。`
  }
}

function nextToolHint(stage) {
  const next = stage.next
  switch (next.action) {
    case 'stalled':
      return [
        `第 ${next.chapter} 章在定稿这一步过不去了。把原因念给作者听，让他挑一条：`,
        `- 再改一次：novel_revise({ chapter: ${next.chapter}, instruction: "他的原话" })`,
        `- 照现在这样定稿：novel_finalize({ chapter: ${next.chapter}, skipReview: true })（越过审校，行文硬门仍拦）`,
        `- 他自己改：把正文给他，改完 novel_write({ chapter: ${next.chapter}, text })`,
        `- 强制定稿：novel_finalize({ chapter: ${next.chapter}, force: true })（会记进 ledger/forced.jsonl）`,
      ].join('\n')
    case 'pending':
      return `novel_approve({ action: "list" }) 看待确认的内容，等作者表态后处理。`
    case 'seed':
      return '请作者说一句想写什么，然后 novel_ideate({ seed: "…", action: "questions" })。'
    case 'interview':
      return 'novel_ideate({ action: "questions" }) 先问作者几个问题。'
    case 'answer':
      return '把问题拿给作者，回答后 novel_ideate({ action: "answer", answers })。'
    case 'pitch':
      return 'novel_ideate({ action: "directions" }) 给三个方向。'
    case 'choose':
      return '让作者挑方向，然后 novel_ideate({ action: "choose", pick })。'
    case 'foundation':
      return 'novel_autopilot({ chapters: 3 })（会先把蓝图补齐），或 novel_outline({ action: "build" }) 只搭蓝图。'
    case 'write-self':
      return `这一章由作者写：拿到稿子后 novel_write({ chapter: ${next.chapter}, text })。`
    case 'export':
      return 'novel_export 导出成书（md / txt / epub）。'
    default:
      return 'novel_autopilot({ chapters: 3 }) 继续写。'
  }
}

/** 按这本书的历史估算剩余调用（和面板同一套口径）。 */
async function estimateRemaining(dir, book) {
  const raw = (await readTextOr(join(dir, 'ledger', 'usage.jsonl'), '')) ?? ''
  const rows = raw.split('\n').filter(line => line.trim().length > 0)
  const finalized = finalizedCount(book)
  const total = targetChapters(book.meta)
  const remaining = Math.max(0, total - finalized)
  if (finalized === 0 || rows.length === 0 || remaining === 0) return { known: false, remainingChapters: remaining }
  const perChapter = rows.length / finalized
  return {
    known: true,
    remainingChapters: remaining,
    callsPerChapter: Math.round(perChapter * 10) / 10,
    callsRemaining: Math.round(perChapter * remaining),
  }
}

function latestDrafted(book) {
  const drafted = book.chapters.filter(chapter => chapter.versions.length > 0 || chapter.hasMain)
  return drafted.length > 0 ? drafted[drafted.length - 1].n : 0
}

function slugOf(title) {
  const value = String(title ?? '')
    .trim()
    .replace(/[\\/:*?"<>|\s]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  return value.length > 0 ? value : `book-${Date.now().toString(36)}`
}

export { STAGE_LABELS, MODE_LABELS }
