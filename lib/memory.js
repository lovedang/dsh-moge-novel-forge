/**
 * 墨阁 · 小说工坊 —— 长程记忆。
 *
 * 写到中后段，书会忘掉自己：谁在哪、东西在谁手里、哪块地盘换了主人、前面到底发生过什么。
 * 这一层在每章定稿之后做三件事，让设定跟着剧情走：
 *
 *   事实回写   读定稿章，把明确发生的变化（位置 / 状态 / 物品易手 / 领土易主 / 改换门庭）
 *              写回设定卡，并在 ledger/facts.jsonl 留一条可撤销的变更记录；
 *              人物卡的「言行史」追加一行本章做了什么。
 *   全书前情   每批定稿后往 outline/story-so-far.md 追加一段，只增不改。
 *   完本判定   最后一章定稿后把书标成 done。
 *
 * 回写靠模型提取，所以分轻重：位置、物品这类小变化直接生效；死亡、领土、阵营这类大变化
 * 在审核式下进待确认箱（不阻塞写作），全自动下直接生效。每一条都能单独撤销。
 */
import { appendFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { collectBook, gateMode, readBible, readBookMeta, targetChapters, textHash, writeBookMeta } from './book.js'
import { assembleContext, contextHash, recordContextManifest } from './context-bus.js'
import { dropMaintenance, ensureMaintenance, patchMaintenance, pendingMaintenance, readMaintenance } from './maintenance.js'
import { applyMindObservations, loadMindRoster, markMindCoverage, rebuildMindsFromFinalized, renderMindBrief } from './minds.js'
import { addPending, supersedePending } from './pending.js'
import { FACTS_FILE, IdRegistry, inferRegionFor, parseSections, readFacts, renderSections, upsertCard } from './world.js'
import { chapterDir, formatDate, pad, parseFrontmatter, readTextOr, stringifyFrontmatter, writeTextAtomic } from './util.js'
import { writeCanonSnapshot } from './canon.js'
import { scaleProfile } from './scale.js'

/* ------------------------------------------------------------ 提示词 */

function factsSystem() {
  return `你是这本书的设定管理员。读完刚定稿的一章，记录这一章里**明确发生**的设定变化，用来更新设定卡。

## 纪律

- 只记正文里真的写出来的事。暗示、打算、回忆里的旧事、别人的转述，都不算。拿不准就不写。
- 只用给你的 id。名单里没有的人或物，写进 new，不要编 id。
- 没有变化的类别留空数组。一章里通常只有两三处变化，不要凑数。

## 记什么

- moves：本章结束时，某个人物所在的地点和开头不一样了。to 写地点 id。
- status：人物的状态变了——已故 / 失踪 / 重伤 / 被囚 / 在世（死而复生或获救）。
- items：物品换了持有者。to 写新持有者的人物 id；被遗弃或遗失写空串。
- states：物品**本身**的状态变了——拼合、损坏、撕开、写上新字、拆封、烧掉一部分。
  只记那些「后面还会被提起」的变化，写一句三十字以内的现状（整件东西现在什么样，不是这一章干了什么）。
  例：虎符两半合拢 → 「两半已合，齿口严丝合缝」；信封被拆 → 「封蜡已破，内页缺一」。
- control：一块板块换了归属势力。to 写势力 id；变成无主之地写空串。
- allegiance：人物改换了所属势力。
- new：第一次出场、而且看起来还会再出现的人物 / 地点 / 物品 / 势力。路人和一次性道具不要记。
- log：本章出场的重要人物各一行——他做了什么、态度或处境有什么变化。三十字以内，写事实不写评价。
- minds：只给本章在场或直接受影响、且认知/目标/打算/情绪确实有变化的角色，最多 6 人。
  · 只从该角色自己的视角写：他亲耳听到、亲眼看到、自己推出来的事；不要把叙述者知道的真相、别人的秘密或别人的内心当成他的认知。
  · learned：本章新得知的情报（没有就空数组）。若得知的是某个人物的秘密，在该项写 "about":"那个人物 id"。
  · suspects：开始怀疑但还不能确定的事；misbeliefs：明确形成的错误认知（可以关联 "about"）。
  · stances：对本章某个在场人物的态度（toward 写人物 id，attitude 一句，最多 3 条）；没有变化就空数组。
  · goal：此刻想要的具体事情；plan：接下来打算怎么做；emotion：此刻心绪；note：这一章在他心里留下的变化（20–60 字）。
  · 没有变化的字段留空；没变化的角色不要写进 minds。

## 输出格式

只输出 JSON 对象，不要解释、不要代码围栏：

{
  "moves": [{"who": "char.xxx", "to": "loc.xxx"}],
  "status": [{"who": "char.xxx", "to": "已故", "evidence": "原文片段，不超过 30 字"}],
  "items": [{"item": "item.xxx", "to": "char.xxx", "evidence": ""}],
  "states": [{"item": "item.xxx", "state": "这东西现在的样子", "evidence": "原文片段"}],
  "control": [{"region": "loc.xxx", "to": "fac.xxx", "evidence": ""}],
  "allegiance": [{"who": "char.xxx", "to": "fac.xxx", "evidence": ""}],
  "new": [{"kind": "character|location|item|faction", "name": "", "desc": "一句话说明"}],
  "log": [{"who": "char.xxx", "note": ""}],
  "minds": [{"who": "char.xxx", "learned": [{"text": "本章新得知的事", "about": "char.yyy"}], "suspects": ["……"], "misbeliefs": ["……"], "stances": [{"toward": "char.yyy", "attitude": "……"}], "goal": "……", "plan": "……", "emotion": "……", "note": "……"}]
}`
}

function factsUser({ n, title, text, roster, priorMinds = '' }) {
  return [
    `## 刚定稿的章节`,
    `第 ${n} 章${title ? ` · ${title}` : ''}`,
    '',
    '## 设定名单（当前状态）',
    roster,
    '',
    priorMinds ? `## 上一章结束时的角色私有视界（只用于判断哪些是旧知、旧目标，不要把旧知重复写成本章新变化）\n${priorMinds}\n` : '',
    '## 正文',
    text.slice(0, 14000),
    '',
    '只输出 JSON 对象。',
  ]
    .filter(line => line !== '')
    .join('\n')
}

/* ------------------------------------------------------------ Forge 方法 */

export const memoryMethods = {
  /** 影响“定稿后要不要回写/整理什么”的生效策略指纹；随维护记录保存，开关变化时可重跑。 */
  memoryPolicyFor(meta) {
    const factsEnabled = meta?.tuning?.facts_writeback !== undefined
      ? meta.tuning.facts_writeback !== false
      : this.config?.factsWriteback !== false
    const mindsOn = typeof meta?.tuning?.character_minds === 'boolean'
      ? meta.tuning.character_minds !== false
      : this.config?.characterMinds !== false
    return `facts:${factsEnabled ? 1 : 0};minds:${mindsOn ? 1 : 0}`
  },

  /**
   * 作者批准带 staging 的重大设定变更后，重新排定本章维护：
   * · 视界写入失败：标记 facts=failed/pending 并保存 stagedRetry，下一次 resumeMaintenance 只重试提交（不再调模型重新提取）；
   * · 成功：覆盖水位标 covered；若该章已生成过滚动摘要（批次末章），使摘要失效并在本次重新生成。
   */
  async refreshAfterStagedApproval(dir, n, stagedRel, result = {}) {
    const state = await readMaintenance(dir)
    if (!state.chapters[String(n)]) return {}
    const mainText = await readTextOr(join(dir, 'chapters', chapterDir(n), 'main.md'), null)
    if (mainText === null) return {}
    const meta = await readBookMeta(dir).catch(() => null)
    const marker = await ensureMaintenance(dir, n, textHash(mainText), { policy: this.memoryPolicyFor(meta) })
    const patch = {}
    if (result.mindsError) {
      patch.facts = 'failed'
      patch.status = 'pending'
      patch.stagedRetry = String(stagedRel ?? '')
      patch.lastError = `角色视界：${result.mindsError}`
      try {
        await markMindCoverage(dir, n, 'pending', '重大设定批准后角色视界写入失败，等待维护重试')
      } catch {}
      if (marker.rolling === 'done') patch.rolling = 'pending'
      await patchMaintenance(dir, n, patch)
      return { pending: true, error: patch.lastError }
    }
    patch.facts = 'done'
    patch.stagedRetry = ''
    const wasRollingDone = marker.rolling === 'done'
    if (wasRollingDone) patch.rolling = 'pending'
    await patchMaintenance(dir, n, { ...patch, status: wasRollingDone ? 'pending' : marker.status })
    try {
      await markMindCoverage(dir, n, 'covered')
    } catch {}
    if (!wasRollingDone) return { refreshedRolling: false }
    try {
      const out = await this.afterFinalize(dir, n)
      return { refreshedRolling: true, maintenance: out }
    } catch (error) {
      return { refreshedRolling: false, error: messageOf(error) }
    }
  },

  /**
   * 定稿之后的回写。失败的部分只记提醒、不回滚定稿——稿子已经是作者认可的了。
   *
   * 进度落 `ledger/maintenance.json`：每完成一步就写回，全部完成后标 done；
   * 崩在中间或某一步失败时记录留 pending，下次 autopilot / finalizeAndRecord
   * 会调用 resumeMaintenance() 只补没做完的步骤。
   * @returns {Promise<{facts?:object, factsError?:string, rolling?:number, rollingError?:string, done?:boolean, pendingMaintenance?:boolean}>}
   */
  async afterFinalize(dir, n, { exec, onStep } = {}) {
    const emit = step => {
      try {
        onStep?.(step)
      } catch {
        // 订阅者的异常不能打断回写
      }
    }
    const out = {}
    let marker = null
    let memoryMeta = null
    try {
      const mainText = await readTextOr(join(dir, 'chapters', chapterDir(n), 'main.md'), null)
      if (mainText !== null) {
        memoryMeta = await readBookMeta(dir).catch(() => null)
        marker = await ensureMaintenance(dir, n, textHash(mainText), { policy: this.memoryPolicyFor(memoryMeta) })
      }
    } catch (error) {
      out.maintenanceError = messageOf(error)
    }
    const persist = async patch => {
      if (!marker) return
      try {
        marker = await patchMaintenance(dir, n, patch)
      } catch (error) {
        out.maintenanceError = messageOf(error)
      }
    }
    const errors = []
    let factsState = marker?.facts ?? 'pending'
    let rollingState = marker?.rolling ?? 'pending'
    let volumeState = marker?.volume ?? 'pending'
    memoryMeta = memoryMeta ?? (await readBookMeta(dir).catch(() => null))
    const factsEnabled = memoryMeta
      ? memoryMeta.tuning?.facts_writeback !== undefined
        ? memoryMeta.tuning.facts_writeback !== false
        : this.config.factsWriteback !== false
      : this.config.factsWriteback !== false
    const mindsOn = memoryMeta && typeof memoryMeta.tuning?.character_minds === 'boolean'
      ? memoryMeta.tuning.character_minds !== false
      : this.config.characterMinds !== false
    const memoryNeeded = factsEnabled || mindsOn

    const setCoverage = async (status, reason = '') => {
      try {
        await markMindCoverage(dir, n, status, reason)
      } catch {
        // 覆盖水位只是健康/新鲜度提示，账本写入失败不拖垮定稿后的维护
      }
    }
    if (memoryNeeded) {
      if (factsState !== 'done' && factsState !== 'skipped') {
        try {
          const stagedRetry = String(marker?.stagedRetry ?? '')
          const facts = stagedRetry
            ? await this.commitStagedFacts(dir, stagedRetry, n)
            : await this.writeBackFacts(dir, n, { exec, mindsOnly: !factsEnabled })
          out.facts = facts
          const mindError = facts.mindsError ?? ''
          if (mindError) {
            out.mindsError = mindError
            errors.push(`角色视界：${mindError}`)
            factsState = 'failed'
            if (facts.staged) await setCoverage('pending', '有重大设定变更等待作者确认')
            else await setCoverage('pending', '角色视界写入失败，等待维护重试')
            emit({ step: 'facts', chapter: n, ...facts })
          } else {
            factsState = 'done'
            const stagedWaiting = Boolean(facts.staged) || Number(facts.pending ?? 0) > 0
            if (!mindsOn) await setCoverage('gap', '角色视界总开关关闭')
            else if (stagedWaiting) await setCoverage('pending', '有重大设定变更等待作者确认')
            else await setCoverage('covered')
            const changed = (Number(facts.applied) || 0) + (Number(facts.pending) || 0) + (Number(facts.created) || 0) + (Number(facts.logged) || 0) + (Number(facts.minds) || 0)
            if (changed > 0 || facts.stagedApplied) emit({ step: 'facts', chapter: n, ...facts })
          }
        } catch (error) {
          if (exec?.signal?.aborted) throw error
          out.factsError = messageOf(error)
          errors.push(`${factsEnabled ? '事实回写' : '角色视界整理'}：${out.factsError}`)
          factsState = 'failed'
          await setCoverage('pending', '事实回写失败，等待维护重试')
          emit({ step: 'facts', chapter: n, error: out.factsError })
        }
      }
      if (marker && factsState !== 'pending') {
        await persist({ facts: factsState, ...(factsState === 'done' ? { stagedRetry: '' } : {}) })
      }
    } else {
      if (marker && factsState !== 'done' && factsState !== 'skipped') {
        factsState = 'skipped'
        await persist({ facts: 'skipped' })
      }
      await setCoverage('gap', '定稿回写与角色视界均关闭')
    }

    const book = await collectBook(dir, { includeBibleBody: false, includeBodyFolders: ['foreshadowings'], lightVersions: true })
    try {
      // book 是在本步 facts 回写之后读的；直接复用，避免每章定稿后维护再全量 collect 一遍。
      await writeCanonSnapshot(dir, { book, facts: await readFacts(dir) })
    } catch {
      // 派生正史快照写失败不影响已完成的回写；读路径会重建
    }
    const total = targetChapters(book.meta)
    const finalized = new Set(book.chapters.filter(chapter => chapter.hasMain).map(chapter => chapter.n))
    const batch = book.batches.find(item => item.chapters.some(chapter => chapter.n === n))
    const batchDone = Boolean(batch) && batch.chapters.every(chapter => finalized.has(chapter.n))
    let isLast = n >= total
    for (let chapter = 1; isLast && chapter <= total; chapter += 1) if (!finalized.has(chapter)) isLast = false

    const needsRolling = batchDone || isLast
    const size = Number(book.meta.batch?.size) || 5
    const rollingFrom = batch ? batch.chapters[0].n : Math.max(1, n - size + 1)
    const rollingTo = batch ? batch.chapters[batch.chapters.length - 1].n : n
    // 事实/视界还在等待确认或重试时先不做摘要：否则摘要把旧卡池/旧认知写死进前情，批准后也看不出过期。
    const factsReady = factsState === 'done' || factsState === 'skipped' || !memoryNeeded
    if (needsRolling && rollingState !== 'done' && factsReady) {
      const from = rollingFrom
      const to = rollingTo
      try {
        const rolling = await this.writeRolling(dir, { from, to, exec })
        if (!rolling?.updated) throw new Error(String(rolling?.reason || '滚动摘要没有更新'))
        out.rolling = rolling.covered
        emit({ step: 'rolling', covered: rolling.covered })
        const appended = await this.appendStorySoFar(dir, { from, to })
        if (appended?.updated === false) throw new Error('全书前情没有追加：摘要正文过短或缺少剧情进展')
        rollingState = 'done'
        await persist({ rolling: 'done' })
      } catch (error) {
        if (exec?.signal?.aborted) throw error
        out.rollingError = messageOf(error)
        errors.push(`滚动摘要/前情：${out.rollingError}`)
        rollingState = 'failed'
        emit({ step: 'rolling', error: out.rollingError })
        await persist({ rolling: 'failed' })
      }
    }

    // 0.43：卷级摘要有自己的维护状态，不再被吞成一次性事件。
    // 主滚动摘要已 done 时仍可单独重试失败/未完成的卷摘要；短篇不参与，标记 skipped。
    const profile = scaleProfile(book.meta)
    const longProfile = profile.tier === 'long' || profile.tier === 'epic'
    const coveredVolume = Number(book.rollingVolume?.data?.covered ?? book.rollingVolume?.covered ?? 0) || 0
    const volumeTrigger = longProfile && (rollingTo - coveredVolume >= 50 || isLast || (coveredVolume > 0 && rollingTo <= coveredVolume))
    const volumeNeeded = longProfile && needsRolling && (volumeTrigger || volumeState === 'failed')
    if (!longProfile && marker && volumeState !== 'done' && volumeState !== 'skipped') {
      volumeState = 'skipped'
      await persist({ volume: 'skipped' })
    }
    if (volumeNeeded && rollingState === 'done' && factsReady && volumeState !== 'done') {
      try {
        const volume = await this.writeRollingVolume(dir, { from: Math.max(1, coveredVolume + 1), to: rollingTo, exec })
        if (!volume?.updated && !volume?.skipped) throw new Error(String(volume?.reason || '卷级摘要没有更新'))
        if (volume?.updated) {
          out.rollingVolume = volume.covered
          emit({ step: 'rolling-volume', covered: volume.covered, chars: volume.chars })
        }
        volumeState = 'done'
        await persist({ volume: 'done' })
      } catch (error) {
        if (exec?.signal?.aborted) throw error
        out.rollingVolumeError = messageOf(error)
        errors.push(`卷级摘要：${out.rollingVolumeError}`)
        volumeState = 'failed'
        emit({ step: 'rolling-volume', error: out.rollingVolumeError })
        await persist({ volume: 'failed' })
      }
    }

    if (isLast && book.meta.stage !== 'done') {
      const meta = await readBookMeta(dir)
      meta.stage = 'done'
      await writeBookMeta(dir, meta)
      out.done = true
      emit({ step: 'done', chapters: total })
    }

    const factsOk = !memoryNeeded || factsState === 'done' || factsState === 'skipped'
    const rollingOk = !needsRolling || rollingState === 'done'
    const volumeOk = !volumeNeeded || volumeState === 'done' || volumeState === 'skipped'
    const complete = factsOk && rollingOk && volumeOk
    out.pendingMaintenance = !complete
    if (marker) {
      if (complete) {
        await persist({ facts: factsState, rolling: rollingState, volume: volumeState, status: 'done', lastError: '', completedAt: Date.now() })
      } else {
        await persist({
          facts: factsState,
          rolling: rollingState,
          volume: volumeState,
          status: 'pending',
          attempts: Number(marker.attempts ?? 0) + 1,
          lastError: errors.join('；') || out.maintenanceError || '定稿后维护还没做完',
        })
      }
    }
    return out
  },

  /**
   * 补做上次没完成的定稿后维护（facts / 滚动摘要 / story-so-far / 完本标记）。
   * 主文已经不在了的记录直接清掉（说明那次定稿没有真正落盘）。
   * @returns {Promise<{processed:number, results:Array, remaining:number}>}
   */
  async resumeMaintenance(dir, { exec, onStep, except } = {}) {
    const emit = step => {
      try {
        onStep?.(step)
      } catch {
        // 订阅者异常不影响补做
      }
    }
    const pending = await pendingMaintenance(dir)
    const list = pending.filter(item => item.n !== Number(except))
    const results = []
    for (const item of list) {
      exec?.signal?.throwIfAborted?.()
      const n = item.n
      const mainText = await readTextOr(join(dir, 'chapters', chapterDir(n), 'main.md'), null)
      if (mainText === null) {
        await dropMaintenance(dir, n)
        results.push({ n, ok: true, dropped: true })
        emit({ step: 'maintenance', chapter: n, dropped: true })
        continue
      }
      const hash = textHash(mainText)
      // 章在主文之后被换过（返修重定稿）：以现在的正文重新开始。
      if (item.hash !== hash) await ensureMaintenance(dir, n, hash)
      try {
        const out = await this.afterFinalize(dir, n, { exec, onStep })
        const ok = !out.pendingMaintenance
        const error = out.factsError ?? out.rollingError ?? out.maintenanceError ?? ''
        results.push({ n, ok, ...(error ? { error } : {}) })
        emit({ step: 'maintenance', chapter: n, ok, ...(error ? { error } : {}) })
      } catch (error) {
        if (exec?.signal?.aborted) throw error
        results.push({ n, ok: false, error: messageOf(error) })
        emit({ step: 'maintenance', chapter: n, ok: false, error: messageOf(error) })
      }
    }
    const remaining = (await pendingMaintenance(dir)).length
    return { processed: results.length, results, remaining }
  },

  /** 旧书补建 / 作者手动重建：逐章调用整理模型，把已定稿章长成角色的私有时间线。 */
  async rebuildCharacterMinds(dir, { from = 1, to = null, exec, onStep } = {}) {
    const book = await collectBook(dir, { includeBibleBody: false, lightVersions: true })
    return await rebuildMindsFromFinalized({
      llm: this.llm,
      dir,
      book,
      from,
      to,
      exec,
      onStep,
      target: this.targetFor(book.meta, 'summary'),
    })
  },

  /* ---------------------------------------------------------- 事实回写 */

  /**
   * 同一章重新定稿：旧版本已经生效的 auto facts 不能再留在账本里冒充现行。
   * 在逆序回滚前，先看同一卡同一字段是否有更后章节的 active fact；有则只标 superseded（不覆盖后章结果），
   * 没有且卡片现值仍等于旧 to 时回滚到 from。手填/未带 basisHash 的旧记录不猜，原样保留。
   */
  async retireStaleFacts(dir, n, draftHash) {
    const entries = await readFacts(dir)
    const old = entries.filter(entry =>
      entry && !entry.undone && !entry.superseded && !entry.manual &&
      Number(entry.chapter) === Number(n) && entry.basisHash && String(entry.basisHash) !== String(draftHash))
    if (old.length === 0) return { superseded: 0, rolledBack: 0, conflicts: 0 }
    const laterActive = entries.filter(entry => entry && !entry.undone && !entry.superseded && Number(entry.chapter) > Number(n))
    let rolledBack = 0
    let conflicts = 0
    let controlChanged = false
    for (const entry of [...old].reverse()) {
      const key = `${entry.card}|${entry.field}`
      const hasLater = laterActive.some(later =>
        `${later.card}|${later.field}` === key &&
        (entry.field !== 'aliases' || String(later.to ?? '') === String(entry.to ?? '')))
      let reason = 'rolled-back'
      if (hasLater) {
        conflicts += 1
        reason = 'later-chapter-owns-field'
      } else {
        const bible = await readBible(dir, { includeBody: false })
        const card = bible.find(item => item.id === entry.card)
        if (!card) {
          conflicts += 1
          reason = 'card-missing'
        } else if (entry.field === 'aliases') {
          const list = Array.isArray(card.data.aliases) ? card.data.aliases.map(String) : []
          const alias = String(entry.to ?? '')
          if (list.includes(alias)) {
            await upsertCard(dir, card.folder, { id: card.id, aliases: list.filter(item => item !== alias) }, { overwrite: true })
            rolledBack += 1
          } else {
            conflicts += 1
            reason = 'current-value-changed'
          }
        } else if (currentValue(card, entry.field) === String(entry.to ?? '')) {
          const patch = { [entry.field]: String(entry.from ?? '') }
          if (entry.field === 'faction' && card.folder === 'locations') {
            const history = Array.isArray(card.data.control_history) ? card.data.control_history.map(String) : []
            patch.control_history = history.filter(item => item !== `${entry.chapter}|${entry.to}`)
            controlChanged = true
          }
          await upsertCard(dir, card.folder, { id: card.id, ...patch }, { overwrite: true })
          if (entry.field === 'owner' && card.folder === 'items') {
            await syncHolders(dir, bible, card.id, String(entry.to ?? ''), String(entry.from ?? ''))
          }
          rolledBack += 1
        } else {
          conflicts += 1
          reason = 'current-value-changed'
        }
      }
      entry.superseded = true
      entry.supersededAt = Date.now()
      entry.supersededBy = String(draftHash ?? '')
      entry.supersededReason = reason
    }
    await writeTextAtomic(join(dir, FACTS_FILE), `${entries.map(item => JSON.stringify(item)).join('\n')}\n`)
    if (controlChanged) await this.rebuildMap(dir).catch(() => {})
    return { superseded: old.length, rolledBack, conflicts }
  },

  async writeBackFacts(dir, n, { exec, mindsOnly = false } = {}) {
    const book = await collectBook(dir, { includeBibleBody: true, lightVersions: true })
    const chapter = book.chapters.find(item => item.n === n)
    const text = chapter?.mainText
    if (!text) return { applied: 0, pending: 0, created: 0, logged: 0 }
    const cards = new Map(book.bible.map(card => [card.id, card]))
    const tracked = book.bible.filter(card => ['characters', 'items', 'locations', 'factions'].includes(card.folder))
    if (tracked.length === 0) return { applied: 0, pending: 0, created: 0, logged: 0 }
    const mindsOn = typeof this.mindsEnabled === 'function' ? this.mindsEnabled(book.meta) : this.config.characterMinds !== false

    let priorMinds = ''
    if (mindsOn) {
      try {
        const prior = await loadMindRoster(dir, book, { throughChapter: Math.max(0, n - 1) })
        priorMinds = renderMindBrief(prior.minds.filter(view => view.hasState), { budgetBytes: 2400, role: 'facts' })
      } catch {
        // 旧视界读不到不挡本次事实提取
      }
    }
    const roster = rosterWithState(tracked, cards)
    const bodyText = parseFrontmatter(text).body
    const factsAssembled = assembleContext({
      stage: 'facts',
      profile: 'facts',
      chapter: n,
      book: book.meta?.title ?? '',
      sourceVersions: {
        draft: textHash(text),
        bible: contextHash(JSON.stringify(tracked.map(card => [card.id, card.data?.status, card.data?.location, card.data?.owner]))),
        mindsThrough: Math.max(0, n - 1),
      },
      blocks: [
        { id: 'roster', name: '设定名单（当前状态）', value: roster, source: 'bible+facts', pinned: true },
        { id: 'minds', name: '上一章结束时的角色视界', value: priorMinds, source: 'ledger/character-minds', pinned: true },
        {
          id: 'draft',
          name: '刚定稿的正文',
          value: bodyText,
          source: `chapters/.ch${pad(n)}/main.md`,
          budgetBytes: Buffer.byteLength(bodyText.slice(0, 14000), 'utf8'),
        },
      ],
    })
    try {
      await recordContextManifest(dir, factsAssembled.manifest)
    } catch {
      // 清单写失败不挡事实回写：稿子与设定已经定稿。
    }
    const { value } = await this.llm.completeJson({
      system: factsSystem(),
      user: factsUser({ n, title: chapter.title, text: factsAssembled.byId.draft ?? '', roster, priorMinds: factsAssembled.byId.minds ?? '' }),
      maxTokens: 4000,
      temperature: 0.2,
      signal: exec?.signal,
      exec,
      label: `facts-ch${pad(n)}`,
      target: this.targetFor(book.meta, 'summary'),
    })
    const draftHash = textHash(text)
    if (!mindsOnly) {
      // 同一章的新版本：先淘汰旧版已生效的 auto facts（无后章冲突时回滚卡片），
      // 并作废旧版还没处理的事实待确认。旧版 pending 即使新提取没有 major 也不能留着。
      await this.retireStaleFacts(dir, n, draftHash)
      await supersedePending(dir, {
        gate: 'facts',
        predicate: item => Number(item.chapter) === Number(n),
        note: '本章重新定稿并提取了事实，旧版提取结果已作废',
      })
    }

    // 书级关闭设定回写但保留角色视界：只做心智提取，不写事实/新卡/言行史（独立维护）。
    if (mindsOnly) {
      let mindIdsOnly = []
      let mindErrorOnly = null
      try {
        if (mindsOn) mindIdsOnly = await applyMindObservations(dir, n, value, { cards: book.bible })
      } catch (error) {
        mindErrorOnly = messageOf(error)
      }
      return {
        applied: 0,
        pending: 0,
        created: 0,
        logged: 0,
        minds: mindIdsOnly.length,
        mindIds: mindIdsOnly,
        ...(mindErrorOnly ? { mindsError: mindErrorOnly } : {}),
        mindsOnly: true,
      }
    }

    const changes = collectChanges(value, cards)
    const minor = changes.filter(change => !change.major)
    const major = changes.filter(change => change.major)
    const review = gateMode(book.meta, 'facts') === 'review'
    const applied = await this.applyFactChanges(dir, review ? minor : changes, { chapter: n, source: 'auto' })

    let pending = 0
    if (review && major.length > 0) {
      const nameOf = id => String(cards.get(id)?.data?.name ?? id ?? '')
      // 有重大变更待作者确认：把新卡/言行史/角色视界先放进 staging，不让它们提前影响后续章。
      // 作者 approve 时由 commitStagedFacts 接上；reject/长期不采用则不会污染正史与视界。
      // 每次提取一份独立快照：同一章重新定稿会再提取一次，旧待确认只能引用旧快照。
      const stagedRel = join('ledger', 'staging', `facts-ch${pad(n)}-${draftHash.slice(0, 12)}-${Date.now().toString(36)}.json`)
      await writeTextAtomic(join(dir, stagedRel), `${JSON.stringify({ chapter: n, basisHash: draftHash, stagedAt: Date.now(), value }, null, 2)}\n`)
      await addPending(dir, {
        gate: 'facts',
        key: `ch${pad(n)}`,
        chapter: n,
        title: `第 ${n} 章带来 ${major.length} 处重大设定变更`,
        summary: major.map(change => describeChange(change, nameOf)).join('；'),
        files: [...new Set(major.map(change => cardFile(cards.get(change.card))).filter(Boolean))],
        payload: { changes: major, staged: stagedRel, basisHash: draftHash },
      })
      return { applied: applied.length, pending: major.length, created: 0, logged: 0, minds: 0, staged: true }
    }

    const created = await this.createNewEntities(dir, value, book, n)
    const logged = await this.appendDeedLog(dir, value, cards, n)
    let mindIds = []
    let mindError = null
    try {
      // 新卡建完后再取一次卡池：minds 里可以包含本章刚出场的新角色。
      if (mindsOn) {
        const freshCards = created.length > 0 ? await readBible(dir, { includeBody: false }) : book.bible
        mindIds = await applyMindObservations(dir, n, value, { cards: freshCards })
      }
    } catch (error) {
      // 角色私有账本不拖垮已落盘的客观事实与定稿，但必须把失败带回维护层重试，
      // 不能静默丢掉一章——否则后续写手/审校会拿着过期的角色视界工作。
      mindError = messageOf(error)
    }
    return { applied: applied.length, pending, created: created.length, logged, minds: mindIds.length, mindIds, ...(mindError ? { mindsError: mindError } : {}) }
  },

  /** 作者批准带 staging 的重大设定变更后，补做被暂缓的新卡/言行史/角色视界。 */
  async commitStagedFacts(dir, stagedRel, n) {
    const rel = String(stagedRel ?? '')
    if (!rel) return {}
    const file = join(dir, rel)
    const raw = await readTextOr(file, null)
    if (!raw) return { stagedApplied: false, stagedMissing: true }
    const staged = JSON.parse(raw)
    const value = staged?.value ?? {}
    const chapter = Number(staged?.chapter ?? n)
    const book = await collectBook(dir, { includeBibleBody: true, lightVersions: true })
    const cards = new Map(book.bible.map(card => [card.id, card]))
    const created = await this.createNewEntities(dir, value, book, chapter)
    const logged = await this.appendDeedLog(dir, value, cards, chapter)
    let mindIds = []
    let mindError = null
    try {
      if (typeof this.mindsEnabled === 'function' ? this.mindsEnabled(book.meta) : this.config.characterMinds !== false) {
        const freshCards = created.length > 0 ? await readBible(dir, { includeBody: false }) : book.bible
        mindIds = await applyMindObservations(dir, chapter, value, { cards: freshCards })
      }
    } catch (error) {
      mindError = messageOf(error)
    }
    // 视界整理失败时保留 staging 快照供重试/审计；其余步骤成功才清理。
    if (!mindError) await rm(file, { force: true }).catch(() => {})
    return {
      stagedApplied: true,
      ...(staged?.basisHash ? { basisHash: staged.basisHash } : {}),
      created: created.length,
      logged,
      minds: mindIds.length,
      mindIds,
      ...(mindError ? { mindsError: mindError } : {}),
    }
  },

  /**
   * 把变更写进设定卡，并各记一条日志。已经是目标值的变更直接忽略。
   * @returns {Promise<Array>} 实际生效的变更（带日志 id）
   */
  async applyFactChanges(dir, changes, { chapter, source = 'auto' } = {}) {
    const done = []
    let controlChanged = false
    // 旧章重定稿：retireStaleFacts 已经保护了“后章占据的字段”不回滚；这里必须同样保护
    // 新提取的旧章事实，不能把卡片当前值从后章状态改回旧章状态（否则 canon/后续写手全读到过去）。
    const laterOwned = new Set(
      (await readFacts(dir).catch(() => []))
        .filter(entry => entry && !entry.undone && !entry.superseded
          && Number(entry.chapter) > Number(chapter) && entry.card && entry.field)
        .map(entry => `${entry.card}|${entry.field}`),
    )
    const mainForBasis = await readTextOr(join(dir, 'chapters', chapterDir(Number(chapter)), 'main.md'), null)
    const basisHash = mainForBasis === null ? '' : textHash(mainForBasis)
    for (const change of changes) {
      if (laterOwned.has(`${change.card}|${change.field}`)) continue
      // 每条变更前重读设定卡：上一条可能刚改过同一张卡。
      const bible = await readBible(dir, { includeBody: false })
      const card = bible.find(item => item.id === change.card)
      if (!card) continue
      // 别名：往列表里追加，已经有了就跳过（不是覆盖式字段）
      if (change.append && change.field === 'aliases') {
        const list = Array.isArray(card.data.aliases) ? card.data.aliases.map(String) : []
        const alias = String(change.to ?? '').trim()
        if (alias.length === 0 || list.includes(alias)) continue
        await upsertCard(dir, card.folder, { id: card.id, aliases: [...list, alias] }, { overwrite: true })
        const entry = {
          id: `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
          at: Date.now(),
          chapter: Number(chapter) || 0,
          card: card.id,
          field: 'aliases',
          from: list.join('、'),
          to: alias,
          evidence: String(change.evidence ?? '').slice(0, 80),
          major: false,
          source,
          ...(basisHash ? { basisHash } : {}),
        }
        await mkdir(join(dir, 'ledger'), { recursive: true })
        await appendFile(join(dir, FACTS_FILE), `${JSON.stringify(entry)}\n`, 'utf8')
        done.push(entry)
        continue
      }
      const before = currentValue(card, change.field)
      const to = String(change.to ?? '')
      if (before === to) continue
      const patch = { [change.field]: to }
      if (change.field === 'faction' && card.folder === 'locations') {
        // 领土易主：记进归属变更，开局归属第一次变更时补上（给按章回放用）。
        const history = Array.isArray(card.data.control_history) ? card.data.control_history.map(String) : []
        patch.control_history = [...history.filter(entry => !entry.startsWith(`${chapter}|`)), `${chapter}|${to}`]
        if (card.data.faction_initial === undefined) patch.faction_initial = before
        controlChanged = true
      }
      await upsertCard(dir, card.folder, { id: card.id, ...patch }, { overwrite: true })
      if (change.field === 'owner' && card.folder === 'items') await syncHolders(dir, bible, card.id, before, to)
      const entry = {
        id: `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
        at: Date.now(),
        chapter: Number(chapter) || 0,
        card: card.id,
        field: change.field,
        from: before,
        to,
        evidence: String(change.evidence ?? '').slice(0, 80),
        major: Boolean(change.major),
        source,
        ...(basisHash ? { basisHash } : {}),
      }
      await mkdir(join(dir, 'ledger'), { recursive: true })
      await appendFile(join(dir, FACTS_FILE), `${JSON.stringify(entry)}\n`, 'utf8')
      done.push(entry)
    }
    if (controlChanged) {
      // 版图变了：把静态的 map.svg 也刷新一下（布局不变，只换颜色）。
      await this.rebuildMap(dir).catch(() => {})
    }
    return done
  },

  /** 撤销一条变更：只有卡片现在的值还等于那次改成的值才撤，避免盖掉之后的修改。 */
  async undoFact(dir, id) {
    const entries = await readFacts(dir)
    const entry = entries.find(item => item.id === id)
    if (!entry) throw new Error('找不到这条变更记录。')
    if (entry.undone) throw new Error('这条变更已经撤销过了。')
    if (entry.superseded) throw new Error('这条变更所属章节已经重新定稿，旧版本变更已作废，不能撤销。')
    const bible = await readBible(dir, { includeBody: false })
    const card = bible.find(item => item.id === entry.card)
    if (!card) throw new Error('这条变更对应的设定卡已经不在了。')
    if (entry.field === 'aliases') {
      const list = Array.isArray(card.data.aliases) ? card.data.aliases.map(String) : []
      const alias = String(entry.to ?? '')
      if (!list.includes(alias)) throw new Error('这个别名已经不在这张卡上了。')
      await upsertCard(dir, card.folder, { id: card.id, aliases: list.filter(item => item !== alias) }, { overwrite: true })
      entry.undone = true
      entry.undoneAt = Date.now()
      await writeTextAtomic(join(dir, FACTS_FILE), `${entries.map(item => JSON.stringify(item)).join('\n')}\n`)
      return entry
    }
    const current = currentValue(card, entry.field)
    if (current !== String(entry.to ?? '')) {
      throw new Error('这张卡在那之后又变过，不能直接撤销；请到卡片上手动改回。')
    }
    const patch = { [entry.field]: String(entry.from ?? '') }
    if (entry.field === 'faction' && card.folder === 'locations') {
      const history = Array.isArray(card.data.control_history) ? card.data.control_history.map(String) : []
      patch.control_history = history.filter(item => item !== `${entry.chapter}|${entry.to}`)
    }
    await upsertCard(dir, card.folder, { id: card.id, ...patch }, { overwrite: true })
    if (entry.field === 'owner' && card.folder === 'items') await syncHolders(dir, bible, card.id, String(entry.to ?? ''), String(entry.from ?? ''))
    entry.undone = true
    entry.undoneAt = Date.now()
    await writeTextAtomic(join(dir, FACTS_FILE), `${entries.map(item => JSON.stringify(item)).join('\n')}\n`)
    if (entry.field === 'faction' && card.folder === 'locations') await this.rebuildMap(dir).catch(() => {})
    return entry
  },

  /** 第一次出场、还会再出现的人和物：建一张待补的卡（review: pending），作者可以补全或删掉。 */
  async createNewEntities(dir, value, book, n) {
    const raw = Array.isArray(value?.new) ? value.new : []
    const folders = { character: 'characters', location: 'locations', item: 'items', faction: 'factions' }
    const prefixes = { characters: 'char.', locations: 'loc.', items: 'item.', factions: 'fac.' }
    const names = new Set()
    for (const card of book.bible) {
      names.add(String(card.data.name ?? ''))
      for (const alias of Array.isArray(card.data.aliases) ? card.data.aliases : []) names.add(String(alias))
    }
    const registry = new IdRegistry(book.bible.map(card => card.id))
    const cardMap = new Map(book.bible.map(card => [card.id, card]))
    const chapter = (book.chapters ?? []).find(item => item.n === n)
    const created = []
    for (const item of raw.slice(0, 6)) {
      if (!item || typeof item !== 'object') continue
      const folder = folders[String(item.kind ?? '')]
      const name = String(item.name ?? '').replace(/\s+/gu, ' ').trim().slice(0, 40)
      if (!folder || name.length < 2 || names.has(name)) continue
      names.add(name)
      const id = registry.claim(prefixes[folder], '', name)
      const desc = String(item.desc ?? '').trim().slice(0, 300)
      const card = { id, name, review: 'pending' }
      if (folder === 'characters') Object.assign(card, { importance: 'supporting', status: '在世', 言行史: `- 第${n}章：首次出场。${desc}` })
      else if (folder === 'locations') {
        Object.assign(card, { type: 'site', 描述: desc || '（待补）' })
        // 这一章发生在哪块板块，它就挂在哪块：没有板块的地点画不到地图上
        const region = inferRegionFor(chapter?.outline?.uses ?? [], cardMap)
        if (region) card.parent = region
      }
      else if (folder === 'items') Object.assign(card, { type: '器物', 来历: desc || '（待补）' })
      else Object.assign(card, { type: '组织', 目标: desc || '（待补）' })
      await upsertCard(dir, folder, card)
      cardMap.set(id, { id, folder, data: { ...card } })
      created.push(id)
    }
    return created
  },

  /** 人物卡「言行史」追加一行：同一章重复回写时替换旧的那一行，不越写越长。 */
  async appendDeedLog(dir, value, cards, n) {
    const raw = Array.isArray(value?.log) ? value.log : []
    const notesByWho = new Map()
    for (const item of raw.slice(0, 12)) {
      const card = cards.get(String(item?.who ?? ''))
      const note = String(item?.note ?? '').replace(/\s+/gu, ' ').trim().slice(0, 80)
      if (!card || card.folder !== 'characters' || note.length === 0) continue
      const list = notesByWho.get(card.id) ?? []
      if (!list.includes(note)) list.push(note)
      notesByWho.set(card.id, list)
    }
    let count = 0
    const marker = `- 第${n}章：`
    // 不只处理本次有 log 的人：旧版重定稿后模型若不再给某人写 log，
    // 他在该章留下的旧言行史行也必须清掉，否则会和回滚后的卡片/正文互相矛盾。
    for (const card of cards.values()) {
      if (card.folder !== 'characters') continue
      const notes = notesByWho.get(card.id) ?? []
      const text = await readTextOr(card.path, null)
      if (text === null) continue
      const { data, body } = parseFrontmatter(text)
      const parsed = parseSections(body)
      let section = parsed.sections.find(entry => entry.title === '言行史')
      const existing = section?.text ?? ''
      const existingLines = existing
        .split('\n')
        .map(entry => entry.trimEnd())
      const hadMarker = existingLines.some(entry => entry.startsWith(marker))
      if (!hadMarker && notes.length === 0) continue
      const lines = existingLines.filter(entry => entry.length > 0 && !entry.startsWith(marker) && !/^（.*回写.*）$/u.test(entry.trim()))
      for (const note of notes) lines.push(`${marker}${note}`)
      if (!section) {
        section = { title: '言行史', text: '' }
        parsed.sections.push(section)
      }
      // 只留最近 40 行：更早的已经进了全书前情，卡片不必背一本流水账。
      section.text = lines.slice(-40).join('\n')
      await writeTextAtomic(card.path, stringifyFrontmatter(data, renderSections(parsed)))
      count += 1
    }
    return count
  },

  /* ---------------------------------------------------------- 全书前情 */

  /**
   * 旧书补课：早先的书（前情功能上线之前写的）只有 rolling.md，没有 story-so-far.md。
   * 规划下一批时会调用它：把 rolling.md 里已有的「剧情进展」一次性搬进来，之后的批再照常追加。
   * 幂等：已经有 story-so-far 就直接返回。
   */
  async backfillStorySoFar(dir) {
    const path = join(dir, 'outline', 'story-so-far.md')
    const existing = await readTextOr(path, null)
    if (existing !== null && existing.trim().length > 0) return { backfilled: false }
    const rollingText = await readTextOr(join(dir, 'outline', 'rolling.md'), null)
    if (rollingText === null) return { backfilled: false }
    const parsed = parseFrontmatter(rollingText)
    // 补录保留原本的「一章一行」：digestOf 会把换行压平，读起来像一大段
    const section = /##\s*剧情进展[^\n]*\n([\s\S]*?)(?=\n##\s|$)/u.exec(String(parsed.body ?? ''))
    const digest = String(section?.[1] ?? parsed.body ?? '').trim().slice(0, 2000)
    if (digest.length < 20) return { backfilled: false }
    const covered = Number(parsed.data?.covered ?? 0) || 0
    const from = Math.max(1, covered > 0 ? covered - 4 : 1)
    const header = ['---', `batch: backfill`, 'status: done', `updated: "${new Date().toISOString().slice(0, 10)}"`, '---', ''].join('\n')
    const body = `## ch${String(from).padStart(3, '0')}–ch${String(covered).padStart(3, '0')}（补录）\n${digest}`
    await writeTextAtomic(path, `${header}${body}\n`)
    return { backfilled: true, covered }
  },

  /**
   * 把刚写好的近批摘要压成一段，追加到 outline/story-so-far.md。
   * 不调用模型：取摘要里「剧情进展」那一节的开头，足够给后面的规划与写作当路标。
   */
  async appendStorySoFar(dir, { from, to }) {
    const rollingText = await readTextOr(join(dir, 'outline', 'rolling.md'), null)
    if (rollingText === null) return { updated: false }
    const digest = digestOf(parseFrontmatter(rollingText).body)
    if (digest.length < 20) return { updated: false }
    const path = join(dir, 'outline', 'story-so-far.md')
    const existing = (await readTextOr(path, null)) ?? ''
    const body = existing.length > 0 ? parseFrontmatter(existing).body : ''
    const entries = []
    for (const block of body.split(/\n(?=##\s)/u)) {
      const match = /^##\s*ch0*(\d+)\D+0*(\d+)[^\n]*\n([\s\S]*)$/u.exec(block.trim())
      if (match) entries.push({ from: Number(match[1]), to: Number(match[2]), text: match[3].trim() })
    }
    const kept = entries.filter(entry => !(entry.from === from && entry.to === to))
    kept.push({ from, to, text: digest })
    kept.sort((a, b) => a.from - b.from)
    // 太早的段落压短：最近 12 段留全文，更早的每段只留第一句。
    const cut = Math.max(0, kept.length - 12)
    const lines = ['# 全书前情', '', '> 每定稿一批追加一段，只增不改。规划章纲和写正文时都会读到它。', '']
    kept.forEach((entry, index) => {
      const text = index < cut ? firstSentence(entry.text, 90) : entry.text
      lines.push(`## ch${pad(entry.from)}–ch${pad(entry.to)}`, '', text, '')
    })
    await writeTextAtomic(path, stringifyFrontmatter({ covered: kept[kept.length - 1].to, updated: formatDate() }, lines.join('\n')))
    return { updated: true, entries: kept.length }
  },
}

/* ------------------------------------------------------------- helpers */

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function cardFile(card) {
  if (!card) return ''
  return `bible/${card.folder}/${card.file}`
}

function currentValue(card, field) {
  const value = card.data[field]
  return value === undefined || value === null ? '' : String(value)
}

function rosterWithState(tracked, cards) {
  const nameOf = id => (id ? String(cards.get(id)?.data?.name ?? id) : '')
  const lines = []
  const shown = tracked.slice(0, 240)
  for (const card of shown) {
    const data = card.data
    if (card.folder === 'characters') {
      const state = [data.status ? `状态：${data.status}` : '', data.location ? `所在：${data.location}（${nameOf(data.location)}）` : '', data.faction ? `势力：${data.faction}（${nameOf(data.faction)}）` : '']
        .filter(Boolean)
        .join('；')
      lines.push(`- ${card.id} 人物「${data.name}」${Array.isArray(data.aliases) && data.aliases.length > 0 ? `（又名 ${data.aliases.join('、')}）` : ''}${state ? ` —— ${state}` : ''}`)
    } else if (card.folder === 'items') {
      const state = [data.owner ? `持有者：${data.owner}（${nameOf(data.owner)}）` : '无人持有', data.state ? `现状：${data.state}` : ''].filter(Boolean).join('；')
      lines.push(`- ${card.id} 物品「${data.name}」${Array.isArray(data.aliases) && data.aliases.length > 0 ? `（又名 ${data.aliases.join('、')}）` : ''} —— ${state}`)
    } else if (card.folder === 'locations') {
      const kind = String(data.type) === 'region' ? '板块' : '地点'
      lines.push(`- ${card.id} ${kind}「${data.name}」${Array.isArray(data.aliases) && data.aliases.length > 0 ? `（又名 ${data.aliases.join('、')}）` : ''}${String(data.type) === 'region' ? ` —— 归属：${data.faction ? `${data.faction}（${nameOf(data.faction)}）` : '无主'}` : ''}`)
    } else if (card.folder === 'factions') {
      lines.push(`- ${card.id} 势力「${data.name}」`)
    }
  }
  if (tracked.length > shown.length) {
    lines.push(`- （另有 ${tracked.length - shown.length} 张设定卡未列入本名单；不要编造未出现的 id 或细节，能沿用的只写名单里已有的 id。）`)
  }
  return lines.join('\n')
}

/** 把模型的输出整理成统一的变更清单；指向不存在的卡、或目标不合法的一律丢掉。 */
export function collectChanges(value, cards) {
  const list = key => (Array.isArray(value?.[key]) ? value[key].filter(item => item && typeof item === 'object') : [])
  const has = (id, folder) => typeof id === 'string' && cards.get(id)?.folder === folder
  const evidence = item => String(item.evidence ?? '').replace(/\s+/gu, ' ').trim().slice(0, 80)
  const out = []
  const seen = new Set()
  const push = change => {
    // 追加型变更（别名）没有「唯一目标值」，去重键要带上 to，否则一章加第二个叫法就被吃了
    const key = change.append ? `${change.card}|${change.field}|${change.to}` : `${change.card}|${change.field}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(change)
  }
  // 别名：只追加、不覆盖（同一张卡可能有多个叫法）
  for (const item of Array.isArray(value?.aliases) ? value.aliases : []) {
    const card = String(item?.card ?? '')
    const alias = String(item?.alias ?? '').trim().slice(0, 40)
    if (!cards.has(card) || alias.length === 0) continue
    push({ card, field: 'aliases', to: alias, append: true, evidence: evidence(item), major: false })
  }
  for (const item of list('moves')) {
    if (has(item.who, 'characters') && has(item.to, 'locations')) push({ card: item.who, field: 'location', to: item.to, evidence: evidence(item), major: false })
  }
  for (const item of list('items')) {
    const to = String(item.to ?? '')
    if (has(item.item, 'items') && (to === '' || has(to, 'characters'))) push({ card: item.item, field: 'owner', to, evidence: evidence(item), major: false })
  }
  // 物品状态：拼合、破损、拆封——物证小说里最容易前后打架的一类
  for (const item of list('states')) {
    const state = String(item.state ?? '').replace(/\s+/gu, ' ').trim().slice(0, 40)
    if (has(item.item, 'items') && state.length > 0) push({ card: item.item, field: 'state', to: state, evidence: evidence(item), major: false })
  }
  for (const item of list('status')) {
    const to = String(item.to ?? '').replace(/\s+/gu, '').slice(0, 12)
    if (has(item.who, 'characters') && to.length > 0) push({ card: item.who, field: 'status', to, evidence: evidence(item), major: true })
  }
  for (const item of list('control')) {
    const to = String(item.to ?? '')
    const region = cards.get(String(item.region ?? ''))
    if (region?.folder === 'locations' && String(region.data.type) === 'region' && (to === '' || has(to, 'factions'))) {
      push({ card: region.id, field: 'faction', to, evidence: evidence(item), major: true })
    }
  }
  for (const item of list('allegiance')) {
    const to = String(item.to ?? '')
    if (has(item.who, 'characters') && (to === '' || has(to, 'factions'))) push({ card: item.who, field: 'faction', to, evidence: evidence(item), major: true })
  }
  return out
}

const FIELD_WORDS = { location: '到了', status: '状态变为', owner: '落到', faction: '归属变为' }

export function describeChange(change, nameOf) {
  const subject = nameOf(change.card)
  const target = change.field === 'status' ? change.to : change.to ? nameOf(change.to) : change.field === 'owner' ? '无人手中' : '无主'
  if (change.field === 'owner') return `「${subject}」${change.to ? `落到${target}手里` : '无人持有'}`
  return `「${subject}」${FIELD_WORDS[change.field] ?? '变为'}${target}`
}

/** 物品易手后，同步新旧持有者人物卡上的「持有物品」。 */
async function syncHolders(dir, bible, itemId, fromOwner, toOwner) {
  for (const [owner, add] of [
    [fromOwner, false],
    [toOwner, true],
  ]) {
    if (!owner) continue
    const card = bible.find(item => item.id === owner && item.folder === 'characters')
    if (!card) continue
    const holds = new Set(Array.isArray(card.data.holds) ? card.data.holds.map(String) : [])
    if (add) holds.add(itemId)
    else holds.delete(itemId)
    await upsertCard(dir, 'characters', { id: card.id, holds: [...holds] }, { overwrite: true })
  }
}

/**
 * 把近批摘要压成一段存档：摘要按约定以「剧情进展」开头，所以取开头的两三句就是这一批发生了什么。
 * 后面的「给下一批写手的提醒」是一次性的，不进存档。
 */
function digestOf(body) {
  let text = String(body ?? '').replace(/\r\n/gu, '\n')
  const reminder = text.search(/(?:^|\n)\s*(?:#{1,4}\s*|\*\*)?\s*(?:\d+[.、]\s*)?(?:\*\*)?\s*给下一批/u)
  if (reminder > 40) text = text.slice(0, reminder)
  const flat = text
    .replace(/^#{1,6}\s+/gmu, '')
    .replace(/\*\*/gu, '')
    .replace(/^\s*[-*+]\s+/gmu, '')
    .replace(/^\s*\d+[.、]\s*/gmu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (flat.length <= 280) return flat
  const cut = flat.slice(0, 280)
  const stop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('；'), cut.lastIndexOf('！'), cut.lastIndexOf('？'))
  return stop > 120 ? cut.slice(0, stop + 1) : `${cut}…`
}

function firstSentence(text, max) {
  const value = String(text ?? '').replace(/\s+/gu, ' ').trim()
  const stop = value.search(/[。！？]/u)
  const sentence = stop >= 0 ? value.slice(0, stop + 1) : value
  return sentence.length > max ? `${sentence.slice(0, max)}…` : sentence
}
