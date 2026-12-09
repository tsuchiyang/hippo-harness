import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createHash,randomUUID} from 'node:crypto'
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {calibrate} from './window-calibration.mjs'
import {calibrationInputs} from './window-calibration-input.mjs'

function temp(t) {
  const dir=mkdtempSync(join(tmpdir(),'hippo-calibration-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
const route={provider:'https://private-provider.invalid/v1/chat/completions',model:'private-model'}
const price={input:2,cache:.5,cacheWrite30m:2.5,cacheWrite12h:5,output:4}
function charge(id) {
  return {id,window:'private-window',actor:'main',state:'observed',phase:'execution',input:73,output:9,cached:0,cacheWriteTokens:0,
    attempt:{generation:1,wire:route,pricing:price,receipt:{cached:0,cacheWriteTokens:0}}}
}
const provenance={cached:'explicit',cacheWrite:'explicit',cacheWrite30m:'missing',cacheWrite12h:'missing',reasoning:'missing'}
function archive(dir,name,charges){
  const path=join(dir,name+'-trace.json')
  writeFileSync(path,JSON.stringify({id:'private-task',messages:[{text:'secret-content'}],runtime:{charges}}))
  return path
}
test('no-decision archives retain verified buckets and distinguish raw zero, SDK default, legacy values and conflicts',t=>{
  const dir=temp(t),a=charge('one'),b=charge('two'),c=charge('three'),d=charge('four')
  a.attempt.usageProvenance=provenance
  b.usageProvenance={...provenance,cached:'sdk-default'}
  const first=archive(dir,'first',[a,b,c,d]),copy=archive(dir,'copy',[a,b,c,d])
  const conflicting=archive(dir,'later',[{...d,input:86}])
  const report=calibrate([first,copy,conflicting]),m=report.measurements
  assert.equal(report.sources.traceSnapshots,2)
  assert.equal(report.freshness.samples,0)
  assert.equal(report.uniqueCharges,4)
  assert.equal(report.conflictingCharges,1)
  assert.equal(m.observed,3)
  assert.equal(m.explicitCacheShare.n,1)
  assert.equal(m.explicitCacheShare.max,0)
  assert.equal(m.recordedCacheWithoutProvenance,1)
  assert.deepEqual(m.costCoverage,{comparable:1,otherObserved:2})
  assert.equal(m.costs.bucketedNano,182000)
  assert.equal(m.tokenRetention,null)
  assert.equal(report.groups[0].endpointCategory,'other')
  for(const secret of [route.provider,route.model,'private-task','private-window','secret-content',dir])assert(!JSON.stringify(report).includes(secret))
})
test('cold SQLite calibration is immutable, skips an active WAL and deduplicates retained shadow samples',t=>{
  const dir=temp(t),path=join(dir,'state.sqlite'),db=new DatabaseSync(path)
  db.exec('CREATE TABLE state(id INTEGER PRIMARY KEY,body TEXT); CREATE TABLE events(seq INTEGER,body TEXT); CREATE TABLE cognitive_shadow(seq INTEGER PRIMARY KEY,task TEXT,window TEXT,body TEXT)')
  db.prepare('INSERT INTO state VALUES(1,?)').run(JSON.stringify({tasks:[]}))
  const secret=randomUUID(),event={task:secret,window:secret,generation:1,outcome:'blocked',dshCreateMs:0,totalOpenMs:5}
  db.prepare('INSERT INTO events VALUES(1,?)').run(JSON.stringify({type:'window.lifecycle',detail:JSON.stringify(event)}))
  const sample={at:new Date().toISOString(),cursor:secret,goal:1,signals:['outputWithoutProgress'],v2:{outputWithoutWorkProgress:false,eligible:'eligible'}}
  db.prepare('INSERT INTO cognitive_shadow VALUES(1,?,?,?)').run(secret,secret,JSON.stringify(sample))
  db.close()
  const hash=()=>createHash('sha256').update(readFileSync(path)).digest('hex'),before=hash()
  const report=calibrate([path,path]),life=report.measurements.lifecycle
  assert.deepEqual(life.outcomes,{blocked:1})
  assert.deepEqual(life.phases.dshCreateMs,{n:1,min:0,p50:0,p95:0,max:0})
  assert.equal(life.phases.learningCapsMs,null)
  assert.deepEqual(report.retainedSqliteShadow,{samples:1,v1Target:1,withV2:1,eligibleV2:1,v2Target:0})
  assert.deepEqual(readdirSync(dir),['state.sqlite'])
  assert.equal(hash(),before)
  writeFileSync(path+'-wal','busy')
  const skip=calibrate([path])
  assert.equal(skip.sources.databases.activeOrUnavailable,1)
  assert.equal(skip.measurements.lifecycle,undefined)
  assert(!JSON.stringify(report).includes(secret))
  assert.throws(()=>calibrationInputs(['https://private-provider.invalid/trace.json']))
})

test('complementary observed snapshots preserve physical telemetry and provenance in either input order',t=>{
  const dir=temp(t),base=charge('same'),newer=structuredClone(base)
  base.wireIn=40
  newer.attempt.receipt.usageProvenance=provenance
  newer.attempt.prefixTelemetry={schemaVersion:1,protocol:'openai-completions',wireMessagesBytes:40}
  const old=archive(dir,'earlier',[base]),recent=archive(dir,'newer',[newer])
  for(const inputs of [[old,recent],[recent,old]]){
    const {measurements,conflictingCharges}=calibrate(inputs)
    assert.equal(conflictingCharges,0)
    assert.equal(measurements.charges,1)
    assert.equal(measurements.prefixTelemetry,1)
    assert.equal(measurements.explicitCacheShare.n,1)
    assert.equal(measurements.costs.comparable,1)
  }
})
