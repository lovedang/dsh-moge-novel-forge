/**
 * 墨阁 · 小说工坊 —— 工作台面板的 Host 半边。
 *
 * 面板（client/client.js）跑在同一个页面里，用同源 fetch 调 /api/novel-forge/*。
 *
 * 读（GET）
 *   /books /state /chapter /job /models /usage /book/trash
 *   /ideation   立项进度：点子、提问与回答、三个方向、故事核
 *   /blueprint  蓝图：故事核、总纲、章位表、转向要求、全书前情
 *   /world      世界设定：十类卡片 + 字段约定
 *   /minds      角色视界：每角色私有时间线、认知边界（可按 chapter 回看）
 *   /map        板块地图（可按章回放、开关图层、查路线）
 *   /pending    待确认箱
 *   /facts      最近写回设定的变更
 *   /search     全书检索：正文与设定卡
 *
 * 写（POST）
 *   /create     建书（只要一句点子）
 *   /action     领一个后台任务：写作动辄几分钟，所以只领任务立刻返回 jobId，面板轮询进度
 *   /cancel     取消任务
 *   /seed /answer /idea /doc /card /card/delete /map/move /map/reseed
 *   /mind /mind/act（保存角色视界 / 按需角色代理）
 *   /mode /steer /draft /fact/undo /tune /book /archive /archive-batch /book/delete /book/delete-batch
 *   /book/trash/restore /book/trash/restore-batch /book/trash/purge /book/trash/purge-batch /open /reveal /llm/try
 *
 * 三条规矩：
 *   · 任务不锁界面：领了任务就返回；页面可以离开、可以回来，任务状态落在 ledger/jobs/ 里，重启也看得到上次停在哪。
 *   · 任务可取消：每个任务一个 AbortController，中止信号一路传到模型调用。
 *   · 面板和对话里的工具共用书锁：另一边在写这本书时，这边会得到一句人话的拒绝。
 */
import { execFile } from 'node:child_process'
import { mkdir, rename } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import { buildEditPrompt, buildIntentPrompt, buildOutlineDraftPrompt, cleanEditResult, normalizeOutlineDraft, outlineDraftWarnings, normalizeRunIntent, CANONICAL_EDIT_ACTIONS } from './ai.js'
import { buildCardDraftPrompt, buildCardNewPrompt, normalizeCardDraft, normalizeCardNew } from './ai-cards.js'
import { reviewerVersionText } from './prompts.js'
import { reviewFreshness } from './review-freshness.js'
import { readWorldEpoch } from './world-epoch.js'
import { scaleProfile } from './scale.js'
import { normalizeEvidenceChain, normalizeSceneTypes } from './narrative.js'
import { narrativeCapacity } from './length-policy.js'
import {
  APPROVAL_GATES,
  BIBLE_KINDS,
  addTrash,
  candidateOf,
  collectBookStable,
  dropTrash,
  readTrash,
  readStyleProfile,
  cardPath,
  readStall,
  collectBook,
  finalizedCount,
  nextChapterNumber,
  readBible,
  readBookMeta,
  readChapterSet,
  readChapterOutline,
  renderOutlineBody,
  writeChapterOutline,
  readSteer,
  readArc,
  renderArc,
  scaffoldBook,
  targetChapters,
  textHash,
  upstreamFingerprint,
  writeBookMeta,
  writeSteer,
} from './book.js'
import { exportBook } from './export.js'
import { MAX_QUERY, findInBook } from './find.js'
import { normalizeSegments, snapshot } from './foundation.js'
import { createProposal, listProposals, proposalTitle, resolveProposal } from './proposals.js'
import { listReferences, readReference, removeReference, saveReference } from './references.js'
import { joinSeries, publishSeriesRevision, seriesStatus } from './series.js'
import { BookBusyError, lockInfo, readRevision, withBookLock } from './lock.js'
import { loadMindRoster, performCharacterAct, saveMindEntry } from './minds.js'
import { gateLabel, listPending } from './pending.js'
import { forgetRecent, loadRecent, rememberRecent } from './recent.js'
import { bookTrashDir, listBookTrash, moveBookToTrash, purgeBookFromTrash, purgeBooksFromTrash, restoreBookFromTrash, restoreBooksFromTrash } from './book-trash.js'
import { stageOf } from './stage.js'
import { describeStep, scaffoldDefaults } from './tools.js'
import { chapterDir, contentHash, exists, fileVersion, formatDate, humanizeError, listDir, parseFrontmatter, readTextOr, stringifyFrontmatter, writeTextAtomic } from './util.js'
import { CARD_SCHEMAS, IdRegistry, cardView, fieldChoices, readFacts, schemaView, upsertCard } from './world.js'
import { LENGTH_PRESETS, applyPolicyToTuning, buildLengthPolicy, editablePolicyOf, normalizeStoredPreset, resolveLengthPolicy } from './length-policy.js'
import { validateScaleInput } from './scale-policy.js'

const PREFIX = '/api/novel-forge'
const MAX_BODY = 1024 * 1024
const MAX_JOBS = 40
const JOB_JOURNAL_KEEP = 20

/** 篇幅档位：新手只需要挑一档，不用算字数。 */
const SIZE_PRESETS = {
  short: { targetWords: 30000, chapterWords: 2500, chapters: 12, label: '短篇' },
  medium: { targetWords: 150000, chapterWords: 2500, chapters: 60, label: '中篇' },
  long: { targetWords: 600000, chapterWords: 2500, chapters: 240, label: '长篇' },
}

const ACTION_LABELS = {
  autopilot: '自动连载',
  foundation: '搭建蓝图',
  interview: '准备提问',
  pitch: '准备方向',
  choose: '生成故事核',
  'core-auto': '生成故事核',
  master: '写总纲',
  arc: '排章位表',
  world: '生成世界设定',
  approve: '处理确认',
  write: '写章',
  review: '审校',
  finalize: '定稿',
  revise: '返修',
  export: '导出',
  'review-batch': '批量审校',
  'finalize-batch': '批量定稿',
  'minds-sync': '整理角色视界',
    style: '提炼写法',
  }

export function registerPanel(ctx, forge, config, log = () => {}) {
  const service = ctx.webServer
  if (!service || typeof service.register !== 'function') return () => {}

  /** 调试通道（/ui、/debug/last）默认关闭：它们只服务于「模拟用户操作」的自动化。 */
  const debug = config?.debug === true

  const jobs = new Map()
  /** 面板见过的书（含工具打开过的），用于「最近」列表。 */
  const known = new Map()
  /** 写路由白名单元数据（书架里的书）；建书 / 打开新书时立刻失效。 */
  let shelfCache = { at: 0, keys: new Set() }
  /**
   * 面板发过的请求（环）。给 UI 自动化用：点没点中、打开的是哪一章，
   * 都以「面板真的调了这个接口」为准，比看像素可靠。
   */
  const hits = []
  /** 面板自报的 UI 状态与关键控件位置，供「模拟用户操作」精确点击与断言。 */
  let uiState = null

  const remember = (dir, meta) => {
    if (!dir) return
    known.set(dir, { dir, title: meta?.title ?? known.get(dir)?.title ?? '', at: Date.now() })
    // 白名单要立刻认得这本书（建书 / 刚打开的书不能等缓存过期）
    shelfCache.at = 0
  }

  const handle = async (req, res) => {
    const started = Date.now()
    try {
      if (!sameOrigin(req)) {
        send(res, 403, { error: 'cross-origin request rejected' })
        return
      }
      const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`)
      const route = url.pathname.slice(PREFIX.length) || '/'
      const method = req.method ?? 'GET'
      hits.push({ method, route, query: url.search, at: Date.now() })
      if (hits.length > 40) hits.splice(0, hits.length - 40)
      const book = () => requireBook(query(url, 'book'))

      if (method === 'GET') {
        if (route === '/books') return send(res, 200, await listBooks(query(url, 'all') === '1'))
        if (route === '/state') return send(res, 200, await stateOf(query(url, 'book')))
        if (route === '/chapter') return send(res, 200, await chapterOf(query(url, 'book'), Number(query(url, 'n'))))
        if (route === '/job') return send(res, 200, jobOf(query(url, 'id')))
        if (route === '/runs') return send(res, 200, await forge.runs.list(await requireBook(query(url, 'book'))))
        if (route === '/proposals') {
          const dir = await book()
          return send(res, 200, { proposals: await listProposals(dir, { status: query(url, 'all') === '1' ? '' : 'pending', limit: Number(query(url, 'limit')) || 100 }) })
        }
        if (route === '/references') return send(res, 200, await listReferences(await book()))
        if (route === '/reference') {
          const dir = await book()
          const ref = await readReference(dir, query(url, 'id'))
          if (!ref) throw badRequest('找不到这份素材。')
          return send(res, 200, ref)
        }
        if (route === '/series') return send(res, 200, await seriesStatus(await book(), await readBookMeta(await book())))
        if (route === '/run') {
          const dir = await requireBook(query(url, 'book'))
          return send(res, 200, await forge.runs.read(dir, query(url, 'id'), Number(query(url, 'since')) || 0))
        }
        if (route === '/models') return send(res, 200, await models())
        if (route === '/usage') return send(res, 200, await usageOf(query(url, 'book')))
        if (route === '/trash') return send(res, 200, await trashOf(query(url, 'book')))
        if (route === '/book/trash') return send(res, 200, await listBookTrash(await rootDir()))
        if (route === '/style') return send(res, 200, await styleOf(query(url, 'book')))
        if (route === '/ideation') return send(res, 200, await ideationOf(await book()))
        if (route === '/blueprint') return send(res, 200, await blueprintOf(await book()))
        if (route === '/world') return send(res, 200, await worldOf(await book()))
        if (route === '/minds') return send(res, 200, await mindsOf(query(url, 'book'), Number(query(url, 'chapter'))))
        if (route === '/search') return send(res, 200, await searchBook(query(url, 'book'), query(url, 'q'), Number(query(url, 'limit'))))
        if (route === '/map') {
          return send(
            res,
            200,
            await forge.mapView(await book(), {
              chapter: Number(query(url, 'chapter')) || undefined,
              layers: parseLayers(query(url, 'layers')),
              from: query(url, 'from') || undefined,
              to: query(url, 'to') || undefined,
            }),
          )
        }
        if (route === '/pending') return send(res, 200, await pendingOf(await book()))
        if (route === '/revision') return send(res, 200, await revisionOf(url))
        if (route === '/versions') return send(res, 200, await versionsOf(query(url, 'book'), Number(query(url, 'n'))))
        if (route === '/version') return send(res, 200, await versionOf(query(url, 'book'), Number(query(url, 'n')), query(url, 'v')))
        if (route === '/facts') return send(res, 200, await factsOf(await book()))
        if (route === '/debug/last') {
          if (!debug) return send(res, 404, { error: '调试通道未开启（config.debug）' })
          return send(res, 200, { hits: hits.slice(-20) })
        }
        if (route === '/ui') {
          if (!debug) return send(res, 404, { error: '调试通道未开启（config.debug）' })
          return send(res, 200, uiState ?? { open: false })
        }
        return send(res, 404, { error: `unknown route ${route}` })
      }

      if (method === 'POST') {
        const body = await readJson(req)
        if (route === '/ui') {
          if (!debug) return send(res, 404, { error: '调试通道未开启（config.debug）' })
          uiState = { ...body, receivedAt: Date.now() }
          return send(res, 200, { ok: true })
        }
        if (route === '/action') return send(res, 200, await startAction(body))
        if (route === '/cancel') return send(res, 200, cancelJob(body))
        if (route === '/run/cancel') return send(res, 200, await cancelRun(body))
        if (route === '/create') return send(res, 200, await createBook(body))
        if (route === '/seed') return send(res, 200, await saveSeed(body))
        if (route === '/answer') return send(res, 200, await saveAnswers(body))
        if (route === '/idea') return send(res, 200, await saveIdea(body))
        if (route === '/mind') return send(res, 200, await mindSave(body))
        if (route === '/mind/act') return send(res, 200, await characterAct(body))
        if (route === '/doc') return send(res, 200, await saveDoc(body))
        if (route === '/outline') return send(res, 200, await saveChapterOutline(body))
        if (route === '/arc') return send(res, 200, await saveArcSegments(body))
        if (route === '/arc/rebalance') return send(res, 200, await rebalanceArc(body))
        if (route === '/card') return send(res, 200, await saveCard(body))
        if (route === '/card/delete') return send(res, 200, await deleteCard(body))
        if (route === '/trash/restore') return send(res, 200, await restoreTrash(body))
        if (route === '/map/move') return send(res, 200, await moveRegion(body))
        if (route === '/map/reseed') return send(res, 200, await reseedMap(body))
        if (route === '/mode') return send(res, 200, await setMode(body))
        if (route === '/steer') return send(res, 200, await steer(body))
        if (route === '/style') return send(res, 200, await saveStyle(body))
        if (route === '/style/sample') return send(res, 200, await learnStyle(body))
        if (route === '/draft') return send(res, 200, await saveDraft(body))
        if (route === '/fact/undo') return send(res, 200, await undoFact(body))
        if (route === '/tune') return send(res, 200, await tune(body))
        if (route === '/open') return send(res, 200, await openBook(body))
        if (route === '/book') return send(res, 200, await updateBook(body))
        if (route === '/archive') return send(res, 200, await archiveBook(body))
        if (route === '/archive-batch') return send(res, 200, await archiveBooks(body))
        if (route === '/book/delete') return send(res, 200, await trashBook(body))
        if (route === '/book/delete-batch') return send(res, 200, await trashBooks(body))
        if (route === '/book/trash/restore') return send(res, 200, await restoreBook(body))
        if (route === '/book/trash/restore-batch') return send(res, 200, await restoreBooks(body))
        if (route === '/book/trash/purge') return send(res, 200, await purgeBook(body))
        if (route === '/book/trash/purge-batch') return send(res, 200, await purgeBooks(body))
        if (route === '/reveal') return send(res, 200, await revealBook(body))
        if (route === '/llm/try') return send(res, 200, await tryModels(body))
        if (route === '/ai/intent') return send(res, 200, await aiIntent(body))
        if (route === '/ai/assist') return send(res, 200, await aiAssist(body))
        if (route === '/proposal/resolve') {
          const dir = await requireBook(body?.book)
          return send(res, 200, { ok: true, proposal: await resolveProposal(dir, String(body?.id ?? ''), { action: String(body?.action ?? 'adopt'), note: body?.note ? String(body.note) : '', adoptedAs: body?.adoptedAs ? String(body.adoptedAs) : '' }) })
        }
        if (route === '/reference') {
          const dir = await requireBook(body?.book)
          return send(res, 200, await withBookLock(dir, 'reference', async () => ({ ok: true, reference: await saveReference(dir, body ?? {}) })))
        }
        if (route === '/reference/remove') {
          const dir = await requireBook(body?.book)
          return send(res, 200, await withBookLock(dir, 'reference', async () => await removeReference(dir, String(body?.id ?? ''))))
        }
        if (route === '/reference/propose') {
          const dir = await requireBook(body?.book)
          const ref = await readReference(dir, String(body?.id ?? body?.refId ?? ''))
          if (!ref) throw badRequest('找不到这份素材。')
          const quote = String(ref.text ?? '').replace(/\s+/gu, ' ').trim().slice(0, 360)
          const proposal = await createProposal(dir, {
            kind: 'reference_adopt',
            target: ref.id,
            title: proposalTitle('reference_adopt', null, `《${ref.title}》`),
            source: 'reference',
            baseVersion: ref.snapshot,
            payload: { refId: ref.id, title: ref.title, snapshot: ref.snapshot, rights: ref.rights, uses: ref.uses, locator: '段 1', quote },
          })
          return send(res, 200, { ok: true, proposal })
        }
        if (route === '/series/join') {
          const dir = await requireBook(body?.book)
          return send(res, 200, await withBookLock(dir, 'series-join', async () => ({ ok: true, ...(await joinSeries(dir, body ?? {})) })))
        }
        if (route === '/series/publish') {
          const dir = await requireBook(body?.book)
          return send(res, 200, await withBookLock(dir, 'series-publish', async () => await publishSeriesRevision(dir, { text: body?.text, confirm: body?.confirm === true })))
        }
        if (route === '/rules') return send(res, 200, await saveRules(body))
        return send(res, 404, { error: `unknown route ${route}` })
      }

      send(res, 405, { error: 'method not allowed' })
    } catch (error) {
      log(`panel ${req.method} ${req.url} failed: ${error?.message ?? error}`)
      // 「书正被占用」「入参不对」是意料之中的拒绝，用 409 / 400 区分开，面板可以给不同的提示。
      const status = error instanceof BookBusyError || error?.code === 'CONFLICT' ? 409 : error?.code === 'BAD_REQUEST' ? 400 : 500
      send(res, status, {
        error: String(error?.message ?? error),
        ...(error instanceof BookBusyError ? { busy: true } : {}),
        // 冲突时把「谁改了什么」一起带回去，界面据此给作者选
        ...(error?.payload && typeof error.payload === 'object' ? error.payload : {}),
      })
    } finally {
      log(`panel ${req.method} ${req.url} ${Date.now() - started}ms`)
    }
  }

  /* ------------------------------------------------------------- 读 */

  async function rootDir() {
    try {
      const base = ctx.workingDirectory?.defaultDirectory
      if (typeof base === 'string' && base.length > 0) return join(base, config.novelRoot || 'novels')
    } catch {
      // 落到进程 cwd
    }
    return join(process.cwd(), config.novelRoot || 'novels')
  }

  async function listBooks(includeArchived = false) {
    const root = await rootDir()
    const found = []
    const add = async dir => {
      if (!dir || found.some(item => item.dir === dir)) return
      if (!(await exists(join(dir, 'book.toml')))) return
      const view = await bookCard(dir)
      if (view) found.push(view)
    }
    for (const entry of await listDir(root)) {
      if (entry.isDirectory()) await add(join(root, entry.name))
    }
    for (const extra of config.extraBooks ?? []) await add(String(extra))
    // 作者可能把稿子放在任何盘符：最近打开过的书也要列出来。
    for (const item of await loadRecent()) await add(item.dir)
    for (const item of known.values()) await add(item.dir)
    if (forge.lastBook?.dir) await add(forge.lastBook.dir)
    const archivedCount = found.filter(book => book.archived).length
    const visible = includeArchived ? found : found.filter(book => !book.archived)
    const trashCount = (await listBookTrash(root)).count
    return { root, books: sortShelf(visible), archived: archivedCount, trashCount, sizes: SIZE_PRESETS, lengthPresets: LENGTH_PRESETS }
  }

  async function bookCard(dir) {
    try {
      const book = await collectBook(dir, { lightVersions: true })
      const meta = book.meta
      const stage = await stageOf(dir, book)
      const words = book.chapters.reduce((sum, chapter) => sum + chapter.words, 0)
      const recent = (await loadRecent()).find(item => item.dir === dir)
      const activeJob = runningJobFor(dir)
      const lastStep = activeJob?.steps?.[activeJob.steps.length - 1]
      remember(dir, meta)
      return {
        dir,
        title: meta.title,
        titlePending: Boolean(meta.title_pending),
        genre: meta.genre,
        style: meta.style,
        targetWords: Number(meta.target_words) || 0,
        chapterWords: Number(meta.chapter_words) || 0,
        totalChapters: stage.totalChapters,
        chapters: book.chapters.length,
        finalized: finalizedCount(book),
        words,
        next: nextChapterNumber(book),
        stage: stage.stage,
        stageLabel: stage.label,
        nextLabel: stage.next.label,
        pending: stage.pending,
        mode: meta.mode,
        seed: String(book.seed ?? '').slice(0, 120),
        logline: String(book.idea?.data?.logline ?? '').slice(0, 160),
        lastOpened: recent?.at ?? 0,
        models: meta.models ?? {},
        archived: Boolean(meta.archived),
        running: Boolean(activeJob),
        runningJob: activeJob
          ? {
              id: activeJob.id,
              action: activeJob.action,
              label: activeJob.label,
              startedAt: activeJob.startedAt,
              text: lastStep?.text ?? '',
            }
          : null,
      }
    } catch {
      return null
    }
  }

  /** 像书架的排序：最近打开在前，其次按书名。 */
  function sortShelf(books) {
    return books.sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0) || String(a.title).localeCompare(String(b.title)))
  }

  /* --------------------------------------------------------- 建书 / 改书 */

  /**
   * 建书。最少只要一句点子（seed）：书名、题材、文风都可以空着，立项时再定。
   * size = short / medium / long 选篇幅档位；也可以直接给 targetWords。
   */
  async function createBook(body) {
    const seed = String(body?.seed ?? body?.premise ?? '').trim()
    const givenTitle = String(body?.title ?? '').trim()
    if (seed.length === 0 && givenTitle.length === 0) throw badRequest('写一句你想写的故事，或者至少给个书名。')
    const root = await rootDir()
    const stamp = `${formatDate().replace(/-/gu, '').slice(2)}-${Date.now().toString(36).slice(-4)}`
    const title = givenTitle || `新书-${stamp}`
    const slug = title.replace(/[\\/:*?"<>|\s]+/gu, '-').replace(/^-+|-+$/gu, '') || `book-${stamp}`
    let dir = body?.dir ? String(body.dir) : join(root, slug)
    if (await exists(join(dir, 'book.toml'))) {
      if (body?.dir) throw badRequest(`${dir} 已经是一本书了`)
      dir = join(root, `${slug}-${Date.now().toString(36).slice(-4)}`)
    }
    const preset = SIZE_PRESETS[String(body?.size ?? '')] ?? null
    const defaults = scaffoldDefaults(config)
    const mode = ['auto', 'review', 'cowrite'].includes(String(body?.mode)) ? String(body.mode) : 'review'
    const scale = validateScaleInput(body ?? {})
    if (scale.error) throw badRequest(scale.error)
    const targetWords = scale.values.targetWords ?? (preset?.targetWords || defaults.targetWords)
    const chapterWords = scale.values.chapterWords ?? (preset?.chapterWords || defaults.chapterWords)
    const chapterCount = scale.values.targetChapters ?? 0
    if (!(targetWords > 0)) throw badRequest('目标总字数要大于 0。')
    if (!(chapterWords > 0)) throw badRequest('每章字数要在 1–50000 之间。')
    const policyInput = { lengthPreset: body?.lengthPreset ?? 'standard' }
    for (const key of ['minWordsRatio', 'aimMaxRatio', 'maxWordsRatio']) {
      if (body?.[key] !== undefined) policyInput[key] = body[key]
    }
    const builtPolicy = buildLengthPolicy(policyInput, null)
    if (builtPolicy.error) throw badRequest(builtPolicy.error)
    const meta = await scaffoldBook({
      dir,
      title,
      genre: body?.genre ? String(body.genre) : '待定',
      style: body?.style ? String(body.style) : '待定',
      targetWords,
      chapterWords,
      chapterCount,
      batchSize: defaults.batchSize,
      premise: seed,
      structure: body?.structure === 'volumes' ? 'volumes' : 'flat',
      mode,
      titlePending: givenTitle.length === 0,
      // 0.74：新书默认完整策略（标准 0.85 / 1.15 / 1.35），可传预设或自定义三值；老书不追溯。
      lengthPolicy: builtPolicy,
    })
    // 新书默认调用上限由建书表单显式传来；0 / 不传 = 不设上限（老调用方行为不变）。
    const maxCalls = Math.max(0, Math.round(Number(body?.maxCalls) || 0))
    if (maxCalls > 0) {
      const withBudget = await readBookMeta(dir)
      withBudget.budget = { ...(withBudget.budget ?? {}), max_calls: maxCalls }
      await writeBookMeta(dir, withBudget)
    }
    await rememberRecent(dir, meta.title)
    const card = await bookCard(dir)
    return { ok: true, book: card }
  }

  /**
   * 书级设置：标题/题材/文风/字数/批次/模型/预算。
   * 书名不允许清空（空/纯空白返回 400）；题材/文风显式传空串表示回到「待定」。
   */
  async function updateBook(body) {
    const dir = await requireBook(body?.book)
    return await withBookLock(dir, 'updateBook', async () => {
      const meta = await readBookMeta(dir)
      if (body?.title !== undefined) {
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        if (title.length === 0) throw badRequest('书名不能为空；要改书名请填写新名字。')
        meta.title = title
        delete meta.title_pending
      }
      if (body?.genre !== undefined) {
        if (typeof body.genre !== 'string') throw badRequest('题材只能是文字；留空表示待定。')
        meta.genre = body.genre.trim() || '待定'
      }
      if (body?.style !== undefined) {
        if (typeof body.style !== 'string') throw badRequest('文风只能是文字；留空表示待定。')
        meta.style = body.style.trim() || '待定'
      }
      const scale = validateScaleInput(body ?? {})
      if (scale.error) throw badRequest(scale.error)
      applySize(meta, Object.keys(scale.values).length > 0 ? { ...body, ...scale.values } : body)
      if (Number(body?.batchSize) > 0) meta.batch = { ...meta.batch, size: Number(body.batchSize) }
      if (body?.maxCalls !== undefined && Number(body.maxCalls) >= 0) meta.budget = { ...(meta.budget ?? {}), max_calls: Math.round(Number(body.maxCalls)) }
      if (body?.models && typeof body.models === 'object') {
        const next = { ...(meta.models ?? {}) }
        for (const key of ['writer', 'reviewer', 'planner', 'summary']) {
          const raw = body.models[key]
          if (typeof raw !== 'string') continue
          const value = raw.trim()
          if (value.length === 0) delete next[key]
          else next[key] = value
        }
        meta.models = next
      }
      if (body?.tuning && typeof body.tuning === 'object') {
        const input = body.tuning
        const tuning = { ...(meta.tuning ?? {}) }
        const isClear = value => value === '' || value === null || value === undefined
        const boolOf = (value, label) => {
          if (value === true || value === 'true' || value === '1' || value === 1) return true
          if (value === false || value === 'false' || value === '0' || value === 0) return false
          throw badRequest(`${label} 只能是开启或关闭。`)
        }
        if ('temperature' in input) {
          if (isClear(input.temperature)) delete tuning.temperature
          else {
            const value = Number(input.temperature)
            if (!Number.isFinite(value) || value < 0 || value > 1.5) throw badRequest('写手温度要在 0–1.5 之间。')
            tuning.temperature = Math.round(value * 100) / 100
          }
        }
        if ('adverbBudget' in input) {
          if (isClear(input.adverbBudget)) delete tuning.adverbBudget
          else {
            const value = Math.round(Number(input.adverbBudget))
            if (!Number.isFinite(value) || value < 1 || value > 50) throw badRequest('万能副词预算要在 1–50 之间。')
            tuning.adverbBudget = value
          }
        }
        if ('seamGate' in input) {
          if (isClear(input.seamGate)) delete tuning.seam_gate
          else if (['warn', 'block'].includes(String(input.seamGate))) tuning.seam_gate = String(input.seamGate)
          else throw badRequest('接缝硬门只能是「只提醒」或「硬拦」。')
        }
        if ('skipReview' in input) {
          if (isClear(input.skipReview)) delete tuning.skip_review
          else if (boolOf(input.skipReview, '跳过审校')) tuning.skip_review = true
          else delete tuning.skip_review
        }
        if ('forbiddenPatterns' in input) {
          const raw = Array.isArray(input.forbiddenPatterns) ? input.forbiddenPatterns : String(input.forbiddenPatterns ?? '').split(/\r?\n/u)
          const list = raw.map(item => String(item ?? '').trim()).filter(Boolean)
          if (list.length > 30) throw badRequest('本书的禁写规则最多 30 条。')
          for (const pattern of list) {
            if (pattern.length > 200) throw badRequest('一条禁写规则太长了（最多 200 字符）。')
            try {
              new RegExp(pattern, 'u')
            } catch {
              throw badRequest(`禁写规则不是合法的正则：${pattern.slice(0, 40)}`)
            }
          }
          if (list.length === 0) delete tuning.forbidden_patterns
          else tuning.forbidden_patterns = list
        }
        for (const [key, label, field] of [
          ['autoRevise', '自动返修', 'auto_revise'],
          ['factsWriteback', '定稿回写设定', 'facts_writeback'],
          ['characterMinds', '角色视界（读取+定稿更新）', 'character_minds'],
          ['characterPerformance', '角色参演（草稿层）', 'character_performance'],
        ]) {
          if (!(key in input)) continue
          if (isClear(input[key])) delete tuning[field]
          else tuning[field] = boolOf(input[key], label)
        }
        if ('maxReviseAttempts' in input) {
          if (isClear(input.maxReviseAttempts)) delete tuning.max_revise_attempts
          else {
            const value = Math.round(Number(input.maxReviseAttempts))
            if (!Number.isFinite(value) || value < 0 || value > 5) throw badRequest('单章自动返修轮数要在 0–5 之间。')
            tuning.max_revise_attempts = value
          }
        }
        const hasLengthPolicyInput = ['lengthPreset', 'aimMaxRatio', 'maxWordsRatio'].some(key => key in input)
        if (hasLengthPolicyInput) {
          // 0.74：一次保存完整字数策略（预设或自定义三值）。只传旧 minWordsRatio 的调用方仍走下面的旧分支。
          const current = editablePolicyOf(resolveLengthPolicy(meta))
          const policyInput = {}
          for (const key of ['lengthPreset', 'minWordsRatio', 'aimMaxRatio', 'maxWordsRatio']) {
            if (key in input) policyInput[key] = input[key]
          }
          const built = buildLengthPolicy(policyInput, current)
          if (built.error) throw badRequest(built.error)
          applyPolicyToTuning(tuning, built)
        } else if ('minWordsRatio' in input) {
          if (isClear(input.minWordsRatio)) delete tuning.min_words_ratio
          else {
            const value = Number(input.minWordsRatio)
            if (!Number.isFinite(value) || value < 0 || value >= 1) throw badRequest('字数硬门要填 0–0.99 之间的小数比例（例如 0.85 = 85%）；留空或 0 = 只提醒、不拦。')
            if (value === 0) delete tuning.min_words_ratio
            else tuning.min_words_ratio = Math.round(value * 100) / 100
          }
        }
        normalizeStoredPreset(tuning)
        if (Object.keys(tuning).length === 0) delete meta.tuning
        else meta.tuning = tuning
      }
      await writeBookMeta(dir, meta)
      return { ok: true, book: await bookCard(dir) }
    })
  }

  /* --------------------------------------------------------- 归档 / 定位 */

  /** 归档只改 book.toml 的一个标记，不动任何稿子。 */
  async function archiveBook(body) {
    const dir = await requireBook(body?.book)
    return await withBookLock(dir, 'archiveBook', async () => {
      const meta = await readBookMeta(dir)
      if (body?.archived === undefined) throw badRequest('缺少 archived')
      meta.archived = Boolean(body.archived)
      await writeBookMeta(dir, meta)
      return { ok: true, book: await bookCard(dir) }
    })
  }

  /**
   * 删除书架上的书：整本目录移到 <novelRoot>/.trash/，不是直接清盘。
   * 校验书名（防列表过期/点错）和运行任务；持书锁移动，成功后清 recent / known / 会话当前书指针。
   */
  async function trashBook(body) {
    const dir = await requireBook(body?.book)
    const root = await rootDir()
    const before = await readBookMeta(dir)
    const title = String(before.title ?? '')
    if (String(body?.confirmTitle ?? '') !== title) throw badRequest('书名不匹配，删除已取消。请刷新书架后再试。')
    if (runningJobFor(dir)) throw new BookBusyError('这本书还有任务在运行，先停下或等它结束后再删除。')
    return await withBookLock(dir, 'trashBook', async () => {
      const entry = await moveBookToTrash({ root, dir, title })
      known.delete(dir)
      shelfCache.at = 0
      await forgetRecent(dir)
      forge.forgetBook?.(dir)
      return { ok: true, entry, trashDir: bookTrashDir(root), notice: `《${title || '未命名'}》已移入回收站，可在书架「回收站」恢复或彻底删除。` }
    })
  }

  async function restoreBook(body) {
    const root = await rootDir()
    const entry = await restoreBookFromTrash(root, String(body?.id ?? ''))
    shelfCache.at = 0
    const meta = await readBookMeta(entry.originalDir).catch(() => null)
    if (meta) {
      remember(entry.originalDir, meta)
      await rememberRecent(entry.originalDir, meta.title)
    }
    return { ok: true, entry, book: meta ? await bookCard(entry.originalDir) : null }
  }

  async function purgeBook(body) {
    const root = await rootDir()
    const entry = await purgeBookFromTrash(root, String(body?.id ?? ''), { confirmTitle: String(body?.confirmTitle ?? '') })
    return { ok: true, entry }
  }

  /**
   * 依次拿到多本书的锁；任何一本被占用就整体失败，之前已取得的锁由 withBookLock 自动释放。
   * 固定按书目录排序获取，避免两批并发批量操作互相死锁。
   */
  async function holdBookLocks(dirs, owner, fn) {
    const sorted = [...new Set(dirs)].sort((a, b) => a.localeCompare(b))
    const run = index => (index >= sorted.length ? fn() : withBookLock(sorted[index], owner, () => run(index + 1)))
    return await run(0)
  }

  /** 批量归档 / 取消归档：全部校验并持锁后再写；中途失败回滚已写过的书。 */
  async function archiveBooks(body) {
    if (body?.archived === undefined) throw badRequest('缺少 archived')
    const raw = Array.isArray(body?.books) ? body.books : []
    if (raw.length === 0) throw badRequest('先选择至少一本书。')
    const archived = Boolean(body.archived)
    const dirs = []
    const seen = new Set()
    for (const item of raw) {
      const dir = await requireBook(typeof item === 'string' ? item : item?.book)
      const key = keyOfPath(dir)
      if (seen.has(key)) continue
      seen.add(key)
      dirs.push(dir)
    }
    return await holdBookLocks(dirs, 'archiveBooks', async () => {
      const originals = []
      for (const dir of dirs) originals.push({ dir, meta: await readBookMeta(dir) })
      const changed = []
      try {
        for (const item of originals) {
          if (Boolean(item.meta.archived) === archived) continue
          await writeBookMeta(item.dir, { ...item.meta, archived })
          changed.push(item)
        }
      } catch (error) {
        for (const item of [...changed].reverse()) await writeBookMeta(item.dir, item.meta).catch(() => {})
        throw error
      }
      shelfCache.at = 0
      return { ok: true, archived, count: changed.length, dirs: changed.map(item => item.dir) }
    })
  }

  /**
   * 批量把书移入回收站：先整体预检（书名、运行中任务），再同时持锁；
   * 中途移动失败时把已移走的书按原路径放回，避免只删了一半。
   */
  async function trashBooks(body) {
    const raw = Array.isArray(body?.books) ? body.books : []
    if (raw.length === 0) throw badRequest('先选择至少一本书。')
    const root = await rootDir()
    const items = []
    const seen = new Set()
    for (const entry of raw) {
      const request = typeof entry === 'string' ? { book: entry, confirmTitle: '' } : entry ?? {}
      const dir = await requireBook(request.book)
      const key = keyOfPath(dir)
      if (seen.has(key)) continue
      seen.add(key)
      const meta = await readBookMeta(dir)
      const title = String(meta.title ?? '')
      const display = title || '未命名'
      if (String(request.confirmTitle ?? '') !== title) throw badRequest(`《${display}》书名不匹配，删除已取消。请刷新书架后再试。`)
      if (runningJobFor(dir)) throw new BookBusyError(`《${display}》还有任务在运行，先停下或等它结束后再删除。`)
      items.push({ dir, title })
    }
    return await holdBookLocks(items.map(item => item.dir), 'trashBooks', async () => {
      for (const item of items) {
        const meta = await readBookMeta(item.dir)
        if (String(meta.title ?? '') !== item.title) throw badRequest(`《${item.title || '未命名'}》书名已变化，删除已取消。请刷新书架后再试。`)
        if (runningJobFor(item.dir)) throw new BookBusyError(`《${item.title || '未命名'}》还有任务在运行，先停下或等它结束后再删除。`)
      }
      const moved = []
      try {
        for (const item of items) moved.push(await moveBookToTrash({ root, dir: item.dir, title: item.title }))
      } catch (error) {
        for (const entry of [...moved].reverse()) await restoreBookFromTrash(root, entry.id).catch(() => {})
        throw error
      }
      for (const item of items) {
        known.delete(item.dir)
        await forgetRecent(item.dir)
        forge.forgetBook?.(item.dir)
      }
      shelfCache.at = 0
      return { ok: true, count: moved.length, moved }
    })
  }

  /** 批量从回收站恢复；成功后才回到书架与最近打开清单。 */
  async function restoreBooks(body) {
    const raw = Array.isArray(body?.ids) ? body.ids : []
    if (raw.length === 0) throw badRequest('先选择要恢复的书。')
    const root = await rootDir()
    const restored = await restoreBooksFromTrash(root, raw.map(id => String(id ?? '')))
    shelfCache.at = 0
    const books = []
    for (const entry of restored) {
      const meta = await readBookMeta(entry.originalDir).catch(() => null)
      if (!meta) continue
      remember(entry.originalDir, meta)
      await rememberRecent(entry.originalDir, meta.title)
      books.push(await bookCard(entry.originalDir))
    }
    return { ok: true, count: restored.length, restored, books }
  }

  /** 批量彻底删除 / 清除残留回收站记录；每个条目都要带对书名。 */
  async function purgeBooks(body) {
    const raw = Array.isArray(body?.items) ? body.items : []
    if (raw.length === 0) throw badRequest('先选择要彻底删除的书。')
    const root = await rootDir()
    const purged = await purgeBooksFromTrash(root, raw.map(item => ({ id: String(item?.id ?? ''), confirmTitle: String(item?.confirmTitle ?? '') })))
    return { ok: true, count: purged.length, purged }
  }

  /** 在资源管理器里打开书目录。只允许打开书架里真实存在的书，避免变成任意路径执行。 */
  async function revealBook(body) {
    const dir = String(body?.book ?? '')
    const shelf = await listBooks(true)
    if (!shelf.books.some(item => item.dir === dir)) throw badRequest('只能打开书架里的书')
    // 可选：定位到书里的某个文件（只接受相对路径，且必须真的在书目录下）
    const relative = String(body?.file ?? '').replace(/\\/gu, '/')
    if (relative.length > 0 && !relative.includes('..') && !relative.startsWith('/') && (await exists(join(dir, relative)))) {
      execFile('explorer.exe', ['/select,', join(dir, relative)], () => {})
      return { ok: true, dir, file: relative }
    }
    execFile('explorer.exe', [dir], () => {})
    return { ok: true, dir }
  }

  /* ------------------------------------------------------------- 用量与试跑 */

  /** 读 ledger/usage.jsonl，汇总每本书的调用次数与 token。 */
  /** 读回这本书的文风档案。 */
  async function styleOf(bookArg) {
    const dir = await requireBook(bookArg)
    return await forge.readStyle(dir)
  }

  async function usageOf(bookArg) {
    const dir = await requireBook(bookArg)
    const raw = (await readTextOr(join(dir, 'ledger', 'usage.jsonl'), '')) ?? ''
    const rows = raw
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
    const totals = { calls: rows.length, tokensIn: 0, tokensOut: 0, ms: 0, fallbacks: 0, byModel: {} }
    for (const row of rows) {
      const usage = row.usage ?? {}
      totals.tokensIn += Number(usage.inputTokens ?? usage.promptTokens ?? usage.input_tokens ?? 0) || 0
      totals.tokensOut += Number(usage.outputTokens ?? usage.completionTokens ?? usage.output_tokens ?? 0) || 0
      totals.ms += Number(row.ms ?? 0) || 0
      if (row.fallbackFrom) totals.fallbacks += 1
      const key = `${row.provider ?? '?'}/${row.model ?? '?'}`
      totals.byModel[key] = (totals.byModel[key] ?? 0) + 1
    }
    const budget = await forge.budgetState(dir)
    return { book: dir, totals, budget, recent: rows.slice(-8).reverse() }
  }

  function parseModelRef(value) {
    const text = String(value ?? '').trim()
    const index = text.indexOf('/')
    if (index <= 0) return null
    return { provider: text.slice(0, index), model: text.slice(index + 1) }
  }

  function defaultTarget() {
    try {
      return ctx.agentDefaultModel?.currentSelection?.() ?? null
    } catch {
      return null
    }
  }

  /** 试跑：同一段提示词，用两个模型各写一小段。只比较，不落正文。 */
  async function tryModels(body) {
    const dir = await requireBook(body?.book)
    const meta = await readBookMeta(dir)
    const prompt = String(body?.prompt ?? '').trim() || '写一段 200 字以内的开场，不要解释，不要标题。'
    const system = `你是这部长篇小说的作者。题材：${meta.genre ?? '未定'}；文风：${meta.style ?? '未定'}。只输出正文，不要任何说明、不要小标题。`
    // 试跑只比较模型：不给 exec 挂 bookDir —— 不写这本书的用量账，也不吃这本书的预算。
    // 但它进统一 Run：能在运行里看到进度、能从 Run Dock / 运行页停下（信号通过 exec 传下去）。
    const jobRun = forge.runs.start({ bookDir: dir, source: 'panel', action: 'try', label: '模型试跑' })
    const exec = { agent: { session: { id: panelSessionId(dir) } }, signal: jobRun.controller.signal, runId: jobRun.id }
    const fallback = defaultTarget()
    const targets = [parseModelRef(body?.a) ?? fallback, parseModelRef(body?.b) ?? fallback]

    const run = async target => {
      const started = Date.now()
      try {
        const out = await forge.llm.complete({
          system,
          user: prompt,
          maxTokens: 460,
          temperature: Number(body?.temperature) > 0 ? Number(body.temperature) : 0.9,
          signal: exec.signal,
          exec,
          target: target ?? undefined,
          label: 'try',
        })
        return {
          ok: true,
          text: out.text.trim(),
          ms: Date.now() - started,
          model: `${out.provider ?? target?.provider ?? '?'}/${out.model ?? target?.model ?? '?'}`,
          usage: out.usage ?? null,
          fallbackFrom: out.fallbackFrom ?? null,
        }
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error), ms: Date.now() - started, model: target ? `${target.provider}/${target.model}` : '默认' }
      }
    }

    try {
      const [a, b] = await Promise.all([run(targets[0]), run(targets[1])])
      forge.runs.finish(jobRun.id, { status: jobRun.controller.signal.aborted ? 'cancelled' : 'done' })
      return { prompt, a, b }
    } catch (error) {
      forge.runs.finish(jobRun.id, { status: jobRun.controller.signal.aborted ? 'cancelled' : 'error', error: String(error?.message ?? error) })
      throw error
    }
  }

  /* --------------------------------------------------------- 智能入口（阶段 1 MVP） */

  const aiModel = raw => (raw?.provider && raw?.model ? `${raw.provider}/${raw.model}` : String(raw?.model ?? ''))
  const aiClip = (value, max) => String(value ?? '').trim().slice(0, max)

  /**
   * 让墨阁想/改/起草的调用也进统一运行观测：短暂出现在 Run Dock / 运行页，可被抽屉停下。
   * 调用的仍是同一个 forge.runs + execFor；与写作任务不同，这些调用不占书锁（只读上下文、只返回建议）。
   */
  async function runAi(dir, action, label, fn) {
    const run = forge.runs.start({ bookDir: dir, source: 'panel', action, label })
    const exec = execFor(dir, run.controller.signal, run.id)
    try {
      const result = await fn(exec)
      forge.runs.finish(run.id, { status: 'done' })
      return result
    } catch (error) {
      const aborted = run.controller.signal.aborted || error?.code === 'ABORTED'
      forge.runs.finish(run.id, { status: aborted ? 'cancelled' : 'error', error: error?.message ?? String(error) })
      throw error
    }
  }

  /**
   * 把作者的一句人话解析成 Run Sheet 的初始值。
   * 只返回提案：真正的写入/运行仍由作者确认后走既有 /action 与 /book 入口。
   */
  async function aiIntent(body) {
    const dir = await requireBook(body?.book)
    const request = String(body?.text ?? '').replace(/\s+/gu, ' ').trim()
    if (request.length === 0) throw badRequest('先写一句这次想怎么写，例如「再写三章，先别定稿」。')
    if (request.length > 500) throw badRequest('这句话太长了，精简到 500 字以内再交给墨阁。')
    const meta = await readBookMeta(dir)
    const book = await collectBook(dir, { includeBibleBody: false })
    const context = {
      next: nextChapterNumber(book),
      finalized: finalizedCount(book),
      total: targetChapters(meta),
      mode: meta.mode === 'review' ? 'review' : meta.mode === 'cowrite' ? 'cowrite' : 'auto',
      perCall: Math.max(1, Number(config.maxChaptersPerCall) || 3),
    }
    const prompt = buildIntentPrompt({ meta, request, ...context })
    const started = Date.now()
    return await runAi(dir, 'ai-intent', '理解这次怎么写', async exec => {
      const { value, raw } = await forge.llm.completeJson({
        system: prompt.system,
        user: prompt.user,
        maxTokens: 700,
        temperature: 0.2,
        signal: exec.signal,
        exec,
        label: 'intent',
        target: forge.targetFor(meta, 'planner'),
      })
      const intent = normalizeRunIntent(value, context)
      const result = { ok: true, ...intent, model: aiModel(raw), ms: Date.now() - started, usage: raw?.usage ?? null }
      try {
        const saved = await createProposal(dir, {
          kind: 'ai_intent',
          chapter: context.next,
          title: proposalTitle('ai_intent', context.next, request.slice(0, 30)),
          source: 'ai-intent',
          payload: { request, intent },
        })
        return { ...result, proposalId: saved.id }
      } catch {
        return result
      }
    })
  }

  /** 章纲起草 / 局部文字编辑：只返回提案，不写任何文件。 */
  async function aiAssistCore(body) {
    const dir = await requireBook(body?.book)
    const meta = await readBookMeta(dir)
    const mode = String(body?.mode ?? '')
    if (mode === 'outline-draft') {
      const chapter = Number(body?.chapter)
      if (!Number.isInteger(chapter) || chapter <= 0) throw badRequest('缺少章号。')
      const book = await collectBook(dir, { includeBibleBody: false })
      const current = book.chapters.find(item => item.n === chapter)
      const planned = book.batches.flatMap(batch => batch.chapters ?? []).find(item => item.n === chapter)
      const existing = { ...(planned ?? {}), ...(current?.outline ?? {}) }
      const prev = book.chapters.find(item => item.n === chapter - 1) ?? null
      const prevOutline = prev?.outline ?? book.batches.flatMap(batch => batch.chapters ?? []).find(item => item.n === chapter - 1) ?? null
      const previous = prevOutline
        ? `第 ${chapter - 1} 章「${prevOutline.title ?? ''}」${prevOutline.seam_close ? `：收在「${prevOutline.seam_close}」` : prevOutline.summary ? `：${prevOutline.summary}` : ''}`
        : ''
      const prompt = buildOutlineDraftPrompt({
        meta,
        chapter,
        total: targetChapters(meta),
        master: book.master ?? '',
        rolling: book.rolling?.body ?? '',
        existing,
        previous,
        instruction: aiClip(body?.instruction, 500),
      })
      const started = Date.now()
      return await runAi(dir, 'ai-outline', '墨阁起草章纲', async exec => {
        const { value, raw } = await forge.llm.completeJson({
          system: prompt.system,
          user: prompt.user,
          maxTokens: 3000,
          temperature: 0.6,
          signal: exec.signal,
          exec,
          label: 'assist-outline',
          target: forge.targetFor(meta, 'planner'),
        })
        const fields = normalizeOutlineDraft(value)
        if (!fields) throw new Error('墨阁这次没有给出完整的章纲，再试一次。')
        const warnings = outlineDraftWarnings(fields, meta?.chapter_words)
        return {
          ok: true,
          fields,
          ...(warnings.length > 0 ? { capacityWarning: `这份草稿超过本章容量：${warnings.join('、')}。采用前可先改小，保存时仍会再提醒。` } : {}),
          model: aiModel(raw), ms: Date.now() - started, usage: raw?.usage ?? null,
        }
      })
    }
    if (mode === 'edit') {
      const action = String(body?.action ?? 'rewrite')
      if (!CANONICAL_EDIT_ACTIONS.includes(action)) throw badRequest(`不支持的智能编辑动作：${action}`)
      const text = String(body?.text ?? '').trim()
      if (text.length > 12000) throw badRequest('选中的文字太长了，一次最多让墨阁改 12,000 个字符。')
      if (text.length === 0 && action !== 'draft') throw badRequest('先选中或填写要改的文字。')
      const instruction = aiClip(body?.instruction, 500)
      let context = aiClip(body?.context, 2500)
      const chapterNo = Number(body?.chapter)
      if (Number.isInteger(chapterNo) && chapterNo > 0) {
        const book = await collectBook(dir, { includeBibleBody: false })
        const entry = book.chapters.find(item => item.n === chapterNo)
        const outline = entry?.outline ?? null
        if (outline) {
          const hint = `第 ${chapterNo} 章「${outline.title ?? ''}」${outline.summary ? `：${String(outline.summary).slice(0, 600)}` : ''}`
          context = [hint, context].filter(Boolean).join('\n')
        }
      }
      const prompt = buildEditPrompt({ meta, action, text, instruction, context })
      const started = Date.now()
      const label = { rewrite: '按你的要求改', polish: '润色选段', expand: '扩写选段', shorten: '精简选段', draft: '起草一段' }[action] ?? '改写'
      return await runAi(dir, 'ai-edit', `墨阁${label}`, async exec => {
        const out = await forge.llm.complete({
          system: prompt.system,
          user: prompt.user,
          maxTokens: Math.min(6000, Math.max(600, Math.ceil(text.length * 2.2 + 400))),
          temperature: 0.6,
          signal: exec.signal,
          exec,
          label: `assist-${action}`,
          target: forge.targetFor(meta, 'writer'),
        })
        const cleaned = cleanEditResult(out.text)
        if (cleaned.length === 0) throw new Error('墨阁这次没有给出可用的修改，再试一次。')
        return { ok: true, text: cleaned, action, model: aiModel(out), ms: Date.now() - started, usage: out.usage ?? null }
      })
    }
    if (mode === 'card-draft' || mode === 'card-extract') {
      const folder = String(body?.folder ?? '')
      const schema = schemaView()[folder]
      if (!schema) throw badRequest('未知的设定卡类型。')
      const sourceText = mode === 'card-extract' ? String(body?.text ?? '') : ''
      if (mode === 'card-extract' && sourceText.trim().length === 0) throw badRequest('先贴一段文字，再让墨阁提取。')
      if (sourceText.length > 8000) throw badRequest('这段文字太长了，一次最多提取 8,000 个字符。')
      const draft = {
        fields: body?.fields && typeof body.fields === 'object' ? body.fields : {},
        sections: Array.isArray(body?.sections) ? body.sections.slice(0, 20) : [],
      }
      let names = []
      try {
        const book = await collectBook(dir, { includeBibleBody: false })
        names = (book.bible ?? []).slice(0, 80).map(card => `- ${card.id} · ${card.folder ?? card.kind ?? ''} · ${card.data?.name ?? card.name ?? ''}`)
      } catch {
        // 没有设定池就不提供引用候选，不影响起草
      }
      const prompt = buildCardDraftPrompt({
        meta,
        folder,
        schema,
        draft,
        sourceText,
        instruction: aiClip(body?.instruction, 500),
        names,
      })
      const started = Date.now()
      return await runAi(dir, 'ai-card', mode === 'card-extract' ? '墨阁从文字提取设定' : '墨阁补全设定卡', async exec => {
        const { value, raw } = await forge.llm.completeJson({
          system: prompt.system,
          user: prompt.user,
          maxTokens: 1600,
          temperature: 0.6,
          signal: exec.signal,
          exec,
          label: `assist-${mode}`,
          target: forge.targetFor(meta, 'planner'),
        })
        const normalized = normalizeCardDraft(value, schema)
        if (!normalized) throw new Error('墨阁这次没有给出可用的设定内容，再试一次。')
        return {
          ok: true,
          mode,
          fields: normalized.fields,
          sections: normalized.sections,
          model: aiModel(raw),
          ms: Date.now() - started,
          usage: raw?.usage ?? null,
        }
      })
    }
    if (mode === 'card-new') {
      const sourceText = String(body?.text ?? '')
      if (sourceText.trim().length === 0) throw badRequest('先贴一段文字，墨阁才知道该建一张什么卡。')
      if (sourceText.length > 6000) throw badRequest('这段文字太长了，一次最多 6,000 个字符。')
      const view = schemaView()
      const folders = Object.entries(view).map(([folder, spec]) => ({ folder, label: spec.label, fields: spec.fields, sections: spec.sections }))
      if (folders.length === 0) throw badRequest('这本书还没有可用的设定卡类型。')
      let names = []
      try {
        const book = await collectBook(dir, { includeBibleBody: false })
        names = (book.bible ?? []).slice(0, 80).map(card => `- ${card.id} · ${card.folder ?? card.kind ?? ''} · ${card.data?.name ?? card.name ?? ''}`)
      } catch {
        // 没有设定池就不给引用候选
      }
      const prompt = buildCardNewPrompt({ meta, folders, sourceText, instruction: aiClip(body?.instruction, 500), names })
      const started = Date.now()
      return await runAi(dir, 'ai-card', '墨阁判断该建什么卡', async exec => {
        const { value, raw } = await forge.llm.completeJson({
          system: prompt.system,
          user: prompt.user,
          maxTokens: 1600,
          temperature: 0.5,
          signal: exec.signal,
          exec,
          label: 'assist-card-new',
          target: forge.targetFor(meta, 'planner'),
        })
        const normalized = normalizeCardNew(value, folders)
        if (!normalized) throw new Error('墨阁没能判断出该建成哪一类卡；可以说得更具体一点，或手动选类型新建。')
        return {
          ok: true,
          mode,
          folder: normalized.folder,
          label: view[normalized.folder]?.label ?? normalized.folder,
          fields: normalized.fields,
          sections: normalized.sections,
          model: aiModel(raw),
          ms: Date.now() - started,
          usage: raw?.usage ?? null,
        }
      })
    }
    throw badRequest('不支持的智能动作。')
  }

  /** 所有 AI 辅助结果都先落提案收件箱；原返回值不变，只多带一个 proposalId。 */
  async function aiAssist(body) {
    const result = await aiAssistCore(body)
    try {
      const dir = await requireBook(body?.book)
      const mode = String(body?.mode ?? 'assist')
      const kind = `ai_assist:${mode}`
      const chapter = Number(body?.chapter) > 0 ? Math.round(Number(body.chapter)) : null
      const extra = mode === 'card-new' ? String(result?.folder ?? '') : String(body?.folder ?? body?.action ?? '')
      const saved = await createProposal(dir, {
        kind,
        chapter,
        target: extra,
        title: proposalTitle(kind, chapter, extra),
        source: 'ai-assist',
        payload: {
          mode,
          action: body?.action ? String(body.action) : '',
          folder: body?.folder ? String(body.folder) : '',
          instruction: body?.instruction ? String(body.instruction).slice(0, 500) : '',
          text: typeof result?.text === 'string' ? result.text : undefined,
          fields: result?.fields,
          sections: result?.sections,
          model: result?.model ?? '',
          resolvedFolder: result?.folder ?? '',
        },
      })
      return { ...result, proposalId: saved.id }
    } catch {
      // 提案落盘失败不毁掉已经拿到的建议；作者仍可立即预览/采用
      return result
    }
  }

  function cleanRules(value) {
    const list = Array.isArray(value) ? value : []
    const out = []
    for (const item of list) {
      const rule = aiClip(item, 300)
      if (rule.length === 0 || out.includes(rule)) continue
      out.push(rule)
      if (out.length >= 20) break
    }
    return out
  }

  /**
   * 规则口径变了之后，哪些草稿的最近审校是按旧口径做的？
   * 只读；已定稿章不看（不会因重审口径影响定稿），没有审校记录的草稿也不算。
   */
  async function reviewImpact(dir, meta, bookArg = null) {
    const book = bookArg ?? (await collectBookStable(dir, { includeBibleBody: false, lightVersions: true }))
    const version = textHash(reviewerVersionText(meta))
    // 一次扫 ledger，避免对每章都扫一遍目录（state 也会调用这个函数）。
    const entries = (await listDir(join(dir, 'ledger')))
      .filter(entry => entry.isFile() && /^review-ch\d+-.+\.md$/u.test(entry.name))
      .sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name))
    const latest = new Map()
    for (const entry of entries) {
      const text = (await readTextOr(join(dir, 'ledger', entry.name), '')) ?? ''
      const { data } = parseFrontmatter(text)
      const n = Number(data.chapter)
      if (n > 0) latest.set(n, { version: typeof data.reviewer_version === 'string' ? data.reviewer_version : '' })
    }
    const stale = []
    for (const chapter of book.chapters) {
      if (chapter.hasMain || !(chapter.versions?.length > 0)) continue
      const report = latest.get(chapter.n)
      if (report?.version && report.version !== version) stale.push(chapter.n)
    }
    stale.sort((a, b) => a - b)
    return { reviewerVersion: version, stale }
  }

  /** 作者的长期要求：加一条 / 删一条 / 整份替换。写进 book.toml 的 author_rules。 */
  async function saveRules(body) {
    const dir = await requireBook(body?.book)
    return await withBookLock(dir, 'rules', async () => {
      const meta = await readBookMeta(dir)
      let next = Array.isArray(meta.author_rules) ? cleanRules(meta.author_rules) : []
      if (Array.isArray(body?.rules)) next = cleanRules(body.rules)
      else if (typeof body?.text === 'string' && body.text.trim().length > 0) {
        const add = aiClip(body.text.replace(/\s+/gu, ' '), 300)
        if (next.includes(add)) return { ok: true, rules: next, unchanged: true }
        next = cleanRules([...next, add])
      } else if (body?.remove !== undefined) {
        const index = Number(body.remove)
        if (Number.isInteger(index) && index >= 0 && index < next.length) next = next.filter((_, i) => i !== index)
      } else {
        throw badRequest('缺少要保存的长期要求。')
      }
      meta.author_rules = next
      await writeBookMeta(dir, meta)
      const impact = await reviewImpact(dir, meta).catch(() => null)
      return { ok: true, rules: next, ...(impact ? { reviewImpact: impact } : {}) }
    })
  }

  /* ------------------------------------------------------------- 模型目录 */

  async function models() {
    const llm = ctx.llm
    const providers = []
    let list = []
    try {
      list = llm?.listProviders?.() ?? []
    } catch {
      list = []
    }
    for (const provider of list) {
      let entries = []
      try {
        entries = (await llm.listModels(provider.id)) ?? []
      } catch {
        entries = []
      }
      providers.push({
        id: provider.id,
        name: provider.name ?? provider.id,
        models: entries.map(entry => ({ id: entry.id, name: entry.name ?? entry.id })),
      })
    }
    return { default: defaultTarget(), providers }
  }

  /* ------------------------------------------------------------- 成本估算 */

  /**
   * 按这本书**自己的历史**估算还要花多少：每定稿一章平均用掉几次调用、多少 token，再乘上剩余章数。
   * 没有历史（还没定稿过）时不给数字——瞎猜一个比不猜更糟。
   */
  async function estimateOf(dir, book) {
    const raw = (await readTextOr(join(dir, 'ledger', 'usage.jsonl'), '')) ?? ''
    const rows = raw
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
    const finalized = finalizedCount(book)
    const total = targetChapters(book.meta)
    const remaining = Math.max(0, total - finalized)
    const base = { remainingChapters: remaining, totalChapters: total, finalized, calls: rows.length }
    if (finalized === 0 || rows.length === 0 || remaining === 0) return { ...base, known: false }
    let tokensIn = 0
    let tokensOut = 0
    for (const row of rows) {
      const usage = row.usage ?? {}
      tokensIn += Number(usage.inputTokens ?? usage.promptTokens ?? usage.input_tokens ?? 0) || 0
      tokensOut += Number(usage.outputTokens ?? usage.completionTokens ?? usage.output_tokens ?? 0) || 0
    }
    const callsPerChapter = rows.length / finalized
    const tokensPerChapter = (tokensIn + tokensOut) / finalized
    const budget = Math.round(Number(book.meta.budget?.max_calls) || 0)
    return {
      ...base,
      known: true,
      callsPerChapter: Math.round(callsPerChapter * 10) / 10,
      callsRemaining: Math.round(callsPerChapter * remaining),
      tokensPerChapter: Math.round(tokensPerChapter),
      tokensRemaining: Math.round(tokensPerChapter * remaining),
      // 按现在设的调用上限，还能写几章（0 = 不设上限）
      chaptersWithinBudget: budget > 0 ? Math.floor(Math.max(0, budget - rows.length) / Math.max(1, callsPerChapter)) : null,
    }
  }

  /* ------------------------------------------------------------- 书的全貌 */

  async function stateOf(bookArg) {
    const dir = await resolveBook(bookArg)
    // 界面看到的是「同一个瞬间」的书：读前后比对改动序号，被写打断就再读一遍
    const book = await collectBookStable(dir, { includeBibleBody: false, lightVersions: true })
    const health = await forge.health(dir, { book })
    const stage = await stageOf(dir, book)
    const meta = book.meta
    const words = book.chapters.reduce((sum, chapter) => sum + chapter.words, 0)
    const targetWords = Number(meta.target_words) || 0
    const lengthPolicy = resolveLengthPolicy(meta)
    // 「章节完本」与「字数达标」分开：默认 85% 达标线；作者在设置里改了本书字数门就按本书的来。
    const wordRatio = lengthPolicy.minRatio
    const wordMin = targetWords > 0 ? Math.round(targetWords * wordRatio) : 0
    const wordsMet = targetWords > 0 ? words >= wordMin : true
    remember(dir, meta)
    forge.remember(dir, book, { recent: false })

    // 体检文案里的资源 id 对作者是黑话：能换成名字就换。
    const nameById = new Map()
    for (const card of book.bible) {
      if (typeof card.data.name === 'string' && card.data.name.trim().length > 0) nameById.set(card.id, card.data.name.trim())
    }
    const humanize = text => {
      if (nameById.size === 0) return text
      let out = String(text)
      const ids = [...nameById.keys()].sort((a, b) => b.length - a.length)
      for (const id of ids) {
        if (!out.includes(id)) continue
        out = out.split(id).join(`${nameById.get(id)}`)
      }
      return out
    }
    const running = runningJobFor(dir)
    const busy = running ? null : await lockInfo(dir)
    const counts = {}
    for (const card of book.bible) counts[card.folder] = (counts[card.folder] ?? 0) + 1
    const arc = await readArc(dir).catch(() => null)
    const arcCovered = arc?.segments?.length > 0 ? Number(arc.segments[arc.segments.length - 1].to) || 0 : 0
    const scale = scaleProfile(meta)
    // 统一「要处理」影响：上游改过的未写批次、旧审校、指向不存在卡片的引用。
    const upstreamNow = await upstreamFingerprint(dir).catch(() => '')
    const staleBatches = book.batches
      .filter(batch => batch.upstream && batch.upstream !== upstreamNow && (batch.chapters ?? []).some(chapter => !book.chapters.find(item => item.n === chapter.n)?.hasMain))
      .map(batch => {
        const total = batch.chapters?.length ?? 0
        const done = (batch.chapters ?? []).filter(chapter => book.chapters.find(item => item.n === chapter.n)?.hasMain).length
        return { id: batch.id, index: batch.index, from: batch.chapters?.[0]?.n ?? null, to: batch.chapters?.at(-1)?.n ?? null, done, total }
      })
    const reviewScan = await reviewImpact(dir, meta, book).catch(() => null)
    const knownCards = new Set(book.bible.map(card => card.id))
    const dangling = new Map()
    const noteDangling = (id, chapter = null, batch = null) => {
      if (!id || knownCards.has(id)) return
      if (!dangling.has(id)) dangling.set(id, { id, chapters: [], batches: [] })
      const entry = dangling.get(id)
      if (chapter && !entry.chapters.includes(chapter)) entry.chapters.push(chapter)
      if (batch && !entry.batches.includes(batch)) entry.batches.push(batch)
    }
    for (const chapter of book.chapters) {
      for (const field of ['uses', 'plants', 'resolves']) for (const id of chapter.outline?.[field] ?? []) noteDangling(id, chapter.n)
    }
    for (const batch of book.batches) {
      for (const chapter of batch.chapters ?? []) for (const field of ['uses', 'plants', 'resolves']) for (const id of chapter[field] ?? []) noteDangling(id, null, batch.index)
    }
    const impact = {
      staleBatches,
      staleReviews: reviewScan?.stale ?? [],
      danglingRefs: [...dangling.values()].sort((a, b) => String(a.id).localeCompare(String(b.id))),
    }
    return {
      dir,
      title: meta.title,
      titlePending: Boolean(meta.title_pending),
      genre: meta.genre,
      style: meta.style,
      targetWords: Number(meta.target_words) || 0,
      chapterWords: Number(meta.chapter_words) || 0,
      lengthPolicy: {
        minRatio: lengthPolicy.minRatio,
        minGate: lengthPolicy.minGate,
        aimRatio: lengthPolicy.aimRatio,
        hardRatio: lengthPolicy.hardRatio,
        warnRatio: lengthPolicy.warnRatio,
        triggerRatio: lengthPolicy.triggerRatio,
        source: lengthPolicy.source,
        presetId: lengthPolicy.presetId,
      },
      totalChapters: stage.totalChapters,
      scale: {
        tier: scale.tier,
        label: scale.label,
        targetChapters: scale.chapters,
        rollingArc: scale.rollingArc,
        arcWindow: scale.arcWindow,
        arcCovered,
      },
      /** 章位表现在覆盖到第几章（与 targetChapters 不一致时，设置页给一键重排）。 */
      arcCoverage: { covered: arcCovered, segments: arc?.segments?.length ?? 0, target: stage.totalChapters },
      impact,
      models: meta.models ?? {},
      /** 作者的长期要求（自然语言条目；写手/规划/审校都要遵守）。 */
      authorRules: Array.isArray(meta.author_rules) ? meta.author_rules.slice(0, 30) : [],
      /** 一次面板动作最多推进几章（Run Sheet 的上限提示）。 */
      maxChaptersPerCall: Math.max(1, Number(config.maxChaptersPerCall) || 3),
      /** 本书可覆盖的写作规则（留空 = 跟随插件默认）。 */
      tuningSettings: {
        temperature: typeof meta.tuning?.temperature === 'number' ? meta.tuning.temperature : '',
        adverbBudget: Number(meta.tuning?.adverbBudget) > 0 ? Number(meta.tuning.adverbBudget) : '',
        seamGate: ['warn', 'block'].includes(String(meta.tuning?.seam_gate ?? '')) ? String(meta.tuning.seam_gate) : '',
        skipReview: meta.tuning?.skip_review === true,
        forbiddenPatterns: Array.isArray(meta.tuning?.forbidden_patterns) ? meta.tuning.forbidden_patterns : [],
        autoRevise: typeof meta.tuning?.auto_revise === 'boolean' ? meta.tuning.auto_revise : null,
        maxReviseAttempts: Number.isFinite(Number(meta.tuning?.max_revise_attempts)) && meta.tuning?.max_revise_attempts !== '' && meta.tuning?.max_revise_attempts != null ? Number(meta.tuning.max_revise_attempts) : null,
        minWordsRatio: lengthPolicy.minGate ? lengthPolicy.minRatio : '',
        aimMaxRatio: lengthPolicy.aimRatio,
        maxWordsRatio: lengthPolicy.hardRatio,
        lengthPreset: lengthPolicy.source === 'preset' ? lengthPolicy.presetId : lengthPolicy.source === 'custom' ? 'custom' : '',
        factsWriteback: typeof meta.tuning?.facts_writeback === 'boolean' ? meta.tuning.facts_writeback : null,
        characterMinds: typeof meta.tuning?.character_minds === 'boolean' ? meta.tuning.character_minds : null,
        characterPerformance: typeof meta.tuning?.character_performance === 'boolean' ? meta.tuning.character_performance : null,
      },
      /** 插件的当前默认值，界面上给「跟随默认」显示具体数字。 */
      tuningDefaults: {
        temperature: Number(config.temperature ?? 0.85),
        adverbBudget: Number(config.adverbBudget ?? 5),
        autoRevise: config.autoRevise !== false,
        maxReviseAttempts: Number(config.maxReviseAttempts ?? 2),
        factsWriteback: config.factsWriteback !== false,
        characterMinds: config.characterMinds !== false,
        characterPerformance: config.characterPerformance !== false,
        forbiddenPatterns: Array.isArray(config.forbiddenPatterns) ? config.forbiddenPatterns.length : 0,
        minWordsRatio: LENGTH_PRESETS.standard.minRatio,
        aimMaxRatio: LENGTH_PRESETS.standard.aimRatio,
        maxWordsRatio: LENGTH_PRESETS.standard.hardRatio,
      },
      batchSize: Number(meta.batch?.size) || 5,
      mode: meta.mode,
      approval: Object.fromEntries(APPROVAL_GATES.map(gate => [gate, meta.approval?.[gate] ?? 'auto'])),
      budget: await forge.budgetState(dir),
      // 作者的写法：有就给写手/审校一起用，也是「这书像我写的」的依据
      styleProfile: await readStyleProfile(dir),
      // 这本书改过几次：界面拿它判断「别人刚改过，要不要刷新」
      revision: await readRevision(dir),
      // 按这本书自己的历史估算还要花多少
      estimate: await estimateOf(dir, book),
      // 书级设置的版本号（书名/字数/章数/模型），保存时带回
      words,
      wordMin,
      wordsMet,
      finalized: finalizedCount(book),
      planned: book.chapters.filter(chapter => !chapter.hasMain && chapter.versions.length === 0 && chapter.outline).length,
      next: nextChapterNumber(book),
      rolling: book.rolling?.covered ?? null,
      stage: {
        id: stage.stage,
        label: stage.label,
        index: stage.index,
        parts: stage.parts,
        ideaStep: stage.ideaStep,
        remaining: stage.remaining,
        next: stage.next,
      },
      // 卡住的那一章：界面把「下一步」换成三个出口
      stall: stage.stall ?? null,
      seed: String(book.seed ?? ''),
      logline: String(book.idea?.data?.logline ?? ''),
      cards: counts,
      steer: await readSteer(dir),
      pending: stage.pendingItems.map(pendingView),
      chapters: book.chapters.map(chapter => {
        // 定稿时记下了采用的是第几版；之后又出现更新的版本 = 有未定稿的修改。
        const adopted = Number(String(chapter.meta?.current?.version ?? '').replace(/^v/u, '')) || 0
        const latest = chapter.versions.length > 0 ? chapter.versions[chapter.versions.length - 1].version : 0
        const draftNewer = chapter.hasMain && adopted > 0 && latest > adopted
        return {
          n: chapter.n,
          title: chapter.title,
          status: chapter.hasMain ? 'final' : chapter.versions.length > 0 ? 'draft' : chapter.outline ? 'planned' : 'empty',
          words: chapter.words,
          versions: chapter.versions.length,
          // 定稿之后又有了更新的版本：有未定稿的修改
          changed: draftNewer,
        }
      }),
      batches: book.batches.map(batch => {
        const done = batch.chapters.filter(chapter => book.chapters.find(item => item.n === chapter.n)?.hasMain).length
        const total = batch.chapters.length
        // 存量书可能还停留在 confirmed；按实际定稿数推导，别让面板说谎。
        const status = total > 0 && done === total ? 'finalized' : done > 0 ? 'reviewing' : batch.status
        return {
          id: batch.id,
          status,
          from: batch.chapters[0]?.n ?? null,
          to: batch.chapters[batch.chapters.length - 1]?.n ?? null,
          done,
          total,
        }
      }),
      health: {
        ok: health.ok,
        blocking: health.blocking,
        total: health.findings.length,
        counts: health.counts ?? null,
        // 全部返回：界面标题报的是全量计数（如「要留意 1 · 另有 12 条参考」），只给前 8 条会让
        // 作者展开后找不到那 12 条参考。体检本身已按严重度排序，条目都是截短过的短句，体积可控。
        findings: health.findings.map(item => ({
          severity: item.severity,
          scope: item.scope,
          chapter: chapterOfScope(item.scope),
          message: humanize(item.message),
          hint: item.hint ?? '',
        })),
      },
      activeJob: running?.id ?? null,
      // 没有面板任务却有活着的锁 = 对话里的工具（或另一个窗口）正在写这本书
      busy: busy ? { owner: busy.owner, at: busy.at } : null,
      lastJob: running ? null : await lastJournal(dir),
    }
  }

  function pendingView(item) {
    return {
      id: item.id,
      gate: item.gate,
      gateLabel: gateLabel(item.gate),
      key: item.key,
      title: item.title,
      summary: item.summary ?? '',
      files: item.files ?? [],
      chapter: item.chapter ?? null,
      createdAt: item.createdAt ?? 0,
      // 设定变更类的确认不挡主流程
      blocking: item.gate !== 'facts',
    }
  }

  async function chapterOf(bookArg, n) {
    const dir = await resolveBook(bookArg)
    if (!Number.isFinite(n) || n <= 0) throw badRequest('缺少章号 n')
    const chapter = await readChapterSet(dir, Number(n), { includeVersionText: true })
    const candidate = candidateOf(chapter)
    const current = candidate?.text ?? ''
    // 章纲里是 id，作者要读名字；正文自带的一级标题在面板里是冗余的。
    const cards = await readBible(dir, { includeBody: false })
    const nameById = new Map()
    for (const card of cards) {
      if (typeof card.data.name === 'string' && card.data.name.trim().length > 0) nameById.set(card.id, card.data.name.trim())
    }
    const humanize = list => (list ?? []).map(id => nameById.get(id) ?? id)
    // 这一章的关联：谁出场了、章纲要用的资源是哪几张卡（能点开看）。
    const folderById = new Map(cards.map(card => [card.id, card.folder]))
    const labelById = new Map(cards.map(card => [card.id, String(card.data.name ?? card.id)]))
    const appears = cards
      .filter(card => (Array.isArray(card.data.appears_in) ? card.data.appears_in : []).map(Number).includes(Number(n)))
      .map(card => ({ id: card.id, name: String(card.data.name ?? card.id), folder: card.folder }))
    const refs = []
    for (const [field, tag] of [['uses', '用到'], ['plants', '埋下'], ['resolves', '回收']]) {
      for (const id of chapter.outline?.[field] ?? []) {
        if (refs.some(item => item.id === id)) continue
        refs.push({ id, name: labelById.get(id) ?? id, folder: folderById.get(id) ?? 'characters', tag, known: labelById.has(id) })
      }
    }
    const body = String(current).replace(/^\s*#\s+[^\n]*\n+/u, '')
    const meta = await readBookMeta(dir)
    // 最近一次审校：正文、章纲、审校口径、本书指定审校模型任一变化都算过期（与定稿门/返修同一口径）。
    const details = current ? await forge.readReviewDetails(dir, Number(n)) : null
    const reviewerRaw = typeof meta.models?.reviewer === 'string' ? meta.models.reviewer : ''
    const reviewerSlash = reviewerRaw.indexOf('/')
    const reviewerModel = reviewerSlash > 0 ? reviewerRaw : ''
    const freshness = reviewFreshness(details, {
      textHash: textHash(current),
      outlineHash: await fileVersion(join(dir, 'chapters', chapterDir(Number(n)), 'outline.md')),
      reviewerVersion: textHash(reviewerVersionText(meta)),
      reviewerModel,
      worldEpoch: await readWorldEpoch(dir),
    })
    const fresh = freshness.fresh
    const pending = (await listPending(dir)).find(item => item.gate === 'finalize' && Number(item.chapter) === Number(n))
    return {
      n: Number(n),
      title: chapter.title,
      // 这一版的版本号：编辑后保存时带回，服务端据此判断期间有没有别人写过新版本
      baseVersion: candidate?.file ? await fileVersion(join(dir, 'chapters', chapterDir(Number(n)), candidate.file)) : '',
      status: chapter.hasMain ? 'final' : chapter.versions.length > 0 ? 'draft' : chapter.outline ? 'planned' : 'empty',
      // 定稿之后又改过：看到的是新稿，定稿还是旧的
      changed: Boolean(candidate?.pendingChange),
      version: candidate?.version ?? null,
      versions: chapter.versions.map(item => ({ id: `v${item.version}`, source: item.source, words: item.words })),
      outline: chapter.outline
        ? {
            title: chapter.outline.title,
            seam_open: chapter.outline.seam_open,
            seam_close: chapter.outline.seam_close,
            uses: humanize(chapter.outline.uses),
            plants: humanize(chapter.outline.plants),
            resolves: humanize(chapter.outline.resolves),
            summary: outlineSummary(chapter.outline.body),
          }
        : null,
      text: body.slice(0, 120000),
      // 和 /state、章列表、书架用同一个口径：整份正文文件（含一级标题）去空白后的字数。
      // 之前去掉标题后数 body，同一章在书架/列表是 1772、在章页是 1757，作者会以为丢了 15 字。
      words: current.replace(/\s+/gu, '').length,
      targetWords: Number(chapter.wordTarget) > 0 ? Number(chapter.wordTarget) : Number(meta.chapter_words) || 0,
      related: { cards: appears, refs },
      review: details
        ? {
            fresh,
            overall: details.overall,
            issues: (details.issues ?? []).slice(0, 12),
            highlights: (details.highlights ?? []).slice(0, 3),
          }
        : null,
      pendingId: pending?.id ?? null,
      // 这一章是不是「卡住了」（自动连载在这里反复过不去）
      stalled: (await readStall(dir))?.chapter === Number(n),
      // 这一章由谁写：共写方式下正文由作者执笔
      authorWrites: (meta.approval?.draft ?? 'auto') === 'manual',
    }
  }

  function outlineSummary(body) {
    const match = /##\s*本章梗概\s*\n+([\s\S]*?)(?:\n##\s|$)/u.exec(String(body ?? ''))
    return match ? match[1].trim().slice(0, 400) : ''
  }

  /* ------------------------------------------------------------- 立项 / 蓝图 */

  async function ideationOf(dir) {
    const book = await collectBook(dir)
    const stage = await stageOf(dir, book)
    return {
      seed: String(book.seed ?? ''),
      versions: {
        seed: await fileVersion(join(dir, 'outline', 'seed.md')),
        idea: await fileVersion(join(dir, 'outline', 'idea.md')),
      },
      step: stage.ideaStep,
      mode: book.meta.mode,
      interview: stage.ideation.interview,
      pitches: stage.ideation.pitches,
      idea: ideaView(book),
      title: book.meta.title,
      titlePending: Boolean(book.meta.title_pending),
    }
  }

  function ideaView(book) {
    const data = book.idea?.data
    if (!data || typeof data.logline !== 'string' || data.logline.length === 0) return null
    const text = key => (typeof data[key] === 'string' ? data[key] : '')
    return {
      logline: text('logline'),
      theme: text('theme'),
      protagonist: text('protagonist'),
      want: text('want'),
      obstacle: text('obstacle'),
      stakes: text('stakes'),
      ending_tone: text('ending_tone'),
      hook: text('hook'),
      audience: text('audience'),
      synopsis: text('synopsis'),
      titles: Array.isArray(data.titles) ? data.titles.map(String) : [],
      assumptions: Array.isArray(data.assumptions) ? data.assumptions.map(String) : [],
      auto: data.auto === true,
    }
  }

  async function blueprintOf(dir) {
    const book = await collectBook(dir)
    const stage = await stageOf(dir, book)
    const steer = await readSteer(dir)
    return {
      title: book.meta.title,
      genre: book.meta.genre,
      style: book.meta.style,
      totalChapters: stage.totalChapters,
      stage: stage.stage,
      parts: stage.parts,
      seed: String(book.seed ?? ''),
      idea: ideaView(book),
      master: book.master,
      arc: book.arc ? { text: parseFrontmatter(book.arc.text).body.trim(), segments: book.arc.segments } : null,
      steer,
      storySoFar: book.storySoFar,
      finalized: stage.finalized,
      // 编辑冲突检测的依据：打开时拿到，保存时带回
      versions: {
        master: await fileVersion(join(dir, 'outline', 'master.md')),
        arc: await fileVersion(join(dir, 'outline', 'arc.md')),
      },
    }
  }

  async function worldOf(dir) {
    const cards = await readBible(dir, { includeBody: true })
    const names = Object.fromEntries(cards.map(card => [card.id, String(card.data.name ?? card.id)]))
    // 反向引用：哪些章的章纲用到 / 埋下 / 回收这张卡（卡页上要能点回那一章）。
    const outlineRefs = {}
    try {
      const book = await collectBook(dir, { includeBibleBody: false })
      for (const chapter of book.chapters) {
        const outline = chapter.outline
        if (!outline) continue
        for (const [field, tag] of [['uses', '用到'], ['plants', '埋下'], ['resolves', '回收']]) {
          for (const id of outline[field] ?? []) {
            if (!outlineRefs[id]) outlineRefs[id] = []
            if (outlineRefs[id].some(item => item.n === chapter.n)) continue
            outlineRefs[id].push({ n: chapter.n, tag })
          }
        }
      }
      for (const list of Object.values(outlineRefs)) list.sort((a, b) => a.n - b.n)
    } catch {
      // 章纲读不到就不给反向引用，不影响设定页
    }
    const progress = await readJson2(join(dir, 'bible', '.world.json'))
    const choices = {}
    for (const [folder, schema] of Object.entries(CARD_SCHEMAS)) {
      for (const field of schema.fields) {
        const list = fieldChoices(folder, field)
        if (list) choices[`${folder}.${field}`] = list
      }
    }
    return {
      schema: schemaView(),
      choices,
      names,
      outlineRefs,
      // 每张卡带版本号：保存时若被别处改过，服务端会算出撞了哪些字段
      cards: await Promise.all(cards.map(async card => ({ ...cardView(card), version: await fileVersion(card.path) }))),
      rounds: progress?.rounds ?? null,
      failedRounds: await forge.worldHasFailedRounds(dir),
    }
  }

  /** 角色视界名册：截至第 chapter 章（缺省 = 最新定稿章）。 */
  async function mindsOf(bookArg, chapterArg) {
    const dir = await requireBook(bookArg)
    const book = await collectBook(dir, { includeBibleBody: false })
    const chapter = Number(chapterArg) > 0 ? Math.round(Number(chapterArg)) : undefined
    const roster = await loadMindRoster(dir, book, { chapter })
    return {
      book: dir,
      title: book.meta.title,
      nextChapter: roster.latestFinalized + 1,
      ...roster,
    }
  }

  async function mindSave(body) {
    const dir = await requireBook(body?.book)
    const id = String(body?.id ?? body?.character ?? '').trim()
    if (id.length === 0) throw badRequest('缺少人物 id')
    const chapter = Math.round(Number(body?.chapter))
    if (!(chapter > 0)) throw badRequest('缺少要保存到第几章')
    return await withBookLock(dir, 'mind', async () => {
      await saveMindEntry(dir, id, { ...body, id, chapter })
      const book = await collectBook(dir, { includeBibleBody: false })
      return { ok: true, ...(await mindsOf(dir, chapter)) }
    })
  }

  /**
   * 按需角色代理：只把该角色自己的卡、私有时间线和作者给的这一幕见闻交给它；
   * 它是只读的即兴提案（写入唯一发生的是 usage 账本），不进统一 /action 队列，但会进 Run 观测。
   */
  async function characterAct(body) {
    const dir = await requireBook(body?.book)
    const id = String(body?.id ?? body?.character ?? '').trim()
    if (id.length === 0) throw badRequest('缺少人物 id')
    const scene = String(body?.scene ?? '').trim()
    if (scene.length === 0) throw badRequest('先写这一幕他/她能感知到的见闻')
    if (scene.length > 4000) throw badRequest('见闻太长了：只写这一刻他能看到、听到、被告知的事，控制在 4000 字以内。')
    const question = String(body?.question ?? '').trim().slice(0, 800)
    const chapter = Number(body?.chapter) > 0 ? Math.round(Number(body.chapter)) : undefined
    const meta = await readBookMeta(dir)
    const book = await collectBook(dir, { includeBibleBody: false })
    return await runAi(dir, 'character-act', '角色代理', async exec => {
      const result = await performCharacterAct({
        llm: forge.llm,
        dir,
        book,
        id,
        chapter,
        scene,
        question,
        target: forge.targetFor(meta, 'writer'),
        exec,
      })
      let proposalId = ''
      try {
        const saved = await createProposal(dir, {
          kind: 'character_act',
          chapter: result.chapter,
          characterId: id,
          target: id,
          title: proposalTitle('character_act', result.chapter, result.character?.name ?? id),
          source: 'character-act',
          baseVersion: `ch${result.chapter}`,
          payload: { character: result.character, result: result.result, question, scene: scene.slice(0, 500) },
        })
        proposalId = saved.id
      } catch {
        // 落提案失败不丢当前屏幕上的建议
      }
      return { ok: true, ...result, ...(proposalId ? { proposalId } : {}) }
    })
  }

  /**
   * 全书检索：正文 + 设定卡。实现在 lib/find.js，对话里的 novel_read 用的是同一份。
   */
  async function searchBook(bookArg, rawQuery, rawLimit) {
    const dir = await requireBook(bookArg)
    const text = String(rawQuery ?? '').replace(/\s+/gu, ' ').trim()
    if (text.length === 0) return { q: '', terms: [], chapters: [], cards: [], total: 0, truncated: false }
    if (text.length > MAX_QUERY) throw badRequest(`搜索词太长了（最多 ${MAX_QUERY} 字）`)
    const book = await collectBook(dir, { includeBibleBody: true })
    return await findInBook(book, text, { limit: Number(rawLimit) || 60 })
  }


  /**
   * 只回一个版本号：界面拿它判断「这一页在别处有没有被改过」。
   * 单独做一个轻接口，是因为轮询不该把整本书重新读一遍。
   */
  /**
   * 一章的所有版本（新的在前）：给「版本对比 / 回到某一版」用。
   * 只回元信息，正文按需再取，免得一次把几十万字塞进浏览器。
   */
  async function versionsOf(bookArg, n) {
    const dir = await requireBook(bookArg)
    if (!(n > 0)) throw badRequest('缺少章号')
    const chapter = await readChapterSet(dir, n, { includeVersionText: false })
    // 不读正文也能判断「当前是哪一版」：有版本取最新那版，只有定稿旧书才算 main.md
    const currentFile = chapter.versions.length > 0 ? chapter.versions[chapter.versions.length - 1].file : chapter.hasMain ? 'main.md' : ''
    const currentId = chapter.versions.length > 0 ? 'v' + chapter.versions[chapter.versions.length - 1].version : chapter.hasMain ? 'main' : ''
    return {
      n,
      current: currentId,
      versions: chapter.versions
        .slice()
        .reverse()
        .map(item => ({
          id: `v${item.version}`,
          file: item.file,
          source: item.source,
          words: item.words,
          current: item.file === currentFile,
          adopted: String(chapter.meta?.current?.version ?? '') === `v${item.version}`,
        })),
      hasMain: chapter.hasMain,
    }
  }

  /** 取某一版的正文（只读，用于对比）。 */
  async function versionOf(bookArg, n, v) {
    const dir = await requireBook(bookArg)
    if (!(n > 0)) throw badRequest('缺少章号')
    const chapter = await readChapterSet(dir, n, { includeVersionText: true })
    const wanted = String(v ?? '')
    if (wanted === 'main') return { n, id: 'main', text: chapter.mainText ?? '' }
    const found = chapter.versions.find(item => `v${item.version}` === wanted || item.file === wanted)
    if (!found) throw badRequest('没有这一版')
    return { n, id: `v${found.version}`, source: found.source, words: found.words, text: found.text ?? '' }
  }

  async function revisionOf(url) {
    const dir = await requireBook(query(url, 'book'))
    const kind = query(url, 'kind')
    if (kind === 'doc') {
      const name = query(url, 'name') === 'arc' ? 'arc' : 'master'
      return { kind, name, version: await fileVersion(join(dir, 'outline', `${name}.md`)) }
    }
    if (kind === 'chapter') {
      const n = Number(query(url, 'n'))
      if (!(n > 0)) throw badRequest('缺少章号')
      const chapter = await readChapterSet(dir, n, { includeVersionText: false })
      const candidate = candidateOf(chapter)
      return { kind, n, version: candidate?.file ? await fileVersion(join(dir, 'chapters', chapterDir(n), candidate.file)) : '' }
    }
    if (kind === 'card') {
      const id = query(url, 'id')
      const cards = await readBible(dir, { includeBody: false })
      const card = cards.find(item => item.id === id)
      return { kind, id, version: card ? await fileVersion(card.path) : '' }
    }
    if (kind === 'state') return { kind, version: await fileVersion(join(dir, 'book.toml')) }
    // 整本书的改动序号：比 book.toml 的指纹准，任何受保护的写都会让它变
    if (kind === 'book') return { kind, version: String(await readRevision(dir)) }
    throw badRequest(`不认识的 kind：${kind}`)
  }

  /** 回收站：删掉的卡还在磁盘上，这里列出来让作者能找回去。 */
  async function trashOf(bookArg) {
    const dir = await requireBook(bookArg)
    const entries = await readTrash(dir)
    const items = []
    for (const entry of entries) {
      const file = join(dir, '.snapshots', 'deleted', String(entry.file ?? ''))
      items.push({ ...entry, alive: await exists(file) })
    }
    return { items, count: items.filter(item => item.alive).length }
  }

  /** 把一张卡从回收站放回原来的目录。同 id 的卡还在就先说清楚。 */
  async function restoreTrash(body) {
    const dir = await requireBook(body?.book)
    return await withBookLock(dir, 'restoreTrash', async () => {
      const id = String(body?.id ?? '')
      const entries = await readTrash(dir)
      const entry = entries.find(item => item.id === id)
      if (!entry) throw badRequest('这条回收站记录已经不在了。')
      const file = join(dir, '.snapshots', 'deleted', String(entry.file ?? ''))
      if (!(await exists(file))) throw badRequest('这个文件已经不在了，恢复不了。')
      const cards = await readBible(dir, { includeBody: false })
      if (cards.some(item => item.id === entry.cardId)) throw badRequest(`已经有一张 ${entry.cardId} 的卡了，先处理它再恢复。`)
      const folder = String(entry.folder ?? '')
      const target = join(dir, 'bible', folder, String(entry.original ?? `${entry.cardId}.md`))
      await mkdir(join(dir, 'bible', folder), { recursive: true })
      await rename(file, target)
      await dropTrash(dir, id)
      if (folder === 'locations' || folder === 'factions') await forge.rebuildMap(dir).catch(() => {})
      return { ok: true, restored: entry.cardId }
    })
  }

  async function pendingOf(dir) {
    const open = await listPending(dir)
    const all = await listPending(dir, { status: 'all' })
    return {
      open: open.map(pendingView),
      recent: all
        .filter(item => item.status !== 'open')
        .slice(-8)
        .reverse()
        .map(item => ({ ...pendingView(item), status: item.status, note: item.note ?? '' })),
    }
  }

  async function factsOf(dir) {
    const cards = await readBible(dir, { includeBody: false })
    const nameOf = id => (id ? String(cards.find(card => card.id === id)?.data?.name ?? id) : '')
    const fieldName = { location: '所在地', status: '状态', owner: '持有者', faction: '归属' }
    const entries = (await readFacts(dir)).slice(-60).reverse()
    return {
      facts: entries.map(entry => ({
        id: entry.id,
        chapter: entry.chapter,
        card: entry.card,
        name: nameOf(entry.card),
        field: fieldName[entry.field] ?? entry.field,
        from: entry.field === 'status' ? String(entry.from ?? '') : nameOf(entry.from),
        to: entry.field === 'status' ? String(entry.to ?? '') : nameOf(entry.to),
        evidence: entry.evidence ?? '',
        major: Boolean(entry.major),
        undone: Boolean(entry.undone),
        superseded: Boolean(entry.superseded),
        ...(entry.supersededReason ? { supersededReason: String(entry.supersededReason) } : {}),
      })),
    }
  }

  /* ------------------------------------------------------------- 即时写入 */

  async function saveSeed(body) {
    const dir = await requireBook(body?.book)
    const result = await forge.saveSeed(dir, String(body?.seed ?? ''))
    return { ok: true, seed: result.seed }
  }

  async function saveAnswers(body) {
    const dir = await requireBook(body?.book)
    const answers = body?.answers && typeof body.answers === 'object' ? body.answers : {}
    const interview = await forge.answerInterview(dir, { answers, skipped: body?.skipped === true })
    return { ok: true, interview }
  }

  async function saveIdea(body) {
    const dir = await requireBook(body?.book)
    const patch = body?.patch && typeof body.patch === 'object' ? body.patch : {}
    await forge.updateStoryCore(dir, patch)
    return { ok: true, ...(await ideationOf(dir)) }
  }

  /**
   * 保存总纲 / 章位表的整篇文字。
   *
   * 打开文档时客户端拿到 `baseVersion`（文件内容指纹），保存时原样带回。
   * 两者不一致 = 你看的这一份已经过期（模型在对话里改了，或在别处改了文件）。
   * 这时不直接覆盖：回 409，把磁盘那份的现状告诉界面，由作者选
   * 「用我的覆盖」（force）还是「重新载入」。
   */
  /**
   * 改一章的章纲：作者能拿主意的项（梗概、戏剧契约四句、节拍、场面类型、证据链、
   * 开场/收束接缝）。资源引用 uses/plants/resolves 仍不在这里改——它们牵扯整条链。
   */
  async function saveChapterOutline(body) {
    const dir = await requireBook(body?.book)
    const n = Math.round(Number(body?.n))
    if (!(n > 0)) throw badRequest('缺少章号')
    return await withBookLock(dir, 'saveChapterOutline', async () => {
      const current = await readChapterOutline(dir, n)
      if (!current) throw badRequest(`第 ${n} 章还没有章纲：先规划这一批，再改。`)
      const patch = {}
      for (const key of ['goal', 'opposition', 'turn', 'cost']) {
        if (typeof body?.[key] === 'string') patch[key] = String(body[key]).trim().slice(0, 160)
      }
      if (typeof body?.summary === 'string') patch.summary = String(body.summary).trim().slice(0, 400)
      for (const key of ['seam_open', 'seam_close']) {
        if (typeof body?.[key] !== 'string') continue
        const value = String(body[key]).trim().slice(0, 500)
        if (!value) throw badRequest(`${key === 'seam_open' ? '开场接缝（seam_open）' : '收束接缝（seam_close）'}不能为空：定稿要核对从哪个状态开场、必须收在哪个状态。`)
        patch[key] = value
      }
      if (body?.evidence_chain !== undefined) {
        const raw = body.evidence_chain
        const chain = normalizeEvidenceChain(raw)
        const blank = raw === null || raw === undefined
          || (typeof raw === 'string' && raw.trim().length === 0)
          || (Array.isArray(raw) && raw.length === 0)
        if (!blank) {
          if (chain.length === 0 || chain.length > 4 || chain.some(item => !item.clue || !item.inference || !item.conclusion || item.inference.length < 6)) {
            throw badRequest('证据链每条都要写清「线索：… → 推断：… → 结论：…」，推断至少 6 字且不能为空；最多 4 条，纯过场章可留空。')
          }
        }
        patch.evidence_chain = blank ? [] : chain
      }
      if (body?.beats !== undefined) {
        const raw = body.beats
        const list = Array.isArray(raw)
          ? raw
          : typeof raw === 'string'
            ? raw.split(/\r?\n+/u)
            : []
        const beats = list.map(item => String(item ?? '').replace(/\s+/gu, ' ').trim().slice(0, 100)).filter(Boolean)
        if (beats.length > 6) throw badRequest('章纲节拍最多 6 条：短章请按容量删减，别把多场戏塞进一章。')
        patch.beats = beats
      }
      if (body?.scene_types !== undefined) {
        const raw = body.scene_types
        if (Array.isArray(raw) && raw.length > 4) throw badRequest('场面类型最多写 4 个（建议 1–3 个：查证 / 对质 / 潜入…）')
        if (typeof raw === 'string' && raw.trim().length > 0 && raw.trim().split(/[,，、/|；;\s]+/u).filter(Boolean).length > 4) {
          throw badRequest('场面类型最多写 4 个（建议 1–3 个：查证 / 对质 / 潜入…）')
        }
        patch.scene_types = normalizeSceneTypes(raw)
      }
      const merged = { ...current, ...patch, ch: n }
      // 正文由字段重建：手改过 frontmatter 却留着旧正文，两处说法会打架
      await writeChapterOutline(dir, { ...merged, body: renderOutlineBody(merged) })
      const meta = await readBookMeta(dir)
      const capacity = narrativeCapacity(meta?.chapter_words)
      const over = []
      if ((merged.beats?.length ?? 0) > capacity.beats) over.push(`节拍 ${merged.beats.length} > ${capacity.beats}`)
      if ((merged.evidence_chain?.length ?? 0) > capacity.chains) over.push(`证据链 ${merged.evidence_chain.length} > ${capacity.chains}`)
      if ((merged.scene_types?.length ?? 0) > capacity.scenes) over.push(`场面类型 ${merged.scene_types.length} > ${capacity.scenes}`)
      const summaryLength = [...String(merged.summary ?? '').replace(/\s+/gu, ' ').trim()].length
      if (summaryLength > capacity.summaryChars) over.push(`梗概 ${summaryLength} 字 > ${capacity.summaryChars} 字`)
      return {
        ok: true,
        outline: await readChapterOutline(dir, n),
        ...(over.length > 0 ? { capacityWarning: `本章目标 ${capacity.words || meta?.chapter_words || 0} 字建议最多 ${capacity.scenes} 场关键戏 / ${capacity.beats} 个节拍 / ${capacity.chains} 条证据链、梗概≤${capacity.summaryChars}字；当前${over.join('、')}。作者确认要保留也可以（写手会按容量收束，但超长梗概可能让正文超章或漏掉收束）。` } : {}),
      }
    })
  }

  async function saveDoc(body) {
    const dir = await requireBook(body?.book)
    const name = String(body?.name ?? '')
    const text = String(body?.text ?? '').replace(/\r\n/gu, '\n')
    const rel = name === 'master' ? join('outline', 'master.md') : name === 'arc' ? join('outline', 'arc.md') : null
    if (!rel) throw badRequest(`不认识的文档：${name}`)
    return await withBookLock(dir, name === 'master' ? 'writeMasterOutline' : 'saveArcSegments', async () => {
      const path = join(dir, rel)
      const label = name === 'master' ? '总纲' : '章位表'
      const base = String(body?.baseVersion ?? '')
      const current = await fileVersion(path)
      if (!body?.force && base.length > 0 && current.length > 0 && base !== current) {
        const theirs = (await readTextOr(path, '')) ?? ''
        throw conflictError({
          kind: 'doc',
          name,
          current,
          theirsChars: theirs.replace(/\s+/gu, '').length,
          message: `这份${label}在你打开之后被改过（现在是 ${theirs.replace(/\s+/gu, '').length} 字）。直接保存会把它覆盖掉。`,
          theirsHead: theirs.replace(/^#+ /gmu, '').trim().split('\n').slice(0, 8).join('\n').slice(0, 400),
        })
      }
      if (name === 'master') {
        if (text.trim().length < 20) throw badRequest('总纲太短了：至少写清开端、转折和结局。')
        await writeTextAtomic(path, text.endsWith('\n') ? text : `${text}\n`)
        return { ok: true, version: await fileVersion(path) }
      }
      const result = await forge.saveArcText(dir, text)
      return { ok: true, segments: result.segments, version: await fileVersion(path) }
    })
  }

  /**
   * 逐段保存章位表：界面上一段一张卡，每张卡有名字、章号范围、写到哪、必须发生什么。
   * 章号是**权重**不是硬边界——底层 normalizeSegments 会按比例把它们摊到全书章数上
   * （改总章数之后不用手工重排）。落盘仍然走 saveArcText，和「改文字」是同一条路。
   */
  async function saveArcSegments(body) {
    const dir = await requireBook(body?.book)
    return await withBookLock(dir, 'saveArcSegments', async () => {
      const meta = await readBookMeta(dir)
      const profile = scaleProfile(meta)
      const maxSegments = profile.rollingArc ? Math.max(12, Math.ceil(profile.chapters / Math.max(1, profile.arcWindow)) * 6 + 12) : 12
      const raw = Array.isArray(body?.segments) ? body.segments : []
      if (raw.length === 0) throw badRequest('章位表至少要留一段')
      if (raw.length > maxSegments) {
        throw badRequest(profile.rollingArc
          ? `章位表最多 ${maxSegments} 段（滚动窗口可承载的段数上限）：再多就说明窗口需要拆分`
          : '章位表最多 12 段：再多就不是「几段戏」，是章纲了')
      }
      for (const [index, item] of raw.entries()) {
        const from = Number(item?.from)
        const to = Number(item?.to)
        if (!(from > 0)) throw badRequest(`第 ${index + 1} 段还没写从第几章开始`)
        if (!(to >= from)) throw badRequest(`第 ${index + 1} 段的「到第几章」不能小于「从第几章」`)
      }
      const path = join(dir, 'outline', 'arc.md')
      const current = await fileVersion(path)
      const base = String(body?.baseVersion ?? '')
      if (!body?.force && base.length > 0 && current.length > 0 && base !== current) {
        const theirs = (await readTextOr(path, '')) ?? ''
        throw conflictError({
          kind: 'doc',
          name: 'arc',
          current,
          theirsChars: theirs.replace(/\s+/gu, '').length,
          message: `章位表在你打开之后被改过（现在是 ${theirs.replace(/\s+/gu, '').length} 字）。直接保存会把它覆盖掉。`,
          theirsHead: theirs.replace(/^#+ /gmu, '').trim().split('\n').slice(0, 8).join('\n').slice(0, 400),
        })
      }
      const text = renderArc(
        raw.map(item => ({
          name: String(item?.name ?? '').trim(),
          from: Number(item?.from),
          to: Number(item?.to),
          state: String(item?.state ?? '').trim(),
          must: String(item?.must ?? '')
            .split(/[；;\n]+/u)
            .map(part => part.trim())
            .filter(Boolean),
          resolves: String(item?.resolves ?? '')
            .split(/[；;、\n]+/u)
            .map(part => part.trim())
            .filter(Boolean),
        })),
        { chapters: targetChapters(meta) },
      )
      const result = await forge.saveArcText(dir, text)
      return { ok: true, segments: result.segments, chapters: result.chapters, version: await fileVersion(path) }
    })
  }

  /**
   * 目标章数变更后的联动修复：按现有各段的相对篇幅重新铺满 1..targetChapters，
   * 保留段名 / 处境 / 必须发生 / 回收伏笔，不改正文，也不重写既有章纲。
   * 已有批次卡的 upstream 指纹会随之变旧，体检会照旧提醒「上游已变」。
   */
  async function rebalanceArc(body) {
    const dir = await requireBook(body?.book)
    return await withBookLock(dir, 'rebalanceArc', async () => {
      const meta = await readBookMeta(dir)
      const total = targetChapters(meta)
      const arc = await readArc(dir)
      if (!arc || arc.segments.length === 0) throw badRequest('还没有可重排的章位表；请先到「设定 · 章位表」里生成或写好它。')
      const before = Number(arc.segments[arc.segments.length - 1].to) || 0
      const profile = scaleProfile(meta)
      // 滚动卷弧只展开了前一个窗口：重排只重排已展开部分，绝不把 60 章窗口拉成 4000 章全书。
      const span = profile.rollingArc && before > 0 && before < total ? before : total
      const segments = normalizeSegments(arc.segments, span, { maxSegments: arc.segments.length })
      const result = await forge.saveArcText(dir, renderArc(segments, { chapters: total }))
      return { ok: true, before, chapters: result.chapters, segments: result.segments }
    })
  }

  /**
   * 保存一张设定卡。id 为空 = 新建（按名字生成 id）。
   * fields 只收这一类卡约定的字段；sections 是 [{ title, text }]。
   */
  async function saveCard(body) {
    const dir = await requireBook(body?.book)
    const folder = String(body?.folder ?? '')
    const schema = CARD_SCHEMAS[folder]
    if (!schema) throw badRequest(`不认识的设定类型：${folder}`)
    const fields = body?.fields && typeof body.fields === 'object' ? body.fields : {}
    const name = String(fields.name ?? '').trim()
    let id = String(body?.id ?? '').trim()
    const cards = await readBible(dir, { includeBody: false })
    if (id.length === 0) {
      if (name.length === 0) throw badRequest('先给它起个名字。')
      const registry = new IdRegistry(cards.map(card => card.id))
      id = registry.claim(BIBLE_KINDS[folder].idPrefix, '', name)
    } else if (!cards.some(card => card.id === id && card.folder === folder)) {
      throw badRequest('这张卡已经不在了，可能被删除或改了类型。')
    }
    // 版本前置条件：客户端只发改过的字段，并带回「加载时的版本 + 这些字段的旧值」。
    // 别人改了**同样的字段**才拦；改的是别的字段就安全合并，不打扰作者。
    const path = cardPath(dir, folder, id)
    const current = await fileVersion(path)
    const base = String(body?.baseVersion ?? '')
    const existing = cards.find(card => card.id === id) ?? null
    if (!body?.force && existing && base.length > 0 && current.length > 0 && base !== current) {
      const collisions = await fieldCollisions(existing, fields, body)
      if (collisions.length > 0) {
        throw conflictError({
          kind: 'card',
          id,
          folder,
          current,
          collisions,
          message: `这张卡在你编辑的时候被改过，而且改的是同一处：${collisions.map(item => item.label).join('、')}。`,
        })
      }
    }
    const raw = { id }
    const ids = new Set(cards.map(card => card.id))
    for (const field of schema.fields) {
      if (fields[field] === undefined) continue
      const refFolder = schema.refs?.[field]
      const value = fields[field]
      // 指向别的卡的字段：只收真实存在的 id（列表型逐项过滤），免得留下悬空的引用。
      if (refFolder && !schema.lists?.includes(field)) raw[field] = ids.has(String(value)) ? String(value) : ''
      else if (refFolder && Array.isArray(value)) raw[field] = value.map(String).filter(item => ids.has(item))
      else raw[field] = value
    }
    for (const section of Array.isArray(body?.sections) ? body.sections : []) {
      const title = String(section?.title ?? '').trim()
      if (title.length === 0 || /^[A-Za-z_]/u.test(title)) continue
      raw[title] = String(section?.text ?? '').trim().length > 0 ? String(section.text) : '（待补）'
    }
    // 作者亲手存过的卡不再标「待补」
    raw.review = ''
    await withBookLock(dir, 'saveCard', async () => {
      await upsertCard(dir, folder, raw, { overwrite: true })
      if (folder === 'locations' && Array.isArray(raw.adjacent)) await syncReverse(dir, cards, { id, folder, field: 'adjacent', entries: raw.adjacent })
      if (folder === 'factions' && Array.isArray(raw.relations)) await syncReverse(dir, cards, { id, folder, field: 'relations', entries: raw.relations })
      // 板块改成了据点：别的板块上指向它的邻接也要清掉
      if (folder === 'locations' && raw.type !== undefined && raw.type !== 'region') await syncReverse(dir, cards, { id, folder, field: 'adjacent', entries: [] })
      if (folder === 'locations' || folder === 'factions') await forge.rebuildMap(dir)
    })
    const fresh = (await readBible(dir, { includeBody: true })).find(card => card.id === id)
    return { ok: true, card: fresh ? { ...cardView(fresh), version: await fileVersion(fresh.path) } : null, merged: base.length > 0 && base !== current }
  }

  /** 删除一张卡：文件挪进 .snapshots/deleted/，不是真删；别的卡里指向它的引用不会自动清。 */
  async function deleteCard(body) {
    const dir = await requireBook(body?.book)
    const id = String(body?.id ?? '')
    const cards = await readBible(dir, { includeBody: false })
    const card = cards.find(item => item.id === id)
    if (!card) throw badRequest('这张卡已经不在了。')
    const book = await collectBook(dir)
    const usedIn = book.chapters.filter(chapter => [...(chapter.outline?.uses ?? []), ...(chapter.outline?.plants ?? []), ...(chapter.outline?.resolves ?? [])].includes(id)).map(chapter => chapter.n)
    const batchUsedIn = book.batches
      .filter(batch => (batch.chapters ?? []).some(chapter => ['uses', 'plants', 'resolves'].some(field => (chapter[field] ?? []).includes(id))))
      .map(batch => batch.index)
    const mode = String(body?.mode ?? '')
    if (!['', 'remove', 'replace', 'keep'].includes(mode)) throw badRequest('不认识的删除方式。')
    const replacementId = mode === 'replace' ? String(body?.replaceWith ?? '') : ''
    if (mode === 'replace') {
      const replacement = cards.find(item => item.id === replacementId)
      if (!replacement || replacement.id === id) throw badRequest('要替换成另一张已有的卡。')
      if (replacement.folder !== card.folder) throw badRequest('只能替换成同一类的卡（人物换人物、地点换地点……）。')
    }
    const hasRefs = usedIn.length > 0 || batchUsedIn.length > 0
    // force:true 保留旧语义（不清理引用直接删）；新客户端会显式传 mode=remove|replace|keep。
    const effectiveMode = mode || (body?.force === true ? 'keep' : '')
    if (hasRefs && effectiveMode === '') {
      const where = []
      if (usedIn.length > 0) where.push(`第 ${usedIn.slice(0, 8).join('、')}${usedIn.length > 8 ? ' 等' : ''} 章的章纲`)
      if (batchUsedIn.length > 0) where.push(`第 ${batchUsedIn.slice(0, 8).join('、')}${batchUsedIn.length > 8 ? ' 等' : ''} 批的批次卡`)
      return {
        ok: false,
        usedIn,
        batchUsedIn,
        message: `${where.join('、')}用到了它。可以选择先从这些引用里移除（或换成另一张卡），再删除。`,
      }
    }
    let cleaned = null
    await withBookLock(dir, 'deleteCard', async () => {
      if (effectiveMode === 'remove' || effectiveMode === 'replace') {
        const fresh = await collectBook(dir)
        const replaceId = effectiveMode === 'replace' ? replacementId : null
        const cleanedChapters = []
        const cleanedBatches = []
        // 章纲：uses / plants / resolves 三类资源引用里去掉它（或换成新卡）；正文文字不动。
        for (const chapter of fresh.chapters) {
          const outline = await readChapterOutline(dir, chapter.n)
          if (!outline) continue
          const patch = {}
          let touched = false
          for (const field of ['uses', 'plants', 'resolves']) {
            const before = Array.isArray(outline[field]) ? outline[field] : []
            if (!before.includes(id)) continue
            patch[field] = [...new Set(before.map(value => (value === id ? replaceId : value)).filter(Boolean))]
            touched = true
          }
          if (!touched) continue
          await writeChapterOutline(dir, { ...outline, ...patch })
          cleanedChapters.push(chapter.n)
        }
        // 批次卡正文里的 uses/plants/resolves 行：保留格式和其他文字，只动这三行里的 id 列表。
        for (const batch of fresh.batches) {
          const raw = await readTextOr(batch.path, null)
          if (raw === null) continue
          const { data, body: batchBody } = parseFrontmatter(raw)
          let changed = false
          const nextBody = batchBody.replace(/^(\s*-\s*(?:uses|plants|resolves)\s*[：:]\s*)(.*)$/gmu, (all, prefix, rest) => {
            const ids = rest
              .split(/[,，、;\s]+/u)
              .map(value => value.trim())
              .filter(value => value && value !== '—' && value !== '-' && value !== '无')
            if (!ids.includes(id)) return all
            changed = true
            const after = [...new Set(ids.map(value => (value === id ? replaceId : value)).filter(Boolean))]
            return `${prefix}${after.length > 0 ? after.join(', ') : '—'}`
          })
          if (!changed) continue
          await writeTextAtomic(batch.path, stringifyFrontmatter(data, nextBody))
          cleanedBatches.push(batch.index)
        }
        cleaned = { chapters: cleanedChapters, batches: cleanedBatches, mode: effectiveMode, ...(replaceId ? { replaceWith: replaceId } : {}) }
      }
      // 先把别的卡上指向它的邻接 / 关系清掉，再挪走文件
      if (card.folder === 'locations') await syncReverse(dir, cards, { id, folder: 'locations', field: 'adjacent', entries: [] })
      if (card.folder === 'factions') await syncReverse(dir, cards, { id, folder: 'factions', field: 'relations', entries: [] })
      const target = join(dir, '.snapshots', 'deleted')
      await mkdir(target, { recursive: true })
      const stored = `${Date.now().toString(36)}-${card.folder}-${basename(card.path)}`
      await rename(card.path, join(target, stored))
      // 记进回收站：删掉的卡要能找回来
      await addTrash(dir, {
        id: `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
        kind: 'card',
        cardId: card.id,
        folder: card.folder,
        name: String(card.data?.name ?? card.id),
        file: stored,
        original: basename(card.path),
        deletedAt: Date.now(),
        usedIn,
      })
      if (card.folder === 'locations' || card.folder === 'factions') await forge.rebuildMap(dir)
    })
    return { ok: true, ...(cleaned ? { cleaned } : {}) }
  }

  async function moveRegion(body) {
    const dir = await requireBook(body?.book)
    const result = await forge.rebuildMap(dir, { move: { id: String(body?.id ?? ''), x: Number(body?.x), y: Number(body?.y) } })
    return { ok: true, ...result }
  }

  async function reseedMap(body) {
    const dir = await requireBook(body?.book)
    const result = await forge.rebuildMap(dir, body?.reset === true ? { resetLayout: true } : { reseed: true })
    return { ok: true, ...result }
  }

  async function setMode(body) {
    const dir = await requireBook(body?.book)
    const result = await forge.setMode(dir, {
      mode: body?.mode === undefined ? undefined : String(body.mode),
      gates: body?.gates && typeof body.gates === 'object' ? body.gates : undefined,
    })
    return { ok: true, ...result }
  }

  /** 转向要求：add 一条 / remove 第 index 条（只能删还没被采纳的）。 */
  /** 直接保存作者手写的写法说明。 */
  async function saveStyle(body) {
    const dir = await requireBook(body?.book)
    const result = await forge.saveStyle(dir, String(body?.text ?? ''))
    return { ok: true, ...result }
  }

  /** 从作者贴的样文里提炼「怎么写」，存成文风档案（要调模型，走任务）。 */
  async function learnStyle(body) {
    const dir = await requireBook(body?.book)
    const sample = String(body?.sample ?? '')
    const running = runningJobFor(dir)
    if (running) throw badRequest(`这本书现在有一个任务在运行（${running.label ?? running.action}）；先等它结束或停下，再提炼写法。`)
    assertJobCapacity()
    const job = createJob('style', dir)
    const exec = execFor(dir, job.controller.signal, job.id)
    const onStep = step => push(job, step)
    job.promise = (async () => {
      onStep({ step: 'style', ok: true })
      return await forge.learnStyle(dir, { sample, save: true, exec })
    })()
      .then(result => {
        job.status = 'done'
        job.result = { profile: result.profile, saved: result.saved }
      })
      .catch(error => {
        if (job.controller.signal.aborted) {
          job.status = 'cancelled'
          job.error = '已取消。'
        } else {
          job.status = 'error'
          job.error = humanizeError(error)
        }
      })
      .finally(() => {
        job.finishedAt = Date.now()
        job.updatedAt = Date.now()
        finishRun(job)
        void journal(job, true)
        pruneJobs()
      })
    return { jobId: job.id }
  }

  async function steer(body) {
    const dir = await requireBook(body?.book)
    return await withBookLock(dir, 'steer', async () => {
      const items = await readSteer(dir)
      if (body?.remove !== undefined) {
        const index = Number(body.remove)
        if (Number.isInteger(index) && index >= 0 && index < items.length) items.splice(index, 1)
      } else {
        const text = String(body?.text ?? '').replace(/\s+/gu, ' ').trim()
        if (text.length === 0) throw badRequest('写一句你希望接下来怎么走。')
        items.push({ done: false, text: text.slice(0, 300) })
      }
      await writeSteer(dir, items)
      return { ok: true, steer: items }
    })
  }

  /** 作者自己写 / 改一章：存成新版本，不直接动定稿。 */
  async function saveDraft(body) {
    const dir0 = await requireBook(body?.book)
    const n0 = Number(body?.n)
    if (n0 > 0) {
      // 打开这一章之后，别人（模型或另一个窗口）又写了一版？
      const current = await readChapterSet(dir0, n0, { includeVersionText: true })
      const candidate = candidateOf(current)
      const currentVersion = candidate?.file ? await fileVersion(join(dir0, 'chapters', chapterDir(n0), candidate.file)) : ''
      const base = String(body?.baseVersion ?? '')
      if (!body?.force && base.length > 0 && currentVersion.length > 0 && base !== currentVersion) {
        throw conflictError({
          kind: 'chapter',
          n: n0,
          theirVersion: candidate.version,
          current: currentVersion,
          message: `你看这一章之后，它又有了新的一版（${candidate.version}）。你手上改的那份基于更早的那一版。`,
        })
      }
    }
    const dir = await requireBook(body?.book)
    const n = Number(body?.n)
    if (!(n > 0)) throw badRequest('缺少章号')
    const result = await forge.saveDraft(dir, n, String(body?.text ?? ''), { title: typeof body?.title === 'string' ? body.title : undefined })
    return { ok: true, ...result }
  }

  async function undoFact(body) {
    const dir = await requireBook(body?.book)
    const entry = await forge.undoFact(dir, String(body?.id ?? ''))
    return { ok: true, id: entry.id }
  }

  /* ---------------------------------------------------------- 后台任务 */

  function execFor(dir, signal, runId) {
    // 面板触发的调用不属于任何对话：给每个任务一个按书稳定的会话号，
    // 否则 opencode-go 网关会因为缺 x-opencode-session 直接 400。
    return {
      bookDir: dir,
      agent: { session: { id: panelSessionId(dir) } },
      ...(signal ? { signal } : {}),
      ...(runId ? { runId } : {}),
    }
  }

  async function startAction(body) {
    const action = String(body?.action ?? '')
    const dir = await requireBook(body?.book)
    const running = runningJobFor(dir)
    if (running) {
      // 同一个动作重复点（网络慢时双击）可以接上原来的任务；但别的动作不能悄悄当成已完成。
      if (running.action === action) return { jobId: running.id, reused: true }
      throw badRequest(`这本书已经有一个任务在跑（${running.label ?? running.action}）；先等它结束，或停下它再开始新的。`)
    }
    if (!ACTION_LABELS[action]) throw badRequest(`未知动作：${action}`)
    assertJobCapacity()
    // 批量动作的章号列表（一次最多 20 章，避免一次点太多把模型额度打穿）。
    // 超了整单拒绝并说清楚——以前静默 slice(0, 20)，作者以为选中的全处理了。
    const list = Array.isArray(body?.list)
      ? [...new Set(body.list.map(Number).filter(n => Number.isInteger(n) && n > 0))]
      : []
    if (list.length > 20) throw badRequest('一次最多处理 20 章；这次没有开始，请分几次选。')
    const job = createJob(action, dir, action === 'autopilot' && body?.all === true ? '全部写完' : undefined)
    const exec = execFor(dir, job.controller.signal, job.id)
    const onStep = step => push(job, step)
    const chapters = Number(body?.chapters)
    const chapter = Number(body?.chapter)
    const instruction = body?.instruction ? String(body.instruction) : undefined

    const run = async () => {
      if (action === 'autopilot') {
        const per = Math.max(1, Number(config.maxChaptersPerCall) || 3)
        const all = body?.all === true
        // 「先写 N 章就停」：作者想先看一段再决定，不必陪跑到底
        const stopAt = Math.max(0, Number(body?.stopAt) || 0)
        const runOnce = take => forge.autopilot(dir, {
          chapters: take,
          instruction,
          exec,
          onStep,
          ...(body?.holdFinalize === true ? { holdFinalize: true } : {}),
          // Run Sheet 的两个开关必须传给 Forge：以前只转交了 holdFinalize，
          // 作者勾了「这次跳过审校 / 这次强制定稿」却仍按默认流程走。
          ...(body?.skipReview === true ? { skipReview: true } : {}),
          ...(body?.force === true ? { force: true } : {}),
        })
        if (!all) return await runOnce(chapters > 0 ? chapters : 1)
        // 一口气写完：每轮最多 per 章（沿用 maxChaptersPerCall），直到完本 / 被拦住 / 要作者确认。
        // 每轮之间都落盘，所以中途取消、关应用、断电都不丢已经写好的章。
        let rounds = 0
        let last = null
        let lastFinalized = -1
        let idle = 0
        let totalWrote = 0
        // 起点：这本书现在已经定稿几章（stopAt 是绝对章号）
        const startBook = stopAt > 0 ? await collectBookStable(dir, { includeBibleBody: false }) : null
        const startFinalized = startBook ? finalizedCount(startBook) : 0
        if (stopAt > 0 && startFinalized >= stopAt) {
          // 停点已经在身后：直接按作者的要求停住，不能再写一整轮再谎报停点。
          return {
            wrote: 0,
            nextChapter: nextChapterNumber(startBook),
            finalizedTotal: startFinalized,
            totalChapters: targetChapters(startBook.meta),
            blocked: null,
            paused: null,
            complete: false,
            stoppedAt: stopAt,
            rounds: 0,
          }
        }
        for (;;) {
          rounds += 1
          // 不要越过「写到第几章就停」：一轮最多只写到这里为止
          const left = stopAt > 0 ? stopAt - Math.max(startFinalized, Number(last?.finalizedTotal ?? 0)) : 0
          const take = stopAt > 0 && left > 0 ? Math.max(1, Math.min(per, left)) : per
          last = await runOnce(take)
          totalWrote += Number(last.wrote) || 0
          if (stopAt > 0 && Number(last.nextChapter ?? 0) > stopAt) {
            // 到了作者要的地方：不是出错，是「按你说的停」
            last = { ...last, stoppedAt: stopAt }
            break
          }
          if (last.complete || last.blocked || last.paused) break
          if (exec.signal?.aborted) break
          const finalized = Number(last.finalizedTotal) || 0
          if (finalized <= lastFinalized) idle += 1
          else idle = 0
          lastFinalized = Math.max(lastFinalized, finalized)
          if (idle >= 2) {
            // 两轮都没有新章定稿：不是停在关口，而是原地打转。停下来，别烧额度
            last = { ...last, blocked: { phase: 'stalled', message: '连续两轮都没有新章定稿，先停在这里。' } }
            break
          }
        }
        return { ...last, wrote: totalWrote, rounds }
      }
      if (action === 'foundation') {
        const result = await forge.ensureFoundation(dir, { exec, onStep })
        return { ready: result.ready, paused: result.wait ?? null }
      }
      if (action === 'minds-sync') {
        return await forge.rebuildCharacterMinds(dir, {
          from: Number(body?.from) > 0 ? Number(body.from) : 1,
          to: Number(body?.to) > 0 ? Number(body.to) : undefined,
          exec,
          onStep,
        })
      }
      if (action === 'interview') {
        const interview = await forge.interview(dir, { exec, force: body?.force === true })
        return { questions: interview.questions.length }
      }
      if (action === 'pitch') {
        const pitches = await forge.pitch(dir, { exec, instruction })
        return { directions: pitches.directions.length }
      }
      if (action === 'choose') {
        const result = await forge.chooseDirection(dir, { pick: body?.pick, note: body?.note ? String(body.note) : undefined, exec })
        push(job, { step: 'idea', title: result.title, logline: result.core.logline })
        return { title: result.title }
      }
      if (action === 'core-auto') {
        const result = await forge.writeStoryCore(dir, { auto: true, note: body?.note ? String(body.note) : undefined, exec })
        push(job, { step: 'idea', title: result.title, logline: result.core.logline })
        return { title: result.title }
      }
      if (action === 'master') {
        // 重写会盖掉现有的总纲：先留一份快照，不满意可以找回。
        await snapshot(dir, 'outline', ['outline/master.md', 'outline/arc.md'])
        const result = await forge.writeMasterOutline(dir, { exec, instruction })
        push(job, { step: 'master', chars: result.chars, redo: Boolean(instruction) })
        return { chars: result.chars }
      }
      if (action === 'arc') {
        await snapshot(dir, 'outline', ['outline/arc.md'])
        const result = await forge.writeArc(dir, { exec, instruction })
        push(job, { step: 'arc', segments: result.segments.length, chapters: result.chapters, fallback: result.fallback, redo: Boolean(instruction) })
        return { segments: result.segments.length }
      }
      if (action === 'world') {
        // redo = 推倒重做（先留快照）；否则只补没做完的轮次
        if (body?.redo === true) {
          const result = await forge.ensureBible(dir, { exec, force: true })
          push(job, { step: 'world', cards: result.created, redo: true })
          return { created: result.created, warnings: result.warnings ?? [] }
        }
        const result = await forge.buildWorld(dir, { exec, onStep, instruction, retryFailed: true })
        push(job, { step: 'world', cards: result.created })
        return { created: result.created, warnings: result.warnings ?? [] }
      }
      if (action === 'approve') {
        const result = await forge.approve(dir, String(body?.id ?? ''), { decision: String(body?.decision ?? 'approve'), note: body?.note ? String(body.note) : '', exec })
        if (result.effect?.finalized) push(job, { step: 'finalize', chapter: result.effect.finalized, ok: true, words: result.effect.words })
        return { gate: result.item.gate, decision: result.item.status, effect: result.effect }
      }
      if (action === 'review-batch') {
        const results = []
        for (const [index, n] of list.entries()) {
          job.controller.signal.throwIfAborted()
          push(job, { step: 'review', chapter: n, index: index + 1, total: list.length })
          try {
            const result = await forge.reviewChapter(dir, n, { exec })
            push(job, { step: 'review', chapter: n, overall: result.overall, done: true })
            results.push({ n, ok: true, overall: result.overall })
          } catch (error) {
            if (job.controller.signal.aborted) throw error
            const message = String(error?.message ?? error)
            push(job, { step: 'review', chapter: n, error: message, done: true })
            results.push({ n, ok: false, error: message })
          }
        }
        return { reviewed: results.filter(item => item.ok).length, total: list.length, results }
      }
      if (action === 'finalize-batch') {
        const results = []
        for (const [index, n] of list.entries()) {
          job.controller.signal.throwIfAborted()
          push(job, { step: 'finalize', chapter: n, index: index + 1, total: list.length })
          try {
            const result = await forge.finalizeAndRecord(dir, n, { exec, onStep })
            push(job, { step: 'finalize', chapter: n, ok: result.ok, done: true, reasons: result.reasons, words: result.words })
            results.push({ n, ok: result.ok, reasons: result.reasons ?? [] })
          } catch (error) {
            if (job.controller.signal.aborted) throw error
            const message = String(error?.message ?? error)
            push(job, { step: 'finalize', chapter: n, error: message, done: true })
            results.push({ n, ok: false, error: message })
          }
        }
        return { finalized: results.filter(item => item.ok).length, total: list.length, results }
      }
      if (action === 'write') {
        if (!(chapter > 0)) throw badRequest('缺少章号')
        const result = await forge.writeChapter(dir, chapter, { instruction, exec })
        push(job, { step: 'write', chapter: result.n, words: result.words, version: result.version, scan: result.scan.level, done: true })
        return result
      }
      if (action === 'review') {
        const result = await forge.reviewChapter(dir, chapter, { exec, instruction })
        push(job, { step: 'review', chapter, overall: result.overall, done: true })
        return result
      }
      if (action === 'finalize') {
        const result = await forge.finalizeAndRecord(dir, chapter, { exec, version: body?.version, force: body?.force === true, skipReview: body?.skipReview === true, onStep })
        push(job, { step: 'finalize', chapter, ok: result.ok, done: true, reasons: result.reasons, words: result.words })
        return result
      }
      if (action === 'revise') {
        const picked = Array.isArray(body?.picked) ? body.picked.map(Number) : null
        const result = await forge.reviseChapter(dir, chapter, { exec, autoFinalize: body?.autoFinalize !== false, extraInstruction: instruction, picked })
        push(job, { step: 'revise', chapter, ok: Boolean(result.ok), done: true, review: result.review, version: result.version, sizing: result.sizing, words: result.words, targetWords: result.targetWords, idealMax: result.idealMax, overTargetAfter: result.overTargetAfter, overBy: result.overBy, error: result.ok ? undefined : result.reason })
        return result
      }
      if (action === 'export') {
        const book = await collectBook(dir)
        const result = await exportBook(book, { format: body?.format ?? 'md' })
        push(job, { step: 'export', done: true, path: result.path })
        // 顺带给个书内相对路径：界面上「打开导出的文件」要拿它去资源管理器定位
        return { ...result, file: relative(dir, result.path).replace(/\\/gu, '/') }
      }
      throw badRequest(`未知动作：${action}`)
    }

    job.promise = run()
      .then(result => {
        job.status = 'done'
        job.result = summarizeResult(action, result)
      })
      .catch(error => {
        if (job.controller.signal.aborted) {
          job.status = 'cancelled'
          job.error = '已取消。已经写好的部分都留着，下次从这里接着来。'
        } else {
          job.status = 'error'
          job.error = humanizeError(error)
          job.busy = error instanceof BookBusyError
        }
      })
      .finally(() => {
        job.finishedAt = Date.now()
        job.updatedAt = Date.now()
        finishRun(job)
        void journal(job, true)
        pruneJobs()
      })

    return { jobId: job.id }
  }

  function cancelJob(body) {
    const job = jobs.get(String(body?.id ?? ''))
    if (!job) return { ok: false, error: '任务不在了（可能已经结束）。' }
    if (job.status !== 'running') return { ok: true, status: job.status }
    job.cancelRequested = true
    const cancelled = forge.runs?.cancel?.(job.id)
    if (!cancelled?.ok) job.controller.abort()
    return { ok: true, status: 'cancelling' }
  }

  /** 运行观测的取消入口：面板任务与对话工具共用（对话工具的 run 也由这里中止）。 */
  async function cancelRun(body) {
    const dir = await requireBook(body?.book)
    const id = String(body?.id ?? '')
    const result = forge.runs?.cancel?.(id, { bookDir: dir })
    if (!result?.ok) return result ?? { ok: false, error: '任务不在了（可能已经结束）。' }
    const job = jobs.get(id)
    if (job) job.cancelRequested = true
    return result
  }

  /** 面板任务的会话号：同一本书稳定复用，便于网关路由与限流。 */
  function panelSessionId(dir) {
    let hash = 0
    const text = String(dir)
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0
    return `novel-forge-${hash.toString(16)}`
  }

  function createJob(action, dir, label) {
    const job = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      action,
      label: label ?? ACTION_LABELS[action] ?? action,
      book: dir,
      status: 'running',
      steps: [],
      result: null,
      error: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      controller: new AbortController(),
      journaledAt: 0,
    }
    jobs.set(job.id, job)
    try {
      forge.runs?.start?.({
        id: job.id,
        bookDir: dir,
        source: 'panel',
        action,
        label: job.label,
        controller: job.controller,
        startedAt: job.startedAt,
      })
    } catch {
      // 运行观测挂不上不影响旧的任务机制
    }
    void journal(job, true)
    return job
  }

  /** 跨书并发上限：同书仍由书锁/运行检查串行；这里只限制同时跑几本书。0 = 不限。 */
  function activeJobs() {
    return [...jobs.values()].filter(job => job.status === 'running')
  }

  function assertJobCapacity() {
    const configured = Number(config.maxConcurrentJobs)
    const limit = Number.isFinite(configured) ? Math.floor(configured) : 2
    if (limit <= 0) return
    const active = activeJobs()
    if (active.length >= limit) {
      throw badRequest(`现在已有 ${active.length} 本书在并行写作（上限 ${limit} 本）；等其中一本结束或停下，再开始这一本。`)
    }
  }

  function push(job, step) {
    const recorded = { ...step, text: describeStep(step) || undefined, at: Date.now() }
    job.steps.push(recorded)
    job.updatedAt = recorded.at
    try {
      forge.runs?.step?.(job.id, recorded)
    } catch {
      // 观测失败不影响任务
    }
    void journal(job, false)
  }

  /** 把面板 job 的终态同步到 RunManager（状态与旧 job 保持一致；暂停/被拦单独标出）。 */
  function finishRun(job) {
    if (!forge.runs?.finish) return
    let status = 'done'
    if (job.status === 'cancelled') status = 'cancelled'
    else if (job.status === 'error') status = 'error'
    else if (job.status === 'done' && job.result?.paused) status = 'waiting'
    else if (job.status === 'done' && job.result?.blocked) status = 'blocked'
    try {
      forge.runs.finish(job.id, {
        status,
        result: job.status === 'done' ? job.result ?? null : null,
        error: job.error ?? null,
      })
    } catch {
      // 观测失败不影响任务
    }
  }

  function jobView(job) {
    return {
      id: job.id,
      action: job.action,
      label: job.label,
      book: job.book,
      status: job.status,
      cancelling: job.status === 'running' && Boolean(job.cancelRequested),
      steps: job.steps,
      result: job.result,
      error: job.error,
      busy: Boolean(job.busy),
      startedAt: job.startedAt,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt ?? null,
    }
  }

  function jobOf(id) {
    const job = jobs.get(String(id ?? ''))
    if (!job) return { error: 'job not found' }
    return jobView(job)
  }

  function runningJobFor(dir) {
    for (const job of jobs.values()) {
      if (job.status === 'running' && job.book === dir) return job
    }
    return null
  }

  function pruneJobs() {
    if (jobs.size <= MAX_JOBS) return
    const finished = [...jobs.values()].filter(job => job.status !== 'running').sort((a, b) => a.startedAt - b.startedAt)
    for (const job of finished.slice(0, jobs.size - MAX_JOBS)) jobs.delete(job.id)
  }

  /**
   * 任务日志落盘：<书>/ledger/jobs/<id>.json。应用重启、插件重载后内存里的任务没了，
   * 但作者回来还能看到「上次停在哪一步」。写得不必太勤：每秒最多一次，结束时必写。
   */
  async function journal(job, force) {
    const now = Date.now()
    if (!force && now - job.journaledAt < 1000) return
    job.journaledAt = now
    try {
      const view = jobView(job)
      await writeTextAtomic(join(job.book, 'ledger', 'jobs', `${job.id}.json`), `${JSON.stringify({ ...view, steps: view.steps.slice(-60) }, null, 2)}\n`)
      if (force && job.status !== 'running') await pruneJournals(job.book)
    } catch {
      // 记不下来不影响写作
    }
  }

  async function pruneJournals(dir) {
    const base = join(dir, 'ledger', 'jobs')
    const names = (await listDir(base)).filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name).sort()
    const { rm } = await import('node:fs/promises')
    for (const name of names.slice(0, Math.max(0, names.length - JOB_JOURNAL_KEEP))) await rm(join(base, name), { force: true })
  }

  /** 最近一次任务的落盘记录。日志说「在跑」而内存里没有它 = 上次被打断了。 */
  async function lastJournal(dir) {
    const base = join(dir, 'ledger', 'jobs')
    const names = (await listDir(base)).filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name).sort()
    if (names.length === 0) return null
    const view = await readJson2(join(base, names[names.length - 1]))
    if (!view || typeof view !== 'object') return null
    const live = jobs.get(view.id)
    if (live) return jobView(live)
    const interrupted = view.status === 'running'
    return {
      id: view.id,
      action: view.action,
      label: view.label ?? ACTION_LABELS[view.action] ?? view.action,
      status: interrupted ? 'interrupted' : view.status,
      steps: Array.isArray(view.steps) ? view.steps.slice(-12) : [],
      result: view.result ?? null,
      error: interrupted ? '上次的任务被打断了（应用关闭或插件重载）。已经写好的部分都在，再点一次「下一步」就会从断点继续。' : (view.error ?? null),
      startedAt: view.startedAt ?? 0,
      updatedAt: view.updatedAt ?? 0,
      finishedAt: view.finishedAt ?? null,
    }
  }

  /* ------------------------------------------------------------ 打开 */

  /** 作者可能把稿子放在任何盘符：允许直接给一个书目录。 */
  async function openBook(body) {
    const dir = String(body?.dir ?? '').trim()
    if (dir.length === 0) throw badRequest('缺少书目录')
    if (!(await exists(join(dir, 'book.toml')))) throw badRequest(`${dir} 不是一本书（没有 book.toml）`)
    const meta = await readBookMeta(dir)
    remember(dir, meta)
    await rememberRecent(dir, meta.title)
    const view = await bookCard(dir)
    return { ok: true, book: view }
  }

  /* ------------------------------------------------------------ 调参 */

  async function tune(body) {
    const dir = await requireBook(body?.book)
    return await withBookLock(dir, 'tune', async () => {
      const meta = await readBookMeta(dir)
      if (body?.style) meta.style = String(body.style)
      applySize(meta, body)
      if (Number(body?.batchSize) > 0) meta.batch = { ...meta.batch, size: Number(body.batchSize) }
      const tuning = { ...(meta.tuning ?? {}) }
      if (body?.temperature !== undefined && body.temperature !== '') tuning.temperature = Number(body.temperature)
      if (Number(body?.adverbBudget) > 0) tuning.adverbBudget = Number(body.adverbBudget)
      meta.tuning = tuning
      await writeBookMeta(dir, meta)
      if (body?.note) {
        const path = join(dir, 'notes', 'tuning.md')
        const existing = (await readTextOr(path, '')) ?? ''
        await writeTextAtomic(path, `${existing}${existing.length > 0 ? '\n' : '# 作者微调记录\n\n'}- ${formatDate()} ${String(body.note)}\n`)
      }
      return { ok: true, style: meta.style, chapterWords: meta.chapter_words, targetWords: meta.target_words, batch: meta.batch }
    })
  }

  /* ------------------------------------------------------------ 公共 */

  async function resolveBook(bookArg) {
    const value = String(bookArg ?? '').trim()
    if (value.length === 0) {
      const listed = await listBooks()
      if (listed.books.length > 0) return listed.books[0].dir
      throw badRequest('还没有书。点「＋ 新建」，写一句你想写的故事。')
    }
    // 目录不存在时不能照常往下走：否则会凭默认值拼出一本「无题之书」，还会把这个路径记进最近列表。
    return await requireBook(value)
  }

  /** 所有会读写书内文件的接口都先过这一关：目录必须真的是一本书。 */
  /**
   * 面板只认「书架里的书」。
   *
   * 以前这里只校验「目录里有没有 book.toml」，于是任何能调到这个端口的人
   * 都可以用 `book=D:\\某处\\随便一本书` 让面板改别人的稿子。打开任意路径的
   * 唯一入口是 `/open`（作者主动打开），其余读写一律走白名单：
   * 工作区 novels/ 下的书 + extraBooks + 最近打开 + 面板见过的 + 工具刚动过的。
   */
  async function shelfKeys() {
    if (Date.now() - shelfCache.at < 1000) return shelfCache.keys
    const keys = new Set()
    const add = value => {
      if (value) keys.add(keyOfPath(String(value)))
    }
    const root = await rootDir()
    for (const entry of await listDir(root)) if (entry.isDirectory()) add(join(root, entry.name))
    for (const extra of config.extraBooks ?? []) add(extra)
    for (const item of await loadRecent().catch(() => [])) add(item?.dir)
    for (const item of known.values()) add(item.dir)
    if (forge.lastBook?.dir) add(forge.lastBook.dir)
    shelfCache = { at: Date.now(), keys }
    return keys
  }

  async function requireBook(bookArg) {
    const dir = String(bookArg ?? '').trim()
    if (dir.length === 0) throw badRequest('缺少 book')
    if (!(await exists(join(dir, 'book.toml')))) throw badRequest('这本书打不开：目录不存在，或者里面没有 book.toml。')
    const allowed = await shelfKeys()
    if (!allowed.has(keyOfPath(dir))) {
      throw badRequest('这本书不在书架里。先在书架的「打开已有书…」里打开它，或把它写进插件配置的 extraBooks。')
    }
    return dir
  }

  const dispose = service.register({
    kind: 'prefix',
    path: PREFIX,
    handler: (req, res) => {
      void handle(req, res)
    },
  })

  log(`面板路由已注册：${PREFIX}`)
  return () => {
    // 插件卸载 / 重载：还在跑的任务一并取消，别留下没人管的后台写作。
    for (const job of jobs.values()) {
      if (job.status === 'running') job.controller.abort()
    }
    jobs.clear()
    known.clear()
    dispose()
  }
}

/* --------------------------------------------------------------- 工具 */

/**
 * 改篇幅：总字数 / 每章字数 / 全书章数。只在数值真的变了时才动——
 * 设置页每次保存都会把这三项原样带上来，不能因此把作者定好的章数重算掉，
 * 更不能把一本已经完本的书悄悄改回连载。
 */
function applySize(meta, body) {
  const before = targetChapters(meta)
  const words = Number(body?.targetWords) > 0 ? Number(body.targetWords) : Number(meta.target_words)
  const each = Number(body?.chapterWords) > 0 ? Number(body.chapterWords) : Number(meta.chapter_words)
  const wordsChanged = words !== Number(meta.target_words) || each !== Number(meta.chapter_words)
  meta.target_words = words
  meta.chapter_words = each
  const wanted = Math.round(Number(body?.targetChapters) || 0)
  if (wanted > 0 && wanted !== before) meta.target_chapters = wanted
  else if (wordsChanged) {
    delete meta.target_chapters
    meta.target_chapters = targetChapters(meta)
  }
  // 目标变大了：已经完本的书回到连载，可以接着往下写。
  if (targetChapters(meta) > before && meta.stage === 'done') delete meta.stage
}

/**
 * 邻接和势力关系是双向的：作者在甲的卡上加了「挨着乙」，乙的卡上也要有「挨着甲」；
 * 甲这边删了，乙那边也要删。否则地图上这条路删不掉，两张卡各说各话。
 * entries 形如 ["对方id|附加1|附加2"]。
 */
async function syncReverse(dir, cards, { id, folder, field, entries }) {
  const wanted = new Map()
  for (const entry of entries) {
    const [to, ...rest] = String(entry).split('|')
    if (to && to !== id) wanted.set(to, rest)
  }
  for (const other of cards) {
    if (other.folder !== folder || other.id === id) continue
    const current = Array.isArray(other.data[field]) ? other.data[field].map(String) : []
    const kept = current.filter(entry => entry.split('|')[0] !== id)
    const next = wanted.has(other.id) ? [...kept, [id, ...wanted.get(other.id)].join('|')] : kept
    if (next.length === current.length && next.every((entry, index) => entry === current[index])) continue
    await upsertCard(dir, folder, { id: other.id, [field]: next }, { overwrite: true })
  }
}

/** 保存时的「过期 / 撞车」：回 409，并把对方的现状带上，让作者自己选。 */
function conflictError(payload) {
  const error = new Error(payload.message ?? '这份内容在你编辑的时候被改过')
  error.code = 'CONFLICT'
  error.payload = { conflict: true, ...payload }
  return error
}

/**
 * 这次要写的字段/小节里，哪些在磁盘上也被别人改过？
 * 客户端带回 base = { fields: {...}, sections: {...} }，是它加载卡片时的旧值。
 */
function fieldCollisions(card, fields, body) {
  const base = body?.base && typeof body.base === 'object' ? body.base : null
  const baseFields = base?.fields && typeof base.fields === 'object' ? base.fields : {}
  const baseSections = base?.sections && typeof base.sections === 'object' ? base.sections : {}
  const now = cardValues(card)
  const out = []
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (key === 'review') continue
    if (!Object.prototype.hasOwnProperty.call(baseFields, key)) continue
    const mine = Array.isArray(value) ? value.map(String) : String(value ?? '')
    if (same(mine, baseFields[key])) continue
    if (!same(now[key] ?? '', baseFields[key] ?? '')) out.push({ key, label: fieldLabelOf(card.folder, key), theirs: now[key] ?? '' })
  }
  for (const section of Array.isArray(body?.sections) ? body.sections : []) {
    const title = String(section?.title ?? '').trim()
    if (title.length === 0 || !Object.prototype.hasOwnProperty.call(baseSections, title)) continue
    const mine = String(section?.text ?? '')
    if (same(mine, baseSections[title])) continue
    if (!same(now[`§${title}`] ?? '', baseSections[title] ?? '')) out.push({ key: `§${title}`, label: title, theirs: now[`§${title}`] ?? '' })
  }
  return out
}

/** 一张卡的「字段 + 小节」摊平成可比较的键值。 */
function cardValues(card) {
  const view = cardView(card)
  const values = {}
  for (const [key, value] of Object.entries(view.fields ?? {})) values[key] = value
  for (const section of view.sections ?? []) values[`§${section.title}`] = section.text
  return values
}

/** 字段或小节的中文名（冲突提示里给人看）。 */
function fieldLabelOf(folder, key) {
  if (key.startsWith('§')) return key.slice(1)
  const schema = CARD_SCHEMAS[folder]
  const field = schema?.fields?.find(item => item.key === key)
  return field?.label ?? key
}
function badRequest(message) {
  const error = new Error(message)
  error.code = 'BAD_REQUEST'
  return error
}

/** 把卡片的字段结构（字符串 / 列表 / 嵌套）摊平成可搜的若干段文字。 */


function sameOrigin(req) {
  const origin = req.headers.origin
  if (origin) {
    try {
      return new URL(origin).host === req.headers.host
    } catch {
      return false
    }
  }
  // 浏览器发的同源 fetch 一定带 Sec-Fetch-Site: same-origin。
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase()
  if (site === 'same-origin') return true
  // 直接导航（none）或 cross-site / same-site：不能单凭这个头放行；还得看是不是本机回环。
  // （none 会让远端脚本伪造头绕过「只允许回环」，所以只有本机地址才接受 none。）
  const remote = req.socket?.remoteAddress
  const loopback = typeof remote === 'string' && remote.length > 0 ? isLoopback(remote) : false
  if (site === 'none') return loopback
  if (site.length > 0) return false
  // 非浏览器客户端（脚本、curl）不带这些头：只允许从本机回环地址访问。
  // 拿不到远端地址（离线测试里的假请求）时不拦；真实的 http 请求一定有 socket。
  if (typeof remote !== 'string' || remote.length === 0) return true
  return loopback
}

/** 回环地址判定：既接受 IPv4/IPv6，也接受打包在 IPv4 里的 ::ffff: 形式。 */
function isLoopback(address) {
  const value = String(address ?? '').toLowerCase()
  if (value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1') return true
  return value.startsWith('127.')
}

/** 路径比较键：Windows 不区分大小写，且要把 .. 与相对路径折平。 */
function keyOfPath(value) {
  let resolved = String(value)
  try {
    resolved = resolve(resolved)
  } catch {
    // 解析不了就用原串比较
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function send(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function query(url, key) {
  return url.searchParams.get(key) ?? ''
}

/** layers=faction,terrain,roads,people,labels —— 没写的图层算关；参数整个缺省 = 全开。 */
function parseLayers(value) {
  if (!value) return undefined
  const on = new Set(String(value).split(',').map(item => item.trim()))
  return Object.fromEntries(['faction', 'terrain', 'roads', 'people', 'labels'].map(name => [name, on.has(name)]))
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw badRequest('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw badRequest('请求体不是合法 JSON')
  }
}

async function readJson2(path) {
  const raw = await readTextOr(path, null)
  if (raw === null) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function chapterOfScope(scope) {
  const match = /^ch(\d+)$/u.exec(String(scope ?? ''))
  return match ? Number(match[1]) : null
}

function summarizeResult(action, result) {
  if (!result || typeof result !== 'object') return null
  if (action === 'autopilot') {
    return {
      wrote: result.wrote,
      nextChapter: result.nextChapter,
      finalizedTotal: result.finalizedTotal,
      totalChapters: result.totalChapters,
      blocked: result.blocked ?? null,
      paused: result.paused ?? null,
      complete: Boolean(result.complete),
      rounds: result.rounds ?? 1,
      stoppedAt: result.stoppedAt ?? 0,
    }
  }
  if (action === 'foundation') return { ready: result.ready, paused: result.paused ?? null }
  if (action === 'write') return { chapter: result.n, words: result.words, version: result.version, scan: result.scan?.level }
  if (action === 'review') return { chapter: result.n ?? null, overall: result.overall, issues: result.issues?.length ?? 0 }
  if (action === 'finalize') return { chapter: result.n, ok: result.ok, reasons: result.reasons ?? [], needsReview: Boolean(result.needsReview), done: Boolean(result.after?.done) }
  if (action === 'revise') return { chapter: result.n, ok: result.ok, review: result.review, version: result.version, reason: result.reason ?? null }
  if (action === 'export') return { path: result.path, file: result.file ?? null, chapters: result.chapters, words: result.words, format: result.format ?? 'md', bytes: result.bytes ?? null }
  if (action === 'review-batch') return { reviewed: result.reviewed, total: result.total, results: result.results }
  if (action === 'finalize-batch') return { finalized: result.finalized, total: result.total, results: result.results }
  return result
}

export { SIZE_PRESETS }
