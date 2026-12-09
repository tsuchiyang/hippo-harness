import { artifactView, terminalView } from './file-view.js';
import { executionEvents } from './workspace-events.js';
import { renderExecutionTimeline } from './execution-timeline.js';
import {resourceActivity} from './resource-activity.js';
import {motionChange} from './material.js';
const titles={activity:'工具',timeline:'时间线',artifacts:'成果',handoffs:'交接',files:'文件',diff:'差异',tests:'终端',memory:'记忆',logs:'日志',usage:'用量'};
const fullTitles={activity:'工具执行记录',timeline:'执行时间线',artifacts:'成果中心',handoffs:'交接协议与文稿',files:'项目文件',diff:'文件变更差异',tests:'命令与测试输出',memory:'学习经验与换窗',logs:'原生会话日志',usage:'任务用量与资源'};
const states={running:'运行中',failed:'失败',succeeded:'完成',unknown:'待核对',canceled:'已取消'};
export function inspector({$,el,request,feedback,professional,sheet}){
  const pane=$('inspector'),content=$('inspect-content'),nav=$('inspect-tabs');
  let task,tab='activity',selection=null,folder='',stamp='',generation=0;
  let opener, previewOpener, pendingFocus,artifactOptions={};
  const timelineFilter = {};
  const action=(label,fn)=>{const b=el('button','inspect-action',label);b.type='button';b.onclick=fn;return b;};
  const tabs=new Map(Object.entries(titles).map(([key,label])=>{
    const b=action(label,()=>open(key));b.title=fullTitles[key]||label;nav.append(b);return [key,b];}));
  function close(){pane.hidden=true;$('inspect-view').setAttribute('aria-expanded','false');generation++;stamp='';}
  function open(key){
    if(!professional() || !Object.hasOwn(titles,key))return;
    const wasHidden=pane.hidden;
    if(pane.hidden) opener=document.activeElement instanceof HTMLElement && document.activeElement!==document.body
      ? document.activeElement : $('inspect-view');
    if(!$('team-panel').hidden)$('team-view').click();
    pendingFocus=undefined;tab=key;selection=null;folder='';stamp='';pane.hidden=false;$('inspect-view').setAttribute('aria-expanded','true');draw();
    if(wasHidden)motionChange(pane,'dock');
  }
  $('inspect-view').onclick=()=>pane.hidden?open(tab):close();
  function dismiss(all = false) {
    if (selection && !all) {
      pendingFocus = previewOpener;
      show(null);
      if (pendingFocus) restoreListFocus();
      else tabs.get(tab).focus({preventScroll:true});
      return;
    }
    close();
    (opener?.isConnected && opener.getClientRects().length ? opener : $('inspect-view')).focus({preventScroll:true});
  }
  $('inspect-close').onclick=()=>dismiss(true);
  $('team-view').addEventListener('click',()=>{if(!pane.hidden)close()});
  function restoreListFocus() {
    if (!pendingFocus) return;
    const target = [...content.querySelectorAll('button')].find(button => button.textContent === pendingFocus);
    (target || tabs.get(tab)).focus({preventScroll:true});
    if (target) pendingFocus = undefined;
  }
  function show(query){
    if(query) {
      pendingFocus = undefined;
      previewOpener = content.contains(document.activeElement) ? document.activeElement.textContent : '';
    }
    selection=query;stamp='';draw();
    if(query) content.querySelector('button')?.focus({preventScroll:true});
  }
  function appendRows(rows,fn){for(const r of rows)content.append(fn(r));}
  function details(title,text){const d=el('details','inspect-item');d.append(el('summary','',title),el('pre','',text));return d;}
  function draw(){
    if(pane.hidden)return;
    if(tab==='handoffs' && task?.compose?.surface!=='chat')tab='activity';
    for(const [k,b] of tabs){b.hidden=k==='handoffs' && task?.compose?.surface!=='chat';b.setAttribute('aria-pressed',String(k===tab));}
    $('task-record').hidden=tab!=='usage'||!task?.runtime;
    const staticView=Boolean(selection) && selection.view!=='output';
    const key=JSON.stringify([task?.id,staticView||tab==='artifacts'?'':task?.revision||task?.updatedAt,tab,selection,folder,tab==='artifacts'?artifactOptions:null]);
    if(key===stamp)return;
    stamp=key;const g=++generation;
    const listing = tab === 'files' && !selection && task?.runtime;
    const previousHeight = listing ? content.offsetHeight : 0;
    content.style.minBlockSize = previousHeight ? previousHeight + 'px' : '';
    content.replaceChildren();
    if(tab==='handoffs' && task?.compose?.surface==='chat'){
      content.append(action('查看任务交接',()=>$('chat-artifacts').click()));
      const valid=()=>g===generation&&!pane.hidden;
      void request({op:'m2a.list',originId:task.id}).then(data=>{
        if(!valid())return;
        for(const doc of data.artifacts||[])content.append(details((doc.title||doc.sourceName||doc.artifactId)+' · v'+doc.revision,
          JSON.stringify({artifactId:doc.artifactId,digest:doc.digest,versions:doc.versions},null,2)));
        for(const r of data.dispatches||[])content.append(details((r.summary||r.state)+' · v'+r.revision,JSON.stringify(Object.fromEntries(
          ['intentId','taskId','runId','target','state','outputs','checkpoint','usage','amendments'].filter(k=>r[k]!=null).map(k=>[k,r[k]])),null,2)));
        if(!data.artifacts?.length&&!data.dispatches?.length)content.append(el('p','panel-note','尚无交接任务'));
      }).catch(e=>{if(valid())content.append(el('p','notice',e.message));});return;
    }
    if(tab==='artifacts'){
      const valid=()=>g===generation && !pane.hidden && professional();
      void import('./artifact-center.js').then(({artifactCenter})=>{if(valid())return artifactCenter({root:content,request,valid,...artifactOptions});})
        .catch(error=>{if(valid())content.append(el('p','notice',error.message));});return;
    }
    if(tab==='timeline' && task){
      const taskId=task.id;
      renderExecutionTimeline(content,params=>request({op:'task.inspect',taskId,...params}),()=>g===generation&&!pane.hidden,timelineFilter);
      return;
    }
    if(!task?.runtime){
      const box=el('div','inspector-empty-box');
      box.append(el('p','inspector-empty','选择一项已有执行记录的任务以检查工具、差异、终端与用量。'));
      const quick=el('div','inspector-empty-actions');
      quick.append(action('浏览成果中心',()=>open('artifacts')),action('工作区总览',()=>$('nav-workspaces')?.click()),action('打开海马体',()=>$('nav-memory')?.click()));
      box.append(quick);
      content.append(box);
      return;
    }
    const rt=task.runtime,events=executionEvents(task);
    const query=async(q)=>request({op:'task.inspect',taskId:task.id,...q});
    const error=e=>{if(g===generation)content.append(el('p','notice',e.message));};
    if(tab==='tests'&&!selection){
      const terminal=el('details','inspect-item');terminal.append(el('summary','','交互终端'));
      let refreshTerminal;
      terminal.ontoggle=()=>{if(!terminal.open)return;
        refreshTerminal??=terminalView({root:terminal,task,request,valid:()=>g===generation&&terminal.isConnected&&!pane.hidden});refreshTerminal();};
      content.append(terminal);
    }
    if(selection){
      content.append(action('‹ 返回'+titles[tab],()=>dismiss()));
      if(selection.view==='file'){artifactView({root:content,task,path:selection.path,request,feedback,valid:()=>g===generation&&!pane.hidden});return;}
      if(selection.view==='diff'||selection.view==='git'){
        const job=rt.jobs.find(j=>j.id===selection.job);
        const ctx=job?job.path+' · 本次工具修改 '+job.id:'当前 Git 工作树（含已有修改）';
        const attach=action('附带所选差异反馈',()=>{
          const sel=window.getSelection(),text=sel&&content.contains(sel.anchorNode)?sel.toString():'';
          feedback(ctx+(text?'\n'+text:'')+'\n我的反馈：');
        });
        attach.onmousedown=e=>e.preventDefault();content.append(el('p','panel-note',ctx),attach);
        if(job?.path)content.append(action('查看当前文件',()=>show({view:'file',path:job.path})));
      }
      const box=el('pre','inspector-output');box.tabIndex=0;content.append(box);
      const load=async offset=>{
        const value=await query({...selection,offset});if(g!==generation)return;
        box.textContent+=value.text;
        const next=offset+value.text.length;
        if(next<value.length){const more=action('读取后续内容',()=>{more.remove();load(next).catch(error)});content.append(more)}
      };load(0).catch(error);return;
    }
    if(tab==='activity'||tab==='tests'){
      const rows=events.filter(e=>tab==='activity'||['pwsh','bash','shell'].includes(e.job?.name));
      appendRows(rows,e=>{const result=e.output==='rejected'?'用户拒绝':states[e.state]||e.state;
        return e.job?action(result+' · '+e.label,()=>show({view:'output',job:e.id})):details(result+' · '+e.label,e.output||'');});
      if(tab==='activity') {
        const unresolved=(rt.toolOperations??[]).filter(op=>op.phase==='UNKNOWN');
        for(const op of unresolved)content.append(details('结果待核对 · '+op.name,[op.id,op.owner?.windowId,op.reason].filter(Boolean).join('\n')));
        if(unresolved.length)return;
      }
      if(!rows.length)content.append(el('p','panel-note','暂无此类执行记录。'));
    }else if(tab==='files'){
      if(folder)content.append(action('‹ 上级目录',()=>{folder=folder.split('/').slice(0,-1).join('/');draw()}));
      const loading = el('p','panel-note','正在读取文件…');
      content.append(loading);
      query({view:'directory',path:folder}).then(value=>{if(g!==generation)return;appendRows(value.entries,e=>{
        const path=[folder,e.name].filter(Boolean).join('/');return action((e.dir?'▸ ':'')+e.name,()=>{if(e.dir){folder=path;draw()}else show({view:'file',path})});
      });if(!value.entries.length)content.append(el('p','panel-note','空文件夹'));}).catch(error).finally(()=>{
        if(g!==generation)return;
        loading.remove();
        content.style.minBlockSize = '';
        restoreListFocus();
      });
    }else if(tab==='diff'){
      content.append(action('查看当前 Git 工作树',()=>show({view:'git'})));
      appendRows(rt.jobs.filter(j=>['edit','write'].includes(j.name)),j=>action((j.path||j.label)+' · '+(states[j.status]||j.status),()=>show({view:'diff',job:j.id})));
    }else if(tab==='memory'){
      content.append(el('h3','','经验技能'));
      appendRows(rt.learning,l=>details(l.skill?.purpose||l.status,l.skill?[l.file,'v'+l.skill.version,l.skill.delta,...l.skill.procedures,...l.skill.checks,...l.skill.avoid,...l.skill.refs].filter(Boolean).join('\n'):l.error||l.status));
      for(const learning of rt.learning.filter(item=>item.cognitive)){
        const receipt=learning.cognitive;
        content.append(details('认知记忆 · '+(receipt.result?'已记录':receipt.retry?'等待重试':'正在保存'),
          [receipt.requestSha256,receipt.result?.method,receipt.result?.failure,receipt.result?.terminal].filter(Boolean).join('\n')));
      }
      for(const s of rt.selected)content.append(el('p','panel-note',s.id+' · v'+s.version+(s.used?' · 已读取':' · 已选取')));
      if(!rt.learning.length)content.append(el('p','panel-note','当前任务尚未生成经验。'));
      content.append(el('h3','','窗口交接'));
      appendRows(rt.windows,(w)=>action(w.reason+' · '+w.id,()=>show({view:'capsule',window:w.id})));
      const decisions=[...rt.charges.filter(c=>c.decision).map(c=>({time:c.start,d:c.decision})),
        ...rt.windows.filter(w=>w.decision).map(w=>({time:w.start,d:w.decision}))].sort((a,b)=>b.time.localeCompare(a.time));
      if(rt.heldDecision)decisions.unshift({time:'',d:rt.heldDecision});
      if(decisions.length)content.append(el('h3','','换窗判断'));
      for(const {d,time} of decisions){
        const capacity=d.capacity?.toLocaleString()||'未知',cache=d.cacheShare===null?'未知':Math.round(d.cacheShare*100)+'%';
        const lines=[time,'当前输入估计 '+d.input.toLocaleString()+' token，回复预留 '+d.outputReserve.toLocaleString(),
          '容量 '+capacity+'（'+d.capacitySource+'），近期每步增长 '+d.growth.toLocaleString()+' token',
          '新窗首轮输入估计 '+d.fresh.toLocaleString()+' token，旧窗观测缓存占比 '+cache];
        if(d.recoveryCalls!==undefined)lines.push('预计额外恢复 '+d.recoveryCalls+' 次，重读约 '+d.rereadTokens.toLocaleString()+' token');
        if(d.keepNano!==undefined)lines.push('未来 '+d.horizon+' 次调用的费用预测：续窗 US$'+(d.keepNano/1e9).toPrecision(3)+'，现在换窗 US$'+(d.rotateNano/1e9).toPrecision(3));
        content.append(details(d.reason,lines.filter(Boolean).join('\n')));
      }
    }else if(tab==='logs'){
      for(const w of [...rt.windows,...rt.workers.map(w=>({id:w.window,reason:w.role}))].filter(w=>w.id))content.append(action(w.reason+' · '+w.id,()=>show({view:'session',window:w.id})));
    }else if(tab==='usage'){
      $('task-record').open=true;
      void request({op:'resources.status',taskId:task.id}).then(data=>{
        if(g===generation&&!pane.hidden)content.append(resourceActivity(el,data));
      }).catch(error);
    }
  }
  function preview(t,q,key){
    task=t;
    if(professional()){open(key);show(q);return;}
    const s=sheet.open('preview',q.path||titles[key]);
    if(q.view==='file'){artifactView({root:s.root,task:t,path:q.path,request,feedback,valid:s.valid});return;}
    const box=el('pre','inspector-output');box.tabIndex=0;s.root.append(box);
    const read=async()=>{const data=await request({op:'task.inspect',taskId:t.id,...q,offset:box.textContent.length});
      if(!s.valid())return;box.textContent+=data.text;more.hidden=box.textContent.length>=data.length;};
    const more=sheet.button('读取后续内容',read);more.hidden=true;s.root.append(more);void read().catch(e=>s.note(e.message));
  }
  return {view:()=>({pane:pane.hidden?'none':'inspect',tab,selection,folder}),
    restore(row){
      if(!professional() || row?.pane!=='inspect'){close();return;}
      open(Object.hasOwn(titles,row.tab)?row.tab:'activity');
      selection=row.selection||null;folder=row.folder||'';stamp='';draw();
    },
    artifacts(options){artifactOptions=options||{};open('artifacts');},
    file(t,path){preview(t,{view:'file',path},'files');},
    diff(t,job){preview(t,{view:'diff',job},'diff');},
    output(t,job){preview(t,{view:'output',job},'tests');},
    render(next){if(task?.id!==next?.id){selection=null;pendingFocus=undefined;folder='';stamp='';timelineFilter.agent=''}task=next;draw()},open,close,dismiss};
}
