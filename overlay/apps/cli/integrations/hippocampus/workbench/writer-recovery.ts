import {unresolvedEffects} from './task-verification.ts'
import {canonical,projectFileDigest,readToolReceipt,receiptReference,type ToolOperation} from './tool-contract.ts'
import type {Store,Task,TaskId} from './state.ts'
import {principalFor,resolveProjection} from './cognitive-projection.ts'
import type {WriterPin} from './writer-lease.ts'
import {digest,safeText,type Operation} from './continuity.ts'

export function writerOutstanding(t:Task,home:string):boolean {
  const ops=t.runtime?.toolOperations??[]
  if(!t.runtime||unresolvedEffects(t).length||ops.some(o=>o.effect!=='read-only'&&['ADMITTED','EXECUTING','UNKNOWN'].includes(o.phase)))return true
  // Returning a background job ID confirms launch. Only the same owner's native terminal status confirms exit.
  return ops.some(o=>o.capability==='shell'&&o.nativeJob&&!ops.some(q=>{
    if(q.capability!=='native.job_output'||q.owner!==o.owner||q.actor!==o.actor||q.target!==o.nativeJob||q.phase!=='CONFIRMED')return false
    try{
      const v=readToolReceipt(home,q).value
      if(!v||typeof v!=='object'||Array.isArray(v)||!v.job||typeof v.job!=='object'||Array.isArray(v.job))return false
      return v.job.id===o.nativeJob&&['completed','failed','killed','cancelled'].includes(String(v.job.status))&&typeof v.job.finishedAt==='number'
    }catch{return false}
  }))
}

function serviceProof(t:Task,op:ToolOperation,home:string,service:Operation,origin?:string){
  if(!service.serviceReceipt||!service.providerId||service.origin!==origin||service.job!==op.id||service.id!==op.externalId||
     service.providerId!==op.nativeJob||op.target!==origin+'#'+service.key||!['failed','confirmed'].includes(service.status)||
     (op.phase==='CONFIRMED')!==(service.status==='confirmed'))return
  const value=readToolReceipt(home,{id:service.id,task:t.id,receiptDigest:service.serviceReceipt}).value
  if(typeof value!=='string')return
  const att=JSON.parse(value),raw=JSON.parse(att.raw),id=raw.id??att.header
  if(att.origin!==origin||att.client!==service.id||att.job!==op.id||att.hash!==service.hash||
     id!==service.providerId||att.header&&att.header!==id||raw.clientId!==undefined&&raw.clientId!==service.id||
     raw.status!==(service.status==='confirmed'?'completed':'failed')||service.result!==safeText(String(raw.result??''),2000))return
  if(att.method==='GET'){
    if(att.lookup!==service.providerId && !(att.lookup===service.id && raw.clientId===service.id))return
  }else if(att.method!=='POST'||att.lookup!==service.id)return
  return {serviceId:service.id,providerId:id,status:raw.status,serviceReceipt:service.serviceReceipt}
}
/** The Store is owned by this Host. A positive result names every effect the old grant allowed to start. */
export function writerRecovery(store:Store,id:TaskId,home:string,origin:string|undefined,pins:WriterPin[]):object[]|undefined {
  const t=store.task(id),rt=t.runtime
  if(!rt||t.compose?.toolBinding!=='h3'||writerOutstanding(t,home))return
  const proofs:object[]=[]
  try{
    for(const pin of pins){
      const op=rt.toolOperations?.find(o=>o.id===pin.operation),c=op?.calls[0]
      if(!op||op.task!==t.id||op.owner!==t.agentId||op.inputDigest!==pin.input||op.capability!==pin.capability||
         c?.callId!==pin.call||c.window!==pin.window||c.session!==pin.session||c.generation!==pin.generation)return
      const common={...pin,phase:op.phase,receipt:op.receiptDigest}
      if(op.phase==='REJECTED'&&!op.executing&&op.reason==='INTERRUPTED_BEFORE_EXECUTION'&&!rt.jobs.some(j=>j.id===op.id)){
        proofs.push({...common,reason:op.reason});continue
      }
      if(!op.receiptDigest||op.receiptPath!==receiptReference(t.id,op.id,op.receiptDigest))return
      const receipt=readToolReceipt(home,op)
      if(op.phase==='REJECTED'&&!op.executing&&receipt.isError){proofs.push(common);continue}
      if(!['CONFIRMED','FAILED'].includes(op.phase)||op.resultFailed!==(op.phase==='FAILED'))return
      const job=rt.jobs.find(j=>j.id===op.id)
      if(!job||job.status!==(op.phase==='FAILED'?'failed':'succeeded'))return
      if(op.source==='hippo'&&op.name==='hippo_operation'){
        const service=rt.operations.find(s=>s.job===op.id)
        if(!service||receipt.isError||typeof receipt.value!=='string')return
        const result=JSON.parse(receipt.value)
        if(canonical(result)!==canonical(service)){
          if(typeof result?.ref!=='string'||resolveProjection(store,t,principalFor(t,op.actor),result.ref,'O').id!==service.id)return
          if(canonical(result)!==canonical({ref:result.ref,status:service.status,result:service.result}))return
        }
        const proof=serviceProof(t,op,home,service,origin)
        if(!proof)return
        proofs.push({...common,...proof});continue
      }
      const file=receipt.value
      if(op.phase==='CONFIRMED'&&op.bodyReturned&&!receipt.isError&&op.fileDigest&&file&&typeof file==='object'&&!Array.isArray(file)&&
         typeof file.after==='string'&&digest(file.after)===op.fileDigest&&
         ['file.write','file.edit'].includes(op.capability)&&projectFileDigest(t.compose.project,op.target)===op.fileDigest){
        proofs.push({...common,file:op.target,sha256:op.fileDigest});continue
      }
      // A shell, extension or multi-file action may own outstanding work. A nominal return is insufficient for takeover.
      return
    }
  }catch{return}
  return proofs
}
