import {markdown,staticHtml} from './file-view.js';

/** Present only fixed, workspace-authorized output references returned by the Host. */
export function artifactCenter({root,request,valid=()=>true,taskId,project,ref}){
  const en=document.documentElement.lang.startsWith('en'),tr=(z,e)=>en?e:z;
  const make=(tag,text='')=>{const n=document.createElement(tag);n.textContent=text;return n;};
  const note=make('p'),error=e=>{if(valid())note.textContent=e.message;};
  const button=(label,act)=>{const el=make('button',label);el.type='button';el.onclick=()=>Promise.resolve().then(act).catch(error);return el;};
  const controls=make('div'),items=make('div'),preview=make('section'),review=make('section'),search=make('input');
  search.type='search';search.placeholder=tr('搜索成果、项目或任务','Search artifacts, projects or tasks');search.setAttribute('aria-label',search.placeholder);
  const projectFilter=make('select'),taskFilter=make('select');
  projectFilter.setAttribute('aria-label',tr('项目筛选','Project filter'));taskFilter.setAttribute('aria-label',tr('任务筛选','Task filter'));
  projectFilter.append(new Option(tr('所有项目','All projects'),''));taskFilter.append(new Option(tr('所有任务','All tasks'),''));
  controls.className='file-actions';controls.append(search,projectFilter,taskFilter);
  items.className='artifact-results';preview.className='artifact-preview';note.className='panel-note';note.setAttribute('role','status');
  root.replaceChildren(controls,note,items,preview,review);
  const scope={...(taskId?{taskId}:{}),...(project?{project}:{})};
  let entries=[],epoch=0;
  async function load(ref,page=1){
    const seq=++epoch;
    const selection={...scope,...(projectFilter.value?{project:projectFilter.value}:{}),...(taskFilter.value?{taskId:taskFilter.value}:{})};
    preview.replaceChildren();review.replaceChildren();
    const result=await request({op:'artifact.preview',ref,...selection,page});
    if(!valid()||seq!==epoch)return;
    const {item,preview:v}=result;
    preview.replaceChildren(make('h3',item.name),make('p',tr('已核实 SHA-256 ','Verified SHA-256 ')+item.digest));
    preview.append(button(tr('复制引用','Copy reference'),async()=>{await navigator.clipboard.writeText(item.ref);note.textContent=tr('已复制成果引用','Artifact reference copied');}));
    if(window.hippoComposer?.openArtifact)preview.append(button(tr('用系统应用打开副本','Open a copy externally'),()=>window.hippoComposer.openArtifact(item.ref,item.name,selection)));
    if(v.kind==='html')preview.append(staticHtml(v.text));
    else if(v.kind==='markdown')preview.append(markdown(v.text));
    else if(v.kind==='text'){const p=make('pre',v.text);p.className='preview-text';preview.append(p);}
    else if(v.kind==='image'||v.kind==='pdf'){
      const img=make('img');img.className='file-image';img.src=v.src;img.alt=item.name;preview.append(img);
      if(v.kind==='pdf'){
        const past=button(tr('上一页','Previous page'),()=>load(ref,page-1)),next=button(tr('下一页','Next page'),()=>load(ref,page+1));
        past.disabled=page<=1;next.disabled=page>=v.pages;preview.append(past,make('span',page+' / '+v.pages),next);
      }
    }else preview.append(make('p',v.reason));
    const rel=make('details');rel.append(make('summary',tr('来源与修订','Sources and revisions')));
    for(const link of item.relations)rel.append(make('p',[link.name,link.taskId,link.origin,link.revision?'v'+link.revision:'',link.time].filter(Boolean).join(' · ')));
    preview.append(rel);
    const output=item.relations.find(x=>x.kind==='output'&&x.taskId);
    review.replaceChildren();
    if(output)await changes(output.taskId,output.name,seq);
  }
  async function changes(id,path,seq){
    const data=await request({op:'changes.review',taskId:id});if(!valid()||seq!==epoch)return;
    const rows=data.items.filter(i=>i.path===path);
    if(!rows.length)return;
    review.append(make('h4',tr('本地变更审阅','Local change review')),make('p',tr('任务验证','Task verification')+' · '+(data.verification??tr('尚无结果','Unavailable'))));
    for(const row of rows){
      review.append(make('p',[row.path,row.phase,row.reason].filter(Boolean).join(' · ')));
      review.append(button(tr('查看文件差异','View file diff'),async()=>{
        const v=await request({op:'task.inspect',view:'diff',taskId:id,job:row.operation});if(valid()&&seq===epoch)review.append(make('pre',v.text));
      }));
      if(row.canUndo)review.append(button(tr('回退此文件','Revert this file'),async()=>{
        if(!window.confirm(tr('恢复这个任务写入前的文件内容？','Restore the file to its state before this task wrote it?')))return;
        await request({op:'changes.undo',taskId:id,operation:row.operation,checkpoint:row.checkpoint});if(valid()&&seq===epoch){review.replaceChildren();await changes(id,path,seq);}
      }));
    }
    if(data.external.length)review.append(make('p',tr('外部操作须按原回执核对。','Consult the original receipt for external effects.')));
  }
  function render(){
    const q=search.value.trim().toLowerCase();
    const filtered=entries.filter(i=>i.relations.some(r=>(!projectFilter.value||r.project===projectFilter.value)&&(!taskFilter.value||r.taskId===taskFilter.value)&&[r.name,r.project,r.taskId,i.digest].some(v=>v?.toLowerCase().includes(q))));
    items.replaceChildren(...filtered.map(i=>button(i.name+' · '+i.format,()=>load(i.ref))));
    note.textContent=filtered.length?'':tr('没有符合条件的成果','No matching artifacts');
  }
  search.oninput=render;projectFilter.onchange=taskFilter.onchange=()=>{++epoch;preview.replaceChildren();review.replaceChildren();render();};
  return request({op:'artifact.list',...scope}).then(async data=>{
    if(!valid())return;entries=data.items;
    const links=entries.flatMap(i=>i.relations);
    for(const p of new Set(links.map(l=>l.project).filter(Boolean)))projectFilter.append(new Option(p,p));
    for(const t of new Set(links.map(l=>l.taskId).filter(Boolean)))taskFilter.append(new Option(t,t));
    if(project)projectFilter.hidden=true;if(taskId)taskFilter.hidden=true;
    render();if(ref)await load(ref);
  }).catch(error);
}
