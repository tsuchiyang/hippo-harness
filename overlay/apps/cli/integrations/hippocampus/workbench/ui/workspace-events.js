// Adapt durable DSH message, tool and run identities to the three desktop surfaces.
export function chatMessages(task,limit) {
  const rows=[];
  for(let i=task.messages.length-1;i>=0&&rows.length<limit;i--){
    const message=task.messages[i];
    if(message.from==='user'||message.from==='assistant'&&message.delivery!=='rejected')rows.push({...message,key:String(i)});
  }
  return rows.reverse();
}
export function executionEvents(task) {
  const jobs=task.runtime?.jobs||[];
  const rows=jobs.map(job=>({type:job.status==='running'?'TOOL_CALL_START':'TOOL_CALL_RESULT',id:job.id,time:job.start,
    label:job.label,actor:job.actor,state:job.status,job,output:job.output}));
  for(const [index,m] of task.messages.entries()){
    if(m.from==='tool'&&m.failed&&!jobs.some(j=>j.label===m.text&&j.start===m.time)){
      rows.push({type:'TOOL_CALL_RESULT',id:m.toolCallId||String(index),time:m.time,label:m.text,state:'failed',output:m.output});
    }
  }
  return rows.sort((a,b)=>a.time.localeCompare(b.time));
}

/** Match usage to the active route of the current conversation. */
export function workspaceMetrics(task, configuredCapacity) {
  const runtime = task?.runtime;
  const window = runtime?.windows?.at(-1)?.id ?? task?.childId;
  const model = task?.compose?.modelId;
  const result = { speed: null, cache: null, context: null };
  if (!window || !model) return result;
  const positive = value => Number.isFinite(value) && value > 0;
  let elapsed = 0, outputs = 0, decode = 0, decoded = 0, cacheInput = 0, cacheHits = 0;
  for (const sample of runtime?.charges ?? []) {
    if (sample.window !== window || sample.model !== model || sample.actor !== 'main' || sample.state !== 'observed') continue;
    if (positive(sample.output)) {
      const duration = positive(sample.requestMs) ? sample.requestMs : Date.parse(sample.end) - Date.parse(sample.start);
      if (positive(duration)) { elapsed += duration; outputs += sample.output; }
      if (positive(sample.decodeMs)) { decode += sample.decodeMs; decoded += sample.output; }
    }
    if (positive(sample.input) && Number.isSafeInteger(sample.cached) && sample.cached >= 0 && sample.cached <= sample.input) {
      cacheInput += sample.input;
      cacheHits += sample.cached;
    }
    if (Number.isSafeInteger(sample.input) && sample.input >= 0) {
      const decision = sample.decision;
      const limit = ['provider', 'settings'].includes(decision?.capacitySource) && positive(decision.capacity)
        ? decision.capacity : positive(sample.contextWindow) ? sample.contextWindow : configuredCapacity;
      result.context = positive(limit) ? { used: sample.input, limit } : null;
    }
  }
  if (decode || elapsed) result.speed = { tokensPerSecond: (decode ? decoded / decode : outputs / elapsed) * 1000, decoded: decode > 0 };
  if (cacheInput) result.cache = { hits: cacheHits, input: cacheInput };
  return result;
}

export function receiptSummary(task, expected) {
  const report = task.result?.report;
  const rows = Array.isArray(report?.tasks) ? report.tasks.filter(row => row && typeof row === 'object' && !Array.isArray(row)) : [];
  const total = expected ?? rows.length;
  const count = rows.filter(row => row.state === 'committed' && row.receipt?.status === 'committed'
    && typeof row.taskId === 'string' && row.receipt.task_id === row.taskId
    && typeof row.receipt.commit_id === 'string' && row.receipt.commit_id.length > 0).length;
  const hasReceipts = rows.some(row => row.receipt && typeof row.receipt === 'object' && !Array.isArray(row.receipt));
  return { rows, count, total, hasReceipts, verified: task.state === 'completed' && task.result?.ok === true
    && report?.status === 'completed' && total > 0 && rows.length === total && count === total };
}

/**
 * @param {{runtime?: object}} task Saved native project task.
 * @returns {{paths: object[], checked?: object, command?: object}} Deliverable edits and successful main-agent checks or command output.
 */
export function projectDeliveries(task) {
  const runtime = task.runtime;
  const jobs = (runtime?.jobs ?? []).filter(job => job.actor === 'main' && job.status === 'succeeded');
  return {
    paths: jobs.filter(job => ['edit', 'write'].includes(job.name) && job.path),
    checked: jobs.find(job => job.id === runtime?.accepted?.job && job.goal === runtime.goal),
    command: jobs.findLast(job => ['pwsh', 'bash', 'shell'].includes(job.name)),
  };
}

export function awaitsDeliveryReview(task) {
  const loop=task?.runtime?.loop;
  const conditions=loop?.verification?.conditions;
  return task?.state==='blocked' && loop?.state==='WAITING_APPROVAL' && Boolean(loop.candidate) && !loop.owner
    && conditions?.some(item=>item.key==='user' && item.status!=='PASS') === true
    && conditions.every(item=>item.key==='user' || item.status==='PASS');
}

export function taskStatusKey(task, expected) {
  if (!task) return '';
  if (task.stage === 'branch-ready') return 'branchReady';
  if (task.stage === 'reply-truncated') return 'outputPaused';
  if (task.stage === 'budget-paused') return 'budgetPaused';
  if (task.stage === 'paused') return 'paused';
  const pending = ['queued', 'working'].includes(task.state) ? task.runtime?.interactions : [];
  if (pending?.length) return pending.some(item => item.kind === 'approval') ? 'approval' : 'decision';
  if (awaitsDeliveryReview(task)) return 'processEnded';
  if (task.state !== 'completed') return task.state;
  const receipts = receiptSummary(task, expected);
  if (receipts.verified) return 'completed';
  if (!task.compose?.native || receipts.rows.length) return 'processEnded';
  const { paths, command, checked } = projectDeliveries(task);
  if (paths.length || command || checked) return 'delivered';
  if ((typeof task.result?.answer === 'string' && task.result.answer.trim()) || task.messages.some(message =>
    message.from === 'assistant' && message.delivery !== 'rejected' && typeof message.text === 'string' && message.text.trim())) return 'replied';
  return 'runFinished';
}

function previewText(value, limit = 96) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, limit);
}

export function interactionTitle(item) {
  if (item.kind !== 'approval') {
    if (item.questions?.[0]?.intent?.kind === 'plan-review') return '请确认计划';
    return item.questions?.length === 1 ? previewText(item.questions[0].question, 84) || '请确认下一步' : '请确认下一步';
  }
  const [tool, reason = '', ...rest] = String(item.detail ?? '').split('\n');
  const path = rest.at(-1)?.trim();
  const name = path?.split(/[\\/]/u).at(-1);
  const shown = name && name.length <= 64 ? name : '';
  if (tool === 'pwsh' || tool === 'bash') return '允许执行这条终端命令？';
  if (/覆盖整个文件/u.test(reason) && shown) return '允许覆盖 ' + shown + '？';
  if (/工作区外/u.test(reason)) return '允许访问工作区外的路径？';
  if (tool === 'write' && shown) return '允许写入 ' + shown + '？';
  if (tool === 'edit' && shown) return '允许修改 ' + shown + '？';
  if (tool === 'read' && shown) return '允许读取 ' + shown + '？';
  return '允许这项操作？';
}

/** References point to the original messages even when older turns are outside the reading window. */
export function conversationLandmarks(turns, events) {
  const byTask = new Map();
  for (const event of events) {
    if (!byTask.has(event.taskId)) byTask.set(event.taskId, []);
    byTask.get(event.taskId).push(event);
  }
  const marks = [];
  for (const task of turns) {
    const rows = task.compose.native ? chatMessages(task, task.messages.length)
      : [{ key: '0', time: task.createdAt, from: 'user', text: task.compose.prompt }];
    const add = (key, type, time, text, target) => marks.push({ key: task.id + ':' + key, taskId: task.id, type, time, text, ...target });
    for (const row of rows) {
      if (row.from === 'user' && !row.mailId && !['pending', 'interrupted'].includes(row.delivery)) {
        add('input:' + row.key, 'instruction', row.time, previewText(row.text) || '附件与任务要求', { index: row.key });
      }
    }
    const journal = byTask.get(task.id) ?? [];
    const pending = ['queued', 'working'].includes(task.state) ? task.runtime?.interactions ?? [] : [];
    for (const item of pending) {
      const requested = journal.findLast(event => event.type === 'interaction.waiting' && event.detail.endsWith(item.id));
      add('active:' + item.id, 'decision', requested?.time || task.updatedAt, interactionTitle(item), { interaction: item.id });
    }
    const delivered = journal.filter(event => event.type === 'task.delivery' && event.detail === '本轮结果已交付');
    for (const event of journal) {
      if (event.type === 'interaction.waiting' && !pending.some(item => event.detail.endsWith(item.id))) {
        const preceding = rows.findLast(row => row.time <= event.time);
        add('event:' + event.seq, 'decision', event.time, preceding ? previewText(preceding.text) : '曾请求确认',
          { index: preceding?.key });
      }
    }
    if (delivered.length) {
      for (const event of delivered) {
        const answer = rows.findLast(row => row.from === 'assistant' && row.time <= event.time);
        const atResult = event === delivered.at(-1) && task.state === 'completed';
        add('event:' + event.seq, 'result', event.time, previewText(answer?.text) || '本轮结果已交付',
          atResult ? { result: true } : { index: answer?.key });
      }
    } else if (task.state === 'completed' && task.stage !== 'branch-ready') {
      add('result', 'result', task.updatedAt, previewText(task.result?.answer) || '查看任务成果', { result: true });
    }
  }
  return marks.sort((a, b) => a.time.localeCompare(b.time));
}
