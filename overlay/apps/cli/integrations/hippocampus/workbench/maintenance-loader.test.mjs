import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {pathToFileURL} from 'node:url'

test('a verified scoped preview module is loaded by both the Python manifest URI and the Node package URI',t=>{
  const root=mkdtempSync(join(tmpdir(),'hippo-module-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const folder=join(root,'space # %','@hippo')
  mkdirSync(folder,{recursive:true})
  const target=join(folder,'adapter.mjs'),delta=join(root,'replacement.mjs'),body='export default "preview"'
  writeFileSync(target,'export default "carrier"')
  writeFileSync(delta,body)
  const nodeUrl=pathToFileURL(target).href,manifestUrl=nodeUrl.replace('/@hippo/','/%40hippo/')
  assert.notEqual(nodeUrl,manifestUrl)
  const env={...process.env,HIPPO_PREVIEW_MODULES:JSON.stringify({[manifestUrl]:[delta,createHash('sha256').update(body).digest('hex')]})}
  const code='for (const url of process.argv.slice(1)) console.log((await import(url)).default)'
  const out=execFileSync(process.execPath,['--import',new URL('./maintenance_loader.mjs',import.meta.url).href,'--input-type=module','-e',code,nodeUrl,manifestUrl],{env,encoding:'utf8',windowsHide:true})
  assert.deepEqual(out.trim().split(/\r?\n/u),['preview','preview'])
})
