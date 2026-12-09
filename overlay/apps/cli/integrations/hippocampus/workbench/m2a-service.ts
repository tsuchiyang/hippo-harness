import { composerAttachments, type ComposerAttachment, type ComposerInputs } from './composer-input.ts'
import { hasSecrets } from './composition-files.ts'
import { amendmentImpact } from './amendment-impact.ts'
import { clientId, digestOf, markdownLimit, revisionNumber } from './markdown-handoffs.ts'
import type { HandoffAuthority, HandoffBinding, HandoffReceipt, HandoffSpec } from './handoff-intents.ts'
import type { DesktopSettings } from './desktop-settings.ts'
import { effectiveModelPrice, type ModelPrice } from './model-price.ts'
import { HippoError, string, taskId, type Store, type Task } from './state.ts'

type Body=Record<string,unknown>
type Dispatch=(body:Body,signal?:AbortSignal,binding?:HandoffBinding)=>Promise<unknown>
const disconnected={connected:false,state:'file-only',reason:'尚未连接外部对话适配器，可导入 Markdown 并导出回执。'}
type FixedInput=Exclude<ComposerAttachment,{kind:'folder'}>
const inputId=(a:FixedInput)=>(a.kind==='image'?a.image:a.file).attachmentId
const limit=(...v:(number|undefined|null)[])=>{const actual=v.filter((x):x is number=>x!=null);return actual.length?Math.min(...actual):null}

/** These actions are addressed through the current authenticated workspace's Workbench. */
export class ChatHandoffs {
  constructor(private readonly store:Store,private readonly inputs:ComposerInputs|undefined,
    private readonly desktop:DesktopSettings|undefined,private readonly modelPrice:(id:string)=>Promise<ModelPrice|undefined>,
    private readonly dispatch:Dispatch){}
  get space(){return this.store.workspacePolicy?.id??'legacy'}
  private get files(){if(!this.inputs)throw new HippoError('ATTACHMENT_INVALID','当前宿主没有接入工作区附件库');return this.inputs}
  private get intents(){return this.store.delegations!.handoffs}
  binding(body:Body){
    const {id}=this.store.handoffs.origin(body.originId)
    return this.intents.fromOrigin(id,clientId(body.intentId,'执行编号'))
  }
  /** Only the bound Chat window supplies origin, triggering user message and cancellation. */
  async prepareFromChat(origin:string, markdown:string, callId:string, signal:AbortSignal) {
    this.writable(); signal.throwIfAborted()
    const task=this.store.handoffs.origin(origin).task
    const message=task?.messages.findLast(m=>m.from==='user'&&m.delivery==='sent')
    if (!task || !message?.requestId || !callId) throw new HippoError('HANDOFF_SOURCE','交接缺少当前会话输入')
    // Reoffering an unchanged brief after approval addresses its original immutable revision.
    const saveId='chat-'+digestOf(JSON.stringify([origin,digestOf(markdown)]))
    const doc=await this.store.handoffs.save({originId:origin,requestId:saveId,sourceName:'Chat 任务文稿.md',text:markdown},this.files)
    signal.throwIfAborted()
    const select={originId:origin,artifactId:doc.artifactId,revision:doc.revision}
    const policy=this.store.handoffs.policy(origin)
    if (!policy.enabled) return JSON.stringify({...select,state:'needs-authorization',title:doc.title})
    const binding=await this.ready(select,true,signal)
    let receipt=this.intents.receipt(binding)
    if (!binding.taskId && binding.spec.target===this.space) {
      const material=await this.material(binding.key)
      receipt=await this.receive(binding.key,material.file,undefined,material.inputs)
    } else if (!binding.taskId) this.onReady?.()
    return JSON.stringify({...select,intentId:receipt.intentId,target:receipt.target,taskId:receipt.taskId,state:receipt.state})
  }
  onReady?:()=>void
  private writable(){
    if(this.store.workspaceState&&this.store.workspaceState!=='active')throw new HippoError('WORKSPACE_INACTIVE','请先恢复此工作区')
  }
  async accept(body:Body,crossWorkspace=false,grant?:string,signal?:AbortSignal){
    this.writable()
    const {id,task}=this.store.handoffs.origin(body.originId)
    const v=await this.store.handoffs.read(body,this.files)
    const target=body.target==null?this.space:clientId(body.target,'目标工作区')
    if(target!==this.space&&!crossWorkspace)throw new HippoError('HANDOFF_ROUTE','请从桌面工作区选择目标')
    if(target!==this.space&&hasSecrets(v.text))throw new HippoError('HANDOFF_SECRET','文档含有疑似凭据，请编辑后再跨工作区交接')
    const modelId=string(body.modelId??task?.compose?.modelId,'执行模型',300)
    const defaultEffort=this.desktop?.read().options.reasoningEfforts?.[modelId]??null
    const effort=body.reasoningEffort===undefined?(task?.compose?.modelId===modelId&&task.compose.reasoningEffort!==undefined?task.compose.reasoningEffort:defaultEffort):
      body.reasoningEffort==null?null:string(body.reasoningEffort,'推理等级',64)
    const spec:HandoffSpec={origin:id,intentId:clientId(body.intentId,'执行编号'),artifactId:v.artifactId,revision:v.revision,digest:v.digest,target,modelId,effort,
      project:this.store.workspacePolicy&&target===this.space?this.store.workspacePolicy.project:String(body.project??(target===this.space?task?.compose?.project??'':'')),
      peerId:body.peerId==null?null:clientId(body.peerId,'执行成员'),...(v.inputs?.length?{inputs:v.inputs.map(inputId)}:{})}
    if(spec.project.length>4096)throw new HippoError('PROJECT_PATH','项目路径过长')
    const old=this.intents.list(id).find(r=>r.intentId===spec.intentId)
    if(old)return this.intents.accept(v,spec,this.binding(body).authority)
    const opts=this.desktop?.read().options,policy=this.store.workspacePolicy
    const requests=limit(task?.compose?.limits?.requests,task?.runtime?.limits.requests,opts?.requests||null,policy?.requests)
    const usd=limit(task?.compose?.limits?.usd,task?.runtime?.limits.usd,opts?.usd)
    const nano=limit(usd==null?null:Math.floor(usd*1e9),policy?.nano)
    const permissionPreset=task?.runtime?.permissionPreset??task?.compose?.permissionPreset??task?.compose?.defaultPermissionPreset
    const price=effectiveModelPrice(await this.modelPrice(modelId),opts?.prices?.[modelId])
    const authority:HandoffAuthority={requests,nano,readOnly:policy?.permission==='read'||Boolean(task?.runtime?.plan)||/^(?:plan|read[-_ ]?only)$/i.test(permissionPreset??''),...(task?{agent:task.agentId}:{}),...(price?{price}:{}),
      ...(policy?{policy}:{}),...(permissionPreset?{permissionPreset}:{})}
    this.writable()
    signal?.throwIfAborted()
    if(grant&&this.store.handoffs.policy(id).grantId!==grant)throw new HippoError('HANDOFF_POLICY','来源的自动交接授权已撤销')
    if(grant)authority.readyGrant=grant
    return this.intents.accept(v,spec,authority)
  }
  async ready(body:Body,crossWorkspace=false,signal?:AbortSignal){
    const {id}=this.store.handoffs.origin(body.originId),policy=this.store.handoffs.policy(id)
    if(!policy.enabled)throw new HippoError('HANDOFF_POLICY','此来源尚未授权就绪交接')
    const revision=revisionNumber(body.revision),artifact=clientId(body.artifactId,'文档')
    return this.accept({...policy,originId:id,revision,artifactId:artifact,intentId:'ready-'+digestOf(JSON.stringify([policy.grantId,artifact,revision]))},crossWorkspace,policy.grantId,signal)
  }
  private setPolicy(body:Body){
    this.writable()
    if(body.enabled!==true||body.reasoningEffort!==undefined)return this.store.handoffs.setPolicy(body,this.space)
    const {task}=this.store.handoffs.origin(body.originId)
    const model=string(body.modelId??task?.compose?.modelId,'模型',300)
    const saved=this.desktop?.read().options.reasoningEfforts?.[model]??null
    const reasoningEffort=task?.compose?.modelId===model&&task.compose.reasoningEffort!==undefined?task.compose.reasoningEffort:saved
    return this.store.handoffs.setPolicy({...body,reasoningEffort},this.space)
  }
  async material(key:string,amend?:Body){
    const b=this.intents.byKey(key)
    if(!b||b.source!==this.space)throw new HippoError('HANDOFF_SCOPE','原文不属于当前工作区')
    this.writable()
    if (!amend && !b.taskId && b.authority.readyGrant && this.store.handoffs.policy(b.spec.origin).grantId!==b.authority.readyGrant) throw new HippoError('HANDOFF_POLICY','来源的自动交接授权已撤销')
    const revision=await this.store.handoffs.read({originId:b.spec.origin,artifactId:amend?.artifactId??b.spec.artifactId,revision:amend?.revision??b.spec.revision},this.files)
    if(!amend&&b.spec.digest!==revision.digest)throw new HippoError('MARKDOWN_DIGEST','执行请求绑定的摘要发生变化')
    if(b.spec.target!==this.space&&hasSecrets(revision.text))throw new HippoError('HANDOFF_SECRET','跨工作区文档含有疑似凭据')
    let amendment:ReturnType<typeof this.intents.amendment>|undefined
    if(amend){
      const request=clientId(amend.requestId,'修订请求'),receipt=this.intents.receipt(b)
      const previous=receipt.amendments.findLast(a=>a.delivery==='delivered' && a.requestId!==request)??b.spec
      const before=await this.store.handoffs.read({originId:b.spec.origin,artifactId:previous.artifactId,revision:previous.revision},this.files)
      const sameInputs=JSON.stringify(before.inputs.map(inputId))===JSON.stringify(revision.inputs.map(inputId))
      amendment=this.intents.amendment(b,request,revision,amendmentImpact(before,revision,receipt.outputs,sameInputs))
    }
    return {file:{kind:'file',name:revision.file.name,file:revision.file},inputs:revision.inputs??[],text:revision.text,
      requestId:amendment?.requestId??'m2a-run-'+key,digest:revision.digest,amendment}
  }
  async receive(key:string,file:unknown,amend?:{requestId:string;digest:string;original:string},inputs:unknown=[]){
    const b=this.intents.byKey(key)
    if(!b||b.spec.target!==this.space)throw new HippoError('HANDOFF_SCOPE','任务目标不属于当前工作区')
    const expected=amend?this.intents.validateAmendment(b,amend.requestId,amend.original,amend.digest):b.spec.inputs??[]
    const requestId=amend?.requestId??'m2a-run-'+key
    const existing=this.store.request(requestId)
    if(existing){
      if(existing.compose?.handoffKey!==key)throw new HippoError('HANDOFF_CONFLICT','请求已属于其他任务')
      this.intents.observe(existing)
      return this.intents.receipt(b)
    }
    this.writable()
    if(this.intents.cancelled(key))throw new HippoError('HANDOFF_CANCELLED','这次交接已撤回')
    const [doc]=composerAttachments([file])
    if(doc?.kind!=='file'||doc.file.attachmentId!=='sha256:'+(amend?.digest??b.spec.digest))throw new HippoError('MARKDOWN_DIGEST','收到的附件不是选中的版本')
    const dependencies=composerAttachments(inputs)
    if(dependencies.length!==expected.length||dependencies.some((a,i)=>a.kind==='folder'||inputId(a)!==expected[i]))throw new HippoError('HANDOFF_INPUT','收到的输入与所选文档修订不符')
    const text=await this.files.markdown(doc.file,markdownLimit)
    const impact=amend?this.intents.receipt(b).amendments.find(a=>a.requestId===amend.original)?.impact:undefined
    if(impact?.unchanged)return this.intents.receipt(b)
    const instructions=impact?'按本次修订调整原任务。先核对已有结果和回执。核实仍有效的部分可以直接沿用。仅重做受影响或有证据表明失效的工作。修订影响（引用数据） '+JSON.stringify(impact)+'\n\n':''
    const full=instructions+text
    const prompt=full.length<=12000?full:instructions.slice(0,3500)+'请用 hippo_evidence 分段读取选定的完整 Markdown，引用为 attachment:'+doc.file.attachmentId
    const retained=impact?Object.fromEntries(this.intents.receipt(b).outputs.filter(item=>impact.retainedOutputs.includes(item.name)).map(item=>[item.name,item.ref.slice(7)])):undefined
    const task=await this.dispatch({op:'compose.submit',prompt,modelId:b.spec.modelId,reasoningEffort:b.spec.effort,
      project:this.store.workspacePolicy?.project??b.spec.project,requestId,attachments:[doc,...dependencies],...(b.spec.peerId?{peerId:b.spec.peerId}:{}),
      ...(amend?{parentId:b.taskId}:{}),...(b.authority.nano!=null&&!amend?{usdLimit:b.authority.nano/1e9}:{}),
      ...(b.authority.requests!=null&&!amend?{requestLimit:b.authority.requests}:{})},undefined,retained?{...b,retainedOutputs:retained}:b) as Task
    this.intents.observe(task)
    return this.intents.receipt(b)
  }
  async control(key:string,op:'cancel'|'resume'){
    const b=this.intents.byKey(key)
    if(!b||b.spec.target!==this.space||!b.taskId)throw new HippoError('HANDOFF_SCOPE','目标任务尚未接收这份交接')
    const t=this.store.task(taskId(b.taskId))
    if(t.compose?.handoffKey!==key)throw new HippoError('HANDOFF_SCOPE','目标任务不匹配')
    if(op==='resume')this.writable()
    const row=await this.dispatch({op:op==='cancel'?'task.cancel':'task.retry',taskId:t.id,requestId:'resume-'+key.slice(0,40)}) as Task
    this.intents.observe(row)
    return this.intents.receipt(b)
  }
  private exportReceipt(r:HandoffReceipt){
    const outputs=r.outputs.map(o=>'- '+o.name+' ('+o.ref+')')
    const lines=['# Agent 执行回执','','任务 '+(r.taskId??'尚未创建'),'会话 '+(r.runId??'尚未开始'),
      'Markdown v'+r.revision+' · SHA-256 '+r.digest,'状态 '+r.state,...(r.verification?['核验 '+r.verification]:[]),'',r.summary,...(r.partial?[r.partial]:[]),...outputs,
      ...r.remaining.map(text=>'- 待完成 '+(hasSecrets(text)?'请在目标工作区查看':text)),
      ...r.unresolved.map(id=>'- 待核操作 '+id),
      ...r.amendments.map(a=>'- 修订 v'+a.revision+' · '+a.delivery+' · 采用情况待确认'),
      '','Hippo 执行侧模型请求 '+r.usage.requests+' 次','按已观测用量估算 '+r.usage.knownNano+' 纳美元，预留 '+r.usage.heldNano+' 纳美元，未定 '+r.usage.unknown+' 次。',
      ...(r.originId.startsWith('external-')?['外部对话费用由其服务记录。']:[])]
    return {name:'agent-receipt.md',markdown:lines.join('\n')}
  }
  async supervise(body:Body){
    if(body.op==='host.m2a-accept')return this.accept(body,true)
    if(body.op==='host.m2a-ready')return this.ready(body,true)
    if(body.op==='host.m2a-policy')return this.setPolicy(body)
    if(body.op==='host.m2a-bound')return this.binding(body)
    const key=string(body.key,'交接编号',80)
    if(body.op==='host.m2a-material')return this.material(key,body.amend as Body|undefined)
    if(body.op==='host.m2a-input'){
      const material=await this.material(key,body.amend as Body|undefined)
      const input=material.inputs.find(a=>inputId(a)===body.digest)
      if(!input)throw new HippoError('HANDOFF_INPUT','这项输入没有绑定到所选文档')
      const check=()=>this.store.trust.assert({category:'artifact',action:'read',risk:'read',path:input.name})
      check()
      const data=await this.files.transfer(input)
      check()
      this.intents.assertDeliverable(key)
      if(input.kind==='file'&&hasSecrets(data.bytes.toString('utf8')))throw new HippoError('HANDOFF_SECRET','跨工作区输入可能含有凭据，请检查所选文件')
      return {name:data.name,mediaType:data.mediaType,data:data.bytes.toString('base64')}
    }
    if(body.op==='host.m2a-receive')return this.receive(key,body.file,body.amend as Parameters<ChatHandoffs['receive']>[2],body.inputs)
    if(body.op==='host.m2a-control'&&(body.action==='cancel'||body.action==='resume'))return this.control(key,body.action)
    throw new HippoError('HANDOFF_OPERATION','无效的宿主交接操作')
  }
  async action(body:Body){
    switch(body.op){
      case 'm2a.origins': return this.store.handoffs.origins()
      case 'm2a.targets':return {current:this.space,spaces:[{id:this.space,name:this.space==='legacy'?'主工作台':'当前工作区'}]}
      case 'm2a.save':this.writable();return this.store.handoffs.save(body,this.files)
      case 'm2a.read':return this.store.handoffs.read(body,this.files)
      case 'm2a.decision':this.writable();return this.store.handoffs.decide(body)
      case 'm2a.list':{
        const {id}=this.store.handoffs.origin(body.originId)
        return {originId:id,artifacts:this.store.handoffs.revisions(id),decisions:this.store.handoffs.decisions(id),dispatches:this.intents.list(id),policy:this.store.handoffs.policy(id),adapter:disconnected}
      }
      case 'm2a.export':{
        if(body.intentId)return this.exportReceipt(this.intents.receipt(this.binding(body)))
        const doc=await this.store.handoffs.read(body,this.files)
        if(hasSecrets(doc.text))throw new HippoError('HANDOFF_SECRET','选中的 Markdown 可能包含凭据，请检查原文后导出')
        return {name:'handoff-v'+doc.revision+'.md',markdown:doc.text}
      }
      case 'm2a.dispatch':{
        const b=await this.accept(body)
        if(b.taskId)return this.intents.receipt(b)
        const material=await this.material(b.key)
        return this.receive(b.key,material.file,undefined,material.inputs)
      }
      case 'm2a.policy':return this.setPolicy(body)
      case 'm2a.redeliver':{const b=this.binding(body);if(b.taskId||this.intents.cancelled(b.key))return this.intents.receipt(b);const m=await this.material(b.key);return this.receive(b.key,m.file,undefined,m.inputs)}
      case 'm2a.ready':{const b=await this.ready(body);if(b.taskId)return this.intents.receipt(b);const m=await this.material(b.key);return this.receive(b.key,m.file,undefined,m.inputs)}
      case 'm2a.cancel':case 'm2a.resume':return this.control(this.binding(body).key,body.op==='m2a.cancel'?'cancel':'resume')
      case 'm2a.amend':{
        const b=this.binding(body)
        if(!b.taskId)throw new HippoError('HANDOFF_PENDING','请等待目标任务接收原版本')
        const material=await this.material(b.key,body)
        const {original,delivered}=material.amendment!
        if(!delivered)await this.receive(b.key,material.file,{requestId:material.requestId,digest:material.digest,original},material.inputs)
        return this.intents.amended(b,original)
      }
      default:throw new HippoError('HANDOFF_OPERATION','未知的交接操作')
    }
  }
}
