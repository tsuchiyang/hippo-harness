/** Launch the selected Runtime Python with isolated imports and a private, cancellable request pipe. */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { DispatchPermit, GenerationGate, TransportWrite, WireRequest } from './request-contract.ts'
import { wire } from './model-meter.ts'
import { lstat, mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { protectDesktopSecret } from '../../../../../packages/credentials/credentials-local/src/windows-secret.ts'
import { advertisedModelOptions, type AdvertisedModelOptions } from './model-price.ts'
import { desktopRequestBytes, ModelFailure, object, wireLimit, type ChatRequest, type Complete } from './model-route.ts'

export interface CloudCatalog {
  ids: string[]
  contextWindows?: Record<string, number>
  modelOptions?: Record<string, AdvertisedModelOptions>
}

export function cloudCatalog(value: unknown): CloudCatalog {
  const entry = object(value)
  const ids = entry?.ids
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new ModelFailure('OPENAI_CATALOG_INVALID')
  const advertised = object(entry?.contextWindows)
  const contextWindows = Object.fromEntries(ids.flatMap(id => {
    const n = advertised?.[id]
    return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= 10_000_000 ? [[id, n] as const] : []
  }))
  const metadata = object(entry?.modelOptions)
  const modelOptions = Object.fromEntries(ids.flatMap(id => {
    const value=advertisedModelOptions(metadata?.[id])
    return Object.keys(value).length ? [[id,value] as const] : []
  }))
  return { ids, ...(Object.keys(contextWindows).length ? { contextWindows } : {}),
    ...(Object.keys(modelOptions).length ? { modelOptions } : {}) }
}

export interface CloudProvider {
  readonly catalogHost?:string
  unavailable(): Promise<string | undefined>
  catalogOwner?(): Promise<string | undefined>
  saveKey?(key: string): Promise<void>
  list(signal: AbortSignal): Promise<CloudCatalog>
  complete: Complete
}

function pythonEnvironment(profileKey?: string) {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['SystemRoot', 'WINDIR', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'TEMP', 'TMP', 'HTTPS_PROXY', 'https_proxy']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  if (profileKey) env.HIPPO_OPENAI_PROFILE_KEY = profileKey
  return env
}

/** The optional worker path is an in-process test seam, never a launcher or HTTP option. */
export function pythonExchange(python: string, command: { operation: 'list' } | { operation: 'chat'; chat: ChatRequest },
  signal: AbortSignal, worker = join(import.meta.dirname, 'model_responses.py'), gate?:GenerationGate, profileKey?: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    if (!isAbsolute(python)) throw new ModelFailure('RUNTIME_PYTHON_REQUIRED')
    const body = Buffer.from(JSON.stringify(gate ? {...command,admission:gate.orderedPeerWrite?'h2-peer':'h2'} : command) + '\n')
    if (body.length > desktopRequestBytes + 1) throw new ModelFailure('MODEL_REQUEST_TOO_LARGE')
    const child = spawn(python, ['-I', '-B', '-u', worker], {
      cwd: import.meta.dirname, env: pythonEnvironment(profileKey), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    })
    let failure: string | undefined
    const parts: Buffer[] = []
    let size = 0
    let frame: 'admit' | 'dispatch' | 'sent' | undefined = gate ? 'admit' : undefined
    let permit: DispatchPermit | undefined, final: WireRequest | undefined, write: TransportWrite | void
    let admissionError:unknown
    const stop = () => { child.stdin.destroy(); child.kill() }
    child.stdout.on('data', (chunk: Buffer) => {
      if (admissionError || failure) return
      parts.push(chunk)
      size += chunk.length
      try {
        while (frame && chunk.includes(10)) {
          const all=Buffer.concat(parts), newline=all.indexOf(10)
          if (newline<0) break
          if (newline>4096) throw new ModelFailure('OPENAI_WORKER_INVALID_REPLY')
          const msg=object(JSON.parse(all.subarray(0,newline).toString('utf8')))
          parts.length=0
          chunk=all.subarray(newline+1)
          parts.push(chunk)
          size=chunk.length
          signal.throwIfAborted()
          if (frame==='admit') {
            final=object(msg?.permitRequested) as unknown as WireRequest
            if (!final) throw new ModelFailure('OPENAI_WORKER_INVALID_REPLY')
            permit=gate!.admit(final)
            if (!gate!.orderedPeerWrite) permit.dispatch(final)
            frame=gate!.orderedPeerWrite?'dispatch':undefined
          } else {
            const field=frame==='dispatch'?'dispatchReady':'requestSent'
            if (!permit || !final || msg?.[field]!==permit.id || msg?.sha256!==final.sha256)
              throw new ModelFailure('OPENAI_WORKER_INVALID_REPLY')
            if (frame==='sent') {
              write?.sent()
              frame=undefined
              continue
            }
            write=permit.dispatch(final)
            frame='sent'
          }
          child.stdin.write(JSON.stringify({attemptId:permit.id,sha256:final.sha256})+'\n')
        }
        if (size > wireLimit + 128) { failure = 'MODEL_RESPONSE_TOO_LARGE'; stop() }
      } catch(e) { admissionError=e;stop() }
    })
    child.stdin.on('error', () => { /* A closed worker pipe settles through the child close event. */ })
    child.on('error', () => { failure = 'OPENAI_WORKER_LAUNCH_FAILED' })
    child.once('close', code => {
      write?.close()
      signal.removeEventListener('abort', stop)
      if(admissionError){reject(admissionError);return}
      try {
        signal.throwIfAborted()
        if (failure || code !== 0) throw new ModelFailure(failure ?? 'OPENAI_WORKER_FAILED')
        const data = object(JSON.parse(Buffer.concat(parts).toString('utf8')))
        const bytes = object(data?.wire)
        if (bytes) wire(Number(bytes.sent), Number(bytes.received))
        if (typeof data?.error === 'string' && /^[A-Z][A-Z_0-9]{1,63}$/u.test(data.error)) throw new ModelFailure(data.error)
        if (frame || !object(data?.result)) throw new ModelFailure('OPENAI_WORKER_INVALID_REPLY')
        resolve(data!.result)
      } catch (error) { reject(error instanceof ModelFailure || signal.aborted ? error : new ModelFailure('OPENAI_WORKER_INVALID_REPLY')) }
    })
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    else child.stdin.write(body) // Keep the cancellation/parent-liveness pipe open.
  })
}

/** Inspect only the DPAPI file metadata, including a revision for its previously fetched catalog. */
async function savedCredential(profileKey?: string) {
  if (process.platform !== 'win32') return undefined
  if (profileKey) {
    const info = await lstat(profileKey, {bigint:true}).catch(error => error.code === 'ENOENT' ? null : undefined)
    if (info !== null) return info?.isFile() && info.size > 0n ? {info, source:'profile'} : undefined
  }
  const local=process.env.LOCALAPPDATA
  if (!local || !isAbsolute(local)) return undefined
  const info=await lstat(join(local,'HippocampusHarness','secrets','openai-api-key.dpapi'),{bigint:true}).catch(()=>undefined)
  return info?.isFile() && info.size>0n ? {info, source:'legacy'} : undefined
}

async function saveProfileKey(file: string, key: string) {
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    const encrypted = await protectDesktopSecret(key)
    const prefix = 'hippo-dpapi-v1:'
    const bytes = Buffer.from(encrypted.slice(prefix.length), 'base64')
    if (!encrypted.startsWith(prefix) || !bytes.length) throw new ModelFailure('OPENAI_KEY_PROTECTION_FAILED')
    await mkdir(dirname(file), {recursive:true, mode:0o700})
    await writeFile(temp, bytes, {flag:'wx', mode:0o600})
    await rename(temp, file)
  } catch {
    await unlink(temp).catch(() => undefined)
    throw new ModelFailure('无法保存 OpenAI Key，请检查当前工作台目录和 Windows 凭据保护')
  }
}

export function savedCloud(python: string | undefined, profileKey?: string): CloudProvider {
  const file = profileKey && isAbsolute(profileKey) ? profileKey : undefined
  return {
    catalogHost:'api.openai.com',
    ...(process.platform === 'win32' && file ? {saveKey:(key: string) => saveProfileKey(file, key)} : {}),
    async unavailable() {
      if (process.platform !== 'win32') return '需要此 Windows 用户保存的 OpenAI 密钥'
      if (!await savedCredential(file)) return '尚未找到此用户保存的 OpenAI 密钥'
      if (!python || !isAbsolute(python) || !(await stat(python).catch(() => undefined))?.isFile()) return '请通过启动器选择 Runtime Python'
      return undefined
    },
    async catalogOwner() {
      const credential=await savedCredential(file)
      if (!credential) return undefined
      const {info, source}=credential
      const revision=[info.ino,info.mtimeNs,info.ctimeNs,info.size].join('/')
      return source === 'profile' ? 'profile/'+revision : revision
    },
    async list(signal) {
      return cloudCatalog(await pythonExchange(python ?? '', { operation: 'list' }, signal, undefined, undefined, file))
    },
    complete: (chat, signal, _id, gate) => pythonExchange(python ?? '', { operation: 'chat', chat }, signal, undefined, gate, file),
  }
}
