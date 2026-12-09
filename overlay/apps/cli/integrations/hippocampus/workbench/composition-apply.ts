/** Apply a completed conversation's accepted text changes to its original Git working tree. */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileInfo, hash, plainDirectory, projectName, readBounded, samePath, utf8 } from './composition-files.ts'
import { finishComposition } from './composition-delivery.ts'
import { HippoError, object, type Task } from './state.ts'

function lines(bytes: Buffer): string[] {
  return utf8(bytes).match(/[^\n]*\n|[^\n]+$/gu) ?? []
}

/** Use the entire old file as context. Preserve CRLF, trailing newlines and empty files. */
export function replacement(name: string, before: Buffer | undefined, after: Buffer): string {
  const oldLines = before ? lines(before) : []
  const newLines = lines(after)
  const file = (prefix: string) => '"' + prefix + '/' + name + '"'
  let patch = 'diff --git ' + file('a') + ' ' + file('b') + '\n'
  if (!before) patch += 'new file mode 100644\n'
  if (!oldLines.length && !newLines.length) return patch
  const range = (count: number) => (count ? '1,' : '0,') + count
  patch += '--- ' + (before ? file('a') : '/dev/null') + '\n+++ ' + file('b') + '\n'
  patch += '@@ -' + range(oldLines.length) + ' +' + range(newLines.length) + ' @@\n'
  for (const [prefix, content] of [['-', oldLines], ['+', newLines]] as const) {
    for (const line of content) patch += prefix + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')
  }
  return patch
}

export async function gitApply(project: string, patch: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:path|pathext|systemroot|windir|systemdrive|comspec|temp|tmp|home|userprofile|localappdata|programfiles)$/iu.test(key)))
  const child = spawn('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false',
    '-C', project, 'apply', '--whitespace=nowarn', '--unidiff-zero', '--'], {
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' },
    stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: 30000,
  })
  const finished = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new HippoError('APPLY_CONFLICT', 'Git 未能应用这些文件。请检查项目内的改动，任务结果仍可打开。')))
  })
  child.stdin.on('error', () => { /* Git's exit status determines whether it applied the patch. */ })
  child.stdin.end(patch)
  await finished
}

export async function applyComposition(task: Task, home: string): Promise<void> {
  if (task.state !== 'completed' || !task.compose?.project || !Array.isArray(task.result?.files) || !task.result.files.length
    || typeof task.result.exportDirectory !== 'string') throw new HippoError('APPLY_UNAVAILABLE', '这次任务没有可应用到项目的文件')
  const directory = join(home, 'tasks', task.id)
  const project = await plainDirectory(task.compose.project)
  const plan = object(JSON.parse(utf8(await readBounded(directory, 'composition.json', 100000))))
  const stage = join(home, 'composition-runs', task.id)
  if (plan.sourceProject !== project || typeof plan.project !== 'string' || !samePath(plan.project, stage)) throw new HippoError('APPLY_PROJECT', '结果与所选项目不匹配')
  const delivery = await finishComposition({ directory, project: stage, exportDirectory: task.result.exportDirectory })
  const publication = object(JSON.parse(utf8(await readBounded(task.result.exportDirectory, 'publication.json', 64 * 65536 * 12 + 100000))))
  const report = object(task.result.report)
  const committed = Array.isArray(report.tasks) && object(object(report.tasks[0]).receipt)
  if (!committed || committed.artifact_snapshot_ref !== publication.snapshot_ref || publication.run_id !== task.runId ||
    !Array.isArray(publication.changes)) throw new HippoError('APPLY_RECEIPT', '文件与此任务的验收回执不匹配')
  const accepted = join(task.result.exportDirectory, 'accepted')
  const before = object(plan.before)
  const checks = new Map<string, string>()
  const patches: string[] = []
  for (const item of publication.changes) {
    const change = object(item)
    const name = change.path
    if (name === 'reply.md') continue
    if (typeof name !== 'string' || !projectName(name) || !delivery.files.includes(join(accepted, name)) || !Object.hasOwn(before, name)) {
      throw new HippoError('APPLY_PATH', '结果中有未经登记的文件')
    }
    const updated = await readBounded(accepted, name)
    const targetHash = hash(updated)
    if (object(change.after).sha256 !== targetHash) throw new HippoError('APPLY_CHANGED', '导出文件在读取时发生变化')
    checks.set(name, targetHash)
    const current = await fileInfo(project, name) ? await readBounded(project, name) : undefined
    const currentHash = current ? hash(current) : null
    if (currentHash === targetHash) continue
    if (currentHash !== before[name]) throw new HippoError('APPLY_CONFLICT', name + ' 在任务开始后已被修改。请保留现有修改，或基于新内容再发一条任务。')
    patches.push(replacement(name, current, updated))
  }
  if (patches.length) await gitApply(project, patches.join(''))
  for (const [name, expected] of checks) {
    if (hash(await readBounded(project, name)) !== expected) throw new HippoError('APPLY_CHANGED', name + ' 的当前内容与已验收结果不同，请检查项目。')
  }
}
