import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Store, composerAgentId, terminal, type TaskId } from './state.ts'
import { Workbench, type Config } from './service.ts'
import type { Executor, Execution, Job } from './executor.ts'

const directory = () => mkdtempSync(join(tmpdir(), 'hippo-a2a-test-'))
test('a provider failure after DSH received the input does not report that input as undelivered',t=>{
  const store=new Store(':memory:',64)
  t.after(()=>store.close())
  const time=new Date().toISOString(), row=store.submit(composerAgentId,'two messages',[],'delivery-test',10,
    ['one','two'].map(requestId=>({from:'user',text:requestId,time,delivery:'pending',requestId})),
    {native:true,prompt:'two messages',project:'',modelId:'offline',modelLabel:'offline',parentId:null})
  store.markInputs(row.id,'sent','one')
  const seq=store.snapshot().seq
  store.markInputs(row.id,'interrupted','one')
  assert.equal(store.snapshot().seq,seq)
  store.markInputs(row.id,'interrupted')
  assert.deepEqual(store.task(row.id).messages.map(m=>m.delivery),['sent','interrupted'])
  store.markInputs(row.id,'interrupted')
  assert.equal(store.snapshot().events.filter(e=>e.type==='task.input.interrupted').length,1)
})
const receipt = { ok: true, report: { status: 'completed', tasks: [{ taskId: 'test-task', state: 'committed', receipt: { status: 'committed', task_id: 'test-task', commit_id: 'test-receipt' } }] }, exportDirectory: 'test-only' }
const wait = async (predicate: () => boolean) => { const end = Date.now() + 3000; while (!predicate()) { assert.ok(Date.now() < end, 'state did not settle'); await new Promise(r => setTimeout(r, 5)) } }
class ControlledExecutor implements Executor {
  starts: Job[] = []
  pending = new Map<TaskId, (value: Record<string, unknown>) => void>()
  async start(job: Job, signal: AbortSignal): Promise<Execution> {
    signal.throwIfAborted(); this.starts.push(job)
    const result = new Promise<Record<string, unknown>>(resolve => { this.pending.set(job.id, resolve) })
    return { childId: 'child-' + job.id, result, dispose: async () => { this.pending.get(job.id)!({ ok: false, cancelled: true }); await result } }
  }
  async close() {}
}
function setup() {
  const home = directory(); const executor = new ControlledExecutor()
  const config: Config = { home, python: 'test-only', node: process.execPath, runtime: 'test-only', port: 0, maxConcurrent: 2, maxTasks: 50, maxMessages: 5, eventLimit: 100, maxOutputBytes: 100000, maxRequestBytes: 64000, maxContextBytes: 16000, allowModelConnections: false }
  const service = new Workbench(config, executor, async () => [])
  const add = (name: string, offline = true) => {
    const controlPath = join(home, name + '.json')
    writeFileSync(controlPath, JSON.stringify({ spec: { tasks: [{ task: { goal: 'test goal' } }] } }))
    const project = join(home, name); mkdirSync(project)
    return service.store.addAgent({ name, project, model: 'unit-fixture', taskCount: 1, offline, controlPath, controlHash: createHash('sha256').update(readFileSync(controlPath)).digest('hex') })
  }
  return { service, executor, add, home }
}
test('dispatch is idempotent and registered workers receive owner messages and confirmed dependency locations', async () => {
  const { service, executor, add } = setup()
  try {
    const a = add('writer'); const b = add('reviewer')
    const first = service.submit(a.id, 'write', [], 'request-1')
    assert.equal(service.submit(a.id, 'write', [], 'request-1').id, first.id)
    assert.throws(() => service.submit(a.id, 'different', [], 'request-1'), /同一请求/)
    const second = service.submit(b.id, 'review', [first.id], 'request-2')
    assert.equal((await service.wait(second.id, 1)).timedOut, true)
    service.message(second.id, 'Check the first result')
    service.message(second.id, 'Message from writer', 'writer')
    assert.equal(executor.starts.length, 1)
    executor.pending.get(first.id)!(receipt)
    await wait(() => executor.starts.length === 2)
    const captured = JSON.parse(readFileSync(executor.starts[1]!.controlPath, 'utf8')).spec.tasks[0].task.goal
    assert.match(captured, /Check the first result/)
    assert.match(captured, /Declared dependency write \[completed\] \(export test-only\)/)
    assert.doesNotMatch(captured, /Message from writer|test-receipt/)
    assert.deepEqual(service.store.task(first.id).result?.report, receipt.report)
    executor.pending.get(second.id)!(receipt)
    assert.equal((await service.wait(second.id, 3000)).task.state, 'completed')
    assert.equal(service.snapshot().tasks.length, 2)
  } finally { await service.close() }
})
test('claimed success without an independent receipt fails and blocks descendants', async () => {
  const { service, executor, add } = setup()
  try {
    const agent = add('worker'); const first = service.submit(agent.id, 'first', [], 'one')
    const second = service.submit(agent.id, 'second', [first.id], 'two')
    executor.pending.get(first.id)!({ ok: true, report: { status: 'completed', tasks: [{ receipt: null }] } })
    await wait(() => service.store.task(second.id).state === 'blocked')
    assert.equal(service.store.task(first.id).state, 'failed')
    assert.equal(service.store.task(first.id).runtime?.learning[0]?.assessment?.verification,null)
    assert.equal(service.store.task(second.id).runtime?.learning[0]?.assessment?.decision,'failure-only')
    assert.equal(service.store.task(first.id).runtime?.learning[0]?.assessment?.metrics,null)
    assert.equal(executor.starts.length, 1)
  } finally { await service.close() }
})
test('queued cancellation never starts a child; running cancellation awaits child disposal', async () => {
  const { service, executor, add } = setup()
  try {
    const agent = add('worker'); const first = service.submit(agent.id, 'first', [], 'one')
    const second = service.submit(agent.id, 'second', [first.id], 'two')
    assert.equal((await service.cancel(second.id)).state, 'canceled')
    await wait(() => service.store.task(first.id).childId !== null)
    assert.equal((await service.cancel(first.id)).state, 'canceled')
    assert.equal(executor.starts.length, 1)
    assert.throws(() => service.message(first.id, 'too late'), /待执行/)
  } finally { await service.close() }
})
test('restart retains completed evidence and interrupts unfinished work without rerun', () => {
  const path = join(directory(), 'state.sqlite')
  let store = new Store(path, 100)
  assert.throws(() => new Store(path, 100), /另一个进程/)
  const agent = store.addAgent({ name: 'test', project: '/test', model: 'fixture', taskCount: 1, offline: true, controlPath: '/test.json', controlHash: 'test' })
  const running = store.submit(agent.id, 'unfinished', [], 'one', 20)
  const completed = store.submit(agent.id, 'done', [], 'two', 20)
  store.update(running.id, { state: 'working' }, 'start', 'test')
  store.update(completed.id, { state: 'completed', result: receipt }, 'finish', 'test')
  const previousSeq = store.snapshot().seq; store.close()
  store = new Store(path, 100)
  assert.equal(store.task(running.id).state, 'interrupted')
  assert.deepEqual(store.task(completed.id).result, receipt)
  assert.ok(store.snapshot().seq > previousSeq)
  store.close()
})
test('default denies arbitrary model connections and changed registered plans', async () => {
  const { service, executor, add } = setup()
  try {
    const external = add('external', false)
    assert.throws(() => service.submit(external.id, 'paid?', [], 'one'), /仅启用离线/)
    const fixture = add('fixture')
    writeFileSync(fixture.controlPath, '{}')
    const task = service.submit(fixture.id, 'changed', [], 'two')
    await wait(() => terminal(service.store.task(task.id).state))
    assert.equal(service.store.task(task.id).state, 'failed')
    assert.equal(executor.starts.length, 0)
  } finally { await service.close() }
})
test('direct prompts persist in same-project conversations and deduplicate the full request', () => {
  const db = join(directory(), 'state.sqlite')
  let store = new Store(db, 40)
  const firstInput = { modelId: 'local-test', modelLabel: 'Local test', project: '', prompt: 'first line\ncomplete original request', parentId: null }
  const first = store.submit(composerAgentId, 'first line', [], 'request-1', 10, [], firstInput)
  assert.equal(first.compose?.threadId, first.id)
  assert.equal(store.submit(composerAgentId, 'first line', [], 'request-1', 10, [], firstInput).id, first.id)
  assert.throws(() => store.submit(composerAgentId, 'first line', [], 'request-1', 10, [], { ...firstInput, prompt: 'first line\nsomething else' }), /不同的任务/)
  store.update(first.id, { state: 'completed', result: { answer: 'original answer' } }, 'done', 'test')
  const child = store.submit(composerAgentId, 'keep going', [first.id], 'request-2', 10, [], { ...firstInput, prompt: 'keep going', parentId: first.id, modelId: 'another-model' })
  store.close()
  store = new Store(db, 40)
  try {
    assert.equal(store.task(first.id).result?.answer, 'original answer')
    const restored = store.task(child.id)
    assert.equal(restored.state, 'interrupted')
    assert.equal(restored.compose?.modelId, 'another-model')
    assert.equal(restored.compose?.threadId, first.id)
    assert.equal(restored.compose?.parentId, first.id)
    assert.equal(store.snapshot().agents.length, 0)
  } finally { store.close() }
})
