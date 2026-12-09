import assert from 'node:assert/strict'
import test from 'node:test'
import {ProjectAgent} from './project-agent.ts'
import {bindDshWindows} from './dsh-window-adapter.ts'
import {replayHost} from './execution-acceptance/window-replay-host.mjs'
import {randomUUID as rotationId} from 'node:crypto'
import {mkdtempSync as makeRotationDir,mkdirSync as createRotationDir,rmSync as removeRotationDir,writeFileSync as writeRotationFile} from 'node:fs'
import {tmpdir as rotationTemp} from 'node:os'
import {join as rotationPath,dirname as rotationParent} from 'node:path'
import {Store as RotationStore,composerAgentId as rotationOwner} from './state.ts'
import {startLoop as startRotationLoop} from './execution-loop.ts'
import {digest as rotationHash,now as rotationNow} from './continuity.ts'
import {ProjectTools as RotationTools,collectWindowFacts} from './project-tools.ts'
import {CognitionManager as RotationCognition} from './cognition-manager.ts'
import {cognitionAdapter as rotationAdapter} from './cognition-adapter.ts'
import {createWindowRuntimeContext,attemptGroupKey} from './observation-controller.ts'
import {workingContext as rotationWorkingContext,WORKING_BYTES} from './working-context.ts'
import {admittedToolsDigest,mutationEvidenceDigest,mutationKey,projectWireEnvelope} from './window-snapshot.ts'
import {decideWindow as decideRotation} from './window-policy.ts'
import {noteHistoryAppend} from './tool-contract.ts'
import {pruneAdoptedBaselines} from './tool-admission.ts'
import {RequestAdmission as RotationAdmission} from './request-admission.ts'

function rotationFixture(t){
  const temp=makeRotationDir(rotationPath(rotationTemp(),'hippo-rotation-fixture-')),file=rotationPath(temp,'workbench.sqlite'),root=rotationPath(temp,'project')
  createRotationDir(root)
  let store=new RotationStore(file,64)
  const window=rotationId(),requestId=rotationId(),route={modelId:'offline',modelLabel:'local fixture',parentId:null}
  const task=store.submit(rotationOwner,'rotation',[],requestId,10,[{from:'user',text:'fixture',time:rotationNow(),delivery:'sent',requestId,...route}],
    {native:true,prompt:'fixture',project:root,threadId:rotationId(),...route})
  store.change(task.id,'fixture.start','root session',(rt,row)=>{
    startRotationLoop(row,root,'owner');row.state='working';row.childId=window
    rt.loop.window=window;rt.loop.generation=1
    rt.windows.push({id:window,reason:'initial',start:rotationNow(),goal:1,cursor:0,trigger:'initial'})
  })
  t.after(()=>{store.close();assert.equal(rotationParent(temp),rotationTemp());removeRotationDir(temp,{recursive:true,force:true,maxRetries:3})})
  return {root,id:task.id,window,get store(){return store},row:()=>store.task(task.id),
    reopen(){store.close();store=new RotationStore(file,64)},
    snapshot(readTools=()=>[],windowId=window){return collectWindowFacts(store,task.id,root,root,windowId,1,readTools)}}
}
const emptyProjection={factsRevision:1,envelopeSyncWorkingBytes:0}
const stableDecision=()=>({state:'STUCK',advisory:'Inspect the existing result.'})

test('live failure projection distinguishes rule rejection, observed failure, interruption and witnessed supersession',t=>{
  const f=rotationFixture(t),path='private.ts'
  const make=(label,phase,effect='read-only',reason)=>{
    const id='job-'+rotationId(),time=rotationNow()
    f.store.change(f.id,'fixture.operation','registered tool',rt=>{
      const op={id,actor:'main',owner:f.row().agentId,task:f.id,agent:f.row().agentId,goal:rt.goal,semantic:label,inputDigest:rotationHash(label),
        name:'read',source:'native',capability:effect==='unknown'?'shell':'file.read',target:path,
        calls:[{session:f.window,window:f.window}],phase,effect,created:time,ended:time,reason,resultFailed:phase!=='CONFIRMED'}
      noteHistoryAppend(rt,'operations',id);(rt.toolOperations??=[]).push(op)
      const output='sensitive fixture receipt '+label
      noteHistoryAppend(rt,'jobs',id);rt.jobs.push({id,actor:'main',window:f.window,goal:rt.goal,name:op.name,path,label,status:phase==='CONFIRMED'?'succeeded':
        phase==='UNKNOWN'?'unknown':'failed',start:time,end:time,resultDigest:rotationHash(output),output})
    })
    return id
  }
  make('rule','REJECTED','idempotent-write','TOOL_SCOPE')
  make('failed','FAILED');make('canceled','REJECTED','read-only','WINDOW_RETIRED')
  make('repaired','FAILED');make('repaired','CONFIRMED')
  make('opaque-failure','FAILED','unknown')
  make('in-flight','UNKNOWN','unknown')
  const before=rotationWorkingContext(f.store,f.row(),{budget:6000})
  for(const label of ['REJECTED [Host rule rejected]','FAILED [Observed failure · cause unverified]','TRANSIENT','SUPERSEDED','[H3_REPLAY_LOCKED]'])assert.ok(before.includes(label),label)
  for(const field of ['symptom','rootCause','revisit_when','avoid','repairRef'])assert.ok(before.includes('"'+field+'"'))
  assert.match(before,/\[H3_REPLAY_LOCKED\] J\d+/u)
  assert.ok(!before.includes('sensitive fixture receipt in-flight'))
  f.store.trust.save({category:'file',action:'read',risk:'read',path,allowed:false})
  const after=rotationWorkingContext(f.store,f.row(),{budget:6000})
  assert.ok(!after.includes('sensitive fixture receipt'));assert.ok(after.includes('[H3_REPLAY_LOCKED] tool decision'))
  assert.ok(!after.includes('SUPERSEDED'))
})

function appendFixtureWrite(f,from,to){
  const id='job-'+rotationId(),path='auth.ts',time=rotationNow()
  f.store.change(f.id,'tool.receipt','recorded native write',rt=>{
    const op={id,task:f.id,owner:f.row().agentId,agent:f.row().agentId,actor:'main',goal:rt.goal,originGoal:rt.goal,originWindow:f.window,
      calls:[{window:f.window,session:f.window,generation:1}],name:'write',capability:'file.write',source:'@deepseek-ai/dsh-tool-fs',
      effect:'idempotent-write',target:path,semantic:id,phase:'CONFIRMED',ended:time,created:time,mutationSeq:(f.row().revision??0)+1,
      mutationBodyStarted:true,mutationPaths:[{location:'cwd',path,canonicalKey:path,beforeSha:rotationHash(from),afterSha:rotationHash(to)}]}
    op.mutationEvidenceSha256=mutationEvidenceDigest(op)
    noteHistoryAppend(rt,'operations',id);(rt.toolOperations??=[]).push(op)
    noteHistoryAppend(rt,'jobs',id);rt.jobs.push({id,actor:'main',window:f.window,name:'write',path,goal:rt.goal,label:'write',start:time,end:time,status:'succeeded'})
  })
}
function adoptionFixture(t){
  const f=rotationFixture(t)
  writeRotationFile(rotationPath(f.root,'auth.ts'),'external')
  appendFixtureWrite(f,'old','intended')
  const snap=f.snapshot(),m=snap.mutations.driftItems.find(item=>item.path==='auth.ts')
  assert.ok(m);assert.notEqual(m.pathMutationSeq,'unknown')
  const key=mutationKey(m.location,m.canonicalKey),entry={windowId:f.window,contractRevision:snap.contractRevision,canonicalKey:m.canonicalKey,
    adoptedSha:m.liveSha,pathMutationSeq:m.pathMutationSeq}
  return {f,key,entry,adopt:()=>new Map([[key,{...entry}]])}
}
test('T-48 active adoption validates the window, contract, canonical path, digest and write sequence',t=>{
  const {f,key,entry,adopt}=adoptionFixture(t),s=f.snapshot(),pins=adopt()
  pruneAdoptedBaselines(pins,s);assert.equal(pins.size,1)
  for(const [field,value] of Object.entries({windowId:'other',contractRevision:'other',canonicalKey:'other.ts',adoptedSha:rotationHash('other'),pathMutationSeq:'unknown'})){
    pins.set(key,{...entry,[field]:value});pruneAdoptedBaselines(pins,s);assert.equal(pins.size,0,field)
  }
})
test('T-56 read, grep, checks and task streaming preserve a real per-path adoption across task revisions',t=>{
  const {f,key,entry,adopt}=adoptionFixture(t),pins=adopt(),initial=f.row().revision
  for(const name of ['read','grep','hippo_evidence']){
    const id='job-'+rotationId()
    f.store.change(f.id,'job.settled',name,rt=>{
      noteHistoryAppend(rt,'jobs',id);rt.jobs.push({id,actor:'main',window:f.window,name,path:'other.ts',goal:1,label:name,start:rotationNow(),status:'succeeded'})
    })
  }
  f.store.change(f.id,'tool.receipt','completed unchanged check',rt=>{
    const id='job-'+rotationId(),time=rotationNow()
    noteHistoryAppend(rt,'operations',id);rt.toolOperations.push({id,task:f.id,actor:'main',owner:f.row().agentId,agent:f.row().agentId,
      goal:1,originWindow:f.window,calls:[{window:f.window,session:f.window,generation:1}],name:'pwsh',capability:'shell',source:'native',
      semantic:id,effect:'read-only',phase:'CONFIRMED',ended:time,workspaceScanComplete:true,mutationPaths:[]})
    noteHistoryAppend(rt,'jobs',id);rt.jobs.push({id,actor:'main',window:f.window,name:'pwsh',command:'npm test',goal:1,label:'check',start:time,end:time,status:'succeeded'})
  })
  f.store.change(f.id,'task.stream','new rendered text',()=>{})
  const snapshot=f.snapshot()
  assert.ok(snapshot.factsRevision>initial);assert.equal(snapshot.contractRevision,entry.contractRevision)
  pruneAdoptedBaselines(pins,snapshot);assert.equal(pins.size,1)
  appendFixtureWrite(f,'intended','new intended')
  pruneAdoptedBaselines(pins,f.snapshot());assert.equal(pins.has(key),false)
})
test('T-57 Store reopen reconstructs contract digest and an old window cannot reauthorize a new one',t=>{
  const {f,entry,adopt}=adoptionFixture(t)
  f.reopen()
  assert.equal(f.snapshot().contractRevision,entry.contractRevision)
  const old=adopt(),fresh=f.snapshot(()=>[],rotationId())
  pruneAdoptedBaselines(old,fresh);assert.equal(old.size,0)
  f.store.change(f.id,'contract.changed','owner restricted edits',rt=>{rt.loop.contract.editPaths=['other.ts']})
  const changed=f.snapshot();assert.notEqual(changed.contractRevision,entry.contractRevision)
  const prior=adopt();pruneAdoptedBaselines(prior,changed);assert.equal(prior.size,0)
  f.reopen();assert.equal(f.snapshot().contractRevision,changed.contractRevision)
})
test('T-35 long mandatory context survives the optional budget, allowance alone never retires, and H2 rejects exact overflow',t=>{
  const f=rotationFixture(t)
  f.store.change(f.id,'contract.owner','mandatory evidence',rt=>{rt.loop.contract.objective='必须保留'.repeat(900)})
  const text=rotationWorkingContext(f.store,f.row())
  assert.ok(Buffer.byteLength(text)>WORKING_BYTES);assert.ok(text.includes('必须保留'.repeat(900)))
  const estimate=projectWireEnvelope(text,[90,130])
  const decision=decideRotation({capacity:1000,capacitySource:'provider',basis:900,fixed:10,packet:1,output:50,samples:[],recoveryCalls:0,
    rereadTokens:0,horizon:1,checkpoint:false,recoverable:true,busy:false,fragile:false,progress:true,estimatedAsyncTailAllowance:estimate.estimatedAsyncTailAllowance})
  assert.equal(decision.approaching,true);assert.equal(decision.action,'keep')
  const gate=new RotationAdmission({store:f.store,taskId:f.id,current:()=>true,signal:new AbortController().signal,capacity:1000,effort:null,
    identity:{taskId:f.id,taskOwnerAgentId:f.row().agentId,agentId:f.row().agentId,windowId:f.window,actor:'main',sessionId:f.window,generation:1,turn:1,step:1,iteration:1},
    model:'gpt-offline-fixture'}, {model:'gpt-offline-fixture',messages:[],max_tokens:50})
  gate.prepare()
  const hash=rotationHash(text)
  assert.throws(()=>gate.admit({provider:'https://api.openai.com/v1/responses',model:'gpt-offline-fixture',effort:null,bytes:10,input:960,output:50,
    sha256:hash,messagesSha256:hash,toolsSha256:hash,countSource:'provider'}),e=>e.code==='CONTEXT_WINDOW_EXCEEDED')
  assert.equal(f.row().runtime.charges.length,0)
})

test('T-31 real Host admission and adapter stream commit one DSH step and peek has no ledger effects',async t=>{
  const f=rotationFixture(t),context=createWindowRuntimeContext(f.window,1),abort=new AbortController()
  const tools=new RotationTools(f.store,{}, {},f.id,f.root,f.root,f.window,'main',{current:()=>true},abort.signal,64000,{},undefined,undefined,undefined,context)
  const manager=new RotationCognition(f.store,{ownerMethods:()=>[]},{home:f.root,python:'unused'})
  const sent=[],adapter=rotationAdapter({async *stream(input){sent.push(input)}},manager,f.id,'offline',false,f.window,undefined,context)
  const session={id:f.window,requestContext:()=>({contextWindow:65536}),requestHeader:()=>undefined,snapshotEvents:()=>[{type:'step/start',data:{turn:4,step:2}}]}
  const input={provider:'local',model:'offline',sessionId:f.window,messages:[{role:'user',content:[{type:'text',text:'fixture'}]}],tools:[],signal:abort.signal}
  tools.admit(input,session,()=>assert.fail('ample capacity must keep the original session'))
  const key=attemptGroupKey(f.window,1,4,2),record=context.peek(key)
  assert.ok(record);assert.equal(context.metrics().committedAttemptCount,1)
  const before=structuredClone(context.observationLedger.summary)
  for await(const _ of adapter.stream(input)){}
  assert.equal(sent.length,1);assert.equal(context.peek(key),record)
  for(let i=0;i<5;i++)context.peek(key)
  assert.deepEqual(context.observationLedger.summary,before);assert.equal(context.metrics().committedAttemptCount,1)
  context.close();assert.equal(context.metrics().estimatedCommittedAttemptBytes,0)
})
test('T-41 synchronous reentry and overlapping callers cannot sample a step twice',async()=>{
  const ctx=createWindowRuntimeContext('w',4),a=attemptGroupKey('w',4,2,1),b=attemptGroupKey('w',4,2,2)
  let samples=0
  const sample=()=>{samples++;return stableDecision()}
  ctx.commitTurn(a,'same',()=>{
    assert.throws(()=>ctx.commitTurn(a,'same',sample,emptyProjection),/IN_PROGRESS/u)
    return sample()
  },emptyProjection)
  await Promise.all([a,b,a,b].map(key=>Promise.resolve().then(()=>ctx.commitTurn(key,'same',sample,emptyProjection))))
  assert.equal(samples,2);assert.equal(ctx.metrics().committedAttemptCount,2)
  ctx.close()
})
test('T-47 changed projection on a retry preserves the original observation and emits a mismatch diagnostic',()=>{
  const ctx=createWindowRuntimeContext('w',1),codes=[]
  const committed=ctx.commitTurn('step','original',stableDecision,emptyProjection)
  const retry=ctx.commitTurn('step','changed',()=>assert.fail('same step resampled'),emptyProjection,code=>codes.push(code))
  assert.equal(retry.status,'mismatch');assert.deepEqual(codes,['ATTEMPT_PROJECTION_MISMATCH'])
  assert.equal(retry.decision,committed.decision);assert.equal(ctx.stepProjections.get('step').projectionRevision,1)
  assert.equal(ctx.peek('step').committedTailIdentity,'original');ctx.close()
})
test('T-55 eviction of step projections keeps exact late-retry tombstones until close',t=>{
  const ctx=createWindowRuntimeContext('window',1)
  let commits=0
  const sample=()=>{commits++;return stableDecision()}
  const first=ctx.commitTurn('A','a',sample,emptyProjection)
  for(let i=0;i<5;i++)ctx.commitTurn('new'+i,'b',sample,emptyProjection)
  assert.equal(ctx.stepProjections.has('A'),false);assert.equal(ctx.stepProjections.size,4)
  assert.equal(ctx.commitTurn('A','a',sample,emptyProjection).status,'reused')
  assert.equal(ctx.commitTurn('A','changed',sample,emptyProjection).decision,first.decision)
  assert.equal(commits,6);t.diagnostic(JSON.stringify(ctx.metrics()));ctx.close()
  assert.equal(ctx.metrics().committedAttemptCount,0);assert.equal(ctx.stepProjections.size,0)
})
test('T-51 cold uncertainty has zero history weight and a measured zero remains a real sample',()=>{
  for(const history of [[],[17],[0]]){
    const wire=projectWireEnvelope('海马体',history)
    assert.equal(wire.envelopeSyncWorkingBytes,9);assert.equal(wire.uncertaintyColdStart,true)
    assert.equal(wire.uncertaintySampleCount,history.length);assert.equal(wire.uncertainty_hist,0)
  }
  assert.equal(projectWireEnvelope('x',[0,0]).uncertaintyColdStart,false)
  assert.equal(projectWireEnvelope('x',[9,17]).uncertainty_hist,17)
})
test('T-70 trust and ordered admitted tools changing during snapshot I/O retry once then refuse mixed facts',t=>{
  const f=rotationFixture(t),revision=f.row().revision
  let calls=0
  const schemas=[{name:'read',description:'read',parameters:{}},{name:'grep',description:'search',parameters:{}}]
  const snap=f.snapshot(()=>{
    if(++calls===2)f.store.trust.save({category:'file',action:'read',risk:'read',path:'private.txt',allowed:false})
    return calls>1?schemas.slice(0,1):schemas
  })
  assert.equal(calls,4);assert.equal(snap.factsRevision,revision)
  assert.equal(snap.toolsSchemaDigest,admittedToolsDigest(schemas.slice(0,1)))
  assert.equal(snap.trustRestrictionsDigest,f.snapshot().trustRestrictionsDigest)
  calls=0
  const originalContract=snap.contractRevision
  const trustOnly=f.snapshot(()=>{
    if(++calls===2)f.store.trust.save({category:'file',action:'read',risk:'read',path:'second.txt',allowed:false})
    return schemas
  })
  assert.equal(calls,4);assert.notEqual(trustOnly.contractRevision,originalContract)
  let toggles=0
  assert.throws(()=>f.snapshot(()=>++toggles%2?schemas:[...schemas].reverse()),e=>e.code==='WINDOW_FACTS_CHANGED')
  assert.equal(toggles,4);assert.equal(f.row().revision,revision)
})
test('Host snapshot preserves executor-wrapped wire tools and rejects revoked native backing definitions',async t=>{
  const f=rotationFixture(t),signal=new AbortController().signal,agent={session:{id:f.window}},events=new Map()
  const tools=new RotationTools(f.store,{}, {},f.id,f.root,f.root,f.window,'main',{current:()=>true},signal,64000)
  const live=new Map([['read',{}],['grep',{}]])
  tools.bind({on:(event,callback)=>events.set(event,callback),tools:{get(){},bindOperations(){}}},agent,1)
  await events.get('system-prompt/assemble')({}, {scope:agent,toolSet:{view:()=>new Map(live)}},async()=>({}))
  const wire=[{name:'run_code',description:'Execute the two admitted tools',parameters:{type:'object'}},{name:'runtime_schema',description:'Additional Host provider',parameters:{type:'object'}}]
  tools.admit({model:'offline',provider:'fixture',tools:wire,sessionId:f.window,messages:[]},
    {id:f.window,requestContext:()=>({contextWindow:65536}),requestHeader:()=>undefined},()=>assert.fail('unexpected rotate'))
  assert.equal(tools.rotationSnapshot().toolsSchemaDigest,admittedToolsDigest(wire))
  live.delete('grep')
  assert.throws(()=>tools.rotationSnapshot(),e=>e.code==='WINDOW_FACTS_CHANGED')
})

for(const binding of ['legacy','h1']) test(binding+' window lifecycle, steering, native endings and durable receipts',async()=>{
  const cwd=process.cwd(),engine=replayHost(cwd,'window'),cancel=new AbortController(),revoked=new AbortController()
  const messages=[],received=[],row={id:'task',agentId:'peer',compose:{modelId:'dsh:fixture',windowBinding:binding},runtime:{jobs:[
    {id:'already-admitted',actor:'main',window:'window'},{id:'unrelated',actor:'main',window:'another'}]},messages}
  const windows=bindDshWindows(new ProjectAgent(engine.context,engine.models))({store:{task:()=>row},taskId:'task',cwd,home:cwd,windowBytes:96000})
  const identity={taskId:'task',agentId:'peer',windowId:'window',actor:'main',generation:7}
  const req={identity,cwd,contextGeneration:2,signal:cancel.signal,revoked:revoked.signal,resume:false,current:()=>!revoked.signal.aborted,
    received:id=>{received.push(id);messages.push({window:'window',mailId:id})},inference(){},mode(){}}
  const output=[]
  const win=await windows.open(req,m=>output.push(m))
  const emit=(type,data)=>engine.emit({type,data})
  assert.deepEqual(engine.calls.slice(0,2),[['open','window'],['flush',true]])
  win.send({text:'first'});emit('turn/start',{});win.send({text:'steer'})
  emit('tool/call',{name:'read',callId:'original-call',arguments:'{"file_path":"source"}'})
  emit('tool/result',{message:{toolCallId:'original-call',content:[{type:'text',text:'data'}]}})
  emit('assistant/message',{message:{content:[{type:'text',text:'candidate'}]}})
  emit('turn/end',{reason:{kind:'completed'}})
  assert.deepEqual(output.map(m=>[m.from,m.toolCallId,m.output]),[['tool','original-call',undefined],['tool','original-call','data'],['assistant',undefined,undefined]])
  await win.whenIdle();await win.flush()
  assert.deepEqual(win.result(),{identity,sessionRef:'window',candidate:'candidate',end:{kind:'completed'},cancelled:false,toolJobRefs:['already-admitted'],consumedMessageIds:[]})
  win.send({text:'next'})
  assert.deepEqual(engine.calls.filter(c=>['submit','steer'].includes(c[0])).map(c=>c[0]),['submit','steer','submit'])
  const mail=id=>emit('user/message',{id,source:{kind:'agent-message'}})
  engine.flushable(false);mail('not-durable');await new Promise(ok=>setImmediate(ok))
  assert.deepEqual(received,[]);await assert.rejects(win.flush(),e=>e.code==='SESSION_FLUSH')
  engine.flushable(true);mail('durable');await new Promise(ok=>setImmediate(ok))
  assert.deepEqual(win.result().consumedMessageIds,['durable']);assert.equal(await windows.peerConsumed('window','durable'),true)
  emit('turn/start',{});assert.equal(win.result().candidate,'')
  for(const kind of ['error','blocked','interrupted','max-tokens','forked','aborted']){
    const reason=kind==='error'?{kind,error:{code:'UNKNOWN',message:'original failure',status:429,providerRetryAfterMs:250,requestId:'trace-id'}}:kind==='aborted'?{kind,reason:{kind:'user'}}:{kind}
    emit('turn/end',{reason});assert.equal(win.result().end.kind,kind)
    if(kind==='error')assert.deepEqual(win.result().end.error,reason.error)
    if(kind==='aborted')assert.equal(win.result().end.cancellation,'user')
  }
  emit('turn/end',{reason:{kind:'aborted',reason:{kind:'hook',reason:'hook detail'}}})
  assert.equal(win.result().end.cancellationDetail,'hook detail')
  revoked.abort();assert.equal(engine.calls.filter(c=>c[0]==='cancel').length,0)
  cancel.abort();assert.equal(win.result().cancelled,true)
  assert.deepEqual(engine.calls.filter(c=>c[0]==='cancel'),[['cancel','user']]);assert.throws(()=>win.send({text:'late'}))
  await Promise.all([win.close(),win.close()]);assert.equal(engine.calls.filter(c=>c[0]==='dispose').length,1)
  const reopened=await windows.open({...req,signal:new AbortController().signal,resume:true,identity:{...identity,generation:8}},()=>{})
  assert.equal(reopened.result().sessionRef,'window');assert.equal(reopened.result().identity.generation,8)
  await reopened.close();assert.equal(engine.calls.filter(c=>c[0]==='resume').length,1)
  engine.flushable(false);await assert.rejects(windows.open({...req,signal:new AbortController().signal},()=>{}),e=>e.code==='SESSION_FLUSH')
  assert.equal(engine.calls.filter(c=>c[0]==='unregister').length,3)
})

import * as lifeFs from 'node:fs'
import {tmpdir as lifeTemp} from 'node:os'
import {join as lifePath} from 'node:path'
import {randomUUID as lifeId} from 'node:crypto'
import {ProjectRun,verifyWindowAttachments} from './project-run.ts'
import {Store as LifeStore,composerAgentId as lifeOwner} from './state.ts'
import {digest as lifeHash} from './continuity.ts'
import {ProjectTools as LifeTools,collectWindowFacts as lifeSnapshot} from './project-tools.ts'
import {admittedToolsDigest as lifeSchemas} from './window-snapshot.ts'
import {ComposerInputs as LifeInputs} from './composer-input.ts'
import {SessionPersistenceNotFoundError as MissingLifeSession} from '@deepseek-ai/dsh-session-persistence'

const lifePython=process.env.HIPPO_TEST_PYTHON??process.env.HIPPO_PYTHON??'python'
const lifeCatalog=[{name:'hippo_evidence',description:'Read fixture evidence',parameters:{type:'object'}}]
const lifeCaps=(request,capacity=128000)=>({capacity,fingerprint:{
  candidateWindowId:request.identity.windowId,candidateGeneration:request.identity.generation,provider:'offline',
  model:'local-test',protocol:'offline',toolsSchemaDigest:lifeSchemas(lifeCatalog),evidenceToolAvailable:true,
  permissionCapabilities:['read','write'],mediaSupport:['text'],verifiedAttachments:[],missingAttachments:[],
}})
const lifeInput=(text,attachments)=>({from:'user',text,time:new Date().toISOString(),delivery:'pending',
  requestId:lifeId(),modelId:'local-test',modelLabel:'fixture',parentId:null,...(attachments?{attachments}:{})})
const lifeOverflow={action:'rotate',reason:'physical context limit',reasonCode:'HARD_OVERFLOW_ROTATE_CLEAN',
  capacity:128000,capacitySource:'provider',basis:130000,input:130000,fresh:32,outputReserve:64,growth:0,uncertainty:0,horizon:1,
  cacheShare:null,recoveryCalls:0,rereadTokens:0,providerOverhead:0}
async function lifeUntil(predicate,h){
  const end=Date.now()+12000
  while(!predicate()){
    if(h?.error)throw h.error
    if(h?.settled)throw new Error('run already settled: '+h.row().state+' '+(h.row().runtime?.heldDecision?.reasonCode??h.row().error))
    if(Date.now()>end)throw Error('offline lifecycle checkpoint timed out')
    await new Promise(resolve=>setTimeout(resolve,3))
  }
}
function lifeFixture(t,{attachments,surface='chat',native}={}){
  const dir=lifeFs.mkdtempSync(lifePath(lifeTemp(),'hippo-life-')),cwd=lifePath(dir,'project'),logs=lifePath(dir,'native')
  lifeFs.mkdirSync(cwd);lifeFs.mkdirSync(logs)
  const db=lifePath(dir,'state.sqlite'),h={dir,cwd,logs,db,opened:[],inspected:[],capacity:128000,controller:new AbortController(),settled:false}
  const openStore=()=>new LifeStore(db,1000,'h1','h2','h3')
  h.store=openStore()
  const modelId=native?.modelId??(native?'local:replay:offline':'local-test')
  h.id=h.store.submit(lifeOwner,'Lifecycle',[],lifeId(),10,[{...lifeInput('Review this task',attachments),modelId}],
    {native:true,...(surface?{surface}:{}),prompt:'Review this task',modelId,modelLabel:'fixture',project:cwd,parentId:null}).id
  h.row=()=>h.store.task(h.id)
  h.change=(event,fn)=>h.store.change(h.id,'fixture.'+event,event,fn)
  h.file=id=>lifePath(logs,id+'.json')
  h.writeLog=(id,events)=>lifeFs.writeFileSync(h.file(id),JSON.stringify(events))
  h.lib={cognitiveEnabled:()=>false,restorePins:row=>row,saveCognitiveProgress(){},enqueue(){}}
  if(native){
    h.nativeOptions={capacity:h.capacity,textOnly:true,logs,...native}
    h.permission={mode:'workspace-write',approval:'ask'}
    h.nativeOptions.services??={
      sandboxPolicy:{resolve:()=>({mode:h.permission.mode,workspaceRoot:cwd})},
      approval:{overrideOf:()=>undefined,config:{get policy(){return h.permission.approval}}},
    }
    const replay=replayHost(cwd,h.nativeOptions)
    h.opened=replay.opened;h.inspected=replay.inspected
    const agent=new ProjectAgent(replay.context,replay.models)
    h.bind=()=>bindDshWindows(agent,h.inputs)({
      store:h.store,taskId:h.id,library:h.lib,operations:{origin:'offline'},cwd,home:dir,windowBytes:96000,desktop:{learning:false},
    })
  }else installLifeTestWindows(h)
  h.rebuild=()=>{
    if(h.bind)h.windows=h.bind()
    h.run=new ProjectRun(h.store,h.windows,h.lib,h.operations??{origin:'offline'},h.id,cwd,dir,h.controller.signal,lifePython,{learning:false},undefined,false,false,h.inputs)
  }
  h.start=(explicitRetry=true)=>{
    h.rebuild();h.error=undefined;h.settled=false
    if(explicitRetry)h.store.update(h.id,{state:'working',stage:'preparing'},'fixture.start','offline')
    h.work=h.run.run('').then(value=>{h.settled=true;return value},error=>{h.error=error;h.settled=true;throw error})
    void h.work.catch(()=>{})
    return h.work
  }
  h.waitActive=async n=>{await lifeUntil(()=>h.opened[n]?.sent,h);return h.opened[n]}
  h.follow=text=>{const msg={...lifeInput(text),modelId};h.store.continueProject(h.id,msg);h.run.deliver(msg)}
  h.restart=()=>{h.store.close();h.store=openStore();h.rebuild()}
  h.events=type=>h.store.snapshot().events.filter(e=>e.type===type)
  h.facts=win=>lifeSnapshot(h.store,h.id,cwd,dir,win.id,win.generation,
    ()=>native?win.assemblies?.at(-1)?.tools:lifeSchemas(lifeCatalog))
  t.after(async()=>{h.controller.abort();for(const win of h.opened)win.idle.resolve();try{await h.work}catch{}h.store.close();lifeFs.rmSync(dir,{recursive:true,force:true})})
  return h
}
// Synthetic adapters are also needed for the explicit preflight and fault-injection contracts.
function installLifeTestWindows(h){
  const {dir}=h
  h.authorize=async request=>{
    const cap=lifeCaps(request,h.capacity)
    const inputs=await verifyWindowAttachments(h.store,h.id,h.inputs,request.revoked)
    return {...cap,fingerprint:{...cap.fingerprint,...inputs}}
  }
  h.windows={
    defaultPreset:()=> 'default',peerConsumed:async()=>false,answerInteraction(){},
    async inspectSession(id){
      h.inspected.push(id)
      return lifeFs.existsSync(h.file(id))?JSON.parse(lifeFs.readFileSync(h.file(id),'utf8')):[]
    },
    async prepareCandidate(request){return h.authorize(request)},
    async open(request){
      const {windowId:id,generation}=request.identity,openingCapabilities=await h.authorize(request)
      const win={request,id,generation,inputs:[],idle:Promise.withResolvers(),sent:false,closed:false,
        caps:()=>h.authorize(request),turn:{kind:'completed'}}
      h.opened.push(win);h.writeLog(id,[{type:'hippocampus/window',seq:0,data:{task:h.id,window:id,generation}}])
      assert.equal(request.current(),false,'candidate may not write during native open')
      await h.onOpen?.(win)
      return {openingCapabilities,candidateCapabilities:()=>win.caps(),async flush(){await h.onFlush?.(win)},
        async close(){win.closed=true},whenIdle:()=>win.idle.promise,whenSettled:()=>win.idle.promise,context(){},setPlan(){},async command(){},
        learningCapabilities:async()=>({tools:['hippo_evidence'],native:[]}),
        send(message){assert.equal(request.current(),true);win.inputs.push(message);win.sent=true},
        saveTranscript(){const path=lifePath(dir,'tasks',h.id,'windows');lifeFs.mkdirSync(path,{recursive:true})
          const file=lifePath(path,id+'.transcript.jsonl')
          lifeFs.writeFileSync(file+'.tmp',win.inputs.map(m=>JSON.stringify({role:'user',content:[m.text]})).join('\n'));lifeFs.renameSync(file+'.tmp',file)},
        result:()=>({identity:request.identity,sessionRef:id,cancelled:false,candidate:'Reviewed.',end:win.turn,toolJobRefs:[],consumedMessageIds:[]})}
    },
  }
}
function lifeNativeWrite(h,win,path){
  const actor={session:{id:win.id,snapshotEvents:()=>[{type:'step/start',data:{turn:1,step:1}}]}},definition={name:'write',
    parameters:{type:'object'},output:{schema:{type:'object'},render:()=>[{type:'text',text:'written'}]},
    execute(args){lifeFs.writeFileSync(args.file_path,args.content);return {path:args.file_path,after:args.content}}}
  let boundary
  const scope={on(){},get(){},tools:{get:name=>name==='write'?definition:undefined,bindOperations(_agent,b){boundary=b}}}
  const tools=new LifeTools(h.store,h.lib,{},h.id,h.cwd,h.dir,win.id,'main',win.request,win.request.revoked,64000)
  tools.bind(scope,actor,win.generation)
  const call=lifeId(),full=lifePath(h.cwd,path),exec={agent:actor,name:'write',callId:call,rootCallId:call,
    token:{},arguments:{file_path:full,content:'updated '+path},signal:h.controller.signal}
  const lease=boundary.prepare(exec,definition,'@deepseek-ai/dsh-tool-fs')
  lease.policy('allow');lease.admit(definition);lease.beforeBody(definition)
  return ()=>{const value=definition.execute(exec.arguments)
    const result={content:definition.output.render(value),isError:false,value}
    lease.returned(result);lease.beforePost(result);lease.finish(result)
  }
}
async function lifeDrain(t,number){
  const h=lifeFixture(t,{surface:null})
  h.start();const first=await h.waitActive(0),writes=[]
  for(let i=0;i<number;i++)writes.push(lifeNativeWrite(h,first,'file-'+i+'.ts'))
  h.follow('Inspect the updated source')
  assert.equal(h.run.windowLifecycle.phase,'DRAINING');assert.equal(first.request.revoked.aborted,true)
  if(number>1)h.follow('Verify the latest source changes')
  assert.equal(h.opened.length,1)
  for(const finish of writes)finish()
  first.idle.resolve()
  const second=await h.waitActive(1),facts=h.facts(second)
  assert.equal(second.generation,2);assert.equal(facts.goal,number>1?3:2)
  assert.equal(facts.mutations.matchedUnverified.length,number)
  for(const item of facts.mutations.matchedUnverified){
    assert.deepEqual(item.originGoals,[1]);assert.deepEqual(item.originWindows,[first.id]);assert.equal(item.settledDuringDrain,true)
  }
  assert.deepEqual(h.row().runtime.windows.map(w=>w.goal),[1,facts.goal])
  const refs=facts.mutations.matchedUnverified.map(m=>m.latestSeq);assert.deepEqual([...refs].sort((a,b)=>a-b),refs)
  second.idle.resolve();await h.work
}
test('T-14 an admitted native write settles during DRAINING and appears in the next Goal snapshot',t=>lifeDrain(t,1))
test('T-15 two follow-ups drain multiple writes into Goal 3 without an intermediate generation',t=>lifeDrain(t,2))
test('an explicit new owner goal keeps unknown workspace and external operations fenced after retiring its main request',async t=>{
  const h=lifeFixture(t,{surface:null})
  h.start()
  const old=await h.waitActive(0),now=new Date().toISOString()
  h.change('original-request-and-effects',rt=>{
    rt.charges.push({id:'in-flight-main',actor:'main',model:'local-test',local:true,window:old.id,goal:1,
      start:now,state:'reserved',maximumNano:109,phase:'execution',contextBytes:10,
      attempt:{windowId:old.id,generation:old.generation,actor:'main',requestId:'original/main/1',stage:'dispatched',dispatchedAt:now}})
    rt.jobs.push({id:'unsettled-write',name:'write',actor:'main',window:old.id,goal:1,start:now,status:'unknown'})
    rt.operations.push({id:'lost-external',origin:'prior-configured-service',verb:'create',status:'unknown',start:now})
  })
  h.follow('Deliver the revised answer without changing the project')
  assert.equal(old.request.revoked.aborted,true)
  h.change('request-retired',rt=>{
    const charge=rt.charges[0]
    charge.state='unknown';Object.assign(charge.attempt,{stage:'unknown',reason:'WINDOW_RETIRED',retryAllowed:true})
  })
  old.idle.resolve();await h.work
  const r=h.row().runtime
  assert.equal(r.windows[0].transcript,true);assert.equal(h.opened.length,1)
  assert.equal(r.heldDecision.reasonCode,'WINDOW_UNRESOLVED_EFFECT')
  assert.deepEqual(new Set(r.heldDecision.reconcileRef.split(',')),new Set(['unsettled-write','lost-external']))
  assert.equal(r.charges[0].maximumNano,109)
})
test('Phase 2A measures candidate opening separately from old-window draining and idle time',async t=>{
  const h=lifeFixture(t)
  h.start()
  const first=await h.waitActive(0)
  const opened=()=>h.events('window.lifecycle').map(e=>JSON.parse(e.detail))
  const initial=opened()[0]
  assert.equal(initial.outcome,'activated')
  assert.equal(initial.window,first.id)
  for(const key of ['handoffPythonMs','learningCapsMs','cognitivePythonMs','drainMs','rotationElapsedMs'])assert.equal(initial[key],null)
  for(const key of ['dshCreateMs','hostFlushMs','verifyAndActivateMs','totalOpenMs'])assert(Number.isInteger(initial[key])&&initial[key]>=0)
  h.follow('Continue the offline lifecycle check')
  first.idle.resolve()
  const second=await h.waitActive(1)
  const rotated=opened()[1],drain=JSON.parse(h.events('window.drain')[0].detail)
  assert.equal(drain.completed,true)
  assert.equal(rotated.window,second.id)
  assert.equal(rotated.generation,first.generation+1)
  assert.equal(rotated.drainMs,drain.elapsedMs)
  assert(Number.isInteger(rotated.handoffPythonMs))
  assert(rotated.rotationElapsedMs>=rotated.totalOpenMs)
  second.idle.resolve()
  await h.work
  assert.equal(opened().length,2)
})
test('Phase 2A records a blocked opening when closing the rejected candidate fails',async t=>{
  const h=lifeFixture(t),create=h.windows.open.bind(h.windows)
  h.windows.open=async(...args)=>{
    const native=await create(...args)
    return {...native,async close(){await native.close();throw Error('fixture close failed')}}
  }
  h.onFlush=()=>{throw Error('fixture flush failed')}
  await assert.rejects(h.start(),/fixture flush failed/)
  assert.equal(h.row().runtime.heldDecision.reasonCode,'WINDOW_DRAIN_FAILED')
  const events=h.events('window.lifecycle').map(e=>JSON.parse(e.detail))
  assert.equal(events.length,1)
  assert.equal(events[0].outcome,'blocked')
  assert.equal(events[0].verifyAndActivateMs,null)
  assert(Number.isInteger(events[0].hostFlushMs))
})
test('T-22 a follow-up during drain bypasses obsolete Python handoff and generation',async t=>{
  const h=lifeFixture(t);h.start();const old=await h.waitActive(0)
  h.follow('Second goal');h.follow('Third goal')
  assert.equal(h.row().runtime.loop.generation,1);assert.equal(h.events('window.python').length,0)
  old.idle.resolve();const next=await h.waitActive(1)
  assert.equal(next.generation,2);assert.equal(h.row().runtime.loop.contract.goal,3)
  assert.equal(h.events('window.python').map(e=>JSON.parse(e.detail)).filter(e=>e.action==='handoff').length,1)
  next.idle.resolve();await h.work
})
async function lifeSupersede(t,phase){
  const h=lifeFixture(t),entered=Promise.withResolvers(),release=Promise.withResolvers()
  const hook=phase==='flush'?'onFlush':'onOpen'
  let once=true
  h[hook]=async win=>{if(once){once=false;entered.resolve(win);await release.promise}}
  h.start();const abandoned=await entered.promise
  assert.equal(h.run.windowLifecycle.phase,'OPENING');assert.equal(h.row().childId,null)
  assert.doesNotThrow(()=>h.follow('Replace the opening goal'));assert.equal(abandoned.request.revoked.aborted,true)
  release.resolve()
  const active=await h.waitActive(1)
  assert.notEqual(active.id,abandoned.id);assert.equal(active.generation,2);assert.equal(active.request.resume,false)
  assert.equal(h.row().runtime.windows.find(w=>w.id===abandoned.id).trigger,'abandoned-opening')
  const timing=h.events('window.lifecycle').map(e=>JSON.parse(e.detail)).find(row=>row.window===abandoned.id)
  assert.equal(timing.outcome,'abandoned')
  assert.equal(timing.verifyAndActivateMs,null)
  assert.deepEqual(h.inspected,[abandoned.id]);assert.equal(abandoned.sent,false);assert(abandoned.closed)
  active.idle.resolve();await h.work
}
test('T-23 a goal change during final native flush invalidates the candidate without WINDOW_UNCHANGED',t=>lifeSupersede(t,'flush'))
test('T-58 follow-up while the native session exists immediately revokes and archives the opening',t=>lifeSupersede(t,'open'))

import {spawnSync as lifeSpawn} from 'node:child_process'
import {stamp as lifeStamp} from './continuity.ts'
import {noteHistoryAppend as lifeAppend} from './tool-contract.ts'
import {stageShared as lifeStage} from './task-stage.ts'
function lifeAdmit(h,win,extra=[]){
  const native={id:win.id,requestHeader:()=>({tools:lifeCatalog}),requestContext:()=>({contextWindow:128000}),snapshotEvents:()=>[{type:'step/start',data:{turn:1,step:1}}]}
  const query={provider:'offline',model:'local-test',sessionId:win.id,tools:lifeCatalog,maxTokens:256,messages:[{role:'user',source:{kind:'user'},
    content:[{type:'text',text:'Long original request. '.repeat(2400)},...extra]}]}
  const tools=new LifeTools(h.store,h.lib,{},h.id,h.cwd,h.dir,win.id,'main',win.request,win.request.revoked,64000,{},undefined,undefined,h.inputs)
  tools.admit(query,native,win.request.rotate,true)
}
function lifeAttachment(){
  const text='bounded original uploaded evidence',id='sha256:'+lifeHash(text)
  return {text,item:{kind:'file',name:'source.txt',file:{attachmentId:id,name:'source.txt',bytes:Buffer.byteLength(text)}}}
}
function lifeBlob(h,fixture){
  const file=lifePath(h.dir,'attachment-original')
  lifeFs.writeFileSync(file,fixture.text)
  h.inputs=new LifeInputs({readFileStream:()=>lifeFs.createReadStream(file) });return file
}
test('T-36 a valid attachment alias with missing or changed original bytes fails physical verification',async t=>{
  const data=lifeAttachment(),h=lifeFixture(t,{attachments:[data.item]}),file=lifeBlob(h,data)
  h.start();const old=await h.waitActive(0)
  const alias=h.store.handles.issue(h.id,h.row().agentId,{kind:'E',source:'attachment',id:data.item.file.attachmentId,digest:lifeHash(data.text)})
  assert.ok(alias)
  for(const change of [()=>lifeFs.unlinkSync(file),()=>lifeFs.writeFileSync(file,'x'.repeat(data.item.file.bytes))]){
    change()
    assert.deepEqual((await verifyWindowAttachments(h.store,h.id,h.inputs)).missingAttachments,[data.item.file.attachmentId])
    await assert.rejects(h.run.manualRotate(),{code:'ATTACHMENT_UNRECOVERABLE'})
    assert.equal(h.run.windowLifecycle.phase,'ACTIVE');assert(old.request.current());assert.equal(h.opened.length,1)
  }
  old.idle.resolve();await h.work
})
test('T-42 a manual transfer preserves ACTIVE, a post-retirement loss blocks and verified bytes resume',async t=>{
  const data=lifeAttachment(),h=lifeFixture(t,{attachments:[data.item]}),file=lifeBlob(h,data)
  h.start();const old=await h.waitActive(0)
  lifeFs.unlinkSync(file);await assert.rejects(h.run.manualRotate(),{code:'ATTACHMENT_UNRECOVERABLE'})
  assert.equal(old.request.current(),true)
  lifeFs.writeFileSync(file,data.text)
  assert.throws(()=>lifeAdmit(h,old,[{type:'file',attachment:data.item.file}]),{code:'WINDOW_RETIRED'})
  assert.equal(old.request.revoked.aborted,true)
  lifeFs.unlinkSync(file);old.idle.resolve();await h.work
  assert.equal(h.row().state,'blocked');assert.equal(h.row().runtime.pendingWindow,undefined)
  assert.equal(h.row().runtime.heldDecision.reasonCode,'ATTACHMENT_UNRECOVERABLE')
  assert(h.row().runtime.windows.find(w=>w.id===old.id).transcript)
  assert(lifeFs.statSync(lifePath(h.dir,'tasks',h.id,'windows',old.id+'.transcript.jsonl')).size)
  assert.equal(h.opened.length,1)
  h.restart();await h.start();assert.equal(h.opened.length,1)
  lifeFs.writeFileSync(file,data.text);h.start();const reopened=await h.waitActive(1)
  assert.notEqual(reopened.id,old.id);assert.equal(h.row().runtime.heldDecision,undefined)
  assert.deepEqual(h.row().runtime.windows.at(-1).recoverabilityAtOpen.verifiedAttachments.map(x=>x.sha256),[lifeHash(data.text)])
  reopened.idle.resolve();await h.work
})
test('T-25 pending native tools and provider file writes hold the real over-limit request',async t=>{
  const h=lifeFixture(t);h.start();const old=await h.waitActive(0),time=new Date().toISOString(),op='job-'+lifeId()
  h.change('unresolved',r=>{
    r.providerAuxiliary=[{id:'file-issue',kind:'files',method:'POST',stage:'dispatched'}]
    lifeAppend(r,'operations',op);(r.toolOperations??=[]).push({id:op,task:h.id,agent:h.row().agentId,owner:h.row().agentId,actor:'main',goal:r.goal,
      calls:[{session:old.id,window:old.id,generation:1}],name:'issue',source:'fixture',capability:'network.issue',effect:'unknown',phase:'UNKNOWN',target:'receiver',created:time})
  })
  assert.throws(()=>lifeAdmit(h,old),{code:'WINDOW_HARD_LIMIT'})
  assert.equal(h.row().runtime.heldDecision.reasonCode,'HARD_OVERFLOW_UNRESOLVED_EFFECT')
  old.turn={kind:'error',error:{code:'WINDOW_HARD_LIMIT',message:'held'}};old.idle.resolve();await h.work
  assert.equal(h.row().state,'blocked');assert.equal(h.opened.length,1)
  h.restart();await h.start();assert.equal(h.opened.length,1)
})
test('T-26 physically matched patch and shared-stage writes transfer; native image input holds',async t=>{
  const h=lifeFixture(t);h.start();const old=await h.waitActive(0)
  const time=new Date().toISOString(),items=[['file.patch','fix.ts','cwd'],['hippo_stage_file','draft.ts','shared-stage']]
  lifeFs.writeFileSync(lifePath(h.cwd,'fix.ts'),'fixed')
  h.change('shared',(_r,t)=>{t.compose.strategy='shared'})
  lifeStage(h.dir,h.row(),'draft.ts',null,'fixed')
  h.change('writes',r=>{
    for(const [capability,path,location] of items){
      const id='job-'+lifeId(),name=capability==='file.patch'?'apply_patch':capability
      lifeAppend(r,'operations',id);(r.toolOperations??=[]).push({id,task:h.id,agent:h.row().agentId,owner:h.row().agentId,actor:'main',goal:r.goal,
        calls:[{session:old.id,window:old.id,generation:1}],name,source:'fixture',capability,effect:'non-idempotent-write',phase:'CONFIRMED',created:time,ended:time,
        target:path,originWindow:old.id,originGoal:1,originGeneration:1,mutationSeq:h.row().revision+1,mutationPaths:[{location,path,canonicalKey:path,beforeSha:'missing',afterSha:lifeHash('fixed')}]})
      lifeAppend(r,'jobs',id);r.jobs.push({id,name,path,window:old.id,actor:'main',goal:1,start:time,end:time,label:name,status:'succeeded'})
    }
  })
  assert.throws(()=>lifeAdmit(h,old),{code:'WINDOW_RETIRED'})
  assert.equal(h.row().runtime.pendingDecision.reasonCode,'HARD_OVERFLOW_ROTATE_UNVERIFIED')
  old.idle.resolve();const next=await h.waitActive(1)
  assert.deepEqual(h.facts(next).mutations.matchedUnverified.map(x=>x.path).sort(),['draft.ts','fix.ts'])
  const image={attachmentId:'sha256:'+lifeHash('image'),bytes:5,mediaType:'image/png',width:1,height:1}
  assert.throws(()=>lifeAdmit(h,next,[{type:'image',attachment:image}]),{code:'WINDOW_HARD_LIMIT'})
  assert.equal(h.row().runtime.heldDecision.reasonCode,'HARD_OVERFLOW_UNRECOVERABLE_INPUT');assert.equal(h.opened.length,2)
  next.turn={kind:'error',error:{code:'WINDOW_HARD_LIMIT',message:'held'}};next.idle.resolve();await h.work
})
test('T-59 an unconfirmed revoke or failed native drain fences every subsequent writer',async t=>{
  for(const point of ['retire','drain']){
    const h=lifeFixture(t);h.start();const old=await h.waitActive(0)
    if(point==='retire')h.run.retire=()=>{throw Error('injected revoke failure')}
    await h.run.manualRotate()
    assert.equal(old.request.current(),false)
    if(point==='retire')old.idle.resolve()
    else old.idle.reject(Error('injected drain error'))
    await h.work
    assert.equal(h.row().state,'blocked');assert.equal(h.opened.length,1)
    assert.equal(h.row().runtime.heldDecision.reasonCode,point==='retire'?'WINDOW_RETIRE_UNCONFIRMED':'WINDOW_DRAIN_FAILED')
  }
})
test('T-73 failed DRAINING reconciliation survives Store and ProjectRun restart without reopening',async t=>{
  const h=lifeFixture(t)
  h.operations={origin:'offline',async request(){throw Error('injected lookup failure')}}
  h.start();const old=await h.waitActive(0)
  h.change('issued',r=>r.operations.push({id:'issued-operation',origin:'offline',status:'issued',key:'key',hash:lifeHash('key'),created:new Date().toISOString()}))
  await h.run.manualRotate();old.idle.resolve();await h.work
  const blocked=h.row().runtime.heldDecision
  assert.equal(blocked.reasonCode,'WINDOW_DRAIN_FAILED');assert.equal(blocked.reconcileRef,'operations');assert.equal(blocked.blockedWindowId,old.id)
  h.restart();await h.start()
  assert.deepEqual(h.row().runtime.heldDecision,blocked);assert.equal(h.row().state,'blocked');assert.equal(h.opened.length,1)
})

function lifeCrash(h,point,extras=[]){
  h.store.close()
  // Drop the SQLite owner and candidate driver with a real process exit. No JS finally or graceful Host shutdown runs.
  const modules=Object.fromEntries(['project-run.ts','state.ts','project-agent.ts','dsh-window-adapter.ts','execution-acceptance/window-replay-host.mjs'].map(name=>[name,new URL(name,import.meta.url).href]))
  const code=`
    import {writeFileSync} from 'node:fs'
    import {join} from 'node:path'
    import {ProjectRun} from ${JSON.stringify(modules['project-run.ts'])}
    import {Store} from ${JSON.stringify(modules['state.ts'])}
    import {ProjectAgent} from ${JSON.stringify(modules['project-agent.ts'])}
    import {bindDshWindows} from ${JSON.stringify(modules['dsh-window-adapter.ts'])}
    import {replayHost} from ${JSON.stringify(modules['execution-acceptance/window-replay-host.mjs'])}
    const [db,task,cwd,home,logs,point,other]=process.argv.slice(1)
    const store=new Store(db,1000,'h1','h2','h3')
    store.update(task,{state:'working'},'fixture.started','crash process')
    const driver=replayHost(cwd,{logs,textOnly:true,capacity:128000,
      services:{sandboxPolicy:{resolve:()=>({mode:'workspace-write',workspaceRoot:cwd})},approval:{overrideOf(){},config:{policy:'ask'}},
        permissionPresets:{current:()=>'workspace-write',set(){}}},
      onCreate(w){
        for(const e of JSON.parse(other))w.emit(e.type,e.data)
        if(point==='create'){writeFileSync(join(logs,w.id+'.json'),JSON.stringify(w.session.snapshotEvents()));process.exit(81)}
      },
      onFlush(w,n){if(point==='flush'&&n===2)process.exit(81)}
    })
    const library={cognitiveEnabled:()=>false},operations={origin:'offline'}
    const windows=bindDshWindows(new ProjectAgent(driver.context,driver.models))({store,library,operations,taskId:task,cwd,home,windowBytes:96000,desktop:{learning:false}})
    await new ProjectRun(store,windows,library,operations,task,cwd,home,new AbortController().signal,'unused',{learning:false}).run('')
  `
  const child=lifeSpawn(process.execPath,['--import','tsx/esm','--input-type=module','-e',code,h.db,h.id,h.cwd,h.dir,h.logs,point,JSON.stringify(extras)],{encoding:'utf8',timeout:12000,windowsHide:true})
  assert.equal(child.status,81,child.stderr)
  h.store=new LifeStore(h.db,1000,'h1','h2','h3')
  const rt=h.row().runtime,orphan=rt.loop.window
  assert(orphan);assert.equal(rt.loop.generation,1);assert.equal(h.row().childId,null);assert.equal(rt.windows.length,0)
  return orphan
}
async function lifeResumeAfterCrash(t,point){
  const h=lifeFixture(t,{surface:null,native:{}}),orphan=lifeCrash(h,point)
  assert(lifeFs.existsSync(h.file(orphan)))
  const disk=lifeFs.readFileSync(h.file(orphan))
  assert.equal(h.row().runtime.permissionPreset,undefined)
  const selected=new WeakMap()
  h.nativeOptions.services.permissionPresets={current:s=>selected.get(s)??'workspace-write',set:(s,p)=>selected.set(s,p)}
  h.start();const active=await h.waitActive(0),rt=h.row().runtime
  assert.deepEqual(h.inspected,[orphan]);assert.deepEqual(lifeFs.readFileSync(h.file(orphan)),disk)
  const archived=rt.windows.find(row=>row.id===orphan)
  assert.equal(archived.trigger,'abandoned-opening');assert.equal(archived.generation,1)
  assert.equal(active.generation,2);assert.notEqual(active.id,orphan);assert.equal(active.resume,false)
  assert(active.inputs.some(m=>m.content.some(b=>b.text==='Review this task')&&m.id.startsWith('hippo-owner-')))
  nativeActive(h,active)
  assert.deepEqual(rt.windows.map(w=>w.generation),[1,2])
  assert.equal(rt.permissionPreset,'workspace-write')
  assert.equal(h.facts(active).circuitBreaker.totalHardOverflow,0)
  nativeReport(t,h,active,'abandoned-opening',{orphan,crashAt:point,archiveReadOnly:true,persistedPreset:rt.permissionPreset})
  await finishNative(h,active)
  return h
}
test('T-32 a hard exit after native create and before window.opened archives on Store restart',t=>lifeResumeAfterCrash(t,'flush'))
test('T-40 a hard exit before permissions are installed never resumes the partially initialized session',t=>lifeResumeAfterCrash(t,'create'))
test('T-49 native logs survive read-only archive and every opened generation uses a different tracked ID',async t=>{
  const h=await lifeResumeAfterCrash(t,'create')
  const native=h.row().runtime.windows[0].id
  assert.deepEqual(h.inspected,[native])
  const paths=[]
  const agent=new ProjectAgent({on(){},sessionPersistence:{async open(id,access){
    paths.push([id,access])
    if(!lifeFs.existsSync(h.file(id)))throw new MissingLifeSession(id)
    return {inheritedEventCount:0,async read(){return {events:JSON.parse(lifeFs.readFileSync(h.file(id),'utf8'))}},async close(){}}
  }}},{})
  assert.deepEqual(await agent.inspectSession('absent'),[])
  assert.equal((await agent.inspectSession(native))[0].type,'hippocampus/window')
  assert.deepEqual(paths,[['absent','read'],[native,'read']]);assert.equal(lifeFs.existsSync(h.file('absent')),false)
})
test('T-72 archived user input and preset stay separate from effects and unmatched input requires a confirmed transfer',async t=>{
  const h=lifeFixture(t),prompt='Durable owner amendment',nativeMessage={id:lifeId(),role:'user',source:{kind:'user'},content:[{type:'text',text:prompt}]}
  const orphan=lifeCrash(h,'create',[{type:'agent-preset/selected',seq:1,data:{agentPreset:'default'}},{type:'user/message',seq:2,data:nativeMessage}])
  await h.start()
  const blocked=h.row().runtime.heldDecision
  assert.equal(blocked.reasonCode,'WINDOW_UNTRANSFERRED_INPUT');assert.equal(h.opened.length,0)
  assert.equal(h.facts({id:orphan,generation:1}).blockers.unresolvedExternalEffect,false)
  h.change('unrelated-messages',(_,task)=>{
    task.messages.unshift({...lifeInput(prompt),delivery:'sent'},{...lifeInput(prompt),senderId:task.agentId,mailId:lifeId()})
  })
  await h.start()
  assert.equal(h.row().runtime.heldDecision.reasonCode,'WINDOW_UNTRANSFERRED_INPUT');assert.equal(h.opened.length,0)
  h.store.continueProject(h.id,lifeInput(prompt));h.start()
  const active=await h.waitActive(0)
  assert(active.inputs.some(m=>m.text===prompt));assert.equal(h.row().runtime.windows.find(w=>w.id===orphan).untransferredInput,undefined)
  assert.equal(h.row().runtime.heldDecision,undefined);active.idle.resolve();await h.work
})

test('distinct orphan inputs with the same words require distinct, durable owner requests',async t=>{
  const h=lifeFixture(t),text='Apply selected change',message=()=>({id:lifeId(),role:'user',source:{kind:'user'},content:[{type:'text',text}]})
  lifeCrash(h,'create',[{type:'user/message',seq:1,data:message()},{type:'user/message',seq:2,data:message()}])
  await h.start()
  h.store.continueProject(h.id,lifeInput(text));await h.start()
  assert.equal(h.row().runtime.heldDecision.reasonCode,'WINDOW_UNTRANSFERRED_INPUT');assert.equal(h.opened.length,0)
  h.store.continueProject(h.id,lifeInput(text));h.start()
  const next=await h.waitActive(0)
  assert.equal(new Set(next.inputs.filter(m=>m.text===text).map(m=>m.requestId)).size,2)
  next.idle.resolve();await h.work
})
async function lifeHard(h,w,n){
  assert(w.request.current());w.request.rotate(lifeOverflow);w.idle.resolve()
  return h.waitActive(n)
}
function lifeAcceptedCheck(h,w){
  const command='node --test',time=new Date().toISOString(),id='job-'+lifeId(),at=lifeStamp(h.cwd,[])
  h.change('accepted',(r)=>{
    assert.equal(r.loop.contract.test,command)
    lifeAppend(r,'operations',id);(r.toolOperations??=[]).push({id,task:h.id,owner:h.row().agentId,agent:h.row().agentId,actor:'main',goal:r.goal,
      calls:[{session:w.id,window:w.id,generation:w.generation}],name:'pwsh',source:'offline',capability:'shell',effect:'read-only',phase:'CONFIRMED',
      workspaceScanComplete:true,mutationPaths:[],created:time,ended:time})
    lifeAppend(r,'jobs',id);r.jobs.push({id,name:'pwsh',command,window:w.id,actor:'main',goal:r.goal,start:time,end:time,label:'project check',status:'succeeded',
      before:at,after:at,processExitCode:0,resultDigest:lifeHash('ok')})
    r.accepted={job:id,stamp:at};r.loop.verification={status:'PASS',refs:[id],conditions:[{key:'tests',status:'PASS',reason:'receipt',refs:[id]}]}
  })
}
test('T-10 SQLite restart restores the actual activated-window count, high water mark and consumed upgrade',async t=>{
  const h=lifeFixture(t);h.start();const w0=await h.waitActive(0),w1=await lifeHard(h,w0,1)
  h.capacity=200000;const w2=await lifeHard(h,w1,2)
  const before=h.facts(w2).circuitBreaker
  assert.equal(before.totalHardOverflow,2);assert.equal(before.capacityUpgradeResetUsed,true);assert.equal(before.maxCapacitySeen,200000)
  w2.idle.resolve();await h.work
  h.restart()
  const after=h.facts(w2).circuitBreaker
  assert.deepEqual(after,before);assert.equal(h.run.windowLifecycle.phase,'CLOSED')
})
test('T-43 a larger candidate failing creation or live capability verification never advances capacity history',async t=>{
  for(const point of ['open','schema']){
    const h=lifeFixture(t);h.start();const w0=await h.waitActive(0),w1=await lifeHard(h,w0,1)
    h.capacity=200000
    h.onOpen=win=>{if(point==='open')throw Error('injected DSH create failure')
      win.caps=()=>{const cap=lifeCaps(win.request,h.capacity);cap.fingerprint.toolsSchemaDigest=lifeSchemas([]);return cap}}
    w1.request.rotate(lifeOverflow);w1.idle.resolve()
    if(point==='open')await assert.rejects(h.work,/injected DSH create failure/u);else await h.work
    const history=h.row().runtime.windows
    assert.deepEqual(history.map(w=>w.trigger),['initial','hard-overflow','abandoned-opening'])
    assert(!history.some(w=>w.capacityUpgradeResetUsed));assert.equal(Math.max(...history.map(w=>w.maxCapacitySeen??0)),128000)
    assert.equal(h.row().childId,w1.id);assert.equal(h.opened.at(-1).sent,false)
  }
})
test('T-44 initial, activated and abandoned windows count identically across SQLite recovery',async t=>{
  const h=lifeFixture(t);h.start();const w0=await h.waitActive(0),w1=await lifeHard(h,w0,1)
  assert.equal(h.facts(w1).circuitBreaker.totalHardOverflow,1)
  h.change('inspected',r=>{const id='job-'+lifeId();lifeAppend(r,'jobs',id);r.jobs.push({id,window:w1.id,actor:'main',goal:r.goal,
    name:'read',label:'inspect evidence',start:new Date().toISOString(),status:'succeeded'})})
  h.onOpen=()=>{throw Error('injected manual open failure')}
  await h.run.manualRotate();w1.idle.resolve();await assert.rejects(h.work,/injected manual open failure/u)
  assert.deepEqual(h.row().runtime.windows.map(w=>w.trigger),['initial','hard-overflow','abandoned-opening'])
  h.restart();assert.equal(h.facts(w1).circuitBreaker.totalHardOverflow,1)
})
test('T-74 activation alone increments hard overflow; accepted evidence resets only the zero-progress streak',async t=>{
  const h=lifeFixture(t);h.start();const w0=await h.waitActive(0)
  h.change('contract',r=>{r.loop.contract.test='node --test'})
  assert.equal(h.facts(w0).circuitBreaker.totalHardOverflow,0)
  const w1=await lifeHard(h,w0,1),first=h.facts(w1).circuitBreaker
  assert.equal(first.totalHardOverflow,1);assert.equal(first.consecutiveZeroProgress,1);assert.equal(first.canEscapeOverflow,false)
  lifeAcceptedCheck(h,w1)
  const verified=h.facts(w1)
  assert(verified.progressSnapshot.verifiedConditions.length);assert.equal(verified.circuitBreaker.totalHardOverflow,1)
  assert.equal(verified.circuitBreaker.consecutiveZeroProgress,0)
  const w2=await lifeHard(h,w1,2)
  assert.equal(h.facts(w2).circuitBreaker.totalHardOverflow,2)
  // A second zero-progress attempt is stopped before generation allocation or DSH create.
  const gen=h.row().runtime.loop.generation
  w2.request.rotate(lifeOverflow);w2.idle.resolve();await h.work
  assert.equal(h.opened.length,3);assert.equal(h.row().runtime.loop.generation,gen);assert.equal(h.row().runtime.heldDecision.reasonCode,'HARD_OVERFLOW_CIRCUIT_OPEN')
  // An explicit Host retry can spend an upgrade only after matching candidate-bound pre/post observations.
  h.capacity=256000;h.start();const up=await h.waitActive(3)
  assert.equal(h.facts(up).circuitBreaker.totalHardOverflow,3);assert.equal(h.facts(up).circuitBreaker.capacityUpgradeResetUsed,true)
  up.idle.resolve();await h.work
})

import {DesktopCognition as LifeCognition} from './cognitive-desktop.ts'
import {ExperienceLibrary as LifeLibrary} from './experience.ts'
test('real Python handoff and pinned cognitive.window validate the same candidate before activation',async t=>{
  const h=lifeFixture(t),wheel=process.env.HIPPO_COGNITIVE_WHEEL??lifePath(import.meta.dirname,'codex_memory_runtime-0.1.0a1+hippo.preview.1-py3-none-any.whl')
  assert(lifeFs.existsSync(wheel),'HIPPO_COGNITIVE_WHEEL must point to the pinned local cognitive wheel')
  h.lib=new LifeLibrary(h.store,h.dir,lifePython,new LifeCognition(h.store,h.dir,lifePython,wheel,32000))
  try{
    h.start();const first=await h.waitActive(0),next=await lifeHard(h,first,1)
    const events=h.events('window.python').map(e=>JSON.parse(e.detail)).filter(e=>e.window===next.id)
    assert.deepEqual(events.map(m=>m.action),['handoff','cognitive.window'])
    assert(events.every(m=>m.completed&&m.elapsedMs>=0));assert(events[0].handoffInputJsonBytes>0);assert(events[0].returnedRequestJsonBytes>0)
    assert(events[1].capabilityInputJsonBytes>0);assert(events[1].compiledContextUtf8Bytes>0)
    assert(h.events('cognitive.checkpoint').some(e=>JSON.parse(e.detail).session===next.id))
    const timing=h.events('window.lifecycle').map(e=>JSON.parse(e.detail)).find(row=>row.window===next.id)
    const stageFields=['drainMs','handoffPythonMs','dshCreateMs','hostFlushMs','learningCapsMs','cognitivePythonMs','verifyAndActivateMs','totalOpenMs','rotationElapsedMs']
    assert.equal(timing.outcome,'activated')
    assert(stageFields.every(key=>Number.isInteger(timing[key])&&timing[key]>=0))
    t.diagnostic(JSON.stringify({phase2aLifecycle:Object.fromEntries(stageFields.map(key=>[key,timing[key]]))}))
    t.diagnostic(JSON.stringify(events))
    next.idle.resolve();await h.work
  }finally{await h.lib.close()}
  const bad=lifeFixture(t),badWheel=lifePath(bad.dir,'changed.whl');lifeFs.writeFileSync(badWheel,'changed')
  bad.lib=new LifeLibrary(bad.store,bad.dir,lifePython,new LifeCognition(bad.store,bad.dir,lifePython,badWheel,32000))
  try{
    await assert.rejects(bad.start(),{code:'WINDOW_COGNITIVE_UNAVAILABLE'})
    assert.equal(bad.row().childId,null);assert.equal(bad.row().runtime.windows[0].trigger,'abandoned-opening')
    assert.equal(bad.opened[0].sent,false);assert.equal(bad.events('cognitive.unavailable').length,1)
  }finally{await bad.lib.close()}
})
test('workspace uncertainty fences direct ProjectRun delegation and integration',async t=>{
  const h=lifeFixture(t);h.start();const active=await h.waitActive(0)
  const id='job-'+lifeId()
  h.change('shell',r=>{
    lifeAppend(r,'operations',id);(r.toolOperations??=[]).push({id,task:h.id,owner:h.row().agentId,agent:h.row().agentId,actor:'main',goal:r.goal,
      calls:[{session:active.id,window:active.id,generation:1}],name:'pwsh',source:'native',capability:'shell',effect:'unknown',phase:'CONFIRMED',
      workspaceMutationUnknown:true,workspaceScanComplete:false,created:new Date().toISOString()})
  })
  assert(h.facts(active).blockers.workspaceMutationUnknown)
  await assert.rejects(active.request.delegate('writer','write',h.controller.signal,['file.ts']),{code:'WORKSPACE_RECONCILE_REQUIRED'})
  assert.throws(()=>active.request.integrate('worker-id'),{code:'WORKSPACE_RECONCILE_REQUIRED'})
  assert.equal(h.row().runtime.workers.length,0);active.idle.resolve();await h.work
})

test('a declared preflight must succeed; an adapter without attachment observations cannot retire a file-backed window',async t=>{
  for(const missing of ['provider-error','generation','tool-schema','media']){
    const h=lifeFixture(t);h.start();const first=await h.waitActive(0)
    h.windows.prepareCandidate=async req=>{
      if(missing==='provider-error')throw Error('precreation evidence unavailable')
      const cap=await h.authorize(req)
      if(missing==='generation')cap.fingerprint.candidateGeneration--
      if(missing==='tool-schema')cap.fingerprint.toolsSchemaDigest='unknown'
      if(missing==='media')cap.fingerprint.mediaSupport='unknown'
      return cap
    }
    await assert.rejects(h.run.manualRotate(),{code:'WINDOW_CANDIDATE_UNATTESTED'})
    assert(first.request.current());first.request.rotate(lifeOverflow);first.idle.resolve();await h.work
    assert.equal(h.opened.length,1);assert(!first.request.current())
    assert.equal(h.row().runtime.heldDecision.reasonCode,'WINDOW_CANDIDATE_UNATTESTED')
    assert.equal(h.row().runtime.heldDecision.blockedWindowId,first.id)
    assert.equal(h.row().runtime.loop.generation,first.generation)
    assert(!h.row().runtime.windows.some(w=>w.capacityUpgradeResetUsed||w.trigger==='hard-overflow'))
  }
  const data=lifeAttachment(),files=lifeFixture(t,{attachments:[data.item],surface:null});lifeBlob(files,data)
  delete files.windows.prepareCandidate
  files.start();const owner=await files.waitActive(0)
  assert.equal(files.windows.prepareCandidate,undefined)
  await assert.rejects(files.run.manualRotate(),{code:'WINDOW_CANDIDATE_UNATTESTED'})
  assert.equal(files.run.windowLifecycle.phase,'ACTIVE')
  owner.request.rotate(lifeOverflow)
  owner.idle.resolve();await files.work
  assert.equal(files.row().runtime.heldDecision.reasonCode,'WINDOW_CANDIDATE_UNATTESTED')
  files.restart();await files.start()
  assert.equal(files.row().runtime.heldDecision.reasonCode,'WINDOW_CANDIDATE_UNATTESTED')
  assert.equal(files.opened.length,1);assert.equal(files.facts(owner).circuitBreaker.totalHardOverflow,0)
})

function nativeAdmission(w,cause){
  const query={...w.agent.model.current(),sessionId:w.id,maxTokens:256,
    messages:[{role:'user',source:{kind:'user'},content:[{type:'text',text:'Review the original offline request. '.repeat(1800)}]}]}
  return w.admit(query,cause)
}
async function finishNative(h,w){
  w.emit('assistant/message',{message:{content:[{type:'text',text:'Review complete.'}]}})
  w.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  w.idle.resolve();await h.work
}
function nativeActive(h,w,trigger){
  assert.equal(h.run.windowLifecycle.phase,'ACTIVE')
  const row=h.row(),entry=row.runtime.windows.find(record=>record.id===w.id),f=entry.recoverabilityAtOpen
  assert.equal(row.childId,w.id);assert.equal(entry.generation,w.generation)
  if(trigger)assert.equal(entry.trigger,trigger)
  assert.equal(f.candidateWindowId,w.session.id);assert.equal(f.candidateGeneration,w.generation)
  assert.equal(f.provider,'local:replay');assert.equal(f.model,'replay-model');assert.equal(f.protocol,'local-chat')
  assert.deepEqual(f.mediaSupport,h.nativeOptions.textOnly?['text']:['text','image'])
  assert.deepEqual(w.assemblies.slice(0,2).map(a=>a.afterFlush),[0,2])
  for(const obs of w.assemblies.slice(0,2)){
    assert.deepEqual(obs.route,w.agent.model.current())
    assert.equal(lifeSchemas(obs.tools),f.toolsSchemaDigest)
    assert(obs.tools.some(t=>t.name==='hippo_evidence'));assert(!obs.tools.some(t=>t.name==='hippo_a2a'))
  }
  assert(f.permissionCapabilities.includes('sandbox:workspace-write'))
  assert(f.permissionCapabilities.includes('approval:ask'))
  assert(f.permissionCapabilities.includes(h.facts(w).trustRestrictionsDigest))
  if(h.nativeOptions.services.permissionPresets)assert(f.permissionCapabilities.includes('preset:workspace-write'))
  else assert(!f.permissionCapabilities.some(p=>p.startsWith('preset:')))
  return entry
}
function nativeReport(t,h,w,scenario,extra={}){
  const {totalHardOverflow,maxCapacitySeen,capacityUpgradeResetUsed}=h.facts(w).circuitBreaker
  const record=h.row().runtime.windows.find(row=>row.id===w.id),route=record.recoverabilityAtOpen
  t.diagnostic(JSON.stringify({nativeDSH:true,scenario,trigger:record.trigger,session:w.session.id,generation:w.generation,
    totalHardOverflow,maxCapacitySeen,capacityUpgradeResetUsed,observedAfterFlush:w.assemblies.slice(0,2).map(obs=>obs.afterFlush),
    ...(route?{provider:route.provider,model:route.model,protocol:route.protocol,media:route.mediaSupport,toolsSha256:route.toolsSchemaDigest}:{}),...extra}))
}
test('native DSH streaming follow-up drains W0 and opens W1 only after both wire observations',async t=>{
  const data=lifeAttachment()
  data.item.name=data.item.file.name='Chat 任务文稿.md'
  const h=lifeFixture(t,{surface:null,native:{},attachments:[data.item]}),beforeAllocation=[],beforeActivation=[]
  lifeBlob(h,data)
  h.store.subscribe(()=>{
    if(h.store.snapshot().events.at(-1).type==='loop.window')beforeAllocation.push(h.run.windowLifecycle.phase)
    if(h.store.snapshot().events.at(-1).type==='window.opened')beforeActivation.push(h.run.windowLifecycle.phase)
  })
  h.start();const old=await h.waitActive(0)
  assert.equal(h.windows.prepareCandidate,undefined)
  old.emit('turn/start',{turn:1});old.stream({type:'start',attemptId:'local-stream'})
  old.stream({type:'chunk',attemptId:'local-stream',chunk:{type:'text-delta',text:'In progress'}})
  assert(h.row().messages.some(m=>m.window===old.id&&m.text==='In progress'&&m.streaming))
  assert.equal(h.run.windowLifecycle.phase,'ACTIVE')
  h.follow('Review the latest change');assert.equal(h.run.windowLifecycle.phase,'DRAINING')
  await assert.rejects(nativeAdmission(old),{code:'WINDOW_RETIRED'})
  assert.equal(h.opened.length,1);old.idle.resolve()
  const next=await h.waitActive(1)
  const active=nativeActive(h,next,'user')
  assert.deepEqual(active.recoverabilityAtOpen.verifiedAttachments,[{id:data.item.file.attachmentId,sha256:lifeHash(data.text),authorized:true}])
  assert(old.closed);assert.notEqual(old.id,next.id);assert.deepEqual(beforeAllocation,['CLOSED','CLOSED'])
  assert.deepEqual(beforeActivation,['OPENING','OPENING'])
  assert.equal(h.row().runtime.windows[0].transcript,true)
  assert.equal(h.row().runtime.windows[0].generation,1);assert.equal(next.generation,2)
  assert(next.inputs.some(m=>m.content.some(b=>b.text==='Review the latest change')))
  nativeReport(t,h,next,'user',{oldSession:old.id,oldRequestAdmission:'WINDOW_RETIRED',phases:['ACTIVE','DRAINING',beforeAllocation[1],beforeActivation[1],h.run.windowLifecycle.phase]})
  await finishNative(h,next)
})

test('native DSH first hard overflow activates once and a larger unproven route cannot reset the circuit after restart',async t=>{
  const h=lifeFixture(t,{surface:null,native:{textOnly:false}})
  h.start();const old=await h.waitActive(0)
  nativeActive(h,old,'initial')
  await assert.rejects(nativeAdmission(old,'context-overflow'),{code:'WINDOW_RETIRED'})
  assert.equal(h.facts(old).circuitBreaker.totalHardOverflow,0)
  old.idle.resolve();const next=await h.waitActive(1),entry=nativeActive(h,next,'hard-overflow')
  assert.equal(entry.decision.reasonCode,'HARD_OVERFLOW_ROTATE_CLEAN')
  assert.equal(h.facts(next).circuitBreaker.totalHardOverflow,1)
  nativeReport(t,h,next,'hard-overflow',{previousSession:old.id,reason:entry.decision.reasonCode})
  await assert.rejects(nativeAdmission(next,'context-overflow'),{code:'WINDOW_HARD_LIMIT'})
  next.emit('turn/end',{turn:1,reason:{kind:'error',error:{code:'WINDOW_HARD_LIMIT',message:'offline overflow'}}})
  next.idle.resolve();await h.work
  const blocked=h.row().runtime.heldDecision
  assert.equal(blocked.reasonCode,'HARD_OVERFLOW_CIRCUIT_OPEN')
  h.nativeOptions.capacity=256000
  h.restart();await h.start(false);await h.start()
  assert.deepEqual(h.row().runtime.heldDecision,blocked);assert.equal(h.row().state,'blocked')
  assert.equal(h.opened.length,2);assert.equal(h.row().runtime.loop.generation,2)
  const circuit=h.facts(next).circuitBreaker
  assert.equal(circuit.totalHardOverflow,1);assert.equal(circuit.capacityUpgradeResetUsed,false);assert.equal(circuit.maxCapacitySeen,128000)
  nativeReport(t,h,next,'capacity-upgrade',{held:blocked.reasonCode,advertisedCapacity:h.nativeOptions.capacity,creates:h.opened.length})
})

test('native DSH manual and economic rotations preserve the local route and working schema',async t=>{
  for(const trigger of ['manual','economic']){
    const data=lifeAttachment(),h=lifeFixture(t,{surface:null,native:{textOnly:false},attachments:[data.item]})
    lifeBlob(h,data)
    h.start();const old=await h.waitActive(0)
    if(trigger==='manual')await h.run.manualRotate()
    else{
      // Replay two completed reads and a cold, observed model step at the checkpoint.
      const time=rotationNow()
      h.change('observed-step',r=>{
        for(let i=0;i<2;i++){
          const id='job-'+lifeId();lifeAppend(r,'jobs',id)
          r.jobs.push({id,window:old.id,actor:'main',goal:r.goal,name:'read',path:'note-'+i,start:time,end:time,label:'read',status:'succeeded'})
        }
        r.charges.push({id:lifeId(),actor:'main',window:old.id,model:h.row().compose.modelId,phase:'native',start:time,end:time,
          state:'observed',local:true,contextBytes:64,input:128,output:4,cached:0,decision:{...lifeOverflow,basis:128,input:128}})
      })
      // The next prompt has grown enough to predict overflow, while this request and a fresh window both fit.
      const query={...old.agent.model.current(),sessionId:old.id,maxTokens:256,
        messages:[{role:'user',source:{kind:'user'},content:[{type:'text',text:'offline checkpoint history '.repeat(13000)}]}]}
      await assert.rejects(old.admit(query),{code:'WINDOW_RETIRED'})
    }
    assert.equal(h.run.windowLifecycle.phase,'DRAINING');old.idle.resolve()
    const next=await h.waitActive(1),entry=nativeActive(h,next,trigger)
    assert.equal(entry.recoverabilityAtOpen.verifiedAttachments[0].sha256,lifeHash(data.text))
    if(trigger==='economic')assert.equal(entry.decision.reasonCode,'ELECTIVE_ROTATE')
    assert.equal(h.facts(next).circuitBreaker.totalHardOverflow,0)
    nativeReport(t,h,next,trigger,{previousSession:old.id,reason:entry.decision?.reasonCode})
    await finishNative(h,next)
  }
})

test('a native attached candidate that loses its original bytes or read permission during flush stays inactive',async t=>{
  for(const change of ['replaced','revoked']){
    const data=lifeAttachment(),h=lifeFixture(t,{surface:null,native:{},attachments:[data.item]})
    const path=lifeBlob(h,data)
    h.nativeOptions.onFlush=(win,count)=>{
      if(win.generation!==2||count!==2)return
      assert.equal(win.sent,false)
      if(change==='replaced')lifeFs.writeFileSync(path,'x'.repeat(data.item.file.bytes))
      else h.store.trust.save({category:'artifact',risk:'read',action:'read',path:data.item.name,allowed:false})
    }
    h.start();const old=await h.waitActive(0)
    await h.run.manualRotate()
    old.idle.resolve();await h.work
    assert.equal(h.row().runtime.heldDecision.reasonCode,'ATTACHMENT_UNRECOVERABLE')
    assert.equal(h.events('window.opened').length,1)
    assert.equal(h.opened[1].sent,false);assert(h.opened[1].closed)
  }
})

test('native DSH persisted WINDOW_CANDIDATE_UNATTESTED survives passive restart and clears only at verified activation',async t=>{
  const data=lifeAttachment(),h=lifeFixture(t,{surface:null,native:{},attachments:[data.item]})
  lifeBlob(h,data)
  h.start();const old=await h.waitActive(0);await finishNative(h,old)
  const oldHold={action:'hold',reasonCode:'WINDOW_CANDIDATE_UNATTESTED',reason:'prior executor required preflight',
    requiredUserAction:'retry with a verified candidate',recoveryClass:'reconcile-required',blockedWindowId:old.id,
    generation:1,blockedGeneration:1,reconcileRef:'session:'+old.id}
  h.change('historical-block',(r,task)=>{
    r.heldDecision=oldHold;r.pendingWindow='manual';r.loop.state='BLOCKED';r.loop.owner=null;r.loop.resumable=true;task.state='blocked'
  })
  h.restart();await h.start(false)
  assert.equal(h.row().state,'blocked');assert.equal(h.opened.length,1);assert.deepEqual(h.row().runtime.heldDecision,oldHold)
  const observed=[]
  h.nativeOptions.onFlush=(w,count)=>{
    if(w.generation===2)observed.push([count,h.run.windowLifecycle.phase,h.row().runtime.heldDecision?.reasonCode,w.sent])
  }
  h.start();const next=await h.waitActive(1)
  assert.deepEqual(observed,[[1,'OPENING',oldHold.reasonCode,false],[2,'OPENING',oldHold.reasonCode,false]])
  nativeActive(h,next,'manual');assert.equal(h.row().runtime.heldDecision,undefined)
  assert.deepEqual(h.row().runtime.windows.at(-1).recoverabilityAtOpen.verifiedAttachments,
    [{id:data.item.file.attachmentId,sha256:lifeHash(data.text),authorized:true}])
  nativeReport(t,h,next,'restoreHold',{oldSession:old.id,persistedHold:oldHold.reasonCode,candidateFlushes:observed})
  await finishNative(h,next)
})

test('native DSH tool withdrawal, route changes and revoked permissions during flush archive the hard-overflow candidate',async t=>{
  for(const change of ['setup-route','wire-tool','wire-assembly','native-route','sandbox-mode','workspace-trust']){
    const h=lifeFixture(t,{surface:null,native:{}})
    h.nativeOptions.onCreate=w=>{
      if(w.generation!==2)return
      if(change==='setup-route')w.agent.ctx.on('system-prompt/assemble',async (_a,_c,next)=>{
        const result=await next()
        w.agent.model.select({provider:'different-local-route',model:'different-model'})
        return result
      })
      if(!['wire-tool','wire-assembly'].includes(change))return
      w.withdraw=w.addTool('replay_read')
      if(change==='wire-assembly')w.agent.ctx.on('system-prompt/assemble',async (_a,_c,next)=>{
        const result=await next()
        if(w.flushCount===2)w.withdraw()
        return result
      })
    }
    h.nativeOptions.onFlush=(w,count)=>{
      if(w.generation!==2||count!==2)return
      assert.equal(h.run.windowLifecycle.phase,'OPENING');assert.equal(w.sent,false)
      if(change==='wire-tool')w.withdraw()
      if(change==='native-route')w.agent.model.select({provider:'different-local-route',model:'different-model'})
      if(change==='sandbox-mode')h.permission.mode='read-only'
      if(change==='workspace-trust')h.store.trust.save({category:'file',risk:'read',action:'read',path:'withdrawn.txt',allowed:false})
    }
    h.start();const old=await h.waitActive(0)
    await assert.rejects(nativeAdmission(old,'context-overflow'),{code:'WINDOW_RETIRED'})
    old.idle.resolve();await h.work
    const candidate=h.opened[1],rt=h.row().runtime,held=rt.heldDecision
    assert.equal(held.reasonCode,'WINDOW_CANDIDATE_CHANGED');assert.equal(held.blockedWindowId,candidate.id)
    const timing=h.events('window.lifecycle').map(e=>JSON.parse(e.detail)).find(row=>row.window===candidate.id)
    assert.equal(timing.outcome,'blocked')
    assert.equal(h.row().state,'blocked');assert.equal(h.row().childId,old.id);assert.equal(h.events('window.opened').length,1)
    assert.deepEqual(rt.windows.map(w=>w.trigger),['initial','abandoned-opening'])
    assert.deepEqual(h.inspected,[candidate.id]);assert(candidate.closed);assert.equal(candidate.sent,false)
    if(change==='setup-route')assert.equal(candidate.flushCount,0)
    if(change==='wire-tool')assert.deepEqual(candidate.assemblies.map(a=>a.tools.some(t=>t.name==='replay_read')),[true,false])
    const c=h.facts(candidate).circuitBreaker
    assert.equal(c.totalHardOverflow,0);assert.equal(c.capacityUpgradeResetUsed,false)
    nativeReport(t,h,candidate,'abandoned-opening',{revoked:change,held:held.reasonCode,oldSession:old.id,sent:candidate.sent})
  }
})

test('native DSH unknown permission capabilities and unknown native media stay fail-closed on transfer',async t=>{
  for(const unavailable of ['sandboxPolicy','approval','native-catalog']){
    const native=unavailable==='native-catalog'?{modelId:'dsh:replay:offline'}:{}
    const h=lifeFixture(t,{surface:null,native})
    if(unavailable!=='native-catalog')delete h.nativeOptions.services[unavailable]
    h.start();const old=await h.waitActive(0),first=h.row().runtime.windows[0].recoverabilityAtOpen
    if(unavailable==='native-catalog'){assert.equal(first.mediaSupport,'unknown');assert.equal(first.protocol,'unknown')}
    else assert.equal(first.permissionCapabilities,'unknown')
    await h.run.manualRotate();old.idle.resolve();await h.work
    assert.equal(h.row().runtime.heldDecision.reasonCode,'WINDOW_CANDIDATE_CHANGED')
    assert.deepEqual(h.row().runtime.windows.map(w=>w.trigger),['initial','abandoned-opening'])
    assert.equal(h.opened[1].sent,false)
  }
})

test('without preflight either missing native observation archives the candidate without consuming a hard escape',async t=>{
  for(const missing of ['setup','post-flush','both']){
    const h=lifeFixture(t),open=h.windows.open
    delete h.windows.prepareCandidate
    h.windows.open=async (...args)=>{
      const win=await open(...args)
      if(args[0].identity.generation===2){
        if(missing!=='post-flush')delete win.openingCapabilities
        if(missing!=='setup')delete win.candidateCapabilities
      }
      return win
    }
    h.start();const old=await h.waitActive(0)
    old.request.rotate(lifeOverflow);old.idle.resolve();await h.work
    const candidate=h.opened[1]
    assert.equal(h.row().runtime.heldDecision.reasonCode,'WINDOW_CANDIDATE_CHANGED')
    assert.equal(h.row().childId,old.id);assert.equal(candidate.sent,false);assert(candidate.closed)
    assert.deepEqual(h.row().runtime.windows.map(w=>w.trigger),['initial','abandoned-opening'])
    assert.equal(h.facts(candidate).circuitBreaker.totalHardOverflow,0)
  }
})
