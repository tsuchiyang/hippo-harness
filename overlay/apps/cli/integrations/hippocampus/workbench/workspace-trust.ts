import {randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {atomic} from './coordination-db.ts'
import {HippoError} from './state.ts'

const categories=['file','artifact','shell','network','tool'] as const
const actions=['read','write','execute'] as const
const risks=['read','local-write','external'] as const
type Category=typeof categories[number]
export interface TrustUse { category:Category;action:typeof actions[number];risk:typeof risks[number];path?:string;tree?:boolean }
interface Rule extends Omit<TrustUse,'tree'> {id:string;path:string;allowed:boolean;expires:number|null;revision:number}
function relativeName(value:unknown){
  if(value==null||value==='')return ''
  if(typeof value!=='string'||value.length>1024||value.includes('\\')||/[:\p{Cc}]/u.test(value)||
    value.split('/').some(p=>!p||p==='.'||p==='..'||/[. ]$/u.test(p)))throw new HippoError('TRUST_PATH','权限范围须为工作区内的相对路径')
  return process.platform==='win32'?value.toLowerCase():value
}
/** User-owned restrictions refine existing native permissions. Revocation and expiry are durable denials. */
export class WorkspaceTrust {
  constructor(readonly db:DatabaseSync,readonly workspace:string){
    db.exec('CREATE TABLE IF NOT EXISTS trust_rules(id TEXT PRIMARY KEY, scope TEXT NOT NULL UNIQUE, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS trust_events(seq INTEGER PRIMARY KEY, rule TEXT NOT NULL, event TEXT NOT NULL, time INTEGER NOT NULL, detail TEXT NOT NULL); CREATE TABLE IF NOT EXISTS trust_checks(rule TEXT NOT NULL,outcome TEXT NOT NULL,count INTEGER NOT NULL,checked INTEGER NOT NULL,PRIMARY KEY(rule,outcome))')
  }
  private rules():Rule[]{return this.db.prepare('SELECT body FROM trust_rules ORDER BY rowid').all().map(row=>JSON.parse(String(row.body)))}
  restrictions(at=Date.now()){return this.rules().filter(r=>!r.allowed||r.expires!==null&&r.expires<=at)}
  list(){return {workspace:this.workspace,rules:this.rules(),events:this.db.prepare('SELECT * FROM trust_events ORDER BY seq DESC LIMIT 64').all(),
    checks:this.db.prepare('SELECT * FROM trust_checks ORDER BY checked DESC LIMIT 64').all()}}
  private event(id:string,event:string,detail:string){this.db.prepare('INSERT INTO trust_events(rule,event,time,detail) VALUES(?,?,?,?)').run(id,event,Date.now(),detail)}
  save(body:Record<string,unknown>){
    if(!categories.some(v=>v===body.category)||!actions.some(v=>v===body.action)||!risks.some(v=>v===body.risk)||typeof body.allowed!=='boolean')
      throw new HippoError('TRUST_RULE','请选择有效的工具、操作、风险及授权')
    const category=body.category as Category,action=body.action as Rule['action'],risk=body.risk as Rule['risk'],path=relativeName(body.path)
    const expires=body.expires==null?null:Number(body.expires)
    if(expires!==null&&(!Number.isSafeInteger(expires)||expires<=Date.now()))throw new HippoError('TRUST_EXPIRY','请选择未来的到期时间')
    if(path&&category!=='file'&&category!=='artifact')throw new HippoError('TRUST_PATH','此类别不使用本地文件路径')
    return atomic(this.db,()=>{
      const scope=JSON.stringify([category,action,risk,path])
      const row=this.db.prepare('SELECT body FROM trust_rules WHERE scope=?').get(scope)
      const previous:Rule|undefined=row?JSON.parse(String(row.body)):undefined
      if((previous?.revision??0)!==(body.revision??0))throw new HippoError('TRUST_CONFLICT','授权已更新，请重新查看')
      if(!previous&&Number(this.db.prepare('SELECT count(*) AS n FROM trust_rules').get()?.n)>=256)throw new HippoError('TRUST_LIMIT','此工作区已有 256 个策略范围')
      const rule:Rule={id:previous?.id??randomUUID(),category,action,risk,path,allowed:body.allowed as boolean,expires,revision:(previous?.revision??0)+1}
      this.db.prepare('INSERT INTO trust_rules VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET body=excluded.body').run(rule.id,scope,JSON.stringify(rule))
      this.event(rule.id,rule.allowed?'granted':'denied',scope);return rule
    })
  }
  revoke(body:Record<string,unknown>){
    const row=typeof body.id==='string'?this.db.prepare('SELECT body FROM trust_rules WHERE id=?').get(body.id):undefined
    if(!row)throw new HippoError('TRUST_MISSING','找不到此工作区授权')
    return this.save({...JSON.parse(String(row.body)),allowed:false,expires:null,revision:body.revision})
  }
  private match(rules:readonly Rule[],use:TrustUse){
    const path=relativeName(use.path)
    const matches=rules.filter(r=>{
      // An unrestricted shell may access any project path; native search may return descendants.
      if(use.category==='shell'&&r.category==='file')return true
      if(r.category!==use.category||r.action!==use.action||r.risk!==use.risk)return false
      return !r.path||r.path===path||path.startsWith(r.path+'/')||use.tree===true&&(!path||r.path.startsWith(path+'/'))
    })
    const denied=matches.find(r=>!r.allowed||r.expires!==null&&r.expires<=Date.now())
    return {allowed:!denied,rule:denied?.id??matches[0]?.id??null,reason:denied?(denied.allowed?'expired':'revoked'):matches.length?'granted':'native-policy'}
  }
  decision(use:TrustUse){return this.match(this.rules(),use)}
  /** File-read decisions from one database revision. Refresh on a write or the next grant expiry. */
  fileReadPolicy(at:number){
    const rules=this.rules().filter(r=>r.category==='file'&&r.action==='read'&&r.risk==='read')
    const expires=rules.reduce((next,r)=>r.allowed&&r.expires!==null&&r.expires>at?Math.min(next,r.expires):next,Infinity)
    return {expires,allows:(path:string)=>this.match(rules,{category:'file',action:'read',risk:'read',path}).allowed}
  }
  assert(use:TrustUse){
    const result=this.decision(use)
    if(result.rule)this.db.prepare('INSERT INTO trust_checks VALUES(?,?,1,?) ON CONFLICT(rule,outcome) DO UPDATE SET count=count+1,checked=excluded.checked')
      .run(result.rule,result.reason,Date.now())
    if(!result.allowed)throw new HippoError('TRUST_DENIED','工作区权限阻止本次访问（'+result.reason+' · '+result.rule+'）')
    return result
  }
}
