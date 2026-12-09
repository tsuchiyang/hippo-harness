const templates=[
  ['deepseek','DeepSeek','openai-completions','https://api.deepseek.com/v1'],
  ['openai','OpenAI','openai-responses','https://api.openai.com/v1'],
  ['anthropic','Anthropic','anthropic-messages','https://api.anthropic.com'],
  ['gemini','Gemini','google-generative-ai','https://generativelanguage.googleapis.com/v1beta'],
  ['compatible','兼容接口','openai-completions',''],
  ['local','本地推理','openai-completions','http://127.0.0.1:11434/v1'],
]
export const protocols=[['openai-completions','Chat Completions'],['openai-responses','Responses'],['anthropic-messages','Messages'],['google-generative-ai','Gemini generateContent']]

export function providerTemplate({choice,field,base,id,name,api,selectConn,models,headers}){
  const menu=choice('provider-template',[['','选择服务'],...templates.map(([key,label])=>[key,label])],'')
  menu.onchange=()=>{
    const item=templates.find(([key])=>key===menu.value);if(!item)return
    selectConn.value='';selectConn.onchange()
    const [key,label,protocol,address]=item
    id.value=key;name.value=label;base.value=address;api.value=protocol;models.value='';headers.value=''
  }
  return field('添加服务',menu)
}
export function modelCapabilities(m){
  const c=m.capabilities
  if(!c)return m.label+' · '+m.detail
  return m.label+' · '+m.protocol+' · '+(c.stream===true?'流式':'一次返回')+' · '+
    (c.tools==='protocol'?'协议支持工具，按模型提供':c.tools==='unavailable'?'仅文本':'工具能力待确认')+' · '+
    (c.images===true?'支持图像':c.images===false?'文本输入':'图像能力待确认')
}
