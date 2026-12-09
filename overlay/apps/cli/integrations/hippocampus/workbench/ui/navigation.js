import { copyFor } from './language.js';

/** A command only changes the selected view or invokes its existing control. */
export function navigation({ $, groups, select, save, tools }) {
  const dialog = $('command-dialog'), input = $('command-input'), list = $('command-list');
  const desk = document.querySelector('.desk'), divider = $('pane-resizer');
  const spread = document.querySelector('.spread');
  const panels = [$('inspector'), $('team-panel')];
  const expanders = [...spread.querySelectorAll('.pane-expand')].map(button => ({
    button, pane: $(button.getAttribute('aria-controls')), title: button.title,
  }));
  let matches = [], choice = 0, previousFocus, timer, dragStart, preferredWidth = null, resizerLimit = 720;
  let expandedPane = null, paneGeometry = '';
  let widthFrame = 0;
  const commands = [['新对话','new-thread'],['打开设置','settings'],['查看检查器','inspect-view'],
    ['打开 A2A协作','peers-view'],['打开任务协作','team-view'],['查看海马体','nav-memory'],['关于 Hippo','version-badge']];
  let remote=[], epoch=0, searchTimer, refsOnly=false, remoteStatus='';
  function score(text,term){
    if(!term)return 1;
    text=text.toLocaleLowerCase();
    const exact=text.indexOf(term);
    if(exact>=0)return 1000-Math.min(500,exact);
    let position=-1,span=0;
    for(const c of term){const next=text.indexOf(c,position+1);if(next<0)return 0;span+=next-position;position=next;}
    return Math.max(1,400-span);
  }
  function search() {
    const term = input.value.trim().toLocaleLowerCase();
    const rows = [...groups()].filter(([, turns]) => !turns.at(-1).compose.peerId).map(([id,turns]) => {
      const task = turns.at(-1), project = task.compose.project || copyFor('无项目');
      return {key:'thread/'+id,label:turns[0].title,detail:project,run:()=>select(id)};
    });
    const local=commands.filter(([,id])=>{
      const b=$(id);return !b.disabled && !b.hidden && (id!=='inspect-view'&&id!=='team-view'||document.documentElement.hasAttribute('data-professional'));
    }).map(([label,id])=>({key:'command/'+id,label:copyFor(label),detail:copyFor('命令'),run:()=>$(id).click()}));
    const recent=tools().recents(),keys=new Set();
    const all=refsOnly?remote:[...local,...tools().commands(),...rows,...remote];
    matches=all.filter(row=>{if(keys.has(row.key))return false;keys.add(row.key);return true;}).map(hit=>({hit,
      rank:(remote.includes(hit)?Math.max(1,score(hit.label+' '+hit.detail,term)):score(hit.label+' '+hit.detail,term)),
      rec:recent.includes(hit.key)?recent.indexOf(hit.key):1000}))
      .filter(r=>r.rank).sort((a,b)=>b.rank-a.rank||a.rec-b.rec).slice(0,65).map(r=>r.hit);
    const termOriginal=input.value.trim();
    if(term && !refsOnly)matches.push({key:'draft',label:copyFor('在 Chat 中讨论')+'“'+termOriginal+'”',detail:copyFor('加入草稿'),run:()=>tools().makeDraft(termOriginal)});
    choice = Math.min(choice,Math.max(0,matches.length-1)); list.replaceChildren();
    for (let i=0;i<matches.length;i++) {
      const row = document.createElement('button'); row.type='button'; row.tabIndex=-1; row.translate=false;
      row.id='cmd-result-'+i; row.setAttribute('role','option');
      row.setAttribute('aria-selected',String(choice===i)); row.textContent=matches[i].label;
      row.title=matches[i].tooltip||matches[i].detail; row.onclick=()=>invoke(i);
      const small=document.createElement('small');small.className='panel-note';small.textContent=' · '+matches[i].detail;
      row.append(small);list.append(row);
    }
    if(remoteStatus){const note=document.createElement('p');note.className='panel-note';note.setAttribute('role','status');note.textContent=remoteStatus;list.append(note);}
    if (!matches.length) {if(!remoteStatus)list.textContent=copyFor('没有匹配的项目、对话或命令');input.removeAttribute('aria-activedescendant');}
    else input.setAttribute('aria-activedescendant','cmd-result-'+choice);
  }
  function load(){
    const g=++epoch,term=input.value.trim();clearTimeout(searchTimer);remote=[];choice=0;
    const lookup=refsOnly||Boolean(term);
    remoteStatus=lookup?copyFor('正在搜索…'):'';search();if(!lookup)return;
    searchTimer=setTimeout(async()=>{try{const result=await tools().resolve(term,refsOnly);if(!dialog.open||g!==epoch)return;
      remote=result.rows;remoteStatus=result.notice || (refsOnly && remote.length>1?copyFor('请选择要引用的项目'):'');
    }catch(e){if(!dialog.open||g!==epoch)return;remoteStatus=e.message;}search();},120);
  }
  async function invoke(i) {const hit=matches[i];if(!hit)return;tools().recent(hit.key);
    dialog.close();try{await hit.run();}catch(e){const note=$('form-note');note.hidden=false;note.textContent=e.message;}}
  function open(references=false) {if(dialog.open)return;refsOnly=references;previousFocus=document.activeElement;
    $('command-title').textContent=copyFor(refsOnly?'引用上下文':'搜索项目、对话与命令');
    input.placeholder=copyFor(refsOnly?'搜索工作区、文件、记忆、模型…':'输入项目名、任务或命令…');
    dialog.showModal();input.value='';load();input.focus();}
  $('nav-search').onclick=()=>open();$('command-close').onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{if(dialog.open)return;epoch++;clearTimeout(searchTimer);if(!document.querySelector('dialog[open]')&&previousFocus?.isConnected)previousFocus.focus({preventScroll:true});});
  input.oninput=load;
  input.onkeydown=e=>{
    if(e.isComposing||e.keyCode===229)return;
    if(e.key==='Escape'){e.preventDefault();dialog.close();return;}
    if(e.key==='Enter'){e.preventDefault();invoke(choice);}
    if(['ArrowDown','ArrowUp'].includes(e.key)&&matches.length){e.preventDefault();choice=(choice+(e.key==='ArrowDown'?1:-1)+matches.length)%matches.length;
      search();list.children[choice]?.scrollIntoView({block:'nearest'});}
  };
  document.addEventListener('keydown',e=>{
    if(e.isComposing||e.keyCode===229)return;
    if (e.ctrlKey && e.key.toLowerCase() === 'n' && !e.altKey && !e.shiftKey && !document.querySelector('dialog[open]')) {
      e.preventDefault();
      $('new-thread').click();
      return;
    }
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'&&!e.altKey&&(!document.querySelector('dialog[open]')||dialog.open)){
      e.preventDefault();if(dialog.open)dialog.close();else open();
    }
  });
  const activePane = () => panels.find(pane => !pane.hidden);
  function setLength(node, property, pixels) {
    const value = pixels === null ? '' : pixels + 'px';
    if (node.style.getPropertyValue(property) !== value) node.style.setProperty(property, value);
  }
  function reportWidth(width) {
    const value = String(width);
    if (divider.getAttribute('aria-valuenow') !== value) divider.setAttribute('aria-valuenow', value);
  }
  function keepReadingPosition() {
    if (!desk.classList.contains('has-thread')) return;
    const selected=document.getSelection();
    if (desk.scrollHeight-desk.clientHeight-desk.scrollTop<3&&!(selected&&!selected.isCollapsed&&desk.contains(selected.anchorNode))) return () => { desk.scrollTop=desk.scrollHeight; };
    const transcript = $('transcript');
    const reading = transcript.getBoundingClientRect(), viewport = desk.getBoundingClientRect();
    const y = Math.max(viewport.top, reading.top) + 14;
    const caret = document.caretRangeFromPoint?.(reading.left + 24, y);
    const anchor = caret && transcript.contains(caret.startContainer) ? caret
      : [...transcript.querySelectorAll('.entry')].find(node => node.getBoundingClientRect().bottom > y);
    if (!anchor) return;
    const before = anchor.getBoundingClientRect().top - viewport.top;
    return () => { desk.scrollTop += anchor.getBoundingClientRect().top - desk.getBoundingClientRect().top - before; };
  }
  function setExpanded(target) {
    expandedPane = target;
    spread.toggleAttribute('data-pane-expanded', Boolean(target));
    for (const { button, pane, title } of expanders) {
      const expanded = pane === target;
      const state = String(expanded);
      if (button.getAttribute('aria-expanded') === state) continue;
      button.setAttribute('aria-expanded', state);
      button.title = expanded ? button.dataset.restoreTitle : title;
      button.querySelector('span').textContent = expanded ? '还原' : '展开';
    }
  }
  for (const { button, pane } of expanders) {
    button.onclick = () => {
      setExpanded(expandedPane === pane ? null : pane);
      reflectWidth();
    };
  }
  function reflectWidth() {
    if (!spread.clientWidth) return;
    const openPane = activePane(), pane = openPane ?? panels[0];
    if (expandedPane && expandedPane.hidden) setExpanded(null);
    const css = getComputedStyle(spread), deskStyle = getComputedStyle(desk);
    const natural = parseFloat(css.getPropertyValue('--panel-default'));
    const lane = parseFloat(css.getPropertyValue('--pane-reading-min')) || parseFloat(css.getPropertyValue('--lane'));
    const padding = parseFloat(deskStyle.paddingLeft) + parseFloat(deskStyle.paddingRight);
    const scrollGutter = Math.max(0, desk.offsetWidth - desk.clientWidth);
    const interior = spread.clientWidth - padding - scrollGutter;
    const dockWidth = Math.floor(interior - lane - parseFloat(css.getPropertyValue('--pane-divider')));
    const layout = expandedPane || dockWidth < natural ? 'stack' : 'dock';
    const nextGeometry = [openPane?.id, layout, spread.clientWidth, preferredWidth].join('/');
    const restorePosition = paneGeometry !== nextGeometry ? keepReadingPosition() : undefined;
    paneGeometry = nextGeometry;
    if (spread.dataset.paneLayout !== layout) spread.dataset.paneLayout = layout;
    setLength(spread, '--dock-panel-limit', Math.max(270, dockWidth));
    setLength(pane, '--panel', preferredWidth);
    resizerLimit = Math.min(720, Math.max(270, dockWidth));
    const hidden = !openPane || layout === 'stack';
    if (divider.hidden !== hidden) divider.hidden = hidden;
    const width = pane.offsetWidth || preferredWidth || natural;
    reportWidth(width);
    const max = String(resizerLimit);
    if (divider.getAttribute('aria-valuemax') !== max) divider.setAttribute('aria-valuemax', max);
    restorePosition?.();
  }
  function resize(width) {
    preferredWidth = Number.isFinite(width) ? Math.min(720, Math.max(270, Math.round(width))) : null;
    reflectWidth();
  }
  function applyDragWidth() {
    widthFrame = 0;
    const { pane, startX, x, width, restorePosition } = dragStart;
    if (activePane() !== pane || divider.hidden) return;
    const next = Math.min(resizerLimit, Math.max(270, Math.round(width + startX - x)));
    if (next === preferredWidth || (preferredWidth === null && next === width)) return;
    preferredWidth = next;
    setLength(pane, '--panel', next);
    reportWidth(next);
    restorePosition?.();
  }
  function finishDividerDrag(commit = false) {
    if (!dragStart) return;
    const { pointer } = dragStart;
    if (widthFrame) cancelAnimationFrame(widthFrame);
    widthFrame = 0;
    if (commit) applyDragWidth();
    dragStart = undefined;
    delete spread.dataset.paneResizing;
    if (divider.hasPointerCapture(pointer)) divider.releasePointerCapture(pointer);
    save();
  }
  divider.onpointerdown = event => {
    const pane = activePane();
    if (dragStart || event.button !== 0 || !event.isPrimary || !pane) return;
    event.preventDefault();
    divider.focus({ preventScroll: true });
    dragStart = {
      pane, pointer: event.pointerId, startX: event.clientX, x: event.clientX, width: pane.offsetWidth,
      restorePosition: keepReadingPosition(),
    };
    divider.setPointerCapture(event.pointerId);
    spread.dataset.paneResizing = '';
  };
  divider.onpointermove = event => {
    if (dragStart?.pointer !== event.pointerId) return;
    dragStart.x = event.clientX;
    if (!widthFrame) widthFrame = requestAnimationFrame(applyDragWidth);
  };
  divider.onpointerup = event => {
    if (dragStart?.pointer !== event.pointerId) return;
    dragStart.x = event.clientX;
    finishDividerDrag(true);
  };
  divider.onlostpointercapture=()=>finishDividerDrag();
  divider.ondblclick=()=>{resize();save()};
  divider.onkeydown=e=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();
    const target = e.key==='Home'?270:e.key==='End'?resizerLimit:Number(divider.getAttribute('aria-valuenow'))+(e.key==='ArrowLeft'?16:-16);
    resize(Math.min(resizerLimit, target));save();}};
  const panelObserver=new MutationObserver(()=>{
    reflectWidth();
    clearTimeout(timer);
    timer=setTimeout(save,120);
  });
  const spreadSize=new ResizeObserver(reflectWidth);
  spreadSize.observe(spread);
  for(const pane of panels){
    panelObserver.observe(pane,{attributes:true,attributeFilter:['hidden']});
  }
  panelObserver.observe($('inspect-tabs'),{attributes:true,subtree:true,attributeFilter:['aria-pressed']});
  let scrollTimer;
  desk.addEventListener('scroll',()=>{
    clearTimeout(scrollTimer);scrollTimer=setTimeout(save,240)
  },{passive:true});
  return {resize,desk,preferredWidth:()=>preferredWidth,openReferences:()=>open(true),
    expanded:()=>Boolean(expandedPane),expand:value=>{setExpanded(value?activePane():null);reflectWidth();}};
}

/** Give durable key moments a small, keyboard-accessible rail beside the reading surface. */
export function conversationIndex({ $, el, desk, reconcile, jump, timeLabel }) {
  const rail = $('conversation-index'), ticks = $('conversation-ticks'), tooltip = $('conversation-preview');
  const latest = $('conversation-latest');
  const labels = { instruction: '任务指令', decision: '确认节点', result: '任务成果' };
  let all = [], signature, current, preview;
  function placePreview(button) {
    const pane = rail.parentElement.getBoundingClientRect(), y = button.getBoundingClientRect().top - pane.top;
    tooltip.style.top = Math.max(6, Math.min(y - 12, pane.height - tooltip.offsetHeight - 6)) + 'px';
  }
  function show(button) {
    const item = all.find(mark => mark.key === button.dataset.key);
    if (!item) return;
    preview = button;
    tooltip.replaceChildren(el('strong', '', labels[item.type] + ' · ' + timeLabel(item.time, true)),
      el('span', '', item.text));
    tooltip.hidden = false;
    placePreview(button);
  }
  function hide(button) {
    if (button && preview !== button) return;
    preview = undefined;
    tooltip.hidden = true;
  }
  function measure() {
    const hidden = !desk.classList.contains('has-thread') || desk.scrollHeight - desk.scrollTop - desk.clientHeight < 3;
    if (latest.hidden !== hidden) latest.hidden = hidden;
    if (preview && tooltip.hidden === false) placePreview(preview);
  }
  desk.addEventListener('scroll', measure, { passive: true });
  ticks.addEventListener('scroll', () => hide(), { passive: true });
  latest.onclick = event => {
    desk.scrollTop = desk.scrollHeight;
    current = undefined;
    for (const node of ticks.children) node.removeAttribute('data-current');
    if (event.detail === 0) $('prompt').focus({ preventScroll: true });
  };
  ticks.onkeydown = event => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const rows = [...ticks.children], at = rows.indexOf(document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
      : Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowUp' ? -1 : 1)));
    event.preventDefault();
    rows[next]?.focus();
  };
  return {
    measure,
    render(marks) {
      all = marks;
      rail.hidden = marks.length < 3;
      const next = JSON.stringify(marks);
      if (signature === next) { measure(); return; }
      signature = next;
      hide();
      reconcile(ticks, marks, item => item.key, () => {
        const button = el('button', 'conversation-tick');
        button.type = 'button';
        button.onpointerenter = () => show(button);
        button.onpointerleave = () => { if (document.activeElement !== button) hide(button); };
        button.onfocus = () => show(button);
        button.onblur = () => hide(button);
        button.onclick = () => {
          const selected = all.find(item => item.key === button.dataset.key);
          if (!selected) return;
          current = selected.key;
          for (const node of ticks.children) node.toggleAttribute('data-current', node === button);
          jump(selected);
          hide();
        };
        return button;
      }, (button, item) => {
        button.dataset.kind = item.type;
        button.toggleAttribute('data-current', current === item.key);
        button.setAttribute('aria-label', labels[item.type] + ' · ' + timeLabel(item.time, true) + ' · ' + item.text);
      });
      measure();
    },
  };
}
