import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import type {ToolExecutionResult} from '@deepseek-ai/dsh-tools'
import {envelope,memoryHandoffParts} from './collaboration-contract.ts'
import {projectName,readBounded,samePath,utf8} from './composition-files.ts'
import {projectSent} from './cognitive-projection.ts'
import {digest,now,safeText} from './continuity.ts'
import {handoff,type Handoff} from './handoff.ts'
import type {Ref} from './memory-exchange.ts'
import {executionDirectory} from './peer-workspace.ts'
import {HippoError,type Store,type Task,type TaskId,type AgentId,type PeerMail} from './state.ts'
import {canonical,jobId,projectFileDigest,readToolReceipt,receiptReference,receiptText,writeToolReceipt,type ToolOperation} from './tool-contract.ts'

export interface MemoryHandoffRequest {operation:string;to:AgentId;path:string;handoff:unknown;signal?:AbortSignal;current?:()=>void}
export interface MemoryHandoffProgress {
  stage:'publishing'|'content'|'record'|'grant'|'sent'|'revoked'
  closedGrant?:'unissued'|'compensated'
  space:string;recipient:AgentId;window:string;path:string;ref:Ref;grant:string;expires:number;handoff:Handoff
}
type Commit=(write:()=>void)=>void
const ids=(workspace:string,task:TaskId,operation:string,part:string)=>jobId([workspace,task,operation,part]).slice(4)
const invalid=(message:string)=>new HippoError('MEMORY_HANDOFF_SCOPE',message)
function update(store:Store,task:TaskId,id:string,stage:MemoryHandoffProgress['stage'],plan?:MemoryHandoffProgress){
  store.change(task,'memory-handoff.'+stage,JSON.stringify({operationId:id,stage}),rt=>{
    const op=rt.toolOperations?.find(o=>o.id===id)
    if(!op)throw invalid('找不到原工具操作')
    if(plan)op.memoryHandoff=plan
    else if(op.memoryHandoff)op.memoryHandoff.stage=stage
    else throw invalid('找不到原交接计划')
  })
}
function originalMail(store:Store,task:Task,op:ToolOperation,p:MemoryHandoffProgress){
  const rows=(store.snapshot().mail??[]).filter(m=>m.senderTask===task.id&&m.key===op.id)
  if(!rows.length){
    if(p.stage==='sent')throw invalid('已投递的交接缺少原邮件')
    return
  }
  const m=rows[0]!
  if(rows.length!==1||m.sender!==task.agentId||m.senderWindow!==p.window||m.recipient!==p.recipient||m.goal!==op.goal||
    m.text!==JSON.stringify({ref:p.ref,grant:p.grant})||canonical(m.handoff)!==canonical(p.handoff))
    throw invalid('邮箱中现有记录与原交接不符')
  return m
}
function sentReceipt(mail:PeerMail,p:MemoryHandoffProgress){
  // All inserts are queued. Delivery or a subsequent ACK must not alter the original send receipt.
  return {id:mail.id,to:mail.recipient,sequence:mail.seq,phase:'queued' as const,correlation:mail.correlation,ref:p.ref,grant:p.grant}
}
function validOrigin(store:Store,task:Task,op:ToolOperation){
  return op.source==='hippo'&&op.name==='hippo_handoff'&&op.capability==='memory.handoff'&&op.actor==='main'&&
    op.agent===task.agentId&&op.owner===task.agentId&&op.task===task.id&&op.idempotencyKey===op.id&&!!store.workspacePolicy
}
function verifiedPlan(store:Store,task:Task,op:ToolOperation,p:MemoryHandoffProgress){
  return validOrigin(store,task,op)&&['publishing','content','record','grant','sent','revoked'].includes(p.stage)&&
    p.space===store.workspacePolicy!.id&&p.recipient===op.target&&p.ref.revision===1&&p.ref.sha===op.fileDigest&&
    p.ref.id===ids(p.space,task.id,op.id,'record')&&p.grant===ids(p.space,task.id,op.id,'grant')&&op.calls.some(c=>c.window===p.window)&&
    p.handoff.handoff_id===digest(JSON.stringify([p.space,task.id,op.id]))&&p.handoff.from_agent===task.agentId&&p.handoff.to_agent===p.recipient
}

/** A new physical call can replace only a checked, undelivered failure. Owner revocation can supersede compensation. */
export function canRetryMemoryHandoff(store:Store,home:string,task:Task,op:ToolOperation){
  const p=op.memoryHandoff
  if(op.phase!=='FAILED'||op.resultFailed!==true||p?.stage!=='revoked'||!p.closedGrant||!store.memory)return false
  try{
    if(!verifiedPlan(store,task,op,p)||originalMail(store,task,op,p)||readToolReceipt(home,op).isError!==true)return false
    const facts=store.memory.publicationState({space:p.space,agent:task.agentId},{space:p.space,agent:p.recipient},p.ref,p.grant,p.path,p.expires)
    return facts.closedGrant===p.closedGrant
  }catch{ /* An incomplete receipt or conflicting ledger entry still owns the original intent. */ return false }
}

/** Confirm that a call which stopped before persisting its plan left no reserved record, grant, or mail. */
export function unpublishedMemoryHandoff(store:Store,task:TaskId,id:string){
  const space=store.workspacePolicy?.id
  if(!space||!store.memory||store.snapshot().mail?.some(m=>m.senderTask===task&&m.key===id))return false
  try{return !store.memory.hasPublication(ids(space,task,id,'record'),ids(space,task,id,'grant'))}
  catch{ /* An unavailable access ledger leaves the operation unresolved. */ return false }
}

/** One durable H3 intent coordinates the Runtime CAS, access.sqlite, and the independently committed mailbox. */
export async function runMemoryHandoff(store:Store,home:string,task:TaskId,window:string,request:MemoryHandoffRequest,
  room:(source:Task,to:AgentId)=>unknown,
  send:(to:AgentId,payload:string,metadata:Record<string,unknown>,commit:Commit)=>unknown){
  const {operation:id,to,path}=request,source=store.task(task),op=source.runtime?.toolOperations?.find(o=>o.id===id)
  const memory=store.memory,space=store.workspacePolicy?.id
  if(!space||!memory||!op||!validOrigin(store,source,op)||op.phase!=='EXECUTING'||op.target!==to||
    !op.calls.some(c=>c.window===window)||!projectName(path))throw invalid('交接需要当前窗口的有效来源和已准入的收件人')
  const owner={space,agent:source.agentId},recipient={space,agent:to},cwd=executionDirectory(home,source)
  const failures=source.runtime!.toolOperations!.filter(other=>other.id!==id&&other.semantic===op.semantic&&other.phase==='FAILED')
  function checkPrior(){
    if(failures.some(failed=>failed.target!==to||!canRetryMemoryHandoff(store,home,source,failed)))
      throw new HippoError('MEMORY_DENIED','原交接的未投递回执或撤权状态已变化')
  }
  function guard(){
    request.signal?.throwIfAborted()
    request.current?.()
    const t=store.task(task),a=store.peer(t.agentId),b=store.peer(to)
    if(t.agentId!==source.agentId||t.childId!==window||t.state!=='working'||t.runtime?.goal!==op!.goal||t.compose?.peerId!==a.id||
      t.runtime.toolOperations?.find(o=>o.id===id)?.phase!=='EXECUTING'||a.status!=='enabled'||b.status!=='enabled'||
      !samePath(a.project,b.project)||store.snapshot().workspace?.state!=='active')throw invalid('当前交接窗口、目标或成员已变化')
    store.trust.assert({category:'tool',action:'execute',risk:'external'})
    store.trust.assert({category:'file',action:'read',risk:'read',path})
    memory!.checkParticipants(owner,recipient)
    checkPrior()
  }
  guard()
  const bytes=await readBounded(cwd,path,90000),text=utf8(bytes),sha=digest(bytes)
  if(!bytes.length||sha!==op.fileDigest)throw invalid('原文缺失或与准入的文件版本不同')
  const ref:Ref={id:ids(space,task,id,'record'),revision:1,sha},grant=ids(space,task,id,'grant')
  const payload=JSON.stringify({ref,grant}),meta=envelope(request.handoff,'handoff')
  const normalized=handoff(space,source,to,id,meta,cwd,home)
  if(memoryHandoffParts(payload,{ref,grant},normalized.evidence_refs).length!==1)throw invalid('此操作只授权选定的原文')
  const p=op.memoryHandoff??{stage:'publishing' as const,space,recipient:to,window,path,ref,grant,expires:Date.now()+86400000,handoff:normalized}
  if(!verifiedPlan(store,source,op,p)||p.path!==path||p.window!==window||canonical(p.handoff)!==canonical(normalized)||p.stage==='revoked')
    throw invalid('原操作的来源、交接内容或授权已变化')
  const existing=originalMail(store,source,op,p)
  if(existing){memory.checkHandoff(owner,recipient,p.ref,p.grant);return sentReceipt(existing,p)}
  function preflight(){
    guard()
    const row=store.task(task)
    if(projectFileDigest(cwd,path)!==sha||p.expires<=Date.now()||canonical(handoff(space!,row,to,id,meta,cwd,home))!==canonical(normalized))
      throw invalid('交接内容或有效期已变化')
    room(row,to)
  }
  preflight()
  if(!op.memoryHandoff)update(store,task,id,'publishing',p)
  try{
    await memory.publish(owner,text,path,[task+'/'+path+'#'+sha],{},undefined,()=>{preflight();return true},
      {id:ref.id,afterContent:()=>update(store,task,id,'content')})
    update(store,task,id,'record')
    preflight()
    memory.grant(owner,recipient,ref,'READ',[],p.expires,false,grant,checkPrior)
    update(store,task,id,'grant')
    await send(to,payload,meta,write=>{
      memory.withGrant(owner,recipient,ref,grant,()=>{preflight();write()})
    })
    const mail=originalMail(store,source,op,p)
    if(!mail)throw invalid('邮箱未登记本次交接')
    update(store,task,id,'sent')
    return sentReceipt(mail,p)
  }catch(error){
    // A post-commit observer or receipt write can fail after delivery. A unique durable mail wins.
    const mail=originalMail(store,source,op,p)
    if(mail){update(store,task,id,'sent');return sentReceipt(mail,p)}
    const latest=store.task(task).runtime!.toolOperations!.find(o=>o.id===id)!.memoryHandoff!
    const closedGrant=memory.revokeUndelivered(owner,recipient,ref,grant,path,p.expires,latest.stage)
    update(store,task,id,'revoked',{...p,stage:'revoked',...(closedGrant?{closedGrant}:{})})
    throw error
  }
}

/** Restart has no current model authority. Establish the prior delivery, or revoke its exact unused grant. */
export function reconcileMemoryHandoff(store:Store,home:string,task:Task,op:ToolOperation){
  const p=op.memoryHandoff
  if(!validOrigin(store,task,op)||op.phase!=='UNKNOWN'||!store.memory)return
  try{
    if(p&&!verifiedPlan(store,task,op,p))return
    const mail=p&&originalMail(store,task,op,p)
    if(!p&&!unpublishedMemoryHandoff(store,task.id,op.id))return
    const saved=op.receiptDigest?readToolReceipt(home,op):undefined
    if(!mail&&saved&&saved.isError!==true)return
    let closedGrant:MemoryHandoffProgress['closedGrant']
    if(p){
      const owner={space:p.space,agent:task.agentId},recipient={space:p.space,agent:p.recipient}
      if(mail){
        if(p.stage==='revoked'||!store.memory.publicationState(owner,recipient,p.ref,p.grant,p.path,p.expires).grant)return
      }else{
        const closure=store.memory.revokeUndelivered(owner,recipient,p.ref,p.grant,p.path,p.expires,p.stage)
        if(p.stage!=='revoked'||closure===p.closedGrant)closedGrant=closure
      }
    }
    const projected=mail&&p?JSON.stringify(projectSent(store,task,sentReceipt(mail,p))):'交接在邮件提交前中断，未交付的授权已核对。'
    const result:ToolExecutionResult=saved??(mail?{isError:false,value:projected,content:[{type:'text',text:projected}]}
      :{isError:true,error:{message:projected,info:{code:'MEMORY_HANDOFF_INTERRUPTED',name:'HippoError'}},content:[{type:'text',text:projected}]})
    const text=receiptText(result),sum=op.receiptDigest??writeToolReceipt(home,task.id,op.id,result),ended=now()
    writeFileSync(join(home,'tasks',task.id,'evidence',digest(op.id)+'.txt'),text)
    store.change(task.id,'tool.reconciled',JSON.stringify({operationId:op.id,delivered:!!mail}),rt=>{
      const o=rt.toolOperations!.find(x=>x.id===op.id)!
      o.phase=mail?'CONFIRMED':p?'FAILED':'REJECTED';o.ended=ended;o.reason=mail?'MEMORY_HANDOFF_DELIVERED':'MEMORY_HANDOFF_INTERRUPTED'
      o.resultFailed=result.isError;o.outputDigest=digest(text);o.textBytes=Buffer.byteLength(text)
      // A reconstructed body must pass through native post-policy even when the same physical call resumes.
      if(!saved){o.plainReceipt=true;o.recoveredBody=true}
      o.receiptPath=receiptReference(task.id,op.id,sum);o.receiptDigest=sum;o.evidence=task.id+'/'+op.id
      if(o.memoryHandoff){
        o.memoryHandoff.stage=mail?'sent':'revoked'
        if(closedGrant)o.memoryHandoff.closedGrant=closedGrant
        else delete o.memoryHandoff.closedGrant
      }
      const job=rt.jobs.find(j=>j.id===op.id)
      if(job)Object.assign(job,{status:mail&&!result.isError?'succeeded':'failed',end:ended,output:safeText(text,1000),resultDigest:o.outputDigest,resultBytes:o.textBytes})
    })
  }catch{ /* Conflicting or unavailable evidence retains the original UNKNOWN for later reconciliation. */ }
}
