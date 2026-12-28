/**
 * 墨阁 · 设定卡的智能起草 / 从文字提取（阶段 1 第二刀）
 * 纯提示词与归一化，不写文件：面板 /ai/assist(mode:'card-draft'|'card-extract') 只返回建议，作者采用后仍走 /card 保存。
 */
import { authorRulesBlock } from './ai.js'

const clip = (value, max) => String(value ?? '').trim().slice(0, max)
const CARD_SPECIAL_FIELDS = new Set(['adjacent', 'relations', 'control_history', 'holds', 'color'])

export function buildCardDraftPrompt({ meta, folder, schema, draft = {}, sourceText = '', instruction = '', names = [] } = {}) {
  const fields = (schema?.fields ?? []).filter(field => !CARD_SPECIAL_FIELDS.has(field.key))
  const sections = (schema?.sections ?? []).filter(title => title !== '言行史')
  const fieldLines = fields
    .map(field => `- ${field.key}（${field.label}）${field.list ? '：字符串数组' : field.number ? '：整数' : field.ref ? `：一张卡的 id（来自 ${field.ref}，拿不准就留空）` : '：字符串'}`)
    .join('\n')
  const draftFields = {}
  for (const field of fields) {
    const value = draft?.fields?.[field.key]
    if (value === undefined || value === null) continue
    if (field.list ? (Array.isArray(value) ? value.length === 0 : !String(value).trim()) : !String(value).trim()) continue
    draftFields[field.key] = field.list
      ? (Array.isArray(value) ? value : [value]).map(item => clip(item, 80)).filter(Boolean).slice(0, 20)
      : clip(Array.isArray(value) ? value.join('、') : value, field.number ? 40 : 500)
  }
  const draftSections = sections
    .map(title => ({ title, text: clip(draft?.sections?.find(section => section?.title === title)?.text, 1600) }))
    .filter(section => section.text.length > 0)
  const extraction = clip(sourceText, 5000)
  const system = `你是「墨阁」的设定编辑。请为下面这张「${schema?.label ?? folder}」卡写一版可用内容，只输出 JSON 对象，不要解释、不要代码围栏。

## 输出格式
{"fields": {"字段 key": "值"}, "sections": [{"title":"小节名","text":"正文"}]}

## 可用字段（只能用这些 key）
${fieldLines || '（没有结构化字段）'}

## 可用小节（只能用这些 title）
${sections.join('、') || '（没有小节）'}

## 规则
- 已有内容代表作者的意思：尽量保留，只补空项、把含糊处说具体；除非作者在要求里明确要改。
- 只写这张卡该知道的事，不要写成百科。人物要具体到可拍成一场戏：外貌是一个镜头能拍到的细节，性格写行为倾向，秘密写一条，动机写「想要什么、为什么是现在」。
- 引用其他卡时，只能用后面提供的 id；拿不准就留空。不要编造与已有设定冲突的事实。
- 列表字段用字符串数组；数字用整数；不要输出 schema 以外的字段或小节（尤其不要写言行史/邻接/关系/易主史/持有/地图颜色）。
- 正文小节每段 60–220 字；文风符合本书。

${authorRulesBlock(meta)}`
  const user = [
    `## 这本书`,
    `《${meta?.title ?? '未命名'}》· ${meta?.genre ?? '未定'} · 文风：${meta?.style ?? '未定'}`,
    names && names.length > 0 ? `## 已有设定卡（可引用的 id）\n${names.slice(0, 80).join('\n')}` : '',
    extraction ? `## 作者给的文字（从中提取能确定的设定；没提到的留空，不编造）\n${extraction}` : '',
    Object.keys(draftFields).length > 0 || draftSections.length > 0
      ? `## 这张卡当前的内容（尽量保留）\n${JSON.stringify({ fields: draftFields, sections: draftSections })}`
      : '（这张卡还是空的。）',
    instruction ? `## 作者对这一版的要求\n${clip(instruction, 500)}` : '',
    '只输出 JSON 对象。',
  ]
    .filter(Boolean)
    .join('\n\n')
  return { system, user, fields, sections }
}

export function normalizeCardDraft(value, schema) {
  const raw = value && typeof value === 'object' ? value : {}
  const fields = {}
  for (const field of schema?.fields ?? []) {
    if (CARD_SPECIAL_FIELDS.has(field.key)) continue
    const suggestion = raw?.fields?.[field.key]
    if (suggestion === undefined || suggestion === null) continue
    if (field.list) {
      const list = Array.isArray(suggestion) ? suggestion : String(suggestion).split(/[、,，]/u)
      const cleaned = list.map(item => clip(item, 100)).filter(Boolean).slice(0, 20)
      if (cleaned.length > 0) fields[field.key] = cleaned
    } else if (field.number) {
      const number = Number(suggestion)
      if (Number.isFinite(number) && String(suggestion).trim() !== '') fields[field.key] = number
    } else {
      const text = clip(Array.isArray(suggestion) ? suggestion.join('、') : suggestion, 1500)
      if (text.length > 0) fields[field.key] = text
    }
  }
  const byTitle = new Map(
    (Array.isArray(raw?.sections) ? raw.sections : [])
      .filter(section => section && typeof section === 'object' && typeof section.title === 'string')
      .map(section => [section.title.trim(), clip(section.text, 2500)]),
  )
  const sections = (schema?.sections ?? [])
    .filter(title => title !== '言行史')
    .map(title => ({ title, text: byTitle.get(title) ?? '' }))
    .filter(section => section.text.length > 0)
  if (Object.keys(fields).length === 0 && sections.length === 0) return null
  return { fields, sections }
}

export const CARD_SPECIAL_KEYS = CARD_SPECIAL_FIELDS

/**
 * 「从一段文字新建卡」：先判断该建成哪一类设定卡（只能从现有类型里选），再抽出可确定的字段与小节。
 * 返回建议，不写文件；作者确认后仍走 /card 建卡。
 */
export function buildCardNewPrompt({ meta, folders, sourceText = '', instruction = '', names = [] } = {}) {
  const catalog = (folders ?? [])
    .map(({ folder, label, fields, sections }) => {
      const list = (fields ?? [])
        .filter(field => !CARD_SPECIAL_FIELDS.has(field.key) && field.key !== 'name')
        .map(field => `${field.key}${field.list ? '[]' : ''}`)
        .join('、')
      const sectionList = (sections ?? []).filter(title => title !== '言行史').join('、')
      return `- ${folder}（${label}）：字段 ${list || '无'}；小节 ${sectionList || '无'}`
    })
    .join('\n')
  const system = `你是「墨阁」的设定编辑。作者会给你一段文字，请判断它该建成哪一类设定卡，并把能确定的内容整理成一张卡。

只输出 JSON 对象，不要解释、不要代码围栏。

## 输出格式
{"folder": "卡类 key", "fields": {"字段 key": "值"}, "sections": [{"title":"小节名","text":"正文"}]}

## 可选的卡类（folder 只能是这些 key）
${catalog || '（没有可用的卡类）'}

## 规则
- 先判断这段文字的主角是什么：一个人 → characters，一个组织/门派/公司 → factions，一处地方 → locations，一件物品 → items，世界规则/力量体系/年表 → worldview/power/timeline，人物关系 → relationships，伏笔或情节线 → foreshadowings/plotlines。
- 拿不准时选最贴近的一个，不要输出清单里没有的 folder。
- 名字字段（name）必须给出：从文字里找最自然的名字；文字里没有明确名字就用最短的指代（如「码头上的老人」）。
- 只写文字里能确定的：没提到的不编、留空。不要输出邻接/关系/易主史/持有/地图颜色/言行史。
- 列表字段用字符串数组；数字用整数；小节正文每段 40–200 字。

${authorRulesBlock(meta)}`
  const user = [
    `## 这本书`,
    `《${meta?.title ?? '未命名'}》· ${meta?.genre ?? '未定'} · 文风：${meta?.style ?? '未定'}`,
    names && names.length > 0 ? `## 已有设定卡（可引用的 id；引用时只能用这些）\n${names.slice(0, 80).join('\n')}` : '',
    `## 作者给的文字\n${clip(sourceText, 6000)}`,
    instruction ? `## 作者的要求\n${clip(instruction, 500)}` : '',
    '只输出 JSON 对象。',
  ]
    .filter(Boolean)
    .join('\n\n')
  return { system, user }
}

/**
 * 归一化「新建卡」建议：folder 必须在允许列表里；没有可用字段也没有小节时视为失败。
 * @returns {{folder:string, fields:object, sections:Array<{title:string,text:string}>}|null}
 */
export function normalizeCardNew(value, folders) {
  const raw = value && typeof value === 'object' ? value : {}
  const allowed = new Map((folders ?? []).map(item => [item.folder, item]))
  const folder = clip(raw?.folder, 40)
  const spec = allowed.get(folder)
  if (!spec) return null
  const draft = normalizeCardDraft(raw, spec)
  // 模型可能只给了类型、没给任何可用的字段/小节：这里返回 null 让上层报「没判断出来」，
  // 不要在后面 draft.fields 上抛 TypeError。
  if (!draft) return null
  const name = clip(raw?.fields?.name, 120)
  if (name.length > 0) draft.fields.name = name
  if (Object.keys(draft.fields).length === 0 && draft.sections.length === 0) return null
  if (Object.keys(draft.fields).length === 0) return null
  return { folder, fields: draft.fields, sections: draft.sections }
}
