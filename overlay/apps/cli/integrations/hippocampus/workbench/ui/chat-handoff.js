import { copyFor } from './language.js';

const statusText = {
  accepted: '已接受', proposed: '待讨论建议', superseded: '已取代', open: '待解问题', goal: '当前目标',
  queued: '排队中', working: '执行中', cancelling: '停止中', canceled: '已停止', completed: '已完成',
  failed: '失败', interrupted: '等待恢复', blocked: '等待核对', paused: '已暂停', pending: '等待送达',
};
const hasTask = value => typeof value?.taskId === 'string' && value.taskId !== '';
const label = value => copyFor(statusText[value] || value || '暂无记录');
const option = (text, value) => new Option(text, value);
const amount = nano => 'USD ' + (nano / 1e9).toLocaleString('en', {maximumFractionDigits:9});
const fresh = () => crypto.randomUUID();

/** One view of the Host's origin, immutable revisions and linked task receipts. */
export function chatHandoff({ $, el, request, desktop, attachmentEndpoint, context, prefs, persist, openTask, openOrigin, renderMarkdown, artifactsChanged }) {
  const dialog = $('chat-handoff'), editor = $('handoff-text');
  const drafts = new Map(), importedFiles = new Map(), inputDrafts = new Map(), requestIds = new Map();
  let source = '', artifact = '', revision = 0, exact = '', written = '', list;
  let origins = [], targets = {spaces:[]}, busy = false, readEpoch = 0, overviewEpoch = 0, editorEpoch = 0;
  let overviewKey, dialogKey, initialized = false, sourceMessage, proposalMessage, currentTarget = '', executionModel = '';
  let lastOverviewAt=0,lastDialogAt=0,overviewActive=false;
  let boundInputs=[],cardSignature='',overviewArtifacts='';
  const slot = () => JSON.stringify([source,artifact,revision]);
  const note = text => { $('handoff-note').textContent = text; };
  const pending = () => prefs().m2aPending?.find(item => item.originId === source);
  const body = () => [source,artifact,revision].every(Boolean) ? {originId:source,artifactId:artifact,revision} : undefined;
  const inputRef = item => 'attachment:'+(item.image??item.file).attachmentId;
  const selectedInputs = () => (inputDrafts.get(slot())??[]).filter(item=>written.includes(inputRef(item)));
  const isDirty = () => written !== exact || selectedInputs().some(item=>!boundInputs.some(f=>inputRef(f)===inputRef(item)));
  const receiptRows = () => list?.dispatches || [];
  const selectRows = (node, options, selected) => {
    const items = options.map(o => [String(o.value),o.text]);
    const key = JSON.stringify(items);
    if (node.dataset.options !== key) { node.replaceChildren(...options); node.dataset.options = key; }
    node.value = selected;
  };
  function action(text, handler) {
    const node = el('button', 'underlined', text);
    node.type = 'button'; node.onclick = () => void run(handler);
    return node;
  }
  async function run(handler) {
    if (busy) return;
    busy = true; stateControls(); note('');
    try { await handler(); }
    catch (error) { note(error.message || copyFor('操作失败，请重试')); }
    finally { busy = false; stateControls(); }
  }
  function rememberEditor() {
    if (!initialized) return;
    if (isDirty()) drafts.set(slot(), written);
    else drafts.delete(slot());
  }
  function editValue(value) {
    written = value; editor.value = value; rememberEditor(); stateControls();
  }
  editor.oninput = () => editValue(editor.value);
  editor.addEventListener('paste', event => {
    if (!event.clipboardData || editor.selectionStart !== 0 || editor.selectionEnd !== editor.value.length) return;
    event.preventDefault(); editValue(event.clipboardData.getData('text/plain'));
  });
  function stateControls() {
    const ready = context().enabled && !busy, selected = Boolean(body()), unsaved = isDirty();
    const card=$('handoff-human'),bodyNode=$('handoff-human-body');
    card.hidden=!written.trim();
    if(!card.hidden){
      const excerpt=written.slice(0,2800),heading=/^#\s+(.+)$/mu.exec(excerpt);
      const first=heading?.[1] || list?.artifacts?.find(a=>a.artifactId===artifact)?.title || excerpt.split('\n').find(line=>line.trim())?.slice(0,100);
      const key=JSON.stringify([source,artifact,revision,excerpt,written.length,unsaved,currentTarget]);
      if(cardSignature!==key){
        cardSignature=key;$('handoff-human-title').textContent=first;
        $('handoff-human-source').textContent=[$('handoff-origin').selectedOptions[0]?.textContent,revision?'v'+revision:copyFor('新文稿'),
          unsaved?copyFor('未保存'):null,$('handoff-target').selectedOptions[0]?.textContent].filter(Boolean).join(' · ');
        const text=heading?.index===0?written.slice(heading[0].length).trimStart():written;
        renderMarkdown(bodyNode,text.slice(0,2400),new Map());
        if(text.length>2400)bodyNode.append(action('阅读完整文稿',()=>{$('handoff-edit').open=true;editor.focus();}));
      }
    }
    $('handoff-save').disabled = !ready || !written.trim() || (!unsaved && selected);
    $('handoff-import').disabled = !ready;
    const saved=boundInputs.filter(item=>written.includes(inputRef(item))), staged=selectedInputs().filter(item=>!saved.some(v=>inputRef(v)===inputRef(item)));
    $('handoff-add-input').disabled=!ready || saved.length+staged.length>=5;
    $('handoff-inputs').textContent=[[saved,'已绑定输入'],[staged,'待保存输入']].filter(([items])=>items.length)
      .map(([items,title])=>copyFor(title)+' · '+items.map(item=>item.name).join('、')).join(' / ');
    $('handoff-export').disabled = !ready || !selected;
    $('handoff-dispatch').disabled = !ready || (!pending() && (!selected || unsaved || !executionModel || !currentTarget));
    $('handoff-model').disabled = !ready || Boolean(pending()) || !$('handoff-model').options.length;
    $('handoff-target').disabled = !ready || Boolean(pending());
    $('handoff-close').disabled = busy;
    for (const id of ['handoff-origin','handoff-artifact','handoff-revision']) $(id).disabled = busy || $(id).options.length < 2;
    editor.readOnly = busy;
    $('handoff-decision-save').disabled = !ready || !source || !$('handoff-decision-text').value.trim();
    const policy=list?.policy;
    $('handoff-policy-toggle').disabled=!ready || !source || (!policy?.enabled && (!currentTarget || !executionModel));
    $('handoff-policy-toggle').textContent=policy?.enabled?'撤销此授权':'授权此来源';
    $('handoff-ready').hidden=!policy?.enabled;
    $('handoff-ready').disabled=!ready || !selected || unsaved;
    const dest=targets.spaces.find(s=>s.id===policy?.target);
    $('handoff-policy-state').textContent=policy?.enabled?
      [copyFor('已授权目标'),dest?.name || policy.target,policy.modelId].join(' · '):'仅将明确标为就绪的修订发送到所选工作区和模型';
    const already = receiptRows().some(row=>row.artifactId===artifact && row.revision===revision && row.target===currentTarget);
    $('handoff-dispatch').textContent = pending() ? '重新确认上次交接' : already ? '再次执行此修订' : '发送给 Agent';
    for (const button of $('handoff-receipts').querySelectorAll('button')) button.disabled = !ready;
  }
  function displayDecision(item, superseded) {
    const row = el('p','handoff-decision');
    const stamp = item.source?.startsWith('assistant:') || item.source === 'model' ? '模型建议' : '用户记录';
    row.append(el('strong','',label(superseded.has(item.id)?'superseded':item.status) + ' · ' + copyFor(stamp)), el('span','', '　'+item.text));
    row.lastChild.translate = false;
    return row;
  }
  function bindSelection(select, fn) {
    select.addEventListener('change', () => { void run(async () => { rememberEditor(); await fn(select.value); }); });
  }
  function controlsForSource() {
    const native = context().origin;
    const choices = [option(copyFor('新外部对话'), '')];
    if (native) choices.unshift(option(copyFor('当前 Chat 对话'),native));
    for (const item of origins) if (item.originId !== native) choices.push(option(item.title || item.originId,item.originId));
    selectRows($('handoff-origin'),choices,source);
    $('handoff-continue').hidden=!source || source===native || origins.find(o=>o.originId===source)?.kind!=='chat';
    const files = list?.artifacts || [];
    selectRows($('handoff-artifact'),[option(copyFor('新文稿'),''),...files.map(a=>option(a.title || a.sourceName || a.artifactId,a.artifactId))],artifact);
    const current=files.find(a=>a.artifactId === artifact);
    selectRows($('handoff-revision'),(current?.versions || []).map(v=>option('v'+v.revision+' · '+v.bytes+' B',String(v.revision))),String(revision));
    const v = current?.versions.find(item=>item.revision===revision);
    $('handoff-digest').textContent = v ? 'SHA-256 '+v.digest.replace(/^sha256:/u,'') : '';
    $('handoff-adapter').textContent = list?.adapter?.connected===true ? '外部连接器已连接' : '外部连接器未连接，可导入文件或粘贴 Markdown';
    const decisions = list?.decisions || [];
    const replaced=new Set(decisions.map(d=>d.supersedes).filter(Boolean));
    $('handoff-decision-list').replaceChildren(...decisions.map(d=>displayDecision(d,replaced)));
    const previous = $('handoff-supersedes').value;
    selectRows($('handoff-supersedes'),[option(copyFor('无'),''),...decisions.map(d=>option(d.text,d.id))],decisions.some(d=>d.id===previous)?previous:'');
    renderReceipts($('handoff-receipts'),receiptRows(),false,files);
    stateControls();
  }
  function renderReceipts(host, rows, compact, files) {
    const names=new Map(files.map(file=>[file.artifactId+'@'+file.revision,file.title || file.sourceName]));
    const signature=JSON.stringify([document.documentElement.lang,[...names],rows,compact?null:[source,artifact,revision,isDirty()]]);
    if(host.dataset.receipts===signature)return;
    host.dataset.receipts=signature;
    host.replaceChildren();
    if (!rows.length && !compact) host.append(el('p','output-note','尚无交接任务'));
    for (const receipt of rows) {
      const row = el('article','handoff-receipt'), header = el('header');
      const title = el('strong','',[names.get(receipt.artifactId+'@'+receipt.revision),'v'+receipt.revision,receipt.stage==='budget-paused'?copyFor('预算已暂停'):label(receipt.state)].filter(Boolean).join(' · '));
      const view = action('打开任务',()=>openTask(receipt));
      view.disabled = !hasTask(receipt); header.append(title);
      if (hasTask(receipt)) header.append(view);
      row.append(header);
      if (hasTask(receipt)) {
        const id=el('small','output-note',receipt.taskId);id.translate=false;id.setAttribute('data-professional-only','');row.append(id);
      }
      if (receipt.summary) { const summary=el('p','',receipt.summary);summary.translate=false;row.append(summary); }
      if (!compact) {
        for (const [key,value] of [['已保存的部分回复',receipt.partial],['验收记录',receipt.verification],['待完成',receipt.remaining],['待核对操作',receipt.unresolved]]) {
          if (!value || Array.isArray(value)&&!value.length) continue;
          const details=el('details');const detail=el('pre','',typeof value==='string'?value:JSON.stringify(value,null,2));
          details.append(el('summary','',key),detail);row.append(details);
        }
        const usage=receipt.usage;
        if (usage) row.append(el('p','output-note',[Number.isFinite(usage.requests)?copyFor('请求数')+' '+usage.requests:'',
          Number.isFinite(usage.knownNano)?copyFor('已知估算')+' '+amount(usage.knownNano):'',
          usage.heldNano ? copyFor('已预留')+' '+amount(usage.heldNano):'',usage.unknown?copyFor('尚未核清')+' '+usage.unknown:''].filter(Boolean).join(' · ')));
      }
      const actions=el('div','handoff-actions');
      for(const output of receipt.outputs || []) {
        const link=action(output.name,()=>openTask(receipt,output));
        link.translate=false;link.title=output.ref;actions.append(link);
      }
      if (!compact) {
        const change=(op,extra={})=>async()=>{
          await request({op,originId:source,intentId:receipt.intentId,...extra}); await refreshList();
        };
        if(!hasTask(receipt) && ['accepted','waiting'].includes(receipt.state)){
          actions.append(action('重试送达',change('m2a.redeliver')),action('撤回交接',change('m2a.cancel')));
        }
        if (receipt.resumable) actions.append(action('恢复原任务',change('m2a.resume')));
        if (['queued','working','running','paused','interrupted','blocked'].includes(receipt.state) && (receipt.resumable || ['queued','working','running'].includes(receipt.state)))
          actions.append(action('取消 Agent 任务',change('m2a.cancel')));
        const selected=body();
        if (selected && !isDirty() && hasTask(receipt) && ['queued','working','running','paused','interrupted','blocked','completed'].includes(receipt.state) && (receipt.revision!==revision || receipt.artifactId!==artifact)) {
          actions.append(action('向此任务补充所选修订',()=>saveOnce('m2a.amend',{...selected,intentId:receipt.intentId},async()=>{
            await refreshList();note(copyFor('修订已送达，尚未确认采用'));
          })));
        }
        actions.append(action('复制回执',()=>exportResult({originId:source,intentId:receipt.intentId},true)),
          action('导出回执',()=>exportResult({originId:source,intentId:receipt.intentId},false)));
        for(const amendment of receipt.amendments || []){
          row.append(el('p','output-note','v'+amendment.revision+' · '+
            (amendment.delivery==='delivered'?copyFor('修订已送达，尚未确认采用'):label('pending'))));
          const impact=amendment.impact;if(!impact)continue;
          const details=el('details');details.append(el('summary','',impact.unchanged?'修订内容相同':'修订影响'));
          for(const [key,title] of [['changedSections','已变更章节'],['retainedOutputs','可沿用成果'],['reviewOutputs','需要复核的成果']]){
            if(impact[key]?.length)details.append(el('p','',copyFor(title)+' · '+impact[key].join('、')));
          }
          row.append(details);
        }
        const protocol=el('details');protocol.setAttribute('data-professional-only','');
        const fields=['intentId','artifactId','revision','taskId','runId','target','checkpoint'].filter(key=>receipt[key]!=null);
        protocol.append(el('summary','','交接协议'),el('pre','',JSON.stringify(Object.fromEntries(fields.map(k=>[k,receipt[k]])),null,2)));row.append(protocol);
      }
      if (actions.childElementCount) row.append(actions);
      host.append(row);
    }
  }
  async function loadEditor() {
    const generation=++editorEpoch, selected=body(), key=slot();
    const raw = selected ? await request({op:'m2a.read',...selected}) : {text:''};
    if(generation!==editorEpoch || key!==slot())return;
    if(typeof raw?.text!=='string')throw Error(copyFor('无法读取所选修订'));
    boundInputs=raw.inputs??[];exact=raw.text;written=drafts.get(key)??exact;editor.value=written;initialized=true;stateControls();
  }
  async function refreshList(selectSaved) {
    const generation=++readEpoch, anchor=source;
    const value=source ? await request({op:'m2a.list',originId:source}) : {artifacts:[],decisions:[],dispatches:[]};
    if (generation!==readEpoch || anchor!==source) return;
    list=value;
    const old=slot();
    if (selectSaved?.artifactId) { artifact=selectSaved.artifactId; revision=selectSaved.revision; }
    else if(artifact && !list.artifacts.some(a=>a.artifactId===artifact)) {artifact='';revision=0;}
    const held=pending();
    if(held && receiptRows().some(d=>d.intentId===held.intentId && (hasTask(d) || ['canceled','failed'].includes(d.state)))) {
      prefs().m2aPending=prefs().m2aPending.filter(p=>p.intentId!==held.intentId);await persist();
    }
    if (anchor===context().origin) renderOverview(receiptRows(),list.artifacts);
    if (old!==slot() || !initialized) await loadEditor();
    controlsForSource();
  }
  async function fetchChoices() {
    const [originList, spaces]=await Promise.all([request({op:'m2a.origins'}),request({op:'m2a.targets'})]);
    origins=originList; targets=spaces;
    if(!targets.spaces.some(s=>s.id===currentTarget))currentTarget=targets.current;
    selectRows($('handoff-target'),targets.spaces.map(s=>option(s.name,s.id)),currentTarget);
    const available=context().models.filter(m=>m.available);
    executionModel=available.some(m=>m.id===executionModel)?executionModel:context().modelId;
    selectRows($('handoff-model'),available.map(m=>option(m.label,m.id)),executionModel);
    if(!$('handoff-model').value)executionModel='';
  }
  async function open(originId=context().origin) {
    rememberEditor();
    source=originId || '';artifact='';revision=0;initialized=false;sourceMessage=proposalMessage=undefined;executionModel=context().modelId;currentTarget='';
    $('handoff-decision-text').value='';$('handoff-decision-status').disabled=false;
    list=undefined;boundInputs=[];exact='';written='';editor.value='';
    $('handoff-sources').open=false;$('handoff-edit').open=false;$('handoff-execution').open=false;
    if (!dialog.open) dialog.showModal();
    await fetchChoices();
    if (source && !context().origin && !origins.some(row=>row.originId===source)) source='';
    await refreshList();
    const latest=list?.artifacts?.at(-1);
    if(latest){artifact=latest.artifactId;revision=latest.revision;await loadEditor();controlsForSource();}
    else $('handoff-edit').open=true;
  }
  async function saveOnce(op, data, after) {
    const fingerprint=JSON.stringify([op,data]);
    let requestId=requestIds.get(fingerprint);
    if (!requestId) { requestId=fresh(); requestIds.set(fingerprint,requestId); }
    const result=await request({op,...data,requestId});
    await after(result);
    requestIds.delete(fingerprint);
  }
  async function upload(data,name,mediaType='application/octet-stream') {
    const response=await fetch(attachmentEndpoint,{method:'POST',credentials:'same-origin',redirect:'error',
      headers:{'Content-Type':mediaType,'X-Hippo-Attachment-Name':encodeURIComponent(name)},body:data,signal:AbortSignal.timeout(30000)});
    const value=await response.json();
    if(!response.ok)throw Error(value?.error?.message || copyFor('文件导入失败'));
    return value;
  }
  async function saveDocument(payload) {
    const oldSlot=slot(), sourceBefore=source;
    await saveOnce('m2a.save',{...(source?{originId:source}:{}),...(artifact?{artifactId:artifact,baseRevision:revision}:{}),...payload},async result=>{
      if (!result.originId || !result.artifactId) throw Error(copyFor('无法读取所选修订'));
      drafts.delete(oldSlot);importedFiles.delete(oldSlot);inputDrafts.delete(oldSlot);source=result.originId;sourceMessage=undefined;initialized=false;
      if(!sourceBefore)await fetchChoices();
      await refreshList(result);note(copyFor('修订已保存'));
    });
  }
  async function saveText() {
    const inputs=selectedInputs(), selected=inputs.length?{inputs}:{};
    if (sourceMessage && written===sourceMessage.text) return saveDocument({sourceMessageId:sourceMessage.index,...selected});
    const imported=importedFiles.get(slot());
    if(imported && written===imported.text)return saveDocument({file:imported.file,sourceName:imported.name,...selected});
    const data=new Blob([written],{type:'text/markdown'});
    if(data.size>512*1024)throw Error(copyFor('Markdown 文稿最多 512 KiB'));
    return saveDocument({...selected,...(data.size>40*1024?{file:await upload(data,'handoff.md'),sourceName:'handoff.md'}:{text:written})});
  }
  function addInputs(items) {
    const pending=new Map(selectedInputs().map(item=>[inputRef(item),item]));
    const already=new Set(boundInputs.filter(item=>written.includes(inputRef(item))).map(inputRef));
    let draft=written;
    const eol=written.includes('\r\n')?'\r\n':'\n';
    for(const item of items) {
      const ref=inputRef(item);
      if(!already.has(ref))pending.set(ref,item);
      if(pending.size+already.size>5)throw Error(copyFor('每个修订最多引用 5 个输入文件'));
      if(!draft.includes(ref))draft+=(draft&&!draft.endsWith('\n')?eol:'')+item.name+'　'+ref+eol;
    }
    inputDrafts.set(slot(),[...pending.values()]);editValue(draft);
  }
  function executionSelection() {
    const ctx=context(), destination=targets.spaces.find(s=>s.id===currentTarget);
    const project=currentTarget===targets.current?ctx.project:destination?.project;
    return {target:currentTarget,modelId:executionModel,
      reasoningEffort:(executionModel===ctx.modelId?ctx.effort:ctx.efforts?.[executionModel])||null,...(project?{project}:{})};
  }
  async function dispatch() {
    let operation=pending();
    if (!operation) {
      const selected=body();
      if(!selected || isDirty() || !executionModel || !currentTarget)return;
      operation={...selected,intentId:fresh(),...executionSelection()};
      prefs().m2aPending=[...(prefs().m2aPending || []),operation];
    }
    if(!await persist())throw Error(copyFor('交接编号未能保存，请重试'));
    try { await request({op:'m2a.dispatch',...operation}); }
    catch(error) {
      await refreshList();
      if(!pending())return;
      if(error.status>=400 && error.status<500 && !receiptRows().some(r=>r.intentId===operation.intentId)){
        prefs().m2aPending=prefs().m2aPending.filter(p=>p.intentId!==operation.intentId);await persist();
      }
      throw error;
    }
    await refreshList();note(copyFor('已取得交接回执'));
  }
  async function exportResult(selection,copy) {
    if (!selection) return;
    if (!copy && desktop?.saveHandoff) { await desktop.saveHandoff(selection); return; }
    const result=await request({op:'m2a.export',...selection});
    if(copy){await (desktop?.copyReply ? desktop.copyReply(result.markdown) : navigator.clipboard.writeText(result.markdown));note(copyFor('回执已复制'));return;}
    const a=document.createElement('a'), url=URL.createObjectURL(new Blob([result.markdown],{type:'text/markdown;charset=utf-8'}));
    a.href=url;a.download=result.name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1500);
  }
  function renderOverview(rows,files=[]) {
    const host=$('chat-linked-tasks'), desk=host.closest('.desk');
    const docs=JSON.stringify([context().origin,files.map(f=>[f.artifactId,f.revision,f.digest])]);
    if(docs!==overviewArtifacts){overviewArtifacts=docs;if(files.length)artifactsChanged();}
    const pinned=desk.scrollHeight-desk.clientHeight-desk.scrollTop<3;
    host.hidden=!context().chat || !rows.length;
    overviewActive=rows.some(r=>['accepted','waiting','queued','working','running','cancelling'].includes(r.state));
    if(host.hidden) {host.replaceChildren();delete host.dataset.receipts;return;}
    renderReceipts(host,rows,true,files);
    if(pinned && document.getSelection()?.isCollapsed!==false)desk.scrollTop=desk.scrollHeight;
  }
  function sync() {
    const ctx=context(),now=Date.now(),key=JSON.stringify([ctx.chat,ctx.origin,ctx.seq,ctx.enabled]);
    if(key!==overviewKey || overviewActive && now-lastOverviewAt>=4000) {
      lastOverviewAt=now;
      const generation=++overviewEpoch;overviewKey=key;
      if(!ctx.chat||!ctx.origin)renderOverview([]);
      else if(ctx.enabled)void request({op:'m2a.list',originId:ctx.origin}).then(data=>{
        if(generation===overviewEpoch)renderOverview(data.dispatches || [],data.artifacts || []);
      },()=>{if(generation===overviewEpoch)overviewKey=undefined;});
    }
    const active=receiptRows().some(r=>['accepted','waiting','queued','working','running','cancelling'].includes(r.state));
    if(dialog.open && !busy && (dialogKey!==key || active && now-lastDialogAt>=4000)){
      dialogKey=key;lastDialogAt=now;void refreshList().catch(error=>note(error.message));
    }
    if(dialog.open)stateControls();
  }
  $('chat-artifacts').onclick=()=>void run(()=>open());
  $('handoff-continue').onclick=()=>void run(async()=>{await openOrigin(source);dialog.close();});
  $('handoff-close').onclick=()=>dialog.close();
  dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
  dialog.addEventListener('close',()=>{rememberEditor();++readEpoch;++editorEpoch;});
  bindSelection($('handoff-origin'),async id=>{source=id;artifact='';revision=0;sourceMessage=proposalMessage=undefined;
    $('handoff-decision-text').value='';$('handoff-decision-status').disabled=false;initialized=false;await refreshList();});
  bindSelection($('handoff-artifact'),async id=>{artifact=id;revision=list.artifacts.find(a=>a.artifactId===id)?.revision || 0;sourceMessage=undefined;await loadEditor();controlsForSource();});
  bindSelection($('handoff-revision'),async id=>{revision=Number(id);sourceMessage=undefined;await loadEditor();controlsForSource();});
  $('handoff-target').onchange=e=>{currentTarget=e.target.value;stateControls();};
  $('handoff-model').onchange=e=>{executionModel=e.target.value;stateControls();};
  $('handoff-save').onclick=()=>void run(saveText);
  $('handoff-import').onclick=()=>$('handoff-file').click();
  $('handoff-file').onchange=e=>{const file=e.target.files[0];e.target.value='';if(file)void run(async()=>{
    if(file.size>512*1024)throw Error(copyFor('Markdown 文稿最多 512 KiB'));
    let text;
    try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer());}
    catch{throw Error(copyFor('请选择 UTF-8 编码的 Markdown 文件'));}
    const uploaded=await upload(file,file.name);
    importedFiles.set(slot(),{file:uploaded,name:file.name,text});sourceMessage=undefined;editValue(text);
    await saveText();});};
  $('handoff-add-input').onclick=()=>{if(!desktop?.addLocal){$('handoff-input-file').click();return;}
    void run(async()=>{const result=await desktop.addLocal('file',5);
      if(result.items?.length)addInputs(result.items);
      if(result.error)throw Error(result.error);});};
  $('handoff-input-file').onchange=e=>{const files=[...e.target.files];e.target.value='';if(files.length)void run(async()=>{
    if(files.length>5)throw Error(copyFor('每个修订最多引用 5 个输入文件'));
    const uploads=[];
    for(const file of files) uploads.push(await upload(file,file.name,['image/png','image/jpeg','image/webp','image/gif'].includes(file.type)?file.type:undefined));
    addInputs(uploads);});};
  $('handoff-export').onclick=()=>void run(()=>exportResult(body(),false));
  $('handoff-dispatch').onclick=event=>{if(event.detail<2)void run(dispatch);};
  $('handoff-policy-toggle').onclick=()=>void run(async()=>{
    const enabled=!list?.policy?.enabled;
    await request({op:'m2a.policy',originId:source,enabled,...(enabled?executionSelection():{})});
    await refreshList();
  });
  $('handoff-ready').onclick=()=>void run(async()=>{const selected=body();if(!selected || isDirty())return;
    await request({op:'m2a.ready',...selected});await refreshList();note(copyFor('已取得交接回执'));});
  $('handoff-decision-text').oninput=stateControls;
  $('handoff-decision-save').onclick=()=>void run(async()=>{
    const text=$('handoff-decision-text').value,status=$('handoff-decision-status').value,supersedes=$('handoff-supersedes').value;
    await saveOnce('m2a.decision',{originId:source,text,status,...(proposalMessage?{sourceMessageId:proposalMessage}:{}),...(supersedes?{supersedes}:{})},
      async()=>{proposalMessage=undefined;$('handoff-decision-text').value='';$('handoff-decision-status').disabled=false;await refreshList();});
  });
  return {sync, async fromReply(task,index,text,proposal=false){
    await run(async()=>{
      await open(task.id);
      if(proposal){
        $('handoff-decisions').open=true;
        if(text.length<=2400){await saveOnce('m2a.decision',{originId:task.id,sourceMessageId:String(index),status:'proposed'},()=>refreshList());}
        else{proposalMessage=String(index);$('handoff-decision-status').value='proposed';$('handoff-decision-status').disabled=true;
          note(copyFor('从原回复中粘贴需要记录的原句（最多 2400 字）'));$('handoff-decision-text').focus();}
        return;
      }
      rememberEditor();artifact='';revision=0;sourceMessage={index:String(index),text};
      boundInputs=[];exact='';initialized=true;$('handoff-edit').open=true;editValue(text);controlsForSource();editor.focus();
    });
  }};
}
