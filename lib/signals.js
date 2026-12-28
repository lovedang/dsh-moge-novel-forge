/**
 * 墨阁 · 创作信号（0.37.0 起步）
 *
 * 把「审校说了什么」从只读报告变成有去向的结构化信号：
 *   block/repair → 返修清单；warn → 下一章写手提醒；info → 只留档。
 * 这里只存短句与定位，不存正文。健康/地图/资源信号沿用同一 envelope 继续接入。
 */
import { readTextOr, writeTextAtomic } from './util.js'
import { join } from 'node:path'

export function normalizeSignal(input = {}) {
  const rawSeverity = String(input.severity ?? 'info')
  const severity = ['block', 'repair', 'warn', 'info'].includes(rawSeverity) ? rawSeverity : 'info'
  return {
    id: String(input.id ?? `sig-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`),
    code: String(input.code ?? 'SIGNAL'),
    severity,
    source: String(input.source ?? 'review'),
    chapter: Number.isFinite(Number(input.chapter)) ? Number(input.chapter) : null,
    target: String(input.target ?? (severity === 'warn' ? 'next-plan' : severity === 'block' || severity === 'repair' ? 'revise' : 'archive')),
    message: String(input.message ?? '').slice(0, 600),
    hint: String(input.hint ?? '').slice(0, 600),
    at: Number(input.at) || Date.now(),
  }
}

/** 审校报告 → 信号：失败/要改的进 revise；warn 给下一章写手当提醒；nit 不进创作回路。 */
export function signalsFromReview(report, chapter) {
  const list = Array.isArray(report?.issues) ? report.issues : []
  return list
    .filter(item => item && item.severity !== 'nit' && item.severity !== 'info')
    .map((item, index) =>
      normalizeSignal({
        id: `sig-ch${String(chapter).padStart(3, '0')}-review-${index + 1}`,
        code: item.code ?? 'REVIEW_ISSUE',
        severity: item.severity === 'block' ? 'block' : 'warn',
        source: 'review',
        chapter,
        target: item.severity === 'block' ? 'revise' : 'next-plan',
        message: item.problem ?? item.message ?? '',
        hint: item.fix ?? '',
      }),
    )
}

export async function saveChapterSignals(dir, chapter, payload = {}) {
  const data = {
    chapter: Number(chapter),
    source: String(payload.source ?? 'review'),
    updatedAt: Date.now(),
    signals: (Array.isArray(payload.signals) ? payload.signals : []).map(normalizeSignal),
  }
  await writeTextAtomic(join(dir, 'ledger', 'signals', `ch${String(chapter).padStart(3, '0')}.json`), `${JSON.stringify(data, null, 2)}\n`)
  return data
}

export async function readChapterSignals(dir, chapter) {
  try {
    const raw = await readTextOr(join(dir, 'ledger', 'signals', `ch${String(chapter).padStart(3, '0')}.json`), '')
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed?.signals) ? parsed : null
  } catch {
    return null
  }
}

/** 下一章写手只拿上一章留下的 warn 提醒（默认最多 2 条），block 已进返修，不在这里重复喂。 */
export async function topSignalsForNext(dir, chapter, { limit = 2 } = {}) {
  const data = await readChapterSignals(dir, chapter)
  if (!data) return []
  return data.signals
    .filter(signal => signal.severity === 'warn' && signal.message)
    .slice(0, Math.max(0, limit))
}
