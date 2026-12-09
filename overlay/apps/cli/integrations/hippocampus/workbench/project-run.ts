import type { DesktopOptions } from './desktop-settings.ts'
/** One task driver can hand execution to a new native DSH session while an admitted tool finishes. */
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { capsule, digest, now, projectPaths, rotationCursor, safeText, stamp, type Worker } from './continuity.ts'
import {canonical} from './tool-contract.ts'
import {createWindowRuntimeContext} from './observation-controller.ts'
import {WindowOpenTiming} from './window-lifecycle.ts'
import {circuitFor,sameCandidateFingerprint,validFingerprint,type WindowTrigger,type RecoverabilityFingerprint} from './window-snapshot.ts'
import type {WindowBlock} from './window-policy.ts'
import type {ComposerInputs} from './composer-input.ts'
import type {SessionEvent,UserMessage} from '@deepseek-ai/dsh-session'
import {collectWindowFacts} from './project-tools.ts'
import {requireHandoffSize,workingContext,windowWorkingText} from './working-context.ts'
import {projectMail} from './cognitive-projection.ts'
import type { WindowDecision } from './window-policy.ts'
import { canonicalMutationPath, stageWorkerChanges, writeMutationManifest, readMutationManifestPage } from './task-stage.ts'
import { utf8 } from './composition-files.ts'
import { draftChanges, integrateDraft, prepareDraft, workerFiles } from './worker-draft.ts'
import type { ParallelAgents } from './parallel.ts'
import { ExperienceLibrary } from './experience.ts'
import { valueSource } from './value-evidence.ts'
import { blocked, continuationContext, decide, owns, startLoop, transition } from './execution-loop.ts'
import { unresolvedEffects, verifyDelivery } from './task-verification.ts'
import { runtimeContext } from './runtime-context.ts'
import { Operations,lookupPendingOperations } from './operations.ts'
import { pendingTools } from './tool-contract.ts'
import { pendingGeneration,pendingFileWrites,type GenerationHandoff } from './request-contract.ts'
import type { CandidateCapabilities, ExecutionWindow, ExecutionWindows, WindowRequest, WindowResult } from './execution-window.ts'
import {ownerWindowMessageId} from './execution-window.ts'
import { HippoError, Store, type Message, type Task, type TaskId } from './state.ts'

type OwnedWindow={id:string;generation:number;goal:number}
export type WindowLifecycle={phase:'CLOSED'}|({phase:'OPENING'|'ACTIVE'|'DRAINING'}&OwnedWindow)

function bindWindowInputs(f:RecoverabilityFingerprint,inputs:Awaited<ReturnType<typeof verifyWindowAttachments>>):RecoverabilityFingerprint{
  const verified=f.verifiedAttachments.map(item=>({...item,authorized:item.authorized&&
    inputs.verifiedAttachments.some(a=>a.id===item.id&&a.sha256===item.sha256)}))
  const unproven=inputs.verifiedAttachments.filter(item=>!verified.some(a=>a.id===item.id&&a.authorized)).map(a=>a.id)
  return {...f,verifiedAttachments:verified,missingAttachments:[...new Set([...f.missingAttachments,...inputs.missingAttachments,...unproven])]}
}

type WindowInputs=Awaited<ReturnType<typeof verifyWindowAttachments>>

function verifiedCandidate(candidate:CandidateCapabilities|undefined,window:Pick<OwnedWindow,'id'|'generation'>,inputs:WindowInputs){
  if(!candidate||inputs.missingAttachments.length)return false
  const f=bindWindowInputs(candidate.fingerprint,inputs)
  return f.candidateWindowId===window.id&&f.candidateGeneration===window.generation&&validFingerprint(f,false)
}

/** Re-read content-addressed bytes and their current task authorization on both sides of transfer. */
export async function verifyWindowAttachments(store:Store,id:TaskId,inputs:ComposerInputs|undefined,signal?:AbortSignal) {
  const verifiedAttachments:RecoverabilityFingerprint['verifiedAttachments'][number][]=[],missingAttachments:string[]=[]
  const selected=()=>store.task(id).messages.filter(m=>m.from==='user'&&!m.mailId&&!m.senderId&&m.delivery!=='rejected').flatMap(m=>m.attachments??[])
  const original=selected()
  for(const item of original){
    if(item.kind==='folder')continue
    const ref=item.kind==='file'?item.file:item.image
    if(item.kind!=='file'||!inputs){missingAttachments.push(String(ref.attachmentId));continue}
    try{
      const use={category:'artifact' as const,action:'read' as const,risk:'read' as const,path:item.name}
      store.trust.assert(use)
      const bytes=(await inputs.transfer(item,signal)).bytes,sha=digest(bytes)
      store.trust.assert(use)
      if('sha256:'+sha!==ref.attachmentId||bytes.length!==ref.bytes)throw Error('ATTACHMENT_DIGEST')
      if(!verifiedAttachments.some(a=>a.id===ref.attachmentId))verifiedAttachments.push({id:ref.attachmentId,sha256:sha,authorized:true})
    }catch(error){signal?.throwIfAborted();missingAttachments.push(String(ref.attachmentId))}
  }
  if(canonical(original)!==canonical(selected()))missingAttachments.push('selection-changed')
  return {verifiedAttachments,missingAttachments:[...new Set(missingAttachments)]}
}

const configEvents=new Set(['model/selection','permission/preset','plan/mode','sandbox/mode','approval/policy','session/end-seed','subagent/catalog','subagent/descriptor','subagent/model-selection-policy'])
/** Reconcile a never-activated candidate against its own native log before publishing the retirement in SQLite. */
export async function archiveAbandonedOpening(store:Store,taskId:TaskId,window:OwnedWindow,inspect:ExecutionWindows['inspectSession']) {
  let events:readonly SessionEvent[]=[]
  const unknown:string[]=[],inputRefs:string[]=[],transferred=new Set<string>(),signed=new Set<string>()
  try{
    if(!inspect)throw Error('SESSION_INSPECTION_UNAVAILABLE')
    events=await inspect(window.id)
  }catch{unknown.push('session:'+window.id)}
  const row=store.task(taskId),rt=row.runtime!,turns=new Set<number>(),steps=new Set<string>()
  const owners=row.messages.filter(m=>m.from==='user'&&!m.mailId&&!m.senderId&&m.delivery!=='rejected'&&m.requestId)
  const goalOwner=owners.at(-1-Math.max(0,rt.goal-window.goal))
  const seenNative=new Map<string,string>()
  const input=(msg:UserMessage)=>{
    if(signed.has(msg.id))return
    if(msg.source.kind==='agent-message'&&store.snapshot().mail?.some(m=>m.recipient===row.agentId&&m.id===msg.id))return
    const content=canonical(msg.content),previous=seenNative.get(msg.id)
    if(previous===content)return
    seenNative.set(msg.id,content)
    if(previous||msg.source.kind!=='user'||!msg.content.length){
      inputRefs.push('input:'+msg.id);return
    }
    const bound=owners.find(m=>!transferred.has(m.requestId!)&&ownerWindowMessageId(taskId,window.id,m.requestId!,msg.content)===msg.id)
    if(bound){transferred.add(bound.requestId!);return}
    const block=msg.content[0]
    if(msg.id.startsWith('hippo-owner-')||msg.content.length!==1||block?.type!=='text'){inputRefs.push('input:'+msg.id);return}
    const text=block.text,ref='input-sha256:'+digest(text)
    const matches=owners.filter(m=>m.text===text&&!m.attachments?.length&&!m.attachmentText?.length&&!m.chatOperation&&!m.objective)
    const exact=matches.find(m=>m.requestId===String(msg.id))
    const resend=rt.heldDecision?.blockedWindowId===window.id&&rt.goal>window.goal&&rt.heldDecision.reconcileRef?.split(',').includes(ref)
    const repeated=resend?owners.slice(-(rt.goal-window.goal)).find(m=>matches.includes(m)&&m.delivery==='pending'&&!transferred.has(m.requestId!)):undefined
    const copy=exact??repeated??(matches.length===1&&matches[0]===goalOwner&&goalOwner?.delivery!=='sent'?goalOwner:undefined)
    if(copy?.requestId&&!transferred.has(copy.requestId))transferred.add(copy.requestId)
    else inputRefs.push(ref)
  }
  for(let i=0;i<events.length;i++){
    const event=events[i]!
    switch(event.type){
      case 'hippocampus/window':{
        if(event.data.window!==window.id||event.data.task!==taskId||event.data.generation!==window.generation){unknown.push('binding:'+event.seq);break}
        if(event.data.digest){
          const next=events[i+1],msg=next?.type==='agent/inbox/spliced'?next.data.inserted[0]:undefined
          const block=msg?.content[0]
          if(msg&&msg.content.length===1&&block?.type==='text'&&digest(block.text)===event.data.digest)signed.add(msg.id)
          else unknown.push('handoff:'+event.seq)
        }
        break
      }
      case 'agent-preset/selected':if(event.data.agentPreset!==rt.preset)unknown.push('preset:'+event.seq);break
      case 'user/message':input(event.data);break
      case 'agent/inbox/spliced':for(const msg of event.data.inserted)input(msg);break
      case 'turn/start':turns.add(event.data.turn);break
      case 'turn/end':{
        if(!turns.delete(event.data.turn)||event.data.reason.kind!=='completed'||!rt.charges.some(c=>
          c.window===window.id&&c.state==='observed'&&c.attempt?.sessionId===window.id&&c.attempt.generation===window.generation&&c.attempt.turn===event.data.turn))
          unknown.push('turn:'+event.data.turn)
        break
      }
      case 'step/start':steps.add(event.data.turn+'/'+event.data.step);break
      case 'step/end':steps.delete(event.data.turn+'/'+event.data.step);break
      case 'assistant/attempt':case 'assistant/message':{
        const charge=rt.charges.find(c=>c.window===window.id&&c.state==='observed'&&c.attempt?.sessionId===window.id&&
          c.attempt.generation===window.generation&&c.attempt.turn===event.data.turn&&c.attempt.step===event.data.step)
        if(!charge||event.type==='assistant/message'&&event.data.interrupted)unknown.push('model:'+event.seq)
        break
      }
      case 'tool/call':case 'tool/result':{
        const id=event.type==='tool/call'?event.data.callId:event.data.message.toolCallId
        const op=rt.toolOperations?.find(o=>o.task===taskId&&o.goal===window.goal&&o.calls.some(c=>
          c.session===window.id&&c.window===window.id&&c.generation===window.generation&&c.turn===event.data.turn&&c.step===event.data.step&&c.callId===id))
        const job=rt.jobs.find(j=>j.window===window.id&&j.id===(op?.id??id))
        if(!op||!['CONFIRMED','REJECTED','FAILED'].includes(op.phase)||event.type==='tool/call'&&event.data.name!==op.name||
          op.phase==='CONFIRMED'&&!job||job&&['running','unknown'].includes(job.status))unknown.push('tool:'+id)
        break
      }
      default:if(!configEvents.has(event.type))unknown.push(event.type+':'+event.seq)
    }
  }
  unknown.push(...[...turns].map(t=>'turn:'+t),...[...steps].map(s=>'step:'+s))
  store.change(taskId,'window.abandoned','已隔离未激活的 DSH 会话',(r,t)=>{
    let entry=r.windows.find(w=>w.id===window.id)
    if(!entry){entry={...window,trigger:'abandoned-opening',start:now(),reason:'候选会话未激活',cursor:r.jobs.length};r.windows.push(entry)}
    if(inputRefs.length)entry.untransferredInput=true
    else delete entry.untransferredInput
    if(goalOwner?.requestId&&goalOwner.delivery==='interrupted')transferred.add(goalOwner.requestId)
    for(const m of t.messages)if(m.requestId&&transferred.has(m.requestId))m.delivery='pending'
    if(r.loop?.window===window.id)r.loop.window=null
    if(r.heldDecision?.reasonCode!=='ATTACHMENT_UNRECOVERABLE')r.pendingWindow??='恢复时使用新 DSH 会话'
    if((unknown.length||inputRefs.length)&&r.heldDecision?.reasonCode!=='WINDOW_RETIRE_UNCONFIRMED'){
      const reason=unknown.length?'未激活会话仍有未核定的执行结果':'请重新发送无法核对的原始输入'
      const refs=[...new Set([...unknown,...inputRefs])]
      r.heldDecision={action:'hold',reason,reasonCode:unknown.length?'WINDOW_OPENING_UNKNOWN':'WINDOW_UNTRANSFERRED_INPUT',
        recoveryClass:unknown.length?'reconcile-required':'user-action-required',requiredUserAction:reason,
        blockedWindowId:window.id,generation:window.generation,blockedGeneration:window.generation,reconcileRef:refs.join(',')}
      r.loop!.verification={status:'UNKNOWN',refs,conditions:[{key:'effects',status:'UNKNOWN',reason,refs}]}
      blocked(t,'BLOCKED',reason);r.loop!.resumable=true
    }
  })
  return {unknown:[...new Set(unknown)],inputRefs:[...new Set(inputRefs)]}
}

function candidate(result: WindowResult) {
  if (result.end.error) throw new HippoError(result.end.error.code||'TURN_FAILED',result.end.error.message)
  if (result.end.kind !== 'completed') throw new HippoError('TURN_INCOMPLETE', 'DSH 本轮结束状态为 ' + (result.end.kind === 'unknown' ? '未知' : result.end.kind))
  return result.candidate
}
export class ProjectRun {
  private static integrations=new Map<string,Promise<string>>()
  private readonly owner=randomUUID()
  private current = ''
  private retire: (() => void) | undefined
  private lifecycle:WindowLifecycle={phase:'CLOSED'}
  private openingTiming:WindowOpenTiming|undefined
  private revokedAt:number|undefined
  private previousDrain:{generation:number;ms:number;revokedAt:number}|undefined
  private revocation:AbortSignal|undefined
  private wake:(()=>void)|undefined
  private nextTrigger:WindowTrigger|undefined
  private supersededGeneration:Extract<GenerationHandoff,{kind:'owner'}>|undefined
  private preparedRecovery:OwnedWindow|undefined
  get windowLifecycle():Readonly<WindowLifecycle>{return {...this.lifecycle}}
  setPlan: ((enabled:boolean) => void) | undefined
  private input: ((m: Message) => void) | undefined
  private offerMail: (() => void) | undefined
  signalMail() { this.offerMail?.() }
  private closing=false
  private workers = new Map<string, AbortController>()
  private completions = new Map<string, Promise<string>>()
  private inbox = new Map<string, () => void>()
  constructor(private store: Store, private windows: ExecutionWindows, private library: ExperienceLibrary, private operations: Operations,
    private id: TaskId, private cwd: string, private home: string, private signal: AbortSignal,
    private python: string, private desktop?: DesktopOptions, private peers?: ParallelAgents, private rollback = false, private rollbackRequests = false,
    private inputs?:ComposerInputs) {}
  answerInteraction(id: string, body: Record<string, unknown>) { this.windows.answerInteraction(id, body) }
  private row() { return this.store.task(this.id) }
  private peerOwns(t:ReturnType<Store['task']>){
    if(!t.compose?.peerId)return true
    const peer=this.store.peer(t.agentId)
    return peer.status==='enabled' && peer.taskId===t.id
  }
  deliver(input: Message) {
    const row=this.row()
    // A follow-up saved after settlement belongs to the next Host run, even while cognition is saving.
    if (this.closing || !owns(row,this.owner,row.agentId)) return
    // Explicitly bind previous worker results to the old intent even if their HTTP response arrives later.
    for (const abort of this.workers.values()) abort.abort('用户更新了任务目标')
    if(this.lifecycle.phase==='DRAINING')return
    if (this.lifecycle.phase==='OPENING'||this.lifecycle.phase==='ACTIVE') {
      if(this.lifecycle.phase==='ACTIVE'){
        const old=this.lifecycle,rt=row.runtime!
        const ownerInputs=row.messages.filter(m=>m.from==='user'&&!m.mailId&&!m.senderId&&m.delivery!=='rejected')
        const prior=ownerInputs[old.goal-1],latest=ownerInputs.at(-1)
        const active=rt.charges.findLast(c=>c.actor==='main' && c.window===old.id && c.goal===old.goal && c.state==='reserved' &&
          c.attempt?.stage==='dispatched' && c.attempt.actor==='main' && !c.attempt.auxiliary && c.attempt.generation===old.generation)
        if(active?.attempt?.requestId && active.attempt.dispatchedAt && active.attempt.dispatchedAt<=input.time &&
            input.requestId && latest?.requestId===input.requestId && latest.delivery==='pending' && prior?.requestId &&
            prior.requestId!==input.requestId && ownerInputs.length===rt.goal && rt.goal>old.goal){
          this.supersededGeneration={kind:'owner',window:old.id,generation:old.generation,goal:old.goal,
            chargeId:active.id,logical:active.attempt.requestId,nextGoal:rt.goal,inputId:input.requestId}
        }
      }
      this.requestRotation('模型请求途中收到新要求，旧回复失去执行权','user')
      return
    }
    this.input?.(input)
  }
  private async preflightCandidate(request:WindowRequest,inputs:WindowInputs):Promise<{canOpen:boolean;evidence?:CandidateCapabilities}>{
    // Native DSH observes its live route, tools and attachment permissions twice on the new session.
    if(!this.windows.prepareCandidate)return {canOpen:!inputs.missingAttachments.length&&
      (!inputs.verifiedAttachments.length||!!this.windows.verifyCandidateAttachments)}
    try{
      const evidence=await this.windows.prepareCandidate(request)
      const {windowId:id,generation}=request.identity
      return {canOpen:verifiedCandidate(evidence,{id,generation},inputs),evidence}
    }catch{request.revoked.throwIfAborted()}
    return {canOpen:false}
  }
  async manualRotate(){
    this.signal.throwIfAborted()
    const before=this.lifecycle
    if(before.phase!=='ACTIVE')throw new HippoError('WINDOW_UNCHANGED','当前没有可交接的活动窗口')
    const attachments=await verifyWindowAttachments(this.store,this.id,this.inputs,this.signal)
    if(attachments.missingAttachments.length)throw new HippoError('ATTACHMENT_UNRECOVERABLE','换窗前无法核验附件，请重新上传原文件')
    const rt=this.row().runtime!,next={id:randomUUID(),goal:rt.goal,generation:rt.loop!.generation+1}
    const req=this.request(next.id,false,'main',this.signal,this.signal,()=>false)
    req.identity.generation=next.generation
    if(!(await this.preflightCandidate(req,attachments)).canOpen)
      throw new HippoError('WINDOW_CANDIDATE_UNATTESTED',attachments.verifiedAttachments.length
        ?'执行器无法在建窗前核验附件读取权限，当前会话可继续使用':'执行器未能核验候选路由和权限，当前会话可继续使用')
    if(this.lifecycle!==before||this.row().runtime!.goal!==next.goal)throw new HippoError('WINDOW_UNCHANGED','核验期间当前窗口已变化')
    this.requestRotation('用户要求换窗','manual')
    this.preparedRecovery=next
  }
  rotate(reason:string,decision:WindowDecision) {
    this.requestRotation(reason,decision.reasonCode?.startsWith('HARD_OVERFLOW_')?'hard-overflow':'economic',decision)
  }
  private hold(window:OwnedWindow,reasonCode:string,requiredUserAction:string,reconcileRef?:string,manifestRef?:WindowBlock['manifestRef'],unresolved?:string[]){
    if(this.openingTiming)this.openingTiming.blocked=true
    const recoveryClass=reasonCode.includes('ATTACHMENT')||reasonCode.includes('INPUT')||reasonCode.includes('CIRCUIT')?'user-action-required':'reconcile-required'
    const decision:WindowBlock={action:'hold',reason:requiredUserAction,reasonCode,recoveryClass,blockedWindowId:window.id,generation:window.generation,blockedGeneration:window.generation,requiredUserAction,...(reconcileRef?{reconcileRef}:{}),...(manifestRef?{manifestRef}:{})}
    this.store.change(this.id,'window.blocked',reasonCode,(r,t)=>{
      if(r.heldDecision?.reasonCode!=='WINDOW_RETIRE_UNCONFIRMED')r.heldDecision=decision
      if(reasonCode==='ATTACHMENT_UNRECOVERABLE'){delete r.pendingWindow;delete r.pendingDecision}
      if(unresolved?.length)r.loop!.verification={status:'UNKNOWN',refs:unresolved,conditions:[{key:'effects',status:'UNKNOWN',reason:requiredUserAction,refs:unresolved}]}
      blocked(t,'BLOCKED',requiredUserAction);r.loop!.resumable=true
    })
  }
  private revoke(){
    const old=this.lifecycle
    if(old.phase==='CLOSED'||old.phase==='DRAINING')return
    if(old.phase==='ACTIVE')this.revokedAt=performance.now()
    this.lifecycle={...old,phase:'DRAINING'}
    this.input=undefined
    this.current=''
    try{
      this.retire?.()
      if(!this.revocation?.aborted)throw Error('Old window still holds its write lease')
    }catch{
      this.hold(old,'WINDOW_RETIRE_UNCONFIRMED','旧窗口写权限未确认撤销，请核对原会话执行权','session:'+old.id)
    }finally{this.wake?.()}
  }
  private requestRotation(reason:string,trigger:WindowTrigger,decision?:WindowDecision){
    this.signal.throwIfAborted()
    const t = this.row(), rt = t.runtime!
    const progress = rotationCursor(rt)
    if(this.lifecycle.phase==='DRAINING')return
    if(trigger!=='user'&&(rt.pendingWindow||rt.lastRotation===progress&&trigger!=='hard-overflow'))throw new HippoError('WINDOW_UNCHANGED','本进度点已登记过换窗')
    const waitForReceipt=trigger==='manual' && this.lifecycle.phase==='ACTIVE' && this.awaitingModelReceipt(this.lifecycle.id)
    this.nextTrigger=trigger
    this.store.change(this.id,'window.requested',waitForReceipt?'已登记换窗，收到当前模型回执后继续':reason,r => {
      r.pendingWindow ??= reason; r.lastRotation = progress
      if (r.objective?.phase === 'active') r.objective.phase = 'paused'
      if (decision) r.pendingDecision=decision
      else if(trigger==='user')delete r.pendingDecision
    })
    if(!waitForReceipt)this.revoke()
  }
  private awaitingModelReceipt(window:string) {
    return this.row().runtime!.charges.some(c=>c.window===window && c.state==='reserved' && c.attempt?.stage==='dispatched')
  }
  static assignment(role: string, goal: string, revision: number, files: unknown, model?: string): Worker {
    if (!role.trim() || !goal.trim() || role.length > 100 || goal.length > 4000) throw new HippoError('WORKER_ADMISSION','请输入协作者名称和子任务')
    return {id:'worker-' + randomUUID(),window:randomUUID(),role:role.trim(),assignment:goal.trim(),goal:revision,
      status:'working',start:now(),pending:true,files:workerFiles(files),mergePending:[],...(model ? {model} : {}),messages:[]}
  }
  signalWorker(id: string) { this.inbox.get(id)?.(); this.startQueued() }
  cancelWorker(id: string, pause=false) { this.workers.get(id)?.abort(pause?'desktop-worker-paused':'用户停止了协作者') }
  private async delegate(role: string, goal: string, signal: AbortSignal, files?: string[], delivery?:'receipt') {
    signal.throwIfAborted()
    ProjectRun.assertWorkerWrites(this.store,this.row(),this.cwd,this.home)
    const rt = this.row().runtime!
    if (!rt.team || !this.store.resources && rt.workers.filter(w => w.status === 'working').length >= 3) throw new HippoError('WORKER_ADMISSION','目前无法分派更多协作者')
    if (this.peers && files?.length && this.store.peer(this.row().agentId).access==='read') throw new Error('该 Agent 仅获准读取项目')
    const prior=rt.workers.find(w=>w.source==='lead'&&w.goal===rt.goal&&w.assignment===goal.trim()&&JSON.stringify(w.files??[])===JSON.stringify(files??[]))
    if(this.store.workspacePolicy&&prior)return JSON.stringify({worker:prior.id,state:prior.status,result:prior.result})
    const row = ProjectRun.assignment(role,goal,rt.goal,files)
    this.store.commit('worker.started','已分派给 '+row.role,s=>{
      const task=s.tasks.find(t=>t.id===this.id)!,parent=s.peers?.find(p=>p.id===task.agentId)
      this.store.creation(s,row.id,this.id,'worker',(parent?.origin?.depth??0)+1)
      task.runtime!.workers.push({...row,source:'lead',...(delivery==='receipt'?{reported:false}:{})})
    },this.id)
    if(delivery==='receipt'){
      this.startQueued()
      const accepted=this.row().runtime!.workers.find(w=>w.id===row.id)!
      return JSON.stringify({worker:accepted.id,goal:accepted.goal,state:accepted.status,delivery:'accepted'})
    }
    return this.startWorker(row.id,signal)
  }
  startQueued() {
    if(this.closing||this.signal.aborted||this.lifecycle.phase==='DRAINING'||this.lifecycle.phase==='OPENING'||this.row().runtime?.heldDecision?.blockedWindowId)return
    for (const w of this.row().runtime!.workers) {
      if (w.status === 'working' && w.pending && !this.completions.has(w.id)) {
        try{ProjectRun.assertWorkerWrites(this.store,this.row(),this.cwd,this.home)}catch(error){
          if(!(error instanceof HippoError)||error.code!=='WORKSPACE_RECONCILE_REQUIRED')throw error
          const r=this.row().runtime!,l=r.loop!
          this.hold({id:l.window??this.row().childId??this.id,generation:l.generation,goal:l.contract.goal},'WINDOW_UNRESOLVED_EFFECT',error.message)
          this.revoke();return
        }
        void this.startWorker(w.id,this.signal)
      }
    }
  }
  private startWorker(id: string, signal: AbortSignal) {
    const running = this.completions.get(id)
    if (running) return running
    const controller = new AbortController()
    this.workers.set(id,controller)
    const work = this.runWorker(id,AbortSignal.any([this.signal,signal,controller.signal])).finally(() => {
      this.inbox.delete(id); this.workers.delete(id); this.completions.delete(id)
      this.startQueued()
    })
    this.completions.set(id,work)
    return work
  }
  private async runWorker(id: string, stopped: AbortSignal) {
    const task = this.row(), rt = task.runtime!, w = rt.workers.find(item => item.id === id)!
    const mutate = (type: string, change: (worker: Worker) => void) => this.store.change(this.id,'worker.' + type,w.role,r => change(r.workers.find(item => item.id === id)!))
    const active = () => !stopped.aborted && this.peerOwns(this.row()) && this.row().runtime!.goal === w.goal && this.row().runtime!.workers.find(item => item.id === id)?.status === 'working'
    const root = join(this.home,'tasks',this.id,'workers',id)
    const resumed = Boolean(w.messages?.some(m => m.delivery === 'sent') || w.continued)
    mutate('activated',item => { item.pending = false })
    let session: ExecutionWindow | undefined
    const context=createWindowRuntimeContext(w.window,rt.loop!.generation)
    try {
      if(this.store.resources&&w.source==='lead'){
        const state=this.store.resources.summary()
        if(state.slots.filter(s=>s.held&&['peer','worker','subagent'].includes(String(s.kind))).length>=state.limits.active){
          mutate('paused',item=>{item.status='paused';item.pending=false})
          return JSON.stringify({worker:id,state:'paused',reason:'全局执行槽已满。当前任务已保存，可在资源释放后恢复'})
        }
      }
      if(this.store.resources)await this.store.resources.wait('worker','worker/'+id,this.store.workspacePolicy!.id,this.id,id,stopped,2)
      const directory = w.files?.length ? resumed || existsSync(join(root,'original.json')) ? join(root,'draft') : await prepareDraft(root,this.cwd,w.files) : this.cwd
      if (!active()) throw new Error('旧目标已失效')
      ProjectRun.assertWorkerWrites(this.store,this.row(),this.cwd,this.home)
      const options = this.request(w.window,resumed,id,stopped,stopped,active,directory,w.model)
      options.context=context
      const publish = (m: Omit<Message,'time'>) => mutate('message',item => {
        const messages = item.messages ??= []
        const call = m.toolCallId && m.output !== undefined && messages.findLast(msg => msg.toolCallId === m.toolCallId)
        if (call) Object.assign(call,m)
        else messages.push({...m,time:now()})
      })
      session = await this.windows.open(options,publish)
      if (!resumed) {
        session.send({text:workingContext(this.store,this.row(),{worker:w}),workingContext:true})
        mutate('assigned',item => (item.messages ??= []).unshift({from:'user',text:item.assignment,time:now(),delivery:'sent'}))
      }
      let delivered = 0
      const sendPending = () => {
        if (!active()) return
        const pending = this.row().runtime!.workers.find(item => item.id === id)!.messages?.filter(m => m.delivery === 'pending') ?? []
        for (const msg of pending) { session!.send(msg); delivered++ }
        if (pending.length) mutate('steered',item => { for (const msg of item.messages!) if (msg.delivery === 'pending') msg.delivery = 'sent' })
      }
      this.inbox.set(id,sendPending)
      sendPending()
      for (;;) {
        await session.whenIdle()
        if (!active()) throw new Error('子任务已失效')
        const atIdle = delivered, result = session.result(), answer = candidate(result)
        await session.flush()
        if (!active()) throw new Error('子任务已失效')
        // A message may arrive while the previous idle history is flushing.
        if (delivered !== atIdle) continue
        const refs = result.toolJobRefs
        mutate('returned',item => Object.assign(item,{result:safeText(answer,6000),status:'returned',end:now()}))
        return JSON.stringify({worker:id,goalRevision:w.goal,report:safeText(answer,6000),evidence:refs,files:w.files,owner:'main'})
      }
    } catch (error) {
      if(stopped.reason==='desktop-worker-paused' && this.row().runtime!.goal===w.goal)return JSON.stringify({worker:id,state:'paused'})
      const state = this.row().runtime!.goal !== w.goal ? 'stale' : stopped.aborted ? 'canceled' : 'failed'
      mutate(state,item => Object.assign(item,{result:safeText(String(error)),status:state,end:now()}))
      return JSON.stringify({worker:id,state,error:safeText(String(error))})
    } finally { try{await session?.close()}finally{
      this.diagnostic('window.observation',{window:w.window,...context.metrics()});context.close();this.store.resources?.release('worker/'+id)
    } }
  }
  static integrate(store: Store, taskId: TaskId, home: string, project: string, id: string) {
    ProjectRun.assertWorkerWrites(store,store.task(taskId),project,home)
    const path=resolve(project), key=process.platform==='win32' ? path.toLowerCase() : path
    const prior=this.integrations.get(key)
    const next=(prior ? prior.catch(()=>{}) : Promise.resolve()).then(()=>this.applyWorker(store,taskId,home,project,id))
    this.integrations.set(key,next)
    const release=()=>{ if (this.integrations.get(key)===next) this.integrations.delete(key) }
    void next.then(release,release)
    return next
  }
  static assertWorkerWrites(store:Store,task:Task,cwd:string,home:string,destinations?:readonly string[]){
    const rt=task.runtime
    if(!rt?.loop)return
    const facts=collectWindowFacts(store,task.id,cwd,home,rt.loop.window??task.childId??'',rt.loop.generation,()=>'unknown')
    if(facts.blockers.workspaceMutationUnknown)
      throw new HippoError('WORKSPACE_RECONCILE_REQUIRED','请先确认现有工作区操作，再启动协作或合入文件')
    const location=task.compose?.strategy==='shared'?'shared-stage':'cwd'
    if(facts.mutations.driftItems.some(m=>m.location===location&&destinations?.some(path=>canonicalMutationPath(path)===m.canonicalKey)))
      throw new HippoError('HANDOFF_DRIFT_NO_CAS','草稿目标存在未解决的交接差异，请先只读核对原操作')
  }
  private static async applyWorker(store: Store, taskId: TaskId, home: string, project: string, id: string) {
    const current = () => {
      const task=store.task(taskId), rt=task.runtime!, worker=rt.workers.find(w => w.id===id)
      return !['canceled','cancelling','interrupted'].includes(task.state) && worker?.status === 'returned' && worker.goal === rt.goal && Boolean(worker.files?.length)
    }
    if (!current()) throw new HippoError('WORKER_STALE','此草稿不属于当前目标或尚未交回')
    const worker = store.task(taskId).runtime!.workers.find(w => w.id === id)!
    if (worker.merged) return '已合入'
    ProjectRun.assertWorkerWrites(store,store.task(taskId),project,home,worker.files)
    const row=store.task(taskId),root=join(home,'tasks',taskId,'workers',id)
    let changed:string[]=[],uncertain:string[]=[],stageDigest:string|undefined
    const prior=worker.mergePending
    const beforeWrite=(paths:string[],alreadyAtTarget:string[])=>{
      ProjectRun.assertWorkerWrites(store,store.task(taskId),project,home,[...paths,...alreadyAtTarget])
      // Legacy workers lack a pre-write journal. On retry an already-matching target cannot establish authorship.
      uncertain=(prior??alreadyAtTarget).filter(path=>!paths.includes(path))
      if(paths.length){
        store.change(taskId,'worker.integrating','已登记待合入文件',r=>{
          r.workers.find(w=>w.id===id)!.mergePending=[...uncertain,...paths]
          delete r.accepted
        })
      }
    }
    if(row.compose?.strategy==='shared'){
      const proposed=(await draftChanges(root,worker.files!)).map(({path,before,after})=>({path,base:before?digest(before):null,text:utf8(after)}))
      if(!current())throw new HippoError('WORKER_STALE','任务已过期')
      changed=stageWorkerChanges(home,row,proposed,beforeWrite,sha=>{stageDigest=sha})
    }else changed=await integrateDraft(root,project,worker.files!,current,beforeWrite)
    store.change(taskId,'worker.integrated','已合入 ' + changed.join('、'),r => {
      Object.assign(r.workers.find(w => w.id === id)!,{merged:true,mergedFiles:changed,mergePending:uncertain})
      if(stageDigest)r.sharedStageDigest=stageDigest
      if(changed.length||uncertain.length)delete r.accepted
    })
    return JSON.stringify({worker:id,files:changed,...(uncertain.length?{uncertainFiles:uncertain}:{})})
  }
  private request(id: string, resume: boolean, actor: string, signal: AbortSignal, revoked: AbortSignal,
    current: () => boolean, cwd = this.cwd, model?: string): WindowRequest {
    const row = this.row(), rt = row.runtime!, main = actor === 'main'
    return {
      identity: {taskId: row.id, agentId: row.agentId, windowId: id, actor, generation: rt.loop!.generation},
      projectMail:mail=>{
        const task=this.row(),bound=this.store.inbox(task.id).find(m=>m.id===mail.id&&m.targetWindow===id&&m.recipient===task.agentId)
        if(!main||!current()||!bound)throw Error('当前窗口没有这份收件')
        return projectMail(this.store,task,task.agentId,bound)
      },
      contextGeneration: main ? (resume ? Math.max(1, rt.windows.findIndex(w => w.id === id) + 1) : rt.windows.length + 1) : 1,
      resume, cwd, model, signal, revoked, current,
      delegate: (role, goal, abort, files, delivery) => {
        if(!current())throw new HippoError('WINDOW_RETIRED','当前窗口无权分派协作')
        return this.delegate(role, goal, abort, files, delivery)
      },
      integrate: worker => {
        if(!current())throw new HippoError('WINDOW_RETIRED','当前窗口无权合入文件')
        return ProjectRun.integrate(this.store, this.id, this.home, this.cwd, worker)
      },
      inference: active => {
        // Close the old execution lease after the send has a receipt and before DSH can act on its result.
        if(!active && main && this.nextTrigger==='manual' && this.lifecycle.phase==='ACTIVE' &&
          this.lifecycle.id===id && !this.awaitingModelReceipt(id))this.revoke()
      },
      rotate: decision => {
        if(!current())throw new HippoError('WINDOW_RETIRED','当前窗口已撤权')
        this.rotate(decision.reason, decision)
      },
      mode: active => { if (main && current()) this.store.change(this.id,'agent.mode','DSH 已切换模式',r => { r.plan=active }) },
      received: this.peers ? messageId => {
        const mail = this.store.inbox(this.id).find(m => m.id === messageId && m.targetWindow === id)
        if (mail) this.peers!.received(mail, id)
      } : undefined,
    }
  }
  private mailbox() {
    const row=this.row(), received=row.messages.filter(m=>m.mailId)
    const mail=(this.store.snapshot().mail??[]).filter(m=>m.recipient===row.agentId)
    const firstPending=mail.find(m=>m.phase==='queued')
    return {agentId:row.agentId,contiguous:firstPending?firstPending.seq-1:mail.at(-1)?.seq??0,pending:this.store.inbox(this.id).map(m=>m.id),recent:received.slice(-8).map(m=>({id:m.mailId!,from:m.senderId!,text:safeText(m.text,300)}))}
  }
  private diagnostic(kind:string,data:Record<string,unknown>){
    try{this.store.commit(kind,JSON.stringify({task:this.id,...data}),()=>{})}
    catch{process.emitWarning('Hippo window telemetry unavailable',{code:'HIPPO_TELEMETRY'})}
  }
  private async timedPython<T>(action:'handoff'|'cognitive.window',window:string,inputBytes:number,call:()=>Promise<T>,outputBytes:(value:T)=>number){
    const start=performance.now()
    let bytes=0,completed=false
    try{const result=await call();bytes=outputBytes(result);completed=true;return result}
    finally{this.diagnostic('window.python',{action,window,...(action==='handoff'
      ?{handoffInputJsonBytes:inputBytes,returnedRequestJsonBytes:bytes}:{capabilityInputJsonBytes:inputBytes,compiledContextUtf8Bytes:bytes}),
      completed,elapsedMs:Math.round(performance.now()-start)})}
  }
  private async drainWindow(window:OwnedWindow,session:ExecutionWindow,cleanup:()=>void){
    const close=async()=>{
      try{
        await session.whenIdle();await session.flush()
        if(!session.saveTranscript)throw new HippoError('WINDOW_TRANSCRIPT_MISSING','该执行器无法封存排空后的会话记录')
        session.saveTranscript()
        const path=join(this.home,'tasks',this.id,'windows',window.id+'.transcript.jsonl')
        if(!existsSync(path))throw new HippoError('WINDOW_TRANSCRIPT_MISSING','旧窗口记录尚未保存')
      }finally{try{await session.close()}finally{cleanup()}}
      this.store.change(this.id,'window.transcript','旧窗口会话记录已保存',r=>{
        const entry=r.windows.find(w=>w.id===window.id)
        if(entry)entry.transcript=true
      })
    }
    const wait=close(),deadline=this.row().runtime!.loop!.deadline
    const timeout=AbortSignal.timeout(Math.max(1,Math.min(2_147_483_647,deadline-Date.now())))
    const stopped=AbortSignal.any([this.signal,timeout])
    let cancel=()=>{}
    try{
      await Promise.race([wait,new Promise<never>((_,reject)=>{
        cancel=()=>reject(new Error('旧窗口排空未确认'))
        if(stopped.aborted)cancel();else stopped.addEventListener('abort',cancel,{once:true})
      })])
    }catch{return false}
    finally{stopped.removeEventListener('abort',cancel)}
    return true
  }
  private async window(note: string, legacy: string) {
    const task=this.row(),rt=task.runtime!,rotate=rt.pendingWindow
    const goal=rt.loop!.contract.goal
    const goalCurrent=()=>this.row().runtime!.goal===goal && owns(this.row(),this.owner,task.agentId)
    if(!goalCurrent())return 'rotate' as const
    const resume=Boolean(task.childId&&!rotate&&rt.windows.some(w=>w.id===task.childId&&w.trigger!=='abandoned-opening'))
    const generation=rt.loop!.generation+1,preparedRecovery=this.preparedRecovery
    const id=resume?task.childId!:preparedRecovery?.goal===goal&&preparedRecovery.generation===generation?preparedRecovery.id:randomUUID()
    const trigger=this.nextTrigger??(rt.pendingDecision?.reasonCode?.startsWith('HARD_OVERFLOW_')?'hard-overflow':rotate?'manual':resume?'resume':'initial')
    const chat=task.compose?.surface==='chat',peers=chat?undefined:this.peers
    if(peers){
      for(const mail of this.store.inbox(this.id).filter(m=>m.targetWindow&&m.targetWindow!==id)){
        if(await this.windows.peerConsumed(mail.targetWindow!,mail.id))peers.received(mail,mail.targetWindow!)
      }
      this.signal.throwIfAborted()
    }
    if(!goalCurrent())return 'rotate' as const
    const owned={id,goal,generation}
    const revoked=new AbortController(),changed=Promise.withResolvers<'rotate'>()
    const context=createWindowRuntimeContext(id,generation)
    const bound=()=>!this.signal.aborted&&!revoked.signal.aborted&&this.current===id&&this.peerOwns(this.row())&&owns(this.row(),this.owner,task.agentId,generation,id)
    const current=()=>bound()&&this.lifecycle.phase==='ACTIVE'
    const options=this.request(id,resume,'main',this.signal,AbortSignal.any([this.signal,revoked.signal]),current)
    options.identity.generation=generation;options.context=context
    options.contextGeneration=resume?rt.windows.find(w=>w.id===id)?.generation??options.contextGeneration:generation
    let selectedPreset:string|undefined
    options.selectedPermission=preset=>{if(bound())selectedPreset=preset}
    let session:ExecutionWindow|undefined,activated=false,registered=false
    const rejectCandidate=(stage:string,changed?:string[])=>{
      this.diagnostic('window.candidate-rejected',{window:id,generation,stage,...(changed?.length?{changed}:{})})
      this.hold(owned,'WINDOW_CANDIDATE_CHANGED','候选窗口的路由、工具、权限或附件能力未通过核验，请核对后重试','session:'+id)
      return 'rotate' as const
    }
    const attachments=()=>verifyWindowAttachments(this.store,this.id,this.inputs,options.revoked)
    const cognition=this.library.cognitiveEnabled(task)
    const snapshot=(toolsSchemaDigest='unknown',observedPermissionPreset?:string)=>collectWindowFacts(this.store,this.id,this.cwd,this.home,id,generation,()=>toolsSchemaDigest,
      observedPermissionPreset?{observedPermissionPreset}:{})
    let manifest:ReturnType<typeof writeMutationManifest>|undefined
    let sealed:{mutations:string;contract:string;trust:string}|undefined
    const previousDrain=this.previousDrain
    this.previousDrain=undefined
    const timing=new WindowOpenTiming(data=>this.diagnostic('window.lifecycle',{window:id,generation,trigger,...data}),
      rotate&&previousDrain?.generation===generation-1?previousDrain:undefined)
    this.openingTiming=timing
    try{
      const beforeInputs=await attachments()
      if(!goalCurrent())return 'rotate' as const
      const {canOpen,evidence:prepared}=await this.preflightCandidate(options,beforeInputs)
      if(!goalCurrent())return 'rotate' as const
      if(trigger==='hard-overflow'){
        const predicted=snapshot(prepared?.fingerprint.toolsSchemaDigest)
        const recovery=canOpen&&prepared?bindWindowInputs(prepared.fingerprint,beforeInputs):undefined
        if(!circuitFor(this.row().runtime!.windows,goal,predicted.progressSnapshot,prepared?.capacity,recovery).canEscapeOverflow){
          this.hold({id:rt.loop!.window??task.childId??id,generation:rt.loop!.generation,goal},'HARD_OVERFLOW_CIRCUIT_OPEN','硬溢出换窗已达上限，请缩小任务或核实更大窗口的授权')
          return 'rotate' as const
        }
      }
      if(rotate&&!beforeInputs.missingAttachments.length&&!canOpen){
        const prior=rt.windows.findLast(w=>w.trigger!=='abandoned-opening')
        this.hold({id:prior?.id??rt.loop!.window??id,generation:prior?.generation??rt.loop!.generation,goal},'WINDOW_CANDIDATE_UNATTESTED',
          beforeInputs.verifiedAttachments.length?'请核对候选窗口的附件读取权限后重试':'请核对候选路由、工具与权限后重试','session:'+(prior?.id??id))
        return 'rotate' as const
      }
      this.store.change(this.id,'loop.window','已绑定候选窗口',(r,t)=>{
        if(!owns(t,this.owner,task.agentId)||r.goal!==goal||r.loop!.contract.goal!==goal||r.loop!.generation+1!==generation)throw new HippoError('WINDOW_STALE','任务窗口代际已变化')
        r.loop!.generation=generation;r.loop!.window=id
        transition(t,'RUNNING',rotate?'正在核验新窗口':'正在建立 DSH 会话',[])
      })
      registered=true;this.lifecycle={phase:'OPENING',...owned};this.current=id
      this.revocation=revoked.signal;this.retire=()=>revoked.abort();this.wake=()=>changed.resolve('rotate')
      if(rotate&&beforeInputs.missingAttachments.length){
        this.hold(owned,'ATTACHMENT_UNRECOVERABLE','请重新上传内容摘要相符的附件后恢复',beforeInputs.missingAttachments.join(','))
        return 'rotate' as const
      }
      if(rotate){
        const previous=rt.windows.findLast(w=>w.transcript)
        const pack=capsule(this.library.restorePins(this.row()),this.cwd,undefined,previous?.id)
        if(cognition){pack.skills=[];pack.skillPins=[]}
        if(this.peers)pack.mailbox=this.mailbox()
        const dir=join(this.home,'tasks',this.id,'windows');mkdirSync(dir,{recursive:true})
        const facts=snapshot(prepared?.fingerprint.toolsSchemaDigest)
        if(facts.blockers.workspaceMutationUnknown||facts.blockers.unresolvedExternalEffect||facts.blockers.inFlightMutation){
          this.hold(owned,'WINDOW_UNRESOLVED_EFFECT','请核对并结清原窗口的操作回执','window:'+id)
          return 'rotate' as const
        }
        if(facts.blockers.unrecoverableInput){
          this.hold(owned,'WINDOW_HANDOFF_UNRECOVERABLE','请核对交接资料并恢复可读证据','window:'+id)
          return 'rotate' as const
        }
        const items=facts.mutations.unverifiedMutations
        sealed={mutations:canonical(items),contract:facts.contractRevision,trust:facts.trustRestrictionsDigest}
        if(items.length>12){
          try{manifest=writeMutationManifest(this.home,this.id,id,items)}
          catch{this.hold(owned,'WINDOW_MANIFEST_UNRECOVERABLE','交接清单无法写入或核验，请修复后重试','mutations:'+id);return 'rotate' as const}
        }
        const handoffFacts=manifest?{...facts,mutations:{...facts.mutations,manifestRef:'mutations:'+id}}:facts
        Object.assign(pack,{unverifiedMutationCount:items.length,...(manifest?{unverifiedMutationManifestRef:'mutations:'+id}:{})})
        const text=requireHandoffSize(windowWorkingText(this.store,this.row(),pack,handoffFacts))
        const payload={action:'handoff',window:id,pack,text,generation:options.contextGeneration,limit:32000}
        if(!bound())return 'rotate' as const
        timing.begin('handoffPythonMs')
        const request=await this.timedPython('handoff',id,Buffer.byteLength(JSON.stringify(payload)),()=>runtimeContext(this.python,payload,options.revoked),value=>Buffer.byteLength(JSON.stringify(value)))
        if(!bound())return 'rotate' as const
        if(request.context!==text||request.attempt_id!==id||request.task_id!==this.id)throw new Error('海马体交接记录与当前任务不一致')
        for(const [name,data] of [[id+'.json',JSON.stringify(pack,null,2)],[id+'.request.json',JSON.stringify(request)]] as const){
          const file=join(dir,name);writeFileSync(file+'.tmp',data,{mode:0o600});renameSync(file+'.tmp',file)
        }
        options.handoff=request
        timing.end()
      }
      if(!bound())return 'rotate' as const
      timing.begin('dshCreateMs')
      session=await this.windows.open(options,m=>{
        const row=this.row(),loop=row.runtime?.loop
        const settleStream=m.streamId&&m.streaming===false&&loop?.owner===this.owner&&loop.generation===generation&&loop.window===id
          &&row.messages.some(old=>old.window===id&&old.streamId===m.streamId&&old.streaming)
        if(current()||settleStream||m.from==='tool'&&m.output!==undefined&&row.messages.some(old=>old.window===id&&old.toolCallId===m.toolCallId)){
          this.store.recordProject(this.id,{...m,window:id,time:now(),modelLabel:task.compose!.modelLabel})
        }
      })
      timing.end()
      const native=session
      if(!bound())return 'rotate' as const
      timing.begin('hostFlushMs')
      await native.flush()
      timing.end()
      if(!bound())return 'rotate' as const
      const query=this.row().messages.findLast(m=>m.from==='user'&&!m.mailId&&!m.senderId&&m.delivery!=='rejected')?.text??task.title
      const learning=this.desktop?.learning!==false
      if(cognition||learning&&(!resume||this.row().messages.some(m=>m.delivery==='pending')||/\$distil-tool\b/iu.test(query))){
        if(learning)await this.library.ready(task.compose!.project||this.id)
        if(!bound())return 'rotate' as const
        timing.begin('learningCapsMs')
        const capabilities=await native.learningCapabilities()
        timing.end()
        if(!bound())return 'rotate' as const
        if(cognition){
          const started=this.store.snapshot().seq
          timing.begin('cognitivePythonMs')
          const compiled=await this.timedPython('cognitive.window',id,Buffer.byteLength(JSON.stringify(capabilities.tools)),
            ()=>this.library.cognitiveWindow(this.row(),this.cwd,true,learning,options.revoked,capabilities.tools),value=>Buffer.byteLength(value?.context??''))
          timing.end()
          if(!bound())return 'rotate' as const
          if(this.store.snapshot().events.some(e=>e.seq>started&&e.taskId===this.id&&e.type==='cognitive.unavailable'))throw new HippoError('WINDOW_COGNITIVE_UNAVAILABLE','候选会话的运行时核验失败')
          if(learning)this.library.select(this.row(),this.cwd,query,capabilities,compiled?.claims??new Set<string>())
        }else this.library.select(this.row(),this.cwd,query,capabilities)
      }
      if(!bound())return 'rotate' as const
      timing.begin('verifyAndActivateMs')
      let actual:CandidateCapabilities|undefined
      try{actual=await native.candidateCapabilities?.()}
      catch(error){
        options.revoked.throwIfAborted()
        if(rotate)return rejectCandidate('recheck')
        throw error
      }
      if(!bound())return 'rotate' as const
      const afterInputs=await attachments()
      if(!bound())return 'rotate' as const
      if(rotate&&(afterInputs.missingAttachments.length||canonical(afterInputs)!==canonical(beforeInputs))){
        this.hold(owned,'ATTACHMENT_UNRECOVERABLE','请重新上传通过内容摘要核验的附件后恢复',afterInputs.missingAttachments.join(','))
        return 'rotate' as const
      }
      const post=actual&&bindWindowInputs(actual.fingerprint,afterInputs),setup=native.openingCapabilities
      if(rotate||prepared||setup||post){
        const matches=(evidence:CandidateCapabilities)=>!!actual&&!!post&&evidence.capacity===actual.capacity&&
          sameCandidateFingerprint(evidence.fingerprint,actual.fingerprint)&&sameCandidateFingerprint(bindWindowInputs(evidence.fingerprint,beforeInputs),post)
        if(!post||post.candidateWindowId!==id||post.candidateGeneration!==generation||(!prepared&&!setup))return rejectCandidate('identity')
        for(const [stage,evidence] of [['prepared',prepared],['opening',setup]] as const){
          if(!evidence||matches(evidence))continue
          const observed=actual!.fingerprint,expected=evidence.fingerprint
          const fields=(Object.keys(expected) as (keyof typeof expected)[]).filter(key=>
            !sameCandidateFingerprint(expected,{...expected,[key]:observed[key]}))
          return rejectCandidate(stage,[...(actual!.capacity!==evidence.capacity?['capacity']:[]),...fields])
        }
        if(rotate&&!verifiedCandidate(actual,owned,afterInputs))return rejectCandidate('recoverability')
      }
      const checkedPreset=selectedPreset,storedPreset=this.row().runtime!.permissionPreset
      if(rotate&&storedPreset&&checkedPreset&&checkedPreset!==storedPreset)return rejectCandidate('permission-preset')
      const fresh=native.rotationSnapshot?.()??snapshot(post?.toolsSchemaDigest)
      const observations=[fresh]
      if(checkedPreset&&checkedPreset!==storedPreset)observations.push(snapshot(post?.toolsSchemaDigest,checkedPreset))
      if(rotate&&observations.some(({blockers:b})=>b.workspaceMutationUnknown||b.inFlightMutation||b.unresolvedExternalEffect||b.unrecoverableInput)){
        this.hold(owned,'WINDOW_HANDOFF_UNRECOVERABLE','原窗口的操作或输入仍待核验，请核对后恢复','window:'+id)
        return 'rotate' as const
      }
      const seal=sealed
      if(seal&&(seal.contract!==fresh.contractRevision||observations.some(s=>s.factsRevision!==fresh.factsRevision||
        seal.trust!==s.trustRestrictionsDigest||seal.mutations!==canonical(s.mutations.unverifiedMutations)))){
        this.hold(owned,'WINDOW_HANDOFF_UNRECOVERABLE','交接期间工作区、任务约束或授权已变化，请核对后重新生成交接','window:'+id,manifest)
        return 'rotate' as const
      }
      if(manifest){
        try{
          if(post?.evidenceToolAvailable!==true)throw Error('EVIDENCE_TOOL_UNAVAILABLE')
          readMutationManifestPage(this.home,this.id,manifest,1)
        }
        catch{this.hold(owned,'WINDOW_MANIFEST_UNRECOVERABLE','交接清单无法读核，请恢复原清单后重试','mutations:'+id,manifest);return 'rotate' as const}
      }
      const capacity=actual?.capacity??null
      const circuit=circuitFor(this.row().runtime!.windows,goal,fresh.progressSnapshot,capacity,prepared?post:undefined)
      if(trigger==='hard-overflow'&&!circuit.canEscapeOverflow){
        this.hold(owned,'HARD_OVERFLOW_CIRCUIT_OPEN','硬溢出换窗已达上限，请缩小任务或核实更大窗口的授权')
        return 'rotate' as const
      }
      // Account for the observed preset at activation without crediting its discovery as circuit progress.
      const progressSnapshot=observations.at(-1)!.progressSnapshot
      if(!bound())return 'rotate' as const
      this.store.change(this.id,'window.opened',rotate??'已连接 DSH 会话',(r,t)=>{
        if(!owns(t,this.owner,task.agentId,generation,id)||revoked.signal.aborted)throw new HippoError('WINDOW_STALE','候选会话已失去执行权')
        if(checkedPreset)r.permissionPreset=checkedPreset
        t.childId=id;t.stage='running'
        if(!r.windows.some(w=>w.id===id))r.windows.push({id,goal,generation,trigger,start:now(),reason:rotate??'首次会话',
          cursor:r.jobs.filter(j=>j.actor==='main'&&j.status!=='running'&&!j.name.startsWith('hippo_')).length,
          progressSnapshot,capacityAtOpen:capacity,maxCapacitySeen:Math.max(circuit.maxCapacitySeen,capacity??0),
          capacityUpgradeResetUsed:circuit.capacityUpgradeResetUsed||trigger==='hard-overflow'&&circuit.usesCapacityUpgrade,
          ...(post?{recoverabilityAtOpen:post}:{}),...(manifest?{manifestRef:manifest}:{}),...(r.pendingDecision?{decision:r.pendingDecision}:{})})
        delete r.pendingWindow;delete r.pendingDecision;delete r.heldDecision
      })
      activated=true;this.lifecycle={phase:'ACTIVE',...owned};this.nextTrigger=undefined;this.preparedRecovery=undefined
      context.markActivated()
      timing.finish(true)
      this.openingTiming=undefined
      this.setPlan=native.setPlan
      if(!rotate&&!resume&&legacy&&!task.compose?.branch)native.context(legacy)
      if (!chat && /\$distil-tool\b/iu.test(query)) native.context('Use this project as the source. Inspect existing entries and relevant evidence, identify the missing capability, and create or update the requested SKILL.md in the project with conditions, verification and fallback. Use actual available local tools. Get evidence before claiming validation.')
      if (!chat && valueSource(query) && (!resume || this.row().messages.some(m=>m.delivery==='pending'))) {
        native.context('For an exact project value, inspect the requested field in its original source. A passing test establishes what it asserts. Return the value in the requested format.')
      }
      const offered=new Set<string>()
      let submittedPeer=false
      this.offerMail=()=>{
        if (!peers || !current()) return
        for (const mail of this.store.inbox(this.id)) {
          if (offered.has(mail.id)) continue
          if (!peers.bind(mail,id)) continue
          if (!native.hasPeer(mail.id)) {native.sendPeer(mail);submittedPeer=true}
          offered.add(mail.id)
        }
      }
      const send = (m: Message) => { native.send(m); this.store.markInputs(this.id,'sent',m.requestId) }
      this.input = send
      const pending = this.row().messages.filter(m => m.delivery === 'pending')
      if (!chat && !peers && pending.length === 1 && !pending[0]!.attachments?.length && !pending[0]!.objective && pending[0]!.text.startsWith('/')) {
        const answer = await native.command(pending[0]!.text)
        if (answer !== undefined) { this.store.markInputs(this.id,'sent',pending[0]!.requestId); await native.flush(); return {answer,command:true,generation,window:id} }
      }
      for (const input of pending) send(input)
      this.offerMail()
      if (!pending.length && !submittedPeer && (rotate || note || peers))
        native.send({text:note||continuationContext(this.row(),this.store),workingContext:true})
      let ended: 'rotate' | 'idle'
      for (;;) {
        const count=offered.size
        ended=await Promise.race([changed.promise,(native.whenSettled?.() ?? native.whenIdle()).then(()=>'idle' as const)])
        if (ended==='rotate' || !current()) break
        if (peers) {
          await native.flush()
          for (const mail of this.store.inbox(this.id)) if (mail.targetWindow===id && native.hasPeer(mail.id)) peers.received(mail,id)
        }
        if (count===offered.size) break
      }
      this.offerMail=undefined
      this.input = undefined
      if(ended==='rotate'||!current()&&!this.signal.aborted)return 'rotate' as const
      this.signal.throwIfAborted()
      const result = native.result(), truncated = result.end.kind==='max-tokens'
      const answer = truncated ? result.candidate : candidate(result)
      await native.flush()
      if (!current()) return 'rotate' as const
      if (this.desktop?.learning!==false) {
        const capabilities=await native.learningCapabilities()
        if (!current()) return 'rotate' as const
        this.library.refresh(this.row(),this.cwd,capabilities)
      }
      return {answer,command:false,generation:result.identity.generation,window:result.identity.windowId,truncated}
    }catch(error){
      if(registered&&!activated&&revoked.signal.aborted&&!this.signal.aborted)return 'rotate' as const
      if(registered&&!activated&&rotate&&error instanceof HippoError&&error.code==='WINDOW_CANDIDATE_CHANGED'){
        this.signal.throwIfAborted()
        return rejectCandidate('native-opening')
      }
      const held=this.row().runtime!.heldDecision
      if(activated&&held?.blockedWindowId===id&&held.action==='hold'){
        this.store.change(this.id,'task.delivery',held.reason,(r,t)=>{blocked(t,'BLOCKED',held.requiredUserAction??held.reason);r.loop!.resumable=true})
        this.revoke();return 'rotate' as const
      }
      throw error
    }finally{
      timing.end()
      this.offerMail=undefined;this.input=undefined;this.setPlan=undefined
      const cleanup=()=>{this.diagnostic('window.observation',{window:id,...context.metrics()});context.close()}
      try{
        if(registered&&!activated){
          this.revoke()
          try{await session?.close()}catch{this.hold(owned,'WINDOW_DRAIN_FAILED','候选窗口未能确认关闭，请核对原始会话状态','session:'+id)}
          finally{
            cleanup()
            if(!resume)await archiveAbandonedOpening(this.store,this.id,owned,this.windows.inspectSession?.bind(this.windows))
          }
        }else if(activated&&session&&this.lifecycle.phase==='DRAINING'){
          const drained=await this.drainWindow(owned,session,cleanup)
          const ms=this.revokedAt===undefined?null:Math.round(performance.now()-this.revokedAt)
          if(drained&&ms!==null&&this.revokedAt!==undefined)this.previousDrain={generation,ms,revokedAt:this.revokedAt}
          this.diagnostic('window.drain',{window:id,generation,completed:drained,elapsedMs:ms})
          if(!drained&&!this.row().runtime!.heldDecision?.blockedWindowId)
            this.hold(owned,'WINDOW_DRAIN_FAILED','旧窗口排空、记录或关闭失败，请核对原始会话状态','session:'+id)
        }else{
          try{await session?.close()}finally{cleanup()}
        }
      }finally{
        timing.finish(activated)
        this.openingTiming=undefined
        this.current='';this.retire=undefined;this.revocation=undefined;this.revokedAt=undefined;this.wake=undefined;this.lifecycle={phase:'CLOSED'}
      }
    }
  }
  private unknowns(task:Task,drain=false){
    const r=task.runtime!,latest=task.messages.findLast(m=>m.from==='user')?.time
    return [...new Set([...unresolvedEffects(task),...pendingGeneration(r.charges,drain,latest),...pendingFileWrites(r.providerAuxiliary),...pendingTools(r,drain)])]
  }
  private liveGenerationHandoff(task:Task,restoring:boolean):GenerationHandoff|undefined {
    const rt=task.runtime!,loop=rt.loop!
    if(restoring||loop.recovery||!rt.pendingWindow)return
    const old=rt.windows.findLast(w=>w.id===task.childId && w.generation===loop.generation && w.transcript)
    if(!old)return
    if(this.nextTrigger==='hard-overflow' && loop.window===old.id && rt.pendingDecision?.action==='rotate' &&
        rt.pendingDecision.reasonCode?.startsWith('HARD_OVERFLOW_ROTATE_'))return {kind:'overflow',window:old.id,generation:loop.generation}
    const handoff=this.supersededGeneration
    if(this.nextTrigger==='user' && handoff?.window===old.id && handoff.generation===loop.generation && handoff.goal===old.goal &&
        rt.goal>=handoff.nextGoal && loop.contract.goal===rt.goal &&
        task.messages.some(m=>m.from==='user' && !m.senderId && !m.mailId && m.requestId===handoff.inputId && m.delivery==='pending'))return handoff
  }
  static async recoverOpening(store:Store,id:TaskId,inspect:ExecutionWindows['inspectSession']){
    const rt=store.task(id).runtime,l=rt?.loop
    if(!rt||!l?.window||rt.windows.some(w=>w.id===l.window))return
    const owned={id:l.window,generation:l.generation,goal:l.contract.goal}
    await archiveAbandonedOpening(store,id,owned,inspect)
  }
  private async restoreHold(){
    const task=this.row(),rt=task.runtime!,held=rt.heldDecision
    if(!held?.blockedWindowId||!held.reasonCode)return true
    const id=held.blockedWindowId,entry=rt.windows.find(w=>w.id===id),refs=held.reconcileRef?.split(',')??[]
    let recovered=false,preserveSession=false
    if(held.reasonCode==='ATTACHMENT_UNRECOVERABLE'){
      const checked=await verifyWindowAttachments(this.store,this.id,this.inputs,this.signal)
      recovered=!checked.missingAttachments.length&&refs.every(ref=>checked.verifiedAttachments.some(a=>a.id===ref))
    }else if(entry?.trigger==='abandoned-opening'&&['WINDOW_UNTRANSFERRED_INPUT','WINDOW_OPENING_UNKNOWN'].includes(held.reasonCode)){
      const checked=await archiveAbandonedOpening(this.store,this.id,{id,generation:entry.generation!,goal:entry.goal!},this.windows.inspectSession?.bind(this.windows))
      recovered=!checked.inputRefs.length&&!checked.unknown.length
    }else if(['WINDOW_UNRESOLVED_EFFECT','HARD_OVERFLOW_UNRESOLVED_EFFECT','HARD_OVERFLOW_IN_FLIGHT_MUTATION','HARD_OVERFLOW_WORKSPACE_MUTATION_UNKNOWN','WINDOW_HANDOFF_UNRECOVERABLE'].includes(held.reasonCode)||
      ['WINDOW_RETIRE_UNCONFIRMED','WINDOW_DRAIN_FAILED'].includes(held.reasonCode)&&entry?.transcript){
      try{
        await lookupPendingOperations(this.operations,this.row(),this.signal)
        const s=collectWindowFacts(this.store,this.id,this.cwd,this.home,id,held.generation??0,()=>'unknown')
        recovered=!this.unknowns(this.row(),true).length&&!s.blockers.workspaceMutationUnknown&&!s.blockers.inFlightMutation&&!s.blockers.unresolvedExternalEffect&&!s.blockers.unrecoverableInput
      }catch{recovered=false}
    }else if(held.reasonCode==='WINDOW_MANIFEST_UNRECOVERABLE'){
      try{
        const snapshot=collectWindowFacts(this.store,this.id,this.cwd,this.home,id,held.generation??0,()=>'unknown')
        const ref=held.manifestRef&&typeof held.manifestRef!=='string'?held.manifestRef:
          writeMutationManifest(this.home,this.id,id,snapshot.mutations.unverifiedMutations)
        readMutationManifestPage(this.home,this.id,ref,1)
        recovered=!snapshot.blockers.workspaceMutationUnknown&&!snapshot.blockers.unresolvedExternalEffect
      }catch{recovered=false}
    }else if(held.reasonCode==='HARD_OVERFLOW_UNRECOVERABLE_INPUT'){
      const checked=await verifyWindowAttachments(this.store,this.id,this.inputs,this.signal)
      const prior=rt.windows.find(w=>w.id===id),capacity=this.desktop?.prices?.[task.compose!.modelId]?.context
      const manifest=held.manifestRef
      if(manifest&&typeof manifest!=='string'){
        try{readMutationManifestPage(this.home,this.id,manifest,1);recovered=!checked.missingAttachments.length}catch{recovered=false}
      }else if(checked.verifiedAttachments.length&&!checked.missingAttachments.length&&refs.every(ref=>checked.verifiedAttachments.some(a=>a.id===ref))){
        recovered=refs.length>0
      }else{
        preserveSession=!!prior?.capacityAtOpen&&!!capacity&&capacity>prior.capacityAtOpen&&task.childId===id
        recovered=preserveSession
      }
    }else if(['HARD_OVERFLOW_CIRCUIT_OPEN','WINDOW_CANDIDATE_CHANGED','WINDOW_CANDIDATE_UNATTESTED'].includes(held.reasonCode)){
      const next={id:randomUUID(),generation:rt.loop!.generation+1,goal:rt.goal}
      const req=this.request(next.id,false,'main',this.signal,this.signal,()=>false)
      req.identity.generation=next.generation
      const inputs=await verifyWindowAttachments(this.store,this.id,this.inputs,this.signal)
      const {canOpen,evidence}=await this.preflightCandidate(req,inputs)
      const state=this.row().runtime!,s=collectWindowFacts(this.store,this.id,this.cwd,this.home,id,held.generation??0,()=>'unknown')
      const hard=held.reasonCode==='HARD_OVERFLOW_CIRCUIT_OPEN'||state.pendingDecision?.reasonCode?.startsWith('HARD_OVERFLOW_')
      const safe=!s.blockers.workspaceMutationUnknown&&!s.blockers.inFlightMutation&&!s.blockers.unresolvedExternalEffect&&!s.blockers.unrecoverableInput
      const proof=canOpen&&evidence?bindWindowInputs(evidence.fingerprint,inputs):undefined
      if(canOpen&&safe&&state.goal===next.goal&&state.heldDecision?.blockedWindowId===id&&state.heldDecision.reasonCode===held.reasonCode&&
        (!hard||circuitFor(state.windows,next.goal,s.progressSnapshot,evidence?.capacity,proof).canEscapeOverflow)){
        this.preparedRecovery=next
        recovered=true
        if(hard)this.nextTrigger='hard-overflow'
      }
    }
    if(!recovered){
      this.store.change(this.id,'window.blocked',held.reasonCode,(r,t)=>{blocked(t,'BLOCKED',held.requiredUserAction??held.reason);r.loop!.resumable=true})
      return false
    }
    this.store.change(this.id,'window.reconciled',held.reasonCode,r=>{
      if(!this.preparedRecovery)delete r.heldDecision
      if(preserveSession)delete r.pendingWindow
      else r.pendingWindow??='原窗口已核验，使用新会话恢复'
    })
    return true
  }
  async run(legacy: string) {
    let nudge = ''
    let timer:ReturnType<typeof setTimeout>|undefined
    try {
      await ProjectRun.recoverOpening(this.store,this.id,this.windows.inspectSession?.bind(this.windows))
      if(this.row().state==='blocked'&&this.row().runtime?.heldDecision?.blockedWindowId)return
      if(this.row().runtime?.heldDecision?.blockedWindowId&&!await this.restoreHold())return
      this.store.change(this.id,'task.workspace','已登记当前工作区',(rt,t) => {
        const defaultUsd=this.desktop?.usd, defaultRequests=this.desktop?.requests
        if(defaultUsd!=null)rt.limits.usd=Math.min(rt.limits.usd??defaultUsd,defaultUsd)
        if(defaultRequests!=null && defaultRequests>0)rt.limits.requests=Math.min(rt.limits.requests??defaultRequests,defaultRequests)
        const minutes=this.desktop?.taskMinutes
        const l=startLoop(t,this.cwd,this.owner,true,minutes==null?undefined:minutes*60_000)
        const expired=new AbortController()
        timer=setTimeout(()=>expired.abort(new Error('任务运行时间已用完')),Math.max(0,l.deadline-Date.now()))
        this.signal=AbortSignal.any([this.signal,expired.signal])
        if(t.compose?.surface!=='chat')rt.baseline ??= stamp(this.cwd, projectPaths(t))
        rt.preset ??= (this.peers ? this.store.peer(t.agentId).preset : undefined) ?? this.windows.defaultPreset()
        rt.delivery = 'working'
      })
      for (;;) {
        this.signal.throwIfAborted()
        let saved=this.row(),loop=saved.runtime!.loop!
        if(saved.state==='blocked'&&saved.runtime!.heldDecision?.blockedWindowId)return
        if(!this.peerOwns(saved) || !owns(saved,this.owner,saved.agentId))throw Error('任务执行权已失效')
        if(loop.contract.goal!==saved.runtime!.goal){
          this.store.change(this.id,'loop.goal','更新用户验收条件',(_,t)=>{startLoop(t,this.cwd,this.owner)})
          saved=this.row();loop=saved.runtime!.loop!;nudge=''
        }
        const restoreLegacy = this.rollback && saved.compose?.windowBinding === 'h1'
        const restoreRequests=(restoreLegacy||this.rollbackRequests||this.store.requestBinding==='rollback') && saved.compose?.requestBinding==='h2'
        const restoreTools=saved.compose?.toolBinding==='h3'&&(restoreLegacy||restoreRequests||this.store.toolBinding==='rollback')
        if(loop.recovery || saved.runtime!.pendingWindow || restoreLegacy || restoreRequests || restoreTools){
          try{await lookupPendingOperations(this.operations,this.row(),this.signal)}catch{
            this.hold({id:loop.window??saved.childId??saved.id,generation:loop.generation,goal:loop.contract.goal},'WINDOW_DRAIN_FAILED','旧窗口操作核对失败，请检查原操作回执','operations')
            return
          }
          saved=this.row()
          if(saved.runtime!.goal!==loop.contract.goal)continue
          const latestInput=saved.messages.findLast(m=>m.from==='user')?.time
          const draining=!!saved.runtime!.pendingWindow||loop.recovery===true
          const handoff=this.liveGenerationHandoff(saved,restoreLegacy||restoreRequests||restoreTools)
          const unknown=[...unresolvedEffects(saved),...pendingGeneration(saved.runtime!.charges,draining||restoreRequests,latestInput,undefined,handoff),
            ...pendingFileWrites(saved.runtime!.providerAuxiliary),...pendingTools(saved.runtime!,draining||restoreTools)]
          if (restoreLegacy) {
            for (const charge of saved.runtime!.charges) if (charge.state === 'reserved') unknown.push(charge.id)
            for (const job of saved.runtime!.jobs) if (job.status === 'running' && !unknown.includes(job.id)) unknown.push(job.id)
          }
          if(unknown.length){
            this.hold({id:loop.window??saved.childId??saved.id,generation:loop.generation,goal:loop.contract.goal},
              'WINDOW_UNRESOLVED_EFFECT','原操作尚无确定结果，请先核对原回执。'+unknown.join('、'),unknown.join(','),undefined,unknown)
            if(this.desktop?.learning!==false)this.library.enqueue(this.row(),'待核对')
            this.library.saveCognitiveProgress(this.row(),this.cwd,this.desktop?.learning!==false)
            return
          }
          if (restoreTools) this.store.change(this.id,'tool.binding-restored','已核对工具操作，恢复原工具绑定',(_,t)=>{t.compose!.toolBinding='legacy'})
          if (restoreRequests) this.store.change(this.id,'request.binding-restored','已结清模型请求，恢复原请求绑定',(_,row)=>{row.compose!.requestBinding='legacy'})
          if (restoreLegacy) this.store.change(this.id,'window.binding-restored','已结清原窗口，恢复原执行绑定',(_,row) => { row.compose!.windowBinding = 'legacy' })
        }
        this.startQueued()
        if(this.row().state==='blocked')return
        // Other workers can be added or resumed while a previous set is settling.
        while(this.completions.size) await Promise.all([...this.completions.values()])
        this.signal.throwIfAborted()
        if(this.row().runtime!.goal!==loop.contract.goal)continue
        const reports = this.row().runtime!.workers.filter(w => (w.source === 'desktop'||w.reported===false) && !w.reported && w.goal === this.row().runtime!.goal && w.status !== 'working' && w.status !== 'paused')
        const waiting=this.row()
        if(!reports.length&&!nudge&&waiting.childId&&!waiting.runtime?.pendingWindow&&waiting.runtime?.workers.some(w=>w.status==='paused')
           &&!waiting.messages.some(m=>m.delivery==='pending')){
          this.store.change(this.id,'task.paused','等待继续协作',(r,row)=>{transition(row,'BLOCKED','等待恢复原协作者');r.loop!.owner=null;r.loop!.resumable=true;row.state='interrupted';row.stage='paused';r.delivery='waiting'})
          return
        }
        if (reports.length) {
          nudge = continuationContext(this.row(),this.store)
          this.store.change(this.id,'worker.reports','协作结果已交给主助手',r => { for (const w of r.workers) if (reports.some(item => item.id === w.id)) w.reported = true })
        }
        const previous=loop.state==='VERIFYING'?loop.candidate:undefined
        if(!nudge&&(loop.state==='CONTINUING'||loop.recovery&&!previous))nudge=continuationContext(saved,this.store)
        const result = previous
          ? {...previous,generation:loop.generation,window:loop.window!}
          : await this.window(nudge,legacy)
        nudge=''
        if (result === 'rotate' || !previous && this.row().runtime?.pendingWindow) continue
        this.signal.throwIfAborted()
        const t = this.row(), rt = t.runtime!
        if (this.completions.size || rt.workers.some(w => (w.source === 'desktop'||w.reported===false) && !w.reported && w.goal === rt.goal && w.status!=='paused')) continue
        if (t.messages.some(m => m.delivery === 'pending') || this.peers && this.store.inbox(this.id).length) continue
        if(!owns(t,this.owner,t.agentId,result.generation,result.window))continue
        this.signal.throwIfAborted()
        if('truncated' in result && result.truncated){
          const unresolved=[...unresolvedEffects(t),...pendingGeneration(rt.charges),...pendingFileWrites(rt.providerAuxiliary),...pendingTools(rt)]
          const policy=this.store.workspacePolicy
          const capped=rt.limits.requests!==undefined||rt.limits.usd!==undefined||policy?.requests!=null||policy?.nano!=null
          const currentLoop=rt.loop!
          const followOn=t.compose?.professional!==undefined && !capped && !unresolved.length && !currentLoop.denied &&
            !currentLoop.outputContinuation && currentLoop.continuations<currentLoop.limits.continuations
          this.store.change(this.id,'loop.output-limit','本轮输出达到模型上限',(_,row)=>{
            const l=row.runtime!.loop!
            if(followOn){
              l.outputContinuation=true
              l.continuations++
              l.iteration++
              l.next='Continue from the incomplete response. Finish the remaining work without repeating completed tools or restating the text already shown.'
              transition(row,'CONTINUING','正在接着完成回复',[])
            }else{
              row.result={workspace:this.cwd,...(result.answer.trim()?{answer:result.answer}:{})}
              const reason=unresolved.length?'请先核对尚未确认的操作，再继续当前任务':'本轮输出已到上限，可以继续生成'
              blocked(row,'BLOCKED',reason)
              if(!unresolved.length)row.stage='reply-truncated'
              l.resumable=true
            }
          })
          if(followOn)continue
          return
        }
        if(!previous)this.store.change(this.id,'loop.verify','DSH 回合结束，开始核验交付',(r,row)=>{
          r.loop!.candidate={answer:result.answer,command:result.command}
          transition(row,'VERIFYING','DSH 回合结束，开始核验交付')
        })
        if(this.row().runtime!.operations.some(o=>o.status==='issued'||o.status==='unknown')){
          await lookupPendingOperations(this.operations,this.row(),this.signal)
          this.signal.throwIfAborted()
          if(!owns(this.row(),this.owner,t.agentId,result.generation,result.window)||this.row().runtime!.pendingWindow&&!previous)continue
        }
        const checked=verifyDelivery(this.row(),this.cwd,this.home,result.answer,result.command)
        this.store.change(this.id,'loop.decision','已核对本轮交付',(_,row)=>{
          if(!owns(row,this.owner,t.agentId,result.generation,result.window))throw Error('旧窗口不能提交验收结果')
          decide(row,this.cwd,checked)
        })
        const settled=this.row()
        const continuing=settled.runtime!.loop!.state==='CONTINUING'
        if(!continuing && this.desktop?.learning!==false)this.library.enqueue(settled,settled.state==='completed'?'已交付':'待核对')
        this.library.saveCognitiveProgress(settled,this.cwd,this.desktop?.learning!==false)
        if(continuing)continue
        return
      }
    } finally {
      if(timer)clearTimeout(timer)
      if (this.row().runtime?.objective?.phase === 'active') {
        this.store.change(this.id, 'objective.paused', '持续目标已暂停', rt => {
          if (rt.objective?.phase === 'active') rt.objective.phase = 'paused'
        })
      }
      this.closing=true
      this.current = ''; this.input = undefined
      for (const controller of this.workers.values()) controller.abort('主任务已结束')
      await Promise.allSettled([...this.completions.values()])
    }
  }
}
