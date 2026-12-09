export function delegationCards(container,request,open) {
  let selected='',timer=0,last='',version=0,terminal=false,taskRevision='';
  function select(task) {
    const id=task?.runtime?.workspaceDelegated ? task.id : '';
    const nextRevision=task?.revision??task?.updatedAt;
    if(selected===id){
      if(id&&terminal&&taskRevision!==nextRevision){taskRevision=nextRevision;terminal=false;void refresh(version);}
      return;
    }
    selected=id;last='';version++;terminal=false;taskRevision=nextRevision;clearTimeout(timer);
    container.replaceChildren();container.hidden=true;
    if(id)void refresh(version);
  }
  function element(tag,text){const node=document.createElement(tag);node.textContent=text;return node;}
  function button(label,act){
    const b=element('button',label);b.type='button';
    b.onclick=async()=>{b.disabled=true;try{await act()}catch(error){container.append(element('p',error.message))}finally{b.disabled=false}};
    return b;
  }
  async function refresh(revision){
    try{
      const items=await request({op:'delegation.list',taskId:selected});
      if(revision!==version)return;
      const key=JSON.stringify(items);
      if(last!==key){
        last=key;container.hidden=!items.length;
        const rows=items.map(item=>{
          const card=document.createElement('article');
          card.append(element('strong',item.role),element('span',item.archived?'已归档':item.current),element('p',item.purpose));
          if(item.result)card.append(element('p',item.result));
          if(item.target&&item.task)card.append(button('打开目标任务',()=>open(item.target,item.task)));
          if(['queued','starting','running','stopping'].includes(item.state)){
            const stop=button('停止委派',async()=>{await request({op:'delegation.stop',id:item.id,taskId:selected});await refresh(revision)});
            stop.disabled=item.state==='stopping';card.append(stop);
          }
          return card;
        });
        container.replaceChildren(...rows);
      }
      if(items.every(item=>['completed','failed','canceled','interrupted'].includes(item.state))){terminal=true;return;}
    }catch(error){if(revision===version){container.hidden=false;container.textContent=error.message;last=''}}
    if(revision===version){clearTimeout(timer);timer=setTimeout(()=>refresh(revision),700)}
  }
  return select;
}
