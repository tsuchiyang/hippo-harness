/** Measure the assembled DSH request and preserve the prior conversation for paged retrieval. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { estimateContent, estimateMessage, estimateToolsTokens, ROLE_OVERHEAD } from '@deepseek-ai/dsh-token-meter/estimate'
import { safeText } from './continuity.ts'

export function textTokens(text: string) {
  return Math.ceil(Buffer.byteLength(text,'utf8')/4)
}
function rebuilt(role: string, source?: {kind:string}) {
  return role==='system' || role==='developer' || source?.kind==='runtime-context'
}

export function requestSize(request: Readonly<GenerateOptions>, session: Session,
  readableFile?:(file:Extract<GenerateOptions['messages'][number]['content'][number],{type:'file'}>)=>boolean) {
  let fixed = estimateToolsTokens(session.requestHeader())
  let variable = 0, recoverable = true
  for (const message of request.messages) {
    const textSize = message.content.reduce((sum,b) => sum + (b.type === 'text' ? textTokens(b.text) : 0),0)
    const size = Math.max(message.id===undefined ? estimateContent(message.content)+ROLE_OVERHEAD : estimateMessage(message),textSize)
    if(message.role==='assistant'&&message.source?.replayState!==undefined||
        message.content.some(b=>b.type==='file'?readableFile?.(b)!==true:!['text','tool-call','reasoning'].includes(b.type)))recoverable=false
    if (rebuilt(message.role,message.source)) fixed += size
    else variable += size
  }
  return {basis:fixed+variable,fixed,recoverable}
}

function transcriptFile(home: string,task: string,id: string) {
  return join(home,'tasks',task,'windows',id+'.transcript.jsonl')
}
export function saveTranscript(home: string,task: string,id: string,request: Pick<Readonly<GenerateOptions>,'messages'>) {
  const rows: string[] = []
  for (const m of request.messages) {
    if (rebuilt(m.role,m.source)) continue
    const content = m.content.flatMap(b => {
      if (b.type === 'text') return [safeText(b.text,b.text.length)]
      if (b.type === 'tool-call') return [b.name+' '+safeText(b.arguments,b.arguments.length)]
      return []
    })
    if (content.length) rows.push(JSON.stringify({role:m.role,content}))
  }
  const path = transcriptFile(home,task,id)
  mkdirSync(join(home,'tasks',task,'windows'),{recursive:true})
  writeFileSync(path+'.tmp',rows.join('\n'),{mode:0o600})
  renameSync(path+'.tmp',path)
}

export function transcriptPage(home: string, task: string, id: string, offset: number) {
  const text=readFileSync(transcriptFile(home,task,id),'utf8')
  return JSON.stringify({offset,length:text.length,output:text.slice(offset,offset+10000)})
}
