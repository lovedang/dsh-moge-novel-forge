/**
 * 墨阁 · 小说工坊 —— 斜杠命令。
 *
 * 命令只做「快、确定性、不花 token」的事：查状态、体检、导出、调参、列书。
 * 需要模型的写作动作走对话（模型调用 novel_* 工具），这样进度可见、可中断。
 */

import { withBookLock } from './lock.js'
import { applyPolicyToTuning, buildLengthPolicy, editablePolicyOf, normalizeStoredPreset, resolveLengthPolicy } from './length-policy.js'
import { normalizeScaleValue } from './scale-policy.js'

export function registerCommands(ctx, forge, config, log = () => {}) {
  const disposers = []
  const register = definition => disposers.push(ctx.commands.register(definition))

  register({
    name: 'novel',
    description: '查看当前书：走到哪个阶段、有没有等你确认的事、体检摘要、下一步',
    input: { hint: '[书名或目录]' },
    async handler({ rawInput, agent, signal }) {
      try {
        const dir = await forge.resolveBookDir(rawInput.trim(), { agent, signal, exec: { agent, signal } })
        const book = await forge.state(dir)
        const { summarizeBook } = await import('./book.js')
        const health = await forge.health(dir)
        const { stageOf } = await import('./stage.js')
        const stage = await stageOf(dir, book)
        const lines = [
          summarizeBook(book),
          '',
          `阶段：${stage.label}（${stage.finalized}/${stage.totalChapters} 章已定稿）`,
          `下一步：${stage.next.label}${stage.next.hint ? `（${stage.next.hint}）` : ''}`,
        ]
        if (stage.pendingItems.length > 0) {
          lines.push('', `等你确认（${stage.pendingItems.length}）：`)
          for (const item of stage.pendingItems.slice(0, 6)) lines.push(`- ${item.title}`)
          lines.push('在侧栏「墨」里处理，或直接告诉模型你的决定。')
        }
        const { healthSummaryLine } = await import('./gates.js')
        lines.push('', healthSummaryLine(health))
        const tags = { block: '必须修', warn: '建议修', info: '参考' }
        for (const finding of health.findings.slice(0, 5)) lines.push(`- [${tags[finding.severity] ?? finding.severity}] ${finding.scope} ${finding.message}`)
        return { kind: 'success', text: lines.join('\n') }
      } catch (error) {
        return { kind: 'error', text: messageOf(error) }
      }
    },
  })

  register({
    name: 'novel-health',
    description: '全书体检（不调用模型）：章号、账本、疲软、文风、设定连续性',
    input: { hint: '[书名或目录]' },
    async handler({ rawInput, agent, signal }) {
      try {
        const dir = await forge.resolveBookDir(rawInput.trim(), { agent, signal, exec: { agent, signal } })
        const health = await forge.health(dir)
        const { formatFindings } = await import('./gates.js')
        const lines = [
          `${health.ok ? '✅ 体检通过' : `⛔ ${health.blocking} 条必须修`} · 章节 ${health.stats.chapters} · 定稿 ${health.stats.finalized} · 卡 ${health.stats.cards}`,
          '',
          formatFindings(health.findings, { limit: 20 }),
        ]
        return { kind: 'success', text: lines.join('\n') }
      } catch (error) {
        return { kind: 'error', text: messageOf(error) }
      }
    },
  })

  register({
    name: 'novel-export',
    description: '导出成书（md / txt / epub）',
    input: { hint: '[md|txt|epub] [书名]' },
    async handler({ rawInput, agent, signal }) {
      try {
        const parts = rawInput.trim().split(/\s+/u).filter(Boolean)
        const format = ['md', 'txt', 'epub'].includes(parts[0]) ? parts[0] : 'md'
        const bookArg = (['md', 'txt', 'epub'].includes(parts[0]) ? parts.slice(1) : parts).join(' ')
        const exec = { agent, signal }
        const dir = await forge.resolveBookDir(bookArg, exec)
        const book = await forge.state(dir)
        const { exportBook } = await import('./export.js')
        const result = await exportBook(book, { format })
        return { kind: 'success', text: `已导出 ${result.chapters} 章 / 约 ${result.words} 字 → ${result.path}` }
      } catch (error) {
        return { kind: 'error', text: messageOf(error) }
      }
    },
  })

  register({
    name: 'novel-books',
    description: '列出能看到的书（工作区 novels/、额外目录与最近打开）',
    async handler({ agent, signal }) {
      try {
        const books = await forge.listBooks({ agent, signal })
        if (books.length === 0) return { kind: 'success', text: '还没有书。点侧栏的「墨」新建，或者直接对模型说一句你想写的故事。' }
        return {
          kind: 'success',
          text: books.map(book => `《${book.title}》 ${book.genre} · ${book.dir}`).join('\n'),
        }
      } catch (error) {
        return { kind: 'error', text: messageOf(error) }
      }
    },
  })

  register({
    name: 'novel-tune',
    description: '微调参数：key=value 形式，例如 style=冷峻克制 chapterWords=2800 targetChapters=60 temperature=0.9 minWordsRatio=0.7（0 关闭下限门）aimMaxRatio=1.15 maxWordsRatio=1.35（0 关闭硬门）lengthPreset=standard',
    input: { hint: 'key=value [...]' },
    async handler({ rawInput, agent, signal }) {
      try {
        const pairs = rawInput
          .trim()
          .split(/\s+/u)
          .map(item => item.split('='))
          .filter(pair => pair.length === 2)
        if (pairs.length === 0) {
          return { kind: 'error', text: '用法：/novel-tune style=冷峻克制 chapterWords=2800 temperature=0.9 minWordsRatio=0.7' }
        }
        const exec = { agent, signal }
        const dir = await forge.resolveBookDir('', exec)
        return await withBookLock(dir, 'tuneCommand', async () => {
          const { readBookMeta, writeBookMeta, targetChapters } = await import('./book.js')
          const meta = await readBookMeta(dir)
          const tuning = { ...(meta.tuning ?? {}) }
          const applied = []
          const hasNewPolicyKey = pairs.some(([key]) => ['lengthPreset', 'aimMaxRatio', 'maxWordsRatio'].includes(key))
          const policyInput = {}
          let wordsChanged = false
          let wantedChapters = 0
          const positive = (key, value) => {
            const n = Number(value)
            if (!Number.isFinite(n) || n <= 0) throw new Error(`${key} 要是正数（现在给的是「${value}」）。`)
            return n
          }
          for (const [key, value] of pairs) {
            switch (key) {
              case 'style':
                meta.style = value
                applied.push(`style=${value}`)
                break
              case 'genre':
                meta.genre = value
                applied.push(`genre=${value}`)
                break
              case 'targetWords': {
                const checked = normalizeScaleValue('targetWords', value)
                if (checked.error) throw new Error(`targetWords：${checked.error}`)
                const n = checked.value
                if (n !== Number(meta.target_words)) wordsChanged = true
                meta.target_words = n
                applied.push(`targetWords=${meta.target_words}`)
                break
              }
              case 'chapterWords': {
                const checked = normalizeScaleValue('chapterWords', value)
                if (checked.error) throw new Error(`chapterWords：${checked.error}`)
                const n = checked.value
                if (n !== Number(meta.chapter_words)) wordsChanged = true
                meta.chapter_words = n
                applied.push(`chapterWords=${meta.chapter_words}`)
                break
              }
              case 'targetChapters': {
                const checked = normalizeScaleValue('targetChapters', value)
                if (checked.error) throw new Error(`targetChapters：${checked.error}`)
                wantedChapters = checked.value
                applied.push(`targetChapters=${wantedChapters}`)
                break
              }
              case 'batchSize': {
                const n = Math.round(positive('batchSize', value))
                if (n > 50) throw new Error('batchSize 要在 1–50 之间。')
                meta.batch = { ...meta.batch, size: n }
                applied.push(`batchSize=${meta.batch.size}`)
                break
              }
              case 'temperature': {
                const n = Number(value)
                if (!Number.isFinite(n) || n < 0 || n > 1.5) throw new Error('写手温度要在 0–1.5 之间。')
                tuning.temperature = Math.round(n * 100) / 100
                applied.push(`temperature=${tuning.temperature}`)
                break
              }
              case 'adverbBudget': {
                const n = Math.round(Number(value))
                if (!Number.isFinite(n) || n < 1 || n > 50) throw new Error('万能副词预算要在 1–50 之间。')
                tuning.adverbBudget = n
                applied.push(`adverbBudget=${tuning.adverbBudget}`)
                break
              }
              case 'minWordsRatio': {
                const n = Number(value)
                if (!Number.isFinite(n) || n < 0 || n >= 1) throw new Error('minWordsRatio 要填 0–0.99 之间的小数比例（例如 0.85 = 85%）；0 = 关闭。')
                if (hasNewPolicyKey) {
                  policyInput.minWordsRatio = n
                  applied.push(n > 0 ? `minWordsRatio=${Math.round(n * 100) / 100}` : 'minWordsRatio=off')
                  break
                }
                if (n === 0) {
                  delete tuning.min_words_ratio
                  applied.push('minWordsRatio=off')
                } else {
                  tuning.min_words_ratio = Math.round(n * 100) / 100
                  applied.push(`minWordsRatio=${tuning.min_words_ratio}`)
                }
                break
              }
              case 'aimMaxRatio': {
                const n = Number(value)
                if (!Number.isFinite(n)) throw new Error('aimMaxRatio 要填 1.00–1.50 之间的小数比例。')
                policyInput.aimMaxRatio = n
                applied.push(`aimMaxRatio=${n}`)
                break
              }
              case 'maxWordsRatio': {
                const n = Number(value)
                if (!Number.isFinite(n) || n < 0) throw new Error('maxWordsRatio 要填 0（关闭）或大于理想上限的比例。')
                policyInput.maxWordsRatio = n
                applied.push(`maxWordsRatio=${n === 0 ? 'off' : n}`)
                break
              }
              case 'lengthPreset': {
                policyInput.lengthPreset = value
                applied.push(`lengthPreset=${value}`)
                break
              }
              default:
                throw new Error(`不认识的参数：${key}。可用 style / genre / targetWords / chapterWords / targetChapters / batchSize / temperature / adverbBudget / minWordsRatio / aimMaxRatio / maxWordsRatio / lengthPreset。`)
            }
          }
          if (hasNewPolicyKey) {
            const built = buildLengthPolicy(policyInput, editablePolicyOf(resolveLengthPolicy(meta)))
            if (built.error) throw new Error(built.error)
            applyPolicyToTuning(tuning, built)
          }
          normalizeStoredPreset(tuning)
          meta.tuning = tuning
          // 显式给的 targetChapters 优先；只有字数真的变了才重算（用命令重复保存相同字数不再改掉作者钉好的章数）。
          if (wantedChapters > 0) meta.target_chapters = wantedChapters
          else if (wordsChanged) {
            delete meta.target_chapters
            meta.target_chapters = targetChapters(meta)
          }
          await writeBookMeta(dir, meta)
          return { kind: 'success', text: `已更新《${meta.title}》：${applied.join(' · ')}` }
        })
      } catch (error) {
        return { kind: 'error', text: messageOf(error) }
      }
    },
  })

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 忽略单个命令卸载失败
      }
    }
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
