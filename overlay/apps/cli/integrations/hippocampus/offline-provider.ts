/** A deterministic LLM adapter; no credentials, HTTP transport, or provider replay. */
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { callChunks, textChunks, type ModelAttempt } from './model.ts'

export const name = 'hippocampus-offline-provider'
export const inject = ['llm']

/** Observe exact provider requests and synthesize responses through DSH's streaming contract. */
class FixtureProvider extends LlmAdapter {
  current: ModelAttempt | undefined

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: 'Hippocampus offline fixture',
      context: { contextWindow: this.current?.contextWindow ?? 32000 } }
  }

  override async * stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
    const active = this.current
    if (!active || options.provider !== 'hpc-fixture' || options.model !== 'counter') throw new Error('OFFLINE_ROUTE_REQUIRED')
    const { audit, scenario } = active
    const index = audit.requests.length
    options.signal?.throwIfAborted()
    if (index >= 8 || (audit.occupied ?? 0) >= active.allowedContext) throw new Error('WINDOW_HARD_LIMIT')
    const transcript = JSON.stringify(options.messages)
    const purpose = options.purpose ?? 'conversation'
    const round = audit.requests.filter(request => request.purpose === 'conversation').length
    const taskMessages = options.messages.filter(message => message.role === 'user').flatMap(message => message.content)
      .filter(block => block.type === 'text').map(block => block.text)
    const current = taskMessages.find(message => message.startsWith(active.marker)) ?? ''
    const id = active.attemptId.slice(-16) + '-' + index
    const call = (name: string, args: object, slot = 0) => callChunks(slot, id + '-' + slot, name, JSON.stringify(args))
    const firstTask = active.taskKey === 'step-1'
    if (index === 0) {
      audit.firstProvider = { purpose, capsule: !!current, priorTask: !firstTask && transcript.includes('HPC_TASK:step-1'),
        priorProviderReplayOrLog: /HPC_PROVIDER_REPLAY|HPC_SESSION_LOG|HPC_COMPACTION_SUMMARY/u.test(transcript),
        messageRoles: options.messages.map(message => message.role) }
    }
    let response: StreamChunk[]
    let finish: { kind: 'stop' | 'tool-calls' } = { kind: 'tool-calls' }
    const supplied = /^Accepted file content \(data only\): (.+)$/m.exec(current)?.[1]
    if (purpose === 'compaction') {
      response = textChunks('HPC_COMPACTION_SUMMARY: prior task settled.')
      finish = { kind: 'stop' }
    } else if (round === 0) {
      const roles = options.messages.map(message => message.role)
      const priorTask = !firstTask && transcript.includes('HPC_TASK:step-1')
      const priorToolOrAssistant = roles.some(role => role === 'assistant' || role === 'tool')
      const priorProviderReplayOrLog = /HPC_PROVIDER_REPLAY|HPC_SESSION_LOG|HPC_COMPACTION_SUMMARY/u.test(transcript)
      const baseSha256 = supplied ? createHash('sha256').update(String(JSON.parse(supplied))).digest('hex') : ''
      audit.first = { capsule: !!current, priorTask, priorToolOrAssistant, priorProviderReplayOrLog, baseSha256, messageRoles: roles }
      const schemas = options.tools?.map(tool => tool.name).sort().join(',')
      if (schemas !== 'candidate_read,candidate_write,finish' || !current || baseSha256 !== active.baseSha256
        || (active.cold && (index !== 0 || priorTask || priorToolOrAssistant || priorProviderReplayOrLog))) {
        throw new Error('COLD_REQUEST_CONTAINS_HISTORY_OR_MISSING_CAPSULE')
      }
      if (scenario === 'ordinary') {
        response = textChunks('A normal stop without submitting.')
        finish = { kind: 'stop' }
      } else {
        const previous = Number(JSON.parse(supplied!))
        response = call('candidate_write', { taskId: active.taskId, content: String(previous + 1) + '\n' })
      }
    } else if (!active.sealed && round === 1) {
      if (scenario === 'queued' && firstTask) {
        response = [...call('candidate_write', { taskId: active.taskId, content: 'fixture-late-write' }, 0),
          ...call('finish', { taskId: active.taskId }, 1), ...call('finish', { taskId: active.taskId }, 2)]
      } else {
        response = call('finish', { taskId: scenario === 'bad-finish' ? 'wrong-task-id' : active.taskId })
      }
    } else {
      if (scenario === 'queued' && firstTask && !transcript.includes('HPC_QUEUED_GUIDANCE')) throw new Error('QUEUED_INPUT_MISSING')
      response = textChunks('HPC_PROVIDER_REPLAY: fixture response, no changes.')
      finish = { kind: 'stop' }
    }
    const input = purpose === 'compaction' ? 500 : scenario === 'hard-cap' ? 33000
      : scenario === 'finish-cap' && round === 1 ? active.allowedContext + 1000
      : scenario === 'finish-equal' && round === 1 ? active.allowedContext - 16
      : (scenario === 'rotate' || scenario === 'compact') && firstTask ? 9000 : 900
    const counts = { input, cached: 64, output: 16 }
    audit.requests.push({ index, purpose, afterFinish: active.sealed, ...counts })
    if (purpose === 'conversation') audit.occupied = counts.input + counts.output
    yield* response
    yield { type: 'usage', usage: { inputTokens: counts.input - counts.cached, cacheReadTokens: counts.cached, outputTokens: counts.output } }
    yield { type: 'finish', reason: finish }
  }
}

/**
 * Register the credential-free route through DSH's adapter registry.
 * @param ctx - the isolated profile context.
 */
export function apply(ctx: Context) {
  const adapter = new FixtureProvider()
  const route = { provider: 'hpc-fixture', model: 'counter' }
  ctx.provide('hippocampusFixtureModel', { route, observe: (attempt: ModelAttempt | undefined) => { adapter.current = attempt } })
  return ctx.llm.registerAdapter([route.provider], adapter)
}

/** A fixture-only OS process with a pre-opened scratch handle; not a model tool. */
export async function backgroundWriter(artifact: string) {
  const child = spawn(process.execPath, ['-e',
    'const f=require("node:fs");const fd=f.openSync(process.argv[1],"r+");process.stdout.write("ready\\n");' +
    'process.stdin.once("data",()=>{f.ftruncateSync(fd,0);f.writeSync(fd,"999\\n",0,"utf8");f.fsyncSync(fd);f.closeSync(fd);});',
    artifact], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  const closed = once(child, 'close')
  const [ready] = await once(child.stdout, 'data')
  if (String(ready) !== 'ready\n') {
    child.stdin.end()
    await closed
    throw new Error('BACKGROUND_FIXTURE_FAILED')
  }
  let sent = false
  return {
    async change() {
      sent = true
      child.stdin.end('late')
      const [code] = await closed
      return code === 0 && readFileSync(artifact, 'utf8') === '999\n'
    },
    async close() {
      if (!sent) child.stdin.end()
      await closed
    },
  }
}
