import { validateFields } from './form-controls.js';

/** Inspect the live loader and edit exposed, non-secret engine configuration. */
export async function diagnosticPage(h) {
  const {el,read,request,emit,input,select,field,button,actions,group,row,reload}=h;
  const [options,inventory]=await Promise.all([read({op:'native.settings'}),read({op:'native.plugin-list'})]);
  const hint=text=>el('p','field-hint',text);
  const heading=el('h3','','运行组件'),search=input('engine-search','搜索组件名称或所属扩展');
  search.type='search';search.setAttribute('aria-label','搜索运行组件');
  const entrySelect=select([],'engine-entry'),entryBody=el('div','settings-fields');
  const owners=new Map();
  for(const bundle of inventory.bundles)for(const item of bundle.rows??[])if(item.entryId)owners.set(item.entryId,bundle.name);
  const all=inventory.plugins,entries=new Map(all.map(p=>[p.entryId,p]));
  async function showEntry(){
    const entry=entries.get(entrySelect.value);entryBody.replaceChildren();
    if(!entry){entryBody.append(hint('未找到匹配的组件。'));return;}
    const state={active:'已加载',loading:'正在加载',pending:'等待加载',failed:'加载失败',unloading:'正在卸载'};
    entryBody.append(h.evidence({'组件来源':entry.moduleName,'所属扩展':owners.get(entry.entryId),'启用':entry.enabled?'已启用':'已停用',
      '运行状态':state[entry.fiberPhase]||'未加载','条目 ID':entry.entryId,...(entry.diagnostic?{'诊断':entry.diagnostic}:{})}));
    entryBody.querySelector('details').open=true;
    if(!entry.readOnlyReason)entryBody.append(actions(button(entry.enabled?'停用组件':'启用组件',async()=>{
      const changed=await request({op:'native.plugin-change',action:'entry',name:entry.entryId,enabled:!entry.enabled});
      const result=changed.result||changed;
      if(['failed','cancelled'].includes(result.application))throw Error(result.error?.diagnostic||result.error?.code||'组件更改失败');
      await reload(result.application==='restart-required'?'已保存，需重启后生效':result.application==='overridden'?'已保存，被更高优先级的配置覆盖':'更改已保存');
    })));
    try{
      const pkg=await read({op:'native.component',id:entry.entryId});
      if(entrySelect.value!==entry.entryId)return;
      if(!pkg.file){entryBody.append(hint('当前加载器未提供此组件的包清单。'));return;}
      entryBody.append(h.evidence({'包清单':pkg.file,'版本':pkg.version,'许可':pkg.license,'运行依赖':pkg.dependencies.join('、')||'无','共享依赖':pkg.peers.join('、')||'无'}));
    }catch(error){if(entrySelect.value===entry.entryId)entryBody.append(hint(error.message));}
  }
  function filter(){
    const q=search.value.trim().toLowerCase(),old=entrySelect.value;
    const found=all.filter(p=>[p.entryId,p.moduleName,owners.get(p.entryId)].some(text=>text?.toLowerCase().includes(q)));
    entrySelect.replaceChildren(...found.map(p=>new Option(p.moduleName,p.entryId)));
    if(found.some(p=>p.entryId===old))entrySelect.value=old;
    void showEntry();
  }
  entrySelect.onchange=showEntry;search.oninput=filter;
  const registry=el('section','settings-block');registry.append(heading,search,field('已登记组件',entrySelect),entryBody);emit(registry);
  const rows=options.filter(entry=>entry.value&&typeof entry.value==='object');
  const panel=el('section','settings-block');panel.append(el('h3','','底层配置'));
  if(!rows.length){panel.append(hint('当前引擎未提供可编辑设置。'));emit(panel);filter();return;}
  const picker=select(rows.map(r=>[r.ns,r.ns]),'native-namespace');
  const editors=el('div','settings-fields'),selected=rows.find(r=>r.ns===h.selection);
  if(selected)picker.value=selected.ns;
  function renderFields(){
    const current=rows.find(r=>r.ns===picker.value);
    editors.replaceChildren();
    const editable=Object.entries(current.value).filter(([key])=>!current.secrets?.some(secret=>secret.path[0]===key));
    if(!editable.length)editors.append(hint('此组件没有可在诊断页修改的公开字段。'));
    for(const [name,value] of editable){
      const json=value===null||typeof value==='object';
      const control=json?el('textarea'):input('setting-'+name);
      if(json){control.id='setting-'+name;control.value=JSON.stringify(value,null,2);}
      else {
        control.type=typeof value==='boolean'?'checkbox':typeof value==='number'?'number':'text';
        if(control.type==='checkbox')control.checked=value;
        else {control.value=value;if(control.type==='number'){control.required=true;control.step='any';}}
      }
      const save=button('保存',async()=>{
        if(!validateFields([control]))return false;
        let next;
        if(json){try{next=JSON.parse(control.value);}catch{throw Error('此字段需要有效的 JSON。');}}
        else next=control.type==='checkbox'?control.checked:control.type==='number'?control.valueAsNumber:control.value;
        await request({op:'native.setting-field',ns:current.ns,revision:current.revision,path:[name],value:next});
        await reload('更改已保存',current.ns);
      });
      editors.append(row(field(name,control),actions(save)));
    }
  }
  picker.onchange=renderFields;renderFields();panel.append(group(field('配置分组',picker),editors));emit(panel);filter();
}
