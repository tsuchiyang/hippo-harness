import { awaitsDeliveryReview, interactionTitle } from './workspace-events.js';
import { copyFor } from './language.js';
import { motionChange } from './material.js';

export function workbenchSheet({$,el}){
  const dialog=$('workspace-sheet'),content=$('workspace-sheet-content'),status=$('workspace-sheet-status');
  let generation=0, key='', returnTo;
  const close=()=>dialog.close();
  $('workspace-sheet-close').onclick=close;
  dialog.addEventListener('close',()=>{
    if(dialog.open)return;
    generation++;key='';
    if(!document.querySelector('dialog[open]') && returnTo?.isConnected)returnTo.focus({preventScroll:true});
  });
  function open(id,title){
    const pass=++generation;key=id;
    $('workspace-sheet-title').textContent=copyFor(title);content.replaceChildren();status.hidden=true;
    if(!dialog.open){returnTo=document.activeElement;dialog.showModal();motionChange(content,'dock');}
    const valid=()=>dialog.open && pass===generation;
    const note=text=>{if(valid()){status.textContent=text;status.hidden=!text;}};
    return {root:content,valid,note};
  }
  function button(title,action){
    const b=el('button','work-action',title);b.type='button';
    b.onclick=async()=>{if(b.disabled)return;b.disabled=true;
      try{await action();}catch(e){if(dialog.open){status.textContent=e.message;status.hidden=false;}}
      finally{if(b.isConnected)b.disabled=false;}};
    return b;
  }
  return {open,close,button,key:()=>dialog.open?key:''};
}

/** Only unresolved, actionable facts from the active workspace produce attention items. */
export function attentionItems(tasks){
  const rows=new Map();
  for(const task of tasks){
    const rt=task.runtime;
    const add=(kind,id,title,impact,interaction)=>{
      const key=[task.id,kind,id].join('/');
      if(!rows.has(key))rows.set(key,{key,kind,taskId:task.id,source:task.title,title,impact,interaction});
    };
    const running=['working','queued','cancelling'].includes(task.state);
    const pending=running ? rt?.interactions||[] : [];
    for(const item of pending)add(item.kind==='approval'?'approval':'decision',item.id,interactionTitle(item),
      item.summary || item.target || item.questions?.[0]?.question || '任务正在等待你的决定',item.id);
    const unknown=(rt?.toolOperations||[]).filter(x=>x.phase==='UNKNOWN');
    if(unknown.length)add('risk','effects','工具结果待核对',unknown.map(op=>op.name).filter(Boolean).join('、') || '需要确认上次操作的结果');
    const amounts=(rt?.charges||[]).filter(x=>x.state==='unknown' || x.state==='UNKNOWN');
    if(amounts.length)add('risk','usage','用量待核对','已有请求的用量仍未确认');
    if(rt?.takeover?.phase==='held')add('decision',rt.takeover.id,'等待交还任务','人工接管中，可补充说明后交还');
    else if(task.stage==='budget-paused')add('risk','budget','预算已暂停',task.error || '检查预算后可继续原任务');
    else if(awaitsDeliveryReview(task))add('review',rt.loop.generation,'结果待验收','检查交付结果后确认验收');
    else if(!pending.length && !unknown.length && ['failed','interrupted','blocked'].includes(task.state) && task.stage!=='branch-ready'){
      add('error',task.stage||task.state,'任务需要处理',task.error || '查看任务的恢复点和已保存的结果');
    }
  }
  return [...rows.values()];
}

const category={approval:'授权',decision:'决定',risk:'资源与风险',review:'待审结果',error:'异常'};
const refKinds={workspace:'工作区',conversation:'对话',task:'任务',agent:'Agent',artifact:'成果',file:'文件',memory:'记忆',method:'方法',skill:'技能',model:'模型'};
const displayVersion=value=>/^[a-f\d]{64}$/iu.test(value)?'SHA-256 '+value.slice(0,10):value?'v'+value:'';
const userText=(el,tag,cls,text)=>{const node=el(tag,cls,text);node.translate=false;return node;};
export function workspaceTools({$,el,sheet,request,context,preferences,save,tasks,groups,professional,
  viewTask,viewThread,spaces,inspector,layout,applyLayout,insert,makeDraft,accept,models,refresh}){
  const state=()=>preferences().presentation??={recent:[],attention:[],layouts:[],thread:''};
  let items=[],activeFilter='',signature='';
  const memo=new WeakMap(),pending=new Map();
  let draftRefsKey='',draftRefsVersion=0;
  const button=sheet.button;
  const scope=()=>{const ctx=context();return {...(ctx.project?{project:ctx.project}:{}),...(ctx.task?.id?{taskId:ctx.task.id}:{}),...(ctx.member?.id?{peerId:ctx.member.id}:{})};};
  const block=(title,detail)=>{
    const node=el('article','work-item'),h=userText(el,'h3','',title);node.append(h);
    if(detail)node.append(userText(el,'p','panel-note',detail));return node;
  };
  function rememberThread(id){state().thread=id;}
  function recent(key){
    if(!key)return;
    state().recent=[key,...(state().recent||[]).filter(k=>k!==key)].slice(0,24);void save();
  }
  function visibleAttention(){
    const hidden=new Set((state().attention||[]).filter(p=>p.until===-1||p.until>Date.now()).map(p=>p.key));
    return items.filter(item=>!hidden.has(item.key));
  }
  function suppress(key,until){
    state().attention=[...(state().attention||[]).filter(p=>p.key!==key),...(until?[{key,until}]:[])].slice(-256);
    signature='';void save();paint(Boolean(context().task));
  }
  function drawAttention(){
    const {root}=sheet.open('attention','待处理事项'),visible=visibleAttention();
    const filters=el('div','work-controls');
    if(professional()){
      const select=el('select');select.setAttribute('aria-label','筛选待处理事项');
      for(const [k,name] of Object.entries({'':'全部事项',...category,hidden:'已忽略或稍后处理'}))select.add(new Option(copyFor(name),k));
      select.value=activeFilter;select.onchange=()=>{activeFilter=select.value;drawAttention();};filters.append(select);
    }
    const hidden=items.filter(it=>!visible.includes(it));
    if(!professional() && hidden.length)filters.append(button(activeFilter==='hidden'?'返回待处理':'已忽略或稍后处理',()=>{activeFilter=activeFilter==='hidden'?'':'hidden';drawAttention();}));
    root.append(filters);
    const shown=activeFilter==='hidden'?hidden:visible.filter(it=>!activeFilter||activeFilter===it.kind);
    for(const item of shown){
      const row=block(item.title,item.source),actions=el('div','work-controls');
      row.append(userText(el,'p','',item.impact));
      if(activeFilter==='hidden')actions.append(button('恢复提醒',()=>suppress(item.key,0)));
      else actions.append(button('处理',()=>{sheet.close();viewTask(item.taskId,item.interaction);}),
        button('一小时后提醒',()=>suppress(item.key,Date.now()+3600000)),button('忽略此项',()=>suppress(item.key,-1)));
      row.append(actions);root.append(row);
    }
    if(!shown.length)root.append(el('p','panel-note','没有需要处理的事项'));
  }
  function attention(){activeFilter='';drawAttention();}
  function paint(hasThread){
    items=attentionItems(tasks().values());
    const before=state().attention||[],keys=new Set(items.map(x=>x.key));
    if(before.length && context().ready){const after=before.filter(x=>keys.has(x.key) && (x.until===-1||x.until>Date.now()));if(after.length!==before.length){state().attention=after;void save();}}
    const visible=visibleAttention(),n=visible.length;
    $('attention-count').hidden=!n;$('attention-count').textContent=n||'';
    const current=visible.find(item=>item.taskId===context().task?.id),summary=hasThread?current:visible[0];
    const scene=$('scene-actions'),badge=$('scene-attention'),reopen=$('scene-reopen');
    badge.hidden=!summary;badge.textContent=summary?copyFor('待处理事项')+' · '+copyFor(summary.title)+(n>1?' ('+n+')':''):'';
    reopen.hidden=hasThread||!recentThread();scene.hidden=badge.hidden&&reopen.hidden;
    const stamp=JSON.stringify([professional(),items,visible.map(i=>i.key)]);
    if(signature!==stamp && sheet.key()==='attention')drawAttention();
    signature=stamp;
  }
  function recentThread(){return groups().get(state().thread)?.at(-1) || [...groups().values()].filter(group=>!group.at(-1)?.compose?.peerId).sort((a,b)=>b.at(-1).updatedAt.localeCompare(a.at(-1).updatedAt))[0]?.at(-1);}
  function scene(){
    const s=sheet.open('scene','恢复工作现场'),task=recentThread();
    const space=$('peer-workspace-select').selectedOptions[0]?.textContent;
    if(space)s.root.append(userText(el,'p','panel-note',space));
    if(task){const row=block(task.title,task.compose.project);row.append(button('返回对话',()=>{sheet.close();viewThread(task.compose.threadId);}));s.root.append(row);}
    for(const item of visibleAttention().slice(0,4)){const row=block(item.title,item.source);row.append(button('处理',()=>{sheet.close();viewTask(item.taskId,item.interaction);}));s.root.append(row);}
    if(task)void request({op:'artifact.list',taskId:task.id}).then(data=>{if(!s.valid())return;
      for(const art of (data.items||[]).slice(0,4))s.root.append(button(art.name,()=>artifacts({ref:art.ref,taskId:task.id})));
    }).catch(e=>s.note(e.message));
  }
  function layouts(){
    if(!professional())return;
    const {root,note}=sheet.open('layouts','布局预设'),name=el('input');name.maxLength=60;name.placeholder='布局名称';name.setAttribute('aria-label','布局名称');
    const row=el('div','work-controls');row.append(name,button('保存当前布局',()=>{
      const key=name.value.trim();if(!key){note(copyFor('请输入布局名称'));name.focus();return;}
      state().layouts=[...(state().layouts||[]).filter(l=>l.name!==key),{version:1,name:key,...layout()}].slice(-16);
      void save();layouts();
    }));root.append(row,button('默认布局',()=>{applyLayout({pane:'none',width:null,sidebar:false});sheet.close();}));
    for(const l of state().layouts||[]){const item=block(l.name);const actions=el('div','work-controls');
      actions.append(button('使用布局',()=>{applyLayout(l);sheet.close();}),button('移除布局',()=>{state().layouts=state().layouts.filter(x=>x!==l);void save();layouts();}));item.append(actions);root.append(item);}
  }
  async function capabilities(){
    const s=sheet.open('capabilities','查找可用能力'),input=el('input');input.type='search';input.placeholder='搜索能力';input.setAttribute('aria-label','搜索能力');s.root.append(input);
    const results=el('section');s.root.append(results);let version=0,timer;
    async function search(){
      const g=++version;
      try{
        const data=await request({op:'cognition.capabilities',...scope(),query:input.value.trim()});
        if(!s.valid()||g!==version)return;results.replaceChildren();
        for(const r of data.records||[])results.append(block(r.title,[r.kind,r.source,r.state,r.detail].filter(Boolean).join(' · ')));
        for(const missing of data.missing||[])results.append(block(copyFor('缺少能力'),missing));
        if(!results.childElementCount)results.append(el('p','panel-note','未找到可用能力'));
      }catch(e){if(g===version)s.note(e.message);}
    }
    input.oninput=()=>{++version;clearTimeout(timer);timer=setTimeout(search,180);};await search();
  }
  async function artifacts(options={}){
    if(professional()){if(sheet.key())sheet.close();inspector.artifacts(options);return;}
    const s=sheet.open('artifacts','成果');
    try{const {artifactCenter}=await import('./artifact-center.js');if(s.valid())await artifactCenter({...s,request,...options});}
    catch(e){s.note(e.message);}
  }
  function inlineArtifacts(host,task,force=false){
    if(!context().ready || !task.compose.native || !force && !['completed','canceled','blocked','failed','interrupted'].includes(task.state))return;
    const stamp=task.id+'/'+task.revision;if(memo.get(host)?.stamp===stamp)return;
    const ticket={stamp};memo.set(host,ticket);
    void request({op:'artifact.list',taskId:task.id}).then(({items})=>{
      if(!host.isConnected||memo.get(host)!==ticket)return;
      host.replaceChildren();host.hidden=!items?.length;
      if(items?.length)host.append(el('h3','','关联成果'));
      for(const art of (items||[]).slice(0,6)){
        const item=button(art.name,()=>artifacts({ref:art.ref,taskId:task.id}));item.classList.add('artifact-card');item.translate=false;
        item.title=art.name+' · '+art.digest;
        item.append(el('small','panel-note',' · '+[art.format||art.kind,displayVersion(art.version)].filter(Boolean).join(' · ')));host.append(item);
      }
      if(items?.length>6)host.append(button('查看全部',()=>artifacts({taskId:task.id})));
    }).catch(()=>{if(memo.get(host)===ticket)memo.delete(host);});
  }
  function refreshArtifactCards(){
    for(const node of document.querySelectorAll('#transcript .inline-artifacts')){
      const task=tasks().get(node.closest('.turn')?.dataset.key);
      if(task){memo.delete(node);inlineArtifacts(node,task,true);}
    }
  }
  async function resolve(query,refsOnly){
    const ctx=scope();
    const [found,listed]=await Promise.allSettled([request({op:'cognition.references',query,...ctx}),
      ctx.peerId&&!ctx.taskId?Promise.resolve({items:[]}):request({op:'artifact.list',query,...(ctx.project?{project:ctx.project}:{}),...(ctx.taskId?{taskId:ctx.taskId}:{})})]);
    if(found.status==='rejected' && listed.status==='rejected')throw found.reason;
    const data=found.value||{},catalog=listed.value||{};
    const records=[...(data.records||[]),...(catalog.items||[]).map(a=>({kind:'artifact',id:a.digest,token:a.ref,title:a.name,
      version:a.version,source:a.taskIds?.map(id=>tasks().get(id)?.title).filter(Boolean).slice(0,1).join('')||a.project||copyFor('当前工作区')}))];
    const rows=records.map(r=>({key:'ref/'+r.token,label:r.title,
      detail:[copyFor(refKinds[r.kind]||r.kind),r.source,displayVersion(r.version)].filter(Boolean).join(' · '),
      tooltip:[r.source,r.version].filter(Boolean).join(' · '),
      run:()=>{
        if(!refsOnly && r.kind==='artifact')return artifacts({ref:r.token});
        if(!refsOnly && (r.kind==='task'||r.kind==='conversation')){
          const id=r.id.split('/')[0];if(tasks().has(id))return viewTask(id);
          if(groups().has(r.id))return viewThread(r.id);
        }
        if(!refsOnly && r.kind==='workspace')return spaces.openTask(r.id);
        insert(r.token);
      }}));
    return {rows,notice:found.reason?.message||listed.reason?.message};
  }
  function syncReferences(force=false){
    const input=$('prompt'),host=$('composer-references');
    const tokens=[...new Set(input.value.match(/@\{hippo:[A-Za-z0-9_-]+\}/gu)||[])].slice(0,8);
    const ctx=scope(),key=JSON.stringify([ctx,tokens,context().ready]);
    if(!force && key===draftRefsKey)return;
    draftRefsKey=key;const v=++draftRefsVersion;
    host.replaceChildren();host.hidden=!tokens.length;
    if(!tokens.length || !context().ready)return;
    void Promise.all(tokens.map(async token=>{
      let record,issue;
      try{record=(await request({op:'cognition.references',query:token,...ctx})).records?.find(r=>r.token===token);}
      catch(e){issue=e.code==='COGNITION_SCOPE'?copyFor('引用版本已变化或访问权已撤回'):e.message;}
      if(v!==draftRefsVersion)return;
      const chip=el('div','composer-chip'),caption=record?[record.title,displayVersion(record.version)].filter(Boolean).join(' · '):issue||copyFor('引用不可用');
      const text=userText(el,'span','composer-chip-text',caption);text.title=record?[record.source,record.version].filter(Boolean).join(' · '):caption;
      const remove=el('button','composer-chip-close','×');remove.type='button';remove.setAttribute('aria-label',copyFor('移除引用')+' '+caption);
      remove.onclick=()=>{if(input.readOnly||input.disabled)return;input.value=input.value.split(token).join('');input.dispatchEvent(new Event('input'));input.focus();};
      chip.append(text,remove);return chip;
    })).then(chips=>{if(v===draftRefsVersion)host.replaceChildren(...chips.filter(Boolean));});
  }
  function commands(){
    const destinations=[...$('peer-workspace-select').options].filter(o=>o.value && o.value!==spaces.id()).map(o=>({
      key:'workspace/'+o.value,label:o.textContent,detail:copyFor('工作区'),run:()=>spaces.openTask(o.value)}));
    return [...destinations,...[
      ['attention','待处理事项',attention],['artifacts','成果',()=>artifacts()],['references','引用上下文',()=>$('prompt').dispatchEvent(new CustomEvent('hippo-reference'))],
      ['capabilities','查找可用能力',capabilities],['scene','恢复工作现场',scene],['board','工作区总览',()=>spaces.openBoard()],
      ...(professional()?[['layouts','布局预设',layouts]]:[]),
    ].map(([key,label,run])=>({key:'command/'+key,label:copyFor(label),detail:copyFor('命令'),run}))];
  }
  function takeover(task){
    if(!task)return;
    const held=task.runtime?.takeover?.phase==='held',record=task.runtime?.takeover;
    const s=sheet.open('takeover/'+task.id,held?'交还给 Agent':'接管任务'),area=el('textarea');area.rows=3;area.maxLength=4000;
    area.setAttribute('aria-label',held?'人工处理记录与更新计划':'接管说明');area.placeholder=area.getAttribute('aria-label');
    s.root.append(block(task.title,held?'记录人工完成的工作、修改后的计划和剩余事项。':'Agent 将在当前操作完成并记录回执后交出任务。'),area);
    const select=el('select');
    if(held && !task.compose.handoffKey){
      select.setAttribute('aria-label','交还模型');select.add(new Option(copyFor('沿用当前模型'),''));
      for(const m of models().filter(m=>m.available))select.add(new Option(m.label||m.id,m.id));
      s.root.append(select);
    }
    if(held && (record.note || record.checkpoint || record.previousWindow)){
      const history=el('details');history.append(el('summary','','接管记录'));
      if(record.note)history.append(userText(el,'p','',record.note));
      const stamp=[record.operator==='desktop-user'?copyFor('桌面用户'):'',record.time].filter(Boolean).join(' · ');
      if(stamp)history.append(userText(el,'p','panel-note',stamp));
      const exact=[record.checkpoint,record.previousWindow].filter(Boolean).join('\n');
      if(exact){const pre=userText(el,'pre','',exact);pre.setAttribute('data-professional-only','');history.append(pre);}
      s.root.append(history);
    }
    const key=[task.id,held?'return':'hold',record?.id||task.runtime?.loop?.generation||''].join('/');
    const apply=button(held?'确认交还':'请求接管',async()=>{
      area.readOnly=true;select.disabled=true;s.note(copyFor(held?'正在交还任务':'正在等待安全边界'));
      const text=area.value.trim(),modelId=held?select.value:'',fingerprint=JSON.stringify([key,text,modelId]);
      const requestId=pending.get(fingerprint)||crypto.randomUUID();pending.set(fingerprint,requestId);
      try{
        const result=await request({op:held?'task.handback':'task.takeover',taskId:task.id,requestId,
          ...(held?{takeoverId:record.id}:{}),...(text?{text}:{}),...(modelId?{modelId}:{})});
        accept(result);pending.delete(fingerprint);if(s.valid())sheet.close();refresh();
      }catch(e){s.note(e.message);}
      finally{area.readOnly=false;select.disabled=false;}
    });
    s.root.append(apply);
  }
  $('scene-attention').onclick=$('nav-attention').onclick=attention;$('scene-reopen').onclick=scene;
  return {paint,rememberThread,scene,attention,layouts,capabilities,artifacts,inlineArtifacts,refreshArtifactCards,takeover,syncReferences,
    commands,resolve,recent,recents:()=>state().recent||[],makeDraft};
}
