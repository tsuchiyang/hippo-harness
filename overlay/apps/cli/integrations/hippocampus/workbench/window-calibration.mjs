/** Offline, read-only Phase 2A calibration. The CLI emits a single aggregate document. */
import {readFileSync} from 'node:fs'
import {basename,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {baseTokenRates,estimateBucketedNano,usageNano} from './model-price.ts'
import {recoveryAttributions} from './recovery-attribution.ts'
import {createFreshnessReplay,summarizeFreshnessComparison} from './cognitive-trace-replay.mjs'
import {calibrationInputs,describeTraces,isDatabaseFile,readColdDatabase,readTrace,traceFile} from './window-calibration-input.mjs'
import {calibrateArchive} from './window-calibration-archive.mjs'

const hash=v=>createHash('sha256').update(v).digest('hex')
const nat=v=>Number.isSafeInteger(v)&&v>=0
const phaseNames=['drainMs','handoffPythonMs','dshCreateMs','hostFlushMs','learningCapsMs','cognitivePythonMs','verifyAndActivateMs','totalOpenMs','rotationElapsedMs']
const protocols=new Set(['openai-responses','openai-completions','anthropic-messages','google-generative-ai','local-chat'])
const models=new Set(['gpt-6-luna','deepseek-flash','deepseek-v4-flash','deepseek-chat','deepseek-reasoner'])
const listKeys=['input','output','cached','reasoningTokens','cacheWriteTokens','cacheWrite30m','cacheWrite12h','estimatedNano','wireIn','wireOut','contextBytes']
const tuple=(...x)=>JSON.stringify(x)
function route(charge) {
  const a=charge?.attempt,w=a?.wire
  let provider='unknown',protocol=protocols.has(a?.prefixTelemetry?.protocol)?a.prefixTelemetry.protocol:'unknown'
  try{
    const u=new URL(w.provider),h=u.hostname.toLowerCase(),path=u.pathname.replace(/\/+$/,'').toLowerCase()
    provider=['127.0.0.1','localhost','[::1]','::1','0.0.0.0'].includes(h)||h.endsWith('.localhost')?'loopback':
      h==='api.openai.com'?'OpenAI':h==='api.deepseek.com'?'DeepSeek':h==='api.anthropic.com'?'Anthropic':
      h==='generativelanguage.googleapis.com'||h==='aiplatform.googleapis.com'||h.endsWith('-aiplatform.googleapis.com')?'Google':'other'
    if(protocol==='unknown')protocol=path.endsWith('/chat/completions')?'openai-completions':path.endsWith('/responses')?'openai-responses':
      path.endsWith('/messages')?'anthropic-messages':path.includes('generatecontent')?'google-generative-ai':'unknown'
  }catch{/* A configured model alias alone does not establish its route. */}
  const name=typeof w?.model==='string'?w.model:typeof charge?.model==='string'?charge.model:''
  const publicName=[...models].find(m=>name===m||name.endsWith(':'+m)||name.endsWith('/'+m))
  return tuple(provider,publicName??(name?'#'+hash(name):'unknown'),protocol)
}
function distribution(items) {
  if(!items.length)return null
  const a=[...items].sort((x,y)=>x-y),mid=Math.floor(a.length/2)
  return {n:a.length,min:a[0],p50:a.length%2?a[mid]:(a[mid-1]+a[mid])/2,p95:a[Math.ceil(a.length*.95)-1],max:a.at(-1)}
}
function gap(ms) {return !nat(ms)?'unknown':ms<60_000?'<1m':ms<300_000?'1–5m':ms<1_800_000?'5–30m':'≥30m'}
const count=(bucket,key,n=1)=>{bucket[key]=(bucket[key]??0)+n}
function explicit(c,k) {
  const map={cached:'cached',cacheWriteTokens:'cacheWrite',cacheWrite30m:'cacheWrite30m',cacheWrite12h:'cacheWrite12h'}
  const p=c.usageProvenance??c.attempt?.usageProvenance??c.attempt?.receipt?.usageProvenance
  return nat(c[k])&&p?.[map[k]]==='explicit'
}
function comparableCost(c) {
  const p=c.attempt?.pricing
  if(c.state!=='observed'||!p||!nat(c.input)||!nat(c.output)||!explicit(c,'cached')||c.attempt?.costStatus==='unknown')return
  const rates=baseTokenRates(p)
  if(!rates)return
  const writes=explicit(c,'cacheWriteTokens'),ttl=explicit(c,'cacheWrite30m')&&explicit(c,'cacheWrite12h')
  if(p.messages?!writes:(!writes&&!ttl))return
  const priced=estimateBucketedNano(p,{input:c.input,output:c.output,cached:c.cached,
    ...(writes?{cacheWriteTokens:c.cacheWriteTokens}:{}),...(explicit(c,'cacheWrite30m')?{cacheWrite30m:c.cacheWrite30m}:{}),
    ...(explicit(c,'cacheWrite12h')?{cacheWrite12h:c.cacheWrite12h}:{})})
  if(!nat(priced))return
  const old=usageNano(rates,c.input,c.output,c.cached)
  if(nat(old))return {bucketed:priced,old,delta:priced-old}
}
const unknownRoute=route(undefined)
function group() {return {total:0,observed:0,metered:0,prefix:0,cached:[],legacyRecordedCache:0,buckets:new Map(),costs:[],life:[],reads:[],restore:[],shadow:[]}}
function addCharge(g,c) {
  g.total++
  if(c.state==='observed')g.observed++
  const t=c.attempt?.prefixTelemetry,ratio=c.state==='observed'&&explicit(c,'cached')&&c.input>0&&c.cached<=c.input?c.cached/c.input:undefined
  if(ratio!==undefined)g.cached.push(ratio)
  if(nat(c.cached)&&!c.usageProvenance&&!c.attempt?.usageProvenance&&!c.attempt?.receipt?.usageProvenance)g.legacyRecordedCache++
  if(t)g.prefix++
  if(c.state==='observed'&&nat(c.input)&&nat(c.output))g.metered++
  if(t||ratio!==undefined){
    const k=gap(t?.idleGapMs),b=g.buckets.get(k)??{charges:0,lcp:[],ratio:[],hits:[],sameTools:0}
    g.buckets.set(k,b);b.charges++
    if(nat(t?.wireMessagesLcpBytes))b.lcp.push(t.wireMessagesLcpBytes)
    if(typeof t?.wireLcpRatio==='number'&&t.wireLcpRatio>=0&&t.wireLcpRatio<=1)b.ratio.push(t.wireLcpRatio)
    if(t?.sameToolsOrder===true)b.sameTools++
    if(ratio!==undefined)b.hits.push(ratio)
  }
  const cost=comparableCost(c)
  if(cost)g.costs.push(cost)
  if(c.actor==='main'&&!c.attempt?.auxiliary&&c.phase==='restore')g.restore.push({seq:c.windowSeq,first:c.firstRequestSinceOpenMs,input:c.input,explicitHit:ratio!==undefined})
}
function groupReport(g,population) {
  const sum=field=>{
    const v=g.costs.reduce((a,c)=>a+BigInt(c[field]),0n)
    return v>=BigInt(Number.MIN_SAFE_INTEGER)&&v<=BigInt(Number.MAX_SAFE_INTEGER)?Number(v):v.toString()
  }
  const out={charges:g.total,observed:g.observed,measuredInputAndOutput:g.metered,prefixTelemetry:g.prefix,
    costCoverage:{comparable:g.costs.length,otherObserved:g.observed-g.costs.length},
    explicitCacheShare:distribution(g.cached),recordedCacheWithoutProvenance:g.legacyRecordedCache,tokenRetention:null}
  if(g.buckets.size)out.byIdleGap=Object.fromEntries([...g.buckets].map(([key,b])=>[key,{charges:b.charges,lcpBytes:distribution(b.lcp),
    lcpByteFraction:distribution(b.ratio),explicitCacheShare:distribution(b.hits),sameTools:b.sameTools}]))
  if(g.costs.length)out.costs={comparable:g.costs.length,different:g.costs.filter(c=>c.delta!==0).length,
    bucketedNano:sum('bucketed'),threeBucketNano:sum('old'),differenceNano:distribution(g.costs.map(c=>c.delta))}
  if(g.life.length){
    const outcomes={}
    for(const x of g.life)count(outcomes,x.outcome)
    out.lifecycle={outcomes,phases:Object.fromEntries(phaseNames.map(k=>[k,distribution(g.life.flatMap(row=>nat(row[k])?[row[k]]:[]))]))}
  }
  if(g.restore.length)out.restore={marked:g.restore.length,knownMainFirst:g.restore.filter(x=>x.seq===1).length,
    firstInput:distribution(g.restore.flatMap(x=>x.seq===1&&nat(x.input)?[x.input]:[])),firstRequestSinceOpenMs:distribution(g.restore.flatMap(x=>x.seq===1&&nat(x.first)?[x.first]:[]))}
  if(g.reads.length){
    const origins=g.reads.filter(x=>x.producer),observed=g.reads.filter(x=>x.consumer),byWindow=new Map()
    for(const x of origins){const a=byWindow.get(x.windowKey)??new Set();a.add(x.producer);byWindow.set(x.windowKey,a)}
    out.recovery={confirmedReads:g.reads.length,knownProducer:origins.length,knownFirstConsumer:observed.length,unknownFirstConsumer:g.reads.length-observed.length,
      distinctProducersPerAttributedWindow:distribution([...byWindow.values()].map(s=>s.size)),firstCarriedResultBytes:distribution(observed.flatMap(x=>nat(x.bytes)?[x.bytes]:[]))}
  }
  if(g.shadow.length)out.freshness=summarizeFreshnessComparison(g.shadow,population)
  return out
}
function rank(c) {
  return (c.state==='observed'?1e5:c.state==='unknown'?1e4:0)+listKeys.filter(k=>nat(c[k])).length*50+
    (c.attempt?.receipt?8:0)+(c.attempt?.prefixTelemetry?4:0)+(c.usageProvenance?2:0)+(nat(c.windowSeq)?1:0)
}
function mergeProof(a,b) {
  if(!a)return b
  if(!b)return a
  return Object.fromEntries(['cached','cacheWrite','cacheWrite30m','cacheWrite12h','reasoning'].map(k=>[k,
    a[k]==='explicit'||b[k]==='explicit'?'explicit':a[k]==='sdk-default'||b[k]==='sdk-default'?'sdk-default':'missing']))
}
function combine(left,right) {
  const [a,b]=rank(right)>rank(left)?[right,left]:[left,right]
  if(a.state!==b.state||a.state!=='observed')return a
  const c={...b,...a}
  if(a.attempt||b.attempt){
    c.attempt={...b.attempt,...a.attempt}
    if(a.attempt?.receipt||b.attempt?.receipt)c.attempt.receipt={...b.attempt?.receipt,...a.attempt?.receipt}
    const t=a.attempt?.prefixTelemetry,u=b.attempt?.prefixTelemetry
    if(t&&u)c.attempt.prefixTelemetry={...u,...t,logical:{...u.logical,...t.logical}}
  }
  const source=x=>x.usageProvenance??x.attempt?.usageProvenance??x.attempt?.receipt?.usageProvenance
  const p=mergeProof(source(a),source(b))
  if(p)c.usageProvenance=p
  return c
}
function differentKnown(a,b,keys) {
  return keys.some(k=>a?.[k]!=null&&b?.[k]!=null&&a[k]!==b[k])
}
function contradicts(a,b) {
  if(a.state!=='observed'||b.state!=='observed')return false
  return differentKnown(a,b,[...listKeys,'goal','windowSeq','firstRequestSinceOpenMs'])||
    differentKnown(a.attempt,b.attempt,['generation','windowId','sessionId','turn','step'])||
    differentKnown(a.attempt?.wire,b.attempt?.wire,['sha256','provider','model'])||
    differentKnown(a.attempt?.prefixTelemetry,b.attempt?.prefixTelemetry,['protocol','prevAttemptId','wireMessagesBytes','wireMessagesLcpBytes','wireToolsBytes'])||
    differentKnown(a.attempt?.pricing,b.attempt?.pricing,['input','cache','output','cacheWrite30m','cacheWrite12h'])||
    differentKnown(a.attempt?.pricing?.messages,b.attempt?.pricing?.messages,['endpoint','cacheWrite'])
}
function collectOperations(index,task,rt) {
  if(!rt.charges.some(c=>c?.windowSeq===1&&c.phase==='restore'))return
  const byId=index.get(task)??new Map()
  index.set(task,byId)
  for(const op of rt.toolOperations??[]){
    if(typeof op?.id!=='string'||!Array.isArray(op.calls))continue
    const saved=byId.get(op.id)
    if(!saved){byId.set(op.id,{...op,calls:[...op.calls]});continue}
    if(differentKnown(saved,op,['name','source','actor','capability','goal']))saved.conflicting=true
    if(saved.phase!=='CONFIRMED')saved.phase=op.phase
    const known=new Set(saved.calls.map(c=>tuple(c.window,c.generation,c.session,c.turn,c.step,c.callId)))
    for(const c of op.calls){
      const key=tuple(c.window,c.generation,c.session,c.turn,c.step,c.callId)
      if(!known.has(key)){saved.calls.push(c);known.add(key)}
    }
  }
}
export function calibrate(files) {
  const charges=new Map(),conflicts=new Set(),life=new Map(),reads=new Map(),sources={databases:{},traceSnapshots:0,changedTraces:0}
  const groups=new Map(),all=group(),windowRoutes=new Map(),shadowRows=[],replay=createFreshnessReplay()
  const retainedShadow=new Map(),operationsByTask=new Map(),recoveryCharges=new Map()
  const get=key=>{if(!groups.has(key))groups.set(key,group());return groups.get(key)}
  const saveTask=t=>{
    const rt=t.runtime
    for(const c of rt.charges){
      if(!c?.id||!c.window)continue
      const key=tuple(t.id,c.window,c.id),prior=charges.get(key)
      if(prior&&contradicts(prior.c,c))conflicts.add(key)
      charges.set(key,{task:t.id,c:prior?combine(prior.c,c):c})
    }
    collectOperations(operationsByTask,t.id,rt)
  }
  for(const path of files.filter(isDatabaseFile)){
    const result=readColdDatabase(path,saveTask,(seq,v)=>{
      if(typeof v.task==='string'&&typeof v.window==='string'&&nat(v.generation)&&['activated','abandoned','blocked'].includes(v.outcome))
        life.set(tuple(v.task,v.window,v.generation,seq),{windowKey:tuple(v.task,v.window,v.generation),...Object.fromEntries(['outcome',...phaseNames].map(k=>[k,v[k]]))})
    },row=>{
      if(!row.task||!row.window||typeof row.at!=='string'||typeof row.cursor!=='string')return
      const key=tuple(row.task,row.window,row.at,row.goal,row.cursor)
      let signals
      try{signals=JSON.parse(row.signals)}catch{return}
      if(Array.isArray(signals))retainedShadow.set(key,{v1:signals.includes('outputWithoutProgress'),v2:row.signalV2===1,
        measuredV2:row.signalV2===0||row.signalV2===1,eligible:row.eligible==='eligible'})
    })
    count(sources.databases,result)
  }
  for(const ref of describeTraces(files.filter(traceFile))){
    const row=readTrace(ref.path)
    if(row?.hash!==ref.hash){sources.changedTraces++;continue}
    sources.traceSnapshots++
    saveTask(row.task)
    if(ref.decisions&&['jobs','operations','workers'].every(k=>Array.isArray(row.task.runtime[k]))){
      replay.addTask(row.task,(s,c)=>{shadowRows.push(s);get(route(c)).shadow.push(s)})
    }
  }
  for(const [key,{task,c}] of charges){
    if(conflicts.has(key))continue
    const k=route(c);addCharge(get(k),c);addCharge(all,c)
    if(operationsByTask.has(task)){
      const rows=recoveryCharges.get(task)??[];rows.push(c);recoveryCharges.set(task,rows)
    }
    if(c.actor==='main'&&!c.attempt?.auxiliary&&nat(c.attempt?.generation)){
      const id=tuple(task,c.window,c.attempt.generation),prior=windowRoutes.get(id)
      windowRoutes.set(id,prior===undefined||prior===k?k:unknownRoute)
    }
  }
  for(const [task,cs] of recoveryCharges){
    const ops=[...operationsByTask.get(task).values()]
    if(ops.some(op=>op.conflicting))continue
    for(const row of recoveryAttributions({charges:cs,toolOperations:ops})){
      reads.set(tuple(task,row.window,row.generation,row.operation),{...row,windowKey:tuple(task,row.window,row.generation)})
    }
  }
  for(const [items,key] of [[life,'life'],[reads,'reads']])for(const item of items.values()){
    get(windowRoutes.get(item.windowKey)??unknownRoute)[key].push(item);all[key].push(item)
  }
  const privateNames=[...new Set([...groups.keys()].map(k=>JSON.parse(k)[1]).filter(n=>n.startsWith('#')))].sort()
  const aliases=new Map(privateNames.map((key,i)=>[key,'M'+String(i+1).padStart(3,'0')]))
  const rows=[...groups].map(([k,g])=>{
    const [endpointCategory,model,protocol]=JSON.parse(k)
    return {endpointCategory,model:aliases.get(model)??model,protocol,...groupReport(g,shadowRows)}
  }).sort((a,b)=>a.endpointCategory.localeCompare(b.endpointCategory)||a.model.localeCompare(b.model)||a.protocol.localeCompare(b.protocol))
  const retained=[...retainedShadow.values()]
  return {schemaVersion:1,sources,uniqueCharges:charges.size,conflictingCharges:conflicts.size,measurements:groupReport(all,shadowRows),
    retainedSqliteShadow:{samples:retained.length,v1Target:retained.filter(x=>x.v1).length,withV2:retained.filter(x=>x.measuredV2).length,
      eligibleV2:retained.filter(x=>x.eligible).length,v2Target:retained.filter(x=>x.v2).length},
    freshness:replay.summary(),groups:rows,archive:calibrateArchive(files.filter(p=>basename(p).toLowerCase()==='ledger.json')),
    retentionBasis:'No attested provider-token reusable prefix and cache scope. Byte LCP and cached / input have separate denominators.'}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{
    const args=process.argv.slice(2),readStdin=args.includes('--stdin'),discover=args.includes('--discover-local')
    if(args.some(a=>a.startsWith('--')&&!['--stdin','--discover-local'].includes(a)))throw Error()
    const selected=readStdin?JSON.parse(readFileSync(0,'utf8')):[],direct=args.filter(a=>!a.startsWith('--'))
    if(!Array.isArray(selected)||!discover&&!selected.length&&!direct.length)throw Error()
    console.log(JSON.stringify(calibrate(calibrationInputs([...direct,...selected],discover)),null,2))
  }catch{console.error('Calibration could not read its local inputs or complete the aggregate.');process.exitCode=1}
}
