import {prepareToolExecutor} from './tool-admission.ts'
import { randomUUID } from 'node:crypto'
import { join, relative } from 'node:path'
import type {} from '@deepseek-ai/dsh-goal'
import type { ComposerReplies, ReplyAnchor } from './composer-replies.ts'
import type { ComposerGoal, GoalStatus } from './composer-input.ts'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent, AgentHandle, HippocampusWindowOptions } from '@deepseek-ai/dsh-agent'
import {assembleContextFor} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-plan-mode'
import type {} from '@deepseek-ai/dsh-subagent'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import { createUserMessage, freezeMessage, type MessageId, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionSeq,type SessionId,type TurnEndReason } from '@deepseek-ai/dsh-session'
import { ComposerModels } from './models.ts'
import { inside } from './composition-files.ts'
import { armAllows,type ExperimentArm } from './collaboration-contract.ts'
import { peerFileAllowed } from './peer-workspace.ts'
import { ProjectModel } from './project-model.ts'
import type { Complete } from './model-route.ts'
import { HippoError, type Task, type Message } from './state.ts'

import type { WindowBinding, WindowMail, WindowMessage } from './execution-window.ts'
import {ownerWindowMessageId} from './execution-window.ts'
import type { DescribeRequest } from './request-admission.ts'
import { DshWindowTurn, windowEnd, type DshWindowEffects } from './dsh-window-turn.ts'
import { ChatAdapter, chatOperations, mountChatSkill, restrictToSources } from './chat-profile.ts'
import { cognitionAdapter, type CognitionManager } from './cognition-manager.ts'
import {workingMessagePrefix} from './working-context.ts'
import type {WindowRuntimeContext} from './observation-controller.ts'
import type {CandidateCapabilities,ExecutionWindows} from './execution-window.ts'
import {admittedToolsDigest} from './window-snapshot.ts'
import {digest} from './continuity.ts'

type SessionOwner = {provider:string;model:string;boundRoute:boolean;admits:()=>boolean;peerRoot?:string;admitChild?:(agent:Agent,depth:number)=>void;bindChild?:(ctx:Context,agent:Agent)=>void}

const unlimitedGoalRounds = Number.MAX_SAFE_INTEGER

export interface WindowOptions {
  context?: WindowRuntimeContext
  candidate?: {generation:number; trustDigest:()=>string; capacity?:number; protocol?:string; media?:readonly string[];
    verifyCandidateAttachments?:ExecutionWindows['verifyCandidateAttachments']}
  objective?(status: GoalStatus | undefined): void
  revoked?: AbortSignal
  branch?: ReplyAnchor
  permission?: (preset: string) => void
  binding?: WindowBinding
  id: string; resume: boolean; reader: boolean
  writer?: boolean; model?: string; peerAccess?: 'read' | 'draft'
  maxOutput?: number
  reasoningEffort?: string
  memory: HippocampusWindowOptions
  projectMail?(mail:WindowMail):unknown
  experimentArm?: ExperimentArm
  peerReceived?(id:string): void
  mode?(active:boolean): void
  admitChild?(agent:Agent,depth:number):void
  admitsChildren?(): boolean
  install(scope: Context): import('@deepseek-ai/dsh-tools').ToolDefinition | void
  bindTools?(scope:Context,agent:Agent,child:boolean):void
  nativeRequest?: (describe:DescribeRequest)=>import('./deepseek-dispatch.ts').OpenNativeRequest
  requestH2?: boolean
  checkAttachment?:(name:string)=>void
  exchange: (complete: Complete, describe: DescribeRequest) => Complete
  result(callId: string, text: string, failed: boolean): void
}

/** A writable session without a named permission preset needs both native enforcement settings. */
function candidatePermissions(agent:Agent, trust:string, requiredPreset:string|undefined, readOnly:boolean, peerAccess:WindowOptions['peerAccess']) {
  const preset = agent.ctx.get('permissionPresets')?.current(agent.session)
  const sandbox = agent.ctx.get('sandboxPolicy')?.resolve({session:agent.session})
  const approval = agent.ctx.get('approval')
  const policy = approval && (approval.overrideOf(agent.session) ?? approval.config.policy ?? 'ask')
  const namedPreset = preset?.trim() && preset !== 'custom' && preset !== 'unknown' ? preset : undefined
  if (!/^[a-f0-9]{64}$/u.test(trust) || requiredPreset && preset !== requiredPreset) return 'unknown' as const
  if (approval && policy !== 'ask' && policy !== 'never') return 'unknown' as const
  if (!namedPreset && !readOnly && !peerAccess && !(sandbox && policy)) return 'unknown' as const
  const capabilities = [trust]
  if (namedPreset) capabilities.push('preset:'+namedPreset)
  if (sandbox) {
    if (!['read-only','workspace-write','danger-full-access'].includes(sandbox.mode) || !sandbox.workspaceRoot) return 'unknown' as const
    const roots = [sandbox.workspaceRoot,[...(sandbox.additionalWritableRoots ?? [])].sort()]
    capabilities.push('sandbox:'+sandbox.mode, 'sandbox-roots:'+digest(JSON.stringify(roots)))
  }
  if (policy) capabilities.push('approval:'+policy)
  if (readOnly) capabilities.push('read-only')
  if (peerAccess) capabilities.push('peer:'+peerAccess)
  return capabilities
}

/** Own a native DSH turn driver in the user's project and reopen its persisted session after idle. */
export class ProjectAgent {
  private cognition?: CognitionManager
  bindCognition(manager:CognitionManager) { this.cognition=manager }
  private owners=new Map<SessionId,SessionOwner>()
  private depths=new WeakMap<Agent,number>()
  private nativeChildren=new WeakMap<Agent,SessionOwner>()
  constructor(private readonly ctx: Context, private readonly models: ComposerModels, private readonly requireMeter = false, private readonly replies?: ComposerReplies,
    private readonly settleWorkbenchTools?: (signal:AbortSignal)=>Promise<void>) {
    ctx.on('agent/created',({agent}) => {
      const parent=agent.session.header.parentSession
      if (!parent || this.owners.has(agent.session.id)) return
      const ancestor=ctx.agents.get(parent)
      const owner=this.owners.get(parent) ?? (ancestor && this.nativeChildren.get(ancestor))
      if (!owner) return
      const depth=(ancestor?this.depths.get(ancestor)??0:0)+1
      owner.admitChild?.(agent,depth);this.depths.set(agent,depth)
      this.nativeChildren.set(agent,owner)
      owner.bindChild?.(agent.ctx,agent)
      const root=owner.peerRoot
      if (root) agent.ctx.on('tools/pre-execute',async (exec,next)=>{
        const decision=await next()
        if (decision.kind!=='allow') return decision
        const args=exec.arguments && typeof exec.arguments==='object' ? exec.arguments as Record<string,unknown> : {}
        if (!owner.admits() || !['read','grep','glob','skill'].includes(exec.name) || !peerFileAllowed(root,exec.name,args)) return {kind:'deny',reason:'This child can read only its current Agent workspace.'}
        return decision
      })
      // A stock spawn or fork shares the parent's checkout. Assigned writable drafts have their own session above.
      agent.ctx.tools.restrict({allow:['read','glob','grep','skill']})
    })
    ctx.on('agent/request',async ({agent},next) => {
      const route=await next(), owner=this.nativeChildren.get(agent)
      const root=this.owners.get(agent.session.id)
      if(root?.boundRoute && (route.provider!==root.provider || route.model!==root.model))throw new HippoError('REQUEST_ROUTE_CHANGED','当前窗口只能使用已绑定的模型路由')
      if (owner && (!owner.admits() || owner.peerRoot && (!agent.session.header.cwd || !inside(owner.peerRoot,agent.session.header.cwd)) || route.provider!==owner.provider || route.model!==owner.model)) {
        throw new HippoError('WORKER_ADMISSION','原生子代理需要使用当前任务授权的模型和共享预算。可在协作分屏指定独立模型。')
      }
      return route
    },{prepend:true})
  }
  async peerConsumed(window: string, id: string) {
    const reader=await this.ctx.sessionPersistence.open(brandString<SessionId>(window),'read')
    try {return (await reader.read()).events.some(e=>e.type==='user/message' && e.data.id===id)}
    finally {await reader.close()}
  }
  /** Inspect only candidate-owned events; a missing durable session has no events to reconcile. */
  async inspectSession(id:string) {
    try {
      const reader=await this.ctx.sessionPersistence.open(brandString<SessionId>(id),'read')
      try { return (await reader.read(reader.inheritedEventCount)).events }
      finally { await reader.close() }
    } catch (error) {
      if(error instanceof SessionPersistenceNotFoundError)return []
      throw error
    }
  }
  defaultPreset() { return this.ctx.agentPresets.defaultId }

  async open(task: Task, cwd: string, signal: AbortSignal, publish: (message: WindowMessage) => void, window?: WindowOptions) {
    if(window?.candidate)await this.settleWorkbenchTools?.(window.revoked?AbortSignal.any([signal,window.revoked]):signal)
    const compose = task.compose!
    const chat = compose.surface === 'chat'
    const readOnly = chat || compose.handoffReadOnly === true
    const modelId = window?.model ?? compose.modelId
    if (this.requireMeter && modelId.startsWith('dsh:') && !window?.nativeRequest) throw new HippoError('WORKSPACE_UNMETERED','当前供应商缺少此工作区所需的请求计量')
    const selected = modelId.startsWith('dsh:') ? undefined : await this.models.connection(modelId, signal, compose.project && !chat ? 'project' : 'chat')
    const sessionId = brandString<SessionId>(window?.id ?? task.childId ?? randomUUID())
    const provider = 'hippo-' + sessionId
    const effort=window?.reasoningEffort ? {reasoningEffort:brandString<ReasoningEffortId>(window.reasoningEffort)} : {}
    const describe: DescribeRequest = id => {
      if(!id)throw new HippoError('REQUEST_OWNER','原生请求缺少会话身份')
      const nativeId=brandString<SessionId>(id), active=this.ctx.agents.get(nativeId), owner=this.owners.get(sessionId)
      const child=nativeId!==sessionId
      if(!active || !owner || child && (this.nativeChildren.get(active)!==owner||!owner.admits()))
        throw new HippoError('REQUEST_OWNER','原生请求未绑定到获准的任务窗口')
      const step=active.session.snapshotEvents().findLast(e=>e.type==='step/start')
      if(!step)throw new HippoError('REQUEST_OWNER','原生请求缺少活动 step')
      const capacity=active.session.requestContext()?.contextWindow
      return {sessionId:id,turn:step.data.turn,step:step.data.step,child,...(capacity===undefined?{}:{capacity})}
    }
    const exchange=window ? (complete:Complete)=>window.exchange(complete,describe) : undefined
    const adapter = selected ? new ProjectModel(selected.model,exchange ? exchange(selected.complete) : selected.complete,selected.contextWindow,effort.reasoningEffort,window?.requestH2,this.ctx.attachments)
      : this.models.native?.adapter(modelId,exchange,effort.reasoningEffort,window?.nativeRequest?.(describe))
    if (!adapter) throw new Error('所选 DSH 适配器不可用')
    let chatToolAvailable: (name:string)=>boolean = () => false
    const signedViewId=()=>{
      const s=this.ctx.agents.get(sessionId)?.session,receipt=s?.hippocampusWindow
      if(!s||!receipt?.data.digest)return
      const queued=s.eventAt(SessionSeq(receipt.seq+1))
      return queued?.type==='agent/inbox/spliced'?queued.data.inserted[0]?.id:undefined
    }
    const contextual = this.cognition ? cognitionAdapter(adapter,this.cognition,task.id,modelId,window?.reader===true,String(sessionId),signedViewId,window?.context,describe) : adapter
    const attachmentAlias=(attachmentId:string)=>this.cognition?.attachmentAlias(task.id,attachmentId)
    const unregister = this.ctx.llm.registerAdapter([provider],readOnly ? new ChatAdapter(contextual, name => chatToolAvailable(name)) : contextual)
    let live=true
    if(window?.bindTools)await prepareToolExecutor()
    this.owners.set(sessionId,{
      provider,model:modelId,boundRoute:readOnly||window?.requestH2===true,
      ...(window?.peerAccess||task.compose?.strategy?{peerRoot:cwd}:{}),
      ...(readOnly?{admitChild:()=>{throw new HippoError('CHAT_SCOPE','只读会话不可派生执行代理')}}:
        window?.admitChild?{admitChild:window.admitChild}:{}),
      ...(window?.bindTools?{bindChild:(ctx:Context,child:Agent)=>window.bindTools!(ctx,child,true)}:{}),
      admits:()=>!readOnly && live && !signal.aborted && window?.admitsChildren?.()===true,
    })
    const turn = window?.binding === 'h1' ? new DshWindowTurn() : undefined
    const calls = new Map<string, string>()
    const receipts=new Map<string,Promise<void>>()
    let handle: AgentHandle | undefined
    let reason: TurnEndReason | undefined
    let answer = ''
    // A native attempt counter can restart when a saved DSH session reopens.
    const openId = randomUUID()
    let partial: {id:string; text:string; last:number; dirty:boolean} | undefined
    let repaint: ReturnType<typeof setTimeout> | undefined
    const showPartial = (ending=false, seq?:number) => {
      if (repaint) clearTimeout(repaint)
      repaint=undefined
      if (partial?.text && (partial.dirty || ending)) {
        publish({from:'assistant',text:partial.text,streamId:partial.id,streaming:!ending,...(seq===undefined?{}:{sessionSeq:seq})})
        partial.last=Date.now(); partial.dirty=false
      }
      if (ending) partial=undefined
    }
    const stopStream = this.ctx.on('agent/assistant-stream', ({agent,frame}) => {
      if (!handle || agent !== handle.agent || window?.reader || window?.revoked?.aborted || signal.aborted) return
      if (frame.type==='start') {
        showPartial(true)
        partial={id:openId+'/'+frame.attemptId,text:'',last:0,dirty:false}
      } else if (partial && partial.id===openId+'/'+frame.attemptId) {
        if (frame.type==='end') { showPartial(true); return }
        if (frame.type==='chunk' && frame.chunk.type==='text-delta' && frame.chunk.text) {
          partial.text+=frame.chunk.text; partial.dirty=true
          const remaining=180-(Date.now()-partial.last)
          if (remaining<=0) showPartial()
          else repaint??=setTimeout(()=>showPartial(),remaining)
        }
      }
    })
    const effects: DshWindowEffects = {
      assistant: (text, sessionSeq) => {
        if (!partial) { publish({from:'assistant',text,sessionSeq}); return }
        // assistant/message is durably committed before the matching stream end.
        partial.text=text; showPartial(true,sessionSeq)
      },
      mode: active => window?.mode?.(active),
      receive: id => {
        const received = window?.peerReceived, session = handle?.agent.session
        if (!received || !session || receipts.has(id)) return
        const settled = Promise.resolve().then(async () => {
          if (!await this.ctx.sessions.flush(session)) throw new HippoError('SESSION_FLUSH','DSH 没有保存收件记录')
          received(id)
        })
        receipts.set(id,settled)
        void settled.then(() => receipts.delete(id), () => receipts.delete(id))
      },
      requested(data) {
        const { name, callId, arguments: args } = data
        calls.set(callId, name)
        let detail = ''
        try {
          const input = JSON.parse(args)
          detail = input?.file_path ?? input?.pattern ?? input?.command ?? ''
        } catch { /* DSH reports invalid arguments in the paired tool result. */ }
        publish({ from: 'tool', toolCallId: callId, text: [name, String(detail).slice(0, 300)].filter(Boolean).join(' · ') })
      },
      completed(data) {
        const msg = data.message
        const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
        const name = calls.get(msg.toolCallId) ?? '工具'
        calls.delete(msg.toolCallId)
        const acl = msg.isError && /windows-acl workspace grant failed.*Win32 5/iu.test(text)
        const hint = acl ? 'Windows 允许编辑文件，但 DSH 无法在此目录启动受限终端。请选择当前账号有完全控制权的项目目录。\n' : ''
        const failed = Boolean(msg.isError || (['pwsh', 'bash'].includes(name) && /\[exit code: (?!0\])[-\d]+\]\s*$/iu.test(text)))
        window?.result(msg.toolCallId, hint + text, failed)
        publish({ from: 'tool', toolCallId: msg.toolCallId, text: name, output: hint + text.slice(0, 1000), failed })
      },
    }
    const stopEvents = this.ctx.on('session/event', (session, event) => {
      if (!handle || session !== handle.agent.session) return
      if (turn) { turn.observe(event, effects); return }
      // Existing tasks and rollback use the original event routing on the same native session.
      switch (event.type) {
        case 'turn/start': reason = undefined; answer = ''; break
        case 'assistant/message': {
          const text = event.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('')
          if (text) { answer = text; effects.assistant(text, event.seq) }
          break
        }
        case 'user/message': if (event.data.source.kind === 'agent-message') effects.receive(event.data.id); break
        case 'tool/call': effects.requested(event.data); break
        case 'tool/result': effects.completed(event.data); break
        case 'turn/end': reason = event.data.reason; break
        case 'plan/mode': effects.mode(event.data.active); break
      }
    })
    let disarmGoal = () => {}
    let goalChanged = Promise.withResolvers<void>()
    const notifyGoal = () => { goalChanged.resolve(); goalChanged = Promise.withResolvers<void>() }
    const goalListeners: Array<() => void> = []
    const stopGoal = () => { disarmGoal(); notifyGoal() }
    const cancel = () => { showPartial(true); stopGoal(); handle?.agent.cancel({ kind: 'user' }) }
    const close = async () => {
      live=false
      signal.removeEventListener('abort', cancel)
      window?.revoked?.removeEventListener('abort', stopGoal)
      try { stopGoal(); await handle?.dispose(); await Promise.allSettled(receipts.values()) }
      finally {
        for (const dispose of goalListeners) dispose()
        showPartial(true); stopStream(); this.owners.delete(sessionId); stopEvents(); unregister()
      }
    }
    try {
      const peerWindow=Boolean(window?.peerReceived && !window.reader)
      // The bundled Responses transport accepts at most 16,384 output tokens.
      const maxTokens=selected && modelId.startsWith('gpt-') ? Math.min(window?.maxOutput??16_384,16_384) : window?.maxOutput
      const agentOptions = { provider, model:modelId, ...effort, ...(maxTokens===undefined?{}:{maxTokens}),
        ...(window ? {hippocampus:{...window.memory,...(peerWindow ? {
          hasPendingPeerDelivery:()=>handle?.agent.inbox.nextStep.some(m=>m.source.kind==='agent-message')===true,
        } : {})}} : {}) }
      const setup = async (scope: Context, root: Agent) => {
        await this.ctx.agentPresets.mount(scope,task.runtime?.preset)
        if (readOnly) {
          const handoffDefinition = window?.install(scope)
          if (chat) mountChatSkill(scope,modelId)
          chatToolAvailable = restrictToSources(scope, root, cwd, Boolean(compose.project), selected?.textOnly === true, chat && handoffDefinition || undefined)
          window?.bindTools?.(scope, root, false)
          return
        }
        if ((window?.peerAccess||task.compose?.strategy) && !window?.reader) {
          const allowed=['read','glob','grep','skill','hippo_workflow','hippo_workspace','ask_user_question','subagent','subagent_fork','list_subagent_models','list_agents','send_message','wait_agent']
          if (task.runtime?.objective || task.messages.some(message => message.delivery === 'pending' && message.objective)) {
            allowed.push('get_goal', 'update_goal')
          }
          if ((window?.peerAccess??'draft')==='draft' && task.compose?.strategy!=='shared') allowed.push('edit','write','bash','pwsh')
          scope.tools.restrict({allow:allowed.filter(name=>armAllows(window?.experimentArm,name)&&scope.tools.get(name,root)!==undefined)})
        } else scope.tools.restrict(window?.reader ? { allow: ['read', 'glob', 'grep', 'skill', ...(window.writer ? ['edit','write'] : [])] } : { deny: ['hippo_a2a'] })
        window?.install(scope)
        if (peerWindow) scope.on('tools/pre-execute',async(exec,next)=>{
          if (exec.agent===root && exec.name==='hippo_ack') {
            const id=(exec.arguments as {message?:unknown}|null)?.message
            if (typeof id==='string') await receipts.get(id)
          }
          return next()
        },{prepend:true})
        window?.bindTools?.(scope,root,false)
      }
      const resume = window?.resume ?? Boolean(task.childId)
      const branch = !resume && window?.branch ? await this.replies?.seed(window.branch) : undefined
      if (!resume && window?.branch && !branch) throw new HippoError('BRANCH_UNAVAILABLE', '无法读取分支起点')
      handle = resume
        ? await this.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup, signal })
        : await this.ctx.agents.create({ sessionId, ...branch, meta: { cwd, ...(branch ? {isSeeded: true} : {}),
          ...(window?.reader && task.childId ? {parentSession:brandString<SessionId>(task.childId),origin:'subagent' as const} : {}) }, agentOptions, setup, signal })
      const { agent } = handle
      const goals = this.ctx.get('goals')
      let knownGoal = false
      const publishGoal = () => {
        notifyGoal()
        const goal = goals?.get(agent)
        if (!goal && !knownGoal) return
        knownGoal = Boolean(goal)
        window?.objective?.(goal && {
          objective: goal.objective, maxRounds: goal.maxGoalRounds === unlimitedGoalRounds ? null : goal.maxGoalRounds, rounds: goal.roundsStarted,
          phase: goal.phase === 'active' && goal.activation === 'disarmed' ? 'paused' : goal.phase,
          ...(goal.blockedReason ? { reason: goal.blockedReason.code === 'round-limit'
            ? '已达到自动续行上限（' + goal.maxGoalRounds + ' 轮）' : goal.blockedReason.message } : {}),
        })
      }
      if (goals && !window?.reader) {
        goalListeners.push(this.ctx.on('goal/changed', change => { if (change.agent === agent) publishGoal() }))
        goalListeners.push(this.ctx.on('goal/activation-changed', change => { if (change.sessionId === sessionId) publishGoal() }))
        disarmGoal = () => { if (goals.get(agent)?.activation === 'armed') goals.disarm(agent) }
        publishGoal()
      }
      const beginGoal = ({ objective, maxRounds }: ComposerGoal) => {
        if (!goals) throw new HippoError('GOAL_UNAVAILABLE', '当前 DSH 预设未提供持续目标')
        const maxGoalRounds = maxRounds ?? unlimitedGoalRounds
        const previous = goals.get(agent)
        if (previous && previous.phase !== 'complete' && previous.objective === objective) {
          const goal = previous.maxGoalRounds === maxGoalRounds ? previous : goals.edit(agent, previous, { maxGoalRounds })
          if (goal.phase !== 'active' || goal.activation !== 'armed') goals.resume(agent, goal)
        } else {
          if (previous && previous.phase !== 'complete') goals.clear(agent, previous)
          goals.create(agent, { objective, maxGoalRounds })
        }
      }
      const selectedPreset = this.ctx.agentPresets.composedPreset(agent.ctx)
      if (selectedPreset && this.ctx.agentPresets.presetForSession(agent.session) !== selectedPreset) agent.session.append('agent-preset/selected',{agentPreset:selectedPreset})
      const planMode = this.ctx.agentPresets.serviceFor(agent,'planMode')
      const setPlan = (enabled:boolean) => {
        if (chat && enabled) throw new HippoError('CHAT_SCOPE', '请将文稿发送给 Agent 以执行计划')
        if (enabled && !planMode) throw new Error('当前 DSH 预设未启用计划模式')
        planMode?.set(agent,enabled)
      }
      if (!window?.reader) setPlan(Boolean(task.runtime?.plan))
      if (agent.session.header.cwd !== cwd) throw new HippoError('PROJECT_MISMATCH', '会话保存的项目目录已变化')
      const candidateSignal = window?.revoked ? AbortSignal.any([signal,window.revoked]) : signal
      const observeCandidate = async <T>(read:()=>T|Promise<T>):Promise<T> => {
        if (!window?.candidate) return read()
        try {
          candidateSignal.throwIfAborted()
          const value = await read()
          candidateSignal.throwIfAborted()
          return value
        } catch (cause) {
          candidateSignal.throwIfAborted()
          throw new HippoError('WINDOW_CANDIDATE_CHANGED','无法核验候选窗口的模型路由、工具或权限',cause)
        }
      }
      const selectedPermission = task.runtime?.permissionPreset ?? compose.permissionPreset ?? compose.defaultPermissionPreset
      const permissions = await observeCandidate(() => {
        agent.model.select({ provider, model:modelId, ...effort })
        const service = window?.permission ? (window.candidate ? agent.ctx : this.ctx).get('permissionPresets') : undefined
        if (service && selectedPermission && !(window?.resume ?? Boolean(task.childId))) service.set(agent.session, selectedPermission)
        return service
      })
      const flush = async () => {
        if (!await this.ctx.sessions.flush(agent.session)) throw new HippoError('SESSION_FLUSH', 'DSH 没有保存会话')
      }
      const candidateCapabilities=()=>observeCandidate(async ():Promise<CandidateCapabilities>=>{
        const binding=window!.candidate!, actual=agent.model.current()
        if(!actual||actual.model!==modelId||actual.provider!==provider)throw new HippoError('CANDIDATE_ROUTE_CHANGED','候选窗口的模型路由已变化')
        const set=await agent.ctx.tools.resolve({agent,modelSelection:actual,signal:candidateSignal})
        try{
          // Prompt middleware can yield after collecting the wire schemas from this admission.
          const before=set.view(agent)
          const assembled=await agent.ctx.systemPrompt.assemble({...assembleContextFor(agent,candidateSignal),modelSelection:actual,toolSet:set})
          const attachments=await binding.verifyCandidateAttachments?.(candidateSignal)
          const after=set.view(agent),current=agent.model.current()
          if(!current||current.provider!==actual.provider||current.model!==actual.model||current.reasoningEffort!==actual.reasoningEffort||
              before.size!==after.size||[...before].some(([name,definition])=>after.get(name)!==definition))
            throw new Error('候选窗口组装期间模型路由或工具授权已变化')
          const wire=assembled.tools.filter(tool=>!readOnly||chatToolAvailable(tool.name))
          const parts=modelId.split(':')
          const nativeProvider=!selected&&parts.length===3?decodeURIComponent(parts[1]!):'unknown'
          const resolvedModel=selected?.model??(parts.length===3?decodeURIComponent(parts[2]!):'unknown')
          const local=modelId.startsWith('local:')
          const route=selected?(local?'local:'+parts[1]:'openai'):nativeProvider
          const protocol=selected?(local?'local-chat':'openai-responses'):binding.protocol??'unknown'
          const mediaSupport=binding.media??(selected?(selected.textOnly?['text']:['text','image']):'unknown')
          const permissionCapabilities=candidatePermissions(agent,binding.trustDigest(),selectedPermission,readOnly,window?.peerAccess)
          const reported=selected?.contextWindow,capacity=reported===undefined?binding.capacity??null:Math.min(binding.capacity??reported,reported)
          return {capacity,fingerprint:{
            candidateWindowId:String(sessionId),candidateGeneration:binding.generation,provider:route,model:resolvedModel,protocol,
            toolsSchemaDigest:admittedToolsDigest(wire),
            permissionCapabilities,mediaSupport,evidenceToolAvailable:wire.some(t=>t.name==='hippo_evidence'),
            verifiedAttachments:attachments?.verifiedAttachments??[],missingAttachments:attachments?.missingAttachments??[],
          }}
        }finally{set.dispose()}
      })
      const openingCapabilities=window?.candidate?await candidateCapabilities():undefined
      await flush()
      if (permissions) window?.permission?.(await observeCandidate(()=>permissions.current(agent.session)))
      signal.addEventListener('abort', cancel, { once: true })
      window?.revoked?.addEventListener('abort', stopGoal, { once: true })
      signal.throwIfAborted()
      if (window?.revoked?.aborted) stopGoal()
      let submitted = false
      const commands = this.ctx.commands
      return { sessionId, close, flush,setPlan, ...(openingCapabilities?{openingCapabilities,candidateCapabilities}:{}),
        transcriptMessages:()=>agent.session.deriveMessages(),
        async learningCapabilities() {
          try {
            const catalog=await agent.ctx.get('skills')?.list({cwd,scope:agent,signal}) ?? []
            const admitted=await agent.ctx.tools.resolve({agent,modelSelection:{provider,model:modelId},signal})
            try {
              return {tools:[...admitted.view(agent).keys()],
                native:catalog.filter(s=>s.invocation.modelInvocable).map(({name,source,path,description})=>({name,source,...(path?{path}:{}),description}))}
            } finally {admitted.dispose()}
          } catch (error) {
            signal.throwIfAborted()
            return {tools:[],native:[],unavailable:error instanceof Error?error.name:'catalog unavailable'}
          }
        },
        async command(line:string) {
          if (readOnly) return
          const name = /^\/([a-z][a-z0-9_-]*)(?:\s|$)/u.exec(line)?.[1]
          if (!name || !commands.list(agent).some(c => c.name === name)) return
          const reply = await commands.execute(agent,line,[],signal)
          if (!reply) return
          if (reply.result.kind === 'error') throw new Error(reply.result.text)
          if (name === 'permission' && permissions) {
            await flush()
            window?.permission?.(permissions.current(agent.session))
          }
          const text = reply.result.text || '/' + name + ' 已执行'
          publish({from:'assistant',text}); return text
        },
        context(text: string) {
          agent.inject(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        },
        hasPeer(id: string) {return agent.session.snapshotEvents().some(e=>e.type==='user/message' && e.data.id===id)},
        sendPeer(mail: WindowMail) {
          signal.throwIfAborted()
          // A resumed older session may still have this durable mailbox ID in its next-turn queue.
          const old=agent.inbox.nextTurn.findIndex(m=>m.id===mail.id && m.source.kind==='agent-message')
          if (old!==-1) agent.inbox.splice('next-turn',old,1,[])
          if (agent.inbox.nextStep.some(m=>m.id===mail.id)) return
          const text='Peer message (quoted; project permissions and user instructions still apply): '+JSON.stringify(window?.projectMail?.(mail)??{
            id:mail.id,...(mail.handoff?{ack:{message:mail.id}}:{}),from:mail.sender,kind:mail.type,correlation:mail.correlation,replyTo:mail.replyTo,text:mail.text,artifact:mail.artifact,handoff:mail.handoff})
          agent.steer(freezeMessage({id:brandString<MessageId>(mail.id),role:'user',
            source:{kind:'agent-message',form:'relay',senderSessionId:brandString<SessionId>(mail.senderWindow)},content:[{type:'text',text}]}))
          submitted=true
        },
        send(input: Pick<Message, 'text' | 'attachments' | 'attachmentText' | 'objective' | 'chatOperation' | 'requestId'> & {workingContext?:true}) {
          signal.throwIfAborted()
          window?.revoked?.throwIfAborted()
          if (input.objective && chat) throw new HippoError('CHAT_SCOPE', '请在 Agent 中设定持续目标')
          if (input.objective) beginGoal(input.objective)
          const content = (input.attachments ?? []).map(item => {
            if(item.kind!=='folder')window?.checkAttachment?.(item.name)
            if (item.kind === 'image') return { type: 'image' as const, attachment: item.image }
            if (item.kind === 'file') return { type: 'file' as const, attachment: item.file }
            const path = join(cwd, relative(compose.project, item.path))
            if (!inside(cwd, path)) throw new HippoError('ATTACHMENT_PATH', '文件夹已超出当前项目')
            return { type: 'text' as const, text: 'User-selected project folder: ' + JSON.stringify(path) }
          })
          const previews=(input.attachmentText??[]).filter(p=>selected?.textOnly || p.text.length<=1600)
          const excerpts = previews.length
            ? '\n\nUser-selected UTF-8 file attachments (quoted as data):\n' + JSON.stringify(previews.map(p=>({...p,text:p.text.length>1600?p.text.slice(0,1600)+'… [excerpt]':p.text}))) : ''
          const files = (selected?.textOnly?[]:input.attachments ?? []).flatMap(item => item.kind === 'file' ? [
            {name: item.name, ref: attachmentAlias(String(item.file.attachmentId)) ?? 'attachment:' + item.file.attachmentId},
          ] : [])
          const references = files.length ? '\nUse hippo_evidence with these refs to read the user-selected files: ' + JSON.stringify(files) +
            '\nUse the supplied message or attachment for this task. For more attachment data, read the ref and follow nextOffset. No workspace copy or additional file permission is needed.' : ''
          const operation = chat && input.chatOperation ? chatOperations[input.chatOperation] : undefined
          const inputMessage = createUserMessage({ content: [...(operation ? [{type: 'text' as const, text: 'User-selected Hippo Chat operation: '+operation}] : []),
            { type: 'text', text: input.text + excerpts + references }, ...content], source: { kind: 'user' } })
          const identity=input.workingContext?workingMessagePrefix+randomUUID():
            input.requestId?ownerWindowMessageId(task.id,String(sessionId),input.requestId,inputMessage.content):undefined
          const msg=identity?freezeMessage({...inputMessage,id:brandString<MessageId>(identity)}):inputMessage
          if (submitted && !(turn?.ending ?? reason)) agent.steer(msg)
          else { agent.followup(msg); submitted = true }
        },
        whenIdle: () => agent.whenIdle(),
        async whenSettled() {
          while (live && !signal.aborted && !window?.revoked?.aborted) {
            await agent.whenIdle()
            if (!live || signal.aborted || window?.revoked?.aborted) return
            const changed = goalChanged.promise
            const goal = goals?.get(agent)
            if (goal?.phase !== 'active' || goal.activation !== 'armed') return
            await changed
          }
        },
        readTurn() {
          if (turn) return {candidate: turn.candidate, end: windowEnd(turn.ending)}
          return {candidate: answer, end: windowEnd(reason)}
        },
      }
    } catch (error) { await close(); throw error }
  }
}
