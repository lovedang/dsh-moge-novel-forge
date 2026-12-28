/**
 * 0.74 数据流契约静态 + 策略回环检查。
 * 目的：防止以后只在 UI 加字段、只在工具加参数，或把某个模块改回硬编码阈值。
 * 运行：node scripts/contract-test.mjs
 */
import { readFile } from 'node:fs/promises'
import { applyPolicyToTuning, buildLengthPolicy, resolveLengthPolicy } from '../lib/length-policy.js'

const root = new URL('../', import.meta.url)
const read = rel => readFile(new URL(rel, root), 'utf8')
const results = []
const check = (name, ok, detail = '') => {
  results.push(Boolean(ok))
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}
const [matrix, pipeline, prose, prompts, panel, tools, commands, client, scale] = await Promise.all([
  read('docs/contracts/DATAFLOW-MATRIX.md'),
  read('lib/pipeline.js'),
  read('lib/prose.js'),
  read('lib/prompts.js'),
  read('lib/panel.js'),
  read('lib/tools.js'),
  read('lib/commands.js'),
  read('client/client.js'),
  read('lib/scale-policy.js'),
])

check('数据流矩阵存在且覆盖策略字段/流式瞬态/旧书/测试层', ['aim_max_ratio', 'max_words_ratio', 'length_preset', 'llm-live', 'run.live', 'legacy', 'policy-test', 'ui-dataflow-test'].every(key => matrix.includes(key)))
check('pipeline 不再按全局 LENGTH_POLICY 常量拼阈值，rules 透传 lengthPolicy', !/LENGTH_POLICY\./u.test(pipeline) && pipeline.includes('lengthPolicy: policy') && pipeline.includes('lengthLimits(lengthPolicy, goal)'))
check('prose 从 config.lengthPolicy 读 warn/hard，并产生 TOO_LONG block 路径', prose.includes('config.lengthPolicy') && prose.includes('hardRatio') && /issue\(\s*'TOO_LONG',\s*'block'/u.test(prose))
check('prompts 用 resolveLengthPolicy(meta) 生成写作提示', prompts.includes('resolveLengthPolicy(meta)') && prompts.includes('lengthGuard') && prompts.includes('aimRatio'))
check('panel：建书/列表/state 都接入预设与策略', panel.includes('lengthPresets: LENGTH_PRESETS') && panel.includes('lengthPolicy: builtPolicy') && panel.includes('resolveLengthPolicy(meta)') && panel.includes('lengthPolicy:'))
check('panel：/book 新字段触发 buildLengthPolicy，旧 min 分支保留，保存前同步预设名', panel.includes('hasLengthPolicyInput') && panel.includes('buildLengthPolicy(policyInput, current)') && panel.includes("else if ('minWordsRatio' in input)") && panel.includes('normalizeStoredPreset(tuning)'))
check('tools：scaffold 与 tune 都有 lengthPolicy/三阈值入口，旧 min 改后同步预设名', tools.includes('lengthPolicy,') && tools.includes('aimMaxRatio') && tools.includes('maxWordsRatio') && tools.includes('applyPolicyToTuning(tuning, built)') && tools.includes('normalizeStoredPreset(tuning)'))
check('commands：/novel-tune 接入 lengthPreset / aimMaxRatio / maxWordsRatio', commands.includes('hasNewPolicyKey') && commands.includes('buildLengthPolicy(policyInput') && commands.includes("case 'aimMaxRatio'") && commands.includes("case 'lengthPreset'") && commands.includes('normalizeStoredPreset(tuning)'))
check('规模三值跨入口共用 scale-policy：面板建书/改书、工具 scaffold/tune、命令均校验边界', scale.includes('validateScaleInput') && scale.includes('targetChapters') && panel.includes('validateScaleInput(body') && tools.includes('validateScaleInput(args') && commands.includes("normalizeScaleValue('targetChapters'") && client.includes('目标章数要在 1–2000 之间。'))
check('设置页保存前影响预览：纯函数只读本地表单+state，明确已定稿不回写/章数自动重算且不写盘', client.includes('function settingsImpactPreview') && client.includes("'data-nf-action': 'settings-impact-preview'") && client.includes('目标章数按新字数自动重算') && client.includes('已定稿 ${finalized} 章保留不回写') && client.includes('点「保存」后才写盘'))
check('client：建书表单有章数/三阈值输入、本地校验、预设按钮、并随 /create 提交', client.includes("createNum('aimMaxRatio'") && client.includes("createNum('maxWordsRatio'") && client.includes('create-gate-preset-') && client.includes("lengthPreset: form.lengthPreset || 'custom'") && client.includes('maxWordsRatio: nextHard') && client.includes('目标总字数要大于 0。'))
check('client：设置页有三阈值输入/预设按钮，保存列表含新字段', client.includes("'tuning-aim-max'") && client.includes("'tuning-max-words'") && client.includes('tuning-gate-preset-') && /for \(const key of \[.*aimMaxRatio.*maxWordsRatio/u.test(client))

for (const id of ['standard', 'relaxed', 'strict']) {
  const built = buildLengthPolicy({ lengthPreset: id }, null)
  const tuning = applyPolicyToTuning({}, built)
  const resolved = resolveLengthPolicy({ tuning })
  check(`策略回环 ${id}：build → applyPolicyToTuning → resolve`, resolved.source === 'preset' && resolved.presetId === id && resolved.minRatio === built.minRatio && resolved.aimRatio === built.aimRatio && resolved.hardRatio === built.hardRatio && tuning.length_preset === id, JSON.stringify({ tuning, resolved: { min: resolved.minRatio, aim: resolved.aimRatio, hard: resolved.hardRatio, warn: resolved.warnRatio } }))
}
const legacy = resolveLengthPolicy({ tuning: { min_words_ratio: 0.7 } })
check('旧书回环：只有 min 门 → legacy、hard=0、warn=1.35', legacy.source === 'legacy' && legacy.minGate && legacy.minRatio === 0.7 && legacy.hardRatio === 0 && legacy.warnRatio === 1.35)
const custom = buildLengthPolicy({ minWordsRatio: 0.8, aimMaxRatio: 1.1, maxWordsRatio: 1.25 }, null)
const customTuning = applyPolicyToTuning({}, custom)
const customResolved = resolveLengthPolicy({ tuning: customTuning })
check('自定义回环：source=custom、无预设名、三值原样生效', customResolved.source === 'custom' && customResolved.presetId === '' && customResolved.minRatio === 0.8 && customResolved.aimRatio === 1.1 && customResolved.hardRatio === 1.25 && customTuning.length_preset === undefined)

const failed = results.filter(ok => !ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
if (failed > 0) process.exitCode = 1
