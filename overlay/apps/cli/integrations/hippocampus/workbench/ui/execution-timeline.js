const stages = {
  Task: '任务', Agent: 'Agent', 'Tool Call': '工具调用', Approval: '审批',
  Receipt: '回执', Verification: '验证', Delivery: '交付',
};

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label, action) {
  const node = element('button', label, 'inspect-action');
  node.type = 'button';
  node.onclick = action;
  return node;
}

function receiptView(query, row) {
  const output = element('pre', undefined, 'inspector-output');
  const panel = element('div');
  const load = button('读取原始回执', async () => {
    load.disabled = true;
    try {
      const value = await query({
        view: 'tool-receipt', operationId: row.operationId, sha256: row.receipt, offset: output.textContent.length,
      });
      output.textContent += value.text;
      load.hidden = output.textContent.length >= value.length;
      load.textContent = '读取后续内容';
    } catch (error) {
      panel.append(element('p', error.message, 'notice'));
    } finally {
      load.disabled = false;
    }
  });
  panel.append(output, load);
  return panel;
}

/** Display the Host projection for one task with an Agent filter and expandable receipts. */
export function renderExecutionTimeline(root, query, valid, selection = {}) {
  const filter = element('select');
  filter.setAttribute('aria-label', '按 Agent 查看');
  const feed = element('div', undefined, 'execution-timeline');
  const status = element('p', undefined, 'panel-note');
  status.setAttribute('role', 'status');
  const actions = element('div', undefined, 'timeline-controls');
  const refresh = button('刷新', () => render(true));
  const more = button('较早记录', () => render(false));
  const filterLabel = element('label', 'Agent ');
  filterLabel.append(filter);
  actions.append(filterLabel, refresh);
  root.append(actions, status, feed, more);
  filter.onchange = () => {
    selection.agent = filter.value;
    void render(true);
  };
  let offset = 0, requestId = 0;
  async function render(reset) {
    const id = ++requestId;
    if (reset) {
      offset = 0;
      feed.replaceChildren();
    }
    more.hidden = true;
    status.textContent = '正在读取执行记录…';
    try {
      const result = await query({ view: 'timeline', agent: selection.agent || undefined, offset });
      if (id !== requestId || !valid()) return;
      filter.replaceChildren(new Option('全部', ''), ...result.agents.map(agent => new Option(agent, agent)));
      filter.value = selection.agent || '';
      for (const row of result.rows) {
        const entry = element('details', undefined, 'inspect-item timeline-entry');
        entry.dataset.stage = row.stage;
        entry.dataset.status = row.status;
        const label = [stages[row.stage], row.status, row.detail].filter(Boolean).join(' · ');
        const time = element('time', new Date(row.time).toLocaleString());
        time.dateTime = row.time;
        const summary = element('summary');
        summary.append(time, element('span', label));
        const fields = [
          ['时间戳', row.time], ['Agent ID', row.agentId], ['Task ID', result.taskId],
          ['Tool Call ID', row.callId], ['Operation ID', row.operationId], ['Approval ID', row.approvalId],
          ['Receipt SHA-256', row.receipt],
        ];
        const metadata = element('dl');
        for (const [label, value] of fields) {
          if (value) metadata.append(element('dt', label), element('dd', value));
        }
        entry.append(summary, metadata);
        if (row.stage === 'Receipt' && row.callId && row.receipt) entry.append(receiptView(query, row));
        feed.append(entry);
      }
      offset += result.rows.length;
      more.hidden = !result.hasMore;
      status.textContent = offset ? '' : '此筛选条件下暂无执行记录。';
    } catch (error) {
      if (id === requestId && valid()) status.textContent = '暂时无法读取执行记录，请点击刷新。' + error.message;
    }
  }
  void render(true);
}
