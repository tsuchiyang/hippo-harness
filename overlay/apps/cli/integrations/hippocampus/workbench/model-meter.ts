/** Count observed inference HTTP body bytes independently of provider token usage. */
import { AsyncLocalStorage } from 'node:async_hooks'
const current = new AsyncLocalStorage<{ sent: number; received: number; measured: boolean }>()
export function withWire<T>(count: { sent: number; received: number; measured: boolean }, call: () => T) { return current.run(count, call) }
export function wire(sent: number, received: number) {
  const count = current.getStore()
  if (count && [sent, received].every(n => Number.isSafeInteger(n) && n >= 0)) {
    count.sent += sent; count.received += received; count.measured = true
  }
}
