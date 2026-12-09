/** Read immutable local state and explicitly selected Hippo evaluation archives. Paths never enter reports. */
import {DatabaseSync} from 'node:sqlite'
import {lstatSync,readFileSync,readdirSync,realpathSync,statSync} from 'node:fs'
import {dirname,basename,join,resolve,isAbsolute,relative,sep} from 'node:path'
import {pathToFileURL} from 'node:url'
import {homedir} from 'node:os'
import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'

const skips=new Set('.git .codex-memory node_modules .venv __pycache__ .pnpm-store site-packages .cache python win-unpacked electron-dist vendor .yarn target .next objects'.split(' '))
const filenamePatterns=['*.sqlite','*.db','*.sqlite3','*trace*.json','task.json','tasks.json','ledger.json']
const dbFile=p=>/\.(?:sqlite3?|db)$/i.test(p)
export const traceFile=p=>/trace.*\.json$|^tasks?\.json$/i.test(basename(p))
function stat(p){try{return lstatSync(p)}catch{return undefined}}
const directory=p=>stat(p)?.isDirectory()===true
function supported(p){return dbFile(p)||traceFile(p)||basename(p).toLowerCase()==='ledger.json'}
function local(p){return typeof p==='string'&&p.length>0&&!/^(?:\\\\|\/\/|[a-z]+:\/\/)/i.test(p)}
function roots() {
  const bases=process.platform==='win32'?[process.env.LOCALAPPDATA,process.env.APPDATA,homedir()]:[homedir()]
  const roots=new Set()
  for(const base of bases.filter(x=>local(x)&&directory(x))){
    try{
      for(const row of readdirSync(base,{withFileTypes:true}))if(row.isDirectory()&&/^\.?hippo/i.test(row.name)){
        const path=join(base,row.name)
        if(directory(path))roots.add(path)
      }
    }catch{/* inaccessible roots are outside this inventory */}
  }
  return [...roots]
}
function walk(path,files) {
  let entries
  try{entries=readdirSync(path,{withFileTypes:true})}catch{return}
  for(const e of entries){
    const child=join(path,e.name)
    if(e.isDirectory()&&!skips.has(e.name.toLowerCase())&&!e.name.endsWith('.git'))walk(child,files)
    else if(e.isFile()&&supported(child))files.add(child)
  }
}
export function calibrationInputs(paths,discover=false) {
  const files=new Set(),dirs=discover?roots():[]
  for(const input of paths){
    if(!local(input))throw Error('Expected a local calibration path')
    const path=resolve(input),s=stat(path)
    if(!s||s.isSymbolicLink())throw Error('Calibration input is unavailable')
    if(s.isDirectory())dirs.push(path)
    else if(s.isFile())files.add(path)
  }
  if(dirs.length){
    const args=['--files','--hidden','--no-ignore','-0','--no-messages','--threads','5']
    for(const f of filenamePatterns)args.push('-g',f)
    for(const name of skips)args.push('-g','!**/'+name+'/**')
    const result=spawnSync('rg',[...args,'--',...dirs],{encoding:'utf8',maxBuffer:48*1024*1024,windowsHide:true})
    if(!result.error&&(result.status===0||result.status===1||result.status===2)){
      for(const path of result.stdout.split('\0'))if(path&&stat(path)?.isFile())files.add(resolve(path))
    }else for(const path of dirs)walk(path,files)
  }
  return [...files]
}
function size(p){return stat(p)?.size??0}
function journal(p){return size(p+'-wal')!==0||size(p+'-journal')!==0}
function safeJSONObject(raw){try{return JSON.parse(raw)}catch{return undefined}}
export function readColdDatabase(path,acceptTask,acceptEvent,acceptShadow){
  const s=stat(path)
  if(!s?.isFile()||journal(path))return 'activeOrUnavailable'
  let db
  try{
    db=new DatabaseSync(pathToFileURL(path).href+'?mode=ro&immutable=1',{readOnly:true,allowExtension:false,timeout:0})
    db.exec('PRAGMA temp_store=MEMORY; PRAGMA query_only=ON')
    const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('state','events','cognitive_shadow')").all().map(t=>t.name))
    if(!tables.has('state')||!db.prepare('PRAGMA table_info(state)').all().some(r=>r.name==='body'))return 'otherSchema'
    const tasks=[]
    const q=db.prepare(`SELECT json_extract(t.value,'$.id') id,json_extract(t.value,'$.runtime.charges') charges, CASE WHEN instr(t.value,'"windowSeq"') THEN json_extract(t.value,'$.runtime.toolOperations') END ops FROM state s,json_each(s.body,'$.tasks') t WHERE s.id=1 AND json_array_length(t.value,'$.runtime.charges')>0`)
    for(const row of q.iterate())if(typeof row.id==='string')tasks.push({id:row.id,runtime:{charges:JSON.parse(row.charges),toolOperations:safeJSONObject(row.ops)??[]}})
    const events=[]
    if(tables.has('events')){
      const records=db.prepare("SELECT seq,json_extract(body,'$.detail') detail FROM events WHERE instr(body,'window.lifecycle')>0 AND json_extract(body,'$.type')='window.lifecycle'")
      for(const e of records.iterate()){const data=safeJSONObject(e.detail);if(data)events.push([e.seq,data])}
    }
    const shadow=acceptShadow&&tables.has('cognitive_shadow')?db.prepare(`SELECT task,window,json_extract(body,'$.at') at,
      json_extract(body,'$.cursor') cursor,json_extract(body,'$.goal') goal,json_extract(body,'$.signals') signals,
      json_extract(body,'$.v2.outputWithoutWorkProgress') signalV2,json_extract(body,'$.v2.eligible') eligible FROM cognitive_shadow WHERE json_valid(body)`).all():[]
    const after=stat(path)
    if(!after||after.size!==s.size||after.mtimeMs!==s.mtimeMs||journal(path))return 'changedWhileReading'
    for(const task of tasks)acceptTask(task)
    for(const [seq,data] of events)acceptEvent(seq,data)
    for(const row of shadow)acceptShadow(row)
    return 'workbench'
  }catch{return 'unreadable'}finally{db?.close()}
}
export function readTrace(path) {
  if(size(path)>48_000_000)return
  try{
    const raw=readFileSync(path),task=JSON.parse(raw.toString('utf8'))
    if(typeof task?.id!=='string'||!Array.isArray(task.runtime?.charges))return
    return {task,hash:createHash('sha256').update(raw).digest('hex')}
  }catch{return}
}
export function describeTraces(paths) {
  const files=[],seen=new Set()
  for(const path of paths){
    const row=readTrace(path)
    if(!row||seen.has(row.hash))continue
    const decisions=row.task.runtime.charges.filter(c=>c?.actor==='main'&&c.decision&&c.start&&c.window).length
    seen.add(row.hash);files.push({path,decisions,hash:row.hash})
  }
  // The historical replay gives the longest original task snapshot priority when requests repeat.
  return files.sort((a,b)=>b.decisions-a.decisions||(a.path<b.path?1:a.path>b.path?-1:0))
}
export function archivedReceipts(path,accept) {
  const file=stat(path)
  if(!local(path)||!file?.isFile()||file.size>8_000_000)return 0
  let ledger,ledgerHash,parent
  try{
    const raw=readFileSync(path);ledgerHash=createHash('sha256').update(raw).digest('hex')
    ledger=JSON.parse(raw);parent=realpathSync(dirname(path))
  }catch{return 0}
  if(!Array.isArray(ledger?.arms))return 0
  let count=0
  for(const arm of ledger.arms){
    if(typeof arm?.arm!=='string'||!/^[\w.-]{1,80}$/.test(arm.arm)||['.','..'].includes(arm.arm)||!Array.isArray(arm.requests))continue
    const armDir=join(parent,arm.arm),dir=join(armDir,'wire')
    if(!directory(armDir)||!directory(dir))continue
    const sorted=arm.requests.filter(r=>Number.isSafeInteger(r?.index)&&r.index>=0).sort((a,b)=>a.index-b.index)
    for(const [position,item] of sorted.entries()){
      if(!Number.isSafeInteger(item?.index)||item.index<0||!(/^[a-f\d]{64}$/.test(item.responseSha256)&&/^[a-f\d]{64}$/.test(item.wireRequestSha256)))continue
      const stem=String(item.index).padStart(2,'0')
      try{
        const data=['request','response'].map((suffix,i)=>{
          const f=join(dir,stem+'.'+suffix+'.json'),s=stat(f)
          if(!s?.isFile()||s.size>16_000_000)throw Error()
          const rel=relative(parent,realpathSync(f))
          if(isAbsolute(rel)||rel.startsWith('..'+sep))throw Error()
          const raw=readFileSync(f),hash=createHash('sha256').update(raw).digest('hex')
          if(hash!==[item.wireRequestSha256,item.responseSha256][i])throw Error()
          return JSON.parse(raw)
        })
        const context={ledgerHash,arm:arm.arm,runId:ledger.runId??arm.result?.task,
          endpoint:item.wire?.provider??item.actualEndpoint??item.endpoint??arm.actualEndpoint??arm.endpoint??arm.configuration?.endpoint??ledger.endpoint,
          protocol:item.protocol??arm.protocol??arm.configuration?.protocol??ledger.protocol,provider:arm.configuration?.provider,
          window:item.windowId??item.window,generation:item.generation,
          ambiguousIndex:sorted[position-1]?.index===item.index||sorted[position+1]?.index===item.index,
          groupStart:position===0}
        accept(item,data[0],data[1],item.pricing??arm.pricing??ledger.pricing,context);count++
      }catch{/* no partial or unverified receipt enters the group */}
    }
  }
  return count
}
export const isDatabaseFile=dbFile
