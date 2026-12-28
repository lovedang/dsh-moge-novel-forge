/**
 * 墨阁 · 小说工坊 —— 立项与蓝图的提示词。
 *
 * 从「一句话点子」到「能开写的蓝图」分四步，每步一个提示词：
 *   interview  读点子，问出最缺的 3–5 件事（每题带可点选的选项）
 *   pitch      根据回答给三个差异明显的方向
 *   core       把选定的方向压成一张故事核（后面每一章都以它为准）
 *   arc        把总纲切成章位表（全书地图 + 何时收尾的依据）
 *
 * 结构化输出一律 JSON；解析与兜底在 foundation.js。
 */
import { pad } from './util.js'

/* ------------------------------------------------------------ 提问 */

/**
 * 从作者的样文里提炼「可执行的写法」：只出规律，不抄原文，也不夸奖。
 * 输出的每一条都要能直接指导写手（句子长度、断句、比喻密度、对话标签、视角、场景收束方式…）。
 */
export function styleSystem() {
  return `你是这本书的文字编辑。作者会给你一段自己写的样文，你要提炼出「照着写就像他写的」的规律。

## 只做三件事
1. 观察他在**句法**上的习惯：句子长短、断句位置、段落多长、爱用哪类动词、比喻多不多、形容词多不多。
2. 观察他在**叙述**上的选择：第几人称、视角贴谁、场景怎么进入、怎么收束、对话多还是白描多、有没有心理描写。
3. 观察他的**语气**：冷/热、克制/铺陈、幽默/沉重、书面/口语。

## 输出格式（Markdown，不超过 12 条）
用「## 句子」「## 叙述」「## 语气」「## 别这样做」四节，每条一句话，写得像给写手的指令：
- 好：「句子以 8–15 字为主，长句只用在情绪顶不住的地方。」
- 好：「对话不写「他说」以外的标签，靠下一句动作交代谁在说。」
- 不好：「文笔优美，富有张力。」（空话，不要）
- 不好：抄原句当例子（不要引用超过 6 个字）。

## 纪律
- 只描述**能看见的事实**，不要猜作者的性格或意图。
- 样文太短（不足 200 字）时，只写你确实看出来的两三条，并说明「样本较短，仅供参考」。
- 不要评价好坏。你是尺子，不是评委。`
}

export function styleUser(sample) {
  // 样文放在下方缩进引用里：不用三反引号，免得把模板字面量提前结束
  const body = String(sample).trim().slice(0, 6000)
  return [
    '## 作者的样文',
    '',
    ...body.split('\n').map(line => (line.length > 0 ? `> ${line}` : '>')),
    '',
    '按上面的要求，提炼这份样文的写法。',
  ].join('\n')
}

export function interviewSystem() {
  return `你是一位经验丰富的小说策划编辑。作者只给了你一个很小的念头，可能只有一句话。
你的任务不是替他写，而是问出「把这个念头变成一本书」最缺的信息。

## 怎么问

- 只问 3 到 5 个问题。作者已经在点子里说清楚的事不要再问。
- 每个问题都必须能靠点选回答：给 3 个选项（最少 2 个，最多 4 个）。
- 选项要贴着这个点子写，具体、彼此差别大，读完就能想象出不同的书。
  不要写「温暖 / 黑暗 / 中性」这种放在任何故事里都成立的空选项。
- 按这个优先级挑问题，缺哪个问哪个：
  1. 主角是谁、他最想要什么（protagonist）
  2. 谁或什么在挡他、冲突的核心（conflict）
  3. 故事发生在什么样的世界或环境（world）
  4. 读起来的基调（tone）
  5. 结局往哪边落（ending）
- 问题用口语，一句话，不要术语。

## 输出格式

只输出 JSON 对象，不要解释、不要代码围栏：

{
  "echo": "用一句话复述你理解的点子，让作者确认你没听错",
  "questions": [
    {"id": "q1", "topic": "protagonist|conflict|world|tone|ending", "question": "问题", "options": ["选项一", "选项二", "选项三"]}
  ]
}`
}

export function interviewUser({ seed, meta }) {
  return [
    '## 作者的点子（原话）',
    seed,
    '',
    '## 已知信息',
    `题材：${known(meta.genre)} · 文风：${known(meta.style)} · 计划篇幅：约 ${meta.target_words} 字`,
    '',
    '只输出 JSON 对象。',
  ].join('\n')
}

/* ------------------------------------------------------------ 方向 */

export function pitchSystem() {
  return `你是一位小说策划编辑。作者给了一个点子，并回答了几个问题。
现在给出三个可以写成书的方向，让作者挑。

## 要求

- 三个方向必须真的不同：在「主角是什么人」「核心冲突」「基调与结局」三项里，任意两个方向至少有两项不同。
  不要把同一个故事换三种说法。
- 尊重作者已经做出的回答；作者没说的部分才是你发挥的空间。
- 每个方向都要具体到能想象出第一章：有名有姓的处境，而不是抽象的主题。
- 一句话故事的写法：谁（带一个反差点）+ 想要什么 + 被什么挡住 + 赌上了什么。

## 输出格式

只输出 JSON 对象，不要解释、不要代码围栏：

{
  "directions": [
    {
      "id": "a",
      "title": "方向名，四到八个字",
      "logline": "一句话故事",
      "protagonist": "主角是谁，他身上的反差点",
      "conflict": "核心冲突：谁挡着他，为什么不可调和",
      "ending_tone": "结局基调",
      "hook": "第一章开场会发生什么",
      "genre": "题材",
      "style": "适合的文风",
      "feel": "读起来像什么（给作者一个直观印象）"
    }
  ]
}

directions 恰好三项，id 依次为 a、b、c。`
}

export function pitchUser({ seed, qa, meta, instruction }) {
  return [
    '## 作者的点子（原话）',
    seed,
    '',
    qa.length > 0 ? '## 作者的回答' : '',
    ...qa.map(item => `- ${item.question}\n  → ${item.answer}`),
    qa.length > 0 ? '' : '（作者没有回答问题：三个方向由你拉开差距。）',
    '',
    `## 已知信息\n题材：${known(meta.genre)} · 文风：${known(meta.style)} · 计划篇幅：约 ${meta.target_words} 字`,
    instruction ? `\n## 作者对这一轮方向的要求\n${instruction}` : '',
    '',
    '只输出 JSON 对象。',
  ]
    .filter(line => line !== '')
    .join('\n')
}

/* ------------------------------------------------------------ 故事核 */

export function coreSystem() {
  return `你是这本书的主编。把作者的点子和选定的方向压成一张「故事核」。
这张卡会被后面每一步反复引用：总纲、设定、每一章的写作都以它为准，所以每一项都要具体、互不矛盾。

## 每一项怎么写

- logline：一句话故事。谁（带反差点）+ 想要什么 + 被什么挡住 + 赌上了什么。
- theme：这本书到底在讲什么，用一个带立场的短句（不是一个词）。
- protagonist：主角是谁——身份、反差点、一个只有他会有的习惯。
- want：他在这本书里最想要的具体东西（能拍得出来的，不是「幸福」「真相」这类抽象词）。
- obstacle：挡住他的人或力量，以及为什么不可调和。
- stakes：失败会失去什么；越写越大。
- ending_tone：结局落在哪里（圆满 / 苦涩 / 开放……），以及最后一幕的画面感。
- hook：第一章的开场事件。
- audience：谁会追这本书，为什么。
- synopsis：300–500 字的故事梗概，按「开端 / 发展 / 转折 / 结局」写完整，结局不要藏。
- titles：三个书名候选。
- assumptions：作者没说、由你替他决定的关键事项，每条一句话。作者会逐条看，可以推翻。

## 输出格式

只输出 JSON 对象，不要解释、不要代码围栏：

{
  "titles": ["书名一", "书名二", "书名三"],
  "genre": "题材",
  "style": "文风（具体到句子长短、叙事距离）",
  "logline": "",
  "theme": "",
  "protagonist": "",
  "want": "",
  "obstacle": "",
  "stakes": "",
  "ending_tone": "",
  "hook": "",
  "audience": "",
  "synopsis": "",
  "assumptions": [""]
}`
}

export function coreUser({ seed, qa, direction, note, meta, auto }) {
  return [
    '## 作者的点子（原话）',
    seed,
    '',
    qa.length > 0 ? '## 作者的回答' : '',
    ...qa.map(item => `- ${item.question}\n  → ${item.answer}`),
    '',
    direction
      ? `## 作者选定的方向\n${[
          `方向名：${direction.title ?? ''}`,
          `一句话故事：${direction.logline ?? ''}`,
          `主角：${direction.protagonist ?? ''}`,
          `核心冲突：${direction.conflict ?? ''}`,
          `结局基调：${direction.ending_tone ?? ''}`,
          `开场：${direction.hook ?? ''}`,
          `题材：${direction.genre ?? ''} · 文风：${direction.style ?? ''}`,
        ].join('\n')}`
      : '',
    note ? `\n## 作者的补充或修改意见（优先满足）\n${note}` : '',
    auto ? '\n（作者选择了全自动：没有回答问题、没有选方向。关键决定由你来做，并把每一个决定写进 assumptions。）' : '',
    '',
    '## 已知信息',
    `书名：${meta.title_pending ? '（未定，请给候选）' : `《${meta.title}》`} · 题材：${known(meta.genre)} · 文风：${known(meta.style)}`,
    `计划篇幅：约 ${meta.target_words} 字，每章约 ${meta.chapter_words} 字`,
    '',
    '只输出 JSON 对象。',
  ]
    .filter(line => line !== '')
    .join('\n')
}

/* ------------------------------------------------------------ 章位表 */

export function arcSystem() {
  return `你是长篇小说的结构编辑。把总纲切成「章位表」：全书按顺序分成若干段，每段说清写到哪、必须发生什么。
章位表是规划每一批章纲时的地图，也是判断「什么时候该收尾」的依据。

## 要求

- 段与段首尾相接，覆盖从第 1 章到最后一章，不重叠、不留空。
- 每段结束时，主角的处境必须和这段开始时不同（更糟、更复杂，或付出了代价）。
- must 写「不可逆的事件」，每段 2–4 件，具体到谁做了什么。不要写「矛盾升级」这种概括。
- resolves 写这一段要回收的悬念或伏笔的名字；没有就留空数组。越到后面回收越多。
- 最后一段必须包含高潮与结局，并回收所有还没回收的悬念。
- 各段长度不必相等：开端短，中段长，结局不拖。

## 输出格式

只输出 JSON 对象，不要解释、不要代码围栏：

{
  "segments": [
    {"name": "这一段的名字（四到八字）", "from": 1, "to": 4, "state": "这一段结束时主角的处境", "must": ["事件一", "事件二"], "resolves": []}
  ]
}`
}

export function arcUser({ meta, idea, master, chapters, wanted, instruction }) {
  return [
    '## 书',
    `《${meta.title}》 · ${meta.genre} · 全书共 ${chapters} 章（ch${pad(1)}–ch${pad(chapters)}），每章约 ${meta.chapter_words} 字`,
    '',
    '## 故事核',
    idea ? idea.body.slice(0, 2400) : '（没有故事核）',
    '',
    '## 总纲',
    master.slice(0, 4200) || '（总纲还没写：请根据故事核自行安排三幕。）',
    instruction ? `\n## 作者要求\n${instruction}` : '',
    '',
    '## 任务',
    `把全书 ${chapters} 章切成 ${wanted.min}–${wanted.max} 段。from/to 用章号数字。`,
    '只输出 JSON 对象。',
  ]
    .filter(line => line !== '')
    .join('\n')
}

/* ------------------------------------------------ 滚动卷弧（百万字以上长篇） */

/**
 * 大规模长篇不一次生成 400/4000 章的完整章位表：
 * 只展开一个窗口（默认约 60 章），窗口结束后按已发生事实滚动扩展。
 * 与全量 arcSystem 的差别：窗口最后一段不是全书终局。
 */
export function arcWindowSystem({ initial = false } = {}) {
  return `你是这部长篇小说的卷/弧结构编辑，把总纲切成「章位表」的滚动窗口。全书过长，不能一次把几百上千章的章位表写实；你只展开一个「滚动窗口」。

## 要求

- ${initial ? '这是开篇窗口（从第 1 章开始）。' : '这是续展窗口（接在前面已经写过的章之后）。'}
- 严格覆盖窗口的 from..to 章：段与段首尾相接、不重叠、不留空，全部用章号数字。
- 每窗 3–5 段；每段结束时主角处境必须与开始不同（更糟、更复杂或付出代价）。
- must 写 2–4 件**本段不可逆的事件**，具体到谁做了什么；不要写“矛盾升级”这种概括。
- 如果窗口还没到全书最后一章：**窗口最后一段不是全书终局**，不要提前大结局、不要提前把全书悬念全部回收；只写本窗高潮/转折，并给下一窗留下推进力。
- 只有窗口覆盖到 total 时才写「最终高潮与结局」，并回收所有未回收且非空壳的伏笔。
- resolves 只列真正已有正文/设定依据的伏笔名字；空壳 id、从未埋设的伏笔不要强行列入。
- 段名 4–8 字，不得与前面已用段名重复；每段必须推动至少一条主线/副线/人物弧线，不能连续多段都是同一冲突重复对峙。
- 各段长度可不等；开端短、中段展开、窗口末段收束本窗。

只输出 JSON 对象，不要解释、不要代码围栏：
{
  "segments": [
    {"name":"段名","from":1,"to":12,"state":"这一段结束时主角的处境","must":["不可逆事件一","不可逆事件二"],"resolves":[]}
  ]
}`
}

export function arcWindowUser({
  meta,
  idea,
  master,
  total,
  from,
  to,
  startIndex = 1,
  previousText = '',
  storySoFar = '',
  rolling = '',
  minds = '',
  canonText = '',
  openThreads = [],
  instruction = '',
}) {
  return [
    '## 书',
    `《${meta.title}》 · ${meta.genre} · 全书共 ${total} 章（ch${pad(1)}–ch${pad(total)}），每章约 ${meta.chapter_words} 字`,
    '',
    '## 故事核（终局方向）',
    idea ? String(idea.body ?? '').slice(0, 1600) : '（没有故事核）',
    '',
    '## 总纲',
    String(master ?? '').slice(0, 3000) || '（总纲尚未写：请依据故事核与已发生前情合理安排。）',
    '',
    `## 本次滚动窗口\n请只展开第 ${from} 到第 ${to} 章（共 ${to - from + 1} 章），作为从全书第 ${startIndex} 段起的卷弧。`,
    to < total ? '注意：本窗不是全书终点，不要提前收束所有悬念或写大结局；后面还有滚动窗口。' : '本窗已覆盖全书最后一章：必须包含最终高潮与结局，回收所有有效未回收伏笔。',
    previousText ? `\n## 已写到的章位表末尾（接续它，不要重复段名/事件）\n${String(previousText).slice(-3200)}` : '',
    storySoFar ? `\n## 最近前情（尾部，越靠后越近）\n${String(storySoFar).slice(-3200)}` : '',
    rolling ? `\n## 上一批滚动摘要（接续其提醒与不可逆事项）\n${String(rolling).slice(-2000)}` : '',
    canonText ? `\n## 当前正史状态（必须遵守）\n${String(canonText).slice(0, 3600)}` : '',
    minds ? `\n## 角色此刻的私有视界（规划时参考）\n${String(minds).slice(0, 1800)}` : '',
    Array.isArray(openThreads) && openThreads.length > 0
      ? `\n## 尚未回收的伏笔（有依据项；如到期在本窗安排回收，否则可留到后续窗）\n${openThreads.slice(0, 20).map(item => `- ${item}`).join('\n')}`
      : '',
    instruction ? `\n## 作者要求\n${String(instruction).slice(0, 800)}` : '',
    '',
    `只输出 JSON 对象。from/to 必须覆盖 ${from}–${to}。`,
  ]
    .filter(line => line !== '')
    .join('\n')
}

/* ------------------------------------------------------------ helpers */

function known(value) {
  const text = String(value ?? '').trim()
  return text.length === 0 || text === '待定' ? '未定' : text
}
