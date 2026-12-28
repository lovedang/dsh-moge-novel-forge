#!/usr/bin/env node
/**
 * 生成发布数据流架构图（自包含 SVG，可离线打开 / 可嵌入 README）。
 * 只写 docs/publishing/assets/，不发布、不访问网络。
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const outDir = join(root, 'docs', 'publishing', 'assets')
await mkdir(outDir, { recursive: true })

const C = {
  paper: '#F6F0E4', card: '#FFFDF7', ink: '#132A34', inkSoft: '#435B61', line: '#C9BFAC',
  blue: '#1E5E68', bluePale: '#E6EEEA', jade: '#2E746A', red: '#B3462F', redPale: '#F5E3DA',
  amber: '#A56B1E', amberPale: '#F6E9D2', gold: '#BA8B40', dark: '#122A35', darkCard: '#1D3B46',
  darkLine: '#3A5A63', light: '#F4ECDD', lightMuted: '#B9C9C8', green: '#2D6E58', greenPale: '#E4F0E8',
}
const esc = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

function box({ x, y, w, h, title, lines = [], accent = C.blue, dark = false, fill = null, titleColor = null, lineColor = null, stroke = null, rx = 14, titleSize = 17, bodySize = 12.5 }) {
  const f = dark ? (fill ?? C.darkCard) : (fill ?? C.card)
  const tc = dark ? (titleColor ?? C.light) : (titleColor ?? C.ink)
  const bc = dark ? (lineColor ?? C.lightMuted) : (lineColor ?? C.inkSoft)
  const st = stroke ?? (dark ? C.darkLine : C.line)
  const out = [`<g>`, `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${f}" stroke="${st}" stroke-width="1.4"/>`]
  out.push(`<rect x="${x}" y="${y + 18}" width="4" height="${Math.max(18, h - 36)}" rx="2" fill="${accent}"/>`)
  out.push(`<text x="${x + 20}" y="${y + 29}" font-size="${titleSize}" font-weight="700" fill="${tc}">${esc(title)}</text>`)
  let ly = y + 52
  for (const line of lines) {
    out.push(`<text x="${x + 20}" y="${ly}" font-size="${bodySize}" fill="${bc}">${esc(line)}</text>`)
    ly += 18
  }
  out.push('</g>')
  return out.join('\n')
}

function pill({ x, y, w, label, fill, color, stroke = 'none' }) {
  return `<g><rect x="${x}" y="${y}" width="${w}" height="24" rx="12" fill="${fill}" stroke="${stroke}"/><text x="${x + w / 2}" y="${y + 16.5}" text-anchor="middle" font-size="11.5" font-weight="700" fill="${color}">${esc(label)}</text></g>`
}

function arrow(x1, y1, x2, y2, color = '#786F62', dashed = false) {
  return `<path d="M ${x1} ${y1} L ${x2} ${y2}" fill="none" stroke="${color}" stroke-width="2.1" stroke-linecap="round" ${dashed ? 'stroke-dasharray="6 6"' : ''} marker-end="url(#ah-${color === C.red ? 'red' : color === C.amber ? 'amber' : color === C.light ? 'light' : 'normal'})"/>`
}

function path(d, color = '#786F62', dashed = false) {
  return `<path d="${d}" fill="none" stroke="${color}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" ${dashed ? 'stroke-dasharray="6 6"' : ''} marker-end="url(#ah-${color === C.red ? 'red' : color === C.amber ? 'amber' : color === C.light ? 'light' : 'normal'})"/>`
}

const fontHead = `'Noto Serif SC','Songti SC','STSong','SimSun',serif`
const fontBody = `'Microsoft YaHei UI','Microsoft YaHei','Segoe UI',sans-serif`
const fontMono = `'Cascadia Code','Cascadia Mono',Consolas,monospace`

function wrap(inner, height, title, desc, width = 1240) {
  const markers = [
    ['normal', '#786F62'], ['red', C.red], ['amber', C.amber], ['light', C.light],
  ].map(([id, color]) => `<marker id="ah-${id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="${color}"/></marker>`).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title desc" style="max-width:100%;height:auto;display:block">
<title id="title">${esc(title)}</title>
<desc id="desc">${esc(desc)}</desc>
<defs>${markers}</defs>
<rect x="0" y="0" width="${width}" height="${height}" rx="24" fill="${C.paper}"/>
<g font-family="${fontBody}">
${inner}
</g>
</svg>
`
}

/* ------------------------------------------------------------ Git 架构图 */
{
  const parts = []
  parts.push(`<text x="30" y="36" font-family="${fontHead}" font-size="19" font-weight="700" fill="${C.ink}">Git 源版：从本地暂存树到公开仓库与社区 PR</text>`)
  parts.push(`<text x="1210" y="36" text-anchor="end" font-size="12" fill="${C.inkSoft}">dsh-moge-novel-forge · 0.74.3 · 2026-12-28</text>`)
  // row 1
  parts.push(box({ x: 24, y: 58, w: 256, h: 108, title: '源工作区', lines: ['20 套离线回归 · 1544/1544', 'DSH 0.4.0-rc.1 · compat 6/6', '0.74.3 · MIT · 源码 219 文件'] }))
  parts.push(arrow(280, 112, 316, 112))
  parts.push(box({ x: 320, y: 58, w: 300, h: 108, title: 'prepare-release.mjs', lines: ['改名 dsh-moge-novel-forge', '清本机路径 · 写 repo/homepage/engines', '白名单复制 + .gitignore（无 novels/.tmp）'], accent: C.gold }))
  parts.push(arrow(620, 112, 652, 112))
  parts.push(box({ x: 656, y: 58, w: 222, h: 108, title: 'release/ 暂存树', lines: ['git commit 1a7bcbd → acdc022', '219 files · 59904 insertions', '作者 lovedang · noreply 邮箱'], accent: C.jade }))
  parts.push(arrow(878, 112, 910, 112))
  parts.push(box({ x: 914, y: 58, w: 302, h: 108, title: 'git push 正常入口', lines: ['HTTPS → github.com/lovedang/…', '实况：旧 GCM 凭据 → HTTP 401', '未写入提交 → 改走下方实况路径'], accent: C.red, fill: C.redPale }))
  parts.push(`<path d="M 1064 166 C 1064 194, 1064 194, 1064 216" fill="none" stroke="${C.red}" stroke-width="2.2" marker-end="url(#ah-red)"/>`)
  // dark actual write path
  parts.push(`<rect x="24" y="216" width="1192" height="176" rx="18" fill="${C.dark}"/>`)
  parts.push(`<text x="48" y="248" font-family="${fontHead}" font-size="18" font-weight="700" fill="${C.light}">实况写入：GitHub REST 路径</text>`)
  parts.push(`<text x="386" y="248" font-size="12" fill="${C.lightMuted}">gh keyring 里的 OAuth 令牌只在内存中发请求；不落仓库、暂存包或文档</text>`)
  const innerY = 266, innerH = 100
  parts.push(box({ x: 48, y: innerY, w: 262, h: innerH, dark: true, title: '① Contents API', lines: ['PUT README.md → bootstrap', '建立 main 第一个 commit', '空仓库 blob 端点 409 的前置'], accent: C.gold, titleSize: 15.5, bodySize: 11.8 }))
  parts.push(arrow(310, innerY + 50, 336, innerY + 50, C.light))
  parts.push(box({ x: 340, y: innerY, w: 300, h: innerH, dark: true, title: '② Git Data API', lines: ['POST 219 blobs（6 并发）', '→ tree → commit（带 parent）', '→ PATCH refs/heads/main'], accent: C.jade, titleSize: 15.5, bodySize: 11.8 }))
  parts.push(arrow(640, innerY + 50, 666, innerY + 50, C.light))
  parts.push(box({ x: 670, y: innerY, w: 254, h: innerH, dark: true, title: '③ Contents API 更新', lines: ['纯 MIT LICENSE → 识别为 mit', 'README 安装说明同步', '避免仅 MIT 附录被判 Other'], accent: C.blue, titleSize: 15.5, bodySize: 11.8 }))
  parts.push(arrow(924, innerY + 50, 950, innerY + 50, C.light))
  parts.push(box({ x: 954, y: innerY, w: 238, h: innerH, dark: true, title: '④ 远端验证', lines: ['raw package.json 回读', 'isEmpty=false · 219 files', 'topics + repository 字段'], accent: C.gold, titleSize: 15.5, bodySize: 11.8 }))
  // result bar
  parts.push(`<rect x="24" y="416" width="1192" height="70" rx="14" fill="${C.bluePale}" stroke="${C.line}" stroke-width="1.4"/>`)
  parts.push(pill({ x: 44, y: 428, w: 76, label: '已公开', fill: C.green, color: '#fff' }))
  parts.push(`<text x="136" y="445" font-family="${fontHead}" font-size="18" font-weight="700" fill="${C.ink}">github.com/lovedang/dsh-moge-novel-forge</text>`)
  parts.push(`<text x="136" y="466" font-size="12" fill="${C.inkSoft}">main · created 2026-12-28T12:43:39Z · topics: dsh-plugin / deepseek-harness / dsh / novel-writing / chinese-fiction</text>`)
  // community band
  parts.push(`<text x="30" y="528" font-family="${fontHead}" font-size="18" font-weight="700" fill="${C.ink}">社区刊登：从源仓库到 awesome-dsh-plugin / dshmarket</text>`)
  const cy = 548, ch = 116
  parts.push(box({ x: 24, y: cy, w: 190, h: ch, title: 'upstream main', lines: ['awesome-dsh-plugin', '8a842438…', '不改生成 README'], accent: C.inkSoft }))
  parts.push(arrow(214, cy + 58, 238, cy + 58))
  parts.push(box({ x: 242, y: cy, w: 226, h: ch, title: 'fork + 分支', lines: ['lovedang/awesome-dsh-plugin', 'add-dsh-moge-novel-forge', '从 upstream main 建 ref'], accent: C.gold }))
  parts.push(arrow(468, cy + 58, 492, cy + 58))
  parts.push(box({ x: 496, y: cy, w: 350, h: ch, title: '投稿条目 YAML', lines: ['data/plugins/', 'lovedang__dsh-moge-novel-forge.yml', 'url/name → lovedang/dsh-moge-novel-forge', 'workflow · commit 5464d1b5'], accent: C.jade, titleSize: 16, bodySize: 10.9 }))
  parts.push(arrow(846, cy + 58, 870, cy + 58))
  parts.push(box({ x: 874, y: cy, w: 342, h: ch, title: 'PR #27598', lines: ['check ✓ 3m32s（manifest / lint / build）', 'Submission gate：仓库 0.0/1 天（唯一失败）', '约 24h 自动复检 → 维护者审阅合并'], accent: C.amber, fill: C.amberPale, titleSize: 17, bodySize: 11.3 }))
  parts.push(`<text x="30" y="710" font-size="12" fill="${C.inkSoft}">合并后：dshmarket 自动从 awesome-dsh-plugin 同步（通常 1 天内）；不要向 dsh-market/dsh-market 提插件条目。npm 发布与此流程独立（可选）。</text>`)
  const svg = wrap(parts.join('\n'), 742, 'Git 发布数据流架构图', '本地源工作区经 prepare-release 生成暂存树并提交，正常 git push 因旧 GCM 凭据 401 改用 gh keyring 与 GitHub REST（Contents API 引导、Git Data API 写入 219 个 blob 与 tree/commit/ref、Contents API 修 LICENSE 与 README），公开仓库再用于 awesome-dsh-plugin PR。')
  await writeFile(join(outDir, 'git-publish-flow.svg'), svg, 'utf8')
}

/* ------------------------------------------------------------ npm 架构图 */
{
  const parts = []
  parts.push(`<text x="30" y="36" font-family="${fontHead}" font-size="19" font-weight="700" fill="${C.ink}">npm 发行：白名单打包 → Registry → DSH 安装</text>`)
  parts.push(`<text x="1210" y="36" text-anchor="end" font-size="12" fill="${C.inkSoft}">dsh-moge-novel-forge · 0.74.3 · 待登录 npm</text>`)
  // row 1
  parts.push(`<text x="30" y="64" font-size="12" font-weight="700" fill="${C.jade}">① 本地封装 · 只把白名单送进发行包</text>`)
  const y1 = 76, h1 = 118
  parts.push(box({ x: 24, y: y1, w: 280, h: h1, title: '源工作区 + package.json', lines: ['name dsh-moge-novel-forge@0.74.3', 'files 白名单 · MIT · LICENSE · README', 'repository → lovedang/dsh-moge-novel-forge'], bodySize: 11.8 }))
  parts.push(arrow(304, y1 + 59, 332, y1 + 59))
  parts.push(box({ x: 336, y: y1, w: 218, h: h1, title: 'npm pack', lines: ['只读暂存目录', '离线生成 tarball', '不上传 · 不调用模型'], accent: C.gold }))
  parts.push(arrow(554, y1 + 59, 582, y1 + 59))
  parts.push(box({ x: 586, y: y1, w: 300, h: h1, title: '.tgz 发行包', lines: ['dsh-moge-novel-forge-0.74.3.tgz', '187 files · 2.93 MB packed / 4.52 unpacked', '离线 npm pack · 校验以实际 SHA-256 为准'], accent: C.jade, bodySize: 11.8 }))
  parts.push(arrow(886, y1 + 59, 914, y1 + 59))
  parts.push(box({ x: 918, y: y1, w: 298, h: h1, title: 'npm publish（尚未发生）', lines: ['npm login + OTP（仅本机输入，如需）', '--registry=https://registry.npmjs.org/', '状态：待登录，未发布，不虚构已完成'], accent: C.amber, fill: C.amberPale }))
  // row 2
  parts.push(`<text x="30" y="236" font-size="12" font-weight="700" fill="${C.jade}">② 上传与安装 · 从 Registry 到用户 DSH 工作区（npm publish → Registry → 用户安装）</text>`)
  const y2 = 250, h2 = 118
  parts.push(box({ x: 24, y: y2, w: 256, h: h2, title: 'npm Registry', lines: ['dist-tags.latest = 0.74.3', 'metadata + dist.tarball', '只有发布成功后才有此对象'] }))
  parts.push(arrow(280, y2 + 59, 310, y2 + 59))
  parts.push(box({ x: 314, y: y2, w: 270, h: h2, title: '核对发行物', lines: ['npm view … dist.tarball', '核对 tarball 可下载 + 版本号', '新包/镜像延迟：显式 @0.74.3 安装'], accent: C.gold }))
  parts.push(arrow(584, y2 + 59, 614, y2 + 59))
  parts.push(box({ x: 618, y: y2, w: 274, h: h2, title: '安装到 DSH profile', lines: ['dsh plugin --profile <p> add', 'dsh-moge-novel-forge@0.74.3', '发布 24h 内用精确版本更稳'], accent: C.jade }))
  parts.push(arrow(892, y2 + 59, 922, y2 + 59))
  parts.push(box({ x: 926, y: y2, w: 290, h: h2, title: '宿主加载', lines: ['engines.dsh ^0.4.0-rc.1', 'cordis.patch.yml → id: novel-forge', 'client ModuleLoader id: dsh-moge-novel-forge'], bodySize: 11.8 }))
  // result
  parts.push(path('M 1071 368 C 1071 390, 1071 390, 1071 406', C.inkSoft))
  parts.push(`<rect x="24" y="406" width="1192" height="76" rx="14" fill="${C.bluePale}" stroke="${C.line}" stroke-width="1.4"/>`)
  parts.push(pill({ x: 44, y: 419, w: 92, label: '本地数据', fill: C.blue, color: '#fff' }))
  parts.push(`<text x="150" y="438" font-family="${fontHead}" font-size="18" font-weight="700" fill="${C.ink}">墨阁 · 小说工坊工作区（用户本地）</text>`)
  parts.push(`<text x="150" y="460" font-size="12" fill="${C.inkSoft}">书稿 / 设定 / 章纲 / 审校 / 运行记录 / 导出 → &lt;workspace&gt;/novels/；模型调用走 DSH 当前配置的 provider</text>`)
  // bottom rules
  parts.push(`<text x="30" y="524" font-family="${fontHead}" font-size="18" font-weight="700" fill="${C.ink}">发行边界：装进包里的、不装进包里的、永远不进包的</text>`)
  const y3 = 544, h3 = 136
  parts.push(box({ x: 24, y: y3, w: 384, h: h3, title: '会装进 tarball', lines: ['index.js · client/ · lib/ · assets/ · locale/', 'icon.svg · cordis.patch.yml', 'LICENSE · README · NOTICE · GUIDE / DETAIL / TESTING', 'docs/design 与 docs/contracts 的选定文档'], accent: C.jade, bodySize: 11.8 }))
  parts.push(box({ x: 426, y: y3, w: 386, h: h3, title: '不会装进 tarball', lines: ['scripts/ 与测试（留在 GitHub 供审查）', 'docs/screenshots/（14.4 MB）· 内部 HANDOVER / ROADMAP', 'novels/ · .tmp/ · .backup/ · 本机路径 · 任务数据', '因此包更小，也不泄露个人书稿'], accent: C.amber, fill: C.amberPale, bodySize: 11.8 }))
  parts.push(box({ x: 830, y: y3, w: 386, h: h3, title: '凭据与真实副作用', lines: ['npm token 只在 npm CLI 凭据存储；不进包/文档/页面', 'OTP 只在本机终端输入；发布需要你登录 npm', '发布后版本不可覆盖；npm 未发布前不声称可 npm 安装', '社区收录 ≠ npm 发布；两条链路可独立完成'], accent: C.red, fill: C.redPale, bodySize: 11.8 }))
  parts.push(`<text x="30" y="712" font-size="12" fill="${C.inkSoft}">当前状态（2026-12-28）：GitHub 已公开；npm 尚未登录 / 未发布。登录后执行 npm publish，再核对 registry metadata 与 dist.tarball。</text>`)
  const svg = wrap(parts.join('\n'), 742, 'npm 发布数据流架构图', '白名单 files 经 npm pack 生成 187 文件约 2.93 MB 的 tarball，用户 npm login 后按 npmjs 官方 registry 发布；Registry 提供 metadata 与 dist.tarball，用户通过 dsh plugin add 精确版本安装，DSH 加载后书稿数据始终留在本地工作区。')
  await writeFile(join(outDir, 'npm-publish-flow.svg'), svg, 'utf8')
}

/* ------------------------------------------------------------ 插件整体模块与数据流 */
{
  const W = 1400
  const parts = []
  parts.push(`<text x="24" y="36" font-family="${fontHead}" font-size="22" font-weight="700" fill="${C.ink}">墨阁 · 小说工坊：功能模块与底层数据流</text>`)
  parts.push(`<text x="1376" y="36" text-anchor="end" font-size="12" fill="${C.inkSoft}">dsh-moge-novel-forge 0.74.3 · 源码对应 · 2026-12-28</text>`)
  // host rail
  parts.push(`<rect x="24" y="52" width="1352" height="58" rx="14" fill="${C.dark}"/>`)
  parts.push(pill({ x: 44, y: 68, w: 96, label: 'DSH 宿主边界', fill: C.gold, color: C.ink }))
  parts.push(`<text x="160" y="77" font-size="12.3" fill="${C.light}">ctx.tools · ctx.skills · ctx.commands · ctx.systemPrompt · ctx.webServer · ctx.llm.stream</text>`)
  parts.push(`<text x="160" y="96" font-size="12.3" fill="${C.lightMuted}">workingDirectory / agentDefaultModel · 本地文件系统 · 外部模型 provider（调用经当前会话/本书指定的模型目标）</text>`)

  // entry layer
  parts.push(`<text x="24" y="138" font-size="12" font-weight="700" fill="${C.jade}">入口层 · 作者与 Agent 发起的操作先经过这里，再进入同一个 Forge 编排器</text>`)
  parts.push(box({ x: 24, y: 152, w: 310, h: 122, title: '作者工作台 · client/client.js', lines: ['书架 / 书页 / 章页 / 蓝图 / 设置 / 运行', 'LiveOutput · RunDrawer · 保存前影响预览', "fetch('/api/novel-forge/*') · /run 650ms 轮询"], accent: C.gold, titleSize: 16 }))
  parts.push(arrow(334, 213, 352, 213))
  parts.push(box({ x: 354, y: 152, w: 310, h: 122, title: 'HTTP 面板 · lib/panel.js', lines: ['/books /state /chapter /outline /action …', '参数校验 → 调 Forge / RunManager / 读文件', '返回 JSON；与工具共用同一套书锁与数据'], titleSize: 16 }))
  parts.push(box({ x: 684, y: 152, w: 370, h: 122, title: 'Agent 入口 · tools.js / commands.js', lines: ['20 个 novel_* 工具（模型调用，返回文本）', '5 个 /novel* 斜杠命令（作者快操作）', '入参校验 → 调 Forge 同一方法 / 书锁'], accent: C.gold, titleSize: 16 }))
  parts.push(box({ x: 1074, y: 152, w: 302, h: 122, title: '装配入口 · index.js', lines: ['createLlm(ctx) · new Forge({ ctx, llm })', '注册 tools / commands / skills / panel', 'ctx.systemPrompt 注入工作区纪律'], titleSize: 16 }))
  parts.push(arrow(509, 274, 509, 304))
  parts.push(arrow(869, 274, 869, 304))
  parts.push(arrow(1225, 274, 1225, 304))

  // Forge band
  parts.push(`<rect x="24" y="306" width="1352" height="168" rx="18" fill="${C.dark}"/>`)
  parts.push(`<text x="46" y="336" font-family="${fontHead}" font-size="19" font-weight="700" fill="${C.light}">Forge 编排层 · lib/pipeline.js（+ foundation / world / memory mixins）</text>`)
  parts.push(`<text x="720" y="335" font-size="11.8" fill="${C.lightMuted}">同一本书的写操作经 withBookLock 串行；方法内组织上下文、模型调用、门禁与落盘，不持有第二份业务状态</text>`)
  const fy = 352, fh = 106
  parts.push(box({ x: 44, y: fy, w: 300, h: fh, dark: true, title: '立项 / 蓝图 · 规划', lines: ['writeIdea / writeMasterOutline', 'ensureBible / planChapters / writeArc', 'foundation · world · beats'], accent: C.gold, titleSize: 15.5, bodySize: 11.2 }))
  parts.push(box({ x: 360, y: fy, w: 318, h: fh, dark: true, title: '写作 / 审校 / 返修', lines: ['writeChapter / reviewChapter', 'reviseChapter / rewriteChapter / saveDraft', 'prose · prompts · context'], accent: C.jade, titleSize: 15.5, bodySize: 11.2 }))
  parts.push(box({ x: 694, y: fy, w: 338, h: fh, dark: true, title: '定稿 / 回写 / 导出', lines: ['finalizeChapter / finalizeAndRecord', 'afterFinalize / resumeMaintenance / health', 'memory · canon · export'], accent: C.gold, titleSize: 15.5, bodySize: 11.2 }))
  parts.push(box({ x: 1048, y: fy, w: 308, h: fh, dark: true, title: '跨切面 · 锁 / 运行 / 审批', lines: ['withBookLock · 每书串行（并发上限）', 'RunManager + phase 事件 · 预算检查', 'pending 待确认 · maintenance 重试'], accent: C.red, titleSize: 15.5, bodySize: 11.2 }))

  // context -> prompt -> llm -> runs
  parts.push(`<text x="24" y="504" font-size="12" font-weight="700" fill="${C.jade}">Forge 调用：从书盘装载真实数据 → 装配上下文与提示词 → 模型调用 → 事件/预览进入运行观测</text>`)
  const cy = 520, ch = 142
  parts.push(box({ x: 24, y: cy, w: 310, h: ch, title: '上下文装配 · context.js / context-bus.js', lines: ['collectBook → buildContextPack', 'assembleContext + manifestFromPack', 'facts / canon / minds / performance / signals', 'references / series / rolling / 前情 / 角色选角'], accent: C.gold, titleSize: 15.2, bodySize: 11.2 }))
  parts.push(arrow(334, 591, 352, 591))
  parts.push(box({ x: 354, y: cy, w: 370, h: ch, title: '工艺技能 + 提示词 + 规则', lines: ['assets/skills 14 SKILL.md → host skills（按需加载）', 'prompts.js / prompts-*.js：writer / review / revise …', 'length-policy.js → rules · prose.js → scanProse', 'gates.js → finalizeGuard · review-freshness.js'], accent: C.jade, titleSize: 15.2, bodySize: 11.2 }))
  parts.push(arrow(724, 591, 742, 591))
  parts.push(box({ x: 744, y: cy, w: 270, h: ch, title: '模型适配 · lib/llm.js', lines: ['ctx.llm.stream → complete / completeJson', 'llm-start / progress / end（attemptId）', 'llm-live：节流 · 只内存 · 不落盘', 'usage hook → ledger/usage.jsonl'], titleSize: 15.2, bodySize: 11.2 }))
  parts.push(arrow(1014, 591, 1032, 591))
  parts.push(box({ x: 1034, y: cy, w: 342, h: ch, title: '运行观测 · lib/runs.js · RunManager', lines: ['事件 seq / steps / 快照 → ledger/runs/<id>.json', 'run.live：字数 + 正文预览（瞬态，finish 清空）', '/run 轮询读取 live；/runs 列表与快照不带', 'client 的 LiveOutput / RunDrawer 消费'], accent: C.gold, titleSize: 15.2, bodySize: 11.2 }))

  // specialty modules
  parts.push(`<text x="24" y="690" font-size="12" font-weight="700" fill="${C.jade}">被 Forge 按阶段调用的专题模块 · 都读写同一书工作区，不另建影子存储</text>`)
  const sy = 706, sh = 108
  parts.push(box({ x: 24, y: sy, w: 326, h: sh, title: '世界与事实', lines: ['world.js / world-epoch.js：bible 卡片、facts、纪元', 'map.js：地点卡 → bible/map 地图 SVG', 'world.js 导出 CARD_SCHEMAS / readFacts / upsertCard'], accent: C.gold, titleSize: 15.5, bodySize: 11.1 }))
  parts.push(box({ x: 366, y: sy, w: 326, h: sh, title: '结构、叙事与提案', lines: ['foundation / beats / narrative / canon', '章纲、章拍、证据链、正史快照与不变量', 'proposals.js：待确认提案；ai*.js：意图/草案辅助'], titleSize: 15.5, bodySize: 11.1 }))
  parts.push(box({ x: 708, y: sy, w: 326, h: sh, title: '角色与上下文素材', lines: ['minds.js：角色视界 viewAt / 覆盖标记', 'performance.js：角色参演 → 演出 brief', 'retrieval / references / series：相关章、证据、正史'], accent: C.gold, titleSize: 15.5, bodySize: 11.1 }))
  parts.push(box({ x: 1050, y: sy, w: 326, h: sh, title: '记忆、运行与出口', lines: ['memory.js：定稿回写 / 摘要 / 维护重试', 'signals.js · review-freshness.js · maintenance.js', 'export.js / epub.js / zip.js / quality.js / find.js'], accent: C.red, titleSize: 15.5, bodySize: 11.1 }))

  // storage band
  parts.push(`<text x="24" y="850" font-size="12" font-weight="700" fill="${C.jade}">书工作区 · 唯一事实来源（book.js collectBook 汇总；util.js 原子写；所有读取/写入都落到这些目录）</text>`)
  parts.push(`<rect x="24" y="866" width="1352" height="230" rx="18" fill="${C.card}" stroke="${C.line}" stroke-width="1.4"/>`)
  const colY = 886, colH = 190
  parts.push(box({ x: 44, y: colY, w: 244, h: colH, title: 'book.toml / 纪律', lines: ['target_words / chapter_words', 'target_chapters · structure / mode', '[tuning]：字数门三值 / models / budget', 'notes/ 作者微调 · AGENTS.md 纪律', 'book.toml 是每本书策略真源'], accent: C.inkSoft, titleSize: 15, bodySize: 11.1 }))
  parts.push(box({ x: 300, y: colY, w: 250, h: colH, title: 'outline/ 蓝图与摘要', lines: ['seed.md · idea.md · master.md', 'arc.md（章位表）· chapters/batch-NNN.md', 'rolling.md（近批）· rolling-volume.md', 'story-so-far.md（只追加前情）', 'handoff / 前情 → 下一次上下文'], accent: C.gold, titleSize: 15, bodySize: 11.1 }))
  parts.push(box({ x: 562, y: colY, w: 244, h: colH, title: 'bible/ 设定与地图', lines: ['characters · items · factions', 'locations · power · worldview', 'foreshadowings · plotlines', 'timeline · relationships', 'map/（地图 SVG 快照）'], titleSize: 15, bodySize: 11.1 }))
  parts.push(box({ x: 818, y: colY, w: 244, h: colH, title: 'chapters/.chNNN/', lines: ['outline.md（单章章纲）', 'vN-writer / vN-fix / vN-author.md', 'main.md（定稿正文）', 'meta.toml：版本、word_target、hash', '版本只增不覆盖；pickVersion 读取'], accent: C.jade, titleSize: 15, bodySize: 11.1 }))
  parts.push(box({ x: 1074, y: colY, w: 260, h: colH, title: 'ledger/ 与项目侧数据', lines: ['review-ch*.md + latest.json · forced.jsonl', 'context/（receipt）· runs/ · maintenance.json', 'facts.jsonl · canon.json · world-epoch.json', 'character-minds/ · performance/ · signals/', 'references/ · proposals/ · .series/ · export/'], accent: C.red, titleSize: 15, bodySize: 10.9 }))

  parts.push(`<text x="24" y="1122" font-size="11.5" fill="${C.inkSoft}">读路径：collectBook / readTextOr / readFacts / loadMindBrief → 上下文 → prompts → llm。写路径：writeTextAtomic / appendFile → 版本、报告、摘要、账本。运行预览（live）是瞬态，不是章节版本。</text>`)
  parts.push(`<text x="24" y="1142" font-size="11.5" fill="${C.inkSoft}">关键不变量：书盘是唯一事实来源；同书写入串行；硬字数门在 prose.scanProse 与 finalizeGuard 双重生效；所有来源版本写入 context receipt 供追查。</text>`)
  const svg = wrap(parts.join('\n'), 1160, '插件功能模块与底层数据流架构图', '墨阁小说工坊入口层：作者工作台 client、HTTP 面板 panel、模型工具 tools、斜杠命令 commands、skills；统一进入 Forge 编排层 pipeline，按阶段调用 context 上下文装配、prompts 与 rules、llm 模型适配、RunManager 运行观测，以及 world/foundation/minds/performance/memory/export 等专题模块；所有读写落到 book.toml、outline、bible、chapters 版本集与 ledger。', W)
  await writeFile(join(outDir, 'plugin-architecture-flow.svg'), svg, 'utf8')
}

/* ------------------------------------------------------------ 章节生命周期真实数据流 */
{
  const W = 1440
  const parts = []
  parts.push(`<text x="24" y="36" font-family="${fontHead}" font-size="22" font-weight="700" fill="${C.ink}">写章 → 审校 → 定稿 → 回写：状态流与真实数据产物</text>`)
  parts.push(`<text x="1416" y="36" text-anchor="end" font-size="12" fill="${C.inkSoft}">Forge 实际方法 / 文件 · 0.74.3</text>`)
  const xcols = [48, 376, 704, 1032]
  const wcols = 312

  // phase 1
  parts.push(`<text x="48" y="68" font-size="12" font-weight="700" fill="${C.jade}">① 取数 → 装配 → 提示词 → 生成</text>`)
  const r1 = 82, h1 = 124
  parts.push(box({ x: xcols[0], y: r1, w: wcols, h: h1, title: '取数 · book.js / collectBook', lines: ['book.toml · outline/.chNNN/outline.md', 'bible/ + ledger/facts.jsonl · canon.json', 'rolling.md · story-so-far.md · signals', 'character-minds/ · performance/ · references'], accent: C.gold, titleSize: 15.5, bodySize: 11.1 }))
  parts.push(box({ x: xcols[1], y: r1, w: wcols, h: h1, title: '装配 · context*.js', lines: ['resolveRoleCast → buildContextPack', 'assembleContext + manifestFromPack', '选块 / 预算 / pinned / truncated', '落 ledger/context/<id>.json + latest'], titleSize: 15.5, bodySize: 11.1 }))
  parts.push(box({ x: xcols[2], y: r1, w: wcols, h: h1, title: '提示词 · prompts*.js', lines: ['writerSystem / writerUser', 'review* · revise* · expand / compress', 'summary* · planner* · bible* / outline*', 'rules = resolveLengthPolicy(book.meta)'], accent: C.gold, titleSize: 15.5, bodySize: 11.1 }))
  parts.push(box({ x: xcols[3], y: r1, w: wcols, h: h1, title: '模型 · lib/llm.js', lines: ['ctx.llm.stream / completeJson', 'llm-start / progress / end（attemptId）', 'llm-live：节流 · 瞬态 · 不落盘', 'usage hook → ledger/usage.jsonl'], titleSize: 15.5, bodySize: 11.1 }))
  parts.push(arrow(360, 146, 376, 146)); parts.push(arrow(688, 146, 704, 146)); parts.push(arrow(1016, 146, 1032, 146))

  // phase 2
  parts.push(`<text x="48" y="234" font-size="12" font-weight="700" fill="${C.jade}">② 草稿版本集与确定性门</text>`)
  const r2 = 248, h2 = 126
  parts.push(box({ x: xcols[0], y: r2, w: 416, h: h2, title: '草稿 · 版本集 chapters/.chNNN/', lines: ['llm 全文 → normalizeChapterText（标题规范化）', 'vN-writer.md + meta.toml 记 word_target', 'saveDraft → vN-author.md · revise → vN-fix.md', '版本只增不覆盖；pickVersion 选择候选'], accent: C.gold, titleSize: 15.5, bodySize: 11.2 }))
  parts.push(box({ x: 488, y: r2, w: 416, h: h2, title: '确定性扫描 · prose.js + length-policy.js', lines: ['scanProse(body, rules) → issues[{code,severity}]', 'TOO_SHORT_TARGET = block（min 门开启时）', 'TOO_LONG：aim–hard 间 warn；>hard block', '阈值按本书 resolveLengthPolicy(meta) 计算'], titleSize: 15.5, bodySize: 11.2 }))
  parts.push(box({ x: 928, y: r2, w: 416, h: h2, title: '自动修复 / 采用判定 · writeChapter', lines: ['repair（其他硬伤+压缩）/ compress（超长最多两遍）', 'expand：短稿补足；必须变长、无新 block、≤trigger', '采用条件：非空、无新阻塞、确实更短/更长', '拒绝原因记历史；仍超 hard → 审校/返修/定稿硬门再拦'], accent: C.red, fill: C.redPale, titleSize: 15.5, bodySize: 11.2 }))
  parts.push(arrow(464, 311, 488, 311)); parts.push(arrow(904, 311, 928, 311))
  // loop G -> E
  parts.push(path('M 1136 374 L 1136 388 L 256 388 L 256 376', C.jade))

  // phase 3
  parts.push(`<text x="48" y="416" font-size="12" font-weight="700" fill="${C.jade}">③ 审校、返修与报告指纹</text>`)
  const r3 = 430, h3 = 124
  parts.push(box({ x: xcols[0], y: r3, w: 416, h: h3, title: '审校 · reviewChapter', lines: ['输入：候选正文 + 同书 pack + scan + seamHints', 'narrativeFindings（身份/真品/证据链）先确定性审计', 'llm.completeJson(label=review-chNNN) → normalizeReview', '写 ledger/review-chNNN-<ts>.md + review-chNNN.latest.json'], accent: C.gold, titleSize: 15.5, bodySize: 11.1 }))
  parts.push(box({ x: 488, y: r3, w: 416, h: h3, title: '返修 / 重写 · reviseChapter / rewriteChapter', lines: ['revise：最新 review issues + 当前正文 + 上下文', 'llm.complete(label=revise-chNNN) → vN-fix.md', '护栏：不缩水不暴涨 / 轮次上限 / autoFinalize', 'rewrite：按 chapter outline 重走 writeChapter 出新版'], accent: C.jade, titleSize: 15.5, bodySize: 11.1 }))
  parts.push(box({ x: 928, y: r3, w: 416, h: h3, title: '报告指纹 · review-freshness.js / signals.js', lines: ['绑定 text_hash · outline_hash · reviewer_version', 'reviewer_model / reviewer_target · world_epoch', 'saveChapterSignals → ledger/signals/chNNN.json', '任一上游变化 → reviewFreshness 判 stale → 旧通过失效'], accent: C.red, fill: C.redPale, titleSize: 15.5, bodySize: 11.1 }))
  parts.push(arrow(464, 492, 488, 492))
  // phase -> phase arrows
  parts.push(path('M 1250 206 L 1250 220 L 300 220 L 300 248'))
  parts.push(path('M 696 374 L 696 398 L 300 398 L 300 430'))
  // review -> freshness meta
  parts.push(path('M 320 430 L 320 423 L 1136 423 L 1136 428', C.red, true))

  // phase 4
  parts.push(`<text x="48" y="578" font-size="12" font-weight="700" fill="${C.jade}">④ 定稿门与落盘</text>`)
  const r4 = 592, h4 = 150
  parts.push(box({ x: 48, y: r4, w: 624, h: h4, title: 'finalizeGuard · gates.js / prose.js / review-freshness.js', lines: ['requireReview → readLatestReview + reviewFreshness（stale 需重审）', 'finalizeGuard({ text, review, outline, rules, requireReview, hash,', '  outlineHash, reviewerVersion, reviewerModel, worldEpoch, seam, extraReasons })', 'scanProse block（字数/行文硬门）+ 审校结论 + 章纲/接缝/叙事不变量 → reasons', '不通过：返回 needsReview / reasons，不写 main.md；force 才越过并留痕 forced.jsonl'], accent: C.gold, titleSize: 15.2, bodySize: 10.8 }))
  parts.push(box({ x: 708, y: r4, w: 636, h: h4, title: '定稿落盘 · chapters/.chNNN/ + ledger/', lines: ['chapters/.chNNN/main.md（采用版本正文）', 'meta.toml：status=final · word_count · word_target · current{version,hash} · versions[]', 'force && reasons → ledger/forced.jsonl · clearStall(n)', 'writeBackAppearances → refreshMatrix → refreshBatchStatus', 'ensureMaintenance(mainHash) 登记维护待办（先登记、后写盘）', 'finalizeAndRecord：finalizeChapter → afterFinalize；already=true 不重复'], accent: C.jade, titleSize: 15.2, bodySize: 10.8 }))
  parts.push(arrow(672, 667, 708, 667))
  parts.push(path('M 1136 554 L 1136 564 L 300 564 L 300 592'))

  // phase 5
  parts.push(`<text x="48" y="768" font-size="12" font-weight="700" fill="${C.jade}">⑤ 定稿后回写 · 失败可重试</text>`)
  const r5 = 782, h5 = 144
  parts.push(box({ x: 48, y: r5, w: 416, h: h5, title: '回写 · afterFinalize → writeBackFacts', lines: ['ensureMaintenance(mainHash) 登记 facts / rolling 待办', 'LLM(facts+JSON)：读正文 + facts + roster + 前章视界', '写 ledger/facts.jsonl；重大变更 → pending 等作者确认', '角色视界：applyMindObservations → character-minds/ + coverage', 'canon snapshot：ledger/canon.json（供下一章 buildCanonState）'], accent: C.gold, titleSize: 15.2, bodySize: 10.8 }))
  parts.push(box({ x: 488, y: r5, w: 416, h: h5, title: '摘要与状态 · 下一批/终章触发', lines: ['writeRolling → outline/rolling.md（batchDone / isLast）', 'appendStorySoFar → outline/story-so-far.md（只追加）', 'writeRollingVolume → outline/rolling-volume.md（长书窗口）', 'complete → maintenance.json status=done；isLast → book.toml stage=done', '失败：maintenance.json 保持 pending，下次 resumeMaintenance 补做'], titleSize: 15.2, bodySize: 10.8 }))
  parts.push(box({ x: 928, y: r5, w: 416, h: h5, title: '闭环：下一章 n+1 的上下文', lines: ['writeChapter(n+1) 重新 collectBook → buildContextPack：', 'story-so-far / rolling / rolling-volume / handoff 更近', 'facts / canon / character-minds（截至 n）→ 下一章视角', 'signals（上一章审校提醒）→ 下一章写手提示', 'references / series 只读参考；不进入正史，除非显式确认'], accent: C.jade, titleSize: 15.2, bodySize: 10.8 }))
  parts.push(arrow(464, 854, 488, 854)); parts.push(arrow(904, 854, 928, 854))
  parts.push(path('M 1022 742 L 1022 754 L 300 754 L 300 782'))
  // return loop around top
  parts.push(path('M 1344 854 L 1410 854 L 1410 52 L 40 52 L 40 144 L 48 144', C.jade, true))
  parts.push(`<text x="1200" y="956" text-anchor="end" font-size="11" fill="${C.inkSoft}">绿色虚线：n+1 章重新进入上下文闭环（上一章仅提供已落盘事实/摘要/提醒）</text>`)
  parts.push(`<text x="48" y="956" font-size="11" fill="${C.inkSoft}">红色虚线：报告指纹绑定；任一上游变化 → stale。强制定稿留痕 forced.jsonl。不通过 → 返回 needsReview，不写 main.md。</text>`)
  const svg2 = wrap(parts.join('\n'), 983, '章节生命周期真实数据流架构图', '从 writeChapter 读取 book.toml/outline/bible/facts/canon/rolling/minds/performance 与上下文装配、提示词和 llm 生成，到版本集、scanProse 确定性门、自动修复；审校 reviewChapter 报告绑定 text_hash/outline_hash/reviewer_version/reviewer_model/world_epoch 到 review-freshness 与 signals；revise/rewrite 写新版本；finalizeGuard 决定是否写 main.md、meta.toml、forced.jsonl、appearances/matrix/batch；afterFinalize 回写 facts/canon/character-minds/rolling/story-so-far/rolling-volume 并触发下一章上下文闭环。', W)
  await writeFile(join(outDir, 'plugin-chapter-lifecycle-flow.svg'), svg2, 'utf8')
}

console.log('generated:', join(outDir, 'git-publish-flow.svg'))
console.log('generated:', join(outDir, 'npm-publish-flow.svg'))
console.log('generated:', join(outDir, 'plugin-architecture-flow.svg'))
console.log('generated:', join(outDir, 'plugin-chapter-lifecycle-flow.svg'))
