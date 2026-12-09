import { InteractionInbox } from './agent-interactions.ts'
import type { ComposerInputs } from './composer-input.ts'
import type { WindowRequest } from './execution-window.ts'
import type { ProjectAgent, WindowOptions } from './project-agent.ts'
import { ProjectTools } from './project-tools.ts'
import type { BindExecutionWindows } from './service.ts'
import {canonical} from './tool-contract.ts'
import {digest} from './continuity.ts'
import {saveTranscript} from './window-request.ts'
import {verifyWindowAttachments} from './project-run.ts'

/** One task binding and one interaction inbox serve the main session and its assigned workers. */
export function bindDshWindows(agent: ProjectAgent, inputs?: ComposerInputs): BindExecutionWindows {
  return ({store, library, operations, taskId, cwd, home, windowBytes, desktop, peers,writer,chatHandoff,catalogModel}) => {
    const inbox = new InteractionInbox(store, taskId)
    const verifyCandidateAttachments = (signal:AbortSignal) => verifyWindowAttachments(store,taskId,inputs,signal)
    return {
      verifyCandidateAttachments,
      defaultPreset: () => agent.defaultPreset(),
      inspectSession:id=>agent.inspectSession(id),
      peerConsumed: (window, id) => agent.peerConsumed(window, id),
      answerInteraction: (id, body) => inbox.answer(id, body),
      async open(request: WindowRequest, publish) {
        const {identity, current, revoked} = request
        const {actor, windowId} = identity
        const task = store.task(taskId)
        if (identity.taskId !== task.id || identity.agentId !== task.agentId) throw Error('窗口与任务所有者不一致')
        const composition = task.compose!
        const model = request.model ?? composition.modelId
        const price = desktop?.prices?.[model]
        const effort = composition.modelId === model && composition.reasoningEffort !== undefined
          ? composition.reasoningEffort : desktop?.reasoningEfforts?.[model]
        const main = actor === 'main'
        const peerH2 = Boolean(main && peers && composition.requestBinding === 'h2')
        const tools = new ProjectTools(store, library, operations, taskId, request.cwd, home, windowId, actor,
          request, revoked, windowBytes, desktop?.prices, peers,writer,inputs,request.context)
        const options: WindowOptions = {
          ...(request.context?{context:request.context,...(main?{candidate:{
            generation:identity.generation,trustDigest:()=>digest(canonical(store.trust.restrictions())),verifyCandidateAttachments,
            ...(price?.context===undefined?{}:{capacity:price.context}),
            ...(catalogModel?.id===model&&catalogModel.protocol?{protocol:catalogModel.protocol}:{}),
            ...(catalogModel?.id===model&&typeof catalogModel.capabilities?.images==='boolean'
              ?{media:catalogModel.capabilities.images?['text','image']:['text']}:{}),
          }}:{})}:{}),
          binding: composition.windowBinding ?? 'legacy', requestH2: composition.requestBinding==='h2',
          ...(store.workspacePolicy?.experimentArm ? {experimentArm:store.workspacePolicy.experimentArm} : {}),
          id: windowId, resume: request.resume, reader: !main, writer: request.cwd !== cwd,
          checkAttachment:name=>store.trust.assert({category:'artifact',action:'read',risk:'read',path:name}),
          model, ...(effort ? {reasoningEffort: effort} : {}), ...(price?.maxOutput===undefined ? {} : {maxOutput: price.maxOutput}),
          ...(peers ? {peerAccess: store.peer(task.agentId).access} : {}), ...(request.received ? {peerReceived: request.received} : {}),
          admitChild: (child,depth)=>{
            const blockers=tools.rotationSnapshot().blockers
            if(blockers.workspaceMutationUnknown)
              throw new Error('请先核对原工作区操作，再启动子代理')
            const r=store.resources,w=store.workspacePolicy
            if(r&&w){const id='subagent/'+child.session.id
              if(!r.acquire('subagent',id,w.id,task.id,child.session.id,2)){r.release(id);throw Error('原生子代理并发已满')}
              try{store.commit('subagent.admitted',child.session.id,s=>store.creation(s,id,task.id,'subagent',depth+(s.peers?.find(p=>p.id===task.agentId)?.origin?.depth??0)),task.id)}
              catch(e){r.release(id);throw e}
              child.ctx.effect(()=>()=>r.release(id))
            }
          },
          ...(main && !peers && !composition.strategy && !store.workspacePolicy ? {permission(preset: string) {
            if (current() && store.task(taskId).runtime?.permissionPreset !== preset) {
              store.change(taskId, 'permission.selected', 'DSH 已切换权限', rt => { rt.permissionPreset = preset })
            }else if(!current())request.selectedPermission?.(preset)
          }} : {}),
          revoked,
          ...(main && !task.childId && composition.branch ? {branch: composition.branch.anchor} : {}),
          ...(main ? {objective(status) {
            if (!current() || JSON.stringify(store.task(taskId).runtime?.objective) === JSON.stringify(status)) return
            store.change(taskId, 'objective.changed', 'DSH 已更新持续目标', runtime => {
              if (status) runtime.objective = status
              else delete runtime.objective
            })
          }} : {}),
          mode: request.mode, ...(request.projectMail?{projectMail:request.projectMail}:{}),
          admitsChildren: () => main && current() && (!store.workspacePolicy?.experimentArm || store.workspacePolicy.experimentArm==='B') && store.task(taskId).runtime?.team === true,
          memory: {
            task: taskId, generation: request.contextGeneration, ...(request.handoff ? {handoff: request.handoff} : {}),
            ...(peerH2 ? {consumeUnsentPeerStep:(turn:number,step:number)=>tools.consumeUnsentPeerStep(turn,step)} : {}),
            ...(main && (desktop?.autoRotate !== false || peerH2) ? {
              admitRequest: (query, session, cause) => {
                if (peerH2 && session.id === windowId && !cause) tools.capturePeerInput(query)
                if (desktop?.autoRotate === false) return
                try {tools.admit(query, session, request.rotate, cause === 'context-overflow')}
                catch (error) {
                  if(composition.requestBinding==='h2')tools.capacityRefusal(identity,error)
                  throw error
                }
              },
            } : {}),
          },
          ...(composition.toolBinding==='h3'||task.runtime?.toolOperations?.length?{bindTools:(scope,agent,child)=>tools.bind(scope,agent,identity.generation,child)}:{}),
          install(scope) {
            const handoff=tools.install(scope, desktop?.learning !== false, main && chatHandoff ? (markdown,call,signal)=>{
              if (!current()) throw Error('当前会话已失去执行权')
              return chatHandoff(markdown,call,AbortSignal.any([revoked,signal]))
            } : undefined)
            if (composition.surface !== 'chat' && !composition.handoffReadOnly) inbox.attach(scope, actor, windowId, revoked)
            return handoff
          },
          ...(composition.requestBinding==='h2'?{nativeRequest:(describe:import('./request-admission.ts').DescribeRequest)=>
            (chat,signal,sessionId,endpoint,protocol)=>tools.openRequest(chat,signal,sessionId,{identity,describe,effort:effort??chat.reasoning_effort??null},endpoint,protocol)}:{}),
          exchange: (complete,describe) => tools.exchange(complete,composition.requestBinding==='h2' ? {identity,describe,effort:effort??null} : undefined),
          result: (call, text, failed) => tools.result(call, text, failed),
        }
        const native = await agent.open(task, request.cwd, request.signal, publish, options)
        let closing: Promise<void> | undefined
        return {
          rotationSnapshot:()=>tools.rotationSnapshot(),
          ...(native.openingCapabilities&&native.candidateCapabilities
            ?{openingCapabilities:native.openingCapabilities,candidateCapabilities:native.candidateCapabilities}:{}),
          saveTranscript:()=>saveTranscript(home,taskId,windowId,{messages:native.transcriptMessages()}),
          send: native.send, context: native.context, command: native.command, setPlan: native.setPlan,
          learningCapabilities: native.learningCapabilities, hasPeer: native.hasPeer, sendPeer: native.sendPeer,
          whenIdle: native.whenIdle, whenSettled: native.whenSettled, flush: native.flush, close: () => closing ??= native.close(),
          result() {
            const row = store.task(taskId)
            return {
              ...native.readTurn(), identity: {...identity}, sessionRef: String(native.sessionId),
              cancelled: request.signal.aborted,
              toolJobRefs: row.runtime!.jobs.filter(job => job.window === windowId && job.actor === actor).map(job => job.id),
              consumedMessageIds: row.messages.flatMap(message => message.window === windowId && message.mailId ? [message.mailId] : []),
            }
          },
        }
      },
    }
  }
}
