import { createHmac,randomBytes,randomUUID } from 'node:crypto'
import type { ResourceActivity } from './resource-activity.ts'

interface Representation {body:Buffer;headers:Headers;status:number;freshUntil:number;connectionRef:string}
interface Reply {entry:Representation;shareable:boolean}
interface Flight {controller:AbortController;users:number;promise:Promise<Reply>;connectionRef:string}
export interface CatalogScope {space:string;connectionRef:string;revision:string;authorize:()=>void|Promise<void>;maxBytes?:number}
export type CatalogSend=(url:string,init:RequestInit)=>Promise<Response>
const bodyLimit=1024*1024
function response(entry:Representation) {
  const bytes=entry.status===204||entry.status===205?null:new Uint8Array(entry.body)
  return new Response(bytes,{headers:entry.headers,status:entry.status})
}
function policy(headers:Headers,at:number) {
  const cache=headers.get('cache-control')??'',directives=cache.toLowerCase().split(',').map(v=>v.trim().split('=',1)[0])
  const eligible=!directives.includes('no-store')&&!headers.has('set-cookie')&&!(headers.get('vary')??'').split(',').some(v=>v.trim()==='*')
  const date=Date.parse(headers.get('date')??''),expires=Date.parse(headers.get('expires')??'')
  const maxAge=/(?:^|,)\s*max-age\s*=\s*"?(\d+)"?(?:,|$)/iu.exec(cache)
  const lifetime=maxAge?Number(maxAge[1])*1000:Number.isFinite(expires)?Math.max(0,expires-(Number.isFinite(date)?date:at)):0
  const age=Math.max(Number(headers.get('age')??0)*1000,Number.isFinite(date)?at-date:0)
  const freshUntil=directives.includes('no-cache')||!Number.isFinite(age)?at:at+Math.max(0,Math.min(600000,lifetime-age))
  return {cacheable:eligible&&(lifetime>0||headers.has('etag')||headers.has('last-modified')),freshUntil}
}

/** Private per-Host catalog GET cache. The key covers every request header, origin, owner and authority revision. */
export class CatalogReads {
  private entries=new Map<string,Representation>()
  private flights=new Map<string,Flight>()
  private scopes=new Map<string,{cancel:AbortController;users:number}>()
  private transfers=0
  private waiting=new Set<()=>void>()
  private salt=randomBytes(32)
  private retained=0
  private epoch=0
  activity?:ResourceActivity
  reset(){
    this.epoch++
    for(const scope of this.scopes.values())scope.cancel.abort()
    this.scopes.clear()
    this.entries.clear();this.retained=0
    for(const flight of this.flights.values())flight.controller.abort()
    this.flights.clear()
  }
  revoke(connectionRef:string){
    this.scopes.get(connectionRef)?.cancel.abort()
    this.scopes.delete(connectionRef)
    for(const [key,entry] of this.entries)if(entry.connectionRef===connectionRef)this.remove(key)
    for(const [key,flight] of this.flights)if(flight.connectionRef===connectionRef){
      this.flights.delete(key);flight.controller.abort()
    }
  }
  private remove(key:string){
    const previous=this.entries.get(key)
    if(previous){this.retained-=previous.body.length;this.entries.delete(key)}
  }
  private save(key:string,entry:Representation){
    this.remove(key)
    this.entries.set(key,entry);this.retained+=entry.body.length
    while(this.entries.size>16||this.retained>4*bodyLimit)this.remove(this.entries.keys().next().value!)
  }
  private async transfer<T>(signal:AbortSignal,work:()=>Promise<T>){
    if(this.transfers<8)this.transfers++
    else{
      if(this.waiting.size>=32)throw Error('模型目录读取队列已满')
      await new Promise<void>((resolve,reject)=>{
        const enter=()=>{this.waiting.delete(enter);signal.removeEventListener('abort',stop);resolve()}
        const stop=()=>{this.waiting.delete(enter);signal.removeEventListener('abort',stop);reject(signal.reason)}
        this.waiting.add(enter)
        signal.addEventListener('abort',stop,{once:true})
        if(signal.aborted)stop()
      })
    }
    try{signal.throwIfAborted();return await work()}
    finally{
      const next=this.waiting.values().next().value
      if(next)next()
      else this.transfers--
    }
  }
  async get(url:string,headers:Headers,signal:AbortSignal,scope:CatalogScope,send:CatalogSend=fetch):Promise<Response> {
    const active=this.scopes.get(scope.connectionRef)??{cancel:new AbortController(),users:0}
    this.scopes.set(scope.connectionRef,active);active.users++
    try{
      return await this.read(url,headers,AbortSignal.any([signal,active.cancel.signal]),scope,send)
    }finally{
      if(--active.users===0&&this.scopes.get(scope.connectionRef)===active)this.scopes.delete(scope.connectionRef)
    }
  }
  private async read(url:string,headers:Headers,signal:AbortSignal,scope:CatalogScope,send:CatalogSend):Promise<Response>{
    const revision=this.epoch,host=new URL(url).host
    const authorize=async()=>{
      await scope.authorize()
      if(revision!==this.epoch)throw Error('模型连接已变更，请重新读取目录')
    }
    signal.throwIfAborted();await authorize()
    const key=createHmac('sha256',this.salt).update(JSON.stringify([scope.space,scope.connectionRef,scope.revision,url,[...headers]])).digest('hex')
    const old=this.entries.get(key),start=Date.now()
    const observe=(cache:string,outcome:string,receivedBytes:number|null)=>{
      this.activity?.record({space:scope.space,task:'',generation:'catalog/'+revision,id:'catalog/'+randomUUID(),
        kind:'network',purpose:'model-catalog',host,connectionRef:scope.connectionRef,method:'GET',at:Date.now(),
        sentBytes:0,receivedBytes,cache,durationMs:Date.now()-start,outcome})
    }
    if(old&&old.freshUntil>start){
      signal.throwIfAborted();observe('fresh','served',0);return response(old)
    }
    const load=(sharedSignal:AbortSignal):Promise<Reply>=>this.transfer(sharedSignal,async()=>{
      const requestHeaders=new Headers(headers)
      const etag=old?.headers.get('etag'),modified=old?.headers.get('last-modified')
      if(etag)requestHeaders.set('if-none-match',etag)
      else if(modified)requestHeaders.set('if-modified-since',modified)
      let received:number|null=null,cache=etag||modified?'conditional':'miss'
      try{
        await authorize();sharedSignal.throwIfAborted()
        const request=()=>send(url,{method:'GET',headers:requestHeaders,signal:sharedSignal,redirect:'error',credentials:'omit',cache:'no-store'})
        let res=await request()
        const responseTag=res.headers.get('etag')
        if(res.status===304&&etag&&responseTag&&responseTag.replace(/^W\//u,'')!==etag.replace(/^W\//u,'')){
          this.remove(key)
          observe('conditional','304 validator changed',0)
          await res.body?.cancel()
          requestHeaders.delete('if-none-match')
          requestHeaders.delete('if-modified-since')
          cache='miss'
          await authorize();sharedSignal.throwIfAborted()
          res=await request()
        }
        received=0
        const reader=res.body?.getReader(),chunks:Buffer[]=[]
        if(reader)try{
          for(;;){
            const part=await reader.read()
            if(part.done)break
            received+=part.value.length
            if(received>(scope.maxBytes??4*bodyLimit)){await reader.cancel();throw Error('模型目录响应超过读取上限')}
            chunks.push(Buffer.from(part.value))
          }
        }finally{reader.releaseLock()}
        const at=Date.now()
        let body:Buffer=Buffer.concat(chunks),effective=new Headers(res.headers),status=res.status
        if(status===304){
          if(!old||(!etag&&!modified)||cache!=='conditional')throw Error('模型目录返回了没有对应内容的 304')
          body=old.body;status=old.status;cache='revalidated'
          effective=new Headers(old.headers)
          effective.delete('age');effective.delete('date')
          for(const [k,v] of res.headers)effective.set(k,v)
        }
        const rule=policy(effective,at),entry={body,status,headers:effective,freshUntil:rule.freshUntil,connectionRef:scope.connectionRef}
        const shareable=status===200&&rule.cacheable&&body.length<=bodyLimit
        await authorize();sharedSignal.throwIfAborted()
        if(shareable)this.save(key,entry)
        else this.remove(key)
        observe(shareable?cache:'bypass',String(res.status),received)
        return {entry,shareable}
      }catch(error){observe(cache,sharedSignal.aborted?'aborted':'failed',received);throw error}
    })
    let flight=this.flights.get(key)
    const joined=!!flight
    if(!flight){
      if(this.flights.size>=8){
        const result=await load(signal)
        await authorize();signal.throwIfAborted();return response(result.entry)
      }
      const controller=new AbortController()
      flight={controller,users:0,promise:load(controller.signal),connectionRef:scope.connectionRef}
      this.flights.set(key,flight)
      const active=flight
      const finished=()=>{if(this.flights.get(key)===active)this.flights.delete(key)}
      flight.promise.then(finished,finished)
    }
    const current=flight
    current.users++
    let stop=()=>{}
    const aborted=new Promise<never>((_,reject)=>{stop=()=>reject(signal.reason);signal.addEventListener('abort',stop,{once:true});if(signal.aborted)stop()})
    try{
      const result=await Promise.race([current.promise,aborted])
      await authorize();signal.throwIfAborted()
      if(joined&&!result.shareable){
        const fresh=await load(signal)
        await authorize();signal.throwIfAborted();return response(fresh.entry)
      }
      if(joined)observe('singleflight','served',0)
      return response(result.entry)
    }finally{
      signal.removeEventListener('abort',stop)
      if(--current.users===0&&this.flights.get(key)===current){
        this.flights.delete(key);current.controller.abort()
      }
    }
  }
}
