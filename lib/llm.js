/**
 * 墨阁 · 小说工坊 —— 模型调用层。
 *
 * 唯一目的：在工具内部「一次性」调用模型（章节正文 / 章纲 / 审校 / 摘要），
 * 不走 agent 回合。用的是宿主 llm 服务 `ctx.llm.stream()`，零第三方依赖：
 * 自己折叠 text-delta / block-end，不 import BlockAssembler。
 *
 * 几个务实的容错（直调不经过 agent loop 的 llm-retry）：
 *   1. 传输层抖动与服务过载（TRANSPORT / RATE_LIMIT / TIMEOUT / 429 / 5xx…）退避重试，最多三次；
 *   2. 正文为空（推理把预算吃光）自动加大预算重试一次；
 *   3. JSON 不合法自动要求「只输出 JSON」重试一次；
 *   4. 思考型模型：记住它思考要花多少输出预算，之后每次调用都把这部分额外留出来；
 *   5. 混在正文里的 <think>…</think> 剥掉，不让思考过程进稿子。
 */
import { extractJson } from './util.js'

export class LlmUnavailableError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'LlmUnavailableError'
    this.code = 'LLM_UNAVAILABLE'
  }
}

/**
 * @param {object} ctx 宿主 Cordis 上下文
 * @param {object} config 插件配置
 */
export function createLlm(ctx, config = {}, log = () => {}) {
  function resolveTarget(exec) {
    if (config.provider && config.model) return { provider: config.provider, model: config.model }
    const agent = exec?.agent
    const header = safeCall(() => agent?.session?.requestHeader?.()?.config)
    if (header?.provider && header?.model) return { provider: header.provider, model: header.model }
    const options = agent?.options
    if (options?.provider && options?.model) return { provider: options.provider, model: options.model }
    const selection = safeCall(() => ctx.agentDefaultModel?.currentSelection?.())
    if (selection?.provider && selection?.model) return { provider: selection.provider, model: selection.model }
    throw new LlmUnavailableError('没有可用的模型路由：请在设置里配置模型，或在插件 config 里指定 provider/model。')
  }

  let usageHook = null
  /** 实时观测钩子（由 Forge 安装）：开始 / 节流进度 / 结束；不参与调用结果。 */
  let eventHook = null
  /** 每次真正发起模型调用前的预算门（由 Forge 安装：按 exec.bookDir 查这本书的上限）。 */
  let budgetCheck = null

  /**
   * 每个模型的「思考开销」估计（token）。思考型模型会把输出预算花在思考上：
   * 给 2600 的预算，它想了 2600，正文一个字没有。所以见过它思考之后，就把这部分额外留出来。
   */
  const reasoningAllowance = new Map()
  const REASONING_CAP = 24000
  /** 输出预算的上限：再高多数模型会直接拒（400 invalid max_tokens）。 */
  const BUDGET_CEILING = 32000
  /** 同一次 createLlm 内给每个尝试一个稳定 id，供实时预览区分“第几次生成”。 */
  let attemptSeq = 0

  function learnReasoning(key, result, budget) {
    const previous = reasoningAllowance.get(key) ?? 0
    const reported = Number(result.usage?.reasoningTokens ?? result.usage?.completion_tokens_details?.reasoning_tokens ?? 0) || 0
    const estimated = Math.max(reported, Math.round(result.reasoningChars / 3))
    if (estimated <= 0) {
      // 这次没怎么想：估计值慢慢回落，别因为一次长考永远多给预算
      if (previous > 0) reasoningAllowance.set(key, Math.round(previous * 0.8))
      return
    }
    // 正文为空 = 思考把预算吃光了：它至少需要这次给的全部预算，还得再留一倍给它想完
    const need = result.text.trim().length === 0 ? Math.max(estimated, budget) * 2 : estimated
    reasoningAllowance.set(key, Math.min(REASONING_CAP, Math.max(Math.round(need * 1.25), Math.round(previous * 0.8))))
  }

  /** 面板可以把每次调用的用量记到书里；不设置就完全不记。 */
  function setUsageHook(hook) {
    usageHook = typeof hook === 'function' ? hook : null
  }

  function setEventHook(hook) {
    eventHook = typeof hook === 'function' ? hook : null
  }

  function emitEvent(event, exec) {
    if (!eventHook) return
    try {
      eventHook(event, exec)
    } catch {
      // 进度只是观测：任何异常都不能打断模型调用
    }
  }

  /** 安装调用前预算门；抛错（如 BUDGET_EXCEEDED）就不发起这次模型调用。 */
  function setBudgetCheck(hook) {
    budgetCheck = typeof hook === 'function' ? hook : null
  }

  function llmService() {
    const service = ctx.llm
    if (!service || typeof service.stream !== 'function') {
      throw new LlmUnavailableError('宿主没有 llm 服务（ctx.llm.stream 不可用），无法自动写作。')
    }
    return service
  }

  /**
   * 一次 chat completion（含传输层重试）。
   * @returns {Promise<{text:string, usage?:object, finish:string, reasoningChars:number}>}
   */
  async function complete({ system, user, messages, maxTokens, temperature, signal, exec, label = 'llm', target: explicitTarget }) {
    const first = await completeOnce({ system, user, messages, maxTokens, temperature, signal, exec, label, target: explicitTarget })
    if (first.text.trim().length > 0 && !isTruncatedFinish(first)) return first

    // 空正文/半截正文都可能来自输出预算被耗尽（尤其思考型模型）：加大预算重试一次，
    // 半截正文绝不返回给上层当成完整稿子。
    const base = Number(maxTokens ?? 2048)
    const partial = first.text.trim().length > 0
    const escalated = Math.min(
      BUDGET_CEILING,
      Math.max(partial ? 4096 : 0, Math.round(base * (partial ? 2 : 3))),
    )
    const retrySystem = `${system ?? ''}\n\n（重要：不要输出思考过程、复述题目或提纲草稿；直接给出完整成品。推理要短。）`.trim()
    const retry = await completeOnce({
      system: retrySystem,
      user,
      messages,
      maxTokens: escalated,
      temperature,
      signal,
      exec,
      label: `${label}/retry`,
      target: explicitTarget,
    })
    if (retry.text.trim().length > 0 && !isTruncatedFinish(retry)) return retry
    if (retry.text.trim().length > 0) {
      const error = new Error(
        `TRUNCATED_OUTPUT: 模型输出被截断（finish=${retry.finish}，输出上限 ${escalated} tok，已有 ${retry.text.length} 字），不把它当完整成品返回。`,
      )
      error.code = 'TRUNCATED_OUTPUT'
      error.finish = retry.finish
      throw error
    }

    const error = new Error(
      `EMPTY_RESPONSE: 模型没有返回正文（finish=${retry.finish}，思考 ${retry.reasoningChars} 字，输出上限 ${escalated} tok）。` +
        ' 可以在插件 config 里降低 reasoningEffort，或换一个更适合正文生成的模型。',
    )
    error.code = 'EMPTY_RESPONSE'
    throw error
  }

  async function completeOnce(params) {
    const explicit = params.target
    try {
      return await runOnce(params)
    } catch (error) {
      // 预算门、取消不是「这个模型坏了」，不应该触发模型降级。
      if (error?.code === 'BUDGET_EXCEEDED' || error?.code === 'ABORTED') throw error
      // 上下文窗口越界不是“模型下线/没权限”：换默认模型照样装不下，也不该再花一次输入费。
      if (isContextWindowError(error)) throw error
      // 书里指定的模型可能已下线/无权限：回退到默认模型重试一次，并在日志里说清楚
      if (!explicit) throw error
      log(`${params.label}: 指定模型 ${explicit.provider}/${explicit.model} 失败（${messageOf(error)}），回退默认模型`)
      return await runOnce({ ...params, target: undefined, fallbackFrom: `${explicit.provider}/${explicit.model}` })
    }
  }

  async function runOnce(params) {
    const requested = Number(params.maxTokens) > 0 ? Number(params.maxTokens) : 0
    params.budgetOverBase = requested > 0
    try {
      return await attemptOnce(params)
    } catch (error) {
      if (error?.code === 'BUDGET_EXCEEDED') throw error
      if (isContextWindowError(error)) throw error
      // 预算要得太狠（有些模型有上限）：真正降低 max_tokens 再试一次，不能只是去掉 allowance
      // 后仍拿同一个超大值重发。
      if (params.budgetOverBase && isBudgetRejection(error)) {
        const lowered = Math.max(512, Math.floor(requested / 2))
        if (lowered < requested) {
          log(`${params.label}: 模型不接受 ${requested} 的输出预算，降到 ${lowered} 重试`)
          return await attemptOnce({ ...params, ignoreAllowance: true, maxTokens: lowered, budgetOverBase: false })
        }
      }
      throw error
    }
  }

  function isBudgetRejection(error) {
    const message = messageOf(error)
    if (isContextWindowError(error)) return false
    return /max[_\s-]?tokens?|max[_\s-]?output|completion[_\s-]?tokens|too large|invalid.{0,20}(?:param|request)/iu.test(message)
  }

  function isContextWindowError(error) {
    return /context[_\s-]?(?:window|length)|maximum context|prompt is too (?:long|large)|input is too (?:long|large)|too many tokens in (?:the )?prompt/iu.test(
      `${error?.code ?? ''} ${messageOf(error)}`,
    )
  }

  async function attemptOnce(params) {
    const service = llmService()
    const target = params.target ?? resolveTarget(params.exec)
    const sessionId = safeCall(() => params.exec?.agent?.session?.id)
    const requestMessages = params.messages ?? [{ role: 'user', content: [{ type: 'text', text: String(params.user ?? '') }] }]
    const modelKey = `${target.provider}/${target.model}`
    const baseBudget = Number(params.maxTokens) > 0 ? Number(params.maxTokens) : 0
    const budget = baseBudget > 0 ? Math.min(BUDGET_CEILING, baseBudget + (params.ignoreAllowance ? 0 : (reasoningAllowance.get(modelKey) ?? 0))) : 0
    const options = {
      provider: target.provider,
      model: target.model,
      messages: requestMessages,
      ...(typeof params.system === 'string' && params.system.length > 0 ? { system: params.system } : {}),
      ...(budget > 0 ? { maxTokens: budget } : {}),
      ...(Number.isFinite(params.temperature) ? { temperature: params.temperature } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      // 某些网关（如 opencode-go）用会话 id 做请求路由，缺了会直接 400。
      ...(sessionId ? { sessionId } : {}),
      ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
    }

    const attempt = async () => {
      if (budgetCheck) await budgetCheck({ exec: params.exec, label: params.label })
      const textByIndex = new Map()
      let reasoningChars = 0
      let usage
      let finish = { kind: 'stop' }
      let textChars = 0
      const started = Date.now()
      let lastProgressAt = 0
      let lastReportedChars = 0
      let lastReportedReasoning = 0
      let lastLiveText = ''
      /** 一次模型尝试 = 一次实时预览。complete 的重试/回退会进入新的 attempt，互不拼接。 */
      const attemptId = `a${Date.now().toString(36)}-${(++attemptSeq).toString(36)}`
      const previewText = () => {
        const raw = [...textByIndex.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, value]) => value)
          .join('')
        const text = stripThinking(raw).text
        // 跨 chunk 的半截思考标签先不展示到预览里（完整标签由 stripThinking 处理）。
        const lt = text.lastIndexOf('<')
        if (lt >= 0) {
          const tail = text.slice(lt).toLowerCase()
          const tags = ['<think>', '<thinking>', '</think>', '</thinking>']
          if (tail.length < 16 && tags.some(tag => tag.startsWith(tail))) return text.slice(0, lt)
        }
        return text
      }
      const reportLive = state => {
        // 实时预览只为 Run 观测服务；没有 runId 的调用不产生额外事件。
        if (!params.exec?.runId) return
        const preview = previewText()
        if (state === 'streaming' && preview === lastLiveText) return
        lastLiveText = preview
        emitEvent(
          {
            type: 'llm-live',
            label: params.label,
            attemptId,
            text: preview,
            chars: preview.length,
            state,
            at: Date.now(),
          },
          params.exec,
        )
      }
      emitEvent(
        { type: 'llm-start', label: params.label, attemptId, provider: target.provider, model: target.model, at: started },
        params.exec,
      )
      const progress = () => {
        const now = Date.now()
        if (now - lastProgressAt < 450) return
        if (textChars === lastReportedChars && reasoningChars === lastReportedReasoning) return
        lastProgressAt = now
        lastReportedChars = textChars
        lastReportedReasoning = reasoningChars
        emitEvent(
          {
            type: 'llm-progress',
            label: params.label,
            attemptId,
            chars: textChars,
            reasoningChars,
            elapsedMs: now - started,
            at: now,
          },
          params.exec,
        )
        reportLive('streaming')
      }
      try {
        for await (const chunk of service.stream(options)) {
          if (params.signal?.aborted) break
          if (chunk.type === 'text-delta') {
            const previous = textByIndex.get(chunk.index) ?? ''
            const next = previous + chunk.text
            textByIndex.set(chunk.index, next)
            textChars += next.length - previous.length
          } else if (chunk.type === 'reasoning-delta') {
            reasoningChars += String(chunk.text ?? '').length
          } else if (chunk.type === 'block-end') {
            const block = chunk.block
            if (block?.type === 'text') {
              const previous = textByIndex.get(chunk.index) ?? ''
              textByIndex.set(chunk.index, block.text)
              textChars += String(block.text ?? '').length - previous.length
            } else if (block?.type === 'reasoning') reasoningChars += String(block.text ?? '').length
          } else if (chunk.type === 'usage') {
            usage = chunk.usage
          } else if (chunk.type === 'finish') {
            finish = chunk.reason ?? finish
          }
          progress()
        }
        if (params.signal?.aborted) {
          const error = new Error('任务已停止')
          error.code = 'ABORTED'
          throw error
        }
        if (finish.kind === 'error' || finish.kind === 'aborted') throw failureOf(finish.failure)
        const raw = [...textByIndex.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, value]) => value)
          .join('')
        // 有些模型（经 OpenAI 兼容接口接入时）把思考过程包在 <think>…</think> 里混进正文。
        // 它不是成品：剥掉，并计入思考字数；思考没收尾就被截断的，等同于「没有正文」，交给上层加预算重试。
        const { text, thinking } = stripThinking(raw)
        reasoningChars += thinking
        // 最终预览用与返回值完全相同的 stripThinking 结果；重试会开启新 attempt 覆盖它。
        reportLive('done')
        emitEvent(
          {
            type: 'llm-end',
            label: params.label,
            attemptId,
            provider: target.provider,
            model: target.model,
            ok: true,
            chars: text.length,
            reasoningChars,
            finish: finish.kind,
            usage: usage ?? null,
            ms: Date.now() - started,
            fallbackFrom: params.fallbackFrom ?? null,
            at: Date.now(),
          },
          params.exec,
        )
        return { text, usage, finish: finish.kind, reasoningChars }
      } catch (error) {
        reportLive('error')
        emitEvent(
          {
            type: 'llm-end',
            label: params.label,
            attemptId,
            provider: target.provider,
            model: target.model,
            ok: false,
            chars: textChars,
            reasoningChars,
            error: messageOf(error),
            code: error?.code ?? null,
            ms: Date.now() - started,
            at: Date.now(),
          },
          params.exec,
        )
        throw error
      }
    }

    const startedAt = Date.now()
    let result
    // 服务过载、限流、网络抖动：退避后重试。写一章要几分钟，为一次 529 就让作者重点一遍不值得。
    const delays = Array.isArray(config.retryDelaysMs) ? config.retryDelaysMs : [1500, 6000, 15000]
    for (let round = 0; ; round += 1) {
      try {
        result = await attempt()
        break
      } catch (error) {
        if (!isTransient(error) || params.signal?.aborted || round >= delays.length) throw error
        log(`${params.label}: 模型服务暂时不可用，${Math.round(delays[round] / 1000)} 秒后第 ${round + 1} 次重试（${messageOf(error).slice(0, 160)}）`)
        await sleep(delays[round], params.signal)
        if (params.signal?.aborted) throw error
      }
    }
    if (budget > 0) learnReasoning(modelKey, result, budget)
    log(
      `${params.label}: ${target.provider}/${target.model} ${Date.now() - startedAt}ms ` +
        `text=${result.text.length} reasoning=${result.reasoningChars} finish=${result.finish}`,
    )
    if (usageHook) {
      safeCall(() =>
        usageHook(
          {
            at: Date.now(),
            label: params.label,
            provider: target.provider,
            model: target.model,
            ms: Date.now() - startedAt,
            usage: result.usage ?? null,
            fallbackFrom: params.fallbackFrom ?? null,
          },
          params.exec,
        ),
      )
    }
    return { ...result, provider: target.provider, model: target.model, fallbackFrom: params.fallbackFrom ?? null }
  }

  /** 要求 JSON 的调用：解析失败时追加一次「只输出 JSON」的重试。 */
  async function completeJson(options) {
    const first = await complete({ ...options, temperature: options.temperature ?? 0.4 })
    const parsed = extractJson(first.text)
    if (parsed !== null) return { value: parsed, raw: first, retried: false }
    const base = Number(options.maxTokens) > 0 ? Number(options.maxTokens) : 0
    // JSON 失败常是输出被思考吃光/截断：重试不只换措辞，也要给足输出预算；
    // 截断时如果模型只吐了半截，升到至少 4096（再叠思考 allowance），避免同预算原地打转。
    const escalated = Math.min(BUDGET_CEILING, Math.max(base > 0 ? Math.round(base * 1.75) : 4096, 4096))
    const retry = await complete({
      ...options,
      ...(base > 0 ? { maxTokens: escalated } : {}),
      temperature: 0.2,
      user: `${options.user}\n\n上一次输出不是合法 JSON。请只输出 JSON，不要任何解释和代码围栏。`,
    })
    const second = extractJson(retry.text)
    if (second === null) {
      const error = new Error('模型两次都没有输出可解析的 JSON')
      error.code = 'BAD_JSON'
      error.raw = retry.text.slice(0, 800)
      throw error
    }
    return { value: second, raw: retry, retried: true }
  }

  return { complete, completeJson, resolveTarget, setUsageHook, setBudgetCheck, setEventHook }
}

/** 剥掉混在正文里的思考块。返回成品文本与被剥掉的字数。 */
export function stripThinking(raw) {
  const source = String(raw ?? '')
  if (!/<think(?:ing)?>/iu.test(source)) return { text: source, thinking: 0 }
  let text = source.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>\s*/giu, '')
  // 只有开头没有结尾：输出在思考中途被截断，后面的全是思考
  const open = text.search(/<think(?:ing)?>/iu)
  if (open >= 0) text = text.slice(0, open)
  return { text: text.replace(/^\s+/u, ''), thinking: source.length - text.length }
}

const VALID_FINISH_KINDS = new Set(['stop', 'end_turn', 'stop_sequence', 'completed', 'complete', 'done', ''])

/** 宿主 finish kind 为 length/max-tokens/incomplete 等时，正文只是半截，不能当成品。 */
export function isTruncatedFinish(result) {
  const kind = String(result?.finish ?? '').trim().toLowerCase()
  return !VALID_FINISH_KINDS.has(kind)
}

function failureOf(failure) {
  const info = failure ?? {}
  const error = new Error(`${info.code ?? 'LLM_FAILED'}: ${info.message ?? '模型调用失败'}`)
  error.code = info.code ?? 'LLM_FAILED'
  return error
}

function safeCall(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 可被取消打断的等待：作者点了「停下」，不该还傻等完退避时间。 */
function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', done)
      resolve()
    }
    signal?.addEventListener?.('abort', done, { once: true })
  })
}

/** 可重试的传输类失败（网关断连、限流、超时）。 */
function isTransient(error) {
  const text = `${error?.code ?? ''} ${messageOf(error)}`.toLowerCase()
  return /transport|econnreset|econnrefused|etimedout|socket|timeout|rate.?limit|overload|busy|unavailable|\b(?:429|500|502|503|504|520|522|524|529)\b|network|fetch failed|empty_stream/.test(text)
}
