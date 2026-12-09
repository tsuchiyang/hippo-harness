import type { Context } from '@deepseek-ai/cordis'
import { defineTool,type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import { createHash,randomUUID } from 'node:crypto'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Resources } from './resource-scheduler.ts'
import type { Owner } from './resource-activity.ts'
import { lstat,readFile,realpath } from 'node:fs/promises'
import { dirname,extname,isAbsolute,join,relative,resolve,sep } from 'node:path'
import { inside,samePath } from './composition-files.ts'
import { isCheck,safeText } from './continuity.ts'
import { HippoError,object,type Task } from './state.ts'

interface Sources {
  storage:(body:Record<string,unknown>,signal:AbortSignal)=>Promise<unknown>
  cognition:(body:Record<string,unknown>,signal:AbortSignal)=>Promise<unknown>
  catalog:(signal:AbortSignal)=>Promise<unknown>
  delegations:(taskId:string,signal:AbortSignal)=>Promise<unknown>
  maintenance:(task?:Task)=>unknown
  tasks:()=>Task[]
  projectFor?:(task:Task)=>string|undefined
  assertRead:(projectPath:string)=>void
  resources:Resources
  subprocess:Pick<SubprocessRuntime,'spawn'>
  space:string
}
type Output = {title:string; detail:string; source:string}
const entries=[
  {id:'extensions',name:'扩展连接助手',skill:'hippo-extension-connections',description:'核对发布方、凭据要求和当前服务状态。',source:'当前工作台 MCP 目录与连接管理器',input:'可输入服务名称。',target:'mcp'},
  {id:'storage',name:'存储管家',skill:'hippo-storage-review',description:'读取缓存、引用保护和原始清理回执。',source:'托管缓存登记与磁盘检查',input:'',target:'disk'},
  {id:'experience',name:'经验整理与复用',skill:'hippo-experience-review',description:'在所选任务的项目与成员范围内查找方法，并复核适用条件。',source:'Hippocampus 方法记录与当前任务环境',input:'可输入方法关键词。',target:'memory'},
  {id:'diagnostics',name:'项目诊断与 UI 检查',skill:'hippo-project-diagnostics',description:'查看当前任务实际失败、独立检查和验收记录，可复查项目脚本语法。',source:'当前任务的工具回执与项目文件',input:'可输入项目内 JS、MJS 或 CJS 文件的相对路径。',target:'permissions'},
  {id:'coordination',name:'工作区协调',skill:'hippo-workspace-coordination',description:'查看本任务发起的跨工作区委派、执行状态与回送结果。',source:'当前来源任务的工作区委派记录',input:'',target:'workspaces'},
  {id:'maintenance',name:'自维护',skill:'hippo-maintenance-review',description:'跟踪来源任务的维修工作区、构建状态和维护启动器回执。',source:'维修工作区登记与原任务回执',input:'',target:'about'},
]
const scopeError=()=>new HippoError('WORKFLOW_SCOPE','请从当前任务的有效会话运行此工作流。')
const registeredWorkflows=new WeakSet<ToolDefinition>()
export function isNativeWorkflowTool(definition:ToolDefinition|undefined) {
  return definition!==undefined&&registeredWorkflows.has(definition)
}

export function diagnosticScriptPath(root:string,query:unknown) {
  if(typeof query!=='string')return
  const name=query.trim()
  if(isAbsolute(name)||name.includes(':')||!['.js','.mjs','.cjs'].includes(extname(name).toLowerCase()))return
  const target=resolve(root,name)
  if(inside(root,target))return relative(root,target).split(sep).join('/')
}
function list(value:unknown):Record<string,unknown>[] {
  return Array.isArray(value)?value.map(object):[]
}
function detail(value:unknown) {return safeText(typeof value==='string'?value:JSON.stringify(value)??'',420)}

/** Run the syntax checker over the exact bytes that were hashed, without executing project code. */
async function checkScript(sources:Sources,owner:Owner,cache:Map<string,Output>,root:string,requested:string,signal:AbortSignal):Promise<Output> {
  const path=diagnosticScriptPath(root,requested)
  if(!path)throw Error('请输入项目内 JS、MJS 或 CJS 文件的相对路径。')
  const target=resolve(root,path)
  const manifests:string[]=[]
  const recheckReads=()=>{
    sources.assertRead(path)
    for(const manifest of manifests)sources.assertRead(manifest)
  }
  sources.assertRead(path)
  if(!samePath(root,await realpath(root))||!samePath(target,await realpath(target)))throw Error('该文件超出项目范围或包含重定向。')
  const stat=await lstat(target)
  if(!stat.isFile()||stat.nlink!==1||stat.size>1024*1024)throw Error('此检查支持 1 MiB 以内的普通项目文件。')
  sources.assertRead(path)
  const bytes=await readFile(target,{signal}), sha=createHash('sha256').update(bytes).digest('hex')
  let syntax=extname(target).toLowerCase()==='.mjs'?'module':extname(target).toLowerCase()==='.cjs'?'commonjs':undefined
  if(!syntax){
    let folder=dirname(target)
    while(inside(root,folder)){
      const manifest=join(folder,'package.json')
      const manifestPath=relative(root,manifest).split(sep).join('/')
      manifests.push(manifestPath)
      sources.assertRead(manifestPath)
      try {
        const info=await lstat(manifest)
        if(!info.isFile()||info.nlink!==1||info.size>1024*1024||!samePath(manifest,await realpath(manifest)))throw Error('无法核实该目录的 Node.js 模块类型。')
        sources.assertRead(manifestPath)
        const type=JSON.parse(await readFile(manifest,{encoding:'utf8',signal})).type
        syntax=type==='module'||type==='commonjs'?type:undefined
        break
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
      if(samePath(folder,root))break
      folder=dirname(folder)
    }
  }
  const node=await lstat(process.execPath), start=Date.now()
  const key=JSON.stringify([owner.space,owner.task,root,path,sha,syntax,process.execPath,process.version,process.arch,node.size,node.mtimeMs])
  const original=cache.get(key)
  signal.throwIfAborted()
  recheckReads()
  const event={...owner,id:'check/'+randomUUID(),kind:'validation' as const,purpose:'node --check'}
  if(original){
    sources.resources.activity.record({...event,at:Date.now(),durationMs:Date.now()-start,outcome:'reused'})
    return {...original,detail:original.detail+' · 已沿用相同输入和解析器的检查回执'}
  }
  const data=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
  const {result,stderr}=await sources.resources.runManaged(sources.subprocess,owner,'node --check',{
    argv:[process.execPath,'--check',...(syntax?['--input-type='+syntax]:[])],cwd:root,env:{NODE_OPTIONS:''},graceMs:1000,
    stdio:{stdin:{data},stdout:{maxBytes:8192},stderr:{maxBytes:65536}},
  },AbortSignal.any([signal,AbortSignal.timeout(8000)]))
  recheckReads()
  const passed=result.exitCode===0,message=stderr?.text??'',line=message.match(/\[stdin\]:(\d+)/u)?.[1],
    reason=message.split(/\r?\n/u).find(s=>s.startsWith('SyntaxError:'))
  if(!passed&&!reason)throw Error('语法检查未完成。')
  const output={title:passed?'脚本语法检查通过':'脚本语法检查失败',
    detail:path+' · '+(passed?'Node.js 已解析该文件。':(line?'第 '+line+' 行 · ':'')+safeText(reason!,200)),source:path+' · sha256:'+sha}
  cache.set(key,output)
  if(cache.size>48)cache.delete(cache.keys().next().value!)
  sources.resources.activity.record({...event,at:Date.now(),durationMs:Date.now()-start,outcome:passed?'passed':'failed'})
  return output
}

export class NativeWorkflows {
  private readonly checks=new Map<string,Output>()
  constructor(private sources:Sources) {}
  private task(id:unknown) {
    if(id===undefined||id===null||id==='')return undefined
    const task=this.sources.tasks().find(row=>row.id===id)
    if(!task)throw scopeError()
    return task
  }
  private boundTask(session:string|undefined) {
    if(!session)throw scopeError()
    const candidates=this.sources.tasks().filter(task=>{
      if(task.state!=='working'||!task.runtime)return false
      const rt=task.runtime,window=rt.windows.at(-1)?.id
      return window===session||rt.workers.some(worker=>worker.status==='working'&&worker.window===session)
        ||rt.charges.some(charge=>charge.window===window&&charge.actor==='native:'+session)
        ||rt.jobs.some(job=>job.window===window&&job.actor==='native:'+session)
    })
    if(candidates.length!==1)throw scopeError()
    return candidates[0]!
  }
  register(plugin:Context) {
    const definition=defineTool({
      name:'hippo_workflow',description:'Run a workflow in the current Hippo task: extensions, storage, experience, diagnostics, coordination or maintenance. Use query only for a service name, method search or project-relative script path.',
      parameters:{workflow:{type:'string',enum:entries.map(entry=>entry.id),required:true},query:{type:'string'}},
      output:{schema:{type:'string'},render:(_:unknown,value:string)=>[{type:'text' as const,text:value}]},
      isConcurrencySafe:()=>true,
      execute:async({workflow,query},exec)=>{
        const task=this.boundTask(exec.agent?.session.id)
        return JSON.stringify(await this.dispatch({op:'workflow.run',workflow,taskId:task.id,query},exec.signal))
      },
    })
    plugin.tools.register(definition)
    registeredWorkflows.add(definition)
    for(const row of entries)plugin.skills.register({name:row.skill,provider:'hippo-workbench',source:'bundled',description:row.description,
      content:['Use the hippo_workflow tool with workflow="'+row.id+'" in the current Hippo task.',row.input,
        row.id==='coordination'?'For temporary collaborators in the current task, use hippo_delegate when task collaboration is enabled. Give each worker its own assignment and collect each returned report. Omit files for read-only work. Use hippo_workspace when a separate specialist workspace is needed and authorized.':'',
        row.id==='maintenance'?'Use the desktop maintenance panel to create an isolated repair workspace for this task, test the candidate and explicitly activate it. Read this workflow again for the supervisor receipt. A created workspace or a built package alone does not prove activation.':'',
        'Read the returned scope and source references. Report actual observations and outstanding evidence. Use the linked desktop settings for user-authorized changes.'].filter(Boolean).join('\n')})
  }
  async dispatch(body:Record<string,unknown>,signal:AbortSignal) {
    signal.throwIfAborted()
    const task=this.task(body.taskId)
    if(body.op==='workflow.list')return {entries:entries.map(row=>({...row,version:process.env.HIPPO_PRODUCT_VERSION??null,requiredTask:['experience','diagnostics','coordination'].includes(row.id),
      available:row.id==='experience'?Boolean(task?.compose):['diagnostics','coordination'].includes(row.id)?Boolean(task):true}))}
    if(body.op!=='workflow.run')throw Error('未知工作流操作。')
    const entry=entries.find(row=>row.id===body.workflow)
    if(!entry)throw Error('找不到已登记的工作流。')
    if(body.query!==undefined&&(typeof body.query!=='string'||body.query.length>300))throw Error('查询或相对路径过长。')
    const query=(body.query as string|undefined)?.trim()??''
    let records:Output[]=[],summary=''
    if(entry.id==='extensions'){
      const data=object(await this.sources.catalog(signal))
      records=list(data.entries).filter(s=>[s.name,s.id,s.publisher].join(' ').toLowerCase().includes(query.toLowerCase()))
        .map(s=>({title:String(s.name),detail:[s.configured?'已配置':'未配置',s.state==='connected'?'已连接':s.state,s.auth==='token'?(s.authorization==='stored'?'凭据已保存':'缺少凭据'):null,
          s.localVersion?'本地 '+s.localVersion:s.pkg?'缺少本地包':null,s.dependencyError??s.reason??s.needs].filter(Boolean).join(' · '),source:String(s.source)}))
      summary=records.length?'已读取 '+records.length+' 项本地连接状态。':'当前目录没有匹配服务。'
    }else if(entry.id==='storage'){
      const data=object(await this.sources.storage({op:'storage.plan',...(task?{taskId:task.id}:{})},signal)),items=list(data.items)
      records=items.map(item=>({title:String(item.folder),detail:(Number(item.bytes)||0)+' 字节 · '+(item.reason||'符合托管清理条件')+' · '+item.state,source:'cache:'+item.id}))
      for(const receipt of list(data.receipts))records.push({title:'清理回执',detail:String(receipt.removedBytes)+' 字节 · '+String(receipt.removed)+' 个文件'+(receipt.reason?' · '+receipt.reason:''),source:'receipt:'+receipt.id})
      summary=records.length?'清理需要在空间管理中选定已登记缓存。':'当前范围没有已登记的可清理缓存或清理回执。'
    }else if(entry.id==='experience'){
      if(!task?.compose)throw scopeError()
      const data=object(await this.sources.cognition({op:'cognition.list',kind:'method',query,taskId:task.id},signal))
      const methods=list(data.records).slice(0,6)
      records=methods.map(m=>({title:detail(m.title),detail:'版本 '+String(m.version??'未知')+' · '+detail(m.state)+' · 来源 '+detail(m.source),source:String(m.ref)}))
      const selected=methods[0]
      if(selected){
        const ref=String(selected.ref)
        const result=object(await this.sources.cognition({op:'cognition.assess',taskId:task.id,ref},signal))
        const assessment=object(result.assessment)
        const original=object(await this.sources.cognition({op:'cognition.detail',taskId:task.id,ref},signal))
        const full=object(original.record)
        const condition=full.conditions??full.preconditions??full.environmentKeys??full.environment
        const verification=Array.isArray(assessment.verification_refs)?assessment.verification_refs.join(' · '):''
        records.unshift({title:'首项方法的适用性复核',detail:[assessment.use_status,assessment.validity,assessment.applicability,assessment.reason,condition?detail(condition):'原记录未列出条件'].filter(Boolean).join(' · '),source:[ref,verification].filter(Boolean).join(' · ')})
      }
      summary=selected?'已在当前任务环境复核首项方法。其余条目保留原记录状态。':'当前项目和成员范围没有匹配的方法。'
    }else if(entry.id==='coordination'){
      if(!task)throw scopeError()
      const jobs=list(await this.sources.delegations(task.id,signal))
      records=jobs.map(job=>({title:detail(job.role),detail:[job.state,job.current,job.result?detail(job.result):null,job.archived?'已归档':null].filter(Boolean).join(' · '),
        source:['delegation:'+job.id,job.target?'workspace:'+job.target:null,job.task?'task:'+job.task:null].filter(Boolean).join(' · ')}))
      summary=records.length?'已读取本任务发起的委派与结果引用。':'当前任务没有跨工作区委派记录。'
    }else if(entry.id==='maintenance'){
      const status=object(await this.sources.maintenance(task))
      records=list(status.jobs).map(job=>({title:detail(job.title),detail:[job.status,detail(job.message)].filter(Boolean).join(' · '),source:'maintenance:'+job.id}))
      for(const receipt of task?.maintenanceReceipts??[])records.push({title:'原任务维护回执',detail:detail(receipt.message),source:'receipt:'+receipt.id+' · '+receipt.time})
      summary=records.length?'已读取源任务匹配的维修状态和回执。':status.supervised===false?'当前为单独启动的后端。使用桌面启动器后可创建隔离维修工作区。':'当前范围没有已登记的维修任务或启用回执。'
    }else{
      if(!task)throw scopeError()
      const rt=task.runtime
      if(query){
        const root=this.sources.projectFor?.(task)??task.compose?.project
        if(!root)throw Error('当前任务没有可检查的项目目录。')
        records.push(await checkScript(this.sources,{space:this.sources.space,task:task.id,generation:task.runtime?.windows.at(-1)?.id??'desktop'},this.checks,root,query,signal))
      }
      if(task.error)records.push({title:'任务错误',detail:safeText(task.error,380),source:'task:'+task.id})
      for(const job of (rt?.jobs??[]).filter(j=>j.status==='failed'||isCheck(j.command)||j.id===rt?.accepted?.job).slice(-16)){
        records.push({title:safeText(job.label||job.name,160),detail:[job.status,job.end,job.resultDigest?'摘要 '+job.resultDigest:null].filter(Boolean).join(' · '),source:'job-'+job.id})
      }
      summary=records.length?'已列出项目检查和当前任务的原始证据。':'当前任务尚无独立检查或失败回执。输入项目脚本路径可执行一次语法检查。'
    }
    return {workflow:entry.id,title:entry.name,scope:task?'任务 '+task.id:'当前工作台',summary,records}
  }
}
