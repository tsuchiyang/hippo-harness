const bytes = number => {
  const unit = Math.abs(number)<1024?[1,'B']:Math.abs(number)<1024*1024?[1024,'KiB']:[1024*1024,'MiB'];
  return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:1}).format(number/unit[0])+' '+unit[1];
};

/** Read a registered root on demand. Cleanup accepts a product-issued operation ID. */
export function storagePanel({root,request,valid=()=>true}) {
  const make=(tag,text='')=>{const node=document.createElement(tag);node.textContent=text;return node;};
  const action=(label,run)=>{
    const node=make('button',label);node.type='button';
    node.onclick=async()=>{node.disabled=true;try{await run();}catch(e){if(valid())note.textContent=e.message;}
      finally{node.disabled=false;}};
    return node;
  };
  const panel=make('section'), note=make('p'), choices=make('div'), content=make('div'), plan=make('div');
  panel.className='storage-panel';note.className='panel-note';note.setAttribute('role','status');
  const selector=make('select');selector.setAttribute('aria-label','存储位置');
  async function inspect(){
    note.textContent='正在统计所选目录…';
    const row=await request({op:'storage.scan',root:selector.value});
    if(!valid())return;
    content.replaceChildren(make('h3',row.root.name),make('p',row.root.path));
    for(const group of row.groups)content.append(make('p',group.category+' · '+bytes(group.bytes)));
    content.append(make('p','已识别的独占文件分配 '+bytes(row.uniqueAllocatedBytes)+' · 硬链接共享分配 '+bytes(row.sharedAllocatedBytes)
      +(row.hardlinkAliases?'（合并 '+row.hardlinkAliases+' 个重复目录项）':'')));
    note.textContent=row.files+' 个文件，共 '+bytes(row.logicalBytes)+'（逻辑大小）'
      +(row.links?'，跳过 '+row.links+' 个链接':'')+(row.mounts?'，跳过 '+row.mounts+' 个挂载或跨卷项':'')
      +(row.unknownAllocationFiles?'，有 '+row.unknownAllocationFiles+' 个文件的分配量未知':'')+(row.unreadable?'，有 '+row.unreadable+' 项无法读取':'');
  }
  async function showPlan(){
    const data=await request({op:'storage.plan'});
    if(!valid())return;
    plan.replaceChildren(make('h3','验证缓存'));
    if(!data.items.length)plan.append(make('p','当前没有可清理的托管验证缓存。'));
    for(const item of data.items){
      const line=make('div');
      line.append(make('p',item.folder+' · '+(item.reason||'可清理 '+bytes(item.bytes))),make('small','来源任务 '+item.task));
      if(item.matches.length)line.append(make('p','另有 '+item.matches.length+' 份验证缓存登记了相同的文件内容。'));
      if(!item.reason)line.append(action(item.state==='interrupted'||item.state==='cleaning'?'继续清理':'清理该缓存',async()=>{
        const receipt=await request({op:'storage.clean',id:item.id});
        if(!valid())return;
        note.textContent=receipt.reason||'缓存已清理';await showPlan();
      }));
      plan.append(line);
    }
    if(data.receipts.length)plan.append(make('h3','清理记录'));
    for(const entry of data.receipts)plan.append(make('p','已删除 '+entry.removed+' 个文件（逻辑 '+bytes(entry.removedBytes)+'）'
      +(entry.removedAllocatedBytes===undefined?'':' · 删除前已分配 '+bytes(entry.removedAllocatedBytes))
      +(entry.diskFreeDelta===null?'':' · 卷可用空间净变化 '+bytes(entry.diskFreeDelta))
      +(entry.missing?' · '+entry.missing+' 个登记文件在本次确认前已缺失':'')+(entry.reason?' · '+entry.reason:'')));
  }
  const open=action('查看存储',async()=>{
    const roots=await request({op:'storage.roots'});
    if(!valid())return;
    selector.replaceChildren(...roots.map(r=>new Option(r.name,r.id)));
    choices.replaceChildren(selector,action('统计占用',inspect),action('查看清理计划',showPlan));open.hidden=true;
    await showPlan();
  });
  panel.append(open,choices,note,content,plan);root.append(panel);
}
