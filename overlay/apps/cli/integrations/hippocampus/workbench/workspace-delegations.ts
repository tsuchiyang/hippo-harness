import type {DatabaseSync} from 'node:sqlite'
import {setTimeout as delay} from 'node:timers/promises'
import {atomic} from './coordination-db.ts'
import {hash,hasSecrets,projectName,readBounded,utf8} from './composition-files.ts'
import {HippoError,string,type Task} from './state.ts'
import type {Charge} from './continuity.ts'
import type {WorkspacePolicy} from './workspace-policy.ts'
import {effectiveModelPrice,type ModelPrice} from './model-price.ts'
import { HandoffIntents } from './handoff-intents.ts'
import { liabilityNano } from './request-contract.ts'

type Phase='queued'|'starting'|'running'|'stopping'|'completed'|'failed'|'canceled'|'interrupted'
export type AssignmentSpec={
  role:string; assignment:string; access:'read'|'draft'; model:string; effort?:string|null;
  files:{name:string;sha:string;text:string}[]; purpose:'temporary'|'persistent';
  requests:number|null; nano:number|null; policy?:WorkspacePolicy; sourceAgent:string; price?:ModelPrice
  payer?:{space:string;task:string;requests:number|null;nano:number|null;policy?:WorkspacePolicy}
}
export interface Assignment {
  id:string; source:string; parent:string; goal:number; spec:AssignmentSpec; state:Phase;
  target:string|null; task:string|null; current:string; result:string; archived:boolean
}
const finalStates = new Set<Phase>(['completed','failed','canceled','interrupted'])
export const assignmentEnded=(state:Phase)=>finalStates.has(state)
const usageSchema=`
  CREATE TABLE IF NOT EXISTS workspace_assignments (
    id TEXT PRIMARY KEY,source TEXT NOT NULL,parent TEXT NOT NULL,goal INTEGER NOT NULL,spec TEXT NOT NULL,
    state TEXT NOT NULL,target TEXT,task TEXT,current TEXT NOT NULL,result TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS assignment_origin ON workspace_assignments(source,parent);
  CREATE INDEX IF NOT EXISTS assignment_target ON workspace_assignments(target,task);
  CREATE TABLE IF NOT EXISTS task_charges (
    id TEXT PRIMARY KEY,space TEXT NOT NULL,task TEXT NOT NULL,owner TEXT NOT NULL,parent TEXT NOT NULL,
    phase TEXT NOT NULL,nano INTEGER);
  CREATE INDEX IF NOT EXISTS task_charges_owner ON task_charges(owner,parent);
`
export class WorkspaceDelegations {
  readonly handoffs:HandoffIntents
  constructor(readonly db:DatabaseSync,readonly space:string,private policy?:WorkspacePolicy){
    db.exec(usageSchema)
    this.handoffs=new HandoffIntents(db,space)
  }
  private row(record:ReturnType<ReturnType<DatabaseSync['prepare']>['get']>){
    if(!record)return null
    return {...record,spec:JSON.parse(String(record.spec)),archived:record.archived===1} as unknown as Assignment
  }
  get(id:string){return this.row(this.db.prepare('SELECT * FROM workspace_assignments WHERE id=?').get(id))}
  private membership(t:Task){
    if(!t.requestId.startsWith('workspace-'))return null
    return this.row(this.db.prepare('SELECT * FROM workspace_assignments WHERE id=? AND target=?').get(t.requestId.slice(10),this.space))
  }
  source(t:Task){
    const m=this.handoffs.forRequest(t.requestId)
    if(m)return {space:m.source,task:m.spec.origin,agent:m.authority.agent??t.agentId,requests:m.authority.requests,nano:m.authority.nano,policy:m.authority.policy}
    const a=this.membership(t)
    if(a)return {space:a.source,task:a.parent,requests:a.spec.requests,nano:a.spec.nano,policy:a.spec.policy,...a.spec.payer,agent:a.spec.sourceAgent}
    return null
  }
  canDelegate(t:Task){return !this.membership(t)}
  effectivePrice(requestId:string,price?:ModelPrice){
    const handoff=this.handoffs.forRequest(requestId)
    if(handoff){
      const limits={context:price?.context,maxOutput:price?.maxOutput}
      return effectiveModelPrice(Object.fromEntries(Object.entries(limits).filter(([,v])=>v!=null)),handoff.authority.price??price)
    }
    if(!requestId.startsWith('workspace-'))return price
    const a=this.get(requestId.slice(10))
    if(!a||a.target!==this.space)return price
    // The originating account pays. Only tighter token limits can come from a different workspace.
    const limits={context:price?.context,maxOutput:price?.maxOutput}
    const tariff=a.spec.price??{}
    return effectiveModelPrice(Object.fromEntries(Object.entries(limits).filter(([,value])=>value!=null)),tariff)
  }
  assertSending(t:Task){
    const a=this.membership(t)
    if(a&&a.state!=='starting'&&a.state!=='running')throw new HippoError('ASSIGNMENT_STOPPED','来源任务已停止这次委派')
    if(t.compose?.handoffKey&&this.handoffs.cancelled(t.compose.handoffKey))throw new HippoError('HANDOFF_CANCELLED','来源已撤回这次执行')
  }
  private totals(owner:string,parent?:string){
    const sql='SELECT count(*) requests,coalesce(sum(nano),0) nano,count(*)-count(nano) unpriced,coalesce(sum(phase=\'unknown\'),0) uncertain FROM task_charges WHERE owner=?'
    const row=parent?this.db.prepare(sql+' AND parent=?').get(owner,parent)!:this.db.prepare(sql).get(owner)!
    return {requests:Number(row.requests),nano:Number(row.nano),unpriced:Number(row.unpriced),unknown:Number(row.uncertain)}
  }
  publicCard(a:Assignment){
    return {id:a.id,role:a.spec.role,purpose:a.spec.assignment,access:a.spec.access,files:a.spec.files.map(({name,sha})=>({name,sha})),
      origin:a.parent,target:a.target,task:a.task,state:a.state,current:a.current,result:a.result,archived:a.archived,usage:this.totals(a.source,a.parent)}
  }
  list(task:string){return this.db.prepare('SELECT * FROM workspace_assignments WHERE source=? AND parent=? ORDER BY rowid').all(this.space,task).map(r=>this.publicCard(this.row(r)!))}
  pending(){return this.db.prepare("SELECT * FROM workspace_assignments WHERE state IN ('queued','starting','running','stopping') OR (state='completed' AND archived=0 AND json_extract(spec,'$.purpose')='temporary') ORDER BY rowid").all().map(r=>this.row(r)!)}
  transition(id:string,state:Phase,current:string,result?:string){
    this.db.prepare(`UPDATE workspace_assignments SET state=?,current=?,result=coalesce(?,result) WHERE id=?
      AND state IN ('queued','starting','running','stopping') AND (state<>'stopping' OR ? IN ('canceled','interrupted','completed','failed'))`).run(state,current,result??null,id,state)
  }
  stop(task:string,id:string){
    const a=this.get(id)
    if(!a||a.source!==this.space||a.parent!==task)throw new HippoError('ASSIGNMENT_OWNER','这条协作记录不属于当前任务')
    if(!assignmentEnded(a.state))this.transition(id,'stopping','正在停止目标任务')
    return this.publicCard(this.get(id)!)
  }
  stopChildren(task:string){
    this.db.prepare("UPDATE workspace_assignments SET state='stopping',current='来源任务正在停止' WHERE source=? AND parent=? AND state IN ('queued','starting','running')").run(this.space,task)
  }
  async delegate(t:Task,cwd:string,parameters:{role:string;assignment:string;files?:string;access?:string;lifecycle?:string},draftAllowed:boolean,
      guard:()=>void,signal:AbortSignal,register:(id:string)=>void,authorizeFile:(name:string)=>Promise<string>,price?:ModelPrice){
    guard()
    if(this.membership(t))throw new HippoError('ASSIGNMENT_SCOPE','请将进一步的分工需求回送原任务')
    const role=string(parameters.role,'专业工作区名称',64),assignment=string(parameters.assignment,'委派目标',4000)
    if(hasSecrets(assignment)||hasSecrets(role))throw new HippoError('ASSIGNMENT_SECRET','委派说明含有凭据，请使用当前模型连接')
    const access=parameters.access??'read',purpose=parameters.lifecycle??'temporary'
    if(access!=='read'&&access!=='draft'||access==='draft'&&!draftAllowed||purpose!=='temporary'&&purpose!=='persistent')
      throw new HippoError('ASSIGNMENT_SCOPE','请在当前授权范围内选择只读或独立草稿')
    const names=[...new Set((parameters.files??'').split(/\r?\n/u).map(p=>p.trim()).filter(Boolean))].sort()
    if(names.length>64||names.some(n=>!projectName(n)))throw new HippoError('ASSIGNMENT_FILES','请指定任务内可交接的相对文本路径')
    const files:AssignmentSpec['files']=[]
    for(const name of names){
      const approved=await authorizeFile(name)
      const raw=await readBounded(cwd,name),text=utf8(raw)
      if(hash(raw)!==approved)throw new HippoError('ASSIGNMENT_SOURCE_CHANGED','已获准读取的文件版本发生变化：'+name)
      if(hasSecrets(text))throw new HippoError('ASSIGNMENT_SECRET','交接文件含有凭据：'+name)
      files.push({name,sha:hash(raw),text})
    }
    guard();signal.throwIfAborted()
    const goal=t.runtime!.goal,compose=t.compose!,limits=t.runtime!.limits
    const payer=this.source(t)
    const spec:AssignmentSpec={role,assignment,access,purpose,model:compose.modelId,...(compose.reasoningEffort===undefined?{}:{effort:compose.reasoningEffort}),
      ...(payer?{payer:{space:payer.space,task:payer.task,requests:payer.requests,nano:payer.nano,...(payer.policy?{policy:payer.policy}:{})}}:{}),
      files,requests:limits.requests??null,nano:limits.usd==null?null:Math.floor(limits.usd*1e9),sourceAgent:t.agentId,...(price?{price}:{}),...(this.policy?{policy:this.policy}:{})}
    const id=hash(JSON.stringify([this.space,t.id,goal,role,assignment,access,purpose,spec.model,files.map(f=>[f.name,f.sha])]))
    register(id)
    this.db.prepare("INSERT OR IGNORE INTO workspace_assignments(id,source,parent,goal,spec,state,current,result) VALUES(?,?,?,?,?,'queued','等待专业工作区','')").run(id,this.space,t.id,goal,JSON.stringify(spec))
    try{
      for(;;){
        guard();signal.throwIfAborted()
        const row=this.get(id)!
        if(assignmentEnded(row.state))return this.publicCard(row)
        await delay(160,undefined,{signal})
      }
    }catch(error){this.stop(t.id,id);throw error}
  }
  private record(t:Task,c:Charge){
    const payer=this.source(t),owner=payer?.space??this.space,parent=payer?.task??t.id
    const amount=liabilityNano(c)??null
    this.db.prepare(`INSERT INTO task_charges VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET phase=excluded.phase,nano=excluded.nano
      WHERE task_charges.space=excluded.space AND task_charges.task=excluded.task`).run(c.id,this.space,t.id,owner,parent,c.state,amount)
  }
  seed(t:Task){if(t.runtime?.charges.length)atomic(this.db,()=>{for(const c of t.runtime!.charges)this.record(t,c)})}
  account(t:Task,prior:Task,type:string){
    const charges=t.runtime?.charges??[],old=prior.runtime?.charges??[]
    const admitting=type==='model.admitted'||type==='model.reserved',sending=type==='model.dispatched'||type==='model.aux-dispatched'
    if(admitting||sending)this.assertSending(t)
    if(!charges.length&&!old.length)return
    atomic(this.db,()=>{
      const byId=new Map(old.map(c=>[c.id,c]))
      for(const c of charges){
        const previous=byId.get(c.id)
        if(!previous||previous.state!==c.state||liabilityNano(previous)!==liabilityNano(c))this.record(t,c)
        byId.delete(c.id)
      }
      for(const id of byId.keys())this.db.prepare('DELETE FROM task_charges WHERE id=? AND space=? AND task=?').run(id,this.space,t.id)
      if(!admitting)return
      const payer=this.source(t)
      const owner=payer?.space??this.space,parent=payer?.task??t.id,policy=payer?payer.policy:this.policy
      const check=(u:ReturnType<WorkspaceDelegations['totals']>,requests:number|null|undefined,nano:number|null|undefined)=>{
        if(requests!=null&&u.requests>requests||nano!=null&&(u.unpriced||u.nano>nano))throw new HippoError('SHARED_BUDGET','原任务与委派工作区共用的额度不足')
      }
      if(policy?.requests!=null||policy?.nano!=null)check(this.totals(owner),policy.requests,policy.nano)
      if(payer)check(this.totals(owner,parent),payer.requests,payer.nano)
      else if(this.handoffs.hasChildren(t.id)||this.db.prepare('SELECT 1 FROM workspace_assignments WHERE source=? AND parent=? LIMIT 1').get(owner,parent)){
        const limits=t.runtime!.limits
        check(this.totals(owner,parent),limits.requests,limits.usd==null?null:Math.floor(limits.usd*1e9))
      }
    })
  }
}
