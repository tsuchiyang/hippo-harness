/** Keep reply actions beside their message, with a single shared menu and statistics dialog. */
export function replyActions({ $, el, glyph, copy, request, readReaction, writeReaction, branch, canBranch, handoff }) {
  const menu = $('reply-menu');
  const hooks = $('reply-hooks');
  const records = new WeakMap();
  const feedbackTimers = new WeakMap();
  let trigger = null;
  let hookFocus = null;
  let hookRequest;

  function label(button, text) {
    button.title = text;
    button.setAttribute('aria-label', text);
  }

  function iconButton(name, text) {
    const button = el('button', 'reply-icon');
    button.type = 'button';
    button.append(glyph(name));
    label(button, text);
    return button;
  }

  function feedback(bar, text) {
    const node = bar.querySelector('.reply-feedback');
    clearTimeout(feedbackTimers.get(bar));
    node.textContent = text;
    bar.classList.add('has-feedback');
    feedbackTimers.set(bar, setTimeout(() => {
      node.textContent = '';
      bar.classList.remove('has-feedback');
    }, 2100));
  }

  function showReaction(bar) {
    const reaction = readReaction(records.get(bar));
    for (const control of bar.querySelectorAll('[data-reaction]')) {
      control.setAttribute('aria-pressed', String(control.dataset.reaction === reaction));
    }
    bar.classList.toggle('has-reaction', Boolean(reaction));
  }

  function create() {
    const bar = el('div', 'reply-actions');
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', '回复操作');
    const duplicate = iconButton('reply-copy', '复制回复');
    duplicate.onclick = async () => {
      try {
        await copy(records.get(bar).text);
        feedback(bar, '已复制');
      } catch {
        feedback(bar, '复制失败，请重试。');
      }
    };
    bar.append(duplicate);
    for (const [value, title] of [['up', '赞同回复'], ['down', '不赞同回复']]) {
      const button = iconButton('reply-thumb', title);
      button.dataset.reaction = value;
      button.setAttribute('aria-pressed', 'false');
      button.onclick = async () => {
        const saved = writeReaction(records.get(bar), value);
        showReaction(bar);
        if (!await saved) feedback(bar, '未能保存反馈。');
      };
      bar.append(button);
    }
    const more = iconButton('reply-more', '更多回复操作');
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-controls', 'reply-menu');
    more.setAttribute('aria-expanded', 'false');
    more.popoverTargetElement = menu;
    more.onclick = event => {
      event.preventDefault();
      openMenu(more);
    };
    bar.append(more);
    const status = el('span', 'reply-feedback');
    status.setAttribute('role', 'status');
    bar.append(status);
    return bar;
  }

  function update(bar, record) {
    records.set(bar, record);
    bar.hidden = !record.text;
    showReaction(bar);
  }

  function closeMenu(focus = false) {
    const button = trigger;
    trigger = null;
    button?.setAttribute('aria-expanded', 'false');
    button?.closest('.reply-actions')?.classList.remove('menu-open');
    if (menu.matches(':popover-open')) menu.hidePopover();
    if (focus) button?.focus();
  }

  function placeMenu() {
    if (!trigger || !menu.matches(':popover-open')) return;
    if (!trigger.isConnected) { closeMenu(); return; }
    const anchor = trigger.getBoundingClientRect();
    const panel = menu.getBoundingClientRect();
    const gap = 7, inset = 8;
    const maxX = document.documentElement.clientWidth - panel.width - inset;
    const maxY = innerHeight - panel.height - inset;
    const below = anchor.bottom + gap <= maxY;
    menu.dataset.side = below ? 'below' : 'above';
    const y = below ? anchor.bottom + gap : anchor.top - panel.height - gap;
    menu.style.left = Math.max(inset, Math.min(anchor.left, maxX)) + 'px';
    menu.style.top = Math.max(inset, Math.min(y, maxY)) + 'px';
  }

  function openMenu(button) {
    const same = trigger === button && menu.matches(':popover-open');
    closeMenu();
    if (same) return;
    trigger = button;
    const record = records.get(button.closest('.reply-actions'));
    forkItem.hidden = record.allowBranch === false;
    saveItem.hidden = proposalItem.hidden = !record.chat;
    forkItem.disabled = forkItem.hidden || !canBranch();
    button.setAttribute('aria-expanded', 'true');
    button.closest('.reply-actions').classList.add('menu-open');
    menu.showPopover({ source: button });
    placeMenu();
    (record.chat ? saveItem : forkItem.disabled ? statsItem : forkItem).focus();
  }

  function menuItem(icon, text, action) {
    const button = el('button', 'reply-menu-item');
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.append(glyph(icon), el('span', '', text));
    button.onclick = action;
    menu.append(button);
    return button;
  }
  function useReply(proposal) {
    const record=records.get(trigger?.closest('.reply-actions'));
    closeMenu();
    if(record?.chat)void handoff(record,proposal);
  }
  const saveItem=menuItem('file','存为交接文稿',()=>useReply(false));
  const proposalItem=menuItem('list','记为模型建议',()=>useReply(true));
  const forkItem = menuItem('reply-fork', '从此处分支到新对话', async () => {
    const bar = trigger?.closest('.reply-actions');
    if (!bar) return;
    closeMenu(true);
    try {
      await branch(records.get(bar));
    } catch (error) {
      feedback(bar, error.message || '无法创建对话分支。');
    }
  });
  const statsItem = menuItem('reply-hook', '钩子统计信息', () => {
    const button = trigger;
    const record = records.get(button?.closest('.reply-actions'));
    closeMenu();
    if (record) void loadHooks(record, button);
  });

  menu.addEventListener('toggle', () => {
    if (!menu.matches(':popover-open')) closeMenu();
  });
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeMenu(true);
    }
    if (event.key === 'Tab') closeMenu(true);
    if (['ArrowDown','ArrowUp','Home','End'].includes(event.key)) {
      event.preventDefault();
      const items = [...menu.querySelectorAll('button:enabled:not([hidden])')];
      const index = items.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    }
  });
  document.addEventListener('scroll', () => closeMenu(), { capture: true, passive: true });
  window.addEventListener('resize', placeMenu, { passive: true });
  hooks.addEventListener('close', () => {
    hookRequest?.abort();
    hookFocus?.focus();
    hookFocus = null;
  });

  function renderHooks(value) {
    const note = $('reply-hooks-status');
    const details = $('reply-hooks-details');
    if (!value.available) { note.textContent = '这条回复暂无可读取的原生钩子记录。'; return; }
    if (!Array.isArray(value.rows)) {
      note.textContent = '回复所属的执行窗口';
      const text = value.record?.text;
      details.append(text ? el('pre', 'inspector-output', text) : el('p', 'panel-note', '此范围内没有钩子调用。'));
      if (text && text.length < value.record.length) details.append(el('p', 'panel-note', '完整记录可在设置的钩子页查看。'));
      return;
    }
    note.textContent = value.scope === 'turn' ? '回复所属的执行轮次' : '回复所属的执行窗口';
    if (!value.rows.length) { details.append(el('p', 'panel-note', '此范围内没有钩子调用。')); return; }
    const list = el('div', 'hook-stat-list');
    for (const row of value.rows) {
      const dialect = row.dialect === 'codex' ? 'Codex' : row.dialect === 'claude-code' ? 'Claude Code' : row.dialect;
      const section = el('section', 'hook-stat-row');
      section.append(el('h3', '', row.point), el('p', 'panel-note', dialect));
      const counts = el('dl', 'hook-stat-counts');
      for (const [caption, amount] of [['调用',row.invoked],['待返回',row.invoked-row.returned],['拦截',row.blocked],['失败',row.failed]]) {
        const cell = el('div');
        cell.append(el('dt', '', caption), el('dd', '', String(amount)));
        counts.append(cell);
      }
      section.append(counts);
      list.append(section);
    }
    details.append(list);
  }

  async function loadHooks(record, sourceButton) {
    hookRequest?.abort();
    const controller = new AbortController();
    hookRequest = controller;
    hookFocus = sourceButton;
    $('reply-hooks-status').textContent = '正在读取钩子记录…';
    $('reply-hooks-details').replaceChildren();
    if (!hooks.open) hooks.showModal();
    try {
      const value = await request({ op: 'task.hook-summary', taskId: record.taskId, index: record.index }, controller.signal);
      if (!controller.signal.aborted) renderHooks(value);
    } catch (error) {
      if (!controller.signal.aborted) $('reply-hooks-status').textContent = error.message || '无法读取钩子记录。';
    }
  }

  return { create, update, closeMenu };
}
