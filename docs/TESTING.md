# 测试与验证（0.74.5 发布快照）

全部离线测试不调用真实付费模型；使用本地临时目录、假模型流或假 fetch。

## 一键逐套回归（PowerShell 示例）

```powershell
$tests = @('selftest','prompt-test','roundtrip-test','render-test','panel-test','e2e-test','epub-test','concurrency-test','run-test','ai-test','mind-test','performance-test','dataflow-test','ui-dataflow-test','lifecycle-test','arch-test','stream-test','policy-test','contract-test','scale-test','shelf-test')
foreach ($t in $tests) { node "scripts/$t.mjs"; if ($LASTEXITCODE -ne 0) { throw "$t failed" } }
node scripts/compat-check.mjs
```

## 最近结果（0.74.5，DSH 0.4.0-rc.1）

| 套件 | 结果 | 关注点 |
|---|---:|---|
| selftest | 69/69 | 文件模型、门禁、提示词、导出等 |
| prompt-test | 11/11 | 系统提示装配与会话隔离 |
| roundtrip-test | 全部通过（29 项） | book.toml / frontmatter 往返 |
| render-test | 145/145 | 页面 × 状态渲染、无障碍要点 |
| panel-test | 231/231 | 面板路由、设置、策略、规模边界、锁、meta、书架删除/回收站恢复、批量归档/删除/恢复/彻底删除 |
| e2e-test | 387/387 | 三创作模式、工具/命令、故障注入、策略/边界 |
| epub-test | 42/42 | EPUB 打包结构 |
| concurrency-test | 18/18 | 抢锁、心跳、接管、读写交错 |
| run-test | 22/22 | RunManager、事件、取消、用量 |
| ai-test | 88/88 | AI 入口、待确认箱、提案 |
| mind-test | 51/51 | 角色视界、演出与边界 |
| performance-test | 36/36 | 配角参演/性能相关行为 |
| dataflow-test | 40/40 | 数据流、版本、审校绑定 |
| ui-dataflow-test | 134/134 | 设置保存/回读、建书表单、流式面板、影响预览、书架删除与回收站交互、书架与回收站批量操作 |
| lifecycle-test | 56/56 | 生命周期、恢复、待确认 |
| arch-test | 143/143 | 架构与提示词契约、导出等 |
| stream-test | 21/21 | llm-live 瞬态预览、attempt 隔离、不落盘 |
| policy-test | 37/37 | 推荐/自定义字数策略、圆整、硬门、force 留痕 |
| contract-test | 17/17 | 数据流矩阵静态接入 + 策略回环 |
| scale-test | 11/11 | 章数/每章字数/总字数共享边界 |
| shelf-test | 18/18 | 整本书移入回收站/恢复/彻底删除、书名与路径校验、锁清理、最近打开与 Forge 指针清理、失踪目录的残留记录清理、批量恢复/彻底删除的整批预检 |
| compat-check | 6/6 | DSH `0.4.0-rc.1` 宿主契约 |

- 合计：21 套离线测试 **1606/1606** 通过（0.74.5 相比 0.74.4：`panel-test` +10、`ui-dataflow-test` +13、`shelf-test` +4，均为批量操作新增）。
- `node --check` 覆盖主工作区 108 个 JS/MJS 文件，全部通过。
- 发布包的改名不改变行为；发布打包时会在 staging 目录重新跑同一套回归。

## 明确未覆盖

- 真实付费模型的长篇完本质量、真实成本与耗时。
- 带认证的真实 DSH 面板像素级走查（窄屏、滚动、焦点）。
- 真实长程 Gate A/B 与 1.0 内容质量门（当前口径暂缓）。
