import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { availableParallelism, freemem, totalmem } from 'node:os'
import { join,resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { atomic,openLedger,processAlive } from './coordination-db.ts'
import { HippoError,type Task } from './state.ts'
import type { WorkspacePolicy } from './workspace-policy.ts'
import type { GenerationGate,WireRequest } from './request-contract.ts'
import type { Charge } from './continuity.ts'
import type { SubprocessSpawnSpec,SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { ResourceActivity,activitySchema,connectionRef,targetHost,type Owner } from './resource-activity.ts'
import { SystemPressure } from './resource-observer.ts'
export type Slot='host'|'peer'|'worker'|'subagent'|'generation'|'heavy'
const budgetDefaults={tokens:128*1024*1024,requests:1024,bytes:2*1024*1024*1024}
type Limits=Record<Slot|'active'|'processes'|'minFreeMB'|'idleMs'|'maxCpuPercent',number>&typeof budgetDefaults
const epoch=randomUUID()
const count=availableParallelism()
const defaults:Limits={host:Math.max(2,Math.min(6,count)),peer:Math.max(2,Math.min(8,count)),worker:3,subagent:3,generation:3,heavy:Math.max(1,Math.min(2,count)),active:Math.max(3,Math.min(12,count)),processes:32,minFreeMB:128,idleMs:120000,maxCpuPercent:95,...budgetDefaults}
const schema=[
 'CREATE TABLE IF NOT EXISTS resource_options(k INTEGER PRIMARY KEY,v TEXT NOT NULL)',
 'CREATE TABLE IF NOT EXISTS explicit_resource_limits(name TEXT PRIMARY KEY)',
 'CREATE TABLE IF NOT EXISTS resource_slots(id TEXT PRIMARY KEY,kind TEXT NOT NULL,space TEXT NOT NULL,task TEXT NOT NULL,actor TEXT NOT NULL,pid INTEGER NOT NULL,priority INTEGER NOT NULL,created INTEGER NOT NULL,held INTEGER NOT NULL,reason TEXT NOT NULL)',
 'CREATE INDEX IF NOT EXISTS resource_order ON resource_slots(kind,held,priority,created)',
 'CREATE TABLE IF NOT EXISTS physical_usage(id TEXT PRIMARY KEY,space TEXT NOT NULL,task TEXT NOT NULL,agent TEXT NOT NULL,actor TEXT NOT NULL,stage TEXT NOT NULL,tokens INTEGER NOT NULL,bytes INTEGER NOT NULL,cache INTEGER,aux INTEGER NOT NULL)',
 'CREATE INDEX IF NOT EXISTS physical_owner ON physical_usage(space,agent)',
 'CREATE TABLE IF NOT EXISTS physical_sources(id TEXT PRIMARY KEY,space TEXT NOT NULL,agent TEXT NOT NULL)',
 'CREATE INDEX IF NOT EXISTS physical_source_space ON physical_sources(space,agent)',
 'CREATE TABLE IF NOT EXISTS resource_processes(pid INTEGER PRIMARY KEY, epoch TEXT NOT NULL)',
 'CREATE TABLE IF NOT EXISTS telemetry(pid INTEGER PRIMARY KEY,at INTEGER NOT NULL,cpu REAL NOT NULL,rss INTEGER NOT NULL)',
 'CREATE TABLE IF NOT EXISTS focus(k INTEGER PRIMARY KEY,space TEXT NOT NULL)',
 activitySchema
].join(';')
export const desktopHome=(home:string,ws?:string)=>ws?resolve(home,'../..'):home
export class Resources {
  readonly db
  readonly activity:ResourceActivity
  private readonly pressure=new SystemPressure()
  private readonly waiting=new Set<()=>void>()
  private readonly managedStop=new AbortController()
  private readonly managed=new Set<Promise<unknown>>()
  delegations?:import('./workspace-delegations.ts').WorkspaceDelegations
  private readonly generation=new AsyncLocalStorage<string>()
  private sample={at:Date.now(),cpu:process.cpuUsage()}
  constructor(home:string){
    this.db=openLedger(join(home,'resources.sqlite'),schema)
    this.activity=new ResourceActivity(this.db)
    atomic(this.db,()=>{
      const prior=this.db.prepare('SELECT epoch FROM resource_processes WHERE pid=?').get(process.pid)
      if(prior&&prior.epoch!==epoch)this.db.prepare('DELETE FROM resource_slots WHERE pid=?').run(process.pid)
      this.db.prepare('INSERT OR REPLACE INTO resource_processes VALUES(?,?)').run(process.pid,epoch)
    })
  }
  limits():Limits {
    const row=this.db.prepare('SELECT v FROM resource_options WHERE k=1').get()
    const saved=row?JSON.parse(String(row.v)):{}
    return {...defaults,...saved,tokens:saved.tokens??budgetDefaults.tokens,requests:saved.requests??budgetDefaults.requests,bytes:saved.bytes??budgetDefaults.bytes}
  }
  private budgets(policy:WorkspacePolicy){
    const global=this.limits()
    const space={
      tokens:Math.min(global.tokens,policy.tokens??global.tokens),
      requests:Math.min(global.requests,policy.network??global.requests),
      bytes:Math.min(global.bytes,policy.bytes??global.bytes),
    }
    return {global,space,agentTokens:Math.min(space.tokens,policy.agentTokens??space.tokens)}
  }
  confirmMediaCount(wire:WireRequest,task:Task,policy?:WorkspacePolicy){
    if(!wire.mediaInput||wire.countSource!=='utf8-bound')return
    const origin=this.delegations?.source(task)?.policy
    const explicit=Boolean(this.db.prepare("SELECT 1 FROM explicit_resource_limits WHERE name='tokens'").get())
    if(explicit||this.limits().tokens!==budgetDefaults.tokens||policy?.tokens!=null||policy?.agentTokens!=null||origin?.tokens!=null||origin?.agentTokens!=null)
      throw new HippoError('MEDIA_TOKEN_COUNT_UNKNOWN','当前 token 硬限额需要可核实的媒体计数。可改发文字或调整已设限额')
  }
  configure(values:Record<string,unknown>){
    return atomic(this.db,()=>{
      const limits=this.limits()
      for(const [k,v] of Object.entries(values)){
        const value=v===null&&Object.hasOwn(budgetDefaults,k)?budgetDefaults[k as keyof typeof budgetDefaults]:v
        if(!Object.hasOwn(defaults,k)||!Number.isSafeInteger(value)||Number(value)<0)throw new HippoError('RESOURCE_LIMIT','资源配置无效')
        Object.assign(limits,{[k]:value})
        if(k==='tokens'){
          if(v===null)this.db.prepare("DELETE FROM explicit_resource_limits WHERE name='tokens'").run()
          else this.db.prepare("INSERT OR IGNORE INTO explicit_resource_limits VALUES('tokens')").run()
        }
      }
      this.db.prepare('INSERT OR REPLACE INTO resource_options VALUES(1,?)').run(JSON.stringify(limits));return limits
    })
  }
  focus(space:string){this.db.prepare('INSERT OR REPLACE INTO focus VALUES(1,?)').run(space)}
  heartbeat(){
    const at=Date.now(),elapsed=at-this.sample.at
    if(elapsed<500)return
    const cpu=process.cpuUsage(),pct=100*((cpu.user-this.sample.cpu.user)+(cpu.system-this.sample.cpu.system))/(elapsed*1000*count)
    this.db.prepare('INSERT OR REPLACE INTO telemetry VALUES(?,?,?,?)').run(process.pid,at,pct,process.memoryUsage().rss);this.sample={at,cpu}
  }
  private prune(){for(const r of this.db.prepare('SELECT DISTINCT pid FROM resource_slots').all())if(!processAlive(Number(r.pid)))this.db.prepare('DELETE FROM resource_slots WHERE pid=?').run(r.pid!)}
  private admitSlot(kind:Slot,id:string,space:string,task:string,actor:string,priority:number){
    this.prune();this.heartbeat()
    const row=this.db.prepare('SELECT * FROM resource_slots WHERE id=?').get(id)
    if(row&&(row.kind!==kind||row.space!==space||row.task!==task||row.actor!==actor||row.pid!==process.pid))throw new HippoError('RESOURCE_ID','资源身份已变化')
    if(row?.held)return true
    this.db.prepare("INSERT OR IGNORE INTO resource_slots VALUES(?,?,?,?,?,?,?,?,0,'queued')").run(id,kind,space,task,actor,process.pid,priority,Date.now())
    this.db.prepare('UPDATE resource_slots SET priority=? WHERE id=?').run(priority,id)
    const limits=this.limits(), used=(condition:string)=>Number(this.db.prepare('SELECT count(*) AS n FROM resource_slots WHERE held=1 AND '+condition).get()!.n)
    const focus=this.db.prepare('SELECT space FROM focus WHERE k=1').get()?.space??''
    // Among waiting workspaces, the one least recently granted a heavy slot goes next.
    const next=kind==='heavy' ? this.db.prepare(`SELECT q.id FROM resource_slots q WHERE q.kind='heavy' AND q.held=0 AND q.priority<3
      ORDER BY coalesce((SELECT max(a.rowid) FROM resource_activity a WHERE a.space=q.space AND json_extract(a.data,'$.kind')='heavy'),0),
      q.created,q.rowid LIMIT 1`).get()
      :this.db.prepare("SELECT id FROM resource_slots WHERE kind=? AND held=0 AND priority<3 ORDER BY CASE WHEN space=? AND priority<3 THEN 0 ELSE max(priority,1) END, created,rowid LIMIT 1").get(kind,focus)
    let reason=''
    if(priority>=3)reason='suspended'
    else if(kind==='heavy' && this.pressure.read(limits.minFreeMB*1048576,limits.maxCpuPercent).high)reason='system pressure'
    else if(freemem()<limits.minFreeMB*1048576)reason='memory'
    else if(kind!=='heavy' && priority>0 && Number(this.db.prepare('SELECT sum(cpu) cpu FROM telemetry WHERE at>?').get(Date.now()-10000)?.cpu??0)>limits.maxCpuPercent)reason='CPU pressure'
    else if(used("kind='"+kind+"'")>=limits[kind])reason=kind+' capacity'
    else if(['peer','worker','subagent'].includes(kind)&&used("kind IN ('peer','worker','subagent')")>=limits.active)reason='active agent capacity'
    else if(kind==='host'&&used("kind='host'")*2+2>limits.processes)reason='process capacity'
    else if(next?.id!==id)reason='higher priority work'
    this.db.prepare('UPDATE resource_slots SET reason=?,held=? WHERE id=?').run(reason,reason?0:1,id)
    if(kind==='heavy'&&!reason)this.activity.record({id,space,task,generation:epoch,kind:'heavy',purpose:actor,at:Date.now(),outcome:'running',queueMs:Date.now()-Number(row?.created??Date.now())})
    return !reason
  }
  acquire(kind:Slot,id:string,space:string,task:string,actor:string,priority=1){return atomic(this.db,()=>this.admitSlot(kind,id,space,task,actor,priority))}
  async wait(kind:Slot,id:string,space:string,task:string,actor:string,signal:AbortSignal,priority=1){
    try{while(true){
      signal.throwIfAborted()
      if(this.acquire(kind,id,space,task,actor,priority))return
      if(kind!=='heavy'){await delay(125,undefined,{signal});continue}
      // Local releases wake immediately. Other processes share SQLite; bound that retry to one per second.
      await new Promise<void>(done=>{
        const wake=()=>{clearTimeout(timer);this.waiting.delete(wake);signal.removeEventListener('abort',wake);done()}
        const timer=setTimeout(wake,1000)
        this.waiting.add(wake);signal.addEventListener('abort',wake,{once:true});if(signal.aborted)wake()
      })
    }}
    catch(e){this.release(id);throw e}
  }
  startReason(policy:WorkspacePolicy,agent:string){
    const {global,space,agentTokens}=this.budgets(policy),all=this.usage(),local=this.usage(policy.id)
    if(all.tokens>=global.tokens||all.requests>=global.requests||all.bytes>=global.bytes)return 'global budget'
    if(local.tokens>=space.tokens||local.requests>=space.requests||local.bytes>=space.bytes)return 'workspace budget'
    if(this.usage(policy.id,agent).tokens>=agentTokens)return 'agent budget'
    return ''
  }
  park(id:string,space:string,task:string,actor:string,reason:string){
    this.db.prepare("INSERT INTO resource_slots VALUES(?,'peer',?,?,?,?,3,?,0,?) ON CONFLICT(id) DO UPDATE SET priority=3,held=0,reason=excluded.reason").run(id,space,task,actor,process.pid,Date.now(),reason)
  }
  async generationTurn<T>(space:string,task:string,actor:string,signal:AbortSignal,work:()=>Promise<T>){
    const id='generation/'+randomUUID(),start=Date.now()
    await this.wait('generation',id,space,task,actor,signal,1)
    this.activity.record({id,space,task,generation:epoch,kind:'queue',purpose:'generation',at:Date.now(),queueMs:Date.now()-start,outcome:'admitted'})
    try{return await this.generation.run(space+'/'+task,work)}finally{this.release(id)}
  }
  release(id:string){
    this.db.prepare('DELETE FROM resource_slots WHERE id=? AND pid=?').run(id,process.pid)
    if(id.startsWith('heavy/'))for(const wake of this.waiting)wake()
  }
  runManaged(subprocess:Pick<SubprocessRuntime,'spawn'>,owner:Owner,purpose:string,spec:SubprocessSpawnSpec,signal:AbortSignal){
    const combined=AbortSignal.any([signal,this.managedStop.signal])
    const running=this.runCommand(subprocess,owner,purpose,spec,combined)
    this.managed.add(running)
    const finished=()=>{this.managed.delete(running)}
    void running.then(finished,finished)
    return running
  }
  async stopManaged(){
    this.managedStop.abort()
    await Promise.allSettled(this.managed)
  }
  private async runCommand(subprocess:Pick<SubprocessRuntime,'spawn'>,owner:Owner,purpose:string,spec:SubprocessSpawnSpec,signal:AbortSignal){
    const id='heavy/'+randomUUID(),queued=Date.now()
    try{await this.wait('heavy',id,owner.space,owner.task,purpose,signal)}
    catch(error){this.activity.record({...owner,id,kind:'queue',purpose,at:Date.now(),queueMs:Date.now()-queued,outcome:'cancelled before admission'});throw error}
    const start=Date.now(),queueMs=start-queued
    let outcome='failed to start',occupied=false
    this.activity.record({...owner,id,kind:'heavy',purpose,at:start,queueMs,outcome:'running'})
    try{
      signal.throwIfAborted()
      const handle=subprocess.spawn({...spec,signal})
      occupied=true
      let result
      try {
        outcome='failed'
        result=await handle.done
        outcome=result.exitCode===0?'completed':'failed'
      }finally{
        // A finished root or an aborted wait is not evidence that its descendants have exited.
        const terminate=()=>handle.terminate()
        try{
          signal.addEventListener('abort',terminate,{once:true})
          if(signal.aborted)terminate()
          occupied=!await handle.waitForExit()
        }finally{
          signal.removeEventListener('abort',terminate)
          if(occupied)outcome='termination unknown'
          else if(signal.aborted)outcome='cancelled; range empty'
        }
      }
      if(occupied)throw new HippoError('PROCESS_RANGE_UNKNOWN','进程组退出结果仍未确认')
      signal.throwIfAborted()
      return {result,stdout:handle.collected.stdout?.readFrom(0),stderr:handle.collected.stderr?.readFrom(0)}
    }finally{
      this.activity.record({...owner,id,kind:'heavy',purpose,at:Date.now(),queueMs,durationMs:Date.now()-start,outcome})
      if(!occupied)this.release(id)
    }
  }
  observeModel(space:string,task:Task,prior:Task){this.activity.model(space,task,prior)}
  summary(space?:string,task?:string){
    const where=space===undefined?'':task===undefined?' WHERE space=?':' WHERE space=? AND task=?'
    const values=space===undefined?[]:task===undefined?[space]:[space,task]
    const rows=this.db.prepare('SELECT kind,space,task,actor,held,reason,pid,created FROM resource_slots'+where+' ORDER BY created DESC LIMIT 128').all(...values)
    const limits=this.limits()
    this.heartbeat();return {pid:process.pid,hostGeneration:epoch,launcherPid:process.ppid,limits,slots:rows,usage:this.usage(space),cpu:process.cpuUsage(),rss:process.memoryUsage().rss,free:freemem(),total:totalmem(),parallelism:count,pressure:this.pressure.read(limits.minFreeMB*1048576,limits.maxCpuPercent),activity:this.activity.list(space,task)}
  }
  usage(space?:string,agent?:string){
    const condition='space=?'+(agent?' AND agent=?':'')
    const where=space?' WHERE ('+condition+') OR id IN (SELECT id FROM physical_sources WHERE '+condition+')':''
    const values=space?(agent?[space,agent]:[space]):[]
    const r=this.db.prepare("SELECT count(*) requests,coalesce(sum(tokens),0) tokens,coalesce(sum(bytes),0) bytes,coalesce(sum(cache),0) cached,coalesce(sum(stage='unknown' OR stage='reserved'),0) unsettled FROM physical_usage"+where).get(...values,...values)!
    return {requests:Number(r.requests),tokens:Number(r.tokens),bytes:Number(r.bytes),cached:Number(r.cached),unsettled:Number(r.unsettled)}
  }
  reserve(policy:WorkspacePolicy,t:Task,id:string,actor:string,tokens:number,bytes:number,aux=false){
    atomic(this.db,()=>{
      const prior=this.db.prepare('SELECT * FROM physical_usage WHERE id=?').get(id)
      if(prior){if(prior.space===policy.id&&prior.task===t.id&&prior.actor===actor&&prior.stage==='reserved')return;throw new HippoError('RESOURCE_ID','请求身份冲突')}
      const owner=String(t.agentId),{global,space,agentTokens}=this.budgets(policy)
      const source=this.delegations?.source(t)
      if(source?.policy){
        const caps=this.budgets(source.policy),used=this.usage(source.space),agent=this.usage(source.space,source.agent)
        if(used.requests+1>caps.space.requests||used.tokens+tokens>caps.space.tokens||used.bytes+bytes>caps.space.bytes||agent.tokens+tokens>caps.agentTokens)
          throw new HippoError('RESOURCE_BUDGET','原工作区或成员的共享额度不足')
      }
      for(const [used,cap] of [[this.usage(),global],[this.usage(policy.id),space],[this.usage(policy.id,owner),{tokens:agentTokens,requests:null,bytes:null}]] as const){
        if(cap.tokens!=null&&used.tokens+tokens>cap.tokens||cap.requests!=null&&used.requests+1>cap.requests||cap.bytes!=null&&used.bytes+bytes>cap.bytes)throw new HippoError('RESOURCE_BUDGET','全局、工作区或成员额度不足。已保留既有回执')
      }
      if(this.generation.getStore()!==policy.id+'/'+t.id && !this.admitSlot('generation','send/'+id,policy.id,t.id,actor,1))throw new HippoError('GENERATION_BUSY','模型并发额度正在使用')
      this.db.prepare("INSERT INTO physical_usage VALUES(?,?,?,?,?,'reserved',?,?,NULL,?)").run(id,policy.id,t.id,owner,actor,tokens,bytes,aux?1:0)
      if(source)this.db.prepare('INSERT OR REPLACE INTO physical_sources VALUES(?,?,?)').run(id,source.space,source.agent)
    })
  }
  finish(id:string,stage:string,tokens?:number,bytes?:number,cache?:number){
    atomic(this.db,()=>{
      if(stage==='unsent')this.db.prepare("DELETE FROM physical_usage WHERE id=? AND stage='reserved'").run(id)
      else this.db.prepare("UPDATE physical_usage SET stage=?,tokens=coalesce(?,tokens),bytes=coalesce(?,bytes),cache=coalesce(?,cache) WHERE id=? AND stage IN ('reserved','unknown')").run(stage,tokens??null,bytes??null,cache??null,id)
      this.release('send/'+id)
    })
  }
  localGate(policy:WorkspacePolicy,t:Task,charge:Charge,guard:()=>void):GenerationGate {
    let active:string|undefined,sent=false,ordinal=0
    let route='',start=0
    const observe=(outcome:string,traffic?:{measured:boolean;sent:number;received:number})=>{
      if(active&&sent)this.activity.record({id:active,space:policy.id,task:t.id,generation:charge.window,kind:'network',purpose:'generation',at:Date.now(),
        host:targetHost(route),connectionRef:connectionRef(charge.model),method:'POST',cache:'bypass',outcome,durationMs:Date.now()-start,
        sentBytes:traffic?.measured?traffic.sent:null,receivedBytes:traffic?.measured?traffic.received:null})
    }
    const abort=(_error:unknown,traffic?:{measured:boolean;sent:number;received:number})=>{
      observe('unknown',traffic)
      if(active)this.finish(active,sent?'unknown':'unsent')
      active=undefined;sent=false
    }
    return {
      admit:(wire:WireRequest)=>{
        guard();this.delegations?.assertSending(t)
        this.confirmMediaCount(wire,t,policy)
        if(active)throw new HippoError('ATTEMPT_DUPLICATE','已有未结束的本机传输')
        const id=ordinal++===0?charge.id:randomUUID()
        this.reserve(policy,t,id,charge.actor,wire.input+wire.output,wire.bytes+1000000+65536)
        active=id;sent=false
        return {id,dispatch:final=>{guard();this.delegations?.assertSending(t);if(active!==id||sent||JSON.stringify(final)!==JSON.stringify(wire))throw new HippoError('WIRE_CHANGED','最终传输内容已变化');sent=true;route=wire.provider;start=Date.now();observe('dispatched')}}
      },
      fail:abort,
      observe:(response,bytes)=>{
        if(!active||!sent)throw new HippoError('WIRE_MISSING','缺少发送回执')
        const usage=(response as {usage?:{prompt_tokens?:number;completion_tokens?:number;prompt_tokens_details?:{cached_tokens?:number}}})?.usage
        const valid=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>=0
        observe('settled',bytes)
        this.finish(active,'observed',valid(usage?.prompt_tokens)&&valid(usage?.completion_tokens)?usage!.prompt_tokens!+usage!.completion_tokens!:undefined,
          bytes.measured?bytes.sent+bytes.received:undefined,valid(usage?.prompt_tokens_details?.cached_tokens)?usage!.prompt_tokens_details!.cached_tokens:undefined)
        active=undefined
      }
    }
  }
  before(policy:WorkspacePolicy,t:Task,old:Task,event:string){
    if(event==='model.reserved'||event==='model.admitted')for(const c of t.runtime!.charges)if(!c.workspaceWire&&!old.runtime!.charges.some(o=>o.id===c.id)){
      const wire=c.attempt?.wire
      this.reserve(policy,t,c.id,c.actor,wire?wire.input+wire.output:32*1048576+4096,(wire?.bytes??32*1048576)+2*1048576+65536)
    }
    if(event==='model.aux-dispatched')for(const a of t.runtime!.providerAuxiliary??[])if(!old.runtime!.providerAuxiliary?.some(o=>o.id===a.id))this.reserve(policy,t,a.id,a.actor,0,a.bytes+(a.kind==='count'?8192:2*1048576)+65536,true)
  }
  settle(c:Charge){
    if(c.state==='reserved')return
    this.finish(c.id,c.state,c.state==='observed'&&c.input!==undefined&&c.output!==undefined?c.input+c.output:undefined,
      c.state==='observed'&&c.wireIn!==undefined&&c.wireOut!==undefined?c.wireIn+c.wireOut:undefined,c.cached)
  }
  after(t:Task,old?:Task){
    for(const c of t.runtime?.charges??[]){
      if(c.workspaceWire){if(c.state==='unknown')this.finish(c.id,'unknown')}
      else if(c.state!=='reserved')this.settle(c)
    }
    for(const c of old?.runtime?.charges??[])if(!t.runtime?.charges.some(n=>n.id===c.id)&&c.attempt?.stage==='admitted')this.finish(c.id,'unsent')
    for(const a of t.runtime?.providerAuxiliary??[])if(a.stage!=='dispatched')this.finish(a.id,a.stage)
  }
  close(){this.db.prepare('DELETE FROM telemetry WHERE pid=?').run(process.pid);this.db.close()}
}
