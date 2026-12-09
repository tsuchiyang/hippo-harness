/** Aggregate verified, immutable request/response file pairs. Only numeric summaries and local group aliases leave this module. */
import {createHash} from 'node:crypto'
import {isIP} from 'node:net'
import {basename} from 'node:path'
import {baseTokenRates,estimateBucketedNano,usageNano} from './model-price.ts'
import {archivedReceipts} from './window-calibration-input.mjs'

const hash=value=>createHash('sha256').update(value).digest('hex')
const nat=n=>Number.isSafeInteger(n)&&n>=0
const tuple=(...values)=>JSON.stringify(values)
const gaps=['<1m','1–5m','5–30m','≥30m','unknown']
function interval(milliseconds){return milliseconds==null?'unknown':gaps[milliseconds<60000?0:milliseconds<300000?1:milliseconds<1800000?2:3]}
function dist(samples){
  if(!samples.length)return null
  const a=samples.toSorted((l,r)=>l-r),mid=Math.floor(a.length/2)
  return {n:a.length,min:a[0],p50:a.length%2?a[mid]:(a[mid-1]+a[mid])/2,p95:a[Math.ceil(a.length*.95)-1],max:a.at(-1)}
}
function category(host) {
  if(host==='api.openai.com')return 'OpenAI'
  if(host==='api.deepseek.com')return 'DeepSeek'
  if(host==='api.anthropic.com')return 'Anthropic'
  if(host==='[::1]'||host==='localhost'||host.endsWith('.localhost')||isIP(host)===4&&host.startsWith('127.'))return 'loopback'
  return 'other'
}
function archiveRoute(q,res,item,ctx) {
  let endpoint,endpointCategory='unknown',protocol='unknown'
  const evidence=ctx.endpoint
  if(typeof evidence==='string'&&evidence.length<=4096)try{
    const u=new URL(evidence)
    if(['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&!u.hash&&!u.search&&/\/responses\/?$/.test(u.pathname)){
      endpoint=hash(u.href);endpointCategory=category(u.hostname)
    }
  }catch{/* No physical generation endpoint recorded. */}
  if(Array.isArray(q.input)&&(res.object==='response'||endpoint||ctx.protocol==='openai-responses')&&
    (!ctx.protocol||ctx.protocol==='openai-responses'))protocol='openai-responses'
  if(item.model!=null&&item.model!==q.model||item.arm!=null&&item.arm!==ctx.arm){endpoint=undefined;endpointCategory='unknown'}
  const model=hash(q.model)
  return {key:tuple(endpoint??null,model,protocol),endpoint,endpointCategory,model,protocol,comparable:!!endpoint&&protocol==='openai-responses'}
}
// Charge.start/end, Responses.created_at and a generationStarted boolean cannot locate the host's physical dispatch.
function dispatchTime(item) {
  const at=item.dispatchedAt??item.attempt?.dispatchedAt
  if(typeof at!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(at))return
  const ms=Date.parse(at)
  return Number.isFinite(ms)?ms:undefined
}
function receiptUsage(res) {
  const u=res.usage,d=u?.input_tokens_details,w=d?.cache_write_tokens_details
  const cached=d?.cached_tokens,input=u?.input_tokens,output=u?.output_tokens,total=d?.cache_write_tokens
  const cacheShare=nat(input)&&input>0&&nat(cached)&&cached<=input?cached/input:undefined
  const short=w?.ttl_30m_tokens,long=w?.ttl_12h_tokens
  if(![input,output,cached,total,short,long].every(nat)||cached+total>input||short+long!==total)return {cacheShare}
  return {cacheShare,counts:{input,output,cached,cacheWriteTokens:total,cacheWrite30m:short,cacheWrite12h:long}}
}
function commonBytes(a,b) {
  const limit=Math.min(a.length,b.length)
  let i=0
  while(i<limit&&a[i]===b[i])i++
  return i
}
function newGroup(route){return {route,receipts:0,cache:[],pairs:[]}}
function comparisons(pairs) {
  const cache=pairs.flatMap(p=>p.cacheShare===undefined?[]:[p.cacheShare])
  return {pairs:pairs.length,sameOrderedTools:pairs.filter(p=>p.sameTools).length,wireMessagesLcpBytes:dist(pairs.map(p=>p.bytes)),
    wireLcpRatio:dist(pairs.map(p=>p.ratio)),currentCachedInputShare:dist(cache),missingCurrentCachedInputShare:pairs.length-cache.length,
    dispatchGapMs:dist(pairs.flatMap(p=>p.gap===undefined?[]:[p.gap])),tokenRetention:null}
}
function reportGroup(g) {
  return {verifiedPairs:g.receipts,cachedInputShare:dist(g.cache),missingCachedInputShare:g.receipts-g.cache.length,
    adjacent:comparisons(g.pairs),byDispatchGap:Object.fromEntries(gaps.map(key=>[key,comparisons(g.pairs.filter(p=>interval(p.gap)===key))]))}
}

/** A physical index identifies an attempt within its arm. An identical provider response may belong to another index. */
export function calibrateArchive(files) {
  const records=new Map(),edges=new Map(),groups=new Map()
  const aggregate={files:0,verifiedPairs:0,completeBuckets:0,pricedPairs:0,agreesWithLedger:0,input:0,cached:0,write30m:0,write12h:0,regular:0,output:0}
  let unknownRoute=0
  for(const file of files){
    if(typeof file!=='string'||basename(file).toLowerCase()!=='ledger.json')continue
    let previous,newRecords=0
    archivedReceipts(file,(item,q,res,pricing,ctx)=>{
      if(typeof q?.model!=='string'||!q.model||q.model!==res?.model){previous=undefined;return}
      const route=archiveRoute(q,res,item,ctx),usage=receiptUsage(res)
      const run=typeof ctx.runId==='string'?ctx.runId:null,scope=hash(tuple(run,ctx.arm))
      const id=hash(tuple(scope,item.index,item.wireRequestSha256,item.responseSha256))
      const counts=usage.counts,price=pricing
      const estimate=price&&counts?estimateBucketedNano(price,counts):undefined
      const agreed=nat(estimate)&&estimate===item.stats?.estimatedNano
      const prior=records.get(id)
      if(!prior){records.set(id,{route,usage,estimate,agreed});newRecords++}
      else {
        if(!prior.routeConflict&&route.comparable){
          if(prior.route.comparable&&prior.route.key!==route.key){
            prior.routeConflict=true
            prior.route={...route,endpoint:undefined,endpointCategory:'unknown',key:tuple(null,route.model,route.protocol),comparable:false}
          }else prior.route=route
        }
        if(nat(estimate)&&(!nat(prior.estimate)||agreed)){prior.estimate=estimate;prior.agreed=agreed}
      }
      if(price&&agreed){
        const old=usageNano(baseTokenRates(price),counts.input,counts.output,counts.cached)
        records.get(id).benchmark={bucketed:estimate,old,delta:estimate-old}
      }
      if(!route.comparable||ctx.ambiguousIndex||item.generationStarted===false){previous=undefined;return}
      const bytes=Buffer.from(JSON.stringify([q.instructions??q.system??null,q.input]),'utf8'),tools=hash(JSON.stringify(q.tools??[]))
      const slot=tuple(scope,route.key,ctx.window??null,ctx.generation??null),time=dispatchTime(item)
      if(!ctx.groupStart&&previous?.slot===slot&&item.index===previous.index+1) {
        const edgeId=tuple(previous.id,id),bytesInCommon=commonBytes(previous.bytes,bytes)
        const gap=time!==undefined&&previous.time!==undefined&&time>=previous.time?time-previous.time:undefined
        const sample={from:previous.id,to:id,route,bytes:bytesInCommon,ratio:bytesInCommon/bytes.length,sameTools:previous.tools===tools,gap,cacheShare:usage.cacheShare}
        const duplicate=edges.get(edgeId)
        if(!duplicate)edges.set(edgeId,sample)
        else if(!duplicate.timeConflict&&gap!==undefined){
          if(duplicate.gap!==undefined&&duplicate.gap!==gap){duplicate.gap=undefined;duplicate.timeConflict=true}
          else duplicate.gap=gap
        }
      }
      previous={slot,id,index:item.index,bytes,tools,time}
    })
    if(newRecords)aggregate.files++
  }
  const all=newGroup(),bench=[]
  for(const row of records.values()){
    const {route,usage,estimate,agreed}=row,c=usage.counts
    let g=groups.get(route.key)
    if(!g){g=newGroup(route);groups.set(route.key,g)}
    g.receipts++;all.receipts++
    if(!route.comparable)unknownRoute++
    if(usage.cacheShare!==undefined){g.cache.push(usage.cacheShare);all.cache.push(usage.cacheShare)}
    if(c){
      aggregate.completeBuckets++;aggregate.input+=c.input;aggregate.cached+=c.cached;aggregate.write30m+=c.cacheWrite30m
      aggregate.write12h+=c.cacheWrite12h;aggregate.regular+=c.input-c.cached-c.cacheWriteTokens;aggregate.output+=c.output
    }
    if(nat(estimate)){aggregate.pricedPairs++;if(agreed)aggregate.agreesWithLedger++}
    if(row.benchmark)bench.push(row.benchmark)
  }
  for(const s of edges.values()){
    if(records.get(s.from)?.route.key!==s.route.key||records.get(s.to)?.route.key!==s.route.key)continue
    groups.get(s.route.key).pairs.push(s);all.pairs.push(s)
  }
  const aliases=(values,prefix)=>new Map([...new Set(values.filter(Boolean))].sort().map((id,i)=>[id,prefix+String(i+1).padStart(3,'0')]))
  const routes=[...groups.values()].map(g=>g.route),endpoints=aliases(routes.map(r=>r.endpoint),'R'),models=aliases(routes.map(r=>r.model),'M')
  const sum=key=>bench.length?bench.reduce((n,s)=>n+s[key],0):null
  return {...aggregate,verifiedPairs:records.size,unknownPhysicalRoute:unknownRoute,...reportGroup(all),
    historicalBenchmark:{source:'explicit archived quotes with verified receipts',agreeingReceipts:bench.length,fiveBucketNano:sum('bucketed'),
      threeBucketNano:sum('old'),fiveMinusThreeNano:sum('delta'),perReceiptDeltaNano:dist(bench.map(s=>s.delta)),actualDebit:null},
    groups:[...groups.values()].map(g=>({endpointCategory:g.route.endpointCategory,route:endpoints.get(g.route.endpoint)??'unknown',
      model:models.get(g.route.model),protocol:g.route.protocol,...reportGroup(g)})).sort((a,b)=>tuple(a.route,a.model,a.protocol).localeCompare(tuple(b.route,b.model,b.protocol)))}
}
