import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {ParallelAgents} from './parallel.ts'
import {Store} from './state.ts'
import {MemoryExchange} from './memory-exchange.ts'
import {digest} from './continuity.ts'
import {readToolReceipt} from './tool-contract.ts'
import {decodeMemory,projectSent} from './cognitive-projection.ts'

const python=process.env.HIPPO_PYTHON??'python',wheel=process.env.HIPPO_COGNITIVE_WHEEL
const msg={intent:'review changes',target:'report',status:'claimed',changed_files:['a.md','b.md'],constraints:[],evidence_refs:[],unresolved:[],required_action:'review both files'}
const content='Two source lines.\nSecond line.\n'
const sessions=new Map()
function directory(t){
  const root=mkdtempSync(join(tmpdir(),'hippo-cognitive-handoff-'))
  t.after(()=>{sessions.get(root)?.close();assert.equal(dirname(root),tmpdir());assert.match(basename(root),/^hippo-cognitive-handoff-/u);rmSync(root,{recursive:true,maxRetries:3})})
  mkdirSync(join(root,'home'));mkdirSync(join(root,'project'))
  return root
}
function open(root){
  const project=join(root,'project'),home=join(root,'home'),space='fixture-workspace'
  const policy={id:space,project,permission:'project',strategy:'shared',members:8,requests:0,nano:0,experimentArm:'D'}
  const store=new Store(join(home,'workbench.sqlite'),100,'h1','h2','h3',policy)
  const memory=new MemoryExchange(home,python,'D',wheel)
  store.memory=memory
  const peers=new ParallelAgents(store,home,20,()=>{})
  const env={store,peers,memory,home,project,space,close(){if(sessions.delete(root)){memory.close();store.close()}}}
  sessions.set(root,env);return env
}
function prepare(env,seed=true){
  const {peers,store,project,space}=env
  const create=name=>peers.create({name,modelId:'offline',project,access:'draft',requestId:randomUUID()},'Offline')
  const a=create('Sender'),b=create('Reviewer'),c=create('Third')
  const task=peer=>{
    const row=store.submit(peer.id,peer.name,[],randomUUID(),20,[],{peerId:peer.id,prompt:'Fixture',project,modelId:'offline',modelLabel:'Offline',parentId:null,native:true})
    return store.update(row.id,{state:'working',childId:randomUUID()},'fixture.window','offline')
  }
  const source=task(a),target=task(b),id='job-'+randomUUID()
  writeFileSync(join(project,'source.txt'),content)
  if(seed)store.change(source.id,'tool.executing','fixture',rt=>{
    (rt.toolOperations??=[]).push({id,task:source.id,agent:a.id,owner:a.id,actor:'main',goal:rt.goal,calls:[{window:source.childId}],
      name:'hippo_handoff',source:'hippo',capability:'memory.handoff',target:b.id,effect:'idempotent-write',inputDigest:'fixture',semantic:'fixture',
      phase:'EXECUTING',decision:'ALLOW',idempotencyKey:id,fileDigest:digest(content),created:new Date().toISOString()},
      {id:'unrelated',phase:'UNKNOWN',effect:'unknown',capability:'network.external',calls:[]})
    rt.jobs.push({id,actor:'main',window:source.childId,goal:rt.goal,name:'hippo_handoff',label:'Memory handoff',status:'running',start:new Date().toISOString()})
  })
  const owner={space,agent:a.id},recipient={space,agent:b.id},third={space,agent:c.id}
  const send=(handoff=msg)=>peers.sendMemoryHandoff(source.id,source.childId,{operation:id,to:b.id,path:'source.txt',handoff})
  return {source,target,owner,recipient,third,send,id}
}
function persisted(home){
  const db=new DatabaseSync(join(home,'memory-exchange','access.sqlite'),{readOnly:true})
  try{return {records:db.prepare('SELECT * FROM records').all(),grants:db.prepare('SELECT * FROM grants').all(),reads:db.prepare('SELECT * FROM reads').all()}}
  finally{db.close()}
}
function blobCount(home){
  const root=join(home,'memory-exchange','blobs')
  if(!existsSync(root))return 0
  return readdirSync(root,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()&&digest(readFileSync(join(e.parentPath,e.name)))===digest(content)).length
}
function subscription(env,stage,act){
  return env.store.subscribe(()=>{
    const event=env.store.snapshot().events.at(-1)
    if(event?.type===stage)act()
  })
}
const handoffArgs={to:'Reviewer',memory:'source.txt',handoff:msg}
async function registered({store,peers,home,project},source,observed){
  const {ProjectTools}=await import('./project-tools.ts')
  const toolOwner=new ProjectTools(store,{}, {},source.id,project,home,source.childId,'main',{current:()=>true},new AbortController().signal,16384,{},peers)
  let boundary
  const defs=new Map(),scope={on(){},get(){},tools:{
    get(key){return defs.get(key)},register(def){defs.set(def.name,def)},bindOperations(_agent,value){boundary=value}
  },workingDirectory:{ensure:()=>project},systemPrompt:{section(){},getSectionOrder(){return 0}},emit(event){if(event==='fs/observed')observed?.()},
    fs:{resolve:name=>({displayPath:join(project,name)}),stat:t=>({type:'file',size:readFileSync(t.displayPath).length}),readText:t=>readFileSync(t.displayPath,'utf8'),processPath:t=>t.displayPath}}
  const fsPlugin=await import('@deepseek-ai/dsh-tool-fs')
  fsPlugin.apply(scope,{read:true,readLimit:100,readMaxLineLength:200,readMaxBytes:8192,readStreamMinSize:8192})
  const agent={session:{id:source.childId,snapshotEvents:()=>[]}}
  toolOwner.install(scope,false);toolOwner.bind(scope,agent,1)
  function begin(name,args,callId=randomUUID()){
    const def=defs.get(name),exec={name,arguments:args,token:Symbol(),agent,callId,rootCallId:callId,signal:new AbortController().signal}
    const lease=boundary.prepare(exec,def,name==='read'?'@deepseek-ai/dsh-tool-fs':'hippo');lease.policy('allow')
    return {lease,exec,def}
  }
  const failure=e=>({isError:true,error:{message:e.message,info:{name:e.name,code:e.code}},content:[{type:'text',text:e.message}]})
  async function issue(name,args,callId){
    const {lease,exec,def}=begin(name,args,callId)
    try{
      const reused=lease.admit(def)
      if(reused)return reused.result
      lease.beforeBody(def)
    }catch(error){
      const denied=failure(error);lease.beforePost(denied);lease.finish(denied);throw error
    }
    let result
    try{
      const value=await def.execute(args,exec)
      result={isError:false,value,content:def.output.render(args,value)};lease.returned(result)
    }catch(error){
      lease.bodyFailed(error);result=failure(error)
    }
    lease.beforePost(result);lease.finish(result)
    return result
  }
  return {boundary,defs,begin,issue,send:callId=>issue('hippo_handoff',handoffArgs,callId)}
}
async function pauseAtGrant(env,run,send,onGrant){
  const off=subscription(env,'memory-handoff.grant',()=>{
    off()
    const op=env.store.task(run.source.id).runtime.toolOperations.at(-1)
    onGrant?.(op.memoryHandoff.grant)
    env.peers.setStatus(run.target.agentId,'paused')
  })
  const result=await send('original-call')
  assert.equal(result.isError,true)
  env.peers.setStatus(run.target.agentId,'enabled')
  const op=env.store.task(run.source.id).runtime.toolOperations.at(-1)
  assert.equal(op.phase,'FAILED');assert.equal(op.memoryHandoff.stage,'revoked')
  assert.equal((env.store.snapshot().mail??[]).length,0)
  return op
}
const stages=[
  ['memory-handoff.publishing',0,0,0,0],
  ['memory-handoff.content',1,0,0,0],
  ['memory-handoff.record',1,1,0,0],
  ['memory-handoff.grant',1,1,1,0],
  ['peer.mail',1,1,1,1]
]
if(process.argv[2]==='--crash'){
  const env=open(process.argv[4])
  if(process.argv[3]==='grant-committed'){
    const run=prepare(env,false),native=await registered(env,run.source)
    const grant=env.memory.grant.bind(env.memory)
    env.memory.grant=(...args)=>{grant(...args);process.exit(79)}
    await native.send('interrupted-call')
  }else{
    const run=prepare(env)
    subscription(env,process.argv[3],()=>process.exit(79))
    await run.send()
  }
  throw Error('Expected a process exit at '+process.argv[3])
}else{
  for(const [stage,blobs,records,grants,mail] of stages)test('process death at '+stage+' reconciles only original evidence',t=>{
    const root=directory(t)
    const child=spawnSync(process.execPath,['--experimental-transform-types','--disable-warning=ExperimentalWarning',fileURLToPath(import.meta.url),'--crash',stage,root],
      {encoding:'utf8',windowsHide:true,timeout:30000})
    assert.equal(child.status,79,child.error?.message??child.stderr)
    const env=open(root);t.after(()=>env.close())
    const {peers,store,home}=env
    const task=store.snapshot().tasks.find(t=>t.runtime.toolOperations?.length),id=task.runtime.toolOperations[0].id
    assert.equal(task.runtime.toolOperations[0].phase,'UNKNOWN')
    const before=persisted(home)
    assert.equal(blobCount(home),blobs);assert.equal(before.records.length,records);assert.equal(before.grants.length,grants)
    assert.equal((store.snapshot().mail??[]).length,mail)
    if(grants)assert.equal(before.grants[0].revoked,0)
    peers.reconcileMemoryHandoffs();peers.reconcileMemoryHandoffs(task.id,id)
    const after=persisted(home),rt=store.task(task.id).runtime,op=rt.toolOperations[0]
    assert.equal(op.phase,mail?'CONFIRMED':'FAILED');assert.equal(op.memoryHandoff.stage,mail?'sent':'revoked')
    assert.equal(op.memoryHandoff.closedGrant,mail?undefined:grants?'compensated':'unissued')
    assert.equal(rt.toolOperations[1].phase,'UNKNOWN')
    assert.equal(rt.jobs[0].status,mail?'succeeded':'failed')
    assert.equal(after.records.length,records);assert.equal(after.grants.length,grants);assert.equal(after.reads.length,0)
    assert.equal((store.snapshot().mail??[]).length,mail);assert.equal(rt.charges.length,0)
    if(grants)assert.equal(after.grants[0].revoked,mail?0:1)
    const receipt=readToolReceipt(home,op)
    assert.equal(receipt.isError,!mail)
    if(mail){const value=JSON.parse(receipt.value);assert.match(value.id,/^H\d+$/u);assert.match(value.ref,/^M\d+$/u);assert.match(value.grant,/^G\d+$/u)}
  })
  test('a committed SQLite grant survives process exit before the host stage and a new authorized call delivers once',async t=>{
    const root=directory(t)
    const child=spawnSync(process.execPath,['--import','tsx/esm',fileURLToPath(import.meta.url),'--crash','grant-committed',root],
      {encoding:'utf8',windowsHide:true,timeout:30000})
    assert.equal(child.status,79,child.error?.message??child.stderr)
    const env=open(root),{store,home,peers}=env
    const source=store.snapshot().tasks.find(task=>task.runtime.toolOperations?.length)
    const op=source.runtime.toolOperations[0],before=persisted(home)
    assert.equal(op.phase,'UNKNOWN');assert.equal(op.memoryHandoff.stage,'record')
    assert.equal(before.records.length,1);assert.equal(before.grants.length,1);assert.equal(before.grants[0].id,op.memoryHandoff.grant)
    assert.equal(before.grants[0].revoked,0);assert.equal((store.snapshot().mail??[]).length,0)
    store.update(source.id,{state:'working'},'fixture.resume','Resume the interrupted sender')
    const native=await registered(env,source)
    await assert.rejects(native.send('before-reconciliation'),e=>e.code==='TOOL_UNRECONCILED')
    peers.reconcileMemoryHandoffs();peers.reconcileMemoryHandoffs(source.id,op.id)
    const recovered=store.task(source.id).runtime.toolOperations[0],after=persisted(home)
    assert.equal(recovered.phase,'FAILED');assert.equal(recovered.memoryHandoff.stage,'revoked')
    assert.equal(recovered.memoryHandoff.closedGrant,'compensated');assert.equal(readToolReceipt(home,recovered).isError,true)
    assert.deepEqual(after.grants.map(g=>[g.id,g.revoked,g.revoked_by]),[[op.memoryHandoff.grant,1,'handoff']])
    assert.equal(after.reads.length,0);assert.equal((store.snapshot().mail??[]).length,0)
    await assert.rejects(native.send('interrupted-call'),e=>e.code==='MEMORY_DENIED')
    const sent=await native.send('after-reconciliation')
    assert.equal(sent.isError,false,JSON.stringify(sent));assert.deepEqual(await native.send('confirm-retry'),sent)
    assert.equal(store.snapshot().mail.length,1);assert.equal(persisted(home).grants.filter(g=>!g.revoked).length,1)
    assert.equal(store.task(source.id).runtime.charges.length,0)
  })
  test('a paused recipient can receive a fresh registered call after compensation and current authorization',async t=>{
    const env=open(directory(t)),run=prepare(env,false),{send}=await registered(env,run.source)
    const failed=await pauseAtGrant(env,run,send),{store,home}=env
    assert.equal(failed.memoryHandoff.closedGrant,'compensated')
    assert.equal(readToolReceipt(home,failed).isError,true);assert.equal(persisted(home).grants[0].revoked_by,'handoff')
    await assert.rejects(send('original-call'),e=>e.code==='MEMORY_DENIED')
    const denied=store.trust.save({category:'file',action:'read',risk:'read',path:'source.txt',allowed:false})
    await assert.rejects(send('without-trust'),e=>e.code==='TRUST_DENIED')
    assert.equal(persisted(home).grants.length,1);assert.equal((store.snapshot().mail??[]).length,0)
    store.trust.save({...denied,allowed:true})
    const fresh=send('fresh-call')
    await assert.rejects(send('concurrent-call'),e=>['TOOL_TARGET_CHANGED','TOOL_ALREADY_REGISTERED'].includes(e.code))
    const result=await fresh
    assert.equal(result.isError,false,JSON.stringify(result));assert.deepEqual(await send('receipt-retry'),result)
    await assert.rejects(send('original-call'),e=>e.code==='MEMORY_DENIED')
    const {records,grants}=persisted(home),mail=store.snapshot().mail,ops=store.task(run.source.id).runtime.toolOperations
    assert.equal(mail.length,1);assert.equal(records.length,2);assert.equal(blobCount(home),1)
    assert.deepEqual(grants.map(g=>[g.revoked,g.revoked_by]),[[1,'handoff'],[0,null]])
    assert.equal(JSON.parse(mail[0].text).grant,grants[1].id);assert.equal(ops.find(o=>o.id===mail[0].key).phase,'CONFIRMED')
    assert.equal(ops.find(o=>o.id===failed.id).phase,'FAILED')
  })
  test('retry before any grant was issued requires empty publication evidence or a checked unissued grant',async t=>{
    const env=open(directory(t)),run=prepare(env,false),{send}=await registered(env,run.source),{peers,store,home}=env
    peers.setStatus(run.target.agentId,'paused')
    assert.equal((await send('paused-before-plan')).isError,true)
    const first=store.task(run.source.id).runtime.toolOperations[0]
    assert.equal(first.phase,'REJECTED');assert.equal(first.memoryHandoff,undefined);assert.equal(persisted(home).records.length,0)
    peers.setStatus(run.target.agentId,'enabled')
    const off=subscription(env,'memory-handoff.record',()=>{off();peers.setStatus(run.target.agentId,'paused')})
    assert.equal((await send('paused-before-grant')).isError,true)
    const second=store.task(run.source.id).runtime.toolOperations.at(-1)
    assert.equal(second.phase,'FAILED');assert.equal(second.memoryHandoff.closedGrant,'unissued');assert.equal(persisted(home).grants.length,0)
    peers.setStatus(run.target.agentId,'enabled')
    assert.equal((await send('fresh')).isError,false)
    assert.equal(store.snapshot().mail.length,1);assert.equal(persisted(home).grants.length,1)
  })
  for(const evidence of ['owner-before-compensation','owner-after-compensation','legacy-ledger','legacy-receipt','missing-receipt','conflicting-mail'])
    test('a fresh registered call retains the original handoff with '+evidence,async t=>{
      const root=directory(t)
      let env=open(root),run=prepare(env,false),{send}=await registered(env,run.source)
      const failed=await pauseAtGrant(env,run,send,evidence==='owner-before-compensation'?id=>env.memory.revoke(run.owner,id):undefined)
      if(evidence==='owner-after-compensation')env.memory.revoke(run.owner,failed.memoryHandoff.grant)
      if(evidence==='legacy-receipt')env.store.change(run.source.id,'fixture.legacy','Old failed receipt',rt=>{delete rt.toolOperations[0].memoryHandoff.closedGrant})
      if(evidence==='missing-receipt')rmSync(join(env.home,failed.receiptPath))
      if(evidence==='conflicting-mail')env.store.commit('fixture.mail','Conflicting old operation key',s=>{
        const id=randomUUID(),time=new Date().toISOString(),{grant,ref,handoff}=failed.memoryHandoff
        ;(s.mail??=[]).push({id,key:failed.id,type:'request',text:JSON.stringify({ref,grant}),handoff,
          sender:run.source.agentId,senderTask:run.source.id,senderWindow:run.source.childId,goal:failed.goal,project:env.project,
          recipient:run.third.agent,task:run.target.id,conversation:'fixture',correlation:id,time,expires:time,seq:1,phase:'expired'})
      })
      env.close()
      if(evidence==='legacy-ledger'){
        const previous=new DatabaseSync(join(root,'home','memory-exchange','access.sqlite'))
        try{previous.exec('ALTER TABLE grants DROP COLUMN revoked_by')}finally{previous.close()}
      }
      env=open(root)
      env.store.update(run.source.id,{state:'working'},'fixture.resume','Resume sender')
      const resumed=await registered(env,run.source)
      await assert.rejects(resumed.send('another-physical-call'),e=>e.code==='MEMORY_DENIED')
      const {grants,records}=persisted(env.home)
      assert.equal(grants.length,1);assert.equal(grants[0].revoked,1);assert.equal(records.length,1)
      if(evidence.startsWith('owner'))assert.equal(grants[0].revoked_by,'owner')
      if(evidence==='legacy-ledger')assert.equal(grants[0].revoked_by,null)
      assert.equal((env.store.snapshot().mail??[]).length,evidence==='conflicting-mail'?1:0)
    })
  for(const transaction of ['grant','withGrant'])test('owner revocation immediately before the '+transaction+' transaction prevents retry delivery',async t=>{
    const env=open(directory(t)),run=prepare(env,false),{send}=await registered(env,run.source)
    const failed=await pauseAtGrant(env,run,send)
    const owner=new MemoryExchange(env.home,python,'D',wheel)
    const original=env.memory[transaction].bind(env.memory)
    env.memory[transaction]=(...args)=>{owner.revoke(run.owner,failed.memoryHandoff.grant);return original(...args)}
    let attempt
    try{attempt=await send('in-flight')}finally{env.memory[transaction]=original;owner.close()}
    assert.equal(attempt.isError,true);assert.equal(attempt.error.info.code,'MEMORY_DENIED')
    await assert.rejects(send('after-racing-revocation'),e=>e.code==='MEMORY_DENIED')
    const {grants}=persisted(env.home)
    assert.equal(grants.length,transaction==='grant'?1:2);assert.equal(grants[0].revoked_by,'owner')
    assert.equal(grants.filter(g=>!g.revoked).length,0);assert.equal((env.store.snapshot().mail??[]).length,0)
  })
  test('same operation reuses the published bytes, grant and mail; semantic ACK requires a real authorized pull',async t=>{
    const root=directory(t),env=open(root);t.after(()=>env.close())
    const {memory,peers,store}=env,run=prepare(env),out=await run.send()
    assert.deepEqual(await run.send(),out);assert.equal(blobCount(env.home),1)
    const {records,grants}=persisted(env.home)
    assert.equal(records.length,1);assert.equal(grants.length,1);assert.equal(store.snapshot().mail.length,1)
    assert.equal(records[0].sha,digest(content));assert.equal(grants[0].id,out.grant)
    assert.deepEqual(memory.inspectRef(run.owner,out.ref),out.ref)
    assert.throws(()=>memory.inspectRef(run.third,out.ref))
    const handles=projectSent(store,run.source,out)
    assert.equal(decodeMemory(store,run.source,{grant:handles.grant}).grant,out.grant)
    const row=store.inbox(run.target.id)[0];peers.bind(row,run.target.childId);peers.received(row,run.target.childId)
    const ack=(body)=>peers.acknowledge(run.target.id,run.target.childId,row.id,body)
    const claim={decision:'accept',next_action:'I will review both documents.',scope:['b.md','a.md'],verification:'Compare the two files and run the checks.'}
    assert.throws(()=>ack(claim),e=>e.code==='MEMORY_ACK')
    const pull=await memory.pull(run.recipient,out.grant,out.ref,[])
    assert.equal(pull.text,content)
    assert.equal(ack({...claim,scope:['outside.md']}).state,'CLARIFY')
    const accepted=ack(claim)
    assert.equal(accepted.state,'ACCEPTED');assert.equal(accepted.readReceipt,pull.receipt)
    assert.deepEqual(ack(claim),accepted)
    assert.ok(!store.snapshot().mail[0].acks.some(a=>a.state==='UNDERSTOOD'))
    memory.revoke(run.owner,out.grant)
    assert.throws(()=>ack(claim),e=>e.code==='MEMORY_DENIED')
    assert.throws(()=>decodeMemory(store,run.source,{grant:handles.grant}))
    assert.throws(()=>memory.inspectRef(run.recipient,out.ref))
  })
  for(const reason of ['ended','revoked','trust'])test('recipient or authorization changed during a pending send: '+reason,async t=>{
    const root=directory(t),env=open(root);t.after(()=>env.close())
    const {peers,store,memory,home}=env,run=prepare(env)
    const release=peers.beginWrite(run.target.id,run.target.agentId,new Set())
    let seen
    const off=subscription(env,'memory-handoff.grant',()=>{
      off()
      const grant=store.task(run.source.id).runtime.toolOperations[0].memoryHandoff.grant
      if(reason==='ended')peers.setStatus(run.target.agentId,'ended')
      if(reason==='revoked')memory.revoke(run.owner,grant)
      if(reason==='trust')store.trust.save({category:'file',action:'read',risk:'read',path:'source.txt',allowed:false})
      seen=grant;release()
    })
    await assert.rejects(run.send)
    assert.ok(seen);assert.equal((store.snapshot().mail??[]).length,0)
    assert.equal(persisted(home).grants[0].revoked,1);assert.equal(store.task(run.source.id).runtime.toolOperations[0].memoryHandoff.stage,'revoked')
  })
  test('invalid metadata is refused before publication or authorization',async t=>{
    const root=directory(t),env=open(root);t.after(()=>env.close())
    const run=prepare(env)
    await assert.rejects(()=>run.send({...msg,required_action:''}))
    assert.equal(blobCount(env.home),0);assert.equal(persisted(env.home).grants.length,0)
  })
  test('ambiguous persisted mailbox keeps the original UNKNOWN and grants intact',async t=>{
    const root=directory(t),env=open(root),run=prepare(env)
    await run.send()
    env.store.commit('fixture.ambiguous','Ambiguous local mailbox',s=>{
      s.mail.push({...s.mail[0],id:randomUUID()})
      s.tasks.find(t=>t.id===run.source.id).runtime.toolOperations[0].phase='UNKNOWN'
    })
    env.peers.reconcileMemoryHandoffs()
    assert.equal(env.store.task(run.source.id).runtime.toolOperations[0].phase,'UNKNOWN')
    assert.equal(persisted(env.home).grants[0].revoked,0)
    assert.equal(env.store.snapshot().mail.length,2)
  })
  test('a missing plan cannot turn a persisted mail or grant into a before-publication failure',async t=>{
    const env=open(directory(t)),run=prepare(env)
    await run.send()
    env.store.change(run.source.id,'fixture.missing-plan','Missing original publication plan',rt=>{
      rt.toolOperations[0].phase='UNKNOWN';delete rt.toolOperations[0].memoryHandoff
    })
    env.peers.reconcileMemoryHandoffs()
    assert.equal(env.store.task(run.source.id).runtime.toolOperations[0].phase,'UNKNOWN')
    env.store.commit('fixture.missing-mail','Missing old mail',s=>{s.mail=[]})
    env.peers.reconcileMemoryHandoffs()
    assert.equal(env.store.task(run.source.id).runtime.toolOperations[0].phase,'UNKNOWN')
    assert.equal(persisted(env.home).grants[0].revoked,0)
  })
  test('recipient must read every authorized fragment; separate, current pull receipts count',async t=>{
    const root=directory(t),env=open(root),run=prepare(env),{memory,peers,store}=env
    const ref=await memory.publish(run.owner,content,'source.txt',['source.txt'],{first:{start:0,end:3},second:{start:4,end:8}})
    const grant=memory.grant(run.owner,run.recipient,ref,'READ_SELECTED_FRAGMENTS',['first','second'],Date.now()+300000)
    await peers.send(run.source.id,run.source.childId,{to:run.target.agentId,key:'selected',text:JSON.stringify({ref,grant:grant.grant}),handoff:msg})
    const mail=store.inbox(run.target.id)[0];peers.bind(mail,run.target.childId);peers.received(mail,run.target.childId)
    const decide=()=>peers.acknowledge(run.target.id,run.target.childId,mail.id,{decision:'clarify',scope:'as-assigned',verification:'compare both excerpts',next_action:'ask for rubric',ambiguity:'No rubric supplied.'})
    const first=await memory.pull(run.recipient,grant.grant,ref,['first'])
    assert.throws(decide,e=>e.code==='MEMORY_ACK')
    const second=await memory.pull(run.recipient,grant.grant,ref,['second'])
    const ack=decide()
    assert.equal(ack.state,'CLARIFY');assert.deepEqual(ack.readReceipts,[second.receipt,first.receipt]);assert.equal(ack.commitment.review,'sender-review')
  })
  test('the registered ProjectTools definition and H3 admit one native call and recheck a retry against live Trust and grants',async t=>{
    const root=directory(t),env=open(root),run=prepare(env,false),{store,memory,project,home}=env
    let afterRead
    const {boundary,defs,begin,issue}=await registered(env,run.source,()=>afterRead?.()),args=handoffArgs
    const shadow={...defs.get('hippo_handoff')},callId=randomUUID()
    const lookalike=boundary.prepare({name:'hippo_handoff',arguments:args,token:Symbol(),callId,rootCallId:callId,signal:new AbortController().signal},shadow,'hippo')
    assert.throws(()=>lookalike.admit(shadow),e=>e.code==='TOOL_CHANGED')
    const reason={isError:true,error:{message:'retired fixture'},content:[{type:'text',text:'retired fixture'}]}
    lookalike.beforePost(reason);lookalike.finish(reason)
    const first=await issue('hippo_handoff',args)
    assert.equal(first.isError,false,JSON.stringify(first));assert.match(JSON.parse(first.value).grant,/^G\d+$/u)
    assert.deepEqual(await issue('hippo_handoff',args),first)
    const op=store.task(run.source.id).runtime.toolOperations.find(o=>o.phase==='CONFIRMED')
    assert.equal(op.phase,'CONFIRMED');assert.equal(op.target,run.target.agentId);assert.equal(op.calls.length,2)
    assert.deepEqual([persisted(home).records.length,persisted(home).grants.length,store.snapshot().mail.length],[1,1,1])
    memory.revoke(run.owner,op.memoryHandoff.grant)
    const retry=begin('hippo_handoff',args)
    assert.throws(()=>retry.lease.admit(retry.def),e=>e.code==='MEMORY_DENIED')
    assert.equal((await issue('read',{file_path:'source.txt'})).isError,false)
    assert.equal(store.task(run.source.id).runtime.toolOperations.at(-1).readRevisionVerified,true)
    afterRead=()=>writeFileSync(join(project,'source.txt'),'Changed outside this read.')
    assert.equal((await issue('read',{file_path:'source.txt'})).isError,false)
    assert.equal(store.task(run.source.id).runtime.toolOperations.at(-1).readRevisionVerified,undefined)
    afterRead=undefined;writeFileSync(join(project,'source.txt'),content)
    const inspected=await issue('hippo_stage_file',{path:'source.txt'})
    assert.equal(inspected.isError,false,JSON.stringify(inspected))
    assert.equal(store.task(run.source.id).runtime.toolOperations.at(-1).effect,'read-only')
    const bad=await issue('hippo_stage_file',{path:'source.txt',patch:{before:'missing words',after:'updated'}})
    assert.equal(bad.isError,true);assert.equal(store.task(run.source.id).runtime.toolOperations.at(-1).phase,'REJECTED')
    const draft=await issue('hippo_stage_file',{path:'new-draft.txt',base:'absent',content:'draft'})
    assert.equal(draft.isError,false,JSON.stringify(draft))
    const stage=store.task(run.source.id).runtime.toolOperations.at(-1)
    assert.equal(stage.phase,'CONFIRMED')
    assert.equal(stage.target,'new-draft.txt')
    store.trust.save({category:'file',action:'read',risk:'read',path:'source.txt',allowed:false})
    const denied=begin('hippo_stage_file',{path:'source.txt',base:digest(content),patch:{before:'Two',after:'Three'}})
    assert.throws(()=>denied.lease.admit(denied.def),e=>e.code==='TRUST_DENIED')
    const implicit=begin('hippo_stage_file',{path:'source.txt',content:'New text'})
    assert.throws(()=>implicit.lease.admit(implicit.def),e=>e.code==='TRUST_DENIED')
  })
}
