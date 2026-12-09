import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { previewArtifact } from './artifact-preview.ts'
import { mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync, lstatSync,realpathSync } from 'node:fs'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { localPath, safeText, digest, type Job } from './continuity.ts'
import { projectName, plainDirectory, fileInfo, readBounded } from './composition-files.ts'
import { replacement } from './composition-apply.ts'
import { executionDirectory } from './peer-workspace.ts'
import type { Task } from './state.ts'
import { executionTimeline } from './execution-timeline.ts'
import { readToolReceipt } from './tool-contract.ts'
import type {WorkspaceTrust} from './workspace-trust.ts'

const exec=promisify(execFile)
function page(text:string,body:Record<string,unknown>){
  const offset=Number(body.offset??0);if(!Number.isSafeInteger(offset)||offset<0)throw Error('读取位置无效')
  return {text:text.slice(offset,offset+32000),offset,length:text.length}
}
const versions=(home:string,task:string)=>join(home,'tasks',task,'file-history')
export function captureFile(home:string,task:string,cwd:string,j:Job,phase:'before'|'after'){
  if(!j.path||!['edit','write'].includes(j.name)||!projectName(j.path))return
  let value:{text?:string;identity?:string;missing?:boolean;unavailable?:boolean}
  try {
    const path=localPath(cwd,j.path)
    if(!path) return
    const target=join(cwd,path), entry=lstatSync(target,{throwIfNoEntry:false,bigint:true})
    if(realpathSync.native(cwd)!==cwd||realpathSync.native(join(target,'..'))!==join(target,'..'))return
    if(!entry)value={missing:true}
    else if(!entry.isFile()||entry.nlink!==1n||entry.size>512000n)value={unavailable:true}
    else {
      const raw=readFileSync(target)
      const identity=[entry.dev,entry.ino,entry.size,entry.mtimeNs,entry.ctimeNs].join('/')
      const observed=lstatSync(target,{bigint:true}),after=[observed.dev,observed.ino,observed.size,observed.mtimeNs,observed.ctimeNs].join('/')
      const text=raw.toString('utf8')
      const redacted=safeText(text,512000)
      value=identity!==after||raw.includes(0)||!raw.equals(Buffer.from(text))?{unavailable:true}:
        redacted===text?{text,identity}:{text:redacted}
    }
  }catch{value={unavailable:true}}
  const dir=versions(home,task);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,j.id+'.'+phase+'.json'),JSON.stringify(value),{mode:0o600})
}
export async function inspectTask(home:string,t:Task,body:Record<string,unknown>,trust?:WorkspaceTrust){
  const guard=()=>{
    if(!trust)return
    const check=(path:string,tree=false)=>trust.assert({category:'file',action:'read',risk:'read',path,tree})
    switch(body.view){
      case 'file':case 'preview':case 'directory':case 'native-open':{
        const path=typeof body.path==='string'?body.path:''
        check(path,body.view==='native-open'&&!path)
        if(body.view==='native-open'&&body.mode==='terminal')trust.assert({category:'shell',action:'execute',risk:'external'})
        break
      }
      case 'worker-diff':for(const p of t.runtime?.workers.find(w=>w.id===body.worker)?.files??[])check(p);break
      case 'output':case 'diff':{
        const j=t.runtime?.jobs.find(j=>j.id===body.job)
        if(j?.path)check(j.path)
        else if(j)check('',true)
        break
      }
      case 'tool-receipt':{
        const op=t.runtime?.toolOperations?.find(o=>o.id===body.operationId&&o.receiptDigest===body.sha256)
        if(op?.capability.startsWith('file.')&&op.capability!=='file.patch')check(op.target)
        else if(op)check('',true)
        break
      }
      case 'git':case 'session':case 'capsule':case 'hooks':
        check('',true);trust.assert({category:'artifact',action:'read',risk:'read',tree:true});break
    }
  }
  guard()
  const result=await readInspection(home,t,body,trust)
  guard()
  return result
}
async function readInspection(home:string,t:Task,body:Record<string,unknown>,trust?:WorkspaceTrust){
  const kind=body.view
  if (kind === 'timeline') {
    const offset = Number(body.offset ?? 0)
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error('读取位置无效')
    return executionTimeline(t, typeof body.agent === 'string' ? body.agent : undefined, offset)
  }
  const rt=t.runtime
  if(!rt||!t.compose)throw Error('请选择一个项目任务')
  if (kind === 'tool-receipt') {
    const op = rt.toolOperations?.find(o => o.id === body.operationId && o.receiptDigest === body.sha256)
    if (!op?.receiptDigest) throw Error('该任务没有匹配的原生回执')
    try {
      return page(JSON.stringify(readToolReceipt(home, op), null, 2), body)
    } catch (error) {
      throw Error('原生回执缺失或摘要不匹配。请核对当前任务的原始记录。', { cause: error })
    }
  }
  const workspace=executionDirectory(home,t)
  if(kind==='native-open')return {allowed:true}
  if(kind==='directory'){
    const cwd=await plainDirectory(workspace)
    const rel=String(body.path||'')
    if(rel&&(!localPath(cwd,rel)||!projectName(rel+'/x.txt')))throw Error('请选择项目内的目录')
    const dir=await plainDirectory(join(cwd,rel))
    return {entries:readdirSync(dir,{withFileTypes:true}).filter(e=>!e.isSymbolicLink()&&(e.isFile()||e.isDirectory())&&e.name!=='.git'&&
      (!trust||trust.decision({category:'file',action:'read',risk:'read',path:rel?rel+'/'+e.name:e.name}).allowed))
      .map(e=>({name:e.name,dir:e.isDirectory()})).sort((a,b)=>Number(b.dir)-Number(a.dir)||a.name.localeCompare(b.name))}
  }
  if(kind==='preview')return previewArtifact(await plainDirectory(workspace),String(body.path),Number(body.page??1))
  if(kind==='file'){
    const cwd=await plainDirectory(workspace)
    const path=String(body.path);if(!projectName(path)||!await fileInfo(cwd,path))throw Error('此项目文件不能作为文本预览')
    return page((await readBounded(cwd,path,1024*1024)).toString('utf8'),body)
  }
  if(kind==='git'){
    const cwd=await plainDirectory(workspace)
    try {const args=['--no-optional-locks','-C',cwd,'-c','color.ui=false','-c','core.quotepath=false']
      const run=(cmd:string[])=>exec('git',[...args,...cmd],{windowsHide:true,maxBuffer:16000000,timeout:12000})
      const status=(await run(['status','--short'])).stdout, diff=(await run(['diff','--no-ext-diff','--no-textconv','HEAD','--'])).stdout
      return page([status,diff].filter(Boolean).join('\n')||'工作树干净',body)
    }catch{throw Error('没有可比较的 Git HEAD，或差异超出读取范围。可查看每次工具修改的版本。')}
  }
  if(kind==='session'||kind==='capsule'||kind==='hooks'||kind==='capability-evidence'){
    const id=String(body.window)
    if(!rt.windows.some(w=>w.id===id)&&!rt.workers.some(w=>w.window===id))throw Error('此窗口不属于当前任务')
    if(kind==='capsule'){const f=join(home,'tasks',t.id,'windows',id+'.request.json');return page(existsSync(f)?readFileSync(f,'utf8'):'此窗口没有交接包',body)}
    const base=join(home,'dsh','sessions')
    for(const d of readdirSync(base,{withFileTypes:true}).filter(d=>d.isDirectory()&&!d.isSymbolicLink())){
      const f=join(base,d.name,id,'session.v4.jsonl');if(existsSync(f)){
        if(kind==='capability-evidence'){
          const declared=new Set<string>(), skills=new Set<string>(), calls=new Set<string>(),hooks=new Set<string>()
          const skillAttempts=new Set<string>(), pendingSkills=new Map<string,string>()
          let headers=0,preset:string|undefined,sandbox:string|undefined,approval:string|undefined
          const lines=createInterface({input:createReadStream(f,{encoding:'utf8'}),crlfDelay:Infinity})
          for await (const line of lines){
            if(!line)continue
            let row
            try{row=JSON.parse(line)}catch{continue}
            const b=row.data
            if(row.type==='permission/preset'&&typeof b?.preset==='string')preset=b.preset
            else if(row.type==='sandbox/mode'&&typeof b?.mode==='string')sandbox=b.mode
            else if(row.type==='approval/policy'&&typeof b?.policy==='string')approval=b.policy
            else if(row.type==='request/header'&&Array.isArray(b?.header?.tools)){
              headers++;declared.clear();for(const item of b.header.tools)if(typeof item?.name==='string')declared.add(item.name)
            }else if(row.type==='tool/call'&&typeof b?.name==='string'){
              calls.add(b.name)
              if(b.name==='skill'){try{const name=JSON.parse(b.arguments).name;if(typeof name==='string'){skillAttempts.add(name);pendingSkills.set(b.callId,name)}}catch{}}
            }else if(row.type==='tool/result'){
              const message=b?.message, name=pendingSkills.get(message?.toolCallId)
              if(name&&message.isError===false)skills.add(name)
              pendingSkills.delete(message?.toolCallId)
            }else if(row.type==='hook/invoked'&&typeof b?.dialect==='string')hooks.add(b.dialect)
          }
          return {window:id,headers,permission:{preset,sandbox,approval},declared:[...declared],skills:[...skills],skillAttempts:[...skillAttempts],calls:[...calls],hooks:[...hooks]}
        }
        const text=readFileSync(f,'utf8');return page(kind==='hooks'?text.split('\n').filter(l=>l.includes('"hook/invoked"')||l.includes('"hook/result"')).join('\n'):text,body)}
    }
    throw Error('此窗口的原生日志尚不可读')
  }
  if(kind==='worker-diff'){
    const cwd=await plainDirectory(workspace)
    const w=rt.workers.find(w=>w.id===body.worker)
    if(!w)throw Error('协作者不存在')
    const folder=join(home,'tasks',t.id,'workers',w.id),parts:string[]=[]
    const content=async(root:string,path:string)=>await fileInfo(root,path)?(await readBounded(root,path)).toString('utf8'):undefined
    for(const path of w.files??[]){
      const [original,draft,current]=await Promise.all([content(join(folder,'original'),path),content(join(folder,'draft'),path),content(cwd,path)])
      parts.push(path+' · '+(draft===current?'内容已一致':current===original?'可合入':'与当前工作区冲突'), '基线\n'+(original??'（无此文件）'),'协作者草稿\n'+(draft??'（无此文件）'),'当前文件\n'+(current??'（无此文件）'))
    }
    return page(parts.join('\n\n'),body)
  }
  const job=rt.jobs.find(j=>j.id===body.job)
  if(!job)throw Error('未找到本任务的作业')
  if(kind==='output'){const f=join(home,'tasks',t.id,'evidence',digest(job.id)+'.txt');return page(existsSync(f)?readFileSync(f,'utf8'):job.output??'等待输出',body)}
  if(kind==='diff'){
    const dir=versions(home,t.id),a=join(dir,job.id+'.before.json'),b=join(dir,job.id+'.after.json')
    if(!job.path||!existsSync(a)||!existsSync(b))throw Error('这次修改没有保存完整的前后版本')
    const before=JSON.parse(readFileSync(a,'utf8')),after=JSON.parse(readFileSync(b,'utf8'))
    if(before.unavailable||after.unavailable||after.missing)throw Error('无法生成逐次文本差异。快照仅支持不超过 512,000 字节的普通文本文件。')
    if(before.text===after.text&&!before.missing)return page('文件内容没有改变',body)
    return page(replacement(job.path,before.missing?undefined:Buffer.from(before.text),Buffer.from(after.text)),body)
  }
  throw Error('未知的检查器视图')
}
