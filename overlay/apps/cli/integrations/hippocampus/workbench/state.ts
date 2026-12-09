import { existsSync, renameSync, unlinkSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { runtime, type Runtime } from './continuity.ts'
import { applyUsage, type RequestBinding } from './request-contract.ts'
import { recoverToolOperations } from './tool-contract.ts'
import { MarkdownConversations, type ChatOperation } from './markdown-handoffs.ts'
import { WorkspaceTrust } from './workspace-trust.ts'
import { stopLoop } from './execution-loop.ts'
import { enforceWorkspace, type WorkspacePolicy, type WorkspaceState } from './workspace-policy.ts'

declare const hippoIdentity: unique symbol
export type TaskId = string & {readonly [hippoIdentity]: 'task'}
export type AgentId = string & {readonly [hippoIdentity]: 'agent'}
export type TaskState = 'queued' | 'working' | 'cancelling' | 'completed' | 'failed' | 'canceled' | 'interrupted' | 'blocked'
export interface WorkerAgent {
  id: AgentId; name: string; controlPath: string; controlHash: string; project: string
  model: string; taskCount: number; enabled: boolean; offline: boolean
}
export interface Peer {
  id: AgentId; name: string; project: string; modelId: string; modelLabel: string
  access: 'read' | 'draft'; status: 'enabled' | 'paused' | 'ended'; taskId?: TaskId
  origin?:{root:string;depth:number;parent:string}
  requestId: string; preset?: string; limits?: Runtime['limits']
}
export const peerMessageKinds = ['message','request','reply','accept','decline','delegate','result','cancel','error'] as const
export interface PeerMail {
  handoff?:import('./handoff.ts').Handoff
  acks?:import('./handoff.ts').Acknowledgment[]
  id: string; key: string; type: typeof peerMessageKinds[number]; text: string
  /** The first mailbox ID of an atomic multi-material handoff. Each material keeps its own ACK. */
  batchId?: string
  sender: AgentId; recipient: AgentId; senderTask: TaskId; senderWindow: string; goal: number
  project: string; conversation: string; correlation: string; replyTo?: string
  seq: number; task: TaskId; time: string; expires: string; phase: 'queued' | 'received' | 'expired' | 'closed'
  targetWindow?: string; receivedAt?: string; targetGoal: number
  artifact?: {path:string; sha256:string; bytes:number}
}
export interface Message {
  chatOperation?: ChatOperation
  amendmentOutputs?:Record<string,string>
  attachments?: import('./composer-input.ts').ComposerAttachment[]
  objective?: import('./composer-input.ts').ComposerGoal
  attachmentText?: {name: string; text: string}[]
  sessionSeq?: number
  streamId?: string
  streaming?: boolean
  replySource?: import('./composer-replies.ts').ReplyAddress
  from: string; text: string; time: string
  requestId?: string; modelId?: string; modelLabel?: string; parentId?: TaskId | null
  reasoningEffort?: string | null
  delivery?: 'pending' | 'sent' | 'interrupted' | 'rejected'
  toolCallId?: string; output?: string; failed?: boolean
  window?: string; mailId?: string; senderId?: AgentId
}
export interface Composition {
  surface?: 'chat'; handoffKey?: string; handoffReadOnly?: true
  branch?: {source: import('./composer-replies.ts').ReplyAddress; anchor: import('./composer-replies.ts').ReplyAnchor}
  strategy?:import('./workspace-policy.ts').ProjectStrategy
  toolBinding?: 'legacy'|'h3'
  requestBinding?: RequestBinding
  windowBinding?: import('./execution-window.ts').WindowBinding
  acceptance?:import('./task-verification.ts').Acceptance
  loopLimits?:import('./execution-loop.ts').LoopLimits
  reasoningEffort?: string | null
  prompt: string
  modelId: string
  modelLabel: string
  project: string
  parentId: TaskId | null
  threadId: TaskId
  peerId?: AgentId
  native?: true
  professional?: boolean
  projectLock?: true
  permissionPreset?: string
  /** Permission default captured when this ordinary chat was submitted, before opening its session. */
  defaultPermissionPreset?: string
  team?: boolean
  plan?: boolean
  limits?: Runtime['limits']
}
export interface Task {
  maintenanceReceipts?:{id:string;message:string;time:string}[]
  id: TaskId; agentId: AgentId; title: string; requestId: string; dependsOn: TaskId[]
  state: TaskState; stage: string; createdAt: string; updatedAt: string
  runId: string | null; childId: string | null; error: string | null
  result: Record<string, unknown> | null; messages: Message[]; compose?: Composition
  revision?: number
  runtime?: Runtime
}
export interface Event { seq: number; type: string; time: string; taskId?: TaskId; detail: string }
export interface Snapshot { creations?:{id:string;task:string;kind:'peer'|'worker'|'subagent';depth:number}[]; assignments?:import('./collaboration.ts').Assignment[]; workspace?: {id:string;state:WorkspaceState}; toolRollback?:true; requestRollback?: true; windowRollback?: true; peers?: Peer[]; mail?: PeerMail[]; version: 1; seq: number; agents: WorkerAgent[]; tasks: Task[]; events: Event[]; closing: boolean; localModelOrigin?: string }
export class HippoError extends HarnessError {
  constructor(code: string, message: string, cause?: unknown) { super(message, code, cause === undefined ? undefined : { cause }) }
}
export const terminal = (state: TaskState) => ['completed', 'failed', 'canceled', 'interrupted', 'blocked'].includes(state)
export const taskId = (value: string) => value as TaskId
export const agentId = (value: string) => value as AgentId
export const composerAgentId = agentId('hippo-composer')
export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new HippoError('INVALID_REQUEST', '需要一个 JSON 对象')
  return value as Record<string, unknown>
}
/** Validate bounded message content while retaining its original whitespace for delivery and hashing. */
export function verbatimString(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new HippoError('INVALID_REQUEST', `${label}不能为空或过长`)
  return value
}
export function string(value: unknown, label: string, max = 4096): string {
  return verbatimString(value, label, max).trim()
}
export function isSnapshot(value: unknown): value is Snapshot {
  if (value === null || typeof value !== 'object') return false
  const root = object(value)
  const nullableString = (v: unknown) => v === null || typeof v === 'string'
  if (root.version !== 1 || !Number.isSafeInteger(root.seq) || !Array.isArray(root.agents) || !Array.isArray(root.tasks)) return false
  if (root.workspace !== undefined) {
    const w = object(root.workspace)
    if (typeof w.id !== 'string' || !['active','paused','archived'].includes(String(w.state))) return false
  }
  const peers = root.peers ?? []
  if (!Array.isArray(peers) || !peers.every(p => p && ['id','name','project','modelId','modelLabel','requestId'].every(k => typeof p[k] === 'string') && ['read','draft'].includes(p.access) && ['enabled','paused','ended'].includes(p.status))) return false
  if (root.mail !== undefined && (!Array.isArray(root.mail) || !root.mail.every(m => m && ['id','key','text','sender','recipient','senderTask','senderWindow','project','conversation','correlation','task','time','expires'].every(k => typeof m[k] === 'string') && peerMessageKinds.includes(m.type) && ['queued','received','expired','closed'].includes(m.phase) && Number.isSafeInteger(m.seq) && Number.isSafeInteger(m.goal) && peers.some(p=>p.id===m.sender) && peers.some(p=>p.id===m.recipient)))) return false
  return root.agents.every(item => {
    const a = object(item)
    return ['id', 'name', 'controlPath', 'controlHash', 'project', 'model'].every(k => typeof a[k] === 'string') && typeof a.enabled === 'boolean' && typeof a.offline === 'boolean' && Number.isSafeInteger(a.taskCount)
  }) && root.tasks.every(item => {
    const t = object(item)
    if (t.agentId === composerAgentId || t.compose !== undefined) {
      const c = object(t.compose)
      const validOwner = c.peerId === undefined ? t.agentId === composerAgentId : c.native === true && c.peerId === t.agentId && peers.some(p => p.id === t.agentId && p.project === c.project)
      if (!validOwner || !['prompt', 'modelId', 'modelLabel', 'project', 'threadId'].every(k => typeof c[k] === 'string') || !nullableString(c.parentId)) return false
      if (c.native !== undefined && c.native !== true) return false
      if (c.native && (!Array.isArray(t.messages) || !t.messages.every(item => {
        const m = object(item)
        return m.from !== 'user' || (['pending', 'sent', 'interrupted'].includes(String(m.delivery)) &&
          ['requestId', 'modelId', 'modelLabel'].every(key => typeof m[key] === 'string') && nullableString(m.parentId))
      }))) return false
    }
    return ['id', 'agentId', 'title', 'requestId', 'stage', 'createdAt', 'updatedAt'].every(k => typeof t[k] === 'string') && ['queued', 'working', 'cancelling', 'completed', 'failed', 'canceled', 'interrupted', 'blocked'].includes(String(t.state)) && Array.isArray(t.dependsOn) && t.dependsOn.every(v => typeof v === 'string') && Array.isArray(t.messages) && t.messages.every(m => { const message = object(m); return ['from', 'text', 'time'].every(k => typeof message[k] === 'string') }) && nullableString(t.runId) && nullableString(t.childId) && nullableString(t.error) && (t.result === null || (typeof t.result === 'object' && !Array.isArray(t.result)))
  })
}

/** SQLite commits both the current view and its event in one transaction. No automatic retry after restart. */
export class Store {
  readonly handles:CognitiveHandles
  readonly freshness:CognitiveFreshness
  readonly handoffs:MarkdownConversations
  readonly trust:WorkspaceTrust
  collaboration?:import('./collaboration.ts').Collaboration
  memory?:import('./memory-exchange.ts').MemoryExchange
  resources?:import('./resource-scheduler.ts').Resources
  desktopResources?:import('./resource-scheduler.ts').Resources
  delegations?:import('./workspace-delegations.ts').WorkspaceDelegations
  readonly interruptedAtStartup=new Set<TaskId>()
  private readonly db: DatabaseSync
  private readonly owner = randomUUID()
  get hostGeneration(){return this.owner}
  private value: Snapshot
  private readonly observers = new Set<() => void>()
  constructor(private readonly path: string, private readonly eventLimit: number, private readonly configuredBinding: import('./execution-window.ts').WindowRollout = 'legacy', private readonly configuredRequests: RequestBinding | 'rollback' = 'legacy', private readonly configuredTools:'legacy'|'h3'|'rollback'='legacy', readonly workspacePolicy?: WorkspacePolicy) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS ownership (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL, token TEXT NOT NULL);')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const previous = this.db.prepare('SELECT pid FROM ownership WHERE id=1').get()
      if (previous) {
        let alive = true
        try { process.kill(Number(previous.pid), 0) } catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error
          alive = false
        }
        if (alive) throw new HippoError('HOME_BUSY', '这个工作台数据目录已由另一个进程打开')
      }
      this.db.prepare('INSERT INTO ownership(id,pid,token) VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET pid=excluded.pid,token=excluded.token').run(process.pid, this.owner)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); this.db.close(); throw error }
    this.handoffs=new MarkdownConversations(this.db,this)
    this.freshness=new CognitiveFreshness(this.db)
    this.handles=new CognitiveHandles(this.db,(taskId,principal)=>{
      const task=this.value?.tasks.find(t=>t.id===taskId)
      return !!task&&(task.agentId===principal||!!task.runtime?.workers.some(w=>task.agentId+'/'+w.id===principal))
    })
    this.trust=new WorkspaceTrust(this.db,this.workspacePolicy?.id??'legacy')
    const row = this.db.prepare('SELECT body FROM state WHERE id=1').get()
    if (row) {
      const parsed: unknown = JSON.parse(String(row.body))
      if (!isSnapshot(parsed)) {
        throw new HippoError('STATE_FORMAT', '任务记录格式不兼容，请保留数据后检查版本')
      }
      this.value = parsed
      // The database is an owned local boundary; fail closed on an incomplete/corrupt record.
      for (const task of this.value.tasks) {
        if (typeof task.id !== 'string' || !['queued', 'working', 'cancelling', 'completed', 'failed', 'canceled', 'interrupted', 'blocked'].includes(task.state) || !Array.isArray(task.dependsOn) || !Array.isArray(task.messages)) {
          throw new HippoError('STATE_FORMAT', '任务记录损坏，已停止自动执行')
        }
      }
    } else this.value = { version: 1, seq: 0, agents: [], tasks: [], events: [], closing: false, ...(workspacePolicy ? {workspace:{id:workspacePolicy.id,state:'active'}} : {}) }
    if (this.value.workspace?.id !== workspacePolicy?.id) throw new HippoError('WORKSPACE_IDENTITY','持久化工作区与启动身份不符')
    this.value.events = this.db.prepare('SELECT body FROM events ORDER BY seq DESC LIMIT ?').all(eventLimit).reverse().map(r => JSON.parse(String(r.body)) as Event)
    this.commit('service.started', '工作台已启动；上次未完成的任务不会自动重跑', state => {
      state.closing = false
      const stopping=new Set(state.tasks.filter(t=>t.state==='cancelling').map(t=>t.id))
      for (const task of state.tasks) if (!terminal(task.state)) {
        task.state = 'interrupted'; task.stage = 'interrupted'; task.error = '上次运行中断，请检查结果后继续'; task.updatedAt = new Date().toISOString()
        this.interruptedAtStartup.add(task.id);task.revision=state.seq+1
        if (task.runtime) task.runtime.resultRevision=task.revision
      }
      for (const task of state.tasks) for (const message of task.messages) {
        if (message.delivery === 'pending') message.delivery = 'interrupted'
        if (message.streaming) message.streaming = false
      }
      for (const task of state.tasks) if (task.runtime) {
        if (task.state === 'interrupted' && task.childId) task.runtime.pendingWindow ??= '后台中断，先核对原作业和工作区'
        recoverToolOperations(task.runtime)
        for (const job of task.runtime.jobs) if (job.status === 'running') job.status = 'unknown'
        for (const op of task.runtime.operations) if (op.status === 'issued') op.status = 'unknown'
        for (const c of task.runtime.charges) if (c.state === 'reserved' && !c.attempt) c.state = 'unknown'
        task.runtime.interactions = []
        const loop=task.runtime.loop
        if (task.runtime.objective?.phase === 'active') task.runtime.objective.phase = 'paused'
        if(loop && this.interruptedAtStartup.has(task.id)){
          loop.owner=null;loop.recovery=true;loop.resumable=true
          if(!stopping.has(task.id) && (loop.state==='VERIFYING' && loop.candidate || loop.state==='CONTINUING')){
            task.state='queued';task.stage='recovering'
          }else{
            stopLoop(task,'BLOCKED','后台中断，须核对已登记的操作后恢复');loop.recovery=true
          }
        }
        for (const worker of task.runtime.workers) if (worker.status === 'working') worker.status = 'stale'
        for (const job of task.runtime.learning) if (job.status === 'running') job.status = 'queued'
      }
    })
    this.recoverRequests()
  }
  private recoverRequests() {
    for (const task of this.value.tasks) for (const charge of task.runtime?.charges??[]) {
      const a=charge.attempt
      if (!a || charge.state!=='reserved') continue
      const event=a.receipt?'settled':a.stage==='admitted'?'rejected':'unknown'
      this.change(task.id,'model.'+event,JSON.stringify({attemptId:charge.id,requestId:a.requestId,stage:event,reason:'process recovery'}),r=>{
        const i=r.charges.findIndex(c=>c.id===charge.id),c=r.charges[i]!
        if(c.attempt!.receipt)applyUsage(c)
        else if(c.attempt!.stage==='admitted')r.charges.splice(i,1)
        else {c.state='unknown';c.end=new Date().toISOString();c.attempt!.stage='unknown';c.attempt!.reason='PROCESS_INTERRUPTED'}
      })
    }
  }
  get toolBinding(){return this.value.toolRollback?'rollback':this.configuredTools}
  setToolRollback(enabled:boolean){
    this.commit('tool.rollout',enabled?'工具准入开始排空':'恢复宿主工具绑定',s=>{if(enabled)s.toolRollback=true;else delete s.toolRollback})
  }
  get requestBinding() { return this.value.requestRollback ? 'rollback' : this.configuredRequests }
  setRequestRollback(enabled:boolean) {
    if(enabled===Boolean(this.value.requestRollback))return
    this.commit('request.rollout',enabled?'新任务回到原请求绑定':'恢复宿主请求绑定',s=>{
      if(enabled)s.requestRollback=true
      else delete s.requestRollback
    })
  }
  get windowBinding() { return this.value.windowRollback ? 'rollback' : this.configuredBinding }
  setWindowRollback(enabled: boolean) {
    if (enabled === Boolean(this.value.windowRollback)) return
    this.commit('window.rollout',enabled ? '新任务使用原执行绑定，已准入任务继续结算' : '恢复宿主配置的窗口绑定',s => {
      if (enabled) s.windowRollback = true
      else delete s.windowRollback
    })
  }
  get workspaceState() {return this.value.workspace?.state}
  snapshot(): Snapshot { return structuredClone(this.value) }
  /** Read conversation landmarks from the journal owned by this workbench. */
  threadLandmarks(thread: TaskId): Event[] {
    const ids = this.value.tasks.filter(task => task.compose?.threadId === thread).map(task => task.id)
    if (!ids.length) return []
    return this.db.prepare(`SELECT body FROM events
      WHERE json_extract(body, '$.taskId') IN (SELECT value FROM json_each(?))
        AND json_extract(body, '$.type') IN ('interaction.waiting', 'task.delivery')
      ORDER BY seq`).all(JSON.stringify(ids)).map(row => JSON.parse(String(row.body)) as Event)
  }
  subscribe(listener: () => void): () => void { this.observers.add(listener); return () => { this.observers.delete(listener) } }
  task(id: TaskId): Task {
    const task = this.value.tasks.find(item => item.id === id)
    if (!task) throw new HippoError('TASK_NOT_FOUND', '找不到这个任务')
    return structuredClone(task)
  }
  request(requestId: string): Task | undefined {
    const task = this.value.tasks.find(t => t.requestId === requestId || t.messages.some(m => m.requestId === requestId))
    return task && structuredClone(task)
  }
  agent(id: AgentId): WorkerAgent {
    const agent = this.value.agents.find(item => item.id === id)
    if (!agent) throw new HippoError('AGENT_NOT_FOUND', '找不到这个代理')
    return structuredClone(agent)
  }
  creation(s:Snapshot,id:string,task:string,kind:'peer'|'worker'|'subagent',depth:number){
    const policy=this.workspacePolicy
    if(!policy)return
    const records=s.creations??=[]
    if(records.some(c=>c.id===id))return
    if(depth>(policy.maxDepth??2))throw new HippoError('DELEGATION_DEPTH','超过工作区委派深度')
    if(records.length>=(policy.maxAuto??4))throw new HippoError('CREATION_LIMIT','已达工作区自动创建额度')
    records.push({id,task,kind,depth})
  }
  eventPage(before:number){
    return this.db.prepare('SELECT body FROM events WHERE seq<? ORDER BY seq DESC LIMIT 80').all(before).map(r=>JSON.parse(String(r.body)) as Event)
  }
  commit(type: string, detail: string, update: (state: Snapshot) => void, id?: TaskId): void {
    const next = structuredClone(this.value)
    update(next)
    if (this.workspacePolicy) enforceWorkspace(this.workspacePolicy, this.value, next, type)
    const tracked=id && type.startsWith('model.') ? next.tasks.find(t=>t.id===id):undefined
    const prior=tracked?this.task(tracked.id):undefined
    if(tracked&&prior){
      this.delegations?.account(tracked,prior,type)
      try{if(this.resources&&this.workspacePolicy)this.resources.before(this.workspacePolicy,tracked,prior,type)}
      catch(error){this.delegations?.account(prior,tracked,'model.undo');throw error}
    }
    next.seq++
    if(type==='loop.decision' && id && terminal(next.tasks.find(t=>t.id===id)!.state))type='task.delivery'
    if (id) {
      const task = next.tasks.find(task => task.id === id)!
      task.revision = next.seq
      if(terminal(task.state))for(const message of task.messages)if(message.streaming)message.streaming=false
      if (task.runtime && ['task.delivery','task.stopped','task.failed','task.canceled','task.interrupted'].includes(type)) task.runtime.resultRevision = next.seq
    }
    const event: Event = { seq: next.seq, type, time: new Date().toISOString(), detail, ...(id ? { taskId: id } : {}) }
    next.events = [...next.events, event].slice(-this.eventLimit)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT INTO events(seq,body) VALUES (?,?)').run(event.seq, JSON.stringify(event))
      this.db.prepare('INSERT INTO state(id,body) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(JSON.stringify(next))
      if(next.tasks.length<this.value.tasks.length){
        const retained=new Set(next.tasks.map(t=>t.id))
        for(const row of this.value.tasks)if(!retained.has(row.id)){
          const rt=row.runtime
          const pending=rt?.operations.some(o=>o.status==='issued'||o.status==='unknown')||rt?.jobs.some(j=>j.status==='running'||j.status==='unknown')||
            rt?.toolOperations?.some(o=>['PREPARED','ADMITTED','EXECUTING','UNKNOWN'].includes(o.phase))||rt?.charges.some(c=>c.state!=='observed')
          const linked=next.tasks.some(t=>t.dependsOn.includes(row.id)||t.compose?.parentId===row.id)||
            next.mail?.some(m=>(m.task===row.id||m.senderTask===row.id)&&m.expires>event.time&&['queued','received'].includes(m.phase))
          if(pending||linked)throw new HippoError('TASK_RETAINED','仍有交接、恢复回执或其他任务引用此任务')
          this.handles.releaseTask(row.id);this.freshness.releaseTask(row.id)
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      if(tracked&&prior){this.delegations?.account(prior,tracked,'model.undo');this.resources?.after(prior,tracked)}
      throw new HippoError('STATE_WRITE_FAILED', '无法保存任务记录，操作未提交', error)
    }
    this.value = next
    if(tracked)this.resources?.after(tracked,prior)
    if(tracked&&prior)this.desktopResources?.observeModel(this.workspacePolicy?.id??'legacy',tracked,prior)
    if(id){
      const task=next.tasks.find(t=>t.id===id)
      if(task?.compose?.handoffKey)this.delegations?.handoffs.observe(task)
    }
    for (const listener of this.observers) listener()
  }
  /** Keep the last legacy-only SQLite image before adding the first peer to an existing workbench. */
  backupBeforePeers() {
    if (this.value.peers?.length || !this.value.tasks.length && !this.value.agents.length || this.path===':memory:') return
    const backup=this.path+'.before-peers'
    if (existsSync(backup)) return
    const temp=backup+'.'+randomUUID()
    try {
      this.db.prepare('VACUUM INTO ?').run(temp)
      const db=new DatabaseSync(temp)
      try {db.exec('DELETE FROM ownership'); db.exec('PRAGMA wal_checkpoint(TRUNCATE)')} finally {db.close()}
      renameSync(temp,backup)
    } finally {if(existsSync(temp))unlinkSync(temp)}
  }
  /** Registered members of this store, including retired identities. */
  peerDirectory(): Peer[] { return structuredClone(this.value.peers ?? []) }
  peer(id: AgentId): Peer {
    const peer = this.value.peers?.find(p => p.id === id)
    if (!peer) throw new HippoError('PEER_MISSING','找不到该独立 Agent')
    return structuredClone(peer)
  }
  expirePeerMail(time: string) {
    if (!this.value.mail?.some(m=>m.phase==='queued' && !m.targetWindow && m.expires<=time)) return
    this.commit('peer.expired','已结束过期的同伴投递',s=>{
      for (const m of s.mail!) if (m.phase==='queued' && !m.targetWindow && m.expires<=time) m.phase='expired'
    })
  }
  inbox(id: TaskId): PeerMail[] {
    return structuredClone(this.value.mail?.filter(m => m.task === id && m.phase === 'queued') ?? [])
  }
  addAgent(data: Omit<WorkerAgent, 'id' | 'enabled'>): WorkerAgent {
    if (this.value.agents.some(a => a.name === data.name)) throw new HippoError('AGENT_NAME_EXISTS', '代理名称已被使用')
    const agent: WorkerAgent = { ...data, id: agentId(randomUUID()), enabled: true }
    this.commit('agent.added', agent.name, state => { state.agents.push(agent) })
    return agent
  }
  submit(id: AgentId, title: string, dependencies: TaskId[], requestId: string, maxTasks: number, messages: Message[] = [], compose?: Omit<Composition, 'threadId'>, onSubmit?: (s: Snapshot, task: Task) => void): Task {
    const existing = this.request(requestId)
    if (existing) {
      if (existing.agentId !== id || existing.title !== title || JSON.stringify(existing.dependsOn) !== JSON.stringify(dependencies) || existing.compose?.prompt !== compose?.prompt || existing.compose?.modelId !== compose?.modelId || existing.compose?.parentId !== compose?.parentId || existing.compose?.project !== compose?.project) throw new HippoError('REQUEST_ID_REUSED', '同一请求编号对应了不同的任务')
      return existing
    }
    if (compose ? (compose.peerId ? compose.peerId !== id || this.peer(id).project !== compose.project : id !== composerAgentId) : !this.agent(id).enabled) throw new HippoError('AGENT_DISABLED', '这个代理不可用于此任务')
    if (this.value.closing) throw new HippoError('SERVICE_CLOSING', '工作台正在关闭')
    if (this.value.tasks.length >= maxTasks) throw new HippoError('TASK_LIMIT', '任务数量已达本工作台配置的上限')
    for (const dep of dependencies) this.task(dep)
    if (new Set(dependencies).size !== dependencies.length) throw new HippoError('DUPLICATE_DEPENDENCY', '前置任务不能重复')
    const time = new Date().toISOString()
    const task: Task = { id: taskId(randomUUID()), agentId: id, title, dependsOn: dependencies, requestId, state: 'queued', stage: 'queued', createdAt: time, updatedAt: time, runId: null, childId: null, error: null, result: null, messages: structuredClone(messages) }
    if (compose) task.compose = this.composition(task.id, compose)
    if (compose?.native) task.runtime = { ...runtime(), team: compose.team === true, plan:compose.plan === true, limits: compose.limits ?? {} }
    this.commit('task.queued', title, state => {
      if(compose?.peerId){
        const owner=state.peers!.find(p=>p.id===id)!,current=state.tasks.find(t=>t.id===owner.taskId)
        if(current && !terminal(current.state))throw new HippoError('AGENT_BUSY','此 Agent 已有正在进行的任务')
      }
      state.tasks.push(task); if (compose?.peerId) Object.assign(state.peers!.find(p=>p.id===id)!,{taskId:task.id,modelId:compose.modelId,modelLabel:compose.modelLabel}); onSubmit?.(state,task) }, task.id)
    return task
  }
  private composition(id: TaskId, compose: Omit<Composition, 'threadId'>): Composition {
    return { ...(compose.native && this.workspacePolicy?{strategy:this.workspacePolicy.strategy??'draft'}:{}),...compose, ...(compose.native ? {windowBinding: this.windowBinding === 'h1' ? 'h1' : 'legacy', ...(this.windowBinding==='h1' && this.requestBinding==='h2'?{requestBinding:'h2' as const,...(this.toolBinding==='h3'?{toolBinding:'h3' as const}:{})}:{})} : {}), threadId: compose.parentId ? this.task(compose.parentId).compose!.threadId : id }
  }

  branch(point: import('./composer-replies.ts').ReplyAddress, anchor: import('./composer-replies.ts').ReplyAnchor, requestId: string, maxTasks: number): Task {
    const existing = this.request(requestId)
    if (existing) {
      const source = existing.compose?.branch?.source
      if (source?.taskId === point.taskId && source.index === point.index) return existing
      throw new HippoError('REQUEST_ID_REUSED', '同一请求编号对应了不同的分支')
    }
    const source = this.task(point.taskId), original = source.compose
    if (!original?.native || original.peerId) throw new HippoError('BRANCH_UNAVAILABLE', '请在主对话中创建分支')
    if (this.value.closing) throw new HippoError('SERVICE_CLOSING', '工作台正在关闭')
    if (this.value.tasks.length >= maxTasks) throw new HippoError('TASK_LIMIT', '任务数量已达本工作台配置的上限')
    const messages: Message[] = []
    for (const row of this.value.tasks.filter(task => task.compose?.threadId === original.threadId)) {
      const prefix = row.id === source.id ? row.messages.slice(0, point.index + 1) : row.messages
      for (const [index, message] of prefix.entries()) {
        const {from, text, time, modelLabel, window, sessionSeq, attachments} = message
        if (from === 'assistant' && text.trim() || from === 'user' && (message.delivery === undefined || message.delivery === 'sent')) {
          messages.push(structuredClone({from, text, time,...(modelLabel===undefined?{}:{modelLabel}),...(window===undefined?{}:{window}),
            ...(sessionSeq===undefined?{}:{sessionSeq}),...(attachments===undefined?{}:{attachments}),
            ...(from === 'assistant' ? {replySource: message.replySource ?? {taskId: row.id, index}} : {delivery: 'sent' as const})}))
        }
      }
      if (row.id === source.id) break
    }
    const id = taskId(randomUUID()), time = new Date().toISOString()
    const title = '分支 · ' + Array.from(source.title).slice(0, 64).join('')
    const plan = source.runtime?.plan ?? original.plan === true
    const limits = {...(source.runtime?.limits ?? original.limits)}
    const task: Task = {id, agentId: composerAgentId, title, requestId, dependsOn: [], state: 'interrupted',
      stage: 'branch-ready', createdAt: time, updatedAt: time, childId: null, runId: null, error: null, result: null, messages,
      runtime: {...runtime(), plan, limits, delivery: 'stopped'},
      compose: this.composition(id, {prompt: original.prompt, project: original.project, modelId: original.modelId,
        modelLabel: original.modelLabel, ...(original.reasoningEffort !== undefined ? {reasoningEffort: original.reasoningEffort} : {}),
        ...(original.strategy ? {strategy: original.strategy} : {}), ...(original.professional===undefined?{}:{professional:original.professional}),
        ...(original.projectLock?{projectLock:true}:{}), native: true, parentId: null, branch: {source: point, anchor}, plan, limits})}
    this.commit('compose.branched', '已创建对话分支', state => { state.tasks.push(task) }, id)
    return this.task(id)
  }

  update(id: TaskId, patch: Partial<Pick<Task, 'state' | 'stage' | 'runId' | 'childId' | 'error' | 'result'>>, type: string, detail: string,
    onUpdate?: (task:Task,revision:number)=>void): Task {
    this.task(id)
    this.commit(type, detail, state => {
      const row=state.tasks.find(t=>t.id===id)!
      Object.assign(row,patch,{updatedAt:new Date().toISOString()})
      onUpdate?.(row,state.seq+1)
    }, id)
    return this.task(id)
  }
  message(id: TaskId, from: string, text: string, maxMessages: number): Task {
    const target = this.task(id)
    if (target.state !== 'queued') throw new HippoError('TASK_ALREADY_STARTED', '补充说明只能发送给待执行的任务；已开始的任务请先停止，再重试')
    if (target.messages.length >= maxMessages) throw new HippoError('MESSAGE_LIMIT', '任务补充说明已达上限')
    this.commit('task.message', '已记录补充说明', state => { state.tasks.find(t => t.id === id)!.messages.push({ from, text, time: new Date().toISOString() }) }, id)
    return this.task(id)
  }
  /** Admit one follow-up to the same task, including while its DSH session is busy. */
  continueProject(id: TaskId, input: Message, returnFrom?:string): Task {
    const task = this.task(id)
    if (!task.compose?.native || this.value.closing || task.state === 'cancelling') throw new HippoError('TASK_STOPPING', '请等当前任务停止后继续')
    const held=task.runtime?.takeover
    if (returnFrom ? held?.id!==returnFrom || held.phase!=='held' : held && held.phase!=='returned')
      throw new HippoError('TAKEOVER_HELD','请在人工接管卡片上交还任务')
    if (!terminal(task.state) && input.modelId !== task.compose.modelId) throw new HippoError('MODEL_BUSY', '这次执行期间请使用当前模型补充要求')
    if (!terminal(task.state) && 'reasoningEffort' in task.compose && input.reasoningEffort!==undefined && input.reasoningEffort!==task.compose.reasoningEffort) throw new HippoError('MODEL_BUSY','当前任务结束后才可更改推理等级')
    this.commit('task.input', '已收到补充要求', state => {
      const row = state.tasks.find(t => t.id === id)!
      row.runtime ??= { ...runtime(), goal: Math.max(1,row.messages.filter(m => m.from === 'user').length) }
      if (returnFrom) {
        row.runtime.takeover={...row.runtime.takeover!,id:returnFrom,phase:'returned',time:input.time,returnId:input.requestId!}
        if(row.runtime.loop)row.runtime.loop.recovery=true
        row.runtime.pendingWindow='用户已交还任务，先检查原操作与工作区现状'
      }
      row.messages.push(input)
      row.runtime.goal++
      row.runtime.delivery = 'working'
      if (row.compose!.peerId) {
        const peer=state.peers!.find(p=>p.id===row.agentId)!
        peer.modelId=input.modelId!; peer.modelLabel=input.modelLabel!
      }
      if (input.reasoningEffort!==undefined) row.compose!.reasoningEffort=input.reasoningEffort
      row.compose!.modelId = input.modelId!
      row.compose!.modelLabel = input.modelLabel!
      if (terminal(row.state)) { row.state = 'queued'; row.stage = 'queued'; row.error = null }
      row.updatedAt = input.time
    }, id)
    return this.task(id)
  }
  change(id: TaskId, type: string, detail: string, fn: (rt: Runtime, task: Task) => void) {
    this.commit(type, detail, snapshot => {
      const task = snapshot.tasks.find(t => t.id === id)!
      task.runtime ??= runtime()
      fn(task.runtime, task)
    }, id)
  }
  /** Keep the visible conversation in order with the durable workbench state. */
  recordProject(id: TaskId, message: Message) {
    this.commit(message.streaming ? 'task.stream' : 'task.' + message.from, message.streaming ? '正在回复' : message.from === 'assistant' ? '模型已回复' : 'DSH 工具记录', state => {
      const row = state.tasks.find(t => t.id === id)!
      const call = message.toolCallId && message.output !== undefined
        ? row.messages.findLast(m => m.toolCallId === message.toolCallId && m.window === message.window && m.output === undefined) : undefined
      const partial = message.streamId && row.messages.findLast(m => m.streamId === message.streamId && m.window === message.window)
      if (partial) Object.assign(partial, message, { time:partial.time })
      else if (call) Object.assign(call, { output: message.output, failed: message.failed })
      else row.messages.push(message)
      row.updatedAt = message.time
    }, id)
  }
  markInputs(id: TaskId, delivery: 'sent' | 'interrupted', requestId?: string) {
    const pending=(item:Message)=>item.delivery==='pending' && (!requestId || item.requestId===requestId)
    const task=this.value.tasks.find(t=>t.id===id)
    if(!task)throw new HippoError('TASK_NOT_FOUND','找不到这个任务')
    if(!task.messages.some(pending))return
    this.commit('task.input.' + delivery, delivery === 'sent' ? 'DSH 已接收消息' : '消息未送达', state => {
      const row = state.tasks.find(t => t.id === id)!
      for (const item of row.messages) if (pending(item)) item.delivery = delivery
      row.updatedAt = new Date().toISOString()
    }, id)
  }
  close(): void { this.db.prepare('DELETE FROM ownership WHERE token=?').run(this.owner); this.db.close() }
}
import {CognitiveFreshness} from './cognitive-freshness.ts'
import {CognitiveHandles} from './cognitive-handles.ts'
