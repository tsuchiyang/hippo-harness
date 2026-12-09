/** A keyless, text-only OpenAI Chat adapter confined to a literal IPv4 loopback origin. */
import { request as httpRequest } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'
import { bindModel, callChunks, observeEnvelope, occupied, textChunks, type ModelAttempt, type RequestRecord } from './model.ts'

/** The operator-owned service address; credentials, proxies and redirects are not accepted. */
export interface LocalProvider {
  kind: 'loopback-chat'
  origin: string
  model: string
  timeoutSeconds: number
}

const wireLimit = 1_000_000

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('LOCAL_PROVIDER_INVALID_RESPONSE')
  return value as Record<string, unknown>
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** Confirm the only supported endpoint without any I/O. */
export function localPort(config: LocalProvider): number {
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/u.exec(config.origin)
  const port = Number(match?.[1])
  if (!match || port > 65535 || !/^[a-z0-9][a-z0-9._:/-]{0,119}$/iu.test(config.model)
    || !Number.isInteger(config.timeoutSeconds) || config.timeoutSeconds < 1 || config.timeoutSeconds > 600) {
    throw new Error('LOCAL_PROVIDER_CONFIGURATION_INVALID')
  }
  return port
}

function post(port: number, body: Buffer, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', family: 4, port, method: 'POST',
      path: '/v1/chat/completions', signal, agent: false,
      headers: { 'content-type': 'application/json', 'content-length': body.length } }, response => {
      if (response.statusCode !== 200) {
        response.destroy()
        reject(new Error('LOCAL_PROVIDER_HTTP_' + response.statusCode))
        return
      }
      const parts: Buffer[] = []
      let bytes = 0
      response.on('data', (part: Buffer) => {
        bytes += part.length
        if (bytes > wireLimit) response.destroy(new Error('LOCAL_PROVIDER_RESPONSE_OVER_LIMIT'))
        else parts.push(part)
      })
      response.on('error', reject)
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))) }
        catch { reject(new Error('LOCAL_PROVIDER_INVALID_JSON')) }
      })
    })
    request.on('error', reject)
    request.end(body)
  })
}

function usageOf(value: unknown): TokenUsage | undefined {
  if (value == null) return undefined
  const usage = object(value)
  const prompt = count(usage.prompt_tokens)
  const output = count(usage.completion_tokens)
  if (prompt === undefined || output === undefined) return undefined
  const cached = count(usage.prompt_tokens_details == null ? undefined : object(usage.prompt_tokens_details).cached_tokens)
  if (cached !== undefined && cached > prompt) throw new Error('LOCAL_PROVIDER_USAGE_MISMATCH')
  return { inputTokens: prompt - (cached ?? 0), outputTokens: output, totalTokens: prompt + output,
    ...(cached === undefined ? {} : { cacheReadTokens: cached }) }
}

function responseChunks(value: unknown): { chunks: StreamChunk[]; usage: TokenUsage | undefined } {
  const payload = object(value)
  if (!Array.isArray(payload.choices) || payload.choices.length !== 1) throw new Error('LOCAL_PROVIDER_INVALID_CHOICES')
  const choice = object(payload.choices[0])
  const message = object(choice.message)
  const chunks = typeof message.content === 'string' && message.content.length > 0 ? textChunks(message.content) : []
  const ids = new Set<string>()
  let index = chunks.length ? 1 : 0
  if (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'stop') {
    const calls = message.tool_calls ?? []
    if (!Array.isArray(calls) || calls.length > 12) throw new Error('LOCAL_PROVIDER_INVALID_CALLS')
    for (const raw of calls) {
      const call = object(raw)
      const tool = object(call.function)
      if (call.type !== 'function' || typeof call.id !== 'string' || !call.id || call.id.length > 128
        || ids.has(call.id) || typeof tool.name !== 'string' || typeof tool.arguments !== 'string') {
        throw new Error('LOCAL_PROVIDER_INVALID_CALL')
      }
      ids.add(call.id)
      chunks.push(...callChunks(index++, call.id, tool.name, tool.arguments))
    }
    if (choice.finish_reason === 'tool_calls' && ids.size === 0) throw new Error('LOCAL_PROVIDER_INVALID_CALLS')
  } else if (choice.finish_reason !== 'length') {
    throw new Error('LOCAL_PROVIDER_UNSUPPORTED_FINISH')
  }
  const usage = usageOf(payload.usage)
  if (usage) chunks.push({ type: 'usage', usage })
  chunks.push({ type: 'finish', reason: { kind: choice.finish_reason === 'length' ? 'max-tokens' : ids.size ? 'tool-calls' : 'stop' } })
  return { chunks, usage }
}

class LoopbackAdapter extends LlmAdapter {
  active: ModelAttempt | undefined
  readonly port: number

  constructor(readonly settings: LocalProvider, readonly capacity: number) {
    super()
    this.port = localPort(settings)
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model, context: { contextWindow: this.capacity } }
  }

  override async * stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
    const turn = this.active
    if (!turn || options.provider !== 'hpc-local' || options.model !== this.settings.model) throw new Error('LOCAL_ROUTE_NOT_OWNED')
    options.signal?.throwIfAborted()
    const purpose = observeEnvelope(turn, options)
    if (turn.audit.requests.length >= turn.maxRequests) {
      turn.blocked = 'MODEL_REQUEST_LIMIT'
      throw new Error(turn.blocked)
    }
    const messages = options.messages.map(message => {
      const content = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      if (message.role === 'tool') return { role: 'tool', tool_call_id: message.toolCallId, content }
      const toolCalls = message.content.filter(block => block.type === 'tool-call').map(block =>
        ({ type: 'function', id: block.id, function: { name: block.name, arguments: block.arguments } }))
      return { role: message.role === 'developer' ? 'system' : message.role,
        content: toolCalls.length && !content ? null : content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }
    })
    const tools = options.tools?.map(tool => ({ type: 'function', function: {
      name: tool.name, description: tool.description, parameters: tool.parameters } }))
    const output = Math.min(options.maxTokens ?? turn.reserve, turn.reserve)
    const body = Buffer.from(JSON.stringify({ model: this.settings.model, messages, ...(tools?.length ? { tools } : {}),
      stream: false, max_tokens: output }))
    if (body.length > wireLimit || body.length + output >= turn.allowedContext) {
      turn.blocked = 'WINDOW_HARD_LIMIT'
      throw new Error(turn.blocked)
    }
    const request: RequestRecord = { index: turn.audit.requests.length, purpose, afterFinish: turn.sealed }
    turn.audit.requests.push(request)
    const start = performance.now()
    try {
      const timeout = AbortSignal.timeout(this.settings.timeoutSeconds * 1000)
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
      const result = responseChunks(await post(this.port, body, signal))
      if (result.usage) {
        request.prompt = result.usage.inputTokens + (result.usage.cacheReadTokens ?? 0)
        if (result.usage.cacheReadTokens !== undefined) {
          request.input = result.usage.inputTokens
          request.cached = result.usage.cacheReadTokens
        }
        request.output = result.usage.outputTokens
      }
      if (purpose === 'conversation') turn.audit.occupied = result.usage ? occupied(result.usage) : null
      request.outcome = 'complete'
      yield* result.chunks
    } catch (error) {
      if (options.signal?.aborted) {
        request.outcome = 'aborted'
      } else {
        turn.blocked = 'LOCAL_PROVIDER_FAILURE'
        request.outcome = 'failed'
      }
      throw error
    } finally {
      request.elapsedMs = Math.round(performance.now() - start)
    }
  }
}

/** Install the loopback adapter for one invocation of the named profile. */
export function localModel(ctx: Context, provider: LocalProvider, capacity: number) {
  const adapter = new LoopbackAdapter(provider, capacity)
  return bindModel(ctx, { provider: 'hpc-local', model: provider.model }, adapter, turn => { adapter.active = turn })
}
