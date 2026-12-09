/** Composer model selection. Only a submitted task can obtain a private Chat route. */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { cloudCatalog, savedCloud, type CloudCatalog, type CloudProvider } from './model-cloud.ts'
import type { NativeModels } from './native-models.ts'
import { cloudEfforts } from './model-reasoning.ts'
import { discoverLocal, localCompletion, localPorts, type LocalModel } from './model-local.ts'
import { ModelFailure, object, openRoute, type Complete, type OpenModel } from './model-route.ts'
import { lunaStandardOptions, type AdvertisedModelOptions } from './model-price.ts'
import {CatalogReads,type CatalogScope} from './catalog-read.ts'
import type {Resources} from './resource-scheduler.ts'
import {withWire} from './model-meter.ts'

const luna = 'gpt-6-luna'
const routeLifetime = 15 * 60_000
// Only Responses text/reasoning families returned by the configured account.
const responsesModel = /^gpt-[56](?:\.\d{1,2})?(?:-(?:(?:luna|sol|astra|astro|terra)(?:-(?:mini|nano|pro))?|mini|nano|pro|codex(?:-(?:mini|max|spark))?|chat-latest))?(?:-\d{4}-\d{2}-\d{2})?$/u

export interface ComposerModel {
  id: string
  label: string
  detail: string
  available: boolean
  kind: 'cloud' | 'local' | 'native'
  reason?: string
  reasoningEfforts?: string[]
  contextWindow?: number
  advertised?: AdvertisedModelOptions
  protocol?: string
  capabilities?: {text:boolean;stream:boolean|'unknown';tools:'protocol'|'unavailable'|'unknown';images:boolean|'unknown';structured:'unknown';reasoning:'listed'|'unknown'}
}
export interface ModelCatalog { models: ComposerModel[]; defaultId: string | null; cloudConfigured: boolean; cloudKeyEditable?: boolean; note?: string; localOrigin?: string }
export interface ComposerModelOptions {
  native?: NativeModels
  python?: string
  localOrigin?: string
  cloudCatalogFile?: string
  cloudCatalogFallback?: string
  cloudKeyFile?: string
  cloud?: CloudProvider
  ttlMs?: number
}

function launcherPython() {
  const config = process.env.HIPPO_WORKBENCH_CONFIG
  if (!config) return undefined
  try {
    const python = object(JSON.parse(config))?.python
    return typeof python === 'string' ? python : undefined
  } catch { return undefined }
}

function publicLocal(entry: LocalModel): ComposerModel {
  return { id: entry.id, label: entry.label, detail: `${entry.source} · 127.0.0.1:${entry.port}`, kind: 'local', available: true,protocol:'local-chat',
    capabilities:{text:true,stream:false,tools:entry.textOnly?'unavailable':'unknown',images:entry.images??'unknown',structured:'unknown',reasoning:entry.reasoningEfforts?.length?'listed':'unknown'},
    ...(entry.contextWindow ? {contextWindow:entry.contextWindow} : {}),
    ...(entry.maxOutput ? {advertised:{maxOutput:entry.maxOutput}} : {}),
    ...(entry.reasoningEfforts?.length ? {reasoningEfforts:entry.reasoningEfforts} : {}) }
}

/** Only a user-requested refresh makes an authenticated cloud catalog request. */
export class ComposerModels {
  private readonly reads=new CatalogReads()
  private space='legacy'
  bindResources(resources:Resources,space:string){this.reads.activity=resources.activity;this.native?.bindResources(resources);this.space=space}
  private discover(port:number,signal:AbortSignal) {
    const scope:CatalogScope={space:this.space,connectionRef:'local:'+port,revision:'local',maxBytes:1_000_000,authorize:()=>{
      if(!this.ports.includes(port))throw new ModelFailure('LOCAL_MODEL_ORIGIN_CHANGED')
    }}
    return discoverLocal(port,signal,{reads:this.reads,scope})
  }
  readonly native?: NativeModels
  private ports: number[]
  private readonly cloud: CloudProvider
  private readonly ttl: number
  private discoveredCloud: CloudCatalog = { ids: [] }
  private refreshed = false
  private readonly cacheFile: string | undefined
  private readonly fallbackCatalog:string|undefined
  private cacheOwner: string | undefined
  private refresh: Promise<void> | undefined
  private note: string | undefined

  constructor(options: ComposerModelOptions = {}) {
    if (options.native) this.native=options.native
    this.cacheFile=options.cloudCatalogFile
    this.fallbackCatalog=options.cloudCatalogFallback
    this.ports = localPorts(options.localOrigin ?? process.env.HIPPO_LOCAL_MODEL_ORIGIN)
    this.cloud = options.cloud ?? savedCloud(options.python ?? launcherPython(), options.cloudKeyFile)
    this.ttl = options.ttlMs ?? routeLifetime
    if (!Number.isSafeInteger(this.ttl) || this.ttl < 1 || this.ttl > routeLifetime) throw new ModelFailure('MODEL_ROUTE_LIFETIME_INVALID')
  }

  private async restoreCloud() {
    if (!this.cacheFile || !this.cloud.catalogOwner) return
    const owner=await this.cloud.catalogOwner()
    if (owner===this.cacheOwner && (!this.fallbackCatalog||this.refreshed)) return
    this.cacheOwner=owner
    this.discoveredCloud={ids:[]}
    this.refreshed=false
    this.note=undefined
    if (!owner) return
    for(const file of [this.cacheFile,this.fallbackCatalog])try {
      if(!file)continue
      const saved=object(JSON.parse(readFileSync(file,'utf8')))
      if (saved?.owner!==owner) continue
      const savedCatalog=cloudCatalog(saved)
      if(!savedCatalog.ids.every(id=>responsesModel.test(id)))return
      this.discoveredCloud={...savedCatalog,ids:[...new Set(savedCatalog.ids)]}
      this.refreshed=true
      return
    } catch { /* A missing or incomplete catalog can be replaced by the next explicit refresh. */ }
  }

  private async refreshIds(unavailable: string | undefined) {
    const owner=this.cacheOwner
    try {
      if (unavailable) throw new ModelFailure('SAVED_OPENAI_CONFIGURATION_UNAVAILABLE')
      const recorded={sent:0,received:0,measured:false},start=Date.now()
      let outcome='failed'
      const listed=await withWire(recorded,()=>this.cloud.list(AbortSignal.timeout(12_000))).then(catalog=>{
        outcome='received';return catalog
      }).finally(()=>{
        if(this.cloud.catalogHost)this.reads.activity?.record({id:'catalog/'+randomUUID(),space:this.space,task:'',generation:'settings',kind:'network',
          purpose:'model-catalog',at:Date.now(),host:this.cloud.catalogHost,connectionRef:'saved-openai',method:'GET',cache:'explicit refresh',
          outcome,durationMs:Date.now()-start,sentBytes:recorded.measured?recorded.sent:null,receivedBytes:recorded.measured?recorded.received:null})
      })
      if (this.cacheFile && this.cloud.catalogOwner && (owner!==this.cacheOwner || owner!==await this.cloud.catalogOwner())) throw new ModelFailure('OPENAI_CATALOG_OWNER_CHANGED')
      const ids = [...new Set(listed.ids.filter(id => responsesModel.test(id)))].sort()
      this.discoveredCloud = cloudCatalog({ ...listed, ids })
      this.refreshed = true
      this.note = ids.length ? undefined : 'OpenAI 返回的列表中没有兼容的文本模型。'
      if (this.cacheFile && owner) {
        const temp=this.cacheFile+'.'+randomUUID()+'.tmp'
        try {
          writeFileSync(temp,JSON.stringify({owner,...this.discoveredCloud}),{flag:'wx',mode:0o600})
          renameSync(temp,this.cacheFile)
        } catch { this.note='已获取模型列表，但未能保存到当前桌面配置。' }
      }
    } catch (error) {
      const code = error instanceof ModelFailure ? error.message : 'OPENAI_CATALOG_UNAVAILABLE'
      const hints: Record<string,string> = {
        OPENAI_HTTP_401: 'API Key 无效，请核对并重新保存',
        OPENAI_HTTP_403: '当前 API Key 没有读取模型列表的权限',
        OPENAI_CONNECTION_FAILED: '无法连接 OpenAI，请检查网络或本机代理',
        SAVED_OPENAI_KEY_UNAVAILABLE: '无法读取已保存的 OpenAI 密钥，请重新保存',
      }
      const reason = unavailable ?? hints[code] ?? code
      this.note = `OpenAI 模型列表刷新失败（${reason}）。${this.refreshed ? '已保留上次成功获取的列表。' : ''}`
    }
  }

  private cloudOptions(id:string):AdvertisedModelOptions|undefined {
    const reported=this.discoveredCloud.modelOptions?.[id]
    if(id!==luna || this.cloud.catalogHost!=='api.openai.com')return reported
    const context=this.discoveredCloud.contextWindows?.[id]
    return lunaStandardOptions({...reported,...(context===undefined?{}:{context})})
  }

  /** Discovers local metadata. Only an explicit refresh authenticates to the fixed cloud catalog. */
  configureLocal(origin: string) { this.ports = localPorts(origin || undefined);this.reads.reset() }

  async saveOpenAIKey(value: unknown) {
    if (!this.cloud.saveKey) throw new ModelFailure('当前运行环境无法保存 OpenAI Key')
    const key = typeof value === 'string' ? value.trim() : ''
    if (!/^sk-[A-Za-z0-9_-]{16,500}$/u.test(key)) throw new ModelFailure('请输入格式有效的 OpenAI API Key')
    await this.cloud.saveKey(key)
    await this.restoreCloud()
    return { saved: true }
  }

  async list(options: { refreshCloud?: boolean; refreshNative?: boolean } = {}): Promise<ModelCatalog> {
    const [local, unavailable] = await Promise.all([
      Promise.all(this.ports.map(port => this.discover(port, new AbortController().signal))),
      this.cloud.unavailable(),
    ])
    await this.restoreCloud()
    if (options.refreshCloud === true) {
      this.refresh ??= this.refreshIds(unavailable).finally(() => { this.refresh = undefined })
      await this.refresh
    }
    const models = local.flat().map(publicLocal)
    for (const id of unavailable ? [] : this.discoveredCloud.ids) {
      const effort = id === luna ? 'medium' : '默认推理'
      const advertised = this.cloudOptions(id)
      const contextWindow = this.discoveredCloud.contextWindows?.[id] ?? advertised?.context
      models.push({ id, label: id, detail: `OpenAI API 模型列表 · ${effort}`, kind: 'cloud', available: true,
        protocol:'openai-responses',capabilities:{text:true,stream:false,tools:'protocol',images:'unknown',structured:'unknown',reasoning:cloudEfforts(id).length?'listed':'unknown'},
        ...(contextWindow ? { contextWindow } : {}),
        ...(advertised ? { advertised } : {}),
        reasoningEfforts:cloudEfforts(id) })
    }
    if (this.native) models.push(...await this.native.list(options.refreshNative === true))
    const preferred = models.find(m => m.kind === 'local' && m.available) ?? models.find(m => m.kind === 'native' && m.available) ?? models.find(m => m.available)
    const note=[this.note,this.native?.note].filter(Boolean).join(' ')
    return { models, defaultId: preferred?.id ?? null, cloudConfigured: !unavailable,
      ...(this.cloud.saveKey ? {cloudKeyEditable:true} : {}), ...(note ? { note } : {}),
      ...(this.ports.length === 1 ? {localOrigin:'http://127.0.0.1:' + this.ports[0]} : {}) }
  }

  async reasoning(modelId:string) {
    if (modelId.startsWith('dsh:')) return await this.native?.reasoning(modelId) ?? []
    if (this.discoveredCloud.ids.includes(modelId)) return cloudEfforts(modelId)
    return (await this.list()).models.find(row=>row.id===modelId && row.available)?.reasoningEfforts ?? []
  }

  /** Resolve the explicitly selected model to its transport, without starting inference. */
  async connection(modelId: string, signal: AbortSignal, mode: 'delivery' | 'project' | 'chat'): Promise<{ label: string; model: string; complete: Complete; contextWindow?: number; textOnly?: boolean }> {
    signal.throwIfAborted()
    if (modelId.startsWith('gpt-')) await this.restoreCloud()
    if (this.discoveredCloud.ids.includes(modelId)) {
      const unavailable = await this.cloud.unavailable()
      if (unavailable) throw new ModelFailure(unavailable)
      const contextWindow = this.discoveredCloud.contextWindows?.[modelId] ?? this.cloudOptions(modelId)?.context
      return { label: modelId, model: modelId, ...(contextWindow ? { contextWindow } : {}),
        complete: (chat, requestSignal, id, gate) => this.cloud.complete(chat, requestSignal, id, gate) }
    }
    const port = this.ports.find(port => modelId.startsWith(`local:${port}:`))
    if (port !== undefined) {
      const entries = await this.discover(port, signal)
      const entry = entries.find(item => item.id === modelId)
      if (entry) return { label: entry.label, model: entry.model, complete: localCompletion(entry, mode), textOnly: entry.textOnly, ...(entry.contextWindow ? {contextWindow:entry.contextWindow} : {}) }
    }
    throw new ModelFailure('MODEL_NOT_DISCOVERED')
  }

  /** Open a private loopback route for a registered candidate-delivery run. */
  async open(modelId: string, signal: AbortSignal): Promise<OpenModel> {
    const { label, model, complete } = await this.connection(modelId, signal, 'delivery')
    return openRoute(label, model, complete, signal, this.ttl)
  }
}
