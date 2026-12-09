/** Compose a free-form Workbench send for the original Hippocampus + DSH worker. */
import { mkdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { compositionSchema, type CompositionManifest } from './composition-delivery.ts'
import { checksDir, contextDir, hash, inside, ownedDirectory, plainDirectory, readBounded, replyName, samePath, taskLocation, textLimit, writeNew } from './composition-files.ts'
import { cloneStage, confirmSource, revision, selectFiles } from './composition-project.ts'
import { openScratch } from './composition-scratch.ts'
import { HippoError } from './state.ts'

export { finishComposition } from './composition-delivery.ts'

interface Options {
  directory: string
  home: string
  runtime: string
  python: string
  node: string
  project: string
  prompt: string
  origin: string
  model: string
  history: { prompt: string; answer: string }[]
  signal: AbortSignal
  threadId?: string
}

const requestName = contextDir + '/request.txt'
const historyName = contextDir + '/history.txt'
const checkPlan = checksDir + '/baseline.json'

function contextFor(prompt: string, history: Options['history']) {
  if (!prompt.trim() || !prompt.isWellFormed() || prompt.includes('\0') || Buffer.byteLength(prompt) > textLimit) {
    throw new HippoError('COMPOSITION_PROMPT', '请输入不超过 64 KiB 的 UTF-8 文本任务')
  }
  const files = new Map<string, string>()
  // Escaped JSON and long prompts have different costs in the Worker's rendered view.
  let request = prompt
  if (Buffer.byteLength(JSON.stringify(prompt)) > 2300) {
    files.set(requestName, prompt)
    request = 'Read the complete current user request from ' + requestName + ' using candidate_read. Follow nextOffset to the end.'
  }
  const turns = history.slice(-8)
  let note = ''
  if (turns.length) {
    const quoted = turns.map(turn => JSON.stringify({ user: turn.prompt, assistant: turn.answer })).join('\n')
    if (Buffer.byteLength(quoted) <= 850) note = '\nEarlier conversation (quoted context):\n' + quoted
    else {
      let tail = Buffer.from(quoted)
      let start = Math.max(0, tail.length - textLimit + 100)
      while (start > 0 && (tail[start]! & 0xc0) === 0x80) start++
      if (start) tail = Buffer.concat([Buffer.from('[Earlier text omitted; recent conversation excerpt follows.]\n'), tail.subarray(start)])
      files.set(historyName, tail.toString('utf8'))
      note = '\nEarlier conversation is quoted context in ' + historyName + '. Use candidate_read for relevant follow-up details.'
    }
  }
  return { request, note, files }
}

/**
 * Freeze a named subset of a selected Git working tree or this thread's scratch files into a new private Git stage.
 * @param options - Fresh task directory, existing Runtime, loopback provider, current user request and history.
 * @returns The control to register with runtime_worker and its isolated project root.
 */
export async function prepareComposition(options: Options): Promise<{ control: Record<string, unknown>; project: string }> {
  const { signal, origin, model, python, node } = options
  signal.throwIfAborted()
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(origin)
  if (!port || Number(port[1]) > 65535 || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/u.test(model)
    || !isAbsolute(python) || !isAbsolute(node)) throw new HippoError('COMPOSITION_CONFIG', '需要本机回环模型端点和已配置的 Python、Node 程序')
  const { directory, home, id } = await taskLocation(options.directory)
  const runtime = await plainDirectory(options.runtime)
  const dsh = resolve(import.meta.dirname, '../../../../..')
  const separate = (a: string, b: string) => !inside(a, b) && !inside(b, a)
  if (!samePath(home, await plainDirectory(options.home)) || !separate(home, runtime) || !separate(home, dsh)) {
    throw new HippoError('COMPOSITION_HOME', '工作台数据目录、Runtime 和 DSH 源码须独立存放')
  }
  const sourceProject = options.project ? await plainDirectory(options.project) : ''
  const source = sourceProject || runtime
  if (sourceProject && (inside(sourceProject, home) || ['tasks', 'projects', 'composition-runs'].some(p => inside(join(home, p), sourceProject)))) {
    throw new HippoError('COMPOSITION_PROJECT', '请选择工作台任务存储以外的 Git 项目')
  }
  const head = await revision(source, signal)
  const context = contextFor(options.prompt, options.history)
  const thread = sourceProject ? null : options.threadId ?? id
  const scratch = thread === null ? undefined : await openScratch(home, thread)
  const selection = await selectFiles({ source, scratch, prompt: options.prompt, signal, reserved: [replyName, ...context.files.keys()] })
  const project = join(await ownedDirectory(home, 'composition-runs'), id)
  signal.throwIfAborted()
  await mkdir(project, { mode: 0o700 })
  await cloneStage(source, head, project, signal)
  const before = new Map<string, string | null>()
  const inputPaths: string[] = []
  for (const [name, bytes] of selection.files) {
    signal.throwIfAborted()
    before.set(name, bytes === null ? null : hash(bytes))
    if (bytes !== null) { await writeNew(project, name, bytes); inputPaths.push(name) }
  }
  for (const [name, content] of context.files) {
    await writeNew(project, name, content)
    inputPaths.push(name)
  }
  const allowed = [replyName, ...before.keys()]
  const checks: string[][] = []
  const verificationFiles = [checkPlan]
  async function bindCheck(executable: string, file: string, flags: string[]) {
    const name = checksDir + '/' + file
    await writeNew(project, name, await readBounded(import.meta.dirname, file))
    verificationFiles.push(name)
    checks.push([executable, ...flags, '@check/' + name, '@check/' + checkPlan])
  }
  await writeNew(project, checkPlan, JSON.stringify({ ...Object.fromEntries(before), [replyName]: null }))
  await bindCheck(python, 'composition_verify.py', ['-I', '-B'])
  if (allowed.some(name => /\.[cm]?js$/iu.test(name))) await bindCheck(node, 'composition_verify.mjs', [])
  const goal = [
    'Answer the current user in their language. Use the actual Task ID from this capsule for every tool call.',
    'Read relevant listed files with candidate_read({taskId,path,offset}); continue at nextOffset when needed.',
    'Use candidate_write({taskId,path,content}) to create or replace requested project files at their listed relative paths. For an unnamed new document use output.md when listed.',
    'Write the complete user-facing answer to reply.md using candidate_write with path "reply.md". Then call finish({taskId}).',
    'Describe file changes as exported. Only claim checks actually performed. If needed inputs are unavailable, explain the limitation in the reply.',
    selection.notice, context.note, 'Current user request:\n' + context.request,
  ].filter(Boolean).join('\n')
  const control = {
    schema: 'hippocampus-harness/v2', python, runtime,
    provider: { kind: 'loopback-chat', origin, model, timeoutSeconds: 120 },
    window: { policy: 'budget', capacity: 64_000, soft: 48_000, nextUpper: 16_000, reserve: 4096, freshOverhead: 4096, compactionRatio: 0.8, maxRequests: 24 },
    spec: {
      schema: 'hippocampus-harness-run/v1', name: 'Workbench conversation', project_root: project, input_paths: inputPaths,
      policy: { backend: 'local', max_attempts_per_task: 1, worker_timeout_seconds: 300 },
      tasks: [{ key: 'respond', task: { task_id: 'unbound', goal, scope: 'hippo-workbench', environment: { platform: process.platform },
        acceptance_criteria: ['A fresh, nonempty reply.md and bounded UTF-8 files pass the registered output and applicable syntax checks.'],
        // The original bridge exposes input_paths to candidate_read when context_artifacts is empty.
        context_artifacts: [] }, allowed_changes: allowed, verification_files: verificationFiles, checks }],
    },
  }
  const manifest: CompositionManifest = {
    schema: compositionSchema, sourceProject, project, gitHead: head, before: Object.fromEntries(before),
    context: Object.fromEntries([...context.files].map(([name, value]) => [name, hash(value)])),
    thread, version: scratch?.version ?? 0, notice: selection.notice, controlDigest: hash(JSON.stringify(control)),
  }
  if (sourceProject) await confirmSource(source, selection.files, head, signal)
  signal.throwIfAborted()
  await writeNew(directory, 'composition.json', JSON.stringify(manifest))
  return { control, project }
}
