import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { identifier, missing, projectName, readBounded, samePath, textLimit, utf8 } from './composition-files.ts'
import { HippoError, type Task } from './state.ts'
import { revision, sha, type Change, type MergePlan } from './write-coordinator.ts'
import { registerVerificationCache } from './storage-governor.ts'
import { canonical, readToolReceipt, type MutationLocation, type RecordedMutation } from './tool-contract.ts'
import { object } from './model-route.ts'
import {handoffReviewVersion,handoffsReady,type MergeHandoffReview} from './handoff.ts'
export type ProjectStrategy='shared'|'draft'|'worktree'
type Files=Record<string,string>
const dir=(home:string,t:Task)=>join(home,'tasks',t.id,'peer-workspace')
export const privateStage=(home:string,t:Task)=>join(dir(home,t),'draft')
const noDigest='unavailable',absent='missing',digestLimit=16*1024*1024
const deviceName=/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu
function portableParts(name:string,allowGit=false) {
  if(!name||isAbsolute(name)||/^[\\/]|^[a-z]:/iu.test(name))throw new Error('UNSAFE_PATH')
  const parts=name.replaceAll('\\','/').split('/')
  if(parts.some(part=>!part||part==='.'||part==='..'||/[\\/:<>"|?*\p{Cc}\p{Cf}]/u.test(part)||
    /[ .]$/u.test(part)||deviceName.test(part)||!allowGit&&part.toLowerCase()==='.git'))throw new Error('UNSAFE_PATH')
  return parts
}
export function canonicalMutationPath(name:string) {
  const normalized=name.replaceAll('\\','/').normalize('NFC')
  return process.platform==='win32'?normalized.toLowerCase():normalized
}
function verifyDirectory(path:string) {
  const stat=lstatSync(path,{bigint:true})
  if(!reliable(stat)||!stat.isDirectory()||stat.isSymbolicLink()||!samePath(realpathSync.native(path),resolve(path)))throw new Error('UNSAFE_DIRECTORY')
  return stat
}
function reliable(stat:BigIntStats) {
  return typeof stat.dev==='bigint'&&typeof stat.ino==='bigint'&&stat.ino>0n&&typeof stat.size==='bigint'&&
    typeof stat.nlink==='bigint'&&typeof stat.ctimeNs==='bigint'&&typeof stat.mtimeNs==='bigint'
}
function sameStat(a:BigIntStats,b:BigIntStats) {
  return a.dev===b.dev&&a.ino===b.ino&&a.nlink===b.nlink&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs
}
function ensureNoNestedGit(path:string) {
  if(lstatSync(join(path,'.git'),{throwIfNoEntry:false}))throw new Error('NESTED_GIT')
}
function verifiedParents(root:string,parts:string[]) {
  if(!isAbsolute(root))throw new Error('UNSAFE_ROOT')
  let parent=resolve(root)
  const dirs=[{path:parent,info:verifyDirectory(parent)}]
  for(const part of parts.slice(0,-1)){
    parent=join(parent,part)
    try{dirs.push({path:parent,info:verifyDirectory(parent)})}
    catch(e){if(missing(e))return {dirs,missingParent:parent};throw e}
    ensureNoNestedGit(parent)
  }
  return {dirs}
}
function checkParents(dirs:readonly {path:string;info:BigIntStats}[]) {
  for(const d of dirs)if(!sameStat(d.info,verifyDirectory(d.path)))throw new Error('DIRECTORY_CHANGED')
}
interface FileSample {sha:string;identity?:string;bytes?:Buffer;size?:number;stat?:BigIntStats}
interface FileReadObserver {beforeOpen?:()=>void;afterOpen?:()=>void}
/** Check every ancestor and the open file identity again after the bounded read, including on Windows. */
function sampleFile(root:string,name:string,limit=digestLimit,keepBytes=false,allowGit=false,observer?:FileReadObserver):FileSample {
  try{
    const parts=portableParts(name,allowGit),{dirs,missingParent}=verifiedParents(root,parts)
    const full=join(root,...parts)
    if(missingParent||!lstatSync(full,{bigint:true,throwIfNoEntry:false})){
      checkParents(dirs)
      return {sha:lstatSync(missingParent??full,{throwIfNoEntry:false})?noDigest:absent}
    }
    const before=lstatSync(full,{bigint:true})
    if(!reliable(before)||!before.isFile()||before.nlink!==1n||before.size>BigInt(limit)||!samePath(realpathSync.native(full),resolve(full)))return {sha:noDigest}
    if(process.platform!=='win32'&&(constants.O_NOFOLLOW===undefined||constants.O_NONBLOCK===undefined))return {sha:noDigest}
    observer?.beforeOpen?.()
    checkParents(dirs)
    const fd=openSync(full,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0))
    try{
      if(!sameStat(before,fstatSync(fd,{bigint:true})))return {sha:noDigest}
      observer?.afterOpen?.()
      const size=Number(before.size),chunk=Buffer.alloc(Math.min(65536,size+1)),hash=createHash('sha256')
      const bytes=keepBytes?Buffer.alloc(size):undefined
      let count=0
      while(count<=size){
        const n=readSync(fd,chunk,0,Math.min(chunk.length,size+1-count),null)
        if(!n)break
        if(count+n>size)return {sha:noDigest}
        hash.update(chunk.subarray(0,n))
        if(bytes)chunk.copy(bytes,count,0,n)
        count+=n
      }
      if(count!==size||!sameStat(before,fstatSync(fd,{bigint:true}))||!sameStat(before,lstatSync(full,{bigint:true}))||
        !samePath(realpathSync.native(full),resolve(full)))return {sha:noDigest}
      checkParents(dirs)
      return {sha:hash.digest('hex'),identity:String(before.dev)+'/'+String(before.ino),size,stat:before,...(bytes?{bytes}:{})}
    }finally{closeSync(fd)}
  }catch{return {sha:noDigest}}
}
/** Return SHA-256, missing, or unavailable for a project-relative ordinary file. */
export function readProjectPathDigest(cwd:string,path:string) {return sampleFile(cwd,path).sha}
export function ordinaryFileTarget(root:string,name:string) {
  try{
    const parts=portableParts(name),{dirs,missingParent}=verifiedParents(root,parts),full=join(root,...parts)
    if(missingParent){checkParents(dirs);return !lstatSync(missingParent,{throwIfNoEntry:false})}
    const info=lstatSync(full,{bigint:true,throwIfNoEntry:false})
    if(info&&(!info.isFile()||info.nlink!==1n||!samePath(realpathSync.native(full),resolve(full))))return false
    checkParents(dirs)
    return true
  }catch{return false}
}

interface WorkspaceEntry {path:string;kind:'file'|'directory';sha:string;identity:string}
interface WorkspaceScan {entries:Map<string,WorkspaceEntry>;complete:boolean;digest:string;rootIdentity:string}
interface WorkspaceLimits {maxEntries?:number;maxBytes?:number;maxFileBytes?:number;allowRead?:(path:string)=>boolean}
/** A traversal that cannot enumerate or hash an entry remains incomplete, including inaccessible or linked files. */
export function scanWorkspaceManifest(root:string,limits:WorkspaceLimits={}):WorkspaceScan {
  const entries=new Map<string,WorkspaceEntry>(),maxEntries=limits.maxEntries??12000,maxBytes=limits.maxBytes??96*1024*1024
  let complete=true,exhausted=false,n=0,bytes=0,rootIdentity=''
  function visit(parent:string,prefix:string) {
    let initial:BigIntStats
    try{
      initial=verifyDirectory(parent)
      if(prefix)ensureNoNestedGit(parent)
      else rootIdentity=String(initial.dev)+'/'+String(initial.ino)
      for(const entry of readdirSync(parent,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
        if(exhausted)break
        if(++n>maxEntries){exhausted=true;complete=false;break}
        const path=prefix+entry.name,key=canonicalMutationPath(path),full=join(parent,entry.name)
        try{
          if(entry.name.includes('\\')){complete=false;continue}
          portableParts(path,true)
          if(entries.has(key)||limits.allowRead&&!limits.allowRead(path)){complete=false;continue}
          if(entry.isDirectory()){
            const info=verifyDirectory(full)
            entries.set(key,{path,kind:'directory',sha:sha('directory'),identity:String(info.dev)+'/'+String(info.ino)})
            visit(full,path+'/')
          }else if(entry.isFile()){
            const sampled=sampleFile(root,path,Math.min(maxBytes-bytes,limits.maxFileBytes??digestLimit),false,true)
            if(!sampled.identity||sampled.size===undefined){complete=false;continue}
            bytes+=sampled.size
            entries.set(key,{path,kind:'file',sha:sampled.sha,identity:sampled.identity})
          }else complete=false
        }catch{complete=false}
      }
      if(!sameStat(initial,verifyDirectory(parent)))complete=false
    }catch{complete=false}
  }
  visit(root,'')
  return {entries,complete,digest:sha(canonical([...entries.entries()])),rootIdentity}
}
/** Preserve observed paths in partial scans. An unobserved side of an incomplete scan is unavailable. */
export function workspaceChanges(before:WorkspaceScan,after:WorkspaceScan) {
  const mutations:RecordedMutation[]=[],beforeDirs=new Set([...before.entries.values()].filter(x=>x.kind==='directory').map(x=>x.identity))
  let complete=before.complete&&after.complete&&before.rootIdentity===after.rootIdentity
  for(const key of new Set([...before.entries.keys(),...after.entries.keys()])){
    const a=before.entries.get(key),b=after.entries.get(key)
    if(a&&b&&a.sha===b.sha&&a.identity===b.identity&&a.path===b.path)continue
    if(a?.kind==='directory'&&b?.kind==='directory'&&a.identity!==b.identity&&!beforeDirs.has(b.identity))complete=false
    mutations.push({location:'cwd',path:(b??a)!.path,canonicalKey:key,beforeSha:a?.sha??(before.complete?absent:noDigest),
      afterSha:b?.sha??(after.complete?absent:noDigest),...(a&&b&&a.identity!==b.identity?{identityChanged:true}:{})})
  }
  return {mutations,complete}
}
export function scan(root:string) {
  const files:Files=Object.create(null);let bytes=0,n=0
  const visit=(parent:string,prefix:string)=>{
    for(const item of readdirSync(parent,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      const name=prefix+item.name,path=join(parent,item.name)
      if(item.isSymbolicLink())continue
      if(item.isDirectory()){if(projectName(name+'/file.txt')&&!existsSync(join(path,'.git')))visit(path,name+'/');continue}
      if(!item.isFile()||!projectName(name))continue
      const info=lstatSync(path)
      if(info.size>textLimit||info.nlink!==1)continue
      const raw=readFileSync(path);try{utf8(raw)}catch{continue}
      bytes+=raw.length
      if(++n>12000||bytes>96*1024*1024)throw new HippoError('STAGE_LIMIT','可验证文本快照超过单任务上限')
      files[name]=raw.toString('utf8')
    }
  }
  visit(root,'');return files
}
function hashes(files:Files){return Object.fromEntries(Object.keys(files).sort().map(k=>[k,sha(files[k]!)]))}
function tree(files:Files){return sha(JSON.stringify(hashes(files)))}
function put(file:string,data:string){mkdirSync(dirname(file),{recursive:true});writeFileSync(file,data,{flag:'wx'})}
function json(file:string){return JSON.parse(readFileSync(file,'utf8'))}
function git(cwd:string,...args:string[]){return execFileSync('git',['-c','core.hooksPath=NUL','-C',cwd,...args],{windowsHide:true,timeout:60000,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()}
export function prepareStage(home:string,t:Task) {
  const root=dir(home,t),cwd=privateStage(home,t),project=t.compose!.project,strategy=t.compose!.strategy!
  const manifest=join(root,'baseline.json')
  if(existsSync(manifest))return strategy==='shared'?project:realpathSync.native(cwd)
  mkdirSync(root,{recursive:true})
  if(existsSync(cwd))throw new HippoError('STAGE_INCOMPLETE','已有未确认的准备目录，请核对原运行记录')
  if(strategy==='worktree'){
    if(resolve(git(project,'rev-parse','--show-toplevel'))!==resolve(project))throw new HippoError('WORKTREE_ROOT','项目必须绑定 Git 工作树根目录')
    const head=git(project,'rev-parse','--verify','HEAD')
    git(project,'worktree','add','--detach',cwd,head)
    put(join(root,'source-revision'),head)
  } else {
    const files=scan(project);mkdirSync(cwd,{recursive:true})
    for(const [name,content] of Object.entries(files))put(join(cwd,name),content)
  }
  const baseline=hashes(scan(cwd))
  put(manifest+'.tmp',JSON.stringify(baseline));renameSync(manifest+'.tmp',manifest)
  return strategy==='shared'?project:cwd
}
const stageSeen=new Map<string,{sha:string;identity?:string}>()
const stageLocks=new Map<string,{active:boolean;tail?:Promise<unknown>}>()
const stageKey=(home:string,t:Task)=>canonicalMutationPath(resolve(dir(home,t),'shared-edits.json'))
const stageFile=(t:Task)=>'tasks/'+identifier(t.id)+'/peer-workspace/shared-edits.json'
const stageDrift=()=>new HippoError('HANDOFF_DRIFT_NO_CAS','共享草案版本无法复核，请保留外部修改并核对原始回执')
function stageState(home:string,t:Task,observer?:FileReadObserver) {
  const raw=sampleFile(home,stageFile(t),digestLimit,true,false,observer),key=stageKey(home,t),seen=stageSeen.get(key)
  const expected=t.runtime?.sharedStageDigest
  if(raw.sha===noDigest||expected!==undefined&&raw.sha!==expected)throw stageDrift()
  if(seen&&(raw.sha!==seen.sha||raw.identity!==seen.identity))throw stageDrift()
  if(!seen&&expected===undefined&&raw.sha!==absent)throw stageDrift()
  const edits:Record<string,Change>=Object.create(null)
  if(raw.sha!==absent){
    let data
    try{data=JSON.parse(utf8(raw.bytes!))}catch{throw stageDrift()}
    if(!object(data))throw stageDrift()
    const keys=new Set<string>()
    for(const [path,record] of Object.entries(data)){
      const item=object(record),canonicalKey=canonicalMutationPath(path)
      if(keys.has(canonicalKey)||!projectName(path)||item?.path!==path||
        !(item.base===null||typeof item.base==='string'&&/^[a-f0-9]{64}$/u.test(item.base))||
        !(item.text===null||typeof item.text==='string'&&Buffer.byteLength(item.text)<=textLimit))throw stageDrift()
      keys.add(canonicalKey)
      edits[path]={path,base:item.base,text:item.text}
    }
  }
  return {raw,edits}
}
export function readMutationPathSample(home:string,t:Task,cwd:string,location:MutationLocation,path:string,observer?:FileReadObserver):Pick<FileSample,'sha'|'identity'> {
  if(location==='cwd'){
    const sample=sampleFile(cwd,path,digestLimit,false,false,observer)
    return sample.identity?{sha:sample.sha,identity:sample.identity}:{sha:sample.sha}
  }
  try{
    // A safe workspace name such as .probe can be absent from the validated stage even when it cannot be staged.
    portableParts(path)
    const {edits}=stageState(home,t,observer)
    const change=Object.values(edits).find(c=>canonicalMutationPath(c.path)===canonicalMutationPath(path))
    return {sha:change?.text!=null?sha(change.text):absent}
  }catch{return {sha:noDigest}}
}
export function readMutationPath(home:string,t:Task,cwd:string,location:MutationLocation,path:string,observer?:FileReadObserver) {
  return readMutationPathSample(home,t,cwd,location,path,observer).sha
}
function withStageWriter<T>(key:string,work:()=>T,queued=false):T {
  const lock=stageLocks.get(key)??{active:false}
  if(lock.active||!queued&&lock.tail)throw new HippoError('STAGE_BASE','已有写入者正在更新该草案，请复核最新版本')
  stageLocks.set(key,lock)
  lock.active=true
  try{return work()}finally{lock.active=false;if(!lock.tail)stageLocks.delete(key)}
}
function queueStageWriter<T>(key:string,work:()=>T):Promise<T> {
  const lock=stageLocks.get(key)??{active:false}
  stageLocks.set(key,lock)
  const next=(lock.tail??Promise.resolve()).catch(()=>undefined).then(()=>withStageWriter(key,work,true))
  lock.tail=next
  return next.finally(()=>{if(lock.tail===next)stageLocks.delete(key)})
}
function exclusiveTemp(directory:string,name:string,bytes:Buffer|string) {
  const path=join(directory,name+'.'+randomUUID()+'.pending')
  const file=openSync(path,'wx',0o600)
  try{try{writeFileSync(file,bytes);fsyncSync(file)}finally{closeSync(file)}}catch(e){unlinkSync(path);throw e}
  return path
}
function sameSample(first:FileSample,second:FileSample) {
  return first.sha===second.sha&&first.identity===second.identity&&(!first.stat||Boolean(second.stat&&sameStat(first.stat,second.stat)))
}
function ownedPath(root:string,parts:string[]) {
  verifyDirectory(root)
  let current=root
  for(const part of parts){
    identifier(part)
    current=join(current,part)
    try{mkdirSync(current,{mode:0o700})}catch(e){if(!e||typeof e!=='object'||!('code' in e)||e.code!=='EEXIST')throw e}
    verifyDirectory(current)
    ensureNoNestedGit(current)
  }
  return current
}
export interface MutationManifestRef {windowId:string;manifestSha256:string;totalCount:number;pageSize:number;totalPages:number}
const manifestPageSize=12
const manifestError=()=>new HippoError('MUTATION_MANIFEST_UNRECOVERABLE','未验证路径清单缺失、不可读或与交接摘要不一致')
function manifestName(taskId:string,windowId:string) {return 'tasks/'+identifier(taskId)+'/windows/'+identifier(windowId)+'.mutations.json'}
function manifestBody(taskId:string,windowId:string,items:readonly unknown[]) {
  return {taskId,windowId,totalCount:items.length,pageSize:manifestPageSize,totalPages:Math.ceil(items.length/manifestPageSize),items}
}
export function matchesMutationManifest(taskId:string,ref:MutationManifestRef,items:readonly unknown[]) {
  const body=manifestBody(taskId,ref.windowId,items)
  return ref.totalCount===body.totalCount&&ref.pageSize===body.pageSize&&ref.totalPages===body.totalPages&&sha(canonical(body))===ref.manifestSha256
}
/** Publish once without replacing a previously sealed window's manifest, including across processes. */
export function writeMutationManifest(home:string,taskId:string,windowId:string,items:readonly unknown[]):MutationManifestRef {
  const name=manifestName(taskId,windowId),dir=ownedPath(home,['tasks',taskId,'windows']),body=manifestBody(taskId,windowId,items)
  const manifestSha256=sha(canonical(body)),ref={windowId,manifestSha256,totalCount:body.totalCount,pageSize:body.pageSize,totalPages:body.totalPages}
  const data=canonical({...body,manifestSha256})
  if(body.totalCount<=body.pageSize||Buffer.byteLength(data)>digestLimit)throw manifestError()
  if(sampleFile(home,name).sha!==absent){readMutationManifestPage(home,taskId,ref,1);return ref}
  const tmp=exclusiveTemp(dir,basename(name),data)
  try{
    if(sampleFile(dir,basename(tmp)).sha!==sha(data))throw manifestError()
    try{linkSync(tmp,join(home,name))}catch(e){if(!e||typeof e!=='object'||!('code' in e)||e.code!=='EEXIST')throw e}
  }finally{unlinkSync(tmp)}
  readMutationManifestPage(home,taskId,ref,1)
  return ref
}
/** Validate the entire signed item list before exposing a single one-based page. */
export function readMutationManifestPage(home:string,taskId:string,ref:MutationManifestRef,page:number) {
  if(!Number.isSafeInteger(page)||page<1||page>ref.totalPages)throw new HippoError('MUTATION_MANIFEST_PAGE','页码不在已封存清单范围内')
  try{
    const sampled=sampleFile(home,manifestName(taskId,ref.windowId),digestLimit,true)
    if(!sampled.bytes)throw manifestError()
    const record=object(JSON.parse(utf8(sampled.bytes))),items=record?.items
    if(!record||!Array.isArray(items)||record.taskId!==taskId||record.windowId!==ref.windowId||record.pageSize!==manifestPageSize||
      ref.pageSize!==record.pageSize||record.totalCount!==items.length||ref.totalCount!==record.totalCount||items.length<=manifestPageSize||
      ref.totalPages!==Math.ceil(items.length/manifestPageSize)||record.totalPages!==ref.totalPages||record.manifestSha256!==ref.manifestSha256)throw manifestError()
    const {manifestSha256,...body}=record
    if(sha(canonical(body))!==manifestSha256)throw manifestError()
    return {...ref,page,items:items.slice((page-1)*ref.pageSize,page*ref.pageSize)}
  }catch{throw manifestError()}
}
function writeSharedChanges(home:string,t:Task,changes:Change[],worker:boolean,expected:FileSample,
  beforeWrite?:((changed:string[],alreadyAtTarget:string[])=>void),committed?:(sha:string)=>void) {
  if(t.compose?.strategy!=='shared')throw new HippoError('STAGE_BASE','当前任务不使用共享草案')
  const lastWriter=stageSeen.get(stageKey(home,t))
  if(lastWriter&&expected.sha!==lastWriter.sha)throw new HippoError('STAGE_BASE','暂存版本已被其他写入者更新')
  const root=dir(home,t),path=join(root,'shared-edits.json'),{raw,edits}=stageState(home,t)
  if(!sameSample(expected,raw))throw new HippoError('STAGE_BASE','暂存版本已被其他写入者更新')
  const changed:string[]=[],alreadyAtTarget:string[]=[]
  const projectVersions=new Map<string,string>()
  for(const change of changes){
    const {path:name,base,text}=change
    if(!projectName(name))throw new HippoError('MERGE_PATH','项目路径无效')
    const version=readProjectPathDigest(t.compose.project,name),current=version===absent?null:version
    if(version===noDigest)throw stageDrift()
    projectVersions.set(name,version)
    const priorName=Object.keys(edits).find(p=>canonicalMutationPath(p)===canonicalMutationPath(name)),prior=priorName?edits[priorName]:undefined
    if(priorName&&priorName!==name)throw stageDrift()
    if(text!==null&&Buffer.byteLength(text)>textLimit)throw new HippoError('STAGE_LIMIT','修改太大')
    if(worker&&text!==null&&current===sha(text)){alreadyAtTarget.push(name);continue}
    if(current!==base)throw new HippoError('STAGE_BASE','当前项目文件与读取时版本不符')
    if(prior&&prior.base!==base)throw new HippoError('STAGE_BASE','该草案已固定其他基线')
    if(worker&&prior){
      if(prior.text===text){alreadyAtTarget.push(name);continue}
      throw new HippoError('WORKER_CONFLICT','项目已有不同的暂存草案：'+name)
    }
    edits[name]=change
    changed.push(name)
  }
  beforeWrite?.(changed,alreadyAtTarget)
  if(changed.length){
    ownedPath(home,['tasks',t.id,'peer-workspace'])
    const written=JSON.stringify(edits),intended=sha(written)
    if(Buffer.byteLength(written)>digestLimit)throw new HippoError('STAGE_LIMIT','共享草案超过核验上限')
    const tmp=exclusiveTemp(root,'shared-edits.json',written)
    try{
      const staged=sampleFile(root,basename(tmp))
      if(staged.sha!==intended||!sameSample(raw,stageState(home,t).raw)||
        [...projectVersions].some(([name,hash])=>readProjectPathDigest(t.compose!.project,name)!==hash))throw stageDrift()
      // Other OS processes do not share this lock. The final validation is best effort across processes.
      renameSync(tmp,path)
      const result=sampleFile(home,stageFile(t))
      if(result.sha!==intended||result.identity!==staged.identity)throw stageDrift()
      const key=stageKey(home,t)
      stageSeen.delete(key)
      stageSeen.set(key,{sha:intended,...(result.identity?{identity:result.identity}:{})})
      if(stageSeen.size>256)stageSeen.delete(stageSeen.keys().next().value!)
      committed?.(intended)
    }finally{try{unlinkSync(tmp)}catch(e){if(!missing(e))throw e}}
  }
  return changed
}
/** Stage a whole returned worker draft atomically and report the entries it actually changed. */
export function stageWorkerChanges(home:string,t:Task,changes:Change[],beforeWrite?:(changed:string[],alreadyAtTarget:string[])=>void,committed?:(sha:string)=>void){
  return withStageWriter(stageKey(home,t),()=>writeSharedChanges(home,t,changes,true,stageState(home,t).raw,beforeWrite,committed))
}
export function stageShared(home:string,t:Task,name:string,base:string|null,content:string|null){
  withStageWriter(stageKey(home,t),()=>{
    const {raw,edits}=stageState(home,t)
    if(edits[name]&&edits[name]!.text!==content)throw new HippoError('STAGE_BASE','请使用当前草稿摘要继续编辑')
    writeSharedChanges(home,t,[{path:name,base,text:content}],false,raw)
  })
  return {path:name,base,proposed:content===null?null:sha(content),state:'awaiting-validation'}
}
export interface SharedStageRequest {
  path:string
  base?:string
  content?:string
  patch?:unknown
  draft_base?:string
}
function stageRefusal(reason:string):never { throw new HippoError('STAGE_PREFLIGHT',reason) }

/** Only the unchanged native read of these bytes can supply an omitted CAS revision. */
function witnessedRead(home:string,t:Task,actor:string,path:string,base:string,text:string,range?:{first:number;last:number}) {
  const lines=text.replace(/^\uFEFF/u,'').replaceAll('\r\n','\n').split('\n')
  if(lines.at(-1)==='')lines.pop()
  const operations=t.runtime!.toolOperations??[]
  for(let index=operations.length-1;index>=0;index--){
    const o=operations[index]!
    if(o.task!==t.id || o.owner!==t.agentId || o.actor!==actor || o.goal!==t.runtime!.goal || o.target!==path ||
      o.name!=='read' || o.source!=='@deepseek-ai/dsh-tool-fs' || o.capability!=='file.read' || o.phase!=='CONFIRMED' ||
      !o.plainReceipt || !o.readRevisionVerified || o.fileDigest!==base)continue
    const receipt=readToolReceipt(home,o),view=object(receipt.value),first=Number(view?.offset)
    if(receipt.isError||!view||!Number.isSafeInteger(view.offset)||first<1||view.totalLines!==lines.length||
      !Array.isArray(view.lines)||first-1+view.lines.length>lines.length||(!view.lines.length&&lines.length))continue
    if(range&&(range.first<first||range.last>=first+view.lines.length))continue
    if(view.lines.every((value,i)=>{const line=object(value);return line?.number===first+i&&line.text===lines[first-1+i]}))
      return {id:o.id,first,last:first+view.lines.length-1}
  }
  return stageRefusal('请在当前任务读取该版本及要修改的行，或显式提供检查所得的基准摘要')
}
function localReplacement(text:string,input:unknown){
  const patch=object(input)
  if(!patch||Object.keys(patch).some(k=>k!=='before'&&k!=='after')||typeof patch.before!=='string'||!patch.before||
    typeof patch.after!=='string'||Buffer.byteLength(patch.before)+Buffer.byteLength(patch.after)>textLimit||patch.after.includes('\0'))
    return stageRefusal('请提供 before 原文和 after 替换文本')
  const needle=patch.before,crlf=needle.includes('\n')&&!needle.includes('\r')?needle.replaceAll('\n','\r\n'):needle
  const matches=[...new Set([needle,crlf])].flatMap(before=>{
    const at=text.indexOf(before)
    if(at<0)return []
    if(text.indexOf(before,at+1)!==-1)return stageRefusal('局部修改必须精确匹配一处，请提供更多相邻原文')
    return [{at,before}]
  })
  if(matches.length!==1)return stageRefusal('局部修改必须精确匹配一处，请提供更多相邻原文')
  const {at,before}=matches[0]!,first=text.slice(0,at).split('\n').length
  const keepCRLF=before.includes('\r\n')||(!before.includes('\n')&&text.includes('\r\n')&&!/(?<!\r)\n/u.test(text))
  const after=keepCRLF&&!patch.after.includes('\r')?patch.after.replaceAll('\n','\r\n'):patch.after
  return {text:text.slice(0,at)+after+text.slice(at+before.length),first,last:first+before.replace(/\n$/u,'').split('\n').length-1}
}
/** Stage a whole edit or one exact local replacement and leave publication to the existing merge review. */
export async function stageSharedRequest(home:string,t:Task,actor:string,input:SharedStageRequest,guard?:()=>void,committed?:(sha:string)=>void) {
  const {path,content}=input
  let proposed:string,base:string|null,receipt:string|undefined,expected:FileSample
  try {
    guard?.()
    if(t.compose?.strategy!=='shared'||actor!=='main'||typeof path!=='string'||!projectName(path))return stageRefusal('只能从共享任务的主窗口操作项目内普通文本文件')
    const project=t.compose.project,write=content!==undefined || input.patch!==undefined
    const hash=readProjectPathDigest(project,path)
    if(hash===noDigest)throw stageDrift()
    const observed=hash===absent?null:hash
    const state=stageState(home,t)
    expected=state.raw
    const previous=()=>state.edits[path]
    if(!write){
      const staged=previous()
      return {path,base:observed??'absent',...(staged?{proposed:staged.text===null?null:sha(staged.text)}:{})}
    }
    const preset=t.runtime?.permissionPreset??t.compose.permissionPreset??t.compose.defaultPermissionPreset
    const protectedNames=Object.keys(t.runtime?.loop?.contract.preserved??{})
    if(t.compose.handoffReadOnly || t.runtime?.plan || /read[-_ ]?only|plan/iu.test(preset??'') ||
      protectedNames.some(p=>process.platform==='win32'?p.toLowerCase()===path.toLowerCase():p===path))return stageRefusal('当前任务未获准修改此文件')
    if(content!==undefined && (typeof content!=='string'||input.patch!==undefined||Buffer.byteLength(content)>textLimit||content.includes('\0')))
      return stageRefusal('请选择完整文本或单处局部修改，并遵守文本大小限制')
    if(input.base===undefined && observed===null)return stageRefusal('新文件必须显式使用 absent 基准')
    base=input.base===undefined?observed:input.base==='absent'?null:input.base
    if(base!==observed)return stageRefusal('当前项目文件与指定的基准版本不符')
    let original='',witness:ReturnType<typeof witnessedRead>|undefined
    if(base!==null && (input.base===undefined||input.patch!==undefined)){
      const bytes=await readBounded(project,path)
      if(sha(bytes)!==base)return stageRefusal('读取期间项目文件已改变')
      original=utf8(bytes)
      if(input.base===undefined)witness=witnessedRead(home,t,actor,path,base,original)
    }
    guard?.()
    const staged=previous(),draft=staged?.text
    if(staged && staged.base!==base)return stageRefusal('已有草稿固定了其他项目基准，请先审阅该草稿')
    if(input.draft_base!==undefined && (typeof draft!=='string'||sha(draft)!==input.draft_base))return stageRefusal('草稿已改变，请检查最新草稿摘要')
    if(content!==undefined){
      if(staged&&input.draft_base===undefined&&draft!==content)return stageRefusal('已有不同草稿，请提供其 proposed 摘要')
      proposed=content
    }
    else{
      if(base===null)return stageRefusal('局部修改需要已有文件')
      const source=input.draft_base!==undefined?draft!:original
      if(source===null)return stageRefusal('已删除的草稿无法局部修改')
      const change=localReplacement(source,input.patch)
      if(witness&&input.draft_base===undefined&&(change.first<witness.first||change.last>witness.last))
        witness=witnessedRead(home,t,actor,path,base,original,change)
      proposed=change.text
      if(staged && input.draft_base===undefined && draft!==original && draft!==proposed)return stageRefusal('已有不同草稿，请用其 proposed 摘要作为 draft_base 继续修改')
    }
    receipt=witness?.id
    if(Buffer.byteLength(proposed)>textLimit)return stageRefusal('修改后文本超过大小上限')
  } catch(error) {
    if(error instanceof HippoError && ['STAGE_PREFLIGHT','HANDOFF_DRIFT_NO_CAS'].includes(error.code))throw error
    return stageRefusal(error instanceof Error?error.message:'无法复核准备暂存的文件')
  }
  try {
    return await queueStageWriter(stageKey(home,t),()=>{
      guard?.()
      writeSharedChanges(home,t,[{path,base,text:proposed}],false,expected,undefined,committed)
      return {path,base,proposed:sha(proposed),state:'awaiting-validation',...(receipt?{readReceipt:receipt}:{})}
    })
  } catch(error) {
    if(error instanceof HippoError && ['STAGE_BASE','MERGE_PATH','STAGE_LIMIT'].includes(error.code))return stageRefusal(error.message)
    throw error
  }
}
export function proposedChanges(home:string,t:Task):Change[] {
  const root=dir(home,t)
  if(t.compose?.strategy==='shared'){
    return Object.values(stageState(home,t).edits)
  }
  const before=json(join(root,'baseline.json')) as Record<string,string>, after=scan(privateStage(home,t))
  return [...new Set([...Object.keys(before),...Object.keys(after)])].sort().filter(k=>before[k]!== (after[k]===undefined?undefined:sha(after[k]!))).map(path=>({path,base:before[path]??null,text:after[path]??null}))
}
function candidate(project:string,changes:Change[]){
  const files=scan(project)
  for(const c of changes){if(c.text===null)delete files[c.path];else files[c.path]=c.text}
  return files
}
export const candidateTree=(plan:MergePlan)=>tree(candidate(plan.project,plan.changes))
export function prepareMerge(home:string,node:string,t:Task,workspace:string,review='',handoffs:MergeHandoffReview=[]){
  const changes=proposedChanges(home,t)
  if(!changes.length)throw new HippoError('MERGE_EMPTY','没有待合入的文件')
  const project=t.compose!.project,files=candidate(project,changes),finger=tree(files)
  const baseFile=join(dir(home,t),'source-revision')
  const sourceRevision=existsSync(baseFile)?readFileSync(baseFile,'utf8'):sha(readFileSync(join(dir(home,t),'baseline.json')))
  const filesChanged=changes.map(c=>({path:c.path,base:c.base,target:c.text===null?null:sha(c.text),current:revision(project,c.path)}))
  const handoffReview=handoffReviewVersion(handoffs)
  const operation=sha(JSON.stringify([workspace,t.id,t.runtime?.goal,sourceRevision,finger,filesChanged,review,...(handoffReview?[handoffReview]:[])]))
  const pending=join(home,'tasks',t.id,'merge-plans',operation),receipt=join(pending,'plan.json')
  if(existsSync(receipt))return json(receipt) as MergePlan
  const tests=Object.keys(files).filter(k=>/(?:^|\/)(?:test\/.*|[^/]+\.(?:test|spec))\.(?:cjs|mjs|js)$/u.test(k))
  let stage: string | undefined
  let passed=false,output='没有适用的独立项目测试',test='未配置'
  const protectedTests=tests.length>0&&tests.every(name=>revision(project,name)===sha(files[name]!))&&!changes.some(c=>/(?:^|\/)(?:test\/.*|[^/]+\.(?:test|spec))\.(?:cjs|mjs|js)$/u.test(c.path))
  if(!protectedTests&&tests.length)output='独立验证入口受到修改，需要单独审阅测试基线'
  if(protectedTests){
    // Windows process creation needs a short working directory.
    stage=mkdtempSync(join(home,'merge-check-'))
    for(const [k,v] of Object.entries(files))put(join(stage,k),v)
    test='node --test '+tests.join(' ')
    const result=spawnSync(node,['--permission','--allow-fs-read='+stage,'--test','--test-isolation=none',...tests],{cwd:stage,
      env:{SystemRoot:process.env.SystemRoot,PATH:dirname(node),TEMP:stage,TMP:stage},timeout:30000,maxBuffer:1024*1024,windowsHide:true,encoding:'utf8'})
    output=String(result.stdout??'')+String(result.stderr??'')+(result.error?String(result.error):'')
    passed=result.status===0&&tree(scan(stage))===finger
  }
  const plan:MergePlan={project,workspace,task:t.id,goal:t.runtime?.goal??0,operation,sourceRevision,changes,proof:{tree:finger,test,passed,outputHash:sha(output),...(handoffReview?{handoffReview}:{})}}
  put(join(pending,stage?'verification-'+basename(stage)+'.log':'verification.log'),output)
  const tmp=receipt+'.'+randomUUID();put(tmp,JSON.stringify(plan));renameSync(tmp,receipt)
  if(stage)registerVerificationCache(home,stage,t.id,operation,files)
  return plan
}
export function loadMerge(home:string,t:Task,id:string,handoffs:MergeHandoffReview=[]){
  if(!/^[0-9a-f]{64}$/u.test(id))throw new HippoError('MERGE_ID','无效操作号')
  const plan=json(join(home,'tasks',t.id,'merge-plans',id,'plan.json')) as MergePlan
  if(plan.goal!==(t.runtime?.goal??0)||plan.task!==t.id||plan.project!==t.compose?.project||plan.operation!==id||JSON.stringify(plan.changes)!==JSON.stringify(proposedChanges(home,t)))throw new HippoError('MERGE_SOURCE_CHANGED','已验证的草稿已经改变')
  if(plan.proof.handoffReview!==handoffReviewVersion(handoffs))throw new HippoError('MERGE_HANDOFF_CHANGED','交接承诺或依据已变化，请重新审阅当前草稿')
  if(!handoffsReady(handoffs))throw new HippoError('MERGE_HANDOFF_UNRESOLVED','请先核对尚未接受或已失效的交接')
  return plan
}
