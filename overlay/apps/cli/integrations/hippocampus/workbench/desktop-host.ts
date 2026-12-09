import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-web-app'
import type {} from '@deepseek-ai/dsh-cmdline'
import z from '@deepseek-ai/schemastery'
import { createServer, type IncomingMessage } from 'node:http'
import { createHmac, timingSafeEqual } from 'node:crypto'
import * as DesktopAuthentication from '../../../../../packages/host/authentication-desktop/src/index.ts'
import { DesktopTerminals } from './desktop-terminal.ts'
import { DesktopSettings } from './desktop-settings.ts'
import { NativeControls } from './native-controls.ts'
import { NativeModels } from './native-models.ts'
import { readFileSync, readdirSync, writeFileSync, renameSync } from 'node:fs'
import { join, isAbsolute, dirname } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { DshExecutor } from './executor.ts'
import { Workbench, type Config as WorkbenchConfig } from './service.ts'
import { OfflineFixture } from './offline.ts'
import { ComposerModels } from './models.ts'
import { ProjectAgent } from './project-agent.ts'
import { bindDshWindows } from './dsh-window-adapter.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { object, HippoError,taskId,string } from './state.ts'
import { WorkspaceCatalog, type Workspace } from './workspace-catalog.ts'
import { WorkspaceHosts } from './workspace-hosts.ts'
import { M2ASupervisor } from './m2a-supervisor.ts'
import { WorkspaceDispatcher } from './workspace-dispatcher.ts'
import { Maintenance } from './maintenance.ts'
import { ComposerReplies } from './composer-replies.ts'
import { ComposerInputs, readComposerUpload } from './composer-input.ts'
import { validateScopeBody } from './workspace-policy.ts'
import { desktopHome } from './resource-scheduler.ts'
import { StorageGovernor } from './storage-governor.ts'
import { NativeWorkflows } from './native-workflows.ts'
import { executionDirectory } from './peer-workspace.ts'
import { WorkspaceOverview } from './workspace-overview.ts'
import { runtimeContext } from './runtime-context.ts'

export const Config: z<WorkbenchConfig> = z.object({
  home: z.string().required(), python: z.string().required(), runtime: z.string().required(), node: z.string().required(),
  port: z.number().min(0).max(65535).step(1).default(0), maxConcurrent: z.number().min(1).max(8).step(1).default(2),
  maxTasks: z.number().min(1).max(10000).step(1).default(1000), maxMessages: z.number().min(1).max(100).step(1).default(20),
  eventLimit: z.number().min(20).max(5000).step(1).default(200),
  maxOutputBytes: z.number().min(1024).max(50000000).step(1).default(8000000),
  maxRequestBytes: z.number().min(1024).max(1000000).step(1).default(64000),
  maxContextBytes: z.number().min(1024).max(64000).step(1).default(16000),
  toolBinding: z.union(['legacy', 'h3', 'rollback'] as const).default('legacy'),
  requestBinding: z.union(['legacy', 'h2', 'rollback'] as const).default('legacy'),
  windowBinding: z.union(['legacy', 'h1', 'rollback'] as const).default('legacy'),
  allowModelConnections: z.boolean().default(false),
  operationOrigin: z.string(), cognitiveWheel: z.string(), windowBytes: z.number().min(8000).max(2000000).step(1).default(96000),
})

async function readBody(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = []; let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) throw new HippoError('REQUEST_TOO_LARGE', '请求内容太长')
    chunks.push(bytes)
  }
  return object(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}
export function startDesktopHost(ctx: Context, config: WorkbenchConfig) {
  for (const path of [config.home, config.python, config.runtime, config.node]) if (!isAbsolute(path)) throw new HippoError('CONFIG_PATH', '运行路径必须是绝对路径')
  if (config.cognitiveWheel && !isAbsolute(config.cognitiveWheel)) throw new HippoError('CONFIG_PATH', '海马体 Runtime 制品路径必须是绝对路径')
  const token = process.env.HIPPO_DESKTOP_TOKEN
  if (!token || !/^[a-f0-9]{64}$/u.test(token)) throw new HippoError('AUTH_CONFIGURATION', '缺少本地工作台连接凭证，请通过启动器打开')
  const secret = Buffer.from(token)
  delete process.env.HIPPO_DESKTOP_TOKEN
  const scope: Workspace | undefined = process.env.HIPPO_CHILD_WORKSPACE ? JSON.parse(process.env.HIPPO_CHILD_WORKSPACE) : undefined
  delete process.env.HIPPO_CHILD_WORKSPACE
  const catalog = scope ? undefined : new WorkspaceCatalog(config.home,secret)
  const hosts = catalog ? new WorkspaceHosts(config,JSON.parse(process.env.HIPPO_WORKSPACE_OVERLAYS ?? '[]')) : undefined
  delete process.env.HIPPO_WORKSPACE_OVERLAYS
  const auth = ctx.plugin(DesktopAuthentication, { readSecret: () => createHmac('sha256',secret).update('DSH desktop peer').digest('base64url') })
  const desktopSettings=new DesktopSettings(config.home,config.windowBytes)
  const terminals=new DesktopTerminals(ctx)
  const workbenchExtension: { active: boolean; mcp?: string } = { active: false }
  const native: NativeControls = new NativeControls(ctx, config.home, workbenchExtension, scope, () => service.idle(), path=>service.writes.protected(path))
  const fixture = new OfflineFixture(config)
  const executor = new DshExecutor(ctx, config)
  const models = new ComposerModels({
    python: config.python,
    native: new NativeModels(ctx, config.home, native.models),
    cloudCatalogFile: join(config.home, 'saved-cloud-models.json'),
    ...(scope?{cloudCatalogFallback:join(desktopHome(config.home,scope.id),'saved-cloud-models.json')}:{}),
    cloudKeyFile: join(desktopHome(config.home, scope?.id), 'secrets', 'openai-api-key.dpapi'),
  })
  const metered = Boolean(scope)
  const inputs = new ComposerInputs(ctx.attachments,config.home)
  const replies = new ComposerReplies(ctx)
  const projectAgent = new ProjectAgent(ctx,models,metered,replies,async signal=>{
    const name=workbenchExtension.mcp
    if(!name||ctx.mcpManager.list().find(s=>s.name===name)?.status.state!=='connecting')return
    // The bundled stdio server publishes workspace_info before its connected event. Observe that
    // first startup attempt before fingerprinting tools; external MCP servers are independent.
    for await(const servers of ctx.mcpManager.watch(signal)){
      if(servers.find(s=>s.name===name)?.status.state!=='connecting')break
    }
    signal.throwIfAborted()
  })
  const service = new Workbench(config, executor, () => fixture.prepare(), models, bindDshWindows(projectAgent, inputs),desktopSettings,scope,
    () => ctx.get('permissionPresets')?.names ?? [], inputs, replies, () => Boolean(ctx.get('goals')), () => ctx.get('permissionPresets')?.defaultPreset)
  projectAgent.bindCognition(service.cognitionManager)
  service.cognitionManager.bindCatalog(async (signal,project)=>{
    const [mcp,skills,tools]=await Promise.all([
      native.dispatch({op:'native.mcp-catalog'},signal),native.dispatch({op:'native.skills',...(project?{project}:{})},signal),
      native.dispatch({op:'settings.permission-tools'},signal),
    ])
    return {mcp,skills,tools}
  })
  const board = catalog && new WorkspaceOverview(catalog,()=>service.store.snapshot())
  const spaceId=scope?.id??'legacy'
  models.bindResources(service.resources,spaceId)
  executor.bindResources(service.resources,spaceId,service.store.hostGeneration)
  const handoffs=catalog&&new M2ASupervisor(catalog,hosts!,service.handoffs,service.store.delegations!.handoffs,inputs,native.models)
  if (handoffs && hosts) {
    const wake=()=>{void handoffs.deliverPending().catch(error=>process.stderr.write('Handoff delivery: '+String(error)+'\n'))}
    service.handoffs.onReady=wake; hosts.onActiveTick=wake
  }
  const maintenance=new Maintenance(config.home,config.python,config.node,import.meta.dirname,!scope,{resources:service.resources,subprocess:ctx.subprocess})
  const receiveMaintenance=(task:string,id:string,message:string)=>{
    const t=service.store.task(taskId(task))
    if(t.maintenanceReceipts?.some(r=>r.id===id))return
    service.store.commit('maintenance.receipt',message,state=>{
      const row=state.tasks.find(item=>item.id===t.id)!
      ;(row.maintenanceReceipts??=[]).push({id,message,time:new Date().toISOString()})
    },t.id)
  }
  const dispatcher = catalog && new WorkspaceDispatcher(service.store.delegations!,catalog,hosts!,board!,
    id=>native.models.exportRoute(id),path=>service.writes.protect(path))
  const storage = new StorageGovernor(config.home, () => [
    {id:'profile',name:'当前工作台资料',path:config.home,purpose:'工作台资料'},
    ...(scope ? [scope] : catalog?.list() ?? []).map(s=>({id:s.id,name:s.name,path:s.project,purpose:'项目文件'})),
    ...(!scope && process.env.HIPPO_CARRIER==='portable'
      ? [{id:'install',name:'当前运行版本',path:dirname(dirname(config.node)),purpose:'当前运行版本'}] : []),
  ], () => service.store.snapshot())
  const workflows = new NativeWorkflows({
    resources:service.resources,subprocess:ctx.subprocess,space:spaceId,
    storage:(body,signal)=>storage.dispatch(body,signal), cognition:(body,signal)=>service.dispatch(body,signal),
    catalog:signal=>native.dispatch({op:'native.mcp-catalog'},signal),
    delegations:(taskId,signal)=>service.dispatch({op:'delegation.list',taskId},signal),
    maintenance:task=>maintenance.forTask(scope?.id??'legacy',task?.id,desktopHome(config.home,scope?.id)),
    tasks:()=>service.store.snapshot().tasks, projectFor:task=>executionDirectory(config.home,task),
    assertRead:path=>service.store.trust.assert({category:'file',action:'read',risk:'read',path}),
  })
  const files: Record<string, [string, string]> = {
    '/': ['compose.html', 'text/html'], '/index.html': ['compose.html', 'text/html'],
    ...Object.fromEntries(readdirSync(join(import.meta.dirname,'ui'),{withFileTypes:true})
      .filter(entry=>entry.isFile() && /^[a-z][a-z0-9-]*\.(?:js|css)$/u.test(entry.name))
      .map(({name})=>['/'+name,[name,name.endsWith('.css')?'text/css':'text/javascript'] as [string,string]])),
    '/vendor/liquid-glass.js': ['vendor/liquid-glass.js','text/javascript'],
    '/hippo-mark.svg':['hippo-mark.svg','image/svg+xml'], '/advanced': ['index.html', 'text/html'],
  }
  let origin = ''; let closing: Promise<void> | undefined
  const server = createServer((req, res) => {
    void (async () => {
      const provided = req.headers['x-hippo-token']
      if (typeof provided !== 'string' || Buffer.byteLength(provided) !== secret.length || !timingSafeEqual(Buffer.from(provided), secret)) { res.writeHead(401).end(); return }
      if (req.headers.host !== origin.slice('http://'.length) || (req.headers.origin && req.headers.origin !== origin)) { res.writeHead(403).end(); return }
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
      const url = new URL(req.url ?? '/',origin)
      const view = url.pathname.startsWith('/w/') ? catalog?.resolve(url.pathname) : undefined
      if (url.pathname.startsWith('/w/') && !view) throw new HippoError('WORKSPACE_VIEW','此宿主没有工作区路由权限')
      const path = view?.path ?? url.pathname
      const json = (v: unknown) => res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(v))
      if (req.method === 'GET' && path === '/api/snapshot') { json(view ? await hosts!.request(view.space) : service.snapshot()); return }
      if (req.method === 'POST' && path === '/api/attachments') {
        const done=maintenance.enter('attachment.save')
        const disconnected = new AbortController()
        const abort = () => disconnected.abort()
        res.once('close', abort)
        try {
          const upload = await readComposerUpload(req)
          json(view ? await hosts!.upload(view.space, upload, disconnected.signal) : await inputs.save(upload))
        } finally { res.off('close', abort);done() }
        return
      }
      if (req.method === 'POST' && path === '/api') {
        if (!req.headers['content-type']?.startsWith('application/json')) throw new HippoError('CONTENT_TYPE', '请使用 JSON 请求')
        const body = await readBody(req, config.maxRequestBytes)
        const done=maintenance.enter(body.op)
        try{
        if(catalog&&String(body.op).startsWith('maintenance.')){
          const source=view?.space.id??'legacy'
          if(body.workspaceId!==undefined&&body.workspaceId!==source)throw new HippoError('MAINTENANCE_SCOPE','维护来源与当前工作区不符')
          if(body.op==='maintenance.checkout'&&body.taskId&&!board!.data(source)?.tasks.some(t=>t.id===body.taskId))
            throw new HippoError('MAINTENANCE_SCOPE','找不到原始任务')
          json(await maintenance.dispatch({...body,workspaceId:source},{
            idle:async()=>service.idle()&&!terminals.active&&dispatcher!.idle()&&await hosts!.maintenanceIdle(),
            snapshot:()=>({tasks:service.store.snapshot().tasks.length,workspaces:catalog.list().length,selected:catalog.getSelected()}),
            receipt:async(space,task,id,message)=>{
              if(space==='legacy')receiveMaintenance(task,id,message)
              else await hosts!.control(catalog.get(space),{op:'host.maintenance-receipt',taskId:task,receiptId:id,message})
            },
          }));return
        }
        validateScopeBody(body)
        if(body.op==='desktop.presentation'){
          const current=desktopSettings.read(),mode=current.options.professional,revision=mode?'pro':'auto'
          if(body.professional===undefined||body.professional===mode){json({revision,professional:mode});return}
          if(body.revision!==revision)throw new HippoError('PRESENTATION_STALE','展示模式已在其他窗口更改')
          const saved=await desktopSettings.save({revision:current.revision,values:{professional:body.professional}})
          json({revision:saved.options.professional?'pro':'auto',professional:saved.options.professional});return
        }
        if(handoffs?.handles(body.op)){json(await handoffs.action(view?.space.id??'legacy',body));return}
        if (view) {
          const disconnected = new AbortController()
          const abort = () => disconnected.abort()
          res.once('close',abort)
          try { json(await hosts!.request(view.space,body,disconnected.signal)) }
          finally { res.off('close',abort) }
          return
        }
        if (catalog && String(body.op).startsWith('workspace.')) {
          switch (body.op) {
            case 'workspace.board': json({columns:board!.layout(),spaces:[{id:'legacy',name:'主工作台'},...catalog.list().map(s=>({id:s.id,name:s.name,project:s.project}))]});return
            case 'workspace.board-save': json(board!.save(body.columns));return
            case 'workspace.summary': json(board!.summary(string(body.id,'工作区编号',80)));return
            case 'workspace.list': json({selected:catalog.getSelected(),spaces:catalog.list().map(row=>({...row,prefix:catalog.prefix(row.id)}))}); return
            case 'workspace.create': json(catalog.create(body,p=>service.writes.protect(p),undefined,hosts!.resources.limits()));return
            case 'workspace.resources': json(hosts!.resources.summary());return
            case 'workspace.configure-resources': json(hosts!.resources.configure(object(body.values)));return
            case 'workspace.rename': json(catalog.rename(body.id,body.name)); return
            case 'workspace.open': {
              const prefix = catalog.select(body.id)
              hosts!.resources.focus(String(body.id))
              if (prefix) hosts!.prepare(catalog.get(body.id))
              json({prefix})
              return
            }
            default: throw new HippoError('WORKSPACE_OPERATION','请在对应的工作区内操作')
          }
        }
        if(scope&&body.op==='host.idle'){json({idle:service.idle()&&!terminals.active});return}
        if(scope&&String(body.op).startsWith('host.m2a-')){json(await service.handoffs.supervise(body));return}
        if(scope&&body.op==='host.maintenance-receipt'){
          receiveMaintenance(string(body.taskId,'原始任务'),string(body.receiptId,'维护编号',100),string(body.message,'维护结果',4000))
          json({saved:true});return
        }
        if(scope&&body.op==='host.model-export'){json(native.models.exportRoute(String(body.modelId)));return}
        if(scope&&body.op==='host.model-inherit'){await native.models.inheritRoute(body.route,body.requireSameAccount===true);json({ready:true});return}
        if (scope?.permission === 'read' && body.op === 'desktop.terminal') throw new HippoError('WORKSPACE_PERMISSION','只读工作区禁止终端写入')
        if (body.op === 'shutdown') { res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"stopping":true}'); void shutdown(); return }
        const disconnected = new AbortController()
        const abort = () => disconnected.abort()
        res.once('close', abort)
        let result: unknown
        try {
          if(body.op==='desktop.settings-export')result=desktopSettings.portable()
          else if(body.op==='desktop.settings-import')result=await desktopSettings.importPortable(body)
          else if (body.op==='workflow.list'||body.op==='workflow.run') {
            result=await workflows.dispatch(body,disconnected.signal)
          } else if (String(body.op).startsWith('storage.')) {
            result = await storage.dispatch(body, disconnected.signal)
          } else if(body.op==='team.transcript'&&scope){
            const t=service.store.task(taskId(String(body.taskId))),sid=String(body.session)
            const authorized=t.runtime?.charges.some(c=>c.actor==='native:'+sid)||t.runtime?.jobs.some(j=>j.actor==='native:'+sid)||service.store.snapshot().creations?.some(c=>c.task===t.id&&c.id==='subagent/'+sid)
            if(!authorized)throw new HippoError('SESSION_OWNER','该会话不属于所选任务')
            const reader=await ctx.sessionPersistence.open(brandString<SessionId>(sid),'read')
            try{
              const {events}=await reader.read()
              result=events.flatMap(e=>{
                if(e.type!=='assistant/message'&&e.type!=='user/message')return []
                const m=e.type==='assistant/message'?e.data.message:e.data
                return [{from:e.type==='assistant/message'?'assistant':'user',text:m.content.filter(v=>v.type==='text').map(v=>v.text).join('\n')}]
              })
            }finally{await reader.close()}
          }else if(body.op==='desktop.about'){
            const manifest=JSON.parse(process.env.HIPPO_RUNTIME_BUILD||'{}')
            const runtime=await runtimeContext(config.python,{action:'runtime.identity'},disconnected.signal,config.cognitiveWheel)
              .catch((error:Error)=>({version:null,error:error.message}))
            result={version:process.env.HIPPO_PRODUCT_VERSION ?? 'development',revision:process.env.HIPPO_PRODUCT_REVISION,carrier:process.env.HIPPO_CARRIER||'development',
              install:process.env.HIPPO_CARRIER==='portable'?join(dirname(dirname(config.node)),'Hippo.exe'):import.meta.dirname,
              runtime:runtime.version, loadedRuntime:runtime, runtimeBuild:config.cognitiveWheel?manifest.cognitive:manifest,
              runtimeArtifact:config.cognitiveWheel ?? config.runtime, dshBase:process.env.HIPPO_DSH_BASE}
          }else if(body.op==='desktop.terminal'){
            const session=service.store.task(taskId(string(body.taskId,'任务编号')))
            if(session.compose?.surface==='chat'||session.compose?.handoffReadOnly)throw new HippoError('WORKSPACE_PERMISSION','此会话仅获准讨论和读取')
            const target=await service.dispatch({op:'task.export',taskId:body.taskId}) as {kind?:string;directory?:string;governed?:boolean}
            if(target.kind!=='workspace'||!target.directory)throw Error('请选择一个原生项目任务')
            const t=service.store.task(taskId(String(body.taskId)))
            if(target.governed&&!t.compose?.strategy&&!t.compose?.peerId)throw Error('请在新工作区任务的私有目录中打开终端')
            result=await terminals.run(String(body.taskId),target.directory,body,target.governed===true)
          } else if (body.op === 'model.save-openai-key') {
            result = await models.saveOpenAIKey(body.key)
          }else result = body.op==='model.refresh-provider' ? await models.native!.refreshProvider(String(body.id)) : body.op==='desktop.options' ? desktopSettings.read() : body.op==='desktop.save' ? await desktopSettings.save(body) : String(body.op).startsWith('native.') || ['settings.permissions','settings.permission-tools','settings.permission-default','settings.extensions'].includes(String(body.op))
            ? await native.dispatch(body, disconnected.signal)
            : await service.dispatch(body, disconnected.signal)
        } finally { res.off('close', abort) }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result)); return
        }finally{done()}
      }
      const file = req.method === 'GET' ? files[path] : undefined
      if (!file) { res.writeHead(404).end(); return }
      if (catalog && file[0] === 'compose.html') {
        const selected = view?.space.id ?? catalog.getSelected()
        if (selected !== 'legacy') hosts!.prepare(view?.space ?? catalog.get(selected))
      }
      res.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8` }).end(readFileSync(maintenance.asset(file[0])))
    })().catch((error: unknown) => {
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      const failure = error instanceof HippoError ? error : new HippoError('OPERATION_FAILED', error instanceof Error ? error.message : '操作失败')
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: failure.code, message: failure.message } }))
    })
  })
  const closeServices = () => closing ??= (async () => {
    server.closeIdleConnections()
    await handoffs?.close()
    await dispatcher?.close()
    await hosts?.close()
    catalog?.close()
    await terminals.close()
    await service.close()
    await fixture.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    process.stdin.pause()
    process.stdin.destroy()
  })()
  const shutdown = () => closeServices().then(() => ctx.appExit!(0), error => { process.stderr.write(`Hippo shutdown failed: ${String(error)}\n`); ctx.appExit!(1) })
  // Agent-facing A2A commands use the same durable owner as the GUI; tool input/output is logged by DSH.
  const a2aTool = defineTool({ name: 'hippo_a2a', description: 'List Hippo agents/tasks, dispatch a registered task, send a queued task a message, inspect results or cancel. JSON operations: snapshot, task.submit, task.message, task.cancel. Only registered task plans are executable. Completion requires independent Runtime receipts.', parameters: { request: { type: 'string', required: true } }, output: { schema: { type: 'string' }, render: (_: unknown, value: string) => [{ type: 'text' as const, text: value }] }, isConcurrencySafe: () => false, execute: async ({ request }, exec) => {
    exec.signal.throwIfAborted()
    const body = object(JSON.parse(request))
    const done=maintenance.enter(body.op)
    try{
    validateScopeBody(body)
    if (!['snapshot', 'task.submit', 'task.message', 'task.cancel', 'task.wait'].includes(String(body.op))) throw new HippoError('TOOL_OPERATION_DENIED', '代理只能操作已登记任务')
    if (body.op==='snapshot') {
      const {peers,mail,tasks,events,...visible}=service.snapshot()
      const registered=tasks.filter(t=>!t.compose), ids=new Set(registered.map(t=>t.id))
      return JSON.stringify({...visible,tasks:registered,events:events.filter(e=>e.taskId && ids.has(e.taskId))})
    }
    const referenced=[...(typeof body.taskId==='string'?[body.taskId]:[]),...(Array.isArray(body.dependsOn)?body.dependsOn:[])]
    if (referenced.some(id=>typeof id!=='string' || service.store.snapshot().tasks.find(t=>t.id===id)?.compose?.peerId)) throw new HippoError('TOOL_OPERATION_DENIED','请使用同伴消息联系独立 Agent')
    return JSON.stringify(await service.dispatch(body, exec.signal))
    }finally{done()}
  } })
  const extension = ctx.plugin({
    name: 'hippo-workbench',
    inject: ['tools', 'skills', 'mcpManager'],
    apply(plugin: Context) {
      workflows.register(plugin)
      plugin.tools.register(a2aTool)
      plugin.skills.register({
        name: 'hippo-workspace',
        provider: 'hippo-workbench',
        source: 'bundled',
        description: '查看 Hippo 工作区权限，接续协作任务并核对交付回执。',
        content: [
          'When coordinating in Hippo, use the workspace_info tool from hippo_workbench to check the current workspace identity and registered permissions.',
          'Use hippo_a2a with {"op":"snapshot"} to locate a registered task. Work only within the current workspace and use the task ID from that snapshot.',
          'Follow the registered task plan and retain its original evidence references. Verify the Runtime receipt before reporting a delivery as complete.',
          'Use the workspace memory panel to share a specific revision with the intended recipient.',
        ].join('\n'),
      })
      const name = 'hippo_workbench'
      if (!plugin.mcpManager.list().some(server => server.name === name)) {
        const policy = scope ? {
          workspaceId: scope.id, permission: scope.permission, collaboration: scope.collaboration,
          memberLimit: scope.members, requestLimit: scope.requests,
        } : { workspaceId: 'legacy' }
        plugin.mcpManager.register(name, {
          transport: 'stdio', command: config.node,
          args: [join(import.meta.dirname, 'workbench-mcp.mjs'), JSON.stringify(policy)],
        })
        workbenchExtension.mcp = name
      }
      workbenchExtension.active = true
    },
  })
  ctx.appReady!.onReady(async () => {
    await auth.await()
    await extension.await()
    await native.start()
    await fixture.start()
    await executor.initialize(config.home)
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(config.port, '127.0.0.1', () => resolve()) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new HippoError('SERVER_BIND', '工作台监听失败')
    origin = `http://127.0.0.1:${address.port}`
    writeFileSync(join(config.home, 'ready.tmp'), JSON.stringify({ origin, nativeOrigin:ctx.webApp.getAdvertisedUrl(), pid: process.pid, version: '1.2.0', kernel: 'hippocampus-agent-loop', carrier: process.env.HIPPO_CARRIER ?? 'development',
      productVersion:process.env.HIPPO_PRODUCT_VERSION,revision: process.env.HIPPO_PRODUCT_REVISION, dshBase: process.env.HIPPO_DSH_BASE,
      runtime:JSON.parse(process.env.HIPPO_RUNTIME_BUILD ?? '{}'), modelConnections: config.allowModelConnections }) + '\n')
    renameSync(join(config.home, 'ready.tmp'), join(config.home, 'ready.json'))
    process.stdout.write(JSON.stringify({ ready: true, origin }) + '\n')
    if(handoffs)void handoffs.recover().catch(error=>process.stderr.write('Handoff recovery: '+String(error)+'\n'))
    process.stdin.resume()
    process.stdin.on('end', shutdown)
    process.stdin.on('data', chunk => { if (chunk.toString().includes('shutdown')) void shutdown() })
  })
  ctx.effect(() => () => { process.stdin.removeAllListeners('end'); process.stdin.removeAllListeners('data'); return closeServices() }, 'hippo-workbench.lifecycle')
}
