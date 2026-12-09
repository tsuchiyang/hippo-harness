/** Maps durable Workbench observations to the installed Cognitive Runtime. */
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest, namedConditions, safeText, type Experience, type Job, type Learning } from './continuity.ts'
import { runtimeContext } from './runtime-context.ts'
import { terms, type Assessment, type LearningInput } from './experience-state.ts'
import { object, type Store, type Task } from './state.ts'
import { receiptReference } from './tool-contract.ts'

interface Receipt {
  source: string
  observation: Record<string, unknown>
  exact?: string
}
interface OperationReceipt extends Receipt {
  id: string
  summary: string
  outcome: 'confirmed' | 'unknown' | 'failed'
}
interface Compilation {
  context: string
  claims: Set<string>
}
export interface CognitiveDelivery {
  requestSha256: string
  result?: { method?: string; failure?: string; terminal?: string }
  retry?: boolean
}

export function currentEnvironment(cwd: string, files: string[], tools: string[]): Record<string,string|boolean> {
  const current = namedConditions(cwd, files)
  return { platform: current.environment, ...Object.fromEntries(Object.entries(current.files).map(([p,h])=>['file/'+p,h])),
    ...Object.fromEntries(tools.map(name=>['tool/'+name,true])) }
}

/** Stable private scope shared by task learning, context compilation and owner inspection. */
export function cognitiveScope(store:Store, project:string, peer:string|null) {
  return 'hippo-desktop/'+digest(JSON.stringify([store.workspacePolicy?.id ?? 'desktop',project,peer]))
}

function exactReceipt(home: string, path: string, sha: string | undefined) {
  if (!sha) return
  try {
    const file=join(home,path), stat=lstatSync(file)
    if (!stat.isFile() || stat.nlink!==1 || stat.size>64_000) return
    const raw = readFileSync(file)
    if (raw.length <= 64_000 && digest(raw) === sha) return raw.toString('base64')
  } catch (error) { /* Evidence stays unavailable until the original verified file can be read. */ }
}

function jobReceipt(home: string, task: Task, job: Job): Receipt {
  const path = ['tasks',task.id,'evidence',digest(job.id)+'.txt'].join('/')
  const exact = exactReceipt(home,path,job.resultDigest)
  return {source:path, observation:{job:job.id, session:job.window, generation:job.generation, name:job.name,
    status:job.status, result_sha256:job.resultDigest, checked_environment:job.after?.digest}, ...(exact ? {exact} : {})}
}

function operations(home: string, task: Task, goal=task.runtime!.goal, cutoff?:string): OperationReceipt[] {
  const rt = task.runtime!
  const h3 = (rt.toolOperations??[]).filter(op=>op.goal===goal && (!cutoff || (op.ended??op.created)<=cutoff) &&
    (!op.name.startsWith('hippo_') || op.name==='hippo_operation') && ['CONFIRMED','UNKNOWN','FAILED'].includes(op.phase))
  const observations = h3.map((op):OperationReceipt=>{
    const outcome = op.phase === 'CONFIRMED' ? 'confirmed' : op.phase === 'FAILED' ? 'failed' : 'unknown'
    const source = op.receiptDigest ? receiptReference(task.id,op.id,op.receiptDigest) : `${task.id}/tool-operation/${op.id}`
    const exact = op.receiptDigest && exactReceipt(home,source,op.receiptDigest)
    return {id:op.id, summary:safeText(op.name+' '+op.target,140), outcome, source, ...(exact ? {exact} : {}),
      observation:{operation:op.id, host_status:op.phase, reason:op.reason, original_receipt_sha256:op.receiptDigest,
        previous_receipt_sha256:op.previousReceipt, external_id:op.externalId, call:op.calls[0]}}
  })
  for (const op of rt.operations) {
    if (cutoff && op.created>cutoff) continue
    const source = op.serviceReceipt ? receiptReference(task.id,op.id,op.serviceReceipt) : `${task.id}/operation/${op.id}`
    const exact = op.serviceReceipt && exactReceipt(home,source,op.serviceReceipt)
    observations.push({id:op.id,summary:'External operation '+op.id,outcome:op.status==='issued'?'unknown':op.status,source,
      observation:{operation:op.id, host_status:op.status, job:op.job, provider_id:op.providerId, request_sha256:op.hash,
        original_receipt_sha256:op.serviceReceipt},...(exact ? {exact} : {})})
  }
  const nativeIds = new Set(h3.map(op=>op.id))
  const legacy = rt.jobs.filter(job=>job.goal===goal && (!cutoff || (job.end??job.start)<=cutoff) && job.actor==='main' && !nativeIds.has(job.id) &&
    !job.name.startsWith('hippo_') && ['succeeded','failed','unknown'].includes(job.status))
  for (const job of legacy) {
    observations.push({...jobReceipt(home,task,job),id:job.id,summary:safeText(job.label,140),
      outcome:job.status==='succeeded'?'confirmed':job.status==='failed'?'failed':'unknown'})
  }
  return observations
}

function identity(store: Store, task: Task) {
  return {id:task.id, agent:task.agentId, session:task.runtime?.loop?.window ?? task.childId ?? null,
    workspace:store.workspacePolicy?.id ?? 'desktop', host_generation:store.hostGeneration,
    generation:task.runtime?.loop?.generation ?? 0, goal_revision:task.runtime?.goal}
}

export type CognitiveHostIdentity = ReturnType<typeof identity>

/** Owns the Host-side projection and calls the Python bridge with only authenticated observations. */
export class DesktopCognition {
  constructor(private readonly store: Store, private readonly home: string, private readonly python: string,
    private readonly wheel: string, private readonly contextBudget: number) {}

  enabled(task: Task) { return Boolean(task.compose?.native && task.compose.project && task.runtime?.loop) }

  completionIdentity(task: Task) { return this.enabled(task) ? identity(this.store,task) : undefined }

  private scope(task: Task) {
    return cognitiveScope(this.store,task.compose!.project,task.compose?.peerId ? task.agentId : null)
  }

  private request(task: Task, fields: Record<string,unknown>, signal?: AbortSignal) {
    return runtimeContext(this.python,{...fields,home:this.home,scope:this.scope(task)},signal,this.wheel)
  }

  completion(task: Task, job: Learning, input: LearningInput, assessment: Assessment, cwd: string,
    method: Experience | undefined, previous: {skill:Experience;ref:string} | undefined, applications: string[], contradiction: Job | undefined): Record<string,unknown> | undefined {
    if (!this.enabled(task) || (input.state!=='completed' && input.state!=='failed' && !contradiction)) return
    const proof = task.runtime!.jobs.find(j=>`${task.id}/${j.id}`===assessment.verification)
    const files = Object.keys((method??previous?.skill)?.meta?.preconditions.files??{})
    const environment = currentEnvironment(cwd,files,input.capabilities.tools)
    const sameConditions = files.length > 0 && files.every(p=>method?.meta?.preconditions.files[p]===environment['file/'+p]) &&
      (method?.meta?.preconditions.tools??[]).every(name=>environment['tool/'+name]===true)
    const checked = proof && input.accepted?.job===proof.id && proof.status==='succeeded' && proof.end && input.state==='completed' && (!method || sameConditions)
      ? jobReceipt(this.home,task,proof) : undefined
    const check = checked?.exact ? checked : undefined
    const terms = [...new Set(((method??previous?.skill)?.paths??[]).filter(p=>/\.[a-z0-9]{1,12}$/iu.test(p)))]
    const conditions = method?.meta ? Object.fromEntries([['platform',method.environment],
      ...Object.entries(method.meta.preconditions.files).map(([path,sha])=>['file/'+path,sha]),
      ...method.meta.preconditions.tools.map(name=>['tool/'+name,true])]) : {}
    const proposed = input.state==='completed' && method?.procedures.length && terms.length && sameConditions ? {
      series:method.id, problem:method.purpose, terms, steps:method.procedures,
      checks:method.checks.length?method.checks:['Check the current result against the user acceptance criteria.'],
      conditions, ...(previous && previous.skill.id===method.id ? {predecessor:previous.ref} : {}),
    } : undefined
    const failure = assessment.failures.find(f=>f.status==='failed' || f.status==='mismatch')
    const conflict = contradiction && previous ? jobReceipt(this.home,task,contradiction) : undefined
    return {id:job.id,task:{...job.cognitiveHost, revision:job.revision, outcome:input.state,
      verification:input.execution?.verified, evidence_refs:assessment.evidence.map(item=>item.ref),
      ...(assessment.resources?{resource_observations:assessment.resources}:{})}, environment,
      operations:operations(this.home,task,job.goal,input.finished).slice(-24), ...(check ? {check} : {}),
      ...(proposed ? {method:proposed} : {}), applied:[...new Set(applications)],
      ...(failure ? {failure:{observed:safeText(failure.observed), reason:'Observed Host check or tool failure',
        revisit_when:failure.avoid, terms, action:safeText(failure.operation)}} : {}),
      ...(conflict?.exact && previous ? {conflict:{...conflict,claim:previous.ref}} : {})}
  }

  async deliver(task: Task, record: unknown): Promise<NonNullable<CognitiveDelivery['result']>> {
    const result = await this.request(task,{action:'cognitive.closeout',record})
    if (result.status!=='recorded' && result.status!=='reviewed') throw Error('海马体 Runtime 未确认任务证据')
    return {...(typeof result.method_ref==='string'?{method:result.method_ref}:{}),
      ...(typeof result.failure_ref==='string'?{failure:result.failure_ref}:{}),
      ...(typeof result.terminal_ref==='string'?{terminal:result.terminal_ref}:{})}
  }

  async window(task: Task, cwd: string, known: Experience[], claims: string[], pins: string[], compile: boolean,
    learn: boolean, tools: string[], signal?: AbortSignal): Promise<Compilation | undefined> {
    if (!this.enabled(task)) return
    const rt = task.runtime!, loop = rt.loop!, contract = loop.contract
    const bound = identity(this.store,task)
    const taskId = `${task.id}/goal/${rt.goal}`
    const audience = {task_id:taskId, agent_id:task.agentId, window_id:loop.window??task.childId, generation:loop.generation}
    const acceptance = [...(contract.test ? ['Required project check: '+contract.test] : []),
      ...Object.entries(contract.preserved).map(([p,h])=>'Preserve '+p+' at SHA-256 '+h),
      ...contract.artifacts.map(a=>'Deliver '+a.path+' at SHA-256 '+a.sha256),
      ...(contract.review ? ['Host requires user acceptance.'] : [])]
    const settled = ['completed','failed','canceled'].includes(task.state)
    const spec = {task_id:taskId, scope:this.scope(task), goal:contract.objective,
      acceptance_criteria:acceptance.length ? [...new Set(acceptance)] : ['Follow the current Host task and verify the requested result.'],
      environment:currentEnvironment(cwd,known.flatMap(m=>Object.keys(m.meta?.preconditions.files??{})),tools),
      token_budget:this.contextBudget, context_limit:this.contextBudget, output_reserve:0,
      state:{host:bound,pinned:pins, pending:[...new Set(loop.verification?.conditions.filter(c=>c.status!=='PASS').map(c=>c.reason)??acceptance)],
        hypotheses:[...new Set(loop.verification?.conditions.filter(c=>c.status==='UNKNOWN').map(c=>c.reason)??[])],
        next_steps:loop.next?[loop.next]:[], observed:loop.verification?.refs??[]}}
    const queryTerms=new Set(terms(contract.objective))
    const methodTopics=known.flatMap((method,index)=>{
      const ref=claims[index]
      const matches=terms(method.purpose).filter(term=>queryTerms.has(term) && method.terms?.includes(term))
      return ref && matches.length ? [{ref,terms:matches}] : []
    })
    const result = await this.request(task,{action:'cognitive.window', spec, operations:operations(this.home,task),
      claims, methodTopics, failures:learn, audience, compile,
      ...(settled ? {finish:{source:`${task.id}/terminal/${rt.goal}/${rt.resultRevision??task.revision}`,
        observation:{...bound, verification:loop.verification?.status, host_state:task.state},outcome:task.state==='canceled'?'cancelled':task.state}} : {})},signal)
    signal?.throwIfAborted()
    if (typeof result.checkpoint_ref!=='string') throw Error('海马体 Runtime 未确认检查点')
    this.store.commit('cognitive.checkpoint',JSON.stringify({checkpoint:result.checkpoint_ref, status:result.status,
      capsule:result.capsule_ref, audit:result.audit_ref, bytes:result.context_bytes, gaps:result.gaps, session:audience.window_id,
      generation:audience.generation}),()=>{},task.id)
    if (!compile || result.status!=='READY') return
    const text = result.context
    if (typeof text!=='string' || Buffer.byteLength(text)!==result.context_bytes || Buffer.byteLength(text)>this.contextBudget ||
      result.task_id!==taskId || result.attempt_id!==audience.window_id) throw Error('海马体 Runtime 上下文身份或预算不符')
    const context = object(JSON.parse(text)), host = object(object(context?.current_state)?.host)
    if (context?.scope!==this.scope(task) || host?.host_generation!==bound.host_generation || host?.generation!==bound.generation || host?.session!==bound.session) {
      throw Error('海马体 Runtime 上下文与当前执行窗口不符')
    }
    const refs = new Set(Object.entries({...object(context.required_context),...object(context.optional_context)}).flatMap(([ref,item])=>
      claims.includes(ref) && object(item)?.role==='verified_reference'?[ref]:[]))
    return {context:text,claims:refs}
  }

  async read(task: Task, cwd: string, method: Experience, claim: string, signal?: AbortSignal) {
    const result = await this.request(task,{action:'cognitive.read',claim,claims:[claim],
      environment:currentEnvironment(cwd,Object.keys(method.meta?.preconditions.files??{}),task.runtime?.learningContext?.tools??[])},signal)
    if (result.status!=='READY' || result.ref!==claim || result.revision!==claim || typeof result.base64!=='string') {
      throw Error('海马体 Runtime 要求按当前项目重新核验此方法')
    }
    const bytes = Buffer.from(result.base64,'base64')
    if (result.start!==0 || result.end!==bytes.length || result.byte_size!==bytes.length || digest(bytes)!==result.sha256 || result.sha256!==result.fragment_sha256) {
      throw Error('海马体 Runtime 方法字节或摘要不符')
    }
    return bytes.toString('utf8')
  }
}
