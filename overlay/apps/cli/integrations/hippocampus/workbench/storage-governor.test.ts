import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, linkSync, lstatSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {registerVerificationCache,StorageGovernor} from './storage-governor.ts'
import {composerAgentId,taskId,type Task,type Snapshot} from './state.ts'

function fixture(t:import('node:test').TestContext) {
  const home=mkdtempSync(join(tmpdir(),'hippo-storage-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const folder=join(home,'merge-check-owned')
  mkdirSync(folder)
  writeFileSync(join(folder,'answer.txt'),'scratch')
  const task:Task={id:taskId('owner'),agentId:composerAgentId,state:'completed',title:'storage',stage:'done',requestId:'r',
    dependsOn:[],createdAt:'',updatedAt:'',runId:null,childId:null,error:null,result:null,messages:[]}
  const snap:Snapshot={version:1,seq:0,closing:false,agents:[],tasks:[task],events:[]}
  registerVerificationCache(home,folder,task.id,'operation',{'answer.txt':'scratch'})
  const governor=new StorageGovernor(home,()=>[{id:'profile',path:home,name:'home',purpose:'profile'}],()=>snap)
  return {home,folder,task,run:(op:string,body:Record<string,unknown>={})=>governor.dispatch({op,...body})}
}

test('workspace readers, recovery tasks and durable M2A inputs survive scratch cleanup',async t=>{
  const {home,folder,task,run}=fixture(t)
  const attachment=join(home,'dsh','attachments','v1','files', 'markdown')
  mkdirSync(attachment,{recursive:true})
  writeFileSync(join(attachment,'exact.md'),'# preserved\n')
  const workbench=join(home,'workbench.sqlite')
  const state=new DatabaseSync(workbench)
  state.exec("CREATE TABLE markdown_versions(artifact TEXT, revision INTEGER); INSERT INTO markdown_versions VALUES('artifact',1)")
  state.close()
  const clean=()=>run('storage.clean',{id:'operation'})
  task.state='blocked'
  await assert.rejects(clean,/原任务/)
  task.state='completed'
  const scan=run('storage.scan',{root:'profile'})
  await assert.rejects(clean,/其他读取或写入/)
  await scan
  const db=new DatabaseSync(join(home,'storage.sqlite'))
  try{
    db.exec("CREATE TRIGGER full BEFORE UPDATE ON rebuildable BEGIN SELECT RAISE(ABORT,'simulated disk full'); END")
    await assert.rejects(clean,/disk full/)
    assert.equal(readFileSync(join(folder,'answer.txt'),'utf8'),'scratch')
    db.exec('DROP TRIGGER full')
  }finally{db.close()}
  await assert.rejects(run('storage.clean',{id:'../../workbench.sqlite'}),/托管缓存/)
  const receipt=await clean()
  assert.deepEqual(await clean(),receipt)
  assert.ok(!existsSync(folder))
  assert.equal(readFileSync(join(attachment,'exact.md'),'utf8'),'# preserved\n')
  const durable=new DatabaseSync(workbench,{readOnly:true})
  try{assert.equal(durable.prepare('SELECT revision FROM markdown_versions').get()?.revision,1)}finally{durable.close()}
})

test('inventory counts hardlink names logically and shared inode allocation once',async t=>{
  const {home,folder,run}=fixture(t)
  const path=join(folder,'answer.txt')
  const link=join(home,'retained-alias')
  linkSync(path,link)
  const result=await run('storage.scan',{root:'profile'})
  assert.ok(result && 'hardlinkAliases' in result)
  assert.equal(result.hardlinkAliases,1)
  assert.equal(result.sharedAllocatedBytes,lstatSync(path).blocks*512)
  assert.ok(result.logicalBytes>=2*Buffer.byteLength('scratch'))
  await assert.rejects(run('storage.clean',{id:'operation'}),/共享/)
  assert.equal(readFileSync(link,'utf8'),'scratch')
})
