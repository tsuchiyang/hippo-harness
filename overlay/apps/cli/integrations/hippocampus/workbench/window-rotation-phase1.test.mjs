import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {createServer} from 'node:http'
import {linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {Store,composerAgentId} from './state.ts'
import {digest} from './continuity.ts'
import {isH3ReplayLocked,mutationHistoryComplete,recoverToolOperations} from './tool-contract.ts'
import {bindToolOperations,prepareToolExecutor} from './tool-admission.ts'
import {collectWindowFacts,ProjectTools} from './project-tools.ts'
import {workingContext,rotationWorkingLines} from './working-context.ts'
import {createWindowRuntimeContext} from './observation-controller.ts'
import {localCompletion} from './model-local.ts'
import {withWire} from './model-meter.ts'
import {RequestAdmission} from './request-admission.ts'
import {liabilityNano,pendingGeneration} from './request-contract.ts'
import {WindowWireHistory} from './wire-telemetry.ts'
import {calibrate} from './window-calibration.mjs'
import {evaluateHardOverflow} from './window-snapshot.ts'
import {matchesMutationManifest,readMutationManifestPage,readMutationPath,scanWorkspaceManifest,stageSharedRequest,stageWorkerChanges,workspaceChanges,writeMutationManifest} from './task-stage.ts'

await prepareToolExecutor()
test('a live overflow handoff skips only the refused dispatch and retains its full reservation',()=>{
  const original={id:'rejected',state:'unknown',window:'prior',actor:'main',maximumNano:47,
    attempt:{windowId:'prior',generation:2,actor:'main',stage:'unknown',dispatchedAt:'2026-01-01T00:00:00Z',
      reason:'CONTEXT_WINDOW_EXCEEDED',retryAllowed:true}}
  const dropped={...original,id:'lost',attempt:{...original.attempt,reason:'ECONNRESET'}}
  const other={...original,id:'other-window',window:'older',attempt:{...original.attempt,windowId:'older'}}
  const stillSending={...original,id:'sending',state:'reserved',attempt:{...original.attempt,stage:'dispatched'}}
  const charges=[original,dropped,other,stillSending]
  assert.deepEqual(pendingGeneration(charges,true,undefined,undefined,{kind:'overflow',window:'prior',generation:2}),['lost','other-window','sending'])
  assert.deepEqual(pendingGeneration([original],true),['rejected'],'rollback or restart has no active handoff authority')
  assert.deepEqual(pendingGeneration([original],true,undefined,undefined,{kind:'overflow',window:'prior',generation:3}),['rejected'])
  assert.equal(liabilityNano(original),47)
  assert.equal(original.state,'unknown')
})
test('a live owner handoff preserves the retired model charge and blocks other unknown effects',()=>{
  const retired={id:'original',state:'unknown',window:'prior',actor:'main',goal:1,maximumNano:307,
    attempt:{requestId:'original/1',windowId:'prior',generation:1,actor:'main',stage:'unknown',
      dispatchedAt:'2026-01-01T00:00:00Z',reason:'WINDOW_RETIRED',retryAllowed:true}}
  const handoff={kind:'owner',window:'prior',generation:1,goal:1,nextGoal:2,inputId:'new-owner-turn',chargeId:'original',logical:'original/1'}
  const charges=[retired,{...retired,id:'other-request'},{...retired,id:'lost-reply',attempt:{...retired.attempt,reason:'ECONNRESET'}}]
  assert.deepEqual(pendingGeneration(charges,true,undefined,undefined,handoff),['other-request','lost-reply'])
  for(const changed of [{window:'older'},{goal:2},{generation:2},{logical:'replacement/1'},{kind:'overflow'}]){
    assert.deepEqual(pendingGeneration([retired],true,undefined,undefined,{...handoff,...changed}),['original'])
  }
  for(const attempt of [{reason:'CANCELLED'},{actor:'worker'},{auxiliary:true},{dispatchedAt:undefined},{retryAllowed:false}]){
    assert.deepEqual(pendingGeneration([{...retired,attempt:{...retired.attempt,...attempt}}],true,undefined,undefined,handoff),['original'])
  }
  assert.deepEqual(pendingGeneration([retired],true),['original'],'restart and rollback lack the live owner grant')
  assert.equal(liabilityNano(retired),307)
})
const fsSource='@deepseek-ai/dsh-tool-fs',shellSource='@deepseek-ai/dsh-tool-pwsh'
const definition={parameters:{type:'object',additionalProperties:true},output:{schema:{},render(){}},execute(){}}
const ok=value=>({isError:false,value,content:[{type:'text',text:JSON.stringify(value)}]})
const failed=code=>({isError:true,error:{message:code,info:{code}},content:[{type:'text',text:code}]})
const codeIs=code=>e=>e?.code===code
const childEnv=()=>({SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TMP:tmpdir(),TEMP:tmpdir()})
function folders(t) {
  const root=mkdtempSync(join(tmpdir(),'hippo-rotation-'))
  const home=join(root,'home'),cwd=join(root,'project')
  mkdirSync(home);mkdirSync(cwd)
  const close=[]
  t.after(()=>{for(const fn of close)fn();rmSync(root,{recursive:true,force:true})})
  return {root,home,cwd,close}
}
function fixture(t,events=[]){
  const f=folders(t),db=join(f.home,'state.sqlite'),store=new Store(db,1000,'h1','h2','h3')
  f.close.push(()=>store.close())
  const task=store.submit(composerAgentId,'Inspect the local workspace',[],randomUUID(),8,[],{native:true,project:f.cwd,modelId:'offline',
    modelLabel:'offline',prompt:'Inspect the local workspace',parentId:null})
  store.update(task.id,{state:'working',childId:'w1'},'fixture.active','w1')
  const row=()=>store.task(task.id),snapshot=()=>collectWindowFacts(store,task.id,f.cwd,f.home,'w'+row().runtime.goal,row().runtime.goal,()=>[])
  let current=true,generation=1,owner,leaseBoundary
  const adopted=new Map()
  const window=()=>{
    const id='w'+generation,controller=new AbortController(),agent={session:{id,snapshotEvents:()=>events}}
    owner=new ProjectTools(store,{}, {},task.id,f.cwd,f.home,id,'main',{current:()=>current},controller.signal,16384)
    bindToolOperations({on(){},tools:{bindOperations(_agent,boundary){leaseBoundary=boundary}}},{
      store,task:task.id,window:id,generation,agent,actor:'main',cwd:f.cwd,home:f.home,current:()=>current,
      rotationSnapshot:snapshot,adoptedBaselines:adopted,authorize:()=>({kind:'allow'}),owned:new Map(),historyOnly:false,
      start:(exec,jobId)=>owner.startJob(exec,jobId),settle:(jobId,text,isError,apply)=>owner.settleJob(jobId,text,isError,apply)
    })
  }
  window()
  const prepare=(name,args,source=fsSource,callId=randomUUID())=>{
    const controller=new AbortController()
    const exec={callId,rootCallId:callId,name,token:Symbol(),signal:controller.signal,arguments:args}
    const lease=leaseBoundary.prepare(exec,definition,source)
    lease.policy('allow')
    const operation=()=>row().runtime.toolOperations.find(op=>op.calls.some(c=>c.callId===callId))
    return {controller,operation,admit:()=>lease.admit(definition),body:()=>lease.beforeBody(definition),
      returned:r=>lease.returned(r),finish:r=>{lease.beforePost(r);lease.finish(r);return operation()}}
  }
  const write=(path,content)=>{
    const file=join(f.cwd,path)
    let before=null
    try{before=readFileSync(file,'utf8')}catch(e){if(e.code!=='ENOENT')throw e}
    const call=prepare('write',{file_path:path,content})
    call.admit();call.body();writeFileSync(file,content)
    const r=ok({path:file,operation:before===null?'create':'update',before,after:content})
    call.returned(r);return call.finish(r)
  }
  const read=(path,callId)=>{
    const call=prepare('read',{file_path:path},fsSource,callId)
    call.admit();call.body()
    const r=ok({path,lines:[{number:1,text:readFileSync(join(f.cwd,path),'utf8')}],offset:1,totalLines:1})
    call.returned(r);return call.finish(r)
  }
  const goal=n=>{store.change(task.id,'fixture.goal','new user goal',rt=>{rt.goal=n})}
  return {...f,store,id:task.id,row,snapshot,prepare,write,read,adopted,get owner(){return owner},
    retire:()=>{current=false},goal,open:n=>{current=true;generation=n;goal(n);adopted.clear();window()}}
}
test('Phase 2A follows a loopback model read through H2, H3 and cold, redacted calibration',async t=>{
  const events=[],f=fixture(t,events),callId=randomUUID(),filename='local-only-fixture.txt',value='私有结果'
  const payloads=[],model='fixture-model-private'
  const server=createServer(async(req,res)=>{
    const chunks=[]
    for await(const part of req)chunks.push(part)
    payloads.push(JSON.parse(Buffer.concat(chunks)))
    const first=payloads.length===1
    const message=first?{role:'assistant',content:null,tool_calls:[{id:callId,type:'function',function:{name:'read',arguments:JSON.stringify({file_path:filename})}}]}:
      {role:'assistant',content:'done'}
    const usage={prompt_tokens:73,completion_tokens:9,prompt_tokens_details:{cached_tokens:35,cache_write_tokens:5,
      cache_write_tokens_details:{ttl_30m_tokens:2,ttl_12h_tokens:3}},completion_tokens_details:{reasoning_tokens:4}}
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({model,choices:[{finish_reason:first?'tool_calls':'stop',message}],usage}))
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const port=server.address().port,history=new WindowWireHistory(),signal=new AbortController().signal
  history.markActivated()
  const run=localCompletion({port,model,textOnly:false},'project'),window='w1',task=f.row()
  const price={input:2,cache:.5,cacheWrite30m:2.5,cacheWrite12h:5,output:4,context:65536,maxOutput:256}
  f.store.change(f.id,'fixture.window','opened',rt=>rt.windows.push({id:window,start:new Date().toISOString(),reason:'handoff',goal:rt.goal,generation:1,cursor:0}))
  const send=async(step,messages)=>{
    const body={model,messages,stream:false,max_tokens:32}
    const identity={taskId:f.id,agentId:task.agentId,taskOwnerAgentId:task.agentId,windowId:window,generation:1,actor:'main',
      sessionId:window,turn:1,step,iteration:1}
    const gate=new RequestAdmission({store:f.store,taskId:f.id,identity,current:()=>true,signal,model:'local:'+port+':'+model,
      price,capacity:65536,effort:null,wireHistory:history},body)
    const bytes={sent:0,received:0,measured:false}
    gate.prepare()
    const response=await withWire(bytes,()=>run(body,signal,window,gate))
    gate.complete(response,bytes)
    return response.choices[0].message
  }
  const user={role:'user',content:'private request for offline fixture'}
  const reply=await send(1,[user])
  events.push({type:'step/start',seq:1,data:{turn:1,step:1}},{type:'tool/call',seq:2,data:{callId:reply.tool_calls[0].id}})
  writeFileSync(join(f.cwd,filename),value)
  const op=f.read(filename,reply.tool_calls[0].id)
  assert.equal(op.phase,'CONFIRMED')
  const content=JSON.stringify(ok({path:filename,lines:[{number:1,text:value}],offset:1,totalLines:1}).content)
  await send(2,[user,reply,{role:'tool',tool_call_id:callId,content}])
  assert.equal(payloads.length,2)
  assert.equal(payloads[1].messages.at(-1).content,content)
  const charges=f.row().runtime.charges
  assert.deepEqual(charges.map(c=>[c.windowSeq,c.estimatedNano]),[[1,139500],[2,139500]])
  assert.equal(charges[1].attempt.prefixTelemetry.prevAttemptId,charges[0].id)
  const closeDatabase=f.close.shift()
  closeDatabase()
  const out=calibrate([join(f.home,'state.sqlite')]),m=out.measurements
  assert.equal(out.sources.databases.workbench,1)
  assert.equal(m.prefixTelemetry,2)
  assert.equal(m.restore.knownMainFirst,1)
  assert.equal(m.restore.firstRequestSinceOpenMs.n,1)
  assert.equal(m.byIdleGap['<1m'].lcpBytes.n,1)
  assert.equal(m.recovery.knownProducer,1)
  assert.equal(m.recovery.knownFirstConsumer,1)
  assert.equal(m.recovery.firstCarriedResultBytes.min,Buffer.byteLength(content))
  assert.equal(m.costs.bucketedNano,279000)
  assert.equal(m.costs.threeBucketNano,259000)
  assert.equal(m.tokenRetention,null)
  const aggregate=JSON.stringify(out)
  for(const privateValue of [f.id,callId,filename,value,model,user.content,f.cwd])assert(!aggregate.includes(privateValue))
  const diag={requests:payloads.length,firstSinceOpenMs:m.restore.firstRequestSinceOpenMs.min,firstCarriedResultBytes:m.recovery.firstCarriedResultBytes.min,
    lcpBytes:m.byIdleGap['<1m'].lcpBytes.min,cacheShare:m.explicitCacheShare.p50,attributedReads:m.recovery.knownFirstConsumer,
    bucketedNanoPerRequest:m.costs.bucketedNano/2,oldNanoPerRequest:m.costs.threeBucketNano/2}
  t.diagnostic(JSON.stringify({phase2aRoundTrip:diag}))
})
function staged(t){
  const env=folders(t),task={id:'task',agentId:'main',compose:{strategy:'shared',project:env.cwd},runtime:{goal:1,toolOperations:[]}}
  const write=(path,content,base='absent',draft_base)=>stageSharedRequest(env.home,task,'main',{path,content,base,draft_base},
    undefined,sha=>{task.runtime.sharedStageDigest=sha})
  return {...env,task,write,file:join(env.home,'tasks',task.id,'peer-workspace','shared-edits.json')}
}
function externalVersion(f){
  const op=f.write('auth.ts','owned')
  assert.equal(op.phase,'CONFIRMED')
  assert.equal(op.mutationPaths[0].afterSha,digest('owned'))
  f.open(2)
  writeFileSync(join(f.cwd,'auth.ts'),'external')
}
function rejected(call,code,step='admit'){
  assert.throws(()=>call[step](),codeIs(code))
  const saved=call.finish(failed(code))
  return saved
}
const nativePatch=names=>'*** Begin Patch\n'+names.map(path=>'*** Add File: '+path+'\n+fixture').join('\n')+'\n*** End Patch'

test('T-19 external handoff bytes and unavailable paths deny H3 overwrite',t=>{
  const f=fixture(t);externalVersion(f)
  const mutation=f.snapshot().mutations.driftItems[0]
  assert.equal(mutation.liveStatus,'DRIFTED')
  assert.deepEqual(mutation.originGoals,[1])
  const file=join(f.cwd,'auth.ts')
  const deny=()=>rejected(f.prepare('write',{file_path:'auth.ts',content:'overwrite'}),'HANDOFF_DRIFT_NO_CAS')
  assert.equal(deny().phase,'REJECTED')
  assert.equal(readFileSync(file,'utf8'),'external')
  linkSync(file,join(f.cwd,'second-name'))
  assert.equal(f.snapshot().mutations.driftItems[0].liveStatus,'UNAVAILABLE')
  assert.equal(deny().phase,'REJECTED')
  assert.equal(readFileSync(file,'utf8'),'external')
})

test('T-20 private stage corruption during its open-handle verification yields unavailable',async t=>{
  const f=staged(t)
  await f.write('auth.ts','owned')
  assert.equal(readMutationPath(f.home,f.task,f.cwd,'shared-stage','auth.ts'),digest('owned'))
  let corrupted=false
  const replace=()=>{writeFileSync(f.file,'{}');corrupted=true}
  assert.equal(readMutationPath(f.home,f.task,f.cwd,'shared-stage','auth.ts',{afterOpen:replace}),'unavailable')
  assert.equal(corrupted,true)
  assert.deepEqual(JSON.parse(readFileSync(f.file,'utf8')),{})
})

test('T-21 crash reconciliation settles both the executing operation and its running job as unknown',t=>{
  const f=fixture(t),call=f.prepare('write',{file_path:'a.ts',content:'a'})
  call.admit();call.body()
  const rt=f.row().runtime
  assert.equal(rt.toolOperations[0].phase,'EXECUTING');assert.equal(rt.jobs[0].status,'running')
  recoverToolOperations(rt)
  assert.equal(rt.toolOperations[0].phase,'UNKNOWN');assert.equal(rt.jobs[0].status,'unknown')
  rt.jobs[0].status='running'
  recoverToolOperations(rt)
  assert.equal(rt.jobs[0].status,'unknown')
  f.close.pop()()
  const reopened=new Store(join(f.home,'state.sqlite'),1000,'h1','h2','h3')
  f.close.push(()=>reopened.close())
  const restored=reopened.task(f.id).runtime
  assert.equal(restored.toolOperations[0].phase,'UNKNOWN');assert.equal(restored.jobs[0].status,'unknown')
})

test('T-24 failed opaque shell is replay locked across goals and the handoff names its J receipt',t=>{
  const f=fixture(t),args={command:'opaque fixture command'},call=f.prepare('pwsh',args,shellSource)
  call.admit();call.body()
  const r=ok({kind:'foreground',cwd:f.cwd,exitCode:7,timedOut:false,aborted:false})
  call.returned(r);const op=call.finish(r)
  assert.equal(op.phase,'FAILED');assert.equal(isH3ReplayLocked(op,f.row().runtime.jobs[0]),true)
  f.open(2)
  const replay=f.prepare('pwsh',args,shellSource)
  assert.throws(()=>replay.admit(),codeIs('TOOL_ALREADY_REGISTERED'))
  assert.equal(f.row().runtime.toolOperations.length,1)
  assert.match(workingContext(f.store,f.row(),{canRead:true,snapshot:f.snapshot()}),/\[H3_REPLAY_LOCKED\] J[1-9]\d*/u)
})

test('T-39 a second external edit invalidates the baseline adopted by a verified native read',t=>{
  const f=fixture(t);externalVersion(f)
  const receipt=f.read('auth.ts')
  assert.equal(receipt.readRevisionVerified,true);assert.equal(f.adopted.size,1)
  assert.equal([...f.adopted.values()][0].adoptedSha,digest('external'))
  writeFileSync(join(f.cwd,'auth.ts'),'second external edit')
  rejected(f.prepare('write',{file_path:'auth.ts',content:'ours'}),'HANDOFF_DRIFT_NO_CAS')
  assert.equal(f.adopted.size,0);assert.equal(readFileSync(join(f.cwd,'auth.ts'),'utf8'),'second external edit')
})

test('T-45 native returned revision and stage rename detect changes after beforeBody',async t=>{
  const f=fixture(t),file=join(f.cwd,'auth.ts')
  writeFileSync(file,'before')
  const call=f.prepare('write',{file_path:'auth.ts',content:'native result'})
  call.admit();call.body()
  writeFileSync(file,'external before native write')
  const nativeBefore=readFileSync(file,'utf8')
  writeFileSync(file,'native result')
  const r=ok({path:file,before:nativeBefore,after:'native result'})
  call.returned(r)
  writeFileSync(file,'external after native return')
  const op=call.finish(r)
  assert.equal(op.mutationPaths[0].writeResultDigest,digest('native result'))
  assert.equal(op.mutationPaths[0].afterSha,digest('external after native return'))
  assert.equal(f.snapshot().mutations.driftItems[0].liveStatus,'DRIFTED')
  const same=join(f.cwd,'same.ts'),next=same+'.pending'
  writeFileSync(same,'same')
  const sameBytes=f.prepare('write',{file_path:'same.ts',content:'same'})
  sameBytes.admit();sameBytes.body()
  writeFileSync(same,'same')
  const sameResult=ok({path:same,before:'same',after:'same'})
  sameBytes.returned(sameResult)
  writeFileSync(next,'same');renameSync(next,same)
  const replacement=sameBytes.finish(sameResult).mutationPaths[0]
  assert.equal(replacement.beforeSha,replacement.afterSha)
  assert.equal(replacement.identityChanged,true);assert.equal(replacement.drifted,true)
  const s=staged(t);await s.write('first.ts','one')
  assert.throws(()=>stageWorkerChanges(s.home,s.task,[{path:'second.ts',base:null,text:'two'}],()=>writeFileSync(s.file,'{}')),codeIs('HANDOFF_DRIFT_NO_CAS'))
  assert.equal(readFileSync(s.file,'utf8'),'{}')
  assert.equal(readdirSync(join(s.home,'tasks','task','peer-workspace')).some(n=>n.endsWith('.pending')),false)
})

test('T-52 a drifted patch member vetoes the batch and a separate interrupted patch records its actual edits',t=>{
  const f=fixture(t);externalVersion(f)
  const batch=f.prepare('apply_patch',{input:nativePatch(['safe.ts','auth.ts'])})
  assert.equal(rejected(batch,'HANDOFF_DRIFT_NO_CAS').phase,'REJECTED')
  assert.equal(readMutationPath(f.home,f.row(),f.cwd,'cwd','safe.ts'),'missing')
  const g=fixture(t),paths=['a.ts','b.ts','c.ts'],patch=g.prepare('apply_patch',{input:nativePatch(paths)})
  patch.admit();patch.body()
  const operations=paths.map((p,index)=>{
    if(index===2)return {status:'failed',path:p,changes:[]}
    writeFileSync(join(g.cwd,p),'written '+p)
    return {status:'completed',path:p,changes:[{path:join(g.cwd,p),before:null,after:'written '+p}]}
  })
  const r=ok({phase:'commit',operations,cancelled:false})
  patch.returned(r);const op=patch.finish(r)
  assert.equal(op.phase,'UNKNOWN')
  assert.deepEqual(op.mutationPaths.map(x=>x.path),paths.slice(0,2))
  assert.deepEqual(g.snapshot().mutations.unverifiedMutations.map(x=>x.path).sort(),paths.slice(0,2))
})

test('T-53 edit, write, and every patch move target remain protected after adopting a drift baseline',t=>{
  const f=fixture(t);externalVersion(f);f.read('auth.ts');assert.equal(f.adopted.size,1)
  const calls=[['edit',{file_path:'auth.ts',old_string:'external',new_string:'bad'}],['write',{file_path:'auth.ts',content:'bad'}],
    ['apply_patch',{input:'*** Begin Patch\n*** Update File: safe.ts\n*** Move to: auth.ts\n@@\n-old\n+new\n*** End Patch'}]]
  for(const [name,args] of calls)assert.equal(rejected(f.prepare(name,args),'HANDOFF_DRIFT_NO_CAS').phase,'REJECTED')
  assert.equal(readFileSync(join(f.cwd,'auth.ts'),'utf8'),'external')
})

test('T-54a two same-process writers using one draft version serialize and only one commits',async t=>{
  const s=staged(t)
  await s.write('auth.ts','first')
  const draft=digest('first')
  const writers=['writer one','writer two'].map(content=>stageSharedRequest(s.home,structuredClone(s.task),'main',
    {path:'auth.ts',base:'absent',draft_base:draft,content},undefined,hash=>{s.task.runtime.sharedStageDigest=hash}))
  const results=await Promise.allSettled(writers)
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'STAGE_PREFLIGHT')
  const owner=JSON.parse(readFileSync(s.file,'utf8'))['auth.ts']
  assert.equal(owner.text,'writer one')
  assert.equal(s.task.runtime.sharedStageDigest,digest(readFileSync(s.file)))
  assert.equal(readMutationPath(s.home,s.task,s.cwd,'shared-stage','auth.ts'),digest(owner.text))
})

test('T-54b a second OS process commits in the first writer’s pre-rename interval and is detected',async t=>{
  const s=staged(t);await s.write('base.ts','known')
  const script="import {stageSharedRequest} from "+JSON.stringify(new URL('./task-stage.ts',import.meta.url).href)+";"+
    "const [home,project,sharedStageDigest]=process.argv.slice(1);const t={id:'task',agentId:'main',compose:{strategy:'shared',project},runtime:{goal:1,sharedStageDigest,toolOperations:[]}};"+
    "await stageSharedRequest(home,t,'main',{path:'child.ts',content:'child',base:'absent'});"
  let childPid
  const inject=()=>{
    const child=spawnSync(process.execPath,['--import','tsx/esm','--input-type=module','-e',script,s.home,s.cwd,s.task.runtime.sharedStageDigest],
      {encoding:'utf8',windowsHide:true,timeout:15000,env:childEnv()})
    assert.equal(child.status,0,child.stderr);childPid=child.pid
  }
  assert.throws(()=>stageWorkerChanges(s.home,s.task,[{path:'parent.ts',base:null,text:'parent'}],inject),codeIs('HANDOFF_DRIFT_NO_CAS'))
  assert(Number.isSafeInteger(childPid)&&childPid>0);assert.notEqual(childPid,process.pid)
  const final=JSON.parse(readFileSync(s.file,'utf8'))
  assert.equal(final['child.ts'].text,'child');assert.equal(final['parent.ts'],undefined)
})

test('T-54c an external editor replacing the private file cannot be overwritten by a new Hippo intent',async t=>{
  const s=staged(t);await s.write('auth.ts','owned')
  const external=JSON.stringify({'auth.ts':{path:'auth.ts',base:null,text:'editor'}})
  writeFileSync(s.file,external)
  await assert.rejects(s.write('auth.ts','ours','absent',digest('editor')),codeIs('HANDOFF_DRIFT_NO_CAS'))
  assert.equal(readFileSync(s.file,'utf8'),external)
  assert.equal(readMutationPath(s.home,s.task,s.cwd,'shared-stage','auth.ts'),'unavailable')
})

test('T-60 the Host guards the fifteenth path and hippo_evidence reads every signed page or reports corruption',async t=>{
  const f=fixture(t),paths=Array.from({length:15},(_,i)=>'module-'+String(i+1).padStart(2,'0')+'.ts')
  const patch=f.prepare('apply_patch',{input:nativePatch(paths)})
  patch.admit();patch.body()
  const operations=paths.map(p=>{
    writeFileSync(join(f.cwd,p),'v1 '+p)
    return {status:'completed',changes:[{path:join(f.cwd,p),before:null,after:'v1 '+p}]}
  })
  const r=ok({phase:'commit',operations,cancelled:false});patch.returned(r);patch.finish(r)
  const snapshot=f.snapshot()
  assert.equal(snapshot.mutations.unverifiedMutations.length,15)
  const ref=writeMutationManifest(f.home,f.id,'w1',snapshot.mutations.unverifiedMutations)
  assert.equal(ref.totalCount,15);assert.equal(ref.totalPages,2);assert.match(ref.manifestSha256,/^[a-f0-9]{64}$/u)
  assert.equal(matchesMutationManifest(f.id,ref,snapshot.mutations.unverifiedMutations),true)
  assert.equal(matchesMutationManifest(f.id,ref,snapshot.mutations.unverifiedMutations.slice(1)),false)
  f.store.change(f.id,'fixture.sealed','sealed paths',rt=>rt.windows.push({id:'w1',reason:'initial',start:new Date().toISOString(),cursor:0,manifestRef:ref}))
  assert.deepEqual(writeMutationManifest(f.home,f.id,'w1',snapshot.mutations.unverifiedMutations),ref)
  assert.throws(()=>writeMutationManifest(f.home,f.id,'w1',snapshot.mutations.unverifiedMutations.slice().reverse()),codeIs('MUTATION_MANIFEST_UNRECOVERABLE'))
  f.open(2)
  const tools=new Map();f.owner.install({get(){},on(){},tools:{register(d){tools.set(d.name,d)}}},false)
  const evidence=tools.get('hippo_evidence'),exec={signal:new AbortController().signal}
  const page=async n=>JSON.parse(await evidence.execute({ref:'mutations:w1#'+n},exec))
  assert.deepEqual([...(await page(1)).items,...(await page(2)).items].map(i=>i.path).sort(),paths)
  assert.deepEqual(readMutationManifestPage(f.home,f.id,ref,2).items.map(i=>i.path),paths.slice(12))
  writeFileSync(join(f.cwd,paths[14]),'external')
  rejected(f.prepare('write',{file_path:paths[14],content:'ours'}),'HANDOFF_DRIFT_NO_CAS')
  const file=join(f.home,'tasks',f.id,'windows','w1.mutations.json')
  const damaged=JSON.parse(readFileSync(file,'utf8'))
  damaged.items[14].path='changed.ts';writeFileSync(file,JSON.stringify(damaged))
  await assert.rejects(page(1),codeIs('MUTATION_MANIFEST_UNRECOVERABLE'))
  assert.equal(f.snapshot().blockers.unrecoverableInput,true)
})

test('T-61 all Windows path components, junctions, hard links and a parent replacement fail closed',t=>{
  const f=folders(t),task={id:'t',runtime:{}},read=(p,observer)=>readMutationPath(f.home,task,f.cwd,'cwd',p,observer)
  const original=join(f.cwd,'parent'),other=join(f.root,'other')
  mkdirSync(original);mkdirSync(other);mkdirSync(join(original,'inner'));mkdirSync(join(other,'inner'))
  writeFileSync(join(original,'inner','auth.ts'),'original');writeFileSync(join(other,'inner','auth.ts'),'other')
  assert.equal(read('parent/inner/auth.ts'),digest('original'))
  assert.equal(read('parent/inner/no-file.ts'),'missing')
  for(const p of ['CON','NUL.txt','lpt1.js','folder. /value','trailing.','file:alt','..\\outside','\\\\host\\dir','C:\\file','a//b'])
    assert.equal(read(p),'unavailable',p)
  const link=join(f.cwd,'redirect')
  symlinkSync(other,link,process.platform==='win32'?'junction':'dir')
  try{assert.equal(read('redirect/inner/auth.ts'),'unavailable')}finally{unlinkSync(link)}
  const displaced=join(f.cwd,'original-parent')
  try{
    let switched=false
    const result=read('parent/inner/auth.ts',{beforeOpen:()=>{renameSync(original,displaced);symlinkSync(other,original,process.platform==='win32'?'junction':'dir');switched=true}})
    assert.equal(switched,true)
    assert.equal(result,'unavailable')
    assert.equal(readFileSync(join(other,'inner','auth.ts'),'utf8'),'other')
  }finally{
    if(readdirSync(f.cwd).includes('original-parent')){
      if(readdirSync(f.cwd).includes('parent'))unlinkSync(original)
      renameSync(displaced,original)
    }
  }
  linkSync(join(original,'inner','auth.ts'),join(other,'hard.ts'))
  assert.equal(read('parent/inner/auth.ts'),'unavailable')
  mkdirSync(join(original,'inner','.git'))
  assert.equal(read('parent/inner/absent'),'unavailable')
})

function actualNode(cwd,source) {
  return spawnSync(process.execPath,['-e',source],{cwd,encoding:'utf8',env:childEnv(),windowsHide:true,timeout:5000})
}
function shellValue(f,child,extra={}){
  return ok({kind:'foreground',cwd:f.cwd,exitCode:child.status,signal:child.signal,timedOut:false,aborted:false,...extra})
}
test('T-65 successful shell modifications keep the original goal when the next goal reads the workspace',t=>{
  const f=fixture(t),file=join(f.cwd,'auth.ts')
  writeFileSync(file,'initial')
  const call=f.prepare('pwsh',{command:'local subprocess fixture'},shellSource)
  call.admit();call.body()
  const child=actualNode(f.cwd,"require('fs').writeFileSync('auth.ts','changed')")
  assert.equal(child.status,0)
  const r=shellValue(f,child);call.returned(r)
  const op=call.finish(r)
  assert.equal(op.workspaceScanComplete,true);assert.notEqual(op.workspaceBeforeDigest,op.workspaceAfterDigest)
  assert.equal(op.mutationPaths[0].beforeSha,digest('initial'));assert.equal(op.mutationPaths[0].afterSha,digest('changed'))
  f.open(2)
  const item=f.snapshot().mutations.unverifiedMutations[0]
  assert.equal(item.path,'auth.ts');assert.deepEqual(item.originGoals,[1]);assert.deepEqual(item.originWindows,['w1'])
  assert.equal(f.snapshot().blockers.workspaceMutationUnknown,false)
  assert.equal(f.snapshot().blockers.unresolvedExternalEffect,false)
})

test('same-window Markdown writes stay quiet, while live drift and inherited writes reach the prompt',t=>{
  const f=fixture(t)
  function tail(id,generation){
    const context=createWindowRuntimeContext(id,generation)
    new ProjectTools(f.store,{}, {},f.id,f.cwd,f.home,id,'main',{current:()=>true},new AbortController().signal,16384,{},undefined,undefined,undefined,context)
    return ()=>context.rotationTail()
  }
  const current=tail('w1',1)
  for(let i=0;i<8;i++){
    f.write('plan-'+i+'.md','draft '+i)
    assert.equal(current(),'')
  }
  writeFileSync(join(f.cwd,'plan-3.md'),'owner revision')
  assert.match(current(),/HANDOFF_DRIFT.*plan-3\.md/)
  assert.doesNotMatch(current(),/plan-0\.md|UNVERIFIED_MUTATIONS/)
  f.open(2)
  f.write('new.md','this window')
  const inherited=tail('w2',2)()
  assert.match(inherited,/UNVERIFIED_MUTATIONS.*plan-0\.md/)
  assert.match(inherited,/HANDOFF_DRIFT.*plan-3\.md/)
  assert.doesNotMatch(inherited,/new\.md/)
  assert.match(rotationWorkingLines(f.store,f.row(),f.snapshot()).join('\n'),/new\.md/)
})

test('foreground commands may follow a known nonzero exit and removal of their own temporary file',t=>{
  const f=fixture(t)
  function command(source){
    const call=f.prepare('pwsh',{command:source},shellSource)
    call.admit();call.body()
    const native=actualNode(f.cwd,source)
    const result=shellValue(f,native,{sandbox:{mode:'workspace-write',enforcement:'full'}})
    call.returned(result)
    return call.finish(result)
  }
  const create=command("require('fs').writeFileSync('.probe','known')")
  assert.equal(create.phase,'CONFIRMED')
  const check=command('process.exit(7)')
  assert.equal(check.phase,'FAILED');assert.equal(check.processExitCode,7)
  const remove=command("require('fs').unlinkSync('.probe')")
  assert.equal(remove.mutationPaths[0].afterSha,'missing')
  const facts=f.snapshot()
  assert.equal(facts.blockers.workspaceMutationUnknown,false)
  assert.equal(facts.blockers.unresolvedExternalEffect,false)
  assert.deepEqual(facts.mutations.driftItems,[])
  assert.equal(command('process.exit(0)').phase,'CONFIRMED')
})

test('a clean-looking projected shell result cannot settle a runner failure or a missing native receipt',t=>{
  for(const body of [{sandbox:{runnerFailed:true}},{signal:'SIGTERM'},{kind:'promoted',jobId:'pending'},null]){
    const f=fixture(t),call=f.prepare('pwsh',{command:'local receipt fixture'},shellSource)
    call.admit();call.body()
    const projected=shellValue(f,{status:0,signal:null})
    if(body)call.returned(shellValue(f,{status:0,signal:null},body))
    const op=call.finish(projected)
    assert.equal(op.workspaceScanComplete,true);assert.equal(op.workspaceMutationUnknown,true)
    assert.equal(f.snapshot().blockers.workspaceMutationUnknown,true)
  }
})

test('T-66 shell captures a rename, a generated binary and modifications; incomplete enumerations stay unknown',t=>{
  const f=fixture(t)
  writeFileSync(join(f.cwd,'old.ts'),'rename me');writeFileSync(join(f.cwd,'auth.ts'),'old')
  const call=f.prepare('pwsh',{command:'local fixture with multiple files'},shellSource)
  call.admit();call.body()
  const child=actualNode(f.cwd,"const fs=require('fs');fs.renameSync('old.ts','new.ts');fs.writeFileSync('generated.bin',Buffer.from([0,255]));fs.writeFileSync('auth.ts','changed')")
  assert.equal(child.status,0)
  const r=shellValue(f,child);call.returned(r);const op=call.finish(r)
  const changes=new Map(op.mutationPaths.map(p=>[p.path,p]))
  assert.deepEqual([...changes.keys()].sort(),['auth.ts','generated.bin','new.ts','old.ts'])
  assert.equal(changes.get('old.ts').afterSha,'missing');assert.equal(changes.get('new.ts').beforeSha,'missing')
  const full=scanWorkspaceManifest(f.cwd),tooLarge=scanWorkspaceManifest(f.cwd,{maxBytes:1})
  const denied=scanWorkspaceManifest(f.cwd,{allowRead:p=>p!=='auth.ts'}),capped=scanWorkspaceManifest(f.cwd,{maxEntries:1})
  for(const sample of [tooLarge,denied,capped]){
    assert.equal(sample.complete,false);assert.equal(workspaceChanges(full,sample).complete,false)
  }
  assert.equal(workspaceChanges(full,denied).mutations.find(p=>p.path==='auth.ts').afterSha,'unavailable')
  const g=fixture(t)
  writeFileSync(join(g.cwd,'ordinary.ts'),'data');linkSync(join(g.cwd,'ordinary.ts'),join(g.cwd,'alias.ts'))
  const incomplete=g.prepare('pwsh',{command:'empty return despite an uninspectable workspace'},shellSource)
  incomplete.admit();incomplete.body()
  const cleanClaim=ok({kind:'foreground',cwd:g.cwd,exitCode:0,timedOut:false,aborted:false,sandbox:{mode:'read-only',enforcement:'full'}})
  incomplete.returned(cleanClaim);const recorded=incomplete.finish(cleanClaim)
  assert.equal(recorded.workspaceScanComplete,false);assert.equal(recorded.workspaceMutationUnknown,true)
  assert.equal(g.snapshot().blockers.workspaceMutationUnknown,true)
})

async function pausedWriter(t,cwd,first,last){
  const source="const fs=require('fs');fs.writeFileSync('partial.ts',process.argv[1]);process.send('durable');"+
    "process.once('message',()=>{fs.writeFileSync('partial.ts',process.argv[2]);process.exit(0)})"
  const child=spawn(process.execPath,['-e',source,first,last],{cwd,windowsHide:true,env:childEnv(),stdio:['ignore','ignore','ignore','ipc']})
  const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve)})
  t.after(async()=>{if(child.exitCode===null&&!child.signalCode)child.kill();await exited})
  await new Promise((resolve,reject)=>{
    child.once('error',reject)
    child.once('message',resolve)
    child.once('exit',()=>reject(Error('fixture exited before recording its partial write')))
  })
  return {child,exited}
}
test('T-67 failed, timed-out and canceled shell jobs still persist changes from before termination',async t=>{
  for(const kind of ['failure','timeout','cancel']){
    const f=fixture(t),call=f.prepare('pwsh',{command:'partial '+kind},shellSource)
    call.admit();call.body()
    let r
    if(kind==='failure'){
      const child=actualNode(f.cwd,"require('fs').writeFileSync('partial.ts','failure');process.exit(9)")
      assert.equal(child.status,9);r=shellValue(f,child);call.returned(r)
    }else{
      const {child,exited}=await pausedWriter(t,f.cwd,kind,'late')
      if(kind==='cancel')call.controller.abort()
      child.kill();await exited
      if(kind==='timeout'){r=shellValue(f,{status:null,signal:'SIGTERM'},{timedOut:true});call.returned(r)}
      else r=failed('TOOL_ABORTED')
    }
    const op=call.finish(r)
    assert.equal(op.resultFailed,true);assert.equal(op.workspaceScanComplete,true)
    assert.equal(op.workspaceMutationUnknown,kind!=='failure')
    assert.equal(op.mutationPaths.find(p=>p.path==='partial.ts').afterSha,digest(kind))
    assert.equal(f.snapshot().mutations.unverifiedMutations.some(p=>p.path==='partial.ts'),true)
  }
})

test('T-68 a surviving child and a late write keep the workspace blocked even with no known drift',async t=>{
  const f=fixture(t);writeFileSync(join(f.cwd,'partial.ts'),'same')
  const call=f.prepare('pwsh',{command:'background local fixture',run_in_background:true},shellSource)
  call.admit();call.body()
  const {child,exited}=await pausedWriter(t,f.cwd,'same','late')
  const r=ok({kind:'background',cwd:f.cwd,jobId:'native-background-fixture'})
  call.returned(r);const op=call.finish(r)
  assert.deepEqual(op.mutationPaths,[]);assert.equal(op.nativeJob,'native-background-fixture')
  assert.equal(f.snapshot().mutations.driftItems.length,0)
  assert.equal(f.snapshot().blockers.workspaceMutationUnknown,true)
  assert.equal(evaluateHardOverflow(f.snapshot()).reasonCode,'HARD_OVERFLOW_WORKSPACE_MUTATION_UNKNOWN')
  rejected(f.prepare('subagent',{role:'switch worker'},'@deepseek-ai/dsh-subagent'),'WORKSPACE_MUTATION_UNKNOWN')
  assert.equal(f.write('independent.ts','authorized current-window edit').phase,'CONFIRMED')
  assert.equal(child.exitCode,null);assert.equal(child.signalCode,null)
  child.send('finish');await exited
  assert.equal(readFileSync(join(f.cwd,'partial.ts'),'utf8'),'late')
  assert.equal(f.snapshot().blockers.workspaceMutationUnknown,true)
})

test('T-69 shell settlement during drain survives two new goals with its admitted window and generation',t=>{
  const f=fixture(t),call=f.prepare('pwsh',{command:'finish during drain'},shellSource)
  call.admit();call.body()
  f.retire();f.goal(2);f.goal(3)
  const child=actualNode(f.cwd,"require('fs').writeFileSync('auth.ts','drained')");assert.equal(child.status,0)
  const r=shellValue(f,child);call.returned(r);const op=call.finish(r)
  assert.deepEqual([op.originGoal,op.originWindow,op.originGeneration,op.settledDuringDrain],[1,'w1',1,true])
  f.open(3)
  const item=f.snapshot().mutations.unverifiedMutations.find(m=>m.path==='auth.ts')
  assert.deepEqual(item.originGoals,[1]);assert.deepEqual(item.generations,[1]);assert.equal(item.settledDuringDrain,true)
})

test('T-71 truncated operation or job history invalidates adoption and an unscanned legacy shell blocks the workspace',t=>{
  const f=fixture(t);externalVersion(f);f.read('auth.ts')
  assert.equal(mutationHistoryComplete(f.row().runtime),true);assert.equal(f.adopted.size,1)
  const trimmed=f.row().runtime
  trimmed.toolOperations[0].mutationPaths.length=0
  assert.equal(mutationHistoryComplete(trimmed),false)
  f.store.change(f.id,'fixture.truncated','remove the last read row',rt=>{rt.jobs.pop()})
  assert.equal(mutationHistoryComplete(f.row().runtime),false)
  const snapshot=f.snapshot()
  assert.equal(snapshot.mutations.driftItems[0].pathMutationSeq,'unknown');assert.equal(snapshot.blockers.workspaceMutationUnknown,true)
  rejected(f.prepare('write',{file_path:'auth.ts',content:'ours'}),'HANDOFF_DRIFT_NO_CAS')
  assert.equal(f.adopted.size,0)
  const g=fixture(t),call=g.prepare('pwsh',{command:'observable process'},shellSource)
  call.admit();call.body()
  const r=ok({kind:'foreground',cwd:g.cwd,exitCode:0});call.returned(r);call.finish(r)
  g.store.change(g.id,'fixture.legacy','drop pre/post shell facts',rt=>{
    const op=rt.toolOperations[0];delete op.workspaceScanComplete;delete op.workspaceMutationUnknown;delete op.mutationPaths
  })
  assert.equal(g.snapshot().blockers.workspaceMutationUnknown,true)
  g.store.change(g.id,'fixture.truncated','drop operation rows',rt=>{rt.toolOperations=[]})
  assert.equal(mutationHistoryComplete(g.row().runtime),false)
  assert.equal(g.snapshot().blockers.workspaceMutationUnknown,true)
})
