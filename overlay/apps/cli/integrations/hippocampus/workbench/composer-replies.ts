import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-hook-protocol'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionLogOffset, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import { HippoError, type Store, type TaskId } from './state.ts'

export interface ReplyAddress {taskId: TaskId; index: number}
export interface ReplyAnchor {window: string; seq: number; text: string}

const unavailable = () => new HippoError('BRANCH_UNAVAILABLE', '这条回复的原生会话记录暂不可用')

/** Use only reply addresses present in the current workbench store. */
export class ComposerReplies {
  constructor(private readonly ctx: Context) {}

  async anchor(store: Store, point: ReplyAddress): Promise<ReplyAnchor> {
    const task = store.task(point.taskId), message = task.messages[point.index]
    if (message?.from !== 'assistant' || !message.text || !message.window) throw unavailable()
    const source = message.replySource ?? point
    const original = store.task(source.taskId), row = original.messages[source.index]
    if (row?.from !== 'assistant' || row.window !== message.window || row.text !== message.text
      || !original.runtime?.windows.some(w => w.id === row.window)) throw unavailable()
    const events = await this.events(row.window)
    const matching = events.filter(event => event.type === 'assistant/message'
      && event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('') === row.text)
    const ordinal = original.messages.slice(0, source.index).filter(item =>
      !item.replySource && item.from === 'assistant' && item.window === row.window && item.text === row.text).length
    const match = row.sessionSeq === undefined ? matching[ordinal] : matching.find(event => event.seq === row.sessionSeq)
    if (!match) throw unavailable()
    return {window: row.window, seq: match.seq, text: row.text}
  }

  async seed(anchor: ReplyAnchor) {
    const events = await this.events(anchor.window)
    const event = events.find(item => item.seq === anchor.seq)
    if (event?.type !== 'assistant/message'
      || event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('') !== anchor.text) throw unavailable()
    const sessionId = brandString<SessionId>(anchor.window)
    const endSeq = SessionLogOffset(event.seq + 1)
    return {seed: buildForkSeed(events, event.seq), parentSource: {sessionId, endSeq}, inheritedEventCount: endSeq}
  }

  private async events(window: string): Promise<readonly SessionEvent[]> {
    try {
      const reader = await this.ctx.sessionPersistence.open(brandString<SessionId>(window), 'read')
      try { return (await reader.read()).events }
      finally { await reader.close() }
    } catch { throw unavailable() }
  }

  async hooks(anchor: ReplyAnchor) {
    const events = await this.events(anchor.window)
    const start = events.findLastIndex(event => event.seq <= anchor.seq && event.type === 'turn/start')
    const end = start < 0 ? -1 : events.findIndex((event, index) => index > start && event.type === 'turn/end')
    const relevant = start < 0 ? events : events.slice(start, end < 0 ? undefined : end + 1)
    const rows = new Map<string, {dialect: string; point: string; invoked: number; returned: number; blocked: number; failed: number}>()
    const pending = new Map<string, NonNullable<ReturnType<typeof rows.get>>[]>()
    for (const event of relevant) {
      if (event.type === 'hook/invoked') {
        const {dialect, point, handlerId, turn} = event.data
        const key = JSON.stringify([dialect, point])
        const row = rows.get(key) ?? {dialect, point, invoked: 0, returned: 0, blocked: 0, failed: 0}
        row.invoked++
        rows.set(key, row)
        const id = JSON.stringify([turn, point, handlerId])
        const queue = pending.get(id) ?? []
        queue.push(row)
        pending.set(id, queue)
      } else if (event.type === 'hook/result') {
        const {point, handlerId, turn, decision, exitCode} = event.data
        const id = JSON.stringify([turn, point, handlerId])
        const queue = pending.get(id), row = queue?.shift()
        if (!row) continue
        if (!queue?.length) pending.delete(id)
        row.returned++
        if (decision === 'deny' || decision === 'stop') row.blocked++
        else if (exitCode !== undefined && exitCode !== 0) row.failed++
      }
    }
    return {available: true, scope: start < 0 ? 'window' : 'turn', rows: [...rows.values()]}
  }
}
