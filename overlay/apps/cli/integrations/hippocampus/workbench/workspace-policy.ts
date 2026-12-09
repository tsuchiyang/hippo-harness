import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { HippoError, string, type Snapshot } from './state.ts'
import { liabilityNano } from './request-contract.ts'

export type WorkspaceState = 'active' | 'paused' | 'archived'
export type CollaborationMode='manual'|'autonomous'|'hybrid'
export type ProjectStrategy='shared'|'draft'|'worktree'
export function strategy(value:unknown):ProjectStrategy {
  if(value==='shared'||value==='draft'||value==='worktree')return value
  throw new HippoError('WORKSPACE_STRATEGY','请选择共享目录、Git 工作树或快照草稿')
}
export interface WorkspacePolicy {
  experimentArm?:import('./collaboration-contract.ts').ExperimentArm
  strategy?:ProjectStrategy
  collaboration?:CollaborationMode
  maxDepth?:number
  maxAuto?:number
  tokens?:number|null
  network?:number|null
  bytes?:number|null
  agentTokens?:number|null
  id: string
  project: string
  permission: 'project' | 'read'
  members: number
  requests: number | null
  nano: number | null
}
export const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u
function contains(root: string, candidate: string) {
  const rest = relative(root, candidate)
  return !rest || (!isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep))
}
export function projectRoot(value: unknown, home: string) {
  const input = string(value, '项目目录')
  if (!isAbsolute(input)) throw new HippoError('WORKSPACE_PROJECT', '请选择项目的绝对路径')
  const project = realpathSync.native(input)
  if (!statSync(project).isDirectory() || contains(home, project) || contains(project, home)) {
    throw new HippoError('WORKSPACE_PROJECT', '项目须为工作台数据目录以外的独立文件夹')
  }
  return project
}
export function validateScopeBody(body: Record<string, unknown>) {
  for (const key of ['workspaceId','workspace_id','workspace','budgetOwner','permissionPolicy','budgetPolicy']) {
    if (Object.hasOwn(body, key)) throw new HippoError('WORKSPACE_AUTHORITY', '此请求的归属由工作台确定')
  }
}
export function unfinished(state: Snapshot) {
  return state.tasks.some(t => ['working','queued','cancelling','blocked','interrupted'].includes(t.state) ||
    t.runtime?.charges.some(c => c.state !== 'observed') ||
    t.runtime?.toolOperations?.some(o => ['ADMITTED','EXECUTING','UNKNOWN'].includes(o.phase) && o.effect !== 'read-only') ||
    t.runtime?.operations.some(o => o.status === 'issued' || o.status === 'unknown') ||
    t.runtime?.jobs.some(j => j.status === 'running' || j.status === 'unknown') ||
    t.runtime?.workers.some(w => ['queued','working','paused','stale'].includes(w.status))) ||
    state.mail?.some(m => m.phase === 'queued')
}
export function enforceWorkspace(policy: WorkspacePolicy, before: Snapshot, after: Snapshot, event: string) {
  if (after.workspace?.id !== policy.id) throw new HippoError('WORKSPACE_IDENTITY','工作区身份校验失败')
  const unavailable = before.workspace?.state && before.workspace.state !== 'active'
  if (unavailable && (after.tasks.length > before.tasks.length || ['peer.created','peer.enabled','peer.mail','task.input','agent.added'].includes(event))) {
    throw new HippoError('WORKSPACE_INACTIVE', '请先恢复这个工作区')
  }
  if (event === 'peer.created' && (after.peers ?? []).filter(p => p.status !== 'ended').length > policy.members) {
    throw new HippoError('WORKSPACE_MEMBER_LIMIT','已达到这个工作区的成员上限')
  }
  if (event !== 'model.reserved' && event !== 'model.admitted') return
  const charges = after.tasks.flatMap(t => t.runtime?.charges ?? [])
  if (policy.requests !== null && charges.length > policy.requests) throw new HippoError('WORKSPACE_REQUEST_LIMIT','此工作区的请求额度已用完')
  if (policy.nano === null) return
  let total = 0n
  for (const charge of charges) {
    const value = liabilityNano(charge)
    if (value === undefined && charge.local) continue
    if (!Number.isSafeInteger(value) || value! < 0) throw new HippoError('WORKSPACE_PRICE_UNKNOWN','缺少工作区所需的可信计价上限')
    total += BigInt(value!)
  }
  if (total > BigInt(policy.nano)) throw new HippoError('WORKSPACE_COST_LIMIT','此次预留将超过工作区预算')
}
