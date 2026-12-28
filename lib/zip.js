/**
 * 墨阁 · 小说工坊 —— 最小 ZIP 打包器。
 *
 * 只为一件事存在：把 EPUB 拼出来。EPUB 就是按规范摆好的 ZIP，
 * Node 自带 zlib 已经够用，不必为一个导出功能拉一个第三方依赖。
 *
 * 支持的只有「写」：deflate 压缩、中央目录、UTF-8 文件名。
 * 不写数据描述符（epub 的 mimetype 必须不带）、不做 ZIP64（书不会到 4GB）、
 * 不写注释、不写额外字段——读起来不会出错的子集，就是好子集。
 */
import { deflateRawSync } from 'node:zlib'

/** CRC-32 查表，模块加载时算一次。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let value = i
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[i] = value >>> 0
  }
  return table
})()

export function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** JS Date → DOS 时间/日期（2 秒精度，1980 年起）。 */
function dosStamp(date) {
  const valid = date instanceof Date && Number.isFinite(date.getTime())
  const at = valid ? date : new Date()
  const year = Math.max(1980, at.getFullYear())
  const time = (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2)
  const day = ((year - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate()
  return { time, day }
}

/**
 * @param {Array<{name:string, data?:Buffer|string, text?:string, store?:boolean}>} entries
 *   顺序即写入顺序（EPUB 要求 mimetype 第一个）。store = 不压缩。
 * @param {{date?:Date}} [options]
 * @returns {Buffer}
 */
export function packZip(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : []
  if (list.length === 0) throw new Error('zip 至少要有一个文件')
  if (list.length > 0xffff) throw new Error(`zip 文件太多（${list.length}），超过 65535 个`)

  const { time, day } = dosStamp(options.date)
  const parts = []
  const central = []
  let offset = 0
  const seen = new Set()

  for (const entry of list) {
    const name = String(entry?.name ?? '').replace(/\\/gu, '/')
    if (!name) throw new Error('zip 条目缺少文件名')
    if (seen.has(name)) throw new Error(`zip 里有重名条目：${name}`)
    seen.add(name)

    const raw = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(String(entry.data ?? entry.text ?? ''), 'utf8')
    const nameBytes = Buffer.from(name, 'utf8')
    const deflated = entry.store === true ? null : deflateRawSync(raw, { level: 9 })
    // 压缩反而变大的（极短的条目）就存原文，省得白忙
    const useDeflate = deflated !== null && deflated.length < raw.length
    const payload = useDeflate ? deflated : raw
    const method = useDeflate ? 8 : 0
    // 非 ASCII 文件名要置 UTF-8 标志位（bit 11），否则老工具会按 cp437 读
    const flags = /[^\x00-\x7f]/u.test(name) ? 0x0800 : 0
    const checksum = crc32(raw)

    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(flags, 6)
    header.writeUInt16LE(method, 8)
    header.writeUInt16LE(time, 10)
    header.writeUInt16LE(day, 12)
    header.writeUInt32LE(checksum, 14)
    header.writeUInt32LE(payload.length, 18)
    header.writeUInt32LE(raw.length, 22)
    header.writeUInt16LE(nameBytes.length, 26)
    header.writeUInt16LE(0, 28)

    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE(20, 4) // 生成程序版本
    record.writeUInt16LE(20, 6) // 解压所需版本
    record.writeUInt16LE(flags, 8)
    record.writeUInt16LE(method, 10)
    record.writeUInt16LE(time, 12)
    record.writeUInt16LE(day, 14)
    record.writeUInt32LE(checksum, 16)
    record.writeUInt32LE(payload.length, 20)
    record.writeUInt32LE(raw.length, 24)
    record.writeUInt16LE(nameBytes.length, 28)
    record.writeUInt16LE(0, 30) // 额外字段
    record.writeUInt16LE(0, 32) // 注释
    record.writeUInt16LE(0, 34) // 起始磁盘
    record.writeUInt16LE(0, 36) // 内部属性
    record.writeUInt32LE(0, 38) // 外部属性
    record.writeUInt32LE(offset, 42)

    parts.push(header, nameBytes, payload)
    central.push(record, nameBytes)
    offset += header.length + nameBytes.length + payload.length
    if (offset > 0xffffffff) throw new Error('zip 超过 4GB，不支持')
  }

  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(list.length, 8)
  end.writeUInt16LE(list.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)

  return Buffer.concat([...parts, directory, end])
}
