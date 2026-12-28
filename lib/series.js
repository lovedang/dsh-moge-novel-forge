/**
 * 墨阁 · 系列书层（0.37.x）
 *
 * 可选父层：书仍是独立目录（自己的章/锁/预算/角色视界），系列只提供
 *   · 不可变发布正史 revisions/rNNNN.md；
 *   · 每本书 book.toml [series] 声明 id / slot / reads_through 冻结快照；
 *   · 上下文只读声明的 reads_through，不读系列最新 revision（防剧透）。
 * 发布进系列正史必须作者显式确认（panel /series/publish confirm:true），完本不自动发布。
 */
import { readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { pad, parseToml, readTextOr, stringifyToml, writeTextAtomic } from './util.js'
import { readBookMeta, writeBookMeta } from './book.js'

export const SERIES_DIR = '.series'

function badRequest(message) {
  return Object.assign(new Error(message), { code: 'BAD_REQUEST' })
}

function seriesIdOf(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  return /^[a-z0-9][a-z0-9-]{1,47}$/u.test(raw) ? raw : null
}

function seriesRoot(dir, id) {
  return join(dirname(resolve(dir)), SERIES_DIR, id)
}

function revFile(root, revision) {
  return join(root, 'revisions', `r${pad(revision, 4)}.md`)
}

async function readSeriesMeta(root) {
  const raw = await readTextOr(join(root, 'series.toml'), null)
  if (raw === null) return null
  const parsed = parseToml(raw)
  return {
    id: String(parsed.id ?? ''),
    title: String(parsed.title ?? ''),
    revision: Math.max(0, Math.round(Number(parsed.revision) || 0)),
    createdAt: Number(parsed.created_at) || 0,
    updatedAt: Number(parsed.updated_at) || 0,
    publishedBy: String(parsed.published_by ?? ''),
    updatedBook: String(parsed.updated_book ?? ''),
  }
}

/** 当前书声明的系列（若未加入系列返回 null）。 */
export function seriesConfigOf(meta) {
  const s = meta?.series
  if (!s || typeof s !== 'object') return null
  const id = seriesIdOf(s.id)
  if (!id) return null
  return {
    id,
    slot: Number.isFinite(Number(s.slot)) ? Number(s.slot) : 0,
    storyOrder: Number.isFinite(Number(s.story_order)) ? Number(s.story_order) : 0,
    readsThrough: Math.max(0, Math.round(Number(s.reads_through) || 0)),
    title: String(s.title ?? ''),
  }
}

/** 列出同一父目录下加入了同一系列的兄弟书（扫描 novels/ 同级的直接子目录）。 */
export async function listSeriesBooks(dir, id) {
  const parent = dirname(resolve(dir))
  const { readdir } = await import('node:fs/promises')
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => [])
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === SERIES_DIR) continue
    const bookDir = join(parent, entry.name)
    const meta = await readBookMeta(bookDir).catch(() => null)
    const cfg = meta ? seriesConfigOf(meta) : null
    if (!cfg || cfg.id !== id) continue
    out.push({
      dir: bookDir,
      title: String(meta.title ?? ''),
      slug: basename(bookDir),
      slot: cfg.slot,
      storyOrder: cfg.storyOrder,
      readsThrough: cfg.readsThrough,
    })
  }
  out.sort((a, b) => a.slot - b.slot || a.storyOrder - b.storyOrder || a.title.localeCompare(b.title))
  return out
}

/**
 * 把一本书加入（或创建）系列。只写本书的 book.toml 与 series 目录，不改正文。
 * reads_through 省略时：新书加入既有系列 → 当前 revision；新建系列 → 0。
 * 显式给 reads_through 时钳制在 [0, current]。
 */
export async function joinSeries(dir, { id = '', title = '', slot, storyOrder, readsThrough } = {}) {
  const meta = await readBookMeta(dir)
  const existingCfg = seriesConfigOf(meta)
  const wantedId = seriesIdOf(id || existingCfg?.id || '')
  if (!wantedId) throw badRequest('系列 id 只能用小写字母、数字、短横线（2–48 位），例如 shen-yan。')
  if (existingCfg && existingCfg.id !== wantedId) throw badRequest(`这本书已经加入系列 ${existingCfg.id}；先不要跨系列改挂。`)
  const root = seriesRoot(dir, wantedId)
  let series = await readSeriesMeta(root)
  const fresh = !series
  if (fresh) {
    const cleanTitle = String(title ?? '').trim() || wantedId
    series = {
      id: wantedId,
      title: cleanTitle.slice(0, 80),
      revision: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      publishedBy: '',
      updatedBook: '',
    }
    await writeTextAtomic(join(root, 'revisions', 'r0000.md'), '')
    await writeTextAtomic(join(root, 'series.toml'), `${stringifyToml({
      id: series.id,
      title: series.title,
      revision: 0,
      created_at: series.createdAt,
      updated_at: series.updatedAt,
      published_by: '',
      updated_book: '',
    }).trim()}\n`)
  }
  let reads = readsThrough === undefined || readsThrough === null || readsThrough === '' ? (fresh ? 0 : series.revision) : Number(readsThrough)
  if (!Number.isFinite(reads)) throw badRequest('reads_through 要是非负整数（只读到的系列正史 revision）。')
  reads = Math.max(0, Math.min(series.revision, Math.round(reads)))
  meta.series = {
    id: series.id,
    title: series.title,
    slot: slot === undefined ? existingCfg?.slot ?? 0 : Number(slot) || 0,
    story_order: storyOrder === undefined ? existingCfg?.storyOrder ?? 0 : Number(storyOrder) || 0,
    reads_through: reads,
    joined_at: existingCfg ? meta.series?.joined_at ?? Date.now() : Date.now(),
  }
  await writeBookMeta(dir, meta)
  return {
    series: {
      id: series.id,
      title: series.title,
      revision: series.revision,
      books: await listSeriesBooks(dir, series.id),
    },
    book: meta.series,
  }
}

/** 作者把一本书的汇总文本显式发布为系列正史新 revision；不自动改其他书的 reads_through。 */
export async function publishSeriesRevision(dir, { text, confirm = false } = {}) {
  if (confirm !== true) throw badRequest('发布到系列正史是不可逆的共享写入：请显式传 confirm:true 并由作者确认。')
  const meta = await readBookMeta(dir)
  const cfg = seriesConfigOf(meta)
  if (!cfg) throw badRequest('这本书还没有加入系列；先加入系列再发布。')
  const root = seriesRoot(dir, cfg.id)
  const series = await readSeriesMeta(root)
  if (!series) throw badRequest('系列登记不存在。')
  const body = String(text ?? '').trim()
  if (body.length < 20) throw badRequest('系列正史内容太短了（至少 20 字）；写清已发布的设定/事件/人物现状。')
  if (body.length > 40000) throw badRequest('单次发布的系列正史最多 40,000 字。')
  const next = series.revision + 1
  const target = revFile(root, next)
  const exists = await readTextOr(target, null)
  if (exists !== null) throw badRequest(`系列正史 r${pad(next, 4)} 已存在，不能覆盖。`)
  const stamp = new Date().toISOString()
  const header = `<!-- series:${series.id}; revision:${next}; published:${stamp}; book:${meta.title ?? basename(dir)} -->\n`
  await writeTextAtomic(target, `${header}${body}\n`)
  await writeTextAtomic(join(root, 'series.toml'), `${stringifyToml({
    id: series.id,
    title: series.title,
    revision: next,
    created_at: series.createdAt,
    updated_at: Date.now(),
    published_by: meta.title ?? basename(dir),
    updated_book: basename(dir),
  }).trim()}\n`)
  return {
    ok: true,
    seriesId: series.id,
    revision: next,
    path: join(SERIES_DIR, cfg.id, 'revisions', `r${pad(next, 4)}.md`),
    bytes: Buffer.byteLength(body, 'utf8'),
    notice: '系列正史是共享快照：已声明更低 reads_through 的书不会自动看到这一版。',
  }
}

/**
 * 上下文用的冻结读集：只读本书声明的 reads_through，不读当前最新 revision。
 * 返回的 block 可直接放进 ContextAssembler（无系列/空正史返回 null）。
 */
export async function seriesContextForBook(dir, meta) {
  const cfg = seriesConfigOf(meta)
  if (!cfg) return null
  const root = seriesRoot(dir, cfg.id)
  const series = await readSeriesMeta(root)
  const rev = Math.max(0, cfg.readsThrough)
  const file = revFile(root, rev)
  const raw = await readTextOr(file, null)
  const text = raw === null ? '' : raw.replace(/^<!--[\s\S]*?-->\s*/u, '').trim()
  const block = text
    ? {
        id: 'seriesCanon',
        name: `系列正史（${cfg.id} · 冻结读集 r${pad(rev, 4)}）`,
        value: text,
        source: `.series/${cfg.id}/revisions/r${pad(rev, 4)}.md`,
        budgetBytes: 2400,
      }
    : null
  return {
    seriesId: cfg.id,
    title: cfg.title || series?.title || '',
    currentRevision: series?.revision ?? 0,
    readsThrough: rev,
    staleBehind: series ? series.revision > rev : false,
    missingRevision: raw === null,
    block,
    file: `.series/${cfg.id}/revisions/r${pad(rev, 4)}.md`,
  }
}

export async function seriesStatus(dir, meta, readMetaCard) {
  const cfg = seriesConfigOf(meta)
  if (!cfg) return { series: null }
  const ctx = await seriesContextForBook(dir, meta)
  const root = seriesRoot(dir, cfg.id)
  const series = await readSeriesMeta(root)
  return {
    series: {
      id: cfg.id,
      title: cfg.title || series?.title || '',
      slot: cfg.slot,
      storyOrder: cfg.storyOrder,
      readsThrough: cfg.readsThrough,
      currentRevision: series?.revision ?? 0,
      latestAvailable: ctx?.staleBehind ? true : false,
      books: await listSeriesBooks(dir, cfg.id),
    },
    canon: ctx?.block
      ? { revision: ctx.readsThrough, file: ctx.file, text: ctx.block.value, bytes: Buffer.byteLength(ctx.block.value, 'utf8') }
      : { revision: ctx?.readsThrough ?? 0, file: ctx?.file ?? '', text: '', bytes: 0 },
  }
}
