import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {spawn} from 'node:child_process'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {CognitiveHandles} from './cognitive-handles.ts'
import {Store} from './state.ts'
import {runtime,digest} from './continuity.ts'
import {MemoryExchange} from './memory-exchange.ts'
import {decodeMemory,projectRef,resolveProjection,memoryIdentity} from './cognitive-projection.ts'

function temporary(t,close=()=>{}){const root=mkdtempSync(join(tmpdir(),'hippo-handle-fixture-'));t.after(()=>{close();rmSync(root,{recursive:true,force:true,maxRetries:3})});return root}
test('scoped handles persist across host reopen and window/model changes, and enforce live memory grants',async t=>{
  const root=temporary(t,()=>{memory.close();store.close()}),file=join(root,'workbench.sqlite'),policy={id:'handles',permission:'project',project:root,strategy:'shared',members:5,requests:0,nano:0}
  const open=()=>new Store(file,50,'h1','h2','h3',policy)
  let store=open()
  const memory=new MemoryExchange(root,process.env.HIPPO_PYTHON??'python',undefined,process.env.HIPPO_COGNITIVE_WHEEL)
  store.memory=memory
  const users=['owner','reader','stranger'].map(name=>store.addAgent({name,controlPath:'fixture',controlHash:digest(name),project:root,model:'offline',taskCount:0,offline:true}))
  const [a,b,c]=users.map(u=>{const task=store.submit(u.id,'fixture',[],u.id,15);store.change(task.id,'fixture','local',(rt,row)=>{row.runtime??=runtime()});return store.task(task.id)})
  const address=t=>({space:policy.id,agent:t.agentId})
  for(const task of [a,b,c])memory.actor(address(task))
  const ref=await memory.publish(address(a),'v1','a.txt',['source'],{}),owner=projectRef(store,a,a.agentId,memoryIdentity(ref))
  assert.equal(owner,'M1');assert.equal(projectRef(store,b,b.agentId,memoryIdentity(ref)),undefined)
  const grant=memory.grant(address(a),address(b),ref,'READ',[],Date.now()+60000)
  const recipient=projectRef(store,b,b.agentId,memoryIdentity(ref)),g=projectRef(store,b,b.agentId,{kind:'G',id:grant.grant})
  assert.equal(recipient,'M1');assert.equal(g,'G1')
  assert.deepEqual(decodeMemory(store,b,{action:'pull',ref:recipient,grant:g}).ref,{id:ref.id,revision:1,sha:ref.sha})
  assert.throws(()=>resolveProjection(store,c,c.agentId,recipient))
  const corrupt=store.handles.issue(a.id,a.agentId,{...memoryIdentity(ref),digest:digest('wrong')})
  assert.throws(()=>resolveProjection(store,a,a.agentId,corrupt))
  const next=await memory.publish(address(a),'v2','a.txt',['source repair'],{},ref)
  const newer=projectRef(store,a,a.agentId,memoryIdentity(next));assert.notEqual(newer,owner)
  store.change(a.id,'fixture.window','rotate',rt=>{rt.windows.push({id:'window-2',start:new Date().toISOString(),reason:'model switch',cursor:0})})
  store.close();store=open();store.memory=memory
  assert.equal(projectRef(store,store.task(a.id),a.agentId,memoryIdentity(ref)),owner)
  assert.equal(resolveProjection(store,a,a.agentId,owner).digest,ref.sha)
  memory.revoke(address(a),grant.grant)
  for(const alias of [recipient,g])assert.throws(()=>resolveProjection(store,b,b.agentId,alias))
  const expires=memory.grant(address(a),address(b),ref,'READ',[],Date.now()+80)
  const exp=projectRef(store,b,b.agentId,{kind:'G',id:expires.grant})
  await new Promise(r=>setTimeout(r,100))
  assert.throws(()=>resolveProjection(store,b,b.agentId,exp))
  assert.deepEqual(store.handles.suggestions(b.id,b.agentId,()=>false,'G'),[])
  for(let i=0;i<8;i++)store.handles.issue(a.id,a.agentId,{kind:'W',id:'w'+i})
  assert.equal(store.handles.suggestions(a.id,a.agentId,r=>r.id!=='w7','W').length,5)
  store.update(a.id,{state:'interrupted'},'test.pause','pause')
  assert.equal(store.handles.issue(a.id,a.agentId,memoryIdentity(ref)),owner)
  store.commit('fixture.retention','purge designated dummy task',s=>{s.tasks=s.tasks.filter(t=>t.id!==c.id)})
  assert.throws(()=>store.handles.issue(c.id,c.agentId,memoryIdentity(ref)))
})
test('independent processes allocating the same typed namespace return immutable unique sequences',async t=>{
  const file=join(temporary(t),'handles.sqlite'),db=new DatabaseSync(file)
  new CognitiveHandles(db,()=>true);db.close()
  const worker=`import {DatabaseSync} from 'node:sqlite';import {CognitiveHandles} from './cognitive-handles.ts';const db=new DatabaseSync(process.argv[1]);db.exec('PRAGMA busy_timeout=10000');const h=new CognitiveHandles(db,()=>true);const aliases=['same',process.argv[2]].map(id=>h.issue('t','a',{kind:'J',id}));console.log(JSON.stringify(aliases));db.close();`
  function alloc(label){return new Promise((resolve,reject)=>{const child=spawn(process.execPath,['--import','tsx/esm','--input-type=module','-e',worker,file,label],{cwd:import.meta.dirname,windowsHide:true});let s='',e='';child.stdout.on('data',x=>s+=x);child.stderr.on('data',x=>e+=x);child.on('error',reject);child.on('exit',code=>code?reject(Error(e)):resolve(JSON.parse(s)))})}
  const a=await Promise.all(['one','two','three'].map(alloc))
  assert.equal(new Set(a.map(x=>x[0])).size,1)
  assert.deepEqual([...new Set(a.flat())].sort(),['J1','J2','J3','J4'])
})
