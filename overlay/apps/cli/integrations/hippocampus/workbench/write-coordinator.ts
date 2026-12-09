import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { atomic, openLedger } from './coordination-db.ts'
import { projectName, textLimit } from './composition-files.ts'
import { HippoError } from './state.ts'
import {claimWriter,writerError,writerSchema,type WriterScope,type WriterProof} from './writer-lease.ts'

export const writeDatabase=(home:string,ws?:string)=>join(process.env.HIPPO_WRITE_LEDGER_HOME??(process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'Hippo','coordination'):ws?resolve(home,'../..'):home),'project-writes.sqlite')
export const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex')
export interface Change {path:string; base:string|null; text:string|null}
export interface MergeProof {tree:string; test:string; passed:boolean; outputHash:string; handoffReview?:string}
export interface MergePlan {goal?:number; project:string;workspace:string;task:string;operation:string;sourceRevision:string;changes:Change[];proof:MergeProof}
const schema = [
  'CREATE TABLE IF NOT EXISTS legacy_writers(id TEXT PRIMARY KEY,root TEXT NOT NULL,pid INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS protected_projects(id TEXT PRIMARY KEY,root TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS merge_ops (id TEXT PRIMARY KEY, project TEXT NOT NULL, workspace TEXT NOT NULL, task TEXT NOT NULL, intent TEXT NOT NULL, phase TEXT NOT NULL, epoch TEXT NOT NULL, expires INTEGER NOT NULL, detail TEXT NOT NULL, updated INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS merge_leases (project TEXT NOT NULL, resource TEXT NOT NULL, op TEXT NOT NULL REFERENCES merge_ops(id), PRIMARY KEY(project,resource))',
  'CREATE INDEX IF NOT EXISTS merge_by_owner ON merge_ops(workspace,task,updated)'
].join(';')
const key = (s:string) => process.platform==='win32'?s.toLowerCase():s
export function projectIdentity(input:string) {
  const path=realpathSync.native(input), st=statSync(path,{bigint:true})
  if(!st.isDirectory())throw new HippoError('PROJECT_ID','项目目录不存在')
  return {root:path,id:sha(st.ino ? String(st.dev)+'/'+String(st.ino) : key(path))}
}
function resource(root:string,name:string) {
  if(!projectName(name)||name.includes('\\')||name.split('/').some(s=>s.endsWith('.')||s.endsWith(' ')||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(s)))throw new HippoError('MERGE_PATH','资源必须是项目内的普通文件')
  const path=resolve(root,name),r=relative(root,path)
  if(!r||isAbsolute(r)||r.startsWith('..'+sep)||r==='..')throw new HippoError('MERGE_PATH','资源越界')
  let cursor=root
  for(const part of r.split(sep)){
    cursor=join(cursor,part)
    const s=lstatSync(cursor,{throwIfNoEntry:false})
    if(!s)break
    if(s.isSymbolicLink()||key(realpathSync.native(cursor))!==key(cursor)||cursor===path&&(!s.isFile()||s.nlink!==1||s.size>textLimit)||cursor!==path&&!s.isDirectory())throw new HippoError('MERGE_PATH','重定向、链接或超限文件不能合入')
  }
  return path
}
export function revision(root:string,name:string):string|null {
  const path=resource(root,name);return existsSync(path)?sha(readFileSync(path)):null
}
export class WriteCoordinator {
  private connection:ReturnType<typeof openLedger>|undefined
  private closed=false
  constructor(private readonly path:string,private readonly host:string=randomUUID()){}
  get db(){
    if(this.closed)throw new HippoError('SERVICE_CLOSING','工作台正在关闭')
    try{return this.connection??=openLedger(this.path,schema+';'+writerSchema)}catch(e){return writerError(e)}
  }
  protect(path:string){
    const project=projectIdentity(path)
    atomic(this.db,()=>{
      for(const r of this.db.prepare('SELECT root FROM legacy_writers').all()){
        const a=key(String(r.root))+sep,b=key(project.root)+sep
        if(a.startsWith(b)||b.startsWith(a))throw new HippoError('PROJECT_BUSY','此项目有直接写入操作正在执行或等待人工核对')
      }
      for(const r of this.db.prepare('SELECT id,root FROM protected_projects').all()){
        if(r.id===project.id)continue
        const a=key(String(r.root))+sep,b=key(project.root)+sep
        if(a.startsWith(b)||b.startsWith(a))throw new HippoError('PROJECT_OVERLAP','嵌套项目须绑定同一根目录以共享写入协调')
      }
      this.db.prepare('INSERT INTO protected_projects VALUES(?,?) ON CONFLICT(id) DO UPDATE SET root=excluded.root').run(project.id,project.root)
    })
  }
  legacy(path:string,id:string){
    if(!path||!existsSync(path))return ()=>{}
    const writer=this.writer(path,id)
    return ()=>writer.finish()
  }
  writer(path:string,id:string,scope?:WriterScope,prove?:WriterProof){
    return claimWriter(this.db,projectIdentity(path),id,this.host,()=>this.protected(path),scope,prove)
  }
  hasWriter(id:string){
    return Boolean(this.db.prepare('SELECT 1 FROM legacy_writers WHERE id=?').get(id))
  }
  protected(path:string){
    if(!existsSync(path))return false
    const a=key(realpathSync.native(path))+sep
    if(statSync(path).isDirectory()&&this.db.prepare('SELECT 1 FROM protected_projects WHERE id=?').get(projectIdentity(path).id))return true
    return this.db.prepare('SELECT root FROM protected_projects').all().some(r=>{const b=key(String(r.root))+sep;return a.startsWith(b)||b.startsWith(a)})
  }
  private row(id:string){return this.db.prepare('SELECT * FROM merge_ops WHERE id=?').get(id)}
  history(workspace:string,task?:string){
    return (task?this.db.prepare('SELECT * FROM merge_ops WHERE workspace=? AND task=? ORDER BY updated DESC').all(workspace,task):
      this.db.prepare('SELECT * FROM merge_ops WHERE workspace=? ORDER BY updated DESC LIMIT 300').all(workspace)).map(r=>({operation:r.id,task:r.task,phase:r.phase,updated:r.updated,detail:JSON.parse(String(r.detail))}))
  }
  private mark(id:string,phase:string,detail:unknown,release:boolean){
    this.db.prepare('UPDATE merge_ops SET phase=?,detail=?,updated=? WHERE id=?').run(phase,JSON.stringify(detail),Date.now(),id)
    if(release)this.db.prepare('DELETE FROM merge_leases WHERE op=?').run(id)
  }
  acquire(plan:MergePlan,ttl=60000){
    if(!plan.changes.length||plan.changes.length>128||!Number.isSafeInteger(ttl)||ttl<1||ttl>600000)throw new HippoError('MERGE_INPUT','合入文件数或租约无效')
    const {root,id:project}=projectIdentity(plan.project)
    const seen=new Set<string>()
    for(const c of plan.changes){
      resource(root,c.path)
      if(seen.has(key(c.path))||c.base!==null&&!/^[0-9a-f]{64}$/u.test(c.base)||c.text!==null&&Buffer.byteLength(c.text)>textLimit)throw new HippoError('MERGE_INPUT','文件、基线或大小不符')
      seen.add(key(c.path))
    }
    this.protect(root)
    const pins=plan.changes.map(c=>({path:c.path,base:c.base,target:c.text===null?null:sha(c.text)}))
    const intent=sha(JSON.stringify([project,plan.workspace,plan.task,plan.sourceRevision,pins,plan.proof]))
    const result=atomic(this.db,()=>{
      const now=Date.now()
      this.db.prepare("DELETE FROM merge_leases WHERE op IN (SELECT id FROM merge_ops WHERE phase='leased' AND expires<=?)").run(now)
      this.db.prepare("UPDATE merge_ops SET phase='expired' WHERE phase='leased' AND expires<=?").run(now)
      const old=this.row(plan.operation)
      if(old){
        if(old.intent!==intent)throw new HippoError('MERGE_ID_REUSED','操作号已用于其他内容')
        if(old.phase==='confirmed')return {epoch:String(old.epoch),confirmed:true}
        if(old.phase==='leased')return {epoch:String(old.epoch),confirmed:false}
        throw new HippoError('MERGE_'+String(old.phase).toUpperCase(),'此操作已结束或需要核对原始回执')
      }
      const epoch=randomUUID(), detail={pins,source:plan.sourceRevision,proof:plan.proof}
      this.db.prepare('INSERT INTO merge_ops VALUES(?,?,?,?,?,?,?,?,?,?)').run(plan.operation,project,plan.workspace,plan.task,intent,'leased',epoch,now+ttl,JSON.stringify(detail),now)
      for(const c of plan.changes){
        const lock=this.db.prepare('SELECT op FROM merge_leases WHERE project=? AND resource=?').get(project,key(c.path))
        const current=revision(root,c.path)
        if(lock||current!==c.base){
          this.mark(plan.operation,'conflict',{...detail,file:c.path,current,held:Boolean(lock)},true)
          return {error:'同一文件正在合入或基线已经变化：'+c.path}
        }
        this.db.prepare('INSERT INTO merge_leases VALUES(?,?,?)').run(project,key(c.path),plan.operation)
      }
      return {epoch,confirmed:false}
    })
    if('error' in result)throw new HippoError('MERGE_CONFLICT',String(result.error))
    return {epoch:result.epoch!,confirmed:result.confirmed!}
  }
  commit(plan:MergePlan,epoch:string,approved:()=>boolean,tree:()=>string,revalidate?:(fingerprint:string)=>MergeProof|undefined) {
    const {root,id:project}=projectIdentity(plan.project)
    const pins=plan.changes.map(c=>({path:c.path,base:c.base,target:c.text===null?null:sha(c.text)}))
    const intent=sha(JSON.stringify([project,plan.workspace,plan.task,plan.sourceRevision,pins,plan.proof]))
    const check=()=>{
      const r=this.row(plan.operation)
      if(!r||r.intent!==intent||r.epoch!==epoch)throw new HippoError('MERGE_FENCED','租约或操作身份已失效')
      return r
    }
    let proof=plan.proof
    const certified=()=>{
      const fingerprint=tree()
      if(fingerprint===proof.tree)return true
      if(!revalidate||plan.changes.some(c=>revision(root,c.path)!==c.base))return false
      const tested=revalidate(fingerprint)
      if(!tested?.passed||tested.tree!==fingerprint||!tested.outputHash)return false
      proof=tested;return true
    }
    const checked=atomic(this.db,()=>{
      const r=check()
      if(r.phase==='confirmed')return 'confirmed'
      if(r.phase!=='leased'||Number(r.expires)<=Date.now())throw new HippoError('MERGE_FENCED','写入租约已经失效')
      if(!approved()||!plan.proof.passed||!plan.proof.test||!plan.proof.outputHash)throw new HippoError('MERGE_APPROVAL','请先完成验证并明确批准这次合入')
      if(!certified()){this.mark(plan.operation,'conflict',{pins,reason:'verification inputs changed',proof:plan.proof},true);return 'conflict'}
      this.mark(plan.operation,'applying',{pins,source:plan.sourceRevision,proof,originalProof:plan.proof,approval:'operator'},false)
      return 'applying'
    })
    if(checked==='conflict')throw new HippoError('MERGE_CONFLICT','验证输入已经改变')
    if(checked==='confirmed')return this.history(plan.workspace,plan.task).find(x=>x.operation===plan.operation)!
    const outcome=atomic(this.db,()=>{
      const r=check()
      if(r.phase!=='applying')throw new HippoError('MERGE_FENCED','提交状态已变化')
      const detail=JSON.parse(String(r.detail))
      if(!approved()||Number(r.expires)<=Date.now()||!certified()||plan.changes.some(c=>revision(root,c.path)!==c.base)){
        this.mark(plan.operation,'conflict',{...detail,reason:'target changed before commit'},true);return 'conflict'
      }
      try{
        for(const c of plan.changes){
          const path=resource(root,c.path)
          if(c.text===null){if(existsSync(path))unlinkSync(path);continue}
          mkdirSync(dirname(path),{recursive:true});resource(root,c.path)
          const tmp=join(dirname(path),'.hippo-write-'+randomUUID())
          const fd=openSync(tmp,'wx')
          try{writeFileSync(fd,c.text);fsyncSync(fd)}finally{closeSync(fd)}
          renameSync(tmp,path)
        }
        if(!pins.every(p=>revision(root,p.path)===p.target))throw Error('合入后摘要不符')
        this.mark(plan.operation,'confirmed',{...detail,proof,receipt:randomUUID(),at:new Date().toISOString()},true);return 'confirmed'
      }catch(e){this.mark(plan.operation,'unknown',{...detail,error:String(e)},false);return 'unknown'}
    })
    if(outcome!=='confirmed')throw new HippoError('MERGE_'+outcome.toUpperCase(),'合入未确认，请查看原操作')
    return this.history(plan.workspace,plan.task).find(x=>x.operation===plan.operation)!
  }
  reconcile(root:string,workspace:string,operation:string) {
    return atomic(this.db,()=>{
      const row=this.row(operation)
      if(!row||row.workspace!==workspace||row.project!==projectIdentity(root).id)throw new HippoError('MERGE_OWNER','找不到该操作')
      if(row.phase==='applying'||row.phase==='unknown'){
        const detail=JSON.parse(String(row.detail)) as {pins:{path:string;target:string|null}[]}
        const matched=detail.pins.every(p=>revision(root,p.path)===p.target)
        this.mark(operation,matched?'confirmed':'unknown',{...detail,reconciled:true,matched},matched)
      }
      return this.history(workspace,String(row.task)).find(r=>r.operation===operation)
    })
  }
  close(){this.closed=true;this.connection?.close();this.connection=undefined}
}
