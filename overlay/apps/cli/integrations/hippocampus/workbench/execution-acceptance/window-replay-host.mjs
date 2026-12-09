import {EventEmitter} from 'node:events'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {Context} from '@deepseek-ai/cordis'
import {createScope} from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime,{defineTool} from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'

/** An ID replays an archived session. Project options drive native setup and multiple tracked sessions offline. */
export function replayHost(cwd, id) {
  if(typeof id==='object')return projectReplay(cwd,id)
  const listeners = new Map(), events = [], calls = []
  let saved = true
  const session = {id, header:{cwd}, snapshotEvents:()=>[...events]}
  const agent = {
    session, ctx:{}, inbox:{nextTurn:[],nextStep:[]}, model:{select(){}},
    followup:msg=>calls.push(['submit',msg.id]), steer:msg=>calls.push(['steer',msg.id]),
    inject:()=>calls.push(['context']), cancel:cause=>calls.push(['cancel',cause.kind]),
    async whenIdle(){calls.push(['wait'])},
  }
  function handle(action, ref) {
    if(ref!==id)throw Error('wrong session')
    calls.push([action,ref])
    return {agent,async dispose(){calls.push(['dispose'])}}
  }
  const context = {
    get(name){return this[name]},
    on(name, callback){listeners.set(name,callback);return ()=>listeners.delete(name)},
    llm:{registerAdapter(){return ()=>calls.push(['unregister'])}},
    agents:{create:q=>handle('open',q.sessionId),resume:q=>handle('resume',q.resumeSessionId)},
    agentPresets:{defaultId:'default',composedPreset(){},serviceFor(){}},
    sessions:{async flush(){calls.push(['flush',saved]);return saved}},
    sessionPersistence:{async open(){return {async read(){return {events}},async close(){}}}},
  }
  return {context, calls, models:{native:{adapter:()=>({})}},session,agent,
    flushable(value){saved=value},emit(event){events.push(event);listeners.get('session/event')?.(session,event)}}
}

// Desktop owns this global name. A project setup restricts it before assembling its real scoped tools.
function inertTool(name){
  return defineTool({name,description:'Offline replay control.',parameters:{},output:{schema:{type:'string'},render:()=>[]},
    execute(){throw Error('An offline replay cannot execute this tool')}})
}

function projectReplay(cwd,options){
  const events=new EventEmitter(),opened=[],inspected=[]
  const file=id=>join(options.logs,id+'.json')
  const get=id=>opened.findLast(w=>w.id===id)
  const persist=w=>writeFileSync(file(w.id),JSON.stringify(w.session.snapshotEvents()))
  const models={native:{adapter:()=>({})},async connection(){
    return {model:'replay-model',contextWindow:options.capacity,textOnly:options.textOnly,
      complete(){throw Error('An offline replay cannot call a model')}}
  }}
  const context={
    on(name,listener){events.on(name,listener);return ()=>events.off(name,listener)},
    agentPresets:{defaultId:'default',async mount(){},composedPreset(){},serviceFor(){}},
    get(name){return this[name]??options.services?.[name]},
    llm:{registerAdapter(){return ()=>{}}},
    agents:{get:id=>get(id)?.agent,create:q=>open(q.sessionId,q),resume:q=>open(q.resumeSessionId,q,true)},
    sessions:{async flush(session){
      const w=get(session.id)
      persist(w);w.flushCount++;await options.onFlush?.(w,w.flushCount)
      return true
    }},
    sessionPersistence:{async open(id,access){
      if(access!=='read')throw Error('Replay session inspection requires read access')
      inspected.push(id)
      return {inheritedEventCount:0,async read(){return {events:existsSync(file(id))?JSON.parse(readFileSync(file(id),'utf8')):[]}},async close(){}}
    }},
  }
  async function open(id,q,resume=false){
    const single=replayHost(cwd,id),{agent,session}=single,memory=q.agentOptions.hippocampus,inputs=[],idle=Promise.withResolvers()
    const w={id,generation:memory.generation,agent,session,inputs,idle,assemblies:[],flushCount:0,resume,closed:false,
      get sent(){return inputs.length>0},emit:(type,data)=>single.emit({type,data,seq:session.snapshotEvents().length}),
      stream:frame=>events.emit('agent/assistant-stream',{agent,frame}),
      async admit(request,cause){
        const modelSelection=agent.model.current(),step={agent,scope:agent,modelSelection,signal:q.signal}
        const toolSet=await agent.ctx.tools.resolve(step)
        try{
          const assembly=await agent.ctx.systemPrompt.assemble({...step,toolSet})
          return memory.admitRequest({...request,tools:assembly.tools},session,cause)
        }finally{toolSet.dispose()}
      },
      addTool:name=>agent.ctx.tools.register(inertTool(name))}
    single.context.on('session/event',(_,event)=>events.emit('session/event',session,event))
    if(resume&&existsSync(file(id)))for(const event of JSON.parse(readFileSync(file(id),'utf8')))single.emit(event)
    w.emit('hippocampus/window',{task:memory.task,generation:memory.generation,window:id})
    session.deriveMessages=()=>[...inputs]
    session.requestContext=()=>({contextWindow:options.capacity})
    session.requestHeader=()=>({tools:w.assemblies.at(-1)?.tools??[]})
    let selection
    agent.model={select:value=>{selection=value},current:()=>selection}
    agent.followup=agent.steer=message=>{inputs.push(message);w.emit('user/message',message)}
    agent.whenIdle=()=>idle.promise
    const root=new Context()
    opened.push(w);persist(w)
    try{
      // Resolve and assemble the same DSH ToolRuntime, SystemPrompt and native wire representation as the executor.
      await root.plugin(class ReplayPrompt extends SystemPrompt{
        async assemble(context){
          const result=await super.assemble(context)
          if(context.scope===agent)w.assemblies.push({afterFlush:w.flushCount,tools:result.tools,route:{...context.modelSelection}})
          return result
        }
      })
      await root.plugin(ToolRuntime)
      await root.plugin(NativeToolExecutor)
      const services={skills:{register(){},list:()=>[]},...options.services}
      for(const [name,service] of Object.entries(services)){root.provide(name);root.set(name,service)}
      await root.plugin(Object.assign(inner=>{
        inner.tools.register(inertTool('hippo_a2a'))
        agent.ctx=createScope(inner,agent).ctx
      },{inject:['tools','systemPrompt',...Object.keys(services)]}))
      await options.onCreate?.(w)
      await q.setup(agent.ctx,agent)
      return {agent,async dispose(){w.closed=true;await root.fiber.dispose()}}
    }catch(error){w.closed=true;await root.fiber.dispose();throw error}
  }
  return {context,models,opened,inspected}
}
