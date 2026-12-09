import type {Store,Task,PeerMail} from './state.ts'
import type {WindowMail} from './execution-window.ts'
import type {HandleKind,HandleRef} from './cognitive-handles.ts'
import {handlePattern} from './cognitive-handles.ts'
import type {Ref} from './memory-exchange.ts'
import {envelope,requireRef} from './collaboration-contract.ts'
import {digest} from './continuity.ts'

export const principalFor=(task:Task,actor:string)=>actor==='main'?task.agentId:task.agentId+'/'+actor
export function relatedTask(store:Store,task:Task,id:string){
  const get=(key:string)=>store.snapshot().tasks.find(t=>t.id===key)
  const entry=get(id)
  if(!entry||entry.compose?.project!==task.compose?.project||entry.agentId!==task.agentId)return
  if(task.dependsOn.includes(entry.id))return entry
  let parent=task.compose?.parentId
  const seen=new Set<string>([task.id])
  while(parent&&!seen.has(parent)){
    const row=get(parent)
    if(!row||row.agentId!==task.agentId||row.compose?.project!==task.compose?.project||row.compose?.threadId!==task.compose?.threadId)return
    if(row.id===id)return row
    seen.add(parent);parent=row.compose?.parentId
  }
}
export function projectSent(store:Store,task:Task,sent:{id:string;sequence?:number;phase?:string;ref?:Ref;grant?:string;materials?:unknown[]}){
  const mail=(id:string)=>projectRef(store,task,task.agentId,{kind:'H',id,source:'mail'})
  const project=(r:Ref,g:string)=>({ref:projectRef(store,task,task.agentId,memoryIdentity(r)),grant:projectRef(store,task,task.agentId,{kind:'G',id:g})})
  return {id:mail(sent.id),sequence:sent.sequence,phase:sent.phase,...(sent.ref&&sent.grant?project(sent.ref,sent.grant):{}),
    ...(sent.materials?{materials:sent.materials.map(raw=>{const item=envelope(raw,'material');requireRef(item.ref);return {message:mail(String(item.message)),...project(item.ref,String(item.grant))}})}:{})}
}
export const memoryRef=(r:HandleRef):Ref=>({id:r.id,revision:r.revision!,sha:r.digest!})
export const memoryIdentity=(r:Ref):HandleRef=>({kind:'M',id:r.id,revision:r.revision,digest:r.sha})
export function visibleMail(store:Store,task:Task,id:string){
  return store.snapshot().mail?.find(m=>m.id===id&&(m.senderTask===task.id&&m.sender===task.agentId||m.task===task.id&&m.recipient===task.agentId)&&
    m.expires>new Date().toISOString()&&m.phase!=='expired'&&m.phase!=='closed')
}
export function available(store:Store,task:Task,principal:string,r:HandleRef):boolean {
  const lead=principal===task.agentId,rt=task.runtime
  const worker=rt?.workers.find(w=>task.agentId+'/'+w.id===principal)
  if(!lead&&!worker)return false
  const allowFile=(path?:string)=>store.trust.decision({category:'file',action:'read',risk:'read',...(path?{path}:{tree:true})}).allowed
  try{
    switch(r.kind){
      case 'A':return lead&&!!task.compose?.peerId&&store.peerDirectory().some(p=>p.id===r.id&&p.status!=='ended'&&p.project===task.compose?.project)
      case 'M':case 'G':{
        if(!lead||!store.workspacePolicy||!store.memory)return false
        const actor={space:store.workspacePolicy.id,agent:task.agentId}
        if(r.kind==='M')return !!store.memory.inspectRef(actor,memoryRef(r))
        return !!store.memory.inspectGrant(actor,r.id)
      }
      case 'H':return lead&&(r.source==='window'?!!rt?.windows.some(w=>w.id===r.id):!!visibleMail(store,task,r.id))
      case 'T':{
        if(r.source!=='message')return lead&&!!relatedTask(store,task,r.id)
        const m=task.messages[r.revision??-1]
        return lead&&task.id===r.id&&!!m&&!m.mailId&&m.delivery!=='rejected'&&['assistant','user'].includes(m.from)&&digest(JSON.stringify([m.from,m.time,m.text]))===r.digest
      }
      case 'W':return !!rt?.workers.some(w=>w.id===r.id&&(lead||w.id===worker?.id))
      case 'O':return lead&&!!rt?.operations.some(o=>o.id===r.id)
      case 'S':{
        const current=rt?.activations?.find(s=>s.id===r.id)
        const selection=current?current.version===r.revision&&current.source===r.source&&(!r.digest||current.documentHash===r.digest):
          !r.digest&&rt?.selected.find(s=>s.id===r.id&&s.version===r.revision&&s.source===r.source)
        return !!selection&&allowFile()
      }
      case 'J':case 'E':{
        if(r.source==='attachment')return lead&&r.id==='sha256:'+r.digest&&task.messages.some(m=>m.delivery==='sent'&&m.attachments?.some(a=>a.kind==='file'&&a.file.attachmentId===r.id&&store.trust.decision({category:'artifact',action:'read',risk:'read',path:a.name}).allowed))
        if(r.source==='receipt')return !!(lead&&store.workspacePolicy&&store.memory?.receipts({space:store.workspacePolicy.id,agent:task.agentId}).some(e=>{
          if(e.id!==r.id||e.sha!==r.digest)return false
          return !!store.memory!.inspectGrant({space:store.workspacePolicy!.id,agent:task.agentId},String(e.grant_id))
        }))
        const j=rt?.jobs.find(j=>j.id===r.id)
        return !!j&&(lead||j.actor===worker?.id)&&(!r.digest||r.digest===j.resultDigest)&&allowFile(j.path)
      }
      default:return false
    }
  }catch{return false}
}
export function resolveProjection(store:Store,task:Task,principal:string,value:string,kind?:HandleKind){
  return store.handles.resolve(task.id,principal,value,ref=>available(store,task,principal,ref),kind)
}
export function projectRef(store:Store,task:Task,principal:string,ref:HandleRef){
  return available(store,task,principal,ref)?store.handles.issue(task.id,principal,ref):undefined
}
export function decodeMemory(store:Store,task:Task,input:unknown){
  const body={...envelope(input,'memory')}
  for(const key of ['ref','previous','grant']){
    const value=body[key]
    if(typeof value!=='string'||!handlePattern.test(value))continue
    const ref=resolveProjection(store,task,task.agentId,value,key==='grant'?'G':'M')
    body[key]=key==='grant'?ref.id:memoryRef(ref)
  }
  return body
}
export function mailEvidence(store:Store,task:Task,input:unknown){
  const h={...envelope(input,'handoff')}
  if(Array.isArray(h.evidence_refs))h.evidence_refs=h.evidence_refs.map(v=>{
    if(typeof v!=='string'||!handlePattern.test(v))return v
    const r=resolveProjection(store,task,task.agentId,v)
    if(r.kind!=='J'&&r.kind!=='E')throw Error('交接的证据需要作业或证据引用')
    return r.id
  })
  return h
}
export function projectMail(store:Store,task:Task,principal:string,message:WindowMail|PeerMail){
  const m=visibleMail(store,task,message.id)
  if(!m||principal!==task.agentId)return {unavailable:true}
  const issue=(ref:HandleRef)=>projectRef(store,task,principal,ref)
  const alias=issue({kind:'H',id:m.id,source:'mail'})
  let body:unknown=m.text
  try{
    const pin=envelope(m.text,'payload')
    if('ref' in pin&&'grant' in pin){
      requireRef(pin.ref)
      const ref=issue(memoryIdentity(pin.ref)),grant=issue({kind:'G',id:String(pin.grant)})
      body=ref&&grant?{ref,grant,...(pin.selection===undefined?{}:{selection:pin.selection})}:{unavailable:true}
    }
  }catch{/* Verbatim authorized peer text remains quoted data. */}
  const h=m.handoff
  return {id:alias,from:store.peerDirectory().find(p=>p.id===m.sender)?.name??'peer',kind:m.type,phase:m.phase,text:body,
    ...(m.replyTo?{replyTo:issue({kind:'H',id:m.replyTo,source:'mail'})}:{}),
    ...(m.artifact?{artifact:{ref:alias,path:m.artifact.path,bytes:m.artifact.bytes}}:{}),
    ...(h?{ack:{message:alias},handoff:{intent:h.intent,target:h.target,required_action:h.required_action,status:h.status,
      changed_files:h.changed_files,constraints:h.constraints,unresolved:h.unresolved,claims:h.verification?.claims.map(c=>({claim:c.key,state:c.state})),
      evidenceCount:h.evidence_refs.length},lastDecision:m.acks?.at(-1)?.state,commitment:m.acks?.at(-1)?.commitment,note:m.acks?.at(-1)?.note}:{})}
}
