/**
 * 地图冒烟：用一份固定的设定生成 map.json + map.svg，写到 .tmp/ 供人眼检查。
 * 运行：node scripts/map-demo.mjs [world|city] [seed]
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildMap, renderMapSvg, shortestRoute, FACTION_COLORS } from '../lib/map.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const kind = process.argv[2] === 'city' ? 'city' : 'world'
const seed = Number(process.argv[3]) || 20261117

const world = {
  factions: [
    { id: 'fac.qi', name: '北齐' },
    { id: 'fac.nan', name: '南楚' },
    { id: 'fac.mo', name: '漠北诸部' },
    { id: 'fac.shang', name: '海商盟' },
  ],
  regions: [
    { id: 'loc.yanzhou', name: '燕州', terrain: '平原', size: 'large', faction: 'fac.qi', direction: '北' },
    { id: 'loc.heixi', name: '黑溪山', terrain: '山地', size: 'medium', faction: 'fac.qi', direction: '西北' },
    { id: 'loc.jiangling', name: '江陵', terrain: '丘陵', size: 'large', faction: 'fac.nan', direction: '南' },
    { id: 'loc.yunmeng', name: '云梦泽', terrain: '沼泽', size: 'medium', faction: 'fac.nan', direction: '西南' },
    { id: 'loc.mobei', name: '漠北', terrain: '荒漠', size: 'large', faction: 'fac.mo', direction: '西' },
    { id: 'loc.linhai', name: '临海', terrain: '森林', size: 'medium', faction: 'fac.shang', direction: '东' },
    { id: 'loc.guzhou', name: '孤洲', terrain: '雪原', size: 'small', faction: '', direction: '东北' },
  ],
  sites: [
    { id: 'loc.yanjing', name: '燕京', type: 'city', parent: 'loc.yanzhou', capitalOf: 'fac.qi' },
    { id: 'loc.tieguan', name: '铁关', type: 'site', parent: 'loc.heixi' },
    { id: 'loc.jiangdu', name: '江都', type: 'city', parent: 'loc.jiangling', capitalOf: 'fac.nan' },
    { id: 'loc.wangting', name: '望亭', type: 'site', parent: 'loc.jiangling' },
    { id: 'loc.zezhong', name: '泽中寨', type: 'site', parent: 'loc.yunmeng' },
    { id: 'loc.jinzhang', name: '金帐', type: 'city', parent: 'loc.mobei', capitalOf: 'fac.mo' },
    { id: 'loc.haishi', name: '海市', type: 'city', parent: 'loc.linhai', capitalOf: 'fac.shang' },
    { id: 'loc.guta', name: '孤塔', type: 'site', parent: 'loc.guzhou' },
  ],
  links: [
    { a: 'loc.yanzhou', b: 'loc.heixi', via: '官道', travel: '骑马三日', days: 3 },
    { a: 'loc.yanzhou', b: 'loc.jiangling', via: '渡口', travel: '乘船五日', days: 5 },
    { a: 'loc.heixi', b: 'loc.mobei', via: '铁关', travel: '步行七日', days: 7 },
    { a: 'loc.jiangling', b: 'loc.yunmeng', via: '水路', travel: '舟行两日', days: 2 },
    { a: 'loc.jiangling', b: 'loc.linhai', via: '驿道', travel: '骑马四日', days: 4 },
    { a: 'loc.yanzhou', b: 'loc.linhai', via: '海路', travel: '乘船六日', days: 6 },
    { a: 'loc.linhai', b: 'loc.guzhou', via: '航线', travel: '乘船半月', days: 15 },
    { a: 'loc.mobei', b: 'loc.yunmeng', via: '商路', travel: '驼队十日', days: 10 },
  ],
  people: [
    { id: 'char.a', name: '沈砚', at: 'loc.yanjing' },
    { id: 'char.b', name: '阿蛮', at: 'loc.jinzhang' },
    { id: 'char.c', name: '顾九', at: 'loc.yanjing' },
  ],
  title: '长夜舆图',
}

const city = {
  factions: [
    { id: 'fac.police', name: '市局' },
    { id: 'fac.gang', name: '码头帮' },
    { id: 'fac.corp', name: '恒远集团' },
  ],
  regions: [
    { id: 'loc.old', name: '老城区', terrain: '城区', size: 'medium', faction: 'fac.police', direction: '中' },
    { id: 'loc.dock', name: '码头区', terrain: '城区', size: 'medium', faction: 'fac.gang', direction: '东' },
    { id: 'loc.new', name: '新城', terrain: '城区', size: 'large', faction: 'fac.corp', direction: '西' },
    { id: 'loc.hill', name: '北山', terrain: '郊野', size: 'medium', faction: '', direction: '北' },
    { id: 'loc.river', name: '临江湾', terrain: '水域', size: 'small', faction: '', direction: '东南' },
  ],
  sites: [
    { id: 'loc.shop', name: '长夜书店', type: 'site', parent: 'loc.old' },
    { id: 'loc.bureau', name: '市局大楼', type: 'site', parent: 'loc.old', capitalOf: 'fac.police' },
    { id: 'loc.pier', name: '七号码头', type: 'site', parent: 'loc.dock', capitalOf: 'fac.gang' },
    { id: 'loc.tower', name: '恒远大厦', type: 'site', parent: 'loc.new', capitalOf: 'fac.corp' },
    { id: 'loc.temple', name: '北山寺', type: 'site', parent: 'loc.hill' },
  ],
  links: [
    { a: 'loc.old', b: 'loc.dock', via: '沿江路', travel: '步行二十分钟', days: 0.02 },
    { a: 'loc.old', b: 'loc.new', via: '地铁二号线', travel: '地铁十五分钟', days: 0.01 },
    { a: 'loc.old', b: 'loc.hill', via: '盘山路', travel: '开车四十分钟', days: 0.03 },
    { a: 'loc.dock', b: 'loc.river', via: '轮渡', travel: '轮渡十分钟', days: 0.01 },
    { a: 'loc.new', b: 'loc.hill', via: '绕城高速', travel: '开车半小时', days: 0.02 },
  ],
  people: [{ id: 'char.a', name: '沈默', at: 'loc.shop' }],
  title: '长夜未至',
}

const input = kind === 'city' ? city : world
const started = Date.now()
const map = buildMap({ regions: input.regions, sites: input.sites, links: input.links, seed })
const built = Date.now() - started
const factions = input.factions.map((faction, index) => ({ ...faction, color: FACTION_COLORS[index] }))
const route = shortestRoute(map, input.regions[0].id, input.regions[input.regions.length - 1].id)
const svg = renderMapSvg(map, { factions, people: input.people, title: input.title, subtitle: kind === 'city' ? '城区图' : '第一章时的版图', route: route?.regions ?? [] })

const out = join(root, '.tmp')
await mkdir(out, { recursive: true })
await writeFile(join(out, `map-${kind}.svg`), svg, 'utf8')
await writeFile(join(out, `map-${kind}.json`), JSON.stringify(map), 'utf8')
await writeFile(
  join(out, `map-${kind}.html`),
  `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#222">${svg}</body>`,
  'utf8',
)
console.log(
  JSON.stringify({
    kind,
    seed,
    ms: built,
    regions: map.regions.map(region => `${region.name}:${region.area}`),
    borders: map.borders.map(border => `${border.a}~${border.b}${border.open ? '' : '(天险)'}`),
    roads: map.roads.map(road => `${road.a}→${road.b}:${road.kind}`),
    symbols: map.symbols.length,
    jsonBytes: JSON.stringify(map).length,
    svgBytes: svg.length,
    route,
  }),
)
