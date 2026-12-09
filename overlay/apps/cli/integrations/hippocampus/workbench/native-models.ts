/** Discover models only on explicit refresh. Preserve the native adapter's content blocks and finish metadata. */
import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, type GenerateOptions, type StreamChunk, type LlmModelInfo } from '@deepseek-ai/dsh-llm'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ComposerModel } from './models.ts'
import {streamNative,type OpenNativeRequest} from './deepseek-dispatch.ts'
import type { Complete } from './model-route.ts'
import type { ModelSettings } from './model-settings.ts'
import type {Resources} from './resource-scheduler.ts'
import {bindChatAssembly,markSdkUsage} from './wire-telemetry.ts'

type CatalogModel=LlmModelInfo & {contextWindow?:number;maxTokens?:number}

export class NativeModels {
  bindResources(resources:Resources){this.settings?.bindResources(resources)}
  private entries: ComposerModel[] = []
  note: string | undefined
  private cache: string
  constructor(private ctx: Context, home: string, private settings?: ModelSettings) {
    this.cache=join(home,'native-model-catalog.json')
    if (existsSync(this.cache)) this.entries=JSON.parse(readFileSync(this.cache,'utf8'))
  }
  async list(refresh: boolean) {
    const providers=this.ctx.llm.listProviders().filter(p=>!p.id.startsWith('hippo-'))
    const profiles=(await this.settings?.list())?.rows??[]
    if (refresh) {
      const rows=await Promise.allSettled(providers.map(async p=>(await this.ctx.llm.listModels(p.id))
        .filter(m=>!m.inputModalities || m.inputModalities.includes('text')).map((m:CatalogModel)=>({
          id:'dsh:'+encodeURIComponent(p.id)+':'+encodeURIComponent(m.id), label:m.name || m.id,
          detail:p.name+' · DSH',kind:'native' as const,available:true,
          ...(m.contextWindow ? {contextWindow:m.contextWindow} : {}),
          ...(m.maxTokens ? {advertised:{maxOutput:m.maxTokens}} : {})
        }))))
      this.entries=rows.flatMap((r,i)=>r.status==='fulfilled' ? r.value : this.entries.filter(m=>m.id.startsWith('dsh:'+encodeURIComponent(providers[i]!.id)+':')))
      const failed=providers.filter((_p,i)=>rows[i]?.status==='rejected').map(p=>p.name)
      this.note=failed.length ? 'DSH 模型目录读取失败：'+failed.join('、') : this.entries.length ? undefined : 'DSH 尚无可选模型，可在原生设置中配置提供方。'
      writeFileSync(this.cache+'.tmp',JSON.stringify(this.entries),{mode:0o600});renameSync(this.cache+'.tmp',this.cache)
    }
    // An adopted model is already configured. Reopening the app does not require a network catalog refresh.
    const registered=new Set(providers.map(p=>p.id))
    let rows=this.entries.filter(m=>registered.has(decodeURIComponent(m.id.split(':')[1]!)))
    for(const p of profiles){
      if(!registered.has(p.id)||typeof p.api!=='string'||!p.api||!p.models.length)continue
      const prefix='dsh:'+encodeURIComponent(p.id)+':'
      const previous=new Map(rows.filter(m=>m.id.startsWith(prefix)).map(m=>[m.id,m]))
      rows=rows.filter(m=>!m.id.startsWith(prefix))
      for(const m of p.models){
        if(typeof m.id!=='string')continue
        const id=prefix+encodeURIComponent(m.id),cached=previous.get(id)
        rows.push({...cached,id,label:typeof m.name==='string'?m.name:m.id,available:p.configured!==false,kind:'native',
          detail:String(p.name)+' · '+p.api,protocol:p.api,...(p.configured===false?{reason:'缺少本地凭据'}:{}),
          ...(typeof m.contextWindow==='number'?{contextWindow:m.contextWindow}:{}),
          ...(typeof m.maxTokens==='number'?{advertised:{maxOutput:m.maxTokens}}:{}),
          capabilities:{text:true,stream:true,tools:'protocol',images:Array.isArray(m.input)?m.input.includes('image'):'unknown',structured:'unknown',reasoning:'unknown'}})
      }
    }
    this.entries=rows
    return rows
  }
  async refreshProvider(id:string){
    const provider=this.ctx.llm.listProviders().find(p=>p.id===id)
    if(!provider)throw Error('已保存配置，但该 DSH 提供方尚未加载，请重开应用或检查 profile')
    const prefix='dsh:'+encodeURIComponent(id)+':'
    const rows=await this.ctx.llm.listModels(id)
    this.entries=this.entries.filter(m=>!m.id.startsWith(prefix)).concat(rows.map((m:CatalogModel)=>({
      id:prefix+encodeURIComponent(m.id),label:m.name||m.id,kind:'native' as const,available:true,detail:provider.name+' · DSH',
      ...(m.contextWindow ? {contextWindow:m.contextWindow} : {}),
      ...(m.maxTokens ? {advertised:{maxOutput:m.maxTokens}} : {}),
    })))
    writeFileSync(this.cache+'.tmp',JSON.stringify(this.entries),{mode:0o600});renameSync(this.cache+'.tmp',this.cache)
    return {count:rows.length}
  }
  async reasoning(id:string) {
    if (!this.entries.some(entry=>entry.id===id)) return []
    const [,encodedProvider,encodedModel]=id.split(':')
    const provider=decodeURIComponent(encodedProvider!),model=decodeURIComponent(encodedModel!)
    let info=await this.ctx.llm.resolveModelInfo(provider,model)
    if(!info.reasoning&&await this.settings?.fillKnownEfforts(provider,model)){
      info=await this.ctx.llm.resolveModelInfo(provider,model)
    }
    return info.reasoning?.efforts.map(level=>String(level.id)) ?? []
  }
  adapter(id: string, meter?: (c:Complete)=>Complete, requiredEffort?:string,openRequest?:OpenNativeRequest): LlmAdapter {
    if (!this.entries.some(m=>m.id===id)) throw new Error('请先读取 DSH 模型列表')
    const [,p,m]=id.split(':'), provider=decodeURIComponent(p!),model=decodeURIComponent(m!), llm=this.ctx.llm, links=this.settings?.links
    return new class extends LlmAdapter {
      override async resolveModel(alias:string,selected:string,signal?:AbortSignal) {
        return {...await llm.resolveModelInfo(provider,model,signal),provider:alias,id:selected}
      }
      override async *stream(options:GenerateOptions<string>):AsyncIterable<StreamChunk> {
        if (requiredEffort && options.reasoningEffort!==requiredEffort) throw Error('MODEL_REASONING_EFFORT_MISMATCH')
        if(openRequest){yield* streamNative(llm,options,provider,model,openRequest,links?.resolve.bind(links));return}
        const signal=options.signal ?? new AbortController().signal, chunks:StreamChunk[]=[]
        const native:Complete=async (_request,lifetime)=>{
          let input=0,output=0,cached:number|undefined,writes:number|undefined,reported=false
          for await(const chunk of llm.stream({...options,provider,model,signal:lifetime} as GenerateOptions)) {
            chunks.push(chunk)
            if (chunk.type==='usage') {reported=true;cached=chunk.usage.cacheReadTokens;writes=chunk.usage.cacheWriteTokens;input=chunk.usage.inputTokens+(cached??0)+(writes??0);output=chunk.usage.outputTokens}
          }
          return reported ? {usage:markSdkUsage({prompt_tokens:input,completion_tokens:output,
            ...(cached===undefined ? {} : {prompt_tokens_details:{cached_tokens:cached}})},cached,writes)} : {}
        }
        await (meter?meter(native):native)(bindChatAssembly({model,max_tokens:options.maxTokens??4096,messages:options.messages.map(v=>({...v})),tools:(options.tools??[]).map(v=>({...v})),stream:false,
          ...(options.reasoningEffort ? {reasoning_effort:options.reasoningEffort} : {})},options),signal,options.sessionId)
        yield* chunks
      }
    }()
  }
}
