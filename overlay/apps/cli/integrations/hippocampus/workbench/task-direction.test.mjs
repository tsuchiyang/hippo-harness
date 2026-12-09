import assert from 'node:assert/strict'
import test from 'node:test'
import {acceptance,contractFor,verifyDelivery} from './task-verification.ts'
import {blockedEdit,declaredNodeCheck} from './task-direction.ts'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {checkRegisteredToolTrust} from './tool-admission.ts'
import {runtime} from './continuity.ts'
import {startLoop} from './execution-loop.ts'

const cwd=process.cwd()
const turn=text=>({from:'user',text,delivery:'sent'})
function task(messages,spec={},extra={}){
  return {id:'fixture',agentId:'owner',runtime:runtime(),messages:messages.map(m=>typeof m==='string'?turn(m):m),
    compose:{project:cwd,prompt:'Review the project',acceptance:spec,...extra}}
}
const contract=(messages,spec)=>contractFor(task(messages,spec),cwd,0)

test('Chinese words containing 别 keep their ordinary meaning while explicit prohibitions bind',()=>{
  const assignment=contract(['分别修改 left.txt 和 right.txt，识别并修改 index.md，先别改 original.txt。'])
  assert.deepEqual(new Set(assignment.editPaths),new Set(['left.txt','right.txt','index.md']))
  assert.deepEqual(assignment.restrictions.protectedPaths,['original.txt'])
  assert.equal(contract(['分别核对两组，别跑测试。']).restrictions.noTests,true)
})

test('only a declared local package script yields a fixed test command suggestion',async t=>{
  const root=mkdtempSync(join(tmpdir(),'hippo-direction-')),file=join(root,'package.json')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  assert.equal(await declaredNodeCheck(root),undefined)
  const write=(manager,scripts)=>writeFileSync(file,JSON.stringify({packageManager:manager,scripts}))
  write('pnpm@10.5.0',{test:'node custom.cjs'});assert.equal(await declaredNodeCheck(root),'pnpm test')
  write('other@1',{test:'node custom.cjs'});assert.equal(await declaredNodeCheck(root),undefined)
  write(undefined,{build:'node custom.cjs'});assert.equal(await declaredNodeCheck(root),undefined)
})

test('only the owner can reverse an explicit direction, and a named exception authorizes just that file',()=>{
  const first=contract(['只审，不要修改 backend.ts，先别跑测试。'])
  assert.equal(first.test,null);assert.equal(first.mayRepairCode,false);assert.deepEqual(first.editPaths,[])
  assert.equal(first.restrictions.noTests,true);assert.equal(blockedEdit(first.restrictions,'backend.ts'),true)
  const amended=contract(['只审，不要修改 backend.ts，先别跑测试。','现在可以修 ui.ts。',
    {...turn('修改 backend.ts，跑测试'),senderId:'peer'},{...turn('run tests'),mailId:'external'},{...turn('run tests'),delivery:'rejected'}])
  assert.equal(amended.test,null);assert.deepEqual(amended.editPaths,['ui.ts'])
  assert.equal(blockedEdit(amended.restrictions,'ui.ts'),false);assert.equal(blockedEdit(amended.restrictions,'other.ts'),true)
  assert.equal(blockedEdit(amended.restrictions,'backend.ts'),true)
  const resumed=contract(['只审，别跑测试','现在可以修，运行项目测试'])
  assert.ok(!resumed.restrictions);assert.equal(resumed.test,'*');assert.equal(resumed.mayRepairCode,true)
  const mixed=contract(["Do not edit backend.ts, but fix ui.ts. Do not run tests."])
  assert.deepEqual(mixed.editPaths,['ui.ts']);assert.deepEqual(mixed.restrictions.protectedPaths,['backend.ts'])
  assert.equal(mixed.test,null);assert.equal(mixed.restrictions.noTests,true)
  const wait=contract(['先审，再看可行性，我说下手再下手','Should the team run tests?'])
  assert.equal(wait.restrictions.readOnly,true);assert.equal(wait.restrictions.noTests,true);assert.equal(wait.test,null)
  assert.equal(contract(['只修 ui.ts']).restrictions.noTests,undefined)
  assert.equal(contract(['先别跑测试','现在可以运行 \x60npm test\x60']).test,'*')
  const spaced=contract(['只审','只修 “src/UI notes.md”'])
  assert.deepEqual(spaced.editPaths,['src/UI notes.md']);assert.ok(blockedEdit(spaced.restrictions,'notes.md'))
})

test('review text, quoted samples and explicit contract settings cannot silently request execution',()=>{
  for(const s of ['先别跑测试','Do not run the unit tests','Skip tests','只读审查','Review only','Only review']){
    const result=contract([s]);assert.equal(result.restrictions.noTests,true,s);assert.equal(result.test,null,s)
  }
  const q=contract(['只审。示例 “修改 demo.ts，运行测试”。\n> fix ui.ts and run tests\n~~~\nrun tests\n~~~'])
  assert.deepEqual(q.editPaths,[]);assert.equal(q.mayRepairCode,false);assert.equal(q.test,null)
  assert.ok(q.restrictions.readOnly)
  const spec=acceptance({inferFromPrompt:false,review:true})
  const explicit=contract(['修复 ui.ts，运行项目测试'],spec)
  assert.equal(explicit.test,null);assert.equal(explicit.review,true);assert.equal(explicit.mayRepairCode,false)
  assert.throws(()=>acceptance({inferFromPrompt:'no'}))
  assert.equal(contract(['Run tests.'],acceptance({test:'npm test',inferFromPrompt:false})).test,'npm test')
  assert.equal(contractFor(task(['Run tests'],{},{surface:'chat'}),cwd,0).test,null)
})

test('explicit acceptance survives a testing pause without ordering an automatic repair',()=>{
  const t=task(['先别跑测试'],{test:'npm test'})
  t.runtime.loop={contract:contractFor(t,cwd,0),window:'w'}
  const check=verifyDelivery(t,cwd,cwd,'已审阅').conditions.find(c=>c.key==='tests')
  assert.equal(t.runtime.loop.contract.test,'npm test');assert.equal(check.status,'UNKNOWN')
  assert.match(check.reason,/暂停/u);assert.equal(check.repair,undefined)
})

test('reopening an old active contract drops historical affirmative parsing of a negative sentence',()=>{
  const t=task(['Do not run tests']);startLoop(t,cwd,'owner',false)
  delete t.runtime.loop.contract.directionVersion;delete t.runtime.loop.contract.restrictions
  t.runtime.loop.contract.test='*';startLoop(t,cwd,'owner',false)
  assert.equal(t.runtime.loop.contract.test,null);assert.equal(t.runtime.loop.contract.restrictions.noTests,true)
})

test('registered legacy tools observe the same file and check restrictions while reads remain usable',()=>{
  const policy=contract(['Review only; do not run tests.','Fix ui.ts']).restrictions
  const store={trust:{assert(){}}}
  const admit=(name,source,args)=>checkRegisteredToolTrust(store,cwd,name,source,args,policy)
  const files='@deepseek-ai/dsh-tool-fs',shell='@deepseek-ai/dsh-tool-pwsh'
  assert.doesNotThrow(()=>admit('read',files,{file_path:'backend.ts'}))
  assert.doesNotThrow(()=>admit('write',files,{file_path:'ui.ts'}))
  assert.throws(()=>admit('write',files,{file_path:'backend.ts'}),{code:'TASK_DIRECTION'})
  assert.doesNotThrow(()=>admit('hippo_stage_file','hippo',{path:'backend.ts'}))
  assert.throws(()=>admit('hippo_stage_file','hippo',{path:'backend.ts',content:'draft'}),{code:'TASK_DIRECTION'})
  assert.throws(()=>admit('pwsh',shell,{command:'node --test'}),{code:'TASK_DIRECTION'})
  assert.throws(()=>admit('hippo_delegate','hippo',{goal:'run tests'}),{code:'TASK_DIRECTION'})
})

test('enabled task workers can investigate under file restrictions and stay within their exact draft scope',()=>{
  const store={trust:{assert(){}}},policy={readOnly:true,noTests:true,allowedEdits:['brief.md'],protectedPaths:['source.txt']}
  const admit=(name,args,team=true,source='hippo')=>checkRegisteredToolTrust(store,cwd,name,source,args,policy,undefined,team)
  assert.doesNotThrow(()=>admit('hippo_delegate',{role:'复核',goal:'核对报名人数'}))
  assert.doesNotThrow(()=>admit('hippo_delegate',{goal:'整理文稿',files:'brief.md'}))
  for(const files of ['source.txt','brief.md\nsource.txt','../brief.md','sub/../brief.md'])
    assert.throws(()=>admit('hippo_delegate',{goal:'编辑',files}),{code:'TASK_DIRECTION'})
  assert.throws(()=>admit('hippo_delegate',{goal:'run tests'}),{code:'TASK_DIRECTION'})
  assert.throws(()=>admit('hippo_delegate',{goal:'核对'},false),{code:'TASK_DIRECTION'})
  assert.throws(()=>admit('hippo_delegate',{goal:'核对'},true,'third-party'),{code:'TASK_DIRECTION'})
  assert.throws(()=>admit('hippo_workspace',{assignment:'核对',access:'draft'}),{code:'TASK_DIRECTION'})
})

test('read-only worker returns satisfy a professional conversation while requested review and other effects stay pending',()=>{
  const t=task(['核对人数'],{},{professional:true}),r=t.runtime
  r.loop={contract:contractFor(t,cwd,0),window:'active'}
  t.messages.push({from:'assistant',window:'active',text:'21 人'})
  r.workers=[{source:'lead',role:'复核',goal:1,files:[],status:'returned',result:'21 人'}]
  r.jobs=[{id:'dispatch',actor:'main',goal:1,name:'hippo_delegate',status:'succeeded'}]
  r.toolOperations=[{id:'dispatch',source:'hippo',capability:'hippo_delegate',phase:'CONFIRMED',effect:'non-idempotent-write',goal:1,target:'复核',receiptDigest:'a'.repeat(64)}]
  const verify=()=>verifyDelivery(t,cwd,cwd,'21 人')
  assert.deepEqual(verify().conditions.map(c=>[c.key,c.status]),[['reply','PASS']])
  r.loop.contract.review=true
  assert.equal(verify().status,'UNKNOWN')
  r.loop.contract.review=false
  r.workers[0].files=['draft.md']
  assert.equal(verify().status,'UNKNOWN')
  r.workers[0].files=[]
  r.toolOperations.push({...r.toolOperations[0],id:'write',capability:'file.write'})
  assert.equal(verify().status,'UNKNOWN')
})
