import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileInfo, hash, projectName, readBounded, utf8 } from './composition-files.ts'

const images: Record<string,string> = {png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif'}
export async function previewArtifact(cwd:string,name:string,page:number) {
  const extension=name.split('.').at(-1)?.toLowerCase() ?? ''
  const binary=Boolean(images[extension]) || extension==='pdf'
  const allowed=projectName(binary ? name.slice(0,-extension.length)+'txt' : name)
  if(!allowed)return {kind:'external',reason:'此格式通过系统应用打开。'}
  const info=await fileInfo(cwd,name)
  if(!info)throw Error('当前项目中找不到这个文件。')
  const limit=binary?8*1024*1024:1024*1024
  if(info.size>limit)return {kind:'external',size:info.size,reason:'文件超过内置预览上限 '+(limit/1024/1024)+' MiB，可用系统应用打开。'}
  return previewBytes(name,await readBounded(cwd,name,limit),page)
}

export async function previewBytes(name:string,data:Buffer,page=1) {
  const extension=name.split('.').at(-1)?.toLowerCase()??''
  const version=hash(data),size=data.length
  const limit=images[extension]||extension==='pdf'?8*1024*1024:1024*1024
  if(size>limit)return {kind:'external',size,version,reason:'文件超过内置预览大小上限。'}
  if(extension==='pdf'){
    if(data.subarray(0,5).toString()!=='%PDF-'||!Number.isSafeInteger(page)||page<1)throw Error('PDF 文件或页码无效')
    if(process.platform!=='win32')return {kind:'external',reason:'此平台使用系统 PDF 阅读器。',size,version}
    const rendered=await renderPdf(data,page)
    return {kind:'pdf',size,version,...rendered}
  }
  if(images[extension]){
    const valid=extension==='png'?data.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')):
      extension==='gif'?/^GIF8[79]a/.test(data.subarray(0,6).toString()):
      extension==='webp'?data.subarray(0,4).toString()==='RIFF'&&data.subarray(8,12).toString()==='WEBP':
      data[0]===255&&data[1]===216&&data[2]===255
    if(!valid)return {kind:'external',size,version,reason:'文件内容与图片扩展名不符。'}
    return {kind:'image',size,version,src:'data:'+images[extension]+';base64,'+data.toString('base64')}
  }
  try{return {kind:['html','htm'].includes(extension)?'html':['md','markdown'].includes(extension)?'markdown':'text',text:utf8(data),size,version}}
  catch{return {kind:'external',size,version,reason:'此文件无法作为 UTF-8 文本预览。'}}
}

function renderPdf(data:Buffer,page:number):Promise<{src:string;pages:number;page:number}>{
  return new Promise((resolve,reject)=>{
    const shell=join(process.env.SystemRoot||'C:/Windows','System32/WindowsPowerShell/v1.0/powershell.exe')
    const child=spawn(shell,['-NoProfile','-NonInteractive','-File',join(import.meta.dirname,'pdf-preview.ps1'),String(page)],
      {windowsHide:true,stdio:['pipe','pipe','ignore']})
    let out='';const timer=setTimeout(()=>child.kill(),14000)
    child.stdout.setEncoding('utf8').on('data',(chunk:string)=>{out+=chunk;if(out.length>12000000)child.kill()})
    child.stdin.on('error',()=>{});child.stdin.end(data)
    child.on('error',e=>{clearTimeout(timer);reject(e)})
    child.on('close',code=>{clearTimeout(timer);try{
      if(code!==0)throw Error('Windows PDF 预览暂不可用，可用系统阅读器打开。')
      const item=JSON.parse(out.replace(/^\uFEFF/u,''))
      if(!Number.isSafeInteger(item.pages)||!item.image?.startsWith('iVBOR'))throw Error('PDF 页面无法渲染。')
      resolve({pages:item.pages,page,src:'data:image/png;base64,'+item.image})
    }catch(e){reject(e)}})
  })
}
