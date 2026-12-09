import { createRequire } from 'node:module'
import { cpus, freemem, totalmem } from 'node:os'
import { readFileSync } from 'node:fs'

// The Windows subprocess provider already ships koffi. Observation is optional on other carriers.
function windowsCounters() {
  const ffi = createRequire(import.meta.url)('koffi')
  const kernel = ffi.load('kernel32.dll'), psapi = ffi.load('psapi.dll')
  return {
    open:kernel.func('void * __stdcall OpenProcess(uint32_t, int, uint32_t)'),
    close:kernel.func('int __stdcall CloseHandle(void *)'),
    times:kernel.func('int __stdcall GetProcessTimes(void *, void *, void *, void *, void *)'),
    memory:psapi.func('int __stdcall GetProcessMemoryInfo(void *, void *, uint32_t)'),
    performance:psapi.func('int __stdcall GetPerformanceInfo(void *, uint32_t)'),
  }
}
let win: ReturnType<typeof windowsCounters> | null
function windows() {
  if (process.platform !== 'win32') return null
  if (win === undefined) {
    try { win = windowsCounters() } catch { win = null }
  }
  return win
}
const width = process.arch === 'ia32' ? 4 : 8
const word = (b:Buffer, at:number) => width === 4 ? b.readUInt32LE(at) : Number(b.readBigUInt64LE(at))
function commitAvailable() {
  const api=windows()
  if (api) {
    const b=Buffer.alloc(width===4?56:104)
    if (api.performance(b,b.length)) return (word(b,width*2)-word(b,width))*word(b,width*10)
  }
  if (process.platform==='linux') {
    try {
      const info=readFileSync('/proc/meminfo','utf8')
      const limit=/^CommitLimit:\s+(\d+) kB/mu.exec(info), used=/^Committed_AS:\s+(\d+) kB/mu.exec(info)
      if (limit && used) return Math.max(0,Number(limit[1])-Number(used[1]))*1024
    } catch { /* An unavailable kernel counter remains unknown. */ }
  }
  return null
}
function cpuTotals() {
  let idle=0, total=0
  for (const {times} of cpus()) {
    idle+=times.idle
    total+=times.idle+times.user+times.nice+times.sys+times.irq
  }
  return {idle,total}
}
export class SystemPressure {
  private prior=cpuTotals()
  private value={at:0,freeBytes:0,totalBytes:0,commitFreeBytes:null as number|null,cpuPercent:null as number|null,high:false}
  read(lowBytes:number,maxCpu:number) {
    const at=Date.now()
    if (at-this.value.at<2000) return this.value
    const next=cpuTotals(), delta=next.total-this.prior.total
    const cpuPercent=delta>0 ? Math.round(1000*(1-(next.idle-this.prior.idle)/delta))/10 : null
    this.prior=next
    const freeBytes=freemem(), commitFreeBytes=commitAvailable()
    const available=process.platform==='win32'&&commitFreeBytes!==null?Math.min(freeBytes,commitFreeBytes):freeBytes
    const high=this.value.high ? available<lowBytes*1.25 || (cpuPercent!==null && cpuPercent>Math.max(0,maxCpu-10))
      : available<lowBytes || (cpuPercent!==null && cpuPercent>maxCpu)
    return this.value={at,freeBytes,totalBytes:totalmem(),commitFreeBytes,cpuPercent,high}
  }
}

export interface ProcessSample { created:string; rssBytes:number|null; privateBytes:number|null; cpuMs:number|null }
/** Called only for a ChildProcess just spawned by this Host. The retained handle fences later samples from PID reuse. */
export function observeChild(pid:number):{read:()=>ProcessSample|null;close:()=>void}|undefined {
  const api=windows()
  if (api) {
    const handle=api.open(0x1000|0x10,0,pid)
    if (!handle) return
    return {close:()=>api.close(handle),read:()=>{
      const created=Buffer.alloc(8), ended=Buffer.alloc(8), kernel=Buffer.alloc(8), user=Buffer.alloc(8)
      if (!api.times(handle,created,ended,kernel,user)) return null
      const m=Buffer.alloc(8+9*width)
      m.writeUInt32LE(m.length)
      const measured=api.memory(handle,m,m.length)
      return {created:created.readBigUInt64LE().toString(),cpuMs:Number(kernel.readBigUInt64LE()+user.readBigUInt64LE())/10000,
        rssBytes:measured?word(m,8+width):null,privateBytes:measured?word(m,8+8*width):null}
    }}
  }
  if(process.platform==='linux'){
    const stat=()=>readFileSync('/proc/'+pid+'/stat','utf8').split(/\) (?=[A-Z] )/u).at(-1)!.split(' ')[19]
    try {
      const created=stat()
      if(!created)return
      return {close:()=>{},read:()=>{
        try{
          if(stat()!==created)return null
          const rss=/^VmRSS:\s+(\d+) kB/mu.exec(readFileSync('/proc/'+pid+'/status','utf8'))
          return stat()===created?{created,rssBytes:rss?Number(rss[1])*1024:null,privateBytes:null,cpuMs:null}:null
        }catch{return null}
      }}
    }catch{return}
  }
}
