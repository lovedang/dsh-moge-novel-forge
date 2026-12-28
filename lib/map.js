/**
 * 墨阁 · 小说工坊 —— 板块式手绘地形图。
 *
 * 地图不是画出来的，是从设定卡「算」出来的：
 *   板块（type: region 的地点卡）→ 一块领土，按归属势力上色
 *   据点（其余地点卡）          → 板块里的图标
 *   邻接（adjacent）            → 板块挨在一起，中间画道路并标路程
 *
 * 所以改一张卡、拖一下位置，图立刻跟着变；图和设定永远对得上。
 * 全部是纯函数、确定性的：同一份输入 + 同一个种子 = 同一张图。
 *
 * 生成步骤：
 *   1 布局    方位提示 + 力导向（相邻的靠近，不相邻的推开）
 *   2 长板块  网格上按「到中心的距离 / 半径 + 噪声」归属，得到不规则的领土
 *   3 清理    去碎块、填小洞、平滑锯齿
 *   4 描边    提取轮廓与板块之间的边界，抽稀 + Chaikin 平滑
 *   5 摆放    板块名放在最深处；据点互相拉开；道路穿过边界中点
 *   6 地形    按地形撒符号（山、林、沙丘、城区……）
 *
 * renderMapSvg() 把结果画成 SVG：羊皮纸底、抖动的墨线、势力半透明底色。
 */

export const MAP_WIDTH = 1200
export const MAP_HEIGHT = 800
export const MAP_CELL = 10
const COLS = MAP_WIDTH / MAP_CELL
const ROWS = MAP_HEIGHT / MAP_CELL

export const FACTION_COLORS = ['#b5533c', '#3f6f8f', '#6b8e4e', '#8a5a9e', '#c08a2d', '#3d8b83', '#a34a6a', '#5a6272', '#7b5b3a', '#4f5fa8', '#9a7b2f', '#2f7a5b']

const DIRECTION_POS = {
  北: [0.5, 0.2],
  东北: [0.76, 0.24],
  东: [0.8, 0.5],
  东南: [0.76, 0.76],
  南: [0.5, 0.8],
  西南: [0.24, 0.76],
  西: [0.2, 0.5],
  西北: [0.24, 0.24],
  中: [0.5, 0.5],
}

const SIZE_RADIUS = { small: 9, medium: 12, large: 15 }
const WATER_TERRAINS = new Set(['海域', '水域'])

/* ------------------------------------------------------------- 随机与噪声 */

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hash2(seed, x, y) {
  let h = (seed ^ Math.imul(x, 374761393) ^ Math.imul(y, 668265263)) >>> 0
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

/** 平滑的格点噪声，返回 0..1。scale = 一个起伏大约占多少格。 */
function valueNoise(seed, x, y, scale) {
  const fx = x / scale
  const fy = y / scale
  const x0 = Math.floor(fx)
  const y0 = Math.floor(fy)
  const tx = fx - x0
  const ty = fy - y0
  const sx = tx * tx * (3 - 2 * tx)
  const sy = ty * ty * (3 - 2 * ty)
  const a = hash2(seed, x0, y0)
  const b = hash2(seed, x0 + 1, y0)
  const c = hash2(seed, x0, y0 + 1)
  const d = hash2(seed, x0 + 1, y0 + 1)
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy
}

export function seedFrom(text) {
  let hash = 2166136261
  for (const char of String(text ?? '')) {
    hash ^= char.codePointAt(0)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash >>> 0
}

/**
 * 把「怎么走 / 走多久」压成一小截：图上只有一行字的位置。
 *   「从临川边郡关门北口到北境关外荒原，骑马两日、步行三日」→「骑马两日」
 *   「关门北口官道」→「关门北口官道」
 */
export function shortenRoute(text, max = 12) {
  let value = String(text ?? '').replace(/\|/gu, '／').trim()
  if (value.length <= max) return value
  // 先取最后一个逗号/顿号之后的部分：那里通常就是「怎么走」或「走多久」
  const tail = value.split(/[，,；;。]/u).map(part => part.trim()).filter(Boolean).pop()
  if (tail && tail.length <= max) return tail
  // 再试「骑马两日」这类短句
  const short = /([\u4e00-\u9fff]{0,4}(?:半|一|两|二|三|四|五|六|七|八|九|十|\d+)[日天月年小时分钟旬周]+)/u.exec(value)
  if (short && short[1].length <= max) return short[1]
  return `${value.slice(0, max - 1)}…`
}
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const round1 = value => Math.round(value * 10) / 10

/* ----------------------------------------------------------------- 布局 */

function layout(regions, links, seed, manual) {
  const rand = mulberry32(seed ^ 0x9e3779b9)
  const nodes = regions.map(region => {
    const fixed = manual?.positions?.[region.id]
    const hint = DIRECTION_POS[region.direction] ?? null
    let x
    let y
    if (fixed && Number.isFinite(fixed.x) && Number.isFinite(fixed.y)) {
      x = fixed.x
      y = fixed.y
    } else if (Number.isFinite(region.mapX) && Number.isFinite(region.mapY)) {
      x = (region.mapX / 100) * COLS
      y = (region.mapY / 100) * ROWS
    } else if (hint) {
      x = hint[0] * COLS + (rand() - 0.5) * 10
      y = hint[1] * ROWS + (rand() - 0.5) * 8
    } else {
      x = (0.2 + rand() * 0.6) * COLS
      y = (0.2 + rand() * 0.6) * ROWS
    }
    return { id: region.id, x, y, r: SIZE_RADIUS[region.size] ?? SIZE_RADIUS.medium, fixed: Boolean(fixed) }
  })

  // 半径整体缩放：让所有板块的圆面积之和占图面约四成，板块多就小、少就大。
  const areaSum = nodes.reduce((sum, node) => sum + Math.PI * node.r * node.r, 0)
  const k = clamp(Math.sqrt((0.4 * COLS * ROWS) / Math.max(1, areaSum)), 0.5, 1.7)
  for (const node of nodes) node.r *= k

  const index = new Map(nodes.map((node, i) => [node.id, i]))
  const adjacent = new Set()
  for (const link of links) {
    const a = index.get(link.a)
    const b = index.get(link.b)
    if (a === undefined || b === undefined || a === b) continue
    adjacent.add(a < b ? `${a}:${b}` : `${b}:${a}`)
  }

  const iterations = 320
  for (let iter = 0; iter < iterations; iter += 1) {
    const cool = 1 - iter / iterations
    const move = nodes.map(() => [0, 0])
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i]
        const b = nodes[j]
        let dx = b.x - a.x
        let dy = b.y - a.y
        let dist = Math.hypot(dx, dy)
        if (dist < 0.01) {
          dx = rand() - 0.5
          dy = rand() - 0.5
          dist = Math.hypot(dx, dy)
        }
        const ux = dx / dist
        const uy = dy / dist
        let force = 0
        if (adjacent.has(`${i}:${j}`)) {
          // 相邻：拉到「两圆略有重叠」的距离，板块才会接壤。
          force = (dist - (a.r + b.r) * 0.88) * 0.06
        } else {
          // 不相邻：留出一道缝（海、山），别挨上。
          const gap = (a.r + b.r) * 1.2
          if (dist < gap) force = (dist - gap) * 0.09
        }
        move[i][0] += ux * force
        move[i][1] += uy * force
        move[j][0] -= ux * force
        move[j][1] -= uy * force
      }
    }
    nodes.forEach((node, i) => {
      if (node.fixed) return
      node.x += move[i][0] * (0.6 + cool) + (COLS / 2 - node.x) * 0.004
      node.y += move[i][1] * (0.6 + cool) + (ROWS / 2 - node.y) * 0.004
      const margin = 6 + node.r * 0.55
      node.x = clamp(node.x, margin, COLS - margin)
      node.y = clamp(node.y, margin, ROWS - margin)
    })
  }
  return nodes
}

/* --------------------------------------------------------------- 长板块 */

function grow(nodes, seed) {
  const owner = new Int16Array(COLS * ROWS).fill(-1)
  for (let y = 0; y < ROWS; y += 1) {
    for (let x = 0; x < COLS; x += 1) {
      const edge = Math.min(x, y, COLS - 1 - x, ROWS - 1 - y)
      const edgePenalty = edge < 5 ? (5 - edge) * 0.26 : 0
      const coast = (valueNoise(seed, x, y, 11) - 0.5) * 0.5 + (valueNoise(seed + 7, x, y, 4.5) - 0.5) * 0.22
      let best = Infinity
      let bestIndex = -1
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i]
        const d = Math.hypot(x + 0.5 - node.x, y + 0.5 - node.y) / node.r + (valueNoise(seed + 101 * (i + 1), x, y, 7) - 0.5) * 0.34
        if (d < best) {
          best = d
          bestIndex = i
        }
      }
      if (best + coast + edgePenalty < 1) owner[y * COLS + x] = bestIndex
    }
  }
  return owner
}

const NEIGHBORS4 = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
]

/** 连通块（4 邻接）。返回每个块的格子下标数组。 */
function components(owner, value) {
  const seen = new Uint8Array(owner.length)
  const out = []
  for (let start = 0; start < owner.length; start += 1) {
    if (seen[start] || owner[start] !== value) continue
    const stack = [start]
    const cells = []
    seen[start] = 1
    while (stack.length > 0) {
      const cell = stack.pop()
      cells.push(cell)
      const x = cell % COLS
      const y = (cell - x) / COLS
      for (const [dx, dy] of NEIGHBORS4) {
        const nx = x + dx
        const ny = y + dy
        if (nx < 0 || ny < 0 || nx >= COLS || ny >= ROWS) continue
        const next = ny * COLS + nx
        if (seen[next] || owner[next] !== value) continue
        seen[next] = 1
        stack.push(next)
      }
    }
    out.push(cells)
  }
  return out
}

function majorityNeighbor(owner, cells, exclude) {
  const counts = new Map()
  for (const cell of cells) {
    const x = cell % COLS
    const y = (cell - x) / COLS
    for (const [dx, dy] of NEIGHBORS4) {
      const nx = x + dx
      const ny = y + dy
      if (nx < 0 || ny < 0 || nx >= COLS || ny >= ROWS) continue
      const value = owner[ny * COLS + nx]
      if (value === exclude) continue
      counts.set(value, (counts.get(value) ?? 0) + 1)
    }
  }
  let best = -1
  let bestCount = -1
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value
      bestCount = count
    }
  }
  return best
}

function cleanup(owner, nodes) {
  // 平滑锯齿：一个格子周围 8 格里有 5 格以上是同一个别人，就归过去。
  for (let pass = 0; pass < 2; pass += 1) {
    const next = owner.slice()
    for (let y = 0; y < ROWS; y += 1) {
      for (let x = 0; x < COLS; x += 1) {
        const self = owner[y * COLS + x]
        const counts = new Map()
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) continue
            const nx = x + dx
            const ny = y + dy
            const value = nx < 0 || ny < 0 || nx >= COLS || ny >= ROWS ? -1 : owner[ny * COLS + nx]
            counts.set(value, (counts.get(value) ?? 0) + 1)
          }
        }
        for (const [value, count] of counts) {
          if (value !== self && count >= 5) next[y * COLS + x] = value
        }
      }
    }
    owner.set(next)
  }

  // 每块板块只留最大的一片 + 够大的离岛；碎屑并入周围。
  for (let i = 0; i < nodes.length; i += 1) {
    const parts = components(owner, i).sort((a, b) => b.length - a.length)
    for (const part of parts.slice(1)) {
      if (part.length >= 14) continue
      const target = majorityNeighbor(owner, part, i)
      for (const cell of part) owner[cell] = target
    }
  }

  // 小水洼（不连到图边的小片海）填成陆地。
  for (const part of components(owner, -1)) {
    if (part.length >= 12) continue
    const touchesEdge = part.some(cell => {
      const x = cell % COLS
      const y = (cell - x) / COLS
      return x === 0 || y === 0 || x === COLS - 1 || y === ROWS - 1
    })
    if (touchesEdge) continue
    const target = majorityNeighbor(owner, part, -1)
    if (target >= 0) for (const cell of part) owner[cell] = target
  }

  // 被挤没了的板块：在中心强行留一小块，保证每张卡都在图上。
  for (let i = 0; i < nodes.length; i += 1) {
    let has = false
    for (let cell = 0; cell < owner.length; cell += 1) {
      if (owner[cell] === i) {
        has = true
        break
      }
    }
    if (has) continue
    const cx = Math.round(nodes[i].x)
    const cy = Math.round(nodes[i].y)
    for (let dy = -3; dy <= 3; dy += 1) {
      for (let dx = -3; dx <= 3; dx += 1) {
        if (dx * dx + dy * dy > 10) continue
        const x = clamp(cx + dx, 2, COLS - 3)
        const y = clamp(cy + dy, 2, ROWS - 3)
        owner[y * COLS + x] = i
      }
    }
  }
  return owner
}

/* ----------------------------------------------------------------- 描边 */

const STEP = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
]

/** 提取 inside 区域的全部轮廓环（格点坐标）。区域在行进方向的右手边。 */
function traceLoops(inside) {
  const width = COLS + 1
  const starts = new Map()
  const add = (x, y, dir) => {
    const key = y * width + x
    const list = starts.get(key)
    if (list) list.push(dir)
    else starts.set(key, [dir])
  }
  for (let y = 0; y < ROWS; y += 1) {
    for (let x = 0; x < COLS; x += 1) {
      if (!inside(x, y)) continue
      if (!inside(x, y - 1)) add(x, y, 0)
      if (!inside(x + 1, y)) add(x + 1, y, 1)
      if (!inside(x, y + 1)) add(x + 1, y + 1, 2)
      if (!inside(x - 1, y)) add(x, y + 1, 3)
    }
  }
  const take = (key, preferred) => {
    const list = starts.get(key)
    if (!list || list.length === 0) return -1
    let at = -1
    for (const dir of preferred) {
      at = list.indexOf(dir)
      if (at >= 0) break
    }
    if (at < 0) at = 0
    const [dir] = list.splice(at, 1)
    if (list.length === 0) starts.delete(key)
    return dir
  }
  const loops = []
  while (starts.size > 0) {
    const startKey = starts.keys().next().value
    const sx = startKey % width
    const sy = (startKey - sx) / width
    let dir = take(startKey, [])
    const loop = [[sx, sy]]
    let x = sx + STEP[dir][0]
    let y = sy + STEP[dir][1]
    let guard = 0
    while ((x !== sx || y !== sy) && guard < 100000) {
      guard += 1
      loop.push([x, y])
      const next = take(y * width + x, [(dir + 1) % 4, dir, (dir + 3) % 4])
      if (next < 0) break
      dir = next
      x += STEP[dir][0]
      y += STEP[dir][1]
    }
    if (loop.length >= 4) loops.push(loop)
  }
  return loops
}

/** 抽稀：只留 (x+y) 为偶数的格点。台阶因此变成斜线，且所有共用边的图形抽法一致。 */
function thin(points, keepEnds) {
  const out = points.filter(([x, y], index) => (x + y) % 2 === 0 || (keepEnds && (index === 0 || index === points.length - 1)))
  return out.length >= (keepEnds ? 2 : 3) ? out : points
}

function chaikinClosed(points, iterations = 2) {
  let current = points
  for (let it = 0; it < iterations; it += 1) {
    const next = []
    for (let i = 0; i < current.length; i += 1) {
      const p = current[i]
      const q = current[(i + 1) % current.length]
      next.push([0.75 * p[0] + 0.25 * q[0], 0.75 * p[1] + 0.25 * q[1]], [0.25 * p[0] + 0.75 * q[0], 0.25 * p[1] + 0.75 * q[1]])
    }
    current = next
  }
  return current
}

function chaikinOpen(points, iterations = 2) {
  let current = points
  for (let it = 0; it < iterations; it += 1) {
    if (current.length < 3) break
    const next = [current[0]]
    for (let i = 0; i < current.length - 1; i += 1) {
      const p = current[i]
      const q = current[i + 1]
      next.push([0.75 * p[0] + 0.25 * q[0], 0.75 * p[1] + 0.25 * q[1]], [0.25 * p[0] + 0.75 * q[0], 0.25 * p[1] + 0.75 * q[1]])
    }
    next.push(current[current.length - 1])
    current = next
  }
  return current
}

function toPath(points, closed) {
  if (points.length === 0) return ''
  const parts = points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${round1(x * MAP_CELL)} ${round1(y * MAP_CELL)}`)
  return `${parts.join('')}${closed ? 'Z' : ''}`
}

function loopsToPath(loops) {
  return loops.map(loop => toPath(chaikinClosed(thin(loop, false), 2), true)).join('')
}

/** 把一堆无向小边连成折线。 */
function chainEdges(edges) {
  const adj = new Map()
  const link = (a, b) => {
    const list = adj.get(a)
    if (list) list.push(b)
    else adj.set(a, [b])
  }
  for (const [a, b] of edges) {
    link(a, b)
    link(b, a)
  }
  const used = new Set()
  const edgeKey = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`)
  const walk = (start, first) => {
    const line = [start]
    used.add(edgeKey(start, first))
    let current = first
    for (;;) {
      line.push(current)
      const neighbors = adj.get(current)
      if (neighbors.length !== 2) break
      const next = neighbors.find(n => !used.has(edgeKey(current, n)))
      if (next === undefined) break
      used.add(edgeKey(current, next))
      current = next
    }
    return line
  }
  const lines = []
  for (const [vertex, neighbors] of adj) {
    if (neighbors.length === 2) continue
    for (const next of neighbors) if (!used.has(edgeKey(vertex, next))) lines.push(walk(vertex, next))
  }
  for (const [vertex, neighbors] of adj) {
    for (const next of neighbors) if (!used.has(edgeKey(vertex, next))) lines.push(walk(vertex, next))
  }
  return lines
}

function extractBorders(owner) {
  const width = COLS + 1
  const pairs = new Map()
  const push = (a, b, v1, v2) => {
    const key = a < b ? `${a}:${b}` : `${b}:${a}`
    const list = pairs.get(key)
    if (list) list.push([v1, v2])
    else pairs.set(key, [[v1, v2]])
  }
  for (let y = 0; y < ROWS; y += 1) {
    for (let x = 0; x < COLS; x += 1) {
      const self = owner[y * COLS + x]
      if (self < 0) continue
      if (x + 1 < COLS) {
        const right = owner[y * COLS + x + 1]
        if (right >= 0 && right !== self) push(self, right, y * width + x + 1, (y + 1) * width + x + 1)
      }
      if (y + 1 < ROWS) {
        const below = owner[(y + 1) * COLS + x]
        if (below >= 0 && below !== self) push(self, below, (y + 1) * width + x, (y + 1) * width + x + 1)
      }
    }
  }
  const out = []
  for (const [key, edges] of pairs) {
    const [a, b] = key.split(':').map(Number)
    const lines = chainEdges(edges)
      .map(line => line.map(vertex => [vertex % width, Math.floor(vertex / width)]))
      .sort((p, q) => q.length - p.length)
    const longest = lines[0]
    const mid = longest[Math.floor(longest.length / 2)]
    out.push({
      a,
      b,
      length: edges.length,
      mid,
      lines: lines.map(line => chaikinOpen(thin(line, true), 2)),
    })
  }
  return out
}

/* ----------------------------------------------------------------- 摆放 */

/** 每个格子到「别人的地盘或图边」的距离（格）。越大越在腹地。 */
function depthMap(owner) {
  const depth = new Int16Array(owner.length).fill(-1)
  let frontier = []
  for (let y = 0; y < ROWS; y += 1) {
    for (let x = 0; x < COLS; x += 1) {
      const self = owner[y * COLS + x]
      let edge = x === 0 || y === 0 || x === COLS - 1 || y === ROWS - 1
      if (!edge) {
        for (const [dx, dy] of NEIGHBORS4) {
          if (owner[(y + dy) * COLS + x + dx] !== self) {
            edge = true
            break
          }
        }
      }
      if (edge) {
        depth[y * COLS + x] = 1
        frontier.push(y * COLS + x)
      }
    }
  }
  let level = 1
  while (frontier.length > 0) {
    const next = []
    level += 1
    for (const cell of frontier) {
      const x = cell % COLS
      const y = (cell - x) / COLS
      for (const [dx, dy] of NEIGHBORS4) {
        const nx = x + dx
        const ny = y + dy
        if (nx < 0 || ny < 0 || nx >= COLS || ny >= ROWS) continue
        const target = ny * COLS + nx
        if (depth[target] >= 0 || owner[target] !== owner[cell]) continue
        depth[target] = level
        next.push(target)
      }
    }
    frontier = next
  }
  return depth
}

function regionCells(owner, count) {
  const cells = Array.from({ length: count }, () => [])
  for (let cell = 0; cell < owner.length; cell += 1) {
    if (owner[cell] >= 0) cells[owner[cell]].push(cell)
  }
  return cells
}

/** 折线上离某个点最近的顶点下标。 */
function indexOfNearest(points, target) {
  let best = -1
  let bestDistance = Infinity
  points.forEach(([x, y], index) => {
    const distance = Math.hypot(x - target[0], y - target[1])
    if (distance < bestDistance) {
      bestDistance = distance
      best = index
    }
  })
  return best
}

function poleOf(cells, depth, node) {
  let best = cells[0]
  let bestScore = -Infinity
  for (const cell of cells) {
    const x = cell % COLS
    const y = (cell - x) / COLS
    // 腹地优先；一样深时靠近布局中心（名字不至于漂到角落）。
    const score = depth[cell] * 10 - Math.hypot(x - node.x, y - node.y) * 0.2
    if (score > bestScore) {
      bestScore = score
      best = cell
    }
  }
  const x = best % COLS
  return { x: x + 0.5, y: (best - x) / COLS + 0.5, depth: depth[best] }
}

function placeSites(siteList, cells, depth, pole) {
  if (siteList.length === 0) return []
  const candidates = cells.filter(cell => depth[cell] >= 2)
  const pool = candidates.length >= siteList.length ? candidates : cells
  const placed = []
  // 都城或第一个据点放在腹地偏下（板块名在上方），其余用「最远点」依次拉开。
  const ordered = [...siteList].sort((a, b) => Number(Boolean(b.capitalOf)) - Number(Boolean(a.capitalOf)))
  ordered.forEach((site, index) => {
    if (index === 0) {
      placed.push({ site, x: pole.x, y: pole.y + Math.min(1.6, Math.max(0, pole.depth - 2)) })
      return
    }
    let best = pool[0]
    let bestScore = -Infinity
    for (const cell of pool) {
      const x = (cell % COLS) + 0.5
      const y = Math.floor(cell / COLS) + 0.5
      let nearest = Infinity
      for (const other of placed) nearest = Math.min(nearest, Math.hypot(x - other.x, y - other.y))
      const score = Math.min(nearest, 14) + Math.min(depth[cell], 4) * 0.8
      if (score > bestScore) {
        bestScore = score
        best = cell
      }
    }
    placed.push({ site, x: (best % COLS) + 0.5, y: Math.floor(best / COLS) + 0.5 })
  })
  return placed
}

/* ----------------------------------------------------------------- 地形 */

const TERRAIN_STYLE = {
  山地: { key: 'mountain', step: 3.4, chance: 0.9 },
  丘陵: { key: 'hill', step: 3.6, chance: 0.75 },
  森林: { key: 'tree', step: 2.8, chance: 0.9 },
  荒漠: { key: 'dune', step: 4.2, chance: 0.75 },
  沼泽: { key: 'marsh', step: 3.6, chance: 0.75 },
  雪原: { key: 'snow', step: 4, chance: 0.75 },
  草原: { key: 'grass', step: 4.2, chance: 0.6 },
  平原: { key: 'grass', step: 6, chance: 0.4 },
  郊野: { key: 'tree', step: 5.4, chance: 0.45 },
  城区: { key: 'block', step: 3.2, chance: 0.82 },
  海域: { key: 'wave', step: 5.5, chance: 0.6 },
  水域: { key: 'wave', step: 4.5, chance: 0.7 },
}

function scatterSymbols(regions, owner, depth, avoid, seed) {
  const symbols = []
  regions.forEach((region, index) => {
    const style = TERRAIN_STYLE[region.terrain] ?? TERRAIN_STYLE.平原
    const rand = mulberry32(seed + 977 * (index + 1))
    for (let gy = 1; gy < ROWS - 1; gy += style.step) {
      for (let gx = 1; gx < COLS - 1; gx += style.step) {
        const x = gx + (rand() - 0.5) * style.step * 0.7
        const y = gy + (rand() - 0.5) * style.step * 0.7
        const variant = Math.floor(rand() * 4)
        const keep = rand() < style.chance
        const cx = Math.floor(x)
        const cy = Math.floor(y)
        if (cx < 0 || cy < 0 || cx >= COLS || cy >= ROWS) continue
        const cell = cy * COLS + cx
        if (owner[cell] !== index || depth[cell] < 2 || !keep) continue
        if (avoid.some(point => Math.abs(point.x - x) < point.rx && Math.abs(point.y - y) < point.ry)) continue
        symbols.push([style.key, round1(x * MAP_CELL), round1(y * MAP_CELL), variant])
      }
    }
  })
  // 外海零星的波纹
  const rand = mulberry32(seed + 4242)
  for (let gy = 3; gy < ROWS - 2; gy += 7) {
    for (let gx = 3; gx < COLS - 2; gx += 9) {
      const x = gx + (rand() - 0.5) * 5
      const y = gy + (rand() - 0.5) * 4
      const keep = rand() < 0.55
      const cell = Math.floor(y) * COLS + Math.floor(x)
      if (owner[cell] !== -1 || depth[cell] < 3 || !keep) continue
      symbols.push(['wave', round1(x * MAP_CELL), round1(y * MAP_CELL), Math.floor(rand() * 4)])
    }
  }
  return symbols
}

/* --------------------------------------------------------------- 主函数 */

/**
 * @param {object} input
 * @param {Array<{id,name,terrain,size,faction,direction,mapX?,mapY?}>} input.regions
 * @param {Array<{id,name,type,parent,capitalOf?}>} input.sites
 * @param {Array<{a,b,via?,travel?,days?}>} input.links 板块之间的邻接
 * @param {number} input.seed
 * @param {{positions?:Record<string,{x:number,y:number}>}} [input.manual] 作者手动拖过的位置（格坐标）
 */
export function buildMap({ regions = [], sites = [], links = [], seed = 1, manual = {} }) {
  const usable = regions.slice(0, 16)
  if (usable.length === 0) {
    return { version: 1, seed, width: MAP_WIDTH, height: MAP_HEIGHT, empty: true, regions: [], sites: [], borders: [], roads: [], symbols: [], coast: '', manual }
  }
  const ids = new Set(usable.map(region => region.id))
  const cleanLinks = []
  const seenLinks = new Set()
  for (const link of links) {
    if (!ids.has(link.a) || !ids.has(link.b) || link.a === link.b) continue
    const key = link.a < link.b ? `${link.a}|${link.b}` : `${link.b}|${link.a}`
    if (seenLinks.has(key)) continue
    seenLinks.add(key)
    cleanLinks.push(link)
  }

  const nodes = layout(usable, cleanLinks, seed, manual)
  const owner = cleanup(grow(nodes, seed), nodes)
  const depth = depthMap(owner)
  const cellsByRegion = regionCells(owner, usable.length)
  const isWater = usable.map(region => WATER_TERRAINS.has(region.terrain))

  const outRegions = usable.map((region, index) => {
    const cells = cellsByRegion[index]
    const pole = poleOf(cells, depth, nodes[index])
    const loops = traceLoops((x, y) => x >= 0 && y >= 0 && x < COLS && y < ROWS && owner[y * COLS + x] === index)
    return {
      id: region.id,
      name: region.name,
      terrain: region.terrain,
      faction: region.faction ?? '',
      water: isWater[index],
      area: cells.length,
      center: { x: round1(nodes[index].x), y: round1(nodes[index].y) },
      label: { x: round1(pole.x * MAP_CELL), y: round1(pole.y * MAP_CELL) },
      pole,
      path: loopsToPath(loops),
    }
  })

  const coastLoops = traceLoops((x, y) => {
    if (x < 0 || y < 0 || x >= COLS || y >= ROWS) return false
    const value = owner[y * COLS + x]
    return value >= 0 && !isWater[value]
  })

  // 据点
  const outSites = []
  usable.forEach((region, index) => {
    const mine = sites.filter(site => site.parent === region.id)
    for (const placed of placeSites(mine, cellsByRegion[index], depth, outRegions[index].pole)) {
      outSites.push({
        id: placed.site.id,
        name: placed.site.name,
        type: placed.site.type === 'city' ? 'city' : 'site',
        parent: region.id,
        capitalOf: placed.site.capitalOf ?? '',
        x: round1(placed.x * MAP_CELL),
        y: round1(placed.y * MAP_CELL),
      })
    }
  })

  // 边界：数据里写了邻接的是「通路」，没写却挨上了的是「天险」。
  const linkKeys = new Map()
  for (const link of cleanLinks) {
    const a = usable.findIndex(region => region.id === link.a)
    const b = usable.findIndex(region => region.id === link.b)
    linkKeys.set(a < b ? `${a}:${b}` : `${b}:${a}`, link)
  }
  const rawBorders = extractBorders(owner)
  const borderByKey = new Map(rawBorders.map(border => [`${border.a}:${border.b}`, border]))
  const outBorders = rawBorders.map(border => ({
    a: usable[border.a].id,
    b: usable[border.b].id,
    open: linkKeys.has(`${border.a}:${border.b}`),
    water: isWater[border.a] || isWater[border.b],
    lines: border.lines.map(line => line.map(([x, y]) => [round1(x * MAP_CELL), round1(y * MAP_CELL)])),
  }))

  // 道路：从一块的主据点（没有就取腹地）到另一块的，陆路穿过边界中点，隔海走航线。
  const anchorOf = index => {
    const site = outSites.find(item => item.parent === usable[index].id)
    return site ? [site.x / MAP_CELL, site.y / MAP_CELL] : [outRegions[index].pole.x, outRegions[index].pole.y]
  }
  const outRoads = []
  for (const [key, link] of linkKeys) {
    const [a, b] = key.split(':').map(Number)
    const from = anchorOf(a)
    const to = anchorOf(b)
    const border = borderByKey.get(key)
    let points
    let labelAt
    let kind = 'land'
    if (border && !isWater[a] && !isWater[b]) {
      points = chaikinOpen([from, [(from[0] + border.mid[0]) / 2, (from[1] + border.mid[1]) / 2], border.mid, [(to[0] + border.mid[0]) / 2, (to[1] + border.mid[1]) / 2], to], 2)
      labelAt = border.mid
    } else {
      kind = 'sea'
      const mx = (from[0] + to[0]) / 2
      const my = (from[1] + to[1]) / 2
      const dx = to[0] - from[0]
      const dy = to[1] - from[1]
      const bend = [mx - dy * 0.14, my + dx * 0.14]
      points = chaikinOpen([from, bend, to], 3)
      labelAt = points[Math.floor(points.length / 2)]
    }
    // 标签处的道路方向 → 法线：渲染时沿法线把路名推到路边，不压在道路和地名上
    let normal = [0, -1]
    const mid = indexOfNearest(points, labelAt)
    if (mid >= 0) {
      const before = points[Math.max(0, mid - 1)]
      const after = points[Math.min(points.length - 1, mid + 1)]
      const dx = after[0] - before[0]
      const dy = after[1] - before[1]
      const length = Math.hypot(dx, dy)
      if (length > 0.001) normal = [-dy / length, dx / length]
      // 法线朝上：标签尽量放在道路上方
      if (normal[1] > 0) normal = [-normal[0], -normal[1]]
    }
    outRoads.push({
      a: usable[a].id,
      b: usable[b].id,
      kind,
      via: link.via ?? '',
      travel: link.travel ?? '',
      days: Number(link.days) > 0 ? Number(link.days) : 1,
      points: points.map(([x, y]) => [round1(x * MAP_CELL), round1(y * MAP_CELL)]),
      label: { x: round1(labelAt[0] * MAP_CELL), y: round1(labelAt[1] * MAP_CELL) },
      normal: [round1(normal[0] * 1000) / 1000, round1(normal[1] * 1000) / 1000],
    })
  }

  // 地形符号要让开名字和据点
  const avoid = [
    ...outRegions.map(region => ({ x: region.pole.x, y: region.pole.y - 1.6, rx: Math.max(4, region.name.length * 1.2), ry: 1.8 })),
    ...outSites.map(site => ({ x: site.x / MAP_CELL + site.name.length * 0.35, y: site.y / MAP_CELL, rx: 2.2 + site.name.length * 0.7, ry: 1.5 })),
    ...outRoads.map(road => ({ x: road.label.x / MAP_CELL, y: road.label.y / MAP_CELL, rx: 3.5, ry: 1.4 })),
  ]
  const symbols = scatterSymbols(usable, owner, depth, avoid, seed)

  return {
    version: 1,
    seed,
    width: MAP_WIDTH,
    height: MAP_HEIGHT,
    cell: MAP_CELL,
    regions: outRegions.map(({ pole, ...rest }) => rest),
    sites: outSites,
    borders: outBorders,
    roads: outRoads,
    symbols,
    coast: loopsToPath(coastLoops),
    manual: { positions: { ...(manual?.positions ?? {}) } },
  }
}

/* --------------------------------------------------------------- 路线 */

/**
 * 两块板块之间的最短路线（按路程天数）。据点先换算成所在板块。
 * @returns {{regions:string[], days:number, legs:Array}|null}
 */
export function shortestRoute(map, fromId, toId) {
  const regionOf = id => {
    if (map.regions.some(region => region.id === id)) return id
    return map.sites.find(site => site.id === id)?.parent ?? null
  }
  const start = regionOf(fromId)
  const goal = regionOf(toId)
  if (!start || !goal) return null
  if (start === goal) return { regions: [start], days: 0, legs: [] }
  const edges = new Map()
  for (const road of map.roads) {
    for (const [a, b] of [
      [road.a, road.b],
      [road.b, road.a],
    ]) {
      const list = edges.get(a)
      if (list) list.push({ to: b, road })
      else edges.set(a, [{ to: b, road }])
    }
  }
  const dist = new Map([[start, 0]])
  const prev = new Map()
  const done = new Set()
  for (;;) {
    let current = null
    let best = Infinity
    for (const [id, value] of dist) {
      if (!done.has(id) && value < best) {
        best = value
        current = id
      }
    }
    if (current === null) return null
    if (current === goal) break
    done.add(current)
    for (const edge of edges.get(current) ?? []) {
      const next = best + edge.road.days
      if (next < (dist.get(edge.to) ?? Infinity)) {
        dist.set(edge.to, next)
        prev.set(edge.to, { from: current, road: edge.road })
      }
    }
  }
  const regions = [goal]
  const legs = []
  let cursor = goal
  while (cursor !== start) {
    const step = prev.get(cursor)
    legs.unshift({ a: step.from, b: cursor, via: step.road.via, travel: step.road.travel, days: step.road.days, kind: step.road.kind })
    regions.unshift(step.from)
    cursor = step.from
  }
  return { regions, days: dist.get(goal), legs }
}

/** 两地相隔几段路（不看天数）。给「人物位置连续性」检查用；不连通返回 Infinity。 */
export function hopsBetween(map, fromId, toId) {
  const route = shortestRoute({ ...map, roads: map.roads.map(road => ({ ...road, days: 1 })) }, fromId, toId)
  return route ? route.legs.length : Infinity
}

/* ---------------------------------------------------------------- 画图 */

const esc = text =>
  String(text ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')

const linePath = points => points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${x} ${y}`).join('')

const FONT = "'Kaiti SC','STKaiti','KaiTi','楷体','Songti SC','SimSun',serif"

function symbolSvg([key, x, y, v]) {
  const s = 0.85 + v * 0.1
  switch (key) {
    case 'mountain': {
      const w = 9 * s
      const hgt = 11 * s
      return `<path d="M${round1(x - w)} ${round1(y + 4)}L${x} ${round1(y - hgt)}L${round1(x + w)} ${round1(y + 4)}" class="nf-m-ink"/><path d="M${x} ${round1(y - hgt)}L${round1(x + w * 0.25)} ${round1(y - hgt * 0.35)}L${round1(x - w * 0.1)} ${round1(y + 1)}" class="nf-m-shade"/>`
    }
    case 'hill':
      return `<path d="M${round1(x - 8 * s)} ${round1(y + 3)}Q${x} ${round1(y - 8 * s)} ${round1(x + 8 * s)} ${round1(y + 3)}" class="nf-m-ink"/>`
    case 'tree': {
      const r = 4.2 * s
      return `<path d="M${x} ${round1(y + 6)}L${x} ${round1(y + 1)}" class="nf-m-ink"/><circle cx="${x}" cy="${round1(y - r * 0.5)}" r="${round1(r)}" class="nf-m-tree"/>`
    }
    case 'dune':
      return `<path d="M${round1(x - 9 * s)} ${y}Q${round1(x - 3)} ${round1(y - 5 * s)} ${round1(x + 2)} ${y}T${round1(x + 10 * s)} ${round1(y - 1)}" class="nf-m-thin"/><circle cx="${round1(x + 3)}" cy="${round1(y + 4)}" r="0.8" class="nf-m-dot"/><circle cx="${round1(x - 5)}" cy="${round1(y + 5)}" r="0.8" class="nf-m-dot"/>`
    case 'marsh':
      return `<path d="M${round1(x - 8)} ${y}L${round1(x + 8)} ${y}M${round1(x - 4)} ${round1(y + 4)}L${round1(x + 5)} ${round1(y + 4)}" class="nf-m-thin"/><path d="M${round1(x - 2)} ${y}L${round1(x - 3)} ${round1(y - 5)}M${x} ${y}L${x} ${round1(y - 6)}M${round1(x + 2)} ${y}L${round1(x + 3)} ${round1(y - 5)}" class="nf-m-thin"/>`
    case 'snow': {
      const w = 7 * s
      return `<path d="M${round1(x - w)} ${round1(y + 3)}L${x} ${round1(y - 8 * s)}L${round1(x + w)} ${round1(y + 3)}" class="nf-m-snow"/>`
    }
    case 'grass':
      return `<path d="M${round1(x - 3)} ${round1(y + 2)}L${round1(x - 4)} ${round1(y - 3)}M${x} ${round1(y + 2)}L${x} ${round1(y - 4)}M${round1(x + 3)} ${round1(y + 2)}L${round1(x + 4)} ${round1(y - 3)}" class="nf-m-thin"/>`
    case 'block': {
      const w = 5 + v
      const hgt = 4 + ((v + 1) % 3)
      return `<rect x="${round1(x - w)}" y="${round1(y - hgt)}" width="${w}" height="${hgt + 2}" class="nf-m-block"/><rect x="${round1(x + 1)}" y="${round1(y - hgt + 2)}" width="${w - 1}" height="${hgt}" class="nf-m-block"/>`
    }
    case 'wave':
      return `<path d="M${round1(x - 9)} ${y}q3 -4 6 0t6 0t6 0" class="nf-m-wave"/>`
    default:
      return ''
  }
}

/** 天险：沿边界画一排山齿。 */
function ridgeMarks(points) {
  let out = ''
  let carried = 0
  for (let i = 0; i < points.length - 1; i += 1) {
    const [x1, y1] = points[i]
    const [x2, y2] = points[i + 1]
    const length = Math.hypot(x2 - x1, y2 - y1)
    if (length < 0.01) continue
    let at = 13 - carried
    while (at <= length) {
      const t = at / length
      const x = x1 + (x2 - x1) * t
      const y = y1 + (y2 - y1) * t
      out += `M${round1(x - 5)} ${round1(y + 3)}L${round1(x)} ${round1(y - 6)}L${round1(x + 5)} ${round1(y + 3)}`
      at += 13
    }
    carried = (carried + length) % 13
  }
  return out
}

function compassSvg(x, y) {
  return `<g transform="translate(${x} ${y})" class="nf-m-compass"><circle r="26" fill="none"/><circle r="19" fill="none" stroke-dasharray="2 4"/><path d="M0 -34L6 -6L0 0L-6 -6Z" class="fill"/><path d="M0 34L6 6L0 0L-6 6Z"/><path d="M34 0L6 6L0 0L6 -6Z"/><path d="M-34 0L-6 6L0 0L-6 -6Z"/><text y="-40" text-anchor="middle">北</text></g>`
}

/**
 * @param {object} map buildMap() 的结果
 * @param {object} [options]
 * @param {Array<{id,name,color}>} [options.factions]
 * @param {Record<string,string>} [options.ownership] 板块 id → 势力 id（按章回放时传入；缺省用图里记录的归属）
 * @param {Array<{id,name,at}>} [options.people] at = 据点或板块 id
 * @param {object} [options.layers] { faction, terrain, roads, people, labels } 各自可关
 * @param {string} [options.title]
 * @param {string[]} [options.route] 高亮的路线（板块 id 序列）
 */
export function renderMapSvg(map, { factions = [], ownership, people = [], layers = {}, title = '', subtitle = '', route = [] } = {}) {
  const show = { faction: true, terrain: true, roads: true, people: true, labels: true, ...layers }
  const width = map.width ?? MAP_WIDTH
  const height = map.height ?? MAP_HEIGHT
  const factionById = new Map(factions.map((faction, index) => [faction.id, { ...faction, color: faction.color || FACTION_COLORS[index % FACTION_COLORS.length] }]))
  const ownerOf = region => (ownership && ownership[region.id] !== undefined ? ownership[region.id] : region.faction) || ''
  const noise = (map.seed ?? 1) % 997

  const parts = []
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" class="nf-map" font-family="${FONT}">`,
    '<defs>',
    `<filter id="nf-ink" x="-2%" y="-2%" width="104%" height="104%"><feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="2" seed="${noise}" result="n"/><feDisplacementMap in="SourceGraphic" in2="n" scale="3.4" xChannelSelector="R" yChannelSelector="G"/></filter>`,
    `<filter id="nf-paper" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="0.75" numOctaves="3" seed="${noise + 3}"/><feColorMatrix values="0 0 0 0 0.36  0 0 0 0 0.27  0 0 0 0 0.15  0 0 0 0.16 0"/></filter>`,
    `<filter id="nf-stain" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="0.006" numOctaves="2" seed="${noise + 9}"/><feColorMatrix values="0 0 0 0 0.45  0 0 0 0 0.33  0 0 0 0 0.16  0 0 0 0.22 0"/></filter>`,
    '<radialGradient id="nf-vignette" cx="50%" cy="50%" r="72%"><stop offset="62%" stop-color="#3a2a14" stop-opacity="0"/><stop offset="100%" stop-color="#3a2a14" stop-opacity="0.34"/></radialGradient>',
    '<style>',
    '.nf-map text{font-family:inherit;user-select:none}',
    '.nf-m-ink{fill:none;stroke:#4a3a28;stroke-width:1.3;stroke-linecap:round;stroke-linejoin:round}',
    '.nf-m-shade{fill:none;stroke:#4a3a28;stroke-width:.8;opacity:.6}',
    '.nf-m-thin{fill:none;stroke:#5c4a34;stroke-width:.9;stroke-linecap:round;opacity:.75}',
    '.nf-m-dot{fill:#5c4a34;opacity:.6}',
    '.nf-m-tree{fill:#b9c08f;stroke:#4a3a28;stroke-width:1}',
    '.nf-m-snow{fill:#f7f4ec;stroke:#4a3a28;stroke-width:1.1;stroke-linejoin:round}',
    '.nf-m-block{fill:#e3d3ad;stroke:#4a3a28;stroke-width:.9}',
    '.nf-m-wave{fill:none;stroke:#6f8d98;stroke-width:1;stroke-linecap:round;opacity:.7}',
    '.nf-m-region{cursor:pointer;transition:fill-opacity .12s}',
    '.nf-m-region:hover{fill-opacity:.5}',
    '.nf-m-region.is-selected{fill-opacity:.58;stroke:#2c2012;stroke-width:2.4}',
    '.nf-m-site{cursor:pointer}',
    '.nf-m-site:hover circle,.nf-m-site:hover rect,.nf-m-site:hover path{stroke-width:2.4}',
    '.nf-m-name{font-size:17px;fill:#33261a;letter-spacing:2px;paint-order:stroke;stroke:#f1e6c8;stroke-width:3.5px;stroke-linejoin:round}',
    '.nf-m-sitename{font-size:12.5px;fill:#33261a;paint-order:stroke;stroke:#f1e6c8;stroke-width:3px;stroke-linejoin:round}',
    '.nf-m-travel{font-size:12px;fill:#4a3418;paint-order:stroke;stroke:#f1e6c8;stroke-width:3.4px;font-style:italic}',
    '.nf-m-faction{font-weight:700;letter-spacing:.42em;opacity:.5;paint-order:stroke;stroke:#f1e6c8;stroke-width:2px}',
    '.nf-m-compass{stroke:#4a3a28;stroke-width:1.1;fill:#efe3c4}.nf-m-compass .fill{fill:#4a3a28}.nf-m-compass text{font-size:15px;fill:#4a3a28;stroke:none}',
    '.nf-m-person rect{fill:#fffaf0;stroke:#33261a;stroke-width:1}.nf-m-person text{font-size:11.5px;fill:#33261a}',
    '</style>',
    '</defs>',
    // 海与纸
    `<rect width="${width}" height="${height}" fill="#cbd9d6"/>`,
    `<rect width="${width}" height="${height}" filter="url(#nf-stain)"/>`,
  )

  if (map.empty || map.regions.length === 0) {
    parts.push(
      `<rect width="${width}" height="${height}" filter="url(#nf-paper)"/>`,
      `<text x="${width / 2}" y="${height / 2}" text-anchor="middle" font-size="22" fill="#4a3a28">还没有板块：先在「世界」里添加类型为「板块」的地点。</text>`,
      '</svg>',
    )
    return parts.join('')
  }

  parts.push('<g filter="url(#nf-ink)">')
  // 海岸的水纹：三圈由宽到窄的浅色描边垫在陆地下面
  if (map.coast) {
    parts.push(
      `<path d="${map.coast}" fill="none" stroke="#a9c1c4" stroke-width="30" stroke-linejoin="round" opacity=".45"/>`,
      `<path d="${map.coast}" fill="none" stroke="#93b0b5" stroke-width="17" stroke-linejoin="round" opacity=".45"/>`,
      `<path d="${map.coast}" fill="none" stroke="#7e9da3" stroke-width="7" stroke-linejoin="round" opacity=".5"/>`,
      `<path d="${map.coast}" fill="#efe3c4" fill-rule="evenodd" stroke="#4a3a28" stroke-width="1.9" stroke-linejoin="round"/>`,
    )
  }
  // 板块底色
  for (const region of map.regions) {
    const faction = factionById.get(ownerOf(region))
    const selected = route.includes(region.id) ? ' is-selected' : ''
    if (region.water) {
      parts.push(`<path d="${region.path}" fill="#bcd0d2" fill-opacity=".9" fill-rule="evenodd" stroke="#6f8d98" stroke-width="1" class="nf-m-region${selected}" data-region="${esc(region.id)}"><title>${esc(region.name)}</title></path>`)
      continue
    }
    const fill = show.faction && faction ? faction.color : '#efe3c4'
    const opacity = show.faction && faction ? 0.3 : 0.01
    parts.push(
      `<path d="${region.path}" fill="${fill}" fill-opacity="${opacity}" fill-rule="evenodd" class="nf-m-region${selected}" data-region="${esc(region.id)}"><title>${esc(region.name)}${faction ? ` · ${esc(faction.name)}` : ''} · ${esc(region.terrain)}</title></path>`,
    )
  }
  // 地形
  if (show.terrain) {
    parts.push('<g pointer-events="none">')
    for (const symbol of map.symbols) parts.push(symbolSvg(symbol))
    parts.push('</g>')
  }
  // 边界
  const regionById = new Map(map.regions.map(region => [region.id, region]))
  parts.push('<g pointer-events="none" fill="none" stroke-linecap="round" stroke-linejoin="round">')
  for (const border of map.borders) {
    const a = regionById.get(border.a)
    const b = regionById.get(border.b)
    if (!a || !b) continue
    const d = border.lines.map(linePath).join('')
    if (border.water) {
      parts.push(`<path d="${d}" stroke="#4a3a28" stroke-width="1.5"/>`)
    } else if (!border.open) {
      // 没有通路的接壤：画成山脊
      parts.push(`<path d="${d}" stroke="#6a4f33" stroke-width="2.6" opacity=".85"/>`, `<path d="${border.lines.map(ridgeMarks).join('')}" stroke="#4a3a28" stroke-width="1.2" fill="#e9dcba"/>`)
    } else if (ownerOf(a) !== ownerOf(b) || !ownerOf(a)) {
      parts.push(`<path d="${d}" stroke="#3b2c1c" stroke-width="2.3" stroke-dasharray="10 6"/>`)
    } else {
      parts.push(`<path d="${d}" stroke="#6b5a45" stroke-width="1.1" stroke-dasharray="2 6" opacity=".8"/>`)
    }
  }
  parts.push('</g>')
  // 道路
  if (show.roads) {
    parts.push('<g pointer-events="none" fill="none" stroke-linecap="round">')
    for (const road of map.roads) {
      const onRoute = route.length > 1 && route.some((id, index) => index > 0 && ((route[index - 1] === road.a && id === road.b) || (route[index - 1] === road.b && id === road.a)))
      const d = linePath(road.points)
      if (onRoute) parts.push(`<path d="${d}" stroke="#c0392b" stroke-width="5" opacity=".55"/>`)
      parts.push(
        road.kind === 'sea'
          ? `<path d="${d}" stroke="#3f6f8f" stroke-width="1.5" stroke-dasharray="3 7" opacity=".85"/>`
          : `<path d="${d}" stroke="#7a4a22" stroke-width="1.7" stroke-dasharray="7 4" opacity=".9"/>`,
      )
    }
    parts.push('</g>')
  }
  parts.push('</g>')

  // 纸纹盖在墨线上、文字下
  parts.push(`<rect width="${width}" height="${height}" filter="url(#nf-paper)" pointer-events="none"/>`)

  if (show.labels) {
    // 势力名：大字、半透明，铺在版图上
    if (show.faction) {
      const groups = new Map()
      for (const region of map.regions) {
        const id = ownerOf(region)
        if (!id || !factionById.has(id) || region.water) continue
        const group = groups.get(id) ?? { area: 0, x: 0, y: 0, biggest: region }
        group.area += region.area
        group.x += region.label.x * region.area
        group.y += region.label.y * region.area
        if (region.area > group.biggest.area) group.biggest = region
        groups.set(id, group)
      }
      for (const [id, group] of groups) {
        const faction = factionById.get(id)
        // 长名字（「三国边境官署联席」）不许把版图糊住：名字越长字越小
        const base = clamp(Math.round(15 + Math.sqrt(group.area) * 0.75), 20, 46)
        const size = clamp(Math.min(base, Math.round(120 / Math.max(2, String(faction.name).length) + 14)), 13, 46)
        // 多块领土时，名字落在面积加权的重心；重心离最大那块太远（跨海）就回到最大那块。
        let x = group.x / group.area
        let y = group.y / group.area
        if (Math.hypot(x - group.biggest.label.x, y - group.biggest.label.y) > 170) {
          x = group.biggest.label.x
          y = group.biggest.label.y
        }
        // 写在板块名的上方，避开下方的据点与人物标记。
        parts.push(
          `<text x="${round1(x)}" y="${round1(Math.max(size + 14, y - 36))}" text-anchor="middle" font-size="${size}" fill="${faction.color}" class="nf-m-faction" pointer-events="none">${esc(faction.name)}</text>`,
        )
      }
    }
    // 路程
    if (show.roads) {
      for (const road of map.roads) {
        // 旧书里可能存着写在卡片上的长句子：渲染时也压一遍
        const text = [shortenRoute(road.via), shortenRoute(road.travel)].filter(Boolean).join(' · ')
        if (!text) continue
        const [nx, ny] = road.normal ?? [0, -1]
        const x = road.label.x + nx * 13
        const y = road.label.y + ny * 13
        // 底片：路名压在图上时也能读。宽度按中英文字符分别估。
        let width = 8
        for (const char of text) width += /[\u3000-\u9fff\uff00-\uffef]/u.test(char) ? 11 : 6.2
        parts.push(
          `<rect x="${round1(x - width / 2)}" y="${round1(y - 8)}" width="${round1(width)}" height="15" rx="3.5" fill="#efe3c4" fill-opacity=".82" stroke="none" pointer-events="none"/>`,
          `<text x="${round1(x)}" y="${round1(y + 3.6)}" text-anchor="middle" class="nf-m-travel" pointer-events="none">${esc(text)}</text>`,
        )
      }
    }
    // 板块名
    for (const region of map.regions) {
      parts.push(`<text x="${region.label.x}" y="${round1(region.label.y - 12)}" text-anchor="middle" class="nf-m-name" pointer-events="none">${esc(region.name)}</text>`)
    }
  }

  // 据点
  // 同一片区域里十几个据点，名字会互相压：每个名字先试右边、再试左边、上边、下边，
  // 挑第一个不和已放置标签重叠的位置。放不下就退回默认位置（宁可重叠也不丢信息）。
  const labelBoxes = []
  const boxesOverlap = (a, b) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2
  for (const site of map.sites) {
    const capital = Boolean(site.capitalOf)
    const faction = factionById.get(site.capitalOf)
    let icon
    if (capital) {
      icon = `<circle cx="${site.x}" cy="${site.y}" r="7" fill="#fffaf0" stroke="#33261a" stroke-width="1.6"/><path d="M${site.x} ${round1(site.y - 4.6)}l1.4 3h3.2l-2.6 2 1 3.2-3-1.9-3 1.9 1-3.2-2.6-2h3.2z" fill="${faction?.color ?? '#b5533c'}" stroke="#33261a" stroke-width=".6"/>`
    } else if (site.type === 'city') {
      icon = `<circle cx="${site.x}" cy="${site.y}" r="5" fill="#fffaf0" stroke="#33261a" stroke-width="1.5"/><circle cx="${site.x}" cy="${site.y}" r="1.8" fill="#33261a"/>`
    } else {
      icon = `<rect x="${round1(site.x - 3.6)}" y="${round1(site.y - 3.6)}" width="7.2" height="7.2" transform="rotate(45 ${site.x} ${site.y})" fill="#fffaf0" stroke="#33261a" stroke-width="1.4"/>`
    }
    let label = ''
    if (show.labels) {
      const width = site.name.length * 12.5 + 6
      const candidates = [
        { x: site.x + 10, y: site.y + 4.5, anchor: 'start' },
        { x: site.x - 10, y: site.y + 4.5, anchor: 'end' },
        { x: site.x, y: site.y - 12, anchor: 'middle' },
        { x: site.x, y: site.y + 19, anchor: 'middle' },
      ]
      let chosen = candidates[0]
      let chosenBox = null
      for (const candidate of candidates) {
        const left = candidate.anchor === 'start' ? candidate.x : candidate.anchor === 'end' ? candidate.x - width : candidate.x - width / 2
        const box = { x1: left, y1: candidate.y - 9, x2: left + width, y2: candidate.y + 3 }
        if (!labelBoxes.some(placed => boxesOverlap(placed, box))) {
          chosen = candidate
          chosenBox = box
          break
        }
      }
      if (chosenBox) labelBoxes.push(chosenBox)
      label = `<text x="${round1(chosen.x)}" y="${round1(chosen.y)}"${chosen.anchor === 'start' ? '' : ` text-anchor="${chosen.anchor}"`} class="nf-m-sitename">${esc(site.name)}</text>`
    }
    parts.push(`<g class="nf-m-site" data-site="${esc(site.id)}"><title>${esc(site.name)}</title>${icon}${label}</g>`)
  }

  // 人物
  if (show.people && people.length > 0) {
    const stacks = new Map()
    for (const person of people) {
      const site = map.sites.find(item => item.id === person.at)
      const region = site ? null : map.regions.find(item => item.id === person.at)
      if (!site && !region) continue
      const base = site ? { x: site.x, y: site.y } : { x: region.label.x, y: region.label.y + 14 }
      const key = `${base.x}:${base.y}`
      const index = stacks.get(key) ?? 0
      stacks.set(key, index + 1)
      const name = String(person.name ?? '')
      const w = Math.max(26, name.length * 12.5 + 10)
      const x = base.x - w / 2
      const y = base.y + 11 + index * 17
      parts.push(
        `<g class="nf-m-person" data-person="${esc(person.id)}"><title>${esc(name)}</title><rect x="${round1(x)}" y="${round1(y)}" width="${round1(w)}" height="15" rx="7.5"/><text x="${round1(base.x)}" y="${round1(y + 11.4)}" text-anchor="middle">${esc(name)}</text></g>`,
      )
    }
  }

  // 罗盘、题名、图例
  parts.push(compassSvg(width - 70, 76))
  if (title) {
    const w = Math.max(160, title.length * 26 + 56)
    parts.push(
      `<g pointer-events="none"><rect x="26" y="22" width="${w}" height="${subtitle ? 66 : 48}" rx="4" fill="#efe3c4" stroke="#4a3a28" stroke-width="1.6"/><rect x="31" y="27" width="${w - 10}" height="${subtitle ? 56 : 38}" rx="2" fill="none" stroke="#4a3a28" stroke-width=".7"/><text x="${26 + w / 2}" y="54" text-anchor="middle" font-size="23" fill="#33261a" letter-spacing="4">${esc(title)}</text>${subtitle ? `<text x="${26 + w / 2}" y="76" text-anchor="middle" font-size="12.5" fill="#5a4020">${esc(subtitle)}</text>` : ''}</g>`,
    )
  }
  const legend = [...factionById.values()].filter(faction => map.regions.some(region => ownerOf(region) === faction.id))
  if (show.faction && legend.length > 0) {
    const rowH = 20
    const boxH = legend.length * rowH + 16
    const boxW = Math.max(120, Math.max(...legend.map(faction => String(faction.name).length)) * 14 + 52)
    const top = height - boxH - 24
    parts.push(`<g pointer-events="none"><rect x="26" y="${top}" width="${boxW}" height="${boxH}" rx="4" fill="#efe3c4" fill-opacity=".92" stroke="#4a3a28" stroke-width="1.2"/>`)
    legend.forEach((faction, index) => {
      const y = top + 12 + index * rowH
      parts.push(
        `<rect x="38" y="${y}" width="18" height="12" fill="${faction.color}" fill-opacity=".55" stroke="#4a3a28" stroke-width=".8"/><text x="64" y="${y + 10.5}" font-size="13" fill="#33261a">${esc(faction.name)}</text>`,
      )
    })
    parts.push('</g>')
  }
  parts.push(`<rect width="${width}" height="${height}" fill="url(#nf-vignette)" pointer-events="none"/>`, `<rect x="6" y="6" width="${width - 12}" height="${height - 12}" fill="none" stroke="#4a3a28" stroke-width="2" pointer-events="none"/>`, `<rect x="12" y="12" width="${width - 24}" height="${height - 24}" fill="none" stroke="#4a3a28" stroke-width=".7" pointer-events="none"/>`, '</svg>')
  return parts.join('')
}
