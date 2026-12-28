---
description: 导出：合并定稿为整书（Markdown / TXT），附对账快照
argument-hint: [md|txt] [卷号或范围可选]
---
以【主编】身份导出：$ARGUMENTS

规则：
1. 只导出 各章 main.md 定稿（按 ch 序号排序；分卷模式按卷分组），未定稿章用占位标记并列出清单。
2. 输出到 export/全书-YYYYMMDD.md（或 .txt：去除 markdown 标记，保留章节标题）。
3. 附导出快照：总字数、章节数、伏笔回收率、未回收伏笔清单（来自账本）。
