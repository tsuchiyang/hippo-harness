import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { TerminalSessionId, TerminalSendOperation } from '@deepseek-ai/dsh-terminal'
import type {} from '@deepseek-ai/dsh-agent-preset'
import { plainDirectory,samePath } from './composition-files.ts'

interface ActiveTerminal {
  owner: AgentHandle
  terminal: Context['terminals']
  id: TerminalSessionId
  requests: Set<string>
  pending?: TerminalSendOperation
  error?: string
}

/** User-issued input is scoped to its task and sent through the existing DSH PTY registry. */
export class DesktopTerminals {
  private sessions=new Map<string,Promise<ActiveTerminal>>()
  constructor(private ctx:Context){}
  get active(){return this.sessions.size>0}
  private checkDirectory(owner:AgentHandle,cwd:string){
    const policy=owner.agent.ctx.get('sandboxPolicy')?.resolve({session:owner.agent.session})
    if(!policy||policy.mode==='danger-full-access'||!samePath(policy.workspaceRoot,cwd)||policy.additionalWritableRoots?.some(root=>!samePath(root,cwd)))throw Error('工作区终端需要 DSH 将可写范围限制在当前任务的私有目录')
  }
  private async open(directory:string,governed:boolean):Promise<ActiveTerminal>{
    const cwd=await plainDirectory(directory)
    const owner=await this.ctx.agents.create({sessionId:brandString<SessionId>(randomUUID()),meta:{cwd},
      setup:async scope=>{await this.ctx.agentPresets.mount(scope,'minimal')}})
    try{
      const terminal=this.ctx.agentPresets.serviceFor(owner.agent,'terminals')
      if(!terminal)throw Error('当前 DSH 环境没有可用的 PTY 服务')
      const types=terminal.listBackends()
      const type=types.find(t=>/pwsh|powershell/i.test(t))||types[0]
      if(!type)throw Error('当前 DSH 环境没有已注册的 PTY 后端')
      if(governed){
        this.checkDirectory(owner,cwd)
        if(!['shell','bash','pwsh','powershell'].includes(type))throw Error('此终端后端缺少已核对的私有目录约束')
      }
      const opened=await terminal.spawn(owner.agent,{type,cwd,name:'Hippo Desktop'})
      return {owner,terminal,id:opened.sessionId,requests:new Set()}
    }catch(error){await owner.dispose();throw error}
  }
  async run(task:string,directory:string,body:Record<string,unknown>,governed=false){
    const action=body.action
    let slot=this.sessions.get(task)
    if(!slot && action==='open'){
      if(this.sessions.size>=8)throw Error('请先关闭一个已打开的终端')
      slot=this.open(directory,governed);this.sessions.set(task,slot)
      slot.catch(()=>{if(this.sessions.get(task)===slot)this.sessions.delete(task)})
    }
    if(!slot){if(action==='read'||action==='close')return {open:false};throw Error('请先打开此任务的终端')}
    const state=await slot, owner=state.owner.agent
    if(governed&&action==='send')this.checkDirectory(state.owner,directory)
    if(action==='close'){
      await state.terminal.kill(owner,state.id,'user closed desktop terminal')
      await state.owner.dispose();if(this.sessions.get(task)===slot)this.sessions.delete(task)
      return {open:false}
    }
    if(action==='send'){
      const id=String(body.requestId||''),text=body.text
      if(!/^[a-f0-9-]{36}$/u.test(id)||typeof text!=='string'||text.length>16000)throw Error('无效的终端输入')
      if(!state.requests.has(id)){
        if(state.pending)throw Error('终端仍在执行上一条命令')
        const operation=state.terminal.startSend(owner,state.id,{text,submit:true})
        state.requests.add(id);state.pending=operation;delete state.error
        void operation.done.catch((error:Error)=>{state.error=error.message}).finally(()=>{if(state.pending===operation)delete state.pending})
      }
    }else if(action==='interrupt'){
      if(state.pending)state.pending.cancel();else await state.terminal.signal(owner,state.id,'SIGINT')
    }else if(action!=='read'&&action!=='open')throw Error('未知的终端操作')
    const output=state.terminal.read(owner,state.id,{count:160})
    return {open:true,id:state.id,text:output.text,truncated:output.truncated,busy:Boolean(state.pending),error:state.error}
  }
  async close(){
    const entries=[...this.sessions.values()];this.sessions.clear()
    await Promise.allSettled(entries.map(async slot=>{const v=await slot;await v.owner.dispose()}))
  }
}
