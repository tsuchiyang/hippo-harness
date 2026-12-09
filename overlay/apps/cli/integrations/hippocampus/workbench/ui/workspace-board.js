/** The board reads workspace summaries without starting an execution host for each column. */
export function workspaceBoard({manager,enter,create}) {
  const tr=(zh,en)=>document.documentElement.lang.startsWith('en')?en:zh;
  const node=(tag,text,cls)=>{const el=document.createElement(tag);if(text!==undefined&&text!==null)el.textContent=text;if(cls)el.className=cls;return el;};
  const button=(label,act,cls='')=>{const b=node('button',label,cls);b.type='button';b.onclick=()=>Promise.resolve().then(act).catch(failure);return b;};
  const dialog=node('dialog',null,'workspace-board-dialog');dialog.id='workspace-board-dialog';
  dialog.setAttribute('aria-labelledby','workspace-board-title');
  const head=node('header',null,'workspace-board-tools');
  const titleWrap=node('div',null,'wb-head-title');
  const title=node('h2');title.id='workspace-board-title';
  const countBadge=node('span',null,'wb-head-count');
  titleWrap.append(title,countBadge);
  const headActions=node('div',null,'wb-head-actions');
  const add=button('新建工作区',()=>{dialog.close();create();},'wb-primary-btn');
  const close=button('关闭',()=>dialog.close(),'wb-close-btn');
  headActions.append(add,close);
  head.append(titleWrap,headActions);
  const note=node('p',null,'panel-note');note.setAttribute('role','status');
  const shell=node('div',null,'workspace-board-body'), list=node('div',null,'workspace-list');
  list.setAttribute('aria-label','全部工作区');
  const board=node('div',null,'workspace-board');board.setAttribute('aria-label','并列查看');
  shell.append(list,board);dialog.append(head,note,shell);document.body.append(dialog);
  let spaces=[],columns=[],epoch=0,timer,writes=Promise.resolve(),opener,drag;
  const views=new Map();
  function failure(error){if(dialog.open)note.textContent=error.message;}
  function valid(g){return dialog.open&&g===epoch;}
  function persist(){
    const value=columns.map(c=>({...c}));
    writes=writes.catch(()=>{}).then(()=>manager({op:'workspace.board-save',columns:value}));
    writes.catch(failure);return writes;
  }
  function drawList(){
    const listHead=node('div',null,'wb-list-head');
    listHead.append(node('h3',tr('全部工作区','All workspaces')),node('span',String(spaces.length),'wb-list-total'));
    list.replaceChildren(listHead);
    const items=node('div',null,'wb-list-items');
    for(const space of spaces){
      const shown=columns.some(c=>c.id===space.id);
      const label=node('label',null,'wb-list-item');
      label.dataset.checked=String(shown);
      const check=node('input');check.type='checkbox';check.checked=shown;
      check.onchange=()=>{
        columns=columns.filter(c=>c.id!==space.id);
        if(check.checked)columns.push({id:space.id,width:350,collapsed:false});
        draw();void persist().catch(()=>{});
      };
      const name=node('span',space.name,'wb-list-name');name.translate=false;
      label.append(check,name);items.append(label);
    }
    list.append(items);
    countBadge.textContent=tr(`${columns.length} / ${spaces.length} 已显示`,`${columns.length} / ${spaces.length} shown`);
  }
  function reorder(id,at){
    const from=columns.findIndex(c=>c.id===id);
    if(from<0||at<0||at>=columns.length||from===at)return;
    const [column]=columns.splice(from,1);columns.splice(at,0,column);draw();
    board.querySelector('[data-workspace="'+id+'"] .workspace-move')?.focus();
    void persist().catch(failure);
  }
  function moveHandle(space,panel){
    const handle=node('button','⋮⋮','workspace-move');handle.type='button';
    handle.setAttribute('aria-label',tr('移动 ','Move ')+space.name);
    handle.title=tr('拖动调整顺序，或使用方向键','Drag to reorder, or use the arrow keys');
    handle.onkeydown=e=>{
      const delta={ArrowLeft:-1,ArrowUp:-1,ArrowRight:1,ArrowDown:1}[e.key];
      if(delta){e.preventDefault();reorder(space.id,columns.findIndex(c=>c.id===space.id)+delta);}
    };
    handle.onpointerdown=e=>{
      if(e.button!==0)return;
      e.preventDefault();drag?.abort();drag=new AbortController();
      const {signal}=drag;panel.dataset.moving='true';
      const at=(x,y)=>document.elementFromPoint(x,y)?.closest?.('.workspace-column');
      const clear=()=>{delete panel.dataset.moving;for(const p of board.children)delete p.dataset.drop;};
      signal.addEventListener('abort',clear,{once:true});
      document.addEventListener('pointermove',p=>{
        if(p.pointerId!==e.pointerId)return;
        for(const item of board.children)delete item.dataset.drop;
        const target=at(p.clientX,p.clientY);if(target&&target!==panel)target.dataset.drop='true';
      },{signal});
      document.addEventListener('pointerup',p=>{
        if(p.pointerId!==e.pointerId)return;
        const target=at(p.clientX,p.clientY);drag.abort();
        if(target)reorder(space.id,columns.findIndex(c=>c.id===target.dataset.workspace));
      },{signal});
      document.addEventListener('pointercancel',p=>{if(p.pointerId===e.pointerId)drag.abort();},{signal});
    };
    return handle;
  }
  function draw(){
    const g=++epoch;clearTimeout(timer);views.clear();board.replaceChildren();drawList();
    board.dataset.count=String(columns.length);
    if(!columns.length){
      const emptyBox=node('div',null,'wb-empty-state');
      emptyBox.append(
        node('strong',tr('尚未选择要展示的工作区','No workspaces selected')),
        node('p',tr('从左侧勾选工作区即可在此并列监控状态与任务，或直接新建项目工作区。','Check workspaces on the left to monitor them side by side, or create a new project workspace.')),
        button(tr('＋ 新建工作区','+ New workspace'),()=>{dialog.close();create();},'wb-primary-btn'),
      );
      board.append(emptyBox);
      return;
    }
    for(const col of columns){
      const space=spaces.find(s=>s.id===col.id);if(!space)continue;
      const panel=node('article',null,'workspace-column');
      panel.dataset.workspace=col.id;
      panel.dataset.collapsed=String(col.collapsed);
      const bar=node('div',null,'workspace-column-head');
      const label=node('h3',space.name);label.translate=false;
      const statusPill=node('span',tr('读取中','Loading'),'wb-state-pill');
      statusPill.dataset.state='loading';
      const headRight=node('div',null,'wb-col-head-right');
      const openBtn=button(tr('进入工作区','Open'),()=>enter(space.id),'wb-enter-btn');
      const collapse=button(col.collapsed?tr('展开','Expand'):tr('收起','Collapse'),()=>{col.collapsed=!col.collapsed;draw();return persist();},'wb-collapse-btn');
      collapse.setAttribute('aria-expanded',String(!col.collapsed));
      headRight.append(openBtn,collapse);
      bar.append(moveHandle(space,panel),label,statusPill,headRight);
      panel.append(bar);
      board.append(panel);
      if(col.collapsed){
        views.set(space.id,{content:null,statusPill,seq:-1});
        continue;
      }
      const content=node('div',null,'workspace-column-content');
      content.append(node('p',tr('正在读取工作区摘要…','Loading workspace summary…'),'panel-note'));
      panel.append(content);
      views.set(space.id,{content,statusPill,seq:-1});
    }
    void update(g);
  }
  function metricCard(label,value){
    const box=node('div',null,'wb-metric');
    box.append(node('span',label,'wb-metric-label'),node('strong',String(value),'wb-metric-val'));
    return box;
  }
  function formatTokens(n){
    if(!Number.isFinite(n)||n<=0)return '0';
    if(n>=1000000)return (n/1000000).toFixed(1).replace(/\.0$/u,'')+'M';
    if(n>=1000)return (n/1000).toFixed(1).replace(/\.0$/u,'')+'k';
    return String(n);
  }
  async function update(g){
    await Promise.all([...views].map(async([id,view])=>{
      try{
        const summary=await manager({op:'workspace.summary',id});if(!valid(g)||view.seq===summary.seq)return;
        view.seq=summary.seq;
        const stateText={active:tr('可接单','Active'),paused:tr('已暂停','Paused'),archived:tr('已归档','Archived')}[summary.state]||summary.state;
        view.statusPill.textContent=stateText;
        view.statusPill.dataset.state=summary.state||'active';
        if(!view.content)return;
        const frag=document.createDocumentFragment();
        const metrics=node('div',null,'wb-metrics');
        const r=summary.resources||{requests:0,observedTokens:0,pending:0};
        metrics.append(
          metricCard(tr('独立 Agent','Agents'),summary.agents.length),
          metricCard(tr('模型请求','Requests'),r.requests),
          metricCard(tr('已观测 Token','Tokens'),formatTokens(r.observedTokens)),
        );
        frag.append(metrics);
        if(r.pending){
          frag.append(node('p',r.pending+tr(' 次请求待核对',' requests awaiting reconciliation'),'panel-note wb-pending-note'));
        }
        if(summary.agents.length){
          const chips=node('div',null,'wb-agent-chips');
          for(const p of summary.agents){
            const chip=node('span',p.name,'wb-agent-chip');chip.translate=false;
            chips.append(chip);
          }
          frag.append(chips);
        }
        const taskStates={
          working:tr('执行中','Working'),queued:tr('排队','Queued'),cancelling:tr('正在停止','Stopping'),
          interrupted:tr('等待恢复','Interrupted'),blocked:tr('待处理','Blocked'),
          completed:tr('已完成','Completed'),failed:tr('失败','Failed'),canceled:tr('已停止','Canceled'),
        };
        const sections=[
          ['running',tr('进行中','In progress'),tr('暂无运行任务','No running tasks')],
          ['waiting',tr('待处理','Needs attention'),tr('暂无待处理事项','Nothing waiting')],
          ['recent',tr('最近结果','Recent results'),tr('暂无结果','No results yet')],
        ];
        for(const [key,heading,empty] of sections){
          const items=summary[key]||[];
          const sec=node('section',null,'wb-section');
          const secHead=node('div',null,'wb-section-head');
          secHead.append(node('h4',heading),node('span',String(items.length),'wb-section-count'));
          sec.append(secHead);
          if(!items.length){
            sec.append(node('p',empty,'wb-section-empty'));
          }else{
            const listEl=node('div',null,'wb-task-list');
            for(const task of items){
              const btn=button('',()=>enter(id,task.id),'wb-task-row');
              const dot=node('span',null,'wb-task-dot');dot.dataset.state=task.state;
              const name=node('span',task.title,'wb-task-title');name.translate=false;
              const badge=node('span',taskStates[task.state]||task.state,'wb-task-badge');badge.dataset.state=task.state;
              btn.append(dot,name,badge);
              listEl.append(btn);
            }
            sec.append(listEl);
          }
          frag.append(sec);
        }
        view.content.replaceChildren(frag);
      }catch(error){
        if(valid(g)){
          view.seq=-1;
          view.statusPill.textContent=tr('读取异常','Error');
          view.statusPill.dataset.state='error';
          if(view.content)view.content.replaceChildren(node('p',error.message,'wb-section-empty'));
        }
      }
    }));
    if(valid(g))timer=setTimeout(()=>{if(document.hidden){timer=setTimeout(()=>update(g),2500);}else void update(g);},2000);
  }
  dialog.addEventListener('close',()=>{drag?.abort();epoch++;clearTimeout(timer);opener?.focus();});
  return async function open(){
    opener=document.activeElement;
    title.textContent=tr('工作区总览','Workspace overview');
    add.textContent=tr('＋ 新建工作区','+ New workspace');
    close.textContent=tr('关闭','Close');
    list.setAttribute('aria-label',tr('全部工作区','All workspaces'));
    board.setAttribute('aria-label',tr('并列查看','Workspace board'));
    dialog.showModal();
    note.textContent=tr('正在读取工作区…','Loading workspaces…');
    const g=++epoch;
    try{
      await writes.catch(()=>{});
      const result=await manager({op:'workspace.board'});
      if(!valid(g))return;
      spaces=result.spaces;columns=result.columns;note.textContent='';draw();
    }catch(e){failure(e);}
  };
}
