/** Compare immutable briefs and their already-receipted outputs. Markdown stays quoted data. */
export interface AmendmentImpact {
  fromRevision:number
  fromArtifactId?:string
  changedSections:string[]
  retainedOutputs:string[]
  reviewOutputs:string[]
  unchanged:boolean
}

function sections(text:string) {
  const result=new Map<string,{name:string;text:string}>(), counts=new Map<string,number>()
  let title:string|null=null, occurrence=1, fence='', lines:string[]=[]
  function finish() {
    const text=lines.join('\n').trim()
    if(text){
      const name=occurrence===1 ? title??'正文' : title+' ('+occurrence+')'
      result.set(JSON.stringify([title,occurrence]),{name,text})
    }
    lines=[]
  }
  for (const line of text.replace(/\r\n?/gu,'\n').split('\n')) {
    const marker=/^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1]
    const heading=!marker&&!fence?/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line):null
    if(heading){
      finish()
      title=heading[1]!.trim()
      occurrence=(counts.get(title)??0)+1
      counts.set(title,occurrence)
    }
    if(marker){if(!fence)fence=marker;else if(marker[0]===fence[0] && marker.length>=fence.length)fence=''}
    lines.push(line)
  }
  finish()
  return result
}

export function amendmentImpact(before:{text:string;revision:number;digest:string;artifactId?:string},after:{text:string;digest:string},outputs:{name:string;ref:string}[],sameInputs:boolean):AmendmentImpact {
  const old=sections(before.text), current=sections(after.text)
  const oldOrder=[...old.keys()],newOrder=[...current.keys()]
  const keys=[...new Set([...oldOrder,...newOrder])]
  const sharedBefore=oldOrder.filter(key=>current.has(key)),sharedAfter=newOrder.filter(key=>old.has(key))
  const reordered=sharedBefore.some((key,i)=>key!==sharedAfter[i])
  const changed=keys.filter(key=>old.get(key)?.text!==current.get(key)?.text)
  const changedSections=changed.map(key=>(current.get(key)??old.get(key))!.name)
  if(reordered)changedSections.push('章节顺序')
  if(!sameInputs)changedSections.push('所选附件')
  const unchanged=before.digest===after.digest && sameInputs
  const changedText=changed.map(key=>(old.get(key)?.text??'')+'\n'+(current.get(key)?.text??''))
  // Changes to the sequence or shared inputs can affect an output named only in its delivery instructions.
  const globalChange=reordered || changed.some(key=>!old.has(key)||!current.has(key))
    || changedSections.some(name=>/^(?:正文|目标|范围|约束|依赖|验收|输入|objective|goal|scope|constraints?|dependencies|acceptance|inputs?)(?:$|[ ：:])/iu.test(name))
    || changedText.some(text=>!outputs.some(output=>text.includes(output.name)))
  const sameText=keys.filter(key=>!changed.includes(key)).map(key=>current.get(key)?.text).join('\n')
  const retainedOutputs:string[]=[],reviewOutputs:string[]=[]
  for(const output of outputs){
    if(unchanged||!globalChange && sameInputs && sameText.includes(output.name) && !changedText.some(text=>text.includes(output.name)))retainedOutputs.push(output.name)
    else reviewOutputs.push(output.name)
  }
  return {fromRevision:before.revision,...(before.artifactId?{fromArtifactId:before.artifactId}:{}),changedSections:changedSections.slice(0,64).map(s=>s.slice(0,140)),retainedOutputs,reviewOutputs,unchanged}
}
