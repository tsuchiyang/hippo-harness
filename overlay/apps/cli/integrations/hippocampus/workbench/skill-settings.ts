import { cp, lstat, mkdir, readFile, readdir, rename } from 'node:fs/promises'
import { join, basename, dirname, relative, isAbsolute, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { plainDirectory } from './composition-files.ts'

const missing=(e:unknown)=>e instanceof Error&&'code' in e&&e.code==='ENOENT'
const namePattern=/^[a-z0-9][a-z0-9_-]{0,95}$/i
async function dirs(path:string) {
  try {await plainDirectory(path);return (await readdir(path,{withFileTypes:true})).filter(e=>e.isDirectory()&&!e.isSymbolicLink()&&namePattern.test(e.name)).map(e=>e.name)}
  catch(e){if(missing(e))return [];throw e}
}
async function child(parent:string,part:string){
  await plainDirectory(parent)
  const path=join(parent,part);await mkdir(path).catch(e=>{if(e.code!=='EEXIST')throw e});return plainDirectory(path)
}
async function checkTree(path:string) {
  for(const entry of await readdir(path,{withFileTypes:true})){
    const file=join(path,entry.name)
    if(entry.isDirectory()&&!entry.isSymbolicLink()){await plainDirectory(file);await checkTree(file)}
    else if(!entry.isFile()||entry.isSymbolicLink()||(await lstat(file)).nlink!==1) throw Error('技能包含链接或特殊文件')
  }
}
/** Move a skill once Windows releases a temporary reader of its files. */
async function moveSkill(source: string, destination: string) {
  const identity = await lstat(source, { bigint: true })
  const delays = [35, 75, 150, 300, 550]
  for (let attempt = 0; ; attempt++) {
    if (attempt) {
      await plainDirectory(source)
      await plainDirectory(dirname(destination))
      const current = await lstat(source, { bigint: true })
      if (current.dev !== identity.dev || current.ino !== identity.ino) throw Error('技能目录已经改变，请刷新后重试')
    }
    const existing = await lstat(destination).catch(error => {
      if (!missing(error)) throw error
      return null
    })
    if (existing) throw Error('目标目录已有同名技能')
    try {
      await rename(source, destination)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error
      const wait = delays[attempt]
      if (wait === undefined) throw Error('Windows 无法移动技能目录，请关闭正在使用该技能的程序并检查目录写入权限。', { cause: error })
      await delay(wait)
    }
  }
}
export async function manageSkills(home:string,body:Record<string,unknown>) {
  const project=body.scope!=='user'&&body.project?await plainDirectory(String(body.project)):null
  const base=project||join(home,'dsh'), parent=project?join(base,'.agents'):base
  const active=join(parent,'skills'),disabled=join(parent,'hippo-disabled-skills')
  const packName=String(body.name||'')
  if(body.action==='list')return {scope:project?'project':'user',directory:active,enabled:await dirs(active),disabled:await dirs(disabled)}
  if(project)await child(base,'.agents')
  const enabledRoot=await child(parent,'skills'),disabledRoot=await child(parent,'hippo-disabled-skills')
  if(body.action==='install') {
    const source=await plainDirectory(String(body.source)),name=basename(source)
    const doc=await readFile(join(source,'SKILL.md'),'utf8')
    if(!namePattern.test(name)||!/^---\r?\n[\s\S]*?^name:\s*[^\r\n]+[\s\S]*?^---\s*$/m.test(doc))throw Error('选择包含有效 SKILL.md 的技能目录')
    const destination=join(enabledRoot,name),rel=relative(source,destination)
    if(!rel||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep)))throw Error('安装位置位于来源目录中')
    if((await dirs(enabledRoot)).includes(name)||(await dirs(disabledRoot)).includes(name))throw Error('同名技能已经存在')
    await checkTree(source)
    const stage=join(await child(parent,'hippo-skill-imports'),randomUUID())
    await cp(source,stage,{recursive:true,force:false,errorOnExist:true});await rename(stage,destination)
  }else{
    if(!namePattern.test(packName))throw Error('请选择已安装的技能')
    const sourceRoot=body.enabled===false?disabledRoot:enabledRoot,source=await plainDirectory(join(sourceRoot,packName))
    let targetRoot:string
    if(body.action==='remove')targetRoot=await child(await child(parent,'hippo-removed-skills'),randomUUID())
    else if(body.action==='toggle')targetRoot=body.enabled===false?enabledRoot:disabledRoot
    else throw Error('未知的技能操作')
    await moveSkill(source,join(targetRoot,packName))
  }
  return {saved:true}
}
