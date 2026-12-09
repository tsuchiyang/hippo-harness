/** Metadata discovery and keyless Chat requests to an explicitly selected IPv4 loopback server. */
import { request } from 'node:http'
import { Readable } from 'node:stream'
import type {CatalogReads,CatalogScope,CatalogSend} from './catalog-read.ts'
import { localWire } from './request-admission.ts'
import { openHttpWrite, type GenerationGate, type TransportWrite } from './request-contract.ts'
import { wire, withWire } from './model-meter.ts'
import { effortId } from './model-reasoning.ts'
import { desktopRequestBytes, ModelFailure, object, wireLimit, type ChatRequest, type Complete } from './model-route.ts'

const chatPath = '/v1/chat/completions'
const modelName = /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,159}$/u
const embeddingName = /embed|rerank|(?:^|[/:_.-])(?:bge|e5|minilm|bert|gte|mxbai-rerank)(?:[/:_.-]|$)/iu
const cloudTag = /(?:^|[:-])cloud(?:$|:)/iu

export interface LocalModel {
  id: string
  label: string
  source: string
  port: number
  model: string
  textOnly: boolean
  images?: boolean
  contextWindow?: number
  maxOutput?: number
  reasoningEfforts?: string[]
}

/** An explicit origin replaces both common ports, including during open. */
export function localPorts(origin: string | undefined): number[] {
  if (origin === undefined) return [11434, 1234]
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(origin)
  if (!match || Number(match[1]) > 65535) throw new ModelFailure('LOCAL_MODEL_ORIGIN_INVALID')
  return [Number(match[1])]
}

class LocalHttpError extends ModelFailure {
  constructor(readonly status: number, readonly unsupportedTools: boolean) { super('LOCAL_MODEL_HTTP_' + status) }
}

function toolsRejected(status: number | undefined, text: string) {
  if (status !== 400 && status !== 422) return false
  let error
  try { error = object(JSON.parse(text))?.error } catch { return false }
  const message = typeof error === 'string' ? error : object(error)?.message
  return typeof message === 'string' && /(?:does not support|do not support|unsupported) (?:function calling|tools)|(?:tools?|tool use|tool calling|function calling)[^\n]{0,40}(?:not supported|unsupported)/iu.test(message)
}

function localJson(port: number, path: string, body: object | undefined, signal: AbortSignal, requestLimit=wireLimit, gate?: GenerationGate): Promise<unknown> {
  signal.throwIfAborted()
  const raw = body && Buffer.from(JSON.stringify(body))
  if (raw && raw.length > requestLimit) throw new ModelFailure('MODEL_REQUEST_TOO_LARGE')
  return new Promise((resolve, reject) => {
    let write: TransportWrite | void = undefined
    if(gate && raw && path===chatPath){
      const permit=gate.admit(localWire(port,raw))
      signal.throwIfAborted()
      write=permit.dispatch(localWire(port,raw),{protocol:'local-chat',read:()=>JSON.parse(raw.toString('utf8'))})
    }
    const req = openHttpWrite(() => request({ hostname: '127.0.0.1', family: 4, port, path, signal, agent: false,
      method: raw ? 'POST' : 'GET', headers: raw ? { 'Content-Type': 'application/json', 'Content-Length': raw.length } : {} }, res => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        if (path === chatPath) wire(0, chunk.length)
        size += chunk.length
        if (size > wireLimit) res.destroy(new ModelFailure('MODEL_RESPONSE_TOO_LARGE'))
        else chunks.push(chunk)
      })
      res.on('error', reject)
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (res.statusCode !== 200) {
          if (path===chatPath && [400,413,422].includes(res.statusCode ?? 0)) {
            let code
            try { code=object(object(JSON.parse(text))?.error)?.code } catch { /* Some local servers return a plain HTTP error. */ }
            if (code==='context_length_exceeded' || code==='context_window_exceeded') {
              reject(new ModelFailure('CONTEXT_WINDOW_EXCEEDED')); return
            }
          }
          // Only a pre-generation rejection of the tools parameter warrants another local request.
          reject(new LocalHttpError(res.statusCode ?? 502, toolsRejected(res.statusCode, text)))
          return
        }
        try { resolve(JSON.parse(text)) } catch { reject(new ModelFailure('LOCAL_MODEL_INVALID_JSON')) }
      })
    }),write)
    req.on('error', reject)
    if (path === chatPath) req.on('finish', () => wire(raw?.length ?? 0, 0))
    req.end(raw)
  })
}

type LocalCatalog={reads:CatalogReads;scope:CatalogScope}
const localCatalogGet:CatalogSend=(url,init)=>new Promise((resolve,reject)=>{
  const req=request(url,{method:'GET',family:4,agent:false,signal:init.signal??undefined,headers:Object.fromEntries(new Headers(init.headers))},res=>{
    const status=res.statusCode??500,headers=new Headers()
    for(const [key,value] of Object.entries(res.headers))if(value!==undefined)headers.set(key,Array.isArray(value)?value.join(', '):value)
    if([204,205,304].includes(status)){res.resume();resolve(new Response(null,{status,headers}));return}
    resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>,{status,headers}))
  })
  req.on('error',reject);req.end()
})
async function metadata(port: number, path: string, signal: AbortSignal, body?: object, catalog?:LocalCatalog) {
  try {
    if(!body&&catalog){
      const res=await catalog.reads.get('http://127.0.0.1:'+port+path,new Headers(),signal,catalog.scope,localCatalogGet)
      return res.ok?object(await res.json()):undefined
    }
    return object(await localJson(port, path, body, signal))
  }
  catch { signal.throwIfAborted(); return undefined }
}

function localEntry(port: number, source: string, row: Record<string, unknown>, id: unknown): LocalModel | undefined {
  if (typeof id !== 'string' || !modelName.test(id) || cloudTag.test(id) || row.remote_host || row.remote_model) return
  const type = row.type ?? row.model_type
  const chatTypes = ['llm', 'vlm', 'chat', 'completion', 'text-generation']
  const caps = row.capabilities
  const typed = typeof type === 'string' && type !== 'model'
  if (typed && !chatTypes.includes(type)) return
  const capabilities = Array.isArray(caps) ? caps : []
  if (capabilities.length && !capabilities.some(cap => chatTypes.includes(cap))) return
  const family = object(row.details)?.family ?? object(row.model_info)?.['general.architecture']
  if (!typed && !capabilities.length && (embeddingName.test(id) || (typeof family === 'string' && embeddingName.test(family)))) return
  const nativeLabel = row.display_name
  const label = typeof nativeLabel === 'string' && nativeLabel.trim() && nativeLabel.length <= 120 && !/[\p{C}]/u.test(nativeLabel) ? nativeLabel : id
  const instance=Array.isArray(row.loaded_instances) ? row.loaded_instances.map(object).find(i=>i?.id===id) : undefined
  const advertised=object(instance?.config)?.context_length ?? row.loaded_context_length ?? row.context_window ?? row.context_length ?? row.max_context_length
  const maxOutput=row.max_output_tokens??row.max_completion_tokens
  const efforts = row.supported_reasoning_efforts
  const vision=object(caps)?.vision
  return { id: `local:${port}:${id}`, port, model: id, label, source,
    ...(Array.isArray(efforts) ? {reasoningEfforts:[...new Set(efforts.filter(effortId))]} : {}),
    ...(typeof advertised==='number' && Number.isSafeInteger(advertised) && advertised>0 ? {contextWindow:advertised} : {}),
    ...(typeof maxOutput==='number' && Number.isSafeInteger(maxOutput) && maxOutput>0 ? {maxOutput} : {}),
    ...(capabilities.length ? {images:capabilities.includes('vision') || capabilities.includes('image')}
      : typeof vision === 'boolean' ? {images:vision}
      : type === 'vlm' || type === 'llm' ? {images:type === 'vlm'} : {}),
    textOnly: capabilities.includes('completion') && !capabilities.includes('tools') || object(caps)?.trained_for_tool_use === false }
}

/** Native catalogs distinguish embeddings even when their model identifiers are arbitrary aliases. */
export async function discoverLocal(port: number, signal: AbortSignal, catalogRead?:LocalCatalog): Promise<LocalModel[]> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)])
  const models = new Map<string, LocalModel>()
  const add = (model?: LocalModel) => { if (model) models.set(model.id, model) }
  const ollama = async () => {
    const catalog = await metadata(port, '/api/tags', deadline,undefined,catalogRead)
    if (!Array.isArray(catalog?.models)) return false
    const rows = catalog.models.map(object).filter(row => row !== undefined)
    // Bound concurrent show requests on installations with many local weights.
    for (let start = 0; start < rows.length; start += 6) {
      await Promise.all(rows.slice(start, start + 6).map(async row => {
        const name = row.model ?? row.name
        if (typeof name !== 'string' || !modelName.test(name) || cloudTag.test(name) || row.remote_model || row.remote_host) return
        const details = await metadata(port, '/api/show', deadline, { model: name })
        add(localEntry(port, 'Ollama', { ...row, ...details }, name))
      }))
    }
    return true
  }
  const lmStudio = async (legacy = false) => {
    const catalog = await metadata(port, legacy ? '/api/v0/models' : '/api/v1/models', deadline,undefined,catalogRead)
    const rows = legacy ? catalog?.data : catalog?.models
    if (!Array.isArray(rows)) return false
    for (const value of rows) {
      const row = object(value)
      if (!row) continue
      const instances = Array.isArray(row.loaded_instances) ? row.loaded_instances.map(item => object(item)?.id).filter(id => typeof id === 'string') : []
      for (const id of instances.length ? instances : [row.key ?? row.id]) add(localEntry(port, 'LM Studio', row, id))
    }
    return true
  }
  try {
    const native = port === 11434 ? await ollama() || await lmStudio() : await lmStudio() || await ollama()
    if (!native && !await lmStudio(true)) {
      const catalog = await metadata(port, '/v1/models', deadline,undefined,catalogRead)
      if (Array.isArray(catalog?.data)) for (const value of catalog.data) {
        const row = object(value)
        if (row) add(localEntry(port, 'Local Chat', row, row.id))
      }
    }
  } catch { signal.throwIfAborted() } // A discovery deadline can still yield models already identified.
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id))
}

/** Every generation uses the discovered model on the same direct loopback connection. */
export function localCompletion(entry: LocalModel, mode: 'delivery' | 'project' | 'chat' = 'delivery'): Complete {
  let textOnly = entry.textOnly
  const asText = (chat: ChatRequest) => {
    const note = mode === 'delivery' ? 'Give the user your answer as plain text. Hippo will save your exact reply to reply.md. Only describe work supported by the supplied task data.'
      : 'This model connection supports text only. Answer questions directly. If work requires a tool, explain that a tool-capable model is needed.'
    const messages = [...chat.messages]
    if (messages[0]?.role === 'system') messages[0] = { ...messages[0], content: messages[0].content + '\n' + note }
    else messages.unshift({ role: 'system', content: note })
    return { model: entry.model, messages, stream: false, max_tokens: chat.max_tokens,
      ...(chat.reasoning_effort ? {reasoning_effort:chat.reasoning_effort} : {}) }
  }
  return async (chat, signal, _session, gate) => {
    let response
    const limit=mode==='delivery' ? wireLimit : desktopRequestBytes
    const send=async(body:object)=>{
      if(!gate)return localJson(entry.port,chatPath,body,signal,limit)
      const bytes={sent:0,received:0,measured:false}
      try {
        const result=await withWire(bytes,()=>localJson(entry.port,chatPath,body,signal,limit,gate))
        if(bytes.measured)wire(bytes.sent,bytes.received)
        return result
      }catch(error){gate.fail(error,bytes);throw error}
    }
    if (!textOnly) {
      try { response = await send(chat) }
      catch (error) {
        if (!(error instanceof LocalHttpError && error.unsupportedTools)) throw error
        textOnly = true
      }
    }
    if (textOnly) {
      if (mode === 'project') throw new ModelFailure('MODEL_PROJECT_TOOLS_UNSUPPORTED')
      response = await send(asText(chat))
    }
    const actual = object(response)?.model
    if (actual !== undefined && actual !== entry.model) throw new ModelFailure('LOCAL_MODEL_RESPONSE_MISMATCH')
    return response
  }
}
