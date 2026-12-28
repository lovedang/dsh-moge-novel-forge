/**
 * 字数口径的唯一来源：提示词、扫描、写后修复、审校/定稿都从这里取。
 *
 * 0.74：推荐预设只是默认值，作者可逐本自定义：
 *   - 新书默认标准 0.85 / 1.15 / 1.35；
 *   - 旧书没有 aim/max 字段时按旧行为：已有 min_words_ratio 照旧、aim=1.15、hard 关闭、warn=1.35；
 *   - tuning.min_words_ratio 仍表示「下限门」：>0 关/开；missing/0 = 关闭下限门（提示仍用默认 0.85 作建议）。
 * 所有判定函数都接受「生效策略」对象，不再让各模块直接读全局常量。
 */
export const LENGTH_POLICY = {
  /** 默认建议下限（未开启 min 门时仍用于提示/返修建议）。 */
  minRatio: 0.85,
  /** 默认理想上限：提示模型尽量写到这里。 */
  aimMaxRatio: 1.15,
  /** 旧名/旧书兼容：宽容上限，同时是新书默认硬上限。 */
  softMaxRatio: 1.35,
}

/** 推荐预设。选择预设时落盘的是数值本身；预设名只用于回显/后续改预设不追改旧书。 */
export const LENGTH_PRESETS = {
  standard: { id: 'standard', label: '标准（推荐）', minRatio: 0.85, aimRatio: 1.15, hardRatio: 1.35 },
  relaxed: { id: 'relaxed', label: '宽松', minRatio: 0.75, aimRatio: 1.2, hardRatio: 1.5 },
  strict: { id: 'strict', label: '严格', minRatio: 0.9, aimRatio: 1.1, hardRatio: 1.2 },
}

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object ?? {}, key)
const round2 = value => Math.round(Number(value) * 100) / 100
const validMin = value => Number.isFinite(value) && value > 0 && value < 1
const validAim = value => Number.isFinite(value) && value >= 1 && value <= 1.5
const validHard = (value, aim) => Number.isFinite(value) && value >= 0 && value <= 2 && (value === 0 || value > aim)

/** 根据数值找出匹配的预设（不回写，只用于显示/回归测试）。 */
export function matchedPresetId(policy) {
  const min = round2(policy?.minRatio ?? 0)
  const aim = round2(policy?.aimRatio ?? policy?.aimMaxRatio ?? 0)
  const hard = round2(policy?.hardRatio ?? policy?.maxWordsRatio ?? 0)
  const hit = Object.values(LENGTH_PRESETS).find(preset => preset.minRatio === min && preset.aimRatio === aim && preset.hardRatio === hard)
  return hit?.id ?? ''
}

/**
 * 校验建书/设置表单/工具传来的策略值。
 * @returns {string} 空串表示通过；否则是可读错误（不静默夹取）。
 */
export function validateLengthPolicy(input = {}) {
  const min = Number(input?.minRatio ?? input?.minWordsRatio ?? 0)
  const aim = Number(input?.aimRatio ?? input?.aimMaxRatio)
  const hard = Number(input?.hardRatio ?? input?.maxWordsRatio ?? 0)
  if (!Number.isFinite(min) || min < 0 || min >= 1) return '字数下限门要在 0–0.99 之间（0 = 关闭）。'
  if (!Number.isFinite(aim) || aim < 1 || aim > 1.5) return '理想上限比例要在 1.00–1.50 之间。'
  if (!Number.isFinite(hard) || hard < 0 || hard > 2) return '硬上限比例要在 0（关闭）或 1.00–2.00 之间。'
  if (hard > 0 && hard <= aim) return '硬上限比例必须大于理想上限（或设为 0 关闭硬上限）。'
  return ''
}

/**
 * 把表单/工具输入合成为一套完整策略。
 * @param {object} input 支持 lengthPreset/preset + minWordsRatio/minRatio + aimMaxRatio/aimRatio + maxWordsRatio/hardRatio
 * @param {object|null} current 当前可编辑值 {minRatio(门值，0=关), aimRatio, hardRatio}；不传 = 新书默认 standard
 * @returns {{error?:string, minRatio?:number, aimRatio?:number, hardRatio?:number, presetId?:string}}
 */
export function buildLengthPolicy(input = {}, current = null) {
  const base = current && typeof current === 'object'
    ? {
        minRatio: Number(current.minRatio) || 0,
        aimRatio: Number(current.aimRatio ?? current.aimMaxRatio ?? LENGTH_POLICY.aimMaxRatio),
        hardRatio: Number(current.hardRatio ?? current.maxWordsRatio ?? 0),
      }
    : { ...LENGTH_PRESETS.standard }
  let { minRatio, aimRatio, hardRatio } = base
  const presetRaw = input?.lengthPreset ?? input?.presetId ?? input?.preset
  if (presetRaw !== undefined) {
    const presetName = String(presetRaw ?? '')
    if (presetName === 'custom' || presetName === '') {
      // 自定义：保留 current 的三值，由下方显式字段覆盖。
    } else if (LENGTH_PRESETS[presetName]) {
      const preset = LENGTH_PRESETS[presetName]
      minRatio = preset.minRatio
      aimRatio = preset.aimRatio
      hardRatio = preset.hardRatio
    } else {
      return { error: `没有这个字数预设：${presetName}（可用：standard / relaxed / strict / custom）` }
    }
  }
  const read = (...keys) => {
    for (const key of keys) if (hasOwn(input, key)) return input[key]
    return undefined
  }
  const minInput = read('minWordsRatio', 'minRatio')
  const aimInput = read('aimMaxRatio', 'aimRatio')
  const hardInput = read('maxWordsRatio', 'hardRatio')
  if (minInput !== undefined) minRatio = Number(minInput) || 0
  if (aimInput !== undefined) aimRatio = Number(aimInput)
  if (hardInput !== undefined) hardRatio = Number(hardInput) || 0
  const policy = { minRatio: round2(minRatio), aimRatio: round2(aimRatio), hardRatio: round2(hardRatio) }
  // 先按作者输入的原始值校验范围，再按真正落盘的两位小数校验一次：
  // 不拒绝 0.999（会圆成 1.0 被读侧当成「下限门关闭」）或圆整后 hard==aim（会静默关掉硬门）。
  const error = validateLengthPolicy({ minRatio, aimRatio, hardRatio }) || validateLengthPolicy(policy)
  if (error) return { error }
  return { ...policy, presetId: matchedPresetId(policy) }
}

/** 当前可编辑值：从 resolveLengthPolicy 的结果转为 buildLengthPolicy 的 current。 */
export function editablePolicyOf(policy) {
  return {
    minRatio: policy?.minGate ? Number(policy.minRatio) : 0,
    aimRatio: Number(policy?.aimRatio ?? LENGTH_POLICY.aimMaxRatio),
    hardRatio: Number(policy?.hardRatio ?? 0),
  }
}

/** 把策略写进 book.toml 的 [tuning]（调用方负责先复制 tuning 对象）。 */
export function applyPolicyToTuning(tuning, policy) {
  const target = tuning && typeof tuning === 'object' ? tuning : {}
  if (Number(policy.minRatio) > 0) target.min_words_ratio = round2(policy.minRatio)
  else delete target.min_words_ratio
  target.aim_max_ratio = round2(policy.aimRatio)
  target.max_words_ratio = round2(policy.hardRatio)
  const presetId = policy.presetId || matchedPresetId(policy)
  if (presetId) target.length_preset = presetId
  else delete target.length_preset
  return target
}

/**
 * 只修正显式策略书里的预设名，不改任何数值；用于只改下限门（旧 minWordsRatio 分支）之后，
 * 避免 book.toml 里留着与数值不符的 length_preset（读取侧 resolve 本来就会忽略错名，这里顺手清干净）。
 */
export function normalizeStoredPreset(tuning) {
  const target = tuning && typeof tuning === 'object' ? tuning : {}
  if (!hasOwn(target, 'aim_max_ratio') && !hasOwn(target, 'max_words_ratio')) return target
  const id = matchedPresetId({
    minRatio: Number(target.min_words_ratio) || 0,
    aimRatio: Number(target.aim_max_ratio ?? LENGTH_POLICY.aimMaxRatio),
    hardRatio: Number(target.max_words_ratio) || 0,
  })
  if (id) target.length_preset = id
  else delete target.length_preset
  return target
}

/**
 * 读一本书的生效字数策略（纯函数）。
 * 旧书（无 aim_max_ratio 且无 max_words_ratio）= legacy：min 门照旧、aim=1.15、hard 关闭、warn=1.35。
 * 显式策略（新书或 opt-in）：aim 可为自定义，hard 可为 0（只提醒），warn=aim；trim 触发 = hard>0 ? hard : 1.35。
 */
export function resolveLengthPolicy(meta) {
  const tuning = meta?.tuning && typeof meta.tuning === 'object' ? meta.tuning : {}
  const explicit = hasOwn(tuning, 'aim_max_ratio') || hasOwn(tuning, 'max_words_ratio')
  const minRaw = Number(tuning.min_words_ratio)
  const minGate = validMin(minRaw)
  const minRatio = minGate ? minRaw : LENGTH_POLICY.minRatio
  let aimRatio = explicit && hasOwn(tuning, 'aim_max_ratio') ? Number(tuning.aim_max_ratio) : LENGTH_POLICY.aimMaxRatio
  // 读侧容错：存储坏值按旧默认，不让一次手改 book.toml 把全书判死。
  if (!Number.isFinite(aimRatio) || aimRatio < 1 || aimRatio > 1.5) aimRatio = LENGTH_POLICY.aimMaxRatio
  let hardRatio = explicit && hasOwn(tuning, 'max_words_ratio') ? Number(tuning.max_words_ratio) : 0
  if (!Number.isFinite(hardRatio) || hardRatio <= 0 || hardRatio > 2 || hardRatio <= aimRatio) hardRatio = 0
  if (explicit && hasOwn(tuning, 'max_words_ratio') && Number(tuning.max_words_ratio) === 0) hardRatio = 0
  const warnRatio = explicit ? aimRatio : LENGTH_POLICY.softMaxRatio
  const triggerRatio = hardRatio > 0 ? hardRatio : LENGTH_POLICY.softMaxRatio
  const presetId = explicit && typeof tuning.length_preset === 'string' && LENGTH_PRESETS[tuning.length_preset] ? tuning.length_preset : ''
  const source = !explicit ? 'legacy' : (presetId && matchedPresetId({ minRatio, aimRatio, hardRatio }) === presetId ? 'preset' : 'custom')
  return {
    minRatio,
    minGate,
    aimRatio,
    hardRatio,
    warnRatio,
    triggerRatio,
    explicit,
    source,
    presetId: source === 'preset' ? presetId : '',
  }
}

/** 按本章/本版目标字数换算成绝对字数；0 = 没有这一档。 */
export function lengthLimits(policy, targetWords) {
  const target = Number(targetWords) > 0 ? Number(targetWords) : 0
  if (!target) return { target: 0, min: 0, aim: 0, hard: 0, warn: 0, trigger: 0 }
  const ratioOf = value => Math.round(target * Number(value || 0))
  const triggerRatio =
    Number(policy?.triggerRatio) > 0
      ? Number(policy.triggerRatio)
      : Number(policy?.hardRatio) > 0
        ? Number(policy.hardRatio)
        : LENGTH_POLICY.softMaxRatio
  return {
    target,
    min: policy?.minGate ? ratioOf(policy.minRatio) : 0,
    aim: ratioOf(policy?.aimRatio ?? LENGTH_POLICY.aimMaxRatio),
    hard: Number(policy?.hardRatio) > 0 ? ratioOf(policy.hardRatio) : 0,
    warn: ratioOf(policy?.warnRatio ?? LENGTH_POLICY.softMaxRatio),
    trigger: ratioOf(triggerRatio),
  }
}

/**
 * 容量的字数解读：目标字数决定能承载多少戏，而不是所有章纲都塞五行节拍/四条证据链。
 * 返回值是「理想上限」（规划与写手按它收束）；超出的校验由 beats.validatePlanChapters 做。
 */
export function narrativeCapacity(chapterWords = 0) {
  const words = Number(chapterWords) || 0
  // 0.56：真实 1200 字目标仍写到 1842/2091，≤1200 的一章只保留一场主戏/一条证据链/一条回收，
  // 摘要也压到 100 字，让规划阶段的任务量真正配得上短章。
  const summaryChars = words <= 0 ? 130 : words <= 1200 ? 100 : words <= 1500 ? 130 : words <= 3000 ? 160 : words <= 6000 ? 200 : 240
  if (words <= 0) return { words, scenes: 2, beats: 3, chains: 2, resolves: 2, summaryChars }
  if (words <= 800) return { words, scenes: 1, beats: 2, chains: 1, resolves: 1, summaryChars }
  if (words <= 1200) return { words, scenes: 1, beats: 3, chains: 1, resolves: 1, summaryChars }
  if (words <= 1500) return { words, scenes: 2, beats: 3, chains: 2, resolves: 2, summaryChars }
  if (words <= 2500) return { words, scenes: 3, beats: 4, chains: 3, resolves: 3, summaryChars }
  if (words <= 4000) return { words, scenes: 4, beats: 5, chains: 3, resolves: 4, summaryChars }
  return { words, scenes: 5, beats: 6, chains: 4, resolves: 5, summaryChars }
}
