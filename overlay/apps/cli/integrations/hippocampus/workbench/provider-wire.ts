import {HippoError} from './state.ts'
import {desktopRequestBytes,object} from './model-route.ts'
import {wireHash,type WireRequest} from './request-contract.ts'
import type {RequestAdmission,ResponseCallEvidence} from './request-admission.ts'
import {recoveryCallProof} from './recovery-attribution.ts'

export const providerProtocols=['openai-completions','openai-responses','anthropic-messages','google-generative-ai'] as const
export type ProviderProtocol=typeof providerProtocols[number]
type Traffic={sent:number;received:number;measured:boolean}
const integer=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0

/** Bind completed streamed tool identities to this physical response. Arguments never enter the accumulator. */
export class StreamRecoveryCalls {
  private slots=new Map<number,{id:string;name:string}>()
  private complete=true
  uncertain(){this.complete=false}
  add(index:unknown,id:unknown,name:unknown,delta=false) {
    if(!integer(index)||index>=128){this.uncertain();return}
    const prior=this.slots.get(index)
    if(prior&&!delta){this.uncertain();return}
    if(id!==undefined&&typeof id!=='string'||name!==undefined&&typeof name!=='string'){this.uncertain();return}
    const value={id:(prior?.id??'')+(id??''),name:(prior?.name??'')+(name??'')}
    if(value.id.length>1024||value.name.length>128){this.uncertain();return}
    this.slots.set(index,value)
  }
  evidence(ended:boolean):ResponseCallEvidence {
    if(!ended||!this.complete)return {calls:[],complete:false}
    const calls:ResponseCallEvidence['calls']=[]
    const seen=new Set<string>()
    for(const {id,name} of this.slots.values()){
      if(!id||!name||seen.has(id))return {calls:[],complete:false}
      seen.add(id)
      const proof=recoveryCallProof(id,name)
      if(proof)calls.push(proof)
      else if(name==='read'||name==='hippo_evidence')return {calls:[],complete:false}
    }
    return {calls,complete:true}
  }
}

/** Keep endpoint selection in the bound provider profile; credentials never participate in the ledger URL. */
export function generationEndpoint(api:ProviderProtocol,baseURL:string,model:string) {
  const url=new URL(baseURL)
  if(url.username||url.password||url.search||url.hash||!(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)))
    throw new HippoError('WIRE_MISMATCH','请使用 HTTPS 或本机回环服务地址')
  const base=url.pathname.replace(/\/+$/u,'')
  switch(api){
    case 'openai-completions':url.pathname=base+'/chat/completions';break
    case 'openai-responses':url.pathname=base+'/responses';break
    case 'anthropic-messages':url.pathname=base+'/v1/messages';break
    case 'google-generative-ai':url.pathname=base+'/models/'+encodeURIComponent(model)+':streamGenerateContent';url.search='alt=sse';break
  }
  return url
}

export function serializedRequest(api:ProviderProtocol, url:URL,model:string,data:Buffer):WireRequest {
  if(data.length>desktopRequestBytes)throw new HippoError('MODEL_REQUEST_TOO_LARGE','模型请求超过桌面传输上限')
  const body=object(JSON.parse(data.toString('utf8')))
  if(!body)throw new HippoError('WIRE_MISMATCH','提供方请求正文无效')
  const gemini=api==='google-generative-ai',responses=api==='openai-responses'
  const options=object(body.generationConfig),thinking=object(options?.thinkingConfig)
  const messages=gemini?body.contents:responses?body.input:body.messages
  const output=gemini?options?.maxOutputTokens:responses?body.max_output_tokens:body.max_completion_tokens??body.max_tokens
  const effort=body.reasoning_effort??object(body.reasoning)?.effort??object(body.output_config)?.effort??thinking?.thinkingLevel??
    (object(body.thinking)?.type==='disabled'||thinking?.thinkingBudget===0?'off':null)
  if(!Array.isArray(messages)||!integer(output)||output<1||!gemini&&(body.model!==model||body.stream!==true))
    throw new HippoError('WIRE_MISMATCH','实际协议、模型或输出上限与任务不符')
  const budget=thinking?.thinkingBudget??object(body.thinking)?.budget_tokens
  const mediaInput=messages.some(message=>{
    const parts=message?.content??message?.parts
    return Array.isArray(parts)&&parts.some(part=>part?.inlineData||part?.fileData||
      ['image','image_url','input_image','document','input_file','input_audio','video'].includes(part?.type))
  })
  return {provider:url.href,model,effort:typeof effort==='string'?effort.toLowerCase():null,
    ...(mediaInput?{mediaInput:true}:{}),
    ...(integer(budget)?{thinkingBudget:budget}:{}),bytes:data.length,sha256:wireHash(data),countSource:'utf8-bound',
    input:data.length,output,toolsSha256:wireHash(JSON.stringify(body.tools??[])),
    messagesSha256:wireHash(JSON.stringify([body.system??body.systemInstruction??body.instructions??null,messages]))}
}

/** Inspect the provider's original SSE counters. SDK-created zero totals do not establish metered usage. */
export function observeProviderStream(response:Response,api:ProviderProtocol,gate:RequestAdmission,traffic:Traffic) {
  if(!response.ok||!response.body)return response
  const decoder=new TextDecoder()
  let pending='',responseId:string|undefined,responseModel:string|undefined
  let input:unknown,output:unknown,cached:unknown,writes:unknown,regular:unknown,reasoning:unknown
  let rawUsage:Record<string,unknown>|undefined,finished=false,settled=false
  const callIds=new StreamRecoveryCalls()
  let callsEnded=false,googleCall=0
  function identity(id:unknown,reported:unknown){
    if(typeof id==='string'&&id){
      if(responseId!==undefined&&id!==responseId)throw new HippoError('USAGE_CONFLICT','同一响应流返回了不同的请求编号')
      responseId=id.slice(0,256)
    }
    if(typeof reported==='string'){
      if(responseModel!==undefined&&reported!==responseModel)throw new HippoError('REQUEST_ROUTE_CHANGED','响应中的模型标识发生变化')
      responseModel=reported
    }
  }
  function settle(){
    if(settled)return
    if(!finished)throw new HippoError('STREAM_INTERRUPTED','模型响应中断，已发出的请求保留在任务记录中')
    if(api==='anthropic-messages' && integer(regular)&&integer(cached)&&integer(writes))input=regular+cached+writes
    const usage=rawUsage??{prompt_tokens:input,completion_tokens:output,prompt_tokens_details:{cached_tokens:cached,cache_write_tokens:writes},
      completion_tokens_details:{reasoning_tokens:reasoning}}
    if(integer(regular)||integer(cached)||integer(writes))gate.partialUsage({
      ...(integer(regular)?{regular}:{}),...(integer(cached)?{cached}:{}),...(integer(writes)?{writes}:{}),...(integer(output)?{output}:{})})
    gate.complete({id:responseId,model:responseModel,usage},traffic,callIds.evidence(callsEnded))
    settled=true
  }
  function eventLine(line:string){
    if(!line.startsWith('data:'))return
    const data=line.slice(5).trim()
    if(!data)return
    if(data==='[DONE]'){settle();return}
    const v=object(JSON.parse(data));if(!v)return
    switch(api){
      case 'openai-completions':{
        identity(v.id,v.model)
        if(Array.isArray(v.choices)&&v.choices.some(c=>typeof object(c)?.finish_reason==='string'))finished=true
        if(Array.isArray(v.choices))for(const raw of v.choices) {
          const c=object(raw),d=object(c?.delta)
          if(v.choices.length!==1||c?.index!==0)callIds.uncertain()
          if(c?.finish_reason!=null)callsEnded=c.finish_reason==='tool_calls'||c.finish_reason==='stop'
          if(Array.isArray(d?.tool_calls))for(const value of d.tool_calls) {
            const tool=object(value);callIds.add(tool?.index,tool?.id,object(tool?.function)?.name,true)
          }
        }
        const u=object(v.usage)
        if(u)rawUsage={...u,...(u.prompt_tokens_details===undefined&&integer(u.prompt_cache_hit_tokens)?{prompt_tokens_details:{cached_tokens:u.prompt_cache_hit_tokens}}:{})}
        break
      }
      case 'openai-responses':{
        const resp=object(v.response)
        if(resp)identity(resp.id,resp.model)
        if(v.type==='response.completed'||v.type==='response.incomplete'){
          finished=true
          callsEnded=v.type==='response.completed'&&Array.isArray(resp?.output)
          if(Array.isArray(resp?.output))for(const [i,value] of resp.output.entries()) {
            const item=object(value)
            if(item?.type==='function_call'||item?.type==='custom_tool_call') {
              // pi-ai exposes call_id|item.id as the tool ID to DSH/H3.
              const id=typeof item.call_id==='string'&&item.call_id&&typeof item.id==='string'&&item.id?item.call_id+'|'+item.id:undefined
              callIds.add(i,id,item.name)
            }
          }
          const u=object(resp?.usage)
          if(u)rawUsage={prompt_tokens:u.input_tokens,completion_tokens:u.output_tokens,prompt_tokens_details:u.input_tokens_details,completion_tokens_details:u.output_tokens_details}
          settle()
        }
        break
      }
      case 'anthropic-messages':{
        if(v.type==='message_start'){
          const m=object(v.message),u=object(m?.usage);identity(m?.id,m?.model)
          regular=u?.input_tokens;cached=u?.cache_read_input_tokens;writes=u?.cache_creation_input_tokens
        }
        if(v.type==='content_block_start'){
          const b=object(v.content_block)
          if(b?.type==='tool_use')callIds.add(v.index,b.id,b.name)
        }
        if(v.type==='message_delta'){const u=object(v.usage),reason=object(v.delta)?.stop_reason;output=u?.output_tokens??output;finished=Boolean(reason)
          callsEnded=reason==='tool_use'||reason==='end_turn'||reason==='stop_sequence'}
        if(v.type==='message_stop')settle()
        break
      }
      case 'google-generative-ai':{
        identity(v.responseId,v.modelVersion)
        const u=object(v.usageMetadata)
        if(u){
          const prompt=u.promptTokenCount,tool=u.toolUsePromptTokenCount
          input=integer(prompt)&&integer(tool)?prompt+tool:prompt
          cached=u.cachedContentTokenCount;reasoning=u.thoughtsTokenCount
          output=integer(u.totalTokenCount)&&integer(input)&&u.totalTokenCount>=input?u.totalTokenCount-input:
            integer(u.candidatesTokenCount)&&integer(reasoning)?u.candidatesTokenCount+reasoning:u.candidatesTokenCount
        }
        if(Array.isArray(v.candidates))for(const raw of v.candidates) {
          const candidate=object(raw),parts=object(candidate?.content)?.parts
          if(v.candidates.length!==1||candidate?.index!==undefined&&candidate.index!==0)callIds.uncertain()
          if(typeof candidate?.finishReason==='string'){finished=true;callsEnded=candidate.finishReason==='STOP'}
          if(Array.isArray(parts))for(const part of parts) {
            const call=object(object(part)?.functionCall)
            if(call){if(typeof call.id!=='string'||!call.id)callIds.uncertain();else callIds.add(googleCall++,call.id,call.name)}
          }
        }
        break
      }
    }
  }
  const stream=response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
    transform(chunk,controller){
      pending+=decoder.decode(chunk,{stream:true})
      const lines=pending.split('\n');pending=lines.pop()!
      for(const line of lines)eventLine(line)
      if(pending.length>2*1024*1024)throw new HippoError('RECEIPT_TOO_LARGE','单条流事件超过读取上限')
      controller.enqueue(chunk)
    },
    flush(){eventLine(pending+decoder.decode());settle()},
  }))
  return new Response(stream,{status:response.status,statusText:response.statusText,headers:response.headers})
}
