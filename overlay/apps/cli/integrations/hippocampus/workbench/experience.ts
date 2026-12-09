/** One evidence-backed learning library over the durable workbench task ledger. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { currentVerification, digest, namedConditions, now, runtime, safeText, stamp, type Experience, type Job, type Learning, type SkillPin } from './continuity.ts'
import { assess, owns, portableMethod, type Method } from './experience-distil.ts'
import { capture, corrected, legacyMethods, ownerOf, pointerTarget, smallFile, terms, verifiedJob, type CapabilityContext, type TrustReview, type Validation } from './experience-state.ts'
import { Store, type Task, type TaskId } from './state.ts'
import { executionDirectory } from './peer-workspace.ts'
import { checkValue } from './value-evidence.ts'
import { runtimeContext } from './runtime-context.ts'
import type { DesktopCognition } from './cognitive-desktop.ts'
import { object } from './model-route.ts'

function allMethods(store: Store): Method[] {
  return store.snapshot().tasks.flatMap(task=>(task.runtime?.learning??[]).flatMap(row=>{
    if (row.status!=='complete') return []
    return [row.skill,row.portable].flatMap(skill=>{
      if (!skill) return []
      const last=row.reviews?.findLast(r=>r.id===skill.id && r.version===skill.version)
      const user=row.grants?.some(g=>g.id===skill.id && g.scope==='user') && skill.meta?.pointer
      const successor=row.reviews?.findLast(r=>r.id===skill.id && r.version===skill.version && r.state==='superseded')
      const state=last?.state==='deprecated'?'deprecated':successor?'superseded':last?.state??skill.meta?.state??'provisional'
      const verified=row.reviews?.findLast(r=>r.id===skill.id && r.version===skill.version && r.state==='validated')
      const effective=skill.meta?{...skill,meta:{...skill.meta,state,...(verified?{lastVerified:verified.at,verificationRef:verified.ref}:{}),
        ...(successor?.supersededBy?{supersededBy:successor.supersededBy}:{}),...(user?{scope:'user' as const,owner:'current-user'}:{})}}:skill
      return [{task,row,skill:effective,file:skill===row.skill?row.file:row.portableFile,state}]
    })
  }))
}
function visible(t: Task,m: Method) {
  const project=t.compose?.project, same=Boolean(project && project===m.task.compose?.project)
  const scope=m.skill.meta?.scope
  if (scope==='general' || scope==='user') return Boolean(m.skill.meta?.pointer)
  if (m.row.grants?.some(g=>g.id===m.skill.id && g.scope==='project') && same) return true
  return same && !m.task.compose?.peerId || (project===m.task.compose?.project && ownerOf(t)===ownerOf(m.task))
}
function currentMethods(store: Store,t: Task) {
  const latest=new Map<string,Method>()
  for (const m of allMethods(store).filter(x=>visible(t,x))) {
    const old=latest.get(m.skill.id)
    if (!old || old.skill.version<m.skill.version || old.skill.version===m.skill.version && (old.row.ended??'')<=(m.row.ended??'')) latest.set(m.skill.id,m)
  }
  return [...latest.values()]
}
function entryKey(m: Method) {return m.task.id+'/'+m.row.id}
function matchesPin(m:Method,p:SkillPin) {
  return m.skill.id===p.id && m.skill.version===p.version && m.task.id===p.source && m.row.id===p.learningId
}
function intactCheck(home:string,task:TaskId,job:Job) {
  try{return Boolean(job.resultDigest && digest(readFileSync(join(home,'tasks',task,'evidence',digest(job.id)+'.txt')))===job.resultDigest)}
  catch {return false}
}
function activePins(t:Task) {
  return new Map((t.runtime?.activations??[]).map(p=>[p.id,p]))
}
function makePin(t:Task,m:Method,at:string,eligibility:SkillPin['eligibility']='unrecorded',issue=''):SkillPin {
  const meta=m.skill.meta
  return {id:m.skill.id,version:m.skill.version,source:m.task.id,learningId:m.row.id,
    evidenceRef:meta?.verificationRef??m.skill.refs.at(-1)??entryKey(m),agentId:t.agentId,taskId:t.id,
    activatedAt:at,...(t.childId?{window:t.childId}:{}),environment:m.skill.environment,
    preconditions:structuredClone(meta?.preconditions??{files:{},tools:[]}),documentHash:meta?.documentHash??'',
    ...(meta?.pointer?{pointer:meta.pointer}:{}),eligibility,...(issue?{conditionIssue:issue}:{})}
}
function pinTrust(m:Method) {
  if (m.state!=='superseded') return m.state
  const published=[m.row.skill,m.row.portable].find(s=>s?.id===m.skill.id && s.version===m.skill.version)
  return m.row.reviews?.findLast(r=>r.id===m.skill.id && r.version===m.skill.version && r.state!=='superseded')?.state??published?.meta?.state??'provisional'
}
function knownFailures(store:Store,t:Task,query:string) {
  // Notes may include diagnostic excerpts. Private drafts share methods only after a grant.
  const tasks=store.snapshot().tasks.filter(x=>x.compose?.project===t.compose?.project && (ownerOf(t)===ownerOf(x) || Boolean(t.compose?.project && !x.compose?.peerId)))
  const rows=tasks.flatMap(x=>(x.runtime?.learning??[]).filter(l=>l.status==='complete' && l.assessment))
  const resolved=new Set(rows.flatMap(l=>l.assessment?.recheckedFailures??[])), words=terms(query)
  return rows.flatMap(l=>{
    const relevance=terms(l.capture?.goalText??l.skill?.purpose??'').filter(w=>words.includes(w)).length
    return (l.assessment?.failures??[]).filter(f=>!f.repairRef && !resolved.has(f.ref) && (relevance || query.includes(f.operation)))
      .map(f=>({failure:f,relevance,time:l.ended??l.started}))
  }).sort((a,b)=>b.relevance-a.relevance || b.time.localeCompare(a.time)).slice(0,3).map(x=>x.failure)
}
function inspectInputs(m: Method,cwd: string,tools: string[],native:CapabilityContext['native']=[]) {
  const s=m.skill, meta=s.meta
  if (!meta) return {issue:'Legacy experience has no verified preconditions.',material:false}
  if (meta.documentHash && (!m.file || digest(smallFile(m.file)??'')!==meta.documentHash)) return {issue:'The editable skill document changed.',material:true}
  const target=meta.pointer ? pointerTarget(cwd,meta.pointer) : undefined
  if (meta.pointer) {
    if (!target) return {issue:'The current manifest has no matching local target.',material:false}
  } else {
    const current=namedConditions(cwd,Object.keys(meta.preconditions.files))
    if (s.environment!==current.environment || Object.entries(meta.preconditions.files).some(([p,v])=>current.files[p]!==v)) {
      return {issue:'Referenced files or dependency manifests changed.',material:true}
    }
  }
  if (meta.preconditions.tools.some(n=>!tools.includes(n))) return {issue:'Required tools are unavailable in this Agent session.',material:false}
  for(const [key,hash] of Object.entries(meta.preconditions.nativeSkills??{})) {
    const source=native.find(n=>n.source+'/'+n.name===key)
    if (!source?.path) return {issue:'A supporting native skill is unavailable.',material:false}
    if (digest(smallFile(source.path)??'')!==hash) return {issue:'A supporting native skill changed.',material:true}
  }
  if (meta.preconditions.environmentNames?.some(n=>process.env[n]===undefined)) return {issue:'A previously observed environment prerequisite needs a local check.',material:true}
  return {issue:'',material:false,target}
}
function body(s: Experience) {
  return ['# '+s.purpose,'','范围 '+(s.meta?.scope??'project'),'信任记录 '+(s.meta?.state??'provisional')+
    (s.meta?.lastVerified?' · '+s.meta.lastVerified:''),'本次增量 '+s.delta,...s.procedures,
    ...(s.meta?.preconditions.environmentNames??[]).map(n=>'核对环境变量是否已设置 '+n),
    ...s.checks.map(x=>'核验 '+x),...s.avoid.map(x=>'已知失败条件 '+x),
    ...s.feedback.map(x=>'原任务用户纠正（引文） '+safeText(x,240)),
    '使用前核对目标环境，交付前重新验证。',...(s.meta?.pointer?[]:['依据 '+s.refs.join('、')])].join('\n')
}
function markdown(s: Experience) {
  return '---\nname: hippo-'+s.id+'\ndescription: '+JSON.stringify(s.purpose)+'\n---\n'+body(s)+'\n'
}
function write(path: string,value: string) {writeFileSync(path+'.tmp',value,'utf8');renameSync(path+'.tmp',path)}

export class ExperienceLibrary {
  private closing=false
  private projects=new Map<string,Promise<void>>()
  private running=new Map<string,Promise<void>>()
  private checkpoints=new Map<TaskId,Promise<void>>()
  // Serialize distillation only. Independent Agent execution and model requests stay concurrent.
  private tail=Promise.resolve()
  constructor(private store: Store,private home: string,private python: string,private cognition?: DesktopCognition) {}
  cognitiveEnabled(task: Task) { return this.cognition?.enabled(task) === true }

  private cognitiveMethods(task: Task) {
    const latest = currentMethods(this.store,task), pins = activePins(task)
    return allMethods(this.store).filter(m=>m.row.cognitive?.result?.method && m.skill.id===m.row.skill?.id && !m.skill.meta?.pointer && visible(task,m) &&
      m.state!=='deprecated' && !latest.some(v=>v.skill.id===m.skill.id && v.state==='deprecated') &&
      (latest.some(v=>entryKey(v)===entryKey(m) && v.skill.id===m.skill.id) ||
        [...pins.values()].some(pin=>matchesPin(m,pin))))
  }

  async cognitiveWindow(task: Task,cwd: string,compile: boolean,learn: boolean,signal?: AbortSignal,tools=task.runtime?.learningContext?.tools??[]) {
    if (!this.cognition?.enabled(task)) return
    const methods = learn ? this.cognitiveMethods(task) : []
    const claims = methods.map(m=>m.row.cognitive!.result!.method!)
    const pins = methods.filter(m=>[...activePins(task).values()].some(pin=>matchesPin(m,pin))).map(m=>m.row.cognitive!.result!.method!)
    try {
      if (compile) await this.checkpoints.get(task.id)
      signal?.throwIfAborted()
      const result = await this.cognition.window(task,cwd,methods.map(m=>m.skill),claims,[...new Set(pins)],compile,learn,tools,signal)
      const current = learn ? this.cognitiveMethods(this.store.task(task.id)).map(m=>m.row.cognitive!.result!.method!) : []
      if (JSON.stringify(current)!==JSON.stringify(claims)) return
      return result
    } catch (error) {
      if (!signal?.aborted) this.store.commit('cognitive.unavailable','海马体认知上下文暂不可用，使用当前任务记录',()=>{},task.id)
    }
  }

  saveCognitiveProgress(task: Task,cwd: string,learn: boolean) {
    if (this.closing || !this.cognitiveEnabled(task)) return
    const previous=this.checkpoints.get(task.id)??Promise.resolve()
    const write=previous.then(async()=>{await this.cognitiveWindow(task,cwd,false,learn)}).finally(()=>{
      if (this.checkpoints.get(task.id)===write) this.checkpoints.delete(task.id)
    })
    this.checkpoints.set(task.id,write)
  }
  resume(learn=true) {
    for (const t of this.store.snapshot().tasks) {
      for (const j of t.runtime?.learning??[]) if (learn && (j.status==='queued' || this.cognition && j.cognitive && !j.cognitive.result)) this.schedule(t.id,j.id)
      // Recover an outcome committed just before a service interruption. Preserve old completed task histories.
      if (!learn) continue
      if (this.store.interruptedAtStartup.has(t.id) && !t.compose?.native) {
        this.store.change(t.id,'learning.recovered','已记录登记任务的中断原因',(_rt,row)=>this.registeredOutcome(row,t.revision!))
      } else if ((this.store.interruptedAtStartup.has(t.id) || t.runtime?.learningContext) && t.runtime?.resultRevision &&
          ['completed','blocked','failed','canceled','interrupted'].includes(t.state) && !t.runtime.learning.some(l=>l.revision===t.runtime!.resultRevision)) this.enqueue(t,t.error??t.state)
    }
  }
  async close() {this.closing=true;await Promise.allSettled([...this.running.values(),...this.checkpoints.values()])}
  async ready(project:string) {await this.projects.get(project)}
  refresh(t:Task,cwd:string,context:CapabilityContext) {
    const capabilities={...context,native:[...context.native.filter(x=>x.source!=='project-legacy'),...legacyMethods(cwd)]}
    if (JSON.stringify(t.runtime?.learningContext)!==JSON.stringify(capabilities)) this.store.change(t.id,'learning.capabilities','已更新蒸馏前的可用工具与技能',r=>{r.learningContext=capabilities})
  }
  /** Registered plans expose verifier receipts and their own meter, but no DSH project tool trace. */
  registeredOutcome(t:Task,revision:number) {
    if (t.compose?.native) return
    const rt=t.runtime??=runtime(), report=object(t.result?.report)
    const references=t.state==='completed' && Array.isArray(report?.tasks) ? report.tasks.flatMap((value,i)=>{
      const item=object(value),receipt=object(item?.receipt)
      return item?.state==='committed' && receipt?.status==='committed' && receipt.task_id===item.taskId && typeof receipt.commit_id==='string'
        ? [t.id+'/result/report/tasks/'+i+'/receipt']:[]
    }):[]
    const input=capture(t), at=t.updatedAt
    rt.resultRevision=revision
    rt.learning.push({id:randomUUID(),revision,goal:rt.goal,cursor:0,status:'complete',started:at,ended:at,outcome:t.state,capture:input,
      assessment:{decision:references.length?'evidence-only':input.stop?'failure-only':'no-delta',delta:[],coveredBy:[],environment:typeof report?.head==='string'?report.head:'unobserved',
        evidence:[{kind:'user-statement',ref:input.goalRef},...references.map(ref=>({kind:'verification' as const,ref}))],
        failures:input.stop?[{ref:t.id+'/state',environment:'registered-runtime',operation:'registered plan',status:t.state,observed:input.stop,assumption:null,
          repair:null,repairRef:null,changedFiles:[],avoid:'Inspect the original registered Runtime receipt.'}]:[],
        metrics:null,verification:references[0]??null,applied:[],external:{agent:t.agentId,project:t.compose?.project??this.store.agent(t.agentId).project,
          runId:t.runId,paidCalls:typeof report?.paidCalls==='number'?report.paidCalls:null}}})
  }
  enqueue(task:Task,outcome:string) {
    const rt=task.runtime
    if (!rt || !task.compose?.native) return
    const revision=rt.resultRevision??task.revision
    if (!revision || this.store.task(task.id).runtime?.learning.some(l=>l.revision===revision)) return
    const host=this.cognition?.completionIdentity(task)
    const job:Learning={id:randomUUID(),revision,goal:rt.goal,cursor:rt.jobs.length,started:now(),status:'queued',outcome,capture:capture(task),
      ...(host ? {cognitiveHost:host} : {})}
    this.store.change(task.id,'learning.queued','已登记本次任务的学习证据',r=>r.learning.push(job))
    this.schedule(task.id,job.id)
  }
  retry(id:TaskId) {
    const j=this.store.task(id).runtime?.learning.findLast(l=>l.status==='failed' || this.cognition && l.cognitive && !l.cognitive.result)
    if (j) this.schedule(id,j.id)
  }
  private schedule(id:TaskId,jobId:string) {
    if (this.closing || this.running.has(jobId)) return
    const key=this.store.task(id).compose?.project || id
    const work=this.tail.then(async()=>{
      await new Promise<void>(ok=>setImmediate(ok))
      if (!this.closing) await this.learn(id,jobId)
    }).catch(error=>{
      this.store.change(id,'learning.failed','经验整理可重试',rt=>Object.assign(rt.learning.find(l=>l.id===jobId)!,{status:'failed',error:safeText(String(error)),ended:now()}))
    }).finally(()=>{
      this.running.delete(jobId)
      if (this.projects.get(key)===work) this.projects.delete(key)
    })
    this.tail=work;this.projects.set(key,work);this.running.set(jobId,work)
  }
  private review(m:Method,state:Validation,reason:string,ref:string,supersededBy?:number,archived=false) {
    const record:TrustReview={id:m.skill.id,version:m.skill.version,state,reason,ref,at:now(),...(supersededBy?{supersededBy}:{}),...(archived?{archived:true as const}:{})}
    this.store.change(m.task.id,'learning.review',reason,rt=>{
      const l=rt.learning.find(x=>x.id===m.row.id)!
      const last=l.reviews?.findLast(x=>x.id===record.id && x.version===record.version)
      if (last?.state===state && last.ref===ref && last.reason===reason) return
      const reviews=l.reviews??=[]
      reviews.push(record)
    })
    m.state=state
  }
  private async learn(id:TaskId,jobId:string) {
    const t=this.store.task(id),rt=t.runtime!,l=rt.learning.find(x=>x.id===jobId)!
    if (l.status==='complete') { await this.deliverCognition(t,l); return }
    if (l.status==='canceled') return
    this.store.change(id,'learning.started','正在对照已有能力与执行证据',r=>{r.learning.find(x=>x.id===jobId)!.status='running'})
    // A queued v1 record predates frozen inputs. Keep it readable, but never grant trust on reconstructed evidence.
    const input=l.capture??{...capture(t),from:0,accepted:undefined}
    const cwd=executionDirectory(this.home,t)
    for (const correction of input.corrections) this.correct({...t,runtime:{...rt,selected:input.selected}},correction.text,correction.ref)
    const latest=currentMethods(this.store,t)
    const pinned=allMethods(this.store).filter(m=>visible(t,m) && input.selected.some(s=>s.used && s.source===m.task.id && s.id===m.skill.id && s.version===m.skill.version))
    const methods=[...latest,...pinned.filter(m=>!latest.some(x=>entryKey(x)===entryKey(m) && x.skill.id===m.skill.id))]
    const accepted=input.accepted, check=accepted && rt.jobs.find(j=>j.id===accepted.job)
    if (check && accepted) {
      let verified=false
      try {verified=Boolean(intactCheck(this.home,id,check) &&
        stamp(cwd,Object.keys(accepted.stamp.files)).digest===accepted.stamp.digest)} catch { /* Incomplete evidence cannot confer trust. */ }
      if (!verified) delete input.accepted
    }
    const recorded=input.valueReview?.final
    if (recorded?.status==='matched') {
      const message=(ref:string|null)=>ref?.startsWith(id+'/message:')?t.messages[Number(ref.split(':').at(-1))]:undefined
      const prompt=message(input.goalRef),answer=message(input.finalRef)
      const fresh=answer?.from==='assistant' && checkValue(this.home,cwd,id,l.goal??rt.goal,prompt?.text??input.goalText,answer.text,rt.jobs.slice(input.from,l.cursor))
      if (!fresh || fresh.status!=='matched' || fresh.source!==recorded.source || fresh.sourceHash!==recorded.sourceHash ||
          fresh.answerHash!==recorded.answerHash || !fresh.readJob || fresh.readJob!==recorded.readJob) {
        input.valueReview={...input.valueReview,final:{...recorded,status:'unverified'}}
      }
    }
    const result=assess(t,l,input,cwd,methods)
    const {assessment,prior,skill}=result
    const observed=this.store.desktopResources?.activity.evidence(this.store.workspacePolicy?.id??'legacy',t.id,
      Date.parse(t.messages[input.fromMessage]?.time??l.started),Date.parse(input.finished))
    if(observed)assessment.resources=observed
    const proof=rt.jobs.find(j=>t.id+'/'+j.id===assessment.verification)
    if (proof) assessment.recheckedFailures=knownFailures(this.store,t,input.goalText)
      .filter(f=>f.operation===proof.command && f.environment===proof.after?.environment).map(f=>f.ref)
    const portable=result.portable && proof ? portableMethod(result.portable,t,proof):undefined
    const newPortable=portable && !methods.some(m=>m.skill.id===portable.id ||
      m.skill.meta?.scope==='user' && m.skill.meta.pointer===portable.meta?.pointer) ? portable:undefined
    const revoked=skill && methods.find(m=>m.skill.id===skill.id && m.state==='deprecated')
    const portablePrior=portable && methods.find(m=>m.skill.meta?.pointer===portable.meta?.pointer && m.state==='provisional' && m.task.compose?.project!==t.compose?.project &&
      assessment.applied.some(a=>a.id===m.skill.id && a.verified))
    const root=join(this.home,'tasks',id,'learning',jobId)
    const publications=[{method:revoked?undefined:skill,dir:root},{method:newPortable,dir:join(root,'general')}]
    const screened:{dir:string;doc:string;sidecar:string}[]=[]
    for (const {method,dir} of publications) if (method) {
      const doc=markdown(method)
      method.meta!.documentHash=digest(doc)
      const sidecar=JSON.stringify(method,null,2)+'\n'
      await runtimeContext(this.python,{action:'skill',text:doc+'\n'+sidecar})
      screened.push({dir,doc,sidecar})
    }
    // A user can revoke a method while Runtime screens an export. A late result cannot restore it.
    const live=prior && currentMethods(this.store,t).find(m=>m.skill.id===prior.skill.id)
    const withdrawn=revoked || live && (live.state==='deprecated' || live.state==='superseded' ||
      live.state==='needs-revalidation' && live.row.reviews?.at(-1)?.at!==prior?.row.reviews?.at(-1)?.at)
    // Distillation may run after another owner has published. Compare the observed base, never rebase implicitly.
    const competing=prior && this.store.snapshot().tasks.flatMap(x=>x.runtime?.learning??[]).some(x=>
      x.proposal?.id===prior.skill.id && x.proposal.base===prior.skill.version && x.proposal.baseRecord===entryKey(prior))
    const stale=Boolean(prior && (!live || live.state==='superseded' || live.skill.version!==prior.skill.version || entryKey(live)!==entryKey(prior)))
    const propose=Boolean(prior && skill && assessment.verification && (stale || competing || !owns(t,prior)) && !revoked && live?.state!=='deprecated')
    if (propose || withdrawn || stale) {const old=prior??revoked??live!;assessment.decision='evidence-only';assessment.candidate={id:old.skill.id,version:old.skill.version}}
    else for(const {dir,doc,sidecar} of screened) {mkdirSync(dir,{recursive:true});write(join(dir,'SKILL.md'),doc);write(join(dir,'experience.json'),sidecar)}
    const published=!withdrawn && !stale && !propose
    const priorRef = prior?.row.cognitive?.result?.method
    const applicationRefs = assessment.applied.filter(a=>a.verified).flatMap(a=>{
      const applied=methods.find(m=>m.skill.id===a.id && m.skill.version===a.version)
      return applied?.row.cognitive?.result?.method ? [applied.row.cognitive.result.method] : []
    })
    const contradiction = rt.jobs.find(j=>`${id}/${j.id}`===result.contradiction && j.status==='failed')
    const closeout = l.cognitiveHost && this.cognition?.completion(t,l,input,assessment,cwd,published ? skill ?? (result.revalidated ? prior?.skill : undefined) : undefined,
      prior && priorRef ? {skill:prior.skill,ref:priorRef} : undefined,applicationRefs,contradiction)
    const request = closeout && JSON.stringify(closeout)
    if (request) { mkdirSync(root,{recursive:true});write(join(root,'cognitive-request.json'),request) }
    const cognitive = request && {requestSha256:digest(request)}
    this.store.commit('learning.completed','已保存能力差异与核验回执',s=>{
      const task=s.tasks.find(x=>x.id===id)!, row=task.runtime!.learning.find(x=>x.id===jobId)!
      Object.assign(row,{assessment,ended:now(),status:'complete',...(skill && published?{skill,file:join(root,'SKILL.md')}:{}),...(cognitive?{cognitive}:{})})
      if (propose && prior && skill && assessment.verification) {
        const baseRecord=entryKey(prior)
        for (const other of s.tasks.flatMap(x=>x.runtime?.learning??[])) {
          if (other.proposal?.id===skill.id && other.proposal.baseRecord===baseRecord && other.proposal.base===prior.skill.version) other.proposal.status='conflict'
        }
        const metadata={...skill.meta!}
        delete metadata.documentHash
        row.proposal={id:skill.id,base:prior.skill.version,baseSource:prior.task.id,baseRecord,agentId:t.agentId,taskId:t.id,
          at:now(),proof:assessment.verification,status:competing||stale?'conflict':'pending',
          candidate:{...skill,meta:{...metadata,state:'provisional',lastVerified:null,verificationRef:null}}}
      }
      delete row.error
      if (newPortable && published) Object.assign(row,{portable:newPortable,portableFile:join(root,'general','SKILL.md')})
      if (portablePrior && assessment.verification) {
        const original=s.tasks.find(x=>x.id===portablePrior.task.id)!.runtime!.learning.find(x=>x.id===portablePrior.row.id)!
        const last=original.reviews?.findLast(r=>r.id===portablePrior.skill.id)
        if (!last || last.state==='provisional') (original.reviews??=[]).push({id:portablePrior.skill.id,version:portablePrior.skill.version,state:'validated',at:now(),
          ref:assessment.verification,reason:'The manifest procedure was applied and independently checked in another project.'})
      }
      for (const a of assessment.applied) {
        const selected=task.runtime!.selected.find(x=>x.id===a.id && x.version===a.version && x.used)
        if (selected && a.verified && assessment.verification) selected.verifiedBy=assessment.verification
      }
      if (!prior || !published || !owns(t,prior)) return
      const target=s.tasks.find(x=>x.id===prior.task.id)!.runtime!.learning.find(x=>x.id===prior.row.id)!
      const state=skill?'superseded':result.contradiction?'needs-revalidation':result.revalidated?'validated':undefined
      if (state) (target.reviews??=[]).push({id:prior.skill.id,version:prior.skill.version,state,at:now(),
        reason:skill?'Verified successor with changed conditions.':result.contradiction?'Observed contradictory check.':'Rechecked with current task evidence.',
        ref:result.contradiction??assessment.verification??id+'/'+jobId,...(skill?{supersededBy:skill.version}:{})})
    },id)
    if (cognitive) {
      const saved=this.store.task(id)
      await this.deliverCognition(saved,saved.runtime!.learning.find(row=>row.id===jobId)!)
    }
  }

  private async deliverCognition(task: Task, job: Learning) {
    if (!this.cognition || !job.cognitive || job.cognitive.result) return
    try {
      const request=readFileSync(join(this.home,'tasks',task.id,'learning',job.id,'cognitive-request.json'))
      if (digest(request)!==job.cognitive.requestSha256) throw Error('海马体学习请求摘要不符')
      const result=await this.cognition.deliver(task,JSON.parse(request.toString('utf8')))
      this.store.change(task.id,'cognitive.closeout','海马体已确认学习证据',rt=>{
        const delivery=rt.learning.find(l=>l.id===job.id)!.cognitive!
        delivery.result=result
        delete delivery.retry
      })
    } catch (error) {
      this.store.change(task.id,'cognitive.closeout-pending','海马体学习证据保留待重试',rt=>{rt.learning.find(l=>l.id===job.id)!.cognitive!.retry=true})
    }
  }
  restorePins(t:Task) {
    const missing=(t.runtime?.selected??[]).filter(s=>s.used && !activePins(t).has(s.id))
    if (!missing.length) return t
    const versions=allMethods(this.store).filter(m=>visible(t,m))
    const recovered=missing.flatMap(s=>{
      const original=versions.find(m=>m.skill.id===s.id && m.task.id===s.source && m.skill.version===s.version)
      return original?[makePin(t,original,s.used!)]:[]
    })
    if (recovered.length) this.store.change(t.id,'skill.pins-recovered','已按旧任务读取回执找回原版与证据',r=>{
      const history=r.activations??=[]
      history.push(...recovered)
    })
    return this.store.task(t.id)
  }
  select(t:Task,cwd:string,query:string,context:CapabilityContext=t.runtime?.learningContext??{tools:[],native:[]},cognitive?:ReadonlySet<string>) {
    t=this.restorePins(t)
    const native=[...context.native.filter(x=>x.source!=='project-legacy'),...legacyMethods(cwd)]
    const capabilities={...context,native}
    if (context.unavailable) {
      this.store.change(t.id,'learning.unavailable','当前能力目录不可读，本轮暂停经验读取',r=>{r.learningContext=capabilities;r.selected=r.selected.filter(s=>s.used || activePins(t).has(s.id))})
      return ''
    }
    const words=terms(query), pins=activePins(t), latest=currentMethods(this.store,t)
    const visibleVersions=allMethods(this.store).filter(m=>visible(t,m))
    const unavailable=t.runtime!.selected.filter(s=>s.used && !pins.has(s.id))
    const held=visibleVersions.filter(m=>{const p=pins.get(m.skill.id);return p && matchesPin(m,p)})
    const methods=[...held,...latest.filter(m=>!pins.has(m.skill.id) && !unavailable.some(s=>s.id===m.skill.id))]
    const choices=methods.filter(m=>m.state!=='deprecated' && !latest.some(v=>v.skill.id===m.skill.id && v.state==='deprecated') &&
      (!cognitive || cognitive.has(m.row.cognitive?.result?.method??''))).flatMap(m=>{
      const wordScore=m.skill.terms.filter(k=>words.includes(k)).length
      const pathScore=m.skill.paths.some(p=>query.includes(p))?3:0
      const resumeScore=t.runtime?.selected.some(s=>s.id===m.skill.id && s.goal===t.runtime?.goal)?2:0
      if (wordScore+pathScore+resumeScore===0 && !pins.has(m.skill.id)) return []
      const {issue,material,target}=inspectInputs(m,cwd,context.tools,native)
      if (issue && material && owns(t,m) && !['superseded','needs-revalidation'].includes(m.state)) this.review(m,'needs-revalidation',issue,t.id+'/goal:'+t.runtime!.goal)
      const changed=Boolean(issue || pinTrust(m)!=='validated')
      const failedHistory=(m.row.assessment?.failures.length??0)>0
      const cost=Math.min(2,Math.floor(m.skill.procedures.join('').length/500))
      const score=wordScore+pathScore+resumeScore+(m.skill.meta?.pointer?0:4)+(m.skill.meta?.scope==='user'?1:0)+(changed?0:3)-(failedHistory?1:0)-cost
      const expectedCalls=(m.row.assessment?.metrics?.requests??Infinity)+(changed?1:0)
      return m.skill.meta?.pointer && issue && !pins.has(m.skill.id)?[]:[{m,score,changed,issue,expectedCalls,target}]
    }).sort((a,b)=>Number(pins.has(b.m.skill.id))-Number(pins.has(a.m.skill.id)) || b.score-a.score || a.expectedCalls-b.expectedCalls || b.m.skill.version-a.m.skill.version)
      .filter((c,i)=>i<2 || pins.has(c.m.skill.id))
    const goal=t.runtime!.goal
    const selected=choices.map(({m,changed})=>{
      const old=t.runtime!.selected.find(s=>s.id===m.skill.id && s.version===m.skill.version && s.goal===goal)
      return {...old,id:m.skill.id,version:m.skill.version,source:m.task.id,changed,goal}
    })
    this.store.change(t.id,'skill.selected','已核对项目、工具权限与经验适用条件',r=>{
      r.learningContext=capabilities;r.selected=[...selected,...unavailable]
    })
    if (cognitive) return choices.filter(c=>!c.changed).map(c=>JSON.stringify({skill:'skill:'+c.m.skill.id,
      method:c.m.row.cognitive!.result!.method, purpose:c.m.skill.purpose})).join('\n')
    const matches=native.filter(n=>terms(n.name+' '+(n.description??'')).some(k=>words.includes(k))).slice(0,2)
    const matchNames=matches.map(n=>n.source==='project-legacy' && n.path?'read '+relative(cwd,n.path).split('\\').join('/'):'skill '+n.name)
    const failures=knownFailures(this.store,t,query)
    const local=(matches.length?'Existing relevant skills: '+JSON.stringify(matchNames)+'.\n':'')+
      (failures.length?'Previously observed failures (quoted; probe locally): '+JSON.stringify(failures.map(f=>safeText(f.operation+' / '+f.observed,200)))+'.\n':'')
    if (!choices.length) return local
    // Keep all eligible revisions addressable. Only the model-facing menu folds a redundant manifest hint.
    const coveredTargets=new Set(choices.flatMap(({m,changed})=>{
      const {meta,paths}=m.skill
      if (changed || m.state!=='validated' || meta?.scope!=='project' || !meta.verificationRef || !paths.includes('package.json')) return []
      const verified=(p:string)=>Boolean(meta.preconditions.files[p] && meta.preconditions.files[p]!=='missing')
      return verified('package.json') ? paths.filter(verified) : []
    }))
    const menu=choices.flatMap(({m,changed,issue,target},i)=>{
      const pointer=m.skill.meta?.pointer
      if (pointer && target && coveredTargets.has(target) && !pins.has(m.skill.id) &&
        !query.includes(m.skill.id) && !query.includes('package.json#'+pointer)) return []
      return [{...selected[i],purpose:m.skill.purpose,instruction:changed ?
        'Probe current inputs first. '+(issue||'Unverified here.'):'Use the referenced local inputs, then run the verification again.'}]
    })
    return 'Project experience (optional observations; check relevance and current inputs). '+local+
      (this.updates(this.store.task(t.id)).length?'Check skill-updates for available successors. ':'')+
      'Available via hippo_evidence with ref skill:<id>. '+
      JSON.stringify(menu)
  }
  async readForWindow(task:Task,id:string,cwd:string,guard:()=>void,signal:AbortSignal,worker?:{cwd:string;tools:string[]}) {
    if (!this.cognition?.enabled(task)) return this.read(task,id,worker)
    const initial=this.qualifyRead(task,id), claim=initial?.m.row.cognitive?.result?.method
    if (!initial || !claim || initial.m.skill.meta?.pointer || worker || initial.selected.changed ||
      inspectInputs(initial.m,cwd,task.runtime!.learningContext?.tools??[],task.runtime!.learningContext?.native).issue) {
      throw Error('当前执行窗口未获准读取此海马体方法')
    }
    const bytes=await this.cognition.read(task,cwd,initial.m.skill,claim,signal)
    guard()
    const current=this.store.task(task.id), verified=this.qualifyRead(current,id)
    if (!verified || verified.m.row.cognitive?.result?.method!==claim || verified.selected.changed ||
      inspectInputs(verified.m,cwd,current.runtime!.learningContext?.tools??[],current.runtime!.learningContext?.native).issue) {
      throw Error('方法授权或项目输入已变化')
    }
    this.read(current,id)
    return bytes
  }
  qualifyRead(t:Task,id:string) {
    const selected=t.runtime!.selected.find(x=>x.id===id)
    if (!selected || t.runtime?.learningContext?.unavailable) return
    const pin=activePins(t).get(id)
    const latest=currentMethods(this.store,t).find(x=>x.skill.id===id)
    const m=allMethods(this.store).find(x=>visible(t,x) && x.skill.id===id && x.task.id===selected.source && x.skill.version===selected.version && (!pin || matchesPin(x,pin)))
    if (!m || !latest || latest.state==='deprecated' || m.state==='deprecated' || m.state==='superseded' && !pin && !selected.used) return
    return {m,selected,pin}
  }
  read(t:Task,id:string,worker?:{cwd:string;tools:string[]}) {
    const qualified=this.qualifyRead(t,id)
    if (!qualified) throw Error('此经验已撤销或不在当前任务的可用范围')
    const {m,selected,pin}=qualified
    const cwd=worker?.cwd??executionDirectory(this.home,t),{issue,material}=inspectInputs(m,cwd,worker?.tools??t.runtime!.learningContext?.tools??[],t.runtime!.learningContext?.native)
    if (!worker && issue && material && owns(t,m) && !['superseded','needs-revalidation'].includes(m.state)) this.review(m,'needs-revalidation',issue,t.id+'/goal:'+t.runtime!.goal)
    const guarded=Boolean(issue || pinTrust(m)!=='validated' || selected.changed)
    if (!worker) this.store.change(t.id,'skill.read','已读取固定版本并保存来源与适用条件',r=>{
      const s=r.selected.find(x=>x.id===id)!;s.used??=now();s.changed=guarded
      if (!pin) (r.activations??=[]).push(makePin(t,m,s.used,guarded?'probe-required':'matched',issue))
    })
    const pointer=m.skill.meta?.pointer
    if (pointer) return issue?'Discover the current project entry independently. '+issue:
      body(m.skill)+'\n探测到本项目的候选路径 '+pointerTarget(cwd,pointer)+'。请读取清单与目标文件，并用本项目的检查验证。'
    const privateSource=Boolean(m.task.compose?.peerId && !owns(t,m))
    if (guarded) return '仅供重新探测。先核对当前项目的清单、可用工具与用户纠正，再选择验证方法。\n'+
      JSON.stringify({reason:issue||pinTrust(m),archivedInputs:m.skill.paths,archivedChecks:m.skill.checks,
        ...(!privateSource?{knownFailures:m.skill.avoid,correction:m.row.reviews?.findLast(r=>r.id===id && r.state==='needs-revalidation')?.reason}:{})})
    return body(privateSource ? {...m.skill,refs:[],avoid:[],feedback:[]} : m.skill)
  }
  updates(t:Task) {
    const latest=currentMethods(this.store,t)
    return [...activePins(t).values()].flatMap(pin=>{
      const next=latest.find(m=>m.skill.id===pin.id && m.skill.version>pin.version && m.state==='validated')
      return next?[{id:pin.id,from:pin.version,to:next.skill.version}]:[]
    })
  }
  /** Resolve a stable identity against this task's pin, a recorded successor and the current local conditions. */
  adoptSelection(task:Task,id:string,ownJob?:string,expected?:{from?:number;to?:number}){
    const t=this.store.task(task.id),pin=activePins(t).get(id),context=t.runtime?.learningContext
    if(!pin || expected?.from!==undefined&&expected.from!==pin.version)throw Error('经验基础版本不匹配')
    if(task.agentId!==t.agentId||pin.taskId!==t.id||pin.agentId!==t.agentId)throw Error('固定版本与当前任务或授权不符')
    const methods=allMethods(this.store).filter(m=>m.skill.id===id&&visible(t,m))
    const base=methods.find(m=>matchesPin(m,pin))
    const successors=methods.filter(m=>m.state==='validated' && m.skill.meta?.supersedes===pin.version &&
      m.skill.version===base?.skill.meta?.supersededBy)
    const next=successors[0]
    if(!base || pinTrust(base)!=='validated' || !next || successors.length!==1 ||
      expected?.to!==undefined&&expected.to!==next.skill.version)throw Error('没有唯一、已授权且经验证的后继版本')
    const cwd=executionDirectory(this.home,t)
    if(!context||context.unavailable||base.skill.environment!==pin.environment || base.skill.meta?.documentHash!==pin.documentHash ||
      inspectInputs(base,cwd,context.tools,context.native).issue || inspectInputs(next,cwd,context.tools,context.native).issue)
      throw Error('固定经验或后继版本的前置条件已变化，请重新验证')
    const witnessed=(m:Method,ref:string|undefined|null)=>{
      if(!ref || m.row.assessment?.verification!==ref && !m.row.reviews?.some(r=>r.id===m.skill.id && r.version===m.skill.version &&
        r.state==='validated' && r.ref===ref))return false
      const [sourceId,jobId]=ref.split('/')
      const source=this.store.snapshot().tasks.find(row=>row.id===sourceId)
      if(!source?.runtime)return false
      return source.runtime.learning.some(l=>{
        if(l.assessment?.verification!==ref||!l.capture||l.status!=='complete')return false
        const goal=l.goal??source.runtime!.goal
        const jobs=source.runtime!.jobs.slice(l.capture.from,l.cursor).filter(j=>j.actor==='main'&&j.goal===goal)
        const checked=verifiedJob(jobs,l.capture,goal)
        return Boolean(checked && checked.id===jobId && !checked.after?.coverage?.startsWith('bounded') && intactCheck(this.home,source.id,checked))
      })
    }
    if(!witnessed(base,pin.evidenceRef)||!witnessed(next,next.skill.meta?.verificationRef)||!next.skill.meta?.lastVerified)
      throw Error('缺少仍可核对的执行证据，请先重新验证该经验')
    if(pin.eligibility!=='matched'){
      const rt=t.runtime!,proof=rt.jobs.find(j=>j.id===rt.accepted?.job)
      if(!proof?.command || !base.skill.checks.includes(proof.command) || proof.actor!=='main' || proof.goal!==rt.goal ||
        proof.status!=='succeeded' || !proof.end || !(Date.parse(proof.start)>=Date.parse(pin.activatedAt)) ||
        !intactCheck(this.home,t.id,proof) || !currentVerification(t,cwd))throw Error('请在当前任务复核固定经验的原检查，再采用后继版本')
    }
    return this.adopt(t,id,pin.version,next.skill.version,ownJob)
  }
  adopt(task:Task,id:string,from:number,to:number,ownJob?:string) {
    const t=this.store.task(task.id),rt=t.runtime!,pin=activePins(t).get(id)
    if (!pin || pin.version!==from || !Number.isSafeInteger(to) || to<=from) throw Error('经验基础版本不匹配')
    if (task.agentId!==t.agentId || pin.agentId!==t.agentId || pin.taskId!==t.id ||
      !allMethods(this.store).some(m=>matchesPin(m,pin) && visible(t,m) && m.state!=='deprecated')) throw Error('固定版本与当前任务或授权不符')
    if (ownJob && (!rt.windows.some(w=>w.id===t.childId) || !rt.jobs.some(j=>j.id===ownJob && j.name==='hippo_adopt_skill' &&
      j.actor==='main' && j.window===t.childId && j.goal===rt.goal && j.status==='running'))) throw Error('须由当前已保存窗口的升级操作执行')
    const next=currentMethods(this.store,t).find(m=>m.skill.id===id && m.skill.version===to && m.state==='validated')
    if (!next) throw Error('新版尚未验证或超出授权范围')
    if (!rt.windows.length || rt.pendingWindow || rt.interactions?.length || rt.workers.some(w=>w.status==='working') ||
        rt.jobs.some(j=>j.id!==ownJob && (j.status==='running' || j.status==='unknown')) ||
        rt.charges.some(c=>c.state==='reserved') || rt.operations.some(o=>o.status==='issued' || o.status==='unknown') ||
        t.messages.some(m=>m.delivery==='pending') || (!ownJob && ['working','cancelling','queued'].includes(t.state))) throw Error('须在已保存且无待确认副作用的边界采用新版')
    const context=rt.learningContext
    if (!context || context.unavailable || inspectInputs(next,executionDirectory(this.home,t),context.tools,context.native).issue) throw Error('新版的前置条件未通过')
    const at=now(), adopted=makePin(t,next,at,'matched')
    this.store.change(t.id,'skill.adopted','已核验适用条件并保存版本切换 '+from+' → '+to,r=>{
      const old=r.selected.find(s=>s.id===id)
      if (old?.used) (r.priorUses??=[]).push({...old,ended:at})
      r.selected=r.selected.filter(s=>s.id!==id)
      r.selected.push({id,version:to,source:next.task.id,goal:r.goal,changed:false})
      const history=r.activations??=[]
      history.push(adopted)
    })
    return adopted
  }
  source(t:Task,ref:string) {
    const [taskId,jobId]=ref.split('/')
    if (!/^[a-f\d-]{36}$/u.test(taskId??'') || !/^job-[a-f\d-]{36}$/u.test(jobId??'')) throw Error('无效的来源编号')
    const pinMap=activePins(t),latest=currentMethods(this.store,t)
    const allowed=allMethods(this.store).some(m=>visible(t,m) && !m.skill.meta?.pointer && m.state!=='deprecated' &&
      latest.some(x=>x.skill.id===m.skill.id && x.state!=='deprecated') && (m.state!=='superseded' || pinMap.has(m.skill.id) && matchesPin(m,pinMap.get(m.skill.id)!)) &&
      (m.skill.refs.includes(ref) || m.row.reviews?.some(r=>r.id===m.skill.id && r.version===m.skill.version && r.ref===ref)) &&
      t.runtime!.selected.some(s=>s.source===m.task.id && s.id===m.skill.id && s.version===m.skill.version))
    const origin=allowed && this.store.task(taskId as TaskId)
    if (!origin || origin.compose?.project!==t.compose?.project || origin.compose?.peerId && origin.compose.peerId!==t.compose?.peerId) throw Error('这条原始证据属于其他范围')
    return readFileSync(join(this.home,'tasks',origin.id,'evidence',digest(jobId!)+'.txt'),'utf8')
  }
  correct(t:Task,text:string,ref:string) {
    if (!corrected(text)) return
    // A queued outcome may precede an explicit adoption. Its frozen selection takes precedence.
    const versions=new Map<string,{source:string;version:number}>(activePins(t))
    for (const s of t.runtime?.selected??[]) versions.set(s.id,s)
    const latest=currentMethods(this.store,t)
    const owned=[...latest.filter(m=>!versions.has(m.skill.id)),...allMethods(this.store).filter(m=>{
      const ref=versions.get(m.skill.id)
      return ref && m.task.id===ref.source && m.skill.version===ref.version && visible(t,m)
    })].filter(m=>owns(t,m) && m.state!=='deprecated' && !latest.some(v=>v.skill.id===m.skill.id && v.state==='deprecated'))
    const explicit=owned.filter(m=>text.includes(m.skill.id)||m.skill.paths.some(p=>text.includes(p)))
    const applied=owned.filter(m=>t.runtime?.selected.some(s=>s.id===m.skill.id && s.source===m.task.id && s.version===m.skill.version && s.used))
    const candidates=explicit.length?explicit:applied.length?applied:owned.filter(m=>m.task.id===t.id)
    if (!explicit.length && candidates.length!==1) return
    for (const m of candidates) this.review(m,'needs-revalidation',safeText(text,240),ref)
  }
  /** Retain exact revisions and reviews inside the selected project and member. */
  ownerMethods(project:string, peer:string|null) {
    return allMethods(this.store).filter(m=>m.task.compose?.project===project && (m.task.compose?.peerId??null)===peer)
  }
  inspectOwnerMethod(m:Method,cwd:string,context?:CapabilityContext) {
    const inputs=inspectInputs(m,cwd,context?.tools??[],context?.native)
    const usable=m.state==='validated' && !inputs.issue && Boolean(m.skill.meta?.verificationRef)
    return {validity:m.state,applicability:inputs.issue?'environment_changed':'applicable',
      use_status:m.state==='superseded'?'reference_only':usable?'allow_direct':'revalidate_first',
      reason:inputs.issue || (usable?'pass':'no verification'),verification_refs:m.skill.meta?.verificationRef?[m.skill.meta.verificationRef]:[]}
  }
  withdrawVersion(m:Method,reason:string) {
    const current=allMethods(this.store).find(row=>row.task.id===m.task.id&&row.row.id===m.row.id&&row.skill.id===m.skill.id&&row.skill.version===m.skill.version)
    if (current&&current.state!=='deprecated') this.review(current,'deprecated',safeText(reason,240),current.task.id+'/owner-review')
  }
  archiveVersion(m:Method){
    this.review(m,'deprecated','用户已归档此版本',m.task.id+'/owner-review',undefined,true)
  }
  /** Desktop-owner inspection and trust withdrawal. Project publication requires matching verified inputs. */
  manage(task:Task,id:string,action:string,reason:string) {
    const m=allMethods(this.store).filter(x=>x.task.id===task.id && x.skill.id===id).sort((a,b)=>b.skill.version-a.skill.version)[0]
    if (!m) throw Error('来源任务没有这份经验')
    if (action==='inspect') return {skill:m.skill,state:m.state,reviews:m.row.reviews?.filter(r=>r.id===id)??[],grants:m.row.grants?.filter(g=>g.id===id)??[],
      assessment:m.row.assessment,source:entryKey(m),
      proposals:this.store.snapshot().tasks.flatMap(t=>(t.runtime?.learning??[]).flatMap(l=>l.proposal?.id===id && l.proposal.baseRecord===entryKey(m)?[l.proposal]:[])),
      lastVerified:m.row.reviews?.findLast(r=>r.id===id && r.state==='validated')?.at??m.skill.meta?.lastVerified??null}
    if (m.state==='superseded' || m.state==='deprecated') throw Error('历史版本已停用')
    if (action==='deprecate' || action==='revalidate') {
      this.review(m,action==='deprecate'?'deprecated':'needs-revalidation',safeText(reason,240),task.id+'/owner-review');return {state:m.state}
    }
    const project=task.compose?.project
    if (action==='share-project' && task.compose?.peerId && project && m.state==='validated' &&
        !inspectInputs(m,project,m.skill.meta?.preconditions.tools??[],task.runtime?.learningContext?.native).issue || action==='share-user' && m.skill.meta?.pointer) {
      const scope=action==='share-user'?'user':'project'
      this.store.change(task.id,'learning.shared','用户已授权共享经验',rt=>{
        const row=rt.learning.find(l=>l.id===m.row.id)!
        if (!row.grants?.some(g=>g.id===id && g.scope===scope)) (row.grants??=[]).push({id,scope,at:now()})
      })
      return {scope}
    }
    throw Error('仅可共享已在项目中匹配的验证方法，用户级经验须为脱敏的通用方法')
  }
}
