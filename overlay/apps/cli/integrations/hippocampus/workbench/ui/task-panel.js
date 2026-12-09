import { interactionTitle, taskStatusKey } from './workspace-events.js';
import { t } from './locale.js';
import { validateFields } from './form-controls.js';

/** Task controls share the composer page; collapsing the rail only changes its presentation. */
export function taskPanel({ $, el, request, accept, refresh, feedback, professional }) {
  let task, expanded = false, initialTeam = false, initialPlan=false, busy = false;
  let pendingTeam,pendingPlan;
  const renderedLogs=new WeakMap();
  const states = { paused:'已暂停',working:'进行中', returned:'已交回主助手', stale:'目标已更新', canceled:'已停止', failed:'失败',
    unknown:'结果未知', running:'执行中', succeeded:'成功', issued:'已发出', confirmed:'已确认', complete:'已保存', queued:'待整理' };
  const label = key => states[key] || key;
  const line = (title, text) => {
    const row = el('div','fact-row');
    row.append(el('dt','',title),el('dd','',text)); return row;
  };
  function render(next) {
    task = next;
    const rt = task?.runtime, active = ['queued','working'].includes(task?.state);
    const inbox=$('interactions'), questions=rt?.interactions || [];
    const ids=new Set(questions.map(q=>q.id));
    const visible=new Map(Array.from(inbox.children,form=>[form.dataset.interactionId,form]));
    for(const [id,form] of visible)if(!ids.has(id))form.remove();
    {
      for (const item of questions) {
        if(visible.has(item.id))continue;
        const form=el('form','settings-row'), fields=[];
        const taskId=task.id, answer=body=>change('interaction.answer',{...body,id:item.id},taskId);
        form.dataset.interactionId = item.id;
        form.tabIndex = -1;
        if(item.operationId)form.dataset.operationId=item.operationId;
        const review = item.questions.length === 1 && item.questions[0].intent?.kind === 'plan-review'
          ? item.questions[0] : null;
        if (review) {
          form.classList.add('plan-review');
          const feedback = el('textarea');
          feedback.rows = 2;
          feedback.maxLength = 8000;
          feedback.placeholder = '给计划补充意见（可选）';
          feedback.setAttribute('aria-label', feedback.placeholder);
          const actions = el('div','result-tools');
          for (const option of review.options || []) {
            const approve = option.label === review.intent.approve;
            const button = el('button','',approve ? '批准并执行' : '继续规划');
            button.type = 'button';
            button.onclick = () => void answer({
              answers:[{ id:review.id, selected:[option.label], custom:approve ? '' : feedback.value }],
            });
            actions.append(button);
          }
          form.append(el('strong','','请确认计划'),el('div','plan-review-content',review.detail),feedback,actions);
          form.onsubmit = event => event.preventDefault();
          inbox.append(form);
          continue;
        }
        const title = interactionTitle(item);
        form.classList.toggle('approval-card', item.kind === 'approval');
        form.append(el('strong', 'interaction-title', title));
        if(item.source==='dsh-approval')form.append(el('small','interaction-origin',[item.toolName,item.target].filter(Boolean).join(' · ')));
        if (item.detail) {
          if (item.kind === 'approval') {
            const [, reason] = item.detail.split('\n');
            if (reason) form.append(el('p', 'interaction-summary', reason));
            const details = el('details', 'interaction-operation');
            details.open = !title.startsWith('允许覆盖 ');
            details.append(el('summary', '', '操作详情'), el('pre', 'interaction-detail', item.detail));
            form.append(details);
          } else form.append(el('span', 'interaction-detail', item.detail));
        }
        for (const q of item.questions) {
          const label=el('label','settings-fields',q.question === title ? '' : q.question), free=el('input'), options=[];
          if(q.detail)label.append(el('small','',q.detail));
          for(const o of q.options || []) {
            const option=el('label'), box=el('input'); box.type=q.multiSelect?'checkbox':'radio'; box.name=item.id+q.id; box.value=o.label;
            option.append(box,document.createTextNode(o.label)); label.append(option); options.push(box);
          }
          free.placeholder='输入回答'; free.setAttribute('aria-label', q.question); label.append(free); form.append(label);
          fields.push(() => ({id:q.id,selected:options.filter(o=>o.checked).map(o=>o.value),custom:free.value}));
        }
        const actions=el('div','interaction-actions');
        const ok=el('button','',item.kind==='approval'?'仅允许这一次':'提交答案'); ok.type='submit';
        form.onsubmit=e=>{e.preventDefault();void answer({allow:true,answers:fields.map(f=>f())});};
        if(item.kind==='approval'){const deny=el('button','','拒绝');deny.type='button';deny.onclick=()=>answer({allow:false});actions.append(deny);}
        actions.append(ok);
        form.append(actions);
        inbox.append(form);
      }
    }
    for(const button of inbox.querySelectorAll('button'))button.disabled=busy || !active;
    $('team-view').setAttribute('aria-expanded',String(expanded));
    $('team-panel').hidden = !expanded;
    $('team-enable').checked = pendingTeam && pendingTeam.task===task?.id ? pendingTeam.value : (rt ? rt.team : initialTeam);
    $('team-enable').disabled = busy || Boolean(task && !task.compose.native);
    $('budget-options').hidden = !professional() || Boolean(task);
    $('task-record').hidden = !rt;
    $('worker-new').disabled = !rt?.team || busy;
    $('worker-new').title = rt ? '添加独立 DSH 会话' : '先发送主任务，再分派协作者';
    const available = [...$('model').options].filter(o => o.value && !o.disabled);
    const selected = $('worker-model').value;
    if (JSON.stringify(available.map(o => o.value)) !== $('worker-model').dataset.models) {
      $('worker-model').replaceChildren(new Option('沿用主助手模型',''),...available.map(o => new Option(o.text,o.value)));
      $('worker-model').value = selected;
      $('worker-model').dataset.models = JSON.stringify(available.map(o => o.value));
    }
    const list=$('worker-list'), rows=rt?.workers ?? [], workerIds=new Set(rows.map(w => w.id));
    for (const node of [...list.children]) if (!workerIds.has(node.dataset.id)) node.remove();
    for (const w of rows) {
      let card=[...list.children].find(node => node.dataset.id === w.id);
      if (!card) {
        card=el('details','worker'); card.dataset.id=w.id; card.open=true;
        const heading=el('summary'), assignment=el('p'), scope=el('small'), log=el('div','worker-log'), result=el('p','worker-result');
        heading.append(el('h3'));
        const form=el('form','worker-chat'), msg=el('input'); msg.placeholder='给协作者发消息'; msg.maxLength=4000;
        const send=el('button','','发送'); send.type='submit'; const stop=el('button','','停止'); stop.type='button';
        const merge=el('button','','合入草稿'); merge.type='button';
        const pause=el('button','','暂停协作者');pause.type='button';pause.onclick=()=>change(pause.dataset.op,{worker:w.id});
        const preview=el('button','','查看文件草稿');preview.type='button';const source=el('pre','worker-draft');source.hidden=true;
        preview.onclick=async()=>{if(!source.hidden){source.hidden=true;return}const id=task.id;try{let offset=0,text='',data;do{data=await request({op:'task.inspect',taskId:id,view:'worker-diff',worker:w.id,offset});text+=data.text;offset+=data.text.length}while(offset<data.length);source.textContent=text;}catch(e){source.textContent=e.message}source.hidden=false};
        form.append(msg,send,stop,merge,pause,preview,source); card.append(heading,assignment,scope,log,result,form); list.append(card);
        msg.oninput=()=>{delete form.dataset.request};
        form.onsubmit=async e => {
          e.preventDefault(); const text=msg.value.trim(), requestId=form.dataset.request ??= crypto.randomUUID();
          if (text && await change('worker.message',{worker:w.id,text,requestId})) { msg.value=''; delete form.dataset.request; }
        };
        stop.onclick=() => change('worker.stop',{worker:w.id});
        merge.onclick=() => change('worker.integrate',{worker:w.id});
      }
      const [heading,assignment,scope,log,result,form]=card.children;
      heading.firstChild.textContent=w.role+' · '+label(w.status); assignment.textContent=w.assignment;
      scope.textContent=(w.files?.length ? '隔离草稿 · '+w.files.join('、') : '只读项目')+' · '+(w.model || task.compose.modelLabel);
      const signature=JSON.stringify(w.messages ?? []);
      if (signature!==renderedLogs.get(log)) {
        renderedLogs.set(log,signature);
        log.replaceChildren(...(w.messages ?? []).filter(m => !(m.from==='user' && m.text===w.assignment)).map(m => el('p',m.from==='tool'?'worker-evidence':'',(m.from==='user'?'你':m.from==='tool'?'工具':w.role)+' · '+m.text+(m.output?'\n'+m.output:''))));
        log.scrollTop=log.scrollHeight;
      }
      result.textContent=w.result??'';
      const [msg,send,stop,merge,pause,preview]=form.children;preview.hidden=!w.files?.length;
      pause.hidden=!['working','paused'].includes(w.status);pause.dataset.op=w.status==='paused'?'worker.resume':'worker.pause';pause.textContent=w.status==='paused'?'继续协作者':'暂停协作者';
      msg.disabled=send.disabled=busy || w.goal!==rt.goal || w.merged || !['working','returned'].includes(w.status);
      stop.hidden=!['working','paused'].includes(w.status); merge.hidden=w.status!=='returned' || !w.files?.length || w.goal!==rt.goal || w.merged;
      if (w.merged) scope.textContent+=' · 已合入';
    }
    if (!rows.length) list.append(el('p','panel-note',rt?.team ? '可以分派子任务，或让主助手自行分工。' : '当前由主助手独立工作。'));
    if (!rt) return;
    const specs = rt.charges;
    const total = key => specs.reduce((n,c) => n + (c[key] ?? 0),0);
    const measured = specs.filter(c => c.wireIn !== undefined);
    const tokens = specs.filter(c => c.input !== undefined && c.output !== undefined);
    const facts = el('dl','facts');
    facts.append(line('任务', t(taskStatusKey(task))),
      line('模型窗口',String(rt.windows.length) + (rt.pendingWindow ? ' · 等待换窗' : '') + (rt.lastPolicy ? ' · ' + rt.lastPolicy : '')),
      line('请求',specs.length + (rt.limits.requests ? ' / ' + rt.limits.requests : '') + ' 次 · 协作者 ' + specs.filter(c => c.actor !== 'main').length + ' 次'),
      line('已计价请求的估算费用',specs.some(c=>c.estimatedNano!==undefined)?'US$ '+(specs.reduce((sum,c)=>sum+(c.estimatedNano||0),0)/1e9).toFixed(6)+' · '+specs.filter(c=>c.estimatedNano!==undefined).length+'/'+specs.length+' 次已计价':specs.some(c=>!c.local)?'估算未知，缺少价格或用量':specs.length?'本机服务，费用估算未知':'尚无请求'),
      line('供应商实际账单','未知，工作台未取得扣费账单'),
      line('模型传输',measured.length ? '发送 ' + total('wireOut').toLocaleString() + ' B · 接收 ' + total('wireIn').toLocaleString() + ' B（' + measured.length + ' 次 HTTP 正文）' : '暂无实测字节'),
      line('Token',tokens.length ? '输入 ' + total('input') + ' · 输出 ' + total('output') + ' · 缓存 ' + (specs.some(c => c.cached !== undefined) ? total('cached') : '未提供') + '（' + tokens.length + ' 次有计量）' : '模型未提供用量'));
    const elapsed = (a,b) => Math.max(0,Date.parse(b) - Date.parse(a));
    const duration = ms => ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' 秒';
    facts.append(line('任务跨度',duration(elapsed(task.createdAt,active ? new Date().toISOString() : task.updatedAt)) + '（含等待）'),
      line('模型用时',duration(specs.reduce((n,c) => n + (c.end ? elapsed(c.start,c.end) : 0),0)) + '（各请求累计）'),
      line('恢复开销',specs.filter(c => c.phase === 'restore').length + ' 次模型请求'),
      line('工具作业',rt.jobs.length + ' 次 · 外部工具费用' + (rt.operations.length ? '未知' : '未登记')));
    const now=new Date().toISOString(),approvals=(rt.toolOperations??[]).flatMap(op=>op.approvals??[]);
    const jobs=rt.jobs.filter(j=>j.name!=='hippo_evidence'&&j.end),pending=rt.operations.filter(op=>['issued','unknown'].includes(op.status));
    if(jobs.length)facts.append(line('工具历时',duration(jobs.reduce((sum,j)=>sum+elapsed(j.start,j.end),0))+'（各已结束作业累计，可能重叠）'));
    if(approvals.length)facts.append(line('等待授权',duration(approvals.reduce((sum,a)=>sum+elapsed(a.asked,a.decided??now),0))+'（各审批累计）'));
    if(pending.length)facts.append(line('待核对操作',pending.length+' 项 · 最早发出于 '+new Date(pending.map(o=>o.created).sort()[0]).toLocaleTimeString()));
    for (const l of rt.learning.slice(-3)) {
      const s = l.skill;
      facts.append(line('经验整理',(s ? s.purpose + ' · v' + s.version + ' · ' + s.delta : label(l.status)) +
        (l.ended ? ' · ' + duration(elapsed(l.started,l.ended)) : '')));
      if (s) facts.append(line('经验文件',l.file),line('方法和检查',[...s.procedures,...s.checks].join('；')));
    }
    for (const s of rt.selected) facts.append(line('参考经验',s.id + ' · v' + s.version + (s.changed ? ' · 环境有变化' : '') + (s.used ? ' · 已读取' : ' · 已找到')));
    for (const op of rt.operations.slice(-3)) facts.append(line('外部操作',op.key + ' · ' + label(op.status) + ' · ' + (op.providerId || op.id)));
    $('task-facts').replaceChildren(facts);
    $('rotate').disabled = busy || !task.childId || task.state === 'cancelling' || Boolean(rt.pendingWindow);
    $('pause-task').hidden = !active;
    $('retry-learning').hidden = !rt.learning.some(l => l.status === 'failed');
  }
  async function change(op, extra = {}, expectedTask = task?.id) {
    if (busy || !task || task.id!==expectedTask || op==='interaction.answer' && !['queued','working'].includes(task.state)) return;
    const id = task.id;
    if(op==='compose.team')pendingTeam={task:id,value:extra.enabled};
    if(op==='compose.mode')pendingPlan={task:id,value:extra.plan};
    busy = true; render(task);
    try { accept(await request({op,taskId:id,...extra})); return true; }
    catch (e) { feedback(id,e.message); }
    finally { busy=false;pendingTeam=pendingPlan=undefined;refresh(); }
  }
  $('team-view').addEventListener('click',() => { expanded = !expanded; render(task); });
  $('team-close').onclick = () => { expanded = false; render(task); $('team-view').focus(); };
  $('worker-new').onclick=() => { const form=$('worker-form'); form.hidden=!form.hidden; if (!form.hidden) $('worker-role').focus(); };
  $('worker-form').onsubmit=async e => {
    e.preventDefault();
    if (!validateFields([$('worker-role'), $('worker-goal')], true)) return;
    const requestId=$('worker-form').dataset.request ??= crypto.randomUUID();
    const saved=await change('worker.create',{requestId,role:$('worker-role').value.trim(),goal:$('worker-goal').value.trim(),
      files:$('worker-files').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean),model:$('worker-model').value});
    if (saved) { $('worker-form').reset(); delete $('worker-form').dataset.request; $('worker-form').hidden=true; }
  };
  $('worker-form').oninput=()=>{delete $('worker-form').dataset.request};
  $('team-enable').addEventListener('change',() => {
    const enabled = $('team-enable').checked;
    if (task) void change('compose.team',{enabled});
    else { initialTeam = enabled; render(task); }
  });
  $('pause-task').addEventListener('click',() => void change('task.pause'));
  $('rotate').addEventListener('click',() => void change('compose.rotate'));
  $('retry-learning').addEventListener('click',() => void change('learning.retry'));
  return {render, expand(value){expanded=Boolean(value);render(task);}, reset() { initialTeam = false; initialPlan=false; $('usd-budget').value = ''; $('request-budget').value = ''; },
    plan() { return pendingPlan && pendingPlan.task===task?.id ? pendingPlan.value : Boolean(task?.runtime ? task.runtime.plan : initialPlan); },
    modeBusy() { return busy; },
    async setPlan(plan) {
      if (task) return change('compose.mode',{plan});
      initialPlan = plan;
      refresh();
    },
    options() { return { ...(initialTeam ? {team:true} : {}),...(initialPlan ? {plan:true} : {}),
      ...($('request-budget').value ? {requestLimit:Number($('request-budget').value)} : {}),
      ...($('usd-budget').value ? {usdLimit:Number($('usd-budget').value)} : {}) }; }};
}
