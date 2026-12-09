/** Read a registered Runtime publication and expose only its accepted reply and project changes. */
import { join } from 'node:path'
import { readdir } from 'node:fs/promises'
import { contextDir, hash, plainDirectory, projectName, readBounded, replyName, samePath, taskLocation, textLimit, utf8 } from './composition-files.ts'
import { saveScratch } from './composition-scratch.ts'
import { HippoError, object } from './state.ts'

export const compositionSchema = 'hippo-workbench-composition/v1'
export interface CompositionManifest {
  schema: typeof compositionSchema
  sourceProject: string
  project: string
  gitHead: string
  before: Record<string, string | null>
  context: Record<string, string>
  thread: string | null
  version: number
  controlDigest: string
  notice: string
}

function requireExport(condition: unknown): asserts condition {
  if (!condition) throw new HippoError('COMPOSITION_EXPORT', '导出文件与本次 Runtime 登记、回执或内容摘要不一致')
}
const sha = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
const loadJson = async (root: string, name: string, limit: number) => object(JSON.parse(utf8(await readBounded(root, name, limit))))

function manifest(value: Record<string, unknown>): CompositionManifest {
  requireExport(value.schema === compositionSchema && typeof value.sourceProject === 'string' && typeof value.project === 'string'
    && typeof value.gitHead === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(value.gitHead)
    && typeof value.notice === 'string' && (typeof value.thread === 'string' || value.thread === null)
    && (value.thread === null) === !!value.sourceProject && Number.isSafeInteger(value.version) && Number(value.version) >= 0 && sha(value.controlDigest))
  const before = object(value.before), context = object(value.context)
  requireExport(Object.entries(before).every(([name, sum]) => projectName(name) && name.toLowerCase() !== replyName && (sum === null || sha(sum))))
  requireExport(Object.entries(context).every(([name, sum]) => [contextDir + '/request.txt', contextDir + '/history.txt'].includes(name) && sha(sum)))
  return { schema: compositionSchema, sourceProject: value.sourceProject, project: value.project, gitHead: value.gitHead,
    before: before as CompositionManifest['before'], context: context as CompositionManifest['context'], thread: value.thread,
    version: Number(value.version), controlDigest: value.controlDigest, notice: value.notice }
}

async function workerReport(directory: string) {
  const logs = await plainDirectory(join(directory, 'runtime-logs'))
  const last = (await readdir(logs)).filter(name => /^\d+-report\.stdout\.log$/u.test(name)).sort().at(-1)
  requireExport(last)
  const lines = utf8(await readBounded(logs, last, 2_000_000)).split(/\r?\n/u)
  // The public launcher may emit ordinary text around its final JSON record.
  for (const line of lines.reverse()) {
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch (error) { if (error instanceof SyntaxError) continue; throw error }
    return object(parsed)
  }
  throw new HippoError('COMPOSITION_EXPORT', '找不到本次 Runtime 的完整报告')
}

/** The caller supplies the accepted worker's task directory, registered stage and export directory.
 * @param options - Paths returned by the Workbench worker and prepareComposition.
 * @returns The exact answer, absolute changed-file export paths and a user-visible delivery description.
 */
export async function finishComposition(options: { directory: string; project: string; exportDirectory: string }): Promise<{ answer: string; files: string[]; delivery: string }> {
  const { directory, home, id } = await taskLocation(options.directory)
  const plan = manifest(await loadJson(directory, 'composition.json', 100_000))
  const exported = await plainDirectory(options.exportDirectory)
  requireExport(samePath(exported, join(directory, 'export')) && samePath(await plainDirectory(options.project), plan.project)
    && samePath(plan.project, join(home, 'composition-runs', id)))
  const accepted = await plainDirectory(join(exported, 'accepted'))
  const prepared = await loadJson(directory, 'runtime-prepared.json', 4096)
  const control = await readBounded(directory, 'runtime-control.json', 100_000)
  requireExport(prepared.controlSha256 === hash(control) && plan.controlDigest === hash(JSON.stringify(JSON.parse(utf8(control)))))
  // Unified diffs can contain escaped before/after text for every declared file.
  const publication = await loadJson(exported, 'publication.json', 64 * textLimit * 12 + 100_000)
  requireExport(publication.schema === 'hippocampus-harness-publication/v1' && typeof prepared.runId === 'string'
    && publication.run_id === prepared.runId && publication.git_head === plan.gitHead && Array.isArray(publication.receipts)
    && publication.receipts.length === 1 && Array.isArray(publication.deleted_paths) && !publication.deleted_paths.length
    && Array.isArray(publication.changes) && publication.changes.length > 0 && publication.changes.length <= 64)
  const receipt = object(publication.receipts[0])
  requireExport(receipt.status === 'committed' && receipt.task_id === prepared.runId + '-task-1' && typeof receipt.commit_id === 'string'
    && receipt.commit_id.length > 0 && typeof receipt.verification_ref === 'string' && receipt.verification_ref.startsWith('verification_bundle-')
    && receipt.artifact_snapshot_ref === publication.snapshot_ref)
  const report = await workerReport(directory)
  requireExport(report.runId === prepared.runId && report.status === 'completed' && report.head === publication.snapshot_ref
    && object(report.registration).sha256 === prepared.controlSha256 && Array.isArray(report.tasks) && report.tasks.length === 1)
  const task = object(report.tasks[0]), committed = object(task.receipt)
  requireExport(task.state === 'committed' && task.taskId === receipt.task_id && committed.status === 'committed'
    && committed.task_id === task.taskId && committed.commit_id === receipt.commit_id && committed.verification_ref === receipt.verification_ref
    && committed.artifact_snapshot_ref === report.head)
  const headFiles = object(report.headFiles)

  const expected = new Map<string, string | null>(Object.entries({ ...plan.before, ...plan.context, [replyName]: null }))
  const changes = new Map<string, number>()
  for (const value of publication.changes) {
    const row = object(value), name = row.path
    requireExport(typeof name === 'string' && (name === replyName || Object.hasOwn(plan.before, name)) && !changes.has(name))
    const before = expected.get(name)
    requireExport(row.operation === (before === null ? 'create' : 'modify')
      && (before === null ? row.before === null : object(row.before).sha256 === before))
    const after = object(row.after)
    requireExport(sha(after.sha256) && after.sha256 !== before && Number.isSafeInteger(after.byte_size)
      && Number(after.byte_size) >= 0 && Number(after.byte_size) <= textLimit)
    expected.set(name, after.sha256)
    changes.set(name, Number(after.byte_size))
  }
  requireExport(changes.has(replyName))
  const changed = new Map<string, Buffer>()
  let answer = ''
  const names = [...expected.keys()].filter(name => expected.get(name) !== null).sort()
  requireExport(names.length === Object.keys(headFiles).length)
  for (const name of names) {
    const ref = object(headFiles[name])
    const bytes = await readBounded(accepted, name)
    requireExport(hash(bytes) === ref.sha256 && ref.sha256 === expected.get(name) && ref.byte_size === bytes.length
      && (!changes.has(name) || changes.get(name) === bytes.length))
    if (name === replyName) answer = utf8(bytes)
    else if (changes.has(name)) changed.set(name, bytes)
  }
  requireExport(answer.trim())

  let delivery = '已导出至 ' + accepted + '。'
  if (plan.sourceProject) delivery += ' 所选项目保留原文件。'
  else if (changed.size && plan.thread) {
    const applied = await saveScratch(home, plan.thread, plan.version, id, changed)
    delivery += applied ? ' 已将文件应用到本对话的临时项目，后续消息可以继续编辑。' : ' 另一轮已更新本对话文件，本轮仅导出。'
  }
  const syntax = [...new Set([...changed.keys()].flatMap(name => {
    if (/\.pyi?$/iu.test(name)) return ['Python']
    if (/\.json$/iu.test(name)) return ['JSON']
    if (/\.[cm]?js$/iu.test(name)) return ['JavaScript']
    return []
  }))]
  delivery += ' 已核验非空回复、文本格式和导出摘要。'
  if (syntax.length) delivery += ' 已检查变更文件的 ' + syntax.join('、') + ' 语法。'
  delivery += syntax.length ? ' 内容与运行行为需另行验证。' : ' 内容需另行验证。'
  if (plan.notice) delivery += ' ' + plan.notice
  return { answer, files: [...changed.keys()].map(name => join(accepted, ...name.split('/'))), delivery }
}
