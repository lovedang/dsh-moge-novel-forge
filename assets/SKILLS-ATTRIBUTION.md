# 精选第三方技能来源与许可证

本目录下的部分技能为社区开源资产，按各自许可证引入 / 改编。清单如下。

## 内置进书工作区模板（随 `novel-template/` 分发）

| 技能目录 | 来源仓库 | 许可证 | 说明 |
|---|---|---|---|
| `avoid-ai-writing` | rhavekost/author-toolkit | MIT | 去 AI 味审计与改写（英）；含 detect/rewrite 两模式 |
| `story-structure` | rhavekost/author-toolkit | MIT | 宏观情节结构诊断（三幕/节拍/里程碑） |
| `prose-mechanics` | rhavekost/author-toolkit | MIT | 句级 prose 审计（主动语态/句长/陈词/对话标签等 19 项） |
| `llm-writing` | haowjy/creative-writing-skills | Apache-2.0 | LLM 写作通用纪律（面向人类可读文本） |
| `writing-principles` | haowjy/creative-writing-skills | Apache-2.0 | 读者奖励通道模型 + LLM 训练造成的失效模式 |
| `creative-writing-craft` | haowjy/creative-writing-skills | Apache-2.0 | 散文技法/场景构造/文风分析/类型craft（引用层） |
| `creative-writing-modes` | haowjy/creative-writing-skills | Apache-2.0 | 落笔的生产模式（起草/修订/桥接/润色） |

这些技能以「辅助/诊断」层接入，与墨阁自有的 `batch-write` / `stitch-review` / `ledger-check` / `style-archive` / `brainstorm` / `character-keeper` 管线并存；文件协议（`bible/` 九类、`chapters/.chNNN/` 版本集、frontmatter 键）仍以墨阁 `AGENTS.md` 为唯一事实来源，第三方技能不得覆盖。

## 本机全局安装（不随仓库分发）

| 技能 | 来源仓库 | 许可证 | 落点 |
|---|---|---|---|
| `webnovel-writing` | tomsawyerhu/chinese-webnovel-skill | 未声明 | `<moke home>/skills/webnovel-writing/` |

该仓库未附许可证文件，因此**不纳入本仓库分发**，仅在本机全局安装供中文网文写作参考。若上游补充许可证，可重新评估纳入内置。

## 评估未安装

| 仓库 | 许可证 | 未采用原因 |
|---|---|---|
| lingfengqaq/webnovel-writer | GPL-3.0 | 与本项目 MIT 许可证不兼容，直接内嵌有传染风险 |
| danjdewhurst/story-skills | MIT | 自带 `story` CLI 与独立目录协议，与墨阁工作区协议重叠；按需再评估 |
| jwynia/agent-skills | 未声明 | 无许可证，不引入 |

## 架构借鉴（无代码引入）

`lingfengqaq/webnovel-writer`（GPL-3.0）**未引入任何代码/文本**；其公开设计中「可验证的一致性机制」启发了以下**原生重写**（位于 `internal/novel/`，与本项目其余代码同许可）：

| 墨阁原生实现 | 借鉴的设计思想 | 说明 |
|---|---|---|
| `prose.go`（确定性行文扫描） | webnovel-writer 的 Anti-AI 规范与「章内即时检查」 | 占位符残留 / 万能副词堆砌 / 情绪贴标签 / 套话微表情——从"写时预防"升级为"机器可查"，接入 /health 与审校回合 |
| `pulse.go`（跨章疲软检测） | webnovel-writer 的 `strand_tracker` 三线交织 | 连续 N 章无新增元素/伏笔回收 → 确定性命中；无需 SQLite，纯派生 |
| `ledger.go` 情节线断线告警 | 同上（情节线长时间失踪预警） | 复用既有 bible/plotlines 与账本体系，新增第 5 类告警 + `max_gap_chapters` 预算字段 |

设计思想借鉴（而非代码）：把「一致性」从提示词里的软约束，变成引擎可确定性复查的硬信号——与本项目既有的账本告警/健康体检体系一脉相承。

## 归属与合规

- MIT / Apache-2.0 技能保留原始 `SKILL.md` 及其 `references/`、`resources/` 目录与版权头，未删改许可证声明。
- 分发本模板时，上述归属信息应一并保留。
- 本目录不含任何 GPL 代码或文本副本。
