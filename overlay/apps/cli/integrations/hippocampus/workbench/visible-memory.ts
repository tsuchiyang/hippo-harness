import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { createHash } from 'node:crypto'

export interface VisiblePin {
  receipt: string
  source: string
  ref: {id:string; revision:number; sha:string}
  grant: string
  linesHash: string
  lineCount: number
}

const hashLines=(lines:string[])=>createHash('sha256').update(JSON.stringify(lines)).digest('hex')
export function lineSignature(text:string){
  const lines=text.split('\n')
  if(lines.at(-1)==='')lines.pop()
  return {lineCount:lines.length,linesHash:hashLines(lines.map(line=>line.endsWith('\r')?line.slice(0,-1):line))}
}
/** Only compact an entire, untruncated native result matching the bytes visible in this window. */
export function sameNativeLines(value:unknown,pin:VisiblePin){
  if(!value||typeof value!=='object'||!('offset' in value)||value.offset!==1||!('lines' in value)||!Array.isArray(value.lines)||
     !('totalLines' in value)||value.totalLines!==value.lines.length)return false
  const lines:string[]=[]
  for(const line of value.lines){
    if(line?.number!==lines.length+1||typeof line.text!=='string')return false
    lines.push(line.text)
  }
  return hashLines(lines)===pin.linesHash
}

/** Owned by one task window. A returned pull is eligible only while its exact tool output is in the model input. */
export class VisibleMemory {
  private issued = new Map<string, {pin:VisiblePin; outputHash:string}>()
  private visible = new Map<string, VisiblePin>()

  remember(call:string, pin:VisiblePin, output:string) {
    this.issued.set(call, {pin, outputHash:createHash('sha256').update(output).digest('hex')})
  }

  capture(messages:GenerateOptions['messages']) {
    this.visible.clear()
    if (!this.issued.size) return
    for (const m of messages) {
      if (m.role !== 'tool' || m.isError || m.source.kind !== 'tool' || m.source.callId !== m.toolCallId) continue
      const issued = this.issued.get(m.toolCallId)
      if (!issued || !m.content.some(b => b.type === 'text' && createHash('sha256').update(b.text).digest('hex') === issued.outputHash)) continue
      this.visible.set(issued.pin.source, issued.pin)
    }
  }

  wholeRead(path:string, args:Record<string,unknown>) {
    const pin=this.visible.get(path)
    if (!pin || typeof args.file_path!=='string' || Object.keys(args).some(k=>!['file_path','offset','limit'].includes(k))) return
    if (args.offset!==undefined && args.offset!==1) return
    const limit=args.limit
    if (limit!==undefined && (typeof limit!=='number' || !Number.isSafeInteger(limit) || limit<1 || limit<pin.lineCount)) return
    return pin
  }

  granted(ref:VisiblePin['ref'],grant:string){
    for(const p of this.visible.values()){
      if(p.grant===grant && p.ref.id===ref.id && p.ref.revision===ref.revision && p.ref.sha===ref.sha)return p
    }
  }
}
