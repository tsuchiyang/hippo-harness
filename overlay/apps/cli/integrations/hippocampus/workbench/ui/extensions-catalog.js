import { catalogText, catalogTextNode } from './language.js';

// Display labels stay separate from package names, skill invocation IDs and source diagnostics.
const officialDisplayCopy = {
  '@deepseek-ai/dsh-cua-bundle': ['桌面操作', '允许助手直接操作电脑上的应用。'],
  '@deepseek-ai/dsh-cua-mcp': ['桌面操作 MCP 服务', '向 Codex、Claude Code 等 MCP 客户端提供桌面操作，可运行程序并重置其运行环境。'],
  '@deepseek-ai/dsh-timeline': ['时间线', '将长任务拆成步骤，持续更新任务树，并通过进度条和定时报告展示进展。'],
  '@deepseek-ai/dsh-experimental-plugin-market-bundle': ['自定义插件索引', '在 DSH 的插件页浏览和安装来自自定义索引的扩展。'],
};

function withChinese(value, zh) {
  return { ...(typeof value === 'string' ? { en: value } : value), zh };
}

export function bundleCopy(bundle) {
  const title = packageField(bundle.meta?.title, bundle.name);
  const description = packageField(bundle.meta?.description, bundle.description);
  const wording = bundle.official && Object.hasOwn(officialDisplayCopy, bundle.name) && officialDisplayCopy[bundle.name];
  return wording
    ? { title: withChinese(title, wording[0]), description: withChinese(description, wording[1]) }
    : { title, description };
}

function packageField(localized, published) {
  if (typeof localized === 'string') return localized || published;
  return localized ? { en: published, ...localized } : published;
}

const shippedSkills = {
  'dsh-office': {
    office: ['Office 文件处理', '创建或编辑 Office 文件，查看 Office 文档和 PDF，并调用渲染、转换或重新计算工具。', 'Office files'],
    'office-docx': ['Word 文档', '创建、读取、编辑并检查 Word 文档。', 'Word documents'],
    'office-pptx': ['PowerPoint 演示文稿', '创建、读取、编辑并检查 PowerPoint 演示文稿。', 'PowerPoint presentations'],
    'office-xlsx': ['Excel 工作簿', '创建、读取和编辑 Excel 工作簿，检查数据与公式。', 'Excel workbooks'],
  },
  'dsh-windows-acl': {
    'diagnose-windows-sandbox-acl': ['Windows 沙箱权限诊断', '检查文件和上级目录的访问权限，修复已确认的权限异常。', 'Windows sandbox permissions'],
  },
  'hippo-workbench': {
    'hippo-workspace': ['工作区协作', '查看工作区权限，接续协作任务并核对交付回执。', 'Workspace collaboration', 'Inspect workspace permissions, resume shared tasks and verify delivery receipts.'],
  },
};

export function skillCopy(skill) {
  const bundledDocs = skill.name === 'dsh-doc' && skill.provider === 'filesystem'
    && /[\\/](?:@deepseek-ai[\\/]dsh-agent-preset|packages[\\/]preset[\\/]agent-preset)[\\/]skills[\\/]dsh-doc[\\/]SKILL\.md$/iu.test(skill.path ?? '');
  let wording;
  if (bundledDocs) wording = ['DSH 使用文档', '查询当前执行引擎的功能、设置、插件、工具和开发接口。', 'DSH documentation'];
  else if (skill.source === 'bundled' && Object.hasOwn(shippedSkills, skill.provider)) wording = shippedSkills[skill.provider][skill.name];
  if (!Array.isArray(wording)) return { title: skill.name, description: skill.description, bundled: skill.source === 'bundled' };
  return {
    title: { zh: wording[0], en: wording[2] ?? skill.name },
    description: { zh: wording[1], en: wording[3] ?? skill.description },
    bundled: true,
  };
}

function englishNameNode(el, title, englishName) {
  const original = englishName?.trim();
  if (!original || original === catalogText(title, '', 'zh-CN').trim()) return;
  const caption = el('small', 'catalog-english-name', original);
  caption.lang = 'en';
  caption.translate = false;
  return caption;
}

/** One compact settings row. Identifiers and diagnostics remain available in the disclosure. */
export function extensionRow(el, { id, title, englishName = title?.en, description, version, state, details, action }) {
  const row = el('article', 'extension-entry');
  const header = el('div', 'extension-heading'), name = el('h4');
  name.id = id;
  name.append(catalogTextNode(title));
  header.append(name);
  if (version || state) {
    const meta = el('span', 'extension-meta');
    if (version) meta.append(el('span', '', version));
    if (state) meta.append(el('span', '', state));
    header.append(meta);
  }
  const caption = englishNameNode(el, title, englishName);
  if (caption) header.append(caption);
  row.setAttribute('aria-labelledby', name.id);
  row.append(header);
  if (action) {
    action.id = id + '-action';
    action.setAttribute('aria-labelledby', action.id + ' ' + name.id);
    const tools = el('div', 'settings-actions extension-action');
    tools.append(action);
    row.append(tools);
  }
  if (description) {
    const text = el('p', 'extension-description');
    text.append(catalogTextNode(description));
    row.append(text);
  }
  row.append(details);
  return row;
}

const stateLabels={unconfigured:'未配置',disabled:'已停止',connecting:'连接中',connected:'已连接',reconnecting:'重连中',failed:'连接失败',disconnected:'已断开',starting:'准备连接',closed:'已关闭'};
export const mcpStateLabel=state=>stateLabels[state]??state;
const authLabels={missing:'缺少凭据',stored:'已保存凭据','waiting-browser':'等待浏览器授权',starting:'准备授权',authorized:'已授权',failed:'授权失败',cancelled:'授权已取消',idle:'尚未授权'};
function facts(el,items) {
  const list=el('dl','settings-facts');
  for(const [title,value] of items)if(value!==null&&value!==undefined&&value!==''){
    const pair=el('div');pair.append(el('dt','',title),el('dd','',String(value)));list.append(pair);
  }
  return list;
}
function disclosure(el,title,summary,englishName) {
  const row=el('details','settings-disclosure catalog-service'),head=el('summary'),main=el('span','catalog-title',title);
  const caption=englishNameNode(el,title,englishName);
  if(caption)main.append(caption);
  head.append(main,el('small','catalog-state',summary));row.append(head);return row;
}
async function openLink(service,kind,h) {
  if(window.hippoComposer?.openCatalogLink){await window.hippoComposer.openCatalogLink(service.id,kind);return;}
  const {url}=await h.read({op:'native.mcp-catalog-link',id:service.id,kind});
  if(h.active())h.report(url);
}
export async function extensionCatalogPage(key,h) {
  if(key==='skills')return workflowPage(h);
  const {el,actions,emit,read,request,input,field,button,selection,reload,active,observed}=h;
  const {entries,revision}=await read({op:'native.mcp-catalog'});
  if(!active())return new Set();
  const box=el('section','settings-block catalog-section'),list=el('div','catalog-list'),filter=input('catalog-filter','搜索名称、发布方或用途');
  box.append(el('h3','','服务目录'),field('查找服务',filter),list);emit(box);
  function render() {
    list.replaceChildren();
    const query=filter.value.trim().toLowerCase();
    const matching=entries.filter(s=>[s.name,s.publisher,s.purpose].join(' ').toLowerCase().includes(query));
    if(!matching.length)list.append(el('p','field-hint','没有匹配的服务。'));
    for(const service of matching){
      const label=mcpStateLabel(service.state);
      const row=disclosure(el,service.name,label),prefix='mcp__'+service.server+'__';
      row.dataset.service=service.id;row.open=selection===service.id;
      const controls=actions(),details=el('details','cap-evidence'),auth=authLabels[service.authorization]??service.authorization;
      const loaded=observed?.declared?.some(name=>name.startsWith(prefix));
      const calls=observed?.calls?.filter(name=>name.startsWith(prefix));
      row.append(el('p','',service.purpose),facts(el,[
        ['发布方',service.publisher],['来源核实',service.verified],['连接方式',service.transport==='stdio'?'本机进程（标准输入输出）':service.transport==='streamable-http'?'流式 HTTP':service.transport],['使用条件',service.needs],
        ['本地依赖',service.pkg?(service.localVersion?service.pkg+' '+service.localVersion:'未安装 '+service.pkg):'使用发布方托管服务'],
        ['授权',auth],['连接状态',label],['可发现工具',service.toolCount],
        ['当前会话声明',observed?(loaded?'已见工具声明':'未见声明'):'尚无会话证据'],
        ['当前会话调用',calls?.length?calls.join('、'):observed?'未见调用':'尚无调用证据'],
        ['故障原因',service.dependencyError??service.reason],
      ]));
      details.append(el('summary','','连接模板'),el('pre','',JSON.stringify(service.template,null,2)));row.append(details);
      const change=async(action,extra={})=>{
        const result=await request({op:'native.mcp-catalog-change',id:service.id,revision,action,...extra});
        await reload(result.reason||'已更新服务状态',service.id);
      };
      controls.append(button('发布方说明',()=>openLink(service,'source',h)),button('刷新状态',()=>reload('',service.id)));
      if(service.managed){
        if(service.pkg&&!service.localVersion)controls.append(button('安装服务包',()=>change('install')));
        if(service.pkg&&service.localVersion&&!service.configured)controls.append(button('卸载本地服务包',()=>change('uninstall')));
        if(!service.configured&&(!service.pkg||service.localVersion))controls.append(button('添加连接配置',()=>change('prepare')));
        if(service.configured){
          if(service.auth==='token'){
            const credential=el('details','cap-evidence'),secret=input('catalog-credential-'+service.id);
            secret.type='password';secret.autocomplete='new-password';
            credential.append(el('summary','',service.authorization==='stored'?'更新凭据':'配置凭据'),field('访问令牌',secret),actions(button('保存凭据',async()=>{
              const value=secret.value;secret.value='';
              await change('credential',{secret:value});
            })));row.append(credential);
          }else if(service.auth==='oauth'){
            if(service.authorization==='waiting-browser')controls.append(button('打开授权页面',()=>openLink(service,'authorization',h)));
            else controls.append(button(service.authorization==='authorized'?'重新授权':'在浏览器中授权',async()=>{
              const value=await request({op:'native.mcp-catalog-change',id:service.id,revision,action:'authorize'});
              if(value.phase==='waiting-browser'&&active())await openLink(service,'authorization',h);
              await reload(value.reason||'已更新授权状态',service.id);
            }));
            if(service.authorization==='authorized')controls.append(button('退出授权',()=>change('sign-out')));
          }
          controls.append(button(service.enabled?'停止':'连接',()=>change(service.enabled?'stop':'connect')));
          controls.append(button('测试连接',async()=>{
            const probe=await read({op:'native.mcp-probe',name:service.server});
            if(!active())return;
            output.hidden=false;output.textContent=JSON.stringify(probe,null,2);
          }));
          controls.append(button('移除连接',()=>change('remove')));
        }
      }else row.append(el('p','field-hint','同名自定义连接已存在，可在下方的自定义连接中管理。'));
      const output=el('pre','workflow-output');output.hidden=true;output.setAttribute('aria-live','polite');
      row.append(controls,output);list.append(row);
    }
  }
  filter.oninput=render;render();
  emit(el('h3','','内置与自定义连接'));
  return new Set(entries.filter(s=>s.managed&&s.configured).map(s=>s.server));
}
async function workflowPage(h) {
  const {el,actions,field,emit,read,button,input,active,current}=h;
  const task=current(),args=task?{taskId:task.id}:{};
  const {entries}=await read({op:'workflow.list',...args});
  if(!active())return new Set();
  const section=el('section','settings-block catalog-section'),list=el('div','catalog-list');
  section.append(el('h3','','Hippo 工作流'),list);emit(section);
  for(const flow of entries){
    const row=disclosure(el,flow.name,flow.available?'可运行':'需要选择项目任务',flow.skill),query=input('workflow-query-'+flow.id),output=el('div','workflow-output');
    row.dataset.workflow=flow.id;
    row.append(el('p','',flow.description),facts(el,[['来源与版本','Hippo 工作台 · '+(flow.version??'本地开发版本')],['数据来源',flow.source],['执行范围',task?.title??'当前工作台']]));
    if(flow.input)row.append(field(flow.input,query));
    const run=button('运行工作流',async()=>{
      const result=await read({op:'workflow.run',workflow:flow.id,query:query.value,...args});
      if(!active())return;
      output.hidden=false;output.replaceChildren(el('p','',result.summary),el('small','',result.scope));
      for(const record of result.records){
        const item=el('div','workflow-result');
        item.append(el('strong','',record.title),el('span','',record.detail),el('code','',record.source));
        output.append(item);
      }
    });
    run.disabled=!flow.available;output.hidden=true;output.setAttribute('aria-live','polite');
    const destinations={mcp:'管理连接',disk:'打开空间管理',memory:'查看记忆与经验',permissions:'查看权限与工具',workspaces:'打开工作区总览',about:'打开应用维护'};
    const management=button(destinations[flow.target],()=>flow.target==='memory'?h.openMemory():flow.target==='workspaces'?h.openWorkspaces():h.open(flow.target));
    row.append(actions(run,management,button('在对话中使用',()=>h.useSkill(flow.skill))),output);
    if(flow.id==='maintenance')row.append(maintenanceCheckout(h,task,output));
    list.append(row);
  }
  emit(el('h3','','技能目录'));
  return new Set(entries.map(row=>row.skill));
}
function maintenanceCheckout(h,task,output){
  const {el,button,actions,field,read,active}=h,details=el('details','cap-evidence');
  details.append(el('summary','','创建隔离维修工作区'));
  let loaded=false;
  details.addEventListener('toggle',async()=>{
    if(!details.open||loaded)return;
    loaded=true;
    try{
      const data=await read({op:'maintenance.status'});
      if(!active())return;
      if(!data.available){details.append(el('p','field-hint','通过桌面启动器运行后可创建维修工作区。'));return;}
      const goal=el('input'),file=el('select');goal.maxLength=200;
      for(const path of data.files)file.add(new Option(path,path));
      const create=button('创建维修工作区',async()=>{
        if(!goal.value.trim())throw Error('请填写修复目标。');
        const job=await h.request({op:'maintenance.checkout',title:goal.value.trim(),files:[file.value],...(task?{taskId:task.id}:{}),contract:'hippo-profile-v1-compatible'});
        if(!active())return;
        output.hidden=false;output.replaceChildren(el('p','','已创建维修工作区。'),el('code','',job.project??job.id));
        create.hidden=true;
      });
      details.append(field('修复目标',goal),field('应用源码',file),actions(create));
    }catch(error){if(active()){details.append(el('p','field-hint',error.message));loaded=false;}}
  });
  return details;
}
