import { experimentArm } from './collaboration-contract.ts'
import { DatabaseSync } from 'node:sqlite'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import {spawnSync} from 'node:child_process'
import { existsSync,realpathSync,statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { HippoError, isSnapshot, string } from './state.ts'
import { projectRoot, strategy, uuidPattern, type WorkspacePolicy } from './workspace-policy.ts'
import {samePath} from './composition-files.ts'

export interface Workspace extends WorkspacePolicy {
  name: string
  description: string
  collaboration: 'manual'|'autonomous'|'hybrid'
  createdAt: string
  updatedAt: string
}
function optionalLimit(v: unknown, min: number, max: number, scale = 1) {
  if (v == null) return null
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (scale === 1 && !Number.isSafeInteger(v))) throw new HippoError('WORKSPACE_POLICY', '工作区额度无效')
  return Math.floor(v * scale)
}
function automaticStrategy(project:string){
  if(!existsSync(join(project,'.git')))return 'draft'
  const git=(args:string[])=>spawnSync('git',['--no-optional-locks','-c','core.fsmonitor=false','-C',project,...args],
    {encoding:'utf8',windowsHide:true,timeout:2500,maxBuffer:65536,stdio:['ignore','pipe','pipe']})
  const revision=git(['rev-parse','--show-toplevel','--verify','HEAD'])
  const [root,sha]=revision.stdout?.trim().split(/\r?\n/u)??[]
  if(revision.status!==0||!root||!sha||!samePath(root,project)||!/^[a-f0-9]{40,64}$/u.test(sha))return 'draft'
  const status=git(['status','--porcelain','--untracked-files=normal'])
  return status.status===0&&!status.stdout.trim()?'worktree':'draft'
}
function decode(row: {id:unknown; body:unknown}): Workspace {
  const space = JSON.parse(String(row.body)) as Workspace
  const limit = (v: unknown) => v === null || typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  if (typeof row.id !== 'string' || !uuidPattern.test(row.id) || space?.id !== row.id ||
      typeof space.name !== 'string' || typeof space.description !== 'string' || typeof space.project !== 'string' || !isAbsolute(space.project) ||
      !['manual','autonomous','hybrid'].includes(space.collaboration) || !['read','project'].includes(space.permission) || !limit(space.requests) || !limit(space.nano) ||
      !Number.isSafeInteger(space.members) || space.members < 0) {
    throw new HippoError('WORKSPACE_IDENTITY','工作区目录记录不完整，已保留数据')
  }
  experimentArm(space.experimentArm)
  return space
}
export class WorkspaceCatalog {
  readonly db: DatabaseSync
  constructor(readonly home: string, private readonly secret: Buffer) {
    const legacy = join(home,'workbench.sqlite')
    if (existsSync(legacy)) {
      const original = new DatabaseSync(legacy,{readOnly:true})
      try {
        const row = original.prepare('SELECT body FROM state WHERE id=1').get()
        if (row) {
          const value: unknown = JSON.parse(String(row.body))
          if (!isSnapshot(value) || value.workspace) throw new HippoError('WORKSPACE_MIGRATION','原任务库不能确认为独立的旧版工作台')
        }
      } finally { original.close() }
    }
    this.db = new DatabaseSync(join(home,'workspaces.sqlite'))
    try {
      const version = this.db.prepare('PRAGMA user_version').get()!.user_version
      if (version !== 0 && version !== 1) throw new HippoError('WORKSPACE_SCHEMA','工作区目录版本不兼容，已保留原数据')
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
      try {
        if (version === 0) this.db.exec("CREATE TABLE spaces (id TEXT PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, intent TEXT NOT NULL, body TEXT NOT NULL); CREATE TABLE selection (key INTEGER PRIMARY KEY CHECK (key=1), id TEXT NOT NULL); INSERT INTO selection VALUES(1,'legacy'); PRAGMA user_version=1")
        this.db.prepare('SELECT request_key,intent,body FROM spaces LIMIT 1').get()
        this.list()
        this.getSelected()
        this.db.exec('COMMIT')
      } catch (e) { this.db.exec('ROLLBACK'); throw e }
    } catch (e) { this.db.close(); throw e }
  }
  list(): Workspace[] { return this.db.prepare('SELECT id,body FROM spaces ORDER BY rowid').all().map(row=>decode({id:row.id,body:row.body})) }
  get(id: unknown): Workspace {
    const row = typeof id === 'string' && uuidPattern.test(id) && this.db.prepare('SELECT id,body FROM spaces WHERE id=?').get(id)
    if (!row) throw new HippoError('WORKSPACE_MISSING','找不到这个工作区')
    return decode({id:row.id,body:row.body})
  }
  getSelected() {
    const id = this.db.prepare('SELECT id FROM selection WHERE key=1').get()?.id
    return id === 'legacy' ? id : this.get(id).id
  }
  select(id: unknown) {
    const selected = id === 'legacy' ? id : this.get(id).id
    this.db.prepare('UPDATE selection SET id=? WHERE key=1').run(selected)
    return this.prefix(selected)
  }
  prefix(id: string) {
    if (id === 'legacy') return ''
    return '/w/' + id + '.' + createHmac('sha256',this.secret).update('hippo-workspace-view/' + id).digest('hex')
  }
  resolve(path: string) {
    const m = /^\/w\/([0-9a-f-]{36})\.([0-9a-f]{64})(\/.*)$/u.exec(path)
    if (!m || !timingSafeEqual(Buffer.from(this.prefix(m[1]!)),Buffer.from('/w/' + m[1] + '.' + m[2]))) throw new HippoError('WORKSPACE_VIEW','工作区视图已失效，请重新打开')
    return {space:this.get(m[1]), path:m[3]!}
  }
  create(input: Record<string,unknown>,protect?:(root:string)=>void,managedKey?:string,ceiling?:{tokens:number;requests:number;bytes:number}): Workspace {
    const key = string(input.requestId,'创建请求',120), name = string(input.name,'工作区名称',80)
    const description = input.description == null || input.description === '' ? '' : string(input.description,'说明',500)
    const managed=managedKey && /^[0-9a-f]{64}$/u.test(managedKey) ? join(this.home,'delegation-projects',managedKey) : undefined
    const project = managed && managed===input.project && realpathSync.native(managed)===managed && statSync(managed).isDirectory()
      ? managed : projectRoot(input.project,this.home)
    const mode=input.creationMode
    if(mode!==undefined&&mode!=='auto'&&mode!=='pro')throw new HippoError('WORKSPACE_MODE','工作区创建模式无效')
    if(mode==='auto'&&Object.keys(input).some(k=>!['op','requestId','creationMode','name','project'].includes(k)))throw new HippoError('WORKSPACE_POLICY','自动创建使用现行工作区权限和预算')
    const permission = input.permission ?? 'project'
    if (permission !== 'project' && permission !== 'read') throw new HippoError('WORKSPACE_POLICY','不支持的工作区权限')
    const members = optionalLimit(input.memberLimit ?? 32,0,Number.MAX_SAFE_INTEGER)!
    const collaboration=input.collaboration??'manual'
    if(collaboration!=='manual'&&collaboration!=='autonomous'&&collaboration!=='hybrid')throw new HippoError('WORKSPACE_POLICY','无效协作模式')
    const arm=experimentArm(input.experimentArm)
    const prior = this.db.prepare('SELECT id,body,intent FROM spaces WHERE request_key=?').get(key)
    const defaultStrategy=mode==='auto'?(prior?decode({id:prior.id,body:prior.body}).strategy:automaticStrategy(project)):'draft'
    const extras={...(arm?{experimentArm:arm}:{}),strategy:strategy(input.strategy??defaultStrategy??'draft'),collaboration,maxDepth:optionalLimit(input.maxDepth??2,0,Number.MAX_SAFE_INTEGER)!,
      maxAuto:optionalLimit(input.maxAuto??4,0,Number.MAX_SAFE_INTEGER)!,tokens:optionalLimit(input.tokenLimit,0,Number.MAX_SAFE_INTEGER),
      agentTokens:optionalLimit(input.agentTokens,0,Number.MAX_SAFE_INTEGER),network:optionalLimit(input.networkLimit,0,Number.MAX_SAFE_INTEGER),bytes:optionalLimit(input.byteLimit,0,Number.MAX_SAFE_INTEGER)}
    const requests = optionalLimit(input.requestLimit,0,1000000), nano = optionalLimit(input.usdLimit,0,1000000,1e9)
    if(ceiling&&mode==='pro'&&(extras.tokens!==null&&extras.tokens>ceiling.tokens||extras.agentTokens!==null&&extras.agentTokens>ceiling.tokens||
      extras.network!==null&&extras.network>ceiling.requests||extras.bytes!==null&&extras.bytes>ceiling.bytes||
      requests!==null&&requests>ceiling.requests))
      throw new HippoError('WORKSPACE_POLICY','工作区额度超过当前全局上限')
    const oldIntent=JSON.stringify({name,description,project,permission,members,requests,nano})
    const intent=JSON.stringify([oldIntent,extras])
    if (prior) {
      if (prior.intent !== intent && !(prior.intent===oldIntent && ['experimentArm','strategy','collaboration','maxAuto','maxDepth','agentTokens','tokenLimit','networkLimit','byteLimit'].every(k=>input[k]===undefined))) throw new HippoError('REQUEST_ID_REUSED','此创建请求已登记其他参数')
      return decode({id:prior.id,body:prior.body})
    }
    const time = new Date().toISOString()
    const space: Workspace = {id:randomUUID(),name,description,project,permission,members,requests,nano,...extras,collaboration,createdAt:time,updatedAt:time}
    protect?.(project)
    this.db.prepare('INSERT INTO spaces VALUES(?,?,?,?)').run(space.id,key,intent,JSON.stringify(space))
    return space
  }
  rename(id: unknown, name: unknown) {
    const row = this.get(id)
    row.name = string(name,'工作区名称',80)
    row.updatedAt = new Date().toISOString()
    this.db.prepare('UPDATE spaces SET body=? WHERE id=?').run(JSON.stringify(row),row.id)
    return row
  }
  close() {this.db.close()}
}
