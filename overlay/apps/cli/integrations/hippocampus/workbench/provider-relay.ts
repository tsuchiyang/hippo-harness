import {randomBytes} from 'node:crypto'
import {createServer,type IncomingMessage} from 'node:http'
import {pipeline} from 'node:stream/promises'
import {desktopRequestBytes} from './model-route.ts'
import {HippoError} from './state.ts'

/** One private Google SDK request. Its loopback leg carries a disposable token; the provider key stays in Host memory. */
export async function googleRelay(endpoint:URL,send:(request:Request)=>Promise<Response>,signal:AbortSignal) {
  signal.throwIfAborted()
  const secret=randomBytes(32).toString('hex'),prefix='/'+randomBytes(32).toString('hex')
  const suffix=endpoint.pathname.slice(endpoint.pathname.lastIndexOf('/models/'))+endpoint.search
  let auth:Headers|undefined,used=false
  const server=createServer(async(req,res)=>{
    if(req.method!=='POST'||req.url!==prefix+suffix||req.headers['x-goog-api-key']!==secret||!auth||used){
      res.writeHead(403).end();return
    }
    used=true
    const chunks:Buffer[]=[]
    let size=0
    const stopped=new AbortController()
    const cancel=()=>stopped.abort()
    res.once('close',cancel)
    try{
      for await(const data of req as IncomingMessage){const chunk=Buffer.from(data);size+=chunk.length
        if(size>desktopRequestBytes)throw new HippoError('MODEL_REQUEST_TOO_LARGE','Gemini 请求超过传输上限')
        chunks.push(chunk)
      }
      const headers=new Headers(auth)
      headers.set('content-type','application/json')
      const response=await send(new Request(endpoint,{method:'POST',headers,body:Buffer.concat(chunks),signal:AbortSignal.any([signal,stopped.signal])}))
      res.writeHead(response.status,{'content-type':response.headers.get('content-type')??'text/event-stream'})
      if(response.body){
        const reader=response.body.getReader()
        async function* chunks(){
          try{for(;;){const item=await reader.read();if(item.done)return;yield item.value}}
          finally{await reader.cancel().catch(()=>{});reader.releaseLock()}
        }
        await pipeline(chunks(),res)
      }
      else res.end()
    }catch(_streamInterrupted){
      if(!res.headersSent)res.writeHead(502).end()
      else res.destroy()
    }finally{res.removeListener('close',cancel);auth=undefined}
  })
  const close=()=>{auth=undefined;server.closeAllConnections();server.close();signal.removeEventListener('abort',close)}
  await new Promise<void>((ok,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',ok)})
  const address=server.address()
  if(!address||typeof address==='string'){close();throw new HippoError('MODEL_RELAY_UNAVAILABLE','本机 Gemini 连接未就绪')}
  signal.addEventListener('abort',close,{once:true})
  if(signal.aborted){close();signal.throwIfAborted()}
  return {baseURL:'http://127.0.0.1:'+address.port+prefix,localKey:secret,close,
    authorize(key:string|undefined,headers:Readonly<Record<string,string>>){
      if(!key)throw new HippoError('MODEL_CREDENTIAL_MISSING','Gemini 缺少凭据，请在模型设置中配置')
      auth=new Headers(headers);auth.set('x-goog-api-key',key)
    }}
}
