import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {buildWindow,formatReadOutput} from '../../../../../packages/fs/tool-fs/src/read-render.ts'
import {formatGrepOutput} from '../../../../../packages/fs/tool-fs-search/src/grep.ts'
import {now} from './continuity.ts'
import {startLoop} from './execution-loop.ts'
import {ObservationLedger,registerObservationFrontier} from './observation-controller.ts'
import {Store,composerAgentId} from './state.ts'
import {projectFileDigest,writeToolReceipt} from './tool-contract.ts'

const nativeFs='@deepseek-ai/dsh-tool-fs',nativeSearch=nativeFs+'-search'
function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'hippo-observation-')),cwd=join(home,'project'),window=randomUUID()
  mkdirSync(cwd)
  const store=new Store(':memory:',64)
  t.after(()=>{store.close();rmSync(home,{recursive:true,force:true})})
  const task=store.submit(composerAgentId,'observe project',[],randomUUID(),10,[],
    {native:true,prompt:'inspect the project',project:cwd,modelId:'offline',modelLabel:'offline',parentId:null})
  const change=fn=>store.change(task.id,'fixture.observation','record',fn)
  change((rt,row)=>{
    row.state='working';row.compose.toolBinding='h3';row.childId=window
    startLoop(row,cwd,'fixture-owner');rt.loop.window=window;rt.windows.push({id:window,start:now(),reason:'open',cursor:0})
  })
  const ledger=new ObservationLedger(),row=()=>store.task(task.id),goal=()=>row().runtime.goal
  const observe=(key,win=window)=>ledger.observe(store,task.id,win,goal(),home,key)
  const last=()=>ledger.summary.recentDeltas.at(-1)
  function file(name,count=1,root=cwd) {
    const path=join(root,name)
    mkdirSync(dirname(path),{recursive:true})
    writeFileSync(path,typeof count==='number'?Array.from({length:count},(_,i)=>'source '+(i+1)).join('\n')+'\n':count)
    return path
  }
  const frontier=(paths,win=window,g=goal())=>registerObservationFrontier(store,task.id,win,g,paths)
  let step=0
  function operation(name,capability,target,result,extra={}) {
    const id=randomUUID(),turn=++step,source=name.startsWith('hippo_')?'hippo':capability==='project.search'?nativeSearch:nativeFs
    const op={id,task:task.id,agent:task.agentId,owner:task.agentId,actor:'main',goal:goal(),name,source,capability,target,
      effect:'read-only',inputDigest:'',semantic:id,phase:result?.isError?'FAILED':'CONFIRMED',created:now(),plainReceipt:true,
      calls:[{session:window,window,turn,step:1,callId:id,rootCallId:id,generation:1}],...extra}
    if(result)op.receiptDigest=writeToolReceipt(home,task.id,id,result)
    change(rt=>(rt.toolOperations??=[]).push(op))
    return op
  }
  async function read(path,offset=1,limit=2000,extra={},root=cwd,maxLineLength=2000) {
    const absolute=join(root,path)
    const page=await buildWindow([readFileSync(absolute,'utf8')],{offset,limit,maxLineLength,maxBytes:50*1024},absolute)
    const result={isError:false,value:{path:absolute,offset,totalLines:page.totalLines,lines:page.lines},
      content:[{type:'text',text:formatReadOutput(absolute,{...page,offset})}]}
    return operation('read','file.read',path,result,{fileDigest:projectFileDigest(root,path),readRevisionVerified:true,...extra})
  }
  function grep(paths,shown=paths.length,extra={}) {
    const matches=paths.map((path,i)=>({path,lineNumber:i+1,line:'matched text'}))
    const text=paths.length?formatGrepOutput({items:matches.slice(0,shown),kept:shown,seen:matches.length,truncated:shown<matches.length}):'No matches found'
    return operation('grep','project.search','.',{isError:false,value:{matches},content:[{type:'text',text}]},extra)
  }
  function glob(paths,shown=paths.length) {
    const text=paths.length?paths.slice(0,shown).join('\n')+(shown<paths.length?'\n\n(Showing '+shown+' of '+paths.length+' paths. The complete result could not be saved; narrow pattern or path to see more.)':''):'No files found'
    return operation('glob','project.search','.',{isError:false,value:{root:'.',paths},content:[{type:'text',text}]})
  }
  function job(status='succeeded',extra={}) {
    const j={id:randomUUID(),window,goal:goal(),actor:'main',name:'pwsh',command:'npm test',status,start:now(),label:'verify',...extra}
    change(rt=>rt.jobs.push(j))
    return j
  }
  const outline=(path,extra)=>operation('hippo_outline','hippo_outline',path,undefined,extra)
  const map=paths=>{frontier(paths);operation('hippo_project_map','hippo_project_map',JSON.stringify(paths))}
  return {home,cwd,task,window,store,row,goal,change,ledger,observe,last,file,frontier,operation,read,grep,glob,job,outline,map}
}

test('native read slices union only current nonoverlapping line ranges, including adjacent and bridging slices',async t=>{
  const f=fixture(t)
  f.file('a.ts',100);f.file('b.ts');f.frontier(['a.ts','b.ts'])
  await f.read('a.ts',1,30);f.observe()
  assert.deepEqual([f.last().deltaFiles,f.last().deltaLines,f.last().tierACoveredBefore,f.last().tierACoveredAfter],[1,30,0,1])
  assert.equal(f.ledger.summary.frontierCoverage,.5);assert.equal(f.ledger.summary.tierAFullReadCoverage,0)
  await f.read('a.ts',50,21);f.observe()
  assert.equal(f.last().deltaLines,21)
  await f.read('a.ts',20,41);f.observe()
  assert.equal(f.last().deltaFiles,0);assert.equal(f.last().deltaLines,19)
  await f.read('a.ts',20,41);f.observe()
  assert.equal(f.last().deltaLines,0)
  await f.read('a.ts',71,30);f.observe()
  assert.equal(f.ledger.summary.totalUniqueLines,100);assert.equal(f.ledger.summary.totalFilesRead,1)
  assert.equal(f.ledger.summary.tierAFullReadCoverage,.5)
  assert.equal(f.ledger.summary.recentDeltas.length,3)
})

test('outlines and maps track structure and frontier independently of read exposure; clipped lines remain partial',async t=>{
  const f=fixture(t)
  f.file('a.ts','very long source line');f.file('b.ts')
  f.map(['a.ts','b.ts']);f.outline('a.ts');f.grep(['b.ts']);f.observe()
  assert.equal(f.ledger.summary.outlinedFiles,1);assert.equal(f.last().deltaGrepFiles,1)
  assert.equal(f.last().deltaFiles,0);assert.equal(f.ledger.summary.totalFilesRead,0);assert.equal(f.ledger.summary.frontierCoverage,0)
  f.outline('a.ts');f.observe()
  assert.equal(f.ledger.summary.outlinedFiles,1)
  await f.read('a.ts',1,1,{},f.cwd,4);f.observe()
  assert.equal(f.ledger.summary.frontierCoverage,.5);assert.equal(f.ledger.summary.tierAFullReadCoverage,0)
  await f.read('a.ts');f.observe()
  assert.equal(f.last().deltaLines,0);assert.equal(f.ledger.summary.tierAFullReadCoverage,.5)
})

test('grep and glob count distinct displayed receipt paths only, excluding off-page and error text',t=>{
  const f=fixture(t)
  for(const path of ['a.ts','b.ts','off-page.ts','later.ts','No files found'])f.file(path)
  f.grep(['a.ts','a.ts','off-page.ts'],2);f.glob(['b.ts','later.ts'],1);f.observe()
  assert.equal(f.last().deltaGrepFiles,2);assert.equal(f.last().emptySearches,0);assert.equal(f.ledger.summary.readTurns,1)
  f.grep(['a.ts','b.ts']);f.glob(['a.ts','b.ts']);f.observe()
  assert.equal(f.last().deltaGrepFiles,0);assert.equal(f.last().emptySearches,0)
  f.glob(['No files found']);f.observe()
  assert.equal(f.last().deltaGrepFiles,1);assert.equal(f.last().emptySearches,0)
  f.grep([]);f.glob([])
  f.operation('grep','project.search','.',{isError:true,error:{message:'later.ts'},content:[{type:'text',text:'later.ts'}]})
  f.observe();assert.equal(f.last().emptySearches,3);assert.equal(f.last().deltaGrepFiles,0)
  f.grep(['off-page.ts']);f.observe();assert.equal(f.last().deltaGrepFiles,1)
})

test('settled check IDs count once, including failed tests and new checks in a zero-file or empty-search turn',async t=>{
  const f=fixture(t)
  f.file('a.ts');f.file('b.ts');f.map(['a.ts','b.ts']);f.observe()
  await f.read('a.ts');f.observe()
  const pending=f.job('running')
  f.job('succeeded',{command:'echo tests'});f.job('failed',{window:'other'});f.job('succeeded',{goal:0});f.job('failed',{actor:'native:child'})
  f.grep([]);assert.equal(f.observe().state,'SATURATED')
  f.change(rt=>{rt.jobs.find(j=>j.id===pending.id).status='failed'})
  f.grep([]);assert.deepEqual(f.observe(),{state:'PROGRESSING'});assert.equal(f.last().deltaFiles,0);assert.equal(f.last().deltaChecks,1)
  f.job('succeeded');assert.deepEqual(f.observe(),{state:'PROGRESSING'})
  assert.equal(f.ledger.summary.totalChecksRun,2);assert.equal(f.last().deltaChecks,1)
  f.grep([]);f.observe();assert.equal(f.last().deltaChecks,0)
})

test('PIVOT suggests at most two unread paths; repeats cool for one real observation, and provider retries do not advance it',t=>{
  const f=fixture(t)
  for(const path of ['a.ts','b.ts','c.ts'])f.file(path)
  f.map(['a.ts','b.ts','c.ts']);assert.deepEqual(f.observe('open'),{state:'EXPLORING'})
  f.outline('a.ts')
  const first=f.observe('request-1')
  assert.equal(first.state,'STUCK');assert.match(first.advisory,/PIVOT.*a\.ts, b\.ts/u);assert.doesNotMatch(first.advisory,/c\.ts/u)
  t.diagnostic(JSON.stringify({pivotUtf8Bytes:Buffer.byteLength(first.advisory)}))
  assert.deepEqual(Object.keys(first),['state','advisory'])
  const before=structuredClone(f.ledger.summary)
  for(let i=0;i<5;i++)assert.deepEqual(f.observe('request-1'),first)
  assert.deepEqual(f.ledger.summary,before)
  f.outline('a.ts');assert.match(f.observe('request-2').advisory,/PIVOT/u)
  f.outline('a.ts');assert.deepEqual(f.observe('request-3'),{state:'STUCK'})
  f.outline('a.ts');assert.match(f.observe('request-4').advisory,/PIVOT/u)
  assert.deepEqual(f.observe('new-user-input'),{state:'EXPLORING'})
  assert.equal(f.ledger.summary.readTurns,5)
})

test('positive deltas distinguish EXPLORING from PROGRESSING, including the exact 40-line boundary',async t=>{
  const f=fixture(t)
  for(const path of ['a.ts','b.ts','c.ts'])f.file(path,150)
  f.map(['a.ts','b.ts','c.ts']);f.observe()
  await f.read('a.ts',1,1);assert.deepEqual(f.observe(),{state:'EXPLORING'})
  await f.read('a.ts',2,40);assert.deepEqual(f.observe(),{state:'EXPLORING'})
  await f.read('a.ts',42,39);assert.equal(f.observe().state,'STUCK')
  await f.read('b.ts',50,1);assert.deepEqual(f.observe(),{state:'PROGRESSING'})
})

test('SATURATED requires three read turns and current Tier-A exposure, cools down, and yields to a real write',async t=>{
  const f=fixture(t)
  f.file('a.ts');f.frontier(['a.ts'])
  await f.read('a.ts');f.observe()
  await f.read('a.ts');assert.deepEqual(f.observe(),{state:'PROGRESSING'})
  await f.read('a.ts');const decision=f.observe()
  assert.equal(decision.state,'SATURATED');assert.match(decision.advisory,/CONVERGENCE.*if evidence is sufficient/u)
  assert.ok(Buffer.byteLength(decision.advisory)<=240)
  t.diagnostic(JSON.stringify({convergenceUtf8Bytes:Buffer.byteLength(decision.advisory)}))
  await f.read('a.ts');assert.match(f.observe().advisory,/CONVERGENCE/u)
  await f.read('a.ts');assert.deepEqual(f.observe(),{state:'SATURATED'})
  f.operation('edit','file.edit','a.ts',undefined,{effect:'non-idempotent-write'})
  await f.read('a.ts');assert.deepEqual(f.observe(),{state:'PROGRESSING'})
  await f.read('a.ts');assert.match(f.observe().advisory,/CONVERGENCE/u)
})

test('six read files without a frontier never imply convergence; two consecutive valueless empty searches can suggest a query pivot',async t=>{
  const f=fixture(t)
  for(let i=0;i<6;i++){const p='f'+i+'.ts';f.file(p);await f.read(p);f.observe()}
  await f.read('f0.ts');assert.deepEqual(f.observe(),{state:'EXPLORING'})
  assert.equal(f.ledger.summary.frontierCoverage,undefined);assert.equal(f.ledger.summary.totalFilesRead,6)
  f.grep([]);assert.deepEqual(f.observe(),{state:'EXPLORING'})
  f.grep([]);assert.match(f.observe().advisory,/PIVOT.*different query/u)
})

test('a dirty version, a revoked path, a projected result and an altered receipt cannot establish current raw coverage',async t=>{
  const f=fixture(t),a=f.file('a.ts','version A'),b=f.file('b.ts','version B')
  f.frontier(['a.ts','b.ts'])
  await f.read('a.ts');f.observe();assert.equal(f.ledger.summary.frontierCoverage,.5)
  writeFileSync(a,'version C');f.observe();assert.equal(f.ledger.summary.totalFilesRead,0);assert.equal(f.ledger.summary.frontierCoverage,0)
  await f.read('b.ts',1,1,{plainReceipt:false,reason:'NATIVE_READ_MATCHED_MEMORY'})
  const corrupt=await f.read('b.ts')
  f.change(rt=>{rt.toolOperations.find(o=>o.id===corrupt.id).receiptDigest='0'.repeat(64)})
  f.operation('read','file.read','b.ts',{isError:false,value:{path:b,offset:1,totalLines:1,lines:[{number:1,text:'wrong bytes'}]},content:[{type:'text',text:'wrong bytes'}]},
    {fileDigest:projectFileDigest(f.cwd,'b.ts')})
  f.observe();assert.equal(f.ledger.summary.totalFilesRead,0)
  // Pre-revision-verification H3 rows can still prove their numbered text against the matching original.
  await f.read('b.ts',1,1,{plainReceipt:undefined,readRevisionVerified:undefined});f.observe();assert.equal(f.ledger.summary.frontierCoverage,.5)
  f.store.trust.save({category:'file',action:'read',risk:'read',path:'a.ts',allowed:false})
  f.observe();assert.deepEqual(f.ledger.summary.unreadTierA,[]);assert.equal(f.ledger.summary.frontierCoverage,1)
})

test('session, root owner, actor, scope and original call identity all bind receipts; aliases and fake capabilities do not grant reads',async t=>{
  const f=fixture(t);f.file('a.ts');f.frontier(['a.ts'])
  const own={session:f.window,window:f.window,turn:1,step:1,callId:'retry',rootCallId:'retry',generation:1}
  for(const extra of [{task:'other'},{owner:'other'},{agent:'other'},{actor:'native:session'},{goal:0},{phase:'EXECUTING'},
    {calls:[{...own,session:'child'}]},{calls:[{...own,window:'retired'},own]},{source:'extension'},
    {name:'hippo_outline'},{resultFailed:true}])await f.read('a.ts',1,1,extra)
  f.grep(['a.ts'],1,{owner:'other'});f.observe()
  assert.equal(f.ledger.summary.totalFilesRead,0);assert.equal(f.ledger.summary.readTurns,0);assert.equal(f.last().deltaGrepFiles,0)
})

test('goal and window rotation discard old ranking, line ranges and cooldown; a late map cannot alter the replacement',async t=>{
  const f=fixture(t);f.file('a.ts');f.file('b.ts')
  f.map(['a.ts']);await f.read('a.ts');f.observe();assert.equal(f.ledger.summary.frontierCoverage,1)
  f.change(rt=>{rt.goal++;rt.loop.contract.goal=rt.goal})
  f.frontier(['a.ts'],f.window,1)
  assert.deepEqual(f.observe(),{state:'EXPLORING'});assert.equal(f.ledger.summary.totalFilesRead,0);assert.equal(f.ledger.summary.frontierCoverage,undefined)
  f.frontier(['b.ts']);assert.deepEqual(f.observe(),{state:'EXPLORING'});assert.deepEqual(f.ledger.summary.unreadTierA,['b.ts'])
  const next=randomUUID()
  f.change((rt,row)=>{rt.loop.window=next;row.childId=next;rt.windows.push({id:next,start:now(),cursor:0,reason:'rotate'})})
  f.frontier(['a.ts'],next);f.frontier(['b.ts'],f.window)
  f.observe(undefined,next);assert.deepEqual(f.ledger.summary.unreadTierA,['a.ts']);assert.equal(f.ledger.summary.readTurns,0)
})

test('an assigned worker observes only its own active window and its own draft file version',async t=>{
  const f=fixture(t),id='worker-'+randomUUID(),win=randomUUID(),draft=join(f.home,'tasks',f.task.id,'workers',id,'draft')
  f.change(rt=>rt.workers.push({id,window:win,goal:rt.goal,role:'review',assignment:'check a.ts',start:now(),status:'working',files:['a.ts']}))
  f.file('a.ts','main');f.file('a.ts','worker',draft);f.file('b.ts')
  f.frontier(['a.ts'],win);f.frontier(['b.ts'])
  const call={window:win,session:win,generation:1,turn:1,step:1,callId:'w-read',rootCallId:'w-read'}
  await f.read('a.ts',1,1,{actor:id,agent:id,calls:[call]},draft);f.job('succeeded',{window:win,actor:id})
  f.observe();assert.equal(f.ledger.summary.totalFilesRead,0);assert.equal(f.ledger.summary.totalChecksRun,0)
  assert.deepEqual(f.ledger.summary.unreadTierA,['b.ts'])
  const ledger=new ObservationLedger()
  ledger.observe(f.store,f.task.id,win,f.goal(),f.home)
  assert.equal(ledger.summary.frontierCoverage,1);assert.equal(ledger.summary.totalChecksRun,1)
  f.change(rt=>{rt.workers[0].status='returned'});assert.deepEqual(ledger.observe(f.store,f.task.id,win,f.goal(),f.home),{state:'EXPLORING'})
  assert.equal(ledger.summary.readTurns,0);assert.equal(ledger.summary.frontierCoverage,undefined)
})

test('successive maps keep the earliest 16 unique paths and a Unicode pivot never exceeds its byte budget',t=>{
  const f=fixture(t)
  const long='例'.repeat(65)+'.ts',paths=[long,...Array.from({length:17},(_,i)=>'p'+i+'.ts')]
  for(const path of paths)f.file(path)
  f.map(paths.slice(0,8));f.observe();f.map(paths.slice(4));const next=f.observe()
  assert.equal(f.last().tierATotal,16);assert.deepEqual(f.ledger.summary.unreadTierA,paths.slice(0,16))
  assert.match(next.advisory,/PIVOT/u);assert.ok(Buffer.byteLength(next.advisory)<=240)
  assert.ok(!next.advisory.includes(long.slice(0,10)));assert.equal(next.advisory.split(/\r?\n/u).length,1)
})

test('file aliases count once; a rename invalidates original exposure while keeping the fact that a search or outline was shown',async t=>{
  const f=fixture(t),a=f.file('Source.ts',3),alias=process.platform==='win32'?'SOURCE.ts':'Source.ts'
  f.frontier(['Source.ts',alias]);f.outline('Source.ts');await f.read('Source.ts');f.observe()
  await f.read('Source.ts',1,1,{target:alias});f.observe()
  assert.equal(f.last().deltaLines,0);assert.equal(f.last().deltaFiles,0);assert.equal(f.last().tierATotal,1)
  f.grep(['Source.ts']);renameSync(a,join(f.cwd,'moved.ts'));f.observe()
  assert.equal(f.last().deltaGrepFiles,1);assert.equal(f.ledger.summary.totalFilesRead,0)
  assert.equal(f.ledger.summary.frontierCoverage,undefined);assert.equal(f.ledger.summary.outlinedFiles,1)
})

test('legacy slices require byte-matched original lines and visible native output; malformed receipts stay silent',async t=>{
  const f=fixture(t),path=f.file('a.ts','one\r\ntwo\r\nthree\r\n')
  f.frontier(['a.ts'])
  f.operation('read','file.read','a.ts',{isError:false,value:{path,offset:2,totalLines:3,lines:[{number:2,text:'two'}]},
    content:[{type:'text',text:'This text was already in a previous checkpoint.'}]},{plainReceipt:false,fileDigest:projectFileDigest(f.cwd,'a.ts')})
  f.operation('glob','project.search','.',{isError:false,value:{paths:['a.ts']},content:null})
  f.observe();assert.equal(f.ledger.summary.totalFilesRead,0);assert.equal(f.last().deltaGrepFiles,0)
  await f.read('a.ts',2,1,{readRevisionVerified:undefined,plainReceipt:undefined});f.observe()
  assert.equal(f.last().deltaLines,1);assert.equal(f.ledger.summary.frontierCoverage,1);assert.equal(f.ledger.summary.tierAFullReadCoverage,0)
})
