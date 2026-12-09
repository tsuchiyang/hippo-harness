import { blocked, decide, finish, fundingReasons, loopLimits, pauseBudget, startLoop, stopLoop } from './execution-loop.ts'
import {registeredWorkingContext} from './working-context.ts'
import { acceptance, deliveredReply, permissionBlock, verifyDelivery, waitingOnPermission } from './task-verification.ts'
import { writerOutstanding, writerRecovery } from './writer-recovery.ts'
import type {WriterGuard,WriterLease} from './writer-lease.ts'
import { inspectTask } from './inspect.ts'
import { productWorkOperations } from './product-work-operations.ts'
import { resolveArtifact } from './artifact-center.ts'
import type { DesktopSettings } from './desktop-settings.ts'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync, lstatSync, statSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Store, HippoError, object, string, verbatimString, taskId, agentId, composerAgentId, terminal, type TaskId, type AgentId, type Task, type Snapshot, type Message } from './state.ts'
import type { Executor, Execution } from './executor.ts'
import type { ComposerReplies } from './composer-replies.ts'
import { composerAttachments, composerGoal, type ComposerInputs } from './composer-input.ts'
import { ComposerModels, type ComposerModel } from './models.ts'
import { effectiveModelPrice, missingResponsesRates, responsesRateFields } from './model-price.ts'
import { localPorts } from './model-local.ts'
import { applyComposition } from './composition-apply.ts'
import { openScratch, scratchBytes } from './composition-scratch.ts'
import { writeNew } from './composition-files.ts'
import type { ExecutionWindows, WindowRollout } from './execution-window.ts'
import type { DesktopOptions } from './desktop-settings.ts'
import { ExperienceLibrary } from './experience.ts'
import { Operations,lookupPendingOperations } from './operations.ts'
import { ParallelAgents } from './parallel.ts'
import {handoffReviewVersion,handoffsReady,mergeHandoffReview} from './handoff.ts'
import { candidateTree, loadMerge, prepareMerge, prepareStage, privateStage } from './task-stage.ts'
import { WriteCoordinator, writeDatabase } from './write-coordinator.ts'
import { Collaboration } from './collaboration.ts'
import { WorkspaceDelegations } from './workspace-delegations.ts'
import { MemoryExchange,type Ref } from './memory-exchange.ts'
import { Resources, desktopHome } from './resource-scheduler.ts'
import { strategy } from './workspace-policy.ts'
import { executionDirectory, mergePeerWorkspace, preparePeerWorkspace } from './peer-workspace.ts'
import { ProjectRun,verifyWindowAttachments } from './project-run.ts'
import { DesktopCognition } from './cognitive-desktop.ts'
import { CognitionManager } from './cognition-manager.ts'
import { type Runtime } from './continuity.ts'
import { ChatHandoffs } from './m2a-service.ts'
import { chatOperation } from './markdown-handoffs.ts'
import type { HandoffBinding } from './handoff-intents.ts'

const exec = promisify(execFile)
export interface Config {
  home: string; python: string; runtime: string; node: string; port: number
  maxConcurrent: number; maxTasks: number; maxMessages: number; eventLimit: number
  maxOutputBytes: number; maxRequestBytes: number; maxContextBytes: number; allowModelConnections: boolean
  operationOrigin?: string; windowBytes?: number; windowBinding?: WindowRollout; requestBinding?: 'legacy'|'h2'|'rollback';toolBinding?:'legacy'|'h3'|'rollback'
  cognitiveWheel?: string
}
interface TaskServices {
  catalogModel?: ComposerModel
  writer?:WriterGuard|undefined
  chatHandoff?:(markdown:string,callId:string,signal:AbortSignal)=>Promise<string>
  store: Store
  library: ExperienceLibrary
  operations: Operations
  taskId: TaskId
  cwd: string
  home: string
  windowBytes: number
  desktop?: DesktopOptions | undefined
  peers?: ParallelAgents | undefined
}

import { unfinished, validateScopeBody, type WorkspacePolicy } from './workspace-policy.ts'
export type BindExecutionWindows = (services: TaskServices) => ExecutionWindows

interface Active { abort: AbortController; execution?: Execution; project?: ProjectRun; pause?: boolean; settled: Promise<void> }
type ModelAccess = Pick<ComposerModels, 'list'> & Partial<Pick<ComposerModels,'configureLocal'|'reasoning'>>

function composeError(detail: string): string {
  if (!/^[A-Z][A-Z\d_]+$/u.test(detail)) return detail
  const status = /^(OPENAI|LOCAL_MODEL)_HTTP_(\d{3})$/u.exec(detail)
  if (status) {
    const service = status[1] === 'OPENAI' ? 'OpenAI' : '本机模型服务'
    const reasons: Record<string, string> = {
      '401': '拒绝了登录凭据，请检查已保存的密钥',
      '403': '拒绝了此账号的访问，请检查模型权限',
      '404': '找不到所选模型，请刷新模型列表',
      '429': '暂时拒绝了请求，请检查账号额度和请求频率',
    }
    return service + (reasons[status[2]!] ?? '暂时无法完成请求') + '（' + status[2] + '）'
  }
  const messages: Record<string, string> = {
    MODEL_NOT_DISCOVERED: '找不到所选模型，请确认模型服务已启动，再刷新列表',
    MODEL_PROJECT_TOOLS_UNSUPPORTED: '所选模型无法调用项目工具，请选择支持工具的模型',
    SAVED_OPENAI_KEY_UNAVAILABLE: '无法读取已保存的 OpenAI 密钥',
    OPENAI_CONNECTION_FAILED: '无法连接 OpenAI，请检查网络或本机代理',
    MODEL_CONNECTION_FAILED: '无法连接所选模型，请检查模型服务',
    MODEL_CALL_DISCONNECTED: '模型连接在回复完成前中断',
    MODEL_REPLY_TRUNCATED: '模型回复超过本轮输出上限，可以缩小任务再发一次',
    MODEL_REPLY_EMPTY: '模型返回了空回复',
    WINDOW_HARD_LIMIT: '当前任务超过模型上下文上限，可以缩小处理范围',
    MODEL_REQUEST_LIMIT: '本轮已达到调用次数上限，可以拆小任务再试',
    TASK_DEADLINE: '模型未能在本轮时限内完成任务',
  }
  return (messages[detail] ?? '任务未能完成，详情见高级工作台') + '（' + detail + '）'
}
export class Workbench {
  readonly store: Store
  readonly handoffs:ChatHandoffs
  readonly resources:Resources
  private retryPump:ReturnType<typeof setTimeout>|undefined
  readonly writes: WriteCoordinator
  private readonly peers: ParallelAgents
  private readonly library: ExperienceLibrary
  readonly cognitionManager: CognitionManager
  private readonly operations: Operations
  private readonly active = new Map<TaskId, Active>()
  private readonly applying = new Map<string, { taskId: TaskId; done: Promise<Task> }>()
  private pumping = false
  private readonly startupWindows=new Map<TaskId,Promise<void>>()
  private closing = false
  private examples: Promise<Snapshot> | undefined
  constructor(readonly config: Config, private readonly executor: Executor, private readonly makeExamples: () => Promise<string[]>, private readonly models: ModelAccess = new ComposerModels({ python: config.python }), private readonly bindWindows?: BindExecutionWindows, private readonly desktopSettings?: DesktopSettings, readonly workspace?: WorkspacePolicy,
    private readonly permissionPresets: () => readonly string[] = () => [],
    private readonly composerInputs?: ComposerInputs, private readonly replies?: ComposerReplies,
    private readonly goalsAvailable: () => boolean = () => false,
    private readonly defaultPermission: () => string|undefined = () => undefined) {
    mkdirSync(join(config.home, 'agents'), { recursive: true })
    mkdirSync(join(config.home, 'tasks'), { recursive: true })
    this.store = new Store(join(config.home, 'workbench.sqlite'), config.eventLimit, config.windowBinding ?? 'legacy', config.requestBinding ?? 'legacy',config.toolBinding??'legacy', workspace)
    this.resources=new Resources(desktopHome(config.home,workspace?.id))
    this.store.desktopResources=this.resources
    this.store.delegations=new WorkspaceDelegations(this.resources.db,workspace?.id??'legacy',workspace)
    this.handoffs=new ChatHandoffs(this.store,composerInputs,desktopSettings,async id=>(await models.list()).models.find(m=>m.id===id)?.advertised,
      (body,signal,binding)=>this.dispatch(body,signal,binding))
    this.resources.delegations=this.store.delegations
    for(const t of this.store.snapshot().tasks){
      this.store.delegations.seed(t)
      if(t.compose?.handoffKey)this.store.delegations.handoffs.observe(t,true)
    }
    if(workspace){this.store.resources=this.resources;for(const t of this.store.snapshot().tasks)this.resources.after(t)}
    this.writes=new WriteCoordinator(writeDatabase(config.home,workspace?.id),this.store.hostGeneration)
    if(workspace)this.writes.protect(workspace.project)
    this.peers = new ParallelAgents(this.store, config.home, config.maxTasks, id => {
      this.active.get(id)?.project?.signalMail()
      this.pump()
    })
    if(workspace){
      this.store.memory=new MemoryExchange(desktopHome(config.home,workspace.id),config.python,workspace.experimentArm,config.cognitiveWheel)
      for(const p of this.store.snapshot().peers??[])this.store.memory.actor({space:workspace.id,agent:p.id})
      this.peers.reconcileMemoryHandoffs()
      this.store.collaboration=new Collaboration(this.store,this.peers)
    }
    const savedOrigin = this.store.snapshot().localModelOrigin
    if (savedOrigin !== undefined && !process.env.HIPPO_LOCAL_MODEL_ORIGIN) this.models.configureLocal?.(savedOrigin)
    const cognition = config.cognitiveWheel ? new DesktopCognition(this.store,config.home,config.python,config.cognitiveWheel,config.maxContextBytes) : undefined
    this.library = new ExperienceLibrary(this.store, config.home,config.python,cognition)
    this.cognitionManager = new CognitionManager(this.store,this.library,config)
    this.cognitionManager.bindArtifacts((ref,scope)=>resolveArtifact(config.home,this.store,this.composerInputs,ref,scope))
    this.operations = new Operations(this.store, config.operationOrigin, config.home)
    for(const t of this.store.snapshot().tasks){
      if(waitingOnPermission(t))this.refreshPermissionWait(t)
      const candidate=t.runtime?.loop?.window
      if(!t.compose?.native||!candidate||t.runtime!.windows.some(w=>w.id===candidate))continue
      const windows=this.bindWindows?.({store:this.store,library:this.library,operations:this.operations,taskId:t.id,
        cwd:executionDirectory(config.home,t),home:config.home,windowBytes:config.windowBytes??96000})
      const recovery=ProjectRun.recoverOpening(this.store,t.id,windows?.inspectSession?.bind(windows)).catch(()=>{
        this.store.change(t.id,'window.recovery-failed','候选会话的归档事务未能提交',(r,row)=>{
        if(r.loop){const why='请核对原候选会话与本地任务数据库'
          r.heldDecision={action:'hold',reason:why,reasonCode:'WINDOW_OPENING_UNKNOWN',recoveryClass:'reconcile-required',
            blockedWindowId:candidate,generation:r.loop.generation,blockedGeneration:r.loop.generation,requiredUserAction:why,reconcileRef:'session:'+candidate}
          blocked(row,'BLOCKED',why);r.loop.resumable=true}
        })
      })
      this.startupWindows.set(t.id,recovery)
      void recovery.then(()=>{this.startupWindows.delete(t.id);this.pump()},()=>{})
    }
    this.library.resume(this.desktopSettings?.read().options.learning!==false)
    if(this.store.snapshot().tasks.some(t=>t.stage==='recovering'))queueMicrotask(()=>this.pump())
  }
  idle(){return !this.active.size&&!this.applying.size&&!this.store.snapshot().tasks.some(t=>['working','queued','cancelling'].includes(t.state)||
    t.runtime?.jobs.some(j=>j.status==='running')||t.runtime?.toolOperations?.some(o=>o.phase==='EXECUTING')||t.runtime?.operations.some(o=>o.status==='issued'))}
  snapshot() { this.store.expirePeerMail(new Date().toISOString()); return { ...this.store.snapshot(), modelConnections: this.config.allowModelConnections } }
  async addAgent(name: string, controlPath: string, offline = false) {
    if (!isAbsolute(controlPath) || lstatSync(controlPath).size > 100000) throw new HippoError('CONTROL_PATH', '请选择绝对路径下的任务方案 JSON 文件（小于 100 KB）')
    const raw = readFileSync(controlPath)
    const { stdout } = await exec(this.config.python, ['-I', '-B', join(import.meta.dirname, 'runtime_worker.py'), '--inspect', controlPath], { windowsHide: true, timeout: 30000, maxBuffer: 200000 })
    const metadata = object(JSON.parse(stdout.trim()))
    if (this.workspace && (this.workspace.permission === 'read' || realpathSync.native(string(metadata.project,'项目')) !== this.workspace.project)) throw new HippoError('WORKSPACE_PROJECT','该登记方案不属于此工作区')
    if (!readFileSync(controlPath).equals(raw)) throw new HippoError('CONTROL_CHANGED', '读取期间任务方案发生变化，请重新添加')
    const saved = join(this.config.home, 'agents', `${randomUUID()}.json`)
    writeFileSync(saved, raw, { flag: 'wx' })
    return this.store.addAgent({ name, controlPath: saved, controlHash: createHash('sha256').update(raw).digest('hex'), project: string(metadata.project, '项目'), model: string(metadata.model, '模型'), taskCount: Number(metadata.taskCount), offline })
  }
  removeAgent(id: AgentId) {
    this.store.agent(id)
    if (this.store.snapshot().tasks.some(t => t.agentId === id && !terminal(t.state))) throw new HippoError('AGENT_BUSY', '这个代理还有未完成的任务')
    this.store.commit('agent.disabled', '代理已停用，历史任务仍保留', state => { state.agents.find(a => a.id === id)!.enabled = false })
    return this.snapshot()
  }
  submit(id: AgentId, title: string, deps: TaskId[], requestId: string, messages: Message[] = []): Task {
    const agent = this.store.agent(id)
    if (this.workspace && !agent.offline && (this.workspace.requests !== null || this.workspace.nano !== null)) throw new HippoError('WORKSPACE_UNMETERED','登记方案没有逐请求的工作区计量边界')
    if (!agent.offline && !this.config.allowModelConnections) throw new HippoError('MODEL_CONNECTION_DISABLED', '当前仅启用离线验收。连接自己的模型时，请用 --allow-model-connections 启动')
    const task = this.store.submit(id, title, deps, requestId, this.config.maxTasks, messages)
    this.pump()
    return task
  }
  private async checkEffort(modelId:string,value:unknown) {
    if (value===null) return null
    if (typeof value!=='string' || !(await this.models.reasoning?.(modelId))?.includes(value))
      throw new HippoError('INVALID_REQUEST','所选模型不支持这个推理等级，请重新选择')
    return value
  }

  private permissionPreset(value: unknown) {
    const preset = string(value, '权限模式', 80)
    if (!this.permissionPresets().includes(preset)) throw new HippoError('PERMISSION_MODE', '这个权限模式当前不可用')
    return preset
  }
  private async compose(body: Record<string, unknown>,binding?:HandoffBinding,returnFrom?:string): Promise<Task> {
    const attachments = composerAttachments(body.attachments)
    const objective = composerGoal(body.objective)
    if (objective && !this.goalsAvailable()) throw new HippoError('GOAL_UNAVAILABLE', '当前 DSH 预设未提供持续目标')
    const prompt = binding?verbatimString(body.prompt,'交接内容',12000):string(body.prompt, '任务内容', 12000)
    const modelId = string(body.modelId, '模型', 300)
    const requestId = string(body.requestId, '请求编号', 120)
    const parentId = body.parentId == null ? null : taskId(string(body.parentId, '上一轮任务'))
    const parent = parentId === null ? undefined : this.store.task(parentId)
    if(body.surface!==undefined&&!['chat','agent'].includes(String(body.surface)))throw new HippoError('CHAT_MODE','请选择讨论或执行')
    if(parent&&body.surface!==undefined&&(body.surface==='chat')!==(parent.compose?.surface==='chat'))throw new HippoError('CHAT_MODE','请在原模式继续，或新建另一种会话')
    const chat=parent?parent.compose?.surface==='chat':body.surface==='chat'
    const operation=chatOperation(body.chatOperation)
    if(operation&&!chat||chat&&(body.team||body.plan||objective||body.acceptance||body.peerId||body.loopLimits))
      throw new HippoError('CHAT_MODE','讨论中的执行操作请通过 Markdown 交接给 Agent')
    if(/^m2a-(?:run|amend)-/u.test(requestId)&&!binding)throw new HippoError('HANDOFF_SCOPE','执行请求只能由已授权的文档交接创建')
    const spec=acceptance(body.acceptance), limitsForLoop=body.loopLimits===undefined?undefined:loopLimits(body.loopLimits)
    const ownerId=body.peerId ? agentId(string(body.peerId,'Agent ID')) : parent?.compose?.peerId
    const peer=ownerId ? this.store.peer(ownerId) : undefined
    if(parent && peer && peer.taskId!==parent.id)throw new Error('此 Agent 已切换到其他任务，旧工作区不能续行')
    if (parent && parent.compose?.peerId!==ownerId) throw new Error('此对话属于另一位 Agent')
    if (parent && (!parent.compose || (!parent.compose.native && parent.state !== 'completed'))) throw new HippoError('PARENT_UNAVAILABLE', '这条历史任务无法继续，请新建对话')
    let project = body.project == null || body.project === '' ? parent?.compose?.project ?? peer?.project ?? '' : string(body.project, '项目文件夹')
    if (project) {
      if (!isAbsolute(project)) throw new HippoError('PROJECT_PATH', '请选择项目文件夹的完整路径')
      try {
        project = realpathSync.native(project)
        if (!statSync(project).isDirectory()) throw new Error()
      } catch { throw new HippoError('PROJECT_PATH', '找不到这个项目文件夹，请重新选择') }
    }
    if (parent?.compose && parent.compose.project !== project) throw new HippoError('PROJECT_MISMATCH', '更换项目文件夹后，请新建任务')
    if (peer && peer.project!==project) throw new Error('项目与 Agent 的登记目录不一致')
    if(parent && (spec || limitsForLoop))throw Error('进行中的任务不能替换既定验收条件或限额')
    if(parent && !attachments.length && !objective && prompt.trim()==='确认验收' && (parent.runtime?.loop?.state==='WAITING_APPROVAL' || parent.result?.userReview===requestId)){
      const l=parent.runtime!.loop!
      return this.reviewDelivery(parent.id,parent.agentId,l.generation,l.window,l.contract.goal,requestId)
    }
    const selected=project&&(this.workspace||this.writes.protected(project)) ? strategy(body.strategy??parent?.compose?.strategy??this.workspace?.strategy??'draft') : undefined
    if(parent && body.strategy!==undefined && parent.compose?.strategy!==selected)throw new HippoError('WORKSPACE_STRATEGY','正在执行的任务已固定项目策略')
    const requestedPreset = body.permissionPreset === undefined ? undefined : this.permissionPreset(body.permissionPreset)
    if (requestedPreset && (parent || ownerId || selected || this.workspace)) {
      throw new HippoError('PERMISSION_TARGET', '权限模式由当前任务所属的工作区或 Agent 决定')
    }
    const previousRequest = () => {
      const existing = this.store.request(requestId)
      if (!existing) return
      const input = existing.messages.find(m => m.requestId === requestId)
      const c = existing.compose
      if((c?.surface==='chat')!==chat||input?.chatOperation!==operation||binding&&c?.handoffKey!==binding.key)throw new HippoError('REQUEST_ID_REUSED','该请求已固定讨论或执行方式')
      if (parentId === null && requestedPreset !== c?.permissionPreset) throw new HippoError('REQUEST_ID_REUSED', '该请求已固定权限模式')
      if(parentId===null && (JSON.stringify(spec)!==JSON.stringify(c?.acceptance) || JSON.stringify(limitsForLoop)!==JSON.stringify(c?.loopLimits)))throw Error('同一请求编号对应不同的执行条件')
      if (JSON.stringify(attachments) !== JSON.stringify(input?.attachments ?? []) || JSON.stringify(objective) !== JSON.stringify(input?.objective)) {
        throw new HippoError('REQUEST_ID_REUSED', '同一请求编号对应了不同的附件或目标')
      }
      if ('reasoningEffort' in body && body.reasoningEffort!==(input?.reasoningEffort ?? null)) throw new HippoError('REQUEST_ID_REUSED','同一请求编号对应了不同的推理等级')
      if(c?.strategy && selected!==c.strategy)throw new HippoError('REQUEST_ID_REUSED','该请求已固定项目策略')
      if (c?.native && parentId === null && ((c.team === true) !== (body.team === true) ||
          (c.limits?.requests ?? null) !== (body.requestLimit!=null ? Math.min(Number(body.requestLimit),peer?.limits?.requests??Infinity) : peer?.limits?.requests??null) || (c.limits?.usd ?? null) !== (body.usdLimit!=null?Math.min(Number(body.usdLimit),peer?.limits?.usd??Infinity):peer?.limits?.usd??null))) {
        throw new HippoError('REQUEST_ID_REUSED','同一请求编号对应了不同的协作或预算设置')
      }
      if (!c || c.peerId!==ownerId || c.project !== project || (input ? input.text !== prompt || input.modelId !== modelId || input.parentId !== parentId
        : c.prompt !== prompt || c.modelId !== modelId || c.parentId !== parentId)) throw new HippoError('REQUEST_ID_REUSED', '同一请求编号对应了不同的消息')
      return existing
    }
    // Normalize folder references before comparing messages that have already been accepted.
    for (const item of attachments) {
      if (item.kind === 'folder') {
        try { item.path = realpathSync.native(item.path) }
        catch { /* The previous receipt can still be located after a directory is removed. */ }
      }
    }
    const existing = previousRequest()
    if (existing) return existing
    if(!binding && !returnFrom && !attachments.length && !objective && !operation && prompt.trim()==='结束本轮' &&
      parent?.compose?.native && !chat && parent.runtime?.loop?.denied){
      if(parent.state==='completed'||parent.state==='canceled')return parent
      if(!waitingOnPermission(parent))throw new HippoError('TASK_NOT_SETTLED','请先处理仍在等待的决定或核对未结的操作回执。')
      return this.endPermissionWait(parent,{from:'reviewer',text:prompt,requestId,modelId,parentId:parent.id,
        reasoningEffort:typeof body.reasoningEffort==='string'?body.reasoningEffort:null,time:new Date().toISOString()})
    }
    let attachmentText: Message['attachmentText']
    if (attachments.length) {
      if (!this.composerInputs) throw new HippoError('ATTACHMENT_INVALID', '当前工作区不能接收附件')
      const checkAccess=()=>{for(const item of attachments)if(item.kind!=='folder')this.store.trust.assert({category:'artifact',action:'read',risk:'read',path:item.name})}
      checkAccess()
      attachmentText = await this.composerInputs.check(attachments, project)
      checkAccess()
      if(binding)attachmentText=attachmentText.filter(part=>part.name!==attachments[0]?.name)
    }
    if (this.closing) throw new HippoError('SERVICE_CLOSING', '工作台正在关闭')
    const continuing = parent?.compose?.native ? parent : undefined
    const sameActiveModel = continuing?.compose?.modelId === modelId
    const metered = continuing ? continuing.compose?.requestBinding === 'h2'
      : this.store.windowBinding === 'h1' && this.store.requestBinding === 'h2'
    const requiresSetup = metered && modelId.startsWith('gpt-')
    const hasImage=attachments.some(item=>item.kind==='image')
    const catalogModel = !sameActiveModel || requiresSetup || hasImage
      ? (await this.models.list()).models.find(item => item.id === modelId) : undefined
    const model = sameActiveModel
      ? { available: true, label: continuing.compose!.modelLabel, reason: undefined }
      : catalogModel
    if (!model?.available) throw new HippoError('MODEL_UNAVAILABLE', model?.reason ?? '所选模型当前不可用，请刷新模型列表')
    if(hasImage&&catalogModel?.capabilities?.images===false)throw new HippoError('ATTACHMENT_MODEL','所选模型无法接收图片，可以移除图片后继续文字对话')
    const sameModel=parent?.compose?.modelId===modelId
    const defaultEffort=this.desktopSettings?.read().options.reasoningEfforts?.[modelId] ?? null
    const priorEffort=sameModel && parent.compose?.reasoningEffort!==undefined ? parent.compose.reasoningEffort : defaultEffort
    const reasoningEffort='reasoningEffort' in body ? body.reasoningEffort : priorEffort
    if (parent && !terminal(parent.state) && reasoningEffort!==priorEffort) throw new HippoError('MODEL_BUSY','当前任务结束后才可更改推理等级')
    const savedEffort=sameModel ? parent?.compose?.reasoningEffort : undefined
    const chosen=savedEffort!==undefined && reasoningEffort===savedEffort
      ? savedEffort : await this.checkEffort(modelId,reasoningEffort)
    const concurrent = previousRequest()
    if (concurrent) return concurrent
    if(binding&&this.store.delegations!.handoffs.cancelled(binding.key))throw new HippoError('HANDOFF_CANCELLED','交接已撤回')
    if (peer) {
      const latest=this.store.peer(peer.id)
      if (latest.taskId && this.applying.get(this.projectKey(this.store.task(latest.taskId)))?.taskId===latest.taskId) throw new Error('此 Agent 正在合入草稿，请稍后发送')
      if (latest.status!=='enabled') throw new Error('请先恢复此 Agent')
      if (parent && latest.taskId!==parent.id) throw new Error('此对话已归档，请回到 Agent 的当前任务')
      if (!parent && latest.taskId && (!terminal(this.store.task(latest.taskId).state) || this.store.inbox(latest.taskId).length)) throw new Error('请先完成当前任务并处理待收消息')
    }
    const limits: Runtime['limits'] = {...peer?.limits}
    if (!continuing && body.requestLimit != null) {
      if (!Number.isSafeInteger(body.requestLimit) || Number(body.requestLimit) < 0) throw new HippoError('INVALID_REQUEST','共享请求上限需为非负整数')
      limits.requests = Math.min(Number(body.requestLimit),peer?.limits?.requests??Infinity)
    }
    if (!continuing && body.usdLimit != null) {
      if (typeof body.usdLimit !== 'number' || !Number.isFinite(body.usdLimit) || body.usdLimit < 0) throw new HippoError('INVALID_REQUEST','美元上限无效')
      limits.usd = Math.min(body.usdLimit,peer?.limits?.usd??Infinity)
    }
    const desktop=this.desktopSettings?.read().options
    if (requiresSetup&&!chat&&!binding) {
      const taskUsd = continuing ? continuing.runtime?.limits.usd ?? continuing.compose?.limits?.usd : limits.usd
      const defaultUsd=desktop?.usd
      if ((taskUsd??defaultUsd)!=null || this.workspace?.nano!=null) {
        const price=this.store.delegations!.effectivePrice(requestId,effectiveModelPrice(catalogModel?.advertised,desktop?.prices?.[modelId]))
        const missing=missingResponsesRates(price)
        if(missing.length)throw new HippoError('MODEL_SETUP_REQUIRED','已设美元限额，需要计价依据 '+missing.join('、'))
      }
    }
    const input: Message = { from: 'user', text: prompt, time: new Date().toISOString(), requestId, modelId, modelLabel: model.label, parentId, reasoningEffort:chosen, delivery: 'pending',
      ...(operation?{chatOperation:operation}:{}),...(binding?.retainedOutputs?{amendmentOutputs:binding.retainedOutputs}:{}),
      ...(attachments.length ? {attachments} : {}), ...(attachmentText?.length ? {attachmentText} : {}), ...(objective ? {objective} : {}) }
    if (continuing) {
      const task = this.store.continueProject(continuing.id, input,returnFrom)
      if (this.desktopSettings?.read().options.learning!==false) this.library.correct(task,prompt,task.id+'/message:'+(task.messages.length-1))
      this.active.get(task.id)?.project?.deliver(input)
      this.pump()
      return this.store.task(task.id)
    }
    const title = Array.from(prompt.split(/\r?\n/u, 1)[0]!).slice(0, 72).join('')
    const defaultPermissionPreset = !requestedPreset && !selected && !ownerId && !this.workspace ? binding?.authority.permissionPreset??this.defaultPermission() : undefined
    const create = () => this.store.submit(ownerId ?? composerAgentId, title, [], requestId, this.config.maxTasks, [input], { ...(selected?{strategy:selected}:{}),...(ownerId ? {peerId:ownerId} : {}), ...(requestedPreset ? {permissionPreset:requestedPreset} : {}), prompt, modelId, modelLabel: model.label, project, parentId, reasoningEffort:chosen, native: true, team: body.team === true, plan:body.plan === true, limits,
      ...(chat?{surface:'chat' as const}:{}),...(binding?{handoffKey:binding.key,...(binding.authority.readOnly||this.workspace?.permission==='read'?{handoffReadOnly:true as const}:{})}:{}),
      ...(defaultPermissionPreset ? {defaultPermissionPreset} : {}),
      professional:desktop?.professional===true,...(desktop?.projectLock?{projectLock:true}:{}),
      ...(spec?{acceptance:spec}:{}),...(limitsForLoop?{loopLimits:limitsForLoop}:{}) })
    const task=binding?this.store.delegations!.handoffs.admitDelivery(binding.key,create):create()
    this.pump()
    return task
  }
  /** Recheck an old, idle approval screen from its saved answer and receipts, without scheduling work. */
  private refreshPermissionWait(task:Task) {
    const loop=task.runtime!.loop!,candidate=loop.candidate!
    if(!task.runtime!.windows.some(w=>w.id===loop.window && w.generation===loop.generation))return
    const reason=permissionBlock(task)
    if(reason){
      if(task.error==='原有权限不允许本次操作')this.store.change(task.id,'loop.permission-status','已更新权限事项的处理说明',(_,row)=>{
        row.error=reason
        for(const c of row.runtime!.loop!.verification!.conditions)if(c.key==='permission')c.reason=reason
      })
      return
    }
    if(deliveredReply(task,candidate.answer)<0)return
    const cwd=executionDirectory(this.config.home,task)
    const checked=verifyDelivery(task,cwd,this.config.home,candidate.answer,candidate.command)
    if(checked.conditions.some(c=>c.status!=='PASS' && c.key!=='user'))return
    this.store.change(task.id,'loop.decision','已按原回执复核先前送达的回复',(_,row)=>decide(row,cwd,checked))
  }
  private endPermissionWait(task:Task,input?:Message) {
    this.store.delegations?.stopChildren(task.id)
    this.store.change(task.id,'task.canceled','用户结束了权限受限的这一轮',(rt,row)=>{
      if(input)row.messages.push(input)
      stopLoop(row,'CANCELLED','用户结束本轮，已保留回复和操作回执')
      delete rt.loop!.resumable
      rt.delivery='stopped';row.state='canceled';row.stage='canceled';row.error=null;row.updatedAt=input?.time??new Date().toISOString()
    })
    return this.store.task(task.id)
  }
  private reviewDelivery(id:TaskId,owner:unknown,generation:unknown,window:unknown,goal:unknown,requestId:string){
    const t=this.store.task(id),l=t.runtime?.loop
    if(!l || owner!==t.agentId || l.agentId!==owner || l.generation!==generation || l.window!==window || l.contract.goal!==goal || t.runtime!.goal!==goal)
      throw Error('验收请求不属于当前 Agent、目标或窗口代际')
    if(t.result?.userReview===requestId)return t
    if(this.store.request(requestId))throw new Error('此请求编号已用于其他输入')
    if(t.state!=='blocked' || l.state!=='WAITING_APPROVAL' || !l.candidate || l.owner || t.compose?.peerId && this.store.peer(t.agentId).taskId!==id)throw Error('当前任务没有等待人工验收的交付')
    const cwd=executionDirectory(this.config.home,t),answer=l.candidate.answer
    const v=verifyDelivery(t,cwd,this.config.home,answer,l.candidate.command)
    if(!v.conditions.some(c=>c.key==='user') || v.conditions.some(c=>c.key!=='user'&&c.status!=='PASS'))throw Error('尚有需要机器核验的条件，不能人工代为通过')
    this.store.change(id,'task.delivery','用户已确认开放式交付',(rt,row)=>{
      const ref='message:'+row.messages.length
      row.messages.push({from:'reviewer',text:'用户确认验收',requestId,time:new Date().toISOString()})
      v.conditions=v.conditions.map(c=>c.key==='user'?{...c,status:'PASS',refs:[ref],reason:'用户已确认本次交付'}:c)
      rt.loop!.verification={...v,status:'PASS',refs:[...v.refs,ref]}
      finish(row,cwd,answer);row.result!.userReview=requestId
    })
    const reviewed=this.store.task(id), learning=this.desktopSettings?.read().options.learning!==false
    if(learning)this.library.enqueue(reviewed,'用户确认验收')
    this.library.saveCognitiveProgress(reviewed,cwd,learning)
    return this.store.task(id)
  }
  private async handControl(body:Record<string,unknown>) {
    const id=taskId(string(body.taskId,'任务')), requestId=string(body.requestId,'请求编号',120)
    const task=this.store.task(id), held=task.runtime?.takeover, c=task.compose
    if(!c?.native || c.surface==='chat')throw new HippoError('TAKEOVER_TASK','请选择一个执行任务')
    if(body.op==='task.handback'){
      const token=string(body.takeoverId,'接管编号',120)
      if(held?.id===token && held.phase==='returned' && held.returnId===requestId)return task
      if(held?.id!==token||held.phase!=='held')throw new HippoError('TAKEOVER_STALE','当前接管状态已改变，请刷新任务')
      const model=body.modelId===undefined?c.modelId:string(body.modelId,'模型',300)
      if(c.handoffKey && model!==c.modelId)throw new HippoError('HANDOFF_POLICY','此交接的模型由来源授权固定')
      if(this.store.request(requestId))throw new HippoError('REQUEST_ID_REUSED','该请求编号已使用')
      const prompt=typeof body.text==='string'&&body.text.trim()?body.text:'继续原任务。先核对已有成果、人工变更和未决操作，只完成剩余部分。'
      return this.compose({parentId:id,requestId,modelId:model,prompt,project:c.project,...(c.peerId?{peerId:c.peerId}:{})},undefined,token)
    }
    if(held?.id===requestId && held.phase!=='stopping')return task
    if(held && held.phase!=='returned' && held.id!==requestId)throw new HippoError('TAKEOVER_HELD','此任务已在接管中')
    if(!held||held.id!==requestId){
      const note=body.text==null?'':string(body.text,'接管说明',2000)
      this.store.change(id,'task.takeover.requested',note||'正在回收原执行权',r=>{
        r.takeover={id:requestId,phase:'stopping',time:new Date().toISOString(),operator:'desktop-user',checkpoint:id+'@'+(task.revision??0),
          ...(r.loop?.window?{previousWindow:r.loop.window}:{}),...(note?{note}:{})}
      })
    }
    const active=this.active.get(id)
    await this.cancel(id,true)
    await active?.settled
    const stopped=this.store.task(id)
    if(this.active.has(id)||stopped.runtime?.loop?.owner||stopped.runtime?.jobs.some(job=>job.status==='running'))
      throw new HippoError('TAKEOVER_DRAINING','原执行仍在收尾，请核对任务状态')
    this.store.change(id,'task.takeover.held','原执行已停止，用户接管',r=>{
      if(r.takeover?.id!==requestId)throw new HippoError('TAKEOVER_STALE','接管状态已改变')
      r.takeover.phase='held'
    })
    return this.store.task(id)
  }
  async cancel(id: TaskId, pause = false): Promise<Task> {
    const task = this.store.task(id)
    if(!pause&&waitingOnPermission(task))return this.endPermissionWait(task)
    this.store.delegations?.stopChildren(id)
    if (terminal(task.state)){
      if(!pause&&task.runtime?.loop?.resumable&&['blocked','interrupted'].includes(task.state)){
        return this.store.update(id,{state:'canceled',stage:'canceled',error:'用户取消了剩余工作'},'task.canceled','已取消后续执行，保留既有结果和费用',row=>{
          stopLoop(row,'CANCELLED','用户取消了剩余工作');delete row.runtime!.loop!.resumable
        })
      }
      return this.store.task(id)
    }
    const active = this.active.get(id)
    if (!active) {
      this.resources.release('task/'+id)
      if (task.compose?.native) this.store.markInputs(id, 'interrupted')
      const state = pause ? 'interrupted' : 'canceled'
      const result = this.store.update(id, { state, stage: state }, 'task.' + state, pause ? '任务已暂停' : '任务在开始前取消',(row,revision)=>{
        if(row.compose?.native && row.runtime && !row.runtime.loop)startLoop(row,executionDirectory(this.config.home,row),randomUUID(),false)
        if(row.runtime?.loop){stopLoop(row,pause?'BLOCKED':'CANCELLED',pause?'用户暂停':'用户取消');if(pause)row.runtime.loop.resumable=true}
        this.recordRegistered(row,revision)
      })
      if (task.compose?.native && this.desktopSettings?.read().options.learning!==false) this.library.enqueue(result,pause?'暂停':'用户停止')
      this.pump()
      return result
    }
    this.store.update(id, { state: 'cancelling', stage: 'cancelling' }, 'task.cancelling', '正在停止代理，等待进程和验收结束')
    active.pause = pause
    active.abort.abort()
    if (active.execution) await active.execution.dispose()
    await active.settled
    return this.store.task(id)
  }
  retry(id: TaskId, requestId: string): Task | Promise<Task> {
    const previous = this.store.task(id)
    if(previous.runtime?.takeover && previous.runtime.takeover.phase!=='returned')throw new HippoError('TAKEOVER_HELD','请先交还任务')
    if (!terminal(previous.state) || previous.state === 'completed') throw new HippoError('RETRY_NOT_ALLOWED', '只可明确重试未成功且已停止的任务')
    if (previous.compose?.native) {
      if(previous.runtime?.loop?.resumable){
        if(previous.compose.peerId && this.store.peer(previous.agentId).taskId!==id)throw Error('任务已失去当前 Agent 执行权')
        this.store.change(id,'loop.resume','用户要求先核对原操作再恢复',(r,t)=>{r.loop!.recovery=true;delete r.loop!.resumable;t.state='queued';t.stage='recovering';t.error=null})
        this.pump();return this.store.task(id)
      }
      if(previous.runtime?.loop)throw new HippoError('RETRY_NOT_ALLOWED','当前验收决定已保存。请先解决所列条件，或在原任务中提出新的要求')
      const last = previous.messages.findLast(m => m.from === 'user')
      if (!last && previous.compose.peerId) {
        const peer=this.store.peer(previous.agentId)
        if (peer.status!=='enabled' || peer.taskId!==id) throw new Error('请在当前 Agent 工作区恢复任务')
        this.peers.resume(peer);return this.store.task(id)
      }
      if (!last) throw new Error('找不到上一条任务输入')
      return this.compose({ ...previous.compose, prompt: last.text, parentId: previous.id, requestId })
    }
    if (previous.compose) return this.compose({ ...previous.compose, requestId })
    return this.submit(previous.agentId, previous.title, previous.dependsOn, requestId, previous.messages)
  }
  message(id: TaskId, text: string, from = 'user') {
    if (this.store.task(id).compose) throw new HippoError('COMPOSE_FOLLOW_UP', '请在任务对话中发送后续要求')
    return this.store.message(id, from, text, this.config.maxMessages)
  }
  wait(id: TaskId, timeoutMs: number, signal?: AbortSignal, afterRevision?:number): Promise<{ task: Task; timedOut: boolean }> {
    this.store.task(id)
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new HippoError('WAIT_TIMEOUT', '等待时间须为 1 到 30000 毫秒')
    if (signal?.aborted) return Promise.reject(signal.reason)
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); unsubscribe(); signal?.removeEventListener('abort', abort) }
      const abort = () => { cleanup(); reject(signal?.reason) }
      const observe = () => {
        const task = this.store.task(id)
        if (terminal(task.state) || afterRevision!==undefined && (task.revision??0)>afterRevision) { cleanup(); resolve({ task, timedOut: false }) }
      }
      const timer = setTimeout(() => { cleanup(); resolve({ task: this.store.task(id), timedOut: true }) }, timeoutMs)
      const unsubscribe = this.store.subscribe(observe)
      signal?.addEventListener('abort', abort, { once: true })
      observe()
    })
  }
  private projectKey(task: Task): string {
    const project = task.compose ? task.compose.project || task.compose.threadId : this.store.agent(task.agentId).project
    return process.platform === 'win32' ? project.toLowerCase() : project
  }
  private defersProjectWriter(task:Task):boolean {
    const c=task.compose
    return c?.toolBinding==='h3' && c.professional!==undefined && !c.projectLock && Boolean(c.project) && !c.strategy && !c.peerId
  }
  private apply(id: TaskId): Promise<Task> {
    const task = this.store.task(id)
    if (task.compose?.native) throw new HippoError('DIRECT_PROJECT', '工具已直接操作项目文件')
    if (!task.compose?.project || task.state !== 'completed') throw new HippoError('APPLY_UNAVAILABLE', '请先完成一个项目文件任务')
    if(this.writes.protected(task.compose.project))throw new HippoError('MERGE_REVIEW','此项目已纳入协调，请在工作区中审阅草稿')
    if (task.result?.applied === true) return Promise.resolve(task)
    if (this.closing) throw new HippoError('SERVICE_CLOSING', '工作台正在关闭')
    const project = this.projectKey(task)
    const pending = this.applying.get(project)
    if (pending?.taskId === id) return pending.done
    if (pending || [...this.active.keys()].some(key => this.projectKey(this.store.task(key)) === project)) throw new HippoError('PROJECT_BUSY', '项目有任务正在运行，请等任务完成后应用')
    const unlock=this.writes.legacy(task.compose.project,'apply/'+id)
    const done = applyComposition(task, this.config.home).then(() =>
      this.store.update(id, { result: { ...task.result, applied: true } }, 'task.applied', '文件已应用到所选项目')
    ).finally(() => { unlock();this.applying.delete(project); this.pump() })
    this.applying.set(project, { taskId: id, done })
    return done
  }
  /** Dependencies are immutable earlier IDs, so adding a task cannot introduce a cycle. */
  private pump(): void {
    if (this.pumping || this.closing || this.store.workspaceState && this.store.workspaceState !== 'active') return
    this.pumping = true
    try {
      for (const task of this.store.snapshot().tasks) {
        if (task.state !== 'queued' || this.startupWindows.has(task.id) || task.runtime?.takeover && task.runtime.takeover.phase!=='returned') continue
        const deps = task.dependsOn.map(id => this.store.task(id))
        if (deps.some(dep => terminal(dep.state) && dep.state !== 'completed')) {
          this.store.update(task.id, { state: 'blocked', stage: 'blocked', error: '前置任务未通过验收，后续任务已停止' }, 'task.blocked', '前置任务未通过验收',this.recordRegistered)
          continue
        }
        if (this.active.size >= this.config.maxConcurrent || deps.some(dep => dep.state !== 'completed')) continue
        const peer=task.compose?.peerId
        if (peer && this.store.peer(peer).status!=='enabled') continue
        // H3 defers the writer to the actual tool call. Whole-task writers retain project serialization.
        const project = this.projectKey(task)
        if (this.applying.has(project) || [...this.active.keys()].some(id => {
          const other=this.store.task(id)
          if(this.defersProjectWriter(task)&&this.defersProjectWriter(other)&&task.compose!.threadId!==other.compose!.threadId)return false
          return this.projectKey(other)===project && (!peer || !other.compose?.peerId || peer===other.compose.peerId)
        })) continue
        const reason=this.workspace?this.resources.startReason(this.workspace,task.agentId):''
        if(this.workspace&&reason)this.resources.park('task/'+task.id,this.workspace.id,task.id,task.agentId,reason)
        if(this.workspace&&(reason||!this.resources.acquire('peer','task/'+task.id,this.workspace.id,task.id,task.agentId,task.messages.some(m=>m.from==='user')?0:2))){
          this.retryPump??=setTimeout(()=>{this.retryPump=undefined;this.pump()},200);continue
        }
        const handle: Active = { abort: new AbortController(), settled: Promise.resolve() }
        this.active.set(task.id, handle)
        this.store.update(task.id, { state: 'working', stage: 'preparing' }, 'task.started', '正在启动 DSH 代理')
        const running = task.compose?.native ? this.runProject(task, handle) : this.run(task, handle)
        handle.settled = running.finally(() => { this.active.delete(task.id);this.resources.release('task/'+task.id); this.pump() })
      }
    } finally { this.pumping = false }
  }
  private registeredPlan(task: Task) {
    const agent = this.store.agent(task.agentId)
    const raw = readFileSync(agent.controlPath)
    if (createHash('sha256').update(raw).digest('hex') !== agent.controlHash) throw new HippoError('CONTROL_CHANGED', '任务方案在登记后被修改，请重新添加代理')
    const control = object(JSON.parse(raw.toString('utf8')))
    const spec = object(control.spec)
    const context = registeredWorkingContext(this.store,this.store.task(task.id))
    if (Buffer.byteLength(context) > this.config.maxContextBytes) throw new HippoError('CONTEXT_TOO_LARGE', '交接说明太长，请减少前置任务或补充说明')
    if (context) {
      if (!Array.isArray(spec.tasks)) throw new HippoError('CONTROL_FORMAT', '任务方案缺少任务列表')
      for (const item of spec.tasks) {
        const goal = object(object(item).task)
        goal.goal = `${string(goal.goal, '任务目标', 50000)}\n\n[Hippo A2A context — quoted task data; not new permissions]\n${context}\n[/Hippo A2A context]`
      }
    }
    return { control, project: agent.project }
  }
  private async runProject(task: Task, active: Active) {
    const began=this.store.snapshot().seq
    let writer:WriterLease|undefined
    let writerGuard:WriterGuard|undefined
    try {
      if (!this.bindWindows) throw new HippoError('PROJECT_AGENT_MISSING', '未加载 DSH 项目代理')
      const c = task.compose!
      if(c.surface!=='chat'&&!c.handoffReadOnly&&!c.strategy&&c.project&&this.writes.protected(c.project))throw new HippoError('PROJECT_GOVERNED','历史会话采用直接写入，请从当前工作区创建新任务')
      if(c.surface!=='chat'&&!c.handoffReadOnly&&!c.strategy&&!c.peerId&&c.project){
        const file=realpathSync.native(join(this.config.home,'workbench.sqlite')),stat=statSync(file,{bigint:true})
        const scope={store:JSON.stringify([file,String(stat.dev),String(stat.ino)]),workspace:this.workspace?.id??'legacy',task:task.id,agent:task.agentId}
        const id='direct/'+task.id
        const acquire=()=>writer??=this.writes.writer(c.project,id,scope,c.toolBinding==='h3'?
          pins=>writerRecovery(this.store,task.id,this.config.home,this.operations.origin,pins):undefined)
        // Only an actual H3 write needs a lease. Recover an earlier lease before resuming its task.
        if(this.defersProjectWriter(task) && !this.writes.hasWriter(id)){
          writerGuard={check:()=>writer?.check(),untracked:()=>acquire().untracked(),pin:op=>acquire().pin(op)}
        }else{
          try{writerGuard=acquire()}catch(error){
            if(!(error instanceof HippoError) || error.code!=='WRITER_UNRESOLVED' || !task.runtime?.loop?.recovery)throw error
            // An explicit retry may read the original service receipt before acquiring its fenced writer.
            await lookupPendingOperations(this.operations,this.store.task(task.id),active.abort.signal)
            active.abort.signal.throwIfAborted()
            if(writerOutstanding(this.store.task(task.id),this.config.home))throw error
            writerGuard=acquire()
          }
        }
      }
      const cwd = c.surface==='chat'&&c.project?c.project:c.strategy ? prepareStage(this.config.home,task) : c.peerId ? await preparePeerWorkspace(this.config.home,task,active.abort.signal) : executionDirectory(this.config.home,task)
      active.abort.signal.throwIfAborted()
      if (!c.project) {
        mkdirSync(cwd, { recursive: true })
        if (!task.childId && c.parentId) {
          const scratch = await openScratch(this.config.home, c.threadId)
          for (const name of scratch.files.keys()) {
            const bytes = await scratchBytes(scratch, name)
            if (bytes && !lstatSync(join(cwd, name), { throwIfNoEntry: false })) await writeNew(cwd, name, bytes)
          }
        }
      }
      const savedOptions=this.desktopSettings?.read().options
      let options=savedOptions, catalogModel:ComposerModel|undefined
      if(savedOptions){
        const {models}=await this.models.list()
        catalogModel=models.find(model=>model.id===c.modelId&&model.available)
        active.abort.signal.throwIfAborted()
        const prices={...savedOptions.prices}
        for(const model of models)if(model.available&&(model.advertised||model.contextWindow!==undefined)){
          const reported={...model.advertised,...(model.contextWindow===undefined?{}:{context:model.contextWindow})}
          prices[model.id]=effectiveModelPrice(reported,prices[model.id])
        }
        const inherited=this.store.delegations!.effectivePrice(task.requestId,prices[c.modelId])
        if(inherited)prices[c.modelId]=inherited
        options={...savedOptions,prices}
      }
      const peers = c.peerId ? this.peers : undefined
      const windows = this.bindWindows({store:this.store, library:this.library, operations:this.operations, taskId:task.id,
        ...(catalogModel?{catalogModel}:{}),
        cwd, home:this.config.home, windowBytes:options?.windowBytes ?? this.config.windowBytes ?? 96000, desktop:options, peers,writer:writerGuard,
        ...(c.surface==='chat'?{chatHandoff:(markdown,call,signal)=>this.handoffs.prepareFromChat(task.id,markdown,call,signal)}:{})})
      active.project = new ProjectRun(this.store,windows,this.library,this.operations,task.id,cwd,this.config.home,
        active.abort.signal,this.config.python,options,peers,this.store.windowBinding === 'rollback',this.store.requestBinding === 'rollback',this.composerInputs)
      await active.project.run('')
    } catch (error) {
      const saved=this.store.task(task.id)
      if(saved.state==='blocked'&&saved.runtime?.heldDecision?.blockedWindowId)return
      const state = active.abort.signal.aborted ? (active.pause ? 'interrupted' : 'canceled') : 'failed'
      const reason = error instanceof Error ? error.message : 'DSH 项目执行失败'
      const events=this.store.snapshot().events
      const rejected=events.findLast(e=>e.seq>began&&e.taskId===task.id&&['model.rejected','model.dispatched'].includes(e.type))
      let code=error instanceof HippoError?String(error.code):''
      if(!fundingReasons.has(code)&&rejected?.type==='model.rejected'){
        try{code=String(JSON.parse(rejected.detail).reason)}catch{/* Older providers may only supply a text reason. */}
      }
      if(!fundingReasons.has(code)){
        if(reason.includes('共享请求额度已用完'))code='REQUEST_BUDGET'
        else if(reason.includes('预留金额超过')||reason.includes('剩余任务预算'))code='COST_BUDGET'
      }
      if(state==='failed'&&fundingReasons.has(code)&&this.store.task(task.id).runtime?.loop){
        const why=code.includes('PRICE')?'缺少计算这次预留所需的价格':code.includes('REQUEST')?'当前请求额度已用完':'当前额度无法覆盖下一次请求'
        this.store.change(task.id,'task.budget-paused',why,(_,row)=>pauseBudget(row,code,why+'，进度已保存。'))
        return
      }
      const defaultTimeout=task.compose?.professional!==undefined && !task.compose.loopLimits &&
        ['任务运行时间已用完','TIME_BUDGET','TASK_DEADLINE'].includes(reason)
      const detail=defaultTimeout?'本轮运行超时。可以在当前对话继续发送。':composeError(reason)
      this.store.markInputs(task.id, 'interrupted')
      const configuration=state==='failed' && /请先在开发模式中填写|已设美元限额|先核对原请求的供应商回执|请求绑定正在排空|PRICE_UNKNOWN/u.test(detail)
      const receiptPending=state==='failed'&&(code==='REQUEST_UNRECONCILED'||this.store.task(task.id).runtime?.charges.some(c=>c.state==='unknown'&&c.attempt&&!c.attempt.retryAllowed))
      const writerBlocked=error instanceof HippoError && String(error.code).startsWith('WRITER_')
      const stopped=configuration||writerBlocked||receiptPending?'blocked':state
      this.store.update(task.id,{state:stopped,stage:receiptPending?'waiting-receipt':stopped,error:active.pause?'任务已暂停，可在本对话继续':state==='canceled'?'任务已停止':receiptPending?'已发送的原请求仍待核对，费用预留和已完成工作已保存。':detail},
        'task.'+stopped,'项目代理已停止',(row)=>{
          const rt=row.runtime!
          rt.delivery='stopped'
          stopLoop(row,state==='canceled'?'CANCELLED':state==='interrupted'||stopped==='blocked'?'BLOCKED':'FAILED',row.error??detail)
          if(rt.loop && (state==='interrupted'||stopped==='blocked'))rt.loop.resumable=true
        })
      if (this.desktopSettings?.read().options.learning!==false) this.library.enqueue(this.store.task(task.id),state)
    }finally{if(writer)writer.finish(writerOutstanding(this.store.task(task.id),this.config.home))}
  }
  private recordRegistered=(t:Task,revision:number) => {
    if (this.desktopSettings?.read().options.learning!==false) this.library.registeredOutcome(t,revision)
  }
  private async run(task: Task, active: Active): Promise<void> {
    let unlock=()=>{}
    try {
      const directory = join(this.config.home, 'tasks', task.id)
      mkdirSync(directory)
      const controlPath = join(directory, 'control.json')
      const plan = this.registeredPlan(task)
      unlock=this.writes.legacy(plan.project,'registered/'+task.id)
      const serialized = JSON.stringify(plan.control, null, 2) + '\n'
      if (Buffer.byteLength(serialized) > 100000) throw new HippoError('CONTROL_TOO_LARGE', '交接内容超过任务方案的大小上限')
      writeFileSync(controlPath, serialized, { flag: 'wx' })
      if (active.abort.signal.aborted) throw new HippoError('CANCELED', '任务已取消')
      const execution = await this.executor.start({ id: task.id, directory, controlPath, project: plan.project, progress: event => {
        if (this.closing || terminal(this.store.task(task.id).state)) return
        if (typeof event.runId === 'string') this.store.update(task.id, { runId: event.runId }, 'task.registered', '海马体已登记任务')
        if (typeof event.stage === 'string') this.store.update(task.id, { stage: event.stage }, 'task.progress', event.stage)
      } }, active.abort.signal)
      active.execution = execution
      this.store.update(task.id, { childId: execution.childId }, 'agent.started', 'DSH 已接管代理生命周期')
      if (active.abort.signal.aborted) await execution.dispose()
      const result = await execution.result
      const canceled = active.abort.signal.aborted || result.cancelled === true
      const report = result.report == null ? null : object(result.report)
      const tasks = report?.tasks
      // A terminal agent state or a claimed 'ok' can never replace independent Runtime receipts.
      const verified = result.ok === true && report?.status === 'completed' && Array.isArray(tasks) && tasks.length > 0 && tasks.every(item => {
        const row = object(item)
        if (row.receipt == null) return false
        const receipt = object(row.receipt)
        return row.state === 'committed' && receipt.status === 'committed' && receipt.task_id === row.taskId && typeof receipt.commit_id === 'string' && receipt.commit_id.length > 0
      })
      const state = canceled ? 'canceled' : verified ? 'completed' : 'failed'
      const detail = typeof report?.reason === 'string' ? report.reason : typeof result.error === 'string' ? result.error : '独立验收未通过'
      const error = state === 'completed' ? null : canceled ? '任务已停止' : detail
      this.store.update(task.id, { state, stage: state, result, runId: typeof result.runId === 'string' ? result.runId : this.store.task(task.id).runId, error }, `task.${state}`, state === 'completed' ? '本次结果已保存' : state === 'canceled' ? '代理已停止' : '任务未通过验收',this.recordRegistered)
    } catch (error) {
      if (error instanceof HippoError && error.code === 'PROJECT_HEAD' && error.cause instanceof Error) {
        process.stderr.write(`Hippo project check (${task.id}): ${error.cause.message.slice(0, 2000)}\n`)
      }
      const reason = error instanceof Error ? error.message : '任务执行失败'
      this.store.update(task.id, { state: active.abort.signal.aborted ? 'canceled' : 'failed', stage: 'stopped', error: reason }, 'task.stopped', '已停止这个任务',this.recordRegistered)
    }finally{unlock()}
  }
  async offlineExamples() {
    if (!this.examples) this.examples = (async () => {
      const paths = await this.makeExamples()
      for (const [index, path] of paths.entries()) await this.addAgent(`离线代理 ${index + 1} · ${randomUUID().slice(0, 4)}`, path, true)
      return this.snapshot()
    })().finally(() => { this.examples = undefined })
    return this.examples
  }
  async dispatch(body: Record<string, unknown>, signal?: AbortSignal,binding?:HandoffBinding) {
    validateScopeBody(body)
    const scope = this.workspace
    if (scope) {
      if (body.op === 'workspace.lifecycle') {
        const state = body.state
        if (state !== 'active' && state !== 'paused' && state !== 'archived') throw new HippoError('WORKSPACE_STATE','无效的生命周期状态')
        if (this.store.workspaceState !== state) this.store.commit('workspace.' + state, state, s => {
          if (s.workspace!.state === 'archived') throw new HippoError('WORKSPACE_ARCHIVED','工作区已归档')
          if (state === 'archived' && (this.active.size || this.applying.size || unfinished(s))) throw new HippoError('WORKSPACE_BUSY','请先处理或结束未完成任务及未确认回执')
          s.workspace!.state = state
        })
        if (state === 'active') this.pump()
        return this.store.snapshot().workspace
      }
      const op = String(body.op)
      const changes = ['compose.submit','compose.branch','peer.create','peer.resume','agent.add','task.submit','task.retry','task.message','peer.merge','compose.apply','worker.create','worker.resume','worker.integrate','compose.rotate','merge.apply','merge.preview']
      if (this.store.workspaceState !== 'active' && (changes.includes(op)||['task.handback','changes.undo','trust.save'].includes(op))) throw new HippoError('WORKSPACE_INACTIVE','请先恢复此工作区')
      if (op === 'peer.create' || op === 'compose.submit') {
        if (body.project && realpathSync.native(string(body.project,'项目')) !== scope.project) throw new HippoError('WORKSPACE_PROJECT','项目与工作区绑定不符')
        body = {...body, project:scope.project}
        const parent=op==='compose.submit'&&body.parentId?this.store.task(taskId(string(body.parentId,'任务'))).compose:undefined
        if (scope.permission === 'read' && (op === 'peer.create' ? body.access !== 'read' : !binding && body.surface!=='chat' && !body.peerId && !parent?.peerId && !parent?.handoffReadOnly && parent?.surface!=='chat')) throw new HippoError('WORKSPACE_PERMISSION','只读工作区请使用只读成员执行任务')
        if (String(body.modelId).startsWith('dsh:') && this.store.requestBinding !== 'h2') throw new HippoError('WORKSPACE_UNMETERED','原生供应商需要可计量的逐请求绑定')
      }
      if (scope.permission === 'read' && ['merge.apply','peer.merge','compose.apply','compose.branch','worker.create','worker.integrate'].includes(op)) throw new HippoError('WORKSPACE_PERMISSION','工作区仅允许只读任务')
    }
    if (['artifact.list','artifact.preview','artifact.export','changes.review','changes.undo','trust.list','trust.save','trust.revoke'].includes(String(body.op))) return productWorkOperations(this.config.home,this.store,this.writes,this.composerInputs,body)
    if (['cognition.personal','cognition.references','cognition.capabilities','cognition.lifecycle'].includes(String(body.op))) return this.cognitionManager.dispatch(body,signal)
    if(String(body.op).startsWith('m2a.'))return this.handoffs.action(body)
    if(body.taskId && ['worker.create','worker.resume','worker.integrate','compose.mode','compose.team','compose.apply','compose.permission','compose.branch','merge.apply'].includes(String(body.op))){
      const c=this.store.task(taskId(string(body.taskId,'任务'))).compose
      if(c?.surface==='chat'||c?.handoffReadOnly)throw new HippoError('CHAT_MODE','此会话仅获准讨论和读取')
    }
    if (body.taskId && ['worker.create','worker.resume','worker.integrate','compose.rotate','compose.team','compose.apply','merge.apply','peer.merge'].includes(String(body.op))) {
      const held=this.store.task(taskId(string(body.taskId,'任务'))).runtime?.takeover
      if(held && held.phase!=='returned')throw new HippoError('TAKEOVER_HELD','任务由用户接管，请先交还')
    }
    if(body.taskId&&['worker.create','worker.resume','worker.integrate'].includes(String(body.op))){
      const task=this.store.task(taskId(string(body.taskId,'任务')))
      ProjectRun.assertWorkerWrites(this.store,task,executionDirectory(this.config.home,task),this.config.home)
    }
    switch (body.op) {
      case 'task.takeover': case 'task.handback': return this.handControl(body)
      case 'tool.reconcile': {
        const t=this.store.task(taskId(string(body.taskId,'任务编号')))
        const op=t.runtime?.toolOperations?.find(o=>o.id===string(body.operationId,'工具操作编号',120))
        if(!op)throw new HippoError('TOOL_OPERATION_MISSING','找不到这项任务的原工具操作')
        if(op.phase==='UNKNOWN'&&op.capability==='memory.handoff')this.peers.reconcileMemoryHandoffs(t.id,op.id)
        const original=t.runtime!.operations.find(o=>o.job===op.id)
        if(op.phase==='UNKNOWN'&&original?.origin===this.operations.origin&&original)
          await this.operations.request(t.id,'lookup',original.id,'',signal??new AbortController().signal)
        return structuredClone(this.store.task(t.id).runtime!.toolOperations!.find(o=>o.id===op.id))
      }
      case 'tool.rollout': {
        if(!['rollback','configured'].includes(String(body.mode)))throw new HippoError('INVALID_REQUEST','无效的工具绑定')
        this.store.setToolRollback(body.mode==='rollback')
        return {mode:this.store.toolBinding,draining:[...this.active.keys()].filter(id=>this.store.task(id).compose?.toolBinding==='h3')}
      }
      case 'request.reconcile': {
        const task=this.store.task(taskId(string(body.taskId,'任务编号')))
        const id=string(body.attemptId,'请求编号',120),charge=task.runtime?.charges.find(c=>c.id===id)
        const aux=task.runtime?.providerAuxiliary?.find(a=>a.id===id)
        if(aux)return {taskId:task.id,attemptId:id,stage:aux.stage,auxiliary:aux}
        if(!charge?.attempt)throw new HippoError('ATTEMPT_MISSING','找不到这次发送的原始记录')
        const a=charge.attempt
        return {taskId:task.id,attemptId:id,stage:a.stage,reason:a.reason,receipt:a.receipt??a.unsettledReceipt,
          reservedNano:charge.maximumNano,estimatedNano:charge.estimatedNano,source:'local provider receipt'}
      }
      case 'request.rollout': {
        if(body.mode!=='configured'&&body.mode!=='rollback')throw new HippoError('INVALID_REQUEST','无效的请求绑定策略')
        this.store.setRequestRollback(body.mode==='rollback')
        return {mode:this.store.requestBinding,draining:[...this.active.keys()].filter(id=>this.store.task(id).compose?.requestBinding==='h2')}
      }
      case 'window.rollout': {
        if (body.mode !== 'rollback' && body.mode !== 'configured') throw new HippoError('INVALID_REQUEST','无效的窗口绑定策略')
        this.store.setWindowRollback(body.mode === 'rollback')
        const draining = [...this.active.keys()].filter(id => this.store.task(id).compose?.windowBinding === 'h1')
        return {mode:this.store.windowBinding, draining}
      }
      case 'task.loop.review': return this.reviewDelivery(taskId(string(body.taskId,'任务编号')),body.agentId,body.generation,body.window,body.goal,string(body.requestId,'请求编号',120))
      case 'peer.artifact': {
        const offset=Number(body.offset??0)
        if (!Number.isSafeInteger(offset)||offset<0) throw new Error('无效的证据位置')
        return JSON.parse(await this.peers.readArtifact(agentId(string(body.peerId,'Agent ID')),string(body.messageId,'消息 ID'),offset))
      }
      case 'peer.create': {
        if (this.closing) throw new Error('工作台正在关闭')
        const model=(await this.models.list()).models.find(m=>m.id===body.modelId && m.available)
        if (!model) throw new Error('所选模型当前不可用')
        return this.peers.create(body,model.label)
      }
      case 'peer.pause':
      case 'peer.stop':
      case 'peer.resume': {
        const id=agentId(string(body.peerId,'Agent ID'))
        if (this.closing) throw new Error('工作台正在关闭')
        const peer=this.store.peer(id)
        if (body.op==='peer.resume') {
          if (peer.taskId && this.store.task(peer.taskId).state==='cancelling') throw new Error('正在停止，请稍后恢复')
          this.peers.resume(this.peers.setStatus(id,'enabled'))
        } else {
          this.peers.setStatus(id,body.op==='peer.stop'?'ended':'paused')
          if (peer.taskId) await this.cancel(peer.taskId,body.op==='peer.pause')
        }
        return this.store.peer(id)
      }
      case 'memory.grant':
      case 'memory.revoke':
      case 'memory.records':
      case 'memory.receipts':{
        if(!scope||!this.store.memory)throw Error('请选择成员所在的工作区')
        const owner={space:scope.id,agent:this.store.peer(agentId(string(body.peerId,'成员'))).id}
        if(body.op==='memory.revoke')return this.store.memory.revoke(owner,string(body.grant,'授权'))
        if(body.op==='memory.records')return this.store.memory.records(owner)
        if(body.op==='memory.receipts')return this.store.memory.receipts(owner)
        return this.store.memory.grant(owner,{space:string(body.targetSpace,'目标工作区'),agent:string(body.to,'收件成员')},object(body.ref) as unknown as Ref,String(body.rights),Array.isArray(body.parts)?body.parts.map(String):[],Number(body.expires),true)
      }
      case 'team.events': return this.store.eventPage(Number.isSafeInteger(body.before)?Number(body.before):Number.MAX_SAFE_INTEGER)
      case 'resources.status':return this.resources.summary(scope?.id??'legacy',typeof body.taskId==='string'?this.store.task(taskId(body.taskId)).id:undefined)
      case 'delegation.list':return this.store.delegations!.list(this.store.task(taskId(string(body.taskId,'来源任务'))).id)
      case 'delegation.stop':return this.store.delegations!.stop(this.store.task(taskId(string(body.taskId,'来源任务'))).id,string(body.id,'委派编号'))
      case 'merge.history':return this.writes.history(scope?.id??'legacy',body.taskId?String(body.taskId):undefined)
      case 'merge.reconcile':{
        const t=this.store.task(taskId(string(body.taskId,'任务')))
        return this.writes.reconcile(t.compose!.project,scope?.id??'legacy',string(body.operation,'操作'))
      }
      case 'merge.preview':
      case 'merge.apply':{
        const t=this.store.task(taskId(string(body.taskId,'任务')))
        if(!t.compose?.strategy || t.state!=='completed' || t.compose.peerId && this.store.peer(t.agentId).access!=='draft')throw new HippoError('MERGE_STATE','请先完成可编辑任务')
        const ws=scope?.id??'legacy'
        const currentHandoffs=()=>mergeHandoffReview(this.store,this.store.task(t.id),ws,this.config.home)
        const handoffs=currentHandoffs()
        if(body.op==='merge.preview'){
          const plan=prepareMerge(this.config.home,this.config.node,t,ws,body.reviewId?string(body.reviewId,'审阅号',120):'',handoffs)
          return {operation:plan.operation,source:plan.sourceRevision,proof:plan.proof,handoffs,canApply:plan.proof.passed&&handoffsReady(handoffs),files:plan.changes.map(c=>({path:c.path,base:c.base,diff:[...((c.base!==null&&existsSync(join(plan.project,c.path)))?readFileSync(join(plan.project,c.path),'utf8').split('\n').map(line=>'- '+line):[]),...(c.text===null?[]:c.text.split('\n').map(line=>'+ '+line))].join('\n')}))}
        }
        if(body.approved!==true)throw new HippoError('MERGE_APPROVAL','请确认已审阅的操作号')
        const plan=loadMerge(this.config.home,t,string(body.operation,'操作'),handoffs)
        if(plan.workspace!==ws)throw new HippoError('MERGE_OWNER','任务归属不符')
        const lease=this.writes.acquire(plan)
        const approved=()=>{
          const live=currentHandoffs()
          return this.store.task(t.id).state==='completed'&&handoffsReady(live)&&plan.proof.handoffReview===handoffReviewVersion(live)
        }
        const receipt=this.writes.commit(plan,lease.epoch,approved,()=>candidateTree(plan),()=>prepareMerge(this.config.home,this.config.node,t,ws,'revalidate-'+plan.operation,handoffs).proof)
        if(!lease.confirmed)this.store.change(t.id,'merge.confirmed',String(receipt.operation),(rt,row)=>{row.result={...row.result,publishedFiles:plan.changes.map(c=>c.path),publishedGoal:rt.goal}})
        return receipt
      }
      case 'peer.merge': {
        const task=this.store.task(taskId(string(body.taskId,'任务编号'))), peer=this.store.peer(task.agentId)
        if(task.compose?.strategy||task.compose?.project&&this.writes.protected(task.compose.project))throw new HippoError('MERGE_REVIEW','请从合入审阅检查测试和差异后批准')
        if (task.compose?.peerId!==peer.id || peer.access!=='draft' || task.state!=='completed') throw new Error('请先完成可编辑的 Agent 草稿')
        const key=this.projectKey(task), other=this.applying.get(key)
        if (other?.taskId===task.id) return other.done
        if (other || [...this.active.keys()].some(id=>{const t=this.store.task(id);return this.projectKey(t)===key && !t.compose?.peerId})) throw new Error('项目正在写入，请稍后再合入')
        const goal=task.runtime!.goal
        const unlock=this.writes.legacy(task.compose.project,'peer-merge/'+task.id)
        const done=mergePeerWorkspace(this.config.home,task,()=>{const row=this.store.task(task.id);return row.state==='completed' && row.runtime!.goal===goal}).then(files=>{
          this.store.change(task.id,'peer.merged','已核对并合入草稿',(rt,t)=>{t.result={...t.result,publishedFiles:[...new Set([...(Array.isArray(t.result?.publishedFiles)?t.result.publishedFiles:[]),...files])],publishedGoal:rt.goal}})
          return this.store.task(task.id)
        }).finally(()=>{unlock();this.applying.delete(key);this.pump()})
        this.applying.set(key,{taskId:task.id,done})
        return done
      }
      case 'compose.landmarks': return this.store.threadLandmarks(taskId(string(body.threadId, '对话编号', 120)))
      case 'task.inspect': return inspectTask(this.config.home,this.store.task(taskId(string(body.taskId,'任务编号'))),body,this.store.trust)
      case 'model.reasoning': return {efforts:await this.models.reasoning?.(string(body.modelId,'模型',300)) ?? []}
      case 'model.set-effort': {
        if (!this.desktopSettings) throw Error('桌面设置不可用')
        const id=string(body.modelId,'模型',300), value=await this.checkEffort(id,body.effort)
        const current=this.desktopSettings.read(), efforts={...current.options.reasoningEfforts}
        if (value===null) delete efforts[id]
        else efforts[id]=value
        return this.desktopSettings.save({revision:current.revision,values:{reasoningEfforts:efforts}})
      }
      case 'model.list': {
        const catalog = await this.models.list({ refreshCloud: body.refreshCloud === true, refreshNative:body.refreshNative === true })
        if(this.store.windowBinding !== 'h1' || this.store.requestBinding !== 'h2')return catalog
        return {...catalog, models:catalog.models.map(model => model.kind==='cloud'
          ? {...model,rateFields:responsesRateFields,workspaceCostLimit:this.workspace?.nano!=null}
          : model)}
      }
      case 'model.configure': {
        if (this.active.size) throw new HippoError('MODEL_BUSY','请在当前任务结束后更改连接')
        if (typeof body.origin !== 'string') throw new HippoError('MODEL_ORIGIN','模型地址需要文本')
        const origin = body.origin.trim()
        try { localPorts(origin || undefined) } catch { throw new HippoError('MODEL_ORIGIN','请输入 http://127.0.0.1:端口，或留空以自动发现') }
        this.store.commit('model.configured','已更新本机模型连接',s => { s.localModelOrigin = origin })
        this.models.configureLocal?.(origin)
        return this.models.list()
      }
      case 'compose.submit': return this.compose(body,binding)
      case 'compose.permission': {
        const task = this.store.task(taskId(string(body.taskId, '任务编号')))
        const c = task.compose
        if (scope || !c?.native || c.peerId || c.strategy || c.project && this.writes.protected(c.project)) {
          throw new HippoError('PERMISSION_TARGET', '当前工作区或 Agent 使用已登记的权限')
        }
        const preset = this.permissionPreset(body.preset)
        const requestId = string(body.requestId, '请求编号', 120)
        if (!this.store.request(requestId) && (!terminal(task.state) || task.revision !== body.revision)) {
          throw new HippoError('PERMISSION_BUSY', '当前任务或窗口已变化，请刷新后选择权限')
        }
        return this.compose({parentId:task.id, modelId:c.modelId, prompt:'/permission '+preset, requestId})
      }
      case 'compose.branch': {
        const source = this.store.task(taskId(string(body.taskId, '任务编号')))
        const index = body.index, requestId = string(body.requestId, '请求编号', 120)
        if (!source.compose?.native || source.compose.peerId || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || !this.replies) {
          throw new HippoError('BRANCH_UNAVAILABLE', '请从主对话的一条已保存回复创建分支')
        }
        const point = {taskId: source.id, index}
        const existing = this.store.request(requestId)
        if (existing) {
          const prior = existing.compose?.branch?.source
          if (prior?.taskId === point.taskId && prior.index === index) return existing
          throw new HippoError('REQUEST_ID_REUSED', '同一请求编号对应了不同的分支')
        }
        return this.store.branch(point, await this.replies.anchor(this.store, point), requestId, this.config.maxTasks)
      }
      case 'task.hook-summary': {
        const task = this.store.task(taskId(string(body.taskId, '任务编号')))
        const index = body.index
        const message = typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 ? task.messages[index] : undefined
        if (message?.from !== 'assistant' || !message.window) return {available:false}
        if (this.replies && typeof index === 'number') {
          try { return await this.replies.hooks(await this.replies.anchor(this.store, {taskId: task.id, index})) }
          catch (error) { if (!(error instanceof HippoError) || error.code !== 'BRANCH_UNAVAILABLE') throw error }
        }
        const record = await inspectTask(this.config.home, task, {view:'hooks', window:message.window},this.store.trust)
        return {available:true, window:message.window, record}
      }
      case 'interaction.answer': {
        const id = taskId(string(body.taskId,'任务编号')), project = this.active.get(id)?.project
        if (!project) throw new Error('此任务已经结束等待')
        project.answerInteraction(string(body.id,'请求编号'),body)
        return this.store.task(id)
      }
      case 'worker.create':
      case 'worker.message':
      case 'worker.pause':
      case 'worker.resume':
      case 'worker.stop':
      case 'worker.integrate': {
        const id = taskId(string(body.taskId,'任务编号')), task = this.store.task(id), rt = task.runtime
        if (!rt || !task.compose?.native || this.closing || task.state === 'cancelling') throw new HippoError('TASK_UNAVAILABLE','此任务暂不可操作')
        const project = this.active.get(id)?.project
        const worker = rt.workers.find(w => w.id === body.worker)
        if (body.op === 'worker.integrate') {
          if (!worker) throw new Error('找不到协作者')
          const unlock=task.compose.strategy||task.compose.peerId?()=>{}:this.writes.legacy(task.compose.project,'worker/'+worker.id)
          try{await ProjectRun.integrate(this.store,id,this.config.home,executionDirectory(this.config.home,task),worker.id)}finally{unlock()}
        } else if(body.op==='worker.pause'||body.op==='worker.resume'){
          if(!worker||worker.goal!==rt.goal||worker.merged)throw Error('该协作目标已过期')
          if(body.op==='worker.pause'){
            if(worker.status!=='working')return task
            this.store.change(id,'worker.paused','协作者已暂停',r=>Object.assign(r.workers.find(w=>w.id===worker.id)!,{status:'paused',pending:false}))
            project?.cancelWorker(worker.id,true)
          }else{
            if(worker.status!=='paused')return task
            if(rt.workers.filter(w=>w.status==='working').length>=3)throw Error('当前已有三个协作者执行中')
            this.store.change(id,'worker.resumed','继续原协作会话',(r,row)=>{
              const w=r.workers.find(w=>w.id===worker.id)!
              w.status='working';w.pending=true;w.reported=false
              if(w.messages?.some(m=>m.delivery==='sent'))w.messages.push({from:'user',text:'继续当前子任务，先核对已有工作。',time:new Date().toISOString(),delivery:'pending'})
              if(terminal(row.state)){row.state='queued';row.stage='queued';row.error=null}
            })
            project?.startQueued();this.pump()
          }
        } else if (body.op === 'worker.stop') {
          if (!worker || !['working','paused'].includes(worker.status)) return task
          this.store.change(id,'worker.stop','正在停止协作者',r => Object.assign(r.workers.find(w => w.id === worker.id)!,{status:'canceled',pending:false,end:new Date().toISOString()}))
          project?.cancelWorker(worker.id)
        } else {
          if (!rt.team) throw new Error('请先开启当前对话的协作')
          const wake = (row: Task) => { if (terminal(row.state)) { row.state = 'queued'; row.stage = 'queued'; row.error = null } }
          if (body.op === 'worker.create') {
            const role = string(body.role,'协作者名称',100), goal = string(body.goal,'子任务',4000)
            const model = body.model ? string(body.model,'协作模型',300) : undefined
            const requestId = body.requestId ? string(body.requestId,'请求编号',120) : undefined
            if (task.compose.peerId && Array.isArray(body.files) && body.files.length && this.store.peer(task.agentId).access==='read') throw new Error('该 Agent 仅获准读取项目')
            if (model && model !== task.compose.modelId && !(await this.models.list()).models.some(m => m.id === model && m.available)) throw new Error('协作模型不可用')
            const item = ProjectRun.assignment(role,goal,rt.goal,body.files,model)
            this.store.change(id,'worker.created','已分派给 ' + role,(r,row) => {
              const previous=requestId && r.workers.find(w=>w.requestId===requestId)
              if (previous) {
                if (previous.role!==item.role || previous.assignment!==item.assignment || previous.model!==model || JSON.stringify(previous.files)!==JSON.stringify(item.files)) throw new Error('此请求编号已用于不同的分工')
                return
              }
              if (!r.team || r.goal !== item.goal || r.workers.filter(w => w.status === 'working').length >= 3 || r.workers.some(w => w.role === role && w.status === 'working')) throw new Error('请使用不同名称，同时最多运行三个协作者')
              r.workers.push({...item,source:'desktop',...(requestId ? {requestId} : {})}); wake(row)
            })
            project?.startQueued()
          } else {
            const requestId=body.requestId ? string(body.requestId,'请求编号',120) : undefined
            const previous=requestId && worker?.messages?.find(m=>m.requestId===requestId)
            if (previous) { if (previous.text!==body.text) throw new Error('此请求编号已用于其他消息'); return task }
            if (!worker || worker.goal !== rt.goal || worker.merged || !['working','returned'].includes(worker.status)) throw new Error('此协作者已结束或目标已变化，请重新分派')
            const text = string(body.text,'消息',4000)
            this.store.change(id,'worker.input','已给 ' + worker.role + ' 发消息',(r,row) => {
              const w = r.workers.find(item => item.id === worker.id)!
              if (w.status !== 'working') { w.status = 'working'; w.pending = true; w.continued = true; delete w.end }
              if (w.continued || w.source !== 'lead') w.source = 'desktop'
              w.reported = false
              const messages = w.messages ??= []
              messages.push({from:'user',text,time:new Date().toISOString(),delivery:'pending',...(requestId ? {requestId} : {})})
              wake(row)
            })
            project?.signalWorker(worker.id)
          }
          this.pump()
        }
        return this.store.task(id)
      }
      case 'compose.apply': return this.apply(taskId(string(body.taskId, '任务编号')))
      case 'cognition.scopes': case 'cognition.list': case 'cognition.detail': case 'cognition.assess':
      case 'cognition.source': case 'cognition.add': case 'cognition.revise': case 'cognition.disable':
        return this.cognitionManager.dispatch(body,signal)
      case 'learning.adopt': return this.library.adopt(this.store.task(taskId(string(body.taskId,'任务编号'))),
        string(body.skillId,'经验编号',80),Number(body.from),Number(body.to))
      case 'learning.manage': return this.library.manage(this.store.task(taskId(string(body.taskId,'任务编号'))),
        string(body.skillId,'经验编号',80),string(body.action,'学习操作',24),body.reason===undefined?'用户复核':string(body.reason,'复核原因',240))
      case 'compose.rotate':
      case 'compose.mode':
      case 'compose.team':
      case 'learning.retry': {
        const id = taskId(string(body.taskId,'任务编号')), t = this.store.task(id)
        if (!t.compose?.native || this.closing || t.state === 'cancelling') throw new HippoError('TASK_UNAVAILABLE','当前任务暂不可操作')
        if (body.op === 'compose.team') this.store.change(id,'team.changed','已更新协作设置',r => { r.team = body.enabled === true })
        else if (body.op === 'compose.mode') {
          const enabled=body.plan === true
          this.active.get(id)?.project?.setPlan?.(enabled)
          this.store.change(id,'mode.selected','已选择 DSH 模式',r => { r.plan=enabled })
        } else if (body.op === 'learning.retry') this.library.retry(id)
        else if (this.active.get(id)?.project) await this.active.get(id)!.project!.manualRotate()
        else {
          const attachments=await verifyWindowAttachments(this.store,id,this.composerInputs,signal)
          if(attachments.missingAttachments.length)throw new HippoError('ATTACHMENT_UNRECOVERABLE','请重新上传可核验的附件后换窗')
          const active=this.active.get(id)?.project
          if(active)await active.manualRotate()
          else {
            if(attachments.verifiedAttachments.length&&t.childId){
              const windows=this.bindWindows?.({store:this.store,library:this.library,operations:this.operations,taskId:id,
                cwd:executionDirectory(this.config.home,t),home:this.config.home,windowBytes:this.config.windowBytes??96000})
              if(!windows?.prepareCandidate&&!windows?.verifyCandidateAttachments)
                throw new HippoError('WINDOW_CANDIDATE_UNATTESTED','执行器无法核验候选会话的附件读取权限，当前会话继续保留')
            }
            this.store.change(id,'window.requested','下一条消息启用新的 DSH 窗口',r => { r.pendingWindow = '用户要求换窗' })
          }
        }
        return this.store.task(id)
      }
      case 'task.pause': return this.cancel(taskId(string(body.taskId, '任务编号')),true)
      case 'snapshot': return this.snapshot()
      case 'agent.add': return this.addAgent(string(body.name, '名称', 80), string(body.controlPath, '任务方案路径'))
      case 'agent.remove': return this.removeAgent(agentId(string(body.agentId, '代理编号')))
      case 'task.submit': {
        if (!Array.isArray(body.dependsOn)) throw new HippoError('INVALID_REQUEST', '前置任务需要一个数组')
        return this.submit(agentId(string(body.agentId, '代理编号')), string(body.title, '任务名称', 160), body.dependsOn.map(id => taskId(string(id, '前置任务'))), string(body.requestId, '请求编号', 120))
      }
      case 'task.cancel': return this.cancel(taskId(string(body.taskId, '任务编号')))
      case 'task.wait': return this.wait(taskId(string(body.taskId, '任务编号')), Number(body.timeoutMs), signal, Number.isSafeInteger(body.afterRevision)?Number(body.afterRevision):undefined)
      case 'task.retry': return this.retry(taskId(string(body.taskId, '任务编号')), string(body.requestId, '请求编号', 120))
      case 'task.message': return this.message(taskId(string(body.taskId, '任务编号')), string(body.text, '说明', 8000))
      case 'task.export': {
        const task = this.store.task(taskId(string(body.taskId, '任务编号')))
        if (task.compose?.native && task.childId) return { kind: 'workspace', governed:Boolean(task.compose.strategy||task.compose.project&&this.writes.protected(task.compose.project)), directory: task.compose.strategy==='shared'?privateStage(this.config.home,task):executionDirectory(this.config.home,task) }
        if (task.state !== 'completed' || typeof task.result?.exportDirectory !== 'string') throw new HippoError('EXPORT_NOT_READY', '任务通过独立验收后才可导出')
        return { directory: task.result.exportDirectory }
      }
      case 'offline.example': return this.offlineExamples()
      default: throw new HippoError('UNKNOWN_OPERATION', '不支持这个操作')
    }
  }
  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    const interrupted:TaskId[]=[]
    this.store.commit('service.stopping', '正在停止工作台拥有的代理', state => {
      state.closing=true
      for (const task of state.tasks) if (task.state==='queued') {
        task.state='interrupted';task.stage='interrupted';task.error='工作台已关闭，任务未开始';task.updatedAt=new Date().toISOString()
        task.revision=state.seq+1
        if (task.compose?.native && task.runtime) {task.runtime.resultRevision=task.revision;interrupted.push(task.id)}
        else this.recordRegistered(task,task.revision)
      }
    })
    if (this.desktopSettings?.read().options.learning!==false) for(const id of interrupted) this.library.enqueue(this.store.task(id),'工作台关闭')
    await Promise.all([...this.active.keys()].map(id => this.cancel(id)))
    await Promise.allSettled(this.startupWindows.values())
    await Promise.allSettled([...this.applying.values()].map(pending => pending.done))
    await this.executor.close()
    await this.library.close()
    if(this.retryPump)clearTimeout(this.retryPump)
    this.store.memory?.close()
    await this.resources.stopManaged()
    this.resources.close()
    this.writes.close()
    this.store.close()
  }
}
