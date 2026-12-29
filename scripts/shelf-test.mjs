/**
 * 书架管理底层自检（不调用模型）：
 *   - 整本书移入回收站、列出、恢复（含原目录冲突）、彻底删除（书名确认）
 *   - 锁文件不随书进入回收站/恢复后不残留
 *   - 最近打开清理与 Forge 会话指针清理
 *
 *   node scripts/shelf-test.mjs
 */
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scaffoldBook } from '../lib/book.js'
import { bookTrashDir, listBookTrash, moveBookToTrash, purgeBookFromTrash, purgeBooksFromTrash, restoreBookFromTrash, restoreBooksFromTrash } from '../lib/book-trash.js'
import { loadRecent, rememberRecent, forgetRecent } from '../lib/recent.js'
import { Forge } from '../lib/pipeline.js'

const results = []
const check = (name, ok, detail = '') => {
  results.push(Boolean(ok))
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}
const exists = async path => {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}
const rejectsWith = async (promise, pattern) => {
  try {
    await promise
    return false
  } catch (error) {
    return pattern.test(String(error?.message ?? error))
  }
}

const base = await mkdtemp(join(tmpdir(), 'novel-forge-shelf-'))
const root = join(base, 'novels')
const oldHome = process.env.DSH_HOME
process.env.DSH_HOME = join(base, 'dsh-home')
try {
  const make = async (name, title) => {
    const dir = join(root, name)
    await scaffoldBook({ dir, title, genre: '测试', style: '测试', targetWords: 3000, chapterWords: 1000, chapterCount: 3, premise: '书架测试用。' })
    return dir
  }
  const dirA = await make('book-a', '甲书')
  const dirB = await make('book-b', '乙书')
  check('初始：回收站为空，两本书在书架上', (await listBookTrash(root)).count === 0 && (await exists(dirA)) && (await exists(dirB)))
  check('索引路径固定在 novels/.trash', bookTrashDir(root) === join(root, '.trash'))

  // move -> list
  await writeFile(join(dirA, '.lock'), '{"stale":true}\n')
  await writeFile(join(dirA, '.lock-beat-test'), '{}\n')
  const moved = await moveBookToTrash({ root, dir: dirA, title: '甲书' })
  let listed = await listBookTrash(root)
  check(
    '移入回收站：原目录消失、.trash/<id>/book.toml 仍在、锁文件被清掉',
    !(await exists(dirA)) && (await exists(join(bookTrashDir(root), moved.id, 'book.toml'))) && !(await exists(join(bookTrashDir(root), moved.id, '.lock'))) && !(await exists(join(bookTrashDir(root), moved.id, '.lock-beat-test'))),
    JSON.stringify({ id: moved.id, exists: await exists(join(bookTrashDir(root), moved.id, 'book.toml')) }),
  )
  check('列表：1 本，标题/原目录/时间可读且 exists=true', listed.count === 1 && listed.items[0].id === moved.id && listed.items[0].title === '甲书' && listed.items[0].originalDir === dirA && listed.items[0].deletedAt === moved.deletedAt && listed.items[0].exists === true)

  // restore conflict -> restore
  await mkdir(dirA, { recursive: true })
  await writeFile(join(dirA, 'unrelated.txt'), '不要覆盖我')
  check('恢复冲突：原目录已有内容时拒绝，不覆盖、不丢回收站副本', (await rejectsWith(restoreBookFromTrash(root, moved.id), /原目录已经有内容/u)) && (await exists(join(dirA, 'unrelated.txt'))) && (await exists(join(bookTrashDir(root), moved.id, 'book.toml'))))
  await rm(dirA, { recursive: true, force: true })
  const restored = await restoreBookFromTrash(root, moved.id)
  check(
    '恢复：书回到原目录，book.toml 可选，回收站清空，无残留锁',
    restored.id === moved.id && (await exists(join(dirA, 'book.toml'))) && !(await exists(join(bookTrashDir(root), moved.id))) && (await listBookTrash(root)).count === 0 && !(await exists(join(dirA, '.lock'))) && !(await exists(join(dirA, '.lock-beat-test'))),
  )

  // move again -> purge with wrong/right title
  const movedAgain = await moveBookToTrash({ root, dir: dirA, title: '甲书' })
  check('彻底删除：书名不匹配时拒绝，目录和索引都保留', (await rejectsWith(purgeBookFromTrash(root, movedAgain.id, { confirmTitle: '错书' }), /书名不匹配/u)) && (await exists(join(bookTrashDir(root), movedAgain.id, 'book.toml'))) && (await listBookTrash(root)).count === 1)
  const purged = await purgeBookFromTrash(root, movedAgain.id, { confirmTitle: '甲书' })
  listed = await listBookTrash(root)
  check('彻底删除：书名匹配后目录与索引都清掉', purged.existed === true && !(await exists(join(bookTrashDir(root), movedAgain.id))) && listed.count === 0)
  check('非法条目编号被拒绝（不可用 ../ 穿越路径）', await rejectsWith(restoreBookFromTrash(root, '../book-b'), /编号不合法/u))

  // recent + Forge pointer cleanup
  await rememberRecent(dirB, '乙书')
  check('最近打开：rememberRecent 后可读到', (await loadRecent()).some(item => item.dir === dirB))
  await forgetRecent(dirB)
  check('最近打开：forgetRecent 后移除，不误删别的记录', !(await loadRecent()).some(item => item.dir === dirB))
  const forge = new Forge({ ctx: {}, config: {}, llm: { setEventHook() {}, setBudgetCheck() {} }, log: () => {} })
  forge.lastBook = { dir: dirB, title: '乙书' }
  forge.booksBySession.set('s1', { dir: dirB, title: '乙书' })
  forge.booksBySession.set('s2', { dir: dirA, title: '甲书' })
  forge.forgetBook(dirB)
  check('Forge.forgetBook：清掉 lastBook 与指向该书的会话缓存，其他会话保留', forge.lastBook === null && !forge.booksBySession.has('s1') && forge.booksBySession.get('s2')?.dir === dirA)

  // 目录已在磁盘上失踪的回收站条目：列表如实标记，仍可按书名清除记录
  const ghost = await moveBookToTrash({ root, dir: dirB, title: '乙书' })
  await rm(join(bookTrashDir(root), ghost.id), { recursive: true, force: true })
  const ghostListed = await listBookTrash(root)
  const ghostPurged = await purgeBookFromTrash(root, ghost.id, { confirmTitle: '乙书' })
  check(
    '目录已不在磁盘的条目：列出 exists=false，仍可按书名清除残留记录',
    ghostListed.count === 1 && ghostListed.items[0].exists === false && ghostPurged.existed === false && (await listBookTrash(root)).count === 0,
    JSON.stringify({ listed: ghostListed.items, purged: ghostPurged.existed }),
  )

  // batch restore / purge：任意一本不满足条件时整批不动
  const dirD = await make('book-d', '甲书')
  const dirC = await make('book-c', '丙书')
  const batchA = await moveBookToTrash({ root, dir: dirD, title: '甲书' })
  const batchC = await moveBookToTrash({ root, dir: dirC, title: '丙书' })
  await mkdir(dirC, { recursive: true })
  await writeFile(join(dirC, 'blocker.txt'), '原目录被占用')
  const conflictBatch = await rejectsWith(restoreBooksFromTrash(root, [batchA.id, batchC.id]), /原目录已经有内容/u)
  const afterConflict = await listBookTrash(root)
  check(
    '批量恢复：其中一本原目录被占用时整批拒绝，一本都不搬回',
    conflictBatch &&
      afterConflict.count === 2 &&
      (await exists(join(bookTrashDir(root), batchA.id, 'book.toml'))) &&
      (await exists(join(bookTrashDir(root), batchC.id, 'book.toml'))) &&
      !(await exists(join(dirD, 'book.toml'))) &&
      (await exists(join(dirC, 'blocker.txt'))),
    JSON.stringify({ ids: [batchA.id, batchC.id], listed: afterConflict.items.map(item => item.id) }),
  )
  await rm(dirC, { recursive: true, force: true })
  const restoredBatch = await restoreBooksFromTrash(root, [batchA.id, batchC.id])
  check(
    '批量恢复：两本一起回到原目录，回收站清空',
    restoredBatch.length === 2 && (await exists(join(dirD, 'book.toml'))) && (await exists(join(dirC, 'book.toml'))) && (await listBookTrash(root)).count === 0,
    JSON.stringify({ restored: restoredBatch.map(item => item.id) }),
  )

  const purgeA = await moveBookToTrash({ root, dir: dirD, title: '甲书' })
  const purgeC = await moveBookToTrash({ root, dir: dirC, title: '丙书' })
  const unwantedBatchPurge = await rejectsWith(
    purgeBooksFromTrash(root, [{ id: purgeA.id, confirmTitle: '甲书' }, { id: purgeC.id, confirmTitle: '错书名' }]),
    /书名不匹配/u,
  )
  check(
    '批量彻底删除：任一书名不匹配时整批拒绝，两个目录与索引都保留',
    unwantedBatchPurge && (await listBookTrash(root)).count === 2 && (await exists(join(bookTrashDir(root), purgeA.id, 'book.toml'))) && (await exists(join(bookTrashDir(root), purgeC.id, 'book.toml'))),
  )
  const purgedBatch = await purgeBooksFromTrash(root, [{ id: purgeA.id, confirmTitle: '甲书' }, { id: purgeC.id, confirmTitle: '丙书' }])
  check(
    '批量彻底删除：书名全部匹配后目录与索引一起清掉',
    purgedBatch.length === 2 && purgedBatch.every(item => item.existed === true) && !(await exists(join(bookTrashDir(root), purgeA.id))) && !(await exists(join(bookTrashDir(root), purgeC.id))) && (await listBookTrash(root)).count === 0,
    JSON.stringify({ purged: purgedBatch.map(item => item.id) }),
  )

  // list empty on missing root should not create files
  const missingRoot = join(base, 'not-created')
  const missing = await listBookTrash(missingRoot)
  check('不存在的根目录：列表安全返回空且不创建 .trash', missing.count === 0 && !(await exists(join(missingRoot, '.trash'))))
} finally {
  if (oldHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = oldHome
  await rm(base, { recursive: true, force: true })
}

const failed = results.filter(ok => !ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
if (failed > 0) process.exitCode = 1
