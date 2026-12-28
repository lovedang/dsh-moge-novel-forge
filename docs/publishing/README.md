# 墨阁 · 小说工坊：真实模块数据流与发布架构

> 源码对应：`dsh-moge-novel-forge@0.74.3`（2026-12-28）  
> 可交互视觉版：[`docs/publishing/index.html`](index.html)（浏览器直接打开；纸本 / 夜色主题、命令复制、界面示意导览）  
> 图： [整体模块 SVG](assets/plugin-architecture-flow.svg) · [章节生命周期 SVG](assets/plugin-chapter-lifecycle-flow.svg) · [Git 发布 SVG](assets/git-publish-flow.svg) · [npm 发布 SVG](assets/npm-publish-flow.svg)

这页先把**插件自身的功能模块与真实数据流**画清楚，再看它如何被送去 Git / npm / DSH 社区。发布链只是底座，不是插件主体。

---

## 1. 整体模块：入口只做发起，Forge 负责编排，书盘是唯一事实源

<img src="assets/plugin-architecture-flow.svg" alt="插件功能模块与底层数据流架构图" width="100%">

图里的每一层都对应实际源码：

| 层 | 实际文件 / 方法 | 真实职责 | 读写去向 |
|---|---|---|---|
| DSH 宿主边界 | `index.js apply(ctx)`；`ctx.tools / skills / commands / systemPrompt / webServer / llm / workingDirectory / agentDefaultModel` | 装配插件；`createLlm(ctx)`、`new Forge({ ctx, llm })`；注册 20 个工具、5 个斜杠命令、14 个技能、面板路由和系统提示 | 模型 HTTP 由宿主 `ctx.llm.stream` 完成；插件不另起 provider |
| 作者界面 | `client/client.js` | 书架 / 书工作台 / 章页 / 蓝图 / 设置 / 运行观测；`LiveOutput`、`RunDrawer`、保存前影响预览 | fetch `/api/novel-forge/*`；650ms 轮询 `/run` 取运行详情 |
| 面板 API | `lib/panel.js` 的 `registerPanel`、`createBook`、`updateBook`、`stateOf` 等 | 把作者动作转成 JSON / 文件操作：创建书、改书、编辑章纲 / 设定 / 正文、运行动作、导出、健康检查；返回 `state` | 调 `forge.*`、`RunManager`；直接读 `collectBook`；写经 Forge 或 `writeBookMeta` / `writeTextAtomic` |
| Agent 入口 | `lib/tools.js`（20 个 `novel_*`）、`lib/commands.js`（5 个 `/novel*`） | 模型工具与作者快操作，参数校验后进入同一套 Forge 方法 | 不维护独立数据存储；结果文本返回模型 / 作者；共享 `withBookLock` |
| 工艺技能 | `lib/skills.js`、`assets/skills/*/SKILL.md`（14 个） | 把写作 / 审校 / 结构方法注册给宿主，按需进入模型上下文 | 只读指导，不直接读写书盘 |
| 编排层 | `lib/pipeline.js` 的 `Forge` + `foundationMethods` / `worldMethods` / `memoryMethods` mixins | 唯一业务编排器：立项 / 蓝图 / 规划 / 写章 / 审校 / 返修 / 定稿 / 回写 / 健康检查 / 导出 | 组织上下文、调模型、跑门禁、写书盘；同书写入用 `withBookLock` 串行 |
| 上下文装配 | `lib/context.js` `buildContextPack` / `buildRevisionReference`；`lib/context-bus.js` `assembleContext`、`manifestFromPack`、`recordContextManifest` | 把章纲、事实、canon、角色视界、参演 brief、前章信号、关联章节、滚动摘要、参考证据按 profile / pinned / 预算装配 | 读 `book.toml` / outline / bible / chapters / ledger；把来源版本、块哈希、截断记录写入 `ledger/context/` |
| 提示词与规则 | `lib/prompts.js`、`lib/prompts-foundation.js`、`lib/prompts-world.js`；`length-policy.js`、`prose.js`、`gates.js`、`review-freshness.js` | 产出 writer / planner / reviewer / revise / summary 等 system+user；`resolveLengthPolicy(meta)` 产出本书字数门，`scanProse` / `finalizeGuard` 做确定性检查 | 纯函数为主；规则来自 `book.toml [tuning]`，不直接写盘 |
| 模型适配 | `lib/llm.js` `createLlm` | 包住 `ctx.llm.stream`，提供 `complete` / `completeJson`；按次生成 `attemptId`，发 `llm-start / llm-progress / llm-end / llm-live`；记录 usage | `index.js` 的 usage hook → `ledger/usage.jsonl` + Forge 内存计数；不写章节版本 |
| 运行观测 | `lib/runs.js` `RunManager` | 事件 `seq` / `steps` / 节流快照 → `ledger/runs/<id>.json`；`run.live` 是内存里的实时正文 / 字数预览 | `GET /run` 可带 `live`；`/runs`、落盘快照不带；`finish` 清空 live |
| 专题模块 | `world.js` / `world-epoch.js` / `map.js` / `foundation.js` / `beats.js` / `narrative.js` / `canon.js` / `minds.js` / `performance.js` / `retrieval.js` / `references.js` / `series.js` / `memory.js` / `signals.js` / `proposals.js` / `ai.js` / `ai-cards.js` / `export.js` / `epub.js` / `zip.js` / `quality.js` / `find.js` / `maintenance.js` | 世界卡与地图、蓝图、章拍、证据链、正史快照、角色心智、角色参演、参考证据、系列正史、定稿回写、审校信号、提案、AI 辅助、导出等 | 由 Forge 按阶段调用；数据落在同一 `book.toml` / `outline/` / `bible/` / `chapters/` / `ledger/` / `references/` / `.series/` / `export/` |

### 1.1 读路径（书盘 → 上下文 → 提示词 → 模型）

```mermaid
flowchart LR
  UI["client/client.js<br/>作者工作台 / LiveOutput"] --> API["lib/panel.js<br/>/api/novel-forge/*"]
  TOOLS["lib/tools.js + lib/commands.js<br/>20 个 novel_* 工具 / 5 个命令"] --> FORGE
  API --> FORGE["Forge · lib/pipeline.js<br/>唯一编排器 + withBookLock"]
  FORGE --> CTX["context.js / context-bus.js<br/>collectBook → buildContextPack → assembleContext"]
  CTX --> PROMPT["prompts*.js + length-policy / rules<br/>profile：write / review / revise / plan / summary"]
  PROMPT --> LLM["lib/llm.js<br/>ctx.llm.stream → complete / completeJson"]
  LLM --> RUNS["lib/runs.js · RunManager<br/>事件 / 快照 / 瞬态 run.live"]
  RUNS -. "/run 650ms 轮询" .-> UI
  SKILLS["assets/skills 14 个 SKILL.md<br/>host skills 按需加载"] -. "工艺指导进入上下文" .-> PROMPT
  LLM -. "usage hook → ledger/usage.jsonl" .-> LEDGER[("书工作区")]
```

- `collectBook()`（`lib/book.js`）汇总 `book.toml`、蓝图、bible、章节版本集、批次卡与账本；没有写入磁盘的状态，下一次读路径看不到。
- `lib/context-bus.js` 的每个阶段 profile（如 `write` 固定 `outline/minds/style/rules`，`review` 固定 `outline/facts/minds/rules/draft`）决定哪些块必保、如何选角、预算与截断。
- 所有来源版本（章纲、bible、facts、mindsThrough、style、signals、draft hash、rules、world epoch 等）写入 `ledger/context/<id>.json` 与其 `latest-*` 指针，供追溯。

### 1.2 写路径（Forge → 原子写 → 下次读取）

- 用 `lib/util.js` 的 `writeTextAtomic` / `appendFile`；策略与元信息走 `writeBookMeta`（白名单 + 未知字段保留）。
- 章节：`chapters/.chNNN/vN-writer.md`、`vN-fix.md`、`vN-author.md`、`outline.md`、`meta.toml`、`main.md`。
- 蓝图与摘要：`outline/seed.md`、`idea.md`、`master.md`、`arc.md`、`chapters/batch-NNN.md`、`rolling.md`、`rolling-volume.md`、`story-so-far.md`。
- 设定：`bible/` 十类卡片、`bible/map/`、`ledger/facts.jsonl`、`ledger/canon.json`、`ledger/world-epoch.json`。
- 账本：`ledger/review-chNNN-*.md`、`review-chNNN.latest.json`、`signals/chNNN.json`、`character-minds/`、`performance/`、`maintenance.json`、`forced.jsonl`、`usage.jsonl`、`runs/`、`context/`、`pending.json`、`proposals/`。
- 参考与项目：`references/`（只读快照）、`.series/`（系列配置 / 发布 revision）。

### 1.3 三条重要边界

1. **实时预览不是正文**：`llm-live` → `run.live`（节流、末尾最多 256K 字符、仅内存）不进入 events / seq / 落盘 / 版本 / 上下文 / 导出；完整返回、规范化、修复与门禁后才生成 `vN-*.md`。
2. **参考证据不进正史**：`references/` 是只读快照，`reference_adopt` 仍是待确认提案；不会自动写设定或正文。
3. **策略唯一来源**：`length-policy.js` 的 `resolveLengthPolicy(meta)` 只读 `book.toml [tuning]`；`rules` 供 `scanProse`、写后修、返修与 `finalizeGuard` 共用。旧书没有新字段时保持 legacy（warn 1.35、硬门关闭），新书默认标准 85/115/135。

---

## 2. 一章的真实生命周期：从写章到下一章上下文

<img src="assets/plugin-chapter-lifecycle-flow.svg" alt="章节生命周期真实数据流架构图" width="100%">

```mermaid
flowchart LR
  WS[("书工作区<br/>book.toml · outline/ · bible/ · chapters/ · ledger/")]
  W1["writeChapter<br/>collectBook → buildContextPack<br/>prompts + rules → llm.complete"]
  V["chapters/.chNNN/<br/>vN-writer.md + meta.toml word_target"]
  SCAN["scanProse + length-policy<br/>TOO_SHORT_TARGET block / TOO_LONG warn|block"]
  FIX["repair / compress / expand<br/>采用条件：非空 · 无新 block · 预期变化 · ≤ trigger"]
  REV["reviewChapter<br/>llm.completeJson → normalizeReview"]
  RPT["ledger/review-chNNN-*.md<br/>review-chNNN.latest.json<br/>ledger/signals/chNNN.json"]
  FIXV["reviseChapter / rewriteChapter<br/>vN-fix.md → 再 review / autoFinalize"]
  FG["finalizeGuard<br/>review-freshness · scanProse · 章纲/接缝/叙事不变量"]
  MAIN["chapters/.chNNN/main.md<br/>meta.toml status=final<br/>force → ledger/forced.jsonl"]
  MEM["afterFinalize / writeBackFacts<br/>ledger/facts.jsonl · canon.json<br/>character-minds/ · coverage"]
  SUM["writeRolling / appendStorySoFar<br/>outline/rolling.md<br/>outline/story-so-far.md<br/>outline/rolling-volume.md"]
  NEXT["writeChapter n+1<br/>重新 collectBook → buildContextPack"]

  WS --> W1 --> V --> SCAN
  SCAN -->|"通过或只有 warn"| REV
  SCAN -->|"其他硬伤 / 超长 / 可补短稿"| FIX -->|"采用则写回新版本"| V
  V --> REV --> RPT
  RPT -->|"问题清单"| FIXV -->|"新版本"| SCAN
  RPT --> FG
  FG -->|"pass 或显式 force"| MAIN --> MEM --> SUM --> NEXT
  FG -.->|"needsReview / reasons：不写 main.md"| REV
  NEXT -.-> WS
```

### 2.1 各步真实产物（以 `lib/pipeline.js` / `lib/memory.js` 为准）

| 阶段 | 关键调用 / 真实输入 | 写出的数据 | 被谁消费 |
|---|---|---|---|
| 取数与装配 | `collectBook`、`loadMindBrief`、`readFacts`、`renderCanonBlock`、`retrieveRelatedChapters`、`topSignalsForNext`、`buildContextPack`、`manifestFromPack` | `ledger/context/<manifestId>.json` 与 latest 指针（块哈希、来源版本、cast、截断） | 可追溯本次模型调用用了哪些版本 |
| 写作与修整 | `llm.complete(writer prompt)`、`normalizeChapterText`、`scanProse`、`repair / compress / expand` | `vN-writer.md`、`vN-fix.md`、`vN-author.md`、`meta.toml word_target`；补足/压缩拒绝原因留运行历史 | 审校读候选版本；返修读最新版本；定稿 `pickVersion` |
| 审校 | `llm.completeJson(review prompt)`、`narrativeFindings`；报告绑定 `text_hash / outline_hash / reviewer_version / reviewer_model / reviewer_target / world_epoch` | `ledger/review-chNNN-<ts>.md`、`review-chNNN.latest.json`、`ledger/signals/chNNN.json` | `finalizeGuard` 的 `reviewFreshness`；`reviseChapter` 的问题清单；下一章 `topSignalsForNext` |
| 返修 / 重写 | `reviseChapter` 读取最新报告 issues + 当前正文；`rewriteChapter` 按本章章纲重写 | 新版本 `vN-fix.md`；版本追加，旧稿不丢 | 再扫描/再审校；`autoFinalize` 可接 `finalizeAndRecord` |
| 定稿门 | `readLatestReview`、`reviewFreshness`、`finalizeGuard`（`prose.scanProse`、章纲、接缝、叙事不变量、审校要求） | `main.md`、`meta.toml`（status=final、current、versions[]、word_count、word_target）；`force` 写 `ledger/forced.jsonl`；`writeBackAppearances` / `refreshMatrix` / `refreshBatchStatus` | 面板 / 状态 / 下一阶段；`ensureMaintenance(mainHash)` 登记后续维护 |
| 定稿后回写 | `afterFinalize`、`ensureMaintenance`、`writeBackFacts`（LLM facts+JSON）、`applyMindObservations`、`writeCanonSnapshot` | `ledger/facts.jsonl`、`ledger/canon.json`、`ledger/character-minds/`、`mind-coverage.json`、`ledger/maintenance.json` | 下一章 `readFacts` / `buildCanonState` / `loadMindBrief`；角色心智视图 |
| 摘要与状态 | 批末或终章触发 `writeRolling`、`appendStorySoFar`；长书按窗口 `writeRollingVolume`；终章写 `book.toml stage=done` | `outline/rolling.md`、`outline/story-so-far.md`（只追加）、`outline/rolling-volume.md`、`book.toml stage`、`maintenance.json` | 下一章上下文；手改总纲 / 续写 / 导出前情 |
| 自然闭环 | 下一章 `writeChapter(n+1)` 重新 `collectBook → buildContextPack` | 新的 context receipt；新的版本 | 保持跨章事实、角色认知与前情连续 |

### 2.2 四条不变量（图上的门与虚线）

- **审校不是一次性意见**：报告存有 `text_hash`、`outline_hash`、`reviewer_version`、`reviewer_model/target`、`world_epoch`。任何上游变化都由 `lib/review-freshness.js` 判 stale，旧「通过」不能用于新稿。
- **硬字数门同时约束写后与定稿**：`scanProse` 的 `TOO_SHORT_TARGET` block（开启 min 门时）与 `TOO_LONG` block（> hard）进入 `finalizeGuard`；`skipReview` 不豁免确定性门，只有 `force` 可越过并必须留痕。
- **版本是追加式，不被覆盖**：writer / fix / author 都生成新的 `vN-*.md`，`pickVersion` 选候选；`main.md` 只由定稿门在通过（或 force）后写。
- **回写是可恢复的**：`main.md` 落盘前先 `ensureMaintenance(mainHash)`；facts / rolling / volume 任一步失败留 `ledger/maintenance.json` pending，`resumeMaintenance` / 下一次 `finalizeAndRecord` 先补做，不吞错。

---

## 3. Git 与 npm：发布链路（附录）

发布图不是架构主角，但解释「这份源码怎样变成别人可安装的插件」。完整可交互视觉版见 [`index.html`](index.html)。

### 3.1 Git 源版与社区 PR

<img src="assets/git-publish-flow.svg" alt="Git 发布数据流架构图" width="100%">

- 本地：`scripts/prepare-release.mjs` → `release/dsh-moge-novel-forge/`（改名、清本机路径、写 repository / engines、白名单复制）→ `git commit`。
- 实况：`gh repo create` 建了空公开仓库；旧 Git Credential Manager 的 HTTPS push 返回 401。改用 `gh` keyring 的 OAuth 凭据走 GitHub REST：Contents API bootstrap → Git Data API 219 blobs / tree / commit / ref → Contents API 更新纯 MIT LICENSE 与 README；远端回读 `package.json`、topics、license 验证。
- 社区：fork `awesome-dsh-plugin/awesome-dsh-plugin`，分支 `add-dsh-moge-novel-forge` 新增 `data/plugins/lovedang__dsh-moge-novel-forge.yml`，开 [PR #27598](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/27598)。普通 `check` 通过；`Submission gate` 当时唯一失败是仓库年龄 0.0/1 天，按 gate 说明约 24h 自动复检、无需重提或重推。合并后 `dshmarket` 自动从精选列表同步。

### 3.2 npm 发行

<img src="assets/npm-publish-flow.svg" alt="npm 发布数据流架构图" width="100%">

- `package.json.files` 白名单 → `npm pack` → `dsh-moge-novel-forge-0.74.3.tgz`（187 files，约 2.93 MB packed / 4.52 MB unpacked；不含 `scripts/`、`docs/screenshots/`、`novels/`、`.tmp/`、HANDOVER/ROADMAP）。
- `npm login` → `npm publish --access public --registry=https://registry.npmjs.org/` → Registry metadata + `dist.tarball` → 用户 `dsh plugin --profile <profile> add dsh-moge-novel-forge@0.74.3` → `engines.dsh` 匹配、`cordis.patch.yml` 装配、`client` 加载。
- 当前（2026-12-28）：npm 尚未登录 / 尚未发布；社区收录不要求 npm。发布后书稿数据仍在用户本地 `<workspace>/novels/`，不会进入包或注册表。

---

## 4. 可交互界面导览

打开 [`index.html`](index.html) 可以看到：
- 纸本 / 夜色两种主题与侧边书脊目录、响应式手机布局、键盘焦点与减少动效偏好；
- 命令块的「复制」按钮和状态提示；
- 四张界面结构示意（新建一本书、写章实时正文、设置页影响预览、发布操作台）——按实际组件、字段和文案绘制，**不是 DSH 真机截图**；真实带认证面板的截图/像素走查仍未完成。

## 5. 验证与边界

- 离线：20 套测试 **1544/1544**（包含 `ui-dataflow-test` 107、`stream-test` 21、`policy-test` 37、`scale-test` 11、`contract-test` 17 等）；DSH `0.4.0-rc.1` 宿主契约 **6/6**；语法 84 文件通过。发布暂存包目录内同样通过 20 套 1544/1544（暂存目录不含未复制的 tools/，79 个 JS/MJS）。
- 源码级图由 `scripts/build-publish-guide.mjs` 生成；修改模块命名、文件路径、门禁或数据流后应同步更新此文档、图和对应测试。
- 未验证：真实付费模型的长篇完本质量、真实带认证面板的截图和窄屏像素验收、真实长程 Gate A/B。本页的「界面导览」是结构示意而非真机截图。
