import {projectName,readBounded,usualTextName,utf8} from './composition-files.ts'
import {isCheck} from './continuity.ts'

/** Optional restrictions on the existing task contract. An absent field retains its original meaning. */
export interface TaskRestrictions {
  noTests?:true
  readOnly?:true
  allowedEdits?:string[]
  protectedPaths?:string[]
}

const pathWords=/[\p{L}\p{N}_./-]+/gu
const pathExtension=/\.(?:[cm]?[jt]sx?|py|rs|go|json|txt|md|css|html|ya?ml)(?=$|[^\w./-])/iu
const fileKey=(s:string)=>process.platform==='win32'?s.toLowerCase():s
const repair=/(?:修改|改动|更改|修复|修好|改好|写入|编辑|改代码|动手|下手|(?:^|只|先|可以|开始|请|直接|现在)(?:修|改)(?=\s|$)|\b(?:fix|repair|edit|modify|implement|update|write|change|create)\b)/iu
const testAction=/(?:跑|运行|重跑|执行|通过|重新).{0,18}(?:测试|用例|\btest\b|<project-check>)|\b(?:run|rerun|pass|execute)\s+(?:(?:the|unit|project|existing|all|relevant|smoke|these)\s+)*(?:tests?\b|<project-check>)/iu
const review=/(?:供我|由我|等我|待我|让我|需要我|交给我)[^。！？\r\n]{0,8}(?:验收|评审|审阅|审核|确认|判断是否满意)|我来(?:验收|评审|审阅|确认)|\b(?:for my (?:review|approval)|(?:wait for|require) my (?:review|approval)|let me (?:review|approve))\b/iu
// In 分别修改 and 识别字段, 别 belongs to a word. In 先别修改 it negates the action.
const forbid=/(?:不要|不能|不可|禁止|暂缓|无需|不必|不用|不得|先不|暂不|不许|(?<![分特区识鉴甄辨类级性个组])别|不(?:跑|改|动|修|写|测|执行|运行)|跳过|\b(?:do not|don't|don’t|must not|never|skip|avoid|without|no)\b)/iu
const restrictReview=/(?:只(?:做|需|要)?(?:代码)?(?:审查|审阅|审计|审核|审|看|分析|检查)|仅(?:作|做|限)?(?:代码)?(?:审查|审阅|分析|检查)|^先审(?:查|阅|计|核)?(?:$|\s)|我说下手再下手|只读(?:模式|审查|检查)?|\breview[ -]only\b|\b(?:only|just)\s+review\b|\bread[- ]only\b|\breview first\b)/iu
const writeSubject=/(?:修改|改动|更改|编辑|写入|写代码|修复|下手|动手|改|动文件|写文件|\b(?:chang(?:e|es|ing)|edit(?:s|ing)?|writ(?:e|es|ing)|repair|fix|modify|modifications?|touch|implement|create)\b)/iu
const testSubject=/(?:测试|用例|<project-check>|\btest(?:s|ing)?\b|\bpytest\b)/iu
const conditional=/^(?:如果|假如|假设|例如|比如|示例|我说|等我说|等我确认|\s*(?:if|unless|for example|example|when I say)\b)/iu
const directEdit=/^(?:(?:请|你|现在|可以|允许|开始|直接|再|只|帮我|把|能|先|也)\s*)*(?:修|改|编辑|更改|写入|下手|动手)|^(?:(?:please|now|you (?:may|can)|go ahead and|only|also)\s+)*(?:fix|repair|edit|modify|update|write|implement|create|change)\b/iu
const directTest=/^(?:(?:请|你|现在|可以|允许|开始|直接|再|先|帮我|也)\s*)*(?:跑|运行|重跑|执行|通过)|^(?:(?:please|now|you (?:may|can)|go ahead and|also)\s+)*(?:run|rerun|execute|pass)\b/iu
const untick=(s:string)=>s.replace(/^(?:\.\/)+/u,'')
function paths(s:string){
  // Separate Chinese verbs from a bare filename without losing Unicode project filenames in quotes.
  const separated=s.replace(/(?:修改|修复|编辑|写入|改动|更改|只修|只改|不要改|别改)(?=[a-z0-9_./-])/giu,' ')
  return [...new Set(Array.from(separated.matchAll(pathWords),m=>{
    if(usualTextName(m[0]))return untick(m[0])
    const extension=pathExtension.exec(m[0])
    return extension?untick(m[0].slice(0,extension.index+extension[0].length)):''
  }).filter(p=>p&&projectName(p)))]
}
function clauses(text:string){
  const quotedPaths:string[]=[]
  const unquoted=text.replaceAll('\u001f',' ').replace(/(?:\x60{3}[\s\S]*?(?:\x60{3}|$)|~~~[\s\S]*?(?:~~~|$))/gu,' ')
    .replace(/^[ \t]*>[^\n]*/gmu,' ')
    .replace(/“([^”\n]*)”|"([^"\n]*)"|\x60([^\x60\n]*)\x60|「([^」\n]*)」|(?<!\w)'([^'\n]+)'(?!\w)/gu,(_m,...groups)=>{
      const value=String(groups.slice(0,5).find(s=>s!==undefined)??'').trim()
      const path=untick(value.replaceAll('\\','/'))
      if(projectName(path)&&usualTextName(path))return ' \u001f'+(quotedPaths.push(path)-1)+'\u001f '
      return isCheck(value)?' <project-check> ':' '
    })
  return unquoted.split(/[\n,，。!！?？;；]|\.(?=\s|$)|(?:但是|但要|然后|不过)|\b(?:but|then)\b/iu).map(raw=>{
    const named=Array.from(raw.matchAll(/\u001f(\d+)\u001f/gu),m=>quotedPaths[Number(m[1])]!)
    const clause=raw.replace(/\u001f\d+\u001f/gu,' ').trim()
    return {clause,named:[...named,...paths(clause)]}
  })
}

/** Only genuine owner turns enter this parser. It can narrow admission, never grant workspace trust. */
export function ownerDirection(messages:string[],infer=true){
  let readOnly=false,reviewOnly=false,tests:boolean|undefined,manualReview=false,generalRepair=false
  const protectedPaths=new Map<string,string>(),editPaths=new Map<string,string>()
  for(const message of messages)for(const {clause,named} of clauses(message)){
    const negative=forbid.test(clause),onlyReview=restrictReview.test(clause)
    if(onlyReview){
      readOnly=true;reviewOnly=true;generalRepair=false;editPaths.clear()
      if(tests!==false)tests=undefined
    }
    if(negative){
      if(testSubject.test(clause))tests=false
      if(review.test(clause))manualReview=false
      if(writeSubject.test(clause)){
        if(!named.length){readOnly=true;generalRepair=false;editPaths.clear()}
        for(const p of named){protectedPaths.set(fileKey(p),p);editPaths.delete(fileKey(p))}
      }
      continue
    }
    if(onlyReview||conditional.test(clause))continue
    if(testAction.test(clause)&&(!(reviewOnly||tests===false)||directTest.test(clause)))tests=true
    if(review.test(clause))manualReview=true
    if(repair.test(clause)&&(!(readOnly||protectedPaths.size)||directEdit.test(clause))){
      if(named.length&&/^(?:只(?:能)?(?:修|改|编辑|写)|(?:please\s+)?only\s+(?:edit|fix|modify|change|write)\b)/iu.test(clause)){
        readOnly=true;editPaths.clear()
      }
      if(!named.length&&!(readOnly&&/\.[\w-]{1,24}\b/u.test(clause))){readOnly=false;reviewOnly=false;generalRepair=true}
      for(const p of named){editPaths.set(fileKey(p),p);protectedPaths.delete(fileKey(p))}
    }
  }
  const allowed=[...editPaths.values()],blocked=[...protectedPaths.values()]
  const restrictions:TaskRestrictions={
    ...(tests===false||reviewOnly&&tests!==true?{noTests:true}:{}),
    ...(readOnly?{readOnly:true,...(allowed.length?{allowedEdits:allowed}:{})}:{}),
    ...(blocked.length?{protectedPaths:blocked}:{}),
  }
  return {test:infer&&tests===true,review:infer&&manualReview,mayRepairCode:infer&&(generalRepair||allowed.length>0),
    editPaths:infer?allowed:[],...(Object.keys(restrictions).length?{restrictions}:{})}
}

export function blockedEdit(r:TaskRestrictions,path:string){
  const key=fileKey(path)
  return r.protectedPaths?.some(p=>fileKey(p)===key)||
    Boolean(r.readOnly&&!r.allowedEdits?.some(p=>fileKey(p)===key))
}

/** A declared project script can be offered as a suggestion. Its script body never enters the prompt. */
export async function declaredNodeCheck(cwd:string){
  try{
    const manifest=JSON.parse(utf8(await readBounded(cwd,'package.json',65536)))
    if(typeof manifest?.scripts?.test!=='string'||!manifest.scripts.test.trim())return
    if(manifest.packageManager===undefined)return 'npm test'
    const tool=typeof manifest.packageManager==='string'&&/^(npm|pnpm|yarn|bun)@[\w.+-]+$/u.exec(manifest.packageManager)
    if(tool)return tool[1]+' test'
  }catch{ /* Missing, unreadable or concurrent edits leave the check unspecified. */ }
}
