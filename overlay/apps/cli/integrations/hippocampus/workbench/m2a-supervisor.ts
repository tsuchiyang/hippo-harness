import type { ComposerInputs } from './composer-input.ts'
import type { ChatHandoffs } from './m2a-service.ts'
import type { HandoffBinding, HandoffIntents } from './handoff-intents.ts'
import { HippoError, string } from './state.ts'
import type { WorkspaceCatalog } from './workspace-catalog.ts'
import type { WorkspaceHosts } from './workspace-hosts.ts'

type Body=Record<string,unknown>
const actions=new Set(['m2a.targets','m2a.dispatch','m2a.amend','m2a.cancel','m2a.resume','m2a.policy','m2a.ready','m2a.redeliver'])

/** The desktop authenticates both ends. An origin may bind only its own saved revision. */
export class M2ASupervisor {
  private readonly deliveries=new Map<string,Promise<unknown>>()
  private closing=false
  private readonly stop=new AbortController()
  constructor(private readonly catalog:WorkspaceCatalog,private readonly hosts:WorkspaceHosts,
    private readonly local:ChatHandoffs,private readonly intents:HandoffIntents,private readonly inputs:ComposerInputs,
    private readonly model:{exportRoute:(id:string)=>unknown;inheritRoute:(route:unknown,requireSameAccount:boolean)=>Promise<unknown>}){}
  handles(op:unknown){return actions.has(String(op))}
  private internal(space:string,op:string,body:Body){
    const request={...body,op:'host.m2a-'+op}
    return space==='legacy'?this.local.supervise(request):this.hosts.control(this.catalog.get(space),request,this.stop.signal)
  }
  private async route(source:string,target:string,model:string){
    if(source===target||!model.startsWith('dsh:'))return
    const route=source==='legacy'?this.model.exportRoute(model):await this.hosts.control(this.catalog.get(source),{op:'host.model-export',modelId:model})
    if(target==='legacy')await this.model.inheritRoute(route,true)
    else await this.hosts.control(this.catalog.get(target),{op:'host.model-inherit',route,requireSameAccount:true})
  }
  private async deliver(b:HandoffBinding,amend?:Body){
    const target=b.spec.target
    if(!amend&&(b.taskId||this.intents.cancelled(b.key)))return this.intents.receipt(b)
    const material=await this.internal(b.source,'material',{key:b.key,...(amend?{amend}:{})})
    await this.route(b.source,target,b.spec.modelId)
    let file=material.file
    let inputs=material.inputs
    if(target!==b.source){
      const copy=(data:Parameters<ComposerInputs['save']>[0])=>target==='legacy'?this.inputs.save(data):this.hosts.upload(this.catalog.get(target),data,this.stop.signal)
      this.intents.assertDeliverable(b.key)
      const upload={name:file.name,mediaType:'application/octet-stream',bytes:Buffer.from(material.text,'utf8')}
      file=await copy(upload)
      inputs=[]
      for(const item of material.inputs){
        const digest=(item.kind==='image'?item.image:item.file).attachmentId
        const data=await this.internal(b.source,'input',{key:b.key,digest,...(amend?{amend}:{})})
        this.intents.assertDeliverable(b.key)
        inputs.push(await copy({name:data.name,mediaType:data.mediaType,bytes:Buffer.from(data.data,'base64')}))
      }
    }
    const receipt=await this.internal(target,'receive',{key:b.key,file,inputs,...(amend?{amend:{requestId:material.requestId,digest:material.digest,original:amend.requestId}}:{})})
    if(amend)return this.intents.amended(b,string(amend.requestId,'修订编号',120))
    return receipt
  }
  private send(b:HandoffBinding,amend?:Body){
    const key=b.key+'/'+(amend?String(amend.requestId):'initial')
    const prior=this.deliveries.get(key)
    if(prior)return prior
    const pending=this.deliver(b,amend).catch(error=>{
      if(amend||this.closing)throw error
      this.intents.defer(b,error instanceof Error?error.message:'等待目标工作区')
      return this.intents.receipt(b)
    }).finally(()=>this.deliveries.delete(key))
    this.deliveries.set(key,pending)
    return pending
  }
  async action(source:string,body:Body){
    if(body.op==='m2a.targets')return {current:source,spaces:[{id:'legacy',name:'主工作台'},...this.catalog.list().map(s=>({id:s.id,name:s.name}))]}
    if(body.op==='m2a.ready')return this.send(await this.internal(source,'ready',body) as HandoffBinding)
    if(body.op==='m2a.dispatch'||body.op==='m2a.policy'){
      const target=body.target==null?source:string(body.target,'目标工作区',80)
      if(target!=='legacy')this.catalog.get(target)
      if(body.op==='m2a.policy')return this.internal(source,'policy',{...body,target})
      const binding=await this.internal(source,'accept',{...body,target}) as HandoffBinding
      return this.send(binding)
    }
    const b=await this.internal(source,'bound',body) as HandoffBinding
    if(body.op==='m2a.redeliver')return this.send(b)
    if(body.op==='m2a.amend'){
      if(!b.taskId)throw new HippoError('HANDOFF_PENDING','请等待目标任务接收原版本')
      const {amendment}=await this.internal(source,'material',{key:b.key,amend:body})
      const original=string(amendment.original,'修订编号',120)
      if(amendment.delivered)return this.intents.amended(b,original)
      return this.send(b,{...body,requestId:original})
    }
    if(body.op==='m2a.cancel'){
      this.intents.requestCancel(b)
      await this.deliveries.get(b.key+'/initial')
      const current=this.intents.byKey(b.key)!
      if(!current.taskId)return this.intents.receipt(current)
    }
    return this.internal(b.spec.target,'control',{key:b.key,action:body.op==='m2a.cancel'?'cancel':'resume'})
  }
  async deliverPending(){
    for(const key of this.intents.pending()){
      if(this.closing)return
      const b=this.intents.byKey(key)
      if(b)await this.send(b)
    }
  }
  async recover(){
    await this.deliverPending()
    for(const b of this.intents.cancellations()){
      if(this.closing)return
      try{await this.internal(b.spec.target,'control',{key:b.key,action:'cancel'})}catch{/* Keep the cancellation for the next time the original host opens. */}
    }
  }
  async close(){this.closing=true;this.stop.abort();await Promise.allSettled(this.deliveries.values())}
}
