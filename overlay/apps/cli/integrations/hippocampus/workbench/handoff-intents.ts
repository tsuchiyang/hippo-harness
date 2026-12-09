import type { DatabaseSync } from 'node:sqlite'
import { atomic } from './coordination-db.ts'
import { hasSecrets, projectName } from './composition-files.ts'
import { digestOf, type MarkdownVersion } from './markdown-handoffs.ts'
import { inputRef } from './composer-input.ts'
import type { AmendmentImpact } from './amendment-impact.ts'
import { liabilityNano } from './request-contract.ts'
import type { ModelPrice } from './model-price.ts'
import { HippoError, type Task } from './state.ts'
import type { WorkspacePolicy } from './workspace-policy.ts'

export interface HandoffSpec {
  origin:string; intentId:string; artifactId:string; revision:number; digest:string; target:string;
  modelId:string; effort:string|null; project:string; peerId:string|null; inputs?:string[]
}
export interface HandoffAuthority {
  readyGrant?:string
  requests:number|null; nano:number|null; price?:ModelPrice; policy?:WorkspacePolicy; permissionPreset?:string; readOnly:boolean; agent?:string
}
export interface HandoffBinding {
  /** Derived by the receiving Host from the original receipt and a fixed amendment. */
  retainedOutputs?:Record<string,string>
  key:string; source:string; spec:HandoffSpec; authority:HandoffAuthority; taskId:string|null
}

function amounts(t?:Task) {
  const rows=t?.runtime?.charges??[]
  let knownNano=0,heldNano=0,unknown=0,unbounded=0
  for(const c of rows){
    const amount=liabilityNano(c)
    if(c.state==='observed'&&(c.estimatedNano!=null||c.local&&c.maximumNano==null)&&c.attempt?.costStatus!=='unknown'&&c.attempt?.usageStatus!=='unknown')knownNano+=amount??0
    else {
      if(c.state==='unknown'||c.attempt?.costStatus==='unknown'||c.attempt?.usageStatus==='unknown'||c.state==='observed'&&c.estimatedNano==null&&(!c.local||c.maximumNano!=null))unknown++
      if(amount===undefined)unbounded++
      else heldNano+=amount
    }
  }
  return {requests:rows.length,knownNano,heldNano,unknown,unbounded,unit:'nanoUSD',basis:'provider usage at configured rates; held amounts are reservations'}
}
function emptyReceipt(b:HandoffBinding) {
  const s=b.spec
  return {intentId:s.intentId,originId:s.origin,artifactId:s.artifactId,revision:s.revision,digest:s.digest,target:s.target,
    taskId:b.taskId,runId:null as string|null,state:'accepted',stage:'accepted',summary:'交接已持久保存，等待目标任务接收',resumable:false,
    outputs:[] as {name:string;ref:string}[],usage:amounts(),verification:null as string|null,remaining:[] as string[],unresolved:[] as string[],pendingEffects:[] as string[],
    updatedAt:null as string|null,checkpoint:null as string|null,partial:null as string|null,
    amendments:[] as {requestId:string;artifactId:string;revision:number;digest:string;delivery:string;adoption:'unconfirmed';impact?:AmendmentImpact}[]}
}
export type HandoffReceipt=ReturnType<typeof emptyReceipt>
function amendmentInputId(key:string,request:string) { return 'm2a-amend-'+digestOf(JSON.stringify([key,request])) }
function taskReceipt(binding:HandoffBinding,t:Task):HandoffReceipt {
  const r=emptyReceipt(binding),rt=t.runtime,loop=rt?.loop
  const lastUser=t.messages.findLastIndex(m=>m.from==='user')
  const answer=t.messages.slice(lastUser+1).findLast(m=>m.from==='assistant'&&m.delivery!=='rejected')?.text
  const text=String(t.error??t.result?.answer??answer??'')
  const partial=t.error?String(t.result?.answer??answer??''):''
  const outputs=new Map<string,string>()
  for(const j of rt?.jobs??[]){
    if(j.status!=='succeeded'||!['write','edit'].includes(j.name)||!j.path||!projectName(j.path))continue
    const hash=j.after?.files[j.path]
    if(hash&&/^[a-f0-9]{64}$/u.test(hash))outputs.set(j.path,hash)
  }
  for(const [name,hash] of Object.entries(rt?.accepted?.stamp.files??{}))if(projectName(name)&&/^[a-f0-9]{64}$/u.test(hash)&&rt?.baseline?.files[name]!==hash)outputs.set(name,hash)
  return {...r,taskId:t.id,runId:t.runId??rt?.windows.at(-1)?.id??null,state:t.state,stage:t.stage,
    summary:hasSecrets(text)?'结果含凭据信息，请在目标任务中查看。':text.slice(0,12000),
    partial:partial&&!hasSecrets(partial)?partial.slice(0,4000):null,
    resumable:loop?.resumable===true&&['interrupted','blocked'].includes(t.state),checkpoint:loop?.resumable?t.id+'@'+t.revision:null,
    verification:loop?.verification?.status??null,updatedAt:t.updatedAt,usage:amounts(t),
    remaining:t.stage==='budget-paused'&&loop?.budgetPause?[loop.budgetPause.next]:loop?.verification?.conditions.filter(c=>c.status!=='PASS').map(c=>c.reason).slice(0,32)??[],
    pendingEffects:[...(rt?.operations??[]).filter(o=>o.status==='unknown'||o.status==='issued').map(o=>o.id),
      ...(rt?.toolOperations??[]).filter(o=>o.effect!=='read-only'&&o.phase==='UNKNOWN').map(o=>o.id)].slice(-32),
    unresolved:[...(rt?.operations??[]).filter(o=>o.status==='issued'||o.status==='unknown').map(o=>o.id),
      ...(rt?.toolOperations??[]).filter(o=>o.phase==='UNKNOWN').map(o=>o.id),...(rt?.charges??[]).filter(c=>c.state==='unknown').map(c=>c.id)].slice(-64),
    outputs:[...outputs.entries()].slice(0,64).map(([name,hash])=>({name,ref:'sha256:'+hash}))}
}

/** The existing shared coordination ledger binds payer, owner, target and one physical task request. */
export class HandoffIntents {
  constructor(private readonly db:DatabaseSync,readonly space:string) {
    db.exec([
      'CREATE TABLE IF NOT EXISTS m2a_intents(key TEXT PRIMARY KEY,source TEXT NOT NULL,origin TEXT NOT NULL,intent TEXT NOT NULL,target TEXT NOT NULL,spec TEXT NOT NULL,authority TEXT NOT NULL,task TEXT,receipt TEXT,UNIQUE(source,origin,intent))',
      'CREATE INDEX IF NOT EXISTS m2a_target ON m2a_intents(target,task)',
      'CREATE TABLE IF NOT EXISTS m2a_amendments(key TEXT NOT NULL,request TEXT NOT NULL,artifact TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,delivery TEXT NOT NULL,PRIMARY KEY(key,request))',
      'CREATE TABLE IF NOT EXISTS m2a_cancel(key TEXT PRIMARY KEY)',
      'CREATE TABLE IF NOT EXISTS m2a_amendment_inputs(key TEXT NOT NULL,request TEXT NOT NULL,inputs TEXT NOT NULL,PRIMARY KEY(key,request))',
      'CREATE TABLE IF NOT EXISTS m2a_amendment_retries(key TEXT NOT NULL,request TEXT NOT NULL,original TEXT NOT NULL,PRIMARY KEY(key,request),FOREIGN KEY(key,original) REFERENCES m2a_amendments(key,request))',
    ].join(';'))
    atomic(db,()=>{
      if(!db.prepare('PRAGMA table_info(m2a_amendments)').all().some(column=>column.name==='impact'))db.exec('ALTER TABLE m2a_amendments ADD COLUMN impact TEXT')
    })
  }
  private row(r:Record<string,unknown>|undefined):HandoffBinding|undefined {
    if(!r)return
    return {key:String(r.key),source:String(r.source),spec:JSON.parse(String(r.spec)),authority:JSON.parse(String(r.authority)),taskId:r.task==null?null:String(r.task)}
  }
  accept(version:MarkdownVersion,spec:HandoffSpec,authority:HandoffAuthority){
    if(version.originId!==spec.origin||version.digest!==spec.digest||version.revision!==spec.revision||version.artifactId!==spec.artifactId)throw new HippoError('HANDOFF_BINDING','交接内容与所选版本不符')
    const key=digestOf(JSON.stringify([this.space,spec.origin,spec.intentId]))
    return atomic(this.db,()=>{
      const old=this.byKey(key)
      if(old){
        if(JSON.stringify(old.spec)!==JSON.stringify(spec))throw new HippoError('HANDOFF_CONFLICT','此执行请求已绑定其他内容、模型或目标')
        return old
      }
      const earlier=this.db.prepare('SELECT receipt FROM m2a_intents WHERE source=? AND origin=? AND target=? AND json_extract(spec,\'$.digest\')=? AND receipt IS NOT NULL').all(this.space,spec.origin,spec.target,spec.digest)
      for(const row of earlier){
        const prior=JSON.parse(String(row.receipt)) as HandoffReceipt
        if(prior.pendingEffects?.length)throw new HippoError('HANDOFF_UNRECONCILED','请先核对上一任务 '+prior.taskId+' 的未确认操作 '+prior.pendingEffects[0])
      }
      this.db.prepare('INSERT INTO m2a_intents(key,source,origin,intent,target,spec,authority) VALUES(?,?,?,?,?,?,?)')
        .run(key,this.space,spec.origin,spec.intentId,spec.target,JSON.stringify(spec),JSON.stringify(authority))
      return this.byKey(key)!
    })
  }
  byKey(key:string){return this.row(this.db.prepare('SELECT * FROM m2a_intents WHERE key=?').get(key))}
  fromOrigin(origin:string,intent:string){
    const b=this.row(this.db.prepare('SELECT * FROM m2a_intents WHERE source=? AND origin=? AND intent=?').get(this.space,origin,intent))
    if(!b)throw new HippoError('HANDOFF_MISSING','当前工作区和对话没有这次交接')
    return b
  }
  forRequest(request:string){
    if(!request.startsWith('m2a-run-'))return
    const b=this.byKey(request.slice(8))
    return b?.spec.target===this.space?b:undefined
  }
  hasChildren(origin:string){return Boolean(this.db.prepare('SELECT 1 FROM m2a_intents WHERE source=? AND origin=? LIMIT 1').get(this.space,origin))}
  pending(){return this.db.prepare("SELECT key FROM m2a_intents WHERE task IS NULL AND receipt IS NULL AND key NOT IN (SELECT key FROM m2a_cancel) ORDER BY rowid").all().map(r=>String(r.key))}
  cancelled(key:string){return Boolean(this.db.prepare('SELECT 1 FROM m2a_cancel WHERE key=?').get(key))}
  cancellations(){return this.db.prepare("SELECT i.* FROM m2a_intents i JOIN m2a_cancel c ON c.key=i.key WHERE i.task IS NOT NULL AND json_extract(i.receipt,'$.state') IN ('queued','working','cancelling','interrupted','blocked')").all().map(r=>this.row(r)!)}
  private markCancelled(b:HandoffBinding,reason:string){
    this.db.prepare('INSERT OR IGNORE INTO m2a_cancel VALUES(?)').run(b.key)
    const receipt={...emptyReceipt(b),state:'canceled',stage:'canceled',summary:reason}
    this.db.prepare('UPDATE m2a_intents SET receipt=? WHERE key=? AND task IS NULL').run(JSON.stringify(receipt),b.key)
  }
  requestCancel(b:HandoffBinding){atomic(this.db,()=>this.markCancelled(b,'已撤回交接'))}
  retireGrant(origin:string,grant:string){
    atomic(this.db,()=>{
      const rows=this.db.prepare("SELECT * FROM m2a_intents WHERE source=? AND origin=? AND task IS NULL AND json_extract(authority,'$.readyGrant')=?").all(this.space,origin,grant)
      for(const row of rows)this.markCancelled(this.row(row)!,'原交接授权已撤销')
    })
  }
  assertDeliverable(key:string){
    if(this.cancelled(key))throw new HippoError('HANDOFF_CANCELLED','交接或原授权已撤回')
  }
  /** Serialize the last receiver commit with withdrawal on the shared coordination ledger. */
  admitDelivery<T>(key:string,create:()=>T):T{
    return atomic(this.db,()=>{this.assertDeliverable(key);return create()})
  }
  receipt(b:HandoffBinding):HandoffReceipt {
    const r=this.db.prepare('SELECT receipt FROM m2a_intents WHERE key=?').get(b.key)
    const receipt=r?.receipt?JSON.parse(String(r.receipt)) as HandoffReceipt:emptyReceipt(b)
    receipt.amendments=this.db.prepare('SELECT * FROM m2a_amendments WHERE key=? ORDER BY rowid').all(b.key).map(a=>({
      requestId:String(a.request),artifactId:String(a.artifact),revision:Number(a.revision),digest:String(a.digest),delivery:String(a.delivery),adoption:'unconfirmed',...(a.impact?{impact:JSON.parse(String(a.impact)) as AmendmentImpact}:{})}))
    return receipt
  }
  list(origin:string){return this.db.prepare('SELECT * FROM m2a_intents WHERE source=? AND origin=? ORDER BY rowid').all(this.space,origin).map(r=>this.receipt(this.row(r)!))}
  defer(b:HandoffBinding,reason:string){
    const r={...emptyReceipt(b),state:'waiting',stage:'delivery',summary:hasSecrets(reason)?'交接需要检查连接。':reason.slice(0,1400)}
    this.db.prepare('UPDATE m2a_intents SET receipt=? WHERE key=? AND task IS NULL AND key NOT IN (SELECT key FROM m2a_cancel)').run(JSON.stringify(r),b.key)
  }
  /** On receiver startup, the saved follow-up and its attachments can acknowledge a missing delivery receipt. */
  observe(t:Task,recovering=false){
    const b=this.forRequest(t.requestId)
    if(!b||t.compose?.handoffKey!==b.key)return
    if(b.taskId&&b.taskId!==t.id)throw new HippoError('HANDOFF_CONFLICT','原请求已有对应任务')
    const r=taskReceipt(b,t)
    this.db.prepare('UPDATE m2a_intents SET task=?,receipt=? WHERE key=?').run(t.id,JSON.stringify(r),b.key)
    if(recovering){
      const pending=this.db.prepare("SELECT a.request,a.digest,i.inputs FROM m2a_amendments a LEFT JOIN m2a_amendment_inputs i USING(key,request) WHERE a.key=? AND a.delivery='pending'").all(b.key)
      for(const row of pending){
        const id=amendmentInputId(b.key,String(row.request))
        const input=t.messages.find(m=>m.requestId===id && m.from==='user' && m.parentId===t.id)
        const [doc,...dependencies]=input?.attachments??[]
        const digests=dependencies.map(item=>item.kind==='folder'?null:inputRef(item).attachmentId)
        if(doc?.kind==='file' && doc.file.attachmentId==='sha256:'+row.digest && JSON.stringify(digests)===(row.inputs??'[]'))
          this.db.prepare("UPDATE m2a_amendments SET delivery='delivered' WHERE key=? AND request=? AND delivery='pending'").run(b.key,String(row.request))
      }
    }
  }
  amendment(b:HandoffBinding,request:string,v:MarkdownVersion,impact?:AmendmentImpact) {
    return atomic(this.db,()=>{
      const bindInputs=(original:string)=>this.db.prepare('INSERT OR IGNORE INTO m2a_amendment_inputs VALUES(?,?,?)')
        .run(b.key,original,JSON.stringify((v.inputs??[]).map(item=>inputRef(item).attachmentId)))
      const alias=this.db.prepare('SELECT original FROM m2a_amendment_retries WHERE key=? AND request=?').get(b.key,request)
      const old=this.db.prepare('SELECT * FROM m2a_amendments WHERE key=? AND request=?').get(b.key,String(alias?.original??request))
      const latest=old??this.db.prepare('SELECT * FROM m2a_amendments WHERE key=? ORDER BY rowid DESC LIMIT 1').get(b.key)
      if(latest?.artifact===v.artifactId && latest.revision===v.revision && latest.digest===v.digest){
        const original=String(latest.request)
        if(!old)this.db.prepare('INSERT INTO m2a_amendment_retries VALUES(?,?,?)').run(b.key,request,original)
        if(latest.delivery==='pending')bindInputs(original)
        return {original,requestId:amendmentInputId(b.key,original),delivered:latest.delivery==='delivered'}
      }
      if(old)throw new HippoError('HANDOFF_CONFLICT','该修订请求已绑定其他版本')
      if(latest?.delivery==='pending')throw new HippoError('HANDOFF_PENDING','上一项修订仍待送达，请先重试送达该修订')
      const artifact=latest?.artifact??b.spec.artifactId, base=Number(latest?.revision??b.spec.revision)
      if(impact && (impact.fromRevision!==base || impact.fromArtifactId && impact.fromArtifactId!==artifact) || artifact===v.artifactId && v.revision<base)
        throw new HippoError('MARKDOWN_CONFLICT','任务已收到其他修订，请核对最新回执')
      this.assertDeliverable(b.key)
      this.db.prepare("INSERT INTO m2a_amendments(key,request,artifact,revision,digest,delivery,impact) VALUES(?,?,?,?,?,'pending',?)").run(b.key,request,v.artifactId,v.revision,v.digest,impact?JSON.stringify(impact):null)
      bindInputs(request)
      return {original:request,requestId:amendmentInputId(b.key,request),delivered:false}
    })
  }
  amended(b:HandoffBinding,request:string){
    this.db.prepare("UPDATE m2a_amendments SET delivery='delivered' WHERE key=? AND request=? AND delivery='pending'").run(b.key,request)
    const amendment=this.receipt(b).amendments.find(a=>a.requestId===request)!
    return {intentId:b.spec.intentId,taskId:b.taskId,...amendment}
  }
  validateAmendment(b:HandoffBinding,id:string,request:string,digest:string){
    const row=this.db.prepare('SELECT digest FROM m2a_amendments WHERE key=? AND request=?').get(b.key,request)
    if(!row||row.digest!==digest||id!==amendmentInputId(b.key,request))throw new HippoError('HANDOFF_CONFLICT','修订内容与已登记的版本不符')
    const input=this.db.prepare('SELECT inputs FROM m2a_amendment_inputs WHERE key=? AND request=?').get(b.key,request)
    return input?JSON.parse(String(input.inputs)) as string[]:[]
  }
}
