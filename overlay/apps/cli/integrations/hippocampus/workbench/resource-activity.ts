import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChildProcess } from 'node:child_process'
import { observeChild } from './resource-observer.ts'
import type { Task } from './state.ts'

export type Owner = {space:string;task:string;generation:string}
export interface Activity extends Owner {
  id:string;kind:'network'|'process'|'heavy'|'queue'|'validation';purpose:string;at:number;outcome:string
  host?:string;connectionRef?:string;method?:string;sentBytes?:number|null;receivedBytes?:number|null;cache?:string
  durationMs?:number;queueMs?:number;pid?:number;created?:string;rssBytes?:number|null;privateBytes?:number|null
  peakRssBytes?:number|null;rssGrowthBytes?:number|null;cpuMs?:number|null
}
const limit=256
export const activitySchema=`CREATE TABLE IF NOT EXISTS resource_activity(id TEXT PRIMARY KEY,space TEXT NOT NULL,task TEXT NOT NULL,at INTEGER NOT NULL,data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS resource_activity_owner ON resource_activity(space,task,at);
CREATE TRIGGER IF NOT EXISTS resource_activity_bound AFTER INSERT ON resource_activity BEGIN
 DELETE FROM resource_activity WHERE rowid IN (SELECT rowid FROM resource_activity ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET ${limit});
END`

export function targetHost(url:string) {
  try {return new URL(url).host} catch {return ''}
}
export function connectionRef(model:string) {
  const provider=model.split(':')[1]
  if(model.startsWith('local:')&&/^\d{1,5}$/u.test(provider??''))return 'local:'+provider
  if(model.startsWith('dsh:')&&/^[a-zA-Z][a-zA-Z\d_-]{0,63}$/u.test(provider??''))return 'dsh:'+provider
  return model.startsWith('gpt-')?'saved-openai':'provider'
}
export class ResourceActivity {
  private dropped=0
  constructor(private db:DatabaseSync){}
  record(event:Activity) {
    try {
      this.db.prepare('INSERT INTO resource_activity VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET at=excluded.at,data=excluded.data').run(event.id,event.space,event.task,event.at,JSON.stringify(event))
    } catch {this.dropped++} // Observation must never change an operation's authorization or receipt.
  }
  list(space?:string,task?:string) {
    const where=space===undefined?'':task===undefined?' WHERE space=?':' WHERE space=? AND task=?'
    const args=space===undefined?[]:task===undefined?[space]:[space,task]
    const rows=this.db.prepare('SELECT data FROM resource_activity'+where+' ORDER BY at DESC,rowid DESC LIMIT 48').all(...args)
    return {retained:limit,dropped:this.dropped,events:rows.map(row=>JSON.parse(String(row.data)) as Activity)}
  }
  evidence(space:string,task:string,from:number,to:number){
    const events=this.list(space,task).events.filter(e=>e.at>=from&&e.at<=to)
    if(!events.length)return
    const processes=events.flatMap(e=>e.peakRssBytes==null?[]:[e.peakRssBytes])
    return {from:new Date(from).toISOString(),to:new Date(to).toISOString(),samples:events.length,
      observedQueueMs:events.reduce((sum,e)=>sum+(e.queueMs??0),0),observedHeavyMs:events.filter(e=>e.kind==='heavy').reduce((sum,e)=>sum+(e.durationMs??0),0),
      observedPeakRssBytes:processes.length?Math.max(...processes):null,reusedChecks:events.filter(e=>e.kind==='validation'&&e.outcome==='reused').length}
  }
  process(child:ChildProcess,owner:Owner) {
    const pid=child.pid
    if (!pid) return
    const counter=observeChild(pid), start=Date.now(), id='process/'+randomUUID()
    let first:number|null=null,peak:number|null=null,last=counter?.read()
    const sample=(outcome:string)=>{
      last=counter?.read()??last
      const rss=last?.rssBytes
      if(rss!=null){first??=rss;peak=Math.max(peak??0,rss)}
      this.record({...owner,id,kind:'process',purpose:'runtime-worker',at:Date.now(),durationMs:Date.now()-start,outcome,pid,
        ...(last?{...last,rssGrowthBytes:rss!=null&&first!==null?rss-first:null,peakRssBytes:peak}:{})})
    }
    sample('running')
    const timer=setInterval(()=>sample('running'),5000);timer.unref()
    child.once('close',()=>{clearInterval(timer);try{sample('exited')}finally{counter?.close()}})
  }
  model(space:string,task:Task,prior:Task) {
    const priorCharges=new Map(prior.runtime?.charges?.map(c=>[c.id,c]))
    for(const c of task.runtime?.charges??[]){
      const a=c.attempt
      if(!a?.dispatchedAt)continue
      const old=priorCharges.get(c.id)
      if(old?.attempt?.stage===a.stage&&old.wireIn===c.wireIn&&old.wireOut===c.wireOut)continue
      const start=Date.parse(a.dispatchedAt),at=c.end?Date.parse(c.end):start
      this.record({id:c.id,space,task:task.id,generation:a.windowId+'/'+a.generation,kind:'network',purpose:'generation',at,
        host:targetHost(a.wire.provider),connectionRef:connectionRef(c.model),method:'POST',outcome:a.stage,cache:'bypass',
        sentBytes:c.wireOut??null,receivedBytes:c.wireIn??null,...(c.end?{durationMs:Math.max(0,at-start)}:{})})
    }
    const priorAux=new Map(prior.runtime?.providerAuxiliary?.map(a=>[a.id,a.stage]))
    for(const a of task.runtime?.providerAuxiliary??[]){
      if(priorAux.get(a.id)===a.stage)continue
      this.record({id:a.id,space,task:task.id,generation:a.windowId,kind:'network',purpose:a.kind,at:Date.now(),
        host:targetHost(a.url),connectionRef:connectionRef(task.compose?.modelId??''),method:a.method,outcome:a.stage,
        cache:'bypass',sentBytes:a.stage==='response'?a.bytes:null,receivedBytes:null,
        ...(a.stage==='dispatched'?{}:{durationMs:Math.max(0,Date.now()-Date.parse(a.dispatchedAt))})})
    }
  }
}
