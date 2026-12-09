import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { now, stamp } from './continuity.ts'
import { pauseBudget, startLoop, stopLoop } from './execution-loop.ts'
import { runtimeContext } from './runtime-context.ts'
import { Store, composerAgentId } from './state.ts'

function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'hippo-lifecycle-test-'))
  t.after(() => {
    assert.equal(dirname(resolve(dir)),resolve(tmpdir()))
    assert.ok(basename(dir).startsWith('hippo-lifecycle-test-'))
    rmSync(dir,{recursive:true,force:true})
  })
  return dir
}
test('backend loss preserves issued intent, outstanding budget and an unverified working tree without new execution', t => {
  const dir=temporary(t), path=join(dir,'state.sqlite')
  const store=new Store(path,80), at=now()
  const row=store.submit(composerAgentId,'repair',[],randomUUID(),30,[],{native:true,prompt:'repair',modelId:'local:1:x',modelLabel:'x',parentId:null,project:dir})
  const window=randomUUID()
  store.change(row.id,'window.opened','test',(rt,task)=>{
    task.state='working';task.childId=window
    rt.windows.push({id:window,start:at,reason:'test',cursor:0})
    rt.jobs.push({id:'original-job',window,actor:'main',name:'pwsh',label:'check',goal:1,status:'running',start:at})
    rt.operations.push({id:'original-op',key:'first',hash:'fixture',origin:'http://127.0.0.1:1',status:'issued',created:at})
    rt.charges.push({id:'charge',window,actor:'main',model:'local:1:x',phase:'execution',start:at,local:true,state:'reserved',contextBytes:112})
    rt.learning.push({id:'learn',revision:5,goal:1,cursor:1,status:'running',started:at,outcome:'previous'})
  })
  store.close()
  const reopened=new Store(path,80)
  const saved=reopened.task(row.id)
  reopened.close()
  assert.equal(saved.state,'interrupted')
  assert.equal(saved.runtime!.charges[0]!.state,'unknown')
  assert.equal(saved.runtime!.jobs[0]!.status,'unknown')
  assert.equal(saved.runtime!.operations[0]!.id,'original-op')
  assert.equal(saved.runtime!.operations[0]!.status,'unknown')
  assert.equal(saved.runtime!.learning[0]!.status,'queued')
  assert.ok(saved.runtime!.pendingWindow)
  assert.equal(saved.runtime!.accepted,undefined)
})
test('changing an unmentioned test file invalidates a verified working version',t=>{
  const dir=temporary(t)
  mkdirSync(join(dir,'tests'));writeFileSync(join(dir,'source.js'),'module.exports = 1')
  const name=join(dir,'tests','value.test.js')
  writeFileSync(name,'run(A)')
  const a=stamp(dir,['source.js'])
  writeFileSync(name,'run(B)')
  const b=stamp(dir,['source.js'])
  assert.notEqual(a.digest,b.digest)
  assert.equal(a.environment,b.environment)
})
test('a new message after a timed-out balanced run receives a fresh execution window', t => {
  let store: Store
  t.after(() => store?.close())
  const dir = temporary(t)
  store = new Store(join(dir, 'state.sqlite'), 80)
  const first = {from:'user', text:'Open the project summary', time:now(), delivery:'interrupted' as const}
  const task = store.submit(composerAgentId, 'Summary', [], randomUUID(), 30, [first], {
    native:true, prompt:first.text, modelId:'local:1:x', modelLabel:'x', parentId:null, project:dir, professional:false,
  })
  const expired = Date.now() - 60_000
  store.change(task.id, 'test.expired', 'Prior run expired', (rt, row) => {
    const loop = startLoop(row, dir, 'first')
    loop.deadline = expired
    loop.continuations = loop.limits.continuations
    rt.charges.push({id:'previous-call', window:randomUUID(), actor:'main', model:'local:1:x', phase:'execution', start:now(), local:true, state:'observed', contextBytes:112})
    row.state = 'failed'
    stopLoop(row, 'FAILED', '任务运行时间已用完')
  })
  store.continueProject(task.id, {from:'user', text:'Try again', time:now(), delivery:'pending'})
  store.change(task.id, 'test.follow-up', 'Next user message', (rt, row) => {
    const loop = startLoop(row, dir, 'second')
    assert.ok(loop.deadline > Date.now())
    assert.equal(loop.continuations, 0)
    assert.equal(loop.contract.goal, 2)
    assert.match(loop.contract.objective, /Open the project summary\nTry again/u)
    assert.equal(rt.charges[0]?.id, 'previous-call')
  })
})
test('both presentations preserve remaining automatic time and the original explicit deadline while waiting for funding', t => {
  let store:Store
  t.after(()=>store?.close())
  const dir=temporary(t)
  store=new Store(join(dir,'state.sqlite'),80)
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,0,1)})
  for(const professional of [false,true]) for(const hardDeadline of [false,true]){
    const task=store.submit(composerAgentId,'Funding',[],randomUUID(),30,[],{
      native:true,prompt:'Funding',modelId:'local:1:x',modelLabel:'x',parentId:null,project:dir,professional,
    })
    const loop=startLoop(task,dir,'owner',true,hardDeadline?60_000:undefined)
    const original=loop.deadline
    t.mock.timers.tick(12_000)
    const remaining=original-Date.now()
    pauseBudget(task,'REQUEST_BUDGET','waiting')
    t.mock.timers.tick(86_400_000)
    loop.recovery=true
    startLoop(task,dir,'owner')
    const resumed=loop.deadline
    assert.equal(resumed,hardDeadline?original:Date.now()+remaining)
    t.mock.timers.tick(5000)
    startLoop(task,dir,'owner')
    assert.equal(loop.deadline,resumed)
  }
})
test('the installed Runtime rejects a portable skill containing a credential assignment',async()=>{
  const python=process.env.HIPPO_TEST_PYTHON ?? (process.platform==='win32' ? resolve(import.meta.dirname,'../../../../../../codex-memory-runtime-alpha/.venv/Scripts/python.exe') : 'python3')
  const clean=await runtimeContext(python,{action:'skill',text:'Check the project manifest locally.'})
  assert.equal(clean.checked,true)
  await assert.rejects(runtimeContext(python,{action:'skill',text:'password=test-fixture-value-0000'}),/SecretRejected/u)
})
