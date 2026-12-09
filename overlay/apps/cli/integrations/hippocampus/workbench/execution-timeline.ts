/** Read-only projection of the owning task's durable native execution records. */
import type { Task } from './state.ts'

interface Entry {
  stage: 'Task' | 'Agent' | 'Tool Call' | 'Approval' | 'Receipt' | 'Verification' | 'Delivery'
  time: string
  agentId: string
  status: string
  detail?: string
  callId?: string | undefined
  operationId?: string
  approvalId?: string
  receipt?: string | undefined
}

/** Return one page of task-owned records and the Agent IDs available for filtering. */
export function executionTimeline(task: Task, actor: string | undefined, offset: number) {
  const rt = task.runtime
  const agentId = task.agentId
  const entries: Entry[] = [{ stage: 'Task', time: task.createdAt, agentId, status: 'CREATED', detail: task.title }]
  const known = new Set<string>()
  const addAgent = (id: string, time: string, detail: string) => {
    if (known.has(id)) return
    known.add(id)
    entries.push({ stage: 'Agent', time, agentId: id, status: 'RECORDED', detail })
  }
  addAgent(agentId, task.createdAt, task.compose?.peerId ? 'Hippo Peer' : '任务执行者')
  for (const worker of rt?.workers ?? []) addAgent(worker.id, worker.start, worker.role)
  for (const charge of rt?.charges ?? []) {
    if (charge.actor.startsWith('native:')) addAgent(charge.actor.slice(7), charge.start, 'DSH SubAgent')
  }

  const native = rt?.toolOperations ?? []
  const nativeIds = new Set(native.map(op => op.id))
  for (const op of native) {
    addAgent(op.agent, op.created, op.actor.startsWith('native:') ? 'DSH SubAgent' : op.actor)
    const callId = op.calls[0]?.callId
    const common = { agentId: op.agent, operationId: op.id, callId }
    entries.push({ ...common, stage: 'Tool Call', time: op.created, status: 'PREPARED', detail: op.name })
    for (const approval of op.approvals ?? []) {
      const entry = { ...common, stage: 'Approval' as const, approvalId: approval.id, detail: approval.stage }
      entries.push({ ...entry, time: approval.asked, status: 'PENDING' })
      if (approval.decided && approval.outcome) entries.push({ ...entry, time: approval.decided, status: approval.outcome.toUpperCase() })
    }
    if (op.ended) entries.push({ ...common, stage: 'Receipt', time: op.ended, status: op.phase,
      detail: [op.name, op.reason].filter(Boolean).join(' · '), receipt: op.receiptDigest })
  }
  for (const job of rt?.jobs ?? []) {
    if (nativeIds.has(job.id)) continue
    const id = job.actor === 'main' ? agentId : job.actor.replace(/^native:/u, '')
    addAgent(id, job.start, job.actor.startsWith('native:') ? 'DSH SubAgent' : job.actor)
    entries.push({ stage: 'Tool Call', time: job.start, agentId: id, status: 'RECORDED', operationId: job.id, detail: job.name })
    if (job.end) entries.push({ stage: 'Receipt', time: job.end, agentId: id, status: job.status.toUpperCase(),
      operationId: job.id, detail: job.name, receipt: job.resultDigest })
  }

  for (const decision of rt?.loop?.history ?? []) {
    if (decision.to === 'VERIFYING') {
      entries.push({ stage: 'Verification', time: decision.time, agentId: decision.agentId, status: 'VERIFYING', detail: decision.reason })
    } else if (decision.from === 'VERIFYING' || (decision.from === 'WAITING_APPROVAL' && decision.to === 'COMPLETED')) {
      entries.push({ stage: 'Verification', time: decision.time, agentId: decision.agentId, status: decision.verification, detail: decision.refs.join(' · ') })
    }
    if (['COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'].includes(decision.to)) {
      entries.push({ stage: 'Delivery', time: decision.time, agentId: decision.agentId, status: decision.to, detail: decision.reason })
    }
  }
  const filtered = actor ? entries.filter(entry => entry.agentId === actor) : entries
  filtered.sort((a, b) => b.time.localeCompare(a.time))
  return { taskId: task.id, agents: [...known], rows: filtered.slice(offset, offset + 80), hasMore: filtered.length > offset + 80 }
}
