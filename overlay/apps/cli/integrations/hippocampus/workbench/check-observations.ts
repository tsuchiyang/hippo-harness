import {isCheck,stamp,type Job} from './continuity.ts'
import type {PatchCoverage} from './node-patch-coverage.ts'
import type {ToolOperation} from './tool-contract.ts'

export type CheckState='passed'|'failed'|'not_run'|'stale'|'inconclusive'
export interface CheckObservation {
  evidence:string; state:CheckState; command?:string|undefined; outcome?:Job['status']; actor?:string
  at?:string|undefined; environment?:string|undefined; revision?:string|undefined; resultDigest?:string|undefined
  processExitCode?:number
  notRunReason?:'workspace-access'
  patchCoverage?:PatchCoverage
}

const sha=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{64}$/u.test(s)

/** Only the native admission boundary records that Windows refused setup before the process existed. */
export function refusedShellChecks(operations:readonly ToolOperation[]|undefined){
  const result=new Map<string,number>()
  for(const op of operations??[]){
    if(op.actor==='main' && op.capability==='shell' && op.phase==='REJECTED' && op.decision==='DENY' &&
      op.reason==='SANDBOX_REFUSED_BEFORE_PROCESS' && op.ended && sha(op.receiptDigest) && op.processExitCode===undefined)
      result.set(op.id,op.goal)
  }
  return result
}

/** Keep the latest invocation in each command scope, ordered by journal position. */
export function latestChecks(jobs:Job[],goal:number,test:string){
  const runs=new Map<string,Job>()
  for(const job of jobs){
    if(job.goal!==goal||job.actor!=='main'||!job.command||!isCheck(job.command)||(test!=='*'&&job.command!==test))continue
    const command=job.command.trim().replace(/[ \t]+/gu,' ')
    runs.delete(command)
    runs.set(command,job)
  }
  return [...runs.values()]
}

export function unresolvedCheck(checks:CheckObservation[]){
  return checks.find(c=>c.state==='failed')??checks.find(c=>c.state==='stale')??checks.find(c=>c.state!=='passed')
}

export function assessCheck(job:Job|undefined,id:string,goal:number,cwd:string|undefined,snapshots:Map<string,ReturnType<typeof stamp>>,refused:ReadonlyMap<string,number>):CheckObservation {
  if(!job)return {evidence:id,state:'not_run'}
  const result:CheckObservation={evidence:id,state:'inconclusive',command:job.command,outcome:job.status,actor:job.actor,
    at:job.end,environment:job.after?.environment,revision:job.after?.digest,resultDigest:job.resultDigest,...(job.processExitCode===undefined?{}:{processExitCode:job.processExitCode})}
  if(job.actor!=='main'||!isCheck(job.command)||!job.end||!sha(job.resultDigest))return result
  if(job.status==='failed' && job.processExitCode===undefined && refused.get(id)===job.goal)
    return {...result,state:'not_run',notRunReason:'workspace-access'}
  if(job.status==='failed'||job.processExitCode!==undefined&&job.processExitCode!==0)return {...result,state:'failed'}
  if(job.goal!==goal)return {...result,state:'stale'}
  const {before,after}=job
  if(!cwd||job.status!=='succeeded'||!before||!after||before.digest!==after.digest||before.environment!==after.environment||
    !sha(after.digest)||!sha(after.environment)||!after.coverage||after.coverage.startsWith('bounded'))return result
  const paths=Object.keys(after.files).sort(), key=JSON.stringify(paths)
  let current=snapshots.get(key)
  if(!current){current=stamp(cwd,paths);snapshots.set(key,current)}
  if(current.coverage?.startsWith('bounded'))return result
  return {...result,state:current.digest===after.digest&&current.environment===after.environment?'passed':'stale'}
}
