/**
 * 墨阁 · 小说工坊 —— 零依赖工具层。
 *
 * 这里只做纯 Node 的事：文件读写、TOML 子集、frontmatter、字数、中文序数。
 * 刻意不 import 任何 @deepseek-ai/* 包：bundle 以本地目录安装时不保证能解析到
 * 这些包，零依赖可以让插件在任何 profile 里加载成功。
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'

/* ------------------------------------------------------------------ 文件 */

export async function readText(path) {
  return await readFile(path, 'utf8')
}

export async function readTextOr(path, fallback = null) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'EISDIR')) return fallback
    throw error
  }
}

export async function writeText(path, text) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text, 'utf8')
  return path
}

/**
 * rename 在 Windows 上偶尔会被杀毒/索引程序、或者正打开着这个文件的编辑器占住
 * （EPERM / EBUSY / EACCES）。那不是数据坏了，是别人正拿着它：退一步再试。
 *
 * 12 次、退避到 500ms 封顶（总计约 2 秒）：Windows Defender 对刚写出的临时文件做实时扫描时，
 * 目标会短暂锁住 1 秒上下，8 次/400ms 那次偶尔还是不够（2026-12-12 并发测试撞到过一次 EPERM）。
 */
async function renameWithRetry(from, to, attempts = 12) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await rename(from, to)
    } catch (error) {
      const transient = error && (error.code === 'EPERM' || error.code === 'EBUSY' || error.code === 'EACCES')
      if (!transient) throw error
      if (attempt >= attempts - 1) {
        const wrapped = new Error(`${to} 写不进去：文件正被别的程序占着（${error.code}）。关掉打开它的编辑器，或让杀毒软件跳过这个目录，再试一次。`)
        wrapped.code = error.code
        wrapped.path = to
        throw wrapped
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(500, 10 * 2 ** attempt)))
    }
  }
}

/** 先写临时文件再 rename：长跑时断电/取消不会留下半个文件。 */
export async function writeTextAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, text, 'utf8')
  await renameWithRetry(tmp, path)
  return path
}

/** 二进制版原子写（导出 epub 这类打包产物用）。 */
export async function writeBytesAtomic(path, bytes) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, bytes)
  await renameWithRetry(tmp, path)
  return path
}

export async function ensureDir(path) {
  await mkdir(path, { recursive: true })
  return path
}

/**
 * 内容版本号：编辑冲突检测靠它。换行与首尾空白不算改动（Windows 换行不会误报冲突）。
 */
export function contentHash(text) {
  return createHash('sha1').update(String(text ?? '').replace(/\r\n/gu, '\n').trim(), 'utf8').digest('hex').slice(0, 16)
}

/** 文件的内容版本号；文件不存在返回空串。 */
export async function fileVersion(path) {
  const text = await readTextOr(path, null)
  return text === null ? '' : contentHash(text)
}

export async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

export function existsSyncPath(path) {
  return existsSync(path)
}

export async function listDir(path) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw error
  }
}

export async function removeFile(path) {
  await rm(path, { force: true })
}

/** 只允许在 root 内部解析相对路径，挡住 ../ 越界。 */
export function safeJoin(root, ...parts) {
  const target = resolve(root, ...parts)
  const rel = relative(resolve(root), target)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`路径越界：${parts.join('/')} 不在工作区内`)
  }
  return target
}

export function toPosix(path) {
  return normalize(path).split(sep).join('/')
}

/* ------------------------------------------------------------------ 文本 */

/** 字数口径：去掉空白后的字符数（中文按字、英文按字符，与墨阁 rune 计数同量级）。 */
export function countWords(text) {
  if (typeof text !== 'string') return 0
  return text.replace(/\s+/gu, '').length
}

/** 正文口径：去掉 frontmatter 与行内标记后的可读字数。 */
export function countProse(text) {
  if (typeof text !== 'string') return 0
  const { body } = parseFrontmatter(text)
  return countWords(
    body
      .replace(/^#{1,6}\s+/gmu, '')
      .replace(/[*_`>]/gu, '')
      .replace(/^\s*[-*+]\s+/gmu, ''),
  )
}

export function truncate(text, max) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 14))}\n…（已截断 ${value.length - max} 字）`
}

/** 按 UTF-8 字节上限截断（背包预算用）。 */
export function truncateBytes(text, maxBytes) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0))
  if (limit === 0) return ''
  if (Buffer.byteLength(value, 'utf8') <= limit) return value
  const marker = '\n…（已截断）'
  const markerBytes = Buffer.byteLength(marker, 'utf8')
  const budget = Math.max(0, limit - markerBytes)
  let out = ''
  let used = 0
  for (const char of value) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > budget) break
    out += char
    used += size
  }
  // 预算连省略记号都放不下时，只返回能放下的正文前缀（不超 budgetBytes）。
  if (limit < markerBytes) {
    let plain = ''
    let bytes = 0
    for (const char of value) {
      const size = Buffer.byteLength(char, 'utf8')
      if (bytes + size > limit) break
      plain += char
      bytes += size
    }
    return plain
  }
  return `${out}${marker}`
}

/** 按 UTF-8 字节上限保留尾部（最近内容优先：滚动摘要的提醒、前情后段）。 */
export function tailBytes(text, maxBytes) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0))
  if (limit === 0) return ''
  if (Buffer.byteLength(value, 'utf8') <= limit) return value
  const marker = '…（已截断较早部分）\n'
  const markerBytes = Buffer.byteLength(marker, 'utf8')
  const budget = Math.max(0, limit - markerBytes)
  let out = ''
  let used = 0
  for (const char of [...value].reverse()) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > budget) break
    out = char + out
    used += size
  }
  if (limit < markerBytes) {
    // 极小预算不返回超长记号；只保留能放下的尾部。
    let plain = ''
    let bytes = 0
    for (const char of [...value].reverse()) {
      const size = Buffer.byteLength(char, 'utf8')
      if (bytes + size > limit) break
      plain = char + plain
      bytes += size
    }
    return plain
  }
  return `${marker}${out}`
}

/** 取文本最后一段（接缝锚点用）：最后 n 个非空段落。 */
export function tailParagraphs(text, n = 1) {
  const body = parseFrontmatter(text).body
  const paras = body
    .split(/\n{2,}/u)
    .map(item => item.trim())
    .filter(item => item.length > 0)
  return paras.slice(-n).join('\n\n')
}

/** 取文本开头第一段（开场承接用）。 */
export function headParagraph(text) {
  const body = parseFrontmatter(text).body
  const paras = body
    .split(/\n{2,}/u)
    .map(item => item.trim())
    .filter(item => item.length > 0)
  return paras[0] ?? ''
}

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九']

/** 阿拉伯数字 → 中文序数（1 → 一，21 → 二十一，105 → 一百零五）。 */
export function chineseNumber(input) {
  let n = Math.trunc(Number(input))
  if (!Number.isFinite(n) || n < 0) return String(input)
  if (n === 0) return '零'
  const parts = []
  const units = [
    [100000000, '亿'],
    [10000, '万'],
    [1000, '千'],
    [100, '百'],
    [10, '十'],
  ]
  for (const [value, unit] of units) {
    if (n >= value) {
      const count = Math.floor(n / value)
      parts.push(`${chineseNumber(count)}${unit}`)
      n %= value
    }
  }
  if (n > 0) parts.push(CN_DIGITS[n])
  let text = parts.join('')
  // 一十一 → 十一，一十 → 十
  text = text.replace(/^一十/u, '十')
  // 一百一 → 一百零一
  if (n > 0 && n < 10 && /[百千万亿]$/u.test(text.replace(/[一二三四五六七八九]$/u, ''))) {
    text = text.replace(/([一二三四五六七八九])$/u, '零$1')
  }
  return text
}

/** 第 N 章 / 第 N 卷。 */
export function chapterLabel(n) {
  return `第${chineseNumber(n)}章`
}

export function volumeLabel(n) {
  return `第${chineseNumber(n)}卷`
}

/** 标题清洗：去掉换行、引号、编号前缀，限制长度。 */
export function cleanTitle(raw, max = 24) {
  const value = String(raw ?? '')
    .replace(/\s+/gu, ' ')
    .replace(/^[《「『"']|[》」』"']$/gu, '')
    .trim()
  const noIndex = value.replace(/^第?[0-9零一二三四五六七八九十百千]+[章节卷回][\s·:：-]*/u, '')
  return truncate(noIndex || value, max).replace(/\n.*$/u, '')
}

export function slugify(raw, fallback = 'book') {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  return value.length > 0 ? value.slice(0, 60) : fallback
}

export function pad(n, width = 3) {
  return String(n).padStart(width, '0')
}

export function chapterDir(n) {
  return `.ch${pad(n)}`
}

export function batchId(n) {
  return `batch-${pad(n)}`
}

/* ------------------------------------------------------------- TOML 子集 */

/**
 * 解析墨阁用到的 TOML 子集：注释、字符串/数字/布尔/数组、
 * [table]、[[array of table]]。不做日期、多行字符串、点号键。
 */
export function parseToml(text) {
  const root = {}
  let current = root
  const lines = String(text ?? '').split(/\r?\n/u)
  for (const rawLine of lines) {
    const line = stripTomlComment(rawLine).trim()
    if (line.length === 0) continue
    if (line.startsWith('[[') && line.endsWith(']]')) {
      const parts = tableParts(line.slice(2, -2))
      if (parts.length === 0) continue
      current = pushArrayTable(root, parts)
      continue
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      const parts = tableParts(line.slice(1, -1))
      if (parts.length === 0) continue
      current = tableNode(root, parts)
      continue
    }
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const key = line.slice(0, eq).trim().replace(/^"(.*)"$/u, '$1')
    const rawValue = line.slice(eq + 1).trim()
    current[key] = parseTomlValue(rawValue)
  }
  return root
}

/** `[a.b]` / `[[a.b]]` 的表名拆成路径；支持带引号的简单表名。 */
function tableParts(name) {
  return String(name ?? '')
    .split('.')
    .map(part => part.trim().replace(/^"(.*)"$/u, '$1'))
    .filter(part => part.length > 0)
}

/**
 * 沿路径找（或建）表节点。
 * 中间节点是表数组（`[[a.b]]` 产生）时按 TOML 语义落到最后一个元素。
 */
function descendTable(node, key) {
  const existing = node[key]
  if (Array.isArray(existing)) {
    if (existing.length === 0 || !isPlainObject(existing[existing.length - 1])) existing.push({})
    return existing[existing.length - 1]
  }
  if (isPlainObject(existing)) return existing
  const created = {}
  node[key] = created
  return created
}

function tableNode(root, parts) {
  let node = root
  for (const part of parts) node = descendTable(node, part)
  return node
}

function pushArrayTable(root, parts) {
  let node = root
  for (const part of parts.slice(0, -1)) node = descendTable(node, part)
  const key = parts[parts.length - 1]
  if (!Array.isArray(node[key])) node[key] = []
  const entry = {}
  node[key].push(entry)
  return entry
}

function stripTomlComment(line) {
  let inString = false
  let quote = ''
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]
    if (inString) {
      if (char === quote && line[i - 1] !== '\\') inString = false
      continue
    }
    if (char === '"' || char === "'") {
      inString = true
      quote = char
      continue
    }
    if (char === '#') return line.slice(0, i)
  }
  return line
}

function parseTomlValue(raw) {
  const value = raw.trim()
  if (value.startsWith('"') && value.endsWith('"')) return unescapeToml(value.slice(1, -1))
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1)
  if (value === 'true') return true
  if (value === 'false') return false
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    if (inner.length === 0) return []
    return splitTopLevel(inner).map(item => parseTomlValue(item))
  }
  if (/^[+-]?\d+$/u.test(value)) return Number.parseInt(value, 10)
  if (/^[+-]?\d*\.\d+$/u.test(value)) return Number.parseFloat(value)
  return value
}

function splitTopLevel(text) {
  const out = []
  let depth = 0
  let inString = false
  let quote = ''
  let buffer = ''
  let escaped = false
  for (const char of text) {
    if (inString) {
      buffer += char
      // 双引号串里的 \" 不是结束引号（否则带引号的数组项会被错切）。
      if (escaped) {
        escaped = false
        continue
      }
      if (char === '\\' && quote === '"') {
        escaped = true
        continue
      }
      if (char === quote) inString = false
      continue
    }
    if (char === '"' || char === "'") {
      inString = true
      quote = char
      buffer += char
      continue
    }
    if (char === '[' || char === '{') depth += 1
    if (char === ']' || char === '}') depth -= 1
    if (char === ',' && depth === 0) {
      out.push(buffer.trim())
      buffer = ''
      continue
    }
    buffer += char
  }
  if (buffer.trim().length > 0) out.push(buffer.trim())
  return out
}

function unescapeToml(value) {
  return value.replace(/\\n/gu, '\n').replace(/\\t/gu, '\t').replace(/\\"/gu, '"').replace(/\\\\/gu, '\\')
}

/** 把对象写回 TOML；嵌套对象写成 [table]，数组里的对象写成 [[table]]。 */
export function stringifyToml(object) {
  const lines = []
  emitTomlTable(object, [], lines)
  return `${lines.join('\n')}\n`
}

/** 递归写表：先标量，再子表，最后数组表；与 parseToml 的嵌套路径能力对应。 */
function emitTomlTable(value, path, lines) {
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue
    if (isPlainObject(item)) continue
    if (Array.isArray(item) && item.length > 0 && item.every(isPlainObject)) continue
    lines.push(`${key} = ${formatTomlValue(item)}`)
  }
  for (const [key, item] of Object.entries(value)) {
    if (!isPlainObject(item)) continue
    lines.push('', `[${[...path, key].join('.')}]`)
    emitTomlTable(item, [...path, key], lines)
  }
  for (const [key, item] of Object.entries(value)) {
    if (!Array.isArray(item) || item.length === 0 || !item.every(isPlainObject)) continue
    for (const entry of item) {
      lines.push('', `[[${[...path, key].join('.')}]]`)
      emitTomlTable(entry, [...path, key], lines)
    }
  }
}

function formatTomlValue(value) {
  if (typeof value === 'string') return `"${value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"').replace(/\n/gu, '\\n')}"`
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(formatTomlValue).join(', ')}]`
  if (value === null || value === undefined) return '""'
  return `"${String(value).replace(/"/gu, '\\"')}"`
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/* ------------------------------------------------------- frontmatter（YAML 子集） */

/**
 * 解析 Markdown 顶部 frontmatter。支持：
 *   key: value / key: "quoted" / key: [a, b] / key: <number|bool> / 多行块（| 与 >）
 * 足够覆盖墨阁的 book.toml 之外的卡片、章纲、批次卡、审校报告。
 */
export function parseFrontmatter(text) {
  const source = String(text ?? '')
  if (!source.startsWith('---')) {
    return { data: {}, body: source, hasFrontmatter: false }
  }
  const end = source.indexOf('\n---', 3)
  if (end < 0) return { data: {}, body: source, hasFrontmatter: false }
  const raw = source.slice(3, end).replace(/^\r?\n/u, '')
  let body = source.slice(end + 4)
  if (body.startsWith('\r\n')) body = body.slice(2)
  else if (body.startsWith('\n')) body = body.slice(1)
  return { data: parseYamlSubset(raw), body, hasFrontmatter: true }
}

function parseYamlSubset(raw) {
  const out = {}
  const lines = raw.split(/\r?\n/u)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\s*#/u.test(line) || line.trim().length === 0) continue
    const match = /^([A-Za-z_][\w.-]*)\s*:\s*(.*)$/u.exec(line)
    if (!match) continue
    const key = match[1]
    const rest = match[2]
    if (rest === '|' || rest === '>') {
      const block = []
      let j = i + 1
      while (j < lines.length && (lines[j].startsWith('  ') || lines[j].trim() === '')) {
        block.push(lines[j].replace(/^ {2}/u, ''))
        j += 1
      }
      i = j - 1
      out[key] = rest === '|' ? block.join('\n').replace(/\n+$/u, '') : block.join(' ').trim()
      continue
    }
    out[key] = parseYamlScalar(rest.trim())
  }
  return out
}

function parseYamlScalar(value) {
  if (value.length === 0) return ''
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    if (inner.length === 0) return []
    return splitTopLevel(inner).map(item => parseYamlScalar(item.trim()))
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    // 与 formatYamlValue 的转义对称：否则带引号的值每存一次就多一层反斜杠。
    return value.slice(1, -1).replace(/\\(["\\n])/gu, (_match, char) => (char === 'n' ? '\n' : char))
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1)
  }
  if (value === 'true') return true
  if (value === 'false') return false
  if (value === 'null' || value === '~') return null
  if (/^[+-]?\d+$/u.test(value)) return Number.parseInt(value, 10)
  if (/^[+-]?\d*\.\d+$/u.test(value)) return Number.parseFloat(value)
  return value
}

export function stringifyFrontmatter(data, body = '') {
  const lines = ['---']
  for (const [key, value] of Object.entries(data ?? {})) {
    if (value === undefined) continue
    lines.push(`${key}: ${formatYamlValue(value)}`)
  }
  lines.push('---', '')
  return `${lines.join('\n')}${String(body ?? '')}`
}

function formatYamlValue(value) {
  if (Array.isArray(value)) return `[${value.map(formatYamlValue).join(', ')}]`
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  if (isPlainObject(value)) return formatYamlValue(JSON.stringify(value))
  const text = String(value)
  if (
    text.length === 0 ||
    /^[\d.+-]/u.test(text) ||
    /[:#\[\]{},"'\\\n\r|>]/u.test(text) ||
    text.trim() !== text ||
    text === 'true' ||
    text === 'false' ||
    text === 'null' ||
    text === '~'
  ) {
    // 值必须留在一行里：换行写成 \n，读回时还原。
    return `"${text.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"').replace(/\r?\n/gu, '\\n')}"`
  }
  return text
}

/* ------------------------------------------------------------------ 其他 */

/** 从代码块里抠出 JSON（模型常带 ```json 围栏或前后废话）。 */
export function extractJson(text) {
  const source = String(text ?? '').trim()
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/u.exec(source)
  const candidate = fence ? fence[1].trim() : source
  const attempts = [candidate]
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) attempts.push(candidate.slice(firstBrace, lastBrace + 1))
  const firstBracket = candidate.indexOf('[')
  const lastBracket = candidate.lastIndexOf(']')
  if (firstBracket >= 0 && lastBracket > firstBracket) attempts.push(candidate.slice(firstBracket, lastBracket + 1))
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt)
    } catch {
      // 继续尝试下一种切法
    }
  }
  return null
}

/**
 * 把模型调用的报错翻成作者看得懂的一句话。原始报错（常常是一段 JSON）留在括号里备查。
 */
export function humanizeError(error) {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const text = raw.toLowerCase()
  const brief = raw.replace(/\s+/gu, ' ').slice(0, 120)
  if (error?.code === 'BOOK_BUSY') return raw
  if (/overload|\b529\b|\b503\b|busy|unavailable/u.test(text)) return `模型服务现在太忙，重试了几次都没排上。稍后再点一次，会从这里接着来。（${brief}）`
  if (/rate.?limit|\b429\b/u.test(text)) return `模型调用太频繁，被限流了。等一会儿再点一次，会从这里接着来。（${brief}）`
  if (/\b401\b|\b403\b|unauthorized|invalid.{0,12}key|authentication/u.test(text)) return `模型服务拒绝了这次调用：密钥或权限有问题。到 DSH 的模型设置里检查一下。（${brief}）`
  if (/no longer available|not.?found|\b404\b|model.{0,20}not/u.test(text)) return `这个模型用不了了（可能已下线或没有权限）。到设置里换一个模型。（${brief}）`
  if (/network|fetch failed|econn|etimedout|socket|transport|timeout/u.test(text)) return `连不上模型服务，或者等太久没有回应。检查网络后再点一次，会从这里接着来。（${brief}）`
  if (error?.code === 'EMPTY_RESPONSE' || /empty_response/u.test(text)) return '模型想了很久，但没有写出正文（思考把输出额度用完了）。再点一次通常就好；总是这样的话，换一个不那么爱长考的模型。'
  if (error?.code === 'BAD_JSON' || /可解析的 json/u.test(text)) return '模型两次都没有按要求的格式回答。再点一次通常就好；总是这样的话，换一个模型。'
  return raw
}

export function nowIso() {
  return new Date().toISOString()
}

/** YYYY-MM-DD（写进 frontmatter 用）。 */
export function formatDate(date = new Date()) {
  const pad2 = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

export function uniq(items) {
  return [...new Set(items)]
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/** 逐项比较两份 id 列表的差集。 */
export function diffIds(expected, actual) {
  const actualSet = new Set(actual)
  const expectedSet = new Set(expected)
  return {
    missing: expected.filter(id => !actualSet.has(id)),
    extra: actual.filter(id => !expectedSet.has(id)),
  }
}

export { join, dirname, resolve, relative }
