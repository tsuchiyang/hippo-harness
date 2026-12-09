import assert from 'node:assert/strict'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {DesktopSettings} from './desktop-settings.ts'
import {ModelLinks} from './model-inheritance.ts'
import {ModelSettings} from './model-settings.ts'

function home(t){
  const path=fs.mkdtempSync(join(tmpdir(),'hippo-prefs-'))
  t.after(()=>fs.rmSync(path,{recursive:true,force:true}))
  return path
}

test('portable preferences project seven typed fields and a full disk preserves the previous local document',async t=>{
  const path=home(t),settings=new DesktopSettings(path)
  const first=await settings.save({revision:settings.read().revision,values:{language:'en',proxy:'http://localhost:8899',usd:0,professional:true}})
  const doc=settings.portable()
  assert.deepEqual(Object.keys(doc.values).sort(),['density','fontScale','language','motion','sendKey','theme','transparent'])
  assert.equal(doc.values.language,'en')
  assert.throws(()=>settings.importPortable({revision:first.revision,document:{...doc,values:{...doc.values,proxy:'http://localhost:9900'}}}),/有效/)
  await assert.rejects(settings.importPortable({revision:first.revision,document:{...doc,values:{theme:{credential:'hidden'}}}}),/设置值无效/)
  const old=fs.readFileSync(join(path,'desktop-options.json'))
  const sync=t.mock.method(fs,'fsyncSync',()=>{throw Object.assign(Error('disk full'),{code:'ENOSPC'})})
  syncBuiltinESMExports()
  try{
    await assert.rejects(settings.importPortable({revision:first.revision,document:{...doc,values:{language:'zh-CN'}}}),{code:'ENOSPC'})
  }finally{sync.mock.restore();syncBuiltinESMExports()}
  assert.deepEqual(fs.readFileSync(join(path,'desktop-options.json')),old)
  assert.deepEqual(fs.readdirSync(path),['desktop-options.json'])
  const updated=await settings.importPortable({revision:first.revision,document:{...doc,values:{language:'zh-CN'}}})
  assert.equal(updated.options.proxy,'http://localhost:8899')
  assert.equal(updated.options.usd,0)
  await assert.rejects(settings.importPortable({revision:first.revision,document:doc}),/重新读取/)
})

test('managed provider rotation recovers stranded staged keys without removing configured references', {skip:process.platform!=='win32'}, async t=>{
  const path=home(t),old='HIPPO_DESKTOP_'+'C'.repeat(32)
  const refs=new Map([[old,'initial']])
  let plugin=new Map([['example',{displayName:'Example',api:'openai-completions',baseURL:'https://example.test/v1',apiKeyEnv:old,models:[{id:'model'}]}]])
  let revision=1, canPublish=false, canRemove=false
  const ctx={
    on(){},
    settings:{
      describe:()=>[{ns:'llm-pi-ai',revision:String(revision),value:{providers:Object.fromEntries(plugin)}}],
      async mutate(ns,ops,rev){
        assert.equal(rev,String(revision))
        if(!canPublish)throw Object.assign(Error('settings disk full'),{code:'ENOSPC'})
        const next=new Map(plugin)
        const profile={...plugin.get('example')}
        for(const op of ops){if(op.path.length===2)next.delete(op.path[1]);else{profile[op.path[2]]=op.value;next.set('example',profile)}}
        plugin=next;revision++
      },
    },
    credentials:{
      async describe(ref){return {configured:refs.has(ref)}},
      async set(ref,value){refs.set(ref,value)},
      async unset(ref){if(!canRemove)throw Error('vault busy');refs.delete(ref)},
    },
    llm:{listProviders:()=>[]}
  }
  const save={id:'example',name:'Example',api:'openai-completions',baseURL:'https://example.test/v1',models:'model',key:'replacement',revision:'1'}
  const first=new ModelSettings(ctx,path)
  await assert.rejects(first.save(save),{code:'ENOSPC'})
  assert.equal(plugin.get('example').apiKeyEnv,old)
  assert.equal(refs.get(old),'initial')
  const staged=[...refs.keys()].find(ref=>ref!==old)
  assert.ok(staged)
  assert.ok(!fs.readFileSync(join(path,'managed-credential-retirement.json'),'utf8').includes('replacement'))
  canRemove=true
  const reopened=new ModelSettings(ctx,path)
  assert.equal((await reopened.list()).credentialCleanupPending,false)
  assert.ok(!refs.has(staged)&&refs.has(old))
  canPublish=true
  const result=await reopened.save(save)
  assert.equal(result.credentialCleanupPending,false)
  assert.equal(refs.size,1)
  assert.equal(refs.has(old),false)
  await reopened.save({action:'remove',id:'example',revision:'2'})
  assert.equal(refs.size,0)
  assert.ok(!fs.existsSync(join(path,'managed-credential-retirement.json')))
})

test('revoking and granting the same model again never revives the old delegation',t=>{
  const path=home(t),host=new ModelLinks(path,'legacy'),child=join(path,'workspaces','child')
  fs.mkdirSync(child,{recursive:true})
  const linked=new ModelLinks(child,'child'),route={owner:'legacy',provider:'p',model:'m',baseURL:'https://example.test',api:'openai-completions',
    displayName:'example',modelOptions:{id:'m'},headers:{},credentialRef:'HIPPO_DESKTOP_'+'A'.repeat(32)}
  const old=host.grant(route)
  linked.adopt(old)
  assert.deepEqual(linked.validate(old),old)
  host.revoke('UNRELATED_REF')
  assert.deepEqual(linked.validate(old),old)
  host.revoke(route.credentialRef)
  const fresh=host.grant(route)
  assert.notEqual(fresh.grantId,old.grantId)
  assert.throws(()=>linked.validate(old),/撤销/)
  assert.deepEqual(linked.validate(fresh),fresh)
})
