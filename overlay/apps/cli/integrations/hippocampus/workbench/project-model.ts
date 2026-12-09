/** Translate the selected desktop Chat transport to a DSH model adapter for one task. */
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmAdapter, LlmError, type GenerateOptions, type ReasoningEffortId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { textChunks, callChunks } from '../model.ts'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { ModelFailure, object, type ChatRequest, type Complete } from './model-route.ts'
import {bindChatAssembly} from './wire-telemetry.ts'

export class ProjectModel extends LlmAdapter {
  constructor(private readonly wireModel: string, private readonly complete: Complete, private readonly capacity?: number, private readonly requiredEffort?:ReasoningEffortId, private readonly requestH2 = false, private readonly attachments?: AttachmentStore) { super() }

  override async resolveModel(provider: string, model: string) {
    const effort=this.requiredEffort
    return { provider, id: model, name: model, ...(this.capacity ? {context:{contextWindow:this.capacity}} : {}),
      ...(effort?{reasoning:{efforts:[{id:effort,name:effort}]}}:{}) }
  }

  override async * stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
    const messages: ChatRequest['messages'] = []
    for (const message of options.messages) {
      const text = message.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
      let content: string | { type: string; text?: string; image_url?: { url: string } }[] = text
      if (message.role === 'user') {
        const visuals = []
        for (const block of message.content) {
          if (block.type !== 'image' || block.offloaded) continue
          if (!this.attachments) throw new ModelFailure('ATTACHMENT_STORE_UNAVAILABLE')
          const image = await this.attachments.readImageRequest(block.attachment, {
            width: 1280, height: 1280, maxBytes: 512 * 1024,
          }, options.signal)
          visuals.push({ type: 'image_url', image_url: { url: 'data:' + image.mediaType + ';base64,' + Buffer.from(image.data).toString('base64') } })
        }
        if (visuals.length) content = [...(text ? [{ type: 'text', text }] : []), ...visuals]
      }
      if (message.role === 'tool') {
        messages.push({ role: 'tool', tool_call_id: message.toolCallId, content })
        continue
      }
      const calls = message.content.filter(b => b.type === 'tool-call').map(b => ({
        type: 'function', id: b.id, function: { name: b.name, arguments: b.arguments },
      }))
      messages.push({ role: message.role === 'developer' ? 'system' : message.role,
        content: calls.length && !content ? null : content, ...(calls.length ? { tool_calls: calls } : {}) })
    }
    if (options.system) messages.unshift({role:'system',content:options.system})
    const tools = (options.tools ?? []).map(tool => ({ type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters } }))
    if (this.requiredEffort && options.reasoningEffort!==this.requiredEffort) throw new ModelFailure('MODEL_REASONING_EFFORT_MISMATCH')
    const chat: ChatRequest = { model: this.wireModel, messages, tools, stream: false, max_tokens: options.maxTokens ?? 4096,
      ...(this.requiredEffort?{reasoning_effort:this.requiredEffort}:{}) }
    bindChatAssembly(chat,options)
    const timeout = AbortSignal.timeout(180_000)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    let result
    try { result=object(await this.complete(chat,signal,options.sessionId)) }
    catch(error) {
      // Forward an explicit throttle to the existing DSH retry policy. Ambiguous sends stay fenced.
      if(this.requestH2 && error instanceof ModelFailure && ['LOCAL_MODEL_HTTP_429','OPENAI_HTTP_429'].includes(error.message)){
        yield {type:'finish',reason:{kind:'error',failure:{code:'RATE_LIMIT',message:error.message,status:429}}}
        return
      }
      if(error instanceof ModelFailure && error.message===CONTEXT_WINDOW_EXCEEDED_CODE || this.requestH2 && (error as {code?:string})?.code===CONTEXT_WINDOW_EXCEEDED_CODE)
        throw LlmError.fromFailure({code:CONTEXT_WINDOW_EXCEEDED_CODE,message:'提供方已确认请求超过上下文容量'})
      throw error
    }
    signal.throwIfAborted()
    const choice = Array.isArray(result?.choices) && result.choices.length === 1 ? object(result.choices[0]) : undefined
    const message = object(choice?.message)
    if (!choice || message?.role !== 'assistant') throw new ModelFailure('MODEL_REPLY_INVALID')
    const truncated=choice.finish_reason==='length'
    if (!truncated && choice.finish_reason !== 'tool_calls' && choice.finish_reason !== 'stop') throw new ModelFailure('MODEL_REPLY_INCOMPLETE')
    const calls = truncated ? [] : message.tool_calls ?? []
    if (!Array.isArray(calls) || calls.length > 128) throw new ModelFailure('MODEL_TOOL_CALL_INVALID')
    const content = typeof message.content === 'string' ? message.content : ''
    if (!truncated && !calls.length && (!content.trim() || choice.finish_reason === 'tool_calls')) throw new ModelFailure('MODEL_REPLY_EMPTY')
    let index = 0
    if (content) { yield* textChunks(content); index++ }
    const ids = new Set<string>()
    for (const raw of calls) {
      const call = object(raw)
      const fn = object(call?.function)
      if (!call || call.type !== 'function' || typeof call.id !== 'string' || !call.id || ids.has(call.id)
          || typeof fn?.name !== 'string' || typeof fn.arguments !== 'string') throw new ModelFailure('MODEL_TOOL_CALL_INVALID')
      ids.add(call.id)
      yield* callChunks(index++, call.id, fn.name, fn.arguments)
    }
    const usage = object(result?.usage)
    if (typeof usage?.prompt_tokens === 'number' && typeof usage.completion_tokens === 'number') {
      const cached = object(usage.prompt_tokens_details)?.cached_tokens
      const cachedInput = typeof cached === 'number' ? cached : 0
      if (![usage.prompt_tokens, usage.completion_tokens, cachedInput].every(n => Number.isSafeInteger(n) && n >= 0)
          || cachedInput > usage.prompt_tokens) throw new ModelFailure('MODEL_USAGE_INVALID')
      yield { type: 'usage', usage: { inputTokens: usage.prompt_tokens - cachedInput, outputTokens: usage.completion_tokens,
        totalTokens: usage.prompt_tokens + usage.completion_tokens, ...(cached === undefined ? {} : { cacheReadTokens: cachedInput }) } }
    }
    yield { type: 'finish', reason: { kind: truncated ? 'max-tokens' : calls.length ? 'tool-calls' : 'stop' } }
  }
}
