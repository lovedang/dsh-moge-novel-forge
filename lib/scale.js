/**
 * 墨阁 · 篇幅档位与滚动规划策略（0.41.0）
 *
 * 目标不只是一本 20 万字的书：同一个引擎要能承载
 *   - 短片 / 短篇（1–12 章）
 *   - 中篇（13–120 章）
 *   - 长篇（121–400 章）
 *   - 巨篇（>400 章；百万字起步直到千万字级）
 *
 * 这里只放纯策略，不读写磁盘，方便在 book / pipeline / foundation / panel 复用。
 * 旧书没有这些字段时按原有默认行为工作；只有达到门槛的书才启用滚动卷弧。
 */

export const SCALE = {
  /** 全量章位表能稳定展开的上限；超过后只展开一个窗口，后续按已写内容滚动追加。 */
  rollingArcThreshold: 120,
  /** 每次滚动展开覆盖的章节数（约 6–8 个剧情段；百万字 400 章约 6–7 次展开）。 */
  arcWindow: 60,
  /** 短片/短篇最多章数。 */
  shortMax: 12,
  /** 中篇最多章数。 */
  novellaMax: 120,
  /** 长篇最多章数；超过进入巨篇。 */
  longMax: 400,
}

export const SCALE_LABELS = {
  short: '短片',
  novella: '中篇',
  long: '长篇',
  epic: '巨篇',
}

function numeric(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** 与 book.targetChapters 同一公式；单独写一份是为了避免循环依赖。 */
export function scaleChapters(meta = {}) {
  const explicit = Number(meta?.target_chapters)
  if (Number.isFinite(explicit) && explicit > 0) return Math.round(explicit)
  // 必须与 book.targetChapters 完全同口径：缺 target_words 的极简/旧书按 0 字算 → 最少 3 章；
  // 之前这里默认 15 万字，会把一本 3 章的小书误判成 60 章中篇并改变预算/滚动策略。
  const words = Math.max(0, Number(meta?.target_words) || 0)
  const each = numeric(meta?.chapter_words, 2500)
  return Math.max(3, Math.round(words / Math.max(500, each)))
}

export function scaleTier(meta = {}) {
  const chapters = scaleChapters(meta)
  if (chapters <= SCALE.shortMax) return 'short'
  if (chapters <= SCALE.novellaMax) return 'novella'
  if (chapters <= SCALE.longMax) return 'long'
  return 'epic'
}

/**
 * 一本收的所有规模相关决策。调用方不需要自己算预算/门槛。
 * @returns {{tier:string,label:string,chapters:number,targetWords:number,chapterWords:number,rollingArc:boolean,arcWindow:number,context:object,recentOutlines:number,relatedChapters:number}}
 */
export function scaleProfile(meta = {}) {
  const chapters = scaleChapters(meta)
  const tier = scaleTier(meta)
  const rollingArc = chapters > SCALE.rollingArcThreshold
  const arcWindow = rollingArc ? Math.min(chapters, Math.max(36, Math.min(SCALE.arcWindow, chapters))) : chapters
  // 中文 1 汉字约为 1 token；历史预算单位是 UTF-8 字节（一个汉字 3 bytes）。
  // 这里按档位给足保尾摘要/状态预算，防止前缀截断把最近交接切没。
  const context = {
    storySoFar: { short: 1800, novella: 4200, long: 7200, epic: 9000 }[tier],
    rolling: { short: 1800, novella: 3000, long: 4500, epic: 6000 }[tier],
    rollingVolume: { short: 1200, novella: 1800, long: 3600, epic: 4200 }[tier],
    master: { short: 3600, novella: 4200, long: 5200, epic: 6500 }[tier],
    handoff: { short: 1600, novella: 2400, long: 3600, epic: 4800 }[tier],
    canon: { short: 1800, novella: 2800, long: 3600, epic: 4200 }[tier],
    related: { short: 800, novella: 1400, long: 2000, epic: 2400 }[tier],
    recentOutlines: 1600,
  }
  const recentOutlines = { short: 2, novella: 3, long: 4, epic: 5 }[tier]
  const relatedChapters = { short: 2, novella: 3, long: 4, epic: 5 }[tier]
  return {
    tier,
    label: SCALE_LABELS[tier],
    chapters,
    targetWords: Math.max(0, Number(meta?.target_words) || 0),
    chapterWords: numeric(meta?.chapter_words, 2500),
    rollingArc,
    arcWindow,
    context,
    recentOutlines,
    relatedChapters,
  }
}

/** 供 UI/回报显示的一句话规模描述。 */
export function scaleLabel(meta = {}) {
  const p = scaleProfile(meta)
  return `${p.label} · ${p.chapters} 章 · 约 ${Math.round(p.targetWords / 10000)} 万字${p.rollingArc ? ` · 滚动卷弧（每窗 ${p.arcWindow} 章）` : ''}`
}

/** 规划器的单批上限：巨篇时仍由调用方控制每任务调用量，避免一次 prompt 太长。 */
export function plannerBatchHint(meta = {}) {
  return scaleTier(meta) === 'epic' ? 3 : 5
}
