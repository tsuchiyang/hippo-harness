import { digest } from './continuity.ts'
import {assessHandoff,type HandoffProof} from './handoff-verification.ts'
import {executionDirectory} from './peer-workspace.ts'
import { HippoError,object,string,type PeerMail,type Store,type Task } from './state.ts'
export type AckState='RECEIVED'|'CONSUMED'|'UNDERSTOOD'|'ACCEPTED'|'CLARIFY'|'REJECTED'
export interface SemanticCommitment {decision:'accept'|'clarify'|'reject';nextAction:string;scope:string[];verification:string;ambiguity:string;review:'sender-review'}
export interface Acknowledgment {state:AckState;at:string;window:string;note:string;readReceipt?:string;readReceipts?:string[];commitment?:SemanticCommitment}
export interface Handoff {
  handoff_id:string;from_agent:string;to_agent:string;workspace_id:string;task_id:string;intent:string;target:string
  status:'verified'|'claimed';base_revision:string;changed_files:string[];constraints:string[];evidence_refs:string[];unresolved:string[];required_action:string
  verification?:HandoffProof
  requestIdentity?:string
}
const list=(v:unknown)=>{if(!Array.isArray(v)||v.length>64)throw new HippoError('HANDOFF_FIELD','需要有限的文本列表');return v.map(x=>string(x,'交接条目',600))}
const exact=(a:string[],b:string[])=>JSON.stringify([...new Set(a)].sort())===JSON.stringify([...new Set(b)].sort())
export function handoff(space:string,source:Task,to:string,key:string,input:unknown,cwd?:string,home?:string):Handoff {
  const b=object(input),refs=list(b.evidence_refs)
  const result:Handoff={handoff_id:digest(JSON.stringify([space,source.id,key])),from_agent:source.agentId,to_agent:to,workspace_id:space,task_id:source.id,
    intent:string(b.intent,'意图',600),target:string(b.target,'目标',600),status:'claimed',
    base_revision:string(b.base_revision??source.runtime?.accepted?.stamp.digest??source.runtime?.baseline?.digest??('goal-'+(source.runtime?.goal??0)),'源修订',256),changed_files:list(b.changed_files),constraints:list(b.constraints),evidence_refs:refs,
    unresolved:list(b.unresolved),required_action:string(b.required_action,'下一步',600)}
  result.verification=assessHandoff(source,result,cwd,b.status==='verified',home)
  result.requestIdentity=digest(JSON.stringify([result.intent,result.target,result.required_action,b.status??'claimed',b.base_revision??null,
    result.changed_files,result.constraints,result.evidence_refs,result.unresolved]))
  if(result.verification.complete){
    result.status='verified'
    result.base_revision=digest(JSON.stringify(result.verification.claims.map(c=>[c.key,c.revision])))
  }
  return result
}
export function currentHandoffProof(h:Handoff,source:Task,cwd?:string,home?:string):HandoffProof {
  const proof=assessHandoff(source,h,cwd,h.verification?.requested===true&&h.verification.goal===source.runtime?.goal,home)
  const original=h.verification
  if(h.task_id!==source.id||h.from_agent!==source.agentId||!original?.complete||
    JSON.stringify(original.claims.map(c=>[c.key,c.revision]))!==JSON.stringify(proof.claims.map(c=>[c.key,c.revision])))proof.complete=false
  return proof
}

/** The draft reviewer sees the assignment and the recipient's latest decision on the same incoming mail. */
export function mergeHandoffReview(store:Store,task:Task,workspace:string,home:string){
  if(!task.compose?.peerId||task.compose.peerId!==task.agentId)return []
  const snapshot=store.snapshot(),now=new Date().toISOString()
  return (snapshot.mail??[]).flatMap(m=>{
    const h=m.handoff,log=m.acks??[],ack=log.at(-1)
    if(!h||!ack||!log.some(a=>a.commitment)||m.task!==task.id||m.recipient!==task.agentId||m.targetGoal!==task.runtime?.goal||
      m.project!==task.compose?.project||h.workspace_id!==workspace||h.task_id!==m.senderTask||h.from_agent!==m.sender||h.to_agent!==m.recipient)return []
    const source=snapshot.tasks.find(t=>t.id===m.senderTask&&t.agentId===m.sender&&t.compose?.project===m.project)
    const visible=m.phase==='received'&&m.expires>now
    const stale=!visible||!source||source.runtime?.goal!==m.goal||
      h.status==='verified'&&!currentHandoffProof(h,source,executionDirectory(home,source),home).complete
    const version=digest(JSON.stringify([h.handoff_id,h.requestIdentity,h.base_revision,m.goal,m.targetGoal,log.length,ack,stale]))
    return [{message:m.id,version,state:ack.state,stale,...(visible?{sender:m.sender,intent:h.intent,target:h.target,requiredAction:h.required_action,
      baseRevision:h.base_revision,changedFiles:h.changed_files,constraints:h.constraints,commitment:ack.commitment,note:ack.note}:{})}]
  }).sort((a,b)=>a.message<b.message?-1:a.message>b.message?1:0)
}

export type MergeHandoffReview=ReturnType<typeof mergeHandoffReview>
export function handoffReviewVersion(review:MergeHandoffReview){
  return review.length?digest(JSON.stringify(review.map(r=>[r.message,r.version]))):undefined
}
export function handoffsReady(review:MergeHandoffReview){
  return review.every(r=>r.state==='ACCEPTED'&&!r.stale)
}
export function sameHandoffRequest(previous:Handoff|undefined,incoming:Handoff|undefined){
  if(!previous||!incoming)return previous===incoming
  if(previous.requestIdentity&&incoming.requestIdentity)return previous.requestIdentity===incoming.requestIdentity
  const legacy=(h:Handoff)=>[h.handoff_id,h.from_agent,h.to_agent,h.workspace_id,h.task_id,h.intent,h.target,h.base_revision,h.changed_files,h.constraints,h.evidence_refs,h.unresolved,h.required_action]
  return JSON.stringify(legacy(previous))===JSON.stringify(legacy(incoming))
}
export function interpretation(mail:PeerMail,input:Record<string,unknown>):Pick<Acknowledgment,'state'|'note'|'commitment'>{
  const h=mail.handoff
  if(!h)throw new HippoError('ACK_KIND','普通消息无需语义确认')
  if(Object.hasOwn(input,'decision')){
    const decision=input.decision
    if(!['accept','clarify','reject'].includes(String(decision))||Object.hasOwn(input,'state'))throw new HippoError('ACK_STATE','请选择一种交接决定')
    const nextAction=string(input.next_action,'下一步',600),verification=string(input.verification,'核验方式',600)
    const expected=h.changed_files.length?h.changed_files:[h.target]
    const scope=input.scope==='as-assigned'?[...expected]:list(input.scope)
    const ambiguity=input.ambiguity===undefined||input.ambiguity===''?'':string(input.ambiguity,'待澄清事项',600)
    const mismatch=!scope.length||!exact(scope,expected)||input.stale===true||Boolean(ambiguity)
    const state=decision==='reject'?'REJECTED':decision==='clarify'||mismatch?'CLARIFY':'ACCEPTED'
    const commitment:SemanticCommitment={decision:decision as SemanticCommitment['decision'],nextAction,verification,scope,ambiguity,review:'sender-review'}
    return {state,note:state==='CLARIFY'?(ambiguity||'请发件人复核范围、依据及执行承诺'):nextAction,commitment}
  }
  const state=String(input.state)
  if(!['CONSUMED','UNDERSTOOD','ACCEPTED','REJECTED','CLARIFY'].includes(state))throw new HippoError('ACK_STATE','确认状态无效')
  if(state!=='UNDERSTOOD'&&state!=='ACCEPTED')return {state:state as AckState,note:String(input.note??'').slice(0,600)}
  const issues=[]
  if(input.target!==h.target||input.required_action!==h.required_action)issues.push('目标或操作')
  if(input.base_revision!==h.base_revision)issues.push('源修订')
  if(!exact(list(input.constraints),h.constraints))issues.push('约束')
  if(!exact(list(input.unresolved),h.unresolved))issues.push('待解决事项')
  if(!exact(list(input.evidence_refs),h.evidence_refs)||input.status!==h.status)issues.push('证据或验证状态')
  if(input.stale===true)issues.push('依据已过期')
  if(issues.length)return {state:'CLARIFY',note:'需要核对'+issues.join('、')}
  if(state==='ACCEPTED' && !['UNDERSTOOD','ACCEPTED'].includes(mail.acks?.at(-1)?.state??'') && input.confirm_understanding!==true)
    throw new HippoError('ACK_ORDER','Use UNDERSTOOD first. If you have checked the quoted fields and agree to act, explicitly send ACCEPTED with confirm_understanding:true and those exact fields for '+mail.id+'.')
  return {state:state as AckState,note:String(input.note??'').slice(0,600)}
}
