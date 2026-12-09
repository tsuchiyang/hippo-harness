const size=value=>value==null?'未知':value.toLocaleString()+' B';
const duration=value=>value==null?'未知':value<1000?value+' ms':(value/1000).toFixed(1)+' 秒';
const labels={fresh:'新鲜缓存',singleflight:'合并读取',revalidated:'304 已复核',conditional:'条件读取',miss:'读取',bypass:'直连',
  completed:'完成',failed:'失败',passed:'通过',reused:'沿用检查回执',running:'运行中',exited:'已退出',unknown:'未知',settled:'已结算',
  dispatched:'已发出','cancelled; range empty':'已取消，进程组已退出','termination unknown':'进程组退出情况未知'};
const name=value=>labels[value]??value;
export function resourceActivity(el,data,{networkOnly=false,system=false}={}){
  const area=el('section','settings-block'),events=data.activity?.events??[];
  if(system&&data.pressure){
    const p=data.pressure;
    area.append(el('h3','','本机资源'),el('p','field-hint',
      '可用物理内存 '+size(p.freeBytes)+' · 提交余量 '+size(p.commitFreeBytes)+' · 系统 CPU '+(p.cpuPercent==null?'采样中':p.cpuPercent+'%')),
    el('p','field-hint','重作业并发上限 '+data.limits.heavy+' · '+(p.high?'系统压力较高，新重作业排队':'可按队列接纳')+' · 采样于 '+new Date(p.at).toLocaleTimeString()));
  }
  const visible=events.filter(e=>!networkOnly||e.kind==='network');
  area.append(el('h3','',networkOnly?'最近出站活动':'最近资源活动'));
  if(!visible.length)area.append(el('p','field-hint','此范围暂无已记录的活动。'));
  for(const e of visible.slice(0,12)){
    const row=el('details','settings-disclosure');
    const when=new Date(e.at).toLocaleTimeString(),action=e.purpose==='generation'?'模型请求':e.purpose==='model-catalog'?'模型目录':e.purpose;
    row.append(el('summary','',[when,action,e.host,name(e.outcome)].filter(Boolean).join(' · ')));
    const facts=['工作区 '+e.space,e.task?'任务 '+e.task:'工作台设置','执行代数 '+e.generation];
    if(e.kind==='network')facts.push(e.method+' '+e.host,'连接 '+e.connectionRef,'发送 '+size(e.sentBytes)+' · 接收 '+size(e.receivedBytes)+'（应用正文）',name(e.cache));
    if(e.kind==='process')facts.push('PID '+e.pid,'进程创建标识 '+(e.created??'未知'),'工作集 '+size(e.rssBytes)+' · 观测峰值 '+size(e.peakRssBytes),
      '私有内存 '+size(e.privateBytes)+' · CPU '+duration(e.cpuMs));
    if(e.queueMs!=null)facts.push('排队 '+duration(e.queueMs));
    if(e.durationMs!=null)facts.push('历时 '+duration(e.durationMs));
    row.append(el('p','field-hint',facts.join(' · ')));area.append(row);
  }
  if(visible.some(e=>e.kind==='network'))area.append(el('p','field-hint','字节取自应用可见的请求和响应正文。代理计费流量未知。'));
  return area;
}
