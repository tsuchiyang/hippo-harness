import { requireRef,type ExperimentArm } from './collaboration-contract.ts'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomic,openLedger } from './coordination-db.ts'
import { runtimeContext } from './runtime-context.ts'
import { sha } from './write-coordinator.ts'
import { HippoError,string } from './state.ts'
import type {MemoryHandoffProgress} from './memory-handoff.ts'
export interface Address {space:string;agent:string}
export interface Ref {id:string;revision:number;sha:string}
interface Fragment {start:number;end:number}
interface Publication {id:string; afterContent:()=>void}
const schema=[
 'CREATE TABLE IF NOT EXISTS actors(space TEXT NOT NULL,agent TEXT NOT NULL,PRIMARY KEY(space,agent))',
 'CREATE TABLE IF NOT EXISTS records(id TEXT NOT NULL,rev INTEGER NOT NULL,sha TEXT NOT NULL,size INTEGER NOT NULL,space TEXT NOT NULL,owner TEXT NOT NULL,fragments TEXT NOT NULL,evidence TEXT NOT NULL,source TEXT NOT NULL,PRIMARY KEY(id,rev))',
 'CREATE TABLE IF NOT EXISTS grants(id TEXT PRIMARY KEY,record TEXT NOT NULL,rev INTEGER NOT NULL,space TEXT NOT NULL,recipient TEXT NOT NULL,rights TEXT NOT NULL,selected TEXT NOT NULL,expires INTEGER NOT NULL,revoked INTEGER NOT NULL,revoked_by TEXT)',
 'CREATE TABLE IF NOT EXISTS reads(id TEXT PRIMARY KEY,grant_id TEXT NOT NULL,record TEXT NOT NULL,revision INTEGER NOT NULL,sha TEXT NOT NULL,reader TEXT NOT NULL,space TEXT NOT NULL,parts TEXT NOT NULL,bytes INTEGER NOT NULL,at INTEGER NOT NULL)'
].join(';')
export class MemoryExchange {
  private readonly db
  private readonly container
  constructor(home:string,private python:string,private readonly arm?:ExperimentArm,private readonly wheel?:string){
    this.container=join(home,'memory-exchange');mkdirSync(this.container,{recursive:true});this.db=openLedger(join(this.container,'access.sqlite'),schema)
    try{
      atomic(this.db,()=>{
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('grants') WHERE name='revoked_by'").get())
          this.db.exec('ALTER TABLE grants ADD COLUMN revoked_by TEXT')
      })
    }catch(error){this.db.close();throw error}
  }
  private allowExchange(){if(this.arm && this.arm!=='D')throw new HippoError('EXPERIMENT_PROTOCOL','Memory exchange is disabled in this workspace.')}
  actor(a:Address){this.db.prepare('INSERT OR IGNORE INTO actors VALUES(?,?)').run(a.space,a.agent)}
  private address(a:Address){if(!this.db.prepare('SELECT 1 FROM actors WHERE space=? AND agent=?').get(a.space,a.agent))throw new HippoError('MEMORY_AGENT','未登记的成员或工作区')}
  checkParticipants(owner:Address,to:Address){
    this.allowExchange();this.address(owner);this.address(to)
    if(to.space!==owner.space||to.agent===owner.agent)throw new HippoError('MEMORY_SCOPE','交接需要同一工作区的另一成员')
  }
  async publish(a:Address,text:string,source:string,evidence:string[],parts:Record<string,Fragment>,previous?:Ref,current=()=>true,publication?:Publication){
    this.allowExchange();if(previous!==undefined)requireRef(previous)
    this.address(a)
    const raw=Buffer.from(text)
    if(!raw.length||raw.length>90000||!source||!evidence.length)throw new HippoError('MEMORY_SOURCE','需要有效的原文、来源及证据引用')
    const entries=Object.entries(parts)
    if(entries.length>100)throw new Error('片段数量过多')
    for(const [k,v] of entries){
      if(!/^[\w.-]{1,64}$/u.test(k)||!v||!Number.isSafeInteger(v.start)||!Number.isSafeInteger(v.end)||v.start<0||v.start>=v.end||v.end>raw.length)throw new Error('片段字节范围无效')
      new TextDecoder('utf-8',{fatal:true}).decode(raw.subarray(v.start,v.end))
    }
    const value=await runtimeContext(this.python,{action:'exchange.put',container:this.container,text},undefined,this.wheel)
    if(value.sha!==sha(raw)||value.bytes!==raw.length)throw Error('Runtime 原文字节不符')
    publication?.afterContent()
    return atomic(this.db,()=>{
      if(!current())throw new HippoError('WINDOW_RETIRED','发布窗口已交回执行权')
      const id=previous?.id??publication?.id??randomUUID(),revision=previous?previous.revision+1:1
      if(publication){
        const old=this.db.prepare('SELECT * FROM records WHERE id=? AND rev=?').get(id,revision)
        if(old){
          if(old.space!==a.space||old.owner!==a.agent||old.sha!==value.sha||old.size!==raw.length||old.source!==source||
            old.evidence!==JSON.stringify(evidence)||old.fragments!==JSON.stringify(parts))throw new HippoError('MEMORY_CONFLICT','既有操作对应另一份来源')
          return {id,revision,sha:String(value.sha),source,evidence}
        }
      }
      if(previous){
        const r=this.db.prepare('SELECT * FROM records WHERE id=? ORDER BY rev DESC LIMIT 1').get(id)
        if(!r||r.space!==a.space||r.owner!==a.agent||r.rev!==previous.revision||r.sha!==previous.sha)throw new HippoError('MEMORY_REVISION','记忆修订已变化')
      }
      this.db.prepare('INSERT INTO records VALUES(?,?,?,?,?,?,?,?,?)').run(id,revision,String(value.sha),raw.length,a.space,a.agent,JSON.stringify(parts),JSON.stringify(evidence),source)
      return {id,revision,sha:String(value.sha),source,evidence}
    })
  }
  private record(ref:Ref){
    requireRef(ref)
    const r=this.db.prepare('SELECT * FROM records WHERE id=? AND rev=? AND sha=?').get(ref.id,ref.revision,ref.sha)
    if(!r)throw new HippoError('MEMORY_REVISION','固定修订或内容摘要不匹配')
    return r
  }
  grant(owner:Address,to:Address,ref:Ref,rights:string,parts:string[],expires:number,operator=false,grantId?:string,checkPrior?:()=>void){
    this.allowExchange();requireRef(ref)
    if(this.arm && owner.space!==to.space)throw new HippoError('EXPERIMENT_PROTOCOL','Use a recipient in this workspace.')
    return atomic(this.db,()=>{
      checkPrior?.()
      this.address(owner);this.address(to);const r=this.record(ref)
      if(r.space!==owner.space||r.owner!==owner.agent||owner.space!==to.space&&!operator)throw new HippoError('MEMORY_SCOPE','跨工作区共享需要所有者的明确授权')
      const ranges=JSON.parse(String(r.fragments))
      if(!Number.isSafeInteger(expires)||expires<=Date.now()||!['READ','READ_SELECTED_FRAGMENTS'].includes(rights)||
        rights==='READ_SELECTED_FRAGMENTS'&&(!parts.length||parts.some(p=>!Object.hasOwn(ranges,p))))throw new HippoError('MEMORY_GRANT','无效权限、期限或片段')
      const id=grantId??randomUUID(),old=grantId?this.db.prepare('SELECT * FROM grants WHERE id=?').get(id):undefined
      if(old){
        this.checkHandoff(owner,to,ref,id)
        if(old.rights!==rights||old.selected!==JSON.stringify(parts)||old.expires!==expires)throw new HippoError('MEMORY_CONFLICT','既有授权范围不同')
      }else this.db.prepare('INSERT INTO grants(id,record,rev,space,recipient,rights,selected,expires,revoked) VALUES(?,?,?,?,?,?,?,?,0)').run(id,ref.id,ref.revision,to.space,to.agent,rights,JSON.stringify(parts),expires)
      return {grant:id,ref,rights,parts,expires,to}
    })
  }
  /** Resolve only the actor's own record or a revision currently granted to this recipient. */
  inspectRef(a:Address,ref:Ref):Ref{
    this.allowExchange();this.address(a);const r=this.record(ref)
    if(!(r.space===a.space&&r.owner===a.agent)&&!this.db.prepare('SELECT 1 FROM grants WHERE record=? AND rev=? AND space=? AND recipient=? AND revoked=0 AND expires>?').get(ref.id,ref.revision,a.space,a.agent,Date.now()))
      throw new HippoError('MEMORY_DENIED','这份记忆当前不可访问')
    return {id:ref.id,revision:ref.revision,sha:ref.sha}
  }
  /** Recheck a grant on every alias lookup, including owner lookups after revocation or expiry. */
  inspectGrant(a:Address,id:string){
    this.allowExchange();this.address(a)
    const row=this.db.prepare('SELECT g.*,r.space AS origin,r.owner,r.sha FROM grants g JOIN records r ON r.id=g.record AND r.rev=g.rev WHERE g.id=? AND g.revoked=0 AND g.expires>?').get(id,Date.now())
    if(!row||!(row.space===a.space&&row.recipient===a.agent||row.origin===a.space&&row.owner===a.agent))throw new HippoError('MEMORY_DENIED','这项授权当前不可使用')
    return {grant:id,ref:{id:String(row.record),revision:Number(row.rev),sha:String(row.sha)},rights:String(row.rights),parts:JSON.parse(String(row.selected)) as string[],expires:Number(row.expires),to:{space:String(row.space),agent:String(row.recipient)}}
  }
  /** Check both reserved identifiers when recovery finds no publication plan. */
  hasPublication(record:string,grant:string){
    return !!this.db.prepare('SELECT 1 FROM records WHERE id=? UNION ALL SELECT 1 FROM grants WHERE id=? LIMIT 1').get(record,grant)
  }
  /** Historical evidence only. An expired or revoked row still witnesses the original scoped grant. */
  publicationState(owner:Address,to:Address,ref:Ref,id:string,source:string,expires:number){
    const r=this.db.prepare('SELECT * FROM records WHERE id=? AND rev=?').get(ref.id,ref.revision)
    const g=this.db.prepare('SELECT * FROM grants WHERE id=?').get(id)
    if(r&&(r.space!==owner.space||r.owner!==owner.agent||r.sha!==ref.sha||r.source!==source)||
      g&&(!r||g.space!==to.space||g.recipient!==to.agent||g.record!==ref.id||g.rev!==ref.revision||g.rights!=='READ'||g.selected!=='[]'||g.expires!==expires||
        g.revoked!==0&&g.revoked!==1||g.revoked===0&&g.revoked_by!==null))
      throw new HippoError('MEMORY_CONFLICT','原交接的记忆或授权登记不一致')
    const closedGrant:MemoryHandoffProgress['closedGrant']=!g?'unissued':g.revoked===1&&g.revoked_by==='handoff'?'compensated':undefined
    return {record:!!r,grant:!!g,closedGrant}
  }
  /** Preserve an owner or legacy revocation when compensating an undelivered handoff. */
  revokeUndelivered(owner:Address,to:Address,ref:Ref,id:string,source:string,expires:number,stage:MemoryHandoffProgress['stage']):MemoryHandoffProgress['closedGrant']{
    return atomic(this.db,()=>{
      const state=this.publicationState(owner,to,ref,id,source,expires)
      if(stage==='sent'||stage==='grant'&&!state.grant||stage==='record'&&!state.record)
        throw new HippoError('MEMORY_CONFLICT','原交接阶段与登记状态不一致')
      if(state.closedGrant)return state.closedGrant
      const changed=this.db.prepare("UPDATE grants SET revoked=1,revoked_by='handoff' WHERE id=? AND revoked=0 AND revoked_by IS NULL").run(id)
      if(changed.changes)return 'compensated' as const
    })
  }
  /** A handoff must designate the same immutable record and an active grant for its recipient. */
  checkHandoff(owner:Address,to:Address,ref:Ref,id:string){
    this.allowExchange();const record=this.record(ref)
    const g=this.db.prepare('SELECT * FROM grants WHERE id=?').get(id)
    if(record.space!==owner.space||record.owner!==owner.agent||to.space!==owner.space||!g||g.record!==ref.id||g.rev!==ref.revision||g.space!==to.space||g.recipient!==to.agent||g.revoked||Number(g.expires)<=Date.now())throw new HippoError('MEMORY_DENIED','The pinned record needs an active grant for this recipient.')
  }
  /** Fence grant revocation across the separate, synchronous mailbox commit. Its receipt remains independently recoverable. */
  withGrant<T>(owner:Address,to:Address,ref:Ref,id:string,deposit:()=>T):T{
    return atomic(this.db,()=>{this.checkHandoff(owner,to,ref,id);return deposit()})
  }
  revoke(owner:Address,id:string){
    this.allowExchange()
    const result=this.db.prepare("UPDATE grants SET revoked=1,revoked_by='owner' WHERE id=? AND EXISTS(SELECT 1 FROM records r WHERE r.id=grants.record AND r.rev=grants.rev AND r.space=? AND r.owner=?)").run(id,owner.space,owner.agent)
    if(!result.changes)throw new HippoError('MEMORY_GRANT','找不到该授权')
    return {revoked:true}
  }
  inspectPull(a:Address,id:string,ref:Ref,parts:string[],current=()=>true){
    this.allowExchange();requireRef(ref)
    const g=this.db.prepare('SELECT * FROM grants WHERE id=?').get(string(id,'授权'))
    if(!current()||!g||g.revoked||Number(g.expires)<=Date.now()||g.space!==a.space||g.recipient!==a.agent||g.record!==ref.id||g.rev!==ref.revision)throw new HippoError('MEMORY_DENIED','此身份、修订或片段没有有效授权')
    const r=this.record(ref),ranges=JSON.parse(String(r.fragments)) as Record<string,Fragment>,allowed=JSON.parse(String(g.selected)) as string[]
    if(g.rights==='READ_SELECTED_FRAGMENTS'&&(!parts.length||parts.some(p=>!allowed.includes(p)))||parts.some(p=>!Object.hasOwn(ranges,p)))throw new HippoError('MEMORY_DENIED','只能读取获准片段')
    return {r,ranges}
  }
  async pull(a:Address,id:string,ref:Ref,parts:string[],current=()=>true){
    const inspect=()=>this.inspectPull(a,id,ref,parts,current)
    const {ranges}=inspect()
    const value=await runtimeContext(this.python,{action:'exchange.read',container:this.container,sha:ref.sha},undefined,this.wheel),raw=Buffer.from(String(value.text))
    if(value.sha!==ref.sha||sha(raw)!==ref.sha)throw Error('原文完整性检查失败')
    const text=parts.length?parts.map(p=>{const f=ranges[p]!;return raw.subarray(f.start,f.end).toString('utf8')}).join('\n'):raw.toString('utf8')
    return atomic(this.db,()=>{
      const {r}=inspect(),receipt=randomUUID(),bytes=Buffer.byteLength(text)
      this.db.prepare('INSERT INTO reads VALUES(?,?,?,?,?,?,?,?,?,?)').run(receipt,id,ref.id,ref.revision,ref.sha,a.agent,a.space,JSON.stringify(parts),bytes,Date.now())
      return {receipt,ref,parts,text,bytes,evidence:JSON.parse(String(r.evidence)),source:r.source}
    })
  }
  canReuseFullPull(a:Address,receipt:string,ref:Ref,grant:string){
    return Boolean(this.db.prepare(`SELECT 1 FROM reads p JOIN grants g ON g.id=p.grant_id
      WHERE p.id=? AND p.reader=? AND p.space=? AND p.record=? AND p.revision=? AND p.sha=? AND p.parts='[]'
      AND g.record=p.record AND g.rev=p.revision AND g.recipient=p.reader AND g.space=p.space
      AND g.id=? AND g.rights='READ' AND g.revoked=0 AND g.expires>?`).get(receipt,a.agent,a.space,ref.id,ref.revision,ref.sha,grant,Date.now()))
  }
  records(a:Address){
    const records=this.db.prepare('SELECT id,rev,sha,source,fragments FROM records WHERE space=? AND owner=? ORDER BY rowid DESC').all(a.space,a.agent).map(r=>({ref:{id:r.id,revision:r.rev,sha:r.sha},source:r.source,parts:Object.keys(JSON.parse(String(r.fragments)))}))
    const grants=this.db.prepare('SELECT g.* FROM grants g JOIN records r ON r.id=g.record AND r.rev=g.rev WHERE r.space=? AND r.owner=? ORDER BY g.rowid DESC').all(a.space,a.agent)
    return {records,grants}
  }
  receipts(a:Address){return this.db.prepare('SELECT * FROM reads WHERE space=? AND reader=? ORDER BY at').all(a.space,a.agent)}
  /** Select the recipient's actual pull for the immutable material identified by this message. */
  handoffRead(a:Address,ref:Ref,grant:string) {
    const access=this.inspectGrant(a,grant)
    if(access.to.space!==a.space||access.to.agent!==a.agent||access.ref.id!==ref.id||access.ref.revision!==ref.revision||access.ref.sha!==ref.sha)
      throw new HippoError('MEMORY_DENIED','读取回执与当前授权版本不同')
    const rows=this.db.prepare('SELECT id,parts FROM reads WHERE space=? AND reader=? AND grant_id=? AND record=? AND revision=? AND sha=? ORDER BY at DESC,rowid DESC').iterate(a.space,a.agent,grant,ref.id,ref.revision,ref.sha)
    const needed=new Set(access.parts),receipts:string[]=[]
    for(const row of rows){
      const parts=JSON.parse(String(row.parts)) as string[]
      if(access.rights==='READ'){if(!parts.length)return [String(row.id)];continue}
      const before=needed.size
      for(const part of parts)needed.delete(part)
      if(needed.size!==before)receipts.push(String(row.id))
      if(!needed.size)return receipts
    }
  }
  close(){this.db.close()}
}
