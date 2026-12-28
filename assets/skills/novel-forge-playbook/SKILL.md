---
name: novel-forge-playbook
description: 墨阁小说工坊的完整作业流程：从一句话点子到完本——立项、蓝图（总纲/章位表/世界设定与地图）、章纲、写章、审校、返修、定稿、设定回写、体检、导出；三种创作方式（全自动/审核式/共写）下各自怎么走，以及每一步被拦住时怎么办。
whenToUse: 用户想写小说（哪怕只有一个念头）、续写章节、改设定或地图、处理「等你确认」的事、检查书稿一致性、导出成书，或问到墨阁工作区里某个文件该怎么用时。
---

# 墨阁小说工坊 · 作业流程

一本书 = 一个目录。**磁盘是唯一事实来源**：没落盘就没有完成。

## 一、先看走到哪了

任何时候不确定，先调用 `novel_state`（省略 book = 当前目录或最近一本书）。它告诉你：

- **阶段**：点子 → 立项 → 蓝图 → 连载 → 完本；
- 地基齐不齐：故事核、总纲、章位表、世界设定；
- 有没有**等作者确认**的事；
- 体检有没有必须修的问题；
- **下一步该调用哪个工具**（照着做即可）。

## 二、五个阶段

| 阶段 | 产物 | 工具 |
|---|---|---|
| 点子 | `outline/seed.md`（作者原话，不改写） | `novel_scaffold({ premise })` |
| 立项 | `outline/idea.md`（故事核：一句话故事、主题、主角、想要什么、阻碍、赌注、结局基调） | `novel_ideate` |
| 蓝图 | `outline/master.md` 总纲、`outline/arc.md` 章位表、`bible/` 十类设定卡、`bible/map/` 地图 | `novel_outline({ action: "build" })`，或直接 `novel_autopilot` |
| 连载 | `chapters/.chNNN/`、`outline/rolling.md`、`outline/story-so-far.md` | `novel_autopilot` |
| 完本 | 全部章定稿，`book.toml` 标记 `stage = "done"` | `novel_health` → `novel_export`（md 留档 / txt 发人 / epub 进阅读器） |

**章位表**是全书的地图：全书分几段、每段写到哪、必须发生什么、要回收什么。规划章纲时按它走；
写到最后一段，规划器会被要求「只收不放」——回收所有伏笔、走向结局。全书目标章数写完就完本，不会无限写下去。

## 三、三种创作方式

建书时用 `mode` 选，之后用 `novel_mode` 改。

- **auto 全自动**：重复调用 `novel_autopilot({ chapters: 3 })` 直到返回「全书完本」。立项时替作者做的决定记在 `idea.md` 的「替你做的假设」里，记得念给作者听。
- **review 审核式**：流水线走到关口会停下来登记一条「待确认」——立项方向、蓝图、世界设定、每批章纲、每章定稿、重大设定变更（死亡 / 领土易主 / 改换阵营）。
- **cowrite 共写**：正文由作者写。墨阁排章纲、审校、核对设定。拿到作者的稿子后 `novel_write({ chapter, text })` 保存，再往下走。

### `novel_autopilot` 的三种返回

- **正常推进**：再调用一次继续。
- **⏸ 等作者确认**：把内容拿给作者看（`novel_approve({ action: "list" })` 有文件位置）。作者表态后：
  - 同意 → `novel_approve({ id, action: "approve" })`
  - 要改 → `novel_approve({ id, action: "reject", note: "作者的原话" })`，再调用 `novel_autopilot`，它会按意见重做后再来问
  - 作者自己改了文件 → 直接 approve
  - **不要替作者点头。** 他没表态就停在这里。
- **⛔ 被拦住**：按返回的原因处理后重跑。已完成的步骤不会重做，已写好的稿子都在。

## 四、立项（作者想参与时）

```
novel_ideate({ action: "questions" })                     # 读点子，问 3–5 个带选项的问题
novel_ideate({ action: "answer", answers: '{"q1":"…"}' }) # 记下作者的回答（他说「你定」就 skipped: true）
novel_ideate({ action: "directions" })                    # 三个差别明显的方向
novel_ideate({ action: "choose", pick: "b", note: "…" })  # 生成故事核
```

- 问题和方向**原样**拿给作者，不要替他选。
- 作者说「都不对」：再调一次 `directions` 并带上 `instruction`；或省略 `pick`，把他想要的写进 `note`。
- 作者说「你全权决定」：`novel_ideate({ action: "auto" })`。

## 五、世界设定与地图

十类设定卡在 `bible/` 下：人物 characters、势力 factions（国家 / 门派 / 公司 / 家族都算）、地点 locations、物品 items、
力量体系 power、世界观 worldview、时间线 timeline、关系 relationships、伏笔 foreshadowings、情节线 plotlines。

- 地点卡 `type: region` 是地图上的一块**板块**（领土），其余地点是板块里的**据点**（`parent` 指向所在板块）。
- 板块的 `adjacent` 写「挨着谁 | 怎么通 | 走多久」，地图据此排布；`faction` 是归属，决定板块的颜色。
- 地图是从卡片算出来的（`bible/map/map.svg`）：改卡之后它会跟着变，不要手改地图文件。

```
novel_world({ action: "build" })                 # 三轮生成整套设定并画地图（已有的不重做）
novel_bible({ action: "list" | "get" | "upsert" })
novel_world({ action: "route", from, to })       # 两地怎么走、要多久——写赶路、行军之前先查
novel_world({ action: "facts" })                 # 最近写回设定的变更
novel_world({ action: "undo", id })              # 回写记错了就撤销
```

每章定稿后，墨阁会把正文里发生的变化写回设定卡：谁到了哪、东西在谁手里、哪块地盘换了主人；
人物卡的「言行史」追加一行。所以设定是活的，写到后面不会忘了前面。

## 六、分步控制（作者要盯着每一章时）

```
novel_plan({ from: 1, to: 5 })      # 章纲
novel_write({ chapter: 1 })         # 写草稿（存成新版本，旧版本不丢）
novel_review({ chapter: 1 })        # 五维审校
novel_revise({ chapter: 1 })        # 审校不过：按清单在原稿上修（不重写、不缩水）
novel_finalize({ chapter: 1 })      # 定稿 + 回写设定
```

## 七、门禁（不可绕过，除非 force）

| 门 | 判据 | 拦住时怎么办 |
|---|---|---|
| 行文硬门 | 无占位符、无工作记忆编号、无禁写内容 | `novel_revise({ chapter })`，它会一并修掉 |
| 字数硬门 | 新书默认每章至少达到本章目标的 85%（`book.toml` 的 `tuning.min_words_ratio` 可调；0 关闭） | 短初稿会自动补一次；仍短就 `novel_revise({ chapter })`。作者想写短章：`novel_tune({ minWordsRatio: "0.7" })` 或传 `"0"` 关闭硬门（85% 的整书提醒仍在） |
| 审校门 | **这一版**被审校过，且没有不通过项 | 没审过或稿子改过 → `novel_review`；审校不过 → `novel_revise` |
| 章纲门 | 这一章有章纲 | `novel_plan`，或作者自己写时会自动补一份最简章纲 |

两条容易踩的规矩：

- **审校报告只对它审过的那一版有效。** 稿子改过（重写、返修、作者手改）之后必须重审，否则定稿会被拦。
- **审校调用失败 ≠ 审校通过。** 没有报告就不定稿；重跑一次即可。

## 八、作者微调

- **转向**：`novel_tune({ steer: "让顾九提前暴露" })`——下一批章纲会采纳。
- **改文风 / 字数 / 章数**：`novel_tune({ style, chapterWords, targetChapters, batchSize })`。改了章数后建议 `novel_outline({ action: "arc" })` 重排章位表。
- **字数硬门 / 节奏**：`novel_tune({ minWordsRatio: "0.7" })` 调本书的每章字数下限（目标字数的比例，0–0.99）；传 `"0"` 关闭硬门。写手温度 `temperature`、万能副词预算 `adverbBudget` 也可用 `novel_tune` 调。
- **改设定**：`novel_bible({ action: "upsert", kind, id, fields })`，只改给出的字段。
- **改总纲 / 章位表**：`novel_outline({ action: "master" | "arc", instruction })`，或直接改文件。
- **重写一章**：`novel_write({ chapter: N, instruction: "把结尾改成她当场拒绝" })`。
- **在原稿上改**：`novel_revise({ chapter: N, instruction: "…" })`。已定稿的章也可以。
- **调用上限**：`novel_mode({ maxCalls: 300 })`，到了会停下等作者决定。

## 九、文件约定

- `outline/`：`seed.md` 点子原话；`idea.md` 故事核；`master.md` 总纲；`arc.md` 章位表；`chapters/batch-NNN.md` 批次卡；
  `rolling.md` 近批摘要；`story-so-far.md` 全书前情（每批追加，只增不改）；`steer.md` 转向要求。
- `bible/`：十类设定卡（id 前缀 char. / fac. / loc. / item. / power. / world. / tl. / rel. / fs. / plot.）；`bible/map/` 地图。
- `chapters/.chNNN/`：`outline.md` 章纲、`vN-*.md` 各个版本、`main.md` 定稿、`meta.toml` 状态。
- `ledger/`：`review-*.md` 审校报告、`pending.json` 待确认箱、`facts.jsonl` 设定变更日志、`usage.jsonl` 模型用量、`jobs/` 面板任务日志、`expand.jsonl` 短稿补足日志（beforeWords / afterWords / adopted / reason / ms）。
- `.snapshots/`：重做蓝图或设定之前自动留的快照；被删除的设定卡也在这里。
- `export/`：导出成品。

## 十、常见追问

- 「为什么不能定稿？」→ `novel_finalize` 返回的原因每条都指向具体修法。
- 「为什么这章读起来像 AI 写的？」→ 读 `prose-mechanics` 与 `avoid-ai-writing`，再 `novel_tune({ style })` 把文风写具体。
- 「伏笔忘了收？」→ `novel_health` 会点名超期的伏笔；进入最后一段时规划器也会被要求全部回收。
- 「他怎么一章之内从北境到了南海？」→ `novel_health` 的设定连续性会提醒；写之前用 `novel_world route` 查路程。
- 「提示这本书正被另一个任务使用」→ 面板和对话共用一把书锁，同一本书同时只跑一条流水线；等那边结束再来。
