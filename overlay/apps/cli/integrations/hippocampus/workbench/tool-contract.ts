/** SQLite-owned identity and state for one native tool operation, including aliases created by model retries. */
import {mkdirSync,readFileSync,writeFileSync,renameSync,openSync,closeSync,fsyncSync} from 'node:fs'
import {join} from 'node:path'
import type {ToolExecutionResult} from '@deepseek-ai/dsh-tools'
import {digest,isCheck,localPath,safeText,type Job,type Runtime} from './continuity.ts'
import {readProjectPathDigest} from './task-stage.ts'
import {advanceMutationHistory,canonical} from './window-snapshot.ts'
export {canonical,emptyMutationHistory,mutationHistoryComplete} from './window-snapshot.ts'

export type ToolPhase='PREPARED'|'ADMITTED'|'EXECUTING'|'CONFIRMED'|'FAILED'|'UNKNOWN'|'REJECTED'
export type ToolDecision='ALLOW'|'DENY'|'WAIT_FOR_APPROVAL'|'REUSE_CONFIRMED'|'RECONCILE_UNKNOWN'|'FAIL_CLOSED'
export type SideEffect='read-only'|'idempotent-write'|'non-idempotent-write'|'unknown'
export type MutationLocation='cwd'|'shared-stage'
export interface RecordedMutation {
  location:MutationLocation;path:string;canonicalKey:string;beforeSha:string;afterSha:string
  writeResultDigest?:string;drifted?:boolean;identityChanged?:boolean
}
export interface MutationHistoryWitness {
  operations:{count:number;digest:string}
  jobs:{count:number;digest:string}
}
/** Extend the durable insertion-order witness in the same transaction as the append. */
export function noteHistoryAppend(rt:Runtime,kind:keyof MutationHistoryWitness,id:string) {
  if(rt.mutationHistory)rt.mutationHistory[kind]=advanceMutationHistory(rt.mutationHistory[kind],id)
}
export interface ToolCallIdentity {
  session:string; callSeq?:number; inputDigest?:string; turn:number; step:number; callId:string; rootCallId:string; window:string; generation:number
}
export interface ToolOperation {
  id:string;task:string;agent:string;owner:string;actor:string;goal:number
  calls:ToolCallIdentity[];name:string;source:string;capability:string;target:string;effect:SideEffect
  inputDigest:string;implementation?:string;semantic:string;phase:ToolPhase;decision?:ToolDecision;nativePolicy?:string
  created:string;admitted?:string;executing?:string;ended?:string;reason?:string
  bodyReturned?:boolean;bodyDigest?:string;plainReceipt?:boolean;outputDigest?:string;receiptDigest?:string;fileDigest?:string
  evidence?:string;receiptPath?:string;nativeJob?:string;externalId?:string;idempotencyKey?:string;condition?:string
  approvals?:{id:string;stage:'before-dispatch'|'inside-native';asked:string;outcome?:'allowed'|'rejected'|'interrupted';decided?:string}[]
  previousReceipt?:string;textBytes?:number;resultFailed?:boolean
  readRevisionVerified?:true
  /** Inclusive, fully visible numbered lines of this verified native file version. */
  readCoverage?:[number,number][]
  processExitCode?:number
  originGoal?:number;originWindow?:string;originGeneration?:number;settledDuringDrain?:boolean
  mutationBodyStarted?:boolean;mutationPaths?:RecordedMutation[];mutationSeq?:number;mutationEvidenceSha256?:string
  potentialWorkspaceMutation?:true;workspaceScanComplete?:boolean;workspaceMutationUnknown?:boolean;shellExternalEffectUnknown?:boolean
  workspaceBeforeDigest?:string;workspaceAfterDigest?:string
  recoveredBody?:true
  memoryHandoff?:import('./memory-handoff.ts').MemoryHandoffProgress
}
export const terminalTool=(p:ToolPhase)=>['CONFIRMED','FAILED','UNKNOWN','REJECTED'].includes(p)
export function pendingTools(rt:Runtime,drain=false){
  return (rt.toolOperations??[]).filter(o=>o.phase==='UNKNOWN'&&o.effect!=='read-only'||drain&&!terminalTool(o.phase)).map(o=>o.id)
}
export function jobId(parts:unknown[]){
  const hex=digest(canonical(parts)).slice(0,32)
  return 'job-'+[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-')
}
export function projectFileDigest(cwd:string,target:string){
  const rel=localPath(cwd,target)
  if(!rel)return
  const actual=readProjectPathDigest(cwd,rel)
  return /^[a-f0-9]{64}$/u.test(actual)?actual:undefined
}
/** A failed opaque body remains registered for reconciliation across windows. */
export function isH3ReplayLocked(op:Pick<ToolOperation,'effect'|'phase'|'capability'>,job?:Pick<Job,'command'>){
  if(op.effect==='read-only'||op.phase==='REJECTED')return false
  if(op.phase==='UNKNOWN')return true
  return op.phase==='FAILED'&&op.effect==='unknown'&&!(op.capability==='shell'&&isCheck(job?.command))
}
export function receiptReference(task:string,id:string,hash:string){
  return ['tasks',task,'evidence',digest(id)+'.'+hash+'.tool.json'].join('/')
}
function receiptFile(home:string,task:string,id:string,hash:string){return join(home,receiptReference(task,id,hash))}
export function receiptText(result:ToolExecutionResult) {
  const text=result.content.filter(b=>b.type==='text').map(b=>b.text).join('\n')
  return safeText(text,text.length)
}
export function writeToolReceipt(home:string,task:string,id:string,result:ToolExecutionResult){
  const data=JSON.stringify(result),hash=digest(data),path=receiptFile(home,task,id,hash)
  mkdirSync(join(home,'tasks',task,'evidence'),{recursive:true})
  const tmp=path+'.pending',fd=openSync(tmp,'w',0o600)
  try{writeFileSync(fd,data);fsyncSync(fd)}finally{closeSync(fd)}
  renameSync(tmp,path)
  return hash
}
export function readToolReceipt(home:string,op:Pick<ToolOperation,'task'|'id'|'receiptDigest'>):ToolExecutionResult {
  if(!op.receiptDigest)throw Error('TOOL_RECEIPT_MISSING')
  const bytes=readFileSync(receiptFile(home,op.task,op.id,op.receiptDigest))
  if(!op.receiptDigest||digest(bytes)!==op.receiptDigest)throw Error('TOOL_RECEIPT_MISMATCH')
  return JSON.parse(bytes.toString('utf8'))
}
export function recoverToolOperations(rt:Runtime){
  for(const op of rt.toolOperations??[]){
    if(op.phase==='PREPARED'||op.phase==='ADMITTED'){
      op.phase='REJECTED';op.reason='INTERRUPTED_BEFORE_EXECUTION';op.ended=new Date().toISOString()
    }else if(op.phase==='EXECUTING'){
      op.phase='UNKNOWN';op.reason='INTERRUPTED_DURING_EXECUTION';op.ended=new Date().toISOString()
    }
    for(const a of op.approvals??[])if(!a.outcome){a.outcome='interrupted';a.decided=op.ended??new Date().toISOString()}
    const job=rt.jobs.find(j=>j.id===op.id)
    if(job && job.status==='running'&&(op.phase==='CONFIRMED'||op.phase==='FAILED'||op.phase==='UNKNOWN')){
      job.status=op.phase==='UNKNOWN'?'unknown':op.phase==='FAILED'||op.resultFailed?'failed':'succeeded';job.end=op.ended??new Date().toISOString()
      if(op.outputDigest)job.resultDigest=op.outputDigest
      if(op.textBytes!==undefined)job.resultBytes=op.textBytes
    }
  }
}
