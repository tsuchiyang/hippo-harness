import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { Collaboration, selectCollaboration } from './collaboration.ts'
import { digest, now } from './continuity.ts'
import { Operations } from './operations.ts'
import { ProjectTools } from './project-tools.ts'
import { ParallelAgents } from './parallel.ts'
import { ProjectRun } from './project-run.ts'
import { ExperienceLibrary } from './experience.ts'
import { Resources } from './resource-scheduler.ts'
import { Store, composerAgentId } from './state.ts'
import { Workbench } from './service.ts'
import { WriteCoordinator } from './write-coordinator.ts'
import { prepareStage, proposedChanges, stageSharedRequest } from './task-stage.ts'
import { writeToolReceipt } from './tool-contract.ts'

function setup(t) {
  const base=realpathSync.native(tmpdir()),dir=realpathSync.native(mkdtempSync(join(base,'hippo-cognitive-workflows-')))
  assert.equal(dirname(dir),base);assert.match(basename(dir),/^hippo-cognitive-workflows-/u)
  const project=join(dir,'project'),home=join(dir,'home')
  mkdirSync(project);mkdirSync(home)
  const policy={id:'test-space',project,permission:'project',strategy:'shared',members:8,requests:30,nano:null,maxDepth:3,maxAuto:8}
  const store=new Store(join(home,'state.sqlite'),100,'h1','h2','h3',policy)
  const resources=new Resources(home);store.resources=resources
  t.after(()=>{store.close();resources.close();rmSync(dir,{recursive:true,force:true})})
  function task(peer){
    const row=store.submit(peer?.id??composerAgentId,'fixture',[],randomUUID(),20,[],
      {modelId:'fixture',modelLabel:'Fixture',project,prompt:'fixture',parentId:null,team:true,native:true,...(peer?{peerId:peer.id}:{})})
    return store.update(row.id,{state:'working',childId:randomUUID()},'task.started','fixture')
  }
  return {home,project,store,resources,task}
}
const authority={capacity:true,canDraft:true,worker:true,peer:true,subagent:true,satisfied:new Set()}
test('routing requires semantic independence and obeys resource and file authority',()=>{
  const plan=(facts,host=authority)=>selectCollaboration({goal:'Review the change',...facts},host)
  assert.equal(plan({files:['a.txt','b.txt'],complexity:9,parallelism:99,conflict:.9}).strategy,'direct')
  assert.equal(plan({depends_on:[],files:['a.txt']}).strategy,'subagent')
  assert.equal(plan({depends_on:[],shared_contract:'wire schema'}).strategy,'direct')
  assert.deepEqual(plan({depends_on:['wait for schema confirmation'],files:['unrelated.ts']}).waitingFor,['wait for schema confirmation'])
  assert.equal(plan({depends_on:['finished'],files:['a.txt'],access:'draft'},{...authority,satisfied:new Set(['finished'])}).strategy,'worker')
  assert.equal(plan({depends_on:[],files:['a.txt'],access:'draft'},{...authority,canDraft:false}).strategy,'direct')
  assert.equal(plan({interaction:'iterative'},{...authority,capacity:false}).strategy,'direct')
  assert.equal(plan({interaction:'iterative',shared_contract:'wire schema'}).strategy,'peer')
  assert.equal(plan({interaction:'iterative',access:'draft',files:['a.txt']}).strategy,'hybrid')
  assert.throws(()=>plan({depends_on:'yes'}),{code:'COLLAB_FACTS'})
})
test('iterative dispatch returns one durable mailbox receipt and preserves the shared contract',async t=>{
  const e=setup(t),wakes=[],peers=new ParallelAgents(e.store,e.home,20,id=>wakes.push(id))
  const create=name=>peers.create({name,project:e.project,modelId:'fixture',access:'read',requestId:randomUUID()},'Fixture')
  const sender=create('Owner'),recipient=create('Reviewer'),task=e.task(sender),service=new Collaboration(e.store,peers)
  const input={action:'execute',to:recipient.id,interaction:'iterative',goal:'Review the schema',shared_contract:'Retain the public version field'}
  const unused=()=>assert.fail('no worker should be created')
  const send=(request=input)=>service.route(e.store.task(task.id),task.childId,request,unused,unused)
  assert.deepEqual((await send({...input,depends_on:['the approved design']})).waitingFor,['the approved design'])
  assert.equal((e.store.snapshot().mail??[]).length,0)
  const first=await send(),again=await send()
  assert.equal(first.delivery,'accepted');assert.equal(again.receipt.key,first.key)
  const entries=e.store.snapshot().mail.filter(m=>m.senderTask===task.id)
  assert.equal(entries.length,1);assert.equal(entries[0].phase,'queued');assert.ok(entries[0].text.includes(input.shared_contract))
  assert.ok(wakes.length);assert.equal(e.store.task(task.id).runtime.charges.length,0)
})

test('merge preview shows the current recipient commitment and apply fences unaccepted or superseded reviews',async t=>{
  const e=setup(t),peers=new ParallelAgents(e.store,e.home,20,()=>{}),writes=new WriteCoordinator(':memory:')
  t.after(()=>writes.close())
  const create=name=>peers.create({name,project:e.project,modelId:'fixture',access:'draft',requestId:randomUUID()},'Fixture')
  const source=e.task(create('Sender')),target=e.task(create('Recipient')),other=e.task(create('Other recipient'))
  const host={config:{home:e.home,node:process.execPath},store:e.store,writes,workspace:e.store.workspacePolicy}
  const api=(op,fields={})=>Workbench.prototype.dispatch.call(host,{op,taskId:target.id,...fields})
  const state=s=>e.store.update(target.id,{state:s},'fixture.state',s)
  const send=async(recipient,goal)=>{
    const meta={intent:'independent review',target:goal,required_action:'Return findings',status:'claimed',
      changed_files:[],constraints:['retain case'],evidence_refs:[],unresolved:[]}
    const sent=await peers.send(source.id,source.childId,{to:recipient.agentId,text:'Assignment',kind:'request',key:randomUUID(),handoff:meta})
    const mail=e.store.inbox(recipient.id).find(m=>m.id===sent.id)
    assert(peers.bind(mail,recipient.childId));peers.received(mail,recipient.childId)
    return sent.id
  }
  const decision={decision:'accept',scope:'as-assigned',next_action:'Review the file',verification:'Check published case'}
  const mail=await send(target,'Check text case'),hidden=await send(other,'Other private assignment')
  peers.acknowledge(other.id,other.childId,hidden,{...decision,next_action:'Other private commitment'})
  writeFileSync(join(e.project,'value.txt'),'old')
  writeFileSync(join(e.project,'verify.test.cjs'),"require('node:assert/strict').equal(require('node:fs').readFileSync('value.txt','utf8'),'new')")
  prepareStage(e.home,target)
  await stageSharedRequest(e.home,target,'main',{path:'value.txt',base:digest('old'),content:'new'})
  state('completed')
  const preview=()=>api('merge.preview',{reviewId:'same-review'}),apply=plan=>api('merge.apply',{operation:plan.operation,approved:true})
  const initial=await preview()
  assert.deepEqual(initial.handoffs,[]);assert.equal(initial.canApply,true);assert.equal(initial.proof.handoffReview,undefined)
  state('working')
  const clarify=peers.acknowledge(target.id,target.childId,mail,{...decision,scope:['My own paraphrase']})
  assert.equal(clarify.state,'CLARIFY')
  state('completed')
  await assert.rejects(apply(initial),{code:'MERGE_HANDOFF_CHANGED'})
  const pending=await preview();assert.equal(pending.handoffs[0].state,'CLARIFY');assert.equal(pending.canApply,false)
  await assert.rejects(apply(pending),{code:'MERGE_HANDOFF_UNRESOLVED'})
  state('working')
  const ack=peers.acknowledge(target.id,target.childId,mail,decision)
  assert.equal(ack.state,'ACCEPTED');assert.deepEqual(ack.commitment.scope,['Check text case'])
  state('completed')
  await assert.rejects(apply(pending),{code:'MERGE_HANDOFF_CHANGED'})
  const accepted=await preview()
  assert.equal(accepted.handoffs.length,1);assert.equal(accepted.handoffs[0].requiredAction,'Return findings')
  assert.deepEqual(accepted.handoffs[0].commitment,ack.commitment);assert.equal(accepted.canApply,true)
  assert.notEqual(accepted.operation,pending.operation);assert(!JSON.stringify(accepted).includes('Other private'))
  assert.equal(readFileSync(join(e.project,'value.txt'),'utf8'),'old')
  assert.equal((await apply(accepted)).phase,'confirmed');assert.equal(readFileSync(join(e.project,'value.txt'),'utf8'),'new')
  e.store.change(source.id,'fixture.next-goal','source changed',rt=>rt.goal++)
  const stale=await preview()
  assert.equal(stale.handoffs[0].stale,true);assert.equal(stale.canApply,false)
  await assert.rejects(apply(stale),{code:'MERGE_HANDOFF_UNRESOLVED'})
})
test('background worker admission returns before its result and the parent receives the existing report once',{timeout:7000},async t=>{
  const e=setup(t),task=e.task(),service=new Collaboration(e.store,new ParallelAgents(e.store,e.home,20,()=>{}))
  writeFileSync(join(e.project,'review.txt'),'fixture\n')
  const accepted=Promise.withResolvers(),workerOpened=Promise.withResolvers(),finish=Promise.withResolvers()
  const mainNotes=[];let mainTurns=0,role=''
  const windows={defaultPreset:()=>'fixture',open:async request=>{
    const main=request.identity.actor==='main',first=main&&++mainTurns===1
    if(!main){role=request.identity.actor;workerOpened.resolve()}
    return {context:()=>{},send:message=>{if(main)mainNotes.push(message.text)},flush:async()=>{},close:async()=>{},
      whenIdle:async()=>{
        if(!main)return finish.promise
        if(first){
          const input={action:'execute',goal:'Check review.txt',interaction:'fire-and-forget',access:'draft',files:['review.txt'],depends_on:[]}
          const dispatch=await service.route(e.store.task(task.id),request.identity.windowId,input,
            (role,goal,files)=>request.delegate(role,goal,request.signal,files,'receipt'),()=>assert.fail('expected a worker'))
          accepted.resolve(JSON.parse(dispatch.result))
        }
      },
      result:()=>({identity:request.identity,sessionRef:request.identity.windowId,candidate:main?'Review recorded.':'Worker finished its local check.',
        end:{kind:'completed'},cancelled:false,toolJobRefs:[],consumedMessageIds:[]})}
  }}
  const library=new ExperienceLibrary(e.store,e.home,'unused'),run=new ProjectRun(e.store,windows,library,new Operations(e.store),task.id,e.project,e.home,
    new AbortController().signal,'unused',{learning:false})
  const complete=run.run('')
  try{
    const receipt=await Promise.race([accepted.promise,complete.then(()=>assert.fail('parent settled before admission'))])
    await workerOpened.promise
    assert.equal(receipt.delivery,'accepted');assert.equal(receipt.worker,role)
    assert.equal(e.store.task(task.id).runtime.workers[0].status,'working')
    assert.equal(e.store.task(task.id).runtime.workers[0].reported,false)
  }finally{finish.resolve()}
  await complete
  const row=e.store.task(task.id)
  assert.equal(row.runtime.workers.length,1);assert.equal(row.runtime.workers[0].source,'lead');assert.equal(row.runtime.workers[0].reported,true)
  assert.equal(row.runtime.workers[0].result,'Worker finished its local check.')
  assert.equal(e.store.snapshot().events.filter(ev=>ev.type==='worker.reports').length,1)
  assert.equal(mainTurns,2);assert.ok(mainNotes.length>0);assert.equal(row.runtime.charges.length,0)
})
function nativeRead(e,t,path,bytes,overrides={},first=1,count){
  const lines=bytes.replace(/^\uFEFF/u,'').replaceAll('\r\n','\n').split('\n')
  if(lines.at(-1)==='')lines.pop()
  const id='job-'+randomUUID(),value={offset:first,totalLines:lines.length,lines:lines.slice(first-1,count===undefined?undefined:first-1+count).map((text,i)=>({number:first+i,text}))}
  const receiptDigest=writeToolReceipt(e.home,t.id,id,{isError:false,value,content:[{type:'text',text:JSON.stringify(value)}]})
  e.store.change(t.id,'tool.receipt','fixture',rt=>(rt.toolOperations??=[]).push({id,task:t.id,owner:t.agentId,actor:'main',goal:rt.goal,
    name:'read',source:'@deepseek-ai/dsh-tool-fs',capability:'file.read',target:path,phase:'CONFIRMED',fileDigest:digest(bytes),
    receiptDigest,plainReceipt:true,readRevisionVerified:true,...overrides}))
  return id
}
test('omitted staging digest requires the same native task/owner/goal revision; a small hunk preserves the rest',async t=>{
  const e=setup(t),path='large.txt',bytes='prefix\r\n'.repeat(4000)+'old setting\r\nlast line\r\n'
  writeFileSync(join(e.project,path),bytes)
  const task=e.task();prepareStage(e.home,task)
  const stage=(fields,actor='main')=>stageSharedRequest(e.home,e.store.task(task.id),actor,{path,...fields})
  const patch={before:'old setting',after:'new setting'}
  const refuse=run=>assert.rejects(run,{code:'STAGE_PREFLIGHT'})
  for(const mismatch of [{actor:'worker-other'},{owner:'another'},{goal:2},{task:'other'},{readRevisionVerified:false},{plainReceipt:false},{phase:'UNKNOWN'},{source:'extension'},{fileDigest:digest('other')}]){
    nativeRead(e,task,path,bytes,mismatch,4001,1);await refuse(stage({patch}))
  }
  const receipt=nativeRead(e,task,path,bytes,{},4001,1)
  await refuse(stage({patch},'worker-other'))
  await refuse(stage({patch:{before:'last line',after:'x'}}))
  await refuse(stage({patch:{before:'prefix',after:'x'}}))
  nativeRead(e,task,path,bytes,{},4002,1)
  const result=await stage({patch});assert.equal(result.readReceipt,receipt)
  assert.equal(result.base,digest(bytes));assert.equal(result.proposed,digest(bytes.replace('old setting','new setting')))
  assert.equal((await stage({patch})).proposed,result.proposed)
  assert.equal((await stage({})).proposed,result.proposed)
  assert.equal(readFileSync(join(e.project,path),'utf8'),bytes)
  const next=await stage({draft_base:result.proposed,patch:{before:'new setting',after:'reviewed setting'}})
  assert.notEqual(next.proposed,result.proposed)
  await refuse(stage({draft_base:result.proposed,patch:{before:'new setting',after:'stale'}}))
  const fixed=proposedChanges(e.home,task)
  assert.equal(fixed.length,1);assert.equal(fixed[0].text,bytes.replace('old setting','reviewed setting'))
  writeFileSync(join(e.project,path),bytes+'changed')
  await refuse(stage({patch}));await refuse(stage({base:result.base,content:'stale replacement'}))
  assert.deepEqual(proposedChanges(e.home,task),fixed)
  await refuse(stage({path:'../escape.txt',content:'no'}))
  await refuse(stage({path:'new.txt',content:'new'}))
  assert.equal((await stage({path:'new.txt',base:'absent',content:'new'})).base,null)
  const dos='first\r\nsecond\r\nthird\r\n';writeFileSync(join(e.project,'lines.txt'),dos)
  nativeRead(e,task,'lines.txt',dos,{},1,2)
  assert.equal((await stage({path:'lines.txt',patch:{before:'first\nsecond',after:'one\ntwo'}})).proposed,digest('one\r\ntwo\r\nthird\r\n'))
})
test('implicit lookup only queries one task-owned unresolved original, and ambiguous lookups never send',async t=>{
  const e=setup(t),a=e.task(),b=e.task(),calls=[]
  const server=createServer((req,res)=>{
    calls.push(req.method+' '+req.url)
    const clientId=req.url.split('/').at(-1)
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({clientId,id:clientId,status:'completed',result:'fixture receipt'}))
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>new Promise(done=>server.close(done)))
  const origin='http://127.0.0.1:'+server.address().port,service=new Operations(e.store,origin,e.home),signal=new AbortController().signal
  const add=(t,key,scope=origin,status='unknown')=>{const id=randomUUID()
    e.store.change(t.id,'operation.issued','fixture',rt=>rt.operations.push({id,key,hash:digest(key),origin:scope,status,created:now()}));return id}
  const lookup=async(key)=>JSON.parse(await service.request(a.id,'lookup',key,'',signal))
  add(b,'private-task');add(a,'other-service','http://127.0.0.1:8');add(a,'old',origin,'confirmed')
  assert.equal((await lookup()).status,'none');assert.deepEqual(calls,[])
  const original=add(a,'sole',origin,'issued')
  e.store.change(a.id,'fixture.alias','a client key can equal a different canonical ID',rt=>rt.operations.unshift({id:randomUUID(),key:original,
    hash:digest('another intent'),origin,status:'confirmed',created:now()}))
  assert.equal((await lookup()).status,'confirmed');assert.deepEqual(calls,['GET /operations/by-client/'+original])
  for(let i=0;i<7;i++)add(a,i===0?'invoice token=sample-012345':'candidate-'+i)
  const choice=await lookup()
  assert.equal(choice.status,'selection-required');assert.equal(choice.total,7);assert.equal(choice.candidates.length,5)
  assert.ok(!JSON.stringify(choice).includes('private-task'));assert.ok(!JSON.stringify(choice).includes('other-service'));assert.equal(calls.length,1)
  const defs=new Map(),scope={get(){},on(){},tools:{register(def){defs.set(def.name,def)}}}
  new ProjectTools(e.store,{},service,a.id,e.project,e.home,'window','main',{current:()=>true},signal,16384).install(scope,false)
  const api=(key)=>defs.get('hippo_operation').execute({action:'lookup',...(key?{key}:{})},{signal,callId:randomUUID()}).then(JSON.parse)
  const projected=await api()
  assert.equal(projected.total,7)
  assert.deepEqual(projected.candidates.map(({key,created,status})=>({key,created,status})),choice.candidates.map(({id,...visible})=>visible))
  assert.ok(projected.candidates.every(c=>/^O[1-9]\d*$/u.test(c.ref)&&!('id' in c)&&!('payload' in c)))
  assert.equal(projected.candidates[0].key,'invoice token=[redacted]')
  assert.equal(calls.length,1)
  const selected=choice.candidates[1].id,selectedView=await api(projected.candidates[1].ref)
  assert.equal(selectedView.ref,projected.candidates[1].ref);assert.equal(selectedView.status,'confirmed')
  assert.ok(!('key' in selectedView))
  assert.deepEqual(calls,['GET /operations/by-client/'+original,'GET /operations/by-client/'+selected])
  await assert.rejects(service.request(a.id,'start',undefined,'fixture',signal),{code:'OPERATION_KEY'})
  assert.equal(calls.length,2)
})
