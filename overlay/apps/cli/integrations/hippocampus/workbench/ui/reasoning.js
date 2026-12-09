/** Render the same accessible selector in the main composer and independent workspaces. */
const names={none:'无推理',minimal:'最低',low:'低',medium:'中',high:'高',xhigh:'超高',max:'最高'};
export function reasoningControls({request,defaults,refresh,report}) {
  const native=new Map(), saving=new Map();
  function load(model) {
    if (!model?.available || model.kind!=='native' || Array.isArray(model.reasoningEfforts)) return;
    if (native.has(model.id)) return;
    const row={loading:true,levels:[]};
    native.set(model.id,row);
    void request({op:'model.reasoning',modelId:model.id}).then(result=>{row.levels=result.efforts;},
      error=>{row.failed=true;report(error.message);}).finally(()=>{row.loading=false;refresh();});
  }
  return {
    reset(){native.clear();},
    render(container,select,model,fixed,locked){
      container.hidden=!model?.available;
      if(!model?.available)return false;
      load(model);
      const source=native.get(model.id),levels=model.reasoningEfforts??source?.levels??[];
      const saved=defaults().reasoningEfforts?.[model.id]??'';
      const chosen=fixed!==undefined ? fixed??'' : saving.has(model.id)?saving.get(model.id):saved;
      const missing=Boolean(chosen && !levels.includes(chosen));
      const signature=JSON.stringify([levels,missing?chosen:'']);
      if(select.dataset.options!==signature){
        select.dataset.options=signature;
        const items=[new Option('模型默认',''),...levels.map(id=>new Option(names[id]??id,id))];
        if(missing){const old=new Option((names[chosen]??chosen)+' · 已保存',chosen);old.disabled=true;items.push(old);}
        select.replaceChildren(...items);
      }
      if(select.value!==chosen)select.value=chosen;
      const busy=saving.has(model.id)||source?.loading;
      select.disabled=Boolean(locked||busy||(!levels.length&&!missing));
      const hint=source?.loading?'正在读取推理等级':source?.failed?'未能读取模型支持的推理等级':
        missing?'已保存的等级当前不可用，请重新选择':levels.length?'为此模型记住推理等级':'此模型未提供可选推理等级';
      if(select.dataset.hint!==hint){select.title=hint;select.dataset.hint=hint;}
      return !busy && (!missing || Boolean(locked));
    },
    async choose(modelId,value){
      if(saving.has(modelId))return false;
      saving.set(modelId,value);refresh();
      try{
        const result=await request({op:'model.set-effort',modelId,effort:value||null});
        defaults().reasoningEfforts=result.options.reasoningEfforts;
        return true;
      }catch(error){report(error.message);return false;}
      finally{saving.delete(modelId);refresh();}
    },
  };
}
