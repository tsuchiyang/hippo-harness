import {hash,hasSecrets,ownedDirectory,readBounded,writeNew,fileInfo} from './composition-files.ts'
import {type Assignment,assignmentEnded,type WorkspaceDelegations} from './workspace-delegations.ts'
import type {WorkspaceCatalog} from './workspace-catalog.ts'
import type {WorkspaceHosts} from './workspace-hosts.ts'
import type {WorkspaceOverview} from './workspace-overview.ts'
import {HippoError,type Task} from './state.ts'

/** Only the supervisor can open another host. Children register work on the shared ledger. */
export class WorkspaceDispatcher {
  private timer:ReturnType<typeof setInterval>
  private jobs=new Map<string,Promise<void>>()
  private defer=new Map<string,number>()
  private lifetime=new AbortController()
  constructor(private entries:WorkspaceDelegations,private catalog:WorkspaceCatalog,private hosts:WorkspaceHosts,
      private board:WorkspaceOverview,private model:(id:string)=>unknown,private protect:(path:string)=>void){
    this.timer=setInterval(()=>this.tick(),240);this.timer.unref()
  }
  idle(){return !this.jobs.size&&!this.entries.pending().some(a=>!assignmentEnded(a.state))}
  private tick(){
    if(this.lifetime.signal.aborted)return
    for(const a of this.entries.pending()){
      if(this.jobs.has(a.id)||(this.defer.get(a.id)??0)>Date.now())continue
      const pending=this.process(a).catch(error=>{
        if(this.lifetime.signal.aborted)return
        const reason=error instanceof Error?error.message:'不能连接目标工作区'
        // Once a submission may have reached its host, inspect its durable state before deciding its outcome.
        const current=this.entries.get(a.id)!
        if(a.state==='completed'||current.state==='stopping'){
          this.defer.set(a.id,Date.now()+4000)
        }else if(current.target&&(current.current==='正在提交目标任务'||['WORKSPACE_START','WORKSPACE_REQUEST','STATE_WRITE_FAILED'].includes(error?.code))){
          this.entries.transition(a.id,'stopping','正在核对目标工作区的发送回执',reason)
        }else this.entries.transition(a.id,'failed','委派未完成',reason)
      }).finally(()=>this.jobs.delete(a.id))
      this.jobs.set(a.id,pending)
    }
  }
  private task(a:Assignment){return a.target?this.board.data(a.target)?.tasks.find(t=>t.requestId==='workspace-'+a.id):undefined}
  private update(a:Assignment,t:Task){
    if(a.task!==t.id)this.entries.db.prepare('UPDATE workspace_assignments SET task=? WHERE id=?').run(t.id,a.id)
    const state=t.state
    if(state==='completed'||state==='failed'||state==='canceled'||state==='interrupted'||state==='blocked'){
      const last=t.messages.findLast(m=>m.from==='assistant')?.text||t.error||t.stage
      const result=hasSecrets(last)?'结果含凭据信息，请在授权目标工作区查看原文。':last.slice(0,12000)
      const labels={completed:'专业工作区已交付',failed:'目标任务失败',canceled:'目标任务已停止',interrupted:'目标任务已中断',blocked:'目标任务等待处理'}
      this.entries.transition(a.id,state==='blocked'?'interrupted':state,labels[state],result)
    }else this.entries.transition(a.id,'running',t.stage||'目标工作区正在执行')
  }
  private async process(a:Assignment){
    const signal=this.lifetime.signal
    if(a.state==='completed'&&a.target){
      const target=this.catalog.get(a.target)
      // A draft remains directly available for review, including its merge receipts.
      if(a.spec.access==='draft'){this.defer.set(a.id,Number.MAX_SAFE_INTEGER);return}
      await this.hosts.request(target,{op:'workspace.lifecycle',state:'archived'},signal)
      this.entries.db.prepare('UPDATE workspace_assignments SET archived=1 WHERE id=?').run(a.id)
      return
    }
    const source=this.board.data(a.source)?.tasks.find(t=>t.id===a.parent),t=this.task(a)
    if(t&&a.state!=='stopping'&&['completed','failed','canceled','interrupted','blocked'].includes(t.state)){this.update(a,t);return}
    if(a.state==='stopping'||!source||!['working','queued'].includes(source.state)||source.runtime?.goal!==a.goal){
      this.entries.transition(a.id,'stopping','正在核对并停止子任务')
      if(t&&a.target&&!['completed','failed','canceled','interrupted','blocked'].includes(t.state)){
        await this.hosts.request(this.catalog.get(a.target),{op:'task.cancel',taskId:t.id},signal)
        const stopped=this.task(a)
        if(stopped&&!['canceled','completed','failed','interrupted','blocked'].includes(stopped.state))return
      }
      this.entries.transition(a.id,'canceled','委派已停止',a.result||'来源任务已停止委派，已保留现有操作回执')
      return
    }
    if(t){this.update(a,t);return}
    this.entries.transition(a.id,'starting','准备独立目录与授权文件')
    const spec=a.spec
    const key=spec.purpose==='persistent'
      ?hash(JSON.stringify([a.source,a.parent,spec.role,spec.model,spec.access,spec.files.map(f=>[f.name,f.sha])])):a.id
    const base=await ownedDirectory(this.catalog.home,'delegation-projects')
    const project=await ownedDirectory(base,key)
    for(const f of spec.files){
      signal.throwIfAborted()
      if(await fileInfo(project,f.name)){
        if(hash(await readBounded(project,f.name))!==f.sha)throw new HippoError('ASSIGNMENT_SOURCE_CHANGED','交接文件已有其他修改：'+f.name)
      }else await writeNew(project,f.name,f.text)
    }
    const target=this.catalog.create({requestId:'specialist-'+key,name:spec.role,description:'独立专业工作区',project,
      permission:spec.access==='draft'?'project':'read',strategy:'draft',collaboration:'hybrid'},this.protect,key)
    this.entries.db.prepare('UPDATE workspace_assignments SET target=? WHERE id=?').run(target.id,a.id)
    const current=()=>{signal.throwIfAborted();return this.entries.get(a.id)?.state==='starting'}
    if(!current())return
    // A professional workspace can expose detailed controls without changing the origin's settings.
    if(!this.board.data(target.id)?.tasks.length){
      const settings=await this.hosts.request(target,{op:'desktop.options'},signal)
      if(!settings.options.professional)await this.hosts.request(target,{op:'desktop.save',revision:settings.revision,values:{professional:true}},signal)
    }
    if(spec.model.startsWith('dsh:')){
      const route=a.source==='legacy'?this.model(spec.model):await this.hosts.control(this.catalog.get(a.source),{op:'host.model-export',modelId:spec.model},signal)
      if(!current())return
      await this.hosts.control(target,{op:'host.model-inherit',route},signal)
    }
    if(!current())return
    const peer=await this.hosts.request(target,{op:'peer.create',requestId:'specialist-member-'+key,
      name:spec.role,modelId:spec.model,project,access:spec.access},signal)
    if(!current())return
    this.entries.transition(a.id,'starting','正在提交目标任务')
    const data=await this.hosts.request(target,{op:'compose.submit',requestId:'workspace-'+a.id,peerId:peer.id,project,
      modelId:spec.model,reasoningEffort:spec.effort??null,prompt:spec.assignment,
      ...(spec.requests==null?{}:{requestLimit:spec.requests}),...(spec.nano==null?{}:{usdLimit:spec.nano/1e9})},signal)
    this.update(a,data as Task)
  }
  async close(){
    clearInterval(this.timer);this.lifetime.abort()
    await Promise.allSettled(this.jobs.values())
  }
}
