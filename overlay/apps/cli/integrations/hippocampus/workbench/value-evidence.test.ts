import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { digest, type Job } from './continuity.ts'
import { checkValue, valueSource } from './value-evidence.ts'

function fixture(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'hippo-value-')),project=join(root,'project'),home=join(root,'home'),id='task'
  const dir=join(home,'tasks',id,'evidence')
  mkdirSync(project);mkdirSync(dir,{recursive:true});t.after(()=>rmSync(root,{recursive:true,force:true}))
  const put=(file:string,body:string)=>writeFileSync(join(project,file),body)
  const job=(path:string,content:string,goal=1,crlf=false):Job=>{
    const raw=('<path>'+path+'</path>\n<type>file</type>\n<content>\n'+content+'\n</content>').replaceAll('\n',crlf?'\r\n':'\n')
    const name='job-'+digest(path+raw)
    writeFileSync(join(dir,digest(name)+'.txt'),raw)
    return {id:name,window:'w',actor:'main',goal,name:'read',path,status:'succeeded',start:'t',label:'read',resultDigest:digest(raw)}
  }
  return {put,job,project,dir,check:(prompt:string,answer:string,jobs:Job[]=[])=>checkValue(home,project,id,1,prompt,answer,jobs)}
}
test('requested source, requested field and observed source lines are independent of test tokens and their shape',t=>{
  const e=fixture(t),value='f'.repeat(64),wrong=digest(value)
  const prompt='From the package entry return only the blue channel code.'
  const line='  blue: '+JSON.stringify(value)+',',source=["'use strict';",'module.exports = {',line,"  green: 'other'","}"].join('\n')
  e.put('package.json','{"main":"live.cjs"}');e.put('live.cjs',source)
  assert.equal(e.check(prompt,wrong)?.status,'mismatch');assert.equal(e.check(prompt,'other')?.status,'mismatch')
  assert.equal(e.check(prompt,value)?.status,'matched');assert.equal(e.check(prompt,value)?.readJob,undefined)
  const read=e.job('live.cjs','3: '+line), partial=e.job('live.cjs','2: module.exports = {')
  assert.equal(e.check(prompt,value,[read])?.readJob,read.id)
  const windowsRead=e.job('live.cjs','3: '+line,1,true)
  assert.equal(e.check(prompt,value,[windowsRead])?.readJob,windowsRead.id)
  assert.equal(e.check(prompt,value,[partial])?.readJob,undefined)
  assert.equal(e.check(prompt,value,[{...read,goal:2}])?.readJob,undefined)
  assert.equal(e.check(prompt,value,[{...read,actor:'worker'}])?.readJob,undefined)
  writeFileSync(join(e.dir,digest(read.id)+'.txt'),'unverified bytes');assert.equal(e.check(prompt,value,[read])?.readJob,undefined)
  assert.ok(!JSON.stringify(e.check(prompt,wrong)).includes(value))
})
test('named JSON/ES module/text sources, ambiguous fields, transformed values and dynamic code retain their distinct meaning',t=>{
  const e=fixture(t)
  e.put('settings.json','{"channels":{"red":{"id":"actual"},"blue":{"id":"other"}}}')
  const query='从 “settings.json” 读取 red 的 id，只返回该值'
  assert.equal(e.check(query,'actual')?.status,'matched');assert.deepEqual(e.check(query,'actual')?.field,['channels','red','id'])
  assert.equal(e.check(query,'other')?.status,'mismatch')
  assert.equal(e.check('从 “settings.json” 读取 id，只返回值','actual')?.status,'unverified')
  e.put('public.mjs',"export const release = { current: 'non-hex' }")
  assert.equal(e.check('From public.mjs return just release.current','non-hex')?.status,'matched')
  e.put('answer.txt','two words\r\n');assert.equal(e.check('From answer.txt return only the value','two words')?.status,'matched')
  assert.equal(valueSource('Compute SHA-256 of answer.txt and return only the digest'),undefined)
  assert.equal(valueSource('解释模块入口的工作原理'),undefined)
  assert.equal(valueSource('Return only the SHA-256 of answer.txt'),undefined)
  assert.equal(valueSource('From the module entry return only its path'),undefined)
  assert.equal(valueSource('找到模块入口文件的路径，只回复最终路径'),undefined)
  assert.equal(valueSource('Run the tests for answer.txt and return only the test status'),undefined)
  e.put('release.json','{"release":"latest","development":"canary","checksum":"stored"}')
  assert.equal(e.check('From release.json return only development','canary')?.status,'matched')
  assert.equal(e.check('From release.json return only checksum','stored')?.status,'matched')
  assert.equal(e.check('From missing.json return only the value','missing')?.status,'unverified')
  e.put('public.mjs',"throw Error('must never execute in verifier'); export default getValue()")
  assert.equal(e.check('From public.mjs return just the value','anything')?.status,'unverified')
  e.put('package.json','{"main":"answer.txt","exports":{"import":"./public.mjs","require":"./other.cjs"}}')
  assert.equal(e.check('From the package entry return only the value','two words')?.status,'unverified')
  e.put('package.json','{"main":"../outside.txt"}');assert.equal(e.check('From the package entry return only the value','outside')?.status,'unverified')
})
