import { DatabaseSync } from 'node:sqlite'
import { strict as assert } from 'node:assert'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { composerAgentId, Store, type Peer, type TaskId } from './state.ts'
import { ParallelAgents } from './parallel.ts'
import { mergePeerWorkspace, preparePeerWorkspace } from './peer-workspace.ts'
import type { TestContext } from 'node:test'
import { rm, realpath } from 'node:fs/promises'
import { basename, dirname } from 'node:path'

async function setup(t: TestContext) {
  const root=await mkdtemp(join(tmpdir(),'hippo-peer-test-')), home=join(root,'home'), project=join(root,'project')
  const owned=await realpath(root),temporary=await realpath(tmpdir())
  assert.equal(dirname(owned),temporary);assert.match(basename(owned),/^hippo-peer-test-/u)
  await mkdir(home);await mkdir(project);await writeFile(join(project,'seed.txt'),'original\n')
  const db=join(home,'state.sqlite'), wakes:TaskId[]=[]
  let store=new Store(db,500), peers=new ParallelAgents(store,home,100,id=>wakes.push(id))
  const create=(name:string,path=project)=>peers.create({name,modelId:'loopback',project:path,access:'draft',requestId:randomUUID()},'Loopback')
  function task(p:Peer) {
    const t=store.submit(p.id,p.name,[],randomUUID(),100,[],{peerId:p.id,prompt:p.name,project:p.project,modelId:p.modelId,modelLabel:p.modelLabel,parentId:null,native:true})
    return store.update(t.id,{state:'working',childId:randomUUID()},'test.started','started')
  }
  t.after(async()=>{store.close();await rm(owned,{recursive:true,force:true})})
  return {home,project,wakes,create,task,get store(){return store},get peers(){return peers},
    reopen(){store.close();store=new Store(db,500);peers=new ParallelAgents(store,home,100,id=>wakes.push(id))}}
}

test('old conversations get a usable rollback copy and first-contact work inherits its owner budget',async t=>{
  const e=await setup(t)
  const old=e.store.submit(composerAgentId,'Original chat',[],randomUUID(),100,[],{prompt:'Original chat',modelId:'local',modelLabel:'local',project:e.project,parentId:null,native:true})
  e.store.update(old.id,{state:'completed'},'task.completed','done')
  const a=e.create('A')
  const path=join(e.home,'state.sqlite.before-peers'), legacy=new DatabaseSync(path,{readOnly:true})
  try {
    const snapshot=JSON.parse(String(legacy.prepare('SELECT body FROM state').get()!.body))
    assert.equal(snapshot.tasks[0].id,old.id);assert.equal(snapshot.peers,undefined)
    assert.equal(legacy.prepare('SELECT COUNT(*) AS n FROM ownership').get()!.n,0)
  }finally{legacy.close()}
  const b=e.peers.create({name:'B',project:e.project,modelId:'local',access:'read',requestLimit:3,usdLimit:0,requestId:randomUUID()},'local'), sender=e.task(a)
  await e.peers.send(sender.id,sender.childId!,{to:b.id,text:'Review',key:'new'})
  const owner=e.store.peer(b.id), target=e.store.task(owner.taskId!)
  assert.deepEqual(target.runtime?.limits,{requests:3,usd:0});assert.equal(owner.access,'read')
  e.reopen();assert.equal(e.store.task(old.id).state,'completed')
})

test('peer mailbox is durable, authenticated, scoped, idempotent and independent of its sender',async t=>{
  const e=await setup(t),a=e.create('Atlas'),b=e.create('Birch'),other=join(e.home,'..','another')
  await mkdir(other);const c=e.create('C',other), d=e.create('D')
  const ta=e.task(a),tb=e.task(b),window=ta.childId!
  const send=async(to:string,key:string,text='hello')=>e.peers.send(ta.id,window,{to,key,text})
  await assert.rejects(()=>send(c.id,'foreign'),/本项目/);await assert.rejects(()=>send(a.id,'self'),/同伴/)
  e.peers.setStatus(b.id,'paused')
  const first=await send(b.id,'same');assert.equal((await send(b.id,'same')).id,first.id)
  await assert.rejects(()=>send(b.id,'same','different'),/消息键/);assert.equal(e.wakes.length,0)
  const m=e.store.inbox(tb.id)[0]!;assert.equal(e.peers.bind(m,tb.childId!),false)
  e.peers.resume(e.peers.setStatus(b.id,'enabled'));assert.deepEqual(e.wakes,[tb.id])
  assert.equal(e.peers.bind(m,tb.childId!),true);e.peers.received(m,tb.childId!)
  const reply=await e.peers.send(tb.id,tb.childId!,{to:a.id,text:'done',key:'reply',reply_to:first.id,kind:'result'})
  assert.equal(first.correlation,reply.correlation);assert.equal(e.store.task(tb.id).runtime!.goal,1)
  const artifact=await e.peers.artifact(ta,e.project,'seed.txt')
  const file=await e.peers.send(ta.id,window,{to:b.id,key:'file',text:'shared',artifact})
  await writeFile(join(e.project,'seed.txt'),'edited\n')
  assert.equal(JSON.parse(await e.peers.readArtifact(b.id,file.id,0)).text,'original\n')
  await assert.rejects(e.peers.readArtifact(d.id,file.id,0),/没有授权/)
  e.peers.setStatus(a.id,'ended')
  await assert.rejects(()=>send(b.id,'late'),/已停止/);assert.equal(e.store.peer(b.id).status,'enabled')
  e.reopen()
  assert.equal(e.store.peer(a.id).status,'ended');assert.equal(e.store.peer(b.id).taskId,tb.id)
  assert.equal(e.store.snapshot().mail!.find(m=>m.id===first.id)?.phase,'received')
  assert.equal(e.store.inbox(tb.id)[0]?.id,file.id);assert.equal(e.store.task(tb.id).runtime!.goal,1)
})

test('idle recipients own a new root task, old generations cannot send, loops and stale commands terminate',async t=>{
  const e=await setup(t),a=e.create('A'),b=e.create('B'),ta=e.task(a)
  const request=await e.peers.send(ta.id,ta.childId!,{to:b.id,text:'review',kind:'delegate',key:'seed'})
  const tb=e.store.task(e.store.peer(b.id).taskId!)
  assert.equal(tb.agentId,b.id);assert.equal(tb.compose?.parentId,null);assert.deepEqual(tb.dependsOn,[])
  const m=e.store.inbox(tb.id)[0]!
  e.store.change(tb.id,'test','goal',r=>r.goal++)
  assert.equal(e.peers.bind(m,randomUUID()),false);assert.equal(e.store.inbox(tb.id).length,0)
  assert.equal(e.store.snapshot().mail?.find(m=>m.id===request.id)?.phase,'expired')
  e.store.update(tb.id,{state:'working',childId:randomUUID()},'test','B')
  let sender=e.store.task(ta.id),recipient=e.store.task(tb.id),parent:string|undefined
  for(let i=0;i<12;i++){
    const sent=await e.peers.send(sender.id,sender.childId!,{to:recipient.agentId,text:'ping',key:'ping-'+i,...(parent?{reply_to:parent}:{})})
    const mail=e.store.inbox(recipient.id).find(m=>m.id===sent.id)!
    e.peers.bind(mail,recipient.childId!);e.peers.received(mail,recipient.childId!)
    parent=sent.id;[sender,recipient]=[recipient,sender]
  }
  await assert.rejects(async()=>e.peers.send(sender.id,sender.childId!,{to:recipient.agentId,key:'excess',text:'ping',reply_to:parent!}),/自动通信上限/)
  const old=ta.childId!;e.store.update(ta.id,{childId:randomUUID()},'window.open','rotate')
  await assert.rejects(async()=>e.peers.send(ta.id,old,{to:b.id,key:'stale',text:'late'}),/窗口已停止/)
})

test('two writable project drafts preserve external edits and support idempotent publication across revisions',async t=>{
  const e=await setup(t),a=e.task(e.create('A')),b=e.task(e.create('B')),signal=new AbortController().signal
  const [wa,wb]=await Promise.all([preparePeerWorkspace(e.home,a,signal),preparePeerWorkspace(e.home,b,signal)])
  assert.notEqual(wa,wb);assert.equal(await readFile(join(wb,'seed.txt'),'utf8'),'original\n')
  await writeFile(join(wa,'seed.txt'),'A\n');await writeFile(join(wb,'seed.txt'),'B\n')
  await writeFile(join(wb,'b.txt'),'new\n');assert.deepEqual(await mergePeerWorkspace(e.home,a,()=>true),['seed.txt'])
  await assert.rejects(mergePeerWorkspace(e.home,b,()=>true),/合入冲突/)
  assert.equal(await readFile(join(e.project,'seed.txt'),'utf8'),'A\n');await assert.rejects(readFile(join(e.project,'b.txt')),/ENOENT/)
  assert.equal(await readFile(join(wb,'seed.txt'),'utf8'),'B\n')
  assert.deepEqual(await mergePeerWorkspace(e.home,a,()=>true),[])
  await writeFile(join(wa,'seed.txt'),'A2\n')
  assert.deepEqual(await mergePeerWorkspace(e.home,a,()=>true),['seed.txt'])
  assert.equal(await readFile(join(e.project,'seed.txt'),'utf8'),'A2\n')
})
