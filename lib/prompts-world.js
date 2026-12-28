/**
 * 墨阁 · 小说工坊 —— 世界设定的提示词（三轮）。
 *
 *   第一轮 core   人物、势力、板块（地图上的领土）、据点
 *   第二轮 world  世界规则、力量体系、关键物品、大事记（按题材取舍）
 *   第三轮 links  板块邻接与路程、势力关系、人物关系、情节线、伏笔
 *
 * 后一轮只引用前一轮已经存在的 id，所以卡片之间的指向不会悬空。
 * 字段约定：英文键 = 结构化字段（进 frontmatter）；中文键 = 描述性段落（进正文）。
 */

import { narrativeCapacity } from './length-policy.js'

export const TERRAINS = ['平原', '山地', '森林', '荒漠', '沼泽', '雪原', '草原', '丘陵', '海域', '城区', '水域', '郊野']
export const DIRECTIONS = ['北', '东北', '东', '东南', '南', '西南', '西', '西北', '中']

const COMMON = `## 通用规则

- 每一条设定都要能被写成一场戏：写镜头拍得到的细节、可以被违反的规则、会引发冲突的目标。不要写百科条目。
- id 用英文小写加短横线，带规定的前缀（char. / fac. / loc. / item. / world. / power. / tl. / rel. / plot. / fs.）。
- 引用别的卡时只写它的 id；没有就写空串，不要编一个不存在的 id。
- 只输出 JSON 对象，不要解释、不要代码围栏。`

/* ------------------------------------------------------------ 第一轮 */

export function worldCoreSystem() {
  return `你是这本书的设定编辑。你写下的东西会被当作事实反复引用，所以必须具体、互不矛盾。
这一轮搭骨架：谁在场、分属哪些势力、世界分成哪几块、关键地点在哪。

## 人物

- 外貌写镜头能拍到的细节；性格写行为倾向，不是形容词清单。
- 语言习惯要具体到口头禅、句式长短、爱不爱反问；主要角色之间必须能遮住名字仍分辨谁在说，不能都写同一种省略式短句。
- 动机写「他想要什么、为什么是现在」；秘密至少一条；底线写「他绝不做什么」。
- 主角（protagonist）与对手（antagonist）各一名，其余是重要配角（major）或功能配角（supporting）。

## 势力

国家、门派、公司、家族、帮派、机构都算势力，用 type 说明是哪一种。
每个势力写清：怎么运转、想要什么、凭什么（实力）、内部哪里有裂缝。

## 板块与据点

- 板块（regions）是地图上的一块领土：一个州郡、一片山区、一个城区。相邻的板块在地图上会画在一起。
- 每个板块写：地形（${TERRAINS.join(' / ')} 之一）、大小（small / medium / large）、归属势力（无主之地留空串）、
  在全图的大致方位（${DIRECTIONS.join(' / ')} 之一）。
- 据点（sites）是板块里的具体地点：都城、关隘、书店、码头、遗迹。type 写 city（城镇级）或 site（单个地点）；parent 写它所在板块的 id。
- 某个势力的都城或总部，在 capital_of 里写该势力的 id。
- 地点的描述写空间结构、声音、气味、谁在这里出入。

${COMMON}

## 输出格式

{
  "factions": [{"id":"fac.xxx","name":"","type":"国家|门派|公司|家族|帮派|机构|组织","leader":"领袖姓名","组织方式":"","目标":"","实力":"","内部矛盾":""}],
  "regions": [{"id":"loc.xxx","name":"","terrain":"","size":"small|medium|large","faction":"fac.xxx 或空串","direction":"","描述":""}],
  "sites": [{"id":"loc.yyy","name":"","type":"city|site","parent":"loc.xxx","capital_of":"fac.xxx 或空串","描述":""}],
  "characters": [{"id":"char.xxx","name":"","aliases":[],"importance":"protagonist|antagonist|major|supporting","age":"","role":"身份","faction":"fac.xxx 或空串","location":"loc.yyy","外貌":"","性格":"","语言习惯":"","动机":"","秘密":"","底线":"","成长弧线":""}]
}`
}

export function worldCoreUser({ meta, idea, master, arc, scale, counts, instruction, existing }) {
  return [
    '## 书',
    `《${meta.title}》 · 题材：${meta.genre} · 文风：${meta.style} · 全书约 ${meta.target_words} 字`,
    '',
    '## 故事核',
    idea ? idea.body.slice(0, 2600) : '（没有故事核：请从书名与题材推导。）',
    '',
    master ? `## 总纲\n${master.slice(0, 2600)}` : '',
    arc ? `\n## 章位表\n${arc.slice(0, 1400)}` : '',
    existing ? `\n## 已有设定（不要重复，id 也不要重名）\n${existing}` : '',
    instruction ? `\n## 作者对设定的要求（优先满足）\n${instruction}` : '',
    '',
    '## 任务',
    `地图比例尺：${scale === 'world' ? '世界级——板块是国土、州郡、大陆上的区域。' : '城市级——板块是城区、街区、郊县、水域。'}`,
    `数量：人物 ${counts.characters} 名（含主角与对手）；势力 ${counts.factions} 个；板块 ${counts.regions} 块；据点 ${counts.sites} 处。`,
    '每个势力至少占有一块板块；主角开场所在的据点必须存在。',
    '只输出 JSON 对象。',
  ]
    .filter(line => line !== '')
    .join('\n')
}

/* ------------------------------------------------------------ 第二轮 */

export function worldExtraSystem({ speculative }) {
  return `你是这本书的设定编辑。骨架已经有了（人物、势力、地点），这一轮补世界的「规矩」和「东西」。

## 写什么

- 世界规则（worldview）：一条规则一张卡。写清规则本身，以及违反它会发生什么。规则要能制造困境。
${speculative ? '- 力量体系（power）：等级怎么分、怎么获得、代价是什么、上限在哪。代价要真的疼。' : '- 力量体系（power）：这本书是现实向的，power 留空数组。'}
- 关键物品（items）：信物、武器、文件、线索。写来历、外观、作用，以及使用它的代价或限制。owner 写持有者的人物 id，location 写它所在的地点 id。涉及真伪/原件/替换的物证（真碑/假碑、正本/仿本、真凿/仿凿）必须写 truth_group（同一真伪组的共同名）、truth_value（真/假）、state（当前状态，如“两块拼合”“已烧成灰”）；被新证据推翻的旧真品写 truth_status:"retired"。同一 truth_group 同时只能有一个有效真品，其余写清是假、残件或已被替换。
- 大事记（timeline）：故事开始之前发生、至今仍在起作用的事件。story_date 写故事内的时间（「十二年前」「永安三年冬」）。

${COMMON}

## 输出格式

{
  "worldview": [{"id":"world.xxx","name":"","scope":"适用范围","规则":"","违反的后果":""}],
  "power": [{"id":"power.xxx","name":"","等级":"","获取方式":"","代价":"","上限":""}],
  "items": [{"id":"item.xxx","name":"","type":"武器|信物|文件|线索|器物","owner":"char.xxx 或空串","location":"loc.xxx 或空串","state":"","truth_group":"","truth_value":"真|假|空串","truth_status":"active|retired","来历":"","外观":"","作用":"","代价":""}],
  "timeline": [{"id":"tl.xxx","name":"","story_date":"","事件":""}]
}`
}

export function worldExtraUser({ meta, idea, roster, counts, instruction }) {
  return [
    '## 书',
    `《${meta.title}》 · 题材：${meta.genre} · 文风：${meta.style}`,
    '',
    '## 故事核',
    idea ? idea.body.slice(0, 2000) : '（没有故事核）',
    '',
    '## 已有的人物、势力、地点（引用时只用这些 id）',
    roster,
    instruction ? `\n## 作者对设定的要求（优先满足）\n${instruction}` : '',
    '',
    '## 任务',
    `数量：世界规则 ${counts.worldview} 条；力量体系 ${counts.power} 张；关键物品 ${counts.items} 件；大事记 ${counts.timeline} 条。`,
    '只输出 JSON 对象。',
  ]
    .filter(line => line !== '')
    .join('\n')
}

/* ------------------------------------------------------------ 第三轮 */

export function worldLinksSystem() {
  return `你是这本书的设定编辑。人物、势力、地点、物品都有了，这一轮把它们连起来。

## 写什么

- 板块邻接（adjacent）：哪两块板块接壤、靠什么相通（山口 / 官道 / 渡口 / 桥 / 航线）、走一趟要多久。
  路程写成人话并带数字：「步行五日」「骑马两日」「地铁二十分钟」「乘船半月」。
  每块板块至少和一块相邻；整张图要连通。隔着海的写航线。
- 势力关系（faction_relations）：同盟 / 敌对 / 附庸 / 竞争 / 中立，以及原因。
- 人物关系（relationships）：谁和谁、什么关系、现在的温度（亲近 / 紧张 / 敌对 / 冷淡），以及一句会在戏里爆发的隐患。
- 情节线（plotlines）：一条主线加两到三条副线。span 写章号范围，max_gap_chapters 写最多隔几章必须推进一次。
- 伏笔（foreshadowings）：读者第一次看到什么、计划哪一章埋、哪一章收。回收章号不得超过全书总章数。

${COMMON}

## 输出格式

{
  "adjacent": [{"a":"loc.xxx","b":"loc.yyy","via":"","travel":""}],
  "faction_relations": [{"a":"fac.xxx","b":"fac.yyy","kind":"同盟|敌对|附庸|竞争|中立","reason":""}],
  "relationships": [{"id":"rel.xxx","subject":"char.xxx","object":"char.yyy","kind":"","temperature":"亲近|紧张|敌对|冷淡","描述":""}],
  "plotlines": [{"id":"plot.main","name":"","kind":"main|sub","span":"ch001-ch020","max_gap_chapters":8,"描述":""}],
  "foreshadowings": [{"id":"fs.xxx","name":"","plant_chapter":1,"plan_resolve_chapter":10,"status":"待埋","描述":""}]
}`
}

export function worldLinksUser({ meta, idea, arc, roster, regions, chapters, counts, instruction }) {
  const resolveBudget = narrativeCapacity(meta?.chapter_words).resolves
  return [
    '## 书',
    `《${meta.title}》 · 题材：${meta.genre} · 全书共 ${chapters} 章`,
    '',
    '## 故事核',
    idea ? idea.body.slice(0, 1800) : '（没有故事核）',
    '',
    arc ? `## 章位表\n${arc.slice(0, 1600)}\n` : '',
    '## 已有的人物、势力、地点、物品（引用时只用这些 id）',
    roster,
    '',
    '## 板块（只有这些可以出现在 adjacent 里）',
    regions,
    instruction ? `\n## 作者对设定的要求（优先满足）\n${instruction}` : '',
    '',
    '## 任务',
    `数量：人物关系 ${counts.relationships} 条；情节线 1 条主线 + ${counts.sublines} 条副线；伏笔 ${counts.foreshadowings} 个。`,
    `伏笔计划回收章要分散在全书中，不要多个都排在最后一章；每章最多安排 ${resolveBudget} 条计划回收（本书目标每章约 ${Number(meta?.chapter_words) || 0} 字）；全书伏笔总数不要超过 ${chapters} 章 × ${resolveBudget} 条 = ${chapters * resolveBudget}。`,
    'adjacent 要覆盖每一块板块；faction_relations 覆盖每一对有来往的势力。',
    '只输出 JSON 对象。',
  ]
    .filter(line => line !== '')
    .join('\n')
}
