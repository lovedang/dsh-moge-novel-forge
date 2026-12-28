/**
 * 并发与一致性测试：两个「写手」（两个 Forge 实例）抢同一本书，外加读写交错。
 *
 *   node scripts/concurrency-test.mjs
 *
 * 验的是这次最容易坏、又最难靠读代码发现的东西：
 *   · 同一时刻只能有一个写手（后来的必须被书锁挡住，而不是两边一起改）
 *   · 被接管之后，前任收尾时不能把新持有者的锁删掉
 *   · 遗留锁（心跳停了 / 进程没了）能被后来的写手接管
 *   · 一边写一边读，读到的永远是能解析的完整数据
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'

const { scaffoldBook, readBookMeta, writeBookMeta, collectBook, readChapterSet } = await import('../lib/book.js')
const { withBookLock, BookBusyError, LOCK_FILE, lockInfo, readRevision } = await import('../lib/lock.js')
const { Forge } = await import('../lib/pipeline.js')
const { createLlm, DEFAULTS } = await import('../lib/llm.js')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const base = await mkdtemp(join(tmpdir(), 'nf-conc-'))   // 只建一次目录：两次 Date.now() 会建出两个，清理时漏一个
const dir = join(base, 'book')
await scaffoldBook({ dir, title: '并发之书', premise: '一个测试用的点子。', targetWords: 3000, chapterWords: 1000, chapterCount: 3, mode: 'auto' })

const forge = () => new Forge({ ctx: { llm: { stream: async function* () {} } }, config: { ...DEFAULTS }, llm: createLlm({ llm: { stream: async function* () {} } }, { ...DEFAULTS }, () => {}) })

/* 1) 两个人抢锁：一个进去，另一个被明确挡住 */
{
  let heldDuring = 0
  const slow = withBookLock(dir, 'autopilot', async () => {
    await new Promise(resolve => setTimeout(resolve, 120))
    heldDuring += 1
    return 'first'
  })
  let second = null
  let secondError = null
  const quick = (async () => {
    await new Promise(resolve => setTimeout(resolve, 20))
    try {
      second = await withBookLock(dir, 'writeChapter', async () => 'second')
    } catch (error) {
      secondError = error
    }
  })()
  await Promise.all([slow, quick])
  check('抢锁：先到的进去，后到的被书锁挡住', second === null && secondError instanceof BookBusyError, secondError?.message?.slice(0, 40) ?? String(second))
  check('抢锁：同一时刻只有一个人在写', heldDuring === 1, String(heldDuring))
  const leftover = await readFile(join(dir, LOCK_FILE), 'utf8').then(() => true).catch(() => false)
  check('抢锁：结束后锁文件被清掉', leftover === false)
}

/* 2) 心跳只更新独立租约文件，不改写 .lock */
{
  await withBookLock(dir, 'autopilot', async () => {
    const before = await readFile(join(dir, LOCK_FILE), 'utf8')
    const nonce = JSON.parse(before).nonce
    await new Promise(resolve => setTimeout(resolve, 35))
    const after = await readFile(join(dir, LOCK_FILE), 'utf8')
    check('心跳不改写锁文件', before === after, nonce)
    check('心跳写独立租约文件', await readFile(join(dir, `.lock-beat-${nonce}`), 'utf8').then(() => true).catch(() => false), nonce)
  }, { heartbeatMs: 5 })
}

/* 3) 被接管之后，前任收尾不能删新持有者的锁 */
{
  await withBookLock(dir, 'autopilot', async () => {
    // 模拟：别的进程判定我们超时，接管并写了自己的锁
    await writeFile(join(dir, LOCK_FILE), `${JSON.stringify({ pid: process.pid + 1, host: 'other-host', owner: 'writeChapter', at: Date.now(), nonce: 'other' })}\n`, 'utf8')
  })
  const stillThere = await readFile(join(dir, LOCK_FILE), 'utf8').then(text => JSON.parse(text)).catch(() => null)
  check('被接管后收尾：不删别人的锁', stillThere?.nonce === 'other', JSON.stringify(stillThere?.nonce ?? null))
  await rm(join(dir, LOCK_FILE), { force: true })
}

/* 3) 遗留锁能被接管 */
{
  // 心跳 10 分钟前、pid 用一个肯定不存在的
  await writeFile(join(dir, LOCK_FILE), `${JSON.stringify({ pid: 999_999, host: 'other-host', owner: 'autopilot', at: Date.now() - 600_000, nonce: 'ghost' })}\n`, 'utf8')
  let entered = false
  await withBookLock(dir, 'writeChapter', async () => {
    entered = true
  })
  check('遗留锁：心跳停了能被接管', entered)
  check('遗留锁：接管后锁文件也清掉了', await readFile(join(dir, LOCK_FILE), 'utf8').then(() => false).catch(() => true))
}

/* 4) 心跳文件决定租约是否过期；旧锁时间不能覆盖新心跳 */
{
  const nonce = 'lease-fresh'
  const lock = `${JSON.stringify({ pid: 999_999, host: 'other-host', owner: 'autopilot', at: Date.now() - 600_000, nonce })}\n`
  await writeFile(join(dir, LOCK_FILE), lock, 'utf8')
  await writeFile(join(dir, `.lock-beat-${nonce}`), `${JSON.stringify({ at: Date.now() })}\n`, 'utf8')
  let busy = null
  try {
    await withBookLock(dir, 'writeChapter', async () => 'entered', { staleMs: 5 })
  } catch (error) {
    busy = error
  }
  check('新心跳让旧锁继续有效', busy instanceof BookBusyError, busy?.code ?? '没有拒绝')

  await writeFile(join(dir, `.lock-beat-${nonce}`), `${JSON.stringify({ at: Date.now() - 600_000 })}\n`, 'utf8')
  let entered = false
  await withBookLock(dir, 'writeChapter', async () => { entered = true }, { staleMs: 5 })
  check('心跳过期后遗留锁可接管', entered)
}

/* 5) 一边写一边读：读到的永远是能解析的完整数据 */
{
  const writer = (async () => {
    for (let i = 0; i < 12; i += 1) {
      await withBookLock(dir, 'writeChapter', async () => {
        const meta = await readBookMeta(dir)
        await writeBookMeta(dir, { ...meta, tuning: { ...(meta.tuning ?? {}), adverbBudget: 5 + (i % 3) } })
        await writeFile(join(dir, 'bible', 'README.md'), `# 设定卡\n\n第 ${i} 次写入。\n`, 'utf8')
        await new Promise(resolve => setTimeout(resolve, 5))
      })
    }
  })()
  let reads = 0
  let broken = 0
  const reader = (async () => {
    while (reads < 30) {
      try {
        const meta = await readBookMeta(dir)
        if (!meta || typeof meta.title !== 'string') broken += 1
        const book = await collectBook(dir, { includeBibleBody: true })
        if (!Array.isArray(book.chapters) || !Array.isArray(book.bible)) broken += 1
        reads += 1
      } catch (error) {
        broken += 1
        reads += 1
      }
      await new Promise(resolve => setTimeout(resolve, 3))
    }
  })()
  await Promise.all([writer, reader])
  check('读写交错：每次读都拿到能解析的完整数据', broken === 0, `${reads} 次读，坏 ${broken} 次`)

  const finalMeta = await readBookMeta(dir)
  check('读写交错：最后 meta 是完整的一份', typeof finalMeta.title === 'string' && typeof finalMeta.target_words === 'number', JSON.stringify({ title: finalMeta.title, words: finalMeta.target_words }))
}

/* 5) 两个 Forge 实例并发写同一本书：一个成功一个被挡，文件不坏 */
{
  const a = forge()
  const b = forge()
  const one = a.saveSeed(dir, '第一份点子：一个人捡到一封信。').catch(error => ({ error }))
  const two = b.saveSeed(dir, '第二份点子：另一个人也捡到那封信。').catch(error => ({ error }))
  const [first, second] = await Promise.all([one, two])
  const seed = await readFile(join(dir, 'outline', 'seed.md'), 'utf8')
  const blockedCount = [first, second].filter(item => item?.error instanceof BookBusyError).length
  check('两个实例抢写：至少一个被书锁挡住', blockedCount >= 1, `${blockedCount} 个被挡`)
  check('两个实例抢写：seed.md 仍是完整的一份', seed.includes('点子') && !seed.includes('undefined'), seed.trim().slice(0, 24))
}

/* 6) 章节版本读取在写入过程中不会崩 */
{
  await forge().saveSeed(dir, '点子：测试。')
  const chapterFile = join(dir, 'chapters', '.ch001', 'v1-writer-a.md')
  await mkdir(join(dir, 'chapters', '.ch001'), { recursive: true })
  await writeFile(chapterFile, '# 第1章\n\n' + '雨落在瓦上。'.repeat(60), 'utf8')
  let broke = 0
  const rewriting = (async () => {
    for (let i = 0; i < 20; i += 1) {
      await writeFile(chapterFile, `# 第1章\n\n${'雨落在瓦上。'.repeat(60)}${i % 2 === 0 ? '' : '（改）'}\n`, 'utf8')
      await new Promise(resolve => setTimeout(resolve, 2))
    }
  })()
  const reading = (async () => {
    for (let i = 0; i < 20; i += 1) {
      try {
        const set = await readChapterSet(dir, 1, { includeVersionText: true })
        if (!Array.isArray(set.versions)) broke += 1
      } catch {
        broke += 1
      }
      await new Promise(resolve => setTimeout(resolve, 2))
    }
  })()
  await Promise.all([rewriting, reading])
  check('章节边写边读：20 次读取都没有抛错', broke === 0, `坏 ${broke} 次`)
}

/* 7) 一致的读：写的同时读回来，章列表与定稿数必须是同一个瞬间的 */
{
  const { collectBookStable } = await import('../lib/book.js')
  const { writeTextAtomic } = await import('../lib/util.js')
  const chapterDir = join(dir, 'chapters', '.ch001')
  await mkdir(chapterDir, { recursive: true })
  await writeTextAtomic(join(chapterDir, 'v1-writer-a.md'), '# 第1章\n\n' + '雨落在瓦上。'.repeat(40))

  let inconsistent = 0
  let reads = 0
  const flipper = (async () => {
    for (let i = 0; i < 15; i += 1) {
      await withBookLock(dir, 'writeChapter', async () => {
        const main = join(chapterDir, 'main.md')
        if (i % 2 === 0) await writeTextAtomic(main, '# 第1章\n\n定稿。')
        await rm(main, { force: true })
        await new Promise(resolve => setTimeout(resolve, 20))
      })
    }
  })()
  const reader = (async () => {
    while (reads < 25) {
      const before = await readRevision(dir)
      const book = await collectBookStable(dir, { includeBibleBody: false })
      const after = await readRevision(dir)
      // 只有「这次读期间书没被改过」才对得上：那一刻的章列表必须和磁盘上真的文件一致
      if (before === after) {
        for (const chapter of book.chapters) {
          const onDisk = await readFile(join(dir, 'chapters', chapter.name ?? `.ch${String(chapter.n).padStart(3, '0')}`, 'main.md'), 'utf8')
            .then(() => true)
            .catch(() => false)
          if (onDisk !== Boolean(chapter.hasMain)) inconsistent += 1
        }
      }
      reads += 1
      await new Promise(resolve => setTimeout(resolve, 2))
    }
  })()
  await Promise.all([flipper, reader])
  check('一致的读：25 次读都没有拿到撕裂的快照', inconsistent === 0, `坏 ${inconsistent} 次`)
}

/* 8) 租约规则：同机进程还活着不按超时接管；进程退出即可接管 */
{
  const lockPath = join(dir, LOCK_FILE)
  await writeFile(
    lockPath,
    `${JSON.stringify({ pid: process.pid, host: hostname(), owner: 'autopilot', at: Date.now() - 600_000, nonce: 'alive-old' })}\n`,
    'utf8',
  )
  let refused = null
  try {
    await withBookLock(dir, 'writeChapter', async () => {}, { staleMs: 5 })
  } catch (error) {
    refused = error
  }
  check('同机进程还活着：租约超时也不接管（无 fencing 时防双写）', refused instanceof BookBusyError && /还活着/u.test(refused.message), refused?.message?.slice(0, 60))
  await rm(lockPath, { force: true })

  await writeFile(
    lockPath,
    `${JSON.stringify({ pid: 999_999, host: hostname(), owner: 'autopilot', at: Date.now(), nonce: 'dead-fresh' })}\n`,
    'utf8',
  )
  let entered = false
  await withBookLock(dir, 'writeChapter', async () => { entered = true }, { staleMs: 600_000 })
  check('同机进程已退出：心跳还新鲜也能接管', entered)
}

await rm(base, { recursive: true, force: true }).catch(() => {})

const failed = results.filter(item => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) {
  console.log('失败项：')
  for (const item of failed) console.log(`- ${item.name}${item.detail ? `：${item.detail}` : ''}`)
  process.exitCode = 1
}
