import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ResolvedSubagentStartRequest, SubagentProvider, SubagentResult, SubagentRun } from '@deepseek-ai/dsh-subagent'
import { HippoError, object, type TaskId } from './state.ts'
import type { Resources } from './resource-scheduler.ts'
type Observer={resources:Resources;space:string;generation:string}

export interface Job {
  id: TaskId; directory: string; controlPath: string; project: string
  progress: (event: Record<string, unknown>) => void
}
export interface Execution {
  childId: string
  result: Promise<Record<string, unknown>>
  dispose(): Promise<void>
}
export interface Executor { start(job: Job, signal: AbortSignal): Promise<Execution>; close(): Promise<void> }
interface RuntimeConfig { python: string; node: string; maxOutputBytes: number }

/** One provider invocation owns one Python supervisor and its exact registered Harness run. */
class RuntimeProvider implements SubagentProvider {
  readonly name = 'hippo-runtime'
  readonly inheritsParentContext = false
  readonly capabilities = { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false }
  constructor(private readonly config: RuntimeConfig, private readonly jobs: Map<string, Job>,private observer:()=>Observer|undefined) {}
  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    request.signal.throwIfAborted()
    const prompt = request.prompt[0]
    const job = prompt?.type === 'text' ? this.jobs.get(prompt.text) : undefined
    if (!job) throw new HippoError('JOB_NOT_ADMITTED', '这个任务尚未登记')
    this.jobs.delete(job.id)
    const child = spawn(this.config.python, ['-I', '-B', join(import.meta.dirname, 'runtime_worker.py'), '--control', job.controlPath, '--directory', job.directory, '--node', this.config.node], { cwd: job.directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const observer=this.observer()
    if(observer)observer.resources.activity.process(child,{space:observer.space,task:job.id,generation:observer.generation})
    let result: Record<string, unknown> | undefined
    let error: string | undefined
    let bytes = 0
    let stopped = false
    const cancel = () => { if (!stopped && !child.stdin.destroyed) { stopped = true; child.stdin.end('cancel\n') } }
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    child.stderr.on('data', () => { /* The worker retains diagnostics in its owned task directory. */ })
    child.stdin.on('error', () => { /* Settlement is observed on close, including a worker that exited before cancellation. */ })
    lines.on('line', line => {
      bytes += Buffer.byteLength(line)
      if (bytes > this.config.maxOutputBytes) { error = '代理返回的数据超过配置上限'; cancel(); return }
      try {
        const event = object(JSON.parse(line))
        if (event.type === 'result') result = event
        else job.progress(event)
      } catch (cause) { error = cause instanceof Error ? cause.message : '代理返回了无效数据'; cancel() }
    })
    request.signal.addEventListener('abort', cancel, { once: true })
    if (request.signal.aborted) cancel()
    const settled = new Promise<SubagentResult>(resolve => {
      child.once('error', () => { error = '无法启动本机 Runtime，请检查 Python 路径' })
      child.once('close', code => {
        lines.close()
        request.signal.removeEventListener('abort', cancel)
        const value = result ?? { type: 'result', ok: false, cancelled: stopped, error: error ?? `代理进程退出，未返回完整结果（${code}）` }
        const ok = code === 0 && !error && value.ok === true && !stopped
        resolve({ output: [{ type: 'text', text: JSON.stringify({ ...value, ok, ...(error ? { error } : {}) }) }], stopReason: ok ? 'completed' : stopped || value.cancelled === true ? 'aborted' : 'error' })
      })
    })
    return { id: brandString<SessionId>(`hippo-worker-${randomUUID()}`), result: settled, dispose: async () => { if (child.exitCode === null && child.signalCode === null) cancel(); await settled } }
  }
}

/** Uses DSH's real admission, ownership, cancellation and teardown seam; the root never makes a model request. */
export class DshExecutor implements Executor {
  private observer?:Observer
  private root: AgentHandle | undefined
  private readonly jobs = new Map<string, Job>()
  constructor(private readonly ctx: Context, private readonly config: RuntimeConfig) {}
  bindResources(resources:Resources,space:string,generation:string){this.observer={resources,space,generation}}
  async initialize(home: string): Promise<void> {
    this.ctx.subagents.registerProvider(new RuntimeProvider(this.config, this.jobs,()=>this.observer))
    this.root = await this.ctx.agents.create({ sessionId: brandString<SessionId>(`hippo-lead-${randomUUID()}`), meta: { cwd: home } })
  }
  async start(job: Job, signal: AbortSignal): Promise<Execution> {
    if (!this.root) throw new HippoError('NOT_READY', '任务管理器尚未就绪')
    this.jobs.set(job.id, job)
    try {
      const activation = await this.ctx.subagents.startActivation({ provider: 'hippo-runtime', label: job.id, prompt: [{ type: 'text', text: job.id }], cwd: job.project, parent: this.root.agent, signal, delivery: 'caller' })
      return { childId: activation.childId, dispose: () => activation.dispose(), result: activation.result.then(outcome => {
        const text = outcome.output.find(block => block.type === 'text')
        if (!text || text.type !== 'text') throw new HippoError('RESULT_MISSING', '代理没有返回验收结果')
        const result = object(JSON.parse(text.text))
        return { ...result, ok: result.ok === true && outcome.stopReason === 'completed' }
      }) }
    } finally { this.jobs.delete(job.id) }
  }
  async close(): Promise<void> { await this.root?.dispose(); this.root = undefined }
}
