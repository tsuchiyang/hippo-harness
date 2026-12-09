import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { Resources } from './resource-scheduler.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { HippoError } from './state.ts'
import type { Config } from './service.ts'
import type { ComposerUpload } from './composer-input.ts'
import type { Workspace } from './workspace-catalog.ts'

interface Host {
  child: ChildProcessWithoutNullStreams
  ready: Promise<string>
  closed: Promise<void>
  token: string
  refs:number
  last:number
  draining?:Promise<boolean>
}
// Only the desktop supervisor holds these credentials. Each profile owns its own DSH Session service.
export class WorkspaceHosts {
  private hosts = new Map<string,Host>()
  private closing = false
  readonly resources:Resources
  onActiveTick?:()=>void
  private timer:ReturnType<typeof setInterval>
  constructor(private config: Config, private overlays: string[]) {
    this.resources=new Resources(config.home)
    this.timer=setInterval(()=>{
      if(this.closing)return
      if(this.hosts.size)this.onActiveTick?.()
      void this.reclaim(false).catch(()=>{})
    },5000)
    this.timer.unref()
  }
  private async reclaim(force:boolean){
    const idle=this.resources.limits().idleMs
    for(const h of [...this.hosts.values()].sort((a,b)=>a.last-b.last)){
      if(h.refs||h.draining||!force&&Date.now()-h.last<idle)continue
      const check=async()=>{
        const origin=await h.ready
        const res=await fetch(origin+'/api',{method:'POST',headers:{'X-Hippo-Token':h.token,'Content-Type':'application/json'},body:JSON.stringify({op:'host.idle'}),signal:AbortSignal.timeout(5000)})
        if(!res.ok||!(await res.json()).idle||h.refs)return false
        h.child.stdin.end();await h.closed;return true
      }
      h.draining=check().catch(()=>false)
      try{if(await h.draining)return true}finally{delete h.draining}
    }
    return false
  }
  private start(space: Workspace): Host {
    const existing = this.hosts.get(space.id)
    if (existing) return existing
    if (this.closing) throw new HippoError('SERVICE_CLOSING','工作台正在关闭')
    const c = this.config, token = randomBytes(32).toString('hex')
    const args = ['-I','-B',join(import.meta.dirname,'launch.py'),'--backend-only','--workspace-child',
      '--home',join(c.home,'workspaces',space.id),'--node',c.node,'--runtime',c.runtime,'--python',c.python,
      '--window-binding',c.windowBinding ?? 'legacy','--request-binding',c.requestBinding ?? 'legacy',
      '--tool-binding',c.toolBinding ?? 'legacy','--window-bytes',String(c.windowBytes ?? 96000)]
    if (c.allowModelConnections) args.push('--allow-model-connections')
    if (c.operationOrigin) args.push('--operation-origin',c.operationOrigin)
    for (const overlay of this.overlays) args.push('--plugin-patch',overlay)
    const child = spawn(c.python,args,{windowsHide:true,stdio:'pipe',env:{...process.env,
      HIPPO_DESKTOP_TOKEN:token,HIPPO_CHILD_WORKSPACE:JSON.stringify(space)}})
    child.stdin.on('error',()=>{})
    let rejectStart: (e:Error)=>void = ()=>{}
    const ready = new Promise<string>((resolve,reject)=>{
      rejectStart = reject
      const lines = createInterface({input:child.stdout})
      lines.on('line',line=>{
        try {
          const msg = JSON.parse(line)
          if (msg.ready === true && typeof msg.origin === 'string' && /^http:\/\/127\.0\.0\.1:\d+$/u.test(msg.origin)) resolve(msg.origin)
        } catch { /* The launcher also writes diagnostics. */ }
      })
    })
    let diagnostic = ''
    child.stderr.on('data',data=>{diagnostic=(diagnostic + String(data)).slice(-1200)})
    const closed = new Promise<void>(resolve=>{
      const done = () => {
        rejectStart(new HippoError('WORKSPACE_START','工作区宿主已退出。'+diagnostic.trim()))
        if (this.hosts.get(space.id)?.child === child){this.hosts.delete(space.id);this.resources.release('host/'+space.id)}
        resolve()
      }
      child.once('error',done)
      child.once('close',done)
    })
    const host:Host = {child,ready,closed,token,refs:0,last:Date.now()}
    this.hosts.set(space.id,host)
    return host
  }
  async request(space:Workspace,body?:Record<string,unknown>,signal?:AbortSignal) {
    if (String(body?.op).startsWith('host.') || body?.op === 'shutdown' || String(body?.op).startsWith('workspace.') && body?.op !== 'workspace.lifecycle') throw new HippoError('WORKSPACE_OPERATION','请选择有效的工作区操作')
    return this.forward(space,body,signal)
  }
  /** These operations authenticate as the supervisor and are never proxied from the renderer. */
  control(space:Workspace,body:Record<string,unknown>,signal?:AbortSignal) {
    if (!['host.model-export','host.model-inherit','host.maintenance-receipt','host.m2a-policy','host.m2a-ready','host.m2a-accept','host.m2a-bound','host.m2a-material','host.m2a-input','host.m2a-receive','host.m2a-control'].includes(String(body.op))) throw new HippoError('WORKSPACE_OPERATION','无效的宿主管理操作')
    return this.forward(space,body,signal)
  }
  private forward(space:Workspace,body?:Record<string,unknown>,signal?:AbortSignal) {
    return this.withHost(space, body ? 0 : 2, signal, (origin, token) => fetch(origin + (body ? '/api' : '/api/snapshot'), {
      method: body ? 'POST' : 'GET', redirect: 'error', headers: {'X-Hippo-Token':token, 'Content-Type':'application/json'},
      ...(body ? {body:JSON.stringify(body)} : {}), ...(signal ? {signal} : {})
    }))
  }
  async upload(space: Workspace, upload: ComposerUpload, signal: AbortSignal) {
    return this.withHost(space, 0, signal, (origin, token) => fetch(origin + '/api/attachments', {
      method: 'POST', redirect: 'error', signal, body: upload.bytes,
      headers: {'X-Hippo-Token':token, 'Content-Type':upload.mediaType, 'X-Hippo-Attachment-Name':encodeURIComponent(upload.name)}
    }))
  }
  prepare(space: Workspace) {
    if (this.closing || this.hosts.has(space.id)) return
    const slot = 'host/' + space.id
    // An open page can overlap its setup with host startup when capacity is free.
    try {
      if (this.resources.acquire('host', slot, space.id, '', 'host', 1)) {
        void this.start(space).ready.catch(() => {})
        return
      }
    } catch { /* A foreground request can still start the host normally. */ }
    this.resources.release(slot)
  }
  private async withHost(space: Workspace, priority: number, signal: AbortSignal | undefined, run: (origin: string, token: string) => Promise<Response>) {
    let host:Host
    try{for(;;){
      signal?.throwIfAborted()
      if(this.closing)throw new HippoError('SERVICE_CLOSING','工作台正在退出')
      const existing=this.hosts.get(space.id)
      if(existing?.draining){await existing.draining;continue}
      if(existing){host=existing;break}
      if(this.resources.acquire('host','host/'+space.id,space.id,'','host',priority)){host=this.start(space);break}
      if(!await this.reclaim(true))await delay(150,undefined,{signal})
    }}catch(e){if(!this.hosts.has(space.id))this.resources.release('host/'+space.id);throw e}
    host.refs++
    try{
      const interrupted = signal && Promise.withResolvers<never>()
      using _abort = signal && interrupted ? addAbortListener(signal, () => interrupted.reject(signal.reason)) : undefined
      const origin = await (interrupted ? Promise.race([host.ready, interrupted.promise]) : host.ready)
      signal?.throwIfAborted()
      const response = await run(origin, host.token)
      const value = await response.json()
      if (!response.ok) throw new HippoError(value?.error?.code ?? 'WORKSPACE_REQUEST',value?.error?.message ?? '工作区请求失败')
      return value
    }finally{host.refs--;host.last=Date.now()}
  }
  async close() {
    clearInterval(this.timer);this.closing = true
    const hosts = [...this.hosts.values()]
    for (const h of hosts) h.child.stdin.end()
    await Promise.all(hosts.map(h=>h.closed))
    this.resources.close()
  }
  async maintenanceIdle(){
    for(const h of this.hosts.values()){
      if(h.refs||h.draining)return false
      const origin=await h.ready
      const r=await fetch(origin+'/api',{method:'POST',headers:{'X-Hippo-Token':h.token,'Content-Type':'application/json'},
        body:JSON.stringify({op:'host.idle'}),signal:AbortSignal.timeout(4500)})
      if(!r.ok||!(await r.json()).idle||h.refs)return false
    }
    return true
  }
}
