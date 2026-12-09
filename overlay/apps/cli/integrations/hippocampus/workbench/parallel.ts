import { envelope,memoryHandoffParts,requireRef,type ExperimentArm } from './collaboration-contract.ts'
import { handoff,interpretation,currentHandoffProof,sameHandoffRequest,type Handoff } from './handoff.ts'
import {executionDirectory} from './peer-workspace.ts'
import {runMemoryHandoff,reconcileMemoryHandoff,type MemoryHandoffRequest} from './memory-handoff.ts'
import { uuidPattern } from './workspace-policy.ts'
import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { agentId, HippoError, peerMessageKinds, Store, string, terminal, verbatimString, type AgentId, type Peer, type PeerMail, type Snapshot, type Task, type TaskId } from './state.ts'
import { hash, inside, projectName, readBounded, samePath, utf8 } from './composition-files.ts'

type Wake = (task: TaskId) => void
const now = () => new Date().toISOString()
const delayLimit = 24 * 60 * 60 * 1000
type MailPart = {key:string;text:string;handoff?:Handoff}

function memoryPayload(arm:ExperimentArm|undefined,text:string) {
  if (arm==='D') return envelope(text,'payload')
  if (!arm && text.trimStart().startsWith('{')) {
    let data:Record<string,unknown>
    try {data=envelope(text,'payload')} catch {return}
    if (Object.hasOwn(data,'ref') && Object.hasOwn(data,'grant') && !Object.hasOwn(data,'raw')) return data
  }
}

export class ParallelAgents {
  private readonly writing = new Map<AgentId, Promise<void>>()

  /** A mailbox insertion and the recipient's transport write share this workspace-owned boundary. */
  beginWrite(task: TaskId, recipient: AgentId, included: ReadonlySet<string>): () => void {
    const missing = this.store.inbox(task).find(mail => !included.has(mail.id))
    if (missing) throw new HippoError('PEER_MAIL_SUPERSEDED', '尚未发送的请求缺少同伴来信 ' + missing.id)
    if (this.writing.has(recipient)) throw new HippoError('ATTEMPT_DUPLICATE', '收件方已有模型请求正在写出')
    const write = Promise.withResolvers<void>()
    this.writing.set(recipient, write.promise)
    return () => {
      if (this.writing.get(recipient) !== write.promise) return
      this.writing.delete(recipient)
      write.resolve()
    }
  }
  constructor(private store: Store, private home: string, private maxTasks: number, private wake: Wake) {}

  sendMemoryHandoff(task:TaskId,window:string,args:MemoryHandoffRequest){
    return runMemoryHandoff(this.store,this.home,task,window,args,
      (source,to)=>this.checkDeliveryRoom(source,to,window,1),
      (to,payload,metadata,commit)=>this.send(task,window,{to,text:payload,key:args.operation,handoff:metadata,kind:'request'},args.signal,commit))
  }
  reconcileMemoryHandoffs(task?:TaskId,id?:string){
    const tasks=task?[this.store.task(task)]:this.store.snapshot().tasks
    for(const row of tasks)for(const op of row.runtime?.toolOperations??[]){
      if(op.phase==='UNKNOWN'&&op.capability==='memory.handoff'&&(!id||id===op.id))
        reconcileMemoryHandoff(this.store,this.home,row,op)
    }
  }

  create(input: Record<string,unknown>, modelLabel: string,origin?:Peer['origin']) {
    const name=string(input.name,'Agent 名称',80), modelId=string(input.modelId,'模型',300)
    const path=string(input.project,'项目目录'), key=string(input.requestId,'请求编号',120)
    if (!isAbsolute(path)) throw new Error('请选择项目的绝对路径')
    const project=realpathSync.native(path)
    if (!statSync(project).isDirectory() || inside(this.home,project)) throw new Error('请选择工作台数据目录以外的项目目录')
    const access=input.access ?? 'draft'
    if (access!=='draft' && access!=='read') throw new Error('请选择有效的文件权限')
    const preset=input.preset ? string(input.preset,'DSH 预设',100) : undefined
    const limits:NonNullable<Peer['limits']>={}
    if (input.requestLimit!=null) {
      if (!Number.isSafeInteger(input.requestLimit)||Number(input.requestLimit)<1) throw new Error('请求上限须为正整数')
      limits.requests=Number(input.requestLimit)
    }
    if (input.usdLimit!=null) {
      if(typeof input.usdLimit!=='number'||!Number.isFinite(input.usdLimit)||input.usdLimit<0)throw new Error('费用上限须为非负数')
      limits.usd=input.usdLimit
    }
    const peers=this.store.snapshot().peers ?? [], prior=peers.find(p=>p.requestId===key)
    if (prior) {
      if (prior.name!==name || prior.modelId!==modelId || !samePath(prior.project,project) || prior.access!==access || prior.preset!==preset || prior.limits?.usd!==limits.usd || prior.limits?.requests!==limits.requests) throw new HippoError('REQUEST_ID_REUSED','创建请求已用于其他 Agent')
      return prior
    }
    if (peers.some(p=>samePath(p.project,project) && p.name===name && p.status!=='ended')) throw new Error('项目中已有同名 Agent')
    const peer: Peer={id:agentId(randomUUID()),name,modelId,modelLabel,project,requestId:key,access,limits,status:'enabled',...(origin?{origin}:{}),...(preset?{preset}:{})}
    this.store.backupBeforePeers()
    this.store.commit('peer.created',name,s=>{if(origin)this.store.creation(s,peer.id,origin.root,'peer',origin.depth);(s.peers??=[]).push(peer)})
    if(this.store.workspacePolicy)this.store.memory?.actor({space:this.store.workspacePolicy.id,agent:peer.id})
    return peer
  }

  assign(peer:Peer,goal:string,key:string,team=false){
    if(peer.status!=='enabled')throw new HippoError('COLLAB_TARGET','成员当前无法接单')
    if(peer.taskId&&!terminal(this.store.task(peer.taskId).state))throw new HippoError('COLLAB_BUSY','成员正在处理任务，请发送请求或稍后邀请')
    const requestId='assignment-'+key
    const t=this.store.submit(peer.id,goal.slice(0,72),[],requestId,this.maxTasks,[{from:'user',requestId,text:goal,time:now(),modelId:peer.modelId,modelLabel:peer.modelLabel,parentId:null,delivery:'pending'}],
      {peerId:peer.id,project:peer.project,prompt:goal,modelId:peer.modelId,modelLabel:peer.modelLabel,parentId:null,native:true,limits:peer.limits??{},team})
    this.wake(t.id);return {task:t.id,peer:peer.id}
  }
  /** Pure check shared by pre-admission and the synchronous acknowledgment commit. */
  checkAcknowledgment(taskId:TaskId,window:string,id:string,input:Record<string,unknown>){
    const t=this.store.task(taskId),m=this.store.snapshot().mail?.find(x=>x.id===id)
    if(t.state!=='working'||t.childId!==window||!m?.handoff||m.task!==t.id||m.recipient!==t.agentId||m.expires<=now()||m.targetGoal!==t.runtime?.goal||this.store.peer(t.agentId).status!=='enabled')throw new HippoError('ACK_SCOPE','Choose a handoff addressed to this active task.')
    if(m.phase!=='received')throw new HippoError('ACK_NOT_DELIVERED','This handoff has not reached your session. Use ack.message after its full quote arrives in your next model input.')
    const sender=this.store.task(m.senderTask),expiredProof=m.handoff.status==='verified'&&(sender.runtime?.goal!==m.goal||!currentHandoffProof(m.handoff,sender,executionDirectory(this.home,sender),this.home).complete)
    const policy=this.store.workspacePolicy
    const semantic=Object.hasOwn(input,'decision')
    let receipts:string[]|undefined
    if(semantic||['ACCEPTED','UNDERSTOOD'].includes(String(input.state))){
      const data=memoryPayload(policy?.experimentArm,m.text)
      if(policy&&data){
        requireRef(data.ref)
        if(typeof data.grant==='string')receipts=this.store.memory?.handoffRead({space:policy.id,agent:t.agentId},data.ref,data.grant)
        if(!receipts?.length)throw new HippoError('MEMORY_ACK','Pull the granted revision before acknowledging its meaning.')
      }else if(semantic){
        if(!m.receivedAt)throw new HippoError('ACK_NOT_DELIVERED','先在当前收件会话读取这条交接')
        receipts=['mail:'+m.id+':received']
      }
    }
    const a=interpretation(m,{...input,stale:input.stale===true||expiredProof}),last=m.acks?.at(-1)
    const prior=last?.state===a.state&&last.note===a.note&&JSON.stringify(last.commitment)===JSON.stringify(a.commitment)?last:undefined
    if(!prior&&last&&['ACCEPTED','REJECTED'].includes(last.state))throw new HippoError('ACK_FINAL','交接已有最终决定')
    return {a,prior,readReceipt:receipts?.[0],receipts}
  }
  acknowledge(taskId:TaskId,window:string,id:string,input:Record<string,unknown>){
    const {a,prior,readReceipt,receipts}=this.checkAcknowledgment(taskId,window,id,input)
    if(prior)return prior
    const evidence=readReceipt&&(a.commitment||['UNDERSTOOD','ACCEPTED'].includes(a.state))?{readReceipt,...(receipts&&receipts.length>1?{readReceipts:receipts}:{})}:{}
    const entry={...a,at:now(),window,...evidence}
    this.store.commit('handoff.ack',a.state,s=>{const row=s.mail!.find(x=>x.id===id)!;const log=row.acks??=[]
      if(!log.some(x=>x.state==='CONSUMED')&&a.state!=='CONSUMED')log.push({state:'CONSUMED',at:entry.at,window,note:''})
      if(!a.commitment&&a.state==='ACCEPTED'&&log.at(-1)?.state!=='UNDERSTOOD')
        log.push({state:'UNDERSTOOD',at:entry.at,window,note:'',...evidence})
      log.push(entry)},taskId)
    return entry
  }
  members(owner: AgentId) {
    const self=this.store.peer(owner)
    return this.store.peerDirectory().filter(p=>samePath(p.project,self.project) && p.status!=='ended')
      .map(({id,name,status})=>({id,name,status}))
  }

  /** Resolve within the sender's project in this workspace. Retired names still count for ambiguity. */
  resolveRecipient(owner: AgentId, address: unknown, allowSelf = false): AgentId {
    const text = string(address, '收件人', 120)
    const project = this.store.peer(owner).project
    const directory = this.store.peerDirectory().filter(peer => samePath(peer.project, project))
    let recipient = directory.find(peer => peer.id === text)
    if (!recipient && !uuidPattern.test(text.toLowerCase())) {
      const matches = directory.filter(peer => peer.name === text)
      if (matches.length > 1) throw new HippoError('PEER_AMBIGUOUS', 'Several peers have this display name. Choose a peer ID from hippo_peers.')
      recipient = matches[0]
    }
    if (!recipient || recipient.status === 'ended') throw new HippoError('PEER_MISSING', 'Choose a current recipient from hippo_peers in this workspace.')
    if (!allowSelf && recipient.id === owner) throw new HippoError('PEER_SELF', 'Choose another peer in this workspace.')
    return recipient.id
  }

  setStatus(id: AgentId, status: Peer['status']) {
    const peer=this.store.peer(id)
    if (peer.status==='ended' && status!=='ended') throw new Error('此 Agent 已结束')
    if (peer.status===status) return peer
    this.store.commit('peer.'+status,peer.name,s=>{
      s.peers!.find(p=>p.id===id)!.status=status
      if (status==='ended') for (const mail of s.mail??[]) if (mail.recipient===id && mail.phase==='queued') mail.phase='closed'
    })
    return this.store.peer(id)
  }

  async artifact(task: Task, cwd: string, path: string): Promise<NonNullable<PeerMail['artifact']>> {
    if (!projectName(path)) throw new Error('请选择当前草稿内的普通文本文件')
    const data=await readBounded(cwd,path), sha256=hash(data)
    utf8(data)
    const directory=join(this.home,'tasks',task.id,'peer-artifacts')
    await mkdir(directory,{recursive:true})
    try {await writeFile(join(directory,sha256),data,{flag:'wx'})}
    catch (e) {if (!(e instanceof Error && 'code' in e && e.code==='EEXIST') || hash(await readFile(join(directory,sha256)))!==sha256) throw e}
    return {path,sha256,bytes:data.length}
  }

  async readArtifact(owner: AgentId, id: string, offset: number) {
    const m=this.store.snapshot().mail?.find(m=>m.id===id && (m.recipient===owner || m.sender===owner))
    const a=m?.artifact
    if (!m || !a || !/^[0-9a-f]{64}$/u.test(a.sha256)) throw new Error('没有授权给此 Agent 的共享文件')
    const bytes=await readFile(join(this.home,'tasks',m.senderTask,'peer-artifacts',a.sha256))
    if(hash(bytes)!==a.sha256)throw new Error('共享证据摘要不符')
    return JSON.stringify({...a,text:utf8(bytes).slice(offset,offset+10000)})
  }

  /** Validate every material before inserting any mail, including after a pending recipient write. */
  prepareMessages(source:Task,to:string,keyInput:unknown,input:unknown,metadata?:unknown) {
    const key=string(keyInput,'消息键',160)
    const text=metadata ? verbatimString(input,'消息',8000) : string(input,'消息',8000)
    const w=this.store.workspacePolicy,arm=w?.experimentArm
    const cwd=executionDirectory(this.home,source)
    const h=metadata?handoff(w?.id??'legacy',source,to,key,metadata,cwd,this.home):undefined
    if(arm&&(!h||!['C','D'].includes(arm)))throw new HippoError('EXPERIMENT_PROTOCOL','Use the authorized structured handoff for this workspace.')
    let parts:MailPart[]=[{key,text,...(h?{handoff:h}:{})}]
    if(arm==='C'){
      let raw=text
      try{const data=JSON.parse(text);if(typeof data?.raw==='string')raw=data.raw}catch{/* A plain-text source may be sent verbatim. */}
      const sum=hash(Buffer.from(raw))
      if(!source.runtime?.toolOperations?.some(op=>op.capability==='file.read'&&op.phase==='CONFIRMED'&&op.fileDigest===sum))throw new HippoError('EXPERIMENT_PAYLOAD','Include the complete original text from a confirmed file read in payload or payload.raw.')
    }
    const payload=h && memoryPayload(arm,text)
    if (w && h && payload) {
      const memory=this.store.memory
      if (!memory) throw new HippoError('MEMORY_DENIED','Memory exchange unavailable')
      parts=memoryHandoffParts(text,payload,h.evidence_refs).map((p,i)=>{
        memory.checkHandoff({space:w.id,agent:source.agentId},{space:w.id,agent:to},p.ref,p.grant)
        const partKey=i===0?key:'material-'+hash(Buffer.from(JSON.stringify([key,p.ref.id,p.ref.revision])))
        return {key:partKey,text:p.text,handoff:handoff(w.id,source,to,partKey,{...envelope(metadata,'handoff'),evidence_refs:p.evidence},cwd,this.home)}
      })
      if(parts.length>12)throw new HippoError('HANDOFF_LIMIT','The handoff exceeds the conversation limit of 12 messages.')
    }
    const history=(this.store.snapshot().mail??[]).filter(m=>m.senderTask===source.id)
    const root=history.find(m=>m.key===key)
    const previous=root?.batchId ? history.filter(m=>m.batchId===root.id) : root?[root]:[]
    if ((root && (previous.length!==parts.length || previous.some((m,i)=>m.key!==parts[i]!.key || m.text!==parts[i]!.text ||
          m.recipient!==to || !sameHandoffRequest(m.handoff,parts[i]!.handoff)))) ||
        (!root && parts.some(p=>history.some(m=>m.key===p.key))))
      throw new HippoError('HANDOFF_KEY','消息键已用于另一条消息或另一组材料')
    return {text,parts,previous}
  }
  private checkDeliveryRoom(source:Task,to:AgentId,window:string,count:number,reply?:string){
    const snapshot=this.store.snapshot(),history=snapshot.mail??[],recipient=this.store.peer(to)
    if(snapshot.closing||snapshot.workspace&&snapshot.workspace.state!=='active')throw new HippoError('WORKSPACE_INACTIVE','工作区当前无法投递')
    if(!recipient.taskId&&snapshot.tasks.length>=this.maxTasks)throw new HippoError('TASK_LIMIT','工作区任务数量已达上限')
    const latestUser=source.messages.findLast(m=>m.from==='user')?.time??''
    const received=(m:PeerMail)=>m.recipient===source.agentId&&m.task===source.id&&(m.phase==='received'||m.targetWindow===window)
    const parent=reply?history.find(m=>m.id===reply&&received(m)):history.findLast(m=>received(m)&&m.time>=latestUser)
    if(reply&&!parent)throw new Error('回复必须引用当前 Agent 收到的消息')
    if(history.filter(m=>m.senderTask===source.id&&m.goal===source.runtime!.goal).length+count>32||
      parent&&history.filter(m=>m.correlation===parent.correlation).length+count>12)throw new HippoError('HANDOFF_LIMIT','已达到本轮自动通信上限，请用户继续')
    return parent
  }
  /** Sender, task, window and user permissions come from the executing DSH tool. */
  send(taskId: TaskId, window: string, args: {to:string; text:string; kind?:string; reply_to?:string; key:string; artifact?:PeerMail['artifact'];handoff?:unknown}, signal?: AbortSignal, commit?: (deposit:()=>void)=>void): ReturnType<typeof batchReceipt> | Promise<ReturnType<typeof batchReceipt>> {
    const address = agentId(string(args.to,'收件 Agent',120))
    signal?.throwIfAborted()
    const writing = this.writing.get(address)
    // Keep uncontended sends synchronous for existing mailbox callers. Revalidate after each wait.
    if (writing) return writing.then(() => this.send(taskId, window, args, signal,commit))
    const source=this.store.task(taskId), owner=this.store.peer(source.agentId)
    if (source.compose?.peerId!==owner.id || owner.status!=='enabled' || source.childId!==window || source.state!=='working') throw new Error('发件窗口已停止')
    const recipient=this.store.peer(address)
    if (recipient.id===owner.id || !samePath(recipient.project,owner.project)) throw new Error('收件 Agent 必须是本项目的一位同伴')
    const type=(args.kind??'message') as PeerMail['type']
    if (!peerMessageKinds.includes(type)) throw new Error('消息类型无效')
    const {parts,previous}=this.prepareMessages(source,recipient.id,args.key,args.text,args.handoff)
    if (previous.length) {
      if (previous.some(m=>m.type!==type || m.artifact?.sha256!==args.artifact?.sha256 || m.artifact?.path!==args.artifact?.path || args.reply_to && args.reply_to!==m.replyTo)) throw new Error('消息键已用于另一条消息')
      return batchReceipt(previous)
    }
    if (recipient.status==='ended') throw new Error('收件 Agent 已结束')
    const parent=this.checkDeliveryRoom(source,address,window,parts.length,args.reply_to)
    if (['reply','accept','decline','result','error'].includes(type) && parent?.sender!==recipient.id) throw new Error('请选择对应来信的发件人')
    const id=randomUUID(), time=now(), goal=source.runtime!.goal
    const sent:PeerMail[]=[]
    const deposit=(s:Snapshot,task:Task)=>{
      const rows=s.mail??=[]
      const first=(rows.findLast(m=>m.recipient===recipient.id)?.seq??0)+1
      for (const [index,part] of parts.entries()) {
        sent.push({id:index===0?id:randomUUID(),key:part.key,type,text:part.text,...(part.handoff?{handoff:part.handoff,acks:[]}:{}),
          ...(parts.length>1?{batchId:id}:{}),sender:owner.id,recipient:recipient.id,senderTask:taskId,senderWindow:window,goal,project:owner.project,
          conversation:[owner.id,recipient.id].sort().join('/'),correlation:parent?.correlation??id,...(parent?{replyTo:parent.id}:{}),
          targetGoal:task.runtime!.goal,...(args.artifact ? {artifact:args.artifact} : {}),
          seq:first+index,task:task.id,time,expires:new Date(Date.now()+delayLimit).toISOString(),phase:'queued'})
      }
      rows.push(...sent)
      if (recipient.status==='enabled' && ['completed','blocked'].includes(task.state)) {task.state='queued';task.stage='queued';task.error=null}
    }
    const write=()=>{
      if (recipient.taskId) {
        this.store.commit('peer.mail','已存入 '+recipient.name+' 的收件箱',s=>deposit(s,s.tasks.find(t=>t.id===recipient.taskId)!),recipient.taskId)
      } else {
        this.store.submit(recipient.id,'同伴来信',[],'peer-inbox-'+id,this.maxTasks,[],{prompt:'处理授权范围内的同伴来信',modelId:recipient.modelId,
          modelLabel:recipient.modelLabel,project:recipient.project,parentId:null,native:true,peerId:recipient.id,limits:recipient.limits??{}},deposit)
      }
    }
    if(commit)commit(write);else write()
    if (recipient.status==='enabled') this.wake(sent[0]!.task)
    return batchReceipt(sent)
  }

  bind(mail: PeerMail, window: string) {
    if (this.store.peer(mail.recipient).status!=='enabled') return false
    const expired=mail.expires<=now() || (['delegate','cancel'].includes(mail.type) && this.store.task(mail.task).runtime?.goal!==mail.targetGoal)
    this.store.commit(expired?'peer.expired':'peer.dispatch',expired?'同伴消息已过期':'正在投递同伴消息',s=>{
      const row=s.mail!.find(m=>m.id===mail.id)!
      if (row.phase==='queued') {if (expired) row.phase='expired'; else row.targetWindow=window}
    },mail.task)
    return !expired
  }

  received(mail: PeerMail, window: string) {
    if (!this.store.inbox(mail.task).some(m=>m.id===mail.id && m.targetWindow===window)) return
    this.store.commit('peer.received','DSH 已持久接收同伴来信',s=>{
      const row=s.mail!.find(m=>m.id===mail.id)!
      row.phase='received';row.receivedAt=now();row.targetWindow=window
      if(row.handoff)(row.acks??=[]).push({state:'RECEIVED',at:row.receivedAt,window,note:''})
      const target=s.tasks.find(t=>t.id===row.task)!
      target.messages.push({from:'peer',text:row.text,time:row.receivedAt,mailId:row.id,senderId:row.sender,window})
    },mail.task)
  }

  resume(peer: Peer) {
    if (!peer.taskId) return
    const task=this.store.task(peer.taskId)
    if (['interrupted','failed','canceled'].includes(task.state) || terminal(task.state) && this.store.inbox(task.id).length) {
      this.store.update(task.id,{state:'queued',stage:'queued',error:null},'peer.resume','继续当前 Agent 的任务')
    }
    this.wake(task.id)
  }
}
function receipt(m: PeerMail) {
  return {id:m.id,to:m.recipient,sequence:m.seq,phase:m.phase,correlation:m.correlation}
}
function batchReceipt(rows:PeerMail[]) {
  const first=receipt(rows[0]!)
  if (rows.length===1) return first
  return {...first,materials:rows.map(m=>({message:m.id,...envelope(m.text,'payload')}))}
}
