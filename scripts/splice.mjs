/**
 * 开发用小工具：把文件里 [起始标记, 结束标记) 之间的内容换成另一个文件的内容。
 * 用于大段替换（比逐行编辑稳）。标记必须各自唯一；结束标记本身保留。
 *
 *   node scripts/splice.mjs <目标文件> <替换内容文件> <起始标记> <结束标记>
 */
import { readFile, writeFile } from 'node:fs/promises'

const [target, source, startMark, endMark] = process.argv.slice(2)
if (!target || !source || !startMark || !endMark) {
  console.error('usage: node scripts/splice.mjs <target> <source> <startMark> <endMark>')
  process.exit(2)
}
const text = await readFile(target, 'utf8')
const eol = text.includes('\r\n') ? '\r\n' : '\n'
const replacement = (await readFile(source, 'utf8')).replace(/\r\n/gu, '\n').replace(/\n/gu, eol)
const count = mark => text.split(mark).length - 1
if (count(startMark) !== 1) {
  console.error(`起始标记出现 ${count(startMark)} 次（必须恰好 1 次）：${startMark}`)
  process.exit(1)
}
const start = text.indexOf(startMark)
const end = text.indexOf(endMark, start + startMark.length)
if (end < 0) {
  console.error(`起始标记之后找不到结束标记：${endMark}`)
  process.exit(1)
}
await writeFile(target, text.slice(0, start) + replacement + text.slice(end), 'utf8')
console.log(`spliced ${target}: -${end - start} +${replacement.length} chars`)
