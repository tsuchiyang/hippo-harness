/** Native serializers retain their provider format while Hippo authorizes each physical HTTP send. */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import type {Context} from '@deepseek-ai/cordis'
import {DeepSeekAdapter, type MessagesObserver} from '@deepseek-ai/dsh-llm-deepseek'
import type {GenerateOptions,StreamChunk} from '@deepseek-ai/dsh-llm'
import type {PiAiAdapter} from '../../../../../packages/llm/llm-pi-ai/src/adapter.ts'
import {HippoError} from './state.ts'
import type {RequestAdmission} from './request-admission.ts'
import {openHttpWrite,wireHash,type WireRequest,type RequestAttempt,type TransportWrite} from './request-contract.ts'
import {object,type ChatRequest} from './model-route.ts'
import type {MessagesTariff} from './model-price.ts'
import {generationEndpoint,observeProviderStream,providerProtocols,serializedRequest,StreamRecoveryCalls,type ProviderProtocol} from './provider-wire.ts'
import {googleRelay} from './provider-relay.ts'
import {bindChatAssembly} from './wire-telemetry.ts'

interface NativeLease {
  gate:RequestAdmission
  responseLimit?:number
  signal:AbortSignal
  meter:MessagesTariff|undefined
  close():void
  guard():void
}
export type OpenNativeRequest=(chat:ChatRequest,signal:AbortSignal,sessionId:string|undefined,endpoint?:string,protocol?:ProviderProtocol)=>NativeLease
type Traffic={sent:number;received:number;measured:boolean}
type PartialUsage=NonNullable<RequestAttempt['partialUsage']>
const emptyTraffic=():Traffic=>({sent:0,received:0,measured:false})
const PI_AI_TRANSPORT=Symbol.for('@deepseek-ai/dsh-llm-pi-ai/prepare-http-transport')

// A fresh HTTP/1 socket has no redirect or reconnect/replay path. The caller issues exactly one POST.
function direct(url:URL, method:string, data:Buffer, headers:Record<string,string>, signal:AbortSignal, authorize:()=>TransportWrite|void, traffic?:Traffic,limit=Infinity) {
  const send=url.protocol==='https:'?httpsRequest:httpRequest
  return new Promise<Response>((resolve,reject)=>{
    signal.throwIfAborted()
    const write=authorize()
    const req=openHttpWrite(()=>send(url,{method,agent:false,signal,headers:{...headers,'accept-encoding':'identity','content-length':data.length}},res=>{
      const h=new Headers()
      for(const [k,v] of Object.entries(res.headers))for(const part of Array.isArray(v)?v:v?[v]:[])h.append(k,part)
      const status=res.statusCode!
      if([204,205,304].includes(status)){res.resume();resolve(new Response(null,{status,headers:h}));return}
      const encoding=h.get('content-encoding'),decoder=encoding==='br'?createBrotliDecompress():encoding==='gzip'?createGunzip():encoding==='deflate'?createInflate():null
      if(traffic)res.on('data',(v:Buffer)=>{traffic.received+=v.length;traffic.measured=true;if(traffic.received>limit)res.destroy(new HippoError('RECEIPT_TOO_LARGE','供应商回执超过传输上限'))})
      if(decoder){res.on('error',error=>decoder.destroy(error));res.pipe(decoder)}
      const body=Readable.toWeb(decoder??res) as ReadableStream<Uint8Array>
      resolve(new Response(body,{status,headers:h}))
    }),write)
    if(traffic)req.on('finish',()=>{traffic.sent=data.length;traffic.measured=true})
    req.on('error',reject);req.end(data)
  })
}
async function auxiliary(lease:NativeLease,kind:'files'|'count',request:Request) {
  const url=new URL(request.url),endpoint=new URL(lease.meter!.endpoint),files=endpoint.pathname.replace(/\/messages$/u,'/files')
  const method=request.method
  const allowed=kind==='count' ? method==='POST'&&url.pathname===endpoint.pathname+'/count_tokens'&&!url.search :
    method==='POST'&&url.pathname===files&&!url.search || method==='GET'&&(url.pathname===files||url.pathname.startsWith(files+'/')) ||
    method==='DELETE'&&url.pathname.startsWith(files+'/')&&!url.search
  if(url.origin!==endpoint.origin||url.username||url.password||url.hash||!allowed)throw new HippoError('WIRE_MISMATCH','辅助请求超出已核实的提供方地址')
  const data=Buffer.from(await request.arrayBuffer()),signal=AbortSignal.any([lease.signal,request.signal])
  let finish:ReturnType<RequestAdmission['dispatchAuxiliary']>|undefined
  try{
    const response=await direct(url,method,data,Object.fromEntries(request.headers),signal,()=>{
      finish=lease.gate.dispatchAuxiliary({kind,method,url:url.href,bytes:data.length,sha256:wireHash(data)})
    })
    const reader=response.body?.getReader(),parts:Uint8Array[]=[]
    let received=0
    try{
      if(reader)for(;;){
        const next=await reader.read();if(next.done)break
        received+=next.value.length
        if(received>(kind==='count'?8192:2*1024*1024))throw new HippoError('RECEIPT_TOO_LARGE','辅助接口回执过大')
        parts.push(next.value)
      }
    }finally{await reader?.cancel().catch(()=>{});reader?.releaseLock()}
    const bytes=Buffer.concat(parts),providerId=response.headers.get('request-id')
    const write=kind==='files'&&method!=='GET'
    // A successful Files mutation must carry its native object id. An ambiguous 5xx keeps the write fenced.
    const unknown=write&&(response.status>=500||response.ok&&typeof object(JSON.parse(bytes.toString()))?.id!=='string')
    finish!(unknown?'unknown':'response',{status:response.status,responseSha256:wireHash(bytes),
      ...(providerId&&/^[a-zA-Z0-9._:/-]{1,180}$/u.test(providerId)?{providerRequestId:providerId}:{})})
    return new Response([204,205,304].includes(response.status)?null:bytes,{status:response.status,headers:response.headers})
  }catch(error){finish?.('unknown');throw error}
}
async function countInput(lease:NativeLease,url:URL,body:Record<string,unknown>,headers:Record<string,string>,signal:AbortSignal) {
  const input={...body}
  for(const key of ['stream','max_tokens','temperature','stop_sequences'])delete input[key]
  const response=await auxiliary(lease,'count',new Request(url.href+'/count_tokens',{method:'POST',body:JSON.stringify(input),headers,signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])}))
  if(!response.ok||!response.body){await response.body?.cancel();throw new HippoError('COUNT_UNAVAILABLE','该部署未返回可信计数')}
  const count=object(await response.json())?.input_tokens
  if(typeof count!=='number'||!Number.isSafeInteger(count)||count<=0)throw new HippoError('COUNT_UNAVAILABLE','无可验证的输入计数')
  return count
}

function observeMessages(lease:NativeLease,model:string,messagesURL:string):MessagesObserver {
  const {gate,signal,meter}=lease
  let usage:PartialUsage={},traffic=emptyTraffic(),active=false,finalOutput=false,invalid=false
  let calls=new StreamRecoveryCalls(),callsEnded=false
  function fail(error:unknown){
    if(active && Object.keys(usage).length)gate.partialUsage(usage)
    gate.fail(error,traffic);active=false
  }
  return {signal,files:(input,init)=>{
    if(!meter)throw new HippoError('FILES_UNAVAILABLE','此部署未配置可计量的文件接口，可发送文本或使用支持附件的模型')
    return auxiliary(lease,'files',new Request(input,init))
  },begin(){gate.next();lease.guard();usage={};traffic=emptyTraffic();finalOutput=false;invalid=false;calls=new StreamRecoveryCalls();callsEnded=false},
    async send(url,payload,headers,live){
      if(url!==messagesURL)throw new HippoError('WIRE_MISMATCH','原生模型的最终地址变化')
      const endpoint=new URL(url),body=JSON.parse(payload)
      if(body.model!==model||!Array.isArray(body.messages)||body.stream!==true)throw new HippoError('WIRE_MISMATCH','原生请求字段变化')
      const input=meter?await countInput(lease,endpoint,body,headers,live):Buffer.byteLength(payload)
      const configured=new Headers(headers)
      const hdr=['content-type','accept','anthropic-version','anthropic-beta','x-deepseek-harness-compact'].map(key=>[key,configured.get(key)])
      const project=():WireRequest=>({provider:url,model:body.model,effort:body.thinking?.type==='disabled'?'off':body.output_config?.effort??null,
        bytes:Buffer.byteLength(payload),sha256:wireHash(payload),headerSha256:wireHash(JSON.stringify(hdr)),sessionHeaderSha256:wireHash(configured.get('x-deepseek-harness-session-id')??''),toolsSha256:wireHash(JSON.stringify(body.tools??[])),
        messagesSha256:wireHash(JSON.stringify([body.system??null,body.messages])),input,output:body.max_tokens,countSource:!meter?'utf8-bound':meter.count==='exact'?'provider':'provider-upper'})
      live.throwIfAborted()
      const permit=gate.admit(project())
      const res=await direct(endpoint,'POST',Buffer.from(payload,'utf8'),headers,live,()=>{
        const write=permit.dispatch(project(),{protocol:'anthropic-messages',read:()=>body});active=true;return write
      },traffic,lease.responseLimit)
      gate.providerResponse(res.status,res.headers.get('request-id')??res.headers.get('x-request-id')??res.headers.get('x-deepseek-request-id'))
      return res
    },
    event(event){
      const start=event.type==='message_start',delta=event.type==='message_delta'
      if(event.type==='content_block_start'){
        const b=object(event.content_block)
        if(b?.type==='tool_use')calls.add(event.index,b.id,b.name)
      }
      if(delta&&object(event.delta)?.stop_reason!=null)callsEnded=['tool_use','end_turn','stop_sequence'].includes(String(object(event.delta)?.stop_reason))
      if(!start&&!delta)return
      const message=object(event.message)
      if(start){if(typeof message?.id==='string')usage.id=message.id.slice(0,256);if(typeof message?.model==='string')usage.model=message.model.slice(0,256)}
      const u=object(start?message?.usage:event.usage)
      if(!u)return
      const keys={input_tokens:'regular',cache_read_input_tokens:'cached',cache_creation_input_tokens:'writes',output_tokens:'output'} as const
      for(const [wire,key] of Object.entries(keys)){
        const v=u[wire];if(v===undefined)continue
        if(typeof v!=='number'||!Number.isSafeInteger(v)||v<0){invalid=true;continue}
        usage[key]=v
        if(delta&&key==='output')finalOutput=true
      }
    },
    usage(){
      const {regular,cached,writes,output}=usage
      if(invalid)throw new HippoError('USAGE_UNVERIFIED','提供方返回了无效的用量分项')
      if(usage.model && usage.model!==model)throw new HippoError('REQUEST_ROUTE_CHANGED','提供方返回了其他模型')
      if(!finalOutput || regular===undefined || cached===undefined || writes===undefined)gate.partialUsage(usage)
      gate.complete({id:usage.id,model:usage.model,usage:{
        ...(regular!==undefined&&cached!==undefined&&writes!==undefined?{prompt_tokens:regular+cached+writes}:{}),
        ...(finalOutput?{completion_tokens:output}:{}),
        prompt_tokens_details:{cached_tokens:cached,cache_write_tokens:writes}}},traffic,calls.evidence(callsEnded))
      active=false
    },failure:error=>error instanceof HippoError?{code:error.code,message:error.message}:undefined,fail}
}

export async function* streamNative(llm:Context['llm'],options:GenerateOptions<string>,provider:string,model:string,open:OpenNativeRequest,
  inheritedCredential?:(provider:string,model:string,api:string,baseURL:string,ref:string)=>Promise<string|undefined>):AsyncGenerator<StreamChunk>{
  const signal=options.signal??new AbortController().signal
  const chat:ChatRequest={model,max_tokens:options.maxTokens??4096,messages:options.messages.map(m=>({...m})),tools:(options.tools??[]).map(t=>({...t})),stream:false,
    ...(options.reasoningEffort?{reasoning_effort:options.reasoningEffort}:{})}
  bindChatAssembly(chat,options)
  let lease:NativeLease|undefined
  let chatTransport=false,chatTraffic:Traffic|undefined,chatRejection:unknown,relay:Awaited<ReturnType<typeof googleRelay>>|undefined
  function opaque():never {
    const rejected=open(chat,signal,options.sessionId)
    rejected.close()
    throw new HippoError('WIRE_UNOBSERVABLE','这个 DSH SDK 没有逐次发送边界')
  }
  try{
    const {reasoningEffort,temperature,stop}=options
    const maxTokens=chat.max_tokens
    const config={provider,model,...(reasoningEffort===undefined?{}:{reasoningEffort}),...(temperature===undefined?{}:{temperature}),
      maxTokens,...(stop===undefined?{}:{stop})}
    const call=await llm.prepareCall(config,signal,undefined,async adapter=>{
      if(Object.getPrototypeOf(adapter)!==DeepSeekAdapter.prototype){
        // Source-mode TS aliases and the Cordis loader can load separate copies of this same installed package.
        let installedPrototype:object|undefined
        try{
          const installed=createRequire(import.meta.url).resolve('@deepseek-ai/dsh-llm-deepseek')
          const sdk=await import(pathToFileURL(installed).href) as typeof import('@deepseek-ai/dsh-llm-deepseek')
          installedPrototype=sdk.DeepSeekAdapter.prototype
        }catch{ /* A distribution can omit the standalone package when it bundles the original adapter. */ }
        if(Object.getPrototypeOf(adapter)!==installedPrototype){
          const prepare=Reflect.get(adapter,PI_AI_TRANSPORT) as PiAiAdapter['prepareCall']|undefined
          if(typeof prepare!=='function')return opaque()
          return prepare.call(adapter,provider,model,signal,async route=>{
            const api=providerProtocols.find(item=>item===route.api)
            if(!api)return opaque()
            const endpoint=generationEndpoint(api,route.baseURL,model)
            chatTransport=true
            const send=async(incoming:Request)=>{
              try{
                const url=new URL(incoming.url)
                // Anthropic's beta client attaches only this version flag.
                if(api==='anthropic-messages'&&url.search==='?beta=true')url.search=''
                if(lease||url.href!==endpoint.href||incoming.method!=='POST')
                  throw new HippoError('WIRE_MISMATCH','实际发送地址或次数与该提供方设置不符')
                const data=Buffer.from(await incoming.arrayBuffer()),wire=serializedRequest(api,endpoint,model,data)
                lease=open(chat,signal,options.sessionId,endpoint.href,api)
                const live=AbortSignal.any([lease.signal,incoming.signal])
                lease.guard()
                const permit=lease.gate.admit(wire),traffic=chatTraffic=emptyTraffic()
                const response=await direct(new URL(incoming.url),'POST',data,Object.fromEntries(incoming.headers),live,
                  ()=>permit.dispatch(wire,{protocol:api,read:()=>JSON.parse(data.toString('utf8')),
                    ...(api==='anthropic-messages'&&new URL(incoming.url).search==='?beta=true'?{beta:true as const}:{})}),traffic,lease.responseLimit)
                lease.gate.providerResponse(response.status,response.headers.get('request-id')??response.headers.get('x-request-id')??response.headers.get('x-goog-request-id'))
                if(!response.ok){
                  await response.body?.cancel().catch(()=>{})
                  const message=[401,403].includes(response.status)?'请在模型与 API 设置检查本地凭据和模型权限':
                    response.status===429?'提供方限流，请稍后继续':'请核对提供方地址、协议及模型 ID'
                  throw new HippoError('PROVIDER_HTTP_'+response.status,'提供方返回 HTTP '+response.status+'。'+message)
                }
                return observeProviderStream(response,api,lease.gate,traffic)
              }catch(error){chatRejection=error;lease?.gate.fail(error,chatTraffic);throw error}
            }
            if(api==='google-generative-ai')return relay=await googleRelay(endpoint,send,signal)
            return (input,init)=>send(new Request(input,init))
          },inheritedCredential)
        }
      }
      return (adapter as DeepSeekAdapter).prepareCall(provider,model,signal,(endpoint,defaultEffort)=>{
        lease=open(bindChatAssembly({...chat,reasoning_effort:chat.reasoning_effort??defaultEffort},options),signal,options.sessionId,endpoint)
        return observeMessages(lease,model,endpoint)
      })
    })
    const preparedLease=lease as NativeLease|undefined
    if(!chatTransport&&!preparedLease)return opaque()
    for await(const chunk of call.stream({...options,...call.config,signal:preparedLease?.signal??signal} as GenerateOptions)){
      if(chatRejection)throw chatRejection
      const bound=lease as NativeLease|undefined
      bound?.guard()
      if(chunk.type!=='finish'||!['error','aborted'].includes(chunk.reason.kind)){
        if(!bound)return opaque()
        bound.gate.requireDispatched(chunk.type==='finish'||chunk.type==='usage')
      }else if(bound&&chatTransport){
        bound.gate.fail(chunk.reason,chatTraffic)
      }
      if(chunk.type!=='usage'||bound?.gate.hasReportedUsage)yield chunk
    }
  }catch(error){
    const failure=chatRejection??error
    lease?.gate.fail(failure,chatTraffic)
    throw failure
  }
  finally{relay?.close();lease?.close()}
}
