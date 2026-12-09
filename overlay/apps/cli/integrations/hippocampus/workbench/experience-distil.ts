/** Derive a method or an evidence-only receipt from one frozen outcome and its visible methods. */
import { digest, isCheck, localPath, namedConditions, safeText, type Experience, type Job, type Learning } from './continuity.ts'
import { failureCases, knownAtoms, measures, ownerOf, portablePointer, smallFile, terms, verifiedJob,
  type Assessment, type LearningInput, type MethodMetadata, type Validation } from './experience-state.ts'
import type { Task } from './state.ts'
import { valueSource } from './value-evidence.ts'

export interface Method {
  skill: Experience; task: Task; row: Learning; file: string | undefined; state: Validation
}
const unique=(values:string[])=>[...new Set(values)]
export function owns(t: Task, m: Method) {
  return t.compose?.project===m.task.compose?.project && ownerOf(t)===ownerOf(m.task) && !m.skill.meta?.pointer
}
function commandFiles(command: string,cwd: string) {
  return command.split(/\s+/u).slice(1).filter(p=>p.includes('.') && !p.startsWith('-') && localPath(cwd,p))
}
function observedApplication(s: Experience,jobs: Job[],proof: Job|undefined,cwd: string,valueRead?:Job) {
  if (!proof) return false
  const steps=jobs.slice(0,jobs.indexOf(proof))
  const key=s.meta?.pointer
  if (valueRead && !jobs.includes(valueRead)) return false
  if (key) return portablePointer(cwd,jobs,proof,valueRead)===key
  if (valueRead) return s.checks.includes(proof.command!) && !!valueRead.path && s.paths.includes(valueRead.path)
  return s.checks.includes(proof.command!) && (!s.paths.length || steps.some(j=>j.status==='succeeded' && !!j.path && s.paths.includes(j.path)))
}
export function assess(t: Task, l: Learning, input: LearningInput, cwd: string, methods: Method[]) {
  const rt=t.runtime!, goal=l.goal??rt.goal
  const batch=rt.jobs.slice(input.from,l.cursor)
  const jobs=batch.filter(j=>j.actor==='main' && j.goal===goal)
  const lastCheck=jobs.findLast(j=>isCheck(j.command))
  const proof=verifiedJob(jobs,input,goal)
  const value=input.valueReview?.final
  const valueRead=value?.status==='matched'?jobs.find(j=>j.id===value.readJob && j.path===value.source):undefined
  const needsValue=Boolean(input.valueReview || valueSource(input.goalText))
  const grounded=!needsValue || Boolean(valueRead)
  const witnessed=proof?jobs.slice(0,jobs.indexOf(proof)+1):jobs
  const checkedPaths=witnessed.filter(j=>j.status==='succeeded' && j.path && ['edit','write','read'].includes(j.name) && localPath(cwd,j.path)).map(j=>j.path!)
  const observed=unique(checkedPaths).slice(0,12)
  const paths=unique([...observed.filter(p=>!/(?:^|\/)SKILL\.md$/iu.test(p)),...commandFiles(proof?.command??'',cwd),...(valueRead?.path?[valueRead.path]:[])]).sort()
  const current=namedConditions(cwd,paths)
  const checked=proof?.after && current.environment===proof.after.environment &&
    observed.every(p=>proof.after?.files[p]===current.files[p] && current.files[p]!=='missing') ? proof : undefined
  const checks=checked?.command ? [checked.command] : []
  const used=input.selected.filter(s=>s.used && (s.goal===undefined || s.goal===goal))
  const local=methods.filter(m=>owns(t,m) && m.state!=='deprecated' && m.state!=='superseded')
  // Actual application or overlapping file evidence identifies a procedure even when a new goal uses different words.
  const appliedBase=used.slice().reverse().flatMap(s=>methods.filter(m=>m.task.id===s.source && m.skill.id===s.id && m.skill.version===s.version &&
    m.state!=='deprecated' && !m.skill.meta?.pointer && t.compose?.project===m.task.compose?.project))[0]
  const prior=appliedBase ?? local.find(m=>lastCheck?.status==='failed' &&
    m.skill.checks.includes(lastCheck.command!) && (m.skill.purpose===input.goalText || observed.some(p=>m.skill.paths.includes(p)))) ?? local.find(m=>
    (observed.some(p=>m.skill.paths.includes(p)) || !m.skill.paths.length && !observed.length) &&
      (checks.some(c=>m.skill.checks.includes(c)) || m.skill.purpose===input.goalText)) ??
    local.find(m=>(m.state==='needs-revalidation' || input.corrections.length) && (m.skill.purpose===input.goalText ||
      input.selected.some(s=>s.id===m.skill.id && s.changed)) && checks.some(c=>m.skill.checks.includes(c)))
  const failures=failureCases(t,batch.filter(j=>j.actor==='main'),checked,current.environment)
  const valueRef=t.id+'/learning/'+l.id+'/capture/valueReview/'
  if (input.valueReview?.rejected) failures.push({ref:valueRef+'rejected',environment:current.environment,operation:'verify requested source value',
    status:'mismatch',observed:'Submitted value differed from the requested source field.',assumption:null,changedFiles:[],
    repair:valueRead?'Checked the original source field.':null,repairRef:valueRead?t.id+'/'+valueRead.id:null,avoid:'Resolve the value from the original source before delivery.'})
  const envNames=unique(failures.flatMap(f=>f.missingVariable && f.repairRef && process.env[f.missingVariable]!==undefined?[f.missingVariable]:[]))
  const selected=input.selected.filter(s=>s.goal===undefined || s.goal===goal)
  const assessment: Assessment={decision:'no-delta',delta:[],coveredBy:[],environment:current.environment,
    evidence:[...input.constraints.map(ref=>({kind:'user-statement' as const,ref})),...batch.map(j=>({kind:'tool-fact' as const,ref:t.id+'/'+j.id})),
      ...(input.finalRef?[{kind:'model-claim' as const,ref:input.finalRef}]:[]),...(checked?[{kind:'verification' as const,ref:t.id+'/'+checked.id}]:[]),
      ...(valueRead?[{kind:'verification' as const,ref:valueRef+'final'}]:[])],
    ...(needsValue?{valueStatus:value?.status??'unverified'}:{}),
    failures,verification:checked?t.id+'/'+checked.id:null,
    metrics:measures(batch,rt.charges.slice(input.fromCharge,input.charges),t.messages[input.fromMessage]?.time??batch[0]?.start??l.started,input.finished),
    applied:selected.map(s=>{
      const skill=methods.find(m=>m.skill.id===s.id && m.skill.version===s.version)?.skill
      const afterRead=s.used?jobs.filter(j=>j.start>=s.used! && (!s.ended || j.start<s.ended)):[]
      return {id:s.id,version:s.version,read:Boolean(s.used),verified:Boolean(grounded && s.used && skill && checked && afterRead.includes(checked) && observedApplication(skill,afterRead,checked,cwd,valueRead))}
    })}
  if (prior) assessment.candidate={id:prior.skill.id,version:prior.skill.version}
  const badCheck=lastCheck?.status==='failed' && prior?.skill.checks.includes(lastCheck.command!)
  if (input.state!=='completed' || (!checked && (failures.length || input.corrections.length || prior?.state==='needs-revalidation'))) {
    assessment.decision=failures.length || input.stop?'failure-only':prior?'evidence-only':'no-delta'
    return {assessment,prior,contradiction:badCheck? t.id+'/'+lastCheck!.id:undefined}
  }
  if (!grounded) {assessment.decision='evidence-only';return {assessment,prior}}
  if (input.capabilities.unavailable) return {assessment,prior}
  const covered=knownAtoms(input.capabilities.native,[...paths,...checks])
  assessment.coveredBy=unique([...covered.values()].flat())
  const novelPaths=paths.filter(p=>!covered.has(p))
  const novelChecks=checks.filter(c=>!covered.has(c))
  const old=prior?.skill
  const candidates=unique([...novelPaths,...novelChecks,...envNames])
  const pointer=checked && t.compose?.project ? portablePointer(cwd,jobs,checked,valueRead):undefined
  const knownPointer=pointer && knownAtoms(input.capabilities.native,['package.json#'+pointer]).get('package.json#'+pointer)
  if (knownPointer) assessment.coveredBy=unique([...assessment.coveredBy,...knownPointer])
  const portable=knownPointer?undefined:pointer
  if (!candidates.length && !old) return {assessment,portable}
  const priorConditions=old?.meta?.preconditions
  const named=old ? namedConditions(cwd,Object.keys(priorConditions?.files??{})).files : {}
  const changed=Boolean(old && (old.environment!==current.environment || prior?.state==='needs-revalidation' ||
    Object.entries(priorConditions?.files??{}).some(([p,v])=>named[p]!==v)))
  function mergeList(oldList:string[],observedList:string[]) {return unique([...(changed?[]:oldList),...observedList]).sort()}
  const procedures=mergeList(old?.paths??[],novelPaths)
  const verification=mergeList(old?.checks??[],checks)
  const delta=candidates.filter(a=>!old || !old.paths.includes(a) && !old.checks.includes(a) && !old.meta?.preconditions.environmentNames?.includes(a))
  if (changed && checked) delta.push('Revalidated changed inputs or corrected conditions.')
  if (old && old.meta===undefined && checked) delta.push('Attached v2 preconditions to a verified legacy method.')
  assessment.delta=delta
  const ref=assessment.verification
  if (old && (!delta.length || !checked && old.meta?.state==='validated')) {
    assessment.decision='evidence-only'
    return {assessment,prior,portable,revalidated:checked && observedApplication(old,jobs,checked,cwd,valueRead)?ref:undefined}
  }
  const scope=t.compose?.peerId || !t.compose?.project?'agent':'project'
  const id=old?.id??digest(JSON.stringify([scope,ownerOf(t),procedures,verification])).slice(0,20)
  const tools=unique([...(procedures.length?['read']:[]),...(checked?[checked.name]:[])]).sort()
  const requiredPaths=unique([...procedures,...verification.flatMap(c=>commandFiles(c,cwd))])
  const preconditions=namedConditions(cwd,requiredPaths)
  const nativeSkills={...(changed?{}:old?.meta?.preconditions.nativeSkills)}
  for (const n of input.capabilities.native) {
    const key=n.source+'/'+n.name
    if (n.path && assessment.coveredBy.includes(key)) {const doc=smallFile(n.path);if (doc) nativeSkills[key]=digest(doc)}
  }
  const meta: MethodMetadata={schema:2,scope,owner:ownerOf(t),originTask:t.id,originAgent:t.agentId,state:checked?'validated':'provisional',
    lastVerified:checked?.end??null,verificationRef:ref,preconditions:{files:preconditions.files,tools,
      nativeSkills,environmentNames:unique([...(changed?[]:old?.meta?.preconditions.environmentNames??[]),...envNames])},
    dependencies:Object.keys(preconditions.files).filter(k=>!requiredPaths.includes(k) && preconditions.files[k]!=='missing'),
    derivedFrom:assessment.coveredBy,...(old?{supersedes:old.version}:{})}
  const refs=unique([...(old?.refs??[]),...jobs.filter(j=>j.end && !j.name.startsWith('hippo_')).map(j=>t.id+'/'+j.id)])
  const purpose=old?.purpose??safeText(input.goalText,160)
  const skill: Experience={id,version:(old?.version??0)+1,purpose,terms:unique([...(old?.terms??[]),...terms(input.goalText+' '+procedures.join(' '))]),
    environment:preconditions.environment,paths:procedures,checks:verification,procedures:procedures.map(p=>'核对项目文件 '+p),
    avoid:unique([...(old?.avoid??[]),...failures.map(f=>f.operation+' / '+f.observed)]).slice(-12),feedback:unique([...(old?.feedback??[]),
      ...(prior?.row.reviews??[]).filter(r=>r.id===old?.id && /\/message:\d+$/u.test(r.ref)).map(r=>r.reason),...input.corrections.map(c=>c.text)]).slice(-4),refs,
    outcome:input.state,delta:delta.join(' · '),meta}
  assessment.decision=old?'revise':'create'
  assessment.candidate={id,version:skill.version}
  return {assessment,prior,skill,portable}
}

export function portableMethod(key: string,t: Task,proof: Job): Experience {
  const peer=t.compose?.peerId
  const id=digest((peer?'agent:'+peer:'general')+':package.json#'+key).slice(0,20)
  return {id,version:1,purpose:'Resolve the package entry from the current manifest / 从当前清单定位模块入口',terms:terms('manifest package entry module source 入口 模块 清单 定位 Node package.json'),
    environment:'manifest-field',paths:[],checks:[],procedures:['读取当前项目的 package.json，解析字符串字段 '+key+'，再打开该字段指向的本地文件。','使用目标项目自己的验证方法核对结果。'],
    avoid:['字段缺失、指向项目外或文件不存在时，重新发现入口。'],feedback:[],refs:[t.id+'/'+proof.id],outcome:'source-verified',delta:'package.json#'+key,
    meta:{schema:2,scope:peer?'agent':'general',owner:peer??'',originTask:t.id,originAgent:t.agentId,state:'provisional',lastVerified:null,verificationRef:null,
      preconditions:{files:{},tools:['read']},dependencies:['package.json#'+key],derivedFrom:[],pointer:key}}
}
