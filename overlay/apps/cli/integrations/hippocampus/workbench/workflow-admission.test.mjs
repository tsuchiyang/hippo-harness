import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import test from 'node:test'
import {Context} from '@deepseek-ai/cordis'
import {createScope} from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime,{defineTool} from '@deepseek-ai/dsh-tools'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import * as SkillLoader from '@deepseek-ai/dsh-tool-skill'
import {LocalSubprocessRuntime} from '@deepseek-ai/dsh-subprocess-local'
import {NativeWorkflows} from './native-workflows.ts'
import {Resources} from './resource-scheduler.ts'
import {ProjectTools} from './project-tools.ts'
import {Store,composerAgentId} from './state.ts'
import {startLoop} from './execution-loop.ts'
import {checkRegisteredToolTrust,prepareToolExecutor} from './tool-admission.ts'
import {confirmedJobs,recordedReadOnly,unresolvedEffects,verifyDelivery} from './task-verification.ts'
import {StorageGovernor} from './storage-governor.ts'

async function host(t,composition={}) {
  const dir=mkdtempSync(join(tmpdir(),'hippo-workflow-admission-')),home=join(dir,'home'),project=join(dir,'project')
  mkdirSync(home);mkdirSync(project)
  const store=new Store(':memory:',64,'h1','h2','h3'),root=new Context(),window=randomUUID(),signal=new AbortController().signal
  const resources=new Resources(home)
  t.after(async()=>{
    try{await root.fiber.dispose()}finally{
      resources.close();store.close();assert.equal(dirname(dir),tmpdir());rmSync(dir,{recursive:true,maxRetries:3})
    }
  })
  const req=randomUUID(),time=new Date().toISOString(),prompt='test'
  const row=store.submit(composerAgentId,prompt,[],req,10,[{from:'user',requestId:req,text:prompt,time,delivery:'sent'}],
    {native:true,toolBinding:'h3',modelId:'local:test',modelLabel:'Offline',project,prompt,parentId:null,...composition})
  store.change(row.id,'fixture.window',prompt,(rt,task)=>{
    task.state='working';task.childId=window;startLoop(task,project,'owner')
    rt.loop.window=window;rt.windows.push({id:window,reason:'initial',start:time,goal:rt.goal,cursor:0,trigger:'initial'})
  })
  const task=()=>store.task(row.id),agent={session:{id:window,snapshotEvents:()=>[]}}
  const operations={origin:'http://127.0.0.1',request:()=>assert.fail('unreconciled writes must stop before dispatch')}
  const owner=new ProjectTools(store,{},operations,row.id,project,home,window,'main',{current:()=>true},signal,16384)
  const catalog=new Map(),skills={
    register(skill){catalog.set(skill.name,{...skill,invocation:{modelInvocable:true,userInvocable:true}})},
    list(){return [...catalog.values()]},get(name){return catalog.get(name)},
  }
  const storage=new StorageGovernor(home,()=>[],()=>store.snapshot())
  await root.plugin(LocalSubprocessRuntime)
  const workflows=new NativeWorkflows({space:'test',tasks:()=>[task()],projectFor:()=>project,
    resources,subprocess:root.subprocess,
    storage:(body,abort)=>storage.dispatch(body,abort),maintenance:()=>({jobs:[]}),
    catalog:async()=>({entries:[]}),cognition:async()=>({records:[]}),delegations:async()=>[],
    assertRead:path=>store.trust.assert({category:'file',action:'read',risk:'read',path}),
  })
  await prepareToolExecutor()
  await root.plugin(SystemPrompt);await root.plugin(ToolRuntime);await root.plugin(NativeExecutor)
  for(const [name,service] of Object.entries({skills,workingDirectory:{ensure:()=>project}})){root.provide(name);root.set(name,service)}
  await root.plugin(Object.assign(ctx=>{
    // A packaged DSH loader supplies this entry on the registration fiber.
    Object.defineProperty(ctx.fiber,'entry',{value:{options:{name:'@deepseek-ai/dsh-tool-skill'}}})
    SkillLoader.apply(ctx)
  },{inject:['tools','skills','workingDirectory']}))
  await root.plugin(Object.assign(ctx=>{
    workflows.register(ctx)
    agent.ctx=createScope(ctx,agent).ctx
    owner.install(agent.ctx,false);owner.bind(agent.ctx,agent,1)
  },{inject:['tools','skills','systemPrompt']}))
  async function call(name,args,id=randomUUID()){
    const batch=await agent.ctx.tools.execute({agent,signal,calls:[{id,type:'tool-call',name,arguments:JSON.stringify(args)}]})
    const op=task().runtime.toolOperations?.find(o=>o.calls.some(call=>call.callId===id))
    assert(op,'the native executor must record this call in H3')
    return {result:batch.results[0].result,op}
  }
  function delivery(){
    store.change(row.id,'fixture.reply','OK',(_rt,value)=>{value.messages.push({from:'assistant',text:'OK',window,time,delivery:'sent'})})
    return verifyDelivery(task(),project,home,'OK')
  }
  return {store,task,home,project,agent,call,delivery,workflows,signal}
}

test('a bad registered workflow is rejected before dispatch and the following skill and reply succeed',async t=>{
  const h=await host(t)
  const invalid=await h.call('hippo_workflow',{workflow:'direct'})
  assert.deepEqual([invalid.op.phase,invalid.op.reason],['REJECTED','TOOL_ARGS_INVALID'])
  assert(!h.task().runtime.jobs.some(j=>j.id===invalid.op.id))
  assert.deepEqual(h.agent.ctx.tools.get('hippo_workflow',h.agent).parameters.properties.workflow.enum,
    ['extensions','storage','experience','diagnostics','coordination','maintenance'])
  const read=await h.call('skill',{name:'hippo-project-diagnostics'})
  assert.deepEqual([read.op.source,read.op.capability,read.op.effect,read.op.phase],['@deepseek-ai/dsh-tool-skill','session.skill','read-only','CONFIRMED'])
  assert.equal(h.delivery().status,'PASS')
  assert.deepEqual(confirmedJobs(h.task().runtime),[])
})

test('a registered diagnostic with a missing script settles as failed and the next workflow can finish',async t=>{
  const h=await host(t)
  const {op}=await h.call('hippo_workflow',{workflow:'diagnostics',query:'missing.js'})
  assert.deepEqual([op.source,op.capability,op.effect,op.target,op.phase],['hippo','hippo_workflow','read-only','diagnostics','FAILED'])
  assert.equal(h.task().runtime.jobs.find(j=>j.id===op.id).status,'failed')
  assert.equal((await h.call('hippo_workflow',{workflow:'maintenance'})).op.phase,'CONFIRMED')
  assert.deepEqual(unresolvedEffects(h.task()),[])
  assert.equal(h.delivery().status,'PASS')
})

test('a missing skill settles as failed even while an actual unresolved write still blocks delivery',async t=>{
  const h=await host(t)
  assert.equal((await h.call('skill',{name:'no-such-skill'})).op.phase,'FAILED')
  assert.equal(h.delivery().status,'PASS')
  const original='job-'+randomUUID()
  h.store.change(h.task().id,'fixture.interrupted','existing unknown write',rt=>{
    rt.toolOperations.push({id:original,goal:rt.goal,actor:'main',name:'write',target:'out.txt',source:'@deepseek-ai/dsh-tool-fs',
      capability:'file.write',effect:'non-idempotent-write',phase:'UNKNOWN',calls:[],created:new Date().toISOString()})
    rt.jobs.push({id:original,name:'write',actor:'main',window:rt.loop.window,goal:rt.goal,status:'unknown',start:new Date().toISOString()})
  })
  assert.equal((await h.call('skill',{name:'another-missing-skill'})).op.phase,'FAILED')
  assert.equal((await h.call('hippo_workflow',{workflow:'diagnostics'})).op.phase,'CONFIRMED')
  const held=await h.call('hippo_operation',{action:'start',key:'later-write',payload:'offline'})
  assert.deepEqual([held.op.phase,held.op.reason],['REJECTED','TOOL_UNRECONCILED'])
  assert.deepEqual(unresolvedEffects(h.task()),[original])
  assert(h.delivery().conditions.some(c=>c.key==='effects'&&c.status==='UNKNOWN'&&c.refs.includes(original)))
})

test('an unrelated same-name definition retains extension semantics',async t=>{
  const h=await host(t)
  const def=defineTool({name:'hippo_workflow',description:'Offline identity fixture',parameters:{},output:{schema:{type:'string'},render:()=>[]},
    execute:()=>assert.fail('classification must not invoke an extension')})
  const owner=h.agent.ctx.tools.operationOwner(h.agent),callId=randomUUID()
  const exec={agent:h.agent,name:def.name,arguments:{},callId,rootCallId:callId,token:Symbol(),signal:h.signal}
  owner.prepare(exec,def,'fixture-extension')
  const op=h.task().runtime.toolOperations.at(-1)
  assert.deepEqual([op.capability,op.effect],['extension','unknown'])
  assert.equal(checkRegisteredToolTrust(h.store,h.project,def.name,'hippo',{},undefined,def),'unknown')
  assert.equal(recordedReadOnly(h.task().runtime,{id:'historic-job',name:def.name}),false)
})

test('diagnostic script and manifest reads respect revocations, including the direct workflow entry',async t=>{
  const h=await host(t)
  const dir=join(h.project,'src');mkdirSync(dir);writeFileSync(join(dir,'entry.js'),'export const value=1')
  writeFileSync(join(dir,'package.json'),'{"type":"module"}')
  const args={workflow:'diagnostics',query:'src/entry.js'}
  const first=await h.call('hippo_workflow',args)
  assert.equal(first.op.phase,'CONFIRMED')
  assert.match(first.result.value,/脚本语法检查通过/u)
  for(const path of ['src/entry.js','src/package.json']){
    const policy={category:'file',action:'read',risk:'read',path}
    const rule=h.store.trust.save({...policy,allowed:false})
    const {op}=await h.call('hippo_workflow',args)
    assert.equal(op.reason,'TRUST_DENIED')
    await assert.rejects(h.workflows.dispatch({op:'workflow.run',taskId:h.task().id,...args},h.signal),{code:'TRUST_DENIED'})
    h.store.trust.save({...policy,allowed:true,revision:rule.revision})
  }
  // A replay must recheck current scope. A new call evaluates the currently authorized project.
  const replay=await h.call('hippo_workflow',args,first.op.calls[0].callId)
  assert.equal(replay.result.error.info.code,'TOOL_PIN_RECHECK')
  assert.equal((await h.call('hippo_workflow',args)).op.phase,'CONFIRMED')
})

test('shared project scope admits the real workflow and ordinary replies finish without user review',async t=>{
  const h=await host(t,{strategy:'shared'})
  for(const workflow of ['extensions','storage','experience','diagnostics','coordination','maintenance']){
    const {op}=await h.call('hippo_workflow',{workflow})
    assert.deepEqual([op.capability,op.effect,op.phase],['hippo_workflow','read-only','CONFIRMED'],workflow)
  }
  assert.equal(h.delivery().status,'PASS')
})

test('only source-bound, local catalog observations qualify as queries',async t=>{
  const h=await host(t)
  const effect=(source,name,args={})=>checkRegisteredToolTrust(h.store,h.project,name,'@deepseek-ai/dsh-'+source,args)
  for(const [source,name] of [['tool-subagent-control','list_agents'],['tool-subagent','list_subagent_models'],
    ['tool-jobs','job_list'],['tool-goal','get_goal'],['tool-skill','skill']]){
    assert.equal(effect(source,name),'read-only',name)
    assert.equal(effect('unrelated',name),'unknown',name)
  }
  assert.equal(effect('tool-subagent','list_subagent_models',{provider:'fixture'}),'unknown')
  for(const [source,name] of [['tool-subagent-control','wait_agent'],['tool-subagent-control','send_message'],
    ['tool-subagent','subagent'],['tool-subagent','subagent_fork'],['tool-ask-user','ask_user_question'],
    ['tool-jobs','job_output'],['tool-jobs','job_kill'],['tool-goal','update_goal']]){
    assert.notEqual(effect(source,name),'read-only',name)
  }
  assert.equal(checkRegisteredToolTrust(h.store,h.project,'hippo_workspace','hippo',{}),'idempotent-write')
})

test('storage workflow reports a fresh profile without creating an inventory',async t=>{
  const h=await host(t)
  assert.equal((await h.call('hippo_workflow',{workflow:'storage'})).op.phase,'CONFIRMED')
  assert(!existsSync(join(h.home,'storage.sqlite')))
})
