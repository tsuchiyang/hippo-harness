import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Store,composerAgentId} from './state.ts'
import {startLoop,continuationContext} from './execution-loop.ts'
import {workingContext,workingMessagePrefix,windowWorkingText,requireHandoffSize} from './working-context.ts'
import {CognitionManager,cognitionAdapter} from './cognition-manager.ts'
import {prefixCacheFingerprint} from './cognition-adapter.ts'
import {digest,now} from './continuity.ts'
import {ProjectTools} from './project-tools.ts'
import {projectToolSchema} from '@deepseek-ai/dsh-tools'
import {applyReadTool} from '@deepseek-ai/dsh-tool-fs/src/read.ts'
import {toPiContext} from '@deepseek-ai/dsh-llm-pi-ai/src/context.ts'
import {bindThinkingToPrefix} from '@deepseek-ai/dsh-llm-pi-ai/src/prefix-binding.ts'

function fixture(t,goal='Check the protected project and report the result.'){
  const dir=mkdtempSync(join(tmpdir(),'hippo-working-context-')),store=new Store(':memory:',64)
  const task=store.submit(composerAgentId,'scoped task',[],randomUUID(),10,[{from:'user',text:goal,time:now(),delivery:'sent'}],
    {native:true,prompt:goal,project:dir,modelId:'offline',modelLabel:'fixture',parentId:null})
  store.change(task.id,'fixture.start','start',(_,row)=>{startLoop(row,dir,'owner');row.state='working'})
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  return {store,id:task.id,dir,row:()=>store.task(task.id)}
}
test('a table breakdown makes aggregate reconciliation available only in the owner context',t=>{
  const f=fixture(t,'分别统计各组，并给我合计人数。'), row=f.row(),marker='check it against the non-overlapping groups'
  assert(!workingContext(f.store,row).includes(marker))
  row.messages[0].attachments=[{kind:'file',name:'input.csv',file:{attachmentId:'sha256:'+digest('csv')}}]
  assert(workingContext(f.store,row).includes(marker))
  assert(!workingContext(f.store,row,{child:true}).includes(marker))
  row.messages[0].attachments=[]
  row.messages[0].text+='\n组别,人数,状态\n甲,2,确认'
  assert(workingContext(f.store,row).includes(marker))
})
const job=(name,goal=1,actor='main')=>({id:'job-'+randomUUID(),window:randomUUID(),actor,name:'read',label:name,path:name,goal,
  status:'succeeded',start:now(),end:now(),output:'stored excerpt',resultDigest:digest(name)})
function scopeTool(f,actor='main'){
  const abort=new AbortController(),defs=new Map()
  const native=new ProjectTools(f.store,{}, {},f.id,f.dir,f.dir,'fixture-window',actor,{current:()=>true},abort.signal,64000)
  native.install({get:()=>undefined,on:()=>{},tools:{register:d=>{defs.set(d.name,d)}}},false)
  const evidence=defs.get('hippo_evidence')
  assert(evidence)
  return (ref)=>evidence.execute({ref},{signal:abort.signal})
}
test('all hard conditions, accepted decisions and unresolved effects survive the optional budget; ordering is stable',t=>{
  const f=fixture(t),paths=Array.from({length:24},(_,i)=>'protected/file-'+i+'.txt')
  const ids=Array.from({length:26},()=>randomUUID())
  f.store.change(f.id,'fixture.pressure','pressure',(r)=>{
    Object.assign(r.loop.contract,{preserved:Object.fromEntries(paths.map(p=>[p,digest(p)])),test:'npm test',review:true,artifacts:paths.map(path=>({path,sha256:digest(path)}))})
    r.loop.verification={status:'UNKNOWN',conditions:paths.map((p,i)=>({key:'case-'+i,status:'FAIL',reason:'owner requires '+p,refs:[]})),refs:[]}
    r.operations.push(...ids.map(id=>({id,key:id,hash:digest(id),origin:'local',status:'unknown',created:now()})))
    r.jobs.push(job('old-irrelevant-secret.txt',0),...paths.map(p=>job(p)))
  })
  const row=f.row(),text=workingContext(f.store,row,{budget:180})
  assert.equal(workingContext(f.store,row,{budget:180}),text)
  for(const [i,p] of paths.entries()){assert(text.includes(p));assert(text.includes('case-'+i+' —'))}
  for(const id of ids){const a=f.store.handles.issue(row.id,row.agentId,{kind:'O',id});assert(text.includes(a+' unknown'));assert(!text.includes(id))}
  assert(text.includes('Size target exceeded')&&text.includes('index entries omitted')&&text.includes('npm test')&&text.includes('Owner acceptance required'))
  assert(!text.includes('old-irrelevant-secret')&&!text.includes(digest(paths[0])))
  assert.equal(continuationContext(row,f.store),windowWorkingText(f.store,row,{}))
  assert.throws(()=>requireHandoffSize('big'.repeat(11000)),/硬约束/u)
})
test('indexed evidence is lazy, namespace-bound and denied after revocation through the registered tool',async t=>{
  const f=fixture(t),w={id:'worker-'+randomUUID(),window:randomUUID(),goal:1,role:'reader',assignment:'Read draft.txt',start:now(),status:'working',files:[]}
  const full='The original evidence body. '.repeat(63),main=job('owner.txt'),own=job('draft.txt',1,w.id),old=job('irrelevant.txt',0)
  main.resultDigest=digest(full)
  f.store.change(f.id,'fixture.proof','record',r=>{r.workers.push(w);r.jobs.push(old,main,own)})
  const row=f.row(),mainRef=f.store.handles.issue(row.id,row.agentId,{kind:'J',id:main.id,digest:main.resultDigest})
  const first=workingContext(f.store,row),worker=workingContext(f.store,row,{worker:w})
  assert(first.includes(mainRef)&&!first.includes(full)&&!first.includes('irrelevant.txt'))
  assert(worker.includes('draft.txt')&&!worker.includes('owner.txt')&&worker.includes('read only'))
  assert.throws(()=>workingContext(f.store,row,{worker:{...w,id:'different'}}),/归属/u)
  const folder=join(f.dir,'tasks',row.id,'evidence');mkdirSync(folder,{recursive:true})
  writeFileSync(join(folder,digest(main.id)+'.txt'),full)
  const read=scopeTool(f),result=await read(mainRef)
  assert(JSON.stringify(result).includes(full))
  f.store.trust.save({category:'file',action:'read',risk:'read',path:'owner.txt',allowed:false})
  await assert.rejects(read(mainRef))
  const after=workingContext(f.store,f.row())
  assert(!after.includes(mainRef+' succeeded')&&after.includes('denied file read owner.txt'))
})
test('wire refresh removes only identified Host snapshots; user words, current tool pairs, and follow-up rewrites survive',async t=>{
  const f=fixture(t,'Rewrite the earlier answer using its second title.'),mgr=new CognitionManager(f.store,{ownerMethods:()=>[]},{home:f.dir,python:'unused'})
  const old='A previous draft with titles Dawn and Dusk.',owner=f.row().messages[0].text
  const user=(id,text)=>({id,role:'user',source:{kind:'user'},content:[{type:'text',text}]})
  const textMarker='Hippo working context · this is actual owner text'
  const stale='Previous check is stale against the current project.'
  const input=[{role:'system',content:[{type:'text',text:'Host policy'}]},user('signed','SIGNED_PREVIOUS_WINDOW\n'+stale),
    user(workingMessagePrefix+randomUUID(),'STALE_GENERATED_VIEW'),user('actual',textMarker),
    {role:'assistant',id:'a',source:{kind:'model',model:'offline',provider:'local'},content:[{type:'text',text:old}]},user('owner',owner),
    {role:'assistant',id:'pair',source:{kind:'model',model:'offline',provider:'local'},content:[{type:'tool-call',id:'c',name:'read',arguments:'{}'}]},
    {role:'tool',id:'r',toolCallId:'c',source:{kind:'tool',callId:'c'},content:[{type:'text',text:'ACTIVE_RESULT'}]}]
  const received=[],endpoint={async *stream(req){received.push(req)},async prepareCall(){return {stream:this.stream}}}
  const route=cognitionAdapter(endpoint,mgr,f.id,'offline',false,'root',()=>'signed')
  for await(const _ of route.stream({provider:'local',model:'offline',sessionId:'root',messages:input,tools:[]})){}
  const sent=JSON.stringify(received[0].messages)
  for(const v of [old,textMarker,owner,'ACTIVE_RESULT',stale])assert(sent.includes(v))
  assert(!sent.includes('STALE_GENERATED_VIEW')&&!sent.includes('SIGNED_PREVIOUS_WINDOW'))
  assert.equal(received[0].messages.filter(m=>m.content[0]?.text?.includes('quoted Host facts')).length,1)
  assert.equal(input.length,8)
})
test('current accepted Chat constraints remain complete beyond the old ten-record and 420-character limits',t=>{
  const f=fixture(t)
  f.store.change(f.id,'fixture.chat','chat',(_,row)=>{row.compose.surface='chat'})
  for(let i=0;i<12;i++)f.store.handoffs.decide({originId:f.id,requestId:'d'+i,status:'accepted',text:'decision '+i+' '+(i===0?'require '.repeat(90)+'keep final clause':'required')})
  const text=workingContext(f.store,f.row(),{budget:160})
  for(let i=0;i<12;i++)assert(text.includes('Owner accepted: decision '+i+' '))
  assert(text.includes('keep final clause'))
})

test('live owner restrictions survive the optional budget and only name paths within the worker assignment',t=>{
  const f=fixture(t,'Inspect public.txt while I review private.txt.'),w={id:'w',window:'w-session',goal:1,role:'worker',assignment:'Inspect public.txt',start:now(),status:'working',files:['public.txt']}
  f.store.change(f.id,'fixture.restrictions','restrict',r=>{
    r.workers.push(w);r.loop.contract.restrictions={noTests:true,readOnly:true,allowedEdits:['public.txt','private.txt'],protectedPaths:['other-private.txt']}
    r.loop.contract.preserved={'private.txt':digest('private')};r.loop.contract.artifacts=[{path:'other-private.txt',sha256:digest('other')}]
    r.loop.verification={status:'UNKNOWN',conditions:[{key:'private.txt',status:'UNKNOWN',reason:'private.txt changed',refs:[]}],refs:[]}
  })
  const current=worker=>workingContext(f.store,f.row(),{worker,budget:1})
  assert.match(current(),/do not run tests/u);assert.match(current(),/Do not edit: other-private\.txt/u)
  const scoped=current(w)
  assert.match(scoped,/Owner permits edits only to: public\.txt/u);assert(!scoped.includes('private.txt'));assert.match(scoped,/Other protected paths/u)
  f.store.change(f.id,'fixture.restrictions','changed',r=>{r.loop.contract.restrictions={readOnly:true}})
  assert.match(current(w),/Owner instruction: read only/u);assert(!current(w).includes('do not run tests'))
})

for(const [path,reader,session,prepared] of [['worker',true,'worker-window',false],['child',false,'child-window',true],['continuation',false,'main-window',true]]){
  test(path+' with only a Host snapshot keeps every leading system message before the refreshed context',async t=>{
    const f=fixture(t),manager=new CognitionManager(f.store,{},{home:f.dir,python:'unused'})
    if(reader)f.store.change(f.id,'fixture.worker','worker',r=>r.workers.push({id:'worker',window:session,goal:r.goal,role:'reader',
      assignment:'Inspect the receipt',start:now(),status:'working',files:[]}))
    const received=[],endpoint={async *stream(req){received.push(req.messages)},async prepareCall(){return {stream:this.stream}}}
    const route=cognitionAdapter(endpoint,manager,f.id,'offline',reader,reader?session:'main-window',()=>'signed-snapshot')
    const systems=['Host policy','Workspace policy'].map(text=>({role:'system',content:[{type:'text',text}]}))
    const snapshot={role:'user',source:{kind:'user'},id:reader?workingMessagePrefix+'worker':'signed-snapshot',content:[{type:'text',text:'OLD_VIEW'}]}
    const messages=[...systems,snapshot]
    const adapter=prepared?await route.prepareCall({}):route
    for await(const _ of adapter.stream({provider:'local',model:'offline',sessionId:session,messages,tools:[]})){}
    assert.equal(received.length,1)
    assert.deepEqual(received[0].map(m=>m.role),['system','system','user','user'])
    assert.deepEqual(received[0].slice(0,2),systems)
    assert.match(received[0][2].content[0].text,/Hippo task contract/u)
    assert.match(received[0][3].content[0].text,/Hippo working context/u)
    assert.ok(!JSON.stringify(received[0]).includes('OLD_VIEW'))
    assert.equal(messages[2],snapshot)
  })
}
test('closed-goal large reads can be fetched by handle; the completed dialogue and all current-step reads remain intact',async t=>{
  const f=fixture(t,'Inspect the first version'),old='first observed file contents '.repeat(48),fresh='CURRENT_READ_SHOULD_STAY'
  const prior={from:'assistant',text:'The two headings are Dawn and Dusk.',time:now()}
  const current={from:'user',text:'Rewrite it with the second heading.',time:now(),delivery:'sent'}
  const completed=job('first.txt'),callId=randomUUID()
  completed.start='2026-01-01T00:00:00.000Z';completed.end='2026-01-01T00:00:01.000Z';completed.resultDigest=digest(old)
  f.store.change(f.id,'fixture.next','next',(r,task)=>{
    task.messages.push(prior,current);r.jobs.push(completed)
    r.loop.history.push({...r.loop.history[0],to:'COMPLETED',goal:1})
    r.goal=2;Object.assign(r.loop.contract,{goal:2,objective:current.text,firstInput:2})
    r.toolOperations=[{id:completed.id,actor:'main',goal:1,phase:'CONFIRMED',effect:'read-only',calls:[{callId}]}]
  })
  const row=f.row(),mgr=new CognitionManager(f.store,{},{home:f.dir,python:'unused'}),tools=['hippo_evidence']
  const user=(id,text)=>({id,role:'user',source:{kind:'user'},content:[{type:'text',text}]})
  const output=(id,text)=>({role:'tool',toolCallId:id,content:[{type:'text',text}]})
  const replies=[user('old','Inspect the first version'),output(callId,old),{role:'assistant',content:[{type:'text',text:prior.text}]},user('new',current.text),output('fresh',fresh)]
  const received=[],endpoint={async *stream(req){received.push(req.messages)}}
  const open=()=>cognitionAdapter(endpoint,mgr,f.id,'offline',false,'session'),route=open(),send=async(messages,adapter=route)=>{
    for await(const _ of adapter.stream({sessionId:'session',messages,tools:tools.map(name=>({name}))})){}
    return received.at(-1)
  }
  const wire=await send(replies)
  assert.match(wire[2].content[0].text,/^J\d+ earlier read/u);assert.equal(wire[3],replies[2]);assert.equal(wire[5],replies[4])
  assert.equal(mgr.closedToolProjection(f.id,replies,[]).size,0)
  // Losing access removes fresh discovery and retrieval, without exposing the original bytes in the replay.
  f.store.trust.save({category:'file',action:'read',risk:'read',path:'first.txt',allowed:false})
  const after=await send([...replies,output('step','NEXT')])
  assert.deepEqual(after.slice(0,wire.length-1),wire.slice(0,-1))
  assert(!JSON.stringify(after).includes(old))
  const reopened=await send([...replies,user('duplicate',current.text)],open())
  assert.deepEqual(reopened.slice(0,wire.length-1),wire.slice(0,-1));await assert.rejects(scopeTool(f)(wire[2].content[0].text.split(' ')[0]))
  const history=workingContext(f.store,row),handle=history.match(/^(T\d+) earlier settled reply$/mu)?.[1]
  assert(handle);const read=scopeTool(f)
  assert(JSON.stringify(await read(handle)).includes('Dawn and Dusk'))
})

test('the immutable request prefix retains all instruction roles, owner turns and native parallel tool pairs',async t=>{
  const f=fixture(t,'Inspect the current entries'),mgr=new CognitionManager(f.store,{ownerMethods:()=>[]},{home:f.dir,python:'unused'})
  const owner=f.row().messages[0].text,user=text=>({role:'user',source:{kind:'user'},content:[{type:'text',text}]})
  const base=['system','developer','system'].map(role=>({role,content:[{type:'text',text:role+' policy'}]}))
  base.push(user(owner))
  const calls=['left','right'].map(id=>({type:'tool-call',id,name:'read',arguments:'{}'}))
  const pair=[{role:'assistant',source:{kind:'model',model:'offline',provider:'fixture'},content:calls},
    ...calls.map(c=>({role:'tool',toolCallId:c.id,content:[{type:'text',text:c.id+' output'}]}))]
  const sent=[],endpoint={async *stream(req){sent.push(req.messages)},async prepareCall(){return {stream:this.stream}}}
  const route=cognitionAdapter(endpoint,mgr,f.id,'offline',false,'session')
  const send=async(messages,prepared)=>{
    const adapter=prepared?await route.prepareCall({}):route
    for await(const _ of adapter.stream({sessionId:'session',messages,tools:[{name:'hippo_evidence'}]})){}
    return sent.at(-1)
  }
  const first=await send(base,false)
  f.store.change(f.id,'fixture.read','settled',r=>r.jobs.push(job('current.txt')))
  const second=await send([...base,...pair],true)
  assert.deepEqual(second.slice(0,first.length-1),first.slice(0,-1));assert.deepEqual(second.slice(-4,-1),pair)
  assert.deepEqual(first.slice(0,3),base.slice(0,3));assert.equal(first.at(-2),base.at(-1))
  assert(first.at(-1).content[0].text.startsWith('Hippo working context'));assert(!first.at(-1).content[0].text.includes('current.txt'))
  assert(second.at(-1).content[0].text.includes('current.txt'))
  const next='Use the second result.'
  f.store.continueProject(f.id,{from:'user',text:next,modelId:'offline',modelLabel:'fixture',delivery:'sent',time:now()})
  f.store.change(f.id,'fixture.start','next owner goal',(_,row)=>startLoop(row,f.dir,'owner'))
  const third=await send([...base,...pair,user(next)],false)
  assert.deepEqual(third.slice(0,second.length-1),second.slice(0,-1))
  assert.equal(third.at(-2).content[0].text,next)
  assert(!JSON.stringify(f.row().messages).includes('quoted Host facts'))
})

test('the native Anthropic manual-thinking adapter retains its signed tool round with live state at the tail',async t=>{
  const f=fixture(t,'Check the receipt'),mgr=new CognitionManager(f.store,{ownerMethods:()=>[]},{home:f.dir,python:'unused'})
  const model='offline',provider='fixture',api='anthropic-messages',reply={role:'assistant',source:{kind:'model',model,provider,replayState:{
    response:{kind:'pi-ai',version:2,api,provider,model,stopReason:'toolUse'},blocks:[{type:'reasoning',thinkingSignature:'current-signature'},{type:'tool-call'}]}},
    content:[{type:'reasoning',text:'checking'},{type:'tool-call',id:'read-id',name:'read',arguments:'{}'}]}
  const result={role:'tool',toolCallId:'read-id',source:{kind:'tool',callId:'read-id'},content:[{type:'text',text:'original result'}]}
  const owner={role:'user',source:{kind:'user'},content:[{type:'text',text:'Check the receipt'}]},messages=[owner,reply,result]
  let sent
  const route=cognitionAdapter({async *stream(req){sent=req}},mgr,f.id,model,false,'session')
  for await(const _ of route.stream({provider,model,sessionId:'session',messages,tools:[]})){}
  assert.equal(sent.messages.at(-1).toolCallId,result.toolCallId);assert.equal(sent.messages.at(-1).content[0],result.content[0])
  assert.match(sent.messages.at(-1).content.at(-1).text,/Hippo working context/u);assert.equal(result.content.length,1)
  const digests=new Map(),pi=toPiContext(sent,undefined,assert.fail,false,digests)
  const checked=bindThinkingToPrefix(pi,api,digests,true,assert.fail).context.messages
  assert.equal(checked.at(-1).role,'toolResult')
  assert.equal(checked.at(-2).content.find(b=>b.type==='thinking')?.thinkingSignature,'current-signature')
})

function navigationWindow(t,reader=false){
  const f=fixture(t,'Inspect the project modules.'),project=join(f.dir,'project'),window=randomUUID()
  const actor=reader?'worker-'+randomUUID():'main',root=reader?randomUUID():window
  const cwd=reader?join(f.dir,'tasks',f.id,'workers',actor,'draft'):project
  mkdirSync(project);mkdirSync(cwd,{recursive:true})
  writeFileSync(join(cwd,'entry.ts'),"import {alpha} from './alpha'\nimport {beta} from './beta'\nexport const result = alpha + beta\n")
  writeFileSync(join(cwd,'alpha.ts'),'export const alpha = 1\n')
  writeFileSync(join(cwd,'beta.ts'),'export const beta = 2\n')
  f.store.change(f.id,'fixture.open','open a registered project window',(rt,task)=>{
    Object.assign(task.compose,{project,toolBinding:'h3'})
    task.childId=root;rt.loop.window=root
    rt.windows.push({id:root,start:now(),reason:'first',cursor:0})
    if(reader)rt.workers.push({id:actor,window,goal:rt.goal,role:'reader',assignment:'Inspect the assigned draft.',
      status:'working',start:now(),files:['entry.ts','alpha.ts','beta.ts']})
    rt.loop.contract.restrictions={protectedPaths:['protected.txt']}
  })
  let step=0,boundary
  const definitions=new Map(),signal=new AbortController().signal
  const agent={session:{id:window,snapshotEvents:()=>[{type:'step/start',data:{turn:1,step}}]}}
  const scope={get:()=>undefined,on:()=>{},emit:()=>{},workingDirectory:{ensure:()=>cwd},
    systemPrompt:{section:()=>{},getSectionOrder:()=>0},
    fs:{resolve:path=>({displayPath:join(cwd,path)}),stat:target=>({type:'file',size:statSync(target.displayPath).size}),
      readText:target=>readFileSync(target.displayPath,'utf8'),processPath:target=>target.displayPath},
    tools:{register:def=>definitions.set(def.name,def),get:name=>definitions.get(name),bindOperations:(_agent,value)=>{boundary=value}}}
  applyReadTool(scope,{limit:50,maxLineLength:1000,maxBytes:4096,streamMinSize:1024*1024})
  const current=()=>reader?f.row().runtime.workers.some(w=>w.id===actor&&w.status==='working'):f.row().childId===window
  const projectTools=new ProjectTools(f.store,{}, {},f.id,cwd,f.dir,window,actor,{current},signal,64000)
  projectTools.install(scope,false)
  projectTools.bind(scope,agent,f.row().runtime.loop.generation)
  const tools=['read','hippo_evidence','hippo_outline','hippo_project_map'].map(name=>projectToolSchema(definitions.get(name),false))
  const model='offline',provider='fixture',source={kind:'model',model,provider}
  const messages=['system','developer','system'].map(role=>({role,content:[{type:'text',text:role+' policy'}]}))
  messages.push({role:'user',id:randomUUID(),source:{kind:'user'},content:[{type:'text',text:f.row().messages[0].text}]})
  const received=[],endpoint={async *stream(req){received.push(req)},async prepareCall(){return {stream:this.stream}}}
  const manager=new CognitionManager(f.store,{ownerMethods:()=>[]},{home:f.dir,python:'unused'})
  const adapter=cognitionAdapter(endpoint,manager,f.id,model,reader,window)
  async function send(options={},prepared=false,binding=adapter){
    const route=prepared?await binding.prepareCall({}):binding
    for await(const _ of route.stream({provider,model,sessionId:window,messages:[...messages],tools,toolChoice:'auto',...options})){}
    return received.at(-1)
  }
  // Drive the registered capability through its H3 lease. The adapter will collect the receipt on its next request.
  async function perform(actions,signed=false,post=(_name,result)=>result){
    step++
    const calls=actions.map(([name,args])=>({type:'tool-call',name,id:randomUUID(),arguments:JSON.stringify(args)}))
    const reasoning={type:'reasoning',text:'Inspect the returned evidence.'}
    const reply=signed?{role:'assistant',source:{...source,replayState:{
      response:{kind:'pi-ai',version:2,api:'anthropic-messages',provider,model,stopReason:'toolUse'},
      blocks:[{type:'reasoning',thinkingSignature:'signed-current-reasoning'},...calls.map(()=>({type:'tool-call'}))]}},
      content:[reasoning,...calls]}:{role:'assistant',source,content:calls}
    messages.push(reply)
    for(const [i,call] of calls.entries()){
      const def=definitions.get(call.name),args=actions[i][1]
      const exec={name:call.name,callId:call.id,rootCallId:call.id,arguments:args,token:{},agent,signal}
      const source=call.name==='read'?'@deepseek-ai/dsh-tool-fs':'hippo'
      const lease=boundary.prepare(exec,def,source)
      lease.policy('allow');lease.admit(def);lease.beforeBody(def)
      const value=await def.execute(args,exec),content=def.output.render(args,value),result={isError:false,value,content}
      lease.returned(result);lease.beforePost(result)
      const visible=post(call.name,result)
      lease.finish(visible)
      messages.push({role:'tool',toolCallId:call.id,source:{kind:'tool',callId:call.id},content:visible.content})
    }
  }
  function settleCheck(){
    f.store.change(f.id,'fixture.check','existing check settled',r=>r.jobs.push({id:'job-'+randomUUID(),name:'pwsh',actor,
      window,goal:r.goal,label:'node --test',command:'node --test',start:now(),end:now(),status:'succeeded'}))
  }
  const parent=reader?cognitionAdapter(endpoint,manager,f.id,model,false,root):adapter
  const sendParent=()=>send({sessionId:root,messages:messages.slice(0,4)},false,parent)
  return {...f,window,definitions,tools,messages,send,perform,manager,settleCheck,sendParent}
}

const bytes=value=>Buffer.from(JSON.stringify(value),'utf8')
const mapAndRead=[['hippo_project_map',{seeds:['entry.ts']}],['read',{file_path:'entry.ts',limit:1}]]
const reread=[['read',{file_path:'entry.ts',limit:1}]]
function observationAtTail(request,kind){
  const pattern=/\[Hippo Obs · (?:CONVERGENCE|PIVOT)\]/gu
  assert.doesNotMatch(JSON.stringify(request.messages.slice(0,-1)),pattern)
  const state=request.messages.at(-1).content.at(-1).text,advisories=state.split('\n').filter(line=>line.match(pattern))
  assert.equal(advisories.length,kind?1:0)
  if(kind){assert(advisories[0].startsWith('[Hippo Obs · '+kind+']'));assert(Buffer.byteLength(advisories[0])<=260)}
  return state
}

test('prefix-invariance-across-navigation-and-obs-nudges',async t=>{
  const f=navigationWindow(t),wire=[await f.send()]
  assert.doesNotMatch(JSON.stringify(wire[0].messages),/entry\.ts|alpha\.ts|beta\.ts|\[Hippo Obs/u)
  await f.perform(mapAndRead)
  wire.push(await f.send({},true))
  await f.perform(reread)
  wire.push(await f.send())
  const pivot=observationAtTail(wire[2],'PIVOT').split('\n').find(line=>line.startsWith('[Hippo Obs'))
  assert(pivot.includes('alpha.ts')&&pivot.includes('beta.ts')&&!pivot.includes('entry.ts'))
  assert.deepEqual(bytes(await f.send({},true)),bytes(wire[2]),'retry sends the same decision and prefix')
  observationAtTail(await f.send({sessionId:'unregistered-child'}))
  observationAtTail(await f.send({purpose:'auxiliary'}))
  await f.perform([['read',{file_path:'alpha.ts'}]])
  // A newly settled check is positive evidence. Convergence is eligible on the following quiet read.
  f.settleCheck()
  wire.push(await f.send({},true))
  await f.perform(reread)
  wire.push(await f.send())
  const first=prefixCacheFingerprint(wire[0])
  for(const [i,req] of wire.entries()){
    const fp=prefixCacheFingerprint(req)
    for(const key of ['instructionsDigest','staticHeaderDigest','toolsOrderDigest','toolChoiceDigest'])assert.equal(fp[key],first[key],key)
    assert.equal(fp.historyPrefixDigest,digest(bytes(req.messages.slice(0,-1))))
    if(i){
      const previous=wire[i-1].messages
      assert.deepEqual(bytes(req.messages.slice(0,previous.length-1)),bytes(previous.slice(0,-1)))
    }
    assert.deepEqual(bytes(req.messages.slice(0,3)),bytes(f.messages.slice(0,3)))
    assert.doesNotMatch(req.messages[3].content[0].text,/entry\.ts|alpha\.ts|beta\.ts|\[Hippo Obs/u)
    assert.match(observationAtTail(req,[undefined,undefined,'PIVOT',undefined,'CONVERGENCE'][i]),/Do not edit: protected\.txt/u)
  }
  assert.doesNotMatch(JSON.stringify(f.messages),/Hippo working context|\[Hippo Obs/u)
  assert(f.row().runtime.toolOperations.every(op=>op.phase==='CONFIRMED'&&op.effect==='read-only'))
  assert.match(observationAtTail(wire.at(-1),'CONVERGENCE'),/\b1 checks?\b/u)
})

test('prefix-tools-and-tool-choice-pass-through-immutable',async t=>{
  const f=navigationWindow(t)
  function freeze(value){
    if(value&&typeof value==='object'&&!Object.isFrozen(value)){Object.values(value).forEach(freeze);Object.freeze(value)}
    return value
  }
  const tools=freeze(f.tools),choice=freeze({type:'function',function:{name:'hippo_outline'}})
  const snapshot=bytes(tools),first=await f.send({tools,toolChoice:choice}),retry=await f.send({tools,toolChoice:choice},true)
  for(const request of [first,retry]){
    assert.equal(request.tools,tools);assert.equal(request.toolChoice,choice)
    assert.deepEqual(request.tools.map(tool=>tool.name),['read','hippo_evidence','hippo_outline','hippo_project_map'])
    for(const tool of request.tools)assert.equal(tool.parameters,f.definitions.get(tool.name).parameters)
    assert.deepEqual(bytes(request.tools),snapshot)
  }
  const original=prefixCacheFingerprint(first),copy=structuredClone(first)
  for(const tool of copy.tools){
    tool.parameters=Object.fromEntries(Object.entries(tool.parameters).reverse())
    tool.parameters.properties=Object.fromEntries(Object.entries(tool.parameters.properties).reverse())
  }
  assert.deepEqual(prefixCacheFingerprint(copy),original)
  const fp=overrides=>prefixCacheFingerprint({...first,...overrides})
  assert.notEqual(fp({system:'additional policy'}).instructionsDigest,original.instructionsDigest)
  const header=structuredClone(first.messages);header[3].content[0].text+=' Contract amendment.'
  assert.notEqual(fp({messages:header}).staticHeaderDigest,original.staticHeaderDigest)
  const owner=structuredClone(first.messages);owner.at(-2).content[0].text+=' A new requirement.'
  assert.notEqual(fp({messages:owner}).historyPrefixDigest,original.historyPrefixDigest)
  const tail=structuredClone(first.messages);tail.at(-1).content[0].text+='\nA new live fact.'
  assert.equal(fp({messages:tail}).historyPrefixDigest,original.historyPrefixDigest)
  assert.notEqual(fp({tools:[...tools].reverse()}).toolsOrderDigest,original.toolsOrderDigest)
  copy.tools[0].parameters.properties.file_path.type='number'
  assert.notEqual(prefixCacheFingerprint(copy).toolsOrderDigest,original.toolsOrderDigest)
  assert.notEqual(fp({toolChoice:'auto'}).toolChoiceDigest,original.toolChoiceDigest)
  const snake=freeze({function:{name:'hippo_outline'},type:'function'})
  const aliases=await f.send({toolChoice:undefined,tool_choice:snake},true)
  assert.equal(aliases.tool_choice,snake);assert.equal(prefixCacheFingerprint(aliases).toolChoiceDigest,original.toolChoiceDigest)
})

test('anthropic-signed-thinking-with-tail-observation-advisory',async t=>{
  const f=navigationWindow(t)
  await f.send()
  await f.perform(mapAndRead);await f.send()
  await f.perform(reread,true)
  const original=structuredClone(f.messages),signed=f.messages.at(-2),result=f.messages.at(-1)
  const request=await f.send({},true),tool=request.messages.at(-1)
  observationAtTail(request,'PIVOT')
  assert.equal(request.messages.at(-2),signed)
  assert.equal(tool.role,'tool');assert.equal(tool.toolCallId,result.toolCallId);assert.equal(tool.source,result.source)
  assert.deepEqual(bytes(tool.content.slice(0,-1)),bytes(result.content))
  assert.deepEqual(bytes(f.messages),bytes(original))
  const prefix=[...request.messages.slice(0,-1),result],before=prefixCacheFingerprint(request)
  assert.equal(before.historyPrefixDigest,digest(bytes(prefix)))
  const changed={...tool,content:[{type:'text',text:'a different original read'},tool.content.at(-1)]}
  assert.notEqual(prefixCacheFingerprint({...request,messages:[...prefix.slice(0,-1),changed]}).historyPrefixDigest,before.historyPrefixDigest)
  const digests=new Map(),pi=toPiContext(request,undefined,assert.fail,true,digests)
  const checked=bindThinkingToPrefix(pi,'anthropic-messages',digests,true,assert.fail).context.messages
  assert.equal(checked.at(-1).role,'toolResult');assert.equal(checked.at(-1).toolCallId,result.toolCallId)
  assert.match(checked.at(-1).content.at(-1).text,/\[Hippo Obs · PIVOT\]/u)
  assert.equal(checked.at(-2).content.find(b=>b.type==='thinking').thinkingSignature,'signed-current-reasoning')
  f.settleCheck()
  const refreshed=await f.send()
  observationAtTail(refreshed)
  assert.deepEqual(prefixCacheFingerprint(refreshed),before,'a new check alone clears the advisory in the same signed round')
})

test('observation advisories precede other optional notes and yield to all mandatory conditions',async t=>{
  const f=navigationWindow(t)
  f.manager.forModel=async()=>({workflow:'direct',references:Array.from({length:40},(_,i)=>({
    kind:'method',title:'optional '+i,version:'1',summary:'optional context '.repeat(18)}))})
  await f.send()
  await f.perform(mapAndRead);await f.send()
  await f.perform(reread)
  const state=observationAtTail(await f.send(),'PIVOT')
  assert(state.includes('index entries omitted')&&state.includes('Selected method optional 0'))
  assert(state.indexOf('[Hippo Obs')<state.indexOf('Selected method'))
  f.store.change(f.id,'fixture.pressure','mandatory conditions exceed the optional budget',rt=>{
    rt.loop.verification={status:'UNKNOWN',refs:[],conditions:[{key:'owner-check',status:'UNKNOWN',
      reason:'verify '.repeat(650)+'required final clause',refs:[]}]}
  })
  const mandatory=observationAtTail(await f.send())
  assert.match(mandatory,/required final clause/u);assert.match(mandatory,/Size target exceeded/u)
})

test('only a live assigned worker receives observations from its own draft',async t=>{
  const f=navigationWindow(t,true)
  await f.send()
  await f.perform(mapAndRead);await f.send()
  await f.perform(reread)
  observationAtTail(await f.send(),'PIVOT')
  observationAtTail(await f.send({sessionId:'native-child'}))
  observationAtTail(await f.sendParent())
  f.store.change(f.id,'fixture.retired','retire worker',r=>{r.workers[0].status='returned'})
  observationAtTail(await f.send())
})

test('a map suppressed before its final H3 receipt cannot establish a Tier-A frontier',async t=>{
  const f=navigationWindow(t)
  await f.send()
  await f.perform(mapAndRead,false,(name,result)=>name==='hippo_project_map'
    ?{...result,content:[{type:'text',text:'Result withheld.'}]}:result)
  observationAtTail(await f.send())
  await f.perform([['read',{file_path:'alpha.ts',limit:1}]])
  observationAtTail(await f.send())
  await f.perform(reread)
  observationAtTail(await f.send())
  await f.perform([mapAndRead[0]])
  observationAtTail(await f.send(),'CONVERGENCE')
})
