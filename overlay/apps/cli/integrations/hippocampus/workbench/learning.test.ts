import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import test, {type TestContext} from 'node:test'
import { currentVerification, digest, now, stamp, type Job, type Experience } from './continuity.ts'
import { ExperienceLibrary } from './experience.ts'
import { type NativeMethod } from './experience-state.ts'
import { preparePeerWorkspace, executionDirectory } from './peer-workspace.ts'
import { ParallelAgents } from './parallel.ts'
import { Store, composerAgentId, type Peer, type Task } from './state.ts'

const goal='Review project entry / 核对模块入口', shell=process.platform==='win32'?'pwsh':'bash', cmd='node --test check.test.cjs'
function environment(t:TestContext) {
  const base=realpathSync(mkdtempSync(join(tmpdir(),'hippo-learning-test-')))
  assert.equal(dirname(base),realpathSync(tmpdir()));assert.match(basename(base),/^hippo-learning-test-/u)
  const project=join(base,'project'),home=join(base,'home')
  mkdirSync(home);mkdirSync(project)
  writeFileSync(join(project,'package.json'),'{"main":"entry.cjs"}')
  writeFileSync(join(project,'entry.cjs'),'module.exports=1\n')
  writeFileSync(join(project,'check.test.cjs'),'require("node:assert").equal(require("./entry.cjs"),1)')
  const store=new Store(join(home,'state.sqlite'),70)
  const python=process.env.HIPPO_TEST_PYTHON??(process.platform==='win32'?resolve(import.meta.dirname,'../../../../../../codex-memory-runtime-alpha/.venv/Scripts/python.exe'):'python3')
  const library=new ExperienceLibrary(store,home,python)
  const peers=new ParallelAgents(store,home,30,()=>{})
  t.after(async()=>{await library.close();store.close();rmSync(base,{recursive:true,force:true})})
  function create(peer?:Peer) {
    return store.submit(peer?.id??composerAgentId,goal,[],randomUUID(),40,[{from:'user',text:goal,time:now()}],
      {native:true,prompt:goal,modelId:'local:fixture',modelLabel:'fixture',project,parentId:null,...(peer?{peerId:peer.id}:{})})
  }
  function select(row:Task,native:NativeMethod[]=[],tools=['read',shell]) {
    return library.select(store.task(row.id),executionDirectory(home,row),goal,{tools,native})
  }
  function job(row:Task,name:string,path?:string,status:Job['status']='succeeded',output='fixture read') {
    const cwd=executionDirectory(home,row),rt=store.task(row.id).runtime!,id='job-'+randomUUID()
    const snapshot=name===shell?stamp(cwd,rt.jobs.flatMap(j=>j.path?[j.path]:[])):undefined
    const j:Job={id,window:'fixture',actor:'main',name,label:name,goal:rt.goal,status,start:now(),end:now(),output,resultDigest:digest(output),
      ...(path?{path}:{}),...(snapshot?{command:cmd,before:snapshot,after:snapshot}:{})}
    const dir=join(home,'tasks',row.id,'evidence');mkdirSync(dir,{recursive:true});writeFileSync(join(dir,digest(id)+'.txt'),output)
    store.change(row.id,'fixture.job',name,r=>{r.jobs.push(j);if (snapshot && status==='succeeded') r.accepted={job:id,stamp:snapshot}})
    return j
  }
  async function finish(row:Task,state:Task['state']='completed') {
    const fresh=store.update(row.id,{state},'task.delivery','finished')
    library.enqueue(fresh,state);library.enqueue(fresh,state)
    await library.ready(project)
    const rt=store.task(row.id).runtime!,l=rt.learning.at(-1)!
    assert.equal(l.status,'complete',l.error);return l
  }
  return {store,library,home,project,peers,create,select,job,finish}
}
test('self-report, duplicate terminal event and interruption preserve references without manufacturing a skill',async t=>{
  const e=environment(t),r=e.create();e.select(r)
  e.store.recordProject(r.id,{from:'assistant',text:'All tests passed',time:now()})
  const l=await e.finish(r)
  assert.equal(l.assessment?.decision,'no-delta');assert.equal(l.skill,undefined)
  assert.ok(l.assessment?.evidence.some(x=>x.kind==='model-claim'));assert.equal(l.assessment?.verification,null)
  assert.equal(e.store.task(r.id).runtime?.learning.length,1)
  const canceled=e.create(),c=await e.finish(canceled,'canceled')
  assert.equal(c.capture?.state,'canceled');assert.equal(c.assessment?.decision,'failure-only');assert.equal(c.file,undefined)
})
test('native user method covers the original steps; a project-specific input is the only new capability',async t=>{
  const e=environment(t),path=join(e.home,'user-method.md')
  writeFileSync(path,'Run: node --test check.test.cjs\nRead: entry.cjs\n')
  const native=[{name:'entry-check',source:'user-dsh',path}]
  const r=e.create();e.select(r,native);e.job(r,'read','entry.cjs');e.job(r,shell,undefined,'succeeded','pass 1')
  const l=await e.finish(r);assert.equal(l.assessment?.decision,'no-delta');assert.deepEqual(l.assessment?.coveredBy,['user-dsh/entry-check']);assert.equal(l.file,undefined)
  const s=e.create();e.select(s,native);writeFileSync(join(e.project,'project.env.example'),'enabled\n')
  e.job(s,'read','project.env.example');e.job(s,shell,undefined,'succeeded','pass 1')
  const extra=await e.finish(s);assert.deepEqual(extra.assessment?.delta,['project.env.example']);assert.deepEqual(extra.skill?.meta?.derivedFrom,['user-dsh/entry-check'])
  writeFileSync(path,'The native verification method has changed.')
  assert.match(e.select(e.create(),native),/supporting native skill changed/u)
})
test('a skill added during work is assessed before export and an unavailable catalog falls back to ordinary execution',async t=>{
  const e=environment(t),r=e.create();e.select(r)
  const folder=join(e.project,'skills','entry-check');mkdirSync(folder,{recursive:true})
  writeFileSync(join(folder,'SKILL.md'),'---\nname: entry-check\ndescription: check entry\n---\nRead entry.cjs and run node --test check.test.cjs\n')
  e.job(r,'read','entry.cjs');e.job(r,'write','skills/entry-check/SKILL.md');e.job(r,shell,undefined,'succeeded','pass 1')
  e.library.refresh(e.store.task(r.id),e.project,{tools:['read',shell],native:[]})
  const l=await e.finish(r);assert.equal(l.skill,undefined);assert.deepEqual(l.assessment?.coveredBy,['project-legacy/entry-check'])
  const later=e.create();assert.equal(e.library.select(later,e.project,goal,{tools:[],native:[],unavailable:'fixture'}),'')
  e.job(later,'read','entry.cjs');e.job(later,shell,undefined,'succeeded','pass 1')
  assert.equal((await e.finish(later)).skill,undefined)
})
test('contradictory checks, user corrections, and withdrawal survive later attempted reuse',async t=>{
  const e=environment(t),r=e.create();e.select(r);e.job(r,'read','entry.cjs');e.job(r,shell,undefined,'succeeded','pass 1')
  const l=await e.finish(r), id=l.skill!.id
  const failed=e.create();e.select(failed);e.library.read(e.store.task(failed.id),id)
  e.job(failed,'read','entry.cjs');e.job(failed,shell,undefined,'failed','Error: missing environment variable ENTRY_MODE')
  const f=await e.finish(failed,'failed')
  assert.equal(f.assessment?.failures[0]?.missingVariable,'ENTRY_MODE');assert.equal(f.assessment?.failures[0]?.assumption,null)
  const review=e.store.task(r.id).runtime!.learning[0]!.reviews!
  assert.equal(review.at(-1)?.state,'needs-revalidation');assert.ok(f.assessment?.evidence.some(x=>x.ref===review.at(-1)?.ref))
  const next=e.create();assert.match(e.select(next),/Previously observed failures/u)
  assert.match(e.library.read(e.store.task(next.id),id),/仅供重新探测/u)
  e.library.correct(e.store.task(next.id),'纠正，entry.cjs 的旧假设有误',next.id+'/message:0')
  assert.match(e.library.read(e.store.task(next.id),id),/旧假设有误/u)
  e.library.manage(r,id,'deprecate','owner withdrew the method');assert.throws(()=>e.library.read(e.store.task(next.id),id))
  const retry=e.create();assert.ok(!e.select(retry).includes('skill:<id>'))
  e.job(retry,'read','entry.cjs');e.job(retry,shell,undefined,'succeeded','pass 1')
  const newer=await e.finish(retry);assert.equal(newer.skill,undefined);assert.ok(newer.assessment?.recheckedFailures?.includes(f.assessment!.failures[0]!.ref))
  assert.ok(existsSync(l.file!));assert.ok(existsSync(join(e.home,'tasks',failed.id,'evidence',digest(f.assessment!.failures[0]!.ref.split('/')[1]!)+'.txt')))
})
test('a missing environment prerequisite is recorded by name and probed locally without storing its value',async t=>{
  const e=environment(t),r=e.create(),key='HIPPO_LEARNING_FIXTURE_MODE',original=process.env[key]
  t.after(()=>{if(original===undefined)delete process.env[key];else process.env[key]=original})
  e.select(r);e.job(r,'read','entry.cjs');e.job(r,shell,undefined,'failed','Error: missing environment variable '+key)
  process.env[key]='fixture-value-only-in-the-test-process'
  e.job(r,shell,undefined,'succeeded','pass 1')
  const l=await e.finish(r)
  assert.deepEqual(l.skill?.meta?.preconditions.environmentNames,[key])
  assert.ok(l.assessment?.failures[0]?.repairRef);assert.ok(!JSON.stringify(l).includes(process.env[key]!))
  delete process.env[key]
  assert.match(e.select(e.create()),/environment prerequisite/u)
})
test('corrupt evidence, an empty suite, and a missing capability cannot establish or reuse trust',async t=>{
  const e=environment(t)
  for (const cause of ['modified receipt','empty suite']) {
    const r=e.create();e.select(r);e.job(r,'read','entry.cjs')
    const j=e.job(r,shell,undefined,'succeeded',cause==='empty suite'?'tests 0\npass 0':'pass 1')
    if(cause==='modified receipt') writeFileSync(join(e.home,'tasks',r.id,'evidence',digest(j.id)+'.txt'),'tampered')
    const l=await e.finish(r);assert.equal(l.assessment?.verification,null);assert.notEqual(l.skill?.meta?.state,'validated')
  }
  const valid=e.create();e.select(valid);e.job(valid,'read','entry.cjs');e.job(valid,shell,undefined,'succeeded','pass 1')
  const method=await e.finish(valid);assert.equal(method.skill?.meta?.state,'validated')
  const readOnly=e.create();assert.match(e.select(readOnly,[],['read']),/Required tools are unavailable/u)
  assert.match(e.library.read(e.store.task(readOnly.id),method.skill!.id),/仅供重新探测/u)
})
test('legacy exports remain intact and require a probe; editing a generated document withdraws implicit trust',async t=>{
  const e=environment(t),r=e.create(),file=join(e.home,'archived.md');writeFileSync(file,'legacy bytes')
  const legacy:Experience={id:'legacy-entry',version:1,purpose:goal,terms:['入口'],environment:'legacy',paths:['entry.cjs'],checks:[cmd],procedures:['read entry.cjs'],avoid:[],feedback:[],refs:[],outcome:'old',delta:'old'}
  e.store.change(r.id,'fixture.old','legacy',rt=>rt.learning.push({id:'old',revision:10,cursor:0,status:'complete',started:now(),outcome:'old',file,skill:legacy}))
  const next=e.create();assert.match(e.select(next),/Legacy experience/u)
  e.library.read(e.store.task(next.id),legacy.id);e.job(next,'read','entry.cjs');e.job(next,shell,undefined,'succeeded','pass 1')
  const revised=await e.finish(next);assert.equal(revised.skill!.id,legacy.id);assert.equal(revised.skill!.version,2);assert.equal(readFileSync(file,'utf8'),'legacy bytes')
  writeFileSync(revised.file!,'edited locally');const fresh=e.create();assert.match(e.select(fresh),/editable skill document changed/u)
  assert.match(e.library.read(e.store.task(fresh.id),legacy.id),/仅供重新探测/u)
})
test('reading a new file after a check preserves its original input stamp; changing it invalidates the check',async t=>{
  const e=environment(t),row=e.create()
  e.select(row);e.job(row,'read','package.json');const proof=e.job(row,shell,undefined,'succeeded','pass 1')
  e.job(row,'read','check.test.cjs')
  const current=e.store.task(row.id)
  assert.notEqual(stamp(e.project,['package.json','check.test.cjs']).digest,proof.after!.digest)
  assert.equal(currentVerification(current,e.project),true)
  const learned=await e.finish(row)
  assert.equal(learned.assessment?.verification,row.id+'/'+proof.id)
  writeFileSync(join(e.project,'check.test.cjs'),'throw Error("changed")')
  assert.equal(currentVerification(current,e.project),false)
})

test('two peer drafts propose against the same pinned revision; both proposals and proofs survive the conflict',async t=>{
  const e=environment(t)
  for (const name of ['alpha.txt','beta.txt']) writeFileSync(join(e.project,name),name)
  const root=e.create();e.select(root);e.job(root,'read','entry.cjs');e.job(root,shell,undefined,'succeeded','pass 1')
  const seed=await e.finish(root),skill=seed.skill!
  const tasks=await Promise.all(['alpha','beta'].map(async name=>{
    const peer=e.peers.create({name,modelId:'local:fixture',project:e.project,access:'draft',requestId:randomUUID()},'Fixture')
    const row=e.create(peer)
    await preparePeerWorkspace(e.home,row,new AbortController().signal)
    e.select(row);e.library.read(e.store.task(row.id),skill.id)
    e.job(row,'read','entry.cjs');e.job(row,'read',name+'.txt');e.job(row,shell,undefined,'succeeded','pass 1')
    return row
  }))
  await Promise.all(tasks.map(row=>e.finish(row)))
  const rows=tasks.map(row=>e.store.task(row.id).runtime!.learning[0]!)
  assert.equal(new Set(rows.map(l=>l.proposal?.agentId)).size,2)
  for (const [i,l] of rows.entries()) {
    const p=l.proposal!;assert.equal(l.skill,undefined);assert.equal(p.status,'conflict');assert.equal(p.base,1)
    assert.equal(p.baseRecord,root.id+'/'+seed.id);assert.equal(p.taskId,tasks[i]!.id);assert.equal(p.agentId,tasks[i]!.agentId)
    assert.equal(p.proof,l.assessment!.verification);assert.ok(p.proof.startsWith(p.taskId+'/job-'))
    assert.equal(p.candidate.meta?.state,'provisional');assert.ok(p.candidate.paths.includes(['alpha.txt','beta.txt'][i]!))
    const pin=e.store.task(tasks[i]!.id).runtime!.activations![0]!
    assert.equal(pin.taskId,p.taskId);assert.equal(pin.agentId,p.agentId);assert.equal(pin.learningId,seed.id);assert.equal(pin.evidenceRef,seed.assessment!.verification)
  }
  assert.equal(e.store.task(root.id).runtime!.learning[0]!.reviews?.length??0,0)
})

test('adoption checks writer, external intent, saved state, trust and exact base; no silent substitution',async t=>{
  const e=environment(t);writeFileSync(join(e.project,'added.txt'),'valid')
  const seed=e.create();e.select(seed);e.job(seed,'read','entry.cjs');e.job(seed,shell,undefined,'succeeded','pass 1')
  const v1=(await e.finish(seed)).skill!
  const reader=e.create();e.select(reader);e.library.read(e.store.task(reader.id),v1.id)
  const writer=e.create();e.select(writer);e.library.read(e.store.task(writer.id),v1.id)
  e.job(writer,'read','entry.cjs');e.job(writer,'read','added.txt');e.job(writer,shell,undefined,'succeeded','pass 1')
  const v2=(await e.finish(writer)).skill!;assert.equal(v2.version,2)
  e.store.change(reader.id,'fixture.legacy','Existing database with a versioned read receipt',r=>{delete r.activations})
  const recovered=e.library.restorePins(e.store.task(reader.id)).runtime!.activations![0]!
  assert.equal(recovered.version,1);assert.equal(recovered.evidenceRef,v1.meta!.verificationRef)
  assert.equal(recovered.eligibility,'unrecorded')
  e.select(reader);const held=e.library.read(e.store.task(reader.id),v1.id)
  assert.ok(held.includes('核对项目文件 entry.cjs'));assert.ok(!held.includes('added.txt'))
  const adopt=()=>e.library.adopt(reader,v1.id,1,2)
  assert.throws(adopt,/边界/u)
  e.store.change(reader.id,'window.saved','fixture',(r,t)=>{r.windows.push({id:'saved',start:now(),reason:'test',cursor:r.jobs.length});t.state='interrupted'})
  const job=e.job(reader,'write','entry.cjs','running')
  assert.throws(adopt,/边界/u)
  e.store.change(reader.id,'job.settled','fixture',r=>{r.jobs.find(j=>j.id===job.id)!.status='succeeded'
    r.operations.push({id:'o',key:'o',created:now(),hash:'o',origin:'local',status:'unknown'})})
  assert.throws(adopt,/边界/u)
  e.store.change(reader.id,'operation.observed','fixture',r=>{r.operations[0]!.status='confirmed'})
  writeFileSync(join(e.project,'added.txt'),'wrong');assert.throws(adopt,/前置条件/u)
  writeFileSync(join(e.project,'added.txt'),'valid')
  const pin=adopt();assert.equal(pin.version,2);assert.ok(pin.preconditions.files['added.txt'])
  assert.equal(pin.evidenceRef,v2.meta!.verificationRef);assert.throws(adopt,/基础版本/u)
  const final=e.store.task(reader.id);assert.deepEqual(final.runtime!.activations!.map(p=>p.version),[1,2])
  assert.equal(final.runtime!.priorUses![0]!.version,1);assert.equal(final.runtime!.selected[0]!.used,undefined)
  assert.match(e.library.read(final,v1.id),/added\.txt/u)
})

test('a stable skill identity follows its verified pin and successor only after current evidence and conditions match',async t=>{
  const e=environment(t);writeFileSync(join(e.project,'added.txt'),'valid')
  const source=e.create();e.select(source);e.job(source,'read','entry.cjs');e.job(source,shell,undefined,'succeeded','pass 1')
  const seed=(await e.finish(source)).skill!,reader=e.create()
  e.select(reader);e.library.read(e.store.task(reader.id),seed.id)
  const writer=e.create();e.select(writer);e.library.read(e.store.task(writer.id),seed.id)
  e.job(writer,'read','entry.cjs');e.job(writer,'read','added.txt');e.job(writer,shell,undefined,'succeeded','pass 1')
  const published=await e.finish(writer),meta=published.skill!.meta!
  e.store.change(reader.id,'window.saved','fixture',(r,t)=>{r.windows.push({id:'saved',start:now(),reason:'fixture',cursor:r.jobs.length});t.state='interrupted'})
  const choose=()=>e.library.adoptSelection(e.store.task(reader.id),seed.id)
  const original=e.store.task(reader.id).runtime!.activations![0]!
  assert.equal(original.eligibility,'matched')
  assert.throws(()=>e.library.adoptSelection(reader,seed.id,undefined,{from:2}),/基础版本/u)
  writeFileSync(join(e.project,'added.txt'),'changed');assert.throws(choose,/前置条件/u)
  writeFileSync(join(e.project,'added.txt'),'valid')
  e.store.change(writer.id,'fixture.lineage','different parent',r=>{r.learning[0]!.skill!.meta!.supersedes=7})
  assert.throws(choose,/后继版本/u)
  e.store.change(writer.id,'fixture.lineage','restore parent',r=>{r.learning[0]!.skill!.meta!.supersedes=seed.version})
  e.store.change(writer.id,'fixture.evidence','withhold proof',r=>{r.learning[0]!.skill!.meta!.verificationRef='missing'})
  assert.throws(choose,/执行证据/u)
  e.store.change(writer.id,'fixture.evidence','restore proof',r=>{r.learning[0]!.skill!.meta!.verificationRef=meta.verificationRef})
  const proofFile=join(e.home,'tasks',writer.id,'evidence',digest(meta.verificationRef!.split('/')[1]!)+'.txt'),proofBytes=readFileSync(proofFile)
  writeFileSync(proofFile,'altered check')
  assert.throws(choose,/执行证据/u)
  writeFileSync(proofFile,proofBytes)
  for(const eligibility of ['probe-required','unrecorded'] as const){
    e.store.change(reader.id,'fixture.eligibility','missing pinned proof',r=>{r.activations=[{...original,eligibility,evidenceRef:'no-proof'}]})
    assert.throws(choose,/执行证据/u);assert.equal(e.store.task(reader.id).runtime!.activations!.length,1)
  }
  e.store.change(reader.id,'fixture.eligibility','retain original proof',r=>{r.activations=[{...original,eligibility:'unrecorded'}]})
  assert.throws(choose,/当前任务复核/u)
  e.job(reader,'read','entry.cjs');e.job(reader,shell,undefined,'succeeded','pass 1')
  const pin=choose();assert.equal(pin.version,2);assert.equal(pin.eligibility,'matched');assert.equal(pin.evidenceRef,meta.verificationRef)
  assert.deepEqual(e.store.task(reader.id).runtime!.activations!.map(p=>p.version),[1,2])
  assert.throws(()=>e.library.adoptSelection(reader,seed.id,undefined,{from:1}),/基础版本/u)
})

test('adoption is bound to the persisted Agent, task, admitted job and current version grants',async t=>{
  const e=environment(t)
  writeFileSync(join(e.project,'added.txt'),'verified addition')
  const peer=(name:string)=>e.peers.create({name,modelId:'local:fixture',project:e.project,access:'draft',requestId:randomUUID()},'fixture')
  const publisher=peer('Publisher'), consumer=peer('Consumer')
  const open=async(p:Peer)=>{
    const task=e.create(p)
    await preparePeerWorkspace(e.home,task,new AbortController().signal)
    return task
  }
  const original=await open(publisher)
  e.select(original);e.job(original,'read','entry.cjs');e.job(original,shell,undefined,'succeeded','pass 1')
  const skill=(await e.finish(original)).skill!
  e.library.manage(original,skill.id,'share-project','share the verified base')
  const reader=await open(consumer),author=await open(publisher)
  e.select(reader);e.select(author);e.library.read(e.store.task(author.id),skill.id)
  const adopt=(task=reader,job?:string)=>e.library.adopt(task,skill.id,1,2,job)
  const state=()=>{const rt=e.store.task(reader.id).runtime!;return JSON.stringify([rt.activations,rt.selected,rt.priorUses])}
  const denies=(fn:()=>unknown,error:RegExp)=>{const before=state();assert.throws(fn,error);assert.equal(state(),before)}
  denies(()=>adopt(),/基础版本/u)
  e.library.read(e.store.task(reader.id),skill.id)
  e.job(author,'read','entry.cjs');e.job(author,'read','added.txt');e.job(author,shell,undefined,'succeeded','pass 1')
  assert.equal((await e.finish(author)).skill!.version,2)
  denies(()=>adopt(),/授权范围/u)
  e.library.manage(author,skill.id,'share-project','share reviewed successor')
  denies(()=>e.library.adopt(reader,skill.id,1,3),/授权范围/u)
  denies(()=>adopt({...reader,agentId:publisher.id}),/授权/u)
  e.store.change(reader.id,'test.saved','saved fixture',(r,row)=>{
    row.state='interrupted';row.childId='active';r.windows.push({id:'active',start:now(),reason:'saved',cursor:r.jobs.length})
  })
  const originalPin=structuredClone(e.store.task(reader.id).runtime!.activations![0]!)
  for(const patch of [{taskId:author.id},{agentId:publisher.id}]){
    e.store.change(reader.id,'test.pin','wrong owner',r=>{r.activations=[{...originalPin,...patch}]})
    denies(()=>adopt(),/授权/u)
  }
  e.store.change(reader.id,'test.restore','restore original pin',r=>{r.activations=[originalPin]})
  const otherJob=e.job(reader,'write','entry.cjs','running')
  denies(()=>adopt(reader,otherJob.id),/升级操作/u)
  e.store.change(reader.id,'test.job','settled',r=>{r.jobs.find(j=>j.id===otherJob.id)!.status='succeeded'})
  denies(()=>adopt(reader,'absent'),/升级操作/u)
  e.library.manage(author,skill.id,'deprecate','withdraw successor')
  denies(()=>adopt(),/授权范围/u)
})

test('an owner finishing a competing task cannot rebase or apply a correction to a newer publication',async t=>{
  const e=environment(t)
  for (const path of ['one.txt','two.txt']) writeFileSync(join(e.project,path),path)
  const source=e.create();e.select(source);e.job(source,'read','entry.cjs');e.job(source,shell,undefined,'succeeded','pass 1')
  const initial=(await e.finish(source)).skill!,one=e.create(),two=e.create()
  for (const [t,path] of [[one,'one.txt'],[two,'two.txt']] as const){
    e.select(t);e.library.read(e.store.task(t.id),initial.id)
    e.job(t,'read','entry.cjs');e.job(t,'read',path);e.job(t,shell,undefined,'succeeded','pass 1')
  }
  const winner=await e.finish(one);assert.equal(winner.skill!.version,2)
  e.library.correct(e.store.task(two.id),'纠正，旧方法有误',two.id+'/message:0')
  const blocked=await e.finish(two);assert.equal(blocked.skill,undefined);assert.equal(blocked.proposal?.status,'conflict')
  assert.equal(blocked.proposal.base,1);assert.equal(blocked.proposal.candidate.version,2);assert.equal(blocked.proposal.candidate.meta?.state,'provisional')
  assert.equal(e.store.task(one.id).runtime!.learning[0]!.reviews?.length??0,0)
  const old=e.library.manage(source,initial.id,'inspect','')
  assert.ok('proposals' in old && old.proposals[0]?.proof===blocked.proposal.proof)
  assert.equal(old.state,'superseded')
  assert.equal(e.library.manage(one,initial.id,'inspect','').state,'validated')
})

test('a verified project procedure covers a transferable hint only while its manifest and target still match',async t=>{
  const e=environment(t),source=e.create()
  e.select(source)
  e.job(source,'read','package.json')
  e.job(source,'read','entry.cjs')
  e.job(source,shell,undefined,'succeeded','pass 1')
  const {skill,portable}=await e.finish(source)
  assert.ok(skill && portable)
  const task=e.create(),menu=e.select(task)
  assert.ok(menu.includes(skill.id))
  assert.ok(!menu.includes(portable.id))
  assert.ok(e.store.task(task.id).runtime!.selected.some(s=>s.id===portable.id && !s.used))
  const explicit=e.library.select(e.store.task(task.id),e.project,goal+' '+portable.id,{tools:['read',shell],native:[]})
  assert.ok(explicit.includes(portable.id))
  e.library.read(e.store.task(task.id),portable.id)
  assert.ok(e.select(task).includes(portable.id))
  writeFileSync(join(e.project,'entry.cjs'),'module.exports=2\n')
  const drift=e.select(e.create())
  assert.ok(drift.includes(portable.id))
  assert.match(drift,/Referenced files or dependency manifests changed/u)
})

test('private Agent methods require a project grant; user-scoped transfer exposes only a sanitized manifest rule',async t=>{
  const e=environment(t)
  const peer=(name:string)=>e.peers.create({name,modelId:'local:fixture',project:e.project,access:'draft',requestId:randomUUID()},'Fixture')
  const a=e.create(peer('A')), b=e.create(peer('B'))
  for(const t of [a,b]) await preparePeerWorkspace(e.home,t,new AbortController().signal)
  e.select(a);e.job(a,'read','package.json');const secretRead=e.job(a,'read','entry.cjs', 'succeeded','private observation');e.job(a,shell,undefined,'succeeded','pass 1')
  const l=await e.finish(a)
  assert.equal(l.skill?.meta?.scope,'agent');assert.equal(l.portable?.meta?.scope,'agent');assert.equal(e.select(b),'')
  const method=l.skill!, portable=l.portable!,source=a.id+'/'+secretRead.id
  e.library.manage(a,method.id,'share-project','share matching procedure')
  assert.ok(e.select(b).includes(method.id));assert.ok(!e.library.read(e.store.task(b.id),method.id).includes(source))
  assert.throws(()=>e.library.source(e.store.task(b.id),source));assert.throws(()=>e.library.manage(a,method.id,'share-user','raw method'))
  e.library.manage(a,portable.id,'share-user','share public structure')
  const other=join(e.home,'another');mkdirSync(other);writeFileSync(join(other,'package.json'),'{"main":"other.cjs"}');writeFileSync(join(other,'other.cjs'),'2')
  const newTask=e.store.submit(composerAgentId,goal,[],randomUUID(),40,[],{native:true,project:other,prompt:goal,parentId:null,modelId:'local:fixture',modelLabel:'test'})
  const offered=e.select(newTask);assert.ok(offered.includes(portable.id));assert.ok(!offered.includes(method.id))
  const body=e.library.read(e.store.task(newTask.id),portable.id);assert.match(body,/other\.cjs/u);assert.doesNotMatch(body,/entry\.cjs|private observation|check\.test\.cjs/u)
  const inspected=e.library.manage(a,portable.id,'inspect','')
  assert.equal('skill' in inspected && inspected.skill.meta?.scope,'user')
})
