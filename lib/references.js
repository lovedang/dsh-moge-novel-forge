/**
 * 墨阁 · 只读素材库 Reference Library（0.37.x）
 *
 * 素材书 / 摘录 / 文档 / 笔记以只读快照保存在 <书>/references/<id>/：
 *   reference.toml（来源、用途、权利标记、快照哈希） + source.md
 * 它们只通过 06_reference_evidence 进入创作上下文，带出处/定位/哈希；
 * 绝不自动写进本书的 bible/facts/minds/master。作者采纳要走确定性的写入口。
 */
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseToml, stringifyToml, writeTextAtomic } from './util.js'

export const REFERENCES_DIR = 'references'
export const REFERENCE_USES = ['style', 'world', 'plot', 'language']
const EVIDENCE_USES = ['world', 'plot', 'language']

function badRequest(message) {
  return Object.assign(new Error(message), { code: 'BAD_REQUEST' })
}

function refHash(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16)
}

function cleanId(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  if (/^[a-z0-9][a-z0-9-]{1,39}$/u.test(raw)) return raw
  return `ref-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
}

function cleanUses(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[,，\s]+/u)
  const uses = [...new Set(list.map(item => String(item ?? '').trim().toLowerCase()).filter(Boolean))]
  const invalid = uses.filter(item => !REFERENCE_USES.includes(item))
  if (invalid.length > 0) throw badRequest(`素材用途只能是 ${REFERENCE_USES.join(' / ')}；不认识：${invalid.join('、')}`)
  return uses.length > 0 ? uses : ['world']
}

function clipQuote(text, max = 360) {
  const s = String(text ?? '').replace(/\s+/gu, ' ').trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** 新建一份只读素材快照；已存在同 id 时拒绝（快照不可悄悄改写，要更新就换新 id）。 */
export async function saveReference(dir, input = {}) {
  const title = String(input.title ?? '').trim()
  if (title.length === 0) throw badRequest('素材需要一个标题。')
  if (title.length > 120) throw badRequest('素材标题最多 120 字。')
  const text = String(input.text ?? '').replace(/\r\n/gu, '\n').trim()
  if (text.length < 20) throw badRequest('素材正文太短了：至少给一段能参考的文字（20 字以上）。')
  if (text.length > 200000) throw badRequest('单份素材最多 200,000 字；更长的书请分段或一本拆成多份。')
  const id = cleanId(input.id ?? '')
  const folder = join(dir, REFERENCES_DIR, id)
  const existing = await readReference(dir, id).catch(() => null)
  if (existing) throw badRequest(`素材 id 已存在：${id}（只读快照不能覆盖；换一个 id 再导入）`)
  const uses = cleanUses(input.uses)
  const meta = {
    id,
    title,
    kind: ['book', 'excerpt', 'document', 'notes'].includes(String(input.kind)) ? String(input.kind) : 'excerpt',
    author: String(input.author ?? '').trim().slice(0, 80),
    rights: String(input.rights ?? '作者提供/仅供本书参考').trim().slice(0, 120),
    uses,
    tags: (Array.isArray(input.tags) ? input.tags : String(input.tags ?? '').split(/[,，\s]+/u)).map(tag => String(tag).trim()).filter(Boolean).slice(0, 20),
    read_only: true,
    snapshot: refHash(text),
    source_file: 'source.md',
    created_at: Date.now(),
  }
  await writeTextAtomic(join(folder, 'source.md'), `${text}\n`)
  await writeTextAtomic(join(folder, 'reference.toml'), `${stringifyToml(meta).trim()}\n`)
  return summaryOf(meta, text)
}

function summaryOf(meta, text = null) {
  const base = {
    id: meta.id,
    title: meta.title,
    kind: meta.kind,
    author: meta.author ?? '',
    rights: meta.rights ?? '',
    uses: Array.isArray(meta.uses) ? meta.uses : [meta.uses].filter(Boolean),
    tags: Array.isArray(meta.tags) ? meta.tags : meta.tags ? [meta.tags] : [],
    readOnly: true,
    snapshot: meta.snapshot,
    createdAt: Number(meta.created_at) || 0,
  }
  if (text !== null) {
    const bytes = Buffer.byteLength(text, 'utf8')
    base.chars = text.length
    base.bytes = bytes
    base.excerpt = clipQuote(text, 160)
    base.sourceFile = meta.source_file || 'source.md'
  }
  return base
}

export async function readReference(dir, id) {
  const safe = cleanId(id)
  const folder = join(dir, REFERENCES_DIR, safe)
  const rawMeta = await readFile(join(folder, 'reference.toml'), 'utf8').catch(() => null)
  if (rawMeta === null) return null
  const meta = parseToml(rawMeta)
  const text = (await readFile(join(folder, meta.source_file || 'source.md'), 'utf8')).replace(/\n$/u, '')
  return { ...summaryOf({ ...meta, id: meta.id || safe }, text), text, snapshotOk: refHash(text) === String(meta.snapshot ?? '') }
}

export async function listReferences(dir) {
  const entries = await readdir(join(dir, REFERENCES_DIR), { withFileTypes: true }).catch(() => [])
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const ref = await readReference(dir, entry.name).catch(() => null)
    if (!ref) continue
    const { text: _text, ...summary } = ref
    out.push(summary)
  }
  out.sort((a, b) => Number(b.createdAt) - Number(a.createdAt) || a.id.localeCompare(b.id))
  return { references: out, library: REFERENCES_DIR, note: '素材库只读；内容只进参考证据，不进入正史与角色视界。' }
}

/** 删除一份素材（作者主动）；已有提案仍保留快照哈希记录，不会因此写进正史。 */
export async function removeReference(dir, id) {
  const safe = cleanId(id)
  const folder = join(dir, REFERENCES_DIR, safe)
  const existed = await readReference(dir, safe).catch(() => null)
  if (!existed) throw badRequest('找不到这份素材。')
  const { rm } = await import('node:fs/promises')
  await rm(folder, { recursive: true, force: true })
  return { ok: true, id: safe }
}

/** 把正文拆成可引用的段落块；定位用「段 N」。 */
function chunksOf(text) {
  const paragraphs = String(text ?? '')
    .split(/\n\s*\n/gu)
    .map(item => item.replace(/\s+/gu, ' ').trim())
    .filter(item => item.length >= 8)
  if (paragraphs.length > 0) return paragraphs.slice(0, 400).map((quote, index) => ({ locator: `段 ${index + 1}`, quote }))
  const flat = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (!flat) return []
  const out = []
  for (let offset = 0, index = 1; offset < flat.length && out.length < 400; offset += 280, index += 1) {
    out.push({ locator: `段 ${index}`, quote: flat.slice(offset, offset + 320) })
  }
  return out
}

function looksLikeTerm(term) {
  const value = String(term ?? '').trim()
  if ([...value].length < 2) return false
  if (/^[0-9\s\p{P}]+$/u.test(value)) return false
  return true
}

/** 从章纲与出场卡提取检索词：人名/别名 + 文本去掉高频虚词后的二字词。 */
export function referenceTermsFor(book, outline = {}, extraText = '') {
  const terms = new Set()
  const add = term => {
    if (looksLikeTerm(term) && terms.size < 48) terms.add(String(term).trim())
  }
  for (const card of (book?.bible ?? []).filter(item => item.kind === 'character')) {
    add(card.data?.name)
    for (const alias of Array.isArray(card.data?.aliases) ? card.data.aliases : []) add(alias)
  }
  const source = [
    outline?.title,
    outline?.summary,
    outline?.goal,
    outline?.opposition,
    outline?.turn,
    outline?.cost,
    outline?.seam_open,
    outline?.seam_close,
    extraText,
  ]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/gu, ' ')
  for (const chunk of source.split(/[，。；：、！？,.!?;:\s]+/u)) {
    const chars = [...chunk].filter(ch => /[\u3400-\u9fffA-Za-z]/u.test(ch))
    if (chars.length >= 2 && chars.length <= 8) add(chars.join(''))
    for (let index = 0; index + 1 < chars.length; index += 1) add(`${chars[index]}${chars[index + 1]}`)
  }
  return [...terms]
}

/**
 * 按词检索素材片段（确定性 top-K）。style 专用素材不从「事实证据」通道混入；
 * 每段带 refId/定位/原文/快照哈希/权利标记。
 */
export async function retrieveReferenceEvidence(dir, { terms = [], uses = EVIDENCE_USES, limit = 3, maxBytes = 1600 } = {}) {
  const list = await listReferences(dir).catch(() => ({ references: [] }))
  if (list.references.length === 0) return { text: '', evidence: [], omitted: [] }
  const wanted = new Set(Array.isArray(terms) ? terms.filter(looksLikeTerm) : [])
  if (wanted.size === 0) return { text: '', evidence: [], omitted: [] }
  const allowedUses = new Set(uses)
  const candidates = []
  for (const summary of list.references) {
    if (!summary.uses.some(use => allowedUses.has(use))) continue
    const ref = await readReference(dir, summary.id).catch(() => null)
    if (!ref || ref.uses.every(use => use === 'style')) continue
    // 只读快照是素材出处的凭据：正文被手改/写坏后不再引用，避免拿旧快照哈希冒充原文。
    if (ref.snapshotOk !== true) continue
    for (const chunk of chunksOf(ref.text)) {
      let score = 0
      for (const term of wanted) if (chunk.quote.includes(term)) score += [...term].length >= 3 ? 3 : 2
      if (score === 0) continue
      candidates.push({ score, ref, chunk })
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.ref.id.localeCompare(b.ref.id) || a.chunk.locator.localeCompare(b.chunk.locator, 'zh'))
  const max = Math.max(1, Math.min(8, Math.trunc(Number(limit) || 3)))
  const budget = Math.max(200, Math.trunc(Number(maxBytes) || 1600))
  const evidence = []
  const omitted = []
  let used = 0
  for (const candidate of candidates) {
    if (evidence.length >= max) {
      omitted.push(candidate.ref.id)
      continue
    }
    const item = {
      refId: candidate.ref.id,
      title: candidate.ref.title,
      kind: candidate.ref.kind,
      uses: candidate.ref.uses,
      rights: candidate.ref.rights,
      snapshot: candidate.ref.snapshot,
      locator: candidate.chunk.locator,
      quote: clipQuote(candidate.chunk.quote, 360),
      score: candidate.score,
      hash: refHash(candidate.chunk.quote),
    }
    const line = `- [${item.refId}《${item.title}》· ${item.locator} · 用途 ${item.uses.join('/')}]「${item.quote}」\n  来源：${item.kind}${item.rights ? ` · ${item.rights}` : ''} · 快照 ${item.snapshot}`
    const bytes = Buffer.byteLength(line, 'utf8') + (evidence.length > 0 ? 2 : 0)
    if (used + bytes > budget && evidence.length > 0) {
      omitted.push(item.refId)
      continue
    }
    evidence.push(item)
    used += bytes
  }
  if (evidence.length === 0) return { text: '', evidence: [], omitted }
  const text = [
    '（以下为作者提供的外部参考素材，只作写法/氛围/灵感参考；不是本书已发生的事实，不得直接当正史或角色已知信息，采用前须作者确认。）',
    ...evidence.map(item => `- [${item.refId}《${item.title}》· ${item.locator} · 用途 ${item.uses.join('/')}]「${item.quote}」\n  来源：${item.kind}${item.rights ? ` · ${item.rights}` : ''} · 快照 ${item.snapshot}`),
  ].join('\n')
  return { text, evidence, omitted }
}

export function referenceBlockName() {
  return '参考素材证据（非正史·仅参考）'
}
