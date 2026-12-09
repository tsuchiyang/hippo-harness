import { manageSkills } from './skill-settings.ts'
import { ModelSettings } from './model-settings.ts'
import { McpCatalog } from './mcp-catalog.ts'
import type {} from '@deepseek-ai/dsh-plugin-manager'
import { unlinkSync } from 'node:fs'
/** Desktop controls over this profile's live DSH services. No Agent or model is created for discovery. */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-mcp-manager'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-tools'
import type { Workspace } from './workspace-catalog.ts'
import * as CodexHooks from '@deepseek-ai/dsh-hooks-codex'
import * as ClaudeHooks from '@deepseek-ai/dsh-hooks-claude-code'
import { parseCodexConfig } from '@deepseek-ai/dsh-hooks-codex/src/config.ts'
import { parseClaudeCodeConfig } from '@deepseek-ai/dsh-hooks-claude-code/src/config.ts'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { plainDirectory } from './composition-files.ts'
import { HippoError, object } from './state.ts'

const codexEvents = ['SessionStart','UserPromptSubmit','PreToolUse','PostToolUse','Stop']
const claudeEvents = [...codexEvents, 'SubagentStart','SubagentStop']
type Dialect = 'codex' | 'claude'
function dialect(input: unknown): Dialect {
  if (input !== 'codex' && input !== 'claude') throw new Error('请选择钩子格式')
  return input
}
function component(name: unknown): string {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,95}$/iu.test(name) || ['constructor','prototype','__proto__'].includes(name)) throw new Error('名称无效')
  return name
}
export class NativeControls {
  private bridges = new Map<Dialect, Fiber>()
  private changing = Promise.resolve()
  readonly models: ModelSettings
  private readonly mcpCatalog: McpCatalog
  constructor(private ctx: Context, private home: string, private workbench: { active: boolean; mcp?: string },
    private scope?: Pick<Workspace,'id'|'name'|'project'|'permission'>, private profileIdle: () => boolean = () => true,
    private protectedProject: (project:string) => boolean = () => false) {
    this.models=new ModelSettings(ctx,home,scope?.id)
    this.mcpCatalog=new McpCatalog(ctx,home,this.profileIdle)
  }
  private permissions(project?:unknown) {
    const service=this.ctx.get('permissionPresets')
    const catalog=service?.catalog()
    const descriptor=this.ctx.settings.describe({redactSecrets:true}).find(entry=>entry.ns==='permission')
    const options=(catalog?.options ?? []).map(option=>({...option,...service!.resolve(option.value)}))
    const workspace=this.scope ? {id:this.scope.id,name:this.scope.name,project:this.scope.project,permission:this.scope.permission} : null
    return {options,protectedProject:!workspace&&typeof project==='string'&&!!project&&this.protectedProject(project),
      defaults:catalog?.defaultOptions.map(option=>option.value) ?? [],
      defaultPreset:catalog?.defaultPreset ?? null,revision:descriptor?.revision ?? null,workspace}
  }
  private async toolsForPreset(preset: unknown) {
    const lease=await this.ctx.agentPresets.acquireScope(typeof preset==='string' && preset ? preset : undefined)
    try { return this.ctx.tools.definitions(lease.key).map(tool=>tool.name).sort() }
    finally { await lease[Symbol.asyncDispose]() }
  }
  private file(kind: Dialect) { return join(this.home, kind + '-hooks.json') }
  private document(kind: Dialect) {
    const path = this.file(kind)
    const raw = existsSync(path) ? readFileSync(path, 'utf8') : '{"hooks":{}}'
    return { enabled:!existsSync(path+'.disabled'), document: JSON.parse(raw), revision: createHash('sha256').update(raw).digest('hex'), events: kind === 'codex' ? codexEvents : claudeEvents }
  }
  private async mount(kind: Dialect) {
    const previous = this.bridges.get(kind)
    if (previous) { await previous.dispose(); this.bridges.delete(kind) }
    if (!existsSync(this.file(kind)) || existsSync(this.file(kind)+'.disabled')) return
    const plugin = kind === 'codex' ? CodexHooks : ClaudeHooks
    const bridge = this.ctx.plugin(plugin, { configPath: this.file(kind) })
    this.bridges.set(kind, bridge)
    await bridge.await()
  }
  async start() {
    for (const kind of ['codex','claude'] as const) await this.mount(kind)
  }
  private async saveHooks(body: Record<string, unknown>) {
    const kind = dialect(body.dialect), previous = this.document(kind)
    if (previous.revision !== body.revision) throw new HippoError('HOOKS_CONFLICT','钩子已在其他窗口更新，请重新打开')
    const doc = object(body.document), entries = object(doc.hooks)
    for (const [event, groups] of Object.entries(entries)) {
      if (!previous.events.includes(event) || !Array.isArray(groups)) throw new Error('此格式不支持该钩子事件')
      for (const item of groups) {
        const group = object(item)
        if (group.matcher != null && typeof group.matcher !== 'string') throw new Error('匹配条件无效')
        if (!Array.isArray(group.hooks)) throw new Error('缺少钩子命令')
        for (const value of group.hooks) {
          const hook = object(value)
          if (hook.type !== 'command' || typeof hook.command !== 'string' || !hook.command.trim() || hook.async === true && kind === 'codex') throw new Error('请输入此格式支持的命令钩子')
        }
      }
    }
    const target = this.file(kind)
    const validated = kind === 'codex' ? parseCodexConfig(doc) : parseClaudeCodeConfig(doc)
    if (validated.skipped.length) throw new Error(validated.skipped.map(s => 'reason' in s ? s.reason : s.type).join('、'))
    const replace = (value: unknown) => { writeFileSync(target + '.tmp',JSON.stringify(value,null,2) + '\n',{mode:0o600}); renameSync(target + '.tmp',target) }
    replace(doc)
    try { await this.mount(kind) }
    catch (error) { replace(previous.document); await this.mount(kind); throw error }
    return this.document(kind)
  }
  async dispatch(body: Record<string, unknown>, signal: AbortSignal) {
    if (String(body.op).startsWith('native.mcp-catalog')) return this.mcpCatalog.dispatch(body,signal)
    if (['native.plugin-change','native.setting','native.setting-field','native.toggle-hooks','native.save-hooks','native.mcp-edit','native.mcp-restart'].includes(String(body.op)) && !this.profileIdle()) {
      throw new HippoError('PROFILE_BUSY','当前工作台有执行中的任务。请在任务结束后修改运行组件。')
    }
    switch (body.op) {
      case 'settings.permissions': return this.permissions(body.project)
      case 'settings.permission-tools': return this.toolsForPreset(body.preset)
      case 'settings.permission-default': {
        const policy=this.permissions()
        if (this.scope) throw new HippoError('WORKSPACE_PERMISSION','工作区使用登记时的权限。')
        if (typeof body.preset!=='string'||!policy.defaults.includes(body.preset)) throw new HippoError('PERMISSION_MODE','请选择当前可用的默认权限。')
        if (typeof body.revision!=='number'||body.revision!==policy.revision) throw new HippoError('SETTINGS_CONFLICT','默认权限已更改，请重新读取。')
        await this.ctx.settings.mutate('permission',[{op:'set',path:['defaultPreset'],value:body.preset}],body.revision)
        return this.permissions()
      }
      case 'settings.extensions': {
        const bundles=(await this.ctx.pluginManager.listBundles()).filter(bundle=>bundle.installed||bundle.optional||bundle.installTarget)
          .filter(bundle=>!['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app'].includes(bundle.name))
        return {bundles,builtIns:this.workbench.active?[{id:'hippo-workbench',label:'Hippo 工作区',description:'任务协作与工作区能力'}]:[]}
      }
      case 'native.model-profiles': return this.models.list()
      case 'native.model-save': return this.models.save(body)
      case 'native.model-discover': return this.models.discover(component(body.id),signal,body.baseURL===undefined?undefined:body)
      case 'native.skill-manage': return manageSkills(this.home,body)
      case 'native.plugin-list': {
        const [bundles,plugins]=await Promise.all([this.ctx.pluginManager.listBundles(),this.ctx.pluginManager.listPlugins()])
        return {bundles,plugins,builtIns:this.workbench.active?[{id:'hippo-workbench',label:'Hippo 工作区',description:'任务协作与工作区能力'}]:[]}
      }
      case 'native.component': {
        const entry=(await this.ctx.pluginManager.listPlugins()).find(item=>item.entryId===body.id)
        if (!entry) throw new HippoError('COMPONENT_CHANGED','组件目录已更改，请重新读取。')
        const name=entry.moduleName
        if (!/^(?:@[\w.-]+\/)?[\w.-]+$/u.test(name))return {module:name}
        const packageName=name
        for (const anchor of [join(this.home,'dsh','profiles','hippo-workbench','package.json'),import.meta.url]) {
          const resolver=createRequire(anchor)
          let entrypoint
          try { entrypoint=resolver.resolve(packageName) }
          catch (error) { if ((error as NodeJS.ErrnoException).code==='MODULE_NOT_FOUND'||(error as NodeJS.ErrnoException).code==='ERR_PACKAGE_PATH_NOT_EXPORTED') continue; throw error }
          let directory=dirname(entrypoint)
          while (directory!==dirname(directory)) {
            const file=join(directory,'package.json')
            if (existsSync(file)) {
              const pkg=JSON.parse(readFileSync(file,'utf8'))
              if (pkg.name===packageName) return {module:name,file,version:pkg.version,license:typeof pkg.license==='string'?pkg.license:undefined,
                dependencies:Object.keys(pkg.dependencies??{}).sort(),peers:Object.keys(pkg.peerDependencies??{}).sort()}
            }
            directory=dirname(directory)
          }
        }
        return {module:name}
      }
      case 'native.plugin-change': {
        const m=this.ctx.pluginManager, name=String(body.name||'').trim()
        const registry=typeof body.registry==='string'&&body.registry?new URL(body.registry):undefined
        if(registry&&(registry.username||registry.password||registry.search||registry.hash||!(registry.protocol==='https:'||registry.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(registry.hostname))))throw Error('请输入 HTTPS 或本机注册表地址')
        if(!name||name.length>2048)throw Error('请选择一个有效的包')
        if(body.action==='install')return m.installBundle(name,{enabled:true,...(registry?{registry:registry.href}:{})})
        if(body.action==='update')return m.updateBundle(name,String(body.version||''),registry?{registry:registry.href}:{})
        if(body.action==='remove')return m.removeBundle(name)
        if(body.action==='toggle')return m.setBundleEnabled(name,body.enabled===true)
        if(body.action==='entry'){
          const entry=(await m.listPlugins()).find(p=>p.entryId===name)
          if(!entry?.entryId||entry.readOnlyReason)throw Error('此插件由当前配置保护')
          return m.setPluginEnabled(entry.entryId,body.enabled===true)
        }
        throw Error('未知的插件操作')
      }
      case 'native.toggle-hooks': {
        const kind=dialect(body.dialect)
        const flip=async()=>{
          const f=this.file(kind)+'.disabled'
          if(body.enabled===true&&existsSync(f))unlinkSync(f)
          if(body.enabled!==true)writeFileSync(f,'disabled\n',{mode:0o600})
          await this.mount(kind);return this.document(kind)
        }
        const op=this.changing.then(flip);this.changing=op.then(()=>{},()=>{});return op
      }
      case 'native.setting-field': {
        const ns=component(body.ns),path=Array.isArray(body.path)?body.path.map(component):[]
        if(!path.length||!Number.isSafeInteger(body.revision))throw Error('设置版本或字段无效')
        const descriptor=this.ctx.settings.describe({redactSecrets:true}).find(s=>s.ns===ns)
        if(!descriptor||descriptor.secrets?.some(s=>s.set&&s.path.slice(0,path.length).every((v,i)=>v===path[i])))throw Error('请单独编辑此字段，已有保密项不能被覆盖')
        await this.ctx.settings.mutate(ns,[{op:'set',path,value:body.value}],Number(body.revision))
        return {saved:true}
      }
      case 'native.permission-catalog': return this.ctx.get('permissionPresets')?.catalog() ?? { options: [], defaultOptions: [], defaultPreset: '' }
      case 'native.permission-presets': return this.ctx.get('permissionPresets')?.names ?? []
      case 'native.settings':
        return this.ctx.settings.describe({redactSecrets:true}).map(({ns,value,revision,secrets}) => ({ns,value,revision,secrets}))
      case 'native.setting': {
        const ns = component(body.ns), key = component(body.key)
        if (!Number.isSafeInteger(body.revision)) throw new Error('设置版本无效')
        if (!['string','number','boolean'].includes(typeof body.value)) throw new Error('设置值无效')
        await this.ctx.settings.update(ns,{[key]:body.value},Number(body.revision))
        return {saved:true}
      }
      case 'native.presets': return this.ctx.agentPresets.compositionInventory()
      case 'native.skills': {
        const cwd = body.project ? await plainDirectory(String(body.project)) : undefined
        const lease = await this.ctx.agentPresets.acquireScope()
        try { return await this.ctx.skills.list({cwd,signal,scope:lease.key}) }
        finally { await lease[Symbol.asyncDispose]() }
      }
      case 'native.hooks': return this.document(dialect(body.dialect))
      case 'native.save-hooks': {
        const saved = this.changing.then(() => this.saveHooks(body))
        this.changing = saved.then(() => {},() => {})
        return saved
      }
      case 'native.mcp': {
        const descriptor = this.ctx.settings.describe({redactSecrets:true}).find(row => row.ns === 'mcp-manager')
        if (!descriptor) throw new Error('DSH 未加载 MCP 设置')
        const config=object(descriptor.value), entries=object(config.servers ?? {})
        const servers=this.ctx.mcpManager.list().map(server => {
          if(server.name===this.workbench.mcp)return {...server,builtIn:true}
          const value=entries[server.name]
          if (!value) return server
          const {transport,command,args,url}=object(value)
          return {...server,connection:{transport,command,args,url}}
        })
        return {servers,revision:descriptor.revision}
      }
      case 'native.mcp-edit': {
        const name = component(body.name)
        if(name===this.workbench.mcp)throw new HippoError('BUILT_IN_MCP','此服务由 Hippo 工作区提供')
        if (!Number.isSafeInteger(body.revision)) throw new Error('MCP 配置版本无效')
        const path = ['servers',name], revision = Number(body.revision)
        if (body.action === 'remove') await this.ctx.settings.mutate('mcp-manager',[{op:'unset',path}],revision)
        else if (body.action === 'toggle') await this.ctx.settings.mutate('mcp-manager',[{op:'set',path:[...path,'enabled'],value:body.enabled === true}],revision)
        else if (body.action === 'edit') {
          if (body.transport === 'stdio' && typeof body.command === 'string' && body.command.trim() && Array.isArray(body.args) && body.args.every(v=>typeof v==='string')) {
            await this.ctx.settings.mutate('mcp-manager',[{op:'set',path:[...path,'command'],value:body.command},{op:'set',path:[...path,'args'],value:body.args as string[]}],revision)
          } else if (body.transport === 'streamable-http' && typeof body.url === 'string') {
            await this.ctx.settings.mutate('mcp-manager',[{op:'set',path:[...path,'url'],value:body.url}],revision)
          } else throw new Error('请填写 MCP 连接参数')
        } else if (body.action === 'add') {
          if (this.ctx.mcpManager.list().some(s => s.name === name && s.configured)) throw new Error('此名称已存在')
          const entry = body.transport === 'stdio' && typeof body.command === 'string' && body.command.trim() && Array.isArray(body.args) && body.args.every(s => typeof s === 'string')
            ? {transport:'stdio',command:body.command,args:body.args as string[],enabled:true} as const
            : body.transport === 'streamable-http' && typeof body.url === 'string' ? {transport:'streamable-http',url:body.url,enabled:true} as const : undefined
          if (!entry) throw new Error('请填写 MCP 连接参数')
          await this.ctx.settings.mutate('mcp-manager',[{op:'set',path,value:{...entry}}],revision)
        } else throw new Error('未知 MCP 操作')
        return {saved:true}
      }
      case 'native.mcp-probe': return this.ctx.mcpManager.probe(component(body.name),{signal})
      case 'native.mcp-restart': await this.ctx.mcpManager.restart(component(body.name)); return {restarted:true}
      default: throw new Error('未知的 DSH 操作')
    }
  }
}
