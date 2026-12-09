import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { prepareComposition, finishComposition } from './composition.ts'
import { hash, projectName } from './composition-files.ts'
import { confirmSource, revision } from './composition-project.ts'
import { openScratch, saveScratch, scratchBytes } from './composition-scratch.ts'
import { object } from './state.ts'

const exec = promisify(execFile)
const dsh = resolve(import.meta.dirname, '../../../../..')
const runtime = resolve(process.env.HIPPO_TEST_RUNTIME ?? join(dirname(dsh), 'codex-memory-runtime-alpha'))
const python = resolve(process.env.HIPPO_TEST_PYTHON ?? join(runtime, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'))
const hasRuntime = existsSync(join(runtime, 'src/codex_memory')) && existsSync(python)
const node = process.execPath

async function setup(t: TestContext) {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(join(parent, 'hippo-compose-test-'))
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), parent)
    assert.match(basename(root), /^hippo-compose-test-/u)
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const home = join(root, 'home')
  await mkdir(join(home, 'tasks'), { recursive: true })
  const source = join(root, 'project')
  const { stdout } = await exec('git', ['-C', dsh, 'rev-parse', 'HEAD'], { windowsHide: true })
  await exec('git', ['clone', '--quiet', '--local', '--shared', '--no-checkout', '--revision=' + stdout.trim(), '--', dsh, source], { windowsHide: true })
  const task = async (id: string) => {
    const directory = join(home, 'tasks', id)
    await mkdir(directory)
    return { directory, home, runtime: hasRuntime ? runtime : dsh, python, node, project: source, prompt: '', origin: 'http://127.0.0.1:1',
      model: 'offline-wire', history: [] as { prompt: string; answer: string }[], signal: new AbortController().signal }
  }
  return { root, home, source, task }
}
const specOf = (plan: Awaited<ReturnType<typeof prepareComposition>>) => {
  const spec = object(plan.control.spec)
  assert.ok(Array.isArray(spec.tasks))
  return { spec, entry: object(spec.tasks[0]), task: object(object(spec.tasks[0]).task) }
}

test('a named working-tree input is prioritized over the file limit; credentials, ignored files, links and binary data are withheld', async t => {
  const { source, task } = await setup(t)
  const names = Array.from({ length: 80 }, (_, i) => 'a' + i + '.txt')
  for (const name of names) await writeFile(join(source, name), 'ordinary text')
  await writeFile(join(source, 'notes.txt'), 'working copy')
  await writeFile(join(source, 'settings.json'), '{"api_key":"sensitive-example-value"}')
  await writeFile(join(source, '.env'), 'sensitive file by name')
  await writeFile(join(source, 'first.md'), 'hardlinked')
  await link(join(source, 'first.md'), join(source, 'other.md'))
  await writeFile(join(source, 'binary.txt'), Buffer.from([0xff, 0]))
  await writeFile(join(source, 'too-long.txt'), Buffer.alloc(65537, 65))
  await writeFile(join(source, 'omit.md'), 'ignored')
  await writeFile(join(source, '.gitignore'), 'omit.md\n')
  await exec('git', ['-C', source, 'add', '--', ...names, 'settings.json', '.env'], { windowsHide: true })
  const opt = await task('selection')
  const plan = await prepareComposition({ ...opt, prompt: '根据 notes.txt 写 todo.md；参考 omit.md、other.md、settings.json、too-long.txt 和 binary.txt。' })
  const { spec, entry, task: goal } = specOf(plan)
  const inputs = spec.input_paths as string[], allowed = entry.allowed_changes as string[]
  assert.ok(inputs.includes('notes.txt'))
  assert.ok(allowed.includes('todo.md') && allowed.includes('notes.txt') && allowed[0] === 'reply.md')
  assert.equal(new Set([...inputs, ...allowed]).size, 64)
  for (const name of ['settings.json', '.env', 'first.md', 'other.md', 'binary.txt', 'omit.md', 'too-long.txt']) {
    assert.ok(!inputs.includes(name) && !allowed.includes(name), name)
  }
  assert.match(String(goal.goal), /64 个路径/u)
  assert.deepEqual(goal.context_artifacts, [])
  assert.equal(await readFile(join(plan.project, 'notes.txt'), 'utf8'), 'working copy')
  assert.equal(existsSync(join(source, 'reply.md')), false)
  assert.equal(existsSync(join(source, 'hippo-checks')), false)
  assert.equal(plan.control.scenario, undefined)
  for (const name of ['.git/config', '.netrc', 'token.json', 'foo/id_rsa.txt', 'name:stream.txt', '../x.txt', 'NUL.md']) assert.equal(projectName(name), false)
})

test('oversized prompts and history stay available by paged read, while missing HEAD, non-root, redirected parents and cancellation fail safely', async t => {
  const { source, root, task } = await setup(t)
  const opt = await task('long-input')
  const prompt = '用中文完成这项工作。\n'.repeat(350) + ' Finish with éclair.'
  const history = [{ prompt: 'earlier', answer: '参考材料'.repeat(10000) + ' latest context' }]
  const plan = await prepareComposition({ ...opt, prompt, history })
  const { spec, task: modelTask, entry } = specOf(plan)
  assert.match(String(modelTask.goal), /hippo-context\/request.txt/u)
  assert.equal(await readFile(join(plan.project, 'hippo-context/request.txt'), 'utf8'), prompt)
  assert.match(await readFile(join(plan.project, 'hippo-context/history.txt'), 'utf8'), /latest context/u)
  assert.deepEqual((spec.input_paths as string[]).sort(), ['hippo-context/history.txt', 'hippo-context/request.txt'])
  assert.ok(!(entry.allowed_changes as string[]).some(name => name.startsWith('hippo-context/')))
  const noGit = join(root, 'not-a-repo')
  await mkdir(noGit)
  await assert.rejects(prepareComposition({ ...await task('invalid'), prompt: 'test', project: noGit }), /Git/u)
  assert.deepEqual(await readdir(noGit), [])
  await mkdir(join(source, 'part'))
  await assert.rejects(prepareComposition({ ...await task('subdir'), prompt: 'test', project: join(source, 'part') }), /Git/u)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(prepareComposition({ ...await task('aborted'), prompt: 'test', signal: controller.signal }), { name: 'AbortError' })
  await symlink(noGit, join(root, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(prepareComposition({ ...await task('redirect'), prompt: 'test', project: join(root, 'redirect') }), /重定向/u)
})

test('scratch generations publish once, retain unchanged files, and refuse competing sibling updates', async t => {
  const { home, task } = await setup(t)
  await openScratch(home, 'thread-a')
  const one = new Map([['ideas.md', Buffer.from('first')]])
  const two = new Map([['other.md', Buffer.from('second')]])
  const writers = await Promise.all([saveScratch(home, 'thread-a', 0, 'first', one), saveScratch(home, 'thread-a', 0, 'second', two)])
  assert.equal(writers.filter(Boolean).length, 1)
  const [taskId, files] = writers[0] ? ['first', one] as const : ['second', two] as const
  const [name, content] = [...files][0]!
  assert.equal(await saveScratch(home, 'thread-a', 0, taskId, files), true)
  await saveScratch(home, 'thread-a', 1, 'next', new Map([['new.txt', Buffer.from('new')]]))
  const next = await openScratch(home, 'thread-a')
  assert.equal(next.version, 2)
  assert.deepEqual(await scratchBytes(next, name), content)
  const plan = await prepareComposition({ ...await task('followup'), project: '', threadId: 'thread-a', prompt: 'Revise ' + name })
  assert.deepEqual(await readFile(join(plan.project, name)), content)
  assert.equal((await openScratch(home, 'thread-b')).files.size, 0)
  await assert.rejects(openScratch(home, '../outside'))
})

test('named non-English and custom text paths survive selection; later source edits and new targets invalidate the captured baseline', async t => {
  const { source, task } = await setup(t)
  await writeFile(join(source, '数据.dat'), 'working')
  const opt = await task('named-paths')
  const plan = await prepareComposition({ ...opt, prompt: '读 数据.dat 并创建 “记录/本周 事项.md”。' })
  const { entry } = specOf(plan)
  assert.deepEqual(entry.allowed_changes, ['reply.md', '记录/本周 事项.md', '数据.dat'])
  assert.equal(await readFile(join(plan.project, '数据.dat'), 'utf8'), 'working')
  const head = await revision(source, opt.signal)
  await writeFile(join(source, '数据.dat'), 'user edit')
  await assert.rejects(confirmSource(source, new Map([['数据.dat', Buffer.from('working')]]), head, opt.signal), /发生变化/u)
  await writeFile(join(source, 'appeared.md'), '')
  await assert.rejects(confirmSource(source, new Map([['appeared.md', null]]), head, opt.signal), /发生变化/u)
})

test('registered output checks reject empty replies and malformed changed sources without executing candidate programs', { skip: !hasRuntime && 'Set HIPPO_TEST_RUNTIME and HIPPO_TEST_PYTHON to run the original verifier' }, async t => {
  const { source, task, root } = await setup(t)
  const opt = await task('verifier')
  await writeFile(join(source, 'broken.py'), 'original broken (\n')
  const plan = await prepareComposition({ ...opt, prompt: 'Check broken.py, new.py, module.mjs and config.json' })
  const { entry } = specOf(plan)
  const dir = join(root, 'candidate')
  await mkdir(dir)
  const run = async (n: number) => {
    const [exe, ...args] = (entry.checks as string[][])[n]!
    await exec(exe!, args.map(a => a.startsWith('@check/') ? join(plan.project, a.slice(7)) : a), { cwd: dir, windowsHide: true })
  }
  await writeFile(join(dir, 'broken.py'), 'original broken (\n')
  await assert.rejects(run(0))
  await writeFile(join(dir, 'reply.md'), ' \n')
  await assert.rejects(run(0))
  await writeFile(join(dir, 'reply.md'), 'A real reply.\n')
  await writeFile(join(dir, 'new.py'), 'raise Exception("must never execute")')
  await writeFile(join(dir, 'module.mjs'), 'throw Error("must never execute")')
  await run(0); await run(1)
  await writeFile(join(dir, 'new.py'), 'def (\n')
  await assert.rejects(run(0))
  await writeFile(join(dir, 'new.py'), '')
  await writeFile(join(dir, 'config.json'), '{"key":NaN}')
  await assert.rejects(run(0))
  await writeFile(join(dir, 'module.mjs'), 'export const = ;')
  await assert.rejects(run(1))
})

for (const scratch of [false, true]) test(scratch
  ? 'the original worker delivers scratch files which the next turn can read without carrying the previous reply file'
  : 'the original worker registers an arbitrary send, reads and edits an existing file, creates a file, and exports its accepted reply',
{ skip: !hasRuntime && 'Set HIPPO_TEST_RUNTIME and HIPPO_TEST_PYTHON for the original worker', timeout: 150_000 }, async t => {
  const { source, task } = await setup(t)
  await writeFile(join(source, 'notes.txt'), 'Working notes from the project.\n')
  const opt = await task('public-worker')
  const expected = { 'notes.txt': 'Revised working notes.\n', 'todo.md': '- Review the notes.\n', 'reply.md': '已整理笔记。\n' }
  const calls: string[] = []
  let wireError: unknown
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions'); assert.equal(req.headers.authorization, undefined)
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const capsule = body.messages.find((m: { content?: string }) => typeof m.content === 'string' && m.content.startsWith('[HPC_CAPSULE:')).content as string
      assert.match(capsule, /Edit notes.txt and save todo.md/u)
      assert.match(capsule, /reply\.md/u); assert.ok(Buffer.byteLength(capsule) <= 16_000)
      assert.deepEqual(body.tools.map((tool: { function: { name: string } }) => tool.function.name).sort(), ['candidate_read', 'candidate_write', 'finish'])
      const taskId = /^Task ID: (.+)$/mu.exec(capsule)![1]
      const i = calls.length
      const name = i === 0 ? 'candidate_read' : i === 4 ? 'finish' : 'candidate_write'
      if (i === 1) assert.match(JSON.stringify(body.messages.at(-1)), scratch ? /false/u : /Working notes from the project/u)
      const path = Object.keys(expected)[i - 1] as keyof typeof expected
      const args = i === 0 ? { taskId, path: 'notes.txt' } : i === 4 ? { taskId } : { taskId, path, content: expected[path] }
      assert.ok(i < 5)
      calls.push(name)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'wire-' + i, model: body.model,
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
          tool_calls: [{ id: 'call-' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
        usage: { prompt_tokens: 1000 + i * 200, completion_tokens: 60, prompt_tokens_details: { cached_tokens: 0 } } }))
    } catch (e) { wireError = e; res.writeHead(422).end() }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const plan = await prepareComposition({ ...opt, project: scratch ? '' : source, threadId: 'conversation',
    origin: 'http://127.0.0.1:' + address.port, prompt: 'Edit notes.txt and save todo.md with the next step.' })
  const controlPath = join(opt.directory, 'control.json')
  await writeFile(controlPath, JSON.stringify(plan.control, null, 2))
  // A user's subsequent edit survives the exported result.
  await writeFile(join(source, 'notes.txt'), 'User edit during the run.\n')
  const workerDir = process.env.HIPPO_TEST_PREVIEW || process.env.HIPPO_TEST_INSTALL ? (await import('./acceptance-target.mjs')).here : import.meta.dirname
  const worker = spawn(python, ['-I', '-B', join(workerDir, 'runtime_worker.py'), '--control', controlPath,
    '--directory', opt.directory, '--node', node], { cwd: opt.directory, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let output = '', errors = ''
  worker.stdout.on('data', chunk => { output += chunk })
  worker.stderr.on('data', chunk => { errors += chunk })
  const timer = setTimeout(() => worker.stdin.end('cancel\n'), 100_000)
  const code = await new Promise<number | null>((resolve, reject) => { worker.on('error', reject); worker.on('close', resolve) }).finally(() => clearTimeout(timer))
  if (wireError) throw wireError
  if (code !== 0) {
    const logs = join(opt.directory, 'runtime-logs')
    let detail = errors
    if (existsSync(logs)) for (const name of await readdir(logs)) detail += (await readFile(join(logs, name), 'utf8')).slice(-2000)
    assert.fail(output + '\n' + detail)
  }
  const done = JSON.parse(output.trim().split('\n').at(-1)!)
  assert.equal(done.ok, true)
  assert.equal(done.report.tasks[0].receipt.status, 'committed')
  const args = { directory: opt.directory, project: plan.project, exportDirectory: done.exportDirectory }
  const result = await finishComposition(args)
  assert.equal(result.answer, expected['reply.md'])
  assert.deepEqual(result.files, ['notes.txt', 'todo.md'].map(name => join(done.exportDirectory, 'accepted', name)))
  assert.match(result.delivery, /已导出/u)
  assert.equal(await readFile(result.files[0]!, 'utf8'), expected['notes.txt'])
  assert.equal(await readFile(result.files[1]!, 'utf8'), expected['todo.md'])
  assert.equal(await readFile(join(source, 'notes.txt'), 'utf8'), 'User edit during the run.\n')
  assert.equal(existsSync(join(source, 'todo.md')), false)
  assert.deepEqual(calls, ['candidate_read', 'candidate_write', 'candidate_write', 'candidate_write', 'finish'])
  const manifest = JSON.parse(await readFile(join(opt.directory, 'composition.json'), 'utf8'))
  assert.equal(manifest.sourceProject, scratch ? '' : source)
  assert.deepEqual(manifest.before, { 'notes.txt': scratch ? null : hash('Working notes from the project.\n'), 'todo.md': null })
  if (scratch) {
    assert.match(result.delivery, /应用到本对话/u)
    const followup = await prepareComposition({ ...await task('continued'), project: '', threadId: 'conversation',
      history: [{ prompt: 'Edit my documents', answer: result.answer }], prompt: 'Extend the todo list.' })
    assert.equal(await readFile(join(followup.project, 'todo.md'), 'utf8'), expected['todo.md'])
    assert.equal(existsSync(join(followup.project, 'reply.md')), false)
    assert.match(String(specOf(followup).task.goal), /已整理笔记/u)
  }
  await assert.rejects(finishComposition({ ...args, exportDirectory: source }))
  await writeFile(join(args.exportDirectory, 'accepted', 'reply.md'), 'tampered')
  await assert.rejects(finishComposition(args))
})
