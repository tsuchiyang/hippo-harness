/** Local coverage of changed JavaScript lines, derived from the original foreground Node test receipt. */
import {spawnSync} from 'node:child_process'
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs'
import {isAbsolute,join,resolve} from 'node:path'
import {digest,localPath,type Job} from './continuity.ts'
import {projectName,samePath,utf8} from './composition-files.ts'
import type {Task} from './state.ts'
import {canonical,receiptReference,receiptText,type ToolOperation} from './tool-contract.ts'
import type {ToolExecutionResult} from '@deepseek-ai/dsh-tools'

const sourceLimit=512_000, receiptLimit=1_500_000, lineLimit=8192, fileLimit=32
const isolated='node --test --experimental-test-coverage --test-reporter=lcov '
const singleProcess='node --test --test-isolation=none --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=stderr --test-reporter=tap --test-reporter-destination=stdout '
export const nodePatchCheckUsage=(process.platform==='win32'?singleProcess:isolated)+'<project-test-file>'
const sha=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value)
const record=(value:unknown):value is Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value)
const sourcePath=(path:string)=>projectName(path)&&/\.[cm]?js$/u.test(path)
const key=(path:string)=>process.platform==='win32'?path.toLowerCase():path
function reportMode(text:string,cwd:string):PatchCoverage['assurance']|undefined{
  const prefix=text.startsWith(isolated)?isolated:text.startsWith(singleProcess)?singleProcess:undefined
  if(!prefix||!text.slice(prefix.length).split(' ').every(p=>/^[a-zA-Z0-9_][\w./-]*\.[cm]?js$/u.test(p)&&sourcePath(p)&&localPath(cwd,p)===p))return
  return prefix===isolated?'isolated':'report-only'
}
/** Recognize either opt-in native reporter invocation, with local test entry points. */
export const isNodePatchCheck=(text:string,cwd:string)=>reportMode(text,cwd)!==undefined

/** Read at most the checked size from one physical file. Reject replacements and concurrent edits. */
function bounded(path:string,limit:number):Buffer {
  const original=lstatSync(path,{bigint:true})
  if(!original.isFile()||original.nlink!==1n||original.size>BigInt(limit)||!samePath(realpathSync.native(path),resolve(path)))throw Error('file scope')
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0))
  try{
    const before=fstatSync(fd,{bigint:true})
    if(before.dev!==original.dev||before.ino!==original.ino||before.nlink!==1n||before.size!==original.size)throw Error('file changed')
    const bytes=Buffer.alloc(Number(original.size)+1)
    let offset=0
    while(offset<bytes.length){const n=readSync(fd,bytes,offset,bytes.length-offset,null);if(!n)break;offset+=n}
    const after=fstatSync(fd,{bigint:true}),current=lstatSync(path,{bigint:true})
    if(offset!==Number(original.size)||before.mtimeNs!==after.mtimeNs||before.ctimeNs!==after.ctimeNs||
      current.dev!==after.dev||current.ino!==after.ino||current.nlink!==1n)throw Error('file changed')
    return bytes.subarray(0,offset)
  }finally{closeSync(fd)}
}
function observedLines(stdout:string) {
  if(Buffer.byteLength(stdout)>256_000||!stdout.startsWith('TN:')||!stdout.endsWith('\n'))throw Error('incomplete reporter output')
  const lines=stdout.replaceAll('\r\n','\n').split('\n'), files=new Map<string,Set<number>>()
  if(lines.length>32_768||lines.shift()!=='TN:'||lines.pop()!=='')throw Error('invalid report')
  let index=0
  const take=(pattern:RegExp)=>{const match=pattern.exec(lines[index++]??'');if(!match)throw Error('malformed record');return match}
  const skip=(pattern:RegExp)=>{let count=0;while(pattern.test(lines[index]??'')){index++;count++}return count}
  while(index<lines.length){
    const path=take(/^SF:([^\p{Cc}]{1,512})$/u)[1]!.replaceAll('\\','/')
    if(isAbsolute(path)||path.split('/').some(p=>!p||p==='.'||p==='..')||files.has(key(path))||files.size>=128)throw Error('ambiguous file')
    const functions=skip(/^FN:\d+,[^\p{Cc}]+$/u), calls=skip(/^FNDA:\d+,[^\p{Cc}]+$/u)
    if(functions!==calls||Number(take(/^FNF:(\d+)$/u)[1])!==functions||Number(take(/^FNH:(\d+)$/u)[1])>functions)throw Error('function count')
    const branches=skip(/^BRDA:\d+,\d+,\d+,\d+$/u)
    if(Number(take(/^BRF:(\d+)$/u)[1])!==branches||Number(take(/^BRH:(\d+)$/u)[1])>branches)throw Error('branch count')
    const hit=new Set<number>();let last=0,count=0
    while(lines[index]?.startsWith('DA:')){
      const item=take(/^DA:(\d{1,8}),(\d{1,15})$/u),number=Number(item[1])
      if(number<=last)throw Error('duplicate or unordered line')
      if(Number(item[2])>0)hit.add(number)
      last=number;count++
    }
    if(Number(take(/^LH:(\d+)$/u)[1])!==hit.size||Number(take(/^LF:(\d+)$/u)[1])!==count)throw Error('line count')
    take(/^end_of_record$/u)
    files.set(key(path),hit)
  }
  return files
}

export interface PatchFileObservation {
  path:string; source:string; baseline:string; changedLines:number; coveredLines:number; linesDigest:string
  /** One-based postimage line identities from the verified diff and the isolated runner's LCOV report. */
  changedLineNumbers:number[]; coveredChangedLineNumbers:number[]
}
export interface PatchCoverage {kind:'node-test-lcov'; assurance:'isolated'|'report-only'; receiptDigest:string; files:PatchFileObservation[]}
interface ChangedLines {source:string; baseline:string; lines:number[]}

/** Read only the Host's content-addressed body. Rendered tool text and caller-supplied LCOV are ineligible. */
function nativeReport(task:Task,job:Job,cwd:string,home:string,op:ToolOperation|undefined) {
  const assurance=job.command&&reportMode(job.command,cwd)
  if(!assurance||process.env.NODE_OPTIONS||process.env.NODE_V8_COVERAGE||process.env.BASH_ENV||
    !op||op.task!==task.id||op.owner!==task.agentId||op.actor!=='main'||op.id!==job.id||op.goal!==job.goal||
    op.capability!=='shell'||op.name!==job.name||!['pwsh','bash'].includes(op.name)||op.source!=='@deepseek-ai/dsh-tool-'+op.name||
    !samePath(op.target,cwd)||op.phase!=='CONFIRMED'||op.resultFailed!==false||!op.bodyReturned||!op.plainReceipt||
    job.processExitCode!==0||op.processExitCode!==0||!sha(op.receiptDigest)||op.outputDigest!==job.resultDigest)return
  const reference=receiptReference(task.id,job.id,op.receiptDigest)
  if(op.receiptPath!==reference)return
  const bytes=bounded(join(home,reference),receiptLimit)
  if(digest(bytes)!==op.receiptDigest)return
  const result:ToolExecutionResult=JSON.parse(utf8(bytes))
  if(result.isError||digest(canonical(result))!==op.bodyDigest||digest(receiptText(result))!==job.resultDigest)return
  const value=result.value
  if(!record(value)||value.kind!=='foreground'||typeof value.cwd!=='string'||!samePath(cwd,value.cwd)||
    value.exitCode!==0||value.signal!==null||value.timedOut!==false||value.aborted!==false||value.stopped||
    record(value.sandbox)&&(value.sandbox.denied||value.sandbox.runnerFailed))return
  const {stdout,stderr}=value
  if(!record(stdout)||!record(stderr)||stdout.truncated!==false||stderr.truncated!==false||typeof stdout.text!=='string'||typeof stderr.text!=='string')return
  if(assurance==='isolated'){
    if(stderr.text!=='')return
    return {assurance,receiptDigest:op.receiptDigest,lines:observedLines(stdout.text)}
  }
  // A test sharing its runner's process can write either stream. Even complete reports are descriptive only.
  const tap=stdout.text.replaceAll('\r\n','\n')
  const completed=/^1\.\.[1-9]\d*\n# tests [1-9]\d*\n# suites \d+\n# pass [1-9]\d*\n# fail 0\n# cancelled 0\n# skipped \d+\n# todo \d+\n# duration_ms [\d.]+\n# start of coverage report$/mu
  if(Buffer.byteLength(tap)>256_000||!/^TAP version 13$/mu.test(tap)||!completed.test(tap)||!tap.endsWith('# end of coverage report\n'))return
  return {assurance,receiptDigest:op.receiptDigest,lines:observedLines(stderr.text)}
}

function git(cwd:string,args:string[],input?:Buffer) {
  const result=spawnSync('git',['--no-optional-locks','--no-pager','--literal-pathspecs','-c','core.fsmonitor=false','-c','core.autocrlf=false',...args],{
    cwd,input,timeout:1800,maxBuffer:1_000_000,windowsHide:true,stdio:['pipe','pipe','ignore']})
  if(result.error||result.signal)throw Error('Git comparison unavailable')
  return result
}

/** Draft manifests name original bytes; captures can supply those bytes after the parent project changes. */
function draftBaseline(task:Task,path:string,home:string,manifest:Record<string,unknown>):Buffer|null {
  if(!Object.hasOwn(manifest,path))return null
  const expected=manifest[path]
  if(!sha(expected))throw Error('invalid draft baseline')
  try{
    const original=bounded(join(task.compose!.project,path),sourceLimit)
    if(digest(original)===expected)return original
  }catch{/* The original may have moved since the draft was created. */}
  for(const edit of task.runtime?.jobs??[]){
    if(edit.actor!=='main'||edit.path!==path||edit.before?.files[path]!==expected||!/^job-[\da-f-]+$/u.test(edit.id))continue
    const saved:unknown=JSON.parse(utf8(bounded(join(home,'tasks',task.id,'file-history',edit.id+'.before.json'),1_000_000)))
    if(record(saved)&&typeof saved.text==='string'&&digest(saved.text)===expected)return Buffer.from(saved.text)
  }
  throw Error('original file unavailable')
}
function gitBaseline(cwd:string,path:string,head:string):Buffer|null {
  if(!/^[a-f0-9]{40,64}$/u.test(head))throw Error('missing Git revision')
  const tree=git(cwd,['ls-tree','-z',head,'--',path])
  if(tree.status!==0)throw Error('missing Git tree')
  const entry=utf8Git(tree.stdout)
  if(entry===''){
    const names=git(cwd,['ls-files','--cached','--others','--exclude-standard','-z','--',path])
    if(names.status!==0||utf8Git(names.stdout)!==path+'\0')throw Error('untracked scope')
    return null
  }
  const item=/^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/u.exec(entry)
  if(!item||item[2]!==path)throw Error('ambiguous Git file')
  const blob=git(cwd,['cat-file','blob',item[1]!])
  if(blob.status!==0||blob.stdout.length>sourceLimit)throw Error('missing Git blob')
  return blob.stdout
}
function utf8Git(raw:Buffer){return new TextDecoder('utf-8',{fatal:true}).decode(raw)}

function sourceLines(text:string){
  const lines=text.replaceAll('\r\n','\n').split('\n')
  if(lines.at(-1)==='')lines.pop()
  return lines
}
function patch(cwd:string,path:string,base:Buffer|null,bytes:Buffer){
  const text=utf8(bytes),source=sourceLines(text)
  if(!source.length||source.length>lineLimit||/(?:node:coverage|[cv]8 ignore|[#@]\s*source(?:Mapping)?URL=)/u.test(text))return
  if(base===null)return {source:digest(bytes),baseline:'absent',lines:source.map((_,i)=>i+1)}
  if(base.equals(bytes))return
  const original=sourceLines(utf8(base))
  const result=git(cwd,['diff','--no-index','--no-color','--no-textconv','--no-ext-diff','--no-renames','--unified=0','--','-',join(cwd,path)],base)
  if(result.status!==1)return
  const changed:number[]=[]
  // Verify the complete edit script against both byte snapshots, including every gap omitted from the diff.
  let oldLine=0,newLine=0,added=0,removed=0,inHunk=false
  for(const line of utf8(result.stdout).split('\n')){
    const hunk=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/u.exec(line)
    if(hunk){
      if(removed||added)return
      removed=Number(hunk[2]??1);added=Number(hunk[4]??1);inHunk=true
      const oldStart=Number(hunk[1])-(removed?1:0),newStart=Number(hunk[3])-1
      // A deletion-only hunk cannot have an executed postimage.
      if(!added||oldStart<oldLine||oldStart+removed>original.length||newStart+added>source.length||oldStart-oldLine!==newStart-newLine)return
      while(oldLine<oldStart)if(original[oldLine++]!==source[newLine++])return
    }else if(inHunk&&line.startsWith('-')){
      if(!removed||line.slice(1).replace(/\r$/u,'')!==original[oldLine++])return
      removed--
    }else if(inHunk&&line.startsWith('+')){
      if(!added||line.slice(1).replace(/\r$/u,'')!==source[newLine++])return
      changed.push(newLine);added--
    }
  }
  if(added||removed||!changed.length||original.length-oldLine!==source.length-newLine)return
  while(oldLine<original.length)if(original[oldLine++]!==source[newLine++])return
  return {source:digest(bytes),baseline:digest(base),lines:changed}
}

/** Construct a bounded cache for one handoff assessment; only current successful checked jobs call this reader. */
export function nodePatchChecks(task:Task,cwd:string|undefined,home:string|undefined,paths:string[]){
  const cache=new Map<string,ChangedLines|undefined>()
  let manifest:Record<string,unknown>|undefined
  const strategy=task.compose?.strategy
  function changes(path:string,job:Job){
    const bytes=bounded(join(cwd!,path),sourceLimit),source=digest(bytes)
    if(job.before?.files[path]!==source||job.after?.files[path]!==source)return
    if(cache.has(path))return cache.get(path)
    const draft=join(home!,'tasks',task.id,'peer-workspace')
    let base:Buffer|null
    if(strategy==='draft'||strategy==='worktree'){
      if(!samePath(cwd!,join(draft,'draft')))return
      if(!manifest){
        const saved:unknown=JSON.parse(utf8(bounded(join(draft,'baseline.json'),1_500_000)))
        if(!record(saved))return
        manifest=saved
      }
      base=draftBaseline(task,path,home!,manifest)
    }else{
      if(!job.after?.head||job.before.head!==job.after.head)return
      base=gitBaseline(cwd!,path,job.after.head)
    }
    const result=patch(cwd!,path,base,bytes)
    cache.set(path,result)
    return result
  }
  return (job:Job):PatchCoverage|undefined=>{
    if(!cwd||!home||strategy==='shared'||!paths.length||paths.length>fileLimit)return
    try{
      const report=nativeReport(task,job,cwd,home,task.runtime?.toolOperations?.find(o=>o.id===job.id))
      if(!report)return
      const files:PatchFileObservation[]=[]
      for(const path of paths){
        if(!sourcePath(path)||localPath(cwd,path)!==path)continue
        try{
          const info=changes(path,job)
          if(!info)continue
          const hits=report.lines.get(key(path))
          const coveredChangedLineNumbers=info.lines.filter(n=>hits?.has(n))
          files.push({path,source:info.source,baseline:info.baseline,changedLines:info.lines.length,
            coveredLines:coveredChangedLineNumbers.length,linesDigest:digest(JSON.stringify(info.lines)),
            changedLineNumbers:[...info.lines],coveredChangedLineNumbers})
        }catch{/* An unavailable source or baseline leaves this file unbound. */}
      }
      return {kind:'node-test-lcov',assurance:report.assurance,receiptDigest:report.receiptDigest,files}
    }catch{return}
  }
}

