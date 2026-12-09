import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {desktopHome} from './resource-scheduler.ts'
import {runtimeContext} from './runtime-context.ts'
import {terms} from './experience-state.ts'
import {HippoError,string,verbatimString,type Store,type Task} from './state.ts'
import type {Config} from './service.ts'

const domain='hippo-personal/desktop-owner'
export interface PersonalRecord {ref:string;version:number;etag:number;category:string;text:string;source:string;evidence:string;domain:'personal';owner?:boolean;grants?:string[]}
export class PersonalMemory {
  private root:string
  private space:string
  private remembered=new Set<string>()
  constructor(private store:Store,private config:Pick<Config,'home'|'python'|'cognitiveWheel'>){
    this.space=store.workspacePolicy?.id??'legacy';this.root=desktopHome(config.home,store.workspacePolicy?.id)
  }
  private recipients(){
    const values=[{id:'legacy',name:'主工作台'}],path=join(this.root,'workspaces.sqlite')
    if(existsSync(path)){
      const db=new DatabaseSync(path,{readOnly:true})
      try{for(const row of db.prepare("SELECT id,json_extract(body,'$.name') name FROM spaces ORDER BY id").all())values.push({id:String(row.id),name:String(row.name)})}
      finally{db.close()}
    }
    if(!values.some(r=>r.id===this.space))values.push({id:this.space,name:'当前工作区'})
    return values
  }
  private async call(operation:string,task:Task|undefined,fields:Record<string,unknown>,signal?:AbortSignal){
    const empty=!existsSync(join(this.root,'.codex-memory','cognitive','runtime.sqlite3'))
    if((operation==='recall'||operation==='list')&&(!this.config.cognitiveWheel||empty))return {records:[]}
    if(!this.config.cognitiveWheel)throw new HippoError('COGNITION_RUNTIME','当前安装缺少认知 Runtime')
    const result=await runtimeContext(this.config.python,{action:'cognitive.personal',operation,scope:domain,home:this.root,
      caller:{space:this.space,task:task?.id??null},...fields},signal,this.config.cognitiveWheel)
    if(result.problem==='COGNITION_CONFLICT')throw new HippoError('COGNITION_CONFLICT','这条个人记忆已更改，请重新读取')
    if(result.problem)throw new HippoError('COGNITION_SCOPE','此个人记忆不可用，或没有该范围的授权')
    return result
  }
  async recall(task:Task|undefined,query:string,signal?:AbortSignal,ref?:string):Promise<PersonalRecord[]>{
    if(!task||task.compose?.surface!=='chat'||task.compose.peerId||task.compose.handoffReadOnly)return []
    const keywords=terms(query)
    if(!ref&&!keywords.length)return []
    const result=await this.call('recall',task,{terms:keywords,...(ref?{ref}:{})},signal)
    return result.records as PersonalRecord[]
  }
  assertGrants(task:Task,refs:string[]){
    if(!refs.length)return
    if(task.compose?.surface!=='chat'||task.compose.peerId||task.compose.handoffReadOnly)throw new HippoError('COGNITION_SCOPE','此会话没有个人记忆授权')
    const db=new DatabaseSync(join(this.root,'.codex-memory','cognitive','runtime.sqlite3'),{readOnly:true})
    try{
      const permit=db.prepare(`SELECT 1 FROM (SELECT payload FROM history WHERE kind='desktop_personal_scope' AND subject=? ORDER BY seq DESC LIMIT 1) r
        WHERE EXISTS(SELECT 1 FROM json_each(r.payload,'$.grants') WHERE value IN (?,?))
        AND NOT EXISTS(SELECT 1 FROM history WHERE subject=? AND kind='desktop_disabled')`)
      for(const ref of new Set(refs))if(!permit.get(ref,this.space,this.space+'/'+task.id,ref))throw new HippoError('COGNITION_SCOPE','该个人记忆授权已撤销')
    }finally{db.close()}
  }
  async explicitRequest(task:Task,index:number,signal?:AbortSignal){
    if(task.compose?.surface!=='chat'||task.compose.peerId||task.compose.handoffReadOnly)return
    const message=task.messages[index]
    if(!message||message.text.length>2000||!/^\s*(?:请(?:帮我)?记住|帮我记住|请记下我的偏好|remember (?:that |my ))/iu.test(message.text))return
    const source=task.id+'/message:'+index
    if(this.remembered.has(source))return
    if(!this.config.cognitiveWheel)return {state:'unavailable'}
    const hex=createHash('sha256').update(source).digest('hex'),requestId=[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20,32)].join('-')
    let result
    try{result=await this.dispatch({action:'save',requestId,message:index,audience:'conversation',category:'preference'},task,signal)}
    catch(error){if(error instanceof HippoError&&error.code==='COGNITION_SCOPE')return {state:'not-saved'};throw error}
    this.remembered.add(source)
    if(this.remembered.size>64)this.remembered.delete(this.remembered.values().next().value!)
    return {state:'owner-request-recorded',ref:result.ref,source,audience:'this Chat'}
  }
  async dispatch(body:Record<string,unknown>,task:Task|undefined,signal?:AbortSignal){
    const action=String(body.action??'list')
    if(action==='list'){
      const result=await this.call('list',task,{},signal)
      return {...result,recipients:this.recipients(),space:this.space,task:task?.id??null,runtime:!!this.config.cognitiveWheel}
    }
    if(this.store.workspaceState==='archived')throw new HippoError('WORKSPACE_ARCHIVED','请从可编辑工作区管理记录')
    const requestId=string(body.requestId,'请求编号',80)
    const target=()=>{
      if(body.audience==='private')return null
      if(body.audience==='conversation'){
        if(!task||task.compose?.surface!=='chat'||task.compose.peerId)throw new HippoError('COGNITION_SCOPE','请选择原生 Chat 会话')
        return this.space+'/'+task.id
      }
      if(body.audience==='workspace'&&this.recipients().some(r=>r.id===(body.recipient??this.space)))return String(body.recipient??this.space)
      if(action==='revoke'&&typeof body.target==='string'&&body.target.length<110)return body.target
      throw new HippoError('COGNITION_SCOPE','请选择有身份的工作区或当前会话')
    }
    if(action==='save'){
      let text:string,source:string
      if(body.message!==undefined){
        if(!task||!Number.isSafeInteger(body.message)||Number(body.message)<0)throw new HippoError('COGNITION_SCOPE','请选择自己的消息')
        const message=task.messages[Number(body.message)]
        if(!message||message.from!=='user'||message.senderId||message.mailId)throw new HippoError('COGNITION_SCOPE','仅可直接保存用户原文')
        text=verbatimString(message.text,'用户原文',2000);source=task.id+'/message:'+body.message
      }else{text=verbatimString(body.text,'个人记忆',2000);source='hippo-owner:'+requestId}
      if(!['preference','recent','history'].includes(String(body.category)))throw new HippoError('COGNITION_INPUT','请选择个人记忆类别')
      const supplied=Array.isArray(body.terms)?body.terms:[]
      if(supplied.length>12||supplied.some(t=>typeof t!=='string'||t.length>60))throw new HippoError('COGNITION_INPUT','记忆检索词无效')
      return this.call(action,task,{requestId,text,category:body.category,target:target(),ownerSource:source,
        terms:[...new Set([...supplied.map(t=>String(t).trim().toLowerCase()).filter(Boolean),...terms(text)])].slice(0,16)},signal)
    }
    if(!['grant','revoke','forget'].includes(action))throw new HippoError('COGNITION_INPUT','请选择个人记忆操作')
    return this.call(action,task,{requestId,ref:string(body.ref,'个人记忆引用',100),etag:body.etag,...(action==='forget'?{}:{target:target()})},signal)
  }
}
