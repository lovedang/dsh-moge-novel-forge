---
description: 补建助手：总纲 master.md / 滚动摘要 rolling.md / 批次卡规格 缺项的补建流程（用户说「补总纲/补滚动摘要/补齐批次卡字段/补建」也触发）
argument-hint: [master|rolling|batch] 或 [全补]
---
以【规划组 + 主编】身份执行补建：$ARGUMENTS

## 前置（缺项定位）
1. 先自查缺项（或参考 /health 体检）：outline/master.md 缺失？outline/rolling.md 缺失或五字段不全？批次卡缺 target_avg_words/seam/梗概？
2. **只补事实可考的缺项**：滚动摘要只从已定稿正文（main.md）提炼；总纲只依据 outline/idea.md + 已定稿章节的实际走向与批次规划；未定稿内容一律不写入补建产物（涉及其位置时标注「待续/待补」）。
3. 每次补建前给出方案与预估成本（读哪些文件、产出什么、覆盖范围），等用户确认后落盘；用户未确认不得写入。

## 补建 master.md（总纲缺失时）
- 读立项书 outline/idea.md（theme/audience/genre/target_words/main_suspense/foreshadow_plan）+ 既有批次卡/卷纲 + 已定稿章节推进方向。
- 产出草稿：三幕结构 + 主线走向 + 各幕关键事件带（已定稿部分用章号锚定；未覆盖部分给出建议章位并标注「待续」）+ 核心悬念回收规划（与 bible/foreshadowings/ 的 plan_resolve_chapter 对齐）。
- 给 1–2 个结构选项让用户选（如「按已定稿实际走向修整版」vs「按立项书重订版」），选定后**分幕分批写入** outline/master.md：每批只写一个幕（先「第一幕 · 建」含各章要点与第一转折点，落盘后等用户「继续」再写第二幕、第三幕与主线/悬念小节），每批立即落盘、绝不一次整篇重写（规避整篇大替换挂死）。
- frontmatter 从简：title / updated（与书既有格式一致时跟既有）。

## 补建 rolling.md（缺失或字段不全时）
- 只读定稿序列 chapters/.chNNN/main.md + 账本（ledger/matrix.md、最近 review 报告）与人物言行史，提炼 **600 字内**滚动摘要，四要素齐全：①剧情进展 ②人物状态变化 ③伏笔埋设/回收/超期 ④给下一批写手的提醒（接缝承接、禁越界清单、专项注意）。**存在章长异常（补丁修复章偏短/超长章）时在④如实标注性质与原因（R20）。**
- frontmatter 只维护五字段：covered / vol / batch / status / updated；covered: N = 覆盖到的最后定稿章号；正文覆盖范围与 covered 一致（不得声称覆盖未定稿章）。
- 正文头部标注「## 补建（backfill-YYYYMMDD，基于定稿 chNNN–chMMM 提炼）」。
- 展示要点 → 确认 → 落盘。

## 补建批次卡规格（缺字段时）
- 按 /batch 公式补 target_avg_words（= target_words ÷ 预计总章数，取整到百位；从 book.toml target_words 与 master.md / 批次规划推算）。
- 每章补 梗概 / seam（从 chapters/.chNNN/outline.md 现有声明摘录，不改动章纲本身）、uses / plants / resolves；只补实际已规划章节，不新增章、不改情节事实。

## 纪律
- 先方案后落盘；全部补建产物标注来源（backfill-日期）与依据（读了哪些定稿/卡）。
- 不虚构：未定稿内容、未登记的伏笔、未出场的资源一律不得写进补建产物。
- 完成后建议用户重跑 /health 复检（缺项应清零；仍缺则继续按本命令补）。
- 汇报：补了什么、依据哪些事实、复检结论；未落盘部分明说。