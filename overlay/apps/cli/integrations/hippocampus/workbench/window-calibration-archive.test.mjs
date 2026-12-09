import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempDisposableSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {calibrateArchive} from './window-calibration-archive.mjs'

const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const route='http://127.0.0.1:21344/private-endpoint/v1/responses',model='a-private-model'
const q=text=>({model,instructions:'敏感指令',input:[{role:'user',content:text}],tools:[]})
const response=(cached=0)=>({object:'response',model,usage:{input_tokens:10,output_tokens:3,
  input_tokens_details:{cached_tokens:cached,cache_write_tokens:2,cache_write_tokens_details:{ttl_30m_tokens:2,ttl_12h_tokens:0}}}})
function archive(t) {
  const tmp=mkdtempDisposableSync(join(tmpdir(),'hippo-archive-calibration-'))
  t.after(()=>tmp.remove())
  return (folder,arms)=>{
    const base=join(tmp.path,folder)
    mkdirSync(base)
    const entries=arms.map(({arm,requests})=>{
      const wire=join(base,arm,'wire')
      mkdirSync(wire,{recursive:true})
      return {arm,requests:requests.map(({index,body,result,corrupt,...facts})=>{
        const stem=join(wire,String(index).padStart(2,'0')),before=Buffer.from(JSON.stringify(body)),after=Buffer.from(JSON.stringify(result))
        writeFileSync(stem+'.request.json',before);writeFileSync(stem+'.response.json',after)
        return {index,arm,wireRequestSha256:sha(before),responseSha256:corrupt?'0'.repeat(64):sha(after),...facts}
      })}
    })
    const file=join(base,'ledger.json')
    writeFileSync(file,JSON.stringify({runId:'a-private-run-id',arms:entries}))
    return file
  }
}
test('archive measures compact UTF-8 sections and physical dispatch gaps; identical outputs at different physical indices remain distinct',t=>{
  const write=archive(t),result=response(4),before=q('半💠'),after=q('半💡'),same=q('秘密')
  const rows=[{arm:'private-arm',requests:[
    {index:1,body:before,result,endpoint:route,dispatchedAt:'2026-01-01T00:00:01Z'},
    {index:2,body:after,result,endpoint:route,dispatchedAt:'2026-01-01T00:00:02Z'},
    {index:3,body:same,result,endpoint:route,start:'2026-01-01T01:00:00Z',generationStarted:true},
    {index:4,body:same,result,endpoint:route,dispatchedAt:'2026-01-01T01:00:01Z'},
  ]},{arm:'other-arm',requests:[{index:4,body:same,result,endpoint:route}]}]
  const a=write('snapshot-a',rows),b=write('snapshot-b',rows),r=calibrateArchive([a,b])
  assert.equal(r.files,1);assert.equal(r.verifiedPairs,5);assert.equal(r.completeBuckets,5)
  assert.equal(r.input,50);assert.equal(r.cached,20);assert.equal(r.regular,20);assert.equal(r.write30m,10)
  const pair=r.byDispatchGap['<1m']
  assert.equal(pair.pairs,1);assert.equal(pair.dispatchGapMs.p50,1000);assert.equal(pair.currentCachedInputShare.p50,.4)
  const from=Buffer.from(JSON.stringify([before.instructions,before.input])),to=Buffer.from(JSON.stringify([after.instructions,after.input]))
  let lcp=0
  while(lcp<Math.min(from.length,to.length)&&from[lcp]===to[lcp])lcp++
  assert.equal(pair.wireMessagesLcpBytes.p50,lcp);assert.equal(pair.wireLcpRatio.p50,lcp/to.length)
  assert.equal(r.byDispatchGap.unknown.pairs,2);assert.equal(r.adjacent.pairs,3);assert.equal(r.adjacent.sameOrderedTools,3)
  assert.equal(r.pricedPairs,0);assert.equal(r.historicalBenchmark.fiveMinusThreeNano,null)
  assert.equal(r.groups.length,1);assert.equal(r.groups[0].endpointCategory,'loopback')
  assert.doesNotMatch(JSON.stringify(r),/private|21344|敏感|秘密|request\.json|[\da-f]{64}/u)
})

test('archive skips digest failures and gaps, separates route changes, and keeps missing raw counters or scope unknown',t=>{
  const write=archive(t),result=response(0),blank={object:'response',model,usage:{input_tokens:10,output_tokens:2}}
  const row=(index,extra={})=>({index,body:q('input'+index),result,endpoint:route,...extra})
  const alt='http://127.0.0.1:31300/other/responses'
  const r=calibrateArchive([write('archive',[{arm:'scope',requests:[
    row(1),row(2,{corrupt:true}),row(3),row(4,{endpoint:alt}),row(5,{endpoint:alt,result:blank}),
    row(6,{endpoint:undefined}),row(7,{endpoint:'https://user:private@place.example/responses?private=1'}),row(8),
  ]}])])
  assert.equal(r.verifiedPairs,7);assert.equal(r.unknownPhysicalRoute,2)
  assert.equal(r.completeBuckets,6);assert.equal(r.cached,0);assert.equal(r.adjacent.pairs,1)
  assert.equal(r.adjacent.currentCachedInputShare,null);assert.equal(r.adjacent.missingCurrentCachedInputShare,1)
  assert.equal(r.byDispatchGap.unknown.pairs,1);assert.equal(r.cachedInputShare.n,6);assert.equal(r.cachedInputShare.p50,0)
  assert.equal(r.historicalBenchmark.agreeingReceipts,0)
  assert.doesNotMatch(JSON.stringify(r),/private|example|31300|scope|other\/responses/u)
})

test('archive compares verified totals using the explicitly recorded quote',t=>{
  const write=archive(t),price={input:1,cache:.05,output:5,cacheWrite30m:1.25,cacheWrite12h:2.5}
  const file=write('archive',[{arm:'fixture',requests:[{index:1,body:q('input'),result:response(0),pricing:price,stats:{estimatedNano:25500},endpoint:route}]}])
  const before=sha(readFileSync(file)),r=calibrateArchive([file])
  assert.equal(r.pricedPairs,1);assert.equal(r.agreesWithLedger,1)
  assert.equal(r.historicalBenchmark.agreeingReceipts,1);assert.ok(Number.isFinite(r.historicalBenchmark.threeBucketNano))
  assert.equal(sha(readFileSync(file)),before)
})
