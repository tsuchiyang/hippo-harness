import {createHash} from 'node:crypto'
import type {Charge,Runtime} from './continuity.ts'
import {object} from './model-route.ts'
import type {RequestIdentity} from './request-contract.ts'
import type {ToolOperation} from './tool-contract.ts'

/** These proofs contain neither arguments nor results. IDs only compare within the same task and window. */
export interface RecoveryCallProof {callHash:string;name:'read'|'hippo_evidence'}
export interface RecoveryResultProof {callHash:string;bytes:number}
const maxProofs=128
function callHash(id:unknown) {
  return typeof id==='string'&&id.length>0&&id.length<=2048
    ?createHash('sha256').update('hippo-recovery-call\0').update(id).digest('hex'):undefined
}
export function recoveryCallProof(id:unknown,name:unknown):RecoveryCallProof|undefined {
  const hash=callHash(id)
  if(hash&&(name==='read'||name==='hippo_evidence'))return {callHash:hash,name}
}
export function recoveryResponseCalls(raw:unknown):RecoveryCallProof[] {
  const response=object(raw),calls:RecoveryCallProof[]=[]
  const add=(id:unknown,name:unknown)=>{
    const proof=recoveryCallProof(id,name)
    if(proof&&calls.length<maxProofs&&!calls.some(p=>p.callHash===proof.callHash&&p.name===proof.name))calls.push(proof)
  }
  if(Array.isArray(response?.choices))for(const item of response.choices){
    const choice=object(item),message=object(choice?.message)
    if(choice?.finish_reason==='length'||!Array.isArray(message?.tool_calls))continue
    for(const c of message.tool_calls){const v=object(c);add(v?.id,object(v?.function)?.name)}
  }
  if(Array.isArray(response?.output)&&response.status!=='incomplete')for(const item of response.output){
    const v=object(item)
    if(v?.type==='function_call')add(v.call_id,v.name)
  }
  if(Array.isArray(response?.content))for(const item of response.content){
    const v=object(item)
    if(v?.type==='tool_use')add(v.id,v.name)
  }
  return calls
}

/** UTF-8 bytes of the actual result value. Structured result values use compact JSON. */
export function recoveryWireResults(protocol:string,body:unknown) {
  const b=object(body),results:RecoveryResultProof[]=[]
  let complete=true
  const add=(id:unknown,value:unknown)=>{
    const hash=callHash(id)
    if(!hash||value==null||results.length>=maxProofs){complete=false;return}
    const bytes=Buffer.byteLength(typeof value==='string'?value:JSON.stringify(value))
    results.push({callHash:hash,bytes})
  }
  if((protocol==='local-chat'||protocol==='openai-completions')&&Array.isArray(b?.messages)){
    for(const item of b.messages){const v=object(item);if(v?.role==='tool')add(v.tool_call_id,v.content)}
  }else if(protocol==='openai-responses'&&Array.isArray(b?.input)){
    const items=new Map<string,Set<string>>()
    for(const item of b.input){
      const v=object(item)
      if(v?.type==='function_call'&&typeof v.call_id==='string'&&typeof v.id==='string'){
        const ids=items.get(v.call_id)??new Set<string>()
        ids.add(v.id);items.set(v.call_id,ids)
      }
      if(v?.type!=='function_call_output'||typeof v.call_id!=='string')continue
      const ids=items.get(v.call_id)
      if(ids?.size===1)add(v.call_id+'|'+[...ids][0],v.output)
      else complete=false
    }
  }else if(protocol==='anthropic-messages'&&Array.isArray(b?.messages)){
    for(const item of b.messages){
      const v=object(item)
      if(v?.role==='user'&&Array.isArray(v.content))for(const part of v.content){
        const block=object(part)
        if(block?.type==='tool_result')add(block.tool_use_id,block.content)
      }
    }
  }else if(protocol==='google-generative-ai'&&Array.isArray(b?.contents)){
    for(const item of b.contents){
      const parts=object(item)?.parts
      if(Array.isArray(parts))for(const part of parts){
        const value=object(object(part)?.functionResponse)
        if(value)add(value.id,value.response)
      }
    }
  }else complete=false
  return {results,complete}
}
function readOp(op:ToolOperation) {
  return op.name==='read'&&op.capability==='file.read'||op.name==='hippo_evidence'&&op.source==='hippo'
}
export function attributedWireResults(rt:Runtime,identity:RequestIdentity,protocol:string,body:unknown) {
  const seen=recoveryWireResults(protocol,body)
  if(!seen.results.length)return seen
  const authorized=new Set<string>()
  for(const op of rt.toolOperations??[]){
    if(op.goal!==rt.goal||op.actor!=='main'||op.phase!=='CONFIRMED'||!readOp(op))continue
    for(const call of op.calls)if(call.window===identity.windowId&&call.generation===identity.generation&&call.session===identity.sessionId){
      const hash=callHash(call.callId)
      if(hash)authorized.add(hash)
    }
  }
  return {results:seen.results.filter(r=>authorized.has(r.callHash)),complete:seen.complete}
}

function sameAttempt(c:Charge,op:ToolOperation,call:ToolOperation['calls'][number]) {
  const a=c.attempt
  return c.actor===op.actor&&c.goal===op.goal&&a?.sessionId===call.session&&a.windowId===call.window
    &&a.generation===call.generation&&a.turn===call.turn&&a.step===call.step
}
function settled(c:Charge) {return c.state==='observed'&&c.attempt?.stage==='settled'}
function firstConsumer(charges:Charge[],producer:Charge,hash:string) {
  let previous=producer.windowSeq!
  for(const c of charges){
    if(c.windowSeq===undefined||c.windowSeq<=producer.windowSeq!)continue
    if(c.windowSeq!==previous+1||c.goal!==producer.goal)return
    previous=c.windowSeq
    const a=c.attempt,matches=a?.recoveryResults?.filter(v=>v.callHash===hash)??[]
    if(matches.length===1&&settled(c))return {id:c.id,bytes:matches[0]!.bytes}
    if(matches.length||!a?.recoveryResultsComplete)return
  }
}
export interface RecoveryRead {
  window:string;generation:number;operation:string;producer?:string;consumer?:string;bytes?:number
}
/** Match the opening prefix of recovery tool work to physical H2 receipts. Ambiguity stays unassigned. */
export function recoveryAttributions(rt:Runtime):RecoveryRead[] {
  const out:RecoveryRead[]=[],windows=new Map<string,Charge[]>()
  const group=(id:string,g:number)=>JSON.stringify([id,g])
  for(const c of rt.charges){
    if(c.actor!=='main'||!c.attempt||c.attempt.auxiliary)continue
    const key=group(c.window,c.attempt.generation),cs=windows.get(key)
    if(cs)cs.push(c);else windows.set(key,[c])
  }
  for(const charges of windows.values()){
    charges.sort((a,b)=>(a.windowSeq??Infinity)-(b.windowSeq??Infinity))
    const first=charges[0]!
    if(first.windowSeq!==1||first.phase!=='restore'||first.goal===undefined)continue
    const generation=first.attempt!.generation,window=first.window
    const ops=(rt.toolOperations??[]).flatMap(op=>{
      if(op.actor!=='main'||op.goal!==first.goal)return []
      const calls=op.calls.filter(x=>x.window===window&&x.generation===generation)
      return calls.length?[{op,calls}]:[]
    })
    const reused=new Set<string>(),operationByHash=new Map<string,string>(),attemptByHash=new Map<string,string>()
    function recordOwner(owners:Map<string,string>,hash:string|undefined,owner:string){
      if(!hash)return
      const prior=owners.get(hash)
      if(prior&&prior!==owner)reused.add(hash)
      owners.set(hash,owner)
    }
    for(const {op,calls} of ops)for(const call of calls)recordOwner(operationByHash,callHash(call.callId),op.id)
    for(const c of charges)for(const proof of c.attempt?.recoveryCalls??[])recordOwner(attemptByHash,proof.callHash,c.id)
    // All tools returned by a mixed work step belong to working output, regardless of their execution order.
    const firstWork=ops.flatMap(({op,calls})=>readOp(op)?[]:calls).sort((a,b)=>a.turn-b.turn||a.step-b.step)[0]
    for(const {op,calls} of ops){
      if(!readOp(op)||op.phase!=='CONFIRMED')continue
      const bound=calls.filter(c=>!firstWork||c.turn<firstWork.turn||c.turn===firstWork.turn&&c.step<firstWork.step)
      if(!bound.length)continue
      const row:RecoveryRead={window,generation,operation:op.id}
      out.push(row)
      const producers=new Map<string,Charge>(),matchingCalls=new Set<string>()
      let uncertain=false
      for(const call of bound){
        const hash=callHash(call.callId)
        if(!hash){uncertain=true;continue}
        for(const c of charges.filter(c=>sameAttempt(c,op,call))){
          const a=c.attempt!
          if(settled(c)&&a.recoveryCalls?.some(p=>p.callHash===hash&&p.name===op.name)){
            producers.set(c.id,c);matchingCalls.add(hash)
          }
          else if(!(a.responseStatus!==undefined&&a.responseStatus>=400)&&!a.recoveryCallsComplete)uncertain=true
        }
      }
      const [origin]=producers.values()
      if(uncertain||producers.size!==1||!origin||origin.windowSeq===undefined)continue
      row.producer=origin.id
      if(matchingCalls.size!==1)continue
      const hash=[...matchingCalls][0]!
      if(reused.has(hash))continue
      const next=firstConsumer(charges,origin,hash)
      if(next){row.consumer=next.id;row.bytes=next.bytes}
    }
  }
  return out
}
export function knownRecoveryCharges(rt:Runtime):Set<string> {
  return new Set(recoveryAttributions(rt).flatMap(row=>row.producer?[row.producer]:[]))
}
