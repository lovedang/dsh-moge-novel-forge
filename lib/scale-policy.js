/**
 * 规模三值（目标章数 / 每章字数 / 目标总字数）的跨入口校验与圆整。
 *
 * 0.74.2：建书 UI/面板、设置更新、工具、命令共用这一份边界，避免“UI 拒绝 2001 章、
 * 工具/API 却默默接受”的数据流分叉。
 *
 * 约定：
 *   - 显式 0 继续表示“未指定/沿用旧值”（create 由预设或总字数推算、book 更新忽略该项、命令旧接口拒绝 0）；
 *     normalizeScaleValue 本身不把 0 当合法值，调用方用 validateScaleInput 的 omit-zero 语义保留兼容；
 *   - 合法值按整数圆整后返回；非法返回可读错误，不静默夹取。
 */
export const SCALE_LIMITS = {
  targetChapters: { min: 1, max: 2000, message: '目标章数要在 1–2000 之间。' },
  chapterWords: { min: 1, max: 50000, message: '每章字数要在 1–50000 之间。' },
  targetWords: { min: 1, max: Number.MAX_SAFE_INTEGER, message: '目标总字数要大于 0。' },
}

const FIELD_BY_KEY = {
  targetChapters: 'targetChapters',
  chapterWords: 'chapterWords',
  targetWords: 'targetWords',
}

/** 校验并圆整单个规模值。不把 0 视为合法（调用方需要时先按 omit-zero 处理）。 */
export function normalizeScaleValue(field, raw) {
  const limit = SCALE_LIMITS[field]
  if (!limit) return { error: `未知规模字段：${field}` }
  const n = Number(raw)
  if (!Number.isFinite(n)) return { error: limit.message }
  const value = Math.round(n)
  if (value < limit.min || value > limit.max) return { error: limit.message }
  return { value }
}

/**
 * 批量校验入参：undefined/null/''/0 视为未指定，不写入 values；其它值必须合法。
 * @returns {{error?:string, values?:Record<string, number>}}
 */
export function validateScaleInput(input = {}) {
  const values = {}
  for (const key of Object.keys(FIELD_BY_KEY)) {
    const raw = input?.[key]
    if (raw === undefined || raw === null || raw === '') continue
    const number = Number(raw)
    if (Number.isFinite(number) && number === 0) continue
    const result = normalizeScaleValue(FIELD_BY_KEY[key], raw)
    if (result.error) return { error: result.error }
    values[key] = result.value
  }
  return { values }
}
