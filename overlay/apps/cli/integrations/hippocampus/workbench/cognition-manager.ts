/** Resolve desktop cognitive operations against the same project/member identity used in execution. */
import {cognitiveScope,currentEnvironment} from './cognitive-desktop.ts'
import {runtimeContext} from './runtime-context.ts'
import {executionDirectory} from './peer-workspace.ts'
import {plainDirectory} from './composition-files.ts'
import {HippoError,agentId,object,string,taskId,verbatimString,type Store,type Task} from './state.ts'
import type {ExperienceLibrary} from './experience.ts'
import type {Config} from './service.ts'
import type {GenerateOptions} from '@deepseek-ai/dsh-llm'
import {PersonalMemory} from './cognition-personal.ts'
import {continuityCapsule,decodeReference,localReferences,matchReferences,previousModel,recoveryContext,reference,selectWorkflow,workflowAdvice,type Reference} from './cognition-context.ts'
import {terms,type CapabilityContext} from './experience-state.ts'
import {digest,safeText} from './continuity.ts'
import {visibleMail} from './cognitive-projection.ts'
import {workingContextParts} from './working-context.ts'
import type {ObservationLedger} from './observation-controller.ts'
import {declaredNodeCheck} from './task-direction.ts'
import {nodePatchCheckUsage} from './node-patch-coverage.ts'
export {cognitionAdapter} from './cognition-adapter.ts'

const errors: Record<string,string> = {
  COGNITION_INPUT:'请检查记录内容、检索词和所选记录。',
  COGNITION_CONFLICT:'这份记录已发生变化，请重新打开当前版本。',
  COGNITION_SCOPE:'记录不属于当前项目或成员。',
  COGNITION_READ_ONLY:'此类记录保留原始结果，不能执行该修改。',
  COGNITION_REFUSED:'Runtime 未接受这份记录。请核对来源、内容和作用范围。',
}
const fail=(code:string)=>new HippoError(code,errors[code]??'认知记录暂不可用，请重新读取。')
type Method = ReturnType<ExperienceLibrary['ownerMethods']>[number]
const originalRef=(m:Method)=>m.skill.id===m.row.skill?.id?m.row.cognitive?.result?.method:undefined
const refFor=(m:Method)=>originalRef(m)??`method:${m.task.id}/${m.row.id}/${m.skill.id}`
const etagFor=(m:Method)=>m.row.reviews?.length??0
const genuineOwner=(m:Task['messages'][number])=>m.from==='user'&&!m.senderId&&!m.mailId&&m.delivery!=='rejected'
const ownerText=(body:string,original:string)=>body===original||body.startsWith(original+'\n\nUser-selected UTF-8 file attachments (quoted as data):\n')||
  body.startsWith(original+'\nUse hippo_evidence with these refs to read the user-selected files: ')
function methodRow(m:Method) {
  return {ref:refFor(m),kind:'method',title:m.skill.purpose,version:m.skill.version,etag:etagFor(m),
    state:m.state==='deprecated'?'disabled':m.state,source:m.task.id+'/'+m.row.id}
}
function methodHistory(m:Method,tasks:Task[]) {
  return tasks.flatMap(task=>[...(task.runtime?.priorUses??[]),...(task.runtime?.selected??[])].flatMap(pin=>
    pin.source===m.task.id&&pin.id===m.skill.id&&pin.version===m.skill.version&&pin.used?
    [{kind:'host_read',at:Date.parse(pin.used)/1000,task_id:task.id,...(pin.verifiedBy?{evidence_ref:pin.verifiedBy}:{})}]:[]))
}
function trustHistory(m:Method) {
  return (m.row.reviews??[]).filter(r=>r.id===m.skill.id&&r.version===m.skill.version)
    .map(r=>({kind:r.state,at:Date.parse(r.at)/1000,reason:r.reason,evidence_ref:r.ref}))
}

export class CognitionManager {
  private personal:PersonalMemory
  private catalog?: (signal:AbortSignal,project?:string)=>Promise<{mcp:unknown;skills:unknown;tools?:unknown}>
  private artifacts?: (ref:string,scope:{taskId?:string;project?:string})=>unknown|Promise<unknown>
  constructor(private store:Store,private library:ExperienceLibrary,private config:Pick<Config,'python'|'home'|'cognitiveWheel'>) {this.personal=new PersonalMemory(store,config)}
  bindCatalog(catalog:NonNullable<CognitionManager['catalog']>){this.catalog=catalog}
  bindArtifacts(resolver:NonNullable<CognitionManager['artifacts']>){this.artifacts=resolver}
  private async target(body:Record<string,unknown>) {
    const task=body.taskId?this.store.task(taskId(string(body.taskId,'任务编号'))):undefined
    const member=body.peerId?this.store.peer(agentId(string(body.peerId,'成员'))):task?.compose?.peerId?this.store.peer(task.compose.peerId):undefined
    const workspace=this.store.workspacePolicy
    if(task&&(!task.compose || (task.compose.peerId??null)!==(member?.id??null)))throw fail('COGNITION_SCOPE')
    const known=member?.project||task?.compose?.project||workspace?.project
    if(body.project&&known&&body.project!==known)throw fail('COGNITION_SCOPE')
    const project=known??(body.project?await plainDirectory(string(body.project,'项目目录')):'')
    if(workspace&&project!==workspace.project)throw fail('COGNITION_SCOPE')
    const scope={workspaceId:workspace?.id??'desktop',project,peerId:member?.id??null,member:member?.name??null}
    return {scope,task}
  }
  async dispatch(body:Record<string,unknown>,signal?:AbortSignal):Promise<Record<string,unknown>> {
    const action=String(body.op), {scope,task}=await this.target(body),{project,peerId}=scope
    if(action==='cognition.personal')return this.personal.dispatch(body,task,signal)
    if(action==='cognition.references')return this.references(body,task,project,peerId,signal)
    if(action==='cognition.lifecycle')return this.lifecycle(body,task,project,peerId)
    if(action==='cognition.capabilities')return this.capabilities(task,project,peerId,String(body.query??'').slice(0,300),task?.runtime?.learningContext?.tools??[],signal)
    const tasks=this.store.snapshot().tasks.filter(t=>t.compose?.project===project&&(t.compose?.peerId??null)===peerId)
    if(action==='cognition.scopes'){
      const projects=[...new Set([project,...this.store.snapshot().tasks.filter(t=>(t.compose?.peerId??null)===peerId).map(t=>t.compose?.project)].filter(Boolean))]
      return {scope,projects}
    }
    if(!project&&action==='cognition.list')return {scope,records:[],next:null,runtime:Boolean(this.config.cognitiveWheel)}
    if(!project)throw new HippoError('COGNITION_PROJECT','请先选择项目或已登记的工作区。')
    const methods=this.library.ownerMethods(project,peerId)
    const legacyFailures=new Map(tasks.flatMap(t=>(t.runtime?.learning??[]).flatMap(l=>l.cognitive?.result?.failure?[]:
      (l.assessment?.failures??[]).map(f=>['failure:'+f.ref,{failure:f,task:t,time:l.started}] as const))))
    const ref=body.ref===undefined?undefined:string(body.ref,'记录编号',350),method=methods.find(m=>refFor(m)===ref)
    const call=async(op:string,fields:Record<string,unknown>={})=>{
      if(!this.config.cognitiveWheel)throw new HippoError('COGNITION_RUNTIME','此安装未配置认知 Runtime。')
      const result=await runtimeContext(this.config.python,{action:'cognitive.'+op,scope:cognitiveScope(this.store,project,peerId),
        home:this.config.home,...(ref?{ref}:{}),...fields},signal,this.config.cognitiveWheel)
      if(typeof result.problem==='string')throw fail(result.problem)
      return result
    }
    if(action==='cognition.list'){
      const kind=body.kind??'all',query=body.query??''
      if(typeof query!=='string'||query.length>300||!['all','method','fact','constraint','failure','checkpoint'].includes(String(kind)))throw fail('COGNITION_INPUT')
      const cursor=body.cursor?object(body.cursor):{before:null,local:0}
      if(cursor.local!==null&&(!Number.isSafeInteger(cursor.local)||Number(cursor.local)<0))throw fail('COGNITION_INPUT')
      const result=this.config.cognitiveWheel&&cursor.before!==false?await call('list',{kind,query,before:cursor.before??null}):{records:[],next:null}
      const catalog=new Map(methods.map(m=>[originalRef(m),m]))
      const records:Record<string,unknown>[]=Array.isArray(result.records)?result.records.map(row=>{
        const entry=object(row),match=typeof entry.ref==='string'?catalog.get(entry.ref):undefined
        return match?{...entry,version:match.skill.version,state:methodRow(match).state,etag:String(entry.etag)+'/'+etagFor(match)}:entry
      }):[]
      const local:Record<string,unknown>[]=methods.filter(m=>!originalRef(m)&&['all','method'].includes(String(kind)))
        .filter(m=>(m.skill.purpose+' '+m.skill.id+' '+m.skill.paths.join(' ')).toLowerCase().includes(query.toLowerCase()))
        .sort((a,b)=>b.row.started.localeCompare(a.row.started)).map(methodRow)
      if(kind==='all'||kind==='failure')for(const [ref,{failure:f,time}] of legacyFailures){
        if((f.observed+' '+f.operation+' '+f.avoid).toLowerCase().includes(query.toLowerCase()))local.push({
          ref,kind:'failure',title:f.observed,state:f.repairRef?'rechecked':'saved',version:1,source:f.ref,etag:time})
      }
      const at=Number(cursor.local??0),more=cursor.local!==null&&local.length>at+24
      if(cursor.local!==null)records.push(...local.slice(at,at+24))
      const next=result.next||more?{before:result.next??false,local:more?at+24:null}:null
      const rt=task?.runtime
      return {scope,records,next,runtime:Boolean(this.config.cognitiveWheel),...(rt?{taskProgress:{task:task!.id,title:task!.title,
        state:task!.state,window:rt.windows.at(-1)?.id,reason:rt.windows.at(-1)?.reason,next:rt.loop?.next,
        uses:[...(rt.priorUses??[]),...(rt.selected??[])].filter(pin=>pin.used).map(pin=>{
          const matches=methods.filter(m=>m.task.id===pin.source&&m.skill.id===pin.id&&m.skill.version===pin.version)
          const activation=rt.activations?.find(a=>a.id===pin.id&&a.source===pin.source&&a.version===pin.version)
          const found=matches.length===1?matches[0]:matches.find(m=>m.row.id===activation?.learningId)
          return {title:found?.skill.purpose??pin.id,ref:found?refFor(found):undefined,version:pin.version,at:pin.used,verifiedBy:pin.verifiedBy}
        }),pending:rt.interactions?.map(i=>i.detail),
        unknown:rt.toolOperations?.filter(o=>o.phase==='UNKNOWN').map(o=>({id:o.id,summary:o.name}))}}:{})}
    }
    if(action==='cognition.detail'){
      const old=ref&&legacyFailures.get(ref)
      if(old){const f=old.failure;return {scope,record:{ref,kind:'failure',title:f.observed,text:f.observed,version:1,state:f.repairRef?'rechecked':'saved',
        source:f.ref,readonly:true,conditions:{environment:f.environment},failure:{cause:'unknown',failed_hypothesis:f.assumption,alternatives:f.repair?[f.repair]:[],
        revisit_when:f.avoid,action:f.operation,task_id:old.task.id}},sources:[{source:f.ref},...(f.repairRef?[{source:f.repairRef}]:[])],history:[]}}
      if(method&&!originalRef(method)){
        const skill=method.skill
        return {scope,record:{...methodRow(method),text:skill.purpose,conditions:skill.meta?.preconditions??{},
          method:{steps:skill.procedures,checks:skill.checks,limitations:skill.avoid},series:skill.id},sources:skill.refs.map(source=>({source})),
          history:[...methodHistory(method,tasks),...trustHistory(method)]}
      }
      const result=await call('detail')
      const record=object(result.record)
      return {...result,scope,...(method?{record:{...record,version:method.skill.version,state:methodRow(method).state,etag:String(record.etag)+'/'+etagFor(method)},
        history:[...(Array.isArray(result.history)?result.history:[]),...methodHistory(method,tasks),...trustHistory(method)]}:{})}
    }
    if(action==='cognition.source')return {...await call('source',{evidence:string(body.evidence,'来源编号',160),offset:body.offset??0}),scope}
    if(action==='cognition.assess'){
      if(method&&method.state==='deprecated')return {scope,assessment:{validity:'unknown',applicability:'not_applicable',use_status:'blocked',reason:'owner disabled this method',verification_refs:[]}}
      const cwd=task?executionDirectory(this.config.home,task):project
      const context=task?.state==='working'&&!task.runtime?.learningContext?.unavailable?task.runtime?.learningContext:undefined
      if(method&&!originalRef(method))return {scope,assessment:this.library.inspectOwnerMethod(method,cwd,context)}
      const row=object((await call('detail')).record),keys=Array.isArray(row.environmentKeys)?row.environmentKeys:[]
      const files=keys.filter((k):k is string=>typeof k==='string'&&k.startsWith('file/')).map(k=>k.slice(5))
      const result=await call('assess',{environment:currentEnvironment(cwd,files,context?.tools??[])})
      if(method){
        const assessment=object(result.assessment)
        if(assessment.use_status==='allow_direct' && ['needs-revalidation','superseded'].includes(method.state)){
          return {scope,assessment:{...assessment,use_status:method.state==='superseded'?'reference_only':'revalidate_first',
            reason:method.state==='superseded'?'a newer method revision exists':'workbench trust review requested'}}
        }
      }
      return {...result,scope}
    }
    if(!['cognition.add','cognition.revise','cognition.disable'].includes(action))throw fail('COGNITION_INPUT')
    if(this.store.workspaceState==='archived')throw new HippoError('WORKSPACE_ARCHIVED','请从可编辑的工作区管理认知记录。')
    if(action==='cognition.disable'&&method){
      // The host's existing trust review governs every subsequent selection/read of a host method.
      const selected=methodRow(method)
      if(!originalRef(method)&&body.etag!==selected.etag&&method.state!=='deprecated')throw fail('COGNITION_CONFLICT')
      if(originalRef(method)&&method.state!=='deprecated'){
        const row=object((await call('detail')).record)
        const current=this.library.ownerMethods(project,peerId).find(m=>m.row.id===method.row.id&&m.skill.id===method.skill.id&&m.skill.version===method.skill.version)
        if(!current||body.etag!==String(row.etag)+'/'+etagFor(current)&&current.state!=='deprecated')throw fail('COGNITION_CONFLICT')
      }
      this.library.withdrawVersion(method,'用户在记忆与经验中停用此版本')
      return {scope,ref,state:'disabled',physicalDeletion:false}
    }
    return {...await call(action.slice('cognition.'.length),{requestId:string(body.requestId,'请求编号',80),
      etag:body.etag??null,...(action!=='cognition.disable'?{text:verbatimString(body.text,'记录正文',12000),kind:body.kind,terms:body.terms??[]}:{} )}),scope}
  }

  private async references(body:Record<string,unknown>,task:Task|undefined,project:string,peer:string|null,signal?:AbortSignal){
    const q=String(body.query??'').trim()
    if(q.length>3000)throw fail('COGNITION_INPUT')
    const exact=q.startsWith('@{hippo:')?decodeReference(q):undefined,space=this.store.workspacePolicy?.id??'legacy'
    if(exact&&exact[0]!==space&&!(exact[0]==='personal'&&exact[1]==='memory'))throw fail('COGNITION_SCOPE')
    const actualProject=task?.compose?.project??project
    const scope={space,project:actualProject,peer,...(task?{task,fileRoot:executionDirectory(this.config.home,task)}:{})}
    const rows=await localReferences(this.store,scope,q,exact)
    if(exact?.[1]==='artifact'&&this.artifacts){
      const result=object(await this.artifacts(q,{...(task?{taskId:task.id}:{}),...(actualProject?{project:actualProject}:{})}))
      const item=object(result.item),preview=object(result.preview)
      rows.unshift(reference(space,'artifact',exact[2],exact[3],String(item.name??item.title??'成果'),String(item.source??exact[2]),String(preview.text??item.name??'')))
    }
    if((!exact||['method','memory'].includes(exact[1]))&&actualProject&&exact?.[0]!=='personal'){
      const target={...(task?{taskId:task.id}:{}),project:actualProject,...(peer?{peerId:peer}:{})}
      const result=await this.dispatch({...target,op:exact?'cognition.detail':'cognition.list',...(exact?{ref:exact[2]}:{kind:'all',query:q.slice(0,120)})},signal)
      const records=exact?[result.record]:Array.isArray(result.records)?result.records:[]
      for(const row of records){
        const rec=object(row)
        if(['disabled','archived','superseded'].includes(String(rec.state)))continue
        rows.push(reference(space,rec.kind==='method'?'method':'memory',String(rec.ref),String(rec.version),String(rec.title),String(rec.source),String(rec.text??rec.title)))
      }
    }
    if(!exact||exact[0]==='personal'){
      const personal=await this.personal.recall(task,q,signal,exact?.[2])
      for(const r of personal)rows.push(reference('personal','memory',r.ref,String(r.version),r.text,r.source,r.text))
    }
    if(exact){
      const found=rows.find(r=>r.token===q)
      if(!found)throw fail('COGNITION_SCOPE')
      return {records:[found],ambiguous:false}
    }
    const records=matchReferences(rows,q)
    return {records,ambiguous:records.length>1}
  }
  private lifecycle(body:Record<string,unknown>,task:Task|undefined,project:string,peer:string|null){
    const all=this.library.ownerMethods(project,peer),context=task?.runtime?.learningContext
    if(body.action==='archive'){
      if(this.store.workspaceState==='archived')throw fail('COGNITION_READ_ONLY')
      const record=all.find(m=>refFor(m)===body.ref&&m.skill.version===body.version)
      if(!record)throw fail('COGNITION_SCOPE')
      this.library.archiveVersion(record)
    }else if(body.action&&body.action!=='list')throw fail('COGNITION_INPUT')
    const records=this.library.ownerMethods(project,peer).map(m=>{
      const view=this.library.inspectOwnerMethod(m,task?executionDirectory(this.config.home,task):project,context),recent=m.row.reviews?.findLast(r=>r.id===m.skill.id&&r.version===m.skill.version)
      const state=recent?.archived||m.state==='superseded'?'archived':m.state==='deprecated'?'disabled':m.state==='provisional'?'candidate':
        view.use_status==='allow_direct'?'verified':'stale'
      return {ref:refFor(m),id:m.skill.id,title:m.skill.purpose,version:m.skill.version,state,source:m.task.id+'/'+m.row.id,
        conditions:m.skill.meta?.preconditions??{},dependencies:m.skill.meta?.dependencies??[],checks:m.skill.checks.slice(0,5),
        evidence:m.skill.refs.slice(-4),failures:m.row.assessment?.failures.slice(0,3).map(f=>f.ref)??[],
        lastVerified:m.skill.meta?.lastVerified??null,assessment:view.use_status}
    })
    const proposals=this.store.snapshot().tasks.filter(t=>t.compose?.project===project&&(t.compose.peerId??null)===peer)
      .flatMap(t=>(t.runtime?.learning??[]).flatMap(l=>l.proposal?[{ref:'proposal:'+t.id+'/'+l.id,id:l.proposal.id,title:l.proposal.candidate.purpose,
        version:l.proposal.candidate.version,state:l.proposal.status==='conflict'?'conflicted':'candidate',source:t.id+'/'+l.id,
        conditions:l.proposal.candidate.meta?.preconditions??{},dependencies:[],checks:l.proposal.candidate.checks,
        evidence:[l.proposal.proof],failures:[],lastVerified:null,assessment:'reference_only'}]:[]))
    const seen=new Map<string,string>(),duplicates:{record:string;similar:string}[]=[]
    for(const r of records){
      const key=JSON.stringify([r.title.toLowerCase().trim(),r.checks,r.conditions])
      if(seen.has(key)&&seen.get(key)!==r.id)duplicates.push({record:r.id,similar:seen.get(key)!})
      else seen.set(key,r.id)
    }
    return {records:[...records,...proposals].slice(-90),duplicates:duplicates.slice(0,12)}
  }
  private async capabilities(task:Task|undefined,project:string,peer:string|null,query:string,tools:string[],signal?:AbortSignal){
    const records:{kind:string;title:string;source:string;state:string;detail:string}[]=[]
    const add=(kind:string,title:string,source:string,state:string,detail:string)=>records.push({kind,title:safeText(title,160),source:safeText(source,160),state,detail:safeText(detail,280)})
    const context:CapabilityContext={tools,native:task?.runtime?.learningContext?.native??[]}
    for(const t of tools.slice(0,120))add('tool',t,'DSH tool registry','available','当前任务已加载')
    const words=terms(query)
    const match=(s:string)=>!query||words.some(t=>s.toLowerCase().includes(t))||s.toLowerCase().includes(query.toLowerCase())
    for(const m of this.library.ownerMethods(project,peer).filter(m=>match(m.skill.purpose+' '+m.skill.terms.join(' '))).slice(-10)){
      const a=this.library.inspectOwnerMethod(m,task?executionDirectory(this.config.home,task):project,context)
      if(m.state!=='deprecated'&&m.state!=='superseded')add('method',m.skill.purpose,refFor(m),a.use_status,String(a.reason))
    }
    let discovered=false
    if(this.catalog){
      let inventory
      try{inventory=await this.catalog(signal??new AbortController().signal,project||undefined)}catch(e){signal?.throwIfAborted()}
      if(inventory){
        discovered=true
        const list=(v:unknown):Record<string,unknown>[]=>Array.isArray(v)?v.filter(x=>x&&typeof x==='object'):[]
        for(const s of list(inventory.skills).slice(0,80))add('skill',String(s.name),String(s.source??'DSH skills'),'installed',String(s.description??''))
        for(const m of list((inventory.mcp as {entries?:unknown}|null)?.entries)){
          if(m.state==='connected')add('mcp',String(m.name),String(m.id??m.name),'connected',String(m.toolCount??0)+' 个工具')
        }
        if(!tools.length&&Array.isArray(inventory.tools))for(const item of inventory.tools.slice(0,80)){
          const name=typeof item==='string'?item:item?.name
          if(typeof name==='string')add('tool',name,'DSH registry','registered','会话启动后核对工具权限')
        }
      }
    }
    if(!discovered)for(const n of context.native.slice(0,40))add('skill',n.name,n.source,'installed',n.description??'')
    if(tools.some(n=>['hippo_prepare_handoff','hippo_delegate','subagent','hippo_workspace'].includes(n))){
      add('delegation','已注册的委派入口','DSH tool registry','available','执行前由 Host 检查目标及授权')
      for(const p of (this.store.snapshot().peers??[]).filter(p=>p.project===project&&p.status==='enabled').slice(0,12))
        add('agent',p.name,'workspace/member/'+p.id,'enabled',p.access==='read'?'项目只读成员':'项目草稿成员')
    }
    if(query)records.sort((x,y)=>Number(match(y.title))-Number(match(x.title)))
    const missing=query&&!records.some(r=>match(r.title+' '+r.detail))?['未找到匹配的已授权能力；可先复核现有工具或手动连接需要的服务。']:[]
    return {records:records.slice(0,200),missing,catalogAvailable:discovered}
  }
  assertOutgoingAttachments(id:Task['id'],messages:GenerateOptions['messages']){
    const task=this.store.task(id),names=new Map<string,Set<string>>()
    for(const m of task.messages)for(const a of m.attachments??[]){
      if(a.kind==='folder')continue
      const ref=String(a.kind==='image'?a.image.attachmentId:a.file.attachmentId)
      const known=names.get(ref)??new Set<string>();known.add(a.name);names.set(ref,known)
    }
    for(const message of messages)for(const block of message.content){
      if(block.type!=='file'&&(block.type!=='image'||block.offloaded))continue
      const ref=block.attachment,known=names.get(String(ref.attachmentId))
      const targets=known?.size?[...known]:[ref.name??'']
      for(const path of targets)this.store.trust.assert({category:'artifact',action:'read',risk:'read',path,tree:!path})
    }
  }
  assertPersonalContext(id:Task['id'],context:{userStatedPersonalMemory?:{ref:string}[];references?:Reference[];product:string}){
    for(const r of context.references??[]){
      if(r.kind==='file')this.store.trust.assert({category:'file',action:'read',risk:'read',path:r.id})
      if(r.kind==='artifact'){
        const attachments=this.store.task(id).messages.flatMap(m=>m.attachments??[]).filter(a=>a.kind!=='folder'&&
          (a.kind==='file'?a.file.attachmentId:a.image.attachmentId)===r.id)
        for(const a of attachments)this.store.trust.assert({category:'artifact',action:'read',risk:'read',path:a.name})
      }
    }
    const refs=[...(context.userStatedPersonalMemory??[]).map(r=>r.ref),
      ...(context.references??[]).filter(r=>r.kind==='memory'&&decodeReference(r.token)[0]==='personal').map(r=>r.id)]
    this.personal.assertGrants(this.store.task(id),refs)
  }
  wireScope(id:Task['id'],model:string,messages:GenerateOptions['messages']){
    const task=this.store.task(id)
    const owner=new Set(task.messages.filter(m=>m.from==='user'&&!m.senderId&&!m.mailId&&m.delivery!=='rejected').map(m=>m.text))
    const last=messages.findLastIndex(m=>m.role==='user'&&(!m.source||m.source.kind==='user')&&m.content.some(b=>{
      if(b.type!=='text')return false
      if(owner.has(b.text))return true
      return [...owner].some(t=>ownerText(b.text,t))
    }))
    return {last,goal:task.runtime?.goal,switched:!!previousModel(task,model)}
  }
  currentRelay(id:Task['id'],windowId:string|undefined,m:GenerateOptions['messages'][number]){
    if(!windowId||m.role!=='user'||!m.id||m.source?.kind!=='agent-message')return false
    const t=this.store.task(id),mail=visibleMail(this.store,t,m.id)
    return !!mail&&mail.recipient===t.agentId&&mail.task===id&&mail.targetWindow===windowId&&mail.targetGoal===t.runtime?.goal&&mail.senderWindow===m.source.senderSessionId
  }
  /** Pin the exact large, closed-goal reads present at the opening boundary. Never retain private message content. */
  closedToolProjection(id:Task['id'],messages:GenerateOptions['messages'],tools:string[],window?:string){
    const receipts=new Map<number,{call:string;digest:string;label:string}>()
    if(!tools.includes('hippo_evidence'))return receipts
    const t=this.store.task(id),rt=t.runtime,first=rt?.loop?.contract.firstInput
    if(!rt||!first||t.compose?.surface==='chat'||!rt.loop?.history.some(h=>h.goal<rt.goal&&h.to==='COMPLETED'))return receipts
    const owner=t.messages[first]
    if(!owner||!genuineOwner(owner))return receipts
    const start=messages.findIndex(m=>m.role==='user'&&m.source?.kind==='user'&&m.content.some(b=>b.type==='text'&&ownerText(b.text,owner.text)))
    if(start<0)return receipts
    // The first matching owner turn is conservative for repeated wording. Reopening the same window
    // must not start compacting operations that settled after its goal/window boundary.
    const opened=rt.windows.find(w=>w.id===window)?.start??'',cutoff=opened>owner.time?opened:owner.time
    const calls=new Map((rt.toolOperations??[]).filter(o=>o.actor==='main'&&o.goal<rt.goal&&o.phase==='CONFIRMED'&&o.effect==='read-only'&&
      (!o.ended||o.ended<=cutoff)).flatMap(o=>o.calls.map(c=>[c.callId,o.id] as const)))
    for(const [i,m] of messages.slice(0,start).entries()){
      if(m.role!=='tool')continue
      const job=rt.jobs.find(j=>j.id===calls.get(m.toolCallId)&&j.actor==='main'&&j.end&&j.end<=cutoff&&j.resultDigest)
      if(!job||m.content.some(b=>b.type!=='text'))continue
      const text=m.content.map(b=>b.type==='text'?b.text:'').join('\n')
      if(text.length<600||digest(text)!==job.resultDigest)continue
      // Label the exact bytes already present in this principal's own history. Resolving the
      // opaque label always rechecks live access, including after a restart or revocation.
      const handle=this.store.handles.issue(t.id,t.agentId,{kind:'J',id:job.id,digest:job.resultDigest!})
      receipts.set(i,{call:m.toolCallId,digest:job.resultDigest,label:handle+' earlier read receipt; retrieve if needed.'})
    }
    return receipts
  }
  attachmentAlias(id:Task['id'],attachmentId:string){
    const task=this.store.task(id),sha=attachmentId.replace(/^sha256:/u,'')
    const files=task.messages.filter(m=>genuineOwner(m)&&m.delivery!=='rejected').flatMap(m=>m.attachments??[])
      .filter(a=>a.kind==='file'&&String(a.file.attachmentId)===attachmentId)
    if(!/^[0-9a-f]{64}$/u.test(sha)||!files.length||files.some(a=>!this.store.trust.decision({category:'artifact',action:'read',risk:'read',path:a.name}).allowed))return
    return this.store.handles.issue(id,task.agentId,{kind:'E',id:attachmentId,digest:sha,source:'attachment'})
  }
  async modelNote(id:Task['id'],model:string,tools:string[],text:string[],reader:boolean,child:boolean,windowId?:string,signal?:AbortSignal,handoffStale=false,
    observation?:{ledger:ObservationLedger;requestKey:string}){
    const initial=this.store.task(id),worker=reader&&!child?initial.runtime?.workers.find(w=>w.window===windowId):undefined
    const owner=!reader&&!child,at=owner?initial.messages.findLastIndex(m=>genuineOwner(m)&&text.some(b=>ownerText(b,m.text))):-1
    const recalled=at>=0?await this.forModel(id,model,tools,signal,text,true):undefined
    const context=recalled&&'workflow' in recalled?recalled:undefined
    const canSuggest=(t:Task)=>t.runtime?.loop?.contract.test==='*'&&!t.runtime.loop.contract.restrictions?.noTests&&
      !t.runtime.jobs.some(j=>j.goal===t.runtime!.goal&&j.command)&&this.store.trust.decision({category:'file',action:'read',risk:'read',path:'package.json'}).allowed&&
      this.store.trust.decision({category:'shell',action:'execute',risk:'external'}).allowed
    const suggestion=at>=0&&initial.compose?.project&&tools.some(name=>name==='pwsh'||name==='bash')&&canSuggest(initial)
      ?await declaredNodeCheck(executionDirectory(this.config.home,initial)):undefined
    signal?.throwIfAborted()
    const task=this.store.task(id),extras:string[]=[]
    if(suggestion&&task.runtime?.goal===initial.runtime?.goal&&canSuggest(task))extras.push('Declared project test command (suggestion): '+suggestion)
    if(at>=0&&tools.some(name=>name==='pwsh'||name==='bash')&&canSuggest(task)&&/\bcoverage\b|覆盖率/u.test(initial.messages[at]!.text))
      extras.push('For the requested JavaScript line coverage, use an existing project test file with '+nodePatchCheckUsage+'. Cite the resulting job in the handoff.')
    if(context?.approach)extras.push(context.approach)
    for(const r of context?.references??[])extras.push('Selected '+r.kind+' '+r.title+' (v '+(r.version.length<=16?r.version:'pinned')+'): '+r.summary)
    for(const r of context?.userStatedPersonalMemory??[])extras.push('Authorized owner preference v'+r.version+': '+r.text)
    if(context?.personalMemoryReceipt)extras.push('Owner memory request: '+context.personalMemoryReceipt.state)
    if(context?.askWhichReference?.length)extras.push('Ask which source: '+context.askWhichReference.map(r=>r.split(' @{hippo:')[0]).join(' / '))
    for(const r of (context?.capabilities??[]).slice(0,4))extras.push('Available '+r.kind+' '+r.title+' ('+r.state+')')
    if(context?.missing?.length)extras.push(...context.missing)
    const canRead=tools.includes('hippo_evidence')&&task.compose?.surface!=='chat'
    const rt=task.runtime,latest=rt?.windows.findLast(w=>w.transcript&&w.id!==windowId)
    const newCheck=rt?.jobs.some(j=>j.id===rt.accepted?.job&&j.window===windowId&&j.status==='succeeded')
    // WorkingView accepts ordered extra strings. Its neighboring index scores are 80 and 90.
    const ranked=extras.map(text=>({score:85,text}))
    if(observation&&windowId&&rt&&rt.goal===initial.runtime?.goal&&(owner||worker)&&task.state==='working'&&
        task.compose?.native&&task.compose.surface!=='chat'&&!task.compose.handoffReadOnly){
      const decision=observation.ledger.observe(this.store,id,windowId,rt.goal,this.config.home,observation.requestKey)
      if(decision.advisory)ranked.push({score:86,text:decision.advisory})
    }
    const note=workingContextParts(this.store,task,{worker,child:child||reader&&!worker,canRead,ownerIndex:at>=0?at:undefined,
      ownerTextOnWire:at>=0?[initial.messages[at]!.text]:[],switchedFrom:owner?previousModel(task,model):undefined,
      previousWindow:owner?latest?.id:undefined,checkedRevision:handoffStale&&!newCheck?false:undefined,
      methodTitle:s=>this.library.qualifyRead(task,s)?.m.skill.purpose,extra:ranked.sort((a,b)=>b.score-a.score).map(item=>item.text)})
    const state=note.state+(context?.workflow?'\n'+JSON.stringify({workflow:context.workflow}):'')
    return {header:note.header,state,text:note.header+'\n'+state,context}
  }
  async forModel(id:Task['id'],model:string,tools:string[],signal?:AbortSignal,wireUserText?:string[],wired=false){
    const task=this.store.task(id),chat=task.compose?.surface==='chat',space=this.store.workspacePolicy?.id??'legacy',project=task.compose?.project??''
    if(!task.compose)return
    const actual=task.messages.findLastIndex(m=>m.from==='user'&&!m.mailId&&!m.senderId&&m.delivery!=='rejected'&&
      (!wireUserText||wireUserText.some(block=>ownerText(block,m.text))))
    if(actual<0&&wireUserText){
      const capsule=continuityCapsule(task,model,-1)
      if(capsule)return {product:'Hippo',selectedModel:model,continuity:capsule}
      return
    }
    const query=task.messages[actual]?.text??task.title
    const peer=task.compose.peerId??null
    const exact=[...new Set(query.match(/@\{hippo:[a-zA-Z0-9_-]{1,2600}\}/gu)??[])].slice(0,5)
    const selected:Reference[]=[]
    for(const token of exact)selected.push(...(await this.references({query:token},task,project,peer,signal)).records)
    const natural=/隔壁(?:的)?(?:窗口|会话)|上次(?:的)?(?:报告|报表|会话|任务)|previous (?:report|conversation)|other (?:window|chat)/iu.exec(query)?.[0]
    let clarification:string[]=[]
    if(natural&&!selected.length){
      const other=(await localReferences(this.store,{space,project,peer,task},'')).filter(r=>r.source.indexOf('task/'+id+'/')!==0)
      const kind=/报告|报表|report/iu.test(natural)?['artifact','task','conversation']:['conversation','task']
      const candidates=other.filter(r=>kind.includes(r.kind)&&(!/报告|报表|report/iu.test(natural)||/报告|报表|report/iu.test(r.title+' '+r.summary))).slice(0,5)
      if(candidates.length===1)selected.push(candidates[0]!)
      else clarification=candidates.map(r=>r.title+' '+r.token)
    }
    if(!selected.length&&!natural&&/工作区|workspace/iu.test(query)){
      const current=(await localReferences(this.store,{space,project,peer,task},'')).find(r=>r.kind==='workspace')
      if(current&&(/本工作区|(?:当前|这个|此)工作区|(?:this|current) workspace/iu.test(query)||query.toLowerCase().includes(current.title.toLowerCase())))selected.push(current)
    }
    const remembered=await this.personal.explicitRequest(task,actual,signal)
    const initial=selectWorkflow(query,false,task),needCatalog=initial!=='direct'||/用什么工具|已有能力|available (skills|tools)|can you use|已授权工具/iu.test(query)
    const resources=needCatalog?await this.capabilities(task,project,peer,query,tools,signal):undefined
    const methodRefs=resources?.records.filter(r=>r.kind==='method'&&r.state==='allow_direct').map(r=>r.source)??[]
    const stored=await this.personal.recall(task,query,signal)
    const capsule=wired?undefined:continuityCapsule(task,model,actual),recovery=wired?undefined:recoveryContext(task,methodRefs)
    const discussion=capsule&&this.store.handoffs.context(id),workflow=selectWorkflow(query,methodRefs.length>0,task)
    return {product:'Hippo',role:chat?'Chat':'Agent',selectedModel:model,kernel:'DSH',workflow,
      ...(workflow!=='direct'?{approach:workflowAdvice[workflow]}:{}),
      ...(resources?{capabilities:resources.records.filter(r=>r.kind!=='tool').slice(0,12),missing:resources.missing}:{}),
      ...(selected.length?{references:selected}:{}),...(clarification.length?{askWhichReference:clarification}:{}),
      ...(remembered?{personalMemoryReceipt:remembered}:{}),
      ...(stored.length?{userStatedPersonalMemory:stored.map(r=>({ref:r.ref,version:r.version,text:r.text,source:r.source,evidence:r.evidence}))}:{}),
      ...(capsule?{continuity:{...capsule,...(discussion?{discussion:JSON.parse(discussion)}:{})}}:{}),...(recovery?{recovery}:{})}
  }
}
