/**
 * 0.74.2 规模三值跨入口校验单测（不调用模型）。
 * node scripts/scale-test.mjs
 */
import { SCALE_LIMITS, normalizeScaleValue, validateScaleInput } from '../lib/scale-policy.js'

const results = []
const check = (name, ok, detail = '') => {
  results.push(Boolean(ok))
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

check('边界：目标章数 1 / 2000 合法，0 / 2001 / 圆整后越界被拒', normalizeScaleValue('targetChapters', 1).value === 1 && normalizeScaleValue('targetChapters', 2000).value === 2000 && /1–2000/u.test(normalizeScaleValue('targetChapters', 0).error ?? '') && /1–2000/u.test(normalizeScaleValue('targetChapters', 2001).error ?? '') && /1–2000/u.test(normalizeScaleValue('targetChapters', 2000.6).error ?? ''))
check('边界：每章字数 1 / 50000 合法，50001 / 0 / NaN 被拒', normalizeScaleValue('chapterWords', 1).value === 1 && normalizeScaleValue('chapterWords', 50000).value === 50000 && /1–50000/u.test(normalizeScaleValue('chapterWords', 50001).error ?? '') && /1–50000/u.test(normalizeScaleValue('chapterWords', 0).error ?? '') && /1–50000/u.test(normalizeScaleValue('chapterWords', 'abc').error ?? ''))
check('边界：目标总字数 >0 且有限；负/Infinity/NaN 被拒', normalizeScaleValue('targetWords', 1).value === 1 && normalizeScaleValue('targetWords', 150000).value === 150000 && /大于 0/u.test(normalizeScaleValue('targetWords', -1).error ?? '') && /大于 0/u.test(normalizeScaleValue('targetWords', Infinity).error ?? '') && /大于 0/u.test(normalizeScaleValue('targetWords', NaN).error ?? ''))
check('圆整：1499.6 章 → 1500 合法；1499.4 → 1499 合法；2000.4 → 2000 合法（向下不越界）', normalizeScaleValue('targetChapters', 1499.6).value === 1500 && normalizeScaleValue('targetChapters', 1499.4).value === 1499 && normalizeScaleValue('targetChapters', 2000.4).value === 2000)
check('圆整：targetWords 150000.6 → 150001；chapterWords 1800.4 → 1800', normalizeScaleValue('targetWords', 150000.6).value === 150001 && normalizeScaleValue('chapterWords', 1800.4).value === 1800)
check('未知字段不冒充合法值', /未知规模字段/u.test(normalizeScaleValue('other', 1).error ?? ''))

const omitted = validateScaleInput({})
check('批量：空对象/undefined/null/空串/0 都算未指定，不产生 values 键', Object.keys(omitted.values ?? {}).length === 0 && !omitted.error && Object.keys(validateScaleInput({ targetChapters: undefined, chapterWords: null, targetWords: '' }).values ?? {}).length === 0 && !validateScaleInput({ targetChapters: 0, chapterWords: 0, targetWords: 0 }).error && Object.keys(validateScaleInput({ targetChapters: 0 }).values ?? {}).length === 0)
const mixed = validateScaleInput({ targetChapters: '10.4', chapterWords: '1800', targetWords: '18000' })
check('批量：字符串数值会圆整并分别返回', mixed.values?.targetChapters === 10 && mixed.values?.chapterWords === 1800 && mixed.values?.targetWords === 18000, JSON.stringify(mixed))
check('批量：任何一个字段越界就整体报错', /1–2000/u.test(validateScaleInput({ targetChapters: 2001, chapterWords: 1800 }).error ?? '') && /1–50000/u.test(validateScaleInput({ chapterWords: 50001 }).error ?? '') && /大于 0/u.test(validateScaleInput({ targetWords: -5 }).error ?? ''))
check('批量：非数字显式值报错（不静默回退）', /1–50000/u.test(validateScaleInput({ chapterWords: 'abc' }).error ?? '') && /大于 0/u.test(validateScaleInput({ targetWords: 'abc' }).error ?? ''))
check('SCALE_LIMITS 对三字段都有可读边界，供 UI/服务端/工具/命令共用', ['targetChapters', 'chapterWords', 'targetWords'].every(field => SCALE_LIMITS[field]?.min >= 1 && Number.isFinite(SCALE_LIMITS[field].max) && SCALE_LIMITS[field].message.length > 0))

const failed = results.filter(ok => !ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
if (failed > 0) process.exitCode = 1
