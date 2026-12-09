/** Frozen Runtime check for changed JavaScript. Node parses candidate bytes on stdin. */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { extname } from 'node:path'
import { spawnSync } from 'node:child_process'

const baseline = JSON.parse(readFileSync(process.argv[2], 'utf8'))
for (const [name, before] of Object.entries(baseline)) {
  const ext = extname(name).toLowerCase()
  if (!['.js', '.cjs', '.mjs'].includes(ext) || !existsSync(name)) continue
  const bytes = readFileSync(name)
  if (createHash('sha256').update(bytes).digest('hex') === before) continue
  const mode = ext === '.mjs' ? ['--input-type=module'] : ext === '.cjs' ? ['--input-type=commonjs'] : []
  const parsed = spawnSync(process.execPath, ['--check', ...mode, '-'], {
    input: bytes, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000, windowsHide: true,
  })
  if (parsed.error || parsed.status !== 0) throw new Error('JavaScript syntax check failed for ' + name)
}
