import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {createServer} from 'node:http'
import test from 'node:test'
import {cognitionAdapter} from './cognition-adapter.ts'
import {digest} from './continuity.ts'
import {localCompletion} from './model-local.ts'
import {withWire} from './model-meter.ts'
import {desktopRequestBytes} from './model-route.ts'
import {NativeModels} from './native-models.ts'
import {WindowRuntimeContext} from './observation-controller.ts'
import {ProjectModel} from './project-model.ts'
import {ProjectTools} from './project-tools.ts'
import {generationEndpoint,observeProviderStream,serializedRequest} from './provider-wire.ts'
import {RequestAdmission,localWire} from './request-admission.ts'
import {Store,composerAgentId} from './state.ts'
import {markSdkUsage,usageBucketProvenance,WindowWireHistory} from './wire-telemetry.ts'

const traffic=()=>({sent:0,received:0,measured:false})
const wireBody=(protocol,body)=>({protocol,read:()=>body})
const chat=(text='业务字段私有💠')=>({model:'offline',messages:[{role:'user',content:text}],tools:[],max_tokens:8,stream:false})
const rawReceipt=()=>({model:'offline',usage:{prompt_tokens:16,completion_tokens:3,prompt_tokens_details:{cached_tokens:0},
  completion_tokens_details:{reasoning_tokens:0}}})
function fixture(t,port=32055) {
  const store=new Store(':memory:',100,'h1','h2','h3'),window=randomUUID()
  t.after(()=>store.close())
  const task=store.submit(composerAgentId,'Offline measurement',[],randomUUID(),200,[],{native:true,prompt:'local fixture',parentId:null,
    modelId:'local:'+port+':offline',modelLabel:'offline'})
  const context=new WindowRuntimeContext(window,1)
  t.after(()=>context.close())
  store.change(task.id,'fixture.window','ready',r=>r.windows.push({id:window,start:new Date().toISOString(),reason:'recovery',goal:r.goal,generation:1,cursor:0}))
  const identity={taskId:task.id,agentId:task.agentId,taskOwnerAgentId:task.agentId,windowId:window,generation:1,
    actor:'main',sessionId:window,turn:1,step:1,iteration:1}
  const controller=new AbortController()
  let mono=800
  const history=new WindowWireHistory(()=>mono)
  history.bindRevocation(controller.signal);history.markActivated()
  const gate=(body,config={},identityOverride={})=>{
    const g=new RequestAdmission({store,taskId:task.id,identity:{...identity,...identityOverride},
      model:'local:'+port+':offline',current:()=>true,capacity:65536,signal:controller.signal,effort:null,wireHistory:history,...config},body)
    g.prepare();return g
  }
  const local=b=>localWire(port,Buffer.from(JSON.stringify(b)))
  const charges=()=>store.task(task.id).runtime.charges
  const send=(b,observed=wireBody('local-chat',b),withGate=gate(b),receipt=rawReceipt())=>{
    const wire=local(b),permit=withGate.admit(wire)
    permit.dispatch(wire,observed)
    withGate.complete(receipt,traffic())
    return charges().find(c=>c.id===permit.id)
  }
  return {identity,window,store,task,context,controller,history,gate,local,charges,send,advance:n=>{mono+=n}}
}
const jsonBytes=value=>Buffer.byteLength(JSON.stringify(value))

test('real cognition, ProjectModel and loopback transport report the final message LCP, actual reasoning and projected reads',async t=>{
  const received=[],server=createServer(async(req,res)=>{
    const chunks=[]
    for await(const part of req)chunks.push(part)
    received.push(JSON.parse(Buffer.concat(chunks)))
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({...rawReceipt(),choices:[
      {finish_reason:'stop',message:{role:'assistant',content:'done'}}]}))
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const port=server.address().port,f=fixture(t,port)
  const complete=localCompletion({port,model:'offline',textOnly:false},'project')
  const measured=async(body,signal,id)=>{
    const gate=f.gate(body,{},id===f.window?{}:{actor:'native:'+id,sessionId:id}),bytes=traffic()
    const result=await withWire(bytes,()=>complete(body,signal,id,gate))
    gate.complete(result,bytes);return result
  }
  const native=new ProjectModel('offline',measured)
  const messages=[{role:'system',content:[{type:'text',text:'rules'}]},
    {role:'assistant',source:{kind:'model',provider:'local',model:'offline',replayState:{}},
      content:[{type:'reasoning',text:'signed secret'},{type:'tool-call',id:'private-call',name:'read',arguments:'{}'}]},
    {role:'tool',toolCallId:'private-call',content:[{type:'text',text:'secret-project-path'}]}]
  let state='Hippo working context · 本轮💠'
  const manager={assertOutgoingAttachments(){},wireScope(){return {goal:1,last:-1,switched:false}},
    closedToolProjection(){return new Map([[2,{call:'private-call',digest:digest('secret-project-path'),label:'closed read'}]])},
    async modelNote(){return {header:'Hippo task contract · unchanged',state}}}
  const adapter=cognitionAdapter(native,manager,f.task.id,'offline',false,f.window)
  const run=async(overrides={})=>{for await(const _ of adapter.stream({model:'offline',provider:'local',messages,tools:[],
    maxTokens:8,sessionId:f.window,...overrides})){}}
  await run({purpose:'compaction'});await run({sessionId:'child'})
  f.advance(0);await run()
  const first=f.charges().at(-1),a=first.attempt.prefixTelemetry
  assert.equal(f.charges()[0].attempt.auxiliary,true)
  assert(f.charges().slice(0,2).every(c=>c.windowSeq===undefined&&c.attempt.prefixTelemetry===undefined))
  assert.equal(first.phase,'restore');assert.equal(first.windowSeq,1);assert.equal(first.firstRequestSinceOpenMs,0)
  assert.equal(a.wireMessagesBytes,jsonBytes([null,received[2].messages]));assert.equal(a.wireToolsBytes,2)
  assert.equal(a.logical.projectedClosedReads,1);assert.equal(a.logical.replayedReasoningBytes,0)
  assert.equal(a.logical.dynamicTailBytes,Buffer.byteLength('\n'+state));assert.equal(a.wireMessagesLcpBytes,undefined)
  assert(!JSON.stringify(received[2]).includes('signed secret'))
  assert.deepEqual(first.attempt.receipt.usageProvenance,{cached:'explicit',cacheWrite:'missing',cacheWrite30m:'missing',cacheWrite12h:'missing',reasoning:'explicit'})
  assert.deepEqual(first.usageProvenance,first.attempt.receipt.usageProvenance)
  state='Hippo working context · 本轮💡'
  f.advance(9);await run()
  const second=f.charges().at(-1),b=second.attempt.prefixTelemetry
  const prev=Buffer.from(JSON.stringify([null,received[2].messages])),next=Buffer.from(JSON.stringify([null,received[3].messages]))
  let expected=0
  while(expected<Math.min(prev.length,next.length)&&prev[expected]===next[expected])expected++
  assert.equal(b.wireMessagesLcpBytes,expected);assert.equal(b.wireLcpRatio,expected/next.length)
  assert.equal(b.prevAttemptId,first.id);assert.equal(b.idleGapMs,9);assert.equal(b.sameToolsOrder,true)
  assert.equal(b.logical.sameInstructions,true);assert.equal(b.logical.sameStaticHeader,true);assert.equal(b.logical.sameHistoryPrefix,true)
  assert.equal(second.windowSeq,2);assert.equal(second.firstRequestSinceOpenMs,undefined)
  t.diagnostic(JSON.stringify({protocol:'local-chat',physicalMain:2,comparisons:1,prefixJsonBytes:[jsonBytes(a),jsonBytes(b)],
    messageBytes:b.wireMessagesBytes,lcpBytes:b.wireMessagesLcpBytes,idleGapMs:b.idleGapMs}))
  for(const c of f.charges().slice(2)){
    assert(jsonBytes(c.attempt.prefixTelemetry)<=1024)
    assert.doesNotMatch(JSON.stringify(c.attempt.prefixTelemetry),/secret|contract ·|private-call|127\.0|messagesSha256/u)
  }
})

test('failed permits leave the predecessor intact; retries, route switches, opaque bodies, and revocation follow dispatch order',t=>{
  const f=fixture(t),b=chat()
  const first=f.send(b)
  const refused=f.gate(b),bad=f.local(b),permit=refused.admit(bad)
  assert.throws(()=>permit.dispatch({...bad,sha256:'0'.repeat(64)},wireBody('local-chat',b)),e=>e.code==='WIRE_MISMATCH')
  const rejected=f.gate(b),wire=f.local(b),attempt=rejected.admit(wire)
  attempt.dispatch(wire,wireBody('local-chat',b))
  rejected.fail(Object.assign(Error('LOCAL_MODEL_HTTP_429'),{code:'LOCAL_MODEL_HTTP_429'}))
  const retry=f.send(b,wireBody('local-chat',b),rejected)
  assert.equal(f.charges()[1].attempt.prefixTelemetry.prevAttemptId,first.id)
  assert.equal(retry.windowSeq,3);assert.equal(retry.attempt.prefixTelemetry.prevAttemptId,attempt.id)
  assert.equal(retry.attempt.prefixTelemetry.wireLcpRatio,1);assert.equal(retry.attempt.prefixTelemetry.idleGapMs,0)
  // Two parallel prepared calls can dispatch in reverse order.
  const later=f.gate(b),earlier=f.gate(b),lp=later.admit(wire),ep=earlier.admit(wire)
  ep.dispatch(wire,wireBody('local-chat',b));earlier.complete(rawReceipt(),traffic())
  lp.dispatch(wire,wireBody('local-chat',b));later.complete(rawReceipt(),traffic())
  assert.equal(f.charges().find(c=>c.id===lp.id).attempt.prefixTelemetry.prevAttemptId,ep.id)
  const opaque=f.send(b,{protocol:'local-chat',read(){throw Error('diagnostics unavailable')}})
  assert.deepEqual(opaque.attempt.prefixTelemetry,{schemaVersion:1,protocol:'local-chat'})
  assert.equal(f.history.retainedMessageBytes,0)
  assert.equal(f.send(b).attempt.prefixTelemetry.prevAttemptId,undefined)
  const wrong=f.send(b,wireBody('local-chat',chat('not sent')))
  assert.equal(wrong.attempt.prefixTelemetry.wireMessagesBytes,undefined)
  assert.equal(f.history.retainedMessageBytes,0)
  const previous=f.send(b)
  const cloud={...b,model:'gpt-6.1-terra'},cg=f.gate(cloud,{model:cloud.model})
  const cloudWire={...wire,provider:'https://api.openai.com/v1/responses',model:cloud.model}
  cg.admit(cloudWire).dispatch(cloudWire)
  cg.complete({...rawReceipt(),model:cloud.model},traffic())
  assert.deepEqual(f.charges().at(-1).attempt.prefixTelemetry,{schemaVersion:1,protocol:'openai-responses'})
  const next=f.send(b)
  assert.equal(next.windowSeq,previous.windowSeq+2);assert.equal(next.attempt.prefixTelemetry.prevAttemptId,undefined)
  assert(f.history.retainedMessageBytes>0)
  f.controller.abort();assert.equal(f.history.retainedMessageBytes,0)
})

test('validated native sections include system and signed replay; actual route, header mode, model and protocol control comparability',t=>{
  const f=fixture(t),api='anthropic-messages',url=generationEndpoint(api,'http://127.0.0.1:32053','offline')
  const thinking={type:'thinking',thinking:'机密',signature:'secret-signature'}
  const body={model:'offline',stream:true,max_tokens:8,system:[{type:'text',text:'system'}],
    messages:[{role:'assistant',content:[thinking]}],tools:[{name:'A'},{name:'B'}]}
  const send=(endpoint=url,b=body,beta=false)=>{
    const wire=serializedRequest(api,endpoint,'offline',Buffer.from(JSON.stringify(b)))
    const g=f.gate(chat(),{model:'dsh:provider:offline',chatEndpoint:endpoint.href,protocol:api})
    const permit=g.admit(wire);permit.dispatch(wire,{...wireBody(api,b),beta})
    g.complete(rawReceipt(),traffic())
    return f.charges().at(-1).attempt.prefixTelemetry
  }
  const a=send(),b=send(url,{...body,tools:body.tools.toReversed()})
  assert.equal(a.logical.replayedReasoningBytes,jsonBytes(thinking));assert.equal(a.wireMessagesBytes,jsonBytes([body.system,body.messages]))
  assert.equal(b.wireMessagesLcpBytes,a.wireMessagesBytes);assert.equal(b.sameToolsOrder,false)
  assert.equal(send(url,body,true).prevAttemptId,undefined)
  const alt=generationEndpoint(api,'http://127.0.0.1:32054','offline')
  assert.equal(send(alt).prevAttemptId,undefined);assert.equal(send(url).prevAttemptId,undefined)
  const hist=f.history,w=serializedRequest(api,url,'offline',Buffer.from(JSON.stringify(body)))
  const stages=(wire,protocol,source)=>{const s=hist.stage([],f.window,randomUUID(),wire,protocol,source,undefined);s.commit();return s.telemetry}
  assert.equal(stages({...w,model:'new'},api,body).prevAttemptId,undefined)
  assert.equal(stages({...w,model:'new'},'openai-completions',body).prevAttemptId,undefined)
  assert.equal(stages({...w,bytes:desktopRequestBytes+1},api,body).wireMessagesBytes,undefined)
  assert.equal(hist.retainedMessageBytes,0)
  const actual=f.context.wireHistory
  actual.stage([],f.window,randomUUID(),w,api,body,undefined).commit()
  assert(actual.retainedMessageBytes>0);f.context.close();assert.equal(actual.retainedMessageBytes,0)
})

test('raw SSE, partial receipts and old SDK counters distinguish explicit zero, missing and defaulted fields',async t=>{
  const f=fixture(t),b=chat(),rows=[
    {id:'opaque',model:'offline',choices:[{index:0,delta:{tool_calls:[{index:0,id:'native-id',function:{name:'read',arguments:'private'}}]},finish_reason:'tool_calls'}]},
    {id:'opaque',model:'offline',choices:[],usage:{prompt_tokens:20,completion_tokens:8,
      prompt_tokens_details:{cached_tokens:0,cache_write_tokens:3,cache_write_tokens_details:{ttl_30m_tokens:0,ttl_12h_tokens:3}},
      completion_tokens_details:{reasoning_tokens:0}}}]
  const wire=f.local(b),g=f.gate(b)
  g.admit(wire).dispatch(wire,wireBody('local-chat',b))
  const payload=rows.map(v=>'data: '+JSON.stringify(v)+'\n\n').join('')+'data: [DONE]\n\n'
  await observeProviderStream(new Response(payload),'openai-completions',g,traffic()).text()
  const c=f.charges().at(-1)
  assert.deepEqual(c.usageProvenance,{cached:'explicit',cacheWrite:'explicit',cacheWrite30m:'explicit',cacheWrite12h:'explicit',reasoning:'explicit'})
  assert.equal(c.cacheWrite30m,0);assert.equal(c.reasoningTokens,0);assert.equal(c.attempt.recoveryCalls.length,1)
  assert(!JSON.stringify(c.attempt.recoveryCalls).includes('native-id'));assert.equal(c.attempt.recoveryCallsComplete,true)
  const partial=f.send(b,wireBody('local-chat',b),f.gate(b),{usage:{completion_tokens:2,prompt_tokens_details:{cached_tokens:0}}})
  assert.equal(partial.attempt.usageStatus,'unknown');assert.equal(partial.cached,0)
  assert.equal(partial.usageProvenance.cached,'explicit');assert.equal(partial.usageProvenance.reasoning,'missing')
  const sdk=markSdkUsage({prompt_tokens:10,completion_tokens:1,prompt_tokens_details:{cached_tokens:0}},0,0)
  assert.equal(usageBucketProvenance(sdk).cached,'sdk-default');assert.equal(usageBucketProvenance(sdk).cacheWrite,'sdk-default')
  assert.equal(usageBucketProvenance(undefined).cached,'missing')
  const legacy=f.send(b,wireBody('local-chat',b),f.gate(b),{usage:sdk})
  assert.equal(legacy.usageProvenance.cached,'sdk-default')
})

test('native SDK aggregation through the legacy ProjectTools meter keeps defaulted and absent buckets distinct',async t=>{
  const f=fixture(t),m='dsh:private:offline'
  const tools=new ProjectTools(f.store,{}, {},f.task.id,'.','.',f.window,'main',{current:()=>true,inference(){}},f.controller.signal,16384)
  // A profile row supplies the catalog without creating a cache file or performing discovery.
  const sdk={llm:{listProviders:()=>[{id:'private',name:'fixture'}],async *stream(){
    yield {type:'usage',usage:{inputTokens:8,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:1}}
    yield {type:'finish',reason:{kind:'stop'}}
  }}}
  const settings={list:async()=>({rows:[{id:'private',name:'fixture',api:'anthropic-messages',models:[{id:'offline'}]}]})}
  const models=new NativeModels(sdk,'.',settings)
  await models.list(false)
  const adapter=models.adapter(m,c=>tools.exchange(c))
  for await(const _ of adapter.stream({provider:'private',model:'offline',messages:[],sessionId:f.window,maxTokens:8})){}
  const c=f.charges().at(-1)
  assert.equal(c.goal,1);assert.equal(c.input,8);assert.equal(c.output,1);assert.equal(c.cached,0)
  assert.deepEqual(c.usageProvenance,{cached:'sdk-default',cacheWrite:'sdk-default',cacheWrite30m:'missing',cacheWrite12h:'missing',reasoning:'missing'})
  assert.equal(c.windowSeq,undefined)
})

test('SSE proofs bind actual Messages and Responses IDs; Gemini synthesized IDs and truncated results stay unresolved',async()=>{
  async function parse(api,rows) {
    let result
    const gate={complete:(raw,_traffic,calls)=>{result={usage:usageBucketProvenance(raw.usage),calls}},partialUsage(){}}
    await observeProviderStream(new Response(rows.map(x=>'data: '+JSON.stringify(x)+'\n\n').join('')),api,gate,traffic()).text()
    return result
  }
  const r=await parse('openai-responses',[{type:'response.completed',response:{id:'r',model:'offline',
    output:[{type:'function_call',id:'item-id',call_id:'call-id',name:'read'}],usage:{input_tokens:12,output_tokens:2,input_tokens_details:{cached_tokens:0}}}}])
  assert.equal(r.calls.complete,true);assert.equal(r.calls.calls.length,1);assert.equal(r.usage.cached,'explicit')
  const a=await parse('anthropic-messages',[{type:'message_start',message:{usage:{input_tokens:12,cache_read_input_tokens:0,cache_creation_input_tokens:0}}},
    {type:'content_block_start',index:0,content_block:{id:'tool-use-id',name:'hippo_evidence',type:'tool_use'}},
    {type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:2}},{type:'message_stop'}])
  assert.equal(a.calls.complete,true);assert.equal(a.calls.calls.length,1);assert.equal(a.usage.cacheWrite,'explicit')
  assert.equal(a.usage.cacheWrite30m,'missing');assert.equal(a.usage.reasoning,'missing')
  const gem=await parse('google-generative-ai',[{usageMetadata:{promptTokenCount:12,totalTokenCount:14,thoughtsTokenCount:0},
    candidates:[{content:{parts:[{functionCall:{name:'read',args:{}}}]},finishReason:'STOP'}]}])
  assert.deepEqual(gem.calls,{calls:[],complete:false});assert.equal(gem.usage.reasoning,'explicit');assert.equal(gem.usage.cached,'missing')
  const truncated=await parse('openai-completions',[{choices:[{index:0,delta:{tool_calls:[{index:0,id:'id',function:{name:'read'}}]},finish_reason:'length'}]}])
  assert.deepEqual(truncated.calls,{calls:[],complete:false})
})

test('a rolled-back dispatch cannot consume an ordinal or replace an anchor; old same-window history bounds what a resume can prove',t=>{
  const f=fixture(t),b=chat(),first=f.send(b),w=f.local(b),g=f.gate(b),permit=g.admit(w)
  const change=f.store.change.bind(f.store)
  f.store.change=(id,type,detail,fn)=>change(id,type,detail,(rt,row)=>{
    fn(rt,row)
    if(type==='model.dispatched')throw Error('fixture rejected commit')
  })
  assert.throws(()=>permit.dispatch(w,wireBody('local-chat',b)),/fixture rejected commit/u)
  f.store.change=change
  const second=f.send(b)
  assert.equal(second.windowSeq,2);assert.equal(second.attempt.prefixTelemetry.prevAttemptId,first.id)
  const reopened=new WindowWireHistory(()=>1000)
  reopened.markActivated()
  const third=f.send(b,wireBody('local-chat',b),f.gate(b,{wireHistory:reopened},{generation:2}))
  assert.equal(third.windowSeq,3);assert.equal(third.firstRequestSinceOpenMs,undefined);assert.equal(third.attempt.prefixTelemetry.prevAttemptId,undefined)
  f.store.change(f.task.id,'fixture.legacy','legacy charge',r=>r.charges.unshift({id:randomUUID(),window:f.window,actor:'main',model:'offline',state:'observed'}))
  const legacy=f.send(b,wireBody('local-chat',b),f.gate(b,{wireHistory:new WindowWireHistory()},{generation:3}))
  assert.equal(legacy.windowSeq,undefined);assert.equal(legacy.firstRequestSinceOpenMs,undefined)
})
