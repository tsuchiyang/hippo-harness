/** Host-owned delivery requirements and receipts, evaluated against the current task goal. */
import { projectName } from './composition-files.ts'
import { assessCheck,latestChecks,refusedShellChecks,unresolvedCheck } from './check-observations.ts'
import { safeFileTarget } from './tool-admission.ts'
import { currentVerification, digest, isCheck, namedConditions, safeText, type Job, type Runtime, type Stamp } from './continuity.ts'
import { checkValue, valueSource, type ValueEvidence } from './value-evidence.ts'
import {blockedEdit,ownerDirection,type TaskRestrictions} from './task-direction.ts'
import {pendingFileWrites,pendingGeneration} from './request-contract.ts'
import {pendingTools} from './tool-contract.ts'
import type { Task } from './state.ts'

export interface Acceptance {
  test?:string
  inferFromPrompt?:boolean
  artifacts?:{path:string; sha256:string}[]
  preserve?:string[]
  review?:boolean
}
export interface Contract {
  objective:string; goal:number; firstInput:number; exact:boolean; test:string|null; review:boolean
  artifacts:NonNullable<Acceptance['artifacts']>; preserved:Record<string,string>; amendmentPins?:string[]; editPaths:string[]; mayRepairCode:boolean
  restrictions?:TaskRestrictions
  directionVersion?:1
}
export interface Condition {
  key:string; status:'PASS'|'FAIL'|'UNKNOWN'; reason:string; refs:string[]; fact?:string; repair?:string
}
export interface Verification {
  status:Condition['status']; conditions:Condition[]; refs:string[]; value?:ValueEvidence
}
const safePath=(p:unknown):p is string=>typeof p==='string' && projectName(p)
const sum=(v:unknown):v is string=>typeof v==='string' && /^[a-f0-9]{64}$/u.test(v)
export function acceptance(input:unknown):Acceptance|undefined {
  if(input===undefined)return
  if(!input || typeof input!=='object' || Array.isArray(input))throw Error('验收条件无效')
  const spec=input as Acceptance
  if(!Object.keys(spec).length || Object.keys(spec).some(k=>!['test','artifacts','preserve','review','inferFromPrompt'].includes(k))
    || spec.inferFromPrompt!==undefined && typeof spec.inferFromPrompt!=='boolean'
    || spec.test!==undefined && (typeof spec.test!=='string' || spec.test.length>400 || !isCheck(spec.test))
    || spec.artifacts!==undefined && (!Array.isArray(spec.artifacts)||spec.artifacts.length>16||spec.artifacts.some(a=>!a||!safePath(a.path)||!sum(a.sha256)))
    || spec.preserve!==undefined && (!Array.isArray(spec.preserve)||spec.preserve.length>16||spec.preserve.some(p=>!safePath(p)))
    || spec.review!==undefined && typeof spec.review!=='boolean')throw Error('只接受项目测试、文件摘要和用户验收条件')
  return { ...(spec.inferFromPrompt===false?{inferFromPrompt:false}:{}),...(spec.test?{test:spec.test.trim()}:{}),...(spec.artifacts?.length?{artifacts:spec.artifacts.map(a=>({path:a.path,sha256:a.sha256}))}:{}),
    ...(spec.preserve?.length?{preserve:[...new Set(spec.preserve)]}:{}),...(spec.review?{review:true}:{}) }
}
export function contractFor(task:Task,cwd:string,firstInput:number,prior?:Contract):Contract {
  const rt=task.runtime!,messages=task.messages.slice(firstInput).filter(m=>m.from==='user'&&!m.mailId&&!m.senderId&&m.delivery!=='rejected')
  const objective=messages.map(m=>m.text).join('\n')||task.compose!.prompt
  const spec=firstInput===0?task.compose!.acceptance:undefined
  if(task.compose?.surface==='chat')return {objective,goal:rt.goal,firstInput,exact:false,test:null,review:false,artifacts:[],preserved:{},editPaths:[],mayRepairCode:false,directionVersion:1}
  const infer=task.compose?.acceptance?.inferFromPrompt!==false
  const direction=ownerDirection(messages.length?messages.map(m=>m.text):[objective],infer)
  const exact=Boolean(infer && task.compose?.project && valueSource(objective))
  const test=spec?.test??(direction.test?'*':null)
  const pinned=prior?{...prior.preserved}:Object.fromEntries((spec?.preserve??[]).map(p=>[p,namedConditions(cwd,[p]).files[p]!]))
  for(const path of prior?.amendmentPins??[])if(!spec?.preserve?.includes(path))delete pinned[path]
  const retained=Object.entries(messages.at(-1)?.amendmentOutputs??{}).filter(([path,sha])=>safePath(path)&&sum(sha)&&safeFileTarget(cwd,path))
  const observed=retained.length?namedConditions(cwd,retained.map(([path])=>path)).files:{}
  const amendmentPins=retained.filter(([path,sha])=>observed[path]===sha && !Object.hasOwn(pinned,path)).map(([path,sha])=>{pinned[path]=sha;return path})
  const supplied=Boolean(spec?.test||spec?.artifacts?.length)
  const review=Boolean(spec?.review || direction.review || (infer && supplied && messages.length>1))
  return {objective,goal:rt.goal,firstInput,exact,test,review,directionVersion:1,artifacts:spec?.artifacts??[],preserved:pinned,...(amendmentPins.length?{amendmentPins}:{}),
    editPaths:direction.editPaths,mayRepairCode:direction.mayRepairCode,...(direction.restrictions?{restrictions:direction.restrictions}:{})}
}
/** Historical jobs can lack provenance. New query capabilities require a registered classification. */
export const readOnlyJob=(name:string,classified?:boolean)=>classified??['read','read_image','grep','glob','hippo_evidence','hippo_peers','hippo_inbox','hippo_outline','hippo_project_map'].includes(name)
export function recordedReadOnly(rt:Runtime, job:Job) {
  const operation=rt.toolOperations?.find(op=>op.id===job.id)
  return operation ? operation.effect==='read-only' : readOnlyJob(job.name,job.readOnly)
}

function hasDeliveryEffects(task:Task, firstInput:number) {
  const rt=task.runtime!
  const started=task.messages[firstInput]?.time
  const inObjective=(goal:number, time:string)=>goal===rt.goal || (started!==undefined && time>=started)
  // Dispatch remains a non-replayable side effect. Returned, read-only worker reports are already verified deliverables.
  const reports=new Set<string>()
  for(const op of rt.toolOperations??[]){
    if(op.source!=='hippo'||op.capability!=='hippo_delegate'||op.phase!=='CONFIRMED'||!op.receiptDigest)continue
    const workers=rt.workers.filter(w=>w.source==='lead'&&w.goal===op.goal&&w.role===op.target)
    if(workers.length&&workers.every(w=>w.status==='returned'&&w.result?.trim()&&!w.files?.length&&!w.mergePending?.length))reports.add(op.id)
  }
  return rt.jobs.some(j=>j.status==='succeeded' && inObjective(j.goal,j.start) && !reports.has(j.id) && !recordedReadOnly(rt,j)) ||
    rt.toolOperations?.some(o=>o.phase==='CONFIRMED' && o.effect!=='read-only' && inObjective(o.goal,o.created) && !reports.has(o.id))===true
}

export function unresolvedEffects(task:Task):string[] {
  const rt=task.runtime!
  const unresolved=rt.jobs.filter(j=>['running','unknown'].includes(j.status) && !recordedReadOnly(rt,j) &&
    !(j.name==='hippo_operation' && rt.operations.some(o=>o.job===j.id && ['confirmed','failed'].includes(o.status))))
  return [...new Set([...unresolved.map(j=>j.id),...(rt.toolOperations??[]).filter(o=>o.phase==='UNKNOWN'&&o.effect!=='read-only').map(o=>o.id)]),...rt.operations.filter(o=>o.status==='issued'||o.status==='unknown').map(o=>o.id)]
}

/** Reuse the original admission receipt. A refused tool has no authority over a separate conversational reply. */
export function permissionBlock(task:Task):string|undefined {
  const rt=task.runtime,loop=rt?.loop,id=loop?.denied
  if(!rt||!loop||!id)return
  const op=rt.toolOperations?.find(o=>o.task===task.id && o.owner===task.agentId && o.actor==='main' && o.goal===rt.goal &&
    o.calls.some(c=>c.window===loop.window && c.generation===loop.generation &&
      (id==='tool:'+c.callId || o.approvals?.some(a=>a.id===id && a.outcome==='rejected'))))
  const contract=loop.contract
  const required=contract.test || contract.exact || contract.artifacts?.length || Object.keys(contract.preserved??{}).length ||
    contract.editPaths?.length || rt.objective && rt.objective.phase!=='complete'
  if(!required && op?.phase==='REJECTED' && op.decision==='DENY' && op.ended && op.receiptDigest &&
    !op.mutationPaths?.length && !op.workspaceMutationUnknown && !op.shellExternalEffectUnknown)return
  const file=op?.capability.startsWith('file.') && projectName(op.target) ? '「'+safeText(op.target,120)+'」' : ''
  const action=op?.capability==='file.write'||op?.capability==='file.edit'?'写入'+file:op?.capability==='file.read'?'读取'+file:'这项操作'
  return '当前授权不允许'+action+'。可以在原对话补充资料或调整要求。要停止这项任务，请发送“结束本轮”。'
}

/** Verification and local dismissal both wait for the original operations to settle. */
function outstandingReceipts(task:Task) {
  const rt=task.runtime!,effects=unresolvedEffects(task)
  if(!rt.loop?.denied)return effects
  return [...new Set([...effects,...pendingTools(rt,true),...pendingFileWrites(rt.providerAuxiliary),
    ...pendingGeneration(rt.charges,true),...rt.charges.filter(c=>c.state==='unknown'||c.state==='reserved').map(c=>c.id),
    ...(rt.toolOperations??[]).filter(o=>o.goal===rt.goal && (o.workspaceMutationUnknown||o.shellExternalEffectUnknown)).map(o=>o.id)])]
}

export function deliveredReply(task:Task,answer:string) {
  const loop=task.runtime!.loop!
  return answer.trim()?task.messages.findLastIndex((m,i)=>i>=loop.contract.firstInput && m.from==='assistant' &&
    m.window===loop.window && m.text===answer && (!m.delivery||m.delivery==='sent')):-1
}

export function waitingOnPermission(task:Task) {
  const rt=task.runtime,loop=rt?.loop
  return Boolean(task.compose?.native && task.state==='blocked' && loop?.state==='WAITING_APPROVAL' && !loop.owner &&
    loop.candidate && loop.denied && loop.contract.goal===rt?.goal && !rt.interactions?.length &&
    !rt.pendingDecision && !rt.heldDecision && !rt.pendingWindow && !loop.budgetPause &&
    (!rt.takeover||rt.takeover.phase==='returned') && !rt.workers.some(w=>w.status==='working'||w.status==='paused') &&
    !outstandingReceipts(task).length &&
    loop.verification?.conditions.some(c=>c.key==='permission'&&c.status!=='PASS'))
}
export function verifyDelivery(task:Task,cwd:string,home:string,answer:string,command=false):Verification {
  const rt=task.runtime!,loop=rt.loop!,c=loop.contract
  if(task.compose?.surface==='chat'){
    const status=answer.trim()?'PASS':'UNKNOWN'
    const refs=rt.charges.filter(charge=>charge.window===loop.window).map(charge=>charge.id).slice(-1)
    return {status,refs,conditions:[{key:'reply',status,reason:status==='PASS'?'已收到讨论回复':'尚未收到可显示的回复',refs}]}
  }
  const jobs=rt.jobs.filter(j=>j.goal===rt.goal && j.actor==='main')
  const checks:Condition[]=[]
  const add=(key:string,status:Condition['status'],reason:string,refs:string[]=[],fact?:string,repair?:string)=>checks.push({key,status,reason,refs,...(fact===undefined?{}:{fact}),...(repair?{repair}:{})})
  const held=outstandingReceipts(task)
  if(held.length)add('effects','UNKNOWN','原操作结果尚未确认，须先查原回执',held)
  const permission=permissionBlock(task)
  if(permission)add('permission','UNKNOWN',permission,[loop.denied!])
  const names=[...Object.keys(c.preserved),...c.artifacts.map(a=>a.path)]
  const files=names.length?namedConditions(cwd,names).files:{}
  for(const [p,h] of Object.entries(c.preserved)){
    const ok=sum(h)&&files[p]===h
    add('preserve:'+p,ok?'PASS':'FAIL',ok?'受保护输入摘要匹配':'受保护输入缺失或发生变化',[p+'#'+files[p]],files[p])
  }
  for(const a of c.artifacts){
    const h=files[a.path],ok=h===a.sha256
    const restricted=c.restrictions&&blockedEdit(c.restrictions,a.path)
    add('artifact:'+a.path,ok?'PASS':'FAIL',ok?'交付文件摘要匹配':restricted?'交付文件摘要未匹配，当前指令要求保留该文件':'交付文件摘要未匹配',[a.path+'#'+h],h,ok||restricted?undefined:'核对并修复项目文件 '+a.path)
  }
  const value=c.exact?checkValue(home,cwd,task.id,rt.goal,c.objective,answer,jobs):undefined
  if(c.exact){
    const ok=value?.status==='matched' && !!value.readJob
    const evidence=jobs.filter(j=>j.name==='read'&&j.path===value?.source && j.status==='succeeded').at(-1)
    const refs=[value?.sourceHash&&value.source+'#'+value.sourceHash,evidence?.id].filter((s):s is string=>!!s)
    add('value',ok?'PASS':value?.status==='mismatch'?'FAIL':'UNKNOWN',ok?'回答、源码字段和本轮读取回执吻合':value?.status==='mismatch'?'交付值与项目来源不符':'缺少可核对的原始字段或本轮读取回执',
      refs,JSON.stringify([value?.sourceHash,Boolean(evidence),value?.status]),ok?undefined:'读取原始项目字段，按用户要求核对并交付')
  }
  if(c.test){
    const latest=latestChecks(jobs,rt.goal,c.test)
    const snapshots=new Map<string,Stamp>()
    const refused=refusedShellChecks(rt.toolOperations)
    const observations=latest.map(j=>assessCheck(j,j.id,rt.goal,cwd,snapshots,refused))
    const setup=observations.find(check=>check.notRunReason==='workspace-access')
    const unresolved=setup??(c.test==='*'?unresolvedCheck(observations):undefined)
    const j=unresolved?latest.find(j=>j.id===unresolved.evidence):latest.at(-1)
    const bounded=j?.after?.coverage?.startsWith('bounded')===true
    const current=j?.after&&snapshots.get(JSON.stringify(Object.keys(j.after.files).sort()))
    const ok=!unresolved && !bounded && j?.status==='succeeded' && rt.accepted?.job===j.id && currentVerification(task,cwd,current)
    const failed=unresolved?.state==='failed'||j?.status==='failed'
    const diagnostic=(j?.output??'').split(/\r?\n/u).filter(s=>/assertion|expected:|actual:|error:|not ok|✖/iu.test(s)).slice(0,4)
      .map(s=>s.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/giu,'').trim()).join(' ').slice(0,420)
    // This diagnostic can explain a failure. Only a Host receipt can establish that a process never started.
    const deniedDirectory=j?.name==='pwsh' && /^Set-Location: .*?(?:access .*denied|拒绝访问|被拒绝)/imu.test(j.output??'')
    const reason=ok?'当前文件版本通过项目测试':c.restrictions?.noTests?'已按用户要求暂停运行测试，现有回执未满足验收条件':bounded?'现有快照未覆盖完整测试输入，须缩小或明确验收范围':failed
      ?deniedDirectory?'PowerShell 报告无法进入项目目录。请确认当前账号和受限终端都能访问该目录。':'项目测试失败'
      :'缺少当前目标和文件版本的测试回执'
    if(setup){
      add('tests','UNKNOWN','Windows 无法在当前项目目录启动受限终端，测试未运行。请在当前账号可管理的项目目录中重试。',[setup.evidence])
    }else{
      add('tests',ok?'PASS':failed?'FAIL':'UNKNOWN',unresolved?reason+' · '+unresolved.command:reason,
        latest.map(j=>j.id),JSON.stringify([j?.command,j?.status,diagnostic,Boolean(ok),...observations.map(c=>[c.command,c.state])]),ok||bounded||c.restrictions?.noTests?undefined:'检查原作业及当前源码，再运行用户要求的项目测试')
    }
  }
  if(command)add('command','PASS','原生 DSH 命令成功返回',['message:'+task.messages.findLastIndex(m=>m.from==='assistant')],digest(answer))
  if(!command && (c.review || (task.compose?.professional!==false && !checks.length && hasDeliveryEffects(task,c.firstInput))))
    add('user','UNKNOWN','请在阅读交付后确认验收，或补充可检查的条件')
  if(!checks.length){
    const index=deliveredReply(task,answer)
    if(index>=0)add('reply','PASS','本轮回复已送达',['message:'+index])
    else add('reply','UNKNOWN','这一轮结束时没有收到回复')
  }
  return {status:checks.some(c=>c.status==='FAIL')?'FAIL':checks.some(c=>c.status==='UNKNOWN')?'UNKNOWN':'PASS',
    conditions:checks,refs:[...new Set(checks.flatMap(c=>c.refs))],...(value?{value}:{})}
}
export function verifiedFacts(result:Verification) {
  return result.conditions.filter(c=>c.key!=='user').map(c=>digest(JSON.stringify([c.key,c.status,c.fact??''])))
}
export function confirmedJobs(rt:Runtime) {
  const effects=new Map(rt.toolOperations?.map(op=>[op.id,op.effect==='read-only']))
  return rt.jobs.filter(j=>j.status==='succeeded'&&!readOnlyJob(j.name,effects.get(j.id)??j.readOnly))
    .map(j=>({id:j.id,action:safeText(j.label,140)}))
}
