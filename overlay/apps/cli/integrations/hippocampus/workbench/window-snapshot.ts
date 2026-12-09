/** Pure projections of SQLite journal facts and separately collected, authorized file evidence. */
import {createHash} from 'node:crypto'
import type {Job,Runtime} from './continuity.ts'
import type {MutationHistoryWitness,ToolOperation} from './tool-contract.ts'
import type {Task} from './state.ts'
import type {CheckObservation} from './check-observations.ts'

export type MutationLocation='cwd'|'shared-stage'
export interface MutationPath {readonly location:MutationLocation;readonly path:string;readonly canonicalKey:string}
export interface LivePathDigest {readonly location:MutationLocation;readonly path:string;readonly sha:string}
export interface AdoptedBaseline {
  readonly windowId:string;readonly contractRevision:string;readonly canonicalKey:string;readonly adoptedSha:string;readonly pathMutationSeq:string
}
export interface MutationItem extends MutationPath {
  readonly firstBeforeSha:string;readonly latestAfterSha:string;readonly liveSha:string
  readonly digestStatus:'complete'|'partial'|'unavailable'
  readonly liveStatus:'MATCHED'|'DRIFTED'|'MISSING'|'UNAVAILABLE'
  readonly originGoals:readonly number[];readonly originWindows:readonly string[];readonly generations:readonly number[]
  readonly settledDuringDrain:boolean;readonly operationIds:readonly string[];readonly latestSeq:number
  readonly latestEnd:string;readonly pathMutationSeq:string
  readonly executionCoverage:'none'|'unknown'|'partial-lines'|'full-lines'
  readonly acceptanceVerification:'unverified'|'behavior-verified'
  readonly verificationState:'unverified'|'check-passed-coverage-unknown'|'coverage-evidence-incomplete'|'partial-lines'|'full-lines-executed-awaiting-acceptance'|'behavior-verified'
  readonly checkRef?:string
}
export interface WindowMutations {
  readonly unverifiedMutations:readonly MutationItem[];readonly matchedUnverified:readonly MutationItem[]
  readonly driftItems:readonly MutationItem[];readonly verifiedMutations:readonly MutationItem[]
  readonly manifestRef?:string
}
export interface WindowBlockers {
  readonly inFlightMutation:boolean;readonly unresolvedExternalEffect:boolean;readonly workspaceMutationUnknown:boolean
  readonly hasUnverifiedMutation:boolean;readonly hasStrictlyBlockingMutation:boolean;readonly handoffRequiresVerification:boolean
  readonly verifiedAwaitingDelivery:boolean;readonly unrecoverableInput:boolean;readonly driftItems:readonly MutationItem[];readonly handoffDrift:boolean
}
export type WindowTrigger='initial'|'resume'|'user'|'manual'|'economic'|'degradation'|'hard-overflow'|'abandoned-opening'
export interface ProgressSnapshot {
  readonly contractRevision:string;readonly takeoverReturnId:string|null
  /** Store input goals still advance for a standalone acknowledgement. Its unchanged contract shares the earlier physical limit. */
  readonly continuation?:{readonly goal:number;readonly originalGoal:number;readonly substantiveRevision:string}| 'unknown'
  readonly verifiedConditions:readonly string[];readonly verifiedMutations:readonly string[]
  readonly externalMilestones:readonly string[];readonly durableActivity:readonly string[]
}
export interface RecoverabilityFingerprint {
  readonly candidateWindowId:string;readonly candidateGeneration:number;readonly provider:string;readonly model:string;readonly protocol:string
  readonly toolsSchemaDigest:string;readonly permissionCapabilities:readonly string[]|'unknown';readonly mediaSupport:readonly string[]|'unknown'
  readonly evidenceToolAvailable:boolean|'unknown'
  readonly verifiedAttachments:readonly {readonly id:string;readonly sha256:string;readonly authorized:boolean;readonly copySha256?:string}[]
  readonly missingAttachments:readonly string[]
}
/** A trusted verifier must bind current, uncompensated service finality to this exact task revision and contract.
 * An ordinary loopback service receipt lacks this evidence and earns no external milestone credit. */
export interface ExternalMilestoneEvidence {
  readonly kind:'hippo_operation';readonly operationId:string;readonly goal:number;readonly contractRevision:string
  readonly factsRevision:number;readonly serviceReceipt:string;readonly state:'confirmed'|'revoked'|'compensated'|'failed'
}
export interface WindowSnapshotFacts {
  readonly task:Task;readonly windowId:string;readonly generation:number;readonly capturedAt:string
  readonly trustRestrictions:unknown;readonly toolsSchemaDigest:string;readonly platform:NodeJS.Platform
  readonly currentVerification:boolean;readonly checks?:readonly CheckObservation[]
  readonly historyComplete?:boolean;readonly unrecoverableInput?:boolean;readonly unresolvedExternalEffect?:boolean
  readonly inFlightMutation?:boolean;readonly workspaceMutationUnknown?:boolean;readonly stageConflicts?:readonly string[]
  readonly manifestRef?:string;readonly capacity?:number|null;readonly recoverability?:RecoverabilityFingerprint
  readonly externalFinality?:readonly ExternalMilestoneEvidence[]
}
export interface WindowSnapshot {
  readonly factsRevision:number;readonly contractRevision:string;readonly trustRestrictionsDigest:string;readonly toolsSchemaDigest:string
  readonly windowId:string;readonly generation:number;readonly capturedAt:string;readonly goal:number
  readonly mutations:WindowMutations;readonly blockers:WindowBlockers
  readonly noKnownDrift:boolean;readonly completeSnapshotConfirmsNoDrift:boolean
  readonly progressSnapshot:ProgressSnapshot;readonly circuitBreaker:ReturnType<typeof circuitFor>
  readonly checks:{readonly acceptedJobRef?:string}
}

const sha=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{64}$/u.test(value)
export const digest=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex')
/** Canonical JSON used by existing receipt, contract and tool-schema digests; array order is significant. */
export function canonical(value:unknown):string{
  return JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)
    ?Object.fromEntries(Object.keys(item).sort().map(k=>[k,item[k]])):item)??'null'
}
const testRunner=/^(?:node\s+--test|(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(?:test(?:[:\w-]+)?|check|typecheck)|(?:uv\s+run\s+)?(?:(?:python3?|py)\s+-m\s+(?:unittest|pytest)|pytest)|cargo\s+(?:test|check)|go\s+test|dotnet\s+test|(?:make|just)\s+(?:test|check)|ctest|mvn\s+(?:test|verify)|(?:\.\/)?gradlew(?:\.bat)?\s+test)(?:\s+[\w./:=@-]+)*$/u
export const isCheck=(command='')=>testRunner.test(command.trim())
/** Independent initial values for a new task's two append-only journals. */
export function emptyMutationHistory():MutationHistoryWitness{
  return freeze({operations:{count:0,digest:digest('[]')},jobs:{count:0,digest:digest('[]')}})
}
export function advanceMutationHistory(prior:{count:number;digest:string},id:string){
  return freeze({count:prior.count+1,digest:digest(JSON.stringify([prior.digest,id]))})
}
/** Integrity of a settled mutation's immutable path, ordering, workspace and originating-call evidence. */
export function mutationEvidenceDigest(op:ToolOperation):string {
  return digest(canonical([op.task,op.id,op.actor,op.capability,op.effect,op.ended,op.mutationBodyStarted,op.originGoal,op.originWindow,op.originGeneration,op.mutationSeq,op.settledDuringDrain,
    op.mutationPaths,op.potentialWorkspaceMutation,op.workspaceBeforeDigest,op.workspaceAfterDigest,op.workspaceScanComplete,op.workspaceMutationUnknown,
    op.shellExternalEffectUnknown]))
}
/** Both ordered ID chains have to match their persistent append witnesses, including after restart. */
export function mutationHistoryComplete(rt:Runtime):boolean {
  if(!rt.mutationHistory)return false
  if(rt.toolOperations?.some(op=>(op.mutationEvidenceSha256!==undefined||op.mutationBodyStarted&&['CONFIRMED','FAILED','UNKNOWN','REJECTED'].includes(op.phase))&&
    op.mutationEvidenceSha256!==mutationEvidenceDigest(op)))return false
  return (['jobs','operations'] as const).every(kind=>{
    const rows=kind==='jobs'?rt.jobs:rt.toolOperations??[],expected=rt.mutationHistory![kind]
    if(!expected||expected.count!==rows.length)return false
    return rows.reduce((prior,row)=>advanceMutationHistory(prior,row.id),{count:0,digest:digest('[]')}).digest===expected.digest
  })
}
const version=(value:string|undefined)=>sha(value)||value==='missing'?value:'unavailable'
const canonicalDigest=(value:unknown)=>digest(canonical(value))
const unique=<T>(values:Iterable<T>)=>[...new Set(values)]

/** Freeze only new projection records. No caller-owned journal, snapshot or capability object is frozen. */
function freeze<T>(record:T):T {
  if(record&&typeof record==='object'&&!Object.isFrozen(record)){
    for(const value of Object.values(record))freeze(value)
    Object.freeze(record)
  }
  return record
}
/** Stable across unrelated commits, recomputable from the persistent goal, contract, policy and trust rules. */
export function contractRevision(rt:Runtime,restrictions:unknown){
  return canonicalDigest([rt.goal,rt.loop?.contract??null,rt.permissionPreset??null,rt.plan??false,restrictions])
}
/** Same ordered projection as the actual provider request, with private implementation fields excluded. */
export function admittedToolsDigest(tools:readonly {name:string;description?:string|undefined;parameters?:unknown;deferLoading?:boolean|undefined}[]|undefined){
  return canonicalDigest(tools?.map(({name,description,parameters,deferLoading})=>({name,description,parameters,deferLoading})))
}
export const mutationKey=(location:MutationLocation,canonicalKey:string)=>canonical([location,canonicalKey])
function fileKey(path:string,platform:NodeJS.Platform) {
  const name=path.replaceAll('\\','/').normalize('NFC')
  return platform==='win32'?name.toLowerCase():name
}

const fileCapabilities=new Set(['file.edit','file.write','file.patch','hippo_stage_file','hippo_integrate'])
const fileNames=new Set(['edit','write','apply_patch','hippo_stage_file','hippo_integrate'])
const shellNames=new Set(['bash','pwsh','shell','exec','subprocess'])
const shell=(op:ToolOperation|undefined,job?:Job)=>op?.potentialWorkspaceMutation===true||op?.capability==='shell'||shellNames.has(op?.name??job?.name??'')||Boolean(job?.command)
/** A shell's command name or exit code never establishes a read-only capability. */
export function isMutationOperation(op:ToolOperation|undefined,job?:Job):boolean {
  if(op?.phase==='REJECTED'&&!op.mutationPaths?.length)return false
  if(shell(op,job))return true
  if(op)return Boolean(op.mutationPaths?.length)||fileCapabilities.has(op.capability)&&op.effect!=='read-only'
  return Boolean(job&&fileNames.has(job.name))
}
/** True whenever this operation could stale an earlier acceptance of the project. */
export function invalidatesVerification(op:ToolOperation|undefined,job?:Job):boolean {
  if(!isMutationOperation(op,job))return false
  if(op?.workspaceMutationUnknown||op?.phase==='UNKNOWN'||op?.phase==='EXECUTING'||job?.status==='running'||job?.status==='unknown')return true
  if(op?.mutationPaths!==undefined){
    return op.mutationPaths.some(p=>p.drifted||p.identityChanged||version(p.afterSha)==='unavailable'||version(p.beforeSha)!==version(p.afterSha))
      ||shell(op,job)&&op.workspaceScanComplete!==true
  }
  return shell(op,job)||job?.status!=='canceled'
}

interface WriteFact extends MutationPath {
  before:string;after:string;id:string;originGoal:number;window:string;generation:number|null
  seq:number;end:string;settledDuringDrain:boolean;unsettled:boolean;drifted:boolean;identityChanged:boolean
}
function targets(op:ToolOperation|undefined,j:Job|undefined):string[] {
  if(op?.capability==='file.patch'){
    try{
      const paths:unknown=JSON.parse(op.target)
      if(Array.isArray(paths)&&paths.every((p):p is string=>typeof p==='string'&&p.length>0))return unique(paths)
    }catch{/* A legacy receipt may not identify all targets. */}
    return []
  }
  if(op?.capability==='hippo_stage_file'&&op.target==='hippo_stage_file'&&j?.output&&digest(j.output)===j.resultDigest){
    try{const result:unknown=JSON.parse(j.output)
      if(result&&typeof result==='object'&&'path' in result&&typeof result.path==='string')return [result.path]
    }catch{/* Bounded legacy output cannot establish a path. */}
  }
  if(j?.path)return [j.path]
  return op&&['file.edit','file.write','hippo_stage_file'].includes(op.capability)&&op.target&&op.target!==op.capability?[op.target]:[]
}
function journal(task:Task,platform:NodeJS.Platform){
  const rt=task.runtime!,byOp=new Map(rt.toolOperations?.map(o=>[o.id,o])),byJob=new Map(rt.jobs.map(j=>[j.id,j]))
  const ids=unique([...byJob.keys(),...byOp.keys()])
  const writes:WriteFact[]=[],unresolved=new Set<string>()
  let inFlight=false,unknownWorkspace=false
  const workers=rt.workers.filter(w=>w.files?.length)
  for(const [i,id] of ids.entries()){
    const job=byJob.get(id),op=byOp.get(id)
    const goal=op?.originGoal??op?.goal??job?.goal,window=op?.originWindow??op?.calls?.[0]?.window??job?.window??''
    if(goal===undefined||goal>rt.goal)continue
    const unknown=op?.phase==='UNKNOWN'||job?.status==='unknown'
    if(unknown&&(op?op.effect!=='read-only':!['read','grep','glob','hippo_evidence','hippo_outline','hippo_project_map'].includes(job!.name)))unresolved.add(id)
    if(op?.shellExternalEffectUnknown)unresolved.add(id)
    if(!isMutationOperation(op,job))continue
    const actor=op?.actor??job?.actor
    if(op?.capability!=='hippo_stage_file'&&workers.some(w=>w.id===actor||w.window===window&&actor?.startsWith('native:')))continue
    const pending=Boolean(op&&['PREPARED','ADMITTED','EXECUTING'].includes(op.phase)||job?.status==='running')
    if(pending)inFlight=true
    const isShell=shell(op,job)
    if(op?.workspaceMutationUnknown||isShell&&!pending&&op?.workspaceScanComplete!==true)unknownWorkspace=true
    // The operation being admitted is in flight. Its declared target is not a settled, missing postimage.
    if(pending&&!op?.mutationPaths?.length)continue
    const inferred=targets(op,job)
    const location=op?.capability==='hippo_stage_file'||job?.name==='hippo_stage_file'?'shared-stage' as const:'cwd' as const
    // Shared drafts have independent bytes. A stamp of the worktree cannot prove a staged digest.
    const paths=op?.mutationPaths??inferred.map(path=>({path,location,beforeSha:location==='cwd'?job?.before?.files[path]:undefined,
      afterSha:location==='cwd'?job?.after?.files[path]:undefined,drifted:false,identityChanged:false}))
    if(!paths.length&&!isShell&&(!op||op.mutationPaths===undefined)&&!pending)unknownWorkspace=true
    for(const p of paths){
      if(!p.path){unknownWorkspace=true;continue}
      const before=version(p.beforeSha),after=version(p.afterSha)
      const entry:WriteFact={id,path:p.path,location:p.location,canonicalKey:fileKey(p.path,platform),
        before,after,originGoal:goal,window,generation:op?.originGeneration??op?.calls?.[0]?.generation??job?.generation??null,
        seq:op?.mutationSeq??i+1,end:op?.ended??job?.end??'',settledDuringDrain:op?.settledDuringDrain===true,
        unsettled:unknown||pending,drifted:p.drifted===true,identityChanged:p.identityChanged===true}
      writes.push(entry)
    }
  }
  return {writes:writes.sort((a,b)=>a.seq-b.seq),unresolved,inFlight,unknownWorkspace}
}

/** Enumerate all path identities needed by the I/O collector, including the other namespace for possible rollbacks. */
export function mutationPaths(task:Task,platform:NodeJS.Platform):readonly MutationPath[]{
  const result=new Map<string,MutationPath>(),first=new Map<string,string>(),last=new Map<string,WriteFact>()
  for(const write of journal(task,platform).writes){
    const {location,path,canonicalKey}=write,key=mutationKey(location,canonicalKey)
    if(!first.has(key))first.set(key,write.before)
    last.set(key,write)
    result.set(key,{location,path,canonicalKey})
  }
  for(const [key,w] of last)if(w.location==='cwd'&&first.get(key)===w.after&&w.after!=='unavailable'){
    result.set(mutationKey('shared-stage',w.canonicalKey),{location:'shared-stage',path:w.path,canonicalKey:w.canonicalKey})
  }
  return freeze([...result.values()])
}

function passedJobs(f:WindowSnapshotFacts){
  const rt=f.task.runtime!,jobs=new Map(rt.jobs.map(j=>[j.id,j])),sequences=new Map(rt.toolOperations?.map(o=>[o.id,o.mutationSeq]))
  return (f.checks??[]).flatMap(observation=>{
    const j=jobs.get(observation.evidence)
    if(observation.state!=='passed'||!j||j.goal!==rt.goal||j.actor!=='main'||j.status!=='succeeded'||!j.end||!j.after||
      !isCheck(j.command)||j.processExitCode!==undefined&&j.processExitCode!==0)return []
    return [{job:j,observation,sequence:sequences.get(j.id)}]
  })
}

function satisfiesRequiredTest(f:WindowSnapshotFacts,j:Job):boolean{
  const rt=f.task.runtime!,c=rt.loop?.contract
  if(!f.currentVerification||rt.accepted?.job!==j.id||!j.after||rt.accepted.stamp.digest!==j.after.digest||
    !j.after.coverage||j.after.coverage.startsWith('bounded')||!c||c.goal!==rt.goal||!c.test||c.test!=='*'&&j.command!==c.test||rt.loop?.denied)return false
  const latest=new Map<string,Job>()
  for(const job of rt.jobs)if(job.goal===rt.goal&&job.actor==='main'&&isCheck(job.command)&&(c.test==='*'||c.test===job.command))
    latest.set(job.command!.trim().replace(/\s+/gu,' '),job)
  const passed=new Set((f.checks??[]).filter(check=>check.state==='passed').map(check=>check.evidence))
  return [...latest.values()].every(job=>job.status==='succeeded'&&passed.has(job.id))
}
/** Host acceptance must bind the same current check and every additional formal requirement of this goal. */
function accepted(f:WindowSnapshotFacts,j:Job):boolean {
  if(!satisfiesRequiredTest(f,j))return false
  const rt=f.task.runtime!,c=rt.loop!.contract
  const v=rt.loop?.verification
  if(v&&(v.status!=='PASS'||v.conditions.some(x=>x.status!=='PASS')||v.conditions.some(x=>x.key==='tests'&&!x.refs.includes(j.id))))return false
  const pass=(key:string)=>v?.conditions.some(x=>x.key===key&&x.status==='PASS')===true
  if(c.review&&!pass('user')||c.exact&&!pass('value'))return false
  return c.artifacts.every(a=>j.after!.files[a.path]===a.sha256)&&Object.entries(c.preserved).every(([p,hash])=>j.after!.files[p]===hash)
}

type VerificationFields=Pick<MutationItem,'executionCoverage'|'acceptanceVerification'|'verificationState'|'checkRef'>
function coverage(f:WindowSnapshotFacts,m:WriteFact,checks:ReturnType<typeof passedJobs>,acceptedId:string|undefined):VerificationFields{
  let best:VerificationFields={executionCoverage:'none',acceptanceVerification:'unverified',verificationState:'unverified'},rank=0
  if(m.location!=='cwd'||!sha(m.after))return best
  for(const {job,observation,sequence} of checks){
    if(!m.end||Date.parse(job.end!)<Date.parse(m.end)||!Number.isFinite(Date.parse(m.end))||!Number.isFinite(Date.parse(job.end!)))continue
    if(sequence!==undefined&&sequence<m.seq)continue
    const next=(score:number,executionCoverage:MutationItem['executionCoverage'],verificationState:MutationItem['verificationState'])=>{
      if(score<=rank)return
      rank=score
      best={executionCoverage,verificationState,acceptanceVerification:verificationState==='behavior-verified'?'behavior-verified':'unverified',checkRef:job.id}
    }
    next(1,'unknown','check-passed-coverage-unknown')
    const postimage=job.after!
    if(!postimage.coverage||postimage.coverage.startsWith('bounded'))continue
    const named=Object.entries(postimage.files).filter(([path])=>fileKey(path,f.platform)===m.canonicalKey)
    if(!named.length||named.some(([,hash])=>hash!==m.after))continue
    const report=observation.patchCoverage
    if(report?.kind!=='node-test-lcov'||report.assurance!=='isolated'||!sha(report.receiptDigest))continue
    const file=report.files.find(p=>fileKey(p.path,f.platform)===m.canonicalKey&&p.source===m.after)
    if(!file)continue
    const changed=file.changedLineNumbers,hits=file.coveredChangedLineNumbers
    if(!Array.isArray(changed)||!Array.isArray(hits)||!changed.length||[...changed,...hits].some(n=>!Number.isSafeInteger(n)||n<1)
      ||changed.length!==file.changedLines||hits.length!==file.coveredLines||new Set(changed).size!==changed.length||new Set(hits).size!==hits.length
      ||file.linesDigest!==digest(JSON.stringify(changed))){
      next(2,'unknown','coverage-evidence-incomplete');continue
    }
    const executed=new Set(hits)
    if(!changed.every(n=>executed.has(n))){next(3,'partial-lines','partial-lines');continue}
    if(job.id===acceptedId)next(5,'full-lines','behavior-verified')
    else next(4,'full-lines','full-lines-executed-awaiting-acceptance')
  }
  return best
}

function digestMap(live:readonly LivePathDigest[],platform:NodeJS.Platform){
  const result=new Map<string,string>()
  for(const p of live){
    const key=mutationKey(p.location,fileKey(p.path,platform)),value=version(p.sha)
    result.set(key,result.has(key)&&result.get(key)!==value?'unavailable':value)
  }
  return result
}
function reduce(f:WindowSnapshotFacts,live:readonly LivePathDigest[],history:ReturnType<typeof journal>,checks:ReturnType<typeof passedJobs>){
  const current=digestMap(live,f.platform),groups=new Map<string,WriteFact[]>()
  for(const write of history.writes){
    const key=mutationKey(write.location,write.canonicalKey),group=groups.get(key)
    if(group)group.push(write)
    else groups.set(key,[write])
  }
  const unverifiedMutations:MutationItem[]=[],verifiedMutations:MutationItem[]=[]
  const historyKnown=f.historyComplete!==false&&mutationHistoryComplete(f.task.runtime!)
  const complete=historyKnown&&!history.unknownWorkspace&&!f.workspaceMutationUnknown
  const acceptedId=checks.find(({job})=>accepted(f,job))?.job.id
  for(const [key,writes] of groups){
    const first=writes[0]!,last=writes.at(-1)!,liveSha=current.get(key)??'unavailable'
    const known=writes.flatMap(w=>[w.before,w.after]).filter(h=>h!=='unavailable').length
    const digestStatus=known===2*writes.length?'complete':known?'partial':'unavailable'
    const continuous=writes.every((w,i)=>!i||writes[i-1]!.after===w.before)
    const unresolved=writes.some(w=>w.unsettled)
    const unsafe=last.drifted||!continuous
    const noPending=complete&&!history.inFlight&&!f.inFlightMutation&&!history.unresolved.size&&!f.unresolvedExternalEffect&&!unresolved
    const counterpart=mutationKey(last.location==='cwd'?'shared-stage':'cwd',last.canonicalKey)
    const other=groups.get(counterpart)?.at(-1)
    const conflictingStage=Boolean(other&&(other.unsettled||other.drifted||other.after!==other.before))
      ||(f.stageConflicts??[]).some(p=>fileKey(p,f.platform)===last.canonicalKey)
    const stageChecked=last.location==='shared-stage'||f.stageConflicts!==undefined||current.get(counterpart)==='missing'
    // A file created and then removed by this task can return to a proven absent baseline.
    const temporary=first.before==='missing'&&last.after==='missing'&&writes.length>1&&
      writes.every((w,i)=>(i===0||sha(w.before))&&(i===writes.length-1||sha(w.after)))
    const restored=digestStatus==='complete'&&liveSha===last.after&&last.after===first.before&&stageChecked&&!conflictingStage&&
      !unsafe&&!writes.some(w=>w.identityChanged||w.drifted)&&(temporary||writes.every(w=>w.before!=='missing'&&w.after!=='missing'))
    if(noPending&&restored)continue
    const liveStatus:MutationItem['liveStatus']=liveSha==='unavailable'||last.after==='unavailable'?'UNAVAILABLE'
      :liveSha==='missing'&&!(complete&&temporary&&restored&&!unresolved)?'MISSING':unsafe||liveSha!==last.after?'DRIFTED':'MATCHED'
    const eligible=noPending&&digestStatus==='complete'&&liveStatus==='MATCHED'&&!conflictingStage
    const verification=coverage(f,last,checks,eligible?acceptedId:undefined)
    const operationIds=unique(writes.map(w=>w.id))
    const item:MutationItem={location:last.location,path:last.path,canonicalKey:last.canonicalKey,firstBeforeSha:first.before,
      latestAfterSha:last.after,liveSha,liveStatus,digestStatus,latestSeq:last.seq,latestEnd:last.end,
      originGoals:unique(writes.map(w=>w.originGoal)),originWindows:unique(writes.map(w=>w.window)),
      generations:unique(writes.flatMap(w=>w.generation===null?[]:[w.generation])),operationIds,
      pathMutationSeq:complete?canonicalDigest([operationIds.length,operationIds,last.seq]):'unknown',
      settledDuringDrain:writes.some(w=>w.settledDuringDrain),...verification}
    if(verification.acceptanceVerification==='behavior-verified')verifiedMutations.push(item)
    else unverifiedMutations.push(item)
  }
  unverifiedMutations.sort((a,b)=>a.latestSeq-b.latestSeq)
  return {unverifiedMutations,verifiedMutations,matchedUnverified:unverifiedMutations.filter(m=>m.liveStatus==='MATCHED'),
    driftItems:unverifiedMutations.filter(m=>m.liveStatus!=='MATCHED'),...(f.manifestRef?{manifestRef:f.manifestRef}:{})}
}
/** Reduce every goal up to the current one. The display limit never enters path-level authorization. */
export function reduceUnverifiedMutations(f:WindowSnapshotFacts,live:readonly LivePathDigest[]):WindowMutations{
  return freeze(reduce(f,live,journal(f.task,f.platform),passedJobs(f)))
}
function blockerFacts(f:WindowSnapshotFacts,m:WindowMutations,history:ReturnType<typeof journal>,passed:ReturnType<typeof passedJobs>):WindowBlockers{
  const rt=f.task.runtime!
  const external=rt.operations.some(o=>o.status==='issued'||o.status==='unknown')
    ||rt.providerAuxiliary?.some(a=>a.kind==='files'&&a.method!=='GET'&&a.stage!=='response')===true
  const incomplete=Boolean(rt.mutationHistory&&(f.historyComplete===false||!mutationHistoryComplete(rt)))
  return {inFlightMutation:Boolean(f.inFlightMutation||history.inFlight||rt.workers.some(w=>w.mergePending?.length)),
    unresolvedExternalEffect:Boolean(f.unresolvedExternalEffect||external||history.unresolved.size),
    workspaceMutationUnknown:Boolean(f.workspaceMutationUnknown||history.unknownWorkspace||incomplete),
    hasUnverifiedMutation:m.unverifiedMutations.length>0,hasStrictlyBlockingMutation:m.unverifiedMutations.length>0,
    handoffRequiresVerification:m.unverifiedMutations.length>0,handoffDrift:m.driftItems.length>0,driftItems:m.driftItems,
    verifiedAwaitingDelivery:rt.delivery!=='delivered'&&passed.some(({job})=>accepted(f,job)),
    unrecoverableInput:f.unrecoverableInput===true}
}
/** Determine independent blockers from durable facts and a complete path reduction. */
export function deriveBlockers(f:WindowSnapshotFacts,m:WindowMutations):WindowBlockers{
  return freeze({...blockerFacts(f,m,journal(f.task,f.platform),passedJobs(f)),driftItems:structuredClone(m.driftItems)})
}
function allowedPaths(f:WindowSnapshotFacts){
  const c=f.task.runtime!.loop?.contract
  const key=(p:string)=>fileKey(p,f.platform)
  const targets=new Set([...(c?.editPaths??[]),...(c?.artifacts??[]).map(a=>a.path),...(c?.restrictions?.allowedEdits??[])].map(key))
  const protectedPaths=new Set([...Object.keys(c?.preserved??{}),...(c?.restrictions?.protectedPaths??[])].map(key))
  const allowed=new Set((c?.restrictions?.allowedEdits??[]).map(key))
  return (p:string)=>targets.has(key(p))&&!protectedPaths.has(key(p))&&(!c?.restrictions?.readOnly||allowed.has(key(p)))
}
const acknowledgement=/^(?:继续|继续执行|好|好的|再试一次|重试|continue|ok|okay|try again|retry)[。.!！]?$/iu
function continuation(f:WindowSnapshotFacts):ProgressSnapshot['continuation']{
  const rt=f.task.runtime!,c=rt.loop?.contract
  const owner=(m:Task['messages'][number])=>m.from==='user'&&!m.mailId&&!m.senderId&&m.delivery!=='rejected'
  const neutral=(m:Task['messages'][number])=>acknowledgement.test(m.text.trim())&&!m.objective&&!m.chatOperation&&
    !m.attachments?.length&&!m.attachmentText?.length&&!Object.keys(m.amendmentOutputs??{}).length
  const messages=f.task.messages.filter(owner),last=messages.at(-1)
  if(rt.goal<2||!last||!neutral(last))return
  if(!c||messages.length!==rt.goal||!last.requestId)return 'unknown'
  let count=0
  for(let i=messages.length-1;i>0&&neutral(messages[i]!);i--){
    if(!messages[i]!.requestId)return 'unknown'
    count++
  }
  const terms=f.task.messages.slice(c.firstInput).filter(owner),original=terms.slice(0,terms.length-count)
  if(!original.length||!count)return 'unknown'
  const text=original.map(m=>m.text).join('\n')
  // During drain, the saved contract may still refer to the prefix before the latest follow-up.
  if(!Array.from({length:count+1},(_,i)=>terms.slice(0,original.length+i).map(m=>m.text).join('\n')).includes(c.objective))return 'unknown'
  const originalGoal=rt.goal-count,substantiveRevision=canonicalDigest([originalGoal,{...c,goal:originalGoal,objective:text},
    rt.permissionPreset??null,rt.plan??false,f.trustRestrictions])
  return {goal:rt.goal,originalGoal,substantiveRevision}
}
function progressFor(f:WindowSnapshotFacts,m:WindowMutations,checks:ReturnType<typeof passedJobs>):ProgressSnapshot{
  const rt=f.task.runtime!,within=allowedPaths(f)
  const revision=contractRevision(rt,f.trustRestrictions)
  const continued=continuation(f)
  const verifiedConditions:string[]=[],externalMilestones:string[]=[]
  for(const {job:j} of checks){
    if(satisfiesRequiredTest(f,j))verifiedConditions.push('tests:'+rt.loop!.contract.test)
  }
  const completed=new Set(rt.loop?.verification?.conditions.filter(x=>x.status==='PASS'&&x.key!=='effects').flatMap(x=>x.refs))
  const ops=new Map(rt.toolOperations?.map(o=>[o.id,o]))
  // A confirmed external operation only counts when the Host's current contract evidence actually names its receipt.
  for(const o of rt.operations){
    const op=o.job&&ops.get(o.job)
    const evidence=(f.externalFinality??[]).filter(e=>e.operationId===o.id&&e.factsRevision===f.task.revision)
    if(o.status==='confirmed'&&o.serviceReceipt&&sha(o.serviceReceipt)&&o.providerId&&op&&op.capability==='hippo_operation'&&
      op.goal===rt.goal&&op.phase==='CONFIRMED'&&op.effect!=='read-only'&&(completed.has(o.id)||completed.has(op.id))&&
      evidence.length&&evidence.every(e=>e.kind===op.capability&&e.goal===rt.goal&&e.contractRevision===revision&&e.serviceReceipt===o.serviceReceipt&&e.state==='confirmed')&&
      !rt.operations.some(other=>other.id===o.id&&other.status!=='confirmed'))externalMilestones.push('operation:'+o.id)
  }
  for(const worker of rt.workers){
    if(worker.goal===rt.goal&&worker.merged&&!worker.mergePending?.length&&worker.mergedFiles?.some(within))
      externalMilestones.push('worker:'+worker.id)
  }
  const proof=(item:MutationItem)=>canonicalDigest([item.location,item.canonicalKey,item.latestAfterSha])
  const verified=m.verifiedMutations.filter(item=>item.firstBeforeSha!==item.latestAfterSha)
  return {contractRevision:revision,...(continued?{continuation:continued}:{}),takeoverReturnId:rt.takeover?.phase==='returned'?rt.takeover.returnId??null:null,
    verifiedConditions:unique([...verifiedConditions,...verified.map(item=>'verified:'+proof(item))]).sort(),
    verifiedMutations:unique(verified.filter(item=>within(item.path)).map(proof)).sort(),
    externalMilestones:unique(externalMilestones).sort(),
    durableActivity:unique([...m.unverifiedMutations,...m.verifiedMutations].filter(item=>item.digestStatus==='complete'&&
      item.liveStatus==='MATCHED'&&item.firstBeforeSha!==item.latestAfterSha).map(item=>canonicalDigest([proof(item),item.operationIds.at(-1)]))).sort()}
}
/** New positive facts must be absent from every already-credited snapshot of this goal. */
export function deriveProgressDelta(before:ProgressSnapshot|undefined,after:ProgressSnapshot,credited:readonly ProgressSnapshot[]=[]){
  const previous=before?[...credited,before]:credited
  const newly=(key:'verifiedConditions'|'verifiedMutations'|'externalMilestones'|'durableActivity')=>{
    const seen=new Set(previous.flatMap(p=>p[key]))
    return after[key].some(id=>!seen.has(id))
  }
  const verificationProgress=newly('verifiedConditions'),verifiedMutationProgress=newly('verifiedMutations'),externalMilestoneProgress=newly('externalMilestones')
  const substantive=(p:ProgressSnapshot)=>typeof p.continuation==='object'?p.continuation.substantiveRevision:p.contractRevision
  const goalProgress=!!before&&(after.continuation!=='unknown'&&before.continuation!=='unknown'&&substantive(before)!==substantive(after)||!!after.takeoverReturnId&&
    !previous.some(p=>p.takeoverReturnId===after.takeoverReturnId))
  return freeze({verificationProgress,verifiedMutationProgress,externalMilestoneProgress,goalProgress,durableActivity:newly('durableActivity'),
    positive:verificationProgress||verifiedMutationProgress||externalMilestoneProgress||goalProgress})
}

const known=(s:unknown):s is string=>typeof s==='string'&&!!s.trim()&&s.trim().toLowerCase()!=='unknown'
export function validFingerprint(f:RecoverabilityFingerprint,requireEvidenceTool=true){
  return known(f.candidateWindowId)&&Number.isSafeInteger(f.candidateGeneration)&&f.candidateGeneration>0&&
    [f.provider,f.model,f.protocol].every(known)&&sha(f.toolsSchemaDigest)&&typeof f.evidenceToolAvailable==='boolean'&&(!requireEvidenceTool||f.evidenceToolAvailable)&&
    Array.isArray(f.permissionCapabilities)&&f.permissionCapabilities.every(known)&&Array.isArray(f.mediaSupport)&&f.mediaSupport.every(known)&&
    Array.isArray(f.missingAttachments)&&!f.missingAttachments.length&&Array.isArray(f.verifiedAttachments)&&
    f.verifiedAttachments.every(a=>a&&known(a.id)&&sha(a.sha256)&&a.authorized===true&&(a.copySha256===undefined||a.copySha256===a.sha256))&&
    new Set(f.verifiedAttachments.map(a=>a.id)).size===f.verifiedAttachments.length
}
/** Compare independently observed capabilities. Different deployed models may have the same recovery capabilities. */
export function isRecoverabilityNonDegrading(prior:RecoverabilityFingerprint|undefined,candidate:RecoverabilityFingerprint|undefined):boolean {
  if(!prior||!candidate||!validFingerprint(prior)||!validFingerprint(candidate)||prior.toolsSchemaDigest!==candidate.toolsSchemaDigest||
    prior.protocol!==candidate.protocol)return false
  const permissions=new Set(candidate.permissionCapabilities),media=new Set(candidate.mediaSupport)
  const attachments=new Map(candidate.verifiedAttachments.map(a=>[a.id,a.sha256]))
  return Array.isArray(prior.permissionCapabilities)&&prior.permissionCapabilities.every(p=>permissions.has(p))&&Array.isArray(prior.mediaSupport)&&
    prior.mediaSupport.every(p=>media.has(p))&&prior.verifiedAttachments.every(a=>attachments.get(a.id)===a.sha256)
}
/** Prove that both observations refer to the same opening and the same actual route, grants and attachments. */
export function sameCandidateFingerprint(before:RecoverabilityFingerprint,after:RecoverabilityFingerprint):boolean{
  const sorted=(f:RecoverabilityFingerprint)=>({...f,permissionCapabilities:Array.isArray(f.permissionCapabilities)?[...f.permissionCapabilities].sort():f.permissionCapabilities,
    mediaSupport:Array.isArray(f.mediaSupport)?[...f.mediaSupport].sort():f.mediaSupport,missingAttachments:[...f.missingAttachments].sort(),
    verifiedAttachments:[...f.verifiedAttachments].sort((a,b)=>a.id.localeCompare(b.id))})
  return known(before.candidateWindowId)&&before.candidateGeneration>0&&canonical(sorted(before))===canonical(sorted(after))
}
export const MAX_CONSECUTIVE_ZERO_PROGRESS_HARD_OVERFLOW=1,MAX_TOTAL_HARD_OVERFLOW_PER_GOAL=3,
  MAX_ABSOLUTE_HARD_OVERFLOW_WITH_UPGRADE=4,MAX_DEGRADATION_ROTATIONS_PER_GOAL=1

/** Predict a candidate from successfully activated rows. Asking for a prediction never consumes a rotation or an upgrade. */
export function circuitFor(windows:Runtime['windows'],goal:number,current:ProgressSnapshot,capacity?:number|null,candidate?:RecoverabilityFingerprint){
  const scope=current.continuation
  const active=windows.filter(w=>{
    if(!w.trigger||w.trigger==='abandoned-opening')return false
    if(w.goal===goal)return true
    if(scope==='unknown')return (w.goal??0)<goal
    if(!scope||scope.goal!==goal||w.goal===undefined||w.goal<scope.originalGoal||w.goal>=goal)return false
    const prior=w.progressSnapshot
    if(!prior||prior.continuation==='unknown')return true
    return scope.substantiveRevision===(prior.continuation?.substantiveRevision??prior.contractRevision)
  })
  const hard=active.filter(w=>w.trigger==='hard-overflow'),last=hard.at(-1)
  const maxCapacitySeen=Math.max(0,...active.map(w=>Math.max(w.maxCapacitySeen??0,w.capacityAtOpen??0)))
  const capacityUpgradeResetUsed=active.some(w=>w.capacityUpgradeResetUsed===true)
  const previous=hard.slice(0,-1).flatMap(w=>w.progressSnapshot?[w.progressSnapshot]:[])
  const delta=deriveProgressDelta(last?.progressSnapshot,current,previous)
  let consecutiveZeroProgress=last&&(!last.progressSnapshot||!delta.positive)?1:0
  // Older activated history can predate these limits. Keep its count on replay.
  for(let i=hard.length-1;consecutiveZeroProgress&&i>0;i--){
    const earlier=hard[i-1]!,later=hard[i]!
    if(!earlier.progressSnapshot||!later.progressSnapshot||later.capacityUpgradeResetUsed&&!earlier.capacityUpgradeResetUsed||
      deriveProgressDelta(earlier.progressSnapshot,later.progressSnapshot).positive)break
    consecutiveZeroProgress++
  }
  const totalHardOverflow=hard.length
  const limit=capacityUpgradeResetUsed?MAX_ABSOLUTE_HARD_OVERFLOW_WITH_UPGRADE:MAX_TOTAL_HARD_OVERFLOW_PER_GOAL
  const stopped=consecutiveZeroProgress>=MAX_CONSECUTIVE_ZERO_PROGRESS_HARD_OVERFLOW||totalHardOverflow>=limit
  const prior=active.at(-1)?.recoverabilityAtOpen
  const bound=!!prior&&!!candidate&&candidate.candidateWindowId!==prior.candidateWindowId&&candidate.candidateGeneration>prior.candidateGeneration
  const usesCapacityUpgrade=stopped&&totalHardOverflow<MAX_ABSOLUTE_HARD_OVERFLOW_WITH_UPGRADE&&!capacityUpgradeResetUsed&&
    bound&&Number.isSafeInteger(capacity)&&capacity!>maxCapacitySeen&&maxCapacitySeen>0&&isRecoverabilityNonDegrading(prior,candidate)
  return freeze({canEscapeOverflow:!stopped||usesCapacityUpgrade,usesCapacityUpgrade,totalHardOverflow,consecutiveZeroProgress,maxCapacitySeen,
    capacityUpgradeResetUsed,degradationRotations:active.filter(w=>w.trigger==='degradation').length})
}

/** Build a detached, deeply frozen DTO after the caller has rechecked revision, trust, and the admitted wire tools. */
export function buildWindowSnapshot(f:WindowSnapshotFacts,live:readonly LivePathDigest[]):WindowSnapshot{
  const factsRevision=f.task.revision
  if(factsRevision===undefined||!Number.isSafeInteger(factsRevision))throw Error('WINDOW_FACTS_REVISION_UNKNOWN')
  const rt=f.task.runtime!,history=journal(f.task,f.platform),checks=passedJobs(f),mutations=reduce(f,live,history,checks)
  const blockers=blockerFacts(f,mutations,history,checks),progressSnapshot=progressFor(f,mutations,checks)
  const acceptedJobRef=checks.find(({job})=>accepted(f,job))?.job.id
  const shells=(rt.toolOperations??[]).filter(op=>op.capability==='shell'&&op.phase!=='REJECTED'&&
    (op.originWindow??op.calls[0]?.window)===f.windowId)
  const completeSnapshotConfirmsNoDrift=!blockers.workspaceMutationUnknown&&!blockers.inFlightMutation&&!blockers.unresolvedExternalEffect&&
    !mutations.unverifiedMutations.length&&!history.writes.some(w=>w.window===f.windowId&&(w.before!==w.after||w.drifted||w.identityChanged))&&
    shells.length>0&&shells.every(op=>op.workspaceScanComplete&&sha(op.workspaceBeforeDigest)&&
      op.workspaceBeforeDigest===op.workspaceAfterDigest&&op.mutationPaths?.length===0)
  return freeze({factsRevision,contractRevision:progressSnapshot.contractRevision,trustRestrictionsDigest:canonicalDigest(f.trustRestrictions),
    toolsSchemaDigest:f.toolsSchemaDigest,windowId:f.windowId,generation:f.generation,capturedAt:f.capturedAt,goal:rt.goal,
    mutations,blockers,noKnownDrift:!blockers.handoffDrift,completeSnapshotConfirmsNoDrift,progressSnapshot,
    circuitBreaker:circuitFor(rt.windows,rt.goal,progressSnapshot,f.capacity,f.recoverability),
    checks:acceptedJobRef?{acceptedJobRef}:{}})
}

export type HoldRecovery='auto-wait-drain'|'reconcile-required'|'user-action-required'
export type RecoveryClass=HoldRecovery|'automatic-handoff'|'continue'
export interface HardOverflowDecision {
  readonly action:'hold'|'rotate';readonly reasonCode:string;readonly recoveryClass:RecoveryClass;readonly userAction:string
  readonly inheritDriftItems?:readonly MutationItem[];readonly readOnlyOnDriftPaths?:true;readonly requireVerification?:true
  readonly manifestRef?:string;readonly acceptedJobRef?:string
}
type OverflowFacts=Pick<WindowSnapshot,'blockers'|'mutations'|'checks'> & {readonly circuitBreaker:{readonly canEscapeOverflow:boolean}}
/** The first matching physical-overflow rule decides both the action and its single recovery path. */
export function evaluateHardOverflow(s:OverflowFacts):HardOverflowDecision {
  const b=s.blockers
  const hold=(reasonCode:string,recoveryClass:HoldRecovery,userAction:string)=>freeze({action:'hold' as const,reasonCode,recoveryClass,userAction})
  const rotate=(reasonCode:string,userAction:string,details:Partial<Pick<HardOverflowDecision,'inheritDriftItems'|'readOnlyOnDriftPaths'|'requireVerification'|'manifestRef'|'acceptedJobRef'>>={})=>
    freeze({action:'rotate' as const,reasonCode,recoveryClass:'automatic-handoff' as const,userAction,...details})
  if(b.inFlightMutation)return hold('HARD_OVERFLOW_IN_FLIGHT_MUTATION','auto-wait-drain','等待在途写入结算后再重判')
  if(b.unresolvedExternalEffect)return hold('HARD_OVERFLOW_UNRESOLVED_EFFECT','reconcile-required','先核对原操作回执，再恢复任务')
  if(b.unrecoverableInput)return hold('HARD_OVERFLOW_UNRECOVERABLE_INPUT','user-action-required','请缩小输入、重新上传缺失附件或选择可容纳当前请求的模型')
  if(b.workspaceMutationUnknown)return hold('HARD_OVERFLOW_WORKSPACE_MUTATION_UNKNOWN','reconcile-required','先核对子进程、工作区变更和原操作回执')
  if(!s.circuitBreaker.canEscapeOverflow)return hold('HARD_OVERFLOW_CIRCUIT_OPEN','user-action-required','请缩小任务范围、发送改变验收目标的新指令或选择容量严格更大的兼容模型')
  if(b.handoffDrift)return rotate('HARD_OVERFLOW_ROTATE_DRIFT_READONLY','在新窗口只读调查漂移路径并核对原操作',{inheritDriftItems:structuredClone(b.driftItems),readOnlyOnDriftPaths:true})
  if(b.hasUnverifiedMutation)return rotate('HARD_OVERFLOW_ROTATE_UNVERIFIED','在新窗口按清单验证当前文件版本',{requireVerification:true,...(s.mutations.manifestRef?{manifestRef:s.mutations.manifestRef}:{})})
  if(b.verifiedAwaitingDelivery)return rotate('HARD_OVERFLOW_ROTATE_DELIVERY','在新窗口引用已通过的验收回执并交付',{...(s.checks.acceptedJobRef?{acceptedJobRef:s.checks.acceptedJobRef}:{})})
  return rotate('HARD_OVERFLOW_ROTATE_CLEAN','在新窗口从已封存的交接记录继续')
}

/** Project the shared tail text without updating the ledger. The asynchronous allowance reserves 64 workflow tokens. */
export function projectWireEnvelope(syncWorkingText:string,observedErrors:readonly number[]=[],workingBudgetBytes=4096){
  const bytes=Buffer.byteLength(syncWorkingText,'utf8'),samples=observedErrors.filter(n=>Number.isFinite(n)&&n>=0)
  const uncertaintyColdStart=samples.length<2
  const sorted=[...samples].sort((a,b)=>a-b),uncertainty_hist=uncertaintyColdStart?0:sorted[Math.ceil(sorted.length*.75)-1]!
  return freeze({envelopeSyncWorkingBytes:bytes,uncertaintyColdStart,uncertaintySampleCount:samples.length,uncertainty_hist,
    estimatedAsyncTailAllowance:Math.ceil(Math.max(0,workingBudgetBytes-bytes)/4)+64})
}
