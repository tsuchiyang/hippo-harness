/** File admission shared by the project snapshot, Runtime export and scratch history. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { HippoError } from './state.ts'

export const fileLimit = 64
export const textLimit = 65_536
export const replyName = 'reply.md'
export const contextDir = 'hippo-context'
export const checksDir = 'hippo-checks'
const extensions = new Set(('md markdown txt rst adoc csv tsv json jsonl yaml yml toml ini cfg conf xml html htm css scss sass less svg ' +
  'js jsx mjs cjs ts tsx mts cts vue svelte py pyi rb go rs java kt kts c cc cpp cxx h hpp cs swift sh bash zsh ps1 psm1 ' +
  'sql graphql gql proto lua r jl dart php ex exs hs scala pl properties gradle cmake tex bib ipynb diff patch').split(' '))
const specialNames = /^(?:readme|license|licence|notice|authors|changelog|todo|makefile|dockerfile|procfile|gemfile|rakefile|justfile)$/iu
const privateName = /(?:^|[._ -])(?:secrets?|credentials?|passwords?|passphrases?|passwd|tokens?|(?:api[._ -]?|private[._ -]?)?keys?|service[._ -]?accounts?|kubeconfig|keystore|keyring|id_rsa|id_dsa|id_ed25519|id_ecdsa)(?:[._ -]|$)/iu
// A named credential matches by suffix. Any preceding word characters already begin at a word boundary.
const privateText = /-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})|(?:api[_-]?key|access[_-]?key|secret|password|passwd|token|\bauthorization)["']?\s*[:=]\s*["']?(?:bearer\s+)?(?!\s|[$<{]|process\.env|os\.(?:environ|getenv)|null\b|true\b|false\b)[\w/+.-]{6,}/iu
const userInfo = /:\/\/[^/\s:@]+:[^/\s@]+@/u
const privateUrl = /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/iu
const excludedDirectory = /^(?:node_modules|vendor|dist|build|coverage|target|__pycache__|venv|bower_components|hippo-context|hippo-checks)$/iu
const privateOrBinary = /\.(?:env|pem|pfx|p12|p7b|der|crt|csr|key|kdbx?|jks|gpg|pgp|db|sqlite\d*|exe|dll|so|dylib|bin|o|obj|class|pyc|wasm|pdf|docx?|xlsx?|pptx?|zip|gz|7z|tar|rar|png|jpe?g|gif|webp|ico|mp[34]|wav|mov|woff2?|ttf|otf)$/iu
const device = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu

export const hash = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')
export const samePath = (a: string, b: string) => relative(a, b) === ''
export const inside = (root: string, path: string) => {
  const name = relative(root, path)
  return name === '' || (!isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep))
}
export const missing = (e: unknown) => e instanceof Error && 'code' in e && e.code === 'ENOENT'
export const hasSecrets = (text: string) => privateText.test(text) || text.includes('://') && userInfo.test(text) && privateUrl.test(text)
const plainPart = (part: string) => !!part && part !== '.' && part !== '..' && !/[\\/:<>"|?*\p{Cc}\p{Cf}]/u.test(part) && !/[ .]$/u.test(part) && !device.test(part)

function partsOf(name: string) {
  const parts = name.split('/')
  if (!parts.every(plainPart)) throw new HippoError('COMPOSITION_PATH', '需要可移植的相对文件路径')
  return parts
}

export function identifier(value: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,100}$/iu.test(value) || device.test(value)) throw new HippoError('COMPOSITION_ID', '任务或对话编号无效')
  return value
}

/** Admit a portable user path. File content is checked separately before it can be staged. */
export function projectName(name: string): boolean {
  if (Buffer.byteLength(name) > 240 || name.includes('~') || privateOrBinary.test(name)) return false
  const parts = name.split('/')
  return parts.every(p => plainPart(p) && !p.startsWith('.') && !privateName.test(p)
    && !excludedDirectory.test(p) && p.toLowerCase() !== 'worker-result.json')
}

/** Automatic context uses recognized text types. Explicit file paths can use other text formats. */
export function usualTextName(name: string) {
  const leaf = name.split('/').at(-1)!
  const dot = leaf.lastIndexOf('.')
  return specialNames.test(leaf) || (dot > 0 && extensions.has(leaf.slice(dot + 1).toLowerCase()))
}

export function utf8(raw: Buffer): string {
  if (raw.includes(0)) throw new HippoError('COMPOSITION_TEXT', '文件含有非文本数据')
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
}

export async function plainDirectory(path: string): Promise<string> {
  if (!isAbsolute(path) || path.split(/[\\/]/u).includes('..')) throw new HippoError('COMPOSITION_PATH', '需要绝对目录路径')
  const actual = await realpath(path)
  if (!samePath(actual, resolve(path)) || !(await lstat(path)).isDirectory()) throw new HippoError('COMPOSITION_PATH', '目录包含重定向')
  return actual
}

export async function ownedDirectory(parent: string, name: string): Promise<string> {
  if (!plainPart(name)) throw new HippoError('COMPOSITION_PATH', '工作台目录名无效')
  const path = join(await plainDirectory(parent), name)
  try { await mkdir(path, { mode: 0o700 }) } catch (e) {
    if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e
  }
  return plainDirectory(path)
}

/** Check existing parents even when the requested leaf has not been created yet. */
export async function fileInfo(root: string, name: string) {
  const parts = partsOf(name)
  let parent = await plainDirectory(root)
  try {
    for (const part of parts.slice(0, -1)) {
      parent = await plainDirectory(join(parent, part))
      const nestedGit = await lstat(join(parent, '.git')).catch(e => { if (!missing(e)) throw e })
      if (nestedGit) throw new HippoError('COMPOSITION_PATH', '文件位于另一 Git 项目内')
    }
    const path = join(parent, parts.at(-1)!)
    const info = await lstat(path)
    if (!info.isFile() || info.nlink !== 1 || !samePath(await realpath(path), path)) throw new HippoError('COMPOSITION_PATH', '仅支持普通独立文件')
    return info
  } catch (e) { if (missing(e)) return undefined; throw e }
}

/** Open and read a bounded regular file without following a redirected leaf or directory. */
export async function readBounded(root: string, name: string, limit = textLimit): Promise<Buffer> {
  const before = await fileInfo(root, name)
  if (!before || before.size > limit) throw new HippoError('COMPOSITION_FILE', '文件缺失或超过读取上限')
  const file = await open(join(root, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await file.stat()
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
      throw new HippoError('COMPOSITION_CONFLICT', '读取时文件发生变化')
    }
    const bytes = Buffer.alloc(before.size + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length)
      if (!bytesRead) break
      length += bytesRead
    }
    const after = await fileInfo(root, name)
    if (length !== before.size || !after || after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new HippoError('COMPOSITION_CONFLICT', '读取时文件发生变化')
    return bytes.subarray(0, length)
  } finally { await file.close() }
}

/** Create a new leaf below an owned root, checking each existing directory. */
export async function writeNew(root: string, name: string, value: string | Buffer) {
  let parent = await plainDirectory(root)
  const parts = partsOf(name)
  for (const part of parts.slice(0, -1)) parent = await ownedDirectory(parent, part)
  await writeFile(join(parent, parts.at(-1)!), value, { flag: 'wx', mode: 0o600 })
}

export async function taskLocation(directory: string) {
  const task = await plainDirectory(directory)
  const tasks = dirname(task)
  if (relative(dirname(tasks), tasks) !== 'tasks') throw new HippoError('COMPOSITION_PATH', '任务目录必须直接位于工作台的 tasks 目录中')
  return { directory: task, home: dirname(tasks), id: identifier(relative(tasks, task)) }
}
