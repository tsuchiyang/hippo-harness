import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { ProjectModel } from './project-model.ts'
import {effectiveModelPrice, priceTable, requestEstimate, requestMaximum} from './model-price.ts'
import { ComposerModels } from './models.ts'
import { cloudCatalog, pythonExchange, type CloudProvider } from './model-cloud.ts'
import { type ChatRequest, type OpenModel } from './model-route.ts'

test('Responses settlement preserves integral nano-USD rates for cache reads and writes', () => {
  const price = {input: 1, cache: 0.05, output: 5, context: 1050000, maxOutput: 128000, cacheWrite30m: 1.25, cacheWrite12h: 2.5}
  const receipt = {input: 8768, cached: 8638, output: 17, cacheWriteTokens: 127, cacheWrite30m: 127, cacheWrite12h: 0}
  assert.equal(requestEstimate(price, receipt), 678650)
  assert.equal(requestMaximum(price, receipt.input, 4096), 42400000)
  assert.equal(requestEstimate(price, {input: 3, cached: 3, output: 0}), 150)
  assert.equal(requestEstimate(price, {...receipt, cacheWrite30m: 126}), undefined)
})

test('optional model settings preserve explicit zero and leave unpriced usage unknown', () => {
  const id='gpt-6-luna'
  const partial=priceTable({[id]:{input:0,output:2,context:null,cacheWrite30m:3}})
  assert.deepEqual(partial[id],{input:0,output:2,cacheWrite30m:3})
  assert.equal(requestMaximum(partial[id]!,100,20),undefined)
  assert.equal(requestEstimate(partial[id]!,{input:100,output:2}),4000)
  assert.equal(requestEstimate(partial[id]!,{input:100,output:2,cached:1}),undefined)
  assert.equal(requestEstimate(partial[id]!,{input:100,output:2,cacheWrite30m:1}),7000)
  assert.equal(requestEstimate(partial[id]!,{input:100,output:2,cacheWrite12h:1}),undefined)
  assert.deepEqual(Object.keys(priceTable({[id]:{}})),[])
  assert.deepEqual(effectiveModelPrice({context:65536,maxOutput:512,input:1},{context:100000,maxOutput:256,input:0}),
    {context:65536,maxOutput:256,input:0})
})

test('the native DSH resolver sees an explicitly selected effort before any request is admitted', async () => {
  const complete=async()=>{throw Error('unexpected model generation')}
  const model='gpt-6.1-terra',effort=brandString<ReasoningEffortId>('high')
  assert.deepEqual((await new ProjectModel(model,complete,undefined,effort).resolveModel('saved',model)).reasoning?.efforts,[{id:effort,name:'high'}])
  assert.equal((await new ProjectModel(model,complete).resolveModel('saved',model)).reasoning,undefined)
})

test('saved Responses model selectors use the exact family and dated snapshot capabilities',async()=>{
  const {cloudEfforts}=await import('./model-reasoning.ts')
  assert.deepEqual(cloudEfforts('gpt-6.1-terra'),['none','low','medium','high','xhigh','max'])
  assert.deepEqual(cloudEfforts('gpt-6.2-sol'),['low','medium','high','xhigh','max'])
  assert.deepEqual(cloudEfforts('gpt-5-pro-2025-10-06'),['high'])
  assert.deepEqual(cloudEfforts('gpt-6.1-terra-pro'),[])
})

const unavailable: CloudProvider = {
  unavailable: async () => 'Fixture has no key',
  list: async () => assert.fail('Unexpected cloud catalog call'),
  complete: async () => assert.fail('Unexpected cloud generation'),
}
const selection = 'hippo-fixture-chat'

test('only discovered direct Luna uses published Standard prices, including the long-input tier',async t=>{
  const id='gpt-6-luna', signal=new AbortController().signal
  const local=await listen(t,(_req,res)=>res.writeHead(404).end())
  const cloud={...unavailable, unavailable:async()=>undefined, catalogHost:'api.openai.com',
    list:async()=>({ids:[id,'gpt-6.1-terra']})}
  const models=new ComposerModels({localOrigin:local.origin,cloud})
  assert.deepEqual((await models.list()).models,[])
  await assert.rejects(models.connection(id,signal,'project'),/MODEL_NOT_DISCOVERED/)
  const list=(await models.list({refreshCloud:true})).models
  const published=list.find(m=>m.id===id)!.advertised!
  assert.equal((await models.connection(id,signal,'project')).contextWindow,1_050_000)
  assert.equal(published.maxOutput,128_000)
  assert.equal(list.find(m=>m.id==='gpt-6.1-terra')!.advertised,undefined)
  assert.equal(requestMaximum(published,272000,2),68_001_000)
  assert.equal(requestMaximum(published,272001,2),136_002_000)
  assert.equal(requestEstimate(published,{input:272000,cached:10,cacheWrite30m:10,cacheWrite12h:10,output:2}),27_201_850)
  assert.equal(requestEstimate(published,{input:272001,cached:10,cacheWrite30m:10,cacheWrite12h:10,output:2}),54_403_400)
  const manual=effectiveModelPrice(published,{cache:0,maxOutput:4096})
  assert.equal(requestEstimate(manual,{input:272001,cached:272001,output:2}),1500)
  assert.equal(requestEstimate(effectiveModelPrice(published,{input:published.input!}),{input:272001,output:0}),54_400_200)
  assert.equal(manual.maxOutput,4096)
  const reported=new ComposerModels({localOrigin:local.origin,cloud:{...cloud,list:async()=>({ids:[id],
    contextWindows:{[id]:65_536},modelOptions:{[id]:{cacheWrite12h:0,cache:0.005,maxOutput:8000}}})}})
  const row=(await reported.list({refreshCloud:true})).models[0]!
  assert.equal(row.contextWindow,65_536)
  assert.equal(row.advertised?.context,65_536)
  assert.equal(row.advertised?.maxOutput,8000)
  assert.equal(requestEstimate(row.advertised!,{input:272001,cacheWrite12h:272001,output:2}),1500)
  assert.equal(requestEstimate(row.advertised!,{input:272001,cached:272001,output:2}),2_721_510)
  const other=new ComposerModels({localOrigin:local.origin,cloud:{...cloud,catalogHost:'example.test'}})
  assert.equal((await other.list({refreshCloud:true})).models.find(m=>m.id===id)?.advertised,undefined)
})
const text = '  Exact answer.\r\n模型的原文 🐴\n'
const capsule = '[HPC_CAPSULE:capsule-1]\nHPC_TASK:compose\nTask ID: run-1-task-1\nAnswer the user.'
const declarations = ['candidate_read', 'candidate_write', 'finish'].map(name => ({
  type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } },
}))

function chat(route: OpenModel, ...history: Record<string, unknown>[]): ChatRequest {
  return { model: route.model, stream: false, max_tokens: 1024, tools: declarations,
    messages: [{ role: 'system', content: 'Use the task tools.' }, { role: 'user', content: capsule }, ...history] }
}
function reply(model: string, content = text) {
  return { model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 79, completion_tokens: 11 } }
}
function nativeCall(model: string, id: string, name: string, args: object) {
  return { model, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }
}
function json(res: ServerResponse, data: object, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
}
async function read(req: IncomingMessage) {
  const parts: Buffer[] = []
  for await (const chunk of req) parts.push(Buffer.from(chunk))
  return JSON.parse(Buffer.concat(parts).toString('utf8'))
}
async function listen(t: TestContext, handle: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) {
  const errors: unknown[] = []
  const server = createServer((req, res) => {
    void Promise.resolve().then(() => handle(req, res)).catch(error => { errors.push(error); res.destroy() })
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(async () => {
    const stopped = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await stopped
    assert.deepEqual(errors, [])
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { port: address.port, origin: 'http://127.0.0.1:' + address.port }
}
async function local(t: TestContext, generate: (body: ChatRequest, res: ServerResponse) => void, cloud = unavailable) {
  const host = await listen(t, async (req, res) => {
    if (req.url === '/v1/models' && req.method === 'GET') {
      json(res, { data: [{ id: selection, owned_by: 'hippo-acceptance' }, { id: 'bge-m3:latest' }, { id: 'hidden-vector', type: 'embedding' }] })
    } else if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      assert.equal(req.headers.authorization, undefined)
      generate(await read(req), res)
    } else res.writeHead(404).end()
  })
  return { host, id: 'local:' + host.port + ':' + selection, models: new ComposerModels({ localOrigin: host.origin, cloud }) }
}
function post(route: OpenModel, body: object, headers?: Record<string, string>, path = '/v1/chat/completions') {
  return fetch(route.origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
}
async function open(t: TestContext, models: ComposerModels, id: string, signal = new AbortController().signal) {
  const route = await models.open(id, signal)
  t.after(() => route.close())
  return route
}
function ack(id: string, content = 'Candidate updated.') { return { role: 'tool', tool_call_id: id, content } }

test('isolated discovery uses the advertised ID, excludes embeddings and performs no generation on list or open', async t => {
  const calls: ChatRequest[] = []
  const { models, id } = await local(t, (body, res) => { calls.push(body); json(res, reply(body.model)) })
  const catalog = await models.list()
  assert.deepEqual(catalog.models.filter(m => m.kind === 'local').map(m => [m.id, m.label]), [[id, selection]])
  assert.equal(catalog.defaultId, id)
  assert.equal(catalog.models.some(m => m.kind === 'cloud'), false)
  assert.equal(catalog.cloudConfigured, false)
  const route = await open(t, models, id)
  assert.equal(calls.length, 0)
  const result = await (await post(route, chat(route))).json()
  const message = result.choices[0].message
  const call = message.tool_calls[0]
  assert.equal(call.function.name, 'candidate_write')
  assert.deepEqual(JSON.parse(call.function.arguments), { taskId: 'run-1-task-1', path: 'reply.md', content: text })
  assert.deepEqual(result.usage, { prompt_tokens: 79, completion_tokens: 11 })
  assert.equal(calls[0]?.model, selection)
  assert.deepEqual(calls[0]?.tools, declarations)
  assert.equal(JSON.stringify(calls).includes(route.model), false)
  const finish = await (await post(route, chat(route, message, ack(call.id)))).json()
  assert.equal(finish.choices[0].message.tool_calls[0].function.name, 'finish')
  assert.deepEqual(JSON.parse(finish.choices[0].message.tool_calls[0].function.arguments), { taskId: 'run-1-task-1' })
  assert.equal(finish.usage, undefined)
  assert.equal((await post(route, chat(route))).status, 410)
  assert.equal(calls.length, 1)
  assert.equal(route.failure?.(), undefined)
})

test('a denied, missing or unrelated tool acknowledgement cannot finish a plain reply', async t => {
  let calls = 0
  const { models, id } = await local(t, (body, res) => { calls++; json(res, reply(body.model)) })
  for (const mode of ['denied', 'wrong-id', 'user', 'missing-call']) {
    const route = await open(t, models, id)
    const first = await (await post(route, chat(route))).json()
    const message = first.choices[0].message
    const callId = message.tool_calls[0].id
    const tool = ack(mode === 'wrong-id' ? 'other' : callId, mode === 'denied' ? 'PATH_NOT_AUTHORIZED' : 'Candidate updated.')
    if (mode === 'user') tool.role = 'user'
    const history = mode === 'missing-call' ? [tool] : [message, tool]
    assert.equal((await post(route, chat(route, ...history))).status, 502)
    assert.equal(route.failure?.(), 'REPLY_WRITE_NOT_ACKNOWLEDGED')
    assert.equal((await post(route, chat(route, message, ack(callId)))).status, 410)
  }
  assert.equal(calls, 4)
})

test('native tools reach DSH intact and an acknowledged native reply survives a subsequent prose summary', async t => {
  let count = 0
  const args = { taskId: 'run-1-task-1', path: 'reply.md', content: 'Native edit' }
  const { models, id } = await local(t, (body, res) => {
    count++
    json(res, count === 1 ? nativeCall(body.model, 'from-the-model', 'candidate_write', args) : reply(body.model, 'I made the edit.'))
  })
  const route = await open(t, models, id)
  const first = await (await post(route, chat(route))).json()
  assert.deepEqual(first, nativeCall(selection, 'from-the-model', 'candidate_write', args))
  const second = await (await post(route, chat(route, first.choices[0]!.message, ack('from-the-model')))).json()
  assert.equal(second.choices[0].message.tool_calls[0].function.name, 'finish')
  assert.equal(count, 2)
})

test('Ollama capabilities and LM Studio native model types take precedence over aliases', async t => {
  const ollama = await listen(t, async (req, res) => {
    if (req.url === '/api/tags') json(res, { models: ['vector', 'custom:chat', 'remote:cloud'].map(name => ({ name })) })
    else if (req.url === '/api/show') {
      const { model } = await read(req)
      assert.notEqual(model, 'remote:cloud')
      json(res, { capabilities: [model === 'vector' ? 'embedding' : 'completion'] })
    } else if (req.url === '/v1/chat/completions') {
      const body = await read(req)
      assert.equal(body.model, 'custom:chat')
      assert.equal(body.tools, undefined)
      json(res, reply(body.model))
    } else res.writeHead(404).end()
  })
  const ollamaModels = new ComposerModels({ localOrigin: ollama.origin, cloud: unavailable })
  const catalog = await ollamaModels.list()
  assert.deepEqual(catalog.models.filter(m => m.kind === 'local').map(m => m.label), ['custom:chat'])
  const route = await open(t, ollamaModels, catalog.defaultId!)
  assert.equal((await post(route, chat(route))).status, 200)

  const lm = await listen(t, (req, res) => {
    if (req.url === '/api/v1/models') json(res, { models: [
      { key: 'innocent-looking', type: 'embedding' }, { key: 'decision', type: 'decision' },
      { key: 'weights', type: 'llm', display_name: 'Local assistant', loaded_instances: [{ id: 'chosen-instance' }] },
    ] })
    else res.writeHead(404).end()
  })
  const lmModels = new ComposerModels({ localOrigin: lm.origin, cloud: unavailable })
  const lmCatalog = await lmModels.list()
  assert.deepEqual(lmCatalog.models.filter(m => m.kind === 'local').map(m => [m.id, m.label]), [['local:' + lm.port + ':chosen-instance', 'Local assistant']])
})

test('only an explicit local tools rejection retries the same selected model in text mode', async t => {
  const requests: ChatRequest[] = []
  const { models, id } = await local(t, (body, res) => {
    requests.push(body)
    if (body.tools) json(res, { error: { message: 'this model does not support tools' } }, 400)
    else json(res, reply(body.model))
  })
  const route = await open(t, models, id)
  assert.equal((await post(route, chat(route))).status, 200)
  assert.deepEqual(requests.map(b => b.model), [selection, selection])
  assert.deepEqual(requests[0]?.tools, declarations)
  assert.equal(requests[1]?.tools, undefined)
})

test('routing rejects another task capability, host, capsule or location without redirecting', async t => {
  let calls = 0
  const { models, id } = await local(t, (body, res) => {
    calls++
    if (calls === 1) json(res, nativeCall(body.model, 'read', 'candidate_read', { path: 'reply.md', taskId: 'run-1-task-1' }))
    else res.writeHead(307, { Location: other.origin }).end()
  })
  const other = await listen(t, () => assert.fail('Followed upstream redirect'))
  const a = await open(t, models, id)
  const b = await open(t, models, id)
  assert.ok(a.model !== b.model && a.origin !== b.origin)
  assert.equal((await post(a, chat(b))).status, 403)
  assert.equal((await post(a, chat(a), { Origin: other.origin })).status, 403)
  assert.equal((await post(a, chat(a), { Authorization: 'Bearer fixture-only' })).status, 403)
  assert.equal((await post(a, chat(a), undefined, '/other')).status, 404)
  assert.equal((await post(a, { ...chat(a), base_url: other.origin })).status, 422)
  assert.equal(calls, 0)
  const readResponse = await post(a, chat(a))
  assert.equal(readResponse.status, 200)
  const readMessage = (await readResponse.json()).choices[0].message
  const changed = chat(a)
  changed.messages[1]!.content = capsule.replace('run-1-task-1', 'run-2-task-1')
  assert.equal((await post(a, changed)).status, 409)
  assert.equal((await post(a, chat(a))).status, 409)
  assert.equal(calls, 1)
  assert.equal((await post(a, chat(a, readMessage, ack('read', '{"exists":false}')))).status, 502)
  assert.equal(a.failure?.(), 'LOCAL_MODEL_HTTP_307')
  await a.close()
  await assert.rejects(post(a, chat(a)))
  for (const origin of ['http://localhost:1234', other.origin + '/v1', 'https://127.0.0.1:1234', 'http://127.0.0.1:65536']) {
    assert.throws(() => new ComposerModels({ localOrigin: origin }), /LOCAL_MODEL_ORIGIN_INVALID/)
  }
  await assert.rejects(models.open('local:' + other.port + ':' + selection, new AbortController().signal), /MODEL_NOT_DISCOVERED/)
})

test('a mismatched, truncated, empty or oversized local answer cannot produce a write or switch providers', async t => {
  const errors = ['LOCAL_MODEL_RESPONSE_MISMATCH', 'MODEL_REPLY_TRUNCATED', 'MODEL_REPLY_EMPTY', 'REPLY_OUTSIDE_CANDIDATE_LIMIT']
  let count = 0
  const { models, id } = await local(t, (body, res) => {
    assert.equal(body.model, selection)
    const index = count++
    const result = reply(index === 0 ? 'different-model' : selection, index === 2 ? '  ' : index === 3 ? 'x'.repeat(65537) : text)
    if (index === 1) result.choices[0]!.finish_reason = 'length'
    json(res, result)
  })
  for (const error of errors) {
    const route = await open(t, models, id)
    assert.equal((await post(route, chat(route))).status, 502)
    assert.equal(route.failure?.(), error)
  }
  assert.equal(count, errors.length)
})

test('task cancellation aborts the local upstream and closes the listener, and unused capabilities expire', { timeout: 10000 }, async t => {
  const started = Promise.withResolvers<void>()
  const disconnected = Promise.withResolvers<void>()
  const { models, id, host } = await local(t, (_body, res) => { res.once('close', disconnected.resolve); started.resolve() })
  const controller = new AbortController()
  const route = await open(t, models, id, controller.signal)
  const request = post(route, chat(route)).catch(() => undefined)
  await started.promise
  assert.equal((await post(route, chat(route))).status, 409)
  controller.abort()
  await Promise.all([route.close(), request, disconnected.promise])
  await assert.rejects(post(route, chat(route)))
  const expiring = new ComposerModels({ localOrigin: host.origin, cloud: unavailable, ttlMs: 30 })
  const expired = await open(t, expiring, id)
  await delay(80)
  assert.equal(expired.failure?.(), 'MODEL_ROUTE_EXPIRED')
  await assert.rejects(post(expired, chat(expired)))
  await assert.rejects(models.open(id, AbortSignal.abort()))
})

const family = ['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-astro', 'gpt-5.4-mini']
const excluded = ['gpt-6.2-sol-review', 'gpt-6-media', 'gpt-5-audio', 'gpt-6-embedding', 'gpt-image-1', 'codex/product-slug']
test('explicit refresh offers only returned compatible IDs and retains the last success on failure', async t => {
  let fails = true
  let lists = 0
  const cloud: CloudProvider = { ...unavailable, unavailable: async () => undefined, list: async () => {
    lists++
    if (fails) throw new Error('must not appear in public errors')
    return {ids:[...family, ...excluded, family[0]!]}
  } }
  const host = await listen(t, (_req, res) => { res.writeHead(404).end() })
  const models = new ComposerModels({ localOrigin: host.origin, cloud })
  const initial = await models.list()
  assert.deepEqual(initial.models, [])
  assert.equal(initial.defaultId, null)
  assert.equal(initial.cloudConfigured, true)
  assert.equal(lists, 0)
  await assert.rejects(models.open('gpt-6.2-sol', new AbortController().signal), /MODEL_NOT_DISCOVERED/)
  const unavailableCatalog = await models.list({ refreshCloud: true })
  assert.deepEqual(unavailableCatalog.models, [])
  assert.match(unavailableCatalog.note!, /刷新失败/)
  fails = false
  const fresh = await models.list({ refreshCloud: true })
  assert.deepEqual(fresh.models.map(m => m.id), [...family].sort())
  assert.equal(fresh.note, undefined)
  await open(t, models, 'gpt-6.2-sol')
  await assert.rejects(models.open('gpt-6.2-terra', new AbortController().signal), /MODEL_NOT_DISCOVERED/)
  fails = true
  const failed = await models.list({ refreshCloud: true })
  assert.deepEqual(failed.models, fresh.models)
  assert.match(failed.note!, /上次/)
  assert.doesNotMatch(failed.note!, /must not/)
  assert.deepEqual(await models.list(), failed)
  assert.equal(lists, 3)
})

test('a restarted desktop restores the explicitly refreshed cloud models only for the same credential',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'hippo-model-catalog-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  const local=await listen(t,(_req,res)=>res.writeHead(404).end())
  let owner='first',calls=0
  const options={localOrigin:local.origin,cloudCatalogFile:join(folder,'catalog.json'),cloud:{...unavailable,
    unavailable:async()=>undefined,catalogOwner:async()=>owner,list:async()=>{
      calls++
      return {ids:['gpt-6.1-terra'],contextWindows:{'gpt-6.1-terra':65536}}
    }}}
  await writeFile(options.cloudCatalogFile,JSON.stringify({owner,ids:['gpt-6.1-terra']}))
  const old = await new ComposerModels(options).list()
  assert.equal(old.models[0]?.id,'gpt-6.1-terra')
  assert.equal(old.models[0]?.contextWindow,undefined)
  assert.equal(calls,0)
  await new ComposerModels(options).list({refreshCloud:true})
  const restarted=new ComposerModels(options)
  assert.deepEqual((await restarted.list()).models.map(m=>m.id),['gpt-6.1-terra'])
  assert.equal((await restarted.connection('gpt-6.1-terra',new AbortController().signal,'chat')).contextWindow,65536)
  assert.equal(calls,1)
  owner='second'
  assert.deepEqual((await restarted.list()).models, [])
  await assert.rejects(restarted.connection('gpt-6.1-terra',new AbortController().signal,'chat'),/MODEL_NOT_DISCOVERED/)
  assert.equal(calls,1)
})

const runtime = resolve(process.env.HIPPO_TEST_RUNTIME ?? join(import.meta.dirname, '../../../../../../codex-memory-runtime-alpha'))
const python = process.env.HIPPO_TEST_PYTHON ?? (process.platform === 'win32' ? join(runtime, '.venv/Scripts/python.exe') : '/usr/bin/python3')

test('the isolated Python helper lists and generates over a fake Responses wire and aborts an in-flight child', { timeout: 20000 }, async t => {
  if (!existsSync(python)) { t.skip('An absolute HIPPO_TEST_PYTHON is required'); return }
  const selected = 'gpt-6.2-astra'
  const wire: { method: string; path: string; body?: Record<string, unknown> }[] = []
  const running = Promise.withResolvers<void>()
  const disconnected = Promise.withResolvers<void>()
  let mode: 'text' | 'mismatch' | 'wait' = 'text'
  const upstream = await listen(t, async (req, res) => {
    assert.ok(req.headers.authorization === 'Bearer offline-fixture')
    if (req.url === '/v1/models') {
      assert.equal(req.method, 'GET')
      wire.push({ method: 'GET', path: req.url })
      json(res, { data: [...family, ...excluded].map(id => ({ id, ...(id==='gpt-6-luna'?{context_window:65536}:{}) })) })
      return
    }
    assert.equal(req.url, '/v1/responses')
    assert.equal(req.method, 'POST')
    const body = await read(req)
    wire.push({ method: 'POST', path: req.url, body })
    if (mode === 'wait') { res.once('close', disconnected.resolve); running.resolve(); return }
    json(res, { id: 'offline-response', model: mode === 'mismatch' ? body.model + '-2026-01-01' : body.model, status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: text.slice(0, 6) }, { type: 'output_text', text: text.slice(6) }] }],
      usage: { input_tokens: 80, output_tokens: 10 } })
  })
  const folder = await mkdtemp(join(tmpdir(), 'hippo-composer-python-test-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const fixture = join(folder, 'fixture.py')
  const modulePath = JSON.stringify(join(import.meta.dirname, 'model_responses.py'))
  await writeFile(fixture, [
    'import http.client, importlib.util, os',
    'assert not any(k in os.environ for k in ("OPENAI_API_KEY", "HIPPO_DESKTOP_TOKEN", "OPENAI_BASE_URL"))',
    'spec = importlib.util.spec_from_file_location("test_worker", ' + modulePath + ')',
    'worker = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(worker)',
    'worker.main(lambda cmd: worker.dispatch(cmd, get_key=lambda: "offline-fixture",',
    '    connect=lambda: http.client.HTTPConnection("127.0.0.1", ' + upstream.port + ', timeout=5)))', '',
  ].join('\n'))
  const cloud: CloudProvider = {
    unavailable: async () => undefined,
    async list(signal) {
      const result = cloudCatalog(await pythonExchange(python, { operation: 'list' }, signal, fixture))
      assert.deepEqual(result.ids, family)
      assert.deepEqual(result.contextWindows,{'gpt-6-luna':65536})
      return result
    },
    complete: (chat, signal) => pythonExchange(python, { operation: 'chat', chat }, signal, fixture),
  }
  const { models } = await local(t, () => assert.fail('Unexpected local generation'), cloud)
  await models.list()
  await assert.rejects(models.open('gpt-6-luna', new AbortController().signal), /MODEL_NOT_DISCOVERED/)
  assert.equal(wire.length, 0)
  await models.list({ refreshCloud: true })
  assert.deepEqual(wire.map(r => [r.method, r.path]), [['GET', '/v1/models']])
  assert.equal((await models.list()).models.find(m=>m.id==='gpt-6-luna')?.contextWindow,65536)
  const luna = await open(t, models, 'gpt-6-luna')
  for (const [route, expected] of [[luna, 'gpt-6-luna'], [await open(t, models, selected), selected]] as const) {
    const result = await (await post(route, chat(route))).json()
    const body = wire.at(-1)!.body!
    assert.equal(body.model, expected)
    assert.equal(body.store, false)
    assert.deepEqual(body.reasoning, expected === 'gpt-6-luna' ? { effort: 'medium' } : undefined)
    assert.equal(body.max_output_tokens, 1024)
    assert.deepEqual((body.tools as { name: string }[]).map(tool => tool.name), ['candidate_read', 'candidate_write', 'finish'])
    assert.equal(JSON.stringify(body).includes(route.model), false)
    const message = result.choices[0].message
    assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), { taskId: 'run-1-task-1', path: 'reply.md', content: text })
    assert.equal((await post(route, chat(route, message, ack(message.tool_calls[0].id)))).status, 200)
  }
  mode = 'mismatch'
  const wrong = await open(t, models, selected)
  assert.equal((await post(wrong, chat(wrong))).status, 502)
  assert.equal(wrong.failure?.(), 'OPENAI_RESPONSE_MODEL_MISMATCH')
  mode = 'wait'
  const controller = new AbortController()
  const inFlight = await open(t, models, selected, controller.signal)
  const pending = post(inFlight, chat(inFlight)).catch(() => undefined)
  await running.promise
  controller.abort()
  await Promise.all([pending, inFlight.close(), disconnected.promise])
  assert.deepEqual(wire.map(r => r.method), ['GET', 'POST', 'POST', 'POST', 'POST'])
})

test('a plain model answer is independently committed and exported by the real composer and frozen Runtime', { timeout: 120000 }, async t => {
  if (!existsSync(python) || !existsSync(join(runtime, 'src/codex_memory'))) { t.skip('Requires the installed sibling Runtime'); return }
  const calls: ChatRequest[] = []
  const { models, id } = await local(t, (body, res) => { calls.push(body); json(res, reply(body.model)) })
  const route = await open(t, models, id)
  const { prepareComposition } = await import('./composition.ts')
  const home = await realpath(await mkdtemp(join(tmpdir(), 'hippo-composer-real-test-')))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }))
  const directory = join(home, 'tasks', 'model-test')
  await mkdir(directory, { recursive: true })
  const request = 'Respond in your own words to this offline test.'
  const { control } = await prepareComposition({ home, directory, project: '', runtime, python, node: process.execPath,
    prompt: request, history: [], origin: route.origin, model: route.model, signal: t.signal })
  const controlPath = join(directory, 'control.json')
  await writeFile(controlPath, JSON.stringify(control), { flag: 'wx' })
  const workerDir = process.env.HIPPO_TEST_PREVIEW || process.env.HIPPO_TEST_INSTALL ? (await import('./acceptance-target.mjs')).here : import.meta.dirname
  const worker = spawn(python, ['-I', '-B', join(workerDir, 'runtime_worker.py'), '--control', controlPath,
    '--directory', directory, '--node', process.execPath], { cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const stop = () => worker.stdin.end('cancel\n')
  t.signal.addEventListener('abort', stop, { once: true })
  const chunks: Buffer[] = []
  worker.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  const code = await new Promise<number | null>((resolve, reject) => { worker.once('error', reject); worker.once('close', resolve) })
  t.signal.removeEventListener('abort', stop)
  const event = JSON.parse(Buffer.concat(chunks).toString('utf8').trim().split('\n').at(-1)!)
  assert.equal(code, 0, [event.error, event.report?.reason, route.failure?.()].filter(Boolean).join(', '))
  assert.equal(event.ok, true)
  const task = event.report.tasks[0]
  assert.equal(task.receipt.task_id, task.taskId)
  assert.equal(task.receipt.status, 'committed')
  assert.equal(await readFile(join(event.exportDirectory, 'accepted', 'reply.md'), 'utf8'), text)
  const publication = JSON.parse(await readFile(join(event.exportDirectory, 'publication.json'), 'utf8'))
  assert.deepEqual(publication.changes.map((item: { path: string }) => item.path), ['reply.md'])
  assert.equal(calls.length, 1)
  assert.ok(calls[0]!.messages.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes(request)))
})
