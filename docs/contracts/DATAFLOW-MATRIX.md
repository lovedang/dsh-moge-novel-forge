# 墨阁 · 数据流契约矩阵（0.74.3）

> 更新：2026-12-25。目的不是再写一遍功能清单，而是保证每个“界面能设 / 模型能改 / 磁盘能存”的字段都有明确的生产者、落盘、消费方、回显与回归。
> 规则：新增或修改字段必须在本矩阵加行并补对应断言；**UI 能设的，API/工具也要能设；存下去的，必须有人消费；显示的，必须可追溯。**

## 1. 字数策略与规模（0.74.0 已贯通）

| 字段 / 功能 | UI 写入口 | API / 工具 | 校验与构建 | 落盘位置 | 生效解析与消费方 | 回显 / 失败 | 回归断言 |
|---|---|---|---|---|---|---|---|
| `target_chapters` 全书章数 | 建书表单 `create-targetChapters`；设置页 `targetChapters`；可“按目标章数重排章位表” | `POST /create {targetChapters}`、`POST /book {targetChapters}`、`novel_scaffold.targetChapters`、`novel_tune.targetChapters`、`/novel-tune targetChapters=` | 0.74.2 起 `lib/scale-policy.js` 统一校验 1–2000 整数（四舍五入后判界）；显式 0 仍按旧语义=未指定；非数/越界 400/错误，不写盘；`scaffoldBook chapterCount`；否则由 `target_chapters` 或 `round(target_words/chapter_words)` 推算；仍保留既有“章数变化→重排提醒” | `book.toml: target_chapters` | `targetChapters()`；`stageOf` 阶段/总章数；`scaleProfile`；章位表覆盖与收尾；`novel_state`；面板 `state.totalChapters` | 建书/设置/state/书卡总数；改大时完本回到连载，未写章位提醒重排；不静默改已定稿 | `scale-test` 11；`policy-test`；`panel-test` 14.5（建书/改书 2001 拒绝且不写盘）；`e2e-test`（工具/命令越界拒绝）；`ui-dataflow-test` 16 |
| `chapter_words` 每章目标 | 建书表单 `create-chapterWords`；设置页 | `POST /create`、`POST /book`、`novel_scaffold.chapterWords`、`novel_tune.chapterWords`、命令 | 0.74.2 起同一 `scale-policy.js` 校验 1–50000 并圆整；显式 0 兼容旧语义；`scaffoldBook`；`writeChapter` 目标（显式 > 章 meta > 书级）；`wordTargetForVersion` 按版本 | `book.toml: chapter_words`；按版本 `meta.toml: word_target` | `writerUser` 目标绝对字数；`rules(targetWords)`；`scanProse`；`revise` 的 min/aim/hard；UI 字数显示；容量 `narrativeCapacity` | state `chapterWords`；章页/设置显示；保存后下一次写章生效；越界错误“每章字数要在 1–50000 之间”；与总字数不一致只提示不静默改 | `scale-test` 11；`panel-test` 14.5（50001 拒绝）；`e2e-test`（工具/命令 50001 拒绝）；`ui-dataflow-test` 16 |
| `target_words` 目标总字数 | 建书表单 `create-targetWords`；设置页 | 同上 | 0.74.2 起同一 `scale-policy.js` 校验有限正数、圆整；`createBook >0`；建书三值可独立设并保存；不一致时 UI 标出“章数 × 每章字数 = X 字”；“对齐总字数”按钮只做显式动作；非数/负值错误不改盘 | `book.toml: target_words` | `state` 进度分母 / `wordMin`（目标×下限）/ `stage.done` 的“字数未达标”；完本判定用章数不用总字数（保持旧语义） | state `targetWords`、`wordMin`、`wordsMet`；表单不一致提示与对齐按钮；建书本地空值拦截“目标总字数要大于 0。” | `scale-test`；`policy-test`；`panel-test` 14.5（`-1`/`abc` 拒绝）；`e2e-test`（命令 `abc` 拒绝）；`ui-dataflow-test` 16（本地拦截空值） |
| `min_words_ratio` 下限门 | 建书阈值预设/自定义；设置页 `tuning-min-words`；预设按钮 | `POST /create {minWordsRatio|lengthPreset}`、`POST /book {tuning.minWordsRatio}`、`novel_scaffold`、`novel_tune.minWordsRatio`、`/novel-tune minWordsRatio=` | `buildLengthPolicy`：0（关）或 0–0.99；旧接口错误信息保持；`validateLengthPolicy` 拒绝非法 | `book.toml: [tuning].min_words_ratio`（0 时省略） | `resolveLengthPolicy().minGate/minRatio` → `rules.minWordsRatio` → `scanProse` 的 `TOO_SHORT_TARGET(block)`；`writerSystem/writerUser` 下限提示；`revise` 短稿补足；`writeChapter` expand | 设置项/摘要 `字数硬门：85%（本书）`；`state.wordMin/wordsMet`；低于门 block 原因进 `finalizeGuard` / 自动返修 | `policy-test`（边界/旧书）；`panel-test`（0.7/0/非法/恢复）；`ui-dataflow-test` 16；`e2e-test` |
| `aim_max_ratio` 理想上限 | 建书阈值预设/自定义；设置页 `tuning-aim-max` | `POST /create {aimMaxRatio|lengthPreset}`、`POST /book {tuning.aimMaxRatio}`、`novel_scaffold.aimMaxRatio`、`novel_tune.aimMaxRatio`、命令 | `buildLengthPolicy`：1.00–1.50；必须 ≤ hard（hard>0 时严格小于）；无预设匹配即自定义 | `book.toml: [tuning].aim_max_ratio` | `resolveLengthPolicy().aimRatio/warnRatio` → 提示词“理想区间/最多写到哪”；`lengthLimits().aim` → write 后压缩目标/revise 不得超过理想上限/expand 上限；`prose` 在 aim–hard 间 `TOO_LONG(warn)`；无需为旧书自动写 | state `lengthPolicy`、`tuningSettings.aimMaxRatio`；“字数上限：理想 115%…”摘要；非法 400 不改盘 | `policy-test`（自定义/边界/提示词）；`panel-test` 14.5；`e2e-test` 工具/命令；`ui-dataflow-test` 16 |
| `max_words_ratio` 硬上限 | 建书阈值预设/自定义；设置页 `tuning-max-words` | `POST /create {maxWordsRatio|lengthPreset}`、`POST /book {tuning.maxWordsRatio}`、`novel_scaffold.maxWordsRatio`、`novel_tune.maxWordsRatio`、命令 | `buildLengthPolicy`：0（关闭硬门）或 >aim 且 ≤ 2.00；旧书缺字段=关闭；新书标准 1.35 | `book.toml: [tuning].max_words_ratio`（0 也写入以标记显式策略） | `resolveLengthPolicy().hardRatio` → `rules.lengthPolicy` → `scanProse` 超 hard 记 `TOO_LONG(block)`；`finalizeGuard` 拦定稿（`skipReview` 不豁免）；`force` 放行并写 `ledger/forced.jsonl`；`revise` 目标/上限；`lengthLimits().trigger` 控制写后/返修压缩触发 | 摘要“硬上限 135%（拦截）/关闭（只提醒）”；失败原因含“行文红线…硬上限…强制定稿才能越过”；强制留下 `forced.jsonl` | `policy-test`（标准/严格/自定义/hard=0/旧书/force）；`panel-test`；`ui-dataflow-test`；`e2e-test` |
| 策略预设与来源 | 建书/设置页“标准（推荐）/宽松/严格”按钮 + 手改任一比例变自定义 | 同上；`lengthPreset: standard|relaxed|strict|custom` | 预设值写入具体数字；`buildLengthPolicy` 对**原始值 + 两位圆整值各校验一次**（拒绝 0.999 下限、0.996 理想、圆整后 hard==aim 等静默退化）；`matchedPresetId` 仅当数值完全吻合才回显预设名；未知预设报错 | `[tuning].length_preset` + 三数值；自定义时删除预设名；只改旧 `minWordsRatio` 后由 `normalizeStoredPreset` 同步/删除预设名 | `resolveLengthPolicy()` 产出 `source: preset|custom|legacy`、`presetId`、`lengthPolicy`（改写 prompt/scan/revise/UI/state 的唯一口径）；读侧 aim 超 1.50 或损坏回退安全值 | 设置页/state 显示 `来源：推荐预设/自定义/旧书未启用`；预设按钮高亮；未匹配预设时提示“当前未匹配预设（自定义或旧书默认）” | `policy-test` 37（含圆整/坏存储）；`panel-test` 212（含只改下限清预设名/改回恢复）；`e2e-test`；`ui-dataflow-test` 16 |
| 生效策略 | 无直接入口（由上述字段派生） | `GET /state` 返回 `lengthPolicy`（minRatio/minGate/aimRatio/hardRatio/warnRatio/triggerRatio/source/presetId） | `resolveLengthPolicy(meta)` 纯函数；所有模块不再直接读 `LENGTH_POLICY` 常量（除默认回退） | 不额外落盘；从 `book.toml.tuning` 计算 | `prompts.js`、`prose.js`、`pipeline.js rules/revise`、`gates.js`（经 rules）、`tools.js` 描述与返回、`panel.js` state、`client.js` 设置摘要/建书表单 | `state.lengthPolicy` 与 `book.toml` 同源；`config` 默认不再覆盖书级；非法存储值回退为安全默认（不静默毁书） | `policy-test`（legacy/显式/坏值）；`panel-test`；`ui-dataflow-test`；所有旧回归 |
| 建书/更新 API | `POST /create`、`POST /book` | 面板 | `createBook` 统一默认/自定义；`updateBook` 仅在新字段出现时走 `buildLengthPolicy`，旧 `minWordsRatio` 分支保持兼容；只发变更项 | 通过 `scaffoldBook({lengthPolicy})` / `applyPolicyToTuning` 落盘 | 见上 | 成功回 `bookCard` / 刷新 `/state`；失败 `400` 可读原因，不写盘 | `panel-test` 14.5 新增 8 条 |
| 工具与命令 | 对话内 `novel_scaffold` / `novel_tune`；`/novel-tune` | `lib/tools.js` / `lib/commands.js` | 工具与命令共用 `buildLengthPolicy` 校验；`novel_scaffold` 默认 standard，可覆盖；`novel_tune` 同时传预设+比例时比例优先；只改 min 的老调用保持旧行为 | 同 `book.toml` | 同上 | 工具返回“字数门：下限/理想/硬上限”；`/novel-tune` 返回 applied 键名 | `e2e-test`（工具/命令 0.74 场景）；手动/模型调用亦走此 |

### 1.1 关键不变量（policy-test 证明）

- `LENGTH_POLICY` 只作默认回退：`lib/pipeline.js` 不再拼 `LENGTH_POLICY.aimMaxRatio/softMaxRatio`；每章/每版 `lengthLimits(policy, target)` 决定 min/aim/hard/warn/trigger。
- 新书标准（无 force、无 skipReview 豁免）：`> 1.35 × 目标` 的 `TOO_LONG` 为 **block**，定稿路径必须拦。超长 `force` 定稿留 `ledger/forced.jsonl`。
- `aim–hard` 之间只 warn；`hard=0` 时全部只 warn 不拦；旧书无新字段时 `warn=1.35`、`hard=0`，与 0.72 行为一致。
- 每本书的策略互不影响（标准书 1.35，自定义书可 1.20 / 1.25 / 0 等）；非法存储不会变成负向/失控硬门。
- 规模三值允许独立设置并在 UI 明示不一致；不静默重算覆盖作者数字，只有显式“对齐总字数”/预设按钮才联动。
- 规模三值跨入口校验：面板建书/改书、工具 `novel_scaffold`/`novel_tune`、命令 `/novel-tune` 共用 `scale-policy.js` 的 1–2000 章 / 1–50000 每章字 / 有限正总字数边界；错误不写盘、不建目录（`scale-test`、面板/E2E 集成断言）。

### 1.2 保存前影响预览（0.74.3 已贯通）

| 环节 | 生产者 | 传输/计算 | 消费方与回显 | 边界/失效 | 回归 |
|---|---|---|---|---|---|
| 设置页本地改动预览 | SettingsView 的本地 `form` + 当前已保存 `state`；`settingsImpactPreview(state, form)` 纯函数 | 浏览器内只读计算，不发请求、不写盘、无新状态/字段；结果 `[{id:'scale'\|'gate',title,detail}]` | SettingsView「保存后会影响什么」`data-nf-action=settings-impact-preview` 面板：scale 显示章数/字数变更与 `max(3, round(T/max(500,W)))` 自动重算、已定稿保留、未写有纲章可能复核；gate 显示三阈值旧→新、只作用于未定稿/下一次定稿、审校不因阈值重算、违规草稿定稿会被拦 | 空值/越界/非数/非法阈值不显示误导项；只覆盖设置页当前 state + 本地 form，不覆盖并发写入/章位表/章纲编辑；保存仍走原 `/book`，刷新后预览消失；没有新后端接口 | `ui-dataflow-test` 16（107 总）：预设点选后保存前预览出现、保存后消失；helper 显式章数/自动重算/少于已定稿/非法输入；`contract-test` 17 静态锁定；`render-test 145` |
| 既有保存后「要处理」 | `/state.impact`（上游已变批次、旧审校、断引用） | 既有 state 字段，不改 | 既有 `ImpactBox`“要处理” | 与保存前预览分工：前者已发生的待办，后者本地改动后果 | `panel-test`/现有 impact 回归 |

## 2. 运行/流式（0.73.0 已贯通）

| 环节 | 生产者 | 传输/存储 | 消费方 | 失效/边界 | 回归 |
|---|---|---|---|---|---|
| `llm-live` 正文预览 | `lib/llm.js` 每次尝试节流（随 450ms progress + 结束）发 `{attemptId,label,text,chars,state}`；只发正文，思考只给字数 | `Forge` eventHook → `RunManager.event` 拦截，进 `run.live` 瞬态内存；**不进 events/seq、不落盘**；`RunManager.read`（`/run`）在内存时携带 `live`；`list`/`_persist`/disk 不带；`finish` 清空 | `client.js` Run watcher 650ms → `LiveOutput` 于章页（匹配章号）/RunDrawer/RunsView；显示章号、阶段、字数、重试、跟随、过程稿提示 | 新 `llm-start` 开新 attempt 清空；旧 attempt 迟到增量丢弃；重试/回退不拼接；仅正文预览，不是版本/快照/上下文/导出；重启无预览；无 exec.runId 不产 live | `stream-test 21/21`；`ui-dataflow-test` 15；`run-test 22/22`；`e2e` |
| Run/进度元数据 | `phase-start/done`、`llm-start/progress/end`、`step`；`llm.js` 带 attemptId | `ledger/runs/<id>.json` 节流快照 + 内存；保留既有数量上限 | `RunDock`、`RunDrawer`、`RunsView`、`/runs`、`/run` | live 不是 events；进度事件不做正文通道；正文预览不写盘 | `run-test`、`concurrency-test`、`ui-dataflow-test` |

## 3. 关键旧链路复核（继续作为每次改动回归）

| 链路 | 关键落点 | 现有回归 |
|---|---|---|
| 写作 → 版本 → 审校 → 定稿 → 回写 → 下一章上下文 | `writeChapter`/`reviseChapter`/`reviewChapter`/`finalizeChapter`/`afterFinalize`；版本元信息 `meta.toml` + `word_target`；`ledger/review-*` 指纹 | e2e 383+、lifecycle 56、dataflow 40、arch 143 |
| 上游变更（总纲/设定/章位表/规则/世界纪元）→ 旧审校/旧批次失效 | `upstreamFingerprint`、`reviewFreshness`、`FACT_STALE`、待确认版本绑定、世界 epoch | e2e、lifecycle、mind-test |
| 规模三值 → 章位表/阶段/重排提示 | `targetChapters()`、`stageOf`、`planned`/`finalized`、面板重排按钮 | panel 210、render 145、e2e |
| 串行与锁 / 取消 / 崩溃恢复 | `withBookLock`、心跳/租约、`RunManager`、`ledger/jobs`、maintenance staging | concurrency 18、lifecycle 56、e2e、run-test |
| 历史缺口（交接文档记录，本轮未修复，已登记为 1.x） | ① 纯 `style` 用途参考素材仍被排除在上下文外（`references.js:203` 明确跳过 style-only）；② `reference_adopt` 仍只是提案（`panel.js:278`），无自动写正史；③ `FACT_STALE` 仍只在体检告警，不自动重算；④ health/map findings 未全量转成 Signal Router；⑤ AI 局部预算/上下文 receipt 失败仍有仅日志的边界 | 列入 1.x backlog，后续修复时须在本矩阵补行与断言；不阻塞 0.74 字数策略打磨 |

## 4. 测试层与本次证据（0.73–0.74.3）

- 纯策略/边界：`scripts/policy-test.mjs`（37 条）——预设/自定义/非法、小数圆整（0.999/0.996、aim 1.345 + hard 1.349 拒绝；有效三位小数落两位）、坏存储 aim 回退、旧书 legacy、扫描 warn/block 边界、提示词、`saveDraft`/`finalizeChapter(skipReview)`/`force` 留痕、每书独立策略。
- 规模边界：`scripts/scale-test.mjs`（11 条）——三值上下界/圆整/非数/Infinity/未知字段、显式 0/空值省略语义、批量整体报错；面板/E2E 另测越界 400、不建书不改盘。
- 静态接入 + 策略回环：`scripts/contract-test.mjs`（17 条）——本矩阵必填项、pipeline/prose/prompts/panel/tools/commands/client 的字段接入点、三预设/旧书/自定义回环、规模边界与设置页影响预览。
- 界面规则/交互（离线）：`render-test`（145）；`ui-dataflow-test`（107，含 15 实时正文面板 + 16 推荐/自定义配置表单与设置页→`/create` `/book` 载荷→回读、表单空字数本地拦截且清旧错误、影响预览出现/消失与纯函数边界）。
- 真 API/磁盘：`panel-test`（214，0.74.0 新增 7 + 0.74.1 新增 2 + 0.74.2 新增 2；覆盖 `/create`、`/book` 预设/自定义/非法/恢复、只改下限同步预设名、规模边界拒绝且不写盘、state、meta 读写）。
- 工具/命令：`e2e-test`（387，新增 0.74 工具/命令 6 条 + 0.74.2 规模越界工具/命令 2 条）；具体条数以 `node scripts/e2e-test.mjs` 最新输出为准。
- 流式旧：`stream-test`（21）、`run-test`（22）、`concurrency-test`（18）。
- 兼容：`node scripts/compat-check.mjs` 6/6；语法：`node --check` 全部 84 个 JS/MJS。
- 最新合计（0.74.3）：20 套 **1544/1544**（scale 11、policy 37、contract 17、panel 214、e2e 387、ui-dataflow 107、stream 21、render 145 等），详情 `.tmp/regression-0.74.3.txt`。

> 维护提示：新增 `book.toml` 字段先改 `resolve*`/校验与 `writeBookMeta`（白名单或显式保留），再添加本矩阵、面板/工具入口、回显与至少一条跨层测试；不要只写 UI 或只写单测。
