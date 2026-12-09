import assert from 'node:assert/strict'
import children, { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, extname, join, toNamespacedPath } from 'node:path'
import { closeSync, copyFileSync, futimesSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { buildStaticGraph, coChangeWeight, outlineFile, parseCoChanges, projectMap, renderOutline } from './project-projection.ts'
import { peerFileAllowed } from './peer-workspace.ts'
import { ProjectTools } from './project-tools.ts'
import { Store, composerAgentId } from './state.ts'
import { checkRegisteredToolTrust } from './tool-admission.ts'
import { readOnlyJob } from './task-verification.ts'
import { WorkspaceTrust } from './workspace-trust.ts'
import { hasSecrets } from './composition-files.ts'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const size = text => Buffer.byteLength(text,'utf8')
function workspace(t, files={}) {
  const parent=realpathSync.native(tmpdir()), root=mkdtempSync(join(parent,'hippo-p4-projection-')), cwd=join(root,'project')
  mkdirSync(cwd)
  const release=[]
  t.after(()=>{
    for(const close of release.reverse())close()
    assert.equal(dirname(root),parent)
    assert.match(basename(root),/^hippo-p4-projection-/u)
    rmSync(root,{recursive:true,maxRetries:3})
  })
  const write=(name,data)=>{
    mkdirSync(dirname(join(cwd,name)),{recursive:true})
    writeFileSync(join(cwd,name),data)
  }
  for(const [name,data] of Object.entries(files))write(name,data)
  const control=new AbortController(), denied=new Set()
  return {root,cwd,write,control,denied,release,ctx:{cwd,allowed:path=>!denied.has(path),guard:()=>control.signal.throwIfAborted(),signal:control.signal}}
}
const map=(ctx,...seeds)=>projectMap(ctx,{seeds})
async function edges(ctx,names) {
  const nodes=new Map()
  for(const name of names)nodes.set(name,await outlineFile(ctx,name))
  return buildStaticGraph(nodes).edges
}

test('cold and hot navigation over 300 public workbench and DSH files, including the registered H3 entry',async t=>{
  const e=workspace(t),extensions=new Set(['.ts','.mjs','.js','.css','.html','.md','.json'])
  let files=0,inputBytes=0
  function fill(directory,relativeDir){
    for(const item of readdirSync(directory,{withFileTypes:true})){
      if(files===300)return
      if(item.isSymbolicLink()||['.git','node_modules','lib','dist'].includes(item.name))continue
      const path=join(relativeDir,item.name),source=join(directory,item.name)
      if(item.isDirectory()){fill(source,path);continue}
      if(!item.isFile()||!extensions.has(extname(path)))continue
      const bytes=statSync(source).size
      if(bytes>1024*1024)continue
      mkdirSync(dirname(join(e.cwd,path)),{recursive:true});copyFileSync(source,join(e.cwd,path))
      files++;inputBytes+=bytes
    }
  }
  fill(import.meta.dirname,'')
  fill(join(import.meta.dirname,'../../../../../packages/core'),'dsh-core')
  assert.equal(files,300);assert(inputBytes>=3*1024*1024,'expected a multi-megabyte source project')
  const args={seeds:['handoff-verification.ts']},start=performance.now(),first=await projectMap(e.ctx,args),coldMs=performance.now()-start
  const directHotMs=[],registeredBodyMs=[],h3TotalMs=[]
  for(let i=0;i<5;i++){
    const before=performance.now(),again=await projectMap(e.ctx,args)
    directHotMs.push(performance.now()-before);assert.deepEqual(again,first)
  }
  // Record the transition from direct calls to a new registered Host, then exercise a cold and five hot calls
  // through a single registered entry. A parent workspace changes every index path without copying the corpus.
  const home=workspace(t),directHost=registeredHost(t,{...e,root:home.root}),crossStart=performance.now()
  assert.equal(await directHost.invoke('hippo_project_map',args),first.text)
  const crossEntryH3Ms=performance.now()-crossStart,crossEntryBodyMs=directHost.bodyMs
  const host=registeredHost(t,{...e,cwd:e.root,root:home.root}),registeredArgs={seeds:['project/handoff-verification.ts']}
  const firstRegistered=performance.now(),registered=await host.invoke('hippo_project_map',registeredArgs)
  const registeredColdH3Ms=performance.now()-firstRegistered,registeredColdBodyMs=host.bodyMs
  assert.equal(registered.replaceAll('project/',''),first.text)
  for(let i=0;i<5;i++){
    const before=performance.now(),out=await host.invoke('hippo_project_map',registeredArgs)
    h3TotalMs.push(performance.now()-before);registeredBodyMs.push(host.bodyMs);assert.equal(out,registered)
  }
  t.diagnostic(JSON.stringify({realFiles:files,inputBytes,realColdMs:coldMs,directHotMs,crossEntryBodyMs,crossEntryH3Ms,registeredColdBodyMs,registeredColdH3Ms,registeredBodyMs,h3TotalMs}))
  assert(coldMs<500,'real project cold map '+coldMs.toFixed(2)+' ms')
  assert(registeredColdBodyMs<500,'real project cold registered tool '+registeredColdBodyMs.toFixed(2)+' ms')
  assert(directHotMs[0]<20,'real project first hot map '+directHotMs[0].toFixed(2)+' ms')
  assert(registeredBodyMs[0]<20,'real project registered hot tool '+registeredBodyMs[0].toFixed(2)+' ms')
  assert(h3TotalMs[0]<50,'hot H3 invocation including durable receipt '+h3TotalMs[0].toFixed(2)+' ms')
})

test('outline extracts typed and runtime module references, declarations, methods, SQL and hooks',async t=>{
  const src=[
    "import type { Packet } from './wire';", "import { type Options } from './opts';",
    "import { type Row, save } from './db';", "const lib = require('./runtime');",
    "export interface Config { name: string }","export type Code = number;",
    "export const dispatch = (v: Code) => v;", "export class Router {","  route(v: Code) { return v }","}",
    "export function prepare() { return import('./async') }",
    "const sql = 'CREATE TABLE IF NOT EXISTS packet_store (id INTEGER); SELECT id FROM packet_store';",
    "document.getElementById('dock'); document.querySelectorAll('.urgent');",
    "el.classList.toggle('selected-receipt'); el.setAttribute('data-trace', 'hippo-event');"
  ].join('\n')
  const {ctx}=workspace(t,{'app.ts':src})
  const a=await outlineFile(ctx,'app.ts')
  assert.equal(a.sha256,sha(Buffer.from(src)));assert.equal(a.bytes,size(src))
  assert.deepEqual(new Set(a.typeImports),new Set(['./wire','./opts']))
  assert.deepEqual(new Set(a.runtimeImports),new Set(['./db','./runtime','./async']))
  for(const symbol of ['Router','Config','Code','dispatch','prepare'])assert(a.definedSymbols.includes(symbol),symbol)
  assert(a.entries.some(e=>e.line===9&&e.signature.includes('route')))
  assert(a.definedSymbols.includes('table:packet_store'));assert(a.referencedTokens.has('table:packet_store')||a.referencedTokens.has('packet_store'))
  for(const hook of ['#dock','.urgent','.selected-receipt','data-trace','hippo-event'])assert(a.uiHooks.includes(hook),hook)
})

test('HTML, CSS, Markdown, JSON and fallback text have compact structure',async t=>{
  const {ctx}=workspace(t,{'panel.html':'<link href="./look.css"><section id="inspector" class="rare-panel" data-scope></section>',
    'look.css':'@import "./tokens.css";\n#inspector.rare-panel[data-scope] { color: red; }',
    'guide.md':'# Overview\ntext\n### Tracing', 'cfg.json':'{"mode":"quiet","levels":[1,2]}', 'raw.log':'first line\n\nlast line'})
  const html=await outlineFile(ctx,'panel.html'),css=await outlineFile(ctx,'look.css')
  for(const a of [html,css])for(const hook of ['#inspector','.rare-panel','data-scope'])assert(a.uiHooks.includes(hook),hook)
  assert(html.runtimeImports.includes('./look.css'));assert(css.runtimeImports.includes('./tokens.css'))
  assert(html.entries.some(e=>e.kind==='id'));assert(css.entries.some(e=>e.kind==='selector'))
  const md=await outlineFile(ctx,'guide.md')
  assert.deepEqual(md.entries.filter(e=>e.kind==='heading').map(e=>e.line),[1,3])
  const config=await outlineFile(ctx,'cfg.json')
  assert.match(renderOutline(config),/mode/);assert.match(renderOutline(config),/levels/)
  const plain=await outlineFile(ctx,'raw.log')
  assert.equal(plain.lineCount,3);assert(plain.entries.length>=1)
})

test('content-addressed L1 reuses equal bytes and refreshes a same-size uncommitted edit',async t=>{
  const {ctx,cwd,write}=workspace(t,{'x.ts':'export function first() {}'})
  const a=await outlineFile(ctx,'x.ts'), file=join(cwd,'x.ts'), date=statSync(file).mtime
  assert.strictEqual(await outlineFile(ctx,'x.ts'),a)
  write('x.ts','export function other() {}');utimesSync(file,date,date)
  const b=await outlineFile(ctx,'x.ts')
  assert.notEqual(a.sha256,b.sha256);assert.match(renderOutline(b),/other/u)
})

test('files larger than 1 MiB hash all original bytes, parse only the prefix and reject a late NUL',async t=>{
  const {ctx,write}=workspace(t),prefix=Buffer.alloc(1024*1024,32)
  Buffer.from('export function visible() {}\n').copy(prefix)
  const make=last=>Buffer.concat([prefix,Buffer.from('\nexport function '+last+'() {}\n')])
  const first=make('largeTailOne');write('large.ts',first)
  const a=await outlineFile(ctx,'large.ts')
  assert.equal(a.sha256,sha(first));assert.equal(a.bytes,first.length);assert(a.truncated)
  assert.match(renderOutline(a),/truncated/iu);assert.doesNotMatch(renderOutline(a),/largeTailOne/u)
  await assert.rejects(projectMap(ctx,{seeds:['large.ts']}),/1 MiB.*hippo_outline/u)
  const changed=make('largeTailTwo');write('large.ts',changed)
  assert.equal((await outlineFile(ctx,'large.ts')).sha256,sha(changed))
  write('large.ts',Buffer.concat([changed,Buffer.from([0])]))
  await assert.rejects(outlineFile(ctx,'large.ts'),/binary/iu)
})

test('local paths, binary files, links, trust and window cancellation gate navigation',async t=>{
  const {ctx,root,cwd,write,denied,control}=workspace(t,{'local.ts':'export const local = 1','bin.txt':Buffer.from([65,0,66])})
  writeFileSync(join(root,'outside.ts'),'outside')
  for(const name of ['../outside.ts',join(cwd,'local.ts'),'folder/../local.ts']){
    assert.equal(peerFileAllowed(cwd,'hippo_outline',{path:name}),false)
    assert.equal(peerFileAllowed(cwd,'hippo_project_map',{seeds:['local.ts',name]}),false)
    await assert.rejects(outlineFile(ctx,name))
  }
  await assert.rejects(outlineFile(ctx,'bin.txt'),/binary/iu)
  const folder=join(root,'other-folder');mkdirSync(folder);writeFileSync(join(folder,'outside.ts'),'outside')
  symlinkSync(folder,join(cwd,'linked'),process.platform==='win32'?'junction':'dir')
  await assert.rejects(outlineFile(ctx,'linked/outside.ts'))
  write('pair.ts','text');linkSync(join(cwd,'pair.ts'),join(cwd,'alias.ts'))
  await assert.rejects(outlineFile(ctx,'alias.ts'));await assert.rejects(outlineFile(ctx,'pair.ts'))
  denied.add('local.ts')
  await assert.rejects(outlineFile(ctx,'local.ts'),{code:'TRUST_DENIED'})
  await assert.rejects(map(ctx,'local.ts'),{code:'TRUST_DENIED'})
  denied.clear();control.abort()
  await assert.rejects(outlineFile(ctx,'local.ts'));await assert.rejects(map(ctx,'local.ts'))
})

test('cancelling a cold project scan releases all open file and directory handles',async t=>{
  const e=workspace(t),padding='a'.repeat(9000),reason=new Error('window cancelled during source I/O')
  for(let i=0;i<210;i++)e.write('source-'+i+'.ts','export const code = '+i+'; // '+padding)
  let largeBatches=0,scheduled=false
  const ctx={...e.ctx,allowedBatch(paths){
    if(paths.length>=128)largeBatches++
    return new Set(paths)
  },guard(){
    if(largeBatches>=2&&!scheduled){scheduled=true;setImmediate(()=>e.control.abort(reason))}
    e.control.signal.throwIfAborted()
  }}
  await assert.rejects(projectMap(ctx,{seeds:['source-0.ts']}),error=>error===reason)
  assert(scheduled)
  const renamed=join(e.root,'released')
  renameSync(e.cwd,renamed)
  renameSync(renamed,e.cwd)
})

test('L2 weights runtime above pure types and keeps dependency tests on a second hop',async t=>{
  const files={'seed.ts':"import './run';\nimport type { Config } from './types';",
    'run.ts':'export function invokeRow() {}','types.ts':'export interface Config {}',
    'other.test.mjs':"import './run.ts';\ninvokeRow()"}
  const {ctx}=workspace(t,files), graph=await edges(ctx,Object.keys(files))
  assert(graph.get('seed.ts').get('run.ts').imports>0)
  const type=graph.get('seed.ts').get('types.ts')
  assert(type.typeImports>0);assert(!type.imports)
  const result=await map(ctx,'seed.ts')
  assert(result.tierA.indexOf('run.ts')>=0);assert(result.tierA.indexOf('run.ts')<result.tierA.indexOf('types.ts'))
  assert(result.unitTests.includes('other.test.mjs'))
  assert.deepEqual((await projectMap(ctx,{seeds:['seed.ts'],include_tests:false})).unitTests,[])
})

test('rare UI hooks and rare symbol ownership form edges, common hooks do not',async t=>{
  const files={'source.js':"document.getElementById('rare-ledger');","wire.html":'<b id="rare-ledger"></b>',
    'common.js':"el.classList.add('popular-swatch')",'abc.ts':'export function veryRareCallback() {}','def.ts':'veryRareCallback();'}
  for(let i=0;i<6;i++)files['p'+i+'.css']='.popular-swatch { color: blue }'
  const {ctx}=workspace(t,files),g=await edges(ctx,Object.keys(files))
  assert(g.get('source.js').get('wire.html').uiHooks>0)
  assert(!g.get('common.js')?.get('p3.css')?.uiHooks)
  assert(g.get('abc.ts').get('def.ts').symbols>0)
})

test('a super-hub is visible on Hop 1 but cannot introduce its unrelated neighbors on Hop 2',async t=>{
  const files={'start.ts':"import './bridge';",'bridge.ts':'','tail.ts':'export const distal = 1;'}
  for(let i=0;i<30;i++){files['bridge.ts']+="import './leaf"+i+"';\n";files['leaf'+i+'.ts']='export default '+i}
  files['bridge.ts']+="import './tail';"
  const {ctx}=workspace(t,files), result=await map(ctx,'start.ts')
  assert(result.tierA.includes('bridge.ts'));assert(![...result.tierA,...result.tierB].includes('tail.ts'))
})

test('co-change ignores bulk commits, decays with age, and disappears gracefully outside Git',async t=>{
  const now=Math.floor(Date.now()/1000),names=Array.from({length:13},(_,i)=>'n'+i+'.ts')
  assert.equal(coChangeWeight(now,1,now),0);assert.equal(coChangeWeight(now,13,now),0)
  assert(coChangeWeight(now,2,now)>coChangeWeight(now-86400*14,2,now))
  const records=parseCoChanges(['__COMMIT__ '+now,'',...names,'','__COMMIT__ '+(now-99),'','a.ts','b.ts',''].join('\n'))
  assert(!records.some(r=>r.files.length>12));assert(records.some(r=>r.files.includes('b.ts')))
  const {ctx,cwd,write}=workspace(t,{'a.ts':'export default 1','b.ts':'export default 2'})
  assert(!(await map(ctx,'a.ts')).text.includes('co-changed(weak)'))
  const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@local.invalid','-c','commit.gpgsign=false',...args],{cwd,stdio:'pipe'})
  git('init','--quiet');git('add','a.ts','b.ts');git('commit','--quiet','-m','pair')
  assert.match((await map(ctx,'a.ts')).text,/co-changed\(weak\)/u)
  for(const n of names)write(n,'export default 42')
  git('add','--all');git('commit','--quiet','-m','bulk')
  assert(!(await map(ctx,'n0.ts')).text.includes('co-changed(weak)'))
  git('commit','--quiet','--allow-empty','-m','new history key')
  git('config','--local','include.path','optional-settings.gitconfig')
  assert(!(await map(ctx,'a.ts')).text.includes('co-changed(weak)'))
})

test('slow local Git history is killed at 1500 ms and returns the static map',async t=>{
  const {ctx,cwd,write}=workspace(t,{'entry.ts':"import './before';",'before.ts':'export default 1','linked.ts':'export default 2'})
  const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@local.invalid','-c','commit.gpgsign=false',...args],{cwd,stdio:'pipe'})
  git('init','--quiet');git('add','--all');git('commit','--quiet','-m','fixture')
  const original=children.execFile
  let timeout,terminated=false
  const mock=t.mock.method(children,'execFile',(file,args,options,callback)=>{
    if(file!=='git')return original(file,args,options,callback)
    timeout=options.timeout
    return original(process.execPath,['-e','setTimeout(()=>{},15000)'],options,(error,stdout,stderr)=>{
      terminated=Boolean(error?.killed)
      const initial=statSync(join(cwd,'entry.ts'))
      write('entry.ts',"import './linked';")
      utimesSync(join(cwd,'entry.ts'),initial.atime,initial.mtime)
      callback(error,stdout,stderr)
    })
  })
  syncBuiltinESMExports()
  try{
    const result=await map(ctx,'entry.ts')
    assert(result.tierA.includes('linked.ts'));assert(!result.tierA.includes('before.ts'));assert(!result.text.includes('co-changed(weak)'))
    assert.equal(timeout,1500);assert(terminated)
  }finally{mock.mock.restore();syncBuiltinESMExports()}
})

test('cross-layer caps and scoped opt-ins preserve source, tests and acceptance buckets',async t=>{
  const files={'main.ts':'','action.ts':'export default 0;','guide.md':'# Guide','execution-acceptance/demo.js':'export default 1;'}
  for(let i=0;i<10;i++){const n='s'+i+'.css';files[n]='.one'+i+' {color:red}';files['main.ts']+="import './"+n+"';\n"}
  files['main.ts']+="import './action';\nimport './guide.md';\nimport './execution-acceptance/demo.js';"
  for(let i=0;i<6;i++)files['check'+i+'.test.js']="import './main.ts'"
  const {ctx}=workspace(t,files),result=await map(ctx,'main.ts'),src=[...result.tierA,...result.tierB]
  assert(src.includes('action.ts'));assert(src.filter(n=>/\.(css|html)$/u.test(n)).length<=3)
  assert(src.length<=13);assert.equal(result.unitTests.length,4)
  assert(!src.some(n=>n.endsWith('.md')||n.includes('execution-acceptance')))
  for(const n of ['guide.md','execution-acceptance/demo.js'])assert(!(result.text.includes(n)),n)
  const explicit=await projectMap(ctx,{seeds:['main.ts'],include_acceptance:true})
  assert(explicit.text.includes('execution-acceptance/demo.js'))
  assert(explicit.text.includes('guide.md'))
})

test('dirty L2 content, including same-size rewritten imports with restored timestamps, rekeys static edges',async t=>{
  const {ctx,cwd,write}=workspace(t,{'entry.ts':"import './aaa';",'aaa.ts':'export default 1','bbb.ts':'export default 2'})
  assert((await map(ctx,'entry.ts')).tierA.includes('aaa.ts'))
  const f=join(cwd,'entry.ts'),date=statSync(f).mtime
  write('entry.ts',"import './bbb';");utimesSync(f,date,date)
  const refreshed=await map(ctx,'entry.ts')
  assert(refreshed.tierA.includes('bbb.ts'));assert(!refreshed.tierA.includes('aaa.ts'))
  unlinkSync(join(cwd,'bbb.ts'));assert(!(await map(ctx,'entry.ts')).tierA.includes('bbb.ts'))
})

test('repeated editor saves through a still-open handle cannot reuse an old map',async t=>{
  const {ctx,cwd}=workspace(t,{'main.ts':"import './one';",'one.ts':'export default 1','two.ts':'export default 2'})
  assert((await map(ctx,'main.ts')).tierA.includes('one.ts'))
  const path=join(cwd,'main.ts'),time=statSync(path).mtime,fd=openSync(path,'r+')
  try{
    for(const [next,prior] of [['two','one'],['one','two'],['two','one']]){
      const data=Buffer.from("import './"+next+"';")
      assert.equal(writeSync(fd,data,0,data.length,0),data.length)
      futimesSync(fd,time,time)
      const current=await map(ctx,'main.ts')
      assert(current.tierA.includes(next+'.ts'));assert(!current.tierA.includes(prior+'.ts'))
    }
  }finally{closeSync(fd)}
  assert((await map(ctx,'main.ts')).tierA.includes('two.ts'))
  if(process.platform==='win32'){
    const ffi=await import('koffi').then(m=>m.default,error=>{
      if(!['MODULE_NOT_FOUND','ERR_MODULE_NOT_FOUND'].includes(error.code))throw error
    })
    if(ffi){
      const kernel=ffi.load('kernel32.dll')
      const open=kernel.func('intptr_t CreateFileW(str16,uint32_t,uint32_t,void*,uint32_t,uint32_t,intptr_t)')
      const make=kernel.func('intptr_t CreateFileMappingW(intptr_t,void*,uint32_t,uint32_t,uint32_t,str16)')
      const view=kernel.func('void *MapViewOfFile(intptr_t,uint32_t,uint32_t,uint32_t,size_t)')
      const unmap=kernel.func('int UnmapViewOfFile(void*)'),close=kernel.func('int CloseHandle(intptr_t)')
      const file=open(toNamespacedPath(path),0xc0000000,7,null,3,0x80,0)
      assert.notEqual(file,-1)
      let section=0,mapping=null
      try{
        section=make(file,null,4,0,0,null);assert(section)
        mapping=view(section,2,0,0,0);assert(mapping)
        const bytes=Buffer.from(ffi.view(mapping,statSync(path).size))
        for(const [next,prior] of [['one','two'],['two','one'],['one','two']]){
          bytes.write("import './"+next+"';")
          const current=await map(ctx,'main.ts')
          assert(current.tierA.includes(next+'.ts'));assert(!current.tierA.includes(prior+'.ts'))
        }
      }finally{
        if(mapping)unmap(mapping)
        if(section)close(section)
        close(file)
      }
      assert((await map(ctx,'main.ts')).tierA.includes('one.ts'))
    }
  }
})

test('a hot map rechecks file type and content when a previously excluded candidate becomes readable',async t=>{
  const e=workspace(t,{'main.ts':"import './helper';",'helper.ts':Buffer.from([97,0,99])})
  const file=join(e.cwd,'helper.ts'),time=statSync(file).mtime
  assert(!(await map(e.ctx,'main.ts')).tierA.includes('helper.ts'))
  e.write('helper.ts','abc');utimesSync(file,time,time)
  assert((await map(e.ctx,'main.ts')).tierA.includes('helper.ts'))
  const alias=join(e.root,'helper-link');linkSync(file,alias)
  assert(!(await map(e.ctx,'main.ts')).tierA.includes('helper.ts'))
  unlinkSync(alias)
  assert((await map(e.ctx,'main.ts')).tierA.includes('helper.ts'))
})

test('a warmed project rechecks its names, permissions and bytes before reusing an editable result',async t=>{
  const e=workspace(t,{'entry.ts':"import './one';",'one.ts':'export default 1','two.ts':'export default 2'})
  for(let i=0;i<155;i++)e.write('sub/f-'+i+'.ts','export const member'+i+' = '+i)
  const first=await map(e.ctx,'entry.ts')
  assert(first.tierA.includes('one.ts'))
  first.tierA.length=0;first.seeds.push('changed-by-caller')
  const hot=await map(e.ctx,'entry.ts')
  assert(hot.tierA.includes('one.ts'));assert.deepEqual(hot.seeds,['entry.ts'])
  const file=join(e.cwd,'entry.ts'),time=statSync(file).mtime,fd=openSync(file,'r+')
  try {
    const edit=Buffer.from("import './two';")
    writeSync(fd,edit,0,edit.length,0);futimesSync(fd,time,time)
    const mapped=await map(e.ctx,'entry.ts')
    assert(mapped.tierA.includes('two.ts'));assert(!mapped.tierA.includes('one.ts'))
  } finally { closeSync(fd) }
  const link=join(e.root,'outside-link')
  linkSync(join(e.cwd,'two.ts'),link)
  assert(!(await map(e.ctx,'entry.ts')).tierA.includes('two.ts'))
  unlinkSync(link)
  assert((await map(e.ctx,'entry.ts')).tierA.includes('two.ts'))
  e.denied.add('two.ts')
  const query='unrelated-private-query-string'
  for(let i=0;i<2;i++){
    const redacted=await projectMap(e.ctx,{seeds:['entry.ts'],query_terms:[query]})
    assert(!JSON.stringify(redacted).includes('two.ts'));assert(!JSON.stringify(redacted).includes(query))
  }
  e.denied.clear()
  renameSync(join(e.cwd,'sub'),join(e.cwd,'renamed'))
  unlinkSync(join(e.cwd,'two.ts'));e.write('two.ts','export default 3')
  assert((await map(e.ctx,'entry.ts')).tierA.includes('two.ts'))
  e.write('entry.ts',"import './renamed/f-0';")
  assert((await map(e.ctx,'entry.ts')).tierA.includes('renamed/f-0.ts'))
  renameSync(join(e.cwd,'renamed'),join(e.cwd,'ordinary'))
  const outside=join(e.root,'outside');mkdirSync(outside);writeFileSync(join(outside,'f-0.ts'),'export const outsideOnly = true')
  symlinkSync(outside,join(e.cwd,'renamed'),process.platform==='win32'?'junction':'dir')
  const redirected=await map(e.ctx,'entry.ts')
  assert(!redirected.tierA.includes('renamed/f-0.ts'));assert(!redirected.text.includes('outsideOnly'))
})

test('per-file filtering removes denied candidates and path-bearing seed excerpts even after a cache hit',async t=>{
  const files={'root.ts':"import './hidden-module';\nexport { restricted } from './hidden-module';\nimport './visible';",
    'hidden-module.ts':'export function restricted() {}','visible.ts':'export default 4'}
  const {ctx,denied}=workspace(t,files)
  assert((await map(ctx,'root.ts')).tierA.includes('hidden-module.ts'))
  denied.add('hidden-module.ts')
  const result=await map(ctx,'root.ts')
  assert(!JSON.stringify(result).includes('hidden-module'));assert(result.tierA.includes('visible.ts'))
  await assert.rejects(map(ctx,'hidden-module.ts'),{code:'TRUST_DENIED'})
})

test('no secret literals leave a navigation tool and UTF-8 output stays within the strict byte ceilings',async t=>{
  const files={}, secret='sk-'+('x'.repeat(24))
  for(let i=0;i<5;i++){
    const name='long-file-'+i+'.ts'
    files[name]=Array.from({length:30},(_,n)=>'export function route'+i+'_'+n+'(输入参数用于验证多字节预算的截断长度: string) { return 输入参数用于验证多字节预算的截断长度 }').join('\n')
    for(let n=0;n<12;n++){const p='related-'+n+'.ts';files[name]+="\nimport './"+p+"';";files[p]='export default '+n}
  }
  files['sensitive.ts']="export const sample = '"+secret+"';\nexport function okay() {}"
  const {ctx}=workspace(t,files), names=Object.keys(files).filter(s=>s.startsWith('long-file'))
  const a=await outlineFile(ctx,names[0]),outline=renderOutline(a,24)
  assert(size(outline)<=1800);assert.equal(a.entries.length,24)
  assert(outline.includes('route0_0'));assert(outline.split('\n').filter(l=>l.startsWith('- L')).length<24)
  for(const e of a.entries)assert([...e.signature].length<=96)
  const result=await projectMap(ctx,{seeds:names,query_terms:['related']})
  assert.equal(result.bytes,size(result.text));assert(result.bytes<=3400);assert(result.tierA.length<=11)
  t.diagnostic(JSON.stringify({outlineUtf8Bytes:size(outline),mapUtf8Bytes:result.bytes}))
  try {assert(!renderOutline(await outlineFile(ctx,'sensitive.ts')).includes(secret))} catch(error){assert.match(error.message,/protected|secret|sensitive|敏感/iu)}
  assert(!(await projectMap(ctx,{seeds:names})).text.includes(secret))
})

test('empty seeds, missing files, excessive counts and malformed query terms are rejected',async t=>{
  const {ctx}=workspace(t,{'src.ts':'export default 1'})
  for(const seeds of [[],['missing.ts']])await assert.rejects(projectMap(ctx,{seeds}),/glob|list/iu)
  for(const args of [{seeds:Array(6).fill('src.ts')},{seeds:['src.ts'],query_terms:['ab']},{seeds:['src.ts'],query_terms:Array(9).fill('domain')},{seeds:['src.ts'],query_terms:['a'.repeat(65)]}])await assert.rejects(projectMap(ctx,args))
})

function registeredHost(t,e,surface={},database=':memory:') {
  const store=new Store(database,100,'h1','h2','h3')
  e.release.push(()=>store.close())
  const compose={native:true,toolBinding:'h3',prompt:'Review the code',modelId:'local:fixture',modelLabel:'Offline',project:e.cwd,parentId:null,...surface}
  const row=store.submit(composerAgentId,'Navigation',[],randomUUID(),20,[],compose)
  const window=randomUUID(),task=store.update(row.id,{state:'working',childId:window},'fixture.window','offline')
  const owner={current:()=>true},home=join(e.root,'home')
  const tools=new ProjectTools(store,{}, {},task.id,e.cwd,home,window,'main',owner,e.control.signal,16384)
  let boundary,bodyMs
  const defs=new Map(),agent={session:{id:window,snapshotEvents:()=>[]}}
  const scope={get(){},on(){},tools:{get:name=>defs.get(name),register:def=>defs.set(def.name,def),bindOperations(_agent,value){boundary=value}}}
  tools.install(scope,false);tools.bind(scope,agent,1)
  const invoke=async(name,args,callId=randomUUID())=>{
    const def=defs.get(name),exec={name,arguments:args,agent,callId,rootCallId:callId,token:Symbol(),signal:e.control.signal}
    const lease=boundary.prepare(exec,def,'hippo')
    lease.policy('allow')
    let failure
    try {
      const reused=lease.admit(def)
      if(reused)return reused.result.value
      lease.beforeBody(def)
      const started=performance.now(),value=await def.execute(args,exec)
      bodyMs=performance.now()-started
      const result={isError:false,value,content:def.output.render(args,value)}
      lease.returned(result);lease.beforePost(result);lease.finish(result)
      return value
    }catch(err){failure=err}
    const result={isError:true,error:{message:failure.message,info:{name:failure.name,code:failure.code}},content:[{type:'text',text:failure.message}]}
    lease.bodyFailed(failure);lease.beforePost(result);lease.finish(result)
    throw failure
  }
  return {store,tools,defs,task,scope,invoke,owner,get bodyMs(){return bodyMs}}
}

test('registered H3 tools journal independent read-only capabilities and cannot satisfy source or repair gates',async t=>{
  const e=workspace(t,{'entry.ts':"import './next';\nexport function main() {}",'next.ts':'export const next = 2'}),h=registeredHost(t,e)
  for(const [name,args] of [['hippo_outline',{path:'entry.ts'}],['hippo_project_map',{seeds:['entry.ts']}]]) {
    assert(h.defs.get(name).isConcurrencySafe(args));assert(readOnlyJob(name))
  }
  await h.invoke('hippo_outline',{path:'./entry.ts'})
  await h.invoke('hippo_project_map',{seeds:['next.ts','entry.ts']})
  const rt=h.store.task(h.task.id).runtime,ops=rt.toolOperations
  assert.deepEqual(ops.map(o=>[o.capability,o.effect,o.phase,o.target]),[
    ['hippo_outline','read-only','CONFIRMED','entry.ts'],['hippo_project_map','read-only','CONFIRMED','["entry.ts","next.ts"]']])
  assert(ops.every(op=>!op.fileDigest));assert(rt.jobs.every(j=>readOnlyJob(j.name)))
  await assert.rejects(h.invoke('hippo_evidence',{ref:'file:entry.ts'}),{code:'HANDOFF_SOURCE'})
  assert.throws(()=>h.tools.handoffFile('entry.ts'),{code:'HANDOFF_SOURCE'})
  h.store.change(h.task.id,'fixture.repair','repair',r=>{r.loop={contract:{goal:r.goal,firstInput:0,artifacts:[],preserved:{},editPaths:[],mayRepairCode:true,test:'*'},iteration:2,continuations:1,generation:1}})
  const edit={name:'edit',callId:randomUUID(),arguments:{file_path:'entry.ts'}}
  assert.equal(h.tools.authorize(h.scope,edit,{kind:'allow'}).kind,'deny')
  h.store.change(h.task.id,'fixture.read','confirmed native read',r=>{r.jobs.push({id:randomUUID(),actor:'main',window:h.task.childId,goal:r.goal,name:'read',path:'entry.ts',status:'succeeded',start:new Date().toISOString()})})
  assert.equal(h.tools.authorize(h.scope,edit,{kind:'allow'}).kind,'allow')
})

test('registered map checks root and seed trust, silently prunes denied children and revalidates a replay',async t=>{
  const e=workspace(t,{'public.ts':"import './private-area';",'private-area.ts':'export default 9'})
  const h=registeredHost(t,e), key=randomUUID(),name='hippo_project_map'
  assert.match(await h.invoke(name,{seeds:['public.ts']},key),/private-area/u)
  const deny=path=>h.store.trust.save({category:'file',action:'read',risk:'read',path,allowed:false})
  deny('private-area.ts')
  assert.doesNotMatch(await h.invoke(name,{seeds:['public.ts']}),/private-area/u)
  await assert.rejects(h.invoke(name,{seeds:['private-area.ts']}),{code:'TRUST_DENIED'})
  await assert.rejects(h.invoke('hippo_outline',{path:'private-area.ts'}),{code:'TRUST_DENIED'})
  await assert.rejects(h.invoke(name,{seeds:['public.ts']},key),{code:'TOOL_PIN_RECHECK'})
  assert.throws(()=>checkRegisteredToolTrust(h.store,e.cwd,name,'third-party-tool',{seeds:['public.ts']}),{code:'TOOL_CHANGED'})
  deny('')
  await assert.rejects(h.invoke(name,{seeds:['public.ts']}),{code:'TRUST_DENIED'})
})

test('a live navigation pass observes same-connection revocation, external revocation, expiry and goal replacement',async t=>{
  const e=workspace(t,{'local.ts':'text'}),db=join(e.root,'policy.sqlite'),h=registeredHost(t,e,{},db)
  const second=new DatabaseSync(db),other=new WorkspaceTrust(second,'legacy')
  e.release.push(()=>second.close())
  const policy={category:'file',action:'read',risk:'read'}
  await h.tools.navigate(e.control.signal,async ctx=>{
    assert(ctx.allowed('local.ts'))
    const denied=h.store.trust.save({...policy,path:'local.ts',allowed:false})
    assert(!ctx.allowed('local.ts'))
    h.store.trust.save({...policy,path:'local.ts',allowed:true,revision:denied.revision})
    assert(ctx.allowed('local.ts'))
    other.save({...policy,path:'remote.ts',allowed:false})
    assert(!ctx.allowed('remote.ts'))
    assert(ctx.allowed('third.ts'))
    assert.deepEqual([...ctx.allowedBatch(['third.ts','remote.ts'])],['third.ts'])
    other.save({...policy,path:'third.ts',allowed:false})
    assert(!ctx.allowed('third.ts'))
    assert.equal(ctx.allowedBatch(['third.ts','remote.ts']).size,0)
    const now=Date.now()
    t.mock.method(Date,'now',()=>now)
    other.save({...policy,path:'short.ts',allowed:true,expires:now+200})
    assert(ctx.allowed('short.ts'))
    Date.now.mock.mockImplementation(()=>now+201)
    assert.equal(ctx.allowedBatch(['short.ts']).size,0)
    assert(!ctx.allowed('short.ts'))
    Date.now.mock.restore()
  })
  await assert.rejects(h.tools.navigate(e.control.signal,async ctx=>{
    ctx.guard()
    h.store.change(h.task.id,'goal.changed','new goal',rt=>{rt.goal++})
    ctx.guard()
  }),{code:'WINDOW_RETIRED'})
  await assert.rejects(h.tools.navigate(e.control.signal,async ctx=>{
    ctx.guard();h.owner.current=()=>false
    await new Promise(done=>setImmediate(done))
    ctx.guard()
  }),{code:'WINDOW_RETIRED'})
})

test('chat and handoff-only omit navigation, workers retain their own allowed surface',t=>{
  const e=workspace(t)
  for(const composition of [{surface:'chat'},{handoffReadOnly:true}]){
    const h=registeredHost(t,e,composition)
    assert(!h.defs.has('hippo_outline'));assert(!h.defs.has('hippo_project_map'))
  }
  const h=registeredHost(t,e), names=[]
  new ProjectTools(h.store,{}, {},h.task.id,e.cwd,e.root,randomUUID(),'worker-1',{current:()=>true},e.control.signal,16384)
    .install({get(){},on(){},tools:{register:d=>names.push(d.name)}},false)
  assert(names.includes('hippo_outline'));assert(names.includes('hippo_project_map'))
})

test('synchronous retirement before invoking a registered projection aborts without a read',async t=>{
  const e=workspace(t,{'visible.ts':'export default 1'}),h=registeredHost(t,e)
  h.owner.current=()=>false
  await assert.rejects(h.defs.get('hippo_outline').execute({path:'visible.ts'},{signal:e.control.signal}),{code:'WINDOW_RETIRED'})
  await assert.rejects(h.defs.get('hippo_project_map').execute({seeds:['visible.ts']},{signal:e.control.signal}),{code:'WINDOW_RETIRED'})
})

test('300-file project map meets cold and hot wall-time budgets on the same invocation path',async t=>{
  const e=workspace(t)
  for(let i=0;i<300;i++){
    const next=(i+1)%300
    e.write('unit-'+i+'.ts',["import { compute"+next+" } from './unit-"+next+"';",
      "export interface Input"+i+" { value: number }",
      "export function compute"+i+"(row: Input"+i+") { return row.value + "+i+" }"].join('\n'))
  }
  const seed=['unit-0.ts'],started=performance.now(),cold=await projectMap(e.ctx,{seeds:seed}),coldMs=performance.now()-started
  const timings=[]
  for(let i=0;i<5;i++){
    const start=performance.now(),hot=await projectMap(e.ctx,{seeds:seed})
    timings.push(performance.now()-start)
    assert.deepEqual(hot,cold)
  }
  t.diagnostic(JSON.stringify({files:300,coldMs,firstHotMs:timings[0],hotMs:timings,bytes:cold.bytes}))
  assert(coldMs<500,'cold project map '+coldMs.toFixed(2)+' ms')
  assert(timings[0]<20,'first hot project map '+timings[0].toFixed(2)+' ms')
})

test('registered project map measures permission checks and complete H3 receipts on 300 files',async t=>{
  const e=workspace(t)
  for(let i=0;i<300;i++)e.write('section-'+i+'.js',[
    "import './section-"+((i+1)%300)+".js';",
    'export function resolveSection'+i+'(record) { return record.id + '+i+' }',
  ].join('\n'))
  const host=registeredHost(t,e),samples=[],body=[]
  for(let i=0;i<5;i++){
    const start=performance.now()
    const result=await host.invoke('hippo_project_map',{seeds:['section-0.js']})
    samples.push(performance.now()-start);body.push(host.bodyMs)
    assert.match(result,/section-1\.js/u)
  }
  t.diagnostic(JSON.stringify({registeredFiles:300,H3TotalMs:samples,toolBodyMs:body}))
  assert(samples[0]<500);assert(body[1]<20,'first registered hot tool body '+body[1].toFixed(2)+' ms')
  assert(samples[1]<50,'first hot H3 invocation including durable receipt '+samples[1].toFixed(2)+' ms')
  const operations=host.store.task(host.task.id).runtime.toolOperations
  assert.equal(operations.length,samples.length)
  assert(operations.every(op=>op.phase==='CONFIRMED'&&op.receiptDigest))
})

test('BM25 can surface an explicit rare domain term beside graph evidence',async t=>{
  const files={'origin.ts':"import './neighbor';",'neighbor.ts':'export default 7','zebracode.ts':'export function zebracode() {}'}
  for(let i=0;i<32;i++)files['item-'+i+'.ts']='export default '+i
  const {ctx}=workspace(t,files)
  assert(!(await map(ctx,'origin.ts')).tierA.includes('zebracode.ts'))
  const result=await projectMap(ctx,{seeds:['origin.ts'],query_terms:['zebracode']})
  assert([...result.tierA,...result.tierB].includes('zebracode.ts'))
  assert(result.tierA.includes('neighbor.ts'))
})

test('bounded traversal prioritizes a seed subtree and reports a partial index',async t=>{
  const {ctx,write}=workspace(t,{'z/entry.ts':"import './near';",'z/near.ts':'export const near = true;'})
  for(let i=0;i<3001;i++)write('a/f'+String(i).padStart(4,'0')+'.ts','export default '+i)
  const result=await map(ctx,'z/entry.ts')
  assert(result.tierA.includes('z/near.ts'));assert.match(result.text,/partial index/iu)
})

test('static edge construction remains bounded on 300 and 1500 distinct source files',t=>{
  function graphFixture(count){
    const files=new Map()
    for(let i=0;i<count;i++){
      const path='module'+i+'.ts',next=(i+1)%count
      files.set(path,{path,sha256:sha(path),lineCount:3,bytes:100,entries:[],runtimeImports:['./module'+next],
        typeImports:[],definedSymbols:['route'+i],referencedTokens:new Set(['route'+next]),uiHooks:[],
        lexicalTokens:new Set(['stem:module','route'+i]),truncated:false})
    }
    return files
  }
  for(const [count,limit] of [[300,40],[1500,180]]){
    const files=graphFixture(count),start=performance.now(),graph=buildStaticGraph(files),ms=performance.now()-start
    assert(graph.edges.get('module0.ts').get('module1.ts').imports>0)
    t.diagnostic(JSON.stringify({staticFiles:count,elapsedMs:ms}))
    assert(ms<limit,count+'-file static graph '+ms.toFixed(2)+' ms')
  }
})

test('credential name suffixes and URI user information keep their word boundaries',()=>{
  const value='fixture'+'Value'
  for(const input of ['serviceAccess_Key = '+value,'prefix-paſſword: '+value,'API_KEY='+value,
    'authorization: Bearer '+value,'prefix-token = '+value,'custom+scheme://name:'+value+'@host',
    'sk-'+'x'.repeat(20)])assert.equal(hasSecrets(input),true,input)
  for(const input of ['preauthorization: '+value,'https://example.test/@name','1://name:'+value+'@host',
    'token: process.env.VALUE','password: null','service-password = $VALUE','short-token: abc'])assert.equal(hasSecrets(input),false,input)
})
