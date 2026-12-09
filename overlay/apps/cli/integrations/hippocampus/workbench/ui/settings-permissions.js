const names = {
  'read-only':'仅可查看','workspace-write':'项目内修改','danger-full-access':'完全权限',
  'auto':'自动审查','custom':'自定义权限',
};
const descriptions = {
  'read-only':'文件沙箱以只读方式运行。',
  'workspace-write':'文件沙箱允许在工作目录和已授权路径中写入。',
  'danger-full-access':'文件与网络访问使用当前系统账号的权限。',
};
const rules = {
  TOOL_SCOPE:['超出工具作用范围','将操作目标调整到当前 Agent 的授权路径。'],
  TOOL_PERMISSION:['工具权限规则','检查当前工作区、Agent 和工具的操作范围。'],
  TOOL_JOB_OWNER:['作业归属限制','回到发起该作业的任务查看结果。'],
  TOOL_UNRECONCILED:['原操作结果未知','先用原操作编号核对结果。'],
  WINDOW_RETIRED:['原窗口已结束','回到当前窗口继续任务。'],
  TOOL_CHANGED:['工具已变更','重新读取工具目录并核对所需工具。'],
  TOOL_APPROVAL_SCOPED:['上次授权仅适用一次','查看原操作回执，核对新的请求。'],
};
function blocksOf(task) {
  return (task?.runtime?.toolOperations??[]).filter(op=>op.phase==='REJECTED'||op.phase==='UNKNOWN'||op.decision==='DENY'||op.decision==='FAIL_CLOSED').slice(-5).reverse();
}

/** Only task changes that affect this open page invalidate unsaved controls. */
export function permissionStamp(s) {
  const t=s.task;
  return JSON.stringify([s.id,s.project,s.member?.access,s.permission,s.permissionBusy,s.locked,t?.state,t?.runtime?.windows?.at(-1)?.id,
    t?.runtime?.interactions?.map(i=>i.id),blocksOf(t).map(op=>[op.id,op.phase,op.reason])]);
}

/** Project the active task's policy, permission decisions and observed tool set. */
export async function permissionPage(h) {
  const {el,field,group,actions,button,emit,select,read,request,reload,evidence}=h;
  const s=h.context(), task=s.task, win=task?.runtime?.windows?.at(-1)?.id;
  const policy=await read({op:'settings.permissions',project:s.project||''});
  const trust=await read({op:'trust.list'}),rulesPanel=el('section','settings-section');
  const en=document.documentElement.lang.startsWith('en'),tr=(zh,eng)=>en?eng:zh;
  rulesPanel.append(el('h3','',tr('工作区信任规则','Workspace trust rules')));
  for(const r of trust.rules){
    const row=el('div','settings-row'),expired=r.expires!==null&&r.expires<=Date.now();
    row.append(el('span','',[r.path||tr('整个工作区','Workspace'),r.category,r.action,r.risk,expired?tr('已到期','Expired'):r.allowed?tr('已授权','Granted'):tr('已撤销','Revoked')].join(' · ')));
    if(h.professional()&&r.allowed)row.append(button(tr('撤销授权','Revoke'),async()=>{await request({op:'trust.revoke',id:r.id,revision:r.revision});await reload();}));
    rulesPanel.append(row);
  }
  if(!trust.rules.length)rulesPanel.append(el('p','panel-note',tr('当前使用原生工具及工作区的已登记权限。','Native tool and workspace permissions apply.')));
  if(h.professional()){
    const type=select([['file/read/read',tr('项目文件 · 读取','File · Read')],['file/write/local-write',tr('项目文件 · 修改','File · Write')],['artifact/read/read',tr('成果 · 读取','Artifact · Read')],['shell/execute/external',tr('终端 · 执行','Shell · Execute')],['network/read/external',tr('网络 · 读取','Network · Read')],['network/execute/external',tr('网络 · 外部操作','Network · External action')],['tool/execute/external',tr('扩展工具 · 执行','Extension · Execute')]],'trust-scope');
    const name=h.input('trust-path',tr('工作区内相对路径，可留空','Relative workspace path, optional'));
    const until=h.input('trust-expiry','');until.type='datetime-local';
    const effect=select([['deny',tr('阻止','Block')],['allow',tr('在现有权限内允许','Allow within existing permissions')]],'trust-effect');
    const save=button(tr('保存规则','Save rule'),async()=>{
      const [category,action,risk]=type.value.split('/'),path=name.value.trim();
      const old=trust.rules.find(r=>r.category===category&&r.action===action&&r.risk===risk&&r.path.toLowerCase()===path.toLowerCase());
      await request({op:'trust.save',category,action,risk,path,allowed:effect.value==='allow',expires:until.value?new Date(until.value).getTime():null,revision:old?.revision??0});await reload();
    });
    rulesPanel.append(field(tr('操作与风险','Operation and risk'),type),field(tr('路径','Path'),name),field(tr('到期时间','Expiry'),until),field(tr('规则','Rule'),effect),actions(save));
  }
  if(trust.events.length)rulesPanel.append(evidence(Object.fromEntries(trust.events.slice(0,12).map(e=>['#'+e.seq,e.event+' · '+e.detail+' · '+new Date(e.time).toLocaleString()]))));
  if(trust.checks?.length)rulesPanel.append(evidence(Object.fromEntries(trust.checks.slice(0,12).map(c=>[c.rule+' · '+c.outcome,tr('检查命中 ','Checks ')+c.count]))));
  emit(rulesPanel);
  const governed=Boolean(policy.workspace||policy.protectedProject||s.governed||task?.compose?.strategy||task?.compose?.peerId);
  const section=(title,...nodes)=>{const box=el('section','settings-block');box.append(el('h3','',title),...nodes);return box;};
  const hint=text=>el('p','field-hint',text);
  const facts=values=>{
    const list=el('dl','settings-facts');
    for(const [name,value] of values){
      if(value==null||value==='')continue;
      const line=el('div');line.append(el('dt','',name),el('dd','',value));list.append(line);
    }
    return list;
  };
  const choiceName=option=>names[option.value]||option.name;
  const options=policy.options.map(o=>[o.value,choiceName(o)]);
  const approvals=(task?.runtime?.interactions??[]).filter(i=>i.kind==='approval');
  if(approvals.length){
    const pending=section('等待你决定');pending.dataset.permissionPending='true';
    for(const item of approvals){
      const card=el('article','settings-row');card.dataset.interactionId=item.id;
      card.append(el('strong','',item.toolName||'工具操作'),hint(item.detail),facts([['目标',item.target],['规则来源',item.source==='dsh-approval'?'执行引擎的单次操作审批':'当前任务的审批请求']]));
      const respond=async allow=>{
        if(h.context().task?.id!==task.id)throw Error('所选任务已更改，请重新读取。');
        for(const node of card.querySelectorAll('button'))node.disabled=true;
        try{await h.answerApproval(task.id,item.id,allow);await reload('已提交决定');}
        finally{for(const node of card.querySelectorAll('button'))node.disabled=false;}
      };
      card.append(actions(button('仅允许这一次',()=>respond(true)),button('拒绝',()=>respond(false))));pending.append(card);
    }
    emit(pending);
  }
  const outcome=blocksOf(task);
  if(outcome.length){
    const issues=section('最近受限的操作');
    for(const op of outcome){
      const [rule,next]=rules[op.reason]??[op.phase==='UNKNOWN'?'操作结果未知':'执行策略限制',op.phase==='UNKNOWN'?'先用原操作编号核对结果。':'查看操作详情，核对工具、目标与规则。'];
      const row=el('article','settings-row');row.append(el('strong','',op.name),facts([['目标',op.target],['适用规则',rule],['规则来源',op.nativePolicy&&op.nativePolicy!=='allow'?'执行引擎的工具策略':'Hippo 工具执行记录'],['下一步',next]]),
        evidence({'操作编号':op.id,'规则编号':op.reason,'执行阶段':op.phase,'工具来源':op.source}));issues.append(row);
    }
    emit(issues);
  }
  const results=await Promise.allSettled([
    win?read({op:'task.inspect',taskId:task.id,window:win,view:'capability-evidence'}):null,
    read({op:'settings.permission-tools',preset:task?.runtime?.preset??s.member?.preset}),
  ]);
  const seen=results[0].status==='fulfilled'?results[0].value:null;
  const registry=results[1].status==='fulfilled'?results[1].value:[];
  const current=s.permission??seen?.permission?.preset??(task?null:policy.defaultPreset);
  const selected=policy.options.find(o=>o.value===current);
  const approval=seen?.permission?.approval??selected?.approval;
  const sandbox=seen?.permission?.sandbox??selected?.sandbox;
  const access=policy.workspace?.permission==='read'||s.member?.access==='read'?'只读工作区':task?.compose?.strategy==='shared'?'共享项目，按授权合入':'在独立草稿中工作';
  const values=[
    ['作用对象',s.member?.name||task?.title||(governed?'当前工作区':'当前新对话')],
    ['工作目录',s.project||'尚未指定项目目录'],
    ['有效策略',governed?access:selected?choiceName(selected):names[current]||current||'尚无会话权限记录'],
    ['规则来源',governed?s.member?'工作区与 Agent 登记权限':'工作区登记权限':s.permission||seen?.permission?.preset?task?'本任务保存的权限':'本次对话选择':'工作台默认值'],
  ];
  if(!governed)values.push(['文件访问',descriptions[sandbox]],['额外审批',approval==='ask'?'遇到需要确认的操作时询问':approval==='never'?'执行引擎不会请求逐项审批':null]);
  if(policy.workspace)values.splice(1,0,['工作区',policy.workspace.name]);
  const currentSection=section('当前策略与范围',facts(values));
  currentSection.id='permission-effective';
  const selector=(rows,id,value,label,caption,apply,disabled=false)=>{
    const control=select(rows,id);
    if(value && rows.some(([key])=>key===value))control.value=value;
    else {control.prepend(new Option('请选择权限',''));control.value='';}
    const detail=hint(''),save=button(caption,()=>apply(control.value));save.dataset.primary='true';
    const update=()=>{
      const option=policy.options.find(o=>o.value===control.value);
      detail.textContent=option?.description||descriptions[option?.sandbox]||'';
      control.disabled=disabled;save.disabled=disabled||!control.value||control.value===value;
    };
    control.onchange=update;update(); return group(field(label,control),detail,actions(save));
  };
  if(governed)currentSection.append(hint('此处采用工作区和成员登记的范围。发起的操作仍受系统账号与外部服务权限约束。'));
  else if(!s.native)currentSection.append(hint('登记任务使用其运行配置。请在原生对话中调整对话权限。'));
  else if(options.length){
    currentSection.append(selector(options,'conversation-permission',current,'对话权限','应用到此对话',async preset=>{
      await h.choosePermission(s.id,preset);await reload(s.id?'已提交对话权限更改':'已设置本次对话的权限');
    },s.permissionBusy||s.locked));
    if(s.permissionBusy||s.locked)currentSection.append(hint('当前对话正在执行或同步。完成后可调整权限。'));
  }else currentSection.append(hint('当前执行配置未提供可切换的权限预设。'));
  emit(currentSection);
  if(!policy.workspace&&policy.defaults.length&&policy.revision!==null){
    const filtered=options.filter(([id])=>policy.defaults.includes(id));
    const defaults=el('details','settings-disclosure');
    defaults.append(el('summary','','新对话的默认权限'),hint('保存后，之后创建的普通对话继承此设置。'),selector(filtered,'default-permission',policy.defaultPreset,'工作台默认权限','保存默认权限',async preset=>{
      await request({op:'settings.permission-default',preset,revision:policy.revision});await reload('新对话的默认权限已保存');
    }));emit(defaults);
  }
  const tools=section('工具状态'),filter=h.input('permission-tool-filter','搜索工具'),list=el('ul','settings-tools');
  filter.type='search';filter.setAttribute('aria-label','搜索工具');
  const all=[...new Set([...registry,...(seen?.declared??[]),...(seen?.calls??[])])].sort();
  tools.append(hint(win?'已注册、最近一次请求声明、本窗口调用分别取自工具目录和会话日志。':'当前显示 Agent 预设注册的工具。产生模型请求后可查看该会话声明和调用的工具。'));
  const detail=el('details','settings-disclosure');
  const counts=facts([['预设已注册',results[1].status==='fulfilled'?String(registry.length):'读取失败'],
    ['最近请求已声明',seen?.headers?String(seen.declared.length):'尚无请求记录'],
    ['本窗口有调用',seen?String(seen.calls.length):'尚无调用记录']]);
  const render=()=>{
    list.replaceChildren();const q=filter.value.trim().toLowerCase();
    for(const name of all.filter(name=>name.toLowerCase().includes(q))){
      const entry=el('li');entry.append(el('code','',name));
      for(const [matches,label] of [[registry.includes(name),'已注册'],[seen?.declared.includes(name),'已声明'],[seen?.calls.includes(name),'有调用']])if(matches)entry.append(el('span','',label));
      list.append(entry);
    }
    if(!list.childElementCount)list.append(el('li','','未找到匹配的工具。'));
  };
  filter.oninput=render;render();
  detail.append(el('summary','','查看工具清单'),filter,list);tools.append(counts,detail);
  for(const result of results)if(result.status==='rejected')tools.append(hint(result.reason.message));
  if(results.some(r=>r.status==='rejected'))tools.append(actions(button('重新读取',()=>reload())));
  emit(tools);
}
