/**
 * 墨阁 · 提案收件箱（0.37.0）
 *
 * AI 辅助、角色代理等只产「提案」，不直接写正史。每次生成都落一份
 * ledger/proposals/<id>.json，带 kind / 目标 / 依据版本 / 状态；
 * 作者采用或拒绝后用 resolveProposal 标状态。真正写盘仍走各对象原有接口。
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pad, writeTextAtomic } from './util.js'

export const PROPOSALS_DIR = join('ledger', 'proposals')

function newId() {
  return `prop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

export async function createProposal(dir, input = {}) {
  const record = {
    id: newId(),
    kind: String(input.kind ?? 'general'),
    chapter: Number.isFinite(Number(input.chapter)) && Number(input.chapter) > 0 ? Math.round(Number(input.chapter)) : null,
    characterId: String(input.characterId ?? ''),
    target: String(input.target ?? ''),
    title: String(input.title ?? '').slice(0, 120),
    source: String(input.source ?? 'panel'),
    baseVersion: String(input.baseVersion ?? ''),
    status: 'pending',
    createdAt: Date.now(),
    payload: input.payload ?? {},
  }
  await writeTextAtomic(join(dir, PROPOSALS_DIR, `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`)
  return record
}

export async function readProposal(dir, id) {
  const safe = String(id ?? '').replace(/[^a-zA-Z0-9_-]/gu, '')
  if (!safe) return null
  try {
    return JSON.parse(await readFile(join(dir, PROPOSALS_DIR, `${safe}.json`), 'utf8'))
  } catch {
    return null
  }
}

export async function listProposals(dir, { status = '', limit = 100 } = {}) {
  const entries = await readdir(join(dir, PROPOSALS_DIR)).catch(() => [])
  const out = []
  for (const name of entries) {
    if (!name.endsWith('.json')) continue
    try {
      const item = JSON.parse(await readFile(join(dir, PROPOSALS_DIR, name), 'utf8'))
      if (!status || item.status === status) out.push(item)
    } catch {
      // 坏掉的提案文件不影响其它提案
    }
  }
  out.sort((a, b) => Number(b.createdAt) - Number(a.createdAt))
  return out.slice(0, Math.max(1, Math.trunc(Number(limit) || 100)))
}

export async function resolveProposal(dir, id, { action = 'adopt', note = '', adoptedAs = '' } = {}) {
  const record = await readProposal(dir, id)
  if (!record) throw Object.assign(new Error('找不到这条提案，可能已经被清理。'), { code: 'BAD_REQUEST' })
  if (record.status !== 'pending') throw Object.assign(new Error(`这条提案已经处理过了（${record.status}）。`), { code: 'BAD_REQUEST' })
  const status = action === 'reject' ? 'rejected' : action === 'adopt' ? 'adopted' : ''
  if (!status) throw Object.assign(new Error('提案处理动作只能是 adopt 或 reject。'), { code: 'BAD_REQUEST' })
  record.status = status
  record.note = String(note ?? '').slice(0, 500)
  if (adoptedAs) record.adoptedAs = String(adoptedAs).slice(0, 80)
  record.resolvedAt = Date.now()
  await writeTextAtomic(join(dir, PROPOSALS_DIR, `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`)
  return record
}

export function proposalTitle(kind, chapter, extra = '') {
  const map = {
    character_act: '角色代理',
    ai_intent: '这次怎么写',
    'ai_assist:outline-draft': '章纲起草',
    'ai_assist:edit': '选段改写',
    'ai_assist:card-draft': '设定卡补全',
    'ai_assist:card-extract': '设定卡提取',
    'ai_assist:card-new': '从文字建卡',
    reference_adopt: '素材采纳提案',
  }
  return `${map[kind] ?? kind}${chapter ? ` · 第 ${pad(chapter)} 章` : ''}${extra ? ` · ${extra}` : ''}`
}
