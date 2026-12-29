/**
 * 墨阁 · 小说工坊 —— 作者工作台（Browser 半边）
 *
 * 设计取向：这是「稿台」，不是「管理后台」。
 *   · 打开就看见：这本书走到哪一步（点子 → 立项 → 蓝图 → 连载 → 完本）、下一步做什么。
 *   · 只有一个主行动：「下一步」。它是什么由 Host 按书的状态算好，这里只负责把它变成动作。
 *   · 要作者拿主意的地方（方向、蓝图、设定、章纲、定稿）进「等你确认」，可以先看、先改再点头。
 *   · 写作时显示实时步骤，可以离开、可以停下；停下以后已写好的都在。
 *   · 问题说人话，并直接挂到出问题的章上。
 *
 * 页面：书架 / 书工作台（含立项向导）/ 章（阅读与编辑）/ 蓝图（故事核·总纲·章位表·世界·地图·记事）/ 设置。
 *
 * 只依赖宿主提供的 react；样式全部走主题 token，不写死颜色。
 */
window.__ModuleLoader__.load({
  id: 'dsh-moge-novel-forge',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /* ------------------------------------------------------------ 状态 */

    const store = {
      open: false,
      /** 工作区内部路由：shelf | book | chapter | settings | blueprint（带 tab） */
      route: { name: 'shelf' },
      stack: [],
      books: [],
      book: null,
      state: null,
      chapter: null,
      chapterLoading: false,
      models: null,
      job: null,
      /** 项目层：只读素材库、系列状态、提案收件箱（进设置页时加载）。 */
        references: null,
        proposals: null,
        seriesStatus: null,
        projectErrors: {},
      /** Phase 0 运行观测：所有来源（面板 / 对话 / 命令）的当前运行与最近记录。 */
      runs: [],
      run: null,
      runEvents: [],
      /** 在「运行」页点开的一条历史运行（{id, loading, run, events, error}）。 */
      runPicked: null,
      runOpen: false,
      /** 0.60：已点过「知道了」的终态运行 id；同一失败条不再重复催，新失败仍会出现。 */
      runNoticeDismissed: '',
      /** 「这次怎么写」的意图确认抽屉（自然语言 → 可改清单 → 开始）。 */
      runSheet: false,
      /** 由 RunSheet 自己登记的唯一关闭入口；Esc / 卸载都走它，busy 时与按钮一致不关闭。 */
      runSheetClose: null,
      /** 请求已经发出、服务端还没返回 jobId 的动作；用于立刻禁用按钮，防止双击重复创建任务。 */
      actionPending: false,
      /** 通用请求锁：菜单、弹窗、保存等不会启动长任务的 POST。 */
      pending: {},
      loading: false,
      view: 'list',
      error: null,
      lastExport: null,
      /** P1 书架：卡片菜单 / 重命名 / 是否显示已归档 */
      menuFor: null,
      renaming: null,
      showArchived: false,
      archivedCount: 0,
      /** 书工作台的「导出」菜单开着（存 store 里，Esc 与切书才能关掉它） */
      exportMenu: null,
      /** 「全部写完」的粒度菜单：一直写完 / 先写 10 / 30 / 50 章 */
      runAllMenu: null,
      /** 全书检索：{ q, loading, result, error }。挪去别的页面再回来，搜的东西还在 */
      search: null,
      /** P2 章节：批量选择 */
      selecting: false,
      selected: [],
      /** 章列表默认只显示当前章附近的 40 章；这一位是「看全部」 */
      showAllChapters: false,
      /** P3：用量与试跑 */
      usage: null,
      /** V4：立项进度 / 蓝图 / 世界设定 / 地图 / 设定变更 */
      ideation: null,
      blueprint: null,
      world: null,
      map: null,
      minds: null,
      facts: null,
      mapOpts: { chapter: 0, layers: { faction: true, terrain: true, roads: true, people: true, labels: true }, from: '', to: '' },
      mapSel: null,
      mapEdit: false,
      mapZoom: 1,
      cardSel: null,
/** 章内编辑中 / 有未保存的修改 / 确认框 / 一句提示 */
      editing: false,
      /** 章纲编辑（只改梗概与戏剧契约四句） */
      outlineEdit: false,
      dirty: false,
      confirm: null,
      /** 保存冲突：{title, message, preview/rows, actions[]} */
      conflict: null,
      notice: null,
      /** 任务成功后接着做的事；要高亮的待确认项 */
      chain: null,
      focusPending: null,
    }
    const listeners = new Set()
    const notify = () => {
      for (const listener of listeners) {
        try {
          listener()
        } catch {
          // 单个订阅者的异常不影响其它
        }
      }
    }
    const set = patch => {
      Object.assign(store, patch)
      notify()
    }

    /* ------------------------------------------------ 书归属 / 请求令牌 */

    // 切书时旧书的迟到响应一律作废：每个读接口有自己的递增令牌，写入前同时核对
    // 「仍是最新一次请求」与「仍是当前这本书」。令牌只防串书，不改现有 API 形状。
    let stateRequestSeq = 0
    let chapterRequestSeq = 0
    let blueprintRequestSeq = 0
    let mapRequestSeq = 0
    let ideationRequestSeq = 0
    let usageRequestSeq = 0
    let projectRequestSeq = 0
    /** 当前缓存（chapter/blueprint/world/minds/map/facts…）属于哪本书。 */
    let cachedBookDir = ''
    let chapterOwnerDir = ''

    function invalidateBookLoads() {
      stateRequestSeq += 1
      chapterRequestSeq += 1
      blueprintRequestSeq += 1
      mapRequestSeq += 1
      ideationRequestSeq += 1
      usageRequestSeq += 1
      projectRequestSeq += 1
    }

    /** 当前页面的书：书内页面以路由上的书为准（store.book 可能还没跟上），书架以最近打开的书为准。 */
    function isCurrentBook(book) {
      if (!book) return false
      const route = store.route ?? {}
      if (route.name && route.name !== 'shelf') return route.book === book
      return store.book === book
    }

    /** /state 允许在书架后台刷新，但绝不能把另一本书的 state 写到已切走的页面上。 */
    function acceptsStateFor(book) {
      if (!book) return false
      const route = store.route ?? {}
      if (route.name === 'shelf') return !store.book || store.book === book
      return route.book === book
    }

    /** 换书先清掉所有书级缓存；同书内刷新保留旧内容，避免闪屏。 */
    function ensureBookCaches(book) {
      if (!book || cachedBookDir === book) return
      cachedBookDir = book
      chapterOwnerDir = ''
      set({
        chapter: null,
        chapterLoading: false,
        blueprint: null,
        world: null,
        minds: null,
        map: null,
        facts: null,
        ideation: null,
        usage: null,
      references: null,
      proposals: null,
      seriesStatus: null,
      /** 项目层三个只读面板各自的加载错误：{references?, proposals?, series?}。 */
      projectErrors: {},
        cardSel: null,
        mapSel: null,
        search: null,
      })
    }

    /* ---------------------------------------------------------- 路由 */

    /** 蓝图页的分栏。 */
    const BLUEPRINT_TABS = [
      ['core', '故事核'],
      ['master', '总纲'],
      ['arc', '章位表'],
      ['world', '世界'],
      ['minds', '角色视界'],
      ['map', '地图'],
      ['memory', '记事'],
    ]

    /** 只压路由，不压数据；返回时按路由重新取数。 */
    function go(next, { replace = false } = {}) {
      invalidateBookLoads()
      const stack = replace ? [...store.stack] : [...store.stack, store.route]
      const patch = { route: next, stack, view: next.name === 'chapter' ? 'chapter' : 'list', notice: null, exportMenu: null, runAllMenu: null }
      // 选择态只属于「书」这一层：一旦离开就收起，避免下次进来还是选择模式
      if (next.name !== 'book') Object.assign(patch, { selecting: false, selected: [] })
      if (next.name !== 'chapter') Object.assign(patch, { editing: false })
      if (next.name !== 'chapter' || next.book !== store.route?.book || Number(next.chapter) !== Number(store.route?.chapter)) {
        Object.assign(patch, { outlineEdit: false })
      }
      if (next.name !== 'book' || next.book !== store.route?.book) Object.assign(patch, { runSheet: false, runSheetClose: null })
      if (next.name !== 'runs') Object.assign(patch, { runPicked: null })
      set(patch)
    }

    /**
 * 有未保存的修改时，先问一句再走。出口永远在，只是多一次确认——
     * 这样「编辑到一半点了返回」不会悄悄丢稿。
     */
    function guarded(action) {
      if (!store.dirty) return action()
      set({
        confirm: {
    title: '有未保存的修改',
          message: '现在离开，刚才改的内容不会保存。',
          ok: '放弃修改',
          cancel: '继续编辑',
          danger: true,
          onOk: () => {
            set({ dirty: false, confirm: null, editing: false })
            action()
          },
        },
      })
      return undefined
    }

    const CLOSED = { open: false, stack: [], menuFor: null, renaming: null, exportMenu: null, runAllMenu: null, search: null, selecting: false, selected: [], showAllChapters: false, editing: false, outlineEdit: false, confirm: null, notice: null, actionPending: false, pending: {}, runSheet: false, runSheetClose: null }

    function back() {
      guarded(() => {
        const stack = [...store.stack]
        const prev = stack.pop()
        if (!prev) {
          set(CLOSED)
          return
        }
        set({ route: prev, stack, view: prev.name === 'chapter' ? 'chapter' : 'list', editing: false, outlineEdit: false, notice: null })
        void loadRoute(prev).catch(error => {
          if (sameRoute(store.route, prev)) set({ error: messageOf(error), ...(prev.name === 'book' ? { state: null } : {}) })
        })
      })
    }

    /** 按路由取数。只负责取，不动路由栈。 */
    async function loadRoute(route) {
      invalidateBookLoads()
      const targetBook = route.name === 'shelf' ? null : route.book ?? null
      if (targetBook) ensureBookCaches(targetBook)
      detachJobIfLeavingBook(route.name === 'shelf' ? null : route.book ?? null)
      if (route.name === 'shelf') {
        await refreshBooks()
        return
      }
      if (route.name === 'book') {
        // 先清空再取数：取不到就显示错误态，绝不能让上一本的数据留在屏幕上
        set({ book: route.book, state: null, ideation: null, error: null, loading: true })
        try {
          await refreshState(route.book)
        } finally {
          if (sameRoute(store.route, route)) set({ loading: false })
        }
        return
      }
      if (route.book && store.state?.dir !== route.book) {
        set({ book: route.book, state: null })
        await refreshState(route.book)
        if (!sameRoute(store.route, route)) return
      }
      if (route.name === 'chapter') {
        set({ error: null })
        await loadChapter(route.chapter)
      } else if (route.name === 'settings') {
        if (store.models === null) await loadModels()
        if (!sameRoute(store.route, route)) return
        void loadProjectPanels(route.book ?? store.book)
      } else if (route.name === 'blueprint') {
        set({ error: null })
        await loadBlueprintTab(route.tab)
      } else if (route.name === 'chapters' || route.name === 'runs') {
        // 章节列表 / 运行索引：读一次最新状态（别拿离开前的旧计数骗作者）
        set({ error: null })
        await refreshState(route.book)
      }
    }

    /** 跳转 + 取数，一步到位。 */
    function navigate(next, opts) {
      return guarded(async () => {
        go(next, opts)
        try {
          await loadRoute(next)
        } catch (error) {
          if (sameRoute(store.route, next)) set({ error: messageOf(error), loading: false, ...(next.name === 'book' ? { state: null } : {}) })
        }
      })
    }

    function sameRoute(a, b) {
      if (!a || !b) return false
      return a.name === b.name && (a.book ?? '') === (b.book ?? '') && (a.chapter ?? '') === (b.chapter ?? '') && (a.tab ?? '') === (b.tab ?? '')
    }

    async function loadModels() {
      try {
        const data = await api('/models')
        set({ models: data })
      } catch {
        set({ models: { default: null, providers: [] } })
      }
    }

    function useStore() {
      const [, bump] = React.useState(0)
      React.useEffect(() => {
        const listener = () => bump(value => value + 1)
        listeners.add(listener)
        return () => listeners.delete(listener)
      }, [])
      return store
    }

    /* ------------------------------------------------------------- API */

    const messageOf = error => String((error && error.message) || error)
    const enc = value => encodeURIComponent(value)

    async function api(path, init) {
      const response = await fetch(`/api/novel-forge${path}`, {
        credentials: 'same-origin',
        headers: init?.body ? { 'content-type': 'application/json' } : undefined,
        ...init,
      })
      const data = await response.json().catch(() => null)
      if (!response.ok) {
        const error = new Error(data?.error ?? `HTTP ${response.status}`)
        // 冲突（409）要带着「谁改了什么」回到界面，不能当成普通报错吞掉
        error.status = response.status
        error.payload = data
        throw error
      }
      return data
    }

    const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) })

    /**
     * AI 提案的收尾记账。只有调用方确认「对应的修改已经真正保存」后才 adopt；
     * 放弃 / 重新生成时 reject。这里永不抛出：提案状态记不上不该反过来否定已经成功的保存。
     */
    async function settleProposal(book, id, action = 'adopt') {
      const proposalId = String(id ?? '').trim()
      if (!book || proposalId.length === 0) return { ok: false, skipped: true }
      const verdict = action === 'reject' ? 'reject' : 'adopt'
      try {
        await post('/proposal/resolve', {
          book,
          id: proposalId,
          action: verdict,
          adoptedAs: verdict === 'adopt' ? 'author-marked' : '',
        })
        return { ok: true, id: proposalId, action: verdict }
      } catch (error) {
        return { ok: false, id: proposalId, action: verdict, error: messageOf(error) }
      }
    }

    async function settleProposals(book, ids, action = 'adopt') {
      const unique = [...new Set((Array.isArray(ids) ? ids : [ids]).map(id => String(id ?? '').trim()).filter(Boolean))]
      const results = []
      for (const id of unique) results.push(await settleProposal(book, id, action))
      return results
    }

    /** 收件箱预览：ai_intent / 章纲 / 设定卡提案没有 payload.text，按可读的字段依次回退。 */
    function proposalPreview(item) {
      const payload = item?.payload ?? {}
      const result = payload.result
      if (result && typeof result === 'object') {
        const line = [result.intent, result.action, result.speech].filter(Boolean).join(' / ')
        if (line) return line
      } else if (typeof result === 'string' && result.trim().length > 0) return result
      if (typeof payload.text === 'string' && payload.text.trim().length > 0) return payload.text
      const intent = payload.intent
      if (intent && typeof intent === 'object') {
        const summary = [intent.summary, intent.instruction, intent.request, payload.request, Array.isArray(intent.notes) ? intent.notes.join('；') : '']
          .find(value => typeof value === 'string' && value.trim().length > 0)
        if (summary) return summary
      }
      if (typeof payload.request === 'string' && payload.request.trim().length > 0) return payload.request
      const fields = payload.fields && typeof payload.fields === 'object' ? payload.fields : null
      if (fields) {
        const preferred = ['summary', 'name', 'logline', 'goal', 'instruction', 'description']
        const values = []
        for (const key of preferred) {
          const value = fields[key]
          if (typeof value === 'string' && value.trim().length > 0) values.push(value.trim())
        }
        for (const [key, value] of Object.entries(fields)) {
          if (preferred.includes(key)) continue
          if (Array.isArray(value) && value.length > 0) values.push(`${key}：${value.map(String).join('、')}`)
          else if (typeof value === 'string' && value.trim().length > 0) values.push(`${key}：${value.trim()}`)
        }
        if (values.length > 0) return values.join('；')
      }
      const sections = Array.isArray(payload.sections) ? payload.sections : []
      const sectionText = sections.map(section => String(section?.text ?? '').trim()).filter(Boolean).join('；')
      if (sectionText) return sectionText
      if (typeof payload.instruction === 'string' && payload.instruction.trim().length > 0) return payload.instruction
      if (typeof payload.scene === 'string' && payload.scene.trim().length > 0) return payload.scene
      if (typeof payload.question === 'string' && payload.question.trim().length > 0) return payload.question
      return ''
    }

    /** 两个值算不算一样（数组按顺序比，其余按字符串比）。 */
    function sameValue(a, b) {
      if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a ?? []) === JSON.stringify(b ?? [])
      return String(a ?? '') === String(b ?? '')
    }

    /**
     * 即时保存。撞上「别人已经改过」时不是报错，而是让作者选：
     *   · 重新载入（丢掉我的修改）
     *   · 用我的覆盖（对文档/卡片）或另存为新版本（对章）
     * after = 保存成功后要刷新什么；onReload = 冲突时选择「重新载入最新」后做什么。
     * 两条路必须分开：重新载入什么都没保存，不能复用保存成功的文案和选中状态。
     */
    async function save(path, body, after, onReload) {
      try {
        const result = await post(path, body)
        set({ error: null })
        if (typeof after === 'function') await after(result)
        return result
      } catch (error) {
        if (error?.payload?.conflict) {
          openConflict({ path, body, payload: error.payload, after, onReload })
          return null
        }
        set({ error: messageOf(error) })
        return null
      }
    }

    /**
     * 保存冲突的处理对话框。三种冲突各自给三个动作，
     * 默认动作用「保住两边的稿子」而不是覆盖。
     */
    function openConflict({ path, body, payload, after, onReload }) {
      const forceSave = async extra => {
        set({ conflict: null })
        try {
          const result = await post(path, { ...body, ...extra })
          set({ error: null, dirty: false, notice: '已保存。' })
          if (typeof after === 'function') await after(result)
        } catch (error) {
          set({ error: messageOf(error) })
        }
      }
      const reload = async () => {
        set({ conflict: null, dirty: false })
        try {
          if (typeof onReload === 'function') await onReload()
          else if (typeof after === 'function') await after(null, { reloaded: true })
        } catch (error) {
          set({ error: messageOf(error) })
        }
      }
      if (payload.kind === 'doc') {
        const label = payload.name === 'master' ? '总纲' : '章位表'
        set({
          conflict: {
            title: `${label}在你编辑的时候被改过`,
            message: payload.message,
            preview: payload.theirsHead,
            previewLabel: '磁盘上现在是这一份',
            actions: [
              { label: '重新载入最新的', run: reload },
              { label: '用我的覆盖', primary: true, run: () => forceSave({ force: true }) },
            ],
          },
        })
        return
      }
      if (payload.kind === 'chapter') {
        set({
          conflict: {
            title: '这一章又有了新的一版',
            message: `${payload.message} 你的改法可以另存成一个新版本，两版都留着；也可以先看看对方写的。`,
            actions: [
              { label: '看看对方那版', run: reload },
              { label: '另存为新版本', primary: true, run: () => forceSave({ force: true }) },
            ],
          },
        })
        return
      }
      // 卡片：把撞车的字段列出来，让作者决定
      const collisions = payload.collisions ?? []
      set({
        conflict: {
          title: '这张卡被改过了',
          message: payload.message ?? '这张卡在你编辑的时候被改过。',
          rows: collisions.map(item => ({ label: item.label, value: String(item.theirs ?? '（空）').slice(0, 160) })),
          rowsLabel: '磁盘上现在是这样',
          actions: [
            { label: '重新载入最新的', run: reload },
            { label: '用我的（覆盖这几处）', primary: true, run: () => forceSave({ force: true }) },
          ],
        },
      })
    }


    let pollTimer = 0
    let jobAttachSeq = 0
    /** 等某个任务终态的界面回调（如提炼写法）：重挂轮询不丢等待者，终态时统一通知。 */
    const jobWaiters = new Map()
    function waitForJob(jobId, onFinish) {
      if (typeof onFinish !== 'function') return
      const key = String(jobId)
      const list = jobWaiters.get(key) ?? []
      list.push(onFinish)
      jobWaiters.set(key, list)
    }
    function notifyJobWaiters(job) {
      const key = String(job?.id ?? '')
      const list = jobWaiters.get(key)
      if (!list || list.length === 0) return
      jobWaiters.delete(key)
      for (const fn of list) {
        try {
          fn(job)
        } catch {
          // 某个界面的收尾回调失败，不影响任务本身
        }
      }
    }
    // 长任务进行中，书页的 state（书名/已定稿数/字数）不能只停在开跑那一刻：
    // /job 的 steps 有新进展时同步一次 /state；按步数变化 + 2.5 秒节流，不跟着 1.2 秒轮询猛打 /state。
    let jobStateSync = { jobId: '', steps: -1, at: 0, inFlight: false }
    function jobStateSyncDue(sync, jobId, steps, now = Date.now(), minMs = 2500) {
      if (!jobId || !Number.isFinite(steps) || sync?.inFlight) return false
      if (sync?.jobId === jobId && sync?.steps === steps) return false
      if (sync?.jobId === jobId && now - (Number(sync?.at) || 0) < minMs) return false
      return true
    }
    function stopPolling() {
      // 让还在路上的旧 /job 响应失效：它回来时不能再把 job 塞回 store 或重新挂定时器。
      jobAttachSeq += 1
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = 0
      }
    }

    /**
     * 切书 / 回书架时只卸下当前这本书的任务轮询——后台任务继续跑在服务端。
     * 不把 A 书的 running job 留在 B 书页面上挡住按钮；回到 A 书时
     * refreshState 会用 /state 的 activeJob 重新挂上。
     */
    function detachJobIfLeavingBook(toBook) {
      if (!store.job) return
      if (toBook && store.job.book === toBook) return
      notifyJobWaiters({ ...store.job, status: 'detached', detached: true })
      stopPolling()
      set({ job: null, chain: null, actionPending: false })
    }

    async function refreshBooks(all = store.showArchived) {
      const data = await api(`/books${all ? '?all=1' : ''}`)
      set({ books: data.books ?? [], archivedCount: data.archived ?? 0, trashCount: Number(data.trashCount) || 0 })
    }

    /** 服务端已无活动任务，本地却还留着 running 的旧 job：该清掉，别锁死下一步。 */
    function staleJobAfterState(state, job, book) {
      return Boolean(!state?.activeJob && job?.status === 'running' && (!job.book || job.book === book))
    }

    /** 轮询回来的任务是否仍属于当前页面的书；旧任务在后台继续跑，不能把进度塞给别的书。 */
    function jobBelongsToBook(job, book) {
      return Boolean(job?.id && (!job.book || job.book === book))
    }

    async function refreshState(dir) {
      const book = dir ?? store.book
      if (!book) return
      const request = ++stateRequestSeq
      const state = await api(`/state?book=${enc(book)}`)
      if (request !== stateRequestSeq || !acceptsStateFor(book)) return
      set({ state, book, error: null })
      safeSet('novel-forge:book', book)
      void loadUsage(book)
      const stage = state.stage?.id
      if (stage === 'seed' || stage === 'idea') await loadIdeation(book).catch(() => {})
      if (request !== stateRequestSeq || !acceptsStateFor(book)) return
      if (state.activeJob) {
        if (store.job?.id !== state.activeJob || !pollTimer) await attachJob(state.activeJob)
      } else if (staleJobAfterState(state, store.job, book)) {
        // 服务端已明确没有活动任务，但客户端还在拿旧 job 锁着按钮（轮询在页面切换时丢过一帧）。
        // 以 /state 为准收尾，不然作者会看到一个永远「正在搭建蓝图」、下一步全禁用的书。
        stopPolling()
        set({ job: null, actionPending: false })
      }
    }

    async function loadUsage(book) {
      const request = ++usageRequestSeq
      try {
        const usage = await api(`/usage?book=${enc(book)}`)
        if (request !== usageRequestSeq || !isCurrentBook(book)) return
        set({ usage })
      } catch {
        if (request !== usageRequestSeq || !isCurrentBook(book)) return
        set({ usage: null })
      }
    }

    async function loadIdeation(dir) {
      const book = dir ?? store.book
      if (!book) return
      const request = ++ideationRequestSeq
      const ideation = await api(`/ideation?book=${enc(book)}`)
      if (request !== ideationRequestSeq || !isCurrentBook(book)) return
      set({ ideation })
    }

    /** 项目层三件：素材库、系列、提案收件箱。只读加载；失败不挡住设置页。 */
    async function loadProjectPanels(book) {
      if (!book) return
      const request = ++projectRequestSeq
      const q = `book=${enc(book)}`
      // 三个只读接口各自独立：一个失败只记它自己的错误，不清空其它已成功的数据。
      const [refResult, proposalResult, seriesResult] = await Promise.allSettled([
        api(`/references?${q}`),
        api(`/proposals?${q}`),
        api(`/series?${q}`),
      ])
      if (request !== projectRequestSeq || !isCurrentBook(book)) return
      const next = {}
      const errors = { ...(store.projectErrors ?? {}) }
      if (refResult.status === 'fulfilled') {
        next.references = refResult.value
        delete errors.references
      } else errors.references = messageOf(refResult.reason)
      if (proposalResult.status === 'fulfilled') {
        next.proposals = Array.isArray(proposalResult.value?.proposals) ? proposalResult.value.proposals : []
        delete errors.proposals
      } else errors.proposals = messageOf(proposalResult.reason)
      if (seriesResult.status === 'fulfilled') {
        next.seriesStatus = seriesResult.value
        delete errors.series
      } else errors.series = messageOf(seriesResult.reason)
      next.projectErrors = errors
      set(next)
    }

    /** 蓝图页按分栏取数：世界和地图各有自己的接口，其余共用一份蓝图数据。 */
    async function loadBlueprintTab(tab = 'core') {
      const book = store.route?.book ?? store.book
      if (!book) return
      const request = ++blueprintRequestSeq
      const q = `book=${enc(book)}`
      if (tab === 'world') {
        const world = await api(`/world?${q}`)
        if (request !== blueprintRequestSeq || !isCurrentBook(book)) return
        set({ world })
        return
      }
      if (tab === 'minds') {
        const minds = await api(`/minds?${q}`)
        if (request !== blueprintRequestSeq || !isCurrentBook(book)) return
        set({ minds })
        return
      }
      if (tab === 'map') {
        const [world] = await Promise.all([api(`/world?${q}`), loadMap(undefined, book)])
        if (request !== blueprintRequestSeq || !isCurrentBook(book)) return
        set({ world })
        return
      }
      const blueprint = await api(`/blueprint?${q}`)
      if (request !== blueprintRequestSeq || !isCurrentBook(book)) return
      set({ blueprint })
      if (tab === 'memory') {
        const facts = (await api(`/facts?${q}`)).facts ?? []
        if (request !== blueprintRequestSeq || !isCurrentBook(book)) return
        set({ facts })
      }
    }

    async function loadMap(patch, bookArg) {
      const book = bookArg ?? store.route?.book ?? store.book
      if (!book) return
      const request = ++mapRequestSeq
      const opts = { ...store.mapOpts, ...(patch ?? {}) }
      if (!isCurrentBook(book)) return
      set({ mapOpts: opts })
      const params = new URLSearchParams({ book })
      if (opts.chapter) params.set('chapter', String(opts.chapter))
      const layers = Object.entries(opts.layers)
        .filter(([, on]) => on)
        .map(([name]) => name)
      params.set('layers', layers.join(',') || 'none')
      if (opts.from && opts.to) {
        params.set('from', opts.from)
        params.set('to', opts.to)
      }
      try {
        const map = await api(`/map?${params.toString()}`)
        if (request !== mapRequestSeq || !isCurrentBook(book)) return
        set({ map })
      } catch (error) {
        // 过期请求的失败不再污染当前页面的错误条。
        if (request !== mapRequestSeq || !isCurrentBook(book)) return
        throw error
      }
    }

    async function attachJob(jobId, options = {}) {
      stopPolling()
      const attachToken = jobAttachSeq
      waitForJob(jobId, options?.onFinish)
      const finish = job => notifyJobWaiters(job)
      jobStateSync = { jobId: '', steps: -1, at: 0, inFlight: false }
      async function syncStateDuringJob(currentJobId, job) {
        const steps = Array.isArray(job?.steps) ? job.steps.length : 0
        if (!jobStateSyncDue(jobStateSync, currentJobId, steps)) return
        const book = job?.book || store.book
        if (!book || book !== store.book || !isCurrentBook(book)) return
        jobStateSync = { jobId: currentJobId, steps, at: Date.now(), inFlight: true }
        try {
          const request = ++stateRequestSeq
          const state = await api(`/state?book=${enc(book)}`)
          // 返回时任务已结束/切书：让 afterJob 或新页面拿最新状态，别用旧快照覆盖。
          if (request !== stateRequestSeq || store.book !== book || !isCurrentBook(book) || store.job?.id !== currentJobId || store.job?.status !== 'running') return
          set({ state, error: null })
          void loadUsage(book)
          const stage = state.stage?.id
          if (stage === 'seed' || stage === 'idea') await loadIdeation(book).catch(() => {})
        } catch {
          // 状态同步失败不影响 /job 轮询；下一个新步骤再试。
        } finally {
          jobStateSync.inFlight = false
        }
      }
      const tick = async () => {
        try {
          const job = await api(`/job?id=${enc(jobId)}`)
          if (attachToken !== jobAttachSeq) return
          if (!job?.id) throw new Error(job?.error === 'job not found' ? '这个任务的记录不在了（应用可能重启过）。已经写好的部分都在，再点一次「下一步」会从断点继续。' : (job?.error ?? '读不到任务状态'))
          if (!jobBelongsToBook(job, store.book)) {
            // 已离开这本书：卸下这里的轮询，任务仍在后台推进；回书时由 /state.activeJob 重挂。
            if (store.job?.id === jobId) {
              stopPolling()
              set({ job: null, chain: null, actionPending: false })
              finish({ ...job, status: job.status === 'running' ? 'detached' : job.status, detached: true })
            }
            return
          }
          set({ job, actionPending: false })
          if (job.status !== 'running') {
            stopPolling()
            await afterJob(job)
            finish(job)
          } else {
            void syncStateDuringJob(jobId, job)
          }
        } catch (error) {
          if (attachToken !== jobAttachSeq) return
          const message = messageOf(error)
          stopPolling()
          set({ job: null, chain: null, actionPending: false, error: message })
          await refreshState().catch(() => {})
          finish({ id: jobId, status: 'error', error: message, book: store.book })
        }
      }
      await tick()
      if (attachToken === jobAttachSeq && store.job?.status === 'running' && !pollTimer) pollTimer = setInterval(tick, 1200)
    }

    /** 任务结束：刷新这本书，以及当前页面正在看的那部分数据；成功的话接着做约好的下一步。 */
    async function afterJob(job) {
      const chain = store.chain
      set({ chain: null })
      await refreshState().catch(() => {})
      const route = store.route
      if (route.name === 'chapter' && !store.dirty) await loadChapter(route.chapter).catch(() => {})
      if (route.name === 'blueprint' && !store.dirty) await loadBlueprintTab(route.tab).catch(() => {})
      if (route.name === 'shelf') await refreshBooks().catch(() => {})
      if (job.status === 'done' && typeof chain === 'function') chain(job)
    }

    /* ------------------------------------------------------ 运行观测（Run Dock） */

    /**
     * 每本书的 run 统一从 /runs 发现（面板任务、对话工具、命令都在里面）。
     * 有运行中任务就每 ~650ms 增量拉事件；没有就每 ~1.4s 看一眼是否有人从别处开始了任务。
     * 数据写入 store.run / store.runs / store.runEvents，刷新页面、切走再回来都能恢复。
     */
    let runWatchTimer = 0
    let runWatch = { book: '', id: '', seq: 0, finished: '' }

    function stopRunWatch({ clear = false } = {}) {
      if (runWatchTimer) {
        window.clearTimeout(runWatchTimer)
        runWatchTimer = 0
      }
      runWatch = { book: '', id: '', seq: 0, finished: '' }
      if (clear) set({ runs: [], run: null, runEvents: [], runOpen: false })
    }

    function scheduleRunWatch(ms = 1400) {
      if (runWatchTimer) return
      runWatchTimer = window.setTimeout(() => {
        runWatchTimer = 0
        void runWatchTick()
      }, ms)
    }

    function currentRunBook() {
      return store.route.book ?? store.state?.dir ?? store.book ?? null
    }

    async function runWatchTick() {
      const book = currentRunBook()
      if (!store.open) return
      if (!book) {
        scheduleRunWatch(2000)
        return
      }
      if (runWatch.book !== book) {
        runWatch = { book, id: '', seq: 0, finished: '' }
        set({ runs: [], run: null, runEvents: [] })
      }
      let active = false
      try {
        if (!runWatch.id) {
          const data = await api(`/runs?book=${enc(book)}`)
          if (runWatch.book !== book) {
            scheduleRunWatch(50)
            return
          }
          const list = Array.isArray(data?.runs) ? data.runs : []
          set({ runs: list })
          const running = list.find(item => item.status === 'running')
          if (running?.id) {
            runWatch.id = running.id
            runWatch.seq = 0
            set({ run: running, runEvents: [] })
          }
        }
        if (runWatch.id) {
          active = true
          const data = await api(`/run?id=${enc(runWatch.id)}&book=${enc(book)}&since=${runWatch.seq}`)
          if (runWatch.book !== book) {
            scheduleRunWatch(50)
            return
          }
          if (!data?.run) {
            runWatch.id = ''
            runWatch.seq = 0
            set({ run: null, runEvents: [] })
          } else {
            const events = Array.isArray(data.events) ? data.events : []
            if (events.length > 0) {
              runWatch.seq = Math.max(runWatch.seq, Number(data.seq) || runWatch.seq)
              set({ runEvents: [...(store.runEvents ?? []), ...events].slice(-400) })
            } else if (Number(data.seq) > runWatch.seq) runWatch.seq = Number(data.seq)
            set({ run: data.run })
            if (data.run.status !== 'running') {
              const finishedId = data.run.id
              if (runWatch.finished !== finishedId) {
                runWatch.finished = finishedId
                if (currentRunBook() === book) {
                  void refreshState(book).catch(() => {})
                  if (store.route.name === 'chapter' && !store.dirty) void loadChapter(store.route.chapter).catch(() => {})
                  if (store.route.name === 'blueprint' && !store.dirty) void loadBlueprintTab(store.route.tab).catch(() => {})
                  // 在书架上时面板任务轮询已经卸下：完成后必须把书架卡片的“正在写”/进度刷新掉。
                  if (store.route.name === 'shelf') void refreshBooks().catch(() => {})
                }
              }
              runWatch.id = ''
              runWatch.seq = 0
              active = false
            }
          }
        }
      } catch {
        // 观测接口失败不打扰阅读；下一次再试
      }
      scheduleRunWatch(active && runWatch.id ? 650 : 1400)
    }

    function startRunWatch() {
      stopRunWatch()
      scheduleRunWatch(200)
    }

    /** 点开一条历史运行：按 id 读回完整的时间线 / 结果，不改动正在跑的 run。 */
    async function openRunHistory(id) {
      const book = currentRunBook()
      if (!book || !id) return
      set({ runPicked: { id, loading: true, run: null, events: [], error: '' } })
      try {
        const data = await api(`/run?id=${enc(id)}&book=${enc(book)}`)
        // 切书之后才回来的旧响应不要显示到新书上。
        if (currentRunBook() !== book) return
        if (!data?.run) throw new Error('这条运行记录读不到了（可能已经被清理）。')
        set({ runPicked: { id, loading: false, run: data.run, events: Array.isArray(data.events) ? data.events : [], error: '' } })
      } catch (error) {
        if (currentRunBook() !== book) return
        set({ runPicked: { id, loading: false, run: null, events: [], error: messageOf(error) } })
      }
    }

    async function cancelActiveRun() {
      const run = store.run
      if (!run || run.status !== 'running') return
      try {
        await post('/run/cancel', { id: run.id, book: run.bookDir ?? currentRunBook() })
        set({ run: { ...run, cancelling: true }, error: null })
      } catch (error) {
        set({ error: messageOf(error) })
      }
    }

    /** 0.60：停下前先确认，避免误触把正在调用的这一步丢掉；确认按钮默认焦点仍在「继续运行」。 */
    function requestCancelRun() {
      const run = store.run
      if (!run || run.status !== 'running' || run.cancelling) return
      ask({
        title: '先停下这次运行？',
        message: `「${run.label || '这次运行'}」正在跑。停下会保留已经写好的部分，但当前正在调用的这一步不会保存；之后可以接着写。`,
        ok: '停下',
        cancel: '继续运行',
        danger: true,
        onOk: () => void cancelActiveRun(),
      })
    }

    function runTerminalLabel(status) {
      return {
        error: '上次运行出错了',
        blocked: '运行被拦住了',
        cancelled: '运行已停下',
        interrupted: '运行被打断了',
      }[status] ?? `运行${runStatusText(status)}`
    }

    function runTerminalSummary(run) {
      if (run.status === 'error') return run.error || '原因没记下来，点「查看」看时间线。'
      if (run.status === 'blocked') return '有一步没通过校验；已经写好的不会丢，点「查看」看卡在哪。'
      if (run.status === 'cancelled') return '已经写好的都留着；点「查看」确认停在哪，再决定要不要继续。'
      return '应用可能重启过；已经写好的都在，点「查看」确认停在哪。'
    }

    function runTerminalHint(run) {
      if (run.status === 'error') return '已经写好的内容不会丢。先看上面的错误或时间线里失败的调用，再回概览重试。'
      if (run.status === 'blocked') return '按提示修改后回概览再点下一步；已经写好的部分都保留。'
      if (run.status === 'cancelled') return '已经写好的都保留。回概览点「接着写」会从断点继续。'
      return '应用可能重启过。已经写好的都在，回概览点「接着写」继续。'
    }

    /**
     * 领一个后台任务。then = 任务成功后接着做的事（例如「采用并继续」）。
     * 同一本书同时只跑一个任务：已经有任务在跑时接上它，不另起一个。
     */
    async function runAction(action, extra = {}, then) {
      const book = store.book
      if (!book || store.actionPending || store.job?.status === 'running') return { accepted: false, reused: false }
      // 必须在 await /action 之前置位：慢网时用户连点两次，否则会创建两个任务。
      // 这些都是挂在主按钮旁的一次性菜单：一旦开始跑任务就收起，别让它盖着进度或残留到下一次。
      set({ actionPending: true, error: null, notice: null, chain: typeof then === 'function' ? then : null, exportMenu: null, runAllMenu: null })
      try {
        const { jobId, reused } = await post('/action', { action, book, ...extra })
        if (reused) set({ chain: null, notice: '这本书已经有一个任务在跑，先等它结束。' })
        await attachJob(jobId)
        return { accepted: true, reused: Boolean(reused) }
      } catch (error) {
        set({ chain: null, error: messageOf(error) })
        return { accepted: false, reused: false }
      } finally {
        set({ actionPending: false })
      }
    }

    /** 不会启动长任务的 POST：同一 key 的请求未结束前，后续点击直接忽略。 */
    async function pendingPost(key, path, body) {
      if (store.pending?.[key]) return null
      set({ pending: { ...store.pending, [key]: true } })
      try {
        return await post(path, body)
      } finally {
        const next = { ...store.pending }
        delete next[key]
        set({ pending: next })
      }
    }

    async function cancelJob() {
      const job = store.job
      if (!job || job.status !== 'running') return
      try {
        await post('/cancel', { id: job.id })
        set({ job: { ...job, cancelling: true } })
      } catch (error) {
        set({ error: messageOf(error) })
      }
    }

    /**
     * 「下一步」：这本书现在该做的那一件事。阶段和文案由 Host 算好（state.stage.next），
     * 这里只负责把它变成动作。
     */
    function triggerNext() {
      const state = store.state
      const next = state?.stage?.next
      if (!state) return
      if (!next) {
        void runAction('autopilot', { chapters: 1 })
        return
      }
      switch (next.action) {
        case 'pending':
          set({ focusPending: next.pendingId ?? null })
          if (store.route.name !== 'book') void navigate({ name: 'book', book: state.dir })
          break
        case 'seed':
        case 'answer':
        case 'choose':
          // 这几步要作者动手：立项向导就在页面上
          if (store.route.name !== 'book') void navigate({ name: 'book', book: state.dir })
          break
        case 'interview':
          void runAction('interview')
          break
        case 'pitch':
          void runAction('pitch')
          break
        case 'foundation':
          void runAction('foundation')
          break
        case 'write-self':
          void openChapter(next.chapter, { edit: true })
          break
        case 'export': {
          // 完本后的主按钮先打开格式菜单：别替作者默认成 Markdown，想导 epub 还得去旁边找。
          // 格式菜单画在概览的 NextBlock 里；章节页也长着同一个「导出成书」主按钮，
          // 在章节页直接 set exportMenu 会点了没反应——先回概览，等书状态加载好再开菜单。
          if (store.route.name === 'book') {
            set({ exportMenu: state.dir })
            break
          }
          const moved = navigate({ name: 'book', book: state.dir })
          if (moved && typeof moved.then === 'function') {
            void moved.then(() => {
              if (store.route.name === 'book' && store.route.book === state.dir) set({ exportMenu: state.dir })
            })
          }
          break
        }
        default:
          void runAction('autopilot', { chapters: 1 })
      }
    }

    async function loadChapter(n) {
      const route = store.route ?? {}
      const book = route.book ?? store.book
      const number = Math.round(Number(n))
      if (!book || route.name !== 'chapter' || !(number > 0) || Number(route.chapter) !== number) return
      const stillWanted = () =>
        store.route?.name === 'chapter' && store.route?.book === book && Number(store.route?.chapter) === number && isCurrentBook(book)
      if (cachedBookDir !== book) ensureBookCaches(book)
      const request = ++chapterRequestSeq
      // 同一本书内重载同一章时保留旧稿避免闪一下；换书后同章号绝不能沿用上一本的正文。
      const keep = chapterOwnerDir === book && store.chapter?.n === number ? store.chapter : { n: number }
      set({ book, view: 'chapter', chapterLoading: true, chapter: keep })
      try {
        const chapter = await api(`/chapter?book=${enc(book)}&n=${number}`)
        if (request !== chapterRequestSeq || !stillWanted()) return
        chapterOwnerDir = book
        set({ chapter, chapterLoading: false })
      } catch (error) {
        if (request !== chapterRequestSeq || !stillWanted()) return
        set({ chapterLoading: false, error: messageOf(error) })
      }
    }

    /** 打开一章。edit = 直接进编辑（共写方式下「写第 N 章」用）。 */
    function openChapter(n, { edit = false } = {}) {
      return guarded(async () => {
        const book = store.book ?? store.route.book
        if (!book) return
        // 章→章是"翻页"，不是"进入新页面"：替换当前路由，别把返回栈撑高
        go({ name: 'chapter', book, chapter: n }, { replace: store.route.name === 'chapter' })
        set({ editing: edit, outlineEdit: false, dirty: false })
        await loadChapter(n)
      })
    }

    async function openBookPath(dir) {
      const result = await post('/open', { dir })
      await refreshBooks()
      await navigate({ name: 'book', book: result.book.dir })
      return result
    }

    /* --------------------------------------------------- 自动化上报 */

    // 给「模拟用户操作」用的自查通道：面板把当前视图和关键控件的屏幕位置报给 Host，
    // 外部驱动据此点精确坐标、按真实状态断言，而不是靠猜坐标 + 猜像素。
    let reportTimer = 0
    function reportUi() {
      // 生产环境完全不上报：这条通道只在自动化（__NOVEL_FORGE_DEBUG__）里开，
      // 后端也要 config.debug 才收，两边都不开时连请求都不发。
      if (typeof window === 'undefined' || !window.__NOVEL_FORGE_DEBUG__) return
      if (reportTimer) return
      reportTimer = window.setTimeout(() => {
        reportTimer = 0
        try {
          const dpr = window.devicePixelRatio || 1
          const rectOf = el => {
            const r = el.getBoundingClientRect()
            return {
              x: Math.round((r.left + r.width / 2) * dpr),
              y: Math.round((r.top + r.height / 2) * dpr),
              w: Math.round(r.width * dpr),
              h: Math.round(r.height * dpr),
            }
          }
          const rows = []
          for (const el of document.querySelectorAll('[data-nf-row]')) {
            rows.push({ n: Number(el.getAttribute('data-nf-row')), ...rectOf(el) })
          }
          const cards = []
          for (const el of document.querySelectorAll('[data-nf-book]')) {
            cards.push({ key: el.getAttribute('data-nf-book'), ...rectOf(el) })
          }
          const actions = []
          for (const el of document.querySelectorAll('[data-nf-action]')) {
            actions.push({ name: el.getAttribute('data-nf-action'), ...rectOf(el) })
          }
          const opens = []
          for (const el of document.querySelectorAll('[data-nf-open]')) opens.push(rectOf(el))
          void fetch('/api/novel-forge/ui', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              open: store.open,
              route: store.route.name,
              book: store.route.book ?? null,
              chapter: store.route.chapter ?? store.chapter?.n ?? null,
              books: (store.books ?? []).length,
              title: store.state?.title ?? null,
              dpr,
              rows,
              cards,
              actions,
              opens,
              at: Date.now(),
            }),
          }).catch(() => {})
        } catch {
          // 上报失败不影响面板
        }
      }, 120)
    }

    async function saveTuning(patch) {
      const book = store.book
      if (!book) return
      try {
        await post('/tune', { book, ...patch })
        await refreshState()
        set({ error: null })
      } catch (error) {
        set({ error: messageOf(error) })
      }
    }

    function safeGet(key) {
      try {
        return window.localStorage.getItem(key)
      } catch {
        return null
      }
    }
    function safeSet(key, value) {
      try {
        window.localStorage.setItem(key, value)
      } catch {
        // 隐私模式忽略
      }
    }

    /* ---------------------------------------------------------- 自动保存 */

    // 正在写的东西先落在浏览器里：关掉页面、切走、应用崩了都还在。
    // 只在本地，不上传；保存成功就清掉，恢复之后也清掉。

    const draftKeyOf = (book, kind, id) => `novel-forge:draft:${book}:${kind}:${id}`
    const createDraftKey = 'novel-forge:draft:create'
    const settingsDraftKeyOf = book => `novel-forge:draft:${book}:settings`

    function loadDraft(key) {
      const raw = safeGet(key)
      if (!raw) return null
      try {
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed.text === 'string' ? parsed : null
      } catch {
        return null
      }
    }

    function putDraft(key, value) {
      safeSet(key, JSON.stringify(value))
    }

    function dropDraft(key) {
      try {
        window.localStorage.removeItem(key)
      } catch {
        // 隐私模式忽略
      }
    }

    /**
     * 自动保存：停止输入 1.5 秒后把当前内容写到本机。
     * 返回 { draft, savedAt, discard, clear }；draft 是「上次没提交就离开」的那一份。
     */
    function useAutoDraft({ key, value, enabled = true }) {
      const [savedAt, setSavedAt] = React.useState(0)
      const [draft, setDraft] = React.useState(() => (enabled ? loadDraft(key) : null))
      const initialValue = React.useRef(value)
      React.useEffect(() => {
        // 已有草稿只提示，不自动覆盖作者刚打开时看到的正式内容。
        if (!enabled || value === initialValue.current) return undefined
        if (typeof value !== 'string' || value.trim().length === 0) return undefined
        const timer = window.setTimeout(() => {
          putDraft(key, { text: value, at: Date.now() })
          setSavedAt(Date.now())
        }, 1500)
        return () => window.clearTimeout(timer)
      }, [key, value, enabled])
      return {
        draft,
        savedAt,
        discard: () => {
          dropDraft(key)
          setDraft(null)
        },
        clear: () => {
          dropDraft(key)
          setDraft(null)
          initialValue.current = ''
        },
      }
    }

    /** 表单对象也能复用同一套草稿：整份 JSON 存本机，不 upload。 */
    const objectDraftShouldWrite = (enabled, writeWhen, serialized, initialSerialized) => Boolean(enabled && writeWhen && serialized !== initialSerialized)

    function useObjectDraft(key, value, enabled = true, writeWhen = true) {
      const [draft, setDraft] = React.useState(() => {
        if (!enabled) return null
        try {
          const raw = safeGet(key)
          const parsed = raw ? JSON.parse(raw) : null
          return parsed && parsed.value && typeof parsed.value === 'object' ? parsed : null
        } catch {
          return null
        }
      })
      const serialized = JSON.stringify(value)
      // 没改过的表单不该在 1.5 秒后自己变成一份「草稿」：那样下次进来会提示一份和正式内容一模一样的草稿。
      const initialSerialized = React.useRef(serialized)
      const timerRef = React.useRef(0)
      const cancelTimer = () => {
        if (!timerRef.current) return
        window.clearTimeout(timerRef.current)
        timerRef.current = 0
      }
      React.useEffect(() => {
        // writeWhen 只管「要不要写草稿」，不拦读取旧的：设置页草稿要能恢复，
        // 但只有作者真改脏了才该存。页面自己给高级选项补默认值（如试跑模型 B）不算编辑。
        cancelTimer()
        if (!objectDraftShouldWrite(enabled, writeWhen, serialized, initialSerialized.current)) return undefined
        timerRef.current = window.setTimeout(() => {
          timerRef.current = 0
          putDraft(key, { value, at: Date.now() })
        }, 1500)
        return cancelTimer
      }, [key, serialized, enabled, writeWhen])
      const clearDraft = () => {
        cancelTimer()
        dropDraft(key)
        setDraft(null)
      }
      return {
        draft,
        discard: clearDraft,
        clear: clearDraft,
      }
    }

    /** 「上次有一份没提交的草稿」的提示条：正文草稿是 {text, at}，表单草稿是 {value, at}。 */
    function DraftBanner({ draft, onRestore, onDiscard, restoreLabel }) {
      if (!draft) return null
      const when = draft.at ? new Date(draft.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''
      const isText = typeof draft.text === 'string'
      const chars = isText ? draft.text.replace(/\s+/gu, '').length : 0
      return h(
        'div',
        { className: 'nf-draftbar', role: 'status' },
        h('span', { className: 'nf-draftbar-text' }, isText ? `这里有一份没保存的草稿（${when}，${chars} 字）` : `这里有一份没保存的表单草稿（${when}）`),
        h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'draft-restore', onClick: onRestore }, restoreLabel ?? '接着写'),
        h('button', { type: 'button', className: 'nf-ghost', 'data-nf-action': 'draft-discard', onClick: onDiscard }, '丢掉'),
      )
    }


    /* -------------------------------------------------------- 外部改动提示 */

    // 模型在对话里改了、或者你在别处改了文件：这一页不会自己知道。
    // 空闲时轻轮询一个版本号（只读一个文件），发现变了就提示，不抢你正在打的字。

    function useExternalWatch(target, version) {
      // 离线渲染测试与手工排查用：置 true 就当「别处已经改过」，不需要真的等定时器
      const forced = Boolean(typeof window !== 'undefined' && window.__NOVEL_FORGE_FORCE_EXTERNAL__)
      const [changed, setChanged] = React.useState(forced)
      React.useEffect(() => {
        setChanged(false)
        if (!target || !version) return undefined
        let stopped = false
        const tick = async () => {
          if (stopped || typeof document !== 'undefined' && document.hidden) return
          try {
            const params = new URLSearchParams({ book: target.book, kind: target.kind })
            if (target.n) params.set('n', String(target.n))
            if (target.name) params.set('name', target.name)
            if (target.id) params.set('id', target.id)
            const data = await api(`/revision?${params.toString()}`)
            if (!stopped && data?.version && data.version !== version) setChanged(true)
          } catch {
            // 轮询失败不该打扰写作：下一轮再说
          }
        }
        const timer = window.setInterval(tick, 6000)
        return () => {
          stopped = true
          window.clearInterval(timer)
        }
      }, [target?.book, target?.kind, target?.n, target?.name, target?.id, version])
      return changed
    }

    /** 「这一页在别处被改过」的提示条：只提示，不自动刷新（自动刷新会吃掉你正在打的东西）。 */
    function ExternalBanner({ show, text, onReload }) {
      if (!show) return null
      return h(
        'div',
        { className: 'nf-extbar', role: 'status' },
        h('span', { className: 'nf-extbar-text' }, text ?? '这一页在别处被改过'),
        h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'external-reload', onClick: onReload }, '重新载入'),
      )
    }

    /* ------------------------------------------------------------ 文案 */

    const STEP_TEXT = {
      plan: '规划这一批的章纲',
      reuse: '这一章已有草稿，先审校',
      write: '写正文',
      review: '审校',
      revise: '按审校清单返修',
      finalize: '定稿',
      rolling: '更新前情摘要',
      export: '导出成书',
    }

    const STATUS = {
      final: { label: '定稿', color: 'var(--dsw-alias-state-success-primary)' },
      draft: { label: '草稿', color: 'var(--dsw-alias-state-warn-primary)' },
      planned: { label: '章纲', color: 'var(--dsw-alias-state-idle-primary)' },
      empty: { label: '待规划', color: 'var(--dsw-alias-border-l2)' },
    }

    const pad = n => String(n ?? 0).padStart(3, '0')

    function stepLine(step) {
      if (!step) return ''
      // 新版 Host 会把每一步的人话带过来；老数据才走下面的本地拼法
      if (typeof step.text === 'string' && step.text.length > 0) return step.text
      const base = STEP_TEXT[step.step] ?? step.step
      if (step.step === 'write' && step.chapter) return `写第 ${step.chapter} 章${step.words ? `（${step.words} 字）` : ''}`
      if (step.step === 'plan' && step.batch) return `规划 ${step.batch}（${(step.chapters ?? []).map(n => `第${n}章`).join('、')}）`
      if (step.step === 'review' && step.chapter) return `审校第 ${step.chapter} 章${step.overall ? `（${step.overall}）` : ''}`
      if (step.step === 'revise' && step.chapter) {
        const status = step.ok ? '（已通过）' : step.ok === false ? '（仍有问题）' : ''
        const sizing = step.sizing ? ` · ${step.sizing}` : ''
        const over = step.overTargetAfter && step.idealMax ? ` · 仍超目标上限 ${step.idealMax} 字` : ''
        return `返修第 ${step.chapter} 章${status}${sizing}${over}`
      }
      if (step.step === 'finalize' && step.chapter) return `定稿第 ${step.chapter} 章${step.ok ? `（${step.words} 字）` : ''}`
      if (step.step === 'rolling') return step.error ? '前情摘要失败（不影响正文）' : `前情摘要覆盖到第 ${step.covered} 章`
      return base
    }

    /* ------------------------------------------------------------ 样式 */

    const CSS = `
/* 主题变量：墨赭与内部描边都要分深浅两套（主题给的 border-l1 在浅色下只有 4% 黑，几乎看不见） */

/* 头部 */
.nf-head{padding:30px 24px 18px;border-bottom:1px solid var(--nf-line);}
.nf-title-row{display:flex;align-items:flex-start;gap:12px;}
.nf-title{margin:0;flex:1;min-width:0;font-size:21px;font-weight:650;letter-spacing:.01em;line-height:1.3;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-close{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#6b6b70);font-size:19px;
  cursor:pointer;padding:2px 6px;border-radius:7px;line-height:1;flex:none;}
.nf-close:hover{background:var(--nf-soft);color:var(--dsw-alias-label-primary,#1c1c1e);}
.nf-meta{font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);margin-top:7px;letter-spacing:.01em;}

/* 版面 */
.nf-body{flex:1;overflow:auto;padding:22px 24px 34px;}
.nf-block{margin-bottom:30px;}
.nf-body > .nf-block:last-child{margin-bottom:0;}
.nf-sec-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px;}
.nf-sec-title{display:flex;align-items:center;gap:9px;font-size:12px;font-weight:600;letter-spacing:.1em;
  color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-sec-title::before{content:"";width:12px;height:2px;border-radius:1px;background:var(--nf-ink);}
.nf-sec-link{font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);cursor:pointer;background:none;border:0;
  padding:2px 0;font:inherit;}
.nf-sec-link:hover{color:var(--dsw-alias-label-primary,#1c1c1e);}

/* 进度 */
/* 全书地图：一章一格，点哪格跳哪章；每 10 章一簇，簇间留缝 */
.nf-mapwrap{margin:8px 0 14px;}
.nf-map{display:flex;flex-wrap:wrap;gap:9px 11px;}
.nf-map-chunk{display:flex;gap:3px;}
.nf-legend{display:flex;flex-wrap:wrap;gap:14px;margin-top:8px;font-size:11px;
  color:var(--dsw-alias-label-secondary,#8a8a8f);}
.nf-legend-item{display:inline-flex;align-items:center;gap:5px;}
.nf-legend-note{color:var(--nf-ink);}
/* 悬停提示：固定高度，免得鼠标扫过地图时整页上下跳 */
.nf-map-hint{min-height:18px;margin-top:6px;font-size:11.5px;line-height:1.5;
  color:var(--dsw-alias-label-secondary,#8a8a8f);}
.nf-legend .nf-cell{display:inline-block;width:10px;height:10px;border-radius:2px;cursor:default;}
.nf-legend .nf-cell.empty{opacity:.75;}
.nf-find-lead{margin:8px 0 0;}
.nf-cell{width:13px;height:15px;padding:0;border:1px solid transparent;border-radius:3px;box-sizing:border-box;
  background:var(--nf-soft);cursor:pointer;}
.nf-cell:hover{border-color:var(--nf-ink);}
.nf-cell.final{background:var(--nf-ink);}
.nf-cell.draft{background:var(--nf-ink-soft);}
.nf-cell.planned{background:transparent;border:1px dashed var(--nf-line);}
.nf-cell.empty{background:transparent;border:1px solid var(--nf-line);opacity:.4;}
.nf-cell.changed{outline:2px solid #c9922e;outline-offset:1px;}
.nf-cell.stalled{outline:2px solid #c0504d;outline-offset:1px;}
/* 章列表折叠提示：240 章只显示当前这一段，想看全再展开 */
.nf-morech{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:2px 0 8px;}
.nf-progress{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;}
.nf-count{font-size:34px;font-weight:620;line-height:1;font-variant-numeric:tabular-nums;letter-spacing:-.01em;}
.nf-count small{font-size:13px;font-weight:400;color:var(--dsw-alias-label-secondary,#6b6b70);margin-left:7px;}
.nf-pct{font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);padding-bottom:4px;font-variant-numeric:tabular-nums;}
.nf-bar{height:3px;border-radius:999px;background:var(--nf-line);overflow:hidden;margin-top:13px;}
.nf-bar span{display:block;height:100%;border-radius:999px;background:var(--nf-ink);}
.nf-nextline{display:flex;justify-content:space-between;gap:12px;margin-top:12px;font-size:12px;
  color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-nextline b{color:var(--dsw-alias-label-primary,#1c1c1e);font-weight:600;font-variant-numeric:tabular-nums;}

/* 动作 */
.nf-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:20px;}
.nf-sub-head{margin:22px 0 8px;padding-top:16px;border-top:1px solid var(--nf-line);
  display:flex;flex-direction:column;gap:4px;}
.nf-sub-head b{font-size:12.5px;}
.nf-sub-head span{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-sec-count{font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);font-variant-numeric:tabular-nums;}
/* 动手之前先知道代价 */
.nf-predict{margin-top:9px;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#8a8a8f);}
/* 预算用掉多少，一根细条比一个分数快 */
.nf-budgetbar{height:3px;border-radius:2px;background:var(--nf-soft);margin:6px 0 0;overflow:hidden;}
.nf-budgetbar span{display:block;height:100%;background:var(--nf-ink-soft);}
.nf-btn{font:inherit;font-size:13px;padding:0 16px;height:38px;border-radius:9px;cursor:pointer;flex:none;
  border:1px solid var(--nf-line);background:transparent;color:var(--dsw-alias-label-primary,#1c1c1e);
  transition:background .12s,border-color .12s,opacity .12s;}
.nf-btn:hover{background:var(--nf-soft);}
/* 次要但确实是「主操作」的按钮（例如按勾选返修）：描边和浅底让它一眼看出来能点 */
.nf-btn.accent{border-color:var(--nf-ink-soft);background:color-mix(in srgb,var(--nf-ink) 8%,transparent);font-weight:550;}
.nf-btn.accent:hover{background:color-mix(in srgb,var(--nf-ink) 15%,transparent);}
.nf-btn:disabled{opacity:.4;cursor:not-allowed;}
.nf-btn.primary{flex:1;height:42px;font-size:14px;font-weight:600;border-color:transparent;
  background:var(--dsw-alias-brand-primary,#fff);color:var(--dsw-alias-bg-base,#111);}
.nf-btn.primary:hover{filter:brightness(.94);}
.nf-btn.secondary{flex:1;height:42px;}
.nf-ghost{border:0;background:none;color:var(--dsw-alias-label-secondary,#6b6b70);font:inherit;font-size:12px;
  padding:6px 4px;cursor:pointer;}
.nf-ghost:hover{color:var(--dsw-alias-label-primary,#1c1c1e);}
.nf-ghost:disabled{opacity:.4;cursor:not-allowed;}

/* 写作进行中 */
.nf-job{margin-top:18px;padding:12px 14px 12px 16px;border-radius:10px;
  background:var(--dsw-alias-bg-layer-1,#fafafa);border-left:2px solid var(--nf-ink);}
.nf-job-title{font-size:12.5px;font-weight:600;display:flex;align-items:center;gap:8px;}
.nf-dot{width:6px;height:6px;border-radius:50%;background:var(--nf-ink);animation:nf-pulse 1.1s infinite;}
@keyframes nf-pulse{0%,100%{opacity:.3}50%{opacity:1}}
.nf-steps{margin:8px 0 0;padding:0;list-style:none;font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-steps li{padding:2px 0;}
.nf-steps li b{color:var(--dsw-alias-label-primary,#1c1c1e);font-weight:500;}

/* 批量选择 */
.nf-batchbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:7px 9px;margin-bottom:8px;
  border-radius:9px;border:1px solid var(--nf-line);background:var(--nf-soft);font-size:12px;}
.nf-batchbar .nf-btn{height:28px;padding:0 10px;font-size:12px;}
.nf-batchbar .nf-ghost{padding:4px 2px;}
.nf-ch.selecting{grid-template-columns:18px 30px minmax(0,1fr) auto;}
.nf-ch.sel{background:color-mix(in srgb,var(--nf-ink) 10%,transparent);border-radius:8px;}
.nf-ch-check{width:16px;height:16px;border-radius:4px;border:1px solid var(--nf-line);display:inline-flex;
  align-items:center;justify-content:center;font-size:10px;line-height:1;color:var(--nf-ink);}
.nf-ch-check.on{border-color:var(--nf-ink-soft);background:color-mix(in srgb,var(--nf-ink) 14%,transparent);}

/* 章列表 */
.nf-ch{display:grid;grid-template-columns:3px 30px minmax(0,1fr) auto;align-items:center;gap:12px;width:100%;
  text-align:left;padding:10px 10px 10px 6px;border:0;background:transparent;cursor:pointer;font:inherit;
  color:inherit;border-bottom:1px solid var(--nf-line);border-radius:8px;}
.nf-ch:last-child{border-bottom:0;}
.nf-ch:hover{background:var(--nf-soft);}
/* 还没规划的章淡一点：视线先落在有内容的章上 */
.nf-ch.empty{opacity:.5;}
.nf-ch.empty:hover{opacity:1;}
.nf-ch.next{background:var(--nf-next);box-shadow:inset 0 0 0 1px var(--nf-line);}
.nf-ch-bar{width:3px;height:22px;border-radius:2px;flex:none;}
.nf-ch-idx{font-size:11.5px;color:var(--dsw-alias-label-secondary,#8e8e93);font-variant-numeric:tabular-nums;
  letter-spacing:.04em;}
.nf-ch-name{font-size:13.5px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-ch-tag{font-size:10px;padding:1px 7px;border-radius:999px;margin-left:8px;vertical-align:1px;
  border:1px solid var(--nf-ink-soft);color:var(--nf-ink);white-space:nowrap;}
.nf-ch-state{font-size:11.5px;color:var(--dsw-alias-label-secondary,#8e8e93);font-variant-numeric:tabular-nums;}

/* 全书检索 */
.nf-search{position:relative;display:flex;margin:2px 0 10px;}
.nf-search-input{width:100%;box-sizing:border-box;font:inherit;font-size:12.5px;padding:7px 28px 7px 10px;
  border-radius:8px;border:1px solid var(--nf-line);background:var(--nf-soft);color:inherit;}
.nf-search-input::placeholder{color:var(--dsw-alias-label-secondary,#8e8e93);}
.nf-search-input:focus{outline:none;border-color:var(--nf-ink-soft);background:var(--dsw-alias-bg-layer-1,#fff);}
.nf-search-clear{position:absolute;right:3px;top:50%;transform:translateY(-50%);border:0;background:none;
  color:var(--dsw-alias-label-secondary,#6b6b70);font-size:15px;line-height:1;padding:4px 7px;border-radius:6px;cursor:pointer;}
.nf-search-clear:hover{background:var(--nf-soft);color:var(--dsw-alias-label-primary,#111);}
.nf-search-head{display:flex;align-items:baseline;justify-content:space-between;margin:12px 4px 6px;
  font-size:11px;letter-spacing:.1em;color:var(--dsw-alias-label-secondary,#8e8e93);}
.nf-search-hit{display:flex;flex-direction:column;gap:3px;width:100%;text-align:left;border:0;background:none;
  font:inherit;padding:8px 10px;border-radius:8px;cursor:pointer;color:var(--dsw-alias-label-primary,#111);}
.nf-search-hit:hover{background:var(--nf-soft);}
.nf-search-hit-title{display:flex;align-items:baseline;gap:8px;font-size:12.5px;font-weight:550;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-search-hit-note{margin-left:auto;flex:none;font-size:10.5px;font-weight:400;color:var(--dsw-alias-label-secondary,#8e8e93);}
.nf-search-hit-body{font-size:12px;line-height:1.62;color:var(--dsw-alias-label-secondary,#6b6b70);
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}

/* 要留意 */
.nf-chips{display:flex;flex-wrap:wrap;gap:6px;}
.nf-chip{padding:3px 9px;border-radius:999px;border:1px solid var(--nf-line);
  font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-chip.warn{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d68910) 46%,transparent);
  color:var(--dsw-alias-state-warn-primary,#d68910);}
.nf-impact-row{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:8px 0;border-top:1px solid var(--nf-line);}
.nf-impact-row:first-of-type{border-top:0;}
.nf-impact-row b{display:block;font-size:12.5px;line-height:1.5;}
.nf-impact-row .nf-sec-link{flex:none;white-space:nowrap;}
.nf-find{display:grid;grid-template-columns:auto 1fr auto;gap:11px;align-items:start;padding:11px 0;
  border-bottom:1px solid var(--nf-line);font-size:13px;line-height:1.55;}
.nf-find:last-child{border-bottom:0;}
.nf-find-hint{display:block;margin-top:3px;font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-find-text{min-width:0;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;}
.nf-find-text em{font-style:normal;color:var(--dsw-alias-label-secondary,#6b6b70);font-size:12px;}
.nf-find-go{font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);cursor:pointer;background:none;
  border:0;padding:2px 0;flex:none;}
.nf-find-go:hover{color:var(--dsw-alias-label-primary,#1c1c1e);}

/* 空态 / 错误 */
.nf-empty{padding:44px 8px;text-align:center;color:var(--dsw-alias-label-secondary,#6b6b70);font-size:13px;line-height:1.8;}
.nf-err{margin:14px 0 0;padding:10px 12px;border-radius:9px;font-size:12.5px;line-height:1.5;
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d33) 12%,transparent);
  color:var(--dsw-alias-state-error-primary,#d33);}

/* 调子 */
.nf-tune{margin-top:12px;padding:14px 16px;border-radius:11px;background:var(--dsw-alias-bg-layer-1,#fafafa);}
.nf-field{display:flex;align-items:center;gap:10px;padding:6px 0;min-width:0;}
.nf-field label{font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);width:76px;flex:none;}
.nf-field input{flex:1;width:100%;min-width:0;font:inherit;font-size:13px;padding:7px 10px;border-radius:8px;
  border:1px solid var(--nf-line);background:var(--nf-soft);color:inherit;}
.nf-field input:focus{outline:none;border-color:var(--nf-ink-soft);}

/* 阅读页 */
.nf-back{display:flex;align-items:center;gap:10px;margin-bottom:18px;flex:none;max-width:840px;width:100%;margin-left:auto;margin-right:auto;}
.nf-back button{border:0;background:none;font:inherit;font-size:12.5px;cursor:pointer;padding:2px 0;
  color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-back button:hover{color:var(--dsw-alias-label-primary,#1c1c1e);}
.nf-body.nf-fixed{display:flex;flex-direction:column;overflow:hidden;padding-bottom:14px;}
.nf-readscroll{flex:1;min-height:0;overflow:auto;padding-right:4px;max-width:700px;width:100%;margin:0 auto;}
.nf-readscroll::-webkit-scrollbar{width:8px;}
.nf-readscroll::-webkit-scrollbar-thumb{background:var(--nf-line);border-radius:4px;}
.nf-ch-title{font-size:19px;font-weight:650;margin:0 0 14px;line-height:1.4;letter-spacing:.01em;}
.nf-outline{margin:0 0 20px;padding:2px 0 2px 13px;border-left:2px solid var(--nf-ink-soft);
  font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary,#6b6b70);}
/* 戏剧契约：四句"这一章为什么值得读"。浅底 + 左侧墨线，读的时候一眼能和梗概分开 */
.nf-contract{margin:8px 0;padding:8px 10px;border-radius:8px;background:var(--nf-soft);
  border-left:2px solid var(--nf-ink-soft);}
.nf-contract-title{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary,#6b6b70);
  margin-bottom:4px;letter-spacing:.02em;}
.nf-outlineedit{margin:10px 0 14px;padding:12px;border-radius:9px;border:1px solid var(--nf-line);
  background:var(--dsw-alias-bg-layer-1,#fff);}
.nf-outlineedit .nf-field{margin-top:8px;}
.nf-prose{font-size:15px;line-height:2;letter-spacing:.01em;white-space:pre-wrap;word-break:break-word;
  font-family:ui-serif,Georgia,"Songti SC",serif;color:var(--dsw-alias-label-primary,#1c1c1e);}
.nf-prose-empty{color:var(--dsw-alias-label-secondary,#6b6b70);font-size:13px;}
.nf-readfoot{margin-top:0;padding:14px 0 0;flex:none;border-top:1px solid var(--nf-line);
  max-width:840px;width:100%;margin-left:auto;margin-right:auto;}

/* 侧栏列表里的「墨」：和宿主自己的行一样，只画一枚 16px 图标（颜色 currentColor 跟着主题走） */
.nf-mini{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;flex:none;
  border:1px solid var(--nf-line);border-radius:7px;background:transparent;
  color:var(--dsw-alias-label-secondary,#6b6b70);cursor:pointer;}
.nf-mini:hover{background:var(--nf-soft);color:var(--dsw-alias-label-primary,#1c1c1e);}
/* ── 工作区（宿主 main 面板）────────────────────────────────────── */
/* 由左侧栏的行选中后挂在 main 槽里：高度交给宿主布局，不再铺满整个窗口 */
/* 宿主的窗口控件压在面板左上角，留出它声明的高度，别让顶栏被盖住 */
.nf-host{box-sizing:border-box;flex:1 1 auto;height:100%;min-height:0;display:flex;flex-direction:column;
  padding-top:var(--dsh-frame-top-clearance,0px);}
/* 渲染出错时的兜底页：白屏换成人话 + 可重试 */
.nf-fatal{box-sizing:border-box;height:100%;max-width:760px;display:flex;flex-direction:column;gap:10px;
  align-items:flex-start;padding:24px;font-size:13px;line-height:1.7;
  color:var(--dsw-alias-label-primary,#1c1c1e);}
.nf-fatal-msg{font-family:ui-monospace,Consolas,monospace;font-size:12px;white-space:pre-wrap;word-break:break-word;
  background:var(--nf-soft);border-radius:8px;padding:8px 10px;max-width:100%;}
.nf-page{position:relative;display:flex;flex-direction:column;pointer-events:auto;
  flex:1;width:100%;min-height:0;overflow:hidden;  background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#111);
  --nf-ink:#d4824f;--nf-ink-soft:rgba(212,130,79,.42);--nf-line:rgba(255,255,255,.11);
  --nf-soft:rgba(255,255,255,.055);--nf-next:rgba(255,255,255,.05);}
[data-ds-theme-source="light"] .nf-page{--nf-ink:#a9502b;--nf-ink-soft:rgba(169,80,43,.30);
  --nf-line:rgba(15,17,21,.13);--nf-soft:rgba(15,17,21,.05);--nf-next:#ffffff;}

.nf-topbar{display:flex;align-items:center;gap:16px;padding:12px 24px;flex:none;
  border-bottom:1px solid var(--nf-line);background:var(--dsw-alias-bg-overlay,#fafafa);}
.nf-brand{display:flex;align-items:center;gap:8px;font-size:13.5px;font-weight:650;letter-spacing:.01em;flex:none;
  border:0;background:none;color:inherit;font-family:inherit;padding:2px 4px;margin:-2px -4px;border-radius:7px;cursor:pointer;}
.nf-brand:hover{background:var(--nf-soft);}
.nf-brand b{color:var(--nf-ink);font-size:15px;font-weight:700;}
.nf-crumbs{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);
  flex:1;min-width:0;overflow:hidden;}
.nf-crumb{border:0;background:none;font:inherit;font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);
  cursor:pointer;padding:2px 0;white-space:nowrap;}
.nf-crumb:hover{color:var(--dsw-alias-label-primary,#111);}
.nf-crumb.here{color:var(--dsw-alias-label-primary,#111);font-weight:550;cursor:default;overflow:hidden;
  text-overflow:ellipsis;}
.nf-sep{opacity:.5;}
.nf-topbtn{border:1px solid var(--nf-line);background:transparent;color:var(--dsw-alias-label-primary,#111);
  font:inherit;font-size:12px;height:28px;padding:0 12px;border-radius:7px;cursor:pointer;flex:none;}
.nf-topbtn:hover{background:var(--nf-soft);}
.nf-topbtn.primary{background:var(--dsw-alias-brand-primary,#111);color:var(--dsw-alias-bg-base,#fff);border-color:transparent;}
.nf-main{flex:1;min-height:0;overflow:auto;padding:26px 28px 40px;}
.nf-main.nf-main-fixed{display:flex;flex-direction:column;overflow:hidden;padding-bottom:14px;}
.nf-footbar{flex:none;display:flex;align-items:center;gap:10px;padding:8px 24px;font-size:11.5px;
  color:var(--dsw-alias-label-secondary,#6b6b70);border-top:1px solid var(--nf-line);
  background:var(--dsw-alias-bg-overlay,#fafafa);}

/* 书架 */
  .nf-shelf{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,272px),1fr));gap:16px;max-width:1180px;}
  .nf-card{display:block;position:relative;padding:16px;border-radius:12px;border:1px solid var(--nf-line);
    background:var(--dsw-alias-bg-layer-1,#fff);transition:border-color .12s,transform .12s;}
  .nf-card-main{display:grid;grid-template-columns:44px minmax(0,1fr);gap:14px;align-items:start;width:100%;
    padding:0;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;}
  .nf-card-main:focus-visible{outline:2px solid var(--nf-ink);outline-offset:3px;}
  .nf-card-body{display:block;min-width:0;}
  .nf-card.menu-open{z-index:30;}
  .nf-card.selected{border-color:var(--nf-ink);background:color-mix(in srgb,var(--nf-ink) 5%,var(--dsw-alias-bg-layer-1,#fff));}
  .nf-card.selected:hover{border-color:var(--nf-ink);}
  .nf-card-check{position:absolute;top:12px;right:12px;width:18px;height:18px;margin:0;padding:0;z-index:2;
    accent-color:var(--nf-ink);cursor:pointer;}
  .nf-card-check:focus-visible{outline:2px solid var(--nf-ink);outline-offset:2px;}
.nf-card:hover{border-color:var(--nf-ink-soft);transform:translateY(-1px);}
.nf-spine{width:44px;height:60px;border-radius:5px;display:flex;align-items:center;justify-content:center;
  background:color-mix(in srgb,var(--nf-ink) 14%,transparent);color:var(--nf-ink);
  font-size:18px;font-weight:650;border:1px solid var(--nf-ink-soft);}
  .nf-card-title{display:flex;align-items:center;gap:6px;min-width:0;padding-right:30px;font-size:14.5px;font-weight:600;margin:0 0 4px;}
  .nf-card-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-card-meta{display:block;font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b6b70);margin-bottom:10px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-card-path{display:block;font-size:10.5px;color:var(--dsw-alias-label-secondary,#6b6b70);opacity:.8;margin:-4px 0 8px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-card-bar{display:block;height:3px;border-radius:2px;background:var(--nf-line);overflow:hidden;}
.nf-card-bar span{display:block;height:100%;background:var(--nf-ink);}
.nf-card-foot{display:flex;justify-content:space-between;margin-top:8px;font-size:11px;
  color:var(--dsw-alias-label-secondary,#6b6b70);font-variant-numeric:tabular-nums;}
.nf-add{display:flex;align-items:center;justify-content:center;gap:8px;min-height:132px;border-radius:12px;
  border:1px dashed var(--nf-line);background:transparent;color:var(--dsw-alias-label-secondary,#6b6b70);
  font:inherit;font-size:13px;cursor:pointer;}
.nf-add:hover{border-color:var(--nf-ink-soft);color:var(--nf-ink);}
.nf-form{grid-column:1/-1;padding:18px;border-radius:12px;border:1px solid var(--nf-line);
  background:var(--dsw-alias-bg-layer-1,#fff);display:grid;grid-template-columns:1fr 1fr;gap:12px 16px;max-width:760px;}
.nf-form h3{margin:0;grid-column:1/-1;font-size:14px;font-weight:600;}
.nf-form .full{grid-column:1/-1;display:flex;justify-content:flex-end;gap:8px;}

/* 书架头 / 卡片菜单 / 重命名 */
  .nf-shelf-head{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;margin-bottom:16px;max-width:1180px;}
  .nf-shelf-title{font-size:13px;font-weight:600;letter-spacing:.02em;white-space:nowrap;}
.nf-shelf-head .nf-sec-link{margin-left:4px;}
  .nf-card-more{position:absolute;top:10px;right:10px;width:24px;height:24px;padding:0;line-height:1;
    display:flex;align-items:center;justify-content:center;z-index:2;border:1px solid var(--nf-line);border-radius:6px;
    background:var(--dsw-alias-bg-layer-1,#fff);font-size:15px;cursor:pointer;
    color:var(--dsw-alias-label-secondary,#6b6b70);}
  .nf-card-more:hover{background:var(--nf-soft);color:var(--dsw-alias-label-primary,#111);}
  .nf-card-flag{display:inline-flex;align-items:center;flex:none;white-space:nowrap;font-size:10px;padding:0 6px;border-radius:999px;
    border:1px solid var(--nf-line);color:var(--dsw-alias-label-secondary,#6b6b70);}
  .nf-menu{position:absolute;top:calc(100% + 4px);right:6px;z-index:32;display:flex;flex-direction:column;min-width:150px;
  padding:4px;border-radius:9px;border:1px solid var(--nf-line);background:var(--dsw-alias-bg-layer-1,#fff);
  box-shadow:0 16px 34px rgba(0,0,0,.26);}
.nf-menu-item{display:block;width:100%;text-align:left;border:0;background:none;font:inherit;font-size:12.5px;
  padding:7px 10px;border-radius:6px;color:var(--dsw-alias-label-primary,#111);cursor:pointer;white-space:nowrap;}
  .nf-menu-item:hover{background:var(--nf-soft);}
  .nf-menu-item.danger{color:var(--dsw-alias-state-danger-primary,#b3261e);}
  .nf-menu-item:disabled{opacity:.55;cursor:not-allowed;}
  .nf-menu-item small{display:block;margin-top:2px;font-size:11px;font-weight:400;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-menu-wrap{position:relative;display:inline-flex;}
.nf-dialog-mask{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.3);}
.nf-dialog{width:min(420px,90vw);padding:18px;border-radius:12px;border:1px solid var(--nf-line);
  background:var(--dsw-alias-bg-overlay,#fff);box-shadow:0 22px 50px rgba(0,0,0,.3);}
.nf-dialog h3{margin:0 0 12px;font-size:14px;}
.nf-dialog input{width:100%;box-sizing:border-box;font:inherit;font-size:13px;padding:8px 10px;border-radius:8px;
  border:1px solid var(--nf-line);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;}
  .nf-dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px;}
  .nf-trash-dialog{width:min(620px,94vw);max-height:min(82vh,760px);display:flex;flex-direction:column;overflow:hidden;}
  .nf-trash-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:6px;}
  .nf-trash-head h3{margin:0;}
  .nf-trash-list{display:flex;flex-direction:column;gap:8px;overflow:auto;min-height:0;padding-right:2px;margin-top:4px;}
  .nf-trash-item{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:12px;border:1px solid var(--nf-line);
    border-radius:10px;background:var(--dsw-alias-bg-layer-1,#fff);}
  .nf-trash-info{min-width:0;flex:1;}
  .nf-trash-info b{display:block;font-size:13.5px;line-height:1.5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
  .nf-trash-path{font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#6b6b70);word-break:break-all;margin-top:2px;}
  .nf-trash-meta{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary,#6b6b70);margin-top:2px;}
  .nf-trash-actions{display:flex;gap:6px;flex:none;align-items:center;padding-top:2px;}
  .nf-trash-empty{padding:22px 12px;text-align:center;font-size:12.5px;color:var(--dsw-alias-label-secondary,#6b6b70);
    border:1px dashed var(--nf-line);border-radius:10px;}
  .nf-batchbar.shelf-batchbar{margin:0 0 14px;max-width:1180px;padding:8px 11px;}
  .nf-batchbar-count{font-weight:600;color:var(--dsw-alias-label-primary,#111);}
  .nf-batchbar-spacer{flex:1;}
  .nf-trash-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin:2px 0 8px;padding:7px 9px;
    border:1px solid var(--nf-line);border-radius:9px;background:var(--nf-soft);font-size:12px;}
  .nf-trash-toolbar .nf-btn{flex:none;height:28px;padding:0 10px;font-size:12px;}
  .nf-trash-all{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;}
  .nf-trash-all input{margin:0;accent-color:var(--nf-ink);}
  .nf-trash-all input:focus-visible,.nf-trash-check:focus-visible{outline:2px solid var(--nf-ink);outline-offset:2px;}
  .nf-trash-count{color:var(--dsw-alias-label-secondary,#6b6b70);}
  .nf-trash-toolbar-spacer{flex:1;}
  .nf-trash-check{flex:none;width:17px;height:17px;margin:3px 0 0;padding:0;accent-color:var(--nf-ink);cursor:pointer;}

/* 模型试跑 */
.nf-hint{font-size:11.5px;line-height:1.65;color:var(--dsw-alias-label-secondary,#6b6b70);margin-bottom:10px;}
.nf-textarea{width:100%;box-sizing:border-box;font:inherit;font-size:13px;line-height:1.6;padding:8px 10px;
  border-radius:8px;border:1px solid var(--nf-line);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;
  resize:vertical;min-height:58px;}
.nf-trygrid{display:grid;grid-template-columns:1fr 1fr;gap:12px;}
.nf-trycard{border:1px solid var(--nf-line);border-radius:10px;padding:12px;background:var(--dsw-alias-bg-layer-1,#fff);min-width:0;}
.nf-trycard-head{display:flex;justify-content:space-between;gap:10px;font-size:11.5px;
  color:var(--dsw-alias-label-secondary,#6b6b70);margin-bottom:8px;}
.nf-trycard-head b{color:var(--dsw-alias-label-primary,#111);font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-trytext{font-size:13px;line-height:1.85;white-space:pre-wrap;word-break:break-word;max-height:240px;overflow:auto;
  font-family:ui-serif,Georgia,"Songti SC",serif;}

/* 书内双栏 */
.nf-cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,380px);gap:34px;align-items:start;max-width:1180px;}
.nf-col{min-width:0;}
.nf-panel{padding:16px 18px;border-radius:12px;border:1px solid var(--nf-line);background:var(--dsw-alias-bg-layer-1,#fff);
  margin-bottom:18px;}
.nf-panel h4{margin:0 0 12px;font-size:12px;font-weight:600;letter-spacing:.1em;color:var(--dsw-alias-label-secondary,#6b6b70);
  display:flex;align-items:center;gap:8px;}
.nf-panel h4::before{content:"";width:12px;height:2px;border-radius:1px;background:var(--nf-ink);}
.nf-kv{display:flex;justify-content:space-between;gap:12px;font-size:12.5px;padding:5px 0;
  color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-kv b{color:var(--dsw-alias-label-primary,#111);font-weight:550;font-variant-numeric:tabular-nums;}
.nf-select{width:100%;font:inherit;font-size:12.5px;padding:7px 9px;border-radius:8px;
  border:1px solid var(--nf-line);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;}

/* ── V4：阶段、立项、蓝图、世界、地图 ─────────────────────────── */
.nf-page :focus-visible{outline:2px solid var(--nf-ink);outline-offset:2px;}
.nf-bookwrap{max-width:1180px;}
.nf-bookhead{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin:0 0 18px;}
.nf-booktitle{margin:0;font-size:23px;line-height:1.25;font-weight:620;letter-spacing:-.01em;}
.nf-bookmeta{font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-bookmeta{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;line-height:1.65;max-width:100%;}
.nf-wordwarn{margin:10px 0 2px;padding:10px 12px;border:1px solid #e7b27a;background:#fff7ec;border-radius:10px;font-size:12.5px;line-height:1.65;color:#8a4b12;}
.nf-wordwarn b{display:block;margin-bottom:2px;font-size:13px;color:#7a3c00;}
.nf-bookwrap-early{max-width:760px;}
.nf-bookwrap-early .nf-wstep-body{margin-left:32px;}
.nf-input{flex:1;width:100%;min-width:0;box-sizing:border-box;font:inherit;font-size:13px;padding:7px 10px;border-radius:8px;
  border:1px solid var(--nf-line);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;}
.nf-input:focus,.nf-textarea:focus,.nf-select:focus,.nf-editor:focus{outline:none;border-color:var(--nf-ink-soft);}
/* 键盘用户要看得见焦点在哪：鼠标点击不出现，Tab 过来的才出现 */
.nf-page .nf-input:focus-visible,.nf-page .nf-textarea:focus-visible,
.nf-page .nf-select:focus-visible,.nf-page .nf-editor:focus-visible{outline:2px solid var(--nf-ink);outline-offset:1px;}
.nf-page .nf-page:focus-visible{outline:none;}
.nf-inline{display:flex;gap:8px;align-items:center;}
.nf-btn.danger{border-color:transparent;background:var(--dsw-alias-state-error-primary,#c62828);color:#fff;}
.nf-btn.danger:hover{filter:brightness(.94);background:var(--dsw-alias-state-error-primary,#c62828);}
/* 上一个任务留下的状态：手动停下 / 被打断 / 出错，三种都说清「停在哪、接下来怎么做」 */
.nf-lastjob{margin:12px 0 0;padding:10px 12px;border-radius:9px;font-size:12.5px;line-height:1.6;
  background:var(--nf-soft);border:1px solid var(--nf-line);}
.nf-lastjob.warn{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d33) 40%,transparent);
  color:var(--dsw-alias-state-error-primary,#d33);}
.nf-note{margin:14px 0 0;padding:10px 12px;border-radius:9px;font-size:12.5px;line-height:1.6;
  background:var(--nf-soft);border-left:2px solid var(--nf-ink-soft);color:var(--dsw-alias-label-primary,#1c1c1e);}
.nf-plainlist{list-style:none;margin:10px 0 0;padding:0;font-size:12.5px;}
.nf-plainlist li{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px 0;border-top:1px solid var(--nf-line);}
.nf-bullets{margin:0;padding-left:18px;font-size:12.5px;line-height:1.75;color:var(--dsw-alias-label-primary,#1c1c1e);}
.nf-check{display:flex;align-items:flex-start;gap:9px;font-size:12.5px;line-height:1.5;padding:6px 0;cursor:pointer;}
.nf-check input{margin:2px 0 0;accent-color:var(--nf-ink);flex:none;}
.nf-check small{display:block;font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-check b{font-weight:550;}

/* 阶段轨 */
.nf-rail{display:flex;align-items:center;list-style:none;margin:0 0 24px;padding:0;max-width:860px;}
.nf-rail-step{display:flex;align-items:center;gap:8px;flex:1;font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-rail-step:last-child{flex:none;}
.nf-rail-step::after{content:"";flex:1;height:1px;background:var(--nf-line);margin:0 10px;}
.nf-rail-step:last-child::after{display:none;}
.nf-rail-step.done::after{background:var(--nf-ink-soft);}
.nf-rail-dot{width:18px;height:18px;border-radius:50%;border:1px solid var(--nf-line);flex:none;display:inline-flex;
  align-items:center;justify-content:center;font-size:10px;line-height:1;color:var(--nf-ink);}
.nf-rail-step.done .nf-rail-dot{border-color:var(--nf-ink-soft);}
.nf-rail-step.now .nf-rail-dot{border-color:var(--nf-ink);background:var(--nf-ink);box-shadow:0 0 0 4px color-mix(in srgb,var(--nf-ink) 18%,transparent);}
.nf-rail-step.now{color:var(--dsw-alias-label-primary,#1c1c1e);font-weight:600;}
.nf-rail-name{white-space:nowrap;}

/* 下一步 */
.nf-lead-title{font-size:21px;font-weight:650;line-height:1.35;}
.nf-lead-text{margin-top:8px;font-size:13.5px;line-height:1.75;color:var(--dsw-alias-label-secondary,#6b6b70);
  font-family:ui-serif,Georgia,"Songti SC",serif;white-space:pre-wrap;}
.nf-nexthint{flex:1;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-nextnote{margin-top:9px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-job-title{flex-wrap:wrap;}
.nf-job-cancel{margin-left:auto;}
.nf-job-foot{margin-top:8px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);
  display:flex;flex-wrap:wrap;align-items:center;gap:8px;}
.nf-job-foot .nf-ghost{white-space:nowrap;}
.nf-job-warn{border-left-color:var(--dsw-alias-state-warn-primary,#d68910);}
.nf-job-wait{border-left-color:var(--nf-ink);}
.nf-job .nf-job-title{line-height:1.6;}

/* 蓝图入口 */
.nf-logline{font-family:ui-serif,Georgia,"Songti SC",serif;font-size:13.5px;line-height:1.75;margin:0 0 10px;}
.nf-linkrow{display:grid;grid-template-columns:18px auto minmax(0,1fr) 12px;align-items:center;gap:10px;width:100%;
  text-align:left;border:0;border-top:1px solid var(--nf-line);background:transparent;font:inherit;color:inherit;
  padding:9px 2px;cursor:pointer;}
.nf-linkrow:hover{background:var(--nf-soft);}
.nf-linkrow-name{font-size:13px;font-weight:550;}
.nf-linkrow-detail{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b6b70);text-align:right;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap;}
.nf-linkrow-go{color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-tick{width:16px;height:16px;border-radius:50%;border:1px solid var(--nf-line);display:inline-flex;align-items:center;
  justify-content:center;font-size:10px;color:var(--nf-ink);}
.nf-tick.on{border-color:var(--nf-ink-soft);}

/* 待确认箱 */
.nf-pendbox{border-color:var(--nf-ink-soft);}
.nf-pend{padding:12px 0;border-top:1px solid var(--nf-line);}
.nf-pend.focus{box-shadow:inset 2px 0 0 var(--nf-ink);padding-left:10px;}
.nf-pend-head{display:flex;align-items:baseline;gap:8px;}
.nf-pend-gate{font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--nf-ink-soft);color:var(--nf-ink);flex:none;}
.nf-pend-title{font-size:13.5px;font-weight:600;line-height:1.45;}
.nf-pend-sum{margin-top:6px;font-size:12.5px;line-height:1.65;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-pend-actions{display:flex;align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap;}
.nf-pend-actions .nf-btn{height:32px;flex:none;font-size:12.5px;}
.nf-pend-actions .nf-btn.primary{min-width:104px;height:32px;font-size:12.5px;}
.nf-pend-reject{margin-top:10px;}

/* 新建 */
.nf-create{grid-column:1/-1;max-width:760px;padding:22px;border-radius:14px;border:1px solid var(--nf-line);
  background:var(--dsw-alias-bg-layer-1,#fff);}
.nf-create h3{margin:0 0 12px;font-size:19px;font-weight:650;}
.nf-seed{font-size:14.5px;line-height:1.8;font-family:ui-serif,Georgia,"Songti SC",serif;min-height:96px;}
.nf-create-label{margin:18px 0 8px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-choices{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;}
.nf-choice{display:flex;flex-direction:column;gap:4px;text-align:left;padding:11px 12px;border-radius:10px;cursor:pointer;
  border:1px solid var(--nf-line);background:transparent;font:inherit;color:inherit;transition:border-color .12s,background .12s;}
.nf-choice:hover{background:var(--nf-soft);}
.nf-choice.on{border-color:var(--nf-ink);background:color-mix(in srgb,var(--nf-ink) 9%,transparent);}
.nf-choice-title{font-size:13.5px;font-weight:600;}
.nf-choice-extra{font-size:11.5px;color:var(--nf-ink);font-variant-numeric:tabular-nums;}
.nf-choice-detail{font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-create-more{margin-top:12px;}
.nf-create-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:18px;}
.nf-create .nf-sec-link{margin-top:12px;display:inline-block;}

/* 立项向导 */
.nf-wizard{margin-top:4px;}
.nf-wstep{padding:16px 0;border-top:1px solid var(--nf-line);}
.nf-wstep-head{display:flex;align-items:center;gap:10px;}
.nf-wstep-no{width:22px;height:22px;border-radius:50%;flex:none;display:inline-flex;align-items:center;justify-content:center;
  font-size:11.5px;font-weight:600;background:var(--nf-ink);color:var(--dsw-alias-bg-base,#fff);}
.nf-wstep.done .nf-wstep-no{background:transparent;border:1px solid var(--nf-ink-soft);color:var(--nf-ink);}
.nf-wstep-title{font-size:14px;font-weight:600;flex:1;}
.nf-wstep-sum{margin:6px 0 0 32px;font-size:12.5px;line-height:1.65;color:var(--dsw-alias-label-secondary,#6b6b70);white-space:pre-wrap;}
.nf-wstep-body{margin:12px 0 0 32px;}
.nf-wstep-actions{display:flex;align-items:center;gap:8px;margin-top:12px;flex-wrap:wrap;}
.nf-echo{font-size:12.5px;line-height:1.65;margin-bottom:12px;padding-left:11px;border-left:2px solid var(--nf-ink-soft);
  color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-q{margin-bottom:16px;}
.nf-q-text{font-size:13.5px;font-weight:550;margin-bottom:8px;line-height:1.5;}
.nf-q-options{display:flex;flex-wrap:wrap;gap:7px;margin-bottom:8px;}
.nf-opt{font:inherit;font-size:12.5px;line-height:1.45;text-align:left;padding:6px 11px;border-radius:999px;cursor:pointer;
  border:1px solid var(--nf-line);background:transparent;color:inherit;}
.nf-opt:hover{background:var(--nf-soft);}
.nf-opt.on{border-color:var(--nf-ink);background:color-mix(in srgb,var(--nf-ink) 11%,transparent);color:var(--nf-ink);}
.nf-dirs{display:grid;gap:10px;margin-bottom:12px;}
.nf-dir{display:flex;flex-direction:column;gap:5px;text-align:left;padding:13px 14px;border-radius:11px;cursor:pointer;
  border:1px solid var(--nf-line);background:var(--dsw-alias-bg-layer-1,#fff);font:inherit;color:inherit;}
.nf-dir:hover{border-color:var(--nf-ink-soft);}
.nf-dir.on{border-color:var(--nf-ink);box-shadow:inset 3px 0 0 var(--nf-ink);}
.nf-dir-title{font-size:14px;font-weight:650;}
.nf-dir-logline{font-size:13.5px;line-height:1.7;font-family:ui-serif,Georgia,"Songti SC",serif;}
.nf-dir-line{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-dir-line em,.nf-seg-line em{font-style:normal;display:inline-block;min-width:2.6em;margin-right:8px;color:var(--nf-ink);}
.nf-dir-feel{font-size:12px;font-style:italic;color:var(--dsw-alias-label-secondary,#6b6b70);}

/* 蓝图页 */
.nf-bp{max-width:1180px;}
.nf-tabs{display:flex;gap:2px;margin-bottom:20px;border-bottom:1px solid var(--nf-line);overflow-x:auto;}
.nf-tab{font:inherit;font-size:13px;padding:9px 14px;border:0;background:transparent;cursor:pointer;white-space:nowrap;
  color:var(--dsw-alias-label-secondary,#6b6b70);border-bottom:2px solid transparent;margin-bottom:-1px;}
.nf-tab:hover{color:var(--dsw-alias-label-primary,#1c1c1e);}
.nf-tab.on{color:var(--dsw-alias-label-primary,#1c1c1e);font-weight:600;border-bottom-color:var(--nf-ink);}
.nf-doc{max-width:760px;}
.nf-vfield{display:flex;flex-direction:column;gap:6px;margin-bottom:14px;padding-top:14px;min-width:0;
  border-top:1px solid var(--nf-line);}
.nf-vfield:first-of-type{padding-top:0;border-top:0;}
/* 字段名给主色加粗：一屏十几个字段时，靠颜色而不是靠间距找标题 */
.nf-vfield label{font-size:12px;font-weight:620;color:var(--dsw-alias-label-primary,#1c1c1e);letter-spacing:.01em;}
.nf-vfield label small{font-weight:400;margin-left:8px;color:var(--dsw-alias-label-secondary,#8a8a8f);}
/* 篇章字段长起来以后不该被 rows 截断：跟着内容长（Chromium 的 field-sizing），
   不支持时退回可拖动（resize）。故事核是要反复看的页面，截一半最难受。 */
.nf-vfield .nf-textarea{field-sizing:content;min-height:64px;resize:vertical;}
.nf-grid3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0 14px;}
.nf-titles{display:flex;flex-wrap:wrap;align-items:center;gap:7px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-quote{font-family:ui-serif,Georgia,"Songti SC",serif;font-size:13.5px;line-height:1.8;white-space:pre-wrap;}
.nf-longtext{font-size:13.5px;line-height:1.8;min-height:320px;}
/* 长表单里保存条跟着走：改到一半也点得到 */
.nf-savebar{display:flex;align-items:center;gap:10px;margin-top:6px;position:sticky;bottom:-18px;
  padding:10px 0 8px;background:linear-gradient(to top,var(--dsw-alias-bg-base,#fff) 74%,transparent);z-index:2;}
.nf-doc .nf-panel .nf-savebar{margin-top:10px;}
.nf-savebar-note{font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-arcbar{display:flex;gap:3px;height:34px;margin:6px 0 4px;}
.nf-arcseg{position:relative;flex:1 1 0;min-width:22px;border-radius:5px;overflow:hidden;border:1px solid var(--nf-line);
  display:flex;align-items:center;justify-content:center;}
.nf-arcseg-fill{position:absolute;left:0;top:0;bottom:0;background:color-mix(in srgb,var(--nf-ink) 48%,transparent);}
.nf-arcseg-name{position:relative;font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:0 6px;}
.nf-arcbar-foot{display:flex;justify-content:space-between;font-size:11px;color:var(--dsw-alias-label-secondary,#6b6b70);
  margin-bottom:8px;font-variant-numeric:tabular-nums;}
.nf-seg{padding:11px 0;border-top:1px solid var(--nf-line);}
.nf-seg-head{display:flex;justify-content:space-between;gap:12px;font-size:13.5px;margin-bottom:5px;}
.nf-seg-head span{font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);font-variant-numeric:tabular-nums;}
.nf-seg-line{font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-seg-line em{min-width:4.6em;}
/* 世界页右栏的空白填充：设定规模 + 一个入口 */
.nf-world-blank{display:flex;flex-direction:column;gap:14px;align-items:flex-start;padding:6px 0;max-width:560px;}
.nf-world-sum{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 28px;width:100%;}
.nf-world-sumrow{display:flex;justify-content:flex-start;gap:8px;font-size:12.5px;padding:7px 0;
  border-bottom:1px solid var(--nf-line);color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-world-sumrow b{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,#1c1c1e);}

/* 章位表逐段编辑 */
.nf-segcard{padding:12px 0;border-top:1px solid var(--nf-line);}
.nf-segcard:first-of-type{border-top:0;padding-top:4px;}
.nf-segcard-head{display:flex;align-items:center;gap:8px;margin-bottom:8px;}
.nf-segcard-no{font-size:11.5px;color:var(--dsw-alias-label-secondary,#8e8e93);letter-spacing:.06em;flex:none;}
.nf-segcard-name{flex:1 1 auto;min-width:0;}
.nf-segcard-range{display:flex;align-items:center;gap:5px;flex:none;font-size:11.5px;
  color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-segnum{width:58px;box-sizing:border-box;font:inherit;font-size:12.5px;padding:5px 7px;border-radius:7px;
  border:1px solid var(--nf-line);background:var(--nf-soft);color:inherit;text-align:center;font-variant-numeric:tabular-nums;}
.nf-segnum:focus{outline:none;border-color:var(--nf-ink-soft);background:var(--dsw-alias-bg-layer-1,#fff);}
.nf-segcard-row{display:flex;flex-direction:column;gap:6px;}
.nf-segcard-field{display:flex;align-items:baseline;gap:8px;}
.nf-segcard-field > label{flex:none;width:4.6em;font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-segcard-field > input{flex:1 1 auto;min-width:0;}
.nf-segcard-foot{display:flex;justify-content:flex-end;margin-top:6px;}
.nf-segcard-del{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b6b70);background:none;border:0;
  cursor:pointer;padding:3px 6px;border-radius:6px;}
.nf-segcard-del:hover{background:var(--nf-soft);color:var(--dsw-alias-state-error-primary,#b42318);}
.nf-segadd{margin-top:10px;}
.nf-sofar{font-size:13px;line-height:1.85;white-space:pre-wrap;}
.nf-fact{display:grid;grid-template-columns:64px minmax(0,1fr) auto;gap:10px;align-items:baseline;padding:8px 0;
  border-top:1px solid var(--nf-line);font-size:12.5px;line-height:1.6;}
/* 撤销过的那一条：整行压暗 + 删除线在深色主题下几乎看不见，改成「文字读得清、状态看得见」 */
.nf-fact.undone{opacity:1;}
/* 动作栏：主按钮 / 细线 / 辅助动作 三段，避免五颗按钮抬同样高 */
.nf-actions-divider{width:1px;height:22px;background:var(--nf-line);margin:0 2px;flex:none;}
.nf-actions-assist{display:flex;align-items:center;gap:4px;flex-wrap:wrap;}
.nf-actions-assist .nf-ghost{height:32px;padding:0 10px;font-size:12.5px;}
.nf-actions .nf-btn.primary{min-width:132px;max-width:260px;}
.nf-fact.undone .nf-fact-ch,.nf-fact.undone .nf-fact-text{color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-fact.undone .nf-fact-text{text-decoration:line-through;text-decoration-thickness:1px;}
.nf-fact.undone .nf-fact-flag{padding:1px 7px;border-radius:999px;border:1px solid var(--nf-line);}
.nf-fact-ch{color:var(--dsw-alias-label-secondary,#6b6b70);font-variant-numeric:tabular-nums;}
.nf-mind-panel{max-width:1180px;}
.nf-mind-top{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;}
.nf-mind-sync{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end;max-width:760px;}
.nf-mind-sync .nf-btn{padding:6px 11px;font-size:12px;min-height:0;}
.nf-minds{display:grid;grid-template-columns:minmax(176px,214px) minmax(0,1fr);gap:18px;align-items:start;margin-top:12px;}
.nf-mind-list{display:flex;flex-direction:column;gap:2px;position:sticky;top:8px;max-height:calc(100vh - 240px);overflow:auto;
  padding-right:2px;align-self:start;}
.nf-mind-item{font:inherit;text-align:left;color:inherit;border:1px solid transparent;border-radius:9px;background:transparent;
  padding:9px 10px;cursor:pointer;display:flex;flex-direction:column;gap:3px;}
.nf-mind-item:hover{background:var(--nf-soft);}
.nf-mind-item:disabled{opacity:.62;cursor:wait;}
.nf-mind-item.on{border-color:var(--nf-line);background:var(--dsw-alias-bg-layer-1,#fff);}
.nf-mind-name{font-size:13px;font-weight:620;}
.nf-mind-sub{font-size:11.5px;line-height:1.45;color:var(--dsw-alias-label-secondary,#6b6b70);
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}
.nf-mind-detail{min-width:0;}
.nf-mind-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;}
.nf-mind-title{font-size:16px;font-weight:650;margin-right:8px;}
.nf-mind-role{font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-mind-asof{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-mind-goal{font-size:13px;line-height:1.65;padding:8px 11px;border-left:2px solid var(--nf-ink-soft);margin:7px 0;}
.nf-mind-badge{display:inline-block;font-size:10.5px;line-height:1.4;padding:1px 6px;border-radius:999px;border:1px solid var(--nf-line);
  color:var(--dsw-alias-label-secondary,#6b6b70);margin-right:5px;}
.nf-mind-row{font-size:12.5px;line-height:1.65;padding:5px 0;border-top:1px solid var(--nf-line);}
.nf-mind-row:first-of-type{border-top:0;}
.nf-mind-empty{font-size:12.5px;color:var(--dsw-alias-label-secondary,#6b6b70);line-height:1.65;padding:4px 0;}
.nf-mind-agent{margin-top:14px;padding-top:12px;border-top:1px solid var(--nf-line);}
.nf-mind-fold{border:1px solid var(--nf-line);border-radius:9px;background:var(--dsw-alias-bg-layer-1,#fff);margin:10px 0;padding:0 12px;}
.nf-mind-fold[open]{padding-bottom:12px;}
.nf-mind-fold>summary{cursor:pointer;list-style:none;display:flex;align-items:center;gap:7px;padding:9px 0;
  font-size:12.5px;font-weight:600;color:var(--nf-ink);user-select:none;}
.nf-mind-fold>summary::-webkit-details-marker{display:none;}
.nf-mind-fold>summary::before{content:'▸';font-size:10px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-mind-fold[open]>summary::before{content:'▾';}
.nf-mind-fold>summary:hover{color:var(--nf-ink);}
.nf-mind-fold .nf-mind-agent{margin-top:0;padding-top:10px;border-top:0;}
.nf-mind-fold .nf-mind-editor{padding-top:10px;border-top:1px solid var(--nf-line);}
.nf-mind-fold-body{padding-top:2px;}
.nf-mind-fold-inline{margin:6px 0 2px;background:transparent;}
.nf-mind-fold-inline>summary{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-mind-bound{display:flex;flex-wrap:wrap;gap:6px;}
.nf-mind-bound-chip{font-size:11.5px;line-height:1.5;padding:2px 8px;border-radius:999px;border:1px solid var(--nf-line);
  background:var(--nf-soft);color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-mind-bound-chip.knows{border-color:var(--nf-ink-soft);color:var(--nf-ink);background:color-mix(in srgb,var(--nf-ink) 8%,transparent);}
.nf-mind-bound-chip.suspects{border-style:dashed;color:var(--nf-ink);}
.nf-mind-bound-chip.misbeliefs{border-style:dotted;}
.nf-mind-result{margin-top:10px;padding:10px 12px;border:1px solid var(--nf-line);border-radius:9px;background:var(--nf-soft);
  font-size:12.5px;line-height:1.7;}
.nf-mind-result b{font-weight:620;}
@media(max-width:760px){.nf-minds{grid-template-columns:1fr;}.nf-mind-list{position:static;max-height:none;flex-direction:row;flex-wrap:wrap;}}

.nf-fact-flag{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-sofar-entry + .nf-sofar-entry{margin-top:12px;padding-top:12px;border-top:1px solid var(--nf-line);}
.nf-sofar-head{font-size:11.5px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-secondary,#6b6b70);margin-bottom:4px;font-variant-numeric:tabular-nums;}
.nf-turn{padding:6px 10px;border-radius:7px;}
.nf-turn:hover{background:var(--nf-soft);}
.nf-turn:disabled{opacity:.35;}
.nf-turn-sep{opacity:.4;}
/* 窄屏专用：把「还有几项等确认」放在手边，右栏排到后面也不怕找不到 */
.nf-only-narrow{display:none;}
.nf-jump{align-items:center;gap:8px;margin:-4px 0 14px;padding:9px 12px;border-radius:9px;
  border:1px dashed color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d68910) 55%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d68910) 8%,transparent);
  font-size:12.5px;color:var(--dsw-alias-label-primary,#1c1c1e);cursor:pointer;}
@media (max-width:960px){.nf-only-narrow.nf-jump{display:flex;}}
/* 卡住的章：不是报错，是要作者挑一条路走 */
.nf-stall{padding:16px 18px;border-radius:12px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d68910) 46%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d68910) 7%,var(--dsw-alias-bg-layer-1,#fff));}
.nf-stall-head{display:flex;align-items:center;gap:9px;font-size:14.5px;font-weight:600;line-height:1.4;}
.nf-stall-badge{font-size:11px;font-weight:600;padding:1px 8px;border-radius:999px;color:#fff;
  background:var(--dsw-alias-state-warn-primary,#d68910);}
.nf-stall-reasons{margin:10px 0 0;padding-left:18px;font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-primary,#1c1c1e);}
.nf-stall-note{margin-top:10px;font-size:12.5px;line-height:1.65;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-stall{max-width:900px;}
.nf-stall-actions{display:flex;align-items:center;gap:8px;margin-top:12px;flex-wrap:wrap;}
.nf-stall-actions .nf-btn{flex:none;height:36px;font-size:13px;}
.nf-stall-actions .nf-btn.primary{min-width:120px;}
.nf-stall-foot{display:flex;align-items:center;gap:10px;margin-top:10px;flex-wrap:wrap;}
.nf-stall-hint{font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#6b6b70);}

/* 世界 */
.nf-world{display:grid;grid-template-columns:minmax(0,320px) minmax(0,1fr);gap:28px;align-items:start;}
.nf-chipbtn{font:inherit;font-size:12px;padding:4px 10px;border-radius:999px;cursor:pointer;border:1px solid var(--nf-line);
  background:transparent;color:var(--dsw-alias-label-secondary,#6b6b70);white-space:nowrap;}
.nf-chipbtn:hover{color:var(--dsw-alias-label-primary,#1c1c1e);}
.nf-chipbtn.on{border-color:var(--nf-ink);color:var(--nf-ink);background:color-mix(in srgb,var(--nf-ink) 9%,transparent);}
.nf-cardlist{margin-top:14px;max-height:58vh;overflow:auto;border-top:1px solid var(--nf-line);}
.nf-cardsearch{display:flex;align-items:center;gap:6px;margin-top:12px;}
.nf-newcard{margin-top:10px;padding:10px 12px;border:1px dashed var(--nf-line);border-radius:9px;background:var(--nf-soft);}
.nf-related{margin:8px 0 4px;padding:8px 10px;border:1px solid var(--nf-line);border-radius:9px;background:var(--nf-soft);}
.nf-related-title{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary,#8a8a90);margin-bottom:4px;}
.nf-related-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:3px;}
.nf-related-label{font-size:11.5px;color:var(--dsw-alias-label-secondary,#8a8a90);}
.nf-related-chip{display:inline-flex;align-items:center;gap:5px;font:inherit;font-size:11.5px;line-height:1.5;
  padding:2px 8px;border:1px solid var(--nf-line);border-radius:999px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;cursor:pointer;}
.nf-related-chip:hover{border-color:var(--nf-ink-soft);}
.nf-related-chip.missing{opacity:.72;text-decoration:line-through;}
.nf-related-tag{font-size:10px;color:var(--dsw-alias-label-secondary,#8a8a90);}
.nf-newcard .nf-textarea{margin:2px 0 8px;font-size:12.5px;}
.nf-cardsearch .nf-input{flex:1;min-width:0;height:30px;font-size:12px;}
.nf-cardsearch .nf-ghost{flex:none;font-size:11.5px;}
.nf-refpick{position:relative;display:block;}
.nf-refpick-button{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;text-align:left;
  padding:0 10px;height:32px;border:1px solid var(--nf-line);border-radius:7px;background:var(--nf-field);
  color:var(--dsw-alias-label-primary,#e8e8ea);font:inherit;font-size:13px;cursor:pointer;}
.nf-refpick-button:hover{border-color:var(--nf-ink-soft);}
.nf-refpick-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-refpick-empty{color:var(--dsw-alias-label-secondary,#8a8a90);}
.nf-refpick-caret{flex:none;font-size:10px;color:var(--dsw-alias-label-secondary,#8a8a90);}
.nf-refpick-pop{position:absolute;z-index:30;left:0;right:0;top:calc(100% + 4px);padding:8px;
  border:1px solid var(--nf-line);border-radius:9px;background:var(--dsw-alias-bg-layer-1,#1f1f22);
  box-shadow:0 10px 26px rgba(0,0,0,.28);}
.nf-refpick-list{max-height:240px;overflow:auto;margin-top:6px;}
.nf-refpick-item{display:flex;align-items:baseline;justify-content:space-between;gap:10px;width:100%;text-align:left;
  padding:6px 8px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:12.5px;cursor:pointer;}
.nf-refpick-item:hover,.nf-refpick-item.on{background:var(--nf-soft);}
.nf-refpick-line{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-refpick-sub{flex:none;font-size:10.5px;color:var(--dsw-alias-label-secondary,#6f6f74);}
.nf-refpick-none{padding:10px 8px;font-size:12px;color:var(--dsw-alias-label-secondary,#8a8a90);}
.nf-carditem{display:flex;flex-direction:column;gap:3px;width:100%;text-align:left;padding:9px 10px;border:0;cursor:pointer;
  border-bottom:1px solid var(--nf-line);background:transparent;font:inherit;color:inherit;}
.nf-carditem:hover{background:var(--nf-soft);}
.nf-carditem.on{background:color-mix(in srgb,var(--nf-ink) 10%,transparent);box-shadow:inset 3px 0 0 var(--nf-ink);}
.nf-carditem-name{font-size:13.5px;font-weight:550;}
.nf-carditem-sub{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b6b70);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-world-add{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;}
.nf-world-add .nf-btn{height:30px;font-size:12px;padding:0 12px;}
.nf-world-tools{display:flex;flex-direction:column;align-items:flex-start;gap:4px;margin-top:14px;}
.nf-cardform{padding:18px 20px;border-radius:12px;border:1px solid var(--nf-line);background:var(--dsw-alias-bg-layer-1,#fff);}
.nf-cardform-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:14px;}
.nf-cardform-head h3{margin:0;font-size:17px;font-weight:650;}
.nf-cardform-id{font-size:11px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-formgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 16px;}
.nf-formgrid .wide{grid-column:1/-1;}
.nf-rows{display:flex;flex-direction:column;gap:7px;align-items:flex-start;}
.nf-rows > .nf-select{width:100%;}
.nf-row3{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.2fr) minmax(0,1.2fr) auto;gap:7px;width:100%;align-items:center;}
.nf-readonly{font-size:12.5px;line-height:1.65;padding:7px 10px;border-radius:8px;background:var(--nf-soft);
  color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-pre{white-space:pre-wrap;}
.nf-colorfield{display:flex;align-items:center;gap:10px;}
.nf-colorfield input{width:38px;height:28px;padding:0;border:1px solid var(--nf-line);border-radius:6px;background:transparent;}

/* 地图：图本身是羊皮纸色，放进一个不抢戏的深框里 */
.nf-maptools{display:flex;align-items:center;gap:18px;flex-wrap:wrap;margin-bottom:14px;}
.nf-mapslider{display:flex;align-items:center;gap:10px;font-size:12px;}
.nf-mapslider input{width:180px;accent-color:var(--nf-ink);}
.nf-mapslider > span:first-child{min-width:5.5em;font-weight:550;font-variant-numeric:tabular-nums;}
.nf-mapzoom{display:flex;gap:6px;margin-left:auto;}
.nf-mapzoom .nf-btn{width:34px;height:30px;padding:0;}
.nf-mapcols{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:22px;align-items:start;}
.nf-mapview{overflow:auto;max-height:76vh;border-radius:10px;border:1px solid var(--nf-line);background:#2a251d;}
.nf-mapsvg{min-width:100%;}
.nf-mapsvg svg{display:block;width:100%;height:auto;}
.nf-mapview.editing .nf-m-region{cursor:grab;}
.nf-mapside .nf-panel{margin-bottom:14px;}
.nf-mapsel-name{font-size:17px;font-weight:650;margin-bottom:8px;}
.nf-mapsel-desc{margin-top:10px;font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary,#6b6b70);
  display:-webkit-box;-webkit-line-clamp:6;-webkit-box-orient:vertical;overflow:hidden;}
.nf-route-total{font-size:13px;font-weight:600;line-height:1.6;margin-bottom:6px;}

/* 审校意见与编辑 */
.nf-review{margin:22px 0 4px;padding:12px 14px;border-radius:10px;border:1px solid var(--nf-line);font-size:12.5px;line-height:1.65;}
.nf-review.blocked{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d68910) 55%,transparent);}
.nf-review-head{font-weight:600;font-size:13px;}
.nf-review-list{list-style:none;margin:8px 0 0;padding:0;}
.nf-review-list li{padding:7px 0;border-top:1px solid var(--nf-line);}
.nf-quoted{margin:0 6px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-fact-text .nf-quoted{display:block;margin:2px 0 0;font-size:11.5px;}
/* 审校清单：逐条勾选 */
.nf-review-item{display:grid;grid-template-columns:auto minmax(0,1fr);gap:6px 8px;align-items:start;}
.nf-review-item.off{opacity:.55;}
.nf-review-body{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:baseline;min-width:0;}
.nf-review-body .nf-sev{flex:none;justify-self:start;}
.nf-review-text{flex:1 1 100%;min-width:0;}
.nf-review-body .nf-review-fix{flex:1 1 100%;}
.nf-review-check{width:14px;height:14px;accent-color:var(--nf-ink);margin:0;align-self:start;margin-top:2px;}
.nf-review-foot{display:flex;align-items:center;gap:10px;margin-top:10px;flex-wrap:wrap;}
.nf-review-fix{display:block;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-review-good{margin-top:8px;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-sev{font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--nf-line);margin-right:4px;white-space:nowrap;}
.nf-find .nf-sev{margin-right:0;justify-self:start;}
.nf-sev-block{border-color:var(--dsw-alias-state-error-primary,#d33);color:var(--dsw-alias-state-error-primary,#d33);}
.nf-sev-warn{border-color:var(--dsw-alias-state-warn-primary,#d68910);color:var(--dsw-alias-state-warn-primary,#d68910);}
.nf-edit-head{max-width:840px;width:100%;margin:0 auto 12px;flex:none;}
.nf-editor{flex:1;min-height:0;max-width:840px;width:100%;margin:0 auto 12px;box-sizing:border-box;resize:none;
  font-family:ui-serif,Georgia,"Songti SC",serif;font-size:15px;line-height:2;letter-spacing:.01em;padding:16px 18px;
  border-radius:10px;border:1px solid var(--nf-line);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;}
.nf-editor-count{margin-left:auto;font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70);font-variant-numeric:tabular-nums;}
.nf-dialog-text{font-size:13px;line-height:1.7;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-dialog-wide{width:min(560px,92vw);}
.nf-dialog-label{margin-top:14px;font-size:11.5px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-conflict-preview{margin:6px 0 0;padding:10px 12px;border-radius:8px;background:var(--nf-soft);font-size:12px;line-height:1.7;
  white-space:pre-wrap;word-break:break-word;max-height:180px;overflow:auto;font-family:ui-serif,Georgia,"Songti SC",serif;}
.nf-conflict-rows{list-style:none;margin:6px 0 0;padding:0;font-size:12.5px;max-height:180px;overflow:auto;}
.nf-conflict-rows li{display:grid;grid-template-columns:96px minmax(0,1fr);gap:10px;padding:6px 0;border-top:1px solid var(--nf-line);}
.nf-conflict-rows b{font-weight:550;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-conflict-rows span{word-break:break-word;}
.nf-versions{margin:18px 0 4px;padding:12px 14px;border-radius:10px;border:1px solid var(--nf-line);}
.nf-versions .nf-sec-head{margin-bottom:6px;}
.nf-vlist{display:flex;flex-direction:column;}
.nf-vrow{display:grid;grid-template-columns:44px minmax(0,1fr) auto;gap:10px;align-items:center;padding:6px 0;
  border-top:1px solid var(--nf-line);font-size:12.5px;}
.nf-vrow.on{background:var(--nf-soft);}
.nf-vid{font-variant-numeric:tabular-nums;color:var(--nf-ink);font-weight:600;}
.nf-vmeta{color:var(--dsw-alias-label-secondary,#6b6b70);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-vacts{display:flex;gap:6px;flex:none;}
.nf-vacts .nf-ghost{padding:2px 4px;}
.nf-diff{margin-top:10px;max-height:340px;overflow:auto;font-family:ui-monospace,Consolas,monospace;font-size:12px;line-height:1.7;
  border-radius:8px;background:var(--nf-soft);padding:8px 10px;}
.nf-diff-line{white-space:pre-wrap;word-break:break-word;padding:0 4px;}
.nf-diff-line.add{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#32d74b) 16%,transparent);}
.nf-diff-line.del{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ff453a) 14%,transparent);}
.nf-diff-line.add::before{content:"+ ";opacity:.6;}
.nf-diff-line.del::before{content:"− ";opacity:.6;}
.nf-diff-legend{float:right;display:flex;gap:10px;font-weight:400;}
.nf-diff-legend .add{color:var(--dsw-alias-state-success-primary,#32d74b);font-weight:500;}
.nf-diff-legend .del{color:var(--dsw-alias-state-error-primary,#ff453a);font-weight:500;}
.nf-draftdone{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b6b70);margin-left:auto;}
/* 空书架上的「接下来会发生什么」 */
.nf-steps-preview{list-style:none;margin:20px auto 0;padding:0;display:flex;flex-direction:column;gap:9px;max-width:460px;text-align:left;}
.nf-steps-preview li{font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary,#6b6b70);
  padding-left:10px;border-left:2px solid var(--nf-line);}
.nf-steps-preview b{color:var(--dsw-alias-label-primary,#1c1c1e);font-weight:600;margin-right:8px;}
.nf-pend-age{margin-left:auto;font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b6b70);flex:none;}
/* 回收站 */
.nf-trash{margin-top:10px;}
.nf-trash-list{margin-top:8px;border-top:1px solid var(--nf-line);padding-top:6px;}
.nf-trash-row{display:flex;align-items:center;gap:10px;padding:5px 0;font-size:12.5px;}
.nf-trash-name{color:var(--dsw-alias-label-primary,#1c1c1e);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-trash-meta{margin-left:auto;font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b6b70);flex:none;}
/* 自动保存的提示条：和编辑器同宽居中，别贴在屏幕最左边 */
.nf-draftbar{display:flex;align-items:center;gap:10px;margin:0 auto 10px;padding:8px 12px;border-radius:9px;font-size:12.5px;
  background:color-mix(in srgb,var(--nf-ink) 12%,transparent);border:1px solid var(--nf-ink-soft);max-width:840px;width:100%;box-sizing:border-box;}
.nf-draftbar-text{flex:1;min-width:0;line-height:1.5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-draftbar .nf-btn{height:28px;font-size:12px;flex:none;}
.nf-extbar{display:flex;align-items:center;gap:10px;margin:0 auto 10px;padding:8px 12px;border-radius:9px;font-size:12.5px;
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d68910) 12%,transparent);
  border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d68910) 42%,transparent);max-width:840px;width:100%;box-sizing:border-box;}

  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d68910) 12%,transparent);
  border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d68910) 42%,transparent);max-width:840px;}
.nf-extbar-text{flex:1;min-width:0;line-height:1.5;}
.nf-extbar .nf-btn{height:28px;font-size:12px;flex:none;}
.nf-gates{margin-top:12px;padding-top:6px;border-top:1px solid var(--nf-line);}
.nf-card-stage{font-size:10.5px;padding:1px 7px;border-radius:999px;border:1px solid var(--nf-ink-soft);color:var(--nf-ink);
  flex:none;margin-left:0;white-space:nowrap;font-weight:500;}
.nf-card-next{font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#6b6b70);margin-bottom:10px;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:2.9em;}

/* Phase 0：运行 Dock 与运行抽屉（任何来源的 run 都走这一套） */
.nf-rundock{flex:none;display:flex;align-items:center;gap:9px;padding:7px 20px;border-bottom:1px solid var(--nf-line);
  background:var(--nf-soft);font-size:12px;line-height:1.5;min-width:0;}
.nf-rundot{width:7px;height:7px;border-radius:50%;background:var(--nf-ink);flex:none;animation:nf-runpulse 1.4s ease-in-out infinite;}
.nf-rundot-wait{animation:none;opacity:1;background:var(--dsw-alias-state-warn-primary,#b26a00);}
@keyframes nf-runpulse{0%,100%{opacity:.35;transform:scale(.88);}50%{opacity:1;transform:scale(1.12);}}
.nf-runsource{flex:none;font-size:10.5px;border:1px solid var(--nf-line);border-radius:999px;padding:1px 7px;
  color:var(--dsw-alias-label-secondary,#6b6b70);white-space:nowrap;}
.nf-runlabel{flex:none;white-space:nowrap;}
.nf-runnow{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-runtime{flex:none;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-rundock .nf-btn{height:27px;padding:0 10px;font-size:11.5px;border-radius:7px;}
/* 0.60：失败/被拦/停下/打断的终态提示条——留在每一页，不再一出错就消失 */
.nf-rundock-terminal{border-bottom-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b47a2b) 34%,var(--nf-line));
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b47a2b) 8%,var(--nf-soft));}
.nf-rundock-terminal .nf-rundot{animation:none;opacity:1;background:var(--dsw-alias-state-warn-primary,#b47a2b);}
.nf-rundock-terminal.nf-rundock-blocked .nf-runlabel,
.nf-rundock-terminal.nf-rundock-cancelled .nf-runlabel,
.nf-rundock-terminal.nf-rundock-interrupted .nf-runlabel{color:var(--dsw-alias-state-warn-primary,#9a6410);}
.nf-rundock-error{border-bottom-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0504d) 42%,var(--nf-line));
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0504d) 8%,var(--nf-soft));}
.nf-rundock-error .nf-rundot{background:var(--dsw-alias-state-error-primary,#c0504d);}
.nf-rundock-error .nf-runlabel{color:var(--dsw-alias-state-error-primary,#a83a36);}
.nf-rundrawer-backdrop{position:absolute;inset:0;z-index:30;background:rgba(0,0,0,.22);}
.nf-rundrawer{position:absolute;top:0;right:0;bottom:0;z-index:31;width:min(460px,94%);display:flex;flex-direction:column;
  background:var(--dsw-alias-bg-overlay,#17171a);color:var(--dsw-alias-label-primary,#eee);box-shadow:-18px 0 50px rgba(0,0,0,.24);}
.nf-rundrawer-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:18px 20px 12px;
  border-bottom:1px solid var(--nf-line);flex:none;}
.nf-rundrawer-kicker{font-size:10.5px;letter-spacing:.16em;color:var(--dsw-alias-label-secondary,#8a8a8f);margin-bottom:4px;}
.nf-rundrawer-title{margin:0;font-size:17px;font-weight:650;line-height:1.35;}
.nf-rundrawer-body{padding:14px 20px;overflow:auto;min-height:0;flex:1 1 auto;}
.nf-rundrawer-body.nf-rundrawer-history{flex:0 1 auto;max-height:34%;border-top:1px solid var(--nf-line);padding-top:12px;}
.nf-runstate{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;}
.nf-runstatus{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:600;padding:2px 8px;border-radius:999px;
  border:1px solid var(--nf-line);background:var(--nf-soft);white-space:nowrap;}
.nf-runstatus::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.8;}
.nf-runstatus-running{color:var(--nf-ink);}
.nf-runstatus-done{color:var(--dsw-alias-state-success-primary,#4f9a72);}
.nf-runstatus-waiting,.nf-runstatus-blocked{color:var(--dsw-alias-state-warn-primary,#b47a2b);}
.nf-runstatus-error,.nf-runstatus-cancelled,.nf-runstatus-interrupted{color:var(--dsw-alias-state-error-primary,#c0504d);}
.nf-runmeta{font-size:11.5px;color:var(--dsw-alias-label-secondary,#8a8a8f);}
.nf-runstate .nf-btn{height:28px;padding:0 11px;font-size:11.5px;margin-left:auto;}
.nf-runnow-big{font-size:13.5px;line-height:1.7;font-weight:550;margin:2px 0 6px;}
.nf-runhint{font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#8a8a8f);}
.nf-runresult{margin-top:10px;padding:10px 12px;border:1px solid var(--nf-line);border-radius:9px;background:var(--nf-soft);
  font-size:12px;line-height:1.7;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary,#bbb);}
.nf-live{margin-top:10px;border:1px solid var(--nf-line);border-radius:10px;background:var(--nf-soft);overflow:hidden;}
.nf-live-chapter{margin:14px 0 12px;}
.nf-live-head{display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid var(--nf-line);font-size:12px;line-height:1.5;}
.nf-live-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--nf-ink);animation:nf-livepulse 1.4s ease-in-out infinite;}
.nf-live-title{font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-live-count{margin-left:auto;flex:none;color:var(--dsw-alias-label-secondary,#8a8a8f);font-variant-numeric:tabular-nums;}
.nf-live-body{max-height:min(46vh,420px);overflow:auto;padding:14px 18px;font-size:15px;line-height:1.95;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-primary,#2c2c2e);}
.nf-live-body.nf-live-drawer{max-height:240px;font-size:13px;line-height:1.85;padding:10px 12px;}
.nf-live-empty{padding:14px 18px;color:var(--dsw-alias-label-secondary,#8a8a8f);font-size:12.5px;}
.nf-live-foot{display:flex;align-items:center;gap:10px;padding:8px 12px;border-top:1px solid var(--nf-line);font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,#8a8a8f);}
.nf-live-foot .nf-btn{height:24px;padding:0 8px;font-size:11px;margin-left:auto;flex:none;}
.nf-live-note{color:var(--dsw-alias-state-warn-primary,#b47a2b);}
@keyframes nf-livepulse{0%,100%{opacity:.35}50%{opacity:1}}
@media (prefers-reduced-motion: reduce){.nf-live-dot{animation:none;}}
.nf-runsec{margin-top:18px;}
.nf-runsec-title{font-size:11.5px;font-weight:600;letter-spacing:.08em;color:var(--dsw-alias-label-secondary,#8a8a8f);margin-bottom:8px;
  display:flex;align-items:center;gap:8px;}
.nf-runsec-title::before{content:"";width:10px;height:2px;border-radius:1px;background:var(--nf-ink);}
.nf-runtimeline{list-style:none;margin:0;padding:0 0 0 2px;display:flex;flex-direction:column;gap:6px;}
.nf-runevent{display:flex;gap:9px;font-size:12px;line-height:1.65;padding:3px 0;border-bottom:1px dashed transparent;}
.nf-runtimeline-at{flex:none;width:44px;text-align:right;font-size:10.5px;color:var(--dsw-alias-label-secondary,#7d7d84);
  font-variant-numeric:tabular-nums;padding-top:1px;}
.nf-runtimeline-text{min-width:0;word-break:break-word;}
.nf-runevent-llm-start .nf-runtimeline-text,.nf-runevent-llm-end .nf-runtimeline-text{color:var(--dsw-alias-label-secondary,#aaa);}
.nf-runevent-run-end .nf-runtimeline-text{font-weight:600;}
.nf-runevent-log .nf-runtimeline-text{color:var(--dsw-alias-state-warn-primary,#b47a2b);}
.nf-runempty{font-size:12px;line-height:1.7;color:var(--dsw-alias-label-secondary,#8a8a8f);}
.nf-runhint-terminal{margin-top:8px;padding:8px 10px;border-left:2px solid var(--nf-ink);border-radius:6px;background:var(--nf-soft);}
.nf-runhint-actions{margin-top:8px;display:flex;gap:8px;align-items:center;}
.nf-runhint-actions .nf-btn{height:28px;padding:0 12px;font-size:11.5px;}
.nf-runhistory{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px;}
.nf-runhistory-item{display:flex;align-items:center;gap:8px;font-size:12px;line-height:1.6;min-width:0;}
.nf-runhistory-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nf-runhistory-time{flex:none;font-size:10.5px;color:var(--dsw-alias-label-secondary,#7d7d84);font-variant-numeric:tabular-nums;}
.nf-runhistory-item .nf-runstatus{font-size:10.5px;font-weight:500;padding:1px 6px;}
.nf-runhistory-item .nf-runstatus::before{display:none;}
.nf-runhistory-btn{width:100%;box-sizing:border-box;border:1px solid transparent;background:none;padding:4px 6px;border-radius:6px;cursor:pointer;text-align:left;font-family:inherit;color:inherit;}
.nf-runhistory-btn:hover,.nf-runhistory-btn:focus-visible{background:var(--nf-soft);}
.nf-runhistory-btn[aria-pressed="true"]{border-color:var(--nf-line);background:var(--nf-soft);}

/* 书内工作区：左侧导航 + 主内容（章节全屏阅读/编辑除外） */
.nf-workshell{display:grid;grid-template-columns:128px minmax(0,1fr);gap:22px;align-items:start;}
.nf-workspace-main{min-width:0;}
.nf-booknav{position:sticky;top:0;display:flex;flex-direction:column;gap:2px;padding:4px 0;}
.nf-booknavbtn{border:0;background:transparent;text-align:left;font:inherit;font-size:12.5px;line-height:1.5;padding:8px 10px;border-radius:8px;color:var(--dsw-alias-label-secondary,#6b6b70);cursor:pointer;white-space:nowrap;}
.nf-booknavbtn:hover{background:var(--nf-soft);color:var(--dsw-alias-label-primary,#1c1c1e);}
.nf-booknavbtn.on{background:var(--nf-soft);color:var(--nf-ink);font-weight:600;box-shadow:inset 2px 0 0 var(--nf-ink);}
.nf-viewhead{margin-bottom:14px;}
.nf-viewtitle{margin:0 0 6px;font-size:20px;font-weight:650;letter-spacing:.01em;}
.nf-viewhead .nf-hint{margin:0;}
@media (max-width:1050px){
  .nf-workshell{grid-template-columns:minmax(0,1fr);gap:10px;}
  .nf-booknav{position:static;flex-direction:row;overflow-x:auto;padding:0 0 6px;gap:4px;border-bottom:1px solid var(--nf-line);}
  .nf-booknavbtn{padding:6px 10px;border-radius:999px;}
  .nf-booknavbtn.on{box-shadow:inset 0 0 0 1px var(--nf-ink-soft);}
}

/* Phase 1：一句话运行（Run Sheet）、墨的局部改写、长期要求 */
.nf-runsheet-mask{position:fixed;inset:0;z-index:70;background:rgba(0,0,0,.28);}
.nf-runsheet{position:fixed;z-index:71;top:50%;left:50%;transform:translate(-50%,-50%);width:min(760px,calc(100vw - 28px));max-height:min(88vh,900px);
  display:flex;flex-direction:column;background:var(--dsw-alias-bg-overlay,#fafafa);border:1px solid var(--nf-line);border-radius:14px;box-shadow:0 24px 60px rgba(0,0,0,.3);}
.nf-runsheet-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px 20px 10px;border-bottom:1px solid var(--nf-line);flex:none;}
.nf-runsheet-kicker{font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-runsheet-title{margin:2px 0 0;font-size:18px;font-weight:650;}
.nf-runsheet-body{padding:12px 20px 18px;overflow:auto;min-height:0;}
.nf-runsheet-body > .nf-textarea{margin-top:8px;}
.nf-runsheet-actions{display:flex;align-items:center;gap:10px;margin-top:8px;flex-wrap:wrap;}
.nf-runsheet-actions .nf-btn{height:32px;padding:0 12px;font-size:12px;}
.nf-runsheet-other{margin-top:10px;padding:10px 12px;border:1px solid var(--nf-line);border-radius:9px;font-size:12.5px;line-height:1.7;}
.nf-runsheet-summary{margin-top:12px;padding:12px 14px;border:1px solid var(--nf-line);border-radius:10px;background:var(--nf-soft);}
.nf-runsheet-live{font-size:13px;line-height:1.7;font-weight:550;margin-top:4px;}
.nf-runsheet-notes{margin:6px 0 0;padding-left:18px;font-size:11.5px;line-height:1.7;color:var(--dsw-alias-state-warn-primary,#b47a2b);}
.nf-runchips{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px;}
.nf-runchip{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--nf-line);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#666);white-space:nowrap;}
.nf-runchip.warn{color:var(--dsw-alias-state-warn-primary,#b47a2b);}
.nf-runchips .nf-sec-link{margin-left:auto;}
.nf-runform{margin-top:12px;border-top:1px solid var(--nf-line);padding-top:12px;}
.nf-runform-row{display:flex;flex-wrap:wrap;gap:10px 18px;align-items:center;font-size:12.5px;margin-bottom:10px;}
.nf-runform-row label{display:inline-flex;align-items:center;gap:5px;}
.nf-runform-row input[type=number]{width:76px;padding:6px 8px;border:1px solid var(--nf-line);border-radius:7px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font:inherit;}
.nf-runform-row input[type=number]:disabled{opacity:.45;}
.nf-runform-checkrow{gap:8px 18px;}
.nf-runcheck{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;cursor:pointer;line-height:1.6;}
.nf-runform > .nf-textarea{margin:4px 0 10px;}
.nf-runsheet-foot{display:flex;align-items:center;gap:8px;margin-top:14px;flex-wrap:wrap;}
.nf-runsheet-foot .nf-hint{flex:1;min-width:180px;margin:0;}
.nf-runsheet-foot .nf-btn{height:34px;font-size:12.5px;}
.nf-airow{display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap;}
.nf-airow input{flex:1;min-width:160px;padding:8px 10px;border:1px solid var(--nf-line);border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font:inherit;font-size:12.5px;}
.nf-airow .nf-btn{height:32px;padding:0 12px;font-size:12px;flex:none;}
.nf-aipreview{margin:10px 0;padding:12px 14px;border:1px solid var(--nf-ink-soft);border-radius:10px;background:var(--nf-soft);}
.nf-aiextract{margin:8px 0 10px;padding:10px 12px;border:1px dashed var(--nf-line);border-radius:9px;background:var(--nf-soft);}
.nf-aisource-list{display:flex;flex-direction:column;gap:6px;margin-top:8px;}
.nf-sourcehit{display:flex;align-items:flex-start;gap:8px;padding:7px 9px;border:1px solid var(--nf-line);border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);font-size:12px;line-height:1.65;}
.nf-sourcehit-text{flex:1;min-width:0;color:var(--dsw-alias-label-secondary,#9a9a9f);}
.nf-sourcehit-text b{display:block;font-size:11.5px;color:var(--dsw-alias-label-primary,#eee);margin-bottom:2px;}
.nf-sourcehit .nf-mochip{flex:none;}
.nf-aipreview-title{font-size:11.5px;font-weight:600;letter-spacing:.04em;color:var(--nf-ink);margin-bottom:6px;}
.nf-aipreview-item{margin:8px 0;}
.nf-aipreview-item b{display:block;font-size:11px;color:var(--dsw-alias-label-secondary,#8a8a8f);font-weight:600;margin-bottom:2px;}
.nf-aipreview-item p{margin:0;font-size:12.5px;line-height:1.75;white-space:pre-wrap;}
.nf-aipreview-text{font-size:13px;line-height:1.8;white-space:pre-wrap;word-break:break-word;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--nf-line);max-height:260px;overflow:auto;}
.nf-moibar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:6px 0 8px;padding:7px 9px;border:1px solid var(--nf-line);border-radius:9px;background:var(--nf-soft);font-size:11.5px;}
.nf-moilabel{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:6px;background:var(--nf-ink);color:#fff;font-size:12px;font-weight:700;font-family:ui-serif,Georgia,"Songti SC",serif;flex:none;}
.nf-moihint{color:var(--dsw-alias-label-secondary,#6b6b70);white-space:nowrap;}
.nf-mochip{font:inherit;font-size:11.5px;padding:3px 9px;border-radius:999px;border:1px solid var(--nf-line);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;cursor:pointer;flex:none;}
.nf-mochip:hover:not(:disabled){border-color:var(--nf-ink);}
.nf-mochip:disabled{opacity:.5;cursor:default;}
.nf-moinput{flex:1;min-width:160px;border:0;background:transparent;color:inherit;font:inherit;font-size:12px;padding:3px 2px;outline:none;}
.nf-runrules{margin-top:8px;font-size:11.5px;line-height:1.7;color:var(--dsw-alias-label-secondary,#6b6b70);}
.nf-rulelist{list-style:none;margin:0 0 10px;padding:0;display:flex;flex-direction:column;gap:6px;}
.nf-rulelist li{display:flex;align-items:flex-start;gap:8px;padding:7px 10px;border:1px solid var(--nf-line);border-radius:8px;font-size:12.5px;line-height:1.7;}
.nf-rulelist li span{flex:1;min-width:0;}
.nf-rulelist li .nf-ghost{padding:0 2px;flex:none;}
.nf-settings-summary{display:flex;flex-wrap:wrap;gap:6px;}
.nf-settings-chip{font-size:11.5px;line-height:1.5;padding:3px 8px;border-radius:999px;border:1px solid var(--nf-line);background:var(--nf-soft);color:var(--dsw-alias-label-primary,#d8d8dc);}
.nf-sourcehint{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin:0 0 10px;font-size:11.5px;line-height:1.7;color:var(--dsw-alias-label-secondary,#7c7c82);}
.nf-srclabel{font-weight:600;color:var(--dsw-alias-label-secondary,#a0a0a6);}
.nf-sourcechip{font:inherit;font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid var(--nf-ink-soft);background:transparent;color:var(--nf-ink);cursor:pointer;}
.nf-sourcechip:hover{background:var(--nf-soft);}
@media (max-width:700px){
  .nf-rundock{padding:6px 12px;gap:6px;font-size:11.5px;}
  .nf-runsource,.nf-runtime{display:none;}
  .nf-rundock .nf-btn{padding:0 8px;}
  .nf-runnow{display:none;}
  .nf-runsheet{width:calc(100vw - 16px);max-height:92vh;}
  .nf-moihint{display:none;}
}
@media (max-width:960px){
  .nf-cols,.nf-world,.nf-mapcols{grid-template-columns:minmax(0,1fr);}
  .nf-choices,.nf-grid3,.nf-formgrid{grid-template-columns:minmax(0,1fr);}
  .nf-row3{grid-template-columns:minmax(0,1fr);}
  .nf-main{padding:18px 16px 30px;}
  .nf-rail-name{display:none;}
  .nf-rail-step.now .nf-rail-name{display:inline;}
}
@media (prefers-reduced-motion:reduce){
  .nf-dot,.nf-rundot{animation:none;opacity:1;}
  .nf-card,.nf-btn,.nf-choice{transition:none;}
}
`

    /* ----------------------------------------------------------- 组件 */

    // 样式必须常驻：它一旦挂在某个页面里，页面切走时外面就是裸 DOM
    const StyleTag = () => h('style', { 'data-nf-style': '1' }, CSS)

    /**
     * 面板级错误边界：任何一页渲染出错，都该看到一句人话 + 重试，
     * 而不是整个面板白掉——宿主只会把 slot 静默清空，作者没有任何线索。
     * 这是全客户端唯一用 class 的地方：React 只认 class 的错误边界。
     */
    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
        this.reset = () => this.setState({ error: null })
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        try {
          // 控制台与宿主日志都留一份：白屏时这是唯一的线索
          console.error('[novel-forge] 面板渲染出错', error, info)
        } catch {
          // 忽略
        }
      }

      render() {
        if (this.state.error) {
          const message = String(this.state.error?.message ?? this.state.error ?? '未知错误')
          return h(
            'div',
            { className: 'nf-fatal' },
            h('b', null, '这一页渲染出错了'),
            h('div', { className: 'nf-fatal-msg' }, message),
            h('div', { className: 'nf-hint' }, '可以先点重试。如果一直这样，把这句话连同控制台里的报错发给我。'),
            h('button', { type: 'button', className: 'nf-btn', onClick: this.reset }, '重试'),
          )
        }
        return this.props.children
      }
    }

    /** 左侧栏列表里的一行：只画一枚图标，选中与跳转都由宿主处理（和灵枢同一套办法）。 */
    function ForgeIcon({ size = 16 }) {      return h(
        'svg',
        {
          style: { display: 'block', flex: 'none' },
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { key: 'cover', d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15.5H6.5A2.5 2.5 0 0 0 4 21V5.5Z' }),
        h('path', { key: 'lines', d: 'M9.5 7.5h5M9.5 11h5M9.5 14.5h3' }),
      )
    }

    /**
     * 兜底入口：宿主的左栏列表不存在（旧版 DSH / 别的壳）时，至少还有一枚按钮能进来。
     * 正常情况下它会被 ForgeIcon 那一行取代，不会同时出现两个入口。
     */
    function ForgeFallbackButton({ onOpen }) {
      return h(
        'button',
        {
          type: 'button',
          className: 'nf-mini',
          title: '墨 · 小说工坊',
          'aria-label': '打开小说工坊',
          'data-nf-open': 'footer',
          onClick: () => onOpen?.(),
        },
        h(
          'svg',
          { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
          h('path', { d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15.5H6.5A2.5 2.5 0 0 0 4 21V5.5Z' }),
          h('path', { d: 'M9.5 7.5h5M9.5 11h5M9.5 14.5h3' }),
        ),
      )
    }

    async function boot() {
      try {
        // 每次打开都回到书架：作者的默认入口不是上次那一章。
        set({ ...CLOSED, open: true, loading: true, error: null, route: { name: 'shelf' }, stack: [], view: 'list', chapter: null, dirty: false })
        await refreshBooks()
        if (store.models === null) void loadModels()
      } catch (error) {
        set({ error: messageOf(error) })
      } finally {
        set({ loading: false })
      }
    }

    /**
     * main 面板本体：作者在左栏点「墨 · 小说工坊」后，由宿主挂到中央区域。
     * 挂载时接上上次那本书（书架还没读过就先读一遍），卸载时停掉轮询。
     */
    function Panel() {
      const s = useStore()

      React.useEffect(() => {
        set({ open: true })
        startRunWatch()
        if ((store.books ?? []).length === 0) {
          void boot().catch(() => {})
        } else {
          if (store.models === null) void loadModels()
          const routeBook = store.route?.name && store.route.name !== 'shelf' ? store.route.book : null
          const last = routeBook ?? store.book ?? safeGet('novel-forge:book')
          if (last) {
            // 卸载时 cleanup 会停掉 /job 轮询；重挂后必须用 /state 重新接管正在跑的任务、
            // 清掉已经结束的陈旧 job，而不是拿着旧内存继续显示“运行中”。
            void refreshState(last).catch(() => {})
            if (store.route?.name === 'blueprint' && !store.dirty) void loadBlueprintTab(store.route.tab).catch(() => {})
            if (store.route?.name === 'chapter' && !store.dirty) void loadChapter(store.route.chapter).catch(() => {})
          }
        }
        return () => {
          stopPolling()
          stopRunWatch({ clear: true })
          // 面板卸载：清掉属于这个弹层的临时路由状态；未结算的 AI 提案由各编辑器的 unmount cleanup 拒绝。
          set({ open: false, runSheet: false, runSheetClose: null, outlineEdit: false })
        }
      }, [])

      React.useEffect(() => {
        reportUi()
      })

      React.useEffect(() => {
        const onKey = event => {
          if (event.key !== 'Escape') return
          if (s.runOpen) {
            set({ runOpen: false })
            return
          }
          if (s.runSheet) {
            // 与 RunSheet 里的取消/×/遮罩共用同一个关闭入口：busy/starting 时保持打开。
            if (typeof s.runSheetClose === 'function') s.runSheetClose()
            return
          }
          // 顶层优先：确认框 → 浮层（卡片菜单 / 重命名框）→ 选择态 → 章内编辑 → 路由，绝不越过层级
          if (s.conflict) {
            set({ conflict: null })
            return
          }
          if (s.confirm) {
            set({ confirm: null })
            return
          }
          if (s.menuFor || s.renaming) {
            set({ menuFor: null, renaming: null })
            return
          }
          if (s.exportMenu || s.runAllMenu) {
            set({ exportMenu: null, runAllMenu: null })
            return
          }
          // 正在输入框里打字：第一下 Esc 只是离开输入框，别把人带走
          const tag = event.target?.tagName ?? ''
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
            event.target.blur?.()
            return
          }
          // 选择模式也是"一层"：Esc 先退出选择，不动路由
          if (s.selecting) {
            set({ selecting: false, selected: [] })
            return
          }
          if (s.editing) {
            guarded(() => set({ editing: false, dirty: false }))
            return
          }
          // 书架是这层面板的第一层：面板的显示由左栏控制，Esc 不再把自己关掉
          if (s.route.name === 'shelf') return
          back()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [s.route, s.menuFor, s.renaming, s.exportMenu, s.confirm, s.selecting, s.editing, s.dirty, s.runOpen, s.runSheet])

      // 点菜单外面就收起：包括导出的主按钮菜单、全部写完菜单、书架卡的「更多」。
      // 之前只有 Esc 和换页会关；点别处菜单还挂着，得先按 Esc 才知道。
      React.useEffect(() => {
        if (!s.exportMenu && !s.runAllMenu && !s.menuFor) return undefined
        const onPointerDown = event => {
          const target = event.target
          if (target && typeof target.closest === 'function' && (target.closest('.nf-menu') || target.closest('[aria-haspopup="menu"]'))) return
          if (s.exportMenu || s.runAllMenu) set({ exportMenu: null, runAllMenu: null })
          if (s.menuFor) set({ menuFor: null })
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => document.removeEventListener('pointerdown', onPointerDown, true)
      }, [s.exportMenu, s.runAllMenu, s.menuFor])

      return h(
        React.Fragment,
        null,
        h(StyleTag, null),
        h(PanelBoundary, null, h('div', { className: 'nf-host' }, h(Page, { s }))),
      )
    }

    /* ------------------------------------------------------- 工作区外壳 */

    function Page({ s }) {
      // 换页时回到顶部：长页面切过去还停在半路，是最容易让人觉得「卡住了」的细节
      const routeKey = `${s.route.name}:${s.route.book ?? ''}:${s.route.chapter ?? ''}:${s.route.tab ?? ''}`
      React.useEffect(() => {
        const main = document.querySelector('.nf-main')
        if (main) main.scrollTop = 0
      }, [routeKey])
      const bookWorkspace = Boolean(s.route.book) && ['book', 'chapters', 'blueprint', 'settings', 'runs'].includes(s.route.name)
      return h(
        'div',
        { className: 'nf-page', 'aria-label': '小说工坊' },
        h(Topbar, { s }),
        h(RunDock, { s }),
        h(
          'div',
          { className: `nf-main${s.route.name === 'chapter' ? ' nf-main-fixed' : ''}` },
          bookWorkspace
            ? h('div', { className: 'nf-workshell' }, h(BookNav, { s }), h('div', { className: 'nf-workspace-main' }, mainView(s)))
            : mainView(s),
        ),
        h(Footbar, { s }),
        s.runOpen ? h(RunDrawer, { s }) : null,
        s.confirm ? h(ConfirmDialog, { confirm: s.confirm }) : null,
        s.conflict ? h(ConflictDialog, { conflict: s.conflict }) : null,
      )
    }

/**
 * 「这本书被别人改过了」：每 5 秒看一次改动序号，变了就悄悄刷新一次。
 * 只在没有任务在跑、也没有正在编辑的时候刷——不抢作者手上的活。
 */
function useBookFreshness(revision, onFresh) {
  React.useEffect(() => {
    const book = store.book
    // 老书还没有 ledger/revision（序号从 0 开始），0 也是有效值，不能当成「没有」
    if (!book || revision === undefined || revision === null) return undefined
    const timer = window.setInterval(async () => {
      if (typeof document !== 'undefined' && document.hidden) return
      if (store.job?.status === 'running' || store.editing || store.dirty) return
      try {
        const data = await api(`/revision?book=${enc(book)}&kind=book`)
        if (data?.version && String(data.version) !== String(revision)) onFresh()
      } catch {
        // 轮询失败不该打扰写作
      }
    }, 5000)
    return () => window.clearInterval(timer)
  }, [store.book, revision])
}

    function mainView(s) {
      switch (s.route.name) {
        case 'book':
          return h(BookView, { s })
        case 'chapter':
          return h(ChapterView, { s })
        case 'settings':
          return h(SettingsView, { s })
        case 'blueprint':
          return h(BlueprintView, { s })
        case 'chapters':
          return h(ChaptersView, { s })
        case 'runs':
          return h(RunsView, { s })
        default:
          return h(Shelf, { s })
      }
    }

    function Topbar({ s }) {
      const route = s.route
      const known = s.state?.dir === route.book ? s.state : s.books.find(item => item.dir === route.book)
      const bookTitle = known ? (known.titlePending ? '新书' : known.title) : '这本书'
      const crumbs = [
        h(
          'button',
          {
            key: 'shelf',
            type: 'button',
            className: `nf-crumb${route.name === 'shelf' ? ' here' : ''}`,
            'data-nf-action': 'crumb-shelf',
            onClick: () => void navigate({ name: 'shelf' }),
          },
          '书架',
        ),
      ]
      if (route.book && route.name !== 'shelf') {
        crumbs.push(h('span', { key: 'sep1', className: 'nf-sep' }, '/'))
        crumbs.push(
          h(
            'button',
            {
              key: 'book',
              type: 'button',
              className: `nf-crumb${route.name === 'book' ? ' here' : ''}`,
              onClick: () => void navigate({ name: 'book', book: route.book }),
            },
            bookTitle,
          ),
        )
      }
      if (route.name === 'chapter' && route.chapter) {
        crumbs.push(h('span', { key: 'sep2', className: 'nf-sep' }, '/'))
        crumbs.push(h('span', { key: 'ch', className: 'nf-crumb here' }, `第 ${route.chapter} 章`))
      }
      if (route.name === 'settings') {
        crumbs.push(h('span', { key: 'sep3', className: 'nf-sep' }, '/'))
        crumbs.push(h('span', { key: 'set', className: 'nf-crumb here' }, '设置'))
      }
      if (route.name === 'blueprint') {
        const label = BLUEPRINT_TABS.find(([id]) => id === route.tab)?.[1] ?? '故事核'
        crumbs.push(h('span', { key: 'sep4', className: 'nf-sep' }, '/'))
        crumbs.push(h('span', { key: 'bp', className: 'nf-crumb here' }, `蓝图 · ${label}`))
      }
      if (route.name === 'chapters') {
        crumbs.push(h('span', { key: 'sep5', className: 'nf-sep' }, '/'))
        crumbs.push(h('span', { key: 'chapters', className: 'nf-crumb here' }, '章节'))
      }
      if (route.name === 'runs') {
        crumbs.push(h('span', { key: 'sep6', className: 'nf-sep' }, '/'))
        crumbs.push(h('span', { key: 'runs', className: 'nf-crumb here' }, '运行'))
      }
      // 书内页面已有左侧导航：顶栏这两个按钮只在章节阅读/编辑等没有导航的页面保留，避免重复
      const hasBookNav = Boolean(route.book) && ['book', 'chapters', 'blueprint', 'settings', 'runs'].includes(route.name)

      return h(
        'div',
        { className: 'nf-topbar' },
        h(
          'button',
          { type: 'button', className: 'nf-brand', title: '回到书架', 'data-nf-action': 'brand-home', onClick: () => void navigate({ name: 'shelf' }) },
          h('b', null, '墨'),
          '小说工坊',
        ),
        h('div', { className: 'nf-crumbs' }, crumbs),
        route.name !== 'shelf'
          ? h('button', { type: 'button', className: 'nf-topbtn', 'data-nf-action': 'to-shelf', onClick: () => void navigate({ name: 'shelf' }) }, '书架')
          : null,
        route.book && !hasBookNav
          ? h(
              'button',
              {
                type: 'button',
                className: 'nf-topbtn',
                'data-nf-action': 'open-runs',
                title: s.run?.status === 'running' ? '正在运行，点开看实时进度' : '运行记录',
                onClick: () => set({ runOpen: true }),
              },
              s.run?.status === 'running' ? '运行 ●' : '运行',
            )
          : null,
        route.book && !hasBookNav
          ? h('button', { type: 'button', className: 'nf-topbtn', 'data-nf-action': 'to-settings', onClick: () => void navigate({ name: 'settings', book: route.book }) }, '设置')
          : null,
      )
    }

    function Footbar({ s }) {
      const fallback = s.models?.default
      const writer = s.state?.models?.writer
      const concrete = writer || (fallback ? `${fallback.provider}/${fallback.model}` : '')
      return h(
        'div',
        { className: 'nf-footbar' },
        h('span', null, '写作模型：'),
        h('span', { style: { color: 'var(--dsw-alias-label-primary)' } }, concrete || '跟随 DSH 默认'),
        concrete ? h('span', { style: { fontSize: 10.5, opacity: 0.75 } }, writer ? '（本书指定）' : '（DSH 全局默认）') : null,
        s.route.book
          ? h('button', { type: 'button', className: 'nf-ghost', 'data-nf-action': 'model-change', onClick: () => void navigate({ name: 'settings', book: s.route.book }) }, '更改')
          : null,
        h('span', { style: { marginLeft: 'auto' } }, s.state && s.route.name !== 'shelf' ? `${s.state.titlePending ? '新书' : `《${s.state.title}》`}· ${s.state.words} 字` : `${(s.books ?? []).length} 本书`),
      )
    }

    /* ------------------------------------------------------------ 运行 Dock / 抽屉 */

    const RUN_PHASE_LABELS = {
      maintenance: '整理未完成的收尾',
      foundation: '搭蓝图',
      plan: '规划章纲',
      write: '写正文',
      review: '审校',
      revise: '返修',
      finalize: '定稿',
      facts: '设定回写',
      rolling: '刷新摘要',
    }

    function runPhaseLabel(phase) {
      return RUN_PHASE_LABELS[phase] ?? String(phase ?? '准备')
    }

    function runStatusText(status) {
      return { running: '正在运行', waiting: '等你确认', blocked: '被拦住了', cancelled: '已停止', error: '出错了', done: '已完成', interrupted: '被打断了' }[status] ?? String(status ?? '')
    }

    function runSourceText(source) {
      return { panel: '面板', tool: '对话', command: '命令' }[source] ?? String(source ?? '')
    }

    function runLlmTitle(label) {
      const raw = String(label ?? '')
      if (/^write-ch\d+/u.test(raw)) return '写手模型写正文'
      if (/^repair-ch\d+/u.test(raw)) return '修稿模型'
      if (/^review-ch\d+/u.test(raw)) return '审校模型'
      if (/^revise-ch\d+/u.test(raw)) return '返修模型'
      if (/^facts-ch\d+/u.test(raw)) return '设定回写模型'
      if (raw === 'rolling') return '摘要模型'
      if (raw.startsWith('world-')) return '世界设定模型'
      if (raw.startsWith('plan')) return '规划模型'
      if (raw === 'intent') return '理解这次怎么写'
      const assist = { 'assist-outline': '起草章纲', 'assist-rewrite': '按你的要求改写', 'assist-polish': '润色选段', 'assist-expand': '扩写选段', 'assist-shorten': '精简选段', 'assist-draft': '起草一段', 'assist-card-draft': '补全设定卡', 'assist-card-extract': '从文字提取设定' }
      if (assist[raw]) return assist[raw]
      const map = { interview: '立项访谈', pitch: '故事方向', idea: '故事核', master: '总纲', arc: '章位表', style: '文风分析' }
      return map[raw] ?? (raw || '模型')
    }

    const LIVE_KIND_LABELS = { draft: '初稿', repair: '修复稿', revise: '返修稿', expand: '补足稿', trim: '精简稿' }
    function liveKindLabel(kind) {
      return LIVE_KIND_LABELS[kind] ?? '模型输出'
    }

    /**
     * 模型实时输出的过程稿。只是观测：不进章节数据、不进上下文、不存档；
     * 完成并采用之后由服务端返回的正式版本接管页面。
     */
    function LiveOutput({ live, variant = 'drawer' }) {
      const bodyRef = React.useRef(null)
      const [follow, setFollow] = React.useState(true)
      const updateKey = `${live?.attemptId ?? ''}:${live?.chars ?? 0}`
      React.useEffect(() => {
        if (!follow || !bodyRef.current) return
        bodyRef.current.scrollTop = bodyRef.current.scrollHeight
      }, [updateKey, follow])
      if (!live) return null
      const prose = Number(live.chapter) > 0 && live.kind !== 'text'
      const title = prose
        ? `正在写第 ${live.chapter} 章 · ${liveKindLabel(live.kind)}`
        : `${runLlmTitle(live.label)} · 实时输出`
      return h('div', { className: `nf-live${variant === 'chapter' ? ' nf-live-chapter' : ''}`, role: 'region', 'aria-label': title, 'data-nf-action': 'live-output', 'data-nf-live-kind': live.kind, 'data-nf-live-chapter': live.chapter ?? '' },
        h('div', { className: 'nf-live-head' },
          h('span', { className: 'nf-live-dot', 'aria-hidden': 'true' }),
          h('span', { className: 'nf-live-title' }, title + (live.retry ? ' · 重试' : '')),
          h('span', { className: 'nf-live-count', role: 'status' }, `${Number(live.chars) || 0} 字`),
        ),
        h('div', { ref: bodyRef, className: `nf-live-body${variant === 'drawer' ? ' nf-live-drawer' : ''}`, tabIndex: 0, 'aria-label': '实时的模型正文（过程稿）' },
          live.text ? String(live.text) : h('span', { className: 'nf-live-empty' }, '等待模型输出第一段正文…'),
        ),
        h('div', { className: 'nf-live-foot' },
          h('span', { className: 'nf-live-note' }, '过程稿 · 未审 · 不存档；只在本次生成完成后才成为章节版本'),
          prose ? h('button', { type: 'button', className: 'nf-btn secondary', 'data-nf-action': 'live-follow', 'aria-pressed': follow ? 'true' : 'false', onClick: () => setFollow(value => !value) }, follow ? '已跟随最新' : '跟随最新') : null,
        ),
      )
    }

    function runCurrentDescription(run) {
      if (!run) return ''
      const cur = run.current
      const chapter = cur?.chapter ? `第 ${cur.chapter} 章` : cur?.from && cur?.to ? `第 ${cur.from}–${cur.to} 章` : ''
      if (cur?.llm) {
        const bits = [`正在${runLlmTitle(cur.llm.label)}${chapter ? `（${chapter}）` : ''}`]
        if (cur.llm.model) bits.push(cur.llm.model)
        const chars = Number(cur.llm.chars) || 0
        const reasoning = Number(cur.llm.reasoningChars) || 0
        const writing = /write-ch|repair-ch/u.test(String(cur.llm.label ?? ''))
        if (chars > 0) bits.push(writing ? `已收 ${chars} 字` : `已收 ${chars} 字输出`)
        else if (reasoning > 0) bits.push(`模型在思考（已想 ${reasoning} 字）`)
        else bits.push('等待模型响应')
        return bits.join(' · ')
      }
      if (cur?.phase) return `正在${runPhaseLabel(cur.phase)}${chapter ? ` · ${chapter}` : ''}`
      if (run.lastStep?.text) return `上一步：${run.lastStep.text}`
      return '准备中'
    }

    function formatRunElapsed(ms) {
      const total = Math.max(0, Math.round(Number(ms) / 1000))
      return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
    }

    function runClockTime(ts) {
      try {
        return new Date(Number(ts)).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      } catch {
        return ''
      }
    }

    function runEventLine(event) {
      if (!event || typeof event !== 'object') return ''
      const where = event.chapter ? ` · 第 ${event.chapter} 章` : event.from && event.to ? ` · 第 ${event.from}–${event.to} 章` : ''
      switch (event.type) {
        case 'run-start':
          return `开始运行（${runSourceText(event.source)}）`
        case 'run-end':
          return `运行结束：${runStatusText(event.status)}${event.error ? ` · ${String(event.error).slice(0, 140)}` : ''}`
        case 'phase-start':
          return `开始${runPhaseLabel(event.phase)}${where}`
        case 'phase-done':
          return `完成${runPhaseLabel(event.phase)}${where}`
        case 'llm-start':
          return `${runLlmTitle(event.label)} 开始调用${event.model ? ` · ${event.model}` : ''}`
        case 'llm-end':
          return event.ok
            ? `${runLlmTitle(event.label)} 返回${Number(event.ms) > 0 ? ` · ${(Number(event.ms) / 1000).toFixed(1)} 秒` : ''}${Number(event.chars) > 0 ? ` · ${event.chars} 字` : ''}`
            : `${runLlmTitle(event.label)} 失败${event.error ? ` · ${String(event.error).slice(0, 140)}` : ''}`
        case 'step':
          return event.text || stepLine(event) || '完成一步'
        case 'log':
          return event.message ?? '记录'
        default:
          return event.type ? String(event.type) : ''
      }
    }

    function RunDock({ s }) {
      const active = Boolean(s.run && s.run.status === 'running')
      const waitingCount = !active && s.route.book && s.state ? (s.state.pending ?? []).length : 0
      const terminal = !active && ['error', 'blocked', 'cancelled', 'interrupted'].includes(s.run?.status) ? s.run : null
      const showTerminal = Boolean(terminal) && waitingCount === 0 && s.runNoticeDismissed !== terminal.id
      const [now, setNow] = React.useState(Date.now())
      React.useEffect(() => {
        if (!active) return undefined
        const timer = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(timer)
      }, [active, s.run?.id])
      if (!active && waitingCount === 0 && !showTerminal) return null
      // 审核式停下来等作者时，run 已经结束（waiting）；Dock 不能就此消失，否则只有回概览才看得到「等你确认」。
      if (!active && waitingCount > 0) {
        return h(
          'div',
          { className: 'nf-rundock nf-rundock-wait', 'aria-label': '等你确认', 'data-nf-action': 'run-dock-waiting' },
          h('span', { className: 'nf-rundot nf-rundot-wait', 'aria-hidden': 'true' }),
          h('b', { className: 'nf-runlabel' }, `有 ${waitingCount} 项等你确认`),
          h('span', { className: 'nf-runnow' }, '回概览处理，墨阁再接着走。'),
          h('span', { className: 'nf-runspacer' }),
          h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'run-dock-pending', onClick: () => void navigate({ name: 'book', book: s.route.book }) }, '去处理'),
        )
      }
      // 0.60：失败/被拦/停下/被打断后，运行条留在每一页。之前只显示 running/等你确认，
      // 任务一出错条就消失；作者若刚好切到章节/蓝图页，只剩一句转瞬即逝的错误，甚至不知道停在哪。
      if (!active && showTerminal) {
        const summary = runTerminalSummary(terminal)
        const overviewBook = s.route.book ?? terminal.bookDir ?? s.state?.dir
        const canGoOverview = s.route.name !== 'book' && Boolean(overviewBook)
        return h(
          'div',
          {
            className: `nf-rundock nf-rundock-terminal nf-rundock-${terminal.status}`,
            'aria-label': '运行结束提示',
            role: 'status',
            'aria-live': 'polite',
            'data-nf-action': 'run-dock-terminal',
            'data-nf-status': terminal.status,
          },
          h('span', { className: 'nf-rundot nf-rundot-terminal', 'aria-hidden': 'true' }),
          h('span', { className: 'nf-runsource' }, runSourceText(terminal.source)),
          h('b', { className: 'nf-runlabel' }, runTerminalLabel(terminal.status)),
          h('span', { className: 'nf-runnow', title: summary }, summary),
          h('span', { className: 'nf-runspacer' }),
          canGoOverview
            ? h('button', { type: 'button', className: 'nf-btn primary', 'data-nf-action': 'run-terminal-overview', onClick: () => void navigate({ name: 'book', book: overviewBook }) }, '回概览')
            : null,
          h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'run-terminal-open', onClick: () => set({ runOpen: true }) }, '查看'),
          h('button', { type: 'button', className: 'nf-btn secondary', 'data-nf-action': 'run-terminal-dismiss', onClick: () => set({ runNoticeDismissed: terminal.id }) }, '知道了'),
        )
      }
      const run = s.run
      const started = run.current?.llm?.startedAt ?? run.current?.startedAt ?? run.startedAt
      return h(
        'div',
        { className: 'nf-rundock', 'aria-label': '运行状态' },
        h('span', { className: 'nf-rundot', 'aria-hidden': 'true' }),
        h('span', { className: 'nf-runsource' }, runSourceText(run.source)),
        h('b', { className: 'nf-runlabel' }, run.cancelling ? '正在停下' : `正在${run.label}`),
        h('span', { className: 'nf-runnow' }, runCurrentDescription(run)),
        h('span', { className: 'nf-runtime' }, formatRunElapsed(now - Number(started))),
        h('span', { className: 'nf-runspacer' }),
        h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'run-open', onClick: () => set({ runOpen: true }) }, '查看'),
        h(
          'button',
          { type: 'button', className: 'nf-btn', 'data-nf-action': 'run-stop', disabled: Boolean(run.cancelling), onClick: requestCancelRun },
          run.cancelling ? '停下中…' : '停下',
        ),
      )
    }

    function RunDrawer({ s }) {
      const run = s.run
      const active = Boolean(run && run.status === 'running')
      const [now, setNow] = React.useState(Date.now())
      React.useEffect(() => {
        if (!active) return undefined
        const timer = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(timer)
      }, [active, run?.id])
      if (!s.runOpen) return null
      const events = (s.runEvents ?? []).filter(event => event && event.type !== 'llm-progress')
      const started = run?.current?.llm?.startedAt ?? run?.current?.startedAt ?? run?.startedAt
      const elapsed = run ? formatRunElapsed((run.finishedAt ?? now) - Number(run.startedAt)) : ''
      return h(
        React.Fragment,
        null,
        h('div', { className: 'nf-rundrawer-backdrop', onClick: () => set({ runOpen: false }) }),
        h(
          'aside',
          { className: 'nf-rundrawer', role: 'dialog', 'aria-label': '运行详情' },
          h(
            'div',
            { className: 'nf-rundrawer-head' },
            h(
              'div',
              null,
              h('div', { className: 'nf-rundrawer-kicker' }, '运行'),
              h('h4', { className: 'nf-rundrawer-title' }, run ? run.label : '还没在跑'),
            ),
            h('button', { type: 'button', className: 'nf-close', 'aria-label': '关闭运行详情', 'data-nf-action': 'close-runs', onClick: () => set({ runOpen: false }) }, '×'),
          ),
          run
            ? h(
                'div',
                { className: 'nf-rundrawer-body' },
                h(
                  'div',
                  { className: 'nf-runstate' },
                  h('span', { className: `nf-runstatus nf-runstatus-${run.status}` }, run.cancelling ? '正在停下…' : runStatusText(run.status)),
                  h('span', { className: 'nf-runmeta' }, `${runSourceText(run.source)} · ${elapsed}${run.status === 'running' ? '' : ' · 已结束'}`),
                  run.status === 'running'
                    ? h(
                        'button',
                        { type: 'button', className: 'nf-btn', 'data-nf-action': 'run-stop', disabled: Boolean(run.cancelling), onClick: requestCancelRun },
                        run.cancelling ? '停下中…' : '停下',
                      )
                    : null,
                ),
                h('div', { className: 'nf-runnow-big' }, run.status === 'running' ? runCurrentDescription(run) : ['error', 'blocked', 'cancelled', 'interrupted'].includes(run.status) ? runTerminalSummary(run) : run.error || runStatusText(run.status)),
                run.status !== 'running' && ['error', 'blocked', 'cancelled', 'interrupted'].includes(run.status)
                  ? h(
                      React.Fragment,
                      null,
                      h('div', { className: 'nf-runhint nf-runhint-terminal', 'data-nf-hint': 'run-next-step' }, `下一步：${runTerminalHint(run)}`),
                      (() => {
                        const overviewBook = s.route?.book ?? run.bookDir ?? s.state?.dir
                        if (s.route?.name === 'book' || !overviewBook) return null
                        return h(
                          'div',
                          { className: 'nf-runhint-actions' },
                          h('button', { type: 'button', className: 'nf-btn primary', 'data-nf-action': 'run-drawer-overview', onClick: () => { set({ runOpen: false }); void navigate({ name: 'book', book: overviewBook }) } }, '回概览再继续'),
                        )
                      })(),
                    )
                  : null,
                run.status === 'running' && run.live
                  ? h(LiveOutput, { live: run.live, variant: 'drawer' })
                  : run.status === 'running' && run.current?.llm
                    ? h('div', { className: 'nf-runhint' }, '模型调用中——上面的字数随输出更新；这不是最终字数。')
                    : null,
                run.status !== 'running' && run.result?.text
                  ? h('div', { className: 'nf-runresult' }, String(run.result.text))
                  : null,
                h(
                  'div',
                  { className: 'nf-runsec' },
                  h('div', { className: 'nf-runsec-title' }, '时间线'),
                  events.length === 0
                    ? h('div', { className: 'nf-runempty' }, run.status === 'running' ? '正在等待第一段进度…' : '这次运行没有留下事件。')
                    : h(
                        'ol',
                        { className: 'nf-runtimeline' },
                        events.map((event, index) =>
                          h(
                            'li',
                            { key: `${event.seq ?? index}`, className: `nf-runevent nf-runevent-${event.type ?? 'event'}` },
                            h('span', { className: 'nf-runtimeline-at' }, `+${Math.max(0, Math.round((Number(event.at ?? run.startedAt ?? now) - Number(run.startedAt ?? event.at ?? now)) / 1000))}s`),
                            h('span', { className: 'nf-runtimeline-text' }, runEventLine(event)),
                          ),
                        ),
                      ),
                ),
              )
            : h('div', { className: 'nf-rundrawer-body' }, h('div', { className: 'nf-runempty' }, '现在没有在运行的任务。在对话里让墨阁开始写，或点书页上的「下一步」，进度会显示在这里。')),
          h(
            'div',
            { className: 'nf-rundrawer-body nf-rundrawer-history' },
            h('div', { className: 'nf-runsec-title' }, '最近运行'),
            (s.runs ?? []).length === 0
              ? h('div', { className: 'nf-runempty' }, '还没有运行记录。')
              : h(
                  'ul',
                  { className: 'nf-runhistory' },
                  (s.runs ?? []).slice(0, 10).map(item =>
                    h(
                      'li',
                      { key: item.id },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'nf-runhistory-item nf-runhistory-btn',
                          'data-nf-run-id': item.id,
                          'data-nf-action': 'run-history-open',
                          onClick: () => {
                            void openRunHistory(item.id)
                            set({ runOpen: false })
                            void navigate({ name: 'runs', book: s.route.book ?? s.state?.dir })
                          },
                        },
                        h('span', { className: 'nf-runhistory-label' }, item.label),
                        h('span', { className: `nf-runstatus nf-runstatus-${item.status}` }, runStatusText(item.status)),
                        h('span', { className: 'nf-runhistory-time' }, runClockTime(item.startedAt)),
                      ),
                    ),
                  ),
                ),
          ),
        ),
      )
    }

    /* --------------------------------------------------- 书内导航与列表页（壳层） */

    function BookNav({ s }) {
      const book = s.route.book ?? s.state?.dir
      if (!book) return null
      const active = s.route.name
      const waiting = Array.isArray(s.state?.pending) ? s.state.pending.length : 0
      const item = (key, label, next, isActive, onClick) =>
        h(
          'button',
          {
            key,
            type: 'button',
            className: `nf-booknavbtn${isActive ? ' on' : ''}`,
            'aria-current': isActive ? 'page' : undefined,
            'data-nf-action': `booknav-${key}`,
            onClick: onClick ?? (() => void navigate(next)),
          },
          label,
        )
      return h(
        'nav',
        { className: 'nf-booknav', 'aria-label': '这本书的页面' },
        item('overview', waiting > 0 ? `概览 · ${waiting} 项待确认` : '概览', { name: 'book', book }, active === 'book'),
        item('chapters', '章节', { name: 'chapters', book }, active === 'chapters'),
        item('story', '设定', { name: 'blueprint', book, tab: 'core' }, active === 'blueprint'),
        item('runs', s.run?.status === 'running' ? '运行 ●' : '运行', { name: 'runs', book }, active === 'runs'),
        item('settings', '设置', { name: 'settings', book }, active === 'settings'),
      )
    }

    function ChaptersView({ s }) {
      const state = s.state
      if (!state) {
        return h('div', { className: 'nf-bookwrap' }, h('div', { className: 'nf-panel' }, h('h4', null, s.loading ? '正在打开…' : '章节还没打开'), h('div', { className: 'nf-hint' }, s.error ?? '回到概览重试。')))
      }
      const allFinalized = state.totalChapters > 0 && state.finalized >= state.totalChapters
      return h(
        'div',
        { className: 'nf-bookwrap' },
        h(
          'div',
          { className: 'nf-viewhead' },
          h('h3', { className: 'nf-viewtitle' }, '章节'),
          h('div', { className: 'nf-hint' }, allFinalized
            ? `已定稿 ${state.finalized}/${state.totalChapters} 章 · 章节已全部定稿。点章节进入阅读/编辑；搜索、选择、展开全部都在下面。`
            : `已定稿 ${state.finalized}/${state.totalChapters} 章 · 下一章第 ${state.next} 章。点章节进入阅读/编辑；搜索、选择、展开全部都在下面。`),
        ),
        h(ChapterList, { s }),
      )
    }

    function RunsView({ s }) {
      const runs = Array.isArray(s.runs) ? s.runs : []
      const shown = s.run ?? null
      const picked = s.runPicked ?? null
      // llm-progress 是逐 token 的进度心跳，几百条会把真正的时间线冲掉；抽屉里也是过滤后再显示的。
      const pickedEvents = Array.isArray(picked?.events) ? picked.events.filter(event => event && event.type !== 'llm-progress') : []
      const progressCount = (picked?.events?.length ?? 0) - pickedEvents.length
      const bookDone = s.state?.stage?.id === 'done'
      const active = shown?.status === 'running'
      const [now, setNow] = React.useState(Date.now())
      React.useEffect(() => {
        if (!active) return undefined
        const timer = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(timer)
      }, [active, shown?.id])
      return h(
        'div',
        { className: 'nf-bookwrap' },
        h(
          'div',
          { className: 'nf-viewhead' },
          h('h3', { className: 'nf-viewtitle' }, '运行'),
          h('div', { className: 'nf-hint' }, '看当前与最近的运行。正在跑的任务会在这里和每页顶部的运行条同步更新；点「查看进度」打开完整时间线。'),
        ),
        shown
          ? h(
              'div',
              { className: 'nf-panel' },
              h(
                'div',
                { className: 'nf-runstate' },
                h('span', { className: `nf-runstatus nf-runstatus-${shown.status}` }, shown.cancelling ? '正在停下…' : runStatusText(shown.status)),
                h('span', { className: 'nf-runmeta' }, `${runSourceText(shown.source)} · ${formatRunElapsed((shown.finishedAt ?? now) - Number(shown.startedAt))}${shown.status === 'running' ? '' : ' · 已结束'}`),
              ),
              h('div', { className: 'nf-runnow-big' }, shown.status === 'running' ? runCurrentDescription(shown) : ['error', 'blocked', 'cancelled', 'interrupted'].includes(shown.status) ? runTerminalSummary(shown) : shown.error || runStatusText(shown.status)),
              shown.status !== 'running' && ['error', 'blocked', 'cancelled', 'interrupted'].includes(shown.status)
                ? h('div', { className: 'nf-runhint nf-runhint-terminal', 'data-nf-hint': 'run-next-step' }, `下一步：${runTerminalHint(shown)}`)
                : null,
              shown.status === 'running' && shown.live ? h(LiveOutput, { live: shown.live, variant: 'drawer' }) : null,
              shown.status !== 'running' && shown.result?.text ? h('div', { className: 'nf-runresult' }, String(shown.result.text)) : null,
              h(
                'div',
                { className: 'nf-airow' },
                h('button', { type: 'button', className: 'nf-btn secondary', 'data-nf-action': 'runs-open-drawer', onClick: () => set({ runOpen: true }) }, shown.status === 'running' ? '查看进度 / 时间线' : '查看详情 / 时间线'),
                shown.status === 'running'
                  ? h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'runs-stop', disabled: Boolean(shown.cancelling), onClick: requestCancelRun }, shown.cancelling ? '停下中…' : '停下')
                  : null,
              ),
            )
          : h(
              'div',
              { className: 'nf-panel' },
              h('div', { className: 'nf-runempty' }, bookDone ? '全书已经完本，现在没有正在进行的运行。到概览的「导出成书」取成品。' : '现在没有正在进行的运行。点概览的「接着写一章」，或在对话里让墨阁开始写作。'),
            ),
        h(
          'div',
          { className: 'nf-panel' },
          h('h4', null, '最近运行'),
          runs.length === 0
            ? h('div', { className: 'nf-runempty' }, '还没有运行记录。开始一次写作或审校后，这里会留下每个 run 的来源、状态与开始时间。')
            : h(
                'ul',
                { className: 'nf-runhistory' },
                runs.map(item =>
                  h(
                    'li',
                    { key: item.id },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'nf-runhistory-item nf-runhistory-btn',
                        'data-nf-run-id': item.id,
                        'data-nf-action': 'run-history-open',
                        'aria-pressed': picked?.id === item.id ? 'true' : 'false',
                        onClick: () => void openRunHistory(item.id),
                      },
                      h('span', { className: 'nf-runhistory-label' }, item.label),
                      h('span', { className: `nf-runstatus nf-runstatus-${item.status}` }, runStatusText(item.status)),
                      h('span', { className: 'nf-runhistory-time' }, runClockTime(item.startedAt)),
                    ),
                  ),
                ),
              ),
        ),
        picked
          ? h(
              'div',
              { className: 'nf-panel', 'data-nf-action': 'run-history-detail' },
              h(
                'div',
                { className: 'nf-sec-head' },
                h('h4', { style: { margin: 0 } }, '运行详情'),
                h('button', { type: 'button', className: 'nf-ghost', onClick: () => set({ runPicked: null }) }, '收起'),
              ),
              picked.loading ? h('div', { className: 'nf-hint' }, '正在读这条运行记录…') : null,
              picked.error ? h('div', { className: 'nf-err', role: 'alert' }, picked.error) : null,
              picked.run
                ? h(
                    React.Fragment,
                    null,
                    h(
                      'div',
                      { className: 'nf-runstate' },
                      h('span', { className: `nf-runstatus nf-runstatus-${picked.run.status}` }, runStatusText(picked.run.status)),
                      h('span', { className: 'nf-runmeta' }, `${runSourceText(picked.run.source)} · ${runClockTime(picked.run.startedAt)} · ${picked.run.label ?? ''}`),
                    ),
                    picked.run.error ? h('div', { className: 'nf-err', role: 'alert' }, picked.run.error) : null,
                    picked.run.result?.text ? h('div', { className: 'nf-runresult' }, String(picked.run.result.text)) : null,
                    h(
                      'div',
                      { className: 'nf-runsec' },
                      h('div', { className: 'nf-runsec-title' }, '时间线'),
                      pickedEvents.length > 0
                        ? h(
                            'ol',
                            { className: 'nf-runtimeline' },
                            pickedEvents.map((event, index) =>
                              h(
                                'li',
                                { key: `${event.seq ?? index}`, className: `nf-runevent nf-runevent-${event.type ?? 'event'}` },
                                h('span', { className: 'nf-runtimeline-at' }, `+${Math.max(0, Math.round((Number(event.at ?? picked.run.startedAt ?? 0) - Number(picked.run.startedAt ?? 0)) / 1000))}s`),
                                h('span', { className: 'nf-runtimeline-text' }, runEventLine(event)),
                              ),
                            ),
                          )
                        : h(
                            'ol',
                            { className: 'nf-runtimeline' },
                            (picked.run.steps ?? []).map((step, index) =>
                              h('li', { key: index, className: 'nf-runevent' }, h('span', { className: 'nf-runtimeline-text' }, step.text || stepLine(step) || '')),
                            ),
                          ),
                      pickedEvents.length === 0 && (picked.run.steps ?? []).length === 0
                        ? h('div', { className: 'nf-runempty' }, '这条记录没有留下时间线；这里只有结果。')
                        : null,
                      progressCount > 0 ? h('div', { className: 'nf-hint', style: { marginTop: 6 } }, `另有 ${progressCount} 条逐字进度已省略。`) : null,
                    ),
                  )
                : null,
            )
          : null,
      )
    }

    /* ------------------------------------------------------------ 书架 */

    function Shelf({ s }) {
      const [creating, setCreating] = React.useState(false)
      const [opening, setOpening] = React.useState(false)
      const [openDir, setOpenDir] = React.useState('')
      const [openBusy, setOpenBusy] = React.useState(false)
      const [openError, setOpenError] = React.useState('')
      const [trashOpen, setTrashOpen] = React.useState(false)
      const [trashItems, setTrashItems] = React.useState([])
      const [trashLoading, setTrashLoading] = React.useState(false)
      const [trashBusy, setTrashBusy] = React.useState('')
      const [trashError, setTrashError] = React.useState('')
      const [shelfSelecting, setShelfSelecting] = React.useState(false)
      const [shelfSelected, setShelfSelected] = React.useState([])
      const [trashSelected, setTrashSelected] = React.useState([])
      const books = s.books ?? []
      // 同名书（尤其是「打开已有书」之后）在卡片上要能区分：只有撞名时才显示目录尾巴。
      const titleKey = book => (book.titlePending ? '（待起名）' : book.title || '未命名')
      const titleCount = new Map()
      for (const item of books) titleCount.set(titleKey(item), (titleCount.get(titleKey(item)) ?? 0) + 1)
      const menuBook = books.find(item => item.dir === s.menuFor) ?? null
      const renameBook = books.find(item => item.dir === s.renaming) ?? null
      const selectedSet = new Set(shelfSelected)
      const selectedBooks = books.filter(book => selectedSet.has(book.dir))
      const allSelected = books.length > 0 && selectedBooks.length === books.length
      const shelfBatchBusy = Boolean(s.pending?.['shelf-batch-archive']) || Boolean(s.pending?.['shelf-batch-delete'])
      const shelfBatchBlocked = selectedBooks.some(book => Boolean(book.runningJob))
      const loadTrash = async () => {
        setTrashLoading(true)
        setTrashError('')
        try {
          const data = await api('/book/trash')
          setTrashItems(Array.isArray(data?.items) ? data.items : [])
        } catch (error) {
          setTrashError(messageOf(error))
        } finally {
          setTrashLoading(false)
        }
      }
      const openTrash = () => {
        setTrashItems([])
        setTrashSelected([])
        setTrashError('')
        setTrashOpen(true)
        void loadTrash()
      }
      const restoreTrashBook = async item => {
        if (trashBusy) return
        setTrashBusy(`restore:${item.id}`)
        setTrashError('')
        try {
          await post('/book/trash/restore', { id: item.id })
          await loadTrash()
          await refreshBooks()
          set({ notice: `已恢复《${item.title || '未命名'}》到书架。`, error: null })
        } catch (error) {
          setTrashError(messageOf(error))
        } finally {
          setTrashBusy('')
        }
      }
      const purgeTrashBook = item => {
        if (trashBusy) return
        const onDisk = item.exists !== false
        ask({
          title: onDisk ? '彻底删除这本书？' : '清除这条回收站记录？',
          message: onDisk
            ? `《${item.title || '未命名'}》的整个目录会从回收站永久删除，书稿、设定、审校与账本都无法恢复。此操作不可撤销。`
            : `《${item.title || '未命名'}》的目录已经不在磁盘上，无法再恢复；这里只清除回收站里的记录。`,
          ok: onDisk ? '彻底删除' : '清除记录',
          danger: true,
          onOk: async () => {
            setTrashBusy(`purge:${item.id}`)
            setTrashError('')
            try {
              await post('/book/trash/purge', { id: item.id, confirmTitle: item.title || '' })
              await loadTrash()
              await refreshBooks()
              set({ notice: onDisk ? `已彻底删除《${item.title || '未命名'}》。` : `已清除回收站记录《${item.title || '未命名'}》。`, error: null })
            } catch (error) {
              setTrashError(messageOf(error))
            } finally {
              setTrashBusy('')
            }
          },
        })
      }
      const toggleShelfSelecting = () => {
        if (shelfSelecting) {
          setShelfSelecting(false)
          setShelfSelected([])
        } else {
          setShelfSelecting(true)
          setShelfSelected([])
          set({ menuFor: null })
        }
      }
      const toggleShelfBook = dir => setShelfSelected(prev => (prev.includes(dir) ? prev.filter(item => item !== dir) : [...prev, dir]))
      const toggleShelfSelectAll = () => setShelfSelected(allSelected ? [] : books.map(book => book.dir))
      const runBatchArchive = async archived => {
        const targets = books.filter(book => selectedSet.has(book.dir) && Boolean(book.archived) !== archived)
        if (targets.length === 0 || shelfBatchBusy || targets.some(book => book.runningJob)) return
        try {
          const result = await pendingPost('shelf-batch-archive', '/archive-batch', { books: targets.map(book => book.dir), archived })
          if (!result) return
          await refreshBooks()
          setShelfSelecting(false)
          setShelfSelected([])
          const changed = Number(result.count) || targets.length
          set({ notice: archived ? `已归档 ${changed} 本书，稿件没有删除。` : `已取消归档 ${changed} 本书。`, error: null })
        } catch (error) {
          set({ error: messageOf(error) })
        }
      }
      const runBatchDelete = async targets => {
        try {
          const result = await pendingPost('shelf-batch-delete', '/book/delete-batch', { books: targets.map(book => ({ book: book.dir, confirmTitle: book.title ?? '' })) })
          if (!result) return
          await refreshBooks()
          setShelfSelecting(false)
          setShelfSelected([])
          set({ notice: `已把 ${Number(result.count) || targets.length} 本书移入回收站。可在书架「回收站」恢复或彻底删除。`, error: null })
        } catch (error) {
          set({ error: messageOf(error) })
        }
      }
      const askBatchDelete = () => {
        const targets = selectedBooks
        if (targets.length === 0 || shelfBatchBusy || shelfBatchBlocked) return
        const names = targets.map(book => (book.titlePending ? '还没起名的新书' : book.title || '未命名'))
        const preview = `${names.slice(0, 6).map(name => `《${name}》`).join('、')}${names.length > 6 ? ` 等 ${names.length} 本` : ''}`
        ask({
          title: `删除选中的 ${targets.length} 本书？`,
          message: `${preview} 会从书架移除，整本目录（书稿、设定、审校、账本）会移到回收站；可在书架「回收站」恢复，或之后彻底删除。`,
          ok: '移入回收站',
          danger: true,
          onOk: () => void runBatchDelete(targets),
        })
      }
      const toggleTrashSelect = id => setTrashSelected(prev => (prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]))
      const toggleTrashSelectAll = () => {
        const all = trashItems.length > 0 && trashItems.every(item => trashSelected.includes(item.id))
        setTrashSelected(all ? [] : trashItems.map(item => item.id))
      }
      const restoreSelectedTrash = async () => {
        if (trashBusy) return
        const chosen = trashItems.filter(item => trashSelected.includes(item.id))
        if (chosen.length === 0 || chosen.some(item => item.exists === false)) return
        setTrashBusy('restore-selected')
        setTrashError('')
        try {
          const result = await post('/book/trash/restore-batch', { ids: chosen.map(item => item.id) })
          await loadTrash()
          await refreshBooks()
          setTrashSelected([])
          set({ notice: `已恢复 ${Number(result?.count) || chosen.length} 本书。`, error: null })
        } catch (error) {
          setTrashError(messageOf(error))
        } finally {
          setTrashBusy('')
        }
      }
      const runPurgeSelectedTrash = async targets => {
        if (trashBusy) return
        setTrashBusy('purge-selected')
        setTrashError('')
        try {
          const result = await post('/book/trash/purge-batch', { items: targets.map(item => ({ id: item.id, confirmTitle: item.title || '' })) })
          await loadTrash()
          await refreshBooks()
          setTrashSelected([])
          const removedFromDisk = targets.some(item => item.exists !== false)
          set({ notice: removedFromDisk ? `已彻底删除 ${Number(result?.count) || targets.length} 条回收站记录。` : `已清除 ${Number(result?.count) || targets.length} 条残留回收站记录。`, error: null })
        } catch (error) {
          setTrashError(messageOf(error))
        } finally {
          setTrashBusy('')
        }
      }
      const askPurgeSelectedTrash = () => {
        const targets = trashItems.filter(item => trashSelected.includes(item.id))
        if (targets.length === 0 || trashBusy) return
        const missing = targets.filter(item => item.exists === false).length
        const allMissing = missing === targets.length
        ask({
          title: allMissing ? `清除选中的 ${targets.length} 条记录？` : `彻底删除选中的 ${targets.length} 条记录？`,
          message: allMissing
            ? `所选 ${targets.length} 条记录对应的目录都已不在磁盘上，这里只清除回收站记录。`
            : `所选 ${targets.length - missing} 本书的整个目录会从回收站永久删除，书稿、设定、审校与账本都无法恢复。${missing > 0 ? `另有 ${missing} 条目录已不在磁盘上，只清除其记录。` : ''}此操作不可撤销。`,
          ok: allMissing ? '清除记录' : '彻底删除',
          danger: true,
          onOk: () => void runPurgeSelectedTrash(targets),
        })
      }
      const submitOpen = async () => {
        const dir = openDir.trim()
        if (openBusy) return
        if (!dir) {
          setOpenError('先填这本书所在文件夹的完整路径。')
          return
        }
        setOpenBusy(true)
        setOpenError('')
        try {
          await openBookPath(dir)
          setOpening(false)
          setOpenDir('')
        } catch (error) {
          setOpenError(messageOf(error))
        } finally {
          setOpenBusy(false)
        }
      }
      return h(
        'div',
        null,
        h(
          'div',
          { className: 'nf-shelf-head' },
          h('div', { className: 'nf-shelf-title' }, `书架 · ${books.length} 本`),
          h(
            'button',
            {
              type: 'button',
              className: 'nf-sec-link',
              'data-nf-action': 'toggle-archived',
              onClick: () => {
                const next = !s.showArchived
                if (shelfSelecting) setShelfSelected([])
                set({ showArchived: next })
                void refreshBooks(next)
              },
            },
            s.showArchived ? '隐藏已归档' : s.archivedCount > 0 ? `显示已归档（${s.archivedCount}）` : '显示已归档',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'nf-sec-link',
              'data-nf-action': 'open-trash',
              title: '回收站：可恢复或彻底删除的书',
              onClick: openTrash,
            },
            `回收站${Number(s.trashCount) > 0 ? `（${Number(s.trashCount)}）` : ''}`,
          ),
          books.length > 0 || shelfSelecting
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'nf-sec-link',
                  'data-nf-action': 'toggle-shelf-select',
                  'aria-pressed': shelfSelecting ? 'true' : 'false',
                  title: '勾选多本书，批量归档、取消归档或移入回收站',
                  onClick: toggleShelfSelecting,
                },
                shelfSelecting ? '退出批量' : '批量管理',
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'nf-btn',
              style: { flex: 'none', height: 32, fontSize: 12.5 },
              'data-nf-action': 'open-book',
              title: '打开工作区之外已有的一本书（墨阁磁盘格式，目录里有 book.toml）',
              onClick: () => {
                setOpening(!opening)
                setOpenError('')
                if (!opening) setCreating(false)
              },
            },
            opening ? '收起' : '打开已有书…',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'nf-btn primary',
              style: { flex: 'none', height: 32, fontSize: 12.5, marginLeft: 'auto' },
              'data-nf-action': 'create',
              onClick: () => setCreating(true),
            },
            '＋ 新建',
          ),
        ),
        shelfSelecting
          ? h(
              'div',
              { className: 'nf-batchbar shelf-batchbar', 'data-nf-action': 'shelf-batchbar' },
              h('span', { className: 'nf-batchbar-count', 'aria-live': 'polite' }, `已选 ${selectedBooks.length} / ${books.length} 本`),
              h(
                'button',
                {
                  type: 'button',
                  className: 'nf-ghost',
                  'data-nf-action': 'shelf-select-all',
                  disabled: allSelected || shelfBatchBusy || books.length === 0,
                  onClick: toggleShelfSelectAll,
                },
                '全选',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'nf-ghost',
                  'data-nf-action': 'shelf-select-none',
                  disabled: selectedBooks.length === 0 || shelfBatchBusy,
                  onClick: () => setShelfSelected([]),
                },
                '清空',
              ),
              h('span', { className: 'nf-batchbar-spacer' }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'nf-btn',
                  'data-nf-action': 'shelf-batch-unarchive',
                  disabled: shelfBatchBusy || shelfBatchBlocked || !selectedBooks.some(book => Boolean(book.archived)),
                  title: shelfBatchBlocked ? '所选中有正在运行的任务，先停下后再批量操作。' : '把选中的已归档书移回书架（稿件不变）。',
                  onClick: () => void runBatchArchive(false),
                },
                '取消归档',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'nf-btn',
                  'data-nf-action': 'shelf-batch-archive',
                  disabled: shelfBatchBusy || shelfBatchBlocked || !selectedBooks.some(book => !book.archived),
                  title: shelfBatchBlocked ? '所选中有正在运行的任务，先停下后再批量操作。' : '把选中的书移出默认书架，稿件不删除。',
                  onClick: () => void runBatchArchive(true),
                },
                '归档',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'nf-btn danger',
                  'data-nf-action': 'shelf-batch-delete',
                  disabled: shelfBatchBusy || shelfBatchBlocked || selectedBooks.length === 0,
                  title: shelfBatchBlocked ? '所选中有正在运行的任务，先停下后再批量删除。' : '把选中的书整本移入回收站，可恢复。',
                  onClick: askBatchDelete,
                },
                '移入回收站…',
              ),
            )
          : null,
        opening
          ? h(
              'div',
              { className: 'nf-panel', 'data-nf-action': 'open-book-panel', style: { maxWidth: 680, marginBottom: 18 } },
              h('h4', null, '打开已有的书'),
              h('div', { className: 'nf-hint' }, '填这本书所在文件夹的完整路径（里面有 book.toml）。用于工作区之外、墨阁磁盘格式的旧书；也可以把目录写进插件配置的 extraBooks。'),
              h(
                'div',
                { className: 'nf-inline' },
                h('input', {
                  className: 'nf-input',
                  value: openDir,
                  placeholder: '例如 D:\\我的小说\\长夜未至',
                  'aria-label': '书目录',
                  'data-nf-input': 'open-book-dir',
                  autoFocus: true,
                  onChange: event => setOpenDir(event.target.value),
                  onKeyDown: event => {
                    if (event.key === 'Enter') void submitOpen()
                  },
                }),
                h(
                  'button',
                  { type: 'button', className: 'nf-btn primary', 'data-nf-action': 'open-book-submit', disabled: openBusy || openDir.trim().length === 0, onClick: () => void submitOpen() },
                  openBusy ? '正在打开…' : '打开',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'nf-btn',
                    onClick: () => {
                      if (!openBusy) {
                        setOpening(false)
                        setOpenError('')
                      }
                    },
                  },
                  '取消',
                ),
              ),
              openError ? h('div', { className: 'nf-err', role: 'alert', 'data-nf-action': 'open-book-error' }, openError) : null,
            )
          : null,
        creating
          ? h(
              'div',
              { style: { marginBottom: 22 } },
              h(CreateForm, {
                onCancel: () => setCreating(false),
                onDone: dir => {
                  setCreating(false)
                  return navigate({ name: 'book', book: dir })
                },
              }),
            )
          : null,
        h(
          'div',
          { className: 'nf-shelf' },
          books.map(book =>
            h(ShelfCard, {
              key: book.dir,
              book,
              duplicateTitle: (titleCount.get(titleKey(book)) ?? 0) > 1,
              menuOpen: !shelfSelecting && s.menuFor === book.dir,
              selecting: shelfSelecting,
              selected: selectedSet.has(book.dir),
              onSelect: () => toggleShelfBook(book.dir),
              onOpen: () => void navigate({ name: 'book', book: book.dir }),
              onMenu: () => set({ menuFor: s.menuFor === book.dir ? null : book.dir }),
            }),
          ),
        ),
        books.length === 0 && !creating
          ? h(
              'div',
              { className: 'nf-empty' },
              s.loading ? '正在打开书架…' : '还没有书。有一句话的念头就能开始。',
              s.loading
                ? null
                : h(
                    'ul',
                    { className: 'nf-steps-preview' },
                    h('li', null, h('b', null, '① 立项'), '墨阁问你几个问题，给你三个方向；选定后它总结出一个故事核。'),
                    h('li', null, h('b', null, '② 蓝图'), '总纲、章位表、世界设定与地图一次搭好，每一样都可以改。'),
                    h('li', null, h('b', null, '③ 连载'), '一批批写、审、返修、定稿；每章你能先读，也能自己动手改。'),
                  ),
              s.loading
                ? null
                : h('div', { style: { marginTop: 14 } }, h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 148 }, 'data-nf-action': 'create-first', onClick: () => setCreating(true) }, '写下第一个点子')),
            )
          : null,

        // 卡片菜单做成卡片内的浮层：不盖顶栏，出口始终可见
        renameBook ? h(RenameDialog, { book: renameBook }) : null,
        trashOpen
          ? h(BookTrashDialog, {
              items: trashItems,
              loading: trashLoading,
              error: trashError,
              busy: trashBusy,
              onClose: () => !trashBusy && setTrashOpen(false),
              onRestore: item => void restoreTrashBook(item),
              onPurge: purgeTrashBook,
              selectedIds: trashSelected,
              onToggle: toggleTrashSelect,
              onToggleAll: toggleTrashSelectAll,
              onRestoreSelected: () => void restoreSelectedTrash(),
              onPurgeSelected: askPurgeSelectedTrash,
            })
          : null,

        s.error ? h('div', { className: 'nf-err' }, s.error) : null,
      )
    }

    /** 试跑结果卡：只比较，不落正文。 */
    function TryCard({ label, item }) {
      if (!item) return null
      const usage = item.usage ?? {}
      const tokens = Number(usage.outputTokens ?? usage.completionTokens ?? usage.output_tokens ?? 0) || 0
      return h(
        'div',
        { className: 'nf-trycard' },
        h(
          'div',
          { className: 'nf-trycard-head' },
          h('b', null, `${label} · ${item.model}`),
          h('span', null, `${item.ms}ms${tokens > 0 ? ` · ${tokens} tok` : ''}`),
        ),
        item.fallbackFrom
          ? h('div', { className: 'nf-hint', style: { color: 'var(--dsw-alias-state-warn-primary,#b26a00)' } }, `指定模型不可用，已回退默认（原：${item.fallbackFrom}）`)
          : null,
        item.ok
          ? h('div', { className: 'nf-trytext' }, item.text)
          : h('div', { className: 'nf-err', style: { margin: 0 } }, item.error),
      )
    }

    /** 重命名：只改书名，不改目录名（改目录会让已经写下的路径引用失效）。 */
    function RenameDialog({ book }) {
      const [value, setValue] = React.useState(book.title ?? '')
      const [busy, setBusy] = React.useState(false)
      const save = async () => {
        const title = value.trim()
        if (!busy && title.length > 0) {
          setBusy(true)
          try {
            await post('/book', { book: book.dir, title })
            set({ renaming: null })
            await refreshBooks()
          } catch (error) {
            set({ error: messageOf(error) })
          } finally {
            setBusy(false)
          }
        }
      }
      return h(
        'div',
        { className: 'nf-dialog-mask', onClick: () => !busy && set({ renaming: null }) },
        h(
          'div',
          { className: 'nf-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'nf-rename-title', onClick: event => event.stopPropagation() },
          h('h3', { id: 'nf-rename-title' }, '重命名'),
          h('input', {
            id: 'nf-rename-input',
            name: 'title',
            autoFocus: true,
            value,
            placeholder: '书名',
            'aria-labelledby': 'nf-rename-title',
            'data-nf-input': 'rename',
            onChange: event => setValue(event.target.value),
            onKeyDown: event => {
              if (event.key === 'Enter') void save()
            },
          }),
          h(
            'div',
            { className: 'nf-dialog-actions' },
            h('button', { type: 'button', className: 'nf-btn', disabled: busy, onClick: () => set({ renaming: null }) }, '取消'),
            h(
              'button',
              { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 96 }, disabled: busy || value.trim().length === 0, onClick: () => void save() },
              busy ? '保存中…' : '保存',
            ),
          ),
        ),
      )
    }

    /** 回收站时间：固定 YYYY-MM-DD HH:mm，避免不同 locale 下提示/测试漂移。 */
    function formatTrashTime(ms) {
      const date = new Date(Number(ms) || 0)
      if (Number.isNaN(date.getTime())) return '未知时间'
      const pad = value => String(value).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /** 书架回收站：整本书移走后可恢复 / 彻底删除；所有操作都先经过后端校验。 */
    function BookTrashDialog({
      items = [],
      loading,
      error,
      busy,
      onClose,
      onRestore,
      onPurge,
      selectedIds = [],
      onToggle,
      onToggleAll,
      onRestoreSelected,
      onPurgeSelected,
    }) {
      const chosen = new Set(selectedIds ?? [])
      const selectedItems = items.filter(item => chosen.has(item.id))
      const allChosen = items.length > 0 && selectedItems.length === items.length
      const restoreBlocked = selectedItems.length === 0 || selectedItems.some(item => item.exists === false)
      const purgeBlocked = selectedItems.length === 0
      return h(
        'div',
        { className: 'nf-dialog-mask', 'data-nf-action': 'book-trash-dialog', onClick: () => !busy && onClose() },
        h(
          'div',
          {
            className: 'nf-dialog nf-trash-dialog',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-labelledby': 'nf-trash-title',
            onClick: event => event.stopPropagation(),
          },
          h(
            'div',
            { className: 'nf-trash-head' },
            h('h3', { id: 'nf-trash-title' }, '书架回收站'),
            h('button', { type: 'button', className: 'nf-sec-link', disabled: Boolean(busy), onClick: onClose }, '关闭'),
          ),
          h('div', { className: 'nf-hint', style: { margin: '0 0 10px' } }, '移入回收站的书不在书架上显示，整本目录仍在本地；可以恢复到原路径，或彻底删除。可勾选多本一起处理。'),
          loading
            ? h('div', { className: 'nf-trash-empty' }, '正在读取回收站…')
            : error && items.length === 0
              ? h('div', { className: 'nf-err', role: 'alert' }, error)
              : items.length === 0
                ? h('div', { className: 'nf-trash-empty' }, '回收站是空的。删除的书会先放在这里，可恢复或彻底删除。')
                : h(
                    React.Fragment,
                    null,
                    h(
                      'div',
                      { className: 'nf-trash-toolbar' },
                      h(
                        'label',
                        { className: 'nf-trash-all' },
                        h('input', {
                          type: 'checkbox',
                          checked: allChosen,
                          disabled: Boolean(busy),
                          'data-nf-action': 'trash-select-all',
                          'aria-label': '全选回收站条目',
                          onChange: () => onToggleAll?.(),
                        }),
                        '全选',
                      ),
                      h('span', { className: 'nf-trash-count', 'aria-live': 'polite' }, selectedItems.length > 0 ? `已选 ${selectedItems.length} 本` : `共 ${items.length} 本`),
                      h('span', { className: 'nf-trash-toolbar-spacer' }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'nf-btn',
                          'data-nf-action': 'trash-restore-selected',
                          disabled: Boolean(busy) || restoreBlocked,
                          title: selectedItems.some(item => item.exists === false) ? '所选中有目录已丢失的书，不能恢复，只能清除记录。' : undefined,
                          onClick: () => onRestoreSelected?.(),
                        },
                        busy === 'restore-selected' ? '恢复中…' : '恢复所选',
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'nf-btn danger',
                          'data-nf-action': 'trash-purge-selected',
                          disabled: Boolean(busy) || purgeBlocked,
                          onClick: () => onPurgeSelected?.(),
                        },
                        busy === 'purge-selected'
                          ? '删除中…'
                          : selectedItems.length > 0 && selectedItems.every(item => item.exists === false)
                            ? '清除所选记录'
                            : '彻底删除所选',
                      ),
                    ),
                    h(
                      'div',
                      { className: 'nf-trash-list' },
                      items.map(item =>
                        h(
                          'div',
                          { key: item.id, className: 'nf-trash-item', 'data-nf-trash': item.id },
                          h('input', {
                            type: 'checkbox',
                            className: 'nf-trash-check',
                            checked: chosen.has(item.id),
                            disabled: Boolean(busy),
                            'data-nf-trash-select': item.id,
                            'aria-label': `选择《${item.title || '未命名'}》`,
                            onChange: () => onToggle?.(item.id),
                          }),
                          h(
                            'div',
                            { className: 'nf-trash-info' },
                            h('b', null, item.title || '未命名'),
                            h('div', { className: 'nf-trash-path', title: item.originalDir }, item.originalDir),
                            h('div', { className: 'nf-trash-meta' }, `删除于 ${formatTrashTime(item.deletedAt)}${item.exists ? '' : ' · 目录已不在磁盘'}`),
                          ),
                          h(
                            'div',
                            { className: 'nf-trash-actions' },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'nf-btn primary',
                                style: { flex: 'none', height: 30, padding: '0 12px', fontSize: 11.5 },
                                'data-nf-action': `trash-restore:${item.id}`,
                                disabled: Boolean(busy) || !item.exists,
                                onClick: () => onRestore?.(item),
                              },
                              busy === `restore:${item.id}` ? '恢复中…' : '恢复',
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'nf-btn',
                                style: { flex: 'none', height: 30, padding: '0 10px', fontSize: 11.5, color: 'var(--dsw-alias-state-danger-primary,#b3261e)' },
                                'data-nf-action': `trash-purge:${item.id}`,
                                disabled: Boolean(busy),
                                onClick: () => onPurge?.(item),
                              },
                              busy === `purge:${item.id}` ? '删除中…' : item.exists === false ? '清除记录' : '彻底删除',
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
          error && items.length > 0 ? h('div', { className: 'nf-err', role: 'alert', style: { marginTop: 8, marginBottom: 0 } }, error) : null,
        ),
      )
    }

    function ShelfCard({ book, duplicateTitle = false, menuOpen, onOpen, onMenu, selecting = false, selected = false, onSelect }) {
      const total = book.totalChapters ?? book.chapters ?? 0
      const pct = total > 0 ? Math.min(100, Math.round((book.finalized / total) * 100)) : book.targetWords > 0 ? Math.min(100, Math.round((book.words / book.targetWords) * 100)) : 0
      const spine = book.titlePending ? '新' : String(book.title || '书').slice(0, 1)
      const displayTitle = book.titlePending ? '还没起名的新书' : book.title || '未命名'
      const early = book.stage === 'seed' || book.stage === 'idea' || book.stage === 'blueprint'
      const known = value => (value && value !== '待定' ? value : '')
      const showMenu = Boolean(menuOpen) && !selecting
      return h(
        'article',
        {
          className: `nf-card${showMenu ? ' menu-open' : ''}${selecting ? ' selecting' : ''}${selected ? ' selected' : ''}`,
          'data-nf-book': book.dir,
        },
        h(
          'button',
          {
            type: 'button',
            className: 'nf-card-main',
            'aria-label': selecting ? `${selected ? '取消选择' : '选择'}《${displayTitle}》` : `打开《${displayTitle}》`,
            'aria-pressed': selecting ? (selected ? 'true' : 'false') : undefined,
            title: selecting ? `${selected ? '取消选择' : '选择'}《${displayTitle}》` : `打开《${displayTitle}》`,
            onClick: selecting ? onSelect : onOpen,
          },
          h('span', { className: 'nf-spine', 'aria-hidden': true }, spine),
          h(
            'span',
            { className: 'nf-card-body' },
            h(
              'span',
              { className: 'nf-card-title' },
              h('span', { className: 'nf-card-name' }, displayTitle),
              book.stageLabel && book.stage !== 'serial' ? h('span', { className: 'nf-card-stage' }, book.stageLabel) : null,
              book.archived ? h('span', { className: 'nf-card-flag' }, '已归档') : null,
            ),
            // 还没写起来的书：显示点子或一句话故事，比「待定 · 待定」有用
            early
              ? h('span', { className: 'nf-card-next' }, book.logline || book.seed || '还没有点子')
              : h('span', { className: 'nf-card-meta' }, `${known(book.genre) || '未设题材'} · ${known(book.style) || '未设文风'}`),
            duplicateTitle
              ? h(
                  'span',
                  { className: 'nf-card-path', title: book.dir ?? '' },
                  `同名的另一本 · ${String(book.dir ?? '').split(/[\\/]/u).filter(Boolean).slice(-2).join('/') || book.dir || '目录未知'}`,
                )
              : null,
            h('span', { className: 'nf-card-bar' }, h('span', { style: { width: `${pct}%` } })),
            h(
              'span',
              { className: 'nf-card-foot' },
              h(
                'span',
                { title: book.runningJob?.text || book.runningJob?.label || '' },
                book.running
                  ? `正在写${book.runningJob?.label ? ` · ${book.runningJob.label}` : '…'}`
                  : book.pending > 0
                    ? `${book.pending} 项等你确认`
                    : early
                      ? (book.nextLabel ?? '')
                      : `${book.words} / ${book.targetWords} 字`,
              ),
              h('span', null, `定稿 ${book.finalized}/${book.totalChapters ?? book.chapters} 章`),
            ),
          ),
        ),
        selecting
          ? h('input', {
              type: 'checkbox',
              className: 'nf-card-check',
              checked: selected,
              'data-nf-select': book.dir,
              'aria-label': `选择《${displayTitle}》`,
              onChange: () => onSelect?.(),
            })
          : h(
              'button',
              {
                type: 'button',
                className: 'nf-card-more',
                title: '更多',
                'aria-label': `更多：${book.titlePending ? '还没起名的新书' : book.title || '未命名'}`,
                'aria-haspopup': 'menu',
                'aria-expanded': showMenu ? 'true' : 'false',
                'data-nf-more': book.dir,
                onClick: event => {
                  event.stopPropagation()
                  onMenu()
                },
              },
              '⋯',
            ),
        showMenu ? h(BookMenu, { book, onClose: onMenu }) : null,
      )
    }

    function BookMenu({ book, onClose }) {
      const s = useStore()
      const displayTitle = book.titlePending ? '还没起名的新书' : book.title || '未命名'
      const deleteKey = `trash:${book.dir}`
      const item = (label, action, name, pending = false, danger = false) =>
        h(
          'button',
          {
            type: 'button',
            role: 'menuitem',
            className: `nf-menu-item${danger ? ' danger' : ''}`,
            'data-nf-action': name,
            disabled: pending,
            title: name === 'trash-book' && book.runningJob ? '先停下正在运行的任务，再把书移入回收站。' : undefined,
            onClick: event => {
              event.stopPropagation()
              if (pending) return
              if (name === 'archive') {
                ask({
                  title: book.archived ? '取消归档' : '归档这本书',
                  message: book.archived ? '这本书会重新出现在书架上，稿件不会变化。' : '这本书会移出默认书架，稿件不会删除。之后可在「显示已归档」里找回。',
                  ok: book.archived ? '取消归档' : '归档',
                  onOk: action,
                })
                onClose()
                return
              }
              if (name === 'trash-book') {
                ask({
                  title: '删除这本书？',
                  message: `《${displayTitle}》会从书架移除，整本目录（书稿、设定、审校、账本）会移到回收站；可在书架「回收站」恢复，或之后彻底删除。`,
                  ok: '移入回收站',
                  danger: true,
                  onOk: () => void removeToTrash(),
                })
                onClose()
                return
              }
              onClose()
              action()
            },
          },
          label,
        )
      const archive = async () => {
        try {
          await pendingPost(`archive:${book.dir}`, '/archive', { book: book.dir, archived: !book.archived })
          await refreshBooks()
          set({ notice: book.archived ? '已取消归档。' : '已归档，稿件没有删除。' })
        } catch (error) {
          set({ error: messageOf(error) })
        }
      }
      const removeToTrash = async () => {
        try {
          await pendingPost(deleteKey, '/book/delete', { book: book.dir, confirmTitle: book.title })
          await refreshBooks()
          set({ notice: `《${displayTitle}》已移入回收站。可在书架「回收站」恢复或彻底删除。`, error: null })
        } catch (error) {
          set({ error: messageOf(error) })
        }
      }
      return h(
        'div',
        { className: 'nf-menu', role: 'menu', onClick: event => event.stopPropagation() },
        item('打开目录', () => void pendingPost(`reveal:${book.dir}`, '/reveal', { book: book.dir }).catch(error => set({ error: messageOf(error) })), 'reveal', Boolean(s.pending?.[`reveal:${book.dir}`])),
        item('重命名', () => set({ renaming: book.dir }), 'rename'),
        book.runningJob
          ? item('停下这本书的后台任务', async () => {
              try {
                await post('/cancel', { id: book.runningJob.id })
                set({ notice: '已请求停下；已经写好的部分都留着，下次从这里接着来。' })
                await refreshBooks()
              } catch (error) {
                set({ error: messageOf(error) })
              }
            }, 'cancel-job')
          : null,
        item(book.archived ? '取消归档' : '归档（不删稿）', archive, 'archive', Boolean(s.pending?.[`archive:${book.dir}`])),
        item(book.runningJob ? '删除（请先停下正在运行的任务）' : '删除（移入回收站）…', () => {}, 'trash-book', Boolean(s.pending?.[deleteKey]) || Boolean(book.runningJob), true),
        item('取消', () => {}, 'menu-cancel'),
      )
    }

    /** 导出成什么。三种成品对应三种去处：留档 / 发人 / 进阅读器。 */
    const EXPORT_FORMATS = [
      { id: 'md', label: 'Markdown 文档', hint: '给自己留档，也能进 git' },
      { id: 'txt', label: '纯文本', hint: '发给别人，任何编辑器都能打开' },
      { id: 'epub', label: '电子书（epub）', hint: '排进阅读器书架：Apple Books、微信读书' },
    ]

    const SIZE_CHOICES = [
      ['short', '短篇', '约 3 万字 · 12 章', '几天就能看到结局，适合第一次试。'],
      ['medium', '中篇', '约 15 万字 · 60 章', '一个完整的故事，有起伏有收束。'],
      ['long', '长篇', '约 60 万字 · 240 章', '连载体量，世界和人物都要铺开。'],
      ['custom', '自定义', '章数 / 字数 / 阈值自己填', '在下面把篇幅与字数门改成你要的数。'],
    ]

    /** 新书的默认调用上限：按篇幅给一个保守的起点，建书时就能看见、也能改。0 才是不设上限。 */
    const SIZE_CALL_BUDGET = { short: 120, medium: 400, long: 1200 }
    /** 篇幅预设的规模默认值与字数门推荐值；服务端用同一套校验，这里只负责建书表单的初始/联动值。 */
    const SIZE_SCALE_DEFAULTS = {
      short: { chapters: 12, chapterWords: 2500, targetWords: 30000 },
      medium: { chapters: 60, chapterWords: 2500, targetWords: 150000 },
      long: { chapters: 240, chapterWords: 2500, targetWords: 600000 },
    }
    const LENGTH_PRESET_UI = {
      standard: { label: '标准（推荐）', minRatio: 0.85, aimRatio: 1.15, hardRatio: 1.35 },
      relaxed: { label: '宽松', minRatio: 0.75, aimRatio: 1.2, hardRatio: 1.5 },
      strict: { label: '严格', minRatio: 0.9, aimRatio: 1.1, hardRatio: 1.2 },
    }
    function defaultCreateForm(size = 'medium') {
      const scale = SIZE_SCALE_DEFAULTS[size] ?? SIZE_SCALE_DEFAULTS.medium
      const gate = LENGTH_PRESET_UI.standard
      return {
        seed: '',
        size: SIZE_SCALE_DEFAULTS[size] ? size : 'medium',
        mode: 'review',
        title: '',
        genre: '',
        style: '',
        maxCalls: String(SIZE_CALL_BUDGET[size] ?? SIZE_CALL_BUDGET.medium),
        targetChapters: String(scale.chapters),
        chapterWords: String(scale.chapterWords),
        targetWords: String(scale.targetWords),
        lengthPreset: 'standard',
        minWordsRatio: String(gate.minRatio),
        aimMaxRatio: String(gate.aimRatio),
        maxWordsRatio: String(gate.hardRatio),
      }
    }

    const MODE_CHOICES = [
      ['review', '我来把关', '每到一个关口停下来等你点头：方向、蓝图、设定、章纲、每章定稿。'],
      ['auto', '全交给墨阁', '点创建后立刻从立项一路写到完本；会用掉模型调用，到调用上限会停。替你做的决定都记下来，随时可以停。'],
      ['cowrite', '我自己写正文', '墨阁排章纲、审校、核对设定；正文由你执笔。'],
    ]

    /** 新建按钮文案：选「全交给墨阁」时点击即开写，必须在按钮上说出来。 */
    function createButtonText(mode, busy = false) {
      if (busy) return mode === 'auto' ? '正在交给墨阁…' : '正在建…'
      return mode === 'auto' ? '创建并交给墨阁开写' : '创建并进入立项'
    }

    /** 新建：只要一句话。书名、题材、文风都可以空着，立项时再定。 */
    function CreateForm({ onCancel, onDone }) {
      const [form, setForm] = React.useState(() => defaultCreateForm('medium'))
      const [more, setMore] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [dirty, setDirty] = React.useState(false)
      const draft = useObjectDraft(createDraftKey, form)
      const ready = form.seed.trim().length > 0 || form.title.trim().length > 0
      const change = patch => {
        setForm(current => ({ ...current, ...patch }))
        setDirty(true)
        if (!store.dirty) set({ dirty: true })
      }
      const submit = async () => {
        if (busy || !ready) return
        const nextChapters = Math.round(Number(form.targetChapters))
        const nextChapterWords = Math.round(Number(form.chapterWords))
        const nextTargetWords = Math.round(Number(form.targetWords))
        if (!Number.isFinite(nextChapters) || nextChapters < 1 || nextChapters > 2000) {
          set({ error: '目标章数要在 1–2000 之间。' })
          return
        }
        if (!Number.isFinite(nextChapterWords) || nextChapterWords < 1 || nextChapterWords > 50000) {
          set({ error: '每章字数要在 1–50000 之间。' })
          return
        }
        if (!Number.isFinite(nextTargetWords) || nextTargetWords < 1) {
          set({ error: '目标总字数要大于 0。' })
          return
        }
        const nextMin = Number(form.minWordsRatio)
        const nextAim = Number(form.aimMaxRatio)
        const nextHard = Number(form.maxWordsRatio)
        if (!Number.isFinite(nextMin) || nextMin < 0 || nextMin >= 1) {
          set({ error: '字数下限门要在 0–0.99 之间（0 = 关闭）。' })
          return
        }
        if (!Number.isFinite(nextAim) || nextAim < 1 || nextAim > 1.5) {
          set({ error: '理想上限比例要在 1.00–1.50 之间。' })
          return
        }
        if (!Number.isFinite(nextHard) || nextHard < 0 || nextHard > 2 || (nextHard > 0 && nextHard <= nextAim)) {
          set({ error: nextHard > 2 || nextHard < 0 ? '硬上限比例要在 0（关闭）或 1.00–2.00 之间。' : '硬上限比例必须大于理想上限（或设为 0 关闭硬上限）。' })
          return
        }
        set({ error: null })
        setBusy(true)
        try {
          const result = await post('/create', {
            seed: form.seed.trim(),
            size: form.size,
            mode: form.mode,
            title: form.title.trim(),
            genre: form.genre.trim(),
            style: form.style.trim(),
            maxCalls: Math.max(0, Math.round(Number(form.maxCalls) || 0)),
            targetChapters: nextChapters,
            chapterWords: nextChapterWords,
            targetWords: nextTargetWords,
            lengthPreset: form.lengthPreset || 'custom',
            minWordsRatio: nextMin,
            aimMaxRatio: nextAim,
            maxWordsRatio: nextHard,
          })
          // 「全交给墨阁」的按钮已明说会开写：创建成功后直接领 autopilot { all: true }，由书页运行条接上，
          // 不再让作者建完后再找两次入口。失败时书已经建好，进入书页并明确告诉他如何手动开。
          let startError = ''
          if (form.mode === 'auto') {
            try {
              await post('/action', { action: 'autopilot', book: result.book.dir, all: true })
            } catch (error) {
              startError = messageOf(error)
            }
          }
          draft.clear()
          setDirty(false)
          set({ dirty: false })
          await Promise.resolve(onDone(result.book.dir))
          if (startError) {
            set({ error: `已经建好书，但自动开写没有启动：${startError}。到书页手动点「让墨阁替我立项」再开。` })
            setBusy(false)
          }
        } catch (error) {
          setBusy(false)
          set({ error: messageOf(error) })
        }
      }
      const choice = (key, value, title, detail, extra) =>
        h(
          'button',
          {
            key: value,
            type: 'button',
            className: `nf-choice${form[key] === value ? ' on' : ''}`,
            'aria-pressed': form[key] === value,
            'data-nf-choice': `${key}:${value}`,
            onClick: () => {
              if (key === 'size') {
                const next = { size: value }
                if (String(form.maxCalls) === String(SIZE_CALL_BUDGET[form.size] ?? '') && SIZE_CALL_BUDGET[value]) next.maxCalls = String(SIZE_CALL_BUDGET[value])
                const scale = SIZE_SCALE_DEFAULTS[value]
                if (scale) {
                  next.targetChapters = String(scale.chapters)
                  next.chapterWords = String(scale.chapterWords)
                  next.targetWords = String(scale.targetWords)
                }
                change(next)
              } else change({ [key]: value })
            },
          },
          h('span', { className: 'nf-choice-title' }, title),
          extra ? h('span', { className: 'nf-choice-extra' }, extra) : null,
          h('span', { className: 'nf-choice-detail' }, detail),
        )
      const field = (key, label, placeholder) =>
        h(
          'div',
          { className: 'nf-field' },
          h('label', { htmlFor: `nf-create-${key}` }, label),
          h('input', { id: `nf-create-${key}`, name: key, value: form[key], placeholder, onChange: event => change({ [key]: event.target.value }) }),
        )
      const createNum = (key, label, opts = {}) =>
        h(
          'div',
          { className: 'nf-field' },
          h('label', { htmlFor: `nf-create-${key}` }, label),
          h('input', {
            id: `nf-create-${key}`,
            name: key,
            type: 'number',
            inputMode: 'decimal',
            min: opts.min ?? 0,
            max: opts.max,
            step: opts.step ?? 1,
            value: form[key],
            'aria-label': label,
            'data-nf-input': `create-${key}`,
            onChange: event =>
              change({
                [key]: event.target.value,
                ...(['minWordsRatio', 'aimMaxRatio', 'maxWordsRatio'].includes(key) ? { lengthPreset: 'custom' } : { size: 'custom' }),
              }),
          }),
        )
      const applyGatePreset = id => {
        const preset = LENGTH_PRESET_UI[id]
        if (!preset) return
        change({ lengthPreset: id, minWordsRatio: String(preset.minRatio), aimMaxRatio: String(preset.aimRatio), maxWordsRatio: String(preset.hardRatio) })
      }
      const scaleProduct = Math.round(Number(form.targetChapters) || 0) * Math.round(Number(form.chapterWords) || 0)
      const scaleMismatch = scaleProduct > 0 && Number(form.targetWords) > 0 && scaleProduct !== Math.round(Number(form.targetWords))
      return h(
        'div',
        { className: 'nf-create' },
        draft.draft ? h(DraftBanner, {
          draft: draft.draft,
          onRestore: () => {
            const saved = draft.draft.value ?? {}
            // 旧草稿里可能还没有 maxCalls：补上这个篇幅的默认值，别让它变成「悄悄不限」。
            // 0.74 旧草稿还没有自定义尺度：缺的字段按当时选中的篇幅预设补齐，不把旧草稿变成别的档位。
            change({ ...defaultCreateForm(saved.size ?? 'medium'), ...saved })
            setMore(Boolean(saved.title || saved.genre || saved.style))
            draft.discard()
          },
          onDiscard: draft.discard,
        }) : null,
        h('h3', null, '你想写什么？'),
        h('textarea', {
          className: 'nf-textarea nf-seed',
          rows: 4,
          autoFocus: true,
          value: form.seed,
          placeholder: '一句话就够。例如：一个修表匠收到一块不该存在的手表。\n想到多少写多少，人物、场景、一句台词都行。',
          'aria-label': '你的点子',
          'data-nf-input': 'seed',
          onChange: event => change({ seed: event.target.value }),
        }),
        h('div', { className: 'nf-create-label' }, '打算写多长'),
        h('div', { className: 'nf-choices' }, SIZE_CHOICES.map(([value, title, extra, detail]) => choice('size', value, title, detail, extra))),
        h('div', { className: 'nf-create-label' }, '怎么写'),
        h('div', { className: 'nf-choices' }, MODE_CHOICES.map(([value, title, detail]) => choice('mode', value, title, detail))),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, flexWrap: 'wrap' } },
          h('label', { htmlFor: 'nf-create-maxCalls', style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '调用上限（全书）'),
          h('input', {
            id: 'nf-create-maxCalls',
            name: 'maxCalls',
            className: 'nf-input',
            style: { width: 92, flex: 'none' },
            inputMode: 'numeric',
            value: form.maxCalls,
            'aria-label': '调用上限（全书）',
            'data-nf-input': 'create-max-calls',
            onChange: event => change({ maxCalls: event.target.value.replace(/[^\d]/gu, '').slice(0, 6) }),
          }),
          h('span', { className: 'nf-hint', style: { margin: 0 } }, '次；含自动和手动调用，填 0 = 不设上限。到上限会停下来等你决定。'),
        ),
        h('div', { className: 'nf-create-label' }, '篇幅与字数门（推荐或自定义）'),
        h(
          'div',
          { className: 'nf-formgrid', 'data-nf-create': 'scale', style: { marginBottom: 6 } },
          createNum('targetChapters', '全书章数', { min: 1, max: 2000, step: 1 }),
          createNum('chapterWords', '每章字数', { min: 1, max: 50000, step: 1 }),
          createNum('targetWords', '目标总字数', { min: 1, step: 1 }),
        ),
        scaleMismatch
          ? h(
              'div',
              { className: 'nf-hint', style: { margin: '0 0 6px', color: 'var(--dsw-alias-state-warn-primary,#b47a2b)' }, role: 'status', 'data-nf-create': 'scale-mismatch' },
              `章数 × 每章字数 = ${scaleProduct} 字，与目标总字数 ${form.targetWords} 字不一致；三值会分别保存。`,
              h('button', { type: 'button', className: 'nf-sec-link', style: { marginLeft: 6 }, 'data-nf-action': 'create-align-total', onClick: () => change({ targetWords: String(scaleProduct) }) }, '对齐总字数'),
            )
          : null,
        h('div', { className: 'nf-hint', style: { margin: '0 0 4px' } }, '字数门比例（按 下限 / 理想上限 / 硬上限 排列，均相对每章目标）：低于下限拦短稿、超过硬上限拦定稿；下限填 0 = 关闭下限门、硬上限填 0 = 只提醒。'),
        h(
          'div',
          { className: 'nf-create-gatepresets', style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }, 'data-nf-create': 'gate-presets' },
          Object.entries(LENGTH_PRESET_UI).map(([id, preset]) =>
            h(
              'button',
              {
                key: id,
                type: 'button',
                className: `nf-btn${form.lengthPreset === id ? ' primary' : ''}`,
                style: { flex: 'none', height: 28, padding: '0 10px', fontSize: 11.5 },
                'aria-pressed': form.lengthPreset === id,
                'data-nf-action': `create-gate-preset-${id}`,
                onClick: () => applyGatePreset(id),
              },
              `${preset.label} ${Math.round(preset.minRatio * 100)}/${Math.round(preset.aimRatio * 100)}/${Math.round(preset.hardRatio * 100)}%`,
            ),
          ),
          form.lengthPreset === 'custom' ? h('span', { className: 'nf-hint', style: { margin: 0, alignSelf: 'center' } }, '当前为自定义比例') : null,
        ),
        h(
          'div',
          { className: 'nf-formgrid', 'data-nf-create': 'gates', style: { marginBottom: 6 } },
          createNum('minWordsRatio', '下限门', { min: 0, max: 0.99, step: 0.01 }),
          createNum('aimMaxRatio', '理想上限', { min: 1, max: 1.5, step: 0.01 }),
          createNum('maxWordsRatio', '硬上限', { min: 0, max: 2, step: 0.01 }),
        ),
        h('div', { className: 'nf-hint', style: { margin: '2px 0 0' } }, '新书默认每章至少写到本章目标的 85%（初稿过短会先补一次，仍短再返修）；上限与硬门可按推荐或自定义改，篇幅、写法以后都能在设置里改。'),
        more
          ? h(
              'div',
              { className: 'nf-create-more' },
              field('title', '书名', '没想好就空着，立项后从候选里挑'),
              field('genre', '题材', '例如：都市悬疑'),
              field('style', '文风', '例如：冷峻克制，短句'),
            )
          : h('button', { type: 'button', className: 'nf-sec-link', 'data-nf-action': 'create-more', onClick: () => setMore(true) }, '我已经想好书名和题材了'),
        more ? h('button', { type: 'button', className: 'nf-sec-link nf-create-more', onClick: () => setMore(false) }, '收起') : null,
        h(
          'div',
          { className: 'nf-create-actions' },
          h('button', { type: 'button', className: 'nf-btn', onClick: () => guarded(() => { draft.discard(); set({ dirty: false }); onCancel() }) }, '取消'),
          h(
            'button',
            { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 132 }, 'data-nf-action': 'create-submit', disabled: busy || !ready, onClick: () => void submit() },
            createButtonText(form.mode, busy),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------ 立项向导 */

    /**
     * 立项三步：点子 → 几个问题 → 选个方向。做完就有了故事核。
     * 每一步做完都落盘，所以可以中途离开；已完成的步骤收成一行，随时能点开改。
     */
    function IdeaWizard({ s }) {
      const data = s.ideation
      const state = s.state
      const running = s.job?.status === 'running' || s.actionPending === true
      if (!data) {
        return h('div', { className: 'nf-panel' }, h('h4', null, '立项'), h('div', { className: 'nf-hint', style: { margin: 0 } }, '正在读取立项进度…'))
      }
      const auto = (state.approval?.idea ?? 'auto') === 'auto'
      return h(
        'div',
        { className: 'nf-wizard' },
        h(WizardSeed, { key: `seed:${data.seed}`, data, book: state.dir, running }),
        data.seed
          ? h(WizardQuestions, { key: `q:${data.interview?.createdAt ?? 0}:${data.interview?.answeredAt ?? 0}`, data, book: state.dir, running, auto })
          : null,
        data.seed && data.pitches ? h(WizardDirections, { key: `p:${data.pitches.createdAt ?? 0}`, data, running }) : null,
      )
    }

    function WizardStep({ index, title, done, summary, onEdit, children }) {
      return h(
        'section',
        { className: `nf-wstep${done ? ' done' : ''}` },
        h(
          'div',
          { className: 'nf-wstep-head' },
          h('span', { className: 'nf-wstep-no', 'aria-hidden': true }, done ? '✓' : String(index)),
          h('span', { className: 'nf-wstep-title' }, title),
          done && onEdit ? h('button', { type: 'button', className: 'nf-sec-link', onClick: onEdit }, '改') : null,
        ),
        done && summary ? h('div', { className: 'nf-wstep-sum' }, summary) : null,
        done ? null : h('div', { className: 'nf-wstep-body' }, children),
      )
    }

    function WizardSeed({ data, book, running }) {
      const [editing, setEditing] = React.useState(!data.seed)
      const [text, setText] = React.useState(data.seed ?? '')
      const [busy, setBusy] = React.useState(false)
      const saveSeed = async () => {
        const value = text.trim()
        if (busy || running || value.length === 0) return
        setBusy(true)
        const result = await save('/seed', { book, seed: value })
        if (result) {
          setEditing(false)
          await refreshState().catch(() => {})
        }
        setBusy(false)
      }
      return h(
        WizardStep,
        { index: 1, title: '你的点子', done: !editing, summary: data.seed, onEdit: () => setEditing(true) },
        h('textarea', {
          className: 'nf-textarea nf-seed',
          rows: 4,
          value: text,
          placeholder: '一句话就够：谁，遇到了什么事。',
          'aria-label': '你的点子',
          'data-nf-input': 'seed',
          onChange: event => setText(event.target.value),
        }),
        h(
          'div',
          { className: 'nf-wstep-actions' },
          h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 120 }, 'data-nf-action': 'seed-save', disabled: running || busy || text.trim().length === 0, onClick: () => void saveSeed() }, busy ? '保存中…' : '就写这个'),
          data.seed ? h('button', { type: 'button', className: 'nf-ghost', onClick: () => setEditing(false) }, '取消') : null,
        ),
      )
    }

    function WizardQuestions({ data, book, running, auto }) {
      const interview = data.interview
      const answered = interview ? Object.keys(interview.answers ?? {}).length : 0
      const settled = Boolean(interview) && Boolean(data.pitches) && (answered > 0 || interview.skipped)
      const [editing, setEditing] = React.useState(!settled)
      const [answers, setAnswers] = React.useState(interview?.answers ?? {})

      if (!interview) {
        return h(
          WizardStep,
          { index: 2, title: '几个问题', done: false },
          h('div', { className: 'nf-hint' }, auto ? '可以让墨阁直接替你把故事定下来；也可以先回答几个问题，让它更贴近你想要的。' : '墨阁先问你三到五个问题，把这个念头问清楚。点选就行，也可以自己写。'),
          h(
            'div',
            { className: 'nf-wstep-actions' },
            h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 132 }, 'data-nf-action': 'interview', disabled: running, onClick: () => void runAction('interview') }, '问我几个问题'),
            h('button', { type: 'button', className: 'nf-ghost', 'data-nf-action': 'core-auto', disabled: running, onClick: () => void runAction('core-auto') }, '不用问，直接替我定'),
          ),
        )
      }

      const toPitch = async skipped => {
        const result = await save('/answer', { book, answers: skipped ? {} : answers, skipped })
        if (result) void runAction('pitch')
      }
      const count = Object.values(answers).filter(value => String(value ?? '').trim().length > 0).length
      return h(
        WizardStep,
        {
          index: 2,
          title: '几个问题',
          done: !editing,
          summary: interview.skipped ? '由墨阁来定' : `已回答 ${answered} / ${interview.questions.length} 个`,
          onEdit: () => setEditing(true),
        },
        interview.echo ? h('div', { className: 'nf-echo' }, `我的理解：${interview.echo}`) : null,
        interview.questions.map(question => {
          const value = answers[question.id] ?? ''
          const custom = value.length > 0 && !question.options.includes(value)
          return h(
            'div',
            { key: question.id, className: 'nf-q' },
            h('div', { className: 'nf-q-text' }, question.question),
            h(
              'div',
              { className: 'nf-q-options' },
              question.options.map(option =>
                h(
                  'button',
                  {
                    key: option,
                    type: 'button',
                    className: `nf-opt${value === option ? ' on' : ''}`,
                    'aria-pressed': value === option,
                    onClick: () => setAnswers({ ...answers, [question.id]: value === option ? '' : option }),
                  },
                  option,
                ),
              ),
            ),
            h('input', {
              className: 'nf-input',
              value: custom ? value : '',
              placeholder: '都不是？用自己的话说',
              'aria-label': `${question.question}（自己写）`,
              onChange: event => setAnswers({ ...answers, [question.id]: event.target.value }),
            }),
          )
        }),
        h(
          'div',
          { className: 'nf-wstep-actions' },
          h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 132 }, 'data-nf-action': 'pitch', disabled: running || count === 0, onClick: () => void toPitch(false) }, '看三个方向'),
          h('button', { type: 'button', className: 'nf-ghost', 'data-nf-action': 'pitch-skip', disabled: running, onClick: () => void toPitch(true) }, '这些都由你定'),
          h('button', { type: 'button', className: 'nf-ghost', disabled: running, onClick: () => void runAction('interview', { force: true }) }, '换一批问题'),
        ),
      )
    }

    function WizardDirections({ data, running }) {
      const pitches = data.pitches
      const [pick, setPick] = React.useState(pitches.chosen && pitches.chosen !== 'mix' ? pitches.chosen : '')
      const [note, setNote] = React.useState('')
      const [again, setAgain] = React.useState('')
      return h(
        WizardStep,
        { index: 3, title: '选个方向', done: false },
        h('div', { className: 'nf-hint' }, '三个走向差别很大。选最接近的一个；想混搭或改动，写在下面。'),
        h(
          'div',
          { className: 'nf-dirs' },
          pitches.directions.map(direction =>
            h(
              'button',
              {
                key: direction.id,
                type: 'button',
                className: `nf-dir${pick === direction.id ? ' on' : ''}`,
                'aria-pressed': pick === direction.id,
                'data-nf-direction': direction.id,
                onClick: () => setPick(pick === direction.id ? '' : direction.id),
              },
              h('span', { className: 'nf-dir-title' }, direction.title),
              h('span', { className: 'nf-dir-logline' }, direction.logline),
              direction.protagonist ? h('span', { className: 'nf-dir-line' }, h('em', null, '主角'), direction.protagonist) : null,
              direction.conflict ? h('span', { className: 'nf-dir-line' }, h('em', null, '冲突'), direction.conflict) : null,
              direction.ending_tone ? h('span', { className: 'nf-dir-line' }, h('em', null, '结局'), direction.ending_tone) : null,
              direction.hook ? h('span', { className: 'nf-dir-line' }, h('em', null, '开场'), direction.hook) : null,
              direction.feel ? h('span', { className: 'nf-dir-feel' }, direction.feel) : null,
            ),
          ),
        ),
        h('textarea', {
          className: 'nf-textarea',
          rows: 2,
          value: note,
          placeholder: '想补充或改动的（可不填）。例如：用第二个方向，但结局要更苦。',
          'aria-label': '补充或改动',
          onChange: event => setNote(event.target.value),
        }),
        h(
          'div',
          { className: 'nf-wstep-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'nf-btn primary',
              style: { flex: 'none', minWidth: 132 },
              'data-nf-action': 'choose',
              disabled: running || (pick.length === 0 && note.trim().length === 0),
              onClick: () => void runAction('choose', { pick, note: note.trim() }),
            },
            '就按这个立项',
          ),
        ),
        h(
          'div',
          { className: 'nf-inline', style: { marginTop: 12 } },
          h('input', {
            className: 'nf-input',
            value: again,
            placeholder: '都不对？说说想要什么样的，再给三个',
            'aria-label': '对新一批方向的要求',
            onChange: event => setAgain(event.target.value),
          }),
          h('button', { type: 'button', className: 'nf-btn', disabled: running, 'data-nf-action': 'pitch-again', onClick: () => void runAction('pitch', { instruction: again.trim() }) }, '换一批'),
        ),
      )
    }

    /* ---------------------------------------------------------- 书工作台 */

    /** 老版本 Host 不带阶段信息时的兜底：当作连载中。 */
    function stageInfo(state) {
      const stage = state?.stage
      if (stage && stage.id) return stage
      return {
        id: 'serial',
        label: '连载',
        index: 3,
        parts: { seed: true, idea: true, master: true, arc: true, world: true },
        remaining: 0,
        next: { action: 'autopilot', label: '接着写一章', hint: '' },
      }
    }

    const STAGE_ORDER = [
      ['seed', '点子'],
      ['idea', '立项'],
      ['blueprint', '蓝图'],
      ['serial', '连载'],
      ['done', '完本'],
    ]

    /** 五个阶段的进度轨：一眼看出这本书走到哪了。 */
    /**
     * 全书走到哪一段。作者的"全流程"感就靠这一行：
     * 地基齐没齐、现在卡在哪、还剩多远，一眼看完。
     * （Step 细分到总纲/章位表/世界设定，因为这三块是"写不动"时最先缺的。）
     */
    function StageRail({ stage }) {
      const parts = stage.parts ?? {}
      const done = stage.id === 'done'
      const steps = [
        ['seed', '点子', Boolean(parts.seed)],
        ['idea', '立项', Boolean(parts.idea)],
        ['master', '总纲', Boolean(parts.master)],
        ['arc', '章位表', Boolean(parts.arc)],
        ['world', '世界设定', Boolean(parts.world)],
        ['serial', '连载', done],
        ['done', '完本', done],
      ]
      const current = done ? 'done' : stage.id
      return h(
        'ol',
        { className: 'nf-rail', 'aria-label': `这本书在「${stage.label}」阶段` },
        steps.map(([id, label, ok]) =>
          h(
            'li',
            {
              key: id,
              className: `nf-rail-step${ok ? ' done' : ''}${id === current ? ' now' : ''}`,
              'aria-current': id === current ? 'step' : undefined,
              'data-nf-stage': id,
              title: ok ? `${label}：已完成` : `${label}：${id === current ? '进行中' : '还没到'}`,
            },
            h('span', { className: 'nf-rail-dot', 'aria-hidden': true }, ok ? '✓' : ''),
            h('span', { className: 'nf-rail-name' }, label),
          ),
        ),
      )
    }

    /** 打开一本书先看见书名：只有数字没有书名的工坊，像一张报表。 */
    function BookHead({ state }) {
      const meta = [state.genre, state.style].filter(Boolean).join(' · ')
      return h(
        'div',
        { className: 'nf-bookhead' },
        h('h2', { className: 'nf-booktitle' }, state.titlePending ? '《还没起名》' : `《${state.title}》`),
        meta ? h('span', { className: 'nf-bookmeta', title: meta }, meta) : null,
        state.mode === 'review' ? h('span', { className: 'nf-chip' }, '审核式') : null,
        state.mode === 'cowrite' ? h('span', { className: 'nf-chip' }, '共写') : null,
      )
    }

    /**
     * 「这一章卡住了」：自动连载在定稿这一步反复过不去。
     * 不再让作者反复点「下一步」，而是把三条真正能走通的路摆出来。
     */
    function StallBlock({ s, stall }) {
      const [note, setNote] = React.useState('')
      const state = s.state
      const running = s.job?.status === 'running' || s.actionPending === true
      const reasons = (stall.reasons ?? []).slice(0, 4)
      const reviseAgain = () => {
        const instruction = note.trim()
        runAction(
          'revise',
          { chapter: stall.chapter, autoFinalize: true, ...(instruction.length > 0 ? { instruction } : {}) },
          () => refreshState().catch(() => {}),
        )
      }
      return h(
        'div',
        { className: 'nf-block' },
        h(
          'div',
          { className: 'nf-stall', role: 'alert' },
          h('div', { className: 'nf-stall-head' }, h('span', { className: 'nf-stall-badge' }, '卡住了'), `第 ${stall.chapter} 章过不了定稿`),
          reasons.length > 0 ? h('ul', { className: 'nf-stall-reasons' }, reasons.map((reason, index) => h('li', { key: index }, reason))) : null,
          h(
            'div',
            { className: 'nf-stall-note' },
            stall.stalled
              ? '审校连着几轮挑的是同一批毛病，返修改不动它。挑一条路走：'
              : '这一章还没过门禁。挑一条路走：',
          ),
          h(
            'div',
            { className: 'nf-stall-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'nf-btn primary',
                'data-nf-action': 'stall-retry',
                disabled: running,
                title: '按你写下的一句话在原稿上改，改完重新审校；不写就让墨阁照审校清单再试一轮',
                onClick: () => reviseAgain(),
              },
              '再改一次',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'nf-btn secondary',
                'data-nf-action': 'stall-accept',
                disabled: running,
                title: '不要求审校通过，只过行文硬门就定稿',
                onClick: () => runAction('finalize', { chapter: stall.chapter, skipReview: true }),
              },
              '照现在这样定稿',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'nf-btn secondary',
                'data-nf-action': 'stall-edit',
                disabled: running,
                onClick: () => void openChapter(stall.chapter, { edit: true }),
              },
              '我来改这一章',
            ),
          ),
          h(
            'div',
            { className: 'nf-inline', style: { marginTop: 10 } },
            h('input', {
              className: 'nf-input',
              value: note,
              placeholder: '要让墨阁怎么改？例如：把结尾的总结句删掉，换成一个动作',
              'aria-label': '改这一章的要求',
              'data-nf-input': 'stall-note',
              onChange: event => setNote(event.target.value),
              onKeyDown: event => {
                if (event.key === 'Enter' && !running && note.trim().length > 0) reviseAgain()
              },
            }),
          ),
          h('div', { className: 'nf-stall-hint', style: { marginTop: 6 } }, '不写也行：墨阁会照审校清单再试一轮。'),
          h(
            'div',
            { className: 'nf-stall-foot' },
            h(
              'button',
              {
                type: 'button',
                className: 'nf-ghost',
                'data-nf-action': 'stall-force',
                disabled: running || state.finalized >= state.totalChapters,
                title: '连行文红线一起越过。会在 ledger/forced.jsonl 留一条记录',
                onClick: () =>
                  ask({
                    title: '强制定稿',
                    message: `第 ${stall.chapter} 章会按现在的样子定稿，越过审校与行文硬门。这次强制会记进 ledger/forced.jsonl，以后查得到。`,
                    ok: '强制定稿',
                    danger: true,
                    onOk: () => void runAction('finalize', { chapter: stall.chapter, force: true }),
                  }),
              },
              '强制定稿…',
            ),
            h('span', { className: 'nf-stall-hint' }, '「照现在这样定稿」只越过审校；行文硬门（占位符、禁写内容）还会拦。'),
          ),
        ),
      )
    }


    const CHAPTER_CELL_LABEL = { final: '已定稿', draft: '有草稿', planned: '只有章纲', empty: '还没规划' }

    /**
     * 全书地图：一章一格。作者看到的是"这本书长什么样"——
     * 哪一段写完了、哪几章还空着、卡住的是哪一章，而不是一个 6/240 的数字。
     */
    function BookMap({ state, onOpen, running = false }) {
      const total = Math.min(Number(state.totalChapters) || 0, 1200)
      // 悬停时在地图下方报一行「第几章 · 标题 · 状态」：原生 tooltip 要等一秒，还常被截断
      const [hover, setHover] = React.useState(0)
      if (total <= 0) return null
      const byN = new Map((state.chapters ?? []).map(chapter => [chapter.n, chapter]))
      const stallAt = Number(state.stall?.chapter) || 0
      // 只有任务真的在跑时才说「正在写」。批次 status=reviewing 在「连写三章」停下后还会保留
      // （下一章要等作者再点一下），那是待续，不是正在写——没有运行却报「正在写第 1–4 章」会骗人。
      const reviewingBatch = (state.batches ?? []).find(batch => batch.status === 'reviewing') ?? null
      const activeBatch = running ? reviewingBatch : null
      const cells = []
      for (let n = 1; n <= total; n += 1) {
        const chapter = byN.get(n)
        const status = chapter && CHAPTER_CELL_LABEL[chapter.status] ? chapter.status : 'empty'
        const classes = ['nf-cell', status]
        if (chapter?.changed) classes.push('changed')
        if (stallAt === n) classes.push('stalled')
        cells.push(
          h('button', {
            key: n,
            type: 'button',
            className: classes.join(' '),
            'data-nf-cell': String(n),
            title: `第 ${n} 章${chapter?.title ? ` · ${chapter.title}` : ''} · ${CHAPTER_CELL_LABEL[status]}`,
            'aria-label': `第 ${n} 章，${CHAPTER_CELL_LABEL[status]}`,
            onMouseEnter: () => setHover(n),
            onMouseLeave: () => setHover(0),
            onFocus: () => setHover(n),
            onBlur: () => setHover(0),
            onClick: () => void onOpen(n),
          }),
        )
      }
      return h(
        'div',
        { className: 'nf-mapwrap' },
        h(
          'div',
          { className: 'nf-map', role: 'group', 'aria-label': `全书 ${total} 章` },
          // 每 10 章一簇：簇内紧排、簇间留缝，作者才能一行一行数得清
          Array.from({ length: Math.ceil(cells.length / 10) }, (_, chunk) =>
            h('div', { className: 'nf-map-chunk', key: chunk }, cells.slice(chunk * 10, chunk * 10 + 10)),
          ),
        ),
        h(
          'div',
          { className: 'nf-legend' },
          h('span', { className: 'nf-legend-item' }, h('i', { className: 'nf-cell final' }), '已定稿'),
          h('span', { className: 'nf-legend-item' }, h('i', { className: 'nf-cell draft' }), '有草稿'),
          h('span', { className: 'nf-legend-item' }, h('i', { className: 'nf-cell planned' }), '只有章纲'),
          h('span', { className: 'nf-legend-item' }, h('i', { className: 'nf-cell empty' }), '还没规划'),
          activeBatch ? h('span', { className: 'nf-legend-item nf-legend-note' }, `正在写第 ${activeBatch.from}–${activeBatch.to} 章`) : null,
        ),
        h(
          'div',
          { className: 'nf-map-hint', 'data-nf-map-hint': '1' },
          hover
            ? (() => {
                const chapter = byN.get(hover)
                const status = chapter && CHAPTER_CELL_LABEL[chapter.status] ? chapter.status : 'empty'
                return `第 ${hover} 章${chapter?.title ? ` · ${chapter.title}` : ''} · ${CHAPTER_CELL_LABEL[status]}${chapter?.words ? ` · ${chapter.words} 字` : ''}`
              })()
            : '点格子跳到那一章；颜色越深表示写得越靠后',
        ),
      )
    }


    /** 「下一步」：这本书现在该做的那一件事，外加进度。 */
    /**
     * 这次怎么写：先让作者说一句人话，墨阁给一份可改的清单（范围/定稿/审校/额外要求）。
     * 解析结果只是表单初值；作者确认后才调用既有 /action，不另起一条写作流水线。
     */
    function RunSheet({ s, stage }) {
      const state = s.state
      const next = Math.max(1, Number(state?.next) || 1)
      const perCall = Math.max(1, Number(state?.maxChaptersPerCall) || 3)
      const [text, setText] = React.useState('')
      const [form, setForm] = React.useState({
        chapters: 1,
        all: false,
        stopAt: 0,
        holdFinalize: false,
        skipReview: false,
        force: false,
        instruction: '',
        remember: false,
      })
      const [summary, setSummary] = React.useState('')
      const [notes, setNotes] = React.useState([])
      const [other, setOther] = React.useState(false)
      const [advanced, setAdvanced] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [starting, setStarting] = React.useState(false)
      const [error, setError] = React.useState('')
      const [heardText, setHeardText] = React.useState('')
      const [intentProposalId, setIntentProposalId] = React.useState('')
      const intentRef = React.useRef({ id: '', book: '' })
      const mountedRef = React.useRef(true)
      const closedRef = React.useRef(false)
      const understandSeq = React.useRef(0)
      const closeSheetRef = React.useRef(null)
      React.useEffect(() => {
        mountedRef.current = true
        closedRef.current = false
        const bridge = () => closeSheetRef.current?.()
        set({ runSheetClose: bridge })
        return () => {
          // 卸载/关面板：未结算的 intent 用发起时的书目录 reject；迟到响应在 understand 里单独 reject。
          mountedRef.current = false
          closedRef.current = true
          understandSeq.current += 1
          if (store.runSheetClose === bridge) set({ runSheetClose: null })
          const pending = intentRef.current
          intentRef.current = { id: '', book: '' }
          if (pending.id) void settleProposal(pending.book || state?.dir, pending.id, 'reject')
        }
      }, [])
      if (!state) return null
      const running = s.job?.status === 'running' || s.actionPending === true
      const change = (key, value) => setForm(current => ({ ...current, [key]: value }))
      const applyParsed = data => {
        setForm(current => ({
          ...current,
          chapters: Number(data.chapters) > 0 ? Math.max(1, Math.min(perCall, Number(data.chapters))) : 1,
          all: Boolean(data.all),
          stopAt: Number(data.stopAt) > 0 ? Math.round(Number(data.stopAt)) : 0,
          holdFinalize: Boolean(data.holdFinalize),
          skipReview: Boolean(data.skipReview),
          force: Boolean(data.force),
          instruction: String(data.instruction ?? '').slice(0, 400),
          remember: Boolean(data.remember),
        }))
      }
      const understand = async () => {
        const say = text.trim()
        if (say.length === 0) {
          setError('先写一句这次想怎么写；也可以直接展开下面的详细设置。')
          return
        }
        const seq = ++understandSeq.current
        const requestBook = state.dir
        setBusy(true)
        setError('')
        setNotes([])
        const previous = intentRef.current
        intentRef.current = { id: '', book: '' }
        setIntentProposalId('')
        if (previous.id) void settleProposal(previous.book || requestBook, previous.id, 'reject')
        try {
          const data = await post('/ai/intent', { book: requestBook, text: say })
          const newId = data?.proposalId ? String(data.proposalId) : ''
          // 已关闭/已卸载/已被更新的理解请求取代：迟到的提案当场 reject，不能把 id 丢在本地状态里。
          if (!mountedRef.current || closedRef.current || seq !== understandSeq.current) {
            if (newId) void settleProposal(requestBook, newId, 'reject')
            return
          }
          if (newId) {
            intentRef.current = { id: newId, book: requestBook }
            setIntentProposalId(newId)
          }
          setSummary(data.summary ?? '')
          setNotes(Array.isArray(data.notes) ? data.notes : [])
          setHeardText(say)
          if (data.action === 'other') {
            setOther(true)
          } else {
            setOther(false)
            applyParsed(data)
            setAdvanced(true)
          }
        } catch (failure) {
          if (!mountedRef.current || closedRef.current || seq !== understandSeq.current) return
          setError(messageOf(failure))
          setSummary('')
        } finally {
          if (mountedRef.current && seq === understandSeq.current) setBusy(false)
        }
      }
      const instruction = form.instruction.trim()
      const stopAt = Math.max(0, Math.round(Number(form.stopAt) || 0))
      const all = form.all || stopAt > 0
      let live = all
        ? stopAt > 0
          ? `从第 ${next} 章开始，连续写到第 ${stopAt} 章`
          : `从第 ${next} 章开始，一直写到全书完本；遇到人工关口或预算上限会停下`
        : `从第 ${next} 章开始写 ${Math.max(1, Math.min(perCall, Number(form.chapters) || 1))} 章`
      if (form.holdFinalize) live += '；这次先停在定稿前，不把草稿写进正文'
      if (form.skipReview) live += '；这次跳过审校'
      if (form.force) live += '；这次强制定稿'
      if (instruction) live += `；额外要求：${instruction.slice(0, 100)}`
      if (state.mode === 'review' && all) live += '（当前是审核式：每个关口仍会停下来等你确认）'
      const closeSheet = () => {
        if (busy || starting) return
        closedRef.current = true
        understandSeq.current += 1
        const pending = intentRef.current
        intentRef.current = { id: '', book: '' }
        setIntentProposalId('')
        if (pending.id) void settleProposal(pending.book || state.dir, pending.id, 'reject')
        set({ runSheet: false, runSheetClose: null })
      }
      closeSheetRef.current = closeSheet
      const start = async () => {
        if (busy || starting || running) return
        if (other) return
        if (text.trim() && text.trim() !== heardText) {
          setError('这句话改过了，先点「重新理解」把它变成新的清单，再确认开始。')
          return
        }
        setStarting(true)
        setError('')
        let longRuleSaved = false
        try {
          if (form.remember && instruction) {
            await post('/rules', { book: state.dir, text: instruction })
            longRuleSaved = true
          }
          const extra = {
            ...(all ? { all: true } : { chapters: Math.max(1, Math.min(perCall, Number(form.chapters) || 1)) }),
            ...(stopAt > 0 ? { stopAt } : {}),
            ...(instruction ? { instruction } : {}),
            ...(form.holdFinalize ? { holdFinalize: true } : {}),
            ...(form.skipReview ? { skipReview: true } : {}),
            ...(form.force ? { force: true } : {}),
          }
          const started = await runAction('autopilot', extra)
          if (!mountedRef.current || closedRef.current) return
          if (!started?.accepted || started.reused) {
            setStarting(false)
            if (started?.reused) {
              setError(`这本书已经有一个任务在跑，本次设置没有提交${longRuleSaved ? '（但“存为长期要求”已保存，可到设置页核对或删除）' : ''}；等它结束或停下后再点确认。`)
            }
            return
          }
          // 只有任务真正被受理后才把这次「怎么说」的提案记作采用；关闭/重解/失败都 reject。
          const pending = intentRef.current
          intentRef.current = { id: '', book: '' }
          setIntentProposalId('')
          if (pending.id) await settleProposal(pending.book || state.dir, pending.id, 'adopt')
          closedRef.current = true
          set({ runSheet: false, runSheetClose: null })
        } catch (failure) {
          if (!mountedRef.current || closedRef.current) return
          setError(messageOf(failure))
          setStarting(false)
        }
      }
      const check = (key, label, title) =>
        h(
          'label',
          { className: 'nf-runcheck', title },
          h('input', {
            type: 'checkbox',
            checked: Boolean(form[key]),
            onChange: event => change(key, event.target.checked),
          }),
          label,
        )
      return h(
        React.Fragment,
        null,
        h('div', { className: 'nf-runsheet-mask', onClick: closeSheet }),
        h(
          'div',
          { className: 'nf-runsheet', role: 'dialog', 'aria-label': '这次怎么写', 'data-nf-action': 'run-sheet-dialog' },
          h(
            'div',
            { className: 'nf-runsheet-head' },
            h('div', null, h('div', { className: 'nf-runsheet-kicker' }, '本次运行'), h('h4', { className: 'nf-runsheet-title' }, '这次怎么写')),
            h('button', { type: 'button', className: 'nf-close', 'aria-label': '关闭这次怎么写', 'data-nf-action': 'close-run-sheet', onClick: closeSheet }, '×'),
          ),
          h(
            'div',
            { className: 'nf-runsheet-body' },
            h('div', { className: 'nf-hint' }, '说一句人话，墨阁先把它变成一份清单；不对的地方直接改。解析会用一次模型调用、记入本书用量；确认后才开始。'),
            h('textarea', {
              className: 'nf-textarea',
              rows: 2,
              value: text,
              placeholder: '例如：连写三章，先别定稿，审校严一点，章末用具体动作收尾…',
              'aria-label': '这次想怎么写',
              'data-nf-input': 'run-intent',
              onChange: event => setText(event.target.value),
            }),
            h(
              'div',
              { className: 'nf-runsheet-actions' },
              h('button', { type: 'button', className: 'nf-btn', disabled: busy || starting, onClick: () => void understand() }, busy ? '墨阁在想…' : text.trim() ? '让墨阁理解' : '说说这次怎么写'),
              summary ? h('span', { className: 'nf-runsheet-kicker' }, `墨阁听到：${summary}`) : h('span', { className: 'nf-runsheet-kicker' }, '也可以不用这句话，直接在下面改。'),
            ),
            error ? h('div', { className: 'nf-err', role: 'alert' }, error) : null,
            other
              ? h(
                  'div',
                  { className: 'nf-runsheet-other' },
                  h('div', null, summary || '这句话没听出是想开始写作。'),
                  notes.length > 0 ? h('ul', { className: 'nf-runsheet-notes' }, notes.map((note, index) => h('li', { key: index }, note))) : null,
                  h('button', { type: 'button', className: 'nf-sec-link', onClick: () => setOther(false) }, '改用详细设置继续'),
                )
              : null,
            h(
              'div',
              { className: 'nf-runsheet-summary' },
              h('div', { className: 'nf-runsheet-kicker' }, '将这样做'),
              h('div', { className: 'nf-runsheet-live' }, live),
              notes.length > 0
                ? h('ul', { className: 'nf-runsheet-notes' }, notes.map((note, index) => h('li', { key: index }, note)))
                : null,
              h(
                'div',
                { className: 'nf-runchips' },
                h('span', { className: 'nf-runchip' }, all ? (stopAt > 0 ? `写到第 ${stopAt} 章` : '一直写到完本') : `写 ${Math.max(1, Math.min(perCall, Number(form.chapters) || 1))} 章`),
                h('span', { className: 'nf-runchip' }, form.holdFinalize ? '先不定稿' : '按关口定稿'),
                h('span', { className: 'nf-runchip' }, form.skipReview ? '跳过审校' : '正常审校'),
                form.force ? h('span', { className: 'nf-runchip warn' }, '强制定稿') : null,
                form.remember && instruction ? h('span', { className: 'nf-runchip' }, '存为长期要求') : null,
                h('button', { type: 'button', className: 'nf-sec-link', onClick: () => setAdvanced(!advanced) }, advanced ? '收起详细设置' : '展开详细设置'),
              ),
            ),
            advanced && !other
              ? h(
                  'div',
                  { className: 'nf-runform' },
                  h(
                    'div',
                    { className: 'nf-runform-row' },
                    h('label', null, '写 ', h('input', { type: 'number', min: 1, max: perCall, value: form.chapters, disabled: all, 'aria-label': '写几章', onChange: event => change('chapters', Math.max(1, Math.min(perCall, Math.round(Number(event.target.value) || 1)))) }), ` 章（最多 ${perCall} 章）`),
                    h('label', null, '或一直写到 ', h('input', { type: 'number', min: next, max: Number(state.totalChapters) > 0 ? Number(state.totalChapters) : undefined, value: stopAt > 0 ? stopAt : '', placeholder: '第几章停', 'aria-label': '写到第几章停', onChange: event => {
                      const value = Math.max(0, Math.round(Number(event.target.value) || 0))
                      setForm(current => ({ ...current, stopAt: value, all: value > 0 ? true : current.stopAt > 0 ? false : current.all }))
                    } }), ' 章'),
                    h('label', null, h('input', { type: 'checkbox', checked: all && stopAt === 0, onChange: event => setForm(current => ({ ...current, all: event.target.checked, stopAt: event.target.checked ? 0 : current.stopAt })) }), ' 一直写到完本 / 到关口为止'),
                  ),
                  h(
                    'div',
                    { className: 'nf-runform-row nf-runform-checkrow' },
                    check('holdFinalize', '先别定稿（停在定稿前）', '这一版写好并通过审校后，不写进正文；下次不设这个选项就会定稿。'),
                    check('skipReview', '这次跳过模型审校', '只过确定性的门；不建议常用。'),
                    check('force', '强制定稿（不推荐）', '越过审校门禁，只在明确知道后果时用。'),
                  ),
                  h('textarea', { className: 'nf-textarea', rows: 2, value: form.instruction, placeholder: '这次额外要求，比如：审校严一点、对话多一点、章末用具体动作收尾…', 'aria-label': '这次额外要求', onChange: event => setForm(current => ({ ...current, instruction: event.target.value.slice(0, 400), remember: event.target.value.trim() ? current.remember : false })) }),
                  h('label', { className: 'nf-runcheck' }, h('input', { type: 'checkbox', checked: Boolean(form.remember), disabled: !instruction, onChange: event => change('remember', event.target.checked) }), ' 以后都这样：把上面的额外要求保存为这本书的长期要求'),
                )
              : null,
            h(
              'div',
              { className: 'nf-runsheet-foot' },
              h('span', { className: 'nf-hint' }, '开始后可在书页顶部的运行条看实时进度；这里只影响本次运行，不改本书的创作方式。'),
              h('button', { type: 'button', className: 'nf-btn', disabled: busy || starting, onClick: closeSheet }, '取消'),
              h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 124 }, 'data-nf-action': 'run-sheet-start', disabled: busy || starting || running || other, onClick: () => void start() }, starting ? '正在开始…' : '确认并开始'),
            ),
          ),
        ),
      )
    }

    function NextBlock({ s, stage }) {
      const state = s.state
      const job = s.job?.book === state.dir || !s.job?.book ? s.job : null
      const running = job?.status === 'running' || s.actionPending === true
      const next = stage.next ?? { action: 'autopilot', label: '接着写一章', hint: '' }
      const total = state.totalChapters > 0 ? state.totalChapters : 0
      const remainingChapters = Math.max(0, total - (Number(state.finalized) || 0))
      // 「先写 10 / 30 / 50 章」只在真的还有这么多章可写时出现：4 章短篇不该卖「先写 30 章」。
      const writeAllPresets = [10, 30, 50].filter(limit => limit < remainingChapters)
      const pct = total > 0 ? Math.min(100, Math.round((state.finalized / total) * 100)) : state.targetWords > 0 ? Math.min(100, Math.round((state.words / state.targetWords) * 100)) : 0
      const early = stage.id === 'seed' || stage.id === 'idea'
      // 这几步要作者自己动手，主按钮在立项向导里
      const handsOn = next.action === 'seed' || next.action === 'answer' || next.action === 'choose'
      const writing = next.action === 'autopilot' && stage.id === 'serial' && (state.approval?.draft ?? 'auto') !== 'manual'
      const wordsMissed = stage.id === 'done' && state.wordsMet === false
      const wordMin = Number(state.wordMin) || Math.round((Number(state.targetWords) || 0) * 0.85)
      const busy = !running && state.busy ? state.busy : null
      const exportOpen = s.exportMenu === state.dir && state.finalized > 0
      const lastStatus = state.lastJob?.status
      // 手动停下（cancelled）与出错（error）也要告诉作者"停在哪、已经写的还在"
      const last = !running && !job && state.lastJob && ['interrupted', 'cancelled', 'error'].includes(lastStatus) ? state.lastJob : null
      const lastChapter = last ? ([...(last.steps ?? [])].reverse().find(step => step.chapter)?.chapter ?? 0) : 0
      // 「点下去会发生什么」：动手之前就知道要花多少，这比一个光秃秃的按钮有力
      // 服务端 estimate 的字段叫 callsPerChapter（不是 perChapter）。用错名字会让预测永远退回 4。
      const perChapter = Number(state.estimate?.callsPerChapter) || 0
      const budgetInfo = state.budget ?? {}
      const leftCalls = Number(budgetInfo.max) > 0 ? Math.max(0, Number(budgetInfo.max) - Number(budgetInfo.used)) : 0
      const chaptersLeft = leftCalls > 0 ? Math.floor(leftCalls / Math.max(1, perChapter || 4)) : 0
      const unfinalizedChapters = (state.chapters ?? []).filter(chapter => chapter.status !== 'final').length
      // 只有「写下一章」才是这个预测。蓝图 / 关口 / 完本阶段各有各的动作，不能也写「写第 N 章→审校→定稿」。
      const predictLine =
        next.action !== 'autopilot'
          ? null
          : h(
              'div',
              { className: 'nf-predict' },
              `这一次：写第 ${state.next} 章 → 审校 → 定稿`,
              perChapter > 0 ? ` · 按历史约 ${perChapter} 次调用` : ' · 还没有调用历史',
              Number(budgetInfo.max) > 0 ? ` · ${perChapter > 0 ? (leftCalls > 0 ? `预算还够 ${chaptersLeft} 章` : '预算已到上限，加不了章') : `预算还剩 ${leftCalls} 次`}` : '',
            )
      return h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'nf-block' },
          early
            ? h(
                'div',
                { className: 'nf-lead' },
                h('div', { className: 'nf-lead-title' }, state.titlePending ? '这本书还没有名字' : `《${state.title}》`),
                h('div', { className: 'nf-lead-text' }, state.seed ? state.seed : '先写下你想写的故事：一句话就够。'),
              )
            : h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'nf-progress' },
                  h('div', { className: 'nf-count' }, String(state.words), h('small', null, `/ ${state.targetWords} 字`)),
                  h('div', { className: 'nf-pct' }, total > 0 ? `${state.finalized} / ${total} 章 · ${pct}%` : `${pct}%`),
                ),
                h('div', { className: 'nf-bar' }, h('span', { style: { width: `${pct}%` } })),
                h(
                  'div',
                  { className: 'nf-nextline' },
                  h('span', null, stage.id === 'done' ? (wordsMissed ? '章节已完本 · 字数未达标' : '全书已完本') : h(React.Fragment, null, '下一章 · ', h('b', null, `第 ${state.next} 章`))),
                  h('span', null, state.rolling > 0 ? `已定稿 ${state.finalized} 章 · 前情到第 ${state.rolling} 章` : `已定稿 ${state.finalized} 章`),
                ),
              ),
          h(
            'div',
            { className: 'nf-actions' },
            handsOn
              ? h('div', { className: 'nf-nexthint' }, next.hint || next.label)
              : running && early
                ? h('div', { className: 'nf-nexthint', 'data-nf-action': 'early-running' }, '墨阁正在替你完成这一步，下面有实时进度；完成后这里会出现下一步。')
                : h(
                  'button',
                  {
                    type: 'button',
                    className: 'nf-btn primary',
                    'data-nf-action': next.action === 'autopilot' ? 'write1' : 'next-step',
                    ...(next.action === 'export' ? { 'aria-haspopup': 'menu', 'aria-expanded': exportOpen ? 'true' : 'false' } : {}),
                    disabled: running || Boolean(busy),
                    title: next.hint || undefined,
                    onClick: () => triggerNext(),
                  },
                  next.label,
                ),
            writing
              ? h('button', { type: 'button', className: 'nf-btn secondary', style: { flex: 'none', whiteSpace: 'nowrap' }, 'data-nf-action': 'run-sheet', disabled: running || Boolean(busy), onClick: () => set({ runSheet: true }) }, '这次怎么写…')
              : null,
            writing && (total === 0 || remainingChapters >= 3)
              ? h('button', { type: 'button', className: 'nf-btn secondary', 'data-nf-action': 'write3', disabled: running || Boolean(busy), onClick: () => void runAction('autopilot', { chapters: 3 }) }, '连写三章')
              : null,
            writing && total > 0 && state.finalized < total
              ? h(
                  'span',
                  { className: 'nf-menu-wrap' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'nf-btn secondary',
                      'data-nf-action': 'write-all',
                      'aria-haspopup': 'menu',
                      'aria-expanded': s.runAllMenu === state.dir ? 'true' : 'false',
                      disabled: running || Boolean(busy),
                      title: `从第 ${state.next} 章往下写。遇到要你确认的地方会停下，已经写好的都留着。`,
                      onClick: () => set({ runAllMenu: s.runAllMenu === state.dir ? null : state.dir }),
                    },
                    '全部写完 ▾',
                  ),
                  s.runAllMenu === state.dir
                    ? h(
                        'span',
                        { className: 'nf-menu', role: 'menu', onClick: event => event.stopPropagation() },
                        [0, ...writeAllPresets].map(limit =>
                          h(
                            'button',
                            {
                              key: limit,
                              type: 'button',
                              className: 'nf-menu-item',
                              role: 'menuitem',
                              'data-nf-all': String(limit),
                              onClick: () => {
                                set({ runAllMenu: null })
                                if (limit > 0) {
                                  void runAction('autopilot', { all: true, stopAt: state.finalized + limit })
                                  return
                                }
                                // 「一直写到完本」不再一键开跑：先说清这次的范围、大概要多少次调用、现在有没有上限。
                                const remaining = Math.max(0, (Number(state.totalChapters) || 0) - (Number(state.finalized) || 0))
                                const per = Number(state.estimate?.callsPerChapter) || 0
                                const estimated = per > 0 ? Math.max(0, Math.round(remaining * per)) : 0
                                const forecast =
                                  per > 0
                                    ? `按这本书的历史约 ${per} 次调用/章，预计约 ${estimated} 次。`
                                    : '这本书还没有足够的历史用量，调用数还估不准；开跑后每次调用都会记在运行记录里。'
                                const cap = Number(budgetInfo.max) || 0
                                const used = Number(budgetInfo.used) || 0
                                const budgetLine =
                                  cap > 0
                                    ? `本书调用上限 ${cap} 次（已用 ${used}，还剩 ${Math.max(0, cap - used)} 次）。`
                                    : '本书当前没有调用上限（不封顶）。'
                                const presetHint = writeAllPresets.length > 0
                                  ? `没有把握可以先选${writeAllPresets.map(value => `「先写 ${value} 章」`).join('、')}，或到「设置」里设一个调用上限。`
                                  : '如果没把握，可以到「设置」里设一个调用上限。'
                                ask({
                                  title: '一直写到完本',
                                  message: `将从第 ${(Number(state.finalized) || 0) + 1} 章起写到第 ${state.totalChapters} 章，共 ${remaining} 章。${forecast}${budgetLine}${presetHint}`,
                                  ok: '继续写到完本',
                                  danger: cap === 0,
                                  onOk: () => void runAction('autopilot', { all: true }),
                                })
                              },
                            },
                            limit === 0 ? '一直写到完本' : `先写 ${limit} 章`,
                            h('small', null, limit === 0 ? '到头为止；遇到要你确认的地方会停下' : `写到第 ${state.finalized + limit} 章就停`),
                          ),
                        ),
                      )
                    : null,
                )
              : null,
            !early
              ? h(
                  'span',
                  { className: 'nf-menu-wrap' },
                  next.action === 'export'
                    ? null
                    : h(
                        'button',
                        {
                          type: 'button',
                          className: 'nf-ghost',
                          'data-nf-action': 'export',
                          'aria-haspopup': 'menu',
                          'aria-expanded': exportOpen ? 'true' : 'false',
                          disabled: running || state.finalized === 0,
                          title: state.finalized === 0 ? '还没有定稿章，导出来是空的' : '导出成书',
                          onClick: () => set({ exportMenu: exportOpen ? null : state.dir }),
                        },
                        '导出 ▾',
                      ),
                      exportOpen
                    ? h(
                        'span',
                        { className: 'nf-menu', role: 'menu', onClick: event => event.stopPropagation() },
                        h(
                          'div',
                          { className: 'nf-hint', style: { padding: '6px 10px', maxWidth: '280px', whiteSpace: 'normal' } },
                          `只导出已定稿的 ${state.finalized} 章${unfinalizedChapters > 0 ? `；另有 ${unfinalizedChapters} 章草稿 / 章纲不会导出` : ''}。`,
                        ),
                        EXPORT_FORMATS.map(format =>
                          h(
                            'button',
                            {
                              key: format.id,
                              type: 'button',
                              className: 'nf-menu-item',
                              role: 'menuitem',
                              'data-nf-export': format.id,
                              onClick: () => {
                                set({ exportMenu: null })
                                void runAction('export', { format: format.id })
                              },
                            },
                            format.label,
                            h('small', null, format.hint),
                          ),
                        ),
                      )
                    : null,
                )
              : null,
            h('button', { type: 'button', className: 'nf-ghost', 'data-nf-action': 'refresh', disabled: running, onClick: () => void refreshState().catch(error => set({ error: messageOf(error) })) }, '刷新'),
          ),
          wordsMissed
            ? h(
                'div',
                { className: 'nf-wordwarn', 'data-nf-warn': 'words-shortfall' },
                h('b', null, `章节已完本，但字数未达标：${state.words} / ${state.targetWords} 字`),
                h(
                  'div',
                  null,
                  `至少写到 ${wordMin} 字（目标的 85%）才算字数达标，还差 ${Math.max(0, wordMin - (Number(state.words) || 0))} 字。可以逐章返修补写，或到设置把目标字数改成你认可的数。`,
                ),
              )
            : null,
          !handsOn && next.hint ? h('div', { className: 'nf-nextnote' }, next.hint) : null,
          predictLine,
          Array.isArray(state.authorRules) && state.authorRules.length > 0
            ? h(
                'div',
                { className: 'nf-runrules' },
                h('b', null, '长期要求：'),
                state.authorRules.slice(0, 2).join('；'),
                state.authorRules.length > 2 ? ` 等 ${state.authorRules.length} 条` : '',
                ' ',
                h('button', { type: 'button', className: 'nf-sec-link', onClick: () => void navigate({ name: 'settings', book: state.dir }) }, '去改'),
              )
            : null,
        ),
        running ? h(JobPanel, { job, s }) : null,
        !running && job && job.status !== 'running' ? h(JobDone, { job }) : null,
        busy ? h('div', { className: 'nf-note' }, `这本书正在别处被使用（${busy.owner}）。等它结束再继续；可以先看已经写好的章。`) : null,
        last
          ? h(
              'div',
              { className: `nf-lastjob${last.status === 'error' ? ' warn' : ''}`, role: 'status', 'data-nf-lastjob': last.status },
              last.status === 'cancelled'
                ? `上次你停下了${lastChapter ? `（停在第 ${lastChapter} 章）` : ''}。已经写好的都留着，点「接着写一章」继续。`
                : last.status === 'error'
                  ? `上次没做成：${last.error ?? '原因没记下来'}`
                  : `上次被打断了${lastChapter ? `（在第 ${lastChapter} 章）` : ''}。已经写好的都留着，点「接着写一章」接着来。`,
            )
          : null,
        s.notice ? h('div', { className: 'nf-note' }, s.notice) : null,
        s.error ? h('div', { className: 'nf-err', role: 'alert' }, s.error) : null,
        s.runSheet ? h(RunSheet, { s, stage }) : null,
      )
    }

    function BookView({ s }) {
      const state0 = s.state
      // 对话里的智能体改了这本书，工作台自己跟上（不打断正在进行的任务与编辑）
      useBookFreshness(state0?.revision, () => {
        void refreshState().catch(() => {})
        if (store.route.name === 'blueprint' && !store.dirty) void loadBlueprintTab(store.route.tab).catch(() => {})
      })
      if (!s.state) {
        // 打不开也要有出路：错误态自带「回到书架 / 重试」，不依赖数据加载成功
        return h(
          'div',
          { className: 'nf-panel', style: { maxWidth: 560 } },
          h('h4', null, s.loading ? '正在打开…' : '这本书打不开'),
          !s.loading
            ? h('div', { style: { fontSize: 12.5, lineHeight: 1.7, color: 'var(--dsw-alias-label-secondary)', marginBottom: 14 } }, s.error || '检查目录是否存在、book.toml 是否完整。')
            : null,
          h(
            'div',
            { style: { display: 'flex', gap: 8 } },
            h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'to-shelf', onClick: () => void navigate({ name: 'shelf' }) }, '回到书架'),
            !s.loading
              ? h('button', { type: 'button', className: 'nf-btn', onClick: () => void navigate({ name: 'book', book: s.route.book }, { replace: true }) }, '重试')
              : null,
          ),
        )
      }
      const state = s.state
      const stage = stageInfo(state)
      const early = stage.id === 'seed' || stage.id === 'idea'
      // 卡住的章：面板占满整行，三条路排得开；章列表和蓝图照旧可用
      const stall = state.stall ?? null
      if (stall) {
        return h(
          'div',
          { className: 'nf-bookwrap' },
          h(StageRail, { stage }),
          h(ImpactBox, { s }),
          h(StallBlock, { key: `stall:${stall.chapter}:${stall.at}`, s, stall }),
          h(
            'div',
            { className: 'nf-cols' },
            h('div', { className: 'nf-col' }, h(ChapterList, { s })),
            h(
              'div',
              { className: 'nf-col' },
              h(PendingBox, { s }),
              h(BlueprintCard, { s, stage }),
              h(SteerBox, { key: `steer:${(state.steer ?? []).length}`, s }),
              state.health?.total > 0 ? h(Findings, { s }) : null,
              h(LedgerPanel, { s }),
            ),
          ),
          s.error ? h('div', { className: 'nf-err', role: 'alert' }, s.error) : null,
        )
      }
      // 立项阶段没有章可看：向导占满整栏，别把它挤在 380px 里
      if (early) {
        return h(
          'div',
          { className: 'nf-bookwrap nf-bookwrap-early' },
          h(StageRail, { stage }),
          h(BookHead, { state }),
          h(NextBlock, { s, stage }),
          h(IdeaWizard, { s }),
        )
      }
      return h(
        'div',
        { className: 'nf-bookwrap' },
        h(StageRail, { stage }),
        h(BookHead, { state }),
        h(ImpactBox, { s }),
        // 全书地图横跨两栏：它是「整本书」的视角，不该挤在左栏里
        h(BookMap, { state, onOpen: n => void openChapter(n), running: (s.job?.book === state.dir || !s.job?.book) && (s.job?.status === 'running' || s.actionPending === true) }),
        h(
          'div',
          { className: 'nf-cols' },
          h(
            'div',
            { className: 'nf-col' },
            h(NextBlock, { s, stage }),
            // 窄屏（<960px）下右栏会排到章列表后面：给一条能直接跳过去的条
            (state.pending ?? []).length > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'nf-only-narrow nf-jump',
                    'data-nf-action': 'jump-pending',
                    onClick: () => {
                      const box = document.querySelector('.nf-pendbox')
                      if (box?.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'center' })
                    },
                  },
                  `${(state.pending ?? []).length} 项等你确认`,
                  h('span', { 'aria-hidden': true }, '↓'),
                )
              : null,
            h(ChapterList, { s }),
          ),
          h(
            'div',
            { className: 'nf-col' },
            h(PendingBox, { s }),
            h(BlueprintCard, { s, stage }),
            h(SteerBox, { key: `steer:${(state.steer ?? []).length}`, s }),
            state.health?.total > 0 ? h(Findings, { s }) : null,
            h(LedgerPanel, { s }),
            h(Tuning, { s }),
          ),
        ),
      )
    }

    const MODE_TEXT = {
      auto: ['全自动', '墨阁一路写到完本，你随时可以停下来改。'],
      review: ['审核式', '立项、蓝图、设定、每批章纲、每章定稿，都等你点头。'],
      cowrite: ['共写', '正文你来写；墨阁排章纲、审校、核对设定。'],
      custom: ['自定', '每个关口单独设定。'],
    }

    function LedgerPanel({ s }) {
      const state = s.state
      const batches = state.batches ?? []
      const budget = state.budget
      return h(
        'div',
        { className: 'nf-panel' },
        h('h4', null, '台账'),
        h('div', { className: 'nf-kv' }, h('span', null, '创作方式'), h('b', null, (MODE_TEXT[state.mode] ?? MODE_TEXT.auto)[0])),
        h('div', { className: 'nf-kv' }, h('span', null, '已定稿'), h('b', null, state.totalChapters > 0 ? `${state.finalized} / ${state.totalChapters} 章` : `${state.finalized} 章`)),
        h('div', { className: 'nf-kv' }, h('span', null, '前情摘要'), h('b', null, state.rolling ? `覆盖到第 ${state.rolling} 章` : '尚未生成')),
        h('div', { className: 'nf-kv' }, h('span', null, '批次'), h('b', null, batches.length ? batches.slice(-4).map(b => `${b.id.replace('batch-', 'B')} ${b.done}/${b.total}`).join(' · ') : '—')),
        h('div', { className: 'nf-kv' }, h('span', null, '每章目标'), h('b', null, `${state.chapterWords} 字`)),
        h('div', { className: 'nf-kv' }, h('span', null, '写作模型'), h('b', null, state.models?.writer || (s.models?.default ? `${s.models.default.provider}/${s.models.default.model}` : '跟随 DSH'))),
        state.estimate?.known && state.estimate.remainingChapters > 0
          ? h(
              'div',
              { className: 'nf-kv' },
              h('span', null, '预计还要'),
              h(
                'b',
                null,
                `${state.estimate.callsRemaining} 次 · 约 ${Math.round(state.estimate.tokensRemaining / 1000)}k tok`,
              ),
            )
          : null,
        h(
          'div',
          { className: 'nf-kv' },
          h('span', null, '模型调用'),
          h(
            'b',
            null,
            budget && budget.max > 0
              ? `${budget.used} / ${budget.max} 次`
              : s.usage?.totals
                ? `${s.usage.totals.calls} 次 · ${s.usage.totals.tokensIn + s.usage.totals.tokensOut} tok`
                : '—',
          ),
        ),
        budget && budget.max > 0
          ? h(
              'div',
              { className: 'nf-budgetbar', 'aria-hidden': 'true' },
              h('span', { style: { width: `${Math.min(100, Math.round((Number(budget.used) / Number(budget.max)) * 100))}%` } }),
            )
          : null,
      )
    }

    /** 蓝图入口：故事核、总纲、章位表、世界、地图，各一行，点了就进去看和改。 */
    function BlueprintCard({ s, stage }) {
      const state = s.state
      const parts = stage.parts ?? {}
      const cards = state.cards ?? {}
      const count = Object.values(cards).reduce((sum, value) => sum + Number(value || 0), 0)
      const row = (tab, label, ready, detail) =>
        h(
          'button',
          {
            key: tab,
            type: 'button',
            className: 'nf-linkrow',
            'data-nf-action': `blueprint-${tab}`,
            onClick: () => void navigate({ name: 'blueprint', book: state.dir, tab }),
          },
          h('span', { className: `nf-tick${ready ? ' on' : ''}`, 'aria-hidden': true }, ready ? '✓' : ''),
          h('span', { className: 'nf-linkrow-name' }, label),
          h('span', { className: 'nf-linkrow-detail' }, detail),
          h('span', { className: 'nf-linkrow-go', 'aria-hidden': true }, '›'),
        )
      return h(
        'div',
        { className: 'nf-panel' },
        h('h4', null, '蓝图'),
        state.logline ? h('div', { className: 'nf-logline' }, state.logline) : null,
        row('core', '故事核', Boolean(parts.idea), parts.idea ? '主题、主角、结局' : '还没定'),
        row('master', '总纲', Boolean(parts.master), parts.master ? '三幕走向' : '还没写'),
        row('arc', '章位表', Boolean(parts.arc), parts.arc ? `全书 ${state.totalChapters} 章怎么走` : '还没排'),
        row('world', '世界', Boolean(parts.world), count > 0 ? `人物 ${cards.characters ?? 0} · 势力 ${cards.factions ?? 0} · 地点 ${cards.locations ?? 0}` : '还没有设定'),
        row('map', '地图', (cards.locations ?? 0) > 0, '势力版图与路程'),
        row('memory', '记事', (state.finalized ?? 0) > 0, '全书前情与设定变更'),
      )
    }

    /** 转向要求：「接下来我想…」，下一批章纲会采纳。 */
    function SteerBox({ s }) {
      const [text, setText] = React.useState('')
      const state = s.state
      const items = state.steer ?? []
      const open = items.map((item, index) => ({ ...item, index })).filter(item => !item.done)
      const add = async () => {
        const value = text.trim()
        if (value.length === 0) return
        const result = await save('/steer', { book: state.dir, text: value })
        if (result) {
          setText('')
          await refreshState().catch(() => {})
        }
      }
      return h(
        'div',
        { className: 'nf-panel' },
        h('h4', null, '接下来我想'),
        h('div', { className: 'nf-hint' }, '写一句你希望剧情往哪走。规划下一批章纲时会照着安排。'),
        h(
          'div',
          { className: 'nf-inline' },
          h('input', {
            className: 'nf-input',
            value: text,
            placeholder: '例如：让顾九提前暴露',
            'aria-label': '转向要求',
            'data-nf-input': 'steer',
            onChange: event => setText(event.target.value),
            onKeyDown: event => {
              if (event.key === 'Enter') void add()
            },
          }),
          h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'steer-add', disabled: text.trim().length === 0, onClick: () => void add() }, '记下'),
        ),
        open.length > 0
          ? h(
              'ul',
              { className: 'nf-plainlist' },
              open.map(item =>
                h(
                  'li',
                  { key: item.index },
                  h('span', null, item.text),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'nf-ghost',
                      title: '不要这一条了',
                      onClick: async () => {
                        const result = await save('/steer', { book: state.dir, remove: item.index })
                        if (result) await refreshState().catch(() => {})
                      },
                    },
                    '删掉',
                  ),
                ),
              ),
            )
          : null,
      )
    }

    /* ---------------------------------------------------------- 待确认箱 */

    /** 「3 分钟前」：让你知道这一条是刚提的还是放了半天。 */
    function agoText(at) {
      const minutes = Math.floor((Date.now() - Number(at)) / 60000)
      if (!Number.isFinite(minutes) || minutes < 1) return '刚刚'
      if (minutes < 60) return `${minutes} 分钟前`
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return `${hours} 小时前`
      return `${Math.floor(hours / 24)} 天前`
    }

    /** 待确认项对应去哪看。 */
    function pendingTarget(item, state) {
      if (item.gate === 'outline') return { label: '看总纲与章位表', go: () => void navigate({ name: 'blueprint', book: state.dir, tab: 'master' }) }
      if (item.gate === 'world') return { label: '看设定与地图', go: () => void navigate({ name: 'blueprint', book: state.dir, tab: 'world' }) }
      if (item.gate === 'finalize' && item.chapter) return { label: '读这一章', go: () => void openChapter(item.chapter) }
      if (item.gate === 'batch') {
        const batch = (state.batches ?? []).find(entry => entry.id === item.key)
        if (batch?.from) return { label: '看章纲', go: () => void openChapter(batch.from) }
      }
      if (item.gate === 'facts') return { label: '看设定变更', go: () => void navigate({ name: 'blueprint', book: state.dir, tab: 'memory' }) }
      return null
    }

    /** 采用 / 打回之后是否紧接着让流水线往下走。定稿和设定变更不自动续：作者可能想先读一读。 */
    const continuesAfter = gate => gate === 'outline' || gate === 'world' || gate === 'batch'

    function decide(item, decision, note = '') {
      const then = continuesAfter(item.gate) || (item.gate === 'finalize' && decision === 'reject') ? () => triggerNext() : undefined
      void runAction('approve', { id: item.id, decision, note }, then)
    }

    function PendingItem({ item, state, running, focused }) {
      const [rejecting, setRejecting] = React.useState(false)
      const [note, setNote] = React.useState('')
      const target = pendingTarget(item, state)
      const approveLabel = item.gate === 'finalize' ? '定稿' : continuesAfter(item.gate) ? '采用并继续' : '采用'
      return h(
        'div',
        { className: `nf-pend${focused ? ' focus' : ''}`, 'data-nf-pending': item.id },
        h(
          'div',
          { className: 'nf-pend-head' },
          h('span', { className: 'nf-pend-gate' }, item.gateLabel),
          h('span', { className: 'nf-pend-title' }, item.title),
          item.createdAt ? h('span', { className: 'nf-pend-age' }, agoText(item.createdAt)) : null,
        ),
        item.summary ? h('div', { className: 'nf-pend-sum' }, item.summary) : null,
        rejecting
          ? h(
              'div',
              { className: 'nf-pend-reject' },
              h('textarea', {
                className: 'nf-textarea',
                rows: 2,
                value: note,
                autoFocus: true,
                placeholder: item.gate === 'facts' ? '说说哪里不对（这些变更不会写回设定）' : '哪里不对、想怎么改？重做时会照着这句话来。',
                'aria-label': '修改意见',
                onChange: event => setNote(event.target.value),
              }),
              h(
                'div',
                { className: 'nf-pend-actions' },
                h('button', { type: 'button', className: 'nf-btn', disabled: running || note.trim().length === 0, 'data-nf-action': 'pending-reject-send', onClick: () => decide(item, 'reject', note.trim()) }, item.gate === 'facts' ? '不采用' : '打回重做'),
                h('button', { type: 'button', className: 'nf-ghost', onClick: () => setRejecting(false) }, '取消'),
              ),
            )
          : h(
              'div',
              { className: 'nf-pend-actions' },
              h('button', { type: 'button', className: 'nf-btn primary', disabled: running, 'data-nf-action': 'pending-approve', onClick: () => decide(item, 'approve') }, approveLabel),
              h('button', { type: 'button', className: 'nf-btn', disabled: running, 'data-nf-action': 'pending-reject', onClick: () => setRejecting(true) }, item.gate === 'facts' ? '不采用…' : '打回…'),
              target ? h('button', { type: 'button', className: 'nf-ghost', 'data-nf-action': 'pending-view', onClick: target.go }, target.label) : null,
            ),
      )
    }

    function PendingBox({ s }) {
      const state = s.state
      const items = state?.pending ?? []
      if (items.length === 0) return null
      const running = s.job?.status === 'running' || s.actionPending === true
      return h(
        'div',
        { className: 'nf-panel nf-pendbox', 'aria-live': 'polite' },
        h('h4', null, `等你确认 · ${items.length}`),
        h('div', { className: 'nf-hint' }, '可以先点进去看、直接改，改完再采用。'),
        items.map(item => h(PendingItem, { key: item.id, item, state, running, focused: s.focusPending === item.id })),
      )
    }

    /* ---------------------------------------------------------- 任务进度 */

    /** 「3 分 20 秒」这种写法：任务面板里给作者一个体感，比一个转圈强。 */
    function durationText(ms) {
      const total = Math.max(0, Math.round(ms / 1000))
      if (total < 60) return `${total} 秒`
      const minutes = Math.floor(total / 60)
      const seconds = total % 60
      if (minutes < 60) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`
      return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
    }

    function JobPanel({ job, s }) {
      // 点了「下一步」之后、服务端还没把 jobId 返回来的一小会儿：job 还是 null，
      // 但 running 已经是 true（actionPending）。以前这里直接读 job.steps，
      // 就抛 Cannot read properties of null (reading 'steps')，整页白掉。
      const live = job ?? { status: 'running', steps: [], label: '准备中', startedAt: Date.now() }
      const steps = live.steps ?? []
      const last = steps[steps.length - 1]
      // 每秒走一下：让「已用 2 分 10 秒」真的在走，作者知道它没死
      const [now, setNow] = React.useState(Date.now())
      React.useEffect(() => {
        if (live.status !== 'running') return undefined
        const timer = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(timer)
      }, [live.status, live.id])
      const elapsed = (live.finishedAt ?? now) - (live.startedAt ?? now)
      const estimate = s?.state?.estimate
      // 跑到第几章了：长任务跑几小时时，这是作者最想知道的一件事
      const finished = Number(s?.state?.finalized) || 0
      const goal = Number(s?.state?.totalChapters) || 0
      let progress = goal > 0 ? `第 ${finished} / ${goal} 章` : finished > 0 ? `已定稿 ${finished} 章` : ''
      if (live.action === 'minds-sync') {
        const mindSteps = steps.filter(step => step.step === 'minds' && step.chapter)
        const lastMind = mindSteps[mindSteps.length - 1]
        progress = lastMind ? `已整理到第 ${lastMind.chapter} / ${goal || lastMind.chapter} 章` : goal > 0 ? `准备整理 ${goal} 章` : '准备整理角色视界'
      }
      // 「这一次任务自己的速度」：已经定稿几章、用了多久。比拿调用次数外推靠谱。
      const finalizes = steps.filter(step => step.step === 'finalize' && step.ok !== false && step.chapter && Number(step.at) > 0)
      const remaining = Number(estimate?.remainingChapters ?? 0)
      const guessable = live.action === 'autopilot' || live.action === 'write'
      // 至少定稿过两章才有「章与章之间的间隔」；拿第一章（含搭蓝图、规划）外推会吓人
      const perChapter = finalizes.length >= 2 ? (finalizes[finalizes.length - 1].at - finalizes[0].at) / (finalizes.length - 1) : 0
      const eta = guessable && perChapter > 0 && remaining > 0 ? perChapter * remaining : 0
      return h(
        'div',
        { className: 'nf-job' },
        h(
          'div',
          { className: 'nf-job-title', role: 'status', 'aria-live': 'polite' },
          h('span', { className: 'nf-dot', 'aria-hidden': 'true' }),
          job?.cancelling ? '正在停下…' : `正在${live.label ?? '写'}`,
          last ? h('b', null, `：${stepLine(last)}`) : null,
          h(
            'button',
            { type: 'button', className: 'nf-ghost nf-job-cancel', 'data-nf-action': 'cancel-job', disabled: Boolean(live.cancelling), onClick: () => void cancelJob() },
            '停下',
          ),
        ),
        steps.length > 1 ? h('ul', { className: 'nf-steps', 'aria-label': '最近的进度' }, steps.slice(-6).map((step, index) => h('li', { key: index }, stepLine(step)))) : null,
        // 这一行每秒都在变（已用多久）。放进 live region 会把读屏用户淹掉，所以留在外面，按需读。
        h(
          'div',
          { className: 'nf-job-foot' },
          elapsed > 3000 ? `已用 ${durationText(elapsed)}。` : null,
          progress ? `${progress}。` : null,
          eta > 0 ? `按这个速度，剩下的 ${remaining} 章大约还要 ${durationText(eta)}（估算，会随审校结果变）。` : null,
          '可以离开这个页面，任务不会中断。停下以后，已经写好的部分都留着。',
        ),
      )
    }

    const PHASE_TEXT = { foundation: '搭蓝图', plan: '规划章纲', write: '写正文', review: '审校', finalize: '定稿', budget: '调用上限' }

    function JobDone({ job }) {
      if (job.status === 'cancelled') return h('div', { className: 'nf-note' }, job.error || '已停下。已经写好的部分都留着。')
      if (job.status === 'error') return h('div', { className: 'nf-err', role: 'alert' }, job.busy ? job.error : `没做成：${job.error}`)
      const r = job.result
      if (!r) return null
      const lines = []
      let tone = 'ok'
      const explain = result => {
        if (result.blocked) {
          tone = 'warn'
          const where = `${PHASE_TEXT[result.blocked.phase] ?? result.blocked.phase}${result.blocked.chapter ? `（第 ${result.blocked.chapter} 章）` : ''}`
          lines.push(`停在${where}：${(result.blocked.reasons ?? [result.blocked.message]).filter(Boolean).join('；')}`)
        } else if (result.paused) {
          tone = 'wait'
          lines.push(`停下来等你：${result.paused.title ?? '有一项需要确认'}。${result.paused.message ?? ''}`)
        }
      }
      if (job.action === 'autopilot') {
        if (r.wrote > 0) lines.push(`本次定稿 ${r.wrote} 章，全书 ${r.finalizedTotal}${r.totalChapters ? ` / ${r.totalChapters}` : ''} 章。`)
        if (r.complete) lines.push('全书完本，可以导出了。')
        else if (r.stoppedAt > 0) lines.push(`按你的要求停在第 ${r.stoppedAt} 章。再点「全部写完」会接着写。`)
        explain(r)
        if (lines.length === 0) lines.push('这一步做完了。')
      } else if (job.action === 'foundation') {
        if (r.ready) lines.push('蓝图已齐，可以开始写第一章。')
        explain(r)
      } else if (job.action === 'write') {
        lines.push(`第 ${r.chapter} 章已写 ${r.words} 字（${r.version}）。下一步：审校。`)
      } else if (job.action === 'review') {
        lines.push(`第 ${r.chapter} 章审校：${r.overall === 'pass' ? '通过' : r.overall === 'warn' ? '通过，有几条提醒' : '没有通过'}${r.issues > 0 ? `，${r.issues} 条意见` : ''}。`)
        if (r.overall === 'blocked') tone = 'warn'
      } else if (job.action === 'revise') {
        if (r.ok) {
          const sizing = r.sizing ? `，${r.sizing}` : ''
          const over = r.overTargetAfter && r.idealMax ? ` 仍超目标上限 ${r.idealMax} 字（超出 ${r.overBy ?? Math.max(0, Number(r.words) - Number(r.idealMax))} 字），可再精简。` : ''
          lines.push(`第 ${r.chapter} 章返修完成（${r.version}）${sizing}，重审${r.review === 'blocked' ? '仍未通过' : '通过'}。${over}`)
          if (r.overTargetAfter) tone = 'warn'
        }
        else {
          tone = 'warn'
          lines.push(`第 ${r.chapter} 章没有返修：${r.reason ?? ''}`)
        }
      } else if (job.action === 'finalize') {
        if (r.ok) lines.push(`第 ${r.chapter} 章已定稿。${r.done ? '全书完本。' : ''}`)
        else {
          tone = 'warn'
          lines.push(`第 ${r.chapter} 章还不能定稿：${(r.reasons ?? []).join('；')}`)
        }
      } else if (job.action === 'export') {
        const kind = r.format === 'epub' ? '电子书' : r.format === 'txt' ? '纯文本' : 'Markdown 文档'
        lines.push(`已导出 ${kind}：${r.chapters} 章 / ${r.words} 字，${r.path}`)
      } else if (job.action === 'approve') {
        const effect = r.effect ?? {}
        if (effect.finalized) lines.push(`第 ${effect.finalized} 章已定稿。${effect.done ? '全书完本。' : ''}`)
        else if (effect.finalized === false) {
          tone = 'warn'
          lines.push(`没能定稿：${(effect.reasons ?? []).join('；')}。再点一次「下一步」会重新审校。`)
        } else if (effect.applied !== undefined) lines.push(`${effect.applied} 处设定变更已写回卡片。`)
        else lines.push(r.decision === 'rejected' ? '已打回。' : '已确认。')
      } else if (job.action === 'review-batch') {
        lines.push(`审校了 ${r.reviewed} / ${r.total} 章。`)
      } else if (job.action === 'finalize-batch') {
        lines.push(`定稿了 ${r.finalized} / ${r.total} 章。`)
        if (r.finalized < r.total) tone = 'warn'
      } else if (job.action === 'world') {
        lines.push(r.created > 0 ? `新生成 ${r.created} 张设定卡。` : '设定已经齐了。')
        for (const warning of r.warnings ?? []) lines.push(warning)
      } else {
        lines.push(`${job.label ?? '这一步'}做完了。`)
      }
      const reveal = job.action === 'export' && r.file && job.book
        ? h(
            'div',
            { className: 'nf-job-foot' },
            h(
              'button',
              {
                type: 'button',
                className: 'nf-ghost',
                'data-nf-action': 'reveal-export',
                onClick: () => void post('/reveal', { book: job.book, file: r.file }).catch(error => set({ error: messageOf(error) })),
              },
              '在资源管理器里看一眼',
            ),
          )
        : null
      // 0.69：0.68 的超限提示说“可再精简”，这里给作者一个直达该章编辑页的入口，不自动改稿。
      const overTargetAction = job.action === 'revise' && r.ok && r.overTargetAfter && job.book
        ? h(
            'div',
            { className: 'nf-job-foot' },
            h(
              'button',
              {
                type: 'button',
                className: 'nf-ghost',
                'data-nf-action': 'revise-over-open-chapter',
                onClick: () => void navigate({ name: 'chapter', book: job.book, chapter: r.chapter }),
              },
              '去章节页再精简',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'nf-ghost',
                'data-nf-action': 'revise-trim-again',
                title: '按精简要求再返修一次，会消耗模型调用；旧版本保留，不自动定稿。',
                onClick: () => void runAction('revise', {
                  chapter: r.chapter,
                  autoFinalize: false,
                  instruction: `上一次返修后仍有 ${r.words ?? '?'} 字，超过目标 ${r.targetWords ?? '?'} 字（理想上限 ${r.idealMax ?? '?'} 字）。这次只做精简：删重复解释、套语、重复动作与次要描写，保留章纲关键事件、必要交接、证据链线索/推断/结论与章末 close；不要新增情节或场景，不得重写全章。`,
                }),
              },
              '让墨阁再精简一次',
            ),
          )
        : null
      return h('div', { className: `nf-job nf-job-${tone}` }, h('div', { className: 'nf-job-title' }, tone === 'ok' ? '✓ ' : '', lines.join(' ')), reveal ?? overTargetAction)
    }

    /** 要留意：默认只给一行「哪几章有几处」，展开才看细节。 */
    function ImpactBox({ s }) {
      const impact = s.state?.impact
      if (!impact) return null
      const batches = impact.staleBatches ?? []
      const reviews = impact.staleReviews ?? []
      const dangling = impact.danglingRefs ?? []
      if (batches.length === 0 && reviews.length === 0 && dangling.length === 0) return null
      return h(
        'div',
        { className: 'nf-panel', 'data-nf-action': 'impact-summary' },
        h('h4', null, '要处理'),
        batches.length > 0
          ? h(
              'div',
              { className: 'nf-impact-row', 'data-nf-action': 'impact-batches' },
              h(
                'div',
                null,
                h('b', null, `${batches.length} 个未写批次的上游已变`),
                h('div', { className: 'nf-hint', style: { margin: 0 } }, `批次 ${batches.slice(0, 4).map(item => item.id).join('、')}${batches.length > 4 ? ' 等' : ''}：总纲 / 章位表改过了，旧章纲可能还照着旧走向。`),
              ),
              h('button', { type: 'button', className: 'nf-sec-link', onClick: () => void navigate({ name: 'blueprint', book: s.state.dir, tab: 'arc' }) }, '去章位表'),
            )
          : null,
        reviews.length > 0
          ? h(
              'div',
              { className: 'nf-impact-row', 'data-nf-action': 'impact-reviews' },
              h('div', null, h('b', null, `${reviews.length} 份未定稿审校按旧口径做的`), h('div', { className: 'nf-hint', style: { margin: 0 } }, `第 ${reviews.slice(0, 8).join('、')}${reviews.length > 8 ? ' 等' : ''} 章：长期要求 / 审校口径改过，定稿前需要重审。`)),
              h('button', { type: 'button', className: 'nf-sec-link', onClick: () => void openChapter(reviews[0]) }, `看第 ${reviews[0]} 章`),
            )
          : null,
        dangling.length > 0
          ? h(
              'div',
              { className: 'nf-impact-row', 'data-nf-action': 'impact-dangling' },
              h('div', null, h('b', null, `${dangling.length} 个断引用`), h('div', { className: 'nf-hint', style: { margin: 0 } }, `章纲 / 批次卡里有指向不存在卡片的 id：${dangling.slice(0, 3).map(item => item.id).join('、')}${dangling.length > 3 ? ' 等' : ''}。`)),
              h('button', { type: 'button', className: 'nf-sec-link', onClick: () => void navigate({ name: 'blueprint', book: s.state.dir, tab: 'world' }) }, '去设定'),
            )
          : null,
      )
    }

    function Findings({ s }) {
      // 默认折叠；state 里给了 findingsOpen 就展开（预览与测试能看展开态）
      const [open, setOpen] = React.useState(s.state?.findingsOpen === true)
      const findings = s.state.health.findings ?? []
      const weight = item => (item.severity === 'block' ? 2 : item.severity === 'warn' ? 1 : 0)
      // 折叠时也要给一句「到底什么事」：挑最重的那条
      const lead = [...findings].sort((a, b) => weight(b) - weight(a))[0] ?? null
      // 计数用服务端全量统计；旧 fixture 没有 counts 时退回按明细数。
      const counts = s.state.health.counts
      const actionable = Number.isFinite(counts?.actionable) ? counts.actionable : findings.filter(item => weight(item) > 0).length
      const references = Number.isFinite(counts?.info) ? counts.info : findings.filter(item => weight(item) === 0).length
      const healthTitle =
        actionable > 0
          ? `要留意 ${actionable}${references > 0 ? ` · 另有 ${references} 条参考` : ''}`
          : references > 0
            ? `没有要修的 · ${references} 条参考`
            : '要留意 0'

      const grouped = new Map()
      for (const item of findings) {
        const key = item.chapter ?? 0
        const entry = grouped.get(key) ?? { chapter: key, count: 0, level: 0 }
        entry.count += 1
        entry.level = Math.max(entry.level, weight(item))
        grouped.set(key, entry)
      }
      const chips = [...grouped.values()]
        .sort((a, b) => (a.chapter || 999) - (b.chapter || 999))
        .slice(0, 7)
        .map(entry =>
          h(
            'span',
            { key: entry.chapter, className: `nf-chip${entry.level >= 1 ? ' warn' : ''}` },
            `${entry.chapter ? `第 ${entry.chapter} 章` : '全书'} ${entry.count}`,
          ),
        )

      return h(
        'div',
        { className: 'nf-block' },
        h(
          'div',
          { className: 'nf-sec-head' },
          h('div', { className: 'nf-sec-title' }, healthTitle),
          h(
            'button',
            { type: 'button', className: 'nf-sec-link', 'data-nf-action': 'findings', onClick: () => setOpen(!open) },
            open ? '收起' : '展开',
          ),
        ),
        !open
          ? h(
              React.Fragment,
              null,
              h('div', { className: 'nf-chips' }, chips),
              // 不展开也要让人知道「到底什么事」：挑最重的一条摘要
              lead ? h('div', { className: 'nf-note nf-find-lead' }, lead.hint ? `${lead.message}（${lead.hint}）` : lead.message) : null,
            )
          : findings.map((item, index) =>
              h(
                'div',
                { key: index, className: 'nf-find' },
                // 只用颜色表示轻重，色盲或没记住配色的人分不出；换成带字的徽章
                h(
                  'span',
                  { className: `nf-sev${item.severity === 'block' ? ' nf-sev-block' : item.severity === 'warn' ? ' nf-sev-warn' : ''}` },
                  FINDING_LABEL[item.severity] ?? FINDING_LABEL.info,
                ),
                h(
                  'span',
                  { className: 'nf-find-text' },
                  item.chapter ? h('em', null, `第 ${item.chapter} 章 · `) : null,
                  item.message,
                  // 展开看全部时，每条都该带上「怎么改」，而不是只有折叠态最重的那条有
                  item.hint ? h('span', { className: 'nf-find-hint' }, item.hint) : null,
                ),
                item.chapter
                  ? h('button', { type: 'button', className: 'nf-find-go', onClick: () => void openChapter(item.chapter) }, '看看')
                  : null,
              ),
            ),
      )
    }

    const FINDING_LABEL = { block: '必改', warn: '建议', info: '参考' }

    function ChapterList({ s }) {
      const chapters = s.state.chapters ?? []
      const writing = s.job?.status === 'running'
      const next = s.state.next
      const selecting = s.selecting === true
      const selected = s.selected ?? []
      const book = s.book ?? s.route.book
      /** 一次批量任务最多处理的章数（服务端同样校验；这里先说清楚，不让作者以为全选了）。 */
      const BATCH_LIMIT = 20
      // 240 章全平铺会把页面拉成一万像素，作者反而找不到"现在写到哪"。
      // 默认只显示当前章附近的一段，要全看再展开。
      const total = chapters.length
      const windowSize = 40
      const showAll = s.showAllChapters === true || selecting || total <= windowSize
      const anchor = Number(next) || 1
      const from = showAll ? 1 : Math.max(1, Math.min(total - windowSize + 1, anchor - 10))
      const to = showAll ? total : Math.min(total, from + windowSize - 1)
      const visible = showAll ? chapters : chapters.filter(chapter => chapter.n >= from && chapter.n <= to)
      const toggle = n => {
        if (selected.includes(n)) {
          set({ selected: selected.filter(item => item !== n) })
          return
        }
        if (selected.length >= BATCH_LIMIT) {
          set({ notice: `一次最多处理 ${BATCH_LIMIT} 章；先取消几章，或先处理这一批再选下一批。` })
          return
        }
        set({ selected: [...selected, n].sort((a, b) => a - b) })
      }
      const exitSelect = () => set({ selecting: false, selected: [] })

      // 全书检索：输入停顿一下再查，查的是正文 + 设定卡（服务端一次扫完）
      const query = s.search?.q ?? ''
      const result = s.search?.result ?? null
      const searching = !selecting && query.trim().length > 0
      React.useEffect(() => {
        if (!searching) return undefined
        const text = query.trim()
        let alive = true
        const timer = setTimeout(() => {
          api(`/search?book=${enc(book)}&q=${enc(text)}`)
            .then(data => {
              if (alive) set({ search: { q: query, loading: false, result: data, error: null } })
            })
            .catch(error => {
              if (alive) set({ search: { q: query, loading: false, result: null, error: messageOf(error) } })
            })
        }, 320)
        return () => {
          alive = false
          clearTimeout(timer)
        }
      }, [query, book, searching])

      const openCard = card => {
        const group = WORLD_GROUPS.find(entry => entry[2].includes(card.folder)) ?? WORLD_GROUPS[0]
        set({ cardSel: { group: group[0], id: card.id }, search: null })
        void navigate({ name: 'blueprint', book, tab: 'world' })
      }
      const hitRow = (key, title, body, note, onClick, attrs) =>
        h(
          'button',
          { key, type: 'button', className: 'nf-search-hit', onClick, ...attrs },
          h('span', { className: 'nf-search-hit-title' }, title, note ? h('span', { className: 'nf-search-hit-note' }, note) : null),
          body ? h('span', { className: 'nf-search-hit-body' }, body) : null,
        )

      const searchBox = h(
        'div',
        { className: 'nf-search' },
        h('input', {
          type: 'text',
          className: 'nf-search-input',
          placeholder: '搜正文、设定…（人名、地名、半句话都行）',
          value: query,
          'aria-label': '搜索正文与设定',
          'data-nf-search': '',
          onChange: event => {
            const value = event.target.value
            set({ search: value.trim().length === 0 ? null : { q: value, loading: true, result: s.search?.result ?? null, error: null } })
          },
        }),
        query
          ? h(
              'button',
              { type: 'button', className: 'nf-search-clear', 'aria-label': '清空搜索', 'data-nf-search-clear': '', onClick: () => set({ search: null }) },
              '×',
            )
          : null,
      )

      const results = s.search?.error
        ? h('div', { className: 'nf-err', role: 'alert' }, s.search.error)
        : !result
          ? h('div', { className: 'nf-hint', style: { padding: '10px 2px' } }, '正在找…')
          : result.chapters.length === 0 && result.cards.length === 0
            ? h(
                'div',
                { className: 'nf-empty' },
                `没有找到「${result.q}」。换个说法试试：人名、地名、或者你记得的那半句话。`,
              )
            : h(
                React.Fragment,
                null,
                result.chapters.length > 0 ? h('div', { className: 'nf-search-head' }, h('span', null, `正文 · ${result.chapters.length} 章`)) : null,
                result.chapters.map(item =>
                  hitRow(
                    `ch${item.n}`,
                    `第 ${item.n} 章${item.title ? ` · ${item.title}` : ''}`,
                    item.snippet,
                    `${item.hits} 处`,
                    () => void openChapter(item.n),
                    { 'data-nf-hit': `ch${item.n}` },
                  ),
                ),
                result.cards.length > 0 ? h('div', { className: 'nf-search-head' }, h('span', null, `设定 · ${result.cards.length} 张`)) : null,
                result.cards.map(item =>
                  hitRow(
                    item.id,
                    `${item.label} · ${item.name}`,
                    item.snippet,
                    item.pending ? '待补' : '',
                    () => openCard(item),
                    { 'data-nf-hit': item.id },
                  ),
                ),
                result.truncated
                  ? h('div', { className: 'nf-hint', style: { padding: '8px 2px' } }, '结果太多，只显示了前面的。写具体一点能收窄。')
                  : null,
              )

      return h(
        'div',
        { className: 'nf-block' },
        h(
          'div',
          { className: 'nf-sec-head' },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 12 } },
            h('div', { className: 'nf-sec-title' }, '章节'),
            h('span', { className: 'nf-sec-count' }, `共 ${chapters.length} 章 · 已定稿 ${s.state.finalized}`),
          ),
          selecting
            ? h('button', { type: 'button', className: 'nf-sec-link', 'data-nf-action': 'select-exit', onClick: exitSelect }, '退出选择')
            : h(
                'button',
                { type: 'button', className: 'nf-sec-link', title: '勾选多章，批量审校或定稿', 'data-nf-action': 'select-mode', onClick: () => set({ selecting: true, selected: [] }) },
                '选择',
              ),
        ),

        // 查找框：选择态里让位给批量操作
        selecting ? null : searchBox,

        // 选择态的批量工具栏（Esc 等同「退出选择」）
        selecting
          ? h(
              'div',
              { className: 'nf-batchbar' },
              h('span', { style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 550 } }, `已选 ${selected.length}`),
              chapters.length > BATCH_LIMIT
                ? h(
                    'span',
                    { className: 'nf-batchhint', 'data-nf-action': 'batch-limit-hint', 'aria-live': 'polite', style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } },
                    selected.length >= BATCH_LIMIT ? `已选满：一次最多 ${BATCH_LIMIT} 章` : `一次最多 ${BATCH_LIMIT} 章`,
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'nf-ghost',
                  'data-nf-action': 'select-all',
                  title: `最多选前 ${BATCH_LIMIT} 章；更多的章可以分几次处理。`,
                  disabled: selected.length >= Math.min(chapters.length, BATCH_LIMIT),
                  onClick: () => set({ selected: chapters.slice(0, BATCH_LIMIT).map(item => item.n) }),
                },
                '全选',
              ),
              h('button', { type: 'button', className: 'nf-ghost', 'data-nf-action': 'select-none', disabled: selected.length === 0, onClick: () => set({ selected: [] }) }, '清空'),
              h(
                'button',
                {
                  type: 'button',
                  className: 'nf-btn',
                  'data-nf-action': 'batch-review',
                  disabled: writing || selected.length === 0,
                  onClick: () => void runAction('review-batch', { list: selected }),
                },
                '批量审校',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'nf-btn',
                  'data-nf-action': 'batch-finalize',
                  disabled: writing || selected.length === 0,
                  onClick: () => void runAction('finalize-batch', { list: selected }),
                },
                '批量定稿',
              ),
            )
          : null,

        searching
          ? results
          : chapters.length === 0
          ? h('div', { className: 'nf-empty' }, '还没有章。点上面的按钮，墨阁会先规划一批章纲，再开始写。')
          : [
              showAll
                ? null
                : h(
                    'div',
                    { className: 'nf-note nf-morech', key: 'more' },
                    `共 ${total} 章 · 这里显示第 ${from}–${to} 章`,
                    h('button', { type: 'button', className: 'nf-ghost', 'data-nf-action': 'show-all-chapters', onClick: () => set({ showAllChapters: true }) }, '看全部'),
                  ),
              ...visible.map(chapter => {
              const status = STATUS[chapter.status] ?? STATUS.empty
              const isNext = chapter.n === next
              const picked = selected.includes(chapter.n)
              return h(
                'button',
                {
                  key: chapter.n,
                  type: 'button',
                  className: `nf-ch${isNext ? ' next' : ''}${selecting ? ' selecting' : ''}${picked ? ' sel' : ''} ${chapter.status}`,
                  'data-nf-row': String(chapter.n),
                  onClick: () => (selecting ? toggle(chapter.n) : void openChapter(chapter.n)),
                },
                selecting
                  ? h('span', { className: `nf-ch-check${picked ? ' on' : ''}`, 'aria-hidden': true }, picked ? '✓' : '')
                  : h('span', { className: 'nf-ch-bar', style: { background: isNext ? 'var(--nf-ink)' : status.color } }),
                h('span', { className: 'nf-ch-idx' }, pad(chapter.n)),
                h(
                  'span',
                  { className: 'nf-ch-name' },
                  chapter.title || '（未命名）',
                  isNext ? h('span', { className: 'nf-ch-tag' }, '待写') : null,
                ),
                h('span', { className: 'nf-ch-state' }, `${chapter.changed ? '定稿 · 有修改' : status.label}${chapter.words > 0 ? ` · ${chapter.words} 字` : ''}`),
              )
            }),
            ]
      )
    }

    /* ---------------------------------------------------------- 版本对比 */

    /** 行级 LCS 差异。太长就不逐行比了（几十万字逐行比会卡住界面）。 */
    function diffLines(a, b) {
      const left = String(a ?? '').replace(/\r\n/g, '\n').split('\n')
      const right = String(b ?? '').replace(/\r\n/g, '\n').split('\n')
      const LIMIT = 1200
      if (left.length > LIMIT || right.length > LIMIT) return [{ type: 'same', text: `（两版都太长，逐行对比省略：${left.length} 行 vs ${right.length} 行）` }]
      // dp[i][j] = 前 i 行 / 前 j 行的最长公共子序列长度
      const rows = left.length + 1
      const cols = right.length + 1
      const dp = Array.from({ length: rows }, () => new Uint16Array(cols))
      for (let i = left.length - 1; i >= 0; i -= 1) {
        for (let j = right.length - 1; j >= 0; j -= 1) {
          dp[i][j] = left[i] === right[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
        }
      }
      const out = []
      let i = 0
      let j = 0
      while (i < left.length && j < right.length) {
        if (left[i] === right[j]) {
          out.push({ type: 'same', text: left[i] })
          i += 1
          j += 1
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          out.push({ type: 'del', text: left[i] })
          i += 1
        } else {
          out.push({ type: 'add', text: right[j] })
          j += 1
        }
      }
      while (i < left.length) {
        out.push({ type: 'del', text: left[i] })
        i += 1
      }
      while (j < right.length) {
        out.push({ type: 'add', text: right[j] })
        j += 1
      }
      return out
    }

    /**
     * 版本面板：列出这一章的所有版本，点一版看「和现在差在哪」，
     * 想从这一版继续写就「回到这一版」（存成一个新版本，旧的都留着）。
     */
    function VersionPanel({ s, book, chapter }) {
      const [open, setOpen] = React.useState(false)
      const [list, setList] = React.useState(null)
      const [picked, setPicked] = React.useState(null)
      const [diff, setDiff] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const running = s.job?.status === 'running' || s.actionPending === true

      const load = async () => {
        try {
          setList(await api(`/versions?book=${enc(book)}&n=${chapter.n}`))
        } catch (error) {
          set({ error: messageOf(error) })
        }
      }
      const compare = async id => {
        if (picked === id) {
          setPicked(null)
          setDiff(null)
          return
        }
        setPicked(id)
        setDiff(null)
        try {
          const [mine, current] = await Promise.all([
            api(`/version?book=${enc(book)}&n=${chapter.n}&v=${enc(id)}`),
            api(`/version?book=${enc(book)}&n=${chapter.n}&v=${enc(list?.current || 'main')}`),
          ])
          setDiff(diffLines(mine.text ?? '', current.text ?? ''))
        } catch (error) {
          set({ error: messageOf(error) })
        }
      }
      const restore = async id => {
        if (busy) return
        setBusy(true)
        try {
          const source = await api(`/version?book=${enc(book)}&n=${chapter.n}&v=${enc(id)}`)
          const result = await save(
            '/draft',
            { book, n: chapter.n, text: source.text ?? '', baseVersion: chapter.baseVersion ?? '' },
            async () => {
              await Promise.all([loadChapter(chapter.n), refreshState().catch(() => {})])
              await load()
            },
            async () => {
              await Promise.all([loadChapter(chapter.n), refreshState().catch(() => {})])
              await load()
              set({ notice: '已载入磁盘上的最新版本；你刚才的修改没有保存。' })
            },
          )
          if (result) {
            set({ notice: `用 ${id} 了（存成新版本 ${result.version}），接着按这一版审校。`, dirty: false })
            // 抽卡的下一步就是「让它成为当前版本 → 审校 → 定稿」：顺手接上审校
            void runAction('review', { chapter: chapter.n }, () => void load())
          }
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { className: 'nf-versions' },
        h(
          'div',
          { className: 'nf-sec-head' },
          h('div', { className: 'nf-sec-title' }, `版本${list ? ` · ${list.versions.length}` : ''}`),
          h(
            'button',
            {
              type: 'button',
              className: 'nf-sec-link',
              'data-nf-action': 'versions',
              onClick: () => {
                const next = !open
                setOpen(next)
                if (next && !list) void load()
              },
            },
            open ? '收起' : '看历史版本',
          ),
        ),
        open
          ? h(
              React.Fragment,
              null,
              !list
                ? h('div', { className: 'nf-hint' }, '正在读版本…')
                : h(
                    'div',
                    { className: 'nf-vlist' },
                    list.versions.map(item =>
                      h(
                        'div',
                        { key: item.id, className: `nf-vrow${picked === item.id ? ' on' : ''}` },
                        h('span', { className: 'nf-vid' }, item.id),
                        h('span', { className: 'nf-vmeta' }, `${item.words} 字 · ${item.source || '草稿'}${item.current ? ' · 当前' : ''}${item.adopted ? ' · 已采用' : ''}`),
                        h(
                          'span',
                          { className: 'nf-vacts' },
                          h('button', { type: 'button', className: 'nf-ghost', 'data-nf-action': 'version-diff', onClick: () => void compare(item.id) }, picked === item.id ? '收起' : '对比'),
                          !item.current && !running
                            ? h('button', { type: 'button', className: 'nf-ghost', 'data-nf-action': 'version-restore', disabled: busy, title: '把这一版变成当前版本，并接着审校', onClick: () => void restore(item.id) }, '用这一版')
                            : null,
                        ),
                      ),
                    ),
                  ),
              diff
                ? h(
                    'div',
                    { className: 'nf-diff', role: 'region', 'aria-label': '版本对比' },
                    h('div', { className: 'nf-hint', style: { margin: '0 0 6px' } }, `和当前版本（${list?.current || '当前'}）相比：`,
                      h('span', { className: 'nf-diff-legend' }, h('b', { className: 'del' }, '− 只有这一版'), h('b', { className: 'add' }, '+ 只有当前版本'))),
                    diff.map((line, index) =>
                      h('div', { key: index, className: `nf-diff-line ${line.type}` }, line.text.length > 0 ? line.text : ' '),
                    ),
                  )
                : null,
            )
          : null,
      )
    }

    const SEVERITY_TEXT = { block: '必须改', warn: '建议改', nit: '小瑕疵' }

    /** 最近一次审校的意见。审的不是当前这一版时，明说它已经过期。 */
    function ReviewPanel({ review, s, chapter }) {
      // 勾选状态按「章 + 稿子指纹」记：换了版本就重新全选，不会把旧选择带到新稿上
      const key = `${chapter?.n ?? 0}:${review?.text_hash ?? ''}`
      const [picked, setPicked] = React.useState(null)
      if (!review) return null
      if (!review.fresh) {
        return h('div', { className: 'nf-note' }, '稿子在上次审校之后改过了，之前的审校意见不再作数。定稿之前需要重新审校。')
      }
      const issues = (review.issues ?? []).filter(item => item.severity !== 'nit')
      const nits = (review.issues ?? []).filter(item => item.severity === 'nit')
      const verdict = review.overall === 'pass' ? '审校通过' : review.overall === 'warn' ? '审校通过，有几条提醒' : '审校没有通过'
      // 默认全选；取消勾选就只改剩下的
      const chosen = picked && picked.key === key ? picked.list : issues.map((item, index) => index)
      const toggle = index => {
        const next = chosen.includes(index) ? chosen.filter(item => item !== index) : [...chosen, index].sort((a, b) => a - b)
        setPicked({ key, list: next })
      }
      const running = s?.job?.status === 'running' || s?.actionPending === true
      return h(
        'div',
        { className: `nf-review${review.overall === 'blocked' ? ' blocked' : ''}` },
        h('div', { className: 'nf-review-head' }, verdict),
        issues.length > 0
          ? h(
              'ul',
              { className: 'nf-review-list' },
              issues.map((item, index) =>
                h(
                  'li',
                  { key: index, className: `nf-review-item${chosen.includes(index) ? ' on' : ''}` },
                  // 只有一条意见时不显示勾选框，但位置留着，布局不会跳
                  h('input', {
                    type: 'checkbox',
                    className: 'nf-review-check',
                    checked: issues.length > 1 ? chosen.includes(index) : true,
                    disabled: issues.length <= 1,
                    style: issues.length > 1 ? undefined : { visibility: 'hidden' },
                    'aria-label': `第 ${index + 1} 条要不要改`,
                    onChange: () => toggle(index),
                  }),
                  h(
                    'span',
                    { className: 'nf-review-body' },
                    h('span', { className: `nf-sev nf-sev-${item.severity}` }, SEVERITY_TEXT[item.severity] ?? item.severity),
                    item.where ? h('span', { className: 'nf-quoted' }, `「${item.where}」`) : null,
                    h('span', { className: 'nf-review-text' }, item.problem),
                    item.fix ? h('span', { className: 'nf-review-fix' }, `改法：${item.fix}`) : null,
                  ),
                ),
              ),
            )
          : null,
        issues.length > 1
          ? h(
              'div',
              { className: 'nf-review-foot' },
              h('span', { className: 'nf-hint', style: { margin: 0 } }, `勾了 ${chosen.length} / ${issues.length} 条`),
              h(
                'button',
                {
                  type: 'button',
                  className: 'nf-btn accent',
                  'data-nf-action': 'revise-picked',
                  disabled: running || chosen.length === 0,
                  title: chosen.length === issues.length ? '全部都要改' : '只改勾中的这几条，其余保持原样',
                  onClick: () => void runAction('revise', { chapter: chapter.n, autoFinalize: false, picked: chosen }),
                },
                `按勾选的 ${chosen.length} 条返修`,
              ),
            )
          : null,
        (review.highlights ?? []).length > 0 ? h('div', { className: 'nf-review-good' }, `写得好的地方：${review.highlights.join('；')}`) : null,
        // 小瑕疵不列出（免得挤占视线），但不能让作者以为审校只报了这些
        nits.length > 0 ? h('div', { className: 'nf-hint' }, `另有 ${nits.length} 条小瑕疵没列出（不影响定稿）`) : null,
      )
    }

    /** 章内编辑：作者自己写或改。保存 = 存成新版本，不直接动定稿。 */
    /**
     * 改章纲：作者能拿主意的项——梗概、戏剧契约四句、节拍、场面类型、证据链、
     * 开场/收束接缝；资源引用 uses/plants/resolves 不在这里改（牵扯整条链）。
     */
    function OutlineEditor({ book, chapter, onDone }) {
      const outline = chapter?.outline ?? {}
      const [form, setForm] = React.useState({
        summary: outline.summary ?? '',
        goal: outline.goal ?? '',
        opposition: outline.opposition ?? '',
        turn: outline.turn ?? '',
        cost: outline.cost ?? '',
        seam_open: outline.seam_open ?? '',
        seam_close: outline.seam_close ?? '',
        beats: (Array.isArray(outline.beats) ? outline.beats : []).join('\n'),
        scene_types: Array.isArray(outline.scene_types) ? outline.scene_types.join(' / ') : '',
        evidence_chain: (Array.isArray(outline.evidence_chain) ? outline.evidence_chain : [])
          .map(item => `线索：${item?.clue ?? ''} → 推断：${item?.inference ?? ''} → 结论：${item?.conclusion ?? ''}`)
          .join('\n'),
      })
      const [busy, setBusy] = React.useState(false)
      const [aiBusy, setAiBusy] = React.useState(false)
      const [aiError, setAiError] = React.useState('')
      const [aiInstruction, setAiInstruction] = React.useState('')
      const [proposal, setProposal] = React.useState(null)
      const [proposalWarning, setProposalWarning] = React.useState('')
      // previewId = 只展示、尚未填进表单的预览提案；appliedIds = 已填进表单但还没保存成功的提案。
      const [previewId, setPreviewId] = React.useState('')
      const [appliedIds, setAppliedIds] = React.useState([])
      const pendingRef = React.useRef(new Map())
      const mountedRef = React.useRef(true)
      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          // 卸载/换章：这个实例经手、尚未保存的提案（含未采用的预览）当场 reject；owner 用发起时的书。
          mountedRef.current = false
          const entries = [...pendingRef.current.entries()]
          pendingRef.current.clear()
          for (const [id, owner] of entries) void settleProposal(owner, id, 'reject')
        }
      }, [])
      const outlineKeys = ['summary', 'goal', 'opposition', 'turn', 'cost']
      const change = key => event => {
        setForm(current => ({ ...current, [key]: event.target.value }))
        if (!store.dirty) set({ dirty: true })
      }
      const draft = async () => {
        if (aiBusy || busy) return
        const previous = previewId
        const requestBook = book
        setAiBusy(true)
        setAiError('')
        setProposalWarning('')
        try {
          if (previous) {
            const owner = pendingRef.current.get(previous) ?? requestBook
            pendingRef.current.delete(previous)
            await settleProposal(owner, previous, 'reject')
            if (!mountedRef.current) return
            setPreviewId('')
          }
          setProposal(null)
          const data = await post('/ai/assist', { book: requestBook, mode: 'outline-draft', chapter: chapter.n, instruction: aiInstruction.trim() })
          const newId = data?.proposalId ? String(data.proposalId) : ''
          if (!mountedRef.current) {
            if (newId) void settleProposal(requestBook, newId, 'reject')
            return
          }
          if (!data?.fields) throw new Error('墨阁这次没有给出章纲，再试一次。')
          setProposalWarning(String(data?.capacityWarning ?? '').trim())
          if (newId) {
            pendingRef.current.set(newId, requestBook)
            setPreviewId(newId)
          }
          setProposal(data.fields)
        } catch (failure) {
          if (mountedRef.current) setAiError(messageOf(failure))
        } finally {
          if (mountedRef.current) setAiBusy(false)
        }
      }
      const applyProposal = fillOnly => {
        if (!proposal) return
        setForm(current => {
          const next = { ...current }
          for (const key of outlineKeys) if (!fillOnly || String(current[key] ?? '').trim().length === 0) next[key] = proposal[key] ?? current[key]
          for (const key of ['seam_open', 'seam_close']) {
            if (typeof proposal[key] === 'string' && proposal[key].trim().length > 0 && (!fillOnly || String(current[key] ?? '').trim().length === 0)) next[key] = proposal[key]
          }
          if (Array.isArray(proposal.beats) && proposal.beats.length > 0 && (!fillOnly || !String(current.beats ?? '').trim())) next.beats = proposal.beats.join('\n')
          if (Array.isArray(proposal.scene_types) && proposal.scene_types.length > 0 && (!fillOnly || !String(current.scene_types ?? '').trim())) next.scene_types = proposal.scene_types.join(' / ')
          if (Array.isArray(proposal.evidence_chain) && proposal.evidence_chain.length > 0 && (!fillOnly || !String(current.evidence_chain ?? '').trim())) {
            next.evidence_chain = proposal.evidence_chain.map(item => `线索：${item?.clue ?? ''} → 推断：${item?.inference ?? ''} → 结论：${item?.conclusion ?? ''}`).join('\n')
          }
          return next
        })
        const id = previewId
        if (id) setAppliedIds(list => (list.includes(id) ? list : [...list, id]))
        setPreviewId('')
        setProposal(null)
        if (!store.dirty) set({ dirty: true })
        set({ notice: `已填入表单；改好后点「保存章纲」才会写入。${proposalWarning ? ` 容量提醒：${proposalWarning}` : ''}` })
      }
      const discardProposal = async () => {
        const id = previewId
        const owner = id ? pendingRef.current.get(id) ?? book : ''
        setProposal(null)
        setPreviewId('')
        setProposalWarning('')
        if (id) {
          pendingRef.current.delete(id)
          await settleProposal(owner, id, 'reject')
        }
      }
      const save = async () => {
        setBusy(true)
        try {
          const saved = await post('/outline', { book, n: chapter.n, ...form })
          const capacityWarning = String(saved?.capacityWarning ?? '').trim()
          // 只有「真正填进表单并随这次保存写盘」的提案才 adopt；未采用的预览当场 reject。
          const adopted = []
          for (const id of appliedIds) {
            if (!pendingRef.current.has(id)) continue
            const owner = pendingRef.current.get(id) ?? book
            pendingRef.current.delete(id)
            adopted.push(await settleProposal(owner, id, 'adopt'))
          }
          const unconsumed = previewId
          const unconsumedOwner = unconsumed ? pendingRef.current.get(unconsumed) ?? book : ''
          if (unconsumed && pendingRef.current.has(unconsumed)) {
            pendingRef.current.delete(unconsumed)
            if (!appliedIds.includes(unconsumed)) await settleProposal(unconsumedOwner, unconsumed, 'reject')
          }
          setAppliedIds([])
          setPreviewId('')
          setProposal(null)
          setProposalWarning('')
          const missed = adopted.filter(item => !item.ok && !item.skipped).length
          if (store.dirty) set({ dirty: false })
          set({
            notice: `第 ${chapter.n} 章的章纲已更新。${missed ? `（有 ${missed} 条 AI 提案状态没记上，不影响已保存的章纲。）` : ''}${capacityWarning ? `容量提醒：${capacityWarning}` : ''}`,
          })
          onDone()
        } catch (error) {
          set({ error: messageOf(error) })
          setBusy(false)
        }
      }
      const cancelEdit = () =>
        guarded(() => {
          const entries = [...pendingRef.current.entries()]
          pendingRef.current.clear()
          setAppliedIds([])
          setPreviewId('')
          setProposal(null)
          for (const [id, owner] of entries) void settleProposal(owner, id, 'reject')
          onDone()
        })
      const field = (key, label, placeholder) =>
        h(
          'div',
          { className: 'nf-field' },
          h('label', { htmlFor: `nf-outline-${key}` }, label),
          h('input', { id: `nf-outline-${key}`, value: form[key], placeholder, onChange: change(key) }),
        )
      return h(
        'div',
        { className: 'nf-outlineedit', 'data-nf-action': 'outline-form' },
        h('div', { className: 'nf-contract-title' }, '改章纲'),
        h('div', { className: 'nf-hint' }, '这四句是给写手与审校看的：目标要能在一章内完成或失败，阻碍要具体到人 / 限制 / 代价，转折要能定位到一个动作或一句发现，代价要真的付出点什么。'),
        h(
          'div',
          { className: 'nf-airow' },
          h('input', { value: aiInstruction, placeholder: '可选：想怎么改这一版？例如「更克制，转折用动作」', 'aria-label': '让墨阁改章纲的要求', onChange: event => setAiInstruction(event.target.value) }),
          h('button', { type: 'button', className: 'nf-btn secondary', 'data-nf-action': 'outline-ai', disabled: aiBusy || busy, onClick: () => void draft() }, aiBusy ? '墨阁在起稿…' : '让墨阁补一版'),
        ),
        aiError ? h('div', { className: 'nf-err', role: 'alert' }, aiError) : null,
        proposal
          ? h(
              'div',
              { className: 'nf-aipreview' },
              h('div', { className: 'nf-aipreview-title' }, '墨阁的建议（还没保存，你可以改）'),
              proposalWarning ? h('div', { className: 'nf-hint', role: 'status' }, `容量提醒：${proposalWarning}`) : null,
              outlineKeys.map(key =>
                h('div', { key, className: 'nf-aipreview-item' }, h('b', null, { summary: '梗概', goal: '目标', opposition: '阻碍', turn: '转折', cost: '代价' }[key]), h('p', null, proposal[key] || '（空）')),
              ),
              typeof proposal.seam_open === 'string' && proposal.seam_open.trim().length > 0
                ? h('div', { className: 'nf-aipreview-item' }, h('b', null, '开场接缝'), h('p', null, proposal.seam_open))
                : null,
              typeof proposal.seam_close === 'string' && proposal.seam_close.trim().length > 0
                ? h('div', { className: 'nf-aipreview-item' }, h('b', null, '收束接缝'), h('p', null, proposal.seam_close))
                : null,
              Array.isArray(proposal.beats) && proposal.beats.length > 0
                ? h('div', { className: 'nf-aipreview-item' }, h('b', null, '节拍'), h('p', null, proposal.beats.join(' ｜ ')))
                : null,
              Array.isArray(proposal.scene_types) && proposal.scene_types.length > 0
                ? h('div', { className: 'nf-aipreview-item' }, h('b', null, '场面类型'), h('p', null, proposal.scene_types.join(' / ')))
                : null,
              Array.isArray(proposal.evidence_chain) && proposal.evidence_chain.length > 0
                ? h('div', { className: 'nf-aipreview-item' }, h('b', null, '证据链'), h('p', null, proposal.evidence_chain.map(item => `线索：${item?.clue ?? ''} → 推断：${item?.inference ?? ''} → 结论：${item?.conclusion ?? ''}`).join('；')))
                : null,
              h(
                'div',
                { className: 'nf-airow' },
                h('button', { type: 'button', className: 'nf-btn', onClick: () => applyProposal(true) }, '只补空白项'),
                h('button', { type: 'button', className: 'nf-btn', onClick: () => applyProposal(false) }, '全部填入表单'),
                h('button', { type: 'button', className: 'nf-ghost', onClick: () => void discardProposal() }, '放弃'),
              ),
            )
          : null,
        field('summary', '本章梗概', '两三句话：谁、在哪、做了什么、结果如何'),
        field('goal', '目标', '他这一章想达成的一件事'),
        field('opposition', '阻碍', '挡着他的具体人 / 限制 / 代价'),
        field('turn', '转折', '从哪一刻起不再按原计划走'),
        field('cost', '代价', '他为推进付出了什么'),
        h(
          'div',
          { className: 'nf-field' },
          h('label', { htmlFor: 'nf-outline-seam_open' }, '开场接缝（从哪个状态/画面接住上一章）'),
          h('textarea', {
            id: 'nf-outline-seam_open',
            rows: 2,
            value: form.seam_open,
            placeholder: '库房漏雨，封库令天亮生效；她刚翻到账册最后一页',
            onChange: change('seam_open'),
          }),
        ),
        h(
          'div',
          { className: 'nf-field' },
          h('label', { htmlFor: 'nf-outline-seam_close' }, '收束接缝（本章结束必须已经发生的动作/状态，一个画面）'),
          h('textarea', {
            id: 'nf-outline-seam_close',
            rows: 2,
            value: form.seam_close,
            placeholder: '她把拓片藏进袖口，铜印压回书箱底，天边泛白',
            onChange: change('seam_close'),
          }),
        ),
        h(
          'div',
          { className: 'nf-field' },
          h('label', { htmlFor: 'nf-outline-beats' }, '节拍（每行一条，短章按容量 2–3 条）'),
          h('textarea', {
            id: 'nf-outline-beats',
            rows: 3,
            value: form.beats,
            placeholder: '起：发现铜印\n转：印钮上有一道新划痕\n合：只藏拓片，把印放回原处',
            onChange: change('beats'),
          }),
        ),
        field('scene_types', '场面类型', '如：查证 / 对质（1–3 个，相邻章不要同一组）'),
        h(
          'div',
          { className: 'nf-field' },
          h('label', { htmlFor: 'nf-outline-evidence_chain' }, '证据链（每行一条：线索：… → 推断：… → 结论：…）'),
          h('textarea', {
            id: 'nf-outline-evidence_chain',
            rows: 3,
            value: form.evidence_chain,
            placeholder: '线索：结状上的走之底 → 推断：与印信同一手说明同一个人 → 结论：督办经手结状',
            onChange: change('evidence_chain'),
          }),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 8, marginTop: 10 } },
          h('button', { type: 'button', className: 'nf-btn primary', disabled: busy, onClick: () => void save() }, busy ? '保存中…' : '保存章纲'),
          h('button', { type: 'button', className: 'nf-btn', disabled: busy, onClick: cancelEdit }, '取消'),
        ),
      )
    }

    function ChapterEditor({ chapter, book, running, error }) {
      const [text, setText] = React.useState(chapter.text ?? '')
      const [busy, setBusy] = React.useState(false)
      const areaRef = React.useRef(null)
      const [selection, setSelection] = React.useState(null)
      const [assistOpen, setAssistOpen] = React.useState(false)
      const [assistBusy, setAssistBusy] = React.useState(false)
      const [assistAction, setAssistAction] = React.useState('polish')
      const [assistInstruction, setAssistInstruction] = React.useState('')
      const [assistResult, setAssistResult] = React.useState(null)
      const [assistError, setAssistError] = React.useState('')
      // 已采用进正文、但还没随「保存为新版本」写盘的 AI 提案；保存成功才 adopt。
      const [appliedProposals, setAppliedProposals] = React.useState([])
      // 这个编辑器实例经手、还没结算的提案 id → 发起时的书。卸载时统一 reject，已保存的会提前移出。
      const pendingRef = React.useRef(new Map())
      const mountedRef = React.useRef(true)
      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          const entries = [...pendingRef.current.entries()]
          pendingRef.current.clear()
          for (const [id, owner] of entries) void settleProposal(owner, id, 'reject')
        }
      }, [])
      // 写正文最容易丢：停止输入 1.5 秒就落到本机，保存成功后清掉
      const auto = useAutoDraft({ key: draftKeyOf(book, 'chapter', chapter.n), value: text, enabled: !busy })
      const words = text.replace(/\s+/gu, '').length
      const target = chapter.targetWords > 0 ? chapter.targetWords : 0
      const rememberSelection = element => {
        if (!element) return
        setSelection({ start: element.selectionStart, end: element.selectionEnd })
      }
      const runAssist = async (action, instruction = '') => {
        if (assistBusy || busy) return
        const element = areaRef.current
        const start = selection?.start ?? element?.selectionStart ?? 0
        const end = selection?.end ?? element?.selectionEnd ?? 0
        const chunk = text.slice(start, end)
        const previous = assistResult?.proposalId ? String(assistResult.proposalId) : ''
        const requestBook = book
        setAssistOpen(true)
        setAssistError('')
        if (chunk.trim().length === 0) {
          // 没有选区就再点一次 AI：旧预览已经作废，必须先 reject，不能只清本地 state。
          if (previous) {
            const owner = pendingRef.current.get(previous) ?? requestBook
            pendingRef.current.delete(previous)
            void settleProposal(owner, previous, 'reject')
          }
          setAssistResult(null)
          setAssistError('先在正文里选中一段要改的文字，再点墨的按钮。')
          return
        }
        setAssistAction(action)
        setAssistBusy(true)
        setAssistResult(null)
        try {
          if (previous) {
            const owner = pendingRef.current.get(previous) ?? requestBook
            pendingRef.current.delete(previous)
            await settleProposal(owner, previous, 'reject')
            if (!mountedRef.current) return
          }
          const data = await post('/ai/assist', {
            book: requestBook,
            mode: 'edit',
            action,
            text: chunk,
            instruction: instruction.slice(0, 500),
            chapter: chapter.n,
          })
          const newId = data?.proposalId ? String(data.proposalId) : ''
          if (!mountedRef.current) {
            if (newId) void settleProposal(requestBook, newId, 'reject')
            return
          }
          if (!data?.text) throw new Error('墨阁这次没有给出可用的修改，再试一次。')
          if (newId) pendingRef.current.set(newId, requestBook)
          setAssistResult({ ...data, start, end, original: chunk })
        } catch (failure) {
          if (mountedRef.current) setAssistError(messageOf(failure))
        } finally {
          if (mountedRef.current) setAssistBusy(false)
        }
      }
      const applyAssist = () => {
        if (!assistResult) return
        if (text.slice(assistResult.start, assistResult.end) !== assistResult.original) {
          setAssistError('正文在等待期间变过了；请重新选中那一段，再让墨阁改一次。')
          return
        }
        const next = text.slice(0, assistResult.start) + assistResult.text + text.slice(assistResult.end)
        setText(next)
        if (assistResult.proposalId) {
          const id = String(assistResult.proposalId)
          setAppliedProposals(list => (list.includes(id) ? list : [...list, id]))
        }
        if (!store.dirty) set({ dirty: true })
        setAssistOpen(false)
        setAssistResult(null)
        setSelection(null)
        set({ notice: '已替换选中的文字。检查后再保存为新版本；原稿还在。' })
      }
      const discardAssist = async () => {
        const id = assistResult?.proposalId ? String(assistResult.proposalId) : ''
        const owner = id ? pendingRef.current.get(id) ?? book : ''
        setAssistOpen(false)
        setAssistResult(null)
        setAssistError('')
        if (id) {
          pendingRef.current.delete(id)
          await settleProposal(owner, id, 'reject')
        }
      }
      const abandonEditor = () =>
        guarded(() => {
          const entries = [...pendingRef.current.entries()]
          pendingRef.current.clear()
          setAppliedProposals([])
          setAssistResult(null)
          setAssistOpen(false)
          set({ editing: false, dirty: false })
          for (const [id, owner] of entries) void settleProposal(owner, id, 'reject')
        })
      const saveDraft = async () => {
        if (busy || text.trim().length === 0) return
        setBusy(true)
        const applied = appliedProposals.slice()
        const previewId = assistResult?.proposalId ? String(assistResult.proposalId) : ''
        const owners = new Map()
        for (const id of applied) owners.set(id, pendingRef.current.get(id) ?? book)
        if (previewId) owners.set(previewId, pendingRef.current.get(previewId) ?? book)
        let proposalWarning = ''
        const result = await save(
          '/draft',
          { book, n: chapter.n, text, title: chapter.title, baseVersion: chapter.baseVersion ?? '' },
          async () => {
            auto.clear()
            set({ dirty: false, editing: false })
            await Promise.all([loadChapter(chapter.n), refreshState().catch(() => {})])
            // 正文真的写盘成功后才结算 AI 提案；没采用的预览稿直接作废。
            const adopted = []
            for (const id of applied) {
              if (!pendingRef.current.has(id)) continue
              pendingRef.current.delete(id)
              adopted.push(await settleProposal(owners.get(id) ?? book, id, 'adopt'))
            }
            if (previewId && !applied.includes(previewId) && pendingRef.current.has(previewId)) {
              pendingRef.current.delete(previewId)
              await settleProposal(owners.get(previewId) ?? book, previewId, 'reject')
            }
            setAppliedProposals([])
            setAssistResult(null)
            const missed = adopted.filter(item => !item.ok && !item.skipped)
            if (missed.length > 0) {
              proposalWarning = `（有 ${missed.length} 条 AI 提案状态没记上，不影响已保存的正文。）`
              // 409 后走 forceSave 时外层 saveDraft 已返回，这里直接补上提示。
              set({ notice: `已保存。${proposalWarning}` })
            }
          },
          async () => {
            // 选择看对方那版 = 丢掉当前编辑区与随之采用的提案，不提示保存成功。
            auto.clear()
            const toReject = [...applied, ...(previewId ? [previewId] : [])].filter(id => pendingRef.current.has(id))
            for (const id of toReject) pendingRef.current.delete(id)
            setAppliedProposals([])
            setAssistResult(null)
            setAssistOpen(false)
            set({ dirty: false, editing: false })
            for (const id of toReject) await settleProposal(owners.get(id) ?? book, id, 'reject')
            await Promise.all([loadChapter(chapter.n), refreshState().catch(() => {})])
          },
        )
        setBusy(false)
        if (!result) return
        set({ notice: `${result.unchanged ? '内容没有变化，没有产生新版本。' : `已保存为 ${result.version}（${result.words} 字）。下一步：审校，然后定稿。`}${proposalWarning}` })
      }
      return h(
        React.Fragment,
        null,
        h(DraftBanner, {
          draft: auto.draft && auto.draft.text !== text ? auto.draft : null,
          onRestore: () => {
            setText(auto.draft.text)
            auto.discard()
            set({ dirty: true })
          },
          onDiscard: () => auto.discard(),
        }),
        h(
          'div',
          { className: 'nf-moibar', 'data-nf-action': 'chapter-ai-bar' },
          h('span', { className: 'nf-moilabel' }, '墨'),
          h(
            'span',
            { className: 'nf-moihint' },
            selection && selection.end > selection.start ? `已选 ${selection.end - selection.start} 字：` : '选中正文里的一段文字后：',
          ),
          [['polish', '润色'], ['shorten', '精简'], ['expand', '扩写']].map(([action, label]) =>
            h(
              'button',
              {
                key: action,
                type: 'button',
                className: 'nf-mochip',
                'data-nf-action': `chapter-ai-${action}`,
                disabled: assistBusy || busy,
                onMouseDown: event => event.preventDefault(),
                onClick: () => void runAssist(action),
              },
              label,
            ),
          ),
          h('input', {
            className: 'nf-moinput',
            value: assistInstruction,
            placeholder: '或者说说你想怎么改，例如：更克制、多写动作…',
            'aria-label': '让墨阁改这段的要求',
            onMouseDown: event => {
              if (areaRef.current) rememberSelection(areaRef.current)
            },
            onChange: event => setAssistInstruction(event.target.value),
            onKeyDown: event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                if (assistInstruction.trim()) void runAssist('rewrite', assistInstruction.trim())
              }
            },
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'nf-mochip',
              'data-nf-action': 'chapter-ai-rewrite',
              disabled: assistBusy || busy || assistInstruction.trim().length === 0,
              onMouseDown: event => event.preventDefault(),
              onClick: () => void runAssist('rewrite', assistInstruction.trim()),
            },
            '按要求改',
          ),
        ),
        h('textarea', {
          className: 'nf-editor',
          ref: areaRef,
          value: text,
          autoFocus: true,
          spellCheck: false,
          placeholder: '在这里写这一章。段与段之间空一行。',
          onKeyDown: event => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
              event.preventDefault()
              void saveDraft()
            }
          },
          'aria-label': `第 ${chapter.n} 章正文`,
          'data-nf-input': 'chapter-text',
          onChange: event => {
            setText(event.target.value)
            if (!store.dirty) set({ dirty: true })
            rememberSelection(event.target)
          },
          onSelect: event => rememberSelection(event.target),
          onKeyUp: event => rememberSelection(event.target),
          onMouseUp: event => rememberSelection(event.target),
        }),
        assistOpen
          ? h(
              'div',
              { className: 'nf-aipreview', 'data-nf-action': 'chapter-ai-preview' },
              h(
                'div',
                { className: 'nf-aipreview-title' },
                assistBusy
                  ? '墨正在改这一段…'
                  : assistError
                    ? '这次没改成'
                    : assistResult
                      ? `墨的改写 · 只替换选中的 ${assistResult.original.length} 字`
                      : '墨',
              ),
              assistError ? h('div', { className: 'nf-err', role: 'alert' }, assistError) : null,
              assistResult ? h('div', { className: 'nf-aipreview-text' }, assistResult.text) : null,
              !assistBusy
                ? h(
                    'div',
                    { className: 'nf-airow' },
                    assistResult
                      ? h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 112 }, 'data-nf-action': 'chapter-ai-apply', onClick: applyAssist }, '采用替换')
                      : null,
                    assistResult
                      ? h('button', { type: 'button', className: 'nf-btn', onClick: () => void runAssist(assistAction, assistInstruction.trim()) }, '再生成')
                      : null,
                    h('button', { type: 'button', className: 'nf-ghost', onClick: () => void discardAssist() }, '放弃'),
                  )
                : null,
            )
          : null,
        h(
          'div',
          { className: 'nf-readfoot' },
          h(
            'div',
            { className: 'nf-actions', style: { marginTop: 0 } },
            h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 148 }, 'data-nf-action': 'draft-save', disabled: busy || running || text.trim().length === 0, onClick: () => void saveDraft() }, busy ? '保存中…' : '保存为新版本'),
            h(
              'button',
              {
                type: 'button',
                className: 'nf-btn',
                'data-nf-action': 'draft-cancel',
                onClick: () => abandonEditor(),
              },
              '不改了',
            ),
            h('span', { className: 'nf-editor-count' }, target > 0 ? `${words} / ${target} 字` : `${words} 字`),
            auto.savedAt > 0 ? h('span', { className: 'nf-draftdone' }, '已自动存到本机') : null,
          ),
          error
            ? h('div', { className: 'nf-err', role: 'alert', 'data-nf-action': 'chapter-save-error' }, error)
            : null,
          h('div', { className: 'nf-hint', style: { margin: '8px 0 0' } }, '保存不会覆盖旧版本，也不会直接改动已定稿的内容；审校通过并定稿后才生效。'),
        ),
      )
    }

    function ChapterView({ s }) {
      const chapter = s.chapter
      const [draft, setDraft] = React.useState('')
      const job = s.job
      const running = job?.status === 'running' || s.actionPending === true
      const status = chapter?.status ? STATUS[chapter.status] ?? STATUS.empty : STATUS.empty
      const chapters = s.state?.chapters ?? []
      const index = chapters.findIndex(item => item.n === chapter?.n)
      const prevN = index > 0 ? chapters[index - 1].n : null
      const nextN = index >= 0 && index + 1 < chapters.length ? chapters[index + 1].n : null
      const book = s.book ?? s.route.book
      const loaded = Boolean(chapter) && chapter.status !== undefined
      const related = chapter?.related ?? null
      const groupOf = folder => WORLD_GROUPS.find(entry => entry[2].includes(folder))?.[0] ?? 'characters'
      const openCard = item => {
        set({ cardSel: { group: groupOf(item.folder), id: item.id } })
        void navigate({ name: 'blueprint', book, tab: 'world' })
      }
      const RelatedPanel = () =>
        related && (related.cards ?? []).length + (related.refs ?? []).length > 0
          ? h(
              'div',
              { className: 'nf-related', 'data-nf-action': 'chapter-related' },
              h('div', { className: 'nf-related-title' }, '这一章的设定'),
              (related.cards ?? []).length > 0
                ? h(
                    'div',
                    { className: 'nf-related-row' },
                    h('span', { className: 'nf-related-label' }, '出场'),
                    (related.cards ?? []).map(card => h('button', { key: card.id, type: 'button', className: 'nf-related-chip', 'data-nf-card': card.id, onClick: () => openCard(card) }, card.name)),
                  )
                : null,
              (related.refs ?? []).length > 0
                ? h(
                    'div',
                    { className: 'nf-related-row' },
                    h('span', { className: 'nf-related-label' }, '章纲要用的'),
                    (related.refs ?? []).map(item =>
                      h(
                        'button',
                        { key: `${item.tag}:${item.id}`, type: 'button', className: `nf-related-chip${item.known ? '' : ' missing'}`, 'data-nf-card': item.id, onClick: () => openCard(item) },
                        item.name,
                        h('span', { className: 'nf-related-tag' }, item.tag),
                      ),
                    ),
                  )
                : null,
            )
          : null
      // 模型在对话里改了这一章？空闲时每 6 秒问一次，变了就提示
      const externalChapter = useExternalWatch(loaded ? { book, kind: 'chapter', n: chapter.n } : null, loaded ? chapter.baseVersion : '')
      const hasText = loaded && Boolean(chapter.text)
      const editing = s.editing === true && loaded
      const live = loaded && s.run?.status === 'running' && s.run.live && Number(s.run.live.chapter) === Number(chapter?.n) ? s.run.live : null

      // [ 与 ] 翻章；输入框里打字时不抢键
      React.useEffect(() => {
        const onKey = event => {
          const tag = event.target?.tagName ?? ''
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
          // [ ] 与 ← → 都能翻章：前者给键盘党，后者符合直觉
          if ((event.key === '[' || event.key === 'ArrowLeft') && prevN) {
            event.preventDefault()
            void openChapter(prevN)
          }
          if ((event.key === ']' || event.key === 'ArrowRight') && nextN) {
            event.preventDefault()
            void openChapter(nextN)
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [prevN, nextN])

      const stateLine = !loaded
        ? ''
        : `${chapter.changed ? '已定稿 · 有未定稿的修改' : status.label}${chapter.words ? ` · ${chapter.words} 字` : ''}${chapter.version && chapter.version !== 'main' ? ` · ${chapter.version}` : ''}`

      // 底部动作：先看有没有等确认的定稿，再看这一版走到哪一步
      const pendingItem = loaded && chapter.pendingId ? (s.state?.pending ?? []).find(item => item.id === chapter.pendingId) : null
      const canFinalize = hasText && (chapter.status === 'draft' || chapter.changed)
      const reviewed = Boolean(chapter?.review?.fresh)
      const passed = reviewed && chapter.review.overall !== 'blocked'
      const actions = []
      if (pendingItem) {
        actions.push(h('button', { key: 'ok', type: 'button', className: 'nf-btn primary', 'data-nf-action': 'pending-approve', disabled: running, onClick: () => decide(pendingItem, 'approve') }, '定稿'))
      } else if (canFinalize && passed) {
        actions.push(h('button', { key: 'fin', type: 'button', className: 'nf-btn primary', 'data-nf-action': 'finalize', disabled: running, onClick: () => void runAction('finalize', { chapter: chapter.n }) }, '定稿'))
      } else if (canFinalize && reviewed) {
        actions.push(h('button', { key: 'rev', type: 'button', className: 'nf-btn primary', 'data-nf-action': 'revise', disabled: running, onClick: () => void runAction('revise', { chapter: chapter.n, autoFinalize: false }) }, '按审校意见返修'))
      } else if (canFinalize) {
        actions.push(h('button', { key: 'review', type: 'button', className: 'nf-btn primary', 'data-nf-action': 'review', disabled: running, onClick: () => void runAction('review', { chapter: chapter.n }) }, '审校这一版'))
      } else if (loaded && !hasText && chapter.authorWrites) {
        actions.push(h('button', { key: 'self', type: 'button', className: 'nf-btn primary', 'data-nf-action': 'edit', disabled: running, onClick: () => set({ editing: true }) }, '开始写这一章'))
      } else {
        actions.push(h('button', { key: 'next', type: 'button', className: 'nf-btn primary', 'data-nf-action': 'next', disabled: running, onClick: () => triggerNext() }, stageInfo(s.state).next?.label ?? '接着写一章'))
      }
      if (hasText) {
        actions.push(h('span', { key: 'edit', className: 'nf-actions-first' }, h('button', { type: 'button', className: 'nf-btn secondary', style: { flex: 'none', minWidth: 84 }, 'data-nf-action': 'edit', disabled: running, onClick: () => set({ editing: true }) }, '编辑')))
        if (!(canFinalize && !reviewed) || pendingItem) {
          actions.push(h('button', { key: 'review2', type: 'button', className: 'nf-ghost', 'data-nf-action': 'review', disabled: running, onClick: () => void runAction('review', { chapter: chapter.n }) }, '审校'))
        }
        if (!(canFinalize && reviewed && !passed) || pendingItem) {
          actions.push(h('button', { key: 'revise2', type: 'button', className: 'nf-ghost', 'data-nf-action': 'revise', disabled: running || !reviewed, title: reviewed ? '' : '先审校，才有清单可修', onClick: () => void runAction('revise', { chapter: chapter.n, autoFinalize: false }) }, '按清单返修'))
        }
        // 抽卡：不用写要求，换一种切入再写一版；两版都留着，你挑
        if (!running) {
          actions.push(
            h(
              'button',
              {
                key: 'variant',
                type: 'button',
                className: 'nf-ghost',
                'data-nf-action': 'write-variant',
                title: '换一个切入点再写一版（旧版本不会丢），两版可以比着挑',
                onClick: () =>
                  void runAction(
                    'write',
                    {
                      chapter: chapter.n,
                      instruction:
                        '换一种写法重写这一章：换一个进入场景的切口（第一句不要写天气、不要写时间），换成另一个视角落点或叙事顺序；章纲的 open 与 close 必须照旧满足。',
                    },
                    () => void loadChapter(chapter.n),
                  ),
              },
              '再写一版',
            ),
          )
        }
      }

      // 主按钮 | 编辑 | 其余辅助动作：中间那道细线让人一眼看出「哪个是主事」
      const primary = actions.length > 0 ? actions[0] : null
      const rest = actions.slice(1)

      return h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'nf-back' },
          h('button', { type: 'button', 'data-nf-action': 'back', onClick: () => void back() }, '← 返回'),
          h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, stateLine),
          h(
            'span',
            { style: { marginLeft: 'auto', display: 'flex', gap: 2, alignItems: 'center' } },
            prevN ? h('button', { type: 'button', className: 'nf-ghost nf-turn', title: '上一章（[ 或 ←）', 'data-nf-action': 'prev-chapter', onClick: () => void openChapter(prevN) }, '‹ 上一章') : null,
            prevN && nextN ? h('span', { className: 'nf-turn-sep', 'aria-hidden': true }, '·') : null,
            nextN ? h('button', { type: 'button', className: 'nf-ghost nf-turn', title: '下一章（] 或 →）', 'data-nf-action': 'next-chapter', onClick: () => void openChapter(nextN) }, '下一章 ›') : null,
          ),
        ),
        h(ExternalBanner, {
          show: externalChapter && !s.chapterLoading,
          text: '这一章在别处被改过（模型可能在对话里重写/返修了它）',
          onReload: () => guarded(() => void loadChapter(s.route.chapter)),
        }),
        s.chapterLoading && !loaded
          ? h('div', { className: 'nf-empty' }, '正在打开…')
          : !loaded
            ? h(
                'div',
                { className: 'nf-panel', style: { maxWidth: 560, margin: '0 auto' } },
                h('h4', null, '这一章打不开'),
                h('div', { className: 'nf-hint' }, s.error || '可能还没有规划到这一章，或者文件被移走了。'),
                h(
                  'div',
                  { style: { display: 'flex', gap: 8 } },
                  h('button', { type: 'button', className: 'nf-btn', onClick: () => void back() }, '返回'),
                  h('button', { type: 'button', className: 'nf-btn', onClick: () => void loadChapter(s.route.chapter) }, '重试'),
                ),
              )
            : editing
              ? h(
                  React.Fragment,
                  null,
                  h(
                    'div',
                    { className: 'nf-edit-head' },
                    h('h3', { className: 'nf-ch-title', style: { margin: 0 } }, `第 ${chapter.n} 章${chapter.title ? ` · ${chapter.title}` : ''}`),
                    chapter.outline?.summary ? h('div', { className: 'nf-outline', style: { margin: '10px 0 0' } }, h('div', null, `章纲：${chapter.outline.summary}`), h('div', null, `收在：${chapter.outline.seam_close || '—'}`)) : null,
                  ),
                  h(ChapterEditor, { key: `${chapter.n}:${chapter.version ?? ''}`, chapter, book, running, error: s.error }),
                )
              : h(
                  React.Fragment,
                  null,
                  // 正文自己滚，动作栏钉在底部
                  h(
                    'div',
                    { className: 'nf-readscroll' },
                    h('h3', { className: 'nf-ch-title' }, `第 ${chapter.n} 章${chapter.title ? ` · ${chapter.title}` : ''}`),
                    chapter.outline
                      ? h(
                          'div',
                          { className: 'nf-outline' },
                          chapter.outline.summary ? h('div', null, `章纲：${chapter.outline.summary}`) : null,
                          chapter.outline.goal || chapter.outline.opposition || chapter.outline.turn || chapter.outline.cost
                            ? h(
                                'div',
                                { className: 'nf-contract' },
                                h('div', { className: 'nf-contract-title' }, '这一章的戏剧契约'),
                                h('div', null, `目标：${chapter.outline.goal || '—'}`),
                                h('div', null, `阻碍：${chapter.outline.opposition || '—'}`),
                                h('div', null, `转折：${chapter.outline.turn || '—'}`),
                                h('div', null, `代价：${chapter.outline.cost || '—'}`),
                              )
                            : null,
                          h('div', null, `接缝：${chapter.outline.seam_open || '—'} → ${chapter.outline.seam_close || '—'}`),
                          h('div', null, `在场：${(chapter.outline.uses ?? []).join('、') || '—'}`),
                          (chapter.outline.plants ?? []).length > 0 ? h('div', null, `埋下：${chapter.outline.plants.join('、')}`) : null,
                          (chapter.outline.resolves ?? []).length > 0 ? h('div', null, `回收：${chapter.outline.resolves.join('、')}`) : null,
                          h(
                            'button',
                            { type: 'button', className: 'nf-sec-link', 'data-nf-action': 'edit-outline', onClick: () => set({ outlineEdit: true }) },
                            s.outlineEdit ? '正在改章纲' : '改章纲',
                          ),
                        )
                      : null,
                    s.outlineEdit ? h(OutlineEditor, { book, chapter, onDone: () => { set({ outlineEdit: false }); void loadChapter(chapter.n) } }) : null,
                    chapter.stalled ? h('div', { className: 'nf-note' }, '这一章在自动连载里反复过不了定稿。想自己收一下就点「编辑」；认可现在的样子，就用「定稿」越过审校（行文硬门仍会拦）。') : null,
                    pendingItem ? h('div', { className: 'nf-note' }, `这一章等你确认定稿。读完觉得可以就点「定稿」；想改，可以自己「编辑」，或写一句意见让墨阁改。`) : null,
                    s.notice ? h('div', { className: 'nf-note' }, s.notice) : null,
                    live ? h(LiveOutput, { live, variant: 'chapter' }) : null,
                    h(RelatedPanel),
                    // 审校意见放在正文之前：作者先知道哪里有问题，再读；不然要读到底才看见
                    hasText ? h(ReviewPanel, { review: chapter.review, s, chapter }) : null,
                    hasText ? h(VersionPanel, { s, book, chapter }) : null,
                    hasText
                      ? h('div', { className: 'nf-prose' }, chapter.text)
                      : live ? null : h(
                          'div',
                          { className: 'nf-prose-empty' },
                          chapter.authorWrites ? '这一章还没有正文，由你来写。点下面的「开始写这一章」。' : '这一章还没有正文。点下面的按钮让墨阁接着写，或者点「自己写」。',
                          !chapter.authorWrites ? h('button', { type: 'button', className: 'nf-sec-link', style: { marginLeft: 8 }, 'data-nf-action': 'edit', onClick: () => set({ editing: true }) }, '自己写') : null,
                        ),
                    running ? h(JobPanel, { job, s }) : null,
                    !running && job && job.status !== 'running' ? h(JobDone, { job }) : null,
                    s.error ? h('div', { className: 'nf-err', role: 'alert' }, s.error) : null,
                  ),
                  h(
                    'div',
                    { className: 'nf-readfoot' },
                    h(
                      'div',
                      { className: 'nf-actions', style: { marginTop: 0 } },
                      primary,
                      rest.length > 0 ? h('span', { className: 'nf-actions-divider', 'aria-hidden': true }) : null,
                      rest.length > 0 ? h('span', { className: 'nf-actions-assist' }, rest) : null,
                    ),
                    hasText
                      ? h(
                          'div',
                          { className: 'nf-field', style: { marginTop: 10 } },
                          h('label', null, pendingItem ? '写一句意见' : '按一句话改'),
                          h('input', {
                            value: draft,
                            placeholder: '例如：把结尾改成她当场拒绝',
                            'aria-label': '对这一章的修改要求',
                            onChange: event => setDraft(event.target.value),
                          }),
                          pendingItem
                            ? h(
                                'button',
                                { type: 'button', className: 'nf-btn', 'data-nf-action': 'pending-reject-send', disabled: running || draft.trim().length === 0, onClick: () => decide(pendingItem, 'reject', draft.trim()) },
                                '按这句话改',
                              )
                            : h(
                                React.Fragment,
                                null,
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'nf-btn',
                                    'data-nf-action': 'revise-note',
                                    title: '在现有稿子上改，不推翻重写',
                                    disabled: running || draft.trim().length === 0,
                                    onClick: () => void runAction('revise', { chapter: chapter.n, instruction: draft.trim(), autoFinalize: false }),
                                  },
                                  '在原稿上改',
                                ),
                                h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'nf-ghost',
                                    title: '按这句要求从头重写一版（旧版本不会丢）',
                                    disabled: running || draft.trim().length === 0,
                                    onClick: () => void runAction('write', { chapter: chapter.n, instruction: draft.trim() }),
                                  },
                                  '重写',
                                ),
                              ),
                        )
                      : null,
                  ),
                ),
      )
    }

    function Tuning({ s }) {
      const state = s.state
      const [open, setOpen] = React.useState(false)
      const [style, setStyle] = React.useState(state.style ?? '')
      const [chapterWords, setChapterWords] = React.useState(String(state.chapterWords ?? ''))
      const [targetWords, setTargetWords] = React.useState(String(state.targetWords ?? ''))

      React.useEffect(() => {
        setStyle(state.style ?? '')
        setChapterWords(String(state.chapterWords ?? ''))
        setTargetWords(String(state.targetWords ?? ''))
      }, [state.dir, state.style, state.chapterWords, state.targetWords])

      return h(
        'div',
        { className: 'nf-block' },
        h(
          'div',
          { className: 'nf-sec-head' },
          h('div', { className: 'nf-sec-title' }, '调子'),
          h('button', { type: 'button', className: 'nf-sec-link', 'data-nf-action': 'tune', onClick: () => setOpen(!open) }, open ? '收起' : '改一下'),
        ),
        !open
          ? h('div', { style: { fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' } }, `${state.style || '未设文风'} · 每章 ${state.chapterWords} 字`)
          : h(
              'div',
              { className: 'nf-tune' },
              h('div', { className: 'nf-field' }, h('label', null, '文风'), h('input', { value: style, onChange: e => setStyle(e.target.value) })),
              h('div', { className: 'nf-field' }, h('label', null, '每章字数'), h('input', { value: chapterWords, inputMode: 'numeric', onChange: e => setChapterWords(e.target.value) })),
              h('div', { className: 'nf-field' }, h('label', null, '目标字数'), h('input', { value: targetWords, inputMode: 'numeric', onChange: e => setTargetWords(e.target.value) })),
              h(
                'div',
                { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 } },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'nf-btn primary',
                    onClick: () => void saveTuning({ style, chapterWords: Number(chapterWords) || 0, targetWords: Number(targetWords) || 0 }),
                  },
                  '保存',
                ),
              ),
              h('div', { style: { marginTop: 8, fontSize: 12, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6 } }, '改完下一章就按新参数写。设定卡与章纲可以直接改文件，下一章会自动读到。'),
            ),
      )
    }

    /* ------------------------------------------------------------ 设置 */

    /** 设置页有没有改过：独立出来给渲染测试直接断言，界面 effect 也调用它。 */
    function settingsDirtyOf(state, value) {
      if (!state) return false
      const base = readForm(state)
      return Object.keys(base).some(key => String(value?.form?.[key] ?? '') !== String(base[key] ?? ''))
        || (value?.profile ?? '') !== (state.styleProfile ?? '')
        || Boolean(value?.sample || value?.tryPrompt)
    }

    /** 本书长期要求：一句一直生效的话，写手 / 规划 / 审校会一起遵守。 */
    function AuthorRules({ s }) {
      const book = s.state?.dir ?? s.route?.book ?? s.book
      const rules = Array.isArray(s.state?.authorRules) ? s.state.authorRules : []
      const [text, setText] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [impact, setImpact] = React.useState(null)
      const add = async () => {
        const rule = text.trim()
        if (!rule || busy || !book) return
        setBusy(true)
        setError('')
        try {
          const data = await post('/rules', { book, text: rule })
          setImpact(data?.reviewImpact ?? null)
          setText('')
          await refreshState(book).catch(() => {})
        } catch (failure) {
          setError(messageOf(failure))
        } finally {
          setBusy(false)
        }
      }
      const remove = async index => {
        if (busy || !book) return
        setBusy(true)
        setError('')
        try {
          const data = await post('/rules', { book, remove: index })
          setImpact(data?.reviewImpact ?? null)
          await refreshState(book).catch(() => {})
        } catch (failure) {
          setError(messageOf(failure))
        } finally {
          setBusy(false)
        }
      }
      return h(
        'div',
        { className: 'nf-panel', 'data-nf-action': 'author-rules' },
        h('h4', null, '长期要求'),
        h('div', { className: 'nf-hint', style: { marginBottom: 10 } }, '写一句以后一直生效的话，例如「对话多一点，内心独白少一点」「不要用缓缓、微微、轻轻这类副词」「每章以具体动作收尾」。规划章纲、写正文、审校、返修都会带着它。'),
        rules.length === 0
          ? h('div', { className: 'nf-runempty' }, '还没有长期要求。')
          : h(
              'ul',
              { className: 'nf-rulelist' },
              rules.map((rule, index) =>
                h(
                  'li',
                  { key: `${index}:${rule}` },
                  h('span', null, rule),
                  h('button', { type: 'button', className: 'nf-ghost', 'data-nf-action': 'rule-remove', disabled: busy, onClick: () => void remove(index) }, '删'),
                ),
              ),
            ),
        h(
          'div',
          { className: 'nf-airow' },
          h('input', {
            value: text,
            placeholder: '比如：审校时对前后衔接从严，对措辞从宽',
            'aria-label': '新增一条长期要求',
            'data-nf-input': 'author-rule',
            onKeyDown: event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void add()
              }
            },
            onChange: event => setText(event.target.value),
          }),
          h('button', { type: 'button', className: 'nf-btn secondary', 'data-nf-action': 'rule-add', disabled: busy || text.trim().length === 0, onClick: () => void add() }, busy ? '保存中…' : '记住这条'),
        ),
        error ? h('div', { className: 'nf-err', role: 'alert' }, error) : null,
        impact
          ? h(
              'div',
              { className: impact.stale?.length > 0 ? 'nf-note' : 'nf-hint', role: 'status', 'data-nf-action': 'rule-impact', style: { marginTop: 8 } },
              impact.stale?.length > 0
                ? `审校口径已变：第 ${impact.stale.slice(0, 8).join('、')}${impact.stale.length > 8 ? ` 等 ${impact.stale.length} 章` : ''}的草稿审校是按旧口径做的，共 ${impact.stale.length} 份需要重审后再定稿。已定稿章节不受影响。`
                : '已保存。现有草稿没有因此过期的审校报告。',
            )
          : null,
      )
    }

    function SettingsView({ s }) {
      const dir = s.route.book ?? s.book
      const state = s.state

      // hooks 必须先于任何 early return 调用（否则 空态→有数据 时 hook 顺序变化）
      const [form, setForm] = React.useState(readForm(state))
      const [busy, setBusy] = React.useState(false)
      const [tryPrompt, setTryPrompt] = React.useState('')
      const [tryA, setTryA] = React.useState('')
      const [tryB, setTryB] = React.useState('')
      const [trying, setTrying] = React.useState(false)
      const [tryResult, setTryResult] = React.useState(null)
      // 作者的写法：一份可以直接手改的说明，也能从样文里提炼
      const [profile, setProfile] = React.useState(state?.styleProfile ?? '')
      const [sample, setSample] = React.useState('')
      const [styleBusy, setStyleBusy] = React.useState(false)
      const [styleNotice, setStyleNotice] = React.useState('')
      // 模型试跑不是每天用的功能：默认收进「高级」，要用再展开
      const [advanced, setAdvanced] = React.useState(false)
      const [arcBusy, setArcBusy] = React.useState(false)
      const [dirty, setDirty] = React.useState(false)
      const draftKey = settingsDraftKeyOf(dir || 'none')
      const draftValue = { form, profile, sample, tryPrompt, tryA, tryB }
      // 只读回旧草稿；只有设置表单真的被改脏（dirty）才落草稿。页面加载时自动补的
      // 「试跑模型 B」等默认值曾让每次打开设置、等 1.5 秒就凭空存出一份没动过的草稿。
      const savedDraft = useObjectDraft(draftKey, draftValue, true, dirty)
      const dirtyOf = value => settingsDirtyOf(state, value)
      React.useEffect(() => {
        if (dirty) return
        setProfile(state?.styleProfile ?? '')
      }, [state?.dir, state?.styleProfile, dirty])
      React.useEffect(() => {
        if (dirty) return
        setForm(readForm(state))
      }, [state?.dir, state?.title, state?.style, state?.genre, state?.targetWords, state?.chapterWords, state?.totalChapters, state?.batchSize, state?.models?.writer, state?.models?.reviewer, state?.models?.planner, state?.models?.summary, JSON.stringify(state?.tuningSettings ?? null), dirty])
      // 输入时就认「脏」：离开设置页会弹确认，而不是悄悄把刚改的字段丢掉。
      React.useEffect(() => {
        const next = dirtyOf(draftValue)
        if (next !== dirty) setDirty(next)
        if (next && !store.dirty) set({ dirty: true })
        else if (!next && store.dirty) set({ dirty: false })
      }, [form, profile, sample, tryPrompt, tryA, tryB, state])

      const restoreSettingsDraft = () => {
        const saved = savedDraft.draft?.value
        if (!saved || typeof saved !== 'object' || !state) return
        setForm({ ...readForm(state), ...(saved.form && typeof saved.form === 'object' ? saved.form : {}) })
        setProfile(typeof saved.profile === 'string' ? saved.profile : (state.styleProfile ?? ''))
        setSample(typeof saved.sample === 'string' ? saved.sample : '')
        setTryPrompt(typeof saved.tryPrompt === 'string' ? saved.tryPrompt : '')
        setTryA(typeof saved.tryA === 'string' ? saved.tryA : '')
        setTryB(typeof saved.tryB === 'string' ? saved.tryB : '')
        savedDraft.discard()
        setDirty(true)
        if (!store.dirty) set({ dirty: true })
        set({ notice: '已恢复上次没保存的设置草稿；点「保存」才生效。' })
      }

      const providers = s.models?.providers ?? []
      const fallback = s.models?.default
      const firstOther = (() => {
        for (const provider of providers) {
          for (const model of provider.models ?? []) {
            const ref = `${provider.id}/${model.id}`
            if (ref !== `${fallback?.provider}/${fallback?.model}`) return ref
          }
        }
        return ''
      })()
      React.useEffect(() => {
        if (tryB.length === 0 && firstOther.length > 0) setTryB(firstOther)
      }, [firstOther, tryB])

      if (!dir || !state) {
        return h(
          'div',
          { className: 'nf-panel', style: { maxWidth: 560 } },
          h('h4', null, '还没有选中一本书'),
          h('div', { style: { fontSize: 12.5, lineHeight: 1.7, color: 'var(--dsw-alias-label-secondary)', marginBottom: 14 } }, '设置是「每本书」的。先回到书架选一本，再改它的文风、字数与模型。'),
          h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'to-shelf', onClick: () => void navigate({ name: 'shelf' }) }, '回到书架'),
        )
      }

      // 当前生效摘要（用已保存的 state 生成；保存后 refreshState 会自动更新）
      const modeText = { auto: '全自动', review: '审核式', cowrite: '共写', custom: '自定义' }[state.mode] ?? String(state.mode ?? '未定')
      const fallbackRef = fallback ? `${fallback.provider}/${fallback.model}` : ''
      const roleLabel = { writer: '写正文', reviewer: '审校', planner: '规划章纲', summary: '摘要与事实回写' }
      const actualModelsLine = ['writer', 'reviewer', 'planner', 'summary']
        .map(key => `${roleLabel[key]} ${state.models?.[key] || fallbackRef || '未取到 DSH 全局默认'}`)
        .join(' · ')
      const tuningNow = state.tuningSettings ?? {}
      const tuningDef = state.tuningDefaults ?? {}
      const impactPreview = settingsImpactPreview(state, form)
      const summaryNum = (value, fallback, unit = '') => (value === '' || value === null || value === undefined ? `${fallback}${unit}（默认）` : `${value}${unit}（本书）`)
      const summaryBool = (value, fallback) => (value === null || value === undefined ? `${fallback ? '开启' : '关闭'}（默认）` : `${value ? '开启' : '关闭'}（本书）`)
      const boolNow = (value, fallback) => (value === null || value === undefined ? fallback !== false : value !== false)
      const mindsNow = boolNow(tuningNow.characterMinds, tuningDef.characterMinds)
      const performanceNow = boolNow(tuningNow.characterPerformance, tuningDef.characterPerformance)
      const policyNow = state.lengthPolicy ?? null
      const aimNow = Number(policyNow?.aimRatio ?? tuningNow.aimMaxRatio ?? 1.15)
      const hardNow = Number(policyNow?.hardRatio ?? tuningNow.maxWordsRatio ?? 0)
      const policySourceText = { preset: '推荐预设', custom: '自定义', legacy: '旧书未启用' }[policyNow?.source] ?? (aimNow || hardNow ? '自定义' : '旧书未启用')
      const summaryRules = [
        `创作方式：${modeText}`,
        `写手温度：${summaryNum(tuningNow.temperature, tuningDef.temperature ?? 0.85)}`,
        `副词预算：${summaryNum(tuningNow.adverbBudget, tuningDef.adverbBudget ?? 5)}`,
        `接缝硬门：${tuningNow.seamGate === 'block' ? '硬拦（本书）' : tuningNow.seamGate === 'warn' ? '只提醒（本书）' : '只提醒（默认）'}`,
        `字数硬门：${tuningNow.minWordsRatio === '' || tuningNow.minWordsRatio == null ? '未启用（只提醒）' : `${Math.round(Number(tuningNow.minWordsRatio) * 100)}%（本书）`}`,
        `字数上限：理想 ${Math.round(aimNow * 100)}% · 硬上限 ${hardNow > 0 ? `${Math.round(hardNow * 100)}%（拦截）` : '关闭（只提醒）'} · ${policySourceText}`,
        `自动返修：${summaryBool(tuningNow.autoRevise, tuningDef.autoRevise !== false)}`,
        `单章最多返修：${summaryNum(tuningNow.maxReviseAttempts, tuningDef.maxReviseAttempts ?? 2)} 轮`,
        `定稿回写：${summaryBool(tuningNow.factsWriteback, tuningDef.factsWriteback !== false)}`,
        `角色视界（读取+定稿更新）：${summaryBool(tuningNow.characterMinds, tuningDef.characterMinds !== false)}`,
        `角色参演（草稿层）：${summaryBool(tuningNow.characterPerformance, tuningDef.characterPerformance !== false)}${performanceNow && !mindsNow ? '（实际未生效：角色视界已关闭）' : ''}`,
        tuningNow.skipReview ? '跳过审校：本书跳过' : '跳过审校：否',
        `摘要模型：${state.models?.summary || '跟随 DSH 默认'}`,
        `长期要求：${Array.isArray(state.authorRules) ? state.authorRules.length : 0} 条`,
      ]
      const tuningOverrideFields = [
        ['temperature', '写手温度'],
        ['adverbBudget', '副词预算'],
        ['seamGate', '接缝硬门'],
        ['minWordsRatio', '字数硬门'],
        ['autoRevise', '自动返修'],
        ['maxReviseAttempts', '返修轮数'],
        ['factsWriteback', '定稿回写'],
        ['characterMinds', '角色视界'],
        ['characterPerformance', '角色参演'],
        ['forbiddenPatterns', '本书禁写'],
        ['skipReview', '默认跳过审校'],
      ]
      const overriddenTuning = tuningOverrideFields.filter(([key]) => String(form[key] ?? '') !== '')

      /** 从样文里提炼写法：起个后台任务，跑完把结果填进上面的框。 */
      const learnStyle = async () => {
        if (styleBusy) return
        if (sample.trim().length < 80) {
          setStyleNotice('样文太短了，贴一段 200 字以上、能代表这本书语感的文字。')
          return
        }
        setStyleBusy(true)
        setStyleNotice('正在读你的样文…')
        try {
          const { jobId } = await post('/style/sample', { book: dir, sample: sample.trim() })
          // 提炼接回统一任务面板：可取消、可离开页面；必须等后台任务到终态再判断成败。
          // attachJob 首次 /job 通常仍是 running，不能拿那一眼当最终结果。
          set({ jobId })
          const job = await new Promise(resolve => {
            let settled = false
            const done = value => {
              if (settled) return
              settled = true
              resolve(value)
            }
            attachJob(jobId, { onFinish: done }).catch(error => done({ id: jobId, status: 'error', error: messageOf(error) }))
          })
          if (job?.status === 'done') {
            const value = String(job.result?.profile ?? '')
            if (value.trim().length > 0) {
              // 即使作者在等待时改了别的设置（本地 dirty），也要把新写法回填到表单。
              setProfile(value)
              setStyleNotice('提炼好了，看一下写手会照着什么写；不满意可以直接改，或换一段样文。')
            } else {
              setStyleNotice('这次没有提炼出可用的写法，换一段样文再试。')
            }
          } else if (job?.status === 'cancelled' || job?.status === 'detached') {
            setStyleNotice('这次提炼没有完成；样文还在，可以再点一次。')
          } else {
            setStyleNotice(job?.error || '没提炼出来，换一段样文再试。')
          }
        } catch (error) {
          setStyleNotice(messageOf(error))
        } finally {
          setStyleBusy(false)
        }
      }

      const saveStyle = async () => {
        if (styleBusy) return
        setStyleBusy(true)
        try {
          await post('/style', { book: dir, text: profile })
          await refreshState(dir).catch(() => {})
          if (String(store.state?.styleProfile ?? '') !== String(profile ?? '').trim()) {
            setStyleNotice(`写法没有按请求写入（当前磁盘上是「${store.state?.styleProfile || '空'}」），改动仍留在输入框。`)
            return
          }
          // 只有写法这一项改动且已经没有别的 dirty 时，顺手丢掉旧设置草稿，避免表单已保存仍弹旧草稿。
          if (!settingsDirtyOf(store.state, { ...draftValue, profile })) {
            savedDraft.clear()
            if (store.dirty) set({ dirty: false })
          }
          setStyleNotice('已保存。从下一章起，写手与审校都会按这份写法来。')
        } catch (error) {
          setStyleNotice(messageOf(error))
        } finally {
          setStyleBusy(false)
        }
      }

      const options = (current) => {
        const list = [
          h('option', { key: '', value: '' }, fallback ? `跟随 DSH 默认（${fallback.provider}/${fallback.model}）` : '跟随 DSH 默认'),
        ]
        for (const provider of providers) {
          for (const model of provider.models ?? []) {
            list.push(h('option', { key: `${provider.id}/${model.id}`, value: `${provider.id}/${model.id}` }, `${provider.name} · ${model.name}`))
          }
        }
        if (current && !list.some(item => item.props.value === current)) {
          list.push(h('option', { key: current, value: current }, `${current}（当前）`))
        }
        return list
      }

      const field = (key, label, extra = {}) =>
        h(
          'div',
          { className: 'nf-field' },
          h('label', null, label),
          h('input', { value: form[key], ...extra, onChange: event => setForm({ ...form, [key]: event.target.value }) }),
        )
      const applyTuningGatePreset = id => {
        const preset = LENGTH_PRESET_UI[id]
        if (!preset) return
        setForm({ ...form, minWordsRatio: String(preset.minRatio), aimMaxRatio: String(preset.aimRatio), maxWordsRatio: String(preset.hardRatio) })
      }
      const formGateActive = preset =>
        String(form.minWordsRatio ?? '') === String(preset.minRatio) &&
        String(form.aimMaxRatio ?? '') === String(preset.aimRatio) &&
        String(form.maxWordsRatio ?? '') === String(preset.hardRatio)
      const formGateIsPreset = Object.values(LENGTH_PRESET_UI).some(formGateActive)
      const select = (key, label) =>
        h(
          'div',
          { className: 'nf-field', style: { alignItems: 'flex-start' } },
          h('label', null, label),
          h(
            'select',
            {
              className: 'nf-select',
              'data-nf-model': key,
              value: form[key],
              onChange: event => setForm({ ...form, [key]: event.target.value }),
            },
            options(form[key]),
          ),
        )

      const save = async () => {
        if (busy) return
        setBusy(true)
        let bookSaved = false
        let styleRequested = false
        let styleSaved = false
        try {
          // 只发改过的项：模型在对话里改了别的参数，不会被这次保存顺手盖掉
          const before = readForm(state)
          const profileChanged = String(profile ?? '') !== String(state?.styleProfile ?? '')
          styleRequested = profileChanged
          const payload = { book: dir }
          for (const key of ['title', 'genre', 'style']) if (form[key] !== before[key]) payload[key] = form[key]
          for (const key of ['targetWords', 'chapterWords', 'batchSize', 'targetChapters']) {
            if (String(form[key] ?? '') !== String(before[key] ?? '')) payload[key] = Number(form[key]) || 0
          }
          const models = {}
          for (const key of ['writer', 'reviewer', 'planner', 'summary']) if (form[key] !== before[key]) models[key] = form[key]
          if (Object.keys(models).length > 0) payload.models = models
          const tuning = {}
        for (const key of ['temperature', 'adverbBudget', 'seamGate', 'minWordsRatio', 'aimMaxRatio', 'maxWordsRatio', 'skipReview', 'forbiddenPatterns', 'autoRevise', 'maxReviseAttempts', 'factsWriteback', 'characterMinds', 'characterPerformance']) {
            if (String(form[key] ?? '') !== String(before[key] ?? '')) tuning[key] = form[key]
          }
          const tuned = Object.keys(tuning).length > 0
          if (tuned) payload.tuning = tuning
          const hasBookChanges = Object.keys(payload).length > 1
          if (!hasBookChanges && !profileChanged) {
            const localOnly = dirtyOf(draftValue)
            set({
              error: null,
              notice: localOnly ? '没有需要保存的设置项；样文 / 试跑内容不会写入本书。' : '没有改动需要保存。',
            })
            return
          }
          // 书级设置与「我的写法」是两个接口，全部成功后才清 dirty / 草稿；
          // 任一失败都保留本地修改，方便直接重试，绝不把没保存的写法冲回旧值。
          if (hasBookChanges) {
            await post('/book', payload)
            bookSaved = true
          }
          if (profileChanged) {
            await post('/style', { book: dir, text: profile })
            styleSaved = true
          }
          let refreshed = true
          await refreshState(dir).catch(error => {
            refreshed = false
            set({ error: messageOf(error) })
          })
          if (!refreshed) return
          // 真实刷新回来的 state 必须等于刚提交的值；服务端若吞掉某个字段（如旧实现忽略空题材），
          // 不能清 dirty/草稿或报“已保存”，要把输入留在表单里并指出差在哪些字段。
          const mismatches = settingsMismatchOf(hasBookChanges ? payload : null, store.state, profileChanged ? profile : undefined)
          if (mismatches.length > 0) {
            set({ error: `保存未生效：${mismatches.join('、')}与提交的值不一致。改动仍留在表单里，请检查后再试。` })
            return
          }
          setDirty(false)
          savedDraft.clear()
          if (store.dirty) set({ dirty: false })
          const chaptersBefore = before.targetChapters
          const chaptersAfter = store.state?.totalChapters
          const touchedChapters = payload.targetChapters !== undefined || payload.targetWords !== undefined || payload.chapterWords !== undefined
          set({
            error: null,
            notice:
              touchedChapters && chaptersAfter !== undefined && String(chaptersBefore) !== String(chaptersAfter) && (store.state?.finalized ?? 0) + (store.state?.planned ?? 0) > 0
                ? `已保存。全书章数从 ${chaptersBefore} 变成了 ${chaptersAfter}：下面出现了「按目标章数重排章位表」按钮，点一下就能同步。`
                : tuned
                  ? '已保存。写作规则从下一章 / 下一次审校起生效（留空项继续跟随插件默认）。'
                  : !hasBookChanges && profileChanged
                    ? '写法已保存。从下一章起，写手与审校都会按这份写法来。'
                    : '已保存。',
          })
        } catch (error) {
          const reason = messageOf(error)
          if (bookSaved && styleRequested && !styleSaved) {
            // 部分成功：/book 已落盘，/style 失败。刷新 state 反映已保存的设置，但保留本地写法与 dirty/草稿。
            const refreshed = await refreshState(dir).then(() => true).catch(() => false)
            set({
              error: `设置已保存，写法未保存：${reason}${refreshed ? '。写法修改仍留在输入框和草稿里，可以直接重试。' : '；刷新设置状态也失败了，请稍后重试。'}`,
            })
          } else {
            set({ error: reason })
          }
        } finally {
          setBusy(false)
        }
      }

      const fixArc = async () => {
        if (arcBusy || busy) return
        setArcBusy(true)
        try {
          const result = await post('/arc/rebalance', { book: dir })
          await refreshState(dir)
          set({ error: null, notice: `章位表已按全书 ${result.chapters} 章重排为 ${result.segments?.length ?? 0} 段；段名与每段要写的内容都保留了。已定稿不改；旧批次如果提示「上游已变」，可以到章位表检查后再重规划。` })
        } catch (error) {
          set({ error: messageOf(error) })
        } finally {
          setArcBusy(false)
        }
      }

      return h(
        'div',
        { style: { maxWidth: 720 } },
        savedDraft.draft
          ? h(DraftBanner, {
              draft: savedDraft.draft,
              restoreLabel: '恢复草稿',
              onRestore: restoreSettingsDraft,
              onDiscard: () => savedDraft.discard(),
            })
          : null,
        h(
          'div',
          { className: 'nf-panel', 'data-nf-action': 'settings-summary' },
          h('h4', null, '现在按这些规则写'),
          h(
            'div',
            { className: 'nf-settings-summary' },
            summaryRules.map(item => h('span', { key: item, className: 'nf-settings-chip' }, item)),
          ),
          h('div', { className: 'nf-hint', style: { marginTop: 8 } }, '这是已保存的当前生效值；来源为「本书」的是这本书自己的覆盖，其余跟随插件默认。下面的改动点「保存」后才会更新这里。'),
        ),
        impactPreview.length > 0
          ? h(
              'div',
              { className: 'nf-panel', 'data-nf-action': 'settings-impact-preview' },
              h('h4', null, '保存后会影响什么'),
              impactPreview.map(item =>
                h(
                  'div',
                  { key: item.id, className: 'nf-impact-row', 'data-nf-impact': item.id },
                  h('div', null, h('b', null, item.title), h('div', { className: 'nf-hint', style: { margin: 0 } }, item.detail)),
                ),
              ),
              h('div', { className: 'nf-hint', style: { marginTop: 8 } }, '这是按本地改动算的预览，点「保存」后才写盘；不改变已定稿正文。'),
            )
          : null,
        h(
          'div',
          { className: 'nf-panel' },
          h('h4', null, '这本书'),
          field('title', '书名'),
          field('genre', '题材'),
          field('style', '文风'),
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0 14px' } },
            field('targetWords', '总字数', { inputMode: 'numeric' }),
            field('chapterWords', '每章字数', { inputMode: 'numeric' }),
            field('targetChapters', '全书章数', { inputMode: 'numeric' }),
            field('batchSize', '每批章数', { inputMode: 'numeric' }),
          ),
          h('div', { className: 'nf-hint', style: { margin: '6px 0 0' } }, '全书章数决定什么时候收尾：写到最后一段，墨阁会开始回收伏笔、走向结局。改了总字数会自动重算章数。'),
        ),
        state.arcCoverage &&
        Number(state.arcCoverage.segments) > 0 &&
        Number(state.arcCoverage.covered) !== Number(state.totalChapters) &&
        !(state.scale?.rollingArc && Number(state.arcCoverage.covered) < Number(state.totalChapters))
          ? h(
              'div',
              { className: 'nf-panel', 'data-nf-action': 'arc-sync' },
              h('h4', null, '章位表需要按新目标重排'),
              h('div', { className: 'nf-hint', style: { marginBottom: 10 } }, `章位表目前覆盖到第 ${state.arcCoverage.covered} 章；全书目标是 ${state.totalChapters} 章。不重排的话，超出旧范围的新章会被当成最后一段（收尾段）来规划。重排只重新分配各段章数，保留段名、处境、必须发生与回收伏笔；已有定稿不改。`),
              h(
                'div',
                { className: 'nf-airow' },
                h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 180 }, 'data-nf-action': 'arc-rebalance', disabled: busy || arcBusy, onClick: () => void fixArc() }, arcBusy ? '正在重排…' : '按目标章数重排章位表'),
                h('button', { type: 'button', className: 'nf-btn', style: { flex: 'none' }, onClick: () => void navigate({ name: 'blueprint', book: dir, tab: 'arc' }) }, '去章位表看看'),
              ),
            )
          : null,
        h(
          'div',
          { className: 'nf-panel' },
          h('h4', null, '我的写法'),
          h(
            'div',
            { className: 'nf-hint', style: { marginBottom: 10 } },
            '贴一段你自己写的样文，墨阁会提炼出「怎么写」的规律（句子长短、对话习惯、视角、语气），存成这本书的写法说明；以后写正文、审校、返修都按它来。也可以自己改。',
          ),
          h('textarea', {
            className: 'nf-textarea',
            rows: 5,
            value: profile,
            placeholder: '还没有写法说明。可以贴样文自动提炼，也可以直接写，例如：\n- 句子以 8–15 字为主，长句只用在情绪顶不住的地方。\n- 对话不加「他冷冷地说」，靠动作。',
            'data-nf-input': 'style-profile',
            onChange: event => setProfile(event.target.value),
          }),
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 } },
            h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 108 }, 'data-nf-action': 'save-style', disabled: styleBusy, onClick: () => void saveStyle() }, styleBusy ? '保存中…' : '保存写法'),
            profile.trim().length > 0
              ? h('button', { type: 'button', className: 'nf-btn', style: { flex: 'none' }, disabled: styleBusy, onClick: () => setProfile('') }, '清空')
              : null,
          ),
          // 两块分开：改写法说明 / 从样文提炼。原来只有一句「或者…」，按钮夹在中间容易点错
          h(
            'div',
            { className: 'nf-sub-head' },
            h('b', null, '或者：从样文提炼'),
            h('span', null, '贴 200 字以上你自己写的东西——越像这本书想要的语感越好。'),
          ),
          h('textarea', {
            className: 'nf-textarea',
            rows: 4,
            value: sample,
            placeholder: '贴一段样文…',
            'data-nf-input': 'style-sample',
            onChange: event => setSample(event.target.value),
          }),
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 } },
            h('button', { type: 'button', className: 'nf-btn', style: { flex: 'none' }, 'data-nf-action': 'learn-style', disabled: styleBusy, onClick: () => void learnStyle() }, styleBusy ? '正在提炼…' : '提炼写法'),
            styleNotice ? h('span', { style: { fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' }, role: 'status' }, styleNotice) : null,
          ),
        ),
        h(AuthorRules, { s }),
        h(ModePanel, { key: `mode:${state.mode}:${state.budget?.max ?? 0}`, s }),
        h(
          'div',
          { className: 'nf-panel' },
          h('h4', null, '模型'),
          h(
            'div',
            { style: { fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)', marginBottom: 10, lineHeight: 1.6 } },
            `留「跟随 DSH 默认」时，工作台（面板）里的任务使用 DSH 全局默认模型：${fallbackRef || '未取到（请先在 DSH 里配置默认模型）'}。在对话里让墨阁写时，跟随那个会话当前选的模型——两边不保证是同一个。给某一项单独指定后，只有那一类调用走这个模型。`,
          ),
          h(
            'div',
            { className: 'nf-hint', style: { marginBottom: 10 }, 'data-nf-action': 'model-actual' },
            `工作台实际使用：${actualModelsLine}`,
          ),
          select('writer', '写正文'),
          select('reviewer', '审校'),
          select('planner', '规划章纲'),
          select('summary', '摘要与事实回写'),
        ),
        h(
          'div',
          { className: 'nf-panel', 'data-nf-action': 'tuning-settings' },
          h('h4', null, '写作规则（本书）'),
          h('div', { className: 'nf-hint', style: { marginBottom: 8 } }, '这些是本书覆盖：留空就跟随插件默认；保存后从下一章 / 下一次审校起生效。规则改动不会回写已有定稿。'),
          h('div', { className: 'nf-hint', style: { marginBottom: 8 } }, '字数门比例按每章目标字数：下限（0=关闭下限门）、理想上限（1.00–1.50）、硬上限（0=只提醒，开启时须大于理想上限）。预设按钮按「下限 / 理想上限 / 硬上限」回填三项，仍可逐项手改。'),
          h(
            'div',
            { className: 'nf-sourcehint' },
            h('span', { className: 'nf-srclabel' }, overriddenTuning.length > 0 ? '本书覆盖：' : '当前写作规则全部跟随插件默认。'),
            overriddenTuning.map(([key, label]) =>
              h('button', { key, type: 'button', className: 'nf-sourcechip', title: '清除本书覆盖；点保存后生效', 'data-nf-action': `tuning-reset-${key}`, onClick: () => setForm({ ...form, [key]: '' }) }, `${label} ×`),
            ),
            overriddenTuning.length > 0 ? h('span', { className: 'nf-hint', style: { margin: 0 } }, '点 × 恢复默认（点保存后生效）') : null,
          ),
          h(
            'div',
            { className: 'nf-formgrid' },
            h(
              'div',
              { className: 'nf-field' },
              h('label', null, '写手温度'),
              h('input', { type: 'number', step: '0.05', min: 0, max: 1.5, value: form.temperature, placeholder: `跟随插件默认（${state.tuningDefaults?.temperature ?? 0.85}）`, 'data-nf-input': 'tuning-temperature', onChange: event => setForm({ ...form, temperature: event.target.value }) }),
            ),
            h(
              'div',
              { className: 'nf-field' },
              h('label', null, '万能副词预算'),
              h('input', { type: 'number', min: 1, max: 50, value: form.adverbBudget, placeholder: `跟随插件默认（${state.tuningDefaults?.adverbBudget ?? 5}）`, 'data-nf-input': 'tuning-adverb', onChange: event => setForm({ ...form, adverbBudget: event.target.value }) }),
            ),
            h(
              'div',
              { className: 'nf-field' },
              h('label', null, '接缝硬门'),
              h(
                'select',
                { className: 'nf-select', value: form.seamGate, 'data-nf-input': 'tuning-seam', onChange: event => setForm({ ...form, seamGate: event.target.value }) },
                h('option', { value: '' }, '跟随插件默认（只提醒）'),
                h('option', { value: 'warn' }, '只提醒'),
                h('option', { value: 'block' }, '硬拦'),
              ),
            ),
            h(
              'div',
              { className: 'nf-field' },
              h('label', null, '字数硬门（下限）'),
              h('input', {
                type: 'number',
                step: '0.01',
                min: 0,
                max: 0.99,
                value: form.minWordsRatio,
                placeholder: '未启用（旧书默认）；新书默认 0.85',
                'aria-label': '字数下限门比例',
                'data-nf-input': 'tuning-min-words',
                onChange: event => setForm({ ...form, minWordsRatio: event.target.value }),
              }),
            ),
            h(
              'div',
              { className: 'nf-field' },
              h('label', null, '字数门预设'),
              h(
                'div',
                { style: { display: 'flex', gap: 6, flexWrap: 'wrap' }, 'data-nf-input': 'tuning-gate-presets' },
                Object.entries(LENGTH_PRESET_UI).map(([id, preset]) =>
                  h(
                    'button',
                    {
                      key: id,
                      type: 'button',
                      className: `nf-btn${formGateActive(preset) ? ' primary' : ''}`,
                      style: { flex: 'none', height: 28, padding: '0 8px', fontSize: 11 },
                      'aria-pressed': formGateActive(preset),
                      'data-nf-action': `tuning-gate-preset-${id}`,
                      title: `下限 ${Math.round(preset.minRatio * 100)}% / 理想上限 ${Math.round(preset.aimRatio * 100)}% / 硬上限 ${Math.round(preset.hardRatio * 100)}%`,
                      onClick: () => applyTuningGatePreset(id),
                    },
                    `${preset.label} ${Math.round(preset.minRatio * 100)}/${Math.round(preset.aimRatio * 100)}/${Math.round(preset.hardRatio * 100)}`,
                  ),
                ),
                h('span', { className: 'nf-hint', style: { margin: 0, flexBasis: '100%' } }, formGateIsPreset ? '' : '当前未匹配预设（自定义或旧书默认）'),
              ),
            ),
            h(
              'div',
              { className: 'nf-field' },
              h('label', null, '理想上限'),
              h('input', {
                type: 'number',
                step: '0.01',
                min: 1,
                max: 1.5,
                value: form.aimMaxRatio,
                placeholder: '跟随默认（1.15）',
                'aria-label': '理想上限比例（1.00–1.50）',
                'data-nf-input': 'tuning-aim-max',
                onChange: event => setForm({ ...form, aimMaxRatio: event.target.value }),
              }),
            ),
            h(
              'div',
              { className: 'nf-field' },
              h('label', null, '硬上限'),
              h('input', {
                type: 'number',
                step: '0.01',
                min: 0,
                max: 2,
                value: form.maxWordsRatio,
                placeholder: '跟随默认（1.35）',
                'aria-label': '硬上限比例（0=只提醒，开启时须大于理想上限）',
                'data-nf-input': 'tuning-max-words',
                onChange: event => setForm({ ...form, maxWordsRatio: event.target.value }),
              }),
            ),
            h(
              'div',
              { className: 'nf-field' },
              h('label', null, '自动返修'),
              h(
                'select',
                { className: 'nf-select', value: form.autoRevise, 'data-nf-input': 'tuning-autorevise', onChange: event => setForm({ ...form, autoRevise: event.target.value }) },
                h('option', { value: '' }, `跟随插件默认（${state.tuningDefaults?.autoRevise === false ? '关闭' : '开启'}）`),
                h('option', { value: 'true' }, '开启'),
                h('option', { value: 'false' }, '关闭'),
              ),
            ),
            h(
              'div',
              { className: 'nf-field' },
              h('label', null, '单章自动返修最多轮数'),
              h('input', { type: 'number', min: 0, max: 5, value: form.maxReviseAttempts, placeholder: `跟随插件默认（${state.tuningDefaults?.maxReviseAttempts ?? 2}）`, 'data-nf-input': 'tuning-revise-attempts', onChange: event => setForm({ ...form, maxReviseAttempts: event.target.value }) }),
            ),
            h(
              'div',
              { className: 'nf-field' },
              h('label', null, '定稿后回写设定'),
              h(
                'select',
                { className: 'nf-select', value: form.factsWriteback, 'data-nf-input': 'tuning-facts', onChange: event => setForm({ ...form, factsWriteback: event.target.value }) },
                h('option', { value: '' }, `跟随插件默认（${state.tuningDefaults?.factsWriteback === false ? '关闭' : '开启'}）`),
                h('option', { value: 'true' }, '开启'),
                h('option', { value: 'false' }, '关闭'),
              ),
            ),
            h(
              'div',
              { className: 'nf-field' },
              h('label', null, '角色视界（读取+定稿更新）'),
              h(
                'select',
                { className: 'nf-select', value: form.characterMinds, 'data-nf-input': 'tuning-minds', onChange: event => setForm({ ...form, characterMinds: event.target.value }) },
                h('option', { value: '' }, `跟随插件默认（${state.tuningDefaults?.characterMinds === false ? '关闭' : '开启'}）`),
                h('option', { value: 'true' }, '开启（读取 + 定稿更新）'),
                h('option', { value: 'false' }, '关闭（不读不写）'),
              ),
              h('div', { className: 'nf-hint' }, '总开关：关闭后已有的角色视界也不进规划/写章/审校/返修，定稿后也不再整理；开启后读取已整理视界，并在定稿后由事实回写自动更新（可独立于 factsWriteback：facts 关、这里开时只整理视界）。'),
            ),
            h(
              'div',
              { className: 'nf-field' },
              h('label', null, '角色参演（草稿层）'),
              h(
                'select',
                { className: 'nf-select', value: form.characterPerformance, 'data-nf-input': 'tuning-performance', onChange: event => setForm({ ...form, characterPerformance: event.target.value }) },
                h('option', { value: '' }, `跟随插件默认（${state.tuningDefaults?.characterPerformance === false ? '关闭' : '开启'}）`),
                h('option', { value: 'true' }, '开启'),
                h('option', { value: 'false' }, '关闭'),
              ),
              h('div', { className: 'nf-hint' }, '开启：在场角色按各自私有视界先演，经最小边界评审后，已批准的台词/动作强制进入草稿；不自动改正史、不越过定稿门。关闭：直接写。若角色视界总开关关闭，参演会自动跳过。'),
            ),
          ),
          h(
            'div',
            { className: 'nf-field' },
            h('label', null, '本书禁写表达（每行一条正则）'),
            h('textarea', { className: 'nf-textarea', rows: 3, value: form.forbiddenPatterns, placeholder: '例如：缓缓|微微|轻轻（留空 = 只用插件全局规则）', 'data-nf-input': 'tuning-forbidden', onChange: event => setForm({ ...form, forbiddenPatterns: event.target.value }) }),
          ),
          h('label', { className: 'nf-runcheck' }, h('input', { type: 'checkbox', checked: form.skipReview === 'true', onChange: event => setForm({ ...form, skipReview: event.target.checked ? 'true' : '' }) }), ' 本书默认跳过模型审校（危险；仍过行文 / 章纲的确定性门）'),
          h('div', { className: 'nf-hint', style: { marginTop: 8 } }, '影响范围：写手温度 / 副词预算 / 禁写从下一章起；字数硬门从下一次定稿起（留空或 0 = 只提醒、不拦；新书建书时默认 0.85）；自动返修、轮数、跳过审校从下一次审校或返修起；角色参演从下一次写章起；定稿回写从下一次定稿起。'),
        ),

        // 保存行紧跟表单
        h(
          'div',
          { style: { display: 'flex', gap: 8, alignItems: 'center' } },
          h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 132 }, 'data-nf-action': 'save-settings', disabled: busy, onClick: () => void save() }, busy ? '保存中…' : '保存'),
          h('button', { type: 'button', className: 'nf-btn', onClick: () => void back() }, '返回'),
          s.error ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' }, role: 'alert' }, s.error) : s.notice ? h('span', { style: { fontSize: 12.5, color: 'var(--dsw-alias-label-secondary)' } }, s.notice) : null,
        ),

        // 试跑：只比较，不落正文（收进「高级」）
        advanced
          ? null
          : h(
              'button',
              {
                type: 'button',
                className: 'nf-sec-link',
                style: { alignSelf: 'flex-start' },
                'data-nf-action': 'settings-advanced',
                onClick: () => setAdvanced(true),
              },
              '高级：用两个模型各写一段做对比…',
            ),
        advanced
          ? h(
          'div',
          { className: 'nf-panel' },
          h(
            'div',
            { className: 'nf-sec-head' },
            h('h4', { style: { margin: 0 } }, '模型试跑'),
            h('button', { type: 'button', className: 'nf-sec-link', 'data-nf-action': 'settings-advanced-close', onClick: () => setAdvanced(false) }, '收起'),
          ),
          h('div', { className: 'nf-hint' }, '同一段提示词，用两个模型各写一小段（约 200 字）。只比较，不写进正文，也不会改动任何章节。'),
          h('textarea', {
            className: 'nf-textarea',
            rows: 2,
            value: tryPrompt,
            placeholder: '例如：写一段 200 字以内的开场，雨夜、旧书店、一个不请自来的人。',
            'data-nf-input': 'try-prompt',
            onChange: event => setTryPrompt(event.target.value),
          }),
          h(
            'div',
            { className: 'nf-trygrid' },
            h('div', { className: 'nf-field' }, h('label', null, '模型 A'), h('select', { className: 'nf-select', 'data-nf-model': 'try-a', value: tryA, onChange: event => setTryA(event.target.value) }, options(tryA))),
            h('div', { className: 'nf-field' }, h('label', null, '模型 B'), h('select', { className: 'nf-select', 'data-nf-model': 'try-b', value: tryB, onChange: event => setTryB(event.target.value) }, options(tryB))),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 8, marginTop: 10 } },
            h(
              'button',
              {
                type: 'button',
                className: 'nf-btn primary',
                style: { flex: 'none', minWidth: 132 },
                'data-nf-action': 'try-run',
                disabled: trying,
                onClick: async () => {
                  if (trying) return
                  setTrying(true)
                  setTryResult(null)
                  try {
                    setTryResult(await post('/llm/try', { book: dir, prompt: tryPrompt.trim(), a: tryA, b: tryB }))
                  } catch (error) {
                    set({ error: messageOf(error) })
                  } finally {
                    setTrying(false)
                  }
                },
              },
              trying ? '正在写…' : '各写一段',
            ),
            h('button', { type: 'button', className: 'nf-btn', onClick: () => setTryResult(null) }, '清空结果'),
          ),
            tryResult
              ? h(
                  'div',
                  { className: 'nf-trygrid', style: { marginTop: 14 } },
                  h(TryCard, { label: 'A', item: tryResult.a }),
                  h(TryCard, { label: 'B', item: tryResult.b }),
                )
              : null,
          )
            : null,
        h(ProjectWorkbench, { key: `project:${dir}`, s, dir }),
      )
    }

    /**
     * 项目层小面板：只读素材库、系列正史（冻结读集）、提案收件箱。
     * 所有写入仍由作者点按钮触发；素材与系列正史都不会自动写进书的正史。
     */
    function ProjectWorkbench({ s, dir }) {
      const [refForm, setRefForm] = React.useState({ title: '', kind: 'excerpt', uses: 'world,plot', author: '', rights: '', text: '' })
      const [refMsg, setRefMsg] = React.useState('')
      const [seriesForm, setSeriesForm] = React.useState({ id: '', title: '', slot: '', storyOrder: '', readsThrough: '' })
      const [pubText, setPubText] = React.useState('')
      const [pubConfirm, setPubConfirm] = React.useState(false)
      const [busy, setBusy] = React.useState('')
      const [msg, setMsg] = React.useState('')
      React.useEffect(() => {
        if (dir) void loadProjectPanels(dir)
      }, [dir])
      if (!dir) return null
      const refs = s.references?.references ?? []
      const proposals = s.proposals ?? []
      const seriesStatus = s.seriesStatus ?? null
      const series = seriesStatus?.series ?? null
      const projectErrors = s.projectErrors ?? {}
      const run = async (key, fn) => {
        if (busy) return
        setBusy(key)
        setMsg('')
        try {
          await fn()
          await loadProjectPanels(dir)
        } catch (error) {
          setMsg(messageOf(error))
        } finally {
          setBusy('')
        }
      }
      const addRef = () =>
        run('ref-add', async () => {
          if (refForm.title.trim().length === 0 || refForm.text.trim().length < 20) throw new Error('素材需要标题和至少 20 字正文。')
          await post('/reference', {
            book: dir,
            title: refForm.title.trim(),
            kind: refForm.kind,
            uses: refForm.uses.split(/[,，\s]+/u).map(item => item.trim()).filter(Boolean),
            author: refForm.author.trim(),
            rights: refForm.rights.trim(),
            text: refForm.text,
          })
          setRefForm({ title: '', kind: 'excerpt', uses: 'world,plot', author: '', rights: '', text: '' })
          setRefMsg('已保存为只读快照；它只会作为参考证据出现，不会自动写进设定或正文。')
        })
      const join = () =>
        run('series-join', async () => {
          if (seriesForm.id.trim().length === 0) throw new Error('先填系列 id（小写字母、数字、短横线）。')
          const body = { book: dir, id: seriesForm.id.trim(), title: seriesForm.title.trim() }
          if (seriesForm.slot !== '') body.slot = Number(seriesForm.slot)
          if (seriesForm.storyOrder !== '') body.storyOrder = Number(seriesForm.storyOrder)
          if (seriesForm.readsThrough !== '') body.readsThrough = Number(seriesForm.readsThrough)
          await post('/series/join', body)
          setMsg('已加入系列；本书只会读声明 reads_through 及以下的已发布正史。')
        })
      const publish = () =>
        run('series-publish', async () => {
          if (!pubConfirm) throw new Error('发布到系列正史需要先勾选确认。')
          await post('/series/publish', { book: dir, text: pubText, confirm: true })
          setPubText('')
          setPubConfirm(false)
          setMsg('已发布新的系列正史 revision；其它书不会自动提高 reads_through。')
        })
      const settle = (item, action) =>
        run(`proposal-${item.id}`, async () => {
          await post('/proposal/resolve', { book: dir, id: item.id, action, adoptedAs: action === 'adopt' ? 'author-marked' : '' })
          setMsg(action === 'adopt' ? '已记作采用；请确认对应修改已通过原编辑器保存。' : '已拒绝这条提案。')
        })
      return h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'nf-panel', 'data-nf-panel': 'proposal-inbox' },
          h('h4', null, `提案收件箱${proposals.length ? ` · ${proposals.length} 条待处理` : ''}`),
          h('div', { className: 'nf-hint' }, 'AI 辅助与角色代理只产提案；采用/拒绝在这里记账，真正写盘仍走对应编辑器。'),
          projectErrors.proposals
            ? h('div', { className: 'nf-err', role: 'alert', 'data-nf-error': 'proposals' }, `提案读取失败：${projectErrors.proposals}${proposals.length > 0 ? '（下面显示的是上次成功读到的列表）' : ''}`)
            : null,
          proposals.length === 0 && !projectErrors.proposals
            ? h('div', { className: 'nf-hint' }, '现在没有待处理的提案。')
            : h(
                'div',
                { style: { display: 'grid', gap: 8, marginTop: 8 } },
                proposals.map(item => {
                  const preview = proposalPreview(item)
                  return h(
                    'div',
                    { key: item.id, className: 'nf-hint', style: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 10, padding: 10, margin: 0 } },
                    h('div', { style: { fontWeight: 600 } }, item.title || item.kind, ` · ${item.source || ''}`),
                    preview ? h('div', { style: { marginTop: 4 } }, String(preview).slice(0, 240)) : null,
                    h(
                      'div',
                      { style: { display: 'flex', gap: 8, marginTop: 6 } },
                      h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': `proposal-adopt:${item.id}`, disabled: Boolean(busy), onClick: () => void settle(item, 'adopt') }, '记作已采用'),
                      h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': `proposal-reject:${item.id}`, disabled: Boolean(busy), onClick: () => void settle(item, 'reject') }, '拒绝'),
                    ),
                  )
                }),
              ),
          msg ? h('div', { className: 'nf-hint', role: 'status' }, msg) : null,
        ),
        h(
          'div',
          { className: 'nf-panel', 'data-nf-panel': 'references' },
          h('h4', null, `素材参考（只读）${refs.length ? ` · ${refs.length} 份` : ''}`),
          h('div', { className: 'nf-hint' }, '素材快照只作为「参考素材证据」进入上下文，带来源/定位/快照哈希；不是本书正史，不会自动改设定或角色视界。'),
          projectErrors.references
            ? h('div', { className: 'nf-err', role: 'alert', 'data-nf-error': 'references' }, `素材读取失败：${projectErrors.references}${refs.length > 0 ? '（下面显示的是上次成功读到的列表）' : ''}`)
            : null,
          refs.length === 0 && !projectErrors.references
            ? h('div', { className: 'nf-hint' }, '还没有素材。贴一段参考文字，存成只读快照。')
            : h(
                'div',
                { style: { display: 'grid', gap: 6, marginTop: 8 } },
                refs.map(item =>
                  h(
                    'div',
                    { key: item.id, className: 'nf-hint', style: { display: 'flex', justifyContent: 'space-between', gap: 8, margin: 0 } },
                    h('span', null, h('b', null, item.title), ` · ${item.id} · 用途 ${(item.uses ?? []).join('/')} · 快照 ${item.snapshot}`),
                    h(
                      'span',
                      { style: { display: 'flex', gap: 6, flex: 'none' } },
                      h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': `reference-propose:${item.id}`, disabled: Boolean(busy), onClick: () => void run(`ref-prop-${item.id}`, () => post('/reference/propose', { book: dir, id: item.id })) }, '转为提案'),
                      h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': `reference-remove:${item.id}`, disabled: Boolean(busy), onClick: () => void run(`ref-del-${item.id}`, () => post('/reference/remove', { book: dir, id: item.id })) }, '删除'),
                    ),
                  ),
                ),
              ),
          h(
            'details',
            { style: { marginTop: 10 } },
            h('summary', { style: { cursor: 'pointer', fontSize: 13 } }, '添加素材快照…'),
            h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 12px', marginTop: 8 } },
              h('div', { className: 'nf-field' }, h('label', null, '标题'), h('input', { value: refForm.title, 'data-nf-input': 'ref-title', onChange: event => setRefForm({ ...refForm, title: event.target.value }) })),
              h('div', { className: 'nf-field' }, h('label', null, '类型'), h('select', { className: 'nf-select', value: refForm.kind, 'data-nf-input': 'ref-kind', onChange: event => setRefForm({ ...refForm, kind: event.target.value }) }, h('option', { value: 'excerpt' }, '摘录'), h('option', { value: 'book' }, '素材书'), h('option', { value: 'document' }, '文档'), h('option', { value: 'notes' }, '笔记'))),
              h('div', { className: 'nf-field' }, h('label', null, '用途（style / world / plot / language）'), h('input', { value: refForm.uses, 'data-nf-input': 'ref-uses', onChange: event => setRefForm({ ...refForm, uses: event.target.value }) })),
              h('div', { className: 'nf-field' }, h('label', null, '版权/授权标记'), h('input', { value: refForm.rights, placeholder: '作者提供/仅供本书参考', 'data-nf-input': 'ref-rights', onChange: event => setRefForm({ ...refForm, rights: event.target.value }) })),
            ),
            h('div', { className: 'nf-field' }, h('label', null, '参考正文'), h('textarea', { className: 'nf-textarea', rows: 4, value: refForm.text, 'data-nf-input': 'ref-text', onChange: event => setRefForm({ ...refForm, text: event.target.value }) })),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 } }, h('button', { type: 'button', className: 'nf-btn primary', 'data-nf-action': 'reference-add', disabled: Boolean(busy), onClick: () => void addRef() }, busy === 'ref-add' ? '保存中…' : '存为只读快照'), refMsg ? h('span', { className: 'nf-hint', role: 'status', style: { margin: 0 } }, refMsg) : null),
          ),
        ),
        h(
          'div',
          { className: 'nf-panel', 'data-nf-panel': 'series' },
          h('h4', null, `系列书${series ? ` · ${series.title || series.id}` : '（可选）'}`),
          h('div', { className: 'nf-hint' }, '系列只提供共享正史和冻结读集；每本书仍有自己的章节、锁、预算与角色视界。发布到系列正史必须作者显式确认，不会自动把后续卷内容回灌旧书。'),
          projectErrors.series
            ? h('div', { className: 'nf-err', role: 'alert', 'data-nf-error': 'series' }, `系列信息读取失败：${projectErrors.series}${series ? '（下面显示的是上次成功读到的信息）' : ''}`)
            : null,
          series
            ? h(
                'div',
                { className: 'nf-hint', style: { marginTop: 8 } },
                  h('div', null, `系列 id：${series.id} · 本书位置 ${series.slot || '—'} · 故事顺序 ${series.storyOrder || '—'}`),
                  h('div', null, `本书冻结读集：r${String(series.readsThrough).padStart(4, '0')} · 系列最新已发布：r${String(series.currentRevision).padStart(4, '0')}${series.latestAvailable ? '（未读的部分不会进入本书上下文）' : ''}`),
                  h('div', null, `成员：${(series.books ?? []).map(book => `${book.title || book.slug}（读数 r${String(book.readsThrough).padStart(4, '0')}）`).join('、') || '仅本书'}`),
                  seriesStatus?.canon?.text ? h('pre', { style: { whiteSpace: 'pre-wrap', fontFamily: 'inherit', marginTop: 6 } }, seriesStatus.canon.text.slice(0, 800)) : h('div', null, '本书声明的冻结读集还是空白。'),
                )
            : null,
          h(
            'details',
            { style: { marginTop: 10 } },
            h('summary', { style: { cursor: 'pointer', fontSize: 13 } }, series ? '调整本书的系列归属 / 冻结读集…' : '加入或创建一个系列…'),
            h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 12px', marginTop: 8 } },
              h('div', { className: 'nf-field' }, h('label', null, '系列 id'), h('input', { value: seriesForm.id, placeholder: 'shen-yan', 'data-nf-input': 'series-id', onChange: event => setSeriesForm({ ...seriesForm, id: event.target.value }) })),
              h('div', { className: 'nf-field' }, h('label', null, '系列名（新建时用）'), h('input', { value: seriesForm.title, 'data-nf-input': 'series-title', onChange: event => setSeriesForm({ ...seriesForm, title: event.target.value }) })),
              h('div', { className: 'nf-field' }, h('label', null, '本书位置（slot）'), h('input', { value: seriesForm.slot, inputMode: 'numeric', 'data-nf-input': 'series-slot', onChange: event => setSeriesForm({ ...seriesForm, slot: event.target.value }) })),
              h('div', { className: 'nf-field' }, h('label', null, '故事顺序 story_order'), h('input', { value: seriesForm.storyOrder, inputMode: 'decimal', 'data-nf-input': 'series-order', onChange: event => setSeriesForm({ ...seriesForm, storyOrder: event.target.value }) })),
              h('div', { className: 'nf-field' }, h('label', null, '冻结读集 reads_through（留空=加入时最新）'), h('input', { value: seriesForm.readsThrough, inputMode: 'numeric', placeholder: '0', 'data-nf-input': 'series-reads', onChange: event => setSeriesForm({ ...seriesForm, readsThrough: event.target.value }) })),
            ),
            h('button', { type: 'button', className: 'nf-btn primary', 'data-nf-action': 'series-join', disabled: Boolean(busy), onClick: () => void join() }, busy === 'series-join' ? '保存中…' : '加入系列'),
          ),
          series
            ? h(
                'details',
                { style: { marginTop: 8 } },
                h('summary', { style: { cursor: 'pointer', fontSize: 13 } }, '把已发布内容发布为系列正史新 revision…'),
                h('div', { className: 'nf-hint', style: { marginTop: 6 } }, '这是不可逆的共享发布，不是完本自动动作；发布后新 revision 只对声明读到的后续书可见。'),
                h('textarea', { className: 'nf-textarea', rows: 4, value: pubText, placeholder: '写清已发布的事件 / 人物现状 / 设定；至少 20 字。', 'data-nf-input': 'series-publish-text', onChange: event => setPubText(event.target.value) }),
                h('label', { className: 'nf-runcheck' }, h('input', { type: 'checkbox', checked: pubConfirm, 'data-nf-input': 'series-publish-confirm', onChange: event => setPubConfirm(event.target.checked) }), ' 我确认这是作者定稿的系列正史内容，发布为新 revision'),
                h('button', { type: 'button', className: 'nf-btn primary', 'data-nf-action': 'series-publish', disabled: Boolean(busy) || !pubConfirm, onClick: () => void publish() }, busy === 'series-publish' ? '发布中…' : '发布新 revision'),
              )
            : null,
          msg ? h('div', { className: 'nf-hint', role: 'status' }, msg) : null,
        ),
      )
    }

    function readForm(state) {
      return {
        title: state?.title ?? '',
        genre: state?.genre ?? '',
        style: state?.style ?? '',
        targetWords: String(state?.targetWords ?? ''),
        chapterWords: String(state?.chapterWords ?? ''),
        batchSize: String(state?.batchSize ?? 5),
        targetChapters: String(state?.totalChapters ?? ''),
        writer: state?.models?.writer ?? '',
        reviewer: state?.models?.reviewer ?? '',
        planner: state?.models?.planner ?? '',
        summary: state?.models?.summary ?? '',
        temperature: state?.tuningSettings?.temperature === '' || state?.tuningSettings?.temperature == null ? '' : String(state.tuningSettings.temperature),
        adverbBudget: state?.tuningSettings?.adverbBudget === '' || state?.tuningSettings?.adverbBudget == null ? '' : String(state.tuningSettings.adverbBudget),
        seamGate: state?.tuningSettings?.seamGate ?? '',
        minWordsRatio: state?.tuningSettings?.minWordsRatio === '' || state?.tuningSettings?.minWordsRatio == null ? '' : String(state.tuningSettings.minWordsRatio),
        aimMaxRatio: state?.tuningSettings?.aimMaxRatio === '' || state?.tuningSettings?.aimMaxRatio == null ? '' : String(state.tuningSettings.aimMaxRatio),
        maxWordsRatio: state?.tuningSettings?.maxWordsRatio === '' || state?.tuningSettings?.maxWordsRatio == null ? '' : String(state.tuningSettings.maxWordsRatio),
        skipReview: state?.tuningSettings?.skipReview ? 'true' : '',
        forbiddenPatterns: (state?.tuningSettings?.forbiddenPatterns ?? []).join('\n'),
        autoRevise: state?.tuningSettings?.autoRevise == null ? '' : state.tuningSettings.autoRevise ? 'true' : 'false',
        maxReviseAttempts: state?.tuningSettings?.maxReviseAttempts == null ? '' : String(state.tuningSettings.maxReviseAttempts),
        factsWriteback: state?.tuningSettings?.factsWriteback == null ? '' : state.tuningSettings.factsWriteback ? 'true' : 'false',
        characterMinds: state?.tuningSettings?.characterMinds == null ? '' : state.tuningSettings.characterMinds ? 'true' : 'false',
        characterPerformance: state?.tuningSettings?.characterPerformance == null ? '' : state.tuningSettings.characterPerformance ? 'true' : 'false',
      }
    }

    /**
     * 保存前的只读影响预览：只根据「本地已改的表单 + 当前已保存 state」算，不写盘、不调模型。
     * 不预测模型下一步写什么，只说明确定性范围：章数重算、未定稿/已定稿影响与字数门生效时机。
     */
    function settingsImpactPreview(state, form) {
      if (!state || !form) return []
      const before = readForm(state)
      const changed = key => String(form[key] ?? '') !== String(before[key] ?? '')
      const positiveInt = (raw, max) => {
        if (raw === '' || raw === null || raw === undefined) return null
        const n = Math.round(Number(raw))
        return Number.isFinite(n) && n > 0 && n <= max ? n : null
      }
      const finalized = Number(state.finalized) || 0
      const planned = Number(state.planned) || 0
      const items = []
      const scaleChanges = []
      const curWords = positiveInt(before.targetWords, Number.MAX_SAFE_INTEGER)
      const curEach = positiveInt(before.chapterWords, 50000)
      const curChapters = positiveInt(before.targetChapters, 2000) ?? positiveInt(state.totalChapters, 2000)
      const nextWords = changed('targetWords') ? positiveInt(form.targetWords, Number.MAX_SAFE_INTEGER) : curWords
      const nextEach = changed('chapterWords') ? positiveInt(form.chapterWords, 50000) : curEach
      const explicitChapters = changed('targetChapters') ? positiveInt(form.targetChapters, 2000) : null
      if (changed('targetWords') && nextWords !== null && nextWords !== curWords) scaleChanges.push(`目标总字数 ${curWords ?? '—'} → ${nextWords}`)
      if (changed('chapterWords') && nextEach !== null && nextEach !== curEach) scaleChanges.push(`每章字数 ${curEach ?? '—'} → ${nextEach}`)
      if (changed('targetChapters') && explicitChapters !== null && explicitChapters !== curChapters) scaleChanges.push(`全书章数 ${curChapters ?? '—'} → ${explicitChapters}`)
      let predictedChapters = curChapters
      if (explicitChapters !== null) predictedChapters = explicitChapters
      else if ((changed('targetWords') || changed('chapterWords')) && nextWords !== null && nextEach !== null && explicitChapters === null) {
        predictedChapters = Math.max(3, Math.round(nextWords / Math.max(500, nextEach)))
        if (predictedChapters !== curChapters) scaleChanges.push(`目标章数按新字数自动重算 ${curChapters ?? '—'} → ${predictedChapters}`)
      }
      const hasInvalidScale = (changed('targetWords') && nextWords === null && String(form.targetWords ?? '') !== '')
        || (changed('chapterWords') && nextEach === null && String(form.chapterWords ?? '') !== '')
        || (changed('targetChapters') && explicitChapters === null && String(form.targetChapters ?? '') !== '')
      if (scaleChanges.length > 0 && !hasInvalidScale) {
        const lessThanFinalized = predictedChapters !== null && predictedChapters < finalized
        items.push({
          id: 'scale',
          title: `篇幅与字数：${scaleChanges.join('；')}`,
          detail: `已定稿 ${finalized} 章保留不回写；${planned > 0 ? `已有章纲、尚未写正文的 ${planned} 章可能需要按新目标重排或复核` : '尚未写的章节按新目标规划'}${lessThanFinalized ? `。新章数少于已定稿 ${finalized} 章，已定稿不会删除` : ''}。保存后下一章 / 重排时生效。`,
        })
      }
      const thresholdChanged = ['minWordsRatio', 'aimMaxRatio', 'maxWordsRatio'].some(changed)
      if (thresholdChanged) {
        const parse = source => {
          const min = Number(source.minWordsRatio ?? 0)
          const aim = Number(source.aimMaxRatio)
          const hard = Number(source.maxWordsRatio ?? 0)
          if (!Number.isFinite(min) || min < 0 || min >= 1) return null
          if (!Number.isFinite(aim) || aim < 1 || aim > 1.5) return null
          if (!Number.isFinite(hard) || hard < 0 || hard > 2 || (hard > 0 && hard <= aim)) return null
          return { minRatio: min, aimRatio: aim, hardRatio: hard }
        }
        const savedPolicy = state.lengthPolicy && Number(state.lengthPolicy.aimRatio) > 0
          ? {
              minRatio: state.lengthPolicy.minGate ? Number(state.lengthPolicy.minRatio) : 0,
              aimRatio: Number(state.lengthPolicy.aimRatio),
              hardRatio: Number(state.lengthPolicy.hardRatio) || 0,
            }
          : null
        const prevPolicy = savedPolicy ?? parse(before)
        const nextPolicy = parse(form)
        const describe = policy => `下限 ${policy.minRatio > 0 ? `${Math.round(policy.minRatio * 100)}%` : '关闭'} / 理想 ${Math.round(policy.aimRatio * 100)}% / 硬上限 ${policy.hardRatio > 0 ? `${Math.round(policy.hardRatio * 100)}%` : '只提醒'}`
        if (prevPolicy && nextPolicy) {
          const prevText = describe(prevPolicy)
          const nextText = describe(nextPolicy)
          if (prevText !== nextText) {
            items.push({
              id: 'gate',
              title: `字数门：${prevText} → ${nextText}`,
              detail: `只作用于未定稿章节的扫描、写后压缩/返修与下一次定稿；已定稿 ${finalized} 章不回写。审校是否过期不因阈值变化重算，但不符合新下限/硬上限的草稿会在定稿时被拦下。`,
            })
          }
        }
      }
      return items
    }

    /**
     * 保存后对账：刷新回来的 /state 必须真的等于刚提交的值，才允许提示“已保存”。
     * 服务端可能会把空题材/文风落成“待定”、把温度四舍五入到两位；这里按服务端契约比。
     */
    function settingsMismatchOf(payload, state, profile) {
      const out = []
      const after = readForm(state)
      const push = (label, expected, actual) => {
        if (String(expected ?? '') !== String(actual ?? '')) out.push(label)
      }
      if (payload?.title !== undefined) push('书名', String(payload.title).trim(), state?.title ?? '')
      if (payload?.genre !== undefined) push('题材', String(payload.genre).trim() || '待定', state?.genre ?? '')
      if (payload?.style !== undefined) push('文风', String(payload.style).trim() || '待定', state?.style ?? '')
      for (const [key, label] of [
        ['targetWords', '目标字数'],
        ['chapterWords', '每章字数'],
        ['batchSize', '每批章数'],
        ['targetChapters', '全书章数'],
      ]) {
        if (payload?.[key] !== undefined) push(label, String(Number(payload[key])), after[key])
      }
      if (payload?.models && typeof payload.models === 'object') {
        for (const [key, value] of Object.entries(payload.models)) push(`模型(${key})`, String(value ?? '').trim(), state?.models?.[key] ?? '')
      }
      if (payload?.tuning && typeof payload.tuning === 'object') {
        const labels = {
          temperature: '写手温度',
          adverbBudget: '万能副词预算',
          seamGate: '接缝硬门',
          minWordsRatio: '字数硬门',
          aimMaxRatio: '理想上限',
          maxWordsRatio: '硬上限',
          skipReview: '跳过审校',
          forbiddenPatterns: '本书禁写表达',
          autoRevise: '自动返修',
          maxReviseAttempts: '自动返修轮数',
          factsWriteback: '定稿回写设定',
          characterMinds: '角色视界',
          characterPerformance: '角色参演',
        }
        for (const [key, raw] of Object.entries(payload.tuning)) {
          const label = labels[key] ?? key
          const value = raw === null || raw === undefined ? '' : raw
          if (key === 'temperature') push(label, value === '' ? '' : String(Math.round(Number(value) * 100) / 100), after.temperature)
          else if (key === 'adverbBudget') push(label, value === '' ? '' : String(Math.round(Number(value))), after.adverbBudget)
          else if (key === 'seamGate') push(label, value === '' ? '' : String(value), after.seamGate)
          else if (key === 'minWordsRatio') push(label, value === '' || Number(value) === 0 ? '' : String(Math.round(Number(value) * 100) / 100), after.minWordsRatio)
          else if (key === 'aimMaxRatio') push(label, value === '' ? '' : String(Math.round(Number(value) * 100) / 100), after.aimMaxRatio)
          else if (key === 'maxWordsRatio') push(label, Number(value) === 0 || value === '' ? '0' : String(Math.round(Number(value) * 100) / 100), after.maxWordsRatio)
          else if (key === 'maxReviseAttempts') push(label, value === '' ? '' : String(Math.round(Number(value))), after.maxReviseAttempts)
          else if (key === 'skipReview') push(label, String(value) === 'true' || value === true ? 'true' : '', after.skipReview)
          else if (['autoRevise', 'factsWriteback', 'characterMinds', 'characterPerformance'].includes(key)) {
            push(label, value === '' ? '' : String(value) === 'true' || value === true ? 'true' : 'false', after[key])
          } else if (key === 'forbiddenPatterns') {
            const expected = String(value)
              .split(/\r?\n/u)
              .map(item => item.trim())
              .filter(Boolean)
              .join('\n')
            push(label, expected, after.forbiddenPatterns)
          }
        }
      }
      if (profile !== undefined) push('我的写法', String(profile ?? '').trim(), state?.styleProfile ?? '')
      return out
    }


    /* ------------------------------------------------------------ 确认框 */

    function ConfirmDialog({ confirm }) {
      const close = () => set({ confirm: null })
      return h(
        'div',
        { className: 'nf-dialog-mask', onClick: close },
        h(
          'div',
          { className: 'nf-dialog', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': confirm.title, onClick: event => event.stopPropagation() },
          h('h3', null, confirm.title),
          confirm.message ? h('div', { className: 'nf-dialog-text' }, confirm.message) : null,
          h(
            'div',
            { className: 'nf-dialog-actions' },
            h('button', { type: 'button', className: 'nf-btn', autoFocus: true, 'data-nf-action': 'confirm-cancel', onClick: close }, confirm.cancel ?? '取消'),
            h(
              'button',
              {
                type: 'button',
                className: `nf-btn${confirm.danger ? ' danger' : ' primary'}`,
                style: { flex: 'none', minWidth: 96 },
                'data-nf-action': 'confirm-ok',
                onClick: () => {
                  const run = confirm.onOk
                  set({ confirm: null })
                  run?.()
                },
              },
              confirm.ok ?? '确定',
            ),
          ),
        ),
      )
    }

    const ask = confirm => set({ confirm })

    /** 保存撞车时的对话框：说清谁改了什么，再让作者选。 */
    function ConflictDialog({ conflict }) {
      const close = () => set({ conflict: null })
      return h(
        'div',
        { className: 'nf-dialog-mask', onClick: close },
        h(
          'div',
          { className: 'nf-dialog nf-dialog-wide', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': conflict.title, onClick: event => event.stopPropagation() },
          h('h3', null, conflict.title),
          conflict.message ? h('div', { className: 'nf-dialog-text' }, conflict.message) : null,
          conflict.preview
            ? h(
                React.Fragment,
                null,
                h('div', { className: 'nf-dialog-label' }, conflict.previewLabel ?? '磁盘上现在是这一份'),
                h('pre', { className: 'nf-conflict-preview' }, conflict.preview),
              )
            : null,
          (conflict.rows ?? []).length > 0
            ? h(
                React.Fragment,
                null,
                h('div', { className: 'nf-dialog-label' }, conflict.rowsLabel ?? '磁盘上现在是这样'),
                h(
                  'ul',
                  { className: 'nf-conflict-rows' },
                  conflict.rows.map((row, index) =>
                    h('li', { key: index }, h('b', null, row.label), h('span', null, row.value)),
                  ),
                ),
              )
            : null,
          h(
            'div',
            { className: 'nf-dialog-actions' },
            h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'conflict-cancel', onClick: close }, '先不保存'),
            (conflict.actions ?? []).map(action =>
              h(
                'button',
                {
                  key: action.label,
                  type: 'button',
                  className: `nf-btn${action.primary ? ' primary' : ''}`,
                  style: { flex: 'none', minWidth: 96 },
                  'data-nf-action': action.primary ? 'conflict-primary' : 'conflict-alt',
                  onClick: () => {
                    set({ conflict: null })
                    action.run?.()
                  },
                },
                action.label,
              ),
            ),
          ),
        ),
      )
    }


    /* ------------------------------------------------------------ 蓝图页 */

    function BlueprintView({ s }) {
      const route = s.route
      const tab = BLUEPRINT_TABS.some(([id]) => id === route.tab) ? route.tab : 'core'
      const book = route.book ?? s.book
      const running = s.job?.status === 'running' || s.actionPending === true
      const toBook = h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'to-book', onClick: () => void navigate({ name: 'book', book }) }, '回到这本书')
      const retry = h('button', { type: 'button', className: 'nf-btn', onClick: () => void navigate({ name: 'blueprint', book, tab }, { replace: true }) }, '重试')

      let body
      let hasData = false
      if (!book) {
        body = h('div', { className: 'nf-panel', style: { maxWidth: 560 } }, h('h4', null, '还没有选中一本书'), h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'to-shelf', onClick: () => void navigate({ name: 'shelf' }) }, '回到书架'))
      } else {
        const data = tab === 'world' ? s.world : tab === 'minds' ? s.minds : tab === 'map' ? s.map : s.blueprint
        hasData = Boolean(data)
        if (!data) {
          body = h(
            'div',
            { className: 'nf-panel', style: { maxWidth: 560 } },
            h('h4', null, s.error ? '这一页打不开' : '正在打开…'),
            s.error ? h('div', { className: 'nf-hint' }, s.error) : null,
            h('div', { style: { display: 'flex', gap: 8 } }, toBook, s.error ? retry : null),
          )
        } else if (tab === 'core') body = h(CoreTab, { key: `core:${JSON.stringify(data.idea ?? null).length}:${data.title}`, s, data, book, running })
        else if (tab === 'master') body = h(MasterTab, { key: `master:${data.versions?.master ?? ''}:${(data.master ?? '').length}`, s, data, book, running })
        else if (tab === 'arc') body = h(ArcTab, { key: `arc:${data.versions?.arc ?? ''}:${(data.arc?.text ?? '').length}`, s, data, book, running })
        else if (tab === 'world') body = h(WorldTab, { s, world: data, book, running })
        else if (tab === 'minds') body = h(MindsTab, { s, data, book })
        else if (tab === 'map') body = h(MapTab, { s, map: data, book, running })
        else body = h(MemoryTab, { s, data, book })
      }

      return h(
        'div',
        { className: 'nf-bp' },
        h(
          'div',
          { className: 'nf-tabs', role: 'tablist', 'aria-label': '蓝图' },
          BLUEPRINT_TABS.map(([id, label], position) =>
            h(
              'button',
              {
                key: id,
                type: 'button',
                role: 'tab',
                'aria-selected': id === tab,
                // 只有一个 tab 停在 Tab 键序列里（WAI-ARIA 的 roving tabindex），其余用左右方向键切换
                tabIndex: id === tab ? 0 : -1,
                className: `nf-tab${id === tab ? ' on' : ''}`,
                'data-nf-tab': id,
                onClick: () => {
                  if (id !== tab) void navigate({ name: 'blueprint', book, tab: id }, { replace: true })
                },
                onKeyDown: event => {
                  const keys = ['ArrowRight', 'ArrowLeft', 'Home', 'End']
                  if (!keys.includes(event.key)) return
                  event.preventDefault()
                  const last = BLUEPRINT_TABS.length - 1
                  const next =
                    event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? last
                        : (position + (event.key === 'ArrowRight' ? 1 : -1) + BLUEPRINT_TABS.length) % BLUEPRINT_TABS.length
                  const target = BLUEPRINT_TABS[next][0]
                  if (target !== tab) void navigate({ name: 'blueprint', book, tab: target }, { replace: true })
                },
              },
              label,
            ),
          ),
        ),
        running ? h(JobPanel, { job: s.job, s }) : null,
        !running && s.job && s.job.status !== 'running' && s.job.book === book ? h(JobDone, { job: s.job }) : null,
        s.notice ? h('div', { className: 'nf-note' }, s.notice) : null,
        s.error && hasData ? h('div', { className: 'nf-err', role: 'alert' }, s.error) : null,
        h(ImpactBox, { s }),
        body,
      )
    }

    const markDirty = () => {
      if (!store.dirty) set({ dirty: true })
    }

    const CORE_FIELDS = [
      ['logline', '一句话故事', '谁（带一个反差点）+ 想要什么 + 被什么挡住 + 赌上了什么', 2],
      ['theme', '主题', '这本书到底在讲什么，一个带立场的短句', 1],
      ['protagonist', '主角', '身份、反差点、一个只有他会有的习惯', 2],
      ['want', '他想要什么', '具体的、拍得出来的东西', 1],
      ['obstacle', '谁在挡他', '以及为什么不可调和', 2],
      ['stakes', '赌注', '失败会失去什么', 1],
      ['ending_tone', '结局基调', '圆满 / 苦涩 / 开放……最后一幕的画面', 1],
      ['hook', '开场钩子', '第一章发生什么', 2],
      ['audience', '目标读者', '谁会追这本书', 1],
    ]

    /** 故事核：后面每一步都以它为准，所以放在第一栏，随时能改。 */
    function CoreTab({ s, data, book, running }) {
      const idea = data.idea
      const [form, setForm] = React.useState({ title: data.title ?? '', genre: data.genre ?? '', style: data.style ?? '', ...(idea ?? {}) })
      const [busy, setBusy] = React.useState(false)
      if (!idea) {
        return h(
          'div',
          { className: 'nf-panel', style: { maxWidth: 620 } },
          h('h4', null, '故事核还没定'),
          h('div', { className: 'nf-hint' }, data.seed ? `点子：${data.seed}` : '先写下你的点子，再回答几个问题、选一个方向，故事核就有了。'),
          h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none' }, 'data-nf-action': 'to-book', onClick: () => void navigate({ name: 'book', book }) }, '去立项'),
        )
      }
      const change = (key, value) => {
        setForm({ ...form, [key]: value })
        markDirty()
      }
      const saveCore = async () => {
        if (busy) return
        setBusy(true)
        // 只发改过的字段：别人（模型）改了别的字段时不会被你顺手盖回去
        const patch = {}
        if (form.title !== (data.title ?? '')) patch.title = form.title
        if (form.genre !== (data.genre ?? '')) patch.genre = form.genre
        if (form.style !== (data.style ?? '')) patch.style = form.style
        if (form.synopsis !== (idea.synopsis ?? '')) patch.synopsis = form.synopsis
        for (const [key] of CORE_FIELDS) if (!sameValue(form[key], idea[key])) patch[key] = form[key]
        if (Object.keys(patch).length === 0) {
          setBusy(false)
          set({ dirty: false, notice: '没有改动需要保存。' })
          return
        }
        const result = await save(
          '/idea',
          { book, patch },
          async () => {
            set({ dirty: false, notice: '故事核已保存。之后规划的章纲和写的正文都会按新的来；已经写好的不会自动改。' })
            await Promise.all([loadBlueprintTab('core'), refreshState().catch(() => {})])
          },
        )
        setBusy(false)
        if (!result) return
      }
      return h(
        'div',
        { className: 'nf-doc' },
        h(
          'div',
          { className: 'nf-panel' },
          h('h4', null, '这本书'),
          h(
            'div',
            { className: 'nf-grid3' },
            h('div', { className: 'nf-vfield' }, h('label', null, '书名'), h('input', { className: 'nf-input', value: form.title, onChange: event => change('title', event.target.value) })),
            h('div', { className: 'nf-vfield' }, h('label', null, '题材'), h('input', { className: 'nf-input', value: form.genre, onChange: event => change('genre', event.target.value) })),
            h('div', { className: 'nf-vfield' }, h('label', null, '文风'), h('input', { className: 'nf-input', value: form.style, onChange: event => change('style', event.target.value) })),
          ),
          (idea.titles ?? []).length > 0
            ? h(
                'div',
                { className: 'nf-titles' },
                h('span', null, '书名候选：'),
                idea.titles.map(title =>
                  h('button', { key: title, type: 'button', className: `nf-opt${form.title === title ? ' on' : ''}`, onClick: () => change('title', title) }, `《${title}》`),
                ),
              )
            : null,
        ),
        h(
          'div',
          { className: 'nf-panel' },
          h('h4', null, '故事核'),
          CORE_FIELDS.map(([key, label, hint, rows]) =>
            h(
              'div',
              { key, className: 'nf-vfield' },
              h('label', null, label, h('small', null, hint)),
              h('textarea', { className: 'nf-textarea', rows, value: form[key] ?? '', 'data-nf-input': `core-${key}`, onChange: event => change(key, event.target.value) }),
            ),
          ),
          h(
            'div',
            { className: 'nf-vfield' },
            h('label', null, '故事梗概', h('small', null, '开端 / 发展 / 转折 / 结局，结局不要藏')),
            h('textarea', { className: 'nf-textarea', rows: 7, value: form.synopsis ?? '', onChange: event => change('synopsis', event.target.value) }),
          ),
        ),
        (idea.assumptions ?? []).length > 0
          ? h(
              'div',
              { className: 'nf-panel' },
              h('h4', null, '替你做的假设'),
              h('div', { className: 'nf-hint' }, '这些是你没说、由墨阁替你定的。不同意，就直接改上面对应的内容。'),
              h('ul', { className: 'nf-bullets' }, idea.assumptions.map((item, index) => h('li', { key: index }, item))),
            )
          : null,
        data.seed ? h('div', { className: 'nf-panel' }, h('h4', null, '最初的点子'), h('div', { className: 'nf-quote' }, data.seed)) : null,
        h(
          'div',
          { className: 'nf-savebar' },
          h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 132 }, 'data-nf-action': 'core-save', disabled: busy || running || !s.dirty, onClick: () => void saveCore() }, busy ? '保存中…' : '保存'),
          h('span', { className: 'nf-savebar-note' }, s.dirty ? '有未保存的修改' : '已是最新'),
        ),
      )
    }

    /** 重写类动作共用的一行：一句意见 + 一个按钮。 */
    function RewriteRow({ label, placeholder, running, onRun, confirmText }) {
      const [note, setNote] = React.useState('')
      const run = () => {
        const value = note.trim()
        const go = () => onRun(value)
        if (confirmText) ask({ title: label, message: confirmText, ok: label, onOk: go })
        else go()
      }
      return h(
        'div',
        { className: 'nf-inline' },
        h('input', { className: 'nf-input', value: note, placeholder, 'aria-label': placeholder, onChange: event => setNote(event.target.value) }),
        h('button', { type: 'button', className: 'nf-btn', disabled: running, onClick: run }, label),
      )
    }

    function MasterTab({ s, data, book, running }) {
      const [text, setText] = React.useState(data.master ?? '')
      const [busy, setBusy] = React.useState(false)
      const auto = useAutoDraft({ key: draftKeyOf(book, 'master', 'doc'), value: text, enabled: !busy })
      const external = useExternalWatch({ book, kind: 'doc', name: 'master' }, data.versions?.master ?? '')
      const empty = (data.master ?? '').trim().length === 0
      const saveMaster = async () => {
        if (busy) return
        setBusy(true)
        const result = await save(
          '/doc',
          { book, name: 'master', text, baseVersion: data.versions?.master ?? '' },
          async () => {
            auto.clear()
            set({ dirty: false, notice: '总纲已保存。章位表不会自动跟着变：需要的话到「章位表」里重排。' })
            await loadBlueprintTab('master')
            void refreshState().catch(() => {})
          },
          async () => {
            // 重新载入 = 丢弃手上这份，回到磁盘最新版：不提示「已保存」，也不保留旧草稿。
            auto.clear()
            set({ dirty: false })
            await loadBlueprintTab('master')
            set({ notice: '已重新载入磁盘上的最新总纲；你刚才的修改没有保存。' })
            void refreshState().catch(() => {})
          },
        )
        setBusy(false)
        if (!result) return
      }
      return h(
        'div',
        { className: 'nf-doc' },
        h(ExternalBanner, { show: external, text: '总纲在别处被改过（模型可能在对话里重写了它）', onReload: () => guarded(() => void loadBlueprintTab('master')) }),
        h(DraftBanner, {
          draft: auto.draft && auto.draft.text !== text ? auto.draft : null,
          onRestore: () => {
            setText(auto.draft.text)
            auto.discard()
            markDirty()
          },
          onDiscard: () => auto.discard(),
        }),
        h(
          'div',
          { className: 'nf-panel' },
          h('h4', null, '总纲'),
          h('div', { className: 'nf-hint' }, empty ? '还没有总纲。可以让墨阁根据故事核写一份，也可以自己写。' : '三幕走向。规划章纲时以它为准；可以直接改，改完保存。'),
          h('textarea', {
            className: 'nf-textarea nf-longtext',
            rows: 22,
            value: text,
            spellCheck: false,
            placeholder: '# 总纲\n\n## 一句话梗概\n\n## 第一幕 · 建\n\n## 第二幕 · 抗\n\n## 第三幕 · 收',
            'aria-label': '总纲',
            'data-nf-input': 'master',
            onChange: event => {
              setText(event.target.value)
              markDirty()
            },
          }),
          h(
            'div',
            { className: 'nf-savebar' },
            h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 132 }, 'data-nf-action': 'master-save', disabled: busy || running || !s.dirty, onClick: () => void saveMaster() }, busy ? '保存中…' : '保存'),
          h('span', { className: 'nf-savebar-note' }, s.dirty ? '有未保存的修改' : '已是最新'),
            auto.savedAt > 0 ? h('span', { className: 'nf-draftdone' }, '已自动存到本机') : null,
          ),
        ),
        h(
          'div',
          { className: 'nf-panel' },
          h('h4', null, empty ? '让墨阁写' : '让墨阁重写'),
          h('div', { className: 'nf-hint' }, empty ? '根据故事核写一份三幕总纲。' : '按你的意见重写整份总纲。重写前会留一份快照（在书目录的 .snapshots 里）。'),
          h(RewriteRow, {
            label: empty ? '写总纲' : '重写总纲',
            placeholder: empty ? '有要求就写一句（可不填）' : '想怎么改？例如：第二幕太平，中点要有一次反转',
            running: running || s.dirty,
            confirmText: empty ? '' : '会用新写的总纲替换现在这一份（旧的留有快照）。',
            onRun: note => void runAction('master', note ? { instruction: note } : {}),
          }),
        ),
      )
    }

    /** 章位表一段 → 表单一行。must / resolves 在卡里是列表，编辑时合成一行文字。 */
    function segmentRowsOf(arc) {
      return (arc?.segments ?? []).map(segment => ({
        name: segment.name ?? '',
        from: segment.from,
        to: segment.to,
        state: segment.state ?? '',
        must: (segment.must ?? []).join('；'),
        resolves: (segment.resolves ?? []).join('、'),
      }))
    }

    function ArcTab({ s, data, book, running }) {
      const arc = data.arc
      const [mode, setMode] = React.useState('view')
      const [text, setText] = React.useState(arc?.text ?? '')
      const [rows, setRows] = React.useState(() => segmentRowsOf(arc))
      const auto = useAutoDraft({ key: draftKeyOf(book, 'arc', 'doc'), value: text, enabled: mode === 'text' })
      const external = useExternalWatch({ book, kind: 'doc', name: 'arc' }, data.versions?.arc ?? '')
      const [busy, setBusy] = React.useState(false)
      const total = data.totalChapters > 0 ? data.totalChapters : 1
      const done = data.finalized ?? 0

      const patchRow = (index, patch) => {
        setRows(list => list.map((row, at) => (at === index ? { ...row, ...patch } : row)))
        markDirty()
      }
      const addRow = () => {
        setRows(list => {
          const last = list[list.length - 1]
          const from = last ? Math.min(total, Number(last.to) + 1) : 1
          const to = Math.max(from, Math.min(total, from + 2))
          return [...list, { name: `第 ${list.length + 1} 段`, from, to, state: '', must: '', resolves: '' }]
        })
        markDirty()
      }
      const dropRow = index => {
        setRows(list => (list.length <= 1 ? list : list.filter((_, at) => at !== index)))
        markDirty()
      }
      // 逐段保存：章号是权重，底层会按全书章数摊平（改总章数不用手工重排）
      const saveSegments = async () => {
        if (busy) return
        const bad = rows.findIndex(row => !(Number(row.from) > 0) || Number(row.to) < Number(row.from))
        if (bad >= 0) {
          set({ error: `第 ${bad + 1} 段的章号不对：起止章号要递增，且从第 1 章往后来。` })
          return
        }
        setBusy(true)
        const result = await save(
          '/arc',
          { book, segments: rows, baseVersion: data.versions?.arc ?? '' },
          async () => {
            set({ dirty: false, notice: '章位表已保存。' })
            setMode('view')
            setRows(segmentRowsOf(arc))
            await loadBlueprintTab('arc')
            void refreshState().catch(() => {})
          },
          async () => {
            setMode('view')
            set({ dirty: false })
            await loadBlueprintTab('arc')
            set({ notice: '已重新载入磁盘上的最新章位表；你刚才的修改没有保存。' })
            void refreshState().catch(() => {})
          },
        )
        setBusy(false)
        if (!result) return
      }
      const saveArc = async () => {
        if (busy) return
        setBusy(true)
        const result = await save(
          '/doc',
          { book, name: 'arc', text, baseVersion: data.versions?.arc ?? '' },
          async () => {
            auto.clear()
            set({ dirty: false, notice: '章位表已保存。章号范围已按全书章数重新排齐。' })
            setMode('view')
            await loadBlueprintTab('arc')
            void refreshState().catch(() => {})
          },
          async () => {
            auto.clear()
            setMode('view')
            set({ dirty: false })
            await loadBlueprintTab('arc')
            set({ notice: '已重新载入磁盘上的最新章位表；你刚才的修改没有保存。' })
            void refreshState().catch(() => {})
          },
        )
        setBusy(false)
        if (!result) return
      }
      return h(
        'div',
        { className: 'nf-doc' },
        h(
          'div',
          { className: 'nf-panel' },
          h('h4', null, '章位表'),
          h('div', { className: 'nf-hint' }, `全书 ${data.totalChapters} 章分成几段，每段写到哪、必须发生什么。规划章纲时照着它走；进入最后一段就开始收尾。`),
          arc
            ? h(
                React.Fragment,
                null,
                // 一条按章数比例切开的带子：一眼看出各段多长、现在写到哪
                h(
                  'div',
                  { className: 'nf-arcbar', role: 'img', 'aria-label': `共 ${arc.segments.length} 段，已定稿 ${done} 章` },
                  arc.segments.map(segment => {
                    const span = segment.to - segment.from + 1
                    const filled = Math.max(0, Math.min(span, done - segment.from + 1))
                    return h(
                      'div',
                      { key: segment.index, className: 'nf-arcseg', style: { flexGrow: span }, title: `${segment.name}：第 ${segment.from}–${segment.to} 章` },
                      h('span', { className: 'nf-arcseg-fill', style: { width: `${(filled / span) * 100}%` } }),
                      // 窄段放不下名字就只留色块（title 里仍有全名），别让文字挤成一团
                      span / total >= 0.06 ? h('span', { className: 'nf-arcseg-name' }, segment.name) : null,
                    )
                  }),
                ),
                h('div', { className: 'nf-arcbar-foot' }, h('span', null, '第 1 章'), h('span', null, `已定稿 ${done} / ${total} 章`), h('span', null, `第 ${total} 章`)),
                mode !== 'view'
                  ? null
                  : arc.segments.map(segment =>
                      h(
                        'div',
                        { key: segment.index, className: 'nf-seg' },
                        h('div', { className: 'nf-seg-head' }, h('b', null, `${segment.index}　${segment.name}`), h('span', null, `第 ${segment.from}–${segment.to} 章`)),
                        segment.state ? h('div', { className: 'nf-seg-line' }, h('em', null, '写到'), segment.state) : null,
                        (segment.must ?? []).length > 0 ? h('div', { className: 'nf-seg-line' }, h('em', null, '必须发生'), segment.must.join('；')) : null,
                        (segment.resolves ?? []).length > 0 ? h('div', { className: 'nf-seg-line' }, h('em', null, '要回收'), segment.resolves.join('、')) : null,
                      ),
                    ),
              )
            : h('div', { className: 'nf-empty', style: { padding: '18px 8px' } }, '还没有章位表。让墨阁根据总纲排一份。'),
          mode === 'text'
            ? h(
                React.Fragment,
                null,
                h('div', { className: 'nf-hint', style: { marginTop: 14 } }, '每段的标题要像「## 第1段 · 名字（ch001–ch004）」。章号写个大概就行，保存时会按全书章数排齐。'),
                h('textarea', {
                  className: 'nf-textarea nf-longtext',
                  rows: 18,
                  value: text,
                  spellCheck: false,
                  'aria-label': '章位表',
                  'data-nf-input': 'arc',
                  onChange: event => {
                    setText(event.target.value)
                    markDirty()
                  },
                }),
              )
            : null,
          mode === 'segment'
            ? h(
                'div',
                { style: { marginTop: 6 } },
                h('div', { className: 'nf-hint' }, `全书 ${total} 章。章号只是「这段占多长」的意思，保存时会按全书章数摊平——改了全书章数也不用回来重排。`),
                rows.map((row, index) =>
                  h(
                    'div',
                    { key: index, className: 'nf-segcard' },
                    h(
                      'div',
                      { className: 'nf-segcard-head' },
                      h('span', { className: 'nf-segcard-no' }, `第 ${index + 1} 段`),
                      h('input', {
                        className: 'nf-input nf-segcard-name',
                        value: row.name,
                        placeholder: '这一段叫什么',
                        'aria-label': `第 ${index + 1} 段的名字`,
                        'data-nf-seg': `${index}-name`,
                        onChange: event => patchRow(index, { name: event.target.value }),
                      }),
                      h(
                        'span',
                        { className: 'nf-segcard-range' },
                        '从',
                        h('input', {
                          type: 'number',
                          min: 1,
                          className: 'nf-segnum',
                          value: row.from,
                          'aria-label': `第 ${index + 1} 段从第几章`,
                          'data-nf-seg': `${index}-from`,
                          onChange: event => patchRow(index, { from: event.target.value === '' ? '' : Number(event.target.value) }),
                        }),
                        '到',
                        h('input', {
                          type: 'number',
                          min: 1,
                          className: 'nf-segnum',
                          value: row.to,
                          'aria-label': `第 ${index + 1} 段到第几章`,
                          'data-nf-seg': `${index}-to`,
                          onChange: event => patchRow(index, { to: event.target.value === '' ? '' : Number(event.target.value) }),
                        }),
                      ),
                    ),
                    h(
                      'div',
                      { className: 'nf-segcard-row' },
                      h(
                        'div',
                        { className: 'nf-segcard-field' },
                        h('label', { for: `nf-seg-state-${index}` }, '写到'),
                        h('input', {
                          id: `nf-seg-state-${index}`,
                          className: 'nf-input',
                          value: row.state,
                          placeholder: '这一段结束时，世界是什么样（一句话）',
                          'data-nf-seg': `${index}-state`,
                          onChange: event => patchRow(index, { state: event.target.value }),
                        }),
                      ),
                      h(
                        'div',
                        { className: 'nf-segcard-field' },
                        h('label', { for: `nf-seg-must-${index}` }, '必须发生'),
                        h('input', {
                          id: `nf-seg-must-${index}`,
                          className: 'nf-input',
                          value: row.must,
                          placeholder: '用「；」分开，最多 3 件',
                          'data-nf-seg': `${index}-must`,
                          onChange: event => patchRow(index, { must: event.target.value }),
                        }),
                      ),
                      h(
                        'div',
                        { className: 'nf-segcard-field' },
                        h('label', { for: `nf-seg-resolves-${index}` }, '要回收'),
                        h('input', {
                          id: `nf-seg-resolves-${index}`,
                          className: 'nf-input',
                          value: row.resolves,
                          placeholder: '伏笔名字或 id，用「、」分开（可空）',
                          'data-nf-seg': `${index}-resolves`,
                          onChange: event => patchRow(index, { resolves: event.target.value }),
                        }),
                      ),
                    ),
                    h(
                      'div',
                      { className: 'nf-segcard-foot' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'nf-segcard-del',
                          'data-nf-action': `arc-seg-drop-${index}`,
                          disabled: rows.length <= 1,
                          onClick: () => dropRow(index),
                          title: rows.length <= 1 ? '至少要留一段' : '删掉这一段（后面的段落会重新摊平）',
                        },
                        '删掉这一段',
                      ),
                    ),
                  ),
                ),
                h(
                  'button',
                  { type: 'button', className: 'nf-btn nf-segadd', 'data-nf-action': 'arc-seg-add', disabled: rows.length >= 12, onClick: addRow },
                  '＋ 再加一段',
                ),
              )
            : null,
          h(
            'div',
            { className: 'nf-savebar' },
            mode === 'segment'
              ? h(
                  React.Fragment,
                  null,
                  h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 132 }, 'data-nf-action': 'arc-seg-save', disabled: busy || running || !s.dirty, onClick: () => void saveSegments() }, busy ? '保存中…' : '保存'),
                  h('button', { type: 'button', className: 'nf-btn', onClick: () => guarded(() => setMode('view')) }, '不改了'),
                )
              : mode === 'text'
                ? h(
                    React.Fragment,
                    null,
                    h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 132 }, 'data-nf-action': 'arc-save', disabled: busy || running || !s.dirty, onClick: () => void saveArc() }, busy ? '保存中…' : '保存'),
                    h('button', { type: 'button', className: 'nf-btn', onClick: () => guarded(() => setMode('view')) }, '不改了'),
                  )
                : arc
                  ? h(
                      React.Fragment,
                      null,
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'nf-btn',
                          'data-nf-action': 'arc-edit-segments',
                          disabled: running,
                          onClick: () => {
                            setRows(segmentRowsOf(arc))
                            setMode('segment')
                          },
                        },
                        '逐段改',
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'nf-btn',
                          'data-nf-action': 'arc-edit',
                          disabled: running,
                          onClick: () => {
                            setText(arc?.text ?? '')
                            setMode('text')
                          },
                        },
                        '改文字',
                      ),
                    )
                  : null,
          ),
        ),
        h(ExternalBanner, { show: external, text: '章位表在别处被改过', onReload: () => guarded(() => void loadBlueprintTab('arc')) }),
        h(DraftBanner, {
          draft: auto.draft && auto.draft.text !== text ? auto.draft : null,
          onRestore: () => {
            setText(auto.draft.text)
            auto.discard()
            markDirty()
          },
          onDiscard: () => auto.discard(),
        }),
        h(
          'div',
          { className: 'nf-panel' },
          h('h4', null, arc ? '让墨阁重排' : '让墨阁排'),
          h('div', { className: 'nf-hint' }, '根据总纲重新切段。已经规划过的章纲不会自动改：需要的话打回那一批章纲重排。'),
          h(RewriteRow, {
            label: arc ? '重排章位表' : '排章位表',
            placeholder: '有要求就写一句（可不填）。例如：结局那一段再长一点',
            running: running || s.dirty,
            confirmText: arc ? '会用新排的章位表替换现在这一份（旧的留有快照）。' : '',
            onRun: note => void runAction('arc', note ? { instruction: note } : {}),
          }),
        ),
      )
    }

    /**
     * 全书前情：每批一段，标题形如「## ch001–ch005」。这里把标题画成小标题，
     * 不然卡片里会原样露出「##」。
     */
    function SofarBlock({ text }) {
      const blocks = []
      let current = null
      for (const line of String(text ?? '').split('\n')) {
        const head = /^#{1,4}\s+(.*)$/u.exec(line)
        if (head) {
          if (current && current.lines.length > 0) blocks.push(current)
          current = { title: head[1].trim(), lines: [] }
          continue
        }
        if (line.trim().length === 0) continue
        if (!current) current = { title: '', lines: [] }
        current.lines.push(line)
      }
      if (current && current.lines.length > 0) blocks.push(current)
      return h(
        'div',
        { className: 'nf-sofar' },
        blocks.map((block, index) =>
          h(
            'div',
            { key: index, className: 'nf-sofar-entry' },
            block.title ? h('div', { className: 'nf-sofar-head' }, block.title) : null,
            h('div', null, block.lines.join('\n')),
          ),
        ),
      )
    }

    /** 记事：全书前情、写回设定的变更（可撤销）、转向要求的历史。 */
    function MemoryTab({ s, data, book }) {
      const facts = s.facts ?? []
      const steer = data.steer ?? []
      return h(
        'div',
        { className: 'nf-doc' },
        h(
          'div',
          { className: 'nf-panel' },
          h('h4', null, '全书前情'),
          data.storySoFar
            ? h(SofarBlock, { text: data.storySoFar })
            : h('div', { className: 'nf-hint', style: { margin: 0 } }, '每定稿一批，这里会追加一段「到目前为止发生了什么」。规划章纲和写正文时都会读到它，所以写到后面不会忘了前面。'),
        ),
        h(
          'div',
          { className: 'nf-panel' },
          h('h4', null, '设定变更'),
          h('div', { className: 'nf-hint' }, '每章定稿后，墨阁把正文里发生的变化写回设定卡：谁到了哪、东西在谁手里、哪块地盘换了主人。记错了可以撤销。'),
          facts.length === 0
            ? h('div', { className: 'nf-hint', style: { margin: 0 } }, '还没有记录。')
            : facts.map(fact =>
                h(
                  'div',
                  { key: fact.id, className: `nf-fact${fact.undone ? ' undone' : ''}` },
                  h('span', { className: 'nf-fact-ch' }, `第 ${fact.chapter} 章`),
                  h(
                    'span',
                    { className: 'nf-fact-text' },
                    `${fact.name}的${fact.field}：${fact.from || '（无）'} → ${fact.to || '（无）'}`,
                    fact.evidence ? h('span', { className: 'nf-quoted' }, `「${fact.evidence}」`) : null,
                  ),
                  fact.undone
                    ? h('span', { className: 'nf-fact-flag' }, '已撤销')
                    : h(
                        'button',
                        {
                          type: 'button',
                          className: 'nf-ghost',
                          'data-nf-action': 'fact-undo',
                          onClick: async () => {
                            const result = await save('/fact/undo', { book, id: fact.id })
                            if (result) await loadBlueprintTab('memory')
                          },
                        },
                        '撤销',
                      ),
                ),
              ),
        ),
        steer.length > 0
          ? h(
              'div',
              { className: 'nf-panel' },
              h('h4', null, '转向要求'),
              h('ul', { className: 'nf-bullets' }, steer.map((item, index) => h('li', { key: index, style: item.done ? { opacity: 0.6 } : undefined }, item.text))),
            )
          : null,
      )
    }

    /* ------------------------------------------------------------ 角色视界 */

    const MIND_KIND_LABEL = { learned: '知道', suspect: '怀疑', misbelief: '误信' }
    const MIND_STATUS_LABEL = { unaware: '还不知道', knows: '已知', suspects: '在怀疑', misbeliefs: '误信' }
    const MIND_ROLE_LABEL = { protagonist: '主角', antagonist: '对手', major: '重要配角', supporting: '配角' }

    function mindLines(text) {
      return String(text ?? '')
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(Boolean)
    }

    /** 作者手动补充某一章的私有视界：保存为 source=manual，自动回写不会覆盖。 */
    function MindEditor({ book, mind, chapter, onSaved, seed = null }) {
      const entry = mind?.latestEntry && Number(mind.latestEntry.chapter) === Number(chapter) ? mind.latestEntry : null
      const [goal, setGoal] = React.useState(seed?.goal ?? entry?.goal ?? '')
      const [plan, setPlan] = React.useState(seed?.plan ?? entry?.plan ?? '')
      const [emotion, setEmotion] = React.useState(seed?.emotion ?? entry?.emotion ?? '')
      const [note, setNote] = React.useState(seed?.note ?? entry?.note ?? '')
      const [learned, setLearned] = React.useState((entry?.learned ?? []).map(item => item.text).join('\n'))
      const [suspects, setSuspects] = React.useState((entry?.suspects ?? []).map(item => item.text).join('\n'))
      const [misbeliefs, setMisbeliefs] = React.useState((entry?.misbeliefs ?? []).map(item => item.text).join('\n'))
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const save = async () => {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          await post('/mind', {
            book,
            id: mind.id,
            chapter,
            goal: goal.trim(),
            plan: plan.trim(),
            emotion: emotion.trim(),
            note: note.trim(),
            learned: mindLines(learned),
            suspects: mindLines(suspects),
            misbeliefs: mindLines(misbeliefs),
          })
          // 角色代理提案只有随这份手填视界真正保存成功后才记作采用。
          const settled = seed?.proposalId ? await settleProposal(book, seed.proposalId, 'adopt') : { ok: true }
          onSaved?.(
            settled.ok || settled.skipped
              ? `已保存${mind.name}第 ${chapter} 章的私有视界。`
              : `已保存${mind.name}第 ${chapter} 章的私有视界；但角色代理提案状态没有记上：${settled.error}`,
          )
        } catch (err) {
          setError(messageOf(err))
        } finally {
          setBusy(false)
        }
      }
      return h(
        'div',
        { className: 'nf-mind-editor' },
        h('div', { className: 'nf-hint', style: { margin: '0 0 8px' } }, `修正${mind.name}在第 ${chapter} 章结束时的认知与打算；保存后这一章记为作者手填，自动回写不会覆盖，也不会动人物卡或正文。`),
        h(
          'div',
          { className: 'nf-grid3' },
          h('div', { className: 'nf-vfield' }, h('label', null, '此刻目标'), h('input', { className: 'nf-input', value: goal, 'data-nf-input': 'mind-goal', placeholder: '最想弄清什么', onChange: event => setGoal(event.target.value) })),
          h('div', { className: 'nf-vfield' }, h('label', null, '眼下打算'), h('input', { className: 'nf-input', value: plan, 'data-nf-input': 'mind-plan', placeholder: '下一步怎么做', onChange: event => setPlan(event.target.value) })),
          h('div', { className: 'nf-vfield' }, h('label', null, '此刻心绪'), h('input', { className: 'nf-input', value: emotion, 'data-nf-input': 'mind-emotion', placeholder: '压着的那层情绪', onChange: event => setEmotion(event.target.value) })),
        ),
        h('div', { className: 'nf-vfield' }, h('label', null, '这一章留下的变化'), h('input', { className: 'nf-input', value: note, 'data-nf-input': 'mind-note', placeholder: '一句话：他信了什么、怕了什么、改了什么主意', onChange: event => setNote(event.target.value) })),
        h(
          'div',
          { className: 'nf-grid3' },
          h('div', { className: 'nf-vfield' }, h('label', null, '新知道的事（一行一条）'), h('textarea', { className: 'nf-textarea', rows: 2, value: learned, 'data-nf-input': 'mind-learned', onChange: event => setLearned(event.target.value) })),
          h('div', { className: 'nf-vfield' }, h('label', null, '正在怀疑（一行一条）'), h('textarea', { className: 'nf-textarea', rows: 2, value: suspects, 'data-nf-input': 'mind-suspects', onChange: event => setSuspects(event.target.value) })),
          h('div', { className: 'nf-vfield' }, h('label', null, '误以为（一行一条）'), h('textarea', { className: 'nf-textarea', rows: 2, value: misbeliefs, 'data-nf-input': 'mind-misbeliefs', onChange: event => setMisbeliefs(event.target.value) })),
        ),
        error ? h('div', { className: 'nf-err', role: 'alert' }, error) : null,
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 4 } },
          h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none' }, 'data-nf-action': 'mind-save', disabled: busy, onClick: () => void save() }, busy ? '保存中…' : '保存这一份'),
          h('span', { className: 'nf-hint', style: { margin: 0 } }, '至少填一项；保存后这一章记为作者手填，自动回写不会覆盖。'),
        ),
      )
    }

    /** 蓝图 · 角色视界：每个角色只过自己的时间线；可看边界、手补，也可按需让一个角色演一幕。 */
    function MindsTab({ s, data, book }) {
      const minds = Array.isArray(data?.minds) ? data.minds : []
      const [selId, setSelId] = React.useState(minds[0]?.id ?? '')
      const [scene, setScene] = React.useState('')
      const [question, setQuestion] = React.useState('')
      const [agentBusy, setAgentBusy] = React.useState(false)
      const [agentResult, setAgentResult] = React.useState(null)
      const [agentError, setAgentError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [editorSeed, setEditorSeed] = React.useState(null)
      const [editorSeq, setEditorSeq] = React.useState(0)
      const selected = minds.find(item => item.id === selId) ?? minds[0] ?? null
      const running = s?.job?.status === 'running' || s?.actionPending === true
      const latest = Number(data?.latestFinalized) || 0
      const recorded = minds.filter(item => item.hasState).length
      const coreMinds = minds.filter(item => ['protagonist', 'antagonist', 'major'].includes(item.importance))
      const coreRecorded = coreMinds.filter(item => item.hasState).length
      const pick = id => {
        if (agentBusy) return
        if (agentResult?.proposalId) void settleProposal(book, agentResult.proposalId, 'reject')
        setSelId(id)
        setAgentResult(null)
        setAgentError('')
        setNotice('')
        setEditorSeed(null)
      }
      const runAct = async () => {
        if (!selected || agentBusy) return
        if (scene.trim().length === 0) {
          setAgentError('先写这一幕他/她能感知到的见闻。')
          return
        }
        const previous = agentResult?.proposalId
        setAgentBusy(true)
        setAgentError('')
        setAgentResult(null)
        try {
          if (previous) {
            if (editorSeed?.proposalId === previous) setEditorSeed(null)
            await settleProposal(book, previous, 'reject')
          }
          const out = await post('/mind/act', {
            book,
            id: selected.id,
            chapter: data.chapter,
            scene: scene.trim(),
            question: question.trim(),
          })
          setAgentResult(out)
        } catch (error) {
          setAgentError(messageOf(error))
        } finally {
          setAgentBusy(false)
        }
      }
      if (minds.length === 0) {
        return h(
          'div',
          { className: 'nf-panel', style: { maxWidth: 620 } },
          h('h4', null, '还没有角色视界'),
          h('div', { className: 'nf-hint' }, '先在「世界」里建至少一张人物卡；之后每章定稿，角色自己的认知、目标与打算会在这里长出来。'),
          h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none' }, 'data-nf-action': 'minds-to-world', onClick: () => void navigate({ name: 'blueprint', book, tab: 'world' }) }, '去「世界」建人物'),
        )
      }
      const syncLabel = running
        ? '正在整理…'
        : latest > 0
          ? coreRecorded === 0
            ? '从已定稿章整理角色视界'
            : coreRecorded < coreMinds.length
              ? `补齐主要角色视界（${coreRecorded}/${coreMinds.length}）`
              : '重新整理角色视界'
          : '暂无可整理的定稿章'
      const syncHint = latest > 0
        ? coreRecorded === 0
          ? `已有 ${recorded}/${minds.length} 人有记录。旧书可按已定稿的 ${latest} 章逐章整理，每章一次模型整理；新章定稿时会自动更新。`
          : coreRecorded < coreMinds.length
            ? `主要角色已有 ${coreRecorded}/${coreMinds.length} 人有视界记录；按已定稿的 ${latest} 章补齐，手填的章不会被覆盖。`
            : `已有 ${recorded}/${minds.length} 人有视界记录；定稿后自动更新。重跑会按已定稿的 ${latest} 章整理（每章一次模型调用，手填优先）。`
        : '还没有定稿章；第一章定稿后，这里会自动长出角色的私有进展。'
      const ordered = [...(selected.knowledge ?? [])].sort((a, b) => Number(b.chapter) - Number(a.chapter))
      const recent = ordered.slice(0, 4)
      const rest = ordered.slice(4)
      const boundaries = selected.secretBoundaries ?? []
      const timeline = selected.timeline ?? []
      const renderKnowledge = item =>
        h(
          'div',
          { key: `${item.kind}:${item.text}`, className: 'nf-mind-row' },
          h('span', { className: 'nf-mind-badge' }, `${MIND_KIND_LABEL[item.kind] ?? item.kind} · ch${String(item.chapter).padStart(3, '0')}`),
          item.text,
          item.aboutName ? h('span', { className: 'nf-hint', style: { marginLeft: 6 } }, `（关于${item.aboutName}）`) : null,
        )
      return h(
        'div',
        { className: 'nf-panel nf-mind-panel' },
        h(
          'div',
          { className: 'nf-mind-top' },
          h(
            'div',
            null,
            h('h4', { style: { margin: '0 0 4px' } }, '角色视界 · 每个人只活在自己知道的世界里'),
            h('div', { className: 'nf-hint', style: { margin: 0 } }, '角色只依据自己的亲历、误信与当下目的行动；写手与审校按这些边界约束言行。'),
          ),
          h(
            'div',
            { className: 'nf-mind-sync' },
            h('button', { type: 'button', className: 'nf-btn', style: { flex: 'none' }, 'data-nf-action': 'minds-sync', disabled: running || !(latest > 0), onClick: () => void runAction('minds-sync') }, syncLabel),
            h('span', { className: 'nf-hint', style: { margin: 0, maxWidth: 470 } }, syncHint),
          ),
        ),
        notice ? h('div', { className: 'nf-note', role: 'status' }, notice) : null,
        h(
          'div',
          { className: 'nf-minds' },
          h(
            'div',
            { className: 'nf-mind-list', role: 'group', 'aria-label': '人物' },
            minds.map(item =>
              h(
                'button',
                {
                  key: item.id,
                  type: 'button',
                  className: `nf-mind-item${selected?.id === item.id ? ' on' : ''}`,
                  'data-nf-action': 'mind-pick',
                  'data-nf-mind': item.id,
                  'aria-pressed': selected?.id === item.id,
                  disabled: agentBusy,
                  onClick: () => pick(item.id),
                },
                h('span', { className: 'nf-mind-name' }, item.name),
                h('span', { className: 'nf-mind-sub' }, `${MIND_ROLE_LABEL[item.importance] ?? '角色'}${item.role ? ` · ${item.role}` : ''}`),
                h('span', { className: 'nf-mind-sub' }, item.hasState ? `私有记录 ${item.timeline.length} 章${item.goal ? ` · ${item.goal.slice(0, 22)}` : ''}` : '尚无私有记录'),
              ),
            ),
          ),
          h(
            'div',
            { className: 'nf-mind-detail' },
            h(
              'div',
              { className: 'nf-mind-head' },
              h(
                'div',
                null,
                h('b', { className: 'nf-mind-title' }, selected.name),
                h('span', { className: 'nf-mind-role' }, `${selected.role || '未写身份'} · ${MIND_ROLE_LABEL[selected.importance] ?? '角色'}`),
              ),
              h('span', { className: 'nf-mind-asof' }, `截至第 ${data.chapter} 章定稿`),
            ),
            !selected.hasState
              ? h('div', { className: 'nf-mind-empty' }, '还没有私有记录：可点上方「从已定稿章整理角色视界」，或在下面「补一笔」先写下这一章的状态。')
              : null,
            selected.goal ? h('div', { className: 'nf-mind-goal' }, h('b', null, '此刻目标：'), selected.goal) : null,
            selected.plan ? h('div', { className: 'nf-mind-row' }, h('b', null, '眼下打算：'), selected.plan) : null,
            selected.emotion ? h('div', { className: 'nf-mind-row' }, h('b', null, '此刻心绪：'), selected.emotion) : null,
            h(
              'details',
              { className: 'nf-mind-fold', 'data-nf-fold': 'act' },
              h('summary', null, `让${selected.name}只凭自己的视界想想这一幕`),
              h(
                'div',
                { className: 'nf-mind-agent' },
                h('div', { className: 'nf-hint', style: { margin: '0 0 8px' } }, '只带这个人物自己的卡与私有视界，不给总纲、不给别人的内心。只是即兴提案，不改正文；调用一次模型，计入本书调用预算，可在「运行」里查看 / 取消。'),
                h('div', { className: 'nf-vfield' }, h('label', null, '此刻他/她能感知到的见闻'), h('textarea', { className: 'nf-textarea', rows: 3, value: scene, 'data-nf-input': 'mind-scene', placeholder: '只写他能看到、听到、被告知的事，例如：她举起一张拓印问：「你还要上楼吗？」', onChange: event => setScene(event.target.value) })),
                h('div', { className: 'nf-vfield' }, h('label', null, '想让他回答/决定什么'), h('input', { className: 'nf-input', value: question, 'data-nf-input': 'mind-question', placeholder: '（可不填）例如：你现在会怎么回答她？', onChange: event => setQuestion(event.target.value) })),
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
                  h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none' }, 'data-nf-action': 'mind-act', disabled: agentBusy || scene.trim().length === 0, onClick: () => void runAct() }, agentBusy ? '他正在想…' : '让他此刻想想'),
                  h('span', { className: 'nf-hint', style: { margin: 0 } }, '不会自动改写正文或私有账本；可带入「补一笔」，核对保存后才成为手填视界。'),
                ),
                agentError ? h('div', { className: 'nf-err', role: 'alert', style: { marginTop: 8 } }, agentError) : null,
                agentResult && agentResult.character?.id === selected.id
                  ? h(
                      'div',
                      { className: 'nf-mind-result', role: 'status' },
                      h('div', null, h('b', null, `${agentResult.character?.name ?? selected.name} · 第 ${agentResult.chapter} 章的此刻`)),
                      agentResult.result?.intent ? h('div', null, h('b', null, '意图：'), agentResult.result.intent) : null,
                      agentResult.result?.action ? h('div', null, h('b', null, '动作：'), agentResult.result.action) : null,
                      agentResult.result?.speech ? h('div', null, h('b', null, '台词：'), agentResult.result.speech) : null,
                      agentResult.result?.inner ? h('div', null, h('b', null, '心里：'), agentResult.result.inner) : null,
                      agentResult.result?.risk ? h('div', null, h('b', null, '越界风险：'), agentResult.result.risk) : null,
                      h(
                        'div',
                        { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 9 } },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'nf-btn',
                            style: { flex: 'none' },
                            'data-nf-action': 'mind-adopt',
                            onClick: () => {
                              const proposed = agentResult.result ?? {}
                              setEditorSeed({
                                goal: proposed.intent ?? '',
                                plan: proposed.action ?? '',
                                emotion: proposed.inner ?? '',
                                proposalId: agentResult.proposalId ?? '',
                              })
                              setEditorSeq(value => value + 1)
                              setNotice('已把提案的意图 / 动作 / 心里带入「补一笔」。核对、修改后点「保存这一份」，才会记为手填视界并进入后续创作；不保存就仍是提案。')
                            },
                          },
                          '带入「补一笔」',
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'nf-ghost',
                            'data-nf-action': 'mind-act-discard',
                            onClick: () => {
                              const id = agentResult?.proposalId
                              setAgentResult(null)
                              if (id) void settleProposal(book, id, 'reject')
                            },
                          },
                          '不用这条提案',
                        ),
                        h('span', { className: 'nf-hint', style: { margin: 0 } }, '先带入表单核对；保存才生效，不会自动改正文。'),
                      ),
                    )
                  : null,
              ),
            ),
            h(
              'details',
              { className: 'nf-mind-fold', 'data-nf-fold': 'edit', open: editorSeed ? true : undefined },
              h('summary', null, `补一笔 / 修正第 ${data.chapter} 章${editorSeed ? ' · 已带入提案' : ''}`),
              h(MindEditor, {
                key: `editor:${selected.id}:${data.chapter}:${selected.updatedAt}:${selected.timeline.length}:${editorSeq}`,
                book,
                mind: selected,
                chapter: data.chapter,
                seed: editorSeed,
                onSaved: message => {
                  setNotice(message)
                  setAgentResult(null)
                  setEditorSeed(null)
                  void loadBlueprintTab('minds').catch(error => setAgentError(messageOf(error)))
                },
              }),
            ),
            boundaries.length > 0
              ? h(
                  'div',
                  { className: 'nf-mind-agent' },
                  h('h4', { style: { margin: '0 0 6px' } }, '认知边界 · 旁人的秘密'),
                  h(
                    'div',
                    { className: 'nf-mind-bound' },
                    boundaries.map(item =>
                      h('span', { key: item.secretOf, className: `nf-mind-bound-chip ${item.status}` }, `${item.ownerName}：${MIND_STATUS_LABEL[item.status] ?? item.status}`),
                    ),
                  ),
                  selected.ownSecret ? h('div', { className: 'nf-hint', style: { margin: '7px 0 0' } }, '自己的秘密在人物卡「秘密」里；本人知道，其他角色默认不知道。') : null,
                )
              : null,
            ordered.length > 0
              ? h(
                  'div',
                  { className: 'nf-mind-agent' },
                  h('h4', { style: { margin: '0 0 4px' } }, `他知道 / 怀疑 / 误信 · ${ordered.length} 条（最新在前）`),
                  recent.map(renderKnowledge),
                  rest.length > 0
                    ? h(
                        'details',
                        { className: 'nf-mind-fold nf-mind-fold-inline' },
                        h('summary', null, `展开其余 ${rest.length} 条认知`),
                        h('div', { className: 'nf-mind-fold-body' }, rest.map(renderKnowledge)),
                      )
                    : null,
                )
              : null,
            (selected.stances ?? []).length > 0
              ? h(
                  'div',
                  { className: 'nf-mind-agent' },
                  h('h4', { style: { margin: '0 0 4px' } }, '对旁人的态度'),
                  selected.stances.map(item => h('div', { key: item.toward, className: 'nf-mind-row' }, h('b', null, `${item.towardName}：`), item.attitude)),
                )
              : null,
            timeline.length > 0
              ? h(
                  'details',
                  { className: 'nf-mind-fold' },
                  h('summary', null, `私有时间线 · ${timeline.length} 章记录`),
                  h(
                    'div',
                    { className: 'nf-mind-fold-body' },
                    timeline.slice().reverse().map(entry =>
                      h(
                        'div',
                        { key: `entry:${entry.chapter}`, className: 'nf-mind-row' },
                        h('span', { className: 'nf-mind-badge' }, `ch${String(entry.chapter).padStart(3, '0')} · ${entry.source === 'manual' ? '作者手填' : '自动整理'}`),
                        entry.note || [entry.goal, entry.plan, entry.emotion].filter(Boolean).join('；') || `认知 ${entry.learned.length + entry.suspects.length + entry.misbeliefs.length} 条`,
                      ),
                    ),
                  ),
                )
              : null,
          ),
        ),
      )
    }
    /* ------------------------------------------------------------ 世界设定 */

    /** 世界页的分组：把十类卡片归成作者认得的几堆。 */
    const WORLD_GROUPS = [
      ['characters', '人物', ['characters']],
      ['factions', '势力', ['factions']],
      ['locations', '地点', ['locations']],
      ['items', '物品', ['items']],
      ['rules', '规则与年表', ['worldview', 'power', 'timeline']],
      ['relationships', '关系', ['relationships']],
      ['threads', '伏笔与情节线', ['foreshadowings', 'plotlines']],
    ]

    /** 「从一段文字建卡」的建议属于哪个分组：建卡类型可能不在当前左栏分组里。 */
    function cardSelForProposal(folder) {
      const target = WORLD_GROUPS.find(entry => entry[2].includes(folder)) ?? WORLD_GROUPS[0]
      return { group: target[0], creating: folder }
    }

    const VALUE_TEXT = {
      protagonist: '主角',
      antagonist: '对手',
      major: '重要配角',
      supporting: '配角',
      small: '小',
      medium: '中',
      large: '大',
      region: '板块（地图上的一块领土）',
      city: '城镇',
      site: '地点',
      main: '主线',
      sub: '副线',
    }

    const RELATION_KINDS = ['同盟', '敌对', '附庸', '竞争', '中立']

    /**
     * 引用字段的候选过滤：名字 / 别名 / id / 一句摘要，大小写与空格都放过。
     * 空查询就是全部；名字前缀 > 名字/别名包含 > id > 摘要。
     */
    function filterCardRefs(options, query) {
      const list = Array.isArray(options) ? options : []
      const text = String(query ?? '').trim().toLowerCase()
      if (text.length === 0) return list
      const scored = []
      for (const option of list) {
        const name = String(option?.name ?? '').toLowerCase()
        const id = String(option?.id ?? '').toLowerCase()
        const aliases = (Array.isArray(option?.aliases) ? option.aliases : []).map(item => String(item ?? '').toLowerCase())
        const summary = String(option?.summary ?? '').toLowerCase()
        let score = -1
        if (name.startsWith(text)) score = 3
        else if (name.includes(text)) score = 2
        else if (aliases.some(alias => alias.includes(text))) score = 2
        else if (id.includes(text)) score = 1
        else if (summary.includes(text)) score = 0
        if (score >= 0) scored.push({ option, score })
      }
      scored.sort((a, b) => b.score - a.score || String(a.option?.name ?? '').localeCompare(String(b.option?.name ?? ''), 'zh-Hans-CN'))
      return scored.map(item => item.option)
    }

    /** 设定页左栏的卡列表过滤：名字 / 别名 / id / 摘要（复用引用候选的规则）。 */
    function filterCardList(cards, query) {
      const list = (Array.isArray(cards) ? cards : []).map(card => ({
        ...card,
        aliases: Array.isArray(card?.fields?.aliases) ? card.fields.aliases : [],
        summary: cardSummary(card, {}),
      }))
      return filterCardRefs(list, query)
    }

    /**
     * 引用字段的可搜索候选。原生 select 卡一多就翻不动，这里给一个带过滤的组合框：
     * 当前值以名字显示，点开有搜索框，回车选第一条，Esc 收起。
     */
    function CardRefPicker({ value, options, names, emptyLabel, inputKey, onChange }) {
      const [open, setOpen] = React.useState(false)
      const [query, setQuery] = React.useState('')
      const named = (options ?? []).map(option => ({ ...option, name: option.name ?? names?.[option.id] ?? option.id }))
      const current = value ? (named.find(option => option.id === value) ?? { id: value, name: names?.[value] ?? value, missing: true }) : null
      const matched = filterCardRefs(named, query).slice(0, 60)
      const choose = next => {
        onChange(next)
        setQuery('')
        setOpen(false)
      }
      return h(
        'div',
        { className: 'nf-refpick', 'data-nf-action': 'ref-picker' },
        h(
          'button',
          {
            type: 'button',
            className: 'nf-refpick-button',
            'aria-haspopup': 'listbox',
            'aria-expanded': open,
            'data-nf-input': inputKey,
            onClick: () => setOpen(!open),
            onKeyDown: event => {
              if (event.key === 'Escape') setOpen(false)
            },
          },
          h('span', { className: current ? 'nf-refpick-name' : 'nf-refpick-empty' }, current ? current.name : emptyLabel),
          h('span', { className: 'nf-refpick-caret', 'aria-hidden': true }, open ? '▴' : '▾'),
        ),
        open
          ? h(
              'div',
              { className: 'nf-refpick-pop' },
              h('input', {
                className: 'nf-input',
                autoFocus: true,
                value: query,
                placeholder: '搜名字、别名或 id…',
                'aria-label': '搜索候选',
                'data-nf-input': `${inputKey}-query`,
                onChange: event => setQuery(event.target.value),
                onKeyDown: event => {
                  if (event.key === 'Escape') setOpen(false)
                  if (event.key === 'Enter' && matched.length > 0) {
                    event.preventDefault()
                    choose(matched[0].id)
                  }
                },
              }),
              h(
                'div',
                { className: 'nf-refpick-list', role: 'listbox', 'aria-label': '候选' },
                h(
                  'button',
                  { type: 'button', role: 'option', 'aria-selected': !value, className: `nf-refpick-item${value ? '' : ' on'}`, 'data-nf-ref': 'none', onClick: () => choose('') },
                  emptyLabel,
                ),
                matched.length === 0
                  ? h('div', { className: 'nf-refpick-none' }, '没有匹配的卡。')
                  : matched.map(option =>
                      h(
                        'button',
                        {
                          key: option.id,
                          type: 'button',
                          role: 'option',
                          'aria-selected': option.id === value,
                          className: `nf-refpick-item${option.id === value ? ' on' : ''}`,
                          'data-nf-ref': option.id,
                          onClick: () => choose(option.id),
                        },
                        h('span', { className: 'nf-refpick-line' }, option.name, option.missing ? h('span', { className: 'nf-ch-tag' }, '当前') : null),
                        h('span', { className: 'nf-refpick-sub' }, option.id),
                      ),
                    ),
              ),
            )
          : null,
      )
    }

    function cardSummary(card, names) {
      const f = card.fields ?? {}
      const name = id => (id ? (names[id] ?? id) : '')
      if (card.folder === 'characters') return [VALUE_TEXT[f.importance] ?? '', f.role, f.status && f.status !== '在世' ? f.status : '', f.location ? `在${name(f.location)}` : ''].filter(Boolean).join(' · ')
      if (card.folder === 'factions') return [f.type, f.leader ? `领袖 ${f.leader}` : ''].filter(Boolean).join(' · ')
      if (card.folder === 'locations') return f.type === 'region' ? ['板块', f.terrain, f.faction ? name(f.faction) : '无主'].filter(Boolean).join(' · ') : [f.type === 'city' ? '城镇' : '地点', f.parent ? `位于${name(f.parent)}` : '未指定板块'].join(' · ')
      if (card.folder === 'items') return [f.type, f.owner ? `在${name(f.owner)}手里` : '无人持有'].filter(Boolean).join(' · ')
      if (card.folder === 'relationships') return `${name(f.subject)} ↔ ${name(f.object)}${f.temperature ? ` · ${f.temperature}` : ''}`
      if (card.folder === 'foreshadowings') return `第 ${f.plant_chapter || '?'} 章埋 → 第 ${f.plan_resolve_chapter || '?'} 章收${/resolved|已收/u.test(f.status ?? '') ? ' · 已回收' : ''}`
      if (card.folder === 'plotlines') return VALUE_TEXT[f.kind] ?? ''
      if (card.folder === 'timeline') return f.story_date ?? ''
      return f.scope ?? ''
    }

    /**
     * 回收站：删掉的卡不会真的消失（文件本来就在 .snapshots/deleted），
     * 这里把它们列出来，点一下就放回原来的目录。
     */
    function TrashPanel({ book, running }) {
      const [open, setOpen] = React.useState(false)
      const [items, setItems] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const load = async () => {
        try {
          const data = await api(`/trash?book=${enc(book)}`)
          setItems(data.items ?? [])
        } catch (error) {
          set({ error: messageOf(error) })
        }
      }
      const restore = async id => {
        if (busy) return
        setBusy(true)
        try {
          await post('/trash/restore', { book, id })
          // 恢复改变了 world.cards：只刷回收站和 state 计数不够，列表本身来自 /world。
          await Promise.all([load(), loadBlueprintTab('world'), refreshState(book).catch(() => {})])
          set({ notice: '已经从回收站放回来了。', error: null })
        } catch (error) {
          set({ error: messageOf(error) })
        } finally {
          setBusy(false)
        }
      }
      const alive = (items ?? []).filter(item => item.alive)
      return h(
        'div',
        { className: 'nf-trash' },
        h(
          'button',
          {
            type: 'button',
            className: 'nf-sec-link',
            'data-nf-action': 'trash',
            onClick: () => {
              const next = !open
              setOpen(next)
              if (next) void load()
            },
          },
          open ? '收起回收站' : `回收站${items && alive.length > 0 ? ` · ${alive.length}` : ''}`,
        ),
        open
          ? h(
              'div',
              { className: 'nf-trash-list' },
              !items ? h('div', { className: 'nf-hint' }, '正在看…') : null,
              items && alive.length === 0 ? h('div', { className: 'nf-hint' }, '回收站是空的。删掉的设定卡会先放在这里，可以随时拿回来。') : null,
              alive.map(item =>
                h(
                  'div',
                  { key: item.id, className: 'nf-trash-row' },
                  h('span', { className: 'nf-trash-name' }, item.name),
                  h('span', { className: 'nf-trash-meta' }, `${WORLD_GROUP_LABEL[item.folder] ?? item.folder} · ${agoText(item.deletedAt)}`),
                  h(
                    'button',
                    { type: 'button', className: 'nf-ghost', 'data-nf-action': 'trash-restore', disabled: busy || running, onClick: () => void restore(item.id) },
                    '放回来',
                  ),
                ),
              ),
            )
          : null,
      )
    }

    const WORLD_GROUP_LABEL = { characters: '人物', factions: '势力', locations: '地点', items: '物品', power: '力量体系', worldview: '世界观', timeline: '时间线', relationships: '关系', foreshadowings: '伏笔', plotlines: '情节线' }

    function WorldTab({ s, world, book, running }) {
      const sel = s.cardSel ?? {}
      const [query, setQuery] = React.useState('')
      const [newFrom, setNewFrom] = React.useState('')
      const [newOpen, setNewOpen] = React.useState(false)
      const [newBusy, setNewBusy] = React.useState(false)
      const [newError, setNewError] = React.useState('')
      const [newProposal, setNewProposal] = React.useState(null)
      const newPendingRef = React.useRef(new Map())
      const worldMountedRef = React.useRef(true)
      React.useEffect(() => {
        worldMountedRef.current = true
        return () => {
          worldMountedRef.current = false
          const entries = [...newPendingRef.current.entries()]
          newPendingRef.current.clear()
          for (const [id, owner] of entries) void settleProposal(owner, id, 'reject')
        }
      }, [])
      const runNewCard = async () => {
        const text = newFrom.trim()
        if (newBusy || text.length === 0) return
        const previous = newProposal?.proposalId ? String(newProposal.proposalId) : ''
        const requestBook = book
        setNewBusy(true)
        setNewError('')
        setNewProposal(null)
        try {
          if (previous) {
            const owner = newPendingRef.current.get(previous) ?? requestBook
            newPendingRef.current.delete(previous)
            await settleProposal(owner, previous, 'reject')
            if (!worldMountedRef.current) return
          }
          const data = await post('/ai/assist', { book: requestBook, mode: 'card-new', text })
          const newId = data?.proposalId ? String(data.proposalId) : ''
          if (!worldMountedRef.current) {
            if (newId) void settleProposal(requestBook, newId, 'reject')
            return
          }
          if (newId) newPendingRef.current.set(newId, requestBook)
          setNewProposal(data ?? null)
        } catch (error) {
          if (worldMountedRef.current) setNewError(messageOf(error))
        } finally {
          if (worldMountedRef.current) setNewBusy(false)
        }
      }
      const useProposal = () => {
        if (!newProposal?.folder) return
        const proposal = newProposal
        guarded(() => {
          // 所有权移交给新建表单：由 CardEditor 的 pendingRef 在保存/卸载时结算。
          if (proposal.proposalId) newPendingRef.current.delete(String(proposal.proposalId))
          set({
            cardSeed: { folder: proposal.folder, fields: proposal.fields ?? {}, sections: proposal.sections ?? [], proposalId: proposal.proposalId ?? '' },
            // 以前只 set creating，group 还停在旧分组：跨组时右栏条件不满足，表单根本不打开展示。
            cardSel: cardSelForProposal(proposal.folder),
          })
          setNewProposal(null)
          setNewOpen(false)
          setNewFrom('')
        })
      }
      const discardNewProposal = async () => {
        const id = newProposal?.proposalId ? String(newProposal.proposalId) : ''
        const owner = id ? newPendingRef.current.get(id) ?? book : ''
        setNewProposal(null)
        if (id) {
          newPendingRef.current.delete(id)
          await settleProposal(owner, id, 'reject')
        }
      }
      const group = WORLD_GROUPS.find(([id]) => id === sel.group) ?? WORLD_GROUPS[0]
      const folders = group[2]
      const inGroup = world.cards.filter(card => folders.includes(card.folder))
      const cards = filterCardList(inGroup, query)
      const countOf = entry => world.cards.filter(card => entry[2].includes(card.folder)).length
      const selected = sel.id ? world.cards.find(card => card.id === sel.id) ?? null : null
      const creating = !selected && sel.creating && folders.includes(sel.creating) ? sel.creating : null
      const discardSeedProposal = () => {
        const seedId = s.cardSeed?.proposalId
        if (!seedId) return
        set({ cardSeed: null })
      }
      const pick = patch =>
        guarded(() => {
          discardSeedProposal()
          set({ cardSel: { group: group[0], ...patch } })
        })
      const empty = world.cards.length === 0
      // 世界设定分三轮生成（核心/扩展/关联）：中途断过就告诉作者还差哪一轮
      const ROUND_LABEL = { core: '核心', extras: '扩展', links: '关联' }
      const rounds = world.rounds ?? {}
      const unfinished = Object.entries(ROUND_LABEL).filter(([key]) => (rounds[key] ?? '') !== 'done')

      return h(
        'div',
        { className: 'nf-world' },
        h(
          'div',
          { className: 'nf-world-side' },
          unfinished.length > 0
            ? h(
                'div',
                { className: 'nf-hint', 'data-nf-rounds': unfinished.map(([key]) => key).join(',') },
                `世界设定还没生成完：${unfinished.map(([, label]) => label).join('、')}这一轮没做。点「生成世界设定」会接着补，已有的不会重做。`,
              )
            : null,
          h(
            'div',
            { className: 'nf-chips', role: 'tablist', 'aria-label': '设定类别' },
            WORLD_GROUPS.map(entry =>
              h(
                'button',
                {
                  key: entry[0],
                  type: 'button',
                  role: 'tab',
                  'aria-selected': entry[0] === group[0],
                  className: `nf-chipbtn${entry[0] === group[0] ? ' on' : ''}`,
                  'data-nf-group': entry[0],
                  onClick: () =>
                    guarded(() => {
                      discardSeedProposal()
                      set({ cardSel: { group: entry[0] } })
                    }),
                },
                `${entry[1]} ${countOf(entry)}`,
              ),
            ),
          ),
          empty
            ? h(
                'div',
                { className: 'nf-empty', style: { padding: '26px 8px' } },
                '还没有设定。让墨阁根据故事核和总纲生成一整套：人物、势力、地点、物品、规则，以及一张地图。',
                h('div', { style: { marginTop: 12 } }, h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none' }, 'data-nf-action': 'world-build', disabled: running, onClick: () => void runAction('world') }, '生成世界设定')),
              )
            : h(
                'div',
                null,
                h(
                  'div',
                  { className: 'nf-cardsearch' },
                  h('input', {
                    className: 'nf-input',
                    value: query,
                    placeholder: `在${group[1]}里搜名字 / 别名 / id`,
                    'aria-label': `搜索${group[1]}`,
                    'data-nf-input': 'card-list-search',
                    onChange: event => setQuery(event.target.value),
                    onKeyDown: event => {
                      if (event.key === 'Escape') setQuery('')
                    },
                  }),
                  query.length > 0 ? h('button', { type: 'button', className: 'nf-ghost', 'data-nf-action': 'card-search-clear', onClick: () => setQuery('') }, '清空') : null,
                ),
                h(
                  'div',
                  { className: 'nf-cardlist' },
                  inGroup.length === 0 ? h('div', { className: 'nf-hint', style: { margin: '10px 2px' } }, `还没有${group[1]}。`) : null,
                  inGroup.length > 0 && cards.length === 0
                    ? h('div', { className: 'nf-hint', style: { margin: '10px 2px' }, 'data-nf-action': 'card-search-empty' }, `这一组里没有匹配「${query.trim()}」的卡。`)
                    : null,
                  cards.map(card =>
                  h(
                    'button',
                    {
                      key: card.id,
                      type: 'button',
                      className: `nf-carditem${selected?.id === card.id ? ' on' : ''}`,
                      'data-nf-card': card.id,
                      onClick: () => pick({ id: card.id }),
                    },
                      h('span', { className: 'nf-carditem-name' }, card.name, card.pending ? h('span', { className: 'nf-ch-tag' }, '待补') : null),
                      h('span', { className: 'nf-carditem-sub' }, cardSummary(card, world.names) || (folders.length > 1 ? ((world.schema ?? {})[card.folder]?.label ?? '') : '')),
                    ),
                  ),
                ),
              ),
          h(
            'div',
            { className: 'nf-world-add' },
            folders.map(folder =>
              h(
                'button',
                {
                  key: folder,
                  type: 'button',
                  className: 'nf-btn',
                  'data-nf-action': `card-new-${folder}`,
                  disabled: running,
                  onClick: () => pick({ creating: folder }),
                },
                `＋ ${(world.schema ?? {})[folder]?.label ?? folder}`,
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'nf-btn',
                'data-nf-action': 'card-new-from-text',
                disabled: running || newBusy,
                onClick: () => {
                  setNewOpen(!newOpen)
                  setNewError('')
                },
              },
              newOpen ? '收起文字建卡' : '从一段文字建卡…',
            ),
          ),
          newOpen
            ? h(
                'div',
                { className: 'nf-newcard', 'data-nf-action': 'card-new-panel' },
                h('div', { className: 'nf-hint', style: { margin: '0 0 6px' } }, '贴一段正文或人物小传，墨阁先判断该建成哪一类设定卡、能把哪些字段填上；你确认后才进新建表单。'),
                h('textarea', {
                  className: 'nf-textarea',
                  rows: 4,
                  value: newFrom,
                  placeholder: '例如：码头东头修表的沈默，左手少一截小指，谁来找他打听老账，他都先说表没修好。',
                  'aria-label': '用来新建设定卡的文字',
                  'data-nf-input': 'card-new-source',
                  onChange: event => setNewFrom(event.target.value),
                }),
                h(
                  'div',
                  { className: 'nf-airow' },
                  h('button', { type: 'button', className: 'nf-btn primary', 'data-nf-action': 'card-new-suggest', disabled: newBusy || running || newFrom.trim().length === 0, onClick: () => void runNewCard() }, newBusy ? '墨阁在看…' : '让墨阁判断'),
                  h('span', { className: 'nf-hint', style: { margin: 0 } }, '只生成建议，不会自动建卡。'),
                ),
                newError ? h('div', { className: 'nf-err', role: 'alert' }, newError) : null,
                newProposal
                  ? h(
                      'div',
                      { className: 'nf-aipreview', 'data-nf-action': 'card-new-preview' },
                      h('div', { className: 'nf-aipreview-title' }, `建议建成〔${newProposal.label ?? newProposal.folder}〕${newProposal.fields?.name ? ` ${newProposal.fields.name}` : ''}`),
                      h(
                        'div',
                        { className: 'nf-hint', style: { margin: '2px 0 6px' } },
                        `能填 ${Object.keys(newProposal.fields ?? {}).length} 个字段${(newProposal.sections ?? []).length > 0 ? `、${newProposal.sections.length} 个小节` : ''}。点下面按钮会打开新建表单并填入这些内容，你还可以改。`,
                      ),
                      Object.entries(newProposal.fields ?? {}).map(([key, value]) =>
                        h('div', { key, className: 'nf-aipreview-item' }, h('b', null, (world.schema?.[newProposal.folder]?.fields ?? []).find(field => field.key === key)?.label ?? key), h('p', null, Array.isArray(value) ? value.join('、') : String(value))),
                      ),
                      (newProposal.sections ?? []).map(section => h('div', { key: `s:${section.title}`, className: 'nf-aipreview-item' }, h('b', null, section.title), h('p', null, section.text))),
                      h(
                        'div',
                        { className: 'nf-airow' },
                        h('button', { type: 'button', className: 'nf-btn primary', 'data-nf-action': 'card-new-use', onClick: useProposal }, '用这个去建卡'),
                        h('button', { type: 'button', className: 'nf-ghost', onClick: () => void discardNewProposal() }, '放弃'),
                      ),
                    )
                  : null,
              )
            : null,
          h(
            'div',
            { className: 'nf-world-tools' },
            world.failedRounds
              ? h('button', { type: 'button', className: 'nf-sec-link', disabled: running, onClick: () => void runAction('world') }, '上次有一部分没生成出来，点这里补齐')
              : null,
            // 回收站常驻：删光设定卡之后还能从这里反悔，不能跟着 empty 分支一起消失。
            h(TrashPanel, { book, running }),
            !empty
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'nf-sec-link',
                    disabled: running,
                    onClick: () =>
                      ask({
                        title: '全部重做',
                        message: '会删掉现在所有的设定卡，重新生成一整套（现有的会先留一份快照，在书目录的 .snapshots 里）。已经写好的章不受影响，但可能和新设定对不上。',
                        ok: '全部重做',
                        danger: true,
                        onOk: () => void runAction('world', { redo: true }),
                      }),
                  },
                  '全部重做…',
                )
              : null,
          ),
        ),
        h(
          'div',
          { className: 'nf-world-main' },
          selected
            ? h(CardEditor, { key: `${selected.id}:${selected.version ?? ''}:${JSON.stringify(selected).length}`, s, world, card: selected, folder: selected.folder, book, running })
            : creating
              ? h(CardEditor, { key: `new:${creating}:${s.cardSeed?.proposalId ?? ''}`, s, world, card: null, folder: creating, book, running })
              : h(
                  'div',
                  { className: 'nf-world-blank' },
                  h(
                    'div',
                    { className: 'nf-empty' },
                    empty ? '生成之后，可以在这里逐张看、逐张改。' : `从左边选一张${group[1]}卡来看或改；改完的内容，下一章就会按新的写。`,
                  ),
                  // 没选中卡的时候，右栏不该是一块白：给一份设定规模的概览
                  empty
                    ? null
                    : h(
                        'div',
                        { className: 'nf-world-sum', 'aria-label': '设定规模' },
                        WORLD_GROUPS.map(entry =>
                          h(
                            'div',
                            { key: entry[0], className: 'nf-world-sumrow' },
                            h('span', null, entry[1]),
                            h('b', null, String(countOf(entry))),
                          ),
                        ),
                      ),
                  !empty && cards.length > 0
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'nf-btn',
                          'data-nf-action': 'world-first',
                          onClick: () => pick({ id: cards[0].id }),
                        },
                        `先看「${cards[0].name ?? cards[0].id}」`,
                      )
                    : null,
                ),
        ),
      )
    }

    /** 相邻板块：一行一条（相邻的板块 / 通路 / 路程）。地图靠它决定谁挨着谁。 */
    function AdjacencyEditor({ value, regions, onChange }) {
      const rows = (value ?? []).map(item => {
        const [to = '', via = '', travel = ''] = String(item).split('|')
        return { to, via, travel }
      })
      const emit = next => onChange(next.filter(row => row.to).map(row => `${row.to}|${row.via.replace(/\|/gu, '／')}|${row.travel.replace(/\|/gu, '／')}`))
      const update = (index, patch) => emit(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
      const free = regions.filter(region => !rows.some(row => row.to === region.id))
      return h(
        'div',
        { className: 'nf-rows' },
        rows.map((row, index) =>
          h(
            'div',
            { key: `${row.to}:${index}`, className: 'nf-row3' },
            h(
              'select',
              { className: 'nf-select', value: row.to, 'aria-label': '相邻的板块', onChange: event => update(index, { to: event.target.value }) },
              regions.filter(region => region.id === row.to || !rows.some(other => other.to === region.id)).map(region => h('option', { key: region.id, value: region.id }, region.name)),
            ),
            h('input', { className: 'nf-input', value: row.via, placeholder: '怎么通（山口 / 官道 / 渡口）', 'aria-label': '通路', onChange: event => update(index, { via: event.target.value }) }),
            h('input', { className: 'nf-input', value: row.travel, placeholder: '走多久（步行五日）', 'aria-label': '路程', onChange: event => update(index, { travel: event.target.value }) }),
            h('button', { type: 'button', className: 'nf-ghost', title: '不相邻了', onClick: () => emit(rows.filter((_row, i) => i !== index)) }, '移除'),
          ),
        ),
        free.length > 0
          ? h('button', { type: 'button', className: 'nf-sec-link', onClick: () => emit([...rows, { to: free[0].id, via: '', travel: '' }]) }, '＋ 加一块相邻的板块')
          : rows.length === 0
            ? h('span', { className: 'nf-hint', style: { margin: 0 } }, '还没有别的板块可以相邻。')
            : null,
      )
    }

    /** 对外关系：对方势力 / 关系 / 原因。 */
    function RelationsEditor({ value, factions, onChange }) {
      const rows = (value ?? []).map(item => {
        const [to = '', kind = '', reason = ''] = String(item).split('|')
        return { to, kind, reason }
      })
      const emit = next => onChange(next.filter(row => row.to).map(row => `${row.to}|${row.kind}|${row.reason.replace(/\|/gu, '／')}`))
      const update = (index, patch) => emit(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
      const free = factions.filter(faction => !rows.some(row => row.to === faction.id))
      return h(
        'div',
        { className: 'nf-rows' },
        rows.map((row, index) =>
          h(
            'div',
            { key: `${row.to}:${index}`, className: 'nf-row3' },
            h(
              'select',
              { className: 'nf-select', value: row.to, 'aria-label': '对方势力', onChange: event => update(index, { to: event.target.value }) },
              factions.filter(faction => faction.id === row.to || !rows.some(other => other.to === faction.id)).map(faction => h('option', { key: faction.id, value: faction.id }, faction.name)),
            ),
            h(
              'select',
              { className: 'nf-select', value: row.kind, 'aria-label': '关系', onChange: event => update(index, { kind: event.target.value }) },
              [...new Set([row.kind, ...RELATION_KINDS].filter(Boolean))].map(kind => h('option', { key: kind, value: kind }, kind)),
            ),
            h('input', { className: 'nf-input', value: row.reason, placeholder: '为什么', 'aria-label': '原因', onChange: event => update(index, { reason: event.target.value }) }),
            h('button', { type: 'button', className: 'nf-ghost', onClick: () => emit(rows.filter((_row, i) => i !== index)) }, '移除'),
          ),
        ),
        free.length > 0 ? h('button', { type: 'button', className: 'nf-sec-link', onClick: () => emit([...rows, { to: free[0].id, kind: '中立', reason: '' }]) }, '＋ 加一条对外关系') : null,
      )
    }

    /**
     * 一张设定卡的表单。上半是结构化字段（地图、检查、写前背包都靠它们），
     * 下半是给写手读的描述。card = null 表示新建。
     */
    function CardEditor({ s, world, card, folder, book, running }) {
      const schema = (world.schema ?? {})[folder] ?? { label: folder, fields: [], sections: [] }
      const initialFields = () => {
        const out = {}
        // 从文字建卡：AI 建议先在表单里当初始值；作者仍可改，点「建卡」才落盘。
        const seed = !card && s.cardSeed?.folder === folder ? (s.cardSeed.fields ?? {}) : null
        for (const field of schema.fields) out[field.key] = card?.fields?.[field.key] ?? seed?.[field.key] ?? (field.list ? [] : '')
        if (!card && folder === 'locations') Object.assign(out, { type: 'site' })
        if (!card && folder === 'characters') Object.assign(out, { importance: 'supporting', status: '在世' })
        return out
      }
      const initialSections = () => {
        const titles = [...schema.sections.filter(title => title !== '言行史')]
        const existing = card?.sections ?? []
        const seed = !card && s.cardSeed?.folder === folder ? (s.cardSeed.sections ?? []) : []
        for (const section of seed) if (!titles.includes(section.title)) titles.push(section.title)
        for (const section of existing) if (!titles.includes(section.title)) titles.push(section.title)
        return titles.map(title => ({
          title,
          text: (existing.find(section => section.title === title)?.text ?? seed.find(section => section.title === title)?.text ?? '').replace(/^（待补）$/u, ''),
        }))
      }
      const [fields, setFields] = React.useState(initialFields)
      const [sections, setSections] = React.useState(initialSections)
      const [busy, setBusy] = React.useState(false)
      const [aiInstruction, setAiInstruction] = React.useState('')
      const [aiExtract, setAiExtract] = React.useState(false)
      const [aiSource, setAiSource] = React.useState('')
      const [aiBusy, setAiBusy] = React.useState(false)
      const [aiError, setAiError] = React.useState('')
      const [aiProposal, setAiProposal] = React.useState(null)
      // 已填入表单 / 从文字建卡带入、但还没保存成功的提案：保存成功才 adopt；放弃或重载才 reject。
      const [pendingProposals, setPendingProposals] = React.useState(() => {
        const seed = !card && s.cardSeed?.folder === folder ? s.cardSeed : null
        return seed?.proposalId ? [String(seed.proposalId)] : []
      })
      const seedProposalId = !card && s.cardSeed?.folder === folder && s.cardSeed?.proposalId ? String(s.cardSeed.proposalId) : ''
      // 未结算提案的权威登记（id → 发起时的书）：组件卸载/删除卡时据此 reject，已保存的提前移出。
      const pendingRef = React.useRef(new Map(seedProposalId ? [[seedProposalId, book]] : []))
      const mountedRef = React.useRef(true)
      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          const entries = [...pendingRef.current.entries()]
          pendingRef.current.clear()
          for (const [id, owner] of entries) void settleProposal(owner, id, 'reject')
        }
      }, [])
      const [sourceHits, setSourceHits] = React.useState(null)
      const [sourceBusy, setSourceBusy] = React.useState(false)
      const [deleteChoices, setDeleteChoices] = React.useState(null)
      const [replaceTarget, setReplaceTarget] = React.useState('')
      // 这张卡被模型（事实回写）或别处改过？
      const external = useExternalWatch(card ? { book, kind: 'card', id: card.id } : null, card?.version ?? '')
      const names = world.names ?? {}
      const cardsIn = target => world.cards.filter(item => item.folder === target && item.id !== card?.id)
      const isRegion = folder === 'locations' && fields.type === 'region'

      const change = (key, value) => {
        setFields({ ...fields, [key]: value })
        markDirty()
      }
      const changeSection = (title, text) => {
        setSections(sections.map(section => (section.title === title ? { ...section, text } : section)))
        markDirty()
      }
      const isEmptyField = value => (Array.isArray(value) ? value.length === 0 : String(value ?? '').trim().length === 0)
      const sourceSearchTerms = () => [
        ...new Set(
          [fields.name, ...(Array.isArray(fields.aliases) ? fields.aliases : [])]
            .map(item => String(item ?? '').trim())
            .filter(Boolean),
        ),
      ].slice(0, 4)
      const findSourceHits = async () => {
        const terms = sourceSearchTerms()
        if (terms.length === 0) {
          setAiError('先给这张卡起个名字或别名，墨阁才知道去正文里找谁。')
          return
        }
        setSourceBusy(true)
        setAiError('')
        setSourceHits(null)
        try {
          // 名字与别名分别搜（/search 的多个词是“同时出现”，这里要的是“任一命中”）；同章去重、最近的章排前面。
          const results = await Promise.all(
            terms.map(term => api(`/search?book=${enc(book)}&q=${enc(term)}&limit=20`).catch(() => null)),
          )
          const byChapter = new Map()
          for (const [index, data] of results.entries()) {
            for (const hit of Array.isArray(data?.chapters) ? data.chapters : []) {
              if (!hit?.snippet || !Number(hit.n)) continue
              if (!byChapter.has(hit.n)) byChapter.set(hit.n, { ...hit, matched: terms[index] })
            }
          }
          const hits = [...byChapter.values()].sort((a, b) => Number(b.n) - Number(a.n)).slice(0, 6)
          setSourceHits(hits)
          if (hits.length === 0) setAiError(`正文里暂时没找到提到「${terms.join(' / ')}」的段落；可以直接贴一段文字。`)
        } catch (failure) {
          setAiError(messageOf(failure))
        } finally {
          setSourceBusy(false)
        }
      }
      const addSourceHit = hit => {
        const piece = `第 ${hit.n} 章${hit.title ? `「${hit.title}」` : ''}：${hit.snippet}`
        const next = [aiSource.trim(), piece].filter(Boolean).join('\n\n')
        if (next.length > 8000) {
          setAiError('提取素材最多 8,000 字，先删掉一点再加段落。')
          return
        }
        setAiSource(next)
        setAiError('')
      }
      const runCardAi = async mode => {
        if (aiBusy || busy || running) return
        if (mode === 'card-extract' && aiSource.trim().length === 0) {
          setAiError('先贴一段正文或人设文字，再让墨阁提取。')
          return
        }
        const previous = aiProposal?.proposalId ? String(aiProposal.proposalId) : ''
        const requestBook = book
        setAiBusy(true)
        setAiError('')
        setAiProposal(null)
        try {
          if (previous) {
            const owner = pendingRef.current.get(previous) ?? requestBook
            pendingRef.current.delete(previous)
            setPendingProposals(list => list.filter(item => item !== previous))
            await settleProposal(owner, previous, 'reject')
            if (!mountedRef.current) return
          }
          const data = await post('/ai/assist', {
            book: requestBook,
            mode,
            folder,
            id: card?.id ?? '',
            fields,
            sections,
            instruction: aiInstruction.trim(),
            ...(mode === 'card-extract' ? { text: aiSource.trim() } : {}),
          })
          const newId = data?.proposalId ? String(data.proposalId) : ''
          if (!mountedRef.current) {
            if (newId) void settleProposal(requestBook, newId, 'reject')
            return
          }
          if ((!data?.fields || Object.keys(data.fields).length === 0) && (!Array.isArray(data?.sections) || data.sections.length === 0)) {
            throw new Error('墨阁这次没有给出可用的建议，再试一次。')
          }
          if (newId) {
            pendingRef.current.set(newId, requestBook)
            setPendingProposals(list => (list.includes(newId) ? list : [...list, newId]))
          }
          setAiProposal({ mode, fields: data.fields ?? {}, sections: Array.isArray(data.sections) ? data.sections : [], proposalId: data.proposalId ?? '' })
        } catch (failure) {
          if (mountedRef.current) setAiError(messageOf(failure))
        } finally {
          if (mountedRef.current) setAiBusy(false)
        }
      }
      const applyCardAi = fillOnly => {
        if (!aiProposal) return
        setFields(current => {
          const next = { ...current }
          for (const field of schema.fields) {
            if (!(field.key in aiProposal.fields)) continue
            if (fillOnly && !isEmptyField(current[field.key])) continue
            next[field.key] = aiProposal.fields[field.key]
          }
          return next
        })
        setSections(current => {
          const next = current.map(section => {
            const suggested = aiProposal.sections.find(item => item.title === section.title)
            if (!suggested) return section
            if (fillOnly && String(section.text ?? '').trim().length > 0) return section
            return { ...section, text: suggested.text }
          })
          for (const suggested of aiProposal.sections) {
            if (suggested.title === '言行史' || next.some(section => section.title === suggested.title)) continue
            next.push({ title: suggested.title, text: suggested.text })
          }
          return next
        })
        // 预览 id 已在 pendingRef/pendingProposals 里登记；采用只改变“已填入表单”的语义，仍待保存。
        markDirty()
        setAiProposal(null)
        set({ notice: '已填入表单，还没保存；检查后点「保存」/「建卡」。' })
      }
      const discardCardAi = async () => {
        const id = aiProposal?.proposalId ? String(aiProposal.proposalId) : ''
        const owner = id ? pendingRef.current.get(id) ?? book : ''
        setAiProposal(null)
        if (id) {
          pendingRef.current.delete(id)
          setPendingProposals(list => list.filter(item => item !== id))
          await settleProposal(owner, id, 'reject')
        }
      }
      const saveCard = async () => {
        if (busy) return
        if (String(fields.name ?? '').trim().length === 0) {
          set({ error: '先给它起个名字。' })
          return
        }
        // 只发改过的字段，并带上「加载时的版本 + 这些字段的旧值」——
        // 别人改的是别的字段就安全合并，改的是同一处才会来问你。
        const payload = { book, folder, id: card?.id ?? '', fields, sections }
        if (card) {
          const changedFields = {}
          const baseFields = {}
          for (const field of schema.fields) {
            const now = fields[field.key]
            const was = card.fields?.[field.key]
            if (sameValue(now, was)) continue
            changedFields[field.key] = now
            baseFields[field.key] = was ?? (field.list ? [] : '')
          }
          const changedSections = []
          const baseSections = {}
          for (const section of sections) {
            const was = card.sections?.find(item => item.title === section.title)?.text ?? ''
            if (section.text === was) continue
            changedSections.push(section)
            baseSections[section.title] = was
          }
          Object.assign(payload, {
            baseVersion: card.version ?? '',
            base: { fields: baseFields, sections: baseSections },
            fields: changedFields,
            sections: changedSections,
          })
        }
        setBusy(true)
        const applied = pendingProposals.slice()
        const unconsumed = aiProposal?.proposalId ? String(aiProposal.proposalId) : ''
        const owners = new Map()
        for (const id of applied) owners.set(id, pendingRef.current.get(id) ?? book)
        if (unconsumed) owners.set(unconsumed, pendingRef.current.get(unconsumed) ?? book)
        const result = await save('/card', payload, async saved => {
          const fresh = saved?.card ?? null
          const adopted = []
          for (const id of applied) {
            if (!pendingRef.current.has(id)) continue
            pendingRef.current.delete(id)
            adopted.push(await settleProposal(owners.get(id) ?? book, id, 'adopt'))
          }
          if (unconsumed && !applied.includes(unconsumed) && pendingRef.current.has(unconsumed)) {
            pendingRef.current.delete(unconsumed)
            await settleProposal(owners.get(unconsumed) ?? book, unconsumed, 'reject')
          }
          setPendingProposals([])
          setAiProposal(null)
          const missed = adopted.filter(item => !item.ok && !item.skipped)
          set({
            dirty: false,
            notice: `「${fresh?.name ?? fields.name}」已保存。${folder === 'locations' || folder === 'factions' ? '地图已同步更新。' : ''}${saved?.merged ? '（你改的时候别人也改过这张卡，已合并）' : ''}${missed.length ? `（有 ${missed.length} 条 AI 提案状态没记上，不影响已保存的卡。）` : ''}`,
          })
          await loadBlueprintTab('world')
          set({ cardSel: { group: (s.cardSel ?? {}).group ?? WORLD_GROUPS.find(entry => entry[2].includes(folder))?.[0], id: fresh?.id ?? card?.id }, cardSeed: null })
          void refreshState().catch(() => {})
        }, async () => {
          // 重新载入 = 放弃表单及随表单带入的提案；按原 card.id 保持选中，显示磁盘最新版。
          const toReject = [...applied, ...(unconsumed ? [unconsumed] : [])].filter(id => pendingRef.current.has(id))
          for (const id of toReject) pendingRef.current.delete(id)
          for (const id of toReject) await settleProposal(owners.get(id) ?? book, id, 'reject')
          setPendingProposals([])
          setAiProposal(null)
          set({ dirty: false })
          await loadBlueprintTab('world')
          set({ cardSel: { group: (s.cardSel ?? {}).group ?? WORLD_GROUPS.find(entry => entry[2].includes(folder))?.[0], id: card?.id ?? s.cardSel?.id ?? '' }, cardSeed: null, notice: '已重新载入磁盘上的最新设定卡；你刚才的修改没有保存。' })
          void refreshState().catch(() => {})
        })
        setBusy(false)
        if (!result) return
      }
      const remove = async (mode, replaceWith = '') => {
        const result = await save('/card/delete', { book, id: card.id, ...(mode ? { mode } : {}), ...(replaceWith ? { replaceWith } : {}) })
        if (!result) return
        if (result.ok === false) {
          setDeleteChoices({ usedIn: result.usedIn ?? [], batchUsedIn: result.batchUsedIn ?? [], message: result.message })
          return
        }
        // 删卡成功：随这张卡编辑但尚未保存的 AI 提案全部作废，避免卸载后常驻 pending。
        const entries = [...pendingRef.current.entries()]
        pendingRef.current.clear()
        for (const [id, owner] of entries) void settleProposal(owner, id, 'reject')
        setPendingProposals([])
        setAiProposal(null)
        setDeleteChoices(null)
        setReplaceTarget('')
        const cleared = result.cleaned
          ? `已从 ${result.cleaned.chapters?.length ?? 0} 章章纲${(result.cleaned.batches?.length ?? 0) > 0 ? `、${result.cleaned.batches.length} 个批次卡` : ''}里清理了引用。`
          : ''
        set({ dirty: false, cardSel: { group: (s.cardSel ?? {}).group }, notice: `「${card.name}」已删除（文件挪到了书目录的 .snapshots/deleted 里，可以找回）。${cleared}` })
        await loadBlueprintTab('world')
        void refreshState().catch(() => {})
      }

      // 哪些字段对这张卡有意义：板块才有地形/大小/邻接，据点才有所在板块
      const visible = field => {
        if (folder !== 'locations') return true
        if (['terrain', 'size', 'direction', 'adjacent', 'control_history', 'faction'].includes(field.key)) return isRegion
        if (['parent', 'capital_of'].includes(field.key)) return !isRegion
        return true
      }

      const control = field => {
        const key = field.key
        const value = fields[key]
        if (key === 'adjacent') {
          const regions = world.cards.filter(item => item.folder === 'locations' && item.fields?.type === 'region' && item.id !== card?.id).map(item => ({ id: item.id, name: item.name }))
          return h(AdjacencyEditor, { value, regions, onChange: next => change(key, next) })
        }
        if (key === 'relations') {
          return h(RelationsEditor, { value, factions: cardsIn('factions').map(item => ({ id: item.id, name: item.name })), onChange: next => change(key, next) })
        }
        if (key === 'control_history') {
          const rows = (value ?? []).map(item => String(item).split('|'))
          return h('div', { className: 'nf-readonly' }, rows.length > 0 ? rows.map(([chapter, faction]) => `第 ${chapter} 章起归${faction ? (names[faction] ?? faction) : '无主'}`).join('；') : '还没有易主过。正文里发生攻占、割让时会自动记在这里。')
        }
        if (key === 'holds') {
          return h('div', { className: 'nf-readonly' }, (value ?? []).length > 0 ? value.map(id => names[id] ?? id).join('、') : '没有。要让他持有某件物品，到那件物品的卡上把「持有者」设成他。')
        }
        if (key === 'aliases') {
          return h('input', {
            className: 'nf-input',
            value: (value ?? []).join('、'),
            placeholder: '用顿号隔开',
            onChange: event => change(key, event.target.value.split(/[、,，]/u).map(item => item.trim()).filter(Boolean)),
          })
        }
        if (key === 'color') {
          return h(
            'span',
            { className: 'nf-colorfield' },
            h('input', { type: 'color', value: /^#[0-9a-f]{6}$/iu.test(value) ? value : '#b5533c', 'aria-label': '地图颜色', onChange: event => change(key, event.target.value) }),
            h('span', { className: 'nf-hint', style: { margin: 0 } }, '这个势力的领土在地图上的颜色'),
          )
        }
        const choices = world.choices?.[`${folder}.${key}`]
        if (choices) {
          return h(
            'select',
            { className: 'nf-select', value: value ?? '', onChange: event => change(key, event.target.value) },
            [...(choices.includes(value) || !value ? [] : [value]), ...(value ? [] : ['']), ...choices].map(option => h('option', { key: option, value: option }, option === '' ? '（未定）' : (VALUE_TEXT[option] ?? option))),
          )
        }
        if (field.ref) {
          const options = cardsIn(field.ref)
            .filter(item => (key === 'parent' ? item.fields?.type === 'region' : true))
            .map(item => ({
              id: item.id,
              name: item.name,
              aliases: Array.isArray(item.fields?.aliases) ? item.fields.aliases : [],
              summary: cardSummary(item, names),
            }))
          return h(CardRefPicker, {
            value: value ?? '',
            options,
            names,
            emptyLabel: key === 'faction' ? '（无 / 无主）' : '（无）',
            inputKey: `ref-${folder}-${key}`,
            onChange: next => change(key, next),
          })
        }
        return h('input', {
          className: 'nf-input',
          value: value ?? '',
          inputMode: field.number ? 'numeric' : undefined,
          onChange: event => change(key, event.target.value),
        })
      }

      const deeds = card?.sections?.find(section => section.title === '言行史')
      return h(
        'div',
        { className: 'nf-cardform' },
        h(ExternalBanner, { show: external, text: '这张卡在别处被改过（模型可能在对话里改了设定，或定稿回写动过它）', onReload: () => guarded(() => void loadBlueprintTab('world')) }),
        h(
          'div',
          { className: 'nf-cardform-head' },
          h('h3', null, card ? card.name : `新建${schema.label}`),
          card ? h('span', { className: 'nf-cardform-id' }, card.id) : null,
          card?.pending ? h('span', { className: 'nf-ch-tag' }, '待补：墨阁在正文里遇到了它，先建了张空卡') : null,
        ),
        h(
          'div',
          { className: 'nf-moibar', 'data-nf-action': 'card-ai-bar' },
          h('span', { className: 'nf-moilabel' }, '墨'),
          h('input', {
            className: 'nf-moinput',
            value: aiInstruction,
            placeholder: '想补什么？例如：更具体的说话习惯、隐藏动机…',
            'aria-label': '让墨阁补全这张卡的要求',
            onChange: event => setAiInstruction(event.target.value),
            onKeyDown: event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void runCardAi('card-draft')
              }
            },
          }),
          h('button', { type: 'button', className: 'nf-mochip', 'data-nf-action': 'card-ai-draft', disabled: aiBusy || busy || running, onClick: () => void runCardAi('card-draft') }, aiBusy ? '墨阁在写…' : '补全这张卡'),
          h('button', { type: 'button', className: 'nf-mochip', 'data-nf-action': 'card-ai-extract-toggle', disabled: aiBusy || busy || running, onClick: () => setAiExtract(!aiExtract) }, aiExtract ? '收起提取' : '从文字提取…'),
        ),
        aiExtract
          ? h(
              'div',
              { className: 'nf-aiextract' },
              h('textarea', {
                className: 'nf-textarea',
                rows: 3,
                value: aiSource,
                placeholder: '贴一段正文或人设文字，墨阁会从中提取能确定的设定，填到这张卡里；没提到的不编。',
                'aria-label': '要从里面提取设定的文字',
                'data-nf-input': 'card-ai-source',
                onChange: event => setAiSource(event.target.value),
              }),
              h(
                'div',
                { className: 'nf-airow' },
                h('button', { type: 'button', className: 'nf-btn secondary', 'data-nf-action': 'card-ai-extract', disabled: aiBusy || busy || running || aiSource.trim().length === 0, onClick: () => void runCardAi('card-extract') }, aiBusy ? '墨阁在提取…' : '提取成这张卡'),
                h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'card-ai-find-source', disabled: sourceBusy || aiBusy || busy || running || sourceSearchTerms().length === 0, onClick: () => void findSourceHits() }, sourceBusy ? '在正文里找…' : '从正文找相关段落（名字/别名）'),
                h('span', { className: 'nf-hint', style: { margin: 0 } }, '先用「只补空白项」也不会盖掉你已经写好的内容。'),
              ),
              sourceHits && sourceHits.length > 0
                ? h(
                    'div',
                    { className: 'nf-aisource-list', 'data-nf-action': 'card-ai-source-list' },
                    h('div', { className: 'nf-hint', style: { margin: '0 0 2px' } }, `搜了：${sourceSearchTerms().join(' / ')}。点「用这一段」把它放进上面的素材；可以多选几段，再点「提取成这张卡」。`),
                    sourceHits.map((hit, index) =>
                      h(
                        'div',
                        { key: `${hit.n}:${index}`, className: 'nf-sourcehit' },
                        h('div', { className: 'nf-sourcehit-text' }, h('b', null, `第 ${hit.n} 章${hit.title ? ` · ${hit.title}` : ''}${hit.matched ? ` · 命中「${hit.matched}」` : ''}`), h('div', null, hit.snippet)),
                        h('button', { type: 'button', className: 'nf-mochip', 'data-nf-action': 'card-ai-use-source', onClick: () => addSourceHit(hit) }, '用这一段'),
                      ),
                    ),
                  )
                : null,
            )
          : null,
        aiError ? h('div', { className: 'nf-err', role: 'alert' }, aiError) : null,
        aiProposal
          ? h(
              'div',
              { className: 'nf-aipreview', 'data-nf-action': 'card-ai-preview' },
              h('div', { className: 'nf-aipreview-title' }, aiProposal.mode === 'card-extract' ? '墨从文字里提取的建议（还没保存）' : '墨的补全建议（还没保存，你可以改）'),
              Object.entries(aiProposal.fields).map(([key, value]) =>
                h('div', { key, className: 'nf-aipreview-item' }, h('b', null, schema.fields.find(field => field.key === key)?.label ?? key), h('p', null, Array.isArray(value) ? value.join('、') : String(value))),
              ),
              aiProposal.sections.map(section => h('div', { key: `s:${section.title}`, className: 'nf-aipreview-item' }, h('b', null, section.title), h('p', null, section.text))),
              h(
                'div',
                { className: 'nf-airow' },
                h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'card-ai-fill', onClick: () => applyCardAi(true) }, '只补空白项'),
                h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'card-ai-apply', onClick: () => applyCardAi(false) }, '全部采用'),
                h('button', { type: 'button', className: 'nf-ghost', onClick: () => void discardCardAi() }, '放弃'),
              ),
            )
          : null,
        h(
          'div',
          { className: 'nf-formgrid' },
          schema.fields.filter(visible).map(field =>
            h(
              'div',
              { key: field.key, className: `nf-vfield${['adjacent', 'relations', 'control_history', 'holds'].includes(field.key) ? ' wide' : ''}` },
              h('label', null, field.label),
              control(field),
            ),
          ),
        ),
        sections.map(section =>
          h(
            'div',
            { key: section.title, className: 'nf-vfield' },
            h('label', null, section.title),
            h('textarea', { className: 'nf-textarea', rows: 3, value: section.text, placeholder: '（待补）', onChange: event => changeSection(section.title, event.target.value) }),
          ),
        ),
        deeds && deeds.text && !/^（.*）$/u.test(deeds.text.trim())
          ? h('div', { className: 'nf-vfield' }, h('label', null, '言行史', h('small', null, '每章定稿后自动追加')), h('div', { className: 'nf-readonly nf-pre' }, deeds.text))
          : null,
        card && (card.appearsIn ?? []).length > 0 ? h('div', { className: 'nf-hint' }, `出场：第 ${card.appearsIn.slice(0, 30).join('、')} 章`) : null,
        card && (world.outlineRefs?.[card.id] ?? []).length > 0
          ? h(
              'div',
              { className: 'nf-related', 'data-nf-action': 'card-outline-refs', style: { marginTop: 6 } },
              h('div', { className: 'nf-related-title' }, `章纲引用（${world.outlineRefs[card.id].length} 处）`),
              h(
                'div',
                { className: 'nf-related-row' },
                world.outlineRefs[card.id].map(item =>
                  h('button', { key: item.n, type: 'button', className: 'nf-related-chip', 'data-nf-chapter': item.n, onClick: () => void openChapter(item.n) }, `第 ${item.n} 章`, h('span', { className: 'nf-related-tag' }, item.tag)),
                ),
              ),
            )
          : null,
        h(
          'div',
          { className: 'nf-savebar' },
          h('button', { type: 'button', className: 'nf-btn primary', style: { flex: 'none', minWidth: 132 }, 'data-nf-action': 'card-save', disabled: busy || running || (Boolean(card) && !s.dirty), onClick: () => void saveCard() }, busy ? '保存中…' : card ? '保存' : '建卡'),
          h('span', { className: 'nf-savebar-note' }, s.dirty ? '有未保存的修改' : ''),
          card
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'nf-ghost',
                  style: { marginLeft: 'auto' },
                  'data-nf-action': 'card-delete',
                  disabled: running,
                  onClick: () => ask({ title: `删除「${card.name}」`, message: '这张卡会从设定里拿掉，放进「回收站」——之后随时可以放回来。', ok: '删除', danger: true, onOk: () => void remove('') }),
                },
                '删除这张卡',
              )
            : null,
        ),
        s.error ? h('div', { className: 'nf-err', role: 'alert' }, s.error) : null,
        deleteChoices
          ? h(
              'div',
              { className: 'nf-dialog-mask', onClick: () => setDeleteChoices(null) },
              h(
                'div',
                { className: 'nf-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': '处理设定卡引用', onClick: event => event.stopPropagation() },
                h('h3', null, '还有地方引用这张卡'),
                h('div', { className: 'nf-dialog-text' }, deleteChoices.message),
                h('div', { className: 'nf-hint', style: { margin: '0 0 10px' } }, `章纲：${deleteChoices.usedIn.length > 0 ? `第 ${deleteChoices.usedIn.join('、')} 章` : '无'}；批次卡：${deleteChoices.batchUsedIn.length > 0 ? `第 ${deleteChoices.batchUsedIn.join('、')} 批` : '无'}。`),
                h(
                  'div',
                  { className: 'nf-field' },
                  h('label', null, '或者换成另一张同类卡（可选）'),
                  h(
                    'select',
                    { className: 'nf-select', value: replaceTarget, 'data-nf-input': 'card-delete-replace-target', onChange: event => setReplaceTarget(event.target.value) },
                    h('option', { value: '' }, '不替换成别的卡'),
                    world.cards.filter(item => item.folder === folder && item.id !== card?.id).map(item => h('option', { key: item.id, value: item.id }, `${item.name} · ${item.id}`)),
                  ),
                ),
                h(
                  'div',
                  { className: 'nf-dialog-actions', style: { flexWrap: 'wrap' } },
                  h('button', { type: 'button', className: 'nf-btn primary', 'data-nf-action': 'card-delete-clean', onClick: () => void remove('remove') }, '移除引用并删除'),
                  h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'card-delete-replace', disabled: replaceTarget.length === 0, onClick: () => void remove('replace', replaceTarget) }, '换成所选卡再删除'),
                  h('button', { type: 'button', className: 'nf-btn', 'data-nf-action': 'card-delete-keep', onClick: () => void remove('keep') }, '保留断引用并删除'),
                  h('button', { type: 'button', className: 'nf-ghost', onClick: () => setDeleteChoices(null) }, '取消'),
                ),
              ),
            )
          : null,
      )
    }

    /* ------------------------------------------------------------ 地图 */

    const MAP_LAYERS = [
      ['faction', '势力'],
      ['terrain', '地形'],
      ['roads', '道路'],
      ['people', '人物'],
      ['labels', '地名'],
    ]

    /** 拖动板块时的临时状态（只在指针按下到松开之间有值）。 */
    let mapDrag = null

    function svgPoint(container, event) {
      const svg = container?.querySelector?.('svg')
      if (!svg) return null
      const rect = svg.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return null
      return { x: ((event.clientX - rect.left) / rect.width) * 1200, y: ((event.clientY - rect.top) / rect.height) * 800 }
    }

    function formatTravel(days) {
      if (days >= 1) return `约 ${Math.round(days * 10) / 10} 天`
      const hours = days * 24
      if (hours >= 1) return `约 ${Math.round(hours * 10) / 10} 小时`
      return `约 ${Math.max(1, Math.round(hours * 60))} 分钟`
    }

    function MapTab({ s, map, book, running }) {
      const opts = s.mapOpts
      const world = s.world
      const names = world?.names ?? {}
      const sel = s.mapSel ?? null
      const region = sel ? (map.regions ?? []).find(item => item.id === sel) ?? null : null
      const site = sel && !region ? (map.sites ?? []).find(item => item.id === sel) ?? null : null
      const card = sel && world ? world.cards.find(item => item.id === sel) ?? null : null
      const places = [...(map.regions ?? []), ...(map.sites ?? [])]
      const factionName = id => (id ? ((map.factions ?? []).find(item => item.id === id)?.name ?? names[id] ?? id) : '无主')
      const noRegions = map.empty || (map.regions ?? []).length === 0
      const lastChapter = map.lastChapter ?? 0

      const reload = patch => void loadMap(patch).catch(error => set({ error: messageOf(error) }))
      const pick = event => {
        const target = event.target?.closest?.('[data-region],[data-site]')
        if (!target) return
        set({ mapSel: target.getAttribute('data-site') ?? target.getAttribute('data-region') })
      }
      const onDown = event => {
        if (!s.mapEdit || running) return
        const target = event.target?.closest?.('[data-region]')
        if (!target) return
        mapDrag = { id: target.getAttribute('data-region'), x: event.clientX, y: event.clientY }
      }
      const onUp = async event => {
        const drag = mapDrag
        mapDrag = null
        if (!drag) return
        if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return
        const point = svgPoint(event.currentTarget, event)
        if (!point) return
        const result = await save('/map/move', { book, id: drag.id, x: point.x, y: point.y })
        if (result) reload()
      }
      const setOwner = async faction => {
        if (!region) return
        const result = await save('/card', { book, folder: 'locations', id: region.id, fields: { faction } })
        if (result) await loadBlueprintTab('map')
      }

      return h(
        'div',
        { className: 'nf-mapwrap' },
        h(
          'div',
          { className: 'nf-maptools' },
          h(
            'div',
            { className: 'nf-chips', role: 'group', 'aria-label': '图层' },
            MAP_LAYERS.map(([id, label]) =>
              h(
                'button',
                {
                  key: id,
                  type: 'button',
                  className: `nf-chipbtn${opts.layers[id] ? ' on' : ''}`,
                  'aria-pressed': Boolean(opts.layers[id]),
                  'data-nf-layer': id,
                  onClick: () => reload({ layers: { ...opts.layers, [id]: !opts.layers[id] } }),
                },
                label,
              ),
            ),
          ),
          lastChapter > 0
            ? h(
                'label',
                { className: 'nf-mapslider' },
                h('span', null, opts.chapter ? `第 ${opts.chapter} 章时` : '现在'),
                h('input', {
                  type: 'range',
                  min: 0,
                  max: lastChapter,
                  step: 1,
                  // 0 = 现在；1..N = 回放到第 N 章
                  value: opts.chapter || 0,
                  'aria-label': '按章回放版图',
                  onChange: event => reload({ chapter: Number(event.target.value) || 0 }),
                }),
                h('span', { className: 'nf-hint', style: { margin: 0 } }, '拖动回看版图和人物位置'),
              )
            : null,
          h(
            'div',
            { className: 'nf-mapzoom' },
            h('button', { type: 'button', className: 'nf-btn', 'aria-label': '缩小', disabled: (s.mapZoom ?? 1) <= 1, onClick: () => set({ mapZoom: Math.max(1, (s.mapZoom ?? 1) - 0.5) }) }, '－'),
            h('button', { type: 'button', className: 'nf-btn', 'aria-label': '放大', disabled: (s.mapZoom ?? 1) >= 3, onClick: () => set({ mapZoom: Math.min(3, (s.mapZoom ?? 1) + 0.5) }) }, '＋'),
          ),
        ),
        h(
          'div',
          { className: 'nf-mapcols' },
          h(
            'div',
            { className: `nf-mapview${s.mapEdit ? ' editing' : ''}` },
            h('div', {
              className: 'nf-mapsvg',
              style: { width: `${(s.mapZoom ?? 1) * 100}%` },
              'data-nf-map': '1',
              onClick: pick,
              onPointerDown: onDown,
              onPointerUp: event => void onUp(event),
              // 这里只接受 lib/map.js renderMapSvg() 的输出：它把每一处动态文本
              // （板块名、据点名、势力名、路程标注）都过了 esc()，静态文案里没有变量。
              // 不要改成「拼 HTML」，也不要把其他来源的字符串塞进来。
              dangerouslySetInnerHTML: { __html: map.svg ?? '' },
            }),
          ),
          h(
            'div',
            { className: 'nf-mapside' },
            noRegions
              ? h(
                  'div',
                  { className: 'nf-panel' },
                  h('h4', null, '还没有地图'),
                  h('div', { className: 'nf-hint' }, '地图是从设定里算出来的：类型为「板块」的地点是一块领土，其余地点是板块里的据点。'),
                  h('button', { type: 'button', className: 'nf-btn', onClick: () => void navigate({ name: 'blueprint', book, tab: 'world' }, { replace: true }) }, '去「世界」添加板块'),
                )
              : null,
            region || site
              ? h(
                  'div',
                  { className: 'nf-panel' },
                  h('h4', null, region ? '板块' : '据点'),
                  h('div', { className: 'nf-mapsel-name' }, (region ?? site).name),
                  region
                    ? h(
                        React.Fragment,
                        null,
                        h('div', { className: 'nf-kv' }, h('span', null, '地形'), h('b', null, region.terrain)),
                        h(
                          'div',
                          { className: 'nf-vfield', style: { marginTop: 6 } },
                          h('label', null, opts.chapter ? `第 ${opts.chapter} 章时归属` : '归属'),
                          opts.chapter
                            ? h('div', { className: 'nf-readonly' }, factionName(region.faction))
                            : h(
                                'select',
                                { className: 'nf-select', value: region.faction ?? '', disabled: running, 'aria-label': '归属势力', onChange: event => void setOwner(event.target.value) },
                                h('option', { value: '' }, '无主'),
                                (map.factions ?? []).map(item => h('option', { key: item.id, value: item.id }, item.name)),
                              ),
                        ),
                        (map.roads ?? []).filter(road => road.a === region.id || road.b === region.id).length > 0
                          ? h(
                              'ul',
                              { className: 'nf-bullets', style: { marginTop: 10 } },
                              (map.roads ?? [])
                                .filter(road => road.a === region.id || road.b === region.id)
                                .map((road, index) => {
                                  const other = road.a === region.id ? road.b : road.a
                                  return h('li', { key: index }, `到${names[other] ?? other}：${[road.via, road.travel].filter(Boolean).join('，') || '路程未写'}`)
                                }),
                            )
                          : h('div', { className: 'nf-hint' }, '和别的板块都不相通。'),
                      )
                    : h('div', { className: 'nf-kv' }, h('span', null, '位于'), h('b', null, names[site.parent] ?? site.parent)),
                  card?.sections?.[0]?.text ? h('div', { className: 'nf-mapsel-desc' }, card.sections[0].text) : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'nf-btn',
                      style: { marginTop: 10 },
                      'data-nf-action': 'map-open-card',
                      onClick: () => {
                        set({ cardSel: { group: 'locations', id: sel } })
                        void navigate({ name: 'blueprint', book, tab: 'world' }, { replace: true })
                      },
                    },
                    '打开设定卡',
                  ),
                )
              : noRegions
                ? null
                : h('div', { className: 'nf-hint' }, '点地图上的板块或据点，看它的归属、通路和描述。'),
            !noRegions
              ? h(
                  'div',
                  { className: 'nf-panel' },
                  h('h4', null, '两地多远'),
                  h(
                    'div',
                    { className: 'nf-rows' },
                    h(
                      'select',
                      { className: 'nf-select', value: opts.from ?? '', 'aria-label': '从哪里', onChange: event => reload({ from: event.target.value }) },
                      h('option', { value: '' }, '从…'),
                      places.map(item => h('option', { key: item.id, value: item.id }, item.name)),
                    ),
                    h(
                      'select',
                      { className: 'nf-select', value: opts.to ?? '', 'aria-label': '到哪里', onChange: event => reload({ to: event.target.value }) },
                      h('option', { value: '' }, '到…'),
                      places.map(item => h('option', { key: item.id, value: item.id }, item.name)),
                    ),
                  ),
                  map.route
                    ? map.route.unreachable
                      ? h('div', { className: 'nf-note', style: { marginTop: 10 } }, '这两地在地图上不相通。要么给板块加一条相邻关系，要么在正文里交代他是怎么过去的。')
                      : map.route.legs.length === 0
                        ? h('div', { className: 'nf-hint', style: { marginTop: 10 } }, '在同一块板块里。')
                        : h(
                            'div',
                            { style: { marginTop: 10 } },
                            h('div', { className: 'nf-route-total' }, `${map.route.regions.map(item => item.name).join(' → ')} · ${formatTravel(map.route.days)}`),
                            h('ul', { className: 'nf-bullets' }, map.route.legs.map((leg, index) => h('li', { key: index }, `${leg.from} → ${leg.to}：${[leg.via, leg.travel].filter(Boolean).join('，') || '路程未写'}`))),
                          )
                    : null,
                )
              : null,
            !noRegions
              ? h(
                  'div',
                  { className: 'nf-panel' },
                  h('h4', null, '布局'),
                  h(
                    'label',
                    { className: 'nf-check' },
                    h('input', { type: 'checkbox', checked: Boolean(s.mapEdit), onChange: event => set({ mapEdit: event.target.checked }) }),
                    h('span', null, '调整布局：按住一块板块拖到新位置'),
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 } },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'nf-btn',
                        disabled: running,
                        'data-nf-action': 'map-reseed',
                        onClick: () =>
                          ask({
                            title: '换一种布局',
                            message: '板块的形状和位置会重新排一遍，你手动拖过的位置也会清掉。归属、邻接和路程不变。',
                            ok: '换一种布局',
                            onOk: async () => {
                              const result = await save('/map/reseed', { book })
                              if (result) reload()
                            },
                          }),
                      },
                      '换一种布局',
                    ),
                    (map.regions ?? []).some(item => item.fixed)
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'nf-ghost',
                            disabled: running,
                            onClick: async () => {
                              const result = await save('/map/reseed', { book, reset: true })
                              if (result) reload()
                            },
                          },
                          '撤掉我拖动的位置',
                        )
                      : null,
                    h('button', { type: 'button', className: 'nf-ghost', onClick: () => void save('/reveal', { book, file: 'bible/map/map.svg' }) }, '在文件夹里找到这张图'),
                  ),
                  map.orphanSites > 0 ? h('div', { className: 'nf-hint', style: { marginTop: 10 } }, `有 ${map.orphanSites} 个地点没有指定所在的板块，没画上去。到「世界 · 地点」里给它们选一块。`) : null,
                )
              : null,
            s.error ? h('div', { className: 'nf-err', role: 'alert' }, s.error) : null,
          ),
        ),
      )
    }

    /* ------------------------------------------------------------ 创作方式 */

    const GATE_ROWS = [
      ['idea', '立项方向', '回答几个问题、选一个方向'],
      ['outline', '蓝图', '总纲和章位表写好后给你看'],
      ['world', '世界设定', '人物、势力、地点和地图生成后给你看'],
      ['batch', '每批章纲', '每规划一批章纲给你看'],
      ['finalize', '每章定稿', '每章写完审完，等你点头才定稿'],
      ['facts', '重大设定变更', '人物死亡、领土易主、改换阵营，等你确认才写回设定'],
    ]

    /** 设置页里的「怎么写」：三种方式 + 逐项微调 + 调用上限。 */
    function ModePanel({ s }) {
      const state = s.state
      const [open, setOpen] = React.useState(state.mode === 'custom')
      const [maxCalls, setMaxCalls] = React.useState(String(state.budget?.max ?? 0))
      const approval = state.approval ?? {}
      const apply = async payload => {
        const result = await save('/mode', { book: state.dir, ...payload })
        if (result) {
          set({ notice: result.released > 0 ? `已切换。原先等你确认的 ${result.released} 项已放行。` : '已切换，下一步开始生效。' })
          await refreshState().catch(() => {})
        }
      }
      return h(
        'div',
        { className: 'nf-panel' },
        h('h4', null, '怎么写'),
        h(
          'div',
          { className: 'nf-choices' },
          ['review', 'auto', 'cowrite'].map(mode =>
            h(
              'button',
              {
                key: mode,
                type: 'button',
                className: `nf-choice${state.mode === mode ? ' on' : ''}`,
                'aria-pressed': state.mode === mode,
                'data-nf-mode': mode,
                onClick: () => {
                  if (state.mode !== mode) void apply({ mode })
                },
              },
              h('span', { className: 'nf-choice-title' }, MODE_TEXT[mode][0]),
              h('span', { className: 'nf-choice-detail' }, MODE_TEXT[mode][1]),
            ),
          ),
        ),
        open
          ? h(
              'div',
              { className: 'nf-gates' },
              GATE_ROWS.map(([gate, label, detail]) =>
                h(
                  'label',
                  { key: gate, className: 'nf-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: (approval[gate] ?? 'auto') !== 'auto',
                    'data-nf-gate': gate,
                    onChange: event => void apply({ gates: { [gate]: event.target.checked ? 'review' : 'auto' } }),
                  }),
                  h('span', null, h('b', null, label), h('small', null, detail)),
                ),
              ),
              h(
                'label',
                { className: 'nf-check' },
                h('input', {
                  type: 'checkbox',
                  checked: (approval.draft ?? 'auto') === 'manual',
                  'data-nf-gate': 'draft',
                  onChange: event => void apply({ gates: { draft: event.target.checked ? 'manual' : 'auto' } }),
                }),
                h('span', null, h('b', null, '正文我自己写'), h('small', null, '墨阁不写正文，只排章纲、审校、核对设定')),
              ),
            )
          : h(
              'button',
              {
                type: 'button',
                className: 'nf-sec-link',
                style: { marginTop: 12, display: 'inline-flex', alignItems: 'center', gap: 6 },
                'data-nf-action': 'gates-open',
                onClick: () => setOpen(true),
              },
              state.mode === 'custom' ? '逐项设置…' : '逐项调整：哪些地方要我确认',
              '→',
            ),
        h(
          'div',
          { className: 'nf-field', style: { marginTop: 14 } },
          h('label', null, '模型调用上限'),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, flex: 1 } },
            // 数字框给个明确宽度：撑满整行时看着像一行普通文字
            h('input', { value: maxCalls, inputMode: 'numeric', 'aria-label': '模型调用上限', style: { maxWidth: 120 }, onChange: event => setMaxCalls(event.target.value) }),
            h('span', { className: 'nf-hint' }, '次（全书，自动与手动都算）'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'nf-btn',
              onClick: async () => {
                const result = await save('/book', { book: state.dir, maxCalls: Math.max(0, Math.round(Number(maxCalls) || 0)) })
                if (result) {
                  set({ notice: '调用上限已更新。' })
                  await refreshState().catch(() => {})
                }
              },
            },
            '更新',
          ),
        ),
        h('div', { className: 'nf-hint', style: { margin: '6px 0 0' } }, `这本书已经调用模型 ${state.budget?.used ?? 0} 次。填 0 表示不设上限；到了上限会停下来等你决定。`),
      )
    }


    // 只读调试钩子：设置 window.__NOVEL_FORGE_DEBUG__ = true 后可在控制台/离线测试里
    // 直接渲染组件、注入状态。生产环境不设置这个标志时完全不挂任何东西。
    try {
      if (typeof window !== 'undefined' && window.__NOVEL_FORGE_DEBUG__) {
        window.__novelForgeDebug = {
          store,
          set,
          boot,
          refreshBooks,
          refreshState,
          navigate,
          triggerNext,
          loadChapter,
          loadBlueprintTab,
          loadMap,
          loadIdeation,
          attachJob,
          runWatchTick,
          stopRunWatch,
          runAction,
          loadProjectPanels,
          openChapter,
          stopPolling,
        components: { Panel, ForgeIcon, ForgeFallbackButton, Page, Shelf, ShelfCard, BookMenu, BookTrashDialog, BookView, SettingsView, ChapterView, ChapterEditor, OutlineEditor, Tuning, Findings, ChapterList, BlueprintView, IdeaWizard, PendingBox, CreateForm, MapTab, WorldTab, MindsTab, MindEditor, CardEditor, NextBlock, JobDone, RunDock, RunDrawer, RunSheet, AuthorRules, BookNav, ChaptersView, RunsView, ImpactBox, LiveOutput },
      helpers: { filterCardRefs, filterCardList, cardSelForProposal, readForm, settingsDirtyOf, settingsImpactPreview, settingsMismatchOf, staleJobAfterState, jobBelongsToBook, createButtonText, jobStateSyncDue, objectDraftShouldWrite, proposalPreview, formatTrashTime },
        }
      }
    } catch {
      // 调试钩子失败不影响面板
    }

    /** 左侧栏那一行的 id，同时也是 main 面板的 key：两边必须一致，点行才会切到这一页。 */
    const PANEL_ID = 'novel-forge'

    return {
      inject: ['slots'],
      apply(ctx) {
        const openPanel = () => {
          try {
            const layout = ctx.layout ?? ctx.get?.('layout')
            layout?.selectPanel?.(PANEL_ID)
          } catch {
            // 宿主没有 layout 服务：兜底按钮也就是没反应，不会更糟
          }
        }

        // 正常情况：左栏列表里一行（和灵枢同一套）。
        let primary = null
        let fallback = null
        const dropFallback = () => {
          if (!fallback) return
          try {
            fallback()
          } catch {
            // 已经撤掉了
          }
          fallback = null
        }

        ctx.slots.inject('sidebar.panellist', () => {
          if (!primary) {
            primary = ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: '墨 · 小说工坊' }, ForgeIcon)
            // 有左栏列表就不要兜底按钮，避免出现两个入口
            dropFallback()
          }
          return primary
        })

        // 兜底：没有 sidebar.panellist 的宿主（旧版 DSH / 别的壳）里，至少有一枚按钮能进来。
        // 上面那个 inject 一旦生效，这里注册的东西会被撤掉。
        ctx.slots.inject('sidebar.footer.action', () => {
          if (primary) return () => {}
          fallback = ctx.slots.register(
            { name: 'sidebar.footer.action', id: PANEL_ID, order: 20, label: '墨 · 小说工坊' },
            () => h(ForgeFallbackButton, { onOpen: openPanel }),
          )
          return fallback
        })

        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel))
      },
    }
  },
})
