import {registerHooks} from 'node:module'
import {readFileSync} from 'node:fs'
import {basename,join} from 'node:path'
import {createHash} from 'node:crypto'
import {fileURLToPath,pathToFileURL} from 'node:url'

// Preserve the installed module URL, package lookup and import.meta.dirname for an application delta.
const modules=new Map()
const preview=process.env.HIPPO_PREVIEW_MODULES
delete process.env.HIPPO_PREVIEW_MODULES
for(const [url,[file,digest]] of Object.entries(preview?JSON.parse(preview):{})){
  const bytes=readFileSync(file)
  if(createHash('sha256').update(bytes).digest('hex')!==digest)throw Error('本地预览模块内容校验失败')
  // Python's Path.as_uri encodes @ in package scopes. Node resolves both spellings to its own file URL.
  modules.set(pathToFileURL(fileURLToPath(url)).href,bytes)
}
const file=process.env.HIPPO_APP_DELTA
delete process.env.HIPPO_APP_DELTA
if(file){
  const bytes=readFileSync(file)
  if(createHash('sha256').update(bytes).digest('hex')!==basename(file))throw Error('工作台候选模块内容校验失败')
  modules.set(pathToFileURL(join(import.meta.dirname,'hippo.mjs')).href,bytes)
}
registerHooks({load(url,context,next){
  const source=modules.get(url)
  return source?{format:'module',source,shortCircuit:true}:next(url,context)
}})
