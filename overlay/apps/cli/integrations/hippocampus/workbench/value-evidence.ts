/** Check an exact project value against static data without loading or executing project code. */
import { parse, type Expression } from 'acorn'
import { lstatSync } from 'node:fs'
import { extname, join } from 'node:path'
import { projectName } from './composition-files.ts'
import { digest, localPath, type Job } from './continuity.ts'
import { pointerTarget, smallFile } from './experience-state.ts'

type Source = {file:string} | {entry:true}
export interface ValueEvidence {
  goal:number; status:'matched'|'mismatch'|'unverified'; answerHash:string
  source?:string; sourceHash?:string; field?:string[]; readJob?:string
}
interface Leaf {keys:string[]; text:string; first:number; last:number}
const dataFile=/\.(?:json|txt|[cm]?js)$/iu
const namedFile=/[\x60"“]([^\x60"”\r\n]+?\.(?:json|txt|[cm]?js))[\x60"”]|(?:^|[\s(])((?:\.\/)?[\w./\\-]+\.(?:json|txt|[cm]?js))(?=$|[\s,.;:，。)])/giu

export function valueSource(goal:string):Source|undefined {
  if (!/(?:只|仅)(?:需|要)?(?:回复|回答|回|返回|输出|交付|给出)|\b(?:return|output|print|give(?: me)?|reply with|respond with)\s+(?:only|just)\b|\b(?:value|identifier|code|word)\s+only\b/iu.test(goal)) return
  // Only check retrieval. Metadata and transformations have a different expected answer.
  if (/计算|算出|生成|换算|转换|拼接|截取|转成|大写|小写|\b(?:calculate|compute|generate|convert|concatenate|encode|decode|uppercase|lowercase|derive the|hash the)\b/iu.test(goal)) return
  if (/\b(?:sha[- ]?(?:1|256|512)|md5|hash|digest|checksum|length|size|line count|number of lines)\s+(?:of|for)\b|(?:文件|内容|源码)(?:的)?(?:哈希|散列|摘要|长度|大小|行数)/iu.test(goal)) return
  if (/\b(?:file\s*name|(?:file|entry)\s+path|path\s+to|path\s+of\s+the\s+file|entry(?:\s*point)?\s+(?:path|location)|test\s+(?:status|result)|yes\s+or\s+no)\b|(?:入口(?:文件)?|该文件)(?:的)?(?:路径|文件名|位置)|(?:只|仅)(?:返回|回复|输出)(?:是或否|测试结果)/iu.test(goal)) return
  if (/\b(?:only|just)\s+(?:(?:its|the|their|a|relative|absolute)\s+)*path\b|(?:只|仅)(?:返回|回复|输出)(?:相对|绝对)?路径/iu.test(goal)) return
  const named=new Set<string>()
  for (const match of goal.matchAll(namedFile)) {
    const file=(match[1]??match[2])!.replace(/\\/gu,'/').replace(/^\.\//u,'')
    if (projectName(file)) named.add(file)
  }
  if (named.size===1) return {file:[...named][0]!}
  if (!named.size && /(?:模块|包|程序)(?:的)?(?:公开|公共)?入口|\b(?:package|module)\s+entr(?:y|ypoint)\b|\bentry\s+point\b/iu.test(goal)) return {entry:true}
}

function sourcePath(cwd:string,source:Source) {
  if ('file' in source) return localPath(cwd,source.file)
  if (!localPath(cwd,'package.json')) return
  try {
    const manifest=JSON.parse(smallFile(join(cwd,'package.json'))??'')
    // An explicit exports map takes precedence over main. Conditional exports need a runtime resolver.
    if (Object.hasOwn(manifest,'exports')) {
      const root=typeof manifest.exports==='string'?manifest.exports:manifest.exports?.['.']
      return typeof root==='string' && root.startsWith('./')?localPath(cwd,root):undefined
    }
    return pointerTarget(cwd,'main')
  } catch { return }
}
function flatten(node:Expression,keys:string[],out:Leaf[]):boolean {
  if (keys.length>16 || out.length>=512) return false
  if (node.type==='ObjectExpression') {
    const seen=new Set<string>()
    for (const p of node.properties) {
      if (p.type!=='Property' || p.kind!=='init' || p.computed || p.shorthand || p.method) return false
      const key=p.key.type==='Identifier'?p.key.name:p.key.type==='Literal'?p.key.value:undefined
      if (typeof key!=='string' || key==='__proto__' || seen.has(key)) return false
      seen.add(key)
      if (!flatten(p.value,[...keys,key],out)) return false
    }
    return true
  }
  if (node.type==='ArrayExpression') return node.elements.every((v,i)=>!!v && v.type!=='SpreadElement' && flatten(v,[...keys,String(i)],out))
  if (node.type!=='Literal' || node.value===undefined || node.regex || !node.loc) return false
  out.push({keys,text:String(node.value),first:node.loc.start.line,last:node.loc.end.line})
  return true
}
function literals(file:string,body:string):Leaf[] {
  const ext=extname(file).toLowerCase(), out:Leaf[]=[]
  if (ext==='.txt') {
    const text=body.replace(/\r?\n$/u,'')
    return text && !/[\n\r]/u.test(text)?[{keys:[],text,first:1,last:1}]:[]
  }
  try {
    if (ext==='.json') JSON.parse(body)
    const ast=parse(ext==='.json'?'('+body+'\n)':body,{ecmaVersion:'latest',sourceType:'module',locations:true})
    const statements=ast.body.filter(s=>s.type!=='EmptyStatement' && !(s.type==='ExpressionStatement' && s.directive==='use strict'))
    if (statements.length!==1) return []
    const s=statements[0]!
    if (s.type==='ExportNamedDeclaration' && s.declaration?.type==='VariableDeclaration' && s.declaration.kind==='const') {
      for (const decl of s.declaration.declarations) if (decl.id.type!=='Identifier' || !decl.init || !flatten(decl.init,[decl.id.name],out)) return []
      return out
    }
    let data:Expression|undefined
    if (s.type==='ExportDefaultDeclaration' && s.declaration.type!=='ClassDeclaration' && s.declaration.type!=='FunctionDeclaration') data=s.declaration
    if (s.type==='ExpressionStatement') {
      const e=s.expression
      if (ext==='.json') data=e
      else if (e.type==='AssignmentExpression' && e.operator==='=' && e.left.type==='MemberExpression' && !e.left.computed &&
          e.left.object.type==='Identifier' && e.left.object.name==='module' && e.left.property.type==='Identifier' && e.left.property.name==='exports') data=e.right
    }
    if (data && flatten(data,[],out)) return out
  } catch { /* Dynamic or malformed files do not establish a static value. */ }
  return []
}
function requestedLeaf(file:string,body:string,goal:string) {
  const fieldQuery=goal.replace(namedFile,' ')
  const values=literals(file,body), words=new Set(fieldQuery.toLowerCase().match(/[a-z0-9_$-]+/gu)??[])
  const mentioned=new Set(values.flatMap(v=>v.keys).filter(k=>/^[a-z0-9_$-]+$/iu.test(k)?words.has(k.toLowerCase()):fieldQuery.includes(k)))
  const possible=values.filter(v=>[...mentioned].every(k=>v.keys.includes(k)))
  // Even a one-field object requires the user to identify the field. A scalar export needs no key.
  return possible.length===1 && (!possible[0]!.keys.length || mentioned.size)?possible[0]:undefined
}
function observedRead(home:string,task:string,jobs:Job[],goal:number,file:string,body:string,leaf:Leaf) {
  const lines=body.split(/\r?\n/u)
  for (const j of jobs.filter(j=>j.goal===goal && j.actor==='main' && j.name==='read' && j.path===file && j.status==='succeeded').reverse()) {
    const raw=smallFile(join(home,'tasks',task,'evidence',digest(j.id)+'.txt'))
    if (!raw || digest(raw)!==j.resultDigest) continue
    const content=/<content>\n([\s\S]*)\n<\/content>$/u.exec(raw.replace(/\r\n/gu,'\n'))?.[1]
    if (!content) continue
    const witnessed=new Set<number>()
    for (const match of content.matchAll(/^(\d+): ([^\n]*)$/gmu)) {
      const n=Number(match[1])
      if (n>=leaf.first && n<=leaf.last && lines[n-1]===match[2]) witnessed.add(n)
    }
    if (witnessed.size===leaf.last-leaf.first+1) return j.id
  }
}
export function checkValue(home:string,cwd:string,task:string,goal:number,prompt:string,answer:string,jobs:Job[]):ValueEvidence|undefined {
  const source=valueSource(prompt)
  if (!source) return
  const receipt:ValueEvidence={goal,status:'unverified',answerHash:digest(answer)}
  const file=sourcePath(cwd,source)
  if (!file || !projectName(file) || !dataFile.test(file)) return receipt
  const path=join(cwd,file)
  try {
    const stat=lstatSync(path)
    if (!stat.isFile() || stat.nlink!==1) return receipt
  } catch { return receipt }
  const body=smallFile(path)
  if (body===undefined || /[\u0000\uFFFD]/u.test(body)) return receipt
  const leaf=requestedLeaf(file,body,prompt)
  if (!leaf) return receipt
  const status=answer===leaf.text || answer.trim()===leaf.text?'matched':'mismatch'
  const readJob=status==='matched'?observedRead(home,task,jobs,goal,file,body,leaf):undefined
  return {...receipt,status,source:file,sourceHash:digest(body),field:leaf.keys,...(readJob?{readJob}:{})}
}
