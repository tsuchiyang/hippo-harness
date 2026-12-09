import { settingsPage } from './settings-pages.js';
import { extensionCatalogPage, extensionRow, mcpStateLabel, skillCopy } from './extensions-catalog.js';
import { catalogText } from './language.js';
import { numberStepper } from './form-controls.js';
import { permissionPage, permissionStamp } from './settings-permissions.js';
import { diagnosticPage } from './settings-diagnostics.js';

const sections = {
  general: [['general','外观与快捷键'],['mode','界面模式']],
  models: [['models','供应商与模型'],['network','网络代理']],
  storage: [['storage','目录与恢复'],['presets','Agent 预设',true]],
  permissions: [['permissions','当前权限']],
  memory: [['memory','学习偏好']],
  skills: [['skills','工作流与技能'],['mcp','MCP 服务'],['plugins','功能扩展'],['hooks','自动化钩子',true]],
  usage: [['usage','任务用量'],['developer','任务参数与预算',true],['disk','空间管理']],
  about: [['about','版本与来源'],['native','引擎诊断',true]],
};
const scopes = {
  general:'偏好保存在当前工作台，保存后立即应用于界面。',
  mode:'此设置控制当前工作台显示的配置项。执行权限和费用限额单独设置。',
  models:'连接保存在当前工作台。新对话可选择已配置的模型。',
  network:'此代理用于当前工作台，下次启动后生效。',
  storage:'此目录用于新任务。恢复偏好在下次启动时生效。',
  presets:'Agent 预设用于之后创建的原生会话。',
  memory:'新任务使用这里的学习与交接偏好。',
  skills:'项目与用户各有独立的技能目录。安装时选择作用范围。',
  mcp:'连接配置属于当前工作台。工具可用性取决于服务连接和会话声明。',
  hooks:'钩子在选定事件触发时执行本机命令。此配置属于当前工作台。',
  usage:'用量取自所选任务记录。',
  developer:'这些默认值用于新任务。已创建任务保留原有设置。',
  disk:'空间管理针对当前工作台的数据目录。',
  native:'专业诊断显示当前执行引擎的组件、来源和配置。',
};
/** All entry points open the same profile settings and scoped task controls. */
export function settingsPanel({$,el,request,project,insert,current,currentTheme,onOptions,modelsChanged,context,choosePermission,answerApproval,openMemory,professional}) {
  const dialog = $('settings-dialog'), content = $('settings-content'), note = $('settings-note');
  const nav=$('settings-nav');
  function revealCategory(){
    if(dialog.open&&nav.scrollWidth>nav.clientWidth)nav.querySelector('[aria-current=true]')?.scrollIntoView({block:'nearest',inline:'nearest'});
  }
  new ResizeObserver(revealCategory).observe(nav);
  let generation = 0, pageLoad, kind = 'codex', shown, previousStamp;
  const input = (id, hint = '') => { const field = el('input'); field.id = id; field.placeholder = hint; return field; };
  const select = (values,id) => { const field = el('select'); field.id = id; for (const [value,label] of values) field.add(new Option(label,value)); return field; };
  function button(text, handler) {
    const b = el('button','',text); b.type = 'button';
    b.onclick = async () => { b.disabled=true; const g=generation;note.dataset.state='busy';note.textContent='正在处理…';
      try {
        const completed=await handler();
        if(dialog.open&&g===generation){
          if(completed===false)note.textContent='';
          else if(note.textContent==='正在处理…')note.textContent='操作已完成';
        }
      }
      catch(e){if(g===generation){note.dataset.state='error';note.textContent=e.message || '操作失败，请重新读取当前设置。';}}
      finally{b.disabled=false;if(g===generation&&note.dataset.state==='busy')note.dataset.state='idle';}
    };
    return b;
  }
  function evidence(fields){
    const box=el('details','cap-evidence'), values=el('dl');
    box.append(el('summary','','状态依据'),values);
    for(const [title,value] of Object.entries(fields))values.append(el('dt','',title),el('dd','',value||'未知'));
    return box;
  }
  function row(...kids) { const block = el('div','settings-row'); block.append(...kids); return block; }
  function field(title, control) {
    const label = el('label','',title);
    if (control.type === 'number' && control.step !== 'any') {
      label.htmlFor = control.id;
      const group = el('div', 'settings-number-field');
      group.append(label, numberStepper(control));
      return group;
    }
    label.append(control);
    return label;
  }
  function actions(...kids) { const box = el('div','settings-actions'); box.append(...kids); return box; }
  function group(...kids) { const box = el('div','settings-fields'); box.append(...kids); return box; }
  async function show(key, success = '', selection = '') {
    const parent=Object.keys(sections).find(name=>sections[name].some(([id])=>id===key));
    if (!parent) return;
    if (sections[parent].find(([id])=>id===key)[2] && !professional()) key='mode';
    const category=key==='mode'?'general':parent;
    shown=key;
    previousStamp=key==='permissions'?permissionStamp(context()):undefined;
    const g = ++generation;
    pageLoad?.abort();
    const load = pageLoad = new AbortController();
    const active = () => g === generation && dialog.open && !load.signal.aborted;
    const read = body => request(body, load.signal);
    const report = (message, state = 'idle') => {
      if(active()){note.dataset.state=state;note.textContent=message;}
    };
    const reload = (message, selected = selection) => active() ? show(key,message,selected) : undefined;
    content.dataset.section=key;
    if (!dialog.open) dialog.showModal();
    for (const node of nav.querySelectorAll('[data-settings]')) node.setAttribute('aria-current', String(node.dataset.settings === category));
    revealCategory();
    $('settings-section').textContent = nav.querySelector('[aria-current=true]').textContent;
    const subnav=$('settings-subnav'), tabs=sections[category].filter(([, ,advanced])=>!advanced||professional());
    subnav.hidden=tabs.length<2;
    const focusedSubview=document.activeElement?.closest('#settings-subnav button')?.dataset.settings;
    subnav.replaceChildren(...tabs.map(([id,label])=>{
      const b=el('button','settings-section-link',label); b.type='button'; b.dataset.settings=id;
      b.setAttribute('aria-current',String(id===key)); b.onclick=()=>void show(id); return b;
    }));
    if(focusedSubview)subnav.querySelector('[aria-current=true]')?.focus({preventScroll:true});
    content.replaceChildren();
    content.setAttribute('aria-busy','true');
    report('读取中…','loading');
    const emit = (...nodes) => { if(active())content.append(...nodes); };
    const scope = scopes[key]; if(scope)emit(el('p','settings-scope',scope));
    const run = async body => { await request(body); await reload('更改已保存'); };
    try {
      let observed;const t=current(),win=t?.runtime?.windows?.at(-1)?.id;
      if(win&&['skills','mcp','hooks'].includes(key)){
        const signal=AbortSignal.any([load.signal,AbortSignal.timeout(1500)]);
        try{observed=await request({op:'task.inspect',taskId:t.id,view:'capability-evidence',window:win},signal);}catch{}
      }
      if(!active())return;
      const extra={evidence,observed,el,input,select,button,field,group,row,actions,emit,read,request,reload,project,current,currentTheme,onOptions,modelsChanged,report,selection,
        context,choosePermission,answerApproval,professional,open:show,active,openMemory:ref=>{dialog.close();return openMemory(ref);},useSkill:name=>{dialog.close();insert(name);},
        openWorkspaces:()=>{dialog.close();$('nav-workspaces').click();}};
      if(key==='permissions'){await permissionPage(extra);return;}
      if(key==='native'){await diagnosticPage(extra);return;}
      const catalogKeys=['mcp','skills'].includes(key)?await extensionCatalogPage(key,extra):new Set();
      if(!active())return;
      if(await settingsPage(key,extra))return;
      if (key === 'skills') {
        const skills = await read({op:'native.skills',project:project() || ''});
        const search = input('skill-filter','搜索技能');
        const list = el('div');
        const cards=skills.filter(s=>!catalogKeys.has(s.name)).map(s=>({s,...skillCopy(s)}));
        const render = () => {
          const query = search.value.trim().toLowerCase();
          const matching = cards.filter(({s,title,description})=>[s.name,catalogText(title),catalogText(title,'','en'),catalogText(description),s.description].join(' ').toLowerCase().includes(query));
          list.replaceChildren();
          for (const [builtIn,label] of [[true,'内置技能'],[false,'项目与用户技能']]) {
            const rows=matching.filter(s=>s.bundled===builtIn);
            if(!rows.length)continue;
            const group=el('div','extension-list');
            list.append(el('h3','extension-group-title',label),group);
            for(const {s,title,description} of rows){
              const details=evidence({
                '调用名称':s.name,'来源':s.path||s.provider||s.source,'版本':s.version??'提供方未声明版本',
                '安装':builtIn?'随应用提供':'DSH 当前范围清单','启用':'当前可发现','项目可用':'当前范围可用',
                '会话已加载':observed?.skills.includes(s.name)?'原生会话已读取':null,
                '实际调用':observed?.skillAttempts.includes(s.name)?'skill · '+s.name:null,
              });
              const action=s.invocation?.userInvocable!==false?button('在对话中使用',()=>{dialog.close();insert(s.name);}):undefined;
              const card=extensionRow(el,{id:'skill-'+encodeURIComponent(s.name),title,englishName:s.name,description,details,action});
              card.dataset.skill=s.name;group.append(card);
            }
          }
          if(!matching.length)list.append(el('p','','当前范围未发现匹配的技能。'));
        };
        render(); search.oninput = render; emit(search,list);
      } else if (key === 'hooks') {
        const data = await read({op:'native.hooks',dialect:kind});
        const dialect=kind==='claude'?'claude-code':kind;
        emit(evidence({'安装':'本机钩子配置','启用':data.enabled?'此组已启用':'此组已停用','项目可用':'使用当前工作台配置','会话已生效':observed?.hooks.includes(dialect)?'原生事件已触发':null,'实际调用':observed?.hooks.includes(dialect)?'见本任务钩子记录':null}));
        const history=el('div');
        emit(actions(button(data.enabled?'停用此组钩子':'启用此组钩子',()=>run({op:'native.toggle-hooks',dialect:kind,enabled:!data.enabled})),button('查看任务钩子记录',async()=>{
          const t=current();if(!t?.runtime)throw Error('请选择一个已有任务');history.replaceChildren();
          for(const w of [...t.runtime.windows,...t.runtime.workers.map(w=>({id:w.window}))].filter(w=>w.id)){
            let value,offset=0,text='';do{value=await request({op:'task.inspect',view:'hooks',window:w.id,taskId:t.id,offset});text+=value.text;offset+=value.text.length;}while(offset<value.length);
            history.append(el('pre','',text||'此窗口无钩子记录'));
          }
        })),history);
        const format = select([['codex','Codex'],['claude','Claude Code']],'hook-dialect'); format.value = kind;
        format.onchange = () => { kind = format.value; void show(key); };
        const save = hooks => run({op:'native.save-hooks',dialect:kind,revision:data.revision,document:{...data.document,hooks}});
        const hooks = data.document.hooks || {}; emit(field('原生钩子格式',format));
        for (const [event,groups] of Object.entries(hooks)) for (const [gi,item] of groups.entries()) for (const [hi,hook] of item.hooks.entries()) {
          const remove = button('移除',async () => {
            const next = structuredClone(hooks); next[event][gi].hooks.splice(hi,1);
            if (!next[event][gi].hooks.length) next[event].splice(gi,1);
            if (!next[event].length) delete next[event]; await save(next);
          });
          const command=input('hook-edit-'+event+'-'+gi+'-'+hi);command.value=hook.command;
          const editor=group(field('命令',command),actions(button('保存命令',async()=>{
            const next=structuredClone(hooks);next[event][gi].hooks[hi].command=command.value;await save(next);
          })));editor.hidden=true;
          emit(row(el('strong','',event + (item.matcher ? ' · '+item.matcher : '')),el('code','',hook.command),
            actions(button('编辑',()=>{editor.hidden=!editor.hidden;if(!editor.hidden)command.focus();}),remove),editor));
        }
        const event = select(data.events.map(e => [e,e]),'hook-event'), matcher = input('hook-matcher','例如 read 或 edit'), command = input('hook-command','本机命令');
        emit(row(group(field('事件',event),field('匹配条件（可选）',matcher),field('命令',command)),
          actions(button('添加钩子',async () => {
            if (!command.value.trim()) throw new Error('请填写命令');
            const next = structuredClone(hooks); (next[event.value] ??= []).push({...(matcher.value ? {matcher:matcher.value} : {}),hooks:[{type:'command',command:command.value}]}); await save(next);
          }))));
      } else if (key === 'mcp') {
        const data = await read({op:'native.mcp'}), edit = (name,action,extra={}) => run({op:'native.mcp-edit',name,action,revision:data.revision,...extra});
        for (const s of data.servers) {
          if(catalogKeys.has(s.name))continue;
          const state = s.status.state;
          const controls = actions(button('测试连接',async () => { const result = await read({op:'native.mcp-probe',name:s.name}); report(JSON.stringify(result)); }),
            button('重连',() => run({op:'native.mcp-restart',name:s.name})));
          if (s.configured&&!s.builtIn) controls.append(button(state === 'disabled' ? '启用' : '停用',() => edit(s.name,'toggle',{enabled:state === 'disabled'})),button('移除',() => edit(s.name,'remove')));
          const prefix='mcp__'+s.name+'__',seen=observed?.calls.filter(n=>n.startsWith(prefix))||[];
          const status=el('small');
          if(s.builtIn)status.append(el('span','','Hippo 内置'),' · ');
          status.append(el('span','',mcpStateLabel(state)));
          const card=row(el('strong','',s.name),status,controls,evidence({
            '安装':s.builtIn?'随应用提供':s.configured?'服务已配置，远端安装未知':null,'启用':mcpStateLabel(state),
            '项目可用':s.status.state==='connected'?'原生连接已建立':null,'会话已加载':observed?.declared.some(n=>n.startsWith(prefix))?'最近请求已声明工具':null,
            '实际调用':seen.join('、')}));
          if(s.connection) {
            const v=s.connection, local=v.transport==='stdio', target=input('mcp-edit-'+s.name);
            target.value=local ? v.command : v.url;const args=el('textarea');args.value=(v.args || []).join('\n');
            const editor=group(field(local?'命令':'地址',target),...(local?[field('参数（每行一个）',args)]:[]),
              actions(button('保存连接',()=>edit(s.name,'edit',{transport:v.transport,command:target.value,url:target.value,args:args.value.split(/\r?\n/).filter(Boolean)}))));
            editor.hidden=true;controls.prepend(button('编辑',()=>{editor.hidden=!editor.hidden;if(!editor.hidden)target.focus();}));card.append(editor);
          }
          emit(card);
        }
        const name = input('mcp-name','服务器名称'), transport = select([['stdio','本地命令（stdio）'],['streamable-http','HTTP']],'mcp-transport');
        const endpoint = input('mcp-endpoint'), args = el('textarea'); args.id='mcp-args'; args.placeholder='每行一个参数';
        const target = field('程序或地址',endpoint), argumentsField=field('启动参数',args);
        const choose = () => { endpoint.placeholder = transport.value === 'stdio' ? '可执行文件路径' : 'http://127.0.0.1:端口/mcp'; argumentsField.hidden = transport.value !== 'stdio'; };
        transport.onchange=choose; choose();
        emit(row(group(field('名称',name),field('连接方式',transport),target,argumentsField),actions(button('添加并连接',() => edit(name.value,'add',{transport:transport.value,command:endpoint.value,url:endpoint.value,args:args.value.split(/\r?\n/).filter(Boolean)})))));
      } else if (key === 'presets') {
        const [rows,options] = await Promise.all([read({op:'native.presets'}),read({op:'native.settings'})]);
        const ns=options.find(r => r.ns==='agent-preset-registry');
        for (const p of rows) {
          const details = el('details'); details.append(el('summary','',p.id + (p.isDefault ? ' · 当前默认' : '')),el('pre','',p.rows.map(r => r.id + (r.name ? '  '+r.name : '')).join('\n')));
          emit(row(details,...(!p.isDefault && ns ? [actions(button('设为默认',() => run({op:'native.setting',ns:ns.ns,key:'selectedDefault',value:p.id,revision:ns.revision})))] : [])));
        }
      }
    } catch(e) {
      if(active()){
        report(e.message,'error');
        emit(actions(button('重新读取',()=>reload())));
      }
    } finally {
      if(active()){
        content.setAttribute('aria-busy','false');
        if(note.dataset.state==='loading')report(success);
      }
    }
  }
  for (const b of document.querySelectorAll('[data-settings]')) b.onclick=() => void show(b.dataset.settings);
  $('settings-close').onclick=() => dialog.close();
  dialog.addEventListener('close',() => { if(!dialog.open){shown=undefined;generation++;pageLoad?.abort();} });
  return {open:show,openPricing:modelId=>show(professional()?'developer':'mode','',modelId),
    syncPermissions(){
      if(shown==='permissions'&&dialog.open&&previousStamp!==permissionStamp(context()))void show('permissions');
    }};
}
