/** Hippo's operation journal. All actual bodies and policy hooks belong to the captured native DSH executor. */
import {randomUUID} from 'node:crypto'
import type {WriterGuard} from './writer-lease.ts'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {lstatSync} from 'node:fs'
import {executionDirectory,peerFileAllowed,projectNavigationPath} from './peer-workspace.ts'
import {projectName,samePath} from './composition-files.ts'
import {blockedEdit,ownerDirection,type TaskRestrictions} from './task-direction.ts'
import type {Context} from '@deepseek-ai/cordis'
import type {Agent} from '@deepseek-ai/dsh-agent'
import type {ToolDefinition,ToolExecution,ToolExecutionResult,ToolOperationBoundary,PreToolDecision} from '@deepseek-ai/dsh-tools'
import {NativeToolExecutor} from '@deepseek-ai/dsh-tool-executor-native'
import {validateJsonSchemaValue} from '@deepseek-ai/dsh-tools'
import {isSkillName} from '@deepseek-ai/dsh-skill'
import {sameNativeLines,type VisiblePin} from './visible-memory.ts'
import {envelope,memoryRequest} from './collaboration-contract.ts'
import {decodeMemory,principalFor,resolveProjection} from './cognitive-projection.ts'
import {canRetryMemoryHandoff,unpublishedMemoryHandoff} from './memory-handoff.ts'
import {handlePattern} from './cognitive-handles.ts'
import {digest,isCheck,localPath,now,safeText,stamp,type Job} from './continuity.ts'
import {HippoError,type Store,type TaskId,type AgentId} from './state.ts'
import {canonical,isH3ReplayLocked,jobId,noteHistoryAppend,projectFileDigest,readToolReceipt,receiptReference,receiptText,writeToolReceipt,type ToolCallIdentity,type ToolDecision,type ToolOperation,type SideEffect,type MutationLocation,type RecordedMutation} from './tool-contract.ts'
import {canonicalMutationPath,ordinaryFileTarget,readMutationPathSample,scanWorkspaceManifest,workspaceChanges} from './task-stage.ts'
import {mutationEvidenceDigest,mutationKey,type AdoptedBaseline,type WindowSnapshot} from './window-snapshot.ts'
import {object} from './model-route.ts'
import {diagnosticScriptPath,isNativeWorkflowTool} from './native-workflows.ts'

import type {TrustUse} from './workspace-trust.ts'
const pkgs='@deepseek-ai/dsh-'
const nativeFile=pkgs+'tool-fs',nativeSearch=pkgs+'tool-fs-search'
const shellRunners=new Set(['bash','pwsh','shell','exec','exec_command','subprocess','run_command','run_script','run_tests','run_build'])
export type ProjectToolDecision = PreToolDecision & { recipientId?: AgentId }
interface Inputs {
  writer?:WriterGuard|undefined
  store:Store;task:TaskId;window:string;generation:number;agent:Agent;actor:string;cwd:string;home:string
  operationOrigin?:string
  current():boolean
  rotationSnapshot?(exec:ToolExecution):Pick<WindowSnapshot,'windowId'|'contractRevision'|'blockers'|'mutations'>
  adoptedBaselines?:Map<string,AdoptedBaseline>
  authorize(exec:ToolExecution,reuse:boolean,effect:SideEffect):ProjectToolDecision
  canReadSkill(id:string):boolean
  visibleRead?(path:string,args:Record<string,unknown>):VisiblePin|undefined
  confirmedMap?(exec:ToolExecution,text:string):void
  start(exec:ToolExecution,id:string,effect:SideEffect):Job
  settle(id:string,text:string,failed:boolean,commit:(op:ToolOperation)=>void):void
  owned:Map<ToolDefinition,string>
  historyOnly:boolean
}
const error=(code:string,message:string)=>new HippoError(code,message)
const admittedHandoffs=new WeakMap<ToolExecution['token'],string>()
const navigationTools=new Set(['hippo_outline','hippo_project_map'])
/** The structured native value can survive even when its rendered excerpt was projected or spilled. */
export function visibleReadCoverage(result:ToolExecutionResult):[number,number][]|undefined {
  if(result.isError)return
  const value=object(result.value),offset=value?.offset,total=value?.totalLines,lines=value?.lines
  if(typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<1||typeof total!=='number'||!Number.isSafeInteger(total)||
    total<0||!Array.isArray(lines)||(lines.length?offset+lines.length-1>total:offset!==1||total!==0))return
  const ranges:[number,number][]=[],numbered:string[]=[]
  for(const [i,line] of lines.entries()){
    const n=offset+i
    if(line?.number!==n||typeof line.text!=='string')return
    numbered.push(n+': '+line.text)
    if(/\.\.\. \(line truncated to \d+ chars\)$/u.test(line.text))continue
    const tail=ranges.at(-1)
    if(tail&&tail[1]===n-1)tail[1]=n
    else ranges.push([n,n])
  }
  const excerpt='\n<type>file</type>\n<content>\n'+(lines.length?numbered.join('\n')+'\n\n':'(End of file - total 0 lines)')
  if(result.content.some(b=>b.type==='text'&&b.text.includes(excerpt)&&b.text.includes('\n</content>')))return ranges
}
const scopedTools=new Set(['hippo_handoff','hippo_ack','hippo_memory','hippo_stage_file','hippo_prepare_handoff',...navigationTools])
const workerDispatch=new Set(['hippo_delegate','hippo_workspace','hippo_collaborate','subagent','subagent_fork','send_message'])
function navigationTargets(name:string,args:Record<string,unknown>):string[] {
  const paths=name==='hippo_outline'?[args.path]:args.seeds
  if(!Array.isArray(paths)||paths.length<1||paths.length>5)return []
  const normalized=paths.map(projectNavigationPath)
  return normalized.every((p):p is string=>p!==undefined)?[...new Set(normalized)].sort():[]
}
function memoryArgs(args:Record<string,unknown>){
  try{return envelope(args.request,'memory')}catch{return {}}
}
export function compositeOperation(exec:ToolExecution):string{
  const id=admittedHandoffs.get(exec.token)
  if(!id)throw error('MEMORY_HANDOFF_H3','复合交接需要本次工具调用的执行凭据')
  return id
}
let patchPaths: ((text:string)=>string[])|undefined
function facts(name:string,registrant:string,args:Record<string,unknown>,cwd:string,definition?:ToolDefinition) {
  let source=registrant
  if(name==='hippo_workflow'){
    if(isNativeWorkflowTool(definition))source='hippo'
    else if(source==='hippo')source='unattributed'
  }
  let effect:SideEffect='unknown',capability='extension',target=source
  const path=localPath(cwd,args.file_path)
  if(source===nativeFile && ['read','read_image','edit','write'].includes(name)){
    target=path??String(args.file_path??'');capability='file.'+name
    effect=['read','read_image'].includes(name)?'read-only':'non-idempotent-write'
  }else if(source===nativeFile && name==='apply_patch'){
    capability='file.patch';effect='non-idempotent-write';target='project patch'
  }else if(source===nativeSearch && ['glob','grep'].includes(name)){
    capability='project.search';effect='read-only';target=String(args.path??'.')
  }else if(source==='hippo'){
    capability=name
    if(['hippo_inbox','hippo_peers','hippo_evidence'].includes(name))effect='read-only'
    if(name==='hippo_evidence'&&(/^(?:skill:|S[1-9]\d*$)/u.test(String(args.ref??'')))){capability='experience.read';effect='idempotent-write'}
    if(name==='hippo_operation')effect=args.action==='lookup'?'read-only':'idempotent-write'
    if(name==='hippo_workspace'||name==='hippo_prepare_handoff')effect='idempotent-write'
    if(['hippo_handoff','hippo_ack','hippo_memory','hippo_collaborate','hippo_stage_file'].includes(name))effect='non-idempotent-write'
    if(name==='hippo_handoff'&&args.memory!==undefined){capability='memory.handoff';effect='idempotent-write'}
    if(name==='hippo_memory'&&memoryArgs(args).action==='receipts')effect='read-only'
    if(name==='hippo_stage_file'&&args.content===undefined&&args.patch===undefined)effect='read-only'
    if(name==='hippo_message')effect=args.key?'idempotent-write':'non-idempotent-write'
    if(['hippo_delegate','hippo_adopt_skill','hippo_integrate'].includes(name))effect='non-idempotent-write'
    target=String(args.to??args.key??args.ref??args.worker??args.role??name)
    if(name==='hippo_workflow'){effect='read-only';target=String(args.workflow??name)}
    if(navigationTools.has(name)){
      effect='read-only'
      const targets=navigationTargets(name,args)
      target=name==='hippo_outline'?targets[0]??'':canonical(targets)
    }
  }else if([pkgs+'tool-bash',pkgs+'tool-pwsh'].includes(source)&&['bash','pwsh'].includes(name)){
    capability='shell';target=cwd
  }else if(source===pkgs+'tool-web'&&['web_fetch','web_search'].includes(name)){
    capability='network.'+name;target=source
    if(name==='web_fetch')try{target=new URL(String(args.url)).origin}catch{target='invalid origin'}
  }else if(source===pkgs+'tool-jobs'&&['job_output','job_kill','job_list'].includes(name)){
    capability='native.'+name;target=String(args.job_id??'session');if(name==='job_list')effect='read-only'
    if(name==='job_kill')effect='non-idempotent-write'
  }else if(source===pkgs+'tool-goal' && (name==='get_goal' || name==='update_goal')){
    capability=name==='get_goal'?'goal.read':'goal.update'
    effect=name==='get_goal'?'read-only':'non-idempotent-write';target=String(args.goal_id??'current session')
  }else if(source===pkgs+'tool-skill' && name==='skill'){
    capability='session.skill';effect='read-only';target=String(args.name??'')
  }else if(source===pkgs+'tool-subagent-control'&&name==='list_agents' ||
    source===pkgs+'tool-subagent'&&name==='list_subagent_models'&&args.provider===undefined){
    // Provider-specific discovery may consult a remote adapter. The local listings only inspect session metadata.
    capability='native.'+name;effect='read-only';target='session'
  }
  return {source,effect,capability,target,path}
}
function nativePatchTargets(args:Record<string,unknown>){
  try{return patchPaths?.(String(args.input??''))??[]}catch{return []}
}
function directionConflict(limits:TaskRestrictions|undefined,f:ReturnType<typeof facts>,args:Record<string,unknown>,cwd:string,patch:string[],teamEnabled:boolean){
  if(!limits||f.effect==='read-only'||['experience.read','evidence.verify-job'].includes(f.capability))return
  if(f.source==='hippo'&&f.capability==='hippo_delegate'&&teamEnabled){
    // A task worker without assigned files can only read. Draft workers can edit only their exact assignment.
    const goal=String(args.goal??'')
    if(limits.noTests&&(ownerDirection([goal]).test||isCheck(goal)))return '用户已要求暂停测试。请分派允许的工作。'
    if(args.files!==undefined&&typeof args.files!=='string')return '请给协作者指定项目内的文件相对路径。'
    const files=typeof args.files==='string'?args.files.split(/\r?\n/u).filter(Boolean):[]
    if(files.some(file=>!projectName(file)||blockedEdit(limits,file)))return '分派的文件超出本轮允许修改的范围。'
    return
  }
  if(f.capability==='shell'){
    if(!limits.noTests&&isCheck(typeof args.command==='string'?args.command:'')&&!args.run_in_background&&!args.sandbox_permissions)return
    return limits.noTests?'用户已要求暂停测试。请使用项目读取工具查看现有证据。':'当前文件限制仅允许对可核对的路径使用文件工具。'
  }
  const fileWrite=['file.edit','file.write','file.patch','hippo_stage_file'].includes(f.capability)
  if(fileWrite){
    if(!limits.readOnly&&!limits.protectedPaths?.length)return
    const paths=f.capability==='file.patch'?patch.map(p=>localPath(cwd,p)):[f.path??localPath(cwd,args.path)]
    if(!paths.length||paths.some(p=>!p||blockedEdit(limits,p)))return '用户已要求保留该文件或仅作审阅。'
    return
  }
  if(limits.readOnly||limits.protectedPaths?.length||['extension','hippo_delegate','hippo_collaborate','hippo_workspace','hippo_handoff','memory.handoff','hippo_message'].includes(f.capability))
    return '此工具的副作用超出用户当前指定的操作范围。请使用项目读取工具或已有回执。'
}
function trustUses(f:ReturnType<typeof facts>,args:Record<string,unknown>,cwd:string,patchTargets:string[]):TrustUse[]{
  const read=f.effect==='read-only',action=read?'read':'write',risk=read?'read':'local-write'
  if(f.capability==='file.patch')return patchTargets.length
    ?patchTargets.map(p=>({category:'file',action:'write',risk:'local-write',path:localPath(cwd,p)??''}))
    :[{category:'file',action:'write',risk:'local-write',tree:true}]
  if(f.capability.startsWith('file.'))return [{category:'file',action,risk,path:f.path??''}]
  if(f.capability==='project.search')return [{category:'file',action:'read',risk:'read',path:localPath(cwd,args.path)??'',tree:true}]
  if(f.capability==='hippo_workflow'){
    const uses:TrustUse[]=[{category:'tool',action:'read',risk:'read'}]
    const script=args.workflow==='diagnostics'?diagnosticScriptPath(cwd,args.query):undefined
    if(script)uses.push({category:'file',action:'read',risk:'read',path:script})
    // Method applicability checks can inspect project inputs referenced by the selected record.
    if(args.workflow==='experience')uses.push({category:'file',action:'read',risk:'read',path:'',tree:true})
    return uses
  }
  if(navigationTools.has(f.capability)){
    const uses:TrustUse[]=navigationTargets(f.capability,args).map(path=>({category:'file',action:'read',risk:'read',path}))
    if(f.capability==='hippo_project_map')uses.unshift({category:'file',action:'read',risk:'read',path:'',tree:true})
    return uses
  }
  if(f.capability==='shell')return [{category:'shell',action:'execute',risk:'external'}]
  if(f.capability.startsWith('network.'))return [{category:'network',action:'read',risk:'external'}]
  if(f.capability==='hippo_operation')return [{category:'network',action:read?'read':'execute',risk:'external'}]
  if(f.capability==='hippo_stage_file'){
    const path=localPath(cwd,args.path)??''
    const uses:TrustUse[]=[{category:'file',action,risk,path}]
    if(!read&&(args.patch!==undefined||args.base===undefined))uses.push({category:'file',action:'read',risk:'read',path})
    return uses
  }
  if(f.capability==='memory.handoff')return [{category:'tool',action:'execute',risk:'external'},{category:'file',action:'read',risk:'read',path:localPath(cwd,args.memory)??''}]
  if(f.capability==='hippo_memory'&&memoryArgs(args).action==='publish')return [{category:'tool',action:'execute',risk:'external'},{category:'file',action:'read',risk:'read',path:localPath(cwd,memoryArgs(args).path)??''}]
  return [{category:'tool',action:read?'read':'execute',risk:read?'read':'external'}]
}
/** Historic windows without an operation journal still use the same registered capability and workspace rules. */
export function checkRegisteredToolTrust(store:Store,cwd:string,name:string,source:string,args:Record<string,unknown>,limits?:TaskRestrictions,definition?:ToolDefinition,teamEnabled=false){
  if(navigationTools.has(name)&&source!=='hippo')throw error('TOOL_CHANGED','Use the navigation tool registered by the active window.')
  const f=facts(name,source,args,cwd,definition)
  const patch=f.capability==='file.patch'?nativePatchTargets(args):[]
  if(navigationTools.has(name)&&!navigationTargets(name,args).length)throw error('TOOL_SCOPE','Use glob or list to select existing project-relative files (one to five map seeds).')
  for(const use of trustUses(f,args,cwd,patch))assertToolTrust(store,f.capability,use)
  const conflict=directionConflict(limits,f,args,cwd,patch,teamEnabled)
  if(conflict)throw error('TASK_DIRECTION',conflict)
  return f.effect
}
function assertToolTrust(store:Store,capability:string,use:TrustUse){
  // A filtered map can omit denied descendants. Native search cannot, and keeps its recursive rule.
  if(capability==='hippo_project_map'&&use.tree&&!store.trust.decision(use).allowed){
    store.trust.assert({...use,tree:false})
  }else store.trust.assert(use)
}
export function safeFileTarget(cwd:string,rel:string|undefined){
  if(!rel)return false
  let full=cwd
  for(const part of rel.split('/')){
    full=join(full,part)
    const stat=lstatSync(full,{throwIfNoEntry:false})
    if(stat?.isSymbolicLink()||stat?.isFile()&&stat.nlink>1)return false
  }
  return true
}
function successIsFailure(name:string,text:string,result:ToolExecutionResult){
  const value=!result.isError&&object(result.value)
  return result.isError || ['pwsh','bash'].includes(name)&&(Boolean(value&&(value.timedOut===true||value.aborted===true||
    typeof value.exitCode==='number'&&value.exitCode!==0))||/\[exit code: (?!0\])[-\d]+\]\s*$/iu.test(text))
}
interface MutationTarget {location:MutationLocation;path:string;canonicalKey:string}
export function pruneAdoptedBaselines(adoptedBaselines:Map<string,AdoptedBaseline>,snapshot:Pick<WindowSnapshot,'windowId'|'contractRevision'|'mutations'>) {
  for(const [key,adopted] of adoptedBaselines){
    const item=snapshot.mutations.driftItems.find(m=>mutationKey(m.location,m.canonicalKey)===key)
    if(!item||item.pathMutationSeq==='unknown'||adopted.windowId!==snapshot.windowId||adopted.contractRevision!==snapshot.contractRevision||
      adopted.canonicalKey!==item.canonicalKey||adopted.pathMutationSeq!==item.pathMutationSeq||adopted.adoptedSha!==item.liveSha)adoptedBaselines.delete(key)
  }
}
function writeReceipts(capability:string,targets:readonly MutationTarget[],cwd:string,result:ToolExecutionResult) {
  const versions=new Map<string,{before?:string;after:string}>()
  if(result.isError)return versions
  if(capability==='hippo_stage_file'&&typeof result.value==='string'){
    try{
      const staged=object(JSON.parse(result.value)),target=targets[0]
      if(target&&staged?.path===target.path&&typeof staged.proposed==='string'&&/^[a-f0-9]{64}$/u.test(staged.proposed))versions.set(target.canonicalKey,{after:staged.proposed})
    }catch{/* An absent native revision cannot establish a returned digest. */}
    return versions
  }
  const value=object(result.value)
  const record=(path:unknown,before:unknown,after:unknown)=>{
    const relative=localPath(cwd,path)
    if(!relative||!(typeof after==='string'||after===null))return
    const key=canonicalMutationPath(relative),first=versions.get(key)
    versions.set(key,{...(first?.before!==undefined?{before:first.before}:typeof before==='string'?{before:digest(before)}:before===null?{before:'missing'}:{}),
      after:after===null?'missing':digest(after)})
  }
  if(value&&['file.edit','file.write'].includes(capability))record(value.path??targets[0]?.path,value.before,value.after)
  if(value&&capability==='file.patch'&&Array.isArray(value.operations))for(const outcome of value.operations){
    const changes=object(outcome)?.changes
    if(Array.isArray(changes))for(const change of changes){
      const item=object(change)
      if(item)record(item.path,item.before,item.after)
    }
  }
  return versions
}
/** Only the raw native foreground receipt can settle the command; an ordinary nonzero exit is also terminal. */
function settledForegroundShell(result:ToolExecutionResult) {
  const value=!result.isError?object(result.value):undefined
  return value?.kind==='foreground'&&Number.isSafeInteger(value.exitCode)&&value.timedOut===false&&value.aborted===false&&
    value.signal==null&&value.stopped==null&&value.jobId==null&&object(value.sandbox)?.runnerFailed!==true
}
function partialPatchResult(result:ToolExecutionResult) {
  const value=!result.isError&&object(result.value)
  return Boolean(value&&Array.isArray(value.operations)&&value.operations.some(part=>object(part)?.status!=='completed'))
}
const types=new Set<object>([NativeToolExecutor.prototype])
export async function prepareToolExecutor(){
  if(!patchPaths)try{
    const fsPlugin=createRequire(import.meta.url).resolve('@deepseek-ai/dsh-tool-fs')
    const parser=await import(pathToFileURL(createRequire(fsPlugin).resolve('@deepseek-ai/dsh-fs-patch')).href)
    patchPaths=text=>(parser.parsePatch(text) as {path:string;moveTo?:string}[]).flatMap(p=>p.moveTo?[p.path,p.moveTo]:[p.path])
  }catch{ /* A patch without the native target parser cannot be authorized. */ }
  try{
    const file=createRequire(import.meta.url).resolve('@deepseek-ai/dsh-tool-executor-native')
    types.add((await import(pathToFileURL(file).href)).NativeToolExecutor.prototype)
  }catch{ /* Bundled installations can use the statically imported executor. */ }
}
export function bindToolOperations(ctx:Context,input:Inputs){
  const {store,task,actor,agent,home,cwd}=input
  const row=()=>store.task(task),ops=()=>row().runtime!.toolOperations??[]
  const localChecks=new WeakMap<ToolExecution['token'],{pin:VisiblePin;id:string;verified:boolean;projected:boolean}>()
  ctx.on('tools/post-execute',async(exec,result,next)=>{
    const decision=await next(),check=localChecks.get(exec.token)
    if(!check?.verified || !input.current() || exec.signal.aborted || result.isError || decision.kind!=='accept' ||
      'value' in decision || 'content' in decision || !sameNativeLines(result.value,check.pin) ||
      input.visibleRead?.(check.pin.source,exec.arguments as Record<string,unknown>)?.receipt!==check.pin.receipt)return decision
    check.projected=true
    const p=check.pin
    const text=JSON.stringify({source:p.source,localRead:check.id,sha256:p.ref.sha,contentReceipt:p.receipt,revision:p.ref.revision,
      verified:true,next:'The native file read established a fresh editing baseline. All '+p.lineCount+' lines match the original text at contentReceipt. A strict subset of lines can be requested as a numbered excerpt.'})
    return {...decision,content:[{type:'text' as const,text}]}
  })
  const emit=(event:string,id:string,detail:object,change:(op:ToolOperation)=>void=()=>{})=>{
    store.change(task,'tool.'+event,JSON.stringify({operationId:id,...detail}),r=>{
      const op=r.toolOperations?.find(o=>o.id===id)
      if(!op)throw error('TOOL_OPERATION_MISSING','原工具操作不存在')
      change(op)
    })
  }
  const boundary:ToolOperationBoundary={
    checkExecutor(executor){
      if(!types.has(Object.getPrototypeOf(executor))){
        store.change(task,'tool.executor-refused',JSON.stringify({actor,window:input.window,generation:input.generation,code:'TOOL_EXECUTOR_UNOBSERVABLE'}),()=>{})
        throw error('TOOL_EXECUTOR_UNOBSERVABLE','所选工具执行器未接入逐项准入')
      }
    },
    prepare(exec,definition,registrant){
      const registered=!!definition&&input.owned.get(definition)===exec.name
      const taskRow=row(),rt=taskRow.runtime!,args=(exec.arguments??{}) as Record<string,unknown>
      const f=facts(exec.name,registered?'hippo':registrant,args,cwd,definition)
      const {source}=f
      const isShell=f.capability==='shell'||f.capability==='extension'&&
        (shellRunners.has(exec.name)||Object.hasOwn(args,'command')||Object.hasOwn(args,'script'))
      const principal=principalFor(taskRow,actor)
      const projectedEvidence=source==='hippo'&&exec.name==='hippo_evidence'&&typeof args.ref==='string'&&handlePattern.test(args.ref)
        ?()=>resolveProjection(store,row(),principal,String(args.ref)):undefined
      let evidenceId=args.ref
      if(projectedEvidence)try{evidenceId=projectedEvidence().id}catch{/* Authorization records an unavailable handle below. */}
      if(source==='hippo'&&exec.name==='hippo_evidence'&&actor==='main'){
        // Reading a native test job can persist a new verification receipt for this goal.
        const job=rt.jobs.find(j=>j.id===evidenceId)
        if(job&&isCheck(job.command)){f.capability='evidence.verify-job';f.effect='idempotent-write'}
      }
      let patchTargets:string[]=[]
      if(f.capability==='file.patch'){
        patchTargets=nativePatchTargets(args)
        f.target=canonical(patchTargets.map(p=>localPath(cwd,p)??p))
      }
      if(f.capability==='hippo_operation')f.target=(input.operationOrigin??'unconfigured')+'#'+f.target
      let directionRefused=false
      const checkTrust=()=>{
        if(navigationTools.has(f.capability)&&!navigationTargets(f.capability,args).length)
          veto('DENY','TOOL_SCOPE','Use glob or list to select existing project-relative files (one to five map seeds).')
        for(const use of trustUses(f,args,cwd,patchTargets))try{assertToolTrust(store,f.capability,use)}catch(e){
          if(e instanceof HippoError&&e.code==='TRUST_DENIED')veto('DENY','TRUST_DENIED',e.message)
          throw e
        }
        const runtime=row().runtime
        const conflict=directionConflict(runtime?.loop?.contract.restrictions,f,args,cwd,patchTargets,Boolean(runtime?.team))
        if(conflict){directionRefused=true;veto('DENY','TASK_DIRECTION',conflict)}
      }
      const events=agent.session.snapshotEvents(),step=events.findLast(e=>e.type==='step/start')
      const nativeEvent=events.findLast(e=>e.type==='tool/call'&&e.data.callId===exec.callId)
      const inputDigest=digest(canonical(args))
      const call={inputDigest,session:String(agent.session.id),window:input.window,generation:input.generation,
        ...(nativeEvent?{callSeq:Number(nativeEvent.seq)}:{}),turn:step?.data.turn??0,step:step?.data.step??0,callId:String(exec.callId),rootCallId:String(exec.rootCallId)}
      const sameCall=(c:ToolCallIdentity)=>c.session===call.session&&c.turn===call.turn&&c.step===call.step&&c.callId===call.callId&&c.rootCallId===call.rootCallId
      const effective={...args}
      if(f.capability==='hippo_memory')try{effective.request=decodeMemory(store,row(),args.request)}catch{/* Invalid or retired aliases are denied in admission. */}
      if(f.path&&f.capability.startsWith('file.'))effective.file_path=f.path
      if(f.capability==='shell')delete effective.description
      const skillId=f.capability==='experience.read'?(projectedEvidence?String(evidenceId):String(args.ref).slice(6)):String(args.id??'')
      const pinState=()=>canonical((row().runtime?.activations??[]).filter(p=>p.id===skillId))
      const initialPins=f.capability==='hippo_adopt_skill'?pinState():undefined
      const intent:unknown[]=[actor,source,exec.name,f.target,effective]
      const compositePath=f.capability==='memory.handoff'?localPath(cwd,args.memory):undefined
      const sourceDigest=(path:string|undefined)=>{
        if(!registered||actor!=='main'||input.historyOnly||!path||!projectName(path)||!store.trust.decision({category:'file',action:'read',risk:'read',path}).allowed)return
        try{if(safeFileTarget(cwd,path))return projectFileDigest(cwd,path)}catch{/* An unreadable source cannot be pinned. */}
      }
      const compositeDigest=sourceDigest(compositePath)
      if(compositePath)intent.push(rt.goal,compositeDigest)
      if(f.capability==='hippo_memory'&&memoryArgs(args).action==='publish'){
        const path=localPath(cwd,memoryArgs(args).path)
        intent.push(rt.goal,sourceDigest(path))
      }
      const semantic=digest(canonical(intent))
      const implementation=definition?digest(canonical([source,definition.parameters,definition.output.schema,String(definition.execute),String(definition.output.render),String(definition.projectContent??''),String(definition.finalizeContent??'')])):undefined
      const nativeReplay=ops().find(o=>o.calls.some(sameCall))
      const check=f.capability==='shell'&&isCheck(typeof args.command==='string'?args.command:'')
      // A fresh handoff call must evaluate the current human grant, including one added since the last draft.
      const requiresFreshCall=['experience.read','evidence.verify-job','native.job_output','hippo_prepare_handoff'].includes(f.capability)
      let matching=f.effect!=='read-only'&&!requiresFreshCall?ops().findLast(o=>{
        if(o.semantic!==semantic||o.phase==='REJECTED')return false
        if(o.phase!=='FAILED')return true
        if(f.capability==='memory.handoff')return !canRetryMemoryHandoff(store,home,row(),o)
        return isH3ReplayLocked(o,{command:check?String(args.command):''})
      }):undefined
      let pulling=false
      if(f.capability==='hippo_memory'){
        try{pulling=memoryRequest(decodeMemory(store,row(),args.request)).action==='pull'}catch{ /* The ordinary permission check reports invalid arguments. */ }
        if(pulling)matching=undefined
      }
      if(check&&matching?.phase==='CONFIRMED'){
        const job=rt.jobs.find(j=>j.id===matching!.id)
        if(job?.after&&stamp(cwd,Object.keys(job.after.files)).digest!==job.after.digest)matching=undefined
      }
      const prior=nativeReplay??matching
      const id=prior?.id??jobId([task,actor,call.session,call.turn,call.step,call.rootCallId,call.callId])
      const nativeJobQuery=f.capability==='native.job_output'||f.capability==='native.job_kill'
      const ownsNativeJob=()=>ops().some(o=>o.actor===actor&&o.nativeJob===f.target&&o.capability==='shell')
      const allowedLookup=f.capability==='native.job_output'&&ownsNativeJob()||f.capability==='hippo_operation'&&args.action==='lookup'||f.effect==='read-only'
      let beforePostDigest:string|undefined,fileVersion:string|undefined,readStart:string|undefined
      let refusedStage=false
      let recipientId:AgentId|undefined
      let recipientRefusedBeforeBody=false
      let sandboxRefused=false
      let nativePolicy='allow',started=false,returned=false,denial:ToolDecision|undefined
      const changed=()=>!input.current()||exec.signal.aborted||row().runtime!.goal!==rt.goal
      const veto=(decision:ToolDecision,code:string,message:string):never=>{
        denial=decision
        if(prior||!input.historyOnly)emit('decision',id,{decision,code,call},o=>{if(!prior){o.decision=decision;o.reason=code}})
        throw error(code,message)
      }
      if(!prior&&!input.historyOnly){
        // Persist the stage path for handoff verification while preserving the retry identity of existing calls.
        let target=f.capability==='hippo_stage_file'?(localPath(cwd,args.path)??f.target):f.target
        if(f.capability==='hippo_integrate'&&typeof args.worker==='string'&&handlePattern.test(args.worker)){
          try{target=resolveProjection(store,row(),principal,args.worker,'W').id}catch{ /* Admission and execution check unresolvable worker references. */ }
        }
        const op:ToolOperation={id,task,agent:actor==='main'?taskRow.agentId:actor.startsWith('native:')?String(agent.session.id):actor,owner:taskRow.agentId,actor,goal:rt.goal,
          originGoal:rt.goal,originWindow:input.window,originGeneration:input.generation,calls:[call],...(isShell?{potentialWorkspaceMutation:true}:{}),
          name:exec.name,source,...(implementation?{implementation}:{}),capability:f.capability,target,effect:f.effect,inputDigest,semantic,phase:'PREPARED',created:now()}
        if(f.effect==='idempotent-write'){
          if(f.capability==='memory.handoff'){
            op.idempotencyKey=id
            if(compositeDigest)op.fileDigest=compositeDigest
            op.condition='same admitted task, goal, recipient, source revision and handoff'
          }else if(f.capability==='hippo_prepare_handoff'){
            op.idempotencyKey=inputDigest
            op.condition='current human grant, immutable document revision and ready identity'
          }else{
            op.idempotencyKey=f.capability==='experience.read'?canonical([actor,rt.goal,skillId,rt.selected.find(s=>s.id===skillId)?.version]):String(args.key)
            op.condition=f.capability==='hippo_operation'?'same configured origin, client operation and payload hash':f.capability==='experience.read'?'task, skill version, current eligibility and environment are rechecked':'same sender, recipient, key and message'
          }
        }
        store.change(task,'tool.prepared',JSON.stringify({operationId:id,call}),r=>{noteHistoryAppend(r,'operations',id);(r.toolOperations??=[]).push(op)})
      }
      if(prior&&!prior.calls.some(sameCall))emit('retry-prepared',id,{call},o=>o.calls.push(call))
      const historyGuard=()=>{if(!allowedLookup && ops().some(o=>o.phase==='UNKNOWN'&&o.effect!=='read-only'))veto('RECONCILE_UNKNOWN','TOOL_UNRECONCILED','先按原操作编号核对未确认的副作用')}
      const isWorkerMerge=f.capability==='hippo_integrate'
      const isFileWrite=f.effect!=='read-only'&&['file.edit','file.write','file.patch','hippo_stage_file'].includes(f.capability)
      const workerId=isWorkerMerge?(ops().find(o=>o.id===id)?.target??args.worker):undefined
      const worker=workerId?rt.workers.find(w=>w.id===workerId):undefined
      const names=isWorkerMerge?worker?.files??[]:f.capability==='file.patch'?patchTargets:
        f.capability==='hippo_stage_file'?[args.path]:isFileWrite?[args.file_path]:[]
      const location:MutationLocation=f.capability==='hippo_stage_file'||isWorkerMerge&&taskRow.compose?.strategy==='shared'?'shared-stage':'cwd'
      const targets:MutationTarget[]=[]
      for(const name of names){
        const path=localPath(cwd,name)
        if(path&&!targets.some(t=>t.canonicalKey===canonicalMutationPath(path)))targets.push({location,path,canonicalKey:canonicalMutationPath(path)})
      }
      const targetSample=(t:MutationTarget,taskRow:ReturnType<typeof row>):ReturnType<typeof readMutationPathSample>=>
        store.trust.decision({category:'file',action:'read',risk:'read',path:t.path}).allowed?
          readMutationPathSample(home,taskRow,cwd,t.location,t.path):{sha:'unavailable'}
      const sampleTargets=()=>{
        const taskRow=row()
        return new Map(targets.map(t=>[t.canonicalKey,targetSample(t,taskRow)]))
      }
      const scan=()=>scanWorkspaceManifest(cwd,{allowRead:path=>store.trust.decision({category:'file',action:'read',risk:'read',path}).allowed})
      let beforeScan:ReturnType<typeof scan>|undefined,beforeFiles:ReturnType<typeof sampleTargets>|undefined,returnedFiles:ReturnType<typeof sampleTargets>|undefined
      let returnedVersions:ReturnType<typeof writeReceipts>|undefined
      let foregroundSettled=false,nativePatchPartial=false,nativeMutationFailed=false
      let nativeExitCode:number|undefined,nativeJobRef:string|undefined
      let rotationRefused=false
      const rotationGuard=()=>{
        const delegates=workerDispatch.has(exec.name)
        if(input.historyOnly||!(isShell||isFileWrite||isWorkerMerge||delegates))return
        const deny=(code:string,reason:string):never=>{rotationRefused=true;return veto('DENY',code,reason)}
        let snapshot
        try{snapshot=input.rotationSnapshot?.(exec)}catch{
          input.adoptedBaselines?.clear()
          return deny('HANDOFF_SNAPSHOT_UNAVAILABLE','当前任务、权限或文件事实在采集中变化')
        }
        if(!snapshot){
          input.adoptedBaselines?.clear()
          return deny('HANDOFF_SNAPSHOT_UNAVAILABLE','无法复核当前工作区写入权限')
        }
        const drift=snapshot.mutations.driftItems
        if(input.adoptedBaselines)pruneAdoptedBaselines(input.adoptedBaselines,snapshot)
        if((isShell||delegates)&&drift.length||drift.some(item=>targets.some(t=>t.location===item.location&&t.canonicalKey===item.canonicalKey)))
          return deny('HANDOFF_DRIFT_NO_CAS','该路径有未解决的交接差异。请只读核对版本或选择新路径')
        if(snapshot.blockers.workspaceMutationUnknown&&(delegates||isWorkerMerge||actor!=='main'||isShell))
          return deny('WORKSPACE_MUTATION_UNKNOWN','请先核对 Shell 或工作区写入的未知结果')
        if((isFileWrite||isWorkerMerge)&&(!targets.length||names.some(name=>!localPath(cwd,name))))
          return deny('TOOL_SCOPE','无法确定此次写入的完整路径')
        if((isFileWrite||isWorkerMerge)&&[...sampleTargets().values()].some(s=>s.sha==='unavailable'))
          return deny('HANDOFF_DRIFT_NO_CAS','写入目标或共享草案版本不可复核')
      }
      return {
        policy(kind){
          nativePolicy=kind
          if(!input.historyOnly||prior)emit('native-policy',id,{kind,call},o=>{if(!prior){o.nativePolicy=kind;if(kind==='ask')o.decision='WAIT_FOR_APPROVAL'}})
        },
        admit(actual){
          checkTrust()
          input.writer?.check()
          if(changed())veto('DENY','WINDOW_RETIRED','工具所属窗口或任务已撤权')
          if(!input.historyOnly && store.toolBinding==='rollback')
            veto('DENY','TOOL_DRAINING','工具绑定正在排空')
          if(!actual||actual!==definition)veto('FAIL_CLOSED','TOOL_CHANGED','原生工具已更换或当前不可用')
          if(scopedTools.has(exec.name)&&!registered)veto('FAIL_CLOSED','TOOL_CHANGED','此能力需要本次窗口登记的原工具')
          if(f.capability==='memory.handoff'&&(input.historyOnly||actor!=='main'||!row().compose?.peerId||!compositeDigest))
            veto('DENY','MEMORY_HANDOFF_H3','需要当前项目成员的主窗口及有效来源')
          if(projectedEvidence)try{projectedEvidence()}catch{return veto('DENY','TOOL_REF_UNAVAILABLE','此引用不属于当前任务或已撤权')}
          if(prior&&(nativeReplay&&(prior.calls.find(sameCall)?.inputDigest??prior.inputDigest)!==inputDigest||prior.source!==source||prior.implementation!==implementation))veto('FAIL_CLOSED','TOOL_ID_CONFLICT','原工具调用编号对应的输入或实现不同')
          if(nativeJobQuery&&!input.historyOnly&&!ownsNativeJob())veto('DENY','TOOL_JOB_OWNER','原生作业不属于该任务及执行者')
          // Workflows inspect the owning task's project, which can differ from a child Agent's draft.
          if(f.capability==='hippo_workflow'&&actor!=='main'&&!samePath(cwd,executionDirectory(home,taskRow)))
            veto('DENY','TOOL_SCOPE','当前工作区不能读取来源任务的项目工作流')
          historyGuard()
          if(prior&&isH3ReplayLocked(prior,rt.jobs.find(j=>j.id===id)))veto('RECONCILE_UNKNOWN','TOOL_ALREADY_REGISTERED','核对已登记的原操作 '+id)
          rotationGuard()
          if(input.historyOnly&&!prior){
            const permission=input.authorize(exec,false,f.effect)
            if(permission.kind!=='allow')veto('DENY','TOOL_PERMISSION',permission.kind==='deny'?permission.reason:'任务权限未授予')
            recipientId=permission.recipientId
            if(!actor.startsWith('native:'))input.start(exec,'job-'+randomUUID(),f.effect)
            return
          }
          if(['get_goal','update_goal'].includes(exec.name) && (!f.capability.startsWith('goal.') || actor!=='main'))
            veto('DENY','TOOL_SCOPE','持续目标工具必须使用本轮主会话的原生实现')
          if(f.capability==='project.search'&&!peerFileAllowed(cwd,exec.name,args))veto('DENY','TOOL_SCOPE','搜索范围超出项目')
          if(f.capability==='file.patch'){
            if(!patchTargets.length||patchTargets.some(target=>{
              const path=localPath(cwd,target)
              return !path||!ordinaryFileTarget(cwd,path)||Object.keys(rt.loop?.contract.preserved??{}).some(p=>process.platform==='win32'?p.toLowerCase()===path.toLowerCase():p===path)
            }))veto('DENY','TOOL_SCOPE','补丁目标无法解析、超出项目或受保护')
          }else if(f.capability.startsWith('file.')&&(!f.path||!ordinaryFileTarget(cwd,f.path)))
            veto('DENY','TOOL_SCOPE','文件不在授权工作区或具有共享硬链接')
          if(['file.edit','file.write'].includes(f.capability)&&Object.keys(rt.loop?.contract.preserved??{}).some(p=>process.platform==='win32'?p.toLowerCase()===f.path?.toLowerCase():p===f.path)){
            const denied=input.authorize(exec,false,f.effect)
            veto('DENY','TOOL_PERMISSION',denied.kind==='deny'?denied.reason:'此验收输入受保护')
          }
          if(actor!=='main' && !(f.capability==='experience.read'||f.effect==='read-only'||!actor.startsWith('native:')&&['file.edit','file.write'].includes(f.capability)))
            veto('DENY','TOOL_SCOPE','工具实现不属于该执行者获准的能力')
          if(f.capability==='extension'&&['read','write','edit','glob','grep','skill'].includes(exec.name)&&row().compose?.peerId)
            veto('DENY','TOOL_SCOPE','同名扩展不能取得原生工具的文件权限')
          const permission=input.authorize(exec,prior?.phase==='CONFIRMED',f.effect)
          if(permission.kind!=='allow')veto('DENY','TOOL_PERMISSION',permission.kind==='deny'?permission.reason:'任务权限未授予')
          recipientId=permission.recipientId
          // These definitions use DSH defineTool and its declared input validator.
          if (!prior && actual && (source==='hippo' || source===nativeFile || f.capability==='session.skill' || f.capability.startsWith('goal.'))) {
            const violations=validateJsonSchemaValue(actual.parameters,exec.arguments,'')
            if (violations.length) veto('DENY','TOOL_ARGS_INVALID',violations.join(', '))
            if (f.capability==='session.skill' && !isSkillName(String(args.name)))
              veto('DENY','SKILL_NAME_INVALID','请选择目录中的 Skill 名称')
            if (f.capability==='experience.read') {
              const offset=args.offset??0
              if (String(args.ref).length>180 || typeof offset!=='number' || !Number.isSafeInteger(offset) || offset<0)
                veto('DENY','SKILL_REF_INVALID','证据位置无效')
              if (!input.canReadSkill(skillId))
                veto('DENY','SKILL_NOT_AVAILABLE','此经验已撤销或不在当前任务的可用范围')
            }
          }
          if(!prior && f.capability==='file.read' && f.path){
            const pin=input.visibleRead?.(f.path,args)
            if(pin && projectFileDigest(cwd,f.path)===pin.ref.sha){
              if(args.offset!==undefined || args.limit!==undefined){
                localChecks.set(exec.token,{pin,id,verified:false,projected:false})
              }else{
                emit('memory-in-context',id,{receipt:pin.receipt,ref:pin.ref,path:f.path},o=>{o.previousReceipt=pin.receipt})
                veto('REUSE_CONFIRMED','EVIDENCE_IN_CONTEXT','Complete pinned text is already in this window, receipt '+pin.receipt+
                  ', revision '+pin.ref.revision+', SHA-256 '+pin.ref.sha+'. The local file matches. For a fresh local checksum and edit baseline use offset:1. Include a limit for a numbered excerpt.')
              }
            }
          }
          if(prior){
            if(f.capability==='experience.read'&&!input.canReadSkill(skillId))veto('DENY','SKILL_NOT_AVAILABLE','此经验已撤销或不在当前任务的可用范围')
            if(f.capability==='memory.handoff'){
              const p=prior.memoryHandoff,w=store.workspacePolicy
              if(!p||!w||!store.memory||!compositePath||projectFileDigest(cwd,compositePath)!==p.ref.sha)
                return veto('DENY','TOOL_TARGET_CHANGED','原交接来源或授权已变化')
              try{store.memory.checkHandoff({space:w.id,agent:row().agentId},{space:w.id,agent:p.recipient},p.ref,p.grant)}
              catch{return veto('DENY','MEMORY_DENIED','原交接的收件授权已变化')}
            }
            // A past inbox or evidence rendering may contain material that has since been revoked.
            if(nativeReplay&&(['session.skill','hippo_workflow','native.list_agents','native.list_subagent_models'].includes(f.capability)||
              source==='hippo'&&(['hippo_inbox','hippo_peers','hippo_evidence'].includes(exec.name)||navigationTools.has(exec.name)||f.capability==='hippo_memory'&&memoryArgs(args).action==='receipts')))
              veto('DENY','TOOL_PIN_RECHECK','请在当前授权下重新查询')
            if(prior.reason==='MEMORY_COVERED_IN_WINDOW'||prior.reason==='NATIVE_READ_MATCHED_MEMORY'&&input.visibleRead?.(f.target,args)?.receipt!==prior.previousReceipt)
              veto('DENY','TOOL_PIN_RECHECK','Issue a new read to check which evidence is visible in this window.')
            if(recipientId && prior.target!==recipientId)veto('DENY','TOOL_RECIPIENT_CHANGED','The receipt belongs to another recipient. Inspect the original handoff.')
            if(isH3ReplayLocked(prior,rt.jobs.find(j=>j.id===id))||prior.phase!=='CONFIRMED')veto('RECONCILE_UNKNOWN','TOOL_ALREADY_REGISTERED','核对已登记的原操作 '+id)
            if(f.capability.startsWith('file.') && (!prior.fileDigest||projectFileDigest(cwd,f.target)!==prior.fileDigest))
              veto('DENY','TOOL_TARGET_CHANGED','目标版本已变化，请重新核对原操作 '+id)
            if(!nativeReplay && f.effect==='unknown')veto('DENY','TOOL_INTENT_AMBIGUOUS','已有相同的不透明操作，请核对原回执 '+id)
            if(prior.approvals?.some(a=>a.stage==='inside-native'))veto('DENY','TOOL_APPROVAL_SCOPED','原授权限单次原生操作，请查阅原回执 '+id)
            if(f.capability==='experience.read')veto('DENY','TOOL_PIN_RECHECK','按当前任务条件重新核对固定版本')
            let result:ToolExecutionResult
            try{result=readToolReceipt(home,prior)}catch{ return veto('FAIL_CLOSED','TOOL_RECEIPT_MISMATCH','原回执缺失或摘要不匹配 '+id) }
            if(source==='hippo'&&['hippo_handoff','hippo_memory','hippo_ack','hippo_message'].includes(exec.name)&&!result.isError&&typeof result.value==='string'){
              try{
                const check=(view:Record<string,unknown>)=>{
                  for(const name of ['id','message','ref','grant','receipt','coveredBy']){
                    const alias=view[name]
                    if(typeof alias==='string'&&handlePattern.test(alias))resolveProjection(store,row(),principal,alias)
                  }
                }
                const value=JSON.parse(result.value)
                if(Array.isArray(value))value.forEach(check)
                else {check(value);if(Array.isArray(value.materials))value.materials.forEach(check)}
              }catch{return veto('DENY','TOOL_PIN_RECHECK','原回执引用已过期或撤权，请重新查询')}
            }
            if(!nativeReplay&&!prior.plainReceipt)veto('FAIL_CLOSED','TOOL_PROJECTED_RECEIPT','原回执经过策略转换，请查阅其历史记录')
            if(result.additionalContexts?.length)veto('FAIL_CLOSED','TOOL_CONTEXT_REPLAY','原操作伴随额外上下文，请查阅原回执')
            emit('reuse',id,{decision:'REUSE_CONFIRMED',call})
            return {result,sameCall:!!nativeReplay&&!prior.recoveredBody}
          }
          emit('admitted',id,{decision:'ALLOW',nativePolicy,...(recipientId?{recipientId}:{})},o=>{
            o.phase='ADMITTED';o.decision='ALLOW';o.admitted=now()
            if(recipientId)o.target=recipientId
          })
          if(changed())veto('DENY','WINDOW_RETIRED','工具执行权已过期')
          if(input.writer&&f.effect!=='read-only')input.writer.pin(ops().find(o=>o.id===id)!)
          emit('executing',id,{call},o=>{o.phase='EXECUTING';o.executing=now()})
          input.start(exec,id,f.effect);started=true
        },
        beforeBody(actual){
          checkTrust()
          input.writer?.check()
          if(changed()||actual!==definition||digest(canonical(exec.arguments))!==inputDigest)
            veto('DENY','TOOL_DISPATCH_CHANGED','执行前窗口、工具或参数已变化')
          rotationGuard()
          if(recipientId && !store.peerDirectory().some(p=>p.id===recipientId && p.status!=='ended')){
            recipientRefusedBeforeBody=true
            veto('DENY','TOOL_RECIPIENT_CHANGED','The admitted recipient is no longer available.')
          }
          if(f.capability==='memory.handoff'&&!input.historyOnly&&!prior)admittedHandoffs.set(exec.token,id)
          if(f.capability==='file.read'&&!input.historyOnly&&!prior&&safeFileTarget(cwd,f.path))readStart=projectFileDigest(cwd,f.target)
          if(!prior&&!input.historyOnly&&(isShell||isFileWrite||isWorkerMerge)){
            if(isShell)beforeScan=scan()
            else beforeFiles=sampleTargets()
            emit('mutation-start',id,{},o=>{o.mutationBodyStarted=true;if(beforeScan)o.workspaceBeforeDigest=beforeScan.digest})
          }
        },
        bodyFailed(error:unknown){
          if(f.capability==='hippo_stage_file'&&error instanceof HippoError&&error.code==='STAGE_PREFLIGHT')refusedStage=true
          if(f.capability!=='shell'||exec.signal.aborted||!(error instanceof Error)||error.name!=='SandboxPreparationError'||!('code' in error)||error.code!=='SANDBOX_PREPARATION_FAILED')return
          const cause=error.cause
          sandboxRefused=cause instanceof Error && cause.name==='Win32Error' && 'api' in cause && cause.api==='SetNamedSecurityInfoW' && 'win32Code' in cause && cause.win32Code===5
        },
        returned(result){
          returned=true
          if(beforeScan){
            const value=!result.isError&&object(result.value)
            foregroundSettled=f.capability==='shell'&&settledForegroundShell(result)
            if(value){
              const code=value.exitCode??value.exit_code,ref=value.jobId??value.job_id
              if(typeof code==='number'&&Number.isSafeInteger(code))nativeExitCode=code
              if(typeof ref==='string')nativeJobRef=ref
            }
            nativeMutationFailed=successIsFailure(exec.name,'',result)
          }
          if(beforeFiles){
            returnedFiles=sampleTargets()
            returnedVersions=writeReceipts(f.capability,targets,cwd,result)
            nativePatchPartial=f.capability==='file.patch'&&partialPatchResult(result)
            nativeMutationFailed=result.isError
          }
          if(f.capability.startsWith('file.')&&!prior&&!input.historyOnly){
            const observed=projectFileDigest(cwd,f.target),value=!result.isError&&result.value
            const after=value&&typeof value==='object'&&!Array.isArray(value)?value.after:undefined
            if(typeof after==='string'?digest(after)===observed:f.effect==='read-only')fileVersion=observed
            const check=localChecks.get(exec.token)
            if(check)check.verified=Boolean(!result.isError && observed===check.pin.ref.sha)
          }
          if(!input.historyOnly&&!prior)emit('native-return',id,{},o=>{o.bodyReturned=true;o.bodyDigest=digest(canonical(result))})
        },
        beforePost(result){if(!prior&&!input.historyOnly)beforePostDigest=digest(canonical(result))},
        finish(result){
          if(prior||input.historyOnly)return
          const mutations:RecordedMutation[]=[]
          const settledScan=beforeScan?scan():undefined
          const workspace=beforeScan&&settledScan?workspaceChanges(beforeScan,settledScan):undefined
          if(workspace)mutations.push(...workspace.mutations)
          if(beforeFiles){
            const final=sampleTargets()
            for(const target of targets){
              const key=target.canonicalKey,before=beforeFiles.get(key)!,after=final.get(key)!,beforeSha=before.sha,afterSha=after.sha
              const version=returnedVersions?.get(key),atReturn=returnedFiles?.get(key)
              const identityChanged=Boolean(before.identity&&after.identity&&before.identity!==after.identity)
              const drifted=Boolean(version&&(version.before!==undefined&&version.before!==beforeSha||version.after!==afterSha)||
                atReturn&&(atReturn.sha!==afterSha||atReturn.identity!==after.identity))
              if(beforeSha!==afterSha||version||drifted||identityChanged||afterSha==='unavailable')
                mutations.push({...target,beforeSha,afterSha,...(version?{writeResultDigest:version.after}:{}),
                  ...(drifted?{drifted:true}:{}),...(identityChanged?{identityChanged:true}:{})})
            }
          }
          const text=receiptText(result),external=row().runtime!.operations.find(o=>o.job===id)
          const partial=nativePatchPartial||f.capability==='file.patch'&&partialPatchResult(result)
          const failed=nativeMutationFailed||partial||successIsFailure(exec.name,text,result)||external?.status==='failed'
          // The trusted adopt tool commits its only mutation to the local activation ledger.
          const refusedAdoption=initialPins!==undefined&&result.isError&&pinState()===initialPins
          const refusedFile=f.capability.startsWith('file.')&&!returned&&result.isError&&ops().find(o=>o.id===id)?.approvals?.some(a=>a.stage==='inside-native'&&a.outcome==='rejected')
          const refusedShell=sandboxRefused&&!returned&&result.isError&&result.error.info?.code==='SANDBOX_PREPARATION_FAILED'&&beforePostDigest===digest(canonical(result))
          const refusedRecipient=recipientRefusedBeforeBody&&!returned&&result.isError&&result.error.info?.code==='TOOL_RECIPIENT_CHANGED'&&beforePostDigest===digest(canonical(result))
          const refusedDirection=directionRefused&&!returned&&result.isError&&result.error.info?.code==='TASK_DIRECTION'&&beforePostDigest===digest(canonical(result))
          const stagePreflight=refusedStage&&!returned&&result.isError&&result.error.info?.code==='STAGE_PREFLIGHT'&&beforePostDigest===digest(canonical(result))
          const progress=f.capability==='memory.handoff'?ops().find(o=>o.id===id)?.memoryHandoff:undefined
          const beforePublication=f.capability==='memory.handoff'&&!progress&&!returned&&result.isError&&unpublishedMemoryHandoff(store,task,id)
          const noDelivery=beforePublication||f.capability==='memory.handoff'&&progress?.stage==='revoked'
          const unknown=partial||external&&['issued','unknown'].includes(external.status) ||
            started&&!rotationRefused&&!refusedFile&&!refusedAdoption&&!refusedShell&&!refusedRecipient&&!refusedDirection&&!stagePreflight&&!noDelivery&&f.effect!=='read-only'&&(result.isError||!returned)&&external?.status!=='confirmed'&&external?.status!=='failed'
          const phase=!started||rotationRefused||beforePublication||refusedFile||refusedShell||stagePreflight||(refusedRecipient||refusedDirection)&&!unknown?'REJECTED':unknown?'UNKNOWN':failed?'FAILED':'CONFIRMED'
          const receiptDigest=writeToolReceipt(home,task,id,result)
          const update=(o:ToolOperation)=>{
            o.phase=phase;o.ended=now();o.resultFailed=failed;o.plainReceipt=beforePostDigest===digest(canonical(result));o.receiptDigest=receiptDigest;o.outputDigest=digest(text);o.textBytes=Buffer.byteLength(text)
            if(beforeScan||beforeFiles){
              o.mutationPaths=mutations
              const revision=row().revision
              if(revision!==undefined)o.mutationSeq=revision+1
              o.settledDuringDrain=!input.current()||row().runtime!.goal!==o.originGoal
            }
            if(workspace&&settledScan){
              o.workspaceAfterDigest=settledScan.digest
              o.workspaceScanComplete=workspace.complete
              o.workspaceMutationUnknown=!refusedShell&&(!workspace.complete||!foregroundSettled||exec.signal.aborted||result.isError)
            }
            o.receiptPath=receiptReference(task,id,receiptDigest);o.evidence=started?task+'/'+id:o.receiptPath
            if(refusedShell){o.reason='SANDBOX_REFUSED_BEFORE_PROCESS';o.decision='DENY'}
            if(!started)o.decision=denial??'DENY'
            if(partial)o.reason='PARTIAL_NATIVE_PATCH'
            if(result.isError)o.reason??=result.error.info?.code??safeText(result.error.message,200)
            if(external){o.externalId=external.id;if(external.providerId)o.nativeJob=external.providerId}
            if(beforeScan){
              if(nativeExitCode!==undefined)o.processExitCode=nativeExitCode
              if(nativeJobRef)o.nativeJob=nativeJobRef
            }else if(!result.isError && result.value && typeof result.value==='object'&&!Array.isArray(result.value)){
              const code=result.value.exitCode??result.value.exit_code
              if(f.capability==='shell'&&typeof code==='number'&&Number.isSafeInteger(code))o.processExitCode=code
              const ref=result.value.jobId??result.value.job_id
              if(typeof ref==='string')o.nativeJob=ref
            }
            if(fileVersion)o.fileDigest=fileVersion
            if(!failed&&returned&&readStart&&fileVersion===readStart&&safeFileTarget(cwd,f.path)&&projectFileDigest(cwd,f.target)===readStart)o.readRevisionVerified=true
            const check=localChecks.get(exec.token)
            if(!result.isError&&check?.projected){o.reason='NATIVE_READ_MATCHED_MEMORY';o.previousReceipt=check.pin.receipt}
            if(o.readRevisionVerified&&!check?.projected&&phase==='CONFIRMED'&&f.capability==='file.read'&&!result.isError){
              try{
                if(localPath(cwd,object(result.value)?.path)===o.target){
                  const coverage=visibleReadCoverage(result)
                  if(coverage)o.readCoverage=coverage
                }
              }catch{/* Optional exposure evidence cannot change the native receipt. */}
            }
            if(pulling&&!result.isError&&typeof result.value==='string'){
              try{
                const used=JSON.parse(result.value).coveredBy
                if(typeof used==='string'){o.reason='MEMORY_COVERED_IN_WINDOW';o.previousReceipt=used}
              }catch{ /* Only a confirmed covered result carries a read reference. */ }
            }
            if(o.mutationBodyStarted)o.mutationEvidenceSha256=mutationEvidenceDigest(o)
          }
          if(started)input.settle(id,text,failed,update)
          else emit('rejected',id,{phase,decision:denial??'DENY'},update)
          const read=f.capability==='file.read'?ops().find(o=>o.id===id):undefined
          if(read?.readRevisionVerified&&read.plainReceipt&&input.adoptedBaselines&&input.current()&&phase==='CONFIRMED'){
            const snapshot=input.rotationSnapshot?.(exec)
            const entry=snapshot?.mutations.driftItems.find(m=>m.location==='cwd'&&m.canonicalKey===canonicalMutationPath(f.target))
            if(snapshot&&entry&&entry.pathMutationSeq!=='unknown'&&fileVersion&&entry.liveSha===fileVersion){
              input.adoptedBaselines.set(mutationKey(entry.location,entry.canonicalKey),{windowId:snapshot.windowId,contractRevision:snapshot.contractRevision,
                canonicalKey:entry.canonicalKey,adoptedSha:fileVersion,pathMutationSeq:entry.pathMutationSeq})
            }
          }
          if(f.capability==='hippo_project_map'&&phase==='CONFIRMED'&&returned)input.confirmedMap?.(exec,text)
        },
      }
    },
  }
  ctx.tools.bindOperations(agent,boundary)
}
