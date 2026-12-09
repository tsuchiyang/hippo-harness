import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {WorkspaceTrust} from './workspace-trust.ts'
import {WorkspaceCatalog} from './workspace-catalog.ts'
import {ComposerInputs} from './composer-input.ts'
import {MarkdownConversations} from './markdown-handoffs.ts'
import {exportArtifact,listArtifacts,resolveArtifact} from './artifact-center.ts'
import {readFileStreamVerbatim,saveFileVerbatim} from '../../../../../packages/attachment/attachment-local/src/file-store.ts'

test('Auto selects a shared Git history only from a usable, clean committed root and keeps its decision on retry',t=>{
  const dir=mkdtempSync(join(tmpdir(),'hippo-auto-project-')),home=join(dir,'home'),project=join(dir,'project')
  mkdirSync(home);mkdirSync(project)
  const catalog=new WorkspaceCatalog(home,Buffer.alloc(32));t.after(()=>{catalog.close();rmSync(dir,{recursive:true,force:true,maxRetries:2})})
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=NUL','-c','user.name=Hippo Test','-c','user.email=offline@invalid','-C',project,...args],{windowsHide:true,stdio:'pipe'})
  const create=requestId=>catalog.create({name:'Review',requestId,creationMode:'auto',project})
  git('init','--quiet');assert.equal(create('unborn').strategy,'draft')
  writeFileSync(join(project,'readme.md'),'Reviewed\n');git('add','readme.md');git('commit','--quiet','-m','fixture')
  assert.equal(create('committed').strategy,'worktree')
  writeFileSync(join(project,'readme.md'),'Local edit\n')
  assert.equal(create('modified').strategy,'draft')
  assert.equal(create('committed').strategy,'worktree')
})

test('workspace revocation and expiration fence cached and broad reads without disabling unrelated work',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close())
  const policy=new WorkspaceTrust(db,'local'),input={category:'file',action:'read',risk:'read',path:'draft/old',allowed:true,revision:0}
  const grant=policy.save(input)
  assert.equal(policy.assert({...input,path:'draft/old/report.md'}).rule,grant.id)
  policy.revoke({id:grant.id,revision:1})
  assert.throws(()=>policy.assert({...input,path:'draft/old/report.md'}),/权限/)
  assert.throws(()=>policy.assert({...input,path:'draft',tree:true}),/权限/)
  assert.throws(()=>policy.assert({category:'shell',action:'execute',risk:'external'}),/权限/)
  assert.equal(policy.assert({...input,path:'draft/new/file.md'}).allowed,true)
  assert.equal(policy.assert({category:'network',action:'read',risk:'external'}).allowed,true)
  assert.throws(()=>policy.save({...input,revision:1}),/已更新/)
  policy.save({...input,revision:2,expires:Date.now()+40})
  await delay(50)
  assert.equal(new WorkspaceTrust(db,'local').decision(input).reason,'expired')
  assert.throws(()=>policy.assert(input),/expired/)
  assert.deepEqual(policy.list().events.map(e=>e.event),['granted','denied','granted'])
  assert(policy.list().checks.some(c=>c.outcome==='expired'))
  assert.throws(()=>policy.save({...input,path:'../private'}),/相对路径/)
})

test('fixed Blob projections preserve bytes and enforce scope on each lookup, browse, and export',async t=>{
  const home=mkdtempSync(join(tmpdir(),'hippo-artifact-projection-')),root=join(home,'blobs')
  const db=new DatabaseSync(join(home,'workbench.sqlite'))
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true,maxRetries:2})})
  mkdirSync(root)
  const store={snapshot:()=>({tasks:[]}),trust:new WorkspaceTrust(db,'legacy')}
  const inputs=new ComposerInputs({saveFile:b=>saveFileVerbatim(root,b),readFileStream:ref=>readFileStreamVerbatim(root,ref),admitPromptContent:async()=>{}},home)
  const docs=new MarkdownConversations(db,store)
  const bytes=Buffer.from('<h1>Hello</h1>'),sha=createHash('sha256').update(bytes).digest('hex')
  const blob=await inputs.save({name:'page.html',mediaType:'application/octet-stream',bytes})
  const text='# Delivery\nattachment:sha256:'+sha
  const v=await docs.save({requestId:'r1',text,inputs:[blob]},inputs)
  await docs.save({originId:v.originId,artifactId:v.artifactId,baseRevision:1,requestId:'r2',text:text+'\n'},inputs)
  const rows=listArtifacts(store,{},'page.html').items
  assert.equal(rows.length,1);assert.equal(rows[0].relations.length,2)
  assert.deepEqual(rows[0].relations.map(x=>x.revision),[2,1])
  assert.equal((await resolveArtifact(home,store,inputs,rows[0].ref)).preview.kind,'html')
  assert.equal((await exportArtifact(home,store,inputs,rows[0].ref,{})).base64,bytes.toString('base64'))
  await assert.rejects(resolveArtifact(home,store,inputs,rows[0].ref,{taskId:'other'}),/范围/)
  const denied=store.trust.save({category:'artifact',action:'read',risk:'read',path:'page.html',allowed:false,revision:0})
  assert.deepEqual(listArtifacts(store,{},'page.html').items,[])
  await assert.rejects(exportArtifact(home,store,inputs,rows[0].ref,{}),/范围/)
  store.trust.save({...denied,allowed:true})
  assert.equal((await resolveArtifact(home,store,inputs,rows[0].ref)).item.digest,sha)
})
