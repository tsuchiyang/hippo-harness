/** Task-owned adapter for a configured local service that supports lookup by client operation ID. */
import { randomUUID } from 'node:crypto'
import {mkdirSync,writeFileSync,renameSync} from 'node:fs'
import {join} from 'node:path'
import {receiptReference,writeToolReceipt} from './tool-contract.ts'
import { digest, now, safeText, type Operation } from './continuity.ts'
import { HippoError, Store, type Task, type TaskId } from './state.ts'

export async function lookupPendingOperations(service:Operations,task:Task,signal:AbortSignal) {
  for(const op of task.runtime?.operations??[]){
    if((op.status==='issued'||op.status==='unknown') && op.origin===service.origin){
      signal.throwIfAborted()
      await service.request(task.id,'lookup',op.id,'',signal)
    }
  }
}

export function operationOrigin(origin?: string) {
  if (!origin) return
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(origin) || Number(origin.split(':')[2]) > 65535) {
    throw new HippoError('OPERATION_ORIGIN', '操作服务需要本机地址和端口')
  }
  return origin
}
export class Operations {
  constructor(private store: Store, readonly origin?: string, private readonly home?:string) { operationOrigin(origin) }
  private publish(task:TaskId, observed:Operation){
    const op=this.store.task(task).runtime!.toolOperations?.find(o=>o.id===observed.job)
    if(!this.home||op?.phase!=='UNKNOWN'||!['confirmed','failed'].includes(observed.status))return
    const value=JSON.stringify(observed), stamp=now(), failed=observed.status==='failed'
    const receipt=writeToolReceipt(this.home,task,op.id,{value,content:[{type:'text',text:value}],isError:false})
    const dir=join(this.home,'tasks',task,'evidence'),file=join(dir,digest(op.id)+'.txt')
    // Keep an already published native evidence page and its original digest. The authoritative lookup has a separate immutable receipt.
    const originalJob=this.store.task(task).runtime!.jobs.find(j=>j.id===op.id)
    if(originalJob&&!originalJob.resultDigest){mkdirSync(dir,{recursive:true});writeFileSync(file+'.pending',value,{flush:true});renameSync(file+'.pending',file)}
    this.store.change(task,'tool.reconciled',JSON.stringify({operationId:op.id,externalId:observed.id}),rt=>{
      const entry=rt.toolOperations!.find(o=>o.id===op.id)!
      if(entry.phase!=='UNKNOWN')return
      Object.assign(entry,{previousReceipt:entry.receiptDigest,plainReceipt:false,phase:failed?'FAILED':'CONFIRMED',reason:'ORIGINAL_SERVICE_RECEIPT',
        nativeJob:observed.providerId,externalId:observed.id,ended:stamp,receiptDigest:receipt,receiptPath:receiptReference(task,op.id,receipt),evidence:task+'/'+op.id,
        outputDigest:digest(value),textBytes:Buffer.byteLength(value),resultFailed:failed})
      const job=rt.jobs.find(j=>j.id===op.id)
      if(job){
        job.status=failed?'failed':'succeeded';job.end=stamp
        if(!job.resultDigest)Object.assign(job,{resultDigest:digest(value),resultBytes:Buffer.byteLength(value),output:safeText(value,1000)})
      }
    })
  }
  async request(task: TaskId, action: string, key: string | undefined, payload: string, signal: AbortSignal, job?:string) {
    signal.throwIfAborted()
    if (!this.origin || !['start','lookup'].includes(action) || payload.length > 8000) {
      throw new Error('外部操作参数或服务未配置')
    }
    const rows = this.store.task(task).runtime!.operations
    if (action === 'lookup' && key === undefined) {
      const pending = rows.filter(o => o.origin === this.origin && (o.status === 'issued' || o.status === 'unknown'))
      if (pending.length !== 1) return JSON.stringify({
        status: pending.length ? 'selection-required' : 'none',
        total: pending.length,
        candidates: pending.slice(0,5).map(o => ({id:o.id,key:safeText(o.key,100),status:o.status,created:o.created})),
      })
      key = pending[0]!.id
    }
    if (typeof key !== 'string' || !key.trim() || key.length > 140) throw new HippoError('OPERATION_KEY','请提供原操作的标识')
    const hash = digest(payload)
    const old = rows.find(o=>o.id===key) ?? rows.find(o=>o.key===key) ??
      (action==='start'?rows.find(o=>o.hash===hash && o.origin===this.origin):undefined)
    if (old && old.origin !== this.origin) throw new Error('操作服务已变更，请核对原服务')
    if (action === 'lookup' && !old) throw new Error('找不到原操作编号')
    if (action === 'start' && old && old.hash !== hash) throw new Error('同一操作标识不能对应不同内容')
    if (old?.status === 'confirmed' || old?.status === 'failed') {this.publish(task,old);return JSON.stringify(old)}
    const op: Operation = old ?? { id: randomUUID(), key, hash, origin: this.origin, status: 'issued', created: now(), ...(job?{job}:{}) }
    // A repeated start only looks up the original call, including after a crash with no provider ID.
    if (!old) this.store.change(task, 'operation.issued', '已登记外部操作意图', rt => rt.operations.push(op))
    const path = old ? '/operations/' + encodeURIComponent(op.providerId ?? 'by-client/' + op.id) : '/operations'
    let patch: Partial<Operation> = { status: 'unknown' }
    try {
      const response = await fetch(this.origin + path.replace('by-client%2F', 'by-client/'), {
        method: old ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        ...(old ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: op.id, payload }) }) })
      const remote = response.headers.get('x-operation-id')
      if (!old && remote && /^[\w.-]{1,150}$/u.test(remote)) patch.providerId = remote
      if (response.ok) {
        const reader = response.body?.getReader()
        const chunks: Uint8Array[] = []; let length = 0
        if (reader) for (;;) {
          const part = await reader.read()
          if (part.done) break
          length += part.value.length
          if (length > 64000) { await reader.cancel(); throw new Error('操作结果过长') }
          chunks.push(part.value)
        }
        const raw=Buffer.concat(chunks).toString('utf8'),data=JSON.parse(raw)
        const responseId=data.id??remote
        const matches=typeof responseId==='string' && /^[\w.-]{1,150}$/u.test(responseId) &&
          (!remote||remote===responseId) && (data.clientId===undefined||data.clientId===op.id) &&
          (!old || (old.providerId ? responseId===old.providerId : responseId===op.id||data.clientId===op.id))
        if(matches)patch.providerId=responseId
        if (matches && ['completed','failed'].includes(data.status)) {
          if(this.home && op.job){
            const value=JSON.stringify({origin:this.origin,method:old?'GET':'POST',lookup:old?.providerId??op.id,client:op.id,job:op.job,hash:op.hash,header:remote,raw})
            patch.serviceReceipt=writeToolReceipt(this.home,task,op.id,{value,content:[{type:'text',text:value}],isError:false})
          }
          patch.status = data.status === 'completed' ? 'confirmed' : 'failed'
          patch.result = safeText(String(data.result ?? ''), 2000)
        }
      }
    } catch { /* An absent reply cannot establish whether the service acted. Retain original ID. */ }
    this.store.change(task, 'operation.observed', '已记录原操作的可确认状态', rt => {
      const row = rt.operations.find(o => o.id === op.id)!
      if (row.status !== 'confirmed' && row.status !== 'failed') Object.assign(row, patch)
    })
    const observed=this.store.task(task).runtime!.operations.find(o=>o.id===op.id)!
    this.publish(task,observed)
    return JSON.stringify(observed)
  }
}
