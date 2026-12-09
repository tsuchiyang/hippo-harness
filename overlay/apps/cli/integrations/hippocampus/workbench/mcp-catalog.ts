import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-mcp-manager'
import type {} from '@deepseek-ai/dsh-settings'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { safeText } from './continuity.ts'
import { createHash } from 'node:crypto'
import { inside, samePath } from './composition-files.ts'
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { HippoError, object } from './state.ts'

type Service = {
  id:string; name:string; publisher:string; source:string; purpose:string; needs:string
  auth?:'oauth'|'token'; url?:string; pkg?:string; args?:string[]
}
const services:Service[] = [
  {id:'github',name:'GitHub MCP',publisher:'GitHub',source:'https://github.com/github/github-mcp-server',purpose:'读取仓库，处理 Issue 和拉取请求。',needs:'GitHub 帐号和具备相应仓库权限的访问令牌。',url:'https://api.githubcopilot.com/mcp/',auth:'token'},
  {id:'notion',name:'Notion MCP',publisher:'Notion',source:'https://developers.notion.com/guides/mcp/overview',purpose:'搜索、读取和更新获得授权的知识库页面。',needs:'Notion 帐号及页面访问权限，在浏览器完成授权。',url:'https://mcp.notion.com/mcp',auth:'oauth'},
  {id:'figma',name:'Figma MCP',publisher:'Figma',source:'https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/',purpose:'读取设计上下文并使用帐号支持的画布操作。',needs:'Figma 帐号与文件权限；可用工具和额度由该帐号决定。',url:'https://mcp.figma.com/mcp',auth:'oauth'},
  {id:'playwright',name:'Playwright MCP',publisher:'Microsoft',source:'https://github.com/microsoft/playwright-mcp',purpose:'用独立浏览器会话检查页面和交互。',needs:'本地 Node.js、Playwright MCP 与受支持的浏览器。',pkg:'@playwright/mcp',args:['--isolated']},
  {id:'chrome-devtools',name:'Chrome DevTools MCP',publisher:'Chrome DevTools',source:'https://github.com/ChromeDevTools/chrome-devtools-mcp',purpose:'检查 Chrome 中的页面、控制台、网络与性能。',needs:'本地 Node.js 和受支持的 Chrome。此模板使用隔离浏览器资料并关闭使用统计。',pkg:'chrome-devtools-mcp',args:['--isolated','--no-usage-statistics']},
  {id:'context7',name:'Context7',publisher:'Upstash',source:'https://github.com/upstash/context7',purpose:'查询特定软件库与版本的开发文档。',needs:'Context7 帐号和 API 密钥。',url:'https://mcp.context7.com/mcp',auth:'token'},
  {id:'rea',name:'REA · 本地就绪检查',publisher:'morluto / Hippo 只读适配',source:'https://github.com/morluto/rea/blob/main/docs/getting-started/installation.md',purpose:'查询本地 REA 包身份、版本和安装路径。',needs:'已安装 rea-agents。此模板仅提供包元数据。',pkg:'rea-agents'},
]
const exec = promisify(execFile)
const serviceName = (s:Service) => 'hippo-catalog-'+s.id
const secretName = (s:Service) => 'HIPPO_DESKTOP_'+createHash('sha256').update('hippo/mcp-catalog/'+s.id).digest('hex').slice(0,32).toUpperCase()

/** Directory reads inspect the local package metadata and the existing MCP manager without starting a service. */
export class McpCatalog {
  private changing:Promise<unknown> = Promise.resolve()
  constructor(private ctx:Context,private home:string,private idle:()=>boolean) {}
  private folder(service:Service) { return join(this.home,'mcp-packages',service.id) }
  private installed(service:Service) {
    if(!service.pkg)return undefined
    const root=this.folder(service), file=join(root,'node_modules',...service.pkg.split('/'),'package.json')
    if(!existsSync(file))return undefined
    const manifest=realpathSync.native(file)
    if(!samePath(root,realpathSync.native(root))||!inside(root,manifest))throw Error('本地扩展包不在托管目录中。')
    const pkg=JSON.parse(readFileSync(manifest,'utf8'))
    if(pkg.name!==service.pkg||typeof pkg.version!=='string')throw Error('扩展包身份或版本无法核实。')
    if(service.id==='rea')return {version:pkg.version,entry:manifest}
    const bin=typeof pkg.bin==='string'?pkg.bin:Object.values(object(pkg.bin))[0]
    if(typeof bin!=='string')throw Error('扩展包没有可运行的入口。')
    const packageRoot=resolve(manifest,'..'), entry=realpathSync.native(resolve(packageRoot,bin))
    if(!inside(packageRoot,entry))throw Error('扩展入口超出该包的目录。')
    return {version:pkg.version,entry}
  }
  private descriptor() {
    const descriptor=this.ctx.settings.describe({redactSecrets:true}).find(row=>row.ns==='mcp-manager')
    if(!descriptor)throw Error('当前工作台未加载 MCP 管理器。')
    return {revision:descriptor.revision, configured:object(object(descriptor.value).servers??{})}
  }
  private template(service:Service,entry?:string) {
    if(service.url) {
      const auth=service.auth==='oauth'
        ? {oauth:{credentialKey:'mcp-client/'+serviceName(service)}}
        : {headers:{Authorization:'Bearer ${credential:'+secretName(service)+'}'}}
      return {transport:'streamable-http',url:service.url,...auth,enabled:false,toolLoading:'on-demand'}
    }
    if(!entry)throw Error('请先安装本地服务包。')
    const args=service.id==='rea' ? [join(import.meta.dirname,'catalog-readiness-mcp.mjs'),entry] : [entry,...(service.args??[])]
    return {transport:'stdio',command:process.execPath,args,enabled:false,toolLoading:'on-demand'}
  }
  private owns(service:Service,config:Record<string,unknown>) {
    if(service.url)return config.transport==='streamable-http' && config.url===service.url
    if(config.transport!=='stdio'||config.command!==process.execPath||!Array.isArray(config.args))return false
    const [entry,manifest]=config.args
    return service.id==='rea' ? entry===join(import.meta.dirname,'catalog-readiness-mcp.mjs') && typeof manifest==='string' && inside(this.folder(service),manifest)
      : typeof entry==='string' && inside(this.folder(service),entry)
  }
  async dispatch(body:Record<string,unknown>,signal:AbortSignal) {
    if(body.op==='native.mcp-catalog') {
      const descriptor=this.descriptor(), live=this.ctx.mcpManager.list()
      const entries=await Promise.all(services.map(async s=>{
        const name=serviceName(s), server=live.find(row=>row.name===name)
        let local, dependencyError
        try { local=this.installed(s) } catch(error){ dependencyError=(error as Error).message }
        const configured=descriptor.configured[name], config=configured?object(configured):undefined
        const tokenReady=s.auth==='token' && (await this.ctx.credentials.describe(credentialRef(secretName(s)))).configured
        const status=server?.status
        const ours=!config || this.owns(s,config)
        return {...s,sourceType:'发布方文档',verified:'2026-11-26',server:name,transport:s.url?'streamable-http':'stdio',
          template:this.template(s,local?.entry??(s.id==='rea'?'<rea-agents>/package.json':'<'+s.pkg+'>/bin')),localVersion:local?.version??null,dependencyError,
          configured:Boolean(config),managed:ours,enabled:config?.enabled===true,state:status?.state??'unconfigured',
          authorization:server?.authorization?.phase??(s.auth==='token'?(tokenReady?'stored':'missing'):null),
          toolCount:status?.state==='connected'?status.toolCount:null,
          reason:server?.authorization?.lastError??(status&&'lastError' in status?status.lastError:undefined)}
      }))
      return {revision:descriptor.revision,entries}
    }
    const service=services.find(s=>s.id===body.id)
    if(!service)throw Error('没有这个目录服务。')
    const name=serviceName(service)
    if(body.op==='native.mcp-catalog-link'){
      if(body.kind==='source')return {url:service.source}
      const attempt=this.ctx.mcpManager.list().find(s=>s.name===name)?.authorization
      if(!service.url||service.auth!=='oauth'||body.kind!=='authorization'||attempt?.phase!=='waiting-browser'||!attempt.authorizationUrl)throw Error('没有待打开的授权页面。')
      return {url:attempt.authorizationUrl}
    }
    if(body.op!=='native.mcp-catalog-change')throw Error('未知目录操作。')
    const change=async()=>{
      signal.throwIfAborted()
      if(!this.idle())throw new HippoError('PROFILE_BUSY','当前工作台有执行中的任务。请在任务结束后修改连接。')
      const {revision,configured}=this.descriptor()
      if(body.revision!==revision)throw Error('MCP 配置已更改，请刷新。')
      const config=configured[name]?object(configured[name]):undefined,path=['servers',name]
      if(body.action==='install'||body.action==='uninstall'){
        if(!service.pkg)throw Error('远程服务不需要本地安装。')
        const installing=body.action==='install'
        if(!installing&&config)throw Error('请先移除连接，再卸载本地服务包。')
        const folder=this.folder(service), pnpm=process.env.HIPPO_PNPM
        if(!pnpm||!isAbsolute(pnpm)||!existsSync(pnpm))throw Error('当前安装缺少包管理器。')
        const parent=join(this.home,'mcp-packages')
        if(!samePath(this.home,realpathSync.native(this.home)))throw Error('工作台目录被重定向。')
        for(const path of [parent,folder]){
          mkdirSync(path,{recursive:true})
          if(!samePath(path,realpathSync.native(path)))throw Error('扩展托管目录被重定向。')
        }
        for(const name of ['package.json','pnpm-lock.yaml','.npmrc']){
          const file=join(folder,name),info=lstatSync(file,{throwIfNoEntry:false})
          if(info&&(!info.isFile()||info.nlink!==1||!samePath(file,realpathSync.native(file))))throw Error('扩展配置文件被重定向。')
        }
        if(!existsSync(join(folder,'package.json')))writeFileSync(join(folder,'package.json'),JSON.stringify({name,private:true})+'\n',{flag:'wx'})
        const operation=installing?['add','--ignore-scripts','--save-exact']:['remove','--config.ignore-scripts=true']
        try {
          await exec(process.execPath,[pnpm,'--dir',folder,'--ignore-workspace',...operation,service.pkg],{cwd:folder,signal,windowsHide:true,maxBuffer:1024*1024})
        }catch(error){
          if(signal.aborted)throw signal.reason
          const e=error as {stderr?:string;stdout?:string;message:string}
          throw Error(safeText((e.stderr||e.stdout||e.message).trim(),950))
        }
        return {installed:this.installed(service)?.version}
      }
      if(config && !this.owns(service,config))throw Error('已存在同名自定义连接，请使用自定义连接页面管理。')
      if(body.action==='prepare'){
        if(config)return {saved:true}
        await this.ctx.settings.mutate('mcp-manager',[{op:'set',path,value:this.template(service,this.installed(service)?.entry)}],revision)
      }else if(body.action==='credential'){
        if(!config)throw Error('请先添加该服务的连接配置。')
        if(service.auth!=='token'||typeof body.secret!=='string'||!body.secret.trim()||body.secret.length>8192||/[\r\n]/u.test(body.secret))throw Error('请输入此服务的有效凭据。')
        await this.ctx.credentials.set(credentialRef(secretName(service)),body.secret.trim())
      }else{
        if(!config)throw Error('请先添加该服务的连接配置。')
        if(body.action==='authorize'&&service.auth==='oauth'){
          const attempt=await this.ctx.mcpManager.startAuthorization(name)
          return {phase:attempt.phase,reason:attempt.lastError}
        }
        if(body.action==='sign-out'&&service.auth==='oauth'){await this.ctx.mcpManager.signOut(name);return {saved:true}}
        if(body.action==='connect'||body.action==='stop'){
          if(body.action==='connect'&&service.auth==='token'&&!(await this.ctx.credentials.describe(credentialRef(secretName(service)))).configured)throw Error('请先保存当前服务凭据。')
          if(body.action==='connect'&&service.pkg&&!this.installed(service))throw Error('此连接需要的本地包已丢失。请重新安装。')
          await this.ctx.settings.mutate('mcp-manager',[{op:'set',path:[...path,'enabled'],value:body.action==='connect'}],revision)
        }else if(body.action==='remove'){
          if(service.auth==='oauth')await this.ctx.mcpManager.signOut(name)
          await this.ctx.settings.mutate('mcp-manager',[{op:'unset',path}],revision)
          if(service.auth==='token')await this.ctx.credentials.unset(credentialRef(secretName(service)))
        }
        else throw Error('未知连接操作。')
      }
      return {saved:true}
    }
    const pending=this.changing.then(change);this.changing=pending.catch(()=>{});return pending
  }
}
