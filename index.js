/**
 * dsh-moge-novel-forge —— 墨阁 · 小说工坊
 *
 * 把「墨阁」的长篇小说创作方法论搬进 DeepSeek Harness：
 *   · 一本书 = 一个工作区（与墨阁磁盘格式完全兼容，旧书可直接打开）
 *   · 确定性质量门（行文扫描 / 章号连续性 / 资源账本 / 跨章疲软 / 文风漂移）
 *   · 全自动连载（规划 → 写 → 审 → 定稿 → 滚动摘要）
 *   · 作者随时微调（参数、章纲、设定卡、单章重写）
 *
 * 入口只做装配：工具、技能、命令、系统提示。
 */
import { createLlm } from './lib/llm.js'
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Forge } from './lib/pipeline.js'
import { registerTools } from './lib/tools.js'
import { registerSkills } from './lib/skills.js'
import { registerCommands } from './lib/commands.js'
import { registerPanel } from './lib/panel.js'

export const name = 'novel-forge'

/** 硬依赖：工具表、系统提示、模型调用、工作目录、默认模型选择。 */
export const inject = ['tools', 'systemPrompt', 'llm', 'workingDirectory', 'agentDefaultModel']

const DEFAULTS = {
  novelRoot: 'novels',
  /** 面板里额外展示的书（书目录绝对路径）；默认只扫 <工作区>/novels。 */
  extraBooks: [],
  /** 新书默认篇幅：中篇。想写长篇在建书时或设置里改。 */
  defaultTargetWords: 150000,
  defaultChapterWords: 2500,
  defaultBatchSize: 5,
  maxChaptersPerCall: 3,
  /** 定稿被审校拦住时，自动按审校清单返修（false = 停下来等人）。 */
  autoRevise: true,
  /** 单章最多自动返修几轮（多轮才会收敛，代价是更慢）。 */
  maxReviseAttempts: 2,
  /** 同时运行的后台任务上限（每本书一个；同书仍串行，0 = 不限）。 */
  maxConcurrentJobs: 2,
  provider: '',
  model: '',
  reasoningEffort: '',
  temperature: 0.85,
  adverbBudget: 5,
  /** 审校门：true 时「这一版没审过 / 审校不通过」都不许定稿（建议保持 true）。 */
  blockOnReviewFailure: true,
  /** 每章定稿后把设定变化写回卡片（谁到了哪、东西在谁手里、哪块地盘易主）。每章多一次模型调用。 */
  factsWriteback: true,
  /** 角色心智：每章定稿后顺手更新各角色的私有认知/目标时间线，写作与审校按各角色视界约束。 */
  characterMinds: true,
  /** 角色参演：写章前让在场角色按私有视界先演，边界评审后把批准的台词/动作强制写进草稿。 */
  characterPerformance: true,
  /** 行文红线额外禁写的正则。 */
  forbiddenPatterns: [],
  /** 调试通道（面板 /ui、/debug/last）：只给「模拟用户操作」的自动化用，默认关。 */
  debug: false,
}

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) }
  const log = message => {
    try {
      ctx.logger?.info?.(`[novel-forge] ${message}`)
    } catch {
      // 没有 logger 就静默
    }
  }

  const llm = createLlm(ctx, config, log)

// 每次模型调用的用量都记到书里（ledger/usage.jsonl），面板据此做成本统计。
// 同时让 Forge 在内存里 +1：预算门读内存（准），文件只做审计。
llm.setUsageHook((entry, exec) => {
  const dir = exec?.bookDir
  if (!dir) return
  try {
    forge?.noteUsage?.(dir)
  } catch {
    // 计数失败不影响调用
  }
  const ledger = join(dir, 'ledger')
  void mkdir(ledger, { recursive: true })
    .then(() => appendFile(join(ledger, 'usage.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8'))
    .catch(() => {})
})
  const forge = new Forge({ ctx, config, llm, log })

  ctx.effect(() => {
    const disposeTools = registerTools(ctx, forge, config, log)
    log('工具已注册（novel_scaffold / novel_autopilot / novel_health …）')
    return () => disposeTools()
  }, 'novel-forge: tools')

  ctx.inject(['skills'], sub => {
    sub.effect(() => registerSkills(sub, { log }), 'novel-forge: skills')
  })

  ctx.inject(['commands'], sub => {
    sub.effect(() => registerCommands(sub, forge, config, log), 'novel-forge: commands')
  })

  // 面板需要 Web 服务；无 UI 的部署（headless / acp）没有它，插件照常工作。
  ctx.inject(['webServer'], sub => {
    sub.effect(() => registerPanel(sub, forge, config, log), 'novel-forge: panel routes')
  })

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: 'novel-forge:workspace',
        order: sectionOrder(ctx),
        // 同步回调：只读进程内缓存，不碰磁盘（磁盘事实由工具在调用时读取）
        text: context => {
          const scope = context?.scope
          const visible =
            scope === undefined
              ? false
              : ctx.tools.get('novel_autopilot', scope) !== undefined || ctx.tools.get('novel_scaffold', scope) !== undefined
          if (!visible) return ''
          // 这里只说「作坊怎么用」，不说「当前是哪本书」：当前书按会话记，
          // 由下面的 per-session section 用同名 section 覆盖这一段（见 agent/created）。
          return [
            '<novel-forge>',
            '墨阁小说工坊已就绪。一本书走五步：点子 → 立项（故事核）→ 蓝图（总纲 / 章位表 / 世界设定与地图）→ 连载 → 完本。',
            '作者只有一句话的念头也能开始：novel_scaffold({ premise }) 建书（书名、题材可以先不填），然后——',
            '· 作者说「你全权写」：重复调用 novel_autopilot（每次 1–3 章），它会先补齐蓝图再开写，直到返回「全书完本」，最后 novel_health + novel_export。',
            '· 作者想参与：建书时 mode 用 review（每个关口等他确认）或 cowrite（正文他自己写）；立项用 novel_ideate 把问题和三个方向原样拿给他选。',
            'novel_autopilot 返回 ⏸ 时是在等作者表态：把内容拿给他看，用 novel_approve 处理，不要替他点头。返回 ⛔ 时按给出的原因处理后重跑，已完成的不会重做。',
            '不确定走到哪了就先 novel_state。',
            '</novel-forge>',
          ].join('\n')
        },
      }),
    'novel-forge: prompt section',
  )

  // 每个会话独立一份：动过书之后，提示里才显示「这个会话当前的书」。
  // 注册在 agent.ctx 上（宿主按 agent 分组），同名 section 会覆盖上面的全局文案；
  // 宿主没有 agent/created 时静默退回全局文案，不会报错。
  ctx.effect(() => {
    const disposers = []
    let off = null
    try {
      off = ctx.on?.('agent/created', payload => {
        try {
          // 宿主派的载荷是 { agent, source, signal }，不是裸 agent；
          // 也兼容旧版/别的实现直接给 agent。这里绝不能抛：agent/created 是
          // serial 派发，监听器抛错会让这个 agent 创建失败。
          const agent = payload?.agent ?? payload
          const agentCtx = agent?.ctx
          const sessionId = agent?.id ?? agent?.session?.id
          if (!sessionId || typeof agentCtx?.systemPrompt?.section !== 'function') return
          const dispose = agentCtx.systemPrompt.section({
            name: 'novel-forge:workspace',
            order: sectionOrder(ctx),
            text: () => {
              const note = forge.sessionBookNote(sessionId)
              if (note.length === 0) return ''
              return [
                '<novel-forge>',
                note,
                '先 novel_state 看阶段和有没有等作者确认的事；续写用 novel_autopilot（⏸ = 等作者表态，用 novel_approve 处理）；改设定用 novel_bible，查两地路程用 novel_world route；导出用 novel_export。',
                '</novel-forge>',
              ].join('\n')
            },
          })
          if (typeof dispose === 'function') disposers.push(dispose)
        } catch {
          // 单个会话注册失败不该影响别人
        }
      })
    } catch {
      off = null
    }
    return () => {
      if (typeof off === 'function') off()
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          // 会话可能已经销毁
        }
      }
    }
  }, 'novel-forge: per-session prompt')

  log('已装载（墨阁 · 小说工坊）')

  // 测试钩子：只有显式打开 debug 时才把 Forge 挂到上下文上。
  // 提示文案、会话隔离这些「没有别的入口可观测」的行为靠它做单元验证。
  if (config.debug) {
    try {
      ctx.novelForge = { forge, config }
    } catch {
      // 上下文被冻结时忽略
    }
  }
}

/** 供测试/诊断：插件配置的默认值。 */
export { DEFAULTS }

/** 取一个稳定的排序位；不同 DSH 版本可能没有这个常量名。 */
function sectionOrder(ctx) {
  try {
    const value = ctx.systemPrompt.getSectionOrder?.('TOOLS_SDK')
    if (typeof value === 'number' && Number.isFinite(value)) return value
  } catch {
    // 落到固定值
  }
  return 5000
}
