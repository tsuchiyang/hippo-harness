import { memoryAccess,resourceOptions } from './team-access.js';
import { renderExecutionTimeline } from './execution-timeline.js';
const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=String(text);if(cls)n.className=cls;return n;};
const button=(text,fn)=>{const b=node('button',text);b.type='button';b.onclick=fn;return b;};
const heading=(p,s)=>p.append(node('h3',s));
const short=v=>String(v??'—').slice(0,12);
const types=[['handoff.ack','确认'],['handoff','交接'],['peer.received','送达'],['peer.mail','消息'],['job.started','工具调用'],['job.settled','工具结果'],['tool.receipt','工具结果'],['verified','验证'],['verification','验证'],['merge','合入'],['approval','审批'],['interaction','审批'],['worker','委派'],['collaboration','协作'],['task.','任务']];
export async function mergeReview(request,t){
  const old=document.getElementById('merge-review');if(old?.open)return;
  const plan=await request({op:'merge.preview',taskId:t.id,reviewId:crypto.randomUUID()}),d=node('dialog',null,'team-sheet merge-sheet');d.id='merge-review';
  const top=node('header');top.append(node('h2','审阅项目变更'),button('关闭',()=>d.close()));d.append(top,node('p',plan.proof.test+' · '+(plan.proof.passed?'验证通过':'验证未通过')),node('small','操作 '+plan.operation));
  for(const f of plan.files){const details=node('details');details.append(node('summary',f.path),node('pre',f.diff));d.append(details);}
  const status=node('p');status.setAttribute('role','status');const approve=button('批准并合入',async()=>{approve.disabled=true;try{const r=await request({op:'merge.apply',taskId:t.id,operation:plan.operation,approved:true});status.textContent='已合入 · 回执 '+(r.detail.receipt??r.operation);}catch(e){status.textContent=e.message;}});approve.disabled=!plan.proof.passed;d.append(status,approve);document.body.append(d);d.onclose=()=>d.remove();d.showModal();
}
export function teamRoom({request,openPeer,manager,selectedPeer,memorySettings,inspectMemory,professional}){
  let d,space,snap,selected,seq=0,tab='members',body,latest;
  const tabs=new Map();
  const stat=(label,value)=>{const x=node('div');x.append(node('strong',value),node('span',label));return x;};
  const group=(rows,el)=>{if(rows.length)el.append(...rows);else el.append(node('p','暂无记录','team-muted'));};
  const render=async()=>{
    if(!d?.open||!space||!snap)return;
    const ticket=++seq;
    latest.textContent=space.name+(tab==='memory'?' · 海马体':' · 任务协作');
    for(const [key,control] of tabs)control.setAttribute('aria-pressed',String(key===tab));
    if(tab==='memory'){
      const panel=node('section');
      body.replaceChildren(panel);
      const peer=(snap.peers??[]).find(p=>p.id===selectedPeer());
      const task=peer&&snap.tasks.find(t=>t.id===peer.taskId);
      if(task?.runtime&&task.compose?.threadId)panel.append(button('查看当前 Agent 的学习与换窗',()=>{d.close();inspectMemory(task.compose.threadId);}));
      panel.append(button('记忆与学习设置',()=>{d.close();memorySettings();}));
      heading(panel,'记忆授权');
      if(!snap.peers?.length)panel.append(node('p','工作区内还没有 Agent 记忆记录。','team-muted'));
      else await memoryAccess(panel,space,snap,request,manager,professional());
      return;
    }
    const summary=await request({op:'resources.status'});if(ticket!==seq||!d.open)return;
    const taskBy=id=>snap.tasks.find(t=>t.id===id),peers=snap.peers??[],who=id=>peers.find(p=>p.id===id)?.name??id;
    body.replaceChildren();const jobs=snap.tasks,table=node('div',null,'team-table'),labels={peer:'Peer',worker:'Worker',native:'DSH SubAgent',lead:'任务负责人'};
    const status=v=>({enabled:'可接单',paused:'已暂停',ended:'已结束',working:'执行中',queued:'排队中',completed:'已完成',failed:'失败',blocked:'等待处理',returned:'已交付',stale:'目标已更新',canceled:'已取消',interrupted:'等待恢复'}[v]??v);
    const strips=node('div',null,'team-stats');strips.append(stat('活跃 Agent',summary.slots.filter(s=>s.held&&['peer','worker','subagent'].includes(s.kind)).length),stat('排队',jobs.filter(t=>t.state==='queued').length),stat('运行',jobs.filter(t=>t.state==='working').length),stat('待审批',jobs.filter(t=>t.runtime?.loop?.state==='WAITING_APPROVAL'||t.runtime?.interactions?.some(i=>i.status==='pending')).length),stat('失败与阻塞',jobs.filter(t=>['failed','blocked','interrupted'].includes(t.state)).length),stat('请求',summary.usage.requests));body.append(strips);
    const actors=peers.map(p=>({key:p.id,name:p.name,type:'peer',t:taskBy(p.taskId),model:p.modelLabel,state:p.status==='enabled'?(taskBy(p.taskId)?.state??'enabled'):p.status,session:taskBy(p.taskId)?.childId}));
    for(const t of jobs){
      if(!t.compose?.peerId)actors.push({key:t.id,name:t.title,type:'lead',t,model:t.compose?.modelLabel,state:t.state,session:t.childId});
      for(const w of t.runtime?.workers??[])actors.push({key:w.id,name:w.role,type:'worker',t,model:w.model??t.compose?.modelLabel,state:w.status,session:w.window,worker:w});
      for(const key of new Set([...(t.runtime?.charges??[]),...(t.runtime?.jobs??[])].map(v=>v.actor).filter(v=>v?.startsWith('native:'))))actors.push({key,name:'子任务 '+short(key.slice(7)),type:'native',t,model:t.compose?.modelLabel,state:t.state,session:key.slice(7)});
    }
    const href=(r)=>{selected=r.key;tab='detail';void render();};
    const addEntry=(parent,title,value)=>{const row=node('div',null,'team-line');row.append(node('b',title),node('span',value));parent.append(row);};
    if(tab==='members'){
      heading(body,'工作区成员与执行者');
      const header=node('div',null,'team-columns');for(const label of ['成员','类型','模型','当前任务','状态'])header.append(node('span',label));table.append(header);
      group(actors.map(r=>{const b=button('',()=>href(r));b.className='team-row';b.append(node('b',r.name),node('span',labels[r.type]),node('span',r.model??'—'),node('span',r.t?.title??'等待任务'),node('small',status(r.state)));return b;}),table);body.append(table);
      heading(body,'预算与资源');addEntry(body,'模型输入与输出',summary.usage.tokens.toLocaleString()+' tokens · 含未结算预留 '+summary.usage.unsettled+' 笔');addEntry(body,'传输用量',summary.usage.bytes.toLocaleString()+' B · 含预留');
      for(const s of summary.slots.filter(s=>!s.held))addEntry(body,'排队',s.kind+' · '+s.reason);
    }else if(tab==='graph'){
      heading(body,'协作关系');const edges=[];
      const edge=(from,relation,to)=>{const e=node('div',null,'team-edge');e.append(node('b',from),node('span',relation+' →'),node('b',to));edges.push(e);};
      for(const m of snap.mail??[])edge(who(m.sender),m.handoff?'交接 · '+(m.acks?.at(-1)?.state??m.phase):m.type,who(m.recipient));
      for(const a of actors){if(['worker','native'].includes(a.type))edge(who(a.t.agentId),labels[a.type]+' 委派',a.name);if(a.type==='peer'&&peers.find(p=>p.id===a.key)?.origin)edge(who(peers.find(p=>p.id===a.key).origin.parent),'创建',a.name);}
      for(const t of jobs){for(const dep of t.dependsOn)edge(taskBy(dep)?.title??dep,'前置任务',t.title);if(t.result?.publishedFiles?.length)edge(t.title,'已合入',t.result.publishedFiles.join('、'));}
      group(edges,body);
    }else if(tab==='resources'){heading(body,'全局资源配置');await resourceOptions(body,manager);
    }else if(tab==='timeline'){
      heading(body,'执行时间线');
      const taskControl=node('label','任务 ');
      const taskSelect=node('select');
      taskSelect.setAttribute('aria-label','按 Task 查看');
      taskSelect.append(new Option('选择任务',''),...[...jobs].reverse().map(job=>new Option(job.title,job.id)));
      const execution=node('section');
      const filter={};
      let load=0;
      taskSelect.onchange=()=>{
        const taskId=taskSelect.value, current=++load;
        filter.agent='';
        execution.replaceChildren();
        if(taskId)renderExecutionTimeline(execution,params=>request({op:'task.inspect',taskId,...params}),
          ()=>d.open&&ticket===seq&&load===current,filter);
      };
      taskControl.append(taskSelect);
      body.append(taskControl,execution);
      heading(body,'协作时间线');const feed=node('div');body.append(feed);
      let before;const more=button('较早记录',async()=>{more.disabled=true;try{
        const events=await request({op:'team.events',before});if(ticket!==seq)return;
        for(const e of events){const row=node('div',null,'team-event');row.append(node('time',new Date(e.time).toLocaleTimeString()),node('b',types.find(([k])=>e.type.includes(k))?.[1]??'状态'),node('span',e.detail));feed.append(row);}
        before=events.at(-1)?.seq;more.hidden=events.length<80;
      }catch(e){feed.append(node('p',e.message));}finally{more.disabled=false;}});body.append(more);await more.onclick();
    }else{
      const a=actors.find(x=>x.key===selected);if(!a){tab='members';return render();}
      heading(body,a.name);addEntry(body,labels[a.type],a.model??'—');addEntry(body,'工作区',space.name);addEntry(body,'Session',a.session??'尚未接单');addEntry(body,'当前任务',a.t?.title??'等待任务');addEntry(body,'协作关系',(snap.mail??[]).filter(m=>m.sender===a.key||m.recipient===a.key).map(m=>who(m.sender)+' → '+who(m.recipient)).join('，')||'暂无');
      const t=a.t,actor=a.type==='peer'||a.type==='lead'?'main':a.key,charges=(t?.runtime?.charges??[]).filter(c=>c.actor===actor);
      addEntry(body,'请求与 Token',String(charges.length)+' 笔 · '+charges.reduce((s,c)=>s+(c.input??0)+(c.output??0),0)+' tokens');
      if(a.type==='peer')body.append(button('进入 A2A协作',()=>{d.close();openPeer(a.key);}));
      if(t?.compose?.strategy&&t.state==='completed')body.append(button('审阅项目变更',()=>mergeReview(request,t).catch(e=>body.append(node('p',e.message)))));
      heading(body,'对话');const history=a.type==='native'?await request({op:'team.transcript',taskId:t.id,session:a.session}):a.worker?.messages??t?.messages??[];if(ticket!==seq)return;for(const m of history)if(!m.toolCallId)addEntry(body,m.from,m.text);
      heading(body,'工具与证据');for(const j of t?.runtime?.jobs??[])if(j.actor===actor)addEntry(body,j.name+' · '+j.status,[j.path??j.command??j.label,j.id].join(' · '));
      heading(body,'任务记录');for(const task of jobs.filter(v=>a.type==='peer'?v.agentId===a.key:v.id===t?.id))addEntry(body,task.state,task.title);
    }
  };
  const safe=()=>{
    const pending=render(), ticket=seq;
    void pending.catch(e=>{if(d?.open&&ticket===seq)body.append(node('p',e.message));});
  };
  return {
    open(initialTab='members'){
      if(!space||!snap)return false;
      if(!d){
        d=node('dialog',null,'team-sheet');
        d.id='team-room';
        const head=node('header'), nav=node('nav');
        latest=node('h2');latest.id='team-room-heading';d.setAttribute('aria-labelledby',latest.id);
        head.append(latest,button('关闭',()=>d.close()));
        nav.setAttribute('aria-label','协作视图');
        for(const [key,label] of [['members','成员'],['graph','关系图'],['timeline','时间线'],['memory','记忆授权'],['resources','资源']]){
          const control=button(label,()=>{tab=key;safe();});
          if(key==='resources')control.dataset.professionalOnly='';
          tabs.set(key,control);nav.append(control);
        }
        body=node('section');d.append(head,nav,body);document.body.append(d);
      }
      tab=initialTab;
      if(!d.open)d.showModal();
      safe();
      return true;
    },
    update(s,w){snap=s;space=w;if(d?.open&&!['timeline','memory','resources'].includes(tab))safe();}
  };
}
