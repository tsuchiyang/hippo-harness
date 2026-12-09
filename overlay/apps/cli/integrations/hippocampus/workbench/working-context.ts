import {digest,safeText,type Job,type Worker,type capsule} from './continuity.ts'
import {permissionBlock,readOnlyJob} from './task-verification.ts'
import {pendingFileWrites} from './request-contract.ts'
import type {HandleRef} from './cognitive-handles.ts'
import type {Store,Task} from './state.ts'
import {available,principalFor} from './cognitive-projection.ts'
import {isH3ReplayLocked} from './tool-contract.ts'
import type {WindowSnapshot} from './window-snapshot.ts'

/** The optional index is bounded. A transport must hold, never truncate, an oversized mandatory set. */
export const WORKING_BYTES=4096
export const WORKING_LIMIT=32000
/** The existing signed Runtime worker envelope has a physical 32,000-byte limit. Other requests use normal provider admission. */
export function requireHandoffSize(text:string){
  if(Buffer.byteLength(text)>WORKING_LIMIT)throw Error('硬约束与未结操作超过上下文容量；请保留原记录并缩小任务范围')
  return text
}
export const workingMessagePrefix='hippo-working-'
export const workingStateHeading='Hippo working context · current Host facts. Respond to the owner request.'
const clean=(value:string)=>safeText(value,value.length)
const size=(value:string)=>Buffer.byteLength(value)
const shortened=(s:string,n:number)=>s.length<=n?clean(s):clean(s.slice(0,n))+'… [excerpt]'
export interface WorkingView {
  worker?:Worker|undefined
  child?:boolean
  canRead?:boolean
  ownerTextOnWire?:string[]
  ownerIndex?:number|undefined
  switchedFrom?:string|undefined
  previousWindow?:string|undefined
  checkedRevision?:boolean|undefined
  methodTitle?:(id:string)=>string|undefined
  extra?:string[]
  budget?:number
  snapshot?:WindowSnapshot
}
const genuine=(m:Task['messages'][number])=>m.from==='user'&&!m.senderId&&!m.mailId&&m.delivery!=='rejected'
const jobRef=(j:Job):HandleRef=>({kind:'J',id:j.id,...(j.resultDigest?{digest:j.resultDigest}:{})})

/** Keep the complete set in the Host. Reveal path names only under live read permission. */
export function rotationWorkingLines(store:Store,task:Task,snapshot:WindowSnapshot,view:'handoff'|'live'='handoff'):string[] {
  if(task.runtime?.goal!==snapshot.goal)throw Error('窗口快照与当前任务目标不一致')
  const {driftItems,manifestRef}=snapshot.mutations
  const matchedUnverified=view==='handoff'?snapshot.mutations.matchedUnverified:snapshot.mutations.matchedUnverified.filter(item=>
    item.settledDuringDrain||item.originWindows.some(id=>id!==snapshot.windowId)||item.originGoals.some(goal=>goal<snapshot.goal))
  const count=driftItems.length+matchedUnverified.length,lines:string[]=[]
  if(snapshot.blockers.workspaceMutationUnknown)lines.push('Workspace changes remain unknown. Reconcile original operations before writing or rotating.')
  if(!count)return lines
  const selected=new Set([...driftItems,...matchedUnverified].slice(0,12))
  const names=(items:typeof driftItems)=>items.filter(m=>selected.has(m)).map(m=>{
    if(!store.trust.decision({category:'file',action:'read',risk:'read',path:m.path}).allowed)return {path:'[restricted]',state:m.liveStatus}
    return {location:m.location,path:m.path,state:m.liveStatus,verification:m.verificationState,originGoals:m.originGoals,
      ...(m.settledDuringDrain?{settledDuringDrain:true}:{})}
  })
  lines.push('unverifiedMutationCount='+count)
  if(matchedUnverified.length)lines.push('UNVERIFIED_MUTATIONS '+JSON.stringify(names(matchedUnverified)))
  if(view==='live'&&matchedUnverified.length)lines.push('These inherited changes already match the recorded files. Refer to them when editing or testing. Repeated reads do not verify document behavior.')
  if(driftItems.length)lines.push('HANDOFF_DRIFT '+JSON.stringify(names(driftItems))+'. Inspect the live versions before proposing a resolution.')
  if(count>12){
    lines.push('Mutation list truncated in this view (12/'+count+').')
    if(manifestRef)lines.push('unverifiedMutationManifestRef='+manifestRef+' (hippo_evidence, append #1, #2, …)')
    else if(view==='handoff')lines.push('Complete mutation manifest must be sealed before transfer.')
  }
  return lines
}

/** Compile only from the supplied Host task and this window's actual actor. All lookups recheck authorization. */
export function workingContextParts(store:Store,t:Task,view:WorkingView={}) {
  const rt=t.runtime,loop=rt?.loop,c=loop?.contract,worker=view.worker,child=!!view.child
  if(worker&&(!rt?.workers.some(w=>w.id===worker.id&&w.window===worker.window&&w.goal===rt.goal)||worker.goal!==rt.goal))
    throw Error('协作者的任务归属或目标已变化')
  const agent=principalFor(t,worker?.id??'main'),canRead=(view.canRead??t.compose?.surface!=='chat')&&!child
  const alias=(ref:HandleRef)=>store.handles.issue(t.id,agent,ref)
  // Only the goal contract and the fixed assignment belong ahead of the native conversation.
  const contract=['Hippo task contract · quoted Host facts. User instructions and live permissions apply.']
  const hard:string[]=[workingStateHeading]
  const optional:{score:number;line:()=>string}[]=[]
  let excluded=0
  const add=(score:number,line:()=>string)=>optional.push({score,line})
  const all=t.messages.slice(c?.firstInput??0).filter(genuine)
  const directions=t.messages.slice(c?.firstInput??0,view.ownerIndex===undefined?undefined:view.ownerIndex+1).filter(m=>genuine(m)&&(m.delivery!=='pending'||view.ownerTextOnWire?.includes(m.text)))
  const fromOwner=c&&all.map(m=>m.text).join('\n')===c.objective
  const authoritative=fromOwner?directions.map(m=>m.text).join('\n'):c?.objective||directions.at(-1)?.text||t.compose?.prompt||t.title
  if(worker)contract.push('Assignment: '+clean(worker.assignment))
  const supplied=new Set(view.ownerTextOnWire??[])
  // Only omit exact owner text already present in this request. Preserve all earlier amendments in an active contract.
  const separate=fromOwner?directions.map(m=>m.text):[authoritative]
  const missing=separate.filter(line=>!supplied.has(line))
  const scoped=child||!!worker
  const latest=directions.at(-1)
  if(!scoped && latest && /总计|合计|总数|总共|总额|总人数|一共|全天|\b(?:totals?|overall|altogether)\b/iu.test(latest.text)){
    const table=latest.attachments?.some(a=>a.kind==='file' && /\.(?:csv|tsv)$/iu.test(a.name)) ||
      /^[^,\t\r\n]+[,\t][^\r\n]+\r?\n[^,\t\r\n]+[,\t]/mu.test(latest.text)
    if(table)add(40,()=>'For a breakdown and an overall figure, compute the overall from eligible records and check it against the non-overlapping groups. A requested summary with no matching category in the data usually means the aggregate. Lead with that figure and name its scope. Report an empty category separately only if the user asks for it.')
  }
  const assigned=(p:string)=>!scoped||worker?.files?.some(f=>process.platform==='win32'?f.toLowerCase()===p.toLowerCase():f===p)===true
  contract.push(scoped?'Goal: this assignment. Report findings to the parent.':'Goal: follow the owner requirements for this task.')
  if(!scoped&&missing.length)hard.push('Goal / owner requirements: '+missing.map(clean).join('\n'))
  const preserved=Object.keys(c?.preserved??{}).sort()
  const visiblePreserved=preserved.filter(assigned)
  if(visiblePreserved.length)contract.push('Preserve: '+visiblePreserved.join(', '))
  if(visiblePreserved.length<preserved.length)contract.push('Other inputs are protected by the task contract.')
  if(c?.test)contract.push(scoped?'The lead verifies the required project check.':'Required check: '+c.test)
  if(c?.exact)contract.push('Check the original source for the exact requested value.')
  if(c?.review)contract.push('Owner acceptance required.')
  const targets=c?.artifacts.map(a=>a.path).filter(assigned).sort()??[]
  if(targets.length)contract.push('Required content revisions (Host checks digests): '+targets.join(', '))
  if(t.compose?.surface==='chat'||t.compose?.handoffReadOnly||child||worker&&!worker.files?.length)contract.push('Authorization: read only.')
  else if(worker?.files?.length)contract.push('Authorization: write only assigned drafts: '+worker.files.join(', ')+' | lead integrates and verifies')
  const limits=c?.restrictions
  if(limits){
    const mayName=(p:string)=>assigned(p)&&store.trust.decision({category:'file',action:'read',risk:'read',path:p}).allowed
    if(limits.noTests)hard.push('Owner instruction: do not run tests.')
    if(limits.readOnly){
      const allowed=limits.allowedEdits?.filter(mayName).sort()??[]
      hard.push(allowed.length?'Owner permits edits only to: '+allowed.join(', '):'Owner instruction: read only.')
    }
    const protectedPaths=limits.protectedPaths??[],visible=protectedPaths.filter(mayName).sort()
    if(visible.length)hard.push('Do not edit: '+visible.join(', '))
    if(visible.length<protectedPaths.length)hard.push('Other protected paths must also remain unchanged.')
  }
  if(t.compose?.surface==='chat'&&!child&&!worker){
    const decisions=store.handoffs.decisions(t.id),superseded=new Set(decisions.map(d=>d.supersedes))
    for(const d of decisions.filter(d=>!superseded.has(d.id))){
      if(d.status==='accepted'||d.status==='goal')hard.push('Owner '+d.status+': '+clean(d.text))
      if(d.status==='open'||d.status==='proposed')add(1,()=>d.status+' (unaccepted): '+shortened(d.text,160))
    }
  }
  const unmet=loop?.verification?.conditions.filter(k=>k.status!=='PASS')??[]
  if(scoped&&unmet.length)hard.push('The lead has outstanding project checks.')
  else for(const condition of unmet)hard.push(condition.status+' '+clean(condition.key)+' — '+clean(condition.reason))
  const auth:string[]=[]
  if(rt?.team&&!scoped)auth.push('task collaboration enabled: use hippo_delegate for each independent assignment and collect its actual report. Omit files for read-only work.')
  if(worker&&!worker.files?.length)auth.push('read-only assignment: use facts supplied in your assignment directly. Look up only evidence references the host actually supplied.')
  if(store.workspacePolicy?.permission==='read')auth.push('workspace read only')
  if(t.compose?.peerId)auth.push('member '+store.peer(t.compose.peerId).access)
  if(rt?.plan)auth.push('plan mode')
  const preset=rt?.permissionPreset??t.compose?.permissionPreset??t.compose?.defaultPermissionPreset
  if(preset)auth.push('native policy '+preset)
  if(rt?.takeover&&rt.takeover.phase!=='returned')auth.push('owner takeover '+rt.takeover.phase)
  if(loop?.denied)auth.push(permissionBlock(t)?'a required action is outside the current permission; ask the owner for the missing input or a different approach':
    'one tool was refused; use the conversation, attached evidence or another permitted method')
  if(loop?.budgetPause)auth.push('budget paused '+loop.budgetPause.code)
  if(rt?.limits.requests!==undefined)auth.push('requests '+rt.charges.length+'/'+rt.limits.requests)
  if(rt?.limits.usd!==undefined)auth.push('task cost ceiling USD '+rt.limits.usd)
  if(store.workspacePolicy?.requests!=null)auth.push('workspace request ceiling '+store.workspacePolicy.requests)
  if(store.workspacePolicy?.nano!=null)auth.push('workspace cost ceiling '+store.workspacePolicy.nano+' nanoUSD')
  if(t.compose?.strategy)auth.push('project '+t.compose.strategy)
  for(const r of store.trust.restrictions()){
    const path=(child||worker)&&r.path&&!worker?.files?.some(p=>p===r.path||p.startsWith(r.path+'/'))?'restricted path':r.path
    auth.push('denied '+[r.category,r.action,path].filter(Boolean).join(' '))
  }
  if(auth.length)hard.push('Authorization: '+[...new Set(auth)].join(' | '))
  hard.push('Progress: '+[t.state,loop?.state??t.stage,rt?'goal '+rt.goal:null].filter(Boolean).join(' / '))
  if(view.switchedFrom)hard.push('Model continuity from '+clean(view.switchedFrom)+'.')
  const jobs=rt?.jobs??[],ops=rt?.toolOperations??[],services=rt?.operations??[]
  const currentActor=(actor:string)=>!child&&(!worker||actor===worker.id)
  const pathAllowed=(j:Job)=>store.trust.decision(j.path?{category:'file',action:'read',risk:'read',path:j.path}:{category:'file',action:'read',risk:'read',tree:true}).allowed
  const visibleJob=(j:Job)=>currentActor(j.actor)&&pathAllowed(j)
  if(!scoped&&t.state==='working'){
    if(view.snapshot)hard.push(...rotationWorkingLines(store,t,view.snapshot))
    const locked:string[]=[]
    const jobsById=new Map(jobs.map(j=>[j.id,j]))
    const describedOps=new Set(ops.map(op=>op.id)),laterSuccess=new Map<string,Job>()
    const allowedJob=(j:Job|undefined)=>j&&canRead&&visibleJob(j)&&available(store,t,agent,jobRef(j))
    const failure=(state:string,ref:()=>string,symptom:string,locked:boolean,repair?:Job)=>{
      add(locked?96:67,()=>state+' '+ref()+' '+JSON.stringify({symptom:shortened(symptom,150),rootCause:'unverified',
        revisit_when:locked?'the original registered outcome is reconciled':state.startsWith('REJECTED')?'the input or its authorization changes':'the original evidence and current inputs have been checked',
        avoid:locked?'replaying this registered operation':'repeating the action before checking the original receipt',
        repairRef:allowedJob(repair)?alias(jobRef(repair!)):null}))
    }
    for(let index=ops.length-1;index>=0;index--){
      const op=ops[index]!,job=jobsById.get(op.id),lock=isH3ReplayLocked(op,job)
      if(op.actor!=='main'||op.goal!==rt?.goal&&!lock)continue
      const ordinal=index+1
      const ref=()=>allowedJob(job)?alias(jobRef(job!)):'tool decision '+ordinal
      if(lock)locked.push(ref())
      const key=JSON.stringify([op.goal,op.source,op.capability,op.implementation,op.target,op.semantic,op.inputDigest])
      if(op.phase==='CONFIRMED'&&!op.resultFailed&&job?.status==='succeeded'&&op.semantic&&
        (op.effect==='read-only'||view.snapshot?.checks.acceptedJobRef===op.id))laterSuccess.set(key,job)
      if(op.phase==='UNKNOWN'||!['REJECTED','FAILED'].includes(op.phase)&&job?.status!=='canceled')continue
      const interrupted=job?.status==='canceled'||['WINDOW_RETIRED','INTERRUPTED_BEFORE_EXECUTION','TOOL_ABORTED','CANCELLED'].includes(op.reason??'')
      const repair=op.phase==='FAILED'&&!lock&&op.semantic?laterSuccess.get(key):undefined
      const state=interrupted&&!lock?'TRANSIENT':op.phase==='REJECTED'?'REJECTED [Host rule rejected]':allowedJob(repair)?'SUPERSEDED':'FAILED [Observed failure · cause unverified]'
      failure(state,ref,allowedJob(job)?job!.output||op.reason||op.phase:op.phase,lock,repair)
    }
    for(const [index,j] of jobs.entries()){
      if(describedOps.has(j.id)||j.actor!=='main'||j.goal!==rt?.goal||!['failed','canceled'].includes(j.status))continue
      const visible=allowedJob(j)
      failure(j.status==='canceled'?'TRANSIENT':'FAILED [Observed failure · cause unverified]',
        ()=>visible?alias(jobRef(j)):'job '+(index+1),visible?j.output||j.status:j.status,false)
    }
    if(locked.length)hard.push('[H3_REPLAY_LOCKED] '+locked.join(', ')+' — consult original receipts.')
  }
  const unknown:string[]=[],described=new Set<string>()
  for(const [i,o] of services.entries())if(o.status==='issued'||o.status==='unknown'){
    const ref=canRead&&!worker?alias({kind:'O',id:o.id}):'external operation '+(i+1)
    unknown.push(ref+' '+o.status);if(o.job)described.add(o.job)
  }
  const byId=new Map(ops.map(o=>[o.id,o]))
  for(const [i,j] of jobs.entries()){
    const op=byId.get(j.id)
    if(described.has(j.id)||!['running','unknown'].includes(j.status)||(op?op.effect==='read-only':readOnlyJob(j.name)))continue
    const ref=canRead&&visibleJob(j)?alias(jobRef(j)):'task effect '+(i+1)
    unknown.push(ref+' '+j.status);described.add(j.id)
  }
  for(const [i,o] of ops.entries()){
    if(described.has(o.id)||o.effect==='read-only'||!['EXECUTING','UNKNOWN'].includes(o.phase))continue
    unknown.push('tool effect '+(i+1)+(currentActor(o.actor)?' '+clean(o.name):'')+' '+o.phase)
  }
  for(const [i,charge] of (rt?.charges??[]).entries()){
    if(charge.state==='unknown'||charge.attempt?.stage==='unknown'||charge.attempt?.costStatus==='unknown'||charge.attempt?.usageStatus==='unknown')
      unknown.push('model request '+(i+1)+' unknown')
    else if(charge.state==='reserved'&&charge.attempt?.stage==='dispatched')unknown.push('model request '+(i+1)+' dispatched, unsettled')
  }
  const pending=new Set(pendingFileWrites(rt?.providerAuxiliary))
  for(const [i,a] of (rt?.providerAuxiliary??[]).entries())if(pending.has(a.id))unknown.push('provider file write '+(i+1)+' '+a.stage)
  if(unknown.length)hard.push('Unresolved effects — check originals before retry: '+unknown.join(', '))
  const next=scoped?'return actual evidence and any assigned drafts to the lead':
    loop?.next||loop?.budgetPause?.next||(unknown.length?'reconcile original effects':unmet[0]?.repair||'follow the owner request; check the result')
  hard.push('Next: '+clean(next))
  if(view.checkedRevision===false)hard.push('Previous check is stale against the current project.')
  if(view.previousWindow&&canRead&&!worker&&rt?.windows.some(w=>w.id===view.previousWindow&&w.transcript))
    add(70,()=>alias({kind:'H',id:view.previousWindow!,source:'window'})+' earlier window transcript')
  const refs=new Set(unmet.flatMap(v=>v.refs))
  const candidates=jobs.map((job,index)=>({job,index})).filter(({job})=>
    job.name!=='hippo_evidence'&&(job.goal===rt?.goal||refs.has(job.id))&&visibleJob(job))
  const ranked=candidates.map(({job,index})=>({job,index,score:refs.has(job.id)?90:job.status==='failed'?65:job.id===rt?.accepted?.job?60:job.status==='running'?50:35}))
    .sort((a,b)=>b.score-a.score||b.index-a.index)
  if(canRead)for(const {job:j,score} of ranked.slice(0,5))add(score,()=>alias(jobRef(j))+' '+j.status+' '+clean(j.name)+(j.path?' '+shortened(j.path,100):''))
  if(!child&&!worker){
    if(canRead&&c&&c.firstInput>0&&loop?.history.some(h=>h.goal<c.goal&&h.to==='COMPLETED')){
      const prior=t.messages.slice(0,c.firstInput).findLastIndex(m=>m.from==='assistant'&&!m.senderId&&!m.mailId&&m.delivery!=='rejected')
      const m=t.messages[prior]
      if(m){
        const ref:HandleRef={kind:'T',id:t.id,source:'message',revision:prior,digest:digest(JSON.stringify([m.from,m.time,m.text]))}
        if(available(store,t,agent,ref))add(44,()=>alias(ref)+' earlier settled reply')
      }
    }
    const currentJobs=new Set(candidates.map(j=>j.job.id))
    for(const o of services.filter(o=>o.status==='confirmed'&&o.job&&currentJobs.has(o.job)).slice(-2))
      if(canRead)add(56,()=>alias({kind:'O',id:o.id})+' confirmed external operation')
    const related=[...new Set([...t.dependsOn,...(t.compose?.parentId?[t.compose.parentId]:[])])]
    for(const id of related){
      const source=store.task(id)
      if(source.agentId!==t.agentId||source.compose?.project!==t.compose?.project||source.compose?.peerId!==t.compose?.peerId||
        id===t.compose?.parentId&&source.compose?.threadId!==t.compose.threadId)continue
      add(48,()=>(canRead?alias({kind:'T',id,source:'task'})+' ':'')+'related task '+source.state+' '+shortened(source.title,100))
    }
    const workers=(rt?.workers??[]).filter(w=>w.goal===rt?.goal)
    excluded+=Math.max(0,workers.length-5)
    for(const w of workers.slice(-5).reverse())
      add(w.status==='returned'&&!w.merged?80:40,()=>(canRead?alias({kind:'W',id:w.id})+' ':'')+shortened(w.role,80)+' '+w.status+(w.merged?' integrated':'')+(w.files?.length?' '+w.files.join(', '):''))
    if(canRead&&rt&&!rt.learningContext?.unavailable)for(const s of rt.selected.filter(s=>s.goal===rt.goal&&!s.changed)){
      const pin=rt.activations?.findLast(p=>p.id===s.id&&p.source===s.source&&p.version===s.version&&p.agentId===t.agentId&&p.taskId===t.id)
      const ref:HandleRef={kind:'S',id:s.id,revision:s.version,source:s.source,...(pin?.documentHash?{digest:pin.documentHash}:{})}
      const title=view.methodTitle?.(s.id)
      if((!view.methodTitle||title)&&available(store,t,agent,ref))add(72,()=>alias(ref)+' selected method v'+s.version+
        (pin?.eligibility?' '+pin.eligibility:'')+(title?' '+shortened(title,120):''))
    }
  }
  for(const s of view.extra??[])if(s)add(85,()=>s)
  if(canRead)excluded+=Math.max(0,ranked.length-5)
  const header=contract.join('\n'),mandatory=hard.join('\n')
  let text=mandatory
  const max=view.budget??WORKING_BYTES
  const overhead=size(header)+1
  for(const item of optional.sort((a,b)=>b.score-a.score)){
    if(overhead+size(text)>=max){excluded++;continue}
    const line=item.line()
    if(overhead+size(text)+size(line)+1>max){excluded++;continue}
    text+='\n'+line
  }
  if(excluded)text+='\n'+excluded+' lower-priority index entries omitted.'
  if(overhead+size(mandatory)>max)text+='\nSize target exceeded to retain mandatory constraints/effects.'
  return {header,state:text}
}

export function workingContext(store:Store,t:Task,view:WorkingView={}):string {
  const {header,state}=workingContextParts(store,t,view)
  return header+'\n'+state
}

/** Uses precisely the same UTF-8 text for the rotation forecast and the signed Runtime view. */
export function windowWorkingText(store:Store,t:Task,pack:ReturnType<typeof capsule>,snapshot?:WindowSnapshot){
  const previous=pack.priorTranscript?.replace(/^transcript:/u,'')
  return workingContext(store,t,{previousWindow:previous,checkedRevision:pack.lastVerified?.matchesCurrent,...(snapshot?{snapshot}:{})})
}

/** An external registered profile has no native evidence tool. Preserve the actual owner inputs and declared delivery locations. */
export function registeredWorkingContext(store:Store,t:Task){
  const instructions=t.messages.filter(genuine).map(m=>'Owner: '+clean(m.text))
  for(const id of t.dependsOn){
    const dep=store.task(id),location=dep.result?.exportDirectory
    const result=typeof dep.result?.answer==='string'?' — '+shortened(dep.result.answer,240):''
    instructions.push('Declared dependency '+clean(dep.title)+' ['+dep.state+']'+result+
      (typeof location==='string'?' (export '+clean(location)+')':''))
  }
  return instructions.join('\n')
}
