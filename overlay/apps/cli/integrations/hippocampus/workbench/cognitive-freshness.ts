import type {DatabaseSync} from 'node:sqlite'
import {atomic} from './coordination-db.ts'
import {digest,isCheck,type Charge,type Job} from './continuity.ts'
import type {ToolOperation} from './tool-contract.ts'
import type {Task} from './state.ts'
import type {WindowDecision} from './window-policy.ts'

type Signal='unchangedRead'|'repeatedFailure'|'editFailCycle'|'outputWithoutProgress'
type Policy=Pick<WindowDecision,'action'|'basis'|'cacheShare'|'fresh'|'rereadTokens'|'keepNano'|'rotateNano'>
export interface ShadowSample {
  schemaVersion?:2;v2?:FreshnessV2
  task:string;window:string;goal:number;at:string;cursor:string;jobCount:number;operationCount:number;chargeCount:number
  signals:Signal[];toolRounds:number;contextTokens:number;contextBytes:number|null;wireOut:number|null;cached:number|null
  outputTokens:number|null;progress:string;policy:Policy['action'];cacheShare:number|null;noProgress:number|null
  freshTokens:number;rereadTokens:number;estimatedKeepNano:number|null;estimatedRotateNano:number|null
}
type Completeness='complete'|'partial'|'none'
type Metric='cached'|'wireOut'|'outputTokens'
type Interval='baseline'|'no-new-request'|'no-growth'|'incomplete'|'comparable'
type GoalSource='recorded'|'owner-boundary'|'unknown'
interface GoalIdentity {goal:number|null;source:GoalSource}
interface FreshnessV2 {
  goal:number|null;goalSource:GoalSource;milestoneProgress:string;workProgress:string
  chargeCount:number;recordedGoalCharges:number;ownerBoundaryCharges:number;unknownGoalCharges:number
  cached:number|null;wireOut:number|null;outputTokens:number|null;metricCompleteness:Record<Metric,Completeness>
  unknownWorkEvents:number;historyIncomplete:boolean;workWitness:string;windowChargeCount:number;windowChargeWitness:string
  interval:Interval;eligible:'eligible'|'insufficient'|'incomplete';comparableIntervals:number;streak:number
  outputWithoutWorkProgress:boolean;signals:(Signal|'outputWithoutWorkProgress')[];jobCount:number;operationCount:number;cursor:string
}
interface SampleOptions {
  decisionGoal?:GoalIdentity
  identifyCharge?:(charge:Charge)=>GoalIdentity
  prefixTask?:Task
  previousV2?:ShadowSample|null
  /** The archive lacks a settlement time or a prefix of the journals needed for this observation. */
  historyIncomplete?:boolean
}
const validGoal=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>0
const nonNegative=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0
const unknownGoal:GoalIdentity={goal:null,source:'unknown'}
const hash=(value:unknown)=>digest(JSON.stringify(value))

/** A numbered owner timeline is valid only if it accounts for every goal, beginning at this task's request. */
export function chargeGoalResolver(task:Task):(charge:Charge)=>GoalIdentity {
  const owner=(task.messages??[]).filter(m=>m.from==='user'&&!m.mailId&&!m.senderId)
  const times=owner.map(m=>Date.parse(m.time))
  const complete=!!task.requestId&&owner[0]?.requestId===task.requestId&&owner.length===task.runtime?.goal&&
    new Set(owner.map(m=>m.requestId)).size===owner.length&&owner.every((m,i)=>!!m.requestId&&m.delivery!=='rejected'&&
      Number.isFinite(times[i])&&(i===0||times[i]!>times[i-1]!))
  function ownerAt(time:string){
    const at=Date.parse(time)
    if(!Number.isFinite(at)||at<times[0]!)return null
    for(let i=1;i<times.length;i++){
      if(at===times[i])return null  // Separate commits can share a clock tick.
      if(at<times[i]!)return i
    }
    return times.length
  }
  return charge=>{
    const a=charge.attempt
    if(a&&(a.taskId&&a.taskId!==task.id||a.windowId&&a.windowId!==charge.window||a.actor&&a.actor!==charge.actor))return unknownGoal
    const direct=charge.goal,attempt=(charge.attempt as {goal?:number}|undefined)?.goal
    if(direct!==undefined||attempt!==undefined){
      if(direct!==undefined&&attempt!==undefined&&direct!==attempt)return unknownGoal
      const goal=direct??attempt
      return validGoal(goal)?{goal,source:'recorded'}:unknownGoal
    }
    if(!complete)return unknownGoal
    const goal=ownerAt(charge.start)
    if(goal===null||a?.dispatchedAt&&(ownerAt(a.dispatchedAt)!==goal||Date.parse(a.dispatchedAt)<Date.parse(charge.start)))return unknownGoal
    return {goal,source:'owner-boundary'}
  }
}

function coverageUnion(ranges:[number,number][]){
  const union:[number,number][]=[]
  for(const [lo,hi] of ranges.sort((a,b)=>a[0]-b[0]||a[1]-b[1])){
    const last=union.at(-1)
    if(last&&lo<=last[1]+1)last[1]=Math.max(last[1],hi)
    else union.push([lo,hi])
  }
  return union
}
function workProgress(jobs:Job[],ops:ToolOperation[]){
  const versions=new Map<string,[number,number][]>(),navigation=new Set<string>(),checks=new Set<string>(),changes=new Set<string>(),unknown=new Set<string>()
  const opIds=new Set(ops.map(o=>o.id))
  for(const op of ops){
    const confirmed=op.phase==='CONFIRMED'&&!op.resultFailed
    if(confirmed&&op.capability==='file.read'&&op.reason!=='NATIVE_READ_MATCHED_MEMORY'){
      if(!op.target||!op.fileDigest||!/^[a-f0-9]{64}$/u.test(op.fileDigest)){unknown.add(op.id);continue}
      const key=JSON.stringify([op.target,op.fileDigest]),ranges=versions.get(key)??[]
      if(Array.isArray(op.readCoverage)&&op.readCoverage.every(r=>Array.isArray(r)&&r.length===2&&
        Number.isSafeInteger(r[0])&&Number.isSafeInteger(r[1])&&r[0]>=1&&r[1]>=r[0])){
        for(const range of op.readCoverage)ranges.push(range)
      }
      else unknown.add(op.id)
      versions.set(key,ranges)
    }
    if(confirmed&&op.capability==='hippo_outline'&&op.target)navigation.add(JSON.stringify([op.capability,op.target]))
    if(confirmed&&op.capability==='hippo_project_map'){
      try{
        const seeds:unknown=JSON.parse(op.target)
        if(Array.isArray(seeds)&&seeds.length&&seeds.every(s=>typeof s==='string'&&s))for(const seed of seeds)navigation.add(JSON.stringify([op.capability,seed]))
        else unknown.add(op.id)
      }catch{unknown.add(op.id)}
    }
    if(op.mutationPaths){
      for(const p of op.mutationPaths){
        if(![p.beforeSha,p.afterSha].every(s=>s==='missing'||/^[0-9a-f]{64}$/u.test(s))||p.drifted||p.identityChanged)unknown.add(op.id)
        else if(p.beforeSha!==p.afterSha)changes.add(JSON.stringify([op.mutationSeq??null,op.id]))
      }
    }else if(confirmed&&op.effect!=='read-only'&&['file.patch','file.write','file.edit','hippo_stage_file'].includes(op.capability))unknown.add(op.id)
    if(op.workspaceMutationUnknown||op.phase==='UNKNOWN'&&op.effect!=='read-only')unknown.add(op.id)
  }
  for(const j of jobs){
    if(j.command&&isCheck(j.command)&&['succeeded','failed'].includes(j.status))checks.add(j.command.trim().replace(/\s+/gu,' '))
    if(j.status==='succeeded'&&!opIds.has(j.id)&&['read','edit','write','apply_patch','hippo_stage_file','hippo_outline','hippo_project_map'].includes(j.name))unknown.add(j.id)
  }
  const coverage=[...versions].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,ranges])=>[key,coverageUnion(ranges)])
  return {progress:hash([coverage,[...navigation].sort(),[...changes].sort(),[...checks].sort()]),unknown:unknown.size,witness:hash([...unknown].sort())}
}
function measure(charges:Charge[],metric:Metric,unassigned:number){
  let observed=0,total=0
  for(const c of charges){
    const value=metric==='outputTokens'?c.output:c[metric]
    if(!nonNegative(value))continue
    if(metric==='cached'){
      const source=c.usageProvenance?.cached??c.attempt?.usageProvenance?.cached??c.attempt?.receipt?.usageProvenance?.cached
      if(source!=='explicit')continue
    }
    observed++;total+=value
  }
  const completeness:Completeness=!observed?'none':observed===charges.length+unassigned?'complete':'partial'
  return {total:observed?total:null,completeness}
}
function secondVersion(task:Task,window:string,all:Charge[],prior:ShadowSample|undefined,options:SampleOptions):FreshnessV2 {
  if(options.prefixTask){
    task=options.prefixTask
    all=task.runtime!.charges.filter(c=>c.window===window&&c.actor==='main'&&c.state==='observed')
  }
  all=all.filter(c=>!c.attempt?.auxiliary)
  if(options.previousV2!==undefined)prior=options.previousV2??undefined
  const rt=task.runtime!,identity=options.decisionGoal??(validGoal(rt.goal)?{goal:rt.goal,source:'recorded' as const}:unknownGoal)
  const goal=identity.goal,identify=options.identifyCharge??chargeGoalResolver(task)
  const active:Charge[]=[],newActive:Charge[]=[],ids:string[]=[]
  let recorded=0,bounded=0,unassigned=0,newUnassigned=0
  const prev=prior?.task===task.id&&prior.window===window&&prior.policy!=='rotate'&&goal!==null&&prior.v2?.goal===goal?prior.v2:undefined
  for(const [i,c] of all.entries()){
    ids.push(c.id)
    const scope=identify(c)
    if(scope.goal===null){unassigned++;if(prev&&i>=prev.windowChargeCount)newUnassigned++;continue}
    if(scope.goal!==goal)continue
    active.push(c)
    if(prev&&i>=prev.windowChargeCount)newActive.push(c)
    if(scope.source==='recorded')recorded++;else bounded++
  }
  const charges=hash(ids),prefixMatches=prev&&prev.windowChargeCount<=all.length&&hash(ids.slice(0,prev.windowChargeCount))===prev.windowChargeWitness
  const jobs=rt.jobs.filter(j=>j.window===window&&j.goal===goal&&j.end)
  const ops=(rt.toolOperations??[]).filter(o=>o.goal===goal&&(o.originWindow??o.calls[0]?.window)===window&&['CONFIRMED','FAILED','REJECTED','UNKNOWN'].includes(o.phase))
  const work=workProgress(jobs,ops)
  const passed=rt.loop?.contract?.goal===goal?rt.loop?.verification?.conditions.filter(c=>c.status==='PASS').map(c=>[c.key,c.fact??c.refs])??[]:[]
  const accepted=rt.accepted&&rt.jobs.some(j=>j.id===rt.accepted!.job&&j.goal===goal)?rt.accepted.stamp.digest:null
  const confirmed=rt.operations.filter(op=>op.status==='confirmed')
  const external=confirmed.filter(op=>!op.job||rt.jobs.some(j=>j.id===op.job&&j.goal===goal)).map(op=>op.id)
  const milestone=hash([passed,accepted,external,rt.workers.filter(w=>w.goal===goal&&w.status==='returned'&&w.merged).map(w=>w.id)])
  const historyIncomplete=!!options.historyIncomplete
  const cached=measure(active,'cached',unassigned),wire=measure(active,'wireOut',unassigned),output=measure(active,'outputTokens',unassigned)
  const metricCompleteness={cached:cached.completeness,wireOut:wire.completeness,outputTokens:output.completeness}
  let interval:Interval
  if(goal===null||historyIncomplete)interval='incomplete'
  else if(!prev)interval='baseline'
  else if(prev.historyIncomplete||!prefixMatches||newUnassigned||work.witness!==prev.workWitness)interval='incomplete'
  else if(!newActive.length)interval='no-new-request'
  else if(newActive.some(c=>nonNegative(c.output)&&c.output>0||nonNegative(c.wireOut)&&c.wireOut>0))interval='comparable'
  else interval=newActive.every(c=>nonNegative(c.output)&&nonNegative(c.wireOut))?'no-growth':'incomplete'
  const comparableIntervals=interval==='comparable'?(prev?.comparableIntervals??0)+1:0
  const streak=interval==='comparable'&&prev?.milestoneProgress===milestone&&prev.workProgress===work.progress?prev.streak+1:0
  const eligible=interval==='incomplete'?'incomplete':comparableIntervals>=2?'eligible':'insufficient'
  const retained=journalSignals(jobs,ops,rt.toolOperations??[],prev)
  const signals:(Signal|'outputWithoutWorkProgress')[]=[...retained]
  if(streak>=2)signals.push('outputWithoutWorkProgress')
  const cursor=hash([identity,charges,recorded,bounded,unassigned,cached,wire,output,milestone,work.progress,work.witness,historyIncomplete,
    jobs.length,jobs.at(-1)?.id,ops.length,ops.at(-1)?.id])
  return {goal,goalSource:identity.source,milestoneProgress:milestone,workProgress:work.progress,cursor,chargeCount:active.length,
    recordedGoalCharges:recorded,ownerBoundaryCharges:bounded,unknownGoalCharges:unassigned,windowChargeCount:all.length,windowChargeWitness:charges,
    cached:cached.total,wireOut:wire.total,outputTokens:output.total,metricCompleteness,unknownWorkEvents:work.unknown,workWitness:work.witness,
    historyIncomplete,interval,eligible,comparableIntervals,streak,outputWithoutWorkProgress:streak>=2,signals,jobCount:jobs.length,operationCount:ops.length}
}
function diagnosis(job:Job){
  const observed=(job.output??'').split(/\r?\n/u).filter(l=>/assert|expected|actual|error|not ok|failed|失败/iu.test(l)).slice(0,5).join(' ')
  return observed?digest(observed.replace(/\b\d+(?:\.\d+)?\s*(?:ms|seconds?)\b/giu,'').trim()):null
}
const sum=(values:(number|undefined)[])=>values.some(v=>v!==undefined)?values.reduce<number>((n,v)=>n+(v??0),0):null

function journalSignals(jobs:Job[],ops:ToolOperation[],allOps:ToolOperation[],start?:{jobCount:number;operationCount:number}){
  const signals=new Set<Signal>()
  const reads=new Map<string,string>(),failures=new Set<string>()
  for(const [i,o] of ops.entries()){
    if(o.capability==='file.read'&&o.phase==='CONFIRMED'&&o.fileDigest){
      if(i>=(start?.operationCount??0)&&reads.get(o.target)===o.fileDigest)signals.add('unchangedRead')
      reads.set(o.target,o.fileDigest)
    }
    if(['REJECTED','FAILED'].includes(o.phase)&&/path|schema|argument|contract|revision|stage_read|invalid_input|路径|参数/iu.test(o.reason??'')){
      const failure=JSON.stringify([o.capability,o.target,o.reason??o.decision])
      if(i>=(start?.operationCount??0)&&failures.has(failure))signals.add('repeatedFailure')
      failures.add(failure)
    }
  }
  let edits=0
  const opByJob=new Map(allOps.map(o=>[o.id,o]))
  const failedChecks=new Map<string,number>()
  for(const [i,j] of jobs.entries()){
    if(j.status==='succeeded'){
      const op=opByJob.get(j.id)
      const edited=op ? op.phase==='CONFIRMED'&&op.effect!=='read-only'&&['file.edit','file.write','file.patch','hippo_stage_file'].includes(op.capability)
        : ['edit','write','apply_patch'].includes(j.name)
      if(edited)edits++
    }
    if(!isCheck(j.command)||j.status!=='failed')continue
    const signature=diagnosis(j)
    if(!signature)continue
    const key=j.command+':'+signature,prior=failedChecks.get(key)
    if(prior!==undefined&&edits>prior&&i>=(start?.jobCount??0))signals.add('editFailCycle')
    failedChecks.set(key,edits)
  }
  return signals
}

/** Observations never feed decideWindow. Counts describe observed events, not adjudicated causes. */
export function freshnessSample(task:Task,window:string,policy:Policy,at:string,previous?:ShadowSample,options:SampleOptions={}):ShadowSample {
  const rt=task.runtime!
  const jobs=rt.jobs.filter(j=>j.window===window&&j.goal===rt.goal&&j.end),ops=(rt.toolOperations??[]).filter(o=>o.goal===rt.goal&&o.calls.some(c=>c.window===window)&&['CONFIRMED','FAILED','REJECTED','UNKNOWN'].includes(o.phase))
  const charges=rt.charges.filter(c=>c.window===window&&c.actor==='main'&&c.state==='observed')
  const passed=rt.loop?.verification?.conditions.filter(c=>c.status==='PASS').map(c=>[c.key,c.fact??c.refs])??[]
  const progress=digest(JSON.stringify([passed,rt.accepted?.stamp.digest??null,rt.operations.filter(o=>o.status==='confirmed').map(o=>o.id),
    rt.workers.filter(w=>w.goal===rt.goal&&w.status==='returned'&&w.merged).map(w=>w.id)]))
  const start=previous?.goal===rt.goal?previous:undefined
  const signals=journalSignals(jobs,ops,rt.toolOperations??[],start)
  const outputTokens=sum(charges.map(c=>c.output)),wireOut=sum(charges.map(c=>c.wireOut))
  if(start&&start.progress===progress&&charges.length>start.chargeCount&&
    (outputTokens!==null&&start.outputTokens!==null&&outputTokens>start.outputTokens||wireOut!==null&&start.wireOut!==null&&wireOut>start.wireOut))
    signals.add('outputWithoutProgress')
  const cursor=digest(JSON.stringify([rt.goal,jobs.at(-1)?.id,ops.length,ops.at(-1)?.phase,charges.at(-1)?.id,progress,policy.action,policy.basis]))
  return {schemaVersion:2,v2:secondVersion(task,window,charges,previous,options),task:task.id,window,goal:rt.goal,at,cursor,signals:[...signals],jobCount:jobs.length,operationCount:ops.length,chargeCount:charges.length,
    toolRounds:new Set(ops.flatMap(o=>o.calls.map(c=>c.turn+'/'+c.step))).size,contextTokens:policy.basis,contextBytes:charges.at(-1)?.contextBytes??null,
    wireOut,cached:sum(charges.map(c=>c.cached)),outputTokens,progress,policy:policy.action,cacheShare:policy.cacheShare,noProgress:rt.loop?.noProgress??null,
    freshTokens:policy.fresh,rereadTokens:policy.rereadTokens,estimatedKeepNano:policy.keepNano??null,estimatedRotateNano:policy.rotateNano??null}
}
export class CognitiveFreshness {
  private readonly lastByWindow=new Map<string,{seq:number;sample:ShadowSample}>()
  private inserts=0
  constructor(private db:DatabaseSync){
    db.exec(`CREATE TABLE IF NOT EXISTS cognitive_shadow (seq INTEGER PRIMARY KEY,task TEXT NOT NULL,window TEXT NOT NULL,body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS cognitive_shadow_window ON cognitive_shadow(task,window,seq)`)
    // Store owns this database exclusively. Re-establish both bounds before a new process starts its batch.
    atomic(db,()=>this.prune())
  }
  private prune(){
    const global=this.db.prepare('DELETE FROM cognitive_shadow WHERE seq<=(SELECT seq FROM cognitive_shadow ORDER BY seq DESC LIMIT 1 OFFSET 4096) RETURNING seq').all()
    // All tasks participate, including a task that went idle between two batch boundaries.
    const tasks=this.db.prepare(`WITH ranked AS (SELECT seq,row_number() OVER (PARTITION BY task ORDER BY seq DESC) AS position FROM cognitive_shadow)
      DELETE FROM cognitive_shadow WHERE seq IN (SELECT seq FROM ranked WHERE position>64) RETURNING seq`).all()
    return new Set([...global,...tasks].map(r=>Number(r.seq)))
  }
  private remember(key:string,seq:number,sample:ShadowSample){
    this.lastByWindow.delete(key)
    this.lastByWindow.set(key,{seq,sample})
    if(this.lastByWindow.size>64)this.lastByWindow.delete(this.lastByWindow.keys().next().value!)
  }
  observe(task:Task,window:string,policy:Policy){
    const key=JSON.stringify([task.id,window]),cached=this.lastByWindow.get(key)
    const row=cached?undefined:this.db.prepare('SELECT seq,body FROM cognitive_shadow WHERE task=? AND window=? ORDER BY seq DESC LIMIT 1').get(task.id,window)
    const prev=cached?.sample??(row?JSON.parse(String(row.body)) as ShadowSample:undefined)
    const sample=freshnessSample(task,window,policy,new Date().toISOString(),prev)
    if(prev&&sample.cursor===prev.cursor&&sample.v2?.cursor===prev.v2?.cursor){
      this.remember(key,cached?.seq??Number(row!.seq),prev)
      return
    }
    const batch=this.inserts+1===16
    const {seq,removed}=atomic(this.db,()=>{
      const inserted=this.db.prepare('INSERT INTO cognitive_shadow(task,window,body) VALUES(?,?,?)').run(task.id,window,JSON.stringify(sample))
      return {seq:Number(inserted.lastInsertRowid),removed:batch?this.prune():undefined}
    })
    this.inserts=batch?0:this.inserts+1
    if(removed?.size)for(const [k,entry] of this.lastByWindow)if(removed.has(entry.seq))this.lastByWindow.delete(k)
    this.remember(key,seq,sample)
  }
  releaseTask(task:string){
    this.db.prepare('DELETE FROM cognitive_shadow WHERE task=?').run(task)
    // May be called inside the Store transaction. A rollback only causes a cold reload of its committed row.
    for(const [key,entry] of this.lastByWindow)if(entry.sample.task===task)this.lastByWindow.delete(key)
  }
}
export function summarizeFreshness(rows:ShadowSample[]){
  const counts:Record<string,number>={},cooccurrence:Record<string,number>={}
  let signaled=0,resumed=0,unobserved=0
  rows.forEach((r,index)=>{
    for(const s of r.signals)counts[s]=(counts[s]??0)+1
    for(let i=0;i<r.signals.length;i++)for(const s of r.signals.slice(i+1)){
      const key=[r.signals[i],s].sort().join('+');cooccurrence[key]=(cooccurrence[key]??0)+1
    }
    if(!r.signals.length)return
    signaled++
    const later=rows.slice(index+1).filter(s=>s.task===r.task&&s.goal===r.goal)
    let found=false,visible=false
    for(const s of later){if(s.window!==r.window||r.policy==='rotate')break;visible=true;if(s.progress!==r.progress){found=true;break}if(s.policy==='rotate')break}
    if(found)resumed++;else if(!visible)unobserved++
  })
  return {samples:rows.length,counts,cooccurrence,signaled,resumedWithoutRotation:resumed,noLaterComparableObservation:unobserved,
    samplesWithWireOut:rows.filter(r=>r.wireOut!==null).length,samplesWithCache:rows.filter(r=>r.cached!==null).length}
}
