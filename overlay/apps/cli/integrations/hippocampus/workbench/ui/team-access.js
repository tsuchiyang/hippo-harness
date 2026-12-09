const element=(tag,text)=>{const e=document.createElement(tag);if(text)e.textContent=text;return e};
export async function memoryAccess(panel,space,snapshot,request,manager,professional){
  const form=element('section'),status=element('p');status.setAttribute('role','status');panel.append(form,status);
  const field=(title,tag='select')=>{const label=element('label',title),input=element(tag);label.className='team-access-field';label.append(input);form.append(label);return input};
  const fill=(select,items)=>select.replaceChildren(...items.map(([value,label])=>new Option(label,value)));
  const owners=field('记录所有者'),records=field('固定修订'),spaces=field('授权工作区'),peers=field('收件成员'),rights=field('读取范围'),fragments=field('允许的片段');
  const hours=professional?field('有效小时数','input'):field('有效期');
  const send=element('button','授予读取权限'),list=element('div');form.append(send);panel.append(list);
  fragments.multiple=true;
  if(professional){hours.type='number';hours.min='1';hours.required=true;}
  else fill(hours,[['1','1 小时'],['24','24 小时'],['72','3 天']]);
  hours.value='24';
  fill(rights,[['READ_SELECTED_FRAGMENTS','选定片段'],['READ','完整原文']]);
  let available=[],lookup=0,targets=0;
  const showParts=()=>{const record=available[records.selectedIndex];fill(fragments,(record?.parts??[]).map(p=>[p,p]));fragments.disabled=rights.value==='READ';send.disabled=!record||!peers.value;};
  async function loadOwner(){
    const index=++lookup;list.replaceChildren();available=[];fill(records,[]);showParts();if(!owners.value)return;
    const data=await request({op:'memory.records',peerId:owners.value});if(index!==lookup)return;
    available=data.records;fill(records,available.map((r,i)=>[String(i),r.source+' · r'+r.ref.revision+' · '+r.ref.sha.slice(0,10)]));showParts();
    for(const grant of data.grants){
      const row=element('p',grant.rights+' · '+grant.recipient+' · '+new Date(grant.expires).toLocaleString());
      if(!grant.revoked&&grant.expires>Date.now()){
        const b=element('button','撤销');b.onclick=async()=>{try{await request({op:'memory.revoke',peerId:owners.value,grant:grant.id});await loadOwner();status.textContent='后续读取已关闭。此前已读取的内容仍保留在原会话。';}catch(e){status.textContent=e.message}};row.append(b);
      }list.append(row);
    }
  }
  async function loadTarget(){
    const index=++targets;fill(peers,[]);const target=catalog.spaces.find(s=>s.id===spaces.value);
    const data=target?.id===space.id?snapshot:target?await manager({op:'snapshot'},target.prefix):undefined;if(index!==targets)return;
    fill(peers,(data?.peers??[]).filter(p=>p.status!=='ended').map(p=>[p.id,p.name]));showParts();
  }
  const guarded=fn=>()=>fn().catch(e=>{status.textContent=e.message});
  owners.onchange=guarded(loadOwner);spaces.onchange=guarded(loadTarget);rights.onchange=showParts;records.onchange=showParts;
  send.onclick=guarded(async()=>{
    const item=available[records.selectedIndex];if(!item||!peers.value)return;
    if(!hours.reportValidity())return;
    const parts=[...fragments.selectedOptions].map(o=>o.value);
    await request({op:'memory.grant',peerId:owners.value,targetSpace:spaces.value,to:peers.value,ref:item.ref,parts,rights:rights.value,expires:Date.now()+Number(hours.value)*3600000});
    status.textContent='已授予指定修订的读取权限。';await loadOwner();
  });
  fill(owners,(snapshot.peers??[]).map(p=>[p.id,p.name]));const catalog=await manager({op:'workspace.list'});
  fill(spaces,catalog.spaces.map(s=>[s.id,s.name]));spaces.value=space.id;
  await Promise.all([loadOwner(),loadTarget()]);
}
export async function resourceOptions(panel,manager){
  const {limits}=await manager({op:'workspace.resources'}),form=element('form'),inputs={};panel.append(form);
  const fields={host:'活跃工作区',active:'活跃执行者',peer:'主任务与 Peer',worker:'Worker',subagent:'DSH SubAgent',generation:'同时生成',tokens:'全局 Token',requests:'网络请求',bytes:'传输字节',minFreeMB:'保留内存 MB',processes:'宿主进程额度',maxCpuPercent:'CPU 使用率上限 %',idleMs:'空闲回收毫秒'};
  for(const [key,title] of Object.entries(fields)){
    const label=element('label',title),input=element('input');input.type='number';input.min='0';input.step='1';input.value=limits[key]??'';input.placeholder=['tokens','requests','bytes'].includes(key)?'使用默认额度':'请输入数值';inputs[key]=input;label.className='team-access-field';label.append(input);form.append(label);
  }
  const save=element('button','保存全局限额'),note=element('p');note.setAttribute('role','status');form.append(save,note);
  form.onsubmit=async e=>{e.preventDefault();const values=Object.fromEntries(Object.entries(inputs).map(([k,i])=>[k,i.value===''?null:Number(i.value)]));try{await manager({op:'workspace.configure-resources',values});note.textContent='已保存。新请求使用这些限额。';}catch(err){note.textContent=err.message}};
}
