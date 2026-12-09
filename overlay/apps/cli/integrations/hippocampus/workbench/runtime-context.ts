/** Isolated pipe to the already installed project Runtime. No project Hook or shared ledger is opened. */
import { execFile } from 'node:child_process'
import { join } from 'node:path'
export function runtimeContext(python: string, event: Record<string, unknown>, signal?: AbortSignal, wheel?: string): Promise<Record<string,unknown>> {
  return new Promise((resolve,reject) => {
    const script = join(import.meta.dirname,'runtime_context.py')
    const args = wheel ? ['-I','-S','-B',script,'--wheel',wheel] : ['-I','-B',script]
    const child = execFile(python,args,{
      windowsHide:true,timeout:8000,maxBuffer:256000,encoding:'utf8',...(signal ? {signal} : {}) },(err,out,diagnostic) => {
      if (err) { reject(new Error('海马体 Runtime 未通过检查（' + (/^\w+$/u.test(diagnostic.trim()) ? diagnostic.trim() : 'process') + '）')); return }
      try { resolve(JSON.parse(out)) } catch { reject(new Error('海马体 Runtime 返回的数据无效')) }
    })
    child.stdin?.on('error',() => {})
    child.stdin?.end(JSON.stringify(event))
  })
}
