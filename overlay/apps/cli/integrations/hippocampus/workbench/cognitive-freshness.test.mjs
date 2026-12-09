import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {freshnessSample,summarizeFreshness,CognitiveFreshness,chargeGoalResolver} from './cognitive-freshness.ts'
import {createFreshnessReplay,summarizeFreshnessComparison} from './cognitive-trace-replay.mjs'
import {bindToolOperations,prepareToolExecutor,visibleReadCoverage} from './tool-admission.ts'
import {ProjectTools} from './project-tools.ts'
import {Store,composerAgentId} from './state.ts'
import {startLoop} from './execution-loop.ts'
import {markSdkUsage,usageBucketProvenance} from './wire-telemetry.ts'
import {digest,runtime} from './continuity.ts'
import {decideWindow} from './window-policy.ts'

test('only real file writes between two equal failures count as an edit/failure cycle',()=>{
  const cases=[
    ['apply_patch',undefined,true],['apply_patch',['file.patch','CONFIRMED','non-idempotent-write'],true],
    ['apply_patch',['file.patch','UNKNOWN','non-idempotent-write'],false],['apply_patch',['file.patch','PREPARED','non-idempotent-write'],false],
    ['hippo_stage_file',['hippo_stage_file','CONFIRMED','read-only'],false],['hippo_stage_file',undefined,false],
    ['hippo_stage_file',['hippo_stage_file','CONFIRMED','non-idempotent-write'],true],
  ]
  for(const [name,operation,expected] of cases){
    const task={id:'T',runtime:runtime()},rt=task.runtime,w='w',end='2026-11-28T00:00:00Z'
    const failed={window:w,goal:1,name:'bash',status:'failed',command:'node --test',output:'error: same failure',end}
    rt.jobs.push({...failed,id:'before'},{id:'edit',window:w,goal:1,name,status:'succeeded',end},{...failed,id:'after'})
    if(operation){
      const [capability,phase,effect]=operation
      rt.toolOperations=[{id:'edit',goal:1,calls:[{window:w}],capability,phase,effect}]
    }
    assert.equal(freshnessSample(task,w,{action:'keep'},end).signals.includes('editFailCycle'),expected,JSON.stringify([name,operation]))
  }
})

test('four observed risk signals share a sample; subsequent confirmed progress can resume under keep',()=>{
  const task={id:'T',runtime:runtime()},rt=task.runtime,w='w',at='2026-11-28T00:00:00Z'
  const facts={capacity:10000,capacitySource:'provider',basis:100,fixed:10,packet:12,output:20,samples:[],recoveryCalls:0,rereadTokens:0,horizon:1,checkpoint:true,recoverable:true,busy:false,fragile:false,progress:false}
  const policy=decideWindow(facts)
  assert.equal(policy.action,'keep')
  const charge=(id,n)=>({id,window:w,actor:'main',state:'observed',output:n,wireOut:n*4,cached:0,contextBytes:256})
  rt.charges.push(charge('c1',8))
  const first=freshnessSample(task,w,policy,at)
  function op(phase,name,target,more={}){rt.toolOperations??=[];rt.toolOperations.push({id:'op'+rt.toolOperations.length,phase,capability:name,target,goal:1,calls:[{window:w,turn:1,step:rt.toolOperations.length}],...more})}
  op('CONFIRMED','file.read','a.js',{fileDigest:digest('A')});op('CONFIRMED','file.read','a.js',{fileDigest:digest('A')})
  op('REJECTED','native.edit','b.js',{reason:'invalid path'});op('REJECTED','native.edit','b.js',{reason:'invalid path'})
  for(const [name,status] of [['bash','failed'],['edit','succeeded'],['bash','failed']])rt.jobs.push({id:'j'+rt.jobs.length,window:w,goal:1,name,status,command:name==='bash'?'node --test':undefined,output:'error: expected blue',end:at})
  rt.charges.push(charge('c2',12))
  const risk=freshnessSample(task,w,policy,at,first)
  assert.deepEqual(risk.signals.sort(),['editFailCycle','outputWithoutProgress','repeatedFailure','unchangedRead'])
  rt.operations.push({id:'done',status:'confirmed'})
  const resumed=freshnessSample(task,w,policy,at,risk)
  const report=summarizeFreshness([first,risk,resumed])
  assert.equal(report.resumedWithoutRotation,1);assert.equal(Object.keys(report.cooccurrence).length,6)
  assert.deepEqual(policy,decideWindow(facts));assert.equal(risk.wireOut,80)
  const db=new DatabaseSync(':memory:'),obs=new CognitiveFreshness(db)
  for(let i=0;i<70;i++)obs.observe(task,w,{...policy,basis:100+i})
  obs.observe(task,w,{...policy,basis:169})
  assert.equal(db.prepare('SELECT COUNT(*) n FROM cognitive_shadow').get().n,70)
  for(let i=70;i<80;i++)obs.observe(task,w,{...policy,basis:100+i})
  assert.equal(db.prepare('SELECT COUNT(*) n FROM cognitive_shadow').get().n,64)
  obs.releaseTask(task.id);assert.equal(db.prepare('SELECT COUNT(*) n FROM cognitive_shadow').get().n,0);db.close()
})

const at=n=>new Date(Date.UTC(2026,0,1)+n*1000).toISOString()
const shadowPolicy={action:'keep',basis:100,fresh:20,rereadTokens:0,cacheShare:null}
function shadowTask(){
  const rt=runtime();delete rt.mutationHistory
  return {id:'task-private',agentId:'owner',requestId:'owner-1',messages:[{from:'user',requestId:'owner-1',text:'private note',time:at(0)}],runtime:rt}
}
function mainCharge(n,extra={}){
  return {id:'attempt-private-'+n,window:'w',actor:'main',state:'observed',model:'private-model',phase:'execution',start:at(2*n),end:at(2*n+1),
    output:2,wireOut:8,goal:1,usageProvenance:{cached:'explicit'},cached:0,decision:shadowPolicy,...extra}
}
const observed=(task,prev,window='w')=>freshnessSample(task,window,shadowPolicy,at(100),prev)

test('v2 requires two consecutive comparable main-request intervals; unknown metrics and goal boundaries break the streak',()=>{
  const task=shadowTask(),rt=task.runtime
  let prior=observed(task)
  function step(n,overrides){
    rt.charges.push(mainCharge(n,overrides));prior=observed(task,prior);return prior.v2
  }
  assert.equal(step(1).streak,1)
  assert.equal(step(2,{attempt:{auxiliary:true}}).chargeCount,1)
  assert.equal(step(3).streak,1)
  assert.equal(step(4).outputWithoutWorkProgress,true)
  assert.equal(step(5,{output:undefined,wireOut:undefined}).eligible,'incomplete')
  assert.equal(step(6,{output:0,wireOut:undefined}).interval,'incomplete')
  assert.equal(step(7,{output:0,wireOut:0}).interval,'no-growth')
  assert.equal(step(8,{actor:'worker'}).interval,'no-new-request')
  task.messages.push({from:'user',time:at(15),requestId:'owner-2',text:'second'})
  rt.goal=2
  assert.equal(step(9,{goal:2}).eligible,'insufficient')
  assert.equal(prior.v2.chargeCount,1)
  assert.equal(prior.chargeCount,8) // Frozen v1 still observes the complete window.
  assert.equal(step(10,{goal:2}).streak,1)
  assert.equal(step(11,{goal:2,attempt:{goal:1}}).interval,'incomplete')
  assert.equal(prior.v2.unknownGoalCharges,1)
})
test('owner boundaries require a complete monotone genuine owner timeline and exclude equal-clock ambiguity',()=>{
  const task=shadowTask()
  task.messages.push({from:'user',mailId:'peer',time:at(2)}, {from:'user',senderId:'worker',time:at(3)},
    {from:'user',requestId:'owner-2',time:at(10)})
  task.runtime.goal=2
  let resolve=chargeGoalResolver(task)
  const legacy=t=>mainCharge(1,{goal:undefined,start:at(t)})
  assert.deepEqual(resolve(legacy(9)),{goal:1,source:'owner-boundary'})
  assert.deepEqual(resolve(legacy(10)),{goal:null,source:'unknown'})
  assert.deepEqual(resolve(legacy(11)),{goal:2,source:'owner-boundary'})
  assert.equal(resolve({...legacy(9),attempt:{dispatchedAt:at(11)}}).goal,null)
  for(const damaged of [t=>t.messages.pop(),t=>t.messages.at(-1).requestId='owner-1',
    t=>t.messages.at(-1).time=at(0),t=>t.messages[0].requestId=undefined,t=>t.messages.at(-1).delivery='rejected']){
    const t=structuredClone(task);damaged(t);resolve=chargeGoalResolver(t)
    assert.equal(resolve(legacy(9)).goal,null)
    assert.equal(resolve(mainCharge(1,{goal:2})).goal,2)
  }
  task.runtime.charges.push(legacy(9),legacy(10),legacy(11))
  const s=observed(task)
  assert.equal(s.chargeCount,3);assert.equal(s.v2.chargeCount,1);assert.equal(s.v2.unknownGoalCharges,1)
  assert.equal(s.v2.metricCompleteness.outputTokens,'partial')
})
test('cache provenance distinguishes explicit zero, historical missing, and SDK defaults; partial totals retain evidence',()=>{
  const t=shadowTask(),rt=t.runtime
  assert.deepEqual(observed(t).v2.metricCompleteness,{cached:'none',wireOut:'none',outputTokens:'none'})
  rt.charges.push(mainCharge(1,{output:0,wireOut:0}))
  let s=observed(t)
  assert.deepEqual(s.v2.metricCompleteness,{cached:'complete',wireOut:'complete',outputTokens:'complete'})
  assert.equal(s.v2.cached,0)
  rt.charges.push(mainCharge(2,{cached:0,usageProvenance:undefined,output:undefined,wireOut:4}),
    mainCharge(3,{cached:0,usageProvenance:{cached:'sdk-default'},wireOut:undefined}))
  s=observed(t,s)
  assert.deepEqual(s.v2.metricCompleteness,{cached:'partial',wireOut:'partial',outputTokens:'partial'})
  assert.deepEqual([s.v2.cached,s.v2.wireOut,s.v2.outputTokens],[0,4,2])
  for(const c of rt.charges)c.usageProvenance={cached:'missing'}
  assert.equal(observed(t,s).v2.cached,null)
  rt.charges.push(mainCharge(4,{usageProvenance:undefined,cached:5}),mainCharge(5,{usageProvenance:undefined,cached:5,
    attempt:{usageProvenance:{cached:'sdk-default'},receipt:{usageProvenance:{cached:'explicit'}}}}))
  assert.equal(observed(t,s).v2.cached,null)
  const sdk=markSdkUsage({prompt_tokens_details:{cached_tokens:9}},9,0)
  rt.charges.push(mainCharge(6,{usageProvenance:usageBucketProvenance(sdk),cached:9}))
  assert.equal(observed(t,s).v2.cached,null)
})
test('v2 hashes unioned line/version/seed coverage, proven mutations and distinct completed check commands',()=>{
  const t=shadowTask(),rt=t.runtime,ops=rt.toolOperations=[]
  const op=(capability,extra={})=>ops.push({id:'op'+ops.length,capability,phase:'CONFIRMED',target:'private.ts',goal:1,
    effect:'read-only',calls:[{window:'w'}],...extra})
  const version=digest('a'),other=digest('b')
  const read=(sha,ranges)=>op('file.read',{fileDigest:sha,readCoverage:ranges})
  let previous=observed(t)
  const changes=()=>{
    rt.charges.push(mainCharge(rt.charges.length+1))
    const next=observed(t,previous),changed=next.v2.workProgress!==previous.v2.workProgress
    previous=next;return changed
  }
  read(version,[[1,5]]);assert.equal(changes(),true)
  read(version,[[3,5],[1,2]]);assert.equal(changes(),false)
  read(version,[[3,7]]);assert.equal(changes(),true)
  read(other,[[1,7]]);assert.equal(changes(),true)
  op('hippo_outline');assert.equal(changes(),true)
  op('hippo_outline');assert.equal(changes(),false)
  op('hippo_project_map',{target:'["a","b"]'});assert.equal(changes(),true)
  op('hippo_project_map',{target:'["b"]'});assert.equal(changes(),false)
  op('file.edit',{effect:'non-idempotent-write',mutationPaths:[{beforeSha:version,afterSha:version}],mutationSeq:5});assert.equal(changes(),false)
  op('file.edit',{effect:'non-idempotent-write',mutationPaths:[{beforeSha:version,afterSha:other}],mutationSeq:6});assert.equal(changes(),true)
  op('file.edit',{effect:'non-idempotent-write',mutationPaths:[{beforeSha:'unavailable',afterSha:other}],mutationSeq:7});assert.equal(changes(),false)
  assert.equal(previous.v2.interval,'incomplete')
  const check=(command,status='succeeded')=>rt.jobs.push({id:'j'+rt.jobs.length,command,status,name:'bash',actor:'main',window:'w',goal:1,end:at(10)})
  check('node --test');assert.equal(changes(),true)
  check('node   --test','failed');assert.equal(changes(),false)
  check('node --test other.js');assert.equal(changes(),true)
  op('file.read',{fileDigest:other});assert.equal(changes(),false)
  assert.equal(previous.v2.interval,'incomplete')
  assert.ok(!JSON.stringify(previous.v2).includes('private.ts'));assert.ok(!JSON.stringify(previous.v2).includes('node --test'))
})
test('H3 range witness counts only displayed, consecutive, untruncated numbered lines',()=>{
  const lines=[{number:3,text:'alpha'},{number:4,text:'cut... (line truncated to 3 chars)'},{number:5,text:'omega'}]
  const r={isError:false,value:{offset:3,totalLines:5,lines},content:[{type:'text',text:'<path>x</path>\n<type>file</type>\n<content>\n'+lines.map(l=>l.number+': '+l.text).join('\n')+'\n\n(End of file - total 5 lines)\n</content>'}]}
  assert.deepEqual(visibleReadCoverage(r),[[3,3],[5,5]])
  assert.equal(visibleReadCoverage({...r,content:[{type:'text',text:'spilled reference'}]}),undefined)
  assert.equal(visibleReadCoverage({...r,value:{...r.value,offset:2}}),undefined)
})
test('a duplicate cursor hits zero SQL, a failed transaction cannot advance the cache, and release survives outer rollback',()=>{
  const db=new DatabaseSync(':memory:')
  let sql=0
  const counted={exec(s){sql++;return db.exec(s)},prepare(s){sql++;return db.prepare(s)}}
  const observer=new CognitiveFreshness(counted),t=shadowTask()
  const n=()=>db.prepare('SELECT COUNT(*) n FROM cognitive_shadow').get().n
  observer.observe(t,'w',shadowPolicy);const after=sql
  observer.observe(t,'w',shadowPolicy);assert.equal(sql,after)
  db.exec("CREATE TRIGGER shadow_fault BEFORE INSERT ON cognitive_shadow BEGIN SELECT RAISE(ABORT,'fixture'); END")
  const newer={...shadowPolicy,basis:101}
  assert.throws(()=>observer.observe(t,'w',newer),/fixture/);assert.equal(n(),1)
  db.exec('DROP TRIGGER shadow_fault')
  observer.observe(t,'w',newer);assert.equal(n(),2)
  db.exec('BEGIN');observer.releaseTask(t.id);assert.equal(n(),0);db.exec('ROLLBACK')
  const before=sql;observer.observe(t,'w',newer);assert.ok(sql>before);assert.equal(n(),2)
  observer.releaseTask(t.id);observer.observe(t,'w',newer);assert.equal(n(),1);db.close()
})
test('retention cleans idle tasks on the sixteenth insert, invalidates evicted windows and limits the per-instance cache to 64',()=>{
  const db=new DatabaseSync(':memory:'),observer=new CognitiveFreshness(db)
  const t=shadowTask(),other={...t,id:'other'}
  const count=(...params)=>db.prepare('SELECT COUNT(*) n FROM cognitive_shadow'+(params.length?' WHERE task=?':'')).get(...params).n
  observer.observe(t,'old',shadowPolicy)
  for(let n=1;n<64;n++)observer.observe(t,'active',{...shadowPolicy,basis:n})
  for(let n=64;n<79;n++)observer.observe(t,'active',{...shadowPolicy,basis:n})
  assert.equal(count(t.id),79)
  observer.observe(other,'b',shadowPolicy)
  assert.equal(count(t.id),64);assert.equal(count(),65)
  observer.observe(t,'old',shadowPolicy);assert.equal(count(t.id),65)
  for(let n=0;n<90;n++)observer.observe({...t,id:'new'+n},'w',shadowPolicy)
  assert.equal(observer.lastByWindow.size,64);db.close()
})
test('global 4096+15 physical bound survives restart before every sixteenth insertion and rollover',()=>{
  const db=new DatabaseSync(':memory:'),t=shadowTask()
  let observer=new CognitiveFreshness(db)
  db.exec("WITH RECURSIVE seed(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seed WHERE i<4096) INSERT INTO cognitive_shadow(task,window,body) SELECT 'seed'||i,'archived','{}' FROM seed")
  const count=()=>db.prepare('SELECT COUNT(*) n FROM cognitive_shadow').get().n
  for(let cycle=0;cycle<4;cycle++){
    for(let n=0;n<15;n++)observer.observe({...t,id:'new'+cycle+'-'+n},'w',shadowPolicy)
    assert.equal(count(),4111)
    if(cycle%2)observer.observe({...t,id:'sixteen'+cycle},'w',shadowPolicy)
    else observer=new CognitiveFreshness(db)
    assert.equal(count(),4096)
    // A reused row id after releasing the newest task must not reset the sixteen-insert budget.
    const newest='released'+cycle;observer.observe({...t,id:newest},'w',shadowPolicy);observer.releaseTask(newest)
    observer=new CognitiveFreshness(db)
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE type='table'").get().n,1);db.close()
})
test('prefix replay freezes v1, attributes goals at physical admission, excludes future settlements and emits anonymous outcomes',()=>{
  const t=shadowTask(),rt=t.runtime
  t.messages.push({from:'user',time:at(9),requestId:'owner-2',text:'private instruction'})
  rt.goal=2
  const route={provider:'https://private.invalid/private-token',model:'private-model'}
  for(let i=1;i<=9;i++)rt.charges.push(mainCharge(i,{goal:undefined,attempt:{wire:route},estimatedNano:0}))
  rt.charges[7].attempt.auxiliary=true
  rt.jobs.push({id:'late',actor:'main',window:'w',goal:1,name:'bash',command:'node --test',status:'succeeded',start:at(1),end:at(7)})
  const r=createFreshnessReplay(),rows=[];r.addTask(t,s=>rows.push(s));r.addTask(t)
  const data=r.summary()
  assert.equal(data.samples,9);assert.equal(data.duplicateRequests,9);assert.equal(data.v2.samples,8);assert.equal(data.v2.auxiliaryExcluded,1)
  assert.equal(data.v1.counts.outputWithoutProgress,7)
  assert.equal(rows[0].goal,2);assert.equal(rows[0].v2.goal,1);assert.equal(rows[4].v2.goal,2)
  assert.equal(rows[1].v2.workProgress,rows[2].v2.workProgress)
  assert.notEqual(rows[2].v2.workProgress,rows[3].v2.workProgress)
  assert.equal(data.v2.eligible+data.v2.insufficient+data.v2.incomplete,data.v2.samples)
  assert.equal(data.v2.target.triggers,data.v2.counts.outputWithoutWorkProgress)
  assert.equal(data.cost.observedRequestEstimateNano.median,0)
  const summary=JSON.stringify(data)
  for(const secret of [t.id,t.messages[1].text,route.model,route.provider,rt.charges[0].id,'node --test'])assert.ok(!summary.includes(secret))
  const subgroup=summarizeFreshnessComparison(rows.slice(0,2),rows)
  assert.equal(subgroup.samples,2)
})
test('replay marks unknown goals, undated milestones and ambiguous settlement ticks incomplete, not eligible negatives',()=>{
  const t=shadowTask();t.runtime.goal=2
  for(let i=1;i<=4;i++)t.runtime.charges.push(mainCharge(i,{goal:undefined}))
  const r=createFreshnessReplay();r.addTask(t)
  assert.equal(r.summary().v2.incomplete,4)
  const u=shadowTask()
  for(let i=1;i<=5;i++)u.runtime.charges.push(mainCharge(i))
  u.runtime.charges[1].end=u.runtime.charges[2].start
  u.runtime.operations.push({id:'private-op',status:'confirmed',created:at(7)})
  const a=createFreshnessReplay(),rows=[];a.addTask(u,s=>rows.push(s))
  assert.deepEqual(rows.map(s=>s.v2.historyIncomplete),[false,false,true,true,true])
  assert.equal(a.summary().v2.eligible,0)
})

test('a future verification cannot censor an earlier proven prefix; a broken durable mutation witness stays incomplete',()=>{
  const t=shadowTask();for(let i=1;i<=6;i++)t.runtime.charges.push(mainCharge(i))
  t.runtime.loop={contract:{goal:1},verification:{conditions:[{key:'delivered',status:'PASS'}]},history:[
    {taskId:t.id,agentId:t.agentId,from:null,to:'RUNNING',goal:1,time:at(0)},
    {taskId:t.id,agentId:t.agentId,from:'RUNNING',to:'VERIFYING',goal:1,time:at(9)}]}
  const replay=createFreshnessReplay(),rows=[];replay.addTask(t,row=>rows.push(row))
  assert.deepEqual(rows.map(s=>s.v2.historyIncomplete),[false,false,false,false,true,true])
  t.runtime.mutationHistory=runtime().mutationHistory
  t.runtime.mutationHistory.jobs.count=1
  const damaged=createFreshnessReplay();damaged.addTask(t);assert.equal(damaged.summary().v2.incomplete,6)
})

test('actual Host settles a verified read range and preserves admission when the shadow SQLite write fails',async t=>{
  await prepareToolExecutor()
  const dir=mkdtempSync(join(tmpdir(),'hippo-shadow-host-')),dbPath=join(dir,'host.sqlite'),store=new Store(dbPath,64,'h1','h2','h3')
  const fault=new DatabaseSync(dbPath),window=randomUUID(),requestId=randomUUID(),now=new Date().toISOString()
  t.after(()=>{fault.close();store.close();assert.equal(dirname(dir),tmpdir());rmSync(dir,{recursive:true,force:true,maxRetries:3})})
  const task=store.submit(composerAgentId,'inspect',[],requestId,10,[{from:'user',requestId,text:'inspect',time:now,delivery:'sent'}],
    {native:true,modelId:'offline',modelLabel:'fixture',project:dir,prompt:'inspect',parentId:null})
  store.change(task.id,'fixture.start','active',(rt,row)=>{
    startLoop(row,dir,'owner');row.state='working';row.childId=window
    rt.loop.window=window;rt.loop.generation=1;rt.windows.push({id:window,reason:'initial',start:now,goal:1,cursor:0,trigger:'initial'})
  })
  const signal=new AbortController().signal
  const tools=new ProjectTools(store,{}, {},task.id,dir,dir,window,'main',{current:()=>true},signal,65536)
  const session={id:window,requestContext:()=>({contextWindow:65536}),requestHeader:()=>undefined,snapshotEvents:()=>[]}
  const file=join(dir,'fixture.txt');writeFileSync(file,'one\ntwo\n')
  let boundary
  bindToolOperations({on(){},tools:{bindOperations(_agent,b){boundary=b}}},{store,task:task.id,window,generation:1,agent:{session},
    actor:'main',cwd:dir,home:dir,current:()=>true,authorize:()=>({kind:'allow'}),owned:new Map(),historyOnly:false,
    start:(exec,id)=>tools.startJob(exec,id),settle:(id,text,failed,commit)=>tools.settleJob(id,text,failed,commit)})
  const callId=randomUUID(),exec={name:'read',callId,rootCallId:callId,token:Symbol(),arguments:{file_path:'fixture.txt'},signal}
  const definition={parameters:{type:'object',additionalProperties:true},output:{schema:{},render(){}},execute(){}}
  const lease=boundary.prepare(exec,definition,'@deepseek-ai/dsh-tool-fs')
  lease.policy('allow');lease.admit(definition);lease.beforeBody(definition)
  const result={isError:false,value:{path:file,offset:1,totalLines:2,lines:[{number:1,text:'one'},{number:2,text:'two'}]},
    content:[{type:'text',text:'<path>fixture.txt</path>\n<type>file</type>\n<content>\n1: one\n2: two\n\n(End of file - total 2 lines)\n</content>'}]}
  lease.returned(result);lease.beforePost(result);lease.finish(result)
  assert.deepEqual(store.task(task.id).runtime.toolOperations.at(-1).readCoverage,[[1,2]])
  const request={provider:'local',model:'offline',sessionId:window,messages:[{role:'user',content:[{type:'text',text:'inspect'}]}],tools:[],signal}
  tools.admit(request,session,()=>assert.fail('unexpected rotation'))
  const expected=structuredClone(tools.decision)
  assert.equal(expected.action,'keep')
  assert.equal(fault.prepare('SELECT COUNT(*) n FROM cognitive_shadow').get().n,1)
  store.freshness.releaseTask(task.id)
  fault.exec("CREATE TRIGGER shadow_fault BEFORE INSERT ON cognitive_shadow BEGIN SELECT RAISE(ABORT,'offline fault'); END")
  const warning=t.mock.method(process,'emitWarning',()=>{})
  tools.admit(request,session,()=>assert.fail('shadow failure attempted a rotation'))
  assert.deepEqual(tools.decision,expected)
  assert.equal(warning.mock.calls.filter(c=>c.arguments[1]?.code==='HIPPO_SHADOW_WRITE').length,1)
  assert.equal(fault.prepare('SELECT COUNT(*) n FROM cognitive_shadow').get().n,0)
})
