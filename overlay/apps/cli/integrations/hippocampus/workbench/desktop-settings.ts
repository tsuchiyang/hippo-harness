/** Profile-owned desktop defaults. Old workbench stores need no schema migration. */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { object } from './state.ts'
import { plainDirectory } from './composition-files.ts'
import { effortId } from './model-reasoning.ts'

import { priceTable, type ModelPrice } from './model-price.ts'

const portableValues: Record<string,readonly unknown[]> = {
  language:['zh-CN','en'],theme:['system','light','dark'],sendKey:['Enter','Ctrl+Enter'],
  fontScale:['standard','large'],density:['comfortable','compact'],motion:[true,false],transparent:[true,false],
}
const portableFormat = 'hippo-preferences/v1'

/** Replace an owned small desktop document only after its complete next contents have been flushed. */
export function writeDesktopDocument(file:string, value:unknown) {
  const temp=file+'.'+randomUUID()+'.tmp'
  const fd=openSync(temp,'wx',0o600)
  try {
    try{writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fsyncSync(fd)}finally{closeSync(fd)}
    renameSync(temp,file)
  }finally{rmSync(temp,{force:true})}
}

export interface DesktopOptions {
  language: 'zh-CN'|'en'; theme: 'system'|'light'|'dark'; sendKey: 'Enter'|'Ctrl+Enter'
  defaultProject: string; restoreTask: boolean; learning: boolean; autoRotate: boolean
  transparent: boolean; motion: boolean
  fontScale: 'standard'|'large'; density: 'comfortable'|'compact'
  professional: boolean; projectLock: boolean
  prices?: Record<string,ModelPrice>
  reasoningEfforts?: Record<string,string>
  windowBytes: number; requests: number; usd: number|null; taskMinutes: number|null; proxy: string
}
export class DesktopSettings {
  private file: string
  readonly defaults: DesktopOptions
  constructor(readonly home:string, windowBytes=96000) {
    this.file=join(home,'desktop-options.json')
    this.defaults={transparent:true,motion:true,fontScale:'standard',density:'comfortable',professional:false,projectLock:false,language:'zh-CN',theme:'dark',sendKey:'Enter',defaultProject:'',restoreTask:true,learning:true,autoRotate:true,windowBytes,requests:0,usd:null,taskMinutes:null,proxy:''}
  }
  read() {
    const raw=existsSync(this.file)?readFileSync(this.file,'utf8'):'{}'
    const stored=object(JSON.parse(raw))
    return {customized:Object.keys(stored),revision:createHash('sha256').update(raw).digest('hex'),options:{...this.defaults,...stored} as DesktopOptions,home:this.home}
  }
  portable() {
    const {options}=this.read()
    return {format:portableFormat,values:Object.fromEntries(Object.entries(portableValues).map(([key,allowed])=>{
      const value=options[key as keyof DesktopOptions]
      if(!allowed.includes(value))throw Error('请选择有效的 Hippo 外观与快捷键偏好文件')
      return [key,value]
    }))}
  }
  importPortable(body:Record<string,unknown>) {
    const doc=object(body.document), values=object(doc.values)
    if(doc.format!==portableFormat||Object.keys(doc).some(k=>k!=='format'&&k!=='values')
      ||!Object.keys(values).length||Object.keys(values).some(k=>!Object.hasOwn(portableValues,k)))
      throw Error('请选择有效的 Hippo 外观与快捷键偏好文件')
    return this.save({revision:body.revision,values})
  }
  async save(body:Record<string,unknown>) {
    const input=object(body.values), v:Partial<DesktopOptions>={}
    for(const [key,value] of Object.entries(input)) {
      if(Object.hasOwn(portableValues,key)&&portableValues[key]!.includes(value))Object.assign(v,{[key]:value})
      else if(key==='defaultProject'&&typeof value==='string') v.defaultProject=value?await plainDirectory(value):''
      else if((key==='restoreTask'||key==='learning'||key==='autoRotate'||key==='professional'||key==='projectLock')&&typeof value==='boolean') v[key]=value
      else if(key==='windowBytes'&&Number.isSafeInteger(value)&&Number(value)>=8000&&Number(value)<=2000000) v.windowBytes=Number(value)
      else if(key==='requests'&&Number.isSafeInteger(value)&&Number(value)>=0&&Number(value)<=100000) v.requests=Number(value)
      else if(key==='usd'&&(value===null||typeof value==='number'&&Number.isFinite(value)&&value>=0)) v.usd=value
      else if(key==='taskMinutes'&&(value===null||typeof value==='number'&&Number.isSafeInteger(value)&&value>=1&&value<=60)) v.taskMinutes=value
      else if(key==='prices') v.prices=priceTable(value)
      else if(key==='reasoningEfforts') {
        const entries=Object.entries(object(value))
        if(entries.length>500 || entries.some(([id,effort])=>id.length>300 || !/^(?:gpt-|local:|dsh:)[^\s\p{C}]+$/u.test(id) || !effortId(effort))) throw Error('模型推理等级无效')
        v.reasoningEfforts=Object.fromEntries(entries) as Record<string,string>
      }
      else if(key==='proxy'&&typeof value==='string') {
        if(value){const u=new URL(value);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('请输入 HTTP 代理地址和端口')}
        v.proxy=value.trim()
      } else throw Error('设置值无效：'+key)
    }
    const current=this.read()
    if(body.revision!==current.revision)throw Error('设置已从其他窗口更改，请重新读取')
    const stored=Object.fromEntries(current.customized.map(k=>[k,current.options[k as keyof DesktopOptions]]))
    if (body.inherit !== undefined) {
      if (!Array.isArray(body.inherit) || !body.inherit.every(key => typeof key === 'string' && (Object.hasOwn(this.defaults,key)||key==='prices') && !Object.hasOwn(v,key))) {
        throw Error('请选择要恢复默认的设置')
      }
      for (const key of body.inherit) delete stored[key]
    }
    writeDesktopDocument(this.file,{...stored,...v})
    return this.read()
  }
}
