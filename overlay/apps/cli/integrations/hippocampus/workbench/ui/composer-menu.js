/** Composer inputs and the live DSH permission selector share anchored, light-dismiss menus. */
import { numberStepper, setFieldError, validateFields } from './form-controls.js';
import { bundleCopy } from './extensions-catalog.js';
import { catalogTextNode } from './language.js';

export function composerMenu({ $, el, glyph, desktop, attachmentEndpoint, request, state, saveDraft, choosePermission,
  setPlan, selectProject, browseProject, references, capabilities, managePlugins, usePlugin, feedback }) {
  const addTrigger = $('attach-file'), permissionTrigger = $('composer-permission');
  const addMenu = $('composer-add-menu'), permissionMenu = $('composer-permission-menu');
  const modelTrigger = $('composer-model'), modelMenu = $('composer-model-menu');
  const modelField = $('model'), effortField = $('reasoning-effort');
  const modelPicker = $('model-menu-picker'), modelDetail = $('model-menu-detail'), modelBack = $('model-menu-back');
  const modelSections = [$('model-connection-options'), $('budget-options')];
  const dialog = $('composer-tool-dialog'), fields = $('composer-tool-fields'), confirm = $('composer-tool-confirm');
  const note = $('composer-tool-note'), context = $('composer-context');
  let popup, anchor, catalog, dialogAction, dialogAnchor, dialogBusy = false, contextSignature, descriptionId = 0;
  let modelSection;
  const presets = {
    'read-only': ['只读', '仅可查看', '查看文件。修改或超出权限的操作需审批。'],
    'workspace-write': ['工作区', '工作区内修改', '可在项目内工作，申请外部权限时询问你。'],
    'danger-full-access': ['完全权限', '完全权限', '允许访问当前账号可用的文件与网络，无逐项审批。'],
    auto: ['自动审查', '自动审查', '由已启用的 DSH 审查模型判断工具调用。'],
    custom: ['自定义', '自定义', '此会话正在使用自定义权限。'],
  };
  const messageOf = error => String(error?.message || '操作未能完成').replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '');
  const objectiveStates = { active: '续行中', paused: '已暂停', blocked: '遇到阻塞', complete: '已完成' };
  const nameOf = item => item.name === 'Sketch.png' ? '草图' : item.name;
  function activeItems(menu) { return [...menu.querySelectorAll('[role^=menuitem]:enabled')]; }
  function label(text) { return el('p', 'composer-menu-label', text); }
  function item(icon, title, description, handler, options = {}) {
    const button = el('button', 'composer-menu-item');
    button.type = 'button';
    button.disabled = Boolean(options.disabled);
    button.setAttribute('role', options.role || 'menuitem');
    const published = title instanceof Text;
    if (!published) button.setAttribute('aria-label', title);
    if (options.checked !== undefined) button.setAttribute('aria-checked', String(options.checked));
    const words = el('span', 'composer-menu-copy');
    const caption=el('span');
    caption.append(title);
    if(published){
      caption.id='composer-plugin-name-'+ ++descriptionId;
      button.setAttribute('aria-labelledby',caption.id);
    }
    words.append(caption);
    if (description) {
      const detail = el('small', '', description);
      detail.id = 'composer-menu-detail-' + ++descriptionId;
      button.setAttribute('aria-describedby', detail.id);
      words.append(detail);
    }
    button.append(glyph(icon), words);
    if (options.checked) button.append(glyph('check'));
    if (options.id) button.id = options.id;
    button.onclick = () => {
      close(true);
      void Promise.resolve().then(handler).catch(error => feedback(messageOf(error)));
    };
    return button;
  }
  function close(returnFocus = false) {
    const menu = popup, button = anchor;
    popup = anchor = undefined;
    button?.setAttribute('aria-expanded', 'false');
    if (menu?.matches(':popover-open')) menu.hidePopover();
    if (returnFocus) button?.focus({ preventScroll: true });
  }
  function position() {
    if (!popup || !anchor || !popup.matches(':popover-open')) return;
    const from = anchor.getBoundingClientRect(), margin = 10, gap = 8;
    popup.style.maxHeight = '';
    const natural = popup.getBoundingClientRect();
    const above = from.top - margin - gap, below = innerHeight - from.bottom - margin - gap;
    const up = above >= natural.height || above >= below;
    popup.dataset.side = up ? 'above' : 'below';
    popup.style.maxHeight = Math.max(60, Math.floor(up ? above : below)) + 'px';
    const box = popup.getBoundingClientRect();
    popup.style.left = Math.max(margin, Math.min(from.left, document.documentElement.clientWidth - box.width - margin)) + 'px';
    popup.style.top = Math.max(margin, up ? from.top - gap - box.height : from.bottom + gap) + 'px';
  }
  function show(menu, trigger, keyboard) {
    const same = popup === menu && menu.matches(':popover-open');
    close();
    if (same) return false;
    popup = menu;
    anchor = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    menu.showPopover({ source: trigger });
    position();
    if (keyboard) (menu.querySelector('[aria-checked=true]:enabled') || activeItems(menu)[0])?.focus({ preventScroll: true });
    return true;
  }
  function modelPage(trigger, focus) {
    const previous = modelSection;
    modelSection = trigger;
    modelPicker.hidden = Boolean(trigger);
    modelDetail.hidden = !trigger;
    for (const button of modelSections) $(button.getAttribute('aria-controls')).hidden = button !== trigger;
    if (trigger) $('model-menu-title').textContent = trigger.textContent;
    position();
    if (focus) (trigger ? modelBack : previous)?.focus({ preventScroll: true });
  }
  for (const button of modelSections) button.onclick = () => modelPage(button, true);
  modelBack.onclick = () => modelPage(undefined, true);
  for (const [trigger, menu] of [[addTrigger, addMenu], [permissionTrigger, permissionMenu], [modelTrigger, modelMenu]]) {
    // Register the trigger for native light dismissal. The click handler owns open and close.
    trigger.popoverTargetElement = menu;
    trigger.addEventListener('click', event => event.preventDefault());
    menu.addEventListener('toggle', () => {
      if (popup === menu && !menu.matches(':popover-open')) close();
    });
    menu.addEventListener('keydown', event => {
      if (menu === modelMenu) {
        if (event.key === 'Escape' && !menu.querySelector(':is(select:open)')) {
          event.preventDefault();
          if (modelSection) modelPage(undefined, true);
          else close(true);
        } else if (event.key === 'Enter' && event.target.matches('input') && !event.isComposing) {
          event.preventDefault();
          if (event.target.id === 'local-origin') $('save-origin').click();
        }
        return;
      }
      if (event.key === 'Escape' || event.key === 'Tab') {
        if (event.key === 'Escape') event.preventDefault();
        close(true);
        return;
      }
      if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
      event.preventDefault();
      const items = activeItems(menu);
      if (!items.length) return;
      const current = items.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : current < 0 ? (event.key === 'ArrowDown' ? 0 : items.length - 1)
        : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    });
  }
  document.addEventListener('scroll', event => {
    if (popup && !popup.contains(event.target)) close();
  }, { capture: true, passive: true });
  window.addEventListener('resize', position, { passive: true });
  modelTrigger.onclick = event => {
    modelPage();
    if (show(modelMenu, modelTrigger, false) && event.detail === 0) {
      const first = [modelField, effortField, modelSections[0]].find(control => !control.disabled && !control.closest('[hidden]'));
      first?.focus({ preventScroll: true });
    }
  };
  for (const trigger of [addTrigger, permissionTrigger]) {
    trigger.addEventListener('keydown', event => {
      if (!['ArrowDown','ArrowUp'].includes(event.key)) return;
      event.preventDefault();
      if (popup) activeItems(popup)[0]?.focus();
      else trigger.click();
    });
  }
  function dialogFor(trigger, title, actionText, handler, ...content) {
    dialogAnchor = trigger;
    $('composer-tool-title').textContent = title;
    fields.replaceChildren(...content);
    note.hidden = true;
    confirm.textContent = actionText;
    confirm.disabled = false;
    confirm.classList.remove('permission-risk');
    dialogAction = handler;
    dialog.showModal();
  }
  function dialogError(text) {
    note.textContent = text;
    note.hidden = !text;
  }
  $('composer-tool-close').onclick = $('composer-tool-cancel').onclick = () => { if (!dialogBusy) dialog.close(); };
  dialog.addEventListener('cancel', event => { if (dialogBusy) event.preventDefault(); });
  dialog.addEventListener('close', () => { dialogAnchor?.focus({ preventScroll: true }); dialogAnchor = undefined; });
  $('composer-tool-form').onsubmit = async event => {
    event.preventDefault();
    if (dialogBusy || confirm.disabled) return;
    dialogBusy = true;
    confirm.disabled = true;
    dialogError('');
    try { if (await dialogAction() !== false) dialog.close(); }
    catch (error) { dialogError(messageOf(error)); }
    finally { dialogBusy = false; confirm.disabled = false; }
  };
  function addAssets(id, items) {
    if (!items.length) return;
    const current = state();
    if (current.id !== id || current.locked) throw Error('原对话已切换，请在原对话中重新添加');
    const next = [...current.draft.attachments];
    const key = asset => asset.kind === 'folder' ? 'folder:' + asset.path : asset.kind + ':' + (asset.image ?? asset.file).attachmentId + ':' + asset.name;
    const keys = new Set(next.map(key));
    for (const asset of items) {
      if (!keys.has(key(asset))) { keys.add(key(asset)); next.push(asset); }
    }
    if (next.length > 6) throw Error('每条消息最多添加 6 个附件');
    saveDraft({ attachments: next });
  }
  async function upload(blob, name) {
    const response = await fetch(attachmentEndpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': blob.type || 'application/octet-stream', 'X-Hippo-Attachment-Name': encodeURIComponent(name) },
      body: blob,
    });
    const data = await response.json();
    if (!response.ok) throw Error(data?.error?.message || '未能添加附件');
    return data;
  }
  async function addLocal(kind) {
    const { id, draft } = state();
    if (desktop?.addLocal) {
      const result = await desktop.addLocal(kind, 6 - draft.attachments.length);
      const current = state();
      if (result.items.length && kind === 'folder' && !current.task && !current.project && current.id === id && !current.locked) {
        selectProject(result.items[0].path);
      }
      addAssets(id, result.items);
      if (result.error) feedback(result.error);
      return;
    }
    const picker = el('input');
    picker.type = 'file';
    picker.multiple = true;
    picker.onchange = async () => {
      try {
        if (picker.files.length > 6 - draft.attachments.length) throw Error('选中的附件超过当前可添加的数量');
        const items = [];
        for (const file of picker.files) {
          const type = ['image/png','image/jpeg','image/gif','image/webp'].includes(file.type) ? file.type : 'application/octet-stream';
          items.push(await upload(file.slice(0, file.size, type), file.name));
        }
        addAssets(id, items);
      } catch (error) { feedback(messageOf(error)); }
    };
    picker.click();
  }
  async function attachWindow() {
    const { id } = state();
    const list = el('select', 'composer-dialog-input');
    const field = el('label', '', '选择窗口');
    field.append(list);
    dialogFor(addTrigger, '附加窗口截图', '附加截图', async () => {
      addAssets(id, [await desktop.captureAttachment(list.value)]);
    }, field);
    confirm.disabled = true;
    dialogError('正在读取窗口…');
    try {
      const sources = await desktop.attachmentWindows();
      if (!dialog.open || !fields.contains(list)) return;
      for (const source of sources) list.add(new Option(source.name, source.id));
      dialogError(sources.length ? '' : '没有可附加的窗口');
      confirm.disabled = !sources.length;
      if (sources.length) list.focus();
    } catch (error) { if (dialog.open && fields.contains(list)) dialogError(messageOf(error)); }
  }
  function editObjective() {
    const { id, draft, task, professional } = state();
    const previous = draft.objective || task?.runtime?.objective;
    const objective = el('textarea', 'composer-dialog-input');
    objective.id = 'composer-goal-objective';
    objective.rows = 4;
    objective.required = true;
    objective.dataset.requiredMessage = 'goalRequired';
    objective.maxLength = 1600;
    objective.value = previous?.objective || '';
    objective.placeholder = '描述完成目标需要达到的结果';
    const objectiveField = el('div', 'form-field');
    const objectiveLabel = el('label', '', '目标');
    objectiveLabel.append(objective);
    objectiveField.append(objectiveLabel);
    const limit = el('input');
    limit.id = 'composer-goal-round-limit';
    limit.type = 'number';
    limit.min = '1';
    limit.max = '64';
    limit.required = true;
    limit.value = String(previous?.maxRounds ?? 8);
    const limitField = el('div', 'composer-round-field');
    const limitLabel = el('label', '', '自动续行上限（轮）');
    limitLabel.htmlFor = limit.id;
    const unlimited = el('button', 'composer-round-unlimited', '无上限');
    unlimited.type = 'button';
    unlimited.setAttribute('aria-controls', limit.id);
    let withoutLimit = previous?.maxRounds === null;
    const hint = el('p', 'panel-note');
    function updateRoundLimit() {
      limit.disabled = withoutLimit;
      if (withoutLimit) setFieldError(limit);
      unlimited.setAttribute('aria-pressed', String(withoutLimit));
      hint.textContent = withoutLimit
        ? '随下一条消息开始，目标达成、受阻或手动停止时结束。'
        : '随下一条消息开始，目标达成、受阻或达到上限时停止。';
    }
    unlimited.onclick = () => { withoutLimit = !withoutLimit; updateRoundLimit(); };
    updateRoundLimit();
    const roundControls = el('div', 'composer-round-controls');
    roundControls.dataset.fieldControl = '';
    roundControls.append(numberStepper(limit, { decrease: 'decreaseGoalRounds', increase: 'increaseGoalRounds' }), unlimited);
    limitField.append(limitLabel, roundControls);
    dialogFor(addTrigger, '持续目标', '加入草稿', () => {
      if (state().id !== id || state().locked) throw Error('原对话已切换，请重新设置目标');
      if (!validateFields(professional ? [objective, limit] : [objective], true)) return false;
      const maxRounds=professional?(withoutLimit?null:limit.valueAsNumber):8;
      saveDraft({ objective: { objective: objective.value.trim(), maxRounds } });
    }, objectiveField, ...(professional?[limitField,hint]:[]));
    objective.focus();
  }
  function sketch() {
    const { id } = state();
    const canvas = el('canvas', 'composer-sketch');
    canvas.width = 960;
    canvas.height = 540;
    canvas.setAttribute('aria-label', '草图画布');
    const brush = canvas.getContext('2d');
    const reset = el('button', 'underlined', '清除草图');
    reset.type = 'button';
    let drawing, lastPoint;
    function clear() {
      brush.fillStyle = '#fff';
      brush.fillRect(0, 0, canvas.width, canvas.height);
      confirm.disabled = true;
    }
    function point(event) {
      const rect = canvas.getBoundingClientRect();
      return [(event.clientX - rect.left) * canvas.width / rect.width, (event.clientY - rect.top) * canvas.height / rect.height];
    }
    canvas.onpointerdown = event => {
      if (event.button !== 0 || drawing !== undefined) return;
      drawing = event.pointerId;
      canvas.setPointerCapture(drawing);
      const [x,y] = point(event);
      lastPoint = [x,y];
      brush.lineWidth = 3.5;
      brush.lineCap = 'round';
      brush.lineJoin = 'round';
      brush.strokeStyle = '#262830';
      brush.beginPath();
      brush.moveTo(x,y);
      brush.lineTo(x + .1,y);
      brush.stroke();
      confirm.disabled = false;
    };
    canvas.onpointermove = event => {
      if (drawing !== event.pointerId) return;
      brush.beginPath();
      brush.moveTo(...lastPoint);
      lastPoint = point(event);
      brush.lineTo(...lastPoint);
      brush.stroke();
    };
    canvas.onlostpointercapture = () => { drawing = undefined; };
    reset.onclick = clear;
    dialogFor(addTrigger, '绘制草图', '附加草图', async () => {
      const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!png) throw Error('无法保存草图');
      addAssets(id, [await upload(png, 'Sketch.png')]);
    }, canvas, reset);
    clear();
  }
  async function loadPlugins(plugins) {
    try {
      const data = await request({ op: 'native.plugin-list' });
      if (!addMenu.contains(plugins)) return;
      for (const bundle of data.bundles.filter(b => b.enabled && !b.readOnlyReason).slice(0, 12)) {
        plugins.prepend(item('skills',catalogTextNode(bundleCopy(bundle).title,bundle.name),'在当前草稿中引用',()=>usePlugin(bundle.name)));
      }
      position();
    } catch { /* The management entry can show a connection error. */ }
  }
  addTrigger.onclick = event => {
    if (popup === addMenu) { close(); return; }
    const model = state();
    const full = model.draft.attachments.length >= 6;
    const plugins = el('div', 'composer-menu-group');
    plugins.append(item('skills', '管理插件', '', managePlugins));
    const folderBtn = $('folder');
    const canSwitchProject = folderBtn && !folderBtn.disabled && !folderBtn.hidden;
    const projectLeaf = model.project ? model.project.replace(/[\\/]+$/u, '').split(/[\\/]/u).pop() : '';
    addMenu.replaceChildren(label('添加'),
      item('paperclip', '添加文件', '', () => addLocal('file'), { disabled: full }),
      item('box', '引用上下文', '@', references),
      item('folder', '添加文件夹', '', () => addLocal('folder'), { disabled: full || (model.task && !model.project) || !desktop?.addLocal }),
      ...(canSwitchProject ? [item('folder', projectLeaf ? '切换项目文件夹' : '选择项目文件夹', projectLeaf || '为当前新任务绑定项目目录', () => folderBtn.click())] : []),
      item('window', '附加窗口截图', '', attachWindow, { disabled: full || !desktop?.attachmentWindows }),
      ...(!model.chat ? [item('goal', '持续目标', '为接下来的工作设定目标', editObjective, { disabled: !model.native }),
      item('plan', '计划模式', '先拟定计划，再执行', () => setPlan(!model.plan),
        { id: 'agent-mode', role: 'menuitemcheckbox', checked: model.plan, disabled: !model.native || model.modeBusy })] : []),
      item('sketch', '绘制草图', '', sketch, { disabled: full }),
      ...(model.task?.runtime && model.professional && !model.chat ? [item('folder', '浏览项目文件', '', browseProject)] : []),
      item('skills','查找可用能力','',capabilities),
      ...(!model.chat ? [label('插件'),plugins] : []));
    if (show(addMenu, addTrigger, event.detail === 0) && !model.chat) void loadPlugins(plugins);
  };
  function confirmPermission(value, title, description) {
    const id = state().id;
    if (!['danger-full-access','auto'].includes(value)) return choosePermission(id, value);
    const copy = el('p', 'permission-explanation', description);
    const scope = el('p', 'panel-note', '此选择仅应用于当前对话。');
    dialogFor(permissionTrigger, title, value === 'auto' ? '开启自动审查' : '开启完全权限',
      () => choosePermission(id, value), copy, scope);
    confirm.classList.add('permission-risk');
    $('composer-tool-cancel').focus();
  }
  permissionTrigger.onclick = async event => {
    if (popup === permissionMenu) { close(); return; }
    const keyboard = event.detail === 0;
    permissionMenu.replaceChildren(label('对话权限'), el('p','composer-menu-note','正在读取权限模式…'));
    show(permissionMenu, permissionTrigger, false);
    try {
      const data = await request({ op: 'native.permission-catalog' });
      if (popup !== permissionMenu) return;
      catalog = data;
      render();
      const model = state();
      const selected = model.permission || catalog.defaultPreset;
      const options = [...catalog.options];
      const assisted = options.findIndex(row => row.value === 'hippo-assisted');
      const full = options.findIndex(row => row.value === 'danger-full-access');
      if (full >= 0 && assisted > full) options.splice(full, 0, options.splice(assisted, 1)[0]);
      permissionMenu.replaceChildren(label('对话权限'), ...options.map(row => {
        const [, title, description] = presets[row.value] || [row.name, row.name, row.description];
        const control = item('shield', title, description, () => confirmPermission(row.value, title, description),
          { role: 'menuitemradio', checked: selected === row.value });
        control.dataset.permission = row.value;
        return control;
      }));
      position();
      if (keyboard) (permissionMenu.querySelector('[aria-checked=true]') || activeItems(permissionMenu)[0])?.focus({ preventScroll: true });
    } catch (error) {
      if (popup === permissionMenu) {
        permissionMenu.replaceChildren(label('对话权限'), el('p','composer-menu-note',messageOf(error)));
        position();
      }
    }
  };
  function render() {
    const model = state();
    addTrigger.disabled = model.locked;
    permissionTrigger.disabled = model.locked || !model.native || model.permissionBusy;
    modelTrigger.disabled = model.locked;
    const modelName = modelField.selectedOptions[0]?.text || '选择模型';
    const effortName = !$('effort-tool').hidden && effortField.options.length > 1
      ? effortField.selectedOptions[0]?.text || '' : '';
    if ($('composer-model-name').textContent !== modelName) $('composer-model-name').textContent = modelName;
    if ($('composer-effort-name').textContent !== effortName) $('composer-effort-name').textContent = effortName;
    $('composer-effort-name').hidden = !effortName;
    modelTrigger.title = [modelName, effortName].filter(Boolean).join(' · ');
    modelTrigger.setAttribute('aria-label', '模型与任务设置 · ' + modelTrigger.title);
    if (modelTrigger.disabled && popup === modelMenu) close();
    if (modelSection?.hidden) modelPage();
    const value = model.permission || catalog?.defaultPreset || '';
    permissionTrigger.dataset.permission = value;
    const currentLabel = model.chat || model.task?.compose.handoffReadOnly ? '只读查阅' : presets[value]?.[0] || catalog?.options.find(row => row.value === value)?.name || '权限';
    if ($('permission-label').textContent !== currentLabel) $('permission-label').textContent = currentLabel;
    permissionTrigger.title = currentLabel;
    const objective = model.task?.runtime?.objective;
    const signature = JSON.stringify([model.id, model.locked, model.plan, model.modeBusy, model.draft, objective]);
    if (signature === contextSignature) return;
    contextSignature = signature;
    const chips = model.draft.attachments.map((asset, index) => {
      const chip = el('div', 'composer-chip');
      const text = el('span', 'composer-chip-text', nameOf(asset));
      text.title = asset.name;
      const remove = el('button', 'composer-chip-close', '×');
      remove.type = 'button';
      remove.disabled = model.locked;
      remove.setAttribute('aria-label', '移除附件 ' + nameOf(asset));
      remove.onclick = () => saveDraft({ attachments: state().draft.attachments.filter((_, i) => i !== index) });
      chip.append(glyph(asset.kind === 'folder' ? 'folder' : asset.kind === 'image' ? 'window' : 'file'), text, remove);
      return chip;
    });
    if (model.plan) {
      const chip = el('button', 'composer-chip plan-chip');
      chip.type = 'button';
      chip.disabled = model.locked || model.modeBusy;
      chip.append(glyph('plan'), el('span', '', '计划模式'), el('span', 'composer-chip-close', '×'));
      chip.setAttribute('aria-label', '退出计划模式');
      chip.onclick = () => void setPlan(false);
      chips.unshift(chip);
    }
    if (model.draft.objective || objective) {
      const draft = model.draft.objective;
      const goal = draft || objective;
      const chip = el('div', 'composer-chip goal-chip');
      const button = el('button', 'composer-goal-trigger');
      button.type = 'button';
      button.disabled = model.locked || !model.native;
      button.append(glyph('goal'), el('span','composer-chip-text',goal.objective),
        el('small','goal-status', draft ? '待发送' : objectiveStates[goal.phase]));
      button.title = goal.reason || goal.objective;
      button.onclick = editObjective;
      chip.append(button);
      if (draft) {
        const remove = el('button','composer-chip-close','×');
        remove.type = 'button';
        remove.setAttribute('aria-label','移除目标草稿');
        remove.disabled = model.locked;
        remove.onclick = () => saveDraft({ objective: undefined });
        chip.append(remove);
      }
      chips.unshift(chip);
    }
    context.replaceChildren(...chips);
    context.hidden = !chips.length;
  }
  return { render, close, openBudget() {
    if (modelTrigger.disabled || modelSections[1].hidden) return;
    if (popup !== modelMenu) show(modelMenu, modelTrigger, false);
    modelPage(modelSections[1]);
  } };
}
