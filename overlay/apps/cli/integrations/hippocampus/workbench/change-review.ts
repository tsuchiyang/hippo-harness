import {closeSync,existsSync,fsyncSync,lstatSync,openSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {atomic} from './coordination-db.ts'
import {inside,projectName,samePath} from './composition-files.ts'
import {executionDirectory} from './peer-workspace.ts'
import {readToolReceipt} from './tool-contract.ts'
import {HippoError,type Store,type Task} from './state.ts'
import {sha,type WriteCoordinator} from './write-coordinator.ts'

type Checkpoint={missing?:boolean;text?:string;identity?:string}
function checkpoint(home:string,task:Task,id:string,phase:string):Checkpoint {
  const file=join(home,'tasks',task.id,'file-history',id+'.'+phase+'.json')
  if(!/^[\w-]+$/u.test(id)||!samePath(realpathSync.native(file),file))throw Error('回退点不可用')
  const st=lstatSync(file)
  if(!st.isFile()||st.nlink!==1||st.size>4*1024*1024)throw Error('回退点不可用')
  return JSON.parse(readFileSync(file,'utf8'))
}
function owned(home:string,task:Task,id:string){
  const j=task.runtime?.jobs.find(j=>j.id===id),op=task.runtime?.toolOperations?.find(o=>o.id===id)
  if(!j?.path||!projectName(j.path)||j.status!=='succeeded'||!op||op.phase!=='CONFIRMED'||op.owner!==task.agentId||
    op.task!==task.id||op.actor!==j.actor||op.target!==j.path||!['file.write','file.edit'].includes(op.capability)||!op.receiptDigest)throw Error('此操作没有可核对的本地文件写入回执')
  readToolReceipt(home,op)
  const before=checkpoint(home,task,id,'before'),after=checkpoint(home,task,id,'after')
  const initial=before.missing?'missing':typeof before.text==='string'?sha(before.text):undefined
  if(!initial||typeof after.text!=='string'||!after.identity||j.before?.files[j.path]!==initial||
    sha(after.text)!==op.fileDigest||j.after?.files[j.path]!==op.fileDigest||initial===op.fileDigest)throw Error('文件、来源或检查点摘要不匹配')
  const cwd=realpathSync.native(executionDirectory(home,task)),path=join(cwd,j.path)
  if(!samePath(realpathSync.native(path),path))throw Error('文件已被重定向')
  const stat=lstatSync(path,{bigint:true})
  if(!stat.isFile()||stat.nlink!==1n||[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join('/')!==after.identity||
    sha(readFileSync(path))!==op.fileDigest)throw Error('文件在此任务写入后已改变')
  return {j,op,before,cwd,path}
}
function receiptTable(writes:WriteCoordinator){writes.db.exec('CREATE TABLE IF NOT EXISTS local_reverts(home TEXT,task TEXT,operation TEXT,phase TEXT NOT NULL,receipt TEXT NOT NULL,PRIMARY KEY(home,task,operation))')}
export function reviewChanges(home:string,store:Store,writes:WriteCoordinator,task:Task) {
  receiptTable(writes)
  const items=(task.runtime?.jobs??[]).filter(j=>j.path&&['write','edit'].includes(j.name)&&
    store.trust.decision({category:'file',action:'read',risk:'read',path:j.path}).allowed).map(j=>{
    const row=writes.db.prepare('SELECT phase,receipt FROM local_reverts WHERE home=? AND task=? AND operation=?').get(home,task.id,j.id)
    let reason:string|null=null
    try{store.trust.assert({category:'file',action:'write',risk:'local-write',path:j.path!});owned(home,task,j.id)}
    catch(e){reason=(e as Error).message}
    const checkpoint=task.runtime?.toolOperations?.find(o=>o.id===j.id)?.receiptDigest
    return {operation:j.id,path:j.path,checkpoint,phase:row?.phase??null,reason,canUndo:!row&&!reason&&['completed','failed','canceled'].includes(task.state)}
  })
  return {taskId:task.id,items,verification:task.runtime?.loop?.verification?.status??null,
    external:(task.runtime?.operations??[]).map(o=>({id:o.id,state:o.status}))}
}
export function undoChange(home:string,store:Store,writes:WriteCoordinator,task:Task,id:string,expected:unknown){
  receiptTable(writes)
  if(!['completed','failed','canceled'].includes(task.state))throw new HippoError('UNDO_ACTIVE','请先结束任务后再回退')
  const op=task.runtime?.toolOperations?.find(o=>o.id===id)
  const job=task.runtime?.jobs.find(j=>j.id===id)
  if(!job?.path||!op?.receiptDigest||op.receiptDigest!==expected)throw new HippoError('UNDO_SCOPE','请选择这次写入的原始回执')
  const recheck=()=>{
    store.trust.assert({category:'file',action:'read',risk:'read',path:job.path!})
    store.trust.assert({category:'file',action:'write',risk:'local-write',path:job.path!})
  }
  recheck()
  const db=writes.db,old=db.prepare('SELECT phase,receipt FROM local_reverts WHERE home=? AND task=? AND operation=?').get(home,task.id,id)
  if(old){if(old.phase==='confirmed')return JSON.parse(String(old.receipt));throw new HippoError('UNDO_RECONCILE','上次回退尚待核对，请先审阅原文件')}
  const proof=owned(home,task,id)
  const receipt={taskId:task.id,operation:id,path:proof.j.path!,checkpoint:op.receiptDigest,before:proof.op.fileDigest,restored:proof.before.missing?null:sha(proof.before.text!),at:new Date().toISOString()}
  db.prepare('INSERT INTO local_reverts VALUES(?,?,?,?,?)').run(home,task.id,id,'pending',JSON.stringify(receipt))
  let touching=false
  try{return atomic(db,()=>{
    const {before,cwd,path}=owned(home,task,id)
    recheck()
    if(db.prepare('SELECT root FROM legacy_writers').all().some(r=>inside(String(r.root),cwd)||inside(cwd,String(r.root)))||
      db.prepare('SELECT 1 FROM merge_leases WHERE project IN (SELECT id FROM protected_projects WHERE root=?) LIMIT 1').get(cwd))
      throw new HippoError('UNDO_BUSY','另一个写入者仍持有此项目')
    if(before.missing){touching=true;unlinkSync(path)}
    else{
      const tmp=join(dirname(path),'.hippo-revert-'+randomUUID())
      const fd=openSync(tmp,'wx',Number(lstatSync(path).mode))
      try{try{writeFileSync(fd,before.text!);fsyncSync(fd)}finally{closeSync(fd)}
        owned(home,task,id);touching=true;renameSync(tmp,path)
      }finally{if(existsSync(tmp))unlinkSync(tmp)}
    }
    if(before.missing?existsSync(path):sha(readFileSync(path))!==receipt.restored)throw new HippoError('UNDO_RECONCILE','请核对当前文件和回退记录')
    db.prepare("UPDATE local_reverts SET phase='confirmed' WHERE home=? AND task=? AND operation=?").run(home,task.id,id)
    return receipt
  })}catch(e){if(!touching)db.prepare("DELETE FROM local_reverts WHERE home=? AND task=? AND operation=? AND phase='pending'").run(home,task.id,id);throw e}
}
