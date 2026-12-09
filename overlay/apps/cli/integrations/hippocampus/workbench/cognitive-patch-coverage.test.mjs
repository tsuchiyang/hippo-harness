import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {digest,stamp} from './continuity.ts'
import {handoff,currentHandoffProof} from './handoff.ts'
import {canonical,receiptReference,receiptText,writeToolReceipt} from './tool-contract.ts'
import {captureFile} from './inspect.ts'
import {prepareStage} from './task-stage.ts'

const prefix='node --test --experimental-test-coverage --test-reporter=lcov '
const singleProcess='node --test --test-isolation=none --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=stderr --test-reporter=tap --test-reporter-destination=stdout '
const original="export function answer() {\n  return 1\n}\nexport function untouched() {\n  return false\n}\n"
const updated=original.replace('return 1','return 2')
function fixture(t,{initial=original,after=updated}={}){
  const home=mkdtempSync(join(tmpdir(),'hippo-patch-receipt-')),project=join(home,'project')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  mkdirSync(project)
  const source='logic.mjs'
  if(initial!==null)writeFileSync(join(project,source),initial)
  writeFileSync(join(project,'good.test.mjs'),"import assert from 'node:assert/strict'; import {answer} from './logic.mjs'; assert.equal(answer(),2)\n")
  writeFileSync(join(project,'irrelevant.test.mjs'),"import './ui.mjs'; console.log('TN:\\nSF:logic.mjs\\nDA:2,1\\nend_of_record')\n")
  writeFileSync(join(project,'ui.mjs'),'export const unrelated = 1\n')
  const runtime={goal:1,workers:[],jobs:[],toolOperations:[],operations:[],loop:{contract:{goal:1,test:'*',artifacts:[],preserved:{}}}}
  const task={id:'test-task',agentId:'agent',messages:[],compose:{project,strategy:'draft'},runtime}
  const cwd=realpathSync.native(prepareStage(home,task))
  const edit={id:'job-000001',goal:1,actor:'main',window:'w',name:initial===null?'write':'edit',path:source,status:'succeeded',before:stamp(cwd,[source])}
  captureFile(home,task.id,cwd,edit,'before')
  writeFileSync(join(cwd,source),after)
  runtime.jobs.push(edit)
  function check(name,alter,command=prefix+name){
    const args=((command.startsWith(singleProcess)?singleProcess:prefix)+name).split(' ').slice(1)
    const before=stamp(cwd,[source]),childEnv={...process.env}
    delete childEnv.NODE_TEST_CONTEXT
    const run=spawnSync(process.execPath,args,{cwd,env:childEnv,encoding:'utf8',windowsHide:true,timeout:15_000})
    assert.equal(run.status,0,run.stderr)
    const out={kind:'foreground',cwd,exitCode:run.status,signal:null,timedOut:false,aborted:false,
      stdout:{text:run.stdout,truncated:false},stderr:{text:run.stderr,truncated:false}}
    alter?.(out)
    const result={isError:false,value:out,content:[{type:'text',text:run.stdout}]}
    const id='job-'+String(100+runtime.jobs.length),hash=writeToolReceipt(home,task.id,id,result)
    const outputDigest=digest(receiptText(result))
    const job={id,goal:1,actor:'main',window:'w',name:'bash',command,status:'succeeded',start:'begin',end:'end',processExitCode:0,
      before,after:stamp(cwd,[source]),resultDigest:outputDigest}
    runtime.jobs.push(job)
    const op={id,task:task.id,owner:task.agentId,goal:1,actor:'main',name:'bash',source:'@deepseek-ai/dsh-tool-bash',capability:'shell',
      target:cwd,phase:'CONFIRMED',effect:'unknown',plainReceipt:true,bodyReturned:true,resultFailed:false,processExitCode:0,
      bodyDigest:digest(canonical(result)),outputDigest,receiptDigest:hash,receiptPath:receiptReference(task.id,id,hash)}
    runtime.toolOperations.push(op)
    return {id,stdout:run.stdout,op,job}
  }
  const send=(ids)=>handoff('space',task,'receiver','send',{target:'acceptance',intent:'measure changes',status:'verified',changed_files:[],
    constraints:[],unresolved:[],evidence_refs:ids,required_action:'review'},cwd,home)
  const claim=proof=>proof.claims.find(c=>c.key==='file:'+source)
  return {home,project,source,task,cwd,check,send,claim}
}
test('default private draft binds the real changed line and immutable Node LCOV receipt; unrelated stdout cannot supply coverage',t=>{
  const f=fixture(t),good=f.check('good.test.mjs'),unrelated=f.check('irrelevant.test.mjs')
  assert.match(good.stdout,/SF:logic\.mjs/u)
  assert.doesNotMatch(unrelated.stdout,/logic\.mjs/u)
  const physical=f.send([good.id])
  assert.equal(physical.status,'claimed')
  assert.deepEqual(f.claim(physical.verification),{key:'file:logic.mjs',state:'covered',evidence:[good.id],
    scope:'executed 1/1 changed JavaScript lines',revision:digest(updated)})
  const receipt=physical.verification.checks.find(c=>c.evidence===good.id).patchCoverage
  assert.equal(receipt.assurance,'isolated')
  assert.equal(receipt.receiptDigest,good.op.receiptDigest)
  assert.deepEqual(receipt.files[0],{path:f.source,source:digest(updated),baseline:digest(original),
    changedLines:1,coveredLines:1,linesDigest:digest('[2]'),changedLineNumbers:[2],coveredChangedLineNumbers:[2]})
  const negative=f.send([unrelated.id])
  assert.equal(f.claim(negative.verification).state,'uncovered')
  assert.match(f.claim(negative.verification).scope,/0\/1/u)
  // The original project may advance independently. The capture still matches the fixed draft baseline.
  writeFileSync(join(f.project,f.source),'parent advanced\n')
  assert.equal(f.claim(f.send([good.id]).verification).state,'covered')
  writeFileSync(join(f.cwd,f.source),updated.replace('return 2','return 3'))
  const current=currentHandoffProof(physical,f.task,f.cwd,f.home)
  assert.equal(current.checks.find(c=>c.evidence===good.id).state,'stale')
  assert.equal(f.claim(current).state,'not_run')
  assert.equal(f.claim(physical.verification).state,'covered')
})

test('malformed or untrusted coverage never binds to a changed source',t=>{
  const f=fixture(t)
  const state=job=>f.claim(f.send([job.id]).verification).state
  for(const alter of [out=>{out.stdout.truncated=true},out=>{out.cwd=f.project},out=>{out.stdout.text=out.stdout.text.replace('DA:2,1','DA:2,1\nDA:2,1')},
    out=>{out.stdout.text+=out.stdout.text.replace('TN:\n','')},out=>{out.timedOut=true}]){
    assert.equal(state(f.check('good.test.mjs',alter)),'not_run')
  }
  const command=f.check('good.test.mjs',undefined,'node --test good.test.mjs')
  assert.equal(state(command),'not_run')
  const run=f.check('good.test.mjs')
  run.op.bodyDigest=digest('projected result')
  assert.equal(state(run),'not_run')
  const good=f.check('good.test.mjs')
  writeFileSync(join(f.home,good.op.receiptPath),'{}')
  assert.equal(state(good),'not_run')
  assert.equal(readFileSync(join(f.cwd,f.source),'utf8'),updated)
})

test('new draft files use all current lines, and deletion-only changes never receive execution credit',t=>{
  const f=fixture(t,{after:original.replace('  return false\n','')})
  const deletion=f.check('irrelevant.test.mjs')
  assert.equal(f.claim(f.send([deletion.id]).verification).state,'not_run')
  const fresh=fixture(t,{initial:null,after:'export function answer() {\n  return 2\n}\n'})
  const created=fresh.check('good.test.mjs')
  const observation=fresh.send([created.id]).verification
  assert.equal(fresh.claim(observation).state,'covered')
  const summary=observation.checks.find(c=>c.evidence===created.id).patchCoverage.files[0]
  assert.equal(summary.baseline,'absent')
  assert.equal(summary.coveredLines,3)
  assert.equal(summary.changedLines,3)
})

test('single-process Node separates TAP and LCOV but its line totals can only be reported, including on a complete hit',t=>{
  const f=fixture(t)
  const run=(name,alter)=>f.check(name,alter,singleProcess+name)
  for(const [name,hits] of [['good.test.mjs',1],['irrelevant.test.mjs',0]]){
    const result=run(name),mail=f.send([result.id]),check=mail.verification.checks.find(c=>c.evidence===result.id)
    assert.equal(mail.status,'claimed')
    assert.equal(check.patchCoverage.assurance,'report-only')
    assert.equal(check.patchCoverage.files[0].coveredLines,hits)
    assert.equal(f.claim(mail.verification).state,'not_run')
  }
  for(const alter of [out=>{out.stdout.text='TAP version 13\n'},out=>{out.stderr.text='project log\n'+out.stderr.text}]){
    const result=run('good.test.mjs',alter),mail=f.send([result.id])
    assert.equal(mail.verification.checks.find(c=>c.evidence===result.id).patchCoverage,undefined)
    assert.equal(f.claim(mail.verification).state,'not_run')
  }
})
