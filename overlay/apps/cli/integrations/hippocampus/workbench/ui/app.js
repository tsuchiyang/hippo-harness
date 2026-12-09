/** Loopback-only presentation. Authentication is supplied by the carrier, never renderer state. */
import { t } from './locale.js';
import { installFieldValidation, setFieldError } from './form-controls.js';
import { glassRows, observeMaterial, revealTheme } from './material.js';
import { receiptSummary, taskStatusKey } from './workspace-events.js';

/** @typedef {'queued'|'working'|'cancelling'|'completed'|'failed'|'canceled'|'interrupted'|'blocked'} TaskState */
/** @typedef {{id:string,name:string,controlPath:string,project:string,model:string,taskCount:number,enabled:boolean,offline?:boolean}} Agent */
/** @typedef {{id:string,agentId:string,title:string,state:TaskState,dependsOn:string[],createdAt:string,updatedAt:string,runId:string|null,childId:string|null,stage:string,error:string|null,result:Record<string,unknown>|null,messages:{from:string,text:string,time:string}[]}} Task */
/** @typedef {{version:1,seq:number,agents:Agent[],tasks:Task[],events:{seq:number,type:string,time:string,taskId?:string,detail:string}[],closing:boolean,modelConnections?:boolean}} Snapshot */

const $ = (id) => document.getElementById(id);
const states = ['queued', 'working', 'cancelling', 'completed', 'failed', 'canceled', 'interrupted', 'blocked'];
const terminal = new Set(['completed', 'failed', 'canceled', 'interrupted', 'blocked']);
const busy = new Set();
const controllers = new Set();
const fingerprints = new WeakMap();
const messageDrafts = new Map();
const exportPaths = new Map();
const retryRequests = new Map();
/** @type {Snapshot|null} */
let snapshot = null;
let view = 'tasks';
let filter = 'all';
let selectedId = null;
let pendingSelection = null;
let confirmingAgent = null;
let connected = false;
let disposed = false;
let pollTimer;
let refreshing = null;
let taskRequest = null;

function text(node, value) {
  const next = String(value);
  if (node.textContent !== next) node.textContent = next;
}

function element(tag, className = '', value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) text(node, value);
  return node;
}

function button(label, action, id, className = 'button') {
  const node = element('button', className, label);
  node.type = 'button';
  node.dataset.action = action;
  if (id) node.dataset.id = id;
  return node;
}

// Keyed nodes survive polling: forms, expanded receipts, scroll and focus keep their identity.
function reconcile(container, items, key, create, update, signature = JSON.stringify) {
  const existing = new Map(Array.from(container.children, node => [node.dataset.key, node]));
  items.forEach((item, index) => {
    const id = String(key(item));
    const node = existing.get(id) ?? create(item);
    node.dataset.key = id;
    existing.delete(id);
    const next = signature(item);
    if (fingerprints.get(node) !== next) {
      update(node, item);
      fingerprints.set(node, next);
    }
    if (container.children[index] !== node) container.insertBefore(node, container.children[index] ?? null);
  });
  for (const node of existing.values()) node.remove();
}

function notify(message, error = false) {
  text($('notification-text'), message);
  $('notification').dataset.error = String(error);
  $('notification').hidden = false;
}

function formError(id, message = '') {
  text($(id), message);
  $(id).hidden = !message;
}

function invalid(input, message) {
  setFieldError(input, message);
  input.focus();
}

function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? t('notAvailable') : new Intl.DateTimeFormat(document.documentElement.lang, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);
}

function dataText(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function agentFor(task) {
  if (task.compose) return { name: t('conversationAgent'), project: task.compose.project || t('conversationProject'), model: task.compose.modelLabel, taskCount: 1 };
  return snapshot?.agents.find(agent => agent.id === task.agentId);
}
function currentTask() { return snapshot?.tasks.find(task => task.id === selectedId); }
function canAct() { return connected && snapshot && !snapshot.closing && !disposed; }
function agentCanRun(agent) { return agent?.enabled && (agent.offline || snapshot?.modelConnections !== false); }

function acceptance(task) {
  return receiptSummary(task, agentFor(task)?.taskCount);
}

function statusLabel(task) {
  return t(taskStatusKey(task, agentFor(task)?.taskCount));
}

function category(task) {
  const status = taskStatusKey(task, agentFor(task)?.taskCount);
  if (['approval', 'decision'].includes(status)) return 'attention';
  if (task.state === 'queued') return 'waiting';
  if (task.state === 'working' || task.state === 'cancelling') return 'active';
  if (status === 'completed') return 'accepted';
  if (['canceled', 'branchReady', 'replied', 'delivered', 'runFinished'].includes(status)) return 'history';
  return 'attention';
}

function badge(node, task) {
  const group = category(task);
  node.className = 'badge';
  node.dataset.tone = group === 'accepted' ? 'success' : task.state === 'failed' ? 'danger' : group === 'attention' ? 'warning' : '';
  text(node, statusLabel(task));
}

const stageKeys = {
  queued: 'queued', preparing: 'stagePreparing', prepare: 'stagePreparing',
  doctor: 'stageDoctor', run: 'stageRunning', report: 'stageVerifying', export: 'stageExporting', stop: 'stageStopping', stopped: 'stageStopping',
  waiting: 'stageWaiting', dependencies: 'stageWaiting', dispatching: 'stageDispatching',
  running: 'stageRunning', executing: 'stageRunning', working: 'stageRunning',
  verifying: 'stageVerifying', verification: 'stageVerifying', exporting: 'stageExporting',
  completed: 'completed', failed: 'failed', canceled: 'canceled', cancelling: 'cancelling',
  interrupted: 'interrupted', blocked: 'blocked', 'branch-ready': 'branchReady',
};

function connection(state, message = '') {
  connected = state === 'connected';
  $('connection-state').dataset.state = state;
  text($('connection-state'), t(state));
  $('connection-notice').hidden = !message;
  text($('connection-message'), message);
  updateControls();
}

class ApiError extends Error {
  constructor(message, status = 0) { super(message); this.status = status; }
}

async function request(path, body, timeoutMs = body ? 120000 : 10000) {
  const controller = new AbortController();
  controllers.add(controller);
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const prefix = location.pathname.match(/^\/w\/[^/]+/u)?.[0] || '';
    const response = await fetch(prefix + path, {
      method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
      redirect: 'error', signal: controller.signal,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    if (response.status === 401 || response.status === 403) throw new ApiError(t('authError'), response.status);
    let value;
    try { value = await response.json(); }
    catch (error) { throw new ApiError(t('invalidResponse'), response.status); }
    if (!response.ok || value?.error) {
      const message = response.status === 401 || response.status === 403 ? t('authError')
        : typeof value?.error?.message === 'string' ? value.error.message : t('requestFailed');
      throw new ApiError(message, response.status);
    }
    return value;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(t(body ? 'uncertain' : 'stale'));
  } finally {
    clearTimeout(timeout);
    controllers.delete(controller);
  }
}

function validateSnapshot(value) {
  const string = item => typeof item === 'string';
  const record = item => item !== null && typeof item === 'object' && !Array.isArray(item);
  const nullableString = item => item === null || string(item);
  const valid = record(value) && value.version === 1 && Number.isSafeInteger(value.seq) && value.seq >= 0
    && typeof value.closing === 'boolean' && Array.isArray(value.agents) && Array.isArray(value.tasks) && Array.isArray(value.events)
    && value.agents.every(a => record(a) && [a.id, a.name, a.controlPath, a.project, a.model].every(string)
      && typeof a.enabled === 'boolean' && Number.isSafeInteger(a.taskCount) && a.taskCount >= 0)
    && value.tasks.every(task => record(task) && [task.id, task.agentId, task.title, task.stage, task.createdAt, task.updatedAt].every(string)
      && states.includes(task.state) && Array.isArray(task.dependsOn) && task.dependsOn.every(string)
      && [task.runId, task.childId, task.error].every(nullableString) && (task.result === null || record(task.result))
      && Array.isArray(task.messages) && task.messages.every(m => record(m) && [m.from, m.text, m.time].every(string)))
    && value.events.every(event => record(event) && Number.isSafeInteger(event.seq) && [event.type, event.time, event.detail].every(string));
  if (!valid || new Set(value.agents.map(a => a.id)).size !== value.agents.length
    || new Set(value.tasks.map(task => task.id)).size !== value.tasks.length) throw new ApiError(t('invalidResponse'));
  return value;
}

function acceptSnapshot(value) {
  const next = validateSnapshot(value);
  if (snapshot && next.seq < snapshot.seq) return;
  snapshot = next;
  connection(next.closing ? 'closing' : 'connected', next.closing ? t('closing') : '');
  if (next.closing) clearTimeout(pollTimer);
  render();
  if (pendingSelection && next.tasks.some(task => task.id === pendingSelection.id)) {
    const { id, verification } = pendingSelection;
    pendingSelection = null;
    selectTask(id, false, verification);
  }
}

async function refresh() {
  if (disposed || snapshot?.closing) return;
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const value = await request('/api/snapshot');
      if (!disposed) acceptSnapshot(value);
    } catch (error) {
      if (!disposed) connection('disconnected', error.message);
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

async function poll() {
  await refresh();
  if (!disposed && !snapshot?.closing) pollTimer = setTimeout(poll, 1500);
}

async function operate(key, body, onSuccess, errorId) {
  if (!canAct() || busy.has(key)) return;
  busy.add(key);
  if (errorId) formError(errorId);
  updateControls();
  try {
    const value = await request('/api', body);
    if (disposed) return;
    if (value?.version === 1) acceptSnapshot(value);
    onSuccess?.(value);
    // Wait out an older read before requesting the post-operation view.
    if (refreshing) await refreshing;
    await refresh();
  } catch (error) {
    if (!disposed) {
      if (errorId) formError(errorId, error.message);
      else notify(error.message, true);
      if (error.status === 401 || error.status === 403) connection('disconnected', t('authError'));
    }
  } finally {
    busy.delete(key);
    if (!disposed) updateControls();
  }
}

function renderAgentSelect() {
  const select = $('task-agent');
  const selected = select.value;
  const agents = snapshot.agents.filter(agent => agent.enabled);
  const options = [{ id: '', name: t(agents.length ? 'chooseAgentPlaceholder' : 'noAvailableAgent') }, ...agents];
  reconcile(select, options, a => a.id, () => document.createElement('option'), (node, a) => {
    node.value = a.id;
    text(node, a.name);
  }, a => a.name);
  select.value = options.some(a => a.id === selected) ? selected : '';
  renderSelectedAgent();
}

function renderSelectedAgent() {
  const agent = snapshot?.agents.find(a => a.id === $('task-agent').value);
  $('selected-agent-info').hidden = !agent;
  if (agent) text($('selected-agent-info'), `${t('model')}：${agent.model} · ${t('planTaskCount', { count: agent.taskCount })} · ${t(agent.offline ? 'offlineModel' : snapshot.modelConnections === false ? 'modelConnectionsDisabled' : 'ordinaryModel')}`);
  updateControls();
}

function renderDependencies() {
  reconcile($('dependency-options'), snapshot.tasks, task => task.id, task => {
    const label = element('label', 'dependency-option');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.name = 'dependsOn';
    input.value = task.id;
    label.append(input, element('span'));
    return label;
  }, (node, task) => { text(node.lastElementChild, `${task.title} · ${statusLabel(task)}`); }, task => JSON.stringify([task.title, statusLabel(task)]));
  if (!snapshot.tasks.length) $('dependency-options').append(element('p', 'muted', t('dependencyNone')));
  dependencyCount();
}

function dependencyCount() {
  const count = document.querySelectorAll('input[name="dependsOn"]:checked').length;
  text($('dependency-count'), count ? t('dependencySelected', { count }) : '');
}

function renderTaskList() {
  if (!snapshot) return;
  const counts = { all: snapshot.tasks.length, active: 0, waiting: 0, accepted: 0, attention: 0, history: 0 };
  for (const task of snapshot.tasks) counts[category(task)]++;
  for (const node of document.querySelectorAll('[data-count]')) text(node, counts[node.dataset.count]);
  for (const node of document.querySelectorAll('[data-filter]')) node.setAttribute('aria-pressed', String(node.dataset.filter === filter));
  const tasks = [...snapshot.tasks].reverse().filter(task => filter === 'all' || category(task) === filter);
  text($('visible-task-count'), t('taskCount', { count: tasks.length }));
  $('task-loading').hidden = true;
  $('task-empty').hidden = tasks.length > 0;
  text($('task-empty-title'), t(snapshot.tasks.length ? 'emptyFilter' : 'emptyTasks'));
  text($('task-empty-hint'), t(snapshot.tasks.length ? 'taskListHint' : 'emptyTasksHint'));
  text($('empty-task-action'), t(snapshot.tasks.length ? 'showAll' : 'addAgentLink'));
  reconcile($('task-list'), tasks, task => task.id, task => {
    const node = button('', 'select-task', task.id, 'task-row');
    const top = element('div', 'task-row-top');
    top.append(element('span', 'task-row-title'), element('span', 'badge'));
    const meta = element('div', 'task-row-meta');
    meta.append(element('span'), element('time'));
    node.append(top, meta);
    return node;
  }, (node, task) => {
    text(node.querySelector('.task-row-title'), task.title);
    badge(node.querySelector('.badge'), task);
    text(node.querySelector('.task-row-meta span'), agentFor(task)?.name ?? t('unknownAgent'));
    const time = node.querySelector('time');
    time.dateTime = task.updatedAt;
    text(time, formatTime(task.updatedAt));
  }, task => JSON.stringify([task, agentFor(task)?.name, acceptance(task).verified]));
  for (const node of $('task-list').children) node.setAttribute('aria-pressed', String(node.dataset.id === selectedId));
}

function metadata(container, rows) {
  const signature = JSON.stringify(rows.map(([key, value]) => [key, typeof value === 'string' ? value : value.textContent]));
  if (fingerprints.get(container) === signature) return;
  const fragment = document.createDocumentFragment();
  for (const [key, value] of rows) {
    const dd = element('dd');
    dd.append(typeof value === 'string' ? document.createTextNode(value) : value);
    fragment.append(element('dt', '', t(key)), dd);
  }
  container.replaceChildren(fragment);
  fingerprints.set(container, signature);
}

function renderReceipts(task) {
  const { rows, count, total, verified } = acceptance(task);
  $('receipt-section').hidden = task.compose?.native === true && !rows.length;
  $('receipt-summary').dataset.verified = String(verified);
  const summary = [total ? t('receiptCount', { count, total }) : t('noReceipt'), t(verified ? 'receiptAccepted' : count || task.state === 'completed' ? 'receiptIncomplete' : 'noReceipt')];
  if (fingerprints.get($('receipt-summary')) !== summary.join('\n')) {
    $('receipt-summary').replaceChildren(element('strong', '', summary[0]), element('p', '', summary[1]));
    fingerprints.set($('receipt-summary'), summary.join('\n'));
  }
  reconcile($('receipt-list'), rows.map((row, index) => ({ row, index })), item => `${task.id}:${item.index}`, () => {
    const node = element('div', 'receipt-entry');
    node.append(element('p'), element('a', 'receipt-link'), element('span', 'muted'));
    const details = document.createElement('details');
    details.append(element('summary', '', t('receiptRecord')), element('pre', 'raw-data'));
    node.append(details);
    return node;
  }, (node, { row, index }) => {
    const present = row.receipt && typeof row.receipt === 'object' && !Array.isArray(row.receipt);
    text(node.firstElementChild, typeof row.key === 'string' ? row.key : t('receiptItem', { index: index + 1 }));
    const link = node.querySelector('a');
    const details = node.querySelector('details');
    details.id = `receipt-${task.id}-${index}`;
    link.href = `#${details.id}`;
    link.dataset.action = 'open-receipt';
    link.dataset.id = details.id;
    link.hidden = !present;
    text(link, t('viewReceipt'));
    node.querySelector('.muted').hidden = !!present;
    text(node.querySelector('.muted'), t('receiptMissing'));
    details.hidden = !present;
    text(node.querySelector('pre'), present ? dataText(row.receipt) : '');
  });
  $('raw-result').hidden = task.result === null;
  if (task.result !== null) text($('raw-result-data'), dataText(task.result));
}

function renderDetail() {
  const task = currentTask();
  $('detail-empty').hidden = !!task;
  $('detail-content').hidden = !task;
  if (!task) return;
  const agent = agentFor(task);
  text($('detail-title'), task.title);
  badge($('detail-status'), task);
  $('detail-error').hidden = !task.error;
  text($('detail-error'), task.error ?? '');
  const dependencies = element('div');
  for (const id of task.dependsOn) {
    const prior = snapshot.tasks.find(item => item.id === id);
    const link = element('a', 'dependency-link', prior ? `${prior.title} · ${statusLabel(prior)}` : id);
    link.href = `#task=${encodeURIComponent(id)}`;
    link.dataset.action = 'select-task';
    link.dataset.id = id;
    dependencies.append(link);
  }
  const taskLink = element('a', 'mono', task.id);
  taskLink.href = `#task=${encodeURIComponent(task.id)}`;
  metadata($('detail-meta'), [
    ['chooseAgent', agent?.name ?? t('unknownAgent')],
    ['stage', ['approval', 'decision'].includes(taskStatusKey(task)) || task.state === 'completed' ? statusLabel(task)
      : stageKeys[task.stage] ? t(stageKeys[task.stage]) : /[\u3400-\u9fff]/u.test(task.stage) ? task.stage : t('stageUnknown')],
    ['project', agent?.project ?? t('notAvailable')],
    ['model', agent?.model ?? t('notAvailable')],
    ['createdAt', formatTime(task.createdAt)], ['updatedAt', formatTime(task.updatedAt)],
    ['taskId', taskLink], ['runId', task.runId ?? t('notAvailable')],
    ['childId', task.childId ?? t('notAvailable')], ['dependencies', task.dependsOn.length ? dependencies : t('none')],
  ]);
  renderReceipts(task);
  const directory = exportPaths.get(task.id);
  $('export-result').hidden = !directory;
  if ($('export-directory').value !== (directory ?? '')) $('export-directory').value = directory ?? '';
  reconcile($('messages'), task.messages.map((message, index) => ({ ...message, index })), m => `${task.id}:${m.index}`, () => {
    const node = element('article', 'message');
    const header = element('div', 'message-header');
    header.append(element('span'), element('time'));
    node.append(header, element('p'));
    return node;
  }, (node, message) => {
    const names = { user: t('fromUser'), human: t('fromUser'), system: t('fromSystem'), agent: t('fromAgent') };
    text(node.querySelector('span'), names[message.from] ?? snapshot.agents.find(a => a.id === message.from)?.name ?? message.from);
    text(node.querySelector('time'), formatTime(message.time));
    node.querySelector('time').dateTime = message.time;
    text(node.querySelector('p'), message.text);
  });
  if (!task.messages.length) $('messages').append(element('p', 'muted', t('noMessages')));
  const events = snapshot.events.filter(event => event.taskId === task.id);
  reconcile($('task-logs'), events, event => event.seq, () => {
    const node = element('li', 'log-entry');
    node.append(element('time'), element('p'));
    return node;
  }, (node, event) => {
    const time = node.querySelector('time');
    time.dateTime = event.time;
    text(time, formatTime(event.time));
    text(node.querySelector('p'), event.detail);
  });
  if (!events.length) $('task-logs').append(element('li', 'muted', t('noLogs')));
  updateControls();
}

function renderAgents() {
  $('agent-empty').hidden = snapshot.agents.length > 0;
  reconcile($('agent-list'), snapshot.agents, agent => agent.id, agent => {
    const node = element('article', 'panel agent-card');
    const heading = element('div', 'section-heading');
    heading.append(element('h3'), element('span', 'badge'));
    const actions = element('div', 'actions');
    actions.append(button(t('useAgent'), 'use-agent', agent.id), button(t('removeAgent'), 'ask-remove', agent.id, 'button subtle danger'));
    const confirm = element('div', 'remove-confirm');
    confirm.hidden = true;
    confirm.append(element('p', '', t('removeHint')));
    const confirmActions = element('div', 'actions');
    confirmActions.append(button(t('confirmRemove'), 'remove-agent', agent.id, 'button danger'), button(t('keepAgent'), 'keep-agent', agent.id, 'button subtle'));
    confirm.append(confirmActions);
    node.append(heading, element('dl', 'metadata'), element('p', 'field-hint'), actions, confirm);
    return node;
  }, (node, agent) => {
    text(node.querySelector('h3'), agent.name);
    text(node.querySelector('.badge'), t(agent.enabled ? 'enabled' : 'disabled'));
    node.querySelector('.badge').dataset.tone = agent.enabled ? 'success' : '';
    metadata(node.querySelector('.metadata'), [['project', agent.project], ['model', agent.model], ['controlPath', agent.controlPath], ['planTasks', t('planTaskCount', { count: agent.taskCount })]]);
    text(node.querySelector('.field-hint'), t(agent.offline ? 'offlineModel' : 'ordinaryModel'));
  });
  updateControls();
}

function render() {
  text($('nav-task-count'), snapshot.tasks.length);
  text($('nav-agent-count'), snapshot.agents.length);
  renderAgentSelect();
  renderDependencies();
  renderTaskList();
  renderDetail();
  renderAgents();
}

function updateControls() {
  const available = canAct();
  const task = currentTask();
  const selectedAgent = snapshot?.agents.find(a => a.id === $('task-agent').value);
  $('offline-example').disabled = !available || busy.has('offline');
  text($('offline-example'), t(busy.has('offline') ? 'offlinePending' : 'offline'));
  $('task-agent').disabled = !available || !snapshot?.agents.some(a => a.enabled);
  $('task-submit').disabled = !available || !agentCanRun(selectedAgent) || busy.has('submit');
  text($('task-submit'), t(busy.has('submit') ? 'submitting' : 'submit'));
  $('agent-submit').disabled = !available || busy.has('agent-add');
  text($('agent-submit'), t(busy.has('agent-add') ? 'addingAgent' : 'addAgent'));
  if (task) {
    const running = !terminal.has(task.state);
    $('cancel-task').hidden = !running;
    $('cancel-task').disabled = !available || task.state === 'cancelling' || busy.has(`cancel:${task.id}`);
    text($('cancel-task'), t(task.state === 'queued' ? 'cancelQueued' : task.state === 'cancelling' ? 'cancelling' : 'cancel'));
    $('retry-task').hidden = running || task.state === 'completed';
    $('retry-task').disabled = !available || !agentCanRun(agentFor(task)) || busy.has(`retry:${task.id}`);
    text($('retry-task'), t(busy.has(`retry:${task.id}`) ? 'retryPending' : 'retryTask'));
    const receipts = acceptance(task);
    $('view-verification').hidden = !receipts.hasReceipts;
    $('export-task').disabled = !available || !receipts.verified || busy.has(`export:${task.id}`);
    text($('export-task'), t(busy.has(`export:${task.id}`) ? 'exporting' : 'export'));
    text($('detail-action-hint'), running ? t('cancelHint') : task.state === 'completed' ? '' : t('retryHint'));
    $('message-text').disabled = !available || task.state !== 'queued' || busy.has(`message:${task.id}`);
    $('message-send').disabled = !available || task.state !== 'queued' || busy.has(`message:${task.id}`);
    text($('message-send'), t(busy.has(`message:${task.id}`) ? 'sending' : 'send'));
  }
  for (const card of $('agent-list').children) {
    const agent = snapshot?.agents.find(a => a.id === card.dataset.key);
    card.querySelector('[data-action="use-agent"]').disabled = !available || !agent?.enabled;
    for (const node of card.querySelectorAll('[data-action="ask-remove"], [data-action="remove-agent"]')) node.disabled = !available || !agent?.enabled || busy.has(`remove:${agent?.id}`);
    card.querySelector('.remove-confirm').hidden = confirmingAgent !== agent?.id;
  }
}

function switchView(next) {
  view = next;
  $('tasks-view').hidden = view !== 'tasks';
  $('agents-view').hidden = view !== 'agents';
  text($('page-title'), t(view === 'tasks' ? 'tasksHeading' : 'agentsHeading'));
  $('show-dispatch').hidden = view !== 'tasks';
  for (const node of document.querySelectorAll('[data-view]')) {
    if (node.dataset.view === view) node.setAttribute('aria-current', 'page');
    else node.removeAttribute('aria-current');
  }
}

function setDispatchOpen(open) {
  $('dispatch-panel').hidden = !open;
  $('show-dispatch').setAttribute('aria-expanded', String(open));
}

function showVerification() {
  const heading = $('receipt-title');
  heading.focus({ preventScroll: true });
  heading.scrollIntoView({ block: 'start' });
}

function selectTask(id, focus = false, verification = false) {
  if (selectedId) messageDrafts.set(selectedId, $('message-text').value);
  selectedId = id;
  $('message-text').value = messageDrafts.get(id) ?? '';
  formError('message-error');
  setFieldError($('message-text'));
  $('raw-result').open = false;
  switchView('tasks');
  const task = currentTask();
  const showReceipts = verification && task && acceptance(task).hasReceipts;
  history.replaceState(null, '', `#${showReceipts ? 'verification' : 'task'}=${encodeURIComponent(id)}`);
  renderTaskList();
  renderDetail();
  if (showReceipts) showVerification();
  else if (focus && task) {
    $('detail-title').focus({ preventScroll: true });
    if (matchMedia('(max-width: 1000px)').matches) $('task-detail').scrollIntoView({ block: 'start' });
  }
}

function selectResult(value) {
  if (value && typeof value.id === 'string') {
    pendingSelection = { id: value.id };
    filter = 'all';
  }
}

function taskFields() {
  return { agentId: $('task-agent').value, title: $('task-title').value.trim(), dependsOn: Array.from(document.querySelectorAll('input[name="dependsOn"]:checked'), input => input.value) };
}

async function initialize() {
  const desktop = window.hippoComposer;
  const settings = await request('/api', { op: 'desktop.options' }, 2500).catch(() => null);
  observeMaterial(settings?.options);
  glassRows();
  const locale = settings?.options.language === 'en' ? 'en' : 'zh-CN';
  document.documentElement.lang = locale;
  desktop?.setWindowLanguage?.(locale);
  for (const node of document.querySelectorAll('[data-i18n]')) text(node, t(node.dataset.i18n));
  for (const node of document.querySelectorAll('[data-i18n-placeholder]')) node.setAttribute('placeholder', t(node.dataset.i18nPlaceholder));
  for (const node of document.querySelectorAll('[data-i18n-aria]')) node.setAttribute('aria-label', t(node.dataset.i18nAria));
  document.title = t('appName');
  $('connection-state').title = location.origin;
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  let theme = settings?.options.theme ?? 'dark';
  if (!settings?.customized.includes('theme')) {
    try {
      const saved = sessionStorage.getItem('hippo-appearance') ?? localStorage.getItem('hippo-theme');
      if (['dark', 'light', 'system'].includes(saved)) theme = saved;
    }
    catch (error) { /* Storage may be disabled; the current window still keeps its theme. */ }
  }
  const themeToggle = $('theme-toggle');
  function applyTheme() {
    const resolved = theme === 'system' ? (scheme.matches ? 'dark' : 'light') : theme;
    document.documentElement.dataset.theme = resolved;
    desktop?.setWindowTheme?.(resolved);
    text(themeToggle, t(resolved === 'dark' ? 'themeLight' : 'themeDark'));
  }
  applyTheme();
  scheme.addEventListener('change', applyTheme);
  let themeSave = Promise.resolve();
  themeToggle.addEventListener('click', () => {
    revealTheme(themeToggle, () => {
      const choice = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      theme = choice;
      applyTheme();
      try { localStorage.setItem('hippo-theme', choice); }
      catch (error) { /* A failed preference write does not change the in-memory theme. */ }
      themeSave = themeSave.then(async () => {
        const { revision } = await request('/api', { op: 'desktop.options' }, 2500);
        await request('/api', { op: 'desktop.save', revision, values: { theme: choice } }, 2500);
      }).catch(error => notify(error.message, true));
    });
  });
  $('dismiss-notification').addEventListener('click', () => { $('notification').hidden = true; });
  $('refresh').addEventListener('click', () => { void refresh(); });
  $('show-dispatch').addEventListener('click', () => {
    const open = $('dispatch-panel').hidden;
    setDispatchOpen(open);
    if (open) ($('task-agent').disabled ? $('task-title') : $('task-agent')).focus();
  });
  $('task-agent').addEventListener('change', renderSelectedAgent);
  $('dependency-options').addEventListener('change', dependencyCount);
  installFieldValidation();
  document.addEventListener('input', event => {
    if (event.target.id === 'message-text' && selectedId) messageDrafts.set(selectedId, event.target.value);
  });
  document.addEventListener('click', event => {
    const target = event.target.closest('button, a');
    if (!target || target.disabled) return;
    if (target.dataset.view) switchView(target.dataset.view);
    if (target.dataset.filter) { filter = target.dataset.filter; renderTaskList(); }
    const { action, id } = target.dataset;
    if (!action) return;
    event.preventDefault();
    if (action === 'select-task') selectTask(id, true);
    if (action === 'open-receipt') {
      const details = $(id);
      details.open = true;
      details.querySelector('summary').focus();
    }
    if (action === 'use-agent') {
      switchView('tasks');
      setDispatchOpen(true);
      $('task-agent').value = id;
      renderSelectedAgent();
      $('task-title').focus();
    }
    if (action === 'ask-remove' || action === 'keep-agent') {
      confirmingAgent = action === 'ask-remove' ? id : null;
      updateControls();
      target.closest('.agent-card').querySelector(action === 'ask-remove' ? '[data-action="keep-agent"]' : '[data-action="ask-remove"]').focus();
    }
    if (action === 'remove-agent') void operate(`remove:${id}`, { op: 'agent.remove', agentId: id }, () => {
      confirmingAgent = null;
      notify(t('agentRemoved'));
    });
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && confirmingAgent) {
      const id = confirmingAgent;
      confirmingAgent = null;
      updateControls();
      Array.from($('agent-list').children).find(card => card.dataset.key === id)?.querySelector('[data-action="ask-remove"]').focus();
    }
  });
  $('empty-task-action').addEventListener('click', () => {
    if (snapshot?.tasks.length) { filter = 'all'; renderTaskList(); }
    else { switchView('agents'); $('agent-name').focus(); }
  });
  $('back-to-tasks').addEventListener('click', () => {
    const row = Array.from($('task-list').children).find(node => node.dataset.id === selectedId);
    if (row) row.focus();
    else $('task-list-title').scrollIntoView({ block: 'start' });
  });
  $('offline-example').addEventListener('click', () => {
    const before = new Set(snapshot?.agents.map(a => a.id));
    void operate('offline', { op: 'offline.example' }, value => {
      const agent = value?.agents?.find(a => !before.has(a.id) && a.enabled) ?? value?.agents?.find(a => a.offline && a.enabled);
      switchView('tasks');
      setDispatchOpen(true);
      if (agent) { $('task-agent').value = agent.id; renderSelectedAgent(); }
      notify(t('offlineReady'));
      $('task-title').focus();
    });
  });
  $('task-form').addEventListener('submit', event => {
    event.preventDefault();
    const fields = taskFields();
    if (!snapshot?.agents.some(a => a.id === fields.agentId && a.enabled)) return invalid($('task-agent'), t('requiredAgent'));
    if (!fields.title) return invalid($('task-title'), t('requiredTitle'));
    const fingerprint = JSON.stringify(fields);
    if (taskRequest?.fingerprint !== fingerprint) taskRequest = { fingerprint, id: crypto.randomUUID() };
    void operate('submit', { op: 'task.submit', ...fields, requestId: taskRequest.id }, value => {
      selectResult(value);
      if (JSON.stringify(taskFields()) === fingerprint) {
        $('task-title').value = '';
        for (const input of document.querySelectorAll('input[name="dependsOn"]')) input.checked = false;
        dependencyCount();
        taskRequest = null;
      }
      notify(t('taskSubmitted'));
    }, 'task-error');
  });
  $('agent-form').addEventListener('submit', event => {
    event.preventDefault();
    const name = $('agent-name').value.trim();
    const controlPath = $('control-path').value.trim();
    if (!name) return invalid($('agent-name'), t('required'));
    if (!/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(controlPath)) return invalid($('control-path'), t('requiredPath'));
    void operate('agent-add', { op: 'agent.add', name, controlPath }, () => {
      if ($('agent-name').value.trim() === name && $('control-path').value.trim() === controlPath) $('agent-form').reset();
      notify(t('agentAdded'));
    }, 'agent-error');
  });
  $('cancel-task').addEventListener('click', () => {
    const task = currentTask();
    if (task) void operate(`cancel:${task.id}`, { op: 'task.cancel', taskId: task.id }, () => notify(t('cancelRequested')));
  });
  $('retry-task').addEventListener('click', () => {
    const task = currentTask();
    if (!task) return;
    if (!retryRequests.has(task.id)) retryRequests.set(task.id, crypto.randomUUID());
    void operate(`retry:${task.id}`, { op: 'task.retry', taskId: task.id, requestId: retryRequests.get(task.id) }, value => {
      retryRequests.delete(task.id);
      selectResult(value);
      notify(t('retried'));
    });
  });
  $('view-verification').addEventListener('click', () => {
    const task = currentTask();
    if (!task || !acceptance(task).hasReceipts) return;
    history.replaceState(null, '', `#verification=${encodeURIComponent(task.id)}`);
    showVerification();
  });
  $('export-task').addEventListener('click', () => {
    const task = currentTask();
    if (task) void operate(`export:${task.id}`, { op: 'task.export', taskId: task.id }, value => {
      if (typeof value?.directory !== 'string' || !value.directory) throw new ApiError(t('invalidResponse'));
      exportPaths.set(task.id, value.directory);
      renderDetail();
      notify(t('exportReady'));
    });
  });
  $('copy-export').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('export-directory').value); notify(t('copied')); }
    catch (error) { $('export-directory').focus(); $('export-directory').select(); notify(t('copyFailed'), true); }
  });
  $('message-form').addEventListener('submit', event => {
    event.preventDefault();
    const task = currentTask();
    const message = $('message-text').value.trim();
    if (!task || task.state !== 'queued') return;
    if (!message) return invalid($('message-text'), t('requiredMessage'));
    void operate(`message:${task.id}`, { op: 'task.message', taskId: task.id, text: message }, () => {
      if ((messageDrafts.get(task.id) ?? '').trim() === message) messageDrafts.delete(task.id);
      if (selectedId === task.id && $('message-text').value.trim() === message) $('message-text').value = '';
      notify(t('messageSent'));
    }, 'message-error');
  });
  function readHash() {
    const match = /^#(task|verification)=(.+)$/u.exec(location.hash);
    if (!match) return;
    try {
      const id = decodeURIComponent(match[2]), verification = match[1] === 'verification';
      if (snapshot?.tasks.some(task => task.id === id)) selectTask(id, false, verification);
      else pendingSelection = { id, verification };
    } catch (error) { /* A malformed bookmark must not prevent snapshot loading. */ }
  }
  readHash();
  window.addEventListener('hashchange', readHash);
  function stop() {
    disposed = true;
    clearTimeout(pollTimer);
    for (const controller of controllers) controller.abort();
  }
  window.addEventListener('pagehide', stop);
  window.addEventListener('beforeunload', stop);
  window.addEventListener('pageshow', event => {
    if (event.persisted && disposed) { disposed = false; void poll(); }
  });
  void poll();
}

void initialize();
