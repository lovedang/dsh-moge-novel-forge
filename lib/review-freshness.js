/**
 * 审校报告“对当前版本是否还新鲜”的唯一口径。
 *
 * 以前定稿门查正文/章纲/审校口径，返修与章节页只比正文哈希，导致同一份旧报告
 * 在 UI 上仍显示有效、返修也会照用旧问题清单。三个入口统一走这里。
 */

export function reviewFreshness(review, { textHash = '', outlineHash = '', reviewerVersion = '', reviewerModel = '', worldEpoch = '' } = {}) {
  const report = review && typeof review === 'object' ? review : null
  const reviewedHash = String(report?.text_hash ?? '')
  // fail-closed：调用方明确给了当前正文/章纲指纹时，旧报告缺字段也算过期，
  // 不能因为“没有记录”就当作仍然有效（否则缺 hash 的旧通过报告可越过定稿门）。
  const textStale = Boolean(report) && Boolean(textHash) && reviewedHash !== String(textHash)
  const reviewedOutline = String(report?.outline_hash ?? '')
  const outlineStale = Boolean(report) && Boolean(outlineHash) && reviewedOutline !== String(outlineHash)
  const reviewedVersion = String(report?.reviewer_version ?? '')
  const versionStale = Boolean(report) && Boolean(reviewerVersion) && reviewedVersion !== reviewerVersion
  const expectedModel = String(reviewerModel ?? '').trim()
  // 指定目标失败回退默认模型是合法降级：比较“实际请求目标”（回退时 reviewer_fallback_from），
  // 不拿实际回退模型跟本书配置目标硬比，否则同一份报告会立刻被判模型变过期。
  const reviewedTarget = String(report?.reviewer_target ?? report?.reviewer_fallback_from ?? report?.reviewer_model ?? '').trim()
  const modelStale = Boolean(report) && expectedModel.length > 0 && reviewedTarget !== expectedModel
  const expectedEpoch = String(worldEpoch ?? '').trim()
  const reportedEpoch = String(report?.world_epoch ?? report?.worldEpoch ?? '').trim()
  const worldStale = Boolean(report) && expectedEpoch.length > 0 && reportedEpoch !== expectedEpoch
  const stale = textStale || outlineStale || versionStale || modelStale || worldStale
  return {
    fresh: Boolean(report) && !stale,
    stale,
    textStale,
    outlineStale,
    versionStale,
    modelStale,
    worldStale,
  }
}

/** 说明 stale 原因（给 revise/UI 的人话）；新鲜时不返回原因。 */
export function reviewStaleReasons(freshness) {
  const out = []
  if (freshness.textStale) out.push('正文在上次审校之后改过')
  if (freshness.outlineStale) out.push('章纲在上次审校之后改过')
  if (freshness.versionStale) out.push('审校口径/提示词变更')
  if (freshness.modelStale) out.push('本书指定的审校模型变更')
  if (freshness.worldStale) out.push('世界设定重做后这份审校已作废')
  return out
}
