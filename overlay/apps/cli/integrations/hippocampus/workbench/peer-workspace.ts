import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileInfo, hash, hasSecrets, inside, plainDirectory, projectName, readBounded, textLimit, utf8, writeNew } from './composition-files.ts'
import { localPath } from './continuity.ts'
import { gitApply, replacement } from './composition-apply.ts'
import { HippoError, type Task } from './state.ts'

const directory = (home: string, task: Task) => join(home,'tasks',task.id,'peer-workspace')
export function executionDirectory(home: string, task: Task) {
  if(task.compose?.strategy==='shared')return task.compose.project
  return task.compose?.strategy || task.compose?.peerId ? join(directory(home,task),'draft') : task.compose?.project || join(home,'tasks',task.id,'workspace')
}

/** Navigation accepts portable project-relative names before probing the local filesystem. */
export function projectNavigationPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 512 || /[\u2028\u2029]/u.test(value)) return
  const parts = value.replaceAll('\\','/').split('/')
  if (parts.some(part => !part || part === '..')) return
  const path = parts.filter(part => part !== '.').join('/')
  return projectName(path) && !hasSecrets(path) ? path : undefined
}

/** A peer and its children resolve project files inside the same authorized workspace. */
export function peerFileAllowed(cwd: string, tool: string, args: Record<string,unknown>) {
  if (tool === 'hippo_outline' || tool === 'hippo_project_map') {
    const paths = tool === 'hippo_outline' ? [args.path] : args.seeds
    return Array.isArray(paths) && paths.length > 0 && paths.length <= 5 && paths.every(value => {
      const path = projectNavigationPath(value)
      return path !== undefined && localPath(cwd,path) === path
    })
  }
  if (['read','edit','write'].includes(tool)) {
    const path=localPath(cwd,args.file_path)
    return Boolean(path && projectName(path))
  }
  if (!['grep','glob'].includes(tool)) return true
  if (args.path && args.path!=='.' && args.path!==cwd && !localPath(cwd,args.path)) return false
  return tool!=='glob' || typeof args.pattern!=='string' || !/(?:^[/\\]|^[a-z]:|(?:^|[/\\])\.\.(?:[/\\]|$))/iu.test(args.pattern)
}

async function* files(root: string, skip?: string, dir = root): AsyncGenerator<string> {
  for (const entry of await readdir(dir,{withFileTypes:true})) {
    const full = join(dir,entry.name), name = relative(root,full).split('\\').join('/')
    if (skip && inside(skip,full) || entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      if (projectName(name+'/file.txt') && !existsSync(join(full,'.git'))) yield* files(root,skip,full)
    } else if (entry.isFile() && projectName(name)) yield name
  }
}

/** A peer runs against a snapshot of the user's current files, including uncommitted changes. */
export async function preparePeerWorkspace(home: string, task: Task, signal: AbortSignal) {
  const project = await plainDirectory(task.compose!.project), root = directory(home,task)
  if (inside(home,project)) throw new HippoError('PEER_PROJECT','请选择工作台数据目录以外的项目')
  if (existsSync(root)) return plainDirectory(executionDirectory(home,task))
  await mkdir(dirname(root),{recursive:true})
  const stage = await mkdtemp(join(dirname(root),'peer-stage-')), draft = join(stage,'draft')
  try {
    await mkdir(draft)
    const baseline: Record<string,string> = Object.create(null)
    for await (const name of files(project,home)) {
      signal.throwIfAborted()
      const info = await fileInfo(project,name)
      if (!info || info.size > textLimit) continue
      const data = await readBounded(project,name)
      try { utf8(data) } catch { continue }
      await writeNew(draft,name,data)
      baseline[name]=hash(data)
    }
    await writeFile(join(stage,'baseline.json'),JSON.stringify(baseline),{flag:'wx'})
    signal.throwIfAborted()
    await rename(stage,root)
  } catch (error) {
    if (dirname(stage)===dirname(root) && inside(dirname(root),stage)) await rm(stage,{recursive:true,force:true})
    throw error
  }
  return join(root,'draft')
}

/** Only an explicit workbench merge reaches the shared directory. Retry reconciles matching target contents. */
export async function mergePeerWorkspace(home: string, task: Task, current: () => boolean) {
  const root=await plainDirectory(directory(home,task)), project=await plainDirectory(task.compose!.project)
  const draft=await plainDirectory(join(root,'draft')), manifest=join(root,'baseline.json')
  const base: Record<string,string> = Object.assign(Object.create(null),JSON.parse(await readFile(manifest,'utf8')))
  const names=new Set(Object.keys(base)), patches:string[]=[], changed:string[]=[], expected=new Map<string,string>()
  for await (const name of files(draft)) names.add(name)
  for (const name of names) {
    if (!projectName(name)) throw new Error('草稿清单含有无效路径')
    if (!await fileInfo(draft,name)) throw new HippoError('PEER_DELETE','草稿缺少基线文件，请核对 '+name)
    const answer=await readBounded(draft,name), target=hash(answer)
    if (base[name]===target) continue
    const original=await fileInfo(project,name) ? await readBounded(project,name) : undefined
    const actual=original ? hash(original) : undefined
    if (actual!==target) {
      if (actual!==base[name]) throw new HippoError('PEER_CONFLICT','合入冲突，已保留两份内容：'+name)
      patches.push(replacement(name,original,answer))
    }
    expected.set(name,target); changed.push(name)
  }
  if (!current()) throw new HippoError('PEER_BUSY','任务状态已变更，请重新查看草稿')
  if (patches.length) await gitApply(project,patches.join(''))
  for (const [name,target] of expected) {
    if (hash(await readBounded(project,name))!==target) throw new HippoError('PEER_CONFLICT','合入后文件又发生变化：'+name)
    base[name]=target
  }
  const tmp=manifest+'.'+randomUUID()
  await writeFile(tmp,JSON.stringify(base),{flag:'wx'}); await rename(tmp,manifest)
  return changed
}

