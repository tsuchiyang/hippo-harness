import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { projectName,readBounded,utf8 } from './composition-files.ts'
import { isCheck, localPath, safeText } from './continuity.ts'
import { terms } from './experience-state.ts'
import { permissionBlock } from './task-verification.ts'
import type { Store, Task } from './state.ts'

export interface Reference {kind:string;id:string;title:string;source:string;version:string;token:string;summary:string}
export const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex')
export function reference(space:string,kind:string,id:string,version:string,title:string,source:string,summary:string):Reference {
  const tuple=[space,kind,id,version]
  return {kind,id,version,token:'@{hippo:'+Buffer.from(JSON.stringify(tuple)).toString('base64url')+'}',title:safeText(title,180),source:safeText(source,250),summary:safeText(summary,600)}
}
export function decodeReference(token:string):[string,string,string,string] {
  const match=/^@\{hippo:([a-zA-Z0-9_-]{1,2600})\}$/u.exec(token)
  if(!match)throw Error('引用格式无效')
  const tuple:unknown=JSON.parse(Buffer.from(match[1]!,'base64url').toString('utf8'))
  if(!Array.isArray(tuple)||tuple.length!==4||tuple.some(v=>typeof v!=='string'||v.length>800))throw Error('引用格式无效')
  return tuple as [string,string,string,string]
}
export function selectWorkflow(query:string,hasMethod:boolean,task?:Task) {
  const contract=task?.runtime?.loop?.contract,commitments=(contract?.editPaths?.length??0)+(contract?.artifacts?.length??0)
  if(task?.runtime?.workers.filter(w=>w.status==='working').length) return 'decompose-and-verify'
  if(/成[百千批]|批量|batch|bulk|dataset|所有.{0,8}(图片|图像|行记录)/iu.test(query))return 'bounded-batch'
  if(/并行|独立调研|跨模块|cross.module|independent (teams|modules|workstreams)|parallel research/iu.test(query))return 'decompose-and-verify'
  if(task?.runtime?.jobs.at(-1)?.status==='failed')return 'recall-and-check'
  if(/假设|可行性|调研|研究|未知技术|feasib|hypothesis|investigate whether/iu.test(query))return 'small-probe'
  if(hasMethod||/修复.*(错误|失败)|已知.{0,5}(错误|故障)|bug|regression|known failure/iu.test(query))return 'recall-and-check'
  if(commitments>2)return 'short-plan'
  if(/新增模块|实现模块|多步|实施计划|implement (a |the )?module|migration/iu.test(query))return 'short-plan'
  return 'direct'
}
export const workflowAdvice={
  direct:'Respond or make the requested local change and check it. Use the fewest necessary steps.',
  'recall-and-check':'Read one applicable verified method, inspect its current evidence, repair the specific cause and run the relevant regression.',
  'short-plan':'Record the few dependent steps, implement within scope and test the result.',
  'decompose-and-verify':'Use the current spec to divide independent work. Delegate only when enabled. Assign disjoint write paths, integrate returned receipts and independently verify the combined result.',
  'bounded-batch':'Use a bounded script or existing batch tool for the repeated operation. Check sample quality and total completeness.',
  'small-probe':'State a testable hypothesis, run a cheap bounded probe and expand only when its evidence warrants further investigation.',
}
export function previousModel(task:Task,model:string){
  return task.runtime?.charges.findLast(c=>c.actor==='main'&&c.state!=='reserved'&&c.model!==model)?.model
    ?? task.messages.findLast(m=>m.modelId&&m.modelId!==model&&!m.mailId&&!m.senderId)?.modelId
}
export function continuityCapsule(task:Task,model:string,current?:number) {
  const rt=task.runtime,loop=rt?.loop,contract=loop?.contract
  const prior=previousModel(task,model)
  if(!prior)return
  const originals=task.messages.flatMap((m,i)=>m.from==='user'&&!m.mailId&&!m.senderId&&m.delivery!=='rejected'?[{i,ref:task.id+'/message:'+i,text:safeText(m.text,420)}]:[])
  const direction=current===undefined?originals.at(-1):originals.find(o=>o.i===current)
  const ops=rt?.toolOperations??[],jobs=rt?.jobs??[],receipts=rt?.operations??[]
  return {task:task.id,from:prior,to:model,goal:safeText(contract?.objective??originals[0]?.text??task.title,600),
    userDirection:direction?[{ref:direction.ref,text:direction.text}]:[],constraints:{preserved:Object.keys(contract?.preserved??{}),
      expectedArtifacts:contract?.artifacts??[],requiredCheck:contract?.test??null,reviewRequired:contract?.review??null,
      acceptance:loop?.verification?.conditions?.map(c=>({status:c.status,reason:safeText(c.reason,c.reason.length)}))??[],budget:rt?.limits??{}},
    progress:{state:task.state,stage:task.stage,next:safeText(loop?.next??'',260),facts:loop?.facts?.slice(-8)??[]},
    evidence:jobs.filter(j=>j.resultDigest).slice(-6).map(j=>({job:j.id,status:j.status,sha256:j.resultDigest})),
    settled:ops.filter(o=>o.phase==='CONFIRMED').slice(-6).map(o=>({id:o.id,tool:o.name,receipt:o.receiptDigest??o.evidence??null})),
    serviceReceipts:receipts.filter(o=>o.status==='confirmed').slice(-6).map(o=>({id:o.id,receipt:o.serviceReceipt??null})),
    unknown:[...receipts.filter(o=>o.status==='unknown'||o.status==='issued').map(o=>o.id),
      ...ops.filter(o=>o.phase==='UNKNOWN'||o.phase==='EXECUTING').map(o=>o.id),
      ...(rt?.charges??[]).filter(c=>c.state!=='observed').map(c=>c.id)],
    sources:task.messages.flatMap(m=>(m.attachments??[]).map(a=>a.kind==='file'?a.file.attachmentId:a.kind==='image'?a.image.attachmentId:null)).filter(Boolean).slice(-8)}
}
export function recoveryContext(task:Task,verified:string[]) {
  const rt=task.runtime
  if(!rt)return
  const failed=rt.jobs.filter(j=>j.status==='failed'),loop=rt.loop
  const unknown=[...rt.operations.filter(o=>['unknown','issued'].includes(o.status)).map(o=>o.id),
    ...(rt.toolOperations??[]).filter(o=>o.effect!=='read-only'&&['UNKNOWN','EXECUTING'].includes(o.phase)).map(o=>o.id),
    ...rt.charges.filter(c=>c.state==='unknown').map(c=>c.id)]
  const lastFailure=failed.at(-1),model=rt.charges.findLast(c=>c.attempt?.reason||Number(c.attempt?.responseStatus)>=400)
  const conditions=loop?.verification?.conditions.filter(c=>c.status!=='PASS')??[]
  const permission=permissionBlock(task)
  if(!unknown.length&&!failed.length&&!task.error&&!model&&!conditions.length&&!permission&&!loop?.budgetPause)return
  const category=unknown.length?'unknown-effect':loop?.budgetPause?'budget':permission?'permission':
    lastFailure&&/Win32|ENOENT|missing executable|not recognized|找不到|环境/iu.test(lastFailure.output??'')?'environment':
    lastFailure?'tool':model?'model':conditions.length?'acceptance':'unclassified'
  const attempts=loop?.continuations??0,limit=loop?.limits.continuations??0
  const exhausted=!!loop&&(attempts>=limit||Date.now()>=loop.deadline||loop.noProgress>=loop.limits.noProgress)
  return {category,action:unknown.length?'reconcile-original-operation':category==='budget'||category==='permission'?'await-owner':exhausted?'show-blocker':verified.length?'check-verified-method':'inspect-local-evidence',
    unknown,failed:failed.slice(-3).map(j=>({id:j.id,tool:j.name,evidence:j.resultDigest??null})),
    maxContinuations:limit,alreadyContinued:attempts,deadline:loop?.deadline??null,verifiedMethods:verified.slice(0,3),
    lastCheck:rt.jobs.findLast(j=>isCheck(j.command))?.id??null,unmet:conditions.map(c=>({key:c.key,refs:c.refs}))}
}
export interface ReferenceScope {space:string;project:string;peer:string|null;task?:Task;fileRoot?:string}
export async function localReferences(store:Store,scope:ReferenceScope,query:string,exact?:[string,string,string,string]):Promise<Reference[]>{
  const {space,project,peer}=scope
  const full=store.snapshot(),tasks=full.tasks.filter(t=>t.compose&&(t.compose.project||'')===project&&(t.compose.peerId??null)===peer)
  const rows:Reference[]=[], seen=new Set<string>()
  const add=(kind:string,id:string,title:string,source:string,summary:string,version=hash(summary))=>{
    const r=reference(space,kind,id,version,title,source,summary)
    if(!seen.has(r.token)){seen.add(r.token);rows.push(r)}
  }
  const policy=store.workspacePolicy,name=policy&&'name' in policy&&typeof policy.name==='string'?policy.name:project?basename(project):'当前工作台'
  add('workspace',space,name,'workspace/'+space,project?'项目 '+basename(project):'当前工作台',hash(space+'|'+project))
  const wanted=exact?.[2]??''
  for(const t of tasks.filter(t=>!exact||wanted===t.id||wanted.startsWith(t.id+'/')||['artifact','model'].includes(exact[1])).slice(-120).reverse()){
    const conversation=t.compose!.surface==='chat', messages=t.messages
    const index=exact&&['conversation','task'].includes(exact[1])?Number(wanted.slice(t.id.length+1)):messages.findLastIndex(m=>['user','assistant'].includes(m.from)&&!m.mailId&&!m.senderId&&m.delivery!=='rejected')
    const msg=messages[index]
    if(msg&&['user','assistant'].includes(msg.from)&&!msg.mailId&&!msg.senderId)add(conversation?'conversation':'task',t.id+'/'+index,t.title,'task/'+t.id+'/message/'+index,msg.text,hash(JSON.stringify([msg.from,msg.time,msg.text])))
    if(t.compose!.modelId)add('model',t.compose!.modelId,t.compose!.modelLabel||t.compose!.modelId,'task/'+t.id,t.compose!.modelId)
    for(const m of messages)for(const a of m.attachments??[]){
      if(a.kind==='folder')continue
      const asset=a.kind==='file'?a.file:a.image
      const sha=String(asset.attachmentId).replace(/^sha256:/u,'')
      if(/^[a-f0-9]{64}$/u.test(sha)&&store.trust.decision({category:'artifact',action:'read',risk:'read',path:a.name}).allowed)
        add('artifact','sha256:'+sha,a.name,'task/'+t.id,a.name+' · '+asset.bytes+' B',sha)
    }
  }
  for(const p of (full.peers??[]).filter(p=>p.project===project&&(!peer||p.id===peer)))add('agent',p.id,p.name,'workspace/'+space,p.name+' · '+p.access,hash(JSON.stringify([p.name,p.project,p.access,p.status])))
  const named=exact?.[1]==='file'?exact[2]:query.trim().replace(/^@/u,'')
  if(project&&named.length<=240&&/^[\p{L}\d_.\/ -]+\.[a-z\d]{1,12}$/iu.test(named)){
    const root=scope.fileRoot??project,local=localPath(root,named)
    if(local&&projectName(local)&&store.trust.decision({category:'file',action:'read',risk:'read',path:local}).allowed){
      try{
        const bytes=await readBounded(root,local,65536),text=utf8(bytes)
        store.trust.assert({category:'file',action:'read',risk:'read',path:local})
        add('file',local,basename(local),'project/'+basename(project)+'/'+local,text.slice(0,900),hash(bytes))
      }catch{ /* A changed file disappears from this authorized projection. */ }
    }
  }
  return rows
}
export function matchReferences(rows:Reference[],query:string) {
  const q=query.trim().replace(/^@/u,'').toLowerCase()
  if(!q)return rows.slice(0,30)
  const words=terms(q)
  return rows.map(r=>{
    const title=r.title.toLowerCase(),text=[r.id,r.title,r.source,r.summary].join(' ').toLowerCase()
    const score=Number(title===q)*20+Number(text.includes(q))*8+words.filter(t=>text.includes(t)).length
    return {r,score}
  }).filter(m=>m.score>0).sort((a,b)=>b.score-a.score).slice(0,24).map(m=>m.r)
}
