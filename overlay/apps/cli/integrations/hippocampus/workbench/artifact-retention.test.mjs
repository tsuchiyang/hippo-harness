import assert from 'node:assert/strict'
import {existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {readFileStreamVerbatim,saveFileVerbatim,storedFilePath} from '../../../../../packages/attachment/attachment-local/src/file-store.ts'
import {ComposerInputs} from './composer-input.ts'
import {MarkdownConversations} from './markdown-handoffs.ts'
import {registerVerificationCache,StorageGovernor} from './storage-governor.ts'
import {WorkspaceTrust} from './workspace-trust.ts'

test('full metadata store preserves the published M2A revision through scratch collection and retry',async t=>{
  const home=mkdtempSync(join(tmpdir(),'hippo-cas-'))
  const root=join(home,'dsh','attachments','v1'),db=new DatabaseSync(join(home,'workbench.sqlite'))
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true,maxRetries:3})})
  db.exec('PRAGMA page_size=512')
  const task={id:'owner',state:'blocked',messages:[]}
  const store={snapshot:()=>({tasks:[task]}),trust:new WorkspaceTrust(db,'legacy')}
  const docs=new MarkdownConversations(db,store),inputs=new ComposerInputs({
    saveFile:input=>saveFileVerbatim(root,input),readFileStream:ref=>readFileStreamVerbatim(root,ref)
  })
  const v1=await docs.save({requestId:'external-save',sourceName:'intent.md',text:'# original\n'},inputs)
  const reference={originId:v1.originId,artifactId:v1.artifactId}
  const edit={...reference,baseRevision:1,requestId:'change-2',text:'# changed\n'}
  db.exec("CREATE TABLE diskprobe(bytes BLOB); CREATE TRIGGER exhaust AFTER INSERT ON markdown_versions BEGIN INSERT INTO diskprobe VALUES(zeroblob(65536)); END")
  const {page_count}=db.prepare('PRAGMA page_count').get()
  db.exec('PRAGMA max_page_count='+page_count)
  await assert.rejects(docs.save(edit,inputs),error=>error?.errcode===13)
  assert.equal((await docs.read({...reference,revision:1},inputs)).text,'# original\n')
  assert.equal(db.prepare('SELECT count(*) AS n FROM markdown_versions').get().n,1)
  assert.equal(db.prepare("SELECT count(*) AS n FROM markdown_saves WHERE request='change-2'").get().n,0)
  const stage=join(home,'merge-check-local');mkdirSync(stage)
  writeFileSync(join(stage,'file.txt'),'cached')
  registerVerificationCache(home,stage,task.id,'merge',{'file.txt':'cached'})
  const gc=new StorageGovernor(home,()=>[{id:'profile',path:home,name:'fixture',purpose:'fixture'}],store.snapshot)
  await assert.rejects(gc.dispatch({op:'storage.clean',id:'merge'}),/原任务/)
  assert.ok(existsSync(storedFilePath(root,v1.file)))
  task.state='completed'
  await gc.dispatch({op:'storage.clean',id:'merge'})
  assert.equal((await docs.read({...reference,revision:1},inputs)).text,'# original\n')
  db.exec('PRAGMA max_page_count=4096; DROP TRIGGER exhaust')
  const v2=await docs.save(edit,inputs)
  assert.equal(v2.revision,2)
  assert.equal((await docs.save(edit,inputs)).digest,v2.digest)
  assert.equal(db.prepare('SELECT count(*) AS n FROM markdown_versions').get().n,2)
})

test('only named, authorized file and image inputs are fixed, and upload credentials stay in their workspace',async t=>{
  const home=mkdtempSync(join(tmpdir(),'hippo-input-fixity-')),other=join(home,'other');mkdirSync(other)
  const root=join(home,'dsh','attachments','v1'),db=new DatabaseSync(join(home,'workbench.sqlite'))
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true,maxRetries:3})})
  const pixels=Buffer.from([0,25,85,255]),imageId='sha256:'+createHash('sha256').update(pixels).digest('hex')
  const admitted=[]
  const storage={saveFile:input=>saveFileVerbatim(root,input),readFileStream:ref=>readFileStreamVerbatim(root,ref),
    admitPromptContent:async items=>{admitted.push(items)},
    saveImage:async input=>({attachmentId:imageId,name:input.name,mediaType:'image/png',width:1,height:1,bytes:pixels.length}),
    readImage:async()=>({data:pixels})}
  const inputs=new ComposerInputs(storage,home)
  const reopened=new ComposerInputs(storage,home),foreign=new ComposerInputs(storage,other)
  const bytes=Buffer.from('referenced fixture'),one=await inputs.save({name:'source.txt',mediaType:'application/octet-stream',bytes})
  const two=await inputs.save({name:'other-name.txt',mediaType:'application/octet-stream',bytes})
  const image=await inputs.save({name:'image.png',mediaType:'image/png',bytes:pixels})
  const text='Read attachment:'+one.file.attachmentId+' and attachment:'+image.image.attachmentId
  const chat={id:'chat',compose:{surface:'chat',modelId:'one',reasoningEffort:'high'},messages:[{from:'user',attachments:[one,image]}]}
  const docs=new MarkdownConversations(db,{task:id=>id==='chat'?chat:undefined,snapshot:()=>({tasks:[chat]}),trust:new WorkspaceTrust(db,'legacy')})
  const chatSave=await docs.save({originId:'chat',requestId:'from-conversation',text},inputs)
  assert.deepEqual(chatSave.inputs.map(i=>i.kind),['file','image'])
  assert.deepEqual(admitted[0].map(i=>[i.type,i.encodedBytes]),[['file',undefined],['image',pixels.length]])
  assert.ok(chatSave.inputs.every(i=>!Object.hasOwn(i,'uploadProof')))
  assert.deepEqual((await inputs.transfer(chatSave.inputs[1])).bytes,pixels)
  assert.deepEqual((await docs.save({originId:'chat',requestId:'empty-inputs',text:'No references.'},inputs)).inputs,[])
  await assert.rejects(docs.save({requestId:'outside',text},inputs),/未在此讨论/)
  const {uploadProof,...unsigned}=one
  await assert.rejects(docs.save({requestId:'forged',text,inputs:[unsigned,image]},inputs),/重新选择/)
  await assert.rejects(docs.save({requestId:'wrong-scope',text,inputs:[one,image]},foreign),/重新选择/)
  await assert.rejects(docs.save({requestId:'forged-main',file:unsigned},inputs),/重新选择/)
  const first=await docs.save({requestId:'external',text,inputs:[one,image]},reopened)
  const pick={originId:first.originId,artifactId:first.artifactId}
  const same=await docs.save({...pick,baseRevision:1,requestId:'same',text},inputs)
  assert.equal(same.revision,1)
  const otherName=await docs.save({...pick,baseRevision:1,requestId:'rename-input',text,inputs:[two]},inputs)
  assert.equal(otherName.revision,2);assert.equal(otherName.digest,first.digest)
  assert.equal(otherName.inputs[0].name,'other-name.txt')
  assert.equal((await docs.read({...pick,revision:1},inputs)).inputs[0].name,'source.txt')
  await assert.rejects(docs.save({...pick,baseRevision:1,requestId:'rename-input',text,inputs:[one]},inputs),/绑定/)
  const hidden='sha256:'+'e'.repeat(64)
  await assert.rejects(docs.save({originId:'chat',requestId:'other-chat',text:'attachment:'+hidden},inputs),/未在此讨论/)
  assert.equal(docs.setPolicy({originId:'chat',enabled:true,modelId:'other'},'legacy','medium').reasoningEffort,'medium')
  assert.equal(docs.setPolicy({originId:'chat',enabled:true,reasoningEffort:null},'legacy','medium').reasoningEffort,null)
  assert.equal(docs.setPolicy({originId:'chat',enabled:true},'legacy','medium').reasoningEffort,'high')
  const large=[]
  for(const fill of ['a','b'])large.push(await inputs.save({name:fill+'.dat',mediaType:'application/octet-stream',bytes:Buffer.alloc(8*1024*1024+1,fill)}))
  const over16=await docs.save({requestId:'large-files',inputs:large,text:large.map(i=>'attachment:'+i.file.attachmentId).join('\n')},inputs)
  assert.equal(over16.inputs.length,2)
  await assert.rejects(docs.save({requestId:'too-many',text:Array.from({length:6},(_,i)=>'attachment:sha256:'+String(i).repeat(64)).join('\n')},inputs),/五个输入/)
  storage.admitPromptContent=async()=>{throw Error('fixture native media limit')}
  await assert.rejects(docs.save({requestId:'native-media-limit',text,inputs:[one,image]},inputs),/图片附件/)
  const original='\uFEFF'+'中'.repeat(7998)+'🙂\r\n终\n'
  const long=await inputs.save({name:'unicode.md',mediaType:'application/octet-stream',bytes:Buffer.from(original)})
  const scope=new AbortController().signal,firstChunk=JSON.parse(await inputs.readFile(long.file,0,scope))
  const nextChunk=JSON.parse(await inputs.readFile(long.file,firstChunk.nextOffset,scope))
  assert.equal(firstChunk.data.length,7999);assert.equal(firstChunk.data+nextChunk.data,original)
})
