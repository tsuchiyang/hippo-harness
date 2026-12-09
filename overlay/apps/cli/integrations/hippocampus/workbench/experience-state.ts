/** Evidence and current-state assessments attached to the existing per-task learning ledger. */
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isCheck, localPath, safeText, type Charge, type Job, type Runtime } from './continuity.ts'
import type { Task } from './state.ts'

export type Validation = 'provisional' | 'validated' | 'needs-revalidation' | 'deprecated' | 'superseded'
export type Scope = 'agent' | 'project' | 'user' | 'general'
export interface NativeMethod { name: string; source: string; path?: string; description?: string }
export interface CapabilityContext { tools: string[]; native: NativeMethod[]; unavailable?: string }
export interface MethodMetadata {
  schema: 2; scope: Scope; owner: string; originTask: string; originAgent: string
  state: Validation; lastVerified: string | null; verificationRef: string | null
  preconditions: { files: Record<string,string>; tools: string[]; environmentNames?: string[]; nativeSkills?: Record<string,string> }; dependencies: string[]
  derivedFrom: string[]; supersedes?: number; supersededBy?: number; pointer?: string; documentHash?: string
}
export interface TrustReview { id: string; version: number; state: Validation; at: string; reason: string; ref: string; supersededBy?: number; archived?:true }
export interface LearningInput {
  from: number; messages: number; fromCharge: number; charges: number; fromMessage: number
  state: string; stop: string | null; accepted?: Runtime['accepted']; selected: Runtime['selected']
  valueReview?: NonNullable<Runtime['valueReview']>
  execution?:{state:string;verified:string;iteration:number;decisions:{state:string;reason:string;refs:string[]}[]}
  capabilities: CapabilityContext; finished: string; goalText: string; goalRef: string
  constraints: string[]; corrections: {ref:string;text:string}[]; finalRef: string | null
}
export interface FailureCase {
  ref: string; environment: string; operation: string; status: string; observed: string
  assumption: string | null; repair: string | null; repairRef: string | null; avoid: string
  changedFiles: {path:string;ref:string}[]
  missingVariable?: string
}
export interface Assessment {
  resources?:ReturnType<import('./resource-activity.ts').ResourceActivity['evidence']>
  decision: 'create' | 'revise' | 'evidence-only' | 'failure-only' | 'no-delta'
  delta: string[]; coveredBy: string[]; candidate?: {id:string;version:number}
  environment: string; evidence: {kind:'tool-fact'|'verification'|'user-statement'|'model-claim';ref:string}[]
  failures: FailureCase[]; metrics: ReturnType<typeof measures> | null; verification: string | null
  valueStatus?: 'matched'|'mismatch'|'unverified'
  external?: {agent:string;project:string;runId:string|null;paidCalls:number|null}
  recheckedFailures?: string[]
  applied: {id:string;version:number;read:boolean;verified:boolean}[]
}
const segment = new Intl.Segmenter('zh',{granularity:'word'})
const ignored = new Set('这个 那个 项目 帮我 一下 请 一个 再次 需要 要求 完成 继续 帮忙 同一个 我们 检查 文件 结果 验证 模块 任务 方法 当前 the that please project task with this again check file result and for run tests verify'.split(' '))
export function terms(text: string) {
  return [...new Set([...segment.segment(text.toLowerCase())].filter(x=>x.isWordLike && x.segment.length>1 && !ignored.has(x.segment)).map(x=>x.segment))].slice(0,48)
}
export const corrected = (s: string) => /纠正|更正|不对|有误|错误的是|不要再|改成|应改为|旧方法.{0,12}错|correction|incorrect|no longer|wrong (?:file|path|method)|use .+ instead/iu.test(s)
export function capture(t: Task): LearningInput {
  const rt=t.runtime!, previous=rt.learning.at(-1)
  const fromMessage=previous?.capture?.messages ?? 0
  const messages=t.messages.map((m,i)=>({m,ref:t.id+'/message:'+i})).filter(x=>x.m.from==='user' && !x.m.mailId)
  const fresh=messages.filter(x=>Number(x.ref.split(':').at(-1))>=fromMessage)
  const goal=fresh.at(-1) ?? messages.at(-1)
  const final=t.messages.findLastIndex(m=>m.from==='assistant')
  return {from:previous?.cursor??0,messages:t.messages.length,fromMessage,fromCharge:previous?.capture?.charges??0,charges:rt.charges.length,
    state:t.state,stop:t.error?safeText(t.error):t.state==='completed'?null:t.state,
    selected:structuredClone([...(rt.priorUses??[]).filter(s=>s.goal===rt.goal),...rt.selected]),accepted:rt.accepted,
    ...(rt.valueReview?.final?.goal===rt.goal || rt.valueReview?.rejected?.goal===rt.goal ? {valueReview:structuredClone(rt.valueReview)}:{}),
    ...(rt.loop?{execution:{state:rt.loop.state,verified:rt.loop.verification?.status??'UNKNOWN',iteration:rt.loop.iteration,
      decisions:rt.loop.history.filter(d=>d.goal===rt.goal && ['REPAIRABLE','CONTINUING','COMPLETED','BLOCKED','FAILED','WAITING_APPROVAL'].includes(d.to)).map(d=>({state:d.to,reason:d.reason,refs:d.refs}))}}:{}),
    capabilities:rt.learningContext??{tools:[],native:[]},finished:t.updatedAt,goalText:safeText(goal?.m.text??t.title,480),
    goalRef:goal?.ref??t.id+'/task',constraints:fresh.map(x=>x.ref),corrections:fresh.filter(x=>corrected(x.m.text)).map(x=>({ref:x.ref,text:safeText(x.m.text,240)})),
    finalRef:final<fromMessage?null:t.id+'/message:'+final}
}

/** Additional legacy project skill folders that are outside the native DSH registry. */
export function legacyMethods(cwd: string): NativeMethod[] {
  const rows: NativeMethod[]=[]
  for (const root of ['skills','.claude/skills']) {
    if (!localPath(cwd,root) || !existsSync(join(cwd,root))) continue
    try {
      for (const dir of readdirSync(join(cwd,root),{withFileTypes:true}).slice(0,128)) {
        const relative=root+'/'+dir.name+'/SKILL.md'
        if (dir.isDirectory() && localPath(cwd,relative) && existsSync(join(cwd,relative))) {
          const path=join(cwd,relative), body=smallFile(path)
          if (body && !/^disable-model-invocation:\s*true\s*$/imu.test(body)) rows.push({name:dir.name,source:'project-legacy',path})
        }
      }
    } catch { /* An unavailable legacy folder grants no capability. */ }
  }
  return rows
}
export function smallFile(path: string) {
  try { const st=lstatSync(path); if (st.isFile() && st.size<=96_000) return readFileSync(path,'utf8') } catch { /* Absent or inaccessible input. */ }
  return undefined
}
export function knownAtoms(native: NativeMethod[], atoms: string[]) {
  const covered=new Map<string,string[]>()
  if (!atoms.length) return covered
  for (const method of native) {
    const body=method.path && smallFile(method.path)
    if (!body) continue
    for (const atom of atoms) {
      // Match literal code/paths at token boundaries, so test:all does not cover test:all:slow.
      const index=body.indexOf(atom)
      if (index<0 || /[\w./:@-]/u.test(body[index-1]??' ') || /[\w./:@-]/u.test(body[index+atom.length]??' ')) continue
      const ids=covered.get(atom)??[];ids.push(method.source+'/'+method.name);covered.set(atom,ids)
    }
  }
  return covered
}
export function measures(jobs: Job[], charges: Charge[], start: string, end: string) {
  const searches=jobs.filter(j=>j.name==='glob'||j.name==='grep')
  const count=(key:'input'|'output'|'cached'|'wireIn'|'wireOut'|'estimatedNano')=>charges.some(c=>c[key]===undefined)?null:charges.reduce((n,c)=>n+c[key]!,0)
  const failures=jobs.filter(j=>j.status==='failed')
  return {tools:jobs.length,discovery:searches.length,repeatedSearches:searches.length-new Set(searches.map(j=>j.intent??j.label)).size,
    failures:failures.length,retries:jobs.filter((j,i)=>jobs.slice(0,i).some(p=>p.status==='failed' && (p.intent??p.label)===(j.intent??j.label))).length,
    requests:charges.length,inputTokens:count('input'),outputTokens:count('output'),cachedTokens:count('cached'),
    wireIn:count('wireIn'),wireOut:count('wireOut'),wallMs:Math.max(0,Date.parse(end)-Date.parse(start)),
    paidRequests:charges.filter(c=>!c.local).length,estimatedUsd:charges.every(c=>c.local)?0:(count('estimatedNano')===null?null:count('estimatedNano')!/1e9)}
}
export function verifiedJob(jobs: Job[], input: LearningInput, goal: number) {
  const j=jobs.find(x=>x.id===input.accepted?.job)
  if (!j || !['pwsh','bash'].includes(j.name) || j.goal!==goal || input.state!=='completed' || !isCheck(j.command) || !j.end || j.status!=='succeeded' ||
      !j.before || !j.after || j.before.digest!==j.after.digest || input.accepted?.stamp.digest!==j.after.digest) return
  const later=jobs.slice(jobs.indexOf(j)+1)
  if (later.some(x=>['edit','write'].includes(x.name) || isCheck(x.command) && x.status!=='succeeded')) return
  if (/(?:#\s*)?(?:pass|tests?)\s+0\b|0 (?:passed|tests? collected)|no tests (?:ran|found)|\[no test files\]/iu.test(j.output??'')) return
  return j
}
export function failureCases(t: Task, jobs: Job[], verified: Job|undefined, environment: string): FailureCase[] {
  return jobs.filter(j=>['failed','unknown','canceled'].includes(j.status)).map(j=>{
    const later=jobs.slice(jobs.indexOf(j)+1)
    const repair=verified && j.goal===verified.goal && later.includes(verified) && (j.command===verified.command || j.path && later.some(x=>x.path===j.path && x.status==='succeeded')) ? verified : undefined
    const observed=safeText((j.output??'').split(/\r?\n/u).find(s=>/error|fail|denied|assert|missing|失败|错误/iu.test(s))??j.output??j.status,200)
    const variable=/(?:missing|required)\s+(?:environment variable|env(?: var)?)\s*[:=]?\s*['"]?([A-Z][A-Z0-9_]{1,63})\b/u.exec(observed)?.[1]
    const changedFiles=repair?later.slice(0,later.indexOf(repair)).flatMap(x=>x.path && ['write','edit'].includes(x.name) && x.status==='succeeded'?[{path:x.path,ref:t.id+'/'+x.id}]:[]):[]
    return {ref:t.id+'/'+j.id,environment:j.before?.environment??environment,operation:safeText(j.command??j.label,280),status:j.status,observed,changedFiles,
      ...(variable?{missingVariable:variable}:{}),
      assumption:null,repair:repair?.command??null,repairRef:repair?t.id+'/'+repair.id:null,
      avoid:'Recheck the observed condition before repeating '+(j.command??j.name)+'.'}
  })
}

// Only public manifest semantics may cross projects. Resolved paths and source evidence stay with the owner.
export const pointerKeys=['main','module','types'] as const
export function pointerTarget(cwd: string, key: string) {
  if (!(pointerKeys as readonly string[]).includes(key) || !localPath(cwd,'package.json')) return
  const body=smallFile(join(cwd,'package.json'))
  if (body) try {
    const value=JSON.parse(body)?.[key]
    const path=typeof value==='string' && localPath(cwd,value)
    if (path && lstatSync(join(cwd,path)).isFile()) return path
  } catch { /* Invalid manifest or missing target requires ordinary discovery. */ }
}
export function portablePointer(cwd: string, jobs: Job[], proof: Job|undefined, valueRead?:Job) {
  if (!proof) return
  const end=jobs.indexOf(proof)
  const reads=jobs.filter((j,i)=>j.name==='read' && j.status==='succeeded' && (i<end || valueRead &&
    (j===valueRead || j.path==='package.json' && i<jobs.indexOf(valueRead))))
  const i=reads.findIndex(j=>j.path==='package.json')
  if (i<0) return
  return pointerKeys.find(key=>{
    const target=pointerTarget(cwd,key)
    return target && (!valueRead || target===valueRead.path) && reads.slice(i+1).some(j=>j.path===target)
  })
}
export function ownerOf(t: Task) { return t.compose?.peerId??(t.compose?.project || t.compose?.threadId || t.id) }
