/** Owned loopback model fixture. It has no upstream, credentials or network client. */
import { createServer, type Server } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Config } from './service.ts'
import { object, string, HippoError } from './state.ts'
const exec = promisify(execFile)

export class OfflineFixture {
  private server: Server | undefined
  private port = 0
  private readonly stages = new Map<string, number>()
  constructor(private readonly config: Config) {}
  async start(): Promise<void> {
    const portPath = join(this.config.home, 'offline-port.json')
    const port = existsSync(portPath) ? Number(JSON.parse(readFileSync(portPath, 'utf8'))) : 0
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      let size = 0
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization) { res.writeHead(404).end(); return }
      req.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 1000000) req.destroy(); else chunks.push(chunk) })
      req.on('end', () => {
        try {
          const body = object(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          if (body.model !== 'hippo-offline' || !Array.isArray(body.messages)) throw new HippoError('FIXTURE_REQUEST', '离线验收请求不匹配')
          const capsule = [...body.messages].reverse().map(object).find(m => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[HPC_CAPSULE:'))
          const text = string(capsule?.content, '验收输入', 500000)
          const id = /^Task ID: (.+)$/mu.exec(text)?.[1]
          const output = /^HIPPO_OFFLINE_OUTPUT:(.+)$/mu.exec(text)?.[1]
          if (!id || !output) throw new HippoError('FIXTURE_REQUEST', '离线任务标记缺失')
          const count = this.stages.get(text.split('\n')[0]!) ?? 0
          this.stages.set(text.split('\n')[0]!, count + 1)
          const name = count === 0 ? 'candidate_read' : count === 1 ? 'candidate_write' : 'finish'
          const args = count === 0 ? { taskId: id, path: 'status.txt' } : count === 1 ? { taskId: id, path: 'status.txt', content: JSON.parse(output) } : { taskId: id }
          appendFileSync(join(this.config.home, 'offline-requests.jsonl'), JSON.stringify({ taskId: id, tool: name, time: new Date().toISOString(), paidCalls: 0 }) + '\n')
          const response = { id: `offline-${randomUUID()}`, model: body.model, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }], usage: { prompt_tokens: 900 + count * 100, completion_tokens: 32, prompt_tokens_details: { cached_tokens: 0 } } }
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response))
        } catch (error) { res.writeHead(422, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error instanceof Error ? error.message : 'Invalid fixture request' })) }
      })
    })
    await new Promise<void>((resolve, reject) => { this.server!.once('error', reject); this.server!.listen(port, '127.0.0.1', () => resolve()) })
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new HippoError('FIXTURE_BIND', '离线验收服务启动失败')
    this.port = address.port
    writeFileSync(portPath, JSON.stringify(this.port) + '\n')
  }
  async prepare(): Promise<string[]> {
    const root = join(this.config.home, 'examples', randomUUID())
    mkdirSync(root, { recursive: true })
    const paths: string[] = []
    for (const [index, desired] of ['ready\n', 'checked\n'].entries()) {
      const project = join(root, `project-${index + 1}`)
      await exec('git', ['init', '--quiet', project], { windowsHide: true })
      writeFileSync(join(project, 'status.txt'), 'draft\n')
      const check = `from pathlib import Path\nassert Path('status.txt').read_text(encoding='utf-8') == ${JSON.stringify(desired)}\n`
      writeFileSync(join(project, 'verify.py'), check)
      await exec('git', ['-C', project, 'add', '--', 'status.txt', 'verify.py'], { windowsHide: true })
      await exec('git', ['-C', project, '-c', 'user.name=Hippo Offline', '-c', 'user.email=offline@localhost',
        '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + join(root, 'empty-hooks'), 'commit', '--quiet', '-m', 'Offline example baseline'], { windowsHide: true })
      const control = {
        schema: 'hippocampus-harness/v2', python: this.config.python, runtime: this.config.runtime,
        provider: { kind: 'loopback-chat', origin: `http://127.0.0.1:${this.port}`, model: 'hippo-offline', timeoutSeconds: 30 },
        window: { policy: 'budget', capacity: 32000, soft: 18000, nextUpper: 5000, reserve: 2048, freshOverhead: 2048, compactionRatio: 0.8, maxRequests: 6 },
        spec: { schema: 'hippocampus-harness-run/v1', name: `Hippo offline ${index + 1}`, project_root: project, input_paths: ['status.txt'], policy: { backend: 'local', max_attempts_per_task: 1, worker_timeout_seconds: 60 }, tasks: [{ key: `offline-${index + 1}`, task: { task_id: 'unbound', goal: `Update status.txt to the exact fixture output.\nHIPPO_OFFLINE_OUTPUT:${JSON.stringify(desired)}`, scope: 'hippo-offline', acceptance_criteria: ['The independent verifier passes.'], environment: { platform: process.platform }, context_artifacts: ['status.txt'] }, allowed_changes: ['status.txt'], verification_files: ['verify.py'], checks: [[this.config.python, '-I', '-B', '@check/verify.py']] }] },
      }
      const path = join(root, `control-${index + 1}.json`)
      writeFileSync(path, JSON.stringify(control, null, 2) + '\n')
      paths.push(path)
    }
    return paths
  }
  async close(): Promise<void> { if (this.server) await new Promise<void>((resolve, reject) => this.server!.close(error => error ? reject(error) : resolve())) }
}
