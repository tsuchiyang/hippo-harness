/** One revocable loopback Chat route for the frozen Runtime's credential-free HTTP client. */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

export const wireLimit = 1_000_000
/** Request-body ceiling for interactive desktop models. Token capacity is enforced in the AgentLoop. */
export const desktopRequestBytes = 32 * 1024 * 1024
const toolNames = ['candidate_read', 'candidate_write', 'finish']
export class ModelFailure extends Error {}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export interface ChatRequest {
  model: string
  stream: false
  max_tokens: number
  reasoning_effort?: string
  messages: Record<string, unknown>[]
  tools: Record<string, unknown>[]
}
export type Complete = (chat: ChatRequest, signal: AbortSignal, sessionId?: string, gate?: import('./request-contract.ts').GenerationGate) => Promise<unknown>
export interface OpenModel {
  label: string
  origin: string
  /** Private, task-scoped model alias, passed verbatim only to the Runtime control. */
  model: string
  close(): Promise<void>
  failure?: () => string | undefined
}

class Rejected extends Error {
  constructor(readonly status: number) { super() }
}

function chatRequest(body: Record<string, unknown>, model: string): ChatRequest {
  if (Object.keys(body).some(key => !['model', 'messages', 'tools', 'stream', 'max_tokens'].includes(key)) ||
    body.stream !== false || typeof body.max_tokens !== 'number' || !Number.isSafeInteger(body.max_tokens) ||
    body.max_tokens < 1 || body.max_tokens > 16384 || !Array.isArray(body.messages) || !Array.isArray(body.tools)) throw new Rejected(422)
  const messages = body.messages.map(value => {
    const message = object(value)
    if (!message || !['system', 'developer', 'user', 'tool', 'assistant'].includes(String(message.role)) ||
      (typeof message.content !== 'string' && !(message.role === 'assistant' && message.content === null))) throw new Rejected(422)
    return message
  })
  const tools = body.tools.map(value => {
    const declaration = object(value)
    const name = object(declaration?.function)?.name
    if (!declaration || declaration.type !== 'function' || typeof name !== 'string' || !toolNames.includes(name)) throw new Rejected(422)
    return declaration
  })
  const names = tools.map(tool => object(tool.function)?.name).sort()
  if (names.join(',') !== toolNames.join(',')) throw new Rejected(422)
  return { model, stream: false, max_tokens: body.max_tokens, messages, tools }
}

function toolCall(name: string, args: object) {
  return { id: 'call_' + randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

function toolResponse(model: string, call: ReturnType<typeof toolCall>, usage?: unknown) {
  return { model, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [call] } }],
    ...(usage === undefined ? {} : { usage }) }
}

function acknowledged(messages: ChatRequest['messages'], callId: string) {
  const index = messages.findIndex(message => message.role === 'assistant' && Array.isArray(message.tool_calls) &&
    message.tool_calls.some(raw => object(raw)?.id === callId && object(object(raw)?.function)?.name === 'candidate_write'))
  return index !== -1 && messages.slice(index + 1).some(message => message.role === 'tool' &&
    message.tool_call_id === callId && message.content === 'Candidate updated.')
}

class TaskChat {
  private capsule?: string
  private pendingWrite?: string
  private pendingNative: string[] = []
  private nativeWrites: string[] = []
  private wroteReply = false
  private finishIssued = false

  constructor(private readonly complete: Complete) {}

  async next(chat: ChatRequest, signal: AbortSignal) {
    if (this.finishIssued) throw new Rejected(410)
    const capsuleIndex = chat.messages.findLastIndex(m => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[HPC_CAPSULE:'))
    const capsule = chat.messages[capsuleIndex]?.content
    const taskId = typeof capsule === 'string' && /^\[HPC_CAPSULE:[^\]\r\n]+\]\r?\n(?:HPC_TASK:[^\r\n]+\r?\n)?Task ID: ([a-zA-Z0-9._:-]{1,160})(?:\r?\n|$)/u.exec(capsule)?.[1]
    if (!taskId || typeof capsule !== 'string' || (this.capsule !== undefined && this.capsule !== capsule)) throw new Rejected(409)
    this.capsule = capsule
    const history = chat.messages.slice(capsuleIndex + 1)
    const finish = (usage?: unknown) => {
      this.finishIssued = true
      return toolResponse(chat.model, toolCall('finish', { taskId }), usage)
    }
    if (this.pendingWrite) {
      if (!acknowledged(history, this.pendingWrite)) throw new ModelFailure('REPLY_WRITE_NOT_ACKNOWLEDGED')
      return finish()
    }
    if (this.pendingNative.some(id => !history.some(m => m.role === 'tool' && m.tool_call_id === id))) throw new Rejected(409)
    if (this.nativeWrites.some(id => acknowledged(history, id))) this.wroteReply = true
    const result = object(await this.complete(chat, signal))
    signal.throwIfAborted()
    const choice = Array.isArray(result?.choices) && result.choices.length === 1 ? object(result.choices[0]) : undefined
    const message = object(choice?.message)
    if (!result || !message || message.role !== 'assistant' || !choice) throw new ModelFailure('MODEL_REPLY_INVALID')
    if (choice.finish_reason === 'length') throw new ModelFailure('MODEL_REPLY_TRUNCATED')
    if (!['tool_calls', 'stop'].includes(String(choice.finish_reason))) throw new ModelFailure('MODEL_REPLY_INCOMPLETE')
    const calls = message.tool_calls ?? []
    if (!Array.isArray(calls) || calls.length > 12) throw new ModelFailure('MODEL_TOOL_CALL_INVALID')
    if (calls.length) {
      this.nativeWrites = []
      const ids = new Set<string>()
      for (const raw of calls) {
        const call = object(raw)
        const fn = object(call?.function)
        if (!call || call.type !== 'function' || typeof call.id !== 'string' || !call.id || call.id.length > 128 || ids.has(call.id) ||
          !fn || !toolNames.includes(String(fn.name)) || typeof fn.arguments !== 'string') throw new ModelFailure('MODEL_TOOL_CALL_INVALID')
        ids.add(call.id)
        let args
        try { args = object(JSON.parse(fn.arguments)) } catch { /* The Runtime reports malformed tool arguments to the model. */ }
        if (args?.taskId === taskId) {
          if (fn.name === 'finish') this.finishIssued = true
          if (fn.name === 'candidate_write' && (args.path === 'reply.md' || args.path === undefined) &&
            typeof args.content === 'string' && args.content.trim()) this.nativeWrites.push(call.id)
        }
      }
      this.pendingNative = [...ids]
      return result
    }
    if (choice.finish_reason !== 'stop' || typeof message.content !== 'string' || !message.content.trim()) throw new ModelFailure('MODEL_REPLY_EMPTY')
    // A model may summarize a real edit after the Runtime already wrote its answer.
    if (this.wroteReply) return finish(result.usage)
    const content = message.content
    if (content.includes('\0') || !content.isWellFormed() || Buffer.byteLength(content) > 65536) throw new ModelFailure('REPLY_OUTSIDE_CANDIDATE_LIMIT')
    const call = toolCall('candidate_write', { taskId, path: 'reply.md', content })
    this.pendingWrite = call.id
    return toolResponse(chat.model, call, result.usage)
  }
}

async function bodyOf(req: IncomingMessage) {
  const size = Number(req.headers['content-length'])
  if (!Number.isSafeInteger(size) || size < 1 || size > wireLimit) throw new Rejected(413)
  const parts: Buffer[] = []
  let length = 0
  for await (const part of req) {
    const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part)
    length += bytes.length
    if (length > size) throw new Rejected(413)
    parts.push(bytes)
  }
  if (length !== size) throw new Rejected(400)
  try { return object(JSON.parse(Buffer.concat(parts).toString('utf8'))) }
  catch { throw new Rejected(400) }
}

/** Bind a fresh private listener. Abort, expiry and close cancel and join any owned generation. */
export async function openRoute(label: string, model: string, complete: Complete, signal: AbortSignal, ttlMs: number): Promise<OpenModel> {
  signal.throwIfAborted()
  const secret = Buffer.from('hippo-' + randomBytes(32).toString('hex'))
  const task = new TaskChat(complete)
  const lifetime = new AbortController()
  const expiresAt = Date.now() + ttlMs
  let failure: string | undefined
  let active: Promise<unknown> | undefined
  let closing: Promise<void> | undefined
  let host: string

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') throw new Rejected(404)
    if (req.headers.host !== host || req.headers.origin !== undefined || req.headers.authorization !== undefined ||
      req.headers['sec-fetch-site'] !== undefined || !/^application\/json(?:\s*;|$)/iu.test(req.headers['content-type'] ?? '')) throw new Rejected(403)
    const data = await bodyOf(req)
    const presented = typeof data?.model === 'string' ? Buffer.from(data.model) : undefined
    if (!data || presented?.length !== secret.length || !timingSafeEqual(presented, secret)) throw new Rejected(403)
    if (lifetime.signal.aborted || failure || Date.now() >= expiresAt) throw new Rejected(410)
    if (active) throw new Rejected(409)
    const chat = chatRequest(data, model)
    const peer = new AbortController()
    const disconnect = () => { if (!res.writableFinished) peer.abort() }
    res.once('close', disconnect)
    const requestSignal = AbortSignal.any([lifetime.signal, peer.signal])
    try {
      requestSignal.throwIfAborted()
      active = task.next(chat, requestSignal)
      const value = await active
      const body = Buffer.from(JSON.stringify(value))
      if (body.length > wireLimit) throw new ModelFailure('MODEL_RESPONSE_TOO_LARGE')
      requestSignal.throwIfAborted()
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Cache-Control': 'no-store' }).end(body)
    } catch (error) {
      if (!(error instanceof Rejected) && !lifetime.signal.aborted) {
        failure = peer.signal.aborted ? 'MODEL_CALL_DISCONNECTED' : error instanceof ModelFailure ? error.message : 'MODEL_CONNECTION_FAILED'
      }
      throw error
    } finally {
      active = undefined
      res.removeListener('close', disconnect)
    }
  }
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 15000 }, (req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.destroyed && !res.headersSent) res.writeHead(error instanceof Rejected ? error.status : 502,
        { 'Connection': 'close', 'Cache-Control': 'no-store' }).end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve() })
  })
  const address = server.address()
  if (!address || typeof address === 'string') { server.close(); throw new ModelFailure('MODEL_ROUTE_BIND_FAILED') }
  host = '127.0.0.1:' + address.port
  const cancel = () => { void close() }
  const timer = setTimeout(() => { failure ??= 'MODEL_ROUTE_EXPIRED'; cancel() }, ttlMs).unref()
  function close(): Promise<void> {
    if (!closing) {
      lifetime.abort()
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      const stopped = new Promise<void>(resolve => server.close(() => resolve()))
      server.closeAllConnections()
      closing = Promise.allSettled([stopped, active]).then(() => {})
    }
    return closing
  }
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) { await close(); signal.throwIfAborted() }
  return { label, origin: 'http://' + host, model: secret.toString(), close, failure: () => failure }
}
