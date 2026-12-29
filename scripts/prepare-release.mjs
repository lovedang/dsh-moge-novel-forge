#!/usr/bin/env node
/**
 * 生成可发布到 GitHub / npm / DSH 社区精选列表的干净 staging 目录。
 *
 *   node scripts/prepare-release.mjs
 *   node scripts/prepare-release.mjs --github-owner <owner>
 *
 * 只写 release/dsh-moge-novel-forge/，不发布、不登录、不提交 PR。发布名固定为 dsh-moge-novel-forge
 * （npm 上 dsh-novel-forge 已被另一作者占用）；本地已安装的旧别名不受影响。
 */
import { cp, mkdir, readFile, rm, writeFile, readdir, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const repoName = 'dsh-moge-novel-forge'
const args = process.argv.slice(2)
const argOwner = args.includes('--github-owner') ? args[args.indexOf('--github-owner') + 1] : undefined
const owner = String(argOwner ?? process.env.GITHUB_OWNER ?? '').trim()
if (owner && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u.test(owner)) {
  throw new Error(`GitHub owner 不合法：${owner}`)
}
const out = join(root, 'release', repoName)

const COPY = [
  'index.js',
  'icon.svg',
  'cordis.patch.yml',
  'NOTICE.md',
  'LICENSE',
  'README.md',
  '.gitignore',
  'assets',
  'locale',
  'lib',
  'client',
  'scripts',
  'docs/DETAIL.md',
  'docs/DETAIL.zh.md',
  'docs/GUIDE.md',
  'docs/LONG-RUN.md',
  'docs/TESTING.md',
  'docs/preview.svg',
  'docs/preview.zh.svg',
  'docs/contracts',
  'docs/design',
  'docs/publishing',
]

const copyInto = async rel => {
  const src = join(root, rel)
  const dest = join(out, rel)
  await mkdir(dirname(dest), { recursive: true })
  await cp(src, dest, { recursive: true })
}

await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })
for (const rel of COPY) {
  try {
    await stat(join(root, rel))
  } catch {
    if (rel === '.gitignore') continue
    throw new Error(`准备发布失败：缺少 ${rel}`)
  }
  await copyInto(rel)
}

const replaceInFile = async (rel, replacements) => {
  const file = join(out, rel)
  let text = await readFile(file, 'utf8')
  for (const [from, to] of replacements) text = text.split(from).join(to)
  await writeFile(file, text, 'utf8')
}
await replaceInFile('cordis.patch.yml', [['dsh-novel-forge', repoName]])
await replaceInFile('client/client.js', [["id: 'dsh-novel-forge'", `id: '${repoName}'`]])
await replaceInFile('index.js', [['dsh-novel-forge', repoName]])
await replaceInFile('README.md', [
  ...(owner ? [['__GITHUB_OWNER__', owner]] : []),
])

const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const version = String(pkg.version ?? '').trim()
if (!version) throw new Error('package.json 缺少 version')
pkg.name = repoName
delete pkg.private
pkg.license = 'MIT'
pkg.author = '墨阁 · 小说工坊 contributors'
pkg.description = 'DeepSeek Harness novel-writing workspace: bookshelf, outlines and chapter planning, drafting/review/revision/finalization, setting cards and maps, export, and live model-output preview.'
pkg.keywords = ['dsh-plugin', 'deepseek-harness', 'dsh', 'novel', 'novel-writing', 'writing-workspace', 'chinese-fiction']
pkg.engines = { dsh: '^0.4.0-rc.1' }
pkg.files = [
  'index.js',
  'client',
  'lib',
  'assets',
  'locale',
  'icon.svg',
  'cordis.patch.yml',
  'NOTICE.md',
  'LICENSE',
  'README.md',
  'docs/DETAIL.md',
  'docs/DETAIL.zh.md',
  'docs/GUIDE.md',
  'docs/LONG-RUN.md',
  'docs/TESTING.md',
  'docs/preview.svg',
  'docs/preview.zh.svg',
  'docs/contracts',
  'docs/design',
]
if (owner) {
  pkg.repository = { type: 'git', url: `git+https://github.com/${owner}/${repoName}.git` }
  pkg.homepage = `https://github.com/${owner}/${repoName}#readme`
  pkg.bugs = { url: `https://github.com/${owner}/${repoName}/issues` }
} else {
  delete pkg.repository
  delete pkg.homepage
  delete pkg.bugs
}
await writeFile(join(out, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
await writeFile(
  join(out, '.gitignore'),
  ['node_modules/', '.tmp/', 'novels/', 'release/', '*.tgz', '*.log', ''].join('\n'),
  'utf8',
)

const leftovers = []
const privateMarkers = ['T:' + String.fromCharCode(92) + 'AAA_myproject', 'T:' + String.fromCharCode(47) + 'AAA_myproject', 'C:' + String.fromCharCode(92) + 'Users' + String.fromCharCode(92) + '26034']
const walk = async dir => {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await walk(full)
    else if (/\.(?:md|js|mjs|json|yml|yaml)$/u.test(entry.name)) {
      const text = await readFile(full, 'utf8')
      if (privateMarkers.some(marker => text.includes(marker))) {
        leftovers.push(relative(out, full).split(sep).join('/'))
      }
    }
  }
}
await walk(out)

console.log(`已生成发布暂存目录：${out}`)
console.log(`包名：${repoName} · 版本：${version} · 许可证：MIT`)
console.log(owner ? `GitHub：https://github.com/${owner}/${repoName}` : '未传 --github-owner：README 与 package.json 尚未写入 GitHub 地址（发布前补）')
if (leftovers.length > 0) console.log(`需人工检查的本地路径引用：${leftovers.join(', ')}`)
console.log('下一步：先读 release/PUBLISHING.md；不要直接发布暂存目录里的未替换占位符。')
