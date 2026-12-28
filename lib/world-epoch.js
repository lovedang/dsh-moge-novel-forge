/**
 * 世界版本（world epoch）：重做世界设定时递增。
 * 审校报告、角色参演简报、facts/minds 等派生数据都绑定这个世代；
 * 世代不符或旧记录没有世代时，不能继续当作现行正史/现行通过来用。
 *
 * 旧书没有这个文件 → 返回空串，沿用旧行为；一旦重做过世界，epoch 非空，
 * 所有旧派生数据（无 epoch 或旧 epoch）自动失效。
 */
import { join } from 'node:path'
import { readTextOr, writeTextAtomic } from './util.js'

export const WORLD_EPOCH_FILE = join('ledger', 'world-epoch.json')

export async function readWorldEpoch(dir) {
  const raw = await readTextOr(join(dir, WORLD_EPOCH_FILE), null)
  if (!raw) return ''
  try {
    const data = JSON.parse(raw)
    return typeof data?.epoch === 'string' ? data.epoch : ''
  } catch {
    return ''
  }
}

export async function rotateWorldEpoch(dir, reason = 'world-overwrite') {
  const epoch = `we-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  await writeTextAtomic(
    join(dir, WORLD_EPOCH_FILE),
    `${JSON.stringify({ epoch, reason: String(reason ?? ''), at: new Date().toISOString() }, null, 2)}\n`,
  )
  return epoch
}
