import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { atomic } from './coordination-db.ts'
import {composerAttachments,inputRef,type ComposerInputs,type HandoffInput} from './composer-input.ts'
import { HippoError, string, taskId, verbatimString, type Store,type Task } from './state.ts'

export const markdownLimit = 512 * 1024
export const digestOf = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
export type ChatOperation = 'frame'|'check'|'compare'|'decisions'|'handoff'|'review'
export function chatOperation(value:unknown): ChatOperation|undefined {
  if(value==null)return
  if(!['frame','check','compare','decisions','handoff','review'].includes(String(value)))throw new HippoError('CHAT_OPERATION','未知的讨论操作')
  return value as ChatOperation
}
type Input = Record<string,unknown>
export interface MarkdownVersion {
  originId:string; artifactId:string; revision:number; digest:string; bytes:number; title:string; file:FileAttachmentRef;
  sourceName:string|null; sourceMessageId:string|null; created:string; inputs:HandoffInput[]
}
interface Decision {
  id:string; text:string; status:string; source:string; supersedes:string|null; time:string
}
export function clientId(value:unknown,label:string) {
  const id=string(value,label,120)
  if(!/^[A-Za-z0-9_.:-]+$/u.test(id))throw new HippoError('HANDOFF_ID',label+'无效')
  return id
}
export function revisionNumber(value:unknown){
  if(!Number.isSafeInteger(value)||Number(value)<1)throw new HippoError('MARKDOWN_REVISION','请选择已保存的版本')
  return Number(value)
}

/** Metadata resides with the owning workspace. File bytes use its existing DSH attachment store. */
export class MarkdownConversations {
  constructor(private readonly db:DatabaseSync,private readonly store:Store) {
    db.exec([
      'CREATE TABLE IF NOT EXISTS chat_origins(id TEXT PRIMARY KEY,title TEXT NOT NULL,created TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS markdown_versions(origin TEXT NOT NULL,artifact TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,file TEXT NOT NULL,title TEXT NOT NULL,source_name TEXT,source_message TEXT,created TEXT NOT NULL,PRIMARY KEY(origin,artifact,revision))',
      'CREATE TABLE IF NOT EXISTS markdown_inputs(origin TEXT NOT NULL,artifact TEXT NOT NULL,revision INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(origin,artifact,revision))',
      'CREATE TABLE IF NOT EXISTS markdown_saves(origin TEXT NOT NULL,request TEXT NOT NULL,binding TEXT NOT NULL,artifact TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(origin,request))',
      'CREATE TABLE IF NOT EXISTS chat_decisions(origin TEXT NOT NULL,id TEXT NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL,source TEXT NOT NULL,supersedes TEXT,time TEXT NOT NULL,PRIMARY KEY(origin,id))',
      'CREATE TABLE IF NOT EXISTS markdown_ready_policy(origin TEXT PRIMARY KEY,grant_id TEXT NOT NULL,body TEXT NOT NULL)',
    ].join(';'))
  }

  origin(value:unknown) {
    const id=clientId(value,'来源对话')
    if(id.startsWith('external-')){
      if(!this.db.prepare('SELECT 1 FROM chat_origins WHERE id=?').get(id))throw new HippoError('CHAT_ORIGIN','此工作区没有这份导入记录')
      return {id,task:undefined}
    }
    const task=this.store.task(taskId(id))
    if(task.compose?.surface!=='chat')throw new HippoError('CHAT_ORIGIN','请选择当前工作区的讨论')
    return {id,task}
  }

  origins(){
    const native=this.store.snapshot().tasks.filter(t=>t.compose?.surface==='chat').map(t=>({originId:t.id,title:t.title,kind:'chat',created:t.createdAt}))
    const external=this.db.prepare('SELECT id AS originId,title,created FROM chat_origins ORDER BY rowid DESC').all()
    return [...native,...external.map(o=>({originId:String(o.originId),title:String(o.title),created:String(o.created),kind:'external'}))].sort((a,b)=>b.created.localeCompare(a.created))
  }

  private metadata(origin:string,artifact:string,revision:number): MarkdownVersion {
    const row=this.db.prepare('SELECT * FROM markdown_versions WHERE origin=? AND artifact=? AND revision=?').get(origin,artifact,revision)
    if(!row)throw new HippoError('MARKDOWN_MISSING','当前对话没有这个 Markdown 版本')
    const file=JSON.parse(String(row.file)) as FileAttachmentRef
    const storedInputs=this.db.prepare('SELECT body FROM markdown_inputs WHERE origin=? AND artifact=? AND revision=?').get(origin,artifact,revision)
    const inputs=composerAttachments(storedInputs?JSON.parse(String(storedInputs.body)):[])
    if(inputs.length>5||!inputs.every((item):item is HandoffInput=>item.kind!=='folder'))throw new HippoError('ATTACHMENT_INVALID','固定修订的输入清单损坏')
    return {originId:origin,artifactId:artifact,revision,digest:String(row.digest),bytes:file.bytes,file,title:String(row.title),
      sourceName:row.source_name===null?null:String(row.source_name),sourceMessageId:row.source_message===null?null:String(row.source_message),created:String(row.created),
      inputs}
  }

  revisions(origin:string){
    const rows=this.db.prepare('SELECT artifact,revision FROM markdown_versions WHERE origin=? ORDER BY rowid').all(origin)
    const groups=new Map<string,MarkdownVersion[]>()
    for(const row of rows){
      const id=String(row.artifact),versions=groups.get(id)??[]
      versions.push(this.metadata(origin,id,Number(row.revision)));groups.set(id,versions)
    }
    return [...groups.values()].map(versions=>({...versions.at(-1)!,versions:versions.map(({revision,digest,bytes})=>({revision,digest,bytes}))}))
  }
  policy(origin:string){
    const row=this.db.prepare('SELECT grant_id,body FROM markdown_ready_policy WHERE origin=?').get(origin)
    return row?{...JSON.parse(String(row.body)),enabled:true,grantId:String(row.grant_id)}:{enabled:false}
  }
  private updatePolicy(id:string,write:()=>void){
    return atomic(this.db,()=>{
      const old=this.policy(id)
      write()
      const next=this.policy(id)
      // Fence waiting receivers before acknowledging the local policy change.
      if(old.grantId && old.grantId!==next.grantId)this.store.delegations?.handoffs.retireGrant(id,old.grantId)
      return next
    })
  }
  setPolicy(body:Input,space:string,defaultEffort:string|null=null){
    const {id,task}=this.origin(body.originId)
    if(typeof body.enabled!=='boolean')throw new HippoError('HANDOFF_POLICY','请明确启用或撤销就绪交接')
    if(!body.enabled)return this.updatePolicy(id,()=>this.db.prepare('DELETE FROM markdown_ready_policy WHERE origin=?').run(id))
    const modelId=string(body.modelId??task?.compose?.modelId,'模型',300)
    const target=clientId(body.target??space,'目标工作区')
    const project=body.project==null?(target===space?task?.compose?.project??'':''):String(body.project)
    if(project.length>4096)throw new HippoError('PROJECT_PATH','项目路径过长')
    const inherited=task?.compose?.modelId===modelId?task.compose.reasoningEffort:undefined
    const effort=body.reasoningEffort===undefined?(inherited===undefined?defaultEffort:inherited):
      body.reasoningEffort===null?null:string(body.reasoningEffort,'推理等级',64)
    const spec={target,modelId,project,reasoningEffort:effort}
    const serialized=JSON.stringify(spec)
    return this.updatePolicy(id,()=>this.db.prepare('INSERT INTO markdown_ready_policy VALUES(?,?,?) ON CONFLICT(origin) DO UPDATE SET grant_id=excluded.grant_id,body=excluded.body WHERE markdown_ready_policy.body<>excluded.body').run(id,randomUUID(),serialized))
  }

  async read(body:Input,inputs:ComposerInputs){
    const {id}=this.origin(body.originId)
    const version=this.metadata(id,clientId(body.artifactId,'文档'),revisionNumber(body.revision))
    const check=()=>this.store.trust.assert({category:'artifact',action:'read',risk:'read',path:version.file.name})
    check()
    const text=await inputs.markdown(version.file,markdownLimit)
    check()
    return {...version,text}
  }

  private chatInputs(task:Task|undefined, before:number|undefined){
    const sources:HandoffInput[]=[],seen=new Set<string>()
    while(task?.compose?.surface==='chat'&&!seen.has(task.id)){
      seen.add(task.id)
      const messages=before===undefined?task.messages:task.messages.slice(0,before)
      for(const m of messages)if(m.from==='user')for(const item of m.attachments??[])if(item.kind!=='folder')sources.push(item)
      const parent:Task['id']|null|undefined=task.compose.parentId
      if(!parent)break
      task=this.store.task(parent);before=undefined
    }
    return sources
  }

  async save(body:Input,inputs:ComposerInputs){
    const requestId=clientId(body.requestId,'保存编号')
    const origin=body.originId==null?{id:'external-'+digestOf(requestId),task:undefined}:this.origin(body.originId)
    const artifact=body.artifactId==null?randomUUID():clientId(body.artifactId,'文档')
    const message=body.sourceMessageId==null?null:String(body.sourceMessageId)
    const savedRow=this.db.prepare('SELECT artifact,revision FROM markdown_saves WHERE origin=? AND request=?').get(origin.id,requestId)
    const priorVersion=savedRow?this.metadata(origin.id,String(savedRow.artifact),Number(savedRow.revision)):undefined
    const baseRow=body.artifactId==null?undefined:this.db.prepare('SELECT revision FROM markdown_versions WHERE origin=? AND artifact=? ORDER BY revision DESC LIMIT 1').get(origin.id,artifact)
    const baseVersion=baseRow?this.metadata(origin.id,artifact,body.baseRevision==null?Number(baseRow.revision):revisionNumber(body.baseRevision)):undefined
    const previousInputs=priorVersion?.inputs??baseVersion?.inputs??[]
    const attached=()=>this.chatInputs(origin.task,message===null?undefined:Number(message))
    const sourceName=body.sourceName==null?null:string(body.sourceName,'文件名',255)
    if(sourceName&&/[/\\\p{C}]/u.test(sourceName))throw new HippoError('MARKDOWN_NAME','请选择单个文件名')
    const provided=[body.text!=null,message!==null,body.file!=null].filter(Boolean).length
    if(provided!==1)throw new HippoError('MARKDOWN_SOURCE','请选择一条回复、一个文件或粘贴的原文')
    let text:string, file:FileAttachmentRef|undefined
    if(message!==null){
      const index=Number(message),entry=origin.task?.messages[index]
      if(!Number.isSafeInteger(index)||String(index)!==message||entry?.from!=='assistant')throw new HippoError('CHAT_MESSAGE','请选择此对话中实际收到的回复')
      text=entry.text
    }else if(body.file!=null){
      const item=composerAttachments([body.file])[0]
      if(item?.kind!=='file')throw new HippoError('MARKDOWN_SOURCE','请选择 Markdown 文件')
      const matches=(ref:FileAttachmentRef)=>ref.attachmentId===item.file.attachmentId&&ref.bytes===item.file.bytes&&ref.name===item.file.name
      if(!(priorVersion&&matches(priorVersion.file))&&![...previousInputs,...attached()].some(c=>c.kind==='file'&&matches(c.file)))inputs.uploaded(body.file)
      file=item.file;text=await inputs.markdown(file,markdownLimit)
    }else text=verbatimString(body.text,'Markdown',markdownLimit)
    const data=Buffer.from(text)
    if(!text.trim()||data.length>markdownLimit||text.includes('\0')||data.toString('utf8')!==text)throw new HippoError('MARKDOWN_SIZE','请选择有效的 UTF-8 Markdown，最多 512 KiB')
    const digest=digestOf(text),title=(text.split(/\r?\n/u).find(l=>l.trim())??'Markdown').replace(/^\uFEFF?\s*#{1,6}\s+/u,'').trim().slice(0,100)
    const mentioned=[...new Set([...text.matchAll(/(?<![\w])attachment:(sha256:[0-9a-f]{64})(?![0-9a-z])/gu)].map(match=>match[1]!))]
    if(mentioned.length>5||body.inputs!==undefined&&(!Array.isArray(body.inputs)||body.inputs.length>5))throw new HippoError('ATTACHMENT_LIMIT','每份交接文档最多绑定五个输入')
    const supplied=(body.inputs as unknown[]|undefined)?.map(item=>inputs.uploaded(item))??[]
    const candidates=mentioned.length?[...supplied,...previousInputs,...attached()]:[]
    const bound=mentioned.map(ref=>{
      const chosen=candidates.find(item=>inputRef(item).attachmentId===ref)
      if(!chosen)throw new HippoError('ATTACHMENT_SCOPE','文档中的附件未在此讨论中附加，请选择并上传原文件')
      return composerAttachments([chosen])[0] as HandoffInput
    })
    const identity:unknown[]=[body.artifactId??null,body.baseRevision??null,digest,sourceName,message,file?.name??null]
    if(bound.length)identity.push(bound)
    const binding=JSON.stringify(identity)
    const saved=()=>{
      const row=this.db.prepare('SELECT binding,artifact,revision FROM markdown_saves WHERE origin=? AND request=?').get(origin.id,requestId)
      if(!row)return
      if(row.binding!==binding)throw new HippoError('REQUEST_ID_REUSED','此保存请求已绑定另一份原文')
      return this.metadata(origin.id,String(row.artifact),Number(row.revision))
    }
    const prior=saved()
    if(prior)return {...prior,text}
    for(const item of bound)await inputs.transfer(item)
    if(bound.length)await inputs.admit(bound)
    if(!file){
      const blob=await inputs.save({name:sourceName??'handoff.md',mediaType:'text/markdown',bytes:data})
      if(blob.kind!=='file'||blob.file.attachmentId!=='sha256:'+digest)throw new HippoError('MARKDOWN_DIGEST','尚未持久保存这份原文')
      file=blob.file
    }
    const version=atomic(this.db,()=>{
      const duplicate=saved()
      if(duplicate)return duplicate
      const latest=this.db.prepare('SELECT revision,digest FROM markdown_versions WHERE origin=? AND artifact=? ORDER BY revision DESC LIMIT 1').get(origin.id,artifact)
      if(body.artifactId!=null&&!latest)throw new HippoError('MARKDOWN_MISSING','此对话内没有该文档')
      if(body.baseRevision!=null&&body.baseRevision!==Number(latest?.revision??0))throw new HippoError('MARKDOWN_CONFLICT','文档已有新版本，请读取后再保存')
      const unchanged=latest?.digest===digest&&JSON.stringify(this.metadata(origin.id,artifact,Number(latest.revision)).inputs)===JSON.stringify(bound)
      const revision=unchanged?Number(latest!.revision):Number(latest?.revision??0)+1
      const time=new Date().toISOString()
      if(body.originId==null)this.db.prepare('INSERT OR IGNORE INTO chat_origins VALUES(?,?,?)').run(origin.id,sourceName??title,time)
      if(!unchanged){
        this.db.prepare('INSERT INTO markdown_versions VALUES(?,?,?,?,?,?,?,?,?)').run(origin.id,artifact,revision,digest,JSON.stringify(file),title,sourceName,message,time)
        if(bound.length)this.db.prepare('INSERT INTO markdown_inputs VALUES(?,?,?,?)').run(origin.id,artifact,revision,JSON.stringify(bound))
      }
      this.db.prepare('INSERT INTO markdown_saves VALUES(?,?,?,?,?)').run(origin.id,requestId,binding,artifact,revision)
      return this.metadata(origin.id,artifact,revision)
    })
    return {...version,text}
  }

  decisions(origin:string){
    return this.db.prepare('SELECT id,text,status,source,supersedes,time FROM chat_decisions WHERE origin=? ORDER BY rowid').all(origin) as unknown as Decision[]
  }

  decide(body:Input){
    const origin=this.origin(body.originId),id=clientId(body.requestId,'决定编号')
    const status=String(body.status),parent=body.supersedes==null?null:clientId(body.supersedes,'原决定')
    if(!['goal','open','accepted','proposed','superseded'].includes(status))throw new HippoError('CHAT_DECISION','请选择决定状态')
    let text:string,source='user'
    if(body.sourceMessageId!=null){
      const msg=origin.task?.messages[Number(body.sourceMessageId)]
      text=string(body.text??msg?.text,'决定内容',2400)
      if(!msg||!['assistant','user'].includes(msg.from)||!msg.text.includes(text))throw new HippoError('CHAT_DECISION','来源消息中没有这段内容')
      source=msg.from+':'+String(body.sourceMessageId)
      if(msg.from==='assistant'&&status!=='proposed'&&status!=='open')throw new HippoError('CHAT_DECISION','模型的建议只能作为提案或待核对问题记录')
    }else text=string(body.text,'决定内容',2400)
    if(status==='superseded'&&!parent)throw new HippoError('CHAT_DECISION','请选择被取代的决定')
    return atomic(this.db,()=>{
      const rows=this.decisions(origin.id),old=rows.find(d=>d.id===id)
      if(old){
        if(old.text!==text||old.status!==status||old.supersedes!==parent||old.source!==source)throw new HippoError('REQUEST_ID_REUSED','这个编号已用于另一项决定')
        return old
      }
      if(parent&&!rows.some(d=>d.id===parent))throw new HippoError('CHAT_DECISION','找不到本次讨论中的原决定')
      const time=new Date().toISOString()
      this.db.prepare('INSERT INTO chat_decisions VALUES(?,?,?,?,?,?,?)').run(origin.id,id,text,status,source,parent,time)
      return {id,text,status,source,supersedes:parent,time}
    })
  }

  context(origin:string) {
    const decisions=this.decisions(origin)
    const replaced=new Set(decisions.map(d=>d.supersedes).filter(Boolean))
    const current=decisions.filter(d=>!replaced.has(d.id)&&d.status!=='superseded').slice(-10)
    const refs=this.db.prepare('SELECT title,artifact,revision,digest FROM markdown_versions WHERE origin=? ORDER BY rowid DESC LIMIT 5').all(origin)
    const receipts=this.store.delegations?.handoffs.list(origin).slice(-4).map(r=>({intent:r.intentId,state:r.state,summary:r.summary.slice(0,400)}))??[]
    if(!current.length&&!refs.length&&!receipts.length)return ''
    return JSON.stringify({decisions:current.map(d=>({status:d.status,source:d.source,text:d.text.slice(0,420)})),documents:refs,receipts})
  }
}
