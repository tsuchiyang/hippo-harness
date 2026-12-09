import {closeSync, constants, fstatSync, lstatSync, openSync, readSync} from 'node:fs'
import {join} from 'node:path'
import {hasSecrets, projectName} from './composition-files.ts'
import {digest, isCheck, localPath} from './continuity.ts'
import {object} from './model-route.ts'
import {executionDirectory} from './peer-workspace.ts'
import type {Store, Task, TaskId} from './state.ts'
import {safeFileTarget} from './tool-admission.ts'
import {projectFileDigest, readToolReceipt, type ToolOperation} from './tool-contract.ts'
import type {CognitionManager} from './cognition-manager.ts'
import type {AdoptedBaseline} from './window-snapshot.ts'
import type {GenerateOptions} from '@deepseek-ai/dsh-llm'
import {WindowWireHistory} from './wire-telemetry.ts'

export interface TurnObservationDelta {
  turn:number; deltaFiles:number; deltaLines:number; deltaGrepFiles:number; deltaChecks:number
  emptySearches:number; tierACoveredBefore:number; tierACoveredAfter:number; tierATotal:number
}
export interface ObservationSummary {
  readTurns:number; totalFilesRead:number; outlinedFiles:number; totalUniqueLines:number; totalChecksRun:number
  frontierCoverage:number|undefined; tierAFullReadCoverage:number|undefined
  unreadTierA:string[]; recentDeltas:TurnObservationDelta[]
}
export type ObservationState='EXPLORING'|'PROGRESSING'|'STUCK'|'SATURATED'
export interface ObservationDecision { state:ObservationState; advisory?:string }

export interface CommittedAttemptRecord {
  readonly attemptGroupKey:string
  readonly committedTailIdentity:string
  readonly decision:Readonly<ObservationDecision>
  readonly advisoryPaths?:readonly string[]
}
export interface StepProjection {
  readonly attemptGroupKey:string
  readonly projectionRevision:number
  readonly factsRevision:number
  readonly envelopeSyncWorkingBytes:number
}
type CommitResult = {status:'committed'|'reused';decision:ObservationDecision}
  | {status:'mismatch';code:'ATTEMPT_PROJECTION_MISMATCH';decision:ObservationDecision}

/** The native step is the identity. Different tails for one step are observations of a retry. */
export function attemptGroupKey(windowId:string,generation:number,turn:number,step:number) {
  return JSON.stringify([windowId,generation,turn,step])
}
export function observationTailIdentity(messages:GenerateOptions['messages']) {
  const tail=messages.at(-1)
  return digest(JSON.stringify([messages.length,tail?.role,tail?.id,tail?.role==='tool'?tail.toolCallId:undefined,tail?.content]))
}

/** Owned by one native window, including its prepared calls and their late retries. */
export class WindowRuntimeContext {
  readonly wireHistory=new WindowWireHistory()
  markActivated(){if(!this.closed)this.wireHistory.markActivated()}
  readonly observationLedger=new ObservationLedger(key=>this.peek(key))
  readonly committedAttempts=new Map<string,CommittedAttemptRecord>()
  readonly stepProjections=new Map<string,StepProjection>()
  readonly adoptedBaselines=new Map<string,AdoptedBaseline>()
  closedReads?:{session:string;goal:number|undefined;receipts:ReturnType<CognitionManager['closedToolProjection']>}
  rotationTail?():string
  private readonly committing=new Set<string>()
  private requestSteps=new WeakMap<object,string|null>()
  private closed=false
  private host?:{store:Store;taskId:TaskId;home:string}
  constructor(readonly windowId:string,readonly generation:number) {}
  attach(store:Store,taskId:TaskId,home:string){this.host={store,taskId,home}}
  bind(request:Readonly<GenerateOptions>,turn:number,step:number) {
    const bound=this.requestSteps.get(request)
    if(bound)return bound
    const key=attemptGroupKey(this.windowId,this.generation,turn,step)
    this.requestSteps.set(request,key)
    const previous=this.requestSteps.get(request.messages)
    this.requestSteps.set(request.messages,previous===undefined||previous===key?key:null)
    return key
  }
  keyFor(request:Readonly<GenerateOptions>) {return this.requestSteps.get(request)??this.requestSteps.get(request.messages)}
  observeRequest(request:Readonly<GenerateOptions>,key:string,wireBytes?:number) {
    const host=this.host
    if(!host||this.closed||request.purpose||String(request.sessionId)!==this.windowId)return
    const task=host.store.task(host.taskId),rt=task.runtime
    if(!rt||task.compose?.surface==='chat'||task.compose?.handoffReadOnly||!actorFor(task,this.windowId,rt.goal))return
    const tail=observationTailIdentity(request.messages)
    const previous=this.stepProjections.get(key)
    return this.commitTurn(key,tail,()=>this.observationLedger.observe(host.store,task.id,this.windowId,rt.goal,host.home,tail),
      {factsRevision:task.revision??0,envelopeSyncWorkingBytes:wireBytes??previous?.envelopeSyncWorkingBytes??0},
      code=>host.store.change(task.id,'observation.projection-mismatch',JSON.stringify({code,attemptGroupKey:key,tailIdentity:tail}),()=>{}))
  }
  peek(key:string) {return this.committedAttempts.get(key)}
  commitTurn(key:string,tail:string,sample:()=>ObservationDecision,projection:{factsRevision:number;envelopeSyncWorkingBytes:number},
    mismatch?:(code:'ATTEMPT_PROJECTION_MISMATCH')=>void):CommitResult {
    if(this.closed)throw Error('WINDOW_RETIRED')
    const prior=this.peek(key),previousProjection=this.stepProjections.get(key)
    const different=prior!==undefined&&prior.committedTailIdentity!==tail
    // Sampling and committing are synchronous. Reentry must never sample the same receipts twice.
    if(this.committing.has(key))throw Error('OBSERVATION_COMMIT_IN_PROGRESS')
    if(!prior){
      this.committing.add(key)
      try{
        const decision=Object.freeze({...sample()})
        const paths=decision.advisory?this.observationLedger.summary.unreadTierA.filter(path=>decision.advisory!.includes(path)):[]
        this.committedAttempts.set(key,Object.freeze({attemptGroupKey:key,committedTailIdentity:tail,decision,
          ...(paths.length?{advisoryPaths:Object.freeze(paths)}:{})}))
      }finally{this.committing.delete(key)}
    }
    this.stepProjections.delete(key)
    this.stepProjections.set(key,Object.freeze({attemptGroupKey:key,projectionRevision:(previousProjection?.projectionRevision??0)+Number(different),...projection}))
    if(this.stepProjections.size>4)this.stepProjections.delete(this.stepProjections.keys().next().value!)
    const decision=this.peek(key)!.decision
    if(different){mismatch?.('ATTEMPT_PROJECTION_MISMATCH');return {status:'mismatch',code:'ATTEMPT_PROJECTION_MISMATCH',decision}}
    return {status:prior?'reused':'committed',decision}
  }
  metrics(){
    let estimatedBytes=0
    for(const record of this.committedAttempts.values())estimatedBytes+=Buffer.byteLength(JSON.stringify(record))
    return {committedAttemptCount:this.committedAttempts.size,estimatedCommittedAttemptBytes:estimatedBytes,stepProjectionCount:this.stepProjections.size}
  }
  close() {
    this.closed=true
    this.wireHistory.close()
    const map=this.host&&frontiers.get(this.host.store)
    if(map&&this.host)for(const [key,frontier] of map)if(frontier.task===this.host.taskId&&frontier.window===this.windowId)map.delete(key)
    this.committedAttempts.clear();this.stepProjections.clear();this.adoptedBaselines.clear();this.committing.clear()
    this.requestSteps=new WeakMap();delete this.closedReads;delete this.host;delete this.rotationTail
    this.observationLedger.clear()
  }
}
export function createWindowRuntimeContext(windowId:string,generation:number) {return new WindowRuntimeContext(windowId,generation)}

function actorFor(task:Task,window:string,goal:number) {
  const rt=task.runtime
  if(!window||!rt||rt.goal!==goal||task.state!=='working'||task.compose?.surface==='chat'||task.compose?.handoffReadOnly)return
  const loop=rt.loop
  if(loop?loop.owner&&loop.agentId===task.agentId&&loop.window===window&&loop.contract.goal===goal:
    task.childId===window&&rt.windows.at(-1)?.id===window)return 'main'
  return rt.workers.find(w=>w.window===window&&w.goal===goal&&w.status==='working')?.id
}
function allowedPath(store:Store,path:string) {
  return projectName(path)&&!/[\u2028\u2029]/u.test(path)&&!hasSecrets(path)&&store.trust.decision({category:'file',action:'read',risk:'read',path}).allowed
}
const pathKey=(path:string)=>process.platform==='win32'?path.toLowerCase():path
interface Frontier { task:TaskId; window:string; goal:number; owner:string; actor:string; paths:Map<string,string> }
const frontiers=new WeakMap<Store,Map<string,Frontier>>()
const slot=(task:TaskId,actor:string)=>JSON.stringify([task,actor])

/** The tool publishes only its returned Tier-A paths. A late result cannot replace a live window's frontier. */
export function registerObservationFrontier(store:Store,task:TaskId,window:string,goal:number,tierA:readonly string[]):void {
  const row=store.task(task),actor=actorFor(row,window,goal)
  if(!actor)return
  let map=frontiers.get(store)
  if(!map){map=new Map();frontiers.set(store,map)}
  // Retain up to a small batch of retired tasks between sweeps. Active windows keep their original ranking.
  if(map.size>=64)for(const [id,f] of map){
    const t=store.task(f.task)
    if(t.agentId!==f.owner||actorFor(t,f.window,f.goal)!==f.actor)map.delete(id)
  }
  const key=slot(task,actor)
  let f=map.get(key)
  if(!f||f.window!==window||f.goal!==goal||f.owner!==row.agentId) {
    f={task,window,goal,owner:row.agentId,actor,paths:new Map()};map.set(key,f)
  }
  for(const path of tierA) {
    if(f.paths.size===16)break
    if(!f.paths.has(pathKey(path))&&allowedPath(store,path))f.paths.set(pathKey(path),path)
  }
}

const positive=(d:TurnObservationDelta)=>d.deltaFiles>0||d.deltaLines>=40||d.deltaGrepFiles>0||d.deltaChecks>0||d.tierACoveredAfter>d.tierACoveredBefore
const quiet=(coverage?:number):ObservationDecision=>({state:(coverage??0)>=0.5?'PROGRESSING':'EXPLORING'})

/** Advisory only. No tool choice, stop condition, admission decision or prefix is part of this interface. */
export function evaluateObservation(summary:ObservationSummary,delta:TurnObservationDelta,hadRead=true,wrote=false):ObservationDecision {
  const coverage=summary.frontierCoverage,progress=positive(delta)
  if(wrote||delta.deltaChecks||!hadRead||summary.readTurns<2)return quiet(coverage)
  const consecutiveEmpty=summary.recentDeltas.slice(-2)
  const stalled=coverage===undefined
    ?consecutiveEmpty.length===2&&consecutiveEmpty.every(d=>d.emptySearches>0&&!positive(d))
    :coverage<0.5&&summary.unreadTierA.length>0&&(!progress||delta.emptySearches>0&&delta.deltaFiles===0)
  if(stalled) {
    const start='[Hippo Obs · PIVOT] Last turn added +'+delta.deltaFiles+' files, +'+delta.deltaChecks+' checks. Try a different query'
    let advisory=start+'.'
    const paths:string[]=[]
    for(const path of summary.unreadTierA.slice(0,2)) {
      const candidate=start+' or inspect unread Tier-A: '+[...paths,path].join(', ')+'. Verify before editing.'
      if(Buffer.byteLength(candidate)<=240){advisory=candidate;paths.push(path)}
    }
    return {state:'STUCK',advisory}
  }
  if(coverage!==undefined&&coverage>=0.5&&summary.readTurns>=3&&!progress) {
    const facts=summary.totalFilesRead+' files, '+summary.totalUniqueLines+' lines, '+summary.totalChecksRun+' checks. Tier-A '+Math.round(coverage*100)+'% exposed.'
    return {state:'SATURATED',advisory:'[Hippo Obs · CONVERGENCE] '+facts+' Act or deliver if evidence is sufficient, or name the unresolved question before reading more.'}
  }
  return quiet(coverage)
}

type Range=[number,number]
const length=([lo,hi]:Range)=>hi-lo+1
/** Keep a sorted union of inclusive intervals, without allocating one entry per line in the file. */
function addRange(ranges:Range[],lo:number,hi:number) {
  let i=0
  while(i<ranges.length&&ranges[i]![1]<lo-1)i++
  let end=i,prior=0
  while(end<ranges.length&&ranges[end]![0]<=hi+1) {
    const range=ranges[end++]!
    lo=Math.min(lo,range[0]);hi=Math.max(hi,range[1]);prior+=length(range)
  }
  ranges.splice(i,end-i,[lo,hi])
  return hi-lo+1-prior
}
interface ReadVersion { total:number; count:number; ranges:Range[]; full:Range[] }
type Receipt=ReturnType<typeof readToolReceipt>
function receipt(home:string,op:ToolOperation) {
  try{
    const r=readToolReceipt(home,op)
    if(typeof r?.isError==='boolean'&&Array.isArray(r.content)&&r.content.every(b=>b&&typeof b.type==='string'))return r
  }catch{/* Missing, legacy or malformed receipt. */}
}
const clipped=/\.\.\. \(line truncated to (\d+) chars\)$/u
function originalLines(cwd:string,path:string,sha:string|undefined,offset:number,count:number) {
  if(!safeFileTarget(cwd,path))return
  const fd=openSync(join(cwd,path),constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0))
  try{
    const stat=fstatSync(fd)
    if(!stat.isFile()||stat.nlink!==1||stat.size>16*1024*1024)return
    const raw=Buffer.alloc(stat.size)
    let n=0
    while(n<raw.length) {
      const count=readSync(fd,raw,n,raw.length-n,n)
      if(!count)return
      n+=count
    }
    if(fstatSync(fd).size!==n||digest(raw)!==sha)return
    const text=raw.toString('utf8').replace(/^\uFEFF/u,''),lines:string[]=[]
    let total=0,start=0
    while(start<text.length) {
      const nl=text.indexOf('\n',start),end=nl<0?text.length:nl
      total++
      if(total>=offset&&total-offset<count)lines.push(text.slice(start,end>start&&text[end-1]==='\r'?end-1:end))
      start=end+1
    }
    return {total,lines}
  }finally{closeSync(fd)}
}
function readRange(result:Receipt,op:ToolOperation,cwd:string) {
  if(result.isError||op.reason==='NATIVE_READ_MATCHED_MEMORY'||!result.content.some(b=>b.type==='text'&&b.text))return
  const v=object(result.value)
  if(!v||typeof v.path!=='string'||pathKey(localPath(cwd,v.path)??'')!==pathKey(op.target)||typeof v.offset!=='number'||typeof v.totalLines!=='number'||
    !Number.isSafeInteger(v.offset)||v.offset<1||!Number.isSafeInteger(v.totalLines)||v.totalLines<0||!Array.isArray(v.lines))return
  const {offset,totalLines:total,lines}=v
  if(lines.length?offset+lines.length-1>total:offset!==1||total!==0)return
  // Older H3 rows can lack before/after revision verification. Their numbered native text must match today's bytes.
  let original:string[]|undefined
  if(!op.readRevisionVerified) {
    const saved=originalLines(cwd,op.target,op.fileDigest,offset,lines.length)
    if(saved?.total!==total)return
    original=saved.lines
  }
  const full:Range[]=[]
  const rendered:string[]=[]
  for(let i=0;i<lines.length;i++) {
    const line=object(lines[i]),n=offset+i
    if(line?.number!==n||typeof line.text!=='string')return
    if(!op.plainReceipt)rendered.push(n+': '+line.text)
    const cut=clipped.exec(line.text)
    if(original&&original[i]!==line.text&&(!cut||original[i]!.slice(0,Number(cut[1]))!==line.text.slice(0,cut.index)))return
    if(!cut||original?.[i]===line.text) {
      if(full.at(-1)?.[1]===n-1)full.at(-1)![1]=n
      else full.push([n,n])
    }
  }
  // A policy projection can retain the native value but hide its text. Count older or transformed results
  // only when the complete numbered excerpt actually survives in the model-facing read envelope.
  if(!op.plainReceipt) {
    const body='\n<type>file</type>\n<content>\n'+(rendered.length?rendered.join('\n')+'\n\n':'(End of file - total 0 lines)')
    if(!result.content.some(b=>b.type==='text'&&b.text.includes(body)&&b.text.includes('\n</content>')))return
  }
  return {offset,count:lines.length,total,full}
}

/** Only paths displayed in the final, digest-checked receipt count. The native value can also contain spilled matches. */
function searchHits(result:Receipt,grep:boolean):string[]|undefined {
  if(result.isError)return []
  const value=object(result.value),items=grep?value?.matches:value?.paths
  if(!Array.isArray(items))return
  const text=result.content.flatMap(b=>b.type==='text'?[b.text]:[]).join('\n')
  if(!items.length)return text===(grep?'No matches found':'No files found')?[]:undefined
  const lines=text.split(/\r?\n/u)
  if(grep&&!/^Found \d+(?: of \d+)? match(?:es)?$/u.test(lines[0]??''))return
  const shown=new Set(grep?lines.filter((_,i)=>i>0&&lines[i-1]===''&&/^Line \d+: /u.test(lines[i+1]??'')):
    lines.slice(0,lines.indexOf('')<0?lines.length:lines.indexOf('')))
  const paths=new Set<string>()
  for(const item of items) {
    const path=grep?object(item)?.path:item
    if(typeof path==='string'&&shown.has(path))paths.add(path)
  }
  return paths.size?[...paths]:undefined
}

function emptySummary():ObservationSummary {
  return {readTurns:0,totalFilesRead:0,outlinedFiles:0,totalUniqueLines:0,totalChecksRun:0,frontierCoverage:undefined,
    tierAFullReadCoverage:undefined,unreadTierA:[],recentDeltas:[]}
}

class WindowObservations {
  seenOps=new Set<string>()
  checks=new Set<string>()
  searches=new Set<string>()
  outlines=new Set<string>()
  reads=new Map<string,{path:string;versions:Map<string,ReadVersion>}>()
  summary=emptySummary()
  decision:ObservationDecision=quiet()
  requestKey:string|undefined
  streak=0

  recordRead(path:string,sha:string,view:NonNullable<ReturnType<typeof readRange>>,delta:TurnObservationDelta) {
    const key=pathKey(path)
    let file=this.reads.get(key)
    if(!file){file={path,versions:new Map()};this.reads.set(key,file);delta.deltaFiles++}
    let v=file.versions.get(sha)
    if(!v){v={total:view.total,count:0,ranges:[],full:[]};file.versions.set(sha,v)}
    if(view.count) {
      const added=addRange(v.ranges,view.offset,view.offset+view.count-1)
      delta.deltaLines+=added;v.count+=added
    }
    for(const [lo,hi] of view.full)addRange(v.full,lo,hi)
  }
  current(frontier:string[],version:(path:string)=>string|undefined) {
    let files=0,lines=0,full=0
    const exposed=new Set<string>(),frontierKeys=new Set(frontier.map(pathKey))
    for(const [key,file] of this.reads) {
      const sha=version(file.path),v=sha&&file.versions.get(sha)
      if(!v)continue
      files++;lines+=v.count
      if(v.count&&frontierKeys.has(key)) {
        exposed.add(key)
        if(v.full.length===1&&v.full[0]![0]===1&&v.full[0]![1]===v.total)full++
      }
    }
    return {totalFilesRead:files,totalUniqueLines:lines,frontierCoverage:frontier.length?exposed.size/frontier.length:undefined,
      tierAFullReadCoverage:frontier.length?full/frontier.length:undefined,unreadTierA:frontier.filter(path=>!exposed.has(pathKey(path)))}
  }
}

const nativeFs='@deepseek-ai/dsh-tool-fs',nativeSearch=nativeFs+'-search'
/** Owned by one adapter. Store facts can be sampled repeatedly for a provider retry, with no extra observation turn. */
export class ObservationLedger {
  constructor(private readonly committed?:(key:string)=>CommittedAttemptRecord|undefined){}
  private store?:Store
  private scope?:string
  private actor?:string
  private data=new WindowObservations()
  get summary():Readonly<ObservationSummary>{return this.data.summary}
  clear(){this.data=new WindowObservations();delete this.store;delete this.scope;delete this.actor}

  observe(store:Store,task:TaskId,window:string,goal:number,home:string,requestKey?:string):ObservationDecision {
    const row=store.task(task),rt=row.runtime,actor=actorFor(row,window,goal)
    const scope=JSON.stringify([task,row.agentId,window,goal])
    if(!actor||!rt) {
      if(this.store===store&&this.scope===scope){this.data=new WindowObservations();delete this.scope}
      return quiet()
    }
    if(requestKey){
      const prior=this.committed?.(requestKey)
      if(prior){
        if(prior.advisoryPaths?.some(path=>!allowedPath(store,path)))return {state:prior.decision.state}
        return prior.decision
      }
    }
    if(this.store!==store||this.scope!==scope||this.actor!==actor){
      this.data=new WindowObservations();this.store=store;this.scope=scope;this.actor=actor
    }
    const d=this.data,worker=actor==='main'?undefined:rt.workers.find(w=>w.id===actor)
    const cwd=worker?.files?.length?join(home,'tasks',task,'workers',actor,'draft'):executionDirectory(home,row)
    const permissions=new Map<string,boolean>(),versions=new Map<string,string|undefined>()
    const authorized=(path:string)=>{
      if(!permissions.has(path))permissions.set(path,allowedPath(store,path))
      return permissions.get(path)!
    }
    const regular=(path:string)=>{
      try{return authorized(path)&&safeFileTarget(cwd,path)&&lstatSync(join(cwd,path),{throwIfNoEntry:false})?.isFile()===true}
      catch{return false}
    }
    const version=(path:string)=>{
      const key=pathKey(path)
      if(!versions.has(key))versions.set(key,regular(path)?projectFileDigest(cwd,path):undefined)
      return versions.get(key)
    }
    const map=frontiers.get(store),key=slot(task,actor),f=map?.get(key)
    let frontier:string[]=[]
    if(f) {
      if(f.goal===goal&&f.window===window&&f.owner===row.agentId)frontier=[...f.paths.values()].filter(regular)
      else map!.delete(key)
    }
    const before=d.current(frontier,version),prev=d.summary
    const delta:TurnObservationDelta={turn:(prev.recentDeltas.at(-1)?.turn??0)+1,deltaFiles:0,deltaLines:0,deltaGrepFiles:0,deltaChecks:0,
      emptySearches:0,tierATotal:frontier.length,tierACoveredBefore:frontier.length-before.unreadTierA.length,tierACoveredAfter:0}
    let hadRead=false,wrote=false,activity=false
    const owned=(op:ToolOperation)=>op.task===task&&op.owner===row.agentId&&op.agent===(actor==='main'?row.agentId:actor)&&op.actor===actor&&op.goal===goal&&
      op.calls[0]?.session===window&&op.calls[0].window===window
    for(const op of rt.toolOperations??[]) {
      if(!owned(op)||d.seenOps.has(op.id)||!['CONFIRMED','FAILED','REJECTED'].includes(op.phase))continue
      d.seenOps.add(op.id);activity=true
      const confirmed=op.phase==='CONFIRMED'&&!op.resultFailed
      if(op.source===nativeFs&&confirmed&&['file.edit','file.write','file.patch'].includes(op.capability)){wrote=true;continue}
      if(op.effect!=='read-only')continue
      if(op.source==='hippo'&&confirmed&&op.name===op.capability) {
        if(op.name==='hippo_project_map'){hadRead=true;continue}
        if(op.name==='hippo_outline'&&authorized(op.target)){d.outlines.add(pathKey(op.target));hadRead=true}
      }else if(op.source===nativeFs&&op.name==='read'&&op.capability==='file.read'&&confirmed&&op.fileDigest&&version(op.target)===op.fileDigest) {
        const result=receipt(home,op)
        try{
          const view=result&&readRange(result,op,cwd)
          if(view){d.recordRead(op.target,op.fileDigest,view,delta);hadRead=true}
        }catch{/* A concurrent change cannot establish exposure. */}
      }else if(op.source===nativeSearch&&op.capability==='project.search'&&(op.name==='glob'||op.name==='grep')) {
        const result=receipt(home,op),hits=result&&(confirmed||result.isError)?searchHits(result,op.name==='grep'):undefined
        if(!hits)continue
        hadRead=true
        if(!hits.length)delta.emptySearches++
        for(const hit of hits) {
          const path=localPath(cwd,hit)
          if(path&&authorized(path)&&!d.searches.has(pathKey(path))){d.searches.add(pathKey(path));delta.deltaGrepFiles++}
        }
      }
    }
    for(const j of rt.jobs) {
      if(j.window!==window||j.actor!==actor||j.goal!==goal||d.checks.has(j.id)||!isCheck(j.command)||!['failed','succeeded'].includes(j.status))continue
      const op=rt.toolOperations?.find(o=>o.id===j.id)
      if(op&&!owned(op))continue
      d.checks.add(j.id);delta.deltaChecks++;activity=true
    }
    const current=d.current(frontier,version)
    delta.tierACoveredAfter=frontier.length-current.unreadTierA.length
    const summary:ObservationSummary={...current,outlinedFiles:[...d.outlines].filter(authorized).length,totalChecksRun:d.checks.size,
      readTurns:prev.readTurns+Number(hadRead),recentDeltas:activity?[...prev.recentDeltas,delta].slice(-3):prev.recentDeltas}
    d.summary=summary
    if(!activity) {
      // Re-authorize the cached text too. A new owner message, dirty file or revoked path ends the last reminder.
      if(requestKey!==d.requestKey||JSON.stringify(prev)!==JSON.stringify(summary)){d.decision=quiet(summary.frontierCoverage);d.streak=0}
    }else{
      const next=evaluateObservation(summary,delta,hadRead,wrote)
      if(!next.advisory||next.state!==d.decision.state)d.streak=0
      if(next.advisory&&d.streak===2){delete next.advisory;d.streak=0}
      else if(next.advisory)d.streak++
      d.decision=next
    }
    d.requestKey=requestKey
    return d.decision
  }
}
