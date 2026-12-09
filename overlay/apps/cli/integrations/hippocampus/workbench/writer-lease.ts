import {randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {atomic,processAlive} from './coordination-db.ts'
import {HippoError} from './state.ts'
import type {ToolOperation} from './tool-contract.ts'

export interface WriterScope {store:string; workspace:string; task:string; agent:string}
export interface WriterPin {operation:string; session:string; window:string; generation:number; call:string; input:string; capability:string}
export type WriterProof=(pins:WriterPin[])=>object[]|undefined
export interface WriterGuard {check():void; untracked():void; pin(op:ToolOperation):void}
export interface WriterLease extends WriterGuard {epoch:string; finish(hold?:boolean):void}
type Row={id:string;root:string;pid:number;project:string;scope:string;host:string;epoch:string;state:string;tracked:number}

const normalized=(field:string)=>"rtrim(lower(replace("+field+",char(92),'/')),'/')||'/'"
const a=normalized('root'),b=normalized('NEW.root')
// Retain the original three columns and positional INSERT ABI. Old clients also respect new reservations.
export const writerSchema=[
  'CREATE TABLE IF NOT EXISTS writer_owners(id TEXT PRIMARY KEY, project TEXT NOT NULL, scope TEXT NOT NULL, host TEXT NOT NULL, epoch TEXT NOT NULL UNIQUE, state TEXT NOT NULL, tracked INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS writer_operations(epoch TEXT NOT NULL, operation TEXT NOT NULL, pin TEXT NOT NULL, PRIMARY KEY(epoch,operation))',
  'CREATE TABLE IF NOT EXISTS writer_decisions(seq INTEGER PRIMARY KEY, id TEXT NOT NULL, epoch TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL)',
  "CREATE TRIGGER IF NOT EXISTS writer_overlap BEFORE INSERT ON legacy_writers WHEN EXISTS(SELECT 1 FROM legacy_writers WHERE instr(("+a+"),("+b+"))=1 OR instr(("+b+"),("+a+"))=1) BEGIN SELECT RAISE(ABORT,'WRITER_BUSY'); END",
  ...['DELETE','UPDATE'].map(action=>"CREATE TRIGGER IF NOT EXISTS writer_guard_"+action+" BEFORE "+action+" ON legacy_writers WHEN EXISTS(SELECT 1 FROM writer_owners WHERE id=OLD.id) BEGIN SELECT RAISE(ABORT,'WRITER_FENCED'); END")
].join(';')

export function writerError(error:unknown):never {
  const e=error as {errcode?:number;message?:string}
  if(e.errcode && [11,26].includes(e.errcode&255))throw new HippoError('WRITER_LEDGER_CORRUPT','项目写入协调账本损坏，项目操作已暂停。可在未选择文件夹的新对话中处理粘贴内容和附件。',error)
  if(e.errcode && [5,6].includes(e.errcode&255))throw new HippoError('WRITER_SQLITE_BUSY','写入协调器正忙，请稍后重试',error)
  if(e.message==='WRITER_BUSY')throw new HippoError('WRITER_BUSY','项目已有直接写入者或待核对的旧操作',error)
  throw error
}
function transaction<T>(db:DatabaseSync,op:()=>T):T {
  try{return atomic(db,op)}catch(e){return writerError(e)}
}
function pinOf(op:ToolOperation):WriterPin {
  const c=op.calls[0]
  if(!c)throw new HippoError('WRITER_UNCONFIRMED','这项写入缺少可核对的原始工具调用')
  return {operation:op.id,session:c.session,window:c.window,generation:c.generation,call:c.callId,input:op.inputDigest,capability:op.capability}
}
export function claimWriter(db:DatabaseSync,project:{root:string;id:string},id:string,host:string,isProtected:()=>boolean,scope?:WriterScope,prove?:WriterProof):WriterLease {
  const epoch=randomUUID(),identity=scope?JSON.stringify([scope.store,scope.workspace,scope.task,scope.agent]):'',tracked=Number(Boolean(prove))
  const row=()=>db.prepare('SELECT l.*, w.project,w.scope,w.host,w.epoch,w.state,w.tracked FROM legacy_writers l LEFT JOIN writer_owners w USING(id) WHERE l.id=?').get(id) as Row|undefined
  const audit=(which:string,action:string,detail:object)=>db.prepare('INSERT INTO writer_decisions(id,epoch,action,detail) VALUES(?,?,?,?)').run(id,which,action,JSON.stringify(detail))
  const fenced=()=>new HippoError('WRITER_FENCED','这次写入授权已失效，请核对当前任务')
  const check=()=>{
    const r=row()
    if(!r||r.epoch!==epoch||r.host!==host||r.pid!==process.pid||r.state!=='active'||r.scope!==identity||r.project!==project.id)throw fenced()
  }
  const refusal=transaction(db,()=>{
    if(isProtected())throw new HippoError('PROJECT_GOVERNED','该项目的变更需要在工作区草稿中审阅')
    const old=row()
    if(old){
      const pins=old.epoch?db.prepare('SELECT pin FROM writer_operations WHERE epoch=? ORDER BY operation').all(old.epoch).map(r=>JSON.parse(String(r.pin)) as WriterPin):[]
      const deny=(code:string,message:string)=>{
        audit(old.epoch??'unversioned','refused',{old,pins,code,claimant:{scope,host,pid:process.pid}})
        return new HippoError(code,message)
      }
      if(!old.epoch||old.scope!==identity||old.project!==project.id||old.root!==project.root||!old.tracked||!prove)
        return deny('WRITER_OWNER_UNVERIFIED','无法核对原写入者的身份或操作范围，已保留原锁')
      if(processAlive(old.pid) && !(old.state==='held'&&old.host===host&&old.pid===process.pid))
        return deny('WRITER_BUSY','原写入者仍然有效，不能接管')
      const receipts=prove(pins)
      if(!receipts)return deny('WRITER_UNRESOLVED','原写入结果未确认，请用原操作编号核对回执')
      db.prepare('DELETE FROM writer_owners WHERE id=? AND epoch=?').run(id,old.epoch)
      db.prepare('DELETE FROM legacy_writers WHERE id=? AND pid=?').run(id,old.pid)
      audit(old.epoch,'recovered',{old,receipts,successor:epoch,newHost:host,newPid:process.pid})
    }
    db.prepare('INSERT INTO legacy_writers VALUES(?,?,?)').run(id,project.root,process.pid)
    db.prepare('INSERT INTO writer_owners VALUES(?,?,?,?,?,?,?)').run(id,project.id,identity,host,epoch,'active',tracked)
    audit(epoch,'acquired',{root:project.root,project:project.id,scope,host,pid:process.pid,previous:old?.epoch})
  })
  if(refusal)throw refusal
  return {epoch,check,untracked(){
    transaction(db,()=>{check();db.prepare('UPDATE writer_owners SET tracked=0 WHERE id=? AND epoch=? AND tracked=1').run(id,epoch)})
  },pin(op){
    transaction(db,()=>{
      check()
      if(!scope||op.task!==scope.task||op.owner!==scope.agent)throw fenced()
      const pin=JSON.stringify(pinOf(op))
      const existing=db.prepare('SELECT pin FROM writer_operations WHERE epoch=? AND operation=?').get(epoch,op.id)
      if(existing){if(existing.pin!==pin)throw fenced();return}
      db.prepare('INSERT INTO writer_operations VALUES(?,?,?)').run(epoch,op.id,pin)
    })
  },finish(hold=false){
    transaction(db,()=>{
      const current=row()
      if(current?.epoch!==epoch||current.host!==host||current.pid!==process.pid||current.state!=='active')return
      if(hold)db.prepare("UPDATE writer_owners SET state='held' WHERE id=? AND epoch=?").run(id,epoch)
      else{
        db.prepare('DELETE FROM writer_owners WHERE id=? AND epoch=?').run(id,epoch)
        db.prepare('DELETE FROM legacy_writers WHERE id=? AND pid=?').run(id,process.pid)
      }
      audit(epoch,hold?'held':'released',{host,pid:process.pid})
    })
  }}
}
