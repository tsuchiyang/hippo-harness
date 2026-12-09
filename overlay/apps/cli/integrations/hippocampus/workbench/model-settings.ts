import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { discoverEndpointModels, type PiAiDiscoveredModel } from '../../../../../packages/llm/llm-pi-ai/src/discovery.ts'
import { createHash,randomBytes } from 'node:crypto'
import { object } from './state.ts'
import {providerProtocols} from './provider-wire.ts'
import {ModelLinks} from './model-inheritance.ts'
import {desktopReference} from '../../../../../packages/credentials/credentials-local/src/windows-secret.ts'
import {HippoError} from './state.ts'
import {CatalogReads} from './catalog-read.ts'
import type {Resources} from './resource-scheduler.ts'
import {readFileSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {writeDesktopDocument} from './desktop-settings.ts'

const ns='llm-pi-ai'
const ownedRef=(id:unknown):id is string=>typeof id==='string'&&/^HIPPO_DESKTOP_[0-9A-F]{32}$/u.test(id)
const deepSeekModels = new Set(['deepseek-flash', 'deepseek-v4-pro'])
const deepSeekEfforts = ['low', 'high', 'max']

/** An offline fallback for configured routes to the official DeepSeek API. */
function knownEfforts(baseURL: unknown, api: unknown, model: string) {
  if (typeof baseURL !== 'string' || !deepSeekModels.has(model)) return undefined
  let url: URL
  try { url = new URL(baseURL) } catch { return undefined }
  if (url.origin !== 'https://api.deepseek.com' || url.username || url.password || url.search || url.hash) return undefined
  const path = url.pathname.replace(/\/$/, '')
  if (api === 'anthropic-messages' ? path === '/anthropic' || path === '/anthropic/v1'
    : (api === 'openai-completions' || api === 'openai-responses') && (path === '' || path === '/v1')) {
    return deepSeekEfforts
  }
  return undefined
}

function effortFields(levels: readonly string[]) {
  return {reasoningEfforts:Object.fromEntries(levels.map(level => [level,level]))}
}

function connectionFields(body:Record<string,unknown>){
  const addressError='请选择协议，并输入 HTTPS 或本机 HTTP 地址'
  let base: URL
  try { base=new URL(String(body.baseURL)) } catch { throw Error(addressError) }
  const api=String(body.api)
  if(!providerProtocols.some(p=>p===api)||base.username||base.password||base.hash||base.search||!(base.protocol==='https:'||base.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(base.hostname)))throw Error(addressError)
  const key=typeof body.key==='string'?body.key.trim():''
  if(key&&!/^[\x21-\x7e]{1,4096}$/.test(key))throw Error('API Key 格式无效')
  return {baseURL:base.href.replace(/\/$/,''),api,key}
}

const publicHeader=/^(openai-(organization|project)|anthropic-(version|beta)|x-client-[a-z0-9-]+|http-referer|x-title)$/iu
function deploymentHeaders(value:unknown,visibleOnly=false){
  const fields=Object.entries(object(value??{})),headers:Record<string,string>={}
  if(fields.length>48)throw Error('提供方请求头数量超出范围')
  for(const [key,raw] of fields){
    if(!publicHeader.test(key)){if(visibleOnly)continue;throw Error('仅可保存组织、项目、版本和客户端标识请求头。鉴权请使用本地凭据。')}
    if(typeof raw!=='string'||!/^[\x20-\x7e]{1,512}$/u.test(raw))throw Error('提供方请求头的值无效')
    headers[key.toLowerCase()]=raw
  }
  return headers
}

function checkCredentialTarget(key:string,baseURL:string,previous:Record<string,unknown>){
  if(!key&&previous.apiKeyEnv&&previous.baseURL&&new URL(String(previous.baseURL)).href.replace(/\/$/,'')!==baseURL){
    throw Error('修改凭据的目标地址时，请重新输入该地址的凭据')
  }
}

export class ModelSettings {
  private discovered?: {provider:string; baseURL:string; api:unknown; models:ReadonlyMap<string,PiAiDiscoveredModel>}
  private readonly catalogs=new CatalogReads()
  private readonly owner:string
  private readonly cleanupFile?:string
  private changes:Promise<void>=Promise.resolve()
  private readonly orphanRefs=new Set<string>()

  readonly links?:ModelLinks
  constructor(private ctx:Context,home?:string,scope?:string){
    this.owner=scope??'legacy'
    if(home){
      this.cleanupFile=join(home,'managed-credential-retirement.json')
      try {
        const refs=JSON.parse(readFileSync(this.cleanupFile,'utf8'))
        if(!Array.isArray(refs)||!refs.every(ownedRef))throw Error('凭据清理记录无效')
        for(const ref of refs)this.orphanRefs.add(ref)
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
      this.links=new ModelLinks(home,scope??'legacy')
      ctx.on('settings/document-updated',namespace=>{if(namespace===ns){this.links!.revoke();delete this.discovered}})
      ctx.on('credentials/reference-updated',ref=>{
        this.links!.revoke(ref)
        const profiles=object(object(this.section()?.value??{}).providers??{})
        for(const [id,profile] of Object.entries(profiles))if(object(profile).apiKeyEnv===ref){
          this.catalogs.revoke('dsh:'+id)
          if(this.discovered?.provider===id)delete this.discovered
        }
      })
    }
  }
  bindResources(resources:Resources){this.catalogs.activity=resources.activity}
  private section(){return this.ctx.settings.describe({redactSecrets:true}).find(x=>x.ns===ns)}
  private serial<T>(fn:()=>Promise<T>){
    const result=this.changes.then(fn)
    this.changes=result.then(()=>{},()=>{})
    return result
  }
  private remember(refs:unknown[],remove=false){
    const next=new Set(this.orphanRefs)
    for(const ref of refs)if(ownedRef(ref)){
      if(remove)next.delete(ref);else next.add(ref)
    }
    if(next.size===this.orphanRefs.size&&[...next].every(ref=>this.orphanRefs.has(ref)))return
    if(this.cleanupFile){
      if(next.size)writeDesktopDocument(this.cleanupFile,[...next])
      else unlinkSync(this.cleanupFile)
    }
    this.orphanRefs.clear();for(const ref of next)this.orphanRefs.add(ref)
  }
  private async retire(){
    if(!this.orphanRefs.size)return false
    const section=this.section()
    if(!section)return true
    const live=new Set(Object.values(object(object(section.value).providers??{})).map(row=>object(row).apiKeyEnv))
    for(const ref of [...this.orphanRefs]){
      try {
        if(!live.has(ref))await this.ctx.credentials.unset(credentialRef(ref))
        this.remember([ref],true)
      }catch{ /* The durable reference is retried on the next settings read or save. */ }
    }
    return this.orphanRefs.size>0
  }
  private inherited(provider:string,model:string,ref:string){
    const route=this.links?.get(provider,model)
    if(!route||route.credentialRef!==ref)return false
    try{return Boolean(this.links?.validate(route))}catch(error){if(error instanceof HippoError&&error.code==='MODEL_SCOPE')return false;throw error}
  }
  async list(){
    const credentialCleanupPending=await this.serial(()=>this.retire())
    const section=this.section()
    const profiles=object(object(section?.value??{}).providers??{})
    const rows=await Promise.all(Object.entries(profiles).map(async ([id,value])=>{
      const p=object(value), ref=typeof p.apiKeyEnv==='string'?credentialRef(p.apiKeyEnv):undefined
      const models=Array.isArray(p.models)?p.models.map(v=>object(v)).map(m=>({id:m.id,name:m.name,contextWindow:m.contextWindow,maxTokens:m.maxTokens,input:m.input})):undefined
      return {id,name:p.displayName||id,baseURL:p.baseURL||'',api:p.api||'',models:models??[],headers:deploymentHeaders(p.headers,true),
        discovered:this.discovered?.provider===id&&this.discovered.baseURL===p.baseURL&&this.discovered.api===p.api,
        configured:ref?((await this.ctx.credentials.describe(ref)).configured||models?.some(m=>typeof m.id==='string'&&this.inherited(id,m.id,ref))===true):null}
    }))
    return {rows,revision:section?.revision,available:!!section,credentialCleanupPending,native:this.ctx.llm.listProviders().map(p=>({id:p.id,name:p.name}))}
  }
  save(body:Record<string,unknown>){
    return this.serial(async()=>{
      let result
      try {result=await this.update(body)}catch(error){await this.retire();throw error}
      return {...result,credentialCleanupPending:await this.retire()}
    })
  }
  private async update(body:Record<string,unknown>){
    const section=this.section()
    if(!section||section.revision!==body.revision)throw Error('模型设置已变化或原生模型插件未加载')
    const id=String(body.id||'').trim()
    if(!/^[a-z][a-z0-9-]{0,62}$/.test(id)||['constructor','prototype'].includes(id))throw Error('提供方 ID 只支持小写字母、数字和连字符')
    const profiles=object(object(section.value).providers??{}),previous=object(profiles[id]??{})
    if(body.action==='remove'){
      this.remember([previous.apiKeyEnv])
      await this.ctx.settings.mutate(ns,[{op:'unset',path:['providers',id]}],section.revision)
      return {saved:true,id}
    }
    const {baseURL,api,key}=connectionFields(body),name=String(body.name||id).trim()
    checkCredentialTarget(key,baseURL,previous)
    const ids=new Set(String(body.models||'').split(/[\n,]/).map(s=>s.trim()).filter(Boolean))
    if(!ids.size)throw Error('请先测试连接获取模型 ID，或手动填写')
    if(ids.size>300||[...ids].some(x=>x.length>192))throw Error('最多保存 300 个模型，每个模型 ID 最长 192 个字符')
    const sameProtocol=previous.api===api && previous.baseURL===baseURL
    const oldModels=sameProtocol&&Array.isArray(previous.models)?previous.models.map(x=>object(x)):[]
    const discovered=this.discovered
    const sameCatalog=discovered?.provider===id&&discovered.baseURL===baseURL&&discovered.api===api
    const models=Array.from(ids,modelId=>{
      const saved=oldModels.find(model=>model.id===modelId)
      const info=sameCatalog?discovered.models.get(modelId):undefined
      const levels=info?.effortLevels??knownEfforts(baseURL,api,modelId)
      return {...(info?.contextWindow?{contextWindow:info.contextWindow}:{}),...(info?.maxTokens?{maxTokens:info.maxTokens}:{}),
        ...(info?.inputModalities?{input:info.inputModalities}:{}),...saved,id:modelId,...(!saved?.reasoningEfforts&&levels?.length?effortFields(levels):{})}
    })
    const ref=key?credentialRef('HIPPO_DESKTOP_'+randomBytes(16).toString('hex').toUpperCase()):undefined
    const oldHeaders=object(previous.headers??{})
    if(previous.baseURL&&previous.baseURL!==baseURL && Object.keys(oldHeaders).some(k=>!publicHeader.test(k)))throw Error('旧配置包含受保护请求头，请新建提供方并授权新地址')
    const headers=body.headers===undefined?undefined:{...Object.fromEntries(Object.entries(oldHeaders).filter(([k])=>!publicHeader.test(k))),...deploymentHeaders(body.headers)}
    const fields={displayName:name,baseURL,api,models,...(headers?{headers}:{}),...(ref?{apiKeyEnv:ref}:{})}
    if(ref){
      this.remember([ref,previous.apiKeyEnv])
      await this.ctx.credentials.set(ref,key)
    }
    const obsolete=sameProtocol?[]:['modelOverrides','compat','reasoning','thinkingBudgets'].filter(k=>previous[k]!==undefined).map(k=>({op:'unset' as const,path:['providers',id,k]}))
    await this.ctx.settings.mutate(ns,[...obsolete,...Object.entries(fields).map(([k,value])=>({op:'set' as const,path:['providers',id,k],value}))],section.revision)
    return {saved:true,id}
  }
  async discover(id:string,signal:AbortSignal,draft?:Record<string,unknown>) {
    const section=this.section();if(!section)throw Error('当前 profile 未加载该模型服务')
    const row=object(object(object(section.value).providers??{})[id]??{})
    const {baseURL,api,key}=draft?connectionFields(draft):{baseURL:row.baseURL,api:row.api,key:''}
    if(typeof baseURL!=='string')throw Error('请输入提供方地址')
    if(draft)checkCredentialTarget(key,baseURL,row)
    const ref=!key&&typeof row.apiKeyEnv==='string'?credentialRef(row.apiKeyEnv):undefined
    const saved=ref?await this.ctx.credentials.resolve(ref):undefined
    if(ref&&!saved?.value)throw Error('当前连接的凭据已不可用')
    const apiKey=key||saved?.value
    const headers=draft?.headers!==undefined?deploymentHeaders(draft.headers):deploymentHeaders(row.headers,true)
    const signature=JSON.stringify(row)
    const authorize=async()=>{
      const current=this.section()
      if(!current||JSON.stringify(object(object(object(current.value).providers??{})[id]??{}))!==signature||
          ref&&(await this.ctx.credentials.resolve(ref))?.value!==saved?.value)throw Error('模型连接权限已变更，请重新读取目录')
    }
    const discovered=await discoverEndpointModels({baseURL,...(typeof api==='string'?{api}:{}),...(apiKey?{apiKey}:{}),signal},()=>({
      headers,resolveApiKey:async()=>undefined,readCatalog:(url,init)=>this.catalogs.get(url,new Headers(init.headers),signal,
        {space:this.owner,connectionRef:/^[a-z][a-z\d-]{0,62}$/u.test(id)?'dsh:'+id:'draft',revision:createHash('sha256').update(signature).digest('hex'),authorize}),
    }))
    await authorize()
    const models=new Map<string,PiAiDiscoveredModel>()
    for(const model of discovered)if(!models.has(model.id))models.set(model.id,model)
    signal.throwIfAborted()
    this.discovered={provider:id,baseURL,api,models}
    return [...models.values()]
  }

  async fillKnownEfforts(provider:string,modelId:string){
    const section=this.section()
    if(!section)return
    const row=object(object(object(section.value).providers??{})[provider]??{})
    if(!Array.isArray(row.models))return
    const levels=knownEfforts(row.baseURL,row.api,modelId)
    if(!levels)return
    const models=row.models.map(model=>object(model))
    const model=models.find(item=>item.id===modelId)
    if(!model||model.reasoningEfforts!==undefined)return
    const updated=models.map(item=>item===model?{...item,...effortFields(levels)}:item)
    try{
      await this.ctx.settings.mutate(ns,[{op:'set',path:['providers',provider,'models'],value:updated}],section.revision)
    }catch(error){
      if(this.section()?.revision===section.revision)throw error
    }
    return true
  }
  exportRoute(selected:string){
    if(!selected.startsWith('dsh:'))return null
    const [,p,m]=selected.split(':'),provider=decodeURIComponent(p!),model=decodeURIComponent(m!)
    const section=this.section(),row=object(object(object(section?.value??{}).providers??{})[provider]??{})
    const entry=Array.isArray(row.models)?row.models.map(v=>object(v)).find(v=>v.id===model):undefined
    if(!this.links||!entry||typeof row.baseURL!=='string'||typeof row.api!=='string'||!providerProtocols.some(v=>v===row.api))
      throw new HippoError('MODEL_SCOPE','此模型没有可委派的明确部署配置，请在目标工作区配置同一模型')
    const inherited=this.links.get(provider,model)
    if(inherited&&inherited.credentialRef===row.apiKeyEnv&&inherited.baseURL===row.baseURL&&inherited.api===row.api)return this.links.validate(inherited)
    const headers=deploymentHeaders(row.headers)
    const options=Object.fromEntries(Object.entries(entry).filter(([key])=>['id','name','contextWindow','maxTokens','reasoning','reasoningEfforts','input','compat'].includes(key)))
    return this.links.grant({owner:this.links.owner,provider,model,displayName:String(row.displayName??provider),api:row.api,baseURL:row.baseURL,
      ...(typeof row.apiKeyEnv==='string'?{credentialRef:row.apiKeyEnv}:{}),headers,modelOptions:options})
  }
  async inheritRoute(value:unknown,requireSameAccount=false){
    if(value===null)return
    if(!this.links)throw new HippoError('MODEL_SCOPE','工作区不支持继承模型')
    const route=this.links.validate(value)
    const section=this.section()
    if(!section)throw new HippoError('MODEL_SCOPE','目标工作区未启用提供方适配器')
    const profiles=object(object(section.value).providers??{})
    const existing=object(profiles[route.provider]??{})
    if(Object.keys(existing).length){
      if(existing.baseURL!==route.baseURL||existing.api!==route.api)throw new HippoError('MODEL_ROUTE_CONFLICT','目标工作区具有同名但协议或地址不同的模型服务')
      if(requireSameAccount&&existing.apiKeyEnv!==route.credentialRef)throw new HippoError('MODEL_ROUTE_CONFLICT','目标已用其他账户配置同名模型，请选择原工作区或另一目标')
      const linked=this.links.get(route.provider,route.model)
      if(linked&&linked.credentialRef===existing.apiKeyEnv&&(linked.owner!==route.owner||linked.credentialRef!==route.credentialRef))
        throw new HippoError('MODEL_ROUTE_CONFLICT','目标工作区的同名模型已绑定其他来源凭据')
      if(Array.isArray(existing.models)&&existing.models.some(v=>object(v).id===route.model)){
        if(linked&&linked.credentialRef===existing.apiKeyEnv)this.links.adopt(route)
        return
      }
    }
    if(!Object.keys(existing).length && (!route.credentialRef||!desktopReference(route.credentialRef)))
      throw new HippoError('MODEL_CREDENTIAL_MISSING','目标工作区需要为此部署配置自己的凭据，来源凭据无法委派')
    const models=[...(Array.isArray(existing.models)?existing.models:[]),route.modelOptions]
    const settings=Object.keys(existing).length?{models}:{displayName:route.displayName,api:route.api,baseURL:route.baseURL,apiKeyEnv:route.credentialRef,headers:route.headers,models}
    await this.ctx.settings.mutate(ns,Object.entries(settings).map(([k,v])=>({op:'set' as const,path:['providers',route.provider,k],value:v})),section.revision)
    if(!Object.keys(existing).length||existing.apiKeyEnv===route.credentialRef)this.links.adopt(route)
  }
}
