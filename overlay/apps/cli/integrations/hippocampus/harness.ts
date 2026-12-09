/** The isolated DSH profile's task controller. Workers receive only scoped artifact tools. */
import { randomUUID, createHash } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, ftruncateSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-cmdline'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence-jsonl'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localModel, localPort, type LocalProvider } from './local-provider.ts'
import type { HarnessModel, ModelAttempt, RequestAudit, Scenario } from './model.ts'

export const name = 'hippocampus-harness'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'tools', 'llm', 'compaction', 'appReady', 'appExit', 'cmdlineArgs']

interface Limits {
  policy: 'fresh' | 'budget' | 'native'
  capacity: number
  soft: number
  nextUpper: number
  freshOverhead: number
  reserve: number
  compactionRatio: number
  maxRequests?: number
}

interface Control {
  schema: 'hippocampus-harness/v2'
  python: string
  runtime: string
  provider: LocalProvider | { kind: 'fixture' }
  scenario?: Scenario
  spec: { project_root: string }
  window: Limits
  experiment?: { kind: 'abc/v1'; arm: 'A' | 'B' | 'C' }
}

type Action = 'prepare' | 'run' | 'resume' | 'report' | 'status' | 'stop' | 'export'

interface Delivery {
  taskId: string
  taskKey: string
  attemptId: string
  artifact: string
  base: string
  baseSha256: string
  marker: string
  prompt: string
  workspace: string
  files: { path: string; sha256: string | null; writable: boolean }[]
  timeout: number
  previous: { sessionId: SessionId; request_audit: RequestAudit } | null
  retry: boolean
  historyPrompt?: string | null
}

interface Decision extends Limits {
  reuse: boolean
  reason: string
  priorOccupied: number | null
  projectedReuse: number | null
  projectedFresh: number
}

type Response = { ok: true; value: unknown } | { ok: false; error: string }

const actions: readonly Action[] = ['prepare', 'run', 'resume', 'report', 'status', 'stop', 'export']
const scenarios: readonly Scenario[] = ['normal', 'rotate', 'queued', 'ordinary', 'bad-finish', 'bad-flush', 'mismatch', 'interrupt', 'hard-cap', 'finish-cap', 'finish-equal', 'compact']
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const guidance = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

function implementationPin(fixture: boolean) {
  const hash = createHash('sha256').update(process.version)
  const files = ['harness.ts', 'model.ts', 'local-provider.ts', 'runtime_bridge.py', 'abc_protocol.py', 'profile.patch.yml']
  if (fixture) files.push('offline-provider.ts', 'fixture.patch.yml')
  for (const file of files) hash.update(file + '\0').update(readFileSync(new URL(file, import.meta.url)))
  return hash.digest('hex')
}

class Bridge {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly lines: AsyncIterator<string>
  private readonly closed: Promise<unknown>
  private pending = Promise.resolve()

  constructor(control: Control, path: string, action: Action, identity: string[], automaticCompaction: boolean) {
    const script = fileURLToPath(new URL('./runtime_bridge.py', import.meta.url))
    this.child = spawn(control.python, ['-I', '-B', script, control.runtime, path, implementationPin(control.provider.kind === 'fixture'),
      String(process.pid), String(automaticCompaction), action, ...identity],
      { cwd: control.spec.project_root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child.stderr.resume()
    this.child.stdin.on('error', () => {})
    this.closed = once(this.child, 'close').catch(() => undefined)
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  }

  async receive<T>(): Promise<T> {
    const line = await this.lines.next()
    if (line.done) throw new Error('RUNTIME_BRIDGE_EXITED')
    const response = JSON.parse(line.value) as Response
    if (!response.ok) throw new Error(response.error)
    return response.value as T
  }

  call<T>(op: string, ...args: unknown[]): Promise<T> {
    const request = this.pending.then(() => {
      this.child.stdin.write(JSON.stringify({ op, args }) + '\n')
      return this.receive<T>()
    })
    this.pending = request.then(() => undefined, () => undefined)
    return request
  }

  async close() {
    await this.pending
    this.child.stdin.end()
    await this.closed
  }
}

async function watchStop(bridge: Bridge, done: AbortSignal, cancel: (reason: string) => void) {
  while (!done.aborted) {
    try {
      await delay(150, undefined, { signal: done, ref: false })
      await bridge.call('checkpoint')
    } catch (error) {
      if (!done.aborted) cancel(error instanceof Error ? error.message : 'STOP_CHECK_FAILED')
      return
    }
  }
}

class CandidateFiles {
  private root: string | undefined
  private readonly known: Map<string, boolean>

  constructor(delivery: Delivery) {
    this.root = realpathSync(delivery.workspace)
    this.known = new Map(delivery.files.map(file => [file.path, file.writable]))
  }

  private locate(name: string | undefined, write: boolean) {
    const root = this.root
    if (!root) throw new Error('WORKER_WRITE_REVOKED')
    const writable = [...this.known].filter(([, allowed]) => allowed)
    const key = name ?? (write && writable.length === 1 ? writable[0]?.[0] : undefined)
    if (!key || !this.known.has(key) || (write && !this.known.get(key))) throw new Error('PATH_NOT_AUTHORIZED')
    const path = resolve(root, ...key.split('/'))
    if (!path.startsWith(root + sep) || realpathSync(dirname(path)) !== dirname(path)) throw new Error('UNSAFE_CANDIDATE_PATH')
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (info && (!info.isFile() || info.nlink !== 1 || info.isSymbolicLink() || realpathSync(path) !== path
      || info.size > 65536)) throw new Error('UNSAFE_CANDIDATE_PATH')
    return { path, exists: !!info }
  }

  read(name: string, offset: number) {
    const { path, exists } = this.locate(name, false)
    if (!exists) return JSON.stringify({ path: name, exists: false })
    const raw = readFileSync(path)
    if (raw.length > 65536 || raw.includes(0)) throw new Error('CANDIDATE_NOT_BOUNDED_TEXT')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(raw)
    const end = Math.min(offset + 2048, text.length)
    return JSON.stringify({ path: name, exists: true, offset, content: text.slice(offset, end),
      nextOffset: end < text.length ? end : null })
  }

  replace(name: string | undefined, text: string) {
    const { path, exists } = this.locate(name, true)
    if (Buffer.byteLength(text) > 65536 || text.includes('\0')) throw new Error('CANDIDATE_NOT_BOUNDED_TEXT')
    const file = openSync(path, exists ? 'r+' : 'wx')
    try {
      writeFileSync(file, text, 'utf8')
      ftruncateSync(file, Buffer.byteLength(text))
    } catch (error) {
      this.revoke()
      throw error
    } finally {
      closeSync(file)
    }
    if (readFileSync(path, 'utf8') !== text) {
      this.revoke()
      throw new Error('CANDIDATE_WRITE_MISMATCH')
    }
  }

  revoke() {
    const available = this.root !== undefined
    this.root = undefined
    return available
  }
}

interface TaskRun {
  delivery: Delivery
  model: ModelAttempt
  bridge: Bridge
  write: CandidateFiles
  late: ReturnType<typeof Promise.withResolvers<void>>
  background?: { change(): Promise<boolean>; close(): Promise<void> }
  error?: string
}

class WorkerTools {
  active: TaskRun | undefined

  requireAttempt(taskId: string): TaskRun {
    const task = this.active
    if (!task || task.delivery.taskId !== taskId) throw new Error('FINISH_WRONG_IDENTITY')
    if ((task.model.audit.occupied ?? 0) >= task.model.allowedContext) {
      task.model.blocked = 'WINDOW_HARD_LIMIT'
      task.write.revoke()
      throw new Error(task.model.blocked)
    }
    return task
  }

  register(ctx: Context) {
    const output = { schema: { type: 'string' } as const, render: (_: unknown, value: string) => [{ type: 'text' as const, text: value }] }
    ctx.tools.restrict({ allow: [] })
    ctx.tools.register(defineTool({
      name: 'candidate_read',
      description: 'Read a bounded text segment of a file listed in the current task. Follow nextOffset to continue.',
      parameters: { taskId: { type: 'string', required: true }, path: { type: 'string', required: true },
        offset: { type: 'integer' } },
      output,
      isConcurrencySafe: () => true,
      execute: async ({ taskId, path, offset }, exec) => {
        exec.signal.throwIfAborted()
        if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || offset > 65536)) throw new Error('INVALID_OFFSET')
        return this.requireAttempt(taskId).write.read(path, offset ?? 0)
      },
    }))
    ctx.tools.register(defineTool({
      name: 'candidate_write',
      description: 'Replace a writable file listed in the current task. Give its relative path; omit it only when one file is writable.',
      parameters: { taskId: { type: 'string', required: true }, path: { type: 'string' },
        content: { type: 'string', required: true } },
      output,
      isConcurrencySafe: () => true,
      execute: async ({ taskId, path, content }, exec) => {
        const task = this.requireAttempt(taskId)
        const delayed = task.model.scenario === 'queued' && content === 'fixture-late-write'
        if (delayed) await Promise.race([task.late.promise, delay(5000, undefined, { signal: exec.signal })])
        exec.signal.throwIfAborted()
        try {
          task.write.replace(path, content)
        } catch (error) {
          if (delayed && error instanceof Error && error.message === 'WORKER_WRITE_REVOKED') task.model.audit.lateToolDenied = true
          throw error
        }
        return 'Candidate updated.'
      },
    }))
    ctx.tools.register(defineTool({
      name: 'finish',
      description: 'Seal the current candidate and conclude this task turn.',
      parameters: { taskId: { type: 'string', required: true } },
      output,
      isConcurrencySafe: () => true,
      execute: async ({ taskId }, exec) => {
        const task = this.requireAttempt(taskId)
        if (!task.write.revoke()) {
          task.model.audit.duplicateDenied += 1
          throw new Error('FINISH_ALREADY_CONSUMED')
        }
        try {
          const acknowledgement = await task.bridge.call<object>('seal', taskId, exec.callId)
          task.model.sealed = true
          if (task.model.scenario === 'interrupt' && task.model.phase === 'run' && task.delivery.taskKey === 'step-2') {
            process.exit(79)
          }
          if (task.background) {
            task.model.audit.backgroundScratchChanged = await task.background.change()
            exec.agent?.steer(guidance('HPC_QUEUED_GUIDANCE: do not modify the sealed candidate.'))
          }
          exec.concludeTurn()
          return JSON.stringify(acknowledgement)
        } finally {
          task.late.resolve()
        }
      },
    }))
  }
}

function decide(limits: Limits, delivery: Delivery, sessionId?: SessionId): Decision {
  const priorOccupied = delivery.previous?.request_audit.occupied ?? null
  const projectedFresh = limits.freshOverhead + limits.nextUpper + limits.reserve
  const projectedReuse = priorOccupied === null ? null : priorOccupied + limits.nextUpper + limits.reserve
  const threshold = limits.policy === 'budget' ? Math.min(limits.soft, limits.capacity) : limits.capacity
  const live = sessionId !== undefined && sessionId === delivery.previous?.sessionId && !delivery.retry
  const reuse = live && (limits.policy === 'native' || (limits.policy === 'budget' && projectedReuse !== null && projectedReuse < threshold))
  if (!reuse && projectedFresh >= threshold) throw new Error('NEW_WINDOW_CAPACITY_UNPROVEN')
  const reason = reuse ? (limits.policy === 'native' ? 'native_reuse' : 'below_budget')
    : delivery.retry ? 'resume_from_accepted' : !delivery.previous ? 'first_task'
      : limits.policy === 'fresh' ? 'fresh_per_task' : !live || projectedReuse === null ? 'unknown_active_window' : 'budget_rotation'
  return { ...limits, reuse, reason, priorOccupied, projectedFresh, projectedReuse }
}

async function run(ctx: Context, bridge: Bridge, control: Control, backend: HarnessModel, phase: 'run' | 'resume') {
  let handle: AgentHandle | undefined
  let tools: WorkerTools | undefined
  let active: TaskRun | undefined
  let injectFlushFailure = false
  const stopFlush = ctx.on('session/flush', session => {
    if (injectFlushFailure && session === handle?.agent.session) throw new Error('FIXTURE_FLUSH_FAILED')
  })
  const tamper = ctx.on('tools/post-execute', async (exec, result, next) => {
    if (control.scenario !== 'mismatch' || exec.name !== 'finish' || result.isError) return next()
    if (typeof result.value !== 'string') return next()
    const ack = JSON.parse(result.value) as Record<string, unknown>
    return { kind: 'accept', value: JSON.stringify({ ...ack, callId: 'wrong-call-id' }) }
  })
  const stopPressure = ctx.on('agent/pre-step', async ({ agent }, next) => {
    if (active && agent === handle?.agent) {
      try {
        await bridge.call('checkpoint')
        if ((active.model.audit.occupied ?? 0) >= control.window.capacity) throw new Error('WINDOW_HARD_LIMIT')
      } catch (error) {
        active.error = error instanceof Error ? error.message : 'REQUEST_NOT_AUTHORIZED'
        return { kind: 'reject' }
      }
    }
    return next()
  }, { prepend: true })
  const detectCompaction = ctx.on('session/event', (session, event) => {
    if (active && (control.experiment ? control.experiment.arm !== 'A' : control.window.policy === 'budget') && session === handle?.agent.session && event.type === 'compaction/start') {
      active.error = 'BUDGET_COMPACTION_BLOCKED'
      handle.agent.cancel({ kind: 'hook', reason: active.error })
    }
  })
  try {
    for (;;) {
      const delivery = await bridge.call<Delivery | null>('next')
      if (delivery === null) break
      const window = decide(control.window, delivery, handle?.agent.session.id)
      if (Buffer.byteLength(delivery.prompt) > window.nextUpper) throw new Error('CAPSULE_OVER_REGISTERED_BOUND')
      const audit: RequestAudit = { first: null, firstProvider: null, requests: [], occupied: null, lateToolDenied: false,
        backgroundScratchChanged: false, duplicateDenied: 0, elapsedMs: null }
      const sessionId = window.reuse ? handle!.agent.session.id : randomUUID() as SessionId
      const model: ModelAttempt = { ...delivery, sessionId, cold: !window.reuse, allowedContext: window.capacity,
        contextWindow: window.capacity, phase, reserve: window.reserve, maxRequests: window.maxRequests ?? 8,
        scenario: control.scenario ?? 'normal', audit, sealed: false }
      active = { delivery, model, bridge, write: new CandidateFiles(delivery), late: Promise.withResolvers() }
      if (!window.reuse) {
        await handle?.dispose()
        tools = new WorkerTools()
        const scope = tools
        handle = await ctx.agents.create({ sessionId, meta: { cwd: control.spec.project_root },
          agentOptions: { ...backend.route, maxTokens: Math.min(control.provider.kind === 'fixture' ? 512 : 4096, window.reserve) },
          setup(agentCtx) { scope.register(agentCtx) } })
      }
      if (!handle || !tools) throw new Error('AGENT_NOT_OWNED')
      const session = handle.agent.session
      const offset = session.seq
      tools.active = active
      backend.observe(model)
      await bridge.call('bind', session.id, offset, sha256(delivery.prompt), window)
      if (control.scenario === 'queued' && delivery.taskKey === 'step-1') {
        active.background = await (await import('./offline-provider.ts')).backgroundWriter(delivery.artifact)
      }
      const start = performance.now()
      const agent = handle.agent
      const task = active
      const done = new AbortController()
      const cancel = (reason: string) => {
        if (task.error) return
        task.error = reason
        task.write.revoke()
        agent.cancel({ kind: 'hook', reason })
      }
      const watcher = watchStop(bridge, done.signal, cancel)
      const deadline = setTimeout(() => cancel('TASK_DEADLINE'), delivery.timeout * 1000)
      try {
        agent.followup(guidance(delivery.prompt))
        await agent.whenIdle()
      } finally {
        clearTimeout(deadline)
        done.abort()
        await watcher
      }
      audit.elapsedMs = Math.round(performance.now() - start)
      const failure = active.error ?? model.blocked ?? ((audit.occupied ?? 0) >= window.capacity ? 'WINDOW_HARD_LIMIT' : !model.sealed ? 'FINISH_MISSING' : undefined)
      const continuable = control.experiment && failure && ['FINISH_MISSING', 'TASK_DEADLINE', 'MODEL_REQUEST_LIMIT', 'WINDOW_HARD_LIMIT'].includes(failure)
      if (failure && !continuable) throw new Error(failure)
      if (handle.agent.inbox.nextStep.length || handle.agent.inbox.nextTurn.length) throw new Error('PENDING_AGENT_INPUT')
      injectFlushFailure = control.scenario === 'bad-flush'
      try {
        if (!await ctx.sessions.flush(session)) throw new Error('DURABILITY_BACKEND_MISSING')
      } finally {
        injectFlushFailure = false
      }
      await using persisted = await ctx.sessionPersistence.open(session.id, 'read')
      const { events } = await persisted.read(offset)
      const location = (await ctx.sessionPersistence.stat(session.id))?.location
      if (events.length !== session.seq - offset || persisted.header.parentSession !== undefined
          || persisted.header.isSeeded || persisted.inheritedEventCount !== 0
          || location?.kind !== 'jsonl') throw new Error('PERSISTED_SESSION_MISMATCH')
      let history: { role: string; content: unknown; toolCallId?: string }[] | null = null
      if (control.experiment) {
        const messages = session.deriveMessages()
        const start = messages.findLastIndex(message => message.role === 'user' && message.content.some(block => block.type === 'text' && block.text === delivery.prompt))
        if (start < 0 && !failure) throw new Error('ABC_CURRENT_MESSAGE_MISSING')
        history = start < 0 ? [] : messages.slice(start).map((message, index) => ({ role: message.role,
          content: index === 0 ? [{ type: 'text', text: delivery.historyPrompt }] : message.content,
          ...(message.role === 'tool' ? { toolCallId: message.toolCallId } : {}) }))
      }
      if (failure) {
        active.write.revoke()
        await bridge.call('reject', failure, location.path, session.seq, audit, history)
      } else {
        try {
          await bridge.call('publish', location.path, session.seq, session.id, audit, true, history)
        } catch (error) {
          if (!control.experiment || !(error instanceof Error) || error.message !== 'NATIVE_TURN_NOT_CLOSED') throw error
          active.write.revoke()
          await bridge.call('reject', error.message, location.path, session.seq, audit, history)
        }
      }
      await active.background?.close()
      tools.active = active = undefined
      backend.observe(undefined)
    }
  } catch (error) {
    await bridge.call('block', error instanceof Error ? error.message.slice(0, 240) : 'HARNESS_BLOCKED', active?.model.audit ?? null)
  } finally {
    active?.write.revoke()
    active?.late.resolve()
    await active?.background?.close()
    await handle?.dispose()
    backend.observe(undefined)
    stopFlush()
    tamper()
    stopPressure()
    detectCompaction()
  }
  return bridge.call<{ status: string }>('report')
}

async function invoke(ctx: Context) {
  const [requested, path, ...identity] = ctx.cmdlineArgs!.get()
  const action = actions.find(entry => entry === requested)
  if (!action || !path || !isAbsolute(path) || identity.length !== (action === 'prepare' ? 0 : action === 'export' ? 2 : 1)
    || (action === 'export' && !isAbsolute(identity[1]!))) {
    throw new Error('Usage: dsh --profile hippocampus prepare|run|resume|status|report|stop|export CONTROL [RUN_ID [ABSOLUTE_OUTPUT]]')
  }
  if (lstatSync(path).size > 100000) throw new Error('CONTROL_TOO_LARGE')
  const control = JSON.parse(readFileSync(path, 'utf8')) as Control
  const limits = control.window
  const fixture = control.provider.kind === 'fixture'
  const fixtureModel = fixture ? ctx.get('hippocampusFixtureModel') : undefined
  if (control.schema !== 'hippocampus-harness/v2' || !control.python || !control.runtime
    || ![control.python, control.runtime, control.spec.project_root].every(isAbsolute)
    || (fixture ? !fixtureModel || !control.scenario || !scenarios.includes(control.scenario)
      : control.provider.kind !== 'loopback-chat' || control.scenario !== undefined)
    || !['fresh', 'budget', 'native'].includes(limits.policy)
    || limits.policy !== process.env.HPC_WINDOW_POLICY
    || (control.experiment && (control.experiment.kind !== 'abc/v1' || !['A', 'B', 'C'].includes(control.experiment.arm)
      || control.experiment.arm !== process.env.HPC_ABC_ARM || limits.policy !== (control.experiment.arm === 'A' ? 'native' : 'fresh')))
    || ![limits.capacity, limits.soft, limits.nextUpper, limits.freshOverhead, limits.reserve].every(num => Number.isSafeInteger(num) && num > 0)
    || (limits.maxRequests !== undefined && (!Number.isInteger(limits.maxRequests) || limits.maxRequests < 1 || limits.maxRequests > 64))
    || limits.compactionRatio <= 0 || limits.compactionRatio > 1
    || limits.compactionRatio !== Number(process.env.HPC_OFFLINE_COMPACTION_RATIO ?? 0.8)
    || ctx.get('sessionLogDeepSeek' as never) !== undefined
    || Object.keys(process.env).some(key => /^(DEEPSEEK|OPENAI|ANTHROPIC).*API_KEY$/iu.test(key))) {
    throw new Error('ZERO_KEY_PROFILE_REQUIRED')
  }
  const engine = ctx.compaction
  if (!(engine instanceof BasicCompactionEngine) || engine.config.auto !== (control.experiment ? control.experiment.arm === 'A' : limits.policy !== 'budget')
    || engine.config.thresholdRatio !== limits.compactionRatio) throw new Error('COMPACTION_POLICY_MISMATCH')
  if (control.provider.kind === 'loopback-chat') localPort(control.provider)
  const bridge = new Bridge(control, path, action, identity, engine.config.auto)
  let backend: HarnessModel | undefined
  try {
    const first = await bridge.receive<{ status: string }>()
    let result = first
    if (first.status === 'ready' && (action === 'run' || action === 'resume')) {
      backend = control.provider.kind === 'fixture' ? fixtureModel! : localModel(ctx, control.provider, limits.capacity)
      result = await run(ctx, bridge, control, backend, action)
    }
    process.stdout.write(JSON.stringify(result) + '\n')
    return result.status === 'paused' && (action === 'run' || action === 'resume') ? 3 : 0
  } finally {
    backend?.dispose?.()
    await bridge.close()
  }
}

/**
 * Start only after the dsh launcher commits the allowlisted profile.
 * @param ctx - the isolated profile context.
 */
export function apply(ctx: Context) {
  return ctx.appReady!.onReady(() => {
    void invoke(ctx).then(code => ctx.appExit!(code), (error: unknown) => {
      process.stderr.write((error instanceof Error ? error.message : 'DSH_HARNESS_BLOCKED') + '\n')
      ctx.appExit!(3)
    })
  })
}
