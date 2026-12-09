const states={editing:'修复中','checks-failed':'检查失败',built:'可启用',waiting:'等待交接',checking:'正在验证',confirmed:'已更新','rolled-back':'已回退',rejected:'已保留原版本',canceled:'已取消'};
function element(tag,text){
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  return node;
}
async function request(body){
  const response=await fetch(String(body.op).startsWith('workspace.')?'/api':'./api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),cache:'no-store'});
  const value=await response.json();
  if(!response.ok)throw Error(value.error?.message||'维护操作失败');
  return value;
}
export async function maintenancePanel(root,taskId){
  const title=element('h3','应用维护'),message=element('p'),content=element('div');
  message.setAttribute('role','status');root.append(title,message,content);
  let busy=false;
  function action(label,operation){
    const btn=element('button',label);btn.type='button';
    btn.onclick=async()=>{
      if(busy)return;
      busy=true;btn.disabled=true;message.textContent='';
      try{await operation();await refresh();}
      catch(error){message.textContent=error.message;}
      finally{busy=false;btn.disabled=false;}
    };
    return btn;
  }
  function field(label,input){const wrap=element('label',label+' ');wrap.append(input);return wrap;}
  async function refresh(){
    const data=await request({op:'maintenance.status'});
    if(!root.isConnected)return;
    content.replaceChildren();
    if(!data.available){content.append(element('p','从 Hippo 桌面启动器打开工作台后，可以修复和更新应用。'));return;}
    const file=element('select'),goal=element('input');goal.maxLength=200;
    for(const path of data.files)file.append(new Option(path,path));
    file.value='ui/compose.js';
    content.append(field('修复目标',goal),field('应用源码',file),action('创建隔离维护任务',()=>request({
      op:'maintenance.checkout',title:goal.value,files:[file.value],taskId,contract:'hippo-profile-v1-compatible'
    })));
    for(const job of data.jobs){
      const group=element('details'),head=element('summary',job.title+' · '+(states[job.status]??job.status));
      group.open=job.id===data.jobs[0]?.id;group.append(head,element('p',job.message));
      if(data.buildingId===job.id){group.append(action('停止构建',()=>request({op:'maintenance.cancel',id:job.id})));content.append(group);continue;}
      if(['editing','checks-failed'].includes(job.status)){
        group.append(element('p','修复工作区　'+job.project));
        const edit=action('在独立工作区打开',async()=>{
          const space=await request({op:'workspace.create',requestId:'maintenance-'+job.id,name:('维护 · '+job.title).slice(0,80),
            description:'修复隔离的 Hippo 应用源码',project:job.project,permission:'project',strategy:'draft'});
          const {prefix}=await request({op:'workspace.open',id:space.id});
          location.assign(prefix+'/');
        });
        const target=element('select'),before=element('textarea'),after=element('textarea');
        for(const name of Object.keys(job.hashes))target.append(new Option(name,name));
        const exact=element('details');exact.append(element('summary','按原文直接修复'),field('文件',target),field('唯一匹配的原文',before),
          field('替换文本',after),action('应用到隔离源码',()=>request({op:'maintenance.patch',id:job.id,file:target.value,before:before.value,after:after.value})));
        group.append(edit,exact,action('构建并检查增量候选',()=>request({op:'maintenance.build',id:job.id})));
      }
      if(job.status==='built'){
        for(const change of job.changes??[]){
          const diff=element('details');diff.append(element('summary',change.file+' · '+change.bytes.toLocaleString()+' 字节'),
            element('pre',change.preview??change.sha));group.append(diff);
        }
        group.append(action('启用并自动恢复工作台',()=>request({op:'maintenance.activate',id:job.id})));
      }
      if(job.status==='waiting')group.append(action('取消待交接更新',()=>request({op:'maintenance.cancel',id:job.id})));
      content.append(group);
    }
    content.append(action('刷新维护进度',async()=>{}));
    if(data.jobs.some(j=>['checking','waiting'].includes(j.status)))setTimeout(()=>{if(root.isConnected&&!busy)void refresh().catch(()=>{});},1700);
  }
  try{await refresh();}catch(error){message.textContent=error.message;}
}
