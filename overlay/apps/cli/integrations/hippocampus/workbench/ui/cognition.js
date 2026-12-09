import { copyFor } from './language.js';
import { ownerCognitionView } from './cognition-personal.js';
const kinds={all:'全部记录',fact:'事实',constraint:'约束',method:'方法',failure:'失败经验',checkpoint:'任务检查点'};
const labels={saved:'已保存',disabled:'已停用',superseded:'已被修订',deprecated:'已停用',validated:'已验证',provisional:'待验证',
  'needs-revalidation':'待复验',active:'进行中',finished:'已结束',rechecked:'有复验记录',allow_direct:'可直接使用',reference_only:'仅作参考',
  revalidate_first:'需先复验',blocked:'阻止使用',applicable:'条件匹配',environment_changed:'当前环境已改变',unknown:'未知',
  not_applicable:'不适用',verified:'已验证',stale:'证据待更新',failed:'失败',experience_saved:'工作台已保存',experience_applied:'任务应用回执',
  host_read:'任务已读取',claim_verification:'核验回执',review_due:'需要复核',desktop_disabled:'用户已停用',desktop_created:'用户已记录',
  desktop_revision:'用户修订',constraint_superseded:'由新约束替代',suspected:'尚属假设',tool_execution:'工具执行',user_instruction:'用户原文'};
const display=value=>labels[value]??value;
const dataText=value=>typeof value==='object'?JSON.stringify(value,null,2):String(value);

/** Shared desktop owner view; edits, receipts and sources are resolved in the selected project/member. */
export function cognitionCenter({el,request,context,chooseDirectory,sharing,openTask}) {
  const dialog=el('dialog');dialog.id='cognition-dialog';dialog.setAttribute('aria-labelledby','cognition-title');
  const shell=el('section','cognition-shell'),head=el('header'),title=el('h2','','记忆与经验');title.id='cognition-title';
  const filters=el('div','cognition-filter'),layout=el('div','cognition-layout'),list=el('section','cognition-list'),detail=el('section','cognition-detail');
  const status=el('p','settings-action-state');status.setAttribute('role','status');
  const project=el('select'),kind=el('select'),search=el('input');project.id='cognition-project';kind.id='cognition-kind';search.id='cognition-search';
  search.type='search';search.placeholder='搜索正文、来源或记录编号';search.setAttribute('aria-label','搜索认知记录');
  project.setAttribute('aria-label','记录所属项目');kind.setAttribute('aria-label','记录类别');
  kind.replaceChildren(...Object.entries(kinds).map(([key,label])=>new Option(label,key)));
  let scope={},generation=0,opened=0,selection=0,selected=null,cursor=null,timer,read,detailRead,writing=false,runtime=true;
  function say(message,state='idle'){status.textContent=message;status.dataset.state=state;}
  function act(title,fn,cls=''){
    const b=el('button',cls,title);b.type='button';
    b.onclick=async()=>{if(b.disabled)return;b.disabled=true;const id=opened;
      try{await fn();}catch(error){if(id===opened&&dialog.open)say(error.message,'error');}
      finally{b.disabled=false;}};return b;
  }
  const heading=(name,...nodes)=>{const group=el('section','settings-block');group.append(el('h3','',name),...nodes);return group;};
  const hint=text=>el('p','field-hint',text);
  const actions=(...nodes)=>{const box=el('div','settings-actions');box.append(...nodes);return box;};
  const facts=values=>{
    const box=el('dl','settings-facts');
    for(const [label,val] of Object.entries(values))if(val!==undefined&&val!==null&&val!==''&&(!Array.isArray(val)||val.length)){
      const entry=el('div');entry.append(el('dt','',label),el('dd','',Array.isArray(val)?val.map(dataText).join('\n'):dataText(val)));box.append(entry);
    }return box;
  };
  const share=act('管理共享授权',()=>{dialog.close();sharing();});
  const close=act('关闭',()=>dialog.close());close.setAttribute('aria-label','关闭记忆与经验');
  const extra=ownerCognitionView({el,call:(op,fields)=>query(op,fields),conversation:()=>context().task,onError:message=>say(message,'error')});
  const memory=act('项目记忆',()=>pages('workspace'),'cognition-tab');
  const personal=act('个人记忆',()=>pages('personal'),'cognition-tab');
  const methods=act('方法与 Skill',()=>pages('lifecycle'),'cognition-tab');
  const tabButtons={workspace:memory,personal,lifecycle:methods};
  function setActiveTab(name){
    for(const [k,btn] of Object.entries(tabButtons))btn.setAttribute('aria-current',k===name?'page':'false');
  }
  const pages=async next=>{
    setActiveTab(next);
    selection++;generation++;read?.abort();detailRead?.abort();clearTimeout(timer);
    const workspace=next==='workspace';filters.hidden=!workspace;layout.hidden=!workspace;extra.panel.hidden=workspace;
    if(workspace){extra.close();await refresh();}else{say('');await extra.open(next);}
  };
  const tabGroup=el('nav','cognition-tabs');tabGroup.setAttribute('aria-label','记忆视图');
  tabGroup.append(memory,personal,methods);
  const headActions=actions(share,close);headActions.classList.add('cognition-head-actions');
  head.append(title,tabGroup,headActions);
  const browse=act('选择项目目录',async()=>{const id=opened,v=await chooseDirectory();if(id!==opened||!v)return;scope={project:v};if(![...project.options].some(o=>o.value===v))project.add(new Option(v,v));project.value=v;await refresh();});
  const add=act('新增记录',()=>editor(null));add.id='cognition-add';add.dataset.primary='true';
  filters.append(project,browse,kind,search,add);
  extra.panel.hidden=true;layout.append(list,detail);shell.append(head,filters,status,layout,extra.panel);dialog.append(shell);document.body.append(dialog);
  function query(op,fields={},signal){return request({op:'cognition.'+op,...scope,...fields},signal);}
  function wipeDetail(){detailRead?.abort();selection++;selected=null;detail.replaceChildren();}
  const empty=()=>detail.replaceChildren(hint('选择一条记录查看来源、条件和使用历史。'));
  async function refresh(append=false,focusRef){
    const g=++generation;read?.abort();read=new AbortController();
    if(!append){cursor=null;list.replaceChildren();wipeDetail();empty();}
    list.setAttribute('aria-busy','true');say('正在读取认知记录…');
    try{
      const result=await query('list',{kind:kind.value,query:search.value.trim(),cursor:append?cursor:undefined},read.signal);
      if(g!==generation||!dialog.open)return;
      cursor=result.next;runtime=result.runtime;add.disabled=!scope.project||!runtime;list.querySelector('[data-more]')?.remove();
      if(!append&&result.taskProgress?.task){const p=result.taskProgress;
        const task=el('details','settings-disclosure');task.append(el('summary','','当前任务的连续性'),facts({'任务':p.title,'任务状态':display(p.state),'当前窗口':p.window,'最近交接':p.reason,'未完成事项':p.pending,'下一步':p.next,'待核对操作':p.unknown}));
        for(const use of p.uses){const line=el('div','settings-row');line.append(facts({'本任务读取的方法':use.title,'版本':'v'+use.version,'时间':new Date(use.at).toLocaleString(),'验证回执':use.verifiedBy}));if(use.ref)line.append(act('查看这份经验',()=>show(use.ref)));task.append(line);}
        list.append(task);}
      for(const entry of result.records){
        const b=act('',()=>show(entry.ref),'cognition-record');b.dataset.cognitionRef=entry.ref;
        b.setAttribute('aria-current',String(selected===entry.ref));
        const name=el('strong','',entry.title);name.translate=false;
        b.append(name,el('small','',[copyFor(kinds[entry.kind]||entry.kind),'v'+entry.version,copyFor(display(entry.state))].join(' · ')));list.append(b);
      }
      if(cursor){const more=act('读取更多记录',()=>refresh(true));more.dataset.more='true';list.append(more);}
      if(!list.querySelector('[data-cognition-ref]')){
        list.append(hint(!scope.project?'选择项目后可查看该范围的经验，或保存自己的事实与约束。':search.value||kind.value!=='all'?'没有找到匹配的认知记录。':'这里还没有认知记录。项目任务完成后可整理方法与失败经验，也可以新增事实或约束。'));
      }
      if(!runtime)list.append(hint('此安装仅提供工作台已有的学习记录。'));
      say('');if(focusRef)await show(focusRef);
    }catch(error){if(g===generation&&dialog.open){say(error.message,'error');list.append(act('重新读取',()=>refresh()));}}
    finally{if(g===generation)list.removeAttribute('aria-busy');}
  }
  async function show(ref){
    detailRead?.abort();detailRead=new AbortController();const r=++selection;
    selected=ref;for(const row of list.querySelectorAll('[data-cognition-ref]'))row.setAttribute('aria-current',String(row.dataset.cognitionRef===ref));
    detail.replaceChildren(hint('正在读取记录…'));
    try{
      const result=await query('detail',{ref},detailRead.signal);
      if(r!==selection||!dialog.open)return;
      const record=result.record;
      const toolbar=actions(),summary=el('h3','',record.title.length>96?record.title.slice(0,95)+'…':record.title);summary.translate=false;
      const active=record.state!=='disabled'&&record.state!=='superseded'&&!record.readonly;
      if(active&&['fact','constraint'].includes(record.kind))toolbar.append(act('修订记录',()=>editor(record)));
      if(['fact','method'].includes(record.kind))toolbar.append(act('核对当前适用条件',async()=>{
        const {assessment:a}=await query('assess',{ref},detailRead.signal);
        if(r!==selection)return;
        const reasons={'no verification':'尚无独立验证','applicability condition changed or is missing':'当前作用范围缺少所需条件，或条件已改变。',
          'owner disabled this method':'记录所有者已停用此方法。','scope or access mismatch':'记录已停用或超出当前范围。',
          'a newer method revision exists':'已有更新的方法版本。','workbench trust review requested':'工作台已登记复验要求。'};
        assessment.replaceChildren(heading('当前复核结果',facts({'可用性':display(a.use_status),'验证状态':display(a.validity),'适用性':display(a.applicability),
          '依据':reasons[a.reason]||a.reason,'验证回执':a.verification_refs})));
      }));
      if(active&&record.kind!=='checkpoint')toolbar.append(act('停用记录',()=>editor(record,true)));
      const assessment=el('div');detail.replaceChildren(summary,facts({'类别':kinds[record.kind],'版本':'v'+record.version,'记录状态':display(record.state),
        '作用范围':result.scope.project,'成员':result.scope.member,'记录编号':ref}),toolbar,assessment);
      if(record.text&&record.text!==summary.textContent){
        const original=el('p','',record.text);original.translate=false;
        if(record.text.length>400){const disclosure=el('details','settings-disclosure');disclosure.append(el('summary','','展开完整原文'),original);detail.append(disclosure);}
        else detail.append(heading('原文',original));
      }
      if(record.method)detail.append(heading('方法与适用条件',facts({'步骤':record.method.steps,'检查':record.method.checks,'限制':record.method.limitations,'适用条件':record.conditions,'修订来源':record.predecessor})));
      else if(Object.keys(record.conditions??{}).length)detail.append(heading('适用条件',facts(record.conditions)));
      if(record.failure){const f=record.failure;detail.append(heading('失败记录',facts({'操作':f.action,'原因状态':display(f.cause),'记录的原因':f.failure_reason,'未确定假设':f.failed_hypothesis,
        '替代方法':f.alternatives?.length?f.alternatives:'尚无记录','复验条件':f.revisit_when})));}
      if(record.checkpoint){const p=record.checkpoint;detail.append(heading('工作进度',facts({'任务':p.task,'保存窗口':p.window,'上一检查点':p.previous,'验收条件':p.acceptance,
        '未完成事项':p.pending,'下一步':p.next,'待核对操作':p.unknown,'已完成事项':p.completed})));}
      const sources=heading('来源与证据');
      if(!result.sources.length)sources.append(hint(record.source||'尚无来源记录。'));
      for(const source of result.sources){
        const item=el('div','settings-row');item.append(facts({'来源':source.source,'来源类型':display(source.type),'提供者':source.producer,'SHA-256':source.sha256}));
        if(source.ref){const body=el('pre'),decoder=new TextDecoder();let offset=0;
          const more=act('读取原始证据',async()=>{const data=await query('source',{ref,evidence:source.ref,offset},detailRead.signal);if(r!==selection)return;
            const bytes=Uint8Array.from(atob(data.base64),c=>c.charCodeAt(0));offset=data.end;
            body.textContent+=decoder.decode(bytes,{stream:offset<data.bytes});more.hidden=offset>=data.bytes;more.textContent='读取后续内容';});item.append(actions(more),body);}
        sources.append(item);
      }detail.append(sources);
      const applications=heading('应用与修订记录');
      for(const event of result.history){const item=el('div','settings-row');item.append(facts({'事件':display(event.kind),'时间':event.at?new Date(event.at*1000).toLocaleString():null,'来源':event.evidence_ref??event.verification_ref,
        '结果':event.outcome,'说明':event.reason,'后续版本':event.replacement}));if(event.task_id)item.append(act('查看来源任务',()=>{if(openTask(event.task_id.split('/')[0]))dialog.close();else say('这项任务未出现在当前工作区的任务索引中。');}));applications.append(item);}
      if(!result.history.length)applications.append(hint('尚无应用或修订记录。'));detail.append(applications);
    }catch(error){if(r===selection&&dialog.open)detail.replaceChildren(hint(error.message),act('重新读取',()=>show(ref)));}
  }
  function editor(record,disable=false){
    const old=selection;const form=el('form','settings-block');form.setAttribute('aria-label',disable?'停用记录':'编辑认知记录');
    const title=el('h3','',disable?'停用这份记录':record?'修订记录':'新增记录');
    const text=el('textarea');text.id='cognition-text';text.required=true;text.maxLength=12000;text.value=record?.text??'';
    const type=el('select');type.id='cognition-type';type.replaceChildren(new Option('事实','fact'),new Option('约束','constraint'));type.value=record?.kind??'fact';type.disabled=Boolean(record);
    const terms=el('input');terms.id='cognition-terms';terms.placeholder='用逗号分隔，可留空';terms.value=(record?.terms??[]).join('，');
    const label=(name,input)=>{const l=el('label','settings-fields',name);l.append(input);return l;};
    const keywords=label('检索词',terms);type.onchange=()=>{keywords.hidden=type.value!=='fact';};type.onchange();
    const cancel=act('取消',()=>record?show(record.ref):empty());
    form.append(title);
    if(disable)form.append(hint('停用后，后续任务无法采用这份记录。历史回执和共享数据块会继续保留。'));
    else form.append(label('记录类别',type),label('记录正文',text),keywords,hint('事实保存为待验证记录。约束保留你的原文，在后续项目任务中生效。'));
    const save=el('button','',disable?'确认停用':'保存记录');save.type='submit';save.dataset.primary='true';form.append(actions(save,cancel));
    const requestId=crypto.randomUUID();
    form.onsubmit=async event=>{event.preventDefault();if(writing||selection!==old)return;writing=true;save.disabled=true;cancel.disabled=true;say('正在保存…');
      try{const payload={requestId,...(record?{ref:record.ref,etag:record.etag}:{})};
        if(!disable)Object.assign(payload,{kind:type.value,text:text.value,terms:terms.value.split(/[,，]/u).map(s=>s.trim()).filter(Boolean)});
        const result=await query(disable?'disable':record?'revise':'add',payload);
        if(old===selection&&dialog.open){await refresh(false,result.ref);say(disable?'已停用，历史回执仍可查看。':'记录已保存');}}
      catch(e){if(old===selection)say(e.message,'error');}finally{writing=false;save.disabled=false;cancel.disabled=false;}};
    detail.replaceChildren(form);(disable?cancel:text).focus();
  }
  project.onchange=()=>{scope={project:project.value};void refresh();};
  kind.onchange=()=>void refresh();search.oninput=()=>{clearTimeout(timer);timer=setTimeout(()=>void refresh(),180);};
  dialog.onclose=()=>{opened++;generation++;selection++;extra.close();clearTimeout(timer);read?.abort();detailRead?.abort();};
  return {async open(focusRef){
    const s=context(),id=++opened;const member=s.member?.id;
    setActiveTab('workspace');
    filters.hidden=false;layout.hidden=false;extra.panel.hidden=true;
    scope={...(s.project?{project:s.project}:{}),...(s.task?{taskId:s.task.id}:{}),...(member?{peerId:member}:{})};
    search.value='';kind.value='all';project.replaceChildren();share.hidden=!s.workspace;browse.hidden=!chooseDirectory||s.workspace||!!member;
    project.disabled=Boolean(s.workspace||member);list.replaceChildren();detail.replaceChildren();dialog.showModal();search.focus();say('正在读取认知记录…');
    try{const target=await query('scopes');if(id!==opened||!dialog.open)return;
      project.replaceChildren(...target.projects.map(p=>new Option(p,p)));
      if(!target.projects.length)project.add(new Option('尚未选择项目',''));
      if(target.scope.project)project.value=target.scope.project;else if(project.value)scope={project:project.value};
      if(target.scope.project)scope.project=target.scope.project;
      await refresh(false,focusRef);
    }catch(error){if(id===opened)say(error.message,'error');}
  }};
}
