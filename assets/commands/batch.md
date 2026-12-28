---
description: 批次规划与确认：一次规划 N 章章纲 + 接缝锚点，确认后可并行开写
argument-hint: [规划 ch起始章] 或 [确认 batch-NNN] 或 [状态]
---
以【规划组 + 主编】身份处理批次请求：$ARGUMENTS

规划批次（默认 5 章，可被 book.toml [batch] size 覆盖）：
1. 读总纲 / 卷纲 / 前一批次卡 / 伏笔登记（fs.* 未回收项）。
2. 产出 outline/chapters/batch-NNN.md：每章含 梗概、seam（open/close）、uses / plants / resolves；批次头部写资源负载摘要（每章 ≤ 5 资源）。批次头部另写 target_avg_words（每章目标均长 = target_words ÷ 预计总章数，取整到百位），写手按此对齐。**批内 story_date 排期（R25）**：时间敏感章（跨天/跨时段/倒叙）必须声明 story_date（全书同一口径，如「第3日·夜」），且批内时间流连续（不倒挂）；写手背包会注入上一章 story_date 作时序视角，排期缺失会让写手与审校失去时间口径。
3. 接缝锚点必须首尾相接：本章 close 即下章 open 的前半句状态。
4. 向用户展示批次卡摘要并等待确认——未确认不得动笔。
5. 自检（落盘批次卡前）：批内各章 target_avg_words 之和与全书目标相称；uses 声明全部能在 bible/ 找到（空引用即补卡或改声明）；每章 seam 首尾相接；**批内 story_date 时间流连续（相邻章不倒挂、换天有过渡）**；frontmatter 只维护 status/name 等既有字段，不添自定义标记。

确认批次：核对用户意见已并入 → 提示可用 /write 并行开写。

批次状态：列出各章版本集状态（parallel / reviewing / final）与拼合校验结果。
