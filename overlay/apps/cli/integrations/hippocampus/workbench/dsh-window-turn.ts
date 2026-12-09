import type { SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session'
import type { WindowEnd } from './execution-window.ts'

export function windowEnd(reason?: TurnEndReason): WindowEnd {
  if (!reason) return {kind: 'unknown'}
  if (reason.kind === 'error') return {kind: reason.kind, error: {...reason.error}}
  if (reason.kind === 'aborted') return {kind: reason.kind, cancellation: reason.reason.kind,
    ...(reason.reason.kind === 'hook' ? {cancellationDetail: reason.reason.reason} : {})}
  return {kind: reason.kind}
}

export interface DshWindowEffects {
  assistant(text: string, sessionSeq: number): void
  requested(data: SessionEvent<'tool/call'>['data']): void
  completed(data: SessionEvent<'tool/result'>['data']): void
  receive(id: string): void
  mode(active: boolean): void
}

/** Fold one native turn. The last nonempty assistant text is the candidate, including on incomplete turns. */
export class DshWindowTurn {
  candidate = ''
  ending: TurnEndReason | undefined

  observe(event: SessionEvent, effects: DshWindowEffects) {
    if (event.type === 'turn/start') {
      this.candidate = ''
      this.ending = undefined
    } else if (event.type === 'assistant/message') {
      const text = event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('')
      if (text) { this.candidate = text; effects.assistant(text, event.seq) }
    } else if (event.type === 'turn/end') {
      this.ending = event.data.reason
    } else if (event.type === 'tool/call') effects.requested(event.data)
    else if (event.type === 'tool/result') effects.completed(event.data)
    else if (event.type === 'user/message' && event.data.source.kind === 'agent-message') effects.receive(event.data.id)
    else if (event.type === 'plan/mode') effects.mode(event.data.active)
  }
}
