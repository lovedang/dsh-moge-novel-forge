---
description: 资源池操作：查看 / 新建 / 优化设定资源（九类；用户说「帮我建一个人物卡/补个设定/把某设定写进池子」也触发）
argument-hint: [查看|新建|优化] [资源或类别，如 char.linwan 或 characters]
---
以【设定组】身份处理资源池请求：$ARGUMENTS

规则：
1. 一切以 bible/ 现有文件为准——先读再答，禁止凭记忆编造设定。
2. 新建资源：按 bible/README.md 的九类规范生成 frontmatter + 正文小节；人物卡用 bible/characters/example-protagonist.md 的字段结构，且**必须标注 importance（protagonist/major/supporting/minor，主角/重要/配角/路人，缺省 supporting）**——主角、对手、关键配角至少各一位。
   **硬约束（系统只读顶部 frontmatter，写错卡不可见）**：
   - **frontmatter 必须在文件最顶部**：第一行就是 `---`，字段块紧随其后；**绝不写成文末 yaml 代码块**（系统忽略文末块，整张卡读不到任何字段）。
   - **id 必须以类别前缀开头**：char. / item. / power. / world. / loc. / fs. / plot. / tl. / rel.（与目录一一对应；写错前缀该卡被判无效）。
   - **伏笔卡字段名必须是 `plant_chapter` / `plan_resolve_chapter`**（不是 planted_chapter / payoff_chapter），并带 `status: planted|recovered|overdue`。
3. 优化已有资源：只改指定字段/小节，展示改动要点等用户批准（重要设定：人物动机、世界观规则、伏笔计划必须走批准）。
4. 伏笔的 plant_chapter / plan_resolve_chapter 变更属于排期决策，先给方案再改。
5. 结束时报告：本次新增/修改了哪些资源 id，以及它们影响的章节（从章纲 uses/plants/resolves 反查）。
