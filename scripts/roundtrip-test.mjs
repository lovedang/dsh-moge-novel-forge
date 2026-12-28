/**
 * 往返一致性审计：每一个「写进去」的字段，读回来还是不是那个值。
 *
 *   node scripts/roundtrip-test.mjs
 *
 * 不调用模型，只走 lib 的真实读写路径。它不是"功能测试"——功能测试验的是
 * 「点了按钮有没有反应」；这一套验的是「存下去的东西还在不在」，因为项目里
 * 所有判断都建立在磁盘上（章纲、设定卡、变更日志、待确认箱、地图）。
 *
 * 这套测试的由来：2026-12-12 发现 `writeChapterOutline` 把戏剧契约写进正文、
 * 而 `readChapterOutline` 只读 frontmatter —— 写进去的字段读回来是 undefined，
 * 整条链路静默失效。之后把"写→读→比对"补成了常规检查。
 *
 * 覆盖：设定卡字段 / 别名 / 正文、局部 upsert 不丢字段、数字字段保真、
 *       种子 / 转向 / 文风档案、回收站、设定变更写回与撤销留痕、
 *       待确认箱登记与采用、创作方式与关口、地图重建与视图、两点路程。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addTrash, readBible, readBookMeta, readStyleProfile, readSteer, readTrash, readSeed, scaffoldBook, writeBibleCard, writeBookMeta, writeSeed, writeSteer, writeStyleProfile, collectBook } from '../lib/book.js'
import { upsertCard, readFacts, readMap, worldMethods } from '../lib/world.js'
import { memoryMethods } from '../lib/memory.js'
import { addPending, listPending, resolvePending } from '../lib/pending.js'
import { foundationMethods } from '../lib/foundation.js'

const root = await mkdtemp(join(tmpdir(), 'nf-roundtrip-'))
const fails = []
const ok = (name, condition, detail = '') => {
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${name}${condition || !detail ? '' : ` — ${detail}`}`)
  if (!condition) fails.push(name)
}

const dir = join(root, 'book')
await scaffoldBook({ dir, title: '往返审计', genre: '悬疑', style: '冷峻', targetWords: 6000, chapterWords: 2000, batchSize: 3, premise: '审计。' })

/* 1. 设定卡：数据字段 + 正文 + 别名 */
await writeBibleCard(dir, {
  folder: 'characters',
  id: 'char.shen',
  kind: 'character',
  data: { name: '沈默', aliases: ['老沈'], status: '活着', location: 'loc.shop', age: 41 },
  body: '\n## 简述\n\n修表的。\n',
})
const bible = await readBible(dir, { includeBody: true })
const shen = bible.find(card => card.id === 'char.shen')
ok('设定卡：字段往返', shen?.data?.name === '沈默' && shen?.data?.age === 41 && shen?.data?.status === '活着', JSON.stringify(shen?.data))
ok('设定卡：别名往返', JSON.stringify(shen?.data?.aliases) === JSON.stringify(['老沈']), JSON.stringify(shen?.data?.aliases))
ok('设定卡：正文往返', String(shen?.body ?? '').includes('修表的'), String(shen?.body ?? '').slice(0, 40))

/* 2. 局部 upsert 不该抹掉别的字段 */
await upsertCard(dir, 'characters', { id: 'char.shen', age: 42 }, { overwrite: true })
const afterPatch = (await readBible(dir, { includeBody: true })).find(card => card.id === 'char.shen')
ok('局部 upsert：改一个字段不丢其他字段', Number(afterPatch?.data?.age) === 42 && afterPatch?.data?.name === '沈默' && afterPatch?.data?.status === '活着', JSON.stringify(afterPatch?.data))
ok('局部 upsert：不丢正文', String(afterPatch?.body ?? '').includes('修表的'))

/* 3. 种子 / 转向 / 文风档案 */
await writeSeed(dir, '一个修表匠收到一块不该存在的手表。')
ok('种子往返', (await readSeed(dir)).includes('不该存在的手表'))
await writeSteer(dir, [{ text: '让顾九提前暴露', done: false }])
const steer = await readSteer(dir)
ok('转向要求往返', steer.length === 1 && steer[0].text === '让顾九提前暴露' && steer[0].done === false, JSON.stringify(steer))
await writeStyleProfile(dir, '短句。多白描。不写内心独白。')
ok('文风档案往返', (await readStyleProfile(dir)) === '短句。多白描。不写内心独白。')

/* 4. 回收站 */
await addTrash(dir, { id: 'char.old', name: '旧角色', folder: 'characters', at: Date.now() })
ok('回收站往返', (await readTrash(dir)).some(item => item.id === 'char.old'))

/* 5. 设定变更：写回字段 + 变更日志 + 撤销 */
await memoryMethods.applyFactChanges(dir, [
  { card: 'char.shen', field: 'location', from: 'loc.shop', to: 'loc.pier', evidence: '他去了码头' },
], { chapter: 2 })
const moved = (await readBible(dir, { includeBody: false })).find(card => card.id === 'char.shen')
ok('设定变更：字段被写回', moved?.data?.location === 'loc.pier', String(moved?.data?.location))
const facts = await readFacts(dir)
const lastFact = (Array.isArray(facts) ? facts : facts.changes ?? []).at(-1)
ok('设定变更：日志有记录', Boolean(lastFact) && lastFact.field === 'location' && lastFact.to === 'loc.pier', JSON.stringify(lastFact))
if (lastFact) {
  await memoryMethods.undoFact(dir, lastFact.id)
  const undone = (await readBible(dir, { includeBody: false })).find(card => card.id === 'char.shen')
  ok('设定变更：撤销后字段回到原值', undone?.data?.location === 'loc.shop', String(undone?.data?.location))
  const factsAfter = await readFacts(dir)
  const undoneFact = (Array.isArray(factsAfter) ? factsAfter : factsAfter.changes ?? []).find(item => item.id === lastFact.id)
  ok('设定变更：撤销留痕（不删记录）', Boolean(undoneFact?.undone))
}

/* 6. 待确认箱：登记 → 列出 → 采用 */
const pending = await addPending(dir, { gate: 'finalize', key: 'ch002', title: '第 2 章可以定稿了', summary: '读完点定稿', chapter: 2 })
ok('待确认：登记后能列出', (await listPending(dir)).some(item => item.id === pending.id))
await resolvePending(dir, pending.id, { decision: 'approve' })
ok('待确认：采用后不在 open 里', !(await listPending(dir)).some(item => item.id === pending.id))

/* 7. 创作方式与关口 */
await foundationMethods.setMode(dir, { mode: 'review' })
const book = await collectBook(dir, { includeBibleBody: false })
ok('创作方式往返', book.meta.mode === 'review' && book.meta.approval?.finalize === 'review', JSON.stringify({ mode: book.meta.mode, approval: book.meta.approval }))
await foundationMethods.setMode(dir, { mode: 'auto' })
const autoBook = await collectBook(dir, { includeBibleBody: false })
ok('切回全自动', autoBook.meta.mode === 'auto' && autoBook.meta.approval?.batch === 'auto', JSON.stringify(autoBook.meta.approval))

/* 8. 数字字段：CARD_SCHEMAS 里声明了 numbers 的，读回来还应该是数字 */
await upsertCard(dir, 'foreshadowings', { id: 'fs.watch', name: '表盖那道划痕', plant_chapter: 1, plan_resolve_chapter: 5, status: '待埋' })
const fsCard = (await readBible(dir, { includeBody: false })).find(card => card.id === 'fs.watch')
ok('数字字段：伏笔章号保持数字', typeof fsCard?.data?.plan_resolve_chapter === 'number' && fsCard.data.plan_resolve_chapter === 5, `${typeof fsCard?.data?.plan_resolve_chapter} ${JSON.stringify(fsCard?.data?.plan_resolve_chapter)}`)

/* 9. 地图：确定性布局重建 → 文件 → 视图 */
await upsertCard(dir, 'locations', { id: 'loc.shop', name: '长夜书店', type: 'region', terrain: '城', size: 'medium', adjacent: ['loc.pier|江边渡口|步行半日'] })
await upsertCard(dir, 'locations', { id: 'loc.pier', name: '江边渡口', type: 'region', terrain: '水', size: 'small', adjacent: ['loc.shop|长夜书店|步行半日'] })
await upsertCard(dir, 'locations', { id: 'loc.cave', name: '城郊自存仓', type: 'site', parent: 'loc.shop' })
await worldMethods.rebuildMap(dir, {})
const map = await readMap(dir)
ok('地图：板块与据点进得去', (map.regions ?? []).length >= 2 && (map.sites ?? []).length >= 1, `${(map.regions ?? []).length} 板块 / ${(map.sites ?? []).length} 据点`)
ok('地图：邻接写成道路', (map.roads ?? []).length >= 1, `${(map.roads ?? []).length} 条`)
const view = await worldMethods.mapView(dir, {})
ok('地图：视图与文件一致', (view.regions ?? []).length === (map.regions ?? []).length, `${(view.regions ?? []).length} vs ${(map.regions ?? []).length}`)
const route = await worldMethods.mapView(dir, { from: 'loc.shop', to: 'loc.pier' })
ok('地图：能算出两点路程', Boolean(route.route) || Number(route.hops) >= 1, JSON.stringify(route.route ?? route.hops))
const reseeded = await worldMethods.rebuildMap(dir, { reseed: true })
ok('地图：换布局后仍在', (reseeded.regions ?? 0) >= 2, JSON.stringify({ regions: reseeded.regions, sites: reseeded.sites }))

/* 10. book.toml：嵌套 table / 数组 table / 作者手写自定义字段 */
const tomlDir = join(root, 'toml-book')
await mkdir(tomlDir, { recursive: true })
await writeFile(
  join(tomlDir, 'book.toml'),
  [
    'title = "卷测试"',
    'target_words = 12000',
    'chapter_words = 2500',
    'custom_note = "作者手写"',
    '',
    '[structure]',
    'mode = "volumes"',
    '',
    '[[structure.volumes]]',
    'title = "卷一"',
    'from = 1',
    'to = 5',
    '',
  ].join('\n'),
  'utf8',
)
const tomlMeta = await readBookMeta(tomlDir)
ok('book.toml：嵌套 [[structure.volumes]] 能读出来', Array.isArray(tomlMeta.structure?.volumes) && tomlMeta.structure.volumes[0]?.title === '卷一', JSON.stringify(tomlMeta.structure))
ok('book.toml：没有把嵌套表名读成顶层键', tomlMeta['structure.volumes'] === undefined)
ok('book.toml：作者手写自定义字段读得到', tomlMeta.custom_note === '作者手写', String(tomlMeta.custom_note))
await writeBookMeta(tomlDir, { ...tomlMeta, title: '卷测试·改' })
const tomlBack = await readBookMeta(tomlDir)
ok('book.toml：保存后自定义字段还在', tomlBack.custom_note === '作者手写', String(tomlBack.custom_note))
ok('book.toml：保存后手写分卷还在', Array.isArray(tomlBack.structure?.volumes) && tomlBack.structure.volumes[0]?.title === '卷一', JSON.stringify(tomlBack.structure))
ok('book.toml：改动本身生效', tomlBack.title === '卷测试·改', String(tomlBack.title))

await rm(root, { recursive: true, force: true }).catch(() => {})
console.log(`\n${fails.length === 0 ? '全部通过' : `${fails.length} 项不一致：${fails.join('、')}`}`)
if (fails.length > 0) process.exitCode = 1
