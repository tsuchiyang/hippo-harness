import {digest,isCheck,localPath,namedConditions,stamp,type Job,type Worker} from './continuity.ts'
import type {Task} from './state.ts'
import type {ToolOperation} from './tool-contract.ts'
import {assessCheck,latestChecks,refusedShellChecks,unresolvedCheck,type CheckObservation,type CheckState as State} from './check-observations.ts'
import {nodePatchChecks} from './node-patch-coverage.ts'
export type {CheckObservation} from './check-observations.ts'

export interface ClaimRelation {key:string; state:State|'covered'|'uncovered'; evidence:string[]; scope:string; revision?:string}
export interface HandoffProof {
  version:1; goal:number; requested:boolean; checks:CheckObservation[]; claims:ClaimRelation[]; complete:boolean
}
interface Input {target:string;changed_files:string[];constraints:string[];unresolved:string[];evidence_refs:string[]}
const sha=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{64}$/u.test(s)

/** An empty list denotes a non-file operation. An unknown write scope must remain unresolved. */
function writtenPaths(op:ToolOperation,jobs:Map<string,Job>):string[]|undefined {
  if(op.capability==='file.patch'){
    try{
      const paths:unknown=JSON.parse(op.target)
      if(Array.isArray(paths)&&paths.length&&paths.every(p=>typeof p==='string'&&p.length))return paths
    }catch{ /* Older receipts can lack the native parser's target list. */ }
    return
  }
  if(op.capability==='hippo_stage_file'&&op.target==='hippo_stage_file'){
    // Older stage operations stored the tool name as target. Only trust an intact Host result for that operation.
    const j=jobs.get(op.id)
    if(j?.name==='hippo_stage_file'&&j.goal===op.goal&&j.output&&digest(j.output)===j.resultDigest){
      try{
        const result=JSON.parse(j.output)
        if(result?.state==='awaiting-validation'&&typeof result.path==='string'&&result.path)return [result.path]
      }catch{ /* The bounded job excerpt may be incomplete. */ }
    }
    return
  }
  if(['file.edit','file.write','hippo_stage_file'].includes(op.capability))return op.target?[op.target]:undefined
  return []
}

function mergedPaths(worker:Worker|undefined){
  const paths=worker?.mergedFiles
  if(worker?.merged===true&&Array.isArray(paths)&&Array.isArray(worker.files)&&worker.files.length&&paths.every(p=>typeof p==='string'&&worker.files!.includes(p)))return paths
}
/** Main-workspace writes include shared and unidentified actors. Only assigned file workers have a private cwd. */
export function projectWriteScope(task:Task){
  const rt=task.runtime,goal=rt?.goal,workers=(rt?.workers??[]).filter(w=>w.goal===goal)
  const privateWorkers=workers.filter(w=>Array.isArray(w.files)&&w.files.length)
  const isolated=new Set(privateWorkers.map(w=>w.id)),draftWindows=new Set(privateWorkers.map(w=>w.window).filter(Boolean))
  const privateActor=(actor:string|undefined,window:string|undefined)=>!!actor&&(isolated.has(actor)||actor.startsWith('native:')&&!!window&&draftWindows.has(window))
  const jobs=new Map((rt?.jobs??[]).map(j=>[j.id,j])),paths=new Set<string>(),missing=new Map<string,string>(),represented=new Set<string>()
  const privateFile=(op:ToolOperation)=>privateActor(op.actor,op.calls?.[0]?.window)&&['file.patch','file.edit','file.write'].includes(op.capability)
  for(const j of jobs.values()){
    if(j.goal===goal&&!privateActor(j.actor,j.window)&&j.path&&['edit','write'].includes(j.name)&&j.status!=='failed'&&j.status!=='canceled')paths.add(j.path)
  }
  for(const op of rt?.toolOperations??[]){
    if(op.goal!==goal||op.phase!=='CONFIRMED'||op.effect==='read-only'||privateFile(op))continue
    if(op.capability==='hippo_integrate'){
      let worker=workers.find(w=>w.id===op.target)
      // Historical aliases may still have an intact Host job result naming the actual worker.
      const j=jobs.get(op.id)
      if(!worker&&/^W[1-9]\d*$/u.test(op.target)&&j?.name==='hippo_integrate'&&j.goal===goal&&j.status==='succeeded'&&j.output&&digest(j.output)===j.resultDigest){
        try{const returned=JSON.parse(j.output);worker=workers.find(w=>w.id===returned?.worker)}catch{/* Truncated older results cannot bind an alias. */}
      }
      if(worker)represented.add(worker.id)
      if(worker?.mergePending?.length)missing.set(op.id,'worker integration has unconfirmed file writes')
      else if(!mergedPaths(worker))missing.set(op.id,'worker integration with no recorded change set')
      continue
    }
    const written=writtenPaths(op,jobs)
    if(written)for(const path of written)paths.add(path)
    else missing.set(op.id,'file write with no recorded path')
  }
  for(const worker of workers.filter(w=>w.merged||w.mergePending?.length)){
    const actual=mergedPaths(worker)
    if(actual)for(const path of actual)paths.add(path)
    if(!represented.has(worker.id)){
      if(worker.mergePending?.length)missing.set(worker.id,'worker integration has unconfirmed file writes')
      else if(!actual)missing.set(worker.id,'worker integration with no recorded change set')
    }
  }
  return {paths:[...paths],missing,privateFile}
}

/** Host-checked propositions. A file identity is narrower than a claim about its behavior. */
export function assessHandoff(task:Task,input:Input,cwd:string|undefined,requested:boolean,home?:string):HandoffProof {
  const rt=task.runtime, goal=rt?.goal??0,contract=rt?.loop?.contract, jobs=rt?.jobs??[]
  const snapshots=new Map<string,ReturnType<typeof stamp>>()
  const byId=new Map(jobs.map(j=>[j.id,j]))
  const refs=new Set(input.evidence_refs), selected=[...refs].map(id=>byId.get(id))
  const observations=new Map<string,CheckObservation>()
  const refused=refusedShellChecks(rt?.toolOperations)
  function observe(id:string){
    const existing=observations.get(id)
    if(existing)return existing
    const result=assessCheck(byId.get(id),id,goal,cwd,snapshots,refused)
    observations.set(id,result)
    return result
  }
  for(const id of refs)observe(id)
  const claims:ClaimRelation[]=[]
  const record=(key:string,state:ClaimRelation['state'],evidence:string[],scope:string,revision?:string)=>claims.push({key,state,evidence,scope,...(revision?{revision}:{})})
  const declared=new Set([...Object.keys(contract?.preserved??{}),...(contract?.artifacts??[]).map(a=>a.path)])
  const legal=[...declared].filter(p=>cwd&&localPath(cwd,p)===p)
  const current=cwd&&legal.length?namedConditions(cwd,legal):undefined
  function fileClaim(path:string,expected:string|undefined,key:string){
    if(!expected||!sha(expected)||!current||!legal.includes(path)){record(key,'not_run',[],'immutable file bytes');return}
    const observed=selected.filter((j):j is Job=>!!j&&j.actor==='main'&&j.goal===goal&&isCheck(j.command)&&
      j.status==='succeeded'&&(j.processExitCode===undefined||j.processExitCode===0)&&sha(j.resultDigest)&&!!j.end&&j.before?.files[path]===expected&&j.after?.files[path]===expected&&
      j.before.environment===j.after.environment)
    const matches=observed.filter(j=>j.after?.environment===current.environment)
    const state:State=!observed.length?'not_run':matches.length&&current.files[path]===expected?'passed':'stale'
    record(key,state,observed.map(j=>j.id),'immutable file bytes',expected)
  }
  for(const a of contract?.artifacts??[])fileClaim(a.path,a.sha256,'artifact:'+a.path)
  for(const [p,value] of Object.entries(contract?.preserved??{}))fileClaim(p,value,'preserve:'+p)
  const writes=projectWriteScope(task)
  for(const [id,reason] of writes.missing)record('file-scope:'+id,'inconclusive',[id],reason)
  const changed=[...new Set([...input.changed_files,...writes.paths])].filter(p=>!declared.has(p))
  const coverage=nodePatchChecks(task,cwd,home,changed)
  for(const job of selected){
    if(!job)continue
    const check=observations.get(job.id)!
    if(check.state==='passed'){
      const report=coverage(job)
      if(report)check.patchCoverage=report
    }
  }
  for(const path of changed){
    const matches=[...observations.values()].flatMap(c=>c.patchCoverage?.assurance==='isolated'
      ?c.patchCoverage.files.filter(f=>f.path===path).map(f=>({check:c,file:f})):[])
    const best=matches.sort((a,b)=>b.file.coveredLines-a.file.coveredLines)[0]
    if(!best){record('file:'+path,'not_run',[],'unbound change');continue}
    const {file,check}=best
    record('file:'+path,file.coveredLines===file.changedLines?'covered':'uncovered',[check.evidence],
      'executed '+file.coveredLines+'/'+file.changedLines+' changed JavaScript lines',file.source)
  }
  if(contract?.test){
    const candidates=latestChecks(jobs,goal,contract.test)
    if(contract.test==='*'&&candidates.length){
      const required=candidates.map(j=>observe(j.id))
      const state=unresolvedCheck(required)?.state
        ??(required.some(c=>refs.has(c.evidence))?'passed':'inconclusive')
      const revision=required.length===1?required[0]!.revision:digest(JSON.stringify(required.map(c=>[c.command,c.evidence,c.revision])))
      record('tests',state,required.map(c=>c.evidence),required.map(c=>c.command).join('\n'),revision)
    }else{
      const latest=candidates.at(-1),check=latest&&observations.get(latest.id)
      record('tests',check?.state??'not_run',check?[check.evidence]:[],latest?.command??contract.test,check?.revision)
    }
  }
  if(contract?.review)record('review','not_run',[],'human review')
  if(contract?.exact)record('value','not_run',[],'answer and source field require delivery verification')
  if((rt?.operations??[]).some(o=>o.status==='issued'||o.status==='unknown')||(rt?.toolOperations??[]).some(o=>o.phase==='UNKNOWN'&&o.effect!=='read-only'&&!writes.privateFile(o)))record('effects','inconclusive',[],'external effects remain unresolved')
  for(const text of [...input.unresolved,...input.constraints])record('uncovered:'+digest(text).slice(0,12),'inconclusive',[],text)
  // "acceptance" explicitly denotes only the enumerated formal contract. Free-text targets remain claims.
  if(input.target!=='acceptance'&&!claims.some(c=>input.target===c.key))record('target','inconclusive',[],input.target)
  const checks=[...observations.values()]
  const complete=Boolean(requested&&contract?.goal===goal&&claims.length&&refs.size&&checks.every(c=>c.state!=='not_run'&&c.state!=='inconclusive')&&claims.every(c=>c.state==='passed'))
  return {version:1,requested,goal,checks,claims,complete}
}
