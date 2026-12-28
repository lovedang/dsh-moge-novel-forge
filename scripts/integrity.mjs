/**
 * 数据完整性体检：不看文笔、不看门禁，只查「文件之间是否自相矛盾」。
 *
 *   node scripts/integrity.mjs <书目录> [更多书目录…]
 *
 * 查的都是会真的害人的东西：定稿指向不存在的版本、审校报告绑错版本、账本引用不存在的卡、
 * 待确认项指向不存在的文件、地图指向被删掉的板块、前情缺批……
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const { collectBook, candidateOf, readBookMeta, readTrash, finalizedCount, targetChapters } = await import('../lib/book.js')
const { readFacts, readMap, cardView } = await import('../lib/world.js')
const { listPending } = await import('../lib/pending.js')
const { readLatestReview } = await import('../lib/memory.js').catch(() => ({}))
const { readStorySoFar } = await import('../lib/book.js')

const dirs = process.argv.slice(2)
if (dirs.length === 0) {
  console.error('用法：node scripts/integrity.mjs <书目录> [更多书目录…]')
  process.exit(1)
}

let failures = 0
const bad = (dir, label, detail) => {
  failures += 1
  console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
}
const ok = label => console.log(`  ✓ ${label}`)

for (const dir of dirs) {
  console.log(`\n=== ${dir}`)
  const book = await collectBook(dir, { includeBibleBody: true, includeVersionText: true })
  const meta = await readBookMeta(dir)
  const cards = new Map(book.bible.map(card => [card.id, card]))
  const chapterNums = new Set(book.chapters.map(chapter => chapter.n))

  /* 1) 章号连续、从 1 开始 */
  const sorted = [...chapterNums].sort((a, b) => a - b)
  const gaps = []
  for (let n = 1; n <= (sorted.at(-1) ?? 0); n += 1) if (!chapterNums.has(n)) gaps.push(n)
  gaps.length === 0 ? ok(`章号连续（1–${sorted.at(-1) ?? 0}）`) : bad(dir, '章号有缺口', gaps.slice(0, 8).join('、'))

  /* 2) 定稿章必须真有 main.md；有 main.md 的必须被算进 finalized */
  const declaredFinal = book.chapters.filter(chapter => chapter.hasMain)
  declaredFinal.length === finalizedCount(book) ? ok(`定稿计数一致（${declaredFinal.length}）`) : bad(dir, '定稿计数和文件不符', `${finalizedCount(book)} vs ${declaredFinal.length}`)

  /* 3) 每章的「当前版本」必须存在于 versions 里；main.md 的内容应等于当前版本 */
  for (const chapter of book.chapters) {
    if (!chapter.hasMain) continue
    const candidate = candidateOf(chapter)
    if (!candidate) {
      bad(dir, `第 ${chapter.n} 章没有可用的当前版本`, `${chapter.versions.length} 个版本文件`)
      continue
    }
    if (chapter.versions.length > 0 && !chapter.versions.some(item => item.file === candidate.file)) {
      bad(dir, `第 ${chapter.n} 章的当前版本不在版本列表里`, candidate.file)
    }
    const mainText = String(chapter.mainText ?? '').trim()
    const candidateText = String(candidate.text ?? '').trim()
    if (mainText.length > 0 && candidateText.length > 0 && mainText !== candidateText) {
      bad(dir, `第 ${chapter.n} 章 main.md 与「当前版本」内容不一致`, `main ${mainText.length} 字 / ${candidate.file} ${candidateText.length} 字`)
    }
  }
  if (declaredFinal.length > 0) ok('逐章检查了 main.md 与当前版本')

  /* 4) 审校报告必须绑在它审过的那一版上 */
  const { readLatestReview: latest } = await import('../lib/pipeline.js').then(m => ({ readLatestReview: null })).catch(() => ({ readLatestReview: null }))
  for (const chapter of book.chapters) {
    const report = chapter.review
    if (!report || !report.text_hash) continue
    const candidate = candidateOf(chapter)
    if (!candidate?.text) continue
    const { textHash } = await import('../lib/book.js')
    const hash = textHash(candidate.text)
    if (report.text_hash !== hash) {
      bad(dir, `第 ${chapter.n} 章的审校报告绑在旧版本上`, `${report.text_hash.slice(0, 8)} ≠ 当前 ${hash.slice(0, 8)}`)
    }
  }
  ok('审校报告与当前版本的关系检查完')

  /* 5) 账本引用的卡必须还在（或明确是已删） */
  const facts = await readFacts(dir)
  const dangling = facts.filter(entry => !entry.undone && !cards.has(entry.card))
  dangling.length === 0 ? ok(`账本 ${facts.length} 条，引用都在`) : bad(dir, '账本引用了不存在的卡', dangling.slice(0, 5).map(entry => `${entry.card}(${entry.chapter}章)`).join('、'))

  /* 6) main.md 里写到的「第 N 章」不能超过已规划范围（错章号最典型的症状） */
  for (const chapter of declaredFinal) {
    const body = String(chapter.mainText ?? '')
    const firstLine = body.split('\n').find(line => line.trim().length > 0) ?? ''
    const claimed = Number(/第\s*(\d+)\s*章/u.exec(firstLine)?.[1] ?? 0)
    if (claimed > 0 && claimed !== chapter.n) bad(dir, `第 ${chapter.n} 章正文开头写的是「第 ${claimed} 章」`, firstLine.slice(0, 30))
  }
  ok('逐章检查了正文开头的章号')

  /* 7) 章纲引用的资源必须存在 */
  const danglingUses = []
  for (const chapter of book.chapters) {
    for (const id of chapter.outline?.uses ?? []) if (!cards.has(id)) danglingUses.push(`ch${chapter.n}:${id}`)
    for (const id of chapter.outline?.resolves ?? []) if (!cards.has(id)) danglingUses.push(`ch${chapter.n}:${id}`)
  }
  danglingUses.length === 0 ? ok('章纲引用的资源都存在') : bad(dir, '章纲引用了不存在的资源', danglingUses.slice(0, 5).join('、'))

  /* 8) 地图指向的板块必须还在 */
  const map = await readMap(dir)
  if (map) {
    const gone = [...(map.regions ?? []), ...(map.sites ?? [])].filter(item => !cards.has(item.id))
    gone.length === 0 ? ok('地图上的板块 / 据点都还在') : bad(dir, '地图指向已被删掉的板块', gone.slice(0, 4).map(item => item.id).join('、'))
    const roadGone = (map.roads ?? []).filter(road => !cards.has(road.a) || !cards.has(road.b))
    roadGone.length === 0 ? ok('地图上的道路两端都在') : bad(dir, '地图上有悬空的道路', roadGone.slice(0, 3).map(road => `${road.a}↔${road.b}`).join('、'))
  }

  /* 9) 待确认项引用的文件必须还在 */
  const pending = await listPending(dir)
  const badPending = []
  for (const item of pending) {
    if (item.chapter && !chapterNums.has(Number(item.chapter))) badPending.push(`${item.id}: 章 ${item.chapter} 不存在`)
    for (const file of item.files ?? []) {
      const exists = await readFile(join(dir, file), 'utf8').then(() => true).catch(() => false)
      if (!exists) badPending.push(`${item.id}: 缺文件 ${file}`)
    }
  }
  badPending.length === 0 ? ok(`待确认 ${pending.length} 项，引用都有效`) : bad(dir, '待确认项引用无效', badPending.slice(0, 4).join('、'))

  /* 10) 前情与定稿章数是否对得上：定了稿就得有前情 */
  const sofar = String((await readStorySoFar(dir)) ?? '')
  if (declaredFinal.length > 0) {
    sofar.trim().length > 0
      ? ok(`全书前情 ${sofar.length} 字`)
      : bad(dir, '已经有定稿章，但没有全书前情', '旧书常见；下次规划新批次时会从 rolling.md 自动补录')
  }

  /* 11) 回收站记录指向的文件还在 */
  const trash = await readTrash(dir)
  const ghost = []
  for (const entry of trash) {
    const exists = await readFile(join(dir, '.snapshots', 'deleted', String(entry.file ?? '')), 'utf8').then(() => true).catch(() => false)
    if (!exists) ghost.push(entry.cardId ?? entry.id)
  }
  trash.length === 0 ? ok('回收站是空的') : ghost.length === 0 ? ok(`回收站 ${trash.length} 条，文件都在`) : bad(dir, '回收站记录指向不存在的文件', ghost.slice(0, 5).join('、'))

  /* 12) 存下来的 stage 和现实是否一致 */
  if (String(meta.stage ?? '') === 'done' && declaredFinal.length < targetChapters(meta)) {
    bad(dir, 'stage 写着完本，但其实没写完', `定稿 ${declaredFinal.length} / 目标 ${targetChapters(meta)}`)
  } else {
    ok(`阶段标记 ${meta.stage ?? '(未写)'} 与现实一致`)
  }

  /* 12) book.toml 里的目标章数 vs 实际章位数 */
  const wanted = targetChapters(meta)
  if (wanted > 0 && book.chapters.length > wanted) {
    bad(dir, '实际章数超过目标章数', `${book.chapters.length} > ${wanted}`)
  } else ok(`目标 ${wanted} 章 / 已规划 ${book.chapters.length} 章`)
}

console.log(`\n${failures === 0 ? '没有发现自相矛盾的地方。' : `发现 ${failures} 处不一致。`}`)
process.exitCode = failures === 0 ? 0 : 1
