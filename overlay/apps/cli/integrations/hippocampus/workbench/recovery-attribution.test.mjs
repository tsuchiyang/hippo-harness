import assert from 'node:assert/strict'
import test from 'node:test'
import {recoveryCallProof,recoveryWireResults,recoveryResponseCalls,attributedWireResults,recoveryAttributions,knownRecoveryCharges} from './recovery-attribution.ts'

function setup(){
  const id='fixture-call',proof=recoveryCallProof(id,'read'),bytes=Buffer.byteLength('结果')
  const charge=(seq,step)=>({id:'a'+seq,window:'w',actor:'main',goal:2,windowSeq:seq,phase:seq===1?'restore':'execution',state:'observed',
    attempt:{sessionId:'w',actor:'main',windowId:'w',generation:2,turn:1,step,stage:'settled',recoveryCallsComplete:true,recoveryResultsComplete:true}})
  const first=charge(1,1),next=charge(2,2)
  first.attempt.recoveryCalls=[proof];next.attempt.recoveryResults=[{callHash:proof.callHash,bytes}]
  const op={id:'job',name:'read',capability:'file.read',goal:2,actor:'main',phase:'CONFIRMED',
    calls:[{window:'w',session:'w',generation:2,turn:1,step:1,callId:id}]}
  return {rt:{goal:2,charges:[first,next],toolOperations:[op]},id,proof,first,next,op,charge,bytes}
}
test('a recovery read is linked by the originating physical reply and first verifiable result carrier',()=>{
  const f=setup()
  assert.deepEqual(recoveryAttributions(f.rt),[{window:'w',generation:2,operation:'job',producer:'a1',consumer:'a2',bytes:f.bytes}])
  assert.deepEqual([...knownRecoveryCharges(f.rt)],['a1'])
  const raw={messages:[{role:'tool',tool_call_id:f.id,content:'结果'},{role:'tool',tool_call_id:'outside',content:'private sample'}]}
  assert.deepEqual(attributedWireResults(f.rt,f.first.attempt,'openai-completions',raw),
    {complete:true,results:[{callHash:f.proof.callHash,bytes:f.bytes}]})
  f.rt.toolOperations[0].goal=1
  assert.deepEqual(attributedWireResults(f.rt,f.first.attempt,'openai-completions',raw).results,[])
})
test('ambiguous retries, a missing intermediate wire, a changed goal and mixed steps never invent recovery attribution',()=>{
  const f=setup(),retry=f.charge(2,1)
  f.next.windowSeq=3;f.rt.charges.splice(1,0,retry)
  retry.attempt.recoveryCalls=[f.proof]
  assert.equal(recoveryAttributions(f.rt)[0].producer,undefined)
  retry.attempt.recoveryCalls=[];retry.attempt.recoveryResultsComplete=false
  assert.equal(recoveryAttributions(f.rt)[0].producer,'a1')
  assert.equal(recoveryAttributions(f.rt)[0].consumer,undefined)
  retry.attempt.recoveryResultsComplete=true;f.next.goal=3
  assert.equal(recoveryAttributions(f.rt)[0].consumer,undefined)
  f.rt.toolOperations.push({...f.op,id:'edit',name:'edit',capability:'file.edit'})
  assert.deepEqual(recoveryAttributions(f.rt),[])
})
test('protocol identities, missing result IDs and incomplete outputs maintain evidence boundaries',()=>{
  const call='r',item='item',out=recoveryWireResults('openai-responses',{input:[
    {type:'function_call',call_id:call,id:item},{type:'function_call_output',call_id:call,output:'hi'}]})
  assert.deepEqual(out,{complete:true,results:[{callHash:recoveryCallProof(call+'|'+item,'read').callHash,bytes:2}]})
  assert.equal(recoveryWireResults('openai-responses',{input:[{type:'function_call_output',call_id:call,output:'hi'}]}).complete,false)
  assert.equal(recoveryWireResults('google-generative-ai',{contents:[{parts:[{functionResponse:{name:'read',response:{}}}]}]}).complete,false)
  assert.deepEqual(recoveryWireResults('anthropic-messages',{messages:[{role:'user',content:[{type:'tool_result',tool_use_id:call,content:'hi'}]}]}).results,
    [{callHash:recoveryCallProof(call,'read').callHash,bytes:2}])
  assert.deepEqual(recoveryResponseCalls({choices:[{finish_reason:'length',message:{tool_calls:[{id:call,function:{name:'read'}}]}}]}),[])
  assert.deepEqual(recoveryResponseCalls({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id:call,function:{name:'read',arguments:'private'}}]}}]}),[recoveryCallProof(call,'read')])
})

test('two matching call identities on one physical response share a producer but have an ambiguous result',()=>{
  const f=setup(),other='next-call',second=recoveryCallProof(other,'read')
  f.op.calls.push({...f.op.calls[0],callId:other})
  f.first.attempt.recoveryCalls.push(second)
  f.next.attempt.recoveryResults.push({callHash:second.callHash,bytes:200})
  const [row]=recoveryAttributions(f.rt)
  assert.equal(row.producer,f.first.id)
  assert.equal(row.consumer,undefined)
  assert.equal(row.bytes,undefined)
})

test('a result identity reused in two physical replies cannot attribute the same bytes to two reads',()=>{
  const f=setup(),third=f.charge(3,3)
  f.next.attempt.recoveryCalls=[f.proof]
  third.attempt.recoveryResults=f.next.attempt.recoveryResults
  delete f.next.attempt.recoveryResults
  f.rt.charges.push(third)
  f.rt.toolOperations.push({...f.op,id:'distinct-read',calls:[{...f.op.calls[0],step:2}]})
  const reads=recoveryAttributions(f.rt)
  assert.deepEqual(reads.map(r=>r.producer),['a1','a2'])
  assert(reads.every(r=>r.consumer===undefined&&r.bytes===undefined))
})
