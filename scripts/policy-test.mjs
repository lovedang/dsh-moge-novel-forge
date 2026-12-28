/**
 * 0.74 字数策略自检（不调用模型）：
 *   - 推荐/自定义策略的构建、校验、落盘与生效解析；
 *   - 旧书兼容（无 aim/max = legacy 只提醒）；
 *   - 新书标准/自定义的 warn/block 边界；
 *   - 面板/工具之外的最后一道确定性门：finalizeChapter（skipReview 不豁免硬门，force 留痕）。
 *
 *   node scripts/policy-test.mjs
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LENGTH_PRESETS,
  applyPolicyToTuning,
  buildLengthPolicy,
  editablePolicyOf,
  lengthLimits,
  resolveLengthPolicy,
} from '../lib/length-policy.js'
import { readBookMeta, scaffoldBook } from '../lib/book.js'
import { scanProse } from '../lib/prose.js'
import { writerSystem, writerUser } from '../lib/prompts.js'
import { Forge } from '../lib/pipeline.js'

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}
const policyMeta = built => ({ tuning: applyPolicyToTuning({}, built) })
const scanWith = (text, policy, target = 100) =>
  scanProse(text, {
    targetWords: target,
    lengthPolicy: policy,
    minWordsRatio: policy.minGate ? policy.minRatio : 0,
  })
const longIssue = scan => scan.issues.find(item => item.code === 'TOO_LONG')
const shortIssue = scan => scan.issues.find(item => item.code === 'TOO_SHORT_TARGET')
const base = await mkdtemp(join(tmpdir(), 'novel-forge-policy-'))

try {
  /* ---------------------------------------------------- 构建/校验 */
  const standard = buildLengthPolicy({ lengthPreset: 'standard' }, null)
  check('预设 standard = 0.85 / 1.15 / 1.35 且可回显', standard.minRatio === 0.85 && standard.aimRatio === 1.15 && standard.hardRatio === 1.35 && standard.presetId === 'standard', JSON.stringify(standard))
  const relaxed = buildLengthPolicy({ lengthPreset: 'relaxed' }, null)
  const strict = buildLengthPolicy({ lengthPreset: 'strict' }, null)
  check('预设 relaxed / strict 数值正确且各自可回显', relaxed.minRatio === 0.75 && relaxed.aimRatio === 1.2 && relaxed.hardRatio === 1.5 && relaxed.presetId === 'relaxed' && strict.minRatio === 0.9 && strict.aimRatio === 1.1 && strict.hardRatio === 1.2 && strict.presetId === 'strict')
  const custom = buildLengthPolicy({ minWordsRatio: 0.88, aimMaxRatio: 1.1, maxWordsRatio: 1.25 }, null)
  check('自定义三值可填、不被预设吞掉', custom.minRatio === 0.88 && custom.aimRatio === 1.1 && custom.hardRatio === 1.25 && custom.presetId === '', JSON.stringify(custom))
  check('自定义允许关闭下限/硬上限（min=0 / hard=0）', !buildLengthPolicy({ minWordsRatio: 0, aimMaxRatio: 1.1, maxWordsRatio: 0 }, null).error)
  check('非法：理想上限 < 1 被拒绝', /理想上限/u.test(buildLengthPolicy({ aimMaxRatio: 0.9, maxWordsRatio: 1.2 }, null).error ?? ''))
  check('非法：硬上限 <= 理想上限 被拒绝', /硬上限比例必须大于理想上限/u.test(buildLengthPolicy({ aimMaxRatio: 1.2, maxWordsRatio: 1.2 }, null).error ?? ''))
  check('非法：下限 >= 1 被拒绝', /0–0\.99/u.test(buildLengthPolicy({ minWordsRatio: 1 }, null).error ?? ''))
  check('非法：未知预设被拒绝', /没有这个字数预设/u.test(buildLengthPolicy({ lengthPreset: 'ultra' }, null).error ?? ''))
  check('小数圆整：0.999 下限被拒绝，不会圆成 1.0 后静默关掉下限门', /0–0\.99/u.test(buildLengthPolicy({ minWordsRatio: 0.999, aimMaxRatio: 1.15, maxWordsRatio: 1.35 }, null).error ?? ''))
  check('小数圆整：0.996 理想上限被拒绝，不会圆成 1.00 后悄然放行', /理想上限比例/u.test(buildLengthPolicy({ aimMaxRatio: 0.996, maxWordsRatio: 1.35 }, null).error ?? ''))
  check('小数圆整：aim 1.345 / hard 1.349 圆整后相等被拒绝，不静默关闭硬门', /硬上限比例必须大于理想上限/u.test(buildLengthPolicy({ aimMaxRatio: 1.345, maxWordsRatio: 1.349 }, null).error ?? ''))
  const rounded = buildLengthPolicy({ minWordsRatio: 0.886, aimMaxRatio: 1.116, maxWordsRatio: 1.316 }, null)
  check('小数圆整：有效三位小数按两位落盘且保持 hard > aim', rounded.minRatio === 0.89 && rounded.aimRatio === 1.12 && rounded.hardRatio === 1.32 && rounded.presetId === '')

  /* ---------------------------------------------------- 解析/兼容 */
  const legacyPlain = resolveLengthPolicy({ tuning: {} })
  check('旧书无策略：legacy，min 门关、warn 135%、hard 关', legacyPlain.source === 'legacy' && !legacyPlain.explicit && !legacyPlain.minGate && legacyPlain.minRatio === 0.85 && legacyPlain.warnRatio === 1.35 && legacyPlain.hardRatio === 0)
  const legacyMin = resolveLengthPolicy({ tuning: { min_words_ratio: 0.7 } })
  check('旧书只有 min_words_ratio：min 门 70%，仍无硬上限', legacyMin.source === 'legacy' && legacyMin.minGate && legacyMin.minRatio === 0.7 && legacyMin.hardRatio === 0 && legacyMin.triggerRatio === 1.35)
  const stdMeta = policyMeta(standard)
  const stdPolicy = resolveLengthPolicy(stdMeta)
  check('新书标准解析：source=preset，warn=aim、trigger=hard', stdPolicy.source === 'preset' && stdPolicy.presetId === 'standard' && stdPolicy.minGate && stdPolicy.hardRatio === 1.35 && stdPolicy.warnRatio === 1.15 && stdPolicy.triggerRatio === 1.35, JSON.stringify(stdPolicy))
  const customNP = resolveLengthPolicy(policyMeta(custom))
  check('自定义解析：source=custom，数值原样生效', customNP.source === 'custom' && customNP.aimRatio === 1.1 && customNP.hardRatio === 1.25 && customNP.minRatio === 0.88 && customNP.warnRatio === 1.1)
  const hardOff = buildLengthPolicy({ minWordsRatio: 0.8, aimMaxRatio: 1.1, maxWordsRatio: 0 }, null)
  const hardOffPolicy = resolveLengthPolicy(policyMeta(hardOff))
  check('显式 hard=0：硬门关，warn=aim 110%，trim 触发仍 135%', hardOffPolicy.explicit && hardOffPolicy.hardRatio === 0 && hardOffPolicy.warnRatio === 1.1 && hardOffPolicy.triggerRatio === 1.35)
  const editable = editablePolicyOf(stdPolicy)
  check('editablePolicyOf：标准回填为 0.85/1.15/1.35', editable.minRatio === 0.85 && editable.aimRatio === 1.15 && editable.hardRatio === 1.35)
  check('editablePolicyOf：旧书 min 门关会回填 0', editablePolicyOf(legacyPlain).minRatio === 0)
  const badStored = resolveLengthPolicy({ tuning: { aim_max_ratio: 1.8, max_words_ratio: 1.9 } })
  check('存储容错：超范围 aim（>1.50）回退 1.15，不把非法值带进提示/扫描', badStored.aimRatio === 1.15 && badStored.source === 'custom' && badStored.presetId === '')
  const limits = lengthLimits(stdPolicy, 1000)
  check('lengthLimits 换算：min 850 / aim 1150 / hard 1350 / warn 1150 / trigger 1350', limits.min === 850 && limits.aim === 1150 && limits.hard === 1350 && limits.warn === 1150 && limits.trigger === 1350, JSON.stringify(limits))

  /* ---------------------------------------------------- 扫描边界 */
  const text = n => '天'.repeat(n)
  const warn120 = scanWith(text(120), stdPolicy)
  const edge135 = scanWith(text(135), stdPolicy)
  const block136 = scanWith(text(136), stdPolicy)
  check('新书标准：120 字/目标 100 → TOO_LONG warn', longIssue(warn120)?.severity === 'warn' && warn120.level !== 'block', JSON.stringify(longIssue(warn120)))
  check('新书标准：135 字边界仍是 warn，不拦', edge135.level !== 'block' && longIssue(edge135)?.severity === 'warn')
  check('新书标准：136 字 → TOO_LONG block', block136.level === 'block' && longIssue(block136)?.severity === 'block' && /硬上限 135 字/.test(longIssue(block136)?.message ?? ''), longIssue(block136)?.message)
  const legacyScan = scanProse(text(150), { targetWords: 100 })
  check('旧书/无策略：150 字仍只 warn，不因新门变 block', legacyScan.level !== 'block' && longIssue(legacyScan)?.severity === 'warn')
  const hardOffScan = scanWith(text(150), hardOffPolicy)
  check('自定义 hard=0：150 字只 warn 不 block', hardOffScan.level !== 'block' && longIssue(hardOffScan)?.severity === 'warn')
  const strictPolicy = resolveLengthPolicy(policyMeta(strict))
  const strict119 = scanWith(text(119), strictPolicy)
  const strict121 = scanWith(text(121), strictPolicy)
  const strict90 = scanWith(text(90), strictPolicy)
  const strict89 = scanWith(text(89), strictPolicy)
  check('自定义严格：119 warn、121 block（按 1.20 硬上限）', strict119.level !== 'block' && longIssue(strict119)?.severity === 'warn' && strict121.level === 'block' && longIssue(strict121)?.severity === 'block')
  check('自定义严格：90 字不报短稿 block，89 字报 TOO_SHORT_TARGET block', !shortIssue(strict90) && shortIssue(strict89)?.severity === 'block')

  /* ---------------------------------------------------- 提示词跟随策略 */
  const strictMeta = { title: '自定义', genre: '悬疑', style: '冷峻', tuning: stdMeta.tuning }
  strictMeta.tuning = { ...strictMeta.tuning, ...applyPolicyToTuning({}, strict) }
  const sys = writerSystem(strictMeta)
  const user = writerUser('（背包）', strictMeta, { chapter: 1, targetWords: 100, instruction: '' })
  check('writerSystem 用自定义值：90%–110%、超过 120% 硬门', sys.includes('理想区间 90%–110%') && sys.includes('超过 120% 会挡住定稿') && !sys.includes('超过 135% 会被退回压缩'), sys.slice(sys.indexOf('12.') >= 0 ? sys.indexOf('12.') : sys.indexOf('10.'), (sys.indexOf('10.') + 240)))
  check('writerUser 用自定义绝对字数：110 字理想 / 120 字硬上限', user.includes('110 字（110%）内最合适') && user.includes('超过 120 字（120%）会挡住定稿') && user.includes('超过目标 110 字'), user.slice(user.indexOf('篇幅：'), user.indexOf('篇幅：') + 200))

  /* ---------------------------------------------------- 真门：saveDraft / finalizeChapter */
  const dir = join(base, 'gated')
  await scaffoldBook({
    dir, title: '字数门测试', genre: '测试', style: '测试', targetWords: 300, chapterWords: 100, chapterCount: 3,
    premise: '一个测试用的小故事。', lengthPolicy: standard,
  })
  const meta = await readBookMeta(dir)
  check('scaffoldBook 写入标准策略与预设名', meta.tuning?.min_words_ratio === 0.85 && meta.tuning?.aim_max_ratio === 1.15 && meta.tuning?.max_words_ratio === 1.35 && meta.tuning?.length_preset === 'standard', JSON.stringify(meta.tuning))
  const forge = new Forge({ ctx: {}, config: { adverbBudget: 5, forbiddenPatterns: [], blockOnReviewFailure: true, characterMinds: false, characterPerformance: false, factsWriteback: false }, llm: { setEventHook() {}, setBudgetCheck() {} }, log: () => {} })
  const draft = await forge.saveDraft(dir, 1, `# 第1章 · 超长\n\n${text(200)}`)
  check('saveDraft 对 200 字/目标 100 的新书返回 TOO_LONG block', draft.scan?.level === 'block' && draft.scan?.issues?.some(item => item.code === 'TOO_LONG' && item.severity === 'block'), JSON.stringify(draft.scan?.level))
  const blocked = await forge.finalizeChapter(dir, 1, { skipReview: true })
  check('finalizeChapter(skipReview) 也不能把超硬上限的稿写成定稿', blocked.ok === false && blocked.reasons?.some(reason => reason.startsWith('行文红线') && /硬上限/.test(reason)), JSON.stringify(blocked.reasons))
  const forced = await forge.finalizeChapter(dir, 1, { skipReview: true, force: true })
  const forcedLog = await readFile(join(dir, 'ledger', 'forced.jsonl'), 'utf8')
  check('force 可以定稿但必须留痕（forced.jsonl 含硬上限原因）', forced.ok === true && forced.forcedReasons?.some(reason => /硬上限/.test(reason)) && forcedLog.includes('硬上限'), JSON.stringify(forced.forcedReasons ?? []))

  const legacyDir = join(base, 'legacy')
  await scaffoldBook({ dir: legacyDir, title: '旧书', genre: '测试', style: '测试', targetWords: 300, chapterWords: 100, chapterCount: 3, premise: '旧书。' })
  const legacyForge = new Forge({ ctx: {}, config: { adverbBudget: 5, forbiddenPatterns: [], blockOnReviewFailure: true, characterMinds: false, characterPerformance: false, factsWriteback: false }, llm: { setEventHook() {}, setBudgetCheck() {} }, log: () => {} })
  const legacyDraft = await legacyForge.saveDraft(legacyDir, 1, `# 第1章 · 旧书超长\n\n${text(150)}`)
  const legacyFinal = await legacyForge.finalizeChapter(legacyDir, 1, { skipReview: true })
  check('旧书（无新字段）：150 字只 warn，无新硬门仍可定稿', legacyDraft.scan?.level !== 'block' && legacyFinal.ok === true, JSON.stringify({ scan: legacyDraft.scan?.level, ok: legacyFinal.ok, reasons: legacyFinal.reasons }))

  const customDir = join(base, 'custom')
  const customPolicy2 = buildLengthPolicy({ minWordsRatio: 0.8, aimMaxRatio: 1.1, maxWordsRatio: 1.2 }, null)
  await scaffoldBook({ dir: customDir, title: '自定义书', genre: '测试', style: '测试', targetWords: 300, chapterWords: 100, chapterCount: 3, premise: '自定义。', lengthPolicy: customPolicy2 })
  const customMetaRead = await readBookMeta(customDir)
  const customForge = new Forge({ ctx: {}, config: { adverbBudget: 5, forbiddenPatterns: [], blockOnReviewFailure: true, characterMinds: false, characterPerformance: false, factsWriteback: false }, llm: { setEventHook() {}, setBudgetCheck() {} }, log: () => {} })
  const c121 = await customForge.saveDraft(customDir, 1, `# 第1章 · 超自定义\n\n${text(150)}`)
  const c120 = await customForge.saveDraft(customDir, 2, `# 第2章 · 合规\n\n${text(90)}`)
  const c120Final = await customForge.finalizeChapter(customDir, 2, { skipReview: true })
  check('自定义 1.20：150 字 block、90 字不 block 且能定稿', c121.scan?.level === 'block' && c120.scan?.level !== 'block' && c120Final.ok === true, JSON.stringify({ c121: c121.scan?.level, c120: c120.scan?.level, ok: c120Final.ok, reasons: c120Final.reasons }))
  // 直接读文件确认持久化没被别的书串改
  const stdAgain = resolveLengthPolicy(await readBookMeta(dir))
  const customAgain = resolveLengthPolicy(customMetaRead)
  check('两本书各自落盘：标准书 1.35 / 自定义书 1.20', stdAgain.hardRatio === 1.35 && customAgain.hardRatio === 1.2 && customMetaRead.tuning?.length_preset === undefined, JSON.stringify({ std: stdAgain.hardRatio, custom: customAgain.hardRatio, preset: customMetaRead.tuning?.length_preset }))
} finally {
  await rm(base, { recursive: true, force: true })
}

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
