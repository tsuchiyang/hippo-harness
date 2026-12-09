const states={candidate:'候选',verified:'已验证',stale:'待复验',conflicted:'修订冲突',disabled:'已停用',archived:'已归档'}
const categories={preference:'个人偏好',recent:'近期事项',history:'共同历史'}
export function ownerCognitionView({el,call,conversation,onError}) {
  const panel=el('section','cognition-detail')
  let kind='personal',turn=0
  function button(label,act){
    const b=el('button','',label);b.type='button'
    b.onclick=async()=>{b.disabled=true;try{await act()}catch(e){onError(e.message)}finally{b.disabled=false}}
    return b
  }
  const label=(text,input)=>{const field=el('label','settings-field');input.setAttribute('aria-label',text);field.append(el('span','',text),input);return field}
  const options=(select,values)=>select.replaceChildren(...values.map(([name,value])=>new Option(name,value)))
  async function open(next=kind){
    const generation=++turn;kind=next;panel.replaceChildren()
    const personal=next==='personal',data=await call(personal?'personal':'lifecycle',{action:'list'})
    if(generation!==turn)return
    if(!personal){
      panel.append(el('h3','','方法与 Skill'))
      if(!data.records.length)panel.append(el('p','field-hint','当前项目与成员尚无已提炼的方法。'))
      for(const r of data.records){
        const row=el('details','settings-disclosure')
        row.append(el('summary','',r.title+' · v'+r.version+' · '+(states[r.state]??r.state)),
          el('p','field-hint','来源 '+r.source+' · 最近复验 '+(r.lastVerified??'尚无')),
          el('p','field-hint','适用条件 '+JSON.stringify(r.conditions)),
          el('p','field-hint','检查 '+(r.checks.join('、')||'尚无')+' · 依据 '+(r.evidence.join('、')||'尚无')))
        if(r.failures.length)row.append(el('p','field-hint','失败证据 '+r.failures.join('、')))
        if(!r.ref.startsWith('proposal:')&&r.state!=='archived')row.append(button('归档此版本',async()=>{await call('lifecycle',{action:'archive',ref:r.ref,version:r.version});await open()}))
        panel.append(row)
      }
      if(data.duplicates.length)panel.append(el('p','field-hint','可比较的相似方法 '+data.duplicates.map(d=>d.record+' / '+d.similar).join('、')))
      return
    }
    panel.append(el('h3','','个人记忆'))
    if(!data.runtime){panel.append(el('p','field-hint','当前安装没有可用的认知 Runtime。'));return}
    const task=conversation(),form=el('form','personal-memory-form'),text=el('textarea'),category=el('select'),source=el('select'),audience=el('select'),recipient=el('select')
    text.id='personal-memory-text';text.maxLength=2000;text.rows=3;text.placeholder='记录你希望 Hippo 长期记住的偏好、常用规范或背景信息…'
    options(category,Object.entries(categories).map(([value,name])=>[name,value]))
    options(source,[['手动输入',''],...(task?.messages??[]).flatMap((m,i)=>m.from==='user'&&!m.senderId&&!m.mailId&&m.text.length<=2000?[[m.text.slice(0,48),String(i)]]:[])])
    source.onchange=()=>{text.value=source.value===''?'':task.messages[Number(source.value)].text;text.readOnly=source.value!==''}
    options(audience,[['仅保存，暂不召回','private'],...(task?.compose?.surface==='chat'&&!task.compose.peerId?[['仅当前 Chat','conversation']]:[]),['所选工作区的 Chat','workspace']])
    options(recipient,data.recipients.map(r=>[r.name,r.id]));recipient.setAttribute('aria-label','允许召回的工作区');recipient.value=data.space;recipient.hidden=true
    const recipientField=label('目标工作区',recipient);recipientField.hidden=true
    audience.onchange=()=>{const show=audience.value==='workspace';recipient.hidden=!show;recipientField.hidden=!show}
    const terms=el('input');terms.placeholder='例如：周报、格式、代码风格'
    const save=el('button','','保存个人记忆');save.type='submit'
    const topGrid=el('div','personal-memory-grid');topGrid.append(label('来源',source),label('类别',category))
    const bottomGrid=el('div','personal-memory-grid');bottomGrid.append(label('检索词',terms),label('允许召回的范围',audience),recipientField)
    const actionBar=el('div','personal-memory-actions');actionBar.append(save)
    form.append(topGrid,label('用户已确认的内容',text),bottomGrid,actionBar)
    form.onsubmit=async e=>{e.preventDefault();if(!text.value.trim()||save.disabled)return;save.disabled=true
      try{await call('personal',{action:'save',requestId:crypto.randomUUID(),category:category.value,audience:audience.value,recipient:recipient.value,
        terms:terms.value.split(/[,，]/u).map(t=>t.trim()).filter(Boolean),...(source.value===''?{text:text.value}:{message:Number(source.value)})});await open()}
      catch(error){onError(error.message)}finally{save.disabled=false}}
    panel.append(form)
    for(const r of data.records){
      const row=el('details','settings-disclosure personal-memory-card')
      row.append(el('summary','',categories[r.category]+' · '+r.text.slice(0,80)),el('p','',r.text),el('p','personal-memory-meta','版本 v'+r.version+' · 来源 '+r.source+' · 证据 '+r.evidence))
      if(r.owner){
        const update=async(action,fields={})=>{await call('personal',{action,ref:r.ref,etag:r.etag,requestId:crypto.randomUUID(),...fields});await open()}
        const grantsBar=el('div','personal-memory-grants')
        for(const g of r.grants)grantsBar.append(button('撤销 '+(data.recipients.find(w=>w.id===g)?.name??g),()=>update('revoke',{target:g})))
        const target=el('select');options(target,data.recipients.map(w=>[w.name,w.id]));target.value=data.space
        grantsBar.append(target,button('允许所选工作区的 Chat 召回',()=>update('grant',{audience:'workspace',recipient:target.value})))
        if(task?.compose?.surface==='chat'&&!task.compose.peerId)grantsBar.append(button('仅授权当前 Chat',()=>update('grant',{audience:'conversation'})))
        grantsBar.append(button('停用这条记忆',()=>update('forget')))
        row.append(grantsBar)
      }
      panel.append(row)
    }
  }
  return {panel,open,close:()=>{turn++}}
}
