import { createRequire } from 'node:module'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

export interface PinnedEntry { index: number; parent: number; name: string }
interface Request {
  action: 'open' | 'verify'
  entries: PinnedEntry[]
  handles: SharedArrayBuffer
  cancelled: SharedArrayBuffer
}
interface Answer { ready?: number[]; changed?: boolean; error?: string }
interface Lane {
  worker: Worker
  busy: boolean
  timer?: NodeJS.Timeout
  received?: (answer: Answer) => void
  exited?: () => void
}
/** A failed optional opener leaves the request on the checked portable reader. */
export class MapWorkerUnavailable extends Error {}

const idle = new Set<Lane>()
const maximum = Math.min(3, Math.max(1, Math.floor(availableParallelism() / 2)))
const require = createRequire(import.meta.url)

function newLane() {
  const worker = new Worker(join(import.meta.dirname, 'project-map-worker.cjs'), {
    execArgv: [], workerData: { koffi: require.resolve('koffi') }
  })
  const lane: Lane = { worker, busy: false }
  worker.on('message', (answer: Answer) => lane.received?.(answer))
  // The exit event joins a failed worker before the Host inspects and closes its handle slots.
  worker.on('error', () => {})
  worker.once('exit', () => { idle.delete(lane); lane.exited?.() })
  idle.add(lane)
  return lane
}

/** Reserve available openers for a bounded navigation request.
 * @returns Workers with one completion barrier per operation, or undefined while all workers are occupied.
 */
export function acquireMapWorkers() {
  const group = [...idle].filter(lane => !lane.busy)
  while (idle.size < maximum) {
    try { group.push(newLane()) } catch { break }
  }
  if (!group.length) return
  for (const lane of group) { lane.busy = true; clearTimeout(lane.timer); lane.worker.ref() }
  return {
    async run(request: Request, ready?: (indices: number[]) => void) {
      const perLane = Math.ceil(request.entries.length / group.length)
      const jobs = group.map((lane, i) => new Promise<boolean>((resolve, reject) => {
        const entries = request.entries.slice(i * perLane, (i + 1) * perLane)
        if (!entries.length) { resolve(false); return }
        const failure = () => reject(new MapWorkerUnavailable('Project file opener unavailable.'))
        if (!idle.has(lane)) { failure(); return }
        lane.exited = failure
        lane.received = answer => {
          if (answer.ready) ready?.(answer.ready)
          else if (answer.error) failure()
          else resolve(!!answer.changed)
        }
        try { lane.worker.postMessage({ ...request, entries }) } catch { failure() }
      }))
      const settled = await Promise.allSettled(jobs)
      return settled.reduce((changed, entry) => {
        if (entry.status === 'rejected') throw entry.reason
        return changed || entry.value
      }, false)
    },
    release() {
      for (const lane of group) {
        delete lane.received; delete lane.exited; lane.busy = false; lane.worker.unref()
        if (idle.has(lane)) lane.timer = setTimeout(() => { idle.delete(lane); void lane.worker.terminate() }, 2000).unref()
      }
    }
  }
}
