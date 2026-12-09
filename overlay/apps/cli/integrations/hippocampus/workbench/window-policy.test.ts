import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { Charge } from './continuity.ts'
import { localCompletion } from './model-local.ts'
import { decideWindow, forecastWindowRequests, type WindowDecision, type WindowFacts } from './window-policy.ts'
import {estimateBucketedNano,requestEstimate,usageNano} from './model-price.ts'
import type {UsageBucketProvenance,RequestAttempt} from './request-contract.ts'
import {currentVerification,runtime,type Job,type Runtime,type Stamp} from './continuity.ts'
import type {Task} from './state.ts'
import type {CheckObservation} from './check-observations.ts'
import {noteHistoryAppend,type ToolOperation} from './tool-contract.ts'
import {
  admittedToolsDigest,buildWindowSnapshot,circuitFor,contractRevision,deriveProgressDelta,digest,evaluateHardOverflow,
  isRecoverabilityNonDegrading,mutationKey,mutationPaths,projectWireEnvelope,sameCandidateFingerprint,
  type MutationLocation,type ProgressSnapshot,type RecoverabilityFingerprint,type WindowSnapshotFacts,type WindowTrigger,
} from './window-snapshot.ts'

const base: WindowFacts = {
  capacity:1_000_000,capacitySource:'provider',basis:300_000,fixed:6_000,packet:2_000,output:4_096,
  samples:[],recoveryCalls:1,rereadTokens:4000,horizon:3,price:{input:1,cache:0.001,output:4,context:1_000_000,maxOutput:4096},
  checkpoint:true,recoverable:true,busy:false,fragile:false,progress:true,windowId:'owner',workingContextTailBytes:0,
  route:{provider:'http://127.0.0.1:1234/v1/chat/completions',model:'fixture',protocol:'local-chat'},
}
const missing:UsageBucketProvenance={cached:'missing',cacheWrite:'missing',cacheWrite30m:'missing',cacheWrite12h:'missing',reasoning:'missing'}
function charge(input: number, cached?: number, basis=input, predicted=input): Charge {
  const decision: WindowDecision = {...decideWindow({...base,basis,samples:[],progress:false}),input:predicted}
  return {id:'sample',window:'owner',actor:'main',model:'local:1234:fixture',local:true,phase:'execution',state:'observed',start:'',contextBytes:0,
    windowSeq:1,usageProvenance:{...missing,cached:cached===undefined?'missing':'explicit'},
    input,...(cached===undefined ? {} : {cached}),output:240,decision}
}
test('a million-token model chooses different moments for the same 300k context',()=>{
  const cold=decideWindow({...base,samples:[charge(base.basis,0)]})
  const warm=decideWindow({...base,samples:[charge(base.basis,base.basis)]})
  assert.equal(cold.action,'rotate');assert.equal(cold.bestDelay,0);assert.ok(cold.rotateNano! < cold.keepNano!)
  assert.equal(warm.action,'keep');assert.equal(warm.bestDelay,3);assert.ok(warm.keepNano! < warm.rotateNano!)
})
test('observed growth brings a handoff forward while slow growth at the same occupancy can continue',()=>{
  const facts={...base,basis:940_000}
  const fast=decideWindow({...facts,samples:[charge(820_000,820_000),charge(920_000,920_000)]})
  const slow=decideWindow({...facts,samples:[charge(938_000,938_000),charge(939_000,939_000)]})
  assert.equal(fast.input,slow.input);assert.equal(fast.action,'rotate');assert.equal(slow.action,'keep')
})
test('unfinished edits, live jobs, an unsaved checkpoint and an unchanged cursor each keep an affordable request in its window',()=>{
  for(const flags of [{fragile:true},{busy:true},{checkpoint:false},{progress:false},{recoverable:false}])
    assert.equal(decideWindow({...base,samples:[charge(300_000,0)],...flags}).action,'keep')
})
test('hard capacity includes reply reservation and admits equality; it never dispatches an untransferable oversized request',()=>{
  const facts={...base,basis:995_904,checkpoint:false,fragile:true}
  assert.equal(decideWindow(facts).action,'keep')
  assert.equal(decideWindow({...facts,basis:facts.basis+1}).action,'rotate')
  for(const flags of [{recoverable:false},{progress:false},{busy:true},{packet:995_000}])
    assert.equal(decideWindow({...facts,basis:facts.basis+1,...flags}).action,'hold')
  assert.equal(decideWindow({...base,basis:64_000,capacity:32_768}).action,'rotate')
})
test('T-35 the asynchronous tail reserves remaining UTF-8 bytes and 64 workflow tokens independently of observed errors',()=>{
  const text='海马体',bytes=Buffer.byteLength(text,'utf8')
  const withHistory=projectWireEnvelope(text,[90,130])
  assert.equal(withHistory.envelopeSyncWorkingBytes,9)
  assert.equal(withHistory.uncertainty_hist,130)
  const allowance=Math.ceil(Math.max(0,4096-bytes)/4)+64
  assert.equal(withHistory.estimatedAsyncTailAllowance,allowance)
  assert.equal(projectWireEnvelope(text).estimatedAsyncTailAllowance,allowance)
  for(const size of [4096,4097])assert.equal(projectWireEnvelope('x'.repeat(size),[90,130]).estimatedAsyncTailAllowance,64)
})
test('T-35 the approaching warning counts historical uncertainty and tail allowance once each and keeps the window',()=>{
  const samples=[charge(900,900,900,990),charge(940,940,940,1070)]
  const wire=projectWireEnvelope('x'.repeat(4096),[90,130])
  const facts={...base,basis:950,fixed:20,packet:20,output:50,samples,estimatedAsyncTailAllowance:wire.estimatedAsyncTailAllowance}
  const capacity=950+50+40+130+64
  const equal=decideWindow({...facts,capacity})
  assert.deepEqual([equal.input,equal.outputReserve,equal.growth,equal.uncertainty_hist,equal.estimatedAsyncTailAllowance],[950,50,40,130,64])
  assert.equal(equal.approaching,false)
  const warned=decideWindow({...facts,capacity:capacity-1})
  assert.equal(warned.approaching,true)
  assert.equal(warned.action,'keep')
  assert.equal(decideWindow({...facts,capacity:capacity-1,estimatedAsyncTailAllowance:0}).approaching,false)
})
test('a costly recovery, missing cache data, a scarce request budget or too little reliable saving defers elective transfer',()=>{
  const samples=[charge(base.basis,0)]
  for(const facts of [{recoveryCalls:300},{remainingRequests:1},{samples:[charge(base.basis)]},
    {price:{...base.price!,input:0,cache:0,output:0}}, {samples:[charge(300_000,0),charge(300_000,0,300_000,600_000)]}])
    assert.equal(decideWindow({...base,samples,...facts}).action,'keep')
})
test('unknown capacity and prices stay explicit; a verified stage can save uncached input without inventing prices',()=>{
  const {price:_,...unpriced}=base
  const facts={...unpriced,capacity:null,capacitySource:'unknown' as const,samples:[charge(base.basis,20_000)]}
  assert.equal(decideWindow(facts).action,'keep')
  const saved=decideWindow({...facts,recoveryCalls:0})
  assert.equal(saved.action,'keep');assert.equal(saved.keepNano,undefined);assert.equal(saved.capacity,null)
  assert.ok(saved.fresh<saved.input*(1-saved.cacheShare!));assert.equal(saved.rereadTokens,0)
})
test('a model-side fixed prefix remains payable after a handoff',()=>{
  const decision=decideWindow({...base,basis:25_000,samples:[charge(300_000,0,25_000)]})
  assert.equal(decision.providerOverhead,275_000)
  assert.equal(decision.fresh,283_000)
  assert.equal(decision.action,'keep')
})

function sent(c:Charge,change:Partial<RequestAttempt>={}):Charge {
  const route=base.route!
  return {...c,attempt:{taskId:'task',taskOwnerAgentId:'owner-agent',agentId:'owner-agent',windowId:c.window,generation:1,
    actor:c.actor,sessionId:c.window,turn:1,step:1,iteration:1,stage:'settled',requestId:'request-'+c.id,
    wire:{provider:route.provider,model:route.model,effort:null,bytes:10,sha256:'a'.repeat(64),toolsSha256:'b'.repeat(64),
      messagesSha256:'c'.repeat(64),output:240,input:c.input!,countSource:'utf8-bound'},
    prefixTelemetry:{schemaVersion:1,protocol:route.protocol},...change}}
}

const splitPrice={input:2,cache:.5,output:4,cacheWrite30m:2.5,cacheWrite12h:5}
const mix={input:73,cached:35,cacheWriteTokens:5,cacheWrite30m:2,cacheWrite12h:3,output:9,reasoningTokens:4}
const mixedCharge=()=>sent({...charge(73,35),...mix,usageProvenance:{cached:'explicit',cacheWrite:'explicit',
  cacheWrite30m:'explicit',cacheWrite12h:'explicit',reasoning:'explicit'}})
const shortHorizon={...base,fixed:2,packet:1,basis:73,horizon:1,recoveryCalls:0,output:9,price:splitPrice}

test('Phase 2A mixed TTL costs 139500 on the physical receipt and keep forecast, versus 129500 with three buckets',()=>{
  assert.equal(usageNano(splitPrice,mix.input,mix.output,mix.cached),129500)
  assert.equal(requestEstimate(splitPrice,mix),139500)
  assert.equal(estimateBucketedNano(splitPrice,mix),139500)
  assert.equal(decideWindow({...shortHorizon,samples:[mixedCharge()]}).keepNano,139500)
  const messages={input:2,cache:.5,output:4,messages:{endpoint:'https://test.invalid/messages',count:'exact' as const,
    evidence:'offline',auxiliary:'unbilled' as const,cacheWrite:3}}
  assert.equal(estimateBucketedNano(messages,mix),134500)
  assert.equal(requestEstimate(messages,{input:2,output:1}),undefined)
  assert.equal(estimateBucketedNano({input:.00014,cache:.00014,output:.00014},{input:25,cached:12,output:25}),7)
  assert.equal(estimateBucketedNano({input:1.001},{input:100,output:0}),100100)
  assert.equal(estimateBucketedNano({input:2},{input:Number.MAX_SAFE_INTEGER,output:0}),undefined)
  for(const invalid of [{cached:75},{cacheWriteTokens:4},{cacheWrite30m:-1},{output:1.1}]){
    assert.equal(estimateBucketedNano(splitPrice,{...mix,...invalid}),undefined)
  }
})

test('Phase 2A delayed recovery bills each physical request once and admits each integer evidence page only on its successor',()=>{
  const model={horizon:3,input:30,fresh:10,growth:2,recoveryCalls:3,rereadTokens:8,output:5,recoveryOutput:3,workVisible:5,
    recoveryVisible:3,lastInput:30,lastVisible:5,lastRemoved:0,futureRemoved:0,stayShare:1,freshShare:1}
  const rows=[...forecastWindowRequests(model,1)]
  assert.deepEqual(rows.map(r=>[r.phase,r.input,r.output,r.cached]),[
    ['keep',30,5,30],['restore',10,3,0],['restore',13,3,10],['restore',16,3,13],['work',20,5,16],['work',22,5,22]])
  assert.deepEqual([...forecastWindowRequests({...model,recoveryCalls:0},0)].map(r=>[r.phase,r.input,r.cached]),
    [['work',10,0],['work',12,12],['work',14,14]])
  assert.deepEqual([...forecastWindowRequests(model,3)].map(r=>r.phase),['keep','keep','keep'])
  for(let calls=1;calls<8;calls++)for(let tokens=0;tokens<13;tokens++){
    const revised=[...forecastWindowRequests({...model,recoveryCalls:calls,rereadTokens:tokens},0)]
    const pages=revised.slice(1,calls+1).map((r,i)=>r.input-revised[i]!.input)
    assert.equal(pages.reduce((a,b)=>a+b,0),tokens)
    assert.ok(Math.max(...pages)-Math.min(...pages)<=1)
    assert.ok(revised.slice(1,calls+1).every((r,i)=>r.cached<=r.input-pages[i]!))
  }
})

test('Phase 2A median uses the eight most recent explicit same-route main ratios, retaining explicit zero and excluding SDK defaults',()=>{
  const rows=Array.from({length:11},(_,i)=>sent({...charge(100,i*10),id:'known-'+i}))
  const other=sent(charge(100,0)),wrong=sent(charge(100,100))
  wrong.attempt!.wire.provider='http://127.0.0.1:4321/v1/chat/completions'
  const unknown={...charge(100,0),usageProvenance:{...missing,cached:'sdk-default' as const}}
  const legacy=charge(100,0);delete legacy.usageProvenance
  const decision=decideWindow({...shortHorizon,basis:100,price:base.price,samples:[...rows,wrong,
    {...other,actor:'child'},sent(charge(100,0),{auxiliary:true}),unknown,legacy]})
  assert.equal(decision.cacheShare,.65)
  assert.equal(decideWindow({...shortHorizon,basis:100,price:base.price,samples:[unknown,legacy]}).cacheShare,null)
  const copied=sent(legacy)
  copied.attempt!.receipt={input:100,output:240,cached:0}
  assert.equal(decideWindow({...shortHorizon,basis:100,price:base.price,samples:[copied]}).cacheShare,null)
  copied.attempt!.receipt!.usageProvenance={...missing,cached:'explicit'}
  assert.equal(decideWindow({...shortHorizon,basis:100,price:base.price,samples:[copied]}).cacheShare,0)
  assert.equal(decideWindow({...shortHorizon,basis:100,price:base.price,samples:[other]}).cacheShare,0)
})

test('Phase 2A new-window warmth and observedFresh require main physical sequence and the exact task route',()=>{
  const old=(id:string,window:string,windowSeq:number,input:number,hit:number,phase='execution')=>
    sent({...charge(input,hit),id,window,windowSeq,phase,output:7})
  const restore=old('restore','restored',1,100,0,'restore')
  const one=old('second','restored',2,100,60),two=old('third','restored',3,100,20)
  const initial=old('initial','initial',1,50,0),initialSecond=old('initial-2','initial',2,100,99)
  const other=old('other','foreign',1,10000,10000,'restore');other.attempt!.wire.model='other-model'
  const wrongProtocol=old('protocol','foreign-protocol',1,11000,0,'restore')
  wrongProtocol.attempt!.prefixTelemetry!.protocol='openai-completions'
  const child={...old('child','native-child',1,8000,0,'restore'),actor:'child'}
  const retry=old('retry','restored',4,12000,120,'restore');retry.usageProvenance={...missing,cached:'sdk-default'}
  const current=old('work','owner',1,900,20)
  const facts={...shortHorizon,basis:900,price:base.price,recoveryCalls:1,samples:[current]}
  const min=decideWindow({...facts,taskHistory:[initial,initialSecond,restore,one,current]})
  assert.deepEqual([min.fresh,min.freshCacheSamples,min.freshCacheShare,min.recoveryOutputSource],[100,1,0,'same-route-output'])
  const answer=decideWindow({...facts,taskHistory:[initial,initialSecond,{...restore,output:3},one,two,retry,wrongProtocol,other,child,current],
    recoveryChargeIds:new Set(['restore','protocol','other','child'])})
  assert.deepEqual([answer.fresh,answer.freshCacheSamples,answer.freshCacheShare,answer.recoveryOutput,answer.recoveryOutputSource],
    [100,2,.2,3,'attributed-tool-output'])
})

test('Phase 2A positive unpriced writes, nonconservation and missing premium evidence keep economic forecasts; capacity still acts',()=>{
  const actual=mixedCharge(), noWrites=sent(charge(73,35)), mismatch={...actual,cacheWriteTokens:4}
  const missingRate={input:2,cache:.5,output:4,cacheWrite30m:2.5}
  for(const [price,rows] of [[missingRate,[actual]],[splitPrice,[noWrites]],[splitPrice,[mismatch]]] as const){
    const f={...shortHorizon,price,samples:[...rows]}
    assert.deepEqual([decideWindow(f).action,decideWindow(f).keepNano],['keep',undefined])
    assert.equal(decideWindow({...f,capacity:75}).reasonCode,'HARD_OVERFLOW_ROTATE_CLEAN')
    assert.equal(decideWindow({...f,capacity:75,recoverable:false}).reasonCode,'HARD_OVERFLOW_UNRECOVERABLE_INPUT')
  }
  const zero={...noWrites,cacheWriteTokens:0,usageProvenance:{...missing,cached:'explicit' as const,cacheWrite:'explicit' as const}}
  assert.equal(decideWindow({...shortHorizon,samples:[zero]}).keepNano,129500)
  const high={...actual,cacheWrite30m:undefined,cacheWrite12h:undefined,
    usageProvenance:{...missing,cached:'explicit' as const,cacheWrite:'explicit' as const}}
  assert.equal(decideWindow({...shortHorizon,samples:[high]}).keepNano,144500)
  const remote={provider:'https://example.invalid/v1/chat/completions',model:'fixture',protocol:'openai-completions' as const}
  const same=sent(charge(73,35));same.attempt!.wire.provider=remote.provider;same.attempt!.prefixTelemetry!.protocol=remote.protocol
  const generic={...shortHorizon,route:remote,samples:[same],price:{input:2,cache:.5,output:4}}
  assert.equal(decideWindow(generic).keepNano,undefined)
  assert.equal(decideWindow({...generic,price:{...generic.price,cacheWrite30m:2,cacheWrite12h:2}}).keepNano,129500)
  const other=sent(charge(200,0,73));other.attempt!.wire.provider='https://example.invalid/previous'
  assert.equal(decideWindow({...generic,capacity:180,samples:[same,other]}).reasonCode,'HARD_OVERFLOW_ROTATE_CLEAN')
})

test('Phase 2A cache discount excludes the changing tail and unconfirmed thinking, and never treats a byte LCP as a token share',()=>{
  const measured=(tail:number,reasoning:number|undefined,replayed:number)=>{
    const c=sent({...charge(100,100),output:10,reasoningTokens:reasoning,
      usageProvenance:{...missing,cached:'explicit',reasoning:reasoning===undefined?'missing':'explicit'}})
    c.attempt!.prefixTelemetry={schemaVersion:1,protocol:'local-chat',wireLcpRatio:.01,
      logical:{dynamicTailBytes:tail,replayedReasoningBytes:replayed}}
    return decideWindow({...shortHorizon,basis:110,price:{input:1,cache:0,output:0},samples:[c]})
  }
  assert.equal(measured(0,8,0).keepNano,8000)
  assert.equal(measured(0,undefined,0).keepNano,10000)
  const clipped=measured(16,8,12)
  assert.deepEqual([clipped.keepNano,clipped.dynamicTailTokens,clipped.prefixEstimateSource,clipped.cacheShare],[17000,4,'last-physical-utf8/4',1])
})

test('Phase 2A uncertainty stays outside both token-cost totals and an exact risk-adjusted tie keeps the current window',()=>{
  const decision=decideWindow({...shortHorizon,basis:100,fixed:10,packet:0,price:{input:1,cache:0,output:0},
    samples:[sent(charge(100,0,100,190)),sent(charge(100,0,100,190))]})
  assert.deepEqual([decision.rotateNano,decision.keepNano,decision.uncertaintyMarginNano,decision.action],[10000,100000,90000,'keep'])
  assert.equal(decision.bestDelay,1)
})
test('interactive local transport carries a multi-megabyte prompt to a loopback model',async()=>{
  const payload='alpha beta '.repeat(330_000)
  let received=0
  const server=createServer((req,res)=>{
    req.on('data',(chunk:Buffer)=>{received+=chunk.length})
    req.on('end',()=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({model:'local-large',choices:[]}))})
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  try {
    const port=(server.address() as AddressInfo).port
    const chat=localCompletion({id:'local',port,source:'fixture',label:'local',model:'local-large',textOnly:false},'project')
    await chat({model:'local-large',messages:[{role:'user',content:payload}],tools:[],stream:false,max_tokens:4096},new AbortController().signal)
    assert.ok(received>3_000_000)
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

const A=digest('original'),B=digest('changed'),C=digest('changed again'),platform='win32' as const
const when=(n:number)=>new Date(Date.UTC(2026,0,1,0,0,n)).toISOString()
const schema=admittedToolsDigest([{name:'hippo_evidence',description:'Evidence',parameters:{type:'object'}}])
/** Model the Host journal and the separately sampled worktree. No tool text supplies LCOV or a live hash. */
function rotationFixture(){
  const rt=runtime(),task={id:'task-phase1',agentId:'agent-1',revision:1,runtime:rt,messages:[]} as unknown as Task
  rt.loop={state:'RUNNING',iteration:1,continuations:0,noProgress:0,generation:1,window:'W0',deadline:0,owner:'host',agentId:'agent-1',
    limits:{continuations:4,noProgress:2,wallMs:10000},history:[],facts:[],contract:{goal:1,firstInput:0,objective:'Verify auth.ts',exact:false,
      test:'*',review:false,artifacts:[],preserved:{},editPaths:['auth.ts'],mayRepairCode:true}}
  const live=new Map<string,string>(),checks:CheckObservation[]=[]
  const key=(location:MutationLocation,path:string)=>mutationKey(location,path.replaceAll('\\','/').normalize('NFC').toLowerCase())
  const seen=(location:MutationLocation,path:string,hash:string)=>live.set(key(location,path),hash)
  function put(name:string,capability:string,target:string,effect:ToolOperation['effect'],status:Job['status']='succeeded'){
    const seq=rt.jobs.length+1,id='J'+seq,at=when(seq),window=rt.loop!.window!
    const job:Job={id,name,label:name,window,actor:'main',goal:rt.goal,generation:rt.loop!.generation,status,start:at,end:at}
    const op:ToolOperation={id,task:task.id,agent:task.agentId,owner:task.agentId,actor:'main',goal:rt.goal,name,capability,target,effect,
      source:'@deepseek-ai/dsh-tool-'+name,semantic:id,inputDigest:digest(id),created:at,ended:at,
      phase:status==='running'?'EXECUTING':status==='unknown'?'UNKNOWN':status==='failed'?'FAILED':'CONFIRMED',
      calls:[{session:window,window,generation:rt.loop!.generation,turn:seq,step:1,callId:id,rootCallId:id}]}
    noteHistoryAppend(rt,'jobs',id);rt.jobs.push(job)
    noteHistoryAppend(rt,'operations',id);(rt.toolOperations??=[]).push(op)
    task.revision!++
    return {job,op,seq}
  }
  function write(path='auth.ts',before=A,after=B,location:MutationLocation='cwd'){
    const name=location==='cwd'?'edit':'hippo_stage_file'
    const entry=put(name,location==='cwd'?'file.edit':name,path,'non-idempotent-write')
    entry.job.path=path
    Object.assign(entry.op,{originGoal:rt.goal,originWindow:entry.job.window,originGeneration:rt.loop!.generation,mutationSeq:entry.seq,
      mutationPaths:[{location,path,canonicalKey:path.toLowerCase(),beforeSha:before,afterSha:after}]})
    seen(location,path,after)
    return entry
  }
  function check(options:{path?:string;command?:string;source?:string;changed?:number[];covered?:number[];bounded?:boolean;omitPath?:boolean;failed?:boolean}={}){
    const {path='auth.ts',command='npm test',source=B,changed,covered=[],bounded,omitPath,failed}=options
    const {job,op}=put('pwsh','shell','cwd','unknown',failed?'failed':'succeeded')
    const files=omitPath?{}:{[path]:source}
    const stamp:Stamp={head:null,digest:digest(JSON.stringify(files)),files,dirty:'',environment:digest('environment'),
      coverage:bounded?'bounded inputs; verify named files':'Git tree and changed files'}
    Object.assign(job,{command,after:stamp,before:structuredClone(stamp),resultDigest:digest('Host check receipt'),processExitCode:failed?1:0})
    Object.assign(op,{workspaceScanComplete:true,workspaceMutationUnknown:false,mutationPaths:[],processExitCode:job.processExitCode})
    const observation:CheckObservation={evidence:job.id,state:failed?'failed':'passed',command}
    if(changed)observation.patchCoverage={kind:'node-test-lcov',assurance:'isolated',receiptDigest:digest('raw lcov receipt'),
      files:[{path,source,baseline:A,changedLines:changed.length,coveredLines:covered.length,linesDigest:digest(JSON.stringify(changed)),
        changedLineNumbers:changed,coveredChangedLineNumbers:covered}]}
    checks.push(observation)
    if(!failed)rt.accepted={job:job.id,stamp}
    return {job,op,observation}
  }
  function snap(options:Partial<WindowSnapshotFacts>={}){
    const f:WindowSnapshotFacts={task,windowId:rt.loop!.window!,generation:rt.loop!.generation,capturedAt:when(rt.jobs.length+1),checks,
      trustRestrictions:[],toolsSchemaDigest:schema,platform,currentVerification:!!rt.accepted,...options}
    const readings=mutationPaths(task,platform).map(p=>({...p,sha:live.get(key(p.location,p.path))??'missing'}))
    return buildWindowSnapshot(f,readings)
  }
  return {task,rt,live,checks,put,write,check,snap,seen}
}

test('T-01 a passing UI-only npm scope cannot verify auth.ts',()=>{
  const f=rotationFixture();f.write();f.check({command:'npm test',path:'ui.ts',changed:[2],covered:[2]})
  assert.equal(f.snap().mutations.matchedUnverified[0]?.verificationState,'check-passed-coverage-unknown')
})
test('T-02 identical check postimage without LCOV line identities stays unverified',()=>{
  const f=rotationFixture();f.write();f.check()
  assert.equal(f.snap().mutations.unverifiedMutations[0]?.acceptanceVerification,'unverified')
})
test('a check with the same completion millisecond as a write can verify it only when its sequence covers the write',()=>{
  const f=rotationFixture(),check=f.check({changed:[4],covered:[4]}),write=f.write()
  check.job.end=write.job.end!
  check.op.ended=write.op.ended!
  check.op.mutationSeq=write.seq-1
  const stale=f.snap().mutations.matchedUnverified[0]!
  assert.equal(stale.verificationState,'unverified')
  assert.equal(stale.checkRef,undefined)
  check.op.mutationSeq=write.seq+1
  assert.equal(f.snap().mutations.verifiedMutations[0]?.checkRef,check.job.id)
})
test('T-03 partial changed-line execution retains the patch',()=>{
  const f=rotationFixture();f.write();f.check({changed:[4,9],covered:[4]})
  assert.equal(f.snap().mutations.matchedUnverified[0]?.executionCoverage,'partial-lines')
})
test('T-04 bounded check inputs never clear a path omitted from the check stamp',()=>{
  const f=rotationFixture();f.write();f.check({changed:[4],covered:[4],bounded:true,omitPath:true})
  assert.equal(f.snap().mutations.unverifiedMutations.length,1)
})
test('T-05 worktree verification cannot clear a shared-stage path of the same name',()=>{
  const f=rotationFixture();f.write('auth.ts',A,B,'shared-stage');f.check({changed:[4],covered:[4]})
  assert.deepEqual(f.snap().mutations.matchedUnverified.map(m=>[m.location,m.acceptanceVerification]),[['shared-stage','unverified']])
})
test('T-27 line counts and unbound legacy reports cannot prove execution of the changed line identities',()=>{
  const f=rotationFixture();f.write()
  const c=f.check({changed:[10,11,12],covered:[20,21,22]})
  assert.equal(f.snap().mutations.matchedUnverified[0]?.verificationState,'partial-lines')
  Reflect.deleteProperty(c.observation.patchCoverage!.files[0]!,'coveredChangedLineNumbers')
  assert.equal(f.snap().mutations.matchedUnverified[0]?.verificationState,'coverage-evidence-incomplete')
})
test('T-28 contract path declarations and a passing command provide no test-to-path coverage',()=>{
  const f=rotationFixture();f.rt.loop!.contract.artifacts=[{path:'auth.ts',sha256:B}]
  f.write();f.check()
  assert.equal(f.snap().mutations.verifiedMutations.length,0)
  assert.equal(f.snap().mutations.matchedUnverified[0]?.verificationState,'check-passed-coverage-unknown')
})
test('T-29 coverage-unknown keeps elective context and carries an explicit verification obligation at hard overflow',()=>{
  const f=rotationFixture();f.write();f.check()
  const snapshot=f.snap(),economic=decideWindow({...base,snapshot,samples:[charge(base.basis,0)]})
  assert.equal(economic.action,'keep')
  const hard=decideWindow({...base,snapshot},true)
  assert.equal(hard.reasonCode,'HARD_OVERFLOW_ROTATE_UNVERIFIED');assert.equal(hard.requireVerification,true)
  f.rt.loop!.window='W1';f.rt.loop!.generation++
  assert.equal(f.snap().mutations.matchedUnverified[0]?.acceptanceVerification,'unverified')
})
test('T-37 execution proof and current contract acceptance are independent and must agree',()=>{
  const f=rotationFixture();f.write();const check=f.check({changed:[4,9],covered:[4,9]})
  const missing=f.snap({currentVerification:false})
  assert.equal(missing.mutations.unverifiedMutations[0]?.executionCoverage,'full-lines')
  assert.equal(missing.mutations.matchedUnverified[0]?.verificationState,'full-lines-executed-awaiting-acceptance')
  assert.equal(missing.blockers.hasUnverifiedMutation,true)
  f.rt.loop!.verification={status:'UNKNOWN',refs:[check.job.id],conditions:[{key:'user',status:'UNKNOWN',refs:[],reason:'review pending'}]}
  assert.equal(f.snap().blockers.hasUnverifiedMutation,true)
  delete f.rt.loop!.verification
  const verified=f.snap()
  assert.equal(verified.mutations.verifiedMutations[0]?.checkRef,check.job.id);assert.equal(verified.mutations.unverifiedMutations.length,0)
  assert.equal(verified.blockers.hasUnverifiedMutation,false)
})
test('T-46 a later H3 edit invalidates both current acceptance and the LCOV postimage of version A',()=>{
  const f=rotationFixture();f.write();const {job}=f.check({changed:[4],covered:[4]})
  assert.equal(currentVerification(f.task,'',job.after),true)
  assert.equal(f.snap().mutations.verifiedMutations.length,1)
  f.write('auth.ts',B,C)
  assert.equal(currentVerification(f.task,'',job.after),false)
  const now=f.snap()
  assert.equal(now.mutations.verifiedMutations.length,0);assert.equal(now.mutations.matchedUnverified[0]?.latestAfterSha,C)
})

test('T-16 rollback requires complete settled lineage, matching stable bytes, unchanged identity and an independently checked stage',()=>{
  const f=rotationFixture();f.write();const last=f.write('auth.ts',B,A)
  assert.equal(f.snap().mutations.unverifiedMutations.length,0)
  last.op.phase='UNKNOWN'
  assert.equal(f.snap().mutations.unverifiedMutations.length,1)
  last.op.phase='CONFIRMED'
  f.seen('shared-stage','auth.ts',C)
  assert.equal(f.snap().mutations.unverifiedMutations.length,1)
  f.seen('shared-stage','auth.ts','missing');last.op.mutationPaths![0]!.identityChanged=true
  assert.equal(f.snap().mutations.unverifiedMutations.length,1)
})
test('T-17 legacy missing digests are retained as partial or unavailable evidence',()=>{
  const f=rotationFixture(),{op,job}=f.write()
  delete op.mutationPaths
  const blank=f.snap().mutations.driftItems[0]!
  assert.equal(blank.digestStatus,'unavailable');assert.equal(blank.liveStatus,'UNAVAILABLE')
  job.after={head:null,digest:B,files:{'auth.ts':B},environment:A,dirty:''}
  assert.equal(f.snap().mutations.unverifiedMutations[0]?.digestStatus,'partial')
})
test('T-18 rename and deletion use separate path identities, canonical Windows NFC keys, and a separate staged namespace',()=>{
  const f=rotationFixture()
  f.write('OlD.ts',A,'missing');f.write('Caf\u0065\u0301.ts','missing',B);f.write('CAFÉ.ts',B,C)
  f.write('café.ts',A,B,'shared-stage')
  const {unverifiedMutations,driftItems}=f.snap().mutations
  assert.deepEqual(unverifiedMutations.map(m=>[m.location,m.canonicalKey,m.latestAfterSha]),[
    ['cwd','old.ts','missing'],['cwd','café.ts',C],['shared-stage','café.ts',B]])
  assert.equal(driftItems[0]?.liveStatus,'MISSING')
  assert.equal(unverifiedMutations[1]?.operationIds.length,2)
})
test('T-50 a drifted path is absent from matched unverified and an immutable DTO owns its lineage',()=>{
  const f=rotationFixture(),{op}=f.write()
  for(const [hash,status] of [[C,'DRIFTED'],['missing','MISSING'],['unavailable','UNAVAILABLE']] as const){
    f.seen('cwd','auth.ts',hash)
    const s=f.snap()
    assert.equal(s.mutations.driftItems[0]?.liveStatus,status);assert.equal(s.mutations.matchedUnverified.length,0)
    assert.equal(s.mutations.unverifiedMutations.length,1);assert.equal(s.blockers.hasUnverifiedMutation,true)
    assert.equal(evaluateHardOverflow(s).reasonCode,'HARD_OVERFLOW_ROTATE_DRIFT_READONLY')
  }
  const s=f.snap()
  op.mutationPaths![0]!.path='external.ts'
  assert.equal(s.mutations.driftItems[0]?.path,'auth.ts')
  assert.ok(Object.isFrozen(s.mutations.driftItems[0]?.operationIds))
})

function fingerprint(generation:number,extra:Partial<RecoverabilityFingerprint>={}):RecoverabilityFingerprint{
  return {candidateWindowId:'W'+generation,candidateGeneration:generation,provider:'fixture-local',model:'model-'+generation,
    protocol:'local-chat-completions',toolsSchemaDigest:schema,permissionCapabilities:['read:cwd','read:evidence'],mediaSupport:['text','file'],
    evidenceToolAvailable:true,verifiedAttachments:[{id:'attachment-1',sha256:A,authorized:true}],missingAttachments:[],...extra}
}
function active(rt:Runtime,trigger:WindowTrigger,progress:ProgressSnapshot,capacity=128000,used=false){
  const generation=rt.windows.length+1
  const window={id:'W'+generation,start:when(generation),reason:trigger,cursor:0,goal:rt.goal,trigger,generation,progressSnapshot:progress,
    capacityAtOpen:capacity,recoverabilityAtOpen:fingerprint(generation),capacityUpgradeResetUsed:used}
  rt.windows.push(window)
  return window
}
test('T-06 a repeated failed check earns no verification progress',()=>{
  const f=rotationFixture();f.check({failed:true})
  const previous=f.snap().progressSnapshot;active(f.rt,'hard-overflow',previous)
  f.check({failed:true})
  assert.equal(deriveProgressDelta(previous,f.snap().progressSnapshot).positive,false)
  assert.equal(f.snap().circuitBreaker.canEscapeOverflow,false)
})
test('T-07 changing failure diagnostics without a changed acceptance condition cannot reset the circuit',()=>{
  const f=rotationFixture();f.check({failed:true}).job.output='port 31003 refused'
  const previous=f.snap().progressSnapshot
  f.check({failed:true}).job.output='expected ready at 0.56 s'
  assert.deepEqual(f.snap().progressSnapshot,previous)
})
test('T-08 empty writes and proven baseline rollbacks earn no durable or positive progress',()=>{
  const f=rotationFixture(),before=f.snap().progressSnapshot
  f.write('auth.ts',A,A)
  assert.equal(deriveProgressDelta(before,f.snap().progressSnapshot).durableActivity,false)
  f.write('auth.ts',A,B);f.write('auth.ts',B,A)
  const result=deriveProgressDelta(before,f.snap().progressSnapshot)
  assert.equal(result.durableActivity,false);assert.equal(result.positive,false)
})
test('T-09 navigation, repeated reads, and evidence lookup earn no progress',()=>{
  const f=rotationFixture(),before=f.snap().progressSnapshot
  for(const name of ['hippo_outline','hippo_project_map','grep','read','hippo_evidence'])f.put(name,name,'auth.ts','read-only')
  assert.deepEqual(f.snap().progressSnapshot,before)
  assert.equal(deriveProgressDelta(before,f.snap().progressSnapshot).positive,false)
})
test('T-10 unit: serialized active windows reproduce all breaker counts and capacity state',()=>{
  const f=rotationFixture(),p=f.snap().progressSnapshot
  active(f.rt,'initial',p);active(f.rt,'hard-overflow',p);active(f.rt,'hard-overflow',p,200000,true)
  const state=circuitFor(f.rt.windows,1,p,256000,fingerprint(4))
  assert.equal(state.totalHardOverflow,2);assert.equal(state.maxCapacitySeen,200000);assert.equal(state.capacityUpgradeResetUsed,true)
  assert.deepEqual(circuitFor(JSON.parse(JSON.stringify(f.rt.windows)),1,p,256000,fingerprint(4)),state)
})
test('T-11 identical or smaller capacity, unknown route, changed tool schema, or lost permission cannot reset the breaker',()=>{
  const f=rotationFixture(),p=f.snap().progressSnapshot
  active(f.rt,'initial',p);active(f.rt,'hard-overflow',p)
  for(const cap of [64000,128000])assert.equal(circuitFor(f.rt.windows,1,p,cap,fingerprint(3)).usesCapacityUpgrade,false)
  for(const fields of [{model:'unknown'},{protocol:'unknown'},{toolsSchemaDigest:digest('unadmitted')},{permissionCapabilities:['read:evidence']},
    {mediaSupport:['text']},{evidenceToolAvailable:false},{missingAttachments:['attachment-1']},{verifiedAttachments:[]},
    {verifiedAttachments:[{id:'attachment-1',sha256:A,authorized:false}]},{verifiedAttachments:[{id:'attachment-1',sha256:A,authorized:true,copySha256:C}]}] as Partial<RecoverabilityFingerprint>[]){
    const candidate=fingerprint(3,fields)
    assert.equal(isRecoverabilityNonDegrading(fingerprint(2),candidate),false)
    assert.equal(circuitFor(f.rt.windows,1,p,200000,candidate).canEscapeOverflow,false)
  }
  assert.equal(sameCandidateFingerprint(fingerprint(3),fingerprint(4)),false)
  assert.equal(sameCandidateFingerprint(fingerprint(3),fingerprint(3,{model:'rerouted'})),false)
})
test('T-12 a compatible larger candidate admits one physical escape and leaves every other task blocker intact',()=>{
  const f=rotationFixture();f.write()
  const p=f.snap().progressSnapshot
  active(f.rt,'initial',p);active(f.rt,'degradation',p);active(f.rt,'hard-overflow',p)
  f.seen('cwd','auth.ts',C);f.rt.operations.push({id:'unresolved',key:'x',origin:'local',hash:A,status:'unknown',created:when(0)})
  const snapshot=f.snap({capacity:200000,recoverability:fingerprint(4)})
  assert.equal(snapshot.circuitBreaker.usesCapacityUpgrade,true);assert.equal(snapshot.circuitBreaker.degradationRotations,1)
  assert.equal(snapshot.blockers.handoffDrift,true);assert.equal(snapshot.mutations.unverifiedMutations.length,1)
  assert.equal(evaluateHardOverflow(snapshot).reasonCode,'HARD_OVERFLOW_UNRESOLVED_EFFECT')
  assert.equal(snapshot.circuitBreaker.capacityUpgradeResetUsed,false)
})
test('T-13 consecutive zero progress and the three-activation limit each return a user-recoverable circuit hold',()=>{
  const f=rotationFixture(),p=f.snap().progressSnapshot
  active(f.rt,'initial',p);active(f.rt,'hard-overflow',p)
  const zero=evaluateHardOverflow(f.snap())
  assert.equal(zero.reasonCode,'HARD_OVERFLOW_CIRCUIT_OPEN');assert.equal(zero.recoveryClass,'user-action-required')
  assert.match(zero.userAction,/任务范围/u)
  active(f.rt,'hard-overflow',p);active(f.rt,'hard-overflow',p)
  f.check()
  const atLimit=f.snap()
  assert.equal(atLimit.circuitBreaker.consecutiveZeroProgress,0);assert.equal(atLimit.circuitBreaker.totalHardOverflow,3)
  assert.equal(evaluateHardOverflow(atLimit).reasonCode,'HARD_OVERFLOW_CIRCUIT_OPEN')
})
test('T-33 persisted acknowledgements and route-only retries retain the physical limit despite durable input goal increments',async t=>{
  const {Store,composerAgentId}=await import('./state.ts'),{startLoop}=await import('./execution-loop.ts')
  const {mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join,dirname}=await import('node:path')
  const {randomUUID}=await import('node:crypto')
  const dir=mkdtempSync(join(tmpdir(),'hippo-overflow-ack-')),store=new Store(join(dir,'workbench.sqlite'),60)
  t.after(()=>{store.close();assert.equal(dirname(dir),tmpdir());rmSync(dir,{recursive:true,force:true,maxRetries:3})})
  const initial='Fix auth.ts',route={modelId:'offline',modelLabel:'offline',parentId:null},requestId=randomUUID()
  const task=store.submit(composerAgentId,'rotation',[],requestId,10,[{from:'user',text:initial,time:when(0),requestId,delivery:'sent',...route}],
    {native:true,prompt:initial,project:dir,threadId:randomUUID(),...route})
  const sync=()=>store.change(task.id,'fixture.contract','rebuild the saved owner contract',(_rt,row)=>{startLoop(row,dir,'owner');row.state='working'})
  const current=()=>buildWindowSnapshot({task:store.task(task.id),windowId:'W1',generation:1,platform,capturedAt:when(1),
    toolsSchemaDigest:schema,trustRestrictions:[],currentVerification:false},[])
  sync()
  const original=current().progressSnapshot
  store.change(task.id,'fixture.activation','already consumed one physical escape',rt=>{active(rt,'initial',original);active(rt,'hard-overflow',original)})
  for(const [index,text] of ['继续','好的','再试一次'].entries()){
    store.change(task.id,'fixture.held','wait for owner verification',(_rt,row)=>{row.state='blocked'})
    store.continueProject(task.id,{from:'user',text,time:when(index+1),delivery:'pending',requestId:randomUUID(),...route,
      modelId:index===2?'offline-larger-route':route.modelId})
    assert.equal(current().circuitBreaker.canEscapeOverflow,false)
    sync()
    const after=current()
    assert.equal(after.goal,index+2);assert.notEqual(after.contractRevision,original.contractRevision)
    assert.equal(deriveProgressDelta(original,after.progressSnapshot).goalProgress,false)
    assert.equal(after.circuitBreaker.totalHardOverflow,1);assert.equal(after.circuitBreaker.canEscapeOverflow,false)
  }
  store.continueProject(task.id,{from:'user',text:'Now fix api.ts instead',time:when(7),delivery:'pending',requestId:randomUUID(),
    ...route,modelId:'offline-larger-route'})
  sync();assert.equal(current().circuitBreaker.canEscapeOverflow,true)
  assert.equal(deriveProgressDelta(original,current().progressSnapshot).goalProgress,true)
  const f=rotationFixture(),before=f.snap().progressSnapshot
  for(const text of ['继续','好的','再试一次']){
    f.task.messages.push({from:'user',time:when(1),text})
    assert.equal(deriveProgressDelta(before,f.snap().progressSnapshot).goalProgress,false)
  }
  assert.equal(deriveProgressDelta(before,f.snap({recoverability:fingerprint(9)}).progressSnapshot).positive,false)
  f.rt.permissionPreset='plan'
  assert.equal(deriveProgressDelta(before,f.snap().progressSnapshot).goalProgress,true)
  f.rt.takeover={id:'takeover',phase:'returned',time:when(3),returnId:'fresh-return'}
  assert.equal(deriveProgressDelta({...before,contractRevision:contractRevision(f.rt,[])},f.snap().progressSnapshot).goalProgress,true)
})
test('T-34 128k to 200k to 128k to 200k to 256k to 512k cannot buy repeated circuit resets or a fifth activation',()=>{
  const f=rotationFixture(),p=f.snap().progressSnapshot
  active(f.rt,'initial',p);active(f.rt,'hard-overflow',p)
  assert.equal(circuitFor(f.rt.windows,1,p,200000,fingerprint(3)).usesCapacityUpgrade,true)
  active(f.rt,'hard-overflow',p,200000,true)
  for(const cap of [128000,200000,256000,512000]){
    const blocked=circuitFor(f.rt.windows,1,p,cap,fingerprint(4))
    assert.equal(blocked.canEscapeOverflow,false);assert.equal(blocked.maxCapacitySeen,200000)
  }
  const next=(n:number)=>({...p,verifiedConditions:['test-'+n]})
  assert.equal(circuitFor(f.rt.windows,1,next(1),256000,fingerprint(4)).canEscapeOverflow,true)
  active(f.rt,'hard-overflow',next(1),256000,true)
  assert.equal(circuitFor(f.rt.windows,1,next(2),512000,fingerprint(5)).canEscapeOverflow,true)
  active(f.rt,'hard-overflow',next(2),512000,true)
  const cap=circuitFor(f.rt.windows,1,next(3),1024000,fingerprint(6))
  assert.equal(cap.maxCapacitySeen,512000);assert.equal(cap.totalHardOverflow,4);assert.equal(cap.canEscapeOverflow,false)
})
test('T-43 unit: a failed larger candidate cannot consume its capacity reset or increase the activated maximum',()=>{
  const f=rotationFixture(),p=f.snap().progressSnapshot
  active(f.rt,'initial',p);active(f.rt,'hard-overflow',p)
  const before=structuredClone(f.rt.windows),candidate=fingerprint(3)
  assert.equal(circuitFor(f.rt.windows,1,p,200000,candidate).usesCapacityUpgrade,true)
  assert.equal(sameCandidateFingerprint(candidate,fingerprint(3,{toolsSchemaDigest:C})),false)
  assert.deepEqual(f.rt.windows,before)
  active(f.rt,'abandoned-opening',p,200000)
  const retry=circuitFor(f.rt.windows,1,p,200000,fingerprint(4))
  assert.equal(retry.maxCapacitySeen,128000);assert.equal(retry.capacityUpgradeResetUsed,false);assert.equal(retry.usesCapacityUpgrade,true)
})
test('T-44 unit: initial, user, resume, manual and abandoned openings do not count as an active hard rotation',()=>{
  const f=rotationFixture(),p=f.snap().progressSnapshot
  for(const trigger of ['initial','user','resume','manual','economic','abandoned-opening'] as const)active(f.rt,trigger,p)
  assert.equal(circuitFor(f.rt.windows,1,p).totalHardOverflow,0)
  active(f.rt,'hard-overflow',p)
  assert.equal(circuitFor(f.rt.windows,1,p).totalHardOverflow,1);assert.equal(circuitFor(f.rt.windows,2,p).totalHardOverflow,0)
})
test('T-63 unrelated writes and wrong implementations change durable activity only',()=>{
  const f=rotationFixture(),baseline=f.snap().progressSnapshot
  f.write('notes.md',A,B);const note=f.snap().progressSnapshot
  assert.equal(deriveProgressDelta(baseline,note).durableActivity,true);assert.equal(deriveProgressDelta(baseline,note).positive,false)
  f.write('auth.ts',A,B);const wrong=f.snap().progressSnapshot;active(f.rt,'hard-overflow',wrong)
  f.write('auth.ts',B,C);f.check({failed:true,source:C})
  const delta=deriveProgressDelta(wrong,f.snap().progressSnapshot)
  assert.equal(delta.durableActivity,true);assert.equal(delta.verifiedMutationProgress,false);assert.equal(delta.positive,false)
  assert.equal(f.snap().circuitBreaker.canEscapeOverflow,false)
  f.check({source:C,changed:[3],covered:[3]})
  assert.equal(deriveProgressDelta(wrong,f.snap().progressSnapshot).verifiedMutationProgress,true)
})
test('T-64 only a once-counted confirmed bound operation or a relevant worker merge earns external progress',()=>{
  const f=rotationFixture(),baseline=f.snap().progressSnapshot,{op}=f.put('hippo_operation','hippo_operation','fixture','idempotent-write')
  f.rt.operations.push({id:'O1',job:op.id,key:'outside',origin:'fixture',hash:A,status:'confirmed',created:when(1),providerId:'ticket',serviceReceipt:B})
  const worker={id:'worker1',goal:1,window:'worker-window',role:'file',assignment:'draft',status:'returned' as const,start:when(1),merged:true,files:['other.ts','auth.ts'],mergedFiles:[] as string[]}
  f.rt.workers.push(worker)
  for(const files of [[],['other.ts']]){
    worker.mergedFiles=files
    assert.equal(deriveProgressDelta(baseline,f.snap().progressSnapshot).externalMilestoneProgress,false)
  }
  worker.mergedFiles=['auth.ts']
  const merged=f.snap().progressSnapshot
  assert.equal(deriveProgressDelta(baseline,merged).externalMilestoneProgress,true)
  f.rt.loop!.verification={status:'PASS',conditions:[{key:'required-action',status:'PASS',refs:['O1'],reason:'Host-verified required operation'}],refs:['O1']}
  assert.equal(deriveProgressDelta(merged,f.snap().progressSnapshot).externalMilestoneProgress,false)
  const evidence={kind:'hippo_operation' as const,operationId:'O1',factsRevision:f.task.revision!,goal:1,contractRevision:contractRevision(f.rt,[]),
    serviceReceipt:B,state:'confirmed' as const}
  const confirmed=f.snap({externalFinality:[evidence]}).progressSnapshot
  assert.equal(deriveProgressDelta(merged,confirmed).externalMilestoneProgress,true)
  f.rt.operations.push({...f.rt.operations[0]!})
  assert.equal(deriveProgressDelta(confirmed,f.snap({externalFinality:[evidence]}).progressSnapshot).externalMilestoneProgress,false)
  assert.deepEqual(f.snap({externalFinality:[evidence,{...evidence,state:'compensated'}]}).progressSnapshot.externalMilestones,['worker:worker1'])
  f.rt.operations.at(-1)!.status='failed'
  assert.deepEqual(f.snap({externalFinality:[evidence]}).progressSnapshot.externalMilestones,['worker:worker1'])
})
test('T-74 unit: predict from the last ACTIVE window and credit one genuine acceptance only once',()=>{
  const f=rotationFixture(),p=f.snap().progressSnapshot
  active(f.rt,'initial',p)
  assert.equal(f.snap().circuitBreaker.totalHardOverflow,0);assert.equal(f.snap().circuitBreaker.canEscapeOverflow,true)
  active(f.rt,'hard-overflow',p)
  assert.equal(f.snap().circuitBreaker.consecutiveZeroProgress,1);assert.equal(f.snap().circuitBreaker.canEscapeOverflow,false)
  f.check();const accepted=f.snap()
  assert.equal(accepted.circuitBreaker.totalHardOverflow,1);assert.equal(accepted.circuitBreaker.consecutiveZeroProgress,0)
  assert.equal(accepted.circuitBreaker.canEscapeOverflow,true)
  active(f.rt,'hard-overflow',accepted.progressSnapshot)
  f.check()
  assert.equal(f.snap().circuitBreaker.consecutiveZeroProgress,1);assert.equal(f.snap().circuitBreaker.canEscapeOverflow,false)
  active(f.rt,'abandoned-opening',accepted.progressSnapshot,200000,true)
  assert.equal(f.snap().circuitBreaker.totalHardOverflow,2);assert.equal(f.snap().circuitBreaker.maxCapacitySeen,128000)
})
test('T-30 one drift-readonly escape is followed by a circuit hold if the drift has no verified progress',()=>{
  const f=rotationFixture();f.write();f.seen('cwd','auth.ts',C)
  const s=f.snap(),first=evaluateHardOverflow(s)
  assert.equal(first.reasonCode,'HARD_OVERFLOW_ROTATE_DRIFT_READONLY');assert.equal(first.readOnlyOnDriftPaths,true)
  assert.deepEqual(first.inheritDriftItems?.map(m=>m.path),['auth.ts'])
  active(f.rt,'hard-overflow',s.progressSnapshot)
  assert.equal(evaluateHardOverflow(f.snap()).reasonCode,'HARD_OVERFLOW_CIRCUIT_OPEN')
})
test('T-38 an unrecoverable input outranks known drift',()=>{
  const f=rotationFixture();f.write();f.seen('cwd','auth.ts',C)
  const result=evaluateHardOverflow(f.snap({unrecoverableInput:true}))
  assert.equal(result.reasonCode,'HARD_OVERFLOW_UNRECOVERABLE_INPUT');assert.equal(result.recoveryClass,'user-action-required')
})
test('T-62 all simultaneous blockers resolve to the same first applicable recovery action',()=>{
  const f=rotationFixture();f.write();f.write('other.ts');f.seen('cwd','auth.ts','unavailable');f.check()
  const s=f.snap()
  assert.equal(s.blockers.hasUnverifiedMutation,true);assert.equal(s.blockers.handoffDrift,true);assert.equal(s.blockers.verifiedAwaitingDelivery,true)
  const ordered=[
    ['inFlightMutation','HARD_OVERFLOW_IN_FLIGHT_MUTATION','auto-wait-drain'],
    ['unresolvedExternalEffect','HARD_OVERFLOW_UNRESOLVED_EFFECT','reconcile-required'],
    ['unrecoverableInput','HARD_OVERFLOW_UNRECOVERABLE_INPUT','user-action-required'],
    ['workspaceMutationUnknown','HARD_OVERFLOW_WORKSPACE_MUTATION_UNKNOWN','reconcile-required'],
    ['circuit','HARD_OVERFLOW_CIRCUIT_OPEN','user-action-required'],
    ['handoffDrift','HARD_OVERFLOW_ROTATE_DRIFT_READONLY','automatic-handoff'],
    ['hasUnverifiedMutation','HARD_OVERFLOW_ROTATE_UNVERIFIED','automatic-handoff'],
    ['verifiedAwaitingDelivery','HARD_OVERFLOW_ROTATE_DELIVERY','automatic-handoff'],
  ] as const
  for(let mask=0;mask<2**ordered.length;mask++){
    const blockers={...s.blockers};let canEscapeOverflow=true
    for(const [i,[key]] of ordered.entries()){
      if(key==='circuit')canEscapeOverflow=!(mask&(1<<i))
      else blockers[key]=Boolean(mask&(1<<i))
    }
    const actual=evaluateHardOverflow({...s,blockers,circuitBreaker:{canEscapeOverflow}})
    const expected=ordered.find((_,i)=>Boolean(mask&(1<<i)))
    assert.equal(actual.reasonCode,expected?.[1]??'HARD_OVERFLOW_ROTATE_CLEAN')
    assert.equal(actual.recoveryClass,expected?.[2]??'automatic-handoff');assert.ok(actual.userAction.length)
  }
})
