import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export function openLedger(path: string, schema: string) {
  mkdirSync(dirname(path), {recursive:true})
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
    atomic(db,()=>db.exec(schema))
    return db
  } catch (e) { db.close(); throw e }
}
export function atomic<T>(db: DatabaseSync, mutate:()=>T): T {
  db.exec('BEGIN IMMEDIATE')
  try { const result=mutate(); db.exec('COMMIT');return result }
  catch (e) { db.exec('ROLLBACK');throw e }
}
export function processAlive(pid: number) {
  try { process.kill(pid,0);return true }
  catch (e) { return !(e && typeof e==='object' && 'code' in e && e.code==='ESRCH') }
}
