import { teamRoom } from './team-room.js';
import { workspaceBoard } from './workspace-board.js';

export const workspacePrefix = location.pathname.match(/^\/w\/[^/]+/u)?.[0] || '';
const states = {active:'可接单',paused:'已暂停接单',archived:'已归档'};
const taskStates = {working:'执行中',queued:'排队中',completed:'已完成',canceled:'已停止',failed:'失败',interrupted:'等待恢复',blocked:'等待核对',cancelling:'停止中'};
const mailStates = {queued:'已入信箱',received:'已接收',expired:'已过期',closed:'已关闭'};

export function workspacePanel({$,desktop,request,peers,reconcile,save,currentTask,openThread,memorySettings,inspectMemory,professional}) {
  let space, currentState='active', creating=false, switching=false, key='', last='';
  const select=$('peer-workspace-select'), create=$('peer-workspace-add'), manage=$('peer-workspace-manage');
  const state=$('peer-workspace-state'), controls=[select,create,manage];
  const overview=$('workspace-overview'), teamOpen=$('team-open'), masthead=overview.parentElement;
  const tools=$('peer-workspace-tools');
  const team=teamRoom({request,manager,openPeer:id=>peers.open(id),selectedPeer:()=>peers.selection(),memorySettings,inspectMemory,professional});
  const currentId=()=>space?.id??'legacy';
  const isCurrent=snapshot=>(snapshot.workspace?.id??null)===(space?.id??null);
  const showBoard=workspaceBoard({manager,enter:open,create:()=>dialog(true)});
  $('nav-workspaces').onclick=showBoard;
  $('peer-workspace-board').onclick=showBoard;
  let linkedTask;

  function displayState(message) {
    state.textContent=message;state.hidden=!message;
  }
  function setPeerMode(active) {
    const parent=active?tools:masthead;
    if(overview.parentElement!==parent){
      overview.open=false;
      parent.append(teamOpen,overview);
    }
    overview.hidden=!last||(!space&&!active);
  }
  function list(id,items) {
    $(id).replaceChildren(...items.map(item=>{
      const li=document.createElement('li');
      if(typeof item==='string')li.textContent=item;else li.append(item);
      return li;
    }));
  }
  function links(id,items,empty) {
    const entries=items.length?items:[{key:'empty',label:empty}];
    reconcile($(id),entries,entry=>entry.key,entry=>{
      const row=document.createElement('li');
      const link=document.createElement(entry.thread?'button':entry.href?'a':'span');
      if(entry.thread)link.type='button';
      row.append(link);
      return row;
    },(row,entry)=>{
      const link=row.firstElementChild;
      link.textContent=entry.label;
      if(entry.href)link.setAttribute('href',entry.href);
      if(entry.thread)link.onclick=()=>{
        overview.open=false;
        openThread(entry.thread,entry.task);
      };
    });
  }
  const failure=e=>{$('workspace-error').textContent=e.message;};
  async function manager(body,prefix='') {
    const r=await fetch(prefix+'/api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),redirect:'error'});
    const value=await r.json();if(!r.ok)throw Error(value.error?.message||'工作区操作失败');return value;
  }
  async function open(id,task,output) {
    if(switching)return;
    switching=true;
    for(const control of controls)control.disabled=true;
    try{
      if(!await save())throw Error('当前草稿尚未保存，请重试切换。');
      try{
        sessionStorage.setItem('hippo-shell-cache',JSON.stringify({
          pro:Boolean(professional()),
          theme:document.documentElement.dataset.theme||'dark',
        }));
        sessionStorage.setItem('hippo-switching','1');
      }catch{/* ignore */}
      const result=await manager({op:'workspace.open',id});
      document.body.classList.add('workspace-switching');
      location.assign(result.prefix+'/'+(task?'#task='+encodeURIComponent(task)+(output?'&output='+encodeURIComponent(output):''):'#a2a'));
    }catch(error){
      switching=false;
      document.body.classList.remove('workspace-switching');
      for(const control of controls)control.disabled=false;
      select.value=currentId();
      throw error;
    }
  }
  function dialog(isNew) {
    if(switching)return;
    creating=isNew;key=crypto.randomUUID();
    $('workspace-form').reset();$('workspace-error').textContent='';
    const advanced=$('workspace-advanced');
    if(advanced){advanced.open=false;advanced.hidden=!professional();}
    $('workspace-heading').textContent=isNew?'创建工作区':'管理工作区';
    $('workspace-definition').disabled=!isNew;$('workspace-definition').hidden=!isNew;
    $('workspace-lifecycle').hidden=isNew||currentState==='archived';
    $('workspace-pause').textContent=currentState==='paused'?'恢复接单':'暂停接单';
    $('workspace-name').value=isNew?'':space.name;$('workspace-dialog').showModal();$('workspace-name').focus();
  }
  async function lifecycle(next) {
    try{
      const result=await request({op:'workspace.lifecycle',state:next});
      currentState=result.state;
      displayState(states[currentState]);$('workspace-dialog').close();
    }catch(e){failure(e);}
  }
  create.onclick=()=>dialog(true);
  manage.onclick=()=>dialog(false);
  select.onchange=()=>open(select.value).catch(e=>displayState(e.message));
  teamOpen.onclick=()=>team.open();
  $('workspace-dismiss').onclick=()=>$('workspace-dialog').close();
  $('workspace-browse').onclick=async()=>{try{const v=await desktop?.chooseDirectory();if(v)$('workspace-project').value=v;else $('workspace-project').focus();}catch(e){failure(e);}};
  $('workspace-pause').onclick=()=>lifecycle(currentState==='paused'?'active':'paused');
  $('workspace-archive').onclick=()=>lifecycle('archived');
  $('workspace-add-peer').onclick=()=>peers.create();
  $('workspace-form').onsubmit=async event=>{
    event.preventDefault();const submit=event.submitter;if(submit)submit.disabled=true;
    try{
      if(creating){
        const value=id=>$(id).value===''?null:Number($(id).value);
        const advanced=professional()?{description:$('workspace-description').value,permission:$('workspace-permission').value,strategy:$('space-strategy').value,collaboration:$('space-collaboration').value,
          maxDepth:value('space-depth'),maxAuto:value('space-auto'),tokenLimit:value('space-tokens'),agentTokens:value('space-agent-tokens'),
          networkLimit:value('space-network'),byteLimit:value('space-bytes'),memberLimit:value('workspace-limit'),
          requestLimit:value('workspace-requests'),usdLimit:value('workspace-usd') }:{};
        const row=await manager({op:'workspace.create',requestId:key,name:$('workspace-name').value,
          project:$('workspace-project').value,creationMode:professional()?'pro':'auto',...advanced});
        await open(row.id);
      }else{
        space=await manager({op:'workspace.rename',id:space.id,name:$('workspace-name').value});
        select.selectedOptions[0].textContent=space.name;
        $('workspace-dialog').close();
      }
    }catch(e){failure(e);}finally{if(submit)submit.disabled=false;}
  };

  return {
    isCurrent,id:currentId,openBoard:showBoard,
    openTask:open,openMemory:()=>team.open('memory'),
    project:()=>space?.project,strategy:()=>space&&professional()?$('task-strategy').value:undefined,setPeerMode,
    restorePeers(){
      const requested=new URLSearchParams(location.hash.slice(1));
      if(/^[\w-]+$/u.test(requested.get('task')||'')){linkedTask={id:requested.get('task'),output:requested.get('output')};history.replaceState(history.state,'',location.pathname+location.search);peers.restore(false);return;}
      const mode=location.hash==='#a2a'?true:location.hash==='#chat'?false:undefined;
      if(mode!==undefined)history.replaceState(history.state,'',location.pathname+location.search);
      peers.restore(mode);
    },
    async init(){
      const data=await manager({op:'workspace.list'});
      space=data.spaces.find(s=>s.prefix===workspacePrefix);
      if(workspacePrefix&&!space)throw Error('工作区身份已过期，请从桌面入口重新打开');
      if(!workspacePrefix&&data.selected!=='legacy'){
        const target=data.spaces.find(s=>s.id===data.selected);
        if(target){location.replace(target.prefix+'/'+location.hash);return false;}
      }
      select.replaceChildren(new Option('主工作台','legacy'),...data.spaces.map(s=>new Option(s.name,s.id)));
      select.value=currentId();select.disabled=false;select.title='切换工作区时，正在执行的任务会继续';
      manage.hidden=!space;
      $('workspace-context').hidden=!space;
      $('workspace-roster').hidden=!space;$('task-strategy-label').hidden=!space;
      $('advanced').href=workspacePrefix+'/advanced';
      if(space){$('task-strategy').value=space.strategy??'draft';$('peer-project').readOnly=true;$('peer-browse').hidden=true;$('folder').hidden=true;$('clear-folder').hidden=true;
        if(space.permission==='read')$('peer-access').querySelector('[value=draft]')?.remove();}
      return true;
    },
    update(snapshot){
      if(!isCurrent(snapshot))return;
      if(linkedTask){
        const target=snapshot.tasks.find(t=>t.id===linkedTask.id),output=linkedTask.output;linkedTask=undefined;
        if(target?.compose)openThread(target.compose.threadId,target.id,output);
        else if(target)location.assign(workspacePrefix+'/advanced#verification='+encodeURIComponent(target.id));
      }
      const nextState=snapshot.workspace?.state??'active';
      const tasks=snapshot.tasks;
      const agents=snapshot.peers??[];
      const byId=new Map(tasks.map(task=>[task.id,task]));
      const task=byId.get(agents.find(p=>p.id===peers.selection())?.taskId)??currentTask();
      const sig=[snapshot.seq,task?.id,nextState].join('/');
      if(sig===last)return;
      const firstSnapshot=!last;
      last=sig;
      if(firstSnapshot) {
        teamOpen.hidden=!space;
        setPeerMode(peers.visible());
      }
      if(space)team.update(snapshot,space);
      if(nextState!==currentState||!state.textContent){
        currentState=nextState;displayState(space?states[currentState]:'');
      }
      $('workspace-add-peer').disabled=currentState!=='active';
      const rows=agents.filter(p=>p.status!=='ended');
      const name=id=>agents.find(p=>p.id===id)?.name??id;
      if(space)list('workspace-members',rows.map(p=>{const b=document.createElement('button');b.type='button';b.textContent=p.name;b.onclick=()=>peers.open(p.id);return b;}));
      const describe=p=>{const t=byId.get(p.taskId);return p.name+' · '+(p.status==='paused'?'已暂停':t?(taskStates[t.state]??t.state)+' · '+t.title:'空闲');};
      list('workspace-running',rows.length?rows.map(describe):['暂无成员']);
      const recent=[...tasks].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
      const threads=new Map();
      const taskLinks=recent.map(t=>{
        const thread=t.compose?.threadId;
        const actor=t.compose?.peerId?name(t.compose.peerId):'';
        const label=[t.title,actor,taskStates[t.state]??t.state].filter(Boolean).join(' · ');
        if(thread&&!threads.has(thread))threads.set(thread,{key:thread,thread,label:[t.title,actor].filter(Boolean).join(' · ')});
        return thread?{key:t.id,thread,task:t.id,label}:{key:t.id,href:workspacePrefix+'/advanced',label};
      });
      links('workspace-tasks',taskLinks,'暂无任务');
      links('workspace-sessions',[...threads.values()],'暂无会话');
      const mail=(snapshot.mail??[]).slice(-6).reverse().map(m=>name(m.sender)+' → '+name(m.recipient)+' · '+(mailStates[m.phase]??m.phase)+' · '+m.text.slice(0,90));
      list('workspace-mail',mail.length?mail:['暂无消息']);
      const workers=(task?.runtime?.workers||[]).map(w=>'Worker · '+(w.title||w.name||w.id)+' · '+w.status);
      const children=new Set((task?.runtime?.charges||[]).map(c=>c.actor).filter(a=>a.startsWith('native:')).map(a=>'SubAgent · '+a.slice(7)));
      list('workspace-children',[...workers,...children].length?[...workers,...children]:['当前任务暂无已记录的分工']);
    }
  };
}
