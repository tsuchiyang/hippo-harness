/** Contracts shared by the desktop and the executing DSH tool. Validation has no side effects. */
import {HippoError} from './state.ts'
import type {Ref} from './memory-exchange.ts'

export type ExperimentArm='A'|'B'|'C'|'D'
export function experimentArm(value:unknown):ExperimentArm|undefined {
  if(value===undefined)return
  if(value==='A'||value==='B'||value==='C'||value==='D')return value
  throw new HippoError('EXPERIMENT_ARM','Expected A, B, C or D')
}
const tree=new Set(['subagent','subagent_fork','list_subagent_models','list_agents','send_message','wait_agent'])
const peer=new Set(['hippo_peers','hippo_inbox','hippo_handoff','hippo_ack'])
export function armAllows(arm:ExperimentArm|undefined,name:string){
  if(!arm)return true
  if(tree.has(name))return arm==='B'
  if(peer.has(name))return arm==='C'||arm==='D'
  if(name==='hippo_memory')return arm==='D'
  return !['hippo_message','hippo_delegate','hippo_integrate','hippo_collaborate','hippo_a2a'].includes(name)
}
export function envelope(value:unknown,field:string):Record<string,unknown>{
  if(typeof value==='string'){
    try {value=JSON.parse(value)} catch {throw new HippoError('COLLAB_SCHEMA',field+' must be a JSON object, with quoted keys.')}
  }
  if(!value||typeof value!=='object'||Array.isArray(value))throw new HippoError('COLLAB_SCHEMA',field+' must be an object.')
  return value as Record<string,unknown>
}
const uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu
export function requireRef(value:unknown):asserts value is Ref{
  const r=value as Partial<Ref>|null
  if(!r||typeof r!=='object'||Array.isArray(r)||typeof r.id!=='string'||!uuid.test(r.id)||!Number.isSafeInteger(r.revision)||r.revision!<1||typeof r.sha!=='string'||!/^[a-f0-9]{64}$/u.test(r.sha))
    throw new HippoError('MEMORY_REF','ref must be the complete publish result {id,revision,sha}. Supply the UUID, a positive integer revision and its 64-character SHA-256.')
}
function invalid(field:string):never{throw new HippoError('MEMORY_ARGUMENT','Invalid '+field+'. Check the action schema before retrying.')}
function identifier(value:unknown,field:string){if(typeof value!=='string'||!uuid.test(value))invalid(field);return value}

/** Decode the formal memory materials of one send. Ordinary evidence notes confer no access. */
export function memoryHandoffParts(text:string, data:Record<string,unknown>, evidence:string[]) {
  const fail=():never=>{throw new HippoError('EXPERIMENT_PAYLOAD','Send one primary {ref,grant} and optional materials:[{ref,grant}]. Each material needs its own recipient grant.')}
  if (Object.keys(data).some(k=>!['ref','grant','selection','materials'].includes(k))) fail()
  const pins=new Map<string,{ref:Ref;grant:string}>()
  const notes:string[]=[]
  function add(value:Record<string,unknown>) {
    requireRef(value.ref)
    const {id,revision,sha}=value.ref, grant=identifier(value.grant,'handoff.grant')
    const ref={id,revision,sha}, key=id+'/'+revision, prior=pins.get(key)
    if (prior && (prior.grant!==grant || prior.ref.sha!==sha)) fail()
    if (!prior) pins.set(key,{ref,grant})
  }
  add(data)
  if (data.materials!==undefined) {
    if (!Array.isArray(data.materials) || data.materials.length>32) return fail()
    for (const material of data.materials) {
      const value=envelope(material,'material')
      if (Object.keys(value).some(k=>k!=='ref'&&k!=='grant')) fail()
      add(value)
    }
  }
  for (const note of evidence) {
    if (!/\bgrant\s*=|\bref\s*=\s*\{/iu.test(note)) { notes.push(note);continue }
    // Earlier clients quoted a labeled serialized pin in evidence_refs.
    const match=/^(?:[^=;{}]*:\s*)?ref\s*=\s*(\{[^{}]+\})\s*;\s*grant\s*=\s*(\S+)$/iu.exec(note.trim())
    if (!match) return fail()
    add({ref:envelope(match[1],'ref'),grant:match[2]})
  }
  const parts=[...pins.values()]
  return parts.map(({ref,grant},index)=>({
    ref,grant,
    text:parts.length===1 && data.materials===undefined ? text : JSON.stringify({ref,grant,...(index===0&&data.selection!==undefined?{selection:data.selection}:{})}),
    evidence:parts.length===1?evidence:index===0&&notes.length?notes:['ref='+JSON.stringify(ref)+'; grant='+grant]
  }))
}
function names(v:unknown):string[]{
  if(v===undefined)return []
  if(!Array.isArray(v)||v.length>100||v.some(p=>typeof p!=='string'||!/^[-\w.]{1,64}$/u.test(p)))invalid('parts (array of fragment names)')
  return v as string[]
}
export function memoryRequest(value:unknown){
  const b=envelope(value,'request')
  switch(b.action){
    case 'publish': {
      if(typeof b.path!=='string'||!b.path.trim())invalid('publish.path')
      if(b.previous!==undefined)requireRef(b.previous)
      const fragments:Record<string,{start:number,end:number}>=Object.create(null)
      const entries=Object.entries(b.parts===undefined?{}:envelope(b.parts,'publish.parts'))
      if(entries.length>100)invalid('publish.parts')
      for(const [name,value] of entries){
        const f=envelope(value,'range')
        if(!/^[-\w.]{1,64}$/u.test(name)||typeof f.start!=='number'||typeof f.end!=='number'||!Number.isSafeInteger(f.start)||!Number.isSafeInteger(f.end)||f.start<0||f.end<=f.start)invalid('publish byte range')
        fragments[name]={start:f.start,end:f.end}
      }
      return {action:'publish' as const,path:b.path,parts:fragments,previous:b.previous}
    }
    case 'grant': {
      requireRef(b.ref)
      const to=b.to,parts=names(b.parts)
      if(typeof to!=='string'||!to.trim()||to.length>120)invalid('grant.to')
      if(b.rights!=='READ'&&b.rights!=='READ_SELECTED_FRAGMENTS'||b.rights==='READ_SELECTED_FRAGMENTS'&&!parts.length)invalid('grant.rights/parts')
      if(typeof b.expires!=='number'||!Number.isSafeInteger(b.expires)||b.expires<=Date.now())invalid('grant.expires (future Unix milliseconds)')
      return {action:'grant' as const,to,ref:b.ref,rights:b.rights,parts,expires:b.expires}
    }
    case 'pull': requireRef(b.ref);return {action:'pull' as const,ref:b.ref,grant:identifier(b.grant,'pull.grant'),parts:names(b.parts)}
    case 'revoke':return {action:'revoke' as const,grant:identifier(b.grant,'revoke.grant')}
    case 'receipts':return {action:'receipts' as const}
    default: return invalid('action (publish, grant, pull, revoke or receipts)')
  }
}
const str={type:'string'} as const
const required={type:'string',required:true} as const
export const recipientAddress={type:'string',description:'Stable Agent ID or exact, unique display name in this workspace. Use hippo_peers to list recipients.'} as const
const strings={type:'array',items:str,required:true} as const
const pin={type:'object',additionalProperties:false,properties:{id:required,revision:{type:'integer',required:true},sha:required}} as const
const props={intent:required,target:required,status:required,base_revision:str,changed_files:strings,constraints:strings,evidence_refs:strings,unresolved:strings,required_action:required} as const
/** Previously saved tool calls carry serialized objects. Keep replay support while advertising structured fields. */
const legacy={type:'string',description:'Compatibility form: serialized JSON object.'} as const
export const handoffSchema={oneOf:[{type:'object',additionalProperties:false,properties:props},legacy],required:true} as const
const finish={type:'boolean',description:'With a final accepted commitment, submit this same reply for the ordinary task verification.'} as const
const commitment={type:'object',additionalProperties:false,properties:{decision:{...required,enum:['accept','clarify','reject']},next_action:required,scope:{oneOf:[{type:'string',enum:['as-assigned']},{type:'array',items:str}],required:true},verification:required,ambiguity:str,finish_after_ack:finish}} as const
const oldAck={type:'object',additionalProperties:true,properties:{state:required,confirm_understanding:{type:'boolean'},finish_after_ack:finish,target:str,base_revision:str,required_action:str,status:str,constraints:{type:'array',items:str},unresolved:{type:'array',items:str},evidence_refs:{type:'array',items:str},note:str}} as const
export const ackSchema={oneOf:[commitment,oldAck,legacy],required:true} as const
const memoryReference={oneOf:[pin,{type:'string',description:'Task-local memory handle such as M1.'}]} as const
export const memorySchema={oneOf:[{type:'object',additionalProperties:false,properties:{action:{type:'string',enum:['publish','grant','pull','revoke','receipts'],required:true},path:str,ref:memoryReference,previous:memoryReference,to:recipientAddress,rights:{type:'string',enum:['READ','READ_SELECTED_FRAGMENTS']},expires:{type:'integer',description:'Future Unix timestamp in milliseconds'},grant:{...str,description:'Task-local grant handle such as G1 or canonical grant ID.'},parts:{oneOf:[{type:'array',items:str},{type:'object',additionalProperties:true}]}}},legacy],required:true} as const

