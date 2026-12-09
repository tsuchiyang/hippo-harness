import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmdirSync, statfsSync, unlinkSync } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { inside, samePath } from './composition-files.ts'
import { HippoError, type Snapshot, type Task } from './state.ts'

interface Root { id: string; name: string; path: string; purpose: string }
interface CachedFile { name: string; sha256: string; bytes: number }
interface Cache { id: string; folder: string; task: string; files: CachedFile[]; state: string }
interface Cleanup { id: string; removed: number; removedBytes: number; removedAllocatedBytes?: number; missing: number; diskFreeDelta: number | null; reason?: string }
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')

function catalog(home: string, readOnly=false) {
  const db = new DatabaseSync(join(home,'storage.sqlite'),{readOnly})
  try {
    db.exec('PRAGMA busy_timeout=150; PRAGMA synchronous=FULL')
    // DELETE journaling lets a shared inventory reader exclude an unlinking writer across processes.
    if(db.prepare('PRAGMA journal_mode').get()?.journal_mode!=='delete')throw new Error('存储目录的锁定模式不兼容')
    if(!readOnly)db.exec(`CREATE TABLE IF NOT EXISTS rebuildable (
    id TEXT PRIMARY KEY, folder TEXT NOT NULL UNIQUE, task TEXT NOT NULL, files TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'available', receipt TEXT
  )`)
    return db
  }catch(error){db.close();throw storageError(error)}
}

function storageError(error:unknown) {
  const code=(error as {errcode?:number})?.errcode
  if (code && [5,6].includes(code&255)) return new HippoError('STORAGE_BUSY','有其他读取或写入正在使用这些文件，请稍后重试',error)
  if (code && (code&255)===13) return new HippoError('STORAGE_FULL','卷空间不足，清理进度未能完整写入。重新扫描可核对已保留和缺失的文件',error)
  return error
}

/** The producer registers only verified scratch files. Drafts, logs and user projects keep their own owners. */
export function registerVerificationCache(home: string, folder: string, task: string, operation: string, inputs: Record<string,string>) {
  if (!samePath(dirname(folder), home) || !/^merge-check-[\w-]+$/u.test(basename(folder))) throw Error('验证缓存目录不匹配')
  const files = Object.entries(inputs).sort(([a],[b])=>a.localeCompare(b)).map(([name,text]) => {
    const data = Buffer.from(text)
    return {name, sha256:hash(data), bytes:data.length}
  })
  const db = catalog(home)
  try {
    const rel=basename(folder), encoded=JSON.stringify(files)
    const item={id:operation,folder:rel,task,files,state:'available'}
    if(actualTree(home,item).present.length!==files.length)throw Error('缓存尚未写入完整，未发布登记')
    const inserted=db.prepare('INSERT OR IGNORE INTO rebuildable(id,folder,task,files) VALUES(?,?,?,?)')
      .run(operation,rel,task,encoded)
    if(!inserted.changes){
      const old=db.prepare('SELECT folder,task,files,state FROM rebuildable WHERE id=?').get(operation)
      if(old?.folder!==rel||old.task!==task||old.files!==encoded||old.state!=='available')throw Error('缓存已由其他内容或清理记录占用')
    }
  } finally { db.close() }
}

function caches(db: DatabaseSync): Cache[] {
  return db.prepare("SELECT id,folder,task,files,state FROM rebuildable WHERE state!='complete' ORDER BY rowid").all()
    .map(row=>({id:String(row.id),folder:String(row.folder),task:String(row.task),state:String(row.state),files:JSON.parse(String(row.files))}))
}

function protection(task: Task | undefined) {
  if (!task) return '原任务信息缺失，保留文件'
  if (!['completed','failed','canceled'].includes(task.state)) return '原任务仍在运行或等待处理'
  if (task.runtime?.jobs.some(j=>j.status==='running'||j.status==='unknown')
    || task.runtime?.toolOperations?.some(r=>r.phase==='UNKNOWN'||r.phase==='EXECUTING'||r.phase==='ADMITTED')
    || task.runtime?.operations.some(r=>r.status==='issued'||r.status==='unknown')
    || task.runtime?.charges.some(c=>c.state!=='observed')) return '原任务尚有待核对的操作'
  return ''
}

function retained(home:string, c:Cache, tasks:Task[], roots:Root[]) {
  const original=protection(tasks.find(task=>task.id===c.task))
  if(original)return original
  const folder=join(home,c.folder)
  const overlaps=(path:string)=>isAbsolute(path)&&(inside(path,folder)||inside(folder,path))
  if(roots.some(root=>root.id!=='profile'&&overlaps(root.path)))return '此目录仍由已登记的项目使用'
  for(const task of tasks){
    if(task.compose?.project && overlaps(task.compose.project))return '此目录仍是任务项目'
    if(task.messages?.some(m=>m.attachments?.some(a=>a.kind==='folder'&&overlaps(a.path))))return '会话仍引用此目录'
    if(task.dependsOn?.some(id=>id===c.task)&&protection(task))return '依赖此任务的工作仍在进行或等待恢复'
  }
  return ''
}

function actualTree(home: string, item: Cache) {
  if (!/^merge-check-[\w-]+$/u.test(item.folder)) throw Error('缓存登记路径无效')
  const root = join(home,item.folder)
  const dirs: string[] = [], present: {path:string;bytes:number;name:string;allocated:number|undefined}[] = []
  const names = new Map(item.files.map(f=>[f.name,f]))
  const parents=new Set([root])
  for(const file of item.files){
    const path=resolve(root,file.name)
    if(!inside(root,path)||path===root)throw Error('缓存文件登记路径无效')
    for(let parent=dirname(path);!parents.has(parent);parent=dirname(parent))parents.add(parent)
  }
  const device=lstatSync(home,{bigint:true}).dev
  function visit(dir: string) {
    const dirInfo=lstatSync(dir,{bigint:true})
    if (!inside(home,dir) || !samePath(dir,realpathSync.native(dir)) || !dirInfo.isDirectory() || dirInfo.dev!==device) throw Error('重定向或跨卷目录受保护')
    if(!parents.has(dir))throw Error('存在登记后新增目录')
    dirs.push(dir)
    for (const entry of readdirSync(dir,{withFileTypes:true})) {
      const path = join(dir,entry.name)
      if (entry.isSymbolicLink() || !samePath(path,realpathSync.native(path))) throw Error('共享链接受保护')
      if (entry.isDirectory()) { visit(path); continue }
      const name = relative(root,path).split(sep).join('/'), source = names.get(name)
      const info = lstatSync(path)
      if (!entry.isFile() || info.nlink !== 1 || BigInt(info.dev)!==device) throw Error('共享或特殊文件受保护')
      if (!source || info.size !== source.bytes || hash(readFileSync(path)) !== source.sha256) throw Error('存在登记后新增或修改的文件')
      present.push({path,bytes:info.size,name,allocated:Number.isSafeInteger(info.blocks)?info.blocks*512:undefined})
    }
  }
  if (existsSync(root)) visit(root)
  return {dirs,present}
}

function available(path: string) {
  try { const stat=statfsSync(path); return stat.bavail*stat.bsize } catch { return null }
}

/** Size without following links. Projects and dependency trees are inspected only on demand. */
async function measure(root: Root, signal?: AbortSignal) {
  const groups = new Map<string,number>()
  const device=(await lstat(root.path,{bigint:true})).dev, sharedFiles=new Set<bigint>()
  let links=0, unreadable=0, files=0, uniqueAllocatedBytes=0, sharedAllocatedBytes=0, hardlinkAliases=0, unknownAllocationFiles=0, mounts=0
  const pending=[{dir:root.path,kind:''}]
  while (pending.length) {
    signal?.throwIfAborted()
    const {dir,kind}=pending.pop()!
    let entries
    try {
      if (!samePath(await realpath(dir),resolve(dir))) { links++; continue }
      if((await lstat(dir,{bigint:true})).dev!==device){mounts++;continue}
      entries=await readdir(dir,{withFileTypes:true})
    } catch { unreadable++; continue }
    for (const item of entries) {
      const path=join(dir,item.name)
      if (item.isSymbolicLink()) { links++; continue }
      const category = kind || (item.name==='.git'?'版本历史':item.name==='node_modules'||item.name==='.venv'?'依赖':
        ['build','dist','target'].includes(item.name)&&item.isDirectory()?'项目构建输出（仅盘点）':
        item.name==='.codex-memory'?'记忆与证据':item.name==='tasks'||item.name==='workspaces'?'任务与工作区':
        item.name.startsWith('merge-check-')?'验证产物':root.purpose)
      if (item.isDirectory()) pending.push({dir:path,kind:category})
      else if (item.isFile()) {
        try {
          const stat=await lstat(path,{bigint:true})
          if(!stat.isFile()||stat.dev!==device){mounts++;continue}
          groups.set(category,(groups.get(category)??0)+Number(stat.size));files++
          if(typeof stat.blocks!=='bigint'||stat.nlink<1n||stat.nlink>1n&&!stat.ino){unknownAllocationFiles++;continue}
          const allocated=Number(stat.blocks*512n)
          if(stat.nlink===1n)uniqueAllocatedBytes+=allocated
          else if(sharedFiles.has(stat.ino))hardlinkAliases++
          else{sharedFiles.add(stat.ino);sharedAllocatedBytes+=allocated}
        }
        catch { unreadable++ }
      }
    }
  }
  return {root,files,links,mounts,unreadable,uniqueAllocatedBytes,sharedAllocatedBytes,hardlinkAliases,unknownAllocationFiles,
    groups:[...groups].map(([category,bytes])=>({category,bytes})),logicalBytes:[...groups.values()].reduce((a,b)=>a+b,0)}
}

export class StorageGovernor {
  constructor(private readonly home: string, private readonly roots: ()=>Root[], private readonly snapshot: ()=>Snapshot) {}
  async dispatch(body: Record<string,unknown>, signal?: AbortSignal) {
    const roots=this.roots()
    if (body.op==='storage.roots') return roots
    const plan=body.op==='storage.plan', owner=body.taskId
    const planTasks=plan?this.snapshot().tasks:undefined
    if(planTasks&&owner!==undefined&&(typeof owner!=='string'||!planTasks.some(t=>t.id===owner)))throw new HippoError('STORAGE_TASK','找不到当前工作区的来源任务')
    if(plan&&!lstatSync(join(this.home,'storage.sqlite'),{throwIfNoEntry:false}))return {items:[],receipts:[]}
    const db=catalog(this.home,plan)
    try {
      if(body.op==='storage.clean'){
        db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT')
      }else{
        db.exec('BEGIN')
        db.prepare('SELECT 1 FROM rebuildable LIMIT 1').get()
      }
      if (body.op==='storage.scan') {
        const root=roots.find(r=>r.id===body.root)
        if (!root || samePath(root.path,parse(root.path).root)) throw new HippoError('STORAGE_ROOT','请选择已登记的项目或工作台目录')
        return await measure(root,signal)
      }
      const cache=caches(db), tasks=planTasks??this.snapshot().tasks
      if (plan) {
        const scoped=owner?cache.filter(c=>c.task===owner):cache
        const fingerprints=new Map<string,string[]>()
        for(const c of scoped){
          const key=hash(Buffer.from(JSON.stringify(c.files.map(f=>[f.name,f.sha256]).sort((a,b)=>a[0]!.localeCompare(b[0]!)))))
          const matches=fingerprints.get(key)
          if(matches)matches.push(c.id);else fingerprints.set(key,[c.id])
        }
        const duplicates=new Map<string,string[]>()
        for(const matches of fingerprints.values())if(matches.length>1)for(const id of matches)duplicates.set(id,matches.filter(x=>x!==id))
        const receipts=typeof owner==='string'?db.prepare('SELECT receipt FROM rebuildable WHERE receipt IS NOT NULL AND task=? ORDER BY rowid DESC LIMIT 12').all(owner)
          :db.prepare('SELECT receipt FROM rebuildable WHERE receipt IS NOT NULL ORDER BY rowid DESC LIMIT 12').all()
        return {items:scoped.map(c=>{
          let reason=retained(this.home,c,tasks,roots), bytes=0
          if (!reason) { try { bytes=actualTree(this.home,c).present.reduce((s,f)=>s+f.bytes,0) } catch(e){reason=(e as Error).message} }
          return {id:c.id,folder:c.folder,task:c.task,bytes,reason,state:c.state,matches:duplicates.get(c.id)??[]}
        }),receipts:receipts.map(r=>JSON.parse(String(r.receipt)))}
      }
      if (body.op!=='storage.clean'||typeof body.id!=='string') throw new HippoError('STORAGE_OPERATION','请选择已登记的清理项目')
      const previous=db.prepare('SELECT state,receipt FROM rebuildable WHERE id=?').get(body.id)
      if (previous?.state==='complete') return JSON.parse(String(previous.receipt))
      const selected=cache.find(c=>c.id===body.id)
      if (!selected) throw new HippoError('STORAGE_CACHE','找不到对应的托管缓存')
      const reason=retained(this.home,selected,tasks,roots)
      if (reason) throw new HippoError('STORAGE_ACTIVE',reason)
      const {dirs,present}=actualTree(this.home,selected)
      const receipt: Cleanup = previous?.receipt ? JSON.parse(String(previous.receipt)) :
        {id:selected.id,removed:0,removedBytes:0,removedAllocatedBytes:0,missing:0,diskFreeDelta:null}
      const before=available(this.home)
      const originals=new Map(selected.files.map(f=>[f.name,f]))
      const save=(state:string)=>db.prepare('UPDATE rebuildable SET state=?,receipt=? WHERE id=?').run(state,JSON.stringify(receipt),selected.id)
      delete receipt.reason
      receipt.missing=Math.max(0,selected.files.length-receipt.removed-present.length)
      save('cleaning')
      try {
        for (const file of present) {
          signal?.throwIfAborted()
          const info=lstatSync(file.path), original=originals.get(file.name)!
          if (info.nlink!==1 || !info.isFile() || !samePath(realpathSync.native(file.path),file.path) || hash(readFileSync(file.path))!==original.sha256)
            throw new Error('缓存文件发生变化，已保留剩余内容')
          unlinkSync(file.path)
          receipt.removed++; receipt.removedBytes+=file.bytes
          if(receipt.removedAllocatedBytes!==undefined && file.allocated!==undefined)receipt.removedAllocatedBytes+=file.allocated
          else delete receipt.removedAllocatedBytes
          save('cleaning')
        }
        for (const dir of dirs.reverse()) {
          if (!samePath(realpathSync.native(dir),dir)) throw new Error('缓存路径已改变')
          rmdirSync(dir)
        }
      } catch (e) {receipt.reason=(e as Error).message}
      const after=available(this.home)
      if (before!==null && after!==null) receipt.diskFreeDelta=(receipt.diskFreeDelta??0)+after-before
      save(receipt.reason?'interrupted':'complete')
      return receipt
    } catch(error){throw storageError(error)} finally { db.close() }
  }
}
