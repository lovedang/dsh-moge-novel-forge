# 墨阁 · 小说工坊（dsh-moge-novel-forge）

DeepSeek Harness（DSH）插件：把小说创作做成一个可见的工作区——书架与单书工作台、点子与蓝图、章纲、写章 / 审校 / 返修 / 定稿、设定与地图、体检、导出和实时正文预览。作者可以自己推进，也可以让墨阁调用当前会话的模型自动连载。

> 发布名：`dsh-moge-novel-forge`（npm 上的 `dsh-novel-forge` 是另一位作者的插件，本包与之无关联）。  
> 当前版本：`0.74.5` · 许可证：MIT · 宿主：DSH `^0.4.0-rc.1`。

## 架构与数据流（先看这里）

插件自身的功能模块、读写边界与章节状态流都有按源码绘制的架构图：

- **Markdown 详版（含 Mermaid）**：[docs/publishing/README.md](https://github.com/lovedang/dsh-moge-novel-forge/blob/main/docs/publishing/README.md)
- **可交互视觉版**：[docs/publishing/index.html](https://github.com/lovedang/dsh-moge-novel-forge/blob/main/docs/publishing/index.html)（仓库内下载后用浏览器打开即可）— 纸本 / 夜色主题、侧边目录、命令一键复制、界面导览；纯离线单页。
- 源码生成脚本：[scripts/build-publish-guide.mjs](https://github.com/lovedang/dsh-moge-novel-forge/blob/main/scripts/build-publish-guide.mjs)

![墨阁 · 小说工坊：功能模块与底层数据流](https://raw.githubusercontent.com/lovedang/dsh-moge-novel-forge/main/docs/publishing/assets/plugin-architecture-flow.svg)

![写章 → 审校 → 定稿 → 回写：真实数据产物](https://raw.githubusercontent.com/lovedang/dsh-moge-novel-forge/main/docs/publishing/assets/plugin-chapter-lifecycle-flow.svg)

发布链路另见 [Git 源版图](https://github.com/lovedang/dsh-moge-novel-forge/blob/main/docs/publishing/assets/git-publish-flow.svg) 与 [npm 发行图](https://github.com/lovedang/dsh-moge-novel-forge/blob/main/docs/publishing/assets/npm-publish-flow.svg)。

## 功能

- **一个工作台与可靠的书架管理**：左栏「墨 · 小说工坊」进入面板；书架管理多本书，书页包含概览、章页（阅读 / 编辑 / 版本对比）、蓝图（故事核、总纲、章位表、设定、地图、记事）和设置。**书架删除整本书走回收站**：移除前先校验书名、书锁和运行中任务，整本目录移入 `novels/.trash/`；可在书架「回收站」恢复原路径，或再次确认书名后彻底删除。卡片改为「主按钮 + 独立菜单按钮」，标题给「⋯」留位、归档徽标回到正常排版流，窄屏自动收缩。**批量操作**：「批量管理」下可多选 / 全选 / 清空书架上的书，批量归档、取消归档或移入回收站（任一预检失败整批不动）；回收站里也能全选后批量恢复或批量彻底删除 / 清除残留记录。
- **推荐 + 自定义篇幅与字数门**：短篇 / 中篇 / 长篇或自定义章数、每章字数、目标总字数；标准 / 宽松 / 严格或自定义下限、理想上限、硬上限。**超过硬上限会被行文扫描拦在定稿前**（`skipReview` 不豁免），只有显式 `force` 才能定稿并记入 `ledger/forced.jsonl`。旧书没有新字段时按 legacy 规则读取，不追溯修改。
- **推荐、写作、审校与定稿闭环**：点子 / 立项向导 → 总纲 / 章位表 / 世界设定 → 章纲 → 写手 → 审校 → 定向返修 → 定稿 → 定稿后回写与下一章上下文。也支持审核式（关口等作者确认）和共写（作者自己写正文）。
- **实时正文预览**：写章、修复、返修、补足、精简时，章页、运行抽屉和运行页显示「正在写第 N 章 · 初稿 / 修复稿 / 返修稿 / 补足稿 / 精简稿」及递增正文、字数、重试标识与跟随开关。预览只存在运行内存，不进入事件日志、版本、上下文或导出；完成时才落成章节版本。
- **作者可控**：审核式关口、待确认箱、强制 / 跳过审校需显式操作、运行可取消、每本书一把锁、并发上限、自动草稿与版本不丢。设置页改动前会显示「保存后会影响什么」预览。
- **导出**：Markdown / TXT / EPUB；书稿数据都在工作区的 `novels/` 下，可自行备份。

## 安装

需要 DeepSeek Harness `^0.4.0-rc.1`（本项目在 DSH `0.4.0-rc.1` 上通过宿主契约自检）。`--profile` 使用你实际使用的 profile 名（桌面端常见 `desktop`，Web 端常见 `web`）。

发布到 npm 后：

```powershell
dsh plugin --profile <你的 profile> add dsh-moge-novel-forge@0.74.5
```

从 GitHub 源码安装：

```powershell
dsh plugin --profile <你的 profile> add github:lovedang/dsh-moge-novel-forge
```

安装 / 启用后按 DSH 的提示重载插件；在侧边栏打开「墨 · 小说工坊」。

## 快速上手

1. 把它作为工作区或子目录打开后，在左侧栏点「墨 · 小说工坊」。
2. 在书架点「写下第一个点子」，输入一句话；或让 Agent 用 `novel_scaffold({ premise })` 建书。
3. 审核式：按「下一步」走立项 / 蓝图 / 章纲 / 定稿等关口；全自动：创建后由 `novel_autopilot` 推进（每次 1–3 章，到预算或上限会停）。
4. 写章时在章页或运行面板看实时正文；完成后可阅读、编辑、审校、返修、定稿。

## 给 Agent 的工具与命令

**20 个 `novel_*` 工具**：

`novel_scaffold`、`novel_list`、`novel_state`、`novel_ideate`、`novel_outline`、`novel_bible`、`novel_world`、`novel_mode`、`novel_approve`、`novel_plan`、`novel_write`、`novel_review`、`novel_finalize`、`novel_autopilot`、`novel_revise`、`novel_health`、`novel_read`、`novel_character`、`novel_export`、`novel_tune`。

**5 个斜杠命令**：`/novel`、`/novel-health`、`/novel-export`、`/novel-books`、`/novel-tune`。

**14 个随包技能（工艺方法，按需加载）**：`novel-forge-playbook`、`batch-write`、`stitch-review`、`ledger-check`、`character-keeper`、`style-archive`、`brainstorm`、`avoid-ai-writing`、`creative-writing-craft`、`creative-writing-modes`、`llm-writing`、`prose-mechanics`、`story-structure`、`writing-principles`。

## 配置

主机侧默认值在 `cordis.patch.yml`，包括书根目录（默认 `<工作区>/novels`）、默认字数 / 章数、单次最多写几章、自动返修开关 / 轮数、并发上限、模型与温度等。更细的设置在书页「设置」或 `book.toml` 的 `[tuning]` 中按书覆盖。

常用每书配置：`target_words`、`chapter_words`、`target_chapters`、`[tuning].min_words_ratio` / `aim_max_ratio` / `max_words_ratio`（详见 `docs/GUIDE.md` 与书内设置页）。

## 数据与隐私

- 书稿、设定、章纲、审校报告、运行记录与导出都写在你指定的工作区书目录（默认 `novels/`）；部署时请按你的数据策略管理这些文件。
- 写作、审校、摘要等通过 **DSH 当前配置的模型提供方**调用模型，受你的 DSH 模型 / 凭据配置约束；本插件不内置 API Key，也不收集遥测数据。
- 参考素材仅作只读快照，不会自动写进设定或正文；角色行为、提案采纳等需要作者确认或显式动作。

## 验证与已知边界

- 本发布快照的离线验证：21 套测试 **1606/1606** 通过（含书架回收站、批量归档/删除/恢复/彻底删除与界面数据流测试）；`scripts/compat-check.mjs` 针对 DSH `0.4.0-rc.1` 的 6 条宿主契约通过；主工作区 108 个 JS/MJS 文件语法检查通过。测试不调用真实付费模型。
- 已覆盖的是确定性流程、假流模型 / 假 fetch、面板路由与磁盘读写，以及纯策略 / 隐私 / 安全边界；**未在真实付费模型上验证长篇完本质量**。真实模型效果取决于所用模型、预算与提示词，不能由离线回归保证。
- 真实带认证的 DSH 面板视觉验收（窄屏、滚动、键盘焦点等）尚未作为发布门禁；你安装后请按自己的主题与窗口尺寸检查。
- 尚未纳入本版本的历史数据流项：纯 `style` 用途参考素材仍不进入上下文、`reference_adopt` 只生成提案、`FACT_STALE` 只在体检告警而不自动重算；详见 `docs/contracts/DATAFLOW-MATRIX.md`。
- 当前只提供书级字数策略，没有单章覆盖阈值 UI；策略不保证模型一次写进理想区间。修改章数 / 字数 / 阈值前请留意设置页的影响预览和章位表重排提示。

## 开发与测试

仓库不需要安装第三方运行依赖（Node 20+，Windows PowerShell 已验证）。在仓库根目录：

```powershell
node scripts/compat-check.mjs
node scripts/policy-test.mjs
node scripts/scale-test.mjs
node scripts/contract-test.mjs
node scripts/ui-dataflow-test.mjs
```

完整回归项列表与最近摘要见 `docs/TESTING.md`（发布前准备生成）或 `scripts/`；本包的离线测试全部是本地假模型 / 临时目录，不会发起真实模型请求。

## 许可与署名

- 本插件代码采用 [MIT License](LICENSE)。
- `assets/skills/` 内含改编或引入的社区技能，其来源与各自许可证见 [assets/SKILLS-ATTRIBUTION.md](assets/SKILLS-ATTRIBUTION.md) 与 [NOTICE.md](NOTICE.md)。
- 上游「墨阁」小说工作区模板为 MIT License；具体署名见 `NOTICE.md`。

---

### English summary

`dsh-moge-novel-forge` brings a complete novel-writing workspace into DeepSeek Harness (DSH): a bookshelf and per-book desk for ideation, outlines, chapter planning, drafting, review, revision, finalization, setting cards, maps, health checks, export (Markdown / TXT / EPUB), and live model-output preview during chapter generation. It exposes 20 `novel_*` tools, 5 `/novel*` commands, and 14 bundled craft skills. Length limits are configurable per book, with a deterministic hard-upper-bound gate at finalization. Requires DSH `^0.4.0-rc.1`; licensed MIT. Automated checks cover deterministic workflows with fake models and host contracts; real-model long-form quality and authenticated visual UAT are not guaranteed by this release.
