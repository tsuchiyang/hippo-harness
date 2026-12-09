import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { HippoError, isSnapshot, type Snapshot, type Task } from './state.ts'
import type { WorkspaceCatalog } from './workspace-catalog.ts'

export interface WorkspaceColumn { id: string; width: number; collapsed: boolean }

/** Opening the board reads committed workspace state without allocating execution hosts. */
export class WorkspaceOverview {
  constructor(private readonly catalog: WorkspaceCatalog, private readonly legacy: ()=>Snapshot) {
    catalog.db.exec('CREATE TABLE IF NOT EXISTS board_layout (id INTEGER PRIMARY KEY CHECK (id=1), columns TEXT NOT NULL)')
  }
  layout(): WorkspaceColumn[] {
    const row=this.catalog.db.prepare('SELECT columns FROM board_layout WHERE id=1').get()
    return row ? JSON.parse(String(row.columns)) : [{id:this.catalog.getSelected(),width:350,collapsed:false}]
  }
  save(value: unknown) {
    if (!Array.isArray(value)) throw new HippoError('WORKSPACE_LAYOUT','分栏格式无效')
    const ids=new Set<string>(), columns:WorkspaceColumn[]=[]
    for (const col of value) {
      if (!col||typeof col.id!=='string'||ids.has(col.id)||!Number.isInteger(col.width)||col.width<260||col.width>800||typeof col.collapsed!=='boolean')
        throw new HippoError('WORKSPACE_LAYOUT','每个分栏需要有效的工作区和宽度')
      if (col.id!=='legacy') this.catalog.get(col.id)
      ids.add(col.id); columns.push({id:col.id,width:col.width,collapsed:col.collapsed})
    }
    this.catalog.db.prepare('INSERT OR REPLACE INTO board_layout VALUES(1,?)').run(JSON.stringify(columns))
    return columns
  }
  data(id: string) {
    if (id==='legacy') return this.legacy()
    this.catalog.get(id)
    const path=join(this.catalog.home,'workspaces',id,'workbench.sqlite')
    if (!existsSync(path)) return null
    const db=new DatabaseSync(path,{readOnly:true})
    try {
      const row=db.prepare('SELECT body FROM state WHERE id=1').get()
      if (!row) return null
      const snapshot:unknown=JSON.parse(String(row.body))
      if (!isSnapshot(snapshot)||snapshot.workspace?.id!==id) throw new HippoError('WORKSPACE_IDENTITY','工作区记录归属不符')
      return snapshot
    } finally {db.close()}
  }
  summary(id: string) {
    const snap=this.data(id), peers=snap?.peers?.filter(p=>p.status!=='ended')??[]
    const tasks=[...(snap?.tasks??[])].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))
    const charges=tasks.flatMap(t=>t.runtime?.charges??[])
    const row=(task:Task)=>({id:task.id,title:task.title,state:task.state,thread:task.compose?.threadId,
      actor:peers.find(p=>p.id===task.compose?.peerId)?.name,updatedAt:task.updatedAt})
    return {id,state:snap?.workspace?.state??'active',seq:snap?.seq??0,
      resources:{requests:charges.filter(c=>c.attempt?!!c.attempt.dispatchedAt:c.state==='observed'||c.wireIn!==undefined).length,
        pending:charges.filter(c=>c.state!=='observed'||c.attempt?.usageStatus==='unknown'||c.attempt?.costStatus==='unknown').length,
        observedTokens:charges.reduce((sum,c)=>sum+(c.state==='observed'&&c.attempt?.usageStatus!=='unknown'?(c.input??0)+(c.output??0):0),0)},
      agents:peers.map(p=>({id:p.id,name:p.name,status:p.status,task:p.taskId})),
      running:tasks.filter(t=>['working','queued','cancelling'].includes(t.state)).map(row),
      waiting:tasks.filter(t=>['interrupted','blocked'].includes(t.state)||t.runtime?.interactions?.length).map(row),
      recent:tasks.filter(t=>['completed','failed','canceled'].includes(t.state)).slice(0,8).map(row)}
  }
}
