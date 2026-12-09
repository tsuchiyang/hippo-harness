import { transition } from './execution-loop.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '../../../../../packages/interaction/user-questions/src/types.ts'
import type {} from '@deepseek-ai/dsh-user-approval/types'
import { HippoError, object, Store, type TaskId } from './state.ts'

export interface Interaction {
  id: string; window: string; actor: string; kind: 'approval' | 'question'; detail: string; questions: AskUserQuestionItem[]
  source?:'dsh-approval'; toolName?:string; callId?:string; operationId?:string; target?:string; stage?:'before-dispatch'|'inside-native'
}
type Answer = { approval: boolean; answers: AskUserQuestionAnswer['answers'] }
export class InteractionInbox {
  private pending = new Map<string,{answer:(body:Record<string,unknown>)=>void;result:Promise<Answer>;window:string;actor:string;session?:string|undefined;call?:string|undefined;tool?:string|undefined}>()
  constructor(private store: Store, private task: TaskId) {}
  answer(id: string,body: Record<string,unknown>) {
    const finish = this.pending.get(id)
    if (!finish) throw new HippoError('INTERACTION_EXPIRED','这一项等待已结束')
    finish.answer(body)
  }
  attach(ctx: Context, actor: string, window: string, revoked: AbortSignal) {
    const decisions=new Map<string,{scope:string;result:Promise<Answer>}>()
    ctx.effect(()=>()=>decisions.clear())
    const ask = async (kind: Interaction['kind'], detail: string, questions: AskUserQuestionItem[], signal?: AbortSignal, native?:{id?:string;call?:string;session:string;tool:string}) => {
      const lifetime = signal ? AbortSignal.any([signal,revoked]) : revoked
      lifetime.throwIfAborted()
      const id = native?.id ?? randomUUID()
      const existing=this.pending.get(id)
      if(existing){
        if(existing.window!==window||existing.actor!==actor||existing.session!==native?.session||existing.call!==native?.call||existing.tool!==native?.tool)
          throw new HippoError('INTERACTION_SCOPE','审批编号与当前调用不符')
        return existing.result
      }
      const result = Promise.withResolvers<Answer>()
      const stop = () => result.reject(new HippoError('INTERACTION_EXPIRED','代理已停止等待'))
      let denied=false,answered=false
      this.pending.set(id,{window,actor,session:native?.session,call:native?.call,tool:native?.tool,result:result.promise,answer:body => {
        if(answered||lifetime.aborted)throw new HippoError('INTERACTION_EXPIRED','这一项等待已结束')
        const answers = questions.map(q => {
          const raw = Array.isArray(body.answers) ? body.answers.find(a => a?.id === q.id) : undefined
          const answer = object(raw)
          const selected = Array.isArray(answer.selected) ? answer.selected.filter((s): s is string => typeof s === 'string' && Boolean(q.options?.some(o => o.label === s))) : []
          const custom = typeof answer.custom === 'string' ? answer.custom.trim().slice(0,8000) : ''
          if ((!selected.length && !custom) || !q.multiSelect && selected.length > 1) throw new Error('请回答每个问题')
          return {id:q.id,selected,...(custom ? {custom} : {})}
        })
        if (kind === 'approval' && typeof body.allow !== 'boolean') throw new Error('请选择允许或拒绝')
        denied=kind==='approval' && body.allow===false
        answered=true
        result.resolve({approval:body.allow === true,answers})
      }})
      lifetime.addEventListener('abort',stop,{once:true})
      try {
        this.store.change(this.task,'interaction.waiting','DSH 等待用户决定',(rt,t) => {
          const op=native?.call?rt.toolOperations?.findLast(o=>o.calls.some(c=>c.session===native.session&&c.callId===native.call)):undefined
          const stage:'inside-native'|'before-dispatch'=op?.executing?'inside-native':'before-dispatch'
          if(op){(op.approvals??=[]).push({id,stage,asked:new Date().toISOString()});if(!op.ended)op.decision='WAIT_FOR_APPROVAL'}
          const provenance=native?{source:'dsh-approval' as const,toolName:native.tool,...(native.call?{callId:native.call}:{}),...(op?{operationId:op.id,target:op.target,stage}:{})}:{}
          ;(rt.interactions ??= []).push({id,window,actor,kind,detail,questions,...provenance})
          if(actor==='main'&&rt.loop?.owner&&rt.loop.window===window)transition(t,'WAITING_APPROVAL','原生 DSH 等待用户决定',[id])
        })
        return await result.promise
      } finally {
        lifetime.removeEventListener('abort',stop)
        this.pending.delete(id)
        this.store.change(this.task,'interaction.closed','DSH 已结束等待',(rt,t) => {
          const op=rt.toolOperations?.find(o=>o.approvals?.some(a=>a.id===id)),approval=op?.approvals?.find(a=>a.id===id)
          if(approval&&op){approval.outcome=lifetime.aborted?'interrupted':denied?'rejected':'allowed';approval.decided=new Date().toISOString();if(!op.ended)op.decision=approval.outcome==='allowed'?'ALLOW':'DENY'}
          rt.interactions=rt.interactions?.filter(q => q.id !== id) ?? []
          if(actor==='main' && rt.loop?.owner && rt.loop.window===window && !lifetime.aborted && t.state==='working'){
            if(denied)rt.loop.denied=id
            if(!rt.interactions.length)transition(t,'RUNNING',denied?'用户拒绝本次操作':'用户已答复原生请求',[id])
          }
        })
      }
    }
    ctx.on('user-questions/request',async req => ({answers:(await ask('question','',req.questions,req.signal)).answers}),{prepend:true})
    ctx.on('approval/request',async req => {
      revoked.throwIfAborted()
      req.signal?.throwIfAborted()
      const session=String(req.agent.session.id),call=req.callId?String(req.callId):undefined
      const detail=req.toolName+' · '+(req.displayReason?.zh||req.reason||'')
      const op=call&&this.store.task(this.task).runtime?.toolOperations?.findLast(item=>item.calls.some(c=>c.session===session&&c.callId===call))
      const scope=JSON.stringify([session,call,req.toolName,req.reason??detail,op&&op.id,op&&op.target,Boolean(op&&op.executing)])
      // Two native guards may ask the identical pre-dispatch question about one tool call.
      // Inside the tool, each additional native request keeps its own authority.
      const nativeId='id' in req&&typeof req.id==='string'?req.id:undefined
      const keys:string[]=[]
      if(nativeId)keys.push('id:'+nativeId)
      if(op&&!op.executing&&req.reason)keys.push('before:'+scope)
      let cached=keys.map(key=>decisions.get(key)).find(Boolean)
      if(cached&&cached.scope!==scope)throw new HippoError('INTERACTION_SCOPE','审批编号与当前动作、目标或规则不符')
      if(!cached){
        const result=ask('approval',detail,[],req.signal,{...(nativeId?{id:nativeId}:{}),tool:req.toolName,session,...(call?{call}:{})})
        cached={scope,result}
      }
      for(const key of keys)if(!decisions.has(key)){
        decisions.set(key,cached)
        void cached.result.catch(()=>decisions.delete(key))
      }
      return (await cached.result).approval?'allowed-once':'rejected'
    },{prepend:true})
  }
}
