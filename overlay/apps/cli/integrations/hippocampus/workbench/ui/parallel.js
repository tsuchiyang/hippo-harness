/** Peer pages subscribe to the workbench. Closing a page releases its view only. */
import { mergeReview } from './team-room.js';
import { chatMessages } from './workspace-events.js';
import { bindSendShortcut, composerResize, numberStepper, setFieldError, setNumberValue } from './form-controls.js';
export function parallelWorkspace({$,el,glyph,setText,reconcile,mountComposer,request,desktop,reasoning,workspaceProject,models,options,preferences,save,refresh,replies,openTask,returnChat,monitor,viewChanged,setupMessage,openPricing}) {
  let data={peers:[],mail:[],tasks:[]}, ids=[], activeId, split=false, creation, lastSeq=-1, toastTimer;
  const panes=new Map();
  // A successful stop stays removed while an older snapshot is in flight.
  const confirmedEnded=new Set();
  const statusText={enabled:'空闲',paused:'已暂停',queued:'排队中',working:'工作中',cancelling:'正在停止',completed:'已完成',blocked:'待核对',failed:'执行失败',interrupted:'可恢复',canceled:'已停止'};
  const getPeer=id=>data.peers.find(p=>p.id===id);
  const currentId=()=>ids.includes(activeId)?activeId:ids.at(-1);
  const ended=id=>confirmedEnded.has(id)||getPeer(id)?.status==='ended';
  const availablePeers=()=>data.peers.filter(p=>p.status!=='ended'&&!confirmedEnded.has(p.id));
  const taskFor=p=>p && data.tasks.find(t=>t.id===p.taskId);
  const projectName=path=>path.split(/[\\/]/u).filter(Boolean).at(-1)||path;
  const stateOf=p=>p.status==='enabled' ? taskFor(p)?.state||p.status : p.status;
  const active=t=>t && ['working','queued','cancelling'].includes(t.state);
  const visible=()=>!$('peer-space').hidden;
  const button=(label,action)=>{const node=el('button','',label);node.type='button';node.dataset.action=action;return node;};
  function say(id,text) {const n=$(id);n.textContent=text;n.hidden=!text;}
  function view() {return preferences().peerView??={open:false,ids:[],split:false,drafts:[]};}
  function pendingRequest(id) {return view().pending?.find(row=>row.id===id)?.request;}
  function rememberRequest(id, request) {
    const saved=view();saved.pending=(saved.pending??[]).filter(row=>row.id!==id);
    if(request)saved.pending.push({id,request});
  }
  function confirmedRequest(peer, submitted, tasks=data.tasks) {
    return tasks.some(t=>t.compose?.peerId===peer && t.compose.project===submitted.project &&
      t.messages.some(m=>m.requestId===submitted.requestId && m.text===submitted.prompt && m.modelId===submitted.modelId &&
        (m.parentId||'')===(submitted.parentId||'') && (m.reasoningEffort??null)===(submitted.reasoningEffort??null)));
  }
  function remember() {Object.assign(view(),{open:visible(),ids:[...ids],activeId:currentId(),split});void save();}
  function pruneClosedViews() {
    const available=id=>getPeer(id)&&!ended(id);
    const saved=view(), savedIds=saved.ids.filter(available), drafts=saved.drafts.filter(d=>!ended(d.id));
    ids=ids.filter(available);
    if(savedIds.length!==saved.ids.length||drafts.length!==saved.drafts.length){
      const savedActive=savedIds.includes(saved.activeId)?saved.activeId:savedIds.at(-1);
      Object.assign(saved,{ids:savedIds,drafts,activeId:savedActive});void save();
    }
  }
  const toast=$('peer-toast'), header=$('peer-header'), picker=$('peer-picker'), switcher=$('peer-switcher');
  picker.addEventListener('beforetoggle', event => {
    switcher.setAttribute('aria-expanded', String(event.newState === 'open'));
  });
  function closePicker() {
    if(picker.matches(':popover-open'))picker.hidePopover();
  }
  function clearToast() {
    clearTimeout(toastTimer);
    toast.replaceChildren();
  }
  function showEndedToast() {
    if(!visible())return;
    clearToast();
    toast.append(glyph('check'),el('span','','Agent 已结束并移除。'));
    toastTimer=setTimeout(clearToast,2800);
  }
  function hide() {
    if(!visible())return;
    clearToast();say('peer-notice','');
    closePicker();replies().closeMenu();header.hidden=true;
    $('peer-space').hidden=true;document.body.classList.remove('peer-mode');
    $('peers-view').setAttribute('aria-expanded','false');viewChanged(false);remember();
  }
  function show() {
    header.hidden=false;
    $('peer-space').hidden=false;document.body.classList.add('peer-mode');if(matchMedia('(max-width:760px)').matches)document.body.classList.remove('sidebar-toggled');
    $('peers-view').setAttribute('aria-expanded','true');viewChanged(true);render();remember();monitor();
  }
  function activatePane(id) {
    if(currentId()===id)return;
    activeId=id;
    render();remember();
  }
  function select(id) {
    if(!getPeer(id)||ended(id))return;
    closePicker();
    activeId=id;
    ids=split ? [...new Set([...ids,id])] : [id];render();remember();
    const page=panes.get(id);
    if(!page)return;
    page.input.closest('.peer-compose').scrollIntoView({block:'nearest'});
    page.input.focus({preventScroll:true});
  }
  function fillModels(select,current) {
    const choices=models().filter(m=>m.available);
    const sig=JSON.stringify([current,choices.map(m=>[m.id,m.label])]);
    if(select.dataset.catalog===sig)return;
    select.dataset.catalog=sig;
    const preferred=choices.some(m=>m.id===current)?current:choices[0]?.id;
    select.replaceChildren(...choices.map(m=>new Option(m.label,m.id)));
    if(preferred)select.value=preferred;
  }
  function draft(id) {return view().drafts.find(d=>d.id===id)?.text||'';}
  function writeDraft(id,text) {view().drafts=view().drafts.filter(d=>d.id!==id);if(text)view().drafts.push({id,text});void save();}
  const endDialog=$('peer-end-dialog'), endCancel=$('peer-end-cancel'), endConfirm=$('peer-end-confirm');
  let endTarget, ending=false;
  function askToEnd(peer) {
    endTarget=peer.id;
    $('peer-end-name').translate=false;
    $('peer-end-name').textContent=peer.name;
    say('peer-end-error','');
    endDialog.showModal();
    endCancel.focus();
  }
  function finishEndDialog() {
    endDialog.close();
    (availablePeers().length?switcher:$('peer-add')).focus({preventScroll:true});
    showEndedToast();
  }
  endCancel.onclick=()=>endDialog.close();
  endDialog.addEventListener('cancel',event=>{if(ending)event.preventDefault();});
  $('peer-end-form').onsubmit=async event=>{
    event.preventDefault();
    if(!endDialog.open||ending)return;
    const id=endTarget;
    if(ended(id)){finishEndDialog();return;}
    ending=endConfirm.disabled=endCancel.disabled=true;
    endConfirm.textContent='正在结束…';
    say('peer-end-error','');
    try{
      const result=await request({op:'peer.stop',peerId:id});
      if(result?.id!==id||result.status!=='ended')throw new Error('工作台未确认这个 Agent 已结束。');
      confirmedEnded.add(id);
      pruneClosedViews();render();finishEndDialog();
    }catch(error){
      say('peer-end-error',error.message);
    }finally{
      ending=endConfirm.disabled=endCancel.disabled=false;
      endConfirm.textContent='结束并移除';
      if(endDialog.open)endCancel.focus();
      await refresh();monitor();
    }
  };

  function pane(id) {
    const peer=getPeer(id);
    const node=el('section','peer-page');node.dataset.peer=id;
    const header=el('header','peer-page-head'), identity=el('div','peer-page-identity');
    const name=el('h2','',peer.name), folder=el('span','peer-page-project',projectName(peer.project));
    name.id='peer-heading-'+id;
    name.translate=folder.translate=false;
    name.title=peer.name;
    folder.title=peer.project;
    node.setAttribute('aria-labelledby',name.id);
    const peerStatus=el('span','peer-status');
    identity.append(name,folder);header.append(identity,peerStatus);
    const history=el('div','peer-chat');history.tabIndex=0;
    history.setAttribute('role','region');history.setAttribute('aria-label','独立对话');
    const transcript=el('div'), status=el('p','peer-muted');
    history.append(transcript,status);
    const letters=el('details','peer-mail'),summary=el('summary'),list=el('ol');
    letters.append(summary,list);
    const form=el('form','sheet peer-compose glass-surface'),input=el('textarea');
    const optic=el('span','glass-optic');optic.dataset.surface='composer';optic.setAttribute('aria-hidden','true');
    input.id='peer-input-'+id;input.rows=1;input.maxLength=12000;input.placeholder='输入任务…';input.setAttribute('aria-label','任务内容');input.value=draft(id);
    const tools=el('div','peer-composer-tools'),model=el('select','peer-model');model.setAttribute('aria-label','工作区模型');
    const effortBox=el('label','effort-tool'),effort=el('select');effort.setAttribute('aria-label','推理等级');effortBox.append(el('span','','推理'),effort);
    const fresh=el('input');fresh.type='checkbox';const fLabel=el('label','peer-control');fLabel.append(fresh,el('span','','新任务'));
    const send=button('发送','send');send.type='submit';send.classList.add('peer-send');
    const extras=el('div','peer-compose-options');extras.id='peer-options-'+id;extras.hidden=true;
    const expand=el('button','peer-control peer-compose-toggle');expand.type='button';
    expand.setAttribute('aria-controls',extras.id);
    expand.append(glyph('reply-more'));
    const entry=el('div','peer-entry'),mark=el('span','peer-input-mark','›');mark.setAttribute('aria-hidden','true');
    entry.append(mark,input,expand,send);
    tools.append(model,effortBox,fLabel);
    const controls=el('div','peer-actions peer-lifecycle');
    for(const [label,action] of [['任务详情','inspect'],['合入草稿','merge'],['暂停','pause'],['恢复','resume'],['结束 Agent','stop']]){
      const control=button(label,action);control.classList.add('peer-control');controls.append(control);
    }
    const dock=el('footer','peer-dock'), dockControls=el('div','peer-dock-controls');
    dockControls.append(letters,controls);extras.append(dockControls,tools);
    const setup=el('div','notice model-setup'), setupStatus=el('span'), pricing=el('button','underlined','查看模型计价');
    setupStatus.setAttribute('role','status');pricing.type='button';pricing.onclick=()=>openPricing(model.value);
    setup.append(setupStatus,pricing);setup.hidden=true;
    form.append(optic,extras,entry,setup);dock.append(form);node.append(header,history,dock);
    const heightControl=composerResize(input,{scroller:history});
    const page={node,history,transcript,status,peerStatus,summary,list,input,model,effort,effortBox,overrides:new Map(),send,fresh,setup,setupStatus,optic,heightControl,chatKey:'',mailKey:'',modelId:'',busy:false};
    function setExpanded(open) {
      const pinned=history.scrollHeight-history.scrollTop-history.clientHeight<45;
      extras.hidden=!open;
      form.dataset.expanded=String(open);
      const label=open?'收起选项':'展开选项';
      expand.setAttribute('aria-expanded',String(open));
      expand.setAttribute('aria-label',label);
      expand.title=label;
      input.rows=open?2:1;
      heightControl.show(open);
      if(pinned)history.scrollTop=history.scrollHeight;
    }
    setExpanded(false);
    expand.onclick=event=>{
      const open=extras.hidden;
      setExpanded(open);
      if(open&&event.detail===0)summary.focus({preventScroll:true});
    };
    form.addEventListener('keydown',event=>{
      if(event.key==='Escape'&&!extras.hidden){
        event.preventDefault();
        setExpanded(false);expand.focus({preventScroll:true});
      }
    });
    input.oninput=()=>{
      if(extras.hidden&&input.value.includes('\n'))setExpanded(true);
      writeDraft(id,input.value);updatePane(id,page);
    };
    bindSendShortcut(input, () => options().sendKey, () => { if (!send.disabled) form.requestSubmit(); });
    model.onchange=()=>{page.modelId=model.value;updatePane(id,page);};
    fresh.onchange=()=>updatePane(id,page);
    effort.onchange=async()=>{const current=model.value,value=effort.value;
      if(await reasoning.choose(current,value)){page.overrides.set(current,value);updatePane(id,page);}};
    form.onsubmit=async e=>{
      e.preventDefault();if(send.disabled)return;const peer=getPeer(id),task=taskFor(peer);
      const prior=pendingRequest(id);
      const body=prior??{modelId:model.value,reasoningEffort:effort.value||null,prompt:input.value.trim(),project:peer.project,
        parentId:fresh.checked?'':task?.id??'',requestId:crypto.randomUUID()};
      if(!prior && !body.parentId){const config=options();if(config.requests)body.requestLimit=config.requests;if(config.usd!=null)body.usdLimit=config.usd;}
      await operate(page,async()=>{
        if(!prior){
          rememberRequest(id,body);
          if(!await save()){rememberRequest(id);throw Error('草稿保存失败，本次发送尚未开始。');}
        }
        let result;
        try{result=await request({...body,parentId:body.parentId||null,op:'compose.submit',peerId:id});}
        catch(error){
          if(['INVALID_REQUEST','MODEL_UNAVAILABLE','MODEL_SETUP_REQUIRED','MODEL_BUSY','PROJECT_PATH','PROJECT_MISMATCH','WORKSPACE_PERMISSION'].includes(error.code)){
            rememberRequest(id);await save();
          }
          throw error;
        }
        if(!confirmedRequest(id,body,[result]))throw Error('工作台尚未确认这次发送。');
        rememberRequest(id);input.value='';fresh.checked=false;writeDraft(id,'');
      });
    };
    node.addEventListener('focusin',()=>activatePane(id));
    node.onclick=async e=>{
      activatePane(id);
      const action=e.target.closest('button')?.dataset.action;
      if(!action||action==='send')return;
      const peer=getPeer(id),task=taskFor(peer);
      if(action==='inspect'){if(task)openTask(task.compose.threadId);return;}
      if(action==='stop'){askToEnd(peer);return;}
      await operate(page,async()=>{
        if(action==='merge' && task?.compose.strategy) await mergeReview(request,task);
        else if(action==='merge'){const row=await request({op:'peer.merge',taskId:task.id});say('peer-notice','已合入 · '+(row.result?.publishedFiles||[]).join('、'));}
        else await request({op:'peer.'+action,peerId:id});
      });
    };
    return page;
  }
  async function operate(page,fn) {
    if(page.busy)return;page.busy=true;say('peer-notice','');render();
    try{await fn();}catch(e){say('peer-notice',e.message);}
    finally{page.busy=false;await refresh();render();monitor();}
  }
  function updatePane(id,page) {
    const peer=getPeer(id),task=taskFor(peer);if(!peer)return;
    showStatus(page.peerStatus,peer);
    const chatKey=[task?.id,task?.revision,peer.status].join('/');
    if(chatKey!==page.chatKey){
      page.chatKey=chatKey;
      const scrollTop=page.history.scrollTop;
      const selected=document.getSelection();
      const readingSelection=selected&&!selected.isCollapsed&&page.history.contains(selected.anchorNode);
      const pinned=page.history.scrollHeight-scrollTop-page.history.clientHeight<3&&!readingSelection;
      const rows=task?chatMessages(task,task.messages.length):[];
      const replyControls=replies();
      reconcile(page.transcript,rows,m=>task.id+'/'+m.key,m=>{
        const line=el('div','peer-turn');
        const author=el('small','',m.from==='user'?'你':'Agent');
        const message=el('p');
        message.translate=false;
        line.append(author,message);
        if(m.from==='assistant')line.append(replyControls.create());
        return line;
      },(line,m)=>{
        setText(line.querySelector('p'),m.text);
        const actions=line.querySelector('.reply-actions');
        if(actions)replyControls.update(actions,{taskId:task.id,index:Number(m.key),text:m.text,allowBranch:false});
      });
      page.status.className=task?.error?'peer-error':'peer-muted';
      page.status.hidden=Boolean(task&&!task.error);
      setText(page.status,task?.error||(!task?'等待第一项任务':''));
      page.history.scrollTop=pinned?page.history.scrollHeight:scrollTop;
    }
    const mails=data.mail.filter(m=>m.sender===id||m.recipient===id);
    const mailKey=JSON.stringify(mails.map(m=>[m.id,m.phase]));
    if(page.mailKey!==mailKey){
      page.mailKey=mailKey;page.summary.textContent='同伴通信 · '+mails.length;
      page.list.replaceChildren(...mails.map(m=>{
        const item=el('li'),from=getPeer(m.sender)?.name??m.sender,to=getPeer(m.recipient)?.name??m.recipient;
        const heading=el('small'),route=el('span','',from+' → '+to+' · '),message=el('p','',m.text);
        route.translate=message.translate=false;
        heading.append(route,el('span','',({queued:'已入信箱',received:'DSH 已接收',expired:'已过期',closed:'已关闭'}[m.phase])));
        item.append(heading,message);
        if(m.artifact){const evidence=el('details'),label=el('summary','',m.artifact.path+' · '+m.artifact.sha256.slice(0,10)),content=el('pre');
          evidence.append(label,content);item.append(evidence);
          evidence.ontoggle=async()=>{if(!evidence.open||content.textContent)return;try{const parts=[];let offset=0;
            do{const result=await request({op:'peer.artifact',peerId:id,messageId:m.id,offset});if(!result.text)break;parts.push(result.text);offset+=result.text.length;}while(offset<m.artifact.bytes);
            content.textContent=parts.join('');}catch(e){content.textContent=e.message;}};}
        return item;}));
    }
    const enabled=peer.status==='enabled', running=active(task);
    fillModels(page.model,(running && task.compose.modelId)||page.modelId||peer.modelId);
    const fixed=running ? task.compose.reasoningEffort : page.overrides.get(page.model.value);
    const model=models().find(m=>m.id===page.model.value);
    const effortReady=reasoning.render(page.effortBox,page.effort,model,fixed,!enabled||running||page.busy);
    const awaiting=Boolean(pendingRequest(id));
    const setup=enabled&&!awaiting?setupMessage(model,page.fresh.checked?undefined:task,peer.limits?.usd):'';
    page.setup.hidden=!setup;setText(page.setupStatus,setup);
    page.input.disabled=!enabled||page.busy;page.input.readOnly=awaiting;
    page.model.disabled=awaiting||!enabled||running||page.busy;
    page.fresh.disabled=awaiting||!enabled||running||!task||page.busy;
    page.send.disabled=!enabled||page.busy||!awaiting&&(!page.input.value.trim()||!page.model.value||!effortReady||Boolean(setup)||task?.state==='cancelling');
    page.send.title=awaiting?'核对并继续上次发送':'发送';
    for(const b of page.node.querySelectorAll('.peer-lifecycle button')){
      b.disabled=page.busy;
      if(b.dataset.action==='inspect')b.disabled||=!task;
      if(b.dataset.action==='merge')b.disabled||=peer.access!=='draft'||task?.state!=='completed';
      if(b.dataset.action==='pause')b.hidden=!enabled;
      if(b.dataset.action==='resume')b.hidden=peer.status!=='paused' && !(enabled&&['interrupted','failed','canceled'].includes(task?.state));
    }
  }
  function showStatus(node,peer) {
    const state=stateOf(peer);
    node.dataset.state=state;
    setText(node,statusText[state]);
  }
  function createSlot(peer) {
    const row=el('div','peer-slot');
    const card=button('','select');card.classList.add('peer-card');card.dataset.id=peer.id;
    const icon=el('span','peer-card-icon');icon.append(glyph('window'));
    const name=el('strong','peer-card-name');name.translate=false;
    const meta=el('span','peer-card-meta');meta.translate=false;
    card.append(icon,name,el('small','peer-status'),meta);
    card.onclick=()=>select(peer.id);
    const close=button('','close');
    close.classList.add('peer-control','peer-slot-close');
    close.title='关闭分栏';
    close.setAttribute('aria-label','关闭分栏 · '+peer.name);
    close.append(glyph('close'));
    close.onclick=()=>{
      ids=ids.filter(id=>id!==peer.id);
      render();remember();card.focus({preventScroll:true});
    };
    row.append(card,close);
    return row;
  }
  function render() {
    if(!visible())return;
    const loading=lastSeq<0;
    $('peer-add').disabled=switcher.disabled=$('peer-split').disabled=loading;
    $('peer-split').checked=split;if($('peer-dialog').open)fillModels($('peer-model'),$('peer-model').value||preferences().modelId);
    const rows=availablePeers(), selected=currentId();
    setText($('peer-count'),loading?'':String(rows.length));
    $('peer-picker-empty').hidden=rows.length>0;
    reconcile($('peer-slots'),rows,p=>p.id,createSlot,(row,peer)=>{
      const [card,close]=row.children;
      const task=taskFor(peer);
      close.hidden=!ids.includes(peer.id);
      card.setAttribute('aria-pressed',String(!close.hidden));
      card.setAttribute('aria-current',String(peer.id===selected));
      card.title=peer.project;
      setText(card.querySelector('.peer-card-name'),peer.name);
      showStatus(card.querySelector('.peer-status'),peer);
      setText(card.querySelector('.peer-card-meta'),task?.result?.answer||task?.title||peer.modelLabel);
    });
    const projects=[...new Set(ids.map(id=>getPeer(id)?.project).filter(Boolean))];
    const projectLabel=$('peer-project-label');
    projectLabel.parentElement.hidden=!projects.length;
    projectLabel.title=projects.join('\n');
    $('peers-title').title=projectLabel.title;
    setText(projectLabel,projects.map(projectName).join(' · '));
    const emptyEl=$('peer-empty');
    emptyEl.hidden=loading||!!ids.length;
    const emptyKey=rows.length?'pick':'create';
    if(emptyEl.dataset.emptyMode!==emptyKey){
      emptyEl.dataset.emptyMode=emptyKey;
      emptyEl.replaceChildren();
      const iconBox=el('div','peer-empty-icon');
      iconBox.append(glyph('columns'));
      const heading=el('strong','peer-empty-title',rows.length?'选择 Agent 进入协作':'开始 A2A 多 Agent 协作');
      const desc=el('p','peer-empty-desc',rows.length
        ?'从上方「Agent 列表」选择一位 Agent 打开独立工作区，或开启「分屏」同时查看多位成员。'
        :'创建一位独立 Agent，指定项目目录与模型，即可并行分配任务、隔离草稿并审阅合入。');
      const actRow=el('div','peer-empty-actions');
      const primaryBtn=el('button','peer-empty-primary',rows.length?'打开 Agent 列表':'＋ 新建 Agent');
      primaryBtn.type='button';
      primaryBtn.onclick=()=>rows.length?switcher.click():$('peer-add').click();
      actRow.append(primaryBtn);
      emptyEl.append(iconBox,heading,desc,actRow);
    }
    for(const [id,page] of panes)if(!ids.includes(id)){page.heightControl.dispose();page.releaseGlass();page.node.remove();panes.delete(id);}
    for(const id of ids){
      if(!getPeer(id))continue;
      if(!panes.has(id)){
        const page=pane(id);$('peer-panes').append(page.node);
        page.releaseGlass=mountComposer(page.optic);panes.set(id,page);
      }
      const page=panes.get(id);
      page.node.toggleAttribute('data-active',id===selected);
      updatePane(id,page);
    }
  }
  $('peers-view').onclick=()=>{
    if(visible()){hide();returnChat();return;}
    show();
    (switcher.disabled ? $('peer-workspace-select') : switcher).focus({preventScroll:true});
  };
  $('peer-back').onclick=()=>{hide();returnChat();};
  $('peer-split').onchange=()=>{
    const selected=currentId();
    split=$('peer-split').checked;
    ids=split ? [...new Set([...ids,...availablePeers().map(peer=>peer.id)])] : selected ? [selected] : [];
    activeId=selected??ids[0];
    closePicker();render();remember();
  };
  const createDialog=$('peer-dialog'), createForm=$('peer-form'), createButton=$('peer-create'), dismiss=$('peer-dismiss');
  for (const id of ['peer-requests', 'peer-usd']) numberStepper($(id));
  const createFields=[
    ['peer-name',input=>input.value.trim()?'':'请输入 Agent 名称。'],
    ['peer-project',input=>/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+|\/(?!\/))/iu.test(input.value.trim())?'':'请选择项目文件夹的完整路径。'],
    ['peer-model',input=>input.value?'':'请选择一个可用模型。'],
    ['peer-requests',input=>input.validity.valid&&(!input.value||Number.isSafeInteger(input.valueAsNumber))?'':'请求上限须为正整数。'],
    ['peer-usd',input=>input.validity.valid?'':'请输入有效的美元金额，最多两位小数。'],
  ];
  function fieldError(id,message) {
    setFieldError($(id),message,$(id+'-error'));
  }
  function validateCreation() {
    let first;
    for(const [id,check] of createFields){
      const input=$(id), message=check(input);
      fieldError(id,message);
      if(message&&!first)first=input;
    }
    if(!first)return true;
    const budget=first.closest('details');if(budget)budget.open=true;
    first.focus();
    return false;
  }
  for(const [id] of createFields)for(const event of ['input','change'])$(id).addEventListener(event,()=>{
    fieldError(id,'');say('peer-form-error','');
  });
  createDialog.addEventListener('cancel',event=>{if(createButton.disabled)event.preventDefault();});
  $('peer-add').onclick=async()=>{
    const requestId=creation=crypto.randomUUID();
    createForm.reset();createForm.querySelector('.peer-budget').open=false;
    setNumberValue($('peer-requests'),options().requests||'');
    setNumberValue($('peer-usd'),options().usd??'');
    say('peer-form-error','');for(const [id] of createFields)fieldError(id,'');
    $('peer-project').value=workspaceProject()||getPeer(currentId())?.project||'';
    delete $('peer-model').dataset.catalog;
    fillModels($('peer-model'),preferences().modelId);createDialog.showModal();$('peer-name').focus();
    try{
      const presets=await request({op:'native.presets'});
      if(createDialog.open&&creation===requestId)$('peer-preset').replaceChildren(new Option('使用默认预设',''),...presets.map(p=>new Option(p.id,p.id)));
    }catch{ /* Keep the default DSH preset available. */ }
  };
  $('peer-browse').onclick=async()=>{
    const requestId=creation;
    try{
      const value=await desktop?.chooseDirectory();
      if(!createDialog.open||creation!==requestId)return;
      if(value){$('peer-project').value=value;fieldError('peer-project','');say('peer-form-error','');}
      $('peer-project').focus();
    }catch(error){if(createDialog.open&&creation===requestId)say('peer-form-error',error.message);}
  };
  dismiss.onclick=()=>createDialog.close();
  createForm.onsubmit=async event=>{
    event.preventDefault();if(!createDialog.open||createButton.disabled)return;
    say('peer-form-error','');
    if(!validateCreation())return;
    createButton.disabled=dismiss.disabled=true;createButton.textContent='正在创建…';
    try{
      const value=id=>options().professional&&$(id).value?Number($(id).value):null;
      const peer=await request({op:'peer.create',requestId:creation,name:$('peer-name').value.trim(),modelId:$('peer-model').value,project:$('peer-project').value.trim(),access:$('peer-access').value,preset:$('peer-preset').value,requestLimit:value('peer-requests'),usdLimit:value('peer-usd')});
      if(!await refresh()&&!getPeer(peer.id))data.peers=[...data.peers,peer];
      createDialog.close();select(peer.id);monitor();
    }catch(error){say('peer-form-error',error.message);}
    finally{createButton.disabled=dismiss.disabled=false;createButton.textContent='创建 Agent';}
  };
  return {visible,hide,selectedPeer:()=>getPeer(currentId()),
    open(id){show();select(id);}, create(){show();$('peer-add').click();}, selection:currentId,
    refreshControls:render,restore(preferOpen){
    const saved=view();ids=[...saved.ids];activeId=saved.activeId;split=saved.split;
    if(preferOpen??saved.open)show();
    else if(preferOpen===false&&saved.open)remember();
    $('peers-view').disabled=false;
  },update(snapshot){
    if(snapshot.seq<lastSeq)return;
    lastSeq=snapshot.seq;data={peers:snapshot.peers||[],tasks:snapshot.tasks,mail:snapshot.mail||[]};
    for(const peer of data.peers)if(peer.status==='ended')confirmedEnded.delete(peer.id);
    for(const row of view().pending??[]){
      if(!confirmedRequest(row.id,row.request))continue;
      rememberRequest(row.id);
      const page=panes.get(row.id);if(page)page.input.value='';
      writeDraft(row.id,'');
    }
    pruneClosedViews();render();
    if(endDialog.open&&!ending&&ended(endTarget))finishEndDialog();
  }};
}
