import { readOnlyJob, recordedReadOnly, unresolvedEffects } from './task-verification.ts'
import {projectWriteScope} from './handoff-verification.ts'
import {isNodePatchCheck,nodePatchChecks} from './node-patch-coverage.ts'
import {assessCheck,refusedShellChecks} from './check-observations.ts'
import { liabilityNano } from './request-contract.ts'
import type { ParallelAgents } from './parallel.ts'
import {stageSharedRequest,readMutationPath,readMutationManifestPage,matchesMutationManifest} from './task-stage.ts'
import {rotationWorkingLines,windowWorkingText} from './working-context.ts'
import {handlePattern,type HandleRef} from './cognitive-handles.ts'
import {decodeMemory,mailEvidence,memoryIdentity,principalFor,projectMail,projectSent,projectRef,relatedTask,resolveProjection,visibleMail} from './cognitive-projection.ts'
import {compositeOperation} from './tool-admission.ts'
import type {WriterGuard} from './writer-lease.ts'
import type { ComposerInputs } from './composer-input.ts'
import { peerFileAllowed } from './peer-workspace.ts'
import { outlineFile, renderOutline, projectMap, type ProjectionContext } from './project-projection.ts'
import {registerObservationFrontier,type WindowRuntimeContext} from './observation-controller.ts'
import { armAllows,envelope,memoryRequest,handoffSchema,ackSchema,memorySchema,recipientAddress } from './collaboration-contract.ts'
import { hasSecrets,projectName,readBounded,utf8,samePath } from './composition-files.ts'
import { captureFile } from './inspect.ts'
/** Native DSH window tools and admission for task-owned operations, budgets and evidence. */
import { randomUUID } from 'node:crypto'
import { closeSync,constants,fstatSync,mkdirSync,openSync,readSync,realpathSync,readFileSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId,GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {Agent} from '@deepseek-ai/dsh-agent'
import type {ToolExecution,ToolDefinition,PreToolDecision} from '@deepseek-ai/dsh-tools'
import {bindToolOperations,checkRegisteredToolTrust,type ProjectToolDecision} from './tool-admission.ts'
import {VisibleMemory,lineSignature} from './visible-memory.ts'
import {canonical,noteHistoryAppend,readToolReceipt,type SideEffect,type ToolOperation} from './tool-contract.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Store, HippoError, type Task, type TaskId, type AgentId } from './state.ts'
import { capsule, currentVerification, digest, isCheck, localPath, now, projectPaths, rotationCursor, safeText, stamp, type Job, type Charge } from './continuity.ts'
import { decideWindow, fixedWindowRoute, observedRestoration, type WindowDecision, type WindowPriceRoute } from './window-policy.ts'
import { generationEndpoint, providerProtocols } from './provider-wire.ts'
import { knownRecoveryCharges } from './recovery-attribution.ts'
import { requestSize, saveTranscript, textTokens, transcriptPage } from './window-request.ts'
import { object, type ChatRequest, type Complete } from './model-route.ts'
import { hasTokenRates, maximumNano, requestEstimate, type ModelPrice } from './model-price.ts'
import { RequestAdmission, type DescribeRequest } from './request-admission.ts'
import {chatAssembly,inheritChatPurpose,usageBucketProvenance} from './wire-telemetry.ts'
import type { WindowIdentity } from './execution-window.ts'
import { withWire } from './model-meter.ts'
import type { ExperienceLibrary } from './experience.ts'
import type { Operations } from './operations.ts'
import {admittedToolsDigest,buildWindowSnapshot,contractRevision,isMutationOperation,mutationPaths,projectWireEnvelope,type RecoverabilityFingerprint} from './window-snapshot.ts'

type WireTools=GenerateOptions['tools']
export interface CollectWindowOptions {
  capacity?:number|null
  unrecoverableInput?:boolean
  recoverability?:RecoverabilityFingerprint
  observedPermissionPreset?:string
}
export function collectPathDigests(home:string,task:Task,cwd:string,paths:ReturnType<typeof mutationPaths>,canRead:(path:string)=>boolean) {
  return paths.map(({location,path})=>({location,path,sha:canRead(path)?readMutationPath(home,task,cwd,location,path):'unavailable'}))
}
/** Read through one coherent set of task, permission and actual ordered tool facts. Retry a racing read once. */
export function collectWindowFacts(store:Store,taskId:TaskId,cwd:string,home:string,windowId:string,generation:number,
  readTools:()=>WireTools|string,options:CollectWindowOptions={}) {
  function identity(){
    const tools=readTools(),trustRestrictions=store.trust.restrictions(),task=store.task(taskId)
    return {task,factsRevision:task.revision??0,trustRestrictions,trustRestrictionsDigest:digest(canonical(trustRestrictions)),
      contractRevision:contractRevision(task.runtime!,trustRestrictions),toolsSchemaDigest:typeof tools==='string'?tools:tools===undefined?'unknown':admittedToolsDigest(tools)}
  }
  for(let attempt=0;attempt<2;attempt++){
    const before=identity(),task=before.task,rt=task.runtime!,paths=mutationPaths(task,process.platform)
    const readable=(path:string)=>store.trust.decision({category:'file',action:'read',risk:'read',path}).allowed
    const live=collectPathDigests(home,task,cwd,paths,readable)
    const accepted=rt.jobs.find(j=>j.id===rt.accepted?.job)
    const checks=rt.jobs.filter(j=>j.actor==='main'&&j.command&&isCheck(j.command)&&j.goal===rt.goal&&
      Object.keys(j.after?.files??{}).every(readable))
    const stamps=new Map<string,ReturnType<typeof stamp>>()
    const coverage=nodePatchChecks(task,cwd,home,live.filter(p=>p.location==='cwd'&&/^[0-9a-f]{64}$/u.test(p.sha)).map(p=>p.path))
    const refused=refusedShellChecks(rt.toolOperations)
    const observations=checks.map(j=>{
      const check=assessCheck(j,j.id,rt.goal,cwd,stamps,refused)
      if(check.state==='passed'){const verified=coverage(j);if(verified)check.patchCoverage=verified}
      return check
    })
    const sealed=rt.windows.find(row=>row.id===windowId)??rt.windows.findLast(row=>row.trigger!=='abandoned-opening')
    const manifest=sealed?.manifestRef
    let invalidManifest=false
    if(manifest)try{readMutationManifestPage(home,task.id,manifest,1)}catch{invalidManifest=true}
    const verified=!!accepted&&checks.includes(accepted)&&currentVerification(task,cwd)
    const after=identity()
    if(before.toolsSchemaDigest==='invalidated'||after.toolsSchemaDigest==='invalidated'||
       before.factsRevision!==after.factsRevision||before.contractRevision!==after.contractRevision||
       before.trustRestrictionsDigest!==after.trustRestrictionsDigest||before.toolsSchemaDigest!==after.toolsSchemaDigest)continue
    // Project the observed preset on the detached row only after checking the live contract.
    if(options.observedPermissionPreset)rt.permissionPreset=options.observedPermissionPreset
    const snapshot=buildWindowSnapshot({task,windowId,generation,capturedAt:now(),platform:process.platform,trustRestrictions:before.trustRestrictions,
      toolsSchemaDigest:before.toolsSchemaDigest,currentVerification:verified,checks:observations,...options,
      unrecoverableInput:!!options.unrecoverableInput||invalidManifest},live)
    if(manifest&&!invalidManifest&&matchesMutationManifest(task.id,manifest,snapshot.mutations.unverifiedMutations)){
      return Object.freeze({...snapshot,mutations:Object.freeze({...snapshot.mutations,manifestRef:'mutations:'+manifest.windowId})})
    }
    return snapshot
  }
  throw new HippoError('WINDOW_FACTS_CHANGED','任务、权限或可用工具在核对期间持续变化，请重新核对当前窗口')
}

const textOutput = { schema: { type: 'string' as const }, render: (_: unknown, value: string) => [{ type: 'text' as const, text: value }] }
const reads = new Set(['read','grep','glob','skill','hippo_evidence','hippo_peers','hippo_inbox','hippo_outline','hippo_project_map'])
export interface WindowOwner {
  current(): boolean
  inference(active: boolean): void
  delegate(role: string, goal: string, signal: AbortSignal, files?: string[], delivery?:'receipt'): Promise<string>
  integrate(worker: string): Promise<string>
}
export class ProjectTools {
  private calls = new Map<string, string>()
  private readonly recipients = new WeakMap<ToolExecution['token'], AgentId>()
  private readonly handoffBodies = new WeakMap<ToolExecution['token'],{text:string; sourceSHA256?:string}>()
  private readonly pendingMaps = new WeakMap<ToolExecution['token'],{goal:number;text:string;paths:string[]}>()
  private admittedRecipient(exec:ToolExecution):AgentId {
    const id=this.recipients.get(exec.token)
    if(!id)throw new HippoError('PEER_NOT_ADMITTED','Recipient admission is missing for this invocation.')
    return id
  }
  private decision?: WindowDecision
  private nativePriceRoute?:()=>WindowPriceRoute|undefined
  private assembledMail: ReadonlySet<string> = new Set()
  private readonly visibleMemory = new VisibleMemory()
  private supersededStep?: {turn:number;step:number}
  private readWireTools: (exec?:ToolExecution)=>WireTools|string=()=>this.admittedTools
  private admittedTools:WireTools
  private lastCapacity:number|null=null
  private recoverableInput=true
  rotationSnapshot(options:CollectWindowOptions={},exec?:ToolExecution){
    return collectWindowFacts(this.store,this.task,this.cwd,this.home,this.window,
      this.windowContext?.generation??this.rt.loop?.generation??0,()=>this.readWireTools(exec),
      {capacity:this.lastCapacity,unrecoverableInput:!this.recoverableInput,...options})
  }

  capturePeerInput(request: Readonly<GenerateOptions>) {
    this.visibleMemory.capture(request.messages)
    this.assembledMail = new Set(request.messages.flatMap(m => m.source?.kind === 'agent-message' && m.id ? [m.id] : []))
  }
  consumeUnsentPeerStep(turn:number,step:number) {
    if (this.supersededStep?.turn !== turn || this.supersededStep.step !== step) return false
    delete this.supersededStep
    return true
  }
  private mediaTokens?: (session:Session)=>number
  constructor(private store: Store, private library: ExperienceLibrary, private operations: Operations,
    private task: TaskId, private cwd: string, private home: string, private window: string, private actor: string,
    private owner: WindowOwner, private revoked: AbortSignal, private windowBytes: number, private prices:Record<string,ModelPrice>={}, private peers?: ParallelAgents,private writer?:WriterGuard,
    private readonly composerInputs?: ComposerInputs,private readonly windowContext?:WindowRuntimeContext) {
    windowContext?.attach(store,task,home)
    if(windowContext&&actor==='main')windowContext.rotationTail=()=>{
      const row=this.taskRow()
      if(!row.compose?.native||row.compose.surface==='chat'||row.compose.handoffReadOnly||row.state!=='working')return ''
      return rotationWorkingLines(this.store,row,this.rotationSnapshot(),'live').join('\n')
    }
  }
  private taskRow() { return this.store.task(this.task) }
  private get principal(){return principalFor(this.taskRow(),this.actor)}
  private alias(ref:HandleRef){return projectRef(this.store,this.taskRow(),this.principal,ref)}
  private unwrap(value:string,kind?:HandleRef['kind']){return resolveProjection(this.store,this.taskRow(),this.principal,value,kind)}
  private id(value:string,kind:HandleRef['kind']){return handlePattern.test(value)?this.unwrap(value,kind).id:value}
  private workerResult(raw:string){
    const result=JSON.parse(raw)
    if(typeof result.worker!=='string')return raw
    const worker=this.alias({kind:'W',id:result.worker})
    const evidence=Array.isArray(result.evidence)?result.evidence.flatMap((id:unknown)=>{
      const j=this.rt.jobs.find(row=>row.id===id)
      const handle=j&&this.alias({kind:'J',id:j.id,...(j.resultDigest?{digest:j.resultDigest}:{})})
      return handle?[handle]:[]
    }):undefined
    return JSON.stringify({...result,worker,evidence})
  }
  private collaborationResult(raw:unknown):unknown{
    if(typeof raw==='string'){
      try{return this.collaborationResult(JSON.parse(raw))}catch{return safeText(raw,300)}
    }
    const value=object(raw)
    if(!value)return raw
    if(typeof value.worker==='string'&&value.worker.startsWith('worker-'))return JSON.parse(this.workerResult(JSON.stringify(value)))
    if(value.peer&&value.worker)return {peer:this.collaborationResult(value.peer),worker:this.collaborationResult(value.worker)}
    if(typeof value.id==='string'){
      const mail=visibleMail(this.store,this.taskRow(),value.id)
      if(mail)return projectSent(this.store,this.taskRow(),{id:mail.id,phase:mail.phase,sequence:mail.seq})
      return {state:value.state??value.status,role:value.role??value.name}
    }
    return {state:value.state,content:value.content,report:value.report}
  }
  private canonicalPayload(value:unknown){
    if(typeof value!=='string'||!value.trimStart().startsWith('{'))return value
    let body:Record<string,unknown>
    try{body=envelope(value,'payload')}catch{return value}
    if(!('ref' in body&&'grant' in body))return value
    const decoded=decodeMemory(this.store,this.taskRow(),body)
    if(Array.isArray(decoded.materials))decoded.materials=decoded.materials.map(m=>decodeMemory(this.store,this.taskRow(),m))
    return JSON.stringify(decoded)
  }
  private get rt() { return this.taskRow().runtime! }
  private guard() {
    this.writer?.check()
    if (!this.owner.current() || this.revoked.aborted) throw new HippoError('WINDOW_RETIRED', '此窗口已交回执行权')
  }
  private async navigate<T>(requestSignal:AbortSignal,run:(ctx:ProjectionContext,goal:number)=>Promise<T>):Promise<T> {
    const signal=AbortSignal.any([requestSignal,this.revoked]),goal=this.rt.goal
    const trust=this.store.trust,revision=trust.db.prepare('SELECT total_changes() AS own, data_version AS external FROM pragma_data_version')
    let authorityChanged=true,checkedAtChangeCount=-1,reset:NodeJS.Immediate|undefined
    const recheck=(final=false)=>{
      signal.throwIfAborted()
      this.guard()
      // Every Store commit writes this SQLite connection. Reuse the goal between writes, while polling live ownership.
      const own=Number(revision.get()!.own)
      if((own!==checkedAtChangeCount||final)&&this.rt.goal!==goal)throw new HippoError('WINDOW_RETIRED','导航所属目标已变更')
      checkedAtChangeCount=own;authorityChanged=false
    }
    // One Store commit invalidates the window immediately. Avoid cloning the same task once per file in one I/O batch.
    const guard=()=>{
      signal.throwIfAborted()
      if(authorityChanged)recheck()
      else this.writer?.check()
      reset??=setImmediate(()=>{authorityChanged=true;reset=undefined})
    }
    // Repeated checks of one candidate reuse only an unchanged decision from this same call.
    // total_changes covers this connection, data_version covers other connections, and grants can expire between both.
    const decisions=new Map<string,boolean>()
    let own=-1,external=-1,policy:ReturnType<typeof trust.fileReadPolicy>
    const refresh=()=>{
      const state=revision.get()!,at=Date.now()
      if(state.own!==own||state.external!==external||at>=policy.expires){
        decisions.clear();own=Number(state.own);external=Number(state.external);policy=trust.fileReadPolicy(at)
        return true
      }
      return false
    }
    const decision=(path:string)=>{
      const prior=decisions.get(path)
      if(prior!==undefined)return prior
      const answer=policy.allows(path)
      decisions.set(path,answer)
      return answer
    }
    const allowed=(path:string)=>{refresh();return decision(path)}
    const allowedBatch=(paths:readonly string[])=>{
      for(let attempt=0;attempt<3;attempt++){
        guard();refresh()
        const visible=new Set(paths.filter(decision))
        if(!refresh())return visible
      }
      throw new HippoError('TRUST_CHANGED','工作区授权在扫描期间持续变化，请重新获取地图')
    }
    const unsubscribe=this.store.subscribe(()=>{authorityChanged=true})
    try{
      recheck()
      const result=await run({cwd:this.cwd,signal,guard,allowed,allowedBatch},goal)
      recheck(true)
      return result
    }finally{unsubscribe();if(reset)clearImmediate(reset)}
  }
  private file(id: string) { return join(this.home, 'tasks', this.task, 'evidence', digest(id) + '.txt') }
  private checkFinalAck(exec:ToolExecution,message:string,state:string) {
    const task=this.taskRow(),session=exec.agent?.session,events=session?.snapshotEvents()??[]
    const step=events.findLast(e=>e.type==='step/start'),reply=events.findLast(e=>e.type==='assistant/message')
    const calls=reply?.data.message.content.filter(b=>b.type==='tool-call')??[]
    if(state!=='ACCEPTED'||this.actor!=='main'||task.compose?.toolBinding!=='h3'||session?.id!==this.window||
       !step||!reply||reply.data.interrupted||step.data.turn!==reply.data.turn||step.data.step!==reply.data.step||
       calls.length!==1||calls[0]?.id!==exec.callId||!reply.data.message.content.some(b=>b.type==='text'&&b.text.trim()))
      throw new HippoError('ACK_DELIVERY','Final review requires an accepted handoff and a complete user-facing answer in this same assistant response with a single ACK call. Otherwise acknowledge normally.')
    const outstanding=this.store.snapshot().mail?.find(m=>m.id!==message&&m.task===task.id&&m.targetGoal===this.rt.goal&&m.handoff&&
      m.expires>now()&&!['ACCEPTED','REJECTED'].includes(m.acks?.at(-1)?.state??''))
    if(outstanding)throw new HippoError('ACK_DELIVERY','Another handoff still needs a decision: '+outstanding.id+'. Acknowledge without closing your turn.')
  }
  private confirmedRead(path:string) {
    this.store.trust.assert({category:'file',action:'read',risk:'read',path})
    const task=this.taskRow()
    const op=projectName(path)&&this.rt.toolOperations?.findLast(o=>o.task===task.id&&o.owner===task.agentId&&o.actor===this.actor&&o.goal===this.rt.goal&&o.target===path&&o.capability==='file.read'&&o.phase==='CONFIRMED'&&o.fileDigest)
    if(!op)throw new HippoError('HANDOFF_SOURCE','Read this project-relative file in the current task before referencing it.')
    return {path,sha256:op.fileDigest!,receipt:op.id}
  }
  /** H3 admission is synchronous. Only an already witnessed, bounded file version can leave this draft. */
  private handoffFile(path:string,payload:unknown) {
    const source=this.confirmedRead(path),full=join(this.cwd,path)
    if(!samePath(realpathSync(full),full))throw new HippoError('HANDOFF_SOURCE','Redirected file.')
    const fd=openSync(full,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0))
    let raw:string
    try {
      const st=fstatSync(fd)
      if(!st.isFile()||st.nlink!==1||st.size>8000)throw new HippoError('HANDOFF_SOURCE','Full-text handoff requires a small regular text file.')
      const bytes=Buffer.alloc(st.size)
      let offset=0
      while(offset<bytes.length){
        const n=readSync(fd,bytes,offset,bytes.length-offset,offset)
        if(!n)break
        offset+=n
      }
      if(offset!==bytes.length||fstatSync(fd).size!==bytes.length||digest(bytes)!==source.sha256)
        throw new HippoError('HANDOFF_SOURCE','The file changed since the confirmed read. Read its current version first.')
      raw=utf8(bytes)
      if(hasSecrets(raw)||safeText(raw,raw.length)!==raw)throw new HippoError('HANDOFF_SOURCE','This source contains protected content.')
    } finally { closeSync(fd) }
    const lines=raw.replace(/^\uFEFF/u,'').replaceAll('\r\n','\n').split('\n')
    if(lines.at(-1)==='')lines.pop()
    const seen=this.rt.toolOperations?.some(op=>{
      if(op.target!==path||op.fileDigest!==source.sha256||op.goal!==this.rt.goal||op.actor!==this.actor||op.owner!==this.taskRow().agentId||op.phase!=='CONFIRMED'||!op.plainReceipt||op.capability!=='file.read')return false
      const view=object(readToolReceipt(this.home,op).value)
      return view?.offset===1&&view.totalLines===lines.length&&Array.isArray(view.lines)&&view.lines.length===lines.length&&
        view.lines.every((line,i)=>line?.number===i+1&&line.text===lines[i])
    })
    if(!seen)throw new HippoError('HANDOFF_SOURCE','The complete source must be visible in a confirmed native read before forwarding it.')
    const metadata=payload===undefined?{}:envelope(payload,'payload')
    if(Object.hasOwn(metadata,'raw')||Object.hasOwn(metadata,'source_file'))throw new HippoError('HANDOFF_SOURCE','Supply the source once, in source_file.')
    return {text:JSON.stringify({raw,...metadata}),sourceSHA256:source.sha256}
  }
  private authorize(scope:Context,exec:ToolExecution,decision:PreToolDecision,reuse=false,classification?:SideEffect):ProjectToolDecision {
      const deny=(reason:string)=>{
        if(this.actor==='main' && this.owner.current() && this.rt.loop) this.store.change(this.task,'loop.permission',safeText(reason,200),r=>{r.loop!.denied='tool:'+exec.callId})
        return {kind:'deny' as const,reason}
      }
      if (decision.kind !== 'allow') {if(decision.kind==='deny')deny(decision.reason);return decision}
      if (!this.owner.current()) return { kind: 'deny', reason: 'Window retired. Use the active task window.' }
      const arm=this.store.workspacePolicy?.experimentArm
      if(!armAllows(arm,exec.name))return {kind:'deny',reason:'This collaboration tool is disabled in this workspace.'}
      const parameters=object(exec.arguments)??{}
      const readOnly=readOnlyJob(exec.name,classification===undefined?undefined:classification==='read-only')
      // Team discovery still requires its team grant. Only the registered workflow joins project reads.
      const projectRead=reads.has(exec.name)&&(exec.name!=='skill'||readOnly)||
        exec.name==='hippo_workflow'&&readOnly&&this.actor==='main'
      if(exec.name==='hippo_prepare_handoff'){
        const def=exec.agent&&scope.tools.get(exec.name,exec.agent,exec.toolSet)
        if(!def||!this.registered.has(def)||this.actor!=='main'||this.taskRow().compose?.surface!=='chat'||
          typeof parameters.markdown!=='string'||Object.keys(parameters).some(k=>k!=='markdown'))
          return deny('Handoffs require the original Chat tool and selected Markdown.')
        return decision
      }
      let recipientId:AgentId|undefined
      try {
        const memory=exec.name==='hippo_memory'?memoryRequest(decodeMemory(this.store,this.taskRow(),parameters.request)):undefined
        if(memory?.action==='pull'){
          const m=this.store.memory,policy=this.store.workspacePolicy
          if(!m||!policy)throw new HippoError('MEMORY_DENIED','Memory exchange is unavailable.')
          m.inspectPull({space:policy.id,agent:this.taskRow().agentId},memory.grant,memory.ref,memory.parts??[])
        }
        if(exec.name==='hippo_handoff'||exec.name==='hippo_message'||memory?.action==='grant'){
          if(!this.peers)throw new HippoError('PEER_MISSING','This task has no peer directory.')
          const row=this.taskRow()
          const address=memory?.action==='grant'?memory.to:parameters.to
          recipientId=this.peers.resolveRecipient(row.agentId,this.recipients.get(exec.token)??(typeof address==='string'&&handlePattern.test(address)?this.id(address,'A'):address),memory?.action==='grant')
          if(exec.name==='hippo_handoff'){
            const h=mailEvidence(this.store,row,parameters.handoff)
            if(parameters.source_file!==undefined&&arm==='D')throw new HippoError('EXPERIMENT_PAYLOAD','Use a pinned memory handoff in this workspace.')
            if(parameters.memory!==undefined){
              if(arm==='C'||typeof parameters.memory!=='string'||!projectName(parameters.memory)||parameters.payload!==undefined||parameters.source_file!==undefined)
                throw new HippoError('HANDOFF_SOURCE','Choose one authorized memory source file.')
              this.store.trust.assert({category:'file',action:'read',risk:'read',path:parameters.memory})
            }else{
            const body=this.handoffBodies.get(exec.token)??(parameters.source_file===undefined
              ?{text:this.canonicalPayload(parameters.payload??h.intent)}
              :this.handoffFile(String(parameters.source_file),parameters.payload))
            const {text}=this.peers.prepareMessages(row,recipientId,parameters.key??exec.callId,body.text,h)
            this.handoffBodies.set(exec.token,{...body,text})
            }
          }
        }
        if(exec.name==='hippo_ack'){
          if(!this.peers)throw new Error('This task has no peer mailbox.')
          const input=envelope(parameters.interpretation,'interpretation'),message=this.id(String(parameters.message),'H')
          const {a}=this.peers.checkAcknowledgment(this.task,this.window,message,input)
          if(input.finish_after_ack===true)this.checkFinalAck(exec,message,a.state)
        }
      }catch(error){return {kind:'deny',reason:error instanceof Error?error.message:'Invalid collaboration arguments.'}}
      if (this.peers || this.taskRow().compose?.strategy) {
        const access=this.peers?this.store.peer(this.taskRow().agentId).access:'draft'
        const shared=this.taskRow().compose?.strategy==='shared' && this.actor==='main'
        const collaborationTool=['hippo_workspace','hippo_collaborate','hippo_handoff','hippo_ack','hippo_memory'].includes(exec.name)&&this.actor==='main'
        const treeTool=['subagent','subagent_fork','list_subagent_models','list_agents','send_message','wait_agent'].includes(exec.name)
        const goalTool = this.actor === 'main' && Boolean(this.rt.objective) && ['get_goal','update_goal'].includes(exec.name)
        const allowed=collaborationTool||goalTool||projectRead || ['hippo_message','hippo_delegate','hippo_adopt_skill','ask_user_question'].includes(exec.name) || ['hippo_stage_file','hippo_integrate'].includes(exec.name)&&shared&&access==='draft' || treeTool && this.actor==='main' && this.rt.team
          || access==='draft' && !shared && ['edit','write','hippo_integrate','bash','pwsh'].includes(exec.name)
        if (!allowed) return deny('This tool is outside the current project permissions. Use data pasted in the conversation directly, hippo_evidence for an attached file, or glob/read for project files.')
        const args=object(exec.arguments)??{}
        if (!peerFileAllowed(this.cwd,exec.name,args)) return {kind:'deny',reason:'Use a file or search path inside this Agent workspace.'}
        if (exec.name==='bash' || exec.name==='pwsh') {
          const policy=exec.agent && scope.get('sandboxPolicy')?.resolve({session:exec.agent.session})
          const shell=scope.get('shell')
          if (!shell?.sandboxMode || !policy || policy.mode==='danger-full-access' || !samePath(policy.workspaceRoot,this.cwd) ||
              policy.additionalWritableRoots?.length || args.sandbox_permissions || args.run_in_background || !isCheck(String(args.command??''))) return {kind:'deny',reason:'This draft only permits foreground project checks in the shell. Analyze pasted data directly. For a message attachment use hippo_evidence with its supplied ref. For project files use glob/read; hippo_evidence file:<relative path> gives the digest of a file already read.'}
        }
      }
      if (this.actor !== 'main' && !projectRead) {
        const allowed = this.rt.workers.find(w => w.id === this.actor)?.files ?? []
        const path = localPath(this.cwd,object(exec.arguments)?.file_path)
        if (!['edit','write'].includes(exec.name) || !path || !allowed.includes(path)) return {kind:'deny',reason:'This file is outside the assigned draft.'}
      }
      const rt = this.rt
      const previous = rt.jobs.find(j => j.window !== this.window && j.actor === this.actor && j.status === 'running' && !recordedReadOnly(rt,j))
      if (!readOnly && previous) return { kind: 'deny', reason: 'Read the running original job via hippo_evidence: ' + previous.id }
      const args = object(exec.arguments)
      const entries=Object.entries(args??{}).sort(([a],[b])=>a.localeCompare(b))
      const intent=digest(JSON.stringify([exec.name,entries])), effect=digest(JSON.stringify([exec.name,entries.filter(([k])=>k!=='description')]))
      if (!readOnly && exec.name !== 'hippo_operation' && rt.jobs.some(j => j.status === 'unknown' && (j.intent===intent || j.effect===effect))) {
        return { kind: 'deny', reason: 'This original operation has an unknown outcome after interruption. Inspect its evidence or project state before choosing another action.' }
      }
      const loop=rt.loop, path=localPath(this.cwd,args?.file_path)
      const protectedPath=path && loop && Object.hasOwn(loop.contract.preserved,path)
      if(protectedPath && ['edit','write'].includes(exec.name))return deny('This input is protected by the task acceptance conditions.')
      const knownOutcome=exec.name==='hippo_operation' && (args?.action==='lookup' || rt.operations.some(o=>o.key===args?.key && o.hash===digest(typeof args?.payload==='string'?args.payload:'')))
      if(loop && !readOnly && !knownOutcome && (rt.jobs.some(j=>j.status==='unknown'&&!recordedReadOnly(rt,j) &&
        !(j.name==='hippo_operation' && rt.operations.some(o=>o.job===j.id && ['confirmed','failed'].includes(o.status)))) ||
        rt.operations.some(o=>o.status==='unknown'))){
        return {kind:'deny',reason:'An earlier operation has an unknown outcome. Inspect its original receipt first.'}
      }
      const repair=!!loop && (loop.continuations>0 || loop.recovery===true)
      const objectiveStart=loop ? this.taskRow().messages[loop.contract.firstInput]?.time : undefined
      const repeated=rt.jobs.find(j=>(j.goal===rt.goal || objectiveStart!==undefined&&j.start>=objectiveStart) && j.actor===this.actor && j.status==='succeeded' && (j.effect===effect || j.intent===intent) &&
        (j.window!==this.window || j.goal!==rt.goal || j.iteration!==(loop?.iteration??1)))
      if(loop && repeated?.goal===rt.goal && isCheck(repeated.command) && rt.accepted?.job===repeated.id && currentVerification(this.taskRow(),this.cwd)){
        return {kind:'deny',reason:'The saved check still covers these inputs. Read its receipt '+repeated.id}
      }
      if((!reuse || loop?.recovery || (loop?.continuations??0)>0) && loop && repeated && !readOnly && exec.name!=='hippo_operation' && !isCheck(typeof args?.command==='string'?args.command:'')){
        return {kind:'deny',reason:'Already confirmed. Read the original receipt '+repeated.id}
      }
      if(repair && this.actor==='main' && !readOnly){
        const cmd=typeof args?.command==='string'?args.command.trim():''
        const test=['pwsh','bash'].includes(exec.name) && !!loop.contract.test && isCheck(cmd) &&
          (loop.contract.test==='*'||loop.contract.test===cmd) && !args?.run_in_background && !args?.sandbox_permissions
        const c=loop.contract
        const inspected=path && c.mayRepairCode && !!c.test && c.editPaths.length===0 && !/(?:^|\/)(?:tests?|spec)(?:\/|\.)|\.(?:test|spec)\./iu.test(path) &&
          rt.jobs.some(j=>j.goal===rt.goal&&j.actor==='main'&&j.name==='read'&&j.path===path&&j.status==='succeeded')
        const edit=['edit','write'].includes(exec.name) && path && (c.artifacts.some(a=>a.path===path)||c.editPaths.includes(path)||inspected)
        const lookup=exec.name==='hippo_operation' && args?.action==='lookup'
        if(!test&&!edit&&!lookup)return deny('The verified repair scope does not authorize this side effect.')
        if(unresolvedEffects(this.taskRow()).length && !lookup)return deny('Resolve the original operation before issuing another side effect.')
      }
      if(recipientId){
        this.recipients.set(exec.token,recipientId)
        return {kind:'allow',recipientId}
      }
      return decision
  }
  private startJob(exec:ToolExecution,id:string,actor=this.actor,classification?:SideEffect) {
      const rt=this.rt,loop=rt.loop,args=object(exec.arguments),path=localPath(this.cwd,args?.file_path)
      const entries=Object.entries(args??{}).sort(([a],[b])=>a.localeCompare(b))
      const intent=digest(JSON.stringify([exec.name,entries])),effect=digest(JSON.stringify([exec.name,entries.filter(([k])=>k!=='description')]))
      const command = typeof args?.command === 'string' ? args.command.trim() : ''
      const label = safeText([exec.name, args?.file_path ?? args?.pattern ?? args?.command ?? args?.ref ?? args?.role ?? ''].filter(Boolean).join(' · '), 280)
      const j: Job = { id, window: this.window, actor, name: exec.name, label, goal: rt.goal,
        status: 'running', start: now(), intent,effect, ...(loop?{iteration:loop.iteration,generation:loop.generation}:{}), ...(path ? { path } : {}), ...(isCheck(command) ? { command } : {}) }
      const operation=rt.toolOperations?.find(o=>o.id===id)
      if(!operation&&classification!==undefined)j.readOnly=classification==='read-only'
      if (isCheck(command)||isMutationOperation(operation,j)) {
        const contract=rt.loop?.contract
        const task=this.taskRow(),coveragePaths=new Set<string>()
        if(actor==='main'&&isNodePatchCheck(command,this.cwd)){
          for(const path of [...projectWriteScope(task).paths,...mutationPaths(task,process.platform).filter(p=>p.location==='cwd').map(p=>p.path)]){
            if(this.store.trust.decision({category:'file',action:'read',risk:'read',path}).allowed&&
              /^[0-9a-f]{64}$/u.test(readMutationPath(this.home,task,this.cwd,'cwd',path)))coveragePaths.add(path)
          }
        }
        j.before=stamp(this.cwd,[...projectPaths(task),...coveragePaths,...(path?[path]:[]),...(contract?.artifacts??[]).map(a=>a.path),...Object.keys(contract?.preserved??{})])
      }
      captureFile(this.home,this.task,this.cwd,j,'before')
      this.store.change(this.task, 'job.started', label, r => {noteHistoryAppend(r,'jobs',j.id);r.jobs.push(j)})
      if(actor===this.actor)this.calls.set(exec.callId, j.id)
      return j
  }
  bind(scope:Context,agent:Agent,generation:number,child=false) {
    const actor=child?'native:'+agent.session.id:this.actor
    if(!child){
      let selection:ToolExecution['toolSet']
      let definitions:ReadonlyMap<string,ToolDefinition>|undefined
      scope.on('system-prompt/assemble',(_assembly,context,next)=>{
        if(context.scope===agent){
          selection=context.toolSet
          definitions=selection?.view(agent)
        }
        return next()
      })
      this.readWireTools=(exec)=>{
        const wire=this.admittedTools,selected=exec?.toolSet??selection
        if(!wire||!selected||!definitions||selected!==selection)return undefined
        const active=selected.view(agent)
        // Executor and prompt providers may wrap several native definitions into a single wire tool.
        // Only the native assembly supplies the ordered wire list. A changed backing set needs a fresh assembly.
        if(active.size!==definitions.size||[...definitions].some(([name,def])=>active.get(name)!==def))return 'invalidated'
        return wire
      }
    }
    const owned=new Map<ToolDefinition,string>()
    if(!child)for(const name of ['hippo_evidence','hippo_outline','hippo_project_map','hippo_prepare_handoff','hippo_adopt_skill','hippo_peers','hippo_inbox','hippo_message','hippo_delegate','hippo_integrate','hippo_operation','hippo_stage_file','hippo_workspace','hippo_collaborate','hippo_handoff','hippo_ack','hippo_memory']){
      const def=scope.tools.get(name,agent)
      if(def && this.registered.has(def))owned.set(def,name)
    }
    bindToolOperations(scope,{store:this.store,task:this.task,window:this.window,generation,agent,actor,cwd:this.cwd,home:this.home,owned,...(this.operations.origin?{operationOrigin:this.operations.origin}:{}),
      rotationSnapshot:(exec?:ToolExecution)=>this.rotationSnapshot({},exec),
      ...(this.windowContext?{adoptedBaselines:this.windowContext.adoptedBaselines}:{}),
      historyOnly:this.taskRow().compose?.toolBinding!=='h3',writer:this.writer,
      current:()=>this.owner.current()&&!this.revoked.aborted,
      authorize:(exec,reuse,effect)=>this.authorize(scope,exec,{kind:'allow'},reuse,effect),
      canReadSkill:id=>Boolean(this.library.qualifyRead(this.taskRow(),id)),
      confirmedMap:(exec,text)=>{
        const map=this.pendingMaps.get(exec.token)
        this.pendingMaps.delete(exec.token)
        if(map&&map.text===text&&!exec.signal.aborted&&!this.revoked.aborted&&this.owner.current())
          registerObservationFrontier(this.store,this.task,this.window,map.goal,map.paths)
      },
      visibleRead: (path,args) => {
        if (child || actor!=='main' || !this.peers || !this.store.workspacePolicy) return
        const pin=this.visibleMemory.wholeRead(path,args)
        if (pin && this.store.memory?.canReuseFullPull({space:this.store.workspacePolicy.id,agent:this.taskRow().agentId},pin.receipt,pin.ref,pin.grant)) return pin
      },
      start:(exec,id,effect)=>this.startJob(exec,id,actor,effect),
      settle:(id,text,failed,commit)=>this.settleJob(id,text,failed,commit)})
  }
  private readonly registered=new WeakSet<ToolDefinition>()
  install(scope: Context, learningEnabled: boolean, handoff?: (markdown:string,callId:string,signal:AbortSignal)=>Promise<string>) {
    const selected=this.taskRow().compose?.modelId
    if(this.actor==='main'&&selected?.startsWith('dsh:')){
      let dirty=true,route:WindowPriceRoute|undefined
      scope.on('settings/document-updated',ns=>{if(ns==='llm-pi-ai')dirty=true})
      this.nativePriceRoute=()=>{
        if(!dirty)return route
        route=undefined
        try{
          const [,encodedProvider,encodedModel]=selected.split(':')
          const provider=decodeURIComponent(encodedProvider!),model=decodeURIComponent(encodedModel!)
          const settings=scope.get('settings')?.describe({redactSecrets:true}).find(s=>s.ns==='llm-pi-ai')
          const profiles=object(object(settings?.value)?.providers),profile=object(profiles?.[provider])
          const protocol=providerProtocols.find(p=>p===profile?.api)
          if(profile&&protocol&&typeof profile.baseURL==='string'&&Array.isArray(profile.models)&&profile.models.some(m=>object(m)?.id===model)){
            route={provider:generationEndpoint(protocol,profile.baseURL,model).href,model,protocol}
          }else if(!profile)route=fixedWindowRoute(selected,this.prices[selected])
        }catch{/* A profile without a verifiable endpoint provides no comparison route. */}
        dirty=false
        return route
      }
    }
    const legacy=this.taskRow().compose?.toolBinding!=='h3',untracked=legacy&&!this.rt.toolOperations?.length
    const checkTrust=(exec:ToolExecution)=>{
      const definition=exec.agent?scope.tools.get(exec.name,exec.agent,exec.toolSet):undefined
      const source=definition&&this.registered.has(definition)?'hippo':scope.tools.definitionSource(definition)
      return checkRegisteredToolTrust(this.store,this.cwd,exec.name,source,object(exec.arguments)??{},this.rt.loop?.contract.restrictions,definition,this.rt.team)
    }
    if(this.writer&&legacy)this.writer.untracked()
    if(untracked||this.writer&&legacy)scope.on('tools/execute',async(exec,next)=>{
      this.writer?.check();if(untracked)checkTrust(exec);return next()
    },{prepend:true})
    const meter=scope.get('tokenMeter')
    if(meter) this.mediaTokens=session=>meter.measure(session).totalTokens
    if(untracked)scope.on('tools/pre-execute',async(exec,next)=>{
      const effect=checkTrust(exec)
      const decision=this.authorize(scope,exec,await next(),false,effect)
      if(decision.kind==='allow')this.startJob(exec,'job-'+randomUUID(),this.actor,effect)
      return decision
    })
    const register: typeof scope.tools.register = (definition,options)=>{
      this.registered.add(definition)
      return scope.tools.register(definition,armAllows(this.store.workspacePolicy?.experimentArm,definition.name)?options:{...options,when:()=>false})
    }
    const attachmentHelp = this.actor === 'main' && this.taskRow().messages.some(message =>
      message.attachments?.some(item => item.kind === 'file'))
      ? ' For a file attached to this task, pass its supplied ref unchanged and use offset for additional pages.' : ''
    const composition = this.taskRow().compose
    if (composition?.surface === 'chat' || composition?.handoffReadOnly) {
      const handoffTool=composition.surface==='chat'&&this.actor==='main'&&handoff?defineTool({
        name:'hippo_prepare_handoff',description:'Prepare the selected Markdown handoff. The host alone checks whether the user has authorized dispatch.',
        parameters:{markdown:{type:'string',required:true}},output:textOutput,
        execute:({markdown},exec)=>{this.guard();return handoff(markdown,exec.callId,exec.signal)}
      }):undefined
      if(handoffTool)register(handoffTool,{when:()=>this.owner.current()})
      register(defineTool({name:'hippo_evidence', description:'Read a file explicitly attached to this Chat conversation. Pass the supplied attachment ref unchanged and use offset for additional pages.',
        parameters:{ref:{type:'string',required:true},offset:{type:'number'}}, output:textOutput, isConcurrencySafe:()=>true,
        execute:({ref,offset},exec)=>{
          const pin=handlePattern.test(ref)?this.unwrap(ref,'E'):undefined
          if(pin && pin.source!=='attachment')throw new HippoError('ATTACHMENT_INVALID','引用不属于本对话的附件')
          return this.readAttachment(pin?.id??ref.slice('attachment:'.length),offset??0,exec.signal)
        }}))
      return handoffTool
    }
    register(defineTool({ name: 'hippo_evidence', description: 'Read a task-local J/E job and evidence, W worker, S skill, H mail or prior window, O operation, or T related task. For job logs set tail to 1–4000 characters or use offset for pages of 10000. Use diagnostic for authorized canonical details. Legacy task references and file:<project-relative path> are accepted.' + attachmentHelp,
      parameters: { ref: { type: 'string', required: true }, offset: { type: 'number' },tail:{type:'number'},diagnostic:{type:'boolean'} }, output: textOutput,
      isConcurrencySafe: () => true, execute: ({ ref, offset,tail,diagnostic }, exec) => ref.startsWith('attachment:')
        ? this.readAttachment(ref.slice('attachment:'.length), offset ?? 0, exec.signal)
        : this.evidence(ref, offset ?? 0, exec.signal,tail,diagnostic) }))
    register(defineTool({name:'hippo_outline',description:'Show a structural outline of one project file. Use native read for source text, editing and file handoff.',
      parameters:{path:{type:'string',required:true},max_symbols:{type:'integer',description:'1 to 24; defaults to 16.'}},output:textOutput,isConcurrencySafe:()=>true,
      execute:(args,exec)=>this.navigate(exec.signal,async ctx=>{
        const count=args.max_symbols??16
        if(!Number.isSafeInteger(count)||count<1||count>24)throw new HippoError('NAVIGATION_ARGS','max_symbols must be between 1 and 24.')
        checkRegisteredToolTrust(this.store,this.cwd,'hippo_outline','hippo',args)
        const outline=await outlineFile(ctx,args.path)
        ctx.guard()
        this.store.trust.assert({category:'file',action:'read',risk:'read',path:outline.path})
        return renderOutline(outline,count)
      })}))
    register(defineTool({name:'hippo_project_map',description:'Find related source files and unit tests on demand, starting from 1–5 known project files. Confirm candidates with read or grep.',
      parameters:{seeds:{type:'array',items:{type:'string'},required:true},
        query_terms:{type:'array',items:{type:'string'},description:'Up to 8 terms of 3–64 characters.'},
        include_tests:{type:'boolean',default:true},include_acceptance:{type:'boolean',default:false}},output:textOutput,isConcurrencySafe:()=>true,
      execute:(args,exec)=>this.navigate(exec.signal,async(ctx,goal)=>{
        checkRegisteredToolTrust(this.store,this.cwd,'hippo_project_map','hippo',args)
        const result=await projectMap(ctx,args)
        ctx.guard()
        checkRegisteredToolTrust(this.store,this.cwd,'hippo_project_map','hippo',args)
        if(exec.agent?.session.id===this.window){
          if(legacy)registerObservationFrontier(this.store,this.task,this.window,goal,result.tierA)
          else this.pendingMaps.set(exec.token,{goal,text:result.text,paths:result.tierA})
        }
        return result.text
      })}))
    if (this.actor !== 'main') return
    const delegations=this.store.delegations
    if(delegations&&!this.store.workspacePolicy?.experimentArm&&delegations.canDelegate(this.taskRow())){
      register(defineTool({name:'hippo_workspace',
        description:'Delegate a distinct professional task when it needs an independent project directory, specialist context, or persistent work. For routine steps use the current session. Returns the actual result to this task. List only necessary authorized relative text files, one per line. Access read or draft (edits stay in a separate draft). Lifecycle temporary or persistent.',
        parameters:{role:{type:'string',required:true},assignment:{type:'string',required:true},files:{type:'string'},access:{type:'string'},lifecycle:{type:'string'}},output:textOutput,
        execute:async(args,exec)=>{
          const t=this.taskRow(),preset=this.rt.permissionPreset??t.compose?.permissionPreset??t.compose?.defaultPermissionPreset
          const draftAllowed=!t.compose?.handoffReadOnly&&this.store.workspacePolicy?.permission!=='read'&&(!this.peers||this.store.peer(t.agentId).access==='draft')&&!/read.only|plan/i.test(preset??'')&&!this.rt.plan
          return JSON.stringify(await delegations.delegate(t,this.cwd,args,draftAllowed,()=>this.guard(),exec.signal,id=>{
            const key='workspace/'+id
            this.store.commit('workspace.delegated',args.role,state=>{
              const row=state.tasks.find(task=>task.id===t.id)!
              const peer=state.peers?.find(p=>p.id===t.agentId)
              this.store.creation(state,key,t.id,'peer',(peer?.origin?.depth??0)+1)
              row.runtime!.workspaceDelegated=true
            },t.id)
          },async name=>{
            this.guard()
            const id=brandString<ToolCallId>('share-'+randomUUID())
            const read=await scope.tools.execute({calls:[{type:'tool-call',name:'read',id,arguments:JSON.stringify({file_path:name})}],
              signal:exec.signal,...(exec.agent?{agent:exec.agent}:{}),...(exec.toolSet?{toolSet:exec.toolSet}:{})})
            const result=read.results.find(r=>r.callId===id)?.result
            if(!result||result.isError)throw new HippoError('ASSIGNMENT_READ','来源任务没有获得文件读取授权：'+name)
            this.guard()
            return this.confirmedRead(name).sha256
          },this.prices[t.compose!.modelId]))
        }}))
    }
    if (learningEnabled || this.rt.activations?.length) {
      register(defineTool({
        name:'hippo_adopt_skill',
        description:'Only for an already pinned skill with a verified, visible successor listed by skill-updates. The runtime may reject adoption unless the task is saved, idle and its inputs still match.',
        parameters:{id:{type:'string',required:true},from:{type:'number'},to:{type:'number'}},output:textOutput,
        execute:async({id,from,to},exec)=>{
          this.guard()
          const job=this.calls.get(exec.callId)
          if (!job) throw Error('未登记当前窗口的升级操作')
          const selection=handlePattern.test(id)?this.unwrap(id,'S'):undefined
          if(selection?.revision!==undefined&&from!==undefined&&from!==selection.revision)throw new HippoError('SKILL_VERSION','指定的版本与当前技能引用不符')
          const pin=this.library.adoptSelection(this.taskRow(),selection?.id??id,job,{...(selection?.revision!==undefined||from!==undefined?{from:selection?.revision??from!}:{}),...(to!==undefined?{to}:{})})
          return this.library.readForWindow(this.taskRow(),pin.id,this.cwd,()=>this.guard(),exec.signal)
        }
      }),{when:()=>this.owner.current()})
    }
    if(this.taskRow().compose?.strategy==='shared'&&this.actor==='main'){
      register(defineTool({name:'hippo_stage_file',description:'Stage a shared file against its confirmed current read. Supply content or one exact local patch. For new files use base absent. Inspect by path only.',
        parameters:{path:{type:'string',required:true},base:{type:'string'},content:{type:'string'},draft_base:{type:'string'},patch:{type:'object',additionalProperties:false,properties:{before:{type:'string',required:true},after:{type:'string',required:true}}}},output:textOutput,execute:async(args)=>{
          this.guard()
          return JSON.stringify(await stageSharedRequest(this.home,this.taskRow(),this.actor,args,()=>this.guard(),sha=>
            this.store.change(this.task,'stage.committed','已核对暂存文件版本',rt=>{rt.sharedStageDigest=sha})))
        }}))
    }
    const svc=this.store.collaboration
    if(svc&&this.actor==='main')register(defineTool({name:'hippo_collaborate',description:'Describe the goal, role, depends_on (empty for known independence), shared_contract, interaction (fire-and-forget or iterative), optional files and access. Use action plan or execute, or release with to.',
      parameters:{request:{type:'string',required:true}},output:textOutput,execute:async({request},exec)=>{
        this.guard();const facts=envelope(request,'collaboration')
        if(Array.isArray(facts.depends_on))facts.depends_on=facts.depends_on.map(v=>typeof v==='string'&&handlePattern.test(v)?this.unwrap(v).id:v)
        if(typeof facts.to==='string'&&handlePattern.test(facts.to))facts.to=this.id(facts.to,'A')
        const routed=await svc.route(this.taskRow(),this.window,facts,(role,goal,files)=>this.owner.delegate(role,goal,exec.signal,files,'receipt'),async(role,goal,key)=>{
          this.guard()
          const id=brandString<ToolCallId>('hippo-'+key)
          const batch=await scope.tools.execute({calls:[{type:'tool-call',name:'subagent',id,arguments:JSON.stringify({description:role,prompt:goal})}],signal:exec.signal,
            ...(exec.agent?{agent:exec.agent}:{}),...(exec.toolSet?{toolSet:exec.toolSet}:{})})
          const result=batch.results.find(r=>r.callId===id)?.result
          if(!result||result.isError)throw new HippoError('SUBAGENT_FAILED',result?.content.filter(c=>c.type==='text').map(c=>c.text).join('\n')||'DSH 委派没有返回回执')
          return JSON.stringify({call:id,content:result.content})
        })
        const view=object(routed)??{}
        const receipt=object(view.receipt), raw=receipt?.result??view.result
        return JSON.stringify({strategy:view.strategy,reason:view.reason,waitingFor:view.waitingFor,delivery:view.delivery??receipt?.state,
          next:view.next,...(raw!==undefined?{result:this.collaborationResult(raw)}:{})})
      }}))
    const peers=this.peers
    if (peers) {
      if(this.store.workspacePolicy&&this.actor==='main'){
        const fullText=this.store.workspacePolicy.experimentArm!=='D'
        const memoryHelp='Set memory to a permitted project file to publish, grant and deliver in one operation. Existing pinned materials can be sent by their ref and grant handles.'
        register(defineTool({name:'hippo_handoff',description:'Send a critical handoff with an explicit next action. Unverified conclusions remain claimed. '+(fullText?'For verbatim handoff, use source_file for a confirmed project read and optional payload as serialized metadata. Literal payload or serialized {raw,selection} also works. ':'')+(this.store.workspacePolicy.experimentArm==='C'?'':memoryHelp),
          parameters:{to:{...recipientAddress,required:true},key:{type:'string'},handoff:handoffSchema,payload:{type:'string'},...(this.store.workspacePolicy.experimentArm==='C'?{}:{memory:{type:'string' as const}}),...(fullText?{source_file:{type:'string' as const,description:'Project-relative path to a file you read. Sends its exact UTF-8 text in payload.raw.'}}:{})},output:textOutput,
          execute:async({key,handoff,memory},exec)=>{
            this.guard()
            const metadata=mailEvidence(this.store,this.taskRow(),handoff)
            if(memory!==undefined){
              const sent=await peers.sendMemoryHandoff(this.task,this.window,{operation:compositeOperation(exec),to:this.admittedRecipient(exec),path:String(memory),handoff:metadata,signal:exec.signal,current:()=>this.guard()})
              return JSON.stringify(projectSent(this.store,this.taskRow(),sent))
            }
            const body=this.handoffBodies.get(exec.token)
            if(!body)throw new HippoError('HANDOFF_SOURCE','Handoff body admission is missing.')
            const sent=await peers.send(this.task,this.window,{to:this.admittedRecipient(exec),key:key??String(exec.callId),handoff:metadata,text:body.text,kind:'request'},exec.signal)
            return JSON.stringify({...projectSent(this.store,this.taskRow(),sent),next:'The recipient works in a separate draft. Once your assigned work and checks are done, give your final response for review. Delivery is durable; polling or resending is unnecessary.'})
          }}))
        register(defineTool({name:'hippo_ack',description:'Use the local H handle of received mail. Read pinned materials. Decide accept, clarify or reject with next_action, scope and verification. If changed_files is empty, use scope "as-assigned". State any ambiguity. To deliver a final report on an accepted last item, include it alongside the single tool call with finish_after_ack:true.',
          parameters:{message:{type:'string',required:true,description:'Incoming mailbox handle from the received quote or inbox.'},interpretation:ackSchema},output:textOutput,
          execute:async({message:address,interpretation},exec)=>{
            this.guard()
            const message=this.id(address,'H')
            const input=envelope(interpretation,'interpretation')
            const ack=peers.acknowledge(this.task,this.window,message,input)
            if(input.finish_after_ack===true){
              try { this.checkFinalAck(exec,message,ack.state) } catch(error) {
                if(!(error instanceof HippoError)||error.code!=='ACK_DELIVERY')throw error
                return JSON.stringify({state:ack.state,message:address,submittedForVerification:false,next:error.message})
              }
              exec.concludeTurn()
              return JSON.stringify({state:ack.state,message:address,submittedForVerification:true})
            }
            const next=ack.state==='UNDERSTOOD'?'Decide on this same message now: ACCEPTED if you agree to act, otherwise CLARIFY or REJECTED.'
              :ack.state==='CLARIFY'?'Resolve the stated ambiguity with the sender before accepting.'
              :ack.state==='ACCEPTED'?'Carry out your agreed work in your own draft, verify it there, then give your final response for review.':undefined
            return JSON.stringify({state:ack.state,message:address,next})
          }}))
        register(defineTool({name:'hippo_memory',description:'Exchange a pinned Runtime record. publish a project-relative file path, optional byte ranges parts {label:{start,end}} and previous ref. grant same-workspace to with ref, rights, parts and expires. pull with grant, ref and parts. revoke a grant or inspect receipts.',
          parameters:{request:memorySchema},output:textOutput,execute:async({request},exec)=>{
            this.guard();const b=memoryRequest(decodeMemory(this.store,this.taskRow(),request)),row=this.taskRow(),a={space:this.store.workspacePolicy!.id,agent:row.agentId},m=this.store.memory!
            if(b.action==='publish'){
              const access={category:'file' as const,action:'read' as const,risk:'read' as const,path:String(b.path)}
              this.store.trust.assert(access)
              const text=utf8(await readBounded(this.cwd,String(b.path)));this.guard()
              const pin=await m.publish(a,text,String(b.path),[row.id+'/'+String(b.path)+'#'+digest(text)],b.parts??{},b.previous,()=>this.owner.current()&&!this.revoked.aborted&&this.store.trust.decision(access).allowed)
              return JSON.stringify({ref:this.alias(memoryIdentity(pin)),source:pin.source})
            }
            if(b.action==='grant'){
              const grant=m.grant(a,{space:a.space,agent:this.admittedRecipient(exec)},b.ref,b.rights,b.parts??[],Number(b.expires))
              return JSON.stringify({grant:this.alias({kind:'G',id:grant.grant}),ref:this.alias(memoryIdentity(grant.ref)),rights:grant.rights,parts:grant.parts})
            }
            if(b.action==='revoke')return JSON.stringify(m.revoke(a,String(b.grant)))
            if(b.action==='pull'){
              const covered=this.visibleMemory.granted(b.ref,b.grant)
              if(covered && m.canReuseFullPull(a,covered.receipt,b.ref,b.grant)){
                const {r,ranges}=m.inspectPull(a,b.grant,b.ref,b.parts??[])
                const spans=(b.parts??[]).map((name:string)=>({name,start:ranges[name]!.start,end:ranges[name]!.end}))
                return JSON.stringify({coveredBy:this.alias({kind:'E',source:'receipt',id:covered.receipt,digest:b.ref.sha}),source:covered.source,ref:this.alias(memoryIdentity(b.ref)),spans:spans.length?spans:[{start:0,end:Number(r.size)}],
                  next:'These UTF-8 byte ranges are present in the complete tool result at coveredBy. Use that original text.'})
              }
              const pull=await m.pull(a,b.grant,b.ref,b.parts??[],()=>this.owner.current()&&!this.revoked.aborted)
              const projected={ref:this.alias(memoryIdentity(pull.ref)),receipt:this.alias({kind:'E',source:'receipt',id:pull.receipt,digest:pull.ref.sha}),text:pull.text,parts:pull.parts,source:pull.source,bytes:pull.bytes}
              if(pull.parts.length || typeof pull.source!=='string')return JSON.stringify(projected)
              const output=JSON.stringify({...projected,next:'Use these complete pinned bytes for analysis. For a fresh local checksum and edit baseline, use read with offset:1. A strict subset of lines returns a numbered excerpt. Verify the final result before accepting its message.'})
              this.visibleMemory.remember(String(exec.callId),{receipt:pull.receipt,source:pull.source,ref:pull.ref,grant:b.grant,...lineSignature(pull.text)},output)
              return output
            }
            if(b.action==='receipts')return JSON.stringify(m.receipts(a).slice(-20).flatMap(r=>{const receipt=this.alias({kind:'E',source:'receipt',id:String(r.id),digest:String(r.sha)});return receipt?[{receipt,bytes:r.bytes}]:[]}))
            throw Error('无效记忆操作')
          }}))
      }
      register(defineTool({name:'hippo_peers',description:'List independent Agents in this project with stable addresses and lifecycle.',parameters:{},output:textOutput,
        isConcurrencySafe:()=>true,execute:async()=>{this.guard();return JSON.stringify(peers.members(this.taskRow().agentId).map(p=>({id:this.alias({kind:'A',id:p.id}),name:p.name,status:p.status})))}}))
      register(defineTool({name:'hippo_inbox',description:'Preview incoming and outgoing mail. New handoffs arrive in full at the next model step. Acknowledge a received incoming handoff for your current task using the mailbox id.',
        parameters:{after:{type:'number'}},output:textOutput,isConcurrencySafe:()=>true,execute:async({after})=>{
          this.guard();const row=this.taskRow(),rows=(this.store.snapshot().mail??[]).filter(m=>(m.senderTask===row.id||m.task===row.id)&&visibleMail(this.store,row,m.id))
          const offset=Number.isSafeInteger(after) && after!>=0 ? after! : 0
          return JSON.stringify({total:rows.length,next:Math.min(offset+20,rows.length),messages:rows.slice(offset,offset+20).map(m=>projectMail(this.store,row,row.agentId,m))})
        }}))
      register(defineTool({name:'hippo_message',description:'Send a durable message to an address from hippo_peers. For replies set reply_to to the incoming message ID. Set key to a stable unique id for retries. Optional file attaches a fixed snapshot of one project text file. The recipient passes artifact.ref unchanged to hippo_evidence to read it. Returns a mailbox receipt. The receiving Agent works independently.',
        parameters:{to:{...recipientAddress,required:true},text:{type:'string',required:true},kind:{type:'string'},reply_to:{type:'string'},key:{type:'string'},file:{type:'string'}},output:textOutput,
        execute:async(args,exec)=>{this.guard();const to=this.admittedRecipient(exec);const artifact=args.file ? await peers.artifact(this.taskRow(),this.cwd,args.file) : undefined;this.guard();const sent=await peers.send(this.task,this.window,{...args,to,...(args.reply_to?{reply_to:this.id(args.reply_to,'H')}:{}),...(artifact?{artifact}:{}),key:args.key||exec.callId},exec.signal);return JSON.stringify(projectSent(this.store,this.taskRow(),sent))}}))
    }
    register(defineTool({name:'hippo_delegate',description:'Delegate an independent investigation or a draft to a named DSH collaborator. Include the assignment, dependencies and expected evidence. Optional files is a newline-separated list of project-relative text paths to edit in isolation. Inspect returned evidence, integrate the draft and verify in the main project.',
      parameters:{role:{type:'string',required:true},goal:{type:'string',required:true},files:{type:'string'}},output:textOutput,
      isConcurrencySafe:() => true,execute:async({role,goal,files},exec) => this.workerResult(await this.owner.delegate(role,goal,exec.signal,files?.split(/\r?\n/u).filter(Boolean)))}),
      {when:() => this.actor === 'main' && this.owner.current() && this.rt.team})
    register(defineTool({name:'hippo_integrate',description:'Apply a returned worker draft to the current project after checking its parent goal and original files.',parameters:{worker:{type:'string',required:true}},output:textOutput,
      execute:({worker}) => this.owner.integrate(this.id(worker,'W'))}),{when:() => this.actor === 'main' && this.owner.current() && this.rt.team})
    if (this.operations.origin) register(defineTool({ name: 'hippo_operation', description: 'Submit once to the configured local operation service or look up an existing operation. Use the same key for the same intent. Unknown means query, never repeat the side effect.',
      parameters: { action: { type: 'string', required: true }, key: { type: 'string' }, payload: { type: 'string' } },
      output: textOutput, execute: async ({ action,key,payload }, exec) => {
        this.guard()
        const raw=await this.operations.request(this.task,action,key&&action==='lookup'?this.id(key,'O'):key,payload??'',exec.signal,this.calls.get(exec.callId))
        const result=JSON.parse(raw)
        const entry=(o:{id:string;status:string;result?:string})=>({ref:this.alias({kind:'O',id:o.id}),status:o.status,result:o.result})
        if(result.id)return JSON.stringify(entry(result))
        const candidates=result.candidates?.map((candidate:{id:string;status:string;key:string;created:string})=>({
          ...entry(candidate),key:candidate.key,created:candidate.created,
        }))
        return JSON.stringify({...result,...(candidates?{candidates}:{})})
      } }))
  }
  result(callId: string, full: string, failed: boolean) {
    const id = this.calls.get(callId)
    if (!id) return
    this.calls.delete(callId)
    if(this.rt.toolOperations?.some(o=>o.id===id))return
    this.settleJob(id,full,failed)
  }
  private settleJob(id:string,full:string,failed:boolean,commit?:(op:ToolOperation)=>void){
    const j = this.rt.jobs.find(x => x.id === id)!
    const text = safeText(full,full.length)
    captureFile(this.home,this.task,this.cwd,j,'after')
    mkdirSync(join(this.home, 'tasks', this.task, 'evidence'), { recursive: true })
    writeFileSync(this.file(id), text)
    const after = j.before ? stamp(this.cwd,Object.keys(j.before.files)) : undefined
    this.store.change(this.task, commit?'tool.receipt':'job.settled', commit?JSON.stringify({operationId:id}):j.label, rt => {
      const op=rt.toolOperations?.find(o=>o.id===id)
      if(commit&&op)commit(op)
      const row = rt.jobs.find(x => x.id === id)!
      if(op?.processExitCode!==undefined)row.processExitCode=op.processExitCode
      Object.assign(row, { status: op?.phase==='UNKNOWN'?'unknown':failed ? 'failed' : 'succeeded', output: safeText(text, 1000), resultBytes:Buffer.byteLength(text), resultDigest:digest(text), end: now(), ...(after ? { after } : {}) })
      if (!failed && row.actor === 'main' && op?.phase!=='UNKNOWN' && this.owner.current() && j.goal === rt.goal && isCheck(j.command) && after?.digest === j.before?.digest && after) {
        rt.accepted = { job: id, stamp: after }
      }
    })
  }
  private async readAttachment(id: string, offset: number, signal: AbortSignal) {
    this.guard()
    if (this.actor !== 'main' || !Number.isSafeInteger(offset) || offset < 0) throw new HippoError('ATTACHMENT_INVALID','附件读取位置无效')
    const data = this.taskRow().messages.flatMap(message => message.delivery === 'sent' ? message.attachments ?? [] : [])
      .find(item => item.kind === 'file' && item.file.attachmentId === id)
    if (data?.kind !== 'file') throw new HippoError('ATTACHMENT_INVALID','附件不属于本任务')
    const trust={category:'artifact' as const,action:'read' as const,risk:'read' as const,path:data.name}
    this.store.trust.assert(trust)
    if (!this.composerInputs) throw new HippoError('ATTACHMENT_INVALID','当前工作区无法读取附件')
    const result = await this.composerInputs.readFile(data.file, offset, signal)
    this.store.trust.assert(trust)
    this.guard()
    return result
  }

  private async evidence(ref: string, offset: number, signal: AbortSignal,tail?:number,diagnostic=false) {
    this.guard()
    if (!Number.isSafeInteger(offset) || offset < 0 || ref.length > 180) throw new Error('证据位置无效')
    const task = this.taskRow()
    if(tail!==undefined&&(!Number.isSafeInteger(tail)||tail<1||tail>4000||offset!==0))throw new Error('日志尾长为 1–4000 字符，不能同时指定偏移')
    const page=(text:string)=>tail===undefined?text.slice(offset,offset+10000):text.slice(-tail)
    const original=ref
    if(handlePattern.test(ref)){
      const identity=this.unwrap(ref)
      if(diagnostic)return JSON.stringify(identity)
      if(identity.kind==='H'&&identity.source==='mail'){
        const mail=visibleMail(this.store,task,identity.id)!
        if(mail.artifact&&this.peers)return this.peers.readArtifact(task.agentId,mail.id,offset)
        return page(JSON.stringify(projectMail(this.store,task,this.principal,mail)))
      }
      if(identity.kind==='H')ref='transcript:'+identity.id
      else if(identity.kind==='S')ref='skill:'+identity.id
      else if(identity.kind==='W'){
        const worker=this.rt.workers.find(w=>w.id===identity.id)!
        return JSON.stringify({worker:original,role:worker.role,status:worker.status,output:page(worker.result??'')})
      }else if(identity.kind==='T'){
        if(identity.source==='message'){const m=task.messages[identity.revision!]!;return page(safeText(m.text,m.text.length))}
        const related=relatedTask(this.store,task,identity.id)!
        return page(related.messages.filter(m=>m.from==='user'||m.from==='assistant').map(m=>m.from+' '+safeText(m.text,m.text.length)).join('\n'))
      }else if(identity.kind==='O'){
        const op=this.rt.operations.find(o=>o.id===identity.id)!
        return JSON.stringify({ref:original,status:op.status,result:page(op.result??'')})
      }else if(identity.source==='attachment')return this.readAttachment(identity.id,offset,signal)
      else if(identity.source==='receipt'){
        const receipt=this.store.memory!.receipts({space:this.store.workspacePolicy!.id,agent:task.agentId}).find(r=>r.id===identity.id)!
        return JSON.stringify({receipt:original,bytes:receipt.bytes,parts:JSON.parse(String(receipt.parts))})
      }else if(identity.kind==='J'||identity.kind==='E')ref=identity.id
      else throw new Error('请使用 hippo_memory 读取获授权的材料')
    }
    if(ref.startsWith('file:'))return JSON.stringify(this.confirmedRead(ref.slice(5)))
    if(ref.startsWith('mutations:')){
      const [id,pageText]=ref.slice('mutations:'.length).split('#')
      const manifest=this.rt.windows.find(w=>w.id===id)?.manifestRef
      if(this.actor!=='main'||!manifest)throw new HippoError('EVIDENCE_SCOPE','当前任务没有这份已封存的改动清单')
      const pageNumber=pageText===undefined?offset+1:Number(pageText)
      const result=readMutationManifestPage(this.home,task.id,manifest,pageNumber)
      for(const item of result.items){
        const row=object(item)
        if(!row||typeof row.path!=='string')throw new HippoError('MUTATION_MANIFEST_INVALID','改动清单包含无效的路径记录')
        this.store.trust.assert({category:'file',action:'read',risk:'read',path:row.path})
      }
      return JSON.stringify(result)
    }
    const handoff = /^handoff:([a-f0-9-]{36})#[a-f0-9]{64}$/u.exec(ref)
    if (handoff && this.rt.windows.some(w => w.id === handoff[1])) {
      const envelope = JSON.parse(readFileSync(join(this.home,'tasks',this.task,'windows',handoff[1] + '.request.json'),'utf8'))
      if (envelope.view_ref !== ref || digest(envelope.context) !== envelope.context_digest) throw new Error('交接证据摘要不一致')
      return envelope.context.slice(offset,offset+10000)
    }
    if (ref === 'state') return JSON.stringify(capsule(task, this.cwd)).slice(offset, offset + 10000)
    if (this.peers && ref.startsWith('peer:')) return this.peers.readArtifact(task.agentId,ref.slice(5),offset)
    if (ref === 'requirements') return JSON.stringify(task.messages.flatMap((m,i) => m.from === 'user' ? [{ ref: 'message:' + i, text: safeText(m.text,m.text.length) }] : [])).slice(offset,offset+10000)
    if (/^message:\d+$/u.test(ref)) {
      const text=task.messages[Number(ref.slice(8))]?.text ?? ''
      return safeText(text,text.length).slice(offset,offset+10000)
    }
    if (ref === 'transcripts') return JSON.stringify(this.rt.windows.filter(w=>w.transcript).map(w=>'transcript:'+w.id)).slice(offset,offset+10000)
    if (ref.startsWith('transcript:')) {
      const w=this.rt.windows.find(w=>w.transcript && 'transcript:'+w.id===ref)
      if (!w) throw new Error('当前任务没有这份窗口原文')
      return transcriptPage(this.home,this.task,w.id,offset)
    }
    if (ref==='skill-updates' && this.actor==='main') return JSON.stringify(this.library.updates(task))
    if (ref.startsWith('skill:')) {
      const result=await this.library.readForWindow(task,ref.slice(6),this.cwd,()=>this.guard(),signal,
        this.actor==='main'?undefined:{cwd:this.cwd,tools:[...reads]})
      return result.slice(offset,offset+10000)
    }
    if (/^[\da-f-]{36}\/job-[\da-f-]{36}$/u.test(ref)) return this.library.source(task,ref).slice(offset,offset+10000)
    if (ref.startsWith('worker-')) return JSON.stringify(this.rt.workers.find(w => w.id === ref&&(this.actor==='main'||w.id===this.actor)) ?? null).slice(offset,offset+10000)
    let job = this.rt.jobs.find(j => j.id === ref)
    if(job&&this.actor!=='main'&&job.actor!==this.actor)throw new HippoError('EVIDENCE_SCOPE','作业不属于当前成员')
    if (!job || job.name === 'hippo_evidence' && job.status === 'running') throw new Error('找不到可读取的作业证据')
    if (job.status === 'running') {
      await new Promise<void>((resolve,reject) => {
        const clear = () => { clearTimeout(timer); off(); signal.removeEventListener('abort', stop) }
        const done = () => { clear();resolve() }
        const stop = () => { clear();reject(signal.reason) }
        const timer = setTimeout(done, 12000)
        const check=()=>{if(this.rt.jobs.find(j=>j.id===ref)?.status!=='running'||!['working','cancelling'].includes(this.taskRow().state))done()}
        const off = this.store.subscribe(check)
        signal.addEventListener('abort',stop,{ once:true })
        if (signal.aborted) stop()
        else check()
      })
      this.guard()
      job = this.rt.jobs.find(j => j.id === ref)!
    }
    this.store.trust.assert(job.path?{category:'file',action:'read',risk:'read',path:job.path}:{category:'file',action:'read',risk:'read',tree:true})
    if (job.status === 'succeeded' && isCheck(job.command) && job.after && !job.after.coverage?.startsWith('bounded') &&
        job.before?.digest === job.after.digest && job.before.environment===job.after.environment && this.actor === 'main' &&
        job.goal===this.rt.goal && this.rt.accepted?.job!==job.id) {
      const current=stamp(this.cwd,Object.keys(job.after.files))
      if(current.digest===job.after.digest&&current.environment===job.after.environment&&!current.coverage?.startsWith('bounded'))
        this.store.change(this.task,'job.verified','当前窗口已核对原检查结果和工作区版本', r => { r.accepted = { job: job!.id, stamp: job!.after! } })
    }
    let output = job.output ?? ''
    if(job.end){
      output=readFileSync(this.file(ref),'utf8')
      if(job.resultDigest&&digest(output)!==job.resultDigest)throw new HippoError('EVIDENCE_DIGEST','证据内容与原回执不匹配')
    }
    const evidenceRef=this.alias({kind:'J',id:ref,...(job.resultDigest?{digest:job.resultDigest}:{})})
    return JSON.stringify({ id:evidenceRef??original,state:job.status,action:job.label,output:page(output),length:output.length })
  }
  /** Called inside the native AgentLoop, after tools and messages are assembled and before inference is admitted. */
  admit(request: Readonly<GenerateOptions>,session: Session,rotate: (decision: WindowDecision)=>void,providerOverflow=false) {
    this.guard()
    const task=this.taskRow(), rt=task.runtime!, model=task.compose!.modelId
    const price=this.prices[model], supplied=session.requestContext()?.contextWindow
    const configured=price?.context
    const useSettings=configured!==undefined && (supplied===undefined || configured<supplied)
    const fallback=task.compose!.requestBinding!=='h2' && model.startsWith('gpt-') ? 1_000_000 : null
    const capacity=useSettings ? configured : supplied ?? fallback
    this.admittedTools=request.tools
    this.lastCapacity=capacity
    const size=requestSize(request,session,({attachment})=>{
      const id=String(attachment.attachmentId),sha=id.replace(/^sha256:/u,'')
      if(!this.composerInputs||id!=='sha256:'+sha||!/^[0-9a-f]{64}$/u.test(sha))return false
      const saved=task.messages.filter(m=>m.delivery==='sent').flatMap(m=>m.attachments??[]).filter(a=>a.kind==='file'&&a.file.attachmentId===attachment.attachmentId)
      return saved.length>0&&saved.every(a=>a.kind==='file'&&a.file.bytes===attachment.bytes&&
        this.store.trust.decision({category:'artifact',action:'read',risk:'read',path:a.name}).allowed)
        &&!!this.alias({kind:'E',source:'attachment',id,digest:sha})
    })
    this.recoverableInput=size.recoverable
    if (!size.recoverable && this.mediaTokens) size.basis=Math.max(size.basis,this.mediaTokens(session))
    const main=rt.jobs.filter(j=>j.actor==='main')
    const jobs=main.filter(j=>j.window===this.window && !j.name.startsWith('hippo_'))
    const recent=jobs.slice(-3)
    const route=model.startsWith('dsh:')?this.nativePriceRoute?.():fixedWindowRoute(model)
    const charges=rt.charges.filter(c=>c.actor==='main' && !c.attempt?.auxiliary && c.model===model)
    const samples=charges.filter(c=>c.window===this.window)
    const lastRestore=observedRestoration(charges,route)
    const lastWrite=main.findLast(j=>['write','edit'].includes(j.name) && j.status==='succeeded')
    const checked=rt.accepted!==undefined && rt.accepted.stamp.digest===main.findLast(j=>j.after)?.after?.digest
    const busy=rt.jobs.some(j=>j.status==='running') || Boolean(rt.interactions?.length) || rt.workers.some(w=>w.status==='working')
    const unresolved=rt.operations.some(o=>o.status==='issued' || o.status==='unknown') || main.some(j=>j.status==='unknown')
    const tail=jobs.at(-1)
    const toolCheckpoint=Boolean(tail?.end && tail.status==='succeeded' && (checked || jobs.length>=2))
    const inspected=recent.filter(j=>reads.has(j.name) || (j.resultBytes ?? 0)>1000)
    const restoreJobs=lastRestore ? main.filter(j=>j.window===lastRestore.window) : []
    const firstTaskJob=restoreJobs.findIndex(j=>j.name!=='hippo_evidence')
    const recoveryReads=firstTaskJob<0 ? restoreJobs.length : firstTaskJob
    const pageTokens=(jobs:Job[])=>jobs.reduce((n,j)=>n+Math.ceil(Math.min(10000,j.resultBytes ?? 1000)/3),0)
    const readTokens=Math.max(pageTokens(inspected),pageTokens(restoreJobs.slice(0,recoveryReads)))
    // Use durable stamps for the forecast. A chosen transfer below rechecks the actual working tree.
    const version=main.findLast(j=>j.after)?.after ?? rt.baseline
    const pack=capsule(task,this.cwd,version,this.window)
    const dialogueCheckpoint=!jobs.length && pack.completeDialogue && pack.recentTurns.at(-1)?.role==='user'
      && pack.recentTurns.some(t=>t.role==='assistant')
    const checkpoint=toolCheckpoint || dialogueCheckpoint
    const recoveryCalls=Math.max(checked || dialogueCheckpoint ? 0 : 1,recoveryReads,Math.min(2,inspected.length))
    const snapshot=this.rotationSnapshot()
    const preview=windowWorkingText(this.store,task,pack,snapshot)
    const wire=projectWireEnvelope(preview,samples.flatMap(c=>c.state==='observed'&&c.input!==undefined&&c.decision?
      [Math.abs(c.decision.input-c.input)]:[]))
    if(this.windowContext&&session.id===this.window&&!request.purpose){
      const step=session.snapshotEvents().findLast(e=>e.type==='step/start')
      if(step){const key=this.windowContext.bind(request,step.data.turn,step.data.step);this.windowContext.observeRequest(request,key,wire.envelopeSyncWorkingBytes)}
    }
    const packet=textTokens(preview)+48
    let recoveryIds:ReadonlySet<string>|undefined
    const facts={ ...size,snapshot,estimatedAsyncTailAllowance:wire.estimatedAsyncTailAllowance,capacity, capacitySource:useSettings ? 'settings' as const : supplied!==undefined ? 'provider' as const
      : capacity===null ? 'unknown' as const : '1M-default' as const,
      output:request.maxTokens ?? 4096,packet,windowId:this.window,workingContextTailBytes:wire.envelopeSyncWorkingBytes,
      samples,taskHistory:rt.charges,...(route?{route}:{}),...(price?{price}:{}),recoveryCalls,rereadTokens:readTokens,
      ...(recoveryCalls&&rt.toolOperations?.length?{recoveryChargeIds:()=>recoveryIds??=knownRecoveryCharges(rt)}:{}),
      horizon:checked || !jobs.length ? 1 : Math.min(4,1+recent.length),
      ...(rt.limits.requests===undefined ? {} : {remainingRequests:Math.max(0,rt.limits.requests-rt.charges.length)}),
      checkpoint,busy,fragile:unresolved || Boolean(lastWrite && !checked) || recent.some(j=>j.status==='failed')
        || (!checked && pack.requirements.some(r=>!r.complete)),
      recoverable:size.recoverable && Buffer.byteLength(preview)<=32000,
      progress:samples.some(c=>c.state==='observed') && !rt.pendingWindow && rt.lastRotation!==rotationCursor(rt) }
    let decision=decideWindow(facts,providerOverflow)
    if (decision.action==='rotate') {
      const actualPack=capsule(task,this.cwd,undefined,this.window)
      const actualSnapshot=this.rotationSnapshot()
      const actualText=windowWorkingText(this.store,this.taskRow(),actualPack,actualSnapshot)
      decision=decideWindow({...facts,snapshot:actualSnapshot, packet:Math.max(packet,textTokens(actualText)+48),
        fragile:facts.fragile || Boolean(checked && !actualPack.lastVerified?.matchesCurrent),
        recoverable:facts.recoverable && Buffer.byteLength(actualText)<=32000},providerOverflow)
    }
    // A failed shadow write must not change the policy or prevent an otherwise admitted request.
    if(this.actor==='main'&&session.id===this.window&&!request.purpose){
      try{this.store.freshness.observe(task,this.window,decision)}catch{process.emitWarning('Hippo freshness observation unavailable',{code:'HIPPO_SHADOW_WRITE'})}
    }
    if (decision.action==='rotate') {
      saveTranscript(this.home,this.task,this.window,request)
      rotate(decision)
      throw new HippoError('WINDOW_RETIRED','已转入新的任务窗口')
    }
    if (decision.action==='hold') {
      const unknown=rt.toolOperations?.find(op=>op.phase==='UNKNOWN'||op.workspaceMutationUnknown)
      const external=rt.operations.find(op=>op.status==='unknown'||op.status==='issued')
      const reconcileRef=unknown?.id??external?.id
      const held={...decision,blockedWindowId:this.window,generation:snapshot.generation,blockedGeneration:snapshot.generation,
        requiredUserAction:decision.requiredUserAction??decision.userAction??decision.reason,
        ...(reconcileRef?{reconcileRef}:{}),...(snapshot.mutations.manifestRef?{manifestRef:snapshot.mutations.manifestRef}:{})}
      this.store.change(this.task,'window.held',decision.reason,r=>{ r.heldDecision=held; r.lastPolicy=decision.reason })
      throw new HippoError('WINDOW_HARD_LIMIT',decision.reason+(decision.requiredUserAction?'。'+decision.requiredUserAction:''))
    }
    this.decision=decision
  }
  capacityRefusal(identity:WindowIdentity,error:unknown) {
    const code=error instanceof HippoError?error.code:'CAPACITY_FAILED'
    this.store.change(this.task,'model.rejected',JSON.stringify({...identity,attemptId:randomUUID(),stage:'assembly',
      decision:code==='WINDOW_RETIRED'?'ROTATE_WINDOW':'FAIL_CLOSED',reason:code}),()=>{})
  }
  openRequest(chat:ChatRequest, signal:AbortSignal, sessionId:string|undefined, h2:{identity:WindowIdentity;describe:DescribeRequest;effort:string|null},endpoint?:string,protocol?:import('./provider-wire.ts').ProviderProtocol) {
    this.guard()
    const t=this.taskRow(),rt=t.runtime!,model=rt.workers.find(w=>w.id===this.actor)?.model??t.compose!.modelId
    const decision=sessionId===this.window?this.decision:undefined
    const facts=h2.describe(sessionId), price=this.prices[model]
    const context=price?.context
    const capacity=context!==undefined && facts.capacity!==undefined ? Math.min(context,facts.capacity) : context??facts.capacity
    const lifetime=AbortSignal.any([signal,this.revoked])
    const current=()=>{
      if(!this.owner.current() || this.revoked.aborted)return false
      const live=h2.describe(sessionId)
      return live.turn===facts.turn && live.step===facts.step
    }
    const peers = this.actor === 'main' && !facts.child ? this.peers : undefined
    const included = this.assembledMail
    const history=this.windowContext?.windowId===h2.identity.windowId&&this.windowContext.generation===h2.identity.generation?this.windowContext.wireHistory:undefined
    history?.bindRevocation(this.revoked)
    const gate=new RequestAdmission({store:this.store,taskId:this.task,
      ...(history?{wireHistory:history}:{}),
      ...(peers ? {peerWrite:()=>peers.beginWrite(this.task,t.agentId,included),
        markUnsent:()=>{this.supersededStep={turn:facts.turn,step:facts.step}}} : {}),
      identity:{...h2.identity,taskOwnerAgentId:t.agentId,
      agentId:facts.child?facts.sessionId:this.actor==='main'?t.agentId:this.actor,
      actor:facts.child?'native:'+facts.sessionId:this.actor,sessionId:facts.sessionId,turn:facts.turn,step:facts.step,iteration:rt.loop!.iteration},
      current,signal:lifetime,model,price,capacity,decision,effort:h2.effort,
      ...(protocol?{chatEndpoint:endpoint,protocol}:{messagesEndpoint:endpoint})},chat)
    gate.prepare()
    this.owner.inference(true)
    return {gate,signal:lifetime,...(this.store.resources?{responseLimit:2*1024*1024}:{}),close:()=>this.owner.inference(false),guard:()=>this.guard(),meter:price?.messages}
  }
  exchange(complete: Complete, h2?:{identity:WindowIdentity;describe:DescribeRequest;effort:string|null}): Complete {
    const invoke:Complete=async (original, signal, sessionId) => {
      this.guard()
      const t = this.taskRow(), rt = t.runtime!, model = rt.workers.find(w => w.id === this.actor)?.model ?? t.compose!.modelId
      const local = model.startsWith('local:')
      const size = Buffer.byteLength(JSON.stringify(original.messages))
      const current = rt.windows.at(-1)
      let chat: ChatRequest = original
      const decision = sessionId===this.window ? this.decision : undefined
      let reason = decision?.reason ?? '沿用当前会话'
      if (!decision && this.actor === 'main' && size > this.windowBytes) {
        const compact = original.messages.map((m,i,a) => m.role === 'tool' && i < a.length-4 && typeof m.content === 'string' && m.content.length > 1000
          ? { ...m, content: m.content.slice(0,600) + '\n[Earlier tool output abbreviated. Use hippo_evidence for the original.]' } : m)
        const saved = size - Buffer.byteLength(JSON.stringify(compact))
        if (saved > 0) { chat = { ...original, messages: compact }; inheritChatPurpose(chat,original); reason = '缩短较早的工具回显，保留完整证据' }
      }
      if (h2) {
        const lease=this.openRequest(chat,signal,sessionId,h2),{gate,signal:lifetime}=lease
        const bytes={sent:0,received:0,measured:false}
        try {
          const value=await withWire(bytes,()=>complete(chat,lifetime,sessionId,gate))
          gate.complete(value,bytes)
          this.guard()
          return value
        } catch (e) { gate.fail(e,bytes);throw e }
        finally {lease.close()}
      }
      const charge: Charge = { id: randomUUID(), actor: sessionId&&sessionId!==this.window?'native:'+sessionId:this.actor, window: this.window, goal:rt.goal, model, local, start: now(), state: 'reserved',
        contextBytes: size,...(local&&this.store.resources?{workspaceWire:true}:{}), ...(chat.reasoning_effort?{requestedEffort:chat.reasoning_effort}:{}), ...(decision ? {decision} : {}), phase: current?.reason && current.reason !== '首次会话' && !rt.charges.some(c => c.window === this.window) ? 'restore' : 'execution' }
      const price=this.prices[model]
      const maximum=price&&maximumNano(price)
      if(maximum!==undefined)charge.maximumNano=maximum
      this.store.change(this.task,'model.reserved','已从任务共享额度登记一次模型请求', r => {
        if (r.loop && Date.now()>=r.loop.deadline) throw new HippoError('TIME_BUDGET','任务运行时间已用完')
        if (r.limits.requests!==undefined && r.charges.length>=r.limits.requests) throw new HippoError('REQUEST_BUDGET','任务的共享请求额度已用完')
        if ((!local||hasTokenRates(price)) && r.limits.usd !== undefined) {
          const accounted=r.charges.filter(c=>!c.local||c.maximumNano!==undefined).map(liabilityNano)
          if(charge.maximumNano===undefined||accounted.some(n=>n===undefined))throw new HippoError('PRICE_UNKNOWN','请先在开发模式中填写该模型的价格和 token 上限，才能按美元限额执行')
          const reserved=accounted.reduce<number>((sum,n)=>sum+(n??0),charge.maximumNano)
          if(reserved>Math.floor(r.limits.usd*1e9))throw new HippoError('COST_BUDGET','请求的预留金额超过剩余任务预算')
        }
        r.lastPolicy = reason; if (chat !== original) r.trimBytes = size - Buffer.byteLength(JSON.stringify(chat.messages))
        r.charges.push(charge)
      })
      const bytes = { sent: 0, received: 0, measured: false }
      const physical=charge.workspaceWire?this.store.resources!.localGate(this.store.workspacePolicy!,t,charge,()=>this.guard()):undefined
      let usage: Record<string,unknown> | undefined
      let response:Record<string,unknown>|undefined
      let observed = false
      try {
        this.owner.inference(true)
        if(charge.actor==='main'&&!chatAssembly(chat)?.auxiliary)this.windowContext?.wireHistory.invalidate()
        const result = await withWire(bytes, () => complete(chat,AbortSignal.any([signal,this.revoked]),sessionId,physical))
        physical?.observe(result,bytes)
        response=object(result)
        usage = object(response?.usage); observed = true
        this.guard()
        return result
      } catch(error){physical?.fail(error,bytes);throw error} finally {
        this.owner.inference(false)
        this.store.change(this.task,'model.settled','已登记模型请求结果',r => {
          const c = r.charges.find(x => x.id === charge.id)!
          c.end = now(); c.state = observed ? 'observed' : 'unknown'
          if (bytes.measured) { c.wireOut = bytes.sent; c.wireIn = bytes.received }
          if (typeof response?.model==='string') c.responseModel=response.model
          if (typeof response?.id==='string') c.responseId=response.id
          const providerEffort=object(response?.reasoning)?.effort
          if (typeof providerEffort==='string') c.providerEffort=providerEffort
          const input=object(usage?.prompt_tokens_details),writes=object(input?.cache_write_tokens_details)
          c.usageProvenance=usageBucketProvenance(usage)
          const fields = { input: usage?.prompt_tokens, output: usage?.completion_tokens, cached:input?.cached_tokens,
            reasoningTokens:object(usage?.completion_tokens_details)?.reasoning_tokens, cacheWriteTokens:input?.cache_write_tokens,
            cacheWrite30m:writes?.ttl_30m_tokens, cacheWrite12h:writes?.ttl_12h_tokens }
          for (const k of Object.keys(fields) as (keyof typeof fields)[]) if (typeof fields[k] === 'number' && Number.isSafeInteger(fields[k]) && Number(fields[k]) >= 0) c[k] = Number(fields[k])
          if(price&&c.input!==undefined&&c.output!==undefined){
            const estimate=requestEstimate(price,{
              input:c.input,output:c.output,...(c.cached===undefined?{}:{cached:c.cached}),
              ...(c.cacheWriteTokens===undefined?{}:{cacheWriteTokens:c.cacheWriteTokens}),
              ...(c.cacheWrite30m===undefined?{}:{cacheWrite30m:c.cacheWrite30m}),
              ...(c.cacheWrite12h===undefined?{}:{cacheWrite12h:c.cacheWrite12h}),
            })
            if(estimate!==undefined)c.estimatedNano=estimate
          }
        })
      }
    }
    return (chat,signal,sessionId)=>{
      const r=this.store.resources,w=this.store.workspacePolicy
      return r&&w?r.generationTurn(w.id,this.task,this.actor,AbortSignal.any([signal,this.revoked]),()=>invoke(chat,signal,sessionId)):invoke(chat,signal,sessionId)
    }
  }
}
