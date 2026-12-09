/** Local, prefix-only replay. The callable API receives already-read tasks; the CLI prints aggregates only. */
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {chargeGoalResolver,freshnessSample} from './cognitive-freshness.ts'
import {isCheck} from './continuity.ts'
import {mutationHistoryComplete} from './window-snapshot.ts'

const meta=new WeakMap()
const v1Target='outputWithoutProgress',v2Target='outputWithoutWorkProgress'
const otherSignals=['unchangedRead','repeatedFailure','editFailCycle']
const measured=n=>Number.isSafeInteger(n)&&n>=0
const pct=(n,d)=>d?n/d:null
function distribution(values){
  const sorted=values.filter(measured).sort((a,b)=>a-b),n=sorted.length
  return {observed:n,missing:values.length-n,median:n?(sorted[Math.floor((n-1)/2)]+sorted[Math.floor(n/2)])/2:null,p95:n?sorted[Math.ceil(.95*n)-1]:null}
}
function costs(rows){
  return {estimatedKeepNano:distribution(rows.map(s=>s.estimatedKeepNano)),estimatedRotateNano:distribution(rows.map(s=>s.estimatedRotateNano)),
    observedRequestEstimateNano:distribution(rows.map(s=>meta.get(s)?.requestEstimate))}
}
const emptyOutcomes=()=>({resumedWithoutRotation:0,noLaterComparableObservation:0,laterWithoutObservedRecovery:0})
function groupTimeline(rows,chronological){
  const groups=new Map()
  for(const row of rows){
    const key=chronological?row.task:JSON.stringify([row.task,row.goal]),group=groups.get(key)??[]
    group.push(row);groups.set(key,group)
  }
  const positions=new Map()
  for(const group of groups.values()){
    if(chronological)group.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at))
    group.forEach((row,i)=>positions.set(row,{group,i}))
  }
  return positions
}
function outcome(row,timeline,v2,restrictRoute){
  const entry=timeline.get(row)
  let visible=false,stop='archive-end'
  if(!entry||row.policy==='rotate'||v2&&row.v2.goal===null)return {state:'noLaterComparableObservation',stop:row.policy==='rotate'?'rotation':'unattributed'}
  const route=meta.get(row)?.route
  for(let i=entry.i+1;i<entry.group.length;i++){
    const next=entry.group[i],nextRoute=meta.get(next)?.route
    if(next.window!==row.window){stop='window-change';break}
    if(v2&&next.v2.goal!==row.v2.goal){stop='goal-change-or-unknown';break}
    if(restrictRoute&&(!route||nextRoute!==route)||v2&&route&&nextRoute&&route!==nextRoute){stop='route-change-or-unknown';break}
    if(v2&&(next.v2.historyIncomplete||next.v2.interval==='incomplete'||Date.parse(next.at)<=Date.parse(row.at))){stop='incomplete-prefix';break}
    visible=true
    if(v2?next.v2.milestoneProgress!==row.v2.milestoneProgress||next.v2.workProgress!==row.v2.workProgress:next.progress!==row.progress)
      return {state:'resumedWithoutRotation',stop:'observed-recovery'}
    if(next.policy==='rotate'){stop='rotation';break}
  }
  return {state:visible?'laterWithoutObservedRecovery':'noLaterComparableObservation',stop}
}
function signalSummary(rows,population,v2){
  const name=v2?v2Target:v1Target,counts=Object.fromEntries([...otherSignals,name].map(s=>[s,0])),cooccurrence={}
  const outcomes=emptyOutcomes(),targetOutcomes=emptyOutcomes(),followupStops={},triggered=[],eligibleRows=[]
  const metricCompleteness=Object.fromEntries(['cached','wireOut','outputTokens'].map(k=>[k,{complete:0,partial:0,none:0}]))
  const decisionGoals={recorded:0,'owner-boundary':0,unknown:0},intervals={}
  let signaled=0,eligible=0,incomplete=0,insufficient=0,withUnknownCharges=0,withUnknownWork=0,undated=0
  const timeline=groupTimeline(population,v2),restrictRoute=rows.length!==population.length
  for(const row of rows){
    const current=row.v2,signals=v2?current.signals:row.signals
    if(v2){
      decisionGoals[current.goalSource]++
      intervals[current.interval]=(intervals[current.interval]??0)+1
      for(const [metric,level] of Object.entries(current.metricCompleteness))metricCompleteness[metric][level]++
      if(current.unknownGoalCharges)withUnknownCharges++
      if(current.unknownWorkEvents)withUnknownWork++
      if(current.historyIncomplete)undated++
      if(current.eligible==='eligible'){eligible++;eligibleRows.push(row)}
      else if(current.eligible==='incomplete')incomplete++
      else insufficient++
    }
    for(const s of signals)counts[s]++
    for(const [i,s] of signals.entries())for(const other of signals.slice(i+1)){
      const key=[s,other].sort().join('+')
      cooccurrence[key]=(cooccurrence[key]??0)+1
    }
    if(!signals.length)continue
    signaled++
    const later=outcome(row,timeline,v2,restrictRoute)
    outcomes[later.state]++
    if(signals.includes(name)){triggered.push(row);targetOutcomes[later.state]++;followupStops[later.stop]=(followupStops[later.stop]??0)+1}
  }
  const target={triggers:triggered.length,rateOfAll:pct(triggered.length,rows.length),...targetOutcomes,followupStops,
    recoveryRateAmongFollowed:pct(targetOutcomes.resumedWithoutRotation,triggered.length-targetOutcomes.noLaterComparableObservation),cost:costs(triggered)}
  if(v2)return {samples:rows.length,signaled,counts,cooccurrence,...outcomes,target:{...target,rateOfEligible:pct(triggered.length,eligible)},
    eligible,incomplete,insufficient,decisionGoals,intervals,metricCompleteness,samplesWithUnknownGoalCharges:withUnknownCharges,
    samplesWithUnknownWorkEvents:withUnknownWork,samplesWithIncompletePrefixHistory:undated,eligibleCost:costs(eligibleRows)}
  return {samples:rows.length,signaled,counts,cooccurrence,...outcomes,target,
    samplesWithWireOut:rows.filter(s=>s.wireOut!==null).length,samplesWithCache:rows.filter(s=>s.cached!==null).length}
}
export function summarizeFreshnessComparison(samples,population=samples){
  const physical=rows=>rows.filter(r=>!meta.get(r)?.auxiliary)
  const main=physical(samples)
  const comparable=main.filter(s=>s.v2.eligible==='eligible')
  const v1=comparable.filter(s=>s.signals.includes(v1Target)).length,v2=comparable.filter(s=>s.v2.outputWithoutWorkProgress).length
  const both=comparable.filter(s=>s.signals.includes(v1Target)&&s.v2.outputWithoutWorkProgress).length
  return {samples:samples.length,v1:signalSummary(samples,population,false),v2:{...signalSummary(main,samples===population?main:physical(population),true),
    auxiliaryExcluded:samples.length-main.length},comparable:{samples:comparable.length,v1Triggers:v1,v2Triggers:v2,both,
    v1Only:v1-both,v2Only:v2-both,neither:comparable.length-v1-v2+both,v1Rate:pct(v1,comparable.length),v2Rate:pct(v2,comparable.length)},cost:costs(samples)}
}

function historicalPrefix(task,decision,scope,damagedJournal){
  const rt=task.runtime,at=Date.parse(decision.start),w=decision.window,goal=scope.goal
  const before=(items,end)=>items.filter(x=>Date.parse(x[end])<at)
  const jobs=before(rt.jobs,'end'),ops=before(rt.toolOperations??[],'ended'),charges=before(rt.charges,'end').filter(x=>x.id!==decision.id)
  const accepted=rt.accepted&&jobs.some(j=>j.id===rt.accepted.job)?rt.accepted:undefined
  const near=(value)=>{const ms=Date.parse(value);return !Number.isFinite(ms)||ms<=at}
  const uncertainEnd=(end,start)=>Date.parse(end)===at||!Number.isFinite(Date.parse(end))&&near(start)
  const history=rt.loop?.history??[],anchored=history[0]?.from===null&&history.every(h=>h.taskId===task.id&&h.agentId===task.agentId&&Number.isFinite(Date.parse(h.time)))
  // A complete Host transition journal bounds the first possible verification without backdating final PASS fields.
  const unverifiableConditions=anchored?history.some(h=>h.goal===goal&&h.to==='VERIFYING'&&near(h.time)):
    rt.loop?.contract?.goal===goal&&rt.loop?.verification?.conditions?.some(c=>c.status==='PASS')===true
  const historyIncomplete=damagedJournal||!Number.isFinite(at)||
    rt.charges.some(c=>c.id!==decision.id&&c.window===w&&c.actor==='main'&&!c.attempt?.auxiliary&&c.state==='observed'&&uncertainEnd(c.end,c.start))||
    rt.jobs.some(j=>j.window===w&&j.goal===goal&&j.status!=='running'&&uncertainEnd(j.end,j.start))||
    (rt.toolOperations??[]).some(o=>o.goal===goal&&(o.originWindow??o.calls[0]?.window)===w&&['CONFIRMED','FAILED','REJECTED','UNKNOWN'].includes(o.phase)&&uncertainEnd(o.ended,o.created))||
    rt.operations.some(o=>o.status==='confirmed'&&near(o.created))||
    rt.workers.some(worker=>worker.goal===goal&&worker.merged&&near(worker.end??worker.start))||
    unverifiableConditions||
    (!accepted&&jobs.some(j=>j.actor==='main'&&j.goal===goal&&j.status==='succeeded'&&isCheck(j.command)&&j.after&&j.before?.digest===j.after.digest))
  return {prefixTask:{...task,runtime:{...rt,jobs,charges,toolOperations:ops,accepted,operations:[],workers:[],loop:undefined}},historyIncomplete}
}
export function createFreshnessReplay(){
  const samples=[],seen=new Set(),tasks=new Set(),windows=new Set()
  let archives=0,duplicateRequests=0
  return {
    addTask(task,onSample){
      const rt=task.runtime,identifyCharge=chargeGoalResolver(task),previous=new Map()
      const damagedJournal=!!rt.mutationHistory&&!mutationHistoryComplete(rt)
      let previousMain=null
      const decisions=rt.charges.filter(c=>c.actor==='main'&&c.decision).sort((a,b)=>a.start.localeCompare(b.start))
      archives++
      for(const charge of decisions){
        // Preserve the original Stage 2 v1 population, ordering, prefix predicate and final-goal convention exactly.
        const ended=items=>items.filter(x=>x.end&&x.end<=charge.start)
        const jobs=ended(rt.jobs),charges=ended(rt.charges).filter(x=>x.id!==charge.id)
        const ops=(rt.toolOperations??[]).filter(o=>o.ended&&o.ended<=charge.start)
        const accepted=rt.accepted&&jobs.some(j=>j.id===rt.accepted.job)?rt.accepted:undefined
        const observed={...rt,jobs,charges,toolOperations:ops,operations:[],workers:[],loop:undefined,accepted}
        const id=identifyCharge(charge),prefix=historicalPrefix(task,charge,id,damagedJournal)
        const row=freshnessSample({...task,runtime:observed},charge.window,charge.decision,charge.start,previous.get(charge.window),
          {decisionGoal:id,identifyCharge,previousV2:previousMain,...prefix})
        previous.set(charge.window,row)
        if(!charge.attempt?.auxiliary)previousMain=row
        const key=JSON.stringify([task.id,charge.id])
        if(seen.has(key)){duplicateRequests++;continue}
        const wire=charge.attempt?.wire
        meta.set(row,{auxiliary:charge.attempt?.auxiliary===true,route:wire?.provider&&wire.model?JSON.stringify([wire.provider,wire.model,charge.attempt?.prefixTelemetry?.protocol??null]):null,
          requestEstimate:charge.state==='observed'&&charge.attempt?.costStatus!=='unknown'&&charge.attempt?.usageStatus!=='unknown'?charge.estimatedNano:null})
        seen.add(key);tasks.add(task.id);windows.add(JSON.stringify([task.id,charge.window]))
        samples.push(row);onSample?.(row,charge)
      }
    },
    summary(){return {archives,tasks:tasks.size,windows:windows.size,duplicateRequests,...summarizeFreshnessComparison(samples)}}
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const args=process.argv.slice(2),paths=args.length===1&&args[0]==='--stdin'?JSON.parse(readFileSync(0,'utf8').replace(/^\uFEFF/u,'')):args
    if(!Array.isArray(paths)||!paths.length||!paths.every(p=>typeof p==='string'&&p))throw Error()
    const replay=createFreshnessReplay()
    for(const path of paths)replay.addTask(JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/u,'')))
    process.stdout.write(JSON.stringify(replay.summary(),null,2)+'\n')
  }catch{process.stderr.write('Offline freshness replay could not read an input archive.\n');process.exitCode=1}
}

