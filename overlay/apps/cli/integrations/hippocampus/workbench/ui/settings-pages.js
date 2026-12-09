import {modelCapabilities,protocols,providerTemplate} from './provider-profiles.js';
/** Product settings use the active workbench profile, task and component identity. */
import { setNumberValue, validateFields } from './form-controls.js';
import { catalogText, copyFor } from './language.js';
import { bundleCopy, extensionRow } from './extensions-catalog.js';
import {resourceActivity} from './resource-activity.js';

export async function settingsPage(key,h){
  const {el,input,select,button,field,group,row,actions,emit,read,request,reload,project,current,currentTheme,onOptions,modelsChanged,report,evidence,observed,selection}=h;
  const info=text=>el('p','field-hint',text);
  const setting=(id,type,value)=>{const c=input(id);c.type=type;if(type==='checkbox')c.checked=!!value;else c.value=value??'';return c;};
  const choice=(id,options,value)=>{const c=select(options,id);c.value=value;return c;};
  const textout=value=>el('pre','',typeof value==='string'?value:JSON.stringify(value,null,2));
  if(key==='about'){
    const build=await read({op:'desktop.about'});
    const facts=el('dl','settings-facts');
    const fact=(list,title,value,raw=false)=>{
      const pair=el('div'),cell=el('dd');
      cell.append(el(raw?'code':'span','',value??'未提供')); pair.append(el('dt','',title),cell); list.append(pair);
    };
    fact(facts,'产品版本','Hippo Desktop '+build.version);
    fact(facts,'海马体 Runtime',build.runtime??'身份读取失败');
    fact(facts,'桌面内核',window.hippoComposer?.engine||'网页视图');
    const detail=el('details','settings-disclosure'),sources=el('dl','settings-facts');
    detail.append(el('summary','','构建与组件来源'),sources);
    fact(sources,'实际启动目标',build.install,true);fact(sources,'产品源码提交',build.revision,true);
    fact(sources,'DSH 执行引擎版本',build.dshBase,true);
    fact(sources,'Runtime 来源',build.runtimeArtifact,true);
    if(build.loadedRuntime?.path)fact(sources,'实际导入模块',build.loadedRuntime.path,true);
    if(build.loadedRuntime?.python)fact(sources,'Runtime 解释器',build.loadedRuntime.python,true);
    if(build.runtimeBuild?.revision)fact(sources,'Runtime 源码提交',build.runtimeBuild.revision,true);
    if(build.runtimeBuild?.tree)fact(sources,'Runtime 源码树',build.runtimeBuild.tree,true);
    if(build.runtimeBuild?.sha256)fact(sources,'Runtime 制品 SHA-256',build.runtimeBuild.sha256,true);
    for(const [name,hash] of Object.entries(build.runtimeBuild?.sources??{}))fact(sources,name,hash,true);
    emit(facts);
    if(build.loadedRuntime?.error)emit(info(build.loadedRuntime.error),actions(button('重新读取',()=>reload())));
    emit(detail);
    const area=el('section','settings-block');emit(area);
    const {maintenancePanel}=await import('./maintenance.js');
    if(h.active())await maintenancePanel(area,current()?.id);
    return true;
  }
  if(key==='usage'){
    const charges=current()?.runtime?.charges||[];
    const reported=charges.filter(charge=>charge.input!==undefined).length;
    emit(group(info(current()
      ? '当前任务 '+charges.length+' 次请求，'+reported+' 次报告 token。详细统计请打开检查器的用量页。'
      : '打开对话后可查看模型用量。')));
    const data=await read({op:'resources.status',...(current()?{taskId:current().id}:{})});
    if(h.active())emit(resourceActivity(el,data,{system:true}));
    return true;
  }
  if(key==='disk'){
    const root=el('section','settings-block'); emit(root);
    const {storagePanel}=await import('./storage.js');
    if(h.active())await storagePanel({root,request,valid:h.active});
    return true;
  }
  if(['general','mode','network','storage','memory','developer'].includes(key)){
    const saved=await read({op:'desktop.options'}), options=saved.options;
    const inputs=new Map(), initial=new Map(),fields=[];
    let readPrices;
    const serialized=c=>c.type==='checkbox'?c.checked:c.value;
    function bind(name,title,control){
      inputs.set(name,control); initial.set(name,serialized(control)); const line=field(title,control);
      if(key==='developer')line.append(el('small','field-hint',saved.customized.includes(name)?'来自当前工作台设置':'使用系统默认值'));
      fields.push(line); return control;
    }
    if(key==='general'){
      bind('language','界面语言',choice('desktop-language',[['zh-CN','简体中文'],['en','English']],options.language));
      const theme=saved.customized.includes('theme')?options.theme:currentTheme();
      bind('theme','主题',choice('desktop-theme',[['system','跟随系统'],['light','浅色'],['dark','深色']],theme));
      bind('fontScale','界面字号',choice('desktop-font-scale',[['standard','标准'],['large','较大']],options.fontScale));
      bind('density','控件间距',choice('desktop-density',[['comfortable','舒适'],['compact','紧凑']],options.density));
      bind('transparent','透明材质',setting('desktop-transparency','checkbox',options.transparent));
      bind('motion','界面动效',setting('desktop-motion','checkbox',options.motion));
      bind('sendKey','发送快捷键',choice('desktop-send-key',[['Enter','Enter'],['Ctrl+Enter','Ctrl + Enter']],options.sendKey));fields.push(info('Shift + Enter 换行，Ctrl + , 打开设置，Esc 关闭面板。'));
    }
    if(key==='network'){bind('proxy','HTTP(S) 代理地址',setting('desktop-proxy','url',options.proxy));fields.push(info('留空沿用系统环境。重启 Hippo 后生效，本机回环服务直连。'));}
    if(key==='storage'){
      const path=bind('defaultProject','新任务默认目录',setting('default-project','text',options.defaultProject));
      if(window.hippoComposer)fields.push(button('选择目录',async()=>{const v=await window.hippoComposer.chooseDirectory();if(v)path.value=v;}));
      bind('restoreTask','启动时恢复上个任务',setting('restore-task','checkbox',options.restoreTask));fields.push(field('当前数据目录',el('code','',saved.home)));
    }
    if(key==='memory'){
      bind('learning','任务完成后整理经验',setting('auto-learning','checkbox',options.learning));
      bind('autoRotate','自动交接到新窗口',setting('auto-rotate','checkbox',options.autoRotate));
    }
    if(key==='mode'){
      const modeSelect=bind('professional','展示模式（与左上角 Hippo Auto / Pro 下拉菜单同步）',choice('desktop-mode',[['balanced','Hippo Auto（智能助手）'],['developer','Hippo Pro（专业工作台）']],options.professional?'developer':'balanced'));
      fields.push(info('Hippo Auto 与 Hippo Pro 共享完整功能、会话草稿、权限与预算，仅切换交互形态；可直接点击下方卡片或左上角品牌下拉切换。'));
      const grid=el('div','mode-compare-grid');
      const autoCard=el('button','mode-compare-card');autoCard.type='button';autoCard.dataset.active=String(!options.professional);
      autoCard.append(el('strong','','Hippo Auto · 智能助手'),el('p','','对话优先、简洁留白、渐进披露。无需手动配置工程参数，必要审批与成果在对话中自然呈现。'));
      const proCard=el('button','mode-compare-card');proCard.type='button';proCard.dataset.active=String(Boolean(options.professional));
      proCard.append(el('strong','','Hippo Pro · 专业工作台'),el('p','','高密度桌面多面板布局：顶部命令与布局预设、左侧工具栏、可停靠检查器、底部时间线/终端与状态栏。'));
      const syncCards=()=>{const isPro=modeSelect.value==='developer';autoCard.dataset.active=String(!isPro);proCard.dataset.active=String(isPro);};
      autoCard.onclick=()=>{modeSelect.value='balanced';syncCards();};
      proCard.onclick=()=>{modeSelect.value='developer';syncCards();};
      modeSelect.addEventListener('change',syncCards);
      grid.append(autoCard,proCard);
      fields.push(grid);
    }
    if(key==='developer'&&options.professional){
      bind('projectLock','任务执行期间锁定项目写入',setting('desktop-project-lock','checkbox',options.projectLock));
      const minutes=setting('task-minutes','number',options.taskMinutes);
      minutes.min='1';minutes.max='60';minutes.placeholder='默认 15 分钟';
      bind('taskMinutes','新任务的执行时限（分钟）',minutes);
      const bytes=setting('window-bytes','number',options.windowBytes);
      bytes.min='8000';bytes.max='2000000';bytes.required=true;
      bind('windowBytes','关闭自动交接时的工具回显整理阈值（字节）',bytes);
      const requests=setting('default-requests','number',options.requests);
      requests.min='0';requests.max='100000';requests.required=true;
      bind('requests','新任务共享请求上限（0 为不限）',requests);
      const usd=setting('default-usd','number',options.usd);
      usd.step='any';usd.min='0';
      bind('usd','新任务美元上限（留空为不限）',usd);
      const prices={...(options.prices||{})}, catalog=await read({op:'model.list'});
      const choices=new Map(catalog.models.map(m=>[m.id,m.label]));for(const id of Object.keys(prices))if(!choices.has(id))choices.set(id,id);
      const model=select([['','选择模型'],...choices],'price-model'),editors=new Map();
      const rates=el('details'), providerContext=info('');
      rates.open=choices.has(selection);
      if(rates.open)model.value=selection;
      rates.append(el('summary','','模型计价'),field('模型',model),info('价格单位为 USD / 百万 token。目录未提供的字段可以留空。'));
      for(const [id,label] of Object.entries({
        context:'上下文窗口（输入与回复合计 token）',maxOutput:'最大输出 token',
        input:'输入价格',cache:'缓存读取价格',output:'输出价格',
        cacheWrite30m:'30 分钟缓存写入价格',cacheWrite12h:'12 小时缓存写入价格',
      })){
        const tokens=id==='context'||id==='maxOutput';
        const control=setting('price-'+id,'number','');
        control.min=tokens?'1':'0';control.max=tokens?'10000000':'10000';control.step=tokens?'1':'any';
        control.addEventListener('input',()=>delete control.dataset.automatic);
        editors.set(id,control);rates.append(field(label,control));
        if(id==='context')rates.append(providerContext);
      }
      const syncPrice=()=>{
        const row=catalog.models.find(m=>m.id===model.value);
        const advertised={...row?.advertised,...(row?.contextWindow===undefined?{}:{context:row.contextWindow})};
        const manual=prices[model.value];
        for(const [key,control] of editors){
          const automatic=manual?.[key]===undefined&&advertised[key]!==undefined;
          control.toggleAttribute('data-automatic',automatic);
          setNumberValue(control,manual?.[key]??advertised[key]??'');
        }
        providerContext.hidden=advertised.context===undefined;
        providerContext.textContent=advertised.context===undefined?'':copyFor('提供方报告的上下文容量')+' '+advertised.context.toLocaleString()+' token';
      };
      const capturePrice=id=>{
        if(!id)return prices;
        const previous=prices[id];
        const entered=[...editors].filter(([,control])=>!control.hasAttribute('data-automatic')&&(control.value!==''||control.validity.badInput));
        if(!entered.length&&!previous?.messages){delete prices[id];return prices;}
        if(!validateFields(entered.map(([,control])=>control)))return;
        prices[id]={...(previous?.messages?{messages:previous.messages}:{}),...Object.fromEntries(entered.map(([key,control])=>[key,control.valueAsNumber]))};
        return prices;
      };
      let selectedModel=model.value;
      model.onchange=()=>{
        if(!capturePrice(selectedModel)){model.value=selectedModel;return;}
        selectedModel=model.value;syncPrice();
      };
      syncPrice();
      readPrices=()=>capturePrice(model.value);
      fields.push(rates);
    }
    const save=button('保存设置',async()=>{
      if(!validateFields(inputs.values()))return false;
      const values={};
      for(const [k,c] of inputs){
        if(initial.get(k)===serialized(c))continue;
        if(k==='professional')values[k]=c.value==='developer';
        else if(c.type==='checkbox')values[k]=c.checked;
        else if(c.type==='number')values[k]=c.value===''?null:c.valueAsNumber;
        else values[k]=c.value;
      }
      if(readPrices){const prices=readPrices();if(!prices)return false;if(JSON.stringify(prices)!==JSON.stringify(options.prices??{}))values.prices=prices;}
      if(!Object.keys(values).length){report('当前设置已保存');return;}
      const updated=await request({op:'desktop.save',revision:saved.revision,presentationRevision:saved.presentationRevision,values});onOptions(updated);
      if(key==='mode'&&selection&&updated.options.professional)await h.open('developer','设置已保存',selection);
      else await reload(key==='network'?'代理已保存，重启 Hippo 后生效':'设置已保存');
    });
    const controls=actions(save);save.dataset.primary='true';
    if(key==='developer'){
      const keys=[...inputs.keys(),'prices'].filter(name=>saved.customized.includes(name));
      if(keys.length)controls.append(button('恢复任务参数默认值',async()=>{
        const updated=await request({op:'desktop.save',revision:saved.revision,values:{},inherit:keys});
        onOptions(updated);await reload('已恢复系统默认值');
      }));
    }
    emit(group(...fields),controls);
    if(key==='general'){
      const file=input('portable-preferences-file');file.type='file';file.accept='.json,application/json';
      const apply=button('导入偏好',async()=>{
        const source=file.files[0];
        if(!source||source.size>8192)throw Error('请选择 8 KiB 以内的偏好 JSON 文件');
        let document;
        try{document=JSON.parse((await source.text()).replace(/^\uFEFF/u,''));}catch{throw Error('偏好文件不是有效的 JSON');}
        const updated=await request({op:'desktop.settings-import',revision:saved.revision,document});
        onOptions(updated);await reload('偏好已导入');
      });
      const saveFile=button('导出偏好',async()=>{
        if(window.hippoComposer?.exportPortablePreferences)return window.hippoComposer.exportPortablePreferences();
        const data=await read({op:'desktop.settings-export'}),a=el('a');
        const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)+'\n'],{type:'application/json'}));
        a.href=url;a.download='hippo-preferences.json';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1500);
      });
      const portable=el('details','settings-disclosure');portable.append(el('summary','','可携带偏好'),info('在工作台之间传递语言、主题、快捷键和显示偏好。'),
        field('偏好 JSON 文件',file),actions(apply,saveFile));emit(portable);
    }
    if(key==='network'){
      const data=await read({op:'resources.status'});
      if(h.active())emit(resourceActivity(el,data,{networkOnly:true}));
    }
    if(key==='memory'){
      emit(actions(button('查看记忆与经验',()=>h.openMemory())));
      const ctx=h.context(),scope={project:ctx.project||undefined,taskId:ctx.task?.id,peerId:ctx.member?.id};
      const recent=await read({op:'cognition.list',...scope});
      if(recent.records.length){
        emit(el('h3','','最近的认知记录'),...recent.records.slice(0,3).map(entry=>row(button(entry.title,()=>h.openMemory(entry.ref)))));
      }else emit(info('此范围暂无记录。完成项目任务后可整理经验，也可以在记忆与经验中新增事实或约束。'));
    }
    return true;
  }
  if(key==='models'){
    const [catalog,profile]=await Promise.all([read({op:'model.list'}),read({op:'native.model-profiles'})]);
    const cloudList=catalog.cloudConfigured ? button('获取云端模型',async()=>{
      await modelsChanged(null,{cloud:true});
      await reload();
    }) : undefined;
    if(catalog.cloudKeyEditable){
      const cloudKey=setting('openai-api-key','password','');
      cloudKey.autocomplete='new-password';
      const saveCloud=button('保存 OpenAI Key',async()=>{
        if(!validateFields([cloudKey],true))return false;
        await request({op:'model.save-openai-key',key:cloudKey.value});
        cloudKey.value='';
        await modelsChanged(false);
        await reload('OpenAI Key 已保存，可以获取云端模型');
      });
      emit(row(group(field('OpenAI API Key',cloudKey),
        ...(catalog.cloudConfigured?[info('已有凭据，留空沿用。')]:[]),
        actions(saveCloud,...(cloudList?[cloudList]:[])))));
    }else if(cloudList)emit(actions(cloudList));
    const origin=setting('settings-local-origin','url',catalog.localOrigin);
    emit(row(group(field('本机模型服务',origin),actions(button('保存本机连接',async()=>{
      if(!validateFields([origin]))return false;
      await request({op:'model.configure',origin:origin.value});await modelsChanged(false);await reload();
    })))));
    emit(actions(button('读取 DSH 模型',async()=>{await modelsChanged(null,{native:true});await reload();})));
    if(catalog.note)emit(info(catalog.note));
    if(catalog.models.length){const list=el('details');list.append(el('summary','','可用模型 · '+catalog.models.length),textout(catalog.models.map(m=>m.available?modelCapabilities(m):m.label+' · '+m.reason).join('\n')));emit(list);}
    if(!profile.available){emit(info('当前 DSH profile 未启用通用模型提供方。已加载的提供方仍可从首页选择。'));return true;}
    const selectConn=choice('provider-select',[['','新增提供方'],...profile.rows.map(r=>[r.id,r.name])],profile.rows.some(r=>r.id===selection)?selection:'');
    const id=setting('provider-id','text',''),name=setting('provider-name','text',''),base=setting('provider-origin','url',''),keyInput=setting('provider-key','password','');
    keyInput.autocomplete='new-password';
    const api=choice('provider-api',protocols,'openai-completions');
    const headers=el('textarea');headers.id='provider-headers';headers.placeholder='{"openai-organization":"…"}';
    const models=el('textarea');models.id='custom-models';const status=info('');const result=el('div');
    function fill(){const v=profile.rows.find(r=>r.id===selectConn.value);id.value=v?.id||'';id.readOnly=!!v;name.value=v?.name||'';base.value=v?.baseURL||'';api.value=v?.api||'openai-completions';keyInput.value='';headers.value=Object.keys(v?.headers||{}).length?JSON.stringify(v.headers,null,2):'';models.value=(v?.models||[]).map(m=>m.id).join('\n');status.textContent=v?[v.configured===true?'已配置凭据':v.configured===false?'缺少凭据':'使用服务自身的鉴权',v.discovered?'本次已连接模型目录':'连接待测试'].join(' · '):'按服务要求配置密钥，本机免密服务可以留空。';result.replaceChildren();}
    const connection=()=>({id:id.value.trim(),api:api.value,baseURL:base.value,key:keyInput.value,headers:headers.value.trim()?JSON.parse(headers.value):{}});
    selectConn.onchange=fill;fill();
    const save=button('保存提供方',async()=>{
      if(!validateFields([id,base],true))return false;
      const saved=await request({op:'native.model-save',...connection(),name:name.value,models:models.value,revision:profile.revision});
      keyInput.value='';
      let message='提供方已保存，可在工作区选择模型';
      try { await modelsChanged(saved.id); }
      catch { message='提供方已保存，模型列表暂时无法读取'; }
      await reload(saved.credentialCleanupPending?'旧凭据尚待清理':message,saved.id);
    });
    const discover=button('测试连接并发现模型',async()=>{
      if(!validateFields([id,base],true))return false;
      const draft=connection();
      const data=await read({op:'native.model-discover',...draft});
      if(JSON.stringify(connection())!==JSON.stringify(draft))return false;
      if(!data.length){result.replaceChildren();report('连接成功，提供方未返回模型');return;}
      const directory=el('details');
      directory.append(el('summary','','已发现模型'),textout(data));
      result.replaceChildren(directory);
      const ids=data.map(model=>model.id).filter(id=>id.length<=192 && id.trim()===id && !/[,\r\n]/u.test(id));
      if(!models.value.trim()&&ids.length&&ids.length<=300){
        models.value=ids.join('\n');
        report('已填入发现的模型 ID，保存提供方即可使用');
      }else report('连接测试成功，已收到模型目录');
    });
    const remove=button('移除提供方',async()=>{if(!selectConn.value)throw Error('请先选择提供方');const result=await request({op:'native.model-save',action:'remove',id:selectConn.value,revision:profile.revision});await modelsChanged(false);await reload(result.credentialCleanupPending?'旧凭据尚待清理':'','');});
    const advanced=el('details');advanced.append(el('summary','','连接详情'),field('提供方 ID',id),field('显示名称',name),field('协议',api),field('Base URL',base),field('请求头（JSON，可留空）',headers));
    emit(group(field('提供方',selectConn),providerTemplate({choice,field,base,id,name,api,selectConn,models,headers}),field('API Key',keyInput),status,field('模型 ID（每行一个，可通过测试连接获取）',models),advanced),actions(discover,save,remove),result);return true;
  }
  if(key==='skills'){
    const scope=select([['project','当前项目'],['user','当前用户']],'skill-scope');scope.value=project()?'project':'user';if(!project())scope.disabled=true;
    const source=setting('skill-source','text',''),rows=el('div');
    const refresh=async()=>{
      const args={op:'native.skill-manage',scope:scope.value,project:project()||''},v=await read({...args,action:'list'});
      if(args.scope!==scope.value)return;
      rows.replaceChildren(info(v.directory));
      const apply=async(cmd)=>{await request({...args,...cmd});await reload();};
      for(const [enabled,items] of [[true,v.enabled],[false,v.disabled]])for(const name of items)rows.append(row(el('strong','',name),el('small','',enabled?'已启用':'已停用'),evidence({'安装':'所选范围存在技能目录','启用':enabled?'已启用':'已停用','项目可用':!enabled?'当前范围已停用':scope.value==='project'?'项目目录已启用':null,'会话已加载':observed?.skills.includes(name)?'本次会话曾读取':null,'实际调用':observed?.skillAttempts.includes(name)?'skill · '+name:null}),actions(button(enabled?'停用技能':'启用技能',()=>apply({action:'toggle',name,enabled})),button('移出技能目录',()=>apply({action:'remove',name,enabled})))));
    };
    const loadDirectory=()=>refresh().catch(e=>rows.replaceChildren(info(e.message)));
    scope.onchange=loadDirectory;
    emit(field('安装范围',scope),field('本地技能目录',source),actions(button('浏览目录',async()=>{const path=await window.hippoComposer?.chooseDirectory();if(path)source.value=path}),button('安装技能',async()=>{await request({op:'native.skill-manage',action:'install',project:project(),scope:scope.value,source:source.value});await reload();})),rows);
    void loadDirectory();
    return false;
  }
  if(key==='plugins'){
    const data=await read({op:'settings.extensions'});
    if(!h.active())return true;
    const spec=setting('plugin-spec','text',''),registry=setting('plugin-registry','url',sessionStorage.getItem('hippo-registry')||'');
    const search=input('extension-filter','搜索可选扩展'),list=el('div','extension-list');
    search.type='search';search.setAttribute('aria-label','搜索可选扩展');search.value=selection?.query??'';
    async function apply(command){
      if(!validateFields([registry]))return false;
      sessionStorage.setItem('hippo-registry',registry.value);
      const response=await request({op:'native.plugin-change',...command,registry:registry.value});const r=response.result||response;
      if(r.application==='cancelled')throw Error('扩展更改已取消');
      if(r.application==='failed')throw Error(r.error?.diagnostic||r.error?.message||'扩展更改失败');
      await reload(r.application==='restart-required'?'已保存，需重启后生效':r.application==='overridden'?'已保存，被更高优先级的配置覆盖':'操作已完成',{name:command.name,query:search.value});
    }
    const installation=el('details','settings-disclosure');installation.append(el('summary','','安装其他扩展'),group(field('插件包名称或本地包路径',spec),field('包注册表（可选）',registry)),actions(button('安装插件包',()=>apply({action:'install',name:spec.value}))));
    if(data.builtIns?.length){
      const builtIns=el('div','extension-list');
      for(const entry of data.builtIns){
        const own=entry.id==='hippo-workbench';
        builtIns.append(extensionRow(el,{id:'extension-'+entry.id,title:own?{zh:entry.label,en:'Hippo workspace'}:entry.label,
          description:own?{zh:entry.description,en:'Task collaboration and workspace tools'}:entry.description,state:'已加载',
          details:evidence({'安装':'随应用提供','启用':'已加载到当前工作区'})}));
      }
      emit(el('h3','extension-group-title','工作台内置功能'),builtIns);
    }
    const toolbar=el('div','extension-toolbar');toolbar.append(el('h3','extension-group-title','可选扩展'));
    if(data.bundles.length)toolbar.append(search);
    emit(toolbar,list,installation);
    const locations={installation:'随应用提供',profile:'已安装到当前工作台',missing:'尚未安装'};
    const readOnlyReasons={'management-required':'插件管理所需，不能单独停用或卸载','unaddressable':'当前配置无法单独修改此扩展'};
    function render(restoreFocus=false){
      list.replaceChildren();
      const query=search.value.trim().toLowerCase();
      let selected;
      for(const b of data.bundles){
        const {title,description}=bundleCopy(b);
        if(query&&![b.name,catalogText(title),catalogText(description),catalogText(title,'','en')].join(' ').toLowerCase().includes(query))continue;
        const state=b.error?'加载失败':b.enabled?'已启用':b.availability==='missing'?'尚未安装':'未启用';
        const details=evidence({'包名称':b.name,...(b.source?{'来源':b.source}:{}),'安装':locations[b.availability]||b.availability,'启用':state,
          ...(b.readOnlyReason?{'管理方式':readOnlyReasons[b.readOnlyReason]||b.readOnlyReason}:{}),
          ...(b.error?{'诊断':b.error.diagnostic||b.error.code}:{})});
        const id='extension-'+encodeURIComponent(b.name);
        let action;
        if(!b.readOnlyReason&&(b.enabled||b.installed||b.optional)){
          action=button(b.enabled?'停用':'启用',()=>apply({action:'toggle',name:b.name,enabled:!b.enabled}));
          if(b.update){
            const version=setting(id+'-version','text','');
            details.append(field('目标版本',version),actions(button('升级',()=>apply({action:'update',name:b.name,version:version.value}))));
          }
          if(b.removable)details.append(actions(button('卸载插件包',()=>apply({action:'remove',name:b.name}))));
        }else if(!b.readOnlyReason&&b.installTarget){
          action=button('安装并启用',()=>apply({action:'install',name:b.installTarget.spec}));
        }
        const card=extensionRow(el,{id,title,description,version:b.version,state,details,action});
        card.dataset.package=b.name;list.append(card);
        if(b.name===selection?.name)selected=action??details.firstElementChild;
      }
      if(!list.childElementCount)list.append(info(query?'没有匹配的扩展。':'当前工作台没有登记可选扩展。'));
      if(restoreFocus&&selection?.name)(selected??search).focus();
    }
    search.oninput=()=>render();render(true);return true;
  }
  return false;
}
