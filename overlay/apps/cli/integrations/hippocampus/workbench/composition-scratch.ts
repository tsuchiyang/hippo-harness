/** Immutable scratch generations retain accepted file bytes and detect simultaneous follow-ups. */
import { mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { hash, identifier, missing, ownedDirectory, plainDirectory, projectName, readBounded, replyName, writeNew } from './composition-files.ts'
import { HippoError, object } from './state.ts'

interface ScratchFile { version: number; sha256: string }
interface Snapshot { task: string; files: Map<string, ScratchFile> }
export interface Scratch { root: string; version: number; files: Map<string, ScratchFile> }

function generation(root: string, version: number) {
  if (!Number.isSafeInteger(version) || version < 1) throw new HippoError('SCRATCH_VERSION', '对话文件的版本无效')
  return join(root, 'v' + version)
}

async function snapshot(root: string, version: number): Promise<Snapshot> {
  if (!version) return { task: '', files: new Map() }
  const saved = object(JSON.parse((await readBounded(generation(root, version), 'manifest.json', 4_000_000)).toString('utf8')))
  const files = new Map<string, ScratchFile>()
  for (const [name, value] of Object.entries(object(saved.files))) {
    const row = object(value)
    if (!projectName(name) || name.toLowerCase() === replyName || typeof row.version !== 'number' || !Number.isSafeInteger(row.version) || row.version < 1 || row.version > version
      || typeof row.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(row.sha256)) throw new HippoError('SCRATCH_VERSION', '对话文件清单无效')
    files.set(name, { version: row.version, sha256: row.sha256 })
  }
  if (typeof saved.task !== 'string') throw new HippoError('SCRATCH_VERSION', '对话文件缺少任务编号')
  return { task: identifier(saved.task), files }
}

export async function openScratch(home: string, thread: string): Promise<Scratch> {
  const projects = await ownedDirectory(home, 'projects')
  const root = await ownedDirectory(projects, identifier(thread))
  let version = 0
  for (const name of await readdir(root)) {
    if (/^v[1-9]\d*$/u.test(name)) version = Math.max(version, Number(name.slice(1)))
    else if (!/^\.publish-[a-z0-9]{6}$/iu.test(name)) throw new HippoError('SCRATCH_OWNER', '临时项目目录中已有其他文件')
  }
  return { root, version, files: (await snapshot(root, version)).files }
}

export async function scratchBytes(scratch: Scratch, name: string): Promise<Buffer | undefined> {
  const ref = scratch.files.get(name)
  if (!ref) return undefined
  const bytes = await readBounded(generation(scratch.root, ref.version), 'files/' + name)
  if (hash(bytes) !== ref.sha256) throw new HippoError('SCRATCH_CONFLICT', '已保存的对话文件发生变化')
  return bytes
}

/** Publish a whole generation by one rename. A stale sibling turn keeps its separate export. */
export async function saveScratch(home: string, thread: string, base: number, task: string, changed: Map<string, Buffer>) {
  const root = await plainDirectory(join(home, 'projects', identifier(thread)))
  const dest = generation(root, base + 1)
  const previousWriter = async () => {
    try { await plainDirectory(dest) } catch (e) { if (missing(e)) return undefined; throw e }
    return (await snapshot(root, base + 1)).task
  }
  const existing = await previousWriter()
  if (existing !== undefined) return existing === task
  const { files } = await snapshot(root, base)
  const temporary = await mkdtemp(join(root, '.publish-'))
  try {
    for (const [name, bytes] of changed) {
      await writeNew(temporary, 'files/' + name, bytes)
      files.set(name, { version: base + 1, sha256: hash(bytes) })
    }
    await writeNew(temporary, 'manifest.json', JSON.stringify({ task, files: Object.fromEntries(files) }))
    try { await rename(temporary, dest) } catch (e) {
      const winner = await previousWriter()
      if (winner === undefined) throw e
      return winner === task
    }
    return true
  } finally {
    // The temporary directory was created exclusively under this thread and contains only our copies.
    try { await plainDirectory(temporary); await rm(temporary, { recursive: true }) } catch (e) { if (!missing(e)) throw e }
  }
}
