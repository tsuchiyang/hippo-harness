
/** Durable task facts shared by DSH windows. Evidence is addressed within its owning task. */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Task } from './state.ts'
import type { WindowBlock, WindowDecision } from './window-policy.ts'
import type {MutationHistoryWitness} from './tool-contract.ts'
import {digest,emptyMutationHistory,invalidatesVerification,isMutationOperation,type ProgressSnapshot,type RecoverabilityFingerprint,type WindowTrigger} from './window-snapshot.ts'

export {digest,isCheck} from './window-snapshot.ts'
export const now = () => new Date().toISOString()
export type JobStatus = 'running' | 'succeeded' | 'failed' | 'unknown' | 'canceled'
export interface Stamp { head: string | null; digest: string; files: Record<string, string>; dirty: string; environment: string; coverage?: string }
export interface Job {
  id: string; window: string; actor: string; name: string; label: string; goal: number; status: JobStatus
  start: string; end?: string; path?: string; command?: string; output?: string; before?: Stamp; after?: Stamp
  intent?: string; effect?:string
  /** Registered classification for jobs created without an H3 operation. */
  readOnly?:boolean
  generation?:number; iteration?:number
  resultBytes?: number
  resultDigest?: string
  processExitCode?: number
}
export interface Charge {
  workspaceWire?:true
  attempt?: import('./request-contract.ts').RequestAttempt
  /** Owner goal and physical main-request ordinal observed by this Host. Legacy rows may lack both. */
  goal?:number
  windowSeq?:number
  firstRequestSinceOpenMs?:number
  usageProvenance?:import('./request-contract.ts').UsageBucketProvenance
  id: string; window: string; actor: string; model: string; phase: string; start: string; end?: string
  state: 'reserved' | 'observed' | 'unknown'; wireIn?: number; wireOut?: number; input?: number; cached?: number; output?: number
  maximumNano?: number; estimatedNano?: number
  requestedEffort?: string; providerEffort?: string; responseModel?:string; responseId?:string
  reasoningTokens?:number; cacheWriteTokens?:number; cacheWrite30m?:number; cacheWrite12h?:number
  decision?: WindowDecision
  local: boolean; contextBytes: number
}
export interface Worker {
  id: string; window: string; goal: number; role: string; assignment: string; status: 'working' | 'paused' | 'returned' | 'stale' | 'failed' | 'canceled'
  result?: string; start: string; end?: string
  source?: 'desktop' | 'lead'; pending?: boolean; reported?: boolean; model?: string; continued?: boolean; requestId?: string
  files?: string[]; merged?: boolean; mergedFiles?: string[]; messages?: import('./state.ts').Message[]
  /** Present from assignment. Nonempty entries name writes whose final journal commit was not observed. */
  mergePending?: string[]
}
export interface Operation {
  id: string; key: string; hash: string; origin: string; status: 'issued' | 'unknown' | 'confirmed' | 'failed'
  providerId?: string; result?: string; job?:string; created: string; serviceReceipt?:string
}
export interface Experience {
  meta?: import('./experience-state.ts').MethodMetadata
  id: string; version: number; purpose: string; terms: string[]; environment: string; paths: string[]
  procedures: string[]; checks: string[]; avoid: string[]; feedback: string[]; refs: string[]; outcome: string; delta: string
}
export interface SkillPin {
  id: string; version: number; source: string; learningId: string; evidenceRef: string
  agentId: string; taskId: string; activatedAt: string; window?: string
  environment: string; preconditions: import('./experience-state.ts').MethodMetadata['preconditions']
  documentHash: string; pointer?: string; eligibility?: 'matched'|'probe-required'|'unrecorded'; conditionIssue?: string
}
export interface SkillRevision {
  id: string; base: number; baseSource: string; baseRecord: string; agentId: string; taskId: string
  at: string; proof: string; status: 'pending' | 'conflict'; candidate: Experience
}
export interface Learning {
  cognitive?: import('./cognitive-desktop.ts').CognitiveDelivery
  cognitiveHost?: import('./cognitive-desktop.ts').CognitiveHostIdentity
  proposal?: SkillRevision
  capture?: import('./experience-state.ts').LearningInput
  assessment?: import('./experience-state.ts').Assessment
  portable?: Experience
  reviews?: import('./experience-state.ts').TrustReview[]
  portableFile?: string
  grants?: {id:string;scope:'project'|'user';at:string}[]
  id: string; revision: number; cursor: number; status: 'queued' | 'running' | 'complete' | 'failed' | 'canceled'; started: string
  goal?: number
  ended?: string; error?: string; skill?: Experience; file?: string; outcome: string
}
export interface Runtime {
  takeover?: {id:string;phase:'stopping'|'held'|'returned';time:string;returnId?:string;operator?:'desktop-user';note?:string;checkpoint?:string;previousWindow?:string}
  objective?: import('./composer-input.ts').GoalStatus
  toolOperations?:import('./tool-contract.ts').ToolOperation[]
  providerAuxiliary?:import('./request-contract.ts').ProviderAuxiliary[]
  loop?:import('./execution-loop.ts').ExecutionLoop
  preset?: string; plan?: boolean; permissionPreset?: string; workspaceDelegated?: boolean
  interactions?: import('./agent-interactions.ts').Interaction[]
  /** New tasks anchor both ordered journals; old tasks retain an explicitly unknown mutation sequence. */
  mutationHistory?:MutationHistoryWitness
  sharedStageDigest?:string
  goal: number; windows: {
    id: string; start: string; reason: string; cursor: number; decision?: WindowDecision; transcript?: boolean
    goal?:number;generation?:number;trigger?:WindowTrigger;progressSnapshot?:ProgressSnapshot
    capacityAtOpen?:number|null;recoverabilityAtOpen?:RecoverabilityFingerprint;maxCapacitySeen?:number;capacityUpgradeResetUsed?:boolean
    manifestRef?:import('./task-stage.ts').MutationManifestRef;untransferredInput?:boolean
  }[]
  jobs: Job[]; charges: Charge[]; workers: Worker[]; operations: Operation[]; learning: Learning[]
  selected: { id: string; version: number; source: string; changed: boolean; used?: string; ended?: string; goal?: number; verifiedBy?: string }[]
  priorUses?: Runtime['selected']
  activations?: SkillPin[]
  valueReview?: {rejected?:import('./value-evidence.ts').ValueEvidence; final?:import('./value-evidence.ts').ValueEvidence}
  learningContext?: import('./experience-state.ts').CapabilityContext
  team: boolean; limits: { requests?: number; usd?: number }; delivery: 'working' | 'waiting' | 'delivered' | 'stopped'
  accepted?: { job: string; stamp: Stamp }; baseline?: Stamp; lastPolicy?: string; trimBytes?: number
  pendingWindow?: string; lastRotation?: string; resultRevision?: number
  pendingDecision?: WindowDecision; heldDecision?: WindowDecision|WindowBlock
}
export function runtime(): Runtime {
  return { goal: 1, windows: [], jobs: [], charges: [], workers: [], operations: [], learning: [], selected: [],mutationHistory:structuredClone(emptyMutationHistory()),
    team: false, limits: {}, delivery: 'working' }
}
export function rotationCursor(rt: Runtime) {
  return [rt.goal,rt.jobs.filter(j=>!j.name.startsWith('hippo_')).length,rt.operations.length].join('/')
}
export function localPath(root: string, value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 512) return
  const full = resolve(root, value)
  const rel = relative(root, full)
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return
  // Only identify regular project-owned inputs. Never follow a link out of the project.
  let parent = full
  while (!existsSync(parent) && parent !== root) parent = resolve(parent, '..')
  try {
    const physical = relative(realpathSync(root), realpathSync(parent))
    if (isAbsolute(physical) || physical === '..' || physical.startsWith('..' + sep)) return
  } catch { return }
  return rel.split(sep).join('/')
}
const markers = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pyproject.toml', 'uv.lock', 'Cargo.toml', 'go.mod', 'AGENTS.md']
const ignoredFolders = new Set(['.git','.codex-memory','node_modules','.venv','venv','__pycache__','dist','coverage','.cache','target'])
const sourceFile = /(?:\.(?:[cm]?[jt]sx?|py|rs|go|c|cc|cpp|h|cs|java|rb|sh|ps1|ya?ml|toml|json|ini|css|html?|md|txt|sql)$|^(?:Makefile|Dockerfile|CMakeLists\.txt)$)/iu
function workingInputs(cwd: string, gitPaths: string[] | null) {
  const names: string[] = []
  let visited = 0, partial = false
  function walk(dir: string) {
    if (++visited > 800 || names.length > 1200) { partial = true; return }
    let entries
    try { entries = readdirSync(join(cwd,dir), {withFileTypes:true}) } catch { partial = true; return }
    for (const e of entries) {
      const path = dir ? dir + '/' + e.name : e.name
      if (e.isDirectory() && !ignoredFolders.has(e.name)) walk(path)
      else if (e.isFile() && sourceFile.test(e.name)) names.push(path)
      if (names.length > 1200) { partial = true; break }
    }
  }
  if (gitPaths) names.push(...gitPaths.filter(p => !p.split('/').some(part => ignoredFolders.has(part))).slice(0,1200))
  else walk('')
  const hash = createHash('sha256')
  let bytes = 0
  for (const name of [...new Set(names)].sort()) {
    const path = localPath(cwd,name)
    if (!path) { partial = true; continue }
    const full = join(cwd,path)
    const st = lstatSync(full,{throwIfNoEntry:false})
    bytes += st?.size ?? 0
    hash.update(JSON.stringify([path,bytes > 32_000_000 || (st?.size ?? 0) > 4_000_000 ? [st?.size,st?.mtimeMs] : fileVersion(full)]))
    if (bytes > 32_000_000 || (st?.size ?? 0) > 4_000_000) partial = true
  }
  return { hash:hash.digest('hex'), coverage:partial || (gitPaths?.length ?? 0)>1200 ? 'bounded inputs; verify named files' : gitPaths ? 'Git tree and changed files' : 'project sources, tests and manifests' }
}
function fileVersion(path: string) {
  try {
    const s = lstatSync(path)
    if (!s.isFile()) return 'non-file'
    return s.size <= 4 * 1024 * 1024 ? digest(readFileSync(path)) : 'stat:' + s.size + ':' + s.mtimeMs
  } catch { return 'missing' }
}
/** Check only named inputs and dependency manifests before disclosing a learned procedure. */
function executionEnvironment(files:Record<string,string>){
  return digest(JSON.stringify([process.platform,process.arch,process.version,process.execPath,
    process.env.PATH,process.env.NODE_OPTIONS,process.env.NODE_ENV,process.env.CI,markers.map(k=>files[k])]))
}
export function namedConditions(cwd: string, paths: string[]) {
  const files: Record<string,string> = Object.create(null)
  for (const name of new Set([...markers,...paths])) files[name] = localPath(cwd,name) ? fileVersion(join(cwd,name)) : 'missing'
  return {files, environment:executionEnvironment(files)}
}
export function stamp(cwd: string, paths: string[]): Stamp {
  const files: Record<string, string> = {}
  for (const path of new Set([...markers, ...paths])) if (localPath(cwd, path)) files[path] = fileVersion(join(cwd, path))
  const git = (...args: string[]) => {
    try { return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], { encoding: 'utf8', timeout: 2500, windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 2_000_000 }).trimEnd() } catch { return null }
  }
  const head = git('rev-parse', '--verify', 'HEAD')
  const dirty = git('status', '--porcelain=v1', '--untracked-files=normal') ?? '(git unavailable)'
  const changed = head ? git('ls-files','--modified','--deleted','--others','--exclude-standard','-z') : null
  const staged = head ? git('diff','--cached','--name-only','--no-renames','-z') : null
  const inputs = workingInputs(cwd, changed === null || staged === null ? null : [...changed.split('\0'),...staged.split('\0')].filter(Boolean))
  const environment=executionEnvironment(files)
  return { head, digest: digest(JSON.stringify([head, inputs.hash, Object.entries(files).sort()])), files, dirty: dirty.slice(0, 1200), environment, coverage:inputs.coverage }
}
export function projectPaths(t: Task) { return [...new Set(t.runtime?.jobs.flatMap(j => j.path ? [j.path] : []) ?? [])] }
/** Compare the same named set on both sides. Reading an additional file does not change a project. */
export function currentVerification(t:Task,cwd:string,current?:Stamp) {
  const rt=t.runtime, proof=rt?.accepted
  if (!rt || !proof) return false
  const index=rt.jobs.findIndex(j=>j.id===proof.job)
  if(index<0||rt.jobs[index]!.goal!==rt.goal)return false
  const verified=rt.jobs[index]!,ops=new Map(rt.toolOperations?.map(o=>[o.id,o]))
  if(rt.jobs.some((j,i)=>j.id!==verified.id&&(i>index||!!verified.end&&!!j.end&&j.end>verified.end)&&invalidatesVerification(ops.get(j.id),j)))return false
  const represented=new Set(rt.jobs.map(j=>j.id))
  if(rt.toolOperations?.some(o=>!represented.has(o.id)&&(!verified.end||!o.ended||o.ended>=verified.end)&&invalidatesVerification(o)))return false
  const paths=Object.keys(proof.stamp.files)
  const comparable=current && paths.length===Object.keys(current.files).length && paths.every(p=>Object.hasOwn(current.files,p))
    ? current:stamp(cwd,paths)
  return !proof.stamp.coverage?.startsWith('bounded') && !comparable.coverage?.startsWith('bounded') &&
    comparable.digest===proof.stamp.digest && comparable.environment===proof.stamp.environment
}
export function safeText(text: string, limit = 800) {
  return text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gu, '[redacted]')
    .replace(/(?:Bearer\s+|sk-(?:proj-)?|gh[pousr]_|github_pat_|AKIA)[A-Za-z0-9_./+=-]{8,}/giu, '[redacted]')
    .replace(/((?:api[_ -]?key|password|token|secret|密钥|密码)\s*[:=：]\s*)[^\s,;]+/giu, '$1[redacted]').slice(0, limit)
}
/** Keep both ends of long instructions, including late corrections, with the original turn address. */
function quotedTurn(text: string, limit: number) {
  const clean=safeText(text,text.length), bytes=Buffer.from(clean)
  if (bytes.length<=limit) return {text:clean,complete:true}
  const end=Math.floor((limit-8)/2)
  return {text:bytes.subarray(0,end).toString('utf8').replace(/�$/u,'')+' […] '+bytes.subarray(-end).toString('utf8').replace(/^�+/u,''),complete:false}
}
type MailboxContext = {agentId:string; contiguous:number; pending:string[]; recent:{id:string;from:string;text:string}[]}
export function capsule(t: Task, cwd: string, version = stamp(cwd, projectPaths(t)), transcript?: string) {
  const rt = t.runtime!
  const ops=new Map(rt.toolOperations?.map(o=>[o.id,o]))
  const messages = t.messages.map((m, index) => ({ m, ref: 'message:' + index })).filter(x => x.m.from === 'user')
  const dialogue=t.messages.flatMap((m,i)=>m.from==='user'||m.from==='assistant' ? [{m,ref:'message:'+i}] : [])
  const recentTurns=dialogue.slice(-4).map(({m,ref})=>({role:m.from,ref,...quotedTurn(m.text,1400)}))
  const tail = (xs: Job[]) => xs.slice(-5).map(j => ({ id: j.id, action: j.label.slice(0, 180), state: j.status, output: safeText(j.output ?? '', 200) }))
  return { ...(t.compose?.peerId ? {mailbox:{agentId:t.agentId,contiguous:0,pending:[],recent:[]} as MailboxContext} : {}), task: t.id, revision: t.revision, actor: t.agentId + '/' + t.id, goalRevision: rt.goal, cwd,
    objective: safeText(t.compose!.prompt, 1000), requirements: messages.slice(-4).map(({ m, ref }) => ({ ref, ...quotedTurn(m.text,1000) })),
    recentTurns,completeDialogue:dialogue.length===recentTurns.length && recentTurns.every(t=>t.complete),
    allRequirements: 'requirements',
    ...(rt.loop?{execution:{task:t.id,agent:t.agentId,goal:rt.goal,iteration:rt.loop.iteration,generation:rt.loop.generation,state:rt.loop.state,
      objective:safeText(rt.loop.contract.objective,1200),verification:rt.loop.verification,confirmed:rt.jobs.filter(j=>j.status==='succeeded').slice(-12).map(j=>j.id),
      deadline:rt.loop.deadline,limits:rt.loop.limits,continuations:rt.loop.continuations,next:rt.loop.next??'核对已保存的验收条件与操作回执'}}:{ }),
    ...(transcript ? { priorTranscript: 'transcript:' + transcript, earlierTranscripts:'transcripts' } : {}),
    workspace: { head: version.head, digest: version.digest, dirty: version.dirty.slice(0, 500), coverage:version.coverage },
    baseline: rt.baseline?.digest, lastVerified: rt.accepted ? { job: rt.accepted.job, digest: rt.accepted.stamp.digest,
      matchesCurrent: currentVerification(t,cwd,version) } : null,
    changes: tail(rt.jobs.filter(j=>isMutationOperation(ops.get(j.id),j)&&invalidatesVerification(ops.get(j.id),j))), failed: tail(rt.jobs.filter(j => j.status === 'failed')),
    outstanding: rt.jobs.filter(j => ['running', 'unknown'].includes(j.status)).map(j => ({ id: j.id, action: j.label.slice(0, 120), state: j.status })).slice(-12),
    operations: rt.operations.slice(-8).map(o => ({ id: o.id, state: o.status, providerId: o.providerId })),
    workers: rt.workers.slice(-4).map(w => ({ id: w.id, role: w.role, state: w.status })),
    latest: tail(rt.jobs.filter(j => j.status === 'succeeded')), lastReply: safeText(t.messages.findLast(m => m.from === 'assistant')?.text ?? '', 350),
    skills: rt.selected, skillPins: [...new Map((rt.activations??[]).map(p=>[p.id,p])).values()],
    budget: { usedRequests: rt.charges.length, ...rt.limits },
    next: 'Inspect outstanding work via hippo_evidence first. Recheck unverified changes and changed inputs; use original operation IDs. Read requirements for all user constraints. Continue the latest user goal.' }
}

/** This exact UTF-8 text is priced in admission and verified by the Runtime on injection. */
export function handoffText(pack: ReturnType<typeof capsule>) {
  return 'Hippo task handoff · quoted evidence. Check current files and the original job before executing. Use hippo_evidence for the referenced material. Page priorTranscript for earlier wording, decisions and tool results.\n' + JSON.stringify(pack)
}
