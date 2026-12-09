import {spawn} from 'node:child_process'
import {timingSafeEqual} from 'node:crypto'
import {existsSync,readFileSync,readdirSync,writeFileSync,renameSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {HippoError,type Task} from './state.ts'
import {writeDatabase} from './write-coordinator.ts'
import type {Resources} from './resource-scheduler.ts'
import type {SubprocessRuntime} from '@deepseek-ai/dsh-subprocess'

interface Hooks {
  idle():Promise<boolean>
  snapshot():unknown
  receipt(workspaceId:string,taskId:string,id:string,message:string):Promise<void>
}
interface Job {
  id:string;project:string;title:string;created:number;status:string;message:string
  taskId?:string;workspaceId:string
}
const assetName=/^ui\/(?:[a-z][a-z0-9-]*\.(?:js|css)|compose\.html)$/u
const idPattern=/^[0-9a-f]{32}$/u
const readonlyOps=new Set(['workspace.list','workspace.board','workspace.summary','workspace.resources','desktop.options','desktop.about',
  'model.list','settings.permissions','settings.permission-tools','settings.extensions','native.skills','events.wait','task.export',
  'maintenance.status','maintenance.health','maintenance.handoff','maintenance.resume','maintenance.receipts'])
function json<T>(path:string):T{return JSON.parse(readFileSync(path,'utf8')) as T}

export class Maintenance {
  private readonly state:string
  private readonly key:string|undefined
  private readonly files:Record<string,{sha:string}>
  private readonly release:string|null
  private frozen=false
  private active=0
  private building=false
  private activeBuild?:{id:string;space:string;cancel:AbortController;done:Promise<unknown>}
  private handoff=false
  constructor(private home:string,private python:string,private node:string,private base:string,private root:boolean,
    private runner:{resources:Resources;subprocess:Pick<SubprocessRuntime,'spawn'>}){
    this.state=join(home,'maintenance')
    this.key=process.env.HIPPO_MAINTENANCE_KEY
    delete process.env.HIPPO_MAINTENANCE_KEY
    const selected=process.env.HIPPO_MAINTENANCE_RELEASE
    this.release=selected&&idPattern.test(selected)?selected:null
    this.files=this.release&&root?json<{files:Record<string,{sha:string}>}>(join(this.state,'releases',this.release,'manifest.json')).files:{}
    this.frozen=process.env.HIPPO_MAINTENANCE_TRIAL==='1'
    delete process.env.HIPPO_MAINTENANCE_TRIAL
  }
  asset(name:string){
    const file=this.files['ui/'+name]
    return file&&/^[0-9a-f]{64}$/u.test(file.sha)?join(this.state,'blobs',file.sha):join(this.base,'ui',name)
  }
  guard(op:unknown){
    if(this.frozen&&!readonlyOps.has(String(op)))throw new HippoError('MAINTENANCE_HANDOFF','工作台正在安全交接，请稍后继续')
  }
  enter(op:unknown){
    this.guard(op)
    if(readonlyOps.has(String(op)))return ()=>{}
    this.active++
    let finished=false
    return ()=>{if(!finished){finished=true;this.active--}}
  }
  private jobs(state=this.state){
    const jobs=join(state,'jobs')
    if(!existsSync(jobs))return []
    return readdirSync(jobs).filter(id=>idPattern.test(id)&&existsSync(join(jobs,id,'job.json'))).map(id=>{
      const path=join(jobs,id)
      return {...json<Job>(join(path,'job.json')),...(existsSync(join(path,'status.json'))?json<Job>(join(path,'status.json')):{})}
    }).sort((a,b)=>b.created-a.created)
  }
  forTask(workspaceId:string,taskId:string|undefined,desktopHome:string){
    const jobs=this.jobs(join(desktopHome,'maintenance')).filter(job=>job.workspaceId===workspaceId&&(!taskId||job.taskId===taskId))
    return {supervised:this.root?Boolean(this.key):null,jobs:jobs.slice(0,60).map(({id,title,status,message})=>({id,title,status,message}))}
  }
  private blockers(){
    const spaces=join(this.home,'workspaces'),stores=[this.home,...(existsSync(spaces)?readdirSync(spaces,{withFileTypes:true}).filter(d=>d.isDirectory()&&!d.isSymbolicLink()).map(d=>join(spaces,d.name)):[])]
    const tasks=new Set<string>(),owners=new Set<number>(),paths=new Set<string>()
    for(const home of stores){
      const path=join(home,'workbench.sqlite')
      if(!existsSync(path))continue
      paths.add(resolve(path).toLowerCase())
      const db=new DatabaseSync(path,{readOnly:true})
      try{
        const row=db.prepare('SELECT body FROM state WHERE id=1').get()
        const pid=db.prepare('SELECT pid FROM ownership WHERE id=1').get()?.pid
        if(typeof pid==='number')owners.add(pid)
        const entries=row?(JSON.parse(String(row.body)).tasks as Task[]):[]
        for(const task of entries){
          tasks.add(task.id)
          if(task.runtime?.operations.some(o=>o.status==='issued'||o.status==='unknown')||
            task.runtime?.toolOperations?.some(o=>o.effect!=='read-only'&&['ADMITTED','EXECUTING','UNKNOWN'].includes(o.phase)))
            return '任务 '+task.id+' 有待核对的外部副作用'
        }
      }finally{db.close()}
    }
    const file=writeDatabase(this.home)
    if(!existsSync(file))return
    const db=new DatabaseSync(file,{readOnly:true})
    try{
      const writers=db.prepare('SELECT l.id,l.pid,w.scope FROM legacy_writers l LEFT JOIN writer_owners w USING(id)').all()
      for(const row of writers){
        if(owners.has(Number(row.pid))||tasks.has(String(row.id).replace(/^direct\//u,'')))return '项目仍有未交还的写权'
        if(row.scope){
          const scope=JSON.parse(String(row.scope))
          if(scope[0]&&paths.has(resolve(JSON.parse(scope[0])[0]).toLowerCase()))return '项目仍有未交还的写权'
        }
      }
      const held=db.prepare('SELECT m.task FROM merge_ops m JOIN merge_leases l ON m.id=l.op').all()
      if(held.some(row=>tasks.has(String(row.task))))return '项目合并尚未释放写权'
    }finally{db.close()}
    return
  }
  private authorize(value:unknown){
    if(!this.key||typeof value!=='string'||value.length!==64||!timingSafeEqual(Buffer.from(this.key),Buffer.from(value,'ascii')))
      throw new HippoError('MAINTENANCE_CONTROL','此操作仅供独立维护启动器使用')
  }
  private worker(body:Record<string,unknown>){
    return new Promise<unknown>((accept,reject)=>{
      const child=spawn(this.python,['-I','-B',join(this.base,'maintenance_build.py'),this.home,this.node],
        {stdio:'pipe',windowsHide:true,timeout:90000})
      let output=''
      child.stdout.on('data',data=>{output+=data.toString()})
      child.stderr.resume()
      child.on('error',reject);child.stdin.on('error',()=>{})
      child.once('close',code=>{
        try{
          const result=JSON.parse(output)
          if(code!==0||result.error)throw new Error(result.error||'维护构建失败')
          accept(result)
        }catch(error){reject(error instanceof Error?error:new Error('维护构建未返回结果'))}
      })
      child.stdin.end(JSON.stringify(body))
    })
  }
  private async build(body:Record<string,unknown>,job:Job,signal:AbortSignal){
    const {result,stdout}=await this.runner.resources.runManaged(this.runner.subprocess,
      {space:job.workspaceId,task:job.taskId??job.id,generation:job.id},'maintenance.build',{
        argv:[this.python,'-I','-B',join(this.base,'maintenance_build.py'),this.home,this.node],
        cwd:this.base,stdio:{stdin:{data:JSON.stringify(body)},stdout:{maxBytes:512*1024},stderr:{maxBytes:8192}},graceMs:1500,
      },AbortSignal.any([signal,AbortSignal.timeout(90000)]))
    if(!stdout||stdout.lossy)throw Error('维护结果超过读取上限')
    const response=JSON.parse(stdout.text)
    if(result.exitCode!==0||response.error)throw Error(response.error||'维护构建失败')
    return response
  }
  async dispatch(body:Record<string,unknown>,hooks:Hooks){
    if(!this.root)throw new HippoError('MAINTENANCE_SCOPE','请从桌面主工作台发起维护')
    const op=String(body.op)
    const workspace=String(body.workspaceId??'legacy')
    if(op==='maintenance.status')return {available:Boolean(this.key),release:this.release,frozen:this.frozen,buildingId:this.activeBuild?.space===workspace?this.activeBuild.id:null,
      files:[...(existsSync(join(this.base,'hippo.mjs'))?['hippo.mjs']:[]),...readdirSync(join(this.base,'ui')).map(n=>'ui/'+n).filter(n=>assetName.test(n)).sort()],jobs:this.jobs().filter(job=>job.workspaceId===workspace).slice(0,60)}
    if(['maintenance.health','maintenance.handoff','maintenance.resume','maintenance.receipts'].includes(op)){
      this.authorize(body.key)
      if(op==='maintenance.health')return {release:this.release,pid:process.pid,data:hooks.snapshot(),frozen:this.frozen}
      if(op==='maintenance.resume'){this.frozen=false;return {ready:true}}
      if(op==='maintenance.receipts'){
        for(const job of this.jobs().filter(j=>['confirmed','rolled-back','rejected'].includes(j.status)&&j.taskId)){
          const marker=join(this.state,'jobs',job.id,'delivered.json')
          if(existsSync(marker))continue
          await hooks.receipt(job.workspaceId,job.taskId!,job.id,job.message)
          writeFileSync(marker+'.tmp',JSON.stringify({time:new Date().toISOString()}));renameSync(marker+'.tmp',marker)
        }
        return {ready:true}
      }
      if(this.handoff)return {ready:false,message:'正在核对任务'}
      this.handoff=true
      this.frozen=true
      try{
        const message=this.active||this.building||!await hooks.idle()?'正在等待活动任务或操作退出':this.blockers()
        if(message){this.frozen=false;return {ready:false,message}}
        return {ready:true}
      }catch(error){this.frozen=false;throw error}
      finally{this.handoff=false}
    }
    this.guard(op)
    if(!this.key)throw new HippoError('MAINTENANCE_OFFLINE','请从 Hippo 桌面启动器打开工作台以进行维护')
    if(!['maintenance.checkout','maintenance.patch','maintenance.build','maintenance.activate','maintenance.cancel'].includes(op))throw new HippoError('MAINTENANCE_OPERATION','无效的维护操作')
    const job=op==='maintenance.checkout'?undefined:this.jobs().find(job=>job.id===body.id&&job.workspaceId===workspace)
    if(op!=='maintenance.checkout'&&!job)
      throw new HippoError('MAINTENANCE_SCOPE','此工作区没有该维护任务')
    if(op==='maintenance.cancel'&&this.activeBuild?.id===body.id&&this.activeBuild?.space===workspace){
      const running=this.activeBuild
      running.cancel.abort()
      try{await running.done}catch(error){if(error!==running.cancel.signal.reason)throw error}
      return {stopped:true,id:job!.id}
    }
    if(this.building)throw new HippoError('MAINTENANCE_BUSY','另一个维护操作正在进行')
    this.building=true
    try{
      if(op!=='maintenance.build')return await this.worker(body)
      const cancel=new AbortController(),done=this.build(body,job!,cancel.signal)
      this.activeBuild={id:job!.id,space:workspace,cancel,done}
      return await done
    }finally{this.building=false;delete this.activeBuild}
  }
}
