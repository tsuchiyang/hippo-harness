import type {GenerateOptions,LlmAdapter,StreamChunk} from '@deepseek-ai/dsh-llm'
import type {TaskId} from './state.ts'
import type {CognitionManager} from './cognition-manager.ts'
import {workingMessagePrefix,workingStateHeading} from './working-context.ts'
import {digest} from './continuity.ts'
import {canonical} from './tool-contract.ts'
import {ObservationLedger,type WindowRuntimeContext,observationTailIdentity} from './observation-controller.ts'
import {rememberLogical} from './wire-telemetry.ts'

type Messages=GenerateOptions['messages']
type ClosedReads=ReturnType<CognitionManager['closedToolProjection']>
function instructions(messages:Messages){
  const first=messages.findIndex(m=>m.role!=='system'&&m.role!=='developer')
  return first<0?messages.length:first
}

function projectClosedReads(messages:Messages,receipts:ClosedReads):Messages {
  if(!receipts.size)return messages
  return messages.map((m,i)=>{
    const r=receipts.get(i)
    if(!r||m.role!=='tool'||m.toolCallId!==r.call||m.content.some(b=>b.type!=='text'))return m
    const content=m.content.map(b=>b.type==='text'?b.text:'').join('\n')
    return digest(content)===r.digest?{...m,content:[{type:'text',text:r.label}]}:m
  })
}

const instructionSection=(system:GenerateOptions['system'],head:Messages)=>JSON.stringify([system,head])

const note=(text:string)=>({role:'user' as const,content:[{type:'text' as const,text}]})
function openThinkingRound(messages:Messages){
  if(messages.at(-1)?.role!=='tool')return false
  const call=messages.findLast(m=>m.role!=='tool')
  return call?.role==='assistant'&&call.source?.replayState!==undefined&&call.content.some(b=>b.type==='reasoning')
}
function withLiveState(step:Messages,text:string):Messages{
  const last=step.at(-1)
  // Keep the open signed round intact; only the last result gets a send-only text block.
  if(last?.role==='tool'&&openThinkingRound(step))
    return [...step.slice(0,-1),{...last,content:[...last.content,{type:'text',text:'\n'+text}]}]
  return [...step,note(text)]
}

export interface PrefixCacheFingerprint {
  instructionsDigest:string
  staticHeaderDigest:string
  historyPrefixDigest:string
  toolsOrderDigest:string
  toolChoiceDigest:string
}

function requestNote(m:Messages[number]|undefined){
  const block=m?.content[0]
  if(m?.role==='user'&&m.source===undefined&&m.id===undefined&&m.content.length===1&&block?.type==='text')return block.text
}

/** Describe the assembled request without modifying wire fields or retaining any conversation text. */
export function prefixCacheFingerprint(request:Readonly<GenerateOptions & {toolChoice?:unknown;tool_choice?:unknown}>):PrefixCacheFingerprint {
  const messages=request.messages,at=instructions(messages),header=requestNote(messages[at])
  const hasHeader=header?.startsWith('Hippo task contract · ')===true
  let prefix=messages
  const last=messages.at(-1),block=last?.content.at(-1)
  if(hasHeader&&requestNote(last)?.startsWith(workingStateHeading))prefix=messages.slice(0,-1)
  else if(hasHeader&&last?.role==='tool'&&block?.type==='text'&&block.text.startsWith('\n'+workingStateHeading)&&openThinkingRound(messages))
    prefix=[...messages.slice(0,-1),{...last,content:last.content.slice(0,-1)}]
  return {
    instructionsDigest:digest(instructionSection(request.system,messages.slice(0,at))),
    staticHeaderDigest:digest(hasHeader?header:''),
    historyPrefixDigest:digest(JSON.stringify(prefix)),
    toolsOrderDigest:digest(canonical(request.tools?.map(({name,description,parameters,deferLoading})=>({name,description,parameters,deferLoading})))),
    toolChoiceDigest:digest(canonical([request.toolChoice,request.tool_choice].filter(choice=>choice!==undefined))),
  }
}

/** Resume a persisted session without giving a replacement model the old conversation or replay cursor. */
function switchedStep(input:GenerateOptions,at:number,model:string){
  const messages=input.messages,head=messages.slice(0,instructions(messages))
  const step:GenerateOptions['messages']=[],calls=new Set<string>()
  if(at>=0)step.push(messages[at]!)
  for(const m of at<0?[]:messages.slice(at+1)){
    if(m.role==='assistant'&&m.source.model===model){
      const content=m.content.filter(b=>b.type==='tool-call')
      if(content.length){for(const c of content)calls.add(c.id);step.push({...m,content,source:{kind:'model' as const,provider:m.source.provider,model}})}
    }else if(m.role==='tool'&&calls.has(m.toolCallId))step.push(m)
  }
  return {head,step}
}

/** Keep private excerpts on the final authorized request, outside the persisted conversation. */
export function cognitionAdapter(adapter:LlmAdapter,manager:CognitionManager|undefined,task:TaskId,model:string,reader=false,sessionId?:string,signedViewId?:()=>string|undefined,
  context?:WindowRuntimeContext,describe?:(sessionId:string)=>{turn:number;step:number}):LlmAdapter{
  if(!manager)return adapter
  // One root adapter owns a window. Native child calls never read or update its projection.
  let closed:{session:string;goal:number|undefined;receipts:ClosedReads}|undefined
  const ledger=context?.observationLedger??new ObservationLedger()
  async function* stream(send:(input:GenerateOptions)=>AsyncIterable<StreamChunk>,input:GenerateOptions):AsyncIterable<StreamChunk>{
    const check=(messages:GenerateOptions['messages'])=>manager!.assertOutgoingAttachments(task,messages)
    const child=!!sessionId&&String(input.sessionId??'')!==sessionId,signed=signedViewId?.()
    const snapshot=signed?input.messages.find(m=>m.role==='user'&&m.id===signed):undefined
    const wasStale=!!snapshot?.content.some(b=>b.type==='text'&&b.text.split('\n').includes('Previous check is stale against the current project.'))
    // The ID of a native signed view comes from its verified window event. Only Host-generated records use our other ID prefix.
    const names=input.tools?.map(t=>t.name)??[]
    const clean=input.messages.filter(m=>!(m.role==='user'&&m.source?.kind==='user'&&m.id&&(m.id===signed||m.id.startsWith(workingMessagePrefix))))
    const {last,switched,goal}=!reader&&!child?manager!.wireScope(task,model,clean):{last:-1,switched:false,goal:undefined}
    let original=clean
    if(!reader&&!child&&!switched){
      const session=String(input.sessionId??sessionId??'')
      let projection=context?context.closedReads:closed
      if(!projection||projection.session!==session||projection.goal!==goal){
        projection={session,goal,receipts:manager!.closedToolProjection(task,clean,names,session)}
        if(context)context.closedReads=projection
        else closed=projection
      }
      original=projectClosedReads(clean,projection.receipts)
    }
    const active=switched&&last<0?original.findLastIndex(m=>manager!.currentRelay(task,sessionId,m)):last
    const boundary=instructions(original)
    const {head,step}=switched?switchedStep({...input,messages:original},active,model):{head:original.slice(0,boundary),step:original.slice(boundary)}
    const messages=[...head,...step]
    check(messages)
    const text=original[last]?.content.flatMap(block=>block.type==='text'?[block.text]:[])??[]
    let observation:{ledger:ObservationLedger;requestKey:string}|undefined
    if(sessionId&&input.sessionId===sessionId&&!input.purpose){
      let key=context?.keyFor(input)
      if(context&&describe&&!key){
        const step=describe(sessionId)
        key=context.bind(input,step.turn,step.step)
      }
      if(context&&key){context.observeRequest(input,key);observation={ledger,requestKey:key}}
      else if(!context)observation={ledger,requestKey:observationTailIdentity(input.messages)}
    }
    const result=await manager!.modelNote(task,model,names,text,reader,child,sessionId,input.signal,wasStale,observation)
    input.signal?.throwIfAborted()
    check(messages)
    if(result.context)manager!.assertPersonalContext(task,result.context)
    const tailFacts=!child&&!reader&&input.sessionId===sessionId&&!input.purpose?context?.rotationTail?.():''
    const state=tailFacts?result.state+'\n'+tailFacts:result.state
    const request={...input,messages:[...head,note(result.header),...withLiveState(step,state)]}
    if(switched)delete request.toolHistory
    if(!child&&!reader&&!input.purpose)try{
      const policy=instructionSection(request.system,head),history=JSON.stringify(step)
      const tail=openThinkingRound(step)?'\n'+state:state
      // Logical history excludes the leading instructions, static task header and live tail, including a tail appended to a signed tool result.
      rememberLogical(request.messages,{instructionsBytes:Buffer.byteLength(policy),staticHeaderBytes:Buffer.byteLength(result.header),
        historyPrefixBytes:Buffer.byteLength(history),dynamicTailBytes:Buffer.byteLength(tail),
        projectedClosedReads:original.reduce((n,m,i)=>n+Number(m!==clean[i]),0),
        instructionsDigest:digest(policy),staticHeaderDigest:digest(result.header),historyPrefixDigest:digest(history)})
    }catch{/* Logical diagnostics are optional for a sendable native request. */}
    yield* send(request)
  }
  // Preserve the actual provider's prepared route, including dynamic credentials, retry policy and image pricing.
  return new Proxy(adapter,{get(target,key){
    if(key==='stream')return (input:GenerateOptions)=>stream(options=>target.stream(options),input)
    if(key==='prepareCall')return async(...args:Parameters<LlmAdapter['prepareCall']>)=>{
      const call=await target.prepareCall(...args)
      return {...call,stream:(input:GenerateOptions)=>stream(options=>call.stream(options),input)}
    }
    const value=Reflect.get(target,key,target)
    return typeof value==='function'?value.bind(target):value
  }})
}
