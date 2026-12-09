/**
 * Hippo Pro Shell Controller — Adobe-style professional workbench chrome,
 * dockable bottom panel (timeline/terminal/resources/artifacts), activity rail,
 * layout presets, and live status bar. Shares single Host state; zero duplicated stores.
 */
import { animateMotion } from './motion.js';
import { renderExecutionTimeline } from './execution-timeline.js';
import { terminalView } from './file-view.js';
import { resourceActivity } from './resource-activity.js';
import { copyFor } from './language.js';

const BOTTOM_MIN = 136;
const BOTTOM_MAX = 420;
const BOTTOM_DEFAULT = 216;
const BOTTOM_KEY = 'hippo-pro-bottom-v1';

const BUILTIN_PRESETS = [
  { id: 'standard', label: '标准', layout: { pane: 'inspect', tab: 'activity', width: 340, sidebar: false, expanded: false, bottomOpen: false } },
  { id: 'review', label: '审阅', layout: { pane: 'inspect', tab: 'diff', width: 420, sidebar: false, expanded: false, bottomOpen: true, bottomTab: 'timeline' } },
  { id: 'focus', label: '专注', layout: { pane: 'none', width: null, sidebar: true, expanded: false, bottomOpen: false } },
];

export function initProShell({ $, el, request, professional, workTools, inspectorPanel, nav, applyLayout, currentLayout, preferences, save }) {
  const bottomDock = $('pro-bottom-dock');
  const bottomResizer = $('pro-bottom-resizer');
  const bottomContent = $('pro-bottom-content');
  const bottomTabsNav = $('pro-bottom-tabs');
  const presetStrip = $('pro-preset-strip');
  const rail = $('pro-activity-rail');
  const commandBar = $('pro-command-bar');
  const statusBar = $('pro-status-bar');

  let bottomState = { open: false, tab: 'timeline', height: BOTTOM_DEFAULT };
  try {
    const saved = JSON.parse(localStorage.getItem(BOTTOM_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      bottomState = {
        open: saved.open === true,
        tab: ['timeline', 'terminal', 'resources', 'artifacts'].includes(saved.tab) ? saved.tab : 'timeline',
        height: Number.isFinite(saved.height) ? Math.max(BOTTOM_MIN, Math.min(BOTTOM_MAX, saved.height)) : BOTTOM_DEFAULT,
      };
    }
  } catch { /* ignore storage errors */ }

  let latestTask = null;
  let latestMeta = {};
  let bottomEpoch = 0;
  let bottomStamp = '';
  let activePresetId = '';

  function persistBottom() {
    try { localStorage.setItem(BOTTOM_KEY, JSON.stringify(bottomState)); } catch { /* ignore */ }
  }

  function applyBottomHeight() {
    if (!bottomDock) return;
    const maxAllowed = Math.max(BOTTOM_MIN, Math.min(BOTTOM_MAX, Math.floor(innerHeight * 0.42)));
    const clamped = Math.max(BOTTOM_MIN, Math.min(maxAllowed, bottomState.height));
    bottomDock.style.setProperty('--pro-bottom-h', clamped + 'px');
    bottomResizer?.setAttribute('aria-valuenow', String(clamped));
  }

  function setBottomOpen(open, tab) {
    if (tab && ['timeline', 'terminal', 'resources', 'artifacts'].includes(tab)) {
      bottomState.tab = tab;
    }
    const wasOpen = bottomState.open;
    bottomState.open = Boolean(open) && professional();
    syncBottomVisibility();
    if (bottomState.open && !wasOpen) animateMotion(bottomDock, 'dock-bottom');
    persistBottom();
    if (bottomState.open) drawBottom(true);
    syncChromeState();
  }

  function syncBottomVisibility() {
    if (!bottomDock || !bottomResizer) return;
    const compactViewport = innerHeight < 580 || innerWidth < 820;
    const show = professional() && bottomState.open && !compactViewport;
    bottomDock.hidden = !show;
    bottomResizer.hidden = !show;
    if (show) applyBottomHeight();
  }

  function drawBottom(force = false) {
    if (!bottomDock || bottomDock.hidden || !professional()) return;
    for (const btn of bottomTabsNav.querySelectorAll('[data-bottom-tab]')) {
      btn.setAttribute('aria-selected', String(btn.dataset.bottomTab === bottomState.tab));
    }
    const task = latestTask;
    const key = JSON.stringify([bottomState.tab, task?.id || '', task?.revision || task?.updatedAt || '']);
    if (!force && key === bottomStamp) return;
    bottomStamp = key;
    const gen = ++bottomEpoch;
    const valid = () => gen === bottomEpoch && !bottomDock.hidden && professional();
    bottomContent.replaceChildren();

    if (bottomState.tab === 'timeline') {
      if (!task) {
        bottomContent.append(el('p', 'pro-dock-empty', copyFor('暂无活动任务。发送消息或从左侧选择一个会话以查看执行时间线。')));
        return;
      }
      renderExecutionTimeline(
        bottomContent,
        params => request({ op: 'task.inspect', taskId: task.id, ...params }),
        valid,
        {},
      );
      return;
    }

    if (bottomState.tab === 'terminal') {
      if (!task?.runtime) {
        bottomContent.append(el('p', 'pro-dock-empty', copyFor('选择一个带有执行记录的 Agent 任务后可在此打开受限交互终端。')));
        return;
      }
      const box = el('details', 'pro-bottom-terminal');
      box.open = true;
      box.append(el('summary', 'visually-hidden', copyFor('交互终端')));
      bottomContent.append(box);
      const refreshTerminal = terminalView({ root: box, task, request, valid });
      refreshTerminal();
      return;
    }

    if (bottomState.tab === 'resources') {
      const loading = el('p', 'pro-dock-empty', copyFor('正在读取资源与用量活动…'));
      bottomContent.append(loading);
      void request({ op: 'resources.status', ...(task ? { taskId: task.id } : {}) }).then(data => {
        if (!valid()) return;
        bottomContent.replaceChildren(resourceActivity(el, data, { system: true }));
      }).catch(err => {
        if (valid()) bottomContent.replaceChildren(el('p', 'notice', err.message));
      });
      return;
    }

    if (bottomState.tab === 'artifacts') {
      const loading = el('p', 'pro-dock-empty', copyFor('正在读取成果登记表…'));
      bottomContent.append(loading);
      void import('./artifact-center.js').then(({ artifactCenter }) => {
        if (valid()) return artifactCenter({ root: bottomContent, request, valid, ...(task ? { taskId: task.id } : {}) });
      }).catch(err => {
        if (valid()) bottomContent.replaceChildren(el('p', 'notice', err.message));
      });
    }
  }

  // Bottom resizer drag + keyboard
  if (bottomResizer && bottomDock) {
    let drag = null;
    bottomResizer.onpointerdown = event => {
      if (event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      bottomResizer.focus({ preventScroll: true });
      drag = { id: event.pointerId, startY: event.clientY, startH: bottomDock.offsetHeight };
      bottomResizer.setPointerCapture(event.pointerId);
      bottomDock.dataset.resizing = '';
    };
    bottomResizer.onpointermove = event => {
      if (!drag || drag.id !== event.pointerId) return;
      bottomState.height = Math.max(BOTTOM_MIN, Math.min(BOTTOM_MAX, Math.round(drag.startH + (drag.startY - event.clientY))));
      applyBottomHeight();
    };
    const endDrag = () => {
      if (!drag) return;
      if (bottomResizer.hasPointerCapture(drag.id)) bottomResizer.releasePointerCapture(drag.id);
      drag = null;
      delete bottomDock.dataset.resizing;
      persistBottom();
    };
    bottomResizer.onpointerup = endDrag;
    bottomResizer.onlostpointercapture = endDrag;
    bottomResizer.ondblclick = () => { bottomState.height = BOTTOM_DEFAULT; applyBottomHeight(); persistBottom(); };
    bottomResizer.onkeydown = event => {
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === 'Home') bottomState.height = BOTTOM_MIN;
      else if (event.key === 'End') bottomState.height = BOTTOM_MAX;
      else bottomState.height = Math.max(BOTTOM_MIN, Math.min(BOTTOM_MAX, bottomState.height + (event.key === 'ArrowUp' ? 20 : -20)));
      applyBottomHeight();
      persistBottom();
    };
  }

  // Wire bottom dock tabs & controls
  if (bottomTabsNav) {
    for (const btn of bottomTabsNav.querySelectorAll('[data-bottom-tab]')) {
      btn.onclick = () => {
        const next = btn.dataset.bottomTab;
        if (bottomState.open && bottomState.tab === next) return;
        setBottomOpen(true, next);
      };
    }
  }
  const bottomClose = $('pro-bottom-close');
  if (bottomClose) bottomClose.onclick = () => setBottomOpen(false);
  const bottomPopout = $('pro-bottom-popout');
  if (bottomPopout) {
    bottomPopout.onclick = () => {
      const map = { timeline: 'timeline', terminal: 'tests', resources: 'usage', artifacts: 'artifacts' };
      inspectorPanel.open(map[bottomState.tab] || 'activity');
    };
  }

  // Wire Pro Command Bar actions
  const bindClick = (id, fn) => { const n = $(id); if (n) n.onclick = fn; };
  bindClick('pro-cmd-new', () => $('new-thread')?.click());
  bindClick('pro-cmd-workspaces', () => $('nav-workspaces')?.click());
  bindClick('pro-cmd-a2a', () => $('peers-view')?.click());
  bindClick('pro-cmd-memory', () => $('nav-memory')?.click());
  bindClick('pro-cmd-artifacts', () => workTools.artifacts());
  bindClick('pro-cmd-palette', () => $('nav-search')?.click());
  bindClick('pro-toggle-sidebar', () => $('sidebar-toggle')?.click());
  bindClick('pro-toggle-bottom', () => setBottomOpen(!bottomState.open));
  bindClick('pro-toggle-inspector', () => $('inspect-view')?.click());
  bindClick('pro-toggle-team', () => $('team-view')?.click());
  bindClick('pro-layouts-manage', () => workTools.layouts());

  // Wire Activity Rail buttons
  bindClick('rail-explorer', () => {
    if (document.body.classList.contains('peer-mode')) $('peer-back')?.click();
    else $('sidebar-toggle')?.click();
  });
  bindClick('rail-workspaces', () => $('nav-workspaces')?.click());
  bindClick('rail-a2a', () => $('peers-view')?.click());
  bindClick('rail-memory', () => $('nav-memory')?.click());
  bindClick('rail-artifacts', () => workTools.artifacts());
  bindClick('rail-attention', () => $('nav-attention')?.click());
  bindClick('rail-capabilities', () => $('capabilities')?.click());
  bindClick('rail-settings', () => $('settings')?.click());

  // Wire Status Bar interactive items
  bindClick('pro-status-model', () => $('composer-model')?.click());
  bindClick('pro-status-attention', () => $('nav-attention')?.click());
  bindClick('pro-status-layout', () => workTools.layouts());
  bindClick('pro-status-bottom', () => setBottomOpen(!bottomState.open));

  // Stage quick actions
  bindClick('pro-stage-bottom-btn', () => setBottomOpen(!bottomState.open));
  bindClick('pro-stage-artifacts-btn', () => workTools.artifacts());

  // Render Layout Preset Pills (built-ins + saved user presets)
  let presetSig = '';
  function renderPresets() {
    if (!presetStrip || (!professional() && !document.documentElement.hasAttribute('data-professional'))) return;
    const saved = preferences()?.presentation?.layouts || [];
    const sig = JSON.stringify([activePresetId, saved.map(l => l.name), document.documentElement.lang]);
    if (sig === presetSig) return;
    presetSig = sig;
    presetStrip.replaceChildren();
    for (const preset of BUILTIN_PRESETS) {
      const b = el('button', 'pro-preset-pill', copyFor(preset.label));
      b.type = 'button';
      b.setAttribute('aria-pressed', String(activePresetId === preset.id));
      b.onclick = () => {
        activePresetId = preset.id;
        applyLayout({ version: 1, ...preset.layout });
        setBottomOpen(Boolean(preset.layout.bottomOpen), preset.layout.bottomTab);
        presetSig = '';
        renderPresets();
      };
      presetStrip.append(b);
    }
    for (const custom of saved.slice(-3)) {
      const b = el('button', 'pro-preset-pill is-custom', custom.name);
      b.type = 'button';
      b.translate = false;
      b.setAttribute('aria-pressed', String(activePresetId === 'custom:' + custom.name));
      b.onclick = () => {
        activePresetId = 'custom:' + custom.name;
        applyLayout(custom);
        presetSig = '';
        renderPresets();
      };
      presetStrip.append(b);
    }
  }
  renderPresets();

  function syncChromeState() {
    const pro = professional();
    const sidebarCollapsed = document.body.classList.contains('sidebar-toggled');
    const inspectorOpen = !$('inspector')?.hidden;
    const teamOpen = !$('team-panel')?.hidden;
    const peerMode = document.body.classList.contains('peer-mode');

    $('pro-toggle-sidebar')?.setAttribute('aria-pressed', String(!sidebarCollapsed));
    $('pro-toggle-bottom')?.setAttribute('aria-pressed', String(pro && bottomState.open && !bottomDock?.hidden));
    $('pro-toggle-inspector')?.setAttribute('aria-pressed', String(inspectorOpen));
    $('pro-toggle-team')?.setAttribute('aria-pressed', String(teamOpen));
    $('pro-stage-bottom-btn')?.setAttribute('aria-pressed', String(pro && bottomState.open && !bottomDock?.hidden));

    $('rail-explorer')?.setAttribute('aria-pressed', String(!peerMode && !sidebarCollapsed));
    $('rail-a2a')?.setAttribute('aria-pressed', String(peerMode));
    const railA2a = $('rail-a2a');
    if (railA2a) railA2a.disabled = Boolean($('peers-view')?.disabled);
    const cmdA2a = $('pro-cmd-a2a');
    if (cmdA2a) cmdA2a.disabled = Boolean($('peers-view')?.disabled);
    const cmdNew = $('pro-cmd-new');
    if (cmdNew) cmdNew.disabled = Boolean($('new-thread')?.disabled);
  }

  function sync({ task, project, modelLabel, effortLabel, surface, connected, permissionLabel, attentionCount, hasThread, workspaceName }) {
    latestTask = task || null;
    latestMeta = { project, modelLabel, effortLabel, surface, connected, permissionLabel, attentionCount, hasThread, workspaceName };

    // Auto welcome hero subtitle (truthful local state, zero extra API calls)
    const subtitle = $('auto-hero-subtitle');
    if (subtitle) {
      const folderLeaf = project ? project.replace(/[\\/]+$/u, '').split(/[\\/]/u).pop() : '';
      const roleHint = surface === 'chat'
        ? copyFor('自然讨论、整理思路，或随时起草交接给 Agent 执行')
        : folderLeaf
          ? copyFor('当前工作目录') + ' · ' + folderLeaf
          : copyFor('描述目标即可开始，复杂执行与权限会在需要时浮现');
      if (subtitle.textContent !== roleHint) subtitle.textContent = roleHint;
    }

    // Rail & Status attention badge
    const countText = attentionCount > 0 ? String(attentionCount) : '';
    const railBadge = $('rail-attention-badge');
    if (railBadge) { railBadge.hidden = !countText; railBadge.textContent = countText; }
    const statusAtt = $('pro-status-attention-text');
    if (statusAtt) {
      statusAtt.textContent = attentionCount > 0 ? copyFor('待处理') + ' ' + attentionCount : copyFor('无待处理');
      $('pro-status-attention')?.toggleAttribute('data-has-items', attentionCount > 0);
    }

    // Pro Status Bar live facts
    const connEl = $('pro-status-conn');
    if (connEl) {
      connEl.dataset.state = connected ? 'online' : 'offline';
      const labelEl = connEl.querySelector('.pro-status-conn-label');
      if (labelEl) labelEl.textContent = copyFor(connected ? '已连接' : '连接中');
    }
    const wsEl = $('pro-status-workspace');
    if (wsEl) {
      const leaf = project ? project.replace(/[\\/]+$/u, '').split(/[\\/]/u).pop() : '';
      wsEl.textContent = [workspaceName || copyFor('主工作台'), leaf].filter(Boolean).join(' · ');
      wsEl.title = project || workspaceName || '';
    }
    const permEl = $('pro-status-perm');
    if (permEl) {
      permEl.textContent = surface === 'chat' ? copyFor('Chat 只读查阅') : (permissionLabel || copyFor('工作区'));
    }
    const modelEl = $('pro-status-model-label');
    if (modelEl) {
      modelEl.textContent = [modelLabel || copyFor('未选模型'), effortLabel].filter(Boolean).join(' · ');
    }
    const roleEl = $('pro-status-role');
    if (roleEl) roleEl.textContent = surface === 'chat' ? 'Chat' : 'Agent';

    // Stage bar active session title
    const stageTab = $('pro-stage-tab-title');
    if (stageTab) {
      stageTab.textContent = task?.title || (surface === 'chat' ? copyFor('新对话') : copyFor('新任务'));
      stageTab.translate = !task?.title;
    }
    const stageKind = $('pro-stage-tab-kind');
    if (stageKind) stageKind.textContent = surface === 'chat' ? 'CHAT' : 'AGENT';

    syncBottomVisibility();
    if (professional()) {
      renderPresets();
      drawBottom(false);
    }
    syncChromeState();
  }

  window.addEventListener('resize', () => {
    syncBottomVisibility();
    syncChromeState();
  }, { passive: true });

  // Observe sidebar/inspector/team toggles for immediate chrome sync
  const observer = new MutationObserver(() => syncChromeState());
  observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  if ($('inspector')) observer.observe($('inspector'), { attributes: true, attributeFilter: ['hidden'] });
  if ($('team-panel')) observer.observe($('team-panel'), { attributes: true, attributeFilter: ['hidden'] });

  return {
    sync,
    syncChromeState,
    openBottom: tab => setBottomOpen(true, tab),
    closeBottom: () => setBottomOpen(false),
    onModeChanged(isPro) {
      if (!isPro) {
        if (bottomDock) bottomDock.hidden = true;
        if (bottomResizer) bottomResizer.hidden = true;
      } else {
        syncBottomVisibility();
        renderPresets();
        if (bottomState.open) drawBottom(true);
      }
      syncChromeState();
    },
  };
}
