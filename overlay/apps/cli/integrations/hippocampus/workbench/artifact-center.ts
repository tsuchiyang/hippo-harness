import {join} from 'node:path'
import {composerAttachments,inputRef,type ComposerInputs,type HandoffInput} from './composer-input.ts'
import {hash,projectName,readBounded} from './composition-files.ts'
import {executionDirectory} from './peer-workspace.ts'
import {previewBytes} from './artifact-preview.ts'
import {HippoError,type Store,type Task} from './state.ts'

interface Scope {taskId?:string;project?:string}
interface Source {kind:'input'|'output'|'markdown';name:string;digest:string;bytes:number|null;taskId:string|null;project:string;time:string;revision?:number;origin?:string;document?:string;blob?:HandoffInput;task?:Task;job?:string}
const checksum=/^[a-f0-9]{64}$/u
const format=(name:string)=>name.split('.').at(-1)?.toLowerCase()??''
function token(workspace:string,sha:string){return '@{hippo:'+Buffer.from(JSON.stringify([workspace,'artifact','sha256:'+sha,sha])).toString('base64url')+'}'}
function sources(store:Store,scope:Scope){
  const snap=store.snapshot(),tasks=new Map<string,Task>(snap.tasks.map(t=>[t.id,t]))
  const sources:Source[]=[]
  function add(row:Source){
    if(!checksum.test(row.digest)||scope.taskId&&scope.taskId!==row.taskId||scope.project&&scope.project!==row.project)return
    if(store.trust.decision({category:'artifact',action:'read',risk:'read',path:row.name}).allowed&&
      (row.kind!=='output'||store.trust.decision({category:'file',action:'read',risk:'read',path:row.name}).allowed))sources.push(row)
  }
  for(const t of tasks.values()){
    const taskId=t.id,project=t.compose?.project??''
    if(scope.taskId&&taskId!==scope.taskId||scope.project&&project!==scope.project)continue
    for(const m of t.messages)for(const blob of m.attachments??[]){
      if(blob.kind==='folder')continue
      const ref=inputRef(blob)
      add({kind:'input',name:blob.name,digest:ref.attachmentId.slice(7),bytes:ref.bytes,time:m.time,taskId,project,blob})
    }
    for(const j of t.runtime?.jobs??[]){
      if(j.status!=='succeeded'||!['edit','write'].includes(j.name)||!j.path||!projectName(j.path))continue
      const digest=j.after?.files[j.path]
      if(digest)add({kind:'output',name:j.path,digest,bytes:null,time:j.end??j.start,taskId,project,task:t,job:j.id})
    }
    for(const [name,digest] of Object.entries(t.runtime?.accepted?.stamp.files??{})){
      if(projectName(name)&&t.runtime?.baseline?.files[name]!==digest)add({kind:'output',name,digest,bytes:null,time:t.updatedAt,taskId,project,task:t})
    }
  }
  const db=store.trust.db
  const rows=db.prepare('SELECT v.origin,v.artifact,v.title,v.revision,v.file,v.created,i.body FROM markdown_versions v LEFT JOIN markdown_inputs i USING(origin,artifact,revision)').all()
  for(const r of rows){
    const origin=String(r.origin),t=tasks.get(origin)
    const common={origin,document:String(r.artifact),revision:Number(r.revision),time:String(r.created),taskId:t?.id??null,project:t?.compose?.project??''}
    const file=JSON.parse(String(r.file))
    for(const blob of composerAttachments([{kind:'file',name:file.name,file}])){
      if(blob.kind==='folder')continue
      const v=inputRef(blob);add({...common,kind:'markdown',name:blob.name,digest:v.attachmentId.slice(7),bytes:v.bytes,blob})
    }
    for(const blob of composerAttachments(r.body?JSON.parse(String(r.body)):[])){
      if(blob.kind==='folder')continue
      const v=inputRef(blob);add({...common,kind:'input',name:blob.name,digest:v.attachmentId.slice(7),bytes:v.bytes,blob})
    }
  }
  return sources.sort((a,b)=>b.time.localeCompare(a.time))
}
function describe(workspace:string,rows:Source[]){
  const top=rows[0]!,relations=rows.map(({kind,name,taskId,project,time,origin,document,revision})=>({kind,name,taskId,project,time,origin,document,revision}))
  return {ref:token(workspace,top.digest),name:top.name,kind:top.kind,format:format(top.name),digest:top.digest,
    version:top.digest,bytes:rows.find(r=>r.bytes!==null)?.bytes??null,project:top.project,created:top.time,
    taskIds:[...new Set(rows.flatMap(r=>r.taskId?[r.taskId]:[]))],relations,availability:rows.some(r=>r.blob)?'stored':'verify-on-read'}
}
export function listArtifacts(store:Store,scope:Scope,query=''){
  const byDigest=new Map<string,Source[]>()
  for(const s of sources(store,scope)){const rows=byDigest.get(s.digest)??[];rows.push(s);byDigest.set(s.digest,rows)}
  const term=query.trim().toLowerCase()
  return {items:[...byDigest.values()].filter(rows=>rows.some(r=>[r.name,r.project,r.taskId,r.digest,r.origin,r.document].some(v=>v?.toLowerCase().includes(term)))).map(rows=>describe(store.trust.workspace,rows))}
}
async function readArtifact(home:string,store:Store,inputs:ComposerInputs|undefined,ref:string,scope:Scope){
  const rows=sources(store,scope).filter(r=>token(store.trust.workspace,r.digest)===ref)
  if(!rows.length)throw new HippoError('ARTIFACT_SCOPE','当前范围没有这项成果或权限已撤销')
  const item=describe(store.trust.workspace,rows)
  for(const r of rows){
    let bytes:Buffer|undefined
    if(r.blob&&inputs){bytes=(await inputs.transfer(r.blob)).bytes}
    else if(r.task){
      if(r.job)try{
        const snapshot=JSON.parse((await readBounded(join(home,'tasks',r.task.id,'file-history'),r.job+'.after.json',4*1024*1024)).toString())
        if(typeof snapshot.text==='string'&&hash(Buffer.from(snapshot.text))===r.digest)bytes=Buffer.from(snapshot.text)
      }catch{/* Older file snapshots may be unavailable. */}
      if(!bytes)try{bytes=await readBounded(executionDirectory(home,r.task),r.name,8*1024*1024)}catch{continue}
    }
    if(!bytes||hash(bytes)!==r.digest)continue
    store.trust.assert({category:'artifact',action:'read',risk:'read',path:r.name})
    if(r.kind==='output')store.trust.assert({category:'file',action:'read',risk:'read',path:r.name})
    return {item:{...item,bytes:bytes.length,availability:'verified'},name:r.name,bytes}
  }
  throw new HippoError('ARTIFACT_VERSION','该版本的文件已不可读取或当前内容已改变')
}
export async function resolveArtifact(home:string,store:Store,inputs:ComposerInputs|undefined,ref:string,scope:Scope={},page=1){
  const {item,name,bytes}=await readArtifact(home,store,inputs,ref,scope)
  const preview=await previewBytes(name,bytes,page)
  store.trust.assert({category:'artifact',action:'read',risk:'read',path:name})
  if(item.relations.some(r=>r.kind==='output'&&r.name===name))store.trust.assert({category:'file',action:'read',risk:'read',path:name})
  return {item,preview}
}
export async function exportArtifact(home:string,store:Store,inputs:ComposerInputs|undefined,ref:string,scope:Scope){
  const {item,name,bytes}=await readArtifact(home,store,inputs,ref,scope)
  return {name,digest:item.digest,base64:bytes.toString('base64')}
}
