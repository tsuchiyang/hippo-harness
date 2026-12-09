import test from 'node:test'
import {spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {handoff, currentHandoffProof} from './handoff.ts'
import {digest,stamp} from './continuity.ts'
import {verifyDelivery} from './task-verification.ts'

test('Host verifies only named claims, keeps historical outcomes and rechecks exact inputs', t => {
  const cwd=mkdtempSync(join(tmpdir(),'hippo-claims-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  for(const p of ['ui.js','backend.js']) writeFileSync(join(cwd,p),p)
  const artifacts=['ui.js','backend.js'].map(path=>({path,sha256:digest(path)}))
  const contract={goal:1,objective:'deliver the package',test:'node --test ui.js',artifacts,preserved:{},editPaths:[],exact:false,review:false}
  const task={id:'T',agentId:'A',runtime:{goal:1,loop:{contract},jobs:[],workers:[],operations:[]}}
  function job(id,command,status,paths) {
    const at=stamp(cwd,paths)
    const j={id,actor:'main',name:'bash',window:'w',goal:1,command,status,before:at,after:at,start:'2026-11-27T10:00:00Z',end:'2026-11-27T10:01:00Z',resultDigest:digest(id)}
    task.runtime.jobs.push(j); if(status==='succeeded')task.runtime.accepted={job:id,stamp:at}
    return j
  }
  job('j0','node --test ui.js','failed',['ui.js'])
  job('j1','node --test ui.js','succeeded',['ui.js'])
  const fields={intent:'report',target:'whole package works',base_revision:'local',status:'verified',changed_files:['ui.js','backend.js'],constraints:[],evidence_refs:['j0','j1'],unresolved:[],required_action:'review'}
  const make=(changes={})=>handoff('ws',task,'B','k',{...fields,...changes},cwd)
  const one=make({evidence_refs:['j1']})
  assert.equal(one.status,'claimed')
  assert.equal(one.verification.claims.find(c=>c.key==='artifact:backend.js').state,'not_run')
  job('j2','node --test backend.js','succeeded',['backend.js'])
  const supported=make({target:'acceptance',evidence_refs:['j0','j1','j2']})
  assert.equal(supported.status,'verified')
  assert.equal(supported.verification.checks.find(c=>c.evidence==='j0').state,'failed')
  assert.equal(supported.verification.claims.find(c=>c.key==='artifact:ui.js').state,'passed')
  assert.equal(supported.verification.claims.find(c=>c.key==='artifact:backend.js').state,'passed')
  assert.equal(make({target:'acceptance',evidence_refs:['j1','missing']}).status,'claimed')
  writeFileSync(join(cwd,'ui.js'),'revision two')
  const after=currentHandoffProof(supported,task,cwd)
  assert.equal(after.claims.find(c=>c.key==='artifact:ui.js').state,'stale')
  assert.equal(after.claims.find(c=>c.key==='artifact:backend.js').state,'passed')
  assert.equal(supported.verification.claims.find(c=>c.key==='artifact:ui.js').state,'passed')
  assert.equal(currentHandoffProof({...supported,verification:undefined},task,cwd).complete,false)
})

test('physical checker and captured output bind the exact executable claim to that run',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'hippo-real-check-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const file='receipt.test.mjs',source="import assert from 'node:assert/strict'; assert.equal(1+1,2)\n"
  writeFileSync(join(cwd,file),source)
  const before=stamp(cwd,[file]),start=new Date().toISOString()
  const run=spawnSync(process.execPath,['--test',file],{cwd,encoding:'utf8',windowsHide:true})
  assert.equal(run.status,0)
  const command='node --test '+file,id='real-check'
  const job={id,actor:'main',window:'w',name:'bash',goal:3,command,start,end:new Date().toISOString(),processExitCode:run.status,status:'succeeded',before,after:stamp(cwd,[file]),resultDigest:digest(run.stdout+run.stderr)}
  const task={id:'t',agentId:'a',runtime:{goal:3,loop:{contract:{goal:3,test:command,artifacts:[{path:file,sha256:digest(source)}],preserved:{},review:false,exact:false}},jobs:[job],operations:[]}}
  const fields={intent:'checks',status:'verified',target:'acceptance',changed_files:[file],evidence_refs:[id],constraints:[],unresolved:[],required_action:'review'}
  const original=handoff('lab',task,'b','op',fields,cwd)
  assert.equal(original.status,'verified')
  assert.equal(original.verification.checks[0].processExitCode,0)
  assert.equal(original.verification.checks[0].resultDigest,digest(run.stdout+run.stderr))
  writeFileSync(join(cwd,file),source.replace('1+1,2','1+1,3'))
  assert.equal(currentHandoffProof(original,task,cwd).complete,false)
  assert.equal(original.verification.complete,true)
})

function acceptanceFixture(t,testCommand) {
  const cwd=mkdtempSync(join(tmpdir(),'hippo-handoff-scope-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  writeFileSync(join(cwd,'backend.ts'),'edited bytes')
  const contract={goal:1,test:testCommand,artifacts:[],preserved:{}}
  const runtime={goal:1,loop:{contract},jobs:[],toolOperations:[],operations:[]}
  const task={id:'task',agentId:'sender',messages:[],runtime}
  function check(id,command,exit=0,goal=1) {
    const revision=stamp(cwd,['backend.ts'])
    runtime.jobs.push({id,goal,actor:'main',name:'bash',command,status:exit?'failed':'succeeded',processExitCode:exit,
      start:'2026-11-28T00:00:00Z',end:'2026-11-28T00:00:01Z',before:revision,after:revision,resultDigest:digest(id)})
    if(!exit&&goal===runtime.goal)runtime.accepted={job:id,stamp:revision}
  }
  function send(evidence,changed=[]) {
    return handoff('space',task,'reviewer','send',{intent:'deliver',target:'acceptance',status:'verified',changed_files:changed,
      evidence_refs:evidence,constraints:[],unresolved:[],required_action:'review'},cwd)
  }
  return {cwd,task,runtime,contract,check,send}
}

test('omitted Host file writes invalidate even a previously verified handoff',t=>{
  const command='node --test ui.test.mjs',f=acceptanceFixture(t,command)
  f.check('ui',command)
  const prior=f.send(['ui'])
  assert.equal(prior.status,'verified')
  f.runtime.jobs.push({id:'edit',goal:1,actor:'worker',name:'edit',path:'backend.ts',status:'succeeded'},
    {goal:1,name:'write',path:'canceled.ts',status:'canceled'},{goal:0,name:'edit',path:'old.ts',status:'succeeded'})
  assert.equal(f.send(['ui']).status,'claimed')
  const operation=(id,capability,target,phase='CONFIRMED',effect='non-idempotent-write')=>({id,goal:1,capability,target,phase,effect})
  f.runtime.toolOperations.push(operation('edit','file.edit','backend.ts'),operation('new','file.write','new.ts'),
    operation('patch','file.patch',JSON.stringify(['before.ts','after.ts'])),operation('stage','hippo_stage_file','draft.ts'),
    operation('inspect','hippo_stage_file','inspected.ts','CONFIRMED','read-only'),operation('message','hippo_message','recipient'),
    operation('deny','file.write','denied.ts','REJECTED'))
  const handover=f.send(['ui'],['new.ts'])
  assert.equal(handover.status,'claimed')
  const unbound=handover.verification.claims.filter(c=>c.key.startsWith('file:'))
  assert.deepEqual(unbound.map(c=>c.key).sort(),['file:after.ts','file:backend.ts','file:before.ts','file:draft.ts','file:new.ts'])
  assert.ok(unbound.every(c=>c.state==='not_run'))
  assert.equal(currentHandoffProof(prior,f.task,f.cwd).complete,false)
  assert.equal(prior.verification.complete,true)

  f.runtime.toolOperations=[]
  f.contract.artifacts=[{path:'backend.ts',sha256:digest('edited bytes')}]
  assert.equal(f.send(['ui']).status,'verified')
})

test('historical stage receipts recover the written path or explicitly leave its scope unresolved',t=>{
  const f=acceptanceFixture(t,'npm test')
  const output=JSON.stringify({path:'older-draft.ts',state:'awaiting-validation',proposed:digest('draft')})
  const stage={id:'old-stage',goal:1,name:'hippo_stage_file',output,resultDigest:digest(output),status:'succeeded'}
  f.runtime.jobs.push(stage)
  f.runtime.toolOperations.push({id:stage.id,goal:1,capability:stage.name,target:stage.name,phase:'CONFIRMED',effect:'non-idempotent-write'})
  f.check('pass','npm test')
  assert.equal(f.send(['pass']).verification.claims.find(c=>c.key==='file:older-draft.ts').state,'not_run')
  stage.output=output.slice(0,20)
  const legacy=f.send(['pass'])
  assert.equal(legacy.status,'claimed')
  assert.equal(legacy.verification.claims.find(c=>c.key==='file-scope:old-stage').state,'inconclusive')
})

test('a trusted terminal refusal before spawn is reported as not run without automatic repair',t=>{
  const command='npm test', f=acceptanceFixture(t,command)
  f.check('refused',command,1)
  const job=f.runtime.jobs[0]
  delete job.processExitCode
  job.output='SANDBOX_REFUSED_BEFORE_PROCESS'
  const delivery=()=>verifyDelivery(f.task,f.cwd,f.cwd,'checked').conditions.find(c=>c.key==='tests')
  assert.equal(delivery().status,'FAIL')
  assert.ok(delivery().repair)
  f.runtime.toolOperations.push({id:job.id,task:f.task.id,owner:f.task.agentId,actor:'main',goal:job.goal,capability:'shell',
    phase:'REJECTED',decision:'DENY',reason:'SANDBOX_REFUSED_BEFORE_PROCESS',ended:job.end,receiptDigest:digest('native receipt')})
  for(const scope of [command,'*']){
    f.contract.test=scope
    const condition=delivery()
    assert.equal(condition.status,'UNKNOWN')
    assert.match(condition.reason,/Windows.*目录.*测试未运行/)
    assert.equal(condition.repair,undefined)
    assert.equal(f.send([job.id]).verification.claims.find(c=>c.key==='tests').state,'not_run')
  }
  f.check('retried',command)
  assert.equal(delivery().status,'PASS')
  assert.equal(f.send(['retried']).verification.claims.find(c=>c.key==='tests').state,'passed')
})

test('a wildcard test handoff requires the latest result of each distinct command in this goal',t=>{
  const f=acceptanceFixture(t,'*'),backend='node --test backend.test.mjs',ui='node --test ui.test.mjs'
  f.check('previous-goal','npm test',1,0)
  f.check('backend-failed',backend,1)
  f.check('ui-passed',ui)
  const delivery=()=>verifyDelivery(f.task,f.cwd,f.cwd,'done')
  assert.equal(delivery().status,'FAIL')
  const failed=f.send(['ui-passed'])
  assert.equal(failed.status,'claimed')
  const tests=failed.verification.claims.find(c=>c.key==='tests')
  assert.equal(tests.state,'failed')
  assert.ok(tests.evidence.includes('backend-failed'))
  assert.equal(failed.verification.checks.find(c=>c.evidence==='backend-failed').state,'failed')
  f.check('backend-fixed','node  --test backend.test.mjs')
  assert.equal(delivery().status,'PASS')
  const fixed=f.send(['backend-fixed','ui-passed','backend-failed'])
  assert.equal(fixed.status,'verified')
  assert.deepEqual(fixed.verification.claims.find(c=>c.key==='tests').evidence.sort(),['backend-fixed','ui-passed'])
  assert.equal(fixed.verification.checks.find(c=>c.evidence==='backend-failed').state,'failed')
  assert.equal(f.send([]).status,'claimed')
  assert.equal(f.send(['missing','ui-passed']).status,'claimed')
  writeFileSync(join(f.cwd,'backend.ts'),'new revision')
  f.check('ui-again',ui)
  assert.equal(delivery().status,'UNKNOWN')
  const stale=f.send(['ui-again'])
  assert.equal(stale.status,'claimed')
  assert.equal(stale.verification.claims.find(c=>c.key==='tests').state,'stale')
  assert.equal(currentHandoffProof(fixed,f.task,f.cwd).complete,false)
})

test('only registered private worker drafts are excluded; a confirmed merge binds its actual change set',t=>{
  const f=acceptanceFixture(t,'npm test')
  f.runtime.workers=[{id:'worker-isolated',window:'private-1',goal:1,files:['used.ts','unused.ts']},
    {id:'worker-shared',window:'main-worker-dir',goal:1,files:[]}]
  const op=(id,actor,capability,target,phase='CONFIRMED')=>({id,goal:1,actor,capability,target,phase,effect:'non-idempotent-write'})
  f.runtime.jobs.push({id:'private-write',goal:1,actor:'worker-isolated',name:'edit',path:'unused.ts',status:'succeeded'})
  f.runtime.toolOperations.push(op('private-write','worker-isolated','file.edit','unused.ts'),
    op('draft-outcome','worker-isolated','file.write','only-in-draft.ts','UNKNOWN'))
  f.check('tests','npm test')
  assert.equal(f.send(['tests']).status,'verified')
  f.runtime.workers[0].merged=true
  f.runtime.workers[0].mergedFiles=['used.ts']
  f.runtime.toolOperations.push(op('merge','main','hippo_integrate','worker-isolated'))
  const current=()=>f.send(['tests']).verification.claims
  assert.deepEqual(current().filter(c=>c.key.startsWith('file:')).map(c=>c.key),['file:used.ts'])
  f.runtime.workers[0].mergedFiles=[]
  assert.equal(f.send(['tests']).status,'verified')
  delete f.runtime.workers[0].mergedFiles
  assert.equal(current().find(c=>c.key==='file-scope:merge').state,'inconclusive')
  f.runtime.workers[0].mergedFiles=[]
  f.runtime.toolOperations.push(op('unknown-worker','main','hippo_integrate','W7'))
  assert.equal(current().find(c=>c.key==='file-scope:unknown-worker').state,'inconclusive')
  const output=JSON.stringify({worker:'worker-isolated',files:[]})
  f.runtime.jobs.push({id:'unknown-worker',goal:1,actor:'main',name:'hippo_integrate',status:'succeeded',output,resultDigest:digest(output)})
  assert.equal(f.send(['tests']).status,'verified')
  f.runtime.toolOperations.push(op('shared-native','native:other','file.write','native.ts'),op('shared-worker','worker-shared','file.write','shared.ts'))
  assert.deepEqual(current().filter(c=>c.key.startsWith('file:')).map(c=>c.key).sort(),['file:native.ts','file:shared.ts'])
})

test('main and shared worker integrations persist the actual files and leave identical drafts untouched',async t=>{
  const {prepareDraft}=await import('./worker-draft.ts'),{ProjectRun}=await import('./project-run.ts')
  const {prepareStage,stageShared,stageWorkerChanges,proposedChanges}=await import('./task-stage.ts')
  const {mkdirSync,readFileSync}=await import('node:fs')
  const root=mkdtempSync(join(tmpdir(),'hippo-actual-merge-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for(const strategy of ['draft','shared']){
    const project=join(root,strategy),home=join(root,'host-'+strategy),id='task',wid='worker-isolated'
    mkdirSync(project);const files=['changed.txt','already.txt','untouched.txt']
    for(const path of files)writeFileSync(join(project,path),'original\n')
    const worker={id:wid,goal:1,status:'returned',files,mergePending:[]}, task={id,state:'working',compose:{strategy,project},runtime:{goal:1,workers:[worker]}}
    const store={task:()=>task,change:(_id,_event,_text,mutate)=>mutate(task.runtime)}
    const cwd=prepareStage(home,task),workerRoot=join(home,'tasks',id,'workers',wid),draft=await prepareDraft(workerRoot,cwd,files)
    writeFileSync(join(draft,'changed.txt'),'changed\n')
    writeFileSync(join(draft,'already.txt'),'same target\n')
    if(strategy==='shared'){
      stageShared(home,task,'already.txt',digest('original\n'),'same target\n')
      stageShared(home,task,'untouched.txt',digest('original\n'),'separate staging\n')
      assert.throws(()=>stageWorkerChanges(home,task,[
        {path:'changed.txt',base:digest('original\n'),text:'would be a partial write\n'},
        {path:'untouched.txt',base:digest('original\n'),text:'conflicting worker draft\n'}]),e=>e.code==='WORKER_CONFLICT')
      assert.ok(!proposedChanges(home,task).some(c=>c.path==='changed.txt'))
    }else writeFileSync(join(cwd,'already.txt'),'same target\n')
    const result=JSON.parse(await ProjectRun.integrate(store,id,home,cwd,wid))
    assert.deepEqual(result.files,['changed.txt'])
    assert.deepEqual(worker.mergedFiles,['changed.txt'])
    assert.deepEqual(worker.mergePending,[])
    assert.equal(worker.merged,true)
    if(strategy==='shared'){
      const stage=proposedChanges(home,task)
      assert.equal(stage.find(c=>c.path==='untouched.txt').text,'separate staging\n')
      assert.equal(stage.find(c=>c.path==='changed.txt').text,'changed\n')
    }else assert.equal(readFileSync(join(cwd,'changed.txt'),'utf8'),'changed\n')
  }
})

test('retry after a worker file write and before its journal settlement preserves uncertainty in both staging strategies',async t=>{
  const {ProjectRun}=await import('./project-run.ts'),{prepareDraft}=await import('./worker-draft.ts')
  const {projectWriteScope}=await import('./handoff-verification.ts'),{prepareStage}=await import('./task-stage.ts')
  const {mkdirSync}=await import('node:fs'),root=mkdtempSync(join(tmpdir(),'hippo-merge-retry-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for(const strategy of ['draft','shared']){
    const project=join(root,strategy),home=join(root,'host-'+strategy),id='task'
    mkdirSync(project)
    writeFileSync(join(project,'source.js'),'old\n')
    const worker=ProjectRun.assignment('Editor','Change source.js',1,['source.js'])
    worker.status='returned'
    const task={id,state:'working',compose:{strategy,project},runtime:{goal:1,workers:[worker]}}
    let interrupted=true
    const store={task:()=>task,change:(_id,event,_text,mutate)=>{
      if(event==='worker.integrated'&&interrupted){interrupted=false;throw Error('interrupt settlement')}
      mutate(task.runtime)
    }}
    const cwd=prepareStage(home,task)
    const draft=await prepareDraft(join(home,'tasks',id,'workers',worker.id),cwd,worker.files)
    writeFileSync(join(draft,'source.js'),'new\n')
    await assert.rejects(ProjectRun.integrate(store,id,home,cwd,worker.id),/interrupt settlement/u)
    assert.deepEqual(worker.mergePending,['source.js'])
    assert.ok(projectWriteScope(task).missing.has(worker.id))
    const retry=JSON.parse(await ProjectRun.integrate(store,id,home,cwd,worker.id))
    assert.deepEqual(retry.files,[])
    assert.deepEqual(retry.uncertainFiles,['source.js'])
    assert.ok(projectWriteScope(task).missing.has(worker.id))
  }
})
