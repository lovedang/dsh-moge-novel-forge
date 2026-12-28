/**
 * 墨阁 · 小说工坊 —— 技能注册。
 *
 * 把 assets/skills/ 下的工艺技能（移植自墨阁随书技能，MIT/Apache，见 assets/SKILLS-ATTRIBUTION.md）
 * 注册进宿主的 skill 目录，让模型在写章/审校时按需加载。
 */
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SKILL_ROOT = join(HERE, '..', 'assets', 'skills')

/** 技能优先级：越靠前越先注册（同名先到先得）。 */
const ORDER = [
  'novel-forge-playbook',
  'batch-write',
  'prose-mechanics',
  'avoid-ai-writing',
  'writing-principles',
  'story-structure',
  'creative-writing-craft',
  'creative-writing-modes',
  'character-keeper',
  'stitch-review',
  'ledger-check',
  'style-archive',
  'brainstorm',
  'llm-writing',
]

export function registerSkills(ctx, { log = () => {} } = {}) {
  let disposed = false
  const disposers = []

  void (async () => {
    try {
      const entries = await readdir(SKILL_ROOT, { withFileTypes: true })
      const dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
      dirs.sort((a, b) => indexOf(a) - indexOf(b) || a.localeCompare(b))
      for (const name of dirs) {
        if (disposed) return
        const dir = join(SKILL_ROOT, name)
        const text = await readFile(join(dir, 'SKILL.md'), 'utf8').catch(() => null)
        if (text === null) continue
        const { frontmatter, body } = splitFrontmatter(text)
        const skillName = String(frontmatter.name ?? name)
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(skillName)) {
          log(`跳过技能 ${name}：名称不是 kebab-case（${skillName}）`)
          continue
        }
        const resources = await listResources(dir)
        const content = resources.length > 0
          ? `${body.trim()}\n\n---\n\n## 本技能的附加资料（需要时用 read 工具读取）\n\n${resources
              .map(path => `- ${path}`)
              .join('\n')}\n`
          : body.trim()
        try {
          disposers.push(
            ctx.skills.register({
              name: skillName,
              description: String(frontmatter.description ?? firstParagraph(body) ?? skillName).slice(0, 400),
              whenToUse: frontmatter.whenToUse ? String(frontmatter.whenToUse).slice(0, 400) : undefined,
              content,
              source: 'novel-forge',
              path: join(dir, 'SKILL.md'),
            }),
          )
        } catch (error) {
          log(`注册技能 ${skillName} 失败：${messageOf(error)}`)
        }
      }
      log(`技能已注册 ${disposers.length} 个`)
    } catch (error) {
      log(`技能目录读取失败：${messageOf(error)}`)
    }
  })()

  return () => {
    disposed = true
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 忽略单个技能卸载失败
      }
    }
  }
}

function indexOf(name) {
  const index = ORDER.indexOf(name)
  return index < 0 ? ORDER.length : index
}

function splitFrontmatter(text) {
  if (!text.startsWith('---')) return { frontmatter: {}, body: text }
  const end = text.indexOf('\n---', 3)
  if (end < 0) return { frontmatter: {}, body: text }
  const raw = text.slice(3, end)
  const body = text.slice(end + 4).replace(/^\r?\n/u, '')
  const frontmatter = {}
  const lines = raw.split(/\r?\n/u)
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/u.exec(lines[i])
    if (!match) continue
    const key = match[1]
    let value = match[2].trim()
    // YAML 块标量：description: | 后面跟缩进的多行
    if (value === '|' || value === '>' || value === '|-' || value === '>-') {
      const block = []
      let j = i + 1
      while (j < lines.length && (lines[j].startsWith('  ') || lines[j].trim().length === 0)) {
        block.push(lines[j].replace(/^ {2}/u, ''))
        j += 1
      }
      i = j - 1
      value = block.join(value.startsWith('>') ? ' ' : '\n').trim()
      if (value.length === 0) continue
    } else {
      value = value.replace(/^["']|["']$/gu, '')
    }
    frontmatter[key] = value
  }
  return { frontmatter, body }
}

function firstParagraph(body) {
  for (const line of String(body ?? '').split(/\r?\n/u)) {
    const value = line.trim()
    if (value.length === 0 || value.startsWith('#')) continue
    return value.slice(0, 200)
  }
  return undefined
}

async function listResources(dir) {
  const out = []
  const walk = async (current, depth) => {
    if (depth > 3) return
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'resources' || entry.name === 'references' || entry.name === 'examples') await walk(path, depth + 1)
        continue
      }
      if (entry.name === 'SKILL.md') continue
      if (/\.(?:md|txt)$/u.test(entry.name)) out.push(path)
    }
  }
  await walk(dir, 0)
  return out.slice(0, 20)
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
