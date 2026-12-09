/** A worker edits only the files assigned to its private directory. Integration compares all originals first. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileInfo, hash, plainDirectory, projectName, readBounded, utf8, writeNew } from './composition-files.ts'
import { gitApply, replacement } from './composition-apply.ts'
import { HippoError } from './state.ts'

export function workerFiles(value: unknown): string[] {
  if (value == null) return []
  if (!Array.isArray(value) || value.length > 64 || value.some(p => typeof p !== 'string' || !projectName(p))) throw new HippoError('WORKER_SCOPE','请填写项目内的普通文件相对路径')
  return [...new Set(value as string[])]
}
export async function prepareDraft(root: string, project: string, names: string[]) {
  const draft = join(root,'draft'), base = join(root,'original')
  await mkdir(base,{recursive:true}); await mkdir(draft,{recursive:true})
  const original: Record<string,string | null> = {}
  for (const name of names) {
    const data = await fileInfo(project,name) ? await readBounded(project,name) : undefined
    original[name] = data ? hash(data) : null
    if (data) { utf8(data); await writeNew(base,name,data); await writeNew(draft,name,data) }
  }
  await writeFile(join(root,'original.json'),JSON.stringify(original),{flag:'wx'})
  return draft
}
/** Read the pinned originals and the returned draft. Only byte changes are proposals. */
export async function draftChanges(root: string, names: string[]) {
  const base = await plainDirectory(join(root,'original')), draft = await plainDirectory(join(root,'draft'))
  const original = JSON.parse(await readFile(join(root,'original.json'),'utf8'))
  const changes: {path:string;before:Buffer|undefined;after:Buffer}[] = []
  for (const name of names) {
    const before = original[name] !== null ? await readBounded(base,name) : undefined
    if ((before ? hash(before) : null) !== original[name]) throw new Error('协作基线已变化')
    const after = await fileInfo(draft,name) ? await readBounded(draft,name) : undefined
    if (!after) { if (before) throw new Error('协作草稿缺少原文件'); continue }
    if (before?.equals(after)) continue
    changes.push({path:name,before,after})
  }
  return changes
}
export async function integrateDraft(root: string, project: string, names: string[], stillCurrent: () => boolean,
  beforeWrite?:(changed:string[],alreadyAtTarget:string[])=>void) {
  const patches: string[] = [], changed: string[] = [], alreadyAtTarget:string[]=[]
  for (const {path,before,after} of await draftChanges(root,names)) {
    const current = await fileInfo(project,path) ? await readBounded(project,path) : undefined
    if (current?.equals(after)) {alreadyAtTarget.push(path);continue}
    if (current ? !before?.equals(current) : before !== undefined) throw new HippoError('WORKER_CONFLICT','项目文件已有其他修改：' + path)
    patches.push(replacement(path,before,after))
    changed.push(path)
  }
  if (!stillCurrent()) throw new HippoError('WORKER_STALE','目标已变更，请重新分派')
  beforeWrite?.(changed,alreadyAtTarget)
  if (patches.length) await gitApply(project,patches.join(''))
  return changed
}
