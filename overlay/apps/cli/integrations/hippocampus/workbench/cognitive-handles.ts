import type {DatabaseSync} from 'node:sqlite'
import {atomic} from './coordination-db.ts'

export type HandleKind='J'|'E'|'W'|'O'|'S'|'H'|'M'|'G'|'P'|'T'|'A'
export interface HandleRef {kind:HandleKind;id:string;revision?:number;digest?:string;source?:string;grant?:string}
interface Mapping {kind:HandleKind;sequence:number;identity:string}
export const handlePattern=/^([JEWOSHMGPTA])([1-9]\d{0,12})$/u
const kinds=new Set('JEWOSHMGPTA')

function identity(r:HandleRef):string {
  if(!kinds.has(r.kind)||!r.id||r.id.length>1024||r.revision!==undefined&&(!Number.isSafeInteger(r.revision)||r.revision<0)||
    r.digest!==undefined&&!/^[a-f0-9]{64}$/u.test(r.digest))throw Error('引用身份无效')
  return JSON.stringify({kind:r.kind,id:r.id,...(r.revision!==undefined?{revision:r.revision}:{}),...(r.digest?{digest:r.digest}:{}),
    ...(r.source?{source:r.source}:{}),...(r.grant?{grant:r.grant}:{})})
}

/** A projection inside the owning Store. No access decisions or source objects live in this table. */
export class CognitiveHandles {
  constructor(private db:DatabaseSync,private principal:(taskId:string,agentId:string)=>boolean){
    db.exec(`CREATE TABLE IF NOT EXISTS cognitive_handles (
      task TEXT NOT NULL, agent TEXT NOT NULL, kind TEXT NOT NULL, sequence INTEGER NOT NULL, identity TEXT NOT NULL,
      PRIMARY KEY(task,agent,kind,sequence), UNIQUE(task,agent,kind,identity))`)
  }
  issue(task:string,agent:string,ref:HandleRef):string {
    if(!this.principal(task,agent))throw Error('引用不属于当前任务成员')
    const canonical=identity(ref), query=this.db.prepare('SELECT sequence FROM cognitive_handles WHERE task=? AND agent=? AND kind=? AND identity=?')
    const old=query.get(task,agent,ref.kind,canonical)
    if(old)return ref.kind+old.sequence
    return atomic(this.db,()=>{
      const reused=query.get(task,agent,ref.kind,canonical)
      if(reused)return ref.kind+reused.sequence
      const row=this.db.prepare('INSERT INTO cognitive_handles SELECT ?,?,?,COALESCE(MAX(sequence),0)+1,? FROM cognitive_handles WHERE task=? AND agent=? AND kind=? RETURNING sequence')
        .get(task,agent,ref.kind,canonical,task,agent,ref.kind)!
      return ref.kind+row.sequence
    })
  }
  resolve(task:string,agent:string,alias:string,allowed:(ref:HandleRef)=>boolean,kind?:HandleKind):HandleRef {
    const match=handlePattern.exec(alias)
    const scoped=!!match&&(!kind||match[1]===kind)&&this.principal(task,agent)
    if(scoped){
      const row=this.db.prepare('SELECT identity FROM cognitive_handles WHERE task=? AND agent=? AND kind=? AND sequence=?')
        .get(task,agent,match![1]!,Number(match![2]))
      if(row){const ref=JSON.parse(String(row.identity)) as HandleRef;if(allowed(ref))return ref}
    }
    const choices=scoped?this.suggestions(task,agent,allowed,kind??match![1] as HandleKind):[]
    throw Error('此引用当前不可用'+(choices.length?'；可用引用 '+choices.join('、'):''))
  }
  suggestions(task:string,agent:string,allowed:(ref:HandleRef)=>boolean,kind:HandleKind):string[]{
    if(!this.principal(task,agent))return []
    const available:string[]=[]
    // Bounded candidate and response size. Old mappings remain directly addressable.
    const rows=this.db.prepare('SELECT kind,sequence,identity FROM cognitive_handles WHERE task=? AND agent=? AND kind=? ORDER BY sequence DESC LIMIT 32')
      .all(task,agent,kind) as unknown as Mapping[]
    for(const r of rows){if(allowed(JSON.parse(r.identity)))available.push(r.kind+r.sequence);if(available.length===5)break}
    return available
  }
  /** Called in the same transaction that removes the task after its retention period. */
  releaseTask(task:string){this.db.prepare('DELETE FROM cognitive_handles WHERE task=?').run(task)}
}
