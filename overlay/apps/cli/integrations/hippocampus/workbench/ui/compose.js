import { mergeReview } from './team-room.js';
import { parallelWorkspace } from './parallel.js';
import { workspacePanel, workspacePrefix } from './workspaces.js';
import { reasoningControls } from './reasoning.js';
import { conversationIndex, navigation } from './navigation.js';
import { glassSurfaces, motionChange, revealTheme, workspaceLoadingWave } from './material.js';
import { choreographModeSwitch, choreographStartup, flipVertical } from './motion.js';
import { initProShell } from './pro-shell.js';
import { workbenchSheet, workspaceTools } from './workbench-tools.js';
import { inspector } from './inspector.js';
import { awaitsDeliveryReview, chatMessages, conversationLandmarks, projectDeliveries, receiptSummary, taskStatusKey, workspaceMetrics } from './workspace-events.js';
import { t } from './locale.js';
import { copyFor, language } from './language.js';
import { replyActions } from './reply-actions.js';
import { composerMenu } from './composer-menu.js';
import { bindSendShortcut, composerResize, installFieldValidation, numberStepper, setFieldError, setNumberValue, validateFields } from './form-controls.js';
/** Authenticated requests go to the current workbench. The desktop supplies its own header. */
import { taskPanel } from './task-panel.js';
import { delegationCards } from './workspace-delegation.js';
import { settingsPanel } from './settings.js';
import { cognitionCenter } from './cognition.js';
import { chatHandoff } from './chat-handoff.js';
import { renderMarkdownFragment } from './file-view.js';
const $ = id => document.getElementById(id);
try {
  const cachedShell = JSON.parse(sessionStorage.getItem('hippo-shell-cache') || 'null');
  if (cachedShell && typeof cachedShell === 'object') {
    if (cachedShell.theme === 'dark' || cachedShell.theme === 'light') {
      document.documentElement.dataset.theme = cachedShell.theme;
    }
    if (typeof cachedShell.pro === 'boolean') {
      document.documentElement.toggleAttribute('data-professional', cachedShell.pro);
    }
  }
} catch { /* ignore storage errors */ }
const desktop = window.hippoComposer;
const storageKey = 'hippo-composer-v1' + (workspacePrefix ? ':' + workspacePrefix.split('.')[0] : '');
const scheme = matchMedia('(prefers-color-scheme: dark)');
const compact = matchMedia('(max-width: 52rem)');
const activeStates = new Set(['queued', 'working', 'cancelling']);
const stateLabels = {
  queued: '正在排队', working: '正在处理', cancelling: '正在停止', completed: '已完成',
  failed: '处理失败', blocked: '未能开始', canceled: '已停止', interrupted: '上次运行中断',
  'branch-ready': '分支就绪',
};
const stageLabels = {
  preparing: '正在准备', prepare: '正在准备', doctor: '正在检查工作环境', waiting: '正在等待上一轮',
  dispatching: '正在启动模型', run: '正在处理', running: '正在处理', report: '正在检查结果',
  verifying: '正在检查结果', export: '正在保存结果', exporting: '正在保存结果',
};
const homeHeadlinesByPeriod = {
  morning: ['早安，今天想先推进哪件事？', '新的一天，把想法交给 Hippo', '从哪一段灵感开始？'],
  afternoon: ['午后好，接下来想完成什么？', '把复杂问题拆解给我们', '有什么想一起推进的？'],
  evening: ['晚上好，今天还想搞定哪件事？', '把思路理清楚，剩下的交给我', '从一句想法，到完整交付'],
  night: ['夜深了，想专注解决哪件事？', '安静时刻，高效推进关键任务', '把灵感记下来，现在就开始'],
};
const generalHomeHeadlines = [
  '今天想创造点什么？',
  '说一个目标，我们一起推进',
  '准备好进入状态了吗？',
  '想先探索哪个方向？',
  '交给 Hippo 一项新任务',
  '这次要交付什么成果？',
];
const chatHomeHeadlines = [
  '想聊点什么？',
  '有什么想法想一起碰撞？',
  '先聊聊思路，再决定是否执行',
  '从哪里开始这场讨论？',
];
function homePoolFor(surface) {
  if (surface === 'chat') return chatHomeHeadlines;
  const hour = new Date().getHours();
  const period = hour >= 5 && hour < 12 ? 'morning' : hour >= 12 && hour < 18 ? 'afternoon' : hour >= 18 && hour < 23 ? 'evening' : 'night';
  return [...homeHeadlinesByPeriod[period], ...generalHomeHeadlines];
}
function pickHomeHeadline(surface, exclude = '') {
  const pool = homePoolFor(surface).filter(item => item !== exclude);
  return pool[Math.floor(Math.random() * pool.length)] || generalHomeHeadlines[0];
}
let homeHeadline = pickHomeHeadline('agent');
let chatHomeHeadline = pickHomeHeadline('chat');
function rotateHomeHeadlines() {
  homeHeadline = pickHomeHeadline('agent', homeHeadline);
  chatHomeHeadline = pickHomeHeadline('chat', chatHomeHeadline);
}
const dateFormats = new Map(['zh-CN', 'en'].map(locale =>
  [locale, new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' })]));
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const tasks = new Map();
let workspaceTasks = new Map();
let groups = new Map();
let prefs = { version: 1, modelId: '', project: '', threadId: '', theme: 'dark', drafts: [], pending: null, retry: null };
let restored = false, ready = false, connected = false, closing = false, catalogLoaded = false;
let models = [], cloudOffered = false, loadingModels = false, savingOrigin = false, choosing = false, sending = false;
let catalogNote = '', formNote = '', connectionNote = '';
let snapshotRequest, snapshotRead, monitorTimer, monitorVersion = 0, waiting;
let lastSnapshotSeq = -1;
let saveRevision = 0, desktopDefaults = {}, settings;
let modeBusy = false, presentationEpoch = 0, proShell;
const professional = () => desktopDefaults.professional === true;
const presentationChannel=typeof BroadcastChannel==='function'?new BroadcastChannel('hippo-presentation'):null;
let initialPermission, permissionBusy = false;
const { update: applyMaterial, sweep: startupTide, mountComposer } = glassSurfaces();
desktop?.onStartupTide?.(startupTide);
const loadingWave = workspaceLoadingWave($('workspace-loading-wave'));
let messageLimit=60, restoringView=false, lastPaint='';
let journalThread = '', journalVersion = 0, threadJournal = [], recentJournal = [];
const sheet=workbenchSheet({$,el});
const inspectorPanel=inspector({$,el,request,professional,sheet,feedback:text=>{
  const prompt=$('prompt'); const next=(prompt.value?prompt.value+'\n\n':'')+text;
  if(next.length>prompt.maxLength){notice($('form-note'),'草稿空间不足，请缩短所选片段。');return;}
  prompt.value=next;prompt.dispatchEvent(new Event('input'));prompt.focus();
}});
$('workspace-usage')?.addEventListener('click', () => inspectorPanel.open('usage'));
function rememberView(){
  if(!ready||restoringView)return;
  const old=(prefs.views||[]).find(v=>v.id===prefs.threadId);
  const state=(!professional() && old) || inspectorPanel.view();
  const width=!professional() && old ? old.width : nav.preferredWidth();
  const row={id:prefs.threadId,scroll:nav.desk.scrollTop,width,widthIsCustom:width!==null,
    tab:state.tab,selection:state.selection,folder:state.folder,pane:professional()&&!$('team-panel').hidden?'team':state.pane,limit:messageLimit};
  if(old&&JSON.stringify(old)===JSON.stringify(row))return;
  prefs.views=[...(prefs.views||[]).filter(v=>v.id!==row.id),row].slice(-200);void persist();
}
const reasoning=reasoningControls({request,defaults:()=>desktopDefaults,refresh:()=>{controls();peers.refreshControls();},
  report:message=>{formNote=message;notice($('form-note'),message);if(!$('peer-space').hidden)notice($('peer-notice'),message);}});
const peers=parallelWorkspace({$,el,glyph,setText,reconcile,mountComposer,request,desktop,reasoning,workspaceProject:()=>spaces.project(),models:()=>models,
  options:()=>desktopDefaults,preferences:()=>prefs,save:()=>persist(),refresh:refreshPeerSnapshot,
  setupMessage:modelSetupMessage,openPricing:id=>settings?.openPricing(id),
  replies:()=>replyControls,
  openTask:id=>{selectThread(id);if($('inspector').hidden)$('inspect-view').click();},
  returnChat:()=>{render();restoreView();},monitor:()=>kickMonitor(),viewChanged:active=>{
    (active ? $('peer-empty') : $('older-turns')).before($('connection'));
    spaces.setPeerMode(active);
    updateConnectionStatus();
  }});
const spaces=workspacePanel({$,desktop,request,peers,reconcile,save:()=>persist(),currentTask:()=>currentTurns().at(-1),
  professional:()=>desktopDefaults.professional===true,
  memorySettings:()=>$('settings-nav').querySelector('[data-settings="memory"]').click(),
  inspectMemory:threadId=>{selectThread(threadId);inspectorPanel.open('memory');},
  openThread:(threadId,taskId,output)=>{
    selectThread(threadId);
    if(taskId)jumpToLandmark({taskId},true);
    if(output && tasks.get(taskId))inspectorPanel.file(tasks.get(taskId),output);
  }});
const cognition=cognitionCenter({el,request,context:settingsContext,chooseDirectory:desktop?.chooseDirectory,
  sharing:()=>spaces.openMemory(),openTask:id=>{const task=tasks.get(id);if(!task?.compose)return false;selectThread(task.compose.threadId);inspectorPanel.open('memory');return true;}});
$('nav-memory').onclick=()=>cognition.open();
const nav=navigation({$,groups:()=>groups,select:id=>selectThread(id),save:rememberView,tools:()=>workTools});
const index = conversationIndex({ $, el, desk: nav.desk, reconcile, jump: jumpToLandmark, timeLabel });
function paintLandmarks(turns = currentTurns()) {
  const events = new Map((journalThread === prefs.threadId ? threadJournal : []).map(event => [event.seq, event]));
  for (const event of recentJournal) events.set(event.seq, event);
  index.render(conversationLandmarks(turns, [...events.values()]));
}
function loadLandmarks() {
  const id = prefs.threadId;
  if (id === journalThread) return;
  journalThread = id;
  threadJournal = [];
  const version = ++journalVersion;
  if (!id) return;
  void request({ op: 'compose.landmarks', threadId: id }).then(events => {
    if (prefs.threadId !== id || version !== journalVersion) return;
    threadJournal = Array.isArray(events) ? events : [];
    paintLandmarks();
  }, () => {
    if (version === journalVersion) journalThread = '';
  });
}

function jumpToLandmark(mark, focus = false) {
  const task = tasks.get(mark.taskId);
  if (!task || task.compose.threadId !== prefs.threadId) return;
  if (mark.interaction) {
    const card = $('interactions').querySelector('[data-interaction-id="' + CSS.escape(mark.interaction) + '"]');
    if (!card) return;
    nav.desk.scrollTop = nav.desk.scrollHeight;
    $('interactions').scrollTop += card.getBoundingClientRect().top - $('interactions').getBoundingClientRect().top - 4;
    if (focus) card.focus({ preventScroll: true });
    return;
  }
  const articleFor = () => $('transcript').querySelector('[data-key="' + CSS.escape(task.id) + '"]');
  const messageFor = () => mark.index === undefined ? null : articleFor()?.querySelector('[data-message-index="' + CSS.escape(mark.index) + '"]');
  if (!articleFor() || mark.index !== undefined && !messageFor()) {
    const turns = currentTurns();
    const records = mark.index === undefined ? 1 : chatMessages(task, task.messages.length).filter(row => Number(row.key) >= Number(mark.index)).length;
    messageLimit = Math.max(messageLimit, turns.length - turns.indexOf(task), records + 3);
    render();
  }
  const article = articleFor();
  if (!article) return;
  const view = turnViews.get(article);
  const target = mark.result ? [task.compose.native ? view.delivery : view.details, [...article.querySelectorAll('.entry.assistant')].at(-1)]
    .find(node => node && !node.hidden && node.getClientRects().length) || article : messageFor() || article;
  if (mark.result && target === view.details) target.open = true;
  nav.desk.scrollTop += target.getBoundingClientRect().top - nav.desk.getBoundingClientRect().top - 22;
  if (focus) {
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }
}

function restoreView(){
  restoringView=true;
  const row=(prefs.views||[]).find(v=>v.id===prefs.threadId);
  // Older profiles saved the previous default of 370 px even when the pane was never resized.
  const width=row?.width===370 && !row.widthIsCustom ? null : row?.width;
  messageLimit=row?.limit||60;nav.resize(width);panel.expand(professional() && row?.pane==='team');
  inspectorPanel.restore(professional()?row:null);
  nav.desk.scrollTop=row?.scroll??(prefs.threadId?nav.desk.scrollHeight:0);
  restoringView=false;
}
composerResize($('prompt'), {
  scroller: nav.desk,
  toggle: $('composer-expand'),
  isCentered: () => !nav.desk.classList.contains('has-thread'),
});
$('older-turns').onclick=()=>{const old=nav.desk.scrollHeight;messageLimit+=60;render();nav.desk.scrollTop+=nav.desk.scrollHeight-old;rememberView()};
function restoreBudget() {
  setNumberValue($('request-budget'), desktopDefaults.requests || '');
  setNumberValue($('usd-budget'), desktopDefaults.usd ?? '');
}
function useOptions(saved,startup=false){
  const previousDefault=desktopDefaults.defaultProject;
  const limitsChanged=desktopDefaults.requests!==saved.options.requests || desktopDefaults.usd!==saved.options.usd;
  const before=professional();
  if(before && !saved.options.professional && ready)rememberView();
  desktopDefaults=saved.options;applyMaterial(desktopDefaults);language(desktopDefaults.language);
  displayMode(before);
  desktop?.setWindowLanguage?.(desktopDefaults.language);
  const localTheme = localValue('hippo-theme');
  if (startup && (localTheme === 'dark' || localTheme === 'light')) {
    prefs.theme = localTheme;
  } else if (saved.customized?.includes('theme') || !prefs.theme) {
    prefs.theme = desktopDefaults.theme === 'system' ? '' : desktopDefaults.theme;
    if (!startup) {
      try {
        if (prefs.theme) localStorage.setItem('hippo-theme', prefs.theme);
        else localStorage.removeItem('hippo-theme');
      } catch { /* ignore */ }
    }
  }
  applyTheme();
  if(startup&&!desktopDefaults.restoreTask&&!prefs.pending)prefs.threadId='';
  if(!prefs.project||(!prefs.threadId&&previousDefault!==desktopDefaults.defaultProject))prefs.project=desktopDefaults.defaultProject||prefs.project;
  if(!currentTurns().length && (startup||limitsChanged))restoreBudget();
  $('shortcut').textContent=desktopDefaults.sendKey+' 发送 · Shift + Enter 换行';
}

const brandModeTriggers = ['brand-mode-trigger', 'pro-brand-mode-trigger', 'masthead-brand-mode-trigger'];
let brandMenuAnchor = null;

function syncBrandModeTriggers(pro) {
  const modeText = pro ? 'Pro' : 'Auto';
  const modeKey = pro ? 'pro' : 'auto';
  const menu = $('brand-mode-menu');
  for (const id of brandModeTriggers) {
    const trigger = $(id);
    if (!trigger) continue;
    const tag = trigger.querySelector('.brand-mode-tag');
    if (tag) {
      setText(tag, modeText);
      tag.dataset.mode = modeKey;
    }
    trigger.dataset.mode = modeKey;
    trigger.setAttribute('aria-label', `Hippo ${modeText} · ${copyFor('切换工作模式')}`);
  }
  if (menu) {
    for (const opt of menu.querySelectorAll('.brand-mode-option')) {
      opt.setAttribute('aria-checked', String(opt.dataset.targetMode === modeKey));
    }
  }
}

function positionBrandModeMenu() {
  const menu = $('brand-mode-menu');
  if (!menu || !brandMenuAnchor || !menu.matches(':popover-open')) return;
  const from = brandMenuAnchor.getBoundingClientRect();
  const margin = 10, gap = 6;
  const box = menu.getBoundingClientRect();
  const left = Math.max(margin, Math.min(from.left, document.documentElement.clientWidth - box.width - margin));
  const below = innerHeight - from.bottom - margin - gap;
  const top = below >= box.height || below >= from.top
    ? from.bottom + gap
    : Math.max(margin, from.top - gap - box.height);
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
}

function closeBrandModeMenu(returnFocus = false) {
  const menu = $('brand-mode-menu');
  const prev = brandMenuAnchor;
  brandMenuAnchor = null;
  for (const id of brandModeTriggers) $(id)?.setAttribute('aria-expanded', 'false');
  if (menu?.matches(':popover-open')) menu.hidePopover();
  if (returnFocus) prev?.focus({ preventScroll: true });
}

function toggleBrandModeMenu(trigger, viaKeyboard = false) {
  const menu = $('brand-mode-menu');
  if (!menu || trigger.disabled) return;
  const same = brandMenuAnchor === trigger && menu.matches(':popover-open');
  closeBrandModeMenu(false);
  if (same) return;
  brandMenuAnchor = trigger;
  trigger.setAttribute('aria-expanded', 'true');
  menu.showPopover({ source: trigger });
  positionBrandModeMenu();
  if (viaKeyboard) {
    (menu.querySelector('[aria-checked="true"]') || menu.querySelector('[role^="menuitem"]'))?.focus({ preventScroll: true });
  }
}

function displayMode(previous){
  const pro=professional();
  document.documentElement.toggleAttribute('data-professional',pro);
  try {
    sessionStorage.setItem('hippo-shell-cache', JSON.stringify({
      pro,
      theme: document.documentElement.dataset.theme || 'dark',
    }));
  } catch { /* ignore */ }
  syncBrandModeTriggers(pro);
  proShell?.onModeChanged(pro);
  if(previous!==pro && ready){
    if(pro)restoreView();else{inspectorPanel.close();panel.expand(false);}
    const visualTrigger = pro ? $('pro-brand-mode-trigger') : $('brand-mode-trigger');
    if (visualTrigger) motionChange(visualTrigger,'mode');
    choreographModeSwitch(pro);
  }
}
async function setPresentationMode(targetPro) {
  if(modeBusy||!ready)return;
  const previous=professional();
  if(previous===targetPro)return;
  ++presentationEpoch;
  modeBusy=true;
  if(previous)rememberView();
  const apply=value=>{desktopDefaults={...desktopDefaults,professional:value};displayMode(!value);render();peers.refreshControls();};
  apply(targetPro);
  try{
    const {revision}=await request({op:'desktop.presentation'});
    await request({op:'desktop.presentation',revision,professional:targetPro});
    presentationChannel?.postMessage('changed');
  }catch(error){apply(previous);notice($('storage-note'),error.message);}
  finally{modeBusy=false;controls();}
}

{
  const menu = $('brand-mode-menu');
  if (menu) {
    let suppressNextClickFor = null;
    for (const id of brandModeTriggers) {
      const trigger = $(id);
      if (!trigger) continue;
      // Native popover="auto" light-dismisses on pointerdown before click fires.
      // Record if this trigger's own menu was already open on pointerdown so a second click cleanly closes it.
      trigger.addEventListener('pointerdown', () => {
        suppressNextClickFor = (brandMenuAnchor === trigger && menu.matches(':popover-open')) ? trigger : null;
      });
      trigger.onclick = event => {
        if (suppressNextClickFor === trigger) {
          suppressNextClickFor = null;
          closeBrandModeMenu(false);
          return;
        }
        suppressNextClickFor = null;
        toggleBrandModeMenu(trigger, event.detail === 0);
      };
      trigger.addEventListener('keydown', event => {
        if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
        event.preventDefault();
        toggleBrandModeMenu(trigger, true);
      });
    }
    menu.addEventListener('toggle', () => {
      if (!menu.matches(':popover-open')) {
        brandMenuAnchor = null;
        for (const id of brandModeTriggers) $(id)?.setAttribute('aria-expanded', 'false');
      }
    });
    menu.addEventListener('keydown', event => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        if (event.key === 'Escape') event.preventDefault();
        closeBrandModeMenu(true);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const items = [...menu.querySelectorAll('[role^="menuitem"]:not(:disabled)')];
      if (!items.length) return;
      const idx = items.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : idx < 0 ? 0 : (idx + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    });
    for (const opt of menu.querySelectorAll('.brand-mode-option')) {
      opt.onclick = () => {
        const targetPro = opt.dataset.targetMode === 'pro';
        closeBrandModeMenu(false);
        void setPresentationMode(targetPro);
      };
    }
    const aboutBtn = $('brand-mode-about');
    if (aboutBtn) {
      aboutBtn.onclick = () => {
        closeBrandModeMenu(false);
        $('settings-nav')?.querySelector('[data-settings="about"]')?.click();
      };
    }
    window.addEventListener('resize', positionBrandModeMenu, { passive: true });
  }
}
async function syncPresentation(){
  if(!ready || modeBusy || document.hidden)return;
  const pass=++presentationEpoch;
  try{
    const saved=await request({op:'desktop.presentation'});
    const before=professional();if(pass!==presentationEpoch || modeBusy || before===saved.professional)return;
    if(before)rememberView();
    desktopDefaults={...desktopDefaults,professional:saved.professional};displayMode(before);render();peers.refreshControls();
  }catch{/* The current mode remains usable while the Host reconnects. */}
}
if(presentationChannel)presentationChannel.onmessage=syncPresentation;

function glyph(name) {
  const namespace = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(namespace, 'svg');
  const use = document.createElementNS(namespace, 'use');
  icon.setAttribute('class', 'glyph');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#workspace-' + name);
  icon.append(use);
  return icon;
}

function el(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}
function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}
function notice(node, value) {
  setText(node, value);
  node.hidden = !value;
}
function action(label, handler) {
  const node = el('button', 'underlined', label);
  node.type = 'button';
  node.addEventListener('click', handler);
  return node;
}
const replyControls = replyActions({
  $, el, glyph, request,
  copy: text => desktop?.copyReply ? desktop.copyReply(text) : navigator.clipboard.writeText(text),
  readReaction: record => prefs.reactions?.find(item => item.taskId === record.taskId && item.index === record.index)?.value,
  writeReaction(record, value) {
    const { taskId, index } = record;
    const reactions = prefs.reactions ?? [];
    const previous = reactions.find(item => item.taskId === taskId && item.index === index);
    const next = reactions.filter(item => item !== previous);
    if (previous?.value !== value) next.push({ taskId, index, value });
    prefs.reactions = next.slice(-512);
    return persist();
  },
  branch: branchReply,
  handoff:(record,proposal)=>handoff.fromReply(tasks.get(record.taskId),record.index,record.text,proposal),
  canBranch,
});
let branching = false, branchRetry;
function canBranch() {
  return ready && connected && !closing && !prefs.pending && !sending && !choosing && !branching;
}
async function branchReply({ taskId, index }) {
  if (!canBranch()) throw new Error('请等当前操作结束后再创建分支。');
  const threadId = prefs.threadId;
  if (branchRetry?.taskId !== taskId || branchRetry.index !== index) {
    branchRetry = { taskId, index, requestId: crypto.randomUUID() };
  }
  branching = true;
  try {
    const task = await request({ op: 'compose.branch', ...branchRetry });
    if (!validTask(task)) throw new Error('工作台尚未确认这条分支。');
    branchRetry = undefined;
    acceptTask(task);
    render();
    if (prefs.threadId === threadId && !prefs.pending && !sending && !choosing) {
      selectThread(task.compose.threadId);
      $('prompt').focus();
    }
  } finally {
    branching = false;
  }
}
function nativeMessage(error, fallback) {
  if (typeof error?.message !== 'string') return fallback;
  return error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '');
}
function leaf(path) { return path.replace(/[\\/]+$/u, '').split(/[\\/]/u).pop() || path; }
function validTask(task) {
  return typeof task?.id === 'string' && typeof task.compose?.threadId === 'string'
    && typeof task.compose.prompt === 'string' && typeof task.state === 'string';
}
function currentTurns() { return groups.get(prefs.threadId) ?? []; }
function currentSurface() { return currentTurns().at(-1)?.compose.surface ?? (currentTurns().length ? 'agent' : prefs.surface ?? 'agent'); }
function draftId() { return prefs.threadId || (currentSurface() === 'chat' ? '@hippo-chat-draft' : ''); }
function parentTurn(turns) {
  return turns.findLast(turn => turn.compose.native || (turn.state === 'completed' && typeof turn.result?.answer === 'string'));
}
function activeTurn(turns) { return turns.findLast(turn => activeStates.has(turn.state)); }
function currentProject() {
  return spaces.project() || (currentTurns().at(-1)?.compose.project ?? prefs.project);
}
function draftText() {
  return prefs.drafts.find(draft => draft.threadId === draftId())?.text || '';
}
function setDraft(text) {
  prefs.drafts = prefs.drafts.filter(draft => draft.threadId !== draftId());
  if (text) prefs.drafts.push({ threadId: draftId(), text });
}
function draftAdditions() {
  const draft = prefs.additions?.find(row => row.id === draftId());
  return { attachments: draft?.attachments || [], objective: draft?.objective, chatOperation:draft?.chatOperation };
}
function saveAdditions(patch) {
  const draft = { id: draftId(), ...draftAdditions(), ...patch };
  const others = (prefs.additions || []).filter(row => row.id !== draft.id);
  if (draft.attachments.length || draft.objective || draft.chatOperation) others.push(draft);
  prefs.additions = others.slice(-128);
  controls();
  void persist();
}
function restoreInput() {
  const text = prefs.pending?.prompt ?? draftText();
  if ($('prompt').value !== text) $('prompt').value = text;
}
function applyTheme() {
  const theme = prefs.theme || (scheme.matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
  try {
    sessionStorage.setItem('hippo-appearance', prefs.theme || 'system');
    sessionStorage.setItem('hippo-shell-cache', JSON.stringify({ pro: professional(), theme }));
  }
  catch (error) { /* The advanced view can still read the shared settings. */ }
  desktop?.setWindowTheme?.(theme);
  const label = theme === 'dark' ? '切换为浅色主题' : '切换为深色主题';
  $('theme-toggle').setAttribute('aria-label', label);
  $('theme-toggle').title = label;
}
function localValue(key) {
  try { return localStorage.getItem(key); }
  catch (error) { return null; /* Private browser storage can be unavailable. */ }
}
async function restore() {
  let saved = desktop ? await desktop.readPreferences() : null;
  if (!saved) {
    const local = localValue(storageKey);
    if (local) saved = JSON.parse(local);
  }
  if (saved) {
    if (saved.version !== 1 || !Array.isArray(saved.drafts)
      || !saved.drafts.every(d => typeof d?.threadId === 'string' && typeof d.text === 'string')
      || !['modelId', 'project', 'threadId', 'theme'].every(key => typeof saved[key] === 'string')
      || ![saved.pending, saved.retry ?? null].every(item => item === null
        || ['requestId', 'modelId', 'prompt', 'parentId', 'project'].every(key => typeof item?.[key] === 'string'))) {
      throw new Error('已保存的草稿无法读取。');
    }
    prefs = saved;
  }
  const localTheme = localValue('hippo-theme');
  if (localTheme === 'dark' || localTheme === 'light') prefs.theme = localTheme;
  applyTheme();
  restoreInput();
}

// A submission waits for this write before POST, so a new port or a lost reply keeps the same request.
async function persist() {
  const revision = ++saveRevision;
  let localSaved = false;
  try { localStorage.setItem(storageKey, JSON.stringify(prefs)); localSaved = true; }
  catch (error) { /* The desktop copy can still be saved. */ }
  try {
    if (desktop) await desktop.savePreferences(prefs);
    else if (!localSaved) throw new Error('浏览器存储不可用。');
    if (revision === saveRevision) notice($('storage-note'), '');
    return true;
  } catch (error) {
    if (revision === saveRevision) notice($('storage-note'), '未能保存草稿。' + nativeMessage(error, '请检查工作台的数据目录。'));
    return false;
  }
}

class ApiError extends Error {
  constructor(message, code = '', status = 0) { super(message); this.code = code; this.status = status; }
}
async function request(body, signal) {
  if(body?.op==='desktop.save' && Object.hasOwn(body.values||{},'professional')){
    if(!workspacePrefix && Object.keys(body.values).length>1){const saved=await workbenchRequest(body,signal);presentationChannel?.postMessage('changed');return saved;}
    const snapshot=body.presentationRevision || (await workbenchRequest({op:'desktop.presentation'},signal)).revision;
    const global=await workbenchRequest({op:'desktop.presentation',revision:snapshot,professional:body.values.professional},signal);
    presentationChannel?.postMessage('changed');
    const {professional:_mode,...values}=body.values;
    const local=Object.keys(values).length?await workbenchRequest({...body,values},signal):await workbenchRequest({op:'desktop.options'},signal);
    return {...local,presentationRevision:global.revision,options:{...local.options,professional:global.professional}};
  }
  if(workspacePrefix && ['desktop.options','desktop.save','desktop.settings-import'].includes(body?.op)){
    const [local,global]=await Promise.all([workbenchRequest(body,signal),workbenchRequest({op:'desktop.presentation'},signal)]);
    return {...local,presentationRevision:global.revision,options:{...local.options,professional:global.professional}};
  }
  if(body?.op==='desktop.options'){
    const saved=await workbenchRequest(body,signal);
    return {...saved,presentationRevision:saved.options.professional?'pro':'auto'};
  }
  return workbenchRequest(body,signal);
}
async function workbenchRequest(body, signal) {
  const packageChange=body?.op==='native.plugin-change'||body?.op==='native.mcp-catalog-change'&&['install','uninstall'].includes(body.action);
  const timeout = AbortSignal.timeout(packageChange?300000:['compose.submit','task.takeover','task.handback'].includes(body?.op) ? 120000 : body?.op === 'model.list' ? 45000 : 30000);
  let response;
  try {
    response = await fetch(workspacePrefix + (body ? '/api' : '/api/snapshot'), {
      method: body ? 'POST' : 'GET', cache: 'no-store', credentials: 'same-origin', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch (error) { throw new ApiError('工作台连接中断，请重新连接。'); }
  if ([401, 403].includes(response.status)) throw new ApiError('连接凭证已失效，请从启动器重新打开工作台。', 'AUTH', response.status);
  let result;
  try { result = await response.json(); }
  catch (error) { throw new ApiError('工作台返回的内容无法读取。'); }
  if (!response.ok) throw new ApiError(result?.error?.message || '操作失败，请稍后重试。', result?.error?.code, response.status);
  return result;
}

function selectedModel() { return models.find(model => model.id === prefs.modelId); }
function modelSetupMessage(model, task, usdLimit) {
  if(!model?.available || !model.rateFields || task && task.compose?.requestBinding!=='h2')return '';
  const taskLimit=task?task.runtime?.limits?.usd??task.compose?.limits?.usd:usdLimit;
  const limit=Math.min(taskLimit??Infinity,desktopDefaults.usd??Infinity);
  if(!Number.isFinite(limit)&&!model.workspaceCostLimit)return '';
  const price={...model.advertised,...desktopDefaults.prices?.[model.id]};
  const missing=model.rateFields.filter(([key])=>price[key]==null).map(([,label])=>copyFor(label));
  return missing.length?copyFor('已设美元限额，需要计价依据')+' '+missing.join(desktopDefaults.language==='en'?', ':'、'):'';
}
function modelDescription(model) {
  if (!catalogLoaded) return loadingModels ? '正在读取模型…' : '模型列表尚未就绪';
  if (model && !model.available) return model.reason || '这个模型暂不可用';
  if (!model) {
    if (prefs.modelId) return '上次选择的模型不在当前列表中，请重新获取或另选模型。';
    if (models.some(item => item.available)) return '请选择可用模型';
    return models.find(item => item.reason)?.reason || '暂无可用的对话模型';
  }
  // The full catalog detail stays on the option. The writing surface only needs provider and cost.
  const provider = (model.detail || '').split(/\s+·\s+/u)[0].replace(/\s+API 模型列表$/u, '');
  return [provider, model.kind === 'local' ? '本机服务' : model.kind === 'native' ? 'DSH 适配器' : '云端 · 可能产生费用',
    model.capabilities?.tools==='unavailable'?copyFor('仅文本讨论，查阅工具不可用'):''].filter(Boolean).join(' · ');
}
function modelOptions() {
  const select = $('model');
  const options = document.createDocumentFragment();
  if (!prefs.modelId || !selectedModel()) {
    const label = prefs.modelId ? '上次选择的模型暂不可用' : models.length ? '选择模型' : '暂无可用模型';
    const placeholder = new Option(label, prefs.modelId);
    placeholder.disabled = true;
    options.append(placeholder);
  }
  for (const [kind, title] of [['local', '本机模型'], ['native','DSH 模型'], ['cloud', '云端模型']]) {
    const group = el('optgroup');
    group.label = title;
    for (const model of models.filter(item => item.kind === kind)) {
      const reason = model.reason || '当前不可用';
      const option = new Option(model.available ? model.label : model.label + ' · ' + reason, model.id);
      option.disabled = !model.available;
      option.title = model.available ? model.detail || model.label : reason;
      group.append(option);
    }
    if (group.children.length) options.append(group);
  }
  select.replaceChildren(options);
  select.value = prefs.modelId;
}
async function loadModels(refreshCloud = false,refreshNative = false) {
  if (loadingModels || (refreshCloud && (prefs.pending || sending || activeTurn(currentTurns())))) return;
  loadingModels = true;
  catalogNote = refreshCloud ? '正在获取账户可用的云端模型…' : '';
  controls();
  try {
    const catalog = await request({ op: 'model.list', refreshCloud,refreshNative });
    if (!Array.isArray(catalog?.models)) throw new Error('模型列表暂时无法读取。');
    models = catalog.models.filter(model => typeof model?.id === 'string' && typeof model.label === 'string');
    if (document.activeElement !== $('local-origin')) $('local-origin').value = catalog.localOrigin || '';
    cloudOffered = catalog.cloudConfigured === true;
    if (!prefs.modelId && models.some(model => model.available && model.id === catalog.defaultId)) {
      prefs.modelId = catalog.defaultId;
      void persist();
    }
    catalogNote = typeof catalog.note === 'string' ? catalog.note : '';
    catalogLoaded = true;
    reasoning.reset();
    modelOptions();
  } catch (error) { catalogNote = error.message || '读取模型失败，请刷新模型。'; }
  finally { loadingModels = false; controls(); peers.refreshControls(); }
}

function controls() {
  const turns = currentTurns();
  const active = activeTurn(turns);
  const locked = Boolean(prefs.pending || sending);
  const model = selectedModel();
  const project = currentProject();
  const steering = active?.compose.native && active.state !== 'cancelling';
  const fixedEffort = prefs.pending?.reasoningEffort !== undefined
    ? prefs.pending.reasoningEffort : active?.compose.reasoningEffort;
  const effortReady = reasoning.render(
    $('effort-tool'), $('reasoning-effort'), model, fixedEffort, locked || Boolean(active) || loadingModels,
  );
  const draft = draftAdditions();
  const chat = currentSurface() === 'chat';
  document.body.classList.toggle('hippo-chat',chat);
  setText($('new-thread-label'),chat?'新对话':'新建任务');
  const modeDisabled = !ready || !connected || modeBusy;
  for (const id of brandModeTriggers) {
    const trigger = $(id);
    if (trigger) trigger.disabled = modeDisabled;
  }
  $('surface-chat').setAttribute('aria-pressed',String(chat));
  $('surface-agent').setAttribute('aria-pressed',String(!chat));
  $('surface-chat').disabled = $('surface-agent').disabled = !ready || locked || choosing;
  $('chat-artifacts').hidden=!chat;
  $('chat-artifacts').disabled=!ready || !connected || closing;
  const unsupportedImage=chat && model?.capabilities?.images===false && draft.attachments.some(a=>a.kind==='image');
  notice($('model-chat-capability'),chat && model?.capabilities?.tools==='unavailable'?'仅文本讨论，查阅工具不可用':'');
  $('chat-controls').hidden=!unsupportedImage;
  notice($('chat-capability'),unsupportedImage?'所选模型不支持图片，请移除图片或选择支持图片的模型':'');
  const parent=parentTurn(turns);
  const usd=$('usd-budget');
  const setup = loadingModels ? '' : modelSetupMessage(model,parent,
    !prefs.threadId&&usd.value!==''&&usd.validity.valid?usd.valueAsNumber:undefined);
  $('model-setup').hidden=!setup;
  setText($('model-setup-status'),setup);
  const canSend = ready && connected && !closing && !locked && (!active || steering)
    && !loadingModels && !choosing && !permissionBusy && model?.available && effortReady;
  $('prompt').disabled = !ready;
  $('prompt').readOnly = locked;
  $('model').disabled = !ready || !models.length || locked || Boolean(active) || loadingModels;
  $('folder').disabled = !ready || locked || choosing || turns.length > 0;
  const folder = $('folder'), folderLabel = $('folder-label');
  folder.title = turns.length
    ? (project || copyFor('临时工作区')) + ' · ' + copyFor('更换文件夹请新建对话') : project || '选择项目文件夹';
  folderLabel.translate = !project;
  setText(folderLabel, project ? leaf(project) : turns.length ? '临时工作区' : '选择文件夹');
  $('clear-folder').hidden = Boolean(spaces.project()) || !project || turns.length > 0;
  $('clear-folder').disabled = locked || choosing;
  notice($('project-info'), project ? '项目文件夹　' + project : '');
  $('send').disabled = !canSend || Boolean(setup) || unsupportedImage || !($('prompt').value.trim() || draft.attachments.length || draft.objective);
  setText($('send-label'), sending ? '发送中' : steering ? '补充要求' : '发送');
  $('new-thread').disabled = !ready || locked || choosing || !prefs.threadId;
  for (const button of document.querySelectorAll('#history button, #projects button')) button.disabled = locked || choosing;
  setText($('model-info'), modelDescription(model));
  $('model-info').hidden = !prefs.modelId || Boolean(model?.available || loadingModels || catalogNote);
  $('model').title = modelDescription(model);
  const connectionLocked = !ready || !connected || closing || savingOrigin || loadingModels || locked || Boolean(active);
  $('save-origin').disabled = $('native-models').disabled = $('cloud-models').disabled = connectionLocked;
  $('refresh-models').hidden = catalogLoaded && models.some(m => m.available) && !catalogNote;
  $('refresh-models').disabled = connectionLocked;
  $('cloud-models').hidden = !cloudOffered;
  $('request-budget').disabled = $('usd-budget').disabled = Boolean(turns.length);
  notice($('catalog-note'), catalogNote);
  const noParent = turns.length > 0 && !active && !parentTurn(turns);
  const fallback = active && !steering ? '请等当前操作结束后继续。' : noParent ? '再次发送会开始新对话。' : '';
  notice($('form-note'), formNote || fallback);
  $('recovery').hidden = !prefs.pending || sending;
  $('resume-send').disabled = !connected || closing || sending || !ready;
  updateConnectionStatus();
  composerControls.render();
  workTools.syncReferences();
  syncProShell();
}

function updateConnectionStatus() {
  const connecting = restored && !connected && !connectionNote;
  const status = connectionNote || (connecting ? '正在连接工作区…' : '');
  const notice = $('connection');
  notice.hidden = !status;
  notice.toggleAttribute('data-connecting', connecting);
  $('reconnect').hidden = !connectionNote || closing;
  setText($('connection-text'), status);
  loadingWave(connecting && lastSnapshotSeq < 0 && peers.visible());
}

function acceptTask(task) {
  if (!validTask(task)) return;
  const old = tasks.get(task.id);
  if (Number.isSafeInteger(old?.revision) && Number.isSafeInteger(task.revision) && old.revision >= task.revision) return;
  if (old && (old.updatedAt > task.updatedAt
    || (!task.compose.native && !activeStates.has(old.state) && activeStates.has(task.state))
    || (task.compose.native && old.messages.length > task.messages.length)
    || (old.result?.applied && !task.result?.applied))) return;
  tasks.set(task.id, task);
  workspaceTasks.set(task.id,task);
}
function regroup() {
  groups = new Map();
  for (const task of tasks.values()) {
    const id = task.compose.threadId;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(task);
  }
  for (const turns of groups.values()) turns.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
function timeLabel(stamp, withDay = false) {
  const date = new Date(stamp);
  if (Number.isNaN(date.getTime())) return '';
  if (withDay && date.toDateString() !== new Date().toDateString()) return dateFormats.get(document.documentElement.lang).format(date);
  return timeFormat.format(date);
}

// Reuse the DOM on each snapshot, preserving focus, text selection and expanded files.
function reconcile(container, items, keyFor, create, update) {
  const existing = new Map(Array.from(container.children, node => [node.dataset.key, node]));
  items.forEach((item, index) => {
    const key = keyFor(item);
    const node = existing.get(key) ?? create(item);
    existing.delete(key);
    node.dataset.key = key;
    update(node, item);
    if (container.children[index] !== node) container.insertBefore(node, container.children[index] ?? null);
  });
  for (const node of existing.values()) node.remove();
}
function historyRow() {
  const row = el('li');
  const button = el('button');
  button.type = 'button';
  button.translate = false;
  button.append(glyph('session'), el('span', 'history-title'), el('span', 'history-meta visually-hidden'));
  button.addEventListener('click', () => selectThread(row.dataset.key, button.dataset.taskState === 'approval' || button.dataset.taskState === 'decision'));
  row.append(button);
  return row;
}
function fillHistory(row, [id, turns]) {
  const button = row.firstChild;
  const title = turns[0].title || turns[0].compose.prompt.trim().split(/\r?\n/u)[0];
  const last = turns.at(-1);
  const status = taskStatusKey(last);
  button.dataset.taskState = status;
  button.title = [title, ['approval', 'decision'].includes(status) ? t(status) : ''].filter(Boolean).join(' · ');
  button.setAttribute('aria-current', String(id === prefs.threadId));
  setText(button.querySelector('.history-title'), title);
  const count = turns.reduce((total, task) => total + (task.compose.native ? task.messages.filter(m => m.from === 'user').length : 1), 0);
  const state = last.stage === 'branch-ready' ? 'branch-ready' : last.state;
  const summary = [timeLabel(last.updatedAt, true), t(count === 1 ? 'chatMessageOne' : 'chatMessageCount', { count }), status==='budgetPaused'?t(status):state === 'completed' ? '' : copyFor(stateLabels[state])];
  setText(button.querySelector('.history-meta'), summary.filter(Boolean).join(' · '));
}

function projectRow() {
  const row = el('li');
  const button = el('button');
  button.type = 'button';
  button.translate = false;
  button.append(glyph('folder'), el('span', 'history-title'));
  button.addEventListener('click', () => selectThread(button.dataset.thread));
  row.append(button);
  return row;
}

function fillProjectRow(row, [path, entries]) {
  const button = row.firstElementChild;
  button.dataset.thread = entries[0][0];
  button.title = path;
  button.classList.toggle('current-project', currentProject() === path);
  setText(button.querySelector('.history-title'), leaf(path));
}

function renderLocation(turns) {
  const first = turns[0], latest = turns.at(-1), project = currentProject();
  const contextProject = $('context-project');
  contextProject.hidden = !project;
  const canPickFolder = !$('folder').disabled && !spaces.project();
  contextProject.dataset.clickable = String(canPickFolder);
  contextProject.title = canPickFolder
    ? (project + ' · ' + copyFor('点击切换项目文件夹'))
    : project;
  $('context-project-name').translate = false;
  setText($('context-project-name'), leaf(project));
  $('context-label').translate = !first?.title;
  setText($('context-label'), first?.title || '新对话');
  $('context-label').title = first?.title || '';
  const kind = taskStatusKey(latest);
  $('context-status').hidden = !kind;
  $('context-status').dataset.state = kind || '';
  setText($('context-state'), kind ? t(kind) : '');
  const day = first ? new Date(first.createdAt) : null;
  notice($('thread-date'), day && Number.isFinite(day.getTime()) ? dateFormats.get(document.documentElement.lang).format(day) : '');
}

function formatUsagePercent(part, total) {
  const percent = Math.min(100, 100 * part / total);
  if (percent > 0 && percent < 1) return '<1%';
  if (percent > 99 && percent < 100) {
    return percent >= 99.95 ? '>99.9%' : percent.toFixed(1).replace(/\.0$/u, '') + '%';
  }
  return Math.round(percent) + '%';
}
function renderWorkspaceMetrics(task) {
  const bar = $('workspace-metrics');
  if (!bar) return;
  bar.hidden = !task?.compose?.native;
  if (bar.hidden) return;
  const manualContext=desktopDefaults.prices?.[task.compose.modelId]?.context;
  const { speed, cache, context } = workspaceMetrics(task, manualContext);
  setText($('usage-speed'), speed
    ? (speed.decoded ? '' : '≈') + speed.tokensPerSecond.toLocaleString(undefined, { maximumFractionDigits: speed.tokensPerSecond < 10 ? 1 : 0 }) + ' tok/s'
    : '—');
  const speedReading = $('usage-speed-reading');
  const basis = !speed ? 'pending' : speed.decoded ? 'decode' : 'request';
  if (speedReading.dataset.basis !== basis) {
    speedReading.dataset.basis = basis;
    speedReading.title = {
      pending: '等待模型报告输出用量',
      decode: '按流式解码时间计算的平均输出速度',
      request: '按整次请求耗时计算的平均输出速度，含等待',
    }[basis];
  }
  setText($('usage-cache'), cache ? formatUsagePercent(cache.hits, cache.input) : '—');
  setText($('usage-context'), context ? formatUsagePercent(context.used, context.limit) : '—');
  const fill = $('usage-ring-fill');
  const arc = context ? Math.min(100, 100 * context.used / context.limit) : 0;
  const dash = arc + ' 100';
  if (fill.getAttribute('stroke-dasharray') !== dash) fill.setAttribute('stroke-dasharray', dash);
}

// The response supplies only text. A project link can invoke an existing Inspector file action.
function renderAnswer(container, source, files) {
  const content = renderMarkdownFragment(source, { files, createFileAction: action });
  const selection=document.getSelection();
  let restoreSelection;
  if(selection&&!selection.isCollapsed&&(container.contains(selection.anchorNode)||container.contains(selection.focusNode))){
    const previousText=container.textContent;
    function endpoint(node,offset){
      if(!container.contains(node))return ()=>node.isConnected?{node,offset}:null;
      const range=document.createRange();
      range.selectNodeContents(container);range.setEnd(node,offset);
      const index=range.toString().length;
      return ()=>{
        // A stream can append to the selected paragraph or regroup its Markdown nodes.
        if(container.textContent.slice(0,index)!==previousText.slice(0,index))return null;
        const walker=document.createTreeWalker(container,NodeFilter.SHOW_TEXT);
        let remaining=index,part;
        while((part=walker.nextNode())){
          if(remaining<=part.length)return {node:part,offset:remaining};
          remaining-=part.length;
        }
        return null;
      };
    }
    const anchor=endpoint(selection.anchorNode,selection.anchorOffset),focus=endpoint(selection.focusNode,selection.focusOffset);
    restoreSelection=()=>{
      const start=anchor(),end=focus();
      if(start&&end)selection.setBaseAndExtent(start.node,start.offset,end.node,end.offset);
    };
  }
  container.replaceChildren(content);
  restoreSelection?.();
}

const turnViews = new WeakMap();
const workingActions = new Set();
const turnMessages = new Map();
const deliveryChecks = new WeakMap();
const deliveryVisibility = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting || !target.isConnected || !connected) continue;
    deliveryVisibility.unobserve(target);
    const check = deliveryChecks.get(target);
    if (!check || check.started) continue;
    check.started = true;
    void request({ op: 'task.inspect', taskId: check.taskId, view: 'diff', job: check.job }).then(
      value => {
        if (deliveryChecks.get(target) === check && typeof value.text === 'string') {
          check.button.hidden = !value.text.startsWith('diff --git ');
        }
      },
      error => {
        if (!error.status || error.status >= 500) check.started = false;
      },
    );
  }
}, { root: nav.desk });
const showDelegations=delegationCards($('delegation-cards'),request,(space,task)=>spaces.openTask(space,task));
const panel = taskPanel({ $, el, request, accept: acceptTask, refresh: () => { render(); kickMonitor(); },
  professional:()=>desktopDefaults.professional===true,
  feedback: (id, message) => turnMessages.set(id, message) });
function composerState() {
  const task = currentTurns().at(-1);
  return {
    id: prefs.threadId, task, chat:currentSurface()==='chat', project: currentProject(), draft: draftAdditions(), native: !task || task.compose.native === true,
    permission: task ? task.runtime?.permissionPreset ?? task.compose.permissionPreset ?? task.compose.defaultPermissionPreset : initialPermission,
    permissionBusy: permissionBusy || Boolean(currentSurface()==='chat' || task?.compose.handoffReadOnly || workspacePrefix || task?.compose.peerId || task?.compose.strategy || activeTurn(currentTurns())),
    plan: panel.plan(), modeBusy: panel.modeBusy(), professional: desktopDefaults.professional===true,
    locked: !ready || !connected || closing || Boolean(prefs.pending || sending || choosing),
  };
}
function settingsContext() {
  const state = composerState();
  const member = peers.visible() && peers.selectedPeer();
  if (!peers.visible()) return { ...state, workspace: Boolean(workspacePrefix) };
  const task = member?.taskId ? tasks.get(member.taskId) : undefined;
  return { ...state, task, id: member?.id, member, project: member?.project ?? spaces.project(), permission: undefined,
    workspace: Boolean(workspacePrefix), governed: true, permissionBusy: true };
}
async function choosePermission(id, preset) {
  const state = composerState();
  if (id !== state.id || state.locked || state.permissionBusy || !state.native) throw new Error('此对话暂不可切换权限');
  if (!id) { initialPermission = preset; controls(); return; }
  const task = state.task;
  permissionBusy = true;
  controls();
  try { acceptTask(await request({ op: 'compose.permission', taskId: task.id, revision: task.revision, preset, requestId: crypto.randomUUID() })); }
  finally { permissionBusy = false; render(); kickMonitor(); }
}
const composerControls = composerMenu({
  $, el, glyph, desktop, attachmentEndpoint: workspacePrefix + '/api/attachments', request,
  state: composerState,
  saveDraft: saveAdditions,
  choosePermission,
  setPlan: plan => panel.setPlan(plan),
  selectProject: chooseProject,
  browseProject: () => inspectorPanel.open('files'),
  references: () => nav.openReferences(), capabilities:()=>workTools.capabilities(),
  managePlugins: () => settings?.open('plugins'),
  usePlugin(name) {
    const prompt = $('prompt');
    const line = '请使用已启用的插件 ' + name + '。\n';
    if (prompt.value.length + line.length > prompt.maxLength) throw new Error('草稿空间不足');
    prompt.value = line + prompt.value;
    prompt.dispatchEvent(new Event('input'));
    prompt.focus();
  },
  feedback(message) { formNote = message; controls(); },
});
const handoff = chatHandoff({$,el,request,desktop,prefs:()=>prefs,persist,renderMarkdown:renderAnswer,
  artifactsChanged:()=>workTools.refreshArtifactCards(),attachmentEndpoint:workspacePrefix+'/api/attachments',
  context:()=>({chat:currentSurface()==='chat',origin:currentSurface()==='chat'?currentTurns().at(-1)?.id:'',
    models,modelId:prefs.modelId,effort:$('reasoning-effort').value,efforts:desktopDefaults.reasoningEfforts,
    project:currentProject(),seq:lastSnapshotSeq,enabled:ready&&connected&&!closing}),
  async openOrigin(id){
    if(!tasks.has(id))await refreshPeerSnapshot();
    const task=tasks.get(id);
    if(!task)throw Error(copyFor('未找到来源对话'));
    selectThread(task.compose.threadId);
  },
  async openTask(receipt,output) {
    if(receipt.target!==spaces.id()) {await spaces.openTask(receipt.target,receipt.taskId,output?.name);return;}
    if(!tasks.has(receipt.taskId))await refreshPeerSnapshot();
    const task=tasks.get(receipt.taskId);
    if(!task)throw Error(copyFor('未找到关联任务'));
    if($('chat-handoff').open)$('chat-handoff').close();
    selectThread(task.compose.threadId);
    if(output)inspectorPanel.file(task,output.name);
    else jumpToLandmark({taskId:task.id,result:true},true);
  }});
function currentLayoutState() {
  return {
    pane: !$('team-panel').hidden ? 'team' : inspectorPanel.view().pane,
    tab: inspectorPanel.view().tab,
    width: nav.preferredWidth(),
    sidebar: document.body.classList.contains('sidebar-toggled'),
    expanded: nav.expanded(),
  };
}
function applyWorkbenchLayout(l) {
  if (!professional()) return;
  const use = l.version === undefined || l.version === 1 ? l : { pane: 'none' };
  panel.expand(use.pane === 'team');
  inspectorPanel.restore({ ...use, pane: use.pane === 'inspect' ? 'inspect' : 'none' });
  nav.resize(use.width);
  nav.expand(use.expanded);
  document.body.classList.toggle('sidebar-toggled', use.sidebar === true);
  rememberView();
}
const workTools=workspaceTools({$,el,sheet,request,professional,spaces,inspector:inspectorPanel,
  context:()=>({...settingsContext(),ready:connected && lastSnapshotSeq>=0}),preferences:()=>prefs,save:persist,
  tasks:()=>workspaceTasks,groups:()=>groups,models:()=>models,viewThread:selectThread,accept:acceptTask,refresh:()=>{render();kickMonitor();},
  viewTask(id,interaction){
    const task=tasks.get(id);if(!task){if(workspaceTasks.has(id))location.assign(verificationUrl(id));return;}
    selectThread(task.compose.threadId,true);
    if(interaction)jumpToLandmark({taskId:id,interaction},true);
  },
  layout:currentLayoutState,
  applyLayout:applyWorkbenchLayout,
  insert(token){
    const prompt=$('prompt');if(prompt.disabled||prompt.readOnly)throw Error(copyFor('输入框暂不可编辑'));
    const start=prompt.selectionStart,end=prompt.selectionEnd,extra=(start&&!/\s$/u.test(prompt.value.slice(0,start))?' ':'')+token+' ';
    if(prompt.value.length-end+start+extra.length>prompt.maxLength)throw Error(copyFor('草稿空间不足'));
    prompt.setRangeText(extra,start,end,'end');prompt.dispatchEvent(new Event('input'));prompt.focus();
  },
  makeDraft(text){
    if(prefs.pending||sending||choosing)throw Error(copyFor('输入框暂不可编辑'));
    if(currentSurface()!=='chat'){$('surface-chat').click();}
    const p=$('prompt');if(p.value.length+text.length+1>p.maxLength)throw Error(copyFor('草稿空间不足'));
    p.value=(p.value?p.value+'\n':'')+text;p.dispatchEvent(new Event('input'));p.focus();
  },
});
proShell = initProShell({
  $, el, request, professional, workTools, inspectorPanel, nav,
  applyLayout: applyWorkbenchLayout, currentLayout: currentLayoutState,
  preferences: () => prefs, save: persist,
});
function syncProShell() {
  const turns = currentTurns();
  const task = turns.at(-1);
  const wsSelect = $('peer-workspace-select');
  const workspaceName = wsSelect?.selectedOptions?.[0]?.textContent || '';
  proShell?.sync({
    task,
    project: currentProject(),
    modelLabel: $('composer-model-name')?.textContent || '',
    effortLabel: !$('composer-effort-name')?.hidden ? $('composer-effort-name')?.textContent || '' : '',
    surface: currentSurface(),
    connected,
    permissionLabel: $('permission-label')?.textContent || '',
    attentionCount: Number($('attention-count')?.textContent) || 0,
    hasThread: turns.length > 0,
    workspaceName: workspaceName && workspaceName !== '正在读取…' ? workspaceName : '',
  });
}
$('prompt').addEventListener('hippo-reference',()=>nav.openReferences());
$('prompt').addEventListener('keydown',event=>{
  const p=event.currentTarget;
  if(event.key==='@'&&!event.isComposing&&!p.readOnly && (p.selectionStart===0 || /\s/u.test(p.value[p.selectionStart-1]))){
    event.preventDefault();nav.openReferences();
  }
});
function createProjectView(task) {
  const article = el('article', 'turn');
  const timeline = el('div', 'project-messages');
  const status = el('p', 'output-note');
  status.setAttribute('role', 'status');
  const actions = el('div', 'result-tools');
  const stop = action(task.compose.surface==='chat'?'停止当前回复':'停止', () => taskAction(task.id, 'cancel'));
  const open = action(desktop ? '打开工作文件夹' : '查看工作路径', () => taskAction(task.id, 'open'));
  const confirm = action('确认验收', () => taskAction(task.id, 'confirm'));
  const continueTask = action('恢复原任务', () => taskAction(task.id,'resume'));
  const takeover=action('接管任务',()=>workTools.takeover(tasks.get(task.id)));
  const resume = action('继续生成', () => {
    if(parentTurn(currentTurns())?.id!==task.id)return;
    const prompt=$('prompt');
    const draft=draftAdditions();
    if(prompt.value.trim()||draft.attachments.length||draft.objective){prompt.focus();return;}
    prompt.value='请从上一条回复中断的地方接着完成。';
    prompt.dispatchEvent(new Event('input'));
    prompt.focus();
    void send();
  });
  const merge = action('审阅合入', () => taskAction(task.id, 'merge'));
  const feedback = el('p', 'action-feedback');
  const files = el('ul', 'delivery-files');
  const delivery = el('section', 'delivery');
  const deliveryState = el('small', 'delivery-state');
  const deliveryHead = el('header', 'delivery-head');
  deliveryHead.append(el('h2', '', '任务成果'), deliveryState);
  delivery.append(deliveryHead, files);
  actions.append(stop, takeover, open, resume, continueTask, confirm, merge);
  const artifacts=el('section','inline-artifacts');artifacts.hidden=true;
  article.append(timeline, status, delivery, artifacts, actions, feedback);
  turnViews.set(article, { timeline, status, delivery, deliveryState, files, stop, takeover, open, resume, continueTask, confirm, merge, feedback,artifacts });
  return article;
}
function fillProjectView(article, task) {
  const v = turnViews.get(article);
  const { paths, checked, command } = projectDeliveries(task);
  const files=new Map(paths.map(j=>[j.path.replace(/\\/gu, '/'),()=>{
    try {inspectorPanel.file(task,j.path);}
    catch(e){notice(v.feedback,nativeMessage(e,'无法定位交付文件。'));}
  }]));
  const linkSignature = JSON.stringify([...files.keys()]);
  const seen=chatMessages(task,messageLimit);
  const followups = new Set(seen.filter((m, i) => m.from === 'user' && seen[i - 1]?.from === 'user').map(m => m.key));
  reconcile(v.timeline, seen, m => m.key, m => {
    const row = el('div', 'entry ' + m.from);
    row.dataset.messageIndex = m.key;
    const byline = el('div', 'byline');
    const avatar = el('span', 'author-avatar');
    if (m.from === 'user') avatar.append(glyph('user'));
    else {
      const mark = el('img');
      mark.src = '/hippo-mark.svg';
      mark.alt = '';
      avatar.append(mark);
    }
    const author = el('span', 'author-label');
    author.append(el('span', 'author-name'), el('time'));
    byline.append(avatar, author);
    row.append(byline, el('div', m.from === 'user' ? 'user-message message-body' : 'answer message-body'));
    if (m.from === 'assistant') row.append(replyControls.create());
    return row;
  }, (row, m) => {
    const [byline, body, replyTools] = row.children;
    const isUser = m.from === 'user';
    const deliveryPending=m.delivery==='pending'||m.delivery==='interrupted';
    const followup = followups.has(m.key) && m.delivery !== 'pending' && m.delivery !== 'interrupted';
    row.classList.toggle('continuation', followup);
    byline.classList.toggle('visually-hidden', isUser&&!deliveryPending);
    setText(byline.querySelector('.author-name'), isUser ? '你' : 'Hippo');
    if (!isUser) byline.title = m.modelLabel || '';
    const time = byline.querySelector('time');
    time.dateTime = m.time;
    const delivery = m.delivery === 'pending' ? ' · 待送达' : m.delivery === 'interrupted' ? ' · 未送达' : '';
    setText(time, timeLabel(m.time) + delivery);
    if (isUser) {
      const signature = JSON.stringify([m.text, m.attachments]);
      if (body.dataset.rendered !== signature) {
        body.dataset.rendered = signature;
        body.replaceChildren(document.createTextNode(m.text));
        if (m.attachments?.length) {
          const refs = el('div', 'message-attachments');
          for (const asset of m.attachments) {
            const badge = el('span', 'composer-chip');
            badge.append(glyph(asset.kind === 'folder' ? 'folder' : asset.kind === 'image' ? 'window' : 'file'),
              el('span', 'composer-chip-text', asset.name === 'Sketch.png' ? '草图' : asset.name));
            badge.title = asset.name;
            refs.append(badge);
          }
          body.append(refs);
        }
      }
    }
    else {
      row.toggleAttribute('data-streaming',m.streaming===true);
      body.setAttribute('aria-busy',String(m.streaming===true));
      if (body.dataset.rendered !== m.text || body.dataset.links !== linkSignature) {
        renderAnswer(body, m.text, files);
        body.dataset.rendered = m.text;
        body.dataset.links = linkSignature;
      }
      replyControls.update(replyTools, { taskId: task.id, index: Number(m.key), text: m.text, chat:task.compose.surface==='chat',
        allowBranch: task.compose.surface!=='chat' && !task.compose.peerId && Boolean(task.messages[Number(m.key)]?.window) });
      if(m.streaming===true)replyTools.hidden=true;
    }
  });
  const active = activeStates.has(task.state);
  const waiting=task.runtime?.interactions?.length;
  const conflict=task.runtime?.workers?.find(w=>w.status==='returned' && !w.merged && w.files?.length && w.goal===task.runtime.goal);
  const held=task.runtime?.takeover?.phase==='held',draining=task.runtime?.takeover?.phase==='stopping';
  const live=seen.some(m=>m.streaming===true);
  const runningJob=active && task.runtime?.jobs?.findLast(job=>job.status==='running');
  const statusText=held?'你已接管此任务':draining?'正在等待安全边界':task.error || (waiting?'等待你的决定':task.state==='cancelling'?'正在停止':
    live?'正在回复':runningJob?.label || (task.stage==='paused'?'已暂停':conflict?'协作者草稿待核对':task.state==='completed'||task.stage==='branch-ready'?'':stateLabels[task.state])) || '';
  if(v.status.textContent!==statusText){notice(v.status,statusText);motionChange(v.status,'state');}
  v.takeover.hidden=task.compose.surface==='chat'||(!held && !active);
  setText(v.takeover,held?'交还给 Agent':'接管任务');
  v.takeover.disabled=!connected || closing || draining || task.state==='cancelling';
  workTools.inlineArtifacts(v.artifacts,task);
  if(conflict && $('team-panel').hidden){let review=v.actionsReview;if(!review){review=action('查看协作者草稿',()=>$('team-view').click());v.status.after(review);v.actionsReview=review;}review.hidden=false;}
  else if(v.actionsReview)v.actionsReview.hidden=true;
  v.status.classList.toggle('progress', active && !waiting && task.stage!=='paused');
  v.stop.hidden = !active;
  v.stop.disabled = !connected || task.state === 'cancelling' || workingActions.has('cancel:' + task.id);
  v.resume.hidden = task.stage!=='reply-truncated';
  v.continueTask.hidden = task.stage!=='budget-paused' || task.runtime?.loop?.resumable!==true;
  v.continueTask.disabled = !connected || closing || active || workingActions.has('resume:'+task.id);
  v.resume.disabled = !connected || active || Boolean(prefs.pending || sending) || parentTurn(currentTurns())?.id!==task.id;
  v.confirm.hidden = task.compose.surface==='chat' || !awaitsDeliveryReview(task) || Boolean(waiting);
  v.confirm.disabled = !connected || workingActions.has('confirm:' + task.id);
  v.merge.hidden = task.state !== 'completed' || !task.compose.strategy || !paths.length || Boolean(task.compose.peerId);
  v.merge.disabled = !connected || workingActions.has('merge:' + task.id);
  const latestCommand = checked ?? command;
  const written = task.state === 'completed' ? [...new Map(paths.map(job => [job.path, job])).values()] : [];
  const names = new Map();
  for (const job of written) {
    const name = leaf(job.path).toLowerCase();
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  const deliverables = written.map(job => {
    const path = job.path.replace(/\\/gu, '/'), name = leaf(path);
    const parent = path.slice(0, path.lastIndexOf('/') + 1);
    return {
      key: 'file:' + job.path, glyph: 'file', name, job: job.id, path,
      detail: names.get(name.toLowerCase()) > 1 ? parent || '项目根目录' : '',
      label: '查看文件', open: files.get(path),
    };
  });
  if (task.state === 'completed' && latestCommand) deliverables.push({
    key: 'output:' + latestCommand.id, glyph: checked ? 'check' : 'window',
    name: checked ? '检查已通过' : '运行输出', detail: latestCommand.label,
    label: checked ? t('viewVerification') : '查看输出', open: () => inspectorPanel.output(task, latestCommand.id),
  });
  if (receiptSummary(task).hasReceipts) deliverables.push({
    key: 'receipts', glyph: 'check', name: '独立验收', label: t('viewVerification'),
    open: () => location.assign(verificationUrl(task.id)),
  });
  reconcile(v.files, deliverables, item => item.key, item => {
    const row = el('li', 'delivery-row');
    const icon = el('span', 'delivery-icon');
    icon.append(glyph(item.glyph));
    const labels = el('span', 'delivery-info');
    labels.append(el('span', 'delivery-title'), el('span', 'delivery-detail'));
    const actions = el('div', 'delivery-actions');
    const open = el('button', 'delivery-action');
    const diff = el('button', 'delivery-action', '查看差异');
    open.type = diff.type = 'button';
    diff.hidden = true;
    actions.append(open, diff);
    row.append(icon, labels, actions);
    return row;
  }, (row, item) => {
    const [, labels, actions] = row.children;
    const [title, detail] = labels.children;
    const [open, diff] = actions.children;
    setText(title, item.name);
    title.toggleAttribute('data-file', Boolean(item.path));
    title.title = item.path ?? '';
    notice(detail, item.detail);
    setText(open, item.label);
    open.disabled = diff.disabled = !connected;
    open.onclick = item.open;
    if (item.job) {
      diff.onclick = () => inspectorPanel.diff(task, item.job);
      if (deliveryChecks.get(row)?.job !== item.job) {
        diff.hidden = true;
        deliveryChecks.set(row, { taskId: task.id, job: item.job, button: diff, started: false });
      }
      if (connected && !deliveryChecks.get(row).started) deliveryVisibility.observe(row);
    }
  });
  v.delivery.hidden = !deliverables.length;
  const status = taskStatusKey(task);
  setText(v.deliveryState, t(status));
  v.open.hidden = task.compose.surface==='chat' || !task.childId || (status === 'replied' && !task.compose.project);
  v.open.disabled = !connected || workingActions.has('open:' + task.id);
  notice(v.feedback, turnMessages.get(task.id) || '');
}
function verificationUrl(id) {
  return `${workspacePrefix}/advanced#verification=${encodeURIComponent(id)}`;
}
function createTurn(task) {
  if (task.compose.native) return createProjectView(task);
  const article = el('article', 'turn');
  function entry(kind, label) {
    const row = el('div', 'entry ' + kind);
    const byline = el('div', 'byline');
    const name = el('strong', '', label);
    const time = el('time');
    const body = el('div', 'message-body');
    byline.append(name, time);
    row.append(byline, body);
    article.append(row);
    return { body, name, time };
  }
  const user = entry('user', '你');
  user.body.classList.add('user-message');
  const assistant = entry('assistant', '助手');
  user.body.parentElement.dataset.messageIndex = '0';
  assistant.body.parentElement.dataset.messageIndex = '1';
  const answer = el('div', 'answer');
  const replyTools = replyControls.create();
  const status = el('p', 'output-note');
  status.setAttribute('role', 'status');
  const details = el('details', 'file-details');
  const summary = el('summary');
  const files = el('ul', 'file-list');
  const delivery = el('p', 'file-path');
  details.append(summary, files, delivery);
  const actions = el('div', 'result-tools');
  const stop = action('停止', () => taskAction(task.id, 'cancel'));
  const apply = action('应用到项目', () => taskAction(task.id, 'apply'));
  const open = action(desktop ? '打开结果文件夹' : '查看结果路径', () => taskAction(task.id, 'open'));
  const verification = el('a', 'delivery-action', t('viewVerification'));
  verification.href = verificationUrl(task.id);
  actions.append(stop, apply, open, verification);
  const feedback = el('p', 'action-feedback');
  feedback.setAttribute('role', 'status');
  assistant.body.append(answer, replyTools, status, details, actions, feedback);
  turnViews.set(article, { user, assistant, answer, replyTools, status, details, summary, files, delivery, stop, apply, open, verification, feedback });
  return article;
}
function fileName(path, directory) {
  const name = path.replaceAll('\\', '/');
  const root = typeof directory === 'string' ? directory.replaceAll('\\', '/').replace(/\/+$/u, '') + '/accepted/' : '';
  if (root && name.toLowerCase().startsWith(root.toLowerCase())) return name.slice(root.length);
  return /^(?:\/|[a-z]:\/)/iu.test(name) ? leaf(name) : name;
}
function fillTurn(article, task) {
  if(task.maintenanceReceipts?.length){
    let receipts=article.querySelector('.maintenance-results');
    if(!receipts){receipts=el('section','maintenance-results');receipts.setAttribute('aria-label','维护结果');article.append(receipts);}
    if(receipts.dataset.count!==String(task.maintenanceReceipts.length)){
      receipts.dataset.count=String(task.maintenanceReceipts.length);
      receipts.replaceChildren(...task.maintenanceReceipts.map(r=>el('p','',r.message)));
    }
  }
  if (task.compose.native) { fillProjectView(article, task); return; }
  const v = turnViews.get(article);
  const complete = task.state === 'completed';
  const active = activeStates.has(task.state);
  const result = task.result;
  setText(v.user.body, task.compose.prompt);
  const label = task.compose.modelLabel || '助手';
  setText(v.assistant.name, label);
  v.assistant.body.setAttribute('aria-label', '助手回复 · ' + label);
  v.user.time.dateTime = task.createdAt;
  setText(v.user.time, timeLabel(task.createdAt));
  const answer = complete && typeof result?.answer === 'string' ? result.answer : '';
  if (v.source !== answer) { renderAnswer(v.answer, answer); v.source = answer; }
  replyControls.update(v.replyTools, { taskId: task.id, index: 1, text: answer });
  const status = complete ? (answer ? '' : '这次任务没有返回文字回复。')
    : active ? (task.state === 'working' ? stageLabels[task.stage] || stateLabels.working : stateLabels[task.state])
    : [stateLabels[task.state], task.error].filter(Boolean).join('。');
  v.status.classList.toggle('progress', active);
  notice(v.status, status);
  const files = complete && Array.isArray(result?.files) ? result.files.filter(path => typeof path === 'string') : [];
  const names = files.map(path => fileName(path, result.exportDirectory));
  const delivery = complete && typeof result?.delivery === 'string' ? result.delivery : '';
  v.details.hidden = !names.length && !delivery;
  setText(v.summary, names.length === 1 ? '结果文件 · ' + names[0] : names.length ? names.length + ' 个结果文件' : '交付说明');
  const signature = JSON.stringify(names);
  if (v.fileSignature !== signature) {
    v.files.replaceChildren(...(names.length > 1 ? names.map(name => el('li', '', name)) : []));
    v.fileSignature = signature;
  }
  notice(v.delivery, delivery);
  v.stop.hidden = !active;
  v.stop.disabled = !connected || task.state === 'cancelling' || workingActions.has('cancel:' + task.id);
  v.open.hidden = !complete || !result?.exportDirectory;
  v.open.disabled = !connected || workingActions.has('open:' + task.id);
  v.apply.hidden = !complete || !task.compose.project || !files.length;
  v.apply.disabled = !connected || result?.applied === true || workingActions.has('apply:' + task.id);
  setText(v.apply, result?.applied === true ? '已应用到项目' : workingActions.has('apply:' + task.id) ? '正在应用…' : '应用到项目');
  v.verification.hidden = !receiptSummary(task).hasReceipts;
  notice(v.feedback, turnMessages.get(task.id) || '');
}
const deliveryDecisions = new Map();
async function taskAction(id, kind) {
  const key = kind + ':' + id;
  if (workingActions.has(key)) return;
  workingActions.add(key);
  turnMessages.delete(id);
  render();
  try {
    if (kind === 'merge') {
      const task = tasks.get(id);
      if (task?.state === 'completed' && task.compose.strategy) await mergeReview(request,task);
    } else if (kind === 'confirm') {
      const task = tasks.get(id), loop = task?.runtime?.loop;
      if (loop?.state !== 'WAITING_APPROVAL' || activeStates.has(task.state) || task.runtime.interactions?.length) return;
      const key = [id,loop.generation,loop.window,loop.contract.goal].join('/');
      if (!deliveryDecisions.has(key)) deliveryDecisions.set(key,crypto.randomUUID());
      acceptTask(await request({op:'task.loop.review',taskId:id,agentId:task.agentId,generation:loop.generation,
        window:loop.window,goal:loop.contract.goal,requestId:deliveryDecisions.get(key)}));
      deliveryDecisions.delete(key);
    } else if (kind === 'resume') {
      const task=tasks.get(id);
      if(task?.stage!=='budget-paused' || !task.runtime?.loop?.resumable)return;
      const key=[id,task.runtime.loop.generation,'resume'].join('/');
      if(!deliveryDecisions.has(key))deliveryDecisions.set(key,crypto.randomUUID());
      const result=await request({op:'task.retry',taskId:id,requestId:deliveryDecisions.get(key)});
      if(!validTask(result) || result.id!==id)throw Error('未能确认操作结果，请查看更新后的记录。');
      acceptTask(result);deliveryDecisions.delete(key);
    } else if (kind === 'open') {
      if (desktop) await desktop.openResult(id);
      else {
        const result = await request({ op: 'task.export', taskId: id });
        if (typeof result?.directory !== 'string') throw new Error('未找到结果文件夹。');
        turnMessages.set(id, result.directory);
      }
    } else {
      const updated = await request({ op: kind === 'apply' ? 'compose.apply' : 'task.cancel', taskId: id });
      if (!validTask(updated) || updated.id !== id) throw new Error('未能确认操作结果，请查看更新后的记录。');
      acceptTask(updated);
    }
  } catch (error) { turnMessages.set(id, nativeMessage(error, '操作失败，请重试。')); }
  finally { workingActions.delete(key); render(); kickMonitor(); }
}
let arrivingThread = false;
function render() {
  const desk = nav.desk;
  const previousScroll = desk.scrollTop;
  const pinned = desk.scrollHeight - desk.clientHeight - previousScroll < 3;
  regroup();
  settings?.syncPermissions();
  const recent = [...groups].filter(([, turns]) => !turns.at(-1).compose.peerId)
    .sort((a, b) => b[1].at(-1).updatedAt.localeCompare(a[1].at(-1).updatedAt));
  const projects = new Map();
  for (const entry of recent) {
    const key = entry[1].at(-1).compose.project || '';
    if (!projects.has(key)) projects.set(key,[]);
    projects.get(key).push(entry);
  }
  const projectRows = [...projects].filter(([path]) => path);
  $('project-directory').hidden = projectRows.length === 0;
  reconcile($('projects'), projectRows, ([path]) => path, projectRow, fillProjectRow);
  reconcile($('history'), recent, ([id]) => id, historyRow, fillHistory);
  notice($('history-empty'), recent.length ? '' : connected ? '还没有对话记录' : '等待连接工作台…');
  const turns = currentTurns();
  const hasThread = turns.length > 0;
  workTools.paint(hasThread);
  const deskNode = document.querySelector('.desk');
  const wasThread = deskNode.classList.contains('has-thread');
  const composerDock = !wasThread && hasThread && arrivingThread ? deskNode.querySelector('.compose-dock') : null;
  const composerBeforeTop = composerDock ? composerDock.getBoundingClientRect().top : null;
  deskNode.classList.toggle('has-thread', hasThread);
  if (composerDock && composerBeforeTop !== null) flipVertical(composerDock, composerBeforeTop);
  renderWorkspaceMetrics(turns.at(-1));
  const title = $('title');
  const heading = hasThread ? turns[0].title : currentSurface()==='chat' ? chatHomeHeadline : homeHeadline;
  if (title.dataset.heading !== heading || title.translate === hasThread) {
    title.translate = !hasThread;
    title.dataset.heading = heading;
    title.textContent = heading;
  }
  renderLocation(turns);
  $('prompt').placeholder = currentSurface()==='chat'?'提问、讨论想法或补充材料…':hasThread ? '写下接下来想做的事…' : '描述你想完成的事…';
  const paint=[prefs.threadId,messageLimit,connected,...turns.map(task=>task.revision ?? task.updatedAt)].join('/');
  let restoreScroll = false;
  if(paint!==lastPaint){
    const navigating=lastPaint.split('/')[0]!==prefs.threadId;lastPaint=paint;
    $('older-turns').hidden=turns.length<=messageLimit && !turns.some(t=>t.compose.native && chatMessages(t,messageLimit+1).length>messageLimit);
    deliveryVisibility.disconnect();
    reconcile($('transcript'),turns.slice(-messageLimit),task=>task.id,createTurn,fillTurn);
    restoreScroll = !navigating && !restoringView;
  }
  panel.render(turns.at(-1));
  showDelegations(turns.at(-1));
  if (arrivingThread) {
    arrivingThread = false;
    motionChange($('transcript').firstElementChild,'conversation');
  }
  inspectorPanel.render(turns.at(-1));
  paintLandmarks(turns);
  controls();
  handoff.sync();
  if (restoreScroll) {
    const selection = document.getSelection();
    const readingSelection = selection && !selection.isCollapsed && desk.contains(selection.anchorNode);
    desk.scrollTop = pinned && !readingSelection ? desk.scrollHeight : previousScroll;
    index.measure();
  }
}
function setHistoryOpen(value) {
  $('history-toggle').setAttribute('aria-expanded', String(value));
  $('history-body').hidden = !value;
}
function selectThread(id, resume = false, surface) {
  peers.hide();
  if (prefs.pending || sending || choosing || !ready) return;
  replyControls.closeMenu();
  composerControls.close();
  const before=currentSurface(), next=surface ?? (id ? groups.get(id)?.at(-1)?.compose.surface ?? 'agent' : before);
  prefs.surfaceLocations ??= {};
  prefs.surfaceLocations[before]={threadId:prefs.threadId,modelId:prefs.modelId,project:prefs.project};
  const previous=prefs.surfaceLocations[next];
  rememberView();prefs.threadId = id;prefs.surface=next;messageLimit=(prefs.views||[]).find(v=>v.id===id)?.limit||60;
  if(id)workTools.rememberThread(id);
  if (!id) {rotateHomeHeadlines();initialPermission=undefined;panel.reset();restoreBudget();if(desktopDefaults.defaultProject)prefs.project=desktopDefaults.defaultProject;}
  if(before!==next && previous){prefs.modelId=previous.modelId;prefs.project=previous.project;}
  const active = activeTurn(currentTurns()), existing=currentTurns().at(-1);
  if (active?.compose.native) prefs.modelId = active.compose.modelId;
  else if(next==='chat' && existing && previous?.threadId!==id)prefs.modelId=existing.compose.modelId;
  modelOptions();
  formNote = '';
  if (compact.matches) setHistoryOpen(false);
  restoreInput();
  render();restoreView();loadLandmarks();
  const task = currentTurns().at(-1);
  if (resume && task) {
    const status = taskStatusKey(task);
    const pending = ['approval', 'decision'].includes(status)
      ? task.runtime.interactions.find(item => item.kind === 'approval') || task.runtime.interactions[0] : undefined;
    if (pending || task.state === 'completed' && task.stage !== 'branch-ready') {
      if (document.querySelector('.spread').dataset.paneLayout === 'overlay') {
        inspectorPanel.close();
        panel.expand(false);
      }
      jumpToLandmark({ taskId: task.id, interaction: pending?.id, result: !pending }, true);
    }
  }
  void persist();
  kickMonitor();
  if (!id || compact.matches && !resume) $('prompt').focus();
}
function acknowledge(task) {
  const p = prefs.pending;
  if (!p || !validTask(task)) return false;
  const input = task.messages.find(m => m.requestId === p.requestId);
  if (!input && task.requestId !== p.requestId) return false;
  const delivered=input??task.compose;
  if (('reasoningEffort' in p && p.reasoningEffort!==(delivered.reasoningEffort??null)) || (input ? input.text !== p.prompt || input.modelId !== p.modelId || (input.parentId || '') !== p.parentId :
    task.compose.prompt !== p.prompt || task.compose.modelId !== p.modelId || (task.compose.parentId || '') !== p.parentId)) {
    throw new Error('发送记录与当前草稿不符，请到高级工作台核对。');
  }
  acceptTask(task);
  setDraft('');
  prefs.additions = (prefs.additions || []).filter(row => row.id !== draftId());
  arrivingThread = sending && !prefs.threadId;
  if (!prefs.threadId) prefs.project = '';
  prefs.threadId = task.compose.threadId;
  workTools.rememberThread(prefs.threadId);
  prefs.pending = null;
  prefs.retry = null;
  formNote = '';
  restoreInput();
  void persist();
  setText($('announcement'), '消息已发送。');
  return true;
}
async function refreshPeerSnapshot() {
  // A read already in flight may have started before the peer change was committed.
  await snapshotRequest;
  return refreshSnapshot();
}
function refreshSnapshot() {
  if (snapshotRequest) return snapshotRequest;
  const controller = new AbortController();
  snapshotRead = controller;
  const firstSnapshot = lastSnapshotSeq < 0;
  snapshotRequest = (async () => {
    try {
      if (!ready) {
        const options = await request({ op: 'desktop.options' }, controller.signal);
        if (controller.signal.aborted) return false;
        useOptions(options, true);
        if (spaces.project()) prefs.project = spaces.project();
        restoreInput();
        ready = true;
        void loadModels();
      }
      const snapshot = await request(undefined, controller.signal);
      if (controller.signal.aborted) return false;
      if (!Array.isArray(snapshot?.tasks) || !Number.isSafeInteger(snapshot.seq) || !spaces.isCurrent(snapshot)) {
        throw new Error('读取对话记录失败。');
      }
      if (snapshot.seq < lastSnapshotSeq) return connected;
      lastSnapshotSeq = snapshot.seq;
      workspaceTasks=new Map(snapshot.tasks.map(t=>[t.id,tasks.get(t.id)?.revision>t.revision?tasks.get(t.id):t]));
      for (const task of snapshot.tasks) acceptTask(task);
      recentJournal = (snapshot.events || []).filter(event => event.type === 'interaction.waiting' || event.type === 'task.delivery');
      peers.update(snapshot);
      spaces.update(snapshot);
      if (prefs.pending) {
        const found = snapshot.tasks.find(task => task.requestId === prefs.pending.requestId || task.messages.some(m => m.requestId === prefs.pending.requestId));
        if (found) acknowledge(found);
      }
      connected = true;
      closing = snapshot.closing === true;
      connectionNote = closing ? '工作台正在关闭。草稿会保留。' : '';
      loadLandmarks();
    } catch (error) {
      if (controller.signal.aborted) return false;
      connected = false;
      connectionNote = firstSnapshot && error instanceof ApiError && !error.status
        ? '工作区连接中断，正在重试…'
        : error.message || '读取对话记录失败。';
    } finally {
      snapshotRead = null; snapshotRequest = null;
      if (!controller.signal.aborted) {
        render();
        if (firstSnapshot && connected && !peers.visible()) restoreView();
      }
    }
    return connected;
  })();
  return snapshotRequest;
}
function kickMonitor(delay = 0) {
  const version = ++monitorVersion;
  clearTimeout(monitorTimer);
  waiting?.abort();
  if (restored && !document.hidden) monitorTimer = setTimeout(() => monitor(version), delay);
}
async function monitor(version) {
  await refreshSnapshot();
  if (version !== monitorVersion || document.hidden) return;
  const active = activeTurn(currentTurns());
  let delay = peers.visible() ? 650 : 4000;
  if (active && connected && !closing) {
    const controller = new AbortController();
    waiting = controller;
    try {
      const result = await request({ op: 'task.wait', taskId: active.id, afterRevision:active.revision, timeoutMs: 700 }, controller.signal);
      if (version !== monitorVersion) return;
      acceptTask(result?.task);
      render();
      delay = 150;
    } catch (error) { delay = 1800; /* Refresh the full snapshot after a disconnected wait. */ }
    finally { if (waiting === controller) waiting = null; }
  }
  if (version === monitorVersion && !document.hidden) monitorTimer = setTimeout(() => monitor(version), delay);
}

const rejectedBeforeSubmit = new Set(['AUTH', 'INVALID_REQUEST', 'REQUEST_TOO_LARGE', 'PROJECT_PATH', 'PROJECT_MISMATCH',
  'PARENT_UNAVAILABLE', 'TASK_NOT_FOUND', 'MODEL_UNAVAILABLE', 'MODEL_CONNECTION_DISABLED', 'TASK_LIMIT', 'SERVICE_CLOSING',
  'MODEL_SETUP_REQUIRED',
  'MODEL_BUSY', 'TASK_STOPPING', 'REQUEST_ID_REUSED', 'PERMISSION_MODE', 'PERMISSION_TARGET', 'ATTACHMENT_LIMIT',
  'ATTACHMENT_PATH', 'ATTACHMENT_INVALID', 'ATTACHMENT_SIZE', 'ATTACHMENT_MODEL', 'CHAT_SCOPE', 'GOAL_ROUNDS', 'GOAL_UNAVAILABLE']);
async function send(recover = false) {
  if (sending || !ready || (recover ? !prefs.pending : $('send').disabled || prefs.pending)) return;
  sending = true;
  formNote = '';
  let pending = prefs.pending;
  if (!recover) {
    const parentId = parentTurn(currentTurns())?.id || '';
    const chat = currentSurface()==='chat', strategy = !chat && !parentId && spaces.strategy();
    const {attachments, objective} = draftAdditions();
    const {team,plan,...limits}= !prefs.threadId ? panel.options() : {};
    const input = {
      modelId: prefs.modelId,
      reasoningEffort: $('reasoning-effort').value || null,
      prompt: $('prompt').value.trim() || objective?.objective || '请查看附加内容。',
      ...(attachments.length ? {attachments} : {}), ...(!chat && objective ? {objective} : {}),
      ...(chat ? {surface:'chat'} : {}),
      project: currentProject(), parentId,
      ...(strategy ? { strategy } : {}),
      ...(!chat && !prefs.threadId && initialPermission ? { permissionPreset: initialPermission } : {}),
      ...limits,...(!chat && team ? {team}:{}),...(!chat && plan?{plan}:{}),
    };
    const sameRequest = prefs.retry && [...new Set([...Object.keys(input),...Object.keys(prefs.retry)])]
      .every(key => key==='requestId' || JSON.stringify(prefs.retry[key])===JSON.stringify(input[key]));
    pending = { ...input, requestId: sameRequest ? prefs.retry.requestId : crypto.randomUUID() };
    prefs.pending = pending;
  }
  controls();
  try {
    if (recover) {
      await refreshSnapshot();
      if (!prefs.pending || !connected || closing) return;
    }
    if (!await persist()) {
      // No network write took place on this attempt. Keep an earlier uncertain request intact.
      if (!recover) { prefs.pending = null; void persist(); }
      formNote = '草稿保存失败，本次发送尚未开始。';
      return;
    }
    const body = { op: 'compose.submit', modelId: pending.modelId, prompt: pending.prompt, requestId: pending.requestId };
    if (pending.project) body.project = pending.project;
    if (pending.parentId) body.parentId = pending.parentId;
    for (const field of ['surface','chatOperation','reasoningEffort','team','plan','requestLimit','usdLimit','permissionPreset','attachments','objective','strategy']) {
      if (pending[field] !== undefined) body[field] = pending[field];
    }
    const task = await request(body);
    if (prefs.pending && !acknowledge(task)) throw new Error('工作台尚未确认这次发送。');
  } catch (error) {
    if (prefs.pending?.requestId !== pending.requestId) return;
    if (error instanceof ApiError && error.status >= 400 && error.status < 500 && rejectedBeforeSubmit.has(error.code)) {
      // A moved folder can be rejected before the server looks up the original request.
      if (!recover || await refreshSnapshot()) {
        if (!prefs.pending) return;
        prefs.retry = pending;
        prefs.pending = null;
        void persist();
      }
    }
    formNote = error.message || '未能确认这次发送。';
  } finally {
    sending = false;
    render();
    kickMonitor();
  }
}

function chooseProject(path) {
  prefs.project = path;
  formNote = '';
  void persist();
  controls();
}
async function chooseDirectory() {
  if ($('folder').disabled) return;
  choosing = true;
  controls();
  if (!desktop) {
    $('folder-path').value = prefs.project;
    setFieldError($('folder-path'));
    $('folder-dialog').showModal();
    $('folder-path').focus();
    return;
  }
  try {
    const path = await desktop.chooseDirectory();
    if (typeof path === 'string' && path) chooseProject(path);
  } catch (error) { formNote = nativeMessage(error, '无法打开文件夹选择窗口。'); }
  finally { choosing = false; controls(); }
}

$('composer').addEventListener('submit', event => { event.preventDefault(); void send(); });
for(const surface of ['agent','chat'])$('surface-'+surface).onclick=()=>{
  if(surface===currentSurface())return;
  const last=prefs.surfaceLocations?.[surface]?.threadId;
  selectThread(last && groups.has(last)?last:'',false,surface);
};
for (const id of ['request-budget', 'usd-budget']) numberStepper($(id));
$('usd-budget').addEventListener('input',controls);
$('model-setup-settings').onclick=()=>settings?.openPricing(prefs.modelId);
installFieldValidation(field => {
  if ($('model-budget-panel').contains(field)) composerControls.openBudget();
});
$('prompt').addEventListener('input', () => {
  setDraft($('prompt').value);
  formNote = '';
  void persist();
  controls();
});
bindSendShortcut($('prompt'), () => desktopDefaults.sendKey, () => {
  if (!$('send').disabled) $('composer').requestSubmit();
});
$('reasoning-effort').addEventListener('change',()=>{formNote='';void reasoning.choose(prefs.modelId,$('reasoning-effort').value);});
$('model').addEventListener('change', () => {
  prefs.modelId = $('model').value;
  formNote = '';
  void persist();
  controls();
});
let themeSave = Promise.resolve();
$('theme-toggle').addEventListener('click', event => {
  if (!ready) return;
  revealTheme(event.currentTarget, () => {
    const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    prefs.theme = theme;
    applyTheme();
    try { localStorage.setItem('hippo-theme', theme); }
    catch (error) { /* Desktop preferences also carry this choice. */ }
    void persist();
    themeSave = themeSave.then(async () => {
      const current=await request({op:'desktop.options'});
      try{await request({op:'desktop.save',revision:current.revision,values:{theme}});}
      catch(error){
        const latest=await request({op:'desktop.options'});
        if(latest.options.theme===theme)return;
        if(latest.revision===current.revision||latest.options.theme!==current.options.theme)throw error;
        await request({op:'desktop.save',revision:latest.revision,values:{theme}});
      }
    }).catch(error => notice($('storage-note'), error.message));
  });
});
$('folder').addEventListener('click', chooseDirectory);
$('context-project').addEventListener('click', () => {
  if (!$('folder').disabled && !spaces.project()) void chooseDirectory();
});
$('clear-folder').addEventListener('click', () => chooseProject(''));
$('path-cancel').addEventListener('click', () => $('folder-dialog').close());
$('folder-dialog').addEventListener('close', () => { choosing = false; controls(); $('folder').focus(); });
$('path-form').addEventListener('submit', event => {
  event.preventDefault();
  const value = $('folder-path').value.trim();
  if (!/^(?:[a-z]:[\\/]|\/|\\\\[^\\/]+[\\/][^\\/]+)/iu.test(value)) {
    setFieldError($('folder-path'), '请输入以盘符或根目录开头的完整路径。');
    $('folder-path').focus();
    return;
  }
  chooseProject(value);
  $('folder-dialog').close();
});
$('history-toggle').addEventListener('click', () => setHistoryOpen($('history-body').hidden));
$('new-thread').addEventListener('click', () => selectThread(''));
$('resume-send').addEventListener('click', () => void send(true));
$('reconnect').addEventListener('click', () => {
  if (!restored) { location.reload(); return; }
  kickMonitor();
  if (ready && !catalogLoaded) void loadModels();
});
$('refresh-models').addEventListener('click', () => void loadModels());
$('save-origin').addEventListener('click', async () => {
  if (savingOrigin) return;
  const note = $('model-connection-note');
  notice(note, '');
  const origin = $('local-origin');
  if (!validateFields([origin])) return;
  savingOrigin = true;
  controls();
  try {
    await request({ op: 'model.configure', origin: origin.value });
    await loadModels();
  } catch (error) { notice(note, error.message); }
  finally { savingOrigin = false; controls(); }
});
$('cloud-models').addEventListener('click', () => void loadModels(true));
$('native-models').addEventListener('click',() => void loadModels(false,true));
compact.addEventListener('change', () => setHistoryOpen(!compact.matches));
scheme.addEventListener('change', applyTheme);
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (event.ctrlKey && event.key === ',') {
    event.preventDefault();
    $('settings').click();
  }
  if (event.key !== 'Escape' || document.querySelector('dialog[open], .composer-popover:popover-open, #reply-menu:popover-open, :is(select:open)')) return;
  if (!$('inspector').hidden) { inspectorPanel.dismiss(); return; }
  if (!$('team-panel').hidden) $('team-view').click();
});
document.addEventListener('visibilitychange', () => kickMonitor());
window.addEventListener('focus',()=>{if(ready){workTools.syncReferences(true);void syncPresentation();}});
window.addEventListener('pagehide', () => { monitorVersion++; clearTimeout(monitorTimer); waiting?.abort(); snapshotRead?.abort(); });
window.addEventListener('pageshow', event => { if (event.persisted) kickMonitor(); });

async function init() {
  $('workspace-entry').hidden = true;
  $('workbench').hidden = false;
  $('skip-prompt').hidden = false;
  setHistoryOpen(!compact.matches);
  settings=settingsPanel({$,el,request,project:()=>settingsContext().project,current:()=>settingsContext().task,currentTheme:()=>prefs.theme||'system',professional:()=>desktopDefaults.professional===true,onOptions:s=>{useOptions(s);render();peers.refreshControls();void persist()},modelsChanged:async (id,refresh={})=>{if(id)await request({op:'model.refresh-provider',id});await loadModels(refresh.cloud===true,refresh.native===true)},context:settingsContext,choosePermission,
    answerApproval:async(taskId,id,allow)=>{acceptTask(await request({op:'interaction.answer',taskId,id,allow}));await refreshSnapshot();},
    openMemory:ref=>cognition.open(ref),insert: name => {
    peers.hide();
    const prompt = $('prompt');
    prompt.value = '/' + name + ' ' + prompt.value;
    prompt.dispatchEvent(new Event('input')); prompt.focus();
  }});
  $('version-badge').onclick=()=>$('settings-nav').querySelector('[data-settings="about"]').click();
  $('sidebar-toggle').addEventListener('click',() => document.body.classList.toggle('sidebar-toggled'));
  $('send').setAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter');
  try {
    if (!await spaces.init()) return;
    await restore();
    if (spaces.project()) prefs.project = spaces.project();
  }
  catch (error) {
    connectionNote = '暂时无法恢复草稿和上次发送记录。' + nativeMessage(error, '请重新打开工作台。');
    controls();
    desktop?.presentWorkspace?.();
    return;
  }
  restored = true;
  document.documentElement.dataset.hippoReady='true';
  controls();
  spaces.restorePeers();
  let wasSwitching = false;
  try {
    wasSwitching = sessionStorage.getItem('hippo-switching') === '1';
    sessionStorage.removeItem('hippo-switching');
  } catch { /* ignore */ }
  requestAnimationFrame(() => choreographStartup(wasSwitching));
  kickMonitor();
  if (desktop?.presentWorkspace) {
    // The startup view can cover the renderer and suspend its animation frames.
    const composer = $('composer').querySelector('.sheet').getBoundingClientRect();
    const motion = document.documentElement.dataset.motion !== 'reduced'
      && !matchMedia('(forced-colors: active), (prefers-contrast: more)').matches;
    desktop.presentWorkspace(motion && composer.width > 0 && composer.top < innerHeight
      ? { x: composer.left + composer.width / 2, top: composer.top, bottom: composer.bottom } : undefined);
  }
}
window.addEventListener('hippo-maintenance-save',event=>{
  if(!restored||sending){event.detail(false);return;}
  document.body.inert=true;
  void persist().then(ok=>{if(!ok)document.body.inert=false;event.detail(ok);},()=>{document.body.inert=false;event.detail(false);});
});
if (location.protocol !== 'file:') void init();
