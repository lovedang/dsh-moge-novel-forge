---
description: 书资产健康体检：rolling 五字段 / 批次卡规格 / 审校报告契约 / 定稿状态 / bible 脏残卡 / 正文扫描（占位符·AI腔）/ 跨章疲软（用户说「体检/健康检查/有没有问题」也触发；体检只读不落盘，报告直接展示）
argument-hint: [无参数] 或 [详细]
---
以【主编】身份执行书健康体检：$ARGUMENTS

规则：
1. 按引擎 BookHealthSummary / CheckBookHealth 的维度逐项核对（不依赖引擎时用 read_file/glob 自查）：
   - outline/master.md：存在？（总纲是主线源头：批次规划、主题对照、写前背包都依赖它；缺失即告警+补总纲指令）
   - outline/rolling.md：存在？five 字段（covered/vol/batch/status/updated）？covered 与最后定稿章一致？正文四要素？
   - outline/chapters/batch-*.md：target_avg_words/seam/梗概是否齐备；声明资源负载 ≤ 实际 uses 数？
   - ledger/review-*.md：frontmatter 契约（id/batch/chapter/verdicts/overall/reviewer/date）完整？**overall=blocked 的报告必须附修订清单（位置|最小改法|影响面）——缺清单的 blocked 报告无法进入修复闭环，体检点名为历史欠账**？
   - chapters/.chNNN/：未定稿章清单；meta.toml status=final 但无采纳版本 → 矛盾；main.md 与采纳版本不一致 → 告警。
   - bible/：char.probe-*/extra*/test* 等残留骨架卡 → 建议隔离。
   - 正文扫描（确定性，引擎 prose.go）：各章版本稿/main.md 是否残留 [待补充]/TODO 占位（→ 必须写实）；万能副词堆砌 / 情绪贴标签 / 「心中暗道·眸中闪过」套话（→ 交 /polish 或 read_skill avoid-ai-writing 处理）。
   - 跨章疲软（确定性，引擎 pulse.go；≥8 定稿章启用）：连续 ≥3 章无新增元素/伏笔回收 → 点名起止章，建议每章补一个小推进。
   - 对账账本（ledger）：五类告警——计划遗漏/脏资源/伏笔超期/长期未出场/**情节线断线**（plot. 卡超过 max_gap_chapters 未推进）。
2. 输出：逐项 ✓/⚠/✗ + 每项一句证据 + 修补建议（怎么改，一句话）。
3. 体检只读，不落盘修改；发现的问题给「修复指令」（如「补齐 batch-001 的 target_avg_words」），等用户确认再动。
4. 严重项（meta 矛盾 / main 漂移）优先列出并说明影响。
