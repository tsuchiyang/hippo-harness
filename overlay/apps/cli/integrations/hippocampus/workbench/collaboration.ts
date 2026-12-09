import { digest } from './continuity.ts'
import { HippoError,string,type Store,type Task } from './state.ts'
import type { ParallelAgents } from './parallel.ts'
import { workerFiles } from './worker-draft.ts'
export type Strategy='direct'|'subagent'|'worker'|'peer'|'hybrid'
export type Assignment={key:string;task:string;goal:number;strategy:Strategy;assignment:string;peer?:string;created:string;state:'planned'|'dispatched'|'failed'|'superseded'|'ended';result?:string}
interface Facts {
  goal:string; dependsOn:string[]; declaredDependencies:boolean; sharedContract:string
  interaction:'fire-and-forget'|'iterative'; access:'read'|'draft'; files:string[]
}
export interface RoutingAuthority {
  capacity:boolean; canDraft:boolean; worker:boolean; peer:boolean; subagent:boolean; satisfied:ReadonlySet<string>
}
function semanticFacts(x:Record<string,unknown>):Facts {
  const goal=x.goal??x.assignment,depends=x.depends_on
  if(depends!==undefined&&(!Array.isArray(depends)||depends.length>8))throw new HippoError('COLLAB_FACTS','依赖应为最多八项的列表')
  const interaction=x.interaction??(x.communication==='bidirectional'||x.duration==='ongoing'?'iterative':'fire-and-forget')
  const access=x.access??(x.isolation===true?'draft':'read')
  if(!['fire-and-forget','iterative'].includes(String(interaction))||!['read','draft'].includes(String(access)))throw new HippoError('COLLAB_FACTS','请选择有效的沟通方式和文件权限')
  return {goal:goal===undefined?'':string(goal,'目标',2400),dependsOn:[...new Set((depends??[]).map((v:unknown)=>string(v,'依赖',150)))],
    declaredDependencies:depends!==undefined||x.independent===true,sharedContract:x.shared_contract?string(x.shared_contract,'共享约定',600):'',
    interaction:interaction==='iterative'?'iterative':'fire-and-forget',access:access==='draft'?'draft':'read',files:workerFiles(x.files)}
}
function choose(facts:Facts,host:RoutingAuthority):{strategy:Strategy;reason:string;waitingFor?:string[]} {
  const waitingFor=facts.dependsOn.filter(ref=>!host.satisfied.has(ref))
  if(waitingFor.length)return {strategy:'direct',reason:'先完成已声明的前置工作，再分派依赖其结果的任务',waitingFor}
  if(!facts.goal||!host.capacity)return {strategy:'direct',reason:'当前负责人继续工作，委派受目标或工作区资源限制'}
  if(facts.access==='draft'&&(!host.canDraft||!host.worker||!facts.files.length))return {strategy:'direct',reason:'隔离修改需要已授权的文件范围和协作者'}
  if(facts.interaction==='iterative'&&host.peer)return facts.access==='draft'
    ?{strategy:'hybrid',reason:'同伴通过信箱协调，文件修改在受限草稿中进行'}
    :{strategy:'peer',reason:'需要可持续参与和来回反馈的同伴'}
  if(facts.interaction==='iterative'||facts.sharedContract||!facts.declaredDependencies)return {strategy:'direct',reason:'先与当前负责人协调共享约定和未明确的依赖'}
  if(facts.access==='draft')return {strategy:'worker',reason:'已明确依赖和修改范围，可在隔离草稿中执行'}
  if(host.subagent)return {strategy:'subagent',reason:'只读分工的依赖已明确，可异步委派'}
  return {strategy:'direct',reason:'当前负责人可直接完成'}
}
/** Use model-supplied dependencies and the Host's current permissions and scheduler limits. */
export function selectCollaboration(request:Record<string,unknown>,host:RoutingAuthority){
  return choose(semanticFacts(request),host)
}
function assignmentText(f:Facts) {
  const parts=[f.goal]
  if(f.sharedContract)parts.push('Shared contract: '+f.sharedContract)
  if(f.dependsOn.length)parts.push('Prerequisites: '+f.dependsOn.join(', '))
  if(f.files.length)parts.push((f.access==='draft'?'Draft targets: ':'Read targets: ')+f.files.join(', '))
  const text=parts.join('\n')
  if(text.length>4000)throw new HippoError('COLLAB_FACTS','分工说明超出上限，请缩小工作范围')
  return text
}
export class Collaboration {
  constructor(private store:Store,private peers:ParallelAgents){}
  async route(t:Task,window:string,input:Record<string,unknown>,delegate:(role:string,goal:string,files?:string[])=>Promise<string>,native:(role:string,goal:string,key:string)=>Promise<string>){
    const w=this.store.workspacePolicy!
    const active=this.store.task(t.id)
    if(t.agentId!==active.agentId)throw new HippoError('WINDOW_RETIRED','当前任务不属于原协作者')
    t=active
    if(t.state!=='working'||t.childId!==window||this.store.workspaceState!=='active'||t.compose?.peerId&&this.store.peer(t.agentId).status!=='enabled')throw new HippoError('WINDOW_RETIRED','只能从当前执行窗口发起协作')
    const state=this.store.snapshot(),r=this.store.resources!,caps=r.limits()
    if(input.action==='release'){
      const peer=this.store.peer(String(input.to) as Task['agentId'])
      const child=peer.taskId?this.store.task(peer.taskId):undefined
      const root=state.peers?.find(p=>p.id===t.agentId)?.origin?.root??t.id
      if(!peer.origin||peer.origin.parent!==t.agentId||peer.origin.root!==root||child&&!['completed','failed','canceled'].includes(child.state)||state.mail?.some(m=>m.recipient===peer.id&&m.phase==='queued'))throw new HippoError('COLLAB_BUSY','临时成员仍有未完成工作或归属不同')
      return this.peers.setStatus(peer.id,'ended')
    }
    const facts=semanticFacts(input),role=string(input.role??'协作者','角色',80)
    const parent=state.peers?.find(p=>p.id===t.agentId),root=parent?.origin?.root??t.id,depth=(parent?.origin?.depth??0)+1
    const rt=t.runtime!,preset=rt.permissionPreset??t.compose?.permissionPreset??t.compose?.defaultPermissionPreset
    const policyRead=w.permission==='read'||parent?.access==='read'||Boolean(t.compose?.handoffReadOnly||rt.plan)||/read[-_ ]?only|plan/iu.test(preset??'')
    const satisfied=new Set([...rt.jobs.filter(j=>j.goal===rt.goal&&j.actor==='main'&&j.status==='succeeded').map(j=>j.id),
      ...rt.workers.filter(row=>row.goal===rt.goal&&row.status==='returned').map(row=>row.id),
      ...t.dependsOn.filter(id=>state.tasks.some(row=>row.id===id&&row.state==='completed'))])
    const decision=choose(facts,{capacity:caps.active>0&&caps.generation>0&&!r.startReason(w,t.agentId)&&depth<=(w.maxDepth??2),canDraft:!policyRead,
      worker:Boolean(rt.team)&&caps.worker>0,peer:caps.peer>0,subagent:Boolean(rt.team)&&caps.subagent>0,satisfied})
    if(input.action!=='execute')return decision
    const assignment=assignmentText(facts),key=digest(JSON.stringify([w.id,t.id,t.agentId,rt.goal,facts,role,input.to??null]))
    const prior=state.assignments?.find(a=>a.key===key&&a.task===t.id&&a.goal===rt.goal)
    if(prior)return {strategy:prior.strategy,reason:'已保存原分工回执',receipt:prior}
    if(decision.strategy==='direct')return decision
    if(w.collaboration==='manual'&&['peer','hybrid'].includes(decision.strategy)&&!input.to)throw new HippoError('MANUAL_TEAM','请由用户创建成员，或邀请现有成员')
    if(depth>(w.maxDepth??2))throw new HippoError('DELEGATION_DEPTH','已达委派深度')
    const files=facts.access==='draft'?facts.files:undefined,options=parent?.limits??rt.limits
    for(const path of facts.files){
      const write=facts.access==='draft'
      if(write&&Object.keys(rt.loop?.contract.preserved??{}).some(p=>process.platform==='win32'?p.toLowerCase()===path.toLowerCase():p===path))
        throw new HippoError('COLLAB_SCOPE','此文件受原任务的保留条件保护')
      this.store.trust.assert({category:'file',action:write?'write':'read',risk:write?'local-write':'read',path})
    }
    let recipient=input.to?this.store.peer(String(input.to) as Task['agentId']):undefined
    if(recipient&&(recipient.id===t.agentId||recipient.status!=='enabled'||recipient.project!==w.project))throw new HippoError('COLLAB_TARGET','成员不在授权范围')
    if(policyRead&&recipient?.access==='draft')throw new HippoError('COLLAB_SCOPE','只读任务只能委派给只读成员')
    const needsPeer=['peer','hybrid'].includes(decision.strategy)
    if(decision.strategy==='hybrid'&&files?.length&&(policyRead||!t.runtime!.team))throw new HippoError('WORKER_ADMISSION','隔离写入未获授权')
    if(needsPeer&&!recipient){
      recipient=state.peers?.find(p=>p.status==='enabled'&&p.id!==t.agentId&&p.name===role&&p.project===w.project&&(!policyRead||p.access==='read'))
      if(!recipient){
        if((state.peers??[]).filter(p=>p.origin?.root===root).length>=(w.maxAuto??4))throw new HippoError('CREATION_LIMIT','已达此任务的自动建员额度')
        if(decision.strategy==='hybrid' && (state.creations?.length??0)+2>(w.maxAuto??4))
          throw new HippoError('CREATION_LIMIT','当前额度无法同时建立沟通成员和隔离草稿')
        recipient=this.peers.create({name:role,requestId:'temporary-'+key,modelId:t.compose!.modelId,project:w.project,access:'read',requestLimit:options.requests,usdLimit:options.usd},t.compose!.modelLabel,{root,depth,parent:t.agentId})
      }
    }
    const rec:Assignment={key,task:t.id,goal:t.runtime!.goal,strategy:decision.strategy,assignment,created:new Date().toISOString(),state:'planned',...(recipient?{peer:recipient.id}:{})}
    this.store.commit('collaboration.planned',decision.reason,s=>(s.assignments??=[]).push(rec),t.id)
    let result:unknown
    try{
    if(needsPeer&&recipient){
      const peerText=decision.strategy==='hybrid'?assignment+'\nCoordinate the shared contract through the mailbox. A separate worker owns the listed draft edits.':assignment
      if(t.compose?.peerId)result=await this.peers.send(t.id,window,{to:recipient.id,text:peerText,kind:'request',key})
      else result=this.peers.assign(recipient,peerText,key,decision.strategy==='hybrid')
      if(decision.strategy==='hybrid'&&files?.length){
        const accepted=result
        this.store.commit('collaboration.peer-accepted',key,s=>{s.assignments!.find(a=>a.key===key)!.result=JSON.stringify({peer:accepted}).slice(0,1200)},t.id)
        result={peer:accepted,worker:await delegate(role+' · 草稿',assignment,files)}
      }
    }else if(decision.strategy==='worker'){
      if(!t.runtime!.team||policyRead&&files?.length)throw new HippoError('WORKER_ADMISSION','工作区或当前任务未授权该委派')
      result=await delegate(role,assignment,files)
    }else {
      if(!t.runtime!.team)throw new HippoError('WORKER_ADMISSION','当前任务未启用委派')
      result=await native(role,assignment,key)
    }
    }catch(e){
      this.store.commit('collaboration.failed',key,s=>{const a=s.assignments!.find(x=>x.key===key)!;a.state='failed'
        a.result=result?JSON.stringify({accepted:result,error:String(e).slice(0,400)}).slice(0,1200):String(e).slice(0,1000)},t.id)
      throw e
    }
    const current=this.store.task(t.id)
    if(current.childId!==window||current.runtime?.goal!==t.runtime!.goal||current.state!=='working'){
      this.store.commit('collaboration.superseded',key,s=>{s.assignments!.find(x=>x.key===key)!.state='superseded'},t.id)
      throw new HippoError('WINDOW_RETIRED','结果属于已停止的任务窗口')
    }
    this.store.commit('collaboration.dispatched',key,s=>{const a=s.assignments!.find(x=>x.key===key)!;a.state='dispatched';a.result=JSON.stringify(result).slice(0,1200)},t.id)
    return {...decision,key,result,delivery:'accepted',next:'Completion is delivered by the existing worker report or mailbox. Continue other independent work.'}
  }
}
